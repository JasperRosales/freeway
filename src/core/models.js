'use strict';
// Turning FreeLLMAPI's roster into what OpenCode should see: a few combos plus
// the strongest tool-capable models, each sized to its real context window so
// OpenCode compacts before a provider rejects the prompt.

const P = require('./paths');

const MIN_CODING_CONTEXT = 32_768;
const LONG_CONTEXT = 400_000;
const MAX_LISTED = 12;
// Role-play, safety-classifier and OCR fine-tunes are useless for coding.
const NOT_FOR_CODING = /guard|uncensored|heretic|abliterat|(^|[-_.])rp([-_.]|$)|roleplay|stheno|nymph|ocr|embed/i;

const hasTools = (m) => (m.supported_parameters || []).includes('tools');
const ctxOf = (m) => m.context_window ?? m.context_length ?? null;

/** Parameter count in billions parsed from an id like `qwen3.5-9b`, or null. */
function sizeB(id) {
  const m = /(?:^|[-_.])(\d+(?:\.\d+)?)b(?:$|[-_.])/i.exec(id);
  return m ? Number(m[1]) : null;
}

function isVirtual(id) {
  return id === 'auto' || id === 'fusion' || id.startsWith('auto:') || id.startsWith('claude-');
}

/** Reserve room for the reply: a quarter of the window, capped at 32k. */
function outputLimit(context) {
  return Math.max(4096, Math.min(32_768, Math.floor(context / 4)));
}

/**
 * Pick the models worth listing in OpenCode, best first. FreeLLMAPI already
 * orders /v1/models by its own quality ranking, so order is preserved.
 */
function codingModels(roster) {
  return roster.filter((m) => {
    if (isVirtual(m.id) || m.available === false || !hasTools(m)) return false;
    const ctx = ctxOf(m);
    if (!ctx || ctx < MIN_CODING_CONTEXT) return false;
    const size = sizeB(m.id);
    if (size != null && size < 7) return false;
    return !NOT_FOR_CODING.test(m.id);
  });
}

/** Everything the pipeline needs to write combos and the OpenCode config. */
function plan(roster, { pinned = [] } = {}) {
  const auto = roster.find((m) => m.id === 'auto');
  const autoCtx = ctxOf(auto) || 65_536;
  const coding = codingModels(roster);
  const pinnedSet = new Set(pinned);
  const listed = [
    ...coding.filter((m) => pinnedSet.has(m.id)),
    ...coding.filter((m) => !pinnedSet.has(m.id)),
  ].slice(0, Math.max(MAX_LISTED, pinned.length));
  const long = coding.filter((m) => ctxOf(m) >= LONG_CONTEXT).slice(0, 6);
  const fla = (id) => `${P.OMNI_NODE_PREFIX}/${id}`;

  const combos = [
    {
      name: P.COMBO_NAME,
      displayName: 'Free auto (smartest available)',
      description: 'Freeway: FreeLLMAPI smart routing, then any available free model.',
      strategy: 'priority',
      models: [fla('auto:smart'), fla('auto')],
      context_length: autoCtx,
    },
    {
      name: P.COMBO_FAST_NAME,
      displayName: 'Free fast',
      description: 'Freeway: fastest available free model (titles, summaries).',
      strategy: 'priority',
      models: [fla('auto:fast'), fla('auto')],
      context_length: autoCtx,
    },
  ];
  if (long.length) {
    combos.push({
      name: 'free-long',
      displayName: 'Free long context',
      description: 'Freeway: free models with very large context windows.',
      strategy: 'context-optimized',
      models: long.map((m) => fla(m.id)),
      context_length: Math.min(...long.map(ctxOf)),
    });
  }

  const opencodeModels = {};
  for (const c of combos) {
    opencodeModels[c.name] = {
      name: c.displayName,
      tool_call: true,
      limit: { context: c.context_length, output: outputLimit(c.context_length) },
    };
  }
  for (const m of listed) {
    const ctx = ctxOf(m);
    opencodeModels[fla(m.id)] = {
      name: `${m.name || m.id} (free)`,
      tool_call: true,
      limit: { context: ctx, output: outputLimit(ctx) },
    };
  }

  return {
    autoCtx,
    combos,
    listed: listed.map((m) => ({ id: m.id, name: m.name || m.id, context: ctxOf(m) })),
    available: roster.filter((m) => m.available !== false && !isVirtual(m.id)).length,
    total: roster.filter((m) => !isVirtual(m.id)).length,
    opencodeModels,
    defaultModel: P.COMBO_NAME,
    smallModel: P.COMBO_FAST_NAME,
  };
}

module.exports = { plan, codingModels, outputLimit };
