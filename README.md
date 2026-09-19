# Ridge Watch — Wildfire Sensor Network (Frontend Prototype)

Implements `frontend_prototype_plan.md` in full: SQLite-backed Express API,
a satellite map with toggleable measurement layers, "latest reading per
node" markers, and a manual add-record form (with click-to-place and a
random test-data generator) so the UI works before real hardware exists.

Plus a second screen — **Global risk** — that maps wildfire risk for the
whole world from public satellite-derived weather data (no nodes involved),
so you can see which regions are worth putting a network in. Zoom into one
and it computes finer detail for that area on demand.

## Structure

```
wildfire-frontend/
├── backend/     Express + SQLite API (readings CRUD + a fire-risk model endpoint)
│   ├── db/      the storage layer: SQLite schema + the optional Firestore mirror
│   └── global/  world risk surface from Open-Meteo (planning, not sensing)
└── frontend/    React + react-leaflet map UI (Vite), incl. client-side fire-risk inference
```

## Run it

Requires Node.js 18+. Two terminals:

```bash
# Terminal 1 — backend (http://localhost:4000)
cd backend
npm install
npm run dev

# Terminal 2 — frontend (http://localhost:5173)
cd frontend
npm install
npm run dev
```

Open `http://localhost:5173`. The Vite dev server proxies `/api/*` to the
backend, so there's no CORS setup needed. The SQLite file is created
automatically at `backend/db/wildfire.db` on first run.

## Sharing the database across computers

`backend/db/wildfire.db` is gitignored, so copying this project to a second computer
gives you the code and an empty database. To carry the readings across,
there is an optional Firestore mirror: SQLite stays the database the app
reads and writes — full speed, works offline — and a cloud copy rides
alongside it, so every machine running this backend converges on the same
history and sees new readings live.

It is off until you add a credential, and the backend runs exactly as
before without one. Setup is about five minutes:
**[backend/db/FIREBASE_SETUP.md](backend/db/FIREBASE_SETUP.md)**.

```bash
curl localhost:4000/api/sync/status   # is the mirror on? anything still uploading?
```

The **Global risk** screen builds its world snapshot on first visit. That
takes about seven minutes — Open-Meteo's free tier passes ~500 locations a
minute and there are ~2,330 land cells — so the screen shows a real
progress bar rather than blocking. Afterwards it's cached on disk for 3
hours and across restarts, so you pay that once.

Sanity-check the API directly, per the plan's build order (step 1):

```bash
curl -X POST http://localhost:4000/api/readings \
  -H "Content-Type: application/json" \
  -d '{"node_id":"CAPSULE-01","lat":39.5,"lng":-121.5,"temperature":26.4,"humidity":31,"pressure":1012,"iaq":45,"battery_pct":88}'

curl http://localhost:4000/api/nodes/latest
```

## Using the app

### Global risk screen

Switch screens with the **Sensor network / Global risk** tabs in the top bar.

