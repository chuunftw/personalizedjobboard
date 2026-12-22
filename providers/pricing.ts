export type ProviderName = 'mock' | 'openai' | 'gemini'
export type TaskName = 'search' | 'rank' | 'draft' | 'classify'

export type ProviderPrice = {
  inputPerMTok: number
  outputPerMTok: number
  source: 'default' | 'table' | 'env' | 'fallback'
}

export const MICROS_PER_USD = 1_000_000

export const DEFAULT_MODELS: Record<ProviderName, string> = {
  mock: 'mock-v1',
  openai: 'gpt-4o-mini',
  gemini: 'gemini-2.5-flash',
}

export const TASK_MAX_OUTPUT_TOKENS: Record<TaskName, number> = {
  search: 512,
  rank: 1024,
  draft: 512,
  classify: 128,
}

// Conservative upper-bound fallback used for unrecognized models or invalid price overrides.
export const CONSERVATIVE_FALLBACK_PRICE: Readonly<{ inputPerMTok: number; outputPerMTok: number }> = {
  inputPerMTok: 15.0,
  outputPerMTok: 60.0,
}

// Standard published USD per 1M tokens (checked 2026-12-22; see providers/README.md).
// Cached input discounts are intentionally ignored for conservative budgeting.
export const PRICE_TABLE: Record<Exclude<ProviderName, 'mock'>, Record<string, { inputPerMTok: number; outputPerMTok: number }>> = {
  openai: {
    'gpt-4o-mini': { inputPerMTok: 0.15, outputPerMTok: 0.6 },
    'gpt-4.1-mini': { inputPerMTok: 0.4, outputPerMTok: 1.6 },
    'gpt-4.1-nano': { inputPerMTok: 0.1, outputPerMTok: 0.4 },
    'gpt-4.1': { inputPerMTok: 2.0, outputPerMTok: 8.0 },
    'gpt-4o': { inputPerMTok: 2.5, outputPerMTok: 10.0 },
  },
  gemini: {
    'gemini-2.5-flash': { inputPerMTok: 0.3, outputPerMTok: 2.5 },
    'gemini-2.5-flash-lite': { inputPerMTok: 0.1, outputPerMTok: 0.4 },
    'gemini-2.5-pro': { inputPerMTok: 2.5, outputPerMTok: 15.0 },
    'gemini-2.0-flash': { inputPerMTok: 0.1, outputPerMTok: 0.4 },
  },
}

function parseNonNegativeRate(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === '') return null
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) return null
  return value
}

export function resolvePrice(
  provider: ProviderName,
  model: string,
  env: Record<string, string | undefined>,
): ProviderPrice {
  if (provider === 'mock') {
    return { inputPerMTok: 0, outputPerMTok: 0, source: 'default' }
  }
  const prefix = provider.toUpperCase()
  const inputRaw = env[`${prefix}_INPUT_USD_PER_MTOK`]
  const outputRaw = env[`${prefix}_OUTPUT_USD_PER_MTOK`]
  const hasInputOverride = inputRaw !== undefined && inputRaw.trim() !== ''
  const hasOutputOverride = outputRaw !== undefined && outputRaw.trim() !== ''

  const known = PRICE_TABLE[provider][model]
  const base = known ?? CONSERVATIVE_FALLBACK_PRICE

  if (!hasInputOverride && !hasOutputOverride) {
    return { ...base, source: known ? 'table' : 'fallback' }
  }

  const parsedIn = hasInputOverride ? parseNonNegativeRate(inputRaw) : null
  const parsedOut = hasOutputOverride ? parseNonNegativeRate(outputRaw) : null

  return {
    inputPerMTok: hasInputOverride ? (parsedIn ?? CONSERVATIVE_FALLBACK_PRICE.inputPerMTok) : base.inputPerMTok,
    outputPerMTok: hasOutputOverride ? (parsedOut ?? CONSERVATIVE_FALLBACK_PRICE.outputPerMTok) : base.outputPerMTok,
    source: (hasInputOverride && parsedIn === null) || (hasOutputOverride && parsedOut === null) ? 'fallback' : 'env',
  }
}

export function usdToLimitMicros(usd: number): number {
  if (!Number.isFinite(usd) || usd <= 0) return 0
  return Math.floor(usd * MICROS_PER_USD)
}

// Because price is USD per 1M tokens and 1 USD = 1M microdollars,
// tokens * usdPerMTok equals microdollars directly.
export function computeCostMicros(
  price: { inputPerMTok: number; outputPerMTok: number },
  inputTokens: number,
  outputTokens: number,
): number {
  const safeIn = Number.isFinite(inputTokens) && inputTokens > 0 ? inputTokens : 0
  const safeOut = Number.isFinite(outputTokens) && outputTokens > 0 ? outputTokens : 0
  return Math.ceil(safeIn * price.inputPerMTok + safeOut * price.outputPerMTok)
}

// Conservative upper bound before calling a provider:
// 1 token per 2 UTF-8 bytes + 256 overhead tokens + full maxOutputTokens + 15% safety margin.
export function estimateReservationMicros(
  price: { inputPerMTok: number; outputPerMTok: number },
  payloadBytes: number,
  maxOutputTokens: number,
): number {
  const safeBytes = Number.isFinite(payloadBytes) && payloadBytes > 0 ? payloadBytes : 0
  const safeOut = Number.isFinite(maxOutputTokens) && maxOutputTokens > 0 ? maxOutputTokens : 0
  const estimatedInputTokens = Math.ceil(safeBytes / 2) + 256
  const base = computeCostMicros(price, estimatedInputTokens, safeOut)
  return Math.ceil(base * 1.15)
}
