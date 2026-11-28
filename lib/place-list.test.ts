import { afterEach, describe, expect, it, vi } from "vitest";
import { extractStops } from "@/lib/extract";
import { geocodeAddress } from "@/lib/geocode";
import { parsePlaceList, splitRunOn } from "@/lib/place-list";

const MULTILINE = "כור שורק\nבית נבאללה בסיס\nפארק נמלי ישראל\nבית חלקיה\nטרה נתיבות";
const ONE_LINE = "כור שורק בית נאבבללה בסיס פארק נמלי ישראל בית חלקיה טרה נטיבות";

describe("place name list parsing", () => {
  it("turns each line into a stop with only an address", () => {
    const stops = parsePlaceList(MULTILINE);
    expect(stops?.map((stop) => stop.address)).toEqual([
      "כור שורק",
      "בית נבאללה בסיס",
      "פארק נמלי ישראל",
      "בית חלקיה",
      "טרה נתיבות",
    ]);
    expect(stops?.every((stop) => !stop.name && !stop.phone && !stop.note)).toBe(true);
  });

  it("splits the run-on single line typed by the user, typos included", () => {
    expect(splitRunOn(ONE_LINE)).toEqual([
      "כור שורק",
      "בית נאבבללה בסיס",
      "פארק נמלי ישראל",
      "בית חלקיה",
      "טרה נטיבות",
    ]);
    expect(parsePlaceList(ONE_LINE)).toHaveLength(5);
  });

  it("splits commas and numbered items", () => {
    expect(parsePlaceList("כור שורק, בית חלקיה, נתיבות")?.map((s) => s.address)).toEqual(["כור שורק", "בית חלקיה", "נתיבות"]);
    expect(parsePlaceList("1. כור שורק\n2. בית חלקיה")?.map((s) => s.address)).toEqual(["כור שורק", "בית חלקיה"]);
  });

  it("keeps a street address with commas as one stop", () => {
    const stops = parsePlaceList("רחוב ויצמן 45, כפר סבא");
    expect(stops).toHaveLength(1);
    expect(stops?.[0].address).toBe("רחוב ויצמן 45, כפר סבא");
  });

  it("leaves full sheets (phones, times, notes) to the sheet parser", () => {
    expect(parsePlaceList("דוד כהן — רחוב ויצמן 45, כפר סבא — 052-1112233")).toBeNull();
  });

  it("extractStops uses the place list without any LLM key", async () => {
    const result = await extractStops({ text: ONE_LINE });
    expect(result.extractor).toBe("heuristic");
    expect(result.stops).toHaveLength(5);
  });
});

describe("place name geocoding chain", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("resolves known sites without network and flags uncertain ones", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const soreq = await geocodeAddress("כור שורק");
    expect(soreq).toMatchObject({ status: "ok", source: "gazetteer" });
    expect(soreq.lowConfidence).toBeUndefined();
    expect(soreq.lat).toBeCloseTo(31.897, 2);

    const base = await geocodeAddress("בית נאבבללה בסיס");
    expect(base).toMatchObject({ status: "ok", lowConfidence: true });
    expect(base.lat).toBeCloseTo(31.979, 2);

    const ports = await geocodeAddress("פארק נמלי ישראל");
    expect(ports).toMatchObject({ status: "ok", lowConfidence: true });
    expect(ports.lat).toBeCloseTo(31.841, 2);

    const tara = await geocodeAddress("טרה נטיבות");
    expect(tara).toMatchObject({ status: "ok", lowConfidence: true });
    expect(tara.lat).toBeCloseTo(31.413, 2);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("falls back from Nominatim to Photon and marks the guess", async () => {
    const fetchMock = vi.fn(async (input: URL | string) => {
      const url = String(input);
      if (url.includes("nominatim")) return Response.json([]);
      return Response.json({
        features: [
          { geometry: { coordinates: [34.8108, 31.7927] }, properties: { name: "מושב חולית", city: "מועצה אזורית אשכול" } },
          { geometry: { coordinates: [34.9, 31.5] }, properties: { name: "מפעל לדוגמה אלפא", city: "באר שבע" } },
        ],
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const result = await geocodeAddress("מפעל לדוגמה אלפא");
    expect(result).toMatchObject({ status: "ok", source: "photon", lowConfidence: true });
    expect(result.label).toContain("מפעל לדוגמה אלפא");
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("photon.komoot.io"))).toBe(true);
  }, 20_000);

  it("uses Nominatim directly when it finds the town", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json([{ lat: "31.7926752", lon: "34.8108048", display_name: "בית חלקיה, מועצה אזורית נחל שורק, ישראל", importance: 0.29 }]),
      ),
    );
    const result = await geocodeAddress("בית חלקיה");
    expect(result).toMatchObject({ status: "ok", source: "nominatim" });
    expect(result.lowConfidence).toBeUndefined();
  }, 20_000);
});
