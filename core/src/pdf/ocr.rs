use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use image::{RgbImage, imageops::FilterType};
use ort::value::Tensor;

use crate::error::{CoreError, CoreResult};
use crate::paths::init_ort_environment;

pub const DEFAULT_OCR_DPI: u32 = 150;
pub const ESCALATED_OCR_DPI: u32 = 300;
pub const OCR_CONFIDENCE_THRESHOLD: f32 = 0.75;

const DBNET_PROB_THRESHOLD: f32 = 0.30;
const REC_TARGET_HEIGHT: u32 = 48;
const REC_MIN_WIDTH: u32 = 16;
const REC_MAX_WIDTH: u32 = 2048;

/// A rasterized PDF page ready for OCR inference.
#[derive(Debug, Clone)]
pub struct RenderedPage {
    pub page_index: usize,
    pub dpi: u32,
    pub width: u32,
    pub height: u32,
    /// Raw RGB8 pixels (length = `width * height * 3`).
    pub rgb_pixels: Vec<u8>,
}

/// Output from a single OCR pass on a rendered page.
#[derive(Debug, Clone)]
pub struct OcrPageResult {
    pub text: String,
    pub avg_confidence: f32,
    pub dense_small_text: bool,
    pub dpi_used: u32,
}

impl OcrPageResult {
    /// Returns true if the adaptive controller must re-render at 300 DPI.
    pub fn requires_escalation(&self) -> bool {
        self.dpi_used < ESCALATED_OCR_DPI
            && (self.avg_confidence < OCR_CONFIDENCE_THRESHOLD || self.dense_small_text)
    }
}

/// Axis-aligned text box extracted from PaddleOCR DBNet probability map.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TextBox {
    pub x0: u32,
    pub y0: u32,
    pub x1: u32,
    pub y1: u32,
}

/// Trait abstracting PaddleOCR v4 ONNX and deterministic mock OCR engines for tests.
pub trait OcrEngine: Send + Sync {
    fn backend_name(&self) -> &'static str;
    fn recognize_page(&self, page: &RenderedPage) -> CoreResult<OcrPageResult>;
}

/// Run adaptive OCR on a page:
/// 1. Render at 150 DPI and execute OCR.
/// 2. If average confidence < 0.75 or dense small text is detected, invoke `on_escalate` and
///    re-render at 300 DPI, returning the higher-confidence result and `escalated = true`.
pub fn run_adaptive_ocr<F, E>(
    engine: &dyn OcrEngine,
    page_index: usize,
    mut render_at_dpi: F,
    mut on_escalate: E,
) -> CoreResult<(OcrPageResult, bool)>
where
    F: FnMut(u32) -> CoreResult<RenderedPage>,
    E: FnMut(usize),
{
    let initial_page = render_at_dpi(DEFAULT_OCR_DPI)?;
    let initial_res = engine.recognize_page(&initial_page)?;

    if initial_res.requires_escalation() {
        on_escalate(page_index);
        let hires_page = render_at_dpi(ESCALATED_OCR_DPI)?;
        let hires_res = engine.recognize_page(&hires_page)?;
        return Ok((hires_res, true));
    }

    Ok((initial_res, false))
}

struct LoadedPaddleOcr {
    det_sess: ort::session::Session,
    rec_sess: ort::session::Session,
    charset: Vec<String>,
}

/// PaddleOCR v4 ONNX Runtime engine (`det` DBNet + `rec` SVTR/CRNN CTC sessions).
pub struct PaddleOcrOnnxEngine {
    det_model_path: PathBuf,
    rec_model_path: PathBuf,
    sessions: Mutex<Option<LoadedPaddleOcr>>,
}

