use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use ort::value::Tensor;
use regex::Regex;
use tokenizers::Tokenizer;

use crate::error::{CoreError, CoreResult};
use crate::paths::init_ort_environment;
use crate::pii::patterns::DetectedSpan;

/// Default natural-language entity labels matching `urchade/gliner_multi_pii-v1` training format.
/// Mapped to canonical vault entity types via [`map_gliner_label_to_entity_type`].
pub const DEFAULT_PII_LABELS: &[&str] = &[
    "person",
    "organization",
    "address",
    "location",
    "bank account number",
    "passport number",
    "tax identification number",
    "phone number",
    "credit card number",
    "national id number",
];

/// Map a GLiNER prompt label (or legacy uppercase label) to a canonical vault entity type.
pub fn map_gliner_label_to_entity_type(label: &str) -> String {
    match label.trim().to_lowercase().as_str() {
        "person" => "PERSON",
        "organization" | "org" | "company" | "company name" => "ORG",
        "address" => "ADDRESS",
        "location" => "LOCATION",
        "bank account number" | "bank_account" | "account number" => "BANK_ACCOUNT",
        "passport number" | "passport" | "passport_number" => "PASSPORT",
        "tax identification number" | "tax_id" | "tax id" => "TAX_ID",
        "phone number" | "mobile phone number" | "landline phone number" | "phone" => "PHONE",
        "credit card number" | "credit_card" => "CREDIT_CARD",
        "national id number" | "identity card number" | "national_id" => "NATIONAL_ID",
        "date of birth" | "dob" => "DOB",
        "email" | "email address" => "EMAIL",
        "ip address" | "ip" => "IP",
        "date" => "DATE",
        other => {
            let cleaned: String = other
                .to_uppercase()
                .chars()
                .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
                .collect();
            return cleaned.trim_matches('_').to_string();
        }
    }
    .to_string()
}

/// Maximum candidate entity width (in whitespace/punctuation-delimited words) evaluated by GLiNER.
pub const GLINER_MAX_SPAN_WIDTH: usize = 12;

/// Minimum sigmoid probability threshold for accepting a GLiNER ONNX entity span.
pub const GLINER_CONFIDENCE_THRESHOLD: f32 = 0.50;

/// Default GLiNER sequence length matching `urchade/gliner_multi_pii-v1/gliner_config.json`.
pub const GLINER_DEFAULT_MAX_SEQ_LEN: usize = 384;

/// Hard DeBERTa-v3 subword sequence limit (including `[CLS]`, label prompt, and trailing `[SEP]`).
pub const GLINER_MAX_SEQ_LEN: usize = 512;

/// Overlap (in words) between consecutive GLiNER sub-windows so boundary entities are never missed.
const GLINER_WINDOW_OVERLAP_WORDS: usize = 24;

/// Subset of `gliner_config.json` loaded optionally alongside `tokenizer.json`.
#[derive(Debug, Clone, serde::Deserialize)]
struct GlinerModelConfig {
    #[serde(default)]
    max_len: Option<usize>,
    #[serde(default)]
    max_width: Option<usize>,
    #[serde(default)]
    ent_token: Option<String>,
    #[serde(default)]
    sep_token: Option<String>,
}

/// Abstraction over NER backends so production ONNX GLiNER and deterministic test mocks
/// share the exact same pipeline contract.
pub trait NerEngine: Send + Sync {
    fn backend_name(&self) -> &'static str;
    fn detect_entities(&self, text: &str, labels: &[&str]) -> CoreResult<Vec<DetectedSpan>>;
}

/// Word slice extracted from input text with exact UTF-8 byte offsets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WordSpan<'a> {
    pub text: &'a str,
    pub start: usize,
    pub end: usize,
}

