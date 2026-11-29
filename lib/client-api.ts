export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: string; status: number; code?: string };

function statusMessage(status: number): string {
  if (status === 413) return "התמונה גדולה מדי לשליחה. צלמו שוב ברזולוציה נמוכה יותר, או הדביקו את הרשימה כטקסט.";
  if (status === 429) return "יותר מדי בקשות כרגע. המתינו רגע ונסו שוב.";
  if (status === 502 || status === 503 || status === 504) {
    return "השרת לא הגיב (ייתכן שהוא מתעורר אחרי הפסקה). נסו שוב בעוד כמה שניות.";
  }
  return "הפעולה נכשלה. נסו שוב.";
}

export async function api<T>(url: string, init?: RequestInit & { timeoutMs?: number }): Promise<ApiResult<T>> {
  const { timeoutMs, ...rest } = init ?? {};
  try {
    const response = await fetch(url, {
      ...rest,
      headers: {
        ...(rest.body ? { "content-type": "application/json" } : {}),
        ...rest.headers,
      },
      signal: rest.signal ?? (timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined),
    });
    const data = (await response.json().catch(() => ({}))) as { error?: string; code?: string };
    if (response.status === 401 && !url.endsWith("/api/auth/login")) {
      window.dispatchEvent(new Event("maslul-unauthorized"));
      return { ok: false, error: "נדרשת כניסה מחדש.", status: 401 };
    }
    if (!response.ok) {
      return {
        ok: false,
        error: data.error || statusMessage(response.status),
        status: response.status,
        code: data.code,
      };
    }
    return { ok: true, data: data as T };
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      return { ok: false, error: "הבקשה לקחה יותר מדי זמן. נסו שוב.", status: 0, code: "timeout" };
    }
    return { ok: false, error: "לא הצלחנו להתחבר לשרת. בדקו את החיבור ונסו שוב.", status: 0 };
  }
}
