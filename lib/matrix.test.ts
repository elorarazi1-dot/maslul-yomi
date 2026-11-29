import { afterEach, describe, expect, it, vi } from "vitest";
import { routeGeometry } from "@/lib/matrix";

describe("road geometry", () => {
  const previous = process.env.ORS_API_KEY;
  afterEach(() => {
    vi.unstubAllGlobals();
    if (previous == null) delete process.env.ORS_API_KEY;
    else process.env.ORS_API_KEY = previous;
  });

  it("requests unlimited snapping and returns the road line as [lat, lng]", async () => {
    process.env.ORS_API_KEY = "test-key";
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.radiuses).toEqual([-1, -1, -1]);
      return Response.json({
        features: [{ geometry: { coordinates: [[34.9, 32.1], [34.8, 32.0], [34.7, 31.9], [34.6, 31.8]] } }],
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const result = await routeGeometry([
      { lat: 32.1, lng: 34.9 },
      { lat: 31.9, lng: 34.7 },
      { lat: 32.1, lng: 34.9 },
    ]);
    expect(result.source).toBe("openrouteservice");
    expect(result.polyline).toHaveLength(4);
    expect(result.polyline[0]).toEqual([32.1, 34.9]);
  });

  it("falls back to straight lines when ORS fails", async () => {
    process.env.ORS_API_KEY = "test-key";
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
    const result = await routeGeometry([
      { lat: 32.1, lng: 34.9 },
      { lat: 31.9, lng: 34.7 },
    ]);
    expect(result.source).toBe("straight");
    expect(result.polyline).toHaveLength(2);
  });
});
