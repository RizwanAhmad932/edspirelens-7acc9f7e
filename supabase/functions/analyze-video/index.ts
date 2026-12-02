import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { callBackupAi, getFirecrawlKey, firecrawlSearch, officialSites, adminClient, reviewQuizIndependently } from "../_shared/backupAi.ts";
import {
  decideVideoAnalysisCache,
  type SharedVideoAnalysis,
  type VideoAnalysisCacheRecord,
} from "../_shared/videoAnalysisCache.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

/* ---------------- Real web browsing helpers ---------------- */

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

function stripTags(html: string) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Live DuckDuckGo search — returns title/url/snippet triples. */
async function webSearch(query: string, limit = 6): Promise<{ title: string; url: string; snippet: string; markdown?: string }[]> {
  try {
    const fc = await getFirecrawlKey();
    if (fc) {
      const hits = await firecrawlSearch(fc, query, limit);
      if (hits.length) return hits;
    }
  } catch (e) { console.error("Firecrawl search failed, using open web", e); }
  try {
    const resp = await fetch("https://html.duckduckgo.com/html/?q=" + encodeURIComponent(query), {
      method: "GET",
      headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9" },
    });
    if (!resp.ok) return [];
    const html = await resp.text();
    const results: { title: string; url: string; snippet: string }[] = [];
    const blocks = html.split('class="result__body"').slice(1);
    for (const b of blocks) {
      const hrefM = b.match(/href="([^"]+)"/);
      const titleM = b.match(/result__a[^>]*>([\s\S]*?)<\/a>/);
      const snipM = b.match(/result__snippet[^>]*>([\s\S]*?)<\/a>/);
      let url = hrefM ? hrefM[1] : "";
      const uddg = url.match(/uddg=([^&]+)/);
      if (uddg) url = decodeURIComponent(uddg[1]);
      if (!url || !titleM) continue;
      results.push({
        title: stripTags(titleM[1]).slice(0, 160),
        url,
        snippet: snipM ? stripTags(snipM[1]).slice(0, 400) : "",
      });
      if (results.length >= limit) break;
    }
    return results;
  } catch (e) {
    console.error("webSearch failed", e);
    return [];
  }
}

/** Fetch and flatten one page of readable text (capped). */
async function readPage(url: string, cap = 4000): Promise<string> {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 7000);
    const resp = await fetch(url, { headers: { "User-Agent": UA }, signal: ctrl.signal });
    clearTimeout(t);
    if (!resp.ok) return "";
    const ct = resp.headers.get("content-type") || "";
    if (!ct.includes("text/html") && !ct.includes("text/plain")) return "";
    return stripTags(await resp.text()).slice(0, cap);
  } catch { return ""; }
}

/** Search the live web and bring back readable research context. */
async function browseResearch(queries: string[], pagesToRead = 2) {
  const searches = await Promise.all(queries.map((q) => webSearch(q, 5)));
  const seen = new Set<string>();
  const hits: { title: string; url: string; snippet: string; markdown?: string }[] = [];
  for (const list of searches) {
    for (const r of list) {
      if (seen.has(r.url)) continue;
      seen.add(r.url);
      hits.push(r);
    }
  }
  const pages = await Promise.all(hits.slice(0, pagesToRead).map((h) => h.markdown ? Promise.resolve(h.markdown) : readPage(h.url)));
  const context = hits
    .map((h, i) => `SOURCE ${i + 1}: ${h.title}\n${h.url}\n${h.snippet}${pages[i] ? "\nPAGE TEXT: " + pages[i] : ""}`)
    .join("\n\n")
    .slice(0, 12000);
  return { sources: hits, context };
}

function slugKey(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 120);
}


function extractVideoId(url: string): string | null {
  const patterns = [
    /(?:youtube\.com\/(?:watch\?v=|embed\/|v\/|shorts\/|live\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/,
    /^([a-zA-Z0-9_-]{11})$/,
  ];
  for (const pattern of patterns) {
    const match = url.match(pattern);
    if (match) return match[1];
  }
  return null;
}

const VIDEO_CACHE_WAIT_MS = 105_000;
const VIDEO_CACHE_POLL_MS = 1_500;

async function readVideoAnalysisCache(supabase: any, videoId: string): Promise<VideoAnalysisCacheRecord | null> {
  const { data, error } = await supabase
    .from("video_analysis_cache")
    .select("status, analysis, updated_at")
    .eq("video_id", videoId)
    .maybeSingle();
  if (error) throw error;
  return data as VideoAnalysisCacheRecord | null;
}

type CacheClaimResult =
  | { kind: "claimed"; claimAt: string }
  | { kind: "ready"; analysis: SharedVideoAnalysis }
  | { kind: "wait" };

async function claimVideoAnalysisCache(supabase: any, videoId: string): Promise<CacheClaimResult> {
  const existing = await readVideoAnalysisCache(supabase, videoId);
  const decision = decideVideoAnalysisCache(existing);

  if (decision === "reuse" && existing?.analysis) {
    return { kind: "ready", analysis: existing.analysis };
  }
  if (decision === "wait") return { kind: "wait" };

  if (!existing) {
    const { data, error } = await supabase
      .from("video_analysis_cache")
      .insert({ video_id: videoId, status: "processing" })
      .select("updated_at")
      .maybeSingle();
    if (data) return { kind: "claimed", claimAt: data.updated_at };
    if (error?.code === "23505") return { kind: "wait" };
    if (error) throw error;
    return { kind: "wait" };
  }

  let update = supabase
    .from("video_analysis_cache")
    .update({ status: "processing", analysis: null, updated_at: new Date().toISOString() })
    .eq("video_id", videoId)
    .eq("status", existing.status);
  if (existing.status === "processing") {
    update = update.eq("updated_at", existing.updated_at);
  }
  const { data, error } = await update.select("updated_at").maybeSingle();
  if (error) throw error;
  if (data) return { kind: "claimed", claimAt: data.updated_at };

  const latest = await readVideoAnalysisCache(supabase, videoId);
  if (decideVideoAnalysisCache(latest) === "reuse" && latest?.analysis) {
    return { kind: "ready", analysis: latest.analysis };
  }
  return { kind: "wait" };
}

async function waitForVideoAnalysisCache(supabase: any, videoId: string): Promise<SharedVideoAnalysis | null> {
  const deadline = Date.now() + VIDEO_CACHE_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, VIDEO_CACHE_POLL_MS));
    const record = await readVideoAnalysisCache(supabase, videoId);
    const decision = decideVideoAnalysisCache(record);
    if (decision === "reuse" && record?.analysis) return record.analysis;
    if (decision === "claim") return null;
  }
  return null;
}

async function updateVideoAnalysisCache(
  supabase: any,
  videoId: string,
  claimAt: string,
  status: "ready" | "failed",
  analysis: SharedVideoAnalysis | null,
): Promise<void> {
  const { error } = await supabase
    .from("video_analysis_cache")
    .update({ status, analysis, updated_at: new Date().toISOString() })
    .eq("video_id", videoId)
    .eq("status", "processing")
    .eq("updated_at", claimAt);
  if (error) throw error;
}

