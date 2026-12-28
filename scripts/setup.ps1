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
    [string]$HostBinaryPath = "",
    [switch]$SkipModels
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
& icacls $DataDir /inheritance:r /remove "*S-1-5-32-545" /remove "*S-1-5-11" /remove "*S-1-5-32-544" /remove "*S-1-1-0" /grant:r "${CurrentUser}:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw "Failed to apply strict NTFS ACLs to $DataDir (icacls exit code $LASTEXITCODE)"
}

Write-Host "[2/4] Generating or loading deterministic RSA-2048 Extension keypair..."

function ConvertTo-DerLength {
    param([int]$Length)
    if ($Length -lt 0x80) {
        return ,([byte[]]@([byte]$Length))
    } elseif ($Length -le 0xFF) {
        return ,([byte[]]@(0x81, [byte]$Length))
    } else {
        return ,([byte[]]@(0x82, [byte](($Length -shr 8) -band 0xFF), [byte]($Length -band 0xFF)))
    }
}

function ConvertTo-DerInteger {
    param([byte[]]$UnsignedBigEndian)
    [byte[]]$bytes = $UnsignedBigEndian
    $offset = 0
    while ($offset -lt ($bytes.Length - 1) -and $bytes[$offset] -eq 0) {
        $offset++
    }
    if ($offset -gt 0) {
        $trimmed = New-Object byte[] ($bytes.Length - $offset)
        [Array]::Copy($bytes, $offset, $trimmed, 0, $trimmed.Length)
        [byte[]]$bytes = $trimmed
    }
    if (($bytes[0] -band 0x80) -ne 0) {
        $padded = New-Object byte[] ($bytes.Length + 1)
        $padded[0] = 0x00
        [Array]::Copy($bytes, 0, $padded, 1, $bytes.Length)
        [byte[]]$bytes = $padded
    }
    [byte[]]$lenBytes = ConvertTo-DerLength -Length $bytes.Length
    $out = New-Object byte[] (1 + $lenBytes.Length + $bytes.Length)
    $out[0] = 0x02
    [Array]::Copy($lenBytes, 0, $out, 1, $lenBytes.Length)
    [Array]::Copy($bytes, 0, $out, 1 + $lenBytes.Length, $bytes.Length)
    return ,([byte[]]$out)
}

function Get-RsaSpkiDer {
    param([System.Security.Cryptography.RSA]$RsaInstance)
    if ($RsaInstance.PSObject.Methods["ExportSubjectPublicKeyInfo"]) {
        return ,([byte[]]$RsaInstance.ExportSubjectPublicKeyInfo())
    }

    $pubParams = $RsaInstance.ExportParameters($false)
    [byte[]]$modDer = ConvertTo-DerInteger -UnsignedBigEndian $pubParams.Modulus
    [byte[]]$expDer = ConvertTo-DerInteger -UnsignedBigEndian $pubParams.Exponent

    [byte[]]$pubSeqLenBytes = ConvertTo-DerLength -Length ($modDer.Length + $expDer.Length)
    $pubSeq = New-Object byte[] (1 + $pubSeqLenBytes.Length + $modDer.Length + $expDer.Length)
    $pubSeq[0] = 0x30
    [Array]::Copy($pubSeqLenBytes, 0, $pubSeq, 1, $pubSeqLenBytes.Length)
    [Array]::Copy($modDer, 0, $pubSeq, 1 + $pubSeqLenBytes.Length, $modDer.Length)
    [Array]::Copy($expDer, 0, $pubSeq, 1 + $pubSeqLenBytes.Length + $modDer.Length, $expDer.Length)

    [byte[]]$bitLenBytes = ConvertTo-DerLength -Length (1 + $pubSeq.Length)
    $bitString = New-Object byte[] (1 + $bitLenBytes.Length + 1 + $pubSeq.Length)
    $bitString[0] = 0x03
    [Array]::Copy($bitLenBytes, 0, $bitString, 1, $bitLenBytes.Length)
    $bitString[1 + $bitLenBytes.Length] = 0x00
    [Array]::Copy($pubSeq, 0, $bitString, 1 + $bitLenBytes.Length + 1, $pubSeq.Length)

    # AlgorithmIdentifier for rsaEncryption (1.2.840.113549.1.1.1) + NULL
    [byte[]]$algId = [byte[]]@(0x30, 0x0D, 0x06, 0x09, 0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x01, 0x01, 0x01, 0x05, 0x00)

    [byte[]]$spkiLenBytes = ConvertTo-DerLength -Length ($algId.Length + $bitString.Length)
    $spki = New-Object byte[] (1 + $spkiLenBytes.Length + $algId.Length + $bitString.Length)
    $spki[0] = 0x30
    [Array]::Copy($spkiLenBytes, 0, $spki, 1, $spkiLenBytes.Length)
    [Array]::Copy($algId, 0, $spki, 1 + $spkiLenBytes.Length, $algId.Length)
    [Array]::Copy($bitString, 0, $spki, 1 + $spkiLenBytes.Length + $algId.Length, $bitString.Length)
    return ,([byte[]]$spki)
}

