// db/sync.js — keeps the local SQLite db and a Firestore mirror in step.
//
// The shape of the thing: SQLite stays the database. Every read the API
// serves still comes out of SQLite, at SQLite speed, and the backend runs
// perfectly well with the network unplugged. Firestore is a *mirror* that
// sits alongside it, so that a second computer which clones this repo —
// where db/wildfire.db is gitignored and therefore absent — fills its empty
// database from the cloud on first boot and then keeps receiving new
// readings live.
//
// Both directions are idempotent, which is what makes running several
// machines against one project safe:
//
//   push   local row -> Firestore doc, keyed by the row's `uid`
//   pull   Firestore doc -> INSERT OR IGNORE on that same `uid`
//
// So a row making the round trip back to the machine that wrote it is a
// no-op rather than a duplicate, and the two directions cannot chase each
// other in a loop. `id` is deliberately never mirrored: it is a local
// AUTOINCREMENT and means something different on every machine.

const { firestore, enabled } = require('./firebase');
const db = require('./index');

// Only loaded when there are credentials, so a local-only install never
// pays for (or needs) the Firebase SDK at runtime. Modular entry point:
// firebase-admin v13+ dropped the `admin.firestore.FieldValue` namespace.
const { FieldValue } = enabled ? require('firebase-admin/firestore') : {};
const serverTimestamp = () => FieldValue.serverTimestamp();

const READINGS = 'readings';
const NODES = 'nodes';

// How often to retry rows that failed to push (or were written while
// offline). Cheap: it's a single indexed SQLite query that almost always
// comes back empty.
const FLUSH_INTERVAL_MS = 60_000;

// Firestore writes are capped at 500 operations per batch.
const BATCH_LIMIT = 450;

// Columns that travel to the cloud. `id` and `cloud_synced` are local
// bookkeeping and stay behind.
const MIRRORED_FIELDS = [
  'uid', 'node_id', 'timestamp', 'lat', 'lng', 'altitude',
  'temperature', 'humidity', 'pressure', 'iaq', 'battery_pct', 'source',
];

let started = false;
let flushTimer = null;

// --- cursor bookkeeping ----------------------------------------------

function getCursor(key) {
  const row = db.prepare('SELECT value FROM sync_state WHERE key = ?').get(key);
  const ms = row ? Number(row.value) : 0;
  return Number.isFinite(ms) ? ms : 0;
}

