use std::collections::HashMap;
use std::sync::{Arc, LazyLock};

use regex::Regex;

use crate::error::CoreResult;
use crate::ipc::protocol::{AnonymizeResult, DeanonymizeResult, DetectedEntityDto};
use crate::pii::gliner::{DEFAULT_PII_LABELS, NerEngine};
use crate::pii::patterns::{
    DetectedSpan, VaultProfile, count_operational_dates, detect_gmail_headers_and_salutations,
    detect_structured_patterns, detect_vault_recall,
};
use crate::vault::VaultDb;

/// Sliding-window chunk size in Unicode scalar characters.
pub const CHUNK_SIZE_CHARS: usize = 1000;
/// Sliding-window overlap in Unicode scalar characters so boundary-spanning entities are never lost.
pub const CHUNK_OVERLAP_CHARS: usize = 150;

/// Optional preamble prepended when the user toggles `AI Token Note`.
pub const AI_TOKEN_NOTE_PREAMBLE: &str = "[Privacy Notice: Sensitive client identifiers in this document have been replaced with deterministic placeholders such as [[PERSON_1]], [[ORG_1]], and [[IN_PAN_1]]. Preserve these exact [[LABEL_N]] tokens unchanged in your analysis and draft.]\n\n";

/// Strip any pre-existing AI Token Note preamble blocks so re-sanitizing an already-masked
/// prompt or chat box is strictly idempotent and never stacks duplicate Privacy Notices.
pub fn strip_existing_ai_token_note(input: &str) -> String {
    let core_note = AI_TOKEN_NOTE_PREAMBLE.trim();
    if !input.contains(core_note) {
        return input.to_string();
    }
    let cleaned = input.replace(core_note, "");
    cleaned.trim().to_string()
}

/// Matches pre-existing canonical tokens like `[[PERSON_1]]` so they are never double-masked.
static RE_EXISTING_TOKEN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\[\[[A-Z][A-Z0-9_]*_[0-9]+\]\]").expect("valid token regex"));

/// Matches canonical `[[LABEL_N]]` AND fuzzy LLM-drifted tokens like `[PERSON 1]`,
/// `[PERSON_1]`, `[[PERSON 1]]`, `[[ ORG_2 ]]`.
static RE_FUZZY_TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\[{1,2}\s*([A-Z][A-Z0-9_]{1,24})[\s_]+([0-9]{1,6})\s*\]{1,2}")
        .expect("valid fuzzy token regex")
});

/// Matches single-token `PERSON` references (with optional honorific) for coreference resolution.
static RE_SINGLE_PERSON_REF: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(?:(?:Mr|Mrs|Ms|Dr|Adv|Justice)\.?\s+)?([A-Z][a-z]{2,30})\b")
        .expect("valid single person ref regex")
});

/// Compute UTF-8 byte-offset `(start_byte, end_byte)` windows for sliding-window chunking.
pub fn compute_char_windows(
    text: &str,
    chunk_chars: usize,
    overlap_chars: usize,
) -> Vec<(usize, usize)> {
    assert!(chunk_chars > 0, "chunk_chars must be > 0");
    assert!(
        overlap_chars < chunk_chars,
        "overlap_chars must be strictly less than chunk_chars"
    );

    if text.is_empty() {
        return Vec::new();
    }

    let char_offsets: Vec<usize> = text
        .char_indices()
        .map(|(byte_idx, _)| byte_idx)
        .chain(std::iter::once(text.len()))
        .collect();
    let total_chars = char_offsets.len() - 1;

    if total_chars <= chunk_chars {
        return vec![(0, text.len())];
    }

    let step = chunk_chars - overlap_chars;
    let mut windows = Vec::new();
    let mut start_char = 0usize;

    while start_char < total_chars {
        let end_char = (start_char + chunk_chars).min(total_chars);
        windows.push((char_offsets[start_char], char_offsets[end_char]));
        if end_char == total_chars {
            break;
        }
        start_char += step;
    }

    windows
}

/// Hybrid PII anonymization and fuzzy de-anonymization pipeline.
pub struct PiiPipeline {
    ner: Arc<dyn NerEngine>,
    profile: VaultProfile,
}

impl PiiPipeline {
    pub fn new(ner: Arc<dyn NerEngine>, profile: VaultProfile) -> Self {
        Self { ner, profile }
    }

