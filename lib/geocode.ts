import { addressQueries, classifyResults, lookupKnown, normalizeAddress } from "@/lib/address";
import { GENERIC_WORDS, lookupGazetteer } from "@/lib/gazetteer";
import { haversineKm, inIsrael, ISRAEL_BBOX } from "@/lib/geo";
import { spellFix } from "@/lib/place-list";
import { phraseSkeleton, similarity, tokenize } from "@/lib/text-match";
import type { GeoCandidate, LatLng } from "@/lib/types";

interface StoredGeo {
  status: "ok" | "ambiguous" | "missing";
  lat: number | null;
  lng: number | null;
  label: string;
  candidates: { lat: number; lng: number; label: string }[];
  /** A best guess the user should confirm in the review screen. */
  lowConfidence?: boolean;
  note?: string;
}

export interface GeocodeOutcome extends StoredGeo {
  source: "confirmed" | "cache" | "known" | "gazetteer" | "nominatim" | "photon" | "ors" | "google" | "none";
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
    try {
      return await task();
    } finally {
      await delay(1100);
    }
  });
  nominatimChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export async function geocodeAddress(
  address: string,
  options?: { hint?: LatLng; refresh?: boolean },
): Promise<GeocodeOutcome> {
  const query = address.trim();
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
        { name: "nominatim", run: () => geocodeNominatim(query, options?.hint) },
        { name: "photon", run: () => geocodePhoton(query) },
        ...(process.env.ORS_API_KEY?.trim() ? [{ name: "ors", run: () => geocodeOrs(query) }] : []),
      ];
  let weak: GeocodeOutcome | null = null;
  for (const provider of providers) {
    try {
      const live = markRelevance(query, await provider.run());
      if (live.status === "ok" && (!live.lowConfidence || provider.name !== "nominatim")) {
        setGeocodeCache(key, live);
        return live;
      }
      if (live.status !== "missing" && (!weak || (weak.status !== "ok" && live.status === "ok"))) weak = live;
    } catch (error) {
      console.error(`geocode ${provider.name} failed`, error instanceof Error ? error.message : error);
    }
  }
  if (weak) {
    setGeocodeCache(key, weak);
    return weak;
  }

  return empty("none");
}

/** For place names (no street number), a result whose name does not resemble the query is only a guess. */
function markRelevance(query: string, outcome: GeocodeOutcome): GeocodeOutcome {
  if (outcome.status !== "ok" || outcome.lowConfidence || /\d/.test(query)) return outcome;
  if (outcome.source === "google") return outcome;
  if (relevance(query, outcome.label) >= 0.6) return outcome;
  return {
    ...outcome,
    lowConfidence: true,
    note: "השם שנמצא לא דומה מאוד למה שנכתב. בדקו שזה המקום הנכון.",
  };
}

