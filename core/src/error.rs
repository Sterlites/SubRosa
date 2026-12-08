use thiserror::Error;

/// Unified error type for Legal Privacy Shield v5 core subsystems.
#[derive(Debug, Error)]
pub enum CoreError {
    #[error("IPC framing error: {0}")]
    Ipc(String),

    #[error("Serialization error: {0}")]
    Serde(#[from] serde_json::Error),

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("Cryptography / OS security error: {0}")]
    Crypto(String),

    #[error("Encrypted vault error: {0}")]
    Vault(String),

    #[error("SQLite/SQLCipher error: {0}")]
    Sqlite(#[from] rusqlite::Error),

    #[error("PII detection error: {0}")]
    Pii(String),

    #[error("PDF extraction or OCR error: {0}")]
    Pdf(String),

    #[error("Invalid request: {0}")]
    InvalidRequest(String),
}

pub type CoreResult<T> = Result<T, CoreError>;
