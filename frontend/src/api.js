// api.js — thin fetch wrappers for the backend's 5-endpoint contract.
// The frontend never talks to the database directly (per plan section 3).

const BASE = '/api';

async function request(path, options = {}) {
  const res = await fetch(`${BASE}${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.json()).error || '';
    } catch {
      /* body wasn't JSON */
    }
    throw new Error(`${options.method || 'GET'} ${path} failed: ${res.status} ${detail}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

export const api = {
  // One row per node — the newest reading. Drives markers + heatmaps.
  // With `asOf` (ISO 8601), returns each node's newest reading at or before
  // that instant instead — powers the time-scrubber's playback.
  getLatestNodes: (asOf) => request(`/nodes/latest${asOf ? `?as_of=${encodeURIComponent(asOf)}` : ''}`),

  // Earliest/latest reading timestamp across the whole network — bounds
  // the time-scrubber's slider.
  getReadingsRange: () => request('/readings/range'),

  // The trained fire-risk model definition (backend/ml/train.py ->
  // model.json). Fetched once — risk is computed client-side from it, over
  // the interpolated field, not per-node on the backend. See riskModel.js.
  getRiskModel: () => request('/risk/model'),

  // Full history, optionally filtered.
  getReadings: (params = {}) => {
    const qs = new URLSearchParams(params).toString();
    return request(`/readings${qs ? `?${qs}` : ''}`);
  },

  // Full history for one node.
  getNodeHistory: (nodeId) => request(`/readings/${encodeURIComponent(nodeId)}`),

  // Add one record (manual entry form or, later, gateway ingestion).
  addReading: (payload) =>
    request('/readings', { method: 'POST', body: JSON.stringify(payload) }),

  // --- Global wildfire-risk screen (backend/global/) ---
  //
  // Nothing here touches the sensor network or the database — it's the
  // world-wide risk surface derived from public weather/reanalysis data,
  // used to plan where nodes should be deployed in the first place.

  // The full snapshot. Returns 202 with `cells: null` while the first
  // build is still running (it takes minutes, not milliseconds), so
  // callers must check for that rather than assuming cells are present.
  getGlobalRisk: () => request('/global/risk'),

  // Cheap poll target while a build is in flight — carries the progress
  // fraction the loading bar reads.
  getGlobalStatus: () => request('/global/status'),

  // FFDI danger classes, straight from the definition the backend scored
  // with, so any label on a fire-weather number can't drift from the data.
  getGlobalClasses: () => request('/global/classes'),

  // One fine-resolution refinement tile for a patch of the map. Returns a
  // 202 body (`{ state: 'building' }`, no `cells`) while the backend is
  // still computing it — tiles take ~15s, so callers poll rather than
  // holding a request open.
  getRegionTile: (res, row, col) =>
    request(`/global/region?res=${res}&row=${row}&col=${col}`),

  // Force a rebuild. Single-flight on the backend, so this is safe to
  // call repeatedly.
  refreshGlobal: () => request('/global/refresh', { method: 'POST' }),

  // Delete a single record (cleaning up bad test data).
  deleteReading: (id) => request(`/readings/${id}`, { method: 'DELETE' }),
};
