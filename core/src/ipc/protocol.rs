use serde::{Deserialize, Serialize};

/// Top-level wire envelope for Chrome Native Messaging.
/// Large payloads are transparently split into [`ChunkFrame`]s below 1 MB.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "frame_type", rename_all = "snake_case")]
pub enum WireFrame {
    Single { payload: serde_json::Value },
    Chunk(ChunkFrame),
}

/// Transparent chunk frame guaranteeing every serialized Native Messaging frame stays strictly < 1 MB.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ChunkFrame {
    pub transfer_id: String,
    pub chunk_index: u32,
    pub total_chunks: u32,
    /// Base64-encoded slice of the UTF-8 JSON payload.
    pub data_b64: String,
}

/// Inbound request envelope from the Manifest V3 background service worker.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RequestEnvelope {
    pub request_id: String,
    pub session_id: String,
    #[serde(flatten)]
    pub payload: RequestPayload,
}

/// Strongly typed request variants supported by the Native Messaging host.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "action", content = "params", rename_all = "snake_case")]
pub enum RequestPayload {
    Health,
    AnonymizePdf {
        filename: String,
        /// Base64-encoded PDF bytes.
        pdf_base64: String,
        #[serde(default)]
        include_ai_token_note: bool,
    },
    AnonymizeText {
        text: String,
        #[serde(default)]
        include_ai_token_note: bool,
    },
    DeanonymizeText {
        text: String,
    },
    SafeCopy {
        /// Text to de-anonymize (if `deanonymize` is true) and write to the Windows clipboard
        /// with Cloud Sync / Clipboard History exclusion flags set.
        text: String,
        #[serde(default = "default_true")]
        deanonymize: bool,
    },
    VaultList {
        #[serde(default)]
        query: Option<String>,
    },
    VaultUpsert {
        token: Option<String>,
        entity_type: String,
        plaintext: String,
    },
    VaultUnmask {
        token: String,
        #[serde(default)]
        allowlist: bool,
    },
    SessionDelete {
        target_session_id: String,
    },
    SessionList,
    CustomTermAdd {
        term: String,
        entity_type: String,
    },
    CustomTermDelete {
        term: String,
    },
    AllowlistRemove {
        value: String,
    },
    ThreadCapture {
        provider: String,
        title: String,
        turns: Vec<ThreadTurn>,
    },
    ThreadList,
    ThreadHandoff {
        checkpoint_id: String,
        mode: HandoffMode,
        #[serde(default)]
        task_template: Option<String>,
    },
}

fn default_true() -> bool {
    true
}

/// Outbound message emitted by the Rust host to the extension.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum HostMessage {
    Response(ResponseEnvelope),
    Stream(StreamEvent),
}

/// Final response envelope for a given `request_id`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ResponseEnvelope {
    pub request_id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<ResponsePayload>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl ResponseEnvelope {
    pub fn success(request_id: impl Into<String>, data: ResponsePayload) -> Self {
        Self {
            request_id: request_id.into(),
            ok: true,
            data: Some(data),
            error: None,
        }
    }

    pub fn failure(request_id: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            request_id: request_id.into(),
            ok: false,
            data: None,
            error: Some(message.into()),
        }
    }
}

/// Push-based streaming progress event emitted during long-running PDF/OCR/PII tasks.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct StreamEvent {
    pub request_id: String,
    pub stage: ProgressStage,
    pub percent: u8,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_page: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_pages: Option<u32>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProgressStage {
    ParsingPdf,
    RunningOcr,
    EscalatingOcrDpi,
    ScanningPii,
    UpdatingVault,
    Complete,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", content = "value", rename_all = "snake_case")]
pub enum ResponsePayload {
    Health(HealthPayload),
    Anonymized(AnonymizeResult),
    Deanonymized(DeanonymizeResult),
    SafeCopied {
        bytes_written: usize,
        cloud_history_excluded: bool,
    },
    VaultEntries {
        entries: Vec<VaultEntryDto>,
        custom_terms: Vec<String>,
        allowlisted: Vec<String>,
    },
    VaultEntry(VaultEntryDto),
    VaultUnmasked {
        token: String,
        plaintext: String,
        allowlisted: bool,
    },
    SessionDeleted {
        session_id: String,
        removed_mappings: usize,
    },
    Sessions {
        sessions: Vec<SessionSummaryDto>,
    },
    CustomTermUpdated {
        custom_terms: Vec<String>,
    },
    AllowlistUpdated {
        allowlisted: Vec<String>,
    },
    ThreadCaptured(ThreadCheckpointDto),
    ThreadCheckpoints {
        checkpoints: Vec<ThreadCheckpointDto>,
    },
    ThreadHandoffBrief {
        checkpoint_id: String,
        mode: HandoffMode,
        brief: String,
        turn_count: usize,
        rescan_redactions: usize,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SessionSummaryDto {
    pub session_id: String,
    pub mapping_count: usize,
    pub checkpoint_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HealthPayload {
    pub status: String,
    pub version: String,
    #[serde(default)]
    pub build_commit: String,
    #[serde(default)]
    pub build_time: String,
    #[serde(default)]
    pub protocol_version: String,
    pub uptime_secs: u64,
    pub ner_backend: String,
    #[serde(default)]
    pub ner_is_fallback: bool,
    pub ocr_backend: String,
    pub vault_encrypted: bool,
    pub os_platform: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AnonymizeResult {
    pub masked_text: String,
    pub entities: Vec<DetectedEntityDto>,
    pub preserved_dates_count: usize,
    pub pages_processed: usize,
    pub ocr_escalated_pages: Vec<usize>,
    pub cache_hit: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DetectedEntityDto {
    pub token: String,
    pub entity_type: String,
    pub start: usize,
    pub end: usize,
    pub confidence: f32,
    pub source: String,
    pub preview_hint: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeanonymizeResult {
    pub restored_text: String,
    pub replacements_made: usize,
    pub fuzzy_matches: usize,
    #[serde(default)]
    pub unresolved_tokens: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VaultEntryDto {
    pub token: String,
    pub entity_type: String,
    pub plaintext: String,
    pub created_at: String,
    pub usage_count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ThreadTurn {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum HandoffMode {
    Full,
    Compact,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ThreadCheckpointDto {
    pub checkpoint_id: String,
    pub session_id: String,
    pub provider: String,
    pub title: String,
    pub turn_count: usize,
    pub rescan_redactions: usize,
    pub created_at: String,
}
