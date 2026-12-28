use std::fs;
use std::path::Path;
use std::sync::LazyLock;

use aho_corasick::{AhoCorasickBuilder, MatchKind};
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::error::CoreResult;

/// A detected PII span in UTF-8 byte coordinates within the input document.
#[derive(Debug, Clone, PartialEq)]
pub struct DetectedSpan {
    pub start: usize,
    pub end: usize,
    pub entity_type: String,
    pub text: String,
    pub confidence: f32,
    pub source: String,
}

/// Optional user-defined `vault_profile.json` loaded at startup for instant Aho-Corasick recall.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct VaultProfile {
    #[serde(default)]
    pub entries: Vec<VaultProfileEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VaultProfileEntry {
    pub value: String,
    pub entity_type: String,
}

impl VaultProfile {
    pub fn load_from_path(path: &Path) -> CoreResult<Self> {
        if !path.exists() {
            return Ok(Self::default());
        }
        let raw = fs::read_to_string(path)?;
        let parsed: Self = serde_json::from_str(&raw)?;
        Ok(parsed)
    }
}

static RE_EMAIL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}\b").expect("valid email regex")
});

static RE_IN_GSTIN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b").expect("valid GSTIN regex")
});

static RE_IN_PAN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b[A-Z]{5}[0-9]{4}[A-Z]\b").expect("valid PAN regex"));

static RE_IN_IFSC: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b[A-Z]{4}0[A-Z0-9]{6}\b").expect("valid IFSC regex"));

static RE_IN_AADHAAR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b[2-9][0-9]{3}[\s\-][0-9]{4}[\s\-][0-9]{4}\b|\b[2-9][0-9]{11}\b")
        .expect("valid Aadhaar regex")
});

static RE_IN_AADHAAR_LABELED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(?:aadhaar|aadhar|uidai)\s*(?:no\.?|number|num|#|:|-)?\s*([2-9][0-9]{3}[\s\-]?[0-9]{4}[\s\-]?[0-9]{4})\b",
    )
    .expect("valid labeled Aadhaar regex")
});

static RE_IN_PHONE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?:(?:\+91[\s\-]?|0091[\s\-]?|0)([6-9][0-9]{4}[\s\-]?[0-9]{5})\b|\b[6-9][0-9]{4}[\s\-]?[0-9]{5}\b)",
    )
    .expect("valid Indian phone regex")
});

static RE_GLOBAL_PHONE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?:\+[1-9][0-9]{0,2}[\s\-.]?(?:\([0-9]{1,4}\)[\s\-.]?)?[0-9]{2,5}[\s\-.]?[0-9]{3,4}[\s\-.]?[0-9]{3,4}\b|\([0-9]{2,4}\)[\s\-.]?[0-9]{3,4}[\s\-.]?[0-9]{4}\b|\b[2-9][0-9]{2}[\-.][2-9][0-9]{2}[\-.][0-9]{4}\b)",
    )
    .expect("valid global phone regex")
});

static RE_US_SSN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b[0-9]{3}-[0-9]{2}-[0-9]{4}\b").expect("valid SSN regex"));

static RE_UK_NI: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b[A-CEGHJ-PR-TW-Z]{2}\s?[0-9]{2}\s?[0-9]{2}\s?[0-9]{2}\s?[A-D]\b")
        .expect("valid UK NI regex")
});

static RE_IN_PASSPORT_LABELED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)passport\s*(?:no\.?|number|#|:|-)?\s*([A-Z][0-9]{7})\b")
        .expect("valid Indian passport regex")
});

static RE_IN_BANK_ACCOUNT_LABELED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:a/c|account|acct)\.?\s*(?:no\.?|number|#|:|-)?\s*([0-9]{9,18})\b")
        .expect("valid bank account regex")
});

static RE_IN_VOTER_ID_LABELED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:voter\s*id|epic)\s*(?:no\.?|number|#|:|-)?\s*([A-Z]{3}[0-9]{7})\b")
        .expect("valid voter ID regex")
});

