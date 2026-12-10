"""تطبيق Flask: الصفحة، واجهة JSON، بث SSE لحظي، وإدارة قائمة المتابعة."""
from __future__ import annotations

import base64
import binascii
import hashlib
import io
import hmac
import json
import logging
import math
import os
import random
import re
import secrets
import sqlite3
import threading
import time
from datetime import datetime
from decimal import Decimal, ROUND_DOWN, ROUND_HALF_UP
from functools import wraps
from typing import Any, Iterator
from urllib.parse import quote, urlencode
import urllib.error
import urllib.request

from flask import Flask, Response, g, jsonify, redirect, render_template, request, stream_with_context
from werkzeug.middleware.proxy_fix import ProxyFix

from . import providers, notifications, security
from .agent import copilot_chat, copilot_status, take_proposal
from .config import PROJECT_ROOT, SECRETS_KEY_FILE, USERS_DB
from .engine import MarketEngine

log = logging.getLogger(__name__)

# ------------------------------------------------------------------ حسابات المستخدمين
USERNAME_RE = re.compile(r"^[A-Za-z0-9_.\-\u0600-\u06FF]{3,24}$")
EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[A-Za-z]{2,24}$")
PASSWORD_MIN = 8
PASSWORD_MAX = 128
PBKDF2_ROUNDS = 240_000
DEMO_BALANCE_MAX = 100_000_000.0

# معرّف المتداول العام (Trader ID) وصورة البروفايل
TRADER_ID_PREFIX = "BT"
TRADER_ID_ADMIN_START = 1000
TRADER_ID_ADMIN_END = 1099
TRADER_ID_USER_START = 1100
TRADER_ID_RE = re.compile(r"^BT-(\d{3,6})$")
SUPER_ADMIN_TRADER_ID_ENV = "SUPER_ADMIN_TRADER_ID"
SECOND_SUPER_ADMIN_TRADER_ID_ENV = "SECOND_SUPER_ADMIN_TRADER_ID"
AVATAR_MAX_BYTES = 3 * 1024 * 1024
AVATAR_MAX_CHARS = 4_600_000
AVATAR_SIZE = 256
COPILOT_IMAGE_MAX_CHARS = 6_000_000

_DB_LOCK = threading.Lock()
_SIGNUP_LOCK = threading.Lock()
_SHEET_BACKUP_STARTED = False
_SIGNUP_HITS: dict[str, list[float]] = {}
SIGNUP_WINDOW = 600.0
SIGNUP_MAX_PER_IP = 6

# ------------------------------------------------------------------ باقات الاشتراك (جنيه مصري)
SUBSCRIPTION_PLANS: dict[str, dict[str, Any]] = {
    "weekly": {"id": "weekly", "label": "اشتراك أسبوعي", "price": 200, "days": 7},
    "monthly": {"id": "monthly", "label": "اشتراك شهري", "price": 500, "days": 30},
    "yearly": {"id": "yearly", "label": "اشتراك سنوي", "price": 2000, "days": 365},
}
TRIAL_WALLET_NUMBER = "01113322267"
TRIAL_PAYMENT_NOTE = "اختر وسيلة الدفع المناسبة وأكمل التحويل بالمبلغ الظاهر بالضبط ثم أرسل رقم العملية للمراجعة."
SUBSCRIPTION_STATUSES = ("pending", "approved", "rejected")
PAYMENT_METHOD_LABELS = {
    "instapay": "إنستاباي",
    "bank": "تحويل بنكي",
    "wallet": "محفظة إلكترونية",
    "paypal": "PayPal",
}
PAYMENT_QUOTE_TTL = 1800.0
_PAYMENT_QUOTES: dict[str, tuple[float, float]] = {}
_PAYMENT_QUOTES_LOCK = threading.Lock()
# أسماء باقات قديمة (كانت في لوحة الإدارة) — بتتحول للباقات الحالية
LEGACY_PLAN_ALIASES = {"basic": "weekly", "pro": "monthly", "vip": "yearly"}


# ------------------------------------------------------------------ المصادقة والجلسات
FULL_NAME_RE = re.compile(r"^[\u0600-\u06FFA-Za-z][\u0600-\u06FFA-Za-z .'\-]{1,59}$")


def _env_int(name: str, default: int) -> int:
    try:
        value = int(str(os.environ.get(name, "")).strip())
    except (TypeError, ValueError):
        return default
    return value if value > 0 else default


def _env_text(name: str, default: str = "") -> str:
    return str(os.environ.get(name, default) or "").strip()


def _unique_payment_amount(base: int) -> float:
    """مبلغ فريد بكسور عشوائية (قروش) للتحقق من التحويل اليدوي."""
    value = Decimal(int(base)) + Decimal(random.randint(1, 99)) / Decimal(100)
    return float(value.quantize(Decimal("0.01")))


def _quote_payment(user_id: Any, plan: str) -> float:
    key = f"{int(user_id)}:{plan}"
    now = time.time()
    with _PAYMENT_QUOTES_LOCK:
        hit = _PAYMENT_QUOTES.get(key)
        if hit and hit[1] > now:
            return round(hit[0], 2)
        amount = _unique_payment_amount(int(SUBSCRIPTION_PLANS[plan]["price"]))
        _PAYMENT_QUOTES[key] = (amount, now + PAYMENT_QUOTE_TTL)
        if len(_PAYMENT_QUOTES) > 5000:
            for stale in [k for k, v in _PAYMENT_QUOTES.items() if v[1] <= now]:
                _PAYMENT_QUOTES.pop(stale, None)
        return amount


def _activate_plan_for_user(
    conn: sqlite3.Connection, user_row: sqlite3.Row, plan: str, source: str
) -> float:
    """تفعيل/تمديد الباقة بنفس منطق لوحة الإدارة، وإرجاع تاريخ الانتهاء."""
    now = time.time()
    days = int(SUBSCRIPTION_PLANS[plan]["days"])
    current_plan = str(user_row["plan"] or "").strip().lower()
    prev_expiry = float(user_row["plan_expires"] or 0)
    base = max(now, prev_expiry) if current_plan in SUBSCRIPTION_PLANS else now
    expires = base + days * 86400
    conn.execute(
        "UPDATE users SET plan = ?, plan_expires = ?, plan_source = ?, active = 1 WHERE id = ?",
        (plan, expires, source, user_row["id"]),
    )
    return expires


# ------------------------------------------------------------------ PayPal (Orders API)
def _paypal_config() -> dict[str, Any]:
    client_id = _env_text("PAYPAL_CLIENT_ID")
    secret = _env_text("PAYPAL_CLIENT_SECRET")
    mode = _env_text("PAYPAL_MODE", "sandbox").lower()
    currency = (_env_text("PAYPAL_CURRENCY", "USD") or "USD").upper()
    try:
        rate = float(_env_text("PAYPAL_EGP_PER_USD", "50"))
    except ValueError:
        rate = 50.0
    if rate <= 0:
        rate = 50.0
    return {
        "client_id": client_id,
        "secret": secret,
        "mode": "live" if mode == "live" else "sandbox",
        "currency": currency,
        "rate": rate,
        "base": "https://api-m.paypal.com" if mode == "live" else "https://api-m.sandbox.paypal.com",
        "enabled": bool(client_id and secret),
    }


