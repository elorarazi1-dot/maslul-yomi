import { requireUser } from "@/lib/http";
import { configuredVision, geminiKey } from "@/lib/providers";
import { geminiModelChain, listGeminiModels } from "@/lib/vision";

/** Which vision model chain the server would use. Shows model names only, never keys. */
export async function GET(request: Request) {
  const denied = await requireUser();
  if (denied) return denied;
  const provider = configuredVision();
  if (provider !== "gemini") return Response.json({ provider });
  const params = new URL(request.url).searchParams;
  if (params.get("grounding")) {
    // Is Google Search grounding allowed for this key? Reports status codes only.
    const chain = await geminiModelChain();
    const results = [];
    for (const model of chain.slice(0, 3)) {
      const started = Date.now();
      try {
        const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": geminiKey() },
          body: JSON.stringify({
            contents: [{ parts: [{ text: 'מהי הכתובת של מפעל "טרה" בנתיבות? ענה בשורה אחת.' }] }],
            tools: [{ google_search: {} }],
          }),
          signal: AbortSignal.timeout(25_000),
        });
        const data = response.ok ? ((await response.json()) as { candidates?: { groundingMetadata?: { webSearchQueries?: string[] } }[] }) : null;
        results.push({
          model,
          status: response.status,
          ms: Date.now() - started,
          grounded: Boolean(data?.candidates?.[0]?.groundingMetadata?.webSearchQueries?.length),
        });
      } catch (error) {
        results.push({ model, status: 0, ms: Date.now() - started, error: error instanceof Error ? error.name : "failed" });
      }
    }
    return Response.json({ grounding: results });
  }
  const probe = params.get("probe");
  if (probe) {
    // Tiny text-only call per model to compare speed and availability.
    const models = probe.split(",").map((name) => name.trim()).filter((name) => /^gemini-[\w.-]+$/.test(name)).slice(0, 8);
    const results = [];
    for (const model of models) {
      const started = Date.now();
      try {
        const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": geminiKey() },
          body: JSON.stringify({ contents: [{ parts: [{ text: "Reply with the single word: ok" }] }] }),
          signal: AbortSignal.timeout(25_000),
        });
        results.push({ model, status: response.status, ms: Date.now() - started });
      } catch (error) {
        results.push({ model, status: 0, ms: Date.now() - started, error: error instanceof Error ? error.name : "failed" });
      }
    }
    return Response.json({ results });
  }
  try {
    const [chain, available] = await Promise.all([geminiModelChain(), listGeminiModels()]);
    return Response.json({
      provider,
      configuredModel: process.env.GEMINI_MODEL?.trim() || null,
      chain,
      available: available.filter((name) => name.startsWith("gemini")).sort(),
    });
  } catch (error) {
    return Response.json({ provider, error: error instanceof Error ? error.message : "failed" }, { status: 502 });
  }
}