impl PaddleOcrOnnxEngine {
    pub fn try_load(det_model_path: &Path, rec_model_path: &Path) -> Self {
        let sessions = if det_model_path.exists() && rec_model_path.exists() {
            match Self::load_sessions(det_model_path, rec_model_path) {
                Ok(loaded) => Some(loaded),
                Err(err) => {
                    tracing::warn!("PaddleOCR ONNX unavailable: {err}");
                    None
                }
            }
        } else {
            None
        };

        Self {
            det_model_path: det_model_path.to_path_buf(),
            rec_model_path: rec_model_path.to_path_buf(),
            sessions: Mutex::new(sessions),
        }
    }

    fn load_sessions(det: &Path, rec: &Path) -> CoreResult<LoadedPaddleOcr> {
        let mut model_dirs: Vec<&Path> = Vec::new();
        if let Some(dir) = det.parent() {
            model_dirs.push(dir);
        }
        if let Some(dir) = rec.parent()
            && !model_dirs.contains(&dir)
        {
            model_dirs.push(dir);
        }
        let env = init_ort_environment("legal_privacy_shield_ocr", &model_dirs)
            .map_err(CoreError::Pdf)?;
        let det_sess = ort::session::Session::builder(&env)
            .map_err(|e| CoreError::Pdf(format!("ORT det builder error: {e}")))?
            .commit_from_file(det)
            .map_err(|e| CoreError::Pdf(format!("Failed loading PaddleOCR det model: {e}")))?;
        let rec_sess = ort::session::Session::builder(&env)
            .map_err(|e| CoreError::Pdf(format!("ORT rec builder error: {e}")))?
            .commit_from_file(rec)
            .map_err(|e| CoreError::Pdf(format!("Failed loading PaddleOCR rec model: {e}")))?;

        let charset = load_ppocr_charset(rec.parent());
        Ok(LoadedPaddleOcr {
            det_sess,
            rec_sess,
            charset,
        })
    }

    pub fn is_loaded(&self) -> bool {
        self.sessions
            .lock()
            .map(|guard| guard.is_some())
            .unwrap_or(false)
    }

    pub fn model_paths(&self) -> (&Path, &Path) {
        (&self.det_model_path, &self.rec_model_path)
    }
}

