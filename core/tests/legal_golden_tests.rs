use std::sync::Arc;

use legal_privacy_shield_core::crypto::SecretKey;
use legal_privacy_shield_core::host::{HostService, select_handoff_turns};
use legal_privacy_shield_core::ipc::{
    HandoffMode, RequestEnvelope, RequestPayload, ResponsePayload, ThreadTurn,
};
use legal_privacy_shield_core::pdf::{
    DEFAULT_OCR_DPI, ESCALATED_OCR_DPI, MockOcrEngine, RenderedPage, clean_gmail_print_noise,
    run_adaptive_ocr,
};
use legal_privacy_shield_core::pii::{MockNerEngine, PiiPipeline, VaultProfile};
use legal_privacy_shield_core::vault::VaultDb;
use tempfile::tempdir;

const INDIAN_LEGAL_EMAIL: &str = include_str!("fixtures/indian_legal_email.txt");
const COMMERCIAL_CONTRACT: &str = include_str!("fixtures/commercial_contract.txt");

fn build_test_pipeline() -> (tempfile::TempDir, VaultDb, PiiPipeline) {
    let dir = tempdir().expect("tempdir");
    let vault = VaultDb::open(&dir.path().join("vault.db"), SecretKey::new([42u8; 32]))
        .expect("open encrypted vault");
    let ner = Arc::new(MockNerEngine::default());
    let pipeline = PiiPipeline::new(ner, VaultProfile::default());
    (dir, vault, pipeline)
}

#[test]
fn golden_indian_legal_email_masks_all_pii_preserves_dates_and_coreferences_sharma() {
    let (_dir, vault, pipeline) = build_test_pipeline();
    let cleaned = clean_gmail_print_noise(INDIAN_LEGAL_EMAIL);

    // Gmail Ctrl+P noise must be stripped.
    assert!(!cleaned.contains("https://mail.google.com"));
    assert!(!cleaned.contains("1 / 2"));
    assert!(!cleaned.contains("Gmail - Re:"));

    let result = pipeline
        .anonymize_text(&vault, "case-sharma-01", &cleaned, false)
        .expect("anonymize email");

    // 100% masking of all PII in the synthetic fixture.
    for sensitive in [
        "Ananya Deshmukh",
        "ananya.deshmukh@deshmukhlegal.in",
        "Rajesh Sharma",
        "rajesh.sharma@apexinfra.co.in",
        "Apex Infrastructure Pvt. Ltd.",
        "ABCDE1234F",
        "2345 6789 0123",
        "27ABCDE1234F1Z5",
        "HDFC0001234",
        "+91 98765 43210",
        "14/08/1982",
        "Sharma",
    ] {
        assert!(
            !result.masked_text.contains(sensitive),
            "Sensitive PII '{sensitive}' leaked into masked text:\n{}",
            result.masked_text
        );
    }

    // 100% preservation of operational dates (contract date, filing deadline, notice period).
    assert!(result.masked_text.contains("10 January 2026"));
    assert!(result.masked_text.contains("31 March 2026"));
    assert!(result.masked_text.contains("15 April 2026"));
    assert!(result.masked_text.contains("2026-01-10"));
    assert!(
        result.preserved_dates_count >= 4,
        "Expected at least 4 preserved operational dates, got {}",
        result.preserved_dates_count
    );

    // Verify single-token PERSON coreference: "Rajesh Sharma", "Dear Mr. Sharma", "Sharma",
    // and "Mr. Sharma" must all map to the SAME canonical PERSON token.
    let entries = vault
        .list_mappings("case-sharma-01", None)
        .expect("list vault");
    let rajesh_token = entries
        .iter()
        .find(|e| e.plaintext == "Rajesh Sharma")
        .map(|e| e.token.clone())
        .expect("Rajesh Sharma must be in vault");

    let occurrences = result.masked_text.matches(&rajesh_token).count();
    assert!(
        occurrences >= 4,
        "Expected Rajesh Sharma + Mr. Sharma + Sharma coreferences (>=4) to reuse {rajesh_token}, got {occurrences}\n{}",
        result.masked_text
    );

    // Verify fuzzy de-anonymization handles LLM placeholder drift like `[PERSON 2]` and `[[ORG 1]]`.
    let drifted_llm_reply = format!(
        "Summary for [{}] regarding [[ORG 1]] and [IN_PAN 1]: deadline remains 31 March 2026.",
        rajesh_token
            .trim_start_matches("[[")
            .trim_end_matches("]]")
            .replace('_', " ")
    );
    let restored = pipeline
        .deanonymize_text(&vault, "case-sharma-01", &drifted_llm_reply)
        .expect("deanonymize drifted reply");

    assert!(restored.restored_text.contains("Rajesh Sharma"));
    assert!(
        restored
            .restored_text
            .contains("Apex Infrastructure Pvt. Ltd.")
    );
    assert!(restored.restored_text.contains("ABCDE1234F"));
    assert!(restored.restored_text.contains("31 March 2026"));
    assert_eq!(restored.fuzzy_matches, 3);
}

