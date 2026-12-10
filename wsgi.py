"""نقطة تشغيل الإنتاج (WSGI) — PythonAnywhere أو أي خادم WSGI.

PythonAnywhere بيستورد `application` من هنا عن طريق ملف الـ WSGI
(شوف القالب `pythonanywhere_wsgi.py`). محلياً ممكن تشغّله بـ Gunicorn:

    gunicorn wsgi:application --bind 127.0.0.1:8000 --workers 1 --threads 4 --timeout 120

عامل واحد (workers=1) مهم لأن MarketEngine وSQLite والـ WebSocket بيعتمدوا على
عمليات داخل نفس العملية. الخيوط (threads) تكفي لطلبات الويب.
"""
from __future__ import annotations

from app import enable_utf8, setup_logging

enable_utf8()
setup_logging()

from tracker.config import ensure_dirs  # noqa: E402
from tracker.engine import MarketEngine  # noqa: E402
from tracker.web import create_app  # noqa: E402
from tracker.agent import register_agent  # noqa: E402

ensure_dirs()

_engine = MarketEngine()
_engine.start()

application = create_app(_engine)
register_agent(application, _engine)
