import { requireUser } from "@/lib/http";
import { configuredVision } from "@/lib/providers";
import { geminiModelChain, listGeminiModels } from "@/lib/vision";

/** Which vision model chain the server would use. Shows model names only, never keys. */
export async function GET() {
  const denied = await requireUser();
  if (denied) return denied;
  const provider = configuredVision();
  if (provider !== "gemini") return Response.json({ provider });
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
