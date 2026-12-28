// Shared target loop, per-teacher report and exit code for the D1 CLIs.

export const maskEmail = (email) => email.replace(/^(.).*?(@.*)$/, "$1***$2");

/**
 * Runs `run(accessToken, spreadsheetId, email)` (resolving to true when verified)
 * for every teacher and returns the process exit code: 0 only when nothing
 * failed and — unless `allowSkipped` — nothing was skipped either.
 */
export async function runTargets({ tag, emails, single, deps, run, allowSkipped, log = console.log }) {
  const report = { verified: [], skipped: [], failed: [] };

  const attempt = async (label, fn) => {
    try {
      const skipped = await fn();
      if (typeof skipped === "string") report.skipped.push(`${label} — ${skipped}`);
    } catch (err) {
      report.failed.push(`${label} — ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const check = async (label, accessToken, spreadsheetId, email) => {
    if (await run(accessToken, spreadsheetId, email)) report.verified.push(label);
    else report.failed.push(`${label} — drift`);
  };

  if (single) {
    const label = single.email ? maskEmail(single.email) : single.spreadsheetId;
    await attempt(label, () => check(label, single.accessToken, single.spreadsheetId, single.email));
  } else {
    for (const email of emails) {
      const label = maskEmail(email);
      await attempt(label, async () => {
        const refresh = await deps.getAdminRefreshToken(email);
        if (!refresh) return "no stored refresh token";
        const { access_token } = await deps.refreshGoogleAccessToken(refresh);
        const sheetId = await deps.findSpreadsheet(access_token);
        if (!sheetId) return "no AttendanceDB spreadsheet found";
        await check(label, access_token, sheetId, email);
      });
    }
    if (emails.length === 0) report.skipped.push("(token registry) — no admins found");
  }

  log(`\n[${tag}] verified=${report.verified.length} skipped=${report.skipped.length} failed=${report.failed.length}`);
  for (const [kind, list] of Object.entries(report)) {
    for (const line of list) log(`  ${kind.toUpperCase().padEnd(8)} ${line}`);
  }
  return report.failed.length === 0 && (allowSkipped || report.skipped.length === 0) ? 0 : 1;
}
