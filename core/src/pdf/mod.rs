pub mod extractor;
pub mod ocr;

pub use extractor::{
    ExtractedPdf, PDF_CACHE_CAPACITY, PdfExtractor, clean_gmail_print_noise,
    ensure_non_empty_pdf_text, strip_pdf_metadata_in_memory,
};
pub use ocr::{
    DEFAULT_OCR_DPI, ESCALATED_OCR_DPI, MockOcrEngine, OCR_CONFIDENCE_THRESHOLD, OcrEngine,
    OcrPageResult, PaddleOcrOnnxEngine, RenderedPage, run_adaptive_ocr,
};
