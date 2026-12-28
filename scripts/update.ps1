<#
.SYNOPSIS
    One-step Windows 11 updater for Legal Privacy Shield v5 (SubRosa):
    1. Gracefully stops any running legal-privacy-shield-host.exe so it can be replaced.
    2. Pulls the latest commits from origin/main (unless -SkipPull is passed) and enables automatic post-merge git hooks.
    3. Provisions pinned GLiNER INT8 + PaddleOCR v4 ONNX models, onnxruntime.dll, and pdfium.dll (unless -SkipModels is passed).
    4. Rebuilds the Chrome MV3 extension (running npm ci only when package-lock.json changed) and syncs extension/manifest.json.
    5. Builds the Rust Native Messaging host locally if Cargo + MSVC C++ Build Tools are available; otherwise downloads and
       SHA-256-verifies the prebuilt Windows binary from the latest GitHub Release (no compiler required).
#>

[CmdletBinding()]
param(
    [switch]$SkipPull,
    [switch]$SkipModels,
    [switch]$UsePrebuilt,
    [switch]$ForcePrebuilt
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$ExtDir = Join-Path $RepoRoot "extension"
$TargetReleaseDir = Join-Path $RepoRoot "target\release"
$TargetHostExe = Join-Path $TargetReleaseDir "legal-privacy-shield-host.exe"
$DownloadModelsScript = Join-Path $PSScriptRoot "download_models.ps1"
$GitHooksDir = Join-Path $RepoRoot ".githooks"
$ReleaseApiUrl = "https://api.github.com/repos/Sterlites/SubRosa/releases/latest"
$HostAssetName = "legal-privacy-shield-host-win64.exe"
$HostShaAssetName = "legal-privacy-shield-host-win64.exe.sha256"
$MetaAssetName = "release-meta.json"

function Enable-SubRosaGitHooks {
    if (-not (Test-Path (Join-Path $RepoRoot ".git")) -or -not (Test-Path $GitHooksDir)) {
        return
    }
    if (-not (Get-Command "git" -ErrorAction SilentlyContinue)) {
        return
    }
    $currentHooksPath = (& git -C $RepoRoot config --local --get core.hooksPath 2>$null)
    if ($currentHooksPath -ne ".githooks") {
        & git -C $RepoRoot config --local core.hooksPath ".githooks"
        if ($LASTEXITCODE -eq 0) {
            Write-Host "    Enabled automatic git pull hook (core.hooksPath = .githooks)." -ForegroundColor DarkGray
        }
    }
}

function Ensure-MsvcLinkerInPath {
    param([switch]$AllowMissing)

    if (Get-Command "link.exe" -ErrorAction SilentlyContinue) {
        return $true
    }

    $vswhere = Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vswhere.exe"
    if (-not (Test-Path $vswhere)) {
        if ($AllowMissing) {
            return $false
        }
        throw @"
MSVC linker (link.exe) was not found and Visual Studio Build Tools are not installed.
Install only the C++ Build Tools once via:
  winget install Microsoft.VisualStudio.2022.BuildTools --override "--wait --quiet --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
Then open a new PowerShell window and re-run: .\scripts\update.ps1 -SkipPull
"@
    }

    $installPath = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if ([string]::IsNullOrWhiteSpace($installPath)) {
        if ($AllowMissing) {
            return $false
        }
        throw @"
Visual Studio Installer was found, but the C++ Build Tools workload (Microsoft.VisualStudio.Component.VC.Tools.x86.x64) is missing.
Install it via:
  winget install Microsoft.VisualStudio.2022.BuildTools --override "--wait --quiet --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
"@
    }

    $vsDevCmd = Join-Path $installPath "Common7\Tools\VsDevCmd.bat"
    if (-not (Test-Path $vsDevCmd)) {
        if ($AllowMissing) {
            return $false
        }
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
        if ($AllowMissing) {
            return $false
        }
        throw "Loaded VsDevCmd.bat from $installPath, but link.exe is still unavailable."
    }

    return $true
}

function Get-ExpectedSha256FromFile {
    param([Parameter(Mandatory)][string]$ShaFilePath)
    $raw = (Get-Content -Raw -Encoding ASCII -Path $ShaFilePath).Trim()
    if ($raw -match '^([0-9a-fA-F]{64})\b') {
        return $Matches[1].ToLowerInvariant()
    }
    throw "Could not parse SHA-256 digest from $ShaFilePath"
}

function Test-Sha256Match {
    param(
        [Parameter(Mandatory)][string]$FilePath,
        [Parameter(Mandatory)][string]$ExpectedSha256
    )
    $actual = (Get-FileHash -Algorithm SHA256 -Path $FilePath).Hash.ToLowerInvariant()
    return ($actual -eq $ExpectedSha256.ToLowerInvariant())
}

function Get-ReleaseAssetByName {
    param(
        [Parameter(Mandatory)][AllowEmptyCollection()]$Assets,
        [Parameter(Mandatory)][string]$Name
    )
    return ($Assets | Where-Object { $_.name -eq $Name } | Select-Object -First 1)
}

function Sync-HostManifestBinaryPath {
    $hostManifestPath = Join-Path $RepoRoot "data\com.legalprivacyshield.host.json"
    if (-not (Test-Path $hostManifestPath)) {
        return
    }
    try {
        $manifest = Get-Content -Raw -Encoding UTF8 -Path $hostManifestPath | ConvertFrom-Json
        if ($null -eq $manifest.PSObject.Properties["path"]) {
            return
        }
        $configuredPath = [string]$manifest.path
        $normalizedConfigured = if ([string]::IsNullOrWhiteSpace($configuredPath)) { "" } else { $configuredPath.ToLowerInvariant() }
        $normalizedTarget = $TargetHostExe.ToLowerInvariant()
        if ($normalizedConfigured -ne $normalizedTarget) {
            $repoRootExe = (Join-Path $RepoRoot "legal-privacy-shield-host.exe").ToLowerInvariant()
            if (-not (Test-Path $configuredPath) -or $normalizedConfigured -eq $repoRootExe) {
                $manifest.path = $TargetHostExe
                $json = $manifest | ConvertTo-Json -Depth 4
                [System.IO.File]::WriteAllText($hostManifestPath, $json, [System.Text.UTF8Encoding]::new($false))
                Write-Host "    Updated Native Messaging host path -> $TargetHostExe" -ForegroundColor DarkGray
            } else {
                Write-Host "    [NOTE] Native Messaging host manifest points to: $configuredPath" -ForegroundColor Yellow
            }
        }
    } catch {
        Write-Host "    [WARN] Could not inspect $hostManifestPath : $($_.Exception.Message)" -ForegroundColor Yellow
    }
}

function Invoke-ResilientDownload {
    param(
        [Parameter(Mandatory)][string]$Url,
        [Parameter(Mandatory)][string]$OutFile,
        [string]$ExpectedSha256 = "",
        [int]$MaxAttempts = 5,
        [int]$TimeoutSec = 300,
        [string]$Label = ""
    )

    $display = if ([string]::IsNullOrWhiteSpace($Label)) { [System.IO.Path]::GetFileName($OutFile) } else { $Label }
    $curlCmd = Get-Command "curl.exe" -ErrorAction SilentlyContinue
    $headers = @{ "User-Agent" = "SubRosa-Updater/1.0" }
    $lastErr = $null

    for ($attempt = 1; $attempt -le $MaxAttempts; $attempt++) {
        try {
            if ($null -ne $curlCmd) {
                $curlArgs = @(
                    "-fSL",
                    "--connect-timeout", "20",
                    "--max-time", "$TimeoutSec",
                    "--speed-time", "30",
                    "--speed-limit", "1024",
                    "-A", "SubRosa-Updater/1.0",
                    "-o", $OutFile
                )
                if (Test-Path $OutFile) {
                    $curlArgs += @("-C", "-")
                }
                $curlArgs += $Url
                & $curlCmd.Source @curlArgs
                if ($LASTEXITCODE -ne 0) {
                    throw "curl.exe failed with exit code $LASTEXITCODE"
                }
            } else {
                $ProgressPreference = "SilentlyContinue"
                Invoke-WebRequest -Uri $Url -OutFile $OutFile -Headers $headers -UseBasicParsing -TimeoutSec $TimeoutSec
            }

            if (-not [string]::IsNullOrWhiteSpace($ExpectedSha256)) {
                if (-not (Test-Sha256Match -FilePath $OutFile -ExpectedSha256 $ExpectedSha256)) {
                    Remove-Item -Force $OutFile -ErrorAction SilentlyContinue
                    throw "SHA-256 mismatch for $display (expected $ExpectedSha256)"
                }
            }
            return
        } catch {
            $lastErr = $_
            # If the server rejected a range resume (416/curl 22/33) or checksum failed, start fresh next attempt.
            if ($_.Exception.Message -match "416|SHA-256 mismatch|exit code (22|33)\b") {
                Remove-Item -Force $OutFile -ErrorAction SilentlyContinue
            }
            if ($attempt -lt $MaxAttempts) {
                $delaySec = [Math]::Min(15, 2 * $attempt)
                Write-Host "    [WARN] Download attempt $attempt/$MaxAttempts failed for $display ($($_.Exception.Message)); retrying in ${delaySec}s..." -ForegroundColor Yellow
                Start-Sleep -Seconds $delaySec
            }
        }
    }

    Remove-Item -Force $OutFile -ErrorAction SilentlyContinue
    throw "Failed to download $display after $MaxAttempts attempts: $($lastErr.Exception.Message)"
}

function Install-PrebuiltHostBinary {
    param([switch]$Force)

    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $headers = @{ "User-Agent" = "SubRosa-Updater/1.0" }
    $ProgressPreference = "SilentlyContinue"

    New-Item -ItemType Directory -Force -Path $TargetReleaseDir | Out-Null
    $tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("subrosa-host-" + [System.Guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Force -Path $tempDir | Out-Null

    try {
        Write-Host "    Fetching latest GitHub Release metadata..." -ForegroundColor Cyan
        $release = $null
        for ($metaAttempt = 1; $metaAttempt -le 4; $metaAttempt++) {
            try {
                $release = Invoke-RestMethod -Uri $ReleaseApiUrl -Headers $headers -TimeoutSec 30
                break
            } catch {
                if ($metaAttempt -ge 4) { throw }
                Start-Sleep -Seconds (2 * $metaAttempt)
            }
        }
        $assets = @($release.assets)
        $tag = [string]$release.tag_name

        $releaseCommit = ""
        $metaExpectedHostSha = ""
        $metaAsset = Get-ReleaseAssetByName -Assets $assets -Name $MetaAssetName
        if ($null -ne $metaAsset) {
            $metaPath = Join-Path $tempDir $MetaAssetName
            Invoke-ResilientDownload -Url $metaAsset.browser_download_url -OutFile $metaPath -TimeoutSec 30 -Label $MetaAssetName
            $meta = Get-Content -Raw -Encoding UTF8 -Path $metaPath | ConvertFrom-Json
            if ($null -ne $meta.PSObject.Properties["commit"]) {
                $releaseCommit = [string]$meta.commit
            }
            if ($null -ne $meta.PSObject.Properties["host_sha256"]) {
                $metaExpectedHostSha = [string]$meta.host_sha256
            }
        }

        $localHead = ""
        if (Get-Command "git" -ErrorAction SilentlyContinue) {
            $localHead = ([string](& git -C $RepoRoot rev-parse HEAD 2>$null)).Trim()
        }

        if (-not $Force -and (Test-Path $TargetHostExe) -and -not [string]::IsNullOrWhiteSpace($metaExpectedHostSha)) {
            if (Test-Sha256Match -FilePath $TargetHostExe -ExpectedSha256 $metaExpectedHostSha) {
                Write-Host "  [OK] Prebuilt host binary already matches release $tag (SHA-256 verified)." -ForegroundColor Green
                Sync-HostManifestBinaryPath
                return
            }
        }

        $standaloneAsset = Get-ReleaseAssetByName -Assets $assets -Name $HostAssetName
        $standaloneShaAsset = Get-ReleaseAssetByName -Assets $assets -Name $HostShaAssetName
        $tmpExe = "$TargetHostExe.download"
        if (Test-Path $tmpExe) { Remove-Item -Force $tmpExe }

        if ($null -ne $standaloneAsset -and $null -ne $standaloneShaAsset) {
            Write-Host "    Downloading prebuilt $HostAssetName ($tag)..." -ForegroundColor Cyan
            $shaFile = Join-Path $tempDir $HostShaAssetName
            Invoke-ResilientDownload -Url $standaloneShaAsset.browser_download_url -OutFile $shaFile -TimeoutSec 30 -Label $HostShaAssetName
            $expectedSha = Get-ExpectedSha256FromFile -ShaFilePath $shaFile

            Invoke-ResilientDownload -Url $standaloneAsset.browser_download_url -OutFile $tmpExe -ExpectedSha256 $expectedSha -TimeoutSec 180 -Label $HostAssetName
            Move-Item -Force $tmpExe $TargetHostExe
            Write-Host "  [OK] Installed prebuilt $HostAssetName ($tag, SHA-256 verified)." -ForegroundColor Green
        } else {
            $zipName = "SubRosa-win64-$tag.zip"
            $zipAsset = Get-ReleaseAssetByName -Assets $assets -Name $zipName
            $zipShaAsset = Get-ReleaseAssetByName -Assets $assets -Name "$zipName.sha256"
            if ($null -eq $zipAsset) {
                $zipAsset = $assets | Where-Object { $_.name -like "SubRosa-win64-*.zip" } | Select-Object -First 1
                if ($null -ne $zipAsset) {
                    $zipShaAsset = Get-ReleaseAssetByName -Assets $assets -Name "$($zipAsset.name).sha256"
                }
            }
            if ($null -eq $zipAsset) {
                throw "Could not find a prebuilt Windows host binary or zip asset in release $tag."
            }

            $expectedZipSha = ""
            if ($null -ne $zipShaAsset) {
                $shaFile = Join-Path $tempDir $zipShaAsset.name
                Invoke-ResilientDownload -Url $zipShaAsset.browser_download_url -OutFile $shaFile -TimeoutSec 30 -Label $zipShaAsset.name
                $expectedZipSha = Get-ExpectedSha256FromFile -ShaFilePath $shaFile
            }

            $zipPath = Join-Path $tempDir $zipAsset.name
            Write-Host "    Downloading release bundle $($zipAsset.name) to extract host binary..." -ForegroundColor Cyan
            Invoke-ResilientDownload -Url $zipAsset.browser_download_url -OutFile $zipPath -ExpectedSha256 $expectedZipSha -TimeoutSec 600 -Label $zipAsset.name

            Add-Type -AssemblyName System.IO.Compression.FileSystem
            $archive = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
            try {
                $entry = $archive.Entries | Where-Object { $_.Name -eq "legal-privacy-shield-host.exe" } | Select-Object -First 1
                if ($null -eq $entry) {
                    throw "Could not find legal-privacy-shield-host.exe inside $($zipAsset.name)."
                }
                [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $tmpExe, $true)
            } finally {
                $archive.Dispose()
            }
            Move-Item -Force $tmpExe $TargetHostExe
            Write-Host "  [OK] Extracted prebuilt legal-privacy-shield-host.exe from $($zipAsset.name)." -ForegroundColor Green
        }

        if (-not [string]::IsNullOrWhiteSpace($releaseCommit) -and -not [string]::IsNullOrWhiteSpace($localHead) -and ($releaseCommit -ne $localHead)) {
            $shortRelease = $releaseCommit.Substring(0, [Math]::Min(7, $releaseCommit.Length))
            $shortLocal = $localHead.Substring(0, [Math]::Min(7, $localHead.Length))
            Write-Host "  [NOTE] Prebuilt binary is from commit $shortRelease while local HEAD is $shortLocal." -ForegroundColor Yellow
            Write-Host "         If GitHub Actions is still building the new release, re-run .\scripts\update.ps1 -SkipPull once it finishes." -ForegroundColor Yellow
        }

        Sync-HostManifestBinaryPath
    } finally {
        if (Test-Path $tempDir) {
            Remove-Item -Recurse -Force $tempDir -ErrorAction SilentlyContinue
        }
    }
}

Write-Host "[1/5] Stopping any running legal-privacy-shield-host.exe..." -ForegroundColor Cyan
Get-Process -Name "legal-privacy-shield-host" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue

if (-not $SkipPull) {
    Write-Host "[2/5] Pulling latest changes from origin..." -ForegroundColor Cyan
    Push-Location $RepoRoot
    $prevSkipHook = $env:SUBROSA_SKIP_POST_MERGE
    $env:SUBROSA_SKIP_POST_MERGE = "1"
    try {
        $branch = (& git rev-parse --abbrev-ref HEAD).Trim()
        if ($branch -eq "HEAD" -or [string]::IsNullOrWhiteSpace($branch)) {
            git pull origin main
        } else {
            git pull --ff-only origin $branch
        }
        if ($LASTEXITCODE -ne 0) { throw "git pull failed with exit code $LASTEXITCODE" }
    } finally {
        $env:SUBROSA_SKIP_POST_MERGE = $prevSkipHook
        Pop-Location
    }
} else {
    Write-Host "[2/5] Skipping git pull (-SkipPull specified)." -ForegroundColor DarkGray
}
Enable-SubRosaGitHooks

if (-not $SkipModels -and (Test-Path $DownloadModelsScript)) {
    Write-Host "[3/5] Provisioning pinned local ONNX models & native DLLs..." -ForegroundColor Cyan
    & $DownloadModelsScript
} else {
    Write-Host "[3/5] Skipping model provisioning (-SkipModels specified)." -ForegroundColor DarkGray
}

Write-Host "[4/5] Building Manifest V3 extension and syncing manifest.json..." -ForegroundColor Cyan
Push-Location $ExtDir
try {
    $nodeModulesDir = Join-Path $ExtDir "node_modules"
    $lockFile = Join-Path $ExtDir "package-lock.json"
    $lockStampFile = Join-Path $nodeModulesDir ".subrosa-lock.sha256"
    $currentLockHash = (Get-FileHash -Algorithm SHA256 -Path $lockFile).Hash.ToLowerInvariant()
    $installedLockHash = if (Test-Path $lockStampFile) { (Get-Content -Raw -Path $lockStampFile).Trim().ToLowerInvariant() } else { "" }

    if (-not (Test-Path $nodeModulesDir) -or $currentLockHash -ne $installedLockHash) {
        Write-Host "    Installing extension dependencies (npm ci)..." -ForegroundColor DarkGray
        npm ci
        if ($LASTEXITCODE -ne 0) { throw "npm ci failed with exit code $LASTEXITCODE" }
        [System.IO.File]::WriteAllText($lockStampFile, $currentLockHash, [System.Text.UTF8Encoding]::new($false))
    } else {
        Write-Host "    Dependencies unchanged (skipping npm ci)." -ForegroundColor DarkGray
    }

    npm run build
    if ($LASTEXITCODE -ne 0) { throw "npm run build failed with exit code $LASTEXITCODE" }
} finally {
    Pop-Location
}

Write-Host "[5/5] Updating Rust Native Messaging host (release)..." -ForegroundColor Cyan
$hasCargo = $null -ne (Get-Command "cargo" -ErrorAction SilentlyContinue)
$canBuildLocally = (-not $UsePrebuilt) -and $hasCargo -and (Ensure-MsvcLinkerInPath -AllowMissing)

if ($canBuildLocally) {
    Push-Location $RepoRoot
    try {
        cargo build --release
        if ($LASTEXITCODE -ne 0) { throw "cargo build --release failed with exit code $LASTEXITCODE" }
    } finally {
        Pop-Location
    }
    Sync-HostManifestBinaryPath
} else {
    if (-not $UsePrebuilt) {
        if (-not $hasCargo) {
            Write-Host "    Cargo not found locally — using prebuilt binary from GitHub Release (no compiler required)." -ForegroundColor Yellow
        } else {
            Write-Host "    MSVC C++ Build Tools (link.exe) not found — using prebuilt binary from GitHub Release (no compiler required)." -ForegroundColor Yellow
        }
    }
    Install-PrebuiltHostBinary -Force:$ForcePrebuilt
}

$ManifestPath = Join-Path $ExtDir "manifest.json"
if (Test-Path $ManifestPath) {
    $Manifest = Get-Content $ManifestPath -Raw | ConvertFrom-Json
    Write-Host ""
    Write-Host "Update complete! Extension v$($Manifest.version) + Native Host + models are ready." -ForegroundColor Green
    Write-Host "Future 'git pull' commands will auto-run this updater via .githooks/post-merge." -ForegroundColor DarkGray
    Write-Host "Open chrome://extensions and click Reload on 'Legal Privacy Shield v5' (v$($Manifest.version)) if it is already loaded." -ForegroundColor Green
} else {
    Write-Host ""
    Write-Host "Build complete! Run .\scripts\setup.ps1 -SkipModels once to generate extension\manifest.json and register the Native Host." -ForegroundColor Yellow
}
