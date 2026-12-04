// -----------------------------------------------------------------------------
// The app against the SDK's fake Gladys, a fake Solar Manager cloud behind
// the transport (answers shaped after the official Swagger spec, v1.100.0)
// and a virtual clock (test/helpers/clock.js). No real key: the test key is
// built at run time and has no real format.
// -----------------------------------------------------------------------------

import { createFakeGladys } from '@gladysassistant/integration-sdk/testing';
import { SolarManagerApp } from '../../src/app.js';
import { registerHandlers } from '../../src/handlers.js';
import { createMemoryStore } from '../../src/store.js';
import { settle, testClock } from './clock.js';

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const START = Date.UTC(2026, 5, 15, 10, 2, 0);
export const API_KEY = ['test', 'only', 'key', 'abcdef'].join('-');
export const OTHER_KEY = ['test', 'only', 'key', 'zyxwvu'].join('-');
export const SM_ID = 'SMTEST01';
export const CONFIG = { api_key: API_KEY, sm_id: SM_ID };
export const SELECTOR = 'test-integration';
export const dev = (kind, id = SM_ID) => `ext:${SELECTOR}:${kind}:${id}`;
export const F = (kind, role, id = SM_ID) => `${dev(kind, id)}:${role}`;
export const BUCKET = 300 * SECOND;

/** A logger keeping every line (secrets are checked against it). */
export function memoryLogger() {
  const lines = [];
  const log =
    (level) =>
    (...args) =>
      lines.push(
        `${level} ${args.map((a) => (a instanceof Error ? a.stack : String(a))).join(' ')}`,
      );
  return { lines, debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') };
}

const json = (status, body, headers = {}) => ({
  status,
  headers: { 'content-type': 'application/json', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});
export const reply = json;

/** The default live answer (`DataStreamV3Schema`), `t` 5 s before the server's now. */
export const liveOf = (now, extra = {}) => ({
  v: 3,
  t: new Date(now - 5 * SECOND).toISOString(),
  iv: 10,
  pW: 1200,
  cW: 500,
  iW: 0,
  eW: 700,
  soc: 55.4,
  bcW: 0,
  bdW: 0,
  pWh: 3,
  cWh: 1,
  devices: [],
  ...extra,
});

/** The buckets of `[from, to)` (`DataMainV3Schema`), `wh(t)` the energies of each. */
export function rangeOf(from, to, wh = () => ({ pWh: 100, cWh: 40, iWh: 10, eWh: 60 })) {
  const data = [];
  const first = Math.ceil(from / BUCKET) * BUCKET;
  for (let t = first; t < to && data.length < 2000; t += BUCKET) {
    data.push({ t: new Date(t).toISOString(), ...wh(t) });
  }
  return { data, interval: 300 };
}

/**
 * The fake cloud: `routes.stream(ctx)` / `routes.range(ctx)` return an
 * answer `{ status, headers, body }`, an object (JSON 200), 'hang' (until
 * aborted) or throw. `ctx`: `{ url, query, headers, now }`. Every request is
 * kept in `requests`.
 */
export function fakeCloud(clock, routes = {}) {
  const cloud = {
    requests: [],
    routes: {
      stream: ({ now }) => liveOf(now),
      range: ({ query }) => rangeOf(Date.parse(query.from), Date.parse(query.to)),
      ...routes,
    },
    count: (kind) => cloud.requests.filter((r) => r.kind === kind).length,
    async transport(url, { headers, signal } = {}) {
      const u = new URL(url);
      const kind = u.pathname.endsWith('/data/stream')
        ? 'stream'
        : u.pathname.endsWith('/data/range')
          ? 'range'
          : 'other';
      const now = clock.now();
      const ctx = { url: u, query: Object.fromEntries(u.searchParams), headers, now, kind };
      cloud.requests.push(ctx);
      const route = cloud.routes[kind];
      const answer = route ? await route(ctx) : json(404, { error: 'Not Found' });
      if (answer === 'hang') {
        return new Promise((_, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      const res =
        answer && typeof answer.status === 'number' && 'body' in answer
          ? answer
          : json(200, answer);
      return { ...res, headers: { date: new Date(now).toUTCString(), ...res.headers } };
    },
  };
  return cloud;
}

export async function setup(
  t,
  {
    config = CONFIG,
    store = createMemoryStore(),
    devices,
    start = START,
    clock = testClock({ start }),
    cloud,
    salt,
    connect = true,
  } = {},
) {
  const gladys = createFakeGladys({ config, ...(devices ? { devices } : {}) });
  const logger = memoryLogger();
  const api = cloud ?? fakeCloud(clock);
  const app = new SolarManagerApp({
    gladys,
    logger,
    transport: (...args) => api.transport(...args),
    now: clock.now,
    monotonic: clock.monotonic,
    timers: clock.timers,
    store,
    ...(salt ? { salt } : {}),
  });
  registerHandlers(gladys, app, logger);
  clock.idle = () => !app.running;
  t.after(async () => {
    await Promise.race([app.stop(), new Promise((resolve) => setTimeout(resolve, 500))]);
  });
  const wait = async (ms = 0) => {
    await clock.advance(ms);
    for (let i = 0; i < 50 && app.running; i += 1) {
      await Promise.race([app.running, settle(5)]);
    }
    await settle(5);
  };
  /** Creates every discovered device in Gladys (the user's "Add"). */
  const createAll = async () => {
    for (const device of gladys.fake.discoveredDevices) {
      if (!gladys.fake.devices.some((d) => d.external_id === device.external_id)) {
        await gladys.fake.deviceCreated(device);
      }
    }
  };
  const ctx = { app, gladys, clock, store, cloud: api, logger, wait, createAll };
  if (connect) {
    await gladys.connect();
    await wait(0);
  }
  return ctx;
}

/** Everything the integration wrote out: logs, statuses, /data (no secret may be there). */
export const everything = ({ logger, gladys, store }) =>
  JSON.stringify([logger.lines, gladys.fake.connectionStatuses, store.data, gladys.fake.requests]);
