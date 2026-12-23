import { randomUUID } from 'node:crypto'
import { settings, type DB } from '../core/store'
import type { Model } from '../core/types'
import {
  buildGeminiBody,
  buildOpenAIBody,
  callGemini,
  callOpenAI,
  DEFAULT_GEMINI_BASE_URL,
  DEFAULT_OPENAI_BASE_URL,
  normalizeBaseUrl,
  parseTimeoutMs,
  runMock,
} from './adapters'
import {
  ensureSchema,
  markUncertain,
  monthKey,
  recordMockCall,
  releaseReservation,
  reserveBudget,
  runUsage,
  settleReservation,
  usage,
  type RunUsage,
  type UsageSummary,
} from './budget'
import {
  computeCostMicros,
  DEFAULT_MODELS,
  estimateReservationMicros,
  resolvePrice,
  TASK_MAX_OUTPUT_TOKENS,
  usdToLimitMicros,
  type ProviderName,
  type ProviderPrice,
  type TaskName,
} from './pricing'
import { ALLOWED_EVENTS, prepareInput, validateOutput } from './schemas'

export type ProviderDeps = {
  fetch?: typeof fetch
  env?: Record<string, string | undefined>
  now?: () => Date
  runId?: string
}

export { ALLOWED_EVENTS, runUsage, usage }
export type { ProviderName, ProviderPrice, RunUsage, TaskName, UsageSummary }

const VALID_TASKS = new Set<string>(['search', 'rank', 'draft', 'classify'])

function isValidTask(task: string): task is TaskName {
  return VALID_TASKS.has(task)
}

export function createModel(db: DB, deps: ProviderDeps = {}): Model {
  ensureSchema(db)
  const runId = deps.runId ?? randomUUID()
  const fetchFn = deps.fetch ?? globalThis.fetch
  const getEnv = () => deps.env ?? process.env
  const nowFn = deps.now ?? (() => new Date())

  return async (task, input): Promise<unknown> => {
    if (!isValidTask(task)) return null
    const prepared = prepareInput(task, input)
    if (!prepared) return null

    const cfg = settings(db)
    const provider: ProviderName =
      cfg.provider === 'openai' || cfg.provider === 'gemini' ? cfg.provider : 'mock'
    const now = nowFn()
    const nowIso = now.toISOString()
    const month = monthKey(now)

    if (provider === 'mock') {
      const validated = validateOutput(prepared, runMock(prepared))
      if (validated === null) return null
      recordMockCall(db, {
        month,
        runId,
        model: DEFAULT_MODELS.mock,
        task,
        nowIso,
      })
      return validated
    }

    if (prepared.task === 'rank' && prepared.payload.jobs.length === 0) {
      return { scores: {} }
    }
    if (prepared.task === 'draft' && prepared.payload.facts.length === 0) {
      return { factIds: [] }
    }

    const env = getEnv()
    const apiKey =
      provider === 'openai'
        ? env.OPENAI_API_KEY?.trim()
        : env.GEMINI_API_KEY?.trim()
    if (!apiKey) return null

    const model =
      (provider === 'openai' ? env.OPENAI_MODEL?.trim() : env.GEMINI_MODEL?.trim()) ||
      DEFAULT_MODELS[provider]
    const baseUrl = normalizeBaseUrl(
      provider === 'openai' ? env.OPENAI_BASE_URL : env.GEMINI_BASE_URL,
      provider === 'openai' ? DEFAULT_OPENAI_BASE_URL : DEFAULT_GEMINI_BASE_URL,
    )
    if (!baseUrl) return null

    const timeoutMs = parseTimeoutMs(
      (provider === 'openai' ? env.OPENAI_TIMEOUT_MS : env.GEMINI_TIMEOUT_MS) ??
        env.PROVIDER_TIMEOUT_MS,
    )
    const maxOutputTokens = TASK_MAX_OUTPUT_TOKENS[task]
    const body =
      provider === 'openai'
        ? buildOpenAIBody(prepared, model, maxOutputTokens)
        : buildGeminiBody(prepared, maxOutputTokens)

    const price = resolvePrice(provider, model, env)
    if (!price) return null
    const payloadBytes = Buffer.byteLength(body, 'utf8')
    const reservedMicros = estimateReservationMicros(price, payloadBytes, maxOutputTokens)
    const limitMicros = usdToLimitMicros(cfg.monthlyUSD)

    const reservation = reserveBudget(db, {
      month,
      runId,
      provider,
      model,
      task,
      reservedMicros,
      limitMicros,
      nowIso,
    })
    if (!reservation) return null

    let result
    try {
      result =
        provider === 'openai'
          ? await callOpenAI({ apiKey, baseUrl, body, timeoutMs, fetchFn })
          : await callGemini({ apiKey, baseUrl, model, body, timeoutMs, fetchFn })
    } catch {
      markUncertain(db, reservation.id, 'network', nowFn().toISOString())
      return null
    }

    const finishedIso = nowFn().toISOString()

    if (!result.ok) {
      if (result.outcome === 'released') {
        releaseReservation(db, reservation.id, result.errorCode, finishedIso)
      } else if (result.outcome === 'settled' && result.usage) {
        const actualMicros = computeCostMicros(price, result.usage.inputTokens, result.usage.outputTokens)
        settleReservation(db, reservation.id, actualMicros, result.usage, result.errorCode, finishedIso)
      } else {
        markUncertain(db, reservation.id, result.errorCode, finishedIso)
      }
      return null
    }

    const actualMicros = computeCostMicros(price, result.usage.inputTokens, result.usage.outputTokens)
    const validated = validateOutput(prepared, result.wireOutput)
    if (validated === null) {
      settleReservation(db, reservation.id, actualMicros, result.usage, 'invalid_output', finishedIso)
      return null
    }

    settleReservation(db, reservation.id, actualMicros, result.usage, null, finishedIso)
    return validated
  }
}
