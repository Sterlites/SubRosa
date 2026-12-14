<#
.SYNOPSIS
    One-step Windows 11 updater for Legal Privacy Shield v5 (SubRosa):
    1. Gracefully stops any running legal-privacy-shield-host.exe so Cargo can replace it.
    2. Pulls the latest commits from origin/main (unless -SkipPull is passed).
    3. Provisions lightweight CPU PaddleOCR v4 ONNX models, onnxruntime.dll, and pdfium.dll (unless -SkipModels is passed).
    4. Rebuilds the Chrome MV3 extension and auto-syncs extension/manifest.json (preserving your RSA key).
    5. Auto-detects Visual Studio C++ Build Tools via vswhere.exe if link.exe is not on PATH, then rebuilds the Rust Native Messaging host.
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

function Ensure-MsvcLinkerInPath {
    if (Get-Command "link.exe" -ErrorAction SilentlyContinue) {
        return
    }

    $vswhere = Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vswhere.exe"
    if (-not (Test-Path $vswhere)) {
        throw @"
MSVC linker (link.exe) was not found and Visual Studio Build Tools are not installed.
Install only the C++ Build Tools once via:
  winget install Microsoft.VisualStudio.2022.BuildTools --override "--wait --quiet --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
Then open a new PowerShell window and re-run: .\scripts\update.ps1 -SkipPull
"@
    }

    $installPath = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if ([string]::IsNullOrWhiteSpace($installPath)) {
        throw @"
Visual Studio Installer was found, but the C++ Build Tools workload (Microsoft.VisualStudio.Component.VC.Tools.x86.x64) is missing.
Install it via:
  winget install Microsoft.VisualStudio.2022.BuildTools --override "--wait --quiet --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
"@
    }

    $vsDevCmd = Join-Path $installPath "Common7\Tools\VsDevCmd.bat"
    if (-not (Test-Path $vsDevCmd)) {
        throw "Found Visual Studio at $installPath, but VsDevCmd.bat is missing."
    }

    Write-Host "    Loading MSVC x64 toolchain from $installPath..." -ForegroundColor DarkGray
    $envLines = cmd.exe /c "`"$vsDevCmd`" -arch=amd64 -host_arch=amd64 -no_logo >nul && set"
    foreach ($line in $envLines) {
        $eq = $line.IndexOf('=')
        if ($eq -gt 0) {
            $name = $line.Substring(0, $eq)
            $value = $line.Substring($eq + 1)
            [System.Environment]::SetEnvironmentVariable($name, $value, "Process")
        }
    }

    if (-not (Get-Command "link.exe" -ErrorAction SilentlyContinue)) {
        throw "Loaded VsDevCmd.bat from $installPath, but link.exe is still unavailable."
    }
}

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
Ensure-MsvcLinkerInPath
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
