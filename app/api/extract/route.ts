import { extractStops } from "@/lib/extract";
import { VisionError } from "@/lib/vision";
import { jsonError, readBody, requireUser } from "@/lib/http";
import { locateStops } from "@/lib/pipeline";

/**
 * Whole request budget: reading the sheet plus locating every stop. The phone should always get an answer
 * well before its own timeout; stops not located in time come back for the user to review.
 */
const REQUEST_BUDGET_MS = 24_000;
/** Time kept for locating the stops when a photo has to be read first. */
const LOCATE_RESERVE_MS = 9_000;

function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new VisionError("timeout")), Math.max(1_000, ms));
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function POST(request: Request) {
  const denied = await requireUser();
  if (denied) return denied;
  const body = (await readBody(request)) as {
    text?: unknown;
    imageBase64?: unknown;
    mediaType?: unknown;
    startLabel?: unknown;
    endLabel?: unknown;
  } | null;
  if (!body) return jsonError("הבקשה לא תקינה. נסו שוב.");

  const started = Date.now();
  const deadline = started + REQUEST_BUDGET_MS;
  const hasImage = typeof body.imageBase64 === "string" && body.imageBase64.length > 0;
  const text = typeof body.text === "string" ? body.text : "";
  try {
    const extracting = extractStops({
      text,
      imageBase64: typeof body.imageBase64 === "string" ? body.imageBase64 : undefined,
      mediaType: typeof body.mediaType === "string" ? body.mediaType : undefined,
      deadline,
    });
    let extracted: Awaited<typeof extracting>;
    try {
      extracted = hasImage ? await withDeadline(extracting, deadline - LOCATE_RESERVE_MS - Date.now()) : await extracting;
    } catch (error) {
      // Photo reading ran out of time: if the user also pasted the list, use it instead of failing.
      if (error instanceof VisionError && error.kind === "timeout" && text.trim()) {
        extracting.catch(() => undefined);
        extracted = await extractStops({ text, plainOnly: true });
      } else {
        throw error;
      }
    }
    const located = await locateStops(
      extracted.stops,
      typeof body.startLabel === "string" && body.startLabel.trim() ? body.startLabel.trim() : "כפר סבא",
      typeof body.endLabel === "string" && body.endLabel.trim() ? body.endLabel.trim() : "כפר סבא",
      extracted.meta,
      { deadline },
    );
    console.log(`extract done in ${Date.now() - started}ms, ${located.stops.length} stops`);
    return Response.json({
      ...located,
      warnings: extracted.warnings,
      extractor: extracted.extractor,
    });
  } catch (error) {
    if (error instanceof VisionError) {
      return Response.json({ error: error.message, code: error.kind }, { status: error.httpStatus });
    }
    console.error("extract failed", error instanceof Error ? error.message : error);
    const message = error instanceof Error ? error.message : "פענוח התחנות נכשל. נסו שוב.";
    return jsonError(message, 422);
  }
}
