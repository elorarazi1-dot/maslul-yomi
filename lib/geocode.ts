import { addressQueries, classifyResults, lookupKnown, normalizeAddress } from "@/lib/address";
import { GENERIC_WORDS, lookupGazetteer } from "@/lib/gazetteer";
import { haversineKm, inIsrael, ISRAEL_BBOX } from "@/lib/geo";
import { corroborate, decideFromCandidates, directMatch, labelHasSettlement, rankCandidates, relevance, type RawHit, type RankContext } from "@/lib/candidates";
import { namedSettlement } from "@/lib/cities";
import { expandAbbreviations } from "@/lib/hebrew-abbrev";
import { spellFix } from "@/lib/place-list";
import { buildVariants, type Variant } from "@/lib/query-variants";
import { configuredVision } from "@/lib/providers";
import { suggestPlaceQueries } from "@/lib/vision";
import { tokenize } from "@/lib/text-match";
import { describeError, noteUpstreamFailure, noteUpstreamSuccess, upstreamAvailable } from "@/lib/upstream";
import { googlePlacesAvailable, googlePlacesConfigured, lookupGooglePlaces, type GooglePlace } from "@/lib/google-places";
import type { GeoCandidate, LatLng } from "@/lib/types";

interface StoredGeo {
  status: "ok" | "ambiguous" | "missing";
  lat: number | null;
  lng: number | null;
  label: string;
  candidates: GeoCandidate[];
  /** A best guess the user should confirm in the review screen. */
  lowConfidence?: boolean;
  note?: string;
  /** How the winning candidate was found in the extended search (name, model proposal, both...). */
  matchReason?: string;
}

export interface GeocodeOutcome extends StoredGeo {
  source: "confirmed" | "cache" | "known" | "gazetteer" | "nominatim" | "photon" | "google" | "none";
}

const memoryCache = new Map<string, StoredGeo>();
const confirmedCache = new Map<string, StoredGeo>();

function getGeocodeCache(key: string): StoredGeo | null {
  return memoryCache.get(key) ?? null;
}

function setGeocodeCache(key: string, value: StoredGeo): void {
  memoryCache.set(key, value);
}

function getConfirmed(key: string): StoredGeo | null {
  return confirmedCache.get(key) ?? null;
}

function setConfirmed(key: string, value: StoredGeo): void {
  confirmedCache.set(key, value);
}

let nominatimChain: Promise<unknown> = Promise.resolve();

