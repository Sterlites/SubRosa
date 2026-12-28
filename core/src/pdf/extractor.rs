use std::num::NonZeroUsize;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock, Mutex};

use lru::LruCache;
use pdfium_render::prelude::*;
use regex::Regex;
use sha2::{Digest, Sha256};

use crate::error::{CoreError, CoreResult};
use crate::paths::collect_library_search_dirs;
use crate::pdf::ocr::{OcrEngine, RenderedPage, run_adaptive_ocr};

/// SHA-256 RAM LRU cache capacity (12 recently processed PDFs).
pub const PDF_CACHE_CAPACITY: usize = 12;

/// Minimum native text characters per page before falling back to adaptive OCR.
/// Set above typical watermark/header lines ("Confidential - Page 1 of 10") so scanned
/// hybrid PDFs still trigger OCR.
const MIN_NATIVE_CHARS_PER_PAGE: usize = 48;

#[derive(Debug, Clone)]
pub struct ExtractedPdf {
    pub text: String,
    pub pages_processed: usize,
    pub ocr_escalated_pages: Vec<usize>,
    pub cache_hit: bool,
    pub metadata_stripped: bool,
}

static RE_GMAIL_URL_FOOTER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?im)^\s*https?://(?:mail\.)?google\.com/\S*\s*$").expect("valid gmail url regex")
});

static RE_PAGE_COUNTER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?im)^\s*(?:Page\s+)?[0-9]{1,3}\s*(?:/|of)\s*[0-9]{1,3}\s*$")
        .expect("valid page counter regex")
});

static RE_GMAIL_PRINT_TIMESTAMP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?im)^[0-9]{1,2}/[0-9]{1,2}/[0-9]{2,4},\s+[0-9]{1,2}:[0-9]{2}\s*(?:AM|PM)?\s+Gmail\s+-\s+.*$")
        .expect("valid gmail print header regex")
});

static RE_MULTI_BLANK_LINES: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\n{3,}").expect("valid blank line regex"));

/// Remove Gmail `Ctrl+P` print noise (`https://mail.google.com...` / `https://google.com...`
/// footers, `X / Y` page counters, and Gmail print headers) while preserving legal body text.
pub fn clean_gmail_print_noise(raw: &str) -> String {
    let normalized = raw.replace("\r\n", "\n");
    let step1 = RE_GMAIL_URL_FOOTER.replace_all(&normalized, "");
    let step2 = RE_PAGE_COUNTER.replace_all(&step1, "");
    let step3 = RE_GMAIL_PRINT_TIMESTAMP.replace_all(&step2, "");
    let collapsed = RE_MULTI_BLANK_LINES.replace_all(&step3, "\n\n");
    collapsed.trim().to_string()
}

