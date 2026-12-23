import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { geocodeAddress } from "@/lib/geocode";
import {
  PLACE_DETAILS_FIELD_MASK,
  TEXT_SEARCH_FIELD_MASK,
  googlePlacesUsage,
  jerusalemDateKey,
  lookupGooglePlaces,
  resetGooglePlacesForTests,
} from "@/lib/google-places";
import { resetUpstreams } from "@/lib/upstream";
import { GET as statusGET } from "@/app/api/status/route";

interface Call {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

const DETAILS_ESSENTIALS = new Set(["id", "formattedAddress", "location", "addressComponents", "shortFormattedAddress", "postalAddress", "plusCode", "addressDescriptor", "adrFormatAddress", "types"]);

function headerMap(init?: RequestInit): Record<string, string> {
  const out: Record<string, string> = {};
  const h = init?.headers;
  if (h instanceof Headers) h.forEach((v, k) => (out[k.toLowerCase()] = v));
  else if (Array.isArray(h)) for (const [k, v] of h) out[k.toLowerCase()] = v;
  else if (h) for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = String(v);
  return out;
}

function stubGoogle(options: { ids?: string[]; details?: Record<string, unknown>; failGoogle?: boolean; nominatim?: unknown[] } = {}) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      calls.push({ url, method: init?.method ?? "GET", headers: headerMap(init), body: typeof init?.body === "string" ? init.body : undefined });
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      if (url.hostname === "places.googleapis.com") {
        if (options.failGoogle) return json({ error: { code: 503 } }, 503);
        if (url.pathname === "/v1/places:searchText") return json({ places: (options.ids ?? ["PID1"]).map((id) => ({ id })) });
        const id = decodeURIComponent(url.pathname.replace("/v1/places/", ""));
        return json(
          options.details?.[id] ?? {
            id,
            formattedAddress: "המסגר 1, תל אביב-יפו, ישראל",
            location: { latitude: 32.07, longitude: 34.79 },
            addressComponents: [
              { longText: "1", types: ["street_number"] },
              { longText: "המסגר", types: ["route"] },
              { longText: "תל אביב-יפו", types: ["locality"] },
            ],
          },
        );
      }
      if (url.hostname.includes("photon")) return json({ features: [] });
      if (url.hostname.includes("nominatim")) return json(options.nominatim ?? [{ lat: "32.08", lon: "34.78", display_name: "חברה לדוגמה, תל אביב", importance: 0.5 }]);
      return json({});
    }),
  );
  return calls;
}

async function run<T>(promise: Promise<T>): Promise<T> {
  const done = promise.then((value) => value);
  await vi.runAllTimersAsync();
  return done;
}

const googleCalls = (calls: Call[]) => calls.filter((c) => c.url.hostname === "places.googleapis.com");

