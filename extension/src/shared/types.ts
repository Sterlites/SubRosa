export const NATIVE_HOST_NAME = "com.legalprivacyshield.host";

export interface ChunkFrame {
  transfer_id: string;
  chunk_index: number;
  total_chunks: number;
  data_b64: string;
}

export type WireFrame =
  | { frame_type: "single"; payload: unknown }
  | ({ frame_type: "chunk" } & ChunkFrame);

export interface ThreadTurn {
  role: string;
  content: string;
}

export type HandoffMode = "full" | "compact";

export type RequestPayload =
  | { action: "health" }
  | {
      action: "anonymize_pdf";
      params: {
        filename: string;
        pdf_base64: string;
        include_ai_token_note?: boolean;
      };
    }
  | {
      action: "anonymize_text";
      params: {
        text: string;
        include_ai_token_note?: boolean;
      };
    }
  | {
      action: "deanonymize_text";
      params: {
        text: string;
      };
    }
  | {
      action: "safe_copy";
      params: {
        text: string;
        deanonymize?: boolean;
      };
    }
  | {
      action: "vault_list";
      params: {
        query?: string | null;
      };
    }
  | {
      action: "vault_upsert";
      params: {
        token?: string | null;
        entity_type: string;
        plaintext: string;
      };
    }
  | {
      action: "vault_unmask";
      params: {
        token: string;
        allowlist?: boolean;
      };
    }
  | {
      action: "session_delete";
      params: {
        target_session_id: string;
      };
    }
  | { action: "session_list" }
  | {
      action: "custom_term_add";
      params: {
        term: string;
        entity_type: string;
      };
    }
  | {
      action: "custom_term_delete";
      params: {
        term: string;
      };
    }
  | {
      action: "allowlist_remove";
      params: {
        value: string;
      };
    }
  | {
      action: "thread_capture";
      params: {
        provider: string;
        title: string;
        turns: ThreadTurn[];
      };
    }
  | { action: "thread_list" }
  | {
      action: "thread_handoff";
      params: {
        checkpoint_id: string;
        mode: HandoffMode;
        task_template?: "continue" | "critique" | "verify" | "synthesize";
      };
    };

export type RequestEnvelope = {
  request_id: string;
  session_id: string;
} & RequestPayload;

export type ProgressStage =
  | "parsing_pdf"
  | "running_ocr"
  | "escalating_ocr_dpi"
  | "scanning_pii"
  | "updating_vault"
  | "complete";

export interface StreamEvent {
  request_id: string;
  stage: ProgressStage;
  percent: number;
  message: string;
  current_page?: number;
  total_pages?: number;
}

export interface DetectedEntityDto {
  token: string;
  entity_type: string;
  start: number;
  end: number;
  confidence: number;
  source: string;
  preview_hint: string;
}

export interface AnonymizeResult {
  masked_text: string;
  entities: DetectedEntityDto[];
  preserved_dates_count: number;
  pages_processed: number;
  ocr_escalated_pages: number[];
  cache_hit: boolean;
}

export interface DeanonymizeResult {
  restored_text: string;
  replacements_made: number;
  fuzzy_matches: number;
  unresolved_tokens?: string[];
}

export interface VaultEntryDto {
  token: string;
  entity_type: string;
  plaintext: string;
  created_at: string;
  usage_count: number;
}

export interface SessionSummaryDto {
  session_id: string;
  mapping_count: number;
  checkpoint_count: number;
}

export interface HealthPayload {
  status: string;
  version: string;
  build_commit?: string;
  build_time?: string;
  protocol_version?: string;
  uptime_secs: number;
  ner_backend: string;
  ner_is_fallback?: boolean;
  ocr_backend: string;
  vault_encrypted: boolean;
  os_platform: string;
}

export interface ThreadCheckpointDto {
  checkpoint_id: string;
  session_id: string;
  provider: string;
  title: string;
  turn_count: number;
  rescan_redactions: number;
  created_at: string;
}

export type ResponsePayload =
  | { type: "health"; value: HealthPayload }
  | { type: "anonymized"; value: AnonymizeResult }
  | { type: "deanonymized"; value: DeanonymizeResult }
  | {
      type: "safe_copied";
      value: { bytes_written: number; cloud_history_excluded: boolean };
    }
  | {
      type: "vault_entries";
      value: {
        entries: VaultEntryDto[];
        custom_terms: string[];
        allowlisted: string[];
      };
    }
  | { type: "vault_entry"; value: VaultEntryDto }
  | {
      type: "vault_unmasked";
      value: { token: string; plaintext: string; allowlisted: boolean };
    }
  | {
      type: "session_deleted";
      value: { session_id: string; removed_mappings: number };
    }
  | {
      type: "sessions";
      value: { sessions: SessionSummaryDto[] };
    }
  | {
      type: "custom_term_updated";
      value: { custom_terms: string[] };
    }
  | {
      type: "allowlist_updated";
      value: { allowlisted: string[] };
    }
  | { type: "thread_captured"; value: ThreadCheckpointDto }
  | {
      type: "thread_checkpoints";
      value: { checkpoints: ThreadCheckpointDto[] };
    }
  | {
      type: "thread_handoff_brief";
      value: {
        checkpoint_id: string;
        mode: HandoffMode;
        brief: string;
        turn_count: number;
        rescan_redactions: number;
      };
    };

export interface ResponseEnvelope {
  request_id: string;
  ok: boolean;
  data?: ResponsePayload;
  error?: string;
}

export type HostMessage =
  | ({ kind: "response" } & ResponseEnvelope)
  | ({ kind: "stream" } & StreamEvent);

export interface AssistantDeltaEvent {
  type: "lps:assistant_delta";
  provider: "gemini" | "claude" | "chatgpt";
  messageId: string;
  maskedText: string;
  timestamp: number;
}

export interface DroppedFileEvent {
  type: "lps:dropped_file";
  filename: string;
  mimeType: string;
  base64: string;
}

export interface DroppedFilesEvent {
  type: "lps:dropped_files";
  files: Array<{
    filename: string;
    mimeType: string;
    base64: string;
  }>;
}
