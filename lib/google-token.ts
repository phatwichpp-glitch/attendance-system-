// Shared Google OAuth access-token refresh — single source of truth used by both
// auth.ts (browser session refresh) and lib/scheduler.ts (background auto-open, which
// has no browser session and must mint its own access token from a stored refresh_token).

export interface RefreshedGoogleToken {
  access_token: string;
  expires_at: number; // unix seconds
  refresh_token: string;
}

/**
 * A failed refresh. `permanent` is true only when Google says the refresh token
 * itself is no good (invalid_grant: revoked, expired, or the user removed access)
 * — re-signing in is then the only fix. Anything else (network error, timeout,
 * Google 5xx, a misconfigured client) is not the token's fault and must be
 * retried, not treated as a dead token: doing that once disabled auto-open for
 * every admin at the same moment (2026-12-03).
 */
export class GoogleTokenRefreshError extends Error {
  constructor(message: string, readonly code: string, readonly permanent: boolean) {
    super(message);
    this.name = "GoogleTokenRefreshError";
  }
}

export async function refreshGoogleAccessToken(refreshToken: string): Promise<RefreshedGoogleToken> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID!,
      client_secret: process.env.GOOGLE_CLIENT_SECRET!,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }),
  });
  const refreshed = await res.json().catch(() => ({}));
  if (!res.ok) {
    const code = typeof refreshed.error === "string" ? refreshed.error : `http_${res.status}`;
    const desc = typeof refreshed.error_description === "string" ? `: ${refreshed.error_description}` : "";
    throw new GoogleTokenRefreshError(`${code}${desc}`, code, code === "invalid_grant");
  }

  return {
    access_token: refreshed.access_token,
    expires_at: Math.floor(Date.now() / 1000) + (refreshed.expires_in as number),
    // Google doesn't always send a new refresh_token — keep the old one if absent.
    refresh_token: refreshed.refresh_token ?? refreshToken,
  };
}