    pub fn ner_backend_name(&self) -> &'static str {
        self.ner.backend_name()
    }

    /// Anonymize `text` for `session_id`, persisting mappings in the encrypted `vault`.
    pub fn anonymize_text(
        &self,
        vault: &VaultDb,
        session_id: &str,
        text: &str,
        include_ai_token_note: bool,
    ) -> CoreResult<AnonymizeResult> {
        let normalized_owned = strip_existing_ai_token_note(text);
        let text = normalized_owned.as_str();
        let skip_ranges: Vec<(usize, usize)> = RE_EXISTING_TOKEN
            .find_iter(text)
            .map(|m| (m.start(), m.end()))
            .collect();

        // Build recall dictionary from existing vault entries, custom terms, and vault_profile.json.
        let mut known_entries: Vec<(String, String)> = Vec::new();
        for entry in vault.list_mappings(session_id, None)? {
            known_entries.push((entry.plaintext, entry.entity_type));
        }
        for (term, ty) in vault.list_custom_terms(session_id)? {
            known_entries.push((term, ty));
        }
        for prof in &self.profile.entries {
            known_entries.push((prof.value.clone(), prof.entity_type.clone()));
        }

        // Run sliding-window chunking across the full document.
        let windows = compute_char_windows(text, CHUNK_SIZE_CHARS, CHUNK_OVERLAP_CHARS);
        let mut candidates: Vec<DetectedSpan> = Vec::new();

        for (win_start, win_end) in windows {
            let slice = &text[win_start..win_end];
            let mut local_spans = Vec::new();
            local_spans.extend(detect_vault_recall(slice, &known_entries));
            local_spans.extend(detect_gmail_headers_and_salutations(slice));
            local_spans.extend(detect_structured_patterns(slice));
            local_spans.extend(self.ner.detect_entities(slice, DEFAULT_PII_LABELS)?);

            for mut span in local_spans {
                // Operational Date Preservation: never mask generic DATE entities from NER;
                // only explicit DOB spans are masked.
                if span.entity_type.eq_ignore_ascii_case("DATE") {
                    continue;
                }
                span.start += win_start;
                span.end += win_start;
                candidates.push(span);
            }
        }

        // Filter out spans overlapping pre-existing `[[LABEL_N]]` tokens or allowlisted terms.
        candidates.retain(|span| {
            if span.start >= span.end || span.end > text.len() {
                return false;
            }
            let overlaps_token = skip_ranges
                .iter()
                .any(|&(s, e)| span.start < e && s < span.end);
            if overlaps_token {
                return false;
            }
            !vault
                .is_allowlisted(session_id, &span.text)
                .unwrap_or(false)
        });

        let mut resolved = resolve_overlaps_confidence_then_length(candidates);

        // Register multi-token PERSON and non-PERSON spans first so single-token PERSON spans
        // (e.g., "Sharma" from "Dear Mr. Sharma,") coreference to existing multi-token PERSON
        // entries instead of minting a duplicate token.
        let (single_person_spans, primary_spans): (Vec<DetectedSpan>, Vec<DetectedSpan>) = resolved
            .drain(..)
            .partition(|s| s.entity_type == "PERSON" && s.text.split_whitespace().count() == 1);

        let mut span_tokens: Vec<(DetectedSpan, String)> =
            Vec::with_capacity(primary_spans.len() + single_person_spans.len());
        for span in primary_spans {
            let token = vault.get_or_create_token(session_id, &span.entity_type, &span.text)?;
            span_tokens.push((span, token));
        }

        let person_entries_for_primary = vault.list_person_entries(session_id)?;
        let coref_map = build_person_coref_map(&person_entries_for_primary);
        for span in single_person_spans {
            let clean_key = span
                .text
                .trim_matches(|c: char| !c.is_alphabetic())
                .to_lowercase();
            let token = if let Some(Some(existing_token)) = coref_map.get(&clean_key) {
                existing_token.clone()
            } else {
                vault.get_or_create_token(session_id, &span.entity_type, &span.text)?
            };
            span_tokens.push((span, token));
        }

        // Single-token PERSON coreference: resolve e.g. "Mr. Sharma" or "Sharma" to `[[PERSON_1]]`
        // when `[[PERSON_1]]` is an existing multi-token PERSON entry (e.g., "Rajesh Sharma").
        let person_entries = vault.list_person_entries(session_id)?;
        let coref_spans = detect_single_token_person_coreference(
            text,
            &person_entries,
            &skip_ranges,
            &span_tokens,
            vault,
            session_id,
        );
        span_tokens.extend(coref_spans);

        // Sort chronologically by start offset and verify non-overlap.
        span_tokens.sort_by_key(|(s, _)| s.start);

        let all_masked_spans: Vec<DetectedSpan> =
            span_tokens.iter().map(|(s, _)| s.clone()).collect();
        let preserved_dates_count = count_operational_dates(text, &all_masked_spans);

        // Rebuild masked text and compute UTF-16 code-unit coordinates for JS/DOM pill rendering.
        let mut masked_body = String::with_capacity(text.len());
        let mut utf16_len = 0usize;
        let mut entities = Vec::with_capacity(span_tokens.len());
        let mut cursor = 0usize;

        for (span, token) in span_tokens {
            if span.start < cursor {
                continue;
            }
            let prefix = &text[cursor..span.start];
            masked_body.push_str(prefix);
            utf16_len += prefix.encode_utf16().count();

            let out_start = utf16_len;
            masked_body.push_str(&token);
            utf16_len += token.encode_utf16().count();
            let out_end = utf16_len;

            entities.push(DetectedEntityDto {
                token,
                entity_type: span.entity_type,
                start: out_start,
                end: out_end,
                confidence: span.confidence,
                source: span.source,
                preview_hint: build_preview_hint(&span.text),
            });
            cursor = span.end;
        }
        masked_body.push_str(&text[cursor..]);

        let masked_text = if include_ai_token_note && !masked_body.trim().is_empty() {
            let offset = AI_TOKEN_NOTE_PREAMBLE.encode_utf16().count();
            for ent in &mut entities {
                ent.start += offset;
                ent.end += offset;
            }
            format!("{AI_TOKEN_NOTE_PREAMBLE}{masked_body}")
        } else {
            masked_body
        };

        Ok(AnonymizeResult {
            masked_text,
            entities,
            preserved_dates_count,
            pages_processed: 1,
            ocr_escalated_pages: Vec::new(),
            cache_hit: false,
        })
    }

    /// Restore canonical `[[LABEL_N]]` and fuzzy LLM-drifted placeholders (`[PERSON 1]`, etc.)
    /// back to plaintext strictly inside the isolated local host / sidepanel channel.
    pub fn deanonymize_text(
        &self,
        vault: &VaultDb,
        session_id: &str,
        text: &str,
    ) -> CoreResult<DeanonymizeResult> {
        let mut restored = String::with_capacity(text.len());
        let mut last = 0usize;
        let mut replacements_made = 0usize;
        let mut fuzzy_matches = 0usize;

        for caps in RE_FUZZY_TOKEN.captures_iter(text) {
            let full = caps.get(0).expect("full match");
            let label = caps.get(1).expect("label group").as_str();
            let num_str = caps.get(2).expect("index group").as_str();

            let Ok(index) = num_str.parse::<u64>() else {
                continue;
            };

            if let Some(plaintext) = vault.resolve_by_type_and_index(session_id, label, index)? {
                restored.push_str(&text[last..full.start()]);
                restored.push_str(&plaintext);
                last = full.end();
                replacements_made += 1;

                let canonical = format!("[[{label}_{index}]]");
                if full.as_str() != canonical {
                    fuzzy_matches += 1;
                }
            }
        }
        restored.push_str(&text[last..]);

        Ok(DeanonymizeResult {
            restored_text: restored,
            replacements_made,
            fuzzy_matches,
        })
    }
}

