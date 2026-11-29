import { arabicToHebrew } from "@/lib/hebrew-abbrev";
import { interpretNote } from "@/lib/parser";
import type { StopDraft } from "@/lib/types";

const BARE_TIME = /^\d{1,2}[:.]\d{2}(\s*[-–]\s*\d{1,2}[:.]\d{2})?$/;

/** Pull the JSON value out of a model answer that may be wrapped in a code fence or prose. */
export function extractJson(raw: string): unknown {
  const cleaned = raw.trim().replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();
  const objectAt = cleaned.indexOf("{");
  const arrayAt = cleaned.indexOf("[");
  const start =
    objectAt === -1 ? arrayAt : arrayAt === -1 ? objectAt : Math.min(objectAt, arrayAt);
  if (start < 0) throw new Error("שירות הזיהוי לא החזיר רשימת תחנות. נסו שוב.");
  const slice = cleaned.slice(start);
  const end = Math.max(slice.lastIndexOf("}"), slice.lastIndexOf("]"));
  if (end < 0) throw new Error("שירות הזיהוי לא החזיר רשימת תחנות. נסו שוב.");
  const body = slice.slice(0, end + 1);
  try {
    return JSON.parse(body);
  } catch {
    // A Hebrew acronym such as אזה"ת or בע"מ sometimes comes back with an unescaped quote inside a string.
    try {
      return JSON.parse(body.replace(/(?<=[א-ת])"(?=[א-ת])/g, '\\"'));
    } catch {
      throw new Error("שירות הזיהוי החזיר תשובה לא קריאה. נסו שוב.");
    }
  }
}

export function modelRows(parsed: unknown): unknown[] {
  const rows = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { stops?: unknown }).stops)
      ? (parsed as { stops: unknown[] }).stops
      : null;
  if (!rows) throw new Error("שירות הזיהוי לא החזיר רשימת תחנות. נסו שוב.");
  return rows;
}

export function parseModelStops(raw: string): StopDraft[] {
  return modelRows(extractJson(raw))
    .map((row, index) => normalizeModelStop(row, index))
    .filter((stop) => stop.address || stop.name);
}

export function normalizeModelStop(row: unknown, index: number): StopDraft {
  const record = row && typeof row === "object" ? (row as Record<string, unknown>) : {};
  const noteRaw = textField(record.note);
  const note = BARE_TIME.test(noteRaw) ? "" : noteRaw;
  const interpreted = interpretNote(note);
  return {
    id: `llm-${index + 1}`,
    name: textField(record.name),
    address: textField(record.address),
    note,
    when: interpreted.when,
    window: interpreted.window,
    contact: textField(record.contact),
    phone: textField(record.phone),
  };
}

export function textField(value: unknown): string {
  return typeof value === "string" ? arabicToHebrew(value.trim()) : "";
}
