export interface SharedVideoAnalysis {
  title: string;
  duration: string | null;
  summary: string[];
  notes: string[];
  transcript: { timestamp: string; seconds: number; text: string }[];
}

export interface VideoAnalysisCacheRecord {
  status: "processing" | "ready" | "failed";
  analysis: SharedVideoAnalysis | null;
  updated_at: string;
}

export type VideoAnalysisCacheDecision = "reuse" | "wait" | "claim";

export const VIDEO_ANALYSIS_CACHE_STALE_AFTER_MS = 3 * 60 * 1000;

function isReusableAnalysis(value: SharedVideoAnalysis | null): value is SharedVideoAnalysis {
  return Boolean(
    value &&
      typeof value.title === "string" &&
      Array.isArray(value.summary) &&
      Array.isArray(value.notes) &&
      Array.isArray(value.transcript),
  );
}

export function decideVideoAnalysisCache(
  record: VideoAnalysisCacheRecord | null,
  now = Date.now(),
): VideoAnalysisCacheDecision {
  if (!record) return "claim";
  if (record.status === "ready" && isReusableAnalysis(record.analysis)) return "reuse";

  const updatedAt = Date.parse(record.updated_at);
  const isFreshProcessing =
    record.status === "processing" &&
    Number.isFinite(updatedAt) &&
    now - updatedAt < VIDEO_ANALYSIS_CACHE_STALE_AFTER_MS;

  return isFreshProcessing ? "wait" : "claim";
}