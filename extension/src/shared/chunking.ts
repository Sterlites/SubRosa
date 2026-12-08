import type { ChunkFrame, WireFrame } from "./types.js";

/** Chrome Native Messaging limit is 1 MiB. 640 KiB raw -> ~875 KiB Base64 + JSON envelope. */
export const MAX_CHUNK_PAYLOAD_BYTES = 640 * 1024;
export const MAX_NATIVE_MESSAGE_BYTES = 1_048_576;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Encode any JSON-serializable payload into one or more WireFrames strictly below 1 MiB.
 */
export function encodeWireFrames(
  payload: unknown,
  transferId?: string,
  maxChunkBytes: number = MAX_CHUNK_PAYLOAD_BYTES
): WireFrame[] {
  const jsonText = JSON.stringify(payload);
  const rawBytes = encoder.encode(jsonText);

  if (rawBytes.length <= maxChunkBytes) {
    return [{ frame_type: "single", payload }];
  }

  const id = transferId ?? `tx-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const totalChunks = Math.ceil(rawBytes.length / maxChunkBytes);
  const frames: WireFrame[] = [];

  for (let i = 0; i < totalChunks; i++) {
    const start = i * maxChunkBytes;
    const end = Math.min(start + maxChunkBytes, rawBytes.length);
    const slice = rawBytes.subarray(start, end);
    frames.push({
      frame_type: "chunk",
      transfer_id: id,
      chunk_index: i,
      total_chunks: totalChunks,
      data_b64: bytesToBase64(slice),
    });
  }

  return frames;
}

interface PendingTransfer {
  totalChunks: number;
  received: number;
  slots: Array<Uint8Array | undefined>;
}

/**
 * Reassembles inbound Chrome Native Messaging WireFrames (both single and chunked).
 */
export class ChunkReassembler {
  private readonly pending = new Map<string, PendingTransfer>();

  pushFrame(frame: WireFrame): unknown | null {
    if (frame.frame_type === "single") {
      return frame.payload;
    }
    return this.pushChunk(frame);
  }

  pushChunk(frame: ChunkFrame): unknown | null {
    if (frame.total_chunks <= 0) {
      throw new Error("ChunkFrame total_chunks must be >= 1");
    }
    if (frame.chunk_index < 0 || frame.chunk_index >= frame.total_chunks) {
      throw new Error(`Chunk index ${frame.chunk_index} out of range`);
    }

    let state = this.pending.get(frame.transfer_id);
    if (!state) {
      state = {
        totalChunks: frame.total_chunks,
        received: 0,
        slots: new Array<Uint8Array | undefined>(frame.total_chunks),
      };
      this.pending.set(frame.transfer_id, state);
    }

    if (state.totalChunks !== frame.total_chunks) {
      this.pending.delete(frame.transfer_id);
      throw new Error("Mismatched total_chunks in ChunkFrame");
    }

    if (state.slots[frame.chunk_index] === undefined) {
      state.slots[frame.chunk_index] = base64ToBytes(frame.data_b64);
      state.received += 1;
    }

    if (state.received === state.totalChunks) {
      this.pending.delete(frame.transfer_id);
      let totalLength = 0;
      for (const slot of state.slots) {
        if (slot) totalLength += slot.length;
      }
      const merged = new Uint8Array(totalLength);
      let offset = 0;
      for (const slot of state.slots) {
        if (slot) {
          merged.set(slot, offset);
          offset += slot.length;
        }
      }
      return JSON.parse(decoder.decode(merged)) as unknown;
    }

    return null;
  }

  get pendingCount(): number {
    return this.pending.size;
  }
}