static RE_API_KEY_SECRET: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"\b(?:sk-[A-Za-z0-9_\-]{20,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AIza[0-9A-Za-z\-_]{30,}|eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,})\b",
    )
    .expect("valid secret token regex")
});

static RE_IBAN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}\b").expect("valid IBAN regex"));

static RE_CREDIT_CARD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(?:[0-9]{4}[\s\-]?){3}[0-9]{3,4}\b").expect("valid credit card regex")
});

static RE_IPV4: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\b")
        .expect("valid IPv4 regex")
});

static RE_DOB: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(?:date\s+of\s+birth|d\.?\s*o\.?\s*b\.?|born\s+on|birth\s+date)\s*(?:is|on|:|\-)?\s*([0-9]{1,2}(?:st|nd|rd|th)?[\s/\-\.](?:[0-9]{1,2}|Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)[\s/\-\.,]+[0-9]{2,4}|[0-9]{4}-[0-9]{2}-[0-9]{2}|(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+[0-9]{1,2}(?:st|nd|rd|th)?,?\s+[0-9]{4})",
    )
    .expect("valid DOB regex")
});

static RE_GENERAL_DATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)\b(?:[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{1,2}[/\-\.][0-9]{1,2}[/\-\.][0-9]{2,4}|[0-9]{1,2}(?:st|nd|rd|th)?\s+(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?),?\s+[0-9]{4}|(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+[0-9]{1,2}(?:st|nd|rd|th)?,?\s+[0-9]{4})\b",
    )
    .expect("valid general date regex")
});

static RE_GMAIL_HEADER_PERSON: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?m)^(?:From|To|Cc|Bcc|Reply-To):\s*([A-Z][a-zA-Z.'\-]+(?:\s+[A-Z][a-zA-Z.'\-]+){0,3})\s*(?:<|$)",
    )
    .expect("valid Gmail header regex")
});

static RE_SALUTATION_PERSON: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?m)\b(?:Dear|Hi|Hello|Attn:?)\s+(?:(?:Mr|Mrs|Ms|Dr|Adv|Prof|Justice|Shri|Smt)\.?\s+)?([A-Z][a-zA-Z.'\-]+(?:\s+[A-Z][a-zA-Z.'\-]+){0,2})(?:\s*[,:]|\s*\r?\n)",
    )
    .expect("valid salutation regex")
});

static RE_SIGNOFF_PERSON: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?m)(?:Regards|Warm regards|Best regards|Kind regards|Best|Thanks|Sincerely|Yours faithfully|Yours truly|Thanks\s*&\s*Regards),\s*(?:\r?\n\s*){1,2}(?:(?:Mr|Mrs|Ms|Dr|Adv|Prof)\.?\s+)?([A-Z][a-zA-Z.'\-]+(?:\s+[A-Z][a-zA-Z.'\-]+){0,2})\b",
    )
    .expect("valid signoff regex")
});

/// Pre-compiled Aho-Corasick matcher reused across all sliding-window chunks of a document.
pub struct CompiledVaultRecall {
    ac: Option<aho_corasick::AhoCorasick>,
    entity_types: Vec<String>,
}

impl CompiledVaultRecall {
    pub fn compile(known_entries: &[(String, String)]) -> Self {
        let filtered: Vec<(&str, String)> = known_entries
            .iter()
            .filter(|(val, _)| val.trim().len() >= 3)
            .map(|(val, ty)| (val.trim(), ty.clone()))
            .collect();

        if filtered.is_empty() {
            return Self {
                ac: None,
                entity_types: Vec::new(),
            };
        }

        let patterns: Vec<&str> = filtered.iter().map(|(v, _)| *v).collect();
        let entity_types: Vec<String> = filtered.into_iter().map(|(_, ty)| ty).collect();
        let ac = AhoCorasickBuilder::new()
            .ascii_case_insensitive(true)
            .match_kind(MatchKind::LeftmostLongest)
            .build(&patterns)
            .ok();

        Self { ac, entity_types }
    }

