import { namedSettlement } from "@/lib/cities";
import { GENERIC_WORDS } from "@/lib/gazetteer";
import { haversineKm, inIsrael } from "@/lib/geo";
import { phraseSkeleton, similarity, tokenize } from "@/lib/text-match";
import type { VariantReason } from "@/lib/query-variants";
import type { GeoCandidate, LatLng } from "@/lib/types";

export interface RawHit {
  lat: number;
  lng: number;
  label: string;
  /** How the search string that found this hit was derived from the user's text. */
  reason?: VariantReason | "original";
  via?: string;
}

export interface RankContext {
  /** Locations of the other stops that were already resolved. */
  others?: LatLng[];
  cities?: string[];
}

export interface Decision {
  status: "ok" | "ambiguous" | "missing";
  lat: number | null;
  lng: number | null;
  label: string;
  lowConfidence?: boolean;
  note?: string;
  matchReason?: string;
  candidates: GeoCandidate[];
}

/** True when the label mentions the settlement, tolerating spelling variants (קרית/קריית, ו/י). */
export function labelHasSettlement(label: string, settlement: string): boolean {
  const plain = label.replace(/[-–]/g, " ");
  if (plain.includes(settlement)) return true;
  const key = phraseSkeleton(tokenize(settlement));
  return key.length >= 3 && phraseSkeleton(tokenize(plain)).includes(key);
}

const STREET_WORDS = new Set(["רחוב", "רח", "שדרות", "שד", "דרך", "סמטת", "כיכר", "ככר"]);

/** The settlement named in the text: from the known list, or one of the cities the sheet itself mentions. */
function namedIn(query: string, known: string[] = []): string {
  return namedSettlement(query) || known.find((city) => city.length >= 3 && query.includes(city)) || "";
}

function queryWords(query: string, known: string[] = []): string[] {
  const words = tokenize(query).filter((word) => !GENERIC_WORDS.has(word) && !STREET_WORDS.has(word) && !/^\d+[א-ת]?$/.test(word));
  // The settlement is checked on its own (bonus / mismatch penalty); the name part decides how well the place matches.
  const settlement = new Set(tokenize(namedIn(query, known)));
  const name = words.filter((word) => !settlement.has(word));
  return name.length ? name : words;
}

/** How closely the whole result label equals the typed text (ignoring house numbers), 0..1. Stricter than relevance. */
export function directMatch(query: string, label: string, known: string[] = []): number {
  const words = queryWords(query, known);
  if (words.length === 0) return 0;
  const name = label.split(",")[0] ?? label;
  return Math.max(similarity(words.join(" "), name), similarity(words.join(" "), label));
}

/** How much of the typed name appears in the result label, 0..1. */
export function relevance(query: string, label: string, known: string[] = []): number {
  const words = queryWords(query, known);
  if (words.length === 0) return 0;
  const direct = directMatch(query, label, known);
  const labelKey = phraseSkeleton(label);
  const present = words.filter((word) => {
    const part = phraseSkeleton([word]);
    return part.length >= 2 && labelKey.includes(part);
  }).length;
  return Math.max(direct, present / words.length);
}

const REASON_PENALTY: Record<string, number> = {
  original: 0,
  normalized: 0,
  spelling: 0,
  stripped: 0.02,
  part: 0.06,
  "with-city": 0.02,
  "similar-name": 0.05,
  phonetic: 0.1,
  llm: 0.05,
  grounded: 0.05,
  corroborated: 0,
};

const GROUNDED_CAP = 0.85;
// A model-proposed address nobody else confirms is shown as a weak suggestion, never as a likely match.
const LLM_CAP = 0.5;

/**
 * A model-suggested address that lands within 3 km of a map hit for the typed name (or the other way round)
 * is confirmed by two independent sources: promote both to "corroborated".
 */
export function corroborate(query: string, hits: RawHit[]): RawHit[] {
  const isModel = (hit: RawHit) => hit.reason === "llm" || hit.reason === "grounded";
  return hits.map((hit) => {
    const others = hits.filter((other) => isModel(other) !== isModel(hit) && haversineKm(other, hit) <= 3);
    if (!others.length) return hit;
    const named = isModel(hit) ? others : [hit];
    const settlement = namedSettlement(query);
    // The settlement alone ("נתיבות") is not evidence for a specific site inside it.
    const evidence = named.some((item) => relevance(query, item.label) >= 0.65 && item.label.split(",")[0].trim() !== settlement);
    if (!evidence) return hit;
    return { ...hit, reason: "corroborated" as const };
  });
}

