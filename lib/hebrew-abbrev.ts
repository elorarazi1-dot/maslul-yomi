import type { StopKind } from "@/lib/types";

const NOT_HEB = "(?<![א-ת])";
const NOT_HEB_AFTER = "(?![א-ת])";
const rx = (source: string) => new RegExp(`${NOT_HEB}${source}${NOT_HEB_AFTER}`, "g");

/** Straight quotes and apostrophes so abbreviations written with ״ ” ׳ ’ all look the same. */
export function normalizeQuotes(text: string): string {
  return text.replace(/[\u05F4\u201C\u201D\u201E]/g, '"').replace(/[\u05F3\u2018\u2019\u02BC`´]/g, "'");
}

const ABBREVIATIONS: [RegExp, string][] = [
  [rx('אזה"?ת'), "אזור תעשייה"],
  [rx('אז"ת'), "אזור תעשייה"],
  [rx('איזו"ת'), "אזור תעשייה"],
  [rx("רח['.]"), "רחוב"],
  [rx("שד['.]"), "שדרות"],
  [rx('מ\\.?א\\.?|מ"א'), "מועצה אזורית"],
  [rx('ביה"ס|בי"ס'), "בית ספר"],
  [rx('ביה"ח|בי"ח'), "בית חולים"],
  [rx('נתב"ג'), "נמל התעופה בן גוריון"],
  [rx('ת"א'), "תל אביב"],
  [rx('פ"ת'), "פתח תקווה"],
  [rx('ב"ש'), "באר שבע"],
  [rx('ר"ג'), "רמת גן"],
  [rx('ב"ב'), "בני ברק"],
  [rx('כ"ס'), "כפר סבא"],
  [rx('ה"ש'), "הוד השרון"],
  [rx('ראשל"צ|ראשלצ'), "ראשון לציון"],
  [rx("י-ם|י'ם"), "ירושלים"],
  [/(?<![א-ת])ק\.\s?(?=[א-ת])/g, "קריית "],
];

/** Company legal suffixes that never help a map search. */
const COMPANY_SUFFIX = /(?<![א-ת])(?:בע"מ|בעמ|בע\.מ\.?|בערבון מוגבל)(?![א-ת])|\b(?:Ltd\.?|Inc\.?|LLC|Co\.)(?=\s|$|,)/gi;
/** A P.O. box is not a place on a map. */
const PO_BOX = /(?<![א-ת])ת(?:\.\s?ד\.?|"ד|\.ד)\s*\d*/g;

export function stripCompanySuffix(text: string): string {
  return normalizeQuotes(text).replace(COMPANY_SUFFIX, " ").replace(/\s+/g, " ").replace(/\s+,/g, ",").trim();
}

/** Expand sheet abbreviations (אזה"ת, רח', ת"א ...) and drop what a geocoder cannot use (ת.ד., בע"מ). */
export function expandAbbreviations(text: string): string {
  let out = normalizeQuotes(text).replace(PO_BOX, " ");
  for (const [pattern, replacement] of ABBREVIATIONS) out = out.replace(pattern, replacement);
  return stripCompanySuffix(out).replace(/\s*,\s*,/g, ",").replace(/\s+/g, " ").replace(/^[\s,]+|[\s,]+$/g, "");
}

export function hasHebrew(text: string): boolean {
  return /[א-ת]/.test(text);
}

export function hasLatin(text: string): boolean {
  return /[A-Za-z]{2,}/.test(text);
}

/** The Hebrew words and the Latin words of a mixed-script name, for searching each alone. */
export function splitScripts(text: string): { hebrew: string; latin: string } {
  const hebrew = text.replace(/[A-Za-z][A-Za-z0-9&.'-]*/g, " ").replace(/\s+/g, " ").trim();
  const latin = text.replace(/[^A-Za-z0-9&.'\s-]/g, " ").replace(/\s+/g, " ").trim();
  return { hebrew, latin };
}

const COMPANY_WORDS =
  /(?<![א-ת])(?:חברת|חברה|מפעל|מפעלי|תעשיות|תעשיית|קבוצת|מרכז|מחסן|מחסני|סניף|בסיס|מחנה|בית ספר|בית חולים|קניון|נמל|מכון|מרלו"ג|לוגיסטיקה|לוגיסטי|מפעלים|אתר|מתחם|פארק|מכללת|אוניברסיטת|מטבח|מאפיית|מאפיה|חוות|מושב|קיבוץ|אולם|מסעדת|מלון)(?![א-ת])|בע"מ|Ltd|Inc|Group|Industries|Logistics|Factory/;
const STREET_WORD = /(?<![א-ת])(?:רחוב|שדרות|דרך|סמטת|כיכר|ככר|שד'|רח')(?![א-ת])/;
/** "<words> <number>" (a house number after a street name), not a year or a phone. */
const HOUSE_NUMBER = /[א-ת"'][\s]+\d{1,4}[א-ת]?(?=\s*(?:,|$))/;

/**
 * Offline guess of what a line is, used when the model is unavailable and to sanity-check its answer.
 * Street words or a house number mean a street address; company words mean a company or site; both mean mixed.
 */
export function classifyLine(text: string): { kind: StopKind; confidence: number } {
  const line = normalizeQuotes(text).trim();
  const street = STREET_WORD.test(line) || HOUSE_NUMBER.test(line);
  const company = COMPANY_WORDS.test(line) || hasLatin(line);
  if (street && company) return { kind: "mixed", confidence: 0.6 };
  if (street) return { kind: "street_address", confidence: 0.75 };
  if (company) return { kind: "company_or_site", confidence: 0.7 };
  return { kind: "company_or_site", confidence: 0.4 };
}

const ARABIC_TO_HEBREW: Record<string, string> = {
  ا: "א", ب: "ב", ت: "ת", ث: "ת", ج: "ג", ح: "ח", خ: "כ", د: "ד", ذ: "ד", ر: "ר", ز: "ז", س: "ס", ش: "ש", ص: "צ",
  ض: "צ", ط: "ט", ظ: "ט", ع: "ע", غ: "ג", ف: "פ", ق: "ק", ك: "כ", ل: "ל", م: "מ", ن: "נ", ه: "ה", و: "ו", ي: "י",
  ى: "י", ة: "ה", ء: "", أ: "א", إ: "א", آ: "א", ؤ: "ו", ئ: "י",
};

/** Vision models sometimes return Arabic look-alike letters inside a Hebrew word ("פלساון"); turn them back into Hebrew. */
export function arabicToHebrew(text: string): string {
  if (!/[\u0600-\u06FF]/.test(text) || !hasHebrew(text)) return text;
  const FINAL: Record<string, string> = { נ: "ן", מ: "ם", צ: "ץ", פ: "ף", כ: "ך" };
  return text.replace(/\S*[\u0600-\u06FF]\S*/g, (word) =>
    word.replace(/[\u0600-\u06FF]/g, (char) => ARABIC_TO_HEBREW[char] ?? char).replace(/[נמצפכ](?![א-ת])/, (letter) => FINAL[letter]),
  );
}
