// Recognising "Google said: too many requests" (per-user Sheets read/write quota,
// 60/min) so routes can answer "busy, try again shortly" instead of a bare 500.
// googleapis throws a GaxiosError carrying the HTTP status (status / response.status,
// older versions: code) and a message like "Quota exceeded for quota metric 'Read
// requests' and limit 'Read requests per minute per user' ...".

export function isSheetsQuotaError(e: unknown): boolean {
  if (!e || typeof e !== "object") return false;
  const x = e as { status?: unknown; code?: unknown; response?: { status?: unknown }; message?: unknown };
  if ([x.status, x.code, x.response?.status].some((v) => v === 429 || v === "429")) return true;
  return typeof x.message === "string"
    && /quota exceeded|rate ?limit exceeded|RESOURCE_EXHAUSTED/i.test(x.message);
}

/** Seconds a client is told to wait (Retry-After) — Google's quota is per minute. */
export const QUOTA_RETRY_AFTER_S = 20;
