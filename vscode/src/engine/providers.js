// @ts-check
'use strict';
// Free-tier providers worth a one-time signup, with where to get the key.
// FreeLLMAPI decides which models each key unlocks; this list only supplies
// the human bits (signup page, what the key looks like, why bother).

const s = (platform, url, hint, example) => ({ platform, url, hint, example });

const SIGNUP = [
  s('google', 'https://aistudio.google.com/apikey', 'Gemini Flash models with 1M context', 'AIza…'),
  s('nvidia', 'https://build.nvidia.com/settings/api-keys', 'NIM: GLM, Kimi, DeepSeek, Qwen, Nemotron', 'nvapi-…'),
  s('groq', 'https://console.groq.com/keys', 'Very fast Llama, Qwen and GPT-OSS', 'gsk_…'),
  s('cerebras', 'https://cloud.cerebras.ai', 'Fast inference, generous daily tokens', 'csk-…'),
  s('openrouter', 'https://openrouter.ai/keys', 'The :free model family', 'sk-or-…'),
  s('mistral', 'https://console.mistral.ai/api-keys/', 'Mistral and Codestral free tier', ''),
  s(
    'cloudflare',
    'https://dash.cloudflare.com/profile/api-tokens',
    'Workers AI daily allowance. Paste as accountId:apiToken',
    'accountId:token',
  ),
  s('cohere', 'https://dashboard.cohere.com/api-keys', 'Command models (trial key)', ''),
  s('zhipu', 'https://z.ai/manage-apikey/apikey-list', 'GLM Flash models', ''),
  s('huggingface', 'https://huggingface.co/settings/tokens', 'HF inference router monthly credits', 'hf_…'),
  s('llm7', 'https://llm7.io', 'Higher limits than anonymous use', ''),
];

const signupIndex = (platform) => SIGNUP.findIndex((x) => x.platform === platform);

/** Merge FreeLLMAPI's provider list with the signup info. Keyed chat
 * providers that unlock at least one model, the recommended ones first. */
function decorate(flaProviders) {
  const count = (p) => (typeof p.modelCount === 'number' ? p.modelCount : 0);
  const isChat = (p) => p.kind === 'chat';
  const keyed = flaProviders.filter(
    (p) => isChat(p) && !p.keyless && (count(p) > 0 || signupIndex(p.platform) >= 0),
  );
  const recommended = keyed
    .filter((p) => signupIndex(p.platform) >= 0)
    .sort((a, b) => signupIndex(a.platform) - signupIndex(b.platform))
    .map((p) => {
      const x = SIGNUP[signupIndex(p.platform)];
      return { ...p, url: x.url, hint: x.hint, example: x.example, recommended: true };
    });
  const others = keyed
    .filter((p) => signupIndex(p.platform) < 0 && count(p) > 0)
    .sort((a, b) => count(b) - count(a))
    .map((p) => ({ ...p, url: null, hint: `${p.modelCount} free models`, recommended: false }));
  const keyless = flaProviders
    .filter((p) => p.keyless && isChat(p) && count(p) > 0)
    .map((p) => ({ platform: p.platform, name: p.name, configured: p.configured, modelCount: p.modelCount }));
  return { recommended, others, keyless, known: new Set(flaProviders.map((p) => p.platform)).size };
}

module.exports = { SIGNUP, decorate };