/// Strip sensitive PDF metadata dictionary entries (`/Author`, `/Title`, `/Subject`, `/Creator`,
/// `/Producer`, `/Keywords`) and inline XMP `<x:xmpmeta>...</x:xmpmeta>` packets in memory
/// (preserving byte offsets so PDF cross-reference tables remain valid).
pub fn strip_pdf_metadata_in_memory(pdf_bytes: &[u8]) -> Vec<u8> {
    let mut sanitized = pdf_bytes.to_vec();
    for key in [
        b"/Author" as &[u8],
        b"/Title",
        b"/Creator",
        b"/Producer",
        b"/Subject",
        b"/Keywords",
    ] {
        let mut idx = 0usize;
        while idx + key.len() < sanitized.len() {
            if &sanitized[idx..idx + key.len()] == key {
                let mut pos = idx + key.len();
                // Ensure the key is not a prefix of a longer PDF name token.
                if pos < sanitized.len()
                    && !sanitized[pos].is_ascii_whitespace()
                    && sanitized[pos] != b'('
                    && sanitized[pos] != b'<'
                {
                    idx += 1;
                    continue;
                }
                while pos < sanitized.len() && sanitized[pos].is_ascii_whitespace() {
                    pos += 1;
                }
                if pos < sanitized.len() && sanitized[pos] == b'(' {
                    // Literal PDF string: handle balanced parentheses and backslash escapes.
                    pos += 1;
                    let mut depth = 1usize;
                    while pos < sanitized.len() && depth > 0 {
                        if sanitized[pos] == b'\\' && pos + 1 < sanitized.len() {
                            sanitized[pos] = b' ';
                            sanitized[pos + 1] = b' ';
                            pos += 2;
                            continue;
                        }
                        if sanitized[pos] == b'(' {
                            depth += 1;
                            sanitized[pos] = b' ';
                        } else if sanitized[pos] == b')' {
                            depth -= 1;
                            if depth > 0 {
                                sanitized[pos] = b' ';
                            }
                        } else {
                            sanitized[pos] = b' ';
                        }
                        pos += 1;
                    }
                } else if pos + 1 < sanitized.len()
                    && sanitized[pos] == b'<'
                    && sanitized[pos + 1] != b'<'
                {
                    // Hex PDF string `<FEFF...>`.
                    pos += 1;
                    while pos < sanitized.len() && sanitized[pos] != b'>' {
                        sanitized[pos] = b' ';
                        pos += 1;
                    }
                }
                idx = pos;
            } else {
                idx += 1;
            }
        }
    }

    // Blank out uncompressed XMP metadata packets while preserving byte length.
    let xmp_start = b"<x:xmpmeta";
    let xmp_end = b"</x:xmpmeta>";
    let mut search = 0usize;
    while let Some(rel_start) = find_subslice(&sanitized[search..], xmp_start) {
        let abs_start = search + rel_start;
        if let Some(rel_end) = find_subslice(&sanitized[abs_start..], xmp_end) {
            let abs_end = abs_start + rel_end + xmp_end.len();
            sanitized[abs_start..abs_end].fill(b' ');
            search = abs_end;
        } else {
            break;
        }
    }

    sanitized
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// PDF extractor combining `pdfium-render`, adaptive PaddleOCR, Gmail print-noise stripping,
/// and a 12-entry SHA-256 RAM LRU cache.
pub struct PdfExtractor {
    ocr: Arc<dyn OcrEngine>,
    models_dir: Option<PathBuf>,
    cache: Mutex<LruCache<[u8; 32], ExtractedPdf>>,
}

impl PdfExtractor {
    pub fn new(ocr: Arc<dyn OcrEngine>) -> Self {
        let cap = NonZeroUsize::new(PDF_CACHE_CAPACITY).expect("non-zero LRU capacity");
        Self {
            ocr,
            models_dir: None,
            cache: Mutex::new(LruCache::new(cap)),
        }
    }

    pub fn with_models_dir(ocr: Arc<dyn OcrEngine>, models_dir: PathBuf) -> Self {
        let cap = NonZeroUsize::new(PDF_CACHE_CAPACITY).expect("non-zero LRU capacity");
        Self {
            ocr,
            models_dir: Some(models_dir),
            cache: Mutex::new(LruCache::new(cap)),
        }
    }

    pub fn ocr_backend_name(&self) -> &'static str {
        self.ocr.backend_name()
    }

    /// Clear cached extracted PDF text from memory (called on session reset).
    pub fn clear_cache(&self) {
        if let Ok(mut cache) = self.cache.lock() {
            cache.clear();
        }
    }

    /// Extract clean text from raw PDF bytes (or plain UTF-8 fallback when a `.txt` buffer is passed),
    /// emitting page progress via `on_progress(current_page, total_pages, escalated)`.
    pub fn extract_bytes<F>(&self, pdf_bytes: &[u8], mut on_progress: F) -> CoreResult<ExtractedPdf>
    where
        F: FnMut(u32, u32, bool),
    {
        let digest = sha256_digest(pdf_bytes);
        if let Ok(mut cache) = self.cache.lock()
            && let Some(hit) = cache.get(&digest)
        {
            let mut cloned = hit.clone();
            cloned.cache_hit = true;
            return Ok(cloned);
        }

        let sanitized_bytes = strip_pdf_metadata_in_memory(pdf_bytes);
        let extracted = match self.extract_with_pdfium(&sanitized_bytes, &mut on_progress) {
            Ok(res) => res,
            Err(pdfium_err) => {
                // If pdfium shared library is not installed in a headless CI environment and
                // the payload is plain text or minimal PDF stream, provide a clean fallback.
                if let Ok(utf8) = std::str::from_utf8(&sanitized_bytes)
                    && !utf8.starts_with("%PDF-")
                {
                    on_progress(1, 1, false);
                    ExtractedPdf {
                        text: clean_gmail_print_noise(utf8),
                        pages_processed: 1,
                        ocr_escalated_pages: Vec::new(),
                        cache_hit: false,
                        metadata_stripped: true,
                    }
                } else {
                    return Err(pdfium_err);
                }
            }
        };

        if let Ok(mut cache) = self.cache.lock() {
            cache.put(digest, extracted.clone());
        }

        Ok(extracted)
    }

    fn bind_pdfium(&self) -> CoreResult<Box<dyn PdfiumLibraryBindings>> {
        if let Some(explicit) = std::env::var_os("LPS_PDFIUM_PATH")
            && !explicit.is_empty()
        {
            let path = PathBuf::from(explicit);
            let candidate = if path.is_dir() {
                Pdfium::pdfium_platform_library_name_at_path(&path)
            } else {
                path
            };
            if let Ok(bindings) = Pdfium::bind_to_library(&candidate) {
                return Ok(bindings);
            }
        }

        for dir in collect_library_search_dirs(self.models_dir.as_deref()) {
            let candidate = Pdfium::pdfium_platform_library_name_at_path(&dir);
            if candidate.exists()
                && let Ok(bindings) = Pdfium::bind_to_library(&candidate)
            {
                return Ok(bindings);
            }
        }

        Pdfium::bind_to_library(Pdfium::pdfium_platform_library_name_at_path("./"))
            .or_else(|_| Pdfium::bind_to_system_library())
            .map_err(|e| CoreError::Pdf(format!("Pdfium library unavailable: {e}")))
    }

    fn extract_with_pdfium<F>(
        &self,
        pdf_bytes: &[u8],
        on_progress: &mut F,
    ) -> CoreResult<ExtractedPdf>
    where
        F: FnMut(u32, u32, bool),
    {
        let bindings = self.bind_pdfium()?;
        let pdfium = Pdfium::new(bindings);
        let document = pdfium
            .load_pdf_from_byte_slice(pdf_bytes, None)
            .map_err(|e| CoreError::Pdf(format!("Failed to parse PDF document: {e}")))?;

        let total_pages = document.pages().len() as u32;
        let mut page_texts = Vec::with_capacity(total_pages as usize);
        let mut escalated_pages = Vec::new();

        for (idx, page) in document.pages().iter().enumerate() {
            let native_text = page
                .text()
                .map(|t| t.all())
                .unwrap_or_default()
                .trim()
                .to_string();

            if native_text.chars().count() >= MIN_NATIVE_CHARS_PER_PAGE {
                page_texts.push(native_text);
                on_progress((idx + 1) as u32, total_pages, false);
                continue;
            }

            // Sparse or scanned page -> run adaptive 150 -> 300 DPI OCR.
            let mut escalated_this_page = false;
            let (ocr_res, escalated) = run_adaptive_ocr(
                self.ocr.as_ref(),
                idx,
                |dpi| render_pdfium_page(&page, idx, dpi),
                |_| {
                    escalated_this_page = true;
                },
            )?;
            if escalated || escalated_this_page {
                escalated_pages.push(idx + 1);
            }
            page_texts.push(ocr_res.text);
            on_progress((idx + 1) as u32, total_pages, escalated);
        }

        let combined = clean_gmail_print_noise(&page_texts.join("\n\n"));
        ensure_non_empty_pdf_text(&combined, total_pages as usize, self.ocr.backend_name())?;
        Ok(ExtractedPdf {
            text: combined,
            pages_processed: total_pages as usize,
            ocr_escalated_pages: escalated_pages,
            cache_hit: false,
            metadata_stripped: true,
        })
    }
}

