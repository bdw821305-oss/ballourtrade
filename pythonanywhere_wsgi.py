"""ملف WSGI جاهز لـ PythonAnywhere.

انسخ محتوى هذا الملف كله إلى تبويب **Web → WSGI configuration file**
على PythonAnywhere (المسار عادةً `/var/www/USERNAME_pythonanywhere_com_wsgi.py`)،
وعدّل PROJECT_DIR لمسار المشروع عندك، مثال: `/home/USERNAME/ballourtrade`.

مش لازم تنسخه لو عيّنت `BALLOUR_PROJECT_DIR` في متغيرات البيئة — السكربت بيقراه تلقائياً.
"""
import os
import sys

PROJECT_DIR = os.environ.get("BALLOUR_PROJECT_DIR", "/home/USERNAME/ballourtrade")

if os.path.isdir(PROJECT_DIR) and PROJECT_DIR not in sys.path:
    sys.path.insert(0, PROJECT_DIR)

try:
    os.chdir(PROJECT_DIR)
except OSError:
    pass

from wsgi import application  # noqa: E402,F401  (wsgi.py في جذر المشروع)
