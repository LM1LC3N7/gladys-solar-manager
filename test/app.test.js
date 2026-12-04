// -----------------------------------------------------------------------------
// End to end: the real SDK wiring (src/handlers.js) against the SDK's fake
// Gladys, a fake Solar Manager cloud and a virtual clock.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DEVICE_TRANSPORTS } from '@gladysassistant/integration-sdk';
import { prints } from '../src/app.js';
import { ACTIONS } from '../src/constants.js';
import { createMemoryStore } from '../src/store.js';
import {
  API_KEY,
  BUCKET,
  CONFIG,
  DAY,
  F,
  HOUR,
  MINUTE,
  OTHER_KEY,
  SECOND,
  SM_ID,
  START,
  dev,
  everything,
  fakeCloud,
  liveOf,
  rangeOf,
  reply,
  setup,
} from './helpers/app.js';
import { settle, testClock, waitFor } from './helpers/clock.js';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version;
const status = (gladys) => gladys.fake.connectionStatus;
const action = async (gladys, key) => (await gladys.fake.action(key, {})).data?.message;

test('first read: the site, grid and battery devices, the live values, the key in a header only', async (t) => {
  const ctx = await setup(t);
  const { gladys, cloud, createAll, wait } = ctx;
  assert.equal(cloud.count('stream'), 1);
  const first = cloud.requests[0];
  assert.equal(first.url.origin, 'https://cloud.solar-manager.ch');
  assert.equal(first.url.pathname, `/v3/users/${SM_ID}/data/stream`);
  assert.equal(first.headers['x-api-key'], API_KEY);
  assert.equal(
    first.headers['User-Agent'],
    `gladys-solar-manager/${VERSION} (+https://github.com/LM1LC3N7/gladys-solar-manager)`,
  );
  assert.ok(!first.url.toString().includes(API_KEY), 'never in the address');
  const ids = gladys.fake.discoveredDevices.map((d) => d.external_id).sort();
  assert.deepEqual(ids, [dev('battery'), dev('grid'), dev('site')]);
  for (const device of gladys.fake.discoveredDevices) {
    assert.ok(device.name.length <= 30, device.name);
    for (const feature of device.features) assert.ok(feature.name.length <= 30, feature.name);
  }
  await createAll();
  assert.equal(gladys.fake.lastState(F('site', 'pv_power')), 1200);
  assert.equal(gladys.fake.lastState(F('battery', 'battery_level')), 55);
  assert.equal(gladys.fake.lastState(F('grid', 'export_power')), 700);
  assert.equal(status(gladys).connected, true);
  await wait(0);
  const badges = Object.fromEntries(
    gladys.fake.transports.flat().map((b) => [b.device_external_id, b.transport]),
  );
  assert.equal(badges[dev('site')], DEVICE_TRANSPORTS.CLOUD);
  assert.ok(!everything(ctx).includes(API_KEY), 'no key in logs, statuses, /data');
});

test('a value that is not a number is never published (null, string, out of range)', async (t) => {
  const clock = testClock();
  const cloud = fakeCloud(clock, {
    stream: ({ now }) => liveOf(now, { pW: '1200', cW: null, soc: 140, eW: -5, iW: true }),
  });
  const { gladys, createAll } = await setup(t, { clock, cloud });
  assert.deepEqual(
    gladys.fake.discoveredDevices.map((d) => d.external_id),
    [dev('site')],
    'no grid nor battery from unreadable values',
  );
  await createAll();
  assert.equal(gladys.fake.lastState(F('site', 'pv_power')), undefined);
  assert.equal(gladys.fake.lastState(F('site', 'consumption_power')), undefined);
});

test('the same source time is not published again; older than 2 h is never published', async (t) => {
  const clock = testClock();
  let at = clock.now() - 5 * SECOND;
  let pw = 100;
  const cloud = fakeCloud(clock, {
    stream: () => liveOf(at + 5 * SECOND, { t: new Date(at).toISOString(), pW: (pw += 1) }),
  });
  const { gladys, createAll, wait } = await setup(t, { clock, cloud });
  await createAll();
  const before = gladys.fake.states.length;
  await wait(MINUTE);
  assert.equal(cloud.count('stream'), 2);
  assert.equal(gladys.fake.states.length, before, 'same t: nothing published, even a new value');
  // Frozen for over 2 hours: stale, never published, the badge unreachable.
  at = clock.now() - 3 * HOUR;
  await wait(MINUTE);
  assert.equal(status(gladys).connected, false);
  assert.match(status(gladys).message.en, /old \(gateway offline\?\)/);
  assert.equal(gladys.fake.states.length, before);
  // A date ahead of the server's clock by more than 5 minutes: unreadable.
  at = clock.now() + 10 * MINUTE;
  await wait(MINUTE);
  assert.match(status(gladys).message.en, /without a readable date/);
});

