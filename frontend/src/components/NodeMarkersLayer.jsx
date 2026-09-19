import React, { useMemo } from 'react';
import { Marker, Popup } from 'react-leaflet';
import L from 'leaflet';
import {
  MEASUREMENT_FIELDS,
  freshnessStatus,
  STATUS_COLOR,
  formatRelativeTime,
  normalizeValue,
  colorAtT,
} from '../constants';

// Sensor readings rendered as plain rows in the popup. Risk gets its own
// richer block below (score + confidence + why), not this generic loop —
// see the note at the bottom of the popup.
const SENSOR_FIELDS = MEASUREMENT_FIELDS.filter((f) => f.key !== 'risk_score');

function rgbToCss({ r, g, b }) {
  return `rgb(${r}, ${g}, ${b})`;
}

// Reuses the same color scale as the risk heatmap/legend (constants.js)
// so the popup's risk color can never visually disagree with the map.
function riskColor(score) {
  return rgbToCss(colorAtT('risk_score', normalizeValue('risk_score', score)));
}

// Divs-as-icons so we don't need to ship/patch Leaflet's default marker
// image assets through the bundler — the color also doubles as the
// node-health signal called for in the plan (4.2).
function buildIcon(status) {
  const color = STATUS_COLOR[status];
  const pulse = status === 'fresh' ? '<span class="node-pin-pulse"></span>' : '';
  const html = `
    <span class="node-pin" style="--pin-color:${color}">
      ${pulse}
      <span class="node-pin-core"></span>
    </span>
  `;
  return L.divIcon({
    html,
    className: 'node-pin-wrapper',
    iconSize: [18, 18],
    iconAnchor: [9, 9],
    popupAnchor: [0, -10],
  });
}

export default function NodeMarkersLayer({ nodes, onSelectNode, referenceTimeMs }) {
  const icons = useMemo(() => {
    const map = {};
    for (const status of ['fresh', 'aging', 'stale']) {
      map[status] = buildIcon(status);
    }
    return map;
  }, []);

  return (
    <>
      {nodes.map((node) => {
        const status = freshnessStatus(node.timestamp, referenceTimeMs);
        return (
          <Marker
            key={node.node_id}
            position={[node.lat, node.lng]}
            icon={icons[status]}
            eventHandlers={{
              click: () => onSelectNode && onSelectNode(node.node_id),
            }}
          >
            <Popup>
              <div className="mono" style={{ minWidth: 180 }}>
                <div style={{ fontWeight: 600, marginBottom: 6, letterSpacing: '0.02em' }}>
                  {node.node_id}
                </div>
                <div style={{ color: 'var(--text-muted)', marginBottom: 8 }}>
                  {formatRelativeTime(node.timestamp, referenceTimeMs)} &middot;{' '}
                  <span style={{ color: STATUS_COLOR[status] }}>{status}</span>
                </div>
                {SENSOR_FIELDS.map((f) => (
                  <div key={f.key} style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                    <span style={{ color: 'var(--text-muted)' }}>{f.short}</span>
                    <span>
                      {node[f.key] != null ? `${Number(node[f.key]).toFixed(1)} ${f.unit}` : '\u2014'}
                    </span>
                  </div>
                ))}
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, marginTop: 4 }}>
                  <span style={{ color: 'var(--text-muted)' }}>BATT</span>
                  <span>{node.battery_pct != null ? `${Math.round(node.battery_pct)}%` : '\u2014'}</span>
                </div>
                {node.risk_score != null && (
                  <>
                    <div
                      style={{
                        borderTop: '1px solid rgba(255,255,255,0.14)',
                        margin: '8px 0 6px',
                      }}
                    />
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                      <span style={{ color: 'var(--text-muted)' }}>FIRE RISK</span>
                      <span>
                        <span style={{ color: riskColor(node.risk_score), fontWeight: 600 }}>
                          {Math.round(node.risk_score)}
                        </span>
                        <span style={{ color: 'var(--text-muted)' }}>
                          {' '}&middot; {node.risk_confidence} confidence
                        </span>
                      </span>
                    </div>
                    {node.contributing_factors && (
                      <div
                        style={{
                          marginTop: 4,
                          color: 'var(--text-muted)',
                          fontSize: '0.82em',
                          lineHeight: 1.5,
                        }}
                      >
                        model {Math.round(node.contributing_factors.fire_probability * 100)}% on this
                        node's own reading
                        {node.contributing_factors.missing_fields.length > 0 &&
                          ` \u00B7 missing ${node.contributing_factors.missing_fields.join(', ')}`}
                        <br />
                        see the Fire Risk map layer for risk between nodes
                      </div>
                    )}
                  </>
                )}
              </div>
            </Popup>
          </Marker>
        );
      })}
    </>
  );
}
