// -----------------------------------------------------------------------------
// Manifest keys, Solar Manager API constants, limits and timings.
//
// The API is the official "Solar Manager External API" (Swagger spec
// https://cloud.solar-manager.ch/swagger.json, version 1.100.0 read on
// 2026-12-04): the v1 read paths are deprecated, the v3 ones are used.
// -----------------------------------------------------------------------------

import { readFileSync } from 'node:fs';

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** The version of this integration, read from package.json (never written by hand here). */
export const VERSION = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

export const USER_AGENT = `gladys-solar-manager/${VERSION} (+https://github.com/LM1LC3N7/gladys-solar-manager)`;

export const API_BASE = 'https://cloud.solar-manager.ch';

/** The v3 read paths (GET, JSON), `{smId}` encoded. */
export const API_PATHS = {
  /** Live values of the gateway (raw data, a few seconds old). The main read. */
  stream: (smId) => `/v3/users/${encodeURIComponent(smId)}/data/stream`,
  /** Statistics by bucket of 5 minutes: the energy of each bucket builds the indexes. */
  range: (smId) => `/v3/users/${encodeURIComponent(smId)}/data/range`,
};

export const ACTIONS = {
  TEST_CONNECTION: 'test_connection',
  ACCEPT_INDEX: 'accept_index',
};

/** Live read interval, in seconds. No quota is published: one request a minute by default. */
export const POLL_SECONDS = { min: 60, max: 3600, default: 60 };

/** The maximum power of the installation, in kW: the margin of the index guard. */
export const MAX_POWER_KW = { min: 1, max: 1000, default: 36 };

/** kWh always accepted on top of the margin of the guard (rounding, a late read). */
export const INDEX_SLACK_KWH = 0.5;

export const TIMINGS = {
  requestTimeout: 15 * SECOND,
  /** The statistics (energy buckets): every 15 minutes, never sooner after a restart. */
  rangeEvery: 15 * MINUTE,
  /** A 401/403 of the statistics (not the key: the live read takes it): doubled up to 1 hour. */
  rangeDeniedMax: HOUR,
  /** A bucket is counted once it ended this long ago (the gateway sends late). */
  bucketSettle: 10 * MINUTE,
  /** A missing, empty or incomplete bucket is read again until it ended this long ago, then closed. */
  bucketHold: 2 * HOUR,
  /** At most this far back after an outage (older buckets are lost: counted less). */
  rangeLookback: 2 * DAY,
  /** One statistics read covers at most this much (an outage is caught up read after read). */
  rangeWindow: 6 * HOUR,
  /** A saved cursor further ahead of the server's clock than this is unreadable (placed again). */
  cursorAhead: HOUR,
  /** The size of a bucket asked for (the API offers 300, 900, 3600). */
  bucket: 300,
  /** A bucket time this close to the 5-minute UTC grid is taken as that slot; further: not counted. */
  gridTolerance: 15 * SECOND,
  /** 429: Retry-After when given, within 1 minute and 6 hours; 15 minutes without it. */
  rateLimitMin: MINUTE,
  rateLimitMax: 6 * HOUR,
  rateLimitDefault: 15 * MINUTE,
  /** 5xx: 5, 15, 30, then 60 minutes (never sooner than the interval). */
  unavailable: [5 * MINUTE, 15 * MINUTE, 30 * MINUTE, HOUR],
  /** Other failures (network, timeout, bad answer): the interval doubled up to 30 minutes. */
  backoffMax: 30 * MINUTE,
  /** A live value older than this (source time) is not published. */
  staleAfter: 2 * HOUR,
  /** A source time more than this ahead of the server's Date is unreadable. */
  futureSkew: 5 * MINUTE,
  /** /data unreadable: read again every 10 seconds, one read at a time. */
  storeRetry: 10 * SECOND,
  /** getConfig() failing: tried again after 5, 10, 30, then 60 seconds, without end. */
  configRetry: [5 * SECOND, 10 * SECOND, 30 * SECOND, MINUTE],
  /** stop() waits for the last save at most this long. */
  stopSave: 2 * SECOND,
  testCooldown: 30 * SECOND,
  /** An unchanged state is sent again every 30 minutes. */
  stateHeartbeat: 30 * MINUTE,
  flushInterval: SECOND,
};

export const LIMITS = {
  /** Gladys: 300 states per minute; a margin is kept. */
  statesPerMinute: 250,
  statesPerRequest: 100,
  /** A live answer or two days of 5-minute buckets (about 600 points): far below. */
  responseBytes: 1024 * 1024,
  /** Buckets read in one answer at most. */
  buckets: 1000,
  /**
   * Requests per UTC day: 1,440 live reads at the default pace and 96
   * statistics. Reached (a loop, a bug), every path waits for the next UTC day.
   */
  dailyRequests: 2000,
  apiKeyLength: 512,
  /** The highest power read as a measure, in W (10 MW). */
  powerMax: 10_000_000,
  /** The highest energy kept as an index, in kWh. */
  energyMax: 100_000_000,
};