#[test]
fn golden_commercial_contract_prevents_double_masking_and_preserves_deadlines() {
    let (_dir, vault, pipeline) = build_test_pipeline();

    let result = pipeline
        .anonymize_text(&vault, "case-meridian-02", COMMERCIAL_CONTRACT, false)
        .expect("anonymize contract");

    // Pre-existing `[[PERSON_99]]` token must pass through untouched (zero double-masking).
    assert!(result.masked_text.contains("[[PERSON_99]]"));
    assert_eq!(result.masked_text.matches("[[PERSON_99]]").count(), 1);

    // Operational deadlines preserved.
    assert!(result.masked_text.contains("12 February 2026"));
    assert!(result.masked_text.contains("30 June 2026"));
    assert!(result.masked_text.contains("2026-07-15"));
    assert!(result.preserved_dates_count >= 3);

    // DOB & PII masked.
    for sensitive in [
        "05-11-1979",
        "BNZAA2318J",
        "29AABCM1234K1Z2",
        "SBIN0004567",
        "+91 91234 56789",
        "vikram.rao@meridianenergy.in",
        "Vikramaditya Rao",
        "Meridian Energy Limited",
        "LexCorp Chambers LLP",
        "Rao",
    ] {
        assert!(
            !result.masked_text.contains(sensitive),
            "Contract PII '{sensitive}' leaked:\n{}",
            result.masked_text
        );
    }
}

#[test]
fn adaptive_ocr_escalates_150_to_300_dpi_on_low_confidence_or_dense_text() {
    let low_conf_engine = MockOcrEngine {
        low_dpi_text: "blurry".to_string(),
        low_dpi_confidence: 0.61,
        low_dpi_dense_small_text: false,
        high_dpi_text: "crisp 300 dpi text".to_string(),
        high_dpi_confidence: 0.95,
    };

    let mut dpis_rendered = Vec::new();
    let mut escalated_pages = Vec::new();
    let (res, escalated) = run_adaptive_ocr(
        &low_conf_engine,
        0,
        |dpi| {
            dpis_rendered.push(dpi);
            Ok(RenderedPage {
                page_index: 0,
                dpi,
                width: 16,
                height: 16,
                rgb_pixels: vec![255; 16 * 16 * 3],
            })
        },
        |idx| escalated_pages.push(idx),
    )
    .expect("adaptive ocr");

    assert!(escalated);
    assert_eq!(dpis_rendered, vec![DEFAULT_OCR_DPI, ESCALATED_OCR_DPI]);
    assert_eq!(escalated_pages, vec![0]);
    assert_eq!(res.text, "crisp 300 dpi text");
    assert_eq!(res.dpi_used, ESCALATED_OCR_DPI);

    // High-confidence clean page stays at 150 DPI.
    let crisp_engine = MockOcrEngine {
        low_dpi_text: "clean 150 dpi".to_string(),
        low_dpi_confidence: 0.92,
        low_dpi_dense_small_text: false,
        high_dpi_text: "unused".to_string(),
        high_dpi_confidence: 0.99,
    };
    let mut dpis_clean = Vec::new();
    let (res2, escalated2) = run_adaptive_ocr(
        &crisp_engine,
        1,
        |dpi| {
            dpis_clean.push(dpi);
            Ok(RenderedPage {
                page_index: 1,
                dpi,
                width: 16,
                height: 16,
                rgb_pixels: vec![255; 16 * 16 * 3],
            })
        },
        |_| panic!("should not escalate clean high-confidence page"),
    )
    .expect("adaptive ocr crisp");

    assert!(!escalated2);
    assert_eq!(dpis_clean, vec![DEFAULT_OCR_DPI]);
    assert_eq!(res2.text, "clean 150 dpi");
}