/// Prepared GLiNER ONNX input tensors for a single span-mode forward pass.
#[derive(Debug, Clone)]
pub struct GlinerEncodedInputs {
    pub input_ids: Vec<i64>,
    pub attention_mask: Vec<i64>,
    pub words_mask: Vec<i64>,
    pub text_lengths: Vec<i64>,
    pub span_idx: Vec<i64>,
    pub span_mask: Vec<bool>,
    pub seq_len: usize,
    pub num_words: usize,
    pub max_width: usize,
}

struct LoadedGliner {
    session: ort::session::Session,
    tokenizer: Tokenizer,
    cls_id: i64,
    sep_id: i64,
    ent_id: i64,
    prompt_sep_id: i64,
    max_seq_len: usize,
    max_width: usize,
}

/// ONNX Runtime v2 (`ort`) INT8 GLiNER engine (`gliner_multi_pii-v1`) supporting CPU
/// and optional DirectML execution provider on Windows 11.
pub struct OnnxGlinerEngine {
    model_path: PathBuf,
    runtime: Mutex<Option<LoadedGliner>>,
    directml_active: bool,
    fallback: MockNerEngine,
}

impl OnnxGlinerEngine {
    /// Construct an ONNX GLiNER engine pointing to `model_path`.
    /// Requires both `gliner_multi_pii_int8.onnx` and a sibling `tokenizer.json` exported by
    /// `scripts/export_models.py` (or downloaded by `scripts/download_models.ps1`). If either file
    /// or the ONNX Runtime shared library is absent, degrades cleanly to the heuristic engine.
    pub fn try_load(model_path: &Path, use_directml: bool) -> Self {
        let tokenizer_path = model_path
            .parent()
            .map(|p| p.join("tokenizer.json"))
            .unwrap_or_else(|| PathBuf::from("tokenizer.json"));

        let (loaded, directml_active) = if model_path.exists() && tokenizer_path.exists() {
            match Self::build_runtime(model_path, &tokenizer_path, use_directml) {
                Ok((rt, dml)) => (Some(rt), dml),
                Err(err) => {
                    tracing::warn!("GLiNER ONNX unavailable, falling back to heuristics: {err}");
                    (None, false)
                }
            }
        } else {
            (None, false)
        };

        Self {
            model_path: model_path.to_path_buf(),
            runtime: Mutex::new(loaded),
            directml_active,
            fallback: MockNerEngine::default(),
        }
    }

    fn build_runtime(
        model_path: &Path,
        tokenizer_path: &Path,
        use_directml: bool,
    ) -> CoreResult<(LoadedGliner, bool)> {
        let tokenizer = Tokenizer::from_file(tokenizer_path)
            .map_err(|e| CoreError::Pii(format!("Failed to load GLiNER tokenizer.json: {e}")))?;

        let cfg = model_path
            .parent()
            .map(|p| p.join("gliner_config.json"))
            .filter(|p| p.exists())
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|raw| serde_json::from_str::<GlinerModelConfig>(&raw).ok());

        let max_seq_len = cfg
            .as_ref()
            .and_then(|c| c.max_len)
            .unwrap_or(GLINER_DEFAULT_MAX_SEQ_LEN)
            .clamp(64, GLINER_MAX_SEQ_LEN);
        let max_width = cfg
            .as_ref()
            .and_then(|c| c.max_width)
            .unwrap_or(GLINER_MAX_SPAN_WIDTH)
            .clamp(1, 24);
        let ent_token_name = cfg
            .as_ref()
            .and_then(|c| c.ent_token.as_deref())
            .unwrap_or("<<ENT>>");
        let sep_token_name = cfg
            .as_ref()
            .and_then(|c| c.sep_token.as_deref())
            .unwrap_or("<<SEP>>");

        let model_dirs: Vec<&Path> = model_path.parent().into_iter().collect();
        let env = init_ort_environment("legal_privacy_shield_gliner", &model_dirs)
            .map_err(CoreError::Pii)?;

        #[allow(unused_variables)]
        let (mut builder, directml_active) = Self::configure_session_builder(&env, use_directml)?;

