import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { extractStops } from "@/lib/extract";
import { classifyStatus, pickGeminiModels, rankGeminiModels, resetGeminiModelCache, runWithFallback, VisionError } from "@/lib/vision";

describe("vision error handling", () => {
  afterEach(() => {
    resetGeminiModelCache();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("classifies provider statuses", () => {
    expect(classifyStatus(503, "")).toBe("busy");
    expect(classifyStatus(429, "")).toBe("quota");
    expect(classifyStatus(403, "")).toBe("key");
    expect(classifyStatus(400, "API key not valid")).toBe("key");
    expect(classifyStatus(400, "bad image")).toBe("bad_image");
  });

  it("ranks stable flash models newest first and skips previews", () => {
    expect(
      rankGeminiModels([
        "models/gemini-2.5-flash-lite",
        "models/gemini-2.5-flash",
        "models/gemini-3.5-flash-lite",
        "models/gemini-3.5-flash-preview-05-20",
        "models/gemini-2.5-pro",
        "models/gemini-3.5-flash",
      ]),
    ).toEqual(["gemini-3.5-flash", "gemini-3.5-flash-lite", "gemini-2.5-flash", "gemini-2.5-flash-lite"]);
  });

  it("puts the fast stable models first and the newest flash versions last", () => {
    const available = ["gemini-3.8-flash", "gemini-2.5-flash-lite", "gemini-3.5-flash-lite", "gemini-2.5-flash", "gemini-flash-latest"];
    expect(pickGeminiModels(available)).toEqual(["gemini-3.5-flash-lite", "gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-flash-latest"]);
    expect(pickGeminiModels(available, "gemini-3.8-flash")[0]).toBe("gemini-3.8-flash");
    expect(pickGeminiModels(["gemini-3.8-flash", "gemini-3.7-flash"])).toEqual(["gemini-3.8-flash", "gemini-3.7-flash"]);
  });

  it("retries a busy model, then falls back to the next model", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const calls: string[] = [];
    const busy = (label: string) => ({
      label,
      run: async () => {
        calls.push(label);
        throw Object.assign(new Error("busy"), { kind: "busy" });
      },
    });
    const text = await runWithFallback(
      [
        { label: "a", run: async () => Promise.reject(Object.assign(new Error(), { name: "TimeoutError" })) },
        busy("b"),
        { label: "c", run: async () => '{"stops":[]}' },
      ],
      { pauseMs: 0 },
    );
    expect(text).toBe('{"stops":[]}');
    expect(calls.length).toBeGreaterThan(0);
  });

  it("reports busy in Hebrew when every model is overloaded", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchMock = vi.fn(async (url: unknown) => {
      if (String(url).endsWith("/models?pageSize=200")) {
        return Response.json({ models: [{ name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] }] });
      }
      return new Response('{"error":{"code":503,"status":"UNAVAILABLE"}}', { status: 503 });
    });
    vi.stubGlobal("fetch", fetchMock);
    process.env.GEMINI_API_KEY = "test";
    const jpeg = await sharp({ create: { width: 40, height: 40, channels: 3, background: "#fff" } }).jpeg().toBuffer();
    await expect(
      extractStops({ imageBase64: jpeg.toString("base64"), mediaType: "image/jpeg" }),
    ).rejects.toMatchObject({ kind: "busy", httpStatus: 503 });
    delete process.env.GEMINI_API_KEY;
  }, 30_000);

  it("reads a photo on the second model after the first is busy", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const usedModels: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown, init?: RequestInit) => {
        const target = String(url);
        if (target.endsWith("/models?pageSize=200")) {
          return Response.json({
            models: ["gemini-2.5-flash", "gemini-2.5-flash-lite"].map((name) => ({
              name: `models/${name}`,
              supportedGenerationMethods: ["generateContent"],
            })),
          });
        }
        usedModels.push(target.split("/models/")[1].split(":")[0]);
        expect((init?.headers as Record<string, string>)["x-goog-api-key"]).toBe("test");
        expect(target).not.toContain("key=");
        if (target.includes("3.5-flash-lite:") || target.includes("2.5-flash:")) return new Response("{}", { status: 503 });
        return Response.json({
          candidates: [{ content: { parts: [{ text: '{"stops":[{"address":"ויצמן 52, כפר סבא","name":"מכולת ברק"}]}' }] } }],
        });
      }),
    );
    process.env.GEMINI_API_KEY = "test";
    const jpeg = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: "#fff" } }).jpeg().toBuffer();
    const result = await extractStops({ imageBase64: jpeg.toString("base64"), mediaType: "image/jpeg" });
    delete process.env.GEMINI_API_KEY;
    expect(result.extractor).toBe("llm");
    expect(result.stops[0].address).toContain("כפר סבא");
    expect(usedModels).toContain("gemini-2.5-flash-lite");
  }, 30_000);

  it("VisionError carries a Hebrew message", () => {
    expect(new VisionError("quota").message).toContain("מכסת");
  });
});
