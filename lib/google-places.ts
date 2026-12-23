import { inIsrael } from "@/lib/geo";
import { describeError, noteUpstreamFailure, noteUpstreamSuccess, upstreamAvailable } from "@/lib/upstream";
import type { GeoCandidate } from "@/lib/types";

/**
 * Google Places API (New) lookup for Israeli businesses and addresses, kept inside the free tier:
 *
 * - Step A: Text Search (New) with the field mask "places.id" only. That is the
 *   "Text Search Essentials (IDs Only)" SKU, which is free with unlimited usage.
 * - Step B: Place Details (New) for the top place ID(s) with an Essentials-only mask
 *   (id, formattedAddress, location, addressComponents). That is "Place Details Essentials",
 *   10,000 free calls per month. No Pro/Enterprise field (displayName, types, photos, phone...) is requested.
 *
 * A server-side daily cap on Place Details calls protects against runaway usage, and every
 * failure falls back to the existing Nominatim/Photon chain. The API key is never logged.
 */

export const TEXT_SEARCH_FIELD_MASK = "places.id";
export const PLACE_DETAILS_FIELD_MASK = "id,formattedAddress,location,addressComponents";

const TEXT_SEARCH_URL = "https://places.googleapis.com/v1/places:searchText";
const DETAILS_URL = "https://places.googleapis.com/v1/places/";
const DEFAULT_DAILY_CAP = 100;
const CALL_TIMEOUT_MS = 4_000;

export interface GooglePlace extends GeoCandidate {
  placeId: string;
  city?: string;
  street?: string;
}

export interface GooglePlacesResult {
  /** false when Google could not be used at all (no key, cap reached, breaker open, error, out of time). */
  used: boolean;
  places: GooglePlace[];
  /** How many place IDs the text search returned. */
  idCount?: number;
}

export function googlePlacesKey(): string {
  return process.env.GOOGLE_PLACES_API_KEY?.trim() ?? "";
}

export function googlePlacesConfigured(): boolean {
  return Boolean(googlePlacesKey());
}

export function googlePlacesDailyCap(): number {
  const raw = process.env.GOOGLE_PLACES_DAILY_CAP?.trim();
  if (!raw) return DEFAULT_DAILY_CAP;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : DEFAULT_DAILY_CAP;
}

/** Date key in Asia/Jerusalem (YYYY-MM-DD). */
export function jerusalemDateKey(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

let counterDay = "";
let detailsUsedToday = 0;
let capWarnedDay = "";

function rollDay(now = new Date()): void {
  const today = jerusalemDateKey(now);
  if (today !== counterDay) {
    counterDay = today;
    detailsUsedToday = 0;
  }
}

export function googlePlacesUsage(): { cap: number; used: number; remaining: number; day: string } {
  rollDay();
  const cap = googlePlacesDailyCap();
  return { cap, used: detailsUsedToday, remaining: Math.max(0, cap - detailsUsedToday), day: counterDay };
}

/** Reserve one Place Details call against today's cap. Returns false when the cap is reached. */
function reserveDetailsCall(): boolean {
  rollDay();
  const cap = googlePlacesDailyCap();
  if (detailsUsedToday >= cap) {
    warnCapReached();
    return false;
  }
  detailsUsedToday += 1;
  return true;
}

export function resetGooglePlacesForTests(): void {
  counterDay = "";
  detailsUsedToday = 0;
  capWarnedDay = "";
}

function warnCapReached(): void {
  if (capWarnedDay === counterDay) return;
  capWarnedDay = counterDay;
  console.warn(`Google Places daily cap reached (${googlePlacesDailyCap()} Place Details calls on ${counterDay}); skipping Google Places until tomorrow and using Nominatim/Photon.`);
}

export function googlePlacesAvailable(): boolean {
  if (!googlePlacesConfigured()) return false;
  if (!upstreamAvailable("google-places")) return false;
  if (googlePlacesUsage().remaining <= 0) {
    warnCapReached();
    return false;
  }
  return true;
}

function timeout(deadline?: number): number {
  if (deadline == null) return CALL_TIMEOUT_MS;
  return Math.max(500, Math.min(CALL_TIMEOUT_MS, deadline - Date.now()));
}

function noteHttpFailure(status: number): void {
  if (status === 429 || status >= 500) noteUpstreamFailure("google-places", { immediate: status === 429 });
}

async function searchIds(query: string, pageSize: number, deadline?: number): Promise<string[]> {
  const key = googlePlacesKey();
  const response = await fetch(TEXT_SEARCH_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": key,
      "X-Goog-FieldMask": TEXT_SEARCH_FIELD_MASK,
    },
    body: JSON.stringify({ textQuery: query, regionCode: "IL", languageCode: "he", pageSize }),
    signal: AbortSignal.timeout(timeout(deadline)),
  });
  if (!response.ok) {
    noteHttpFailure(response.status);
    throw new Error(`Google Places text search ${response.status}`);
  }
  const data = (await response.json()) as { places?: { id?: string }[] };
  return (data.places ?? []).map((place) => place.id ?? "").filter(Boolean);
}