def _paypal_token(cfg: dict[str, Any]) -> str:
    credentials = base64.b64encode(f"{cfg['client_id']}:{cfg['secret']}".encode("utf-8")).decode("ascii")
    req = urllib.request.Request(
        cfg["base"] + "/v1/oauth2/token",
        data=b"grant_type=client_credentials",
        method="POST",
        headers={
            "Authorization": "Basic " + credentials,
            "Content-Type": "application/x-www-form-urlencoded",
            "Accept": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=12) as resp:
        data = json.loads(resp.read(200_000).decode("utf-8", "replace"))
    token = str((data or {}).get("access_token") or "").strip()
    if not token:
        raise RuntimeError("paypal_token_missing")
    return token


def _paypal_call(
    cfg: dict[str, Any], method: str, path: str, token: str, payload: dict[str, Any] | None = None
) -> dict[str, Any]:
    body = None if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        cfg["base"] + path,
        data=body,
        method=method,
        headers={
            "Authorization": "Bearer " + token,
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            raw = resp.read(500_000)
    except urllib.error.HTTPError as exc:
        detail = exc.read(4000).decode("utf-8", "replace")
        log.warning("PayPal API %s %s فشل (%s): %s", method, path, exc.code, detail[:240])
        raise RuntimeError("paypal_api_error") from exc
    try:
        return json.loads(raw.decode("utf-8", "replace")) or {}
    except ValueError as exc:
        raise RuntimeError("paypal_bad_json") from exc


SESSION_COOKIE_NAME = "pt_session"
# جلسة الإدارة: كوكي منفصل HttpOnly + دور super_admin + إنهاء صريح
ADMIN_COOKIE_NAME = "pt_admin"
ADMIN_SESSION_HOURS_DEFAULT = 12.0
ADMIN_LOGIN_MAX_ATTEMPTS = 8
SESSION_DAYS = _env_int("SESSION_DAYS", 30)
OTP_TTL_MINUTES = _env_int("OTP_TTL_MINUTES", 10)
OTP_MAX_ATTEMPTS = _env_int("OTP_MAX_ATTEMPTS", 5)
OTP_RESEND_SECONDS = _env_int("OTP_RESEND_SECONDS", 60)
TRIAL_DAYS = 2
# عدد أسئلة بوت المساعد المسموح بها خلال الفترة التجريبية كاملة (افتراضي 10)
BOT_TRIAL_LIMIT = _env_int("TRIAL_BOT_LIMIT", 10)
OTP_DEBUG = str(os.environ.get("PULSELIVE_OTP_DEBUG", "")).strip().lower() in ("1", "true", "yes", "on")

LOGIN_WINDOW = 600.0
LOGIN_MAX_PER_IP = 12
_LOGIN_LOCK = threading.Lock()
_LOGIN_HITS: dict[str, list[float]] = {}


def _login_allowed(ip: str) -> bool:
    """حد بسيط ضد تخمين كلمات المرور: 12 محاولة فاشلة كل 10 دقايق لكل IP."""
    now = time.time()
    with _LOGIN_LOCK:
        if len(_LOGIN_HITS) > 5000:
            for key in [k for k, v in _LOGIN_HITS.items() if not v or now - v[-1] > LOGIN_WINDOW]:
                _LOGIN_HITS.pop(key, None)
        hits = [t for t in _LOGIN_HITS.get(ip, []) if now - t < LOGIN_WINDOW]
        if len(hits) >= LOGIN_MAX_PER_IP:
            _LOGIN_HITS[ip] = hits
            return False
        hits.append(now)
        _LOGIN_HITS[ip] = hits
        return True


# ------------------------------------------------------------------ معدّل طلبات عام
_RATE_LOCK = threading.Lock()
_RATE_HITS: dict[str, list[float]] = {}


def _rate_allowed(key: str, limit: int, window: float) -> bool:
    """حد طلبات بسيط في الذاكرة لكل (مسار + هوية). limit طلب كل window ثانية."""
    now = time.time()
    with _RATE_LOCK:
        if len(_RATE_HITS) > 5000:
            for k in [k for k, v in _RATE_HITS.items() if not v or now - v[-1] > 3600]:
                _RATE_HITS.pop(k, None)
        hits = [t for t in _RATE_HITS.get(key, []) if now - t < window]
        if len(hits) >= limit:
            _RATE_HITS[key] = hits
            return False
        hits.append(now)
        _RATE_HITS[key] = hits
        return True


def _as_bool(value: Any) -> bool:
    """تحويل صارم للقيم المنطقية — النص "false"/"0" يبقى False مش True."""
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    text = str(value or "").strip().lower()
    return text in ("1", "true", "yes", "on")


# ------------------------------------------------------------------ Google Sign-In
GOOGLE_TOKENINFO_URL = "https://oauth2.googleapis.com/tokeninfo"
GOOGLE_TOKEN_TIMEOUT = 6.0
GOOGLE_CREDENTIAL_MAX = 8192
GOOGLE_ISSUERS = ("accounts.google.com", "https://accounts.google.com")

# ------------------------------------------------------------------ Binance (قراءة فقط)
BINANCE_API = os.environ.get("PULSELIVE_BINANCE_API", "https://api.binance.com").rstrip("/")
BINANCE_TIMEOUT = 12.0
BINANCE_KEY_RE = re.compile(r"^[A-Za-z0-9]{16,128}$")
_BN_LOCK = threading.Lock()
_BINANCE_ERRORS: dict[int, tuple[str, str]] = {
    -2015: ("المفتاح أو الـ Secret غير صحيح، أو صلاحية القراءة (Enable Reading) غير مفعّلة", "binance_auth"),
    -2014: ("صيغة المفتاح غير صحيحة — راجع قيمة الـ API Key", "binance_auth"),
    -1022: ("توقيع الطلب غير صالح — الـ Secret غلط أو فيه مسافة زيادة", "binance_auth"),
    -1021: ("ساعة الجهاز غير متزامنة مع Binance — اضبط وقت الويندوز وجرّب تاني", "binance_time"),
    -1003: ("تم تجاوز حد الطلبات على Binance — استنى شوية وجرّب تاني", "binance_rate"),
    -1000: ("Binance رفضت الطلب — جرّب تاني بعد شوية", "binance_error"),
}

# ------------------------------------------------------------------ Binance Futures (تنفيذ حقيقي)
BINANCE_FUTURES_API = {
    "live": os.environ.get("PULSELIVE_BINANCE_FUTURES_API", "https://fapi.binance.com").rstrip("/"),
    "testnet": "https://testnet.binancefuture.com",
}
EXEC_MODES = ("off", "testnet", "live")
EXEC_MAX_LIMIT = 100_000.0
EXEC_MIN_NOTIONAL = 5.0
EXEC_LEVERAGE_MAX = 50
_FUT_EXEC_LOCK = threading.Lock()
_FUT_INFO_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_FUT_INFO_TTL = 600.0
_FUTURES_ERRORS: dict[int, tuple[str, str]] = {
    **{
        -2019: ("الرصيد غير كافي على Binance Futures", "binance_balance"),
        -2027: ("الرافعة المطلوبة أعلى من الحد المسموح للزوج ده", "binance_leverage"),
        -1111: ("دقة الكمية أو السعر غير صحيحة — جرّب كمية أصغر", "binance_precision"),
        -4164: ("حجم الصفقة أقل من الحد الأدنى على Binance (5 USDT)", "binance_min"),
        -4003: ("الكمية أقل من الحد الأدنى المسموح للزوج ده", "binance_min"),
        -4131: ("وقف الخسارة أو الهدف غير صالح للزوج ده", "binance_protection"),
        -4046: ("مفيش مركز مفتوح للأصل ده", "binance_position"),
        -2011: ("أمر الإغلاق مرفوض — المركز اتقفل بالفعل", "binance_position"),
        -4045: ("عدد الأوامر المفتوحة وصل الحد الأقصى", "binance_orders"),
        -1102: ("بارامتر ناقص في الطلب", "binance_param"),
        -1121: ("رمز الأصل مش متاح على Binance Futures", "binance_symbol"),
        -4161: ("سعر الوقف/الهدف قريب جدًا من سعر السوق", "binance_protection"),
    },
    **{
        code: value
        for code, value in _BINANCE_ERRORS.items()
        if code not in (-2015,)
    },
}


class BinanceError(Exception):
    def __init__(self, message: str, code: str = "binance_error") -> None:
        super().__init__(message)
        self.message = message
        self.code = code


class TradeError(Exception):
    """خطأ تنفيذ أمر حقيقي — بيتحوّل لرد JSON بنفس الرسالة والكود."""

    def __init__(self, message: str, code: str = "binance_param", status: int = 400) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.status = status



def _connect_db() -> sqlite3.Connection:
    conn = sqlite3.connect(USERS_DB, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    return conn


# ------------------------------------------------------------------ Trader IDs
def _normalize_trader_id(value: Any) -> str:
    """BT-1100 / bt1100 / BT_1100 → BT-1100 (أو سلسلة فاضية لو غير صالحة)."""
    raw = str(value or "").strip().upper().replace(" ", "").replace("_", "-")
    if not raw:
        return ""
    if raw.isdigit():
        raw = "BT-" + raw
    elif raw.startswith("BT") and not raw.startswith("BT-"):
        raw = "BT-" + raw[2:]
    match = TRADER_ID_RE.match(raw)
    if not match:
        return ""
    number = int(match.group(1))
    return f"{TRADER_ID_PREFIX}-{number}"


def _admin_trader_id(value: Any) -> str:
    """يقبل معرّفات الإدارة فقط داخل النطاق المحجوز BT-1000..BT-1099."""
    normalized = _normalize_trader_id(value)
    if not normalized:
        return ""
    number = int(normalized.split("-", 1)[1])
    if TRADER_ID_ADMIN_START <= number <= TRADER_ID_ADMIN_END:
        return normalized
    return ""


def _super_admin_email_order() -> list[str]:
    """ترتيب ثابت: السوبر الأدمن الأول ثم الثاني (لو SECOND_SUPER_ADMIN_EMAIL متعين)."""
    emails: list[str] = [str(SUPER_ADMIN_EMAIL or "").strip().lower()]
    for extra in (SECOND_SUPER_ADMIN_EMAIL, ADMIN_EMAIL):
        extra = str(extra or "").strip().lower()
        if extra and "@" in extra and extra not in emails:
            emails.append(extra)
    return [email for email in emails if email]


def _setting_from_conn(conn: sqlite3.Connection, key: str, default: str = "") -> str:
    try:
        row = conn.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
        return str(row["value"]) if row else default
    except sqlite3.Error:
        return default


def _super_trader_id_plan(conn: sqlite3.Connection | None = None) -> list[tuple[str, str]]:
    """(email, trader_id) للسوبر أدمن — إعداد الإدارة له الأولوية على .env ثم الافتراضي."""
    own = conn is None
    if own:
        conn = _connect_db()
    try:
        plan: list[tuple[str, str]] = []
        used: set[str] = set()
        for index, email in enumerate(_super_admin_email_order()):
            setting_key = "super_admin_trader_id" if index == 0 else "second_super_admin_trader_id"
            env_key = SUPER_ADMIN_TRADER_ID_ENV if index == 0 else SECOND_SUPER_ADMIN_TRADER_ID_ENV
            default = f"{TRADER_ID_PREFIX}-{TRADER_ID_ADMIN_START + index}"
            stored = _admin_trader_id(_setting_from_conn(conn, setting_key, ""))
            from_env = _admin_trader_id(os.environ.get(env_key, ""))
            candidate = stored or from_env or default
            if candidate in used:
                candidate = default
            if candidate in used:
                candidate = ""
            if candidate:
                used.add(candidate)
                plan.append((email, candidate))
        return plan
    finally:
        if own:
            conn.close()


def _trader_number(value: Any) -> int:
    normalized = _normalize_trader_id(value)
    if not normalized:
        return 0
    try:
        return int(normalized.split("-", 1)[1])
    except (TypeError, ValueError):
        return 0


def _trader_sequence(conn: sqlite3.Connection) -> int:
    row = conn.execute("SELECT value FROM settings WHERE key = 'trader_id_seq'").fetchone()
    try:
        return max(0, int(str(row["value"]))) if row else 0
    except (TypeError, ValueError):
        return 0


def _next_trader_id(conn: sqlite3.Connection, reserve: bool = False) -> str:
    """أول معرّف متاح من BT-1100 — بيتخطى المحجوز والمستخدم، بدون إعادة استخدام."""
    used = {
        _normalize_trader_id(row["trader_id"])
        for row in conn.execute("SELECT trader_id FROM users WHERE trader_id <> ''").fetchall()
    }
    used.discard("")
    numbers = [
        int(value.split("-", 1)[1])
        for value in used
        if value.startswith(f"{TRADER_ID_PREFIX}-") and value.split("-", 1)[1].isdigit()
    ]
    candidate = max([TRADER_ID_USER_START - 1, _trader_sequence(conn), *numbers]) + 1
    while f"{TRADER_ID_PREFIX}-{candidate}" in used:
        candidate += 1
    if reserve:
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('trader_id_seq', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (str(candidate),),
        )
    return f"{TRADER_ID_PREFIX}-{candidate}"


def _trader_id_for_row(row: sqlite3.Row | None) -> str:
    """المعرّف المحفوظ للحساب، مع fallback آمن لو الصف قديم/ناقص."""
    if row is not None and "trader_id" in row.keys():
        stored = _normalize_trader_id(row["trader_id"])
        if stored:
            return stored
    try:
        return trader_id_for(row["id"] if row is not None else 0)
    except (TypeError, KeyError):
        return f"{TRADER_ID_PREFIX}-0000"


def _backfill_trader_ids(conn: sqlite3.Connection) -> None:
    """ترحيل آمن: يحجز نطاق الإدارة، يثبّت معرّفي السوبر أدمن، ويوزّع BT-1100+ على الباقي."""
    plan = _super_trader_id_plan(conn)
    super_ids = {email: trader_id for email, trader_id in plan}
    rows = conn.execute("SELECT id, email, trader_id FROM users ORDER BY id ASC").fetchall()
    seen: set[str] = set()
    for row in rows:
        email = str(row["email"] or "").strip().lower()
        current = _normalize_trader_id(row["trader_id"])
        if not current:
            continue
        desired = super_ids.get(email)
        if desired is not None and current != desired:
            conn.execute("UPDATE users SET trader_id = '' WHERE id = ?", (row["id"],))
            continue
        number = _trader_number(current)
        if desired is None and (number < TRADER_ID_USER_START or current in seen):
            conn.execute("UPDATE users SET trader_id = '' WHERE id = ?", (row["id"],))
            continue
        if current in seen:
            conn.execute("UPDATE users SET trader_id = '' WHERE id = ?", (row["id"],))
            continue
        seen.add(current)

    # معرّفات السوبر أدمن ثابتة دائمًا، وأي حساب عادي بيحملها بيتنحّى قبل التثبيت.
    for email, trader_id in plan:
        conn.execute(
            "UPDATE users SET trader_id = '' WHERE trader_id = ? AND lower(email) <> ?",
            (trader_id, email),
        )
        conn.execute(
            "UPDATE users SET trader_id = ? WHERE lower(email) = ?",
            (trader_id, email),
        )
        seen.add(trader_id)

    remaining = conn.execute(
        "SELECT id, email FROM users WHERE trader_id = '' ORDER BY id ASC"
    ).fetchall()
    for row in remaining:
        email = str(row["email"] or "").strip().lower()
        if email in super_ids:
            continue
        trader_id = _next_trader_id(conn)
        conn.execute("UPDATE users SET trader_id = ? WHERE id = ?", (trader_id, row["id"]))
    # نحافظ على آخر رقم حتى لو اتحذف أعلى مستخدم — مفيش إعادة استخدام لأي معرّف.
    max_user_number = max(
        [TRADER_ID_USER_START - 1]
        + [
            _trader_number(row["trader_id"])
            for row in conn.execute("SELECT trader_id FROM users WHERE trader_id <> ''").fetchall()
            if _trader_number(row["trader_id"]) >= TRADER_ID_USER_START
        ]
    )
    conn.execute(
        "INSERT INTO settings (key, value) VALUES ('trader_id_seq', ?) "
        "ON CONFLICT(key) DO UPDATE SET value = CASE "
        "WHEN CAST(value AS INTEGER) > CAST(excluded.value AS INTEGER) THEN value ELSE excluded.value END",
        (str(max_user_number),),
    )


def _trader_ids_state() -> dict[str, Any]:
    """حالة معرّفات الإدارة للمحرر: الإيميل، المعرّف الحالي، والمعرّف التالي للمستخدمين."""
    plan = _super_trader_id_plan()
    conn = _connect_db()
    try:
        slots: list[dict[str, Any]] = []
        for index, (email, trader_id) in enumerate(plan):
            row = conn.execute(
                "SELECT * FROM users WHERE lower(email) = ?", (email,)
            ).fetchone()
            slots.append(
                {
                    "index": index,
                    "key": "super_admin" if index == 0 else "second_super_admin",
                    "label": "السوبر أدمن الأول" if index == 0 else "السوبر أدمن الثاني",
                    "email": email,
                    "trader_id": (row["trader_id"] if row is not None else trader_id) or trader_id,
                    "user_id": int(row["id"]) if row is not None else 0,
                    "username": str(row["username"] or "") if row is not None else "",
                }
            )
        return {
            "ok": True,
            "reserved_range": f"{TRADER_ID_PREFIX}-{TRADER_ID_ADMIN_START} — {TRADER_ID_PREFIX}-{TRADER_ID_ADMIN_END}",
            "user_start": f"{TRADER_ID_PREFIX}-{TRADER_ID_USER_START}",
            "next_user_id": _next_trader_id(conn),
            "slots": slots,
            "second_email_configured": bool(SECOND_SUPER_ADMIN_EMAIL),
        }
    finally:
        conn.close()


def _sheet_snapshot_data() -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """بيانات النسخة الاحتياطية: المستخدمون + الاشتراكات/المدفوعات (بدون أي هاش أو أسرار)."""
    conn = _connect_db()
    try:
        users: list[dict[str, Any]] = []
        for row in conn.execute("SELECT * FROM users ORDER BY id ASC").fetchall():
            users.append(
                {
                    "id": int(row["id"]),
                    "traderId": _trader_id_for_row(row),
                    "username": str(row["username"] or ""),
                    "email": str(row["email"] or ""),
                    "fullName": str(row["full_name"] or "") if "full_name" in row.keys() else "",
                    "phone": str(row["phone"] or "") if "phone" in row.keys() else "",
                    "role": _user_role(row),
                    "plan": str(row["plan"] or "free") if "plan" in row.keys() else "free",
                    "planExpires": float(row["plan_expires"] or 0) if "plan_expires" in row.keys() else 0.0,
                    "active": bool(row["active"]) if "active" in row.keys() else True,
                    "status": str(row["status"] or "active") if "status" in row.keys() else "active",
                    "createdAt": str(row["created_at"] or ""),
                }
            )
        subscriptions: list[dict[str, Any]] = []
        for row in conn.execute("SELECT * FROM subscription_requests ORDER BY id ASC").fetchall():
            user_row = conn.execute(
                "SELECT trader_id FROM users WHERE id = ?", (row["user_id"],)
            ).fetchone()
            subscriptions.append(
                {
                    "id": int(row["id"]),
                    "txId": int(row["id"]),
                    "userId": int(row["user_id"]),
                    "traderId": str(user_row["trader_id"] or "") if user_row else "",
                    "plan": str(row["plan"] or ""),
                    "amount": round(float(row["amount"] or 0), 2),
                    "status": str(row["status"] or ""),
                    "method": str(row["method"] or "manual") if "method" in row.keys() else "manual",
                    "reference": str(row["reference"] or ""),
                    "createdAt": str(row["created_at"] or ""),
                }
            )
        return users, subscriptions
    finally:
        conn.close()


def _push_sheet_snapshot() -> tuple[bool, str, int, int]:
    users, subscriptions = _sheet_snapshot_data()
    ok, error = notifications.push_snapshot(users, subscriptions)
    if ok:
        _write_setting("sheet_backup_enabled", "1")
        _write_setting("sheet_backup_last", datetime.now().astimezone().isoformat(timespec="seconds"))
    return ok, error, len(users), len(subscriptions)


def _start_sheet_backup_worker() -> None:
    """نسخة احتياطية دورية كل 15 دقيقة بعد أول مزامنة يدوية ناجحة من الإدارة."""
    global _SHEET_BACKUP_STARTED
    if _SHEET_BACKUP_STARTED or not notifications.sheets_webhook_url():
        return
    _SHEET_BACKUP_STARTED = True

    def _loop() -> None:
        time.sleep(15)
        while True:
            try:
                if _read_setting("sheet_backup_enabled", "0") == "1":
                    _push_sheet_snapshot()
            except Exception:  # pragma: no cover
                log.exception("فشل النسخة الاحتياطية الدورية")
            time.sleep(900)

    threading.Thread(target=_loop, name="sheet-backup", daemon=True).start()


def _sync_env_admin_account(conn: sqlite3.Connection) -> None:
    """يضمن حساب الأدمن المضبوط في .env: موجود + مفعّل + متحقّق + كلمة المرور الحالية.

    الهدف: دخول مباشر بالبريد الإلكتروني أو اسم المستخدم وكلمة المرور بدون كود تحقق (OTP).
    """
    email = str(os.environ.get("ADMIN_EMAIL", "")).strip().lower()
    username = str(os.environ.get("ADMIN_USERNAME", "")).strip()
    password = str(os.environ.get("ADMIN_PASSWORD", "")).strip()
    env_hash = str(os.environ.get("ADMIN_PASSWORD_HASH", "")).strip()
    if not (email or username):
        return
    now = time.time()
    row: sqlite3.Row | None = None
    if email and "@" in email:
        row = conn.execute("SELECT * FROM users WHERE lower(email) = ?", (email,)).fetchone()
    if row is None and username:
        row = conn.execute(
            "SELECT * FROM users WHERE username = ? COLLATE NOCASE", (username,)
        ).fetchone()
    if row is None:
        if not (email and "@" in email):
            log.warning("حساب الأدمن: لازم ADMIN_EMAIL صالح في .env عشان الحساب يتعمل تلقائياً")
            return
        base = re.sub(r"[^A-Za-z0-9_.\-]", "", username or email.split("@", 1)[0])[:20] or "admin"
        candidate = base
        suffix = 1
        while conn.execute("SELECT 1 FROM users WHERE username = ?", (candidate,)).fetchone():
            suffix += 1
            candidate = f"{base}{suffix}"
        seed = password or secrets.token_urlsafe(24)
        conn.execute(
            """
            INSERT INTO users (
                username, email, password_hash, password_salt, created_at, created_ts,
                signup_ip, full_name, email_verified, email_verified_ts, status, role,
                active, trial_used, password_set, auth_provider, phone, profile_complete
            ) VALUES (?, ?, ?, '', ?, ?, '', 'Admin', 1, ?, 'active', 'super_admin', 1,
                      1, ?, 'password', '', 1)
            """,
            (
                candidate,
                email,
                security.hash_password(seed),
                datetime.now().astimezone().isoformat(timespec="seconds"),
                now,
                now,
                1 if (password or env_hash) else 0,
            ),
        )
        row = conn.execute("SELECT * FROM users WHERE lower(email) = ?", (email,)).fetchone()
        if row is not None:
            log.info("حساب الأدمن اتعمل تلقائياً من .env: %s", email)
    if row is None:
        return

    updates = [
        "role = 'super_admin'",
        "active = 1",
        "email_verified = 1",
        "email_verified_ts = CASE WHEN email_verified_ts > 0 THEN email_verified_ts ELSE ? END",
        "status = 'active'",
        "profile_complete = 1",
    ]
    values: list[Any] = [now]
    current_hash = str(row["password_hash"] or "")
    current_salt = str(row["password_salt"] or "")
    if password and not security.verify_password(password, current_hash, current_salt):
        updates.extend(["password_hash = ?", "password_salt = ''", "password_set = 1"])
        values.append(security.hash_password(password))
    elif not password and env_hash and env_hash != current_hash:
        updates.extend(["password_hash = ?", "password_salt = ''", "password_set = 1"])
        values.append(env_hash)
    # معرّف المتداول: نطاق الإدارة (BT-1000..BT-1099) لو الحساب لسه من غير معرّف
    if not _normalize_trader_id(str(row["trader_id"] or "")):
        desired = dict(_super_trader_id_plan(conn)).get(str(row["email"] or "").strip().lower(), "")
        taken = bool(desired) and conn.execute(
            "SELECT 1 FROM users WHERE trader_id = ? AND id <> ?", (desired, row["id"])
        ).fetchone()
        new_trader_id = desired if desired and not taken else _next_trader_id(conn, reserve=True)
        updates.append("trader_id = ?")
        values.append(new_trader_id)
    values.append(int(row["id"]))
    conn.execute(f"UPDATE users SET {', '.join(updates)} WHERE id = ?", tuple(values))
    log.info(
        "حساب الأدمن جاهز: %s — متحقّق ومفعّل، دخول مباشر بدون كود تحقق", str(row["email"] or "")
    )



def _init_db() -> None:
    USERS_DB.parent.mkdir(parents=True, exist_ok=True)
    conn = _connect_db()
    try:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT NOT NULL COLLATE NOCASE UNIQUE,
                email TEXT NOT NULL COLLATE NOCASE UNIQUE,
                password_hash TEXT NOT NULL,
                password_salt TEXT NOT NULL,
                created_at TEXT NOT NULL,
                created_ts REAL NOT NULL,
                signup_ip TEXT NOT NULL DEFAULT ''
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )
            """
        )
        # ترقية قواعد البيانات القديمة: باقة الاشتراك وحالة التفعيل بيد الأدمن فقط
        columns = {str(row["name"]) for row in conn.execute("PRAGMA table_info(users)").fetchall()}
        if "plan" not in columns:
            conn.execute("ALTER TABLE users ADD COLUMN plan TEXT NOT NULL DEFAULT 'free'")
        if "active" not in columns:
            conn.execute("ALTER TABLE users ADD COLUMN active INTEGER NOT NULL DEFAULT 1")
        if "plan_expires" not in columns:
            conn.execute("ALTER TABLE users ADD COLUMN plan_expires REAL NOT NULL DEFAULT 0")
        # حسابات Google: معرّف جوجل الفريد + مزوّد الدخول + صورة البروفايل
        if "google_sub" not in columns:
            conn.execute("ALTER TABLE users ADD COLUMN google_sub TEXT NOT NULL DEFAULT ''")
        if "auth_provider" not in columns:
            conn.execute("ALTER TABLE users ADD COLUMN auth_provider TEXT NOT NULL DEFAULT 'password'")
        if "avatar" not in columns:
            conn.execute("ALTER TABLE users ADD COLUMN avatar TEXT NOT NULL DEFAULT ''")
        # الدور: user عادي أو admin (المالك / Super Admin) — admin بيدخل كل الأدوات تلقائياً
        if "role" not in columns:
            conn.execute("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'")
        # بيانات الحساب والتحقق (المصادقة الجديدة)
        new_user_columns = (
            ("full_name", "TEXT NOT NULL DEFAULT ''"),
            ("phone", "TEXT NOT NULL DEFAULT ''"),
            ("phone_country", "TEXT NOT NULL DEFAULT ''"),
            ("phone_verified", "INTEGER NOT NULL DEFAULT 0"),
            ("phone_verified_ts", "REAL NOT NULL DEFAULT 0"),
            ("phone_fallback_verified", "INTEGER NOT NULL DEFAULT 0"),
            ("phone_fallback_ts", "REAL NOT NULL DEFAULT 0"),
            ("email_verified", "INTEGER NOT NULL DEFAULT 1"),
            ("email_verified_ts", "REAL NOT NULL DEFAULT 0"),
            ("account_note", "TEXT NOT NULL DEFAULT ''"),
            ("status", "TEXT NOT NULL DEFAULT 'active'"),
            ("last_login_ts", "REAL NOT NULL DEFAULT 0"),
            ("trial_used", "INTEGER NOT NULL DEFAULT 0"),
            ("trial_started_ts", "REAL NOT NULL DEFAULT 0"),
            ("plan_source", "TEXT NOT NULL DEFAULT ''"),
            ("password_set", "INTEGER NOT NULL DEFAULT 1"),
            ("demo_balance", "REAL NOT NULL DEFAULT 10000"),
            ("profile_complete", "INTEGER NOT NULL DEFAULT 1"),
            ("tour_done", "INTEGER NOT NULL DEFAULT 0"),
        )
        for col_name, col_ddl in new_user_columns:
            if col_name not in columns:
                conn.execute(f"ALTER TABLE users ADD COLUMN {col_name} {col_ddl}")
        # معرّف المتداول العام: عمود مستقل ثابت، مش مشتق من رقم الصف الداخلي.
        if "trader_id" not in columns:
            conn.execute("ALTER TABLE users ADD COLUMN trader_id TEXT NOT NULL DEFAULT ''")
        # نعيد بناء فهرس المعرّفات بعد الترحيل (ممكن يكون موجود من تشغيل سابق).
        conn.execute("DROP INDEX IF EXISTS idx_users_trader_id")
        # السوبر أدمن: البريد الأساسي + الثاني الاختياري من .env — يتعملوا تلقائياً لو مش موجودين
        for idx, (super_email, super_trader_id) in enumerate(_super_trader_id_plan(conn)):
            super_row = conn.execute(
                "SELECT id FROM users WHERE lower(email) = ?", (super_email,)
            ).fetchone()
            if super_row is None:
                base_username = "superadmin" if idx == 0 else "superadmin2"
                candidate = base_username
                suffix = 1
                while conn.execute("SELECT 1 FROM users WHERE username = ?", (candidate,)).fetchone():
                    suffix += 1
                    candidate = f"{base_username}{suffix}"
                now_ts = time.time()
                conn.execute(
                    """
                    INSERT INTO users (
                        username, email, password_hash, password_salt, created_at, created_ts,
                        signup_ip, full_name, email_verified, email_verified_ts,
                        status, role, active, trial_used, password_set, auth_provider,
                        phone, profile_complete, trader_id
                    ) VALUES (?, ?, ?, '', ?, ?, '', 'Super Admin', 1, ?, 'active', 'super_admin', 1, 1, 0, 'google', '', 1, ?)
                    """,
                    (
                        candidate,
                        super_email,
                        security.hash_password(secrets.token_urlsafe(32)),
                        datetime.now().astimezone().isoformat(timespec="seconds"),
                        now_ts,
                        now_ts,
                        super_trader_id,
                    ),
                )
            conn.execute(
                "UPDATE users SET role = 'super_admin', active = 1, profile_complete = 1, "
                "status = CASE WHEN status = 'suspended' THEN 'active' ELSE status END "
                "WHERE lower(email) = ?",
                (super_email,),
            )
        # أي دور super_admin لبريد تاني يرجع user — مفيش رفع صلاحيات. دور admin مسموح.
        super_list = sorted(_super_admin_emails())
        placeholders = ",".join("?" for _ in super_list)
        conn.execute(
            f"UPDATE users SET role = 'user' WHERE role = 'super_admin' AND lower(email) NOT IN ({placeholders})",
            tuple(super_list),
        )
        # تثبيت معرّفات المتداولين: BT-1000/1001 للسوبر أدمن، ثم BT-1100+ للمستخدمين.
        _backfill_trader_ids(conn)
        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_trader_id "
            "ON users (trader_id) WHERE trader_id <> ''"
        )
        # حسابات Google القديمة الناقصة (بدون رقم هاتف أو كلمة مرور) لازم تستكمل بياناتها
        conn.execute(
            "UPDATE users SET profile_complete = 0 "
            "WHERE lower(auth_provider) = 'google' AND (password_set = 0 OR phone = '')"
        )
        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub "
            "ON users (google_sub) WHERE google_sub <> ''"
        )
        # طلبات الاشتراك التجريبي — بتراجع من لوحة الأدمن (Pending / Approved / Rejected)
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS subscription_requests (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                plan TEXT NOT NULL,
                amount REAL NOT NULL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'pending',
                method TEXT NOT NULL DEFAULT 'manual',
                reference TEXT NOT NULL DEFAULT '',
                note TEXT NOT NULL DEFAULT '',
                admin_note TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                created_ts REAL NOT NULL,
                reviewed_at TEXT NOT NULL DEFAULT '',
                reviewed_ts REAL NOT NULL DEFAULT 0
            )
            """
        )
        try:
            conn.execute(
                "ALTER TABLE subscription_requests ADD COLUMN method TEXT NOT NULL DEFAULT 'manual'"
            )
        except sqlite3.OperationalError:
            pass
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_subreq_status ON subscription_requests (status, created_ts)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_subreq_user ON subscription_requests (user_id)"
        )
        # جلسات الدخول: بنخزن هاش التوكن فقط + تاريخ الانتهاء
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS sessions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                token_hash TEXT NOT NULL UNIQUE,
                created_ts REAL NOT NULL,
                expires_ts REAL NOT NULL,
                last_seen_ts REAL NOT NULL DEFAULT 0,
                ip TEXT NOT NULL DEFAULT '',
                user_agent TEXT NOT NULL DEFAULT ''
            )
            """
        )
        conn.execute("CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions (expires_ts)")
        # جلسات لوحة الإدارة: هاش التوكن فقط، منفصلة عن جلسات المستخدمين
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS admin_sessions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                token_hash TEXT NOT NULL UNIQUE,
                created_ts REAL NOT NULL,
                expires_ts REAL NOT NULL,
                last_seen_ts REAL NOT NULL DEFAULT 0,
                ip TEXT NOT NULL DEFAULT '',
                user_agent TEXT NOT NULL DEFAULT ''
            )
            """
        )
        conn.execute("CREATE INDEX IF NOT EXISTS idx_admin_sessions_user ON admin_sessions (user_id)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_admin_sessions_expiry ON admin_sessions (expires_ts)")
        # أكواد التحقق (OTP) — الكود نفسه مايتخزنش، بنخزن HMAC + nonce
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS email_otps (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                purpose TEXT NOT NULL,
                target TEXT NOT NULL DEFAULT '',
                code_hash TEXT NOT NULL,
                nonce TEXT NOT NULL,
                expires_ts REAL NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0,
                max_attempts INTEGER NOT NULL DEFAULT 5,
                created_ts REAL NOT NULL,
                sent_ts REAL NOT NULL DEFAULT 0,
                consumed_ts REAL NOT NULL DEFAULT 0,
                channel TEXT NOT NULL DEFAULT 'email',
                ip TEXT NOT NULL DEFAULT ''
            )
            """
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_otp_user ON email_otps (user_id, purpose, created_ts)"
        )
        conn.execute("CREATE INDEX IF NOT EXISTS idx_otp_expiry ON email_otps (expires_ts)")
        # سجل تدقيق للأحداث الحساسة (حذف حسابات / اشتراكات / إعدادات) — بدون أي أسرار
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS audit_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts REAL NOT NULL,
                actor_id INTEGER NOT NULL DEFAULT 0,
                actor_email TEXT NOT NULL DEFAULT '',
                action TEXT NOT NULL,
                target_type TEXT NOT NULL DEFAULT '',
                target_id TEXT NOT NULL DEFAULT '',
                details TEXT NOT NULL DEFAULT '',
                ip TEXT NOT NULL DEFAULT ''
            )
            """
        )
        conn.execute("CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log (ts)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log (action, ts)")
        # نظام النقاط الأسبوعي (XP): كل حدث مفتاحه trade_ref فريد لمنع الاحتساب المكرر
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS xp_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                trade_ref TEXT NOT NULL,
                profit REAL NOT NULL DEFAULT 0,
                xp INTEGER NOT NULL DEFAULT 0,
                week_key TEXT NOT NULL DEFAULT '',
                created_ts REAL NOT NULL,
                UNIQUE (user_id, trade_ref)
            )
            """
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_xp_week ON xp_events (week_key, user_id)"
        )
        # عدّاد أسئلة بوت المساعد: صف لكل سؤال مقبول — للحد المجاني (10 أسئلة/فترة التجربة)
        # مفيش تخزين لنص السؤال نفسه، بس وقت الإرسال لاحتساب الحد بدقة من السيرفر.
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS bot_usage (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                created_ts REAL NOT NULL
            )
            """
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_bot_usage_user ON bot_usage (user_id, created_ts)"
        )
        # تقدّم التدريب العملي: قرار المتعلم لكل نموذج + XP يُمنح مرة واحدة عند الإجابة الصحيحة
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS pattern_progress (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                pattern_id TEXT NOT NULL,
                answer TEXT NOT NULL DEFAULT '',
                correct INTEGER NOT NULL DEFAULT 0,
                xp INTEGER NOT NULL DEFAULT 0,
                attempts INTEGER NOT NULL DEFAULT 1,
                created_ts REAL NOT NULL,
                updated_ts REAL NOT NULL,
                UNIQUE (user_id, pattern_id)
            )
            """
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_pattern_progress_user ON pattern_progress (user_id, updated_ts)"
        )
        pp_cols = {str(r["name"]) for r in conn.execute("PRAGMA table_info(pattern_progress)").fetchall()}
        if "first_correct" not in pp_cols:
            conn.execute("ALTER TABLE pattern_progress ADD COLUMN first_correct INTEGER NOT NULL DEFAULT 0")
            # ترقية: نعتبر الحلول الصحيحة القديمة ناجحة من أول مرة (أفضل تقدير متاح)
            conn.execute("UPDATE pattern_progress SET first_correct = 1 WHERE correct = 1")
        # استكمال البيانات بعد Google: بنحفظ القيم المؤقتة (كلمة المرور هاش فقط) لحد تأكيد OTP
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS onboarding_pending (
                user_id INTEGER PRIMARY KEY,
                full_name TEXT NOT NULL DEFAULT '',
                phone TEXT NOT NULL DEFAULT '',
                phone_country TEXT NOT NULL DEFAULT '',
                password_hash TEXT NOT NULL DEFAULT '',
                created_ts REAL NOT NULL
            )
            """
        )
        # دفتر التداول التجريبي: سبب الدخول + ملاحظات المستخدم لكل صفقة
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS trade_journal (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                symbol TEXT NOT NULL DEFAULT '',
                side TEXT NOT NULL DEFAULT '',
                reason TEXT NOT NULL DEFAULT '',
                notes TEXT NOT NULL DEFAULT '',
                created_ts REAL NOT NULL,
                updated_ts REAL NOT NULL
            )
            """
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_trade_journal_user ON trade_journal (user_id, created_ts)"
        )
        # ترحيل لمرة واحدة: الحسابات القديمة تتعتبر موثّقة عشان محدش يتقفل برّه
        migrated = conn.execute(
            "SELECT 1 FROM settings WHERE key = 'auth_migrated_v2'"
        ).fetchone()
        if not migrated:
            conn.execute(
                "UPDATE users SET email_verified = 1, email_verified_ts = created_ts, "
                "status = CASE WHEN active = 1 THEN 'active' ELSE 'suspended' END "
                "WHERE email_verified = 1 AND email_verified_ts = 0"
            )
            conn.execute(
                "INSERT INTO settings (key, value) VALUES ('auth_migrated_v2', '1') "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
            )
        # التسجيل مفتوح افتراضياً — القفل بيتفعّل من لوحة الإدارة لو صاحب المنصة عايز
        conn.execute("INSERT OR IGNORE INTO settings (key, value) VALUES ('private_mode', '0')")
        # حساب الأدمن من .env: موجود + متحقّق + مفعّل + كلمة المرور الحالية (بدون OTP)
        _sync_env_admin_account(conn)
        conn.commit()
    finally:
        conn.close()


def _read_setting(key: str, default: str = "") -> str:
    try:
        conn = _connect_db()
        try:
            row = conn.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
            return str(row["value"]) if row else default
        finally:
            conn.close()
    except sqlite3.Error:
        return default


def _write_setting(key: str, value: str) -> None:
    with _DB_LOCK:
        conn = _connect_db()
        try:
            conn.execute(
                "INSERT INTO settings (key, value) VALUES (?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (key, value),
            )
            conn.commit()
        finally:
            conn.close()


def _delete_setting(key: str) -> None:
    with _DB_LOCK:
        conn = _connect_db()
        try:
            conn.execute("DELETE FROM settings WHERE key = ?", (key,))
            conn.commit()
        finally:
            conn.close()


def _private_mode() -> bool:
    return _read_setting("private_mode", "1") == "1"


def _audit(action: str, target_type: str = "", target_id: Any = "", details: str = "") -> None:
    """تسجيل حدث حساس في audit_log — الفاعل من الجلسة الموثّقة فقط، وبدون أي أسرار."""
    actor_id = 0
    actor_email = ""
    try:
        actor = getattr(g, "pt_user", None)
        if actor is not None:
            actor_id = int(actor["id"])
            actor_email = str(actor["email"] or "")
    except (RuntimeError, KeyError, TypeError):
        pass
    try:
        ip = request.remote_addr or ""
    except RuntimeError:
        ip = ""
    try:
        with _DB_LOCK:
            conn = _connect_db()
            try:
                conn.execute(
                    "INSERT INTO audit_log (ts, actor_id, actor_email, action, target_type, target_id, details, ip) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        time.time(),
                        actor_id,
                        actor_email[:254],
                        str(action)[:80],
                        str(target_type)[:40],
                        str(target_id)[:64],
                        str(details)[:1000],
                        ip[:64],
                    ),
                )
                conn.commit()
            finally:
                conn.close()
    except sqlite3.Error:  # pragma: no cover
        log.exception("تعذّر كتابة سجل التدقيق (%s)", action)


# ------------------------------------------------------------------ تشفير المفاتيح الحساسة
def _load_secrets_key() -> bytes:
    """مفتاح تشفير محلي (32 بايت) لمفاتيح Binance — بيتولّد مرة واحدة في data/secrets.key."""
    env_key = os.environ.get("PULSELIVE_SECRET_KEY", "").strip()
    if env_key:
        return hashlib.sha256(env_key.encode("utf-8")).digest()
    try:
        if SECRETS_KEY_FILE.is_file():
            raw = SECRETS_KEY_FILE.read_bytes()
            if len(raw) >= 32:
                return raw[:32]
    except OSError:
        pass
    key = secrets.token_bytes(32)
    try:
        SECRETS_KEY_FILE.parent.mkdir(parents=True, exist_ok=True)
        SECRETS_KEY_FILE.write_bytes(key)
        try:
            os.chmod(SECRETS_KEY_FILE, 0o600)
        except OSError:
            pass
        log.info("مفتاح تشفير محلي جديد: %s", SECRETS_KEY_FILE)
    except OSError:
        log.warning("تعذّر حفظ مفتاح التشفير المحلي — المفاتيح هتتشفر بمفتاح مؤقت للجلسة")
    return key


_SECRETS_KEY = _load_secrets_key()


def _keystream(nonce: bytes, length: int) -> bytes:
    out = bytearray()
    counter = 0
    while len(out) < length:
        block = hmac.new(
            _SECRETS_KEY, b"pulselive-stream" + nonce + counter.to_bytes(8, "big"), hashlib.sha256
        ).digest()
        out.extend(block)
        counter += 1
    return bytes(out[:length])


def _encrypt_secret(plain: str) -> str:
    data = plain.encode("utf-8")
    nonce = secrets.token_bytes(16)
    stream = _keystream(nonce, len(data))
    cipher = bytes(a ^ b for a, b in zip(data, stream))
    tag = hmac.new(_SECRETS_KEY, b"pulselive-mac" + nonce + cipher, hashlib.sha256).digest()
    return "v1:" + base64.urlsafe_b64encode(nonce + tag + cipher).decode("ascii")


def _decrypt_secret(token: str) -> str:
    if not token.startswith("v1:"):
        return ""
    try:
        raw = base64.urlsafe_b64decode(token[3:].encode("ascii"))
    except (ValueError, binascii.Error):
        return ""
    if len(raw) < 48:
        return ""
    nonce, tag, cipher = raw[:16], raw[16:48], raw[48:]
    expect = hmac.new(_SECRETS_KEY, b"pulselive-mac" + nonce + cipher, hashlib.sha256).digest()
    if not hmac.compare_digest(tag, expect):
        return ""
    stream = _keystream(nonce, len(cipher))
    return bytes(a ^ b for a, b in zip(cipher, stream)).decode("utf-8", "replace")


def _binance_credentials() -> tuple[str, str]:
    api_key = _decrypt_secret(_read_setting("binance_api_key"))
    api_secret = _decrypt_secret(_read_setting("binance_api_secret"))
    return api_key, api_secret


def _mask_key(api_key: str) -> str:
    if not api_key:
        return ""
    if len(api_key) <= 12:
        return api_key[:3] + "…"
    return f"{api_key[:6]}…{api_key[-4:]}"


def _binance_state() -> dict[str, Any]:
    api_key, api_secret = _binance_credentials()
    configured = bool(api_key and api_secret)
    return {
        "configured": configured,
        "api_key_masked": _mask_key(api_key) if configured else "",
        "connected_at": _read_setting("binance_connected_at", "") if configured else "",
        "last_sync": _read_setting("binance_last_sync", "") if configured else "",
        "last_error": _read_setting("binance_last_error", "") if configured else "",
    }


def _binance_get(path: str, params: dict[str, Any], api_key: str, api_secret: str) -> Any:
    import requests  # اعتماد كسول: الموقع يشتغل حتى لو المكتبة مش موجودة

    query = urlencode(
        {**params, "timestamp": int(time.time() * 1000), "recvWindow": 5000}, safe=""
    )
    signature = hmac.new(api_secret.encode("utf-8"), query.encode("utf-8"), hashlib.sha256).hexdigest()
    url = f"{BINANCE_API}{path}?{query}&signature={signature}"
    try:
        response = requests.get(url, headers={"X-MBX-APIKEY": api_key}, timeout=BINANCE_TIMEOUT)
    except requests.RequestException as exc:
        raise BinanceError("تعذّر الاتصال بـ Binance — راجع اتصال الإنترنت", "binance_network") from exc
    try:
        data = response.json()
    except ValueError:
        raise BinanceError("رد غير مفهوم من Binance — جرّب تاني", "binance_error") from None
    if not isinstance(data, dict):
        raise BinanceError("رد غير مفهوم من Binance — جرّب تاني", "binance_error")
    if response.status_code >= 400 or (isinstance(data.get("code"), int) and data["code"] < 0):
        code = data.get("code") if isinstance(data.get("code"), int) else 0
        message, kind = _BINANCE_ERRORS.get(code, (f"رفضت Binance الطلب (كود {code})", "binance_error"))
        raise BinanceError(message, kind)
    return data


def _binance_snapshot(api_key: str, api_secret: str) -> dict[str, Any]:
    data = _binance_get("/api/v3/account", {"omitZeroBalances": "true"}, api_key, api_secret)
    rows: list[dict[str, Any]] = []
    usdt_free = 0.0
    usdt_locked = 0.0
    for item in data.get("balances") or []:
        try:
            free = float(item.get("free", 0) or 0)
            locked = float(item.get("locked", 0) or 0)
        except (TypeError, ValueError):
            continue
        if free <= 0 and locked <= 0:
            continue
        asset = str(item.get("asset", "")).upper()
        rows.append({"asset": asset, "free": free, "locked": locked})
        if asset == "USDT":
            usdt_free, usdt_locked = free, locked
    rows.sort(key=lambda r: (r["asset"] != "USDT", -r["free"]))
    return {
        "balances": rows,
        "usdt_free": round(usdt_free, 8),
        "usdt_locked": round(usdt_locked, 8),
        "asset_count": len(rows),
        "fetched_at": datetime.now().astimezone().isoformat(timespec="seconds"),
    }



def _exec_mode() -> str:
    mode = _read_setting("binance_exec_mode", "off").strip().lower()
    return mode if mode in EXEC_MODES else "off"


def _exec_max_usdt() -> float:
    try:
        value = float(_read_setting("binance_exec_max_usdt", "50") or 50)
    except (TypeError, ValueError):
        value = 50.0
    if not math.isfinite(value):
        value = 50.0
    return min(EXEC_MAX_LIMIT, max(EXEC_MIN_NOTIONAL, value))


def _testnet_credentials() -> tuple[str, str]:
    return (
        _decrypt_secret(_read_setting("binance_testnet_api_key")),
        _decrypt_secret(_read_setting("binance_testnet_api_secret")),
    )


def _futures_credentials(mode: str, override: tuple[str, str] | None = None) -> tuple[str, str]:
    if override is not None:
        return override
    if mode == "testnet":
        return _testnet_credentials()
    return _binance_credentials()


def _futures_request(
    mode: str,
    method: str,
    path: str,
    params: dict[str, Any] | None = None,
    signed: bool = True,
    creds: tuple[str, str] | None = None,
) -> Any:
    import requests  # اعتماد كسول

    base = BINANCE_FUTURES_API.get(mode)
    if not base:
        raise BinanceError("وضع التنفيذ غير معروف", "binance_exec")

    api_key, api_secret = _futures_credentials(mode, creds)
    if signed and (not api_key or not api_secret):
        raise BinanceError("مفاتيح Binance Futures غير مربوطة", "binance_missing")

    query_params = dict(params or {})
    if signed:
        query_params["timestamp"] = int(time.time() * 1000)
        query_params["recvWindow"] = 5000
    query = urlencode(query_params, safe="")
    if signed:
        signature = hmac.new(
            api_secret.encode("utf-8"), query.encode("utf-8"), hashlib.sha256
        ).hexdigest()
        query = f"{query}&signature={signature}"

    url = f"{base}{path}"
    if query:
        url = f"{url}?{query}"
    headers = {"X-MBX-APIKEY": api_key} if api_key else {}

    try:
        response = requests.request(
            method.upper(), url, headers=headers, timeout=BINANCE_TIMEOUT
        )
    except requests.RequestException as exc:
        raise BinanceError(
            "تعذّر الاتصال بـ Binance Futures — راجع اتصال الإنترنت", "binance_network"
        ) from exc

    try:
        data = response.json()
    except ValueError:
        raise BinanceError("رد غير مفهوم من Binance Futures — جرّب تاني", "binance_error") from None

    error_code = data.get("code") if isinstance(data, dict) else None
    if response.status_code >= 400 or (isinstance(error_code, int) and error_code < 0):
        code = error_code if isinstance(error_code, int) else 0
        message, kind = _FUTURES_ERRORS.get(
            code, (f"رفضت Binance Futures الطلب (كود {code})", "binance_error")
        )
        raise BinanceError(message, kind)
    return data


def _futures_exchange_info(mode: str) -> dict[str, dict[str, Any]]:
    now = time.time()
    cached = _FUT_INFO_CACHE.get(mode)
    if cached and now - cached[0] < _FUT_INFO_TTL:
        return cached[1]
    data = _futures_request(mode, "GET", "/fapi/v1/exchangeInfo", signed=False)
    symbols = {
        str(item.get("symbol")): item
        for item in (data.get("symbols") or [])
        if item.get("symbol")
    }
    _FUT_INFO_CACHE[mode] = (now, symbols)
    return symbols


def _futures_filter(item: dict[str, Any], kind: str, name: str, default: str) -> str:
    for row in item.get("filters") or []:
        if row.get("filterType") == kind:
            return str(row.get(name, default))
    return default


def _futures_resolve_symbol(mode: str, base: str) -> tuple[str, dict[str, Any]]:
    clean = re.sub(r"[^A-Z0-9]", "", str(base or "").upper())
    if not clean:
        raise BinanceError("رمز الأصل غير صحيح", "binance_symbol")
    symbols = _futures_exchange_info(mode)
    for candidate in (f"{clean}USDT", f"1000{clean}USDT"):
        item = symbols.get(candidate)
        if item and str(item.get("status")) == "TRADING":
            return candidate, item
    raise BinanceError(
        "الزوج مش متاح على Binance Futures — التنفيذ الحقيقي متاح للعملات الرقمية المتاحة فقط.",
        "binance_symbol",
    )


def _step_decimals(step: str) -> int:
    try:
        exponent = Decimal(str(step)).normalize().as_tuple().exponent
        return max(0, -int(exponent))
    except Exception:
        return 8


def _floor_to_step(value: float, step: str) -> float:
    try:
        step_d = Decimal(str(step))
        if step_d <= 0:
            return float(value)
        rounded = (Decimal(str(value)) / step_d).to_integral_value(rounding=ROUND_DOWN) * step_d
        return float(rounded)
    except Exception:
        return float(value)


def _round_to_tick(value: float, tick: str) -> float:
    try:
        tick_d = Decimal(str(tick))
        if tick_d <= 0:
            return float(value)
        rounded = (Decimal(str(value)) / tick_d).to_integral_value(rounding=ROUND_HALF_UP) * tick_d
        return float(rounded)
    except Exception:
        return float(value)


def _fmt_step(value: float, step: str) -> str:
    digits = _step_decimals(step)
    return f"{_floor_to_step(value, step):.{digits}f}"


def _fmt_tick(value: float, tick: str) -> str:
    digits = _step_decimals(tick)
    return f"{_round_to_tick(value, tick):.{digits}f}"


def _futures_mark_price(mode: str, symbol: str) -> float:
    data = _futures_request(mode, "GET", "/fapi/v1/ticker/price", {"symbol": symbol}, signed=False)
    try:
        price = float(data.get("price"))
    except (TypeError, ValueError):
        price = 0.0
    if not (price > 0):
        raise BinanceError("مفيش سعر لحظي للأصل ده على Binance Futures", "binance_symbol")
    return price


def _futures_balance(mode: str, creds: tuple[str, str] | None = None) -> dict[str, float]:
    data = _futures_request(mode, "GET", "/fapi/v2/balance", creds=creds)
    row = None
    if isinstance(data, list):
        row = next((r for r in data if str(r.get("asset")) == "USDT"), None)
    try:
        available = float(row.get("availableBalance", 0)) if row else 0.0
        wallet = float(row.get("balance", 0)) if row else 0.0
    except (TypeError, ValueError):
        available, wallet = 0.0, 0.0
    return {"usdt": round(available, 8), "wallet": round(wallet, 8)}


def _futures_positions(mode: str) -> list[dict[str, Any]]:
    data = _futures_request(mode, "GET", "/fapi/v2/positionRisk")
    rows: list[dict[str, Any]] = []
    for item in data if isinstance(data, list) else []:
        try:
            amount = float(item.get("positionAmt") or 0)
        except (TypeError, ValueError):
            continue
        if abs(amount) < 1e-12:
            continue
        try:
            entry = float(item.get("entryPrice") or 0)
            mark = float(item.get("markPrice") or 0)
            pnl = float(item.get("unRealizedProfit") or 0)
            liquidation = float(item.get("liquidationPrice") or 0)
            leverage = int(float(item.get("leverage") or 1))
        except (TypeError, ValueError):
            entry = mark = pnl = liquidation = 0.0
            leverage = 1
        rows.append(
            {
                "symbol": str(item.get("symbol") or ""),
                "side": "buy" if amount > 0 else "sell",
                "qty": abs(amount),
                "entry": entry,
                "mark": mark,
                "pnl": pnl,
                "leverage": leverage,
                "liquidation": liquidation,
                "position_side": str(item.get("positionSide") or "BOTH"),
                "notional": abs(amount) * (mark or entry),
            }
        )
    rows.sort(key=lambda r: -r["notional"])
    return rows


def _futures_set_leverage(mode: str, symbol: str, leverage: int) -> None:
    if leverage <= 1:
        return
    _futures_request(
        mode, "POST", "/fapi/v1/leverage", {"symbol": symbol, "leverage": leverage}
    )


def _futures_place_order(mode: str, params: dict[str, Any]) -> dict[str, Any]:
    data = _futures_request(mode, "POST", "/fapi/v1/order", params)
    if not isinstance(data, dict):
        raise BinanceError("رد غير مفهوم من Binance Futures", "binance_error")
    return data


def _futures_cancel_symbol_orders(mode: str, symbol: str) -> None:
    try:
        _futures_request(mode, "DELETE", "/fapi/v1/allOpenOrders", {"symbol": symbol})
    except BinanceError:
        pass


def _futures_order_price(data: dict[str, Any], fallback: float) -> float:
    try:
        avg = float(data.get("avgPrice") or 0)
    except (TypeError, ValueError):
        avg = 0.0
    if avg > 0:
        return avg
    try:
        executed = float(data.get("executedQty") or 0)
        quote = float(data.get("cumQuote") or 0)
        if executed > 0 and quote > 0:
            return quote / executed
    except (TypeError, ValueError):
        pass
    return fallback


def _futures_protection(
    mode: str,
    symbol: str,
    side: str,
    entry: float,
    sl_pct: float,
    tp_pct: float,
    tick: str,
) -> dict[str, Any]:
    result: dict[str, Any] = {"sl": None, "tp": None, "warnings": []}
    if sl_pct <= 0 and tp_pct <= 0:
        return result
    direction = 1 if side == "buy" else -1
    close_side = "SELL" if side == "buy" else "BUY"

    for kind, pct in (("sl", sl_pct), ("tp", tp_pct)):
        if not (pct > 0):
            continue
        pct = min(20.0, max(0.05, pct))
        raw = entry * (1 - direction * pct / 100) if kind == "sl" else entry * (1 + direction * pct / 100)
        stop_price = _round_to_tick(raw, tick)
        if not (stop_price > 0) or abs(stop_price - entry) < 1e-12:
            continue
        params = {
            "symbol": symbol,
            "side": close_side,
            "type": "STOP_MARKET" if kind == "sl" else "TAKE_PROFIT_MARKET",
            "stopPrice": _fmt_tick(stop_price, tick),
            "closePosition": "true",
            "workingType": "MARK_PRICE",
            "priceProtect": "TRUE",
        }
        try:
            data = _futures_place_order(mode, params)
            result[kind] = {
                "order_id": data.get("orderId"),
                "price": stop_price,
                "pct": round(pct, 2),
            }
        except BinanceError as exc:
            label = "وقف الخسارة" if kind == "sl" else "الهدف"
            result["warnings"].append(f"اتفتحت الصفقة لكن {label} ما اتحطّش: {exc.message}")
    return result


def _exec_state() -> dict[str, Any]:
    mode = _exec_mode()
    max_usdt = _exec_max_usdt()
    testnet_key, testnet_secret = _testnet_credentials()
    key, secret = _futures_credentials(mode) if mode != "off" else ("", "")
    ready = bool(key and secret)
    state: dict[str, Any] = {
        "mode": mode,
        "max_usdt": max_usdt,
        "ready": ready,
        "testnet_linked": bool(testnet_key and testnet_secret),
        "key_masked": _mask_key(key) if ready else "",
        "futures": None,
        "futures_error": "",
    }
    if ready:
        try:
            state["futures"] = {
                "balance": _futures_balance(mode),
                "positions": _futures_positions(mode),
            }
        except BinanceError as exc:
            state["futures_error"] = exc.message
    return state


def _execute_market_order(mode: str, payload: dict[str, Any]) -> dict[str, Any]:
    """التنفيذ الفعلي لأمر سوق على Binance Futures — مسار واحد مشترك بين الواجهة والكوبايلوت.

    بيقبل quantity (كمية الأصل) أو notional_usdt (حجم بالدولار) — واحد منهم على الأقل.
    بيرفع TradeError برسالة عربية وكود واضح عند أي مشكلة.
    """
    base = str(payload.get("symbol", "")).strip()
    side = str(payload.get("side", "buy")).strip().lower()
    if side not in ("buy", "sell"):
        raise TradeError("اتجاه الصفقة غير صالح", code="binance_param")
    try:
        qty = float(payload.get("quantity", 0) or 0)
        notional_usdt = float(payload.get("notional_usdt", 0) or 0)
        lev = int(float(payload.get("leverage", 1) or 1))
        sl_pct = float(payload.get("sl_pct", 0) or 0)
        tp_pct = float(payload.get("tp_pct", 0) or 0)
    except (TypeError, ValueError):
        raise TradeError("بيانات الأمر غير صالحة", code="binance_param")
    if not (qty > 0) and not (notional_usdt > 0):
        raise TradeError("الكمية غير صالحة", code="binance_param")
    lev = min(EXEC_LEVERAGE_MAX, max(1, lev))
    sl_pct = min(20.0, max(0.0, sl_pct))
    tp_pct = min(20.0, max(0.0, tp_pct))

    with _FUT_EXEC_LOCK:
        try:
            symbol, info = _futures_resolve_symbol(mode, base)
            step = _futures_filter(info, "LOT_SIZE", "stepSize", "0")
            min_qty = float(_futures_filter(info, "LOT_SIZE", "minQty", "0") or 0)
            tick = _futures_filter(info, "PRICE_FILTER", "tickSize", "0")
            min_notional = float(
                _futures_filter(info, "MIN_NOTIONAL", "notional", str(EXEC_MIN_NOTIONAL))
                or EXEC_MIN_NOTIONAL
            )

            mark = _futures_mark_price(mode, symbol)
            if not (qty > 0):
                qty = notional_usdt / mark if mark > 0 else 0.0
            qty = _floor_to_step(qty, step)
            if not (qty > 0) or qty < min_qty:
                raise TradeError("الكمية أقل من الحد الأدنى للزوج ده", code="binance_min")

            notional = qty * mark
            if notional < max(EXEC_MIN_NOTIONAL, min_notional):
                raise TradeError(
                    f"حجم الصفقة {notional:.2f} USDT أقل من الحد الأدنى ({max(EXEC_MIN_NOTIONAL, min_notional):.0f} USDT)",
                    code="binance_min",
                )
            max_usdt = _exec_max_usdt()
            if notional > max_usdt + 1e-9:
                raise TradeError(
                    f"حجم الصفقة {notional:.2f} USDT أكبر من الحد المسموح ({max_usdt:.0f} USDT) — غيّره من لوحة الإدارة",
                    code="binance_max",
                )

            balance = _futures_balance(mode)
            margin = notional / lev
            if margin > balance["usdt"] * 0.99 + 1e-9:
                raise TradeError(
                    f"رصيد Binance Futures غير كافي: محتاج هامش ≈ {margin:.2f} USDT والمتاح {balance['usdt']:.2f} USDT",
                    code="binance_balance",
                )

            _futures_set_leverage(mode, symbol, lev)
            order = _futures_place_order(
                mode,
                {
                    "symbol": symbol,
                    "side": side.upper(),
                    "type": "MARKET",
                    "quantity": _fmt_step(qty, step),
                    "newOrderRespType": "RESULT",
                },
            )
            entry = _futures_order_price(order, mark)
            protection = _futures_protection(mode, symbol, side, entry, sl_pct, tp_pct, tick)
        except BinanceError as exc:
            raise TradeError(exc.message, code=exc.code, status=502)
        except TradeError:
            raise
        except Exception as exc:  # pragma: no cover
            log.exception("فشل تنفيذ أمر حقيقي على Binance Futures")
            raise TradeError(f"تعذّر تنفيذ الأمر: {exc}", code="binance_error", status=502)

    return {
        "ok": True,
        "mode": mode,
        "testnet": mode == "testnet",
        "symbol": symbol,
        "side": side,
        "quantity": qty,
        "entry_price": round(entry, 10),
        "notional": round(notional, 2),
        "margin": round(margin, 2),
        "leverage": lev,
        "order_id": order.get("orderId"),
        "sl": protection.get("sl"),
        "tp": protection.get("tp"),
        "warnings": protection.get("warnings") or [],
    }



def _hash_password(password: str, salt: bytes | None = None) -> tuple[str, str]:
    salt = salt or secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, PBKDF2_ROUNDS)
    return digest.hex(), salt.hex()


def _signup_allowed(ip: str) -> bool:
    """حد بسيط ضد التسجيل الآلي: 6 حسابات كحد أقصى كل 10 دقايق لكل IP."""
    now = time.time()
    with _SIGNUP_LOCK:
        if len(_SIGNUP_HITS) > 5000:
            for key in [k for k, v in _SIGNUP_HITS.items() if not v or now - v[-1] > SIGNUP_WINDOW]:
                _SIGNUP_HITS.pop(key, None)
        hits = [t for t in _SIGNUP_HITS.get(ip, []) if now - t < SIGNUP_WINDOW]
        if len(hits) >= SIGNUP_MAX_PER_IP:
            _SIGNUP_HITS[ip] = hits
            return False
        hits.append(now)
        _SIGNUP_HITS[ip] = hits
        return True


def _plan_snapshot(plan: str, expires: float) -> dict[str, Any]:
    """حالة الباقة الفعلية: منتهية الصلاحية بترجع لـ free تلقائياً."""
    plan = str(plan or "free").strip().lower()
    expires = float(expires or 0)
    if plan not in SUBSCRIPTION_PLANS:
        return {"plan": "free", "plan_days": 0, "plan_expires": 0.0,
                "plan_expires_at": "", "plan_active": False}
    active = expires > time.time()
    return {
        "plan": plan,
        "plan_days": int(SUBSCRIPTION_PLANS[plan]["days"]),
        "plan_expires": expires,
        "plan_expires_at": (
            datetime.fromtimestamp(expires).astimezone().isoformat(timespec="seconds")
            if expires > 0 else ""
        ),
        "plan_active": active,
    }


ROLES = ("user", "admin", "super_admin")
SUPER_ADMIN_EMAIL = "bdw821305@gmail.com"
SECOND_SUPER_ADMIN_EMAIL = str(os.environ.get("SECOND_SUPER_ADMIN_EMAIL", "")).strip().lower()
# حساب الأدمن المضبوط في .env: بيدخل لوحة الإدارة والمنصة مباشرة بنفس صلاحيات السوبر أدمن.
ADMIN_EMAIL = str(os.environ.get("ADMIN_EMAIL", "")).strip().lower()
ADMIN_USERNAME = str(os.environ.get("ADMIN_USERNAME", "")).strip()


def _super_admin_emails() -> set[str]:
    emails = {SUPER_ADMIN_EMAIL}
    for extra in (SECOND_SUPER_ADMIN_EMAIL, ADMIN_EMAIL):
        if extra and "@" in extra:
            emails.add(extra)
    return emails


def _is_super_email(email: str) -> bool:
    return str(email or "").strip().lower() in _super_admin_emails()


def _user_role(row: sqlite3.Row) -> str:
    """الدور بيتحدد من السيرفر فقط: سوبر أدمن بالبريد المحدد، admin، أو user."""
    email = str(row["email"] or "").strip().lower() if "email" in row.keys() else ""
    if _is_super_email(email):
        return "super_admin"
    role = str(row["role"]).strip().lower() if "role" in row.keys() else "user"
    return "admin" if role == "admin" else "user"


def _fmt_ts(ts: float) -> str:
    return datetime.fromtimestamp(ts).astimezone().isoformat(timespec="seconds") if ts > 0 else ""


def _access_state(row: sqlite3.Row) -> dict[str, Any]:
    """حالة الوصول الفعلية: فترة التجربة (يومين) / اشتراك مدفوع نشط / منتهي.

    - السوبر أدمن مستثنى دائمًا من القفل.
    - الفترة التجريبية تبدأ عند تفعيل الحساب (trial_started_ts)، ولو الحساب أقدم من
      نظام التجربة نستخدم تاريخ الإنشاء كبداية، ومدتها 48 ساعة.
    - الباقة المدفوعة النشطة (الي مش جاية من نافذة التجربة) بتفتح وصول كامل.
    """
    keys = row.keys()
    role = _user_role(row)
    owner = role == "super_admin"
    plan = str(row["plan"] or "free") if "plan" in keys else "free"
    plan_source = str(row["plan_source"] or "") if "plan_source" in keys else ""
    expires = float(row["plan_expires"] or 0) if "plan_expires" in keys else 0.0
    snap = _plan_snapshot(plan, expires)
    trial_used = bool(row["trial_used"]) if "trial_used" in keys else False
    started = float(row["trial_started_ts"] or 0) if "trial_started_ts" in keys else 0.0
    created = float(row["created_ts"] or 0) if "created_ts" in keys else 0.0
    if started <= 0 and not owner:
        started = created
    trial_end = started + TRIAL_DAYS * 86400 if started > 0 else 0.0
    plan_active = bool(snap["plan_active"])
    # تجربة سارية: الباقة النشطة هي نفس نافذة الـ48 ساعة اللي السيرفر منحها
    trial_active = bool(
        not owner and plan_active and trial_used and started > 0
        and plan_source == "trial" and expires <= trial_end + 120
    )
    paid_active = bool(plan_active and not trial_active)
    access_locked = bool(not owner and not plan_active)
    trial_expired = bool(not owner and trial_used and not plan_active)
    return {
        "owner": owner,
        "role": role,
        "plan": plan,
        "plan_source": plan_source,
        "plan_active": plan_active,
        "trial_used": trial_used,
        "trial_active": trial_active,
        "paid_active": paid_active,
        "trial_expired": trial_expired,
        "access_locked": access_locked,
        "trial_started_ts": started,
        "trial_started_at": _fmt_ts(started),
        "trial_expires_ts": trial_end,
        "trial_expires_at": _fmt_ts(trial_end),
        "trial_days": TRIAL_DAYS,
        "bot_limit": BOT_TRIAL_LIMIT,
    }


def _profile_complete(row: sqlite3.Row) -> bool:
    """الحساب مكتمل لما يكون عنده اسم + رقم هاتف + كلمة مرور محددة."""
    keys = row.keys()
    if "profile_complete" in keys and not bool(row["profile_complete"]):
        return False
    full_name = str(row["full_name"] or "").strip() if "full_name" in keys else ""
    phone = str(row["phone"] or "").strip() if "phone" in keys else ""
    password_set = bool(row["password_set"]) if "password_set" in keys else False
    return bool(full_name and phone and password_set)


# ------------------------------------------------------------------ نظام النقاط الأسبوعي (XP)
XP_WEEKLY_GOAL = 1000       # سقف/هدف النقاط الأسبوعي المعروض
XP_PER_1000 = 40            # كل 1000$ ربح = 40 XP
XP_BIG_TRADE_BONUS = 50     # صفقة رابحة ≥ 2000$ = +50 XP
XP_BIG_TRADE_MIN = 2000.0
TRAINING_XP = 25            # تُمنح مرة واحدة لكل نموذج عند الإجابة الصحيحة في التدريب


def _week_key(ts: float | None = None) -> str:
    """مفتاح الأسبوع ISO (سنة-أسبوع) لتجميع نقاط الأسبوع الحالي."""
    dt = datetime.now() if ts is None else datetime.fromtimestamp(ts)
    iso = dt.isocalendar()
    return f"{iso[0]}-W{iso[1]:02d}"


def _xp_for_profit(profit: float) -> int:
    """XP المستحق لصفقة رابحة: 40 لكل 1000$ + بونص 50 لو الربح ≥ 2000$."""
    try:
        profit = float(profit)
    except (TypeError, ValueError):
        return 0
    if profit <= 0:
        return 0
    xp = int(profit // 1000) * XP_PER_1000
    if profit >= XP_BIG_TRADE_MIN:
        xp += XP_BIG_TRADE_BONUS
    return xp


def _admin_public(row: sqlite3.Row) -> dict[str, Any]:
    """بيانات الأدمن اللي ترجع للوحة — من غير أي هاش أو سر."""
    keys = row.keys()
    return {
        "id": row["id"],
        "trader_id": _trader_id_for_row(row),
        "username": row["username"],
        "email": row["email"],
        "full_name": (row["full_name"] if "full_name" in keys else "") or "",
        "role": _user_role(row),
        "avatar": (row["avatar"] if "avatar" in keys else "") or "",
    }


def trader_id_for(user_id: Any) -> str:
    """Fallback قديم فقط — المعرّف الفعلي بيتقرأ من عمود users.trader_id."""
    try:
        number = int(user_id)
    except (TypeError, ValueError):
        return f"{TRADER_ID_PREFIX}-0000"
    return f"{TRADER_ID_PREFIX}-{max(0, number):04d}"


def _public_user(row: sqlite3.Row) -> dict[str, Any]:
    keys = row.keys()
    plan = row["plan"] if "plan" in keys else "free"
    expires = float(row["plan_expires"]) if "plan_expires" in keys else 0.0
    snap = _plan_snapshot(plan, expires)
    role = _user_role(row)
    # المالك / Super Admin: وصول كامل لكل الأدوات والبوت — من غير ما يحتاج باقة
    owner = role == "super_admin"
    access = _access_state(row)
    plan_source = access["plan_source"]
    trial_active = access["trial_active"]
    if trial_active:
        plan_label = f"باقة تجريبية · {TRIAL_DAYS} أيام"
    elif snap["plan_active"]:
        plan_label = str(SUBSCRIPTION_PLANS.get(snap["plan"], {}).get("label") or "باقة نشطة")
    else:
        plan_label = "بدون باقة"
    return {
        "id": row["id"],
        "trader_id": _trader_id_for_row(row),
        "username": row["username"],
        "email": row["email"],
        "created_at": row["created_at"],
        "created_ts": row["created_ts"],
        "plan": "yearly" if owner else (snap["plan"] if snap["plan_active"] else "free"),
        "stored_plan": plan,
        "plan_expires": snap["plan_expires"],
        "plan_expires_at": snap["plan_expires_at"],
        "plan_active": True if owner else snap["plan_active"],
        "full_access": owner,
        "role": role,
        "is_admin": owner,
        "is_staff": role in ("admin", "super_admin"),
        "active": bool(row["active"]) if "active" in keys else True,
        "provider": (row["auth_provider"] if "auth_provider" in keys else "password") or "password",
        "avatar": (row["avatar"] if "avatar" in keys else "") or "",
        "full_name": (row["full_name"] if "full_name" in keys else "") or "",
        "phone": (row["phone"] if "phone" in keys else "") or "",
        "phone_country": (row["phone_country"] if "phone_country" in keys else "") or "",
        "phone_verified": bool(row["phone_verified"]) if "phone_verified" in keys else False,
        "phone_fallback_verified": bool(row["phone_fallback_verified"]) if "phone_fallback_verified" in keys else False,
        "phone_status": (
            "verified" if (row["phone_verified"] if "phone_verified" in keys else False)
            else "email_fallback" if (row["phone_fallback_verified"] if "phone_fallback_verified" in keys else False)
            else "unverified" if ((row["phone"] if "phone" in keys else "") or "")
            else "missing"
        ),
        "email_verified": bool(row["email_verified"]) if "email_verified" in keys else True,
        "account_note": (row["account_note"] if "account_note" in keys else "") or "",
        "status": (row["status"] if "status" in keys else "active") or "active",
        "trial_used": bool(row["trial_used"]) if "trial_used" in keys else False,
        "trial_active": trial_active,
        "trial_days": TRIAL_DAYS,
        "trial_expired": access["trial_expired"],
        "trial_started_at": access["trial_started_at"],
        "trial_started_ts": access["trial_started_ts"],
        "trial_expires_at": access["trial_expires_at"],
        "trial_expires_ts": access["trial_expires_ts"],
        "access_locked": access["access_locked"],
        "bot_limit": BOT_TRIAL_LIMIT,
        "plan_source": plan_source,
        "plan_label": plan_label,
        "password_set": bool(row["password_set"]) if "password_set" in keys else True,
        "balance": round(float(row["demo_balance"]), 2) if "demo_balance" in keys else 0.0,
        "needs_onboarding": not _profile_complete(row),
        "tour_done": bool(row["tour_done"]) if "tour_done" in keys else False,
    }


def _subscription_view(conn: sqlite3.Connection, row: sqlite3.Row) -> dict[str, Any]:
    """حالة الاشتراك للعرض في البروفايل: قيد الانتظار / نشط / منتهي / موقوف."""
    user = _public_user(row)
    pending = None
    try:
        pending = conn.execute(
            "SELECT plan, status, created_at FROM subscription_requests "
            "WHERE user_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1",
            (row["id"],),
        ).fetchone()
    except sqlite3.Error:
        pending = None
    if user["status"] == "suspended" or not user["active"]:
        state, label = "suspended", "موقوف"
    elif user["plan_active"]:
        state, label = "active", "نشط"
    elif pending is not None:
        state, label = "pending", "قيد الانتظار"
    elif user["stored_plan"] and user["stored_plan"] != "free":
        state, label = "expired", "منتهي"
    else:
        state, label = "free", "بدون باقة"
    days_left = 0
    if user["plan_active"] and user["plan_expires"]:
        days_left = max(0, int((user["plan_expires"] - time.time()) // 86400) + (1 if user["plan_expires"] > time.time() else 0))
    return {
        "state": state,
        "label": label,
        "plan": user["plan"] if user["plan_active"] else (user["stored_plan"] or "free"),
        "plan_label": user["plan_label"],
        "expires_at": user["plan_expires_at"],
        "expires_ts": user["plan_expires"],
        "days_left": days_left,
        "trial_active": user["trial_active"],
        "trial_used": user["trial_used"],
        "pending_plan": (pending["plan"] if pending else ""),
        "pending_since": (pending["created_at"] if pending else ""),
    }


def _bot_used_since(conn: sqlite3.Connection, user_id: int, since_ts: float) -> int:
    try:
        return int(
            conn.execute(
                "SELECT COUNT(*) FROM bot_usage WHERE user_id = ? AND created_ts >= ?",
                (int(user_id), float(since_ts or 0)),
            ).fetchone()[0]
        )
    except (sqlite3.Error, TypeError, ValueError):
        return 0


def _bot_quota(conn: sqlite3.Connection, row: sqlite3.Row) -> dict[str, Any]:
    """حصة أسئلة المساعد: غير محدودة للمشترك/السوبر أدمن، 10 أسئلة في التجربة، مقفولة بعدها."""
    state = _access_state(row)
    if state["owner"] or state["paid_active"]:
        return {
            "tier": "unlimited", "limit": None, "used": 0, "remaining": None,
            "blocked": False, "trial_expires_at": "",
        }
    used = _bot_used_since(conn, int(row["id"]), state["trial_started_ts"])
    if state["trial_active"]:
        remaining = max(0, BOT_TRIAL_LIMIT - used)
        return {
            "tier": "trial", "limit": BOT_TRIAL_LIMIT, "used": used,
            "remaining": remaining, "blocked": remaining <= 0,
            "trial_expires_at": state["trial_expires_at"],
        }
    return {
        "tier": "locked", "limit": 0, "used": used, "remaining": 0,
        "blocked": True, "trial_expires_at": state["trial_expires_at"],
    }


def _bot_consume_trial(conn: sqlite3.Connection, row: sqlite3.Row) -> dict[str, Any] | None:
    """بيسجل سؤالًا جديدًا للمستخدم التجريبي بشكل ذري. بيرجع None لو مسموح بلا حدود."""
    state = _access_state(row)
    if state["owner"] or state["paid_active"]:
        return None
    if not state["trial_active"]:
        return {"tier": "locked", "limit": 0, "used": 0, "remaining": 0, "blocked": True}
    uid = int(row["id"])
    with _DB_LOCK:
        used = _bot_used_since(conn, uid, state["trial_started_ts"])
        if used >= BOT_TRIAL_LIMIT:
            return {
                "tier": "trial", "limit": BOT_TRIAL_LIMIT, "used": used,
                "remaining": 0, "blocked": True, "trial_expires_at": state["trial_expires_at"],
            }
        try:
            conn.execute(
                "INSERT INTO bot_usage (user_id, created_ts) VALUES (?, ?)", (uid, time.time())
            )
            conn.commit()
        except sqlite3.Error:
            try:
                conn.rollback()
            except sqlite3.Error:
                pass
            log.exception("تعذّر تسجيل استخدام المساعد للمستخدم #%s", uid)
        used += 1
    remaining = max(0, BOT_TRIAL_LIMIT - used)
    # السؤال الحالي اتقبل واتحسب؛ القفل بيبدأ من السؤال اللي بعده
    return {
        "tier": "trial", "limit": BOT_TRIAL_LIMIT, "used": used,
        "remaining": remaining, "blocked": False,
        "trial_expires_at": state["trial_expires_at"],
    }


def _google_client_id() -> str:
    """معرّف OAuth العام لجوجل — مش سر، وبيتقري من متغيرات البيئة (بعد تحميل .env).

    الاسم الرسمي GOOGLE_CLIENT_ID، مع دعم أسماء بديلة شائعة لتجنب أخطاء الكتابة.
    """
    for name in ("GOOGLE_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_CLIENTID"):
        value = os.environ.get(name, "").strip().strip("\"'").strip()
        if value:
            return value
    return ""


def _verify_google_credential(credential: str, client_id: str) -> dict[str, Any]:
    """التحقق من ID Token جوجل عبر خدمة tokeninfo الرسمية (بدون أي بيانات سرية)."""
    credential = str(credential or "").strip()
    if not credential:
        raise ValueError("بيانات دخول جوجل ناقصة")
    if len(credential) > GOOGLE_CREDENTIAL_MAX:
        raise ValueError("بيانات دخول جوجل غير صالحة")
    url = GOOGLE_TOKENINFO_URL + "?" + urlencode({"id_token": credential})
    try:
        with urllib.request.urlopen(url, timeout=GOOGLE_TOKEN_TIMEOUT) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError:
        raise ValueError("تعذّر التحقق من حساب جوجل — جرّب تاني")
    except (urllib.error.URLError, TimeoutError, OSError):
        raise ValueError("خدمة جوجل مش متاحة دلوقتي — جرّب بعد شوية")
    except (ValueError, binascii.Error):
        raise ValueError("رد جوجل غير صالح")
    if not isinstance(payload, dict):
        raise ValueError("رد جوجل غير صالح")

    aud = str(payload.get("aud") or "")
    if client_id and aud != client_id:
        raise ValueError("حساب جوجل مش متوافق مع إعدادات المنصة")
    iss = str(payload.get("iss") or "")
    if iss not in GOOGLE_ISSUERS:
        raise ValueError("مصدر توكن جوجل غير موثوق")
    try:
        exp = float(payload.get("exp") or 0)
    except (TypeError, ValueError):
        exp = 0.0
    if exp <= time.time():
        raise ValueError("انتهت صلاحية دخول جوجل — جرّب تاني")
    if str(payload.get("email_verified")).lower() not in ("true", "1"):
        raise ValueError("لازم تأكد بريدك الإلكتروني في جوجل الأول")

    email = str(payload.get("email") or "").strip().lower()
    sub = str(payload.get("sub") or "").strip()
    if not EMAIL_RE.match(email):
        raise ValueError("بريد حساب جوجل غير صالح")
    if not sub:
        raise ValueError("معرّف حساب جوجل ناقص")

    return {
        "sub": sub,
        "email": email,
        "name": str(payload.get("name") or "").strip(),
        "picture": str(payload.get("picture") or "").strip(),
    }


def _unique_username(conn: sqlite3.Connection, email: str) -> str:
    """توليد اسم مستخدم مقبول من البريد، مع لاحقة عشوائية لو مكرر."""
    base = str(email or "").split("@", 1)[0]
    base = re.sub(r"[^A-Za-z0-9_.\-\u0600-\u06FF]", "", base)[:18] or "trader"
    if len(base) < 3:
        base = (base + "trader")[:18]
    candidate = base
    for _ in range(8):
        if candidate and USERNAME_RE.match(candidate):
            row = conn.execute(
                "SELECT 1 FROM users WHERE username = ? COLLATE NOCASE", (candidate,)
            ).fetchone()
            if not row:
                return candidate
        candidate = (base[:14] + "_" + secrets.token_hex(3))[:24]
    return ("g" + secrets.token_hex(6))[:24]



def _strip_unchanged_sparks(snapshot: dict[str, Any], cache: dict[str, list[float]]) -> dict[str, Any]:
    """تقليل حجم البث: منبعتش الرسم البياني تاني لو ما اتغيرش (الواجهة بتحتفظ بالقديم)."""
    for asset in snapshot.get("assets") or []:
        key = asset.get("key")
        spark = asset.get("spark")
        if not spark or not key:
            continue
        if cache.get(key) == spark:
            asset.pop("spark", None)
        else:
            cache[key] = spark
    return snapshot


def create_app(engine: MarketEngine) -> Flask:
    app = Flask(
        __name__,
        template_folder=str(PROJECT_ROOT / "templates"),
        static_folder=str(PROJECT_ROOT / "static"),
        static_url_path="/static",
    )
    app.config["TEMPLATES_AUTO_RELOAD"] = True
    app.json.ensure_ascii = False
    # خلف وكيل/نفق HTTPS (مثل Cloudflare Tunnel) لازم نصدّق هيدر X-Forwarded-Proto
    # عشان request.is_secure وروابط الكوكيز تكون صح على الموبايل.
    app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1, x_prefix=1)
    app.config.update(
        SESSION_COOKIE_HTTPONLY=True,
        SESSION_COOKIE_SAMESITE="Lax",
        SESSION_COOKIE_SECURE=False,
    )
    try:
        _init_db()
    except OSError as exc:  # pragma: no cover - صلاحيات قرص غير متوقعة
        log.warning("تعذّر تهيئة قاعدة بيانات المستخدمين: %s", exc)
    _start_sheet_backup_worker()
    log.info("لوحة الأدمن: /admin — دخول بحساب السوبر أدمن فقط")
    _gid = _google_client_id()
    if _gid:
        log.info("Google Sign-In: مفعّل — client_id ينتهي بـ …%s", _gid[-24:])
    else:
        log.warning(
            "Google Sign-In: غير مفعّل — لم يُعثر على GOOGLE_CLIENT_ID "
            "(تحقّق من ملف .env بجوار app.py أو متغيرات بيئة السيرفر)"
        )

    # ------------------------------------------------------------------ أدوات
    def fail(message: str, status: int = 400, **extra: Any) -> Response:
        payload = {"ok": False, "error": message, **extra}
        return jsonify(payload), status

    # ------------------------------------------------------------------ الجلسات
    def _cookie_flags() -> dict[str, Any]:
        secure = bool(request.is_secure)
        # Lax دايماً (حتى على HTTPS) لمنع CSRF — الكوكيز مش بتتبعت مع طلبات cross-site
        return {
            "path": "/",
            "httponly": True,
            "secure": secure,
            "samesite": "Lax",
        }

    def _issue_session(conn: sqlite3.Connection, user_id: int) -> str:
        token = security.new_session_token()
        now = time.time()
        conn.execute(
            "INSERT INTO sessions (user_id, token_hash, created_ts, expires_ts, last_seen_ts, ip, user_agent) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            (
                user_id,
                security.hash_token(token),
                now,
                now + SESSION_DAYS * 86400,
                now,
                request.remote_addr or "",
                str(request.user_agent.string or "")[:200],
            ),
        )
        conn.execute("DELETE FROM sessions WHERE expires_ts < ?", (now - 86400,))
        return token

    def _apply_session_cookie(response: Response, token: str) -> None:
        response.set_cookie(SESSION_COOKIE_NAME, token, max_age=SESSION_DAYS * 86400, **_cookie_flags())

    def _clear_session_cookie(response: Response) -> None:
        response.delete_cookie(SESSION_COOKIE_NAME, path="/")

    def _request_token() -> str:
        token = str(request.cookies.get(SESSION_COOKIE_NAME) or "").strip()
        if token:
            return token
        header = str(request.headers.get("Authorization") or "").strip()
        if header.lower().startswith("bearer "):
            return header[7:].strip()
        return ""

    def _current_user(conn: sqlite3.Connection | None = None) -> sqlite3.Row | None:
        token = _request_token()
        if not token:
            return None
        token_hash = security.hash_token(token)
        own = conn is None
        if own:
            conn = _connect_db()
        try:
            row = conn.execute(
                "SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id "
                "WHERE s.token_hash = ? AND s.expires_ts > ?",
                (token_hash, time.time()),
            ).fetchone()
            if row is None:
                return None
            try:
                conn.execute(
                    "UPDATE sessions SET last_seen_ts = ? WHERE token_hash = ?",
                    (time.time(), token_hash),
                )
                conn.commit()
            except sqlite3.OperationalError:
                # تحديث آخر ظهور تحسيني فقط — لو القاعدة مشغولة منطلبش الطلب بسببها
                try:
                    conn.rollback()
                except sqlite3.Error:
                    pass
            return row
        except sqlite3.OperationalError:
            return None
        finally:
            if own:
                conn.close()

    def _auth_required() -> Response:
        return fail("لازم تسجّل دخول الأول عشان تستخدم أدوات المنصة", status=401, code="auth_required")

    def login_required(view):
        @wraps(view)
        def wrapped(*args, **kwargs):
            row = _current_user()
            if row is None:
                return _auth_required()
            if not bool(row["active"]) or str(row["status"] or "active") == "suspended":
                return fail("الحساب موقوف — تواصل مع الدعم", status=403, code="user_suspended")
            g.pt_user = row
            return view(*args, **kwargs)

        return wrapped

    def _admin_cookie_flags() -> dict[str, Any]:
        """كوكي جلسة الإدارة: HttpOnly + SameSite=Lax + Secure على HTTPS."""
        secure = bool(
            request.is_secure
            or str(request.headers.get("X-Forwarded-Proto", "")).strip().lower() == "https"
        )
        return {"path": "/", "httponly": True, "secure": secure, "samesite": "Lax"}

    def _admin_cookie_token() -> str:
        return str(request.cookies.get(ADMIN_COOKIE_NAME) or "").strip()

    def _admin_session_hours() -> float:
        try:
            hours = float(os.environ.get("ADMIN_SESSION_HOURS", "") or ADMIN_SESSION_HOURS_DEFAULT)
        except (TypeError, ValueError):
            hours = ADMIN_SESSION_HOURS_DEFAULT
        return min(max(hours, 1.0), 72.0)

    def _admin_session_row(conn: sqlite3.Connection | None = None) -> sqlite3.Row | None:
        """يرجع صاحب جلسة الإدارة الموثّقة (من الكوكي HttpOnly) أو None."""
        token = _admin_cookie_token()
        if not token:
            return None
        own = conn is None
        if own:
            conn = _connect_db()
        try:
            token_hash = security.hash_token(token)
            row = conn.execute(
                "SELECT u.* FROM admin_sessions s JOIN users u ON u.id = s.user_id "
                "WHERE s.token_hash = ? AND s.expires_ts > ?",
                (token_hash, time.time()),
            ).fetchone()
            if row is None or _user_role(row) != "super_admin":
                return None
            if not bool(row["active"]) or str(row["status"] or "active") == "suspended":
                return None
            try:
                conn.execute(
                    "UPDATE admin_sessions SET last_seen_ts = ? WHERE token_hash = ?",
                    (time.time(), token_hash),
                )
                conn.commit()
            except sqlite3.OperationalError:
                try:
                    conn.rollback()
                except sqlite3.Error:
                    pass
            return row
        except sqlite3.OperationalError:
            return None
        finally:
            if own:
                conn.close()

    def _admin_guard():
        """حماية كل مسارات الإدارة: جلسة إدارة موثّقة أو جلسة سوبر أدمن مسجّلة.

        الزائر بياخد 401 (دخول الأدمن مطلوب)، والمستخدم العادي 403 من غير
        أي تفاصيل عن وجود لوحة إدارة أو بياناتها.
        """
        admin_row = _admin_session_row()
        row = admin_row if admin_row is not None else _current_user()
        if row is None:
            return fail("سجّل دخول الأدمن الأول عشان تفتح لوحة الإدارة", status=401, code="admin_auth_required")
        if _user_role(row) != "super_admin":
            return fail("مفيش صلاحية للوصول", status=403, code="admin_only")
        if not bool(row["active"]) or str(row["status"] or "active") == "suspended":
            return fail("الحساب موقوف — تواصل مع الدعم", status=403, code="user_suspended")
        g.pt_user = row
        g.admin_session = admin_row is not None
        return None

    def _staff_guard():
        """حماية المسارات الإشرافية: super_admin أو admin (مشرف).

        المشرف بيشوف ويشرف بس — أي عملية خطيرة متبقية على _admin_guard.
        """
        admin_row = _admin_session_row()
        row = admin_row if admin_row is not None else _current_user()
        if row is None:
            return fail("سجّل دخول الأدمن الأول عشان تفتح لوحة الإدارة", status=401, code="admin_auth_required")
        if _user_role(row) not in ("super_admin", "admin"):
            return fail("مفيش صلاحية للوصول", status=403, code="admin_only")
        g.pt_user = row
        g.admin_session = admin_row is not None
        return None

    # ------------------------------------------------------------------ OTP
    class _OtpError(RuntimeError):
        def __init__(self, code: str, message: str, status: int = 400, retry_after: int = 0):
            super().__init__(message)
            self.code = code
            self.message = message
            self.status = status
            self.retry_after = retry_after

    def _otp_resend_wait(conn: sqlite3.Connection, user_id: int, purpose: str) -> int:
        row = conn.execute(
            "SELECT created_ts FROM email_otps WHERE user_id = ? AND purpose = ? "
            "ORDER BY id DESC LIMIT 1",
            (user_id, purpose),
        ).fetchone()
        if not row:
            return 0
        elapsed = time.time() - float(row["created_ts"] or 0)
        remaining = int(OTP_RESEND_SECONDS - elapsed)
        return max(0, remaining)

    def _otp_log_fallback(
        user_row: sqlite3.Row, purpose: str, code: str, reason: str
    ) -> dict[str, Any]:
        """الإيميل مش متاح (SMTP / قيود استضافة) — الكود يتسجل في اللوج والدخول بيكمّل.

        صف الكود بيفضل صالح في قاعدة البيانات لحد انتهاء مدته، فالتفعيل يقدر يتم.
        """
        email = str(user_row["email"] or "")
        log.warning(
            "OTP-FALLBACK (%s) — user=%s purpose=%s email=%s code=%s",
            reason,
            user_row["id"],
            purpose,
            email,
            code,
        )
        return {
            "channel": "debug" if OTP_DEBUG else "server_log",
            "resend_after": OTP_RESEND_SECONDS,
            "email": security.mask_email(email),
            "email_sent": False,
        }

    def _send_otp(
        conn: sqlite3.Connection,
        user_row: sqlite3.Row,
        purpose: str,
        target: str = "",
    ) -> dict[str, Any]:
        user_id = int(user_row["id"])
        wait = _otp_resend_wait(conn, user_id, purpose)
        if wait > 0:
            raise _OtpError("otp_cooldown", f"استنى {wait} ثانية قبل طلب كود جديد", 429, wait)
        hourly = conn.execute(
            "SELECT COUNT(*) AS n FROM email_otps WHERE user_id = ? AND created_ts > ?",
            (user_id, time.time() - 3600),
        ).fetchone()
        if hourly and int(hourly["n"] or 0) >= 6:
            raise _OtpError("otp_rate_limited", "طلبت أكواد كتير — جرّب بعد ساعة", 429)
        code = security.new_otp_code()
        nonce = secrets.token_hex(8)
        now = time.time()
        cur = conn.execute(
            "INSERT INTO email_otps (user_id, purpose, target, code_hash, nonce, expires_ts, "
            "attempts, max_attempts, created_ts, sent_ts, ip) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)",
            (
                user_id,
                purpose,
                target or str(user_row["email"] or ""),
                security.hash_otp(code, nonce, _SECRETS_KEY),
                nonce,
                now + OTP_TTL_MINUTES * 60,
                OTP_MAX_ATTEMPTS,
                now,
                now,
                request.remote_addr or "",
            ),
        )
        otp_id = int(cur.lastrowid)
        try:
            notifications.deliver_otp(
                code=code,
                purpose=purpose,
                ttl_minutes=OTP_TTL_MINUTES,
                email=str(user_row["email"] or ""),
                full_name=str(user_row["full_name"] or "") if "full_name" in user_row.keys() else "",
            )
        except notifications.NotConfigured:
            # SMTP مش متظبط — الكود يتسجل في اللوج بدل ما نوقف التسجيل/الدخول
            return _otp_log_fallback(user_row, purpose, code, "smtp_not_configured")
        except Exception as exc:  # SMTP/شبكة/قيود استضافة — مايوقفش الدخول أو التسجيل
            return _otp_log_fallback(
                user_row, purpose, code, f"{exc.__class__.__name__}: {exc}"[:160]
            )
        if OTP_DEBUG:
            log.warning("OTP DEBUG — user=%s purpose=%s code=%s (للتطوير فقط)", user_id, purpose, code)
        return {
            "channel": "email",
            "resend_after": OTP_RESEND_SECONDS,
            "email": security.mask_email(str(user_row["email"] or "")),
            "email_sent": True,
        }

    def _consume_otp(conn: sqlite3.Connection, user_id: int, purpose: str, code: str) -> None:
        code = str(code or "").strip()
        if not (code.isdigit() and len(code) == 6):
            raise _OtpError("otp_invalid", "كود التحقق لازم يكون 6 أرقام", 400)
        row = conn.execute(
            "SELECT * FROM email_otps WHERE user_id = ? AND purpose = ? AND consumed_ts = 0 "
            "ORDER BY id DESC LIMIT 1",
            (user_id, purpose),
        ).fetchone()
        if row is None:
            raise _OtpError("otp_missing", "مفيش كود نشط — اطلب كود جديد", 400)
        if float(row["expires_ts"]) <= time.time():
            raise _OtpError("otp_expired", "انتهت صلاحية الكود — اطلب كود جديد", 400)
        if int(row["attempts"]) >= int(row["max_attempts"]):
            raise _OtpError("otp_locked", "محاولات كثيرة غلط — اطلب كود جديد", 429)
        if not security.otp_matches(code, str(row["nonce"]), _SECRETS_KEY, str(row["code_hash"])):
            conn.execute("UPDATE email_otps SET attempts = attempts + 1 WHERE id = ?", (row["id"],))
            conn.commit()
            left = int(row["max_attempts"]) - int(row["attempts"]) - 1
            raise _OtpError("otp_invalid", f"الكود غلط — باقي {max(0, left)} محاولات", 400)
        now = time.time()
        conn.execute("UPDATE email_otps SET consumed_ts = ? WHERE id = ?", (now, row["id"]))
        conn.execute(
            "UPDATE email_otps SET consumed_ts = ? WHERE user_id = ? AND purpose = ? AND consumed_ts = 0",
            (now, user_id, purpose),
        )
        conn.commit()

    # ------------------------------------------------------------------ تجربة يومين
    def _grant_trial(conn: sqlite3.Connection, user_id: int) -> bool:
        """باقة تجريبية تلقائية أول مرة يتفعّل الحساب (يومين) — مرة واحدة لكل حساب."""
        row = conn.execute(
            "SELECT plan, plan_expires, trial_used FROM users WHERE id = ?", (user_id,)
        ).fetchone()
        if row is None or bool(row["trial_used"]):
            return False
        if str(row["plan"] or "free") != "free" and float(row["plan_expires"] or 0) > time.time():
            conn.execute("UPDATE users SET trial_used = 1 WHERE id = ?", (user_id,))
            return False
        now = time.time()
        conn.execute(
            "UPDATE users SET plan = 'weekly', plan_expires = ?, plan_source = 'trial', "
            "trial_used = 1, trial_started_ts = ? WHERE id = ?",
            (now + TRIAL_DAYS * 86400, now, user_id),
        )
        return True

    def _load_user(conn: sqlite3.Connection, user_id: int) -> sqlite3.Row | None:
        try:
            uid = int(user_id or 0)
        except (TypeError, ValueError):
            return None
        if uid <= 0:
            return None
        return conn.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()

    @app.before_request
    def _cookies_policy_for_scheme() -> Response | None:
        """كوكيز: SameSite=Lax + Secure على HTTPS، مع فحص أصل الطلبات المتغيرة (CSRF)."""
        secure = bool(request.is_secure)
        app.config["SESSION_COOKIE_SECURE"] = secure
        app.config["SESSION_COOKIE_SAMESITE"] = "Lax"
        app.config["PREFERRED_URL_SCHEME"] = "https" if secure else "http"

        # حماية إضافية لمسارات الـ API اللي بتغيّر بيانات: لازم الطلب يكون من نفس الأصل
        if request.method in ("POST", "PUT", "PATCH", "DELETE") and request.path.startswith("/api/"):
            fetch_site = str(request.headers.get("Sec-Fetch-Site") or "").strip().lower()
            if fetch_site == "cross-site":
                return fail("الطلب مرفوض — أصل غير موثوق", status=403, code="csrf_blocked")
            origin = str(request.headers.get("Origin") or "").strip()
            if origin and origin != "null":
                allowed = {request.host_url.rstrip("/")}
                host = str(request.host or "").strip().lower()
                if host:
                    allowed.add(f"https://{host}")
                    allowed.add(f"http://{host}")
                if origin.rstrip("/") not in allowed:
                    return fail("الطلب مرفوض — أصل غير موثوق", status=403, code="csrf_blocked")
            elif origin == "null":
                return fail("الطلب مرفوض — أصل غير موثوق", status=403, code="csrf_blocked")
        return None

    @app.after_request
    def _no_cache(response: Response) -> Response:
        if request.path.startswith(("/api/", "/static/")):
            response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate"
        if request.path == "/admin":
            response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, private"
            response.headers["X-Robots-Tag"] = "noindex, nofollow"
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        return response

    @app.before_request
    def _guard_legacy_bot() -> Response | None:
        """حماية المحلل المحلي القديم (/api/chat و /api/agent) بنفس قواعد التجربة والحد.

        الحسابات المقفولة أو اللي خلصت حدها مايقدرش يلف حول المساعد من مسار تاني.
        الزائر غير المسجّل بيفضل زي الأول (العرض التجريبي بدون حساب).
        """
        if request.method != "POST" or request.path not in ("/api/chat", "/api/agent"):
            return None
        row = _current_user()
        if row is None:
            return None
        state = _access_state(row)
        if state["access_locked"]:
            return fail(
                f"انتهت فترة التجربة المجانية ({TRIAL_DAYS} يوم) من غير اشتراك نشط — فعّل اشتراكك لمتابعة التداول واستخدام المساعد",
                status=403, code="trial_expired",
            )
        if state["trial_active"]:
            quota_conn = _connect_db()
            try:
                usage = _bot_consume_trial(quota_conn, row)
            finally:
                quota_conn.close()
            if usage is not None and usage.get("blocked"):
                return fail(
                    f"انتهى حد الأسئلة المجانية ({BOT_TRIAL_LIMIT} أسئلة خلال {TRIAL_DAYS} أيام من التجربة) — فعّل اشتراكك لمتابعة ردود المساعد",
                    status=403, code="bot_limit_reached", usage=usage,
                )
        return None

    # ------------------------------------------------------------------ الصفحة
    @app.get("/")
    def index() -> str:
        boot = engine.snapshot()
        return render_template("index.html", boot=boot)

    @app.get("/register")
    def register_page() -> str:
        return render_template("index.html", boot=engine.snapshot(), auth_page="register")

    @app.get("/admin")
    def admin_page():
        """صفحة لوحة الإدارة — الهيكل فقط (بدون أي بيانات).

        البيانات كلها بتيجي من /api/admin/* المحمية، فالزائر بيشوف شاشة الدخول
        ومش بيقدر يقرأ أي بيانات إدارة حتى لو فتح الصفحة مباشرة.
        """
        return render_template("admin.html")

    # ------------------------------------------------------------------ جلسة الإدارة
    @app.get("/api/admin/session")
    def admin_session_info() -> Response:
        """حالة جلسة الإدارة الحالية — من غير أي بيانات حساسة."""
        admin_row = _admin_session_row()
        row = admin_row if admin_row is not None else _current_user()
        # فحص الجلسة مش بيانات إدارة: بيرجع 200 مع ok=false عشان الواجهة تفتح شاشة الدخول بهدوء
        if row is None:
            return jsonify({"ok": False, "admin": None, "code": "admin_auth_required"})
        role = _user_role(row)
        if role not in ("super_admin", "admin"):
            return jsonify({"ok": False, "admin": None, "code": "admin_only"})
        expires = 0.0
        token = _admin_cookie_token()
        if admin_row is not None and token:
            conn = _connect_db()
            try:
                found = conn.execute(
                    "SELECT expires_ts FROM admin_sessions WHERE token_hash = ?",
                    (security.hash_token(token),),
                ).fetchone()
                if found is not None:
                    expires = float(found["expires_ts"] or 0)
            finally:
                conn.close()
        return jsonify(
            {
                "ok": True,
                "admin": _admin_public(row),
                "via": "admin_session" if admin_row is not None else "user_session",
                "expires_ts": expires,
            }
        )

    @app.post("/api/admin/login")
    def admin_login_route() -> Response:
        """دخول لوحة الإدارة: كلمة مرور الأدمن من .env + جلسة إدارة موثّقة."""
        ip = request.remote_addr or ""
        if not _rate_allowed(f"admin-login:{ip}", ADMIN_LOGIN_MAX_ATTEMPTS, 300.0):
            return fail("محاولات دخول كتير — استنى شوية وجرّب تاني", status=429, code="rate_limited")
        if request.content_length and request.content_length > 4096:
            return fail("الطلب أكبر من اللازم", status=413, code="too_large")
        payload = request.get_json(silent=True) or {}
        if not isinstance(payload, dict):
            payload = {}
        password = str(payload.get("password") or "")
        identifier = str(payload.get("username") or payload.get("email") or "").strip()
        if not password:
            return fail("اكتب كلمة مرور الأدمن", code="admin_password_required")
        if len(password) > 128:
            return fail("كلمة المرور طويلة جدًا", code="admin_password_invalid")

        env_password = str(os.environ.get("ADMIN_PASSWORD", "")).strip()
        env_hash = str(os.environ.get("ADMIN_PASSWORD_HASH", "")).strip()
        env_configured = bool(env_password or env_hash)

        conn = _connect_db()
        try:
            row: sqlite3.Row | None = None
            verified = False
            if env_password:
                verified = hmac.compare_digest(password, env_password)
            elif env_hash:
                verified = security.verify_password(password, env_hash, "")

            if verified:
                if identifier:
                    row = conn.execute(
                        "SELECT * FROM users WHERE username = ? COLLATE NOCASE OR email = ? COLLATE NOCASE LIMIT 1",
                        (identifier, identifier.lower()),
                    ).fetchone()
                    if row is not None and _user_role(row) != "super_admin":
                        row = None
                if row is None:
                    admin_email = str(os.environ.get("ADMIN_EMAIL", "")).strip().lower()
                    admin_username = str(os.environ.get("ADMIN_USERNAME", "")).strip()
                    if admin_email:
                        row = conn.execute(
                            "SELECT * FROM users WHERE lower(email) = ? LIMIT 1", (admin_email,)
                        ).fetchone()
                    if row is None and admin_username:
                        row = conn.execute(
                            "SELECT * FROM users WHERE username = ? COLLATE NOCASE LIMIT 1", (admin_username,)
                        ).fetchone()
                    if row is None:
                        row = conn.execute(
                            "SELECT * FROM users WHERE role = 'super_admin' ORDER BY id ASC LIMIT 1"
                        ).fetchone()
                if row is None:
                    return fail(
                        "مفيش حساب أدمن مربوط بالمنصة — اضبط ADMIN_EMAIL في .env",
                        status=503,
                        code="admin_account_missing",
                    )
            elif not env_configured:
                # توافق خلفي: لو مفيش كلمة مرور في .env، نستخدم حساب السوبر أدمن الحالي.
                if identifier:
                    row = conn.execute(
                        "SELECT * FROM users WHERE username = ? COLLATE NOCASE OR email = ? COLLATE NOCASE LIMIT 1",
                        (identifier, identifier.lower()),
                    ).fetchone()
                else:
                    row = conn.execute(
                        "SELECT * FROM users WHERE role = 'super_admin' ORDER BY id ASC LIMIT 1"
                    ).fetchone()
                if row is not None and not (
                    _user_role(row) == "super_admin"
                    and security.verify_password(
                        password, str(row["password_hash"]), str(row["password_salt"])
                    )
                ):
                    row = None

            if row is None or _user_role(row) != "super_admin":
                log.warning("محاولة دخول أدمن مرفوضة من %s", ip)
                return fail("كلمة مرور الأدمن غير صحيحة", status=401, code="admin_bad_credentials")
            if not bool(row["active"]) or str(row["status"] or "active") == "suspended":
                return fail("الحساب موقوف — تواصل مع الدعم", status=403, code="user_suspended")

            token = security.new_session_token()
            now = time.time()
            expires_ts = now + _admin_session_hours() * 3600
            with _DB_LOCK:
                conn.execute(
                    "INSERT INTO admin_sessions (user_id, token_hash, created_ts, expires_ts, last_seen_ts, ip, user_agent) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (
                        int(row["id"]),
                        security.hash_token(token),
                        now,
                        expires_ts,
                        now,
                        ip,
                        str(request.user_agent.string or "")[:200],
                    ),
                )
                conn.execute("DELETE FROM admin_sessions WHERE expires_ts < ?", (now - 86400,))
                conn.commit()
        finally:
            conn.close()

        response = jsonify(
            {
                "ok": True,
                "admin": _admin_public(row),
                "expires_ts": expires_ts,
                "expires_in": int(max(0, expires_ts - now)),
            }
        )
        response.set_cookie(
            ADMIN_COOKIE_NAME, token, max_age=int(max(60, expires_ts - now)), **_admin_cookie_flags()
        )
        response.headers["Cache-Control"] = "no-store, private"
        return response

    @app.post("/api/admin/logout")
    def admin_logout_route() -> Response:
        """إنهاء جلسة الإدارة (وكل جلسات الأدمن) + جلسة المستخدم الحالية."""
        token = _admin_cookie_token()
        user_token = _request_token()
        try:
            conn = _connect_db()
            try:
                with _DB_LOCK:
                    if token:
                        row = conn.execute(
                            "SELECT user_id FROM admin_sessions WHERE token_hash = ?",
                            (security.hash_token(token),),
                        ).fetchone()
                        conn.execute(
                            "DELETE FROM admin_sessions WHERE token_hash = ?", (security.hash_token(token),)
                        )
                        if row is not None:
                            conn.execute(
                                "DELETE FROM admin_sessions WHERE user_id = ?", (int(row["user_id"]),)
                            )
                    if user_token:
                        conn.execute(
                            "DELETE FROM sessions WHERE token_hash = ?", (security.hash_token(user_token),)
                        )
                    conn.commit()
            finally:
                conn.close()
        except sqlite3.Error:
            log.exception("تعذّر إنهاء جلسة الإدارة")
        response = jsonify({"ok": True, "message": "تم تسجيل خروج الأدمن"})
        response.delete_cookie(ADMIN_COOKIE_NAME, path="/")
        _clear_session_cookie(response)
        response.headers["Cache-Control"] = "no-store, private"
        return response

    @app.get("/api/admin/sheet")
    def admin_sheet_route() -> Response:
        """قراءة Google Apps Script من السيرفر فقط — رابط الـ Webhook مش بيتعرض للواجهة."""
        denied = _admin_guard()
        if denied is not None:
            return denied
        ok, headers, rows, error = notifications.fetch_sheet_rows(limit=50)
        if not ok:
            messages = {
                "sheet_not_configured": "رابط Google Sheet مش مضبوط على السيرفر",
                "sheet_url_blocked": "رابط Google Sheet مرفوض لأسباب أمنية",
                "sheet_bad_json": "رد Google Sheet مش JSON صالح",
                "sheet_bad_shape": "شكل بيانات Google Sheet غير متوقع",
                "sheet_unavailable": "تعذّر الوصول لـ Google Sheet دلوقتي",
            }
            # 200 مع ok=false: فشل قراءة الشيت مش خطأ في الواجهة ولا بيعطّلها، ومفيش أي تفاصيل حساسة
            return jsonify(
                {"ok": False, "code": error, "error": messages.get(error, "تعذّر قراءة Google Sheet")}
            )
        return jsonify(
            {"ok": True, "headers": headers, "rows": rows, "count": len(rows), "source": "google-sheet"}
        )

    @app.get("/favicon.ico")
    def favicon() -> Response:
        """أيقونة المتصفح بهوية BallourTrade."""
        return app.send_static_file("img/favicon.ico")

    # ------------------------------------------------------------------ الحسابات
    @app.get("/api/auth/status")
    def auth_status() -> Response:
        private = _private_mode()
        return jsonify(
            {
                "ok": True,
                "private_mode": private,
                "registration_open": not private,
            }
        )

    @app.post("/api/auth/register")
    def register_user() -> Response:
        payload = request.get_json(silent=True) or {}
        if request.content_length and request.content_length > 16384:
            return fail("الطلب أكبر من اللازم", status=413, code="too_large")

        if _private_mode():
            return fail(
                "التسجيل مقفول مؤقتاً — المنصة في الوضع الخاص",
                status=403,
                code="registration_closed",
            )

        full_name = str(payload.get("full_name", "")).strip()
        username = str(payload.get("username", "")).strip()
        email = str(payload.get("email", "")).strip().lower()
        password = str(payload.get("password", ""))
        raw_phone = str(payload.get("phone", "")).strip()
        phone_region = str(payload.get("phone_country", "")).strip().upper()

        if not FULL_NAME_RE.match(full_name):
            return fail("اكتب اسمك الكامل (حرفين على الأقل، بدون رموز غريبة)", code="invalid_full_name")
        if not USERNAME_RE.match(username):
            return fail(
                "اسم المستخدم من 3 لـ 24 حرف، ومسموح حروف وأرقام و _ . - بس",
                code="invalid_username",
            )
        if len(email) > 254 or not EMAIL_RE.match(email):
            return fail("اكتب بريد إلكتروني صحيح", code="invalid_email")
        if len(password) < PASSWORD_MIN:
            return fail(f"كلمة المرور لازم {PASSWORD_MIN} أحرف على الأقل", code="weak_password")
        if len(password) > PASSWORD_MAX:
            return fail(f"كلمة المرور أطول من {PASSWORD_MAX} حرف", code="weak_password")
        parsed_phone = security.parse_phone(raw_phone, phone_region)
        if parsed_phone is None:
            return fail("رقم الهاتف غير صالح — اختار دولة واستخدم رقماً دولياً سليماً", code="invalid_phone")

        ip = request.remote_addr or ""
        if not _signup_allowed(ip):
            return fail("محاولات تسجيل كتير من نفس الجهاز — جرّب تاني بعد شوية", status=429, code="rate_limited")

        password_hash = security.hash_password(password)
        now = time.time()
        created_at = datetime.now().astimezone().isoformat(timespec="seconds")

        conn = _connect_db()
        try:
            if conn.execute("SELECT 1 FROM users WHERE username = ?", (username,)).fetchone():
                return fail("اسم المستخدم محجوز — جرّب اسم تاني", status=409, code="username_taken")
            if conn.execute("SELECT 1 FROM users WHERE email = ?", (email,)).fetchone():
                return fail("البريد الإلكتروني مسجل بالفعل — جرّب تسجيل الدخول", status=409, code="email_taken")
            if conn.execute(
                "SELECT 1 FROM users WHERE phone = ? AND phone <> ''", (parsed_phone["e164"],)
            ).fetchone():
                return fail("رقم الهاتف ده مستخدم في حساب تاني", status=409, code="phone_taken")
            with _DB_LOCK:
                trader_id = _next_trader_id(conn, reserve=True)
                cur = conn.execute(
                    """
                    INSERT INTO users (
                        username, email, password_hash, password_salt, created_at, created_ts, signup_ip,
                        full_name, phone, phone_country, phone_verified, email_verified,
                        status, password_set, auth_provider, trader_id
                    ) VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, ?, 0, 0, 'pending', 1, 'password', ?)
                    """,
                    (
                        username, email, password_hash, created_at, now, ip,
                        full_name, parsed_phone["e164"], parsed_phone["country"], trader_id,
                    ),
                )
                conn.commit()
            user_id = int(cur.lastrowid)
            row = _load_user(conn, user_id)
            if row is None:
                return fail("تعذّر إنشاء الحساب — جرّب تاني", status=500)
            try:
                otp_info = _send_otp(conn, row, "verify_email")
                conn.commit()
            except _OtpError as exc:
                return jsonify(
                    {
                        "ok": False,
                        "code": exc.code,
                        "error": exc.message,
                        "user_id": user_id,
                        "email": security.mask_email(email),
                    }
                ), exc.status
        finally:
            conn.close()

        log.info("حساب جديد (بانتظار التحقق): %s <%s> من %s", username, email, ip or "—")
        notifications.notify_sheet(
            "new_user", email, details=f"{username} — {full_name}", plan="pending_verification",
            name=full_name, phone=parsed_phone["e164"] if parsed_phone else "",
            user_id=user_id, trader_id=_trader_id_for_row(row),
        )
        notifications.notify_leaderboard(
            user_id=user_id,
            name=full_name or username,
            contact=email,
            plan="free",
            sub_status="pending_verification",
            equity=10000,
            net_profit=0,
            win_rate=0,
        )
        email_sent = bool(otp_info.get("email_sent", True))
        return jsonify(
            {
                "ok": True,
                "otp_required": True,
                "user_id": user_id,
                "email": otp_info["email"],
                "channel": otp_info["channel"],
                "resend_after": otp_info["resend_after"],
                "email_sent": email_sent,
                "message": (
                    "بعتنالك كود تحقق من 6 أرقام على بريدك"
                    if email_sent
                    else "اتعمل الحساب — إرسال الإيميل متوقف مؤقتاً، والكود مسجّل في لوج السيرفر"
                ),
            }
        )

    @app.post("/api/auth/verify-email")
    def verify_email() -> Response:
        payload = request.get_json(silent=True) or {}
        try:
            user_id = int(payload.get("user_id") or 0)
        except (TypeError, ValueError):
            user_id = 0
        code = str(payload.get("code") or "").strip()
        ip = request.remote_addr or ""
        if not _rate_allowed(f"otp_verify:{ip}", 15, 600.0):
            return fail("محاولات تحقق كثيرة — جرّب تاني بعد شوية", status=429, code="rate_limited")
        conn = _connect_db()
        try:
            row = _load_user(conn, user_id)
            if row is None:
                return fail("الحساب غير موجود", status=404, code="user_missing")
            if bool(row["email_verified"]):
                return fail("البريد متحقق بالفعل — سجّل الدخول", status=409, code="already_verified")
            try:
                _consume_otp(conn, user_id, "verify_email", code)
            except _OtpError as exc:
                return fail(exc.message, status=exc.status, code=exc.code)
            now = time.time()
            trial = _grant_trial(conn, user_id)
            conn.execute(
                "UPDATE users SET email_verified = 1, email_verified_ts = ?, status = 'active', "
                "last_login_ts = ? WHERE id = ?",
                (now, now, user_id),
            )
            token = _issue_session(conn, user_id)
            conn.commit()
            row = _load_user(conn, user_id)
        finally:
            conn.close()
        if row is None:
            return fail("تعذّر تفعيل الحساب", status=500)
        notifications.notify_sheet(
            "user_activated",
            str(row["email"]),
            details=str(row["username"]),
            plan=_public_user(row)["plan_label"],
            name=str(row["full_name"] or "") if "full_name" in row.keys() else "",
            phone=str(row["phone"] or "") if "phone" in row.keys() else "",
            user_id=row["id"], trader_id=_trader_id_for_row(row),
        )
        _pu = _public_user(row)
        notifications.notify_leaderboard(
            user_id=row["id"],
            name=str(row["full_name"] or row["username"] or ""),
            contact=str(row["email"] or ""),
            plan=str(_pu.get("plan") or "free"),
            sub_status=str(row["status"] or "active"),
            equity=_pu.get("balance", 0),
            net_profit=0,
            win_rate=0,
        )
        response = jsonify(
            {
                "ok": True,
                "user": _public_user(row),
                "trial_started": bool(trial),
                "message": "تم تفعيل حسابك — تجربة مجانية يومين اتفتحت",
            }
        )
        _apply_session_cookie(response, token)
        return response

    @app.post("/api/auth/resend-otp")
    def resend_otp() -> Response:
        payload = request.get_json(silent=True) or {}
        try:
            user_id = int(payload.get("user_id") or 0)
        except (TypeError, ValueError):
            user_id = 0
        purpose = str(payload.get("purpose") or "verify_email").strip()
        if purpose not in ("verify_email", "login", "change_email", "change_phone"):
            return fail("نوع التحقق غير صالح", code="invalid_purpose")
        # أنواع التغيير (بريد/هاتف/دخول) لازم جلسة موثّقة تطابق صاحب الطلب — منع IDOR
        if purpose != "verify_email":
            current = _current_user()
            if current is None or int(current["id"]) != user_id:
                return fail("مفيش صلاحية للطلب ده", status=403, code="forbidden")
        ip = request.remote_addr or ""
        if not _login_allowed(ip):
            return fail("طلبات كثيرة — جرّب تاني بعد شوية", status=429, code="rate_limited")
        generic_ok = {"ok": True, "channel": "email", "resend_after": OTP_RESEND_SECONDS,
                      "message": "لو الحساب محتاج تحقق، هتوصلك رسالة على بريدك"}
        conn = _connect_db()
        try:
            row = _load_user(conn, user_id)
            if row is None:
                # رد عام بدون تأكيد وجود الحساب (منع تخمين الحسابات)
                return jsonify(generic_ok)
            if purpose == "verify_email" and bool(row["email_verified"]):
                return jsonify(generic_ok)
            try:
                info = _send_otp(conn, row, purpose)
                conn.commit()
            except _OtpError as exc:
                return fail(exc.message, status=exc.status, code=exc.code, retry_after=exc.retry_after)
        finally:
            conn.close()
        return jsonify({"ok": True, **info, "message": "بعتنالك كود جديد"})

    @app.post("/api/auth/login")
    def login_user() -> Response:
        payload = request.get_json(silent=True) or {}
        identifier = str(payload.get("identifier") or payload.get("username") or payload.get("email") or "").strip()
        password = str(payload.get("password") or "")
        ip = request.remote_addr or ""
        if not identifier or not password:
            return fail("اكتب اسم المستخدم/البريد وكلمة المرور", code="invalid_credentials")
        if not _login_allowed(ip):
            return fail("محاولات دخول كثيرة — جرّب تاني بعد شوية", status=429, code="rate_limited")

        conn = _connect_db()
        try:
            row = conn.execute(
                "SELECT * FROM users WHERE username = ? COLLATE NOCASE OR email = ? COLLATE NOCASE LIMIT 1",
                (identifier, identifier.lower()),
            ).fetchone()
            if row is None or not security.verify_password(
                password, str(row["password_hash"]), str(row["password_salt"])
            ):
                return fail("اسم المستخدم أو كلمة المرور غير صحيحة", status=401, code="invalid_credentials")
            if not bool(row["active"]) or str(row["status"] or "active") == "suspended":
                return fail("الحساب موقوف من إدارة المنصة — تواصل مع الدعم", status=403, code="user_suspended")
            # ترقية الهاش القديم لـ werkzeug تلقائياً بعد دخول ناجح
            if not security.is_werkzeug_hash(str(row["password_hash"])):
                conn.execute(
                    "UPDATE users SET password_hash = ?, password_salt = '' WHERE id = ?",
                    (security.hash_password(password), row["id"]),
                )
                conn.commit()
            if not bool(row["email_verified"]):
                try:
                    info = _send_otp(conn, row, "verify_email")
                    conn.commit()
                except _OtpError as exc:
                    return fail(exc.message, status=exc.status, code=exc.code, retry_after=exc.retry_after)
                email_sent = bool(info.get("email_sent", True))
                return jsonify(
                    {
                        "ok": False,
                        "code": "email_unverified",
                        "error": (
                            "الحساب لسه مش متفعّل — بعتنالك كود تحقق على بريدك"
                            if email_sent
                            else "الحساب لسه مش متفعّل — إرسال الإيميل متوقف مؤقتاً، والكود مسجّل في لوج السيرفر"
                        ),
                        "user_id": row["id"],
                        "email": info["email"],
                        "channel": info["channel"],
                        "resend_after": info["resend_after"],
                        "email_sent": email_sent,
                    }
                ), 403
            now = time.time()
            conn.execute(
                "UPDATE users SET last_login_ts = ?, status = 'active' WHERE id = ?", (now, row["id"])
            )
            token = _issue_session(conn, row["id"])
            conn.commit()
            row = _load_user(conn, row["id"])
        finally:
            conn.close()
        response = jsonify({"ok": True, "user": _public_user(row)})
        _apply_session_cookie(response, token)
        return response

    @app.post("/api/auth/logout")
    def logout_user() -> Response:
        token = _request_token()
        if token:
            try:
                conn = _connect_db()
                try:
                    with _DB_LOCK:
                        conn.execute(
                            "DELETE FROM sessions WHERE token_hash = ?", (security.hash_token(token),)
                        )
                        conn.commit()
                finally:
                    conn.close()
            except sqlite3.Error:
                pass
        response = jsonify({"ok": True, "message": "تم تسجيل الخروج"})
        _clear_session_cookie(response)
        return response

    @app.get("/api/auth/me")
    def auth_me() -> Response:
        conn = _connect_db()
        try:
            row = _current_user(conn)
            if row is None:
                response = jsonify({"ok": True, "user": None})
                _clear_session_cookie(response)
                return response
            return jsonify(
                {
                    "ok": True,
                    "user": _public_user(row),
                    "subscription": _subscription_view(conn, row),
                    "bot": _bot_quota(conn, row),
                }
            )
        finally:
            conn.close()

    # ------------------------------------------------------------------ الملف الشخصي
    def _profile_response(conn: sqlite3.Connection, row: sqlite3.Row) -> Response:
        return jsonify(
            {
                "ok": True,
                "user": _public_user(row),
                "subscription": _subscription_view(conn, row),
            }
        )

    @app.get("/api/profile")
    @login_required
    def profile_get() -> Response:
        conn = _connect_db()
        try:
            return _profile_response(conn, g.pt_user)
        finally:
            conn.close()

    @app.patch("/api/profile")
    @login_required
    def profile_patch() -> Response:
        payload = request.get_json(silent=True) or {}
        if request.content_length and request.content_length > 16384:
            return fail("الطلب أكبر من اللازم", status=413, code="too_large")
        full_name = payload.get("full_name")
        note = payload.get("account_note")
        updates: list[str] = []
        values: list[Any] = []
        if full_name is not None:
            full_name = str(full_name).strip()
            if not FULL_NAME_RE.match(full_name):
                return fail("الاسم الكامل غير صالح", code="invalid_full_name")
            updates.append("full_name = ?")
            values.append(full_name)
        if note is not None:
            note = str(note).strip()
            if len(note) > 500:
                return fail("ملاحظات الحساب أطول من 500 حرف", code="note_too_long")
            updates.append("account_note = ?")
            values.append(note)
        if not updates:
            return fail("مفيش بيانات للتحديث", code="nothing_to_update")
        values.append(g.pt_user["id"])
        conn = _connect_db()
        try:
            with _DB_LOCK:
                conn.execute(f"UPDATE users SET {', '.join(updates)} WHERE id = ?", tuple(values))
                conn.commit()
            row = _load_user(conn, g.pt_user["id"])
            return _profile_response(conn, row)
        finally:
            conn.close()

    @app.post("/api/profile/avatar")
    @login_required
    def profile_avatar_upload() -> Response:
        """رفع صورة شخصية مضغوطة من المتصفح — بتتطبّع لـ JPEG 256×256 عشان ما تأثرش على سرعة الواجهة."""
        payload = request.get_json(silent=True) or {}
        raw = str(payload.get("image") or "").strip()
        if not raw:
            return fail("اختار صورة الأول", code="avatar_empty")
        if len(raw) > AVATAR_MAX_CHARS:
            return fail("الصورة كبيرة أوي — جرّب صورة أصغر", status=413, code="avatar_too_large")
        match = re.match(r"^data:image/(png|jpe?g|webp);base64,(.+)$", raw, re.S | re.I)
        if not match:
            return fail("صيغة الصورة غير مدعومة (PNG / JPG / WEBP بس)", code="avatar_type")
        try:
            binary = base64.b64decode(match.group(2), validate=False)
        except (binascii.Error, ValueError):
            return fail("الصورة تالفة — جرّب صورة تانية", code="avatar_bad")
        if not binary or len(binary) > AVATAR_MAX_BYTES:
            return fail("حجم الصورة أكبر من المسموح (3 ميجا)", status=413, code="avatar_too_large")
        try:
            from PIL import Image, ImageOps

            with Image.open(io.BytesIO(binary)) as source:
                source.load()
                frame = ImageOps.exif_transpose(source)
                if frame.mode in ("RGBA", "LA", "P"):
                    frame = frame.convert("RGBA")
                    canvas = Image.new("RGB", frame.size, (11, 14, 17))
                    canvas.paste(frame, mask=frame.split()[-1])
                    frame = canvas
                else:
                    frame = frame.convert("RGB")
                frame = ImageOps.fit(
                    frame, (AVATAR_SIZE, AVATAR_SIZE), method=Image.LANCZOS, centering=(0.5, 0.5)
                )
                buffer = io.BytesIO()
                frame.save(buffer, format="JPEG", quality=86, optimize=True)
                encoded = buffer.getvalue()
        except Exception:
            log.warning("تعذّر معالجة صورة المتداول", exc_info=True)
            return fail("مقدرتش أعالج الصورة — جرّب صورة تانية", code="avatar_invalid")
        avatars_dir = PROJECT_ROOT / "static" / "img" / "avatars"
        try:
            avatars_dir.mkdir(parents=True, exist_ok=True)
            filename = f"u{int(g.pt_user['id'])}.jpg"
            (avatars_dir / filename).write_bytes(encoded)
        except OSError as exc:
            log.exception("تعذّر حفظ صورة المتداول")
            return fail(f"تعذّر حفظ الصورة: {exc}", status=500)
        url = f"/static/img/avatars/{filename}?v={int(time.time())}"
        conn = _connect_db()
        try:
            with _DB_LOCK:
                conn.execute("UPDATE users SET avatar = ? WHERE id = ?", (url, g.pt_user["id"]))
                conn.commit()
            row = _load_user(conn, int(g.pt_user["id"]))
            if row is None:
                return fail("الحساب غير موجود", status=404, code="user_missing")
            return _profile_response(conn, row)
        finally:
            conn.close()

    @app.post("/api/profile/password")
    @login_required
    def profile_password() -> Response:
        payload = request.get_json(silent=True) or {}
        current = str(payload.get("current_password") or "")
        new_password = str(payload.get("new_password") or "")
        row = g.pt_user
        if len(new_password) < PASSWORD_MIN or len(new_password) > PASSWORD_MAX:
            return fail(f"كلمة المرور الجديدة لازم {PASSWORD_MIN}-{PASSWORD_MAX} حرف", code="weak_password")
        if bool(row["password_set"]) and not security.verify_password(
            current, str(row["password_hash"]), str(row["password_salt"])
        ):
            return fail("كلمة المرور الحالية غير صحيحة", status=403, code="wrong_password")
        if bool(row["password_set"]) and security.verify_password(
            new_password, str(row["password_hash"]), str(row["password_salt"])
        ):
            return fail("كلمة المرور الجديدة لازم تكون مختلفة عن الحالية", code="same_password")
        token_hash = security.hash_token(_request_token())
        conn = _connect_db()
        try:
            with _DB_LOCK:
                conn.execute(
                    "UPDATE users SET password_hash = ?, password_salt = '', password_set = 1 WHERE id = ?",
                    (security.hash_password(new_password), row["id"]),
                )
                # إبطال أي جلسة تانية على أجهزة تانية
                conn.execute(
                    "DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?",
                    (row["id"], token_hash),
                )
                conn.commit()
        finally:
            conn.close()
        return jsonify({"ok": True, "message": "تم تغيير كلمة المرور — الجلسات التانية اتقفلت"})

    @app.post("/api/profile/email/start")
    @login_required
    def profile_email_start() -> Response:
        payload = request.get_json(silent=True) or {}
        new_email = str(payload.get("email") or "").strip().lower()
        if len(new_email) > 254 or not EMAIL_RE.match(new_email):
            return fail("اكتب بريد إلكتروني صحيح", code="invalid_email")
        if new_email == str(g.pt_user["email"]).lower():
            return fail("البريد الجديد نفس البريد الحالي", code="same_email")
        conn = _connect_db()
        try:
            if conn.execute(
                "SELECT 1 FROM users WHERE email = ? COLLATE NOCASE AND id <> ?",
                (new_email, g.pt_user["id"]),
            ).fetchone():
                return fail("البريد ده مسجّل في حساب تاني", status=409, code="email_taken")
            target_row = _load_user(conn, g.pt_user["id"])
            try:
                info = _send_otp(conn, target_row, "change_email", target=new_email)
                conn.commit()
            except _OtpError as exc:
                return fail(exc.message, status=exc.status, code=exc.code, retry_after=exc.retry_after)
        finally:
            conn.close()
        return jsonify({"ok": True, **info, "message": "بعتنالك كود على بريدك الحالي لتأكيد التغيير"})

    @app.post("/api/profile/email/verify")
    @login_required
    def profile_email_verify() -> Response:
        payload = request.get_json(silent=True) or {}
        code = str(payload.get("code") or "").strip()
        conn = _connect_db()
        try:
            otp = conn.execute(
                "SELECT target FROM email_otps WHERE user_id = ? AND purpose = 'change_email' AND consumed_ts = 0 "
                "ORDER BY id DESC LIMIT 1",
                (g.pt_user["id"],),
            ).fetchone()
            new_email = str(otp["target"] or "").lower() if otp else ""
            if not new_email:
                return fail("مفيش طلب تغيير بريد نشط", code="otp_missing")
            try:
                _consume_otp(conn, g.pt_user["id"], "change_email", code)
            except _OtpError as exc:
                return fail(exc.message, status=exc.status, code=exc.code)
            if conn.execute(
                "SELECT 1 FROM users WHERE email = ? COLLATE NOCASE AND id <> ?",
                (new_email, g.pt_user["id"]),
            ).fetchone():
                return fail("البريد ده بقى مسجّل في حساب تاني", status=409, code="email_taken")
            with _DB_LOCK:
                conn.execute(
                    "UPDATE users SET email = ?, email_verified = 1, email_verified_ts = ? WHERE id = ?",
                    (new_email, time.time(), g.pt_user["id"]),
                )
                conn.commit()
            row = _load_user(conn, g.pt_user["id"])
            return _profile_response(conn, row)
        finally:
            conn.close()

    def _check_phone_for_change(conn: sqlite3.Connection, raw: str, region: str) -> tuple[dict[str, Any] | None, Response | None]:
        parsed = security.parse_phone(str(raw or ""), str(region or ""))
        if parsed is None:
            return None, fail("رقم الهاتف غير صالح — اختار دولة واستخدم رقماً دولياً", code="invalid_phone")
        if conn.execute(
            "SELECT 1 FROM users WHERE phone = ? AND phone <> '' AND id <> ?",
            (parsed["e164"], g.pt_user["id"]),
        ).fetchone():
            return None, fail("رقم الهاتف ده مستخدم في حساب تاني", status=409, code="phone_taken")
        return parsed, None

    @app.post("/api/profile/phone/email-start")
    @login_required
    def profile_phone_email_start() -> Response:
        """تأكيد رقم الهاتف بكود 6 أرقام يوصل على بريد المستخدم مباشرة (Brevo)."""
        payload = request.get_json(silent=True) or {}
        conn = _connect_db()
        try:
            parsed, error = _check_phone_for_change(conn, payload.get("phone", ""), payload.get("phone_country", ""))
            if error is not None:
                return error
            if parsed["e164"] == str(g.pt_user["phone"] or "") and bool(g.pt_user["phone_verified"]):
                return fail("الرقم ده متأكد بالفعل", code="already_verified")
            target_row = _load_user(conn, g.pt_user["id"])
            if target_row is None:
                return fail("الحساب مش موجود", status=404)
            try:
                info = _send_otp(conn, target_row, "phone_fallback", target=parsed["e164"])
                conn.commit()
            except _OtpError as exc:
                return fail(exc.message, status=exc.status, code=exc.code, retry_after=exc.retry_after)
        finally:
            conn.close()
        return jsonify(
            {
                "ok": True,
                **info,
                "channel": "email",
                "phone": parsed["e164"],
                "phone_country": parsed["country"],
                "message": "بعتنالك كود 6 أرقام على بريدك لتأكيد رقم الهاتف — صالح 10 دقايق",
            }
        )

    @app.post("/api/profile/phone/email-verify")
    @login_required
    def profile_phone_email_verify() -> Response:
        payload = request.get_json(silent=True) or {}
        code = str(payload.get("code") or "").strip()
        conn = _connect_db()
        try:
            otp = conn.execute(
                "SELECT target FROM email_otps WHERE user_id = ? AND purpose = 'phone_fallback' AND consumed_ts = 0 "
                "ORDER BY id DESC LIMIT 1",
                (g.pt_user["id"],),
            ).fetchone()
            new_phone = str(otp["target"] or "") if otp else ""
            if not new_phone:
                return fail("مفيش كود نشط — اضغط «تأكيد رقم الهاتف» لاستلام كود جديد", code="otp_missing")
            try:
                _consume_otp(conn, g.pt_user["id"], "phone_fallback", code)
            except _OtpError as exc:
                return fail(exc.message, status=exc.status, code=exc.code)
            parsed = security.parse_phone(new_phone) or {"country": ""}
            with _DB_LOCK:
                conn.execute(
                    "UPDATE users SET phone = ?, phone_country = ?, phone_verified = 1, phone_verified_ts = ?, "
                    "phone_fallback_verified = 0, phone_fallback_ts = 0 WHERE id = ?",
                    (new_phone, parsed.get("country", ""), time.time(), g.pt_user["id"]),
                )
                conn.commit()
            row = _load_user(conn, g.pt_user["id"])
            return _profile_response(conn, row)
        finally:
            conn.close()

    # ------------------------------------------------------------------ استكمال البيانات بعد Google
    def _onboarding_blocked() -> Response | None:
        row = getattr(g, "pt_user", None)
        if row is not None and not _profile_complete(row):
            return fail(
                "لازم تستكمل بيانات الحساب (الاسم + الهاتف + كلمة المرور) وتأكيدها الأول",
                status=403,
                code="onboarding_required",
            )
        return None

    def _access_blocked() -> Response | None:
        """قفل الميزات بعد انتهاء التجربة (48 ساعة) بدون اشتراك نشط — السوبر أدمن مستثنى."""
        row = getattr(g, "pt_user", None)
        if row is not None:
            state = _access_state(row)
            if state["access_locked"]:
                return fail(
                    f"انتهت فترة التجربة المجانية ({TRIAL_DAYS} يوم) من غير اشتراك نشط — فعّل اشتراكك لمتابعة التداول واستخدام المساعد",
                    status=403,
                    code="trial_expired",
                    access={k: state[k] for k in ("trial_expired", "trial_expires_at", "access_locked")},
                )
        return None

    @app.post("/api/onboarding/start")
    @login_required
    def onboarding_start() -> Response:
        row = g.pt_user
        if _profile_complete(row):
            return jsonify({"ok": True, "complete": True, "user": _public_user(row),
                            "message": "الحساب مكتمل بالفعل"})
        payload = request.get_json(silent=True) or {}
        if not isinstance(payload, dict):
            payload = {}
        full_name = str(payload.get("full_name") or "").strip()
        password = str(payload.get("password") or "")
        if not FULL_NAME_RE.match(full_name):
            return fail("اكتب الاسم الكامل بشكل صحيح (حرفين على الأقل)", code="invalid_full_name")
        if len(password) < PASSWORD_MIN or len(password) > PASSWORD_MAX:
            return fail(f"كلمة المرور لازم {PASSWORD_MIN}-{PASSWORD_MAX} حرف", code="weak_password")
        parsed = security.parse_phone(
            str(payload.get("phone") or ""), str(payload.get("phone_country") or "")
        )
        if parsed is None:
            return fail("رقم الهاتف غير صالح — اختار دولة واستخدم رقماً دولياً", code="invalid_phone")
        conn = _connect_db()
        try:
            if conn.execute(
                "SELECT 1 FROM users WHERE phone = ? AND phone <> '' AND id <> ?",
                (parsed["e164"], row["id"]),
            ).fetchone():
                return fail("رقم الهاتف ده مستخدم في حساب تاني", status=409, code="phone_taken")
            with _DB_LOCK:
                conn.execute(
                    "INSERT INTO onboarding_pending (user_id, full_name, phone, phone_country, password_hash, created_ts) "
                    "VALUES (?, ?, ?, ?, ?, ?) "
                    "ON CONFLICT(user_id) DO UPDATE SET full_name=excluded.full_name, phone=excluded.phone, "
                    "phone_country=excluded.phone_country, password_hash=excluded.password_hash, created_ts=excluded.created_ts",
                    (
                        row["id"], full_name, parsed["e164"], parsed["country"],
                        security.hash_password(password), time.time(),
                    ),
                )
                conn.commit()
            target_row = _load_user(conn, row["id"])
            try:
                info = _send_otp(conn, target_row, "onboarding")
                conn.commit()
            except _OtpError as exc:
                return fail(exc.message, status=exc.status, code=exc.code, retry_after=exc.retry_after)
        finally:
            conn.close()
        return jsonify({"ok": True, **info, "phone": parsed["e164"],
                        "message": "بعتنالك كود تأكيد لاستكمال الحساب"})

    @app.post("/api/onboarding/resend")
    @login_required
    def onboarding_resend() -> Response:
        row = g.pt_user
        conn = _connect_db()
        try:
            pending = conn.execute(
                "SELECT 1 FROM onboarding_pending WHERE user_id = ?", (row["id"],)
            ).fetchone()
            if not pending:
                return fail("مفيش طلب استكمال نشط — ابدأ من الأول", code="onboarding_missing")
            try:
                info = _send_otp(conn, _load_user(conn, row["id"]), "onboarding")
                conn.commit()
            except _OtpError as exc:
                return fail(exc.message, status=exc.status, code=exc.code, retry_after=exc.retry_after)
        finally:
            conn.close()
        return jsonify({"ok": True, **info, "message": "تم إرسال كود جديد"})

    @app.post("/api/onboarding/verify")
    @login_required
    def onboarding_verify() -> Response:
        row = g.pt_user
        payload = request.get_json(silent=True) or {}
        code = str(payload.get("code") or "").strip()
        conn = _connect_db()
        try:
            pending = conn.execute(
                "SELECT * FROM onboarding_pending WHERE user_id = ?", (row["id"],)
            ).fetchone()
            if not pending:
                return fail("مفيش بيانات استكمال — ابدأ من الأول", code="onboarding_missing")
            try:
                _consume_otp(conn, row["id"], "onboarding", code)
            except _OtpError as exc:
                return fail(exc.message, status=exc.status, code=exc.code)
            if conn.execute(
                "SELECT 1 FROM users WHERE phone = ? AND phone <> '' AND id <> ?",
                (pending["phone"], row["id"]),
            ).fetchone():
                return fail("رقم الهاتف ده بقى مستخدم في حساب تاني", status=409, code="phone_taken")
            with _DB_LOCK:
                conn.execute(
                    "UPDATE users SET full_name = ?, phone = ?, phone_country = ?, phone_verified = 1, "
                    "phone_verified_ts = ?, password_hash = ?, password_salt = '', password_set = 1, "
                    "profile_complete = 1 WHERE id = ?",
                    (
                        pending["full_name"], pending["phone"], pending["phone_country"], time.time(),
                        pending["password_hash"], row["id"],
                    ),
                )
                conn.execute("DELETE FROM onboarding_pending WHERE user_id = ?", (row["id"],))
                conn.commit()
            updated = _load_user(conn, row["id"])
            _audit("user.onboarding", "user", row["id"], "profile completed via OTP")
            return _profile_response(conn, updated)
        finally:
            conn.close()

    # ------------------------------------------------------------------ جولة الترحيب + التدريب العملي
    @app.post("/api/onboarding/tour-done")
    @login_required
    def onboarding_tour_done() -> Response:
        conn = _connect_db()
        try:
            with _DB_LOCK:
                conn.execute("UPDATE users SET tour_done = 1 WHERE id = ?", (g.pt_user["id"],))
                conn.commit()
            row = _load_user(conn, g.pt_user["id"])
            return _profile_response(conn, row)
        finally:
            conn.close()

    def _training_summary(conn: sqlite3.Connection, user_id: int) -> dict[str, Any]:
        rows = conn.execute(
            "SELECT pattern_id, correct, first_correct, xp FROM pattern_progress WHERE user_id = ?",
            (user_id,),
        ).fetchall()
        completed = [r["pattern_id"] for r in rows if int(r["correct"])]
        attempted = len(rows)
        first_ok = sum(1 for r in rows if int(r["first_correct"]))
        return {
            "completed": completed,
            "completed_count": len(completed),
            "attempted_count": attempted,
            "first_correct_count": first_ok,
            "accuracy": round((first_ok / attempted) * 100.0, 1) if attempted else 0.0,
            "xp_total": sum(int(r["xp"]) for r in rows),
        }

    @app.get("/api/training/status")
    @login_required
    def training_status() -> Response:
        conn = _connect_db()
        try:
            items = conn.execute(
                "SELECT pattern_id, answer, correct, first_correct, xp, attempts, updated_ts "
                "FROM pattern_progress WHERE user_id = ? ORDER BY updated_ts DESC",
                (g.pt_user["id"],),
            ).fetchall()
            summary = _training_summary(conn, g.pt_user["id"])
            summary["items"] = [
                {
                    "pattern_id": r["pattern_id"],
                    "answer": r["answer"],
                    "correct": bool(int(r["correct"])),
                    "first_correct": bool(int(r["first_correct"])),
                    "xp": int(r["xp"]),
                    "attempts": int(r["attempts"]),
                    "ts": float(r["updated_ts"]),
                }
                for r in items
            ]
            return jsonify({"ok": True, **summary})
        finally:
            conn.close()

    @app.post("/api/training/complete")
    @login_required
    def training_complete() -> Response:
        """تسجيل قرار المتعلم — XP مرة واحدة فقط لكل نموذج (idempotent)."""
        if not _rate_allowed(f"training:{g.pt_user['id']}", 60, 60.0):
            return fail("معدل طلبات عالي — جرّب بعد شوية", status=429, code="rate_limited")
        payload = request.get_json(silent=True) or {}
        pattern_id = str(payload.get("pattern_id") or "").strip()
        if not re.match(r"^[a-z0-9][a-z0-9_-]{1,63}$", pattern_id):
            return fail("معرّف النموذج غير صالح", code="invalid_pattern")
        answer = str(payload.get("answer") or "").strip().lower()
        if answer not in ("buy", "sell", "wait"):
            return fail("قرار غير صالح", code="invalid_answer")
        correct = bool(payload.get("correct"))
        user_id = g.pt_user["id"]
        now = time.time()
        week = _week_key()
        awarded = 0
        already = False
        try:
            conn = _connect_db()
            try:
                with _DB_LOCK:
                    existing = conn.execute(
                        "SELECT correct, xp FROM pattern_progress WHERE user_id = ? AND pattern_id = ?",
                        (user_id, pattern_id),
                    ).fetchone()
                    if existing is None:
                        conn.execute(
                            "INSERT INTO pattern_progress (user_id, pattern_id, answer, correct, first_correct, xp, attempts, created_ts, updated_ts) "
                            "VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)",
                            (user_id, pattern_id, answer, 1 if correct else 0, 1 if correct else 0,
                             TRAINING_XP if correct else 0, now, now),
                        )
                        if correct:
                            cur = conn.execute(
                                "INSERT OR IGNORE INTO xp_events (user_id, trade_ref, profit, xp, week_key, created_ts) "
                                "VALUES (?, ?, 0, ?, ?, ?)",
                                (user_id, f"pattern:{pattern_id}", TRAINING_XP, week, now),
                            )
                            awarded = TRAINING_XP if cur.rowcount else 0
                    elif correct and not int(existing["correct"]):
                        conn.execute(
                            "UPDATE pattern_progress SET answer = ?, correct = 1, xp = ?, "
                            "attempts = attempts + 1, updated_ts = ? WHERE user_id = ? AND pattern_id = ?",
                            (answer, TRAINING_XP, now, user_id, pattern_id),
                        )
                        cur = conn.execute(
                            "INSERT OR IGNORE INTO xp_events (user_id, trade_ref, profit, xp, week_key, created_ts) "
                            "VALUES (?, ?, 0, ?, ?, ?)",
                            (user_id, f"pattern:{pattern_id}", TRAINING_XP, week, now),
                        )
                        awarded = TRAINING_XP if cur.rowcount else 0
                    else:
                        conn.execute(
                            "UPDATE pattern_progress SET answer = ?, attempts = attempts + 1, updated_ts = ? "
                            "WHERE user_id = ? AND pattern_id = ?",
                            (answer, now, user_id, pattern_id),
                        )
                        already = bool(int(existing["correct"]))
                    conn.commit()
                summary = _training_summary(conn, user_id)
            finally:
                conn.close()
        except sqlite3.Error as exc:  # pragma: no cover
            log.exception("فشل تسجيل تدريب النموذج")
            return fail(f"تعذّر حفظ التدريب: {exc}", status=500)
        _audit("user.training", "pattern", pattern_id,
               f"answer={answer} correct={int(correct)} xp={awarded}")
        return jsonify({
            "ok": True, "pattern_id": pattern_id, "xp_awarded": awarded,
            "already": already, "week": _weekly_xp(user_id), **summary,
        })

    # ------------------------------------------------------------------ النقاط الأسبوعية (XP)
    @app.post("/api/xp/trade-report")
    @login_required
    def xp_trade_report() -> Response:
        """تسجيل نتيجة صفقة مغلقة رابحة لحساب نقاط الأسبوع — idempotent بـ trade_ref."""
        blocked = _onboarding_blocked()
        if blocked is not None:
            return blocked
        locked = _access_blocked()
        if locked is not None:
            return locked
        if not _rate_allowed(f"xp:{g.pt_user['id']}", 120, 60.0):
            return fail("معدل طلبات عالي — جرّب بعد شوية", status=429, code="rate_limited")
        payload = request.get_json(silent=True) or {}
        if not isinstance(payload, dict):
            payload = {}
        trade_ref = str(payload.get("trade_ref") or "").strip()[:80]
        if not trade_ref:
            return fail("مرجع الصفقة مطلوب", code="missing_trade_ref")
        try:
            profit = float(payload.get("profit"))
        except (TypeError, ValueError):
            return fail("قيمة الربح غير صالحة", code="invalid_profit")
        if profit != profit or profit > 1e9 or profit < -1e9:
            return fail("قيمة الربح غير صالحة", code="invalid_profit")
        xp = _xp_for_profit(profit)
        week = _week_key()
        try:
            with _DB_LOCK:
                conn = _connect_db()
                try:
                    existing = conn.execute(
                        "SELECT xp FROM xp_events WHERE user_id = ? AND trade_ref = ?",
                        (g.pt_user["id"], trade_ref),
                    ).fetchone()
                    if existing is not None:
                        awarded = int(existing["xp"])
                        dupe = True
                    else:
                        conn.execute(
                            "INSERT INTO xp_events (user_id, trade_ref, profit, xp, week_key, created_ts) "
                            "VALUES (?, ?, ?, ?, ?, ?)",
                            (g.pt_user["id"], trade_ref, round(profit, 2), xp, week, time.time()),
                        )
                        conn.commit()
                        awarded = xp
                        dupe = False
                finally:
                    conn.close()
        except sqlite3.Error as exc:  # pragma: no cover
            log.exception("فشل تسجيل نقاط الصفقة")
            return fail(f"تعذّر تسجيل النقاط: {exc}", status=500)
        weekly = _weekly_xp(g.pt_user["id"])
        return jsonify({
            "ok": True, "duplicate": dupe, "xp_awarded": awarded,
            "week": weekly,
        })

    def _weekly_xp(user_id: int) -> dict[str, Any]:
        week = _week_key()
        conn = _connect_db()
        try:
            total = int(conn.execute(
                "SELECT COALESCE(SUM(xp), 0) FROM xp_events WHERE user_id = ? AND week_key = ?",
                (user_id, week),
            ).fetchone()[0])
        except sqlite3.Error:
            total = 0
        finally:
            conn.close()
        return {
            "week": week,
            "xp": total,
            "goal": XP_WEEKLY_GOAL,
            "percent": round(min(100.0, (total / XP_WEEKLY_GOAL) * 100.0), 1) if XP_WEEKLY_GOAL else 0.0,
        }

    @app.get("/api/xp/me")
    @login_required
    def xp_me() -> Response:
        week = _weekly_xp(g.pt_user["id"])
        conn = _connect_db()
        try:
            rows = conn.execute(
                "SELECT trade_ref, profit, xp, created_ts FROM xp_events "
                "WHERE user_id = ? AND week_key = ? ORDER BY id DESC LIMIT 10",
                (g.pt_user["id"], week["week"]),
            ).fetchall()
        finally:
            conn.close()
        events = [
            {"trade_ref": r["trade_ref"], "profit": round(float(r["profit"]), 2),
             "xp": int(r["xp"]), "ts": float(r["created_ts"])} for r in rows
        ]
        return jsonify({"ok": True, "week": week, "events": events})

    @app.get("/api/admin/leaderboard")
    def admin_leaderboard() -> Response:
        denied = _admin_guard()
        if denied is not None:
            return denied
        week = _week_key()
        try:
            limit = int(request.args.get("limit", "50"))
        except ValueError:
            limit = 50
        limit = max(1, min(limit, 200))
        conn = _connect_db()
        try:
            rows = conn.execute(
                """
                SELECT u.id, u.username, u.email, u.role, u.auth_provider, u.avatar, u.trader_id,
                       COALESCE(SUM(x.xp), 0) AS xp, COUNT(x.id) AS trades
                FROM xp_events x JOIN users u ON u.id = x.user_id
                WHERE x.week_key = ?
                GROUP BY u.id
                ORDER BY xp DESC, trades DESC, u.id ASC
                LIMIT ?
                """,
                (week, limit),
            ).fetchall()
        except sqlite3.Error as exc:  # pragma: no cover
            log.exception("فشل قراءة لوحة الصدارة")
            return fail(f"تعذّر قراءة لوحة الصدارة: {exc}", status=500)
        finally:
            conn.close()
        leaders = [
            {
                "id": r["id"], "username": r["username"], "email": r["email"],
                "trader_id": r["trader_id"] or trader_id_for(r["id"]),
                "avatar": str(r["avatar"] or ""),
                "xp": int(r["xp"]), "trades": int(r["trades"]),
                "role": "super_admin" if _is_super_email(str(r["email"] or "")) else ("admin" if str(r["role"]) == "admin" else "user"),
            }
            for r in rows
        ]
        return jsonify({"ok": True, "week": week, "goal": XP_WEEKLY_GOAL,
                        "count": len(leaders), "leaders": leaders})

    @app.get("/api/auth/google/config")
    def google_config() -> Response:
        client_id = _google_client_id()
        private = _private_mode()
        return jsonify(
            {
                "ok": True,
                "enabled": bool(client_id),
                "client_id": client_id,
                "reason": "" if client_id else "missing_client_id",
                "private_mode": private,
                "registration_open": not private,
                # مفيد للواجهة في تشخيص شاشة Google: لازم "أصل" الدومين ده يكون
                # مضاف في Authorized JavaScript origins على Google Cloud Console.
                "https": bool(request.is_secure),
                "origin": request.host_url.rstrip("/"),
            }
        )

    @app.post("/api/auth/google")
    def google_auth() -> Response:
        payload = request.get_json(silent=True) or {}
        if request.content_length and request.content_length > 16384:
            return fail("الطلب أكبر من اللازم", status=413, code="too_large")

        client_id = _google_client_id()
        if not client_id:
            return fail(
                "دخول جوجل مش مفعّل على السيرفر — استخدم البريد الإلكتروني",
                status=503,
                code="google_not_configured",
            )

        credential = payload.get("credential", "")
        try:
            info = _verify_google_credential(credential, client_id)
        except ValueError as exc:
            return fail(str(exc), status=401, code="google_failed")

        email = info["email"]
        sub = info["sub"]
        avatar = info["picture"][:400]
        google_name = str(info.get("name") or "").strip()[:60]
        ip = request.remote_addr or ""
        now = time.time()
        token = ""
        trial = False
        created = False
        subscription: dict[str, Any] | None = None

        try:
            with _DB_LOCK:
                conn = _connect_db()
                try:
                    row = conn.execute(
                        "SELECT * FROM users WHERE google_sub = ? AND google_sub <> ''", (sub,)
                    ).fetchone()
                    if row is None:
                        row = conn.execute(
                            "SELECT * FROM users WHERE email = ? COLLATE NOCASE", (email,)
                        ).fetchone()
                    if row is not None:
                        if not bool(row["active"]) or str(row["status"] or "active") == "suspended":
                            return fail(
                                "الحساب موقوف من إدارة المنصة — تواصل مع الدعم",
                                status=403,
                                code="user_suspended",
                            )
                        linked_sub = str(row["google_sub"] or "")
                        if linked_sub and linked_sub != sub:
                            return fail(
                                "البريد ده مرتبط بحساب جوجل تاني — استخدم جوجل الأصلي",
                                status=409,
                                code="google_conflict",
                            )
                        # جوجل بيتحقق من ملكية الإيميل، فبنعتمد الحساب ونفعّله
                        conn.execute(
                            "UPDATE users SET google_sub = ?, "
                            "auth_provider = CASE WHEN auth_provider = '' THEN 'google' ELSE auth_provider END, "
                            "avatar = CASE WHEN ? <> '' THEN ? ELSE avatar END, "
                            "email_verified = 1, "
                            "email_verified_ts = CASE WHEN email_verified_ts = 0 THEN ? ELSE email_verified_ts END, "
                            "status = CASE WHEN status = 'pending' THEN 'active' ELSE status END, "
                            "full_name = CASE WHEN full_name = '' AND ? <> '' THEN ? ELSE full_name END "
                            "WHERE id = ?",
                            (sub, avatar, avatar, now, google_name, google_name, row["id"]),
                        )
                        conn.commit()
                        trial = _grant_trial(conn, int(row["id"]))
                        conn.execute(
                            "UPDATE users SET last_login_ts = ? WHERE id = ?", (now, row["id"])
                        )
                        token = _issue_session(conn, int(row["id"]))
                        conn.commit()
                        row = conn.execute(
                            "SELECT * FROM users WHERE id = ?", (row["id"],)
                        ).fetchone()
                        log.info("دخول/ربط جوجل: %s", email)
                    else:
                        if _private_mode():
                            return fail(
                                "التسجيل مقفول مؤقتاً — المنصة في الوضع الخاص",
                                status=403,
                                code="registration_closed",
                            )
                        if not _signup_allowed(ip):
                            return fail(
                                "محاولات تسجيل كتير من نفس الجهاز — جرّب تاني بعد شوية",
                                status=429,
                                code="rate_limited",
                            )
                        username = _unique_username(conn, email)
                        full_name = google_name if FULL_NAME_RE.match(google_name) else username
                        # حسابات جوجل بتتسجل بباسورد عشوائي مقفول (password_set=0) لحد ما يحدد واحد
                        password_hash = security.hash_password(secrets.token_urlsafe(32))
                        created_at = datetime.now().astimezone().isoformat(timespec="seconds")
                        trader_id = _next_trader_id(conn, reserve=True)
                        cur = conn.execute(
                            """
                            INSERT INTO users (
                                username, email, password_hash, password_salt,
                                created_at, created_ts, signup_ip,
                                google_sub, auth_provider, avatar,
                                full_name, email_verified, email_verified_ts,
                                status, password_set, profile_complete, trader_id
                            ) VALUES (?, ?, ?, '', ?, ?, ?, ?, 'google', ?, ?, 1, ?, 'active', 0, 0, ?)
                            """,
                            (
                                username, email, password_hash, created_at, now, ip,
                                sub, avatar, full_name, now, trader_id,
                            ),
                        )
                        conn.commit()
                        created = True
                        user_id = int(cur.lastrowid)
                        trial = _grant_trial(conn, user_id)
                        token = _issue_session(conn, user_id)
                        conn.commit()
                        row = conn.execute(
                            "SELECT * FROM users WHERE id = ?", (user_id,)
                        ).fetchone()
                        log.info("حساب Google جديد: %s <%s> من %s", username, email, ip or "—")
                    if row is not None:
                        subscription = _subscription_view(conn, row)
                finally:
                    conn.close()
        except sqlite3.IntegrityError:
            return fail("البريد أو اسم المستخدم مسجل بالفعل — جرّب الدخول تاني", status=409, code="email_taken")
        except sqlite3.Error as exc:  # pragma: no cover
            log.exception("فشل حفظ حساب جوجل")
            return fail(f"تعذّر حفظ الحساب: {exc}", status=500)

        if created and row is not None:
            notifications.notify_sheet(
                "new_user",
                email,
                details=str(row["username"]),
                plan="trial" if trial else str(row["plan"] or "free"),
                name=str(row["full_name"] or "") if "full_name" in row.keys() else "",
                phone=str(row["phone"] or "") if "phone" in row.keys() else "",
                user_id=row["id"], trader_id=_trader_id_for_row(row),
            )
            _pu = _public_user(row)
            notifications.notify_leaderboard(
                user_id=row["id"],
                name=str(row["full_name"] or row["username"] or ""),
                contact=str(row["email"] or ""),
                plan=str(_pu.get("plan") or "free"),
                sub_status=str(row["status"] or "active"),
                equity=_pu.get("balance", 0),
                net_profit=0,
                win_rate=0,
            )
        response = jsonify(
            {
                "ok": True,
                "created": created,
                "trial_started": bool(trial),
                "user": _public_user(row),
                "subscription": subscription,
                "message": "تم إنشاء الحساب بحساب Google" if created else "تم تسجيل الدخول بحساب Google",
            }
        )
        if token:
            _apply_session_cookie(response, token)
        return response

    @app.get("/api/admin/users")
    def admin_users() -> Response:
        denied = _staff_guard()
        if denied is not None:
            return denied

        query = str(request.args.get("q", "")).strip()[:80]
        try:
            limit = int(request.args.get("limit", "300"))
        except ValueError:
            limit = 300
        limit = max(1, min(limit, 500))

        try:
            conn = _connect_db()
            try:
                if query:
                    like = f"%{query}%"
                    rows = conn.execute(
                        """
                        SELECT * FROM users
                        WHERE username LIKE ? OR email LIKE ?
                        ORDER BY id DESC LIMIT ?
                        """,
                        (like, like, limit),
                    ).fetchall()
                else:
                    rows = conn.execute(
                        "SELECT * FROM users ORDER BY id DESC LIMIT ?", (limit,)
                    ).fetchall()
                total = int(conn.execute("SELECT COUNT(*) FROM users").fetchone()[0])
                start_of_day = datetime.now().replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
                today = int(
                    conn.execute(
                        "SELECT COUNT(*) FROM users WHERE created_ts >= ?", (start_of_day,)
                    ).fetchone()[0]
                )
            finally:
                conn.close()
        except sqlite3.Error as exc:  # pragma: no cover
            log.exception("فشل قراءة الحسابات")
            return fail(f"تعذّر قراءة الحسابات: {exc}", status=500)

        return jsonify(
            {
                "ok": True,
                "total": total,
                "today": today,
                "count": len(rows),
                "users": [_public_user(row) for row in rows],
                "server_time": datetime.now().astimezone().isoformat(timespec="seconds"),
            }
        )

    # ------------------------------------------------------------------ إعدادات المالك
    @app.post("/api/admin/users/<int:user_id>")
    def admin_user_update(user_id: int) -> Response:
        """إشراف على حساب عميل — الباقة والتفعيل/الإيقاف — للمشرف والسوبر أدمن."""
        denied = _staff_guard()
        if denied is not None:
            return denied
        payload = request.get_json(silent=True) or {}
        if not isinstance(payload, dict):
            payload = {}
        fields: dict[str, Any] = {}
        now = time.time()
        try:
            with _DB_LOCK:
                conn = _connect_db()
                try:
                    current = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
                    if not current:
                        return fail("الحساب غير موجود", status=404, code="user_missing")
                    if _is_super_email(str(current["email"] or "")) or _user_role(current) == "super_admin":
                        return fail(
                            "حساب السوبر أدمن محمي — لا يمكن تعديله أو تغيير دوره",
                            status=403,
                            code="super_admin_protected",
                        )
                    if "role" in payload:
                        return fail(
                            "لا يمكن تغيير أدوار الحسابات — السوبر أدمن محدد بالبريد فقط",
                            status=403,
                            code="role_forbidden",
                        )

                    if "plan" in payload:
                        plan = str(payload.get("plan") or "").strip().lower()
                        if plan not in SUBSCRIPTION_PLANS and plan not in ("free", ""):
                            return fail(
                                "الباقة غير صالحة — weekly / monthly / yearly / free",
                                code="invalid_plan",
                            )
                        plan = plan or "free"
                        fields["plan"] = plan
                        # باقة ممنوحة يدويًا من الإدارة = اشتراك مدفوع (مش تجربة) → وصول كامل
                        fields["plan_source"] = "free" if plan == "free" else "admin"
                        if plan == "free":
                            fields["plan_expires"] = 0.0
                        else:
                            try:
                                days = int(payload.get("plan_days") or SUBSCRIPTION_PLANS[plan]["days"])
                            except (TypeError, ValueError):
                                days = int(SUBSCRIPTION_PLANS[plan]["days"])
                            days = max(1, min(days, 3650))
                            fields["plan_expires"] = now + days * 86400
                            fields["active"] = 1

                    if "extend_days" in payload:
                        existing_plan = str(current["plan"] or "").strip().lower()
                        if existing_plan not in SUBSCRIPTION_PLANS:
                            return fail("الحساب مش على باقة مدفوعة — حدّد الباقة الأول", code="invalid_plan")
                        try:
                            days = int(payload.get("extend_days") or 0)
                        except (TypeError, ValueError):
                            return fail("عدد الأيام غير صالح", code="invalid_days")
                        if days <= 0 or days > 3650:
                            return fail("عدد الأيام لازم يكون بين 1 و 3650", code="invalid_days")
                        base = max(now, float(current["plan_expires"] or 0))
                        fields["plan_expires"] = base + days * 86400
                        fields["plan_source"] = "admin"
                        fields["active"] = 1

                    if "plan_expires" in payload and "plan" not in payload and "extend_days" not in payload:
                        try:
                            fields["plan_expires"] = max(0.0, float(payload.get("plan_expires") or 0))
                        except (TypeError, ValueError):
                            return fail("تاريخ الانتهاء غير صالح", code="invalid_expiry")

                    if "active" in payload:
                        fields["active"] = 1 if _as_bool(payload.get("active")) else 0

                    if not fields:
                        return fail("لا يوجد تغيير مطلوب", code="no_change")

                    assignments = ", ".join(f"{name} = ?" for name in fields)
                    conn.execute(
                        f"UPDATE users SET {assignments} WHERE id = ?",
                        (*fields.values(), user_id),
                    )
                    conn.commit()
                    row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
                finally:
                    conn.close()
        except sqlite3.Error as exc:  # pragma: no cover
            log.exception("فشل تحديث حساب عميل")
            return fail(f"تعذّر تحديث الحساب: {exc}", status=500)

        log.info("الأدمن عدّل الحساب #%s: %s", user_id, fields)
        _audit(
            "user.update",
            "user",
            user_id,
            "fields=" + ",".join(sorted(fields)) + "; " + "; ".join(f"{k}={fields[k]}" for k in sorted(fields)),
        )
        if row is not None and any(k in fields for k in ("plan", "plan_expires")):
            notifications.notify_sheet(
                "subscription_change",
                str(row["email"]),
                details=f"تحديث اشتراك #{user_id} بواسطة الإدارة",
                plan=_public_user(row)["plan_label"],
                name=str(row["full_name"] or "") if "full_name" in row.keys() else "",
                phone=str(row["phone"] or "") if "phone" in row.keys() else "",
                user_id=row["id"], trader_id=_trader_id_for_row(row),
            )
        return jsonify({"ok": True, "user": _public_user(row)})

    @app.delete("/api/admin/users/<int:user_id>")
    def admin_user_delete(user_id: int) -> Response:
        """حذف نهائي (Hard Delete) لحساب عميل وكل بياناته المرتبطة — بدون أي قائمة حظر.

        الجداول اللي بتتشال مع الحساب: sessions / email_otps / subscription_requests.
        (المحفظة والتداولات التجريبية في المتصفح، وربط Binance إعداد عام للسيرفر.)
        عشان كده لو نفس الشخص رجع سجّل بنفس الإيميل أو الرقم بعد الحذف،
        بيمر بتسجيل جديد عادي + OTP، من غير أي اشتراك أو بيانات قديمة.
        """
        denied = _admin_guard()
        if denied is not None:
            return denied
        try:
            with _DB_LOCK:
                conn = _connect_db()
                try:
                    target = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
                    if not target:
                        return fail("الحساب غير موجود", status=404, code="user_missing")
                    if _is_super_email(str(target["email"] or "")) or _user_role(target) == "super_admin":
                        return fail(
                            "حساب السوبر أدمن محمي — لا يمكن حذفه",
                            status=403,
                            code="super_admin_protected",
                        )
                    email = str(target["email"] or "")
                    username = str(target["username"] or "")
                    conn.execute("DELETE FROM sessions WHERE user_id = ?", (user_id,))
                    conn.execute("DELETE FROM email_otps WHERE user_id = ?", (user_id,))
                    conn.execute("DELETE FROM subscription_requests WHERE user_id = ?", (user_id,))
                    conn.execute("DELETE FROM users WHERE id = ?", (user_id,))
                    conn.commit()
                    remaining = int(
                        conn.execute(
                            "SELECT COUNT(*) FROM users WHERE lower(email) = lower(?) OR id = ?",
                            (email, user_id),
                        ).fetchone()[0]
                    )
                finally:
                    conn.close()
        except sqlite3.Error as exc:  # pragma: no cover
            log.exception("فشل حذف الحساب #%s", user_id)
            return fail(f"تعذّر حذف الحساب: {exc}", status=500)

        log.info("حذف نهائي للحساب #%s (%s <%s>) — كل البيانات المرتبطة اتشالت", user_id, username, email)
        _audit("user.delete", "user", user_id, f"{username} <{email}> — hard delete (sessions/otps/subscriptions)")
        return jsonify(
            {
                "ok": True,
                "deleted_id": user_id,
                "email": email,
                "remaining": remaining,
                "message": f"تم حذف الحساب {username or '#' + str(user_id)} نهائياً",
            }
        )

    # ------------------------------------------------------------------ أدوات السوبر أدمن فقط
    @app.post("/api/admin/users/<int:user_id>/role")
    def admin_user_role(user_id: int) -> Response:
        """ترقية/تنزيل حساب لدور مشرف أو مستخدم — السوبر أدمن فقط."""
        denied = _admin_guard()
        if denied is not None:
            return denied
        payload = request.get_json(silent=True) or {}
        if not isinstance(payload, dict):
            payload = {}
        new_role = str(payload.get("role") or "").strip().lower()
        if new_role not in ("admin", "user"):
            return fail("الدور لازم يكون admin أو user", code="invalid_role")
        try:
            with _DB_LOCK:
                conn = _connect_db()
                try:
                    target = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
                    if not target:
                        return fail("الحساب غير موجود", status=404, code="user_missing")
                    if _is_super_email(str(target["email"] or "")) or _user_role(target) == "super_admin":
                        return fail("حساب السوبر أدمن محمي — لا يمكن تغيير دوره", status=403, code="super_admin_protected")
                    before = _user_role(target)
                    conn.execute("UPDATE users SET role = ? WHERE id = ?", (new_role, user_id))
                    conn.commit()
                    row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
                finally:
                    conn.close()
        except sqlite3.Error as exc:  # pragma: no cover
            log.exception("فشل تغيير دور الحساب #%s", user_id)
            return fail(f"تعذّر تغيير الدور: {exc}", status=500)
        _audit("user.role", "user", user_id, f"{before} -> {new_role}")
        return jsonify({"ok": True, "user": _public_user(row), "message": f"تم تحديث الدور إلى {new_role}"})

    @app.post("/api/admin/users/<int:user_id>/balance")
    def admin_user_balance(user_id: int) -> Response:
        """تحديد رصيد المحفظة التجريبية لأي قيمة — السوبر أدمن فقط."""
        denied = _admin_guard()
        if denied is not None:
            return denied
        payload = request.get_json(silent=True) or {}
        if not isinstance(payload, dict):
            payload = {}
        try:
            value = float(payload.get("balance"))
        except (TypeError, ValueError):
            return fail("الرصيد لازم يكون رقم صحيح", code="invalid_balance")
        if value != value or value < 0 or value > DEMO_BALANCE_MAX:  # NaN guard
            return fail(f"الرصيد لازم يكون بين 0 و {int(DEMO_BALANCE_MAX):,}", code="invalid_balance")
        value = round(value, 2)
        try:
            with _DB_LOCK:
                conn = _connect_db()
                try:
                    target = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
                    if not target:
                        return fail("الحساب غير موجود", status=404, code="user_missing")
                    before = round(float(target["demo_balance"] or 0), 2) if "demo_balance" in target.keys() else 0.0
                    conn.execute("UPDATE users SET demo_balance = ? WHERE id = ?", (value, user_id))
                    conn.commit()
                    row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
                finally:
                    conn.close()
        except sqlite3.Error as exc:  # pragma: no cover
            log.exception("فشل تعديل رصيد الحساب #%s", user_id)
            return fail(f"تعذّر تعديل الرصيد: {exc}", status=500)
        _audit("user.balance", "user", user_id, f"{before} -> {value}")
        return jsonify({"ok": True, "user": _public_user(row), "message": "تم تحديث الرصيد"})

    @app.post("/api/admin/users/<int:user_id>/password")
    def admin_user_password(user_id: int) -> Response:
        """تعيين كلمة مرور مؤقتة لحساب — السوبر أدمن فقط (بدون تخزين النص)."""
        denied = _admin_guard()
        if denied is not None:
            return denied
        payload = request.get_json(silent=True) or {}
        if not isinstance(payload, dict):
            payload = {}
        password = str(payload.get("password") or "")
        if len(password) < PASSWORD_MIN or len(password) > PASSWORD_MAX:
            return fail(f"كلمة المرور لازم {PASSWORD_MIN}-{PASSWORD_MAX} حرف", code="weak_password")
        try:
            password_hash = security.hash_password(password)
        except (TypeError, ValueError):
            return fail("كلمة المرور غير صالحة", code="weak_password")
        try:
            with _DB_LOCK:
                conn = _connect_db()
                try:
                    target = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
                    if not target:
                        return fail("الحساب غير موجود", status=404, code="user_missing")
                    if _is_super_email(str(target["email"] or "")) or _user_role(target) == "super_admin":
                        return fail("حساب السوبر أدمن محمي — لا يمكن تعيين كلمة مرور له", status=403, code="super_admin_protected")
                    conn.execute(
                        "UPDATE users SET password_hash = ?, password_salt = '', password_set = 1 WHERE id = ?",
                        (password_hash, user_id),
                    )
                    conn.execute("DELETE FROM sessions WHERE user_id = ?", (user_id,))
                    conn.commit()
                    row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
                finally:
                    conn.close()
        except sqlite3.Error as exc:  # pragma: no cover
            log.exception("فشل تعيين كلمة مرور الحساب #%s", user_id)
            return fail(f"تعذّر تعيين كلمة المرور: {exc}", status=500)
        _audit("user.password", "user", user_id, "temp password set; sessions cleared")
        return jsonify({"ok": True, "user": _public_user(row), "message": "تم تعيين كلمة المرور المؤقتة"})


    # ------------------------------------------------------------------ طلبات الاشتراك التجريبي
    def trial_info() -> dict[str, Any]:
        return {
            "wallet": TRIAL_WALLET_NUMBER,
            "note": TRIAL_PAYMENT_NOTE,
            "simulated": True,
        }

    def plans_payload() -> list[dict[str, Any]]:
        return [
            {
                "id": item["id"],
                "label": item["label"],
                "price": int(item["price"]),
                "currency": "EGP",
                "days": int(item["days"]),
            }
            for item in SUBSCRIPTION_PLANS.values()
        ]

    def _request_public(row: sqlite3.Row, user_payload: dict[str, Any] | None = None) -> dict[str, Any]:
        plan = str(row["plan"] or "")
        package = SUBSCRIPTION_PLANS.get(plan, {})
        data = {
            "id": row["id"],
            "user_id": row["user_id"],
            "plan": plan,
            "plan_label": package.get("label", plan),
            "amount": round(float(row["amount"] or 0), 2),
            "status": row["status"],
            "method": row["method"] if "method" in row.keys() else "manual",
            "method_label": PAYMENT_METHOD_LABELS.get(
                str(row["method"] if "method" in row.keys() else "manual"), "تحويل يدوي"
            ),
            "reference": row["reference"] or "",
            "note": row["note"] or "",
            "admin_note": row["admin_note"] or "",
            "created_at": row["created_at"],
            "created_ts": row["created_ts"],
            "reviewed_at": row["reviewed_at"] or "",
        }
        if user_payload is not None:
            data["user"] = {
                "id": user_payload["id"],
                "trader_id": user_payload.get("trader_id", ""),
                "username": user_payload["username"],
                "email": user_payload["email"],
            }
            data["user_plan"] = user_payload["plan"]
            data["user_plan_expires_at"] = user_payload["plan_expires_at"]
            data["user_active"] = user_payload["active"]
        return data

    @app.get("/api/subscriptions/plans")
    def subscription_plans() -> Response:
        return jsonify({"ok": True, "plans": plans_payload(), "trial": trial_info()})

    @app.get("/api/subscriptions/checkout-info")
    @login_required
    def subscription_checkout_info() -> Response:
        """بيانات وسائل الدفع العامة (بدون أي أسرار) + حالة PayPal."""
        account_name = _env_text("PAYMENT_ACCOUNT_NAME") or "BallourTrade"
        instapay_handle = _env_text("PAYMENT_INSTAPAY_HANDLE") or _env_text("PAYMENT_WALLET_NUMBER") or TRIAL_WALLET_NUMBER
        instapay_name = _env_text("PAYMENT_INSTAPAY_NAME") or account_name
        wallet_number = _env_text("PAYMENT_WALLET_NUMBER") or TRIAL_WALLET_NUMBER
        wallet_name = _env_text("PAYMENT_WALLET_NAME") or account_name
        bank_name = _env_text("PAYMENT_BANK_NAME")
        bank_account_name = _env_text("PAYMENT_BANK_ACCOUNT_NAME") or account_name
        bank_account = _env_text("PAYMENT_BANK_ACCOUNT")
        bank_iban = _env_text("PAYMENT_BANK_IBAN")
        bank_enabled = bool(bank_account or bank_iban)
        paypal = _paypal_config()
        methods = {
            "instapay": {
                "id": "instapay",
                "label": "إنستاباي",
                "enabled": bool(instapay_handle),
                "fields": [
                    {"label": "رقم إنستاباي", "value": instapay_handle, "copy": True, "ltr": True},
                    {"label": "اسم المستفيد", "value": instapay_name, "copy": False, "ltr": False},
                ],
            },
            "bank": {
                "id": "bank",
                "label": "تحويل بنكي",
                "enabled": bank_enabled,
                "fields": [
                    {"label": "البنك", "value": bank_name or "غير مُعد من الإدارة", "copy": False, "ltr": False},
                    {"label": "اسم الحساب", "value": bank_account_name, "copy": False, "ltr": False},
                    {"label": "رقم الحساب", "value": bank_account or "—", "copy": bool(bank_account), "ltr": True},
                    {"label": "IBAN", "value": bank_iban or "—", "copy": bool(bank_iban), "ltr": True},
                ],
            },
            "wallet": {
                "id": "wallet",
                "label": "محفظة إلكترونية",
                "enabled": bool(wallet_number),
                "fields": [
                    {"label": "رقم المحفظة", "value": wallet_number, "copy": True, "ltr": True},
                    {"label": "اسم المستفيد", "value": wallet_name, "copy": False, "ltr": False},
                ],
            },
            "paypal": {
                "id": "paypal",
                "label": "PayPal",
                "enabled": paypal["enabled"],
                "fields": [],
            },
        }
        return jsonify(
            {
                "ok": True,
                "currency": "EGP",
                "methods": methods,
                "paypal": {
                    "enabled": paypal["enabled"],
                    "client_id": paypal["client_id"] if paypal["enabled"] else "",
                    "currency": paypal["currency"],
                    "rate": paypal["rate"],
                    "mode": paypal["mode"],
                },
            }
        )

    @app.post("/api/subscriptions/quote")
    @login_required
    def subscription_quote() -> Response:
        blocked = _onboarding_blocked()
        if blocked is not None:
            return blocked
        payload = request.get_json(silent=True) or {}
        plan = str(payload.get("plan") or "").strip().lower()
        if plan not in SUBSCRIPTION_PLANS:
            return fail("اختر باقة صحيحة — weekly / monthly / yearly", code="invalid_plan")
        amount = _quote_payment(g.pt_user["id"], plan)
        return jsonify(
            {
                "ok": True,
                "plan": plan,
                "amount": amount,
                "base": int(SUBSCRIPTION_PLANS[plan]["price"]),
                "currency": "EGP",
                "expires_in": int(PAYMENT_QUOTE_TTL),
            }
        )

    @app.post("/api/subscriptions/request")
    @login_required
    def subscription_request() -> Response:
        blocked = _onboarding_blocked()
        if blocked is not None:
            return blocked
        payload = request.get_json(silent=True) or {}
        if not isinstance(payload, dict):
            payload = {}
        if not _rate_allowed(f"subreq:{g.pt_user['id']}", 10, 3600.0):
            return fail("طلبات اشتراك كتير — جرّب بعد شوية", status=429, code="rate_limited")
        plan = str(payload.get("plan") or "").strip().lower()
        if plan not in SUBSCRIPTION_PLANS:
            return fail("اختر باقة صحيحة — weekly / monthly / yearly", code="invalid_plan")
        method = str(payload.get("method") or "").strip().lower()
        if method not in ("instapay", "bank", "wallet"):
            return fail("اختر وسيلة دفع يدوية صحيحة — إنستاباي / تحويل بنكي / محفظة", code="invalid_method")
        reference = str(payload.get("reference") or "").strip()[:120]
        note = str(payload.get("note") or "").strip()[:400]
        if len(reference) < 4:
            return fail("رقم العملية المرجعي إلزامي — اكتب رقم التحويل من التطبيق", code="reference_required")

        try:
            user_row = g.pt_user
            if not bool(user_row["active"]):
                return fail("حسابك موقوف — تواصل مع الأدمن", status=403, code="user_suspended")

            package = SUBSCRIPTION_PLANS[plan]
            amount = _quote_payment(user_row["id"], plan)
            now = time.time()
            created_at = datetime.now().astimezone().isoformat(timespec="seconds")
            with _DB_LOCK:
                conn = _connect_db()
                try:
                    existing = conn.execute(
                        """
                        SELECT * FROM subscription_requests
                        WHERE user_id = ? AND status = 'pending'
                        ORDER BY id DESC LIMIT 1
                        """,
                        (user_row["id"],),
                    ).fetchone()
                    if existing:
                        conn.execute(
                            """
                            UPDATE subscription_requests
                            SET plan = ?, amount = ?, method = ?, reference = ?, note = ?, created_at = ?, created_ts = ?
                            WHERE id = ?
                            """,
                            (plan, amount, method, reference, note, created_at, now, existing["id"]),
                        )
                        req_id = int(existing["id"])
                    else:
                        cur = conn.execute(
                            """
                            INSERT INTO subscription_requests
                                (user_id, plan, amount, status, method, reference, note, created_at, created_ts)
                            VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?)
                            """,
                            (user_row["id"], plan, amount, method, reference, note, created_at, now),
                        )
                        req_id = int(cur.lastrowid)
                    conn.commit()
                    row = conn.execute(
                        "SELECT * FROM subscription_requests WHERE id = ?", (req_id,)
                    ).fetchone()
                finally:
                    conn.close()
        except sqlite3.Error as exc:  # pragma: no cover
            log.exception("فشل حفظ طلب اشتراك تجريبي")
            return fail(f"تعذّر حفظ الطلب: {exc}", status=500)

        log.info("طلب اشتراك #%s للحساب #%s — %s (%s)", req_id, user_row["id"], plan, method)
        notifications.notify_payment(
            tx_id=req_id,
            user_id=user_row["id"],
            name=str(user_row["full_name"] or user_row["username"] or ""),
            plan=str(plan),
            amount=amount,
            method=method,
            status="pending",
        )
        _pu = _public_user(user_row)
        notifications.notify_leaderboard(
            user_id=user_row["id"],
            name=str(user_row["full_name"] or user_row["username"] or ""),
            contact=str(user_row["email"] or ""),
            plan=str(_pu.get("plan") or "free"),
            sub_status="pending",
            equity=_pu.get("balance", 0),
            net_profit=0,
            win_rate=0,
        )
        return jsonify(
            {
                "ok": True,
                "request": _request_public(row),
                "user": _public_user(user_row),
                "trial": trial_info(),
                "message": "تم تسجيل طلب الاشتراك — بانتظار مراجعة الإدارة وتأكيد رقم العملية",
            }
        )

    @app.post("/api/subscriptions/paypal/create")
    @login_required
    def paypal_create_order_route() -> Response:
        """إنشاء Order على PayPal بالمبلغ الفريد — التفعيل بيتم بعد الـ capture فقط."""
        blocked = _onboarding_blocked()
        if blocked is not None:
            return blocked
        if not _rate_allowed(f"paypal:{g.pt_user['id']}", 12, 600.0):
            return fail("محاولات دفع كتير — استنى شوية وجرّب تاني", status=429, code="rate_limited")
        payload = request.get_json(silent=True) or {}
        plan = str(payload.get("plan") or "").strip().lower()
        if plan not in SUBSCRIPTION_PLANS:
            return fail("اختر باقة صحيحة", code="invalid_plan")
        cfg = _paypal_config()
        if not cfg["enabled"]:
            return fail(
                "PayPal غير مفعّل على السيرفر — أضف PAYPAL_CLIENT_ID و PAYPAL_CLIENT_SECRET أو استخدم الدفع اليدوي",
                status=503,
                code="paypal_unavailable",
            )
        user_row = g.pt_user
        if not bool(user_row["active"]):
            return fail("حسابك موقوف — تواصل مع الأدمن", status=403, code="user_suspended")
        amount = _quote_payment(user_row["id"], plan)
        usd = max(1.0, round(amount / cfg["rate"], 2))
        try:
            token = _paypal_token(cfg)
            order = _paypal_call(
                cfg,
                "POST",
                "/v2/checkout/orders",
                token,
                {
                    "intent": "CAPTURE",
                    "purchase_units": [
                        {
                            "amount": {"currency_code": cfg["currency"], "value": f"{usd:.2f}"},
                            "description": f"BallourTrade — {SUBSCRIPTION_PLANS[plan]['label']}",
                        }
                    ],
                },
            )
        except (RuntimeError, urllib.error.URLError, OSError, ValueError) as exc:
            log.warning("تعذّر إنشاء طلب PayPal: %s", type(exc).__name__)
            return fail("تعذّر إنشاء طلب PayPal دلوقتي — جرّب تاني أو استخدم الدفع اليدوي", status=502, code="paypal_create_failed")
        order_id = str((order or {}).get("id") or "").strip()
        if not order_id:
            return fail("PayPal مرجعش رقم الطلب — جرّب تاني", status=502, code="paypal_order_missing")

        now = time.time()
        created_at = datetime.now().astimezone().isoformat(timespec="seconds")
        try:
            conn = _connect_db()
            try:
                with _DB_LOCK:
                    existing = conn.execute(
                        "SELECT * FROM subscription_requests WHERE user_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1",
                        (user_row["id"],),
                    ).fetchone()
                    if existing:
                        conn.execute(
                            """
                            UPDATE subscription_requests
                            SET plan = ?, amount = ?, method = 'paypal', reference = ?, note = '', created_at = ?, created_ts = ?
                            WHERE id = ?
                            """,
                            (plan, amount, order_id, created_at, now, existing["id"]),
                        )
                    else:
                        conn.execute(
                            """
                            INSERT INTO subscription_requests
                                (user_id, plan, amount, status, method, reference, note, created_at, created_ts)
                            VALUES (?, ?, ?, 'pending', 'paypal', ?, '', ?, ?)
                            """,
                            (user_row["id"], plan, amount, order_id, created_at, now),
                        )
                    conn.commit()
            finally:
                conn.close()
        except sqlite3.Error:
            log.exception("فشل حفظ طلب PayPal المبدئي")
            return fail("تعذّر تسجيل طلب الدفع — جرّب تاني", status=500)

        return jsonify(
            {
                "ok": True,
                "id": order_id,
                "plan": plan,
                "amount": amount,
                "usd": usd,
                "currency": cfg["currency"],
                "mode": cfg["mode"],
            }
        )

    @app.post("/api/subscriptions/paypal/capture")
    @login_required
    def paypal_capture_order_route() -> Response:
        """تأكيد الدفع من PayPal ثم تفعيل الباقة تلقائياً بعد التحقق من المبلغ."""
        payload = request.get_json(silent=True) or {}
        order_id = str(payload.get("order_id") or "").strip()
        if not re.match(r"^[A-Za-z0-9\-]{6,64}$", order_id):
            return fail("رقم طلب PayPal غير صالح", code="paypal_order_invalid")
        cfg = _paypal_config()
        if not cfg["enabled"]:
            return fail("PayPal غير مفعّل على السيرفر", status=503, code="paypal_unavailable")
        try:
            token = _paypal_token(cfg)
            result = _paypal_call(
                cfg, "POST", f"/v2/checkout/orders/{quote(order_id)}/capture", token, {}
            )
        except (RuntimeError, urllib.error.URLError, OSError, ValueError) as exc:
            log.warning("تعذّر تأكيد دفع PayPal: %s", type(exc).__name__)
            return fail("تعذّر تأكيد الدفع مع PayPal — جرّب تاني أو تواصل مع الدعم", status=502, code="paypal_capture_failed")
        if str((result or {}).get("status") or "").upper() != "COMPLETED":
            return fail("PayPal لسه ما أكّدش الدفع — جرّب تاني", code="paypal_not_completed")

        paid_usd = 0.0
        paid_currency = ""
        try:
            captures = (
                result["purchase_units"][0]["payments"]["captures"]
            )
            paid_usd = float(captures[0]["amount"]["value"])
            paid_currency = str(captures[0]["amount"]["currency_code"] or "").upper()
        except (KeyError, IndexError, TypeError, ValueError):
            return fail("بيانات الدفع من PayPal غير مكتملة — تواصل مع الدعم", status=502, code="paypal_capture_shape")

        try:
            with _DB_LOCK:
                conn = _connect_db()
                try:
                    req = conn.execute(
                        """
                        SELECT * FROM subscription_requests
                        WHERE reference = ? AND user_id = ? AND method = 'paypal'
                        ORDER BY id DESC LIMIT 1
                        """,
                        (order_id, g.pt_user["id"]),
                    ).fetchone()
                    if not req:
                        return fail("مفيش طلب دفع مرتبط بهذا الـ PayPal — ابدأ الدفع من النافذة تاني", status=404, code="paypal_request_missing")
                    if str(req["status"]) == "approved":
                        return jsonify({"ok": True, "already": True, "request": _request_public(req)})
                    if str(req["status"]) != "pending":
                        return fail("طلب الدفع مش قابل للتفعيل", status=409, code="paypal_request_closed")
                    plan = str(req["plan"] or "")
                    if plan not in SUBSCRIPTION_PLANS:
                        return fail("باقة الطلب غير صالحة", code="invalid_plan")
                    expected_usd = round(float(req["amount"] or 0) / cfg["rate"], 2)
                    if paid_currency != cfg["currency"] or abs(paid_usd - expected_usd) > 0.02:
                        log.warning(
                            "PayPal amount mismatch order=%s paid=%s %s expected=%s %s",
                            order_id, paid_usd, paid_currency, expected_usd, cfg["currency"],
                        )
                        return fail("المبلغ المدفوع مش مطابق للمطلوب — تواصل مع الدعم", code="paypal_amount_mismatch")
                    user_row = conn.execute("SELECT * FROM users WHERE id = ?", (g.pt_user["id"],)).fetchone()
                    if not user_row:
                        return fail("الحساب غير موجود", status=404)
                    reviewed_at = datetime.now().astimezone().isoformat(timespec="seconds")
                    _activate_plan_for_user(conn, user_row, plan, "paypal")
                    conn.execute(
                        "UPDATE subscription_requests SET status = 'approved', admin_note = ?, reviewed_at = ?, reviewed_ts = ? WHERE id = ?",
                        ("PayPal — تفعيل تلقائي بعد تأكيد الدفع", reviewed_at, time.time(), req["id"]),
                    )
                    conn.commit()
                    updated = conn.execute("SELECT * FROM subscription_requests WHERE id = ?", (req["id"],)).fetchone()
                    fresh_user = conn.execute("SELECT * FROM users WHERE id = ?", (user_row["id"],)).fetchone()
                finally:
                    conn.close()
        except sqlite3.Error:
            log.exception("فشل تفعيل باقة PayPal")
            return fail("اتأكد الدفع لكن تعذّر تفعيل الباقة — تواصل مع الدعم", status=500)

        notifications.notify_payment(
            tx_id=req["id"],
            user_id=user_row["id"],
            name=str(user_row["full_name"] or user_row["username"] or ""),
            plan=plan,
            amount=float(req["amount"] or 0),
            method="paypal",
            status="approved",
        )
        _pu = _public_user(fresh_user)
        notifications.notify_leaderboard(
            user_id=user_row["id"],
            name=str(user_row["full_name"] or user_row["username"] or ""),
            contact=str(user_row["email"] or ""),
            plan=str(_pu.get("plan") or "paid"),
            sub_status="approved",
            equity=_pu.get("balance", 0),
            net_profit=0,
            win_rate=0,
        )
        log.info("PayPal: تفعيل تلقائي للباقة %s للحساب #%s (order %s)", plan, user_row["id"], order_id)
        return jsonify(
            {
                "ok": True,
                "request": _request_public(updated),
                "user": _public_user(fresh_user),
                "message": "تم الدفع وتفعيل الباقة تلقائياً",
            }
        )

    @app.get("/api/subscriptions/status")
    @login_required
    def subscription_status() -> Response:
        user_row = g.pt_user
        bot = None
        try:
            conn = _connect_db()
            try:
                row = conn.execute(
                    """
                    SELECT * FROM subscription_requests
                    WHERE user_id = ? ORDER BY id DESC LIMIT 1
                    """,
                    (user_row["id"],),
                ).fetchone()
                subscription = _subscription_view(conn, user_row)
                bot = _bot_quota(conn, user_row)
            finally:
                conn.close()
        except sqlite3.Error as exc:  # pragma: no cover
            log.exception("فشل قراءة طلبات الاشتراك")
            return fail(f"تعذّر قراءة الطلبات: {exc}", status=500)
        return jsonify(
            {
                "ok": True,
                "user": _public_user(user_row),
                "subscription": subscription,
                "request": _request_public(row) if row else None,
                "plans": plans_payload(),
                "trial": trial_info(),
                "bot": bot,
            }
        )

    @app.get("/api/admin/subscriptions")
    def admin_subscriptions() -> Response:
        denied = _staff_guard()
        if denied is not None:
            return denied
        status_filter = str(request.args.get("status", "")).strip().lower()
        if status_filter and status_filter not in SUBSCRIPTION_STATUSES:
            return fail("حالة غير صالحة — pending / approved / rejected", code="invalid_status")
        try:
            limit = int(request.args.get("limit", "200"))
        except ValueError:
            limit = 200
        limit = max(1, min(limit, 500))

        try:
            conn = _connect_db()
            try:
                sql = """
                    SELECT r.*, u.username AS u_username, u.email AS u_email,
                           u.plan AS u_plan, u.plan_expires AS u_plan_expires,
                           u.active AS u_active, u.role AS u_role, u.trader_id AS u_trader_id
                    FROM subscription_requests r
                    LEFT JOIN users u ON u.id = r.user_id
                """
                params: list[Any] = []
                if status_filter:
                    sql += " WHERE r.status = ?"
                    params.append(status_filter)
                sql += " ORDER BY r.id DESC LIMIT ?"
                params.append(limit)
                rows = conn.execute(sql, params).fetchall()
                counts = {"pending": 0, "approved": 0, "rejected": 0, "total": 0}
                for item in conn.execute(
                    "SELECT status, COUNT(*) AS c FROM subscription_requests GROUP BY status"
                ).fetchall():
                    key = str(item["status"])
                    if key in counts:
                        counts[key] = int(item["c"])
                    counts["total"] += int(item["c"])
            finally:
                conn.close()
        except sqlite3.Error as exc:  # pragma: no cover
            log.exception("فشل قراءة طلبات الاشتراك")
            return fail(f"تعذّر قراءة الطلبات: {exc}", status=500)

        requests_out: list[dict[str, Any]] = []
        for row in rows:
            keys = row.keys()
            user_payload = None
            if "u_username" in keys and row["u_username"] is not None:
                snap = _plan_snapshot(row["u_plan"], row["u_plan_expires"])
                is_owner = "u_role" in keys and str(row["u_role"] or "") == "super_admin"
                user_payload = {
                    "id": row["user_id"],
                    "trader_id": str(row["u_trader_id"] or "") if "u_trader_id" in keys else "",
                    "username": row["u_username"],
                    "email": row["u_email"],
                    "plan": "yearly" if is_owner else (snap["plan"] if snap["plan_active"] else "free"),
                    "plan_expires_at": snap["plan_expires_at"],
                    "active": bool(row["u_active"]),
                }
            requests_out.append(_request_public(row, user_payload))

        return jsonify(
            {
                "ok": True,
                "counts": counts,
                "count": len(requests_out),
                "status": status_filter or "all",
                "requests": requests_out,
                "server_time": datetime.now().astimezone().isoformat(timespec="seconds"),
            }
        )

    @app.post("/api/admin/payments")
    def admin_create_payment() -> Response:
        denied = _staff_guard()
        if denied is not None:
            return denied
        payload = request.get_json(silent=True) or {}
        if not isinstance(payload, dict):
            payload = {}
        try:
            user_id = int(payload.get("user_id") or 0)
        except (TypeError, ValueError):
            user_id = 0
        plan = str(payload.get("plan") or "").strip().lower()
        plan = LEGACY_PLAN_ALIASES.get(plan, plan)
        if plan not in SUBSCRIPTION_PLANS:
            plan = "monthly"
        try:
            amount = round(float(payload.get("amount") or 0), 2)
        except (TypeError, ValueError):
            amount = 0.0
        method = str(payload.get("method") or "manual").strip().lower()[:40] or "manual"
        status = str(payload.get("status") or "approved").strip().lower()
        if status not in SUBSCRIPTION_STATUSES and status not in ("paid",):
            status = "approved"
        if status == "paid":
            status = "approved"
        if user_id <= 0:
            return fail("user_id مطلوب", code="missing_user")

        conn = _connect_db()
        try:
            user_row = conn.execute(
                "SELECT * FROM users WHERE id = ?", (user_id,)
            ).fetchone()
            if user_row is None:
                return fail("الحساب غير موجود", status=404, code="user_not_found")
            now = time.time()
            created_at = datetime.now().astimezone().isoformat(timespec="seconds")
            cur = conn.execute(
                """
                INSERT INTO subscription_requests
                    (user_id, plan, amount, status, method, reference, note, admin_note,
                     created_at, created_ts, reviewed_at, reviewed_ts)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (user_id, plan, amount, status, method, str(payload.get("reference") or "").strip()[:120],
                 str(payload.get("note") or "").strip()[:400], "admin", created_at, now,
                 created_at, now),
            )
            req_id = int(cur.lastrowid)
            # تفعيل الباقة على حساب المستخدم عند الموافقة
            if status == "approved":
                try:
                    _activate_plan_for_user(conn, user_row, plan, "admin")
                except sqlite3.Error:
                    pass
            conn.commit()
            row = conn.execute(
                "SELECT * FROM subscription_requests WHERE id = ?", (req_id,)
            ).fetchone()
        except sqlite3.Error as exc:
            log.exception("فشل إنشاء دفعة/اشتراك")
            return fail(f"تعذّر حفظ الدفعة: {exc}", status=500)
        finally:
            conn.close()

        log.info("دفعة/اشتراك #%s للحساب #%s — %s (%s)", req_id, user_id, plan, status)
        notifications.notify_payment(
            tx_id=req_id,
            user_id=user_id,
            name=str(user_row["full_name"] or user_row["username"] or ""),
            plan=str(plan),
            amount=float(amount),
            method=method,
            status=status,
        )
        _pu = _public_user(user_row)
        notifications.notify_leaderboard(
            user_id=user_id,
            name=str(user_row["full_name"] or user_row["username"] or ""),
            contact=str(user_row["email"] or ""),
            plan=str(plan),
            sub_status=status,
            equity=_pu.get("balance", 0),
            net_profit=0,
            win_rate=0,
        )
        return jsonify({"ok": True, "id": req_id, "status": status})

    @app.post("/api/admin/subscriptions/<int:req_id>")
    def admin_subscription_update(req_id: int) -> Response:
        denied = _staff_guard()
        if denied is not None:
            return denied
        payload = request.get_json(silent=True) or {}
        if not isinstance(payload, dict):
            payload = {}
        action = str(payload.get("action") or "").strip().lower()
        if action not in ("approve", "reject"):
            return fail("الإجراء لازم يكون approve أو reject", code="invalid_action")
        admin_note = str(payload.get("admin_note") or "").strip()[:400]
        now = time.time()
        reviewed_at = datetime.now().astimezone().isoformat(timespec="seconds")

        try:
            with _DB_LOCK:
                conn = _connect_db()
                try:
                    req = conn.execute(
                        "SELECT * FROM subscription_requests WHERE id = ?", (req_id,)
                    ).fetchone()
                    if not req:
                        return fail("الطلب غير موجود", status=404, code="request_missing")
                    if str(req["status"]) != "pending":
                        return fail("الطلب اتراجع بالفعل", status=409, code="already_reviewed")
                    plan = str(req["plan"] or "")
                    if plan not in SUBSCRIPTION_PLANS:
                        return fail("باقة الطلب غير صالحة", code="invalid_plan")

                    user_row = conn.execute("SELECT * FROM users WHERE id = ?", (req["user_id"],)).fetchone()
                    if not user_row:
                        return fail("صاحب الطلب غير موجود", status=404, code="user_missing")
                    if _is_super_email(str(user_row["email"] or "")) or _user_role(user_row) == "super_admin":
                        return fail("حساب السوبر أدمن محمي — لا يمكن تعديله", status=403, code="super_admin_protected")

                    if action == "approve":
                        _activate_plan_for_user(conn, user_row, plan, "subscription")
                        conn.execute(
                            """
                            UPDATE subscription_requests
                            SET status = 'approved', admin_note = ?, reviewed_at = ?, reviewed_ts = ?
                            WHERE id = ?
                            """,
                            (admin_note, reviewed_at, now, req_id),
                        )
                        message = f"تم اعتماد الطلب وتفعيل {SUBSCRIPTION_PLANS[plan]['label']}"
                    else:
                        conn.execute(
                            """
                            UPDATE subscription_requests
                            SET status = 'rejected', admin_note = ?, reviewed_at = ?, reviewed_ts = ?
                            WHERE id = ?
                            """,
                            (admin_note, reviewed_at, now, req_id),
                        )
                        message = "تم رفض الطلب"

                    conn.commit()
                    updated_req = conn.execute(
                        "SELECT * FROM subscription_requests WHERE id = ?", (req_id,)
                    ).fetchone()
                    updated_user = conn.execute(
                        "SELECT * FROM users WHERE id = ?", (user_row["id"],)
                    ).fetchone()
                finally:
                    conn.close()
        except sqlite3.Error as exc:  # pragma: no cover
            log.exception("فشل مراجعة طلب اشتراك")
            return fail(f"تعذّر تحديث الطلب: {exc}", status=500)

        log.info("الأدمن راجع طلب الاشتراك #%s: %s", req_id, action)
        _audit(
            f"subscription.{action}",
            "subscription_request",
            req_id,
            f"plan={plan} user_id={user_row['id']}",
        )
        if action == "approve":
            notifications.notify_sheet(
                "new_subscription",
                str(user_row["email"]),
                details=f"طلب اشتراك #{req_id} — اعتماد من الإدارة",
                plan=str(SUBSCRIPTION_PLANS[plan]["label"]),
                name=str(user_row["full_name"] or "") if "full_name" in user_row.keys() else "",
                phone=str(user_row["phone"] or "") if "phone" in user_row.keys() else "",
                user_id=user_row["id"], trader_id=_trader_id_for_row(user_row),
            )
            notifications.notify_payment(
                tx_id=req_id,
                user_id=user_row["id"],
                name=str(user_row["full_name"] or user_row["username"] or ""),
                plan=str(plan),
                amount=int(req["amount"]) if "amount" in req.keys() else int(SUBSCRIPTION_PLANS[plan]["price"]),
                method="manual",
                status="approved",
            )
        else:
            notifications.notify_payment(
                tx_id=req_id,
                user_id=user_row["id"],
                name=str(user_row["full_name"] or user_row["username"] or ""),
                plan=str(plan),
                amount=int(req["amount"]) if "amount" in req.keys() else int(SUBSCRIPTION_PLANS[plan]["price"]),
                method="manual",
                status="rejected",
            )
        _pu = _public_user(updated_user)
        notifications.notify_leaderboard(
            user_id=user_row["id"],
            name=str(user_row["full_name"] or user_row["username"] or ""),
            contact=str(user_row["email"] or ""),
            plan=str(_pu.get("plan") or "free"),
            sub_status="active" if action == "approve" else "rejected",
            equity=_pu.get("balance", 0),
            net_profit=0,
            win_rate=0,
        )
        return jsonify(
            {
                "ok": True,
                "message": message,
                "request": _request_public(updated_req),
                "user": _public_user(updated_user),
            }
        )

    def owner_state(snapshot: dict[str, Any] | None = None) -> dict[str, Any]:
        private = _private_mode()
        return {
            "ok": True,
            "private_mode": private,
            "registration_open": not private,
            "binance": _binance_state(),
            "balances": snapshot or None,
            "trader_ids": _trader_ids_state(),
        }

    @app.get("/api/admin/state")
    def admin_state() -> Response:
        denied = _admin_guard()
        if denied is not None:
            return denied
        return jsonify(owner_state())

    @app.post("/api/admin/settings")
    def admin_settings() -> Response:
        denied = _admin_guard()
        if denied is not None:
            return denied
        payload = request.get_json(silent=True) or {}
        if "private_mode" not in payload:
            return fail("لا يوجد إعداد لتحديثه")
        private = _as_bool(payload.get("private_mode"))
        try:
            _write_setting("private_mode", "1" if private else "0")
        except sqlite3.Error as exc:  # pragma: no cover
            log.exception("فشل تحديث إعداد الوضع الخاص")
            return fail(f"تعذّر تحديث الإعداد: {exc}", status=500)
        _audit("settings.private_mode", "setting", "private_mode", "1" if private else "0")
        log.info("الوضع الخاص: %s", "مفعّل" if private else "مقفول")
        return jsonify(owner_state())

    @app.post("/api/admin/sync")
    def admin_sheet_sync() -> Response:
        """مزامنة كاملة فورية للمستخدمين والاشتراكات/المدفوعات مع Google Sheet."""
        denied = _admin_guard()
        if denied is not None:
            return denied
        ok, error, users_count, subs_count = _push_sheet_snapshot()
        if not ok:
            messages = {
                "sheet_not_configured": "GOOGLE_SHEET_WEBHOOK_URL غير موجود في إعدادات السيرفر",
                "sheet_url_blocked": "رابط Webhook غير مسموح — لازم https على نطاق Apps Script",
                "sheet_unavailable": "تعذّر الوصول إلى Google Sheet — راجع الرابط ونشره للعام",
            }
            return fail(
                messages.get(error, "تعذّر إرسال النسخة الاحتياطية"),
                status=400 if error in ("sheet_not_configured", "sheet_url_blocked") else 502,
                code=error,
            )
        log.info("مزامنة Google Sheet: %s مستخدم و%s اشتراك/دفعة", users_count, subs_count)
        _audit("settings.sheet_sync", "setting", "google_sheet", f"users={users_count}; subscriptions={subs_count}")
        return jsonify(
            {
                "ok": True,
                "users": users_count,
                "subscriptions": subs_count,
                "payments": subs_count,
                "synced_at": datetime.now().astimezone().isoformat(timespec="seconds"),
            }
        )

    @app.get("/api/admin/trader-ids")
    def admin_trader_ids_get() -> Response:
        denied = _admin_guard()
        if denied is not None:
            return denied
        return jsonify(_trader_ids_state())

    @app.post("/api/admin/trader-ids")
    def admin_trader_ids_save() -> Response:
        """تغيير معرّفي السوبر أدمن داخل النطاق المحجوز BT-1000..BT-1099 فقط."""
        denied = _admin_guard()
        if denied is not None:
            return denied
        payload = request.get_json(silent=True) or {}
        if not isinstance(payload, dict):
            payload = {}
        emails = _super_admin_email_order()
        current = {email: trader_id for email, trader_id in _super_trader_id_plan()}
        requested: list[tuple[str, str]] = []
        for index, email in enumerate(emails):
            key = "super_admin" if index == 0 else "second_super_admin"
            raw = payload.get(key)
            if raw is None or str(raw).strip() == "":
                trader_id = current.get(email, "")
            else:
                trader_id = _admin_trader_id(raw)
            if not trader_id:
                return fail(
                    "معرّف السوبر أدمن لازم يكون داخل النطاق المحجوز BT-1000 إلى BT-1099",
                    code="invalid_super_trader_id",
                )
            requested.append((email, trader_id))
        if len(requested) < 2 and str(payload.get("second_super_admin") or "").strip():
            return fail(
                "السوبر أدمن الثاني غير مُعد — أضف SECOND_SUPER_ADMIN_EMAIL أولاً",
                code="second_super_admin_missing",
            )
        if len({trader_id for _, trader_id in requested}) != len(requested):
            return fail("لا يمكن استخدام نفس المعرّف للسوبر أدمن الاثنين", code="duplicate_super_trader_id")

        try:
            with _DB_LOCK:
                conn = _connect_db()
                try:
                    for email, trader_id in requested:
                        holder = conn.execute(
                            "SELECT id, email FROM users WHERE trader_id = ? AND lower(email) <> ?",
                            (trader_id, email),
                        ).fetchone()
                        if holder is not None:
                            return fail(
                                f"المعرّف {trader_id} مستخدم بالفعل في حساب آخر — اختر معرّفًا غيره",
                                code="trader_id_taken",
                            )
                    # تفريغ المعرّفين أولاً يسمح بتبديلهما بدون تعارض في الفهرس الفريد.
                    placeholders = ",".join("?" for _ in emails)
                    conn.execute(
                        f"UPDATE users SET trader_id = '' WHERE lower(email) IN ({placeholders})",
                        tuple(emails),
                    )
                    for email, trader_id in requested:
                        conn.execute(
                            "UPDATE users SET trader_id = ? WHERE lower(email) = ?",
                            (trader_id, email),
                        )
                    for index, (email, trader_id) in enumerate(requested):
                        setting_key = "super_admin_trader_id" if index == 0 else "second_super_admin_trader_id"
                        conn.execute(
                            "INSERT INTO settings (key, value) VALUES (?, ?) "
                            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                            (setting_key, trader_id),
                        )
                    conn.commit()
                finally:
                    conn.close()
        except sqlite3.Error as exc:  # pragma: no cover
            log.exception("فشل تحديث معرّفات السوبر أدمن")
            return fail(f"تعذّر حفظ معرّفات المتداولين: {exc}", status=500)

        _audit(
            "settings.trader_ids",
            "setting",
            "super_admin_trader_ids",
            ", ".join(f"{email}={trader_id}" for email, trader_id in requested),
        )
        log.info("تحديث معرّفات السوبر أدمن: %s", ", ".join(f"{e}={t}" for e, t in requested))
        return jsonify(_trader_ids_state())

    @app.post("/api/admin/binance")
    def admin_binance_save() -> Response:
        denied = _admin_guard()
        if denied is not None:
            return denied
        payload = request.get_json(silent=True) or {}
        api_key = str(payload.get("api_key", "")).strip()
        api_secret = str(payload.get("api_secret", "")).strip()
        if not BINANCE_KEY_RE.match(api_key) or not BINANCE_KEY_RE.match(api_secret):
            return fail("أدخل API Key و API Secret صحيحين (حروف وأرقام فقط)", code="binance_format")

        try:
            snapshot = _binance_snapshot(api_key, api_secret)
        except BinanceError as exc:
            return fail(exc.message, status=400, code=exc.code)
        except Exception as exc:  # pragma: no cover
            log.exception("فشل التحقق من مفاتيح Binance")
            return fail(f"تعذّر التحقق من المفاتيح: {exc}", status=502, code="binance_error")

        try:
            _write_setting("binance_api_key", _encrypt_secret(api_key))
            _write_setting("binance_api_secret", _encrypt_secret(api_secret))
            _write_setting("binance_connected_at", datetime.now().astimezone().isoformat(timespec="seconds"))
            _write_setting("binance_last_sync", snapshot["fetched_at"])
            _write_setting("binance_last_error", "")
        except sqlite3.Error as exc:  # pragma: no cover
            log.exception("فشل حفظ مفاتيح Binance")
            return fail(f"تعذّر حفظ المفاتيح: {exc}", status=500)

        _audit("binance.connect", "setting", "binance_api_key", f"key={_mask_key(api_key)}")
        log.info("تم ربط مفاتيح Binance (قراءة فقط) — %s", _mask_key(api_key))
        return jsonify(owner_state(snapshot))

    @app.delete("/api/admin/binance")
    def admin_binance_remove() -> Response:
        denied = _admin_guard()
        if denied is not None:
            return denied
        try:
            for key in ("binance_api_key", "binance_api_secret", "binance_connected_at",
                        "binance_last_sync", "binance_last_error"):
                _delete_setting(key)
        except sqlite3.Error as exc:  # pragma: no cover
            log.exception("فشل حذف مفاتيح Binance")
            return fail(f"تعذّر حذف المفاتيح: {exc}", status=500)
        if _exec_mode() == "live":
            _write_setting("binance_exec_mode", "off")
            log.info("تم إيقاف التنفيذ الحقيقي بعد حذف مفاتيح Binance")
        _audit("binance.disconnect", "setting", "binance_api_key", "keys removed")
        log.info("تم حذف مفاتيح Binance")
        return jsonify(owner_state())

    @app.get("/api/admin/binance/balance")
    def admin_binance_balance() -> Response:
        denied = _admin_guard()
        if denied is not None:
            return denied
        with _BN_LOCK:
            api_key, api_secret = _binance_credentials()
            if not api_key or not api_secret:
                return fail("مفاتيح Binance غير محفوظة — اربط الحساب الأول", code="binance_missing")
            try:
                snapshot = _binance_snapshot(api_key, api_secret)
            except BinanceError as exc:
                try:
                    _write_setting("binance_last_error", exc.message)
                except sqlite3.Error:
                    pass
                return fail(exc.message, status=502, code=exc.code)
            except Exception as exc:  # pragma: no cover
                log.exception("فشل جلب رصيد Binance")
                return fail(f"تعذّر جلب الرصيد: {exc}", status=502, code="binance_error")
            try:
                _write_setting("binance_last_sync", snapshot["fetched_at"])
                _write_setting("binance_last_error", "")
            except sqlite3.Error:
                pass
        return jsonify({"ok": True, **snapshot})

    # ------------------------------------------------------------------ تنفيذ حقيقي (Futures)
    @app.post("/api/admin/binance/exec")
    def admin_binance_exec_save() -> Response:
        denied = _admin_guard()
        if denied is not None:
            return denied
        payload = request.get_json(silent=True) or {}
        mode = str(payload.get("mode", "off")).strip().lower()
        if mode not in EXEC_MODES:
            return fail("وضع التنفيذ غير صالح — متوقف / Testnet / حقيقي", code="binance_exec")

        try:
            max_usdt = float(payload.get("max_usdt", 50))
        except (TypeError, ValueError):
            max_usdt = 50.0
        if not math.isfinite(max_usdt):
            max_usdt = 50.0
        max_usdt = min(EXEC_MAX_LIMIT, max(EXEC_MIN_NOTIONAL, max_usdt))

        testnet_key = str(payload.get("testnet_key", "")).strip()
        testnet_secret = str(payload.get("testnet_secret", "")).strip()
        if testnet_key or testnet_secret:
            if not BINANCE_KEY_RE.match(testnet_key) or not BINANCE_KEY_RE.match(testnet_secret):
                return fail("مفاتيح Testnet غير صحيحة (حروف وأرقام فقط)", code="binance_format")

        # التحقق من المفاتيح قبل تفعيل أي وضع
        if mode != "off":
            creds: tuple[str, str] | None = None
            if mode == "testnet":
                stored_key, stored_secret = _testnet_credentials()
                if testnet_key:
                    creds = (testnet_key, testnet_secret)
                else:
                    creds = (stored_key, stored_secret)
            else:
                creds = _binance_credentials()
            if not creds[0] or not creds[1]:
                hint = "اربط مفاتيح Testnet" if mode == "testnet" else "اربط مفاتيح Binance الأول (أو فعّل Futures عليها)"
                return fail(hint, code="binance_missing")
            try:
                balance = _futures_balance(mode, creds)
            except BinanceError as exc:
                return fail(f"فشل التحقق من المفاتيح: {exc.message}", status=400, code=exc.code)
            except Exception as exc:  # pragma: no cover
                log.exception("فشل التحقق من مفاتيح تنفيذ Binance")
                return fail(f"تعذّر التحقق من المفاتيح: {exc}", status=502, code="binance_error")

        try:
            _write_setting("binance_exec_mode", mode)
            _write_setting("binance_exec_max_usdt", f"{max_usdt:.2f}")
            if testnet_key:
                _write_setting("binance_testnet_api_key", _encrypt_secret(testnet_key))
                _write_setting("binance_testnet_api_secret", _encrypt_secret(testnet_secret))
        except sqlite3.Error as exc:  # pragma: no cover
            log.exception("فشل حفظ إعدادات التنفيذ")
            return fail(f"تعذّر حفظ الإعدادات: {exc}", status=500)

        _audit("binance.exec_mode", "setting", "binance_exec_mode", f"mode={mode} max_usdt={max_usdt:.2f}")
        log.info(
            "إعدادات التنفيذ الحقيقي: الوضع=%s · أقصى حجم=%.2f USDT", mode, max_usdt
        )
        return jsonify({"ok": True, "exec": _exec_state()})

    @app.get("/api/admin/binance/exec")
    def admin_binance_exec_state() -> Response:
        denied = _admin_guard()
        if denied is not None:
            return denied
        return jsonify({"ok": True, "exec": _exec_state()})

    @app.get("/api/trade/config")
    def trade_config() -> Response:
        denied = _admin_guard()
        if denied is not None:
            return denied
        return jsonify({"ok": True, "exec": _exec_state()})

    @app.get("/api/trade/positions")
    def trade_positions() -> Response:
        denied = _admin_guard()
        if denied is not None:
            return denied
        mode = _exec_mode()
        if mode == "off":
            return fail("التنفيذ الحقيقي متوقف", status=403, code="binance_exec_off")
        try:
            balance = _futures_balance(mode)
            positions = _futures_positions(mode)
        except BinanceError as exc:
            return fail(exc.message, status=502, code=exc.code)
        return jsonify({"ok": True, "mode": mode, "balance": balance, "positions": positions})

    @app.post("/api/trade/order")
    def trade_order() -> Response:
        denied = _admin_guard()
        if denied is not None:
            return denied
        mode = _exec_mode()
        if mode == "off":
            return fail(
                "التنفيذ الحقيقي متوقف — فعّله من لوحة الإدارة (Testnet أو حقيقي) الأول",
                status=403,
                code="binance_exec_off",
            )
        payload = request.get_json(silent=True) or {}
        try:
            result = _execute_market_order(mode, payload)
        except TradeError as exc:
            return fail(exc.message, status=exc.status, code=exc.code)
        return jsonify(result)

    @app.post("/api/trade/close")
    def trade_close() -> Response:
        denied = _admin_guard()
        if denied is not None:
            return denied
        mode = _exec_mode()
        if mode == "off":
            return fail("التنفيذ الحقيقي متوقف", status=403, code="binance_exec_off")
        payload = request.get_json(silent=True) or {}
        base = str(payload.get("symbol", "")).strip()

        with _FUT_EXEC_LOCK:
            try:
                symbol, info = _futures_resolve_symbol(mode, base)
                step = _futures_filter(info, "LOT_SIZE", "stepSize", "0")
                positions = _futures_positions(mode)
                pos = next((p for p in positions if p["symbol"] == symbol), None)
                if not pos:
                    return fail("مفيش مركز مفتوح للأصل ده على Binance", code="binance_position")

                _futures_cancel_symbol_orders(mode, symbol)
                qty = _floor_to_step(pos["qty"], step)
                params = {
                    "symbol": symbol,
                    "side": "SELL" if pos["side"] == "buy" else "BUY",
                    "type": "MARKET",
                    "quantity": _fmt_step(qty, step),
                    "newOrderRespType": "RESULT",
                }
                if pos.get("position_side") in ("LONG", "SHORT"):
                    params["positionSide"] = pos["position_side"]
                else:
                    params["reduceOnly"] = "true"
                order = _futures_place_order(mode, params)
                exit_price = _futures_order_price(order, pos["mark"] or pos["entry"])
            except BinanceError as exc:
                return fail(exc.message, status=502, code=exc.code)
            except Exception as exc:  # pragma: no cover
                log.exception("فشل إغلاق مركز حقيقي على Binance Futures")
                return fail(f"تعذّر إغلاق المركز: {exc}", status=502, code="binance_error")

        realized = (exit_price - pos["entry"]) * pos["qty"] * (1 if pos["side"] == "buy" else -1)
        return jsonify(
            {
                "ok": True,
                "mode": mode,
                "symbol": symbol,
                "side": pos["side"],
                "quantity": qty,
                "entry_price": round(pos["entry"], 10),
                "exit_price": round(exit_price, 10),
                "realized_pnl": round(realized, 8),
                "order_id": order.get("orderId"),
            }
        )

    @app.get("/api/copilot/status")
    def copilot_status_route() -> Response:
        """حالة Gemini ووضع التنفيذ — مفيهاش أي مفاتيح، والواجهة بتستخدمها لعرض حالة الاتصال."""
        state = _exec_state()
        payload = copilot_status(
            {
                "mode": state["mode"],
                "max_usdt": state["max_usdt"],
                "min_notional": EXEC_MIN_NOTIONAL,
                "leverage_max": EXEC_LEVERAGE_MAX,
                "ready": state["ready"],
            }
        )
        # حصة الأسئلة + حالة القفل للزائر المسجّل (العدّاد بيعتمد على السيرفر فقط)
        try:
            row = _current_user()
            if row is not None:
                conn = _connect_db()
                try:
                    access = _access_state(row)
                    payload["usage"] = _bot_quota(conn, row)
                    payload["access"] = {
                        "locked": access["access_locked"],
                        "trial_active": access["trial_active"],
                        "trial_expires_at": access["trial_expires_at"],
                    }
                finally:
                    conn.close()
        except sqlite3.Error:
            pass
        return jsonify(payload)

    # ------------------------------------------------------------------ كوبايلوت Gemini
    @app.post("/api/copilot/chat")
    @login_required
    def copilot_chat_route() -> Response:
        """محادثة الكوبايلوت — بترجّع رد نصي وأوامر مجهّزة للمراجعة، ومبتنفذش أي صفقة."""
        blocked = _onboarding_blocked()
        if blocked is not None:
            return blocked
        locked = _access_blocked()
        if locked is not None:
            return locked
        if not _rate_allowed(f"copilot:{g.pt_user['id']}", 20, 300.0):
            return fail("رسائل كتير للكوبايلوت — استنى دقيقة وجرّب تاني", status=429, code="rate_limited")
        payload = request.get_json(silent=True) or {}
        message = str(payload.get("message", "")).strip()
        image = str(payload.get("image") or "").strip()
        if image:
            if len(image) > COPILOT_IMAGE_MAX_CHARS:
                return fail("صورة الشارت كبيرة أوي — جرّب صورة أصغر", status=413, code="copilot_image_large")
            if not re.match(r"^data:image/(png|jpe?g|webp);base64,", image, re.I):
                return fail("صيغة صورة الشارت غير مدعومة (PNG / JPG / WEBP بس)", code="copilot_image_type")
        if not message and not image:
            return fail("اكتب رسالتك الأول أو ارفق صورة شارت", code="copilot_empty")
        if len(message) > 4000:
            return fail("الرسالة طويلة جدًا — اختصرها شوية", code="copilot_long")
        # حد الأسئلة المجانية: احتساب ذري من قاعدة البيانات قبل أي استهلاك للـ AI
        usage = None
        try:
            quota_conn = _connect_db()
            try:
                quota_row = quota_conn.execute(
                    "SELECT * FROM users WHERE id = ?", (g.pt_user["id"],)
                ).fetchone() or g.pt_user
                usage = _bot_consume_trial(quota_conn, quota_row)
                if usage is not None and usage.get("blocked"):
                    return fail(
                        f"انتهى حد الأسئلة المجانية ({BOT_TRIAL_LIMIT} أسئلة خلال {TRIAL_DAYS} أيام من التجربة) — فعّل اشتراكك لمتابعة ردود المساعد",
                        status=403,
                        code="bot_limit_reached",
                        usage=usage,
                    )
            finally:
                quota_conn.close()
        except sqlite3.Error:
            log.exception("تعذّر احتساب حصة أسئلة المساعد")
            usage = None
        history = payload.get("history")
        if not isinstance(history, list):
            history = []
        profile = str(payload.get("profile") or "balanced")
        state = _exec_state()
        limits = {
            "mode": state["mode"],
            "max_usdt": state["max_usdt"],
            "min_notional": EXEC_MIN_NOTIONAL,
            "leverage_max": EXEC_LEVERAGE_MAX,
            "ready": state["ready"],
        }
        result = copilot_chat(message, history, profile, engine.snapshot(), limits, image=image)
        result["usage"] = usage or {"tier": "unlimited", "limit": None, "used": 0, "remaining": None}
        return jsonify(result)

    @app.post("/api/copilot/confirm")
    def copilot_confirm_route() -> Response:
        """التنفيذ الفعلي — بيتطلب مفتاح الأدمن + تأكيد صريح + أمر مجهّز صالح للاستخدام مرة واحدة."""
        denied = _admin_guard()
        if denied is not None:
            return denied
        payload = request.get_json(silent=True) or {}
        if payload.get("confirm") is not True:
            return fail("التنفيذ لازم يتأكد صريح من المستخدم", code="copilot_confirm")
        mode = _exec_mode()
        if mode == "off":
            return fail(
                "التنفيذ الحقيقي متوقف — فعّله من لوحة الإدارة (Testnet أو حقيقي) الأول",
                status=403,
                code="binance_exec_off",
            )
        proposal = take_proposal(str(payload.get("id", "")).strip())
        if not proposal:
            return fail(
                "الأمر انتهت صلاحيته أو اتنفذ قبل كده — اطلب أمر جديد من الكوبايلوت",
                status=410,
                code="proposal_expired",
            )
        try:
            result = _execute_market_order(
                mode,
                {
                    "symbol": proposal["symbol"],
                    "side": proposal["side"],
                    "notional_usdt": proposal["notional"],
                    "leverage": proposal["leverage"],
                    "sl_pct": proposal["sl_pct"],
                    "tp_pct": proposal["tp_pct"],
                },
            )
        except TradeError as exc:
            return fail(exc.message, status=exc.status, code=exc.code, proposal=proposal)
        log.info(
            "Co-pilot: تنفيذ مؤكد يدويًا — %s %s %.2f USDT (%s)",
            proposal["side"],
            proposal["symbol"],
            proposal["notional"],
            mode,
        )
        return jsonify({"ok": True, "proposal": proposal, **result})

    # ------------------------------------------------------------------ JSON
    @app.get("/api/prices")
    def prices() -> Response:
        return jsonify(engine.snapshot())

    @app.get("/api/candles")
    def candles() -> Response:
        key = str(request.args.get("key", "")).strip()
        interval = str(request.args.get("interval", "1h")).strip().lower()
        limit = request.args.get("limit", default="150")
        end_raw = str(request.args.get("end", "")).strip()
        kind, _, symbol = key.partition(":")
        if kind not in {"stock", "commodity", "crypto"} or not symbol:
            return fail("مفتاح الأصل غير صالح")
        # نسمح بـ "=" لأن رموز البورصات الآجلة (GC=F, CL=F...) تحتوي عليه
        if not re.match(r"^[A-Za-z0-9][A-Za-z0-9._=\-]{0,23}$", symbol):
            return fail("رمز الأصل غير صالح", code="invalid_symbol")
        if interval not in providers.CANDLE_INTERVALS:
            return fail("الفاصل الزمني غير صالح", code="invalid_interval")
        end_ts = None
        if end_raw:
            try:
                end_ts = int(float(end_raw))
            except ValueError:
                end_ts = None
        try:
            rows = providers.fetch_candles(kind, symbol, interval, int(limit), end_ts)
        except ValueError:
            return fail("قيمة limit غير صالحة")
        except providers.ProviderError as exc:
            return fail(str(exc), status=502)
        except Exception as exc:  # pragma: no cover
            log.exception("فشل جلب الشموع")
            return fail(f"تعذّر جلب الشموع: {exc}", status=502)
        return jsonify({"ok": True, "key": key, "interval": interval, "candles": rows})

    @app.get("/api/health")
    def health() -> Response:
        snapshot = engine.snapshot()
        return jsonify(
            {
                "ok": True,
                "assets": len(snapshot["assets"]),
                "interval": snapshot["interval"],
                "version": snapshot["version"],
                "updated_at": snapshot["updated_at"],
            }
        )

    @app.post("/api/refresh")
    @login_required
    def refresh() -> Response:
        # التحديث اليدوي بيمسك الـ engine لحد 15 ثانية — حد أقصى مرة كل 10 ثواني لكل جهاز
        ip = request.remote_addr or ""
        if not _rate_allowed(f"refresh:{ip}", 2, 10.0):
            return fail("استنى شوية قبل التحديث اليدوي التاني", status=429, code="rate_limited")
        snapshot = engine.refresh(wait_seconds=15.0)
        return jsonify({"ok": True, "snapshot": snapshot})

    @app.post("/api/settings")
    def settings() -> Response:
        """فاصل تحديث الأسعار إعداد عام للسيرفر — السوبر أدمن فقط يغيّره."""
        denied = _admin_guard()
        if denied is not None:
            return denied
        payload = request.get_json(silent=True) or {}
        try:
            snapshot = engine.set_interval(payload.get("interval"))
        except ValueError as exc:
            return fail(str(exc))
        _audit("settings.interval", "setting", "interval", str(snapshot.get("interval", "")))
        return jsonify({"ok": True, "snapshot": snapshot})

    # ------------------------------------------------------------------ قائمة المتابعة
    @app.post("/api/watchlist")
    @login_required
    def add_asset() -> Response:
        payload = request.get_json(silent=True) or {}
        if not _rate_allowed(f"watchlist:{g.pt_user['id']}", 30, 60.0):
            return fail("تعديلات كثيرة على قائمة المتابعة — جرّب بعد شوية", status=429, code="rate_limited")
        kind = str(payload.get("kind", "")).strip().lower()
        raw = str(payload.get("symbol", "")).strip()[:24]
        if not raw:
            return fail("اكتب رمز السهم أو اسم العملة")
        try:
            snapshot = engine.add(kind, raw)
        except ValueError as exc:
            return fail(str(exc))
        except Exception as exc:  # pragma: no cover - خطأ خارجي غير متوقع
            log.exception("فشل إضافة أصل")
            return fail(f"تعذّر إضافة الأصل: {exc}", status=502)
        return jsonify({"ok": True, "snapshot": snapshot})

    @app.delete("/api/watchlist/<kind>/<path:symbol>")
    @login_required
    def remove_asset(kind: str, symbol: str) -> Response:
        if not _rate_allowed(f"watchlist:{g.pt_user['id']}", 30, 60.0):
            return fail("تعديلات كثيرة على قائمة المتابعة — جرّب بعد شوية", status=429, code="rate_limited")
        try:
            snapshot = engine.remove(kind, symbol)
        except KeyError:
            return fail("الأصل مش موجود في المتابعة", status=404)
        return jsonify({"ok": True, "snapshot": snapshot})

    # ------------------------------------------------------------------ SSE
    @app.get("/api/stream")
    def stream() -> Response:
        def generate() -> Iterator[str]:
            yield "retry: 2000\n\n"
            yield ": connected\n\n"
            last_version = -1
            spark_cache: dict[str, list[float]] = {}
            idle = 0
            while True:
                snapshot = engine.wait_for_update(last_version, timeout=10.0)
                if snapshot is None:
                    idle += 1
                    yield ": ping\n\n"
                    if idle > 30:
                        break
                    continue
                idle = 0
                last_version = snapshot["version"]
                payload = json.dumps(
                    _strip_unchanged_sparks(snapshot, spark_cache),
                    ensure_ascii=False,
                    separators=(",", ":"),
                )
                yield f"event: prices\ndata: {payload}\n\n"

        response = Response(stream_with_context(generate()), mimetype="text/event-stream")
        response.headers["Cache-Control"] = "no-cache, no-transform"
        response.headers["Connection"] = "keep-alive"
        response.headers["X-Accel-Buffering"] = "no"
        return response

    # ------------------------------------------------------------------ إحصائيات الملف الشخصي والتقدم
    @app.get("/api/profile/stats")
    @login_required
    def profile_stats() -> Response:
        """إحصائيات المستخدم: XP، النماذج المكتملة، الرصيد التجريبي، حالة الإيميل."""
        user_id = int(g.pt_user["id"])
        now = time.time()

        conn = _connect_db()
        try:
            # بيانات المستخدم الأساسية
            row = conn.execute(
                "SELECT username, email, full_name, email_verified, email_verified_ts, "
                "phone_verified, demo_balance, role, plan, trial_used, created_ts "
                "FROM users WHERE id = ?",
                (user_id,),
            ).fetchone()
            if row is None:
                return fail("الحساب غير موجود", status=404, code="user_missing")

            # إجمالي نقاط XP من جميع الأحداث
            total_xp_row = conn.execute(
                "SELECT COALESCE(SUM(xp), 0) AS total_xp FROM xp_events WHERE user_id = ?",
                (user_id,),
            ).fetchone()
            total_xp = int(total_xp_row["total_xp"] or 0)

            # عدد النماذج المكتملة بنجاح (correct = 1)
            completed_patterns = conn.execute(
                "SELECT COUNT(*) AS cnt FROM pattern_progress WHERE user_id = ? AND correct = 1",
                (user_id,),
            ).fetchone()["cnt"]

            # إجمالي محاولات التدريب
            total_attempts = conn.execute(
                "SELECT COUNT(*) AS cnt, SUM(CASE WHEN correct = 1 THEN 1 ELSE 0 END) AS ok_cnt "
                "FROM pattern_progress WHERE user_id = ?",
                (user_id,),
            ).fetchone()
            attempts = int(total_attempts["cnt"] or 0)
            ok_attempts = int(total_attempts["ok_cnt"] or 0)
            correct_pct = round((ok_attempts / attempts) * 100, 1) if attempts else 0.0

            # عدد الشارات (كل نمط مكتمل يعتبر شارة)
            badges = completed_patterns

            # عدد ملاحظات دفتر التداول المحفوظة
            journal_count = conn.execute(
                "SELECT COUNT(*) AS cnt FROM trade_journal WHERE user_id = ?",
                (user_id,),
            ).fetchone()["cnt"]

        except sqlite3.Error as exc:
            log.exception("فشل قراءة إحصائيات الملف الشخصي")
            return fail(f"تعذّر قراءة الإحصائيات: {exc}", status=500)
        finally:
            conn.close()

        demo_balance = float(row["demo_balance"] or 10000.0)

        return jsonify({
            "ok": True,
            "user": {
                "username": str(row["username"] or ""),
                "email": str(row["email"] or ""),
                "full_name": str(row["full_name"] or ""),
                "role": str(row["role"] or "user"),
                "plan": str(row["plan"] or "free"),
                "email_verified": bool(row["email_verified"]),
                "email_verified_ts": float(row["email_verified_ts"] or 0),
                "phone_verified": bool(row["phone_verified"]),
                "demo_balance": round(demo_balance, 2),
                "trial_used": bool(row["trial_used"]),
                "created_ts": float(row["created_ts"] or 0),
            },
            "learning": {
                "xp": total_xp,
                "completed_patterns": int(completed_patterns),
                "total_patterns": 25,  # عدد النماذج الحالية في pattern-data.js
                "badges": badges,
                "correct_pct": correct_pct,
                "attempts": attempts,
                "journal_count": int(journal_count or 0),
            },
        })

    # ------------------------------------------------------------------ دفتر التداول (Trade Journal)
    JOURNAL_MAX_ENTRIES = 500
    JOURNAL_SYMBOL_RE = re.compile(r"^[A-Za-z0-9_.:\-/ ]{0,30}$")
    JOURNAL_SIDES = ("buy", "sell", "wait")

    def _journal_view(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": int(row["id"]),
            "symbol": str(row["symbol"] or ""),
            "side": str(row["side"] or ""),
            "reason": str(row["reason"] or ""),
            "notes": str(row["notes"] or ""),
            "created_ts": float(row["created_ts"] or 0),
            "updated_ts": float(row["updated_ts"] or 0),
        }

    @app.get("/api/journal")
    @login_required
    def journal_list() -> Response:
        """آخر ملاحظات دفتر التداول الخاصة بالمستخدم الحالي فقط."""
        user_id = int(g.pt_user["id"])
        conn = _connect_db()
        try:
            rows = conn.execute(
                "SELECT id, symbol, side, reason, notes, created_ts, updated_ts "
                "FROM trade_journal WHERE user_id = ? ORDER BY id DESC LIMIT 100",
                (user_id,),
            ).fetchall()
            total = conn.execute(
                "SELECT COUNT(*) AS cnt FROM trade_journal WHERE user_id = ?",
                (user_id,),
            ).fetchone()["cnt"]
        except sqlite3.Error as exc:
            log.exception("فشل قراءة دفتر التداول")
            return fail(f"تعذّر قراءة دفتر التداول: {exc}", status=500)
        finally:
            conn.close()
        return jsonify({
            "ok": True,
            "entries": [_journal_view(r) for r in rows],
            "total": int(total or 0),
        })

    @app.post("/api/journal")
    @login_required
    def journal_create() -> Response:
        """إضافة ملاحظة جديدة (سبب دخول + ملاحظات) للمستخدم الحالي."""
        user_id = int(g.pt_user["id"])
        payload = request.get_json(silent=True) or {}
        if not isinstance(payload, dict):
            return fail("بيانات غير صالحة", status=400, code="bad_payload")

        symbol = str(payload.get("symbol") or "").strip()[:30]
        if symbol and not JOURNAL_SYMBOL_RE.match(symbol):
            return fail("رمز الأصل غير صالحة", status=400, code="bad_symbol")
        side = str(payload.get("side") or "").strip().lower()
        if side and side not in JOURNAL_SIDES:
            return fail("اتجاه الصفقة غير صالح", status=400, code="bad_side")
        reason = str(payload.get("reason") or "").strip()
        notes = str(payload.get("notes") or "").strip()
        if len(reason) < 3:
            return fail("اكتب سبب دخول الصفقة (3 أحرف على الأقل)", status=400, code="reason_required")
        if len(reason) > 500:
            return fail("سبب الدخول أطول من المسموح (500 حرف)", status=400, code="reason_too_long")
        if len(notes) > 1000:
            return fail("الملاحظات أطول من المسموح (1000 حرف)", status=400, code="notes_too_long")

        now = time.time()
        with _DB_LOCK:
            conn = _connect_db()
            try:
                cur = conn.execute(
                    "INSERT INTO trade_journal (user_id, symbol, side, reason, notes, created_ts, updated_ts) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (user_id, symbol, side, reason, notes, now, now),
                )
                entry_id = int(cur.lastrowid)
                # حد أقصى بسيط لكل مستخدم — نحذف الأقدم عند التجاوز
                conn.execute(
                    "DELETE FROM trade_journal WHERE user_id = ? AND id NOT IN ("
                    "SELECT id FROM trade_journal WHERE user_id = ? ORDER BY id DESC LIMIT ?)",
                    (user_id, user_id, JOURNAL_MAX_ENTRIES),
                )
                conn.commit()
                row = conn.execute(
                    "SELECT id, symbol, side, reason, notes, created_ts, updated_ts "
                    "FROM trade_journal WHERE id = ? AND user_id = ?",
                    (entry_id, user_id),
                ).fetchone()
            except sqlite3.Error as exc:
                conn.rollback()
                log.exception("فشل حفظ ملاحظة دفتر التداول")
                return fail(f"تعذّر حفظ الملاحظة: {exc}", status=500)
            finally:
                conn.close()

        _audit("journal.create", "user", user_id, f"entry={entry_id}")
        return jsonify({
            "ok": True,
            "message": "تم حفظ الملاحظة في دفتر التداول",
            "entry": _journal_view(row) if row else None,
        })

    @app.delete("/api/journal/<int:entry_id>")
    @login_required
    def journal_delete(entry_id: int) -> Response:
        """حذف ملاحظة يملكها المستخدم الحالي فقط."""
        user_id = int(g.pt_user["id"])
        with _DB_LOCK:
            conn = _connect_db()
            try:
                cur = conn.execute(
                    "DELETE FROM trade_journal WHERE id = ? AND user_id = ?",
                    (int(entry_id), user_id),
                )
                conn.commit()
                removed = cur.rowcount > 0
            except sqlite3.Error as exc:
                conn.rollback()
                log.exception("فشل حذف ملاحظة دفتر التداول")
                return fail(f"تعذّر حذف الملاحظة: {exc}", status=500)
            finally:
                conn.close()
        if not removed:
            return fail("الملاحظة غير موجودة", status=404, code="journal_missing")
        _audit("journal.delete", "user", user_id, f"entry={entry_id}")
        return jsonify({"ok": True, "message": "تم حذف الملاحظة"})

    @app.post("/api/demo/reset")
    @login_required
    def demo_reset() -> Response:
        """إعادة ضبط المحفظة التجريبية إلى 10,000 USDT."""
        user_id = int(g.pt_user["id"])
        now = time.time()

        try:
            with _DB_LOCK:
                conn = _connect_db()
                try:
                    row = conn.execute(
                        "SELECT demo_balance FROM users WHERE id = ?", (user_id,)
                    ).fetchone()
                    if row is None:
                        return fail("الحساب غير موجود", status=404, code="user_missing")

                    conn.execute(
                        "UPDATE users SET demo_balance = 10000 WHERE id = ?",
                        (user_id,),
                    )
                    conn.commit()
                    new_balance = 10000.0
                finally:
                    conn.close()

            _audit("demo.reset", "user", user_id, "demo_balance=10000")
            log.info("إعادة ضبط المحفظة التجريبية للمستخدم #%s → 10,000 USDT", user_id)

            return jsonify({
                "ok": True,
                "message": "تم إعادة ضبط المحفظة التجريبية إلى 10,000 USDT بنجاح",
                "demo_balance": new_balance,
            })
        except sqlite3.Error as exc:
            log.exception("فشل إعادة ضبط المحفظة التجريبية")
            return fail(f"تعذّر إعادة الضبط: {exc}", status=500)

    @app.post("/api/demo/balance")
    @login_required
    def demo_balance_set() -> Response:
        """مزامنة رصيد المحفظة التجريبية من فورم التداول مع رصيد الحساب الفعلي."""
        payload = request.get_json(silent=True) or {}
        try:
            value = float(payload.get("balance"))
        except (TypeError, ValueError):
            return fail("رصيد غير صالح", code="invalid_balance")
        if not (0 <= value <= 10_000_000):
            return fail("الرصيد خارج النطاق المسموح", code="invalid_balance")
        value = round(value, 2)
        user_id = int(g.pt_user["id"])
        conn = _connect_db()
        try:
            with _DB_LOCK:
                conn.execute("UPDATE users SET demo_balance = ? WHERE id = ?", (value, user_id))
                conn.commit()
        except sqlite3.Error as exc:
            log.exception("فشل مزامنة الرصيد التجريبي")
            return fail(f"تعذّر حفظ الرصيد: {exc}", status=500)
        finally:
            conn.close()
        return jsonify({"ok": True, "demo_balance": value})

    @app.post("/api/leaderboard/sync")
    @login_required
    def leaderboard_sync() -> Response:
        """مزامنة أداء المتداول (Equity/Net Profit/Win Rate) مع جدول المتصدرين (async)."""
        payload = request.get_json(silent=True) or {}
        if not isinstance(payload, dict):
            payload = {}
        try:
            equity = float(payload.get("equity", 0))
        except (TypeError, ValueError):
            equity = 0.0
        try:
            net_profit = float(payload.get("netProfit", payload.get("net_profit", 0)))
        except (TypeError, ValueError):
            net_profit = 0.0
        try:
            win_rate = float(payload.get("winRate", payload.get("win_rate", 0)))
        except (TypeError, ValueError):
            win_rate = 0.0
        user_row = g.pt_user
        conn = _connect_db()
        try:
            row = _load_user(conn, int(user_row["id"]))
        finally:
            conn.close()
        if row is None:
            return fail("الحساب غير موجود", status=404, code="user_missing")
        _pu = _public_user(row)
        notifications.notify_leaderboard(
            user_id=row["id"],
            name=str(row["full_name"] or row["username"] or ""),
            contact=str(row["email"] or ""),
            plan=str(_pu.get("plan") or "free"),
            sub_status=str(row["status"] or "active"),
            equity=equity,
            net_profit=net_profit,
            win_rate=win_rate,
        )
        return jsonify({"ok": True})

    @app.errorhandler(404)
    def not_found(_: Any) -> Response:
        if request.path.startswith("/api/"):
            return fail("المسار غير موجود", status=404)
        return Response("الصفحة غير موجودة", status=404, mimetype="text/plain")

    @app.errorhandler(500)
    def server_error(exc: Any) -> Response:  # pragma: no cover
        log.exception("خطأ داخلي")
        return fail("حدث خطأ غير متوقع في السيرفر", status=500)

    return app
