import { geminiKey, type VisionName } from "@/lib/providers";
import { noteUpstreamFailure, noteUpstreamSuccess, upstreamAvailable } from "@/lib/upstream";

/**
 * Photo reading with automatic retries and model fallback.
 * Every failure is turned into a VisionError with a Hebrew message the UI can show as is.
 */

export type VisionErrorKind = "busy" | "quota" | "key" | "bad_image" | "timeout" | "empty" | "unknown";

const MESSAGES: Record<VisionErrorKind, string> = {
  busy: "שירות הזיהוי עמוס כרגע. ניסינו כמה פעמים וכמה מודלים בלי הצלחה. נסו שוב בעוד דקה, או הדביקו את הרשימה כטקסט.",
  quota: "מכסת הזיהוי החינמית נגמרה כרגע. נסו שוב בעוד כמה דקות, או הדביקו את הרשימה כטקסט.",
  key: "מפתח הזיהוי (GEMINI_API_KEY) לא תקין או חסום. בדקו אותו ב-Render תחת Environment, או הדביקו את הרשימה כטקסט.",
  bad_image: "לא הצלחנו לקרוא את התמונה. צלמו שוב מקרוב ובאור טוב, או שמרו אותה כ-JPG, או הדביקו את הרשימה כטקסט.",
  timeout: "הזיהוי לקח יותר מדי זמן. נסו שוב, או הדביקו את הרשימה כטקסט.",
  empty: "לא זיהינו תחנות בתמונה. צלמו שוב מקרוב כשכל הדף בפריים, או הדביקו את הרשימה כטקסט.",
  unknown: "הזיהוי נכשל מסיבה לא צפויה. נסו שוב, או הדביקו את הרשימה כטקסט.",
};

const HTTP_STATUS: Record<VisionErrorKind, number> = {
  busy: 503,
  quota: 429,
  key: 502,
  bad_image: 422,
  timeout: 504,
  empty: 422,
  unknown: 502,
};

export class VisionError extends Error {
  readonly kind: VisionErrorKind;
  readonly httpStatus: number;
  constructor(kind: VisionErrorKind, detail?: string) {
    super(MESSAGES[kind]);
    this.kind = kind;
    this.httpStatus = HTTP_STATUS[kind];
    this.name = "VisionError";
    if (detail) console.error(`vision ${kind}: ${detail}`);
  }
}

export function classifyStatus(status: number, body: string): VisionErrorKind {
  if (status === 429) return "quota";
  if (status === 401 || status === 403) return "key";
  if (status === 400 && /api key|API_KEY|key not valid|expired/i.test(body)) return "key";
  if (status === 400 || status === 413 || status === 415) return "bad_image";
  if (status === 408 || status === 504) return "timeout";
  if (status >= 500) return "busy";
  return "unknown";
}

/** Higher number wins when several models failed for different reasons. */
const SEVERITY: Record<VisionErrorKind, number> = {
  key: 6,
  quota: 5,
  busy: 4,
  timeout: 3,
  bad_image: 2,
  unknown: 1,
  empty: 0,
};

// A timeout or an overloaded model (503) moves on to the next model right away instead of waiting on the same one.
const RETRYABLE = new Set<VisionErrorKind>();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface VisionImage {
  base64: string;
  mediaType: string;
}

interface Attempt {
  label: string;
  run: (signal: AbortSignal) => Promise<string>;
}

