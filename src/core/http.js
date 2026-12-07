'use strict';
// Small JSON-over-HTTP helpers with timeouts and readable errors.

class HttpError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

function errorText(body) {
  if (!body) return '';
  if (typeof body === 'string') return body.slice(0, 300);
  const e = body.error;
  if (typeof e === 'string') return e;
  if (e?.message) return e.message;
  if (body.message) return body.message;
  return JSON.stringify(body).slice(0, 300);
}

async function request(url, { method = 'GET', headers = {}, body, timeoutMs = 20_000 } = {}) {
  const init = { method, headers: { accept: 'application/json', ...headers }, signal: AbortSignal.timeout(timeoutMs) };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(url, init);
  } catch (err) {
    const why = err.cause?.code || err.name || err.message;
    throw new HttpError(`${method} ${url} failed: ${why}`, 0, null);
  }
  const text = await res.text();
  let data = text;
  try { data = text ? JSON.parse(text) : null; } catch { /* keep text */ }
  if (!res.ok) {
    throw new HttpError(`${method} ${new URL(url).pathname} → ${res.status} ${errorText(data)}`.trim(), res.status, data);
  }
  return data;
}

/** True when `url` answers with any 2xx within the timeout. */
async function isUp(url, timeoutMs = 2500) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

/** Poll until `check()` resolves truthy, or throw after `timeoutMs`. */
async function waitFor(check, { timeoutMs = 90_000, intervalMs = 1500, what = 'service' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

module.exports = { request, isUp, waitFor, HttpError };