function setCursor(key, ms) {
  if (!Number.isFinite(ms) || ms <= getCursor(key)) return;
  db.prepare(
    'INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, String(ms));
}

// --- push: local -> Firestore ----------------------------------------

function toDoc(row) {
  const doc = {};
  for (const field of MIRRORED_FIELDS) {
    doc[field] = row[field] === undefined ? null : row[field];
  }
  // Server-assigned so that every machine's clock disagreeing doesn't
  // corrupt the pull cursor. This is the field the cursor tracks.
  doc.updated_at = serverTimestamp();
  return doc;
}

const markSynced = () => db.prepare('UPDATE readings SET cloud_synced = 1 WHERE uid = ?');

/**
 * Mirror one reading upward. Fire-and-forget by design: the HTTP response
 * to the sensor/gateway must not wait on a round trip to Google, and must
 * not fail because that round trip failed. A push that doesn't land just
 * leaves cloud_synced = 0 for the next flush to pick up.
 */
function pushReading(row) {
  if (!enabled || !row || !row.uid) return;
  firestore
    .collection(READINGS)
    .doc(row.uid)
    .set(toDoc(row))
    .then(() => markSynced().run(row.uid))
    .catch((err) => console.warn(`[sync] push reading ${row.uid} failed (will retry): ${err.message}`));
}

/** Mirror a node's identity/label row. Keyed by node_id, which is already global. */
function pushNode(node) {
  if (!enabled || !node || !node.node_id) return;
  firestore
    .collection(NODES)
    .doc(node.node_id)
    .set(
      {
        node_id: node.node_id,
        label: node.label ?? null,
        installed_at: node.installed_at ?? null,
        updated_at: serverTimestamp(),
      },
      { merge: true }
    )
    .catch((err) => console.warn(`[sync] push node ${node.node_id} failed: ${err.message}`));
}

/** Propagate a local delete to the mirror, so it doesn't come straight back on the next pull. */
function deleteReading(uid) {
  if (!enabled || !uid) return;
  firestore
    .collection(READINGS)
    .doc(uid)
    .delete()
    .catch((err) => console.warn(`[sync] delete ${uid} failed: ${err.message}`));
}

/** Push everything still marked unsynced, oldest first, in batches. */
async function flushPending() {
  if (!enabled) return 0;

  const pending = db
    .prepare('SELECT * FROM readings WHERE cloud_synced = 0 ORDER BY id LIMIT ?')
    .all(BATCH_LIMIT);
  if (pending.length === 0) return 0;

  const batch = firestore.batch();
  for (const row of pending) {
    batch.set(firestore.collection(READINGS).doc(row.uid), toDoc(row));
  }

  try {
    await batch.commit();
  } catch (err) {
    console.warn(`[sync] batch push of ${pending.length} reading(s) failed (will retry): ${err.message}`);
    return 0;
  }

  const mark = markSynced();
  db.transaction((rows) => {
    for (const row of rows) mark.run(row.uid);
  })(pending);

  console.log(`[sync] pushed ${pending.length} reading(s) to Firestore`);

  // More waiting? Keep going rather than sleeping a whole interval —
  // this is the path that uploads a pre-existing db on first connect.
  if (pending.length === BATCH_LIMIT) return pending.length + (await flushPending());
  return pending.length;
}

// --- pull: Firestore -> local ----------------------------------------

const insertPulledReading = () =>
  db.prepare(`
    INSERT OR IGNORE INTO readings
      (uid, node_id, timestamp, lat, lng, altitude, temperature, humidity,
       pressure, iaq, battery_pct, source, cloud_synced)
    VALUES
      (@uid, @node_id, @timestamp, @lat, @lng, @altitude, @temperature, @humidity,
       @pressure, @iaq, @battery_pct, @source, 1)
  `);

function applyReadingChanges(changes) {
  const insert = insertPulledReading();
  const remove = db.prepare('DELETE FROM readings WHERE uid = ?');
  let added = 0;
  let deleted = 0;
  let newestMs = 0;

  db.transaction(() => {
    for (const change of changes) {
      const data = change.doc.data();
      const uid = data.uid || change.doc.id;

      const ts = data.updated_at;
      if (ts && typeof ts.toMillis === 'function') {
        newestMs = Math.max(newestMs, ts.toMillis());
      }

      if (change.type === 'removed') {
        deleted += remove.run(uid).changes;
        continue;
      }

      // A document missing the fields that are NOT NULL locally can't be
      // stored — skip it rather than letting one malformed doc abort the
      // whole transaction and stall the cursor.
      if (!data.node_id || typeof data.lat !== 'number' || typeof data.lng !== 'number') {
        console.warn(`[sync] skipping malformed remote reading ${change.doc.id}`);
        continue;
      }

      added += insert.run({
        uid,
        node_id: data.node_id,
        timestamp: data.timestamp || new Date().toISOString(),
        lat: data.lat,
        lng: data.lng,
        altitude: data.altitude ?? null,
        temperature: data.temperature ?? null,
        humidity: data.humidity ?? null,
        pressure: data.pressure ?? null,
        iaq: data.iaq ?? null,
        battery_pct: data.battery_pct ?? null,
        source: data.source || 'manual',
      }).changes;
    }
  })();

  if (newestMs) setCursor('readings_cursor', newestMs);
  return { added, deleted };
}

function applyNodeChanges(changes) {
  const upsert = db.prepare(`
    INSERT INTO nodes (node_id, label, installed_at)
    VALUES (@node_id, @label, @installed_at)
    ON CONFLICT(node_id) DO UPDATE SET
      label        = COALESCE(excluded.label, nodes.label),
      installed_at = COALESCE(nodes.installed_at, excluded.installed_at)
  `);
  let newestMs = 0;

  db.transaction(() => {
    for (const change of changes) {
      if (change.type === 'removed') continue; // nodes are never auto-deleted
      const data = change.doc.data();
      const ts = data.updated_at;
      if (ts && typeof ts.toMillis === 'function') newestMs = Math.max(newestMs, ts.toMillis());
      upsert.run({
        node_id: data.node_id || change.doc.id,
        label: data.label ?? null,
        installed_at: data.installed_at ?? null,
      });
    }
  })();

  if (newestMs) setCursor('nodes_cursor', newestMs);
}

/**
 * One listener does both the catch-up and the live feed. The query is
 * "everything touched after the cursor we last persisted", so the first
 * snapshot *is* the backlog — on a fresh clone the cursor is 0 and that
 * backlog is the entire history — and every snapshot after it is a live
 * change from another machine. Because updated_at only ever moves
 * forward, a document never falls back out of the query, so a 'removed'
 * change really is a deletion and not a document sliding past a filter.
 */
function listen(collection, cursorKey, apply, label) {
  const since = new Date(getCursor(cursorKey));
  return firestore
    .collection(collection)
    .where('updated_at', '>', since)
    .onSnapshot(
      (snapshot) => {
        const changes = snapshot.docChanges();
        if (changes.length === 0) return;
        const result = apply(changes) || {};
        const added = result.added ?? changes.length;
        const parts = [];
        if (added) parts.push(`pulled ${added} ${label}`);
        if (result.deleted) parts.push(`removed ${result.deleted} ${label}`);
        if (parts.length) console.log(`[sync] ${parts.join(', ')}`);
      },
      (err) => console.warn(`[sync] ${label} listener error: ${err.message}`)
    );
}

// --- lifecycle --------------------------------------------------------

/**
 * Called once at boot. Safe to call when Firebase isn't configured — it
 * logs and returns, leaving a plain local-only backend.
 */
function start() {
  if (!enabled || started) return;
  started = true;

  listen(READINGS, 'readings_cursor', applyReadingChanges, 'reading(s)');
  listen(NODES, 'nodes_cursor', applyNodeChanges, 'node(s)');

  flushPending().catch((err) => console.warn(`[sync] initial flush failed: ${err.message}`));
  flushTimer = setInterval(() => {
    flushPending().catch(() => {});
  }, FLUSH_INTERVAL_MS);
  flushTimer.unref?.();
}

function status() {
  const pending = db.prepare('SELECT COUNT(*) AS n FROM readings WHERE cloud_synced = 0').get().n;
  const total = db.prepare('SELECT COUNT(*) AS n FROM readings').get().n;
  return {
    enabled,
    running: started,
    readings_total: total,
    readings_pending_upload: pending,
    readings_cursor: getCursor('readings_cursor') || null,
  };
}

module.exports = { start, status, pushReading, pushNode, deleteReading, flushPending };
