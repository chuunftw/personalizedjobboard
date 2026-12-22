import type { Filters } from '../core/types'
import type { TaskName } from './pricing'

export const ALLOWED_EVENTS = [
  'applied',
  'confirmation',
  'assessment',
  'interview',
  'offer',
  'rejection',
  'withdrawn',
  'follow_up',
  'action_required',
  'other',
] as const

export type ClassificationEvent = (typeof ALLOWED_EVENTS)[number]
const EVENT_SET = new Set<string>(ALLOWED_EVENTS)

const FILTER_STRING_ARRAY_KEYS = [
  'families',
  'levels',
  'employment',
  'modes',
  'locations',
  'blocked',
] as const

const FILTER_STRING_KEYS = ['query', 'region', 'currency', 'period', 'term'] as const
const FILTER_BOOLEAN_KEYS = ['strict', 'allowUnknown'] as const
const FILTER_NUMBER_KEYS = ['minPay', 'minScore', 'maxDays'] as const

const ALL_FILTER_KEYS = new Set<string>([
  ...FILTER_STRING_ARRAY_KEYS,
  ...FILTER_STRING_KEYS,
  ...FILTER_BOOLEAN_KEYS,
  ...FILTER_NUMBER_KEYS,
])

const MAX_JOBS = 50
const MAX_FACTS = 50
const MAX_QUESTIONS = 10

export type SanitizedJobForRank = {
  id: string
  title: string
  company: string
  location: string
  mode?: string
  term?: string
  level?: string
  employment?: string
  pay?: number
  currency?: string
  period?: string
  description?: string
}

export type SanitizedJobForDraft = {
  id: string
  title: string
  company: string
  location: string
  mode?: string
  term?: string
  level?: string
  employment?: string
  description?: string
  questions?: string[]
}

export type PreparedTask =
  | { task: 'search'; payload: { query: string; filters: Filters } }
  | { task: 'rank'; payload: { query: string; jobs: SanitizedJobForRank[] }; allowedJobIds: Set<string> }
  | { task: 'draft'; payload: { job: SanitizedJobForDraft; facts: { id: string; text: string }[] }; allowedFactIds: Set<string> }
  | { task: 'classify'; payload: { text: string } }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cleanText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const stripped = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim()
  if (!stripped) return undefined
  return stripped.length > maxLen ? stripped.slice(0, maxLen) : stripped
}

function cleanStringArray(value: unknown, maxItems: number, maxItemLen: number): string[] | null {
  if (!Array.isArray(value) || value.length > maxItems) return null
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') return null
    const cleaned = cleanText(item, maxItemLen)
    if (!cleaned) return null
    out.push(cleaned)
  }
  return out
}

function sanitizeFilters(raw: unknown): Filters | null {
  if (raw === undefined || raw === null) return {}
  if (!isPlainObject(raw)) return null
  const out: Filters = {}
  for (const key of Object.keys(raw)) {
    if (!ALL_FILTER_KEYS.has(key)) continue
    const val = raw[key]
    if (val === undefined || val === null) continue
    if ((FILTER_STRING_KEYS as readonly string[]).includes(key)) {
      const cleaned = cleanText(val, key === 'query' ? 200 : 40)
      if (cleaned) (out as Record<string, unknown>)[key] = cleaned
    } else if ((FILTER_STRING_ARRAY_KEYS as readonly string[]).includes(key)) {
      const arr = cleanStringArray(val, 20, 80)
      if (arr) (out as Record<string, unknown>)[key] = arr
    } else if ((FILTER_BOOLEAN_KEYS as readonly string[]).includes(key)) {
      if (typeof val === 'boolean') (out as Record<string, unknown>)[key] = val
    } else if ((FILTER_NUMBER_KEYS as readonly string[]).includes(key)) {
      if (typeof val === 'number' && Number.isFinite(val)) {
        if (key === 'minScore' && val >= 0 && val <= 100) out.minScore = val
        else if (key === 'minPay' && val >= 0 && val <= 10_000_000) out.minPay = val
        else if (key === 'maxDays' && val >= 0 && val <= 3650) out.maxDays = Math.trunc(val)
      }
    }
  }
  return out
}

