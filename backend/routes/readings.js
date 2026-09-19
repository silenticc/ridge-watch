// routes/readings.js — the 5-endpoint API contract from the plan (section 3)

const express = require('express');
const { randomUUID } = require('crypto');
const db = require('../db');
const sync = require('../db/sync');

const router = express.Router();

// Fields accepted on write. Everything except node_id/lat/lng is optional.
const WRITABLE_FIELDS = [
  'node_id', 'timestamp', 'lat', 'lng', 'altitude',
  'temperature', 'humidity', 'pressure', 'iaq',
  'battery_pct', 'source',
];

function isFiniteNumber(n) {
  return typeof n === 'number' && Number.isFinite(n);
}

// POST /api/readings — add one record
router.post('/readings', (req, res) => {
  const body = req.body || {};

  if (typeof body.node_id !== 'string' || body.node_id.trim() === '') {
    return res.status(400).json({ error: 'node_id is required' });
  }
  if (!isFiniteNumber(body.lat) || !isFiniteNumber(body.lng)) {
    return res.status(400).json({ error: 'lat and lng are required numbers' });
  }
  if (body.lat < -90 || body.lat > 90 || body.lng < -180 || body.lng > 180) {
    return res.status(400).json({ error: 'lat/lng out of range' });
  }

  const timestamp = body.timestamp || new Date().toISOString();
  // 'manual_test' is a distinct source from 'manual' so random-walked test
  // data (the frontend's "generate test data" button) is identifiable and
  // filterable separately from real manual entries, even though nothing
  // currently filters on it — client-side risk scoring (frontend/src/
  // riskModel.js) reads whatever each node's latest reading is regardless
  // of source.
  const VALID_SOURCES = ['manual', 'manual_test', 'gateway'];
  const source = VALID_SOURCES.includes(body.source) ? body.source : 'manual';

  const stmt = db.prepare(`
    INSERT INTO readings
      (uid, node_id, timestamp, lat, lng, altitude, temperature, humidity, pressure, iaq, battery_pct, source)
    VALUES
      (@uid, @node_id, @timestamp, @lat, @lng, @altitude, @temperature, @humidity, @pressure, @iaq, @battery_pct, @source)
  `);

  const params = {
    // Machine-independent identity, assigned here at the single point
    // where readings enter the system. It is the Firestore document id,
    // and what stops the cloud mirror duplicating a row that round-trips
    // back to the machine that wrote it. See sync.js.
    uid: randomUUID(),
    node_id: body.node_id.trim(),
    timestamp,
    lat: body.lat,
    lng: body.lng,
    altitude: isFiniteNumber(body.altitude) ? body.altitude : null,
    temperature: isFiniteNumber(body.temperature) ? body.temperature : null,
    humidity: isFiniteNumber(body.humidity) ? body.humidity : null,
    pressure: isFiniteNumber(body.pressure) ? body.pressure : null,
    iaq: isFiniteNumber(body.iaq) ? body.iaq : null,
    battery_pct: isFiniteNumber(body.battery_pct) ? body.battery_pct : null,
    source,
  };

  const info = stmt.run(params);

  // Upsert into nodes table so a label/install date can be tracked over time.
  db.prepare(`
    INSERT INTO nodes (node_id, installed_at)
    VALUES (?, ?)
    ON CONFLICT(node_id) DO NOTHING
  `).run(params.node_id, timestamp);

  const created = db.prepare('SELECT * FROM readings WHERE id = ?').get(info.lastInsertRowid);

  // Mirror upward without blocking the response: a gateway posting from a
  // ridge shouldn't wait on Google, and shouldn't see a 500 if the upload
  // fails. Failures leave cloud_synced = 0 and are retried by sync.js.
  sync.pushReading(created);
  sync.pushNode(db.prepare('SELECT * FROM nodes WHERE node_id = ?').get(params.node_id));

  res.status(201).json(created);
});

// GET /api/readings — full history, optionally filtered by node_id/from/to/source
router.get('/readings', (req, res) => {
  const { node_id, from, to, source } = req.query;

  let sql = 'SELECT * FROM readings WHERE 1=1';
  const params = [];

  if (node_id) {
    sql += ' AND node_id = ?';
    params.push(node_id);
  }
  if (from) {
    sql += ' AND timestamp >= ?';
    params.push(from);
  }
  if (to) {
    sql += ' AND timestamp <= ?';
    params.push(to);
  }
  if (source) {
    sql += ' AND source = ?';
    params.push(source);
  }
  sql += ' ORDER BY timestamp DESC';

  const rows = db.prepare(sql).all(...params);
  res.json(rows);
});

// GET /api/nodes/latest — one row per node, newest reading (drives the map).
// With `as_of` (ISO 8601), instead returns each node's newest reading at or
// before that instant — this is what powers the time-scrubber's playback,
// letting the map be rendered as it would have looked at any past moment
// rather than only the present.
router.get('/nodes/latest', (req, res) => {
  const { source, as_of: asOf } = req.query;

  const conditions = [];
  const params = [];
  if (source) {
    conditions.push('source = ?');
    params.push(source);
  }
  if (asOf) {
    conditions.push('timestamp <= ?');
    params.push(asOf);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const sql = `
    SELECT r.*
    FROM readings r
    INNER JOIN (
      SELECT node_id, MAX(timestamp) AS max_ts
      FROM readings
      ${where}
      GROUP BY node_id
    ) latest
      ON r.node_id = latest.node_id AND r.timestamp = latest.max_ts
    ORDER BY r.node_id
  `;

  const rows = db.prepare(sql).all(...params);
  res.json(rows);
});

// GET /api/readings/range — earliest/latest timestamp across all readings.
// Bounds the time-scrubber's slider without the frontend having to pull
// full history just to find its endpoints.
router.get('/readings/range', (req, res) => {
  const row = db.prepare('SELECT MIN(timestamp) AS min, MAX(timestamp) AS max FROM readings').get();
  res.json(row);
});

// GET /api/readings/:node_id — full history for one node
router.get('/readings/:node_id', (req, res) => {
  const rows = db.prepare(
    'SELECT * FROM readings WHERE node_id = ? ORDER BY timestamp DESC'
  ).all(req.params.node_id);
  res.json(rows);
});

// DELETE /api/readings/:id — delete a single record (e.g. bad test data)
router.delete('/readings/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    return res.status(400).json({ error: 'id must be an integer' });
  }
  // Read the uid before the row is gone — the delete has to reach the
  // mirror too, or the next pull would faithfully restore the row that
  // was just deleted.
  const doomed = db.prepare('SELECT uid FROM readings WHERE id = ?').get(id);
  const info = db.prepare('DELETE FROM readings WHERE id = ?').run(id);
  if (info.changes === 0) {
    return res.status(404).json({ error: 'not found' });
  }
  if (doomed) sync.deleteReading(doomed.uid);
  res.status(204).end();
});

// GET /api/sync/status — is the cloud mirror on, and is anything still
// waiting to upload? Handy when checking that a second machine actually
// came up connected rather than silently local-only.
router.get('/sync/status', (req, res) => res.json(sync.status()));

module.exports = router;
