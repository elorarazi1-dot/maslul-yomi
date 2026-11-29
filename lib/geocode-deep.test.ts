import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { geocodeAddress, needsDeepSearch } from "@/lib/geocode";
import { resetGeminiModelCache } from "@/lib/vision";

type Handler = (url: URL, init?: RequestInit) => unknown;

function stubFetch(handler: Handler) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      calls.push(url.href);
      const body = handler(url, init);
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
  return calls;
}

const nominatimHit = (name: string, lat: number, lng: number) => [{ lat: String(lat), lon: String(lng), display_name: name, importance: 0.4 }];

async function run<T>(promise: Promise<T>): Promise<T> {
  const done = promise.then((value) => value);
  await vi.runAllTimersAsync();
  return done;
}

describe("extended search when the quick chain finds nothing", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    delete process.env.GOOGLE_MAPS_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENAI_API_KEY;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetGeminiModelCache();
  });

  it("finds a misspelled settlement through a similar-name variant", async () => {
    const calls = stubFetch((url) => {
      if (url.hostname.includes("photon")) return { features: [] };
      return (url.searchParams.get("q") ?? "").includes("נתיבות") ? nominatimHit("מחסני אלפא, נתיבות, ישראל", 31.42, 34.59) : [];
    });
    const outcome = await run(geocodeAddress("מחסני אלפא נטיבות", { deep: true, refresh: true, deadline: Date.now() + 60_000 }));
    expect(outcome.lat).not.toBeNull();
    expect(outcome.lat).toBeCloseTo(31.42, 1);
    expect(calls.length).toBeGreaterThan(2);
  });

  it("asks the user to choose when two far apart places fit equally well", async () => {
    stubFetch((url) => {
      if (url.hostname.includes("photon")) return { features: [] };
      return [
        ...nominatimHit("אולם דגמא, חיפה, ישראל", 32.8, 35.0),
        ...nominatimHit("אולם דגמא, באר שבע, ישראל", 31.25, 34.79),
      ];
    });
    const outcome = await run(geocodeAddress("אולם דגמא", { deep: true, refresh: true, deadline: Date.now() + 60_000 }));
    expect(outcome.status).toBe("ambiguous");
    expect(outcome.lat).toBeNull();
    expect(outcome.candidates.length).toBeGreaterThanOrEqual(2);
    expect(outcome.candidates.every((candidate) => candidate.confidence != null && candidate.area)).toBe(true);
  });

  it("uses other stops of the sheet to choose between same-named places", async () => {
    stubFetch((url) => {
      if (url.hostname.includes("photon")) return { features: [] };
      return [
        ...nominatimHit("אולם דגמא, חיפה, ישראל", 32.8, 35.0),
        ...nominatimHit("אולם דגמא, באר שבע, ישראל", 31.25, 34.79),
      ];
    });
    const outcome = await run(
      geocodeAddress("אולם דגמא", {
        deep: true,
        refresh: true,
        context: { others: [{ lat: 31.24, lng: 34.8 }, { lat: 31.3, lng: 34.75 }], cities: ["באר שבע"] },
        deadline: Date.now() + 60_000,
      }),
    );
    expect(outcome.candidates[0].label).toContain("באר שבע");
    expect(outcome.candidates[0].confidence).toBeGreaterThan(outcome.candidates[1]?.confidence ?? 0);
  });

  it("falls back to a model lookup for a nickname, then geocodes the suggestion", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-key");
    const calls = stubFetch((url) => {
      if (url.hostname === "generativelanguage.googleapis.com") {
        if (url.pathname.endsWith("/models")) return { models: [{ name: "models/gemini-3.5-flash-lite", supportedGenerationMethods: ["generateContent"] }] };
        return { candidates: [{ content: { parts: [{ text: JSON.stringify({ queries: ["תחנת כוח אורות רבין, חדרה"] }) }] } }] };
      }
      if (url.hostname.includes("photon")) return { features: [] };
      return (url.searchParams.get("q") ?? "").includes("אורות רבין") ? nominatimHit("תחנת כוח אורות רבין, חדרה, ישראל", 32.46, 34.89) : [];
    });
    const outcome = await run(geocodeAddress("תחנה של חברת החשמל בחדרה", { deep: true, refresh: true, deadline: Date.now() + 60_000 }));
    expect(calls.some((call) => call.includes("generativelanguage"))).toBe(true);
    // A model-suggested name is offered for confirmation, not accepted silently.
    expect(outcome.candidates[0].lat).toBeCloseTo(32.46, 1);
    expect(outcome.status === "ambiguous" || outcome.lowConfidence === true).toBe(true);
  });

  it("stays missing, without inventing a place, when nothing is found anywhere", async () => {
    stubFetch((url) => (url.hostname.includes("photon") ? { features: [] } : []));
    const outcome = await run(geocodeAddress("קקקקק זזזזז", { deep: true, refresh: true, deadline: Date.now() + 60_000 }));
    expect(outcome.status).toBe("missing");
    expect(outcome.lat).toBeNull();
  });

  it("offers the city centre, never a guess, when the place inside a named city is not found", async () => {
    stubFetch((url) => {
      if (url.hostname.includes("photon")) return { features: [] };
      return (url.searchParams.get("q") ?? "") === "ערד" ? nominatimHit("ערד, ישראל", 31.26, 35.21) : [];
    });
    const outcome = await run(geocodeAddress("מחנה זזזזז, ערד", { deep: true, refresh: true, deadline: Date.now() + 60_000 }));
    // Either the user is asked to pick the city centre, or a rough match is flagged for confirmation: never a silent "ok".
    expect(outcome.status === "ambiguous" || outcome.lowConfidence === true).toBe(true);
    expect(outcome.candidates.length).toBeGreaterThan(0);
    expect(outcome.candidates.every((item) => item.label.includes("ערד"))).toBe(true);
  });

  it("does not offer same-named places in other settlements as alternatives", async () => {
    stubFetch((url) => {
      if (url.hostname.includes("photon")) return { features: [] };
      const q = url.searchParams.get("q") ?? "";
      if (q === "נתיבות") return nominatimHit("נתיבות, ישראל", 31.42, 34.59);
      return q.includes("נתיבות") ? nominatimHit("אזור תעשיה חצב, דרום השרון, ישראל", 32.2, 34.9) : [];
    });
    const outcome = await run(geocodeAddress("אזור תעשיה נתיבות", { deep: true, refresh: true, deadline: Date.now() + 60_000 }));
    expect(outcome.candidates.some((item) => item.label.includes("חצב"))).toBe(false);
    expect(outcome.lat === null || Math.abs((outcome.lat ?? 0) - 31.42) < 0.1).toBe(true);
  });

  it("only schedules the extended search for unsettled results", () => {
    expect(needsDeepSearch({ status: "ok" })).toBe(false);
    expect(needsDeepSearch({ status: "ok", lowConfidence: true, source: "gazetteer" })).toBe(false);
    expect(needsDeepSearch({ status: "ok", lowConfidence: true, source: "photon" })).toBe(true);
    expect(needsDeepSearch({ status: "ambiguous" })).toBe(true);
    expect(needsDeepSearch({ status: "missing" })).toBe(true);
  });
});
