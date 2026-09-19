# `db/` — storage layer

Everything that owns data lives here. The rest of the backend knows only
`require('../db')`; nothing outside this folder touches SQLite or Firebase
directly.

| file | what it is |
| --- | --- |
| `index.js` | SQLite connection, schema, and migrations. The folder's entry point — `require('../db')` resolves here. |
| `firebase.js` | Finds Firebase credentials, or doesn't. Exports `enabled: false` when there are none. |
| `sync.js` | The Firestore mirror: pushes local writes up, pulls other machines' writes down. |
| `wildfire.db` | The database itself. Gitignored — it's data, not code. |
| `FIREBASE_SETUP.md` | How to turn the mirror on, from zero. |

## The two-layer arrangement

SQLite is the database. Every read the API serves comes out of it, at
SQLite speed, and the backend runs perfectly well with the network
unplugged — which matters, because the thing posting readings is a gateway
sitting on a ridge.

Firestore is a *mirror* beside it, not a replacement. It exists for one
reason: `wildfire.db` is gitignored, so copying this project to another
computer gives you the code and an empty database. With the mirror on,
that second machine fills itself from the cloud on first boot and then
receives new readings live.

It is off until you add a credential. Without one you get a plain
local-only backend, exactly as before the mirror existed.

## Identity, and why `id` never leaves this machine

`readings.id` is an `AUTOINCREMENT`, so row 41 means a *different reading*
on every computer. Mirroring it would corrupt the shared history the
moment two machines both wrote.

So each reading also gets a `uid` (a UUID), assigned in
`routes/readings.js` at the single point where readings enter the system.
That `uid` is the Firestore document id, and pulls are `INSERT OR IGNORE`
on it. A row round-tripping back to the machine that wrote it is therefore
a no-op rather than a duplicate, and the two directions cannot chase each
other in a loop.

## Schema

Three tables, all created on boot by `index.js`:

- **`readings`** — one row per measurement. Every sensor field is nullable;
  a partial reading is still worth keeping. `cloud_synced = 0` marks a row
  the mirror hasn't accepted yet.
- **`nodes`** — node id, label, install date.
- **`sync_state`** — how far the mirror has pulled, so a restart resumes
  instead of re-reading the whole collection.

Migrations run in `index.js` on every boot and are all idempotent, so an
older `wildfire.db` upgrades itself in place rather than needing a reset.

## Checking on it

```bash
curl localhost:4000/api/sync/status
```

`enabled: false` means no credential was found. `readings_pending_upload`
above 0 for more than a minute means uploads are failing — look for a
`[sync] ... failed` line in the server log.