        let session = builder
            .commit_from_file(model_path)
            .map_err(|e| CoreError::Pii(format!("Failed to load GLiNER ONNX model: {e}")))?;

        let cls_id = resolve_special_token_id(&tokenizer, &["[CLS]", "<s>"], 1);
        let sep_id = resolve_special_token_id(&tokenizer, &["[SEP]", "</s>"], 2);
        let ent_id = resolve_special_token_id(&tokenizer, &[ent_token_name, "<<ENT>>"], cls_id);
        let prompt_sep_id =
            resolve_special_token_id(&tokenizer, &[sep_token_name, "<<SEP>>"], sep_id);

        Ok((
            LoadedGliner {
                session,
                tokenizer,
                cls_id,
                sep_id,
                ent_id,
                prompt_sep_id,
                max_seq_len,
                max_width,
            },
            directml_active,
        ))
    }

    fn configure_session_builder(
        env: &ort::environment::Environment,
        use_directml: bool,
    ) -> CoreResult<(ort::session::builder::SessionBuilder, bool)> {
        let builder = ort::session::Session::builder(env).map_err(|e| {
            CoreError::Pii(format!("Failed to initialize ORT session builder: {e}"))
        })?;

        #[cfg(windows)]
        if use_directml {
            match builder.with_execution_providers([ort::ep::DirectML::default().build()]) {
                Ok(dml_builder) => return Ok((dml_builder, true)),
                Err(err) => {
                    tracing::warn!(
                        "DirectML EP unavailable, falling back to CPU execution provider: {err}"
                    );
                    let cpu_builder = ort::session::Session::builder(env).map_err(|e| {
                        CoreError::Pii(format!(
                            "Failed to initialize fallback CPU ORT session builder: {e}"
                        ))
                    })?;
                    return Ok((cpu_builder, false));
                }
            }
        }

        let _ = use_directml;
        Ok((builder, false))
    }

    pub fn is_onnx_loaded(&self) -> bool {
        self.runtime
            .lock()
            .map(|guard| guard.is_some())
            .unwrap_or(false)
    }

    pub fn is_directml_active(&self) -> bool {
        self.directml_active
    }

    pub fn model_path(&self) -> &Path {
        &self.model_path
    }
}

