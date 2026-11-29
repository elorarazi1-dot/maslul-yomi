import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extractStops } from "@/lib/extract";
import { resetGeminiModelCache } from "@/lib/vision";

function stubGemini(answer: () => { status: number; text?: string }) {
  const bodies: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
      if (url.pathname.endsWith("/models")) return json({ models: [{ name: "models/gemini-3.5-flash-lite", supportedGenerationMethods: ["generateContent"] }] });
      bodies.push(String(init?.body ?? ""));
      const reply = answer();
      return reply.status === 200 ? json({ candidates: [{ content: { parts: [{ text: reply.text }] } }] }) : json({ error: {} }, reply.status);
    }),
  );
  return bodies;
}

describe("pasted text goes through the same whole-sheet understanding as a photo", () => {
  beforeEach(() => {
    for (const key of ["GOOGLE_GENERATIVE_AI_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "VISION_PROVIDER"]) delete process.env[key];
    vi.stubEnv("GEMINI_API_KEY", "test-key");
    resetGeminiModelCache();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("sends the whole text in one call and returns classified stops", async () => {
    const bodies = stubGemini(() => ({
      status: 200,
      text: JSON.stringify({
        sheet: { region: "השרון", cities: ["כפר סבא"] },
        stops: [
          { kind: "company_or_site", name: "מפעל אלפא", confidence: 0.9 },
          { kind: "street_address", street: "הרצל", house_number: "10", city: "כפר סבא", phone: "03-1234567" },
        ],
      }),
    }));
    const result = await extractStops({ text: "מפעל אלפא\nהרצל 10 כפר סבא 03-1234567" });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("מפעל אלפא");
    expect(result.extractor).toBe("llm");
    expect(result.stops.map((stop) => stop.understanding?.kind)).toEqual(["company_or_site", "street_address"]);
    expect(result.stops[1].phone).toBe("03-1234567");
    expect(result.meta?.region).toBe("השרון");
  });

  it("falls back to the plain parser, without failing, when the model is unavailable", async () => {
    stubGemini(() => ({ status: 500 }));
    const result = await extractStops({ text: "כור שורק\nבית חלקיה" });
    expect(result.extractor).toBe("heuristic");
    expect(result.stops.length).toBe(2);
  });
});

describe("fallback without the model", () => {
  it("makes one stop per line for a sheet with phones and notes", async () => {
    const { lineStops } = await import("@/lib/extract");
    const stops = lineStops('תנובה - מפעל נוף הגליל\nאסם, אזה"ת צפוני אשדוד, ת.ד. 55 בע"מ\nבן גוריון 5 נתניה, 09-8887766, עד 12:00');
    expect(stops).toHaveLength(3);
    expect(stops[1].address).toBe("אסם, אזור תעשייה צפוני אשדוד");
    expect(stops[2].phone).toBe("09-8887766");
    expect(stops[2].note).toContain("עד 12:00");
    expect(stops[2].address).toBe("בן גוריון 5 נתניה");
  });
});
