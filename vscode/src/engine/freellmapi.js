// @ts-check
'use strict';
// FreeLLMAPI's admin API: the free-tier pool keeps provider keys encrypted,
// tracks every free quota and syncs a signed catalog of free models twice a
// day. Freeway provisions its admin account through FreeLLMAPI's declarative
// startup config (see native.js), then drives it over this API.

const { request, isUp, statusOf } = require('./http');
const { P } = require('./paths');

const api = (p) => `${P.flaUrl()}${p}`;
const asList = (v) => (Array.isArray(v) ? v : []);

async function isServing() {
  return isUp(api('/api/ping'));
}

/** @returns {Promise<string>} */
async function login(state) {
  const fla = state.freellmapi;
  try {
    const r = await request(api('/api/auth/login'), {
      method: 'POST',
      body: { email: fla.adminEmail, password: fla.adminPassword },
    });
    return String(r.token || '');
  } catch (err) {
    if (statusOf(err) === 401) {
      throw new Error(
        `FreeLLMAPI on port ${P.flaPort} rejected Freeway's admin login: it already has a different account. ` +
          `If another FreeLLMAPI runs there, stop it and press Set up again. To start Freeway's own copy fresh, ` +
          `stop it and delete ${P.flaDataDir}.`,
      );
    }
    throw err;
  }
}

async function unifiedKey(token) {
  const r = await request(api('/api/settings/api-key'), { bearer: token });
  return String(r.apiKey || '');
}

/** Turn on every no-signup provider the catalog offers. Returns their names. */
async function enableKeyless(token) {
  const r = await request(api('/api/keys/keyless-available/enable'), { method: 'POST', body: {}, bearer: token });
  return asList(r && r.enabled)
    .map((e) => (typeof e === 'string' ? e : e && (e.platform || e.name)))
    .filter((s) => typeof s === 'string' && s);
}

async function providers(token) {
  return asList((await request(api('/api/keys/providers'), { bearer: token })).providers);
}

async function addKey(token, platform, key) {
  return request(api('/api/keys'), {
    method: 'POST',
    body: { platform, key, label: 'freeway' },
    bearer: token,
    timeout: 60,
  });
}

async function listKeys(token) {
  const r = await request(api('/api/keys'), { bearer: token });
  return Array.isArray(r) ? r : asList(r && r.keys);
}

/** Ask FreeLLMAPI to call the provider with this key now. `{status, error}`. */
async function checkKey(token, id) {
  const r = await request(api(`/api/health/check/${id}`), { method: 'POST', body: {}, bearer: token, timeout: 60 });
  const row = (await listKeys(token)).find((k) => k.id === id) || {};
  const status = r.status === 'healthy' ? row.status ?? r.status : r.status;
  return { status, error: row.lastHealthError };
}

async function removeKey(token, id) {
  return request(api(`/api/keys/${id}`), { method: 'DELETE', bearer: token });
}

/** The OpenAI-style roster, with context windows and availability. */
async function models(apiKey) {
  return asList((await request(api('/v1/models'), { bearer: apiKey, timeout: 30 })).data);
}

module.exports = {
  isServing,
  login,
  unifiedKey,
  enableKeyless,
  providers,
  addKey,
  listKeys,
  checkKey,
  removeKey,
  models,
};
