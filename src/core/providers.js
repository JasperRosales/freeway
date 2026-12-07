'use strict';
// Free-tier providers worth a one-time signup, with where to get the key.
// FreeLLMAPI decides which models each key unlocks; this list only supplies
// the human bits (signup page, what the key looks like, why bother).

const SIGNUP = {
  google: { url: 'https://aistudio.google.com/apikey', hint: 'Gemini Flash models with 1M context', example: 'AIza…' },
  nvidia: { url: 'https://build.nvidia.com/settings/api-keys', hint: 'NIM: GLM, Kimi, DeepSeek, Qwen, Nemotron', example: 'nvapi-…' },
  groq: { url: 'https://console.groq.com/keys', hint: 'Very fast Llama, Qwen and GPT-OSS', example: 'gsk_…' },
  cerebras: { url: 'https://cloud.cerebras.ai', hint: 'Fast inference, generous daily tokens', example: 'csk-…' },
  openrouter: { url: 'https://openrouter.ai/keys', hint: 'The :free model family', example: 'sk-or-…' },
  mistral: { url: 'https://console.mistral.ai/api-keys/', hint: 'Mistral and Codestral free tier', example: '' },
  cloudflare: { url: 'https://dash.cloudflare.com/profile/api-tokens', hint: 'Workers AI daily allowance. Paste as accountId:apiToken', example: 'accountId:token' },
  cohere: { url: 'https://dashboard.cohere.com/api-keys', hint: 'Command models (trial key)', example: '' },
  zhipu: { url: 'https://z.ai/manage-apikey/apikey-list', hint: 'GLM Flash models', example: '' },
  huggingface: { url: 'https://huggingface.co/settings/tokens', hint: 'HF inference router monthly credits', example: 'hf_…' },
  llm7: { url: 'https://llm7.io', hint: 'Higher limits than anonymous use', example: '' },
};

const ORDER = Object.keys(SIGNUP);

/**
 * Merge FreeLLMAPI's provider list with the signup info. Keyed chat providers
 * that unlock at least one model, the recommended ones first.
 */
function decorate(flaProviders) {
  const byId = new Map(flaProviders.map((p) => [p.platform, p]));
  const keyed = flaProviders.filter((p) => p.kind === 'chat' && !p.keyless && (p.modelCount > 0 || SIGNUP[p.platform]));
  const rank = (p) => {
    const i = ORDER.indexOf(p.platform);
    return i === -1 ? 1000 - Math.min(p.modelCount, 999) : i;
  };
  const recommended = keyed
    .filter((p) => SIGNUP[p.platform])
    .sort((a, b) => rank(a) - rank(b))
    .map((p) => ({ ...p, ...SIGNUP[p.platform], recommended: true }));
  const others = keyed
    .filter((p) => !SIGNUP[p.platform] && p.modelCount > 0)
    .sort((a, b) => b.modelCount - a.modelCount)
    .map((p) => ({ ...p, url: null, hint: `${p.modelCount} free models`, recommended: false }));
  const keyless = flaProviders
    .filter((p) => p.keyless && p.kind === 'chat' && p.modelCount > 0)
    .map((p) => ({ platform: p.platform, name: p.name, configured: p.configured, modelCount: p.modelCount }));
  return { recommended, others, keyless, known: byId.size };
}

module.exports = { decorate, SIGNUP };
