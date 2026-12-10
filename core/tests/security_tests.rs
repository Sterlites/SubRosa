use std::io::Cursor;
use std::sync::Arc;

use legal_privacy_shield_core::crypto::{
    SecretKey, load_or_create_vault_key, seal_bytes, unseal_bytes, write_cloud_safe_clipboard,
};
use legal_privacy_shield_core::host::{HostService, run_native_messaging_loop};
use legal_privacy_shield_core::ipc::{
    ChunkReassembler, HostMessage, RequestEnvelope, RequestPayload, ResponsePayload,
    read_message_frame, write_message_frame,
};
use legal_privacy_shield_core::pdf::MockOcrEngine;
use legal_privacy_shield_core::pii::{MockNerEngine, VaultProfile};
use legal_privacy_shield_core::vault::VaultDb;
use tempfile::tempdir;

#[test]
fn sqlcipher_at_rest_contains_zero_plaintext_pii_bytes_on_disk() {
    let dir = tempdir().expect("tempdir");
    let db_path = dir.path().join("vault.db");
    let key = SecretKey::new([0x5Au8; 32]);

    let sensitive_values = [
        "Rajeshwari Subramanian",
        "ABCDE1234F",
        "rajeshwari.subramanian@veritaslaw.in",
        "27ABCDE1234F1Z5",
        "Confidential Arbitration Settlement Clause 99",
    ];

    {
        let vault = VaultDb::open(&db_path, key).expect("open encrypted SQLCipher vault");
        for (idx, secret) in sensitive_values.iter().enumerate() {
            vault
                .get_or_create_token("sess-sec-01", &format!("TYPE{idx}"), secret)
                .expect("store mapping");
        }
        vault
            .upsert_custom_term("sess-sec-01", "Project SubRosa Confidential", "PROJECT")
            .expect("store custom term");
    }

    // Read raw disk bytes of `vault.db` after closing SQLCipher connection.
    let raw_disk_bytes = std::fs::read(&db_path).expect("read raw vault.db bytes");
    assert!(
        !raw_disk_bytes.starts_with(b"SQLite format 3\0"),
        "vault.db header must be encrypted by SQLCipher, not plaintext SQLite!"
    );

    let raw_lossy = String::from_utf8_lossy(&raw_disk_bytes);
    for secret in sensitive_values {
        assert!(
            !raw_lossy.contains(secret),
            "Plaintext PII '{secret}' found in raw vault.db bytes on disk!"
        );
    }
    assert!(!raw_lossy.contains("Project SubRosa Confidential"));
}

#[test]
fn dpapi_sealing_and_vault_key_persistence_roundtrip() {
    let dir = tempdir().expect("tempdir");
    let key_path = dir.path().join("data").join(".vault_key.dpapi");

    let secret_payload = b"legal-privacy-shield-v5-256bit-key-material";
    let sealed = seal_bytes(secret_payload).expect("seal bytes");
    assert_ne!(sealed.as_slice(), secret_payload);

    let unsealed = unseal_bytes(&sealed).expect("unseal bytes");
    assert_eq!(unsealed.as_slice(), secret_payload);

    let first_key = load_or_create_vault_key(&key_path).expect("create sealed vault key");
    assert!(key_path.exists());
    let second_key = load_or_create_vault_key(&key_path).expect("reload sealed vault key");
    assert_eq!(first_key.as_bytes(), second_key.as_bytes());
}

#[test]
fn cloud_safe_clipboard_sets_exclusion_flags() {
    let report = write_cloud_safe_clipboard("De-anonymized Legal Draft for Rajesh Sharma")
        .expect("safe copy");
    assert!(report.cloud_history_excluded);
    assert!(report.bytes_written > 0);
}

