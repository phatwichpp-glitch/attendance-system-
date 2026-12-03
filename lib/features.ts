// Feature switches. Plain constants (not env vars) so the server and the client
// bundle always agree; flip one and redeploy.

// Teacher email notifications (bring-your-own Resend key, see lib/notify.ts).
// Switched off 2026-12-03: teachers turned the toggle on without a Resend key and got
// a permanent red "Email: … ยังไม่ได้ตั้งค่า Resend API Key" error, while LINE already
// covers the OTP. Off = the scheduler never sends teacher email, the Notifications
// page hides the email card, and stored errors from the email channel aren't shown.
// Admins' saved email prefs/keys are left untouched, so turning this back on restores
// them. (The developer alert email — DEV_ALERT_* in lib/notify.ts — is separate.)
export const EMAIL_NOTIFICATIONS_ENABLED = false;

/**
 * The last-notification status to show an admin, minus the parts that belong to a
 * disabled channel. Errors are stored as "Email: … / LINE: …" (lib/notify.ts). When
 * every part was hidden there's nothing truthful to report (no "sent OK" either), so
 * `at` comes back null and the status line disappears.
 */
export function visibleNotifyStatus(
  error: string | null | undefined,
  at: string | null | undefined
): { error: string | null; at: string | null } {
  if (!error || EMAIL_NOTIFICATIONS_ENABLED) return { error: error ?? null, at: at ?? null };
  const kept = error.split(" / ").filter((part) => !part.startsWith("Email:"));
  return kept.length > 0 ? { error: kept.join(" / "), at: at ?? null } : { error: null, at: null };
}

// "One device = one student per class meeting" at check-in (lib/device-lock.ts).
// Blocks only on the random per-browser id, never on fingerprints; fails open on any
// error. Set to false (and redeploy) to stop blocking instantly — the check-in page
// keeps sending its device id, so nothing else needs to change.
export const DEVICE_BLOCK_ENABLED = true;
