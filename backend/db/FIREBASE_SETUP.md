# Firebase cloud mirror — setup

`db/wildfire.db` is gitignored, so cloning this repo onto a second computer gives
you the code and an **empty** database. The cloud mirror fixes that: SQLite
stays the database the app reads and writes, and a Firestore copy rides
alongside it so every machine running this backend converges on the same
readings.

Nothing here is required. With no credentials the backend logs
`running local-only (SQLite)` and behaves exactly as it did before.

---

## One time — create the Firebase project

1. Go to <https://console.firebase.google.com> and click **Add project**.
   - Name it something like `wildfire-ridge-watch`.
   - Google Analytics: **off** (nothing here uses it).
2. In the left sidebar: **Build → Firestore Database → Create database**.
   - Start in **production mode** (rules below lock it down; the backend uses
     a service account, which bypasses rules entirely).
   - Pick the location closest to you. **This cannot be changed later.**
3. Gear icon → **Project settings → Service accounts** tab.
4. Click **Generate new private key** → **Generate key**. A `.json` file
   downloads.
5. Rename that file to `serviceAccount.json` and put it in this `backend/db/`
   folder, next to `sync.js`. (`backend/` works too — both are checked.)

That file is a **private credential** — anyone holding it has full read/write
access to your database. It is already in `.gitignore`; never commit it, and
never paste it into a chat or issue.

## Start the backend

```bash
cd backend
npm install
npm start
```

You should see:

```
[firebase] cloud mirror enabled — project "wildfire-ridge-watch" (via .../db/serviceAccount.json)
Wildfire backend listening on http://localhost:4000
[sync] pushed 855 reading(s) to Firestore
```

That last line is your existing local history being uploaded. Check it landed
at <https://console.firebase.google.com> → Firestore → `readings`.

---

## Setting up the second computer

1. Clone/copy the project as usual.
2. Copy `serviceAccount.json` into its `backend/db/` folder — by USB stick, or
   AirDrop, or a password manager's secure-note. **Not** through the git repo.
3. `cd backend && npm install && npm start`

On boot, its empty `wildfire.db` fills itself from Firestore:

```
[sync] pulled 855 reading(s)
```

From then on the two machines stay in step live — a reading posted on one
appears on the other within a second or two, no restart needed.

To confirm a machine really is connected rather than quietly local-only:

```bash
curl localhost:4000/api/sync/status
```

```json
{
  "enabled": true,
  "running": true,
  "readings_total": 855,
  "readings_pending_upload": 0,
  "readings_cursor": 1758196338000
}
```

`enabled: false` means it never found the key file. `readings_pending_upload`
above 0 for more than a minute means uploads are failing — check the
`[sync] ... failed` line in the server log.

---

## Deploying where you can't ship a file

On a host like Render or Railway there's nowhere to put `serviceAccount.json`.
Paste the whole file's contents into an environment variable instead:

```
FIREBASE_SERVICE_ACCOUNT_JSON={"type":"service_account","project_id":"...", ...}
```

`GOOGLE_APPLICATION_CREDENTIALS=/path/to/key.json` also works if you'd rather
point at a file somewhere else. See `.env.example`.

---

## Security rules

The backend authenticates as a service account, which **bypasses security
rules completely** — so the rules only govern anything connecting directly
from a browser. Nothing currently does, so deny everything:

Firestore → **Rules** tab:

```
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} {
      allow read, write: if false;
    }
  }
}
```

This is the safe default. If you later add a browser-side live map that reads
Firestore directly, loosen it deliberately then — don't leave it open now.

---

## How it works, briefly

`sync.js` is the whole mechanism; `db/README.md` covers the layout.

- **Identity.** Each reading gets a `uid` (a UUID) when it enters the system,
  and that `uid` is its Firestore document id. The SQLite `id` column is a
  per-machine `AUTOINCREMENT` and is deliberately *never* mirrored — row 41
  means a different reading on each computer.
- **Up.** Every `POST /api/readings` writes to SQLite, responds immediately,
  and pushes to Firestore in the background. The response never waits on the
  network and never fails because of it.
- **Offline.** A row that hasn't reached the cloud has `cloud_synced = 0`.
  A retry runs every 60 seconds, so a gateway posting from a ridge with no
  signal loses nothing — the backlog uploads when the connection returns.
- **Down.** A Firestore listener watches for documents whose server-assigned
  `updated_at` is newer than the cursor in the `sync_state` table. On a fresh
  clone that cursor is 0, so the first snapshot is the entire history; after
  that, each snapshot is a live change from another machine. Inserts are
  `INSERT OR IGNORE` on `uid`, so a row round-tripping back to the machine
  that wrote it is a no-op — the two directions can't loop.
- **Deletes** propagate too: `DELETE /api/readings/:id` removes the Firestore
  document, otherwise the next pull would faithfully restore what you deleted.

### Cost

Firestore's free tier is 50k reads, 20k writes and 1 GiB/day. One reading is
one write; steady-state pulls only fetch what actually changed. A handful of
mesh nodes will not come close to the free tier.

### What is *not* mirrored

`global/cache/` — the world-wide risk surface — stays local. It is derived
from public weather data and regenerates itself, so mirroring it would cost
writes to duplicate something each machine can rebuild.
