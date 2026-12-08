use std::sync::Arc;

use legal_privacy_shield_core::crypto::SecretKey;
use legal_privacy_shield_core::pii::{
    CHUNK_OVERLAP_CHARS, CHUNK_SIZE_CHARS, MockNerEngine, PiiPipeline, VaultProfile,
    compute_char_windows,
};
use legal_privacy_shield_core::vault::VaultDb;
use proptest::prelude::*;
use tempfile::tempdir;

proptest! {
    #![proptest_config(ProptestConfig::with_cases(32))]

    #[test]
    fn fuzz_sliding_window_never_drops_or_duplicates_boundary_entities(
        prefix_len in 950usize..=1050usize,
        middle_len in 800usize..=1050usize,
    ) {
        let dir = tempdir().expect("tempdir");
        let vault = VaultDb::open(&dir.path().join("vault.db"), SecretKey::new([7u8; 32]))
            .expect("open vault");
        let pipeline = PiiPipeline::new(Arc::new(MockNerEngine::default()), VaultProfile::default());

        let pan = "ABCDE1234F";
        let email = "counsel.boundary@chambers.in";
        let phone = "+91 98765 43210";

        // Deliberately place entities right across the 1000-char and 1850-char window boundaries.
        let doc = format!(
            "{} PAN {} {} Email {} {} Mobile {} trailing clause.",
            "x ".repeat(prefix_len / 2),
            pan,
            "y ".repeat(middle_len / 2),
            email,
            "z ".repeat(40),
            phone
        );

        let windows = compute_char_windows(&doc, CHUNK_SIZE_CHARS, CHUNK_OVERLAP_CHARS);
        prop_assert!(windows.len() >= 2, "Document must span multiple sliding windows");

        let res = pipeline
            .anonymize_text(&vault, "sess-fuzz", &doc, false)
            .expect("anonymize");

        // No plaintext PII may survive.
        prop_assert!(!res.masked_text.contains(pan));
        prop_assert!(!res.masked_text.contains(email));
        prop_assert!(!res.masked_text.contains(phone));

        // Each distinct entity must appear exactly once in the masked output (no duplication).
        prop_assert_eq!(res.masked_text.matches("[[IN_PAN_1]]").count(), 1);
        prop_assert_eq!(res.masked_text.matches("[[EMAIL_1]]").count(), 1);
        prop_assert_eq!(res.masked_text.matches("[[PHONE_1]]").count(), 1);

        // Lossless round-trip de-anonymization.
        let restored = pipeline
            .deanonymize_text(&vault, "sess-fuzz", &res.masked_text)
            .expect("deanonymize");
        prop_assert_eq!(restored.restored_text, doc);
    }
}
