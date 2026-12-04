// Single source of truth for SOL model selection by member tier.
// Free/Watchman callers get the cheaper Haiku; paying tiers get Sonnet.
import { MODEL_CHEAP, MODEL_STANDARD } from './models'

export const SOL_SONNET = MODEL_STANDARD
export const SOL_HAIKU = MODEL_CHEAP

const FREE_TIERS = new Set(['', 'free', 'watchman'])

export function pickSolModel(tier: string | undefined | null): string {
  return FREE_TIERS.has((tier || '').toLowerCase()) ? SOL_HAIKU : SOL_SONNET
}
