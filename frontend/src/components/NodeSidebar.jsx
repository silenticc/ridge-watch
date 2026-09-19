import React from 'react';
import { freshnessStatus, STATUS_COLOR, formatRelativeTime } from '../constants';
import LayerControls from './LayerControls.jsx';

export default function NodeSidebar({
  nodes,
  selectedNodeId,
  onSelectNode,
  collapsed,
  onToggleCollapsed,
  activeLayer,
  onSelectLayer,
  showMarkers,
  onToggleMarkers,
  referenceTimeMs,
}) {
  return (
    <aside className={`hud-frame sidebar ${collapsed ? 'sidebar--collapsed' : ''}`}>
      <button className="sidebar__collapse-btn" onClick={onToggleCollapsed} aria-label="Toggle node list">
        {collapsed ? '\u2039' : '\u203A'}
      </button>

      {!collapsed && (
        <>
          <LayerControls
            activeLayer={activeLayer}
            onSelectLayer={onSelectLayer}
            showMarkers={showMarkers}
            onToggleMarkers={onToggleMarkers}
          />

          <div className="sidebar__header">
            <span className="eyebrow">Node network</span>
            <h2 className="sidebar__title">{nodes.length} active</h2>
          </div>

          <div className="sidebar__list">
            {nodes.length === 0 && (
              <p className="sidebar__empty">
                No readings yet. Use "Add record" on the map to log the first one.
              </p>
            )}
            {nodes.map((node) => {
              const status = freshnessStatus(node.timestamp, referenceTimeMs);
              const isSelected = node.node_id === selectedNodeId;
              return (
                <button
                  key={node.node_id}
                  className={`sidebar__row ${isSelected ? 'sidebar__row--selected' : ''}`}
                  onClick={() => onSelectNode(node.node_id)}
                >
                  <span className="sidebar__dot" style={{ background: STATUS_COLOR[status] }} />
                  <span className="sidebar__row-main">
                    <span className="sidebar__row-id mono">{node.node_id}</span>
                    <span className="sidebar__row-meta mono">
                      {formatRelativeTime(node.timestamp, referenceTimeMs)}
                    </span>
                  </span>
                  <span className="sidebar__row-src">{node.source}</span>
                </button>
              );
            })}
          </div>
        </>
      )}
    </aside>
  );
}