#[test]
fn end_to_end_native_messaging_loop_streams_progress_and_handles_safe_copy() {
    let dir = tempdir().expect("tempdir");
    let vault = VaultDb::open(&dir.path().join("vault.db"), SecretKey::new([0x33u8; 32]))
        .expect("open vault");
    let service = HostService::from_components(
        vault,
        Arc::new(MockNerEngine::default()),
        Arc::new(MockOcrEngine::default()),
        VaultProfile::default(),
    );

    let mut inbound = Vec::new();
    write_message_frame(
        &mut inbound,
        &RequestEnvelope {
            request_id: "r1".to_string(),
            session_id: "s1".to_string(),
            payload: RequestPayload::Health,
        },
    )
    .expect("write health");
    write_message_frame(
        &mut inbound,
        &RequestEnvelope {
            request_id: "r2".to_string(),
            session_id: "s1".to_string(),
            payload: RequestPayload::AnonymizeText {
                text: "Client PAN ABCDE1234F due 31 March 2026.".to_string(),
                include_ai_token_note: true,
            },
        },
    )
    .expect("write anonymize");
    write_message_frame(
        &mut inbound,
        &RequestEnvelope {
            request_id: "r3".to_string(),
            session_id: "s1".to_string(),
            payload: RequestPayload::SafeCopy {
                text: "Verified [IN_PAN 1]".to_string(),
                deanonymize: true,
            },
        },
    )
    .expect("write safe copy");

    let mut reader = Cursor::new(inbound);
    let mut outbound = Vec::new();
    run_native_messaging_loop(&service, &mut reader, &mut outbound).expect("run IPC loop");

    let mut out_reader = Cursor::new(outbound);
    let mut reassembler = ChunkReassembler::new();
    let mut messages = Vec::new();
    while let Some(msg) =
        read_message_frame::<_, HostMessage>(&mut out_reader, &mut reassembler).expect("read out")
    {
        messages.push(msg);
    }

    // Should have Health response + AnonymizeText stream events + AnonymizeText response + SafeCopy response.
    let stream_count = messages
        .iter()
        .filter(|m| matches!(m, HostMessage::Stream(_)))
        .count();
    assert!(stream_count >= 2, "Expected streaming progress events");

    let responses: Vec<_> = messages
        .into_iter()
        .filter_map(|m| match m {
            HostMessage::Response(r) => Some(r),
            HostMessage::Stream(_) => None,
        })
        .collect();
    assert_eq!(responses.len(), 3);
    assert!(responses.iter().all(|r| r.ok));

    match responses[2].data.as_ref().expect("safe copy payload") {
        ResponsePayload::SafeCopied {
            bytes_written,
            cloud_history_excluded,
        } => {
            assert!(*cloud_history_excluded);
            assert_eq!(*bytes_written, "Verified ABCDE1234F".len());
        }
        other => panic!("unexpected SafeCopy response: {other:?}"),
    }
}

#[test]
fn utf16_entity_offsets_align_with_multibyte_indian_legal_text() {
    let dir = tempdir().expect("tempdir");
    let vault = VaultDb::open(&dir.path().join("vault.db"), SecretKey::new([0x44u8; 32]))
        .expect("open vault");
    let pipeline = legal_privacy_shield_core::pii::PiiPipeline::new(
        Arc::new(MockNerEngine::default()),
        VaultProfile::default(),
    );

    let text = "Fee: ₹5,00,000 — §12 notice for श्री Mr. Rajesh Sharma (PAN: ABCDE1234F).";
    for include_note in [false, true] {
        let res = pipeline
            .anonymize_text(&vault, "sess-utf16", text, include_note)
            .expect("anonymize utf16");
        assert!(!res.entities.is_empty());

        let utf16: Vec<u16> = res.masked_text.encode_utf16().collect();
        for ent in &res.entities {
            let sliced =
                String::from_utf16(&utf16[ent.start..ent.end]).expect("valid UTF-16 slice");
            assert_eq!(
                sliced, ent.token,
                "UTF-16 slice mismatch for token {} (include_note={include_note})",
                ent.token
            );
        }
    }
}

#[test]
fn chunk_reassembler_enforces_chunk_and_pending_limits_and_truncated_header_errors() {
    use legal_privacy_shield_core::ipc::{
        ChunkFrame, MAX_CHUNKS_PER_TRANSFER, MAX_PENDING_TRANSFERS, read_raw_frame,
    };

    let mut reassembler = ChunkReassembler::new();
    let huge = ChunkFrame {
        transfer_id: "tx-huge".to_string(),
        chunk_index: 0,
        total_chunks: MAX_CHUNKS_PER_TRANSFER + 1,
        data_b64: String::new(),
    };
    assert!(reassembler.push(huge).is_err());

    for i in 0..MAX_PENDING_TRANSFERS {
        let frame = ChunkFrame {
            transfer_id: format!("tx-{i}"),
            chunk_index: 0,
            total_chunks: 2,
            data_b64: "YQ==".to_string(),
        };
        assert!(reassembler.push(frame).expect("push pending").is_none());
    }

    let overflow = ChunkFrame {
        transfer_id: "tx-overflow".to_string(),
        chunk_index: 0,
        total_chunks: 2,
        data_b64: "YQ==".to_string(),
    };
    assert!(reassembler.push(overflow).is_err());

    let mut truncated = Cursor::new(vec![0x10u8, 0x00u8]);
    assert!(read_raw_frame(&mut truncated).is_err());

    let mut empty = Cursor::new(Vec::<u8>::new());
    assert!(read_raw_frame(&mut empty).expect("clean eof").is_none());
}

