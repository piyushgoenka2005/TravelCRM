# Creates the Windows shortcuts for Travel Price Watch (current user only):
#   - Start-up folder: starts the app quietly when you sign in to Windows (no browser).
#   - Desktop: "Travel Price Watch" opens the dashboard (starts the app if needed).
# Remove them again with desktop\uninstall-shortcuts.ps1.

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$pythonw = Join-Path $root ".venv\Scripts\pythonw.exe"
$launcher = Join-Path $root "desktop\travelwatch_desktop.py"

if (-not (Test-Path $pythonw)) { throw "Missing $pythonw. Run desktop\setup.ps1 first." }
if (-not (Test-Path (Join-Path $root "dist\index.html"))) { throw "Dashboard not built. Run 'npm run build' first." }

$shell = New-Object -ComObject WScript.Shell

function New-AppShortcut([string]$path, [string]$arguments) {
    $lnk = $shell.CreateShortcut($path)
    $lnk.TargetPath = $pythonw
    $lnk.Arguments = $arguments
    $lnk.WorkingDirectory = $root
    $lnk.Description = "Travel Price Watch"
    $lnk.Save()
    Write-Host "Created $path"
}

$startup = [Environment]::GetFolderPath("Startup")
$desktop = [Environment]::GetFolderPath("Desktop")
New-AppShortcut (Join-Path $startup "Travel Price Watch.lnk") "`"$launcher`" --no-browser"
New-AppShortcut (Join-Path $desktop "Travel Price Watch.lnk") "`"$launcher`""

Write-Host "Done. Double-click 'Travel Price Watch' on the desktop to open it now."
