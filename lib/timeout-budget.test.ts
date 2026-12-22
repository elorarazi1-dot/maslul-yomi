import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveStops } from "@/lib/resolve";
import { OUT_OF_TIME_NOTE } from "@/lib/geocode";
import { resetUpstreams, upstreamAvailable, noteUpstreamFailure, describeError } from "@/lib/upstream";
import { resetGeminiModelCache, resetGrounding, runWithFallback } from "@/lib/vision";
import type { StopDraft, StopUnderstanding } from "@/lib/types";

const company = (name: string): StopDraft => {
  const understanding: StopUnderstanding = { kind: "company_or_site", name, street: "", houseNumber: "", city: "", cityInferred: false, region: "", confidence: 0.9, raw: name };
  return { id: name, name, address: name, note: "", when: "", contact: "", phone: "", understanding };
};

async function run<T>(promise: Promise<T>): Promise<T> {
  const done = promise.then((value) => value);
  await vi.runAllTimersAsync();
  return done;
}

const fetchFailed = () => Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) }));

describe("circuit breaking and time budget", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    for (const key of ["GOOGLE_MAPS_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) delete process.env[key];
    vi.stubEnv("GEMINI_API_KEY", "test-key");
    resetGeminiModelCache();
    resetGrounding();
    resetUpstreams();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetUpstreams();
  });

  it("stops calling Photon after repeated network failures instead of retrying it for every stop", async () => {
    let photonCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (url.hostname.includes("photon")) {
          photonCalls += 1;
          return fetchFailed();
        }
        if (url.hostname === "generativelanguage.googleapis.com") {
          if (url.pathname.endsWith("/models")) return Response.json({ models: [] });
          return Response.json({ candidates: [{ content: { parts: [{ text: '{"candidates":[]}' }] } }] });
        }
        return Response.json([]);
      }),
    );
    const stops = Array.from({ length: 8 }, (_, i) => company(`חברה לא ידועה ${i}`));
    const started = Date.now();
    const results = await run(resolveStops(stops, { startLabel: "כפר סבא" }));
    expect(results).toHaveLength(8);
    // Two failed calls open the breaker; the other stops and the deep search skip Photon.
    expect(photonCalls).toBeLessThanOrEqual(2);
    expect(upstreamAvailable("photon")).toBe(false);
    expect(Date.now() - started).toBeLessThan(60_000);
  });

  it("returns within the overall deadline when upstreams are slow, marking unchecked stops for review", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        const signal = init?.signal;
        // Every upstream hangs until its own timeout fires.
        await new Promise<void>((resolve, reject) => {
          // Behave like fetch: reject when the caller's timeout signal fires (driven by the fake clock).
          const limit = url.hostname.includes("photon") ? 4_000 : 6_000;
          const timer = setTimeout(() => {
            if (signal?.aborted) return;
            resolve();
          }, limit + 20_000);
          const startedAt = Date.now();
          const poll = setInterval(() => {
            if (signal?.aborted || Date.now() - startedAt >= limit) {
              clearInterval(poll);
              clearTimeout(timer);
              reject(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }));
            }
          }, 50);
          void timer;
        });
        if (url.hostname === "generativelanguage.googleapis.com") return Response.json({ models: [] });
        return Response.json([]);
      }),
    );
    const stops = Array.from({ length: 10 }, (_, i) => company(`מפעל איטי ${i}`));
    const started = Date.now();
    const deadline = started + 24_000;
    const results = await run(resolveStops(stops, { startLabel: "כפר סבא", deadline }));
    expect(results).toHaveLength(10);
    expect(Date.now() - started).toBeLessThanOrEqual(32_000);
    for (const result of results) {
      expect(result.outcome.status === "ok" && !result.outcome.lowConfidence).toBe(false);
    }
    expect(results.some((result) => result.outcome.note === OUT_OF_TIME_NOTE)).toBe(true);
  });

  it("moves on to the next model right away when a model answers 503 busy", async () => {
    const calls: string[] = [];
    const busy = {
      label: "busy",
      run: async () => {
        calls.push("busy");
        throw Object.assign(new Error("busy"), { kind: "busy" });
      },
    };
    const started = Date.now();
    const text = await runWithFallback([busy, { label: "ok", run: async () => (calls.push("ok"), "{\"stops\":[]}") }]);
    expect(text).toBe('{"stops":[]}');
    expect(calls).toEqual(["busy", "ok"]);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("opens a breaker immediately on a rate limit and describes the cause of a fetch failure", () => {
    noteUpstreamFailure("photon", { immediate: true });
    expect(upstreamAvailable("photon")).toBe(false);
    const error = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("x"), { code: "UND_ERR_CONNECT_TIMEOUT" }) });
    expect(describeError(error)).toContain("UND_ERR_CONNECT_TIMEOUT");
  });
});