interface DetailsResponse {
  id?: string;
  formattedAddress?: string;
  location?: { latitude?: number; longitude?: number };
  addressComponents?: { longText?: string; shortText?: string; types?: string[] }[];
}

async function placeDetails(placeId: string, deadline?: number): Promise<GooglePlace | null> {
  const key = googlePlacesKey();
  const url = new URL(DETAILS_URL + encodeURIComponent(placeId));
  url.searchParams.set("languageCode", "he");
  url.searchParams.set("regionCode", "IL");
  const response = await fetch(url, {
    headers: { "X-Goog-Api-Key": key, "X-Goog-FieldMask": PLACE_DETAILS_FIELD_MASK },
    signal: AbortSignal.timeout(timeout(deadline)),
  });
  if (!response.ok) {
    noteHttpFailure(response.status);
    throw new Error(`Google Places details ${response.status}`);
  }
  const data = (await response.json()) as DetailsResponse;
  const lat = data.location?.latitude;
  const lng = data.location?.longitude;
  if (lat == null || lng == null || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const components = data.addressComponents ?? [];
  const pick = (...types: string[]) => components.find((c) => types.some((t) => c.types?.includes(t)))?.longText;
  const city = pick("locality", "postal_town", "administrative_area_level_2");
  const route = pick("route");
  const number = pick("street_number");
  const street = [route, number].filter(Boolean).join(" ") || undefined;
  const formatted = data.formattedAddress?.trim() ?? "";
  // The user's own stop name stays the display label elsewhere; here the label is Google's exact address.
  const label = formatted || [street, city].filter(Boolean).join(", ");
  return { placeId, lat, lng, label, city, street, area: city };
}

export interface GoogleLookupOptions {
  /** Fetch details for up to this many candidates (1 for the quick pass, up to 3 for ambiguous/deep search). */
  maxDetails?: number;
  pageSize?: number;
  deadline?: number;
}

/**
 * Look a place up with Google Places (New). Never throws: on any problem it returns used=false
 * so the caller falls back to Nominatim/Photon.
 */
export async function lookupGooglePlaces(query: string, options: GoogleLookupOptions = {}): Promise<GooglePlacesResult> {
  const text = query.trim();
  if (!text || !googlePlacesAvailable()) return { used: false, places: [] };
  if (options.deadline != null && options.deadline - Date.now() < 800) return { used: false, places: [] };
  const maxDetails = Math.max(1, Math.min(3, options.maxDetails ?? 1));
  const pageSize = Math.max(1, Math.min(5, options.pageSize ?? (maxDetails > 1 ? 5 : 3)));
  try {
    const ids = await searchIds(text, pageSize, options.deadline);
    noteUpstreamSuccess("google-places");
    if (!ids.length) return { used: true, places: [] };
    const places: GooglePlace[] = [];
    for (const id of ids.slice(0, maxDetails)) {
      if (options.deadline != null && options.deadline - Date.now() < 500) break;
      if (!reserveDetailsCall()) break;
      const place = await placeDetails(id, options.deadline);
      if (place && inIsrael(place)) places.push(place);
    }
    noteUpstreamSuccess("google-places");
    // No details call could be made (cap reached before the first one): let the fallback try.
    if (!places.length && detailsUsedToday >= googlePlacesDailyCap()) return { used: false, places: [] };
    return { used: true, places, idCount: ids.length };
  } catch (error) {
    noteUpstreamFailure("google-places");
    console.error("Google Places lookup failed", describeError(error).replace(googlePlacesKey() || "\u0000", "[redacted]"));
    return { used: false, places: [] };
  }
}