#[test]
fn thread_capture_rescans_and_compact_handoff_selects_first_2_plus_last_6_turns() {
    let dir = tempdir().expect("tempdir");
    let vault =
        VaultDb::open(&dir.path().join("vault.db"), SecretKey::new([9u8; 32])).expect("open vault");
    let service = HostService::from_components(
        vault,
        Arc::new(MockNerEngine::default()),
        Arc::new(MockOcrEngine::default()),
        VaultProfile::default(),
    );

    let turns: Vec<ThreadTurn> = (1..=12)
        .map(|i| ThreadTurn {
            role: if i % 2 == 1 { "user" } else { "assistant" }.to_string(),
            content: if i == 1 {
                "Review PAN ABCDE1234F for Mr. Rajesh Sharma".to_string()
            } else {
                format!("Turn #{i} legal analysis.")
            },
        })
        .collect();

    assert_eq!(select_handoff_turns(&turns, HandoffMode::Full).len(), 12);
    let compact_selected = select_handoff_turns(&turns, HandoffMode::Compact);
    assert_eq!(compact_selected.len(), 8);
    assert!(compact_selected[0].content.contains("ABCDE1234F"));
    assert!(compact_selected[1].content.contains("Turn #2"));
    assert!(compact_selected[2].content.contains("Turn #7"));
    assert!(compact_selected[7].content.contains("Turn #12"));

    let cap_resp = service.handle_request(
        RequestEnvelope {
            request_id: "req-cap".to_string(),
            session_id: "sess-thread".to_string(),
            payload: RequestPayload::ThreadCapture {
                provider: "gemini".to_string(),
                title: "Arbitration Brief for Mr. Rajesh Sharma".to_string(),
                turns,
            },
        },
        |_| {},
    );
    assert!(cap_resp.ok);
    let checkpoint_id = match cap_resp.data.expect("cap data") {
        ResponsePayload::ThreadCaptured(dto) => {
            assert!(dto.rescan_redactions >= 3);
            assert!(
                !dto.title.contains("Rajesh Sharma"),
                "Title PII leaked in checkpoint: {}",
                dto.title
            );
            dto.checkpoint_id
        }
        other => panic!("unexpected response: {other:?}"),
    };

    let handoff_resp = service.handle_request(
        RequestEnvelope {
            request_id: "req-ho".to_string(),
            session_id: "sess-thread".to_string(),
            payload: RequestPayload::ThreadHandoff {
                checkpoint_id,
                mode: HandoffMode::Compact,
                task_template: Some("critique".to_string()),
            },
        },
        |_| {},
    );
    assert!(handoff_resp.ok);
    match handoff_resp.data.expect("handoff data") {
        ResponsePayload::ThreadHandoffBrief {
            brief, turn_count, ..
        } => {
            assert_eq!(turn_count, 8);
            assert!(!brief.contains("ABCDE1234F"));
            assert!(!brief.contains("Rajesh Sharma"));
            assert!(brief.contains("4 intermediate turns omitted"));
            assert!(brief.contains("Critically review"));
            assert!(brief.contains("Active Tokens:"));
        }
        other => panic!("unexpected response: {other:?}"),
    }
}