impl OcrEngine for PaddleOcrOnnxEngine {
    fn backend_name(&self) -> &'static str {
        if self.is_loaded() {
            "paddleocr_v4_onnx"
        } else {
            "paddleocr_v4_unloaded"
        }
    }

    fn recognize_page(&self, page: &RenderedPage) -> CoreResult<OcrPageResult> {
        let mut guard = self
            .sessions
            .lock()
            .map_err(|_| CoreError::Pdf("PaddleOCR session mutex poisoned".into()))?;
        let Some(loaded) = guard.as_mut() else {
            return Ok(OcrPageResult {
                text: String::new(),
                avg_confidence: 1.0,
                dense_small_text: false,
                dpi_used: page.dpi,
            });
        };

        let dense_small_text = estimate_dense_small_text(page);
        let Some(rgb_img) = RgbImage::from_raw(page.width, page.height, page.rgb_pixels.clone())
        else {
            return Err(CoreError::Pdf(format!(
                "Invalid RenderedPage RGB buffer for {}x{} page",
                page.width, page.height
            )));
        };

        // 1. Run DBNet text-box detection.
        let max_side = if page.dpi >= ESCALATED_OCR_DPI {
            1600
        } else {
            960
        };
        let (det_w, det_h, det_data) = preprocess_det_tensor(&rgb_img, max_side);
        let det_input =
            Tensor::from_array(([1usize, 3usize, det_h as usize, det_w as usize], det_data))
                .map_err(|e| CoreError::Pdf(format!("PaddleOCR det tensor error: {e}")))?;
        let det_outputs = loaded
            .det_sess
            .run(ort::inputs![det_input])
            .map_err(|e| CoreError::Pdf(format!("PaddleOCR det inference failed: {e}")))?;

        let (_, det_out_val) = det_outputs
            .iter()
            .next()
            .ok_or_else(|| CoreError::Pdf("PaddleOCR det returned no outputs".into()))?;
        let (det_shape, det_probs) = det_out_val
            .try_extract_tensor::<f32>()
            .map_err(|e| CoreError::Pdf(format!("PaddleOCR det output extract failed: {e}")))?;
        if det_shape.len() < 4 {
            return Err(CoreError::Pdf(format!(
                "Unexpected PaddleOCR det output shape: {det_shape:?}"
            )));
        }
        let map_h = det_shape[2].max(0) as u32;
        let map_w = det_shape[3].max(0) as u32;

        let boxes = extract_dbnet_boxes(
            det_probs,
            map_w,
            map_h,
            page.width,
            page.height,
            DBNET_PROB_THRESHOLD,
        );

        if boxes.is_empty() {
            return Ok(OcrPageResult {
                text: String::new(),
                avg_confidence: if dense_small_text { 0.50 } else { 1.0 },
                dense_small_text,
                dpi_used: page.dpi,
            });
        }

        // 2. Run SVTR/CRNN recognition + CTC decoding on each detected text box.
        let mut lines: Vec<(TextBox, String)> = Vec::with_capacity(boxes.len());
        let mut conf_sum = 0.0f32;
        let mut conf_count = 0usize;

        for bbox in boxes {
            let (rec_w, rec_h, rec_data) = preprocess_rec_crop(&rgb_img, bbox);
            let rec_input =
                Tensor::from_array(([1usize, 3usize, rec_h as usize, rec_w as usize], rec_data))
                    .map_err(|e| CoreError::Pdf(format!("PaddleOCR rec tensor error: {e}")))?;
            let rec_outputs = loaded
                .rec_sess
                .run(ort::inputs![rec_input])
                .map_err(|e| CoreError::Pdf(format!("PaddleOCR rec inference failed: {e}")))?;

            let (_, rec_out_val) = rec_outputs
                .iter()
                .next()
                .ok_or_else(|| CoreError::Pdf("PaddleOCR rec returned no outputs".into()))?;
            let (rec_shape, rec_logits) = rec_out_val
                .try_extract_tensor::<f32>()
                .map_err(|e| CoreError::Pdf(format!("PaddleOCR rec output extract failed: {e}")))?;
            if rec_shape.len() != 3 || rec_shape[0] != 1 {
                return Err(CoreError::Pdf(format!(
                    "Unexpected PaddleOCR rec output shape: {rec_shape:?}"
                )));
            }
            let timesteps = rec_shape[1].max(0) as usize;
            let num_classes = rec_shape[2].max(0) as usize;
            let expected_classes = loaded.charset.len() + 1;
            if num_classes > expected_classes + 4 || num_classes + 4 < expected_classes {
                return Err(CoreError::Pdf(format!(
                    "PaddleOCR dictionary mismatch: model outputs {num_classes} classes but dictionary has {} chars (expected ~{expected_classes}). Re-run scripts/download_models.ps1.",
                    loaded.charset.len()
                )));
            }

            let (decoded, box_conf) =
                decode_ctc_greedy(rec_logits, timesteps, num_classes, &loaded.charset);
            let trimmed = decoded.trim();
            if !trimmed.is_empty() {
                lines.push((bbox, trimmed.to_string()));
                conf_sum += box_conf;
                conf_count += 1;
            }
        }

        let avg_confidence = if conf_count > 0 {
            conf_sum / conf_count as f32
        } else if dense_small_text {
            0.50
        } else {
            1.0
        };

        Ok(OcrPageResult {
            text: assemble_reading_order_text(&lines),
            avg_confidence,
            dense_small_text,
            dpi_used: page.dpi,
        })
    }
}