test('energy: the first statistics place the cursor, the next ones count each bucket once', async (t) => {
  const store = createMemoryStore();
  const { gladys, cloud, createAll, wait, app } = await setup(t, { store });
  await createAll();
  assert.equal(cloud.count('range'), 1);
  const cursor = store.data.sites[SM_ID].cursor;
  assert.ok(cursor <= app.now() - 10 * MINUTE, 'only settled buckets (the cursor is their end)');
  assert.equal(gladys.fake.lastState(F('site', 'production_index')), undefined, 'nothing yet');
  await wait(15 * MINUTE);
  assert.equal(cloud.count('range'), 2);
  const counted = (store.data.sites[SM_ID].at - cursor) / BUCKET;
  assert.ok(counted >= 3, `${counted} buckets`);
  assert.equal(gladys.fake.lastState(F('site', 'production_index')), (counted * 100) / 1000);
  assert.equal(gladys.fake.lastState(F('grid', 'import_index')), (counted * 10) / 1000);
  assert.equal(gladys.fake.lastState(F('grid', 'export_total')), (counted * 60) / 1000);
  assert.equal(gladys.fake.lastState(F('site', 'consumption_total')), (counted * 40) / 1000);
  // The next statistics read asks from the cursor (the open window is read again).
  const second = cloud.requests.filter((r) => r.kind === 'range')[1];
  assert.equal(Date.parse(second.query.from), cursor);
  assert.equal(second.query.interval, '300');
});

test('a bucket out of bounds, negative or not a number is not counted', async (t) => {
  const clock = testClock();
  let n = 0;
  const cloud = fakeCloud(clock, {
    range: ({ query }) =>
      rangeOf(Date.parse(query.from), Date.parse(query.to), () => {
        n += 1;
        const pWh = [100, 10_000_000, -5, '7', null][n % 5];
        return { pWh, cWh: 1, iWh: 1, eWh: 1 };
      }),
  });
  const store = createMemoryStore();
  const { wait } = await setup(t, { clock, cloud, store });
  const before = store.data.sites[SM_ID].wh.production;
  await wait(15 * MINUTE);
  const after = store.data.sites[SM_ID].wh.production;
  // Only the 100 Wh buckets count.
  assert.equal((after - before) % 100, 0);
  assert.ok(after - before < 10_000_000);
});

test('a gateway offline 100 minutes, its buffer 20 minutes after the live values: counted, no index held', async (t) => {
  const clock = testClock({ start: START });
  // 1.8 kW of production (150 Wh a bucket), max_power_kw 6.
  const gapFrom = Date.UTC(2026, 5, 15, 10, 30);
  const gapTo = gapFrom + 100 * MINUTE;
  const cloud = fakeCloud(clock, {
    range: ({ query, now }) => {
      const answer = rangeOf(Date.parse(query.from), Date.parse(query.to), () => ({
        pWh: 150,
        cWh: 40,
        iWh: 50,
        eWh: 60,
      }));
      // Nothing of the outage until its buffer arrives, 20 minutes after it ended.
      const buffered = now >= gapTo + 20 * MINUTE;
      answer.data = answer.data.filter((b) => {
        const time = Date.parse(b.t);
        return buffered || time < gapFrom || time >= gapTo;
      });
      return answer;
    },
  });
  const store = createMemoryStore();
  const { gladys, createAll, wait, logger, app } = await setup(t, {
    clock,
    cloud,
    store,
    config: { ...CONFIG, max_power_kw: 6 },
  });
  await createAll();
  const cursor = store.data.sites[SM_ID].cursor;
  await wait(gapTo + 40 * MINUTE - clock.now());
  const site = store.data.sites[SM_ID];
  assert.doesNotMatch(status(gladys).message.en, /held back/);
  assert.equal(logger.lines.filter((l) => /held back|still missing/.test(l)).length, 0);
  // Every bucket counted, the 20 of the outage included, each once.
  assert.ok(site.at > gapTo, 'past the outage');
  assert.equal(site.wh.production, ((site.at - cursor) / BUCKET) * 150);
  assert.equal(site.wh.import, ((site.at - cursor) / BUCKET) * 50);
  // The indexes of Gladys follow what was counted.
  assert.equal(gladys.fake.lastState(F('site', 'production_index')), site.wh.production / 1000);
  assert.equal(gladys.fake.lastState(F('grid', 'import_index')), site.wh.import / 1000);
  // A rise no installation of 6 kW can make in 15 minutes stays held.
  const shown = site.wh.production / 1000;
  app.memory.sites[SM_ID].wh.production += 50_000;
  await wait(15 * MINUTE);
  assert.match(status(gladys).message.en, /Index held back/);
  assert.equal(gladys.fake.lastState(F('site', 'production_index')), shown);
});

