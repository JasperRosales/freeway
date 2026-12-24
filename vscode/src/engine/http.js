// @ts-check
'use strict';
// Small JSON-over-HTTP helpers with timeouts and readable errors.

class HttpError extends Error {
  /**
   * @param {string} message
   * @param {number} status 0 when no response came back
   * @param {any} body
   */
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

function errorText(body) {
  const clip = (s) => String(s).slice(0, 300);
  if (body == null) return '';
  if (typeof body === 'string') return clip(body);
  const e = body.error;
  if (typeof e === 'string') return e;
  if (e && typeof e.message === 'string' && e.message) return e.message;
  if (typeof body.message === 'string' && body.message) return body.message;
  return clip(JSON.stringify(body));
}

/** Why a request got no response, in Node's words. */
function why(err) {
  if (err && err.name === 'TimeoutError') return 'TimeoutError';
  if (err && err.name === 'AbortError') return 'stopped';
  const cause = err && err.cause;
  if (cause && cause.code) return cause.code;
  return err && err.message ? err.message : String(err);
}

/**
 * @param {string} url
 * @param {{ method?: string, body?: any, headers?: Record<string, string>, bearer?: string, timeout?: number, signal?: AbortSignal }} [opts]
 * @returns {Promise<any>}
 */
async function request(url, opts = {}) {
  const method = opts.method || 'GET';
  /** @type {Record<string, string>} */
  const headers = { accept: 'application/json', ...(opts.headers || {}) };
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  let body;
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  let res;
  try {
    const timeout = AbortSignal.timeout((opts.timeout || 20) * 1000);
    const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
    res = await fetch(url, { method, headers, body, signal });
  } catch (err) {
    throw new HttpError(`${method} ${url} failed: ${why(err)}`, 0, null);
  }
  const text = await res.text().catch(() => '');
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    const where = new URL(url).pathname;
    throw new HttpError(`${method} ${where} → ${res.status} ${errorText(data)}`.trim(), res.status, data);
  }
  return data;
}

/** True when `url` answers with any 2xx within 2.5 seconds. */
async function isUp(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
    await res.arrayBuffer().catch(() => null);
    return res.ok;
  } catch {
    return false;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Poll until `check()` is true, or fail after `seconds`.
 * @param {() => Promise<boolean>} check
 * @param {number} seconds
 * @param {string} what
 * @param {() => boolean} [gaveUp] stop early, e.g. when the process died
 */
async function waitFor(check, seconds, what, gaveUp) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (await check()) return;
    if (gaveUp && gaveUp()) break;
    await sleep(1500);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** The HTTP status of an error from `request`, if it got a response. */
function statusOf(err) {
  return err instanceof HttpError && err.status ? err.status : null;
}

module.exports = { HttpError, request, isUp, waitFor, statusOf, errorText, sleep };