impl NerEngine for OnnxGlinerEngine {
    fn backend_name(&self) -> &'static str {
        if self.is_onnx_loaded() {
            if self.directml_active {
                "gliner_onnx_int8_directml"
            } else {
                "gliner_onnx_int8_cpu"
            }
        } else {
            "gliner_heuristic_fallback"
        }
    }

    fn detect_entities(&self, text: &str, labels: &[&str]) -> CoreResult<Vec<DetectedSpan>> {
        // Always include deterministic Indian legal heuristics (honorific PERSON, legal ORG,
        // Indian postal ADDRESS); PiiPipeline resolves overlaps by confidence then span length.
        let mut spans = self.fallback.detect_entities(text, labels)?;

        let mut guard = self
            .runtime
            .lock()
            .map_err(|_| CoreError::Pii("GLiNER session mutex poisoned".into()))?;
        let Some(rt) = guard.as_mut() else {
            return Ok(spans);
        };

        if text.trim().is_empty() || labels.is_empty() {
            return Ok(spans);
        }

        let words = split_words_with_offsets(text);
        if words.is_empty() {
            return Ok(spans);
        }

        // Slide overlapping subword-bounded windows across ALL words so nothing is silently dropped.
        let mut start_idx = 0usize;
        while start_idx < words.len() {
            let window_words = &words[start_idx..];
            let encoded = encode_gliner_inputs_with_limit(
                &rt.tokenizer,
                window_words,
                labels,
                rt.cls_id,
                rt.sep_id,
                rt.ent_id,
                rt.prompt_sep_id,
                rt.max_width,
                rt.max_seq_len,
            )?;

            if encoded.num_words == 0 {
                // Single word exceeded budget; advance by 1 to avoid infinite loop.
                start_idx += 1;
                continue;
            }

            let num_spans = encoded.num_words * encoded.max_width;
            let input_ids = Tensor::from_array(([1usize, encoded.seq_len], encoded.input_ids))
                .map_err(|e| CoreError::Pii(format!("GLiNER input_ids tensor error: {e}")))?;
            let attention_mask =
                Tensor::from_array(([1usize, encoded.seq_len], encoded.attention_mask)).map_err(
                    |e| CoreError::Pii(format!("GLiNER attention_mask tensor error: {e}")),
                )?;
            let words_mask = Tensor::from_array(([1usize, encoded.seq_len], encoded.words_mask))
                .map_err(|e| CoreError::Pii(format!("GLiNER words_mask tensor error: {e}")))?;
            let text_lengths = Tensor::from_array(([1usize, 1usize], encoded.text_lengths))
                .map_err(|e| CoreError::Pii(format!("GLiNER text_lengths tensor error: {e}")))?;
            let span_idx = Tensor::from_array(([1usize, num_spans, 2usize], encoded.span_idx))
                .map_err(|e| CoreError::Pii(format!("GLiNER span_idx tensor error: {e}")))?;
            let span_mask = Tensor::from_array(([1usize, num_spans], encoded.span_mask))
                .map_err(|e| CoreError::Pii(format!("GLiNER span_mask tensor error: {e}")))?;

            let outputs = rt
                .session
                .run(ort::inputs![
                    "input_ids" => input_ids,
                    "attention_mask" => attention_mask,
                    "words_mask" => words_mask,
                    "text_lengths" => text_lengths,
                    "span_idx" => span_idx,
                    "span_mask" => span_mask,
                ])
                .map_err(|e| CoreError::Pii(format!("GLiNER ONNX inference failed: {e}")))?;

            let logits_val = if let Some(val) = outputs.get("logits") {
                val
            } else if outputs.len() > 0 {
                &outputs[0]
            } else {
                return Err(CoreError::Pii(
                    "GLiNER ONNX session returned no output tensors".into(),
                ));
            };
            let (shape, logits) = logits_val
                .try_extract_tensor::<f32>()
                .map_err(|e| CoreError::Pii(format!("GLiNER logits extraction failed: {e}")))?;

            let dims: Vec<usize> = shape.iter().map(|&d| d.max(0) as usize).collect();
            let onnx_spans = decode_gliner_logits(
                text,
                &window_words[..encoded.num_words],
                labels,
                logits,
                &dims,
                GLINER_CONFIDENCE_THRESHOLD,
            )?;
            spans.extend(onnx_spans);

            if start_idx + encoded.num_words >= words.len() {
                break;
            }
            let step = encoded
                .num_words
                .saturating_sub(GLINER_WINDOW_OVERLAP_WORDS)
                .max(1);
            start_idx += step;
        }

        Ok(spans)
    }
}

fn resolve_special_token_id(tokenizer: &Tokenizer, candidates: &[&str], default_id: i64) -> i64 {
    for tok in candidates {
        if let Some(id) = tokenizer.token_to_id(tok) {
            return i64::from(id);
        }
    }
    default_id
}

static RE_GLINER_WORD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\w+(?:[-_]\w+)*|\S").expect("valid GLiNER word regex"));

/// Split text into GLiNER word tokens while preserving exact UTF-8 byte `(start, end)` offsets.
pub fn split_words_with_offsets(text: &str) -> Vec<WordSpan<'_>> {
    RE_GLINER_WORD
        .find_iter(text)
        .map(|m| WordSpan {
            text: m.as_str(),
            start: m.start(),
            end: m.end(),
        })
        .collect()
}

