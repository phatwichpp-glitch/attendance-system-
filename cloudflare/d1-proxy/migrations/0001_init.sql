-- ============================================================================
-- Cloudflare D1 Schema (Migration 0001_init.sql)
-- 7 Sheet-mapped tables (exact 1:1 columns with lib/sheets.ts) + 5 meta tables
-- ============================================================================

-- ----------------------------------------------------------------------------
-- META 1: teachers (maps spreadsheet_id <-> teacher_email — NO tokens/secrets)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS teachers (
  spreadsheet_id   TEXT PRIMARY KEY,
  teacher_email    TEXT NOT NULL UNIQUE,
  display_name     TEXT NOT NULL DEFAULT '',
  backfill_status  TEXT NOT NULL DEFAULT 'pending',
  last_backfill_at TEXT NOT NULL DEFAULT '',
  last_synced_at   TEXT NOT NULL DEFAULT '',
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- ----------------------------------------------------------------------------
-- META 2: sync_state (per-tab row count and SHA-256 checksum vs Google Sheet)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sync_state (
  spreadsheet_id   TEXT NOT NULL,
  tab_name         TEXT NOT NULL,
  sheet_row_count  INTEGER NOT NULL DEFAULT 0,
  d1_row_count     INTEGER NOT NULL DEFAULT 0,
  checksum_sha256  TEXT NOT NULL DEFAULT '',
  status           TEXT NOT NULL DEFAULT 'pending',
  last_synced_at   TEXT NOT NULL DEFAULT '',
  last_checked_at  TEXT NOT NULL DEFAULT '',
  last_error       TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (spreadsheet_id, tab_name)
);

-- ----------------------------------------------------------------------------
-- META 3: sync_outbox (retried / resolved / dead_letter events — metadata only,
-- never the row payload: no names, GPS or IP addresses)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sync_outbox (
  event_id         TEXT PRIMARY KEY,
  spreadsheet_id   TEXT NOT NULL,
  table_name       TEXT NOT NULL,
  op               TEXT NOT NULL,
  record_key       TEXT NOT NULL DEFAULT '',
  source_rev       INTEGER NOT NULL DEFAULT 0,
  error_code       TEXT NOT NULL DEFAULT '',
  retry_count      INTEGER NOT NULL DEFAULT 0,
  status           TEXT NOT NULL DEFAULT 'pending',
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sync_outbox_status ON sync_outbox (status, updated_at);
CREATE INDEX IF NOT EXISTS idx_sync_outbox_sheet ON sync_outbox (spreadsheet_id, status);

-- ----------------------------------------------------------------------------
-- META 4: tombstones (deleted rows / deleted scopes, so an older replay can't
-- bring them back)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tombstones (
  spreadsheet_id   TEXT NOT NULL,
  table_name       TEXT NOT NULL,
  record_key       TEXT NOT NULL,
  deleted_rev      INTEGER NOT NULL,
  deleted_at       TEXT NOT NULL,
  PRIMARY KEY (spreadsheet_id, table_name, record_key)
);

-- ----------------------------------------------------------------------------
-- META 5: seen_nonces (HMAC replay protection)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS seen_nonces (
  nonce            TEXT PRIMARY KEY,
  expires_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_seen_nonces_expires ON seen_nonces (expires_at);

-- ----------------------------------------------------------------------------
-- TAB 1: courses (lib/sheets.ts — A:F = 6 columns)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS courses (
  spreadsheet_id TEXT NOT NULL,
  course_id      TEXT NOT NULL,
  title          TEXT NOT NULL DEFAULT '',
  section        TEXT NOT NULL,
  semester       TEXT NOT NULL DEFAULT '',
  year           TEXT NOT NULL DEFAULT '',
  lecturer       TEXT NOT NULL DEFAULT '',
  synced_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  source_rev     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (spreadsheet_id, course_id, section)
);

-- ----------------------------------------------------------------------------
-- TAB 2: students (lib/sheets.ts — A:F = 6 columns)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS students (
  spreadsheet_id TEXT NOT NULL,
  student_id     TEXT NOT NULL,
  firstname      TEXT NOT NULL DEFAULT '',
  lastname       TEXT NOT NULL DEFAULT '',
  course_id      TEXT NOT NULL,
  section        TEXT NOT NULL,
  order_num      INTEGER NOT NULL DEFAULT 0,
  synced_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  source_rev     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (spreadsheet_id, student_id, course_id, section)
);
CREATE INDEX IF NOT EXISTS idx_students_course ON students (spreadsheet_id, course_id, section, order_num);

-- ----------------------------------------------------------------------------
-- TAB 3: sessions (lib/sheets.ts — A:Z = 26 columns)
-- gps_enabled stores the exact sheet cell value: 'TRUE' | 'FALSE' | 'RECORD'
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sessions (
  spreadsheet_id    TEXT NOT NULL,
  session_id        TEXT NOT NULL,
  course_id         TEXT NOT NULL,
  section           TEXT NOT NULL,
  period            TEXT NOT NULL DEFAULT '',
  date              TEXT NOT NULL DEFAULT '',
  otp               TEXT NOT NULL DEFAULT '',
  lat               REAL NOT NULL DEFAULT 0,
  lng               REAL NOT NULL DEFAULT 0,
  radius_m          INTEGER NOT NULL DEFAULT 0,
  late_after_min    INTEGER NOT NULL DEFAULT 0,
  otp_expire_min    INTEGER NOT NULL DEFAULT 0,
  opened_at         TEXT NOT NULL DEFAULT '',
  closed_at         TEXT NOT NULL DEFAULT '',
  week_number       INTEGER,
  week_label        TEXT NOT NULL DEFAULT '',
  is_past_session   INTEGER NOT NULL DEFAULT 0,
  period_count      INTEGER NOT NULL DEFAULT 1,
  period_end        INTEGER,
  check_in_mode     TEXT NOT NULL DEFAULT '',
  linked_session_id TEXT NOT NULL DEFAULT '',
  part_number       INTEGER,
  late_enabled      INTEGER NOT NULL DEFAULT 1,
  start_time        TEXT NOT NULL DEFAULT '',
  end_time          TEXT NOT NULL DEFAULT '',
  gps_enabled       TEXT NOT NULL DEFAULT 'TRUE',
  otp_enabled       INTEGER NOT NULL DEFAULT 1,
  synced_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  source_rev     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (spreadsheet_id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_sessions_course_date ON sessions (spreadsheet_id, course_id, section, date);

-- ----------------------------------------------------------------------------
-- TAB 4: attendance (lib/sheets.ts — A:Z = 26 columns)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS attendance (
  spreadsheet_id         TEXT NOT NULL,
  attendance_id          TEXT NOT NULL,
  session_id             TEXT NOT NULL,
  course_id              TEXT NOT NULL,
  student_id             TEXT NOT NULL,
  firstname              TEXT NOT NULL DEFAULT '',
  lastname               TEXT NOT NULL DEFAULT '',
  status                 TEXT NOT NULL DEFAULT 'absent',
  gps_pass               INTEGER NOT NULL DEFAULT 0,
  distance_m             REAL NOT NULL DEFAULT 0,
  checked_at             TEXT NOT NULL DEFAULT '',
  overridden             INTEGER NOT NULL DEFAULT 0,
  overridden_at          TEXT NOT NULL DEFAULT '',
  device_fingerprint     TEXT NOT NULL DEFAULT '',
  edited_at              TEXT NOT NULL DEFAULT '',
  edited_from            TEXT NOT NULL DEFAULT '',
  edited_to              TEXT NOT NULL DEFAULT '',
  edit_note              TEXT NOT NULL DEFAULT '',
  is_manual_entry        INTEGER NOT NULL DEFAULT 0,
  flagged                INTEGER NOT NULL DEFAULT 0,
  flagged_at             TEXT NOT NULL DEFAULT '',
  action_taken           TEXT NOT NULL DEFAULT '',
  action_taken_at        TEXT NOT NULL DEFAULT '',
  device_fingerprint_gpu TEXT NOT NULL DEFAULT '',
  ip_address             TEXT NOT NULL DEFAULT '',
  lat                    REAL,
  lng                    REAL,
  synced_at              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  source_rev     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (spreadsheet_id, attendance_id)
);
CREATE INDEX IF NOT EXISTS idx_attendance_session_student ON attendance (spreadsheet_id, session_id, student_id);
CREATE INDEX IF NOT EXISTS idx_attendance_course_student  ON attendance (spreadsheet_id, course_id, student_id);
CREATE INDEX IF NOT EXISTS idx_attendance_checked_at      ON attendance (spreadsheet_id, checked_at);

-- ----------------------------------------------------------------------------
-- TAB 5: semester_config (lib/sheets.ts — A:R = 18 columns)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS semester_config (
  spreadsheet_id       TEXT NOT NULL,
  course_id            TEXT NOT NULL,
  section              TEXT NOT NULL,
  semester_start       TEXT NOT NULL DEFAULT '',
  total_weeks          INTEGER NOT NULL DEFAULT 15,
  teaching_schedule    TEXT NOT NULL DEFAULT '[]',
  default_gps_radius   INTEGER NOT NULL DEFAULT 200,
  default_otp_min      INTEGER NOT NULL DEFAULT 15,
  default_late_min     INTEGER NOT NULL DEFAULT 15,
  attendance_threshold INTEGER NOT NULL DEFAULT 80,
  created_at           TEXT NOT NULL DEFAULT '',
  updated_at           TEXT NOT NULL DEFAULT '',
  auto_open_enabled    INTEGER NOT NULL DEFAULT 0,
  default_lat          REAL,
  default_lng          REAL,
  auto_open_lead_min   INTEGER NOT NULL DEFAULT 0,
  otp_enabled          INTEGER NOT NULL DEFAULT 1,
  gps_mode             TEXT NOT NULL DEFAULT 'enforce',
  late_enabled         INTEGER NOT NULL DEFAULT 1,
  synced_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  source_rev     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (spreadsheet_id, course_id, section)
);

-- ----------------------------------------------------------------------------
-- TAB 6: academic_calendar (lib/sheets.ts — A:E = 5 columns)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS academic_calendar (
  spreadsheet_id TEXT NOT NULL,
  id             TEXT NOT NULL,
  start_date     TEXT NOT NULL,
  end_date       TEXT NOT NULL,
  label          TEXT NOT NULL DEFAULT '',
  created_at     TEXT NOT NULL DEFAULT '',
  synced_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  source_rev     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (spreadsheet_id, id)
);

-- ----------------------------------------------------------------------------
-- TAB 7: audit_log (lib/sheets.ts — A:I = 9 columns)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS audit_log (
  spreadsheet_id TEXT NOT NULL,
  log_id         TEXT NOT NULL,
  timestamp      TEXT NOT NULL,
  action         TEXT NOT NULL,
  entity_type    TEXT NOT NULL,
  entity_id      TEXT NOT NULL,
  changed_from   TEXT NOT NULL DEFAULT '{}',
  changed_to     TEXT NOT NULL DEFAULT '{}',
  note           TEXT NOT NULL DEFAULT '',
  actor          TEXT NOT NULL DEFAULT '',
  synced_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  source_rev     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (spreadsheet_id, log_id)
);
CREATE INDEX IF NOT EXISTS idx_audit_log_time ON audit_log (spreadsheet_id, timestamp DESC);
