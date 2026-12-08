use std::io::Cursor;

use legal_privacy_shield_core::ipc::{
    ChunkReassembler, MAX_NATIVE_MESSAGE_BYTES, read_message_frame, split_into_chunks,
    write_message_frame,
};
use proptest::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct TestBlob {
    id: String,
    payload: String,
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(32))]

    #[test]
    fn fuzz_chunk_split_and_reassembly_arbitrary_sizes(
        size in prop_oneof![
            0usize..=4096usize,
            600_000usize..=1_400_000usize,
            2_000_000usize..=5_000_000usize,
        ],
        seed_byte in any::<u8>(),
    ) {
        let mut raw = vec![0u8; size];
        for (i, b) in raw.iter_mut().enumerate() {
            *b = seed_byte.wrapping_add((i % 251) as u8);
        }

        let chunks = split_into_chunks(&raw, Some("tx-proptest".to_string()));
        prop_assert!(!chunks.is_empty());

        for chunk in &chunks {
            let serialized = serde_json::to_vec(chunk).expect("serialize chunk");
            prop_assert!(
                serialized.len() < MAX_NATIVE_MESSAGE_BYTES,
                "Serialized chunk {} bytes exceeded 1 MiB Native Messaging limit",
                serialized.len()
            );
        }

        // Reassemble in reverse order to verify out-of-order resilience.
        let mut reassembler = ChunkReassembler::new();
        let mut out = None;
        for chunk in chunks.into_iter().rev() {
            out = reassembler.push(chunk).expect("push chunk");
        }
        prop_assert_eq!(out.expect("reassembled bytes"), raw);
        prop_assert_eq!(reassembler.pending_count(), 0);
    }
}

#[test]
fn native_messaging_stream_roundtrip_over_2mb_payload() {
    let big_payload = "A".repeat(2_200_000);
    let msg = TestBlob {
        id: "req-2mb".to_string(),
        payload: big_payload,
    };

    let mut wire = Vec::new();
    let frame_count = write_message_frame(&mut wire, &msg).expect("write framed message");
    assert!(
        frame_count >= 4,
        "2.2 MB payload must split into multiple <1 MB frames, got {frame_count}"
    );

    let mut cursor = Cursor::new(wire);
    let mut reassembler = ChunkReassembler::new();
    let decoded: TestBlob = read_message_frame(&mut cursor, &mut reassembler)
        .expect("read framed message")
        .expect("expected Some(message)");

    assert_eq!(decoded, msg);
}
