import { useEffect, useRef } from 'react';
import { useMap } from 'react-leaflet';
import L from 'leaflet';
import { normalizeValue, colorAtT } from '../constants';
import { predictFromNormalized } from '../riskModel';

// Inverse-distance-weighted (IDW) interpolation, rasterized to a small
// canvas and dropped on the map as one lat/lng-anchored image. This is the
// technique the plan itself calls out as "the real thing" (section 8) —
// pulled forward into the prototype because the whole point of this layer
// is spotting local anomalies (a hot pocket, a humidity dip) against the
// surrounding area, which a heavily-blended average would hide.
//
// The key property of IDW: weight falls off with distance to the power
// `IDW_POWER`, so right at a node the field is essentially that node's own
// reading, and it only blends with neighbors as you move away from it.
// Higher power = tighter, more distinct spots around each node; lower
// power = smoother blending between them. This is still not true kriging
// (no accounting for spatial autocorrelation/variance), but unlike the
// previous Gaussian-blend version it actually preserves local extremes
// instead of washing them out into a single average color.
//
// The overlay is anchored to lat/lng bounds, so Leaflet reprojects it for
// free on pan/zoom — no need to redraw except when the data or field
// changes.
//
// The `risk_score` layer works differently from the others: instead of
// interpolating a single already-computed number per node, it interpolates
// the network's raw temperature/humidity/pressure/iaq fields —
// the same four values every other layer reads — and runs the trained
// model (riskModel.js) at *every grid cell*, not just at node locations.
// That's what makes a hot, dry pocket from one node overlapping a smoky
// pocket from its neighbor register as elevated risk in the space between
// them, even though neither node's own reading alone would score high.
// Interpolating a final risk number per node instead (the earlier
// approach) could only ever show risk exactly where a node already was.

const GRID = 140; // canvas resolution (cells per side); upscaled smoothly by the browser
const IDW_POWER = 2.4;
const SNAP_DISTANCE_KM = 0.05; // within ~50m of a node, just show its own value
const KM_PER_DEG_LAT = 111;

export default function InterpolatedFieldLayer({ nodes, field, riskModel }) {
  const map = useMap();
  const overlayRef = useRef(null);

  useEffect(() => {
    if (overlayRef.current) {
      map.removeLayer(overlayRef.current);
      overlayRef.current = null;
    }

    const isRisk = field === 'risk_score';
    if (isRisk && !riskModel) return undefined; // model hasn't loaded yet

    // Non-risk layers interpolate one normalized value per node. The risk
    // layer interpolates all four model input fields at once (same node
    // set, same distances/weights — only the accumulated values differ),
    // then evaluates the model on the blended result per pixel.
    const featureKeys = isRisk ? riskModel.feature_order : [field];

    const points = nodes
      .filter((n) => featureKeys.some((k) => n[k] != null && Number.isFinite(n[k])))
      .map((n) => ({
        lat: n.lat,
        lng: n.lng,
        // A field missing on this particular node is imputed at the
        // midpoint (0.5) rather than dropping the node — matches
        // riskModel.js's predictFireRisk so a node's marker popup and its
        // contribution to this layer never disagree on how a gap is
        // handled.
        values: featureKeys.map((k) => (n[k] != null ? normalizeValue(k, n[k]) : 0.5)),
      }));

    if (points.length === 0) return undefined;

    const lats = points.map((p) => p.lat);
    const lngs = points.map((p) => p.lng);
    let minLat = Math.min(...lats);
    let maxLat = Math.max(...lats);
    let minLng = Math.min(...lngs);
    let maxLng = Math.max(...lngs);

    // Pad the coverage area well beyond the outermost nodes so the field
    // reads as "covering the network" rather than stopping exactly at the
    // last sensor. Padding scales with the node spread, with a sane floor
    // for a single node or a tight cluster.
    const latSpan = maxLat - minLat;
    const lngSpan = maxLng - minLng;
    const padLat = Math.max(latSpan * 0.6, 0.035);
    const padLng = Math.max(lngSpan * 0.6, 0.035);
    minLat -= padLat;
    maxLat += padLat;
    minLng -= padLng;
    maxLng += padLng;

    const midLatRad = ((minLat + maxLat) / 2) * (Math.PI / 180);
    const kmPerDegLng = KM_PER_DEG_LAT * Math.cos(midLatRad);

    const canvas = document.createElement('canvas');
    canvas.width = GRID;
    canvas.height = GRID;
    const ctx = canvas.getContext('2d');
    const image = ctx.createImageData(GRID, GRID);

    // Soft fade only right at the outer edge of the padded box, so the
    // coverage area doesn't end in a hard rectangular cutoff — the actual
    // values in the interior are untouched by this.
    const EDGE_FADE_FRACTION = 0.12;
    function edgeFade(u, v) {
      const du = Math.min(u, 1 - u) / EDGE_FADE_FRACTION;
      const dv = Math.min(v, 1 - v) / EDGE_FADE_FRACTION;
      return Math.max(0, Math.min(1, du, dv));
    }

    const numFeatures = featureKeys.length;

    for (let row = 0; row < GRID; row++) {
      const rowT = row / (GRID - 1);
      const lat = maxLat - rowT * (maxLat - minLat);
      for (let col = 0; col < GRID; col++) {
        const colT = col / (GRID - 1);
        const lng = minLng + colT * (maxLng - minLng);

        // IDW: nearest node(s) dominate, so local highs/lows stay visible
        // instead of being pulled toward a global average. Weights depend
        // only on distance, so one pass over the points accumulates all
        // `numFeatures` weighted sums together.
        let weightSum = 0;
        const valueSums = new Array(numFeatures).fill(0);
        let snappedValues = null;

        for (const p of points) {
          const dLatKm = (lat - p.lat) * KM_PER_DEG_LAT;
          const dLngKm = (lng - p.lng) * kmPerDegLng;
          const distKm = Math.sqrt(dLatKm * dLatKm + dLngKm * dLngKm);

          if (distKm < SNAP_DISTANCE_KM) {
            snappedValues = p.values;
            break;
          }
          const w = 1 / distKm ** IDW_POWER;
          weightSum += w;
          for (let i = 0; i < numFeatures; i++) valueSums[i] += w * p.values[i];
        }

        const finalValues =
          snappedValues ?? valueSums.map((sum) => sum / weightSum);

        const t = isRisk ? predictFromNormalized(riskModel, finalValues) : finalValues[0];
        const { r, g, b } = colorAtT(field, t);
        const alpha = Math.round(edgeFade(colT, rowT) * 235);

        const idx = (row * GRID + col) * 4;
        image.data[idx] = r;
        image.data[idx + 1] = g;
        image.data[idx + 2] = b;
        image.data[idx + 3] = alpha;
      }
    }

    ctx.putImageData(image, 0, 0);

    const bounds = L.latLngBounds([minLat, minLng], [maxLat, maxLng]);
    const overlay = L.imageOverlay(canvas.toDataURL(), bounds, {
      opacity: 0.8,
      interactive: false,
      className: 'interpolated-field',
    });
    overlay.addTo(map);
    overlayRef.current = overlay;

    return () => {
      map.removeLayer(overlay);
    };
  }, [map, nodes, field, riskModel]);

  return null;
}
