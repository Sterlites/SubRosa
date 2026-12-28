use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;

use chrono::Utc;
use hmac::{Hmac, Mac};
use rusqlite::{Connection, OptionalExtension, params};
use sha2::Sha256;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::crypto::{SecretKey, SecretString};
use crate::error::{CoreError, CoreResult};
use crate::ipc::protocol::{SessionSummaryDto, ThreadCheckpointDto, ThreadTurn, VaultEntryDto};

type HmacSha256 = Hmac<Sha256>;

/// Stored encrypted cross-LLM thread checkpoint retrieved from the SQLCipher vault.
#[derive(Debug, Clone)]
pub struct StoredThreadCheckpoint {
    pub checkpoint_id: String,
    pub session_id: String,
    pub provider: String,
    pub title: String,
    pub turns: Vec<ThreadTurn>,
    pub rescan_redactions: usize,
    pub created_at: String,
}

/// Encrypted SQLCipher vault for PII mappings, custom terms, allowlists, token aliases, and thread checkpoints.
pub struct VaultDb {
    conn: Mutex<Connection>,
    key: SecretKey,
}

impl VaultDb {
    /// Open or create an AES-256 SQLCipher encrypted vault at `db_path`.
    pub fn open(db_path: &Path, key: SecretKey) -> CoreResult<Self> {
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent)?;
        }

        let conn = Connection::open(db_path)?;
        let hex_key = key.to_hex();
        // Raw 256-bit key in SQLCipher format x'<64 hex chars>' (zeroized on drop)
        let pragma_sql = Zeroizing::new(format!("PRAGMA key = \"x'{}'\";", hex_key.as_str()));
        conn.execute_batch(pragma_sql.as_str())?;
        conn.execute_batch(
            "PRAGMA cipher_memory_security = ON;
             PRAGMA journal_mode = DELETE;
             PRAGMA foreign_keys = ON;",
        )?;

        // Verify SQLCipher is active and key is valid.
        let cipher_ver: Option<String> = conn
            .query_row("PRAGMA cipher_version;", [], |row| row.get(0))
            .optional()?;
        if cipher_ver.is_none() {
            return Err(CoreError::Vault(
                "SQLCipher is not active on this SQLite build; refusing to store plaintext vault"
                    .into(),
            ));
        }

        let vault = Self {
            conn: Mutex::new(conn),
            key,
        };
        vault.init_schema()?;
        Ok(vault)
    }

    fn lock_conn(&self) -> CoreResult<std::sync::MutexGuard<'_, Connection>> {
        self.conn
            .lock()
            .map_err(|_| CoreError::Vault("Vault connection mutex poisoned".into()))
    }

    fn init_schema(&self) -> CoreResult<()> {
        let conn = self.lock_conn()?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS mappings (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                dedup_hash TEXT NOT NULL,
                token TEXT NOT NULL,
                entity_type TEXT NOT NULL,
                plaintext TEXT NOT NULL,
                usage_count INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                UNIQUE(session_id, dedup_hash),
                UNIQUE(session_id, token)
            );
            CREATE INDEX IF NOT EXISTS idx_mappings_session_hash
                ON mappings(session_id, dedup_hash);
            CREATE INDEX IF NOT EXISTS idx_mappings_session_type
                ON mappings(session_id, entity_type);

            CREATE TABLE IF NOT EXISTS token_aliases (
                session_id TEXT NOT NULL,
                old_token TEXT NOT NULL,
                target_token TEXT NOT NULL,
                created_at TEXT NOT NULL,
                PRIMARY KEY(session_id, old_token)
            );

            CREATE TABLE IF NOT EXISTS custom_terms (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                term_hash TEXT NOT NULL,
                term TEXT NOT NULL,
                entity_type TEXT NOT NULL,
                created_at TEXT NOT NULL,
                UNIQUE(session_id, term_hash)
            );

            CREATE TABLE IF NOT EXISTS session_allowlist (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                value_hash TEXT NOT NULL,
                original_value TEXT NOT NULL,
                created_at TEXT NOT NULL,
                UNIQUE(session_id, value_hash)
            );

            CREATE TABLE IF NOT EXISTS threads (
                checkpoint_id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                provider TEXT NOT NULL,
                title TEXT NOT NULL,
                turns_json TEXT NOT NULL,
                rescan_redactions INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_threads_session
                ON threads(session_id, created_at DESC);",
        )?;
        Ok(())
    }

    /// Compute keyed HMAC-SHA256 deduplication hash:
    /// `HMAC-SHA256(key, session_id || "\0" || normalized_value)`
    /// so plaintext is never indexed unencrypted.
    pub fn dedup_hash(&self, session_id: &str, value: &str) -> String {
        let normalized = normalize_for_hash(value);
        let mut mac =
            HmacSha256::new_from_slice(self.key.as_bytes()).expect("HMAC accepts 32-byte key");
        mac.update(session_id.as_bytes());
        mac.update(&[0u8]);
        mac.update(normalized.as_bytes());
        hex::encode(mac.finalize().into_bytes())
    }

    /// Look up or allocate a deterministic session-scoped placeholder token like `[[PERSON_1]]`.
    pub fn get_or_create_token(
        &self,
        session_id: &str,
        entity_type: &str,
        plaintext: &str,
    ) -> CoreResult<String> {
        let clean_type = sanitize_entity_type(entity_type);
        let secret = SecretString::new(plaintext.trim());
        let hash = self.dedup_hash(session_id, secret.as_str());
        let now = Utc::now().to_rfc3339();
        let conn = self.lock_conn()?;

        let existing: Option<String> = conn
            .query_row(
                "SELECT token FROM mappings WHERE session_id = ?1 AND dedup_hash = ?2",
                params![session_id, hash],
                |row| row.get(0),
            )
            .optional()?;

        if let Some(token) = existing {
            conn.execute(
                "UPDATE mappings SET usage_count = usage_count + 1, updated_at = ?1
                 WHERE session_id = ?2 AND token = ?3",
                params![now, session_id, token],
            )?;
            return Ok(token);
        }

        let next_index = next_entity_index_locked(&conn, session_id, &clean_type)?;
        let token = format!("[[{clean_type}_{next_index}]]");

        conn.execute(
            "INSERT INTO mappings (session_id, dedup_hash, token, entity_type, plaintext, usage_count, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?6)",
            params![
                session_id,
                hash,
                token,
                clean_type,
                secret.as_str(),
                now
            ],
        )?;

        Ok(token)
    }

    /// Upsert (create or edit) a vault entry by optional `token`.
    /// When `entity_type` changes, records a redirect alias from the old token so earlier
    /// chatbot replies referencing the old token still de-anonymize seamlessly.
    pub fn upsert_mapping(
        &self,
        session_id: &str,
        token: Option<&str>,
        entity_type: &str,
        plaintext: &str,
    ) -> CoreResult<VaultEntryDto> {
        let clean_type = sanitize_entity_type(entity_type);
        let secret = SecretString::new(plaintext.trim());
        if secret.is_empty() {
            return Err(CoreError::InvalidRequest(
                "Vault plaintext cannot be empty".into(),
            ));
        }

        let now = Utc::now().to_rfc3339();
        let hash = self.dedup_hash(session_id, secret.as_str());

        if let Some(existing_token) = token {
            let conn = self.lock_conn()?;
            if let Some(existing_entry) =
                get_entry_by_token_locked(&conn, session_id, existing_token)?
            {
                let colliding_token: Option<String> = conn
                    .query_row(
                        "SELECT token FROM mappings WHERE session_id = ?1 AND dedup_hash = ?2 AND token != ?3",
                        params![session_id, hash, existing_token],
                        |r| r.get(0),
                    )
                    .optional()?;
                if let Some(other) = colliding_token {
                    return Err(CoreError::InvalidRequest(format!(
                        "Plaintext is already mapped to {other} in this session"
                    )));
                }

                let target_token = if existing_entry.entity_type != clean_type {
                    let next_index = next_entity_index_locked(&conn, session_id, &clean_type)?;
                    format!("[[{clean_type}_{next_index}]]")
                } else {
                    existing_token.to_string()
                };

                let updated = conn.execute(
                    "UPDATE mappings
                     SET token = ?1, entity_type = ?2, plaintext = ?3, dedup_hash = ?4, updated_at = ?5
                     WHERE session_id = ?6 AND token = ?7",
                    params![
                        target_token,
                        clean_type,
                        secret.as_str(),
                        hash,
                        now,
                        session_id,
                        existing_token
                    ],
                )?;
                if updated > 0 {
                    if target_token != existing_token {
                        conn.execute(
                            "INSERT OR REPLACE INTO token_aliases (session_id, old_token, target_token, created_at)
                             VALUES (?1, ?2, ?3, ?4)",
                            params![session_id, existing_token, target_token, now],
                        )?;
                        // Repoint any chained aliases pointing to existing_token.
                        conn.execute(
                            "UPDATE token_aliases SET target_token = ?1
                             WHERE session_id = ?2 AND target_token = ?3",
                            params![target_token, session_id, existing_token],
                        )?;
                    }
                    return get_entry_by_token_locked(&conn, session_id, &target_token)?
                        .ok_or_else(|| {
                            CoreError::Vault(format!("Updated token {target_token} disappeared"))
                        });
                }
            }
        }

        let tok = self.get_or_create_token(session_id, &clean_type, secret.as_str())?;
        self.get_entry_by_token(session_id, &tok)?
            .ok_or_else(|| CoreError::Vault(format!("Created token {tok} disappeared")))
    }

    pub fn get_entry_by_token(
        &self,
        session_id: &str,
        token: &str,
    ) -> CoreResult<Option<VaultEntryDto>> {
        let conn = self.lock_conn()?;
        get_entry_by_token_locked(&conn, session_id, token)
    }

    /// List all vault entries for `session_id`, optionally filtered by a case-insensitive substring.
    pub fn list_mappings(
        &self,
        session_id: &str,
        query: Option<&str>,
    ) -> CoreResult<Vec<VaultEntryDto>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT token, entity_type, plaintext, created_at, usage_count
             FROM mappings WHERE session_id = ?1
             ORDER BY id ASC",
        )?;
        let rows = stmt.query_map(params![session_id], |r| {
            Ok(VaultEntryDto {
                token: r.get(0)?,
                entity_type: r.get(1)?,
                plaintext: r.get(2)?,
                created_at: r.get(3)?,
                usage_count: r.get::<_, i64>(4)? as u64,
            })
        })?;

        let filter = query
            .map(|q| q.trim().to_lowercase())
            .filter(|q| !q.is_empty());
        let mut out = Vec::new();
        for item in rows {
            let entry = item?;
            if let Some(ref f) = filter {
                if entry.token.to_lowercase().contains(f)
                    || entry.entity_type.to_lowercase().contains(f)
                    || entry.plaintext.to_lowercase().contains(f)
                {
                    out.push(entry);
                }
            } else {
                out.push(entry);
            }
        }
        Ok(out)
    }

    /// Unmask (remove) a token from the session vault and optionally add its plaintext to
    /// `session_allowlist` so future scans skip it.
    pub fn unmask_mapping(
        &self,
        session_id: &str,
        token: &str,
        add_to_allowlist: bool,
    ) -> CoreResult<(String, bool)> {
        let entry = self
            .get_entry_by_token(session_id, token)?
            .ok_or_else(|| CoreError::Vault(format!("Token {token} not found in session")))?;

        {
            let conn = self.lock_conn()?;
            conn.execute(
                "DELETE FROM mappings WHERE session_id = ?1 AND token = ?2",
                params![session_id, token],
            )?;
            conn.execute(
                "DELETE FROM token_aliases WHERE session_id = ?1 AND (old_token = ?2 OR target_token = ?2)",
                params![session_id, token],
            )?;
        }

        if add_to_allowlist {
            self.add_allowlist(session_id, &entry.plaintext)?;
        }

        Ok((entry.plaintext, add_to_allowlist))
    }

    /// Resolve a canonical `(entity_type, index)` pair (e.g., `("PERSON", 1)`) back to plaintext,
    /// following any `token_aliases` created when a user reclassified a token type.
    pub fn resolve_by_type_and_index(
        &self,
        session_id: &str,
        entity_type: &str,
        index: u64,
    ) -> CoreResult<Option<String>> {
        let canonical = format!("[[{}_{}]]", sanitize_entity_type(entity_type), index);
        let conn = self.lock_conn()?;
        let direct: Option<String> = conn
            .query_row(
                "SELECT plaintext FROM mappings WHERE session_id = ?1 AND token = ?2",
                params![session_id, canonical],
                |r| r.get(0),
            )
            .optional()?;
        if direct.is_some() {
            return Ok(direct);
        }

        let aliased: Option<String> = conn
            .query_row(
                "SELECT m.plaintext
                 FROM token_aliases a
                 JOIN mappings m
                   ON m.session_id = a.session_id AND m.token = a.target_token
                 WHERE a.session_id = ?1 AND a.old_token = ?2",
                params![session_id, canonical],
                |r| r.get(0),
            )
            .optional()?;
        Ok(aliased)
    }

    /// Return all `(token, plaintext)` pairs for `PERSON` entities in this session
    /// to support single-token `PERSON` coreference (e.g., "Mr. Sharma" -> `[[PERSON_1]]`).
    pub fn list_person_entries(&self, session_id: &str) -> CoreResult<Vec<(String, String)>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT token, plaintext FROM mappings
             WHERE session_id = ?1 AND entity_type = 'PERSON'
             ORDER BY id ASC",
        )?;
        let rows = stmt.query_map(params![session_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn upsert_custom_term(
        &self,
        session_id: &str,
        term: &str,
        entity_type: &str,
    ) -> CoreResult<()> {
        let clean = term.trim();
        if clean.is_empty() {
            return Err(CoreError::InvalidRequest(
                "Custom term cannot be empty".into(),
            ));
        }
        let hash = self.dedup_hash(session_id, clean);
        let now = Utc::now().to_rfc3339();
        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO custom_terms (session_id, term_hash, term, entity_type, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(session_id, term_hash) DO UPDATE SET entity_type = excluded.entity_type",
            params![
                session_id,
                hash,
                clean,
                sanitize_entity_type(entity_type),
                now
            ],
        )?;
        Ok(())
    }

    pub fn delete_custom_term(&self, session_id: &str, term: &str) -> CoreResult<bool> {
        let hash = self.dedup_hash(session_id, term.trim());
        let conn = self.lock_conn()?;
        let removed = conn.execute(
            "DELETE FROM custom_terms WHERE session_id = ?1 AND term_hash = ?2",
            params![session_id, hash],
        )?;
        Ok(removed > 0)
    }

    pub fn list_custom_terms(&self, session_id: &str) -> CoreResult<Vec<(String, String)>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT term, entity_type FROM custom_terms WHERE session_id = ?1 ORDER BY id ASC",
        )?;
        let rows = stmt.query_map(params![session_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn add_allowlist(&self, session_id: &str, value: &str) -> CoreResult<()> {
        let clean = value.trim();
        if clean.is_empty() {
            return Ok(());
        }
        let hash = self.dedup_hash(session_id, clean);
        let now = Utc::now().to_rfc3339();
        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT OR IGNORE INTO session_allowlist (session_id, value_hash, original_value, created_at)
             VALUES (?1, ?2, ?3, ?4)",
            params![session_id, hash, clean, now],
        )?;
        Ok(())
    }

    pub fn remove_allowlist(&self, session_id: &str, value: &str) -> CoreResult<bool> {
        let hash = self.dedup_hash(session_id, value.trim());
        let conn = self.lock_conn()?;
        let removed = conn.execute(
            "DELETE FROM session_allowlist WHERE session_id = ?1 AND value_hash = ?2",
            params![session_id, hash],
        )?;
        Ok(removed > 0)
    }

    pub fn is_allowlisted(&self, session_id: &str, value: &str) -> CoreResult<bool> {
        let hash = self.dedup_hash(session_id, value.trim());
        let conn = self.lock_conn()?;
        let found: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM session_allowlist WHERE session_id = ?1 AND value_hash = ?2",
                params![session_id, hash],
                |r| r.get(0),
            )
            .optional()?;
        Ok(found.is_some())
    }

    pub fn list_allowlisted(&self, session_id: &str) -> CoreResult<Vec<String>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT original_value FROM session_allowlist WHERE session_id = ?1 ORDER BY id ASC",
        )?;
        let rows = stmt.query_map(params![session_id], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// List all known matter/case sessions with mapping and checkpoint counts.
    pub fn list_sessions(&self) -> CoreResult<Vec<SessionSummaryDto>> {
        let conn = self.lock_conn()?;
        let mut summaries: BTreeMap<String, (usize, usize)> = BTreeMap::new();

        {
            let mut stmt =
                conn.prepare("SELECT session_id, COUNT(*) FROM mappings GROUP BY session_id")?;
            let rows = stmt.query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? as usize))
            })?;
            for row in rows {
                let (sid, count) = row?;
                summaries.entry(sid).or_default().0 = count;
            }
        }
        {
            let mut stmt =
                conn.prepare("SELECT session_id, COUNT(*) FROM threads GROUP BY session_id")?;
            let rows = stmt.query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? as usize))
            })?;
            for row in rows {
                let (sid, count) = row?;
                summaries.entry(sid).or_default().1 = count;
            }
        }
        {
            let mut stmt = conn.prepare(
                "SELECT DISTINCT session_id FROM custom_terms
                 UNION SELECT DISTINCT session_id FROM session_allowlist",
            )?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
            for row in rows {
                summaries.entry(row?).or_default();
            }
        }

        Ok(summaries
            .into_iter()
            .map(
                |(session_id, (mapping_count, checkpoint_count))| SessionSummaryDto {
                    session_id,
                    mapping_count,
                    checkpoint_count,
                },
            )
            .collect())
    }

    /// Delete all mappings, aliases, custom terms, allowlist entries, and thread checkpoints for `session_id`.
    pub fn delete_session(&self, session_id: &str) -> CoreResult<usize> {
        let conn = self.lock_conn()?;
        let removed_mappings = conn.execute(
            "DELETE FROM mappings WHERE session_id = ?1",
            params![session_id],
        )?;
        conn.execute(
            "DELETE FROM token_aliases WHERE session_id = ?1",
            params![session_id],
        )?;
        conn.execute(
            "DELETE FROM custom_terms WHERE session_id = ?1",
            params![session_id],
        )?;
        conn.execute(
            "DELETE FROM session_allowlist WHERE session_id = ?1",
            params![session_id],
        )?;
        conn.execute(
            "DELETE FROM threads WHERE session_id = ?1",
            params![session_id],
        )?;
        Ok(removed_mappings)
    }

    pub fn save_thread_checkpoint(
        &self,
        session_id: &str,
        provider: &str,
        title: &str,
        turns: &[ThreadTurn],
        rescan_redactions: usize,
    ) -> CoreResult<ThreadCheckpointDto> {
        let checkpoint_id = Uuid::new_v4().to_string();
        let now = Utc::now().to_rfc3339();
        let turns_json = serde_json::to_string(turns)?;
        let conn = self.lock_conn()?;

        conn.execute(
            "INSERT INTO threads (checkpoint_id, session_id, provider, title, turns_json, rescan_redactions, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                checkpoint_id,
                session_id,
                provider,
                title,
                turns_json,
                rescan_redactions as i64,
                now
            ],
        )?;

        Ok(ThreadCheckpointDto {
            checkpoint_id,
            session_id: session_id.to_string(),
            provider: provider.to_string(),
            title: title.to_string(),
            turn_count: turns.len(),
            rescan_redactions,
            created_at: now,
        })
    }

    pub fn list_thread_checkpoints(
        &self,
        session_id: &str,
    ) -> CoreResult<Vec<ThreadCheckpointDto>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT checkpoint_id, session_id, provider, title, turns_json, rescan_redactions, created_at
             FROM threads WHERE session_id = ?1
             ORDER BY created_at DESC
             LIMIT 25",
        )?;
        let rows = stmt.query_map(params![session_id], |r| {
            let turns_json: String = r.get(4)?;
            let turn_count = serde_json::from_str::<Vec<ThreadTurn>>(&turns_json)
                .map(|t| t.len())
                .unwrap_or(0);
            Ok(ThreadCheckpointDto {
                checkpoint_id: r.get(0)?,
                session_id: r.get(1)?,
                provider: r.get(2)?,
                title: r.get(3)?,
                turn_count,
                rescan_redactions: r.get::<_, i64>(5)? as usize,
                created_at: r.get(6)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn get_thread_checkpoint(
        &self,
        session_id: &str,
        checkpoint_id: &str,
    ) -> CoreResult<Option<StoredThreadCheckpoint>> {
        let conn = self.lock_conn()?;
        let row = conn
            .query_row(
                "SELECT checkpoint_id, session_id, provider, title, turns_json, rescan_redactions, created_at
                 FROM threads WHERE session_id = ?1 AND checkpoint_id = ?2",
                params![session_id, checkpoint_id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                        r.get::<_, i64>(5)? as usize,
                        r.get::<_, String>(6)?,
                    ))
                },
            )
            .optional()?;

        match row {
            Some((
                checkpoint_id,
                session_id,
                provider,
                title,
                turns_json,
                rescan_redactions,
                created_at,
            )) => {
                let turns: Vec<ThreadTurn> = serde_json::from_str(&turns_json)?;
                Ok(Some(StoredThreadCheckpoint {
                    checkpoint_id,
                    session_id,
                    provider,
                    title,
                    turns,
                    rescan_redactions,
                    created_at,
                }))
            }
            None => Ok(None),
        }
    }
}

fn next_entity_index_locked(
    conn: &Connection,
    session_id: &str,
    clean_type: &str,
) -> CoreResult<u64> {
    let mut stmt = conn.prepare(
        "SELECT token FROM mappings WHERE session_id = ?1 AND entity_type = ?2
         UNION
         SELECT old_token FROM token_aliases WHERE session_id = ?1",
    )?;
    let rows = stmt.query_map(params![session_id, clean_type], |row| {
        row.get::<_, String>(0)
    })?;

    let prefix = format!("[[{clean_type}_");
    let mut max_idx = 0u64;
    for row in rows {
        let tok = row?;
        if let Some(rest) = tok.strip_prefix(&prefix).and_then(|s| s.strip_suffix("]]"))
            && let Ok(n) = rest.parse::<u64>()
        {
            max_idx = max_idx.max(n);
        }
    }
    Ok(max_idx + 1)
}

fn get_entry_by_token_locked(
    conn: &Connection,
    session_id: &str,
    token: &str,
) -> CoreResult<Option<VaultEntryDto>> {
    let row = conn
        .query_row(
            "SELECT token, entity_type, plaintext, created_at, usage_count
             FROM mappings WHERE session_id = ?1 AND token = ?2",
            params![session_id, token],
            |r| {
                Ok(VaultEntryDto {
                    token: r.get(0)?,
                    entity_type: r.get(1)?,
                    plaintext: r.get(2)?,
                    created_at: r.get(3)?,
                    usage_count: r.get::<_, i64>(4)? as u64,
                })
            },
        )
        .optional()?;
    Ok(row)
}

fn normalize_for_hash(value: &str) -> String {
    value
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn sanitize_entity_type(entity_type: &str) -> String {
    let cleaned: String = entity_type
        .trim()
        .to_uppercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect();
    if cleaned.is_empty() {
        "PII".to_string()
    } else {
        cleaned
    }
}