/// Resolve overlapping candidate spans by highest confidence first, then longest byte span.
fn resolve_overlaps_confidence_then_length(mut spans: Vec<DetectedSpan>) -> Vec<DetectedSpan> {
    spans.sort_by(|a, b| {
        b.confidence
            .total_cmp(&a.confidence)
            .then_with(|| (b.end - b.start).cmp(&(a.end - a.start)))
            .then_with(|| a.start.cmp(&b.start))
    });

    let mut accepted: Vec<DetectedSpan> = Vec::new();
    for cand in spans {
        let overlaps = accepted
            .iter()
            .any(|kept| cand.start < kept.end && kept.start < cand.end);
        if !overlaps {
            accepted.push(cand);
        }
    }

    accepted.sort_by_key(|s| s.start);
    accepted
}

fn build_person_coref_map(person_entries: &[(String, String)]) -> HashMap<String, Option<String>> {
    let mut name_part_to_token: HashMap<String, Option<String>> = HashMap::new();
    for (token, full_name) in person_entries {
        let parts: Vec<&str> = full_name.split_whitespace().collect();
        if parts.len() < 2 {
            continue;
        }
        for part in parts {
            let clean = part.trim_matches(|c: char| !c.is_alphabetic());
            if clean.len() < 3 {
                continue;
            }
            let key = clean.to_lowercase();
            name_part_to_token
                .entry(key)
                .and_modify(|slot| {
                    if slot.as_deref() != Some(token.as_str()) {
                        // Ambiguous surname shared by multiple distinct people -> do not guess.
                        *slot = None;
                    }
                })
                .or_insert_with(|| Some(token.clone()));
        }
    }
    name_part_to_token
}

