// -----------------------------------------------------------------------------
// The answers of the API -> plain values (pure). Strict numbers only: a
// string, null, '' or a boolean is unknown, never 0; a value out of its
// bounds is unknown too.
//
// Live (`DataStreamV3Schema`): `t` (source time), `pW` production, `cW`
// consumption, `soc` battery charge (%), `bcW` / `bdW` battery charge and
// discharge, `iW` / `eW` import from and export to the grid, all in W.
// The `...Wh` fields of the live answer cover only its own interval (`iv`,
// about 10 s): never summed (the reads between two polls would be lost).
//
// Statistics (`DataMainV3Schema`): `{ data: [{ t, pWh, cWh, iWh, eWh, ... }],
// interval }`, the energy of each bucket in Wh.
// -----------------------------------------------------------------------------

import { LIMITS } from './constants.js';
import { SolarError } from './http.js';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** A strict finite number within [min, max], else undefined. */
export function num(value, min = -Infinity, max = Infinity) {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
    ? value
    : undefined;
}

/** An ISO date string -> ms, else undefined. */
export function timeOf(value) {
  if (typeof value !== 'string' || value.length > 40) return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
}

/** The live answer -> `{ t, values }`; `bad_response` when it is not an object. */
export function parseStream(json) {
  if (!isObject(json)) throw new SolarError('bad_response', 'unexpected live answer');
  const power = (key) => num(json[key], 0, LIMITS.powerMax);
  const soc = num(json.soc, 0, 100);
  return {
    t: timeOf(json.t),
    values: {
      pv_power: power('pW'),
      consumption_power: power('cW'),
      import_power: power('iW'),
      export_power: power('eW'),
      battery_level: soc === undefined ? undefined : Math.round(soc),
      charge_power: power('bcW'),
      discharge_power: power('bdW'),
    },
  };
}

/** The energy fields of a bucket, by counter. */
export const BUCKET_FIELDS = {
  production: 'pWh',
  import: 'iWh',
  export: 'eWh',
  consumption: 'cWh',
};

/**
 * The statistics answer -> `{ interval (s) | undefined, buckets: [{ t, wh: { counter: Wh } }] }`,
 * sorted by time, bounded to LIMITS.buckets; a bucket without a readable
 * time is dropped; a field that is not a number is left out (unknown).
 */
export function parseRange(json) {
  if (!isObject(json) || !Array.isArray(json.data)) {
    throw new SolarError('bad_response', 'unexpected statistics answer');
  }
  const buckets = [];
  for (const point of json.data.slice(0, LIMITS.buckets)) {
    if (!isObject(point)) continue;
    const t = timeOf(point.t);
    if (t === undefined) continue;
    const wh = {};
    for (const [counter, field] of Object.entries(BUCKET_FIELDS)) {
      const value = num(point[field]);
      if (value !== undefined) wh[counter] = value;
    }
    buckets.push({ t, wh });
  }
  buckets.sort((a, b) => a.t - b.t);
  const interval = num(json.interval, 60, 3600);
  return { interval, buckets };
}
