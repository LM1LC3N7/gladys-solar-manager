// -----------------------------------------------------------------------------
// What /data keeps across restarts (/data/solar-manager.json, mode 0600),
// never the API key (kept by Gladys): the pause after a 429, a 5xx or the
// daily budget; when the last live read and the last statistics read started
// (a restart never reads sooner); the requests of the UTC day; the refused
// key as two 8-bit prints of a salted hash; the energy counters (cursor,
// totals and the open window) and the source time of the last live values;
// the state of each index guard. Written through a temporary file (fsync), a rename and an
// fsync of the directory, one save after the other. A missing file is empty;
// a file that cannot be read (EACCES, EIO, EISDIR, too large) is NOT empty:
// never overwritten; one that does not parse is moved aside to `.bad` first.
// -----------------------------------------------------------------------------

import { open, readFile, rename, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const MAX_BYTES = 1024 * 1024;

export class StoreUnreadable extends Error {
  constructor(reason) {
    super(`/data unreadable (${reason})`);
    this.name = 'StoreUnreadable';
  }
}

export class FileStore {
  constructor({
    dir = process.env.DATA_DIR || '/data',
    name = 'solar-manager.json',
    fs = { open, readFile, rename, stat },
  } = {}) {
    this.path = join(dir, name);
    this.fs = fs; // injected by the tests (the fsync calls are counted there)
    this.queue = Promise.resolve();
  }

  /** The saved object; {} when the file does not exist; throws when it cannot be read. */
  async load() {
    let text;
    try {
      // The size first: a huge file is never read into memory.
      const info = await this.fs.stat(this.path);
      if (info.isDirectory?.()) throw Object.assign(new Error('EISDIR'), { code: 'EISDIR' });
      if (!(info.size <= MAX_BYTES)) throw new StoreUnreadable('too large');
      text = await this.fs.readFile(this.path, 'utf8');
    } catch (err) {
      if (err instanceof StoreUnreadable) throw err;
      if (err?.code === 'ENOENT') return {};
      throw new StoreUnreadable(err?.code ?? 'error');
    }
    // Grown between the two calls: still bounded.
    if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) throw new StoreUnreadable('too large');
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      // A torn or foreign file: set aside as `.bad` (kept for a look), never
      // overwritten in place; when it cannot be moved, it is unreadable.
      await this.setAside();
      return {};
    }
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
    // Valid JSON but not ours (an array, a number): set aside like a torn file.
    await this.setAside();
    return {};
  }

  /** Moves the file to `.bad`; when it cannot be moved, it is unreadable. */
  async setAside() {
    try {
      await this.fs.rename(this.path, `${this.path}.bad`);
    } catch (err) {
      throw new StoreUnreadable(err?.code ?? 'unparsable');
    }
  }

  /** Saves after the previous save (the last one always lands last). */
  save(data) {
    const write = async () => {
      const tmp = `${this.path}.tmp`;
      const handle = await this.fs.open(tmp, 'w', 0o600);
      try {
        await handle.writeFile(JSON.stringify(data), 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await this.fs.rename(tmp, this.path);
      // The rename itself reaches the disk only with the directory.
      const dir = await this.fs.open(dirname(this.path), 'r');
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
    };
    const job = this.queue.then(write, write);
    this.queue = job.catch(() => {});
    return job;
  }

  flush() {
    return this.queue;
  }
}

/** The same in memory (tests): `fail`, `hang` and `unreadable` simulate a bad volume. */
export function createMemoryStore(initial = {}) {
  const store = {
    data: structuredClone(initial),
    saves: 0,
    loads: 0,
    unreadable: false,
    hang: false,
    failSave: false,
    async load() {
      store.loads += 1;
      if (store.hang) return new Promise(() => {});
      if (store.unreadable) throw new StoreUnreadable('EIO');
      return structuredClone(store.data);
    },
    async save(next) {
      if (store.failSave) throw new Error('EROFS');
      store.saves += 1;
      store.data = structuredClone(next);
    },
    flush: async () => {},
  };
  return store;
}

// --- The state, repaired -------------------------------------------------------

const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const ID = /^[A-Za-z0-9_-]{3,24}$/;
const PAUSES = new Set(['rate', 'unavailable', 'budget']);
/** Sites kept in /data at most (the last ones written win). */
const SITES_KEPT = 5;
/** Buckets of the open window kept per site (2 hours of 5 minutes, and a margin). */
const SEEN_KEPT = 100;
const COUNTER_NAMES = ['production', 'import', 'export', 'consumption'];

/** The UTC day of a time: the daily budget counts from 00:00 UTC. */
export const dayOf = (now) => Math.floor(now / 86_400_000);

/** A wall time read back from /data: never in the future (a clock set back since). */
const past = (value, now) => (finite(value) && value > 0 ? Math.min(value, now) : null);

function guardState(state) {
  const last =
    state?.last && finite(state.last.value) && finite(state.last.at)
      ? { value: state.last.value, at: state.last.at }
      : null;
  const h = state?.held;
  const held =
    h &&
    (h.direction === 'up' || h.direction === 'down') &&
    [h.from, h.to, h.threshold, h.at].every(finite)
      ? { direction: h.direction, from: h.from, to: h.to, threshold: h.threshold, at: h.at }
      : null;
  return { last, held };
}

/** The persisted state, repaired; dates of the future brought back to `now`. */
export function normalizeMemory(raw, now) {
  const pause = raw?.pause;
  const refused = raw?.refused;
  const requests = raw?.requests;
  const sites = {};
  for (const [id, site] of Object.entries(isObject(raw?.sites) ? raw.sites : {}).slice(
    -SITES_KEPT,
  )) {
    if (!ID.test(id) || !isObject(site)) continue;
    const wh = {};
    for (const [counter, value] of Object.entries(isObject(site.wh) ? site.wh : {})) {
      if (COUNTER_NAMES.includes(counter)) {
        if (finite(value) && value >= 0) wh[counter] = value;
      }
    }
    // The cursor is a SOURCE time (the server's clock): never brought back to
    // the local clock, which may be wrong after a restart (no RTC); the app
    // checks it against the server's Date at the next statistics read.
    const cursor = finite(site.cursor) && site.cursor > 0 ? site.cursor : null;
    const seen = {};
    if (cursor !== null && isObject(site.seen)) {
      const times = Object.keys(site.seen)
        .map(Number)
        .filter((t) => Number.isSafeInteger(t) && t >= cursor && isObject(site.seen[t]))
        .sort((a, b) => a - b)
        .slice(-SEEN_KEPT);
      for (const t of times) {
        const entry = {};
        for (const counter of COUNTER_NAMES) {
          const value = site.seen[t][counter];
          if (finite(value) && value >= 0) entry[counter] = value;
        }
        seen[t] = entry;
      }
    }
    const at = cursor !== null && finite(site.at) && site.at > 0 ? site.at : cursor;
    sites[id] = { cursor, at, wh, seen };
  }
  const live = {};
  for (const [id, entry] of Object.entries(isObject(raw?.live) ? raw.live : {}).slice(
    -SITES_KEPT,
  )) {
    if (!ID.test(id) || !finite(entry?.t)) continue;
    live[id] = { t: entry.t, changedAt: past(entry.changedAt, now) ?? now };
  }
  const indexes = {};
  for (const [id, state] of Object.entries(isObject(raw?.indexes) ? raw.indexes : {}).slice(
    -SITES_KEPT * 2,
  )) {
    if (typeof id === 'string' && id.length <= 200 && id.startsWith('ext:')) {
      indexes[id] = guardState(state);
    }
  }
  return {
    pause:
      pause && PAUSES.has(pause.kind) && finite(pause.until) && pause.until > now
        ? { kind: pause.kind, until: pause.until }
        : null,
    lastAttemptAt: past(raw?.lastAttemptAt, now),
    lastRangeAt: past(raw?.lastRangeAt, now),
    refused:
      isObject(refused) &&
      typeof refused.salt === 'string' &&
      /^[0-9a-f]{32}$/.test(refused.salt) &&
      Array.isArray(refused.fp) &&
      refused.fp.length === 2 &&
      refused.fp.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
        ? { salt: refused.salt, fp: [...refused.fp] }
        : null,
    requests:
      isObject(requests) && requests.day === dayOf(now) && Number.isSafeInteger(requests.count)
        ? { day: requests.day, count: Math.max(0, requests.count) }
        : { day: dayOf(now), count: 0 },
    sites,
    live,
    indexes,
  };
}