export function scoreHit(query: string, hit: RawHit, context?: RankContext): number {
  const reason = hit.reason ?? "original";
  const direct = relevance(query, hit.label, context?.cities);
  // A part of the text (or a stripped version) matching says little about the whole, so only full rewrites count.
  const viaScore = hit.via && reason !== "part" && reason !== "stripped" && reason !== "with-city" ? relevance(hit.via, hit.label, context?.cities) * 0.92 : 0;
  let score = Math.max(direct, viaScore) - (REASON_PENALTY[reason] ?? 0.05);
  // Two independent sources agree on where it is: that is stronger than how well the label reads.
  if (reason === "corroborated") score = Math.max(score, 0.88);
  const others = context?.others ?? [];
  if (others.length) {
    const nearest = Math.min(...others.map((point) => haversineKm(point, hit)));
    if (nearest <= 15) score += 0.1;
    else if (nearest <= 40) score += 0.05;
    else if (nearest > 120) score -= reason === "llm" || reason === "grounded" ? 0.25 : 0.1;
  }
  if ((context?.cities ?? []).some((city) => city && hit.label.includes(city))) score += 0.06;
  // The sheet names a city and the result is somewhere else: almost certainly a different place.
  // Street-corner results ("A/B") are weaker than the street itself when a house number was asked for.
  if (/\d/.test(query) && /\//.test(hit.label.split(",")[0] ?? "")) score -= 0.2;
  const named = namedIn(query, context?.cities);
  if (named && !labelHasSettlement(hit.label, named)) score -= 0.3;
  // A name suggested by the model is never trusted on its own: the user confirms it.
  const cap = reason === "llm" ? LLM_CAP : reason === "grounded" ? GROUNDED_CAP : 1;
  return Math.max(0, Math.min(cap, score));
}

function areaOf(label: string): string {
  const parts = label.split(",").map((part) => part.trim()).filter(Boolean);
  return parts.slice(1, 3).join(", ");
}

/** Score, drop foreign and duplicate hits (within 1 km), best first. */
export function rankCandidates(query: string, hits: RawHit[], context?: RankContext, limit = 6): (GeoCandidate & { reason?: string })[] {
  const scored = hits
    .filter((hit) => Number.isFinite(hit.lat) && Number.isFinite(hit.lng) && inIsrael(hit))
    .map((hit) => ({ hit, confidence: scoreHit(query, hit, context) }))
    .sort((a, b) => b.confidence - a.confidence);
  const kept: typeof scored = [];
  for (const item of scored) {
    if (kept.every((other) => haversineKm(other.hit, item.hit) > (other.hit.label === item.hit.label ? 6 : 1))) kept.push(item);
  }
  return kept.slice(0, limit).map(({ hit, confidence }) => ({
    lat: hit.lat,
    lng: hit.lng,
    label: hit.label,
    confidence: Math.round(confidence * 100) / 100,
    area: areaOf(hit.label) || undefined,
    reason: hit.reason,
  }));
}

/**
 * Pick a winner only when it is clearly the best. Otherwise return the top options for the user to choose
 * and never guess.
 */
export function decideFromCandidates(ranked: (GeoCandidate & { reason?: string })[]): Decision {
  const options = ranked.filter((item) => (item.confidence ?? 0) >= 0.35).slice(0, 5);
  const top = options[0];
  if (!top) return { status: "missing", lat: null, lng: null, label: "", candidates: [] };
  const second = options[1];
  const gap = second ? (top.confidence ?? 0) - (second.confidence ?? 0) : 1;
  const strong = (top.confidence ?? 0) >= 0.8 && gap >= 0.15;
  const candidates: GeoCandidate[] = options.map(({ lat, lng, label, confidence, area }) => ({ lat, lng, label, confidence, area }));
  if (!strong) {
    return {
      status: "ambiguous",
      lat: null,
      lng: null,
      label: "",
      note: "לא בטוחים איזה מקום הכוונה. בחרו את המתאים.",
      candidates,
    };
  }
  const exact = (top.confidence ?? 0) >= 0.9 && gap >= 0.2 && (top.reason === "normalized" || top.reason === "spelling" || top.reason === "stripped" || top.reason === "corroborated");
  return {
    status: "ok",
    lat: top.lat,
    lng: top.lng,
    label: top.label,
    matchReason: top.reason,
    lowConfidence: exact ? undefined : true,
    note: exact
      ? undefined
      : top.reason === "grounded"
        ? "הכתובת נמצאה בחיפוש ברשת. אשרו שזה המקום הנכון."
        : "נמצא בחיפוש מורחב לפי שם דומה. אשרו שזה המקום הנכון.",
    candidates,
  };
}
