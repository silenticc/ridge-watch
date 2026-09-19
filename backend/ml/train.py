#!/usr/bin/env python3
"""Trains the wildfire fire-risk model and exports it to backend/risk/model.json.

Replaces the old fixed-weight fire-danger heuristic + gas-anomaly z-score
(risk/fireDanger.js, risk/anomaly.js) with a single model over the network's
four actual sensor measurements: temperature, humidity, pressure, and iaq
(BME680/BSEC2 air quality index, 0-500, higher = more polluted air).

Training data: the IoT Smoke Detection dataset (62,630 rows, one sample
per second from a real gas/particulate/temp/humidity/pressure sensor rig
run through both normal conditions and controlled fire/smoke/steam
sources), mirrored from Kaggle at
https://github.com/dakShh/smoke-detection-dataset (data/smoke_detection_iot.csv).
Original source: https://www.kaggle.com/datasets/deepcontractor/smoke-detection-dataset

Feature bridge: the dataset's sensor rig is not a BME680 and its raw units
don't match ours (e.g. its Pressure column sits in a tight 930-940 hPa band
from one indoor session; ours is fixed to 970-1050 hPa network-wide; its gas
channel is "Raw Ethanol" ADC counts in the 15k-21k range, ours is the
BME680/BSEC2 IAQ index, 0-500). Feeding raw values straight across would put
every live reading outside the tree splits' learned range. Instead, both
sides are rescaled to a 0-1 "where does this reading sit in this sensor's
own normal operating band" fraction before training/inference: training uses
the dataset's own 1st/99th percentile per column, inference uses this
project's fixed MEASUREMENT_FIELDS ranges (frontend/src/constants.js -- kept
in sync by hand, see OUR_RANGES below).

Raw Ethanol was picked over TVOC/eCO2 as the gas proxy because it's a raw
sensor-conductance-like reading that drops when VOCs are present (see the
correlation check below), unlike TVOC/eCO2 which are already-computed
concentration estimates. Its polarity (high count = clean air) is the *opposite* of our live iaq
field (high index = polluted air). OUR_RANGES below deliberately lists
iaq's range reversed, (500, 0) not (0, 500), to document that: it must match
frontend/src/constants.js's iaq field, whose normalizeValue (an ascending
min/max fraction, same shape as this script's own normalize() below) is what
actually applies the flip at inference time -- fed a reversed range, it
turns a live iaq reading into the same "high = clean" fraction Raw Ethanol's
own (unreversed, ascending) percentile normalization already produces here
at training time. Neither normalize() call needs a special-cased inversion;
the reversed range alone does it.

Why monotonic constraints: an unconstrained model (first cut of this
script, no longer here) hit 0.999 AUC but Pressure[hPa] soaked up ~50% of
its feature importance despite sitting in a near-constant 930-940 hPa band
in the source data -- a strong sign it was acting as a stand-in for *which
recording session* a row came from (fire-test vs. normal-condition runs
were evidently logged at different times) rather than a real physical
relationship. Spot-checking it against hand-built scenarios confirmed the
model was actually broken: an unambiguous "hot, bone-dry, heavy smoke"
input at pressure=1010hPa scored 0% risk, and nudging *only* pressure from
970 to 1050hPa swung the same hot/dry/smoky reading between 8.6% and 90%.
Unconstrained trees are free to exploit whatever split happens to separate
classes in the training set, confound or not.

The fix is monotonic constraints (`monotonic_cst`), which force the model
to only learn relationships consistent with known fire physics in each
feature's own direction, regardless of what spurious pattern the data
would otherwise reward: hotter -> more risk, drier (lower humidity) ->
more risk, less VOC-scrubbed air (lower iaq-derived cleanliness fraction,
i.e. a higher/more-polluted iaq reading) -> more risk, and
higher pressure -> more risk (a stable high-pressure ridge bringing hot,
dry, stagnant air is a standard wildfire-weather signal independent of
this dataset). This trades away some held-out AUC (0.999 -> ~0.94) for a
model that can no longer produce a paradoxical answer like the one above --
worth it, since a metric that's high because the model learned a session
artifact isn't actually measuring what the risk score claims to convey.

Run: pip3 install numpy pandas scikit-learn; python3 train.py
"""

import json
import os

import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.metrics import accuracy_score, roc_auc_score
from sklearn.model_selection import train_test_split

HERE = os.path.dirname(os.path.abspath(__file__))
DATA_PATH = os.path.join(HERE, "data", "smoke_detection_iot.csv")
OUT_PATH = os.path.join(HERE, "..", "risk", "model.json")

# This project's fixed operational ranges, MUST match
# frontend/src/constants.js MEASUREMENT_FIELDS exactly -- see note above.
OUR_RANGES = {
    "temperature": (0, 45),
    "humidity": (0, 100),
    "pressure": (970, 1050),
    # Reversed -- see the "Feature bridge" note above.
    "iaq": (500, 0),
}

