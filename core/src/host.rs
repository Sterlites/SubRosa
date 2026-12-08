use std::io::{Read, Write};
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;

use crate::crypto::{SecretString, load_or_create_vault_key, write_cloud_safe_clipboard};
use crate::error::{CoreError, CoreResult};
use crate::ipc::{
    ChunkReassembler, HandoffMode, HealthPayload, HostMessage, ProgressStage, RequestEnvelope,
    RequestPayload, ResponseEnvelope, ResponsePayload, StreamEvent, ThreadTurn, read_message_frame,
    write_message_frame,
};
use crate::pdf::{OcrEngine, PaddleOcrOnnxEngine, PdfExtractor};
use crate::pii::{NerEngine, OnnxGlinerEngine, PiiPipeline, VaultProfile};
use crate::vault::VaultDb;

/// Core Native Messaging host service coordinating Vault, PII Pipeline, PDF/OCR, and OS security.
pub struct HostService {
    vault: VaultDb,
    pipeline: PiiPipeline,
    pdf: PdfExtractor,
    started_at: Instant,
}

impl HostService {
    /// Initialize a production host rooted at `data_dir` and `models_dir`.
    pub fn open_default(data_dir: &Path, models_dir: &Path) -> CoreResult<Self> {
        std::fs::create_dir_all(data_dir)?;
        let key_path = data_dir.join(".vault_key.dpapi");
        let db_path = data_dir.join("vault.db");
        let profile_path = data_dir.join("vault_profile.json");

        let key = load_or_create_vault_key(&key_path)?;
        let vault = VaultDb::open(&db_path, key)?;
        let profile = VaultProfile::load_from_path(&profile_path)?;

        let gliner_path = models_dir.join("gliner_multi_pii_int8.onnx");
        let ner: Arc<dyn NerEngine> =
            Arc::new(OnnxGlinerEngine::try_load(&gliner_path, cfg!(windows)));
        let ocr: Arc<dyn OcrEngine> = Arc::new(PaddleOcrOnnxEngine::try_load(
            &models_dir.join("paddleocr_v4_det.onnx"),
            &models_dir.join("paddleocr_v4_rec.onnx"),
        ));

        Ok(Self {
            vault,
            pipeline: PiiPipeline::new(ner, profile),
            pdf: PdfExtractor::with_models_dir(ocr, models_dir.to_path_buf()),
            started_at: Instant::now(),
        })
    }

    /// Construct a host from explicit injected components (used in unit and integration tests).
    pub fn from_components(
        vault: VaultDb,
        ner: Arc<dyn NerEngine>,
        ocr: Arc<dyn OcrEngine>,
        profile: VaultProfile,
    ) -> Self {
        Self {
            vault,
            pipeline: PiiPipeline::new(ner, profile),
            pdf: PdfExtractor::new(ocr),
            started_at: Instant::now(),
        }
    }

    pub fn vault(&self) -> &VaultDb {
        &self.vault
    }

    pub fn pipeline(&self) -> &PiiPipeline {
        &self.pipeline
    }

    /// Handle a single [`RequestEnvelope`], emitting zero or more [`StreamEvent`]s through
    /// `emit_stream` before returning the final [`ResponseEnvelope`].
    pub fn handle_request<F>(&self, req: RequestEnvelope, mut emit_stream: F) -> ResponseEnvelope
    where
        F: FnMut(StreamEvent),
    {
        let request_id = req.request_id.clone();
        match self.dispatch(req, &mut emit_stream) {
            Ok(payload) => ResponseEnvelope::success(request_id, payload),
            Err(err) => ResponseEnvelope::failure(request_id, err.to_string()),
        }
    }