test('no readable Date and a cursor ahead of the local clock: nothing placed nor counted, the module waits', async (t) => {
  const clock = testClock({ start: START });
  const serverNow = clock.now;
  let offset = 0;
  let noDate = false;
  clock.now = () => serverNow() + offset;
  // The cloud keeps the real time; without its Date the app only has the local clock.
  const undated = (answer) => (noDate ? reply(200, answer, { date: undefined }) : answer);
  const cloud = fakeCloud(
    { now: serverNow },
    {
      stream: ({ now }) => undated(liveOf(now)),
      range: ({ query }) => undated(rangeOf(Date.parse(query.from), Date.parse(query.to))),
    },
  );
  const store = createMemoryStore();
  const { wait, logger, createAll } = await setup(t, { clock, cloud, store });
  await createAll();
  const cursor = store.data.sites[SM_ID].cursor;
  await wait(15 * MINUTE);
  const counted = store.data.sites[SM_ID].wh.production;
  assert.ok(counted > 0);
  const ranges = cloud.count('range');
  // The local clock 4 hours behind, and no Date in the answers.
  offset = -4 * HOUR;
  noDate = true;
  await wait(HOUR);
  assert.equal(cloud.count('range'), ranges, 'no statistics read');
  assert.equal(store.data.sites[SM_ID].cursor >= cursor, true, 'the cursor not placed again');
  assert.equal(store.data.sites[SM_ID].wh.production, counted, 'nothing counted');
  assert.equal(logger.lines.filter((l) => /no readable Date/.test(l)).length, 1, 'said once');
  // The Date back: counted from the cursor, nothing twice.
  noDate = false;
  await wait(15 * MINUTE);
  assert.ok(cloud.count('range') > ranges);
  const site = store.data.sites[SM_ID];
  assert.ok(site.wh.production > counted);
  assert.equal(site.wh.production, ((site.at - cursor) / BUCKET) * 100, 'each bucket once');
});

test('statistics without interval: counted on the 5-minute grid, else nothing counted and said once', async (t) => {
  const clock = testClock({ start: START });
  let shift = 0;
  let wide = false;
  const cloud = fakeCloud(clock, {
    range: ({ query }) => {
      const { data } = rangeOf(Date.parse(query.from), Date.parse(query.to), () => ({
        pWh: wide ? 300 : 100,
      }));
      return {
        data: data
          .filter((b) => !wide || Date.parse(b.t) % (3 * BUCKET) === 0)
          .map((b) => ({ ...b, t: new Date(Date.parse(b.t) + shift).toISOString() })),
      };
    },
  });
  const store = createMemoryStore();
  const { wait, logger, createAll } = await setup(t, { clock, cloud, store });
  await createAll();
  const cursor = store.data.sites[SM_ID].cursor;
  assert.equal(typeof cursor, 'number', 'placed from an answer without interval');
  await wait(15 * MINUTE);
  const counted = store.data.sites[SM_ID].wh.production;
  assert.ok(counted > 0);
  assert.equal(counted, ((store.data.sites[SM_ID].at - cursor) / BUCKET) * 100);
  // Off the grid (one minute late), without interval: nothing counted, logged once.
  shift = MINUTE;
  await wait(50 * MINUTE);
  assert.equal(store.data.sites[SM_ID].wh.production, counted);
  // On the grid but 15 minutes apart (a 900 s answer), without interval: nothing counted.
  shift = 0;
  wide = true;
  await wait(50 * MINUTE);
  assert.equal(store.data.sites[SM_ID].wh.production, counted);
  assert.equal(logger.lines.filter((l) => /without a bucket size/.test(l)).length, 1);
});

test('the counters are saved before publication: a failed save publishes nothing, counts nothing twice', async (t) => {
  const store = createMemoryStore();
  const { gladys, createAll, wait, cloud } = await setup(t, { store });
  await createAll();
  const cursor = store.data.sites[SM_ID].cursor;
  store.failSave = true;
  await wait(15 * MINUTE);
  assert.equal(cloud.count('range'), 2);
  assert.equal(gladys.fake.lastState(F('site', 'production_index')), undefined);
  store.failSave = false;
  await wait(15 * MINUTE);
  assert.equal(cloud.count('range'), 3);
  const counted = (store.data.sites[SM_ID].at - cursor) / BUCKET;
  assert.equal(store.data.sites[SM_ID].wh.production, counted * 100, 'each bucket once');
  assert.equal(gladys.fake.lastState(F('site', 'production_index')), (counted * 100) / 1000);
});

test('a restart continues the counters, never sooner than the interval nor the 15 minutes', async (t) => {
  const store = createMemoryStore();
  const clock = testClock();
  const one = await setup(t, { store, clock });
  await one.createAll();
  await one.wait(15 * MINUTE);
  const total = store.data.sites[SM_ID].wh.production;
  const cursor = store.data.sites[SM_ID].cursor;
  await one.app.stop();
  const devices = one.gladys.fake.devices;
  const cloud = fakeCloud(clock);
  const two = await setup(t, { store, clock, cloud, devices });
  assert.equal(cloud.count('stream'), 0, 'not sooner than the interval after the last attempt');
  await two.wait(MINUTE);
  assert.equal(cloud.count('stream'), 1);
  assert.equal(cloud.count('range'), 0, 'statistics not sooner than 15 minutes');
  await two.wait(15 * MINUTE);
  assert.equal(cloud.count('range'), 1);
  const range = cloud.requests.find((r) => r.kind === 'range');
  assert.equal(Date.parse(range.query.from), cursor);
  assert.ok(store.data.sites[SM_ID].wh.production > total);
});

test('a wall clock set back or forward neither stops nor hurries the reads', async (t) => {
  const clock = testClock();
  let offset = 0;
  const now = clock.now;
  clock.now = () => now() + offset;
  const { cloud, wait } = await setup(t, { clock });
  offset = -2 * HOUR;
  await wait(MINUTE);
  assert.equal(cloud.count('stream'), 2);
  offset = 5 * HOUR;
  await wait(30 * SECOND);
  assert.equal(cloud.count('stream'), 2);
  await wait(30 * SECOND);
  assert.equal(cloud.count('stream'), 3);
});

