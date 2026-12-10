"""نقطة تشغيل الموقع — python app.py

مثال:
    python app.py                 # http://127.0.0.1:5000
    python app.py --port 8080 --open
    python app.py --interval 10   # تحديث كل 10 ثوانٍ
"""
from __future__ import annotations

import argparse
import logging
import os
import socket
import sys
import warnings
from logging.handlers import RotatingFileHandler
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent
DEPS_DIR = PROJECT_ROOT / ".deps"
if DEPS_DIR.is_dir() and str(DEPS_DIR) not in sys.path:
    sys.path.insert(0, str(DEPS_DIR))

# yfinance/pandas يطبعون تحذيرات كثيرة لا تهم المستخدم
warnings.filterwarnings("ignore")

# تحميل .env (override=True) قبل أي قراءة لمتغيرات البيئة — GOOGLE_CLIENT_ID وغيره
from tracker.config import load_project_env  # noqa: E402

load_project_env()

from tracker.config import DEFAULT_INTERVAL, LOGS_DIR, ensure_dirs  # noqa: E402
from tracker.engine import MarketEngine  # noqa: E402
from tracker.web import create_app  # noqa: E402
from tracker.agent import register_agent  # noqa: E402

log = logging.getLogger("market")


def enable_utf8() -> None:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
        except (AttributeError, ValueError):
            pass


def setup_logging() -> None:
    ensure_dirs()
    formatter = logging.Formatter("%(asctime)s %(levelname)-7s %(name)s: %(message)s", "%H:%M:%S")
    root = logging.getLogger()
    root.setLevel(logging.INFO)
    root.handlers.clear()

    console = logging.StreamHandler(sys.stdout)
    console.setFormatter(formatter)
    root.addHandler(console)

    try:
        LOGS_DIR.mkdir(parents=True, exist_ok=True)
        file_handler = RotatingFileHandler(
            LOGS_DIR / "market.log", maxBytes=1_500_000, backupCount=3, encoding="utf-8"
        )
        file_handler.setFormatter(formatter)
        root.addHandler(file_handler)
    except OSError:
        pass

    logging.getLogger("werkzeug").setLevel(logging.WARNING)
    logging.getLogger("yfinance").setLevel(logging.CRITICAL)
    logging.getLogger("peewee").setLevel(logging.CRITICAL)


def local_ip() -> str:
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.settimeout(0.35)
        sock.connect(("8.8.8.8", 80))
        ip = sock.getsockname()[0]
        sock.close()
        return ip
    except OSError:
        return "127.0.0.1"


def port_is_free(host: str, port: int) -> bool:
    """التأكد أن المنفذ متاح (Windows يسمح أحياناً بسيرفرين على نفس المنفذ)."""
    probe_host = host if host not in {"0.0.0.0", "::"} else "127.0.0.1"
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        try:
            sock.bind((probe_host, port))
        except OSError:
            return False
    return True


def banner(host: str, port: int, interval: float, crypto_interval: float, assets: int) -> None:
    line = "─" * 58
    print(f"\n{line}")
    print("  ◉  BallourTrade — متابعة الأسعار لحظة بلحظة")
    print(line)
    print(f"  الموقع        : http://127.0.0.1:{port}/")
    if host in {"0.0.0.0", "::"}:
        print(f"  من الشبكة     : http://{local_ip()}:{port}/")
    print(f"  واجهة JSON    : http://127.0.0.1:{port}/api/prices")
    print(f"  البث اللحظي   : http://127.0.0.1:{port}/api/stream")
    print(f"  فحص الصحة     : http://127.0.0.1:{port}/api/health")
    print(line)
    print(f"  الأصول         : {assets} أصل متتبع")
    print(f"  الأسهم         : كل {interval:.0f} ثانية (Yahoo · يتغيّر من الواجهة)")
    print(f"  العملات        : لحظي من Binance كل {crypto_interval:.0f} ثانية")
    print("  للإيقاف        : Ctrl + C")
    print(f"{line}\n")


def env_port(default: int = 5000) -> int:
    """منصات الاستضافة بتحدّد PORT في البيئة — بنقراه تلقائياً."""
    try:
        port = int(str(os.environ.get("PORT", "")).strip())
    except (TypeError, ValueError):
        return default
    return port if 1 <= port <= 65535 else default


def env_host() -> str:
    """لو PORT متعرّف من الاستضافة نستمع على 0.0.0.0 — محلياً 127.0.0.1 (PORT=0 مش يعتبر نشر)."""
    explicit = str(os.environ.get("HOST", "")).strip()
    if explicit:
        return explicit
    try:
        port_env = int(str(os.environ.get("PORT", "")).strip())
    except (TypeError, ValueError):
        port_env = 0
    return "0.0.0.0" if 1 <= port_env <= 65535 else "127.0.0.1"


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="BallourTrade — موقع Flask لمتابعة الأسهم والعملات الرقمية")
    parser.add_argument("--host", default=env_host(), help="عنوان الاستماع (0.0.0.0 للوصول من الشبكة)")
    parser.add_argument("--port", type=int, default=env_port(), help="المنفذ (افتراضي 5000 أو PORT)")
    parser.add_argument("--interval", type=float, default=DEFAULT_INTERVAL, help="فاصل التحديث بالثواني")
    parser.add_argument("--open", action="store_true", help="فتح المتصفح تلقائياً بعد التشغيل")
    parser.add_argument("--debug", action="store_true", help="وضع التطوير (إعادة تحميل تلقائي)")
    return parser


def main(argv: list[str] | None = None) -> int:
    enable_utf8()
    args = build_parser().parse_args(argv)
    setup_logging()
    ensure_dirs()

    google_id = os.environ.get("GOOGLE_CLIENT_ID", "").strip()
    log.info(
        "Google Sign-In: %s",
        f"مفعّل (client_id ينتهي بـ …{google_id[-24:]})" if google_id
        else "غير مفعّل — حط GOOGLE_CLIENT_ID في .env بجوار app.py وأعد التشغيل",
    )

    engine = MarketEngine(interval=args.interval)
    engine.start()
    app = create_app(engine)
    register_agent(app, engine)  # المساعد بيقرأ الأسعار اللحظية من نفس المحرك

    if not port_is_free(args.host, args.port):
        print(f"\n❌ المنفذ {args.port} مستخدم بالفعل (يمكن يكون الموقع شغّال بالفعل).")
        print(f"   افتح http://127.0.0.1:{args.port}/ أو جرّب منفذ تاني: python app.py --port {args.port + 1}\n")
        engine.stop()
        return 1

    banner(args.host, args.port, engine.interval, engine.crypto_interval, engine.size)

    if args.open:
        import threading
        import webbrowser

        threading.Timer(1.2, lambda: webbrowser.open(f"http://127.0.0.1:{args.port}/")).start()

    debug = bool(args.debug)
    try:
        app.run(
            host=args.host,
            port=args.port,
            debug=debug,
            threaded=True,
            use_reloader=debug,
            load_dotenv=False,
        )
    except OSError as exc:
        print(f"\n❌ مش قادر أشغّل السيرفر على المنفذ {args.port}: {exc}")
        print(f"   جرّب منفذ تاني: python app.py --port {args.port + 1}\n")
        return 1
    except KeyboardInterrupt:
        pass
    finally:
        engine.stop()
        print("\nتم إيقاف الموقع. إلى اللقاء 👋\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
