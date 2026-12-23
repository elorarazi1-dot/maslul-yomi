/**
 * Per-provider circuit breaker for the outside services the route planner calls (Photon, Nominatim, Gemini).
 * When a provider fails with a network error, a timeout, 429 or 5xx, it is skipped for a short cooldown
 * instead of being retried for every stop, so one broken upstream cannot stall the whole request.
 * State lives in module memory only (one Render instance), and a success closes the breaker again.
 */

export type UpstreamName = "photon" | "nominatim" | "gemini-text" | "google-places";

interface BreakerState {
  failures: number;
  openUntil: number;
}

const COOLDOWN_MS: Record<UpstreamName, number> = {
  photon: 60_000,
  nominatim: 30_000,
  "gemini-text": 60_000,
  "google-places": 60_000,
};

/** Consecutive failures before the provider is skipped. */
const THRESHOLD: Record<UpstreamName, number> = {
  photon: 2,
  nominatim: 2,
  "gemini-text": 1,
  "google-places": 2,
};

const states = new Map<UpstreamName, BreakerState>();

export function upstreamAvailable(name: UpstreamName): boolean {
  const state = states.get(name);
  if (!state) return true;
  if (state.openUntil === 0) return true;
  if (Date.now() >= state.openUntil) {
    // Cooldown over: allow a probe. One more failure opens it again.
    states.set(name, { failures: THRESHOLD[name] - 1, openUntil: 0 });
    return true;
  }
  return false;
}

export function noteUpstreamSuccess(name: UpstreamName): void {
  states.delete(name);
}

export function noteUpstreamFailure(name: UpstreamName, options?: { immediate?: boolean }): void {
  const state = states.get(name) ?? { failures: 0, openUntil: 0 };
  state.failures += 1;
  if (options?.immediate || state.failures >= THRESHOLD[name]) {
    if (state.openUntil <= Date.now()) console.error(`${name} unavailable, skipping it for ${Math.round(COOLDOWN_MS[name] / 1000)}s`);
    state.openUntil = Date.now() + COOLDOWN_MS[name];
  }
  states.set(name, state);
}

export function resetUpstreams(): void {
  states.clear();
}

/** Short description of a fetch failure including the underlying cause code (e.g. ECONNRESET, UND_ERR_CONNECT_TIMEOUT). */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as { cause?: unknown }).cause;
  const code = cause && typeof cause === "object" && "code" in cause ? String((cause as { code: unknown }).code) : "";
  const causeMessage = cause instanceof Error && cause.message !== error.message ? cause.message : "";
  return [error.name === "TimeoutError" ? "timeout" : error.message, code, causeMessage].filter(Boolean).join(" ");
}

/** True for failures that mean the provider itself is unreachable or overloaded (not "no results"). */
export function isProviderOutage(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError" || error.name === "AbortError") return true;
  if (/fetch failed|network|ECONN|ENOTFOUND|EAI_AGAIN|socket/i.test(error.message)) return true;
  return /\b(429|5\d\d)\b/.test(error.message);
}
