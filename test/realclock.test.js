// -----------------------------------------------------------------------------
// The app on a REAL moving clock (sped up 20 times: 1 s real = 20 s
// simulated): the live reads come every interval (60 s simulated, never early,
// late at most 1.5 x under load), /data unreadable is read again every 10 s,
// nothing runs after stop. Every wait has a real budget far above its need.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGladys } from '@gladysassistant/integration-sdk/testing';
import { SolarManagerApp } from '../src/app.js';
import { registerHandlers } from '../src/handlers.js';
import { createMemoryStore } from '../src/store.js';
import { realClock, waitFor } from './helpers/clock.js';
import { CONFIG, fakeCloud, memoryLogger } from './helpers/app.js';

const SPEED = 20;

function build(t, store) {
  const clock = realClock({ speed: SPEED });
  const cloud = fakeCloud(clock);
  const reads = [];
  let app;
  // The decision is spied (the monotonic time a read was decided), not the
  // request: the save before it would blur the period.
  const transport = (url, options) => {
    if (url.includes('/data/stream')) reads.push(app.lastReadAt);
    return cloud.transport(url, options);
  };
  const gladys = createFakeGladys({ config: CONFIG });
  app = new SolarManagerApp({
    gladys,
    logger: memoryLogger(),
    transport,
    now: clock.now,
    monotonic: clock.monotonic,
    timers: clock.timers,
    store,
  });
  registerHandlers(gladys, app);
  t.after(async () => {
    await Promise.race([app.stop(), new Promise((resolve) => setTimeout(resolve, 500))]);
    clock.close();
  });
  return { clock, gladys, app, reads };
}

test('real clock: one live read per interval, never early; nothing after stop', async (t) => {
  const { clock, gladys, app, reads } = build(t, createMemoryStore());
  await gladys.connect();
  // 4 reads = 3 intervals = 180 s simulated = 9 s real; 40 s real allowed.
  await waitFor(() => reads.length >= 4, '4 live reads', 40_000);
  const gaps = reads.slice(1).map((at, i) => at - reads[i]);
  for (const gap of gaps) assert.ok(gap >= 59_900 && gap <= 90_000, `gap ${gap}`);
  await app.stop();
  const count = reads.length;
  await new Promise((resolve) => setTimeout(resolve, 4000)); // 80 s simulated
  assert.equal(reads.length, count, 'no read after stop');
  assert.equal(clock.live, 0, 'no timer left');
});

test('real clock: /data unreadable read again every 10 s, never early', async (t) => {
  const store = createMemoryStore();
  store.unreadable = true;
  const loads = [];
  const { clock, gladys, reads } = build(t, store);
  const load = store.load;
  store.load = () => {
    loads.push(clock.monotonic());
    return load();
  };
  await gladys.connect();
  await waitFor(() => loads.length >= 4, '4 reads of /data', 40_000);
  const gaps = loads.slice(1).map((at, i) => at - loads[i]);
  for (const gap of gaps) assert.ok(gap >= 9_900 && gap <= 20_000, `gap ${gap}`);
  assert.equal(reads.length, 0, 'nothing sent while /data is unreadable');
});
