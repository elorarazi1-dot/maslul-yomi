import type { GeoCandidate, PlaceFix, ReviewPayload, StopLocation } from "@/lib/types";

/** A stop needs the user when it has no position, several possible positions, or only a best guess. */
export function isProblemStop(stop: Pick<StopLocation, "geoStatus" | "lowConfidence" | "lat" | "lng">): boolean {
  return stop.geoStatus !== "ok" || Boolean(stop.lowConfidence) || stop.lat == null || stop.lng == null;
}

export function isProblemPlace(place: Pick<PlaceFix, "geoStatus" | "lat" | "lng">): boolean {
  return place.geoStatus !== "ok" || place.lat == null || place.lng == null;
}

export interface ProblemsView {
  /** Only the stops that need attention, with their position in the full list. */
  problems: { stop: StopLocation; index: number }[];
  resolvedCount: number;
  total: number;
  startProblem: boolean;
  endProblem: boolean;
  /** Nothing is left to fix: go straight to the route calculation. */
  ready: boolean;
  summary: string;
  problemSummary: string;
}

export function problemsView(review: Pick<ReviewPayload, "stops" | "start" | "end">): ProblemsView {
  const problems = review.stops
    .map((stop, index) => ({ stop, index }))
    .filter((item) => isProblemStop(item.stop));
  const total = review.stops.length;
  const resolvedCount = total - problems.length;
  const startProblem = isProblemPlace(review.start);
  const endProblem = isProblemPlace(review.end);
  const ready = problems.length === 0 && !startProblem && !endProblem && total > 0;
  const extra = (startProblem ? 1 : 0) + (endProblem ? 1 : 0);
  return {
    problems,
    resolvedCount,
    total,
    startProblem,
    endProblem,
    ready,
    summary: resolvedCount === 1 ? "עצירה אחת זוהתה בהצלחה" : `${resolvedCount} עצירות זוהו בהצלחה`,
    problemSummary:
      problems.length + extra === 0
        ? ""
        : problems.length === 1 && extra === 0
          ? "עצירה אחת דורשת בדיקה"
          : `${problems.length + extra} פריטים דורשים בדיקה`,
  };
}

export function confidenceLabel(confidence?: number): string {
  if (confidence == null) return "";
  if (confidence >= 0.8) return "התאמה גבוהה";
  if (confidence >= 0.55) return "התאמה בינונית";
  return "התאמה נמוכה";
}

export function candidateTitle(candidate: GeoCandidate): { name: string; area: string } {
  const parts = candidate.label.split(",").map((part) => part.trim()).filter(Boolean);
  return { name: parts[0] ?? candidate.label, area: candidate.area ?? parts.slice(1, 3).join(", ") };
}

export function mapHintLink(point: { lat: number; lng: number }): string {
  return `https://www.openstreetmap.org/?mlat=${point.lat.toFixed(5)}&mlon=${point.lng.toFixed(5)}#map=14/${point.lat.toFixed(5)}/${point.lng.toFixed(5)}`;
}