function relevance(query: string, label: string): number {
  const words = tokenize(query).filter((word) => !GENERIC_WORDS.has(word));
  if (words.length === 0) return 0;
  const name = label.split(",")[0] ?? label;
  const direct = Math.max(similarity(words.join(" "), name), similarity(words.join(" "), label));
  const labelKey = phraseSkeleton(label);
  const present = words.filter((word) => {
    const part = phraseSkeleton([word]);
    return part.length >= 2 && labelKey.includes(part);
  }).length;
  return Math.max(direct, present / words.length);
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

export async function geocodeMany(addresses: string[], hint?: LatLng): Promise<GeocodeOutcome[]> {
  if (process.env.GOOGLE_MAPS_API_KEY?.trim()) {
    const results = new Array<GeocodeOutcome>(addresses.length);
    const queue = addresses.map((address, index) => ({ address, index }));
    const workers = Array.from({ length: Math.min(4, Math.max(1, addresses.length)) }, async () => {
      while (queue.length) {
        const item = queue.shift();
        if (!item) return;
        results[item.index] = await geocodeAddress(item.address, { hint });
      }
    });
    await Promise.all(workers);
    return results;
  }
  const results: GeocodeOutcome[] = [];
  for (const address of addresses) results.push(await geocodeAddress(address, { hint }));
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

async function geocodeNominatim(address: string, hint?: LatLng): Promise<GeocodeOutcome> {
  let last = empty("nominatim");
  for (const query of placeQueries(address)) {
    const results = await nominatimSlot(() => nominatimSearch(query, hint));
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
    try {
      return await task();
    } finally {
      await delay(700);
    }
  });
  photonChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

interface RawHit {
  lat: number;
  lng: number;
  label: string;
  importance?: number;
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

async function geocodePhoton(address: string): Promise<GeocodeOutcome> {
  let last = empty("photon");
  for (const query of placeQueries(address).slice(-2)) {
    const url = new URL("https://photon.komoot.io/api/");
    url.searchParams.set("q", query);
    url.searchParams.set("limit", "6");
    url.searchParams.set("bbox", `${ISRAEL_BBOX.minLng},${ISRAEL_BBOX.minLat},${ISRAEL_BBOX.maxLng},${ISRAEL_BBOX.maxLat}`);
    const response = await photonSlot(() =>
      fetch(url, {
        headers: { "User-Agent": "MaslulYomi/1.0 (Hebrew daily route planner)" },
        signal: AbortSignal.timeout(8_000),
      }),
    );
    if (!response.ok) throw new Error(`Photon ${response.status}`);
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
    const classified = classifyResults(rankHits(query, hits), inIsrael, haversineKm);
    const outcome: GeocodeOutcome = { ...classified, source: "photon" };
    if (classified.status !== "missing") return flagGuess(outcome);
    last = outcome;
  }
  return last;
}

async function geocodeOrs(address: string): Promise<GeocodeOutcome> {
  const key = process.env.ORS_API_KEY?.trim() ?? "";
  const query = spellFix(address);
  const url = new URL("https://api.openrouteservice.org/geocode/search");
  url.searchParams.set("api_key", key);
  url.searchParams.set("text", query);
  url.searchParams.set("boundary.country", "IL");
  url.searchParams.set("size", "6");
  const response = await fetch(url, { signal: AbortSignal.timeout(8_000) });
  if (!response.ok) throw new Error(`ORS geocode ${response.status}`);
  const data = (await response.json()) as {
    features?: { geometry?: { coordinates?: [number, number] }; properties?: { label?: string; name?: string } }[];
  };
  const hits: RawHit[] = [];
  for (const feature of data.features ?? []) {
    const coords = feature.geometry?.coordinates;
    const label = feature.properties?.label || feature.properties?.name;
    if (coords && label) hits.push({ lat: coords[1], lng: coords[0], label });
  }
  const classified = classifyResults(rankHits(query, hits), inIsrael, haversineKm);
  return flagGuess({ ...classified, source: "ors" });
}

/** Fallback geocoders match by name only, so ask the user to confirm unless the name is a near-exact match. */
function flagGuess(outcome: GeocodeOutcome): GeocodeOutcome {
  if (outcome.status !== "ok") return outcome;
  return { ...outcome, lowConfidence: true, note: "נמצא בחיפוש לפי שם. בדקו שזה המקום הנכון." };
}

async function nominatimSearch(query: string, hint?: LatLng) {
  const url = new URL("https://nominatim.openstreetmap.org/search");
  url.searchParams.set("q", query);
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("addressdetails", "1");
  url.searchParams.set("countrycodes", "il");
  url.searchParams.set("limit", "5");
  url.searchParams.set("accept-language", "he");
  if (hint) {
    const delta = 0.35;
    url.searchParams.set(
      "viewbox",
      `${hint.lng - delta},${hint.lat + delta},${hint.lng + delta},${hint.lat - delta}`,
    );
    url.searchParams.set("bounded", "0");
  }
  const response = await fetch(url, {
    headers: {
      "User-Agent": "MaslulYomi/1.0 (Hebrew daily route planner)",
      "Accept-Language": "he",
    },
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw new Error(`Nominatim ${response.status}`);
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