    pub fn detect(&self, text: &str) -> Vec<DetectedSpan> {
        let Some(ref ac) = self.ac else {
            return Vec::new();
        };
        let mut spans = Vec::new();
        for mat in ac.find_iter(text) {
            let start = mat.start();
            let end = mat.end();
            if !is_word_boundary(text, start, end) {
                continue;
            }
            spans.push(DetectedSpan {
                start,
                end,
                entity_type: self.entity_types[mat.pattern().as_usize()].clone(),
                text: text[start..end].to_string(),
                confidence: 0.99,
                source: "vault_recall".to_string(),
            });
        }
        spans
    }
}

/// Run deterministic Aho-Corasick recall against existing vault entries, custom terms, and
/// `vault_profile.json` entries.
pub fn detect_vault_recall(text: &str, known_entries: &[(String, String)]) -> Vec<DetectedSpan> {
    CompiledVaultRecall::compile(known_entries).detect(text)
}

/// Detect Gmail header display names, email salutations, and sign-offs.
pub fn detect_gmail_headers_and_salutations(text: &str) -> Vec<DetectedSpan> {
    let mut spans = Vec::new();

    for caps in RE_GMAIL_HEADER_PERSON.captures_iter(text) {
        if let Some(m) = caps.get(1) {
            let candidate = m.as_str().trim();
            if !is_generic_salutation_word(candidate) {
                spans.push(DetectedSpan {
                    start: m.start(),
                    end: m.end(),
                    entity_type: "PERSON".to_string(),
                    text: candidate.to_string(),
                    confidence: 0.95,
                    source: "gmail_header".to_string(),
                });
            }
        }
    }

    for caps in RE_SALUTATION_PERSON.captures_iter(text) {
        if let Some(m) = caps.get(1) {
            let candidate = m.as_str().trim();
            if !is_generic_salutation_word(candidate) {
                spans.push(DetectedSpan {
                    start: m.start(),
                    end: m.end(),
                    entity_type: "PERSON".to_string(),
                    text: candidate.to_string(),
                    confidence: 0.90,
                    source: "salutation".to_string(),
                });
            }
        }
    }

    for caps in RE_SIGNOFF_PERSON.captures_iter(text) {
        if let Some(m) = caps.get(1) {
            let candidate = m.as_str().trim();
            if !is_generic_salutation_word(candidate) {
                spans.push(DetectedSpan {
                    start: m.start(),
                    end: m.end(),
                    entity_type: "PERSON".to_string(),
                    text: candidate.to_string(),
                    confidence: 0.93,
                    source: "signoff".to_string(),
                });
            }
        }
    }

    spans
}