/** Try each attempt in order. Busy/timeouts are retried once with a pause before moving to the next one. */
export async function runWithFallback(
  attempts: Attempt[],
  options?: { budgetMs?: number; pauseMs?: number; attemptTimeoutMs?: number },
): Promise<string> {
  const deadline = Date.now() + (options?.budgetMs ?? 75_000);
  const attemptTimeout = options?.attemptTimeoutMs ?? 20_000;
  const pause = options?.pauseMs ?? 1500;
  let worst: VisionErrorKind = "unknown";
  let seen = false;
  for (const attempt of attempts) {
    for (let tries = 0; tries < 2; tries += 1) {
      const left = deadline - Date.now();
      if (left < 3000) break;
      try {
        return await attempt.run(AbortSignal.timeout(Math.min(attemptTimeout, left)));
      } catch (error) {
        const kind = errorKind(error);
        console.error(`vision attempt ${attempt.label} try ${tries + 1} failed: ${kind}`);
        if (!seen || SEVERITY[kind] > SEVERITY[worst]) worst = kind;
        seen = true;
        if (kind === "key") throw new VisionError("key");
        if (!RETRYABLE.has(kind) || tries === 1) break;
        await sleep(pause * (tries + 1));
      }
    }
  }
  throw new VisionError(seen ? worst : "timeout");
}

class AttemptError extends Error {
  constructor(readonly kind: VisionErrorKind) {
    super(kind);
  }
}

function errorKind(error: unknown): VisionErrorKind {
  if (error instanceof AttemptError) return error.kind;
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return "timeout";
  return "busy";
}

async function check(response: Response, label: string): Promise<void> {
  if (response.ok) return;
  const body = (await response.text().catch(() => "")).slice(0, 300).replace(/\s+/g, " ");
  const kind = classifyStatus(response.status, body);
  console.error(`vision provider error ${label} ${response.status} ${kind} ${body.replace(/AIza[\w-]+|sk-[\w-]+/g, "[redacted]")}`);
  throw new AttemptError(kind);
}

// ---------- Gemini ----------

const FALLBACK_GEMINI_MODELS = ["gemini-3.5-flash-lite", "gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-flash-latest"];
/** Fast, stable models first. The newest "flash" versions were slow or overloaded in live tests, so they come last. */
const PREFERRED_GEMINI_MODELS = ["gemini-3.5-flash-lite", "gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-3.1-flash-lite", "gemini-flash-latest"];
let modelCache: { at: number; names: string[] } | null = null;

/** Stable (non-preview) flash models, newest first, flash before flash-lite. Used only when no preferred model exists. */
export function rankGeminiModels(available: string[]): string[] {
  const parsed = available
    .map((name) => name.replace(/^models\//, ""))
    .map((name) => ({ name, match: /^gemini-(\d+(?:\.\d+)?)-flash(-lite)?$/.exec(name) }))
    .filter((item): item is { name: string; match: RegExpExecArray } => item.match != null)
    .map((item) => ({ name: item.name, version: Number(item.match[1]), lite: Boolean(item.match[2]) }));
  parsed.sort((a, b) => b.version - a.version || Number(a.lite) - Number(b.lite));
  return parsed.map((item) => item.name);
}

export function pickGeminiModels(available: string[], configured?: string): string[] {
  const names = available.map((name) => name.replace(/^models\//, ""));
  const preferred = PREFERRED_GEMINI_MODELS.filter((name) => names.includes(name));
  const chain = [...(configured && names.includes(configured) ? [configured] : []), ...(preferred.length ? preferred : rankGeminiModels(names))];
  return [...new Set(chain)].slice(0, 4);
}

export function resetGeminiModelCache(): void {
  modelCache = null;
}

export async function listGeminiModels(): Promise<string[]> {
  if (modelCache && Date.now() - modelCache.at < 3_600_000) return modelCache.names;
  const response = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", {
    headers: { "x-goog-api-key": geminiKey() },
    signal: AbortSignal.timeout(4_000),
  });
  if (!response.ok) throw new Error(`models ${response.status}`);
  const data = (await response.json()) as { models?: { name: string; supportedGenerationMethods?: string[] }[] };
  const names = (data.models ?? [])
    .filter((model) => model.supportedGenerationMethods?.includes("generateContent"))
    .map((model) => model.name.replace(/^models\//, ""));
  modelCache = { at: Date.now(), names };
  return names;
}

export async function geminiModelChain(): Promise<string[]> {
  const configured = process.env.GEMINI_MODEL?.trim();
  try {
    const chain = pickGeminiModels(await listGeminiModels(), configured);
    if (chain.length) return chain;
  } catch (error) {
    console.error("gemini model list failed", error instanceof Error ? error.message : error);
  }
  return [...new Set([...(configured ? [configured] : []), ...FALLBACK_GEMINI_MODELS])].slice(0, 4);
}

function geminiAttempt(model: string, image: VisionImage, instruction: string): Attempt {
  return {
    label: model,
    async run(signal) {
      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": geminiKey() },
        body: JSON.stringify({
          contents: [
            { parts: [{ text: instruction }, { inline_data: { mime_type: image.mediaType, data: image.base64 } }] },
          ],
          generationConfig: { responseMimeType: "application/json", temperature: 0 },
        }),
        signal,
      });
      if (response.status === 404) throw new AttemptError("unknown");
      await check(response, model);
      const data = (await response.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
      const text = data.candidates?.[0]?.content?.parts?.map((part) => part.text ?? "").join("\n");
      if (!text) throw new AttemptError("busy");
      return text;
    },
  };
}

// ---------- Anthropic / OpenAI ----------

function anthropicAttempt(image: VisionImage, instruction: string): Attempt {
  return {
    label: "anthropic",
    async run(signal) {
      const response = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": process.env.ANTHROPIC_API_KEY ?? "",
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: process.env.ANTHROPIC_MODEL?.trim() || "claude-sonnet-4-5",
          max_tokens: 4096,
          messages: [
            {
              role: "user",
              content: [
                { type: "image", source: { type: "base64", media_type: image.mediaType, data: image.base64 } },
                { type: "text", text: instruction },
              ],
            },
          ],
        }),
        signal,
      });
      await check(response, "anthropic");
      const data = (await response.json()) as { content?: { type: string; text?: string }[] };
      const text = data.content?.filter((block) => block.type === "text").map((block) => block.text ?? "").join("\n");
      if (!text) throw new AttemptError("busy");
      return text;
    },
  };
}

