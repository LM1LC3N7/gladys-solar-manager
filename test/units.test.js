// -----------------------------------------------------------------------------
// The pure parts: configuration, answers of the API, energy buckets, /data
// repair, and the HTTPS transport (on a local HTTP server: size, time, abort).
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { apiKeyOf, normalizeConfig, smIdOf } from '../src/config.js';
import { countBuckets, kwhOf, rangeWindow } from '../src/energy.js';
import {
  SolarError,
  createTransport,
  parseJson,
  parseRetryAfter,
  statusError,
} from '../src/http.js';
import { num, parseRange, parseStream } from '../src/model.js';
import { dayOf, normalizeMemory } from '../src/store.js';
import { API_KEY, BUCKET, MINUTE, START } from './helpers/app.js';

test('config: the key and the smId are checked, numbers bounded', () => {
  assert.equal(apiKeyOf(` ${API_KEY} `), API_KEY);
  for (const bad of ['short', 'with space key', 'line\nbreak-key', 'x'.repeat(513), 42, null]) {
    assert.equal(apiKeyOf(bad), '', String(bad));
  }
  assert.equal(smIdOf('SM_01-ab'), 'SM_01-ab');
  for (const bad of ['ab', '../etc', 'a.b.c', 'a:b:c', 'x'.repeat(25), 'a/bc', '']) {
    assert.equal(smIdOf(bad), '', bad);
  }
  const config = normalizeConfig({
    api_key: API_KEY,
    sm_id: 'SM1',
    poll_seconds: 5,
    max_power_kw: 'x',
  });
  assert.equal(config.pollMs, 60_000);
  assert.equal(config.maxKw, 36);
  assert.equal(config.problem, undefined);
  assert.equal(normalizeConfig({ api_key: API_KEY, poll_seconds: true }).pollMs, 60_000);
  assert.equal(normalizeConfig({}).problem, 'missing_key');
  assert.equal(normalizeConfig({ api_key: 'a b' }).problem, 'bad_key');
  assert.equal(normalizeConfig({ api_key: API_KEY }).problem, 'missing_id');
  assert.equal(normalizeConfig({ api_key: API_KEY, sm_id: '..' }).problem, 'bad_id');
});

test('model: strict numbers, never 0 from null, "" or text', () => {
  assert.equal(num(0), 0);
  for (const bad of [null, '', '12', true, NaN, Infinity, undefined])
    assert.equal(num(bad), undefined);
  const { t, values } = parseStream({
    t: '2026-06-15T10:00:00.000Z',
    pW: 0,
    cW: '',
    soc: 99.6,
    iW: -1,
  });
  assert.equal(t, Date.UTC(2026, 5, 15, 10));
  assert.equal(values.pv_power, 0);
  assert.equal(values.consumption_power, undefined);
  assert.equal(values.battery_level, 100);
  assert.equal(values.import_power, undefined);
  assert.equal(parseStream({ pW: 1 }).t, undefined);
  assert.throws(() => parseStream([]), SolarError);
  assert.throws(() => parseStream(null), SolarError);
});

test('model: statistics sorted, bounded, unreadable entries dropped', () => {
  const parsed = parseRange({
    interval: 300,
    data: [
      { t: '2026-06-15T10:05:00Z', pWh: 5, cWh: 'x' },
      { t: 'nope', pWh: 1 },
      null,
      { t: '2026-06-15T10:00:00Z', pWh: 0, iWh: 2 },
    ],
  });
  assert.equal(parsed.interval, 300);
  assert.deepEqual(
    parsed.buckets.map((b) => [b.t, b.wh]),
    [
      [Date.UTC(2026, 5, 15, 10, 0), { production: 0, import: 2 }],
      [Date.UTC(2026, 5, 15, 10, 5), { production: 5 }],
    ],
  );
  const many = parseRange({
    data: Array.from({ length: 1500 }, (_, i) => ({
      t: new Date(i * BUCKET).toISOString(),
      pWh: 1,
    })),
  });
  assert.equal(many.buckets.length, 1000);
  assert.equal(many.interval, undefined);
  assert.throws(() => parseRange({ data: 'x' }), SolarError);
});

