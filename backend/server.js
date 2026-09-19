// server.js — Express app entrypoint

const express = require('express');
const cors = require('cors');
require('./db'); // ensures schema is created on boot
const sync = require('./db/sync'); // optional Firestore mirror — no-op without credentials
const readingsRouter = require('./routes/readings');
const riskRouter = require('./routes/risk');
const globalRouter = require('./routes/global');

const app = express();
const PORT = process.env.PORT || 4000;

app.use(cors());
app.use(express.json());

app.get('/api/health', (req, res) => res.json({ ok: true }));

app.use('/api', readingsRouter);
app.use('/api', riskRouter);
app.use('/api', globalRouter);

// Fallback 404 for unknown API routes
app.use('/api', (req, res) => res.status(404).json({ error: 'not found' }));

app.listen(PORT, () => {
  console.log(`Wildfire backend listening on http://localhost:${PORT}`);
  // Started after the server is up so a slow or unreachable Firestore
  // never delays the API becoming available — the app is usable from
  // local data while the mirror is still catching up behind it.
  sync.start();
});
