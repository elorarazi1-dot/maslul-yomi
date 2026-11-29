import { GAZETTEER, GENERIC_WORDS } from "@/lib/gazetteer";
import { allSettlementNames, cityOf } from "@/lib/cities";
import { expandAbbreviations, hasHebrew, hasLatin, splitScripts } from "@/lib/hebrew-abbrev";
import { spellFix } from "@/lib/place-list";
import { phraseSkeleton, similarity, tokenize } from "@/lib/text-match";

/**
 * Alternative search strings for a place the geocoders did not find: normalised text, spelling and
 * phonetic variants, similar known names, with and without city. Pure functions, no network.
 */

export type VariantReason = "normalized" | "spelling" | "similar-name" | "phonetic" | "stripped" | "part" | "with-city" | "llm" | "grounded" | "corroborated";

export interface Variant {
  query: string;
  reason: VariantReason;
}

/** Letters that Hebrew writers (and OCR) commonly confuse. */
const CONFUSABLE: Record<string, string[]> = {
  א: ["ע"],
  ע: ["א"],
  ת: ["ט"],
  ט: ["ת"],
  כ: ["ק", "ח"],
  ק: ["כ"],
  ח: ["כ"],
  ס: ["ש", "צ"],
  ש: ["ס"],
  צ: ["ס"],
  ב: ["ו"],
  ג: ["ק"],
};

export function normalizeText(text: string): string {
  return expandAbbreviations(text)
    .replace(/[\u0591-\u05C7]/g, "")
    .replace(/[\u05F3\u2019\u2018`´]/g, "'")
    .replace(/[\u05F4\u201C\u201D]/g, '"')
    .replace(/\([^)]*\)/g, " ")
    .replace(/[•*|]/g, " ")
    .replace(/^\s*(?:רחוב|רח['׳]?)\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function stripNumber(text: string): string {
  return text.replace(/\s+\d{1,4}[א-ת]?(?=\s*,|\s*$)/g, "").replace(/\s+/g, " ").trim();
}

const KIND_WORDS = new Set(["קיבוץ", "קבוצת", "מושב", "מועצה", "אזורית", "ישוב", "יישוב"]);

const KNOWN_NAMES = [...allSettlementNames(), ...GAZETTEER.flatMap((place) => place.aliases)];

/** Known names that look like a window of the text (spelling errors, different transliteration). */
export function similarKnownNames(window: string[], limit = 2, minSimilarity = 0.7): string[] {
  const core = (words: string[]) => words.filter((token) => !GENERIC_WORDS.has(token) && !KIND_WORDS.has(token));
  const typed = core(window);
  const key = phraseSkeleton(typed);
  if (key.length < 4) return [];
  const scored: { name: string; score: number }[] = [];
  for (const name of KNOWN_NAMES) {
    // Compare the distinctive part only: "קיבוץ X" must not match "קבוצת Y" because of the shared kind word.
    const score = similarity(core(name.split(" ")).join(" "), typed.join(" "));
    if (score >= minSimilarity && score < 1) scored.push({ name, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((item) => item.name);
}

/** One-letter confusable swaps and vowel-letter (ו/י) toggles for a single word. */
export function phoneticWordVariants(word: string, limit = 6): string[] {
  if (word.length < 3 || !/^[א-ת]+$/.test(word)) return [];
  const out = new Set<string>();
  for (let i = 0; i < word.length; i += 1) {
    for (const swap of CONFUSABLE[word[i]] ?? []) out.add(word.slice(0, i) + swap + word.slice(i + 1));
    if ((word[i] === "ו" || word[i] === "י") && word.length > 3) out.add(word.slice(0, i) + word.slice(i + 1));
  }
  for (const vowel of ["י", "ו"]) {
    for (let i = 1; i < word.length; i += 1) {
      if (word[i - 1] !== vowel && word[i] !== vowel) out.add(word.slice(0, i) + vowel + word.slice(i));
    }
  }
  out.delete(word);
  return [...out].slice(0, limit * 3).sort((a, b) => Math.abs(a.length - word.length) - Math.abs(b.length - word.length)).slice(0, limit);
}

export function buildVariants(address: string, context?: { cities?: string[] }, max = 10): Variant[] {
  const out: Variant[] = [];
  const seen = new Set<string>([address.trim()]);
  const add = (query: string, reason: VariantReason) => {
    const cleaned = query.replace(/\s+,/g, ",").replace(/\s+/g, " ").trim();
    if (cleaned.length < 2 || seen.has(cleaned)) return;
    seen.add(cleaned);
    out.push({ query: cleaned, reason });
  };

  const normalized = normalizeText(address);
  add(normalized, "normalized");
  add(spellFix(normalized), "spelling");
  add(stripNumber(normalized), "normalized");

  const tokens = tokenize(normalized);
  const stripped = tokens.filter((word) => !GENERIC_WORDS.has(word)).join(" ");
  add(stripped, "stripped");

  // Similar known names for each 1-3 word window.
  for (let length = Math.min(3, tokens.length); length >= 1; length -= 1) {
    for (let i = 0; i + length <= tokens.length; i += 1) {
      for (const name of similarKnownNames(tokens.slice(i, i + length), 1)) {
        add([...tokens.slice(0, i), name, ...tokens.slice(i + length)].join(" "), "similar-name");
      }
    }
  }

  // Mixed Hebrew/English names: each script alone is often what the map knows the place by.
  if (hasHebrew(normalized) && hasLatin(normalized)) {
    const { hebrew, latin } = splitScripts(normalized);
    const city = cityOf(normalized);
    if (latin) add(city && !latin.includes(city) ? `${latin} ${city}` : latin, "part");
    if (hebrew) add(hebrew, "part");
  }

  // Comma parts alone: "name, city" -> "name", "city".
  const parts = normalized.split(/\s*,\s*/).filter(Boolean);
  if (parts.length > 1) for (const part of parts) add(part, "part");

  // Phonetic / spelling variants of the first words that are not a known settlement.
  const words = tokens.filter((word) => !GENERIC_WORDS.has(word));
  const longest = [...words].sort((a, b) => b.length - a.length).slice(0, 2);
  for (const word of longest) {
    for (const variant of phoneticWordVariants(word, 3)) {
      add(tokens.map((token) => (token === word ? variant : token)).join(" "), "phonetic");
    }
  }

  // Add a city when the text has none, using the cities of the other stops.
  if (!cityOf(normalized)) {
    for (const city of (context?.cities ?? []).slice(0, 2)) {
      add(`${stripped || normalized}, ${city}`, "with-city");
    }
  }
  return out.slice(0, max);
}
