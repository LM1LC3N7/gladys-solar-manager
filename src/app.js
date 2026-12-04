// -----------------------------------------------------------------------------
// The integration: one Solar Manager gateway (its smId) read through the
// official v3 cloud API with the user's API key, read only.
//
// - The live values (`/v3/users/{smId}/data/stream`) every interval (one
//   minute by default): powers and battery charge, published only when their
//   source time is new and less than 2 hours old by the server's clock.
// - The 5-minute energy buckets (`/v3/users/{smId}/data/range`) every 15
//   minutes build the lifetime counters (src/energy.js); the two Gladys counts
//   pass the index guard (src/guard.js). The new counters are saved to /data
//   BEFORE they are published: a restart never counts a bucket twice.
// - One request at a time; 429 (Retry-After), 5xx and the daily budget pause
//   every path, kept in /data; other failures double the interval up to 30
//   minutes. Never sooner than the interval: the time of each attempt is
//   saved before the read, a restart waits from it.
// - A 401 of the live read is a refused key: nothing more is sent with it
//   (two 8-bit prints of a salted hash in /data, the key itself in memory
//   only) until another key is saved or the Test button tries it once. A 403,
//   or a 401/403 of the statistics, is never a refused key.
// - Two clocks: `monotonic` paces the reads and the pauses (a wall clock set
//   back or forward never stops nor hurries them); `now` (wall) only dates
//   what /data keeps. The index guard is fed the source time of the buckets.
// - /data unreadable (not missing): nothing is sent, read again every 10 s,
//   one read at a time, never waited for without a bound.
// -----------------------------------------------------------------------------

import { createHmac, randomBytes } from 'node:crypto';
import { DEVICE_TRANSPORTS, createLogger } from '@gladysassistant/integration-sdk';
import { readRange, readStream } from './api.js';
import { normalizeConfig } from './config.js';
import { INDEX_SLACK_KWH, LIMITS, MINUTE, TIMINGS } from './constants.js';
import { KINDS, buildDevice, counterFeatures, deviceIds, kindsOf, liveStates } from './devices.js';
import { countBuckets, kwhOf, rangeWindow, slotOf } from './energy.js';
import { IndexGuard } from './guard.js';
import { SolarError, errorReason, httpsTransport, networkError } from './http.js';
import { FEATURE_NAMES, T, age, join } from './i18n.js';
import { parseRange, parseStream } from './model.js';
import { StatePublisher } from './publisher.js';
import { FileStore, dayOf, normalizeMemory } from './store.js';

/** The longest each pause may last, re-applied at every use (monotonic). */
const PAUSE_MAX = {
  rate: TIMINGS.rateLimitMax,
  unavailable: TIMINGS.unavailable.at(-1),
  budget: 25 * 60 * MINUTE,
};
const PAUSE_MESSAGES = { rate: T.rateLimited, unavailable: T.unavailable, budget: T.budget };
const PROBLEMS = {
  missing_key: T.missingKey,
  bad_key: T.badKey,
  missing_id: T.missingId,
  bad_id: T.badId,
};
/** The fields of a Gladys feature that a publication carries. */
const FEATURE_FIELDS = [
  'id',
  'energy_parent_id',
  'name',
  'external_id',
  'category',
  'type',
  'unit',
  'min',
  'max',
  'read_only',
  'has_feedback',
  'keep_history',
];

/**
 * Two 8-bit prints of a key under two labels: after a restart, another key is
 * taken for the refused one only if both coincide (1/65,536). In a running
 * process the refused key is compared in full.
 */
export const prints = (salt, key) =>
  ['a', 'b'].map((label) => createHmac('sha256', salt).update(`${label}\n${key}`).digest()[0]);

/** Resolves `fallback` after `ms` if `promise` is slower (never an unbounded wait). */
function within(promise, ms, timers, fallback) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => timers.clearTimeout(timer)),
    new Promise((resolve) => {
      timer = timers.setTimeout(() => resolve(fallback), ms);
    }),
  ]);
}

/**
 * An answer without `interval` is taken in buckets of `stepMs` only when
 * every time is on that grid and two slots in a row are `stepMs` apart (a
 * 900 s or 3600 s answer is on the grid too, never that close). Empty: nothing
 * to count either way.
 */
function onBucketGrid(buckets, stepMs) {
  if (buckets.length === 0) return true;
  let previous;
  let closest = Infinity;
  for (const { t } of buckets) {
    const slot = slotOf(t, stepMs);
    if (slot === undefined) return false;
    if (previous !== undefined && slot !== previous) closest = Math.min(closest, slot - previous);
    previous = slot;
  }
  return closest === stepMs;
}

/** The value Gladys holds for a feature of a created device, when it says so. */
function lastValueOf(device, featureId) {
  const feature = (device?.features ?? []).find((f) => f.external_id === featureId);
  const value = feature?.last_value;
  const at = Date.parse(feature?.last_value_changed ?? '');
  return typeof value === 'number' && Number.isFinite(value) && Number.isFinite(at)
    ? { value, at }
    : undefined;
}

