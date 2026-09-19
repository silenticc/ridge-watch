import React, { useEffect } from 'react';
import { MapContainer, TileLayer, useMap } from 'react-leaflet';
import NodeMarkersLayer from './NodeMarkersLayer.jsx';
import InterpolatedFieldLayer from './InterpolatedFieldLayer.jsx';

const DEFAULT_CENTER = [39.5, -121.5]; // Northern CA foothills — arbitrary default
const DEFAULT_ZOOM = 10;

// Leaflet measures its container the instant it's created. In a flexbox
// layout the container often hasn't settled into its final size yet at
// that point, so Leaflet caches a stale size — the map then visually
// overflows/overlaps sibling panels until something forces a recompute.
// This recomputes it right after first paint and on every window resize.
function MapSizeFix() {
  const map = useMap();
  useEffect(() => {
    const fix = () => map.invalidateSize();
    const raf = requestAnimationFrame(fix);
    const timeout = setTimeout(fix, 250); // fonts/layout can settle a beat later
    window.addEventListener('resize', fix);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timeout);
      window.removeEventListener('resize', fix);
    };
  }, [map]);
  return null;
}

export default function MapView({
  nodes,
  onSelectNode,
  mapRef,
  activeLayer,
  showMarkers,
  riskModel,
  referenceTimeMs,
}) {
  return (
    <MapContainer
      center={DEFAULT_CENTER}
      zoom={DEFAULT_ZOOM}
      zoomControl={false}
      style={{ height: '100%', width: '100%' }}
      ref={mapRef}
    >
      <TileLayer
        attribution="Tiles &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics"
        url="https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
        maxZoom={19}
      />

      <MapSizeFix />

      {activeLayer !== 'off' && (
        <InterpolatedFieldLayer nodes={nodes} field={activeLayer} riskModel={riskModel} />
      )}
      {showMarkers && (
        <NodeMarkersLayer nodes={nodes} onSelectNode={onSelectNode} referenceTimeMs={referenceTimeMs} />
      )}
    </MapContainer>
  );
}