const HOUR = 60 * MINUTE;
const bucket = (t, wh) => ({ t, wh });
/** Full 100 Wh buckets from `from` (included) to `to` (excluded). */
const full = (from, to, wh = { production: 100 }) => {
  const list = [];
  for (let t = from; t < to; t += BUCKET) list.push(bucket(t, { ...wh }));
  return list;
};
/** One statistics read: the window of the site, then the count (as the app does). */
function read(site, serverNow, answer, extra = {}) {
  const { from, to } = rangeWindow(site, serverNow, { stepMs: BUCKET });
  const buckets = typeof answer === 'function' ? answer(from, to) : answer;
  return countBuckets(site, buckets, { stepMs: BUCKET, serverNow, from, to, maxKw: 36, ...extra });
}
// A cursor on the 5-minute grid, two hours before START.
const C0 = Math.floor((START - 2 * HOUR) / BUCKET) * BUCKET;
const placed = { cursor: C0, at: C0, wh: { production: 0 }, seen: {} };

test('energy: the first answer places the cursor (end of a bucket); each bucket counted once; never a drop', () => {
  const now = START;
  const t0 = Math.floor((now - 30 * MINUTE) / BUCKET) * BUCKET;
  const buckets = full(t0, t0 + 6 * BUCKET);
  const first = read(undefined, now, buckets, { seed: { production: 7000 } });
  assert.equal(first.counted, 0);
  assert.equal(first.placed, true);
  assert.equal(first.site.wh.production, 7000, 'seeded from Gladys');
  assert.ok(first.site.cursor <= now - 10 * MINUTE, 'only settled buckets');
  assert.equal(first.site.cursor, t0 + 4 * BUCKET, 'the end of the last settled bucket');
  const later = now + 15 * MINUTE;
  const more = full(t0, t0 + 9 * BUCKET);
  const second = read(first.site, later, more);
  assert.equal(second.site.wh.production, 7000 + second.counted * 100);
  assert.equal(
    second.counted,
    (later - 10 * MINUTE - first.site.cursor - (later % BUCKET)) / BUCKET,
  );
  assert.ok(second.counted >= 2);
  // Every bucket counted after the cursor: none of the first answer.
  assert.deepEqual(
    Object.keys(second.site.seen).map(Number),
    more.map((b) => b.t).filter((t) => t >= first.site.cursor && t + BUCKET <= later - 10 * MINUTE),
  );
  // The same answer again: nothing counted twice.
  const third = read(second.site, later, more);
  assert.equal(third.counted, 0);
  assert.equal(third.site.wh.production, second.site.wh.production);
  assert.equal(first.site.wh.production, 7000, 'the old state untouched');
  assert.equal(kwhOf(1234.4), 1.234);
});

test('energy: out of bounds, negative, off the grid: not counted', () => {
  const now = START;
  // 36 kW x 5 min = 3 kWh + 50 Wh.
  const top = (36 * 1000 * 5) / 60 + 50;
  const odd = [
    bucket(C0, { production: top }),
    bucket(C0 + BUCKET, { production: top + 1 }),
    bucket(C0 + 2 * BUCKET, { production: -1 }),
    bucket(C0 + 3 * BUCKET + 60_000, { production: 100 }),
  ];
  const out = read(placed, now, odd);
  assert.equal(out.site.wh.production, top);
  assert.equal(out.skipped, 2);
});

test('energy: a bucket twice in one answer counts once (the smaller value)', () => {
  const twice = [
    bucket(C0, { production: 100 }),
    bucket(C0, { production: 100 }),
    bucket(C0 + BUCKET, { production: 100 }),
    bucket(C0 + BUCKET, { production: 150 }),
  ];
  const out = read(placed, START, twice);
  assert.equal(out.site.wh.production, 200, 'never 300 Wh for two buckets of 100 Wh');
  // The same again: nothing more; the larger value later: only the growth.
  const again = read(out.site, START, twice);
  assert.equal(again.site.wh.production, 200);
});

