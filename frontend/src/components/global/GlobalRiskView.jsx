import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MapContainer, TileLayer, Rectangle, ZoomControl, useMap } from 'react-leaflet';
import GlobalFieldLayer from './GlobalFieldLayer.jsx';
import GlobalControls from './GlobalControls.jsx';
import CellInspector, { CellClickCapture, findCell } from './CellInspector.jsx';
import RegionRefinement, { WORLD_ONLY_RES } from './RegionRefinement.jsx';
import { api } from '../../api.js';

// The global wildfire-risk screen: a world map of where wildfire risk
// actually is, used to decide where the sensor network should be built and
// how densely — the question that comes before any node exists.
//
// Owns its own data (unlike the node-network screen, whose state all lives
// in App.jsx). The reason is the shape of the fetch: the snapshot is a
// multi-megabyte, multi-minute build on the backend with a progress
// lifecycle of its own, and it must not be fetched at all unless the user
// is actually on this screen. Hoisting that into App.jsx would put a
// second, unrelated polling state machine next to the 10s /nodes/latest
// loop with nothing shared between them.

const DEFAULT_CENTER = [20, 10];
const DEFAULT_ZOOM = 2;

// Matches the node-network screen: zoom and pan freely, all the way in to
// the basemap's own limit. The risk surface stops gaining detail once
// refinement bottoms out (see RegionRefinement), but the imagery
// underneath keeps resolving, which is what makes picking an actual site
// possible — the sidebar says which cell size is being shown so the map
// never implies more precision than it has.
const MAX_ZOOM = 19;

// --- zoom feel --------------------------------------------------------
//
// This screen is traversed across ~8 zoom levels (world → a valley), which
// makes wheel sensitivity a feature rather than a detail, and Leaflet's
// defaults are tuned for a city map that opens near its destination.
//
// Leaflet maps a wheel burst through a sigmoid before applying it:
// `4·log2(2/(1+e^-|Δ/(4·wheelPxPerZoomLevel)|))`, then rounds *up* to a
// multiple of `zoomSnap`. That curve is deliberately flat near zero, so
// the small deltas a trackpad emits land in its most compressed region —
// at the stock 60px/level with 0.1 snap, one trackpad tick moved 0.2 zoom
// levels and crossing from the fitted world view to a mountain range took
// something like forty of them. Lowering the divisor moves those same
// deltas onto a steeper part of the curve, and a coarser snap sets a
// meaningful floor on the smallest tick.
//
// The snap is still fractional, not integer: FitToGrid below depends on a
// fractional zoom to frame the data extent in a viewport no integer zoom
// fits (see its note).
const WHEEL_PX_PER_ZOOM = 20;
const ZOOM_SNAP = 0.25;
const ZOOM_DELTA = 0.5; // keyboard +/- and the zoom buttons

// Note on why there's no `maxBounds` here, since clamping the pan to one
// copy of the world is the obvious thing to reach for: Leaflet enforces
// max bounds by clamping the *centre*, which silently cancels the
// sidebar-padding offset in FitToGrid below — the world ends up centred in
// the full container with dead margins either side, half of it behind the
// panel. Free panning also matches the node-network screen, which is what
// this screen is meant to feel like.

// Only polled while a build is in flight — a finished snapshot is good for
// hours, so there's nothing to poll for the rest of the time.
const BUILD_POLL_MS = 3000;

// Fits the map to the grid's own bounds once the snapshot arrives.
//
// A fixed integer zoom can't fill this viewport: at zoom 2 the whole world
// is 1024px wide, which leaves dead margins either side of a 1300px map
// pane, and zoom 3 overflows the height by more than double. `zoomSnap`
// on the container lets Leaflet pick a fractional zoom, and this fits the
// data extent (which stops at 78°N/56°S — there's no point framing ice
// caps the grid deliberately excludes).
//
// The padding matters as much as the fit: the sidebar floats *over* the
// map rather than sitting beside it, so Leaflet's idea of the viewport is
// ~350px wider than the part anyone can actually see. Without this the
// world is framed perfectly and then Asia is hidden behind the panel.
const SIDEBAR_OCCLUSION_PX = 350;

function FitToGrid({ bounds }) {
  const map = useMap();
  const fitted = useRef(false);
  useEffect(() => {
    if (!bounds || fitted.current) return undefined;
    fitted.current = true;
    // Deferred a frame, and paired with invalidateSize: Leaflet caches its
    // container size at construction time, and in this flex layout that
    // measurement is stale on the first tick (the same reason MapSizeFix
    // exists). Fitting against a stale size silently picks the wrong zoom
    // and leaves the map cropped rather than framed.
    const raf = requestAnimationFrame(() => {
      map.invalidateSize();
      map.fitBounds(
        [
          [bounds.lat_min, bounds.lng_min],
          [bounds.lat_max, bounds.lng_max],
        ],
        { animate: false, paddingBottomRight: [SIDEBAR_OCCLUSION_PX, 0] },
      );
    });
    return () => cancelAnimationFrame(raf);
  }, [map, bounds]);
  return null;
}

