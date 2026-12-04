// -----------------------------------------------------------------------------
// The v3 read API of Solar Manager (GET, JSON, `x-api-key` header). One
// request at a time (the app runs one cycle at a time).
// -----------------------------------------------------------------------------

import { API_BASE, API_PATHS, USER_AGENT } from './constants.js';
import { SolarError, parseJson, statusError } from './http.js';

/** The headers of a request: the key in `x-api-key` (a scheme of the spec), never logged. */
export const headersOf = (apiKey) => ({
  'x-api-key': apiKey,
  Accept: 'application/json',
  'User-Agent': USER_AGENT,
});

/** Whether an answer carries a readable Date header. */
export const datedOf = (headers) =>
  Number.isFinite(Date.parse(typeof headers?.date === 'string' ? headers.date : ''));

/** The server's time of an answer (its Date header), else the local `now`. */
export function serverTimeOf(headers, now) {
  const at = Date.parse(typeof headers?.date === 'string' ? headers.date : '');
  return Number.isFinite(at) ? at : now;
}

/**
 * GET one path -> `{ json, serverNow, dated }` (`dated`: `serverNow` is the
 * server's Date header, not the local clock); a SolarError otherwise. `primary`:
 * the live read (its 401 is a refused key).
 */
export async function apiGet(transport, path, { apiKey, primary, now, signal, timeout, query }) {
  const url = new URL(path, API_BASE);
  for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
  const res = await transport(url.toString(), { headers: headersOf(apiKey), signal, timeout });
  if (!res || !Number.isInteger(res.status)) {
    throw new SolarError('bad_response', 'no answer');
  }
  const error = statusError(res, { primary, now });
  if (error) throw error;
  return {
    json: parseJson(res.body),
    serverNow: serverTimeOf(res.headers, now),
    dated: datedOf(res.headers),
  };
}

export const readStream = (transport, smId, options) =>
  apiGet(transport, API_PATHS.stream(smId), { ...options, primary: true });

export const readRange = (transport, smId, { from, to, interval, ...options }) =>
  apiGet(transport, API_PATHS.range(smId), {
    ...options,
    primary: false,
    query: { from: new Date(from).toISOString(), to: new Date(to).toISOString(), interval },
  });
