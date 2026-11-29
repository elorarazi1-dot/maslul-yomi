import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { explainResolution, planStop, resolveStops } from "@/lib/resolve";
import { resetGeminiModelCache, resetGrounding, groundingAvailable } from "@/lib/vision";
import type { StopDraft, StopUnderstanding } from "@/lib/types";

const draft = (u: Partial<StopUnderstanding>, extra: Partial<StopDraft> = {}): StopDraft => {
  const understanding: StopUnderstanding = { kind: "company_or_site", name: "", street: "", houseNumber: "", city: "", cityInferred: false, region: "", confidence: 0.9, raw: "", ...u };
  const street = [understanding.street, understanding.houseNumber].filter(Boolean).join(" ");
  const address = understanding.kind === "company_or_site" ? [understanding.name, understanding.city].filter(Boolean).join(", ") : [street, understanding.city].filter(Boolean).join(", ");
  return { id: `s-${Math.random()}`, name: understanding.name, address, note: "", when: "", contact: "", phone: "", understanding, ...extra };
};

describe("routing by kind", () => {
  it("searches a street address as street + number + city and fills a missing city from the sheet", () => {
    const plan = planStop(draft({ kind: "street_address", street: "הרצל", houseNumber: "10" }), "כפר סבא");
    expect(plan.primary).toBe("הרצל 10, כפר סבא");
    expect(plan.cityFilled).toBe(true);
  });

  it("searches a company by name (+ city when written) and never invents a city for it", () => {
    expect(planStop(draft({ kind: "company_or_site", name: "מפעל אלפא", city: "נתיבות" }), "כפר סבא").primary).toBe("מפעל אלפא, נתיבות");
    const plan = planStop(draft({ kind: "company_or_site", name: "מפעל אלפא" }), "כפר סבא");
    expect(plan.primary).toBe("מפעל אלפא");
    expect(plan.cityFilled).toBe(false);
  });

  it("tries the address first for a mixed line and keeps the name as the second reading", () => {
    const plan = planStop(draft({ kind: "mixed", name: "סוללה", street: "הנשיא", houseNumber: "3", city: "הרצליה" }), "");
    expect(plan.primary).toBe("הנשיא 3, הרצליה");
    expect(plan.alternates).toEqual(["סוללה, הרצליה"]);
  });

  it("explains what was understood in Hebrew", () => {
    const company = planStop(draft({ kind: "company_or_site", name: "טרה", city: "נתיבות" }), "");
    const ok = { status: "ok" as const, lat: 31.4, lng: 34.6, label: "טרה, נתיבות, ישראל", candidates: [], source: "nominatim" as const };
    expect(explainResolution(company, ok, {})).toBe("זוהה כשם חברה/אתר: טרה (נתיבות) → טרה, נתיבות");
    expect(explainResolution(company, { ...ok, matchReason: "corroborated" }, { lookup: "model" })).toContain("הוצעה על ידי המודל ואומתה במפה");
    expect(explainResolution(company, { ...ok, matchReason: "normalized" }, { lookup: "model" })).not.toContain("המודל");
    const street = planStop(draft({ kind: "street_address", street: "הרצל", houseNumber: "10" }), "כפר סבא");
    expect(explainResolution(street, { ...ok, label: "הרצל, כפר סבא" }, {})).toContain("זוהה ככתובת: הרצל 10, כפר סבא (העיר הושלמה לפי שאר הדף)");
    expect(explainResolution(company, { ...ok, status: "missing", lat: null, lng: null, label: "" }, {})).toContain("לא נמצא מיקום ודאי");
  });
});

// ---------- end to end with mocked network ----------

const hit = (name: string, lat: number, lng: number) => [{ lat: String(lat), lon: String(lng), display_name: name, importance: 0.4 }];

interface World {
  nominatim: (q: string) => unknown[];
  gemini?: (body: { tools?: unknown }) => { status: number; text?: string; grounded?: boolean };
}

function stubWorld(world: World) {
  const geminiCalls: { grounded: boolean }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      if (url.hostname === "generativelanguage.googleapis.com") {
        if (url.pathname.endsWith("/models")) return json({ models: [{ name: "models/gemini-3.5-flash-lite", supportedGenerationMethods: ["generateContent"] }] });
        const body = JSON.parse(String(init?.body ?? "{}")) as { tools?: unknown };
        geminiCalls.push({ grounded: Boolean(body.tools) });
        const answer = world.gemini?.(body) ?? { status: 200, text: JSON.stringify({ candidates: [] }) };
        if (answer.status !== 200) return json({ error: { message: "blocked" } }, answer.status);
        return json({
          candidates: [{ content: { parts: [{ text: answer.text }] }, ...(answer.grounded ? { groundingMetadata: { webSearchQueries: ["q"] } } : {}) }],
        });
      }
      if (url.hostname.includes("photon")) return json({ features: [] });
      return json(world.nominatim(url.searchParams.get("q") ?? ""));
    }),
  );
  return geminiCalls;
}

async function run<T>(promise: Promise<T>): Promise<T> {
  const done = promise.then((value) => value);
  await vi.runAllTimersAsync();
  return done;
}

