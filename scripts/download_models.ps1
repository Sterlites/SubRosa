<#
.SYNOPSIS
    Automatically provisions the pinned, SHA-256-verified local runtime,
    GLiNER INT8 NER model, and PaddleOCR v4 ONNX models for Legal Privacy Shield v5 (SubRosa)
    on Windows 11 (x64):
      - models/gliner_multi_pii_int8.onnx (~333 MB, INT8 GLiNER PII NER, skip with -SkipGliner)
      - models/tokenizer.json             (~15.6 MB, mDeBERTa-v3 tokenizer for GLiNER)
      - models/gliner_config.json         (<1 KB, max_len=384 / marker tokens config)
      - models/paddleocr_v4_det.onnx      (~4.5 MB, PP-OCRv4 mobile text detector)
      - models/paddleocr_v4_rec.onnx      (~10.4 MB, PP-OCRv4 mobile text recognizer)
      - models/ppocr_keys_v1.txt          (~25 KB, pinned PaddleOCR release/2.9 dictionary)
      - models/onnxruntime.dll            (ONNX Runtime v1.22.1 CPU x64 matching ort 2.0.0-rc.10)
      - models/pdfium.dll                 (PDFium Windows x64 for native PDF + 150->300 DPI rendering)
#>

[CmdletBinding()]
param(
    [switch]$Force,
    [switch]$SkipGliner
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$ModelsDir = Join-Path $RepoRoot "models"
$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("subrosa-models-" + [System.Guid]::NewGuid().ToString("N"))

New-Item -ItemType Directory -Force -Path $ModelsDir | Out-Null
New-Item -ItemType Directory -Force -Path $TempDir | Out-Null

function Test-FileSha256 {
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][string]$ExpectedSha256
    )
    $actual = (Get-FileHash -Algorithm SHA256 -Path $Path).Hash.ToLowerInvariant()
    return ($actual -eq $ExpectedSha256.ToLowerInvariant())
}

function Download-FileAtomic {
    param(
        [Parameter(Mandatory)][string]$Url,
        [Parameter(Mandatory)][string]$Destination,
        [int]$MinBytes = 512,
        [string]$ExpectedSha256 = "",
        [string]$Label = ""
    )

    if (-not $Force -and (Test-Path $Destination)) {
        $existingSize = (Get-Item $Destination).Length
        if ($existingSize -ge $MinBytes) {
            if ([string]::IsNullOrWhiteSpace($ExpectedSha256) -or (Test-FileSha256 -Path $Destination -ExpectedSha256 $ExpectedSha256)) {
                Write-Host "  [OK] $Label already present ($([math]::Round($existingSize / 1MB, 2)) MB)" -ForegroundColor Green
                return
            }
            Write-Host "  [WARN] $Label checksum mismatch; re-downloading..." -ForegroundColor Yellow
        }
    }

    $tmp = "$Destination.download"
    if (Test-Path $tmp) { Remove-Item -Force $tmp }

    Write-Host "  [DL] Downloading $Label..." -ForegroundColor Cyan
    $curlCmd = Get-Command "curl.exe" -ErrorAction SilentlyContinue
    $maxAttempts = 5
    $lastErr = $null
    $downloaded = $false

    for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
        try {
            if ($null -ne $curlCmd) {
                $curlArgs = @(
                    "-fSL",
                    "--connect-timeout", "20",
                    "--max-time", "600",
                    "--speed-time", "30",
                    "--speed-limit", "1024",
                    "-A", "SubRosa-ModelProvisioner/1.0",
                    "-o", $tmp
                )
                if (Test-Path $tmp) {
                    $curlArgs += @("-C", "-")
                }
                $curlArgs += $Url
                & $curlCmd.Source @curlArgs
                if ($LASTEXITCODE -ne 0) {
                    throw "curl.exe failed with exit code $LASTEXITCODE"
                }
            } else {
                $ProgressPreference = "SilentlyContinue"
                Invoke-WebRequest -Uri $Url -OutFile $tmp -UseBasicParsing -TimeoutSec 600
            }

            $downloadedSize = (Get-Item $tmp).Length
            if ($downloadedSize -lt $MinBytes) {
                Remove-Item -Force $tmp -ErrorAction SilentlyContinue
                throw "Downloaded $Label is unexpectedly small ($downloadedSize bytes < $MinBytes bytes)"
            }

            if (-not [string]::IsNullOrWhiteSpace($ExpectedSha256) -and -not (Test-FileSha256 -Path $tmp -ExpectedSha256 $ExpectedSha256)) {
                Remove-Item -Force $tmp -ErrorAction SilentlyContinue
                throw "SHA-256 verification failed for $Label (expected $ExpectedSha256)"
            }
            $downloaded = $true
            break
        } catch {
            $lastErr = $_
            if ($_.Exception.Message -match "416|SHA-256|unexpectedly small|exit code (22|33)\b") {
                Remove-Item -Force $tmp -ErrorAction SilentlyContinue
            }
            if ($attempt -lt $maxAttempts) {
                $delaySec = [Math]::Min(15, 2 * $attempt)
                Write-Host "  [WARN] Attempt $attempt/$maxAttempts failed for $Label ($($_.Exception.Message)); retrying in ${delaySec}s..." -ForegroundColor Yellow
                Start-Sleep -Seconds $delaySec
            }
        }
    }

    if (-not $downloaded) {
        Remove-Item -Force $tmp -ErrorAction SilentlyContinue
        throw "Failed to download $Label after $maxAttempts attempts: $($lastErr.Exception.Message)"
    }

    $downloadedSize = (Get-Item $tmp).Length
    Move-Item -Force $tmp $Destination
    Write-Host "  [OK] $Label installed ($([math]::Round($downloadedSize / 1MB, 2)) MB)" -ForegroundColor Green
}