/// Detect global and Indian structured PII identifiers, secrets, and DOB spans.
pub fn detect_structured_patterns(text: &str) -> Vec<DetectedSpan> {
    let mut spans = Vec::new();

    push_regex_matches(&RE_EMAIL, text, "EMAIL", 0.99, "regex_global", &mut spans);
    push_regex_matches(
        &RE_API_KEY_SECRET,
        text,
        "SECRET",
        0.99,
        "regex_secret",
        &mut spans,
    );
    push_regex_matches(
        &RE_IN_GSTIN,
        text,
        "IN_GSTIN",
        0.99,
        "regex_india",
        &mut spans,
    );
    push_regex_matches(&RE_IN_PAN, text, "IN_PAN", 0.97, "regex_india", &mut spans);
    push_regex_matches(
        &RE_IN_IFSC,
        text,
        "IN_IFSC",
        0.97,
        "regex_india",
        &mut spans,
    );
    for m in RE_IN_PHONE.find_iter(text) {
        let prev = text[..m.start()].chars().next_back();
        if prev.is_some_and(|c| c.is_ascii_alphanumeric()) {
            continue;
        }
        let next = text[m.end()..].chars().next();
        if next.is_some_and(|c| c.is_ascii_digit()) {
            continue;
        }
        let raw = m.as_str();
        let digits: String = raw.chars().filter(|c| c.is_ascii_digit()).collect();
        let has_prefix = raw.starts_with("+91") || raw.starts_with("0091") || raw.starts_with('0');
        let conf = if has_prefix { 0.97 } else { 0.91 };
        if digits.len() == 10 || (has_prefix && (11..=14).contains(&digits.len())) {
            spans.push(DetectedSpan {
                start: m.start(),
                end: m.end(),
                entity_type: "PHONE".to_string(),
                text: raw.to_string(),
                confidence: conf,
                source: "regex_india".to_string(),
            });
        }
    }
    push_regex_matches(
        &RE_GLOBAL_PHONE,
        text,
        "PHONE",
        0.92,
        "regex_global",
        &mut spans,
    );
    push_regex_matches(&RE_US_SSN, text, "US_SSN", 0.96, "regex_global", &mut spans);
    push_regex_matches(&RE_UK_NI, text, "UK_NI", 0.95, "regex_global", &mut spans);
    push_regex_matches(&RE_IBAN, text, "IBAN", 0.95, "regex_global", &mut spans);

    for m in RE_IPV4.find_iter(text) {
        if !looks_like_version_or_clause_number(text, m.start()) {
            spans.push(DetectedSpan {
                start: m.start(),
                end: m.end(),
                entity_type: "IP".to_string(),
                text: m.as_str().to_string(),
                confidence: 0.90,
                source: "regex_global".to_string(),
            });
        }
    }

    // Labeled Aadhaar matches (including synthetic legal fixtures with explicit "Aadhaar:" context).
    for caps in RE_IN_AADHAAR_LABELED.captures_iter(text) {
        if let Some(m) = caps.get(1) {
            spans.push(DetectedSpan {
                start: m.start(),
                end: m.end(),
                entity_type: "IN_AADHAAR".to_string(),
                text: m.as_str().to_string(),
                confidence: 0.98,
                source: "regex_india_labeled".to_string(),
            });
        }
    }

    // Bare 12-digit numbers require Verhoeff checksum validation to avoid invoice/order false positives.
    for m in RE_IN_AADHAAR.find_iter(text) {
        let digits: String = m.as_str().chars().filter(|c| c.is_ascii_digit()).collect();
        if digits.len() == 12 && verhoeff_valid(&digits) {
            spans.push(DetectedSpan {
                start: m.start(),
                end: m.end(),
                entity_type: "IN_AADHAAR".to_string(),
                text: m.as_str().to_string(),
                confidence: 0.96,
                source: "regex_india".to_string(),
            });
        }
    }

    for (re, label, conf) in [
        (&*RE_IN_PASSPORT_LABELED, "PASSPORT", 0.97),
        (&*RE_IN_BANK_ACCOUNT_LABELED, "BANK_ACCOUNT", 0.95),
        (&*RE_IN_VOTER_ID_LABELED, "IN_VOTER_ID", 0.96),
    ] {
        for caps in re.captures_iter(text) {
            if let Some(m) = caps.get(1) {
                spans.push(DetectedSpan {
                    start: m.start(),
                    end: m.end(),
                    entity_type: label.to_string(),
                    text: m.as_str().to_string(),
                    confidence: conf,
                    source: "regex_india_labeled".to_string(),
                });
            }
        }
    }

    for m in RE_CREDIT_CARD.find_iter(text) {
        let digits: String = m.as_str().chars().filter(|c| c.is_ascii_digit()).collect();
        if (13..=19).contains(&digits.len()) && luhn_valid(&digits) {
            spans.push(DetectedSpan {
                start: m.start(),
                end: m.end(),
                entity_type: "CREDIT_CARD".to_string(),
                text: m.as_str().to_string(),
                confidence: 0.98,
                source: "regex_global".to_string(),
            });
        }
    }

    for caps in RE_DOB.captures_iter(text) {
        if let Some(m) = caps.get(1) {
            spans.push(DetectedSpan {
                start: m.start(),
                end: m.end(),
                entity_type: "DOB".to_string(),
                text: m.as_str().to_string(),
                confidence: 0.99,
                source: "dob_pattern".to_string(),
            });
        }
    }

    spans
}

