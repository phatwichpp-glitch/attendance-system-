#!/usr/bin/env node
// Read-only Google Sheet <-> Cloudflare D1 checksum & row-count verification CLI.
//
// Usage:
//   node scripts/d1-verify.mjs --all
//   node scripts/d1-verify.mjs --email teacher@lpru.ac.th
//   node scripts/d1-verify.mjs --spreadsheet-id <id> --access-token <token>
//
// Exit code 0 = all 7 tabs verified 100% (row counts + SHA-256 checksums match).
// Exit code 1 = drift or error detected.

import { createJiti } from "jiti";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

function parseArgs(argv) {
  const out = { all: false, email: null, spreadsheetId: null, accessToken: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--all") out.all = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--email") out.email = argv[++i] ?? null;
    else if (a === "--spreadsheet-id") out.spreadsheetId = argv[++i] ?? null;
    else if (a === "--access-token") out.accessToken = argv[++i] ?? null;
  }
  return out;
}

const maskEmail = (email) => email.replace(/^(.).*?(@.*)$/, "$1***$2");

const args = parseArgs(process.argv.slice(2));
if (args.help || (!args.all && !args.email && !(args.spreadsheetId && args.accessToken))) {
  console.log(`Usage:
  node scripts/d1-verify.mjs --all
  node scripts/d1-verify.mjs --email <teacher-email>
  node scripts/d1-verify.mjs --spreadsheet-id <id> --access-token <token>`);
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

const { verifySpreadsheetAgainstD1 } = await jiti.import(path.join(root, "lib/d1-backfill.ts"));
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

let allOk = true;

async function verifyTarget(accessToken, spreadsheetId, label) {
  console.log(`\n[d1-verify] Checking ${label}...`);
  const res = await verifySpreadsheetAgainstD1(accessToken, spreadsheetId, {
    bypassEnabledFlag: true,
  });
  for (const [tab, info] of Object.entries(res.tabs)) {
    const status = info.matched ? "PASS" : "DRIFT";
    console.log(
      `  ${status.padEnd(6)} ${tab.padEnd(18)} sheet=${info.sheetRowCount} d1=${info.d1RowCount} sheet_sha=${info.sheetChecksum.slice(0, 12)} d1_sha=${info.d1Checksum.slice(0, 12)}${info.error ? ` (${info.error})` : ""}`
    );
  }
  if (!res.allMatched) allOk = false;
}

if (args.spreadsheetId && args.accessToken) {
  await verifyTarget(args.accessToken, args.spreadsheetId, args.spreadsheetId);
} else {
  const emails = args.all ? await listKnownAdminEmails() : [args.email];
  for (const email of emails) {
    try {
      const refresh = await getAdminRefreshToken(email);
      if (!refresh) {
        console.warn(`[d1-verify] Skip ${maskEmail(email)} — no stored refresh token.`);
        continue;
      }
      const { access_token } = await refreshGoogleAccessToken(refresh);
      const sheetId = await findCanonicalSpreadsheetReadOnly(access_token);
      if (!sheetId) {
        console.warn(`[d1-verify] Skip ${maskEmail(email)} — no AttendanceDB spreadsheet found.`);
        continue;
      }
      await verifyTarget(access_token, sheetId, `${maskEmail(email)} (${sheetId})`);
    } catch (err) {
      allOk = false;
      console.error(`[d1-verify] Failed for ${maskEmail(email)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

process.exit(allOk ? 0 : 1);
