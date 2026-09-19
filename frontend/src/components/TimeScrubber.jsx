import React from 'react';

// <input type="datetime-local"> reads/writes "YYYY-MM-DDTHH:mm" in the
// browser's local time zone (no offset) — these convert to/from that
// exact shape so the input and the epoch-ms value the rest of the app
// uses agree on what moment is selected.
function msToLocalInputValue(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function localInputValueToMs(value) {
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

// Lets the sensor-network map be scrubbed back to any point in its
// recorded history, rather than only ever showing the latest reading per
// node. `rangeMs` is the [min, max] timestamp bound (as epoch ms) across
// all readings in wildfire.db; `valueMs` is the instant currently being
// viewed, or null while live. The parent (App.jsx) is what actually
// re-fetches nodes for `valueMs` via api.getLatestNodes(asOf) — this
// component only owns the control itself.
export default function TimeScrubber({ rangeMs, valueMs, onScrub, onGoLive }) {
  if (!rangeMs) return null;
  const [min, max] = rangeMs;
  const isLive = valueMs == null;
  const displayValue = isLive ? max : valueMs;

  function handleDateTimeChange(e) {
    const ms = localInputValueToMs(e.target.value);
    if (ms == null) return;
    onScrub(Math.min(max, Math.max(min, ms)));
  }

  return (
    <div className="hud-frame time-scrubber">
      <button
        className={`btn btn--ghost time-scrubber__live ${isLive ? 'btn--active' : ''}`}
        onClick={onGoLive}
        disabled={isLive}
      >
        {isLive ? '● Live' : '▶ Go live'}
      </button>

      <input
        type="range"
        className="time-scrubber__slider"
        min={min}
        max={max}
        step={60000}
        value={displayValue}
        onChange={(e) => onScrub(Number(e.target.value))}
      />

      <input
        type="datetime-local"
        className="time-scrubber__datetime mono"
        min={msToLocalInputValue(min)}
        max={msToLocalInputValue(max)}
        step={60}
        value={msToLocalInputValue(displayValue)}
        onChange={handleDateTimeChange}
      />
    </div>
  );
}