test('401 on the live read: the key is refused, nothing more sent, a new key is tried', async (t) => {
  const clock = testClock();
  const cloud = fakeCloud(clock, { stream: () => reply(401, { message: 'Unauthorized' }) });
  const store = createMemoryStore();
  const { gladys, wait } = await setup(t, { clock, cloud, store });
  assert.equal(cloud.count('stream'), 1);
  assert.match(status(gladys).message.en, /refused this API key/);
  await wait(3 * HOUR);
  assert.equal(cloud.requests.length, 1, 'nothing more with the refused key');
  assert.equal(store.data.refused.fp.length, 2);
  assert.ok(!JSON.stringify(store.data).includes(API_KEY));
  // The same key saved again: still refused, no request.
  await gladys.fake.configUpdated({ ...CONFIG });
  await wait(MINUTE);
  assert.equal(cloud.requests.length, 1);
  // Another key: tried at once.
  cloud.routes.stream = ({ now }) => liveOf(now);
  await gladys.fake.configUpdated({ ...CONFIG, api_key: OTHER_KEY });
  await wait(0);
  assert.equal(cloud.count('stream'), 2);
  assert.equal(cloud.requests.at(-1).headers['x-api-key'], OTHER_KEY);
  assert.equal(status(gladys).connected, true);
  assert.equal(store.data.refused, null, 'a success lifts the refusal');
});

test('a refused key survives a restart; the Test button tries it once per click', async (t) => {
  const clock = testClock();
  const store = createMemoryStore();
  const cloud = fakeCloud(clock, { stream: () => reply(401, '') });
  const one = await setup(t, { clock, cloud, store });
  await one.app.stop();
  const two = await setup(t, { clock, cloud, store });
  await two.wait(HOUR);
  assert.equal(cloud.count('stream'), 1, 'not retried after a restart');
  const answer = await action(two.gladys, ACTIONS.TEST_CONNECTION);
  assert.equal(cloud.count('stream'), 2);
  assert.match(answer.en, /refused/);
  await action(two.gladys, ACTIONS.TEST_CONNECTION);
  assert.equal(cloud.count('stream'), 2, 'once per 30 s');
  cloud.routes.stream = ({ now }) => liveOf(now);
  await two.wait(30 * SECOND);
  await action(two.gladys, ACTIONS.TEST_CONNECTION);
  assert.equal(cloud.count('stream'), 3);
  assert.equal(status(two.gladys).connected, true);
});

/** A key whose two prints coincide with those of API_KEY under `salt` (bounded search). */
function collidingKey(salt) {
  const target = prints(salt, API_KEY).join();
  for (let i = 0; i < 2_000_000; i += 1) {
    const key = `test-only-collide-${i}`;
    if (prints(salt, key).join() === target) return key;
  }
  assert.fail('no colliding key found within 2,000,000 tries');
}

test('a new key whose prints coincide is tried in the running process (compared in full)', async (t) => {
  const salt = '0123456789abcdef0123456789abcdef';
  const collide = collidingKey(salt);
  assert.notEqual(collide, API_KEY);
  const clock = testClock();
  const cloud = fakeCloud(clock, { stream: () => reply(401, '') });
  const store = createMemoryStore();
  const { gladys, wait } = await setup(t, { clock, cloud, store, salt: () => salt });
  assert.equal(cloud.count('stream'), 1);
  cloud.routes.stream = ({ now }) => liveOf(now);
  await gladys.fake.configUpdated({ ...CONFIG, api_key: collide });
  await wait(0);
  assert.equal(cloud.count('stream'), 2, 'the colliding key is tried');
  assert.equal(cloud.requests.at(-1).headers['x-api-key'], collide);
});

test('after a restart, a new key saved over the refused one is compared in full', async (t) => {
  const salt = '0123456789abcdef0123456789abcdef';
  const clock = testClock();
  const store = createMemoryStore();
  const cloud = fakeCloud(clock, { stream: () => reply(401, '') });
  const one = await setup(t, { clock, cloud, store, salt: () => salt });
  await one.app.stop();
  const two = await setup(t, { clock, cloud, store });
  await two.wait(HOUR);
  assert.equal(cloud.count('stream'), 1);
  cloud.routes.stream = ({ now }) => liveOf(now);
  await two.gladys.fake.configUpdated({ ...CONFIG, api_key: collidingKey(salt) });
  await two.wait(0);
  assert.equal(
    cloud.count('stream'),
    2,
    'the refused key is known in full once the prints matched',
  );
});

test('403 on the live read is never a refused key: tried again later', async (t) => {
  const clock = testClock();
  const cloud = fakeCloud(clock, { stream: () => reply(403, { message: 'Forbidden' }) });
  const store = createMemoryStore();
  const { gladys, wait } = await setup(t, { clock, cloud, store });
  assert.match(status(gladys).message.en, /HTTP 403/);
  assert.equal(store.data.refused, null);
  await wait(HOUR + MINUTE);
  assert.ok(cloud.count('stream') >= 2, 'tried again');
  assert.ok(cloud.count('stream') <= 7, 'spaced');
});

