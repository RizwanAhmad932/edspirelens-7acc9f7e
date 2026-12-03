import { describe, expect, it } from "vitest";
import { extractVideoId } from "@/components/YouTubeEmbed";

describe("YouTube video preview links", () => {
  it("accepts standard watch and short links", () => {
    expect(extractVideoId("https://www.youtube.com/watch?v=abcdefghijk")).toBe("abcdefghijk");
    expect(extractVideoId("https://youtu.be/abcdefghijk")).toBe("abcdefghijk");
  });

  it("rejects links that do not identify a YouTube video", () => {
    expect(extractVideoId("https://example.com/watch?v=abcdefghijk")).toBeNull();
    expect(extractVideoId("not a video link")).toBeNull();
  });
});