#[test]
fn strip_pdf_metadata_blanks_title_escaped_parens_hex_and_xmp_preserving_len() {
    use legal_privacy_shield_core::pdf::strip_pdf_metadata_in_memory;

    let raw = br#"%PDF-1.7
<< /Title (Confidential Brief) /Author (Rajesh \(Senior\) Sharma) /Subject <FEFF005300650063> >>
<x:xmpmeta xmlns:x="adobe:ns:meta/"><dc:creator>Ananya Deshmukh</dc:creator></x:xmpmeta>
%%EOF"#;
    let stripped = strip_pdf_metadata_in_memory(raw);
    assert_eq!(stripped.len(), raw.len(), "byte offsets must be preserved");

    let text = String::from_utf8_lossy(&stripped);
    for leaked in [
        "Confidential Brief",
        "Rajesh",
        "Senior",
        "Sharma",
        "FEFF005300650063",
        "Ananya Deshmukh",
    ] {
        assert!(!text.contains(leaked), "Metadata '{leaked}' leaked: {text}");
    }
}

#[test]
fn vault_upsert_updates_token_prefix_on_type_change_and_rejects_duplicate_plaintext() {
    let dir = tempdir().expect("tempdir");
    let vault = VaultDb::open(&dir.path().join("vault.db"), SecretKey::new([0x77u8; 32]))
        .expect("open vault");

    let p1 = vault
        .get_or_create_token("sess-up", "PERSON", "Acme Holdings")
        .expect("create p1");
    let p2 = vault
        .get_or_create_token("sess-up", "PERSON", "Rajesh Sharma")
        .expect("create p2");

    // Reclassify p1 from PERSON to ORG -> token prefix should update to [[ORG_1]].
    let updated = vault
        .upsert_mapping("sess-up", Some(&p1), "ORG", "Acme Holdings")
        .expect("reclassify");
    assert_eq!(updated.entity_type, "ORG");
    assert_eq!(updated.token, "[[ORG_1]]");
    assert!(
        vault
            .get_entry_by_token("sess-up", &p1)
            .expect("old gone")
            .is_none()
    );

    // Attempting to overwrite p2 with plaintext already owned by [[ORG_1]] returns clean InvalidRequest.
    let err = vault
        .upsert_mapping("sess-up", Some(&p2), "PERSON", "Acme Holdings")
        .expect_err("duplicate plaintext must error cleanly");
    assert!(err.to_string().contains("already mapped"));
}

#[test]
fn empty_text_never_prepends_ai_token_note_and_scanned_pdf_without_ocr_errors_clearly() {
    use legal_privacy_shield_core::pdf::ensure_non_empty_pdf_text;

    let dir = tempdir().expect("tempdir");
    let vault = VaultDb::open(&dir.path().join("vault.db"), SecretKey::new([0x88u8; 32]))
        .expect("open vault");
    let pipeline = legal_privacy_shield_core::pii::PiiPipeline::new(
        Arc::new(MockNerEngine::default()),
        VaultProfile::default(),
    );

    let res = pipeline
        .anonymize_text(&vault, "sess-empty", "   \n\t  ", true)
        .expect("anonymize empty");
    assert!(
        res.masked_text.trim().is_empty(),
        "AI Token Note preamble must not be prepended to empty text: {}",
        res.masked_text
    );

    let err = ensure_non_empty_pdf_text("   ", 3, "paddleocr_v4_unloaded")
        .expect_err("scanned PDF without OCR must return actionable error");
    let msg = err.to_string();
    assert!(msg.contains("Scanned/image-only PDF"));
    assert!(msg.contains("paddleocr_v4_det.onnx"));
    assert!(msg.contains("3 page(s)"));

    assert!(
        ensure_non_empty_pdf_text("Clause 1. Payment terms", 1, "paddleocr_v4_unloaded").is_ok()
    );
}
