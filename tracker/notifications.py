"""إرسال أكواد التحقق عبر SMTP وإشعارات Google Sheets.

كل الإعدادات من متغيرات البيئة (.env) — مفيش أي سر مكتوب في الكود.
"""
from __future__ import annotations

import json
import logging
import os
import smtplib
import sqlite3
import ssl
import threading
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from email.message import EmailMessage
from typing import Any

from .config import USERS_DB

log = logging.getLogger(__name__)

PURPOSE_LABELS = {
    "verify_email": "تأكيد البريد الإلكتروني",
    "login": "تسجيل الدخول",
    "change_email": "تغيير البريد الإلكتروني",
    "change_phone": "تأكيد رقم الهاتف",
    "phone_fallback": "تأكيد رقم الهاتف",
    "onboarding": "استكمال بيانات الحساب",
}

# ------------------------------------------------------------------ هوية المنصة
BRAND_NAME = "BallourTrade"
BRAND_TAGLINE = "منصة تداول ذكية · أسواق مباشرة"
BRAND_NOTE = "لأغراض تعليمية وتدريبية — التداول هنا محاكاة على حساب تجريبي."


def public_base_url() -> str:
    """رابط الموقع العام — بيستخدم في لوجو وروابط الإيميل."""
    base = (
        _env("PUBLIC_BASE_URL")
        or _env("APP_BASE_URL")
        or _env("SITE_URL")
        or "http://127.0.0.1:5555"
    )
    return base.rstrip("/")


def brand_logo_url() -> str:
    return f"{public_base_url()}/static/img/ballour-lockup.png"


