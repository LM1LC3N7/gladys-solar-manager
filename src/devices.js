// -----------------------------------------------------------------------------
// The Solar Manager gateway -> Gladys devices and their states (pure).
//
// Up to three devices per gateway, ids from the Solar Manager ID (smId),
// all read only:
//   - `site:<smId>`: the solar production and the consumption of the home;
//   - `grid:<smId>`: the exchanges with the grid, once the API gives one;
//   - `battery:<smId>`: the battery, once the API gives its charge.
// The grid is its own device so that a home whose grid meter already feeds
// Gladys (Linky, P1…) can leave it out: its import would be counted twice.
//
// Energy rules of the Gladys core:
// - two indexes only, both through the guard (src/guard.js): the energy
//   bought from the grid (`grid` / `import_index`, `energy-sensor` / `index`,
//   the one the core bills) and the solar production (`site` /
//   `production_index`, `energy-production-sensor` / `index`). Both are
//   lifetime totals built from the 5-minute buckets (src/energy.js), never a
//   daily total, never the injection;
// - the consumption and the injection totals are plain sensors (`unknown` /
//   `decimal`, the unit in the name): counted by nobody;
// - the solar power is `energy-production-sensor` / `power`; the other powers
//   are plain sensors, so that no energy contract takes them for the power
//   drawn from the grid;
// - the charge of the battery is `battery` / `integer`, in %;
// - the production index carries its `thirty-minutes-production` feature,
//   declared here (the core derives it for a consumption index only): its id
//   and `energy_parent_id` are UUID v5 of the external ids, never published.
// Units are only those the core lists for each category, fixed at creation.
// -----------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import {
  DEVICE_FEATURE_CATEGORIES as C,
  DEVICE_FEATURE_TYPES as TY,
  DEVICE_FEATURE_UNITS as U,
} from '@gladysassistant/integration-sdk';
import { LIMITS } from './constants.js';
import { DEVICE_NAMES, FEATURE_NAMES, word } from './i18n.js';

/** Namespace of the feature ids of this integration (random, fixed forever). */
const ID_NAMESPACE = Buffer.from('3b7e5f0a9c2d4e81a6f04d2c8b1e7a95', 'hex');

/** A deterministic UUID (version 5, RFC 9562) of a name. */
export function uuidOf(name) {
  const hash = createHash('sha1').update(ID_NAMESPACE).update(String(name), 'utf8').digest();
  const bytes = hash.subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const P = LIMITS.powerMax;
const E = LIMITS.energyMax;
const plain = (min, max) => ({ category: C.UNKNOWN, type: TY.SENSOR.DECIMAL, min, max });

/**
 * The features of each kind of device, by role. `counter`: a total built
 * from the buckets (src/energy.js); `index`: one Gladys counts (guarded).
 */
export const KINDS = {
  site: {
    pv_power: {
      category: C.ENERGY_PRODUCTION_SENSOR,
      type: TY.ENERGY_PRODUCTION_SENSOR.POWER,
      unit: U.WATT,
      min: 0,
      max: P,
    },
    production_index: {
      category: C.ENERGY_PRODUCTION_SENSOR,
      type: TY.ENERGY_PRODUCTION_SENSOR.INDEX,
      unit: U.KILOWATT_HOUR,
      min: 0,
      max: E,
      counter: 'production',
      index: true,
    },
    production_30min: {
      category: C.ENERGY_PRODUCTION_SENSOR,
      type: TY.ENERGY_PRODUCTION_SENSOR.THIRTY_MINUTES_PRODUCTION,
      unit: U.KILOWATT_HOUR,
      min: 0,
      max: E,
      derived: true,
      parent: 'production_index',
    },
    consumption_power: plain(0, P),
    consumption_total: { ...plain(0, E), counter: 'consumption' },
  },
  grid: {
    import_index: {
      category: C.ENERGY_SENSOR,
      type: TY.ENERGY_SENSOR.INDEX,
      unit: U.KILOWATT_HOUR,
      min: 0,
      max: E,
      counter: 'import',
      index: true,
    },
    import_power: plain(0, P),
    export_power: plain(0, P),
    export_total: { ...plain(0, E), counter: 'export' },
  },
  battery: {
    battery_level: {
      category: C.BATTERY,
      type: TY.BATTERY.INTEGER,
      unit: U.PERCENT,
      min: 0,
      max: 100,
    },
    charge_power: plain(0, P),
    discharge_power: plain(0, P),
  },
};

/** The kinds of device a gateway shows: the site always, the grid and the battery once seen. */
export function kindsOf(values) {
  const kinds = ['site'];
  if (values?.import_power !== undefined || values?.export_power !== undefined) kinds.push('grid');
  if (values?.battery_level !== undefined) kinds.push('battery');
  return kinds;
}

export const deviceIds = (gladys, kind, smId) => gladys.externalIds(kind, smId);

const PARENTS = new Set(
  Object.values(KINDS)
    .flatMap((features) => Object.values(features))
    .filter((spec) => spec.derived)
    .map((spec) => spec.parent),
);

/** The Gladys device of one kind of a gateway, its names in `language`. */
export function buildDevice(gladys, kind, smId, language) {
  const ids = deviceIds(gladys, kind, smId);
  return {
    name: word(DEVICE_NAMES[kind], language),
    external_id: ids.device,
    should_poll: false,
    params: [{ name: 'sm_id', value: smId }],
    features: Object.entries(KINDS[kind]).map(([role, spec]) => ({
      name: word(FEATURE_NAMES[role], language),
      external_id: ids.feature(role),
      ...(spec.derived || PARENTS.has(role) ? { id: uuidOf(ids.feature(role)) } : {}),
      ...(spec.derived ? { energy_parent_id: uuidOf(ids.feature(spec.parent)) } : {}),
      category: spec.category,
      type: spec.type,
      ...(spec.unit ? { unit: spec.unit } : {}),
      min: spec.min,
      max: spec.max,
      read_only: true,
      has_feedback: false,
      keep_history: true,
    })),
  };
}

/**
 * The live states of one kind of device: `[[featureId, value]]`, only the
 * values known and within the bounds (an unknown value is never 0). The
 * counters are left out (src/energy.js), and so is the 30-minute production.
 */
export function liveStates(gladys, kind, smId, values) {
  const ids = deviceIds(gladys, kind, smId);
  const states = [];
  for (const [role, spec] of Object.entries(KINDS[kind])) {
    if (spec.counter || spec.derived) continue;
    const value = values?.[role];
    if (
      typeof value === 'number' &&
      Number.isFinite(value) &&
      value >= spec.min &&
      value <= spec.max
    ) {
      states.push([ids.feature(role), value]);
    }
  }
  return states;
}

/** The counter features of one kind: `[[featureId, counter, index, role]]`. */
export function counterFeatures(gladys, kind, smId) {
  const ids = deviceIds(gladys, kind, smId);
  return Object.entries(KINDS[kind])
    .filter(([, spec]) => spec.counter)
    .map(([role, spec]) => [ids.feature(role), spec.counter, Boolean(spec.index), role]);
}
