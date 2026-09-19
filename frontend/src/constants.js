// constants.js — shared layer definitions and small helpers used across
// the map, sidebar, modal, and heatmap so field lists / labels / units /
// color scales live in one place.

// Each field carries its own fixed operational range and color scale, so
// the legend stays stable and meaningful regardless of what a given batch
// of test/live data happens to look like.
export const MEASUREMENT_FIELDS = [
  {
    key: 'temperature',
    label: 'Temperature',
    unit: '\u00B0C',
    short: 'TEMP',
    range: [0, 45],
    // cold -> hot: blue, teal, yellow, red
    stops: [
      [0, '#2b6cb0'],
      [0.35, '#4fd1c5'],
      [0.65, '#f6e05e'],
      [1, '#e4483a'],
    ],
  },
  {
    key: 'humidity',
    label: 'Humidity',
    unit: '%RH',
    short: 'HUM',
    range: [0, 100],
    // dry -> saturated: white through mid blue to dark blue
    stops: [
      [0, '#f5f5f0'],
      [0.5, '#7fa8d9'],
      [1, '#1c2b6b'],
    ],
  },
  {
    key: 'pressure',
    label: 'Pressure',
    unit: 'hPa',
    short: 'PRES',
    range: [970, 1050],
    // low -> high: pale chartreuse through lavender to deep purple
    stops: [
      [0, '#f7f4c8'],
      [0.5, '#c084fc'],
      [1, '#3b1f6b'],
    ],
  },
  {
    key: 'iaq',
    label: 'Air Quality',
    unit: 'IAQ',
    short: 'IAQ',
    // Reversed on purpose: IAQ runs 0 (cleanest) - 500 (most polluted), the
    // opposite polarity of the raw gas-resistance ohms this used to be. A
    // reversed range makes normalizeValue's plain linear (value-min)/(max-min)
    // map low-IAQ/clean to t=1 and high-IAQ/polluted to t=0, which keeps the
    // existing bad(0) -> good(1) stops below correct without special-casing.
    range: [500, 0],
    stops: [
      [0, '#8a5a2b'],
      [0.5, '#c9a227'],
      [1, '#4caf6d'],
    ],
    legendNote: 'BME680/BSEC2 index \u2014 0 = cleanest air, 500 = most polluted',
  },
  {
    key: 'risk_score',
    label: 'Fire Risk',
    unit: '',
    short: 'RISK',
    range: [0, 100],
    // Only the sensor fields above use perceptually-arbitrary scales —
    // this is the one field where a green -> yellow -> red ramp is the
    // semantically correct choice. Reuses the same hexes as STATUS_COLOR
    // below rather than inventing a new palette.
    stops: [
      [0, '#4caf6d'],
      [0.5, '#e8b339'],
      [1, '#e4483a'],
    ],
    legendNote: 'ML estimate over interpolated temp/humidity/pressure/IAQ — not a validated fire index',
  },
];