test('401/403 on the statistics: live values go on, no refusal, statistics spaced up to 1 h', async (t) => {
  const clock = testClock();
  const cloud = fakeCloud(clock, { range: () => reply(401, '') });
  const store = createMemoryStore();
  const { gladys, wait } = await setup(t, { clock, cloud, store });
  assert.equal(status(gladys).connected, true);
  assert.match(status(gladys).message.en, /statistics are not readable/);
  assert.equal(store.data.refused, null);
  await wait(3 * HOUR);
  assert.ok(cloud.count('stream') >= 180);
  const ranges = cloud.count('range');
  assert.ok(ranges >= 3 && ranges <= 6, `${ranges} statistics reads in 3 h`);
});

test('429 with Retry-After pauses every path, kept across a restart', async (t) => {
  const clock = testClock();
  const store = createMemoryStore();
  const cloud = fakeCloud(clock, {
    stream: () => reply(429, '', { 'retry-after': '1800' }),
  });
  const one = await setup(t, { clock, cloud, store });
  assert.match(status(one.gladys).message.en, /HTTP 429/);
  assert.equal(store.data.pause.kind, 'rate');
  await one.app.stop();
  cloud.routes.stream = ({ now }) => liveOf(now);
  const two = await setup(t, { clock, cloud, store });
  await two.wait(25 * MINUTE);
  assert.equal(cloud.count('stream'), 1, 'paused across the restart');
  assert.match(await action(two.gladys, ACTIONS.TEST_CONNECTION).then((m) => m.en), /HTTP 429/);
  await two.wait(5 * MINUTE + 30 * SECOND);
  assert.equal(cloud.count('stream'), 2);
});

test('5xx: paused 5, then 15 minutes; a network error waits at least the interval', async (t) => {
  const clock = testClock();
  const cloud = fakeCloud(clock, { stream: () => reply(503, '') });
  const { gladys, wait } = await setup(t, { clock, cloud });
  assert.match(status(gladys).message.en, /HTTP 5xx/);
  await wait(4 * MINUTE);
  assert.equal(cloud.count('stream'), 1);
  await wait(MINUTE + SECOND);
  assert.equal(cloud.count('stream'), 2);
  await wait(14 * MINUTE);
  assert.equal(cloud.count('stream'), 2);
  cloud.routes.stream = () => {
    throw Object.assign(new Error('boom'), { code: 'ECONNRESET' });
  };
  await wait(2 * MINUTE);
  assert.equal(cloud.count('stream'), 3);
  assert.match(status(gladys).message.en, /connection reset/);
  await wait(MINUTE);
  assert.equal(cloud.count('stream'), 3, 'doubled after a failure');
});

test('/data unreadable: nothing sent, read again every 10 s, one read at a time', async (t) => {
  const clock = testClock();
  const store = createMemoryStore();
  store.unreadable = true;
  const { gladys, cloud, wait } = await setup(t, { clock, store });
  assert.equal(cloud.requests.length, 0);
  assert.match(status(gladys).message.en, /\/data volume/);
  const loads = store.loads;
  await wait(30 * SECOND);
  assert.ok(store.loads - loads >= 2 && store.loads - loads <= 4, `${store.loads - loads} reads`);
  assert.equal(cloud.requests.length, 0);
  // A read that hangs: never a second one at the same time.
  store.unreadable = false;
  store.hang = true;
  const hung = store.loads;
  await wait(MINUTE);
  assert.equal(store.loads - hung, 1, 'one read at a time');
  assert.equal(cloud.requests.length, 0);
});

test('/data readable again: the reads start', async (t) => {
  const clock = testClock();
  const store = createMemoryStore();
  store.unreadable = true;
  const { gladys, cloud, wait } = await setup(t, { clock, store });
  store.unreadable = false;
  await wait(10 * SECOND);
  await wait(0);
  assert.equal(cloud.count('stream'), 1);
  assert.equal(status(gladys).connected, true);
});

test('getConfig failing in "connected" is tried again without end, then starts', async (t) => {
  const clock = testClock();
  const ctx = await setup(t, { clock, connect: false });
  // The first call is the SDK's own (connect); the app's next two fail.
  let calls = 0;
  const real = ctx.gladys.getConfig.bind(ctx.gladys);
  t.mock.method(ctx.gladys, 'getConfig', async () => {
    calls += 1;
    if (calls === 2 || calls === 3) throw new Error('Gladys busy');
    return real();
  });
  await ctx.gladys.connect();
  await ctx.wait(0);
  assert.match(status(ctx.gladys).message.en, /configuration could not be read/);
  assert.equal(ctx.cloud.requests.length, 0);
  await ctx.wait(5 * SECOND);
  assert.equal(ctx.cloud.requests.length, 0);
  await ctx.wait(10 * SECOND);
  await ctx.wait(0);
  assert.equal(ctx.cloud.count('stream'), 1);
  assert.equal(status(ctx.gladys).connected, true);
});

