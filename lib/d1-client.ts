// Fail-open HTTP client for Cloudflare Worker D1 Proxy.
//
// Design guarantees:
//   1. Kill switch: if D1_DUAL_WRITE_ENABLED !== "true" OR D1_PROXY_URL/SECRET
//      are missing, returns immediately with { ok: false, skipped: true } — 0 HTTP calls.
//   2. HMAC-SHA256 over method, path, timestamp, nonce and SHA-256(body). The
//      admin surface only ever uses D1_ADMIN_SECRET.
//   3. Strict timeout: bounded by AbortSignal.timeout(D1_TIMEOUT_MS, default 2000ms).
//   4. Fail-open: catches all errors and returns a structured result; NEVER throws.

import { createHash, createHmac, randomUUID } from "crypto";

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

export function signD1Request(input: {
  method: string;
  path: string;
  body: string;
  secret: string;
  timestamp?: string;
  nonce?: string;
}): { timestamp: string; nonce: string; signature: string } {
  const timestamp = input.timestamp ?? String(Date.now());
  const nonce = input.nonce ?? randomUUID();
  const bodyHash = createHash("sha256").update(input.body).digest("hex");
  const signature = createHmac("sha256", input.secret)
    .update([input.method.toUpperCase(), input.path, timestamp, nonce, bodyHash].join("\n"))
    .digest("hex");
  return { timestamp, nonce, signature };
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
    const url = `${baseUrl}${path}`;
    const signed = signD1Request({
      method: "POST",
      path: new URL(url).pathname,
      body: rawBody,
      secret,
    });

    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Timestamp": signed.timestamp,
        "X-Nonce": signed.nonce,
        "X-Signature": signed.signature,
      },
      body: rawBody,
      signal: AbortSignal.timeout(timeoutMs),
    });

    let text: string;
    try {
      text = await res.text();
    } catch {
      // A 2xx whose body never arrived is NOT a confirmed write — retry it.
      return {
        ok: false,
        status: res.status,
        error: res.ok ? "response_read_error" : `http_${res.status}`,
      };
    }
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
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
    if (parsed?.ok !== true) {
      return { ok: false, status: res.status, error: "invalid_json" };
    }

    return { ok: true, status: res.status, data: parsed as T };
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
  const adminSecret = process.env.D1_ADMIN_SECRET?.trim();
  if (!adminSecret) return { ok: false, skipped: true, error: "admin_secret_not_configured" };
  return postSigned<T>("/v1/admin/summary", body, {
    ...options,
    secret: adminSecret,
  });
}