$rsa = $null
$cngKey = $null
try {
    $probeRsa = [System.Security.Cryptography.RSA]::Create(2048)
    $hasModernPkcs8 = $null -ne $probeRsa.PSObject.Methods["ExportPkcs8PrivateKey"]

    if ($hasModernPkcs8) {
        $rsa = $probeRsa
        if (Test-Path $KeyFilePath) {
            $pkcs8Bytes = [System.IO.File]::ReadAllBytes($KeyFilePath)
            $bytesRead = 0
            $rsa.ImportPkcs8PrivateKey($pkcs8Bytes, [ref]$bytesRead)
        } else {
            $pkcs8Bytes = $rsa.ExportPkcs8PrivateKey()
            [System.IO.File]::WriteAllBytes($KeyFilePath, $pkcs8Bytes)
        }
    } else {
        $probeRsa.Dispose()
        if (Test-Path $KeyFilePath) {
            $pkcs8Bytes = [System.IO.File]::ReadAllBytes($KeyFilePath)
            $cngKey = [System.Security.Cryptography.CngKey]::Import(
                $pkcs8Bytes,
                [System.Security.Cryptography.CngKeyBlobFormat]::Pkcs8PrivateBlob
            )
        } else {
            $creationParams = New-Object System.Security.Cryptography.CngKeyCreationParameters
            $creationParams.ExportPolicy = [System.Security.Cryptography.CngExportPolicies]::AllowPlaintextExport
            $keySizeProp = New-Object System.Security.Cryptography.CngProperty(
                "Length",
                [System.BitConverter]::GetBytes([int]2048),
                [System.Security.Cryptography.CngPropertyOptions]::None
            )
            $creationParams.Parameters.Add($keySizeProp)
            $cngKey = [System.Security.Cryptography.CngKey]::Create(
                [System.Security.Cryptography.CngAlgorithm]::Rsa,
                [NullString]::Value,
                $creationParams
            )
            $pkcs8Bytes = $cngKey.Export([System.Security.Cryptography.CngKeyBlobFormat]::Pkcs8PrivateBlob)
            [System.IO.File]::WriteAllBytes($KeyFilePath, $pkcs8Bytes)
        }
        $rsa = New-Object System.Security.Cryptography.RSACng($cngKey)
    }

    $spkiDer = Get-RsaSpkiDer -RsaInstance $rsa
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
    if ($null -ne $rsa) { $rsa.Dispose() }
    if ($null -ne $cngKey) { $cngKey.Dispose() }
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
$DownloadModelsScript = Join-Path $PSScriptRoot "download_models.ps1"
if (-not $SkipModels -and (Test-Path $DownloadModelsScript)) {
    Write-Host ""
    Write-Host "[5/5] Provisioning CPU PaddleOCR v4 ONNX models & native DLLs..."
    & $DownloadModelsScript
} elseif ($SkipModels) {
    Write-Host ""
    Write-Host "[5/5] Skipping model download (-SkipModels specified)."
}

Write-Host ""
$GitHooksDir = Join-Path $RepoRoot ".githooks"
if ((Test-Path (Join-Path $RepoRoot ".git")) -and (Test-Path $GitHooksDir) -and (Get-Command "git" -ErrorAction SilentlyContinue)) {
    & git -C $RepoRoot config --local core.hooksPath ".githooks"
    if ($LASTEXITCODE -eq 0) {
        Write-Host "Enabled automatic git pull hook (core.hooksPath = .githooks)." -ForegroundColor DarkGray
    }
}

Write-Host "Setup complete!"
Write-Host "  1. Run updater (builds extension + host or fetches prebuilt binary): .\scripts\update.ps1 -SkipPull"
Write-Host "  2. Future 'git pull' commands will auto-run the updater."
Write-Host "  3. Load unpacked in Chrome/Edge/Brave from: $ExtDir"