// --- Global wildfire-risk screen ------------------------------------
//
// Kept as its own list rather than appended to MEASUREMENT_FIELDS,
// because these aren't measurements the node network takes — they're
// derived from global weather/reanalysis data (see backend/global/) and
// describe wildfire risk worldwide, not what any node is reading. Mixing
// them into MEASUREMENT_FIELDS would put them in the node map's layer
// selector, where they mean nothing.
//
// They share the same shape (and therefore the same colorAtT /
// normalizeValue / cssGradient helpers below) so both screens' legends
// and rasterizers stay one implementation.
export const GLOBAL_FIELDS = [
  {
    key: 'risk',
    label: 'Wildfire risk',
    unit: '',
    short: 'RISK',
    range: [0, 100],
    // Banded rather than linear — see RISK_BANDS below for why.
    bands: true,
    // Only the bottom band fades. 84% of the world's land is negligible
    // risk, and painting all of it solid lays a flat tint over the whole
    // map that hides the terrain — which matters most exactly when you've
    // zoomed in to look at it. The ramp spans the negligible band alone
    // (t = 0 to 1/6), so everything from "Low" upward stays fully opaque
    // and the banding still does its job of separating the actionable
    // classes from each other.
    alphaRange: [0, 1 / 6],
    stops: [
      [0, '#1f4d5c'],
      [0.2, '#2f7a4f'],
      [0.4, '#c9c04a'],
      [0.6, '#e8912f'],
      [0.8, '#e4483a'],
      [1, '#6d0d0a'],
    ],
    legendNote: 'Fire weather x fuel availability. Zoom in to refine a region.',
  },
  {
    key: 'ffdi',
    label: 'Fire weather',
    unit: 'FFDI',
    short: 'FFDI',
    range: [0, 100],
    // Deliberately linear, unlike risk: FFDI regularly uses its whole
    // scale, so it doesn't have the crowded-low-end problem banding
    // exists to solve — and its legend is a gradient bar, which would
    // misstate where colours fall if the mapping underneath were banded.
    stops: [
      [0, '#f7f4c8'],
      [0.35, '#f0932b'],
      [0.7, '#c0392b'],
      [1, '#5b1008'],
    ],
    // No alphaRange: unlike risk's bottom band, low FFDI is still a
    // meaningful reading someone may be checking for, not visual clutter
    // to fade out — so every value paints at full opacity.
    legendNote: "McArthur Forest Fire Danger Index from today's conditions — ignores whether there's anything to burn.",
  },
  {
    key: 'fuel',
    label: 'Fuel availability',
    unit: '',
    short: 'FUEL',
    range: [0, 1],
    stops: [
      [0, '#6b6255'],
      [0.4, '#c2b280'],
      [1, '#2f7a4f'],
    ],
    // Unlike risk, a *low* value here is informative — "this is desert" is
    // exactly what the layer exists to show — so it stays near-opaque
    // across the whole range rather than fading out at the bottom.
    alphaRange: [-4, 0],
    legendNote: 'Long-term mean annual rainfall as a proxy for burnable biomass. Desert and tundra floor at zero.',
  },
];

// Risk is banded, not linear, and this is the single most important thing
// about how the map reads.
//
// The 0–100 scale is anchored to the published FFDI danger classes, which
// are themselves exponential: the step from 12 to 24 is a whole danger
// class, and so is the step from 50 to 100. On a linear ramp that puts
// almost every land cell on Earth into the bottom fifth of the colour
// scale, all of it rendered as the same near-black green — which is
// exactly the "there is nothing here" impression that makes the map
// useless for finding candidate areas. The distribution is the problem,
// not the data.
//
// So values are mapped through these band edges, each band occupying an
// equal share of the colour scale. The result spreads the crowded low end
// across five distinguishable colours, and somewhere sitting at risk 8
// (worth a look) no longer looks identical to somewhere at risk 0.5.
export const RISK_BANDS = [
  { min: 0, label: 'Negligible' },
  { min: 2, label: 'Low' },
  { min: 5, label: 'Moderate' },
  { min: 12, label: 'High' },
  { min: 24, label: 'Very high' },
  { min: 50, label: 'Severe' },
  { min: 100, label: 'Extreme' },
];

// Maps a raw value through the band edges to 0-1, linear *within* each
// band so cells in the same class still separate from each other.
function normalizeBanded(value) {
  const edges = RISK_BANDS.map((b) => b.min);
  const last = edges.length - 1;
  if (value <= edges[0]) return 0;
  if (value >= edges[last]) return 1;
  for (let i = 0; i < last; i++) {
    if (value < edges[i + 1]) {
      const within = (value - edges[i]) / (edges[i + 1] - edges[i]);
      return (i + within) / last;
    }
  }
  return 1;
}

// Which band a value falls in — used to label a number in the inspector.
export function riskBand(value) {
  let found = RISK_BANDS[0];
  for (const band of RISK_BANDS) {
    if (value >= band.min) found = band;
  }
  return found;
}

function fieldDef(key) {
  return (
    MEASUREMENT_FIELDS.find((f) => f.key === key) || GLOBAL_FIELDS.find((f) => f.key === key)
  );
}

// The two field lists are looked up by the same helpers, so a key that
// exists in both would silently resolve to the node-network one. Nothing
// collides today; this makes that a loud failure rather than a subtle
// mis-colored map if someone adds one later.
if (process.env.NODE_ENV !== 'production') {
  const collisions = GLOBAL_FIELDS.filter((g) => MEASUREMENT_FIELDS.some((m) => m.key === g.key));
  if (collisions.length) {
    throw new Error(`Field key collision between MEASUREMENT_FIELDS and GLOBAL_FIELDS: ${collisions.map((c) => c.key).join(', ')}`);
  }
}

