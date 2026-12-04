// -----------------------------------------------------------------------------
// The configuration of the manifest `config_schema`, normalized. The API key
// is only kept in memory (Gladys keeps it in its database): never in /data,
// a log, a status or an error.
// -----------------------------------------------------------------------------

import { LIMITS, MAX_POWER_KW, POLL_SECONDS } from './constants.js';

/** Defaults, mirrored by the manifest (checked by test/manifest.test.js). */
export const DEFAULTS = {
  poll_seconds: POLL_SECONDS.default,
  max_power_kw: MAX_POWER_KW.default,
  language: 'fr',
};

export const LANGUAGES = ['fr', 'en'];

const bounded = (raw, { min, max, default: fallback }) => {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') {
    return fallback;
  }
  const value = Number(raw);
  return Number.isFinite(value) ? Math.round(Math.max(min, Math.min(max, value))) : fallback;
};

/**
 * The API key: printable ASCII without spaces, 8 to 512 characters (it goes
 * into an HTTP header: no CR, LF nor control character), or ''.
 */
export function apiKeyOf(raw) {
  if (typeof raw !== 'string') return '';
  const text = raw.trim();
  return text.length >= 8 && text.length <= LIMITS.apiKeyLength && /^[\x21-\x7e]+$/.test(text)
    ? text
    : '';
}

/**
 * The Solar Manager ID of the gateway (smId, 3 to 24 characters in the
 * spec): letters, digits, `-` and `_` only (never `.`, `..`, `:`, `/`), or ''.
 */
export function smIdOf(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  const text = String(raw).trim();
  return /^[A-Za-z0-9_-]{3,24}$/.test(text) ? text : '';
}

export function normalizeConfig(raw = {}) {
  const language = String(raw?.language ?? DEFAULTS.language)
    .trim()
    .toLowerCase();
  const apiKey = apiKeyOf(raw?.api_key);
  const smId = smIdOf(raw?.sm_id);
  return {
    apiKey,
    smId,
    /** Why the configuration cannot be used: 'missing_key', 'bad_key', 'missing_id', 'bad_id'. */
    problem: !String(raw?.api_key ?? '').trim()
      ? 'missing_key'
      : !apiKey
        ? 'bad_key'
        : !String(raw?.sm_id ?? '').trim()
          ? 'missing_id'
          : !smId
            ? 'bad_id'
            : undefined,
    pollMs: bounded(raw?.poll_seconds, POLL_SECONDS) * 1000,
    maxKw: bounded(raw?.max_power_kw, MAX_POWER_KW),
    language: LANGUAGES.includes(language) ? language : DEFAULTS.language,
  };
}
