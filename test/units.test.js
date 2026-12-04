// -----------------------------------------------------------------------------
// The pure parts: configuration, answers of the API, energy buckets, /data
// repair, and the HTTPS transport (on a local HTTP server: size, time, abort).
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { apiKeyOf, normalizeConfig, smIdOf } from '../src/config.js';
import { countBuckets, kwhOf, rangeStart } from '../src/energy.js';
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

test('energy: the first answer places the cursor; each bucket counted once; never a drop', () => {
  const now = START;
  const opts = { stepMs: BUCKET, serverNow: now, settleMs: 10 * MINUTE, maxKw: 36 };
  const bucket = (t, wh) => ({ t, wh });
  const t0 = Math.floor((now - 30 * MINUTE) / BUCKET) * BUCKET;
  const buckets = [0, 1, 2, 3, 4, 5].map((i) => bucket(t0 + i * BUCKET, { production: 100 }));
  const first = countBuckets(undefined, buckets, { ...opts, seed: { production: 7000 } });
  assert.equal(first.counted, 0);
  assert.equal(first.site.wh.production, 7000, 'seeded from Gladys');
  assert.ok(first.site.cursor + BUCKET <= now - 10 * MINUTE, 'only settled buckets');
  const later = { ...opts, serverNow: now + 15 * MINUTE };
  const more = [...buckets, ...[6, 7, 8].map((i) => bucket(t0 + i * BUCKET, { production: 100 }))];
  const second = countBuckets(first.site, more, later);
  assert.equal(second.site.wh.production, 7000 + second.counted * 100);
  assert.ok(second.counted >= 2);
  // The same answer again: nothing counted twice.
  const third = countBuckets(second.site, more, later);
  assert.equal(third.counted, 0);
  assert.equal(third.site.wh.production, second.site.wh.production);
  assert.equal(first.site.wh.production, 7000, 'the old state untouched');
  // Out of bounds (36 kW x 5 min = 3 kWh + 50 Wh) or negative: not counted.
  const top = (36 * 1000 * 5) / 60 + 50;
  const odd = [
    bucket(third.site.cursor + BUCKET, { production: top }),
    bucket(third.site.cursor + 2 * BUCKET, { production: top + 1 }),
    bucket(third.site.cursor + 3 * BUCKET, { production: -1 }),
  ];
  const fourth = countBuckets(third.site, odd, { ...opts, serverNow: now + 2 * 60 * MINUTE });
  assert.equal(fourth.site.wh.production, third.site.wh.production + top);
  assert.equal(fourth.skipped, 2);
  assert.equal(kwhOf(1234.4), 1.234);
  assert.equal(
    rangeStart({ cursor: now - 5 * 86_400_000 }, now, {
      stepMs: BUCKET,
      lookbackMs: 2 * 86_400_000,
    }),
    now - 2 * 86_400_000,
    'never older than the look-back',
  );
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
  assert.deepEqual(memory.sites, { SM1: { cursor: now, wh: { import: 3 } } });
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
