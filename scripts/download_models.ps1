<#
.SYNOPSIS
    Automatically provisions the lightweight, 100% CPU-compatible local runtime and
    PaddleOCR v4 ONNX models for Legal Privacy Shield v5 (SubRosa) on Windows 11 (x64):
      - models/paddleocr_v4_det.onnx   (~4.75 MB, PP-OCRv4 mobile text detector)
      - models/paddleocr_v4_rec.onnx   (~10.9 MB, PP-OCRv4 mobile text recognizer)
      - models/ppocr_keys_v1.txt       (~25 KB,   PP-OCRv4 character dictionary)
      - models/onnxruntime.dll         (ONNX Runtime v1.22.1 CPU x64 matching ort 2.0.0-rc.10)
      - models/pdfium.dll              (PDFium Windows x64 for native PDF + 150->300 DPI rasterization)
#>

[CmdletBinding()]
param(
    [switch]$Force
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$ModelsDir = Join-Path $RepoRoot "models"
$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("subrosa-models-" + [System.Guid]::NewGuid().ToString("N"))

New-Item -ItemType Directory -Force -Path $ModelsDir | Out-Null
New-Item -ItemType Directory -Force -Path $TempDir | Out-Null

function Download-FileAtomic {
    param(
        [Parameter(Mandatory)][string]$Url,
        [Parameter(Mandatory)][string]$Destination,
        [int]$MinBytes = 1024,
        [string]$Label = ""
    )

    if (-not $Force -and (Test-Path $Destination)) {
        $existingSize = (Get-Item $Destination).Length
        if ($existingSize -ge $MinBytes) {
            Write-Host "  [OK] $Label already present ($([math]::Round($existingSize / 1MB, 2)) MB)" -ForegroundColor Green
            return
        }
    }

    $tmp = "$Destination.download"
    if (Test-Path $tmp) { Remove-Item -Force $tmp }

    Write-Host "  [DL] Downloading $Label..." -ForegroundColor Cyan
    $ProgressPreference = "SilentlyContinue"
    Invoke-WebRequest -Uri $Url -OutFile $tmp -UseBasicParsing

    $downloadedSize = (Get-Item $tmp).Length
    if ($downloadedSize -lt $MinBytes) {
        Remove-Item -Force $tmp -ErrorAction SilentlyContinue
        throw "Downloaded $Label is unexpectedly small ($downloadedSize bytes < $MinBytes bytes)"
    }

    Move-Item -Force $tmp $Destination
    Write-Host "  [OK] $Label installed ($([math]::Round($downloadedSize / 1MB, 2)) MB)" -ForegroundColor Green
}

try {
    Write-Host "Provisioning local CPU PaddleOCR v4 models and native DLLs into $ModelsDir..." -ForegroundColor Yellow

    # 1. PaddleOCR v4 mobile ONNX models + character dictionary (Apache-2.0, CPU-fast, zero GPU required)
    Download-FileAtomic `
        -Url "https://huggingface.co/SWHL/RapidOCR/resolve/main/PP-OCRv4/ch_PP-OCRv4_det_infer.onnx" `
        -Destination (Join-Path $ModelsDir "paddleocr_v4_det.onnx") `
        -MinBytes 1000000 `
        -Label "paddleocr_v4_det.onnx (PP-OCRv4 mobile detector)"

    Download-FileAtomic `
        -Url "https://huggingface.co/SWHL/RapidOCR/resolve/main/PP-OCRv4/ch_PP-OCRv4_rec_infer.onnx" `
        -Destination (Join-Path $ModelsDir "paddleocr_v4_rec.onnx") `
        -MinBytes 2000000 `
        -Label "paddleocr_v4_rec.onnx (PP-OCRv4 mobile recognizer)"

    Download-FileAtomic `
        -Url "https://raw.githubusercontent.com/PaddlePaddle/PaddleOCR/main/ppocr/utils/ppocr_keys_v1.txt" `
        -Destination (Join-Path $ModelsDir "ppocr_keys_v1.txt") `
        -MinBytes 10000 `
        -Label "ppocr_keys_v1.txt (PaddleOCR v4 dictionary)"

    # 2. ONNX Runtime 1.22.1 Windows x64 CPU DLL (matches ort 2.0.0-rc.10 ABI, avoids System32 mismatch)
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

    # 3. PDFium Windows x64 DLL (fast native text extraction + 150->300 DPI page rendering)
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
    Write-Host "All local CPU OCR models and native libraries are ready in $ModelsDir" -ForegroundColor Green
} finally {
    if (Test-Path $TempDir) {
        Remove-Item -Recurse -Force $TempDir -ErrorAction SilentlyContinue
    }
}