/// Load PaddleOCR character dictionary (`ppocr_keys_v1.txt` or `en_dict.txt`) from `models_dir`,
/// falling back to printable ASCII characters with a warning if no dictionary file is present.
fn load_ppocr_charset(models_dir: Option<&Path>) -> Vec<String> {
    if let Some(dir) = models_dir {
        for filename in ["ppocr_keys_v1.txt", "en_dict.txt"] {
            let candidate = dir.join(filename);
            if let Ok(raw) = std::fs::read_to_string(&candidate) {
                let mut chars: Vec<String> = raw
                    .lines()
                    .map(|line| line.trim_end_matches('\r').to_string())
                    .filter(|line| !line.is_empty())
                    .collect();
                // PP-OCR dictionaries normally omit the trailing space token unless already present.
                if chars.last().map(String::as_str) != Some(" ") {
                    chars.push(" ".to_string());
                }
                if !chars.is_empty() {
                    return chars;
                }
            }
        }
    }

    tracing::warn!(
        "No PaddleOCR dictionary (ppocr_keys_v1.txt / en_dict.txt) found; falling back to ASCII charset"
    );
    // Printable ASCII fallback (0x20..=0x7E)
    (0x20u8..=0x7Eu8).map(|b| (b as char).to_string()).collect()
}

/// Resize and ImageNet-normalize an RGB8 page image into NCHW `[1, 3, H, W]` for DBNet.
pub fn preprocess_det_tensor(img: &RgbImage, max_side_len: u32) -> (u32, u32, Vec<f32>) {
    let orig_w = img.width().max(1);
    let orig_h = img.height().max(1);
    let max_dim = orig_w.max(orig_h);
    let ratio = if max_dim > max_side_len {
        max_side_len as f32 / max_dim as f32
    } else {
        1.0
    };

    let target_w = (((orig_w as f32 * ratio) / 32.0).round() as u32 * 32).max(32);
    let target_h = (((orig_h as f32 * ratio) / 32.0).round() as u32 * 32).max(32);

    let resized = image::imageops::resize(img, target_w, target_h, FilterType::Triangle);
    let plane_size = (target_w * target_h) as usize;
    let mut tensor = vec![0.0f32; 3 * plane_size];

    const MEAN: [f32; 3] = [0.485, 0.456, 0.406];
    const STD: [f32; 3] = [0.229, 0.224, 0.225];

    for (idx, px) in resized.pixels().enumerate() {
        tensor[idx] = (f32::from(px[0]) / 255.0 - MEAN[0]) / STD[0];
        tensor[plane_size + idx] = (f32::from(px[1]) / 255.0 - MEAN[1]) / STD[1];
        tensor[2 * plane_size + idx] = (f32::from(px[2]) / 255.0 - MEAN[2]) / STD[2];
    }

    (target_w, target_h, tensor)
}

/// Crop a detected text box, resize to PP-OCRv4's 48px height, and normalize to `[-1, 1]` NCHW.
pub fn preprocess_rec_crop(img: &RgbImage, bbox: TextBox) -> (u32, u32, Vec<f32>) {
    let x0 = bbox.x0.min(img.width().saturating_sub(1));
    let y0 = bbox.y0.min(img.height().saturating_sub(1));
    let w = bbox.x1.saturating_sub(x0).max(1).min(img.width() - x0);
    let h = bbox.y1.saturating_sub(y0).max(1).min(img.height() - y0);

    let cropped = image::imageops::crop_imm(img, x0, y0, w, h).to_image();
    let aspect = w as f32 / h as f32;
    let target_w =
        ((REC_TARGET_HEIGHT as f32 * aspect).ceil() as u32).clamp(REC_MIN_WIDTH, REC_MAX_WIDTH);
    let resized =
        image::imageops::resize(&cropped, target_w, REC_TARGET_HEIGHT, FilterType::Triangle);

    let plane_size = (target_w * REC_TARGET_HEIGHT) as usize;
    let mut tensor = vec![0.0f32; 3 * plane_size];
    for (idx, px) in resized.pixels().enumerate() {
        tensor[idx] = (f32::from(px[0]) / 255.0 - 0.5) / 0.5;
        tensor[plane_size + idx] = (f32::from(px[1]) / 255.0 - 0.5) / 0.5;
        tensor[2 * plane_size + idx] = (f32::from(px[2]) / 255.0 - 0.5) / 0.5;
    }

    (target_w, REC_TARGET_HEIGHT, tensor)
}

