// Cloudflare Worker Proxy for Attendance System D1 Dual-Write Backup.
// - GET  /health           -> unauthenticated minimal liveness check
// - POST /v1/ops           -> HMAC-SHA256 authenticated whitelisted operations
// - POST /v1/admin/summary -> HMAC-SHA256 authenticated admin summary & checksums

import type { ProxyEnv } from "./types";
import { verifyHmacRequest } from "./auth";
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

async function readBoundedText(request: Request): Promise<string | null> {
  const contentLength = request.headers.get("content-length");
  if (contentLength && Number(contentLength) > MAX_BODY_BYTES) {
    return null;
  }
  const buf = await request.arrayBuffer();
  if (buf.byteLength > MAX_BODY_BYTES) {
    return null;
  }
  return new TextDecoder().decode(buf);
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

  const rawBody = await readBoundedText(request);
  if (rawBody === null) {
    return jsonResponse({ ok: false, error: "payload_too_large" }, 413);
  }

  const secret =
    url.pathname === "/v1/admin/summary"
      ? env.D1_ADMIN_SECRET?.trim() || env.D1_PROXY_SECRET
      : env.D1_PROXY_SECRET;

  const auth = await verifyHmacRequest(
    rawBody,
    request.headers.get("x-timestamp"),
    request.headers.get("x-signature"),
    secret,
    nowMs
  );
  if (!auth.ok) {
    return jsonResponse(
      { ok: false, error: auth.error ?? "unauthorized" },
      auth.status ?? 401
    );
  }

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