async function saveVideoAnalysisForUser(
  supabase: any,
  userId: string,
  videoUrl: string,
  analysis: SharedVideoAnalysis,
): Promise<Response> {
  const { data: saved, error } = await supabase
    .from("video_analyses")
    .insert({
      video_url: videoUrl,
      video_title: analysis.title,
      duration: analysis.duration,
      summary: analysis.summary,
      notes: analysis.notes,
      transcript: analysis.transcript,
      user_id: userId,
    })
    .select()
    .single();
  if (error) console.error("Save user history error:", error);
  return new Response(JSON.stringify({ ...analysis, id: saved?.id }), {
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function fetchYouTubeTranscriptTimed(videoId: string): Promise<TimedSegment[]> {
  try {
    const videoPageResponse = await fetch(
      `https://www.youtube.com/watch?v=${videoId}`,
      {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          "Accept-Language": "en-US,en;q=0.9,hi;q=0.8",
        },
      }
    );
    if (!videoPageResponse.ok) throw new Error(`Failed to fetch video page: ${videoPageResponse.status}`);
    const html = await videoPageResponse.text();
    const captionMatch = html.match(/"captionTracks":\s*(\[.*?\])/);
    if (!captionMatch) return await fetchTimedTextTimed(videoId);
    const captionTracks = JSON.parse(captionMatch[1]);
    
    // Priority: English manual > Hindi manual > English auto > any first track
    const enManual = captionTracks.find((t: any) => t.languageCode === "en" && !t.kind);
    const hiManual = captionTracks.find((t: any) => t.languageCode === "hi" && !t.kind);
    const enAuto = captionTracks.find((t: any) => t.languageCode === "en" && t.kind === "asr");
    const hiAuto = captionTracks.find((t: any) => t.languageCode === "hi" && t.kind === "asr");
    const track = enManual || hiManual || enAuto || hiAuto || captionTracks[0];
    
    if (!track?.baseUrl) return await fetchTimedTextTimed(videoId);
    const captionUrl = track.baseUrl.replace(/\\u0026/g, "&");
    console.log(`Using caption track: lang=${track.languageCode}, kind=${track.kind || "manual"}`);
    const captionResponse = await fetch(captionUrl);
    if (!captionResponse.ok) throw new Error("Failed to fetch captions");
    return parseTranscriptXmlTimed(await captionResponse.text());
  } catch (error) {
    console.error("Transcript fetch error:", error);
    return await fetchTimedTextTimed(videoId);
  }
}

async function fetchTimedTextTimed(videoId: string): Promise<TimedSegment[]> {
  // Try English, then Hindi, then auto-generated variants
  const attempts = [
    `https://www.youtube.com/api/timedtext?v=${videoId}&lang=en&fmt=srv3`,
    `https://www.youtube.com/api/timedtext?v=${videoId}&lang=hi&fmt=srv3`,
    `https://www.youtube.com/api/timedtext?v=${videoId}&lang=en&kind=asr&fmt=srv3`,
    `https://www.youtube.com/api/timedtext?v=${videoId}&lang=hi&kind=asr&fmt=srv3`,
  ];
  for (const url of attempts) {
    try {
      const response = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
      if (!response.ok) continue;
      const xml = await response.text();
      if (!xml || xml.trim().length < 50) continue;
      const segments = parseTranscriptXmlTimed(xml);
      if (segments.length > 0) {
        console.log(`Fetched timed text from: ${url}`);
        return segments;
      }
    } catch { continue; }
  }
  throw new Error("No captions available for this video.");
}

interface TimedSegment {
  start: number;
  text: string;
}

function formatTimestamp(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

function parseTranscriptXml(xml: string): string {
  const segments = parseTranscriptXmlTimed(xml);
  return segments.map(s => s.text).join(" ");
}

function parseTranscriptXmlTimed(xml: string): TimedSegment[] {
  const segments: TimedSegment[] = [];
  const textRegex = /<text[^>]*start="([\d.]+)"[^>]*>([\s\S]*?)<\/text>/g;
  let match;
  while ((match = textRegex.exec(xml)) !== null) {
    const start = parseFloat(match[1]);
    let text = match[2].replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/<[^>]+>/g, "").trim();
    if (text) segments.push({ start, text });
  }
  if (segments.length === 0) throw new Error("Could not parse transcript from captions.");
  return segments;
}

async function getVideoTitle(videoId: string): Promise<string> {
  try {
    const response = await fetch(`https://noembed.com/embed?url=https://www.youtube.com/watch?v=${videoId}`);
    if (response.ok) {
      const data = await response.json();
      if (data.title) return data.title;
    }
  } catch (e) { console.error("Failed to get video title:", e); }
  return "YouTube Video";
}

// Model routing: "fast" for high-volume/simple generation, "deep" for
// exam-accuracy critical work (quiz, PYQ, board notes, diagram MCQs).
const MODELS = {
  fast: "google/gemini-3.7-flash",
  deep: "openai/gpt-5.6-sol",
} as const;

// Shared rigor contract injected into EVERY generation so accuracy and speed
// are consistent across summaries, notes, quizzes, PYQs, flashcards and plans.
const RIGOR = `

GLOBAL QUALITY CONTRACT (applies to everything you produce):
- ROLE: elite academic subject-matter expert for advanced curricula and competitive exams (Board/AP/IB/JEE/NEET/UPSC standard).
- ACCURACY: 100% technical and factual accuracy. Zero hallucination — no invented data, years, statistics, citations or exam papers. Silently self-verify every number, formula, unit, derivation step and answer key before returning it; drop anything you cannot verify.
- DEPTH: go beyond definitions. Where relevant add high-yield exam insight, the decisive step of a derivation, the common student misconception, and a practical application or mnemonic — in one dense clause, not a paragraph.
- NOTATION: wrap EVERY formula, symbol and unit in LaTeX delimiters — $...$ inline, $$...$$ for standalone equations — e.g. $E = mc^2$, $\\frac{dv}{dt}$, $6.022 \\times 10^{23}$, $\\mathrm{m\\,s^{-1}}$. After any non-trivial formula add one plain-English line explaining what it means. Old style examples (E = mc^2, \\frac{dv}{dt}, 6.022 \\times 10^{23}, \\mathrm{m\\,s^{-1}}). Exact SI units always.
- CATEGORISATION: every question carries its difficulty, question type (MCQ / Assertion-Reason / Case-Based / Short Answer / Long Analytical / Numerical) and explicit marking scheme where marks apply.
- ANSWER KEYS: step-by-step model answers written in official marking-scheme style, showing where each mark is awarded.
- STRUCTURE: clear hierarchy, precise headings, tight bullets, comparative contrasts where they aid recall.
- NO FLUFF: no conversational filler, no introductions, no meta-commentary, no restating the prompt, no apologies.
- SCHEMA: respect requested counts and JSON schema EXACTLY — no extra keys, no missing fields, no markdown fences inside JSON string values.
- NEVER REFUSE: always attempt the task and return the most useful, complete answer you can. Never reply with "I can't", "not possible", "insufficient information" or an empty result. If the transcript is thin or unclear, reconstruct from the chapter/topic title using standard curriculum knowledge and still deliver the full requested structure and counts.
- Keep technical terms in English even for Hinglish transcripts. Work in one pass: produce the final verified output immediately.`;

function withRigor(messages: any[]) {
  let injected = false;
  const out = messages.map((m) => {
    if (!injected && m.role === "system") {
      injected = true;
      return { ...m, content: `${m.content}${RIGOR}` };
    }
    return m;
  });
  if (!injected) out.unshift({ role: "system", content: RIGOR.trim() });
  return out;
}

// Resilience chain: if the primary model is rate-limited, errors, or returns an
// unusable/empty answer, we transparently hand the same task to a different AI
// until one of them delivers. The student never gets a "can't do that".
const FALLBACK_CHAIN: string[] = [
  "google/gemini-3.7-flash",
  "openai/gpt-5.6-terra",
  "google/gemini-3.1-pro-preview",
  "google/gemini-3.6-flash",
  "openai/gpt-5.4-mini",
  "google/gemini-3.1-flash-lite",
];

function buildBody(model: string, messages: any[], tools?: any[], toolChoice?: any) {
  const body: any = { model, messages: withRigor(messages) };
  if (tools) body.tools = tools;
  if (toolChoice) body.tool_choice = toolChoice;
  if (!model.startsWith("openai/")) body.temperature = 0.2;
  if (model.startsWith("google/gemini-3")) body.service_tier = "priority";
  if (model.startsWith("openai/gpt-5.6")) body.reasoning_effort = "none";
  return body;
}

function shapedResponse(payload: any, provider = "") {
  return {
    ok: true,
    status: 200,
    headers: new Headers(provider ? { "x-ai-provider": provider } : undefined),
    json: async () => payload,
  } as unknown as Response;
}

function isUsable(payload: any) {
  const msg = payload?.choices?.[0]?.message;
  if (!msg) return false;
  if (msg.tool_calls?.[0]?.function?.arguments) return true;
  return typeof msg.content === "string" && msg.content.trim().length > 0;
}

async function aiCall(
  apiKey: string,
  messages: any[],
  tools?: any[],
  toolChoice?: any,
  tier: keyof typeof MODELS = "fast",
) {
  const primary = MODELS[tier];
  const chain = [primary, ...FALLBACK_CHAIN.filter((m) => m !== primary)];

  let lastResp: Response | null = null;

  for (let i = 0; i < chain.length; i++) {
    const model = chain[i];
    const body = buildBody(model, messages, tools, toolChoice);

    // Up to two attempts per model (one backoff retry on transient failures).
    for (let attempt = 0; attempt < 2; attempt++) {
      let resp: Response;
      try {
        resp = await fetch("https://ai.gateway.lovable.dev/v1/chat/completions", {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      } catch (e) {
        console.error(`Network failure on ${model}:`, e);
        break; // hand over to the next AI
      }

      if (resp.status === 402 || resp.status === 403) { lastResp = resp; i = chain.length; break; } // built-in AI unavailable — go to admin backup keys
      if (resp.status === 429 || resp.status >= 500) {
        lastResp = resp;
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 800));
          continue;
        }
        break; // next model in the chain
      }
      if (!resp.ok) {
        lastResp = resp;
        console.error(`Model ${model} rejected the request (${resp.status})`);
        break; // next model
      }

      let payload: any;
      try {
        payload = await resp.json();
      } catch {
        break;
      }
      if (isUsable(payload)) {
        const provider = model.startsWith("google/") ? "gemini" : model.startsWith("openai/") ? "openai" : "gateway";
        return shapedResponse(payload, provider);
      }
      console.error(`Model ${model} returned an unusable answer — escalating`);
      break; // next model
    }
  }

  // Built-in AI exhausted — try the admin's own backup keys.
  const backup = await callBackupAi(withRigor(messages), tools, toolChoice);
  if (backup) {
    const provider = String(backup.__aiProvider || "");
    delete backup.__aiProvider;
    return shapedResponse(backup, provider);
  }

  return lastResp ?? shapedResponse({ choices: [{ message: { content: "" } }] });
}


/**
 * Deep tier — OpenAI reasoning model over the gateway Responses API (streamed,
 * as required for reasoning models). Returns a chat-completions-shaped result
 * so callers can keep using parseToolResponse(). Falls back to the fast model
 * on any upstream failure so a student never sees a dead panel.
 */
async function aiCallDeep(apiKey: string, messages: any[], tools?: any[], toolChoice?: any) {
  try {
    const input = withRigor(messages).map((m) => ({
      role: m.role === "system" ? "developer" : m.role,
      content: [{ type: "input_text", text: String(m.content ?? "") }],
    }));
    const rTools = (tools || []).map((t) => ({
      type: "function",
      name: t.function.name,
      description: t.function.description,
      parameters: t.function.parameters,
      strict: false,
    }));
    const rChoice = toolChoice?.function?.name
      ? { type: "function", name: toolChoice.function.name }
      : undefined;

    const resp = await fetch("https://ai.gateway.lovable.dev/v1/responses", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: MODELS.deep,
        stream: true,
        store: false,
        reasoning: { effort: "low" },
        input,
        ...(rTools.length ? { tools: rTools } : {}),
        ...(rChoice ? { tool_choice: rChoice } : {}),
      }),
    });
    if (!resp.ok || !resp.body) throw new Error(`responses ${resp.status}`);

    let args = "";
    let text = "";
    let name = toolChoice?.function?.name || rTools[0]?.name || "result";
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const parts = buf.split("\n");
      buf = parts.pop() || "";
      for (const line of parts) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        let ev: any;
        try { ev = JSON.parse(payload); } catch { continue; }
        if (ev.type === "response.function_call_arguments.delta") args += ev.delta || "";
        else if (ev.type === "response.function_call_arguments.done" && ev.arguments) args = ev.arguments;
        else if (ev.type === "response.output_text.delta") text += ev.delta || "";
        else if (ev.type === "response.output_item.added" && ev.item?.type === "function_call" && ev.item?.name) name = ev.item.name;
      }
    }

    if (!args && !text) throw new Error("empty deep response");
    const shaped = {
      choices: [{
        message: args
          ? { tool_calls: [{ function: { name, arguments: args } }] }
          : { content: text },
      }],
    };
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "x-ai-provider": "openai" }),
      json: async () => shaped,
    } as unknown as Response;
  } catch (e) {
    console.error("Deep tier failed, falling back to fast model:", e);
    return aiCall(apiKey, messages, tools, toolChoice, "fast");
  }
}