- **Three layers**: *Wildfire risk* (the combined index), *Fire weather*
  (McArthur FFDI from today's conditions alone), and *Fuel availability*
  (is there anything here to burn).
- **Zoom and pan freely**, exactly like the sensor-network map. Past zoom 6
  the backend starts computing a finer risk grid for whatever you're looking
  at — 2.5° world grid → 1° → 0.5° → 0.25° → 0.125° → 0.0625° (~7 km) as you
  go in. Tiles take ~15 seconds each and arrive progressively; the sidebar's
  **Cell size** line says which one you're currently seeing, in degrees and
  in km, so the map never implies more precision than it has. Refined areas
  are cached, so going back is instant.
- **Or pick the cell size yourself.** The sidebar's cell-size picker pins a
  resolution instead of letting the zoom choose — useful in both directions:
  pin 1° over a continent to stop the map spending API budget refining
  ground you only wanted the shape of, or pin 0.0625° to go as fine as the
  data goes here. If the current view is too wide to afford the size you
  picked, it says so and offers a button that zooms in far enough.
- **Click any cell** for the inspector: the risk number, its band, and the
  drivers behind it (temperature, humidity, wind, 30-day rainfall, soil
  moisture, annual rainfall). A heatmap tells you *where*; siting a node
  turns on *why*. The outlined square shows exactly which cell — and how
  small it has become — you're reading.
- **Why the colours are banded, not a smooth ramp**: the 0–100 scale is
  anchored to the FFDI danger classes, which are exponential, so on a linear
  ramp almost every land cell on Earth lands in the bottom fifth of the scale
  and renders as the same near-black green. Values are mapped through band
  edges (2 / 5 / 12 / 24 / 50) with each band taking an equal share of the
  colour scale, so somewhere at risk 8 — worth a look — no longer looks
  identical to somewhere at risk 0.5.
- **Why risk isn't just fire weather**: the Sahara maxes out every
  fire-weather variable there is and essentially never has a landscape
  fire, because there's nothing to burn. Risk is `fire weather × fuel
  availability` for that reason. If you see a warning that the fuel
  climatology hasn't been built, run `npm run build:fuel` in `backend/`
  (a few minutes, once) — without it the map is actively misleading. One
  is checked in already, so this is only needed if you want fuller
  coverage of narrow islands.
- Full data sources, the model, and its limitations: **`backend/global/README.md`**.

### Sensor network screen

- **Measurement layer** (top of the sidebar): a single exclusive selector —
  Off, Temperature, Humidity, Pressure, Gas/VOC, Fire Risk. Only one field
  is ever shown at a time, each with its own color scale (blue→red for
  temperature, white→dark blue for humidity, pale cyan→indigo for
  pressure, brown→green for gas/VOC, green→red for fire risk — see the
  live legend under the selector, which shows the field's operational
  range and units). A "Node markers" checkbox independently controls
  whether the per-node pins are shown.
- **Fire Risk layer**: unlike the other four (which show a raw
  measurement), this one runs a trained model over the *interpolated*
  temperature/humidity/pressure/gas field — not each node's own reading in
  isolation — so a dangerous pocket forming between a hot/dry node and a
  smoky one nearby shows up even though neither node's own reading alone
  would flag it. See `ARCHITECTURE.md` section 5.5 for how.
- **How the heatmap works**: instead of a separate glowing circle per node,
  the layer is one continuous interpolated field — every point on the map
  blends contributions from all nodes weighted by distance, so readings
  from nearby nodes merge into a single shape rather than staying as
  isolated blobs. It's still a client-side stand-in for true spatial
  interpolation (kriging/IDW), not the real thing — see the note below.
- **Add record** (bottom-left): opens the manual-entry form. "Set location
  by clicking the map" drops a pin and fills lat/lng for you; you can also
  type coordinates directly.
- **Generate test data** (bottom-left): posts a few random-walked readings
  for five fixed test nodes (`CAPSULE-01`..`05`) so you can see markers and
  the interpolated layers populated without filling out the form repeatedly.
- **Sidebar node list**: one row per node with a freshness dot (green =
  seen in the last hour, amber = last day, red = older). Click a row — or a
  marker — to fly the map to that node and open its popup.

## Notes on what's real vs. a placeholder

- The measurement layer uses inverse-distance-weighted (IDW) interpolation
  of the current latest-per-node readings, rasterized to a small canvas and
  dropped on the map as a single lat/lng-anchored image. Unlike a simple
  blended average, IDW keeps each node's own reading dominant right at its
  location and only blends with neighbors as you move away — so a hot node
  next to normal ones shows up as a distinct spot, which is the point of
  this layer. It's still not true kriging (no spatial-autocorrelation
  modeling), but it now genuinely preserves local anomalies instead of
  averaging them away — see plan sections 4.2, 7, 8 for the intended
  eventual upgrade to server-rendered raster tiles.
- Each field's color scale and operational range are fixed in
  `frontend/src/constants.js` (`MEASUREMENT_FIELDS`), so the legend stays
  stable regardless of what a given batch of test/live data looks like.
  Gas/VOC uses the BME680's raw resistance convention (higher Ω = cleaner
  air), noted directly in the legend.

## Environment note

The original prototype (everything except the Global risk screen) was
written and syntax-checked in a sandboxed environment without
package-registry access, so `npm install` and a live dev server were never
run end-to-end against it. It follows the plan's contracts exactly (schema,
5 endpoints, component tree) and standard Express/better-sqlite3/
react-leaflet APIs. If anything doesn't line up, tell me the error.

The Global risk screen was built with network access: its dependencies are
installed, the frontend builds, and its snapshot has been generated
end-to-end against the live Open-Meteo API, so the rate-limit pacing and
the ~7-minute build figure are measured rather than estimated.
