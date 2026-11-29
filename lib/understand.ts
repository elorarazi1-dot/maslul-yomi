import { classifyLine, expandAbbreviations, stripCompanySuffix } from "@/lib/hebrew-abbrev";
import { extractJson, modelRows, normalizeModelStop, textField } from "@/lib/model-json";
import type { StopDraft, StopKind, StopUnderstanding } from "@/lib/types";

/** One structured call reads the whole sheet (photo or text) and says what each line is. */
export const UNDERSTAND_PROMPT = `You read a whole route sheet used by an Israeli driver (a photo of it, or pasted text) and understand every stop on it.

Return ONLY JSON:
{"sheet":{"region":"","cities":[""]},"stops":[{"role":"stop","kind":"company_or_site","name":"","street":"","house_number":"","city":"","city_inferred":false,"region":"","contact":"","phone":"","note":"","confidence":0.0,"raw":""}]}

Rules:
- One entry per stop line, in sheet order. If several places are run together on one line, split them into separate stops. "role" is "start" or "end" only when the sheet explicitly labels a departure or final point; otherwise "stop".
- "kind": "street_address" = a street (usually with a house number) and a city and NO business name; "company_or_site" = only a company, factory, warehouse, base, park, industrial zone, kibbutz/moshav or other named site and NO street; "mixed" = a name and a street address on the same line.
- "name": the company or site exactly as written, without legal suffixes such as בע"מ. Keep English or mixed Hebrew/English names as they are. Fix a typo only when you are certain.
- A company inside an industrial zone or park ("אלביט מערכות, אזה"ת מת"ם חיפה"): "name" is only the company, and the zone goes to "region" ("אזור תעשייה מת"ם"), never into "name".
- "street" and "house_number" separately. Expand abbreviations: אזה"ת = אזור תעשייה, רח' = רחוב, ת"א = תל אביב. A P.O. box (ת.ד.) is not a street: put it in "note".
- "city": the city or settlement written for that stop. When it is missing and the other lines of the sheet clearly share one region or city, write the most likely city and set "city_inferred" to true. Never invent a city when unsure; leave it empty and use "region" for a hint such as "השרון" or "אזור תעשייה ברקן".
- "sheet.region" is the common region of the sheet, "sheet.cities" the distinct cities written on it.
- phone, contact person, free-text notes and time constraints ("עד 10:00", "בבוקר") are NOT part of name or street. Put the phone in "phone", the person in "contact", the free text verbatim in "note". A column of printed clock times is a schedule: ignore it.
- "confidence" is how sure you are of the parse (0 to 1), not of the location. "raw" is the original text of the line.
- Output valid JSON: escape any double quote inside a string (write אזה\\"ת). Write Hebrew text with Hebrew letters only (never Arabic-script look-alikes). Never refuse and never write "unknown". Do not invent stops. Skip unreadable lines.`;

export interface SheetMeta {
  region: string;
  cities: string[];
  start?: string;
  end?: string;
}

export interface UnderstoodSheet {
  stops: StopDraft[];
  meta: SheetMeta;
}

function kindOf(value: unknown): StopKind | null {
  return value === "company_or_site" || value === "street_address" || value === "mixed" ? value : null;
}

/** Street + number + city (or name + city) as one searchable string. */
export function composeAddress(u: Pick<StopUnderstanding, "kind" | "name" | "street" | "houseNumber" | "city">): string {
  const street = [u.street, u.houseNumber].filter(Boolean).join(" ").trim();
  const parts = u.kind === "company_or_site" ? [u.name, u.city] : street ? [street, u.city] : [u.name, u.city];
  return parts.filter(Boolean).join(", ");
}

/** Decide the kind from the fields themselves: the model's label is only used when the fields do not say. */
function deriveKind(declared: StopKind | null, u: { name: string; street: string; houseNumber: string }, raw: string): { kind: StopKind; agrees: boolean } {
  const hasStreet = Boolean(u.street || u.houseNumber);
  const derived: StopKind | null = hasStreet && u.name ? "mixed" : hasStreet ? "street_address" : u.name ? "company_or_site" : null;
  if (derived) return { kind: derived, agrees: !declared || declared === derived };
  const guess = classifyLine(raw).kind;
  return { kind: declared ?? guess, agrees: true };
}