    fn dispatch<F>(&self, req: RequestEnvelope, emit_stream: &mut F) -> CoreResult<ResponsePayload>
    where
        F: FnMut(StreamEvent),
    {
        let request_id = req.request_id;
        let session_id = req.session_id;

        match req.payload {
            RequestPayload::Health => Ok(ResponsePayload::Health(HealthPayload {
                status: "ok".to_string(),
                version: env!("CARGO_PKG_VERSION").to_string(),
                uptime_secs: self.started_at.elapsed().as_secs(),
                ner_backend: self.pipeline.ner_backend_name().to_string(),
                ocr_backend: self.pdf.ocr_backend_name().to_string(),
                vault_encrypted: true,
                os_platform: std::env::consts::OS.to_string(),
            })),

            RequestPayload::AnonymizeText {
                text,
                include_ai_token_note,
            } => {
                emit_stream(StreamEvent {
                    request_id: request_id.clone(),
                    stage: ProgressStage::ScanningPii,
                    percent: 25,
                    message: "Running hybrid PII firewall".to_string(),
                    current_page: None,
                    total_pages: None,
                });
                let result = self.pipeline.anonymize_text(
                    &self.vault,
                    &session_id,
                    &text,
                    include_ai_token_note,
                )?;
                emit_stream(StreamEvent {
                    request_id,
                    stage: ProgressStage::Complete,
                    percent: 100,
                    message: format!("Masked {} entities", result.entities.len()),
                    current_page: None,
                    total_pages: None,
                });
                Ok(ResponsePayload::Anonymized(result))
            }

            RequestPayload::AnonymizePdf {
                filename,
                pdf_base64,
                include_ai_token_note,
            } => {
                emit_stream(StreamEvent {
                    request_id: request_id.clone(),
                    stage: ProgressStage::ParsingPdf,
                    percent: 10,
                    message: format!("Parsing {filename} and stripping metadata"),
                    current_page: None,
                    total_pages: None,
                });

                let raw_bytes = BASE64
                    .decode(pdf_base64.as_bytes())
                    .map_err(|e| CoreError::InvalidRequest(format!("Invalid PDF base64: {e}")))?;

                let extracted = self
                    .pdf
                    .extract_bytes(&raw_bytes, |curr, total, escalated| {
                        let pct = if total == 0 {
                            50
                        } else {
                            10 + ((curr as f32 / total as f32) * 55.0) as u8
                        };
                        emit_stream(StreamEvent {
                            request_id: request_id.clone(),
                            stage: if escalated {
                                ProgressStage::EscalatingOcrDpi
                            } else {
                                ProgressStage::RunningOcr
                            },
                            percent: pct.min(65),
                            message: if escalated {
                                format!("Re-rendered page {curr}/{total} at 300 DPI for crisp OCR")
                            } else {
                                format!("Processed page {curr}/{total}")
                            },
                            current_page: Some(curr),
                            total_pages: Some(total),
                        });
                    })?;

                emit_stream(StreamEvent {
                    request_id: request_id.clone(),
                    stage: ProgressStage::ScanningPii,
                    percent: 75,
                    message: "Scanning extracted text with hybrid PII firewall".to_string(),
                    current_page: Some(extracted.pages_processed as u32),
                    total_pages: Some(extracted.pages_processed as u32),
                });

                let mut result = self.pipeline.anonymize_text(
                    &self.vault,
                    &session_id,
                    &extracted.text,
                    include_ai_token_note,
                )?;
                result.pages_processed = extracted.pages_processed;
                result.ocr_escalated_pages = extracted.ocr_escalated_pages;
                result.cache_hit = extracted.cache_hit;

                emit_stream(StreamEvent {
                    request_id,
                    stage: ProgressStage::Complete,
                    percent: 100,
                    message: format!(
                        "Completed {} pages ({} entities masked, {} dates preserved)",
                        result.pages_processed,
                        result.entities.len(),
                        result.preserved_dates_count
                    ),
                    current_page: Some(result.pages_processed as u32),
                    total_pages: Some(result.pages_processed as u32),
                });

                Ok(ResponsePayload::Anonymized(result))
            }

            RequestPayload::DeanonymizeText { text } => {
                let res = self
                    .pipeline
                    .deanonymize_text(&self.vault, &session_id, &text)?;
                Ok(ResponsePayload::Deanonymized(res))
            }

            RequestPayload::SafeCopy { text, deanonymize } => {
                let final_secret = if deanonymize {
                    let restored =
                        self.pipeline
                            .deanonymize_text(&self.vault, &session_id, &text)?;
                    SecretString::new(restored.restored_text)
                } else {
                    SecretString::new(text)
                };

                let report = write_cloud_safe_clipboard(final_secret.as_str())?;
                Ok(ResponsePayload::SafeCopied {
                    bytes_written: report.bytes_written,
                    cloud_history_excluded: report.cloud_history_excluded,
                })
            }

            RequestPayload::VaultList { query } => {
                let entries = self.vault.list_mappings(&session_id, query.as_deref())?;
                let custom_terms = self
                    .vault
                    .list_custom_terms(&session_id)?
                    .into_iter()
                    .map(|(t, _)| t)
                    .collect();
                let allowlisted = self.vault.list_allowlisted(&session_id)?;
                Ok(ResponsePayload::VaultEntries {
                    entries,
                    custom_terms,
                    allowlisted,
                })
            }

            RequestPayload::VaultUpsert {
                token,
                entity_type,
                plaintext,
            } => {
                let entry = self.vault.upsert_mapping(
                    &session_id,
                    token.as_deref(),
                    &entity_type,
                    &plaintext,
                )?;
                Ok(ResponsePayload::VaultEntry(entry))
            }

            RequestPayload::VaultUnmask { token, allowlist } => {
                let (plaintext, allowlisted) =
                    self.vault.unmask_mapping(&session_id, &token, allowlist)?;
                Ok(ResponsePayload::VaultUnmasked {
                    token,
                    plaintext,
                    allowlisted,
                })
            }

            RequestPayload::SessionDelete { target_session_id } => {
                let removed = self.vault.delete_session(&target_session_id)?;
                Ok(ResponsePayload::SessionDeleted {
                    session_id: target_session_id,
                    removed_mappings: removed,
                })
            }

            RequestPayload::ThreadCapture {
                provider,
                title,
                turns,
            } => {
                // Firewall re-scan every turn before storing checkpoint so zero plaintext PII
                // can ever leak across LLM providers.
                let mut sanitized_turns = Vec::with_capacity(turns.len());
                let mut total_redactions = 0usize;
                for turn in turns {
                    let res = self.pipeline.anonymize_text(
                        &self.vault,
                        &session_id,
                        &turn.content,
                        false,
                    )?;
                    total_redactions += res.entities.len();
                    sanitized_turns.push(ThreadTurn {
                        role: turn.role,
                        content: res.masked_text,
                    });
                }

                let checkpoint = self.vault.save_thread_checkpoint(
                    &session_id,
                    &provider,
                    &title,
                    &sanitized_turns,
                    total_redactions,
                )?;
                Ok(ResponsePayload::ThreadCaptured(checkpoint))
            }

            RequestPayload::ThreadHandoff {
                checkpoint_id,
                mode,
            } => {
                let checkpoint = self
                    .vault
                    .get_thread_checkpoint(&session_id, &checkpoint_id)?
                    .ok_or_else(|| {
                        CoreError::Vault(format!("Thread checkpoint {checkpoint_id} not found"))
                    })?;

                let selected_turns = select_handoff_turns(&checkpoint.turns, mode);
                let brief = format_handoff_brief(
                    &checkpoint.provider,
                    &checkpoint.title,
                    mode,
                    &selected_turns,
                    checkpoint.turns.len(),
                );

                Ok(ResponsePayload::ThreadHandoffBrief {
                    checkpoint_id,
                    mode,
                    brief,
                    turn_count: selected_turns.len(),
                    rescan_redactions: checkpoint.rescan_redactions,
                })
            }
        }
    }
}

