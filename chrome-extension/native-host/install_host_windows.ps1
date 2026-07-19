param(
    [string]$ExtensionId = ""
)

$ErrorActionPreference = "Stop"

$HostName = "com.eye_gaze_ux_analyzer.host"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ManifestTemplate = Join-Path $ScriptDir "native_manifest_windows.json"
$ManifestLocal = Join-Path $ScriptDir "native_manifest_windows.local.json"
$Launcher = Join-Path $ScriptDir "start_host_windows.cmd"

if (-not (Test-Path $ManifestTemplate)) {
    throw "Missing native manifest template: $ManifestTemplate"
}

if (-not (Test-Path $Launcher)) {
    throw "Missing native host launcher: $Launcher"
}

$manifest = Get-Content $ManifestTemplate -Raw | ConvertFrom-Json
$manifest.path = (Resolve-Path $Launcher).Path

if ($ExtensionId) {
    $manifest.allowed_origins = @("chrome-extension://$ExtensionId/")
} elseif ($manifest.allowed_origins[0] -like "*REPLACE_WITH_UNPACKED_EXTENSION_ID*") {
    Write-Warning "ExtensionId was not provided. Edit $ManifestLocal and replace the allowed_origins placeholder after Chrome assigns the unpacked extension ID."
}

$manifest | ConvertTo-Json -Depth 8 | Set-Content -Path $ManifestLocal -Encoding UTF8

$RegistryPath = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName"
New-Item -Path $RegistryPath -Force | Out-Null
Set-Item -Path $RegistryPath -Value (Resolve-Path $ManifestLocal).Path

Write-Host "Registered Chrome Native Messaging host:"
Write-Host "  $HostName"
Write-Host "  $ManifestLocal"
