#!/usr/bin/env node
// Read-only Google Sheet <-> Cloudflare D1 checksum & row-count verification CLI.
//
// Usage:
//   node scripts/d1-verify.mjs --all
//   node scripts/d1-verify.mjs --email teacher@lpru.ac.th
//   node scripts/d1-verify.mjs --spreadsheet-id <id> --access-token <token>
//
// Exit code 0 = all 7 tabs verified 100% (row counts + SHA-256 checksums match).
// Exit code 1 = drift, error, or a skipped teacher (unless --allow-skipped).
// Read-only: writes sync_state only with --write-state.

import { createJiti } from "jiti";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { maskEmail, runTargets } from "./d1-cli-common.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

function parseArgs(argv) {
  const out = { all: false, email: null, spreadsheetId: null, accessToken: null, help: false, allowSkipped: false, writeState: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--all") out.all = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--allow-skipped") out.allowSkipped = true;
    else if (a === "--write-state") out.writeState = true;
    else if (a === "--email") out.email = argv[++i] ?? null;
    else if (a === "--spreadsheet-id") out.spreadsheetId = argv[++i] ?? null;
    else if (a === "--access-token") out.accessToken = argv[++i] ?? null;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help || (!args.all && !args.email && !(args.spreadsheetId && args.accessToken))) {
  console.log(`Usage:
  node scripts/d1-verify.mjs --all
  node scripts/d1-verify.mjs --email <teacher-email>
  node scripts/d1-verify.mjs --spreadsheet-id <id> --access-token <token>
  Flags: --write-state (record sync_state in D1; default is read-only), --allow-skipped`);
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

async function verifyTarget(accessToken, spreadsheetId, email) {
  console.log(`\n[d1-verify] Checking ${email ? `${maskEmail(email)} (${spreadsheetId})` : spreadsheetId}...`);
  const res = await verifySpreadsheetAgainstD1(accessToken, spreadsheetId, {
    bypassEnabledFlag: true,
    writeState: args.writeState,
  });
  for (const [tab, info] of Object.entries(res.tabs)) {
    console.log(
      `  ${(info.matched ? "PASS" : info.status.toUpperCase()).padEnd(6)} ${tab.padEnd(18)} sheet=${info.sheetRowCount} d1=${info.d1RowCount} dup=${info.sheetDuplicateKeys} extraInD1=${info.extraInD1} sheet_sha=${info.sheetChecksum.slice(0, 12)} d1_sha=${info.d1Checksum.slice(0, 12)}${info.error ? ` (${info.error})` : ""}`
    );
  }
  return res.allMatched;
}

const single =
  args.spreadsheetId && args.accessToken
    ? { accessToken: args.accessToken, spreadsheetId: args.spreadsheetId, email: args.email }
    : null;

process.exit(
  await runTargets({
    tag: "d1-verify",
    single,
    emails: single ? [] : args.all ? await listKnownAdminEmails() : [args.email],
    deps: {
      getAdminRefreshToken,
      refreshGoogleAccessToken,
      findSpreadsheet: findCanonicalSpreadsheetReadOnly,
    },
    run: verifyTarget,
    allowSkipped: args.allowSkipped,
  })
);
