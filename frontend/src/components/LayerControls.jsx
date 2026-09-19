import React from 'react';
import { MEASUREMENT_FIELDS, cssGradient } from '../constants';

export default function LayerControls({ activeLayer, onSelectLayer, showMarkers, onToggleMarkers }) {
  const activeField = MEASUREMENT_FIELDS.find((f) => f.key === activeLayer) || null;

  return (
    <div className="layer-controls">
      <div className="eyebrow">Measurement layer</div>

      <div className="layer-options" role="radiogroup" aria-label="Measurement layer">
        <button
          type="button"
          role="radio"
          aria-checked={activeLayer === 'off'}
          className={`layer-option ${activeLayer === 'off' ? 'layer-option--active' : ''}`}
          onClick={() => onSelectLayer('off')}
        >
          <span className="layer-option__swatch layer-option__swatch--off" aria-hidden="true" />
          Off
        </button>
        {MEASUREMENT_FIELDS.map((f) => (
          <button
            key={f.key}
            type="button"
            role="radio"
            aria-checked={activeLayer === f.key}
            className={`layer-option ${activeLayer === f.key ? 'layer-option--active' : ''}`}
            onClick={() => onSelectLayer(f.key)}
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
          <div className="legend__bar" style={{ background: cssGradient(activeField.key) }} />
          <div className="legend__labels mono">
            <span>{activeField.range[0]}</span>
            <span className="legend__unit">{activeField.unit}</span>
            <span>{activeField.range[1]}</span>
          </div>
          {activeField.legendNote && <p className="legend__note">{activeField.legendNote}</p>}
        </div>
      )}

      <label className="markers-toggle">
        <input type="checkbox" checked={showMarkers} onChange={(e) => onToggleMarkers(e.target.checked)} />
        Node markers
      </label>
    </div>
  );
}
