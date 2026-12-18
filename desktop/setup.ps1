# One-time setup of Travel Price Watch on the office laptop.
# Needs: Python 3.12+, Node.js 20+, Google Chrome. Run from any folder:
#   powershell -ExecutionPolicy Bypass -File desktop\setup.ps1

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

if (-not (Test-Path ".venv\Scripts\python.exe")) {
    Write-Host "Creating Python environment..."
    python -m venv .venv
}
Write-Host "Installing Python packages..."
& ".venv\Scripts\python.exe" -m pip install --upgrade pip
& ".venv\Scripts\python.exe" -m pip install -r requirements.txt uvicorn

Write-Host "Building the dashboard..."
npm install
npm run build

if (-not (Test-Path ".env")) {
    # New install only: generate a private key that encrypts the stored IndiGo logins.
    # (Never change the key in an existing .env - saved logins could no longer be read.)
    $key = & ".venv\Scripts\python.exe" -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"
    (Get-Content ".env.example") -replace '^APP_ENCRYPTION_KEY=.*$', "APP_ENCRYPTION_KEY=$key" |
        Set-Content ".env" -Encoding ascii
    Write-Host "Created .env with a new encryption key. Review alert settings before first use."
}

& (Join-Path $PSScriptRoot "install-shortcuts.ps1")