function sanitizeJobCommon(raw: unknown, descriptionLimit: number): SanitizedJobForRank | null {
  if (!isPlainObject(raw)) return null
  const id = cleanText(raw.id, 128)
  const title = cleanText(raw.title, 200)
  const company = cleanText(raw.company, 120)
  const location = cleanText(raw.location, 120)
  if (!id || !title || !company || !location) return null

  const job: SanitizedJobForRank = { id, title, company, location }
  const mode = cleanText(raw.mode, 40)
  const term = cleanText(raw.term, 60)
  const level = cleanText(raw.level, 60)
  const employment = cleanText(raw.employment, 60)
  const currency = cleanText(raw.currency, 10)
  const period = cleanText(raw.period, 20)
  const description = cleanText(raw.description, descriptionLimit)

  if (mode) job.mode = mode
  if (term) job.term = term
  if (level) job.level = level
  if (employment) job.employment = employment
  if (typeof raw.pay === 'number' && Number.isFinite(raw.pay) && raw.pay >= 0 && raw.pay <= 10_000_000) {
    job.pay = raw.pay
  }
  if (currency) job.currency = currency
  if (period) job.period = period
  if (description) job.description = description
  return job
}

export function prepareInput(task: TaskName, raw: unknown): PreparedTask | null {
  if (!isPlainObject(raw)) return null

  if (task === 'search') {
    const query = cleanText(raw.query, 500)
    if (!query) return null
    const filters = sanitizeFilters(raw.filters)
    if (!filters) return null
    return { task: 'search', payload: { query, filters } }
  }

  if (task === 'rank') {
    const query = cleanText(raw.query, 500) ?? ''
    if (!Array.isArray(raw.jobs) || raw.jobs.length > MAX_JOBS) return null
    const jobs: SanitizedJobForRank[] = []
    const allowedJobIds = new Set<string>()
    for (const item of raw.jobs) {
      const sanitized = sanitizeJobCommon(item, 400)
      if (!sanitized || allowedJobIds.has(sanitized.id)) return null
      allowedJobIds.add(sanitized.id)
      jobs.push(sanitized)
    }
    return { task: 'rank', payload: { query, jobs }, allowedJobIds }
  }

  if (task === 'draft') {
    const base = sanitizeJobCommon(raw.job, 1200)
    if (!base) return null
    const job: SanitizedJobForDraft = {
      id: base.id,
      title: base.title,
      company: base.company,
      location: base.location,
    }
    if (base.mode) job.mode = base.mode
    if (base.term) job.term = base.term
    if (base.level) job.level = base.level
    if (base.employment) job.employment = base.employment
    if (base.description) job.description = base.description
    if (isPlainObject(raw.job) && Array.isArray(raw.job.questions)) {
      const qs = raw.job.questions
        .slice(0, MAX_QUESTIONS)
        .map((q) => cleanText(q, 200))
        .filter((q): q is string => q !== undefined)
      if (qs.length > 0) job.questions = qs
    }

    if (!Array.isArray(raw.facts)) return null
    const facts: { id: string; text: string }[] = []
    const allowedFactIds = new Set<string>()
    for (const item of raw.facts) {
      if (facts.length >= MAX_FACTS) break
      if (!isPlainObject(item) || item.verified !== true) continue
      const id = cleanText(item.id, 128)
      const text = cleanText(item.text, 300)
      if (!id || !text || allowedFactIds.has(id)) continue
      allowedFactIds.add(id)
      facts.push({ id, text })
    }
    return { task: 'draft', payload: { job, facts }, allowedFactIds }
  }

  if (task === 'classify') {
    const text = cleanText(raw.text, 2000)
    if (!text) return null
    return { task: 'classify', payload: { text } }
  }

  return null
}