function clamp01(t) {
  return Math.min(1, Math.max(0, t));
}

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function lerpRgb(a, b, t) {
  return {
    r: Math.round(a.r + (b.r - a.r) * t),
    g: Math.round(a.g + (b.g - a.g) * t),
    b: Math.round(a.b + (b.b - a.b) * t),
  };
}

function colorFromStops(stops, t) {
  const clamped = clamp01(t);
  for (let i = 0; i < stops.length - 1; i++) {
    const [t0, c0] = stops[i];
    const [t1, c1] = stops[i + 1];
    if (clamped >= t0 && clamped <= t1) {
      const localT = (clamped - t0) / (t1 - t0 || 1);
      return lerpRgb(hexToRgb(c0), hexToRgb(c1), localT);
    }
  }
  return hexToRgb(stops[stops.length - 1][1]);
}

// Maps a raw reading to 0-1 for coloring. Most fields are linear against
// their fixed operational range; fields flagged `bands` go through the
// band edges instead, for the distribution reasons described at
// RISK_BANDS.
export function normalizeValue(fieldKey, value) {
  const field = fieldDef(fieldKey);
  if (!field) return 0;
  if (field.bands) return normalizeBanded(value);
  const [min, max] = field.range;
  return clamp01((value - min) / (max - min || 1));
}

// Returns an {r,g,b} color for a 0-1 position on a field's color scale.
export function colorAtT(fieldKey, t) {
  const field = fieldDef(fieldKey);
  if (!field) return { r: 0, g: 0, b: 0 };
  return colorFromStops(field.stops, t);
}

// How opaque a field should be drawn at a given 0-1 position on its
// scale. `alphaRange: [low, high]` means "fully faded at `low`, fully
// solid at `high`" — fields whose bottom end is noise fade out down there
// instead of washing the map flat, while fields whose bottom end is the
// actual signal set a range that's already saturated at t=0.
// Fields declare `alphaRange: [low, high]` in normalized units to mean
// "fully faded at `low`, fully solid at `high`".
//
// Note this is a narrower tool for banded fields than for linear ones. On a
// linear field the whole bottom of the scale is noise and fades out. On a
// banded field the banding has already spread the range across the colour
// scale, so fading anything above the very bottom band would undo exactly
// what the bands are for — hence risk fades only across its lowest band.
const ALPHA_MIN = 0.06;

export function alphaAtT(fieldKey, t) {
  const field = fieldDef(fieldKey);
  if (!field || !field.alphaRange) return 1;
  const [low, high] = field.alphaRange;
  const ramp = clamp01((t - low) / (high - low || 1));
  return ALPHA_MIN + (1 - ALPHA_MIN) * ramp;
}

// CSS gradient string for rendering the legend bar / swatches.
export function cssGradient(fieldKey) {
  const field = fieldDef(fieldKey);
  if (!field) return 'none';
  const parts = field.stops.map(([t, hex]) => `${hex} ${Math.round(t * 100)}%`);
  return `linear-gradient(to right, ${parts.join(', ')})`;
}

// Freshness thresholds, in minutes, for the node-health signal on markers
// and the sidebar status dot.
const FRESH_MINUTES = 60;
const STALE_MINUTES = 24 * 60;

// `nowMs` defaults to the real clock but is overridable — the time-scrubber
// passes the scrubbed instant instead, so a node's dot/age reads as it
// would have looked at that point in history rather than always relative
// to the actual present.
export function freshnessStatus(timestamp, nowMs = Date.now()) {
  const ageMs = nowMs - new Date(timestamp).getTime();
  const ageMinutes = ageMs / 60000;
  if (ageMinutes <= FRESH_MINUTES) return 'fresh';
  if (ageMinutes <= STALE_MINUTES) return 'aging';
  return 'stale';
}

export const STATUS_COLOR = {
  fresh: '#6fcf97',
  aging: '#e8b339',
  stale: '#e4483a',
};

export function formatRelativeTime(timestamp, nowMs = Date.now()) {
  const ms = nowMs - new Date(timestamp).getTime();
  const min = Math.round(ms / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const days = Math.round(hr / 24);
  return `${days}d ago`;
}

