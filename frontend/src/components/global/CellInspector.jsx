import React from 'react';
import { useMapEvents } from 'react-leaflet';
import { riskBand, colorAtT, normalizeValue } from '../../constants';
import { cellSizeKm } from './GlobalControls.jsx';

// Click-to-inspect for the global grid.
//
// A heatmap answers "where", but siting a node turns on "why" — a red cell
// because it's 44°C and windy is a different problem from a red cell
// because nothing has rained on it in three months. So every cell carries
// its drivers (backend/global/store.js, regionTiles.js) and this panel
// shows them behind the number.

// Finds the cell containing a clicked point in any grid — the coarse world
// snapshot or a fine refinement tile — or null if the click landed on
// ocean or outside it. Cells are on a regular lattice, so this is
// arithmetic rather than a nearest-neighbour search.
//
// `resolution_deg` names the cell size on the world snapshot and `res` on
// a tile; both are read here so callers can pass either.
export function findCell(grid, lat, lng) {
  if (!grid || !grid.cells) return null;
  const bounds = grid.bounds;
  const res = grid.resolution_deg != null ? grid.resolution_deg : grid.res;

  // Leaflet hands back longitudes outside -180..180 once the user pans
  // past the antimeridian.
  const wrappedLng = ((((lng + 180) % 360) + 360) % 360) - 180;

  const row = Math.floor((bounds.lat_max - lat) / res);
  const col = Math.floor((wrappedLng - bounds.lng_min) / res);
  if (row < 0 || row >= grid.n_lat || col < 0 || col >= grid.n_lng) return null;

  return grid.cells.find((c) => c.row === row && c.col === col) || null;
}

function fmt(value, unit, digits = 0) {
  if (value == null) return '—';
  return `${value.toFixed(digits)}${unit}`;
}

export function CellClickCapture({ onPick }) {
  useMapEvents({
    click(event) {
      onPick(event.latlng.lat, event.latlng.lng);
    },
  });
  return null;
}

export default function CellInspector({ cell, resolutionDeg, onClose }) {
  if (!cell) return null;

  const band = riskBand(cell.risk);
  const { r, g, b } = colorAtT('risk', normalizeValue('risk', cell.risk));
  const swatch = `rgb(${r}, ${g}, ${b})`;
  const coords = `${Math.abs(cell.lat).toFixed(2)}°${cell.lat >= 0 ? 'N' : 'S'} ${Math.abs(
    cell.lng,
  ).toFixed(2)}°${cell.lng >= 0 ? 'E' : 'W'}`;

  return (
    <div className="hud-frame cell-inspector">
      <button className="cell-inspector__close" onClick={onClose} aria-label="Close">
        ×
      </button>

      <div className="eyebrow">Grid cell</div>
      <div className="cell-inspector__coords mono">
        {coords}
        {resolutionDeg != null && (
          <span className="cell-inspector__res">
            {' '}
            &middot; {resolutionDeg}&deg; / {cellSizeKm(resolutionDeg)}
          </span>
        )}
      </div>

      {/* The swatch is this cell's own colour off the same scale the map
        * paints with, so the panel and the surface can be checked against
        * each other by eye. The map itself is interpolated between cell
        * centres, so a click near a boundary is a blend of its neighbours
        * on screen and this exact value in here — the outline drawn around
        * the selected cell is what reconciles the two. */}
      <div className="cell-inspector__risk">
        <span className="cell-inspector__swatch" style={{ background: swatch }} aria-hidden="true" />
        <span className="cell-inspector__risk-value mono" style={{ color: swatch }}>
          {cell.risk.toFixed(0)}
        </span>
        <span className="cell-inspector__risk-label">
          {band.label.toLowerCase()} wildfire risk
          <br />
          <span className="mono">{cell.ffdi_class} fire weather</span>
        </span>
      </div>

      <div className="eyebrow">Why</div>
      <dl className="cell-inspector__drivers mono">
        <div>
          <dt>FFDI</dt>
          <dd>{fmt(cell.ffdi, '', 1)}</dd>
        </div>
        <div>
          <dt>Fuel</dt>
          <dd>{cell.fuel == null ? 'n/a' : `${(cell.fuel * 100).toFixed(0)}%`}</dd>
        </div>
        <div>
          <dt>Temp</dt>
          <dd>{fmt(cell.temperature, '°C', 1)}</dd>
        </div>
        <div>
          <dt>Humidity</dt>
          <dd>{fmt(cell.humidity, '%')}</dd>
        </div>
        <div>
          <dt>Wind</dt>
          <dd>{fmt(cell.wind_speed, ' km/h')}</dd>
        </div>
        <div>
          <dt>Rain 30d</dt>
          <dd>{fmt(cell.precip_30d, ' mm', 1)}</dd>
        </div>
        <div>
          <dt>Soil moist.</dt>
          <dd>{cell.soil_moisture == null ? '—' : cell.soil_moisture.toFixed(2)}</dd>
        </div>
        <div>
          <dt>Rain/yr</dt>
          <dd>{cell.annual_precip == null ? '—' : `${Math.round(cell.annual_precip)} mm`}</dd>
        </div>
      </dl>
    </div>
  );
}
