use std::collections::HashMap;
use std::io::{Read, Write};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use serde::Serialize;
use serde::de::DeserializeOwned;
use uuid::Uuid;

use crate::error::{CoreError, CoreResult};
use crate::ipc::protocol::{ChunkFrame, WireFrame};

/// Chrome Native Messaging hard limit is 1,048,576 bytes (1 MiB) from host to extension.
pub const MAX_NATIVE_MESSAGE_BYTES: usize = 1_048_576;

/// Raw slice size before Base64 expansion (~1.33x) and JSON envelope overhead.
/// 640 KiB raw -> ~874 KiB Base64 + ~180 B envelope = ~875 KiB, safely < 1 MiB.
pub const MAX_CHUNK_PAYLOAD_BYTES: usize = 640 * 1024;

/// Maximum reassembled message size allowed (64 MiB) to handle ~48 MiB PDFs after Base64 expansion.
pub const MAX_REASSEMBLED_BYTES: usize = 64 * 1024 * 1024;

/// Maximum chunk count permitted for a single transfer to defend against huge Vec pre-allocation.
pub const MAX_CHUNKS_PER_TRANSFER: u32 = 256;

/// Maximum concurrent incomplete transfers buffered in memory.
pub const MAX_PENDING_TRANSFERS: usize = 32;

/// Read a single 4-byte little-endian length-prefixed Native Messaging raw JSON frame.
/// Returns `Ok(None)` on clean EOF.
pub fn read_raw_frame<R: Read>(reader: &mut R) -> CoreResult<Option<Vec<u8>>> {
    let mut len_buf = [0u8; 4];
    let mut read_so_far = 0usize;
    while read_so_far < 4 {
        match reader.read(&mut len_buf[read_so_far..]) {
            Ok(0) if read_so_far == 0 => return Ok(None),
            Ok(0) => {
                return Err(CoreError::Ipc(format!(
                    "Truncated Native Messaging frame header ({read_so_far}/4 bytes)"
                )));
            }
            Ok(n) => read_so_far += n,
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(CoreError::Io(err)),
        }
    }

    let len = u32::from_le_bytes(len_buf) as usize;
    if len == 0 {
        return Err(CoreError::Ipc(
            "Received zero-length Native Messaging frame".into(),
        ));
    }
    if len > MAX_NATIVE_MESSAGE_BYTES {
        return Err(CoreError::Ipc(format!(
            "Frame length {len} exceeds Native Messaging limit {MAX_NATIVE_MESSAGE_BYTES}"
        )));
    }

    let mut payload = vec![0u8; len];
    reader.read_exact(&mut payload)?;
    Ok(Some(payload))
}

/// Write a single 4-byte little-endian length-prefixed Native Messaging raw JSON frame.
pub fn write_raw_frame<W: Write>(writer: &mut W, payload: &[u8]) -> CoreResult<()> {
    if payload.len() > MAX_NATIVE_MESSAGE_BYTES {
        return Err(CoreError::Ipc(format!(
            "Serialized frame size {} exceeds Native Messaging 1 MiB limit",
            payload.len()
        )));
    }
    let len_bytes = (payload.len() as u32).to_le_bytes();
    writer.write_all(&len_bytes)?;
    writer.write_all(payload)?;
    writer.flush()?;
    Ok(())
}

/// Split arbitrary raw payload bytes into one or more [`ChunkFrame`]s whose serialized JSON
/// is guaranteed to fit strictly under [`MAX_NATIVE_MESSAGE_BYTES`].
pub fn split_into_chunks(raw_bytes: &[u8], transfer_id: Option<String>) -> Vec<ChunkFrame> {
    let transfer_id = transfer_id.unwrap_or_else(|| Uuid::new_v4().to_string());
    if raw_bytes.is_empty() {
        return vec![ChunkFrame {
            transfer_id,
            chunk_index: 0,
            total_chunks: 1,
            data_b64: String::new(),
        }];
    }

    let total_chunks = raw_bytes.len().div_ceil(MAX_CHUNK_PAYLOAD_BYTES) as u32;
    raw_bytes
        .chunks(MAX_CHUNK_PAYLOAD_BYTES)
        .enumerate()
        .map(|(idx, slice)| ChunkFrame {
            transfer_id: transfer_id.clone(),
            chunk_index: idx as u32,
            total_chunks,
            data_b64: BASE64.encode(slice),
        })
        .collect()
}

/// Stateful reassembler for inbound chunked Native Messaging frames.
#[derive(Debug, Default)]
pub struct ChunkReassembler {
    pending: HashMap<String, PendingTransfer>,
}

#[derive(Debug)]
struct PendingTransfer {
    total_chunks: u32,
    received_chunks: u32,
    total_bytes: usize,
    slots: Vec<Option<Vec<u8>>>,
}

impl ChunkReassembler {
    pub fn new() -> Self {
        Self::default()
    }