/// Count operational dates (contract dates, filing deadlines, notice periods, timestamps)
/// that are NOT masked as `DOB`.
pub fn count_operational_dates(text: &str, masked_spans: &[DetectedSpan]) -> usize {
    RE_GENERAL_DATE
        .find_iter(text)
        .filter(|m| {
            !masked_spans
                .iter()
                .any(|s| s.start < m.end() && m.start() < s.end)
        })
        .count()
}

fn push_regex_matches(
    re: &Regex,
    text: &str,
    entity_type: &str,
    confidence: f32,
    source: &str,
    out: &mut Vec<DetectedSpan>,
) {
    for m in re.find_iter(text) {
        out.push(DetectedSpan {
            start: m.start(),
            end: m.end(),
            entity_type: entity_type.to_string(),
            text: m.as_str().to_string(),
            confidence,
            source: source.to_string(),
        });
    }
}

fn is_word_boundary(text: &str, start: usize, end: usize) -> bool {
    let left_ok = text[..start]
        .chars()
        .next_back()
        .is_none_or(|c| !c.is_alphanumeric());
    let right_ok = text[end..]
        .chars()
        .next()
        .is_none_or(|c| !c.is_alphanumeric());
    left_ok && right_ok
}

fn looks_like_version_or_clause_number(text: &str, start: usize) -> bool {
    let prefix = text[..start].trim_end().to_lowercase();
    if prefix.ends_with('v') {
        let before_v = prefix.strip_suffix('v').unwrap_or("");
        if before_v.is_empty() || before_v.ends_with(|c: char| !c.is_alphanumeric()) {
            return true;
        }
    }
    [
        "version", "ver.", "ver", "section", "sec.", "sec", "clause", "para", "article", "§",
    ]
    .iter()
    .any(|kw| prefix.ends_with(kw))
}

fn is_generic_salutation_word(candidate: &str) -> bool {
    matches!(
        candidate.to_lowercase().as_str(),
        "sir"
            | "madam"
            | "all"
            | "team"
            | "everyone"
            | "counsel"
            | "client"
            | "colleagues"
            | "regards"
            | "admin"
            | "support"
            | "info"
            | "notice"
    )
}

/// Standard Luhn checksum validation to prevent false-positive credit card redactions.
pub fn luhn_valid(digits: &str) -> bool {
    let mut sum = 0u32;
    let mut double = false;
    for ch in digits.chars().rev() {
        let Some(mut d) = ch.to_digit(10) else {
            return false;
        };
        if double {
            d *= 2;
            if d > 9 {
                d -= 9;
            }
        }
        sum += d;
        double = !double;
    }
    sum.is_multiple_of(10)
}

/// Verhoeff checksum validation used by UIDAI for Indian Aadhaar numbers.
pub fn verhoeff_valid(digits: &str) -> bool {
    const D: [[usize; 10]; 10] = [
        [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
        [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
        [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
        [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
        [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
        [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
        [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
        [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
        [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
        [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
    ];
    const P: [[usize; 10]; 8] = [
        [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
        [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
        [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
        [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
        [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
        [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
        [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
        [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
    ];
    if digits.is_empty() {
        return false;
    }
    let mut c = 0usize;
    for (i, ch) in digits.chars().rev().enumerate() {
        let Some(d) = ch.to_digit(10) else {
            return false;
        };
        c = D[c][P[i % 8][d as usize]];
    }
    c == 0
}