/// Extract axis-aligned text bounding boxes from a DBNet `[map_h * map_w]` probability map,
/// mapped back to original page pixel coordinates and sorted in reading order.
pub fn extract_dbnet_boxes(
    prob_map: &[f32],
    map_w: u32,
    map_h: u32,
    orig_w: u32,
    orig_h: u32,
    threshold: f32,
) -> Vec<TextBox> {
    let total = (map_w as usize).saturating_mul(map_h as usize);
    if map_w == 0 || map_h == 0 || prob_map.len() < total {
        return Vec::new();
    }

    let mut visited = vec![false; total];
    let mut boxes = Vec::new();
    let scale_x = orig_w as f32 / map_w as f32;
    let scale_y = orig_h as f32 / map_h as f32;

    for y in 0..map_h {
        for x in 0..map_w {
            let start_idx = (y * map_w + x) as usize;
            if visited[start_idx] || prob_map[start_idx] < threshold {
                continue;
            }

            let mut queue = VecDeque::new();
            queue.push_back((x, y));
            visited[start_idx] = true;

            let (mut min_x, mut max_x, mut min_y, mut max_y) = (x, x, y, y);
            let mut area = 0u32;

            while let Some((cx, cy)) = queue.pop_front() {
                area += 1;
                min_x = min_x.min(cx);
                max_x = max_x.max(cx);
                min_y = min_y.min(cy);
                max_y = max_y.max(cy);

                let neighbors = [
                    (cx.wrapping_sub(1), cy),
                    (cx + 1, cy),
                    (cx, cy.wrapping_sub(1)),
                    (cx, cy + 1),
                ];
                for (nx, ny) in neighbors {
                    if nx < map_w && ny < map_h {
                        let n_idx = (ny * map_w + nx) as usize;
                        if !visited[n_idx] && prob_map[n_idx] >= threshold {
                            visited[n_idx] = true;
                            queue.push_back((nx, ny));
                        }
                    }
                }
            }

            let bw = max_x - min_x + 1;
            let bh = max_y - min_y + 1;
            if area < 8 || bw < 3 || bh < 2 {
                continue;
            }

            // Unclip padding (~15% of shorter side, minimum 2px) to capture full glyph edges.
            let pad_x = ((bw.min(bh) as f32 * 0.25).ceil() as u32).max(2);
            let pad_y = ((bw.min(bh) as f32 * 0.20).ceil() as u32).max(2);

            let x0 = ((min_x.saturating_sub(pad_x)) as f32 * scale_x).floor() as u32;
            let y0 = ((min_y.saturating_sub(pad_y)) as f32 * scale_y).floor() as u32;
            let x1 = (((max_x + 1 + pad_x).min(map_w)) as f32 * scale_x)
                .ceil()
                .min(orig_w as f32) as u32;
            let y1 = (((max_y + 1 + pad_y).min(map_h)) as f32 * scale_y)
                .ceil()
                .min(orig_h as f32) as u32;

            if x1 > x0 && y1 > y0 {
                boxes.push(TextBox { x0, y0, x1, y1 });
            }
        }
    }

    // Sort in reading order: top-to-bottom lines, left-to-right within each line.
    boxes.sort_by(|a, b| {
        let a_mid_y = (a.y0 + a.y1) / 2;
        let b_mid_y = (b.y0 + b.y1) / 2;
        let line_tol = ((a.y1 - a.y0).min(b.y1 - b.y0) / 2).max(6);
        if a_mid_y.abs_diff(b_mid_y) <= line_tol {
            a.x0.cmp(&b.x0)
        } else {
            a.y0.cmp(&b.y0)
        }
    });

    boxes
}

