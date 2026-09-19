# Fire-risk model training

Trains the gradient-boosted-tree model that predicts fire risk from the
network's four actual sensor measurements — temperature, humidity,
pressure, iaq — replacing the old fixed-weight fire-danger heuristic +
gas-anomaly z-score.

Inference runs entirely client-side, in `frontend/src/riskModel.js`, over
the *interpolated* field spanning all nodes (see `ARCHITECTURE.md` section
5.5) — not as a per-node backend computation. The backend's only role is
serving this script's output, `../risk/model.json`, as static JSON via
`GET /api/risk/model` (`backend/routes/risk.js`).

## Data

`data/smoke_detection_iot.csv` — the IoT Smoke Detection dataset (62,630
one-second samples from a real temperature/humidity/pressure/gas/
particulate sensor rig, run through both normal conditions and controlled
fire/smoke/steam sources; label is a binary fire alarm trigger). Mirrored
from Kaggle via
[dakShh/smoke-detection-dataset](https://github.com/dakShh/smoke-detection-dataset).
Original: [deepcontractor/smoke-detection-dataset on Kaggle](https://www.kaggle.com/datasets/deepcontractor/smoke-detection-dataset).

## Retraining

```bash
pip3 install -r requirements.txt
python3 train.py
```

Writes `../risk/model.json` (checked in — `routes/risk.js` serves it
directly, no training step happens at request time or app boot).

## How the four fields map to the dataset's columns, and why

| Our field | Dataset column | Why |
|---|---|---|
| `temperature` | `Temperature[C]` | same unit, direct |
| `humidity` | `Humidity[%]` | same unit, direct |
| `pressure` | `Pressure[hPa]` | same unit, but see scale-mismatch note below |
| `iaq` | `Raw Ethanol` | see note below |

**Gas channel:** the dataset's sensor isn't a BME680, so there's no IAQ
column. `Raw Ethanol` was picked over `TVOC`/`eCO2` because it's a *raw*
sensor-conductance-style reading, not an already-computed index — like our
old raw gas_resistance was, before the switch to the BSEC2-computed IAQ
value the firmware now reports directly. `Raw Ethanol` drops when VOCs are
present (confirmed by a correlation check in `train.py`: `Raw Ethanol` vs
`Fire Alarm` is negative, i.e. lower raw reading → higher fire likelihood),
the *opposite* polarity of `iaq` (higher index → dirtier air). `OUR_RANGES`
in `train.py` lists `iaq`'s range reversed, `(500, 0)`, specifically so
`normalizeValue` flips it back to the same "high = clean" direction
`Raw Ethanol` already has — see the module docstring in `train.py` and the
`iaq` field in `constants.js` for the mechanics.

**Scale mismatch (pressure and gas):** the training rig's `Pressure` sits
in a tight 930-940 hPa indoor band and `Raw Ethanol` in 15k-21k raw
counts — neither overlaps this project's fixed field ranges (`pressure`:
970-1050 hPa, `iaq`: 0-500, from `frontend/src/constants.js`
`MEASUREMENT_FIELDS`). Feeding live readings straight into trees split on
the training rig's numbers would push every real reading outside the
learned range. Instead **every feature is rescaled to a 0-1 "where does
this sit in this sensor's own normal operating band" fraction** before
training or inference: the training side uses the dataset's own 1st/99th
percentile per column (`train_range()` in `train.py`), the live side uses
this project's fixed ranges (`our_ranges` in `model.json`, kept in sync
with `constants.js` by hand). This is a pragmatic bridge between two
different sensor deployments, not a claim they're physically equivalent —
same spirit as this codebase's other documented approximations (IDW
instead of kriging, a heuristic instead of real FWI).

## Why gradient-boosted trees with monotonic constraints, not a plain forest

The first cut trained an unconstrained random forest and hit 0.999 held-out
AUC — but `Pressure[hPa]` alone soaked up ~50% of its feature importance
despite sitting in a near-constant band in the source data, a strong sign
it was acting as a stand-in for *which recording session* a row came from
(fire-test vs. normal-condition runs were evidently logged at different
times) rather than a real physical relationship. Spot-checking hand-built
scenarios confirmed the model was actually broken: an unambiguous "hot,
bone-dry, heavy smoke" input scored **0% risk** at one pressure value, and
nudging *only* pressure swung the same reading between 8.6% and 90%.
Unconstrained trees are free to exploit whatever split happens to separate
classes in the training set, confound or not.

The fix is `monotonic_cst` on a `HistGradientBoostingClassifier`: it forces
the model to only learn relationships consistent with known fire physics
in each feature's own direction — hotter → more risk, drier (lower
humidity) → more risk, less VOC-scrubbed air (higher iaq) → more risk, and
higher pressure → more risk (a stable high-pressure ridge
bringing hot, dry, stagnant air is standard wildfire-weather intuition,
independent of this dataset's session artifact). This trades away some
held-out AUC (0.999 → ~0.94) for a model that can no longer produce a
paradoxical answer like the one above — worth it, since a metric that's
high because the model learned a session artifact isn't measuring what the
risk score claims to convey. Re-evaluate the constraint directions (and
whether they're still needed) once real field data with genuine
weather-driven pressure variation is available.

## Format of `model.json`

```
{
  version, type: "gradient_boosted_trees",
  feature_order: [4 field names, in tree-index order],
  our_ranges: { field: [lo, hi] },   // this project's fixed ranges
  train_ranges: { field: [lo, hi] }, // dataset's 1st/99th percentile
  monotonic_cst: [4 ints, +1/-1, matching feature_order],
  baseline_prediction,               // log-odds intercept
  held_out_auc, held_out_accuracy,
  trees: [ { feature, threshold, left, right } | { leaf: raw_score }, ... ]
}
```

`frontend/src/riskModel.js` sums each tree's raw (pre-sigmoid) leaf
contribution plus `baseline_prediction`, then applies a sigmoid — plain
JS, no ML runtime dependency anywhere in the stack. It's called two ways:
once per node (on that node's own reading, for marker popups) and once
per grid cell in `InterpolatedFieldLayer.jsx` (on IDW-blended readings
across the whole network, for the Fire Risk map layer) — see
`ARCHITECTURE.md` section 5.5 for why those give different numbers away
from a node's own location.
