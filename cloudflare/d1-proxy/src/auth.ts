// HMAC-SHA256 authentication with ±5 minute timestamp replay protection
// and constant-time digest comparison via Web Crypto API.

export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

export interface AuthResult {
  ok: boolean;
  status?: 401 | 500;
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

export async function signPayloadHex(
  secret: string,
  timestampMs: string,
  rawBody: string
): Promise<string> {
  const digest = await computeHmacSha256(secret, `${timestampMs}.${rawBody}`);
  return bytesToHex(digest);
}

export async function verifyHmacRequest(
  rawBody: string,
  timestampHeader: string | null,
  signatureHeader: string | null,
  secret: string | undefined,
  nowMs: number = Date.now()
): Promise<AuthResult> {
  if (!secret || secret.trim().length === 0) {
    return { ok: false, status: 500, error: "proxy_secret_not_configured" };
  }
  if (!timestampHeader || !/^\d{10,16}$/.test(timestampHeader)) {
    return { ok: false, status: 401, error: "missing_or_invalid_timestamp" };
  }
  const ts = Number(timestampHeader);
  if (!Number.isFinite(ts) || Math.abs(nowMs - ts) > MAX_CLOCK_SKEW_MS) {
    return { ok: false, status: 401, error: "timestamp_out_of_window" };
  }
  if (!signatureHeader) {
    return { ok: false, status: 401, error: "missing_signature" };
  }
  const provided = hexToBytes(signatureHeader.trim());
  if (!provided) {
    return { ok: false, status: 401, error: "invalid_signature_format" };
  }
  const expected = await computeHmacSha256(secret, `${timestampHeader}.${rawBody}`);
  if (!constantTimeEqual(expected, provided)) {
    return { ok: false, status: 401, error: "invalid_signature" };
  }
  return { ok: true };
}