function MapSizeFix() {
  const map = useMap();
  useEffect(() => {
    const fix = () => map.invalidateSize();
    const raf = requestAnimationFrame(fix);
    const timeout = setTimeout(fix, 250);
    window.addEventListener('resize', fix);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timeout);
      window.removeEventListener('resize', fix);
    };
  }, [map]);
  return null;
}

export default function GlobalRiskView() {
  const [map, setMap] = useState(null);
  const [snapshot, setSnapshot] = useState(null);
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const [field, setField] = useState('risk');
  const [selection, setSelection] = useState(null); // { cell, resolutionDeg }
  const [refinement, setRefinement] = useState(null);

  // Which cell size to compute, or null for "follow the zoom". The zoom
  // ladder is a good default and a bad law: it's derived from what looks
  // right at a given scale, but the reason to open this screen is often
  // "how fine can this region actually get", which is a question about the
  // data rather than about the current viewport.
  const [requestedRes, setRequestedRes] = useState(null);

  // The refinement tiles currently drawn, so a click can be answered from
  // the finest data actually on the map rather than always from the coarse
  // world grid underneath it.
  const tilesRef = useRef({});

  // Guards the "a build just finished, go get the snapshot" transition
  // below, so the poll doesn't refetch several megabytes on every tick
  // once it flips to ready.
  const fetchingSnapshot = useRef(false);

  const loadSnapshot = useCallback(async () => {
    if (fetchingSnapshot.current) return;
    fetchingSnapshot.current = true;
    try {
      const data = await api.getGlobalRisk();
      // A 202 (build still running) comes back with cells: null — that's
      // the status payload, not a snapshot.
      if (data && data.cells) {
        setSnapshot(data);
        setStatus(data.status || null);
      } else {
        setStatus(data);
      }
      setError(null);
    } catch (err) {
      setError(err.message);
    } finally {
      fetchingSnapshot.current = false;
    }
  }, []);

  useEffect(() => {
    loadSnapshot();
  }, [loadSnapshot]);

  const building = status && status.state === 'refreshing';

  useEffect(() => {
    if (!building) return undefined;
    const id = setInterval(async () => {
      try {
        const next = await api.getGlobalStatus();
        setStatus(next);
        if (next.state === 'ready') loadSnapshot();
      } catch {
        /* transient — the next tick retries */
      }
    }, BUILD_POLL_MS);
    return () => clearInterval(id);
  }, [building, loadSnapshot]);

  // Stable identity so RegionRefinement's status effect isn't re-created
  // on every render of this component.
  const handleRefinementStatus = useCallback((next) => {
    setRefinement(next);
    tilesRef.current = next.tiles || {};
  }, []);

  const handleRefresh = useCallback(async () => {
    try {
      setStatus(await api.refreshGlobal());
    } catch (err) {
      setError(err.message);
    }
  }, []);

  const handlePick = useCallback(
    (lat, lng) => {
      // Finest first: a refined tile covering this point describes it far
      // better than the 2.5° cell it sits inside, and several levels can
      // cover the same ground at once.
      //
      // `tilesRef` holds only the tiles currently drawn (RegionRefinement
      // culls to the viewport and to levels at or above the active one),
      // which is the point: reading from a finer tile than the map is
      // painting would answer a click with a number the colour under the
      // cursor was never derived from — the exact class of mismatch this
      // screen has to avoid, since the number is the reason to trust the
      // colour.
      const byFinest = Object.values(tilesRef.current).sort((a, b) => a.res - b.res);
      for (const tile of byFinest) {
        const hit = findCell(tile, lat, lng);
        if (hit) {
          setSelection({ cell: hit, resolutionDeg: tile.res });
          return;
        }
      }
      const coarse = findCell(snapshot, lat, lng);
      setSelection(coarse ? { cell: coarse, resolutionDeg: snapshot.resolution_deg } : null);
    },
    [snapshot],
  );

  // Outline of the selected cell, so it's obvious which square the
  // inspector is describing — and, once refined, how small that square
  // has become.
  const selectionBounds = useMemo(() => {
    if (!selection) return null;
    const half = selection.resolutionDeg / 2;
    return [
      [selection.cell.lat - half, selection.cell.lng - half],
      [selection.cell.lat + half, selection.cell.lng + half],
    ];
  }, [selection]);

  // Lets the sidebar act on "this resolution needs a closer view" instead
  // of only reporting it.
  const handleZoomTo = useCallback(
    (zoom) => {
      if (map) map.setZoom(zoom);
    },
    [map],
  );

  const progressPct = building && status.progress ? Math.round(status.progress.fraction * 100) : 0;

  return (
    <div className="global-view">
      <MapContainer
        ref={setMap}
        center={DEFAULT_CENTER}
        zoom={DEFAULT_ZOOM}
        minZoom={1}
        maxZoom={MAX_ZOOM}
        zoomSnap={ZOOM_SNAP}
        zoomDelta={ZOOM_DELTA}
        wheelPxPerZoomLevel={WHEEL_PX_PER_ZOOM}
        zoomControl={false}
        worldCopyJump={false}
        style={{ height: '100%', width: '100%' }}
      >
        <TileLayer
          attribution="Tiles &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics"
          url="https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
          maxZoom={MAX_ZOOM}
          noWrap
          // Basemap tiles are only re-requested once a zoom gesture lands.
          // Mid-animation the layer is being scaled anyway, so fetching the
          // intermediate levels spends bandwidth on frames nobody sees and
          // competes with the refinement tiles for connections.
          updateWhenZooming={false}
        />
        <MapSizeFix />
        {/* The screen's only zoom affordance other than the wheel. Worth
            having here in a way it isn't on the node map: that map opens
            at the scale it's meant to be read at, this one is a deliberate
            journey from the whole planet to a hillside. */}
        <ZoomControl position="topleft" />
        <FitToGrid bounds={snapshot && snapshot.bounds} />
        <GlobalFieldLayer grid={snapshot} field={field} />
        {snapshot && (
          <RegionRefinement
            levels={snapshot.region_tiling}
            field={field}
            requestedRes={requestedRes}
            onStatusChange={handleRefinementStatus}
          />
        )}
        <CellClickCapture onPick={handlePick} />
        {selectionBounds && (
          <Rectangle bounds={selectionBounds} pathOptions={{ color: '#ff6a3d', weight: 1.5, fill: false }} />
        )}
      </MapContainer>

      <aside className="hud-frame sidebar sidebar--global">
        <GlobalControls
          snapshot={snapshot}
          status={status}
          field={field}
          onSelectField={setField}
          onRefresh={handleRefresh}
          refreshing={Boolean(building)}
          refinement={refinement}
          levels={snapshot && snapshot.region_tiling}
          requestedRes={requestedRes}
          onSelectRes={setRequestedRes}
          onZoomTo={handleZoomTo}
          worldOnlyRes={WORLD_ONLY_RES}
        />
      </aside>

      {/* Progress reporting comes in two shapes on purpose.
        *
        * With no snapshot yet there's nothing to interact with, so the
        * centred panel is the whole screen's content. But once a snapshot
        * is on the map, a refresh is a *background* event — the map is
        * fully usable meanwhile — and parking a panel in the middle of it
        * for the seven minutes a rebuild takes both obscures the data and,
        * before `pointer-events: none` below, swallowed every scroll and
        * drag aimed at the centre of the map. That made the map look like
        * a static image: the one place everyone reaches for to zoom was
        * the one place that didn't respond. So an in-progress refresh over
        * existing data gets an unobtrusive corner pill instead. */}
      {building && snapshot && (
        <div className="hud-frame global-pill mono">
          Refreshing world data &middot; {progressPct}%
        </div>
      )}

      {building && !snapshot && (
        <div className="hud-frame global-progress">
          <div className="eyebrow">Building the world risk surface</div>
          <div className="global-progress__bar">
            <div className="global-progress__fill" style={{ width: `${progressPct}%` }} />
          </div>
          <p className="global-progress__note mono">
            {progressPct}% &mdash; {status.progress ? status.progress.phase : 'starting'}. Pulling
            current conditions for every land cell on Earth, paced to stay inside Open-Meteo's free
            tier. Takes a few minutes; cached for 3 hours afterwards.
          </p>
        </div>
      )}

      {!snapshot && !building && !error && (
        <div className="hud-frame global-progress">
          <p className="global-progress__note mono">Loading world risk surface…</p>
        </div>
      )}

      {error && <div className="hud-frame global-progress global-progress--error">{error}</div>}

      <CellInspector
        cell={selection && selection.cell}
        resolutionDeg={selection && selection.resolutionDeg}
        onClose={() => setSelection(null)}
      />
    </div>
  );
}
