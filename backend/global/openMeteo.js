// global/openMeteo.js — chunked bulk fetching from Open-Meteo.
//
// Open-Meteo is the data source for this screen because it's the only
// global gridded weather API that needs no account, no API key and no
// tiling pipeline, and it accepts *many coordinates in one request*
// (`latitude=a,b,c&longitude=...`), which is what makes covering a few
// thousand land cells practical at all. Under the hood it serves ECMWF/
// GFS forecast fields and ERA5 reanalysis — both of which assimilate
// satellite observations, so this is satellite-derived data, just already
// gridded and quality-controlled rather than raw swaths we'd have to
// process ourselves.
//
// The two things this module exists to handle: the request has to be split
// into chunks (a URL with 2,400 coordinate pairs is neither accepted nor
// wise), and the free tier's *minutely* budget has to be respected
// proactively rather than discovered by getting 429'd.
//
// Measured empirically against the live API with this screen's exact
// parameters: roughly 500 locations per minute get through before the
// minutely limiter trips, and Open-Meteo charges by data volume, so a
// year-long archive query costs an order of magnitude more per location
// than a 32-day forecast one. Hence the token-bucket below in units of
// "location-days" rather than requests — the same limiter then paces both
// callers correctly without either needing to know about the other.

const CHUNK_SIZE = 150;
const CONCURRENCY = 2;

// Rate-limit waits are a minute each. For a background job — the world
// snapshot, the climatology build — being patient is strictly better than
// failing a twenty-minute build on its last chunk. For anything a user is
// waiting on, it's the opposite: eleven minutes of silent retrying is
// indistinguishable from a hang, and it holds a build slot the whole time.
// So callers choose, and interactive paths pass a low number and surface
// the failure instead. Non-rate-limit errors always give up quickly (they
// back off from 2s and are usually a real fault).
const MAX_ATTEMPTS = 10;

// Deliberately under the measured ceiling: a build that takes a few
// minutes in the background is fine, a build that trips the limiter and
// has to sit out a 60-second penalty is not.
const BUDGET_PER_MINUTE = 420;
const WINDOW_MS = 60000;

// Sliding-window token bucket. Not a queue — callers just await their
// turn, and because chunks are issued by a bounded pool the ordering
// stays fair enough for a background job.
const spend = [];

// Set the moment any caller actually gets a 429 back (see fetchWithRetry).
// The bucket above only tracks what *this process thinks* it has spent, so
// on its own it can't see that the real limit has already tripped — every
// other in-flight build (a concurrent tile, the world snapshot, another
// chunk of the same build) would keep sailing through its own `acquire()`
// call on the strength of a ledger that hasn't caught up, and re-trip the
// same 429 a moment later. This makes the real signal — "Open-Meteo itself
// just said no" — something every caller waits out together, instead of
// each one discovering it independently and re-tripping the limit in turn.
let blockedUntil = 0;

function reportRateLimited() {
  blockedUntil = Math.max(blockedUntil, Date.now() + WINDOW_MS + 5000);
}

async function acquire(cost) {
  for (;;) {
    const now = Date.now();
    if (now < blockedUntil) {
      await sleep(blockedUntil - now);
      continue;
    }
    while (spend.length && now - spend[0].at > WINDOW_MS) spend.shift();
    const used = spend.reduce((sum, s) => sum + s.cost, 0);
    if (used + cost <= BUDGET_PER_MINUTE || spend.length === 0) {
      spend.push({ at: now, cost });
      return;
    }
    // Wait until the oldest spend ages out of the window.
    await sleep(Math.max(250, WINDOW_MS - (now - spend[0].at) + 100));
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function chunk(array, size) {
  const out = [];
  for (let i = 0; i < array.length; i += size) out.push(array.slice(i, i + size));
  return out;
}

async function fetchWithRetry(url, { timeoutMs = 120000, maxAttempts = MAX_ATTEMPTS } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (res.status === 429) {
        // The minutely limiter only resets on a wall-clock minute
        // boundary, so exponential backoff from a few seconds just burns
        // attempts — wait the window out. Also tells every other caller
        // sharing this process to wait it out too — see `blockedUntil`.
        reportRateLimited();
        throw Object.assign(new Error('Open-Meteo minutely rate limit'), { rateLimited: true });
      }
      if (res.status >= 500) {
        throw new Error(`Open-Meteo responded ${res.status}`);
      }
      if (!res.ok) {
        // 4xx other than rate limiting means the request itself is wrong
        // (bad variable name, bad date range) — retrying can't fix it.
        const body = await res.text();
        throw Object.assign(new Error(`Open-Meteo ${res.status}: ${body.slice(0, 200)}`), {
          fatal: true,
        });
      }
      return await res.json();
    } catch (err) {
      if (err.fatal) throw err;
      lastError = err;
      if (attempt < maxAttempts) {
        await sleep(err.rateLimited ? WINDOW_MS + 5000 : 2000 * 2 ** (attempt - 1));
      }
    }
  }
  throw lastError;
}

// Runs `worker` over `items` with at most CONCURRENCY in flight, calling
// `onProgress` as each finishes so the UI can show a real progress bar
// instead of an indeterminate spinner for a minute.
async function mapWithConcurrency(items, worker, onProgress) {
  const results = new Array(items.length);
  let next = 0;
  let done = 0;

  async function run() {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index], index);
      done++;
      if (onProgress) onProgress(done, items.length);
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, run));
  return results;
}

// Open-Meteo returns a bare object for a single coordinate and an array
// for many; every response object carries `location_id` except the first.
// Normalizing that here keeps the callers from having to care.
function normalizeResponses(json, expectedCount) {
  const list = Array.isArray(json) ? json : [json];
  if (list.length !== expectedCount) {
    throw new Error(`Open-Meteo returned ${list.length} locations, expected ${expectedCount}`);
  }
  return list;
}

// Fetches one variable set for every cell, in chunks, and returns a flat
// array of raw location responses aligned 1:1 with `cells`.
// `costPerLocation` is how many budget units one coordinate in this
// request costs — ~1 for a month of daily data, ~12 for a year of it. See
// the token-bucket note at the top.
//
// `chunkSize` exists because cost and chunk size interact: a chunk whose
// total cost exceeds a whole minute's budget can't be paced into fitting,
// it can only be retried after a 429. So an expensive query has to ask
// for fewer locations at a time, not just wait longer between chunks.
async function fetchForCells({
  cells,
  endpoint,
  params,
  onProgress,
  costPerLocation = 1,
  chunkSize = CHUNK_SIZE,
  maxAttempts,
}) {
  const chunks = chunk(cells, chunkSize);

  const perChunk = await mapWithConcurrency(
    chunks,
    async (cellChunk) => {
      const query = new URLSearchParams({
        latitude: cellChunk.map((c) => c.lat).join(','),
        longitude: cellChunk.map((c) => c.lng).join(','),
        timezone: 'GMT',
        ...params,
      });
      await acquire(cellChunk.length * costPerLocation);
      const json = await fetchWithRetry(`${endpoint}?${query}`, { maxAttempts });
      return normalizeResponses(json, cellChunk.length);
    },
    (done, total) => {
      if (onProgress) onProgress(done / total);
    },
  );

  return perChunk.flat();
}

module.exports = { fetchForCells, fetchWithRetry, chunk, CHUNK_SIZE };