try {
    Write-Host "Provisioning pinned local models and native DLLs into $ModelsDir..." -ForegroundColor Yellow

    # 1. Pinned PaddleOCR v4 mobile ONNX models + release/2.9 dictionary (Apache-2.0, CPU-fast)
    $RapidOcrRev = "1cfba2e90fc938db55889873735088de210cc173"
    Download-FileAtomic `
        -Url "https://huggingface.co/SWHL/RapidOCR/resolve/$RapidOcrRev/PP-OCRv4/ch_PP-OCRv4_det_infer.onnx" `
        -Destination (Join-Path $ModelsDir "paddleocr_v4_det.onnx") `
        -MinBytes 1000000 `
        -ExpectedSha256 "d2a7720d45a54257208b1e13e36a8479894cb74155a5efe29462512d42f49da9" `
        -Label "paddleocr_v4_det.onnx (PP-OCRv4 mobile detector)"

    Download-FileAtomic `
        -Url "https://huggingface.co/SWHL/RapidOCR/resolve/$RapidOcrRev/PP-OCRv4/ch_PP-OCRv4_rec_infer.onnx" `
        -Destination (Join-Path $ModelsDir "paddleocr_v4_rec.onnx") `
        -MinBytes 2000000 `
        -ExpectedSha256 "48fc40f24f6d2a207a2b1091d3437eb3cc3eb6b676dc3ef9c37384005483683b" `
        -Label "paddleocr_v4_rec.onnx (PP-OCRv4 mobile recognizer)"

    Download-FileAtomic `
        -Url "https://raw.githubusercontent.com/PaddlePaddle/PaddleOCR/release/2.9/ppocr/utils/ppocr_keys_v1.txt" `
        -Destination (Join-Path $ModelsDir "ppocr_keys_v1.txt") `
        -MinBytes 10000 `
        -ExpectedSha256 "a1c84d9bdb9ab29043c58896224d32941783eb821629618416dcb08f12886492" `
        -Label "ppocr_keys_v1.txt (PaddleOCR release/2.9 dictionary)"

    # 2. Pinned GLiNER Multi-PII INT8 ONNX model + tokenizer + config (Apache-2.0)
    if (-not $SkipGliner) {
        $GlinerRev = "2e0397a7e8a250d76c37122232b3cbde42c8d629"
        Download-FileAtomic `
            -Url "https://huggingface.co/onnx-community/gliner_multi_pii-v1/resolve/$GlinerRev/onnx/model_int8.onnx" `
            -Destination (Join-Path $ModelsDir "gliner_multi_pii_int8.onnx") `
            -MinBytes 100000000 `
            -ExpectedSha256 "3efb3b91aef91ae11cd781126133063a33a2ffd7787ec73057bbd57a9781a7ab" `
            -Label "gliner_multi_pii_int8.onnx (GLiNER Multi-PII INT8 NER)"

        Download-FileAtomic `
            -Url "https://huggingface.co/onnx-community/gliner_multi_pii-v1/resolve/$GlinerRev/tokenizer.json" `
            -Destination (Join-Path $ModelsDir "tokenizer.json") `
            -MinBytes 5000000 `
            -ExpectedSha256 "914bd3c8fb7b525af9e23b60d0ec7b1248ddb2b99014efd9c02ebeb022f8cab7" `
            -Label "tokenizer.json (GLiNER mDeBERTa-v3 tokenizer)"

        Download-FileAtomic `
            -Url "https://huggingface.co/onnx-community/gliner_multi_pii-v1/resolve/$GlinerRev/gliner_config.json" `
            -Destination (Join-Path $ModelsDir "gliner_config.json") `
            -MinBytes 200 `
            -Label "gliner_config.json (GLiNER model config)"
    } else {
        Write-Host "  [SKIP] GLiNER INT8 model download skipped (-SkipGliner specified)." -ForegroundColor DarkGray
    }

    # 3. ONNX Runtime 1.22.1 Windows x64 CPU DLL (matches ort 2.0.0-rc.10 ABI, avoids System32 mismatch)
    $OrtDll = Join-Path $ModelsDir "onnxruntime.dll"
    if (-not $Force -and (Test-Path $OrtDll) -and (Get-Item $OrtDll).Length -ge 1000000) {
        Write-Host "  [OK] onnxruntime.dll already present ($([math]::Round((Get-Item $OrtDll).Length / 1MB, 2)) MB)" -ForegroundColor Green
    } else {
        $ortZip = Join-Path $TempDir "onnxruntime-win-x64-1.22.1.zip"
        $ortExtract = Join-Path $TempDir "ort"
        Download-FileAtomic `
            -Url "https://github.com/microsoft/onnxruntime/releases/download/v1.22.1/onnxruntime-win-x64-1.22.1.zip" `
            -Destination $ortZip `
            -MinBytes 5000000 `
            -Label "ONNX Runtime v1.22.1 (Windows x64 CPU)"
        Expand-Archive -Path $ortZip -DestinationPath $ortExtract -Force
        $foundOrt = Get-ChildItem -Path $ortExtract -Recurse -Filter "onnxruntime.dll" | Select-Object -First 1
        if (-not $foundOrt) { throw "Could not find onnxruntime.dll inside ONNX Runtime archive" }
        Copy-Item -Force $foundOrt.FullName $OrtDll
        Write-Host "  [OK] onnxruntime.dll extracted ($([math]::Round((Get-Item $OrtDll).Length / 1MB, 2)) MB)" -ForegroundColor Green
    }

    # 4. PDFium Windows x64 DLL (fast native text extraction + 150->300 DPI page rendering)
    $PdfiumDll = Join-Path $ModelsDir "pdfium.dll"
    if (-not $Force -and (Test-Path $PdfiumDll) -and (Get-Item $PdfiumDll).Length -ge 1000000) {
        Write-Host "  [OK] pdfium.dll already present ($([math]::Round((Get-Item $PdfiumDll).Length / 1MB, 2)) MB)" -ForegroundColor Green
    } else {
        $pdfiumTgz = Join-Path $TempDir "pdfium-win-x64.tgz"
        $pdfiumExtract = Join-Path $TempDir "pdfium"
        New-Item -ItemType Directory -Force -Path $pdfiumExtract | Out-Null
        Download-FileAtomic `
            -Url "https://github.com/bblanchon/pdfium-binaries/releases/latest/download/pdfium-win-x64.tgz" `
            -Destination $pdfiumTgz `
            -MinBytes 1000000 `
            -Label "PDFium (Windows x64)"
        & tar -xzf $pdfiumTgz -C $pdfiumExtract
        if ($LASTEXITCODE -ne 0) { throw "tar failed extracting pdfium-win-x64.tgz (exit code $LASTEXITCODE)" }
        $foundPdfium = Get-ChildItem -Path $pdfiumExtract -Recurse -Filter "pdfium.dll" | Select-Object -First 1
        if (-not $foundPdfium) { throw "Could not find pdfium.dll inside PDFium archive" }
        Copy-Item -Force $foundPdfium.FullName $PdfiumDll
        Write-Host "  [OK] pdfium.dll extracted ($([math]::Round((Get-Item $PdfiumDll).Length / 1MB, 2)) MB)" -ForegroundColor Green
    }

    Write-Host ""
    Write-Host "All local models and native libraries are ready in $ModelsDir" -ForegroundColor Green
} finally {
    if (Test-Path $TempDir) {
        Remove-Item -Recurse -Force $TempDir -ErrorAction SilentlyContinue
    }
}
