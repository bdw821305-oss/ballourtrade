"""محرّك الأسعار: تحديث الأسهم والسلع والعملات في خلفيات مستقلة + حالة مشتركة للواجهة.

- الأسهم والسلع: طلبات Yahoo مجمّعة (20 رمز للطلب) كل ``interval`` ثانية.
- العملات الرقمية: طلب Binance لحظي كل ``crypto_interval`` ثانية.
- خيط ثالث «هادي» بيحمّل التفاصيل والرسوم البيانية على دفعات عشان مايعطّلش الأسعار.
"""
from __future__ import annotations

import json
import logging
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeout
from datetime import datetime
from pathlib import Path
from typing import Any, Sequence

from . import providers
from .config import (
    CRYPTO_INTERVAL,
    DEFAULT_BINANCE_STOCKS,
    DEFAULT_COMMODITIES,
    DEFAULT_CRYPTO,
    DEFAULT_INTERVAL,
    DEFAULT_STOCKS,
    DEFAULT_WATCHLIST,
    MAX_INTERVAL,
    MIN_INTERVAL,
    REMOVED_COMMODITIES,
    WATCHLIST_FILE,
    ensure_dirs,
)

log = logging.getLogger(__name__)

WATCHLIST_VERSION = 3
YAHOO_KINDS = {"stock", "commodity"}
CRYPTO_KINDS = {"crypto"}

# العملات بتتحمل دورة فاشلة أو اتنين (45ث) قبل ما تتحول لـ«بيانات قديمة»،
# وبكده المصادر البديلة والكاش بيمنعوا الوميض لو مصدر واحد وقع لحظياً.
CRYPTO_STALE_GRACE = 45.0

# تحذير واحد كل 10 دقايق لكل مصدر — اللوج يفضل نضيف بدل تكرار نفس السطر كل ثانية.
WARN_REPEAT_SECONDS = 600.0


def asset_key(kind: str, symbol: str) -> str:
    return f"{kind}:{symbol}"


def _now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def _iso_from(ts: float) -> str:
    return datetime.fromtimestamp(ts).astimezone().isoformat(timespec="seconds")


def _entry_name(kind: str, symbol: str) -> str:
    if kind == "crypto":
        known = providers.CRYPTO_NAMES.get(symbol)
        if known:
            return known[0]
    elif providers.is_binance_stock(symbol):
        return providers.binance_stock_name(symbol)
    return providers.friendly_name(kind, symbol, providers.MARKET_NAMES.get(symbol))


def _read_watchlist(path: Path) -> tuple[list[dict[str, str]], bool]:
    """يرجّع (القائمة, محتاجة حفظ؟) مع ترقية تلقائية للقائمة الافتراضية الجديدة."""
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return list(DEFAULT_WATCHLIST), True

    version = raw.get("version") if isinstance(raw, dict) else None
    items = raw.get("items") if isinstance(raw, dict) else raw
    if version != WATCHLIST_VERSION or not isinstance(items, list):
        return list(DEFAULT_WATCHLIST), True

    cleaned: list[dict[str, str]] = []
    removed = False
    for item in items:
        if not isinstance(item, dict):
            continue
        kind = str(item.get("kind", "")).lower()
        symbol = str(item.get("symbol", "")).strip()
        if kind not in {"stock", "commodity", "crypto"} or not symbol:
            continue
        # نحذف السلع اللي اتشالت من المنصة من أي قائمة محفوظة قديمة
        if kind == "commodity" and symbol.upper() in REMOVED_COMMODITIES:
            removed = True
            continue
        entry: dict[str, str] = {"kind": kind, "symbol": symbol}
        # هوية الأصل بتتحفظ مع القائمة عشان الاسم/اللوجو يفضلوا ثابتين بعد إعادة التشغيل
        for field in ("name", "image", "source", "currency"):
            value = item.get(field)
            if isinstance(value, str) and value.strip():
                entry[field] = value.strip()
        cleaned.append(entry)
    if not cleaned:
        return list(DEFAULT_WATCHLIST), True

    # ترقية إضافية: نضيف الأصول الافتراضية الناقصة (سلع / أسهم Binance / عملات)
    # من غير ما نمسح أي أصل ضافه المستخدم
    existing = {(item["kind"], item["symbol"]) for item in cleaned}
    added: list[dict[str, str]] = []
    for symbol in DEFAULT_COMMODITIES:
        if ("commodity", symbol) not in existing:
            added.append({"kind": "commodity", "symbol": symbol})
    for symbol in DEFAULT_STOCKS:
        if ("stock", symbol) not in existing:
            added.append({"kind": "stock", "symbol": symbol})
    for symbol in DEFAULT_BINANCE_STOCKS:
        if ("stock", symbol) not in existing:
            added.append({"kind": "stock", "symbol": symbol})
    for coin in DEFAULT_CRYPTO:
        if ("crypto", coin) not in existing:
            added.append({"kind": "crypto", "symbol": coin})
    if added or removed:
        return cleaned + added, True
    return cleaned, False


