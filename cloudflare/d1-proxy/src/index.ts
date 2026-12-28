// Cloudflare Worker Proxy for Attendance System D1 Dual-Write Backup.
// - GET  /health           -> unauthenticated minimal liveness check
// - POST /v1/ops           -> HMAC-SHA256 authenticated whitelisted operations
// - POST /v1/admin/summary -> HMAC-SHA256 authenticated admin summary & checksums

import type { ProxyEnv } from "./types";
import { MAX_CLOCK_SKEW_MS, MIN_SECRET_LENGTH, verifyHmacRequest } from "./auth";
import { executeOp, handleAdminSummary, OpValidationError } from "./ops";

const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB hard cap

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

/** Reads the body chunk by chunk and stops as soon as it passes the cap. */
async function readBoundedBytes(request: Request): Promise<Uint8Array | null> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return null;
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Single-use nonce, kept longer than the whole ±5 minute acceptance window. */
async function claimNonce(env: ProxyEnv, nonce: string, nowMs: number): Promise<boolean> {
  const results = await env.DB.batch([
    env.DB.prepare(`DELETE FROM seen_nonces WHERE expires_at < ?`).bind(nowMs),
    env.DB
      .prepare(`INSERT OR IGNORE INTO seen_nonces (nonce, expires_at) VALUES (?, ?)`)
      .bind(nonce.toLowerCase(), nowMs + 2 * MAX_CLOCK_SKEW_MS),
  ]);
  return (results[1]?.meta?.changes ?? 0) > 0;
}

export async function handleProxyRequest(
  request: Request,
  env: ProxyEnv,
  nowMs: number = Date.now()
): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === "/health") {
    if (request.method !== "GET") {
      return jsonResponse({ ok: false, error: "method_not_allowed" }, 405);
    }
    return jsonResponse({ ok: true }, 200);
  }

  if (url.pathname !== "/v1/ops" && url.pathname !== "/v1/admin/summary") {
    return jsonResponse({ ok: false, error: "not_found" }, 404);
  }

  if (request.method !== "POST") {
    return jsonResponse({ ok: false, error: "method_not_allowed" }, 405);
  }

  const bytes = await readBoundedBytes(request);
  if (bytes === null) {
    return jsonResponse({ ok: false, error: "payload_too_large" }, 413);
  }

  const proxySecret = env.D1_PROXY_SECRET?.trim() ?? "";
  let secret = proxySecret;
  if (url.pathname === "/v1/admin/summary") {
    // No fallback: the admin surface needs its own, different secret.
    secret = env.D1_ADMIN_SECRET?.trim() ?? "";
    if (secret.length < MIN_SECRET_LENGTH || secret === proxySecret) {
      return jsonResponse({ ok: false, error: "admin_secret_not_configured" }, 503);
    }
  }

  const nonce = request.headers.get("x-nonce");
  const auth = await verifyHmacRequest({
    method: request.method,
    path: url.pathname,
    body: bytes,
    timestamp: request.headers.get("x-timestamp"),
    nonce,
    signature: request.headers.get("x-signature"),
    secret,
    nowMs,
  });
  if (!auth.ok) {
    return jsonResponse(
      { ok: false, error: auth.error ?? "unauthorized" },
      auth.status ?? 401
    );
  }
  try {
    if (!(await claimNonce(env, nonce as string, nowMs))) {
      return jsonResponse({ ok: false, error: "replay_detected" }, 401);
    }
  } catch (err) {
    console.error(JSON.stringify({ level: "error", route: url.pathname, error: String(err) }));
    return jsonResponse({ ok: false, error: "internal_error" }, 500);
  }
  const rawBody = new TextDecoder().decode(bytes);

  let parsed: unknown;
  try {
    parsed = rawBody.trim().length > 0 ? JSON.parse(rawBody) : {};
  } catch {
    return jsonResponse({ ok: false, error: "invalid_json" }, 400);
  }

  try {
    if (url.pathname === "/v1/admin/summary") {
      const summary = await handleAdminSummary(env.DB, parsed);
      return jsonResponse(summary, 200);
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonResponse({ ok: false, error: "invalid_request_body" }, 400);
    }
    const { op, payload } = parsed as { op?: unknown; payload?: unknown };
    if (typeof op !== "string" || op.trim().length === 0) {
      return jsonResponse({ ok: false, error: "missing_op" }, 400);
    }

    const result = await executeOp(env.DB, op, payload);
    return jsonResponse(result, 200);
  } catch (err) {
    if (err instanceof OpValidationError) {
      return jsonResponse({ ok: false, error: err.message }, err.status);
    }
    console.error(
      JSON.stringify({
        level: "error",
        route: url.pathname,
        error: err instanceof Error ? err.message : String(err),
      })
    );
    return jsonResponse({ ok: false, error: "internal_error" }, 500);
  }
}

const worker = {
  async fetch(request: Request, env: ProxyEnv): Promise<Response> {
    return handleProxyRequest(request, env);
  },
};

export default worker;