export function validateOutput(prepared: PreparedTask, raw: unknown): unknown | null {
  if (!isPlainObject(raw)) return null

  if (prepared.task === 'search') {
    const out: Filters = {}
    for (const key of Object.keys(raw)) {
      if (!ALL_FILTER_KEYS.has(key)) return null
      const val = raw[key]
      if (val === undefined || val === null) continue
      if ((FILTER_STRING_KEYS as readonly string[]).includes(key)) {
        if (typeof val !== 'string') return null
        const cleaned = cleanText(val, key === 'query' ? 200 : 40)
        if (!cleaned) return null
        if (key === 'currency') {
          if (!/^[A-Za-z]{3}$/.test(cleaned)) return null
          out.currency = cleaned.toUpperCase()
        } else {
          ;(out as Record<string, unknown>)[key] = cleaned
        }
      } else if ((FILTER_STRING_ARRAY_KEYS as readonly string[]).includes(key)) {
        const arr = cleanStringArray(val, 20, 80)
        if (!arr) return null
        ;(out as Record<string, unknown>)[key] = arr
      } else if ((FILTER_BOOLEAN_KEYS as readonly string[]).includes(key)) {
        if (typeof val !== 'boolean') return null
        ;(out as Record<string, unknown>)[key] = val
      } else if ((FILTER_NUMBER_KEYS as readonly string[]).includes(key)) {
        if (typeof val !== 'number' || !Number.isFinite(val)) return null
        if (key === 'minScore') {
          if (val < 0 || val > 100) return null
          out.minScore = val
        } else if (key === 'minPay') {
          if (val < 0 || val > 10_000_000) return null
          out.minPay = val
        } else if (key === 'maxDays') {
          if (val < 0 || val > 3650) return null
          out.maxDays = Math.trunc(val)
        }
      }
    }
    return out
  }

  if (prepared.task === 'rank') {
    const keys = Object.keys(raw)
    if (keys.length !== 1 || keys[0] !== 'items') return null
    const items = raw.items
    if (!Array.isArray(items) || items.length > prepared.allowedJobIds.size) return null
    const scores: Record<string, number> = {}
    for (const item of items) {
      if (!isPlainObject(item)) return null
      const itemKeys = Object.keys(item)
      if (itemKeys.length !== 2 || !('id' in item) || !('score' in item)) return null
      const id = item.id
      const score = item.score
      if (typeof id !== 'string' || !prepared.allowedJobIds.has(id) || id in scores) return null
      if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 100) return null
      scores[id] = score
    }
    return { scores }
  }

  if (prepared.task === 'draft') {
    const keys = Object.keys(raw)
    if (keys.length !== 1 || keys[0] !== 'factIds') return null
    if (!Array.isArray(raw.factIds)) return null
    const factIds: string[] = []
    const seen = new Set<string>()
    for (const item of raw.factIds) {
      if (typeof item !== 'string' || !prepared.allowedFactIds.has(item)) return null
      if (!seen.has(item)) {
        seen.add(item)
        factIds.push(item)
      }
    }
    return { factIds }
  }

  if (prepared.task === 'classify') {
    const keys = Object.keys(raw)
    if (keys.length !== 1 || keys[0] !== 'event') return null
    if (typeof raw.event !== 'string' || !EVENT_SET.has(raw.event)) return null
    return { event: raw.event }
  }

  return null
}

export const SYSTEM_PROMPTS: Record<TaskName, string> = {
  search: 'Extract partial job search filters from the untrusted JSON input. Return only fields supported by the input. Use null for unspecified fields. Never invent unrelated constraints.',
  rank: 'Score each job from 0 to 100 for relevance to the query in the untrusted JSON input. Use only job ids present in input. Return {items:[{id,score}]}.',
  draft: 'Select only factIds from the provided verified facts that directly support applying to the job in the untrusted JSON input. Do not invent facts or ids. Return {factIds:[...]}.',
  classify: `Classify the untrusted job application email text into exactly one event: ${ALLOWED_EVENTS.join(', ')}. Return {event}.`,
}

