import { cityOf } from "@/lib/cities";
import { deepenGeocode, geocodeAddress, geocodeMany, needsDeepSearch, OUT_OF_TIME_NOTE, type GeocodeOutcome } from "@/lib/geocode";
import { dominantCity, understandLocally, type SheetMeta } from "@/lib/understand";
import { geminiConfigured, lookupCompanyAddresses } from "@/lib/vision";
import { googlePlacesAvailable } from "@/lib/google-places";
import type { LatLng, StopDraft, StopUnderstanding } from "@/lib/types";

/** At most this many model lookups per sheet: they are only for company names the map could not place. */
const MAX_LOOKUPS = 4;

export interface StopPlan {
  understanding: StopUnderstanding;
  /** The string searched first. */
  primary: string;
  /** Other readings of the same line, tried before the extended search (e.g. the name when the street failed). */
  alternates: string[];
  cityFilled: boolean;
}

export interface StopResolution {
  outcome: GeocodeOutcome;
  understood: string;
}

/**
 * Decide what to search for, from what the line is: a street address is searched as street + number + city,
 * a company or site by its name (plus the city when written), a mixed line by its address first and its name second.
 */
export function planStop(draft: StopDraft, fillCity: string): StopPlan {
  const u: StopUnderstanding = draft.understanding ?? understandLocally(draft);
  let city = u.city;
  let cityFilled = false;
  if (!city && fillCity && (u.kind === "street_address" || u.kind === "mixed") && (u.street || u.houseNumber)) {
    city = fillCity;
    cityFilled = true;
  }
  const street = [u.street, u.houseNumber].filter(Boolean).join(" ");
  const named = [u.name, city].filter(Boolean).join(", ");
  const structured = [street, city].filter(Boolean).join(", ");
  if (!draft.understanding) return { understanding: u, primary: draft.address || draft.name, alternates: [], cityFilled: false };
  if (u.kind === "street_address") {
    return { understanding: { ...u, city }, primary: structured || draft.address, alternates: u.name ? [named] : [], cityFilled };
  }
  if (u.kind === "mixed") {
    const primary = structured || named || draft.address;
    return { understanding: { ...u, city }, primary, alternates: [named].filter((item) => item && item !== primary), cityFilled };
  }
  return { understanding: { ...u, city }, primary: named || draft.address, alternates: [], cityFilled: false };
}

function shortLabel(label: string): string {
  return label.split(",").slice(0, 2).map((part) => part.trim()).filter(Boolean).join(", ");
}

/** One Hebrew line saying what was understood and how the place was found, so the user can trust (or fix) it. */
export function explainResolution(
  plan: StopPlan,
  outcome: GeocodeOutcome,
  how: { lookup?: "grounded" | "model"; via?: "name" },
): string {
  const u = plan.understanding;
  const street = [u.street, u.houseNumber].filter(Boolean).join(" ");
  const where = [street, u.city].filter(Boolean).join(", ");
  const found = outcome.status === "ok" && outcome.label ? shortLabel(outcome.label) : "";
  let head: string;
  if (u.kind === "street_address") {
    head = `זוהה ככתובת: ${where || plan.primary}${plan.cityFilled ? " (העיר הושלמה לפי שאר הדף)" : ""}`;
  } else if (u.kind === "mixed") {
    head = `זוהה כשם וכתובת: ${u.name || "—"} · ${where || "ללא רחוב"}${plan.cityFilled ? " (העיר הושלמה לפי שאר הדף)" : ""}`;
  } else {
    head = `זוהה כשם חברה/אתר: ${u.name || plan.primary}${u.city ? ` (${u.city})` : u.region ? ` (${u.region})` : ""}`;
  }
  if (!found) {
    return outcome.status === "ambiguous" ? `${head} — כמה התאמות אפשריות, צריך לבחור` : `${head} — לא נמצא מיקום ודאי`;
  }
  const tail: string[] = [];
  if (how.via === "name") tail.push("נמצא לפי שם, כי הכתובת לא נמצאה");
  // Only claim a model proposal when it is what actually produced the winning candidate.
  const fromModel = outcome.matchReason === "llm" || outcome.matchReason === "grounded" || outcome.matchReason === "corroborated";
  if (how.lookup && fromModel) {
    if (outcome.matchReason === "grounded" || (how.lookup === "grounded" && outcome.matchReason === "corroborated")) tail.push("הכתובת נמצאה בחיפוש ברשת");
    else tail.push(outcome.matchReason === "corroborated" ? "הכתובת הוצעה על ידי המודל ואומתה במפה" : "הכתובת הוצעה על ידי המודל");
  }
  if (outcome.lowConfidence && outcome.status === "ok") tail.push("דורש אישור");
  return `${head} → ${found}${tail.length ? ` · ${tail.join(" · ")}` : ""}`;
}