# dataset column -> our feature name
DATASET_COLUMNS = {
    "temperature": "Temperature[C]",
    "humidity": "Humidity[%]",
    "pressure": "Pressure[hPa]",
    "iaq": "Raw Ethanol",
}

FEATURE_ORDER = ["temperature", "humidity", "pressure", "iaq"]

# +1 = risk increases as the (normalized) feature increases, -1 = decreases.
# See the module docstring for why each direction was picked.
MONOTONIC_CST = {
    "temperature": 1,
    "humidity": -1,
    "pressure": 1,
    "iaq": -1,
}


def train_range(series):
    # 1st/99th percentile, not min/max, so a handful of sensor-glitch
    # outliers in the training rig don't blow out the whole scale.
    lo, hi = np.percentile(series, [1, 99])
    return float(lo), float(hi)


def normalize(value, lo, hi):
    if hi == lo:
        return 0.0
    return float(np.clip((value - lo) / (hi - lo), 0.0, 1.0))


def export_tree(tree_predictor):
    """Walks a HistGradientBoostingClassifier tree's internal 'nodes'
    structured array into a nested {feature, threshold, left, right} /
    {leaf: raw_value} JSON structure the JS inference code
    (risk/mlModel.js) can walk without any sklearn/numpy dependency at
    runtime. Leaf values are the model's raw (pre-sigmoid) additive score
    contribution, matching TreePredictor.nodes['value']."""
    nodes = tree_predictor.nodes

    def walk(i):
        node = nodes[i]
        if node["is_leaf"]:
            return {"leaf": float(node["value"])}
        return {
            "feature": int(node["feature_idx"]),
            "threshold": float(node["num_threshold"]),
            "left": walk(int(node["left"])),
            "right": walk(int(node["right"])),
        }

    return walk(0)


def main():
    df = pd.read_csv(DATA_PATH, index_col=0)

    # Sanity-check the polarity assumption documented above before training.
    corr = df["Raw Ethanol"].corr(df["Fire Alarm"])
    print(f"Raw Ethanol vs Fire Alarm correlation: {corr:.3f} (expect negative -- "
          f"lower raw reading, i.e. more VOC, means higher fire likelihood)")
    assert corr < 0, "polarity assumption broke -- re-check the gas proxy column"

    train_ranges = {
        feat: train_range(df[col]) for feat, col in DATASET_COLUMNS.items()
    }
    print("Training-side ranges (1st-99th pct):", train_ranges)
    print("Live-side ranges (this project's fixed field ranges):", OUR_RANGES)

    X = np.column_stack([
        [normalize(v, *train_ranges[feat]) for v in df[DATASET_COLUMNS[feat]]]
        for feat in FEATURE_ORDER
    ])
    y = df["Fire Alarm"].values

    X_train, X_test, y_train, y_test = train_test_split(
        X, y, test_size=0.2, random_state=42, stratify=y
    )

    monotonic_cst = [MONOTONIC_CST[f] for f in FEATURE_ORDER]
    model = HistGradientBoostingClassifier(
        max_iter=100,
        max_depth=4,
        learning_rate=0.1,
        monotonic_cst=monotonic_cst,
        early_stopping=False,
        random_state=42,
    )
    model.fit(X_train, y_train)

    proba = model.predict_proba(X_test)[:, 1]
    auc = roc_auc_score(y_test, proba)
    acc = accuracy_score(y_test, model.predict(X_test))
    trees = [it[0] for it in model._predictors]  # binary classif: 1 tree/iteration
    total_nodes = sum(len(t.nodes) for t in trees)
    print(f"Held-out AUC: {auc:.4f}  Accuracy: {acc:.4f}  "
          f"({len(trees)} trees, {total_nodes} total nodes)")

    export = {
        "version": 2,
        "type": "gradient_boosted_trees",
        "feature_order": FEATURE_ORDER,
        "our_ranges": {k: list(v) for k, v in OUR_RANGES.items()},
        "train_ranges": {k: list(v) for k, v in train_ranges.items()},
        "monotonic_cst": monotonic_cst,
        "baseline_prediction": float(np.ravel(model._baseline_prediction)[0]),
        "held_out_auc": auc,
        "held_out_accuracy": acc,
        "trees": [export_tree(t) for t in trees],
    }

    os.makedirs(os.path.dirname(OUT_PATH), exist_ok=True)
    with open(OUT_PATH, "w") as f:
        json.dump(export, f)
    size_kb = os.path.getsize(OUT_PATH) / 1024
    print(f"Wrote {OUT_PATH} ({size_kb:.1f} KB)")


if __name__ == "__main__":
    main()