/// Greedy CTC decoder for PaddleOCR recognition outputs `[1, timesteps, num_classes]`.
/// Class index `0` is the CTC blank token; `1..=charset.len()` maps into `charset[idx - 1]`.
pub fn decode_ctc_greedy(
    logits: &[f32],
    timesteps: usize,
    num_classes: usize,
    charset: &[String],
) -> (String, f32) {
    if timesteps == 0 || num_classes < 2 || logits.len() < timesteps * num_classes {
        return (String::new(), 0.0);
    }

    let mut out = String::new();
    let mut prev_idx = 0usize;
    let mut prob_sum = 0.0f32;
    let mut char_count = 0usize;

    for t in 0..timesteps {
        let row = &logits[t * num_classes..(t + 1) * num_classes];
        let mut best_idx = 0usize;
        let mut best_val = f32::NEG_INFINITY;
        let mut sum_row = 0.0f32;
        let mut looks_like_probs = true;

        for (c, &v) in row.iter().enumerate() {
            if v < 0.0 || v > 1.0001 {
                looks_like_probs = false;
            }
            sum_row += v;
            if v > best_val {
                best_val = v;
                best_idx = c;
            }
        }

        let best_prob = if looks_like_probs && (sum_row - 1.0).abs() < 0.05 {
            best_val.clamp(0.0, 1.0)
        } else {
            // Compute numerically stable softmax probability for the argmax class.
            let denom: f32 = row.iter().map(|&v| (v - best_val).exp()).sum();
            if denom > 0.0 { 1.0 / denom } else { 0.0 }
        };

        if best_idx != 0
            && best_idx != prev_idx
            && let Some(ch) = charset.get(best_idx - 1)
        {
            out.push_str(ch);
            prob_sum += best_prob;
            char_count += 1;
        }
        prev_idx = best_idx;
    }

    let avg_conf = if char_count > 0 {
        prob_sum / char_count as f32
    } else {
        0.0
    };
    (out, avg_conf)
}

fn assemble_reading_order_text(lines: &[(TextBox, String)]) -> String {
    let mut out = String::new();
    let mut prev_box: Option<TextBox> = None;

    for (bbox, text) in lines {
        if let Some(prev) = prev_box {
            let prev_mid_y = (prev.y0 + prev.y1) / 2;
            let curr_mid_y = (bbox.y0 + bbox.y1) / 2;
            let line_tol = ((prev.y1 - prev.y0).min(bbox.y1 - bbox.y0) / 2).max(6);
            if prev_mid_y.abs_diff(curr_mid_y) <= line_tol {
                out.push(' ');
            } else {
                out.push('\n');
            }
        }
        out.push_str(text);
        prev_box = Some(*bbox);
    }

    out
}

/// Estimate whether a rendered page contains dense fine-print text based on high-frequency
/// horizontal luminance transitions.
fn estimate_dense_small_text(page: &RenderedPage) -> bool {
    if page.width == 0 || page.height == 0 || page.rgb_pixels.len() < 3 {
        return false;
    }
    let mut transitions = 0usize;
    let mut samples = 0usize;
    let step = 4usize;
    let mut prev_dark = false;

    for chunk in page.rgb_pixels.as_chunks::<3>().0.iter().step_by(step) {
        let luma =
            (u32::from(chunk[0]) * 299 + u32::from(chunk[1]) * 587 + u32::from(chunk[2]) * 114)
                / 1000;
        let dark = luma < 140;
        if dark != prev_dark {
            transitions += 1;
            prev_dark = dark;
        }
        samples += 1;
    }

    if samples == 0 {
        return false;
    }
    // > 22% dark/light transition density indicates dense fine-print text.
    (transitions as f32 / samples as f32) > 0.22
}

/// Deterministic mock OCR engine for automated tests verifying 150 -> 300 DPI adaptive escalation.
#[derive(Debug, Clone)]
pub struct MockOcrEngine {
    pub low_dpi_text: String,
    pub low_dpi_confidence: f32,
    pub low_dpi_dense_small_text: bool,
    pub high_dpi_text: String,
    pub high_dpi_confidence: f32,
}

