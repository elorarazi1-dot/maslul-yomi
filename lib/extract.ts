import { MISSING_VISION_MESSAGE } from "@/lib/camera-capture";
import { parseModelStops } from "@/lib/model-json";
import { parseStopSheet } from "@/lib/parser";
import { parsePlaceList } from "@/lib/place-list";
import { configuredVision } from "@/lib/providers";
import { readImageWithVision, VisionError } from "@/lib/vision";
import type { StopDraft } from "@/lib/types";

const PROMPT = `You extract delivery or visit stops from a photographed printed sheet used by an Israeli business, or from pasted Hebrew text.

Return ONLY JSON:
{"stops":[{"name":"","address":"","note":"","contact":"","phone":""}]}

Rules:
- A side column or margin of printed clock times is a schedule. IGNORE those times completely. Do not copy them into any field.
- Any free-text or handwritten note about a stop goes into "note" VERBATIM, in the original Hebrew.
- Keep time words inside the note when they were written as a note, for example "רק אחרי 12:00", "עד 10:00", "בבוקר", "בסוף היום". Do not invent a separate time field.
- "address" is a full navigable Israeli address: street, number when visible, and city. Hebrew. When the sheet only gives a place name (a base, factory, park, moshav), put that place name in "address" as written.
- "name" is the customer or business. "contact" is a person to call, when one is written. "phone" is the phone as written.
- Never refuse and never write "unknown". If you cannot tell the full address, put the most specific place text you can read (site, company, base, settlement) in "address" exactly as written.
- Do not invent stops. Skip unreadable lines.`;

export async function extractStops(input: {
  text?: string;
  imageBase64?: string;
  mediaType?: string;
}): Promise<{ stops: StopDraft[]; extractor: "heuristic" | "llm"; warnings: string[] }> {
  const warnings: string[] = [];
  const text = input.text?.trim() ?? "";
  const hasImage = Boolean(input.imageBase64);
  if (!text && !hasImage) {
    throw new Error("הדביקו רשימת תחנות או צרפו תמונה של הדף.");
  }

  if (hasImage) {
    const provider = configuredVision();
    if (!provider) {
      if (text) {
        warnings.push(MISSING_VISION_MESSAGE);
        return { ...heuristic(text), warnings };
      }
      throw new Error(MISSING_VISION_MESSAGE);
    }
    if ((input.imageBase64?.length ?? 0) > 12_000_000) {
      throw new Error("התמונה גדולה מדי. בחרו תמונה קטנה יותר או הדביקו את הרשימה כטקסט.");
    }
    const image = await normalizeImage(input.imageBase64 ?? "", input.mediaType || "image/jpeg");
    try {
      const instruction = text ? `${PROMPT}\n\nטקסט נוסף מהמשתמש:\n${text}` : PROMPT;
      const raw = await readImageWithVision(provider, image, instruction);
      let stops: StopDraft[];
      try {
        stops = parseModelStops(raw);
      } catch {
        throw new VisionError("empty", "model answer was not a stop list");
      }
      if (stops.length === 0) throw new VisionError("empty");
      // A stop the model could not place still has a name or description: search by that.
      return { stops: stops.map((stop) => (stop.address ? stop : { ...stop, address: stop.name })), extractor: "llm", warnings };
    } catch (error) {
      if (text) {
        warnings.push("זיהוי התמונה נכשל, ולכן השתמשנו בטקסט שהודבק.");
        return { ...heuristic(text), warnings };
      }
      throw error instanceof Error ? error : new VisionError("unknown");
    }
  }

  return { ...heuristic(text), warnings };
}

function heuristic(text: string): { stops: StopDraft[]; extractor: "heuristic" } {
  const stops = parsePlaceList(text) ?? parseStopSheet(text);
  if (stops.length === 0) {
    throw new Error("לא נמצאו תחנות בטקסט. כתבו כל מקום או כתובת בשורה נפרדת.");
  }
  return { stops, extractor: "heuristic" };
}

async function normalizeImage(base64: string, mediaType: string): Promise<{ base64: string; mediaType: string }> {
  const type = mediaType.toLowerCase();
  let buffer = Buffer.from(base64, "base64");
  if (type.includes("heic") || type.includes("heif")) {
    try {
      const convert = (await import("heic-convert")).default;
      buffer = Buffer.from(await convert({ buffer, format: "JPEG", quality: 0.85 }));
    } catch (error) {
      console.error("HEIC conversion failed", error instanceof Error ? error.message : error);
      throw new VisionError("bad_image");
    }
  } else if (!["image/jpeg", "image/png", "image/gif", "image/webp"].includes(type)) {
    throw new Error("אפשר להעלות JPG, PNG, WEBP או HEIC. נסו קובץ אחר.");
  }
  // Apply the EXIF rotation (iPhone photos) and keep the upload to the model small.
  try {
    const sharp = (await import("sharp")).default;
    const out = await sharp(buffer)
      .rotate()
      .resize({ width: 2000, height: 2000, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 85 })
      .toBuffer();
    return { base64: out.toString("base64"), mediaType: "image/jpeg" };
  } catch (error) {
    console.error("image normalize failed", error instanceof Error ? error.message : error);
    if (type.includes("heic") || type.includes("heif")) return { base64: buffer.toString("base64"), mediaType: "image/jpeg" };
    throw new VisionError("bad_image");
  }
}
