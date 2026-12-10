<#
.SYNOPSIS
    One-step Windows 11 updater for Legal Privacy Shield v5 (SubRosa):
    1. Gracefully stops any running legal-privacy-shield-host.exe so Cargo can replace it.
    2. Pulls the latest commits from origin/main (unless -SkipPull is passed).
    3. Provisions lightweight CPU PaddleOCR v4 ONNX models, onnxruntime.dll, and pdfium.dll (unless -SkipModels is passed).
    4. Rebuilds the Chrome MV3 extension and auto-syncs extension/manifest.json (preserving your RSA key).
    5. Rebuilds the Rust Native Messaging host in release mode.
#>

[CmdletBinding()]
param(
    [switch]$SkipPull,
    [switch]$SkipModels
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$ExtDir = Join-Path $RepoRoot "extension"
$DownloadModelsScript = Join-Path $PSScriptRoot "download_models.ps1"

Write-Host "[1/5] Stopping any running legal-privacy-shield-host.exe..." -ForegroundColor Cyan
Get-Process -Name "legal-privacy-shield-host" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue

if (-not $SkipPull) {
    Write-Host "[2/5] Pulling latest main from origin..." -ForegroundColor Cyan
    Push-Location $RepoRoot
    try {
        git pull origin main
        if ($LASTEXITCODE -ne 0) { throw "git pull failed with exit code $LASTEXITCODE" }
    } finally {
        Pop-Location
    }
} else {
    Write-Host "[2/5] Skipping git pull (-SkipPull specified)." -ForegroundColor DarkGray
}

if (-not $SkipModels -and (Test-Path $DownloadModelsScript)) {
    Write-Host "[3/5] Provisioning CPU PaddleOCR v4 ONNX models & native DLLs..." -ForegroundColor Cyan
    & $DownloadModelsScript
} else {
    Write-Host "[3/5] Skipping model provisioning (-SkipModels specified)." -ForegroundColor DarkGray
}

Write-Host "[4/5] Building Manifest V3 extension and syncing manifest.json..." -ForegroundColor Cyan
Push-Location $ExtDir
try {
    npm ci
    if ($LASTEXITCODE -ne 0) { throw "npm ci failed with exit code $LASTEXITCODE" }
    npm run build
    if ($LASTEXITCODE -ne 0) { throw "npm run build failed with exit code $LASTEXITCODE" }
} finally {
    Pop-Location
}

Write-Host "[5/5] Building Rust Native Messaging host (release)..." -ForegroundColor Cyan
Push-Location $RepoRoot
try {
    cargo build --release
    if ($LASTEXITCODE -ne 0) { throw "cargo build --release failed with exit code $LASTEXITCODE" }
} finally {
    Pop-Location
}

$ManifestPath = Join-Path $ExtDir "manifest.json"
if (Test-Path $ManifestPath) {
    $Manifest = Get-Content $ManifestPath -Raw | ConvertFrom-Json
    Write-Host ""
    Write-Host "Update complete! Extension v$($Manifest.version) + Native Host + CPU PaddleOCR v4 are ready." -ForegroundColor Green
    Write-Host "Open chrome://extensions and click Reload on 'Legal Privacy Shield v5' (v$($Manifest.version))." -ForegroundColor Green
} else {
    Write-Host ""
    Write-Host "Build complete! Run .\scripts\setup.ps1 once to generate extension\manifest.json and register the Native Host." -ForegroundColor Yellow
}