function nominatimSlot<T>(task: () => Promise<T>): Promise<T> {
  const run = nominatimChain.then(async () => {
    let called = false;
    try {
      // A provider that went down while this call waited in line is skipped without waiting.
      if (!upstreamAvailable("nominatim")) throw new Error("Nominatim skipped (cooling down)");
      called = true;
      return await task();
    } finally {
      if (called) await delay(1100);
    }
  });
  nominatimChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export interface GeocodeOptions {
  hint?: LatLng;
  refresh?: boolean;
  /** Run the extended search (variants, nearby context, model lookup) when the quick chain fails. */
  deep?: boolean;
  context?: RankContext;
  /** Addresses a model proposed for this place (search strings only). They are geocoded and cross-checked, never trusted alone. */
  llmQueries?: { query: string; confidence: number; grounded?: boolean }[];
  /** Epoch ms after which the extended search stops starting new requests. */
  deadline?: number;
  /** Epoch ms after which no new upstream request is started at all (quick pass included). */
  hardDeadline?: number;
}

function pastHardDeadline(options?: GeocodeOptions): boolean {
  return options?.hardDeadline != null && Date.now() >= options.hardDeadline;
}

/** Timeout for one upstream call, shortened when the overall deadline is close. */
function callTimeout(maxMs: number, deadline?: number): number {
  if (deadline == null) return maxMs;
  return Math.max(500, Math.min(maxMs, deadline - Date.now()));
}

export async function geocodeAddress(address: string, options?: GeocodeOptions): Promise<GeocodeOutcome> {
  const query = expandAbbreviations(address.trim()) || address.trim();
  if (!query) return empty("none");
  const key = normalizeAddress(query);

  const confirmed = getConfirmed(key);
  if (confirmed?.status === "ok" && confirmed.lat != null && confirmed.lng != null) {
    return { ...confirmed, source: "confirmed" };
  }
  if (!options?.refresh) {
    const cached = getGeocodeCache(key);
    if (cached) return { ...cached, source: "cache" };
  }

  const known = lookupKnown(query);
  if (known) {
    const outcome = outcomeFromKnown(known);
    setGeocodeCache(key, outcome);
    return outcome;
  }

  const site = lookupGazetteer(query);
  if (site) {
    const outcome = outcomeFromGazetteer(site.place, !site.exact);
    setGeocodeCache(key, outcome);
    return outcome;
  }

  const providers: { name: string; run: () => Promise<GeocodeOutcome> }[] = process.env.GOOGLE_MAPS_API_KEY?.trim()
    ? [{ name: "google", run: () => geocodeGoogle(query) }]
    : [
        ...(googlePlacesConfigured() ? [{ name: "google-places", run: () => geocodeGooglePlaces(query, false, options?.hardDeadline) }] : []),
        { name: "nominatim", run: () => geocodeNominatim(query, options?.hint, options?.hardDeadline) },
        { name: "photon", run: () => geocodePhoton(query, options?.hardDeadline) },
      ];
  let weak: GeocodeOutcome | null = null;
  let skippedForTime = false;
  for (const provider of providers) {
    if ((provider.name === "nominatim" || provider.name === "photon") && !upstreamAvailable(provider.name)) continue;
    if (provider.name === "google-places" && !googlePlacesAvailable()) continue;
    if (pastHardDeadline(options)) {
      skippedForTime = true;
      break;
    }
    try {
      const live = markRelevance(query, await provider.run());
      if (live.status === "ok" && (!live.lowConfidence || (provider.name !== "nominatim" && !options?.deep))) {
        setGeocodeCache(key, live);
        return live;
      }
      if (live.status !== "missing" && (!weak || (weak.status !== "ok" && live.status === "ok"))) weak = live;
    } catch (error) {
      console.error(`geocode ${provider.name} failed`, error instanceof Error ? error.message : error);
    }
  }
  if (options?.deep && needsDeepSearch(weak)) {
    const merged = await deepenGeocode(query, weak ?? empty("none"), options);
    if (merged.status !== "missing") setGeocodeCache(key, merged);
    return merged;
  }
  if (weak) {
    setGeocodeCache(key, weak);
    return weak;
  }
  // Not searched (out of time) or every provider failed: do not cache, so a later try can search again.
  if (skippedForTime) return { ...empty("none"), note: OUT_OF_TIME_NOTE };
  return empty("none");
}

export const OUT_OF_TIME_NOTE = "לא הספקנו לחפש את המקום עד הסוף. בדקו או בחרו מיקום.";

export function needsDeepSearch(outcome: { status: string; lowConfidence?: boolean; source?: string } | null): boolean {
  if (!outcome) return true;
  if (outcome.status !== "ok") return true;
  return Boolean(outcome.lowConfidence) && outcome.source !== "gazetteer" && outcome.source !== "confirmed";
}

/** Run the extended search and keep whichever result is better: a clear winner, or a list for the user to choose from. */
export async function deepenGeocode(query: string, quick: GeocodeOutcome, options: GeocodeOptions): Promise<GeocodeOutcome> {
  if (process.env.GOOGLE_MAPS_API_KEY?.trim()) return quick;
  if (googlePlacesConfigured() && googlePlacesAvailable() && !pastHardDeadline(options)) {
    try {
      const google = await geocodeGooglePlaces(query, true, options.hardDeadline ?? options.deadline);
      if (google.status === "ok" && !google.lowConfidence) return google;
      // Google found several far-apart matches: let the user choose instead of guessing with weaker sources.
      if (google.status === "ambiguous") {
        return quick.status === "ok" ? { ...google, candidates: mergeCandidates(google.candidates, quick.candidates) } : google;
      }
    } catch (error) {
      console.error("google places deep lookup failed", error instanceof Error ? error.message : error);
    }
  }
  try {
    const deep = await deepSearch(query, options);
    if (deep.status === "ok") return deep;
    // The quick guess is in a different settlement than the sheet names: the extended result is more honest.
    const named = namedSettlement(query);
    if (quick.status === "ok" && quick.lowConfidence && named && !labelHasSettlement(quick.label, named)) return deep;
    if (deep.status === "ambiguous" && quick.status !== "ok") return deep;
    if (deep.status === "ambiguous" && quick.status === "ok") return { ...quick, candidates: mergeCandidates(quick.candidates, deep.candidates) };
  } catch (error) {
    console.error("deep search failed", error instanceof Error ? error.message : error);
  }
  return quick;
}

function mergeCandidates(a: GeoCandidate[], b: GeoCandidate[]): GeoCandidate[] {
  const out = [...a];
  for (const item of b) if (out.every((other) => haversineKm(other, item) > 1)) out.push(item);
  return out.slice(0, 5);
}

/**
 * Extended search for a place the quick chain could not settle: spelling/phonetic/similar-name variants,
 * with and without city, a regional search around the other stops, and a model lookup. All hits are ranked
 * together and the app only picks one when it is clearly the best; otherwise the user chooses.
 */
async function deepSearch(query: string, options: GeocodeOptions): Promise<GeocodeOutcome> {
  const context = options.context;
  const limit = Math.min(options.deadline ?? Infinity, options.hardDeadline ?? Infinity);
  const timeLeft = () => (Number.isFinite(limit) ? limit - Date.now() : 30_000);
  const callDeadline = Number.isFinite(limit) ? limit : undefined;
  const hits: RawHit[] = [];
  const tried = new Set<string>();
  const bias = nearestCenter(context?.others) ?? options.hint;

  const search = async (variant: Variant, usePhoton: boolean, regional = false) => {
    if (tried.has(`${variant.query}|${usePhoton}|${regional}`) || timeLeft() < 4000) return;
    tried.add(`${variant.query}|${usePhoton}|${regional}`);
    try {
      if (usePhoton ? !upstreamAvailable("photon") : !upstreamAvailable("nominatim")) return;
      const found = usePhoton
        ? await photonHits(variant.query, bias, callDeadline)
        : await nominatimSlot(() => nominatimSearch(variant.query, bias, regional ? { bounded: true, delta: 0.45 } : undefined, callDeadline));
      for (const hit of found) hits.push({ ...hit, reason: variant.reason, via: variant.query });
    } catch (error) {
      console.error(`deep search request failed (${usePhoton ? "photon" : "nominatim"})`, error instanceof Error ? error.message : error);
    }
  };
  const decide = () => decideFromCandidates(rankCandidates(query, corroborate(query, hits), context));
  const settled = () => {
    const decision = decide();
    return decision.status === "ok" && !decision.lowConfidence ? decision : null;
  };

  const variants = buildVariants(query, { cities: context?.cities });
  for (const variant of variants.slice(0, 5)) {
    await search(variant, false);
    if (settled()) break;
  }
  if (!settled() && bias) await search({ query: variants[0]?.query ?? query, reason: "normalized" }, false, true);
  if (!settled()) {
    for (const variant of [{ query, reason: "normalized" as const }, ...variants.slice(0, 3)]) {
      await search(variant, true);
      if (settled()) break;
    }
  }
  // Addresses a company lookup proposed: geocode each, then let corroboration and region checks rank them.
  for (const proposal of options.llmQueries ?? []) {
    if (settled()) break;
    const variant: Variant = { query: proposal.query, reason: proposal.grounded ? "grounded" : "llm" };
    await search(variant, false);
    await search(variant, true);
  }
  if (!settled() && !options.llmQueries && configuredVision() === "gemini" && timeLeft() > 8000) {
    for (const suggestion of await suggestPlaceQueries(query, context?.cities ?? [])) {
      const variant: Variant = { query: suggestion, reason: "llm" };
      await search(variant, false);
      if (!settled()) await search(variant, true);
      if (settled()) break;
    }
  }
  for (const variant of variants.slice(5, 8)) {
    if (settled()) break;
    await search(variant, false);
  }

  let decision = decide();
  // A result that is just the settlement itself is a rough starting point, not the place; say so.
  const settlement = namedSettlement(query);
  if (settlement) {
    // The sheet names a settlement: options somewhere else are noise, not alternatives.
    if (decision.status === "ambiguous") {
      const local = decision.candidates.filter((item) => labelHasSettlement(item.label, settlement));
      decision = { ...decision, candidates: local, status: local.length ? "ambiguous" : "missing" };
    }
    decision = {
      ...decision,
      candidates: decision.candidates.map((item) =>
        item.label.split(",")[0].trim() === settlement
          ? { ...item, label: `${settlement} (מרכז העיר, מיקום משוער)`, area: settlement }
          : item,
      ),
    };
  }
  decision = { ...decision, candidates: dedupeByLabel(decision.candidates) };
  // Still nothing settled and the sheet names a city: offer the city centre as a rough starting point.
  const city = namedSettlement(query);
  if (decision.status !== "ok" && city && timeLeft() > 2500) {
    try {
      if (!upstreamAvailable("nominatim")) throw new Error("skip");
      const [center] = await nominatimSlot(() => nominatimSearch(city, undefined, undefined, callDeadline));
      if (center && inIsrael(center) && decision.candidates.every((item) => haversineKm(item, center) > 3 && !item.label.includes("מרכז העיר"))) {
        decision = {
          ...decision,
          status: "ambiguous",
          lat: null,
          lng: null,
          label: "",
          note: decision.candidates.length
            ? decision.note
            : `לא מצאנו את המקום המדויק. אפשר לבחור את מרכז ${city} ולדייק על המפה, או לסמן נקודה.`,
          candidates: [
            ...decision.candidates,
            { lat: center.lat, lng: center.lng, label: `${city} (מרכז העיר, מיקום משוער)`, confidence: 0.4, area: city },
          ].slice(0, 5),
        };
      }
    } catch {
      /* the city centre is only a convenience */
    }
  }
  return { ...decision, source: "nominatim" };
}

function dedupeByLabel(items: GeoCandidate[]): GeoCandidate[] {
  const seen = new Set<string>();
  return items.filter((item) => (seen.has(item.label) ? false : (seen.add(item.label), true)));
}

function nearestCenter(points?: LatLng[]): LatLng | undefined {
  if (!points?.length) return undefined;
  const lat = points.reduce((sum, point) => sum + point.lat, 0) / points.length;
  const lng = points.reduce((sum, point) => sum + point.lng, 0) / points.length;
  return { lat, lng };
}

/** For place names (no street number), a result whose name does not resemble the query is only a guess. */
function markRelevance(query: string, outcome: GeocodeOutcome): GeocodeOutcome {
  if (outcome.status !== "ok" || outcome.lowConfidence) return outcome;
  if (outcome.source === "google") return outcome;
  const named = namedSettlement(query);
  if (named && !labelHasSettlement(outcome.label, named)) {
    return { ...outcome, lowConfidence: true, note: `המקום שנמצא לא נמצא ב${named}. בדקו שזה המקום הנכון.` };
  }
  if (/\d/.test(query)) return outcome;
  if (relevance(query, outcome.label) >= 0.6) return outcome;
  return {
    ...outcome,
    lowConfidence: true,
    note: "השם שנמצא לא דומה מאוד למה שנכתב. בדקו שזה המקום הנכון.",
  };
}

function outcomeFromGazetteer(
  place: { label: string; lat: number; lng: number; approximate?: string; alternatives?: GeoCandidate[] },
  fuzzy: boolean,
): GeocodeOutcome {
  const main: GeoCandidate = { lat: place.lat, lng: place.lng, label: place.label };
  const lowConfidence = Boolean(place.approximate) || fuzzy;
  return {
    status: "ok",
    lat: place.lat,
    lng: place.lng,
    label: place.label,
    candidates: [main, ...(place.alternatives ?? [])],
    lowConfidence: lowConfidence || undefined,
    note: place.approximate ?? (fuzzy ? "הכתיב לא זהה בדיוק. בדקו שזה המקום הנכון." : undefined),
    source: "gazetteer",
  };
}

export async function geocodeMany(addresses: string[], hint?: LatLng, hardDeadline?: number): Promise<GeocodeOutcome[]> {
  if (process.env.GOOGLE_MAPS_API_KEY?.trim() || googlePlacesAvailable()) {
    const results = new Array<GeocodeOutcome>(addresses.length);
    const queue = addresses.map((address, index) => ({ address, index }));
    const workers = Array.from({ length: Math.min(4, Math.max(1, addresses.length)) }, async () => {
      while (queue.length) {
        const item = queue.shift();
        if (!item) return;
        results[item.index] = await geocodeAddress(item.address, { hint, hardDeadline });
      }
    });
    await Promise.all(workers);
    return results;
  }
  const results: GeocodeOutcome[] = [];
  for (const address of addresses) results.push(await geocodeAddress(address, { hint, hardDeadline }));
  return results;
}

export async function confirmAddress(
  address: string,
  chosen: { lat: number; lng: number; label?: string },
): Promise<void> {
  const key = normalizeAddress(address);
  if (!key || !Number.isFinite(chosen.lat) || !Number.isFinite(chosen.lng)) return;
  const stored: StoredGeo = {
    status: "ok",
    lat: chosen.lat,
    lng: chosen.lng,
    label: chosen.label || address,
    candidates: [{ lat: chosen.lat, lng: chosen.lng, label: chosen.label || address }],
  };
  setConfirmed(key, stored);
  setGeocodeCache(key, stored);
}

async function geocodeNominatim(address: string, hint?: LatLng, deadline?: number): Promise<GeocodeOutcome> {
  let last = empty("nominatim");
  for (const query of placeQueries(address)) {
    if (!upstreamAvailable("nominatim")) break;
    if (deadline != null && Date.now() >= deadline) break;
    const results = await nominatimSlot(() => nominatimSearch(query, hint, undefined, deadline));
    const classified = classifyResults(results, inIsrael, haversineKm);
    const outcome: GeocodeOutcome = { ...classified, source: "nominatim" };
    if (classified.status !== "missing") return outcome;
    last = outcome;
  }
  return last;
}

function placeQueries(address: string): string[] {
  const queries = [...addressQueries(address)];
  const fixed = spellFix(address);
  const stripped = tokenize(fixed)
    .filter((word) => !GENERIC_WORDS.has(word))
    .join(" ");
  for (const extra of [fixed, stripped]) {
    if (extra && !queries.includes(extra)) queries.push(extra);
  }
  return queries.slice(0, 3);
}

let photonChain: Promise<unknown> = Promise.resolve();

function photonSlot<T>(task: () => Promise<T>): Promise<T> {
  const run = photonChain.then(async () => {
    let called = false;
    try {
      if (!upstreamAvailable("photon")) throw new Error("Photon skipped (cooling down)");
      called = true;
      return await task();
    } finally {
      if (called) await delay(700);
    }
  });
  photonChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Keep only results that resemble the query, best first, one per neighbourhood. */
function rankHits(query: string, hits: RawHit[]): RawHit[] {
  const scored = hits
    .filter((hit) => inIsrael(hit))
    .map((hit) => ({ ...hit, importance: relevance(query, hit.label) }))
    .filter((hit) => hit.importance >= 0.5)
    .sort((a, b) => b.importance - a.importance);
  const kept: RawHit[] = [];
  for (const hit of scored) {
    if (kept.every((other) => haversineKm(other, hit) > 1)) kept.push(hit);
  }
  return kept;
}

async function photonHits(query: string, bias?: LatLng, deadline?: number): Promise<RawHit[]> {
  if (!upstreamAvailable("photon")) throw new Error("Photon skipped (cooling down)");
  const url = new URL("https://photon.komoot.io/api/");
  url.searchParams.set("q", query);
  url.searchParams.set("limit", "6");
  url.searchParams.set("bbox", `${ISRAEL_BBOX.minLng},${ISRAEL_BBOX.minLat},${ISRAEL_BBOX.maxLng},${ISRAEL_BBOX.maxLat}`);
  if (bias) {
    url.searchParams.set("lat", String(bias.lat));
    url.searchParams.set("lon", String(bias.lng));
  }
  let response: Response;
  try {
    response = await photonSlot(() =>
      fetch(url, {
        headers: { "User-Agent": "MaslulYomi/1.0 (Hebrew daily route planner)" },
        signal: AbortSignal.timeout(callTimeout(4_000, deadline)),
      }),
    );
  } catch (error) {
    if (!(error instanceof Error && error.message.includes("cooling down"))) noteUpstreamFailure("photon");
    throw new Error(`Photon fetch failed: ${describeError(error)}`);
  }
  if (!response.ok) {
    if (response.status === 429 || response.status >= 500) noteUpstreamFailure("photon", { immediate: response.status === 429 });
    throw new Error(`Photon ${response.status}`);
  }
  noteUpstreamSuccess("photon");
  const data = (await response.json()) as {
    features?: {
      geometry?: { coordinates?: [number, number] };
      properties?: { name?: string; street?: string; housenumber?: string; city?: string; district?: string };
    }[];
  };
  const hits: RawHit[] = [];
  for (const feature of data.features ?? []) {
    const coords = feature.geometry?.coordinates;
    const props = feature.properties ?? {};
    if (!coords) continue;
    const first = props.name || [props.street, props.housenumber].filter(Boolean).join(" ");
    const label = [first, props.city || props.district].filter(Boolean).join(", ");
    if (label) hits.push({ lat: coords[1], lng: coords[0], label });
  }
  return hits;
}

async function geocodePhoton(address: string, deadline?: number): Promise<GeocodeOutcome> {
  let last = empty("photon");
  for (const query of placeQueries(address).slice(-2)) {
    if (!upstreamAvailable("photon")) break;
    const classified = classifyResults(rankHits(query, await photonHits(query, undefined, deadline)), inIsrael, haversineKm);
    const outcome: GeocodeOutcome = { ...classified, source: "photon" };
    if (classified.status !== "missing") return flagGuess(outcome, address);
    last = outcome;
  }
  return last;
}

/** Fallback geocoders match by name only, so ask the user to confirm unless the name is a near-exact match. */
function flagGuess(outcome: GeocodeOutcome, query?: string): GeocodeOutcome {
  if (outcome.status !== "ok") return outcome;
  // The whole label equals what was typed (street + city): fine for routing, no need to bother the user.
  if (query && directMatch(query, outcome.label) >= 0.88) return outcome;
  return { ...outcome, lowConfidence: true, note: "נמצא בחיפוש לפי שם. בדקו שזה המקום הנכון." };
}

async function nominatimSearch(query: string, hint?: LatLng, options?: { bounded?: boolean; delta?: number }, deadline?: number) {
  if (!upstreamAvailable("nominatim")) throw new Error("Nominatim skipped (cooling down)");
  const url = new URL("https://nominatim.openstreetmap.org/search");
  url.searchParams.set("q", query);
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("addressdetails", "1");
  url.searchParams.set("countrycodes", "il");
  url.searchParams.set("limit", "5");
  url.searchParams.set("accept-language", "he");
  if (hint) {
    const delta = options?.delta ?? 0.35;
    url.searchParams.set(
      "viewbox",
      `${hint.lng - delta},${hint.lat + delta},${hint.lng + delta},${hint.lat - delta}`,
    );
    url.searchParams.set("bounded", options?.bounded ? "1" : "0");
  }
  const response = await fetch(url, {
    headers: {
      "User-Agent": "MaslulYomi/1.0 (Hebrew daily route planner)",
      "Accept-Language": "he",
    },
    signal: AbortSignal.timeout(callTimeout(6_000, deadline)),
  }).catch((error: unknown) => {
    if (!(error instanceof Error && error.message.includes("cooling down"))) noteUpstreamFailure("nominatim");
    throw new Error(`Nominatim fetch failed: ${describeError(error)}`);
  });
  if (!response.ok) {
    if (response.status === 429 || response.status >= 500) noteUpstreamFailure("nominatim", { immediate: response.status === 429 });
    throw new Error(`Nominatim ${response.status}`);
  }
  noteUpstreamSuccess("nominatim");
  const data = (await response.json()) as {
    lat: string;
    lon: string;
    display_name?: string;
    importance?: number;
  }[];
  return data.map((item) => ({
    lat: Number(item.lat),
    lng: Number(item.lon),
    label: item.display_name || query,
    importance: item.importance,
  }));
}

/** Turn Google Places results into an outcome. The label is Google's exact formatted address. */
async function geocodeGooglePlaces(query: string, deep: boolean, deadline?: number): Promise<GeocodeOutcome> {
  // Quick pass: one details call. If Google returned several candidates, mark the guess so the extended
  // search (up to 3 details) can compare them; deep search details are then limited by the daily cap.
  const found = await lookupGooglePlaces(query, { maxDetails: deep ? 3 : 1, pageSize: deep ? 5 : 3, deadline });
  if (!found.used || !found.places.length) return empty("google");
  const candidates: GeoCandidate[] = found.places.map((place: GooglePlace) => ({
    lat: place.lat,
    lng: place.lng,
    label: place.label,
    area: place.city,
  }));
  const [first] = candidates;
  if (candidates.length > 1) {
    const farApart = candidates.slice(1).some((other) => haversineKm(first, other) > 1);
    if (farApart) {
      return {
        status: "ambiguous",
        lat: null,
        lng: null,
        label: "",
        candidates,
        note: "נמצאו כמה מקומות מתאימים בגוגל. בחרו את הנכון.",
        source: "google",
      };
    }
  }
  const several = !deep && (found.idCount ?? 1) > 1;
  const named = namedSettlement(query);
  const mismatch = several || Boolean(named && !labelHasSettlement(first.label, named) && !(first.area && labelHasSettlement(first.area, named)));
  return {
    status: "ok",
    lat: first.lat,
    lng: first.lng,
    label: first.label,
    candidates,
    lowConfidence: mismatch || undefined,
    note: mismatch
      ? several && !(named && !labelHasSettlement(first.label, named))
        ? "גוגל מצא כמה מקומות אפשריים. בדקו שזה המקום הנכון."
        : `המקום שנמצא לא נמצא ב${named}. בדקו שזה המקום הנכון.`
      : undefined,
    source: "google",
  };
}

async function geocodeGoogle(address: string): Promise<GeocodeOutcome> {
  const key = process.env.GOOGLE_MAPS_API_KEY?.trim() ?? "";
  const url = new URL("https://maps.googleapis.com/maps/api/geocode/json");
  url.searchParams.set("address", address);
  url.searchParams.set("components", "country:IL");
  url.searchParams.set("language", "he");
  url.searchParams.set("region", "il");
  url.searchParams.set("key", key);
  const response = await fetch(url, { signal: AbortSignal.timeout(12_000) });
  if (!response.ok) throw new Error(`Google geocoding ${response.status}`);
  const data = (await response.json()) as {
    status: string;
    results?: {
      formatted_address: string;
      geometry: { location: { lat: number; lng: number }; location_type?: string };
    }[];
  };
  if (data.status === "ZERO_RESULTS" || !data.results?.length) return empty("google");
  if (data.status !== "OK") throw new Error(`Google geocoding ${data.status}`);
  const results = data.results.map((result) => ({
    lat: result.geometry.location.lat,
    lng: result.geometry.location.lng,
    label: result.formatted_address,
    importance:
      result.geometry.location_type === "ROOFTOP"
        ? 1
        : result.geometry.location_type === "RANGE_INTERPOLATED"
          ? 0.8
          : 0.4,
  }));
  return { ...classifyResults(results, inIsrael, haversineKm), source: "google" };
}

function outcomeFromKnown(known: { lat: number; lng: number; label: string }): GeocodeOutcome {
  const candidate: GeoCandidate = { lat: known.lat, lng: known.lng, label: known.label };
  return {
    status: "ok",
    lat: known.lat,
    lng: known.lng,
    label: known.label,
    candidates: [candidate],
    source: "known",
  };
}

function empty(source: GeocodeOutcome["source"]): GeocodeOutcome {
  return { status: "missing", lat: null, lng: null, label: "", candidates: [], source };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
