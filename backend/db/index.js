// db/index.js — SQLite connection + schema init.
//
// Required as `require('../db')` from anywhere in the backend: this is the
// folder's entry point, so the move into db/ didn't change a single call
// site. Swap this file out for a Postgres/TimescaleDB client later; every
// other file in the backend only calls the exported query helpers below,
// so the migration is contained to this one module (see plan section 7).

const Database = require('better-sqlite3');
const path = require('path');

// Overridable so a test run (or a second instance on one machine) can
// point at its own file instead of the real one.
const DB_PATH = process.env.WILDFIRE_DB_PATH || path.join(__dirname, 'wildfire.db');
const db = new Database(DB_PATH);

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS readings (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    uid            TEXT,                 -- globally unique id; the Firestore doc id. See sync.js.
    node_id        TEXT NOT NULL,
    timestamp      TEXT NOT NULL,        -- ISO 8601, e.g. "2026-08-22T14:03:00Z"
    lat            REAL NOT NULL,
    lng            REAL NOT NULL,
    altitude       REAL,
    temperature    REAL,                 -- degrees C
    humidity       REAL,                 -- %RH
    pressure       REAL,                 -- hPa
    iaq            REAL,                 -- BME680/BSEC2 air quality index, 0-500, lower = cleaner
    battery_pct    REAL,
    source         TEXT DEFAULT 'manual', -- 'manual' | 'gateway'
    cloud_synced   INTEGER NOT NULL DEFAULT 0  -- 0 until Firestore has it. See sync.js.
  );

  CREATE INDEX IF NOT EXISTS idx_readings_node_ts ON readings (node_id, timestamp);

  CREATE TABLE IF NOT EXISTS nodes (
    node_id      TEXT PRIMARY KEY,
    label        TEXT,
    installed_at TEXT
  );

  -- Bookkeeping for the Firestore mirror (sync.js). One row per key:
  --   'readings_cursor' / 'nodes_cursor' — the newest server-side
  --   updated_at we have already pulled down, so a restart resumes
  --   instead of re-reading the whole collection.
  CREATE TABLE IF NOT EXISTS sync_state (
    key   TEXT PRIMARY KEY,
    value TEXT
  );
`);

// --- uid backfill -----------------------------------------------------
// `id` is a per-machine AUTOINCREMENT, so it collides the moment two
// computers write to the same cloud mirror: their row 41s are different
// readings. `uid` is the machine-independent identity — it is the
// Firestore document id, and what makes a pull idempotent. Rows created
// before the mirror existed get one here, once.
const readingCols = db.prepare('PRAGMA table_info(readings)').all();
if (!readingCols.some((col) => col.name === 'uid')) {
  db.exec('ALTER TABLE readings ADD COLUMN uid TEXT');
}

// 0 = written locally but not yet accepted by Firestore. Set on every
// local insert and cleared once the push succeeds, so a reading taken
// with no internet (the whole point of a field gateway) is not lost —
// sync.js flushes the backlog when the connection returns.
if (!readingCols.some((col) => col.name === 'cloud_synced')) {
  db.exec('ALTER TABLE readings ADD COLUMN cloud_synced INTEGER NOT NULL DEFAULT 0');
}

const { randomUUID } = require('crypto');
const missingUid = db.prepare('SELECT id FROM readings WHERE uid IS NULL').all();
if (missingUid.length > 0) {
  const setUid = db.prepare('UPDATE readings SET uid = ? WHERE id = ?');
  db.transaction((rows) => {
    for (const row of rows) setUid.run(randomUUID(), row.id);
  })(missingUid);
  console.log(`[db] backfilled uid on ${missingUid.length} pre-existing reading(s)`);
}

// Enforced as an index rather than a column constraint because SQLite's
// ALTER TABLE ADD COLUMN cannot add UNIQUE, and this has to work on the
// already-populated db files that predate the mirror.
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_readings_uid ON readings (uid)');

// Migrates a pre-existing db file created before the gas_resistance (ohms)
// -> iaq (BSEC2 index) switch. CREATE TABLE IF NOT EXISTS above never runs
// against an already-created table, so this is the only path that renames
// the column on a db that predates the change.
const hasOldColumn = db
  .prepare('PRAGMA table_info(readings)')
  .all()
  .some((col) => col.name === 'gas_resistance');
if (hasOldColumn) {
  db.exec('ALTER TABLE readings RENAME COLUMN gas_resistance TO iaq');
}

// No risk_assessments table: fire risk is computed client-side from
// whatever `readings` already holds (frontend/src/riskModel.js), not
// persisted server-side. See routes/risk.js.

module.exports = db;