export class SolarManagerApp {
  constructor({
    gladys,
    logger = createLogger({ name: 'solar-manager' }),
    transport = httpsTransport,
    now = Date.now,
    monotonic = () => performance.now(),
    timers = globalThis,
    store = new FileStore(),
    salt = () => randomBytes(16).toString('hex'),
  }) {
    this.gladys = gladys;
    this.logger = logger;
    this.rawTransport = transport;
    this.now = now;
    this.monotonic = monotonic;
    this.timers = timers;
    this.store = store;
    this.newSalt = salt;
    this.publisher = new StatePublisher({ gladys, logger, now: monotonic, timers });
    this.config = normalizeConfig();
    this.memory = normalizeMemory(null, now());
    /** /data read once: nothing is sent before. */
    this.loaded = false;
    this.loading = undefined;
    this.generation = 0;
    this.timer = undefined;
    this.storeTimer = undefined;
    this.configTimer = undefined;
    this.configFailures = 0;
    this.started = false;
    /** Set by stop() for good: no timer and no request after it. */
    this.closed = false;
    this.running = undefined;
    this.inflight = undefined;
    /** The refused key, this process only (the prints stay in /data). */
    this.refusedKey = undefined;
    /** A pause of every path: `{ kind, due (monotonic) }`. */
    this.pause = undefined;
    this.lastStatus = undefined;
    this.lastTestAt = -Infinity;
    /** Every device published in this run, by external id: a publication never shrinks. */
    this.known = new Map();
    this.published = undefined;
    this.badges = new Map();
    this.reset();
  }

  /** Forgets the state of this run tied to the key and the gateway (pauses stay). */
  reset() {
    this.values = undefined;
    this.valuesAt = undefined;
    this.kinds = new Set(['site']);
    this.guards = new Map();
    this.failures = 0;
    this.backoffDue = undefined;
    this.lastReadAt = undefined;
    this.lastRangeAt = undefined;
    this.rangeStep = TIMINGS.rangeEvery;
    /** undefined | 'stale' | 'no_time' */
    this.liveProblem = undefined;
    this.liveAge = 0;
    this.rangeDenied = false;
    /** undefined | 'refused' | 'denied' | 'failed' */
    this.problem = undefined;
    this.problemReason = '';
    this.okOnce = false;
  }

  get blocked() {
    return this.config.problem !== undefined || this.isRefused(this.config.apiKey);
  }

  // --- Lifecycle -------------------------------------------------------------

  /**
   * Connected to Gladys. The first time, start; after a reconnection, the
   * configuration is read again and what Gladys keeps in memory only is sent
   * again (status, Discovery, badges). Pauses, refusals and counters stay.
   * getConfig() failing is tried again without end (5, 10, 30, 60 s).
   */
  async connected() {
    if (this.closed) return;
    this.clearConfigTimer();
    let raw;
    try {
      raw = await this.gladys.getConfig();
    } catch (err) {
      if (this.closed) return;
      this.logger.warn(`Reading the configuration failed: ${err?.message ?? err}`);
      const steps = TIMINGS.configRetry;
      const wait = steps[Math.min(this.configFailures, steps.length - 1)];
      this.configFailures += 1;
      this.configTimer = this.timers.setTimeout(() => {
        this.configTimer = undefined;
        this.connected().catch((e) => this.logger.error('Start failed', e));
      }, wait);
      await this.setStatus(false, T.configUnread, { force: true });
      return;
    }
    // stop() while getConfig() was running: nothing starts.
    if (this.closed) return;
    this.configFailures = 0;
    if (!this.started) {
      this.started = true;
      await this.start(raw);
      return;
    }
    await this.configUpdated(raw);
    // Gladys may have restarted: every cache of what it holds is dropped.
    this.published = undefined;
    this.badges = new Map();
    this.gladys.forgetPublishedStates?.();
    await this.publishStatus({ force: true });
    await this.publishDevices();
    await this.publishBadges();
  }

  async start(raw = {}) {
    if (this.closed) return;
    this.config = normalizeConfig(raw);
    this.publisher.start();
    await this.ensureLoaded();
    if (this.closed) return;
    await this.publishStatus();
    await this.publishDevices();
    this.schedule();
  }

  /**
   * Stops every timer and the request in flight, for good (`closed`: no timer
   * nor request after it, even from a read or a getConfig() still running);
   * the last save waits 2 s at most.
   */
  async stop() {
    this.closed = true;
    this.generation += 1;
    this.clearTimer();
    this.clearConfigTimer();
    if (this.storeTimer) {
      this.timers.clearTimeout(this.storeTimer);
      this.storeTimer = undefined;
    }
    this.publisher.stop();
    this.inflight?.abort();
    if (this.loaded) {
      await within(
        this.store.save(this.memory).catch(() => {}),
        TIMINGS.stopSave,
        this.timers,
        undefined,
      );
    }
  }

