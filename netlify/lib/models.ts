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