describe("Google Places (New) geocoding", () => {
  beforeEach(() => {
    delete process.env.GOOGLE_MAPS_API_KEY;
    delete process.env.GOOGLE_PLACES_API_KEY;
    delete process.env.GOOGLE_PLACES_DAILY_CAP;
    delete process.env.GEMINI_API_KEY;
    resetGooglePlacesForTests();
    resetUpstreams();
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
    delete process.env.GOOGLE_PLACES_API_KEY;
    delete process.env.GOOGLE_PLACES_DAILY_CAP;
    resetGooglePlacesForTests();
    resetUpstreams();
  });

  it("uses IDs-only Text Search and Essentials-only Place Details field masks", async () => {
    process.env.GOOGLE_PLACES_API_KEY = "test-key-not-real";
    const calls = stubGoogle();
    const outcome = await run(geocodeAddress("חברה לדוגמה תל אביב", { refresh: true }));
    expect(outcome.status).toBe("ok");
    expect(outcome.source).toBe("google");
    expect(outcome.lat).toBeCloseTo(32.07, 2);
    expect(outcome.label).toBe("המסגר 1, תל אביב-יפו, ישראל");

    const g = googleCalls(calls);
    expect(g).toHaveLength(2);
    const [search, details] = g;
    expect(search.method).toBe("POST");
    expect(search.url.pathname).toBe("/v1/places:searchText");
    expect(search.headers["x-goog-fieldmask"]).toBe("places.id");
    expect(TEXT_SEARCH_FIELD_MASK).toBe("places.id");
    const body = JSON.parse(search.body ?? "{}");
    expect(body).toMatchObject({ regionCode: "IL", languageCode: "he" });
    expect(body.pageSize).toBeGreaterThanOrEqual(3);
    expect(body.pageSize).toBeLessThanOrEqual(5);

    expect(details.method).toBe("GET");
    expect(details.url.pathname).toBe("/v1/places/PID1");
    expect(details.url.searchParams.get("languageCode")).toBe("he");
    expect(details.url.searchParams.get("regionCode")).toBe("IL");
    const mask = details.headers["x-goog-fieldmask"].split(",");
    expect(mask.length).toBeGreaterThan(0);
    for (const field of mask) expect(DETAILS_ESSENTIALS.has(field)).toBe(true);
    for (const pro of ["displayName", "types", "photos", "nationalPhoneNumber", "rating", "*"]) expect(mask).not.toContain(pro);
    expect(PLACE_DETAILS_FIELD_MASK).toBe("id,formattedAddress,location,addressComponents");
    expect(calls.some((c) => c.url.hostname.includes("nominatim") || c.url.hostname.includes("photon"))).toBe(false);
  });

  it("fetches details for up to 3 candidates in the deep search and asks when they are far apart", async () => {
    process.env.GOOGLE_PLACES_API_KEY = "test-key-not-real";
    const calls = stubGoogle({
      ids: ["A", "B", "C", "D"],
      details: {
        A: { id: "A", formattedAddress: "סניף א, חיפה", location: { latitude: 32.8, longitude: 34.99 } },
        B: { id: "B", formattedAddress: "סניף ב, באר שבע", location: { latitude: 31.25, longitude: 34.79 } },
        C: { id: "C", formattedAddress: "סניף ג, ירושלים", location: { latitude: 31.78, longitude: 35.21 } },
      },
    });
    const quick = await run(geocodeAddress("סניף לדוגמה", { refresh: true }));
    expect(googleCalls(calls).filter((c) => c.url.pathname.startsWith("/v1/places/"))).toHaveLength(1);
    expect(quick.status).toBe("ok");

    calls.length = 0;
    const { deepenGeocode } = await import("@/lib/geocode");
    const deep = await run(deepenGeocode("סניף לדוגמה", { ...quick, status: "missing", lat: null, lng: null }, { deadline: Date.now() + 30_000 }));
    const detailCalls = googleCalls(calls).filter((c) => c.url.pathname.startsWith("/v1/places/"));
    expect(detailCalls).toHaveLength(3);
    expect(googleCalls(calls)[0].body && JSON.parse(googleCalls(calls)[0].body!).pageSize).toBe(5);
    expect(deep.status).toBe("ambiguous");
    expect(deep.candidates).toHaveLength(3);
  });

  it("enforces the daily cap on Place Details calls and resets the next day", async () => {
    process.env.GOOGLE_PLACES_API_KEY = "test-key-not-real";
    process.env.GOOGLE_PLACES_DAILY_CAP = "2";
    vi.setSystemTime(new Date("2026-12-23T10:00:00Z"));
    const calls = stubGoogle();
    await lookupGooglePlaces("מקום אחד");
    await lookupGooglePlaces("מקום שני");
    expect(googlePlacesUsage()).toMatchObject({ cap: 2, used: 2, remaining: 0 });
    const before = googleCalls(calls).length;
    const third = await lookupGooglePlaces("מקום שלישי");
    expect(third.used).toBe(false);
    expect(googleCalls(calls).length).toBe(before);

    // Once capped, the app falls back to Nominatim.
    const outcome = await run(geocodeAddress("חברה לדוגמה תל אביב", { refresh: true }));
    expect(outcome.source).not.toBe("google");
    expect(outcome.lat).toBeCloseTo(32.08, 2);
    expect(console.warn).toHaveBeenCalled();

    vi.setSystemTime(new Date("2026-12-24T10:00:00Z"));
    expect(googlePlacesUsage().remaining).toBe(2);
    const next = await lookupGooglePlaces("מקום רביעי");
    expect(next.used).toBe(true);
    expect(next.places).toHaveLength(1);
  });

  it("defaults the daily cap to 100 and uses the Jerusalem date", () => {
    expect(googlePlacesUsage().cap).toBe(100);
    expect(jerusalemDateKey(new Date("2026-12-23T22:30:00Z"))).toBe("2026-12-24");
  });

  it("does not call Google and works normally when the key is not set", async () => {
    const calls = stubGoogle();
    const outcome = await run(geocodeAddress("חברה לדוגמה תל אביב", { refresh: true }));
    expect(googleCalls(calls)).toHaveLength(0);
    expect(outcome.lat).toBeCloseTo(32.08, 2);
    const status = await (await statusGET()).json();
    expect(status.googlePlacesConfigured).toBe(false);
    expect(status.googlePlacesDailyCap).toBe(100);
  });

  it("falls back to Nominatim when Google fails", async () => {
    process.env.GOOGLE_PLACES_API_KEY = "test-key-not-real";
    const calls = stubGoogle({ failGoogle: true });
    const outcome = await run(geocodeAddress("חברה לדוגמה תל אביב", { refresh: true }));
    expect(googleCalls(calls).length).toBeGreaterThan(0);
    expect(outcome.lat).toBeCloseTo(32.08, 2);
    expect(outcome.source).not.toBe("google");
  });

  it("falls back to Nominatim when Google finds nothing", async () => {
    process.env.GOOGLE_PLACES_API_KEY = "test-key-not-real";
    const calls = stubGoogle({ ids: [] });
    const outcome = await run(geocodeAddress("חברה לדוגמה תל אביב", { refresh: true }));
    expect(googleCalls(calls)).toHaveLength(1);
    expect(outcome.lat).toBeCloseTo(32.08, 2);
  });

  it("reports status without exposing the key", async () => {
    process.env.GOOGLE_PLACES_API_KEY = "test-key-not-real";
    const status = await (await statusGET()).json();
    expect(status.googlePlacesConfigured).toBe(true);
    expect(status.googlePlacesRemainingToday).toBe(100);
    expect(JSON.stringify(status)).not.toContain("test-key-not-real");
  });
});