/// Build the 6 span-mode ONNX input tensors expected by `gliner_multi_pii-v1`, enforcing `GLINER_MAX_SEQ_LEN`.
#[allow(clippy::too_many_arguments)]
pub fn encode_gliner_inputs(
    tokenizer: &Tokenizer,
    words: &[WordSpan<'_>],
    labels: &[&str],
    cls_id: i64,
    sep_id: i64,
    ent_id: i64,
    prompt_sep_id: i64,
    max_width: usize,
) -> CoreResult<GlinerEncodedInputs> {
    encode_gliner_inputs_with_limit(
        tokenizer,
        words,
        labels,
        cls_id,
        sep_id,
        ent_id,
        prompt_sep_id,
        max_width,
        GLINER_MAX_SEQ_LEN,
    )
}

/// Build the 6 span-mode ONNX input tensors capped at an explicit `max_seq_len`.
#[allow(clippy::too_many_arguments)]
pub fn encode_gliner_inputs_with_limit(
    tokenizer: &Tokenizer,
    words: &[WordSpan<'_>],
    labels: &[&str],
    cls_id: i64,
    sep_id: i64,
    ent_id: i64,
    prompt_sep_id: i64,
    max_width: usize,
    max_seq_len: usize,
) -> CoreResult<GlinerEncodedInputs> {
    let mut input_ids = Vec::with_capacity(words.len() * 2 + labels.len() * 4 + 8);
    let mut words_mask = Vec::with_capacity(words.len() * 2 + labels.len() * 4 + 8);

    // Prompt header: [CLS] <<ENT>> label_1 <<ENT>> label_2 ... <<SEP>>
    input_ids.push(cls_id);
    words_mask.push(0);

    for label in labels {
        input_ids.push(ent_id);
        words_mask.push(0);
        let enc = tokenizer
            .encode(*label, false)
            .map_err(|e| CoreError::Pii(format!("GLiNER label tokenization failed: {e}")))?;
        for &id in enc.get_ids() {
            input_ids.push(i64::from(id));
            words_mask.push(0);
        }
    }

    input_ids.push(prompt_sep_id);
    words_mask.push(0);

    // Reserve 1 slot for trailing [SEP] so total subword length never exceeds max_seq_len.
    let max_body_len = max_seq_len.min(GLINER_MAX_SEQ_LEN).saturating_sub(1);
    if input_ids.len() > max_body_len {
        input_ids.truncate(max_body_len);
        words_mask.truncate(max_body_len);
    }

    // Body words: mark first subword of each word with 1-based word index; continuations with 0.
    let mut num_words = 0usize;
    for (idx, word) in words.iter().enumerate() {
        let enc = tokenizer
            .encode(word.text, false)
            .map_err(|e| CoreError::Pii(format!("GLiNER word tokenization failed: {e}")))?;
        let ids = enc.get_ids();
        if ids.is_empty() {
            num_words = idx + 1;
            continue;
        }
        if input_ids.len() + ids.len() > max_body_len {
            break;
        }
        for (sub_idx, &id) in ids.iter().enumerate() {
            input_ids.push(i64::from(id));
            words_mask.push(if sub_idx == 0 { (idx + 1) as i64 } else { 0 });
        }
        num_words = idx + 1;
    }

    input_ids.push(sep_id);
    words_mask.push(0);

    let seq_len = input_ids.len();
    let attention_mask = vec![1i64; seq_len];
    let (span_idx, span_mask) = build_gliner_span_tensors(num_words, max_width);

    Ok(GlinerEncodedInputs {
        input_ids,
        attention_mask,
        words_mask,
        text_lengths: vec![num_words as i64],
        span_idx,
        span_mask,
        seq_len,
        num_words,
        max_width,
    })
}

/// Build `span_idx` (`[num_words * max_width, 2]`) and `span_mask` (`[num_words * max_width]`)
/// for GLiNER span-mode inference.
pub fn build_gliner_span_tensors(num_words: usize, max_width: usize) -> (Vec<i64>, Vec<bool>) {
    let total = num_words * max_width;
    let mut span_idx = Vec::with_capacity(total * 2);
    let mut span_mask = Vec::with_capacity(total);

    for start in 0..num_words {
        for width in 0..max_width {
            let end = start + width;
            if end < num_words {
                span_idx.push(start as i64);
                span_idx.push(end as i64);
                span_mask.push(true);
            } else {
                span_idx.push(0);
                span_idx.push(0);
                span_mask.push(false);
            }
        }
    }

    (span_idx, span_mask)
}

/// Decode GLiNER `[1, num_words, max_width, num_labels]` logits into [`DetectedSpan`]s.
pub fn decode_gliner_logits(
    text: &str,
    words: &[WordSpan<'_>],
    labels: &[&str],
    logits: &[f32],
    shape: &[usize],
    threshold: f32,
) -> CoreResult<Vec<DetectedSpan>> {
    if shape.len() != 4 || shape[0] != 1 {
        return Err(CoreError::Pii(format!(
            "Unexpected GLiNER logits shape {shape:?} (expected [1, num_words, max_width, num_labels])"
        )));
    }

    let num_words = shape[1].min(words.len());
    let max_width = shape[2];
    let num_labels = shape[3].min(labels.len());
    let expected_len = shape[1] * max_width * shape[3];
    if logits.len() < expected_len {
        return Err(CoreError::Pii(format!(
            "GLiNER logits buffer length {} smaller than shape {shape:?}",
            logits.len()
        )));
    }

    let mut out = Vec::new();
    for start_w in 0..num_words {
        for width in 0..max_width {
            let end_w = start_w + width;
            if end_w >= num_words {
                continue;
            }
            let base = (start_w * max_width + width) * shape[3];
            let mut best_label = None;
            let mut best_score = threshold;
            for label_idx in 0..num_labels {
                let score = sigmoid(logits[base + label_idx]);
                if score >= best_score {
                    best_score = score;
                    best_label = Some(labels[label_idx]);
                }
            }
            if let Some(raw_label) = best_label {
                let byte_start = words[start_w].start;
                let byte_end = words[end_w].end;
                if byte_start < byte_end && byte_end <= text.len() {
                    out.push(DetectedSpan {
                        start: byte_start,
                        end: byte_end,
                        entity_type: map_gliner_label_to_entity_type(raw_label),
                        text: text[byte_start..byte_end].to_string(),
                        confidence: best_score,
                        source: "gliner_onnx".to_string(),
                    });
                }
            }
        }
    }

    Ok(out)
}

#[inline]
fn sigmoid(x: f32) -> f32 {
    1.0 / (1.0 + (-x).exp())
}

static RE_HONORIFIC_PERSON: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"\b(?:Mr|Mrs|Ms|Dr|Adv|Advocate|Justice|Shri|Smt)\.?\s+([A-Z][a-zA-Z.'\-]+(?:\s+[A-Z][a-zA-Z.'\-]+){1,2})\b",
    )
    .expect("valid honorific person regex")
});