fn detect_single_token_person_coreference(
    text: &str,
    person_entries: &[(String, String)],
    skip_ranges: &[(usize, usize)],
    existing_spans: &[(DetectedSpan, String)],
    vault: &VaultDb,
    session_id: &str,
) -> Vec<(DetectedSpan, String)> {
    let name_part_to_token = build_person_coref_map(person_entries);

    let mut out = Vec::new();
    for caps in RE_SINGLE_PERSON_REF.captures_iter(text) {
        let full_match = caps.get(0).expect("full match");
        let name_match = caps.get(1).expect("name match");
        let key = name_match.as_str().to_lowercase();

        let Some(Some(target_token)) = name_part_to_token.get(&key) else {
            continue;
        };

        let start = full_match.start();
        let end = full_match.end();

        let overlaps_skip = skip_ranges.iter().any(|&(s, e)| start < e && s < end);
        let overlaps_existing = existing_spans
            .iter()
            .any(|(s, _)| start < s.end && s.start < end);
        if overlaps_skip || overlaps_existing {
            continue;
        }

        if vault
            .is_allowlisted(session_id, full_match.as_str())
            .unwrap_or(false)
        {
            continue;
        }

        out.push((
            DetectedSpan {
                start,
                end,
                entity_type: "PERSON".to_string(),
                text: full_match.as_str().to_string(),
                confidence: 0.92,
                source: "person_coreference".to_string(),
            },
            target_token.clone(),
        ));
    }

    out
}

fn build_preview_hint(plaintext: &str) -> String {
    let chars: Vec<char> = plaintext.chars().collect();
    if chars.len() <= 2 {
        return "**".to_string();
    }
    let first = chars[0];
    let last = chars[chars.len() - 1];
    format!("{first}***{last}")
}

#[cfg(test)]
mod preamble_idempotency_tests {
    use super::*;
    use crate::crypto::SecretKey;
    use crate::pii::OnnxGlinerEngine;
    use std::path::Path;
    use tempfile::tempdir;

    #[test]
    fn anonymize_text_never_stacks_duplicate_ai_token_note_preambles() {
        let dir = tempdir().expect("tempdir");
        let key = SecretKey::new([7u8; 32]);
        let vault = VaultDb::open(&dir.path().join("vault.db"), key).expect("open vault");
        let pipeline = PiiPipeline::new(
            Arc::new(OnnxGlinerEngine::try_load(
                Path::new("nonexistent.onnx"),
                false,
            )),
            VaultProfile::default(),
        );

        let first = pipeline
            .anonymize_text(&vault, "sess-1", "Draft reply for Rajesh Sharma.", true)
            .expect("first pass");
        let second = pipeline
            .anonymize_text(&vault, "sess-1", &first.masked_text, true)
            .expect("second pass");
        let third = pipeline
            .anonymize_text(
                &vault,
                "sess-1",
                &format!("can you summarise {}", second.masked_text),
                true,
            )
            .expect("third pass");

        let core_note = AI_TOKEN_NOTE_PREAMBLE.trim();
        assert_eq!(first.masked_text.matches(core_note).count(), 1);
        assert_eq!(second.masked_text.matches(core_note).count(), 1);
        assert_eq!(third.masked_text.matches(core_note).count(), 1);
        assert!(third.masked_text.starts_with(core_note));
        assert!(third.masked_text.contains("can you summarise"));

        // Passing only the preamble with no actual body returns empty text (no empty preamble).
        let empty = pipeline
            .anonymize_text(&vault, "sess-1", AI_TOKEN_NOTE_PREAMBLE, true)
            .expect("empty pass");
        assert!(empty.masked_text.is_empty());
    }
}
