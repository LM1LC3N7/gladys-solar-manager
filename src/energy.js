// -----------------------------------------------------------------------------
// Lifetime energy counters built from the 5-minute buckets of the statistics
// (pure). Solar Manager gives no lifetime counter in its v3 API: the live
// answer has the energy of its own 10-second interval only, the statistics
// the energy of each bucket. So each counter is
//
//   total (Wh) = what was counted before + the energy of every bucket, once
//
// kept in /data with:
// - `cursor`: the END (source time) of the last bucket closed for good;
//   nothing before it is ever counted again;
// - `seen`: the Wh already counted, by bucket time and counter, of the
//   buckets after the cursor (the open window, about 2 hours): a bucket read
//   again adds only what grew since, never a drop;
// - `at`: the end of the last bucket that brought any energy (the date of the
//   totals, for the index guard).
//
// A bucket is counted once it ended `settle` ago by the server's clock (the
// Date header of the answer). One that is missing, empty or incomplete is
// waited for: it is read again at every statistics read until it ended
// `hold` (2 hours) ago, then it is closed with what it had (what never came
// is lost: counted less, never more). Every doubt counts LESS:
// - a bucket off the 5-minute grid of the cursor is not counted;
// - two buckets of the same time: the smaller value of each counter;
// - a value that is not a number, below 0, or above what the installation
//   can produce in a bucket (`maxKw`, plus 50 Wh) is not counted;
// - after an outage longer than the look-back, the older buckets are lost;
// - a cursor more than an hour ahead of the server's clock is unreadable:
//   placed again (nothing counted up to there).
// A total never drops. The app saves the new state BEFORE it publishes it: a
// restart never counts a bucket again (a failed save drops the new state).
// The totals that Gladys counts (production, import) still pass the index
// guard (src/guard.js).
// -----------------------------------------------------------------------------

import { TIMINGS } from './constants.js';
import { BUCKET_FIELDS } from './model.js';

export const COUNTERS = Object.keys(BUCKET_FIELDS);
const SLACK_WH = 50;

/** True when the cursor cannot be trusted against the server's clock. */
const unreadable = (cursor, serverNow, aheadMs) =>
  typeof cursor !== 'number' || cursor > serverNow + aheadMs;

/**
 * The window to ask for, `{ from, to }` (ms): from the cursor (never older
 * than the look-back, kept on its grid), at most `windowMs` long, never past
 * the server's now. No cursor (or an unreadable one): the last half hour.
 */
export function rangeWindow(
  site,
  serverNow,
  {
    stepMs,
    lookbackMs = TIMINGS.rangeLookback,
    windowMs = TIMINGS.rangeWindow,
    aheadMs = TIMINGS.cursorAhead,
  },
) {
  const cursor = site?.cursor;
  if (unreadable(cursor, serverNow, aheadMs)) {
    return { from: serverNow - 2 * stepMs - 30 * 60_000, to: serverNow };
  }
  const oldest = serverNow - lookbackMs;
  const from = cursor >= oldest ? cursor : cursor + Math.ceil((oldest - cursor) / stepMs) * stepMs;
  return { from, to: Math.min(from + windowMs, serverNow) };
}

/**
 * Counts the buckets of an answer to the window `{ from, to }`. Returns
 * `{ site, counted, skipped, lost, placed }`, the site a NEW object (the old
 * one is untouched: the app keeps it when the save fails). `seed`: the Wh a
 * counter starts from when it has none yet (the value Gladys holds, or 0).
 */
export function countBuckets(
  site,
  buckets,
  {
    stepMs,
    serverNow,
    from,
    to,
    settleMs = TIMINGS.bucketSettle,
    holdMs = TIMINGS.bucketHold,
    aheadMs = TIMINGS.cursorAhead,
    maxKw,
    seed = {},
  },
) {
  const next = {
    cursor: site?.cursor ?? null,
    at: site?.at ?? null,
    wh: { ...(site?.wh ?? {}) },
    seen: structuredClone(site?.seen ?? {}),
  };
  const settled = Math.min(serverNow - settleMs, to);
  if (unreadable(next.cursor, serverNow, aheadMs)) {
    // No cursor, or one ahead of the server's clock: only placed (nothing
    // before is counted), at the end of the last settled bucket.
    const last = buckets.filter((b) => b.t + stepMs <= settled).at(-1);
    if (!last) return { site: next, counted: 0, skipped: 0, lost: 0, placed: false };
    next.cursor = last.t + stepMs;
    next.at = next.cursor;
    next.seen = {};
    for (const counter of COUNTERS) {
      if (next.wh[counter] === undefined) next.wh[counter] = seed[counter] ?? 0;
    }
    return { site: next, counted: 0, skipped: 0, lost: 0, placed: true };
  }
  // The answer by bucket time; two of the same time: the smaller of each counter.
  const byTime = new Map();
  for (const bucket of buckets) {
    const known = byTime.get(bucket.t);
    if (!known) {
      byTime.set(bucket.t, { ...bucket.wh });
      continue;
    }
    for (const counter of COUNTERS) {
      const a = known[counter];
      const b = bucket.wh[counter];
      known[counter] = a === undefined || b === undefined ? undefined : Math.min(a, b);
    }
  }
  const top = (maxKw * 1000 * stepMs) / 3_600_000 + SLACK_WH;
  // Buckets before `from` (an outage past the look-back) were not asked: lost.
  const start = Math.max(next.cursor, from);
  let counted = 0;
  let skipped = 0;
  for (let t = start; t + stepMs <= settled; t += stepMs) {
    const wh = byTime.get(t);
    if (!wh) continue;
    for (const counter of COUNTERS) {
      const value = wh[counter];
      if (value === undefined) continue;
      if (value < 0 || value > top) {
        skipped += 1;
        continue;
      }
      const before = next.seen[t]?.[counter] ?? 0;
      if (value <= before) continue;
      next.wh[counter] = (next.wh[counter] ?? seed[counter] ?? 0) + (value - before);
      next.seen[t] = { ...next.seen[t], [counter]: value };
      next.at = Math.max(next.at ?? 0, t + stepMs);
      counted += 1;
    }
  }
  // Closed for good: the buckets asked for that ended `hold` ago.
  const final = Math.min(serverNow - holdMs, to);
  let cursor = start;
  if (final > cursor) cursor += Math.floor((final - cursor) / stepMs) * stepMs;
  // Closed without any energy (missing or empty for 2 hours): said in the log.
  let lost = 0;
  for (let t = next.cursor; t < cursor; t += stepMs) {
    if (t >= start && !next.seen[t]) lost += 1;
  }
  next.cursor = Math.max(next.cursor, cursor);
  for (const key of Object.keys(next.seen)) {
    if (Number(key) < next.cursor) delete next.seen[key];
  }
  return { site: next, counted, skipped, lost, placed: false };
}

/** Wh -> kWh as published (to the Wh). */
export const kwhOf = (wh) => Math.round(wh) / 1000;
