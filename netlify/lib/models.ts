// ─────────────────────────────────────────────────────────────────────────────
// Single source of truth for every Anthropic model ID used by WRI.
//
// Anthropic retires models on a schedule (see
// https://platform.claude.com/docs/en/about-claude/model-deprecations).
// When one is retired, change the default here — or set the matching Netlify
// environment variable and redeploy — and every function picks it up.
//
// Do NOT type a model ID anywhere else in the codebase. Import from here.
// ─────────────────────────────────────────────────────────────────────────────

const env = (key: string): string | undefined => {
  const v = typeof process !== 'undefined' ? process.env?.[key] : undefined
  return v && v.trim() ? v.trim() : undefined
}

/** Main workhorse: SOL, Dream Interpreter, enrichment, dossiers, reports. */
export const MODEL_STANDARD = env('WRI_MODEL_STANDARD') ?? 'claude-sonnet-5-5'

/** Cost-sensitive paths: free-tier SOL, autofill, tagging, short summaries. */
export const MODEL_CHEAP = env('WRI_MODEL_CHEAP') ?? 'claude-haiku-4-5'

/** Reserved for heavy multi-stage jobs. Swap to a larger model when ready. */
export const MODEL_HEAVY = env('WRI_MODEL_HEAVY') ?? 'claude-sonnet-5-5'

/** Source-discovery agent was deliberately pinned to Sonnet 4.6 (active until at least Feb 2027). */
export const MODEL_RESEARCH = env('WRI_MODEL_RESEARCH') ?? 'claude-sonnet-4-6'

// ─────────────────────────────────────────────────────────────────────────────
// Request/response helpers for model generations that differ from Sonnet 4.5.
// See https://platform.claude.com/docs/en/models/sonnet-5-5/migration-guide
// ─────────────────────────────────────────────────────────────────────────────

/** True for model families that run adaptive thinking by default (Sonnet/Opus/Haiku 5+, Fable). */
export function thinksByDefault(model: string | null | undefined): boolean {
  return !!model && (/^claude-(sonnet|opus|haiku)-([5-9]|\d{2})/.test(model) || /^claude-fable/.test(model))
}

/**
 * Extra request-body fields for `model`. On models that think by default this
 * sets thinking to its lowest level, which keeps Sonnet 4.5's behaviour:
 * no extra latency (Netlify timeouts), no thinking eating into max_tokens,
 * and predictable cost. Spread into the request body: `{ model, ...thinkingParams(model), ... }`.
 * Raise per feature later with `{ thinking: { type: 'adaptive' } }` and more max_tokens.
 */
// Typed as `object` so it spreads into both raw fetch bodies and the older
// @anthropic-ai/sdk param types (which predate 'between_tools').
export function thinkingParams(model: string | null | undefined): object {
  return thinksByDefault(model) ? { thinking: { type: 'between_tools' } } : {}
}

/**
 * Text of an Anthropic Messages API reply. Newer models can return thinking
 * blocks before the text, so never read `content[0].text` — join every text block.
 */
export function replyText(data: any): string {
  const blocks: any[] = Array.isArray(data?.content) ? data.content : []
  return blocks
    .filter(b => b && b.type === 'text' && typeof b.text === 'string')
    .map(b => b.text as string)
    .join('')
}
