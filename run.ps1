# تشغيل موقع نبض السوق (PowerShell)
# مثال: .\run.ps1 -Port 8080 -Interval 10
param(
    [int]$Port = 5000,
    [double]$Interval = 20,
    [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

if (-not (Get-Command python -ErrorAction SilentlyContinue)) {
    Write-Host '[X] Python مش موجود في PATH.' -ForegroundColor Red
    exit 1
}

if (-not (Test-Path (Join-Path $PSScriptRoot '.deps\flask'))) {
    python -c "import flask, requests" 2>$null
    if ($LASTEXITCODE -ne 0) {
        Write-Host '[*] بنثبّت المكتبات المطلوبة...' -ForegroundColor Yellow
        python -m pip install -r requirements.txt
        if ($LASTEXITCODE -ne 0) { Write-Host '[X] فشل التثبيت.' -ForegroundColor Red; exit 1 }
    }
}

$arguments = @('app.py', '--port', "$Port", '--interval', "$Interval")
if (-not $NoBrowser) { $arguments += '--open' }

Write-Host ''
Write-Host "[*] الموقع شغّال على http://127.0.0.1:$Port" -ForegroundColor Green
Write-Host ''
python @arguments
