import React from 'react';
import { GLOBAL_FIELDS, RISK_BANDS, colorAtT, normalizeValue, cssGradient } from '../../constants';

// Sidebar for the global screen: layer selector, legend, resolution
// control, refinement status, and data provenance.
//
// The node map's LayerControls is deliberately not reused. It's a selector
// over MEASUREMENT_FIELDS with a single continuous legend bar; this one
// needs a banded legend and a refinement/freshness control. Sharing them
// would mean a component with two disjoint halves and a mode flag.

function formatAge(seconds) {
  if (seconds == null) return 'never';
  if (seconds < 90) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

// A degree of latitude is ~111km everywhere; a degree of longitude is that
// only at the equator. This is the equator figure, i.e. the largest a cell
// of this size ever gets — quoted because the point of the number is to
// stop the map implying more precision than it has, and the generous end
// is the honest one for that.
const KM_PER_DEG = 111;

export function cellSizeKm(res) {
  const km = res * KM_PER_DEG;
  // A decimal only where dropping it would round two adjacent levels of
  // the ladder to the same number.
  return `${km < 10 ? km.toFixed(1) : Math.round(km)} km`;
}

function rgbCss(fieldKey, value) {
  const { r, g, b } = colorAtT(fieldKey, normalizeValue(fieldKey, value));
  return `rgb(${r}, ${g}, ${b})`;
}

// The risk legend is a band table rather than a gradient bar, because the
// scale itself is banded (see RISK_BANDS in constants.js) — a smooth bar
// would misrepresent where the class boundaries actually fall, and those
// boundaries are the whole reason a cell reads as worth investigating.
function RiskLegend() {
  return (
    <ul className="band-legend mono">
      {RISK_BANDS.slice(0, -1).map((band, i) => {
        const next = RISK_BANDS[i + 1];
        return (
          <li key={band.min}>
            <span
              className="band-legend__swatch"
              style={{ background: rgbCss('risk', (band.min + next.min) / 2) }}
            />
            <span className="band-legend__label">{band.label}</span>
            <span className="band-legend__range">
              {band.min}&ndash;{next.min}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

// The resolution control.
//
// Refinement used to be driven by zoom alone, which conflates two
// different questions: "what looks right at this scale" (zoom's answer,
// and a good default) and "how fine can this region actually be computed"
// (the reason someone opens this screen at all). With no way to say the
// second, the map's own answer to "what cell size am I looking at" was
// unactionable — you could read 2.5° in the sidebar and had no lever to
// change it except guessing at zoom levels.
//
// Auto stays the default. The explicit levels are a floor *and* a ceiling:
// picking 1° over a continent stops the map spending API budget refining
// to 0.25° when you only wanted the broad shape, and picking 0.0625° says
// go as fine as this data goes here — down to county-sized ground — zooming
// if it must (see zoomToAfford in RegionRefinement.jsx for the nudge when
// the current view can't afford it yet).
function ResolutionPicker({ levels, requestedRes, worldOnlyRes, onSelectRes, activeRes }) {
  const options = [
    { key: 'auto', res: null, label: 'Auto', note: 'follows zoom' },
    { key: 'world', res: worldOnlyRes, label: `${worldOnlyRes}°`, note: cellSizeKm(worldOnlyRes) },
    ...(levels || []).map((l) => ({
      key: String(l.res),
      res: l.res,
      label: `${l.res}°`,
      note: cellSizeKm(l.res),
    })),
  ];

  return (
    <div className="res-options" role="radiogroup" aria-label="Cell resolution">
      {options.map((opt) => {
        const selected = requestedRes === opt.res;
        // In Auto, the level the zoom actually landed on is marked so the
        // control still reads as a display of the current state rather than
        // going blank the moment you stop steering it by hand.
        const following = requestedRes === null && opt.res != null && opt.res === activeRes;
        return (
          <button
            key={opt.key}
            type="button"
            role="radio"
            aria-checked={selected}
            className={`res-option ${selected ? 'res-option--active' : ''} ${
              following ? 'res-option--following' : ''
            }`}
            onClick={() => onSelectRes(opt.res)}
          >
            <span className="res-option__label mono">{opt.label}</span>
            <span className="res-option__note mono">{opt.note}</span>
          </button>
        );
      })}
    </div>
  );
}

export default function GlobalControls({
  snapshot,
  status,
  field,
  onSelectField,
  onRefresh,
  refreshing,
  refinement,
  levels,
  requestedRes,
  onSelectRes,
  onZoomTo,
  worldOnlyRes,
}) {
  const activeField = GLOBAL_FIELDS.find((f) => f.key === field);
  const fuelMissing = snapshot && snapshot.fuel_model === 'unavailable';
  const worldRes = snapshot ? snapshot.resolution_deg : worldOnlyRes;
  const activeRes = refinement && refinement.level ? refinement.level.res : null;

  // `activeRes` is the level the map has *asked for*, not what's actually
  // painted on screen right now — while its tiles are still arriving, a
  // coarser level (or the world grid) is drawn underneath as a stand-in
  // (see RegionRefinement's `drawnLevels`), and a click during that window
  // reads from that stand-in, not from `activeRes`. Deriving what's shown
  // from `refinement.tiles` — the exact grids RegionRefinement is currently
  // drawing — keeps this line honest about what a click would answer with,
  // instead of naming the target as though it had already arrived.
  const renderedResValues =
    refinement && refinement.tiles ? Object.values(refinement.tiles).map((g) => g.res) : [];
  const renderedRes = renderedResValues.length > 0 ? Math.min(...renderedResValues) : null;
  const shownRes = renderedRes ?? worldRes;
  const isRefining = activeRes != null && (renderedRes == null || renderedRes > activeRes);

  return (
    <div className="global-controls">
      <div className="layer-controls">
        <div className="eyebrow">Global layer</div>
        <div className="layer-options" role="radiogroup" aria-label="Global layer">
          {GLOBAL_FIELDS.map((f) => (
            <button
              key={f.key}
              type="button"
              role="radio"
              aria-checked={field === f.key}
              className={`layer-option ${field === f.key ? 'layer-option--active' : ''}`}
              onClick={() => onSelectField(f.key)}
            >
              <span
                className="layer-option__swatch"
                style={{ background: cssGradient(f.key) }}
                aria-hidden="true"
              />
              {f.label}
            </button>
          ))}
        </div>

        {activeField && (
          <div className="legend">
            {field === 'risk' ? (
              <RiskLegend />
            ) : (
              <>
                <div className="legend__bar" style={{ background: cssGradient(activeField.key) }} />
                <div className="legend__labels mono">
                  <span>{activeField.range[0]}</span>
                  <span className="legend__unit">{activeField.unit}</span>
                  <span>{activeField.range[1]}</span>
                </div>
              </>
            )}
            <p className="legend__note">{activeField.legendNote}</p>
          </div>
        )}
      </div>

      {fuelMissing && (
        <div className="global-warning">
          <strong>Fire weather only.</strong> The fuel climatology hasn't been built, so this
          map can't tell a tinder-dry forest from bare desert &mdash; deserts will read as the
          most dangerous places on Earth. Run <code className="mono">npm run build:fuel</code> in{' '}
          <code className="mono">backend/</code>.
        </div>
      )}

      <div className="global-meta">
        <div className="eyebrow">Cell size</div>
        <ResolutionPicker
          levels={levels}
          requestedRes={requestedRes}
          worldOnlyRes={worldOnlyRes}
          onSelectRes={onSelectRes}
          activeRes={activeRes}
        />

        {refinement && refinement.failure ? (
          <p className="global-meta__detail global-meta__failure">
            Regional detail unavailable right now &mdash; {refinement.failure}. The world grid
            below is unaffected.
          </p>
        ) : refinement && refinement.tooManyTiles ? (
          <>
            <p className="global-meta__detail global-meta__failure">
              This view is too wide to compute at{' '}
              <strong className="mono">{refinement.level.res}&deg;</strong> &mdash; it would take
              more tiles than one view is allowed to spend.
            </p>
            {refinement.zoomNeeded != null && onZoomTo && (
              <button
                type="button"
                className="btn btn--ghost btn--full mono global-meta__zoom"
                onClick={() => onZoomTo(refinement.zoomNeeded)}
              >
                Zoom in to refine
              </button>
            )}
          </>
        ) : (
          <p className="global-meta__detail">
            Showing <strong className="mono">{shownRes}&deg;</strong> cells &mdash;{' '}
            {cellSizeKm(shownRes)} across
            {activeRes == null && renderedRes == null && ', the world grid'}
            {isRefining ? (
              <span className="global-meta__pending">
                {' '}
                &middot; refining to <strong className="mono">{activeRes}&deg;</strong>
                {refinement.pending > 0
                  ? ` — ${refinement.pending} tile${refinement.pending === 1 ? '' : 's'} loading…`
                  : '…'}
              </span>
            ) : (
              refinement &&
              refinement.pending > 0 && (
                <span className="global-meta__pending">
                  {' '}
                  &middot; {refinement.pending} tile{refinement.pending === 1 ? '' : 's'} loading
                </span>
              )
            )}
            .
            {requestedRes === null && activeRes == null
              ? ' Zoom in to compute finer detail, or pick a size above.'
              : ''}
          </p>
        )}
      </div>

      <div className="global-meta">
        <div className="eyebrow">Data</div>
        <dl className="global-meta__list mono">
          <div>
            <dt>Updated</dt>
            <dd>{formatAge(status && status.age_seconds)}</dd>
          </div>
          <div>
            <dt>World grid</dt>
            <dd>
              {snapshot ? `${snapshot.resolution_deg}° · ${snapshot.cells.length} land cells` : '—'}
            </dd>
          </div>
          <div>
            <dt>Weather</dt>
            <dd>Open-Meteo (ECMWF/GFS)</dd>
          </div>
          <div>
            <dt>Fuel</dt>
            <dd>{snapshot && snapshot.fuel_period ? `ERA5 ${snapshot.fuel_period}` : 'not built'}</dd>
          </div>
        </dl>
        <button className="btn btn--ghost btn--full mono" onClick={onRefresh} disabled={refreshing}>
          {refreshing ? 'Refreshing…' : 'Refresh world data'}
        </button>
        {status && status.stale && !refreshing && (
          <p className="global-meta__note">Snapshot is past its 3h refresh window.</p>
        )}
      </div>
    </div>
  );
}
