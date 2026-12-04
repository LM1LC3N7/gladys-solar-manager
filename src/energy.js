// -----------------------------------------------------------------------------
// Lifetime energy counters built from the 5-minute buckets of the statistics
// (pure). Solar Manager gives no lifetime counter in its v3 API: the live
// answer has the energy of its own 10-second interval only, the statistics
// the energy of each bucket. So each counter is
//
//   total (Wh) = what was counted before + the energy of every bucket counted once
//
// with a cursor (the time of the last bucket counted) kept in /data next to
// the totals. Every doubt counts LESS, never more:
// - a bucket is counted once it ended `settle` ago by the server's clock
//   (the Date header of the answer), never twice (only after the cursor);
// - a value that is not a number, below 0, or above what the installation
//   can produce in a bucket (`maxKw`, plus 50 Wh) is not counted;
// - after an outage longer than the look-back, the older buckets are lost;
// - a bucket the cloud completes after it was counted keeps what was counted.
// A total never drops. The app saves the new state BEFORE it publishes it: a
// restart never counts a bucket again (a failed save drops the new state).
// The totals that Gladys counts (production, import) still pass the index
// guard (src/guard.js).
// -----------------------------------------------------------------------------

import { BUCKET_FIELDS } from './model.js';

export const COUNTERS = Object.keys(BUCKET_FIELDS);
const SLACK_WH = 50;

/** The first bucket time to ask for (ms), from the cursor, never older than the look-back. */
export function rangeStart(site, serverNow, { stepMs, lookbackMs }) {
  const oldest = serverNow - lookbackMs;
  return site?.cursor
    ? Math.max(site.cursor + stepMs, oldest)
    : serverNow - 2 * stepMs - 30 * 60_000;
}

/**
 * Counts the buckets of an answer. Returns `{ site, counted, skipped }`, the
 * site a NEW object (the old one is untouched: the app keeps it when the save
 * fails). `seed`: the Wh a counter starts from when it has none yet (the
 * value Gladys holds, or 0).
 */
export function countBuckets(site, buckets, { stepMs, serverNow, settleMs, maxKw, seed = {} }) {
  const next = { cursor: site?.cursor ?? null, wh: { ...(site?.wh ?? {}) } };
  const top = (maxKw * 1000 * stepMs) / 3_600_000 + SLACK_WH;
  const ready = buckets.filter(
    (b) => b.t + stepMs <= serverNow - settleMs && (next.cursor === null || b.t > next.cursor),
  );
  if (ready.length === 0) return { site: next, counted: 0, skipped: 0 };
  if (next.cursor === null) {
    // The first answer only places the cursor: what came before is not counted.
    next.cursor = ready.at(-1).t;
    for (const counter of COUNTERS) {
      if (next.wh[counter] === undefined) next.wh[counter] = seed[counter] ?? 0;
    }
    return { site: next, counted: 0, skipped: 0 };
  }
  let counted = 0;
  let skipped = 0;
  for (const bucket of ready) {
    for (const counter of COUNTERS) {
      const value = bucket.wh[counter];
      if (value === undefined) continue;
      if (value < 0 || value > top) {
        skipped += 1;
        continue;
      }
      next.wh[counter] = (next.wh[counter] ?? seed[counter] ?? 0) + value;
      counted += 1;
    }
    next.cursor = bucket.t;
  }
  return { site: next, counted, skipped };
}

/** Wh -> kWh as published (to the Wh). */
export const kwhOf = (wh) => Math.round(wh) / 1000;