test('a reconnection to Gladys resends status and devices, keeps pauses and refusals', async (t) => {
  const clock = testClock();
  const cloud = fakeCloud(clock, { stream: () => reply(401, '') });
  const { gladys, wait } = await setup(t, { clock, cloud });
  const statuses = gladys.fake.connectionStatuses.length;
  await gladys.fake.send?.('connected');
  await gladys.disconnect();
  await gladys.connect();
  await wait(MINUTE);
  assert.ok(gladys.fake.connectionStatuses.length > statuses, 'status sent again');
  assert.match(status(gladys).message.en, /refused/);
  assert.equal(cloud.count('stream'), 1, 'no read relaunched by a reconnection');
});

test('the daily budget pauses every path until the next UTC day', async (t) => {
  const clock = testClock();
  const store = createMemoryStore({
    requests: { day: Math.floor(clock.now() / 86_400_000), count: 2000 },
  });
  const { gladys, cloud } = await setup(t, { clock, store });
  assert.equal(cloud.requests.length, 0);
  assert.match(status(gladys).message.en, /Daily number of requests/);
});

test('an index lower than what Gladys holds is held back, then taken by the button', async (t) => {
  const clock = testClock();
  const store = createMemoryStore();
  const first = await setup(t, { clock, store });
  await first.createAll();
  await first.wait(15 * MINUTE);
  const devices = structuredClone(first.gladys.fake.devices);
  await first.app.stop();
  // Gladys holds far more than the counter (another installation before).
  const site = devices.find((d) => d.external_id === dev('site'));
  const feature = site.features.find((f) => f.external_id === F('site', 'production_index'));
  feature.last_value = 50_000;
  feature.last_value_changed = new Date(clock.now()).toISOString();
  const two = await setup(t, { clock, store, devices });
  await two.wait(15 * MINUTE);
  assert.match(status(two.gladys).message.en, /Index held back/);
  assert.equal(two.gladys.fake.lastState(F('site', 'production_index')), 50_000);
  const answer = await action(two.gladys, ACTIONS.ACCEPT_INDEX);
  assert.match(answer.en, /Accepted: Solar production \(index\)/);
  await two.wait(15 * MINUTE);
  assert.ok(two.gladys.fake.lastState(F('site', 'production_index')) < 50_000);
  assert.doesNotMatch(status(two.gladys).message.en, /held back/);
});

test('stop: the request in flight aborted, no timer left, the last save bounded', async (t) => {
  const clock = testClock();
  const cloud = fakeCloud(clock);
  const store = createMemoryStore();
  const { app, wait } = await setup(t, { clock, cloud, store });
  cloud.routes.stream = () => 'hang';
  clock.idle = undefined;
  await clock.advance(MINUTE);
  assert.ok(app.running, 'a read in flight');
  store.hang = true;
  store.save = () => new Promise(() => {});
  const stopping = app.stop();
  await clock.advance(3 * SECOND);
  await stopping;
  await wait(0);
  assert.equal(app.running, undefined);
  const requests = cloud.requests.length;
  await clock.advance(HOUR);
  assert.equal(cloud.requests.length, requests, 'nothing after stop');
});

test('the configuration is checked: no key, a key with a space, a bad smId', async (t) => {
  for (const [config, pattern] of [
    [{ sm_id: SM_ID }, /Enter the API key/],
    [{ api_key: 'has a space', sm_id: SM_ID }, /not valid/],
    [{ api_key: API_KEY }, /Enter the Solar Manager ID/],
    [{ api_key: API_KEY, sm_id: '../x' }, /ID is not valid/],
  ]) {
    const { gladys, cloud } = await setup(t, { config });
    assert.match(status(gladys).message.en, pattern);
    assert.equal(cloud.requests.length, 0);
  }
});

test('the Test button never reads sooner than the interval', async (t) => {
  const { gladys, cloud, wait } = await setup(t);
  const answer = await action(gladys, ACTIONS.TEST_CONNECTION);
  assert.match(answer.en, /Next read in/);
  assert.equal(cloud.count('stream'), 1);
  await wait(MINUTE);
  assert.equal(cloud.count('stream'), 2);
});

test('a deleted device takes its guard states out of /data', async (t) => {
  const store = createMemoryStore();
  const { gladys, createAll, wait } = await setup(t, { store });
  await createAll();
  await wait(15 * MINUTE);
  assert.ok(store.data.indexes[F('site', 'production_index')]);
  const site = gladys.fake.devices.find((d) => d.external_id === dev('site'));
  await gladys.fake.deviceDeleted(site);
  assert.equal(store.data.indexes[F('site', 'production_index')], undefined);
});

test('the last guards before a request: refused key, pause, /data unreadable (a direct tick sends nothing)', async (t) => {
  const clock = testClock();
  const refused = fakeCloud(clock, { stream: () => reply(401, '') });
  const one = await setup(t, { clock, cloud: refused });
  await one.wait(2 * MINUTE);
  await one.app.tick();
  assert.equal(refused.count('stream'), 1, 'refused key: no request');

  const limited = fakeCloud(clock, { stream: () => reply(429, '', { 'retry-after': '600' }) });
  const two = await setup(t, { clock, cloud: limited });
  await two.app.tick({ force: true });
  assert.equal(limited.count('stream'), 1, 'paused: no request, even forced');

  const store = createMemoryStore();
  store.unreadable = true;
  const three = await setup(t, { clock, store });
  await three.app.tick({ force: true });
  assert.equal(three.cloud.requests.length, 0, '/data unreadable: no request');
});