  clearTimer() {
    if (this.timer) {
      this.timers.clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  clearConfigTimer() {
    if (this.configTimer) {
      this.timers.clearTimeout(this.configTimer);
      this.configTimer = undefined;
    }
  }

  /** New key or gateway: a fresh run; new interval: rescheduled; new language: renamed. */
  async configUpdated(raw = {}) {
    const next = normalizeConfig(raw);
    const previous = this.config;
    if (next.apiKey !== previous.apiKey || next.smId !== previous.smId) {
      // After a restart only the prints were known: the key in use when they
      // matched is taken as the refused one, so the new key is compared in full.
      if (
        next.apiKey !== previous.apiKey &&
        this.refusedKey === undefined &&
        this.memory.refused &&
        previous.apiKey &&
        this.printsMatch(previous.apiKey)
      ) {
        this.refusedKey = previous.apiKey;
      }
      this.generation += 1;
      this.clearTimer();
      this.inflight?.abort();
      this.config = next;
      this.reset();
      this.lastStatus = undefined;
      await this.publishStatus();
      await this.publishDevices();
      await this.publishBadges();
      this.schedule();
      return;
    }
    this.config = next;
    if (next.maxKw !== previous.maxKw) this.guards = new Map();
    if (next.pollMs !== previous.pollMs) this.schedule();
    if (next.language !== previous.language) {
      this.published = undefined;
      await this.publishDevices();
    }
  }

  // --- /data -------------------------------------------------------------------

  /** Starts a read of /data unless one is running; applies it when it succeeds. */
  startLoad() {
    if (this.loaded || this.loading) return this.loading;
    this.loading = Promise.resolve()
      .then(() => this.store.load())
      .then(
        (raw) => {
          this.loading = undefined;
          if (!this.loaded) this.applyMemory(raw);
        },
        (err) => {
          this.loading = undefined;
          this.logger.warn(`Reading /data failed: ${err?.message ?? 'error'}`);
        },
      );
    return this.loading;
  }

  /** Waits for /data at most `storeRetry`; otherwise says so and tries again every 10 s. */
  async ensureLoaded() {
    if (this.loaded) return true;
    await within(this.startLoad(), TIMINGS.storeRetry, this.timers, undefined);
    if (this.loaded) return true;
    if (!this.storeTimer && !this.closed) {
      const generation = this.generation;
      this.storeTimer = this.timers.setTimeout(async () => {
        this.storeTimer = undefined;
        if (generation !== this.generation) return;
        if (await this.ensureLoaded()) {
          await this.publishStatus();
          this.schedule();
        }
      }, TIMINGS.storeRetry);
    }
    return false;
  }

  applyMemory(raw) {
    const now = this.now();
    const mono = this.monotonic();
    this.memory = normalizeMemory(raw, now);
    this.loaded = true;
    const pause = this.memory.pause;
    if (pause) {
      const left = Math.min(pause.until - now, PAUSE_MAX[pause.kind]);
      this.pause = { kind: pause.kind, due: mono + left };
    }
    // The last attempt brought onto the monotonic clock: a restart never reads sooner.
    if (this.memory.lastAttemptAt !== null) {
      this.lastReadAt = mono - (now - this.memory.lastAttemptAt);
    }
    if (this.memory.lastRangeAt !== null) {
      this.lastRangeAt = mono - (now - this.memory.lastRangeAt);
    }
    if (this.memory.refused && this.config.apiKey && this.printsMatch(this.config.apiKey)) {
      this.refusedKey = this.config.apiKey;
    }
  }

  async save() {
    if (!this.loaded) return false;
    try {
      await this.store.save(this.memory);
      return true;
    } catch (err) {
      this.logger.warn(`Saving /data failed: ${err?.message ?? 'error'}`);
      return false;
    }
  }

  // --- Refused key ---------------------------------------------------------------

  printsMatch(key) {
    const refused = this.memory.refused;
    if (!refused || !key) return false;
    const fp = prints(refused.salt, key);
    return fp[0] === refused.fp[0] && fp[1] === refused.fp[1];
  }

  isRefused(key) {
    if (!this.memory.refused || !key) return false;
    if (this.refusedKey !== undefined) return key === this.refusedKey;
    return this.printsMatch(key);
  }

  async refuse() {
    const salt = this.newSalt();
    this.memory.refused = { salt, fp: prints(salt, this.config.apiKey) };
    this.refusedKey = this.config.apiKey;
    this.clearTimer();
    await this.save();
    this.logger.warn('Solar Manager refused the API key (HTTP 401): stopped until it changes');
  }

  // --- Pacing --------------------------------------------------------------------

  /** The rest of the pause (ms), capped at every use. */
  pauseLeft(mono) {
    if (!this.pause) return 0;
    const left = Math.min(Math.max(0, this.pause.due - mono), PAUSE_MAX[this.pause.kind]);
    if (left <= 0) this.pause = undefined;
    return left;
  }

  /** The monotonic time from which the next live read may start, from the caller's clock read. */
  dueAt(mono) {
    let due = this.lastReadAt === undefined ? mono : this.lastReadAt + this.config.pollMs;
    if (this.backoffDue !== undefined) due = Math.max(due, this.backoffDue);
    return Math.max(due, mono + this.pauseLeft(mono));
  }

  schedule() {
    this.clearTimer();
    if (this.closed || !this.loaded || this.blocked) return;
    const mono = this.monotonic();
    const wait = Math.max(0, this.dueAt(mono) - mono);
    const generation = this.generation;
    this.timer = this.timers.setTimeout(() => {
      this.timer = undefined;
      if (generation === this.generation && !this.closed) this.tick();
    }, wait);
  }

  /** One cycle unless one is running; the next one is scheduled after it. */
  tick({ force = false } = {}) {
    if (this.closed) return Promise.resolve();
    if (this.running) return this.running;
    this.running = this.cycle({ force })
      .catch((err) => this.logger.error('Read cycle failed', err))
      .finally(() => {
        this.running = undefined;
        this.schedule();
      });
    return this.running;
  }

  /** One more request today; refused once the daily budget is spent. */
  countRequest() {
    const day = dayOf(this.now());
    if (this.memory.requests.day !== day) this.memory.requests = { day, count: 0 };
    if (this.memory.requests.count >= LIMITS.dailyRequests) {
      throw new SolarError('budget', 'daily number of requests reached');
    }
    this.memory.requests.count += 1;
  }

  /** The transport, counted in the budget, abortable by stop(), errors made safe. */
  async transport(url, options) {
    // The last check before a request: nothing leaves after stop().
    if (this.closed) throw new SolarError('aborted', 'stopped');
    this.countRequest();
    const controller = new AbortController();
    this.inflight = controller;
    try {
      return await this.rawTransport(url, { ...options, signal: controller.signal });
    } catch (err) {
      throw controller.signal.aborted
        ? new SolarError('aborted', 'request aborted')
        : networkError(err);
    } finally {
      if (this.inflight === controller) this.inflight = undefined;
    }
  }

  options() {
    return {
      apiKey: this.config.apiKey,
      now: this.now(),
      timeout: TIMINGS.requestTimeout,
    };
  }

  // --- The read cycle --------------------------------------------------------------

  /**
   * The live read, then the statistics when due. `force`: the Test button
   * on a refused key (one read, the pause still applies).
   */
  async cycle({ force = false } = {}) {
    const generation = this.generation;
    if (this.closed || !this.loaded || this.config.problem) return;
    if (!force && this.isRefused(this.config.apiKey)) return;
    const mono = this.monotonic();
    if (this.pauseLeft(mono) > 0) return;
    if (!force && this.dueAt(mono) > mono) return;
    this.lastReadAt = mono;
    // The attempt is in /data before the request: a restart never reads sooner.
    this.memory.lastAttemptAt = this.now();
    await this.save();
    if (generation !== this.generation) return;
    const { smId } = this.config;
    let live;
    try {
      live = await readStream((u, o) => this.transport(u, o), smId, this.options());
    } catch (err) {
      if (generation === this.generation) await this.failed(err);
      return;
    }
    if (generation !== this.generation) return;
    await this.liveRead(live, mono);
    if (generation !== this.generation) return;
    await this.maybeRange(generation, mono, live.serverNow, live.dated);
    if (generation !== this.generation) return;
    // The source time of the live values and the guard states, for a restart.
    await this.save();
    await this.flush();
    await this.publishStatus();
    await this.publishBadges();
  }

  /** A live answer: the refusal lifted, the values published when their source time is new and fresh. */
  async liveRead({ json, serverNow }, mono = this.monotonic()) {
    if (this.memory.refused) {
      this.memory.refused = null;
      this.refusedKey = undefined;
      this.logger.info('Solar Manager accepted the API key');
      await this.save();
    }
    let parsed;
    try {
      parsed = parseStream(json);
    } catch (err) {
      await this.failed(err);
      return;
    }
    // Reset only by a readable answer: an unreadable one keeps doubling the wait.
    this.failures = 0;
    this.backoffDue = undefined;
    this.problem = undefined;
    this.okOnce = true;
    const { smId } = this.config;
    const { t, values } = parsed;
    if (t === undefined || t > serverNow + TIMINGS.futureSkew) {
      this.liveProblem = 'no_time';
      return;
    }
    this.liveAge = Math.max(0, serverNow - t);
    if (this.liveAge > TIMINGS.staleAfter) {
      this.liveProblem = 'stale';
      return;
    }
    this.liveProblem = undefined;
    const last = this.memory.live[smId]?.t;
    if (last !== undefined && t <= last && last <= serverNow + TIMINGS.futureSkew) {
      // The same or an older source time: nothing new, never published as new.
      return;
    }
    this.memory.live[smId] = { t, changedAt: this.now() };
    this.values = values;
    /** How old the values were, and when (monotonic): republished only while fresh. */
    this.valuesAt = { age: this.liveAge, mono };
    let grew = false;
    for (const kind of kindsOf(values)) {
      if (!this.kinds.has(kind)) {
        this.kinds.add(kind);
        grew = true;
      }
    }
    if (grew || this.published === undefined) await this.publishDevices();
    this.queueLive();
  }

  /** The last live values while their source time is less than 2 hours old (and no problem since). */
  freshValues(mono = this.monotonic()) {
    if (!this.values || !this.valuesAt || this.liveProblem) return undefined;
    const age = this.valuesAt.age + Math.max(0, mono - this.valuesAt.mono);
    return age < TIMINGS.staleAfter ? this.values : undefined;
  }

  /**
   * The statistics, every 15 minutes (doubled up to 1 hour after a 401/403),
   * placed by the server's clock of the live answer just read (`serverNow`;
   * `dated`: it is the answer's Date header, not the local clock).
   */
  async maybeRange(generation, mono, serverNow = this.now(), dated = false) {
    const step = Math.max(TIMINGS.rangeEvery, this.rangeStep);
    if (this.lastRangeAt !== undefined && mono < this.lastRangeAt + step) return;
    const { smId } = this.config;
    const stepMs = TIMINGS.bucket * 1000;
    const site = this.memory.sites[smId];
    if (this.cursorWaits(site, serverNow, dated)) return;
    this.lastRangeAt = mono;
    this.memory.lastRangeAt = this.now();
    const { from, to } = rangeWindow(site, serverNow, { stepMs });
    // Nothing can have ended yet (a cursor just ahead of the server's clock).
    if (to - from < stepMs) return;
    let answer;
    try {
      answer = await readRange((u, o) => this.transport(u, o), smId, {
        ...this.options(),
        from,
        to,
        interval: TIMINGS.bucket,
      });
    } catch (err) {
      if (generation !== this.generation) return;
      if (err.kind === 'denied') {
        this.rangeDenied = true;
        this.rangeStep = Math.min(
          Math.max(TIMINGS.rangeEvery, this.rangeStep) * 2,
          TIMINGS.rangeDeniedMax,
        );
      } else if (['rate_limited', 'unavailable', 'budget'].includes(err.kind)) {
        await this.setPause(err);
      }
      this.logger.warn(`Reading the statistics failed: ${errorReason(err)}`);
      return;
    }
    if (generation !== this.generation) return;
    this.rangeDenied = false;
    this.rangeStep = TIMINGS.rangeEvery;
    let parsed;
    try {
      parsed = parseRange(answer.json);
    } catch (err) {
      this.logger.warn(`Reading the statistics failed: ${errorReason(err)}`);
      return;
    }
    // Only an answer in the buckets asked for: another size would overlap them.
    // Without `interval` (optional in the spec), 300 s only when every time is
    // on the 5-minute grid and two slots in a row are 5 minutes apart.
    if (parsed.interval === undefined) {
      if (!onBucketGrid(parsed.buckets, stepMs)) {
        if (!this.warnedNoInterval) {
          this.warnedNoInterval = true;
          this.logger.warn(
            `Solar Manager answered the statistics without a bucket size, off the ${TIMINGS.bucket} s grid: nothing counted, tried again later`,
          );
        }
        return;
      }
      this.warnedNoInterval = false;
    } else if (parsed.interval !== TIMINGS.bucket) {
      this.logger.warn(
        `Solar Manager answered the statistics in buckets of ${parsed.interval} s, not ${TIMINGS.bucket} s: nothing counted, tried again later`,
      );
      return;
    }
    if (this.cursorWaits(site, answer.serverNow, answer.dated)) return;
    if (typeof site?.cursor === 'number' && site.cursor > answer.serverNow + TIMINGS.cursorAhead) {
      this.logger.warn(
        'The saved energy cursor is ahead of the clock of Solar Manager: placed again (nothing counted up to now)',
      );
    }
    const {
      site: next,
      counted,
      skipped,
      lost,
    } = countBuckets(site, parsed.buckets, {
      stepMs,
      serverNow: answer.serverNow,
      from,
      to,
      maxKw: this.config.maxKw,
      seed: this.seedOf(smId),
      dated: answer.dated,
    });
    if (skipped > 0) {
      this.logger.warn(`${skipped} energy value(s) of Solar Manager out of bounds: not counted`);
    }
    if (lost > 0) {
      this.logger.warn(
        `${lost} energy bucket(s) of Solar Manager still missing after 2 hours: left out (counted less)`,
      );
    }
    const before = this.memory.sites[smId];
    this.memory.sites[smId] = next;
    // Saved before anything is published: if the save fails, the new counters
    // are dropped (counted again from the old cursor at the next read).
    if (!(await this.save())) {
      if (this.memory.sites[smId] === next) {
        if (before) this.memory.sites[smId] = before;
        else delete this.memory.sites[smId];
      }
      return;
    }
    if (generation !== this.generation) return;
    if (counted > 0) this.logger.debug?.(`${counted} energy value(s) counted`);
    this.applyCounters();
  }

  /**
   * A saved cursor more than an hour ahead of a time that is NOT the server's
   * Date (no readable header: the local clock): the clock may be wrong, not
   * the cursor. Nothing is read nor placed again (that could count twice):
   * the module waits for a dated answer. Said once in the log.
   */
  cursorWaits(site, serverNow, dated) {
    const ahead = typeof site?.cursor === 'number' && site.cursor > serverNow + TIMINGS.cursorAhead;
    if (!ahead || dated) {
      this.warnedUndated = false;
      return false;
    }
    if (!this.warnedUndated) {
      this.warnedUndated = true;
      this.logger.warn(
        'The saved energy cursor is ahead of the local clock and Solar Manager sent no readable Date: nothing counted until it does',
      );
    }
    return true;
  }

  /** The source time of the saved counters: the time covered by the buckets counted. */
  get dataAt() {
    const site = this.memory.sites[this.config.smId];
    const at = site?.at ?? site?.cursor;
    return typeof at === 'number' ? at : undefined;
  }

  /** The Wh a counter starts from when it has none: the value Gladys holds, or 0. */
  seedOf(smId) {
    const seed = {};
    const created = this.createdDevices();
    for (const kind of Object.keys(KINDS)) {
      const device = created.get(deviceIds(this.gladys, kind, smId).device);
      if (!device) continue;
      for (const [featureId, counter] of counterFeatures(this.gladys, kind, smId)) {
        const last = lastValueOf(device, featureId);
        if (last && last.value > 0) seed[counter] = last.value * 1000;
      }
    }
    return seed;
  }

  /** A failed live read: a refusal, a pause, or a longer wait. */
  async failed(err) {
    if (err.kind === 'aborted') return;
    this.logger.warn(`Reading Solar Manager failed: ${errorReason(err)}`);
    if (err.kind === 'refused') {
      this.problem = 'refused';
      await this.refuse();
    } else if (['rate_limited', 'unavailable', 'budget'].includes(err.kind)) {
      this.failures += 1;
      this.problem = undefined;
      await this.setPause(err);
    } else {
      this.failures += 1;
      this.problem = err.kind === 'denied' ? 'denied' : 'failed';
      this.problemReason = errorReason(err);
      const limit = err.kind === 'denied' ? TIMINGS.rangeDeniedMax : TIMINGS.backoffMax;
      const wait = Math.min(this.config.pollMs * 2 ** Math.min(this.failures, 10), limit);
      this.backoffDue = this.monotonic() + Math.max(this.config.pollMs, wait);
    }
    await this.publishStatus();
    await this.publishBadges();
  }

  /** A 429, a 5xx or the daily budget: a pause of every path, kept in /data. */
  async setPause(err) {
    const now = this.now();
    let kind;
    let wait;
    if (err.kind === 'rate_limited') {
      kind = 'rate';
      wait = Math.min(
        TIMINGS.rateLimitMax,
        Math.max(TIMINGS.rateLimitMin, err.retryAfter ?? TIMINGS.rateLimitDefault),
      );
    } else if (err.kind === 'budget') {
      kind = 'budget';
      wait = (dayOf(now) + 1) * 86_400_000 - now + MINUTE;
    } else {
      kind = 'unavailable';
      const steps = TIMINGS.unavailable;
      wait = Math.max(
        this.config.pollMs,
        steps[Math.min(Math.max(0, this.failures - 1), steps.length - 1)],
      );
    }
    const mono = this.monotonic();
    const due = mono + wait;
    if (!this.pause || due > this.pause.due) this.pause = { kind, due };
    this.memory.pause = { kind: this.pause.kind, until: now + (this.pause.due - mono) };
    await this.save();
  }

  // --- Status ----------------------------------------------------------------------

  async setStatus(connected, message, { force = false } = {}) {
    const key = JSON.stringify([connected, message ?? null]);
    if (!force && key === this.lastStatus) return;
    this.lastStatus = key;
    await this.gladys
      .setConnectionStatus(connected, message)
      .catch((err) => this.logger.warn(`setConnectionStatus failed: ${err.message}`));
  }

  get lastMessage() {
    return JSON.parse(this.lastStatus ?? '[false,null]')[1] ?? undefined;
  }

  /** The status from what is known now (one message, both languages). */
  statusNow() {
    if (this.config.problem) return [false, PROBLEMS[this.config.problem]];
    if (!this.loaded) return [false, T.storeUnreadable];
    if (this.isRefused(this.config.apiKey)) return [false, T.refused];
    const mono = this.monotonic();
    const left = this.pauseLeft(mono);
    if (left > 0) return [false, PAUSE_MESSAGES[this.pause.kind](age(left))];
    if (this.problem === 'denied') return [false, T.denied];
    if (this.problem === 'failed') {
      return [false, join(T.failed(this.problemReason), T.nextRead(age(this.dueAt(mono) - mono)))];
    }
    if (!this.okOnce) return [false, T.connecting];
    if (this.liveProblem === 'no_time') return [false, T.noTime];
    if (this.liveProblem === 'stale') return [false, T.stale(age(this.liveAge))];
    const notes = [T.ok];
    if (this.rangeDenied) notes.push(T.rangeDenied);
    const held = [...this.guards.values()]
      .filter((e) => e.guard.held)
      .map((e) => FEATURE_NAMES[e.role]);
    if (held.length > 0) notes.push(T.held(held));
    return [true, join(...notes)];
  }

  async publishStatus({ force = false } = {}) {
    const [connected, message] = this.statusNow();
    await this.setStatus(connected, message, { force });
  }

  get unreachable() {
    return (
      !this.okOnce ||
      this.blocked ||
      Boolean(this.problem) ||
      Boolean(this.liveProblem) ||
      this.pauseLeft(this.monotonic()) > 0
    );
  }

  // --- Gladys ------------------------------------------------------------------------

  createdDevices() {
    return new Map((this.gladys.devices ?? []).map((d) => [d.external_id, d]));
  }

  createdFeatures() {
    return new Set(
      (this.gladys.devices ?? []).flatMap((d) => (d.features ?? []).map((f) => f.external_id)),
    );
  }

  /**
   * The devices of the gateway, merged so that nothing ever disappears: a
   * created device keeps its features as Gladys has them, plus any new one;
   * a created grid or battery device stays offered.
   */
  async publishDevices() {
    if (this.config.problem) return;
    const { smId } = this.config;
    const created = this.createdDevices();
    for (const kind of Object.keys(KINDS)) {
      if (created.has(deviceIds(this.gladys, kind, smId).device)) this.kinds.add(kind);
    }
    for (const kind of this.kinds) {
      const fresh = buildDevice(this.gladys, kind, smId, this.config.language);
      const previous = this.known.get(fresh.external_id);
      const mine = created.get(fresh.external_id);
      const features = new Map();
      for (const f of mine?.features ?? []) {
        features.set(
          f.external_id,
          Object.fromEntries(
            FEATURE_FIELDS.filter((k) => f[k] !== undefined && f[k] !== null).map((k) => [k, f[k]]),
          ),
        );
      }
      for (const f of [...(previous?.features ?? []), ...fresh.features]) {
        if (!features.has(f.external_id)) features.set(f.external_id, f);
      }
      if (!previous && this.known.size >= 15) continue;
      this.known.set(fresh.external_id, { ...fresh, features: [...features.values()] });
    }
    const list = [...this.known.values()].filter((d) => d.params?.[0]?.value === smId);
    const json = JSON.stringify(list);
    if (list.length === 0 || json === this.published) return;
    try {
      await this.gladys.publishDiscoveredDevices(list);
      this.published = json;
    } catch (err) {
      this.logger.warn(`Publishing the discovered devices failed: ${err.message}`);
    }
  }

  /**
   * The live values of the last read, for the created features, only while
   * they are fresh (deviceCreated / DEVICE_UPDATED never republish a stale one).
   */
  queueLive(created = this.createdFeatures()) {
    const values = this.freshValues();
    if (!values) return;
    const { smId } = this.config;
    for (const kind of this.kinds) {
      for (const [featureId, value] of liveStates(this.gladys, kind, smId, values)) {
        if (created.has(featureId)) this.publisher.push(featureId, { state: value });
      }
    }
  }

  guardOf(featureId, device, role) {
    let entry = this.guards.get(featureId);
    if (!entry) {
      const guard = new IndexGuard(
        lastValueOf(device, featureId),
        this.memory.indexes[featureId],
        this.dataAt,
        { maxKw: this.config.maxKw, slackKwh: INDEX_SLACK_KWH },
      );
      entry = { guard, role };
      this.guards.set(featureId, entry);
    }
    return entry;
  }

  /**
   * The counters saved in /data -> Gladys, for the created features. The
   * indexes pass their guard, dated with the time the counted buckets cover
   * (source time): a plausible value is published; while one is held, the
   * last accepted one is sent again; never 0.
   */
  applyCounters() {
    const { smId } = this.config;
    const site = this.memory.sites[smId];
    if (!site || this.dataAt === undefined) return;
    const created = this.createdDevices();
    for (const kind of this.kinds) {
      const device = created.get(deviceIds(this.gladys, kind, smId).device);
      if (!device) continue;
      const features = new Set((device.features ?? []).map((f) => f.external_id));
      for (const [featureId, counter, index, role] of counterFeatures(this.gladys, kind, smId)) {
        const wh = site.wh[counter];
        if (!features.has(featureId) || typeof wh !== 'number') continue;
        const value = kwhOf(wh);
        if (!index) {
          if (value > 0) this.publisher.push(featureId, { state: value });
          continue;
        }
        const { guard } = this.guardOf(featureId, device, role);
        const plausible = guard.accept(value, this.dataAt);
        this.memory.indexes[featureId] = guard.state();
        // A value of 0 is never published, but it is no jump: said only when held.
        if (!plausible && guard.held) {
          this.logger.warn(
            `Solar Manager ${role} ${guard.held?.direction === 'down' ? 'drop' : 'jump'} held back: the "Accept the held indexes" button takes it`,
          );
        }
        const sent = plausible ? value : guard.held ? guard.last?.value : undefined;
        if (typeof sent === 'number' && Number.isFinite(sent) && sent > 0) {
          this.publisher.push(featureId, { state: sent });
        }
      }
    }
  }

  /** The "Accept the held indexes" button: every index held, as shown now. */
  async acceptIndex() {
    const names = [];
    const values = [];
    for (const entry of this.guards.values()) {
      const taken = entry.guard.acceptHeld();
      if (taken) {
        names.push(FEATURE_NAMES[entry.role]);
        values.push(taken.to);
      }
    }
    if (names.length === 0) return T.accept.nothing;
    this.logger.info(`${names.length} held index(es) accepted by the user`);
    return T.accept.done(names, values);
  }

  async flush() {
    await this.publisher
      .flush()
      .catch((err) => this.logger.warn(`Sending to Gladys failed: ${err.message}`));
  }

  /** One badge per created device of this gateway: cloud, or unreachable. */
  async publishBadges() {
    if (this.config.problem) return;
    const { smId } = this.config;
    const transport = this.unreachable ? DEVICE_TRANSPORTS.UNREACHABLE : DEVICE_TRANSPORTS.CLOUD;
    const entries = [];
    const mine = new Set(Object.keys(KINDS).map((k) => deviceIds(this.gladys, k, smId).device));
    for (const device of this.gladys.devices ?? []) {
      if (!mine.has(device.external_id)) continue;
      if (this.badges.get(device.external_id) !== transport) {
        entries.push({ external_id: device.external_id, transport });
      }
    }
    if (entries.length === 0) return;
    try {
      await this.gladys.publishTransports(entries);
      for (const entry of entries) this.badges.set(entry.external_id, entry.transport);
    } catch (err) {
      this.logger.warn(`Transport badges failed: ${err.message}`);
    }
  }

  /** A device created: its indexes start from what Gladys holds (no state of a deleted one). */
  async deviceCreated(device) {
    if (device?.external_id) {
      for (const f of device.features ?? []) {
        delete this.memory.indexes[f.external_id];
        this.guards.delete(f.external_id);
      }
    }
    await this.deviceUpdated(device);
  }

  /** A device updated (new features): the last fresh values and the saved counters right away. */
  async deviceUpdated(device) {
    if (device?.external_id) this.badges.delete(device.external_id);
    const created = this.createdFeatures();
    for (const f of device?.features ?? []) created.add(f.external_id);
    this.queueLive(created);
    this.applyCounters();
    await this.save();
    await this.flush();
    await this.publishBadges();
  }

  async deviceDeleted(device) {
    if (!device?.external_id) return;
    this.badges.delete(device.external_id);
    this.publisher.forget(device.external_id);
    let changed = false;
    for (const id of [...this.guards.keys()]) {
      if (id.startsWith(`${device.external_id}:`)) this.guards.delete(id);
    }
    for (const id of Object.keys(this.memory.indexes)) {
      if (id.startsWith(`${device.external_id}:`)) {
        delete this.memory.indexes[id];
        changed = true;
      }
    }
    if (changed) await this.save();
  }

  /** The Discovery tab asks for a scan: the devices known now (never a read). */
  async scan() {
    this.published = undefined;
    await this.publishDevices();
  }

  /**
   * The "Test Solar Manager" button: never sooner than the interval nor
   * during a pause; once per click (30 s apart) on a refused key.
   */
  async testConnection() {
    if (this.config.problem) return PROBLEMS[this.config.problem];
    if (!(await this.ensureLoaded())) return T.storeUnreadable;
    const mono = this.monotonic();
    const left = this.pauseLeft(mono);
    if (left > 0) return PAUSE_MESSAGES[this.pause.kind](age(left));
    if (this.running) return T.busy;
    if (this.isRefused(this.config.apiKey)) {
      if (mono - this.lastTestAt < TIMINGS.testCooldown) return join(T.cooldown, T.refused);
      this.lastTestAt = mono;
      await this.tick({ force: true });
      return this.lastMessage ?? T.refused;
    }
    const due = this.dueAt(mono);
    if (due > mono) {
      const next = T.nextRead(age(due - mono));
      const last = this.lastMessage;
      return last ? join(last, next) : next;
    }
    await this.tick();
    return this.lastMessage ?? T.connecting;
  }
}