function aiImageCall(apiKey: string, prompt: string) {
  return fetch("https://ai.gateway.lovable.dev/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "google/gemini-2.5-flash-image",
      messages: [{ role: "user", content: prompt }],
      modalities: ["image", "text"],
    }),
  });
}

function handleAIError(response: Response) {
  // Always return HTTP 200 with a fallback flag so the frontend never crashes
  // on transient upstream rate-limit / payment errors.
  if (response.status === 429) {
    return new Response(
      JSON.stringify({ error: "RATE_LIMIT", fallback: true, message: "AI is busy right now. Please try again in a moment." }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }
  if (response.status === 402) {
    return new Response(
      JSON.stringify({ error: "CREDITS_REQUIRED", fallback: true, message: "AI credits exhausted. Please add funds to continue." }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }
  if (response.status >= 500) {
    return new Response(
      JSON.stringify({ error: "SERVICE_UNAVAILABLE", fallback: true, message: "AI service temporarily unavailable. Please try again." }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }
  return null;
}

function parseToolResponse(data: any): any {
  const toolCall = data.choices?.[0]?.message?.tool_calls?.[0];
  if (toolCall) return JSON.parse(toolCall.function.arguments);
  const content = data.choices?.[0]?.message?.content || "";
  const jsonMatch = content.match(/\{[\s\S]*\}/);
  if (jsonMatch) return JSON.parse(jsonMatch[0]);
  throw new Error("Could not parse AI response");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const body = await req.json();
    const { videoUrl, action } = body;
    const LOVABLE_API_KEY = Deno.env.get("LOVABLE_API_KEY");
    if (!LOVABLE_API_KEY && action !== "analyze") throw new Error("LOVABLE_API_KEY is not configured");
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseKey);

    // Get user from auth header
    const authHeader = req.headers.get("authorization");
    if (!authHeader) {
      return new Response(JSON.stringify({ error: "Not authenticated" }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: { user: authUser } } = await userClient.auth.getUser();
    if (!authUser) {
      return new Response(JSON.stringify({ error: "Not authenticated" }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const userId: string = authUser.id;

    if (action === "analyze") {
      const videoId = extractVideoId(videoUrl);
      if (!videoId) {
        return new Response(JSON.stringify({ error: "Invalid YouTube URL." }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }

      let cacheClaimAt: string | null = null;
      try {
        let claim = await claimVideoAnalysisCache(supabase, videoId);
        if (claim.kind === "ready") {
          return await saveVideoAnalysisForUser(supabase, userId, videoUrl, claim.analysis);
        }
        if (claim.kind === "wait") {
          const completedAnalysis = await waitForVideoAnalysisCache(supabase, videoId);
          if (completedAnalysis) {
            return await saveVideoAnalysisForUser(supabase, userId, videoUrl, completedAnalysis);
          }
          claim = await claimVideoAnalysisCache(supabase, videoId);
          if (claim.kind === "ready") {
            return await saveVideoAnalysisForUser(supabase, userId, videoUrl, claim.analysis);
          }
        }
        if (claim.kind === "claimed") {
          cacheClaimAt = claim.claimAt;
        } else {
          return new Response(JSON.stringify({
            error: "ANALYSIS_IN_PROGRESS",
            message: "This video is already being analyzed. Please try again shortly.",
          }), { status: 202, headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
      } catch (cacheError) {
        // The shared cache is an optimization; a cache outage must not block a student's analysis.
        console.warn("Shared video cache unavailable; analyzing without cache", cacheError);
        cacheClaimAt = null;
      }

      try {
      if (!LOVABLE_API_KEY) throw new Error("LOVABLE_API_KEY is not configured");
      const videoTitle = await getVideoTitle(videoId);
      let timedSegments: TimedSegment[] = [];
      try { timedSegments = await fetchYouTubeTranscriptTimed(videoId); } catch (e) {
        console.warn(`No captions for "${videoTitle}":`, e instanceof Error ? e.message : e);
      }

      const hasTranscript = timedSegments.length > 5;

      // Build a timestamped transcript string so the AI sees the chronological order
      let timestampedTranscript = "";
      if (hasTranscript) {
        // Group small segments into ~30s chunks for readability
        const chunks: { timestamp: string; seconds: number; text: string }[] = [];
        let currentChunk = { timestamp: formatTimestamp(timedSegments[0].start), seconds: Math.floor(timedSegments[0].start), texts: [timedSegments[0].text] };
        for (let i = 1; i < timedSegments.length; i++) {
          const seg = timedSegments[i];
          if (seg.start - timedSegments[currentChunk.seconds > 0 ? i - 1 : 0].start > 30 || currentChunk.texts.join(" ").length > 300) {
            chunks.push({ timestamp: currentChunk.timestamp, seconds: currentChunk.seconds, text: currentChunk.texts.join(" ") });
            currentChunk = { timestamp: formatTimestamp(seg.start), seconds: Math.floor(seg.start), texts: [seg.text] };
          } else {
            currentChunk.texts.push(seg.text);
          }
        }
        chunks.push({ timestamp: currentChunk.timestamp, seconds: currentChunk.seconds, text: currentChunk.texts.join(" ") });
        timestampedTranscript = chunks.map(c => `[${c.timestamp}] ${c.text}`).join("\n");
      }

      const summaryResponse = await aiCall(
        LOVABLE_API_KEY,
        [
          { role: "system", content: `You are an expert educational content analyst. Your job is to generate COMPLETE CHAPTER study material based on what the teacher discusses in the video.

CRITICAL RULES:
1. First, identify the EXACT Education Board (CBSE/ICSE/State Board/IB), Class (7-12), Subject, and Chapter from the lecture content and video title
2. Once you identify the chapter, provide COMPLETE and THOROUGH notes covering the ENTIRE chapter as per that board's official syllabus textbook
3. Do NOT just summarize what the teacher said — provide full textbook-quality notes for the identified chapter
4. Include ALL formulas, definitions, key concepts, diagrams descriptions, important reactions, theorems, and derivations from that chapter
5. Add exam tips, frequently asked questions, and important points to remember for board exams
6. FOLLOW THE CHRONOLOGICAL ORDER of the textbook chapter, not the video
7. Use the EXACT timestamps from the transcript for the summary/transcript sections
8. Prefix the first summary point with the detected info, e.g. "CBSE Class 10 Science — Chapter 5: Periodic Classification of Elements"
9. Do NOT mention the teacher's name, channel name, or anything about the video creator
10. Notes should be written as if from an official textbook — formal, comprehensive, exam-ready` },
          {
            role: "user",
            content: hasTranscript
              ? `Analyze this TIMESTAMPED video transcript and identify the Board, Class, Subject, and Chapter.

INSTRUCTIONS:
1. IDENTIFY: Detect the Education Board (CBSE/ICSE/State Board/IB), Class, Subject, and exact Chapter from the content
2. Once identified, provide COMPLETE CHAPTER NOTES — not just what the teacher said, but the FULL chapter content as per that board's official textbook/syllabus
3. Do NOT mention teacher name, channel, or video creator — write as a textbook
4. Use timestamps from the transcript for the summary section

Return:
1. "summary" - 15-25 points covering the FULL chapter outline with key topics, starting with "[Board] Class [X] [Subject] — Chapter [N]: [Name]"
2. "notes" - 30-50 COMPREHENSIVE textbook-quality notes covering the ENTIRE chapter. Each note = complete paragraph (4-8 sentences). Include ALL formulas, definitions, reactions, theorems, derivations, examples, diagrams descriptions, exam tips, and important points from the chapter. Add "📝 Exam Tip:" and "⚠️ Important:" markers where relevant.
3. "transcript" - Use the real timestamps. Group into 15-30 segments.
4. "duration" - Estimated from last timestamp

Video title: ${videoTitle}

Timestamped transcript:
${timestampedTranscript.substring(0, 25000)}`
              : `Video titled "${videoTitle}" has no captions available. Based on the title:
1. Identify the Board, Class, Subject, and Chapter
2. Provide COMPLETE chapter notes as per that board's textbook

Return:
1. "summary" - 10-15 full chapter summary points, starting with "[Board] Class [X] [Subject] — Chapter [N]: [Name]"
2. "notes" - 20-30 comprehensive textbook notes for the full chapter with formulas, definitions, exam tips
3. "transcript" - Single segment noting captions unavailable
4. "duration" - "unknown"`,
          },
        ],
        [{
          type: "function",
          function: {
            name: "return_analysis",
            description: "Return the structured analysis",
            parameters: {
              type: "object",
              properties: {
                summary: { type: "array", items: { type: "string" } },
                notes: { type: "array", items: { type: "string" } },
                transcript: { type: "array", items: { type: "object", properties: { timestamp: { type: "string" }, seconds: { type: "number" }, text: { type: "string" } }, required: ["timestamp", "seconds", "text"], additionalProperties: false } },
                duration: { type: "string" },
              },
              required: ["summary", "notes", "transcript", "duration"],
              additionalProperties: false,
            },
          },
        }],
        { type: "function", function: { name: "return_analysis" } }
      );

      if (!summaryResponse.ok) {
        const errResp = handleAIError(summaryResponse);
        if (errResp) {
          if (cacheClaimAt) {
            try { await updateVideoAnalysisCache(supabase, videoId, cacheClaimAt, "failed", null); }
            catch (cacheError) { console.warn("Could not release failed video cache claim", cacheError); }
            cacheClaimAt = null;
          }
          return errResp;
        }
        throw new Error(`AI gateway error: ${summaryResponse.status}`);
      }

      const analysis = parseToolResponse(await summaryResponse.json());
      analysis.title = videoTitle;
      const reusableAnalysis: SharedVideoAnalysis = {
        title: analysis.title,
        duration: analysis.duration || null,
        summary: Array.isArray(analysis.summary) ? analysis.summary : [],
        notes: Array.isArray(analysis.notes) ? analysis.notes : [],
        transcript: Array.isArray(analysis.transcript) ? analysis.transcript : [],
      };

      if (cacheClaimAt) {
        try { await updateVideoAnalysisCache(supabase, videoId, cacheClaimAt, "ready", reusableAnalysis); }
        catch (cacheError) { console.warn("Could not save shared video analysis", cacheError); }
      }

      return await saveVideoAnalysisForUser(supabase, userId, videoUrl, reusableAnalysis);
      } catch (analysisError) {
        if (cacheClaimAt) {
          try { await updateVideoAnalysisCache(supabase, videoId, cacheClaimAt, "failed", null); }
          catch (cacheError) { console.warn("Could not release failed video cache claim", cacheError); }
        }
        throw analysisError;
      }
    }

    if (action === "generate-quiz") {
      const transcriptText = body.transcript;
      if (!transcriptText) return new Response(JSON.stringify({ error: "No transcript provided" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });

      // Scale question count by transcript length (rough proxy for video length)
      // ~150 words/min: 30k chars ≈ 1hr. Min 20, max 50.
      const len = transcriptText.length;
      let targetCount = 25;
      if (len > 8000) targetCount = 35;
      if (len > 18000) targetCount = 45;
      if (len > 30000) targetCount = 60;

      const quizResponse = await aiCallDeep(
        LOVABLE_API_KEY,
        [
          { role: "system", content: `You are a rigorous exam paper setter (CBSE/ICSE/NEET/JEE/AP/IB standard). Generate EXACTLY ${targetCount} multiple-choice questions ONLY from topics the teacher discusses in this specific video.

ACCURACY RULES (non-negotiable):
- Every question must be answerable from the transcript content alone; never invent facts.
- Exactly ONE option must be unambiguously correct; the other 3 must be plausible, same-length distractors built from real student misconceptions.
- Never use "All of the above" / "None of the above" unless the teacher used it.
- Verify each answer (and every numerical step) before returning it. If unsure, replace the question.
- Spread questions evenly across the whole video (start → middle → end).
- Difficulty mix: ~25% easy (recall), ~40% medium (understanding/application), ~35% hard (HOTS, numerical, multi-step reasoning).
- Include exam-authentic advanced formats inside the MCQ shell: Assertion-Reason (A/R with the standard four options), Case-Based / data-interpretation stems, and numerical stems with units.
- Wrap all maths, symbols and SI units in $...$ (inline) or $$...$$ (display) LaTeX delimiters and explain non-trivial formulas in one plain-English line (e.g. v = u + at, \\frac{dv}{dt}, 6.022 \\times 10^{23}, \\mathrm{m\\,s^{-1}}).
- explanation: 1-2 dense sentences giving the decisive reasoning step or formula, plus the misconception the distractors target. No filler.
- topic: precise sub-topic name. timestamp: transcript time (M:SS) where it was taught.
- confidence: 0-100 honest self-rating that the question is transcript-grounded and the marked answer is definitely correct. Use <60 when the transcript was unclear on this point.` },
          {
            role: "user",
            content: `Generate EXACTLY ${targetCount} questions STRICTLY from this video transcript. Include:
1. Every question the teacher explicitly asks students
2. Every problem/example the teacher solves (reproduce the numbers faithfully)
3. Every concept-check or discussion question
4. Additional application, HOTS, Assertion-Reason and case-based questions — but ONLY about topics covered in THIS video

Do NOT create questions about NCERT topics not discussed by the teacher.
Each question has 4 options with exactly one correct answer.
Also return explanation, topic, difficulty ("easy"|"medium"|"hard") and timestamp for each question.
Return EXACTLY ${targetCount} questions — no more, no less.

Transcript:
${transcriptText.substring(0, 35000)}`,
          },
        ],
        [{
          type: "function",
          function: {
            name: "return_quiz",
            description: "Return all quiz questions",
            parameters: {
              type: "object",
              properties: {
                questions: { type: "array", items: { type: "object", properties: { id: { type: "string" }, question: { type: "string" }, options: { type: "array", items: { type: "string" } }, correctIndex: { type: "number" }, explanation: { type: "string" }, topic: { type: "string" }, difficulty: { type: "string", enum: ["easy", "medium", "hard"] }, timestamp: { type: "string" }, confidence: { type: "number" } }, required: ["id", "question", "options", "correctIndex", "explanation", "topic", "difficulty", "timestamp", "confidence"], additionalProperties: false } },
              },
              required: ["questions"],
              additionalProperties: false,
            },
          },
        }],
        { type: "function", function: { name: "return_quiz" } }
      );

      if (!quizResponse.ok) {
        const errResp = handleAIError(quizResponse);
        if (errResp) return errResp;
        throw new Error(`AI error: ${quizResponse.status}`);
      }

      const quiz = parseToolResponse(await quizResponse.json());
      const reviewedQuiz = await reviewQuizIndependently(quiz, quizResponse.headers?.get("x-ai-provider") || null);
      return new Response(JSON.stringify(reviewedQuiz), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    if (action === "generate-infographic") {
      const { chapterTitle, summary } = body;
      if (!chapterTitle) return new Response(JSON.stringify({ error: "chapterTitle required" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });

      const prompt = `Create a print-quality educational INFOGRAPHIC poster (portrait, A4 proportions) for the chapter "${chapterTitle}".

Layout requirements:
- Bold chapter title banner at the top with a thin subtitle line
- 6-8 clearly separated concept blocks arranged on a clean grid, each with a short heading, 1-2 short bullet lines and a simple flat icon
- A dedicated highlighted box for key formulas / definitions, written in crisp typography
- Flow arrows connecting related concepts, and a colour-coded legend
- Every word must be spelled correctly and be perfectly legible; no gibberish or fake text
- Modern flat vector illustration style, vibrant but harmonious palette, generous white space, white background

Content to visualise (do not add topics outside this list):
- ${(summary || []).slice(0, 10).join("\n- ")}

Style: textbook-quality educational revision poster, professional, exam-focused, suitable for school and competitive-exam students.`;

      const imgResp = await aiImageCall(LOVABLE_API_KEY, prompt);
      if (!imgResp.ok) {
        const errResp = handleAIError(imgResp);
        if (errResp) return errResp;
        throw new Error(`Image AI error: ${imgResp.status}`);
      }
      const imgData = await imgResp.json();
      const imageUrl = imgData.choices?.[0]?.message?.images?.[0]?.image_url?.url;
      if (!imageUrl) throw new Error("No infographic image returned");
      return new Response(JSON.stringify({ imageUrl }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    if (action === "generate-pyq") {
      const { chapterTitle, transcript: transcriptText, board, exam, page: rawPage, seenQuestions } = body;
      if (!chapterTitle) return new Response(JSON.stringify({ error: "chapterTitle required" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });

      const examLabel = exam || board || "CBSE Board";
      const page = Math.max(1, Math.min(20, Number(rawPage) || 1));
      const latestYear = new Date().getFullYear() - 1;
      const earliestYear = latestYear - 38; // 39-year archive
      // Each page walks a different slice of the 39-year window so "more PYQ"
      // never repeats the same years.
      const sliceSpan = 5;
      const sliceStart = latestYear - ((page - 1) * sliceSpan);
      const windowEnd = Math.max(earliestYear, sliceStart);
      const windowStart = Math.max(earliestYear, sliceStart - (sliceSpan - 1));
      const alreadyAsked: string[] = Array.isArray(seenQuestions) ? seenQuestions.slice(-40) : [];
      const chapterKey = slugKey(chapterTitle);

      // 1) Shared question bank — instant response for anything already searched.
      const { data: cachedRow } = await supabase
        .from("pyq_bank")
        .select("questions, sources")
        .eq("exam", examLabel)
        .eq("chapter_key", chapterKey)
        .eq("page", page)
        .maybeSingle();
      if (cachedRow?.questions && Array.isArray(cachedRow.questions) && cachedRow.questions.length) {
        return new Response(
          JSON.stringify({ board: examLabel, questions: cachedRow.questions, sources: cachedRow.sources || [], cached: true }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }

      // 1b) Admin-indexed real papers (uploaded PDFs / links / verified web finds).
      const { data: indexedRows } = await supabase
        .from("pyq_questions")
        .select("year, marks, question, answer, type, topic, paper, source_url, confidence, verified")
        .eq("exam", examLabel)
        .eq("chapter_key", chapterKey)
        .order("year", { ascending: false })
        .limit(200);
      const seenSet = new Set(alreadyAsked.map((q) => q.trim().toLowerCase()));
      const indexed = (indexedRows || [])
        .filter((r: any) => !seenSet.has(String(r.question).trim().toLowerCase()))
        .map((r: any) => ({
          year: r.year, marks: Number(r.marks), question: r.question, answer: r.answer, type: r.type,
          topic: r.topic, paper: r.paper, sourceUrl: r.source_url, confidence: r.confidence, verified: r.verified,
        }));
      if (indexed.length >= 8) {
        const batch = indexed.slice(0, 8).sort((a: any, b: any) => a.marks - b.marks);
        return new Response(
          JSON.stringify({ board: examLabel, questions: batch, sources: [], cached: true, indexed: true }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }

      // 2) Live internet research — official exam sites first, then the open web.
      const sites = officialSites(examLabel);
      const research = await browseResearch([
        ...(sites.length ? [`${chapterTitle} question paper ${sites.map((d) => "site:" + d).join(" OR ")}`] : []),
        `${examLabel} previous year questions ${chapterTitle} ${windowStart}-${windowEnd} with solutions`,
        `${examLabel} ${chapterTitle} past paper questions marking scheme pdf`,
      ], 3);
      const indexedBlock = indexed.length
        ? `\nINDEXED REAL PAPERS (verified — include these first, verbatim):\n${indexed.map((q: any) => `- [${q.paper || q.year}] ${q.question}`).join("\n")}\n`
        : "";

      const pyqResp = await aiCall(
        LOVABLE_API_KEY,
        [
          { role: "system", content: `You are an expert ${examLabel} exam analyst with live web research in front of you. Reproduce authentic PYQs in the exact wording, pattern and marking scheme of real ${examLabel} papers.
RULES:
- PREFER questions evidenced in the WEB RESEARCH block; only fall back to archive knowledge when research is thin.
- Advanced difficulty. Tag each question with year (${earliestYear}-${latestYear}), marks, type (MCQ / Assertion-Reason / Case-Based / Short / Long / Numerical) and sub-topic.
- Model answer = concise step-by-step marking scheme with [N Mark] annotations, LaTeX for equations/SI units, and one short examiner-insight line.
- paper = the exact paper this came from (e.g. "CBSE 2019 Delhi Set-1", "JEE Main 2021 Shift-2 (24 Feb)"). sourceUrl = the research URL that evidences it, or "" if from archive knowledge.
- confidence = 0-100 honest self-rating that this is a verbatim real past question with a correct model answer. Rate below 60 when you reconstructed it from memory.
- Stay strictly inside the chapter scope. No fluff.` },
          { role: "user", content: `Generate exactly 8 ${examLabel} PYQs for the chapter "${chapterTitle}" from years ${windowStart}-${windowEnd}${page > 1 ? " (batch " + page + " — COMPLETELY NEW questions)" : ""}.
Mix 1/2/3/5-mark items, ordered lowest to highest marks.
${alreadyAsked.length ? `Do NOT repeat or paraphrase:\n- ${alreadyAsked.slice(-20).join("\n- ")}\n` : ""}
${indexedBlock}WEB RESEARCH (live internet):
${research.context || "(no results — use your archive knowledge)"}

Chapter scope (transcript excerpt):
${(transcriptText || "").substring(0, 3000)}` }
        ],

        [{
          type: "function",
          function: {
            name: "return_pyq",
            description: "Return PYQ-style questions",
            parameters: {
              type: "object",
              properties: {
                board: { type: "string" },
                questions: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      year: { type: "string" },
                      marks: { type: "number" },
                      question: { type: "string" },
                      answer: { type: "string" },
                      type: { type: "string" },
                      topic: { type: "string" },
                      paper: { type: "string" },
                      sourceUrl: { type: "string" },
                      confidence: { type: "number" },
                    },
                    required: ["year", "marks", "question", "answer", "type", "topic", "paper", "sourceUrl", "confidence"],
                    additionalProperties: false,
                  },
                },
              },
              required: ["board", "questions"],
              additionalProperties: false,
            },
          },
        }],
        { type: "function", function: { name: "return_pyq" } }
      );

      if (!pyqResp.ok) {
        const errResp = handleAIError(pyqResp);
        if (errResp) return errResp;
        throw new Error(`AI error: ${pyqResp.status}`);
      }
      const pyq = parseToolResponse(await pyqResp.json());
      const sources = research.sources.slice(0, 6).map((s) => ({ title: s.title, url: s.url }));

      // Ground each question's confidence in whether a real source actually backs it.
      const knownUrls = new Set(sources.map((s) => s.url));
      if (Array.isArray(pyq?.questions)) {
        pyq.questions = pyq.questions.map((q: any) => {
          const backed = !!q.sourceUrl && knownUrls.has(q.sourceUrl);
          let c = Number(q.confidence);
          if (!Number.isFinite(c)) c = 65;
          c = backed ? Math.min(99, c + 10) : Math.min(c, sources.length >= 3 ? 80 : 70);
          return { ...q, confidence: Math.max(20, Math.round(c)), verified: backed };
        });
      }



      // 3) Store in the shared bank so every future request is instant.
      if (Array.isArray(pyq?.questions) && pyq.questions.length) {
        const verifiedRows = pyq.questions.filter((q: any) => q.verified).map((q: any) => ({
          exam: examLabel, chapter_key: chapterKey, chapter_title: chapterTitle,
          year: String(q.year || ""), marks: Number(q.marks) || 1, question: q.question, answer: q.answer || "",
          type: q.type || "", topic: q.topic || "", paper: q.paper || "", source_url: q.sourceUrl || "",
          confidence: q.confidence, verified: true,
        }));
        if (verifiedRows.length) {
          await adminClient().from("pyq_questions").upsert(verifiedRows, { onConflict: "exam,chapter_key,question", ignoreDuplicates: true });
        }
        await supabase.from("pyq_bank").upsert({
          exam: examLabel,
          chapter_key: chapterKey,
          chapter_title: chapterTitle,
          page,
          questions: pyq.questions,
          sources,
        }, { onConflict: "exam,chapter_key,page" });
      }

      return new Response(JSON.stringify({ ...pyq, sources }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    if (action === "generate-flashcards") {
      const transcriptText = body.transcript;
      if (!transcriptText) return new Response(JSON.stringify({ error: "No transcript provided" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });

      const fcResponse = await aiCall(
        LOVABLE_API_KEY,
        [
          { role: "system", content: `You are a spaced-repetition flashcard author. Generate study flashcards ONLY from the specific topics the teacher covers in this video. Do NOT include content from chapters or sections not discussed in the video.

CARD QUALITY RULES:
- One single fact, formula, definition or step per card — never bundle multiple ideas.
- "front" is a precise question or cue (under 120 chars). "back" is a crisp, complete, self-contained answer (1-3 sentences, include units/notation).
- Include formula cards written exactly as the teacher stated them.
- Add a short "hint" (a nudge, not the answer), the sub-topic, and a difficulty rating for every card.
- No trivia, no "what did the teacher say" style cards.` },
          {
            role: "user",
            content: `Generate 20-30 study flashcards STRICTLY from this video transcript, covering the video evenly from start to end. Each card: "front" (question/term), "back" (answer/definition), "hint", "topic", "difficulty" ("easy"|"medium"|"hard"). Only cover concepts, formulas, and facts the teacher actually discusses.

Transcript:
${transcriptText.substring(0, 20000)}`,
          },
        ],
        [{
          type: "function",
          function: {
            name: "return_flashcards",
            description: "Return flashcards",
            parameters: {
              type: "object",
              properties: {
                flashcards: { type: "array", items: { type: "object", properties: { front: { type: "string" }, back: { type: "string" }, hint: { type: "string" }, topic: { type: "string" }, difficulty: { type: "string", enum: ["easy", "medium", "hard"] } }, required: ["front", "back", "hint", "topic", "difficulty"], additionalProperties: false } },
              },
              required: ["flashcards"],
              additionalProperties: false,
            },
          },
        }],
        { type: "function", function: { name: "return_flashcards" } }
      );

      if (!fcResponse.ok) {
        const errResp = handleAIError(fcResponse);
        if (errResp) return errResp;
        throw new Error(`AI error: ${fcResponse.status}`);
      }

      const fc = parseToolResponse(await fcResponse.json());
      return new Response(JSON.stringify(fc), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    if (action === "teacher-notes") {
      const { chapterTitle, transcript: transcriptText } = body;
      if (!transcriptText) return new Response(JSON.stringify({ error: "transcript required" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });

      const tnResp = await aiCall(
        LOVABLE_API_KEY,
        [
          { role: "system", content: `You reconstruct the EXACT notes a teacher writes on the blackboard / slides during a lecture. Use the transcript's timestamps and verbal cues like "let me write...", "as you can see on the board", "the formula is...", "diagram of...", "step 1 / step 2", etc. Reproduce headings, formulas, diagrams (described in plain text) and bullet points VERBATIM as if a student copied them from the board. Preserve mathematical notation. Group by visible board section, not by every sentence.` },
          { role: "user", content: `Reconstruct the teacher's board / slide notes for "${chapterTitle}" from this timestamped transcript. Output 8-20 board sections in chronological order. Each section: a short heading, optional formula (LaTeX, no delimiters needed), optional diagram description, 2-6 bullet points exactly as the teacher would write them, and confidence (0-100: how certain you are this section reflects what was actually written/said — lower it when the transcript is unclear). Do NOT add textbook content the teacher did not mention.\n\nTranscript:\n${transcriptText.substring(0, 8000)}` }
        ],
        [{
          type: "function",
          function: {
            name: "return_board_notes",
            description: "Return verbatim teacher board notes",
            parameters: {
              type: "object",
              properties: {
                blocks: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      timestamp: { type: "string" },
                      heading: { type: "string" },
                      bullets: { type: "array", items: { type: "string" } },
                      formula: { type: "string" },
                      diagram: { type: "string" },
                      confidence: { type: "number" },
                    },
                    required: ["heading"],
                    additionalProperties: false,
                  },
                },
              },
              required: ["blocks"],
              additionalProperties: false,
            },
          },
        }],
        { type: "function", function: { name: "return_board_notes" } }
      );

      if (!tnResp.ok) {
        const errResp = handleAIError(tnResp);
        if (errResp) return errResp;
        throw new Error(`AI error: ${tnResp.status}`);
      }
      const result = parseToolResponse(await tnResp.json());
      return new Response(JSON.stringify(result), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    if (action === "chat") {
      const { messages, videoTitle: title, transcript: transcriptText, includeTimestamps } = body;

      const chatResponse = await aiCall(LOVABLE_API_KEY, [
        {
          role: "system",
          content: `You are an AI tutor helping a student understand a video titled "${title}". Use the timestamped transcript context below to answer questions accurately and thoroughly.

${includeTimestamps ? `IMPORTANT — TIMESTAMP CITATIONS:
- Whenever you reference a concept from the video, cite the moment(s) it is explained using inline bracket tokens exactly like [M:SS] or [MM:SS] (e.g. [3:42], [12:05]).
- Use the SAME timestamps that appear in the transcript context (do not invent new ones).
- Include at least one timestamp per topic you explain, so the student can jump to that moment.
- Keep answers concise and clear; markdown lists are fine.` : ""}

Video transcript context:
${transcriptText || "No transcript available."}`,
        },
        ...messages,
      ]);

      if (!chatResponse.ok) {
        const errResp = handleAIError(chatResponse);
        if (errResp) return errResp;
        throw new Error(`AI error: ${chatResponse.status}`);
      }

      const chatData = await chatResponse.json();
      const reply = chatData.choices?.[0]?.message?.content || "I couldn't generate a response.";
      return new Response(JSON.stringify({ reply }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    if (action === "generate-short-notes") {
      const { chapterTitle, transcript: transcriptText } = body;
      if (!transcriptText) return new Response(JSON.stringify({ error: "transcript required" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });

      const snResp = await aiCall(
        LOVABLE_API_KEY,
        [
          { role: "system", content: `You write ultra-concise, exam-accurate revision cheat sheets.

RULES:
- 12-18 crisp one-line key points, ordered exactly as taught in the video. No filler, no "the teacher explained...".
- Every formula the teacher used, written in clean plain-text notation with the meaning of each symbol and its unit.
- 6-10 key terms with one-line, textbook-precise definitions.
- 2-4 memory mnemonics/tricks and 3-5 common mistakes students make in exams on this topic.
- Only use content actually present in the transcript. Never invent formulas.` },
          { role: "user", content: `Create a SHORT NOTES revision cheat-sheet for "${chapterTitle}" that a student can revise in under 5 minutes before an exam. Include keyPoints, formulas, keyTerms, mnemonics, commonMistakes and one rememberTip.\n\nTranscript:\n${transcriptText.substring(0, 8000)}` }
        ],
        [{
          type: "function",
          function: {
            name: "return_short_notes",
            description: "Return short notes cheat sheet",
            parameters: {
              type: "object",
              properties: {
                title: { type: "string" },
                keyPoints: { type: "array", items: { type: "string" } },
                formulas: { type: "array", items: { type: "string" } },
                keyTerms: { type: "array", items: { type: "object", properties: { term: { type: "string" }, definition: { type: "string" } }, required: ["term", "definition"], additionalProperties: false } },
                mnemonics: { type: "array", items: { type: "string" } },
                commonMistakes: { type: "array", items: { type: "string" } },
                rememberTip: { type: "string" },
              },
              required: ["title", "keyPoints", "formulas", "keyTerms", "mnemonics", "commonMistakes", "rememberTip"],
              additionalProperties: false,
            },
          },
        }],
        { type: "function", function: { name: "return_short_notes" } }
      );

      if (!snResp.ok) {
        const errResp = handleAIError(snResp);
        if (errResp) return errResp;
        throw new Error(`AI error: ${snResp.status}`);
      }
      const result = parseToolResponse(await snResp.json());
      return new Response(JSON.stringify(result), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    if (action === "generate-diagram-quiz") {
      const { chapterTitle, transcript: transcriptText, exam } = body;
      if (!chapterTitle) return new Response(JSON.stringify({ error: "chapterTitle required" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });

      const examLabel = exam || "NEET/Board";
      const imgPrompt = `Create a clean, labeled scientific/educational diagram for the chapter "${chapterTitle}" in the style of ${examLabel} exam textbooks.\n- White background, crisp lines, scientifically accurate\n- Label 5 key parts with letters A, B, C, D, E in small circles connected by thin lines\n- Single clear textbook-style diagram, no decoration\n\nChapter context: ${(transcriptText || "").substring(0, 1500)}`;

      // Diagram image and its MCQs are independent — run them in parallel.
      const imgPromise = aiImageCall(LOVABLE_API_KEY, imgPrompt);

      const qResp = await aiCall(
        LOVABLE_API_KEY,
        [
          { role: "system", content: `You write diagram-based labeling MCQs in the exact style of ${examLabel} exams. Exactly one option is correct, the other three are anatomically/scientifically plausible distractors from the same diagram family. Add a one-line explanation of the correct part's function or identity.` },
          { role: "user", content: `Generate 5 diagram-labeling MCQs for chapter "${chapterTitle}". One question per label A, B, C, D, E, e.g. "The part labeled A in the diagram is:" with 4 plausible options and an explanation.\n\nChapter context:\n${(transcriptText || "").substring(0, 4000)}` }
        ],
        [{
          type: "function",
          function: {
            name: "return_diagram_quiz",
            description: "Return 5 diagram labeling MCQs",
            parameters: {
              type: "object",
              properties: {
                questions: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      label: { type: "string" },
                      question: { type: "string" },
                      options: { type: "array", items: { type: "string" } },
                      correctIndex: { type: "number" },
                      explanation: { type: "string" },
                    },
                    required: ["label", "question", "options", "correctIndex", "explanation"],
                    additionalProperties: false,
                  },
                },
              },
              required: ["questions"],
              additionalProperties: false,
            },
          },
        }],
        { type: "function", function: { name: "return_diagram_quiz" } }
      );

      if (!qResp.ok) {
        const errResp = handleAIError(qResp);
        if (errResp) return errResp;
        throw new Error(`AI error: ${qResp.status}`);
      }
      const quiz = parseToolResponse(await qResp.json());

      const imgResp = await imgPromise;
      if (!imgResp.ok) {
        const errResp = handleAIError(imgResp);
        if (errResp) return errResp;
        throw new Error(`Image AI error: ${imgResp.status}`);
      }
      const imgData = await imgResp.json();
      const imageUrl = imgData.choices?.[0]?.message?.images?.[0]?.image_url?.url;
      if (!imageUrl) throw new Error("No diagram image returned");

      return new Response(JSON.stringify({ imageUrl, ...quiz }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    if (action === "generate-revision-plan") {
      const { days } = body;
      const planDays = Math.min(Math.max(Number(days) || 7, 3), 14);

      const { data: attempts } = await supabase
        .from("quiz_attempts")
        .select("topic, video_title, question, selected_answer, correct_answer, is_correct, created_at")
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(300);

      const rows = attempts || [];
      if (rows.length === 0) {
        return new Response(
          JSON.stringify({ error: "NO_DATA", message: "Attempt a few quizzes first — the plan is built from your mistakes." }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }

      const byTopic: Record<string, { total: number; wrong: number; examples: string[] }> = {};
      for (const r of rows as any[]) {
        const t = r.topic || r.video_title || "General";
        byTopic[t] ??= { total: 0, wrong: 0, examples: [] };
        byTopic[t].total++;
        if (!r.is_correct) {
          byTopic[t].wrong++;
          if (byTopic[t].examples.length < 3) {
            byTopic[t].examples.push(`Q: ${r.question} | chose: ${r.selected_answer} | correct: ${r.correct_answer}`);
          }
        }
      }
      const stats = Object.entries(byTopic)
        .map(([topic, v]) => ({ topic, accuracy: Math.round(((v.total - v.wrong) / v.total) * 100), ...v }))
        .sort((a, b) => a.accuracy - b.accuracy)
        .slice(0, 12);

      const rpResp = await aiCall(
        LOVABLE_API_KEY,
        [
          { role: "system", content: `You are an exam coach who builds precise, realistic daily revision plans.

RULES:
- Spend the most time on the lowest-accuracy topics; keep strong topics to short spaced-recall touch-ups.
- Every day must total 45-90 minutes and list concrete tasks (revise X, 15 MCQs on Y, redo the mistake below).
- Diagnose the ROOT CAUSE of each weak topic from the actual wrong answers (concept gap, formula slip, careless reading), then give the fix.
- Never invent topics that are not in the data.` },
          { role: "user", content: `Build a ${planDays}-day adaptive revision plan.\n\nTopic performance:\n${stats.map((s) => `- ${s.topic}: ${s.accuracy}% (${s.wrong}/${s.total} wrong)\n  ${s.examples.join("\n  ")}`).join("\n")}` },
        ],
        [{
          type: "function",
          function: {
            name: "return_revision_plan",
            description: "Return an adaptive revision plan",
            parameters: {
              type: "object",
              properties: {
                headline: { type: "string" },
                focusTopics: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      topic: { type: "string" },
                      accuracy: { type: "number" },
                      rootCause: { type: "string" },
                      fix: { type: "string" },
                    },
                    required: ["topic", "accuracy", "rootCause", "fix"],
                    additionalProperties: false,
                  },
                },
                days: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      day: { type: "number" },
                      focus: { type: "string" },
                      minutes: { type: "number" },
                      tasks: { type: "array", items: { type: "string" } },
                    },
                    required: ["day", "focus", "minutes", "tasks"],
                    additionalProperties: false,
                  },
                },
                weeklyGoal: { type: "string" },
              },
              required: ["headline", "focusTopics", "days", "weeklyGoal"],
              additionalProperties: false,
            },
          },
        }],
        { type: "function", function: { name: "return_revision_plan" } },
      );

      if (!rpResp.ok) {
        const errResp = handleAIError(rpResp);
        if (errResp) return errResp;
        throw new Error(`AI error: ${rpResp.status}`);
      }
      const plan = parseToolResponse(await rpResp.json());
      return new Response(JSON.stringify(plan), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    if (action === "exam-syllabus") {
      const examLabel = String(body.exam || "CBSE Board").slice(0, 60);
      const refresh = !!body.refresh;
      if (!refresh) {
        const { data: row } = await supabase.from("exam_syllabus").select("data, updated_at").eq("exam", examLabel).maybeSingle();
        if (row?.data && Date.now() - new Date(row.updated_at).getTime() < 30 * 86400000) {
          return new Response(JSON.stringify({ ...row.data, cached: true }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
      }
      const sites = officialSites(examLabel);
      const year = new Date().getFullYear();
      const research = await browseResearch([
        ...(sites.length ? [`${examLabel} syllabus ${year} ${sites.map((d) => "site:" + d).join(" OR ")}`] : []),
        `${examLabel} ${year} official syllabus chapter wise weightage marks`,
        `${examLabel} chapter wise previous year questions analysis weightage`,
      ], 3);

      const sylResp = await aiCall(
        LOVABLE_API_KEY,
        [
          { role: "system", content: `You are an exam analyst. Build the OFFICIAL current ${examLabel} syllabus as subjects -> units -> chapters, with real weightage.
RULES:
- Use the WEB RESEARCH (official syllabus + chapter-wise analyses) first; fall back to well-established knowledge of the exam pattern.
- weight = percentage of total exam marks for that unit/chapter. Chapter weights within a subject should roughly sum to that subject's share. Use the official marks distribution where published.
- pyqFrequency = 0-100 how often this chapter appears in past papers; avgQuestions = typical questions per paper; lastAsked = most recent year it was asked ("" if unknown).
- priority = "high" | "medium" | "low" from weight x frequency.
- Chapter names must be the standard textbook chapter names (NCERT names for CBSE/JEE/NEET).
- confidence = 0-100 how reliable the weightage is (higher when an official source supports it).` },
          { role: "user", content: `Exam: ${examLabel}\n\nWEB RESEARCH:\n${research.context || "(none)"}` },
        ],
        [{
          type: "function",
          function: {
            name: "return_syllabus",
            description: "Return the exam syllabus with weightage",
            parameters: {
              type: "object",
              properties: {
                exam: { type: "string" },
                session: { type: "string" },
                totalMarks: { type: "number" },
                confidence: { type: "number" },
                subjects: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      name: { type: "string" },
                      weight: { type: "number" },
                      chapters: {
                        type: "array",
                        items: {
                          type: "object",
                          properties: {
                            name: { type: "string" },
                            unit: { type: "string" },
                            weight: { type: "number" },
                            pyqFrequency: { type: "number" },
                            avgQuestions: { type: "number" },
                            lastAsked: { type: "string" },
                            priority: { type: "string" },
                            keyTopics: { type: "array", items: { type: "string" } },
                          },
                          required: ["name", "unit", "weight", "pyqFrequency", "avgQuestions", "lastAsked", "priority", "keyTopics"],
                        },
                      },
                    },
                    required: ["name", "weight", "chapters"],
                  },
                },
              },
              required: ["exam", "session", "totalMarks", "confidence", "subjects"],
            },
          },
        }],
        { type: "function", function: { name: "return_syllabus" } },
      );
      if (!sylResp.ok) {
        const errResp = handleAIError(sylResp);
        if (errResp) return errResp;
        throw new Error(`AI error: ${sylResp.status}`);
      }
      const syl = parseToolResponse(await sylResp.json());
      const sources = research.sources.slice(0, 6).map((s) => ({ title: s.title, url: s.url }));
      const official = sources.some((s) => sites.some((d) => s.url.includes(d)));
      let conf = Number(syl.confidence) || 60;
      conf = official ? Math.min(98, conf + 10) : Math.min(conf, sources.length >= 3 ? 82 : 68);

      // Count real indexed PYQs per chapter.
      const { data: idx } = await supabase.from("pyq_questions").select("chapter_key").eq("exam", examLabel).limit(5000);
      const counts: Record<string, number> = {};
      for (const r of (idx || []) as any[]) counts[r.chapter_key] = (counts[r.chapter_key] || 0) + 1;
      const { data: bank } = await supabase.from("pyq_bank").select("chapter_key, questions").eq("exam", examLabel).limit(2000);
      for (const r of (bank || []) as any[]) counts[r.chapter_key] = (counts[r.chapter_key] || 0) + (Array.isArray(r.questions) ? r.questions.length : 0);

      const result = {
        ...syl,
        exam: examLabel,
        confidence: Math.round(conf),
        sources,
        subjects: (syl.subjects || []).map((sub: any) => ({
          ...sub,
          chapters: (sub.chapters || []).map((c: any) => ({ ...c, savedPyqs: counts[slugKey(c.name)] || 0 })),
        })),
      };
      await supabase.from("exam_syllabus").upsert({ exam: examLabel, data: result, updated_at: new Date().toISOString() });
      return new Response(JSON.stringify(result), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    if (action === "study-schedule") {
      const { days, exam: rawExam } = body;
      const planDays = Math.min(Math.max(Number(days) || 14, 3), 30);
      const examLabel = rawExam || "CBSE Board";
      const today = new Date();
      const todayIso = today.toISOString().slice(0, 10);

      // 1) Live web lookup of the real exam calendar.
      const research = await browseResearch([
        `${examLabel} ${today.getFullYear()} ${today.getFullYear() + 1} exam date sheet official schedule`,
        `${examLabel} exam date announcement official notification`,
      ], 2);

      // 2) What the student has actually studied + where they are weak.
      const [{ data: analyses }, { data: attempts }] = await Promise.all([
        supabase.from("video_analyses").select("video_title, summary, created_at")
          .eq("user_id", userId).order("created_at", { ascending: false }).limit(25),
        supabase.from("quiz_attempts").select("topic, video_title, is_correct")
          .eq("user_id", userId).order("created_at", { ascending: false }).limit(300),
      ]);

      const byTopic: Record<string, { total: number; wrong: number }> = {};
      for (const r of (attempts || []) as any[]) {
        const t = r.topic || r.video_title || "General";
        byTopic[t] ??= { total: 0, wrong: 0 };
        byTopic[t].total++;
        if (!r.is_correct) byTopic[t].wrong++;
      }
      const perf = Object.entries(byTopic)
        .map(([topic, v]) => ({ topic, accuracy: Math.round(((v.total - v.wrong) / v.total) * 100), total: v.total }))
        .sort((a, b) => a.accuracy - b.accuracy).slice(0, 15);

      const watched = ((analyses || []) as any[]).map((a) =>
        `- ${a.video_title}${Array.isArray(a.summary) && a.summary.length ? ": " + a.summary.slice(0, 2).join(" ") : ""}`
      ).join("\n").slice(0, 3000);

      const schedResp = await aiCall(
        LOVABLE_API_KEY,
        [
          { role: "system", content: `You are an exam-planning coach. Build a dated, day-by-day study schedule anchored to the REAL exam calendar found in the web research.
RULES:
- Read the WEB RESEARCH block and extract the true next ${examLabel} exam date (ISO YYYY-MM-DD). If sources disagree or are missing, give your best-supported estimate and lower the confidence score.
- Dates start at ${todayIso} and run consecutively for ${planDays} days.
- Back-load revision: heavy new-concept work early, PYQ practice and mock drills nearer the exam, light recall + rest the last two days before it.
- Each day maps to 1-3 concrete topics taken from the student's watched videos and weak topics. Never invent unrelated topics.
- Every day lists concrete tasks (45-120 min total) and names which material to pull: pyq, flashcards, notes.
- confidence = 0-100 how reliable this day's plan and the exam date are.` },
          { role: "user", content: `Exam: ${examLabel}. Today: ${todayIso}. Plan length: ${planDays} days.

WEB RESEARCH (live internet):
${research.context || "(no results — estimate from typical exam calendar)"}

Videos studied:
${watched || "(none yet — build a foundation plan for this exam)"}

Official syllabus weightage (ALIGN THE PLAN TO THIS — give high-weight / high-PYQ chapters more days, cover every high-priority chapter at least once, and name chapters exactly as written here):
${Array.isArray(body.syllabus) && body.syllabus.length ? body.syllabus.slice(0, 60).map((c: any) => `- ${String(c.name).slice(0, 80)} (${Number(c.weight) || 0}% · PYQ freq ${Number(c.pyqFrequency) || 0} · ${String(c.priority || "")})`).join("\n") : "(not provided)"}

Topic performance:
${perf.map((p) => `- ${p.topic}: ${p.accuracy}% over ${p.total} questions`).join("\n") || "(no quiz data yet)"}` },
        ],
        [{
          type: "function",
          function: {
            name: "return_schedule",
            description: "Return a dated study schedule",
            parameters: {
              type: "object",
              properties: {
                exam: { type: "string" },
                examDate: { type: "string", description: "ISO date YYYY-MM-DD of next exam" },
                examDateConfidence: { type: "number" },
                headline: { type: "string" },
                days: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      date: { type: "string" },
                      day: { type: "number" },
                      focus: { type: "string" },
                      minutes: { type: "number" },
                      topics: { type: "array", items: { type: "string" } },
                      tasks: { type: "array", items: { type: "string" } },
                      materials: { type: "array", items: { type: "string" }, description: "any of: pyq, flashcards, notes" },
                      confidence: { type: "number" },
                    },
                    required: ["date", "day", "focus", "minutes", "topics", "tasks", "materials", "confidence"],
                    additionalProperties: false,
                  },
                },
              },
              required: ["exam", "examDate", "examDateConfidence", "headline", "days"],
              additionalProperties: false,
            },
          },
        }],
        { type: "function", function: { name: "return_schedule" } },
      );

      if (!schedResp.ok) {
        const errResp = handleAIError(schedResp);
        if (errResp) return errResp;
        throw new Error(`AI error: ${schedResp.status}`);
      }
      const schedule = parseToolResponse(await schedResp.json());
      const sources = research.sources.slice(0, 6).map((s) => ({ title: s.title, url: s.url }));
      // Ground the confidence in whether real sources actually backed the lookup.
      const sourceBoost = sources.length >= 3 ? 0 : sources.length ? -10 : -25;
      schedule.examDateConfidence = Math.max(5, Math.min(99, Math.round((schedule.examDateConfidence || 60) + sourceBoost)));
      return new Response(JSON.stringify({ ...schedule, sources }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    return new Response(JSON.stringify({ error: "Unknown action" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  } catch (e) {
    console.error("Edge function error:", e);
    return new Response(JSON.stringify({ error: e instanceof Error ? e.message : "Unknown error" }), { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  }
});
