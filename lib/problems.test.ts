import { describe, expect, it } from "vitest";
import { candidateTitle, confidenceLabel, problemsView } from "@/lib/problems";
import type { PlaceFix, StopLocation } from "@/lib/types";

const place = (over: Partial<PlaceFix> = {}): PlaceFix => ({ label: "כפר סבא", lat: 32.17, lng: 34.9, geoStatus: "ok", candidates: [], ...over });
const stop = (id: string, over: Partial<StopLocation> = {}): StopLocation => ({
  id,
  name: "",
  address: id,
  note: "",
  when: "",
  contact: "",
  phone: "",
  lat: 32,
  lng: 34.8,
  geoStatus: "ok",
  candidates: [],
  ...over,
});

describe("problems-only view", () => {
  it("lists only unresolved or low-confidence stops and counts the rest", () => {
    const view = problemsView({
      start: place(),
      end: place(),
      stops: [stop("a"), stop("b", { geoStatus: "ambiguous", lat: null, lng: null }), stop("c"), stop("d", { lowConfidence: true }), stop("e", { geoStatus: "missing", lat: null, lng: null })],
    });
    expect(view.problems.map((item) => item.stop.id)).toEqual(["b", "d", "e"]);
    expect(view.problems.map((item) => item.index)).toEqual([1, 3, 4]);
    expect(view.resolvedCount).toBe(2);
    expect(view.summary).toBe("2 עצירות זוהו בהצלחה");
    expect(view.ready).toBe(false);
  });

  it("is ready to continue when every stop and endpoint is resolved", () => {
    const view = problemsView({ start: place(), end: place(), stops: [stop("a"), stop("b")] });
    expect(view.problems).toHaveLength(0);
    expect(view.ready).toBe(true);
  });

  it("is not ready when the start is unresolved or there are no stops", () => {
    expect(problemsView({ start: place({ geoStatus: "missing", lat: null, lng: null }), end: place(), stops: [stop("a")] })).toMatchObject({ ready: false, startProblem: true });
    expect(problemsView({ start: place(), end: place(), stops: [] }).ready).toBe(false);
  });

  it("formats candidates for the picker", () => {
    expect(candidateTitle({ lat: 1, lng: 1, label: "מפעל תרה, נתיבות, ישראל", area: "נתיבות" })).toEqual({ name: "מפעל תרה", area: "נתיבות" });
    expect(confidenceLabel(0.9)).toBe("התאמה גבוהה");
    expect(confidenceLabel(0.3)).toBe("התאמה נמוכה");
  });
});
