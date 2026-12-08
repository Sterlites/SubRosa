import type { AnonymizeResult, DetectedEntityDto } from "../shared/types.js";

export interface NamedAnonymizeResult {
  filename: string;
  result: AnonymizeResult;
}

export function isSupportedDocumentFile(file: { name: string; type: string }): boolean {
  const lower = file.name.toLowerCase();
  return (
    file.type === "application/pdf" ||
    file.type === "text/plain" ||
    lower.endsWith(".pdf") ||
    lower.endsWith(".txt")
  );
}

export function isTextDocument(file: { filename: string; mimeType: string }): boolean {
  return (
    file.mimeType === "text/plain" || file.filename.toLowerCase().endsWith(".txt")
  );
}

/**
 * Combine one or more file anonymization results into a single preview payload.
 * When multiple files are provided, prepends `--- <filename> ---` headers and shifts
 * entity offsets so interactive pills stay aligned.
 */
export function combineFileAnonymizeResults(
  items: NamedAnonymizeResult[]
): AnonymizeResult {
  if (items.length === 0) {
    return {
      masked_text: "",
      entities: [],
      preserved_dates_count: 0,
      pages_processed: 0,
      ocr_escalated_pages: [],
      cache_hit: false,
    };
  }

  if (items.length === 1) {
    return items[0]!.result;
  }

  let combinedText = "";
  const combinedEntities: DetectedEntityDto[] = [];
  let totalPreservedDates = 0;
  let totalPages = 0;
  const escalatedPages: number[] = [];
  let allCacheHits = true;

  for (let i = 0; i < items.length; i++) {
    const { filename, result } = items[i]!;
    const separator = i === 0 ? "" : "\n\n";
    const header = `--- ${filename} ---\n`;
    combinedText += separator + header;

    const baseOffset = combinedText.length;
    combinedText += result.masked_text;

    for (const ent of result.entities) {
      combinedEntities.push({
        ...ent,
        start: ent.start + baseOffset,
        end: ent.end + baseOffset,
      });
    }

    totalPreservedDates += result.preserved_dates_count;
    totalPages += result.pages_processed;
    escalatedPages.push(...result.ocr_escalated_pages);
    if (!result.cache_hit) {
      allCacheHits = false;
    }
  }

  return {
    masked_text: combinedText,
    entities: combinedEntities,
    preserved_dates_count: totalPreservedDates,
    pages_processed: totalPages,
    ocr_escalated_pages: escalatedPages,
    cache_hit: allCacheHits,
  };
}
