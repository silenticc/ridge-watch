// routes/risk.js — GET /api/risk/model
//
// Risk used to be computed here, per node, from that node's own latest
// reading (risk/scorer.js + risk/mlModel.js, now removed). It's now
// computed client-side, over the *interpolated* temperature/humidity/
// pressure/iaq field spanning the whole network — see
// frontend/src/riskModel.js and InterpolatedFieldLayer.jsx for why: a hot,
// dry pocket from one node overlapping a smoky pocket from its neighbor
// should be able to register as risky in the space between them, which a
// per-node score can never show.
//
// This endpoint's only job now is handing the frontend the trained model
// definition (backend/ml/train.py -> risk/model.json) once, so both the
// per-node marker popups and the map's Fire Risk heatmap layer run
// inference from the same source of truth as the backend's training
// pipeline.

const express = require('express');
const model = require('../risk/model.json');

const router = express.Router();

router.get('/risk/model', (req, res) => {
  res.json(model);
});

module.exports = router;
