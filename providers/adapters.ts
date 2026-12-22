import type { Filters } from '../core/types'
import { GEMINI_SCHEMAS, OPENAI_SCHEMAS, SYSTEM_PROMPTS, type PreparedTask } from './schemas'

export type TokenUsage = {
  inputTokens: number
  outputTokens: number
  cachedTokens: number
}

export type AdapterResult =
  | { ok: true; wireOutput: unknown; usage: TokenUsage }
  | { ok: false; outcome: 'released' | 'uncertain' | 'settled'; errorCode: string; usage?: TokenUsage }

export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1'
export const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'
export const DEFAULT_TIMEOUT_MS = 15_000

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were',
  'will', 'your', 'our', 'you', 'have', 'has', 'had', 'not', 'but', 'all',
  'into', 'about', 'who', 'what', 'when', 'where', 'how', 'job', 'role', 'work',
])

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9+#.]+/)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t))
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export function normalizeBaseUrl(raw: string | undefined, fallback: string): string | null {
  const value = (raw?.trim() || fallback).replace(/\/+$/, '')
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return null
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return null
  }
  const isLoopback =
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === 'localhost' ||
    parsed.hostname === '[::1]'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    return null
  }
  return value
}

export function parseTimeoutMs(raw: string | undefined): number {
  if (!raw || !raw.trim()) return DEFAULT_TIMEOUT_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 100 || parsed > 120_000) return DEFAULT_TIMEOUT_MS
  return Math.trunc(parsed)
}

function classifyHttpStatus(status: number): { outcome: 'released' | 'uncertain'; errorCode: string } {
  const knownCodes: Record<number, string> = {
    400: 'http_400',
    401: 'http_401',
    403: 'http_403',
    404: 'http_404',
    408: 'http_408',
    422: 'http_422',
    429: 'http_429',
    500: 'http_500',
    502: 'http_502',
    503: 'http_503',
    504: 'http_504',
  }
  const errorCode = knownCodes[status] ?? 'http_other'
  if (status === 401 || status === 403 || status === 404 || status === 429) {
    return { outcome: 'released', errorCode }
  }
  return { outcome: 'uncertain', errorCode }
}

async function fetchJsonWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ ok: true; status: number; body: unknown } | { ok: false; outcome: 'released' | 'uncertain'; errorCode: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    let response: Response
    try {
      response = await fetchFn(url, { ...init, signal: controller.signal })
    } catch (err) {
      const isAbort = err instanceof Error && err.name === 'AbortError'
      return { ok: false, outcome: 'uncertain', errorCode: isAbort ? 'timeout' : 'network' }
    }

    if (!response.ok) {
      return { ok: false, ...classifyHttpStatus(response.status) }
    }

    try {
      const body = await response.json()
      return { ok: true, status: response.status, body }
    } catch (err) {
      const isAbort = err instanceof Error && err.name === 'AbortError'
      return { ok: false, outcome: 'uncertain', errorCode: isAbort ? 'timeout' : 'bad_response' }
    }
  } finally {
    clearTimeout(timer)
  }
}

export function buildOpenAIBody(prepared: PreparedTask, model: string, maxOutputTokens: number): string {
  const spec = OPENAI_SCHEMAS[prepared.task]
  return JSON.stringify({
    model,
    temperature: 0,
    max_completion_tokens: maxOutputTokens,
    messages: [
      { role: 'system', content: SYSTEM_PROMPTS[prepared.task] },
      { role: 'user', content: JSON.stringify(prepared.payload) },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: spec.name,
        strict: true,
        schema: spec.schema,
      },
    },
  })
}

export function buildGeminiBody(prepared: PreparedTask, maxOutputTokens: number): string {
  return JSON.stringify({
    systemInstruction: {
      parts: [{ text: SYSTEM_PROMPTS[prepared.task] }],
    },
    contents: [
      {
        role: 'user',
        parts: [{ text: JSON.stringify(prepared.payload) }],
      },
    ],
    generationConfig: {
      // Omit temperature/topP/topK (deprecated on Gemini 3.x) and thinkingConfig (model defaults differ).
      maxOutputTokens,
      responseMimeType: 'application/json',
      responseSchema: GEMINI_SCHEMAS[prepared.task],
    },
  })
}

function parseOpenAIUsage(body: Record<string, unknown>): TokenUsage | null {
  if (!isPlainObject(body.usage)) return null
  const inputTokens = body.usage.prompt_tokens
  const outputTokens = body.usage.completion_tokens
  if (!isNonNegativeFinite(inputTokens) || !isNonNegativeFinite(outputTokens)) return null
  const details = body.usage.prompt_tokens_details
  const cachedTokens = isPlainObject(details) && isNonNegativeFinite(details.cached_tokens) ? details.cached_tokens : 0
  return {
    inputTokens: Math.trunc(inputTokens),
    outputTokens: Math.trunc(outputTokens),
    cachedTokens: Math.trunc(cachedTokens),
  }
}