fn render_pdfium_page(page: &PdfPage<'_>, page_index: usize, dpi: u32) -> CoreResult<RenderedPage> {
    let scale = dpi as f32 / 72.0;
    let target_width = (page.width().value * scale).round().max(1.0) as i32;
    let render_config = PdfRenderConfig::new().set_target_width(target_width);
    let bitmap = page
        .render_with_config(&render_config)
        .map_err(|e| CoreError::Pdf(format!("Failed rendering PDF page {page_index}: {e}")))?;
    let dyn_img = bitmap.as_image();
    let rgb = dyn_img.to_rgb8();

    Ok(RenderedPage {
        page_index,
        dpi,
        width: rgb.width(),
        height: rgb.height(),
        rgb_pixels: rgb.into_raw(),
    })
}

fn sha256_digest(bytes: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let out = hasher.finalize();
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&out);
    arr
}

/// Validate that PDF extraction yielded readable text, returning an actionable error when a
/// scanned/image-only PDF is uploaded without local PaddleOCR ONNX models installed.
pub fn ensure_non_empty_pdf_text(
    text: &str,
    pages_processed: usize,
    ocr_backend: &str,
) -> CoreResult<()> {
    if !text.trim().is_empty() {
        return Ok(());
    }
    if ocr_backend == "paddleocr_v4_unloaded" {
        return Err(CoreError::Pdf(format!(
            "Scanned/image-only PDF ({pages_processed} page(s) with no selectable text): local PaddleOCR ONNX models (paddleocr_v4_det.onnx, paddleocr_v4_rec.onnx) are not installed in models/. Install the OCR models or upload a text-searchable PDF."
        )));
    }
    Err(CoreError::Pdf(format!(
        "No readable text could be extracted from this PDF ({pages_processed} page(s))."
    )))
}
