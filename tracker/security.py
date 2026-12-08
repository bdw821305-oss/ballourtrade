"""أدوات أمان خالصة: تشفير كلمات المرور، التوكنات، أكواد OTP، وتطبيع أرقام الهاتف.

كل الدوال هنا من غير اتصال بقاعدة البيانات — التخزين بيتولّى أمره في web.py.
"""
from __future__ import annotations

import hashlib
import hmac
import re
import secrets
from typing import Any

from werkzeug.security import check_password_hash, generate_password_hash

try:  # phonenumbers اختيارية وقت التطوير — لو مش متثبتة بنرجع None
    import phonenumbers  # type: ignore
    from phonenumbers import NumberParseException  # type: ignore
except ImportError:  # pragma: no cover
    phonenumbers = None  # type: ignore
    NumberParseException = Exception  # type: ignore


# ------------------------------------------------------------------ كلمات المرور
_WERKZEUG_PREFIXES = ("pbkdf2:", "scrypt:", "argon2")


def hash_password(password: str) -> str:
    """هاش حديث من werkzeug (pbkdf2:sha256) — ده اللي بيتخزن في password_hash."""
    return generate_password_hash(password, method="pbkdf2:sha256:600000")


def is_werkzeug_hash(stored: str) -> bool:
    return str(stored or "").startswith(_WERKZEUG_PREFIXES)


def verify_password(password: str, stored_hash: str, stored_salt: str = "") -> bool:
    """يتحقق من الهاش الحديث أو الصيغة القديمة (pbkdf2_hmac اليدوية)."""
    stored_hash = str(stored_hash or "")
    if not stored_hash:
        return False
    if is_werkzeug_hash(stored_hash):
        try:
            return check_password_hash(stored_hash, password)
        except (ValueError, TypeError):
            return False
    # الصيغة القديمة: hex(pbkdf2_hmac("sha256", password, salt, 240000))
    try:
        salt_bytes = bytes.fromhex(str(stored_salt or ""))
    except ValueError:
        return False
    if not salt_bytes:
        return False
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt_bytes, 240_000)
    return hmac.compare_digest(digest.hex(), stored_hash)


# ------------------------------------------------------------------ التوكنات والجلسات
def new_session_token() -> str:
    return secrets.token_urlsafe(32)


def hash_token(token: str) -> str:
    return hashlib.sha256(str(token).encode("utf-8")).hexdigest()


# ------------------------------------------------------------------ أكواد OTP
def new_otp_code() -> str:
    """كود من 6 أرقام (مش بنستخدم randint عشان نضمن توزيع كويس)."""
    return f"{secrets.randbelow(1_000_000):06d}"


def hash_otp(code: str, nonce: str, secret: bytes) -> str:
    """HMAC على الكود + nonce — الكود نفسه مايتخزنش أبداً."""
    return hmac.new(secret, f"otp|{nonce}|{code}".encode("utf-8"), hashlib.sha256).hexdigest()


def otp_matches(code: str, nonce: str, secret: bytes, expected: str) -> bool:
    return hmac.compare_digest(hash_otp(code, nonce, secret), str(expected or ""))


# ------------------------------------------------------------------ الهاتف الدولي
_E164_RE = re.compile(r"^\+[1-9]\d{6,14}$")


def parse_phone(raw: str, region: str = "") -> dict[str, Any] | None:
    """تحويل رقم دولي لصيغة E.164 والتحقق منه.

    بيرجع {"e164", "country", "national"} أو None لو الرقم غير صالح.
    """
    value = str(raw or "").strip()
    if not value:
        return None
    region = str(region or "").strip().upper()[:2]
    if phonenumbers is not None:
        try:
            number = phonenumbers.parse(value, region or None)
        except NumberParseException:
            return None
        if not phonenumbers.is_valid_number(number):
            return None
        e164 = phonenumbers.format_number(number, phonenumbers.PhoneNumberFormat.E164)
        if not _E164_RE.match(e164):
            return None
        return {
            "e164": e164,
            "country": phonenumbers.region_code_for_number(number) or region,
            "national": phonenumbers.format_number(number, phonenumbers.PhoneNumberFormat.NATIONAL),
        }
    # fallback بسيط لو المكتبة مش متثبتة: نقبل + و7-15 رقم فقط
    compact = re.sub(r"[\s\-().]", "", value)
    if _E164_RE.match(compact):
        return {"e164": compact, "country": region, "national": compact}
    return None


def mask_email(email: str) -> str:
    email = str(email or "")
    if "@" not in email:
        return email
    name, domain = email.split("@", 1)
    if len(name) <= 2:
        return f"{name[0]}***@{domain}" if name else f"***@{domain}"
    return f"{name[0]}{'*' * min(4, len(name) - 2)}{name[-1]}@{domain}"


def mask_phone(phone: str) -> str:
    phone = str(phone or "")
    if len(phone) < 6:
        return phone
    return f"{phone[:4]}{'*' * max(0, len(phone) - 7)}{phone[-3:]}"