static RE_LEGAL_ORG: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"\b([A-Z][A-Za-z0-9&.'\-]+(?:\s+[A-Z][A-Za-z0-9&.'\-]+){0,4}\s+(?:LLP\b|Pvt\.?\s*Ltd\.?|Private\s+Limited\b|Limited\b|Ltd\.?|Inc\.?|Corp\.?|Corporation\b|Associates\b|Chambers\b|Partners\b|Holdings\b|Technologies\b|Bank\b))",
    )
    .expect("valid legal org regex")
});

static RE_ADDRESS_LINE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"\b(?:Flat|Plot|House|Suite|Office|Floor)\s*(?:No\.?\s*)?[A-Za-z0-9/\-]+,\s*[A-Za-z0-9\s,.\-]+?\b[1-9][0-9]{5}\b",
    )
    .expect("valid Indian address regex")
});

/// Deterministic NER engine used in automated unit/integration tests and as a zero-model
/// fallback. Supports custom injected fixtures in addition to honorific `PERSON`, legal `ORG`,
/// and Indian postal `ADDRESS` detection.
#[derive(Debug, Clone, Default)]
pub struct MockNerEngine {
    /// Optional explicit `(literal_substring, entity_type, confidence)` fixtures for tests.
    pub custom_entities: Vec<(String, String, f32)>,
}