export interface ResolveOptions {
  hint?: LatLng;
  meta?: SheetMeta;
  startLabel: string;
  /** Overall time budget for the extended search, in ms. */
  budgetMs?: number;
  /** Epoch ms by which resolution must be finished (overall request budget). */
  deadline?: number;
}

/** Never spend less than this on the quick pass, even when reading the sheet used most of the budget. */
const MIN_QUICK_MS = 6_000;

function markUnchecked(outcome: GeocodeOutcome): GeocodeOutcome {
  if (outcome.status === "ok" && !outcome.lowConfidence) return outcome;
  if (outcome.note) return outcome;
  return { ...outcome, note: OUT_OF_TIME_NOTE };
}

/** Resolve every stop of a sheet. Quick pass for all, then targeted extended search and lookups only where needed. */
export async function resolveStops(drafts: StopDraft[], options: ResolveOptions): Promise<StopResolution[]> {
  const fill = dominantCity(drafts, options.meta?.cities);
  const plans = drafts.map((draft) => planStop(draft, fill));
  const deadline = Math.min(Date.now() + (options.budgetMs ?? 50_000), options.deadline ?? Infinity);
  // The quick pass may run a little past the extended-search deadline, but never past the request deadline.
  const quickDeadline = options.deadline != null ? Math.max(options.deadline, Date.now() + MIN_QUICK_MS) : undefined;
  const outcomes: GeocodeOutcome[] = await geocodeMany(
    plans.map((plan) => plan.primary),
    options.hint,
    quickDeadline,
  );
  const hows: { lookup?: "grounded" | "model"; via?: "name" }[] = drafts.map(() => ({}));

  const settled = outcomes.filter((geo) => geo.status === "ok" && !geo.lowConfidence && geo.lat != null && geo.lng != null);
  const context = {
    others: settled.map((geo) => ({ lat: geo.lat as number, lng: geo.lng as number })),
    cities: [
      ...new Set(
        [
          ...(options.meta?.cities ?? []),
          cityOf(options.startLabel),
          ...plans.map((plan) => plan.understanding.city || cityOf(plan.primary)),
        ].filter(Boolean),
      ),
    ].slice(0, 4),
  };
  let lookups = 0;

  for (let index = 0; index < outcomes.length; index += 1) {
    const plan = plans[index];
    if (!plan.primary || Date.now() > deadline - 4000) continue;
    const kind = plan.understanding.kind;

    // The same line read another way: a mixed line whose address failed may still be found by its name.
    if (needsDeepSearch(outcomes[index]) && plan.alternates.length) {
      for (const alternate of plan.alternates) {
        const alt = await geocodeAddress(alternate, { hint: options.hint, hardDeadline: deadline });
        if (alt.status === "ok" && !alt.lowConfidence) {
          outcomes[index] = alt;
          hows[index] = { via: "name" };
          break;
        }
      }
    }
    if (!needsDeepSearch(outcomes[index])) continue;

    // A company or site the map does not know: ask where it is, once, and check the answer against the map.
    let llmQueries: { query: string; confidence: number; grounded?: boolean }[] | undefined;
    const name = plan.understanding.name;
    // When Google Places is available it already searched the business name, so the slower model lookup is skipped.
    if (kind !== "street_address" && name && geminiConfigured() && !googlePlacesAvailable() && lookups < MAX_LOOKUPS && Date.now() < deadline - 12_000) {
      lookups += 1;
      const found = await lookupCompanyAddresses({
        name,
        city: plan.understanding.city,
        region: plan.understanding.region || options.meta?.region,
        nearCities: context.cities,
      });
      // Even an empty answer counts: do not spend a second model call on the same place.
      llmQueries = found.queries.map((item) => ({ ...item, grounded: found.grounded }));
      if (found.queries.length) hows[index] = { ...hows[index], lookup: found.grounded ? "grounded" : "model" };
    }
    outcomes[index] = await deepenGeocode(plan.primary, outcomes[index], {
      hint: options.hint,
      context,
      deadline: Math.min(deadline, Date.now() + (llmQueries ? 22_000 : 15_000)),
      llmQueries,
      hardDeadline: deadline,
    });
  }

  // Only say "ran out of time" when the budget really ended before the extended search was done.
  if (Date.now() > deadline - 4000) {
    for (let index = 0; index < outcomes.length; index += 1) outcomes[index] = markUnchecked(outcomes[index]);
  }

  return outcomes.map((outcome, index) => ({ outcome, understood: explainResolution(plans[index], outcome, hows[index]) }));
}
