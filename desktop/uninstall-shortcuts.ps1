# Removes the Travel Price Watch start-up and desktop shortcuts. Data and code are kept.
$names = @(
    (Join-Path ([Environment]::GetFolderPath("Startup")) "Travel Price Watch.lnk"),
    (Join-Path ([Environment]::GetFolderPath("Desktop")) "Travel Price Watch.lnk")
)
foreach ($path in $names) {
    if (Test-Path $path) { Remove-Item $path; Write-Host "Removed $path" }
}
