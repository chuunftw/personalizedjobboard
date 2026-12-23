export type ProviderName = 'mock' | 'openai' | 'gemini'
export type TaskName = 'search' | 'rank' | 'draft' | 'classify'

export type ProviderPrice = {
  inputPerMTok: number
  outputPerMTok: number
  source: 'default' | 'table' | 'env'
}

export const MICROS_PER_USD = 1_000_000

export const DEFAULT_MODELS: Record<ProviderName, string> = {
  mock: 'mock-v1',
  openai: 'gpt-4o-mini',
  gemini: 'gemini-3.5-flash-lite',
}

export const TASK_MAX_OUTPUT_TOKENS: Record<TaskName, number> = {
  search: 512,
  rank: 1024,
  draft: 512,
  classify: 128,
}

// Standard published USD per 1M tokens (checked 2026-12-22; see providers/README.md).
// Cached input discounts are intentionally ignored for conservative budgeting.
// Deprecated/retired Gemini models (e.g. gemini-2.5-flash, gemini-2.5-pro, gemini-2.0-flash)
// are omitted so they fail closed unless explicit env price overrides are provided.
export const PRICE_TABLE: Record<Exclude<ProviderName, 'mock'>, Record<string, { inputPerMTok: number; outputPerMTok: number }>> = {
  openai: {
    'gpt-4o-mini': { inputPerMTok: 0.15, outputPerMTok: 0.6 },
    'gpt-4.1-mini': { inputPerMTok: 0.4, outputPerMTok: 1.6 },
    'gpt-4.1-nano': { inputPerMTok: 0.1, outputPerMTok: 0.4 },
    'gpt-4.1': { inputPerMTok: 2.0, outputPerMTok: 8.0 },
    'gpt-4o': { inputPerMTok: 2.5, outputPerMTok: 10.0 },
  },
  gemini: {
    'gemini-3.5-flash-lite': { inputPerMTok: 0.3, outputPerMTok: 2.5 },
    // Standard rate effective 2027-01-01 (intro rate $0.75/$3.75 through 2026-12-31).
    'gemini-3.8-flash': { inputPerMTok: 1.5, outputPerMTok: 7.5 },
    'gemini-2.5-flash-lite': { inputPerMTok: 0.1, outputPerMTok: 0.4 },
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
): ProviderPrice | null {
  if (provider === 'mock') {
    return { inputPerMTok: 0, outputPerMTok: 0, source: 'default' }
  }
  const prefix = provider.toUpperCase()
  const inputRaw = env[`${prefix}_INPUT_USD_PER_MTOK`]
  const outputRaw = env[`${prefix}_OUTPUT_USD_PER_MTOK`]
  const hasInputOverride = inputRaw !== undefined && inputRaw.trim() !== ''
  const hasOutputOverride = outputRaw !== undefined && outputRaw.trim() !== ''

  const parsedIn = hasInputOverride ? parseNonNegativeRate(inputRaw) : null
  const parsedOut = hasOutputOverride ? parseNonNegativeRate(outputRaw) : null

  // Fail closed on any invalid override.
  if ((hasInputOverride && parsedIn === null) || (hasOutputOverride && parsedOut === null)) {
    return null
  }

  const known = PRICE_TABLE[provider][model]
  if (!known) {
    // Fail closed for unknown/unlisted models unless both input and output rates are explicitly configured.
    if (parsedIn === null || parsedOut === null) return null
    return { inputPerMTok: parsedIn, outputPerMTok: parsedOut, source: 'env' }
  }

  if (!hasInputOverride && !hasOutputOverride) {
    return { ...known, source: 'table' }
  }

  return {
    inputPerMTok: parsedIn ?? known.inputPerMTok,
    outputPerMTok: parsedOut ?? known.outputPerMTok,
    source: 'env',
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