test('energy: missing, empty or late buckets are waited for 2 hours, then left; only growth added', () => {
  const now = START;
  const late = C0 + 5 * BUCKET;
  const empty = C0 + 6 * BUCKET;
  const partial = C0 + 7 * BUCKET;
  const first = read(placed, now, (from, to) =>
    full(from, to)
      .filter((b) => b.t !== late)
      .map((b) =>
        b.t === empty
          ? bucket(empty, {})
          : b.t === partial
            ? bucket(partial, { production: 40 })
            : b,
      ),
  );
  const settled = (now - 10 * MINUTE - C0 - (now % BUCKET)) / BUCKET;
  assert.equal(first.site.wh.production, (settled - 3) * 100 + 40);
  // 15 minutes later the cloud has them all: each counted, to its full value, once.
  const second = read(first.site, now + 15 * MINUTE, (from, to) => full(from, to));
  const settled2 = settled + 3;
  assert.equal(second.site.wh.production, settled2 * 100, 'absent, empty, partial: completed');
  // Read again 3 hours later: the cursor closes them; nothing twice.
  const third = read(second.site, now + 3 * HOUR, (from, to) => full(from, to));
  const settled3 = (now + 3 * HOUR - 10 * MINUTE - C0 - (now % BUCKET)) / BUCKET;
  assert.equal(third.site.wh.production, settled3 * 100);
  assert.ok(third.site.cursor >= now + HOUR - BUCKET, 'closed after 2 hours');
  assert.ok(Object.keys(third.site.seen).every((t) => Number(t) >= third.site.cursor));
});

test('energy: a bucket still missing after 2 hours is left out, never counted later', () => {
  const now = START;
  const gone = C0 + BUCKET;
  const without = (from, to) => full(from, to).filter((b) => b.t !== gone);
  const first = read(placed, now + HOUR, without);
  assert.equal(first.lost, 1, 'said in the log');
  assert.ok(first.site.cursor > gone);
  const total = first.site.wh.production;
  // It arrives at last: before the cursor, never counted.
  const second = read(first.site, now + HOUR, (from, to) => [
    bucket(gone, { production: 100 }),
    ...without(from, to),
  ]);
  assert.equal(second.site.wh.production, total);
});

test('energy: the window starts at the cursor, at most 6 hours, never past the look-back', () => {
  const now = START;
  assert.deepEqual(rangeWindow(placed, now, { stepMs: BUCKET }), { from: C0, to: now });
  const old = { cursor: C0 - 24 * HOUR };
  assert.deepEqual(rangeWindow(old, now, { stepMs: BUCKET }), {
    from: C0 - 24 * HOUR,
    to: C0 - 18 * HOUR,
  });
  const lost = rangeWindow({ cursor: C0 - 5 * 24 * HOUR }, now, { stepMs: BUCKET });
  assert.ok(lost.from >= now - 2 * 24 * HOUR && lost.from < now - 2 * 24 * HOUR + BUCKET);
  assert.ok((lost.from - C0) % BUCKET === 0, 'kept on the grid of the cursor');
  // Counted from the look-back: the older buckets are lost, the cursor jumps.
  const out = read({ cursor: C0 - 5 * 24 * HOUR, wh: { production: 0 } }, now, (from, to) =>
    full(from, to),
  );
  assert.equal(out.site.wh.production, ((lost.to - lost.from) / BUCKET) * 100);
  assert.equal(out.site.cursor, lost.to);
  // A cursor more than an hour ahead of the server's clock: placed again, nothing counted.
  const ahead = { cursor: now + 2 * HOUR, wh: { production: 500 } };
  const again = read(ahead, now, (from, to) => full(from, to));
  assert.equal(again.placed, true);
  assert.equal(again.site.wh.production, 500);
  assert.ok(again.site.cursor <= now - 10 * MINUTE);
});

test('/data repaired: future dates brought back, a pause past its end dropped, junk ignored', () => {
  const now = START;
  const memory = normalizeMemory(
    {
      pause: { kind: 'rate', until: now + 1000 },
      lastAttemptAt: now + 99 * MINUTE,
      refused: { salt: 'x', fp: [1, 2] },
      requests: { day: dayOf(now) - 1, count: 5 },
      sites: {
        '../x': { cursor: 1 },
        SM1: { cursor: now + 5000, wh: { production: -1, import: 3 } },
      },
      live: { SM1: { t: 5 } },
      indexes: { 'ext:a': { last: { value: 1, at: 2 }, held: { direction: 'sideways' } }, bad: {} },
      __proto__: { polluted: true },
    },
    now,
  );
  assert.deepEqual(memory.pause, { kind: 'rate', until: now + 1000 });
  assert.equal(memory.lastAttemptAt, now);
  assert.equal(memory.refused, null);
  assert.deepEqual(memory.requests, { day: dayOf(now), count: 0 });
  assert.deepEqual(memory.sites, {
    SM1: { cursor: now + 5000, at: now + 5000, wh: { import: 3 }, seen: {} },
  });
  // The cursor is a source time: never brought back to the local clock.
  const window = normalizeMemory(
    {
      sites: {
        SM1: {
          cursor: now + HOUR,
          at: now + 2 * HOUR,
          wh: {},
          seen: { [now]: { production: 1 }, [now + HOUR]: { production: 2, x: 1, import: -1 } },
        },
      },
    },
    now - HOUR,
  );
  assert.deepEqual(window.sites.SM1, {
    cursor: now + HOUR,
    at: now + 2 * HOUR,
    wh: {},
    seen: { [now + HOUR]: { production: 2 } },
  });
  assert.deepEqual(memory.indexes, { 'ext:a': { last: { value: 1, at: 2 }, held: null } });
  assert.equal(normalizeMemory({ pause: { kind: 'rate', until: now - 1 } }, now).pause, null);
  assert.equal(normalizeMemory(null, now).sites.constructor, Object);
});

