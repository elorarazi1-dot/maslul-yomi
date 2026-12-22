import { MISSING_VISION_MESSAGE } from "@/lib/camera-capture";
import { expandAbbreviations } from "@/lib/hebrew-abbrev";
import { interpretNote, parseStopSheet } from "@/lib/parser";
import { parsePlaceList } from "@/lib/place-list";
import { configuredVision } from "@/lib/providers";
import { UNDERSTAND_PROMPT, parseSheet, type SheetMeta } from "@/lib/understand";
import { geminiConfigured, readImageWithVision, understandSheetText, VisionError } from "@/lib/vision";
import type { StopDraft } from "@/lib/types";

export async function extractStops(input: {
  text?: string;
  imageBase64?: string;
  mediaType?: string;
  /** Skip the model and use the plain parser (when the request is already out of time). */
  plainOnly?: boolean;
  /** Epoch ms by which the whole request should be done; sheet reading leaves time for locating the stops. */
  deadline?: number;
}): Promise<{ stops: StopDraft[]; extractor: "heuristic" | "llm"; warnings: string[]; meta?: SheetMeta }> {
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
      const instruction = text ? `${UNDERSTAND_PROMPT}\n\nטקסט נוסף מהמשתמש:\n${text}` : UNDERSTAND_PROMPT;
      const raw = await readImageWithVision(provider, image, instruction);
      return fromModel(raw, warnings);
    } catch (error) {
      if (text) {
        warnings.push("זיהוי התמונה נכשל, ולכן השתמשנו בטקסט שהודבק.");
        return { ...heuristic(text), warnings };
      }
      throw error instanceof Error ? error : new VisionError("unknown");
    }
  }

  // Pasted text: one structured call lets the model tell company names from street addresses.
  if (!input.plainOnly && configuredVision() === "gemini" && geminiConfigured()) {
    try {
      const budget = input.deadline ? Math.max(6_000, Math.min(30_000, input.deadline - Date.now() - 8_000)) : 30_000;
      return fromModel(await understandSheetText(UNDERSTAND_PROMPT, text, budget), warnings);
    } catch (error) {
      console.error("sheet understanding failed, using the plain parser", error instanceof Error ? error.message : error);
    }
  }
  return { ...heuristic(text), warnings };
}

/** Turn the model's whole-sheet answer into stops. A start or end row is reported, not added as a stop. */
function fromModel(raw: string, warnings: string[]): { stops: StopDraft[]; extractor: "llm"; warnings: string[]; meta: SheetMeta } {
  let parsed;
  try {
    parsed = parseSheet(raw);
  } catch {
    console.error("sheet answer could not be parsed:", raw.slice(0, 240).replace(/\s+/g, " "));
    throw new VisionError("empty", "model answer was not a stop list");
  }
  if (parsed.stops.length === 0) throw new VisionError("empty");
  if (parsed.meta.start) warnings.push(`הדף מציין נקודת יציאה: ${parsed.meta.start}. היא לא נוספה כתחנה, אפשר לעדכן אותה בשדה היציאה.`);
  if (parsed.meta.end) warnings.push(`הדף מציין נקודת סיום: ${parsed.meta.end}. היא לא נוספה כתחנה, אפשר לעדכן אותה בשדה הסיום.`);
  return { stops: parsed.stops, extractor: "llm", warnings, meta: parsed.meta };
}

/** Without the model, a sheet of several lines with phones and notes becomes one stop per line instead of one blob. */
export function lineStops(text: string): StopDraft[] {
  return text
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, index) => {
      const phone = /(?:\+?972|0)[\d\s-]{8,12}\d/.exec(line)?.[0] ?? "";
      const note = /(?:עד|אחרי|לפני|בבוקר|בסוף)[^,;|]*/.exec(line)?.[0]?.trim() ?? "";
      const place = expandAbbreviations(line.replace(phone, " ").replace(note, " ").replace(/[|;·]+/g, ",")).replace(/\s*,\s*(,\s*)*/g, ", ").replace(/^[\s,]+|[\s,]+$/g, "");
      const interpreted = interpretNote(note);
      return { id: `line-${index + 1}`, name: "", address: place, note, when: interpreted.when, window: interpreted.window, contact: "", phone: phone.trim() };
    })
    .filter((stop) => stop.address.length >= 2);
}

function heuristic(text: string): { stops: StopDraft[]; extractor: "heuristic" } {
  let stops = parsePlaceList(text) ?? parseStopSheet(text);
  const lines = text.split(/\n+/).filter((line) => line.trim()).length;
  if (lines >= 3 && stops.length === 1) stops = lineStops(text);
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
