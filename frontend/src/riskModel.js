// riskModel.js — runs the trained fire-risk model (backend/ml/train.py ->
// model.json, served at GET /api/risk/model) entirely client-side.
//
// This used to be a backend computation keyed on each node's own latest
// reading (backend/risk/mlModel.js, now removed). It's ported here because
// risk is now computed over the *interpolated* temperature/humidity/
// pressure/iaq field (InterpolatedFieldLayer.jsx), the same way
// every other heatmap layer already blends readings across nodes — so a
// hot pocket from one node overlapping a smoke pocket from its neighbor
// can register as elevated risk in the space between them, not just at a
// single node's marker. That blending has to run per-pixel in the browser,
// so the model needs to live here rather than behind a per-node API call.
//
// Marker popups (NodeMarkersLayer.jsx, via App.jsx's nodesWithRisk) use
// the same function, just evaluated on one node's own reading — which,
// because of the interpolated layer's snap-to-node-at-close-range
// behavior, gives an identical number to what that node's exact map
// position shows.

import { normalizeValue, freshnessStatus } from './constants';

function sigmoid(z) {
  return 1 / (1 + Math.exp(-z));
}

// Each tree contributes a raw (pre-sigmoid) additive score — this is a
// gradient-boosted ensemble (see backend/ml/train.py), not a random forest
// of independent voters.
function walkTree(node, features) {
  while (node.leaf === undefined) {
    node = features[node.feature] <= node.threshold ? node.left : node.right;
  }
  return node.leaf;
}

// features: array of already-normalized (0-1) values, in model.feature_order
// order. Exported separately from predictFireRisk so InterpolatedFieldLayer
// can feed it IDW-blended values straight from the pixel loop, not just a
// single reading.
export function predictFromNormalized(model, features) {
  const rawScore =
    model.baseline_prediction + model.trees.reduce((sum, tree) => sum + walkTree(tree, features), 0);
  return sigmoid(rawScore);
}

// reading: { temperature, humidity, pressure, iaq }, any may be
// missing. Missing fields are imputed at 0.5 (the midpoint of this
// project's fixed range for that field) — a neutral guess, not a claim
// about the actual reading; callers must reflect missingFields.length in
// the assessment's confidence (see computeConfidence below) rather than
// treat an imputed input as real.
export function predictFireRisk(model, reading) {
  const missingFields = [];
  const features = model.feature_order.map((key) => {
    const value = reading[key];
    if (value == null) {
      missingFields.push(key);
      return 0.5;
    }
    return normalizeValue(key, value);
  });
  return { probability: predictFromNormalized(model, features), missingFields };
}

// low/medium/high, from how many of the 4 inputs were actually present
// (vs. imputed above) and how recent the reading is. Reuses the same
// fresh/aging/stale bands as the node-health dot (constants.js) rather
// than a second set of thresholds.
export function computeConfidence({ missingFieldCount, timestamp, nowMs }) {
  let points = 0;

  if (missingFieldCount === 0) points += 2;
  else if (missingFieldCount <= 1) points += 1;

  const status = freshnessStatus(timestamp, nowMs);
  if (status === 'fresh') points += 2;
  else if (status === 'aging') points += 1;

  if (points >= 3) return 'high';
  if (points >= 2) return 'medium';
  return 'low';
}