def _env(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


def _env_int(name: str, default: int) -> int:
    try:
        return int(_env(name, str(default)))
    except ValueError:
        return default


def _env_bool(name: str, default: bool = False) -> bool:
    value = _env(name, "").lower()
    if not value:
        return default
    return value in ("1", "true", "yes", "on")


# ------------------------------------------------------------------ الإعدادات
def smtp_host() -> str:
    return _env("SMTP_HOST")


def smtp_configured() -> bool:
    return bool(smtp_host() and (_env("SMTP_FROM") or _env("SMTP_USER")))


class NotConfigured(RuntimeError):
    """القناة المطلوبة مش متظبطة في .env."""


# ------------------------------------------------------------------ رسائل OTP
nl = chr(10)

HTML_PARTS = [
    '<div dir="rtl" style="font-family:Cairo,Arial,Tahoma,sans-serif;background:#0B0E11;padding:24px;color:#EAECEF">',
    '  <div style="max-width:480px;margin:0 auto;background:#12161C;border:1px solid #262B36;border-radius:16px;overflow:hidden">',
    '    <div style="background:#0B0E11;padding:20px 24px 16px;text-align:center;border-bottom:2px solid #F0B90B">',
    '      <img src="{logo}" alt="{brand}" height="44" style="height:44px;width:auto;display:inline-block;border:0;outline:none;text-decoration:none">',
    '      <div style="margin-top:10px;color:#F0B90B;font-size:12px;letter-spacing:1px">{tagline}</div>',
    '    </div>',
    '    <div style="padding:24px">',
    '      <p style="margin:0 0 6px;color:#8B93A1;font-size:13px">{label}</p>',
    '      <p style="margin:0 0 14px;font-size:15px;color:#EAECEF">كود التحقق بتاعك:</p>',
    '      <div style="font-family:\'JetBrains Mono\',Consolas,monospace;font-size:34px;font-weight:800;letter-spacing:8px;color:#F0B90B;background:#0B0E11;border:1px solid #262B36;border-radius:12px;padding:14px;text-align:center">{code}</div>',
    '      <p style="margin:16px 0 0;font-size:12px;color:#8B93A1">الكود صالح لمدة {ttl} دقائق وبيستخدم مرة واحدة.</p>',
    '      <p style="margin:8px 0 0;font-size:12px;color:#8B93A1">لو مش انت اللي طلبت الكود، تجاهل الرسالة دي.</p>',
    '    </div>',
    '    <div style="padding:16px 24px;background:#0B0E11;border-top:1px solid #262B36;text-align:center">',
    '      <div style="color:#F0B90B;font-weight:800;font-size:15px">{brand}</div>',
    '      <div style="margin-top:4px;color:#8B93A1;font-size:11px">{tagline}</div>',
    '      <div style="margin-top:8px;color:#5C6675;font-size:11px">{note}</div>',
    '      <a href="{base}" style="display:inline-block;margin-top:10px;color:#F0B90B;font-size:12px;text-decoration:none">{base}</a>',
    '    </div>',
    '  </div>',
    '</div>',
]

def otp_message(code: str, purpose: str, ttl_minutes: int) -> tuple[str, str, str]:
    """يرجع (subject, text, html) — عربي بهوية BallourTrade الداكنة والذهبية."""
    label = PURPOSE_LABELS.get(purpose, "التحقق من الحساب")
    base = public_base_url()
    logo = brand_logo_url()
    subject = f"{BRAND_NAME} — كود {label}: {code}"
    text = nl.join([
        f"أهلاً بيك في {BRAND_NAME}",
        "",
        f"كود {label} بتاعك هو: {code}",
        f"الكود صالح لمدة {ttl_minutes} دقائق، وبيستخدم مرة واحدة.",
        "",
        "لو مش انت اللي طلبت الكود، تجاهل الرسالة دي وحدّث كلمة المرور لو حسابك مفتوح.",
        "",
        f"— فريق {BRAND_NAME}",
        base,
    ])
    html = nl.join(HTML_PARTS).format(
        logo=logo,
        brand=BRAND_NAME,
        tagline=BRAND_TAGLINE,
        note=BRAND_NOTE,
        label=label,
        code=code,
        ttl=ttl_minutes,
        base=base,
    )
    return subject, text, html


# ------------------------------------------------------------------ SMTP
def send_email(to_email: str, subject: str, text: str, html: str = "") -> None:
    host = smtp_host()
    if not host:
        raise NotConfigured("smtp_not_configured")
    port = _env_int("SMTP_PORT", 587)
    user = _env("SMTP_USER")
    password = _env("SMTP_PASS")
    sender = _env("SMTP_FROM") or user
    timeout = _env_int("SMTP_TIMEOUT", 15)
    use_ssl = _env_bool("SMTP_SSL", port == 465)
    use_tls = _env_bool("SMTP_TLS", not use_ssl)

    message = EmailMessage()
    message["Subject"] = subject
    message["From"] = sender
    message["To"] = to_email
    message.set_content(text)
    if html:
        message.add_alternative(html, subtype="html")

    try:
        if use_ssl:
            context = ssl.create_default_context()
            with smtplib.SMTP_SSL(host, port, timeout=timeout, context=context) as server:
                if user:
                    server.login(user, password)
                server.send_message(message)
        else:
            with smtplib.SMTP(host, port, timeout=timeout) as server:
                server.ehlo()
                if use_tls:
                    server.starttls(context=ssl.create_default_context())
                    server.ehlo()
                if user:
                    server.login(user, password)
                server.send_message(message)
    except (smtplib.SMTPException, OSError) as exc:
        log.warning("فشل إرسال بريد OTP إلى %s: %s", to_email, exc)
        raise RuntimeError(f"smtp_send_failed: {exc}") from exc


# ------------------------------------------------------------------ إرسال OTP
def deliver_otp(
    *,
    code: str,
    purpose: str,
    ttl_minutes: int,
    email: str,
    full_name: str = "",
) -> None:
    """يبعت كود التحقق عبر الإيميل (Brevo/SMTP)."""
    subject, text, html = otp_message(code, purpose, ttl_minutes)
    if full_name:
        text = f"أهلاً {full_name}،\n\n{text}"
    if not smtp_configured():
        raise NotConfigured("smtp_not_configured")
    send_email(email, subject, text, html)


# ------------------------------------------------------------------ Google Sheets Webhook
def sheets_webhook_url() -> str:
    return _env("GOOGLE_SHEET_WEBHOOK_URL") or _env("GOOGLE_SHEETS_WEBHOOK_URL")


def notify_sheet(
    event: str,
    email: str,
    details: str = "",
    plan: str = "",
    name: str = "",
    phone: str = "",
    trader_id: str = "",
    user_id: Any = "",
) -> None:
    """يرسل حدث للمنصة إلى Google Sheets في Thread منفصل — مايعطّلش المستخدم أبداً.

    أي فشل أو تأخير في الشيت بيتمنى في اللوج فقط ومش بيرجع أي استثناء للنداء.
    ممنوع أي كلمة مرور هنا — الاسم والهاتف فقط للتواصل.
    """
    url = sheets_webhook_url()
    if not url:
        return
    payload = {
        "type": "event",
        "event": str(event)[:60],
        "userId": str(user_id or ""),
        "traderId": str(trader_id or "")[:20],
        "email": str(email or "")[:254],
        "name": str(name or "")[:120],
        "phone": str(phone or "")[:40],
        "details": str(details or "")[:500],
        "plan": str(plan or "")[:80],
        "ts": datetime.now().astimezone().isoformat(timespec="seconds"),
    }

    def _worker() -> None:
        try:
            data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            req = urllib.request.Request(
                url,
                data=data,
                method="POST",
                headers={"Content-Type": "application/json"},
            )
            with urllib.request.urlopen(req, timeout=_env_int("SHEETS_TIMEOUT", 6)) as resp:
                resp.read(2048)  # نستهلك جزء صغير من الرد عشان نحرر الاتصال
        except (urllib.error.URLError, OSError, ValueError):
            log.warning("فشل إرسال حدث Google Sheets: %s <%s>", payload["event"], payload["email"])
        except Exception:  # pragma: no cover - أي خطأ غير متوقع ميتسربش للطلب الأساسي
            log.exception("خطأ غير متوقع في إرسال حدث Google Sheets")

    threading.Thread(target=_worker, name="sheets-webhook", daemon=True).start()


# ------------------------------------------------------------------ M (Google Apps Script) — المتصدرون / المستخدمين / المدفوعات
def _trader_id(user_id: Any) -> str:
    """المعرّف الفعلي من قاعدة البيانات (BT-xxxx)، وليس رقم الصف الداخلي."""
    try:
        number = int(user_id)
    except (TypeError, ValueError):
        return "BT-0000"
    try:
        conn = sqlite3.connect(USERS_DB, timeout=3)
        try:
            row = conn.execute(
                "SELECT trader_id FROM users WHERE id = ?", (number,)
            ).fetchone()
        finally:
            conn.close()
        if row and row[0]:
            return str(row[0])
    except (sqlite3.Error, OSError):
        pass
    return f"BT-{max(0, number):04d}"


def _safe_float(value: Any, default: float = 0.0) -> float:
    try:
        v = float(value)
    except (TypeError, ValueError):
        return default
    return v if v == v else default  # NaN -> default


SHEETS_ALLOWED_HOSTS = ("script.google.com", "script.googleusercontent.com")


def sheets_url_allowed(url: str) -> bool:
    """السماع برابط Webhook آمن فقط: https + نطاق Google Apps Script مسموح."""
    try:
        parsed = urllib.parse.urlsplit(str(url or "").strip())
    except ValueError:
        return False
    if parsed.scheme != "https" or not parsed.hostname:
        return False
    host = parsed.hostname.lower()
    extra = {h.strip().lower() for h in _env("SHEETS_ALLOWED_HOSTS").split(",") if h.strip()}
    return host in SHEETS_ALLOWED_HOSTS or host in extra


def fetch_sheet_rows(limit: int = 50) -> tuple[bool, list[str], list[dict[str, str]], str]:
    """قراءة بيانات Google Sheet من جهة السيرفر مع تحقق كامل من الرابط والبيانات.

    بيرجع (ok, headers, rows, error_code) — بدون أي تسريب لرابط الـ Webhook للواجهة.
    """
    url = sheets_webhook_url()
    if not url:
        return False, [], [], "sheet_not_configured"
    if not sheets_url_allowed(url):
        log.warning("رابط Google Sheet مرفوض: لازم https ونطاق Apps Script مسموح")
        return False, [], [], "sheet_url_blocked"
    timeout = min(max(_env_int("SHEETS_TIMEOUT", 8), 3), 15)
    try:
        req = urllib.request.Request(
            url, method="GET", headers={"Accept": "application/json", "User-Agent": "BallourTrade/1.0"}
        )
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read(2_000_000)
    except (urllib.error.URLError, OSError) as exc:
        log.warning("تعذّر قراءة Google Sheet: %s", type(exc).__name__)
        return False, [], [], "sheet_unavailable"
    try:
        payload = json.loads(raw.decode("utf-8", "replace"))
    except (ValueError, UnicodeDecodeError):
        return False, [], [], "sheet_bad_json"

    rows: Any = payload
    if isinstance(payload, dict):
        for key in ("rows", "data", "values"):
            if isinstance(payload.get(key), list):
                rows = payload[key]
                break
    if not isinstance(rows, list):
        return False, [], [], "sheet_bad_shape"

    cap = max(1, min(int(limit or 50), 200))
    headers: list[str] = []
    clean: list[dict[str, str]] = []
    for item in rows[:cap]:
        if not isinstance(item, dict):
            continue
        row: dict[str, str] = {}
        for key, value in list(item.items())[:12]:
            name = str(key or "").strip()[:40]
            if not name:
                continue
            if isinstance(value, bool):
                value = "نعم" if value else "لا"
            elif isinstance(value, (dict, list)):
                value = json.dumps(value, ensure_ascii=False)[:120]
            elif value is None:
                value = ""
            else:
                value = str(value)[:200]
            row[name] = value
            if name not in headers:
                headers.append(name)
        if row:
            clean.append(row)
    return True, headers, clean[:cap], ""


def _async_post(payload: dict[str, Any], label: str) -> None:
    """إرسال JSON POST في خيط منفصل — لا يعطّل الطلب الأساسي أبداً."""
    url = sheets_webhook_url()
    if not url:
        return
    if not sheets_url_allowed(url):
        log.warning("تم تجاهل إرسال %s: رابط Webhook غير مسموح", label)
        return

    def _worker() -> None:
        try:
            data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            req = urllib.request.Request(
                url,
                data=data,
                method="POST",
                headers={"Content-Type": "application/json"},
            )
            with urllib.request.urlopen(req, timeout=_env_int("SHEETS_TIMEOUT", 6)) as resp:
                resp.read(2048)
        except (urllib.error.URLError, OSError, ValueError):
            log.warning("فشل إرسال %s إلى Google Sheets webhook", label)
        except Exception:  # pragma: no cover
            log.exception("خطأ غير متوقع في إرسال %s", label)

    threading.Thread(target=_worker, name="sheets-webhook", daemon=True).start()


def notify_leaderboard(
    *,
    user_id: Any,
    name: str = "",
    contact: str = "",
    plan: str = "free",
    sub_status: str = "",
    equity: Any = 0,
    net_profit: Any = 0,
    win_rate: Any = 0,
) -> None:
    """تحديث ترتيب المستخدم في جدول المتصدرين (async, non-blocking)."""
    payload = {
        "userId": str(user_id),
        "traderId": _trader_id(user_id),
        "name": str(name or "")[:120],
        "contact": str(contact or "")[:254],
        "plan": str(plan or "free")[:80],
        "subStatus": str(sub_status or "")[:40],
        "equity": _safe_float(equity),
        "netProfit": _safe_float(net_profit),
        "winRate": _safe_float(win_rate),
    }
    _async_post(payload, "leaderboard")


def notify_payment(
    *,
    tx_id: Any,
    user_id: Any,
    name: str = "",
    plan: str = "",
    amount: Any = 0,
    method: str = "",
    status: str = "",
) -> None:
    """تسجيل عملية دفع/اشتراك في سجل المدفوعات (async, non-blocking)."""
    payload = {
        "type": "payment",
        "txId": str(tx_id),
        "userId": str(user_id),
        "traderId": _trader_id(user_id),
        "name": str(name or "")[:120],
        "plan": str(plan or "")[:80],
        "amount": _safe_float(amount),
        "method": str(method or "")[:40],
        "status": str(status or "")[:40],
    }
    _async_post(payload, "payment")


def snapshot_payload(
    users: list[dict[str, Any]],
    subscriptions: list[dict[str, Any]],
) -> dict[str, Any]:
    """حزمة كاملة للمستخدمين والاشتراكات/المدفوعات — تُكتب في الشيت كنسخة احتياطية."""
    return {
        "type": "backup",
        "app": BRAND_NAME,
        "generatedAt": datetime.now().astimezone().isoformat(timespec="seconds"),
        "counts": {
            "users": len(users),
            "subscriptions": len(subscriptions),
            "payments": len(subscriptions),
        },
        "users": users,
        "subscriptions": subscriptions,
        # alias متوافق مع سكربتات قديمة بتقرأ payments
        "payments": subscriptions,
    }


def push_snapshot(
    users: list[dict[str, Any]],
    subscriptions: list[dict[str, Any]],
    timeout: int = 8,
) -> tuple[bool, str]:
    """إرسال النسخة الاحتياطية بشكل متزامن — بيرجع (ok, error_code) للإدارة."""
    url = sheets_webhook_url()
    if not url:
        return False, "sheet_not_configured"
    if not sheets_url_allowed(url):
        return False, "sheet_url_blocked"
    payload = snapshot_payload(users, subscriptions)
    try:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=data,
            method="POST",
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=max(3, min(int(timeout or 8), 30))) as resp:
            resp.read(2048)
        return True, ""
    except (urllib.error.URLError, OSError, ValueError):
        log.warning("فشل إرسال النسخة الاحتياطية إلى Google Sheets")
        return False, "sheet_unavailable"
    except Exception:  # pragma: no cover
        log.exception("خطأ غير متوقع في النسخة الاحتياطية")
        return False, "sheet_error"


def sync_snapshot(
    users: list[dict[str, Any]],
    subscriptions: list[dict[str, Any]],
) -> None:
    """نسخة احتياطية غير معطّلة للطلب — للاستخدام في الخلفية."""
    _async_post(snapshot_payload(users, subscriptions), "backup")