function parseGeminiUsage(body: Record<string, unknown>): TokenUsage | null {
  if (!isPlainObject(body.usageMetadata)) return null
  const meta = body.usageMetadata
  const promptTokens = meta.promptTokenCount
  const candidateTokens = meta.candidatesTokenCount
  if (!isNonNegativeFinite(promptTokens) || !isNonNegativeFinite(candidateTokens)) return null
  const thoughtTokens = isNonNegativeFinite(meta.thoughtsTokenCount) ? meta.thoughtsTokenCount : 0
  const cachedTokens = isNonNegativeFinite(meta.cachedContentTokenCount) ? meta.cachedContentTokenCount : 0
  const rawOutput = candidateTokens + thoughtTokens
  const outputTokens = isNonNegativeFinite(meta.totalTokenCount)
    ? Math.max(rawOutput, meta.totalTokenCount - promptTokens)
    : rawOutput
  return {
    inputTokens: Math.trunc(promptTokens),
    outputTokens: Math.trunc(outputTokens),
    cachedTokens: Math.trunc(cachedTokens),
  }
}

export async function callOpenAI(params: {
  apiKey: string
  baseUrl: string
  body: string
  timeoutMs: number
  fetchFn: typeof fetch
}): Promise<AdapterResult> {
  const res = await fetchJsonWithTimeout(
    params.fetchFn,
    `${params.baseUrl}/chat/completions`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${params.apiKey}`,
      },
      body: params.body,
    },
    params.timeoutMs,
  )
  if (!res.ok) return res
  if (!isPlainObject(res.body)) {
    return { ok: false, outcome: 'uncertain', errorCode: 'bad_response' }
  }
  const usage = parseOpenAIUsage(res.body)
  if (!usage) {
    return { ok: false, outcome: 'uncertain', errorCode: 'missing_usage' }
  }
  const choices = res.body.choices
  if (!Array.isArray(choices) || choices.length === 0 || !isPlainObject(choices[0])) {
    return { ok: false, outcome: 'settled', errorCode: 'bad_response', usage }
  }
  const message = choices[0].message
  if (!isPlainObject(message) || message.refusal || typeof message.content !== 'string') {
    return { ok: false, outcome: 'settled', errorCode: 'invalid_output', usage }
  }
  try {
    return { ok: true, wireOutput: JSON.parse(message.content), usage }
  } catch {
    return { ok: false, outcome: 'settled', errorCode: 'bad_response', usage }
  }
}

export async function callGemini(params: {
  apiKey: string
  baseUrl: string
  model: string
  body: string
  timeoutMs: number
  fetchFn: typeof fetch
}): Promise<AdapterResult> {
  const url = `${params.baseUrl}/models/${encodeURIComponent(params.model)}:generateContent`
  const res = await fetchJsonWithTimeout(
    params.fetchFn,
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': params.apiKey,
      },
      body: params.body,
    },
    params.timeoutMs,
  )
  if (!res.ok) return res
  if (!isPlainObject(res.body)) {
    return { ok: false, outcome: 'uncertain', errorCode: 'bad_response' }
  }
  const usage = parseGeminiUsage(res.body)
  if (!usage) {
    return { ok: false, outcome: 'uncertain', errorCode: 'missing_usage' }
  }
  const candidates = res.body.candidates
  if (!Array.isArray(candidates) || candidates.length === 0 || !isPlainObject(candidates[0])) {
    return { ok: false, outcome: 'settled', errorCode: 'bad_response', usage }
  }
  const content = candidates[0].content
  const parts = isPlainObject(content) ? content.parts : null
  if (!Array.isArray(parts) || parts.length === 0) {
    return { ok: false, outcome: 'settled', errorCode: 'invalid_output', usage }
  }
  const text = parts
    .filter((p): p is { text: string } => isPlainObject(p) && typeof p.text === 'string')
    .map((p) => p.text)
    .join('')
  if (!text) {
    return { ok: false, outcome: 'settled', errorCode: 'invalid_output', usage }
  }
  try {
    return { ok: true, wireOutput: JSON.parse(text), usage }
  } catch {
    return { ok: false, outcome: 'settled', errorCode: 'bad_response', usage }
  }
}

export function runMock(prepared: PreparedTask): unknown {
  if (prepared.task === 'search') {
    const q = prepared.payload.query.toLowerCase()
    const out: Filters = {}
    const modes: string[] = []
    if (/\bremote\b/.test(q)) modes.push('Remote')
    if (/\bhybrid\b/.test(q)) modes.push('Hybrid')
    if (/\b(?:on[- ]?site|in[- ]?person)\b/.test(q)) modes.push('Onsite')
    if (modes.length > 0) out.modes = modes

    const levels: string[] = []
    if (/\bintern(?:ship)?\b/.test(q)) levels.push('Intern')
    if (/\b(?:new grad|entry|junior)\b/.test(q)) levels.push('Entry')
    if (/\bsenior\b/.test(q)) levels.push('Senior')
    if (levels.length > 0) out.levels = levels

    const employment: string[] = []
    if (/\bfull[- ]?time\b/.test(q)) employment.push('Full-time')
    if (/\bpart[- ]?time\b/.test(q)) employment.push('Part-time')
    if (/\bcontract\b/.test(q)) employment.push('Contract')
    if (employment.length > 0) out.employment = employment

    const payMatch = q.match(/\$\s*(\d+(?:\.\d+)?)/)
    if (payMatch) {
      const val = Number(payMatch[1])
      if (Number.isFinite(val) && val >= 0) {
        out.minPay = val
        out.currency = 'USD'
        if (/\/\s*(?:hr|hour)\b|\bhourly\b/.test(q)) out.period = 'hour'
        else if (/\/\s*(?:yr|year)\b|\bannual(?:ly)?\b/.test(q)) out.period = 'year'
      }
    }

    const termMatch = prepared.payload.query.match(/\b(spring|summer|fall|winter)\s+(20\d{2})\b/i)
    if (termMatch) {
      const season = termMatch[1][0].toUpperCase() + termMatch[1].slice(1).toLowerCase()
      out.term = `${season} ${termMatch[2]}`
    }

    return out
  }

  if (prepared.task === 'rank') {
    const queryTokens = new Set(tokenize(prepared.payload.query))
    const items = prepared.payload.jobs.map((job) => {
      if (queryTokens.size === 0) return { id: job.id, score: 50 }
      const jobTokens = new Set(
        tokenize([job.title, job.company, job.location, job.mode ?? '', job.level ?? '', job.term ?? '', job.description ?? ''].join(' ')),
      )
      let hits = 0
      for (const token of queryTokens) {
        if (jobTokens.has(token)) hits++
      }
      return { id: job.id, score: Math.round((hits / queryTokens.size) * 100) }
    })
    return { items }
  }

  if (prepared.task === 'draft') {
    const jobTokens = new Set(
      tokenize([prepared.payload.job.title, prepared.payload.job.description ?? '', ...(prepared.payload.job.questions ?? [])].join(' ')),
    )
    const scored = prepared.payload.facts
      .map((fact) => {
        const factTokens = new Set(tokenize(fact.text))
        let hits = 0
        for (const token of factTokens) {
          if (jobTokens.has(token)) hits++
        }
        return { id: fact.id, hits }
      })
      .filter((entry) => entry.hits > 0)
      .sort((a, b) => b.hits - a.hits)
      .slice(0, 5)
    return { factIds: scored.map((entry) => entry.id) }
  }

  const text = prepared.payload.text.toLowerCase()
  if (/\b(?:offer letter|pleased to offer|extend an offer|compensation package)\b/.test(text)) {
    return { event: 'offer' }
  }
  if (/\b(?:interview|schedule a call|speaking with you|phone screen|technical screen)\b/.test(text)) {
    return { event: 'interview' }
  }
  if (/\b(?:unfortunately|not moving forward|other candidates|regret to inform|decided not to proceed)\b/.test(text)) {
    return { event: 'rejection' }
  }
  if (/\b(?:assessment|coding challenge|take-home|hackerrank|codility|online test)\b/.test(text)) {
    return { event: 'assessment' }
  }
  if (/\b(?:withdrawn|withdraw your application)\b/.test(text)) {
    return { event: 'withdrawn' }
  }
  if (/\b(?:action required|missing information|complete your profile|please submit|please upload)\b/.test(text)) {
    return { event: 'action_required' }
  }
  if (/\b(?:received your application|thank you for applying|application confirmation|thanks for applying)\b/.test(text)) {
    return { event: 'confirmation' }
  }
  if (/\b(?:follow up|checking in|application update)\b/.test(text)) {
    return { event: 'follow_up' }
  }
  if (/\b(?:submitted|applied)\b/.test(text)) {
    return { event: 'applied' }
  }
  return { event: 'other' }
}
