// Fires teacher notifications (email/LINE) when the scheduler auto-opens a session.
// Best-effort only — a notification failure must never affect the already-created
// session, so every send here is wrapped and logged rather than thrown.

import { getNotifyTargets, getNotificationPrefs, recordNotifyResult } from "@/lib/token-registry";
import { sendEmail } from "@/lib/email-notify";
import { sendLineMessage, isLineConfigured } from "@/lib/line-notify";
import { EMAIL_NOTIFICATIONS_ENABLED } from "@/lib/features";

export async function notifyAdminOnOpen(email: string, subject: string, message: string): Promise<void> {
  const targets = await getNotifyTargets(email);
  const errors: string[] = [];
  // Email channel switched off globally (lib/features.ts) — an admin's saved toggle is ignored.
  const emailOn = EMAIL_NOTIFICATIONS_ENABLED && targets.email_enabled;

  if (emailOn) {
    if (targets.notify_email && targets.resend_api_key) {
      try {
        const html = `<pre style="font-family: inherit; white-space: pre-wrap; font-size: 14px;">${escapeHtml(message)}</pre>`;
        await sendEmail(targets.resend_api_key, targets.notify_email, subject, html);
      } catch (e) {
        console.error("[notify] email send failed", e);
        errors.push(`Email: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else {
      errors.push("Email: เปิดใช้งานไว้แต่ยังไม่ได้ตั้งค่า Resend API Key");
    }
  }

  if (targets.line_enabled) {
    if (!isLineConfigured()) {
      errors.push("LINE: ระบบยังไม่ได้ตั้งค่า LINE Official Account");
    } else if (targets.line_user_id) {
      try {
        await sendLineMessage(targets.line_user_id, message);
      } catch (e) {
        console.error("[notify] line send failed", e);
        errors.push(`LINE: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else {
      errors.push("LINE: เปิดใช้งานไว้แต่ยังไม่ได้เชื่อมบัญชี");
    }
  }

  // Only record an outcome if the admin actually asked for at least one channel —
  // an admin with both channels off shouldn't show a stale/misleading result. This
  // is based on the admin's raw toggle intent (email_enabled/line_enabled), not on
  // whether a target address/userId happened to resolve — otherwise a channel that's
  // enabled-but-misconfigured (e.g. toggle on, LINE never actually linked) collapses
  // to the same "nothing attempted" state as the channel being off, and the failure
  // never shows up on /admin/notifications.
  if (emailOn || targets.line_enabled) {
    const newError = errors.length > 0 ? errors.join(" / ") : null;
    try {
      // Read the previous outcome before overwriting it, so the developer alert
      // below can fire only on a *new* failure (first occurrence, or the error
      // text changing) rather than re-alerting every single auto-open while the
      // same problem persists unresolved.
      const prevError = (await getNotificationPrefs(email)).last_notify_error;
      await recordNotifyResult(email, newError);
      if (newError && newError !== prevError) {
        await alertDeveloper(email, newError);
      }
    } catch (e) {
      console.error("[notify] failed to record notify result", e);
    }
  }
}

/** Best-effort ops alert to the developer's own inbox when an admin's auto-open
 * notification newly starts failing — opt-in via DEV_ALERT_EMAIL/DEV_ALERT_RESEND_API_KEY,
 * a no-op (not the per-admin BYO-Resend flow) when either is unset. Lets the developer
 * catch a silent per-teacher notify failure without waiting for the teacher to notice
 * a missing OTP and ask about it. */
async function alertDeveloper(adminEmail: string, error: string): Promise<void> {
  const apiKey = process.env.DEV_ALERT_RESEND_API_KEY;
  const to = process.env.DEV_ALERT_EMAIL;
  if (!apiKey || !to) return;
  try {
    await sendEmail(
      apiKey,
      to,
      `[ระบบเช็คชื่อ] การแจ้งเตือนล้มเหลว: ${adminEmail}`,
      `<p>การแจ้งเตือนอัตโนมัติตอนเปิดคาบของ <strong>${escapeHtml(adminEmail)}</strong> ล้มเหลว:</p><pre style="white-space: pre-wrap; font-size: 14px;">${escapeHtml(error)}</pre>`
    );
  } catch (e) {
    console.error("[notify] failed to send developer alert", e);
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
