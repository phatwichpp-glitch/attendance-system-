// Fail-open HTTP client for Cloudflare Worker D1 Proxy.
//
// Design guarantees:
//   1. Kill switch: if D1_DUAL_WRITE_ENABLED !== "true" OR D1_PROXY_URL/SECRET
//      are missing, returns immediately with { ok: false, skipped: true } — 0 HTTP calls.
//   2. HMAC-SHA256 + timestamp signing: signs `${timestamp}.${rawBody}` with D1_PROXY_SECRET.
//   3. Strict timeout: bounded by AbortSignal.timeout(D1_TIMEOUT_MS, default 2000ms).
//   4. Fail-open: catches all errors and returns a structured result; NEVER throws.

import { createHmac } from "crypto";

const DEFAULT_TIMEOUT_MS = 2000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 10_000;

export interface D1ClientResult<T = Record<string, unknown>> {
  ok: boolean;
  skipped?: boolean;
  status?: number;
  data?: T;
  error?: string;
}

export function isD1Enabled(): boolean {
  if (process.env.D1_DUAL_WRITE_ENABLED !== "true") return false;
  const url = process.env.D1_PROXY_URL?.trim();
  const secret = process.env.D1_PROXY_SECRET?.trim();
  return Boolean(url && secret);
}

export function getD1TimeoutMs(): number {
  const raw = process.env.D1_TIMEOUT_MS;
  if (!raw) return DEFAULT_TIMEOUT_MS;
  const parsed = parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return DEFAULT_TIMEOUT_MS;
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, parsed));
}

export function signD1Body(
  rawBody: string,
  secret: string,
  timestampMs: string = String(Date.now())
): { timestamp: string; signature: string } {
  const signature = createHmac("sha256", secret)
    .update(`${timestampMs}.${rawBody}`)
    .digest("hex");
  return { timestamp: timestampMs, signature };
}

async function postSigned<T = Record<string, unknown>>(
  path: string,
  bodyObj: Record<string, unknown>,
  options?: { timeoutMs?: number; secret?: string; bypassEnabledFlag?: boolean }
): Promise<D1ClientResult<T>> {
  if (!options?.bypassEnabledFlag && process.env.D1_DUAL_WRITE_ENABLED !== "true") {
    return { ok: false, skipped: true };
  }

  const baseUrl = process.env.D1_PROXY_URL?.trim().replace(/\/+$/, "");
  const secret = (options?.secret ?? process.env.D1_PROXY_SECRET)?.trim();
  if (!baseUrl || !secret) {
    return { ok: false, skipped: true };
  }

  const timeoutMs = options?.timeoutMs ?? getD1TimeoutMs();

  try {
    const rawBody = JSON.stringify(bodyObj);
    const { timestamp, signature } = signD1Body(rawBody, secret);

    const res = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Timestamp": timestamp,
        "X-Signature": signature,
      },
      body: rawBody,
      signal: AbortSignal.timeout(timeoutMs),
    });

    const text = await res.text().catch(() => "");
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
    } catch {
      parsed = undefined;
    }

    if (!res.ok) {
      const errMsg =
        typeof parsed?.error === "string"
          ? parsed.error
          : `http_${res.status}`;
      return { ok: false, status: res.status, error: errMsg, data: parsed as T | undefined };
    }

    return { ok: true, status: res.status, data: (parsed ?? {}) as T };
  } catch (err) {
    const msg =
      err instanceof Error
        ? err.name === "TimeoutError" || err.name === "AbortError"
          ? `timeout_${timeoutMs}ms`
          : err.message
        : String(err);
    return { ok: false, error: msg };
  }
}

export async function sendD1Op<T = Record<string, unknown>>(
  op: string,
  payload: Record<string, unknown>,
  options?: { timeoutMs?: number; bypassEnabledFlag?: boolean }
): Promise<D1ClientResult<T>> {
  return postSigned<T>("/v1/ops", { op, payload }, options);
}

export async function fetchD1AdminSummary<T = Record<string, unknown>>(
  body: Record<string, unknown> = {},
  options?: { timeoutMs?: number; bypassEnabledFlag?: boolean }
): Promise<D1ClientResult<T>> {
  const adminSecret =
    process.env.D1_ADMIN_SECRET?.trim() || process.env.D1_PROXY_SECRET?.trim();
  return postSigned<T>("/v1/admin/summary", body, {
    ...options,
    secret: adminSecret,
  });
}
