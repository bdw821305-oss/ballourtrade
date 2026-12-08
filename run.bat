@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

where python >nul 2>nul
if errorlevel 1 (
  echo [X] Python مش موجود في PATH. ثبّته من python.org وبعدها جرّب تاني.
  pause
  exit /b 1
)

if exist ".deps\flask" (
  echo [*] بنستخدم المكتبات المحلية الموجودة في .deps
) else (
  python -c "import flask, requests" >nul 2>nul
  if errorlevel 1 (
    echo [*] أول تشغيل: بنثبّت المكتبات المطلوبة...
    python -m pip install -r requirements.txt
    if errorlevel 1 (
      echo [X] فشل تثبيت المكتبات. جرّب: python -m pip install -r requirements.txt
      pause
      exit /b 1
    )
  )
)

echo.
echo [*] بنشغّل موقع نبض السوق على http://127.0.0.1:5000 ...
echo.
python app.py --port 5000 --open %*

if errorlevel 1 (
  echo.
  echo [X] حصل خطأ أثناء التشغيل. شوف الرسالة اللي فوق.
  pause
)
endlocal