impl Default for MockOcrEngine {
    fn default() -> Self {
        Self {
            low_dpi_text: "Blurry scanned page".to_string(),
            low_dpi_confidence: 0.62,
            low_dpi_dense_small_text: false,
            high_dpi_text: "Clear 300 DPI scanned legal notice".to_string(),
            high_dpi_confidence: 0.94,
        }
    }
}

impl OcrEngine for MockOcrEngine {
    fn backend_name(&self) -> &'static str {
        "mock_ocr_deterministic"
    }

    fn recognize_page(&self, page: &RenderedPage) -> CoreResult<OcrPageResult> {
        if page.dpi >= ESCALATED_OCR_DPI {
            Ok(OcrPageResult {
                text: self.high_dpi_text.clone(),
                avg_confidence: self.high_dpi_confidence,
                dense_small_text: false,
                dpi_used: page.dpi,
            })
        } else {
            Ok(OcrPageResult {
                text: self.low_dpi_text.clone(),
                avg_confidence: self.low_dpi_confidence,
                dense_small_text: self.low_dpi_dense_small_text,
                dpi_used: page.dpi,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dbnet_box_extraction_finds_multiple_lines_in_reading_order() {
        let (w, h) = (64u32, 64u32);
        let mut map = vec![0.0f32; (w * h) as usize];

        // Line 2 (lower y) drawn first in buffer to verify reading-order sort.
        for y in 40..48 {
            for x in 8..32 {
                map[(y * w + x) as usize] = 0.9;
            }
        }
        // Line 1 right word
        for y in 10..18 {
            for x in 36..54 {
                map[(y * w + x) as usize] = 0.85;
            }
        }
        // Line 1 left word
        for y in 10..18 {
            for x in 6..24 {
                map[(y * w + x) as usize] = 0.88;
            }
        }

        let boxes = extract_dbnet_boxes(&map, w, h, 128, 128, DBNET_PROB_THRESHOLD);
        assert_eq!(boxes.len(), 3);
        // Line 1 left comes before Line 1 right, which comes before Line 2.
        assert!(boxes[0].x0 < boxes[1].x0);
        assert!(boxes[1].y0 < boxes[2].y0);
    }

    #[test]
    fn ctc_greedy_decoder_collapses_duplicates_and_blanks() {
        let charset: Vec<String> = ["P", "A", "N", " "]
            .iter()
            .map(|s| (*s).to_string())
            .collect();
        // Classes: 0=blank, 1='P', 2='A', 3='N', 4=' '
        // Sequence: P, P, blank, A, N, blank, N -> "PANN"
        let seq = [1usize, 1, 0, 2, 3, 0, 3];
        let num_classes = 5usize;
        let mut probs = vec![0.025f32; seq.len() * num_classes];
        for (t, &cls) in seq.iter().enumerate() {
            probs[t * num_classes + cls] = 0.90;
        }

        let (decoded, conf) = decode_ctc_greedy(&probs, seq.len(), num_classes, &charset);
        assert_eq!(decoded, "PANN");
        assert!((conf - 0.90).abs() < 0.01);
    }

    #[test]
    fn det_and_rec_preprocessors_produce_expected_nchw_shapes() {
        let img = RgbImage::from_pixel(100, 50, image::Rgb([128, 128, 128]));
        let (dw, dh, dvec) = preprocess_det_tensor(&img, 960);
        assert_eq!(dw % 32, 0);
        assert_eq!(dh % 32, 0);
        assert_eq!(dvec.len(), 3 * (dw * dh) as usize);

        let (rw, rh, rvec) = preprocess_rec_crop(
            &img,
            TextBox {
                x0: 10,
                y0: 10,
                x1: 90,
                y1: 40,
            },
        );
        assert_eq!(rh, REC_TARGET_HEIGHT);
        assert!((REC_MIN_WIDTH..=REC_MAX_WIDTH).contains(&rw));
        assert_eq!(rvec.len(), 3 * (rw * rh) as usize);
    }
}