// --- Corrections of review r1 -------------------------------------------------------

/** Every bucket counted once: the totals are 100 Wh per bucket from the placement to `at`. */
const exact = (site, placed) => ((site.at - placed) / BUCKET) * 100;

test('a restart with the local clock an hour behind counts no bucket twice (cursor in source time)', async (t) => {
  const clock = testClock({ start: START });
  const serverNow = clock.now;
  const cloud = fakeCloud({ now: serverNow });
  let offset = 0;
  clock.now = () => serverNow() + offset;
  const store = createMemoryStore();
  const one = await setup(t, { clock, cloud, store });
  await one.createAll();
  const placed = store.data.sites[SM_ID].cursor;
  await one.wait(45 * MINUTE);
  const devices = one.gladys.fake.devices;
  await one.app.stop();
  // A gateway without RTC: it starts again with the time of its last write, an hour behind.
  offset = -HOUR;
  const two = await setup(t, { clock, cloud, store, devices });
  assert.equal(store.data.sites[SM_ID].cursor, placed, 'never brought back to the local clock');
  await two.wait(MINUTE);
  offset = 0; // NTP is back
  await two.wait(3 * HOUR);
  const site = store.data.sites[SM_ID];
  assert.ok(site.at > placed + 3 * HOUR);
  assert.equal(site.wh.production, exact(site, placed), 'each bucket once');
  assert.equal(two.gladys.fake.lastState(F('site', 'production_index')), site.wh.production / 1000);
});

test('statistics in another bucket size are not counted: 1,200 Wh for an hour, never 2,300', async (t) => {
  const clock = testClock({ start: START });
  const H = Date.UTC(2026, 5, 15, 8, 0, 0);
  let n = 0;
  const cloud = fakeCloud(clock, {
    range: () => {
      n += 1;
      return n === 1
        ? {
            data: [{ t: new Date(H).toISOString(), pWh: 1200, cWh: 0, iWh: 0, eWh: 0 }],
            interval: 3600,
          }
        : rangeOf(H, H + HOUR);
    },
  });
  const wh = { production: 0, import: 0, export: 0, consumption: 0 };
  const store = createMemoryStore({ sites: { [SM_ID]: { cursor: H, wh } } });
  const { wait, logger } = await setup(t, { clock, cloud, store });
  assert.equal(cloud.count('range'), 1);
  assert.equal(store.data.sites[SM_ID].wh.production, 0, 'an hourly answer: nothing counted');
  assert.ok(logger.lines.some((l) => /buckets of 3600 s/.test(l)));
  await wait(15 * MINUTE + SECOND);
  assert.equal(cloud.count('range'), 2);
  assert.equal(store.data.sites[SM_ID].wh.production, 1200);
});

test('a live value older than the last one seen is never published', async (t) => {
  const clock = testClock();
  let back = 0;
  let pw = 1000;
  const cloud = fakeCloud(clock, { stream: ({ now }) => liveOf(now - back, { pW: pw }) });
  const { gladys, createAll, wait } = await setup(t, { clock, cloud });
  await createAll();
  assert.equal(gladys.fake.lastState(F('site', 'pv_power')), 1000);
  // 30 s older than the last date seen.
  back = MINUTE + 30 * SECOND;
  pw = 9999;
  await wait(MINUTE);
  assert.equal(cloud.count('stream'), 2);
  assert.equal(gladys.fake.lastState(F('site', 'pv_power')), 1000);
  back = 0;
  pw = 1234;
  await wait(MINUTE);
  assert.equal(gladys.fake.lastState(F('site', 'pv_power')), 1234);
});

test('DEVICE_UPDATED and deviceCreated never republish a live value over 2 hours old', async (t) => {
  const pushesOf = (app) => {
    const pushes = [];
    const push = app.publisher.push.bind(app.publisher);
    app.publisher.push = (id, value) => {
      pushes.push(id);
      return push(id, value);
    };
    return pushes;
  };
  const site = (gladys) => gladys.fake.devices.find((d) => d.external_id === dev('site'));
  // Unreachable for 3 hours (no new date at all).
  const one = await setup(t, { clock: testClock() });
  await one.createAll();
  const pushes = pushesOf(one.app);
  await one.gladys.fake.deviceUpdated(site(one.gladys));
  assert.ok(pushes.includes(F('site', 'pv_power')), 'fresh: sent again at once');
  one.cloud.routes.stream = () => {
    throw Object.assign(new Error('boom'), { code: 'ECONNRESET' });
  };
  await one.wait(3 * HOUR);
  pushes.length = 0;
  await one.gladys.fake.deviceUpdated(site(one.gladys));
  await one.gladys.fake.deviceCreated(site(one.gladys));
  assert.ok(!pushes.includes(F('site', 'pv_power')), 'unreachable: nothing stale');
  // A frozen gateway (the same date for 3 hours): stale, nothing either.
  const clock = testClock();
  const frozen = clock.now();
  const cloud = fakeCloud(clock, { stream: () => liveOf(frozen, { pW: 4321 }) });
  const two = await setup(t, { clock, cloud });
  await two.createAll();
  await two.wait(3 * HOUR);
  const later = pushesOf(two.app);
  await two.gladys.fake.deviceUpdated(site(two.gladys));
  await two.gladys.fake.deviceCreated(site(two.gladys));
  assert.ok(!later.includes(F('site', 'pv_power')), 'frozen: nothing stale');
});