/** "אלביט מערכות - אזור תעשייה מת"ם" -> the company, and the zone as a region hint. */
export function splitNameAndZone(name: string): { name: string; zone: string } {
  const match = /^(.+?)\s*[-–,|]\s*((?:אזור תעשייה|אזור תעשיה|פארק|אזה"ת)\s.+)$/.exec(name);
  if (!match) return { name, zone: "" };
  return { name: match[1].trim(), zone: expandAbbreviations(match[2]) };
}

export function understandingFromRow(row: unknown): StopUnderstanding | null {
  const r = row && typeof row === "object" ? (row as Record<string, unknown>) : null;
  if (!r) return null;
  const split = splitNameAndZone(stripCompanySuffix(textField(r.name)));
  const name = split.name;
  const street = expandAbbreviations(textField(r.street));
  const houseNumber = textField(r.house_number ?? r.houseNumber).replace(/[^\dא-ת/-]/g, "");
  const city = expandAbbreviations(textField(r.city));
  const raw = textField(r.raw);
  if (!name && !street && !houseNumber && !city && !textField(r.address)) return null;
  const { kind } = deriveKind(kindOf(r.kind), { name, street, houseNumber }, raw || name);
  const confidence = typeof r.confidence === "number" && Number.isFinite(r.confidence) ? Math.max(0, Math.min(1, r.confidence)) : 0.7;
  return {
    kind,
    name,
    street,
    houseNumber,
    city,
    cityInferred: r.city_inferred === true && Boolean(city),
    region: textField(r.region) || split.zone,
    confidence,
    raw,
  };
}

/** Parse the whole-sheet answer: stops with their understanding, plus the sheet-wide region and cities. */
export function parseSheet(raw: string): UnderstoodSheet {
  const parsed = extractJson(raw);
  const rows = modelRows(parsed);
  const sheet = parsed && typeof parsed === "object" ? ((parsed as { sheet?: unknown }).sheet as Record<string, unknown> | undefined) : undefined;
  const meta: SheetMeta = {
    region: textField(sheet?.region),
    cities: Array.isArray(sheet?.cities) ? (sheet?.cities as unknown[]).map(textField).filter(Boolean) : [],
  };
  const stops: StopDraft[] = [];
  rows.forEach((row, index) => {
    const base = normalizeModelStop(row, index);
    const u = understandingFromRow(row);
    const role = row && typeof row === "object" ? (row as Record<string, unknown>).role : "stop";
    const label = u ? composeAddress(u) : base.address || base.name;
    if (role === "start" || role === "end") {
      if (label && !meta[role]) meta[role] = label;
      return;
    }
    const address = base.address || (u ? composeAddress(u) : "");
    if (!address && !base.name) return;
    stops.push({ ...base, name: u?.name || base.name, address: address || base.name, understanding: u ?? undefined });
  });
  return { stops, meta };
}

/** Most common city on the sheet, when it clearly dominates (used to fill a street address that has no city). */
export function dominantCity(stops: { understanding?: StopUnderstanding }[], metaCities: string[] = []): string {
  const counts = new Map<string, number>();
  let withCity = 0;
  for (const stop of stops) {
    const city = stop.understanding?.city;
    if (!city || stop.understanding?.cityInferred) continue;
    withCity += 1;
    counts.set(city, (counts.get(city) ?? 0) + 1);
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  if (ranked.length && (ranked[0][1] >= 2 || (ranked.length === 1 && withCity === 1)) && ranked[0][1] / withCity >= 0.5) return ranked[0][0];
  if (!ranked.length && metaCities.length === 1) return metaCities[0];
  return "";
}

/** Understanding for a line that was parsed without the model, from simple rules. */
export function understandLocally(draft: StopDraft): StopUnderstanding {
  const text = draft.address || draft.name;
  const { kind, confidence } = classifyLine(text);
  return {
    kind,
    name: kind === "street_address" ? "" : draft.name || "",
    street: "",
    houseNumber: "",
    city: "",
    cityInferred: false,
    region: "",
    confidence,
    raw: text,
  };
}
