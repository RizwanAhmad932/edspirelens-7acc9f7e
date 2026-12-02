import { describe, expect, it } from "vitest";
import {
  decideVideoAnalysisCache,
  VIDEO_ANALYSIS_CACHE_STALE_AFTER_MS,
  type VideoAnalysisCacheRecord,
} from "../../supabase/functions/_shared/videoAnalysisCache";

const now = Date.parse("2026-12-02T06:30:00.000Z");
const analysis = {
  title: "Forces and Motion",
  duration: "12:30",
  summary: ["Newton's laws"],
  notes: ["Net force equals mass times acceleration."],
  transcript: [{ timestamp: "00:00", seconds: 0, text: "Today we study force." }],
};

describe("shared video analysis cache decisions", () => {
  it("reuses completed study materials", () => {
    const record: VideoAnalysisCacheRecord = {
      status: "ready",
      analysis,
      updated_at: new Date(now - 10_000).toISOString(),
    };

    expect(decideVideoAnalysisCache(record, now)).toBe("reuse");
  });

  it("waits instead of starting duplicate work while another analysis is fresh", () => {
    const record: VideoAnalysisCacheRecord = {
      status: "processing",
      analysis: null,
      updated_at: new Date(now - 10_000).toISOString(),
    };

    expect(decideVideoAnalysisCache(record, now)).toBe("wait");
  });

  it("allows abandoned work to be reclaimed after the lease becomes stale", () => {
    const record: VideoAnalysisCacheRecord = {
      status: "processing",
      analysis: null,
      updated_at: new Date(now - VIDEO_ANALYSIS_CACHE_STALE_AFTER_MS - 1).toISOString(),
    };

    expect(decideVideoAnalysisCache(record, now)).toBe("claim");
  });

  it("allows failed or incomplete cache records to be retried", () => {
    expect(decideVideoAnalysisCache({
      status: "failed",
      analysis: null,
      updated_at: new Date(now).toISOString(),
    }, now)).toBe("claim");

    expect(decideVideoAnalysisCache({
      status: "ready",
      analysis: null,
      updated_at: new Date(now).toISOString(),
    }, now)).toBe("claim");
  });
});