class MarketEngine:
    """يحفظ قائمة الأصول، يحدّثها دورياً، ويوزّع نسخاً (snapshots) على الواجهة."""

    def __init__(
        self,
        watchlist: Sequence[dict[str, str]] | None = None,
        interval: float = DEFAULT_INTERVAL,
        crypto_interval: float = CRYPTO_INTERVAL,
        storage: Path | None = WATCHLIST_FILE,
    ) -> None:
        ensure_dirs()
        self._lock = threading.RLock()
        self._cond = threading.Condition(self._lock)
        self._storage = storage
        self._interval = float(interval)
        self._crypto_interval = max(1.0, float(crypto_interval))
        self._watch: dict[str, dict[str, Any]] = {}
        self._quotes: dict[str, dict[str, Any]] = {}
        self._errors: list[dict[str, Any]] = []
        self._version = 0
        self._updated_at: float | None = None
        self._updated_at_iso: str | None = None
        self._stocks_updated_at: float | None = None
        self._crypto_updated_at: float | None = None
        self._stop = threading.Event()
        self._stock_wake = threading.Event()
        self._crypto_wake = threading.Event()
        self._threads: list[threading.Thread] = []
        self._warn_ts: dict[str, float] = {}

        if watchlist is not None:
            items, needs_save = list(watchlist), False
        elif storage is not None:
            items, needs_save = _read_watchlist(storage)
        else:
            items, needs_save = list(DEFAULT_WATCHLIST), False

        for item in items:
            kind = str(item["kind"]).lower()
            symbol = str(item["symbol"])
            if kind in YAHOO_KINDS:
                symbol = symbol.upper()
            entry: dict[str, Any] = {
                "kind": kind,
                "symbol": symbol,
                "name": str(item.get("name") or _entry_name(kind, symbol)),
            }
            # هوية محفوظة من تشغيل سابق (لوجو/مصدر/عملة) — تفضل زي ما هي
            for field in ("image", "source", "currency"):
                value = item.get(field)
                if isinstance(value, str) and value.strip():
                    entry[field] = value.strip()
            self._watch[asset_key(kind, symbol)] = entry

        if needs_save and storage is not None:
            self._persist_locked()

    # ------------------------------------------------------------------ دورة الحياة
    def start(self) -> None:
        if any(thread.is_alive() for thread in self._threads):
            return
        self._threads = [
            threading.Thread(target=self._stock_loop, name="stock-engine", daemon=True),
            threading.Thread(target=self._crypto_loop, name="crypto-engine", daemon=True),
            threading.Thread(target=self._warm_loop, name="detail-warmer", daemon=True),
        ]
        for thread in self._threads:
            thread.start()
        log.info(
            "محرّك الأسعار بدأ — %d أصل (أسهم/سلع كل %.0f ث، عملات كل %.0f ث)",
            len(self._watch),
            self._interval,
            self._crypto_interval,
        )

    def stop(self) -> None:
        self._stop.set()
        self._stock_wake.set()
        self._crypto_wake.set()
        for thread in self._threads:
            if thread.is_alive():
                thread.join(timeout=3)

    def _warn(self, key: str, message: str) -> None:
        """تحذير واحد كل 10 دقايق لكل مصدر — اللوج يفضل نضيف بدون تكرار."""
        now = time.monotonic()
        if now - self._warn_ts.get(key, 0.0) < WARN_REPEAT_SECONDS:
            log.debug("%s", message)
            return
        self._warn_ts[key] = now
        log.warning("%s", message)

    def _stock_loop(self) -> None:
        while not self._stop.is_set():
            started = time.monotonic()
            try:
                self._refresh_yahoo_assets()
            except Exception:  # pragma: no cover - حماية الحلقة
                log.exception("خطأ غير متوقع أثناء تحديث الأسهم/السلع")
            delay = max(0.5, self._interval - (time.monotonic() - started))
            self._stock_wake.wait(timeout=delay)
            self._stock_wake.clear()

    def _crypto_loop(self) -> None:
        while not self._stop.is_set():
            started = time.monotonic()
            try:
                self._refresh_crypto()
                self._refresh_binance_stocks()
            except Exception:  # pragma: no cover - حماية الحلقة
                log.exception("خطأ غير متوقع أثناء تحديث العملات")
            delay = max(0.5, self._crypto_interval - (time.monotonic() - started))
            self._crypto_wake.wait(timeout=delay)
            self._crypto_wake.clear()

    def _warm_loop(self) -> None:
        """تحميل التفاصيل والرسوم على دفعات صغيرة — بدون أي تأثير على سرعة الأسعار."""
        while not self._stop.is_set():
            more = False
            try:
                with self._lock:
                    yahoo_symbols = [
                        entry["symbol"] for entry in self._watch.values() if entry["kind"] in YAHOO_KINDS
                    ]
                    crypto_pairs = {
                        entry["symbol"]: providers.BINANCE_PAIRS[entry["symbol"]]
                        for entry in self._watch.values()
                        if entry["kind"] == "crypto" and entry["symbol"] in providers.BINANCE_PAIRS
                    }
                if yahoo_symbols:
                    more = providers.warm_stock_details(yahoo_symbols, limit=6) or more
                if crypto_pairs:
                    more = providers.warm_crypto_sparks(crypto_pairs, limit=4) or more
            except Exception:  # pragma: no cover
                log.debug("مشكلة في خيط التفاصيل", exc_info=True)
            self._stop.wait(1.0 if more else 15.0)

    # ------------------------------------------------------------------ التحديث
    def _refresh_yahoo_assets(self) -> None:
        with self._lock:
            entries = [
                entry
                for entry in self._watch.values()
                if entry["kind"] in YAHOO_KINDS and not providers.is_binance_stock(entry["symbol"])
            ]
        if not entries:
            return

        results: dict[str, providers.Quote] = {}
        error: str | None = None
        try:
            quotes = providers.fetch_stocks([entry["symbol"] for entry in entries])
            for entry in entries:
                quote = quotes.get(entry["symbol"])
                if quote is not None:
                    results[asset_key(entry["kind"], entry["symbol"])] = quote
        except Exception as exc:
            error = str(exc)
            self._warn("yahoo", f"تعذّر تحديث الأسهم/السلع: {exc}")
        scope = {asset_key(entry["kind"], entry["symbol"]) for entry in entries}
        self._commit(results, kinds=set(YAHOO_KINDS), scope=scope, error=error)

    def _refresh_crypto(self) -> None:
        with self._lock:
            entries = [entry for entry in self._watch.values() if entry["kind"] == "crypto"]
        if not entries:
            return

        results: dict[str, providers.Quote] = {}
        error: str | None = None
        try:
            quotes = providers.fetch_crypto([entry["symbol"] for entry in entries])
            for coin_id, quote in quotes.items():
                results[asset_key("crypto", coin_id)] = quote
        except Exception as exc:
            error = str(exc)
            self._warn("crypto", f"تعذّر تحديث العملات: {exc}")
        scope = {asset_key("crypto", entry["symbol"]) for entry in entries}
        self._commit(results, kinds=set(CRYPTO_KINDS), scope=scope, error=error)

    def _refresh_binance_stocks(self) -> None:
        """الأسهم المُرمّزة على Binance بتتحدث مع العملات (لحظي) مش مع Yahoo."""
        with self._lock:
            entries = [
                entry
                for entry in self._watch.values()
                if entry["kind"] in YAHOO_KINDS and providers.is_binance_stock(entry["symbol"])
            ]
        if not entries:
            return

        results: dict[str, providers.Quote] = {}
        error: str | None = None
        try:
            quotes = providers.fetch_binance_stocks([entry["symbol"] for entry in entries])
            for symbol, quote in quotes.items():
                results[asset_key(quote.kind, symbol)] = quote
        except Exception as exc:
            error = str(exc)
            self._warn("binance", f"تعذّر تحديث أسهم Binance: {exc}")
        scope = {asset_key(entry["kind"], entry["symbol"]) for entry in entries}
        self._commit(results, kinds={"stockx"}, scope=scope, error=error)

    def _commit(
        self,
        results: dict[str, providers.Quote],
        *,
        kinds: set[str],
        scope: set[str],
        error: str | None,
    ) -> None:
        now = time.time()
        with self._lock:
            for key, quote in results.items():
                # نستخدم توقيت الاقتباس الحقيقي (quote_ts) بدل now، عشان الاقتباسات
                # المأخوذة من الكاش تحتفظ بعمرها الحقيقي بدل ما تبان طازة غلط.
                qts = float(getattr(quote, "quote_ts", now) or now)
                payload = quote.to_dict()
                payload.update(
                    {
                        "key": key,
                        "updated_ts": qts,
                        "updated_at": _iso_from(qts),
                        "stale": False,
                        "error": None,
                    }
                )
                self._quotes[key] = payload
                entry = self._watch.get(key)
                if entry and quote.name and quote.name != quote.symbol:
                    entry["name"] = quote.name

            grace = CRYPTO_STALE_GRACE if (kinds & CRYPTO_KINDS) else 0.0
            for key in scope:
                if key in results:
                    continue
                existing = self._quotes.get(key)
                if existing:
                    age = now - float(existing.get("updated_ts") or 0)
                    if age > grace:
                        existing["stale"] = True
                        existing["error"] = error
                    else:
                        # لسه جوه فترة السماح — نعتبرها مباشرة (المصدر بيتعافى)
                        existing["stale"] = False

            if kinds & YAHOO_KINDS:
                self._stocks_updated_at = now
            if kinds & CRYPTO_KINDS:
                self._crypto_updated_at = now
            self._updated_at = now
            self._updated_at_iso = _now_iso()

            self._errors = [item for item in self._errors if item.get("kind") not in kinds]
            if error:
                self._errors.append({"kind": sorted(kinds)[0], "message": error, "ts": now})

            self._version += 1
            self._cond.notify_all()

    def refresh(self, wait_seconds: float = 15.0) -> dict[str, Any]:
        """طلب تحديث فوري من المستخدم (زر «تحديث») مع انتظار قصير للنتيجة."""
        with self._lock:
            start_stock = self._stocks_updated_at or 0
            start_crypto = self._crypto_updated_at or 0
            has_stocks = any(entry["kind"] in YAHOO_KINDS for entry in self._watch.values())
            has_crypto = any(entry["kind"] in CRYPTO_KINDS for entry in self._watch.values())

        def finished() -> bool:
            stock_ok = (not has_stocks) or (self._stocks_updated_at or 0) > start_stock
            crypto_ok = (not has_crypto) or (self._crypto_updated_at or 0) > start_crypto
            return stock_ok and crypto_ok

        if has_stocks:
            self._stock_wake.set()
        if has_crypto:
            self._crypto_wake.set()
        with self._cond:
            self._cond.wait_for(finished, timeout=wait_seconds)
        return self.snapshot()

    # ------------------------------------------------------------------ القراءة
    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            assets: list[dict[str, Any]] = []
            for key, entry in self._watch.items():
                quote = self._quotes.get(key)
                if quote:
                    item = dict(quote)
                else:
                    item = {
                        "key": key,
                        "kind": entry["kind"],
                        "symbol": entry["symbol"],
                        "name": entry.get("name") or _entry_name(entry["kind"], entry["symbol"]),
                        "price": None,
                        "currency": "USD",
                        "change": None,
                        "change_pct": None,
                        "prev_close": None,
                        "low": None,
                        "high": None,
                        "volume": None,
                        "quote_volume": None,
                        "spark": [],
                        "image": None,
                        "exchange": None,
                        "source": None,
                        "updated_ts": None,
                        "updated_at": None,
                        "stale": False,
                        "error": None,
                        "pending": True,
                    }
                item.setdefault("kind", entry["kind"])
                item.setdefault("symbol", entry["symbol"])
                # الاسم لازم يفضل اسم حقيقي — ما يتكررش الرمز مكان الاسم أبداً
                if not item.get("name") or str(item.get("name")).strip().upper() == entry["symbol"].strip().upper():
                    item["name"] = entry.get("name") or providers.friendly_name(
                        entry["kind"], entry["symbol"]
                    )
                if not item.get("image") and entry.get("image"):
                    item["image"] = entry["image"]
                if not item.get("source") and entry.get("source"):
                    item["source"] = entry["source"]
                item["id"] = entry["symbol"]
                assets.append(item)

            next_refresh = (self._stocks_updated_at or time.time()) + self._interval
            return {
                "version": self._version,
                "interval": self._interval,
                "crypto_interval": self._crypto_interval,
                "updated_at": self._updated_at_iso,
                "updated_ts": self._updated_at,
                "stocks_updated_ts": self._stocks_updated_at,
                "crypto_updated_ts": self._crypto_updated_at,
                "next_refresh_ts": next_refresh,
                "assets": assets,
                "errors": list(self._errors),
            }

    def wait_for_update(self, version: int, timeout: float = 20.0) -> dict[str, Any] | None:
        """SSE: ينتظر حتى تتغير النسخة ثم يرجّع snapshot (أو None عند المهلة)."""
        with self._cond:
            if self._version == version:
                self._cond.wait_for(lambda: self._version != version, timeout=timeout)
            if self._version == version:
                return None
        return self.snapshot()

    # ------------------------------------------------------------------ الإدارة
    def add(self, kind: str, raw: str) -> dict[str, Any]:
        kind = (kind or "").strip().lower()
        if kind not in {"stock", "commodity", "crypto"}:
            raise ValueError("اختر نوع الأصل: سهم / سلعة / عملة رقمية")

        executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="add")
        try:
            future = executor.submit(providers.resolve_asset, kind, raw)
            symbol, quote = future.result(timeout=30)
        except FutureTimeout as exc:
            raise ValueError("الخدمة تأخرت في الرد، جرّب تاني") from exc
        except providers.ProviderError as exc:
            log.info("تعذّر جلب بيانات %s: %s", raw, exc)
            raise ValueError("مش لاقي بيانات للرمز ده — راجع الاسم/الرمز وجرّب تاني") from exc
        finally:
            executor.shutdown(wait=False)

        # النوع الحقيقي بييجي من المزوّد (مثلاً GC=F سلعة حتى لو اتضافت كسهم)
        stored_kind = quote.kind if kind in YAHOO_KINDS else "crypto"
        key = asset_key(stored_kind, symbol)
        display_name = providers.friendly_name(stored_kind, symbol, quote.name)
        identity = {"kind": stored_kind, "symbol": symbol, "name": display_name,
                    "currency": quote.currency}
        if quote.image:
            identity["image"] = quote.image
        if quote.source:
            identity["source"] = quote.source
        with self._lock:
            if key in self._watch:
                raise ValueError("الأصل ده مضاف بالفعل عندك")
            self._watch[key] = identity
            payload = quote.to_dict()
            payload["name"] = display_name
            payload.update(
                {
                    "key": key,
                    "updated_ts": time.time(),
                    "updated_at": _now_iso(),
                    "stale": False,
                    "error": None,
                }
            )
            self._quotes[key] = payload
            self._version += 1
            self._cond.notify_all()
            self._persist_locked()
        # تهيئة الشموع/الرسم المصغر بعد الحفظ — بحد زمني قصير عشان الإضافة ما تتعلقش
        self._prime_asset(stored_kind, symbol, key)
        return self.snapshot()

    def _prime_asset(self, kind: str, symbol: str, key: str) -> None:
        executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="prime")
        try:
            info = executor.submit(providers.prime_asset, kind, symbol).result(timeout=12)
        except Exception as exc:  # مهلة أو بيانات ناقصة — الشارت هيجيبها لوحده
            log.info("تهيئة %s ناقصة: %s", symbol, exc)
            return
        finally:
            executor.shutdown(wait=False)
        spark = info.get("spark") or []
        if not spark:
            return
        with self._lock:
            payload = self._quotes.get(key)
            if payload is not None and not payload.get("spark"):
                payload["spark"] = spark
                self._version += 1
                self._cond.notify_all()

    def remove(self, kind: str, symbol: str) -> dict[str, Any]:
        kind = (kind or "").strip().lower()
        symbol = symbol.strip()
        if kind in YAHOO_KINDS:
            symbol = symbol.upper()
        key = asset_key(kind, symbol)
        with self._lock:
            if key not in self._watch:
                raise KeyError("الأصل غير موجود في القائمة")
            self._watch.pop(key, None)
            self._quotes.pop(key, None)
            self._version += 1
            self._cond.notify_all()
            self._persist_locked()
        return self.snapshot()

    def set_interval(self, seconds: float) -> dict[str, Any]:
        """تغيير فاصل تحديث الأسهم/السلع فقط (العملات تفضل لحظية)."""
        try:
            value = float(seconds)
        except (TypeError, ValueError):
            raise ValueError("قيمة غير صالحة") from None
        value = max(MIN_INTERVAL, min(MAX_INTERVAL, value))
        with self._lock:
            changed = abs(value - self._interval) > 0.01
            self._interval = value
            if changed:
                self._version += 1
                self._cond.notify_all()
        if changed:
            self._stock_wake.set()
        return self.snapshot()

    def _persist_locked(self) -> None:
        if not self._storage:
            return
        items = []
        for entry in self._watch.values():
            item = {"kind": entry["kind"], "symbol": entry["symbol"]}
            for field in ("name", "image", "source", "currency"):
                if entry.get(field):
                    item[field] = entry[field]
            items.append(item)
        try:
            self._storage.parent.mkdir(parents=True, exist_ok=True)
            tmp = self._storage.with_suffix(".tmp")
            tmp.write_text(
                json.dumps({"version": WATCHLIST_VERSION, "items": items}, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
            os.replace(tmp, self._storage)
        except OSError as exc:  # pragma: no cover
            log.warning("تعذّر حفظ قائمة المتابعة: %s", exc)

    @property
    def interval(self) -> float:
        return self._interval

    @property
    def crypto_interval(self) -> float:
        return self._crypto_interval

    @property
    def size(self) -> int:
        return len(self._watch)