test('http: status classes; a 401 is a refused key on the live read only; 403 never', () => {
  const now = START;
  assert.equal(statusError({ status: 200 }, { primary: true, now }), undefined);
  assert.equal(statusError({ status: 401 }, { primary: true, now }).kind, 'refused');
  assert.equal(statusError({ status: 401 }, { primary: false, now }).kind, 'denied');
  assert.equal(statusError({ status: 403 }, { primary: true, now }).kind, 'denied');
  assert.equal(statusError({ status: 503 }, { primary: true, now }).kind, 'unavailable');
  assert.equal(statusError({ status: 404 }, { primary: true, now }).kind, 'http');
  const limited = statusError(
    { status: 429, headers: { 'retry-after': '120' } },
    { primary: true, now },
  );
  assert.equal(limited.kind, 'rate_limited');
  assert.equal(limited.retryAfter, 120_000);
  assert.equal(parseRetryAfter(new Date(now + 60_000).toUTCString(), now), 60_000);
  assert.equal(parseRetryAfter('soon', now), undefined);
  assert.equal(parseRetryAfter('-5', now), undefined);
  assert.throws(() => parseJson(''), /empty/);
  assert.throws(() => parseJson('<html>'), /not JSON/);
  assert.equal(Object.getPrototypeOf(parseJson('{"__proto__":{"x":1}}')).x, undefined);
});

/** A local HTTP server answering with `handler`; closed after the test. */
async function localServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

const transport = createTransport({ lib: http, protocol: 'http:' });

test('transport: an answer too large is cut before it is read in full', async (t) => {
  let written = 0;
  const base = await localServer(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    const chunk = Buffer.alloc(64 * 1024, 32);
    const pump = () => {
      while (written < 8 * 1024 * 1024 && res.write(chunk)) written += chunk.length;
      if (written < 8 * 1024 * 1024) res.once('drain', pump);
      else res.end();
    };
    pump();
  });
  await assert.rejects(transport(`${base}/x`, { maxBytes: 100_000 }), (err) => err.kind === 'size');
  const declared = await localServer(t, (req, res) => {
    res.writeHead(200, { 'content-length': '5000000' });
    res.end();
  });
  await assert.rejects(
    transport(`${declared}/x`, { maxBytes: 100_000 }),
    (err) => err.kind === 'size',
  );
});

test('transport: a silent server times out; an abort settles at once; https only', async (t) => {
  const base = await localServer(t, () => {});
  const started = performance.now();
  await assert.rejects(transport(`${base}/x`, { timeout: 300 }), (err) => err.kind === 'timeout');
  assert.ok(performance.now() - started < 3000);
  const controller = new AbortController();
  const pending = transport(`${base}/x`, { timeout: 10_000, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, (err) => err.kind === 'aborted');
  await assert.rejects(createTransport()('http://127.0.0.1/x'), /only HTTPS/);
});

test('transport: headers sent as given, the answer with its Date header', async (t) => {
  let seen;
  const base = await localServer(t, (req, res) => {
    seen = req.headers;
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end('{"statusCode":401,"error":"Unauthorized","message":"Unauthorized"}');
  });
  const res = await transport(`${base}/v3/users/x/data/stream`, {
    headers: { 'x-api-key': API_KEY },
  });
  assert.equal(seen['x-api-key'], API_KEY);
  assert.equal(res.status, 401);
  assert.ok(Number.isFinite(Date.parse(res.headers.date)));
});