function openaiAttempt(image: VisionImage, instruction: string): Attempt {
  return {
    label: "openai",
    async run(signal) {
      const response = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${process.env.OPENAI_API_KEY ?? ""}` },
        body: JSON.stringify({
          model: process.env.OPENAI_MODEL?.trim() || "gpt-4o",
          response_format: { type: "json_object" },
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: instruction },
                { type: "image_url", image_url: { url: `data:${image.mediaType};base64,${image.base64}` } },
              ],
            },
          ],
        }),
        signal,
      });
      await check(response, "openai");
      const data = (await response.json()) as { choices?: { message?: { content?: string } }[] };
      const text = data.choices?.[0]?.message?.content;
      if (!text) throw new AttemptError("busy");
      return text;
    },
  };
}

export async function readImageWithVision(provider: VisionName, image: VisionImage, instruction: string): Promise<string> {
  if (provider === "anthropic") return runWithFallback([anthropicAttempt(image, instruction)]);
  if (provider === "openai") return runWithFallback([openaiAttempt(image, instruction)]);
  const models = await geminiModelChain();
  return runWithFallback(models.map((model) => geminiAttempt(model, image, instruction)), { budgetMs: 40_000, attemptTimeoutMs: 15_000 });
}

// ---------- Place name lookup (text only) ----------

/** Google Search grounding may be missing from the free tier; after a refusal stop asking for a while. */
let groundingBlockedUntil = 0;
export function groundingAvailable(): boolean {
  return Date.now() >= groundingBlockedUntil;
}
export function resetGrounding(): void {
  groundingBlockedUntil = 0;
}

interface TextCallResult {
  text: string;
  grounded: boolean;
}

function geminiTextAttempt(model: string, prompt: string, options?: { grounding?: boolean; sink?: TextCallResult }): Attempt {
  const grounding = options?.grounding === true;
  return {
    label: `${model}-text${grounding ? "-grounded" : ""}`,
    async run(signal) {
      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": geminiKey() },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          // JSON mode and tools do not mix on every model, so a grounded call asks for JSON in the prompt only.
          ...(grounding ? { tools: [{ google_search: {} }] } : {}),
          generationConfig: grounding ? { temperature: 0 } : { responseMimeType: "application/json", temperature: 0 },
        }),
        signal,
      });
      if (response.status === 404) throw new AttemptError("unknown");
      if (grounding && [400, 403, 429].includes(response.status)) {
        groundingBlockedUntil = Date.now() + 15 * 60_000;
        console.error(`grounding unavailable on ${model}: ${response.status}`);
        throw new AttemptError("unknown");
      }
      await check(response, model);
      const data = (await response.json()) as {
        candidates?: { content?: { parts?: { text?: string }[] }; groundingMetadata?: { webSearchQueries?: string[]; groundingChunks?: unknown[] } }[];
      };
      const candidate = data.candidates?.[0];
      const text = candidate?.content?.parts?.map((part) => part.text ?? "").join("\n");
      if (!text) throw new AttemptError("busy");
      if (options?.sink) {
        options.sink.text = text;
        options.sink.grounded = Boolean(candidate?.groundingMetadata?.webSearchQueries?.length || candidate?.groundingMetadata?.groundingChunks?.length);
      }
      return text;
    },
  };
}

/** One text-only Gemini call (optionally grounded in Google Search) with model fallback. Throws VisionError. */
export async function geminiText(
  prompt: string,
  options?: { grounding?: boolean; models?: number; budgetMs?: number; attemptTimeoutMs?: number },
): Promise<TextCallResult> {
  const models = (await geminiModelChain()).slice(0, options?.models ?? 2);
  const sink: TextCallResult = { text: "", grounded: false };
  const text = await runWithFallback(
    models.map((model) => geminiTextAttempt(model, prompt, { grounding: options?.grounding, sink })),
    { budgetMs: options?.budgetMs ?? 20_000, pauseMs: 500, attemptTimeoutMs: options?.attemptTimeoutMs },
  );
  return { text, grounded: sink.grounded };
}

export function geminiConfigured(): boolean {
  return Boolean(process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim());
}

/** Whole-sheet understanding of pasted text: the same structured answer a photo gives. */
export async function understandSheetText(instruction: string, text: string, budgetMs = 30_000): Promise<string> {
  const { text: answer } = await geminiText(`${instruction}\n\nSHEET TEXT:\n${text}`, { models: 3, budgetMs, attemptTimeoutMs: 15_000 });
  return answer;
}

export interface CompanyLookup {
  queries: { query: string; confidence: number }[];
  grounded: boolean;
}

/**
 * Ask where a company or site probably is. Uses Google Search grounding when the key allows it, otherwise the
 * model's own knowledge. Returns search strings only; each one is geocoded and checked against the sheet's region.
 */
export async function lookupCompanyAddresses(input: { name: string; city?: string; region?: string; nearCities?: string[] }): Promise<CompanyLookup> {
  if (!geminiConfigured()) return { queries: [], grounded: false };
  const where = [input.city && `city: ${input.city}`, input.region && `region: ${input.region}`, input.nearCities?.length && `other stops of the same day are in: ${input.nearCities.join(", ")}`].filter(Boolean).join("; ");
  const prompt = `Where in Israel is the company or site "${input.name}"? ${where ? `Context (${where}).` : ""}
Give up to 3 likely real locations, most likely first. Prefer a street address with house number and city; when only an industrial zone or settlement is known give that. Only include places you are reasonably sure exist. If you do not know, return an empty list. Never invent an address.
Return ONLY JSON: {"candidates":[{"street":"","house_number":"","zone":"","city":"","confidence":0.0}]}`;
  const parse = (raw: string) => {
    const data = extractJsonLoose(raw);
    const list = Array.isArray((data as { candidates?: unknown })?.candidates) ? ((data as { candidates: unknown[] }).candidates) : [];
    const queries: { query: string; confidence: number }[] = [];
    for (const item of list.slice(0, 3)) {
      const c = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
      const str = (value: unknown) => (typeof value === "string" ? value.trim() : "");
      const street = [str(c.street), str(c.house_number)].filter(Boolean).join(" ");
      const city = str(c.city);
      const confidence = typeof c.confidence === "number" ? Math.max(0, Math.min(1, c.confidence)) : 0.5;
      if (street && city) queries.push({ query: `${street}, ${city}`, confidence });
      if (str(c.zone) && city) queries.push({ query: `${str(c.zone)}, ${city}`, confidence: confidence * 0.8 });
      else if (city && !street) queries.push({ query: `${input.name}, ${city}`, confidence: confidence * 0.7 });
    }
    return queries.filter((item) => item.query.length >= 3).slice(0, 5);
  };
  if (groundingAvailable()) {
    try {
      const result = await geminiText(prompt, { grounding: true, models: 1, budgetMs: 6_000, attemptTimeoutMs: 6_000 });
      return { queries: parse(result.text), grounded: result.grounded };
    } catch (error) {
      console.error("grounded lookup failed", error instanceof Error ? error.message : error);
    }
  }
  // When Gemini just failed for every model (503 busy, timeouts), do not pay that wait again for the next stop.
  if (!upstreamAvailable("gemini-text")) return { queries: [], grounded: false };
  try {
    const result = await geminiText(prompt, { models: 2, budgetMs: 8_000, attemptTimeoutMs: 6_000 });
    noteUpstreamSuccess("gemini-text");
    return { queries: parse(result.text), grounded: false };
  } catch (error) {
    console.error("company lookup failed", error instanceof Error ? error.message : error);
    if (error instanceof VisionError && (error.kind === "busy" || error.kind === "timeout" || error.kind === "quota")) noteUpstreamFailure("gemini-text");
    return { queries: [], grounded: false };
  }
}

function extractJsonLoose(raw: string): unknown {
  try {
    const cleaned = raw.trim().replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    return start >= 0 && end > start ? JSON.parse(cleaned.slice(start, end + 1)) : null;
  } catch {
    return null;
  }
}

/**
 * Ask the model for better search strings for a place a map search could not find (misspelling, nickname,
 * site or company name). The model returns names only, never coordinates, and every string is geocoded again.
 */
export async function suggestPlaceQueries(place: string, cities: string[] = []): Promise<string[]> {
  if (!process.env.GEMINI_API_KEY?.trim() && !process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim()) return [];
  const prompt = `A user typed this place in Israel, possibly misspelled or an informal name for a base, factory, company site, industrial zone, moshav or street address: "${place}".
Other stops on the same day are near: ${cities.length ? cities.join(", ") : "unknown"}.
Return ONLY JSON: {"queries":["..."]} with up to 4 short search strings an OpenStreetMap geocoder could find: the corrected Hebrew name with its city, an alternative official Hebrew name, and the English name. Do not invent coordinates and do not add places that are unrelated to the text.`;
  try {
    if (!upstreamAvailable("gemini-text")) return [];
    const models = (await geminiModelChain()).slice(0, 2);

    const raw = await runWithFallback(models.map((model) => geminiTextAttempt(model, prompt)), { budgetMs: 8_000, pauseMs: 500, attemptTimeoutMs: 6_000 });
    noteUpstreamSuccess("gemini-text");
    const parsed = JSON.parse(raw.trim().replace(/^```(?:json)?/i, "").replace(/```$/, "")) as { queries?: unknown };
    const queries = Array.isArray(parsed.queries) ? parsed.queries : [];
    return queries
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter((item) => item.length >= 2 && item.length <= 80)
      .slice(0, 4);
  } catch (error) {
    console.error("place suggestion failed", error instanceof Error ? error.message : error);
    if (error instanceof VisionError && (error.kind === "busy" || error.kind === "timeout" || error.kind === "quota")) noteUpstreamFailure("gemini-text");
    return [];
  }
}