    /// Push a [`ChunkFrame`]. Returns `Ok(Some(reassembled_bytes))` once all chunks arrive.
    pub fn push(&mut self, frame: ChunkFrame) -> CoreResult<Option<Vec<u8>>> {
        if frame.total_chunks == 0 {
            return Err(CoreError::Ipc(
                "ChunkFrame total_chunks must be >= 1".into(),
            ));
        }
        if frame.total_chunks > MAX_CHUNKS_PER_TRANSFER {
            return Err(CoreError::Ipc(format!(
                "ChunkFrame total_chunks {} exceeds maximum allowed {}",
                frame.total_chunks, MAX_CHUNKS_PER_TRANSFER
            )));
        }
        if frame.chunk_index >= frame.total_chunks {
            return Err(CoreError::Ipc(format!(
                "Chunk index {} out of bounds for total_chunks {}",
                frame.chunk_index, frame.total_chunks
            )));
        }

        let decoded = BASE64
            .decode(frame.data_b64.as_bytes())
            .map_err(|e| CoreError::Ipc(format!("Invalid base64 in ChunkFrame: {e}")))?;

        if !self.pending.contains_key(&frame.transfer_id)
            && self.pending.len() >= MAX_PENDING_TRANSFERS
        {
            return Err(CoreError::Ipc(format!(
                "Too many concurrent pending chunk transfers (max {MAX_PENDING_TRANSFERS})"
            )));
        }

        let entry = self
            .pending
            .entry(frame.transfer_id.clone())
            .or_insert_with(|| PendingTransfer {
                total_chunks: frame.total_chunks,
                received_chunks: 0,
                total_bytes: 0,
                slots: vec![None; frame.total_chunks as usize],
            });

        if entry.total_chunks != frame.total_chunks {
            self.pending.remove(&frame.transfer_id);
            return Err(CoreError::Ipc(
                "Mismatched total_chunks for active transfer_id".into(),
            ));
        }

        let slot = &mut entry.slots[frame.chunk_index as usize];
        if slot.is_none() {
            entry.total_bytes = entry.total_bytes.saturating_add(decoded.len());
            if entry.total_bytes > MAX_REASSEMBLED_BYTES {
                self.pending.remove(&frame.transfer_id);
                return Err(CoreError::Ipc(format!(
                    "Reassembled transfer exceeded maximum limit of {MAX_REASSEMBLED_BYTES} bytes"
                )));
            }
            *slot = Some(decoded);
            entry.received_chunks += 1;
        }

        if entry.received_chunks == entry.total_chunks {
            let completed = self
                .pending
                .remove(&frame.transfer_id)
                .ok_or_else(|| CoreError::Ipc("Missing completed transfer".into()))?;
            let mut merged = Vec::with_capacity(completed.total_bytes);
            for bytes in completed.slots.into_iter().flatten() {
                merged.extend_from_slice(&bytes);
            }
            return Ok(Some(merged));
        }

        Ok(None)
    }

    pub fn pending_count(&self) -> usize {
        self.pending.len()
    }
}

/// Serialize a message and write it to the Native Messaging stdout stream,
/// automatically chunking into `< 1 MB` [`ChunkFrame`]s whenever needed.
pub fn write_message_frame<W: Write, T: Serialize>(
    writer: &mut W,
    message: &T,
) -> CoreResult<usize> {
    let raw_json = serde_json::to_vec(message)?;
    // Fast path: if a Single frame fits safely below 1 MiB, emit directly.
    if raw_json.len() <= MAX_CHUNK_PAYLOAD_BYTES {
        let single = WireFrame::Single {
            payload: serde_json::from_slice(&raw_json)?,
        };
        let encoded = serde_json::to_vec(&single)?;
        if encoded.len() <= MAX_NATIVE_MESSAGE_BYTES {
            write_raw_frame(writer, &encoded)?;
            return Ok(1);
        }
    }

    // Chunked path: split raw UTF-8 JSON bytes into Base64 chunks.
    let chunks = split_into_chunks(&raw_json, None);
    let count = chunks.len();
    for chunk in chunks {
        let frame = WireFrame::Chunk(chunk);
        let encoded = serde_json::to_vec(&frame)?;
        write_raw_frame(writer, &encoded)?;
    }
    Ok(count)
}

/// Read and reassemble the next complete logical message from the Native Messaging stdin stream.
/// Returns `Ok(None)` on clean EOF.
pub fn read_message_frame<R: Read, T: DeserializeOwned>(
    reader: &mut R,
    reassembler: &mut ChunkReassembler,
) -> CoreResult<Option<T>> {
    loop {
        let Some(raw) = read_raw_frame(reader)? else {
            return Ok(None);
        };

        // Support both wrapped WireFrame and raw direct JSON messages (for simple CLI tests).
        if let Ok(wire) = serde_json::from_slice::<WireFrame>(&raw) {
            match wire {
                WireFrame::Single { payload } => {
                    let parsed: T = serde_json::from_value(payload)?;
                    return Ok(Some(parsed));
                }
                WireFrame::Chunk(chunk) => {
                    if let Some(full_bytes) = reassembler.push(chunk)? {
                        let parsed: T = serde_json::from_slice(&full_bytes)?;
                        return Ok(Some(parsed));
                    }
                }
            }
        } else {
            let parsed: T = serde_json::from_slice(&raw)?;
            return Ok(Some(parsed));
        }
    }
}
