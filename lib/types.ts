export type WhenHint = "early" | "late" | "";

export interface TimeWindow {
  from?: string;
  to?: string;
}

export interface LatLng {
  lat: number;
  lng: number;
}

export type StopKind = "company_or_site" | "street_address" | "mixed";

/** What the app understood a sheet line to be. Phones, contacts and notes live in the StopDraft, never here. */
export interface StopUnderstanding {
  kind: StopKind;
  /** Company, site or base name (empty for a plain street address). */
  name: string;
  street: string;
  houseNumber: string;
  city: string;
  /** The city was not written on the line; it was taken from the rest of the sheet. */
  cityInferred: boolean;
  /** Region hint, e.g. "השרון", "אזור תעשייה ברקן". */
  region: string;
  confidence: number;
  /** The line as it appears on the sheet. */
  raw: string;
}

export interface StopDraft {
  id: string;
  name: string;
  address: string;
  note: string;
  when: WhenHint;
  window?: TimeWindow;
  contact: string;
  phone: string;
  understanding?: StopUnderstanding;
}

export type GeoStatus = "ok" | "ambiguous" | "missing";

export interface GeoCandidate extends LatLng {
  label: string;
  /** 0..1 match score, when the candidate came from the extended search. */
  confidence?: number;
  /** City or area taken from the label, shown next to the name. */
  area?: string;
}

export interface StopLocation extends StopDraft {
  lat: number | null;
  lng: number | null;
  geoStatus: GeoStatus;
  geoLabel?: string;
  /** True when the match is a best guess the user should confirm. */
  lowConfidence?: boolean;
  geoNote?: string;
  /** One Hebrew line explaining what the app understood and how it found the place. */
  understood?: string;
  candidates: GeoCandidate[];
}

export interface PlaceFix {
  label: string;
  lat: number | null;
  lng: number | null;
  geoStatus: GeoStatus;
  resolvedLabel?: string;
  candidates: GeoCandidate[];
}

export interface ReviewPayload {
  stops: StopLocation[];
  start: PlaceFix;
  end: PlaceFix;
  warnings: string[];
  extractor: "heuristic" | "llm";
}

export interface LegView {
  minutes: number;
  km: number;
  eta: string;
  /** Minutes spent waiting because the driver arrived before the note window opened. */
  waitMinutes: number;
}

export interface Evaluation {
  legs: LegView[];
  totalMinutes: number;
  totalKm: number;
  finishEta: string;
  finishMinutes: number;
  arrivals: number[];
  warnings: string[];
}

export interface Endpoint extends LatLng {
  label: string;
  resolvedLabel?: string;
}

export type DistanceSource = "openrouteservice" | "estimate";
export type GeometrySource = "openrouteservice" | "straight";
export type SolverName = "exact" | "heuristic";

export interface RouteStop extends StopDraft {
  lat: number;
  lng: number;
}

export interface RouteRecord {
  id: string;
  createdAt: string;
  updatedAt: string;
  departureTime: string;
  dwellMinutes: number;
  start: Endpoint;
  end: Endpoint;
  stops: RouteStop[];
  order: number[];
  legs: LegView[];
  totalMinutes: number;
  totalKm: number;
  finishEta: string;
  warnings: string[];
  explanation: string;
  distanceSource: DistanceSource;
  geometrySource: GeometrySource;
  solver: SolverName;
  manual: boolean;
  polyline: [number, number][];
  durationsMin: number[][];
  distancesKm: number[][];
}

export interface RouteSummary {
  id: string;
  createdAt: string;
  updatedAt: string;
  departureTime: string;
  startLabel: string;
  endLabel: string;
  stopCount: number;
  totalKm: number;
  totalMinutes: number;
  finishEta: string;
}
