use std::sync::Arc;

use legal_privacy_shield_core::crypto::SecretKey;
use legal_privacy_shield_core::pii::{
    MockNerEngine, PiiPipeline, VaultProfile, map_gliner_label_to_entity_type, verhoeff_valid,
};
use legal_privacy_shield_core::vault::VaultDb;
use tempfile::tempdir;

#[test]
fn gliner_label_mapping_handles_lowercase_natural_language_prompts() {
    assert_eq!(map_gliner_label_to_entity_type("person"), "PERSON");
    assert_eq!(map_gliner_label_to_entity_type("organization"), "ORG");
    assert_eq!(
        map_gliner_label_to_entity_type("bank account number"),
        "BANK_ACCOUNT"
    );
    assert_eq!(
        map_gliner_label_to_entity_type("passport number"),
        "PASSPORT"
    );
    assert_eq!(
        map_gliner_label_to_entity_type("tax identification number"),
        "TAX_ID"
    );
    assert_eq!(map_gliner_label_to_entity_type("date of birth"), "DOB");
}

#[test]
fn masks_bare_phones_secrets_and_filters_false_positive_aadhaar_and_versions() {
    let dir = tempdir().expect("tempdir");
    let vault = VaultDb::open(&dir.path().join("vault.db"), SecretKey::new([11u8; 32]))
        .expect("open vault");
    let pipeline = PiiPipeline::new(Arc::new(MockNerEngine::default()), VaultProfile::default());

    let text = "Call 9876543210 or 555-234-5678 or +44 7911 123456. \
                Key: sk-test1234567890abcdefghij. \
                Invoice: 456789012345. \
                App v1.2.3.4 section 2.1.3.4.";

    let res = pipeline
        .anonymize_text(&vault, "sess-patterns", text, false)
        .expect("anonymize");

    for secret in [
        "9876543210",
        "555-234-5678",
        "+44 7911 123456",
        "sk-test1234567890abcdefghij",
    ] {
        assert!(
            !res.masked_text.contains(secret),
            "Secret '{secret}' leaked:\n{}",
            res.masked_text
        );
    }

    // Invoice 456789012345 is not Verhoeff-valid and is unlabeled, so must NOT be masked.
    assert!(!verhoeff_valid("456789012345"));
    assert!(res.masked_text.contains("456789012345"));
    // Version strings must not be falsely redacted as IPv4 addresses.
    assert!(res.masked_text.contains("v1.2.3.4"));
    assert!(res.masked_text.contains("section 2.1.3.4"));
}

#[test]
fn coreference_skips_common_legal_stopwords() {
    let dir = tempdir().expect("tempdir");
    let vault = VaultDb::open(&dir.path().join("vault.db"), SecretKey::new([12u8; 32]))
        .expect("open vault");
    let ner = Arc::new(MockNerEngine::with_entities(vec![(
        "Mark Trust".to_string(),
        "PERSON".to_string(),
        0.95,
    )]));
    let pipeline = PiiPipeline::new(ner, VaultProfile::default());

    let text = "Signed by Mark Trust. The Trust Act and Notice Period remain binding.";
    let res = pipeline
        .anonymize_text(&vault, "sess-stop", text, false)
        .expect("anonymize");

    assert!(!res.masked_text.contains("Mark Trust"));
    assert!(
        res.masked_text.contains("The Trust Act"),
        "Stopword 'Trust' was wrongly masked:\n{}",
        res.masked_text
    );
}

#[test]
fn fuzzy_deanonymize_restores_escaped_underscores_hyphens_case_possessives_and_reports_unresolved()
{
    let dir = tempdir().expect("tempdir");
    let vault = VaultDb::open(&dir.path().join("vault.db"), SecretKey::new([13u8; 32]))
        .expect("open vault");
    let p_tok = vault
        .get_or_create_token("sess-fuzz", "PERSON", "Ananya Deshmukh")
        .expect("person token");
    assert_eq!(p_tok, "[[PERSON_1]]");
    let pan_tok = vault
        .get_or_create_token("sess-fuzz", "IN_PAN", "ABCDE1234F")
        .expect("pan token");
    assert_eq!(pan_tok, "[[IN_PAN_1]]");

    let pipeline = PiiPipeline::new(Arc::new(MockNerEngine::default()), VaultProfile::default());
    let llm_out = "Note for [[PERSON\\_1]], [[person-1]], and [[PERSON_1's]] PAN [[IN PAN 1]]. Unknown: [[ORG_7]].";
    let res = pipeline
        .deanonymize_text(&vault, "sess-fuzz", llm_out)
        .expect("deanonymize");

    assert_eq!(
        res.restored_text,
        "Note for Ananya Deshmukh, Ananya Deshmukh, and Ananya Deshmukh's PAN ABCDE1234F. Unknown: [[ORG_7]]."
    );
    assert_eq!(res.replacements_made, 4);
    assert_eq!(res.fuzzy_matches, 4);
    assert_eq!(res.unresolved_tokens, vec!["[[ORG_7]]".to_string()]);
}

#[test]
fn vault_reclassification_keeps_alias_for_old_token_and_manages_sessions_and_terms() {
    let dir = tempdir().expect("tempdir");
    let vault = VaultDb::open(&dir.path().join("vault.db"), SecretKey::new([14u8; 32]))
        .expect("open vault");

    let old_tok = vault
        .get_or_create_token("matter-a", "PERSON", "Acme Chambers")
        .expect("create old token");
    assert_eq!(old_tok, "[[PERSON_1]]");

    let updated = vault
        .upsert_mapping("matter-a", Some(&old_tok), "ORG", "Acme Chambers")
        .expect("reclassify to ORG");
    assert_eq!(updated.token, "[[ORG_1]]");

    // Old token referenced in prior AI reply must still resolve via token_aliases.
    let resolved = vault
        .resolve_by_type_and_index("matter-a", "PERSON", 1)
        .expect("resolve alias");
    assert_eq!(resolved.as_deref(), Some("Acme Chambers"));

    // Custom terms & allowlist management.
    vault
        .upsert_custom_term("matter-a", "Project Obsidian", "CASE_REF")
        .expect("add custom term");
    assert_eq!(vault.list_custom_terms("matter-a").expect("list").len(), 1);
    assert!(
        vault
            .delete_custom_term("matter-a", "Project Obsidian")
            .expect("delete custom term")
    );

    vault
        .add_allowlist("matter-a", "Section 138")
        .expect("add allowlist");
    assert!(
        vault
            .is_allowlisted("matter-a", "Section 138")
            .expect("check")
    );
    assert!(
        vault
            .remove_allowlist("matter-a", "Section 138")
            .expect("remove allowlist")
    );

    let sessions = vault.list_sessions().expect("list sessions");
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].session_id, "matter-a");
    assert_eq!(sessions[0].mapping_count, 1);
}
