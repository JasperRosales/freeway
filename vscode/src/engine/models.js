// @ts-check
'use strict';
// Turning FreeLLMAPI's roster into what OpenCode should see: a few combos plus
// the strongest tool-capable models, each sized to its real context window so
// OpenCode compacts before a provider rejects the prompt. Same rules as the
// Freeway app (crates/freeway-core/src/models.rs).

const { OMNI_NODE_PREFIX, COMBO_NAME, COMBO_FAST_NAME } = require('./paths');

const MIN_CODING_CONTEXT = 32768;
const LONG_CONTEXT = 400000;
const MAX_LISTED = 12;

// Role-play, safety-classifier and OCR fine-tunes are useless for coding.
const NOT_FOR_CODING = /guard|uncensored|heretic|abliterat|(^|[-_.])rp([-_.]|$)|roleplay|stheno|nymph|ocr|embed/i;
const SIZE = /(?:^|[-_.])(\d+(?:\.\d+)?)b(?:$|[-_.])/i;

const id = (m) => (typeof m.id === 'string' ? m.id : '');
const hasTools = (m) => Array.isArray(m.supported_parameters) && m.supported_parameters.includes('tools');
const ctxValue = (m) => m.context_window ?? m.context_length ?? null;
const ctxOf = (m) => (typeof ctxValue(m) === 'number' ? ctxValue(m) : null);
const isVirtual = (i) => i === 'auto' || i === 'fusion' || i.startsWith('auto:') || i.startsWith('claude-');

/** Parameter count in billions parsed from an id like `qwen3.5-9b`. */
function sizeB(i) {
  const m = SIZE.exec(i);
  return m ? Number(m[1]) : null;
}

/** Reserve room for the reply: a quarter of the window, between 4k and 32k. */
function outputLimit(context) {
  return Math.min(32768, Math.max(4096, Math.floor((context || 0) / 4)));
}

/** The models worth listing in OpenCode, best first. FreeLLMAPI already
 * orders /v1/models by its own quality ranking, so order is preserved. */
function codingModels(roster) {
  return roster.filter((m) => {
    if (isVirtual(id(m)) || m.available === false || !hasTools(m)) return false;
    const c = ctxOf(m);
    if (!c || c < MIN_CODING_CONTEXT) return false;
    const s = sizeB(id(m));
    if (s != null && s < 7) return false;
    return !NOT_FOR_CODING.test(id(m));
  });
}

/** Everything the pipeline needs to write combos and the OpenCode config. */
function plan(roster, pinned = []) {
  const auto = roster.find((m) => id(m) === 'auto');
  const autoCtx = (auto && ctxValue(auto)) || 65536;
  const coding = codingModels(roster);
  const pinnedSet = new Set(pinned);
  const listed = [...coding.filter((m) => pinnedSet.has(id(m))), ...coding.filter((m) => !pinnedSet.has(id(m)))].slice(
    0,
    Math.max(MAX_LISTED, pinned.length),
  );
  const long = coding.filter((m) => (ctxOf(m) || 0) >= LONG_CONTEXT).slice(0, 6);
  const fla = (i) => `${OMNI_NODE_PREFIX}/${i}`;

  const combos = [
    {
      name: COMBO_NAME,
      displayName: 'Free auto (smartest available)',
      description: 'Freeway: FreeLLMAPI smart routing, then any available free model.',
      strategy: 'priority',
      models: [fla('auto:smart'), fla('auto')],
      context_length: autoCtx,
    },
    {
      name: COMBO_FAST_NAME,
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
      models: long.map((m) => fla(id(m))),
      context_length: Math.min(...long.map((m) => ctxOf(m) || Infinity)),
    });
  }

  /** @type {Record<string, any>} */
  const opencodeModels = {};
  for (const c of combos) {
    const ctx = typeof c.context_length === 'number' ? c.context_length : 65536;
    opencodeModels[c.name] = {
      name: c.displayName,
      tool_call: true,
      limit: { context: c.context_length, output: outputLimit(ctx) },
    };
  }
  const nameOf = (m) => m.name || m.id;
  for (const m of listed) {
    opencodeModels[fla(id(m))] = {
      name: `${nameOf(m)} (free)`,
      tool_call: true,
      limit: { context: ctxValue(m), output: outputLimit(ctxOf(m) || 0) },
    };
  }

  return {
    listed: listed.map((m) => ({ id: m.id, name: nameOf(m), context: ctxValue(m) })),
    available: roster.filter((m) => m.available !== false && !isVirtual(id(m))).length,
    total: roster.filter((m) => !isVirtual(id(m))).length,
    autoCtx,
    combos,
    opencodeModels,
    defaultModel: COMBO_NAME,
    smallModel: COMBO_FAST_NAME,
  };
}

module.exports = { plan, codingModels, outputLimit };
