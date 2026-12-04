// -----------------------------------------------------------------------------
// The only network access: HTTPS GET requests to the Solar Manager cloud, and
// the errors they end with. The body read is bounded in size and time, the
// promise settles once, a request can be aborted (stop), and nothing secret
// ever goes into an error message: a text of the API is never shown nor
// logged.
// -----------------------------------------------------------------------------

import https from 'node:https';
import { LIMITS, TIMINGS } from './constants.js';

/**
 * A failed call. `kind`:
 * - `refused`: 401 on the live read (the API key);
 * - `denied`: 401/403 elsewhere, or 403 on the live read: never a refused key;
 * - `rate_limited`: 429, `retryAfter` in ms when given;
 * - `unavailable`: 5xx;
 * - `budget`: the daily number of requests of this integration is reached;
 * - `network`, `timeout`, `aborted`: no answer;
 * - `bad_response`, `size`: not the expected answer; `http`: any other status.
 */
export class SolarError extends Error {
  constructor(kind, message, { status, retryAfter } = {}) {
    super(message);
    this.name = 'SolarError';
    this.kind = kind;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

const NETWORK_REASONS = {
  ECONNREFUSED: 'connection refused',
  ECONNRESET: 'connection reset',
  EHOSTUNREACH: 'host unreachable',
  ENETUNREACH: 'network unreachable',
  ENOTFOUND: 'unknown host name',
  EAI_AGAIN: 'host name not resolved',
  ETIMEDOUT: 'connection timed out',
  EPIPE: 'connection closed',
};

/** A socket error -> SolarError (never the request itself: it carries the key). */
export function networkError(err) {
  if (err instanceof SolarError) return err;
  return new SolarError('network', NETWORK_REASONS[err?.code] ?? 'network error');
}

/** A short, secret-free reason for a log. */
export function errorReason(err) {
  if (err instanceof SolarError) {
    return err.status ? `${err.message} (HTTP ${err.status})` : err.message;
  }
  return 'unexpected error';
}

/**
 * One GET; resolves `{ status, headers, body }` whatever the status. `lib`
 * and `protocol` are replaced by the tests only (a local http server).
 */
export function createTransport({ lib = https, protocol = 'https:' } = {}) {
  return function transport(
    url,
    {
      headers = {},
      timeout = TIMINGS.requestTimeout,
      maxBytes = LIMITS.responseBytes,
      signal,
    } = {},
  ) {
    return new Promise((resolve, reject) => {
      const target = new URL(url);
      if (target.protocol !== protocol) {
        reject(new SolarError('network', 'only HTTPS is used'));
        return;
      }
      if (signal?.aborted) {
        reject(new SolarError('aborted', 'request aborted'));
        return;
      }
      let timer;
      let settled = false;
      let req;
      const onAbort = () => {
        settle(reject, new SolarError('aborted', 'request aborted'));
        req?.destroy();
      };
      const settle = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        fn(value);
      };
      req = lib.request(target, { method: 'GET', headers }, (res) => {
        const declared = Number(res.headers['content-length']);
        if (Number.isFinite(declared) && declared > maxBytes) {
          settle(reject, new SolarError('size', 'answer too large'));
          req.destroy();
          return;
        }
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > maxBytes) {
            settle(reject, new SolarError('size', 'answer too large'));
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () =>
          settle(resolve, {
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
        res.on('error', (err) => settle(reject, networkError(err)));
        res.on('aborted', () => settle(reject, new SolarError('network', 'answer cut')));
      });
      // The whole exchange, body included, within `timeout`.
      timer = setTimeout(
        () => {
          settle(
            reject,
            new SolarError('timeout', `no answer within ${Math.round(timeout / 1000)} s`),
          );
          req.destroy();
        },
        Math.max(1, timeout),
      );
      signal?.addEventListener('abort', onAbort, { once: true });
      req.on('error', (err) => settle(reject, networkError(err)));
      req.end();
    });
  };
}

export const httpsTransport = createTransport();

/** Retry-After (seconds or an HTTP date) -> milliseconds, undefined when absent or unreadable. */
export function parseRetryAfter(value, now) {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  // An HTTP date has letters (day and month names); anything else is unreadable.
  if (!/[A-Za-z]/.test(text)) return undefined;
  const date = Date.parse(text);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/**
 * The JSON of a body; `bad_response` when it is empty or not JSON. Keys that
 * could reach a prototype are dropped.
 */
export function parseJson(body) {
  if (typeof body !== 'string' || body.trim() === '') {
    throw new SolarError('bad_response', 'empty answer');
  }
  try {
    return JSON.parse(body, (key, value) =>
      key === '__proto__' || key === 'constructor' || key === 'prototype' ? undefined : value,
    );
  } catch {
    throw new SolarError('bad_response', 'answer is not JSON');
  }
}

/**
 * The error of an answer, or undefined for a 200. `primary`: the live read,
 * the only one whose 401 says the key is refused (a 401/403 of the
 * statistics, a 403 anywhere, never is).
 */
export function statusError({ status, headers = {} }, { primary, now }) {
  if (status === 200) return undefined;
  if (status === 429) {
    return new SolarError('rate_limited', 'too many requests', {
      status,
      retryAfter: parseRetryAfter(headers['retry-after'], now),
    });
  }
  if (status >= 500 && status <= 599) {
    return new SolarError('unavailable', 'Solar Manager is unavailable', { status });
  }
  if (status === 401 && primary) {
    return new SolarError('refused', 'API key refused', { status });
  }
  if (status === 401 || status === 403) {
    return new SolarError('denied', 'access denied', { status });
  }
  return new SolarError('http', 'unexpected answer', { status });
}