impl MockNerEngine {
    pub fn with_entities(entities: Vec<(String, String, f32)>) -> Self {
        Self {
            custom_entities: entities,
        }
    }
}

impl NerEngine for MockNerEngine {
    fn backend_name(&self) -> &'static str {
        "mock_ner_deterministic"
    }

    fn detect_entities(&self, text: &str, labels: &[&str]) -> CoreResult<Vec<DetectedSpan>> {
        let mut spans = Vec::new();
        let allow_person = labels
            .iter()
            .any(|l| map_gliner_label_to_entity_type(l) == "PERSON");
        let allow_org = labels
            .iter()
            .any(|l| map_gliner_label_to_entity_type(l) == "ORG");
        let allow_addr = labels
            .iter()
            .any(|l| map_gliner_label_to_entity_type(l) == "ADDRESS");

        for (literal, entity_type, confidence) in &self.custom_entities {
            if literal.is_empty() {
                continue;
            }
            let mut search_from = 0;
            while let Some(rel_idx) = text[search_from..].find(literal.as_str()) {
                let start = search_from + rel_idx;
                let end = start + literal.len();
                spans.push(DetectedSpan {
                    start,
                    end,
                    entity_type: entity_type.clone(),
                    text: literal.clone(),
                    confidence: *confidence,
                    source: "mock_ner".to_string(),
                });
                search_from = end;
            }
        }

        if allow_person {
            for caps in RE_HONORIFIC_PERSON.captures_iter(text) {
                if let Some(m) = caps.get(1) {
                    spans.push(DetectedSpan {
                        start: m.start(),
                        end: m.end(),
                        entity_type: "PERSON".to_string(),
                        text: m.as_str().to_string(),
                        confidence: 0.91,
                        source: "ner_honorific".to_string(),
                    });
                }
            }
        }

        if allow_org {
            for caps in RE_LEGAL_ORG.captures_iter(text) {
                if let Some(m) = caps.get(1) {
                    spans.push(DetectedSpan {
                        start: m.start(),
                        end: m.end(),
                        entity_type: "ORG".to_string(),
                        text: m.as_str().to_string(),
                        confidence: 0.89,
                        source: "ner_org".to_string(),
                    });
                }
            }
        }

        if allow_addr {
            for m in RE_ADDRESS_LINE.find_iter(text) {
                spans.push(DetectedSpan {
                    start: m.start(),
                    end: m.end(),
                    entity_type: "ADDRESS".to_string(),
                    text: m.as_str().to_string(),
                    confidence: 0.88,
                    source: "ner_address".to_string(),
                });
            }
        }

        Ok(spans)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gliner_word_splitting_and_span_tensors_preserve_offsets() {
        let text = "Client ₹5L: Rajesh Sharma, Apex-Infra";
        let words = split_words_with_offsets(text);
        let texts: Vec<&str> = words.iter().map(|w| w.text).collect();
        assert_eq!(
            texts,
            vec![
                "Client",
                "₹",
                "5L",
                ":",
                "Rajesh",
                "Sharma",
                ",",
                "Apex-Infra"
            ]
        );
        for w in &words {
            assert_eq!(&text[w.start..w.end], w.text);
        }

        let (span_idx, span_mask) = build_gliner_span_tensors(words.len(), 3);
        assert_eq!(span_mask.len(), words.len() * 3);
        assert_eq!(span_idx.len(), words.len() * 3 * 2);
        // First word (0) can form spans (0,0), (0,1), (0,2).
        assert!(span_mask[0] && span_mask[1] && span_mask[2]);
        // Last word (7) can only form span (7,7); width 1 and 2 are masked out.
        let last_base = (words.len() - 1) * 3;
        assert!(span_mask[last_base]);
        assert!(!span_mask[last_base + 1]);
        assert!(!span_mask[last_base + 2]);
    }

    #[test]
    fn gliner_logit_decoding_extracts_utf8_spans_with_sigmoid_scores() {
        let text = "Fee ₹500 for Rajesh Sharma at LexCorp.";
        let words = split_words_with_offsets(text);
        // words: ["Fee"(0), "₹"(1), "500"(2), "for"(3), "Rajesh"(4), "Sharma"(5), "at"(6), "LexCorp"(7), "."(8)]
        let labels = &["PERSON", "ORG"];
        let max_width = 4usize;
        let mut logits = vec![-10.0f32; words.len() * max_width * labels.len()];

        // Mark "Rajesh Sharma" (start=4, width=1 -> end=5) as PERSON (label 0) with high logit.
        logits[(4 * max_width + 1) * labels.len()] = 3.0;
        // Mark "LexCorp" (start=7, width=0 -> end=7) as ORG (label 1) with high logit.
        logits[(7 * max_width) * labels.len() + 1] = 2.5;

        let spans = decode_gliner_logits(
            text,
            &words,
            labels,
            &logits,
            &[1, words.len(), max_width, labels.len()],
            GLINER_CONFIDENCE_THRESHOLD,
        )
        .expect("decode logits");

        assert_eq!(spans.len(), 2);
        assert_eq!(spans[0].entity_type, "PERSON");
        assert_eq!(spans[0].text, "Rajesh Sharma");
        assert_eq!(&text[spans[0].start..spans[0].end], "Rajesh Sharma");
        assert_eq!(spans[0].source, "gliner_onnx");
        assert!(spans[0].confidence > 0.94);

        assert_eq!(spans[1].entity_type, "ORG");
        assert_eq!(spans[1].text, "LexCorp");
        assert_eq!(&text[spans[1].start..spans[1].end], "LexCorp");
    }

    #[test]
    fn gliner_encode_enforces_512_subword_token_cap() {
        use tokenizers::models::bpe::{BPE, Vocab};

        // Character-level vocab so each 6-char word expands to 6 subwords.
        let mut vocab = Vocab::new();
        vocab.insert("[UNK]".to_string(), 0);
        for (i, ch) in "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_"
            .chars()
            .enumerate()
        {
            vocab.insert(ch.to_string(), (i + 1) as u32);
        }
        let bpe = BPE::builder()
            .vocab_and_merges(vocab, vec![])
            .unk_token("[UNK]".to_string())
            .build()
            .expect("build BPE");
        let tokenizer = Tokenizer::new(bpe);

        // 200 words * 6 chars = 1200 subwords >> 512.
        let dense_text = std::iter::repeat_n("Clause", 200)
            .collect::<Vec<_>>()
            .join(" ");
        let words = split_words_with_offsets(&dense_text);
        assert_eq!(words.len(), 200);

        let encoded = encode_gliner_inputs(
            &tokenizer,
            &words,
            &["PERSON", "ORG"],
            1,
            2,
            128002,
            128003,
            GLINER_MAX_SPAN_WIDTH,
        )
        .expect("encode_gliner_inputs");

        assert!(
            encoded.seq_len <= GLINER_MAX_SEQ_LEN,
            "seq_len {} exceeded {}",
            encoded.seq_len,
            GLINER_MAX_SEQ_LEN
        );
        assert!(encoded.num_words > 0 && encoded.num_words < words.len());
        assert_eq!(encoded.text_lengths, vec![encoded.num_words as i64]);
        assert_eq!(
            encoded.span_mask.len(),
            encoded.num_words * GLINER_MAX_SPAN_WIDTH
        );
        assert_eq!(
            encoded.span_idx.len(),
            encoded.num_words * GLINER_MAX_SPAN_WIDTH * 2
        );
        assert_eq!(encoded.input_ids.last().copied(), Some(2));
        let max_word_idx = encoded.words_mask.iter().copied().max().unwrap_or(0);
        assert_eq!(max_word_idx, encoded.num_words as i64);
    }
}
