#!/usr/bin/env node
// One-time / idempotent read-only Google Sheet -> Cloudflare D1 backfill CLI.
//
// Usage:
//   node scripts/d1-backfill.mjs --all
//   node scripts/d1-backfill.mjs --email teacher@lpru.ac.th
//   node scripts/d1-backfill.mjs --spreadsheet-id <id> --access-token <token> [--email teacher@lpru.ac.th]
//
// Required env vars:
//   D1_PROXY_URL, D1_PROXY_SECRET
//   (plus GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, NEXTAUTH_SECRET, and UPSTASH_REDIS_*
//    when using --all or --email)
//
// Guarantees:
//   - 100% read-only on Google Sheets (never modifies teacher AttendanceDB)
//   - Idempotent chunked UPSERT (safe to run multiple times without duplicating rows)
//   - Verifies row counts + canonical SHA-256 checksums across all 7 tabs

import { createJiti } from "jiti";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

function parseArgs(argv) {
  const out = { all: false, email: null, spreadsheetId: null, accessToken: null, chunkSize: 100, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--all") out.all = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--email") out.email = argv[++i] ?? null;
    else if (a === "--spreadsheet-id") out.spreadsheetId = argv[++i] ?? null;
    else if (a === "--access-token") out.accessToken = argv[++i] ?? null;
    else if (a === "--chunk-size") out.chunkSize = parseInt(argv[++i] ?? "100", 10) || 100;
  }
  return out;
}

const maskEmail = (email) => email.replace(/^(.).*?(@.*)$/, "$1***$2");

const args = parseArgs(process.argv.slice(2));
if (args.help || (!args.all && !args.email && !(args.spreadsheetId && args.accessToken))) {
  console.log(`Usage:
  node scripts/d1-backfill.mjs --all
  node scripts/d1-backfill.mjs --email <teacher-email>
  node scripts/d1-backfill.mjs --spreadsheet-id <id> --access-token <token> [--email <email>] [--chunk-size 100]`);
  process.exit(args.help ? 0 : 1);
}

if (!process.env.D1_PROXY_URL || !process.env.D1_PROXY_SECRET) {
  console.error("ERROR: D1_PROXY_URL and D1_PROXY_SECRET must be set in the environment.");
  process.exit(1);
}

const jiti = createJiti(import.meta.url, {
  alias: { "@/": root + "/" },
  moduleCache: true,
});

const { backfillSpreadsheetToD1 } = await jiti.import(path.join(root, "lib/d1-backfill.ts"));
const { listKnownAdminEmails, getAdminRefreshToken } = await jiti.import(path.join(root, "lib/token-registry.ts"));
const { refreshGoogleAccessToken } = await jiti.import(path.join(root, "lib/google-token.ts"));
const { getDriveClient } = await jiti.import(path.join(root, "lib/sheets.ts"));

async function findCanonicalSpreadsheetReadOnly(accessToken) {
  const drive = getDriveClient(accessToken);
  const res = await drive.files.list({
    q: "name='AttendanceDB' and mimeType='application/vnd.google-apps.spreadsheet' and trashed=false",
    fields: "files(id,name,createdTime)",
    orderBy: "createdTime",
    spaces: "drive",
  });
  return res.data.files?.[0]?.id ?? null;
}

let hasFailure = false;

async function runForTarget(accessToken, spreadsheetId, teacherEmail) {
  const label = teacherEmail ? `${maskEmail(teacherEmail)} (${spreadsheetId})` : spreadsheetId;
  console.log(`\n[d1-backfill] Starting read-only backfill for ${label}...`);
  const res = await backfillSpreadsheetToD1(accessToken, spreadsheetId, {
    teacherEmail: teacherEmail ?? undefined,
    chunkSize: args.chunkSize,
    bypassEnabledFlag: true,
  });

  console.log(`[d1-backfill] Upserted ${res.totalRowsUpserted} rows total. Verification:`);
  for (const [tab, info] of Object.entries(res.tabs)) {
    const status = info.matched ? "VERIFIED" : "DRIFT";
    console.log(
      `  ${status.padEnd(8)} ${tab.padEnd(18)} sheet=${info.sheetRowCount} d1=${info.d1RowCount} sha256=${info.d1Checksum.slice(0, 12)}...${info.error ? ` (${info.error})` : ""}`
    );
  }
  if (!res.ok) hasFailure = true;
}

if (args.spreadsheetId && args.accessToken) {
  await runForTarget(args.accessToken, args.spreadsheetId, args.email);
} else {
  const emails = args.all ? await listKnownAdminEmails() : [args.email];
  if (emails.length === 0) {
    console.log("[d1-backfill] No admins found in token registry.");
    process.exit(0);
  }
  for (const email of emails) {
    try {
      const refresh = await getAdminRefreshToken(email);
      if (!refresh) {
        console.warn(`[d1-backfill] Skip ${maskEmail(email)} — no stored refresh token.`);
        continue;
      }
      const { access_token } = await refreshGoogleAccessToken(refresh);
      const sheetId = await findCanonicalSpreadsheetReadOnly(access_token);
      if (!sheetId) {
        console.warn(`[d1-backfill] Skip ${maskEmail(email)} — no AttendanceDB spreadsheet found.`);
        continue;
      }
      await runForTarget(access_token, sheetId, email);
    } catch (err) {
      hasFailure = true;
      console.error(`[d1-backfill] Failed for ${maskEmail(email)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

process.exit(hasFailure ? 1 : 0);