test('stop during a read waiting for its save: no timer, no request after it', async (t) => {
  const clock = testClock();
  const store = createMemoryStore();
  const { app, cloud } = await setup(t, { clock, store });
  const save = store.save;
  const held = [];
  store.save = (data) => new Promise((resolve) => held.push(() => resolve(save(data))));
  clock.idle = undefined;
  await clock.advance(MINUTE);
  assert.ok(app.running, 'a read waits for its save');
  const requests = cloud.requests.length;
  const stopping = app.stop();
  await clock.advance(3 * SECOND);
  await stopping;
  store.save = save;
  for (const release of held) release();
  await settle(20);
  assert.equal(clock.pending, 0, 'no timer set when the read ends');
  await clock.advance(2 * HOUR);
  await settle(20);
  assert.equal(cloud.requests.length, requests, 'no request after stop');
  assert.equal(clock.pending, 0, 'no timer left');
});

test('stop during getConfig: nothing starts, no timer, no request', async (t) => {
  const clock = testClock();
  const ctx = await setup(t, { clock, connect: false });
  let calls = 0;
  let release;
  const real = ctx.gladys.getConfig.bind(ctx.gladys);
  t.mock.method(ctx.gladys, 'getConfig', async () => {
    calls += 1;
    if (calls === 2) await new Promise((resolve) => (release = resolve));
    return real();
  });
  const connecting = ctx.gladys.connect();
  await waitFor(() => release, 'the getConfig() of the app');
  await ctx.app.stop();
  release();
  await connecting;
  await settle(20);
  await clock.advance(2 * HOUR);
  await settle(20);
  assert.equal(ctx.cloud.requests.length, 0);
  assert.equal(clock.pending, 0);
});

test('stop during the getConfig of a reconnection: nothing more sent to Gladys nor Solar Manager', async (t) => {
  const clock = testClock();
  const { app, gladys, cloud } = await setup(t, { clock });
  let release;
  t.mock.method(gladys, 'getConfig', async () => {
    await new Promise((resolve) => (release = resolve));
    return { ...CONFIG };
  });
  const reconnecting = app.connected();
  await waitFor(() => release, 'the getConfig() of the reconnection');
  await app.stop();
  const statuses = gladys.fake.connectionStatuses.length;
  const requests = cloud.requests.length;
  release();
  await reconnecting;
  await settle(20);
  await clock.advance(2 * HOUR);
  assert.equal(gladys.fake.connectionStatuses.length, statuses, 'no status after stop');
  assert.equal(cloud.requests.length, requests);
  assert.equal(clock.pending, 0);
});

test('an unreadable live answer doubles the wait at each failure', async (t) => {
  const clock = testClock();
  const cloud = fakeCloud(clock, { stream: () => reply(200, '[]') });
  const { wait } = await setup(t, { clock, cloud });
  assert.equal(cloud.count('stream'), 1);
  await wait(2 * MINUTE);
  assert.equal(cloud.count('stream'), 2);
  await wait(3 * MINUTE + 30 * SECOND);
  assert.equal(cloud.count('stream'), 2, 'then 4 minutes, not 2 again');
  await wait(MINUTE);
  assert.equal(cloud.count('stream'), 3);
});

test('after a day offline the statistics are caught up 6 hours per read, each bucket once', async (t) => {
  const clock = testClock({ start: START });
  const store = createMemoryStore();
  const one = await setup(t, { clock, store });
  const placed = store.data.sites[SM_ID].cursor;
  await one.app.stop();
  await clock.advance(DAY);
  const cloud = fakeCloud(clock);
  const two = await setup(t, { clock, cloud, store });
  await two.wait(2 * HOUR);
  const ranges = cloud.requests.filter((r) => r.kind === 'range');
  assert.ok(ranges.length >= 5, `${ranges.length} reads`);
  for (const r of ranges) {
    assert.ok(Date.parse(r.query.to) - Date.parse(r.query.from) <= 6 * HOUR, r.query.from);
  }
  const site = store.data.sites[SM_ID];
  assert.ok(site.at >= clock.now() - 30 * MINUTE, 'caught up');
  assert.equal(site.wh.production, exact(site, placed), 'no bucket lost nor counted twice');
});

test('the daily budget counts every request: the 2,000th is the last of the day', async (t) => {
  const clock = testClock({ start: START });
  const store = createMemoryStore({
    requests: { day: Math.floor(START / DAY), count: 1995 },
  });
  const { gladys, cloud, wait } = await setup(t, { clock, store });
  await wait(10 * MINUTE);
  assert.equal(cloud.requests.length, 5);
  assert.equal(store.data.requests.count, 2000);
  assert.match(status(gladys).message.en, /Daily number of requests/);
});
