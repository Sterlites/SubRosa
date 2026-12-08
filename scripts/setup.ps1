<#
.SYNOPSIS
    Configures Legal Privacy Shield v5 on Windows 11 (x64):
    1. Creates data/ with strict NTFS ACLs (current user + SYSTEM only).
    2. Generates or loads a persistent RSA-2048 keypair to derive a deterministic Chromium Extension ID.
    3. Renders extension/manifest.json from extension/manifest.template.json.
    4. Registers com.legalprivacyshield.host in HKCU for Chrome, Edge, and Brave.
#>

[CmdletBinding()]
param(
    [string]$HostBinaryPath = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$DataDir = Join-Path $RepoRoot "data"
$ModelsDir = Join-Path $RepoRoot "models"
$ExtDir = Join-Path $RepoRoot "extension"
$TemplatePath = Join-Path $ExtDir "manifest.template.json"
$RenderedManifestPath = Join-Path $ExtDir "manifest.json"
$KeyFilePath = Join-Path $DataDir ".extension_rsa2048.pkcs8"
$HostManifestPath = Join-Path $DataDir "com.legalprivacyshield.host.json"

if ([string]::IsNullOrWhiteSpace($HostBinaryPath)) {
    $HostBinaryPath = Join-Path $RepoRoot "target\release\legal-privacy-shield-host.exe"
}

Write-Host "[1/4] Creating local directories and enforcing strict NTFS ACLs on data/..."
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
New-Item -ItemType Directory -Force -Path $ModelsDir | Out-Null

$CurrentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
& icacls $DataDir /inheritance:r /grant:r "${CurrentUser}:(OI)(CI)F" "SYSTEM:(OI)(CI)F" | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw "Failed to apply strict NTFS ACLs to $DataDir (icacls exit code $LASTEXITCODE)"
}

Write-Host "[2/4] Generating or loading deterministic RSA-2048 Extension keypair..."
$rsa = [System.Security.Cryptography.RSA]::Create(2048)
try {
    if (Test-Path $KeyFilePath) {
        $pkcs8Bytes = [System.IO.File]::ReadAllBytes($KeyFilePath)
        $bytesRead = 0
        $rsa.ImportPkcs8PrivateKey($pkcs8Bytes, [ref]$bytesRead)
    } else {
        $pkcs8Bytes = $rsa.ExportPkcs8PrivateKey()
        [System.IO.File]::WriteAllBytes($KeyFilePath, $pkcs8Bytes)
    }

    $spkiDer = $rsa.ExportSubjectPublicKeyInfo()
    $publicKeyBase64 = [System.Convert]::ToBase64String($spkiDer)

    # Derive deterministic Chromium Extension ID from first 16 bytes of SHA-256(SPKI DER),
    # mapping each hex nibble 0..15 -> ASCII 'a'..'p'.
    $sha256 = [System.Security.Cryptography.SHA256]::Create()
    try {
        $hash = $sha256.ComputeHash($spkiDer)
    } finally {
        $sha256.Dispose()
    }

    $idChars = New-Object System.Text.StringBuilder 32
    for ($i = 0; $i -lt 16; $i++) {
        $byteVal = $hash[$i]
        $hi = ($byteVal -shr 4) -band 0x0F
        $lo = $byteVal -band 0x0F
        [void]$idChars.Append([char]([int][char]'a' + $hi))
        [void]$idChars.Append([char]([int][char]'a' + $lo))
    }
    $ExtensionId = $idChars.ToString()
} finally {
    $rsa.Dispose()
}

Write-Host "    Deterministic Extension ID: $ExtensionId"

Write-Host "[3/4] Rendering extension/manifest.json from manifest.template.json..."
if (-not (Test-Path $TemplatePath)) {
    throw "Missing template file: $TemplatePath"
}
$templateContent = Get-Content -Raw -Encoding UTF8 -Path $TemplatePath
$renderedContent = $templateContent.Replace("__EXTENSION_PUBLIC_KEY__", $publicKeyBase64)
[System.IO.File]::WriteAllText($RenderedManifestPath, $renderedContent, [System.Text.UTF8Encoding]::new($false))

Write-Host "[4/4] Writing Native Messaging manifest and registering HKCU keys for Chrome, Edge, and Brave..."
$hostManifest = [ordered]@{
    name            = "com.legalprivacyshield.host"
    description     = "Legal Privacy Shield v5 Local-First Native Messaging Host"
    path            = $HostBinaryPath
    type            = "stdio"
    allowed_origins = @("chrome-extension://$ExtensionId/")
}
$hostManifestJson = $hostManifest | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText($HostManifestPath, $hostManifestJson, [System.Text.UTF8Encoding]::new($false))

$RegistryTargets = @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.legalprivacyshield.host",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.legalprivacyshield.host",
    "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.legalprivacyshield.host"
)

foreach ($regPath in $RegistryTargets) {
    New-Item -Path $regPath -Force | Out-Null
    Set-ItemProperty -Path $regPath -Name "(default)" -Value $HostManifestPath
    Write-Host "    Registered $regPath -> $HostManifestPath"
}

Write-Host ""
Write-Host "Setup complete!"
Write-Host "  1. Build Rust host:      cargo build --release"
Write-Host "  2. Build Extension:      cd extension; npm ci; npm run build"
Write-Host "  3. Load unpacked in Chrome/Edge/Brave from: $ExtDir"