/// Select turns according to `HandoffMode`:
/// - `Full`: every turn in chronological order.
/// - `Compact`: first 2 turns + last 6 turns (or all turns if `<= 8`).
pub fn select_handoff_turns(turns: &[ThreadTurn], mode: HandoffMode) -> Vec<ThreadTurn> {
    match mode {
        HandoffMode::Full => turns.to_vec(),
        HandoffMode::Compact => {
            if turns.len() <= 8 {
                turns.to_vec()
            } else {
                let mut compact = Vec::with_capacity(8);
                compact.extend_from_slice(&turns[..2]);
                compact.extend_from_slice(&turns[turns.len() - 6..]);
                compact
            }
        }
    }
}

fn format_handoff_brief(
    provider: &str,
    title: &str,
    mode: HandoffMode,
    selected: &[ThreadTurn],
    total_turns: usize,
) -> String {
    let mode_label = match mode {
        HandoffMode::Full => "Full",
        HandoffMode::Compact => "Compact (First 2 + Last 6 Turns)",
    };

    let mut out = String::new();
    out.push_str(&format!(
        "=== Legal Privacy Shield v5 — Context Handoff Brief ({mode_label}) ===\n"
    ));
    out.push_str(&format!("Source Provider: {provider}\n"));
    out.push_str(&format!("Matter Title: {title}\n"));
    out.push_str(&format!(
        "Included Turns: {} of {total_turns}\n",
        selected.len()
    ));
    out.push_str(
        "Instruction: All sensitive identifiers are masked with deterministic [[LABEL_N]] tokens. Preserve these tokens verbatim.\n\n",
    );

    let omitted = total_turns.saturating_sub(selected.len());
    for (idx, turn) in selected.iter().enumerate() {
        if mode == HandoffMode::Compact && omitted > 0 && idx == 2 {
            out.push_str(&format!(
                "[... {omitted} intermediate turns omitted in Compact mode ...]\n\n"
            ));
        }
        out.push_str(&format!(
            "[{}]: {}\n\n",
            turn.role.to_uppercase(),
            turn.content
        ));
    }

    out.trim_end().to_string()
}

/// Run the persistent Chrome Native Messaging loop over `reader` (stdin) and `writer` (stdout).
/// Zero TCP ports are opened.
pub fn run_native_messaging_loop<R: Read, W: Write>(
    service: &HostService,
    reader: &mut R,
    writer: &mut W,
) -> CoreResult<()> {
    let mut reassembler = ChunkReassembler::new();

    while let Some(request) = read_message_frame::<R, RequestEnvelope>(reader, &mut reassembler)? {
        let mut write_err: Option<CoreError> = None;
        let response = service.handle_request(request, |event| {
            if write_err.is_none()
                && let Err(e) = write_message_frame(writer, &HostMessage::Stream(event))
            {
                write_err = Some(e);
            }
        });

        if let Some(err) = write_err {
            return Err(err);
        }

        write_message_frame(writer, &HostMessage::Response(response))?;
    }

    Ok(())
}
