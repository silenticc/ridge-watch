// db/firebase.js — optional Firestore handle for the cloud mirror.
//
// The backend must keep working with no Firebase credentials at all: a
// fresh clone, an offline field laptop, or anyone who just wants the
// prototype running locally. So this module never throws on missing
// config — it exports `enabled: false` and sync.js degrades to a no-op,
// leaving SQLite as the sole database exactly as before.
//
// Credentials are found in this order:
//   1. FIREBASE_SERVICE_ACCOUNT_JSON  — the whole key file as one env var
//      (this is what you use on a host like Render/Railway, where you
//      can't ship a file).
//   2. GOOGLE_APPLICATION_CREDENTIALS — path to the key file.
//   3. serviceAccount.json, in this folder or in backend/.
// See FIREBASE_SETUP.md for how to get that file.

const fs = require('fs');
const path = require('path');

const BACKEND_DIR = path.join(__dirname, '..');

// Explicit path rather than cwd-relative, so the key and .env are found
// whether the backend is started from backend/ or from the repo root.
require('dotenv').config({ path: path.join(BACKEND_DIR, '.env') });

// Both are accepted: db/ keeps the credential with the rest of the
// database code, backend/ is where someone following an old note or a
// generic Firebase tutorial will drop it.
const DEFAULT_KEY_PATHS = [
  path.join(__dirname, 'serviceAccount.json'),
  path.join(BACKEND_DIR, 'serviceAccount.json'),
];

function loadCredential() {
  const inline = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (inline && inline.trim()) {
    try {
      return { source: 'FIREBASE_SERVICE_ACCOUNT_JSON', json: JSON.parse(inline) };
    } catch {
      console.warn('[firebase] FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON — ignoring it.');
    }
  }

  const candidates = process.env.GOOGLE_APPLICATION_CREDENTIALS
    ? [process.env.GOOGLE_APPLICATION_CREDENTIALS]
    : DEFAULT_KEY_PATHS;

  for (const keyPath of candidates) {
    if (!fs.existsSync(keyPath)) continue;
    try {
      return { source: keyPath, json: JSON.parse(fs.readFileSync(keyPath, 'utf8')) };
    } catch {
      console.warn(`[firebase] ${keyPath} is not valid JSON — ignoring it.`);
    }
  }

  return null;
}

let enabled = false;
let firestore = null;
let projectId = null;

const credential = loadCredential();

if (credential) {
  try {
    // firebase-admin v13+ is modular: the old `admin.firestore(app)`
    // namespace no longer exists on the root export, so import from the
    // /app and /firestore entry points instead.
    const { initializeApp, cert } = require('firebase-admin/app');
    const { getFirestore } = require('firebase-admin/firestore');

    const app = initializeApp({ credential: cert(credential.json) }, 'wildfire-mirror');
    firestore = getFirestore(app);
    // Undefined fields are pervasive here — every sensor field is nullable
    // and a partial reading is still worth storing — so don't make the
    // driver throw on them.
    firestore.settings({ ignoreUndefinedProperties: true });
    projectId = credential.json.project_id || null;
    enabled = true;
    console.log(`[firebase] cloud mirror enabled — project "${projectId}" (via ${credential.source})`);
  } catch (err) {
    console.warn(`[firebase] failed to initialise, staying local-only: ${err.message}`);
  }
} else {
  console.log('[firebase] no credentials found — running local-only (SQLite). See FIREBASE_SETUP.md.');
}

module.exports = { enabled, firestore, projectId };
