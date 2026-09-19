import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import MapView from './components/MapView.jsx';
import NodeSidebar from './components/NodeSidebar.jsx';
import TimeScrubber from './components/TimeScrubber.jsx';
import GlobalRiskView from './components/global/GlobalRiskView.jsx';
import { api } from './api.js';
import { predictFireRisk, computeConfidence } from './riskModel';

const POLL_INTERVAL_MS = 10000;

export default function App() {
  const [nodes, setNodes] = useState([]);
  const [loadError, setLoadError] = useState(null);
  const [riskModel, setRiskModel] = useState(null);
  const [selectedNodeId, setSelectedNodeId] = useState(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  const [activeLayer, setActiveLayer] = useState('off'); // 'off' | one of MEASUREMENT_FIELDS keys
  const [showMarkers, setShowMarkers] = useState(true);

  // Which screen is up: the deployed sensor network, or the global risk
  // surface used to plan where that network should go. The two share the
  // top bar and nothing else — different data sources, different map,
  // different question — so this is a plain switch rather than a router
  // (there's no URL, no deep-linking and no third screen on the horizon;
  // adding react-router for one boolean would be the wrong trade).
  const [view, setView] = useState('network'); // 'network' | 'global'

  // Time-scrubber state: `historicalTimeMs` null means live (poll for the
  // newest reading per node); a number means "as of this instant" and
  // freezes polling in favor of a single as-of fetch. `timeRangeMs` bounds
  // the slider — the earliest/latest reading timestamp in wildfire.db.
  const [historicalTimeMs, setHistoricalTimeMs] = useState(null);
  const [timeRangeMs, setTimeRangeMs] = useState(null);

  const mapRef = useRef(null);

  const refresh = useCallback(async () => {
    try {
      const latest = await api.getLatestNodes();
      setNodes(latest);
      setLoadError(null);
    } catch (err) {
      setLoadError(err.message);
    }
  }, []);

  // Live polling only runs while not scrubbed into the past — history is a
  // frozen snapshot, so re-polling it would just refetch the same rows.
  useEffect(() => {
    if (historicalTimeMs != null) return undefined;
    refresh();
    const id = setInterval(refresh, POLL_INTERVAL_MS);
    return () => clearInterval(id);
  }, [refresh, historicalTimeMs]);

  // Fetches nodes as of the scrubbed instant whenever it changes.
  useEffect(() => {
    if (historicalTimeMs == null) return;
    let cancelled = false;
    api
      .getLatestNodes(new Date(historicalTimeMs).toISOString())
      .then((latest) => {
        if (!cancelled) {
          setNodes(latest);
          setLoadError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) setLoadError(err.message);
      });
    return () => {
      cancelled = true;
    };
  }, [historicalTimeMs]);

  // The slider's bounds — fetched once, then extended forward whenever a
  // live refresh turns up a newer reading than what it already knows about,
  // so "now" stays reachable without a second poll loop.
  useEffect(() => {
    api
      .getReadingsRange()
      .then(({ min, max }) => {
        if (min && max) setTimeRangeMs([new Date(min).getTime(), new Date(max).getTime()]);
      })
      .catch((err) => console.warn('Failed to load readings time range:', err.message));
  }, []);

  useEffect(() => {
    if (historicalTimeMs != null || nodes.length === 0) return;
    const newestMs = Math.max(...nodes.map((n) => new Date(n.timestamp).getTime()));
    setTimeRangeMs((prev) => (prev && newestMs > prev[1] ? [prev[0], newestMs] : prev));
  }, [nodes, historicalTimeMs]);

  // The trained model definition is static once fetched — no polling, just
  // load it once. Risk itself is computed from `nodes` client-side (below,
  // and per-pixel in InterpolatedFieldLayer), not re-fetched from the API.
  useEffect(() => {
    api.getRiskModel().then(setRiskModel).catch((err) => {
      // Risk is supplementary to the core map. A failed fetch here
      // shouldn't blank out the readings view or trip the top-bar error
      // banner, which is reserved for the readings API being unreachable.
      console.warn('Failed to load risk model:', err.message);
    });
  }, []);

  // Merge risk_score (+ confidence + the factor breakdown) onto the node
  // objects passed to the map, keyed by node_id — marker popups just read
  // node['risk_score'] like any other field. This is the model evaluated
  // on that node's own reading directly; the map's risk heatmap layer
  // (InterpolatedFieldLayer, when active) instead evaluates it across the
  // interpolated field between nodes — see riskModel.js for why the two
  // aren't the same computation. `nodes` itself stays untouched so the
  // sidebar list and flyTo logic below don't need to know risk exists.
  // What "now" means for freshness/age display: the real clock while live,
  // or the scrubbed instant while browsing history — so a node's status dot
  // and "Xm ago" label reflect how it looked at the time being viewed, not
  // how old that reading actually is today.
  const referenceTimeMs = historicalTimeMs ?? Date.now();

  const nodesWithRisk = useMemo(() => {
    if (!riskModel) return nodes;
    return nodes.map((n) => {
      const { probability, missingFields } = predictFireRisk(riskModel, n);
      return {
        ...n,
        risk_score: Math.round(Math.min(100, Math.max(0, probability * 100))),
        risk_confidence: computeConfidence({
          missingFieldCount: missingFields.length,
          timestamp: n.timestamp,
          nowMs: referenceTimeMs,
        }),
        contributing_factors: { fire_probability: probability, missing_fields: missingFields },
      };
    });
  }, [nodes, riskModel, referenceTimeMs]);

  function handleSelectNode(nodeId) {
    setSelectedNodeId(nodeId);
    const node = nodes.find((n) => n.node_id === nodeId);
    if (node && mapRef.current) {
      mapRef.current.flyTo([node.lat, node.lng], Math.max(mapRef.current.getZoom(), 13), {
        duration: 0.6,
      });
    }
  }

  return (
    <div className="app">
      <header className="app__topbar">
        <div className="app__brand">
          <span className="app__brand-mark">RW</span>
          <div>
            <div className="app__brand-title">Ridge Watch</div>
            <div className="eyebrow">Wildfire sensor network &mdash; prototype</div>
          </div>
        </div>

        <nav className="view-switch" role="tablist" aria-label="Screen">
          <button
            role="tab"
            aria-selected={view === 'network'}
            className={`view-switch__tab ${view === 'network' ? 'view-switch__tab--active' : ''}`}
            onClick={() => setView('network')}
          >
            Sensor network
          </button>
          <button
            role="tab"
            aria-selected={view === 'global'}
            className={`view-switch__tab ${view === 'global' ? 'view-switch__tab--active' : ''}`}
            onClick={() => setView('global')}
          >
            Global risk
          </button>
        </nav>

        {loadError && view === 'network' && (
          <div className="app__banner app__banner--error">API unreachable: {loadError}</div>
        )}
      </header>

      {view === 'global' ? (
        <main className="app__body">
          <GlobalRiskView />
        </main>
      ) : (
        <main className="app__body">
          <MapView
            nodes={nodesWithRisk}
            onSelectNode={handleSelectNode}
            mapRef={mapRef}
            activeLayer={activeLayer}
            showMarkers={showMarkers}
            riskModel={riskModel}
            referenceTimeMs={referenceTimeMs}
          />

          <NodeSidebar
            nodes={nodes}
            selectedNodeId={selectedNodeId}
            onSelectNode={handleSelectNode}
            collapsed={sidebarCollapsed}
            onToggleCollapsed={() => setSidebarCollapsed((c) => !c)}
            activeLayer={activeLayer}
            onSelectLayer={setActiveLayer}
            showMarkers={showMarkers}
            onToggleMarkers={setShowMarkers}
            referenceTimeMs={referenceTimeMs}
          />

          <TimeScrubber
            rangeMs={timeRangeMs}
            valueMs={historicalTimeMs}
            onScrub={setHistoricalTimeMs}
            onGoLive={() => setHistoricalTimeMs(null)}
          />
        </main>
      )}
    </div>
  );
}