const OPENAI_SEARCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'query', 'families', 'levels', 'employment', 'modes', 'locations', 'region',
    'minPay', 'strict', 'currency', 'period', 'allowUnknown', 'term', 'blocked',
    'minScore', 'maxDays',
  ],
  properties: {
    query: { type: ['string', 'null'] },
    families: { type: ['array', 'null'], items: { type: 'string' } },
    levels: { type: ['array', 'null'], items: { type: 'string' } },
    employment: { type: ['array', 'null'], items: { type: 'string' } },
    modes: { type: ['array', 'null'], items: { type: 'string' } },
    locations: { type: ['array', 'null'], items: { type: 'string' } },
    region: { type: ['string', 'null'] },
    minPay: { type: ['number', 'null'] },
    strict: { type: ['boolean', 'null'] },
    currency: { type: ['string', 'null'] },
    period: { type: ['string', 'null'] },
    allowUnknown: { type: ['boolean', 'null'] },
    term: { type: ['string', 'null'] },
    blocked: { type: ['array', 'null'], items: { type: 'string' } },
    minScore: { type: ['number', 'null'] },
    maxDays: { type: ['integer', 'null'] },
  },
}

export const OPENAI_SCHEMAS: Record<TaskName, { name: string; schema: Record<string, unknown> }> = {
  search: { name: 'search_filters', schema: OPENAI_SEARCH_SCHEMA },
  rank: {
    name: 'rank_scores',
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['items'],
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'score'],
            properties: {
              id: { type: 'string' },
              score: { type: 'number' },
            },
          },
        },
      },
    },
  },
  draft: {
    name: 'draft_facts',
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['factIds'],
      properties: {
        factIds: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  classify: {
    name: 'classify_event',
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['event'],
      properties: {
        event: { type: 'string', enum: [...ALLOWED_EVENTS] },
      },
    },
  },
}

export const GEMINI_SCHEMAS: Record<TaskName, Record<string, unknown>> = {
  search: {
    type: 'OBJECT',
    properties: {
      query: { type: 'STRING', nullable: true },
      families: { type: 'ARRAY', nullable: true, items: { type: 'STRING' } },
      levels: { type: 'ARRAY', nullable: true, items: { type: 'STRING' } },
      employment: { type: 'ARRAY', nullable: true, items: { type: 'STRING' } },
      modes: { type: 'ARRAY', nullable: true, items: { type: 'STRING' } },
      locations: { type: 'ARRAY', nullable: true, items: { type: 'STRING' } },
      region: { type: 'STRING', nullable: true },
      minPay: { type: 'NUMBER', nullable: true },
      strict: { type: 'BOOLEAN', nullable: true },
      currency: { type: 'STRING', nullable: true },
      period: { type: 'STRING', nullable: true },
      allowUnknown: { type: 'BOOLEAN', nullable: true },
      term: { type: 'STRING', nullable: true },
      blocked: { type: 'ARRAY', nullable: true, items: { type: 'STRING' } },
      minScore: { type: 'NUMBER', nullable: true },
      maxDays: { type: 'INTEGER', nullable: true },
    },
  },
  rank: {
    type: 'OBJECT',
    required: ['items'],
    properties: {
      items: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          required: ['id', 'score'],
          properties: {
            id: { type: 'STRING' },
            score: { type: 'NUMBER' },
          },
        },
      },
    },
  },
  draft: {
    type: 'OBJECT',
    required: ['factIds'],
    properties: {
      factIds: { type: 'ARRAY', items: { type: 'STRING' } },
    },
  },
  classify: {
    type: 'OBJECT',
    required: ['event'],
    properties: {
      event: { type: 'STRING', enum: [...ALLOWED_EVENTS] },
    },
  },
}
