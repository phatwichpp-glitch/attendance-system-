// HMAC-SHA256 authentication over method + path + timestamp + nonce + body hash,
// ±5 minute clock window and constant-time digest comparison via Web Crypto API.
// Nonce single-use is enforced by the caller (seen_nonces table).

export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const MIN_SECRET_LENGTH = 32;
// Epoch seconds (10 digits) or milliseconds (13 digits), no leading zeros.
const TIMESTAMP_RE = /^[1-9](\d{9}|\d{12})$/;
const NONCE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface AuthResult {
  ok: boolean;
  status?: 401 | 500 | 503;
  error?: string;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]{64}$/i.test(hex)) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

/** Constant-time byte array comparison — never short-circuits on mismatch. */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export async function computeHmacSha256(
  secret: string,
  message: string
): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return new Uint8Array(sig);
}

export async function buildSigningString(
  method: string,
  path: string,
  timestamp: string,
  nonce: string,
  body: Uint8Array
): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", body as Uint8Array<ArrayBuffer>));
  return [method.toUpperCase(), path, timestamp, nonce, bytesToHex(hash)].join("\n");
}

export async function verifyHmacRequest(input: {
  method: string;
  path: string;
  body: Uint8Array;
  timestamp: string | null;
  nonce: string | null;
  signature: string | null;
  secret: string;
  nowMs?: number;
}): Promise<AuthResult> {
  const { timestamp, nonce, signature } = input;
  if (input.secret.length < MIN_SECRET_LENGTH) {
    return { ok: false, status: 500, error: "proxy_secret_not_configured" };
  }
  if (!timestamp || !TIMESTAMP_RE.test(timestamp)) {
    return { ok: false, status: 401, error: "missing_or_invalid_timestamp" };
  }
  const ts = Number(timestamp) * (timestamp.length === 10 ? 1000 : 1);
  if (Math.abs((input.nowMs ?? Date.now()) - ts) > MAX_CLOCK_SKEW_MS) {
    return { ok: false, status: 401, error: "timestamp_out_of_window" };
  }
  if (!nonce || !NONCE_RE.test(nonce)) {
    return { ok: false, status: 401, error: "missing_or_invalid_nonce" };
  }
  if (!signature) {
    return { ok: false, status: 401, error: "missing_signature" };
  }
  const provided = hexToBytes(signature.trim());
  if (!provided) {
    return { ok: false, status: 401, error: "invalid_signature_format" };
  }
  const expected = await computeHmacSha256(
    input.secret,
    await buildSigningString(input.method, input.path, timestamp, nonce, input.body)
  );
  if (!constantTimeEqual(expected, provided)) {
    return { ok: false, status: 401, error: "invalid_signature" };
  }
  return { ok: true };
}