describe("resolution with mocked Gemini and map search", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    for (const key of ["GOOGLE_MAPS_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) delete process.env[key];
    vi.stubEnv("GEMINI_API_KEY", "test-key");
    resetGeminiModelCache();
    resetGrounding();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const companyStop = () => draft({ kind: "company_or_site", name: "מפעל זזזאלפא", region: "הנגב" });
  const lookupAnswer = JSON.stringify({ candidates: [{ street: "הרצל", house_number: "5", city: "נתיבות", confidence: 0.8 }] });

  it("does not ask the model for a street address and geocodes it structurally", async () => {
    const queries: string[] = [];
    const calls = stubWorld({
      nominatim: (q) => {
        queries.push(q);
        return q === "הרצל 10, כפר סבא" ? hit("הרצל 10, כפר סבא, ישראל", 32.177, 34.907) : [];
      },
    });
    const [result] = await run(resolveStops([draft({ kind: "street_address", street: "הרצל", houseNumber: "10", city: "כפר סבא" })], { startLabel: "כפר סבא" }));
    expect(result.outcome.status).toBe("ok");
    expect(result.outcome.lowConfidence).toBeFalsy();
    expect(queries[0]).toBe("הרצל 10, כפר סבא");
    expect(calls).toHaveLength(0);
    expect(result.understood).toContain("זוהה ככתובת");
  });

  it("looks up an unknown company once, geocodes the proposed address and accepts it when the map name search agrees", async () => {
    const calls = stubWorld({
      nominatim: (q) => {
        if (q === "הרצל 5, נתיבות") return hit("הרצל 5, נתיבות, ישראל", 31.4210, 34.5890);
        if (q.includes("זזזאלפא") && q.includes("נתיבות")) return hit("מפעל זזזאלפא, נתיבות, ישראל", 31.4225, 34.5905);
        return [];
      },
      gemini: () => ({ status: 200, text: lookupAnswer, grounded: true }),
    });
    const [result] = await run(resolveStops([companyStop()], { startLabel: "כפר סבא", meta: { region: "הנגב", cities: ["נתיבות"] } }));
    expect(calls.filter((call) => call.grounded)).toHaveLength(1);
    expect(result.outcome.status).toBe("ok");
    expect(result.outcome.lowConfidence).toBeFalsy();
    expect(result.outcome.lat).toBeCloseTo(31.42, 1);
    expect(result.understood).toContain("זוהה כשם חברה/אתר");
  });

  it("does not accept a model-only address silently: the user is asked to confirm", async () => {
    stubWorld({
      nominatim: (q) => (q === "הרצל 5, נתיבות" ? hit("הרצל 5, נתיבות, ישראל", 31.421, 34.589) : []),
      gemini: () => ({ status: 200, text: lookupAnswer }),
    });
    const [result] = await run(resolveStops([companyStop()], { startLabel: "כפר סבא" }));
    expect(result.outcome.status === "ambiguous" || result.outcome.lowConfidence === true || result.outcome.status === "missing").toBe(true);
    expect(result.outcome.status === "ok" && !result.outcome.lowConfidence).toBe(false);
  });

  it("rejects a proposed address far from the rest of the sheet's region", async () => {
    const calls = stubWorld({
      nominatim: (q) => {
        if (q === "הרצל 10, כפר סבא") return hit("הרצל 10, כפר סבא, ישראל", 32.177, 34.907);
        if (q === "הרצל 5, קריית שמונה") return hit("הרצל 5, קריית שמונה, ישראל", 33.207, 35.57);
        return [];
      },
      gemini: () => ({ status: 200, text: JSON.stringify({ candidates: [{ street: "הרצל", house_number: "5", city: "קריית שמונה", confidence: 0.9 }] }) }),
    });
    const results = await run(
      resolveStops([draft({ kind: "street_address", street: "הרצל", houseNumber: "10", city: "כפר סבא" }), companyStop()], { startLabel: "כפר סבא" }),
    );
    expect(calls.length).toBeGreaterThan(0);
    expect(results[0].outcome.status).toBe("ok");
    const far = results[1].outcome;
    expect(far.status === "ok" && !far.lowConfidence).toBe(false);
  });

  it("falls back to a plain model lookup when Google Search grounding is not allowed", async () => {
    const calls = stubWorld({
      nominatim: () => [],
      gemini: (body) => (body.tools ? { status: 403 } : { status: 200, text: lookupAnswer }),
    });
    await run(resolveStops([companyStop()], { startLabel: "כפר סבא" }));
    expect(calls.some((call) => call.grounded)).toBe(true);
    expect(calls.some((call) => !call.grounded)).toBe(true);
    expect(groundingAvailable()).toBe(false);
  });

  it("limits model lookups to a few per sheet", async () => {
    const calls = stubWorld({ nominatim: () => [], gemini: () => ({ status: 200, text: JSON.stringify({ candidates: [] }) }) });
    const stops = Array.from({ length: 7 }, (_, index) => draft({ kind: "company_or_site", name: `חברה זזז${index}` }));
    await run(resolveStops(stops, { startLabel: "כפר סבא", budgetMs: 600_000 }));
    expect(calls.length).toBeLessThanOrEqual(5);
  });
});
