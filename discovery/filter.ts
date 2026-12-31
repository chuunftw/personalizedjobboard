import { createHash } from 'node:crypto'
import { get, put, settings, type DB } from '../core/store'
import type { Filters, Job, Model, Profile, Settings } from '../core/types'
import {
  FAMILY_KEYWORDS,
  detectFamilies,
  extractPay,
  extractRegionEligibility,
  jobMatchesRegion,
  normalizeCurrency,
  normalizePeriod,
  normalizeRegionCode,
  normalizeTerm,
  normalizeToken,
} from './normalize'

const DAY_MS = 86_400_000

const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'for', 'in', 'on', 'at', 'to', 'of', 'with',
  'by', 'from', 'as', 'is', 'are', 'be', 'that', 'this', 'looking', 'find',
  'show', 'me', 'jobs', 'job', 'roles', 'role', 'positions', 'position',
  'paying', 'pay', 'salary', 'wage', 'over', 'above', 'under', 'least', 'min',
  'minimum', 'maximum', 'more', 'than', 'per', 'hour', 'hr', 'year', 'yr',
  'month', 'week', 'days', 'day', 'last', 'past', 'within', 'posted',
])

const KNOWN_LOCATIONS: { pattern: RegExp; label: string; aliases: string[] }[] = [
  { pattern: /\b(?:new york(?: city)?|nyc|manhattan|brooklyn)\b/i, label: 'New York', aliases: ['new york', 'nyc', 'manhattan', 'brooklyn', ', ny'] },
  { pattern: /\b(?:san francisco|sf bay|bay area)\b/i, label: 'San Francisco', aliases: ['san francisco', 'sf', 'bay area'] },
  { pattern: /\bseattle\b/i, label: 'Seattle', aliases: ['seattle'] },
  { pattern: /\bboston\b/i, label: 'Boston', aliases: ['boston', 'cambridge, ma'] },
  { pattern: /\baustin\b/i, label: 'Austin', aliases: ['austin'] },
  { pattern: /\bchicago\b/i, label: 'Chicago', aliases: ['chicago'] },
  { pattern: /\blos angeles\b/i, label: 'Los Angeles', aliases: ['los angeles', ', la'] },
  { pattern: /\btoronto\b/i, label: 'Toronto', aliases: ['toronto'] },
  { pattern: /\bvancouver\b/i, label: 'Vancouver', aliases: ['vancouver'] },
  { pattern: /\bmontr[eé]al\b/i, label: 'Montreal', aliases: ['montreal', 'montréal'] },
  { pattern: /\blondon\b/i, label: 'London', aliases: ['london'] },
  { pattern: /\bberlin\b/i, label: 'Berlin', aliases: ['berlin'] },
  { pattern: /\bdublin\b/i, label: 'Dublin', aliases: ['dublin'] },
]

const QUERY_FAMILY_PATTERNS: { family: string; pattern: RegExp }[] = [
  { family: 'software', pattern: /\b(?:software engineer(?:ing)?|swe|sde|software dev(?:eloper)?|backend|back-end|frontend|front-end|full[- ]?stack|web dev(?:eloper)?|mobile engineer)\b/i },
  { family: 'data', pattern: /\b(?:data engineer(?:ing)?|data scien(?:ce|tist)|data analyst|analytics)\b/i },
  { family: 'ml', pattern: /\b(?:machine learning|ml engineer|ai engineer|deep learning|nlp|llm)\b/i },
  { family: 'devops', pattern: /\b(?:devops|sre|site reliability|cloud engineer|infrastructure engineer)\b/i },
  { family: 'security', pattern: /\b(?:security engineer(?:ing)?|appsec|infosec|cybersecurity)\b/i },
  { family: 'product', pattern: /\b(?:product manag(?:er|ement)|pm)\b/i },
  { family: 'design', pattern: /\b(?:product design(?:er)?|ux|ui\/ux|interaction design(?:er)?)\b/i },
]

export type ParseQueryResult = {
  filters: Partial<Filters>
  clarifications: string[]
}

export function parseQuery(query: string): ParseQueryResult {
  const text = query.trim()
  const filters: Partial<Filters> = {}
  const clarifications: string[] = []
  if (!text) return { filters, clarifications }

  const families = QUERY_FAMILY_PATTERNS
    .filter(item => item.pattern.test(text))
    .map(item => item.family)
  if (families.length > 0) filters.families = [...new Set(families)]

  const employment: string[] = []
  if (/\bintern(?:ship)?s?\b/i.test(text)) employment.push('internship')
  if (/\bco-?ops?\b/i.test(text)) employment.push('co-op')
  if (/\bfull[- ]?time\b/i.test(text)) employment.push('full-time')
  if (/\bpart[- ]?time\b/i.test(text)) employment.push('part-time')
  if (/\bcontract(?:or)?s?\b/i.test(text)) employment.push('contract')
  if (employment.length > 0) filters.employment = employment

  const levels: string[] = []
  if (employment.includes('internship') || employment.includes('co-op')) levels.push('intern')
  if (/\b(?:entry[- ]?level|junior|jr\.?|new grad(?:uate)?)\b/i.test(text)) levels.push('entry')
  if (/\b(?:senior|sr\.?)\b/i.test(text)) levels.push('senior')
  if (/\b(?:staff|principal)\b/i.test(text)) levels.push('staff')
  if (/\blead\b/i.test(text)) levels.push('lead')
  if (levels.length > 0) filters.levels = [...new Set(levels)]

  const modes: string[] = []
  if (/\bremote\b/i.test(text)) modes.push('Remote')
  if (/\bhybrid\b/i.test(text)) modes.push('Hybrid')
  if (/\b(?:on-?site|onsite|in-?person|in-?office)\b/i.test(text)) modes.push('On-site')
  if (modes.length > 0) filters.modes = modes

  const locations = KNOWN_LOCATIONS
    .filter(loc => loc.pattern.test(text))
    .map(loc => loc.label)
  if (locations.length > 0) filters.locations = locations

  // Region detection.
  if (/\b(?:us[- ]only|in the us|united states|u\.s\.)\b/i.test(text)) {
    filters.region = 'US'
  } else if (/\b(?:canada|canadian)\b/i.test(text)) {
    filters.region = 'CA'
  } else if (/\b(?:uk|united kingdom)\b/i.test(text)) {
    filters.region = 'UK'
  } else if (/\b(?:emea)\b/i.test(text)) {
    filters.region = 'EMEA'
  } else if (/\b(?:europe|eu)\b/i.test(text)) {
    filters.region = 'EU'
  } else if (/\b(?:north america)\b/i.test(text)) {
    filters.region = 'NA'
  } else if (/\b(?:global|worldwide|anywhere)\b/i.test(text)) {
    filters.region = 'GLOBAL'
  }

  // Term detection (distinct from posted date).
  const term = normalizeTerm(text)
  if (term) {
    filters.term = term
  } else if (/\b(?:spring|summer|fall|autumn|winter)\b/i.test(text)) {
    clarifications.push('Term season was mentioned without a year (e.g., "Summer 2027"). Specify a full term to filter strictly.')
  }

  // Pay detection (with explicit exclusive ">" vs inclusive ">=" operator parsing).
  const hasExplicitPayCue = /\b(?:paying|pay|salary|wage)\b/i.test(text) || /[$€£]\s*\d|\b(?:usd|cad|eur|gbp|aud)\s*\d/i.test(text)
  const exclusiveMatch = matchNonDuration(text, PAY_EXCLUSIVE_RE)
  const inclusiveMatch = matchNonDuration(text, PAY_INCLUSIVE_RE)
  const operatorMatch = inclusiveMatch ?? exclusiveMatch

  if (hasExplicitPayCue || operatorMatch) {
    const parsedPay = extractPay(text, locations.join(', '))
    let pay = parsedPay.pay
    let currency = parsedPay.currency
    let period = parsedPay.period

    if (pay === undefined) {
      const cueSource = operatorMatch ?? (hasExplicitPayCue ? matchNonDuration(text, new RegExp(`\\b(?:paying|pay|salary|wage)\\b\\s*${PAY_CUR_PAT}?\\s*${PAY_NUM_PAT}${PAY_UNIT_PAT}?`, 'i')) : null)
      if (cueSource) {
        // Extract numeric/k/unit groups from whichever alternative matched.
        const useAlt = cueSource[1] === undefined && cueSource[5] !== undefined
        const numGroup = useAlt ? cueSource[5] : cueSource[1]
        const kGroup = useAlt ? cueSource[6] : cueSource[2]
        const unitGroup = useAlt ? (cueSource[7] ?? cueSource[8]) : (cueSource[3] ?? cueSource[4])
        if (numGroup) {
          const rawNum = Number(numGroup.replace(/,/g, ''))
          if (Number.isFinite(rawNum) && rawNum > 0) {
            pay = kGroup ? rawNum * 1000 : rawNum
          }
        }
        if (!period && unitGroup) {
          period = normalizePeriod(unitGroup)
        }
      }
    }

    if (pay !== undefined) {
      filters.minPay = pay
      const exclusivePay = parsePayOperator(text)
      if (exclusivePay !== undefined) filters.exclusivePay = exclusivePay
      if (currency) filters.currency = currency
      if (period) filters.period = period

      if (!currency) {
        clarifications.push('Pay currency was not specified. Set currency (e.g., USD, CAD, EUR) to prevent cross-currency mismatches.')
      }
      if (!period) {
        clarifications.push('Pay period was not specified. Set period (hour, year, month, week) to avoid mixing hourly and annual pay.')
      }
    }
  }

  // Posting age detection.
  const ageMatch = text.match(/\b(?:last|past|within)\s+(\d{1,3})\s*(days?|weeks?|hours?)\b/i)
  if (ageMatch) {
    const amount = Number(ageMatch[1])
    const unit = ageMatch[2].toLowerCase()
    if (Number.isFinite(amount) && amount > 0) {
      if (unit.startsWith('week')) filters.maxDays = amount * 7
      else if (unit.startsWith('hour')) filters.maxDays = Math.max(1, Math.ceil(amount / 24))
      else filters.maxDays = amount
    }
  }

  // Blocked terms detection.
  const blocked: string[] = []
  const blockMatches = text.matchAll(/\b(?:exclude|excluding|without|avoid)\s+([a-z0-9][a-z0-9\s-]{1,28}?)(?=[,.;]|$|\band\b|\bwith\b|\bfor\b)/gi)
  for (const m of blockMatches) {
    const candidate = m[1].trim()
    if (candidate) blocked.push(candidate)
  }
  if (blocked.length > 0) filters.blocked = blocked

  if (filters.modes?.includes('Remote') && !filters.region) {
    clarifications.push('Remote region eligibility was not specified. Set region (e.g., US, CA, EU, GLOBAL) to filter out ineligible remote postings.')
  }

  if (filters.modes?.includes('Remote') && filters.locations?.length) {
    if (usesRemoteOrLocation(text)) {
      clarifications.push(`Matching jobs that are either Remote or in ${filters.locations.join(' / ')}.`)
    }
  }

  // Explicit strict intent (e.g., "strictly", "must pay", "only jobs with listed term/pay").
  if (/\b(?:strict|strictly)\b|\bmust\s+(?:pay|list|state|include|specify|have)\b|\bonly\s+(?:jobs|roles|postings)?\s*with\s+(?:listed\s+|disclosed\s+|known\s+)?(?:pay|salary|compensation|term)\b|\b(?:disclosed|listed|known)\s+(?:pay|salary|compensation|term)\s+only\b/i.test(text)) {
    filters.strict = true
  }

  return { filters, clarifications }
}

const PAY_CUR_PAT = '(?:ca\\$|au\\$|us\\$|c\\$|a\\$|\\bcad\\b|\\busd\\b|\\beur\\b|\\bgbp\\b|\\baud\\b|[$€£])'
const PAY_NUM_PAT = '(\\d{1,3}(?:,\\d{3})+(?:\\.\\d{1,2})?|\\d+(?:\\.\\d{1,2})?)(k)?'
const PAY_UNIT_PAT = '(?:\\s*(?:\\/|per\\s+|an\\s+|a\\s+|-)\\s*(hour|hr|hrs|hourly|year|yr|yrs|yearly|annual|annually|month|mo|monthly|week|wk|weekly)\\b|\\s+(hourly|annually|yearly|monthly|weekly)\\b)'
const NON_PAY_AFTER_RE = /^\s*(?:days?|weeks?|ago|old|years?\s+(?:of\s+)?exp)/i
const PAY_EXCLUSIVE_RE = new RegExp(`(?:\\b(?:strictly\\s+)?(?:over|above|more\\s+than|greater\\s+than|higher\\s+than|exceed(?:s|ing)?)\\b|(?<![<>=])>(?!=))\\s*${PAY_CUR_PAT}?\\s*${PAY_NUM_PAT}${PAY_UNIT_PAT}?`, 'i')
const PAY_INCLUSIVE_RE = new RegExp(`(?:\\b(?:at\\s+least|minimum|min|no\\s+less\\s+than)\\b|>=)\\s*${PAY_CUR_PAT}?\\s*${PAY_NUM_PAT}${PAY_UNIT_PAT}?|${PAY_CUR_PAT}?\\s*${PAY_NUM_PAT}(?:\\s*\\+|\\s+or\\s+more\\b|\\s+(?:minimum|min)\\b)${PAY_UNIT_PAT}?`, 'i')

function matchNonDuration(text: string, re: RegExp): RegExpMatchArray | null {
  const m = text.match(re)
  if (!m || m.index === undefined) return null
  const after = text.slice(m.index + m[0].length)
  if (NON_PAY_AFTER_RE.test(after)) return null
  return m
}

function parsePayOperator(text: string): boolean | undefined {
  // Check inclusive first when explicit >=, at least, minimum, +, or "or more" is bound to the pay amount.
  if (matchNonDuration(text, PAY_INCLUSIVE_RE)) return false
  if (matchNonDuration(text, PAY_EXCLUSIVE_RE)) return true
  return undefined
}

function usesRemoteOrLocation(query?: string): boolean {
  if (!query) return false
  return /\bremote\b.{0,24}\bor\b|\bor\b.{0,24}\bremote\b/i.test(query)
}

function sanitizeModelFilters(raw: unknown): Partial<Filters> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const src = raw as Record<string, unknown>
  const out: Partial<Filters> = {}

  const stringList = (v: unknown): string[] | undefined => {
    if (!Array.isArray(v)) return undefined
    const cleaned = v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim())
    return cleaned.length > 0 ? cleaned : undefined
  }

  if (typeof src.query === 'string' && src.query.trim()) out.query = src.query.trim()
  const families = stringList(src.families)
  if (families) out.families = families.map(f => f.toLowerCase())
  const levels = stringList(src.levels)
  if (levels) out.levels = levels.map(l => l.toLowerCase())
  const employment = stringList(src.employment)
  if (employment) out.employment = employment.map(e => e.toLowerCase())
  const modes = stringList(src.modes)
  if (modes) out.modes = modes
  const locations = stringList(src.locations)
  if (locations) out.locations = locations
  if (typeof src.region === 'string' && src.region.trim()) out.region = normalizeRegionCode(src.region)
  if (typeof src.minPay === 'number' && Number.isFinite(src.minPay) && src.minPay >= 0) out.minPay = src.minPay
  // exclusivePay is parsed strictly in code and never accepted from model output.
  if (typeof src.currency === 'string') {
    const c = normalizeCurrency(src.currency)
    if (c) out.currency = c
  }
  if (typeof src.period === 'string') {
    const p = normalizePeriod(src.period)
    if (p) out.period = p
  }
  if (typeof src.term === 'string') {
    const t = normalizeTerm(src.term) ?? src.term.trim()
    if (t) out.term = t
  }
  const blocked = stringList(src.blocked)
  if (blocked) out.blocked = blocked
  if (typeof src.minScore === 'number' && Number.isFinite(src.minScore)) out.minScore = Math.max(0, Math.min(100, src.minScore))
  if (typeof src.maxDays === 'number' && Number.isFinite(src.maxDays) && src.maxDays >= 0) out.maxDays = src.maxDays
  if (typeof src.strict === 'boolean') out.strict = src.strict
  if (typeof src.allowUnknown === 'boolean') out.allowUnknown = src.allowUnknown
  return out
}

export async function resolveFilters(
  query: string,
  base: Filters,
  interpret: boolean,
  model?: Model,
): Promise<{ filters: Filters; clarifications: string[] }> {
  const effective: Filters = { ...base }
  const clarifications: string[] = []

  if (!interpret) {
    if (query.trim() && !effective.query) effective.query = query.trim()
    if (effective.strict === true && effective.allowUnknown === true) {
      effective.allowUnknown = false
      clarifications.push('Strict mode overrides allowUnknown: true; jobs missing required fields were excluded.')
    }
    if (effective.modes?.includes('Remote') && !effective.region) {
      clarifications.push('Remote region eligibility is not set; remote postings without a matching region filter may need review.')
    }
    if (effective.minPay !== undefined && !effective.currency) {
      clarifications.push('minPay is set without a currency; set currency to prevent cross-currency comparisons.')
    }
    if (effective.minPay !== undefined && !effective.period) {
      clarifications.push('minPay is set without a period; set period to avoid mixing hourly and annual pay.')
    }
    return { filters: effective, clarifications }
  }

  const parsed = parseQuery(query)
  clarifications.push(...parsed.clarifications)

  let modelPartial: Partial<Filters> = {}
  if (model && query.trim()) {
    try {
      const response = await model('search', { query, filters: { ...parsed.filters, ...base } })
      modelPartial = sanitizeModelFilters(response)
    } catch {
      modelPartial = {}
    }
  }

  // Merge priority: explicit caller `base` > rule-based `parsed.filters` > sanitized `modelPartial`.
  // The model can fill missing constraints, never remove or weaken explicit caller filters.
  // exclusivePay is strictly code-controlled and never taken from model output.
  delete modelPartial.exclusivePay
  const merged: Filters = { ...modelPartial, ...parsed.filters, ...base }
  // Explicit strict requests (filter `strict: true` or strict wording in query) override `allowUnknown: true` preferences.
  if (base.strict === true || parsed.filters.strict === true) {
    if (base.allowUnknown === true) {
      clarifications.push('Strict mode overrides allowUnknown: true; jobs missing required fields were excluded.')
    }
    merged.strict = true
    merged.allowUnknown = false
  }
  if (query.trim() && !merged.query) merged.query = query.trim()
  if (merged.currency) merged.currency = normalizeCurrency(merged.currency) ?? merged.currency
  if (merged.period) merged.period = normalizePeriod(merged.period) ?? merged.period
  if (merged.region) merged.region = normalizeRegionCode(merged.region) ?? merged.region
  if (merged.term) merged.term = normalizeTerm(merged.term) ?? merged.term

  return { filters: merged, clarifications }
}

function shouldAllowUnknown(filters: Filters): boolean {
  if (filters.strict === true) return false
  if (typeof filters.allowUnknown === 'boolean') return filters.allowUnknown
  if (filters.strict === false) return true
  return false
}

function locationMatches(jobLocation: string, target: string): boolean {
  const normLoc = jobLocation.toLowerCase()
  const normTarget = target.toLowerCase().trim()
  if (!normLoc || !normTarget) return false
  if (normLoc.includes(normTarget)) return true
  const entry = KNOWN_LOCATIONS.find(l => l.label.toLowerCase() === normTarget)
  if (entry) return entry.aliases.some(alias => normLoc.includes(alias))
  return false
}

export type EvaluationResult = {
  passed: boolean
  reasons: string[]
  unknownExcluded?: boolean
  unknownReason?: string
}

export function evaluateJob(job: Job, filters: Filters, nowMs: number = Date.now()): EvaluationResult {
  const reasons: string[] = []
  const allowUnknown = shouldAllowUnknown(filters)

  if (job.closed) {
    return { passed: false, reasons: ['Posting is closed'] }
  }

  // Blocked keywords / companies.
  if (filters.blocked?.length) {
    const haystack = `${job.company} ${job.title} ${job.location} ${job.description ?? ''}`.toLowerCase()
    for (const term of filters.blocked) {
      const needle = term.toLowerCase().trim()
      if (needle && haystack.includes(needle)) {
        return { passed: false, reasons: [`Matches blocked term: ${term}`] }
      }
    }
  }

  // Posting age (strictly distinct from term).
  if (filters.maxDays !== undefined && filters.maxDays >= 0) {
    if (!job.posted) {
      if (!allowUnknown) {
        return { passed: false, reasons: ['Posting date unknown'], unknownExcluded: true, unknownReason: 'posting date' }
      }
      reasons.push('Posting date unlisted (included via inclusive policy)')
    } else {
      const postedMs = Date.parse(job.posted)
      if (Number.isNaN(postedMs)) {
        if (!allowUnknown) {
          return { passed: false, reasons: ['Posting date invalid'], unknownExcluded: true, unknownReason: 'posting date' }
        }
        reasons.push('Posting date invalid (included via inclusive policy)')
      } else {
        const ageDays = (nowMs - postedMs) / DAY_MS
        if (ageDays > filters.maxDays) {
          return { passed: false, reasons: [`Posted ${Math.floor(ageDays)}d ago (> ${filters.maxDays}d)`] }
        }
        reasons.push(`Posted ${Math.max(0, Math.floor(ageDays))}d ago`)
      }
    }
  }

  // Term (strictly distinct from posting date).
  if (filters.term) {
    const wantTerm = normalizeTerm(filters.term) ?? filters.term.trim()
    if (!job.term) {
      if (!allowUnknown) {
        return { passed: false, reasons: ['Term unknown'], unknownExcluded: true, unknownReason: 'term' }
      }
      reasons.push('Term unlisted (included via inclusive policy)')
    } else {
      const haveTerm = normalizeTerm(job.term) ?? job.term.trim()
      if (normalizeToken(haveTerm) !== normalizeToken(wantTerm)) {
        return { passed: false, reasons: [`Term mismatch: ${job.term} vs ${wantTerm}`] }
      }
      reasons.push(`Term: ${haveTerm}`)
    }
  }

  // Employment type.
  if (filters.employment?.length) {
    const wanted = new Set(filters.employment.map(e => normalizeToken(e)))
    if (!job.employment) {
      if (!allowUnknown) {
        return { passed: false, reasons: ['Employment type unknown'], unknownExcluded: true, unknownReason: 'employment type' }
      }
      reasons.push('Employment type unlisted (included via inclusive policy)')
    } else {
      const actual = normalizeToken(job.employment)
      if (!wanted.has(actual)) {
        return { passed: false, reasons: [`Employment mismatch: ${job.employment}`] }
      }
      reasons.push(`Employment: ${job.employment}`)
    }
  }

  // Level.
  if (filters.levels?.length) {
    const wanted = new Set(filters.levels.map(l => normalizeToken(l)))
    if (!job.level) {
      if (!allowUnknown) {
        return { passed: false, reasons: ['Level unknown'], unknownExcluded: true, unknownReason: 'level' }
      }
      reasons.push('Level unlisted (included via inclusive policy)')
    } else {
      const actual = normalizeToken(job.level)
      if (!wanted.has(actual)) {
        return { passed: false, reasons: [`Level mismatch: ${job.level}`] }
      }
      reasons.push(`Level: ${job.level}`)
    }
  }

  // Role family.
  if (filters.families?.length) {
    const jobFamilies = detectFamilies(job)
    const wanted = filters.families.map(f => normalizeToken(f))
    if (jobFamilies.length === 0) {
      if (!allowUnknown) {
        return { passed: false, reasons: ['Role family unknown'], unknownExcluded: true, unknownReason: 'role family' }
      }
      reasons.push('Role family unclear (included via inclusive policy)')
    } else {
      const matched = jobFamilies.filter(f => wanted.includes(normalizeToken(f)))
      if (matched.length === 0) {
        return { passed: false, reasons: [`Role family mismatch: ${jobFamilies.join(', ')}`] }
      }
      reasons.push(`Role family: ${matched.join(', ')}`)
    }
  }

  // Mode, location, and remote regional eligibility.
  const hasModes = Boolean(filters.modes?.length)
  const hasLocations = Boolean(filters.locations?.length)
  const isRemoteOrLoc = hasModes && hasLocations &&
    filters.modes!.some(m => normalizeToken(m) === 'remote') &&
    usesRemoteOrLocation(filters.query)

  const checkRemoteEligibility = (): { ok: boolean; reason?: string; unknown?: boolean } => {
    if (!filters.region) return { ok: true, reason: 'Mode: Remote' }
    const eligibility = extractRegionEligibility(job)
    const result = jobMatchesRegion(eligibility, filters.region)
    if (result === 'match') {
      return { ok: true, reason: `Mode: Remote (${filters.region} eligible)` }
    }
    if (result === 'mismatch') {
      return { ok: false, reason: `Remote region mismatch: ${job.location}` }
    }
    if (!allowUnknown) {
      return { ok: false, reason: 'Remote region eligibility unknown', unknown: true }
    }
    return { ok: true, reason: 'Mode: Remote (region unspecified; included via inclusive policy)' }
  }

  if (isRemoteOrLoc) {
    const modeIsRemote = normalizeToken(job.mode ?? '') === 'remote'
    const matchedLoc = filters.locations!.find(loc => locationMatches(job.location, loc))
    const remoteCheck = modeIsRemote ? checkRemoteEligibility() : { ok: false, unknown: false, reason: undefined }

    if (remoteCheck.ok) {
      if (remoteCheck.reason) reasons.push(remoteCheck.reason)
    } else if (matchedLoc) {
      reasons.push(`Location: ${job.location}`)
    } else if (remoteCheck.unknown) {
      return { passed: false, reasons: [remoteCheck.reason!], unknownExcluded: true, unknownReason: 'remote region eligibility' }
    } else {
      return { passed: false, reasons: [remoteCheck.reason ?? 'Neither eligible Remote nor in requested location'] }
    }
  } else {
    if (hasModes) {
      const wantedModes = new Set(filters.modes!.map(m => normalizeToken(m)))
      if (!job.mode) {
        if (!allowUnknown) {
          return { passed: false, reasons: ['Work mode unknown'], unknownExcluded: true, unknownReason: 'work mode' }
        }
        reasons.push('Work mode unlisted (included via inclusive policy)')
      } else {
        const jobMode = normalizeToken(job.mode)
        if (!wantedModes.has(jobMode)) {
          return { passed: false, reasons: [`Mode mismatch: ${job.mode}`] }
        }
        if (jobMode === 'remote') {
          const remoteCheck = checkRemoteEligibility()
          if (!remoteCheck.ok) {
            return {
              passed: false,
              reasons: [remoteCheck.reason!],
              unknownExcluded: remoteCheck.unknown,
              unknownReason: remoteCheck.unknown ? 'remote region eligibility' : undefined,
            }
          }
          if (remoteCheck.reason) reasons.push(remoteCheck.reason)
        } else {
          reasons.push(`Mode: ${job.mode}`)
        }
      }
    }

    if (hasLocations) {
      const matchedLoc = filters.locations!.find(loc => locationMatches(job.location, loc))
      if (!matchedLoc) {
        if (!job.location || normalizeToken(job.location) === 'unspecified') {
          if (!allowUnknown) {
            return { passed: false, reasons: ['Location unknown'], unknownExcluded: true, unknownReason: 'location' }
          }
          reasons.push('Location unlisted (included via inclusive policy)')
        } else {
          return { passed: false, reasons: [`Location mismatch: ${job.location}`] }
        }
      } else {
        reasons.push(`Location: ${job.location}`)
      }
    }

    if (!hasModes && !hasLocations && filters.region) {
      const eligibility = extractRegionEligibility(job)
      const result = jobMatchesRegion(eligibility, filters.region)
      if (result === 'mismatch') {
        return { passed: false, reasons: [`Region mismatch: ${job.location}`] }
      }
      if (result === 'unknown') {
        if (!allowUnknown) {
          return { passed: false, reasons: ['Region eligibility unknown'], unknownExcluded: true, unknownReason: 'region eligibility' }
        }
        reasons.push('Region unspecified (included via inclusive policy)')
      } else {
        reasons.push(`Region: ${filters.region} eligible`)
      }
    }
  }

  // Pay, currency, and period enforcement.
  const hasPayConstraint = filters.minPay !== undefined || Boolean(filters.currency) || Boolean(filters.period)
  if (hasPayConstraint) {
    if (filters.currency) {
      const wantCur = normalizeCurrency(filters.currency) ?? filters.currency.toUpperCase()
      if (!job.currency) {
        if (!allowUnknown) {
          return { passed: false, reasons: ['Pay currency unknown'], unknownExcluded: true, unknownReason: 'pay currency' }
        }
        reasons.push('Pay currency unlisted (included via inclusive policy)')
      } else if (job.currency.toUpperCase() !== wantCur) {
        return { passed: false, reasons: [`Currency mismatch: ${job.currency} vs ${wantCur}`] }
      }
    }

    if (filters.period) {
      const wantPer = normalizePeriod(filters.period) ?? filters.period.toLowerCase()
      if (!job.period) {
        if (!allowUnknown) {
          return { passed: false, reasons: ['Pay period unknown'], unknownExcluded: true, unknownReason: 'pay period' }
        }
        reasons.push('Pay period unlisted (included via inclusive policy)')
      } else if (job.period.toLowerCase() !== wantPer) {
        return { passed: false, reasons: [`Pay period mismatch: ${job.period} vs ${wantPer}`] }
      }
    }

    if (filters.minPay !== undefined) {
      if (job.pay === undefined || !Number.isFinite(job.pay)) {
        if (!allowUnknown) {
          return { passed: false, reasons: ['Pay amount unknown'], unknownExcluded: true, unknownReason: 'pay' }
        }
        reasons.push('Pay unlisted (included via inclusive policy)')
      } else {
        const exclusive = filters.exclusivePay === true
        const failsMinPay = exclusive ? job.pay <= filters.minPay : job.pay < filters.minPay
        if (failsMinPay) {
          const opText = exclusive ? 'not over' : 'below minimum'
          return { passed: false, reasons: [`Pay ${job.pay} ${opText} ${filters.minPay}`] }
        }
        const cur = job.currency ? `${job.currency} ` : ''
        const per = job.period ? `/${job.period}` : ''
        const cmp = exclusive ? '>' : '>='
        reasons.push(`Pay: ${cur}${job.pay}${per} (${cmp} ${filters.minPay})`)
      }
    }
  }

  return { passed: true, reasons }
}

function queryTokens(query: string): string[] {
  return [...new Set(
    normalizeToken(query)
      .split(' ')
      .filter(tok => tok.length >= 2 && !STOPWORDS.has(tok) && !/^\d+$/.test(tok)),
  )]
}

export function keywordScore(job: Job, query: string, filters: Filters): { score: number; evidence: string[] } {
  const titleLower = job.title.toLowerCase()
  const descLower = (job.description ?? '').toLowerCase()
  const tokens = queryTokens(query)
  const evidence: string[] = []

  let score = 40
  const matchedTitle: string[] = []
  const matchedDesc: string[] = []
  for (const tok of tokens) {
    if (titleLower.includes(tok)) matchedTitle.push(tok)
    else if (descLower.includes(tok)) matchedDesc.push(tok)
  }

  if (tokens.length > 0) {
    const weighted = (matchedTitle.length * 1.5 + matchedDesc.length * 0.7) / tokens.length
    score += Math.min(40, Math.round(weighted * 35))
  } else {
    score = 55
  }

  if (matchedTitle.length > 0) evidence.push(`Title matches: ${matchedTitle.slice(0, 5).join(', ')}`)
  if (matchedDesc.length > 0) evidence.push(`Skills/keywords: ${matchedDesc.slice(0, 5).join(', ')}`)

  // Related role family / skill cluster boost.
  const jobFamilies = detectFamilies(job)
  const targetFamilies = filters.families?.length ? filters.families : []
  const relatedHits = jobFamilies.filter(f => targetFamilies.includes(f))
  if (relatedHits.length > 0) {
    score += 12
    const sampleSkills = relatedHits
      .flatMap(f => FAMILY_KEYWORDS[f] ?? [])
      .filter(kw => `${titleLower} ${descLower}`.includes(kw))
      .slice(0, 4)
    if (sampleSkills.length > 0 && matchedTitle.length === 0) {
      evidence.push(`Related role/skills (${relatedHits.join(', ')}): ${sampleSkills.join(', ')}`)
    }
  }

  // Slight boost for complete structured metadata.
  if (job.pay !== undefined && job.currency && job.period) score += 5
  if (job.posted) score += 3

  return { score: Math.max(0, Math.min(100, score)), evidence }
}

const FIT_SCORES_BUCKET = 'fit_scores'

export type FitScoreProvenance = 'semantic' | 'keyword'

export type FitScoreEntry = {
  version: 1
  key: string
  jobId: string
  score: number
  provenance: FitScoreProvenance
  provider: string
  model: string
  updatedAt: string
}

export type FitScoreResult = {
  score: number
  provenance: FitScoreProvenance
  reason: string
  evidence: string[]
  cached: boolean
}

export type RankOptions = {
  db?: DB
  env?: Record<string, string | undefined>
}

export function effectiveSearchQuery(query: string, filters: Filters): string {
  return query.trim() || filters.query?.trim() || ''
}

function normalizeStringList(values?: string[]): string[] {
  if (!values?.length) return []
  return [...new Set(values.map(v => normalizeToken(v)).filter(Boolean))].sort()
}

function providerIdentity(cfg: Settings, env: Record<string, string | undefined> = process.env): { provider: string; model: string } {
  const provider = cfg.provider === 'openai' || cfg.provider === 'gemini' ? cfg.provider : 'mock'
  const rawModel = provider === 'openai'
    ? env.OPENAI_MODEL?.trim()
    : provider === 'gemini'
      ? env.GEMINI_MODEL?.trim()
      : ''
  return { provider, model: rawModel || 'default' }
}

function profileFingerprint(db: DB): { id: string; text: string }[] {
  const prof = get<Profile>(db, 'profile', 'current', { facts: [], answers: {}, files: [] })
  return (prof.facts ?? [])
    .filter(f => f && f.verified && !f.conflict && typeof f.text === 'string' && f.text.trim().length > 0)
    .map(f => ({ id: String(f.id), text: f.text.trim().replace(/\s+/g, ' ') }))
    .sort((a, b) => a.id.localeCompare(b.id) || a.text.localeCompare(b.text))
}

function computeFitScoreKey(
  identity: { provider: string; model: string },
  effectiveQuery: string,
  filters: Filters,
  profileFacts: { id: string; text: string }[],
  job: Job,
): string {
  const payload = {
    v: 1,
    provider: identity.provider,
    model: identity.model,
    query: effectiveQuery,
    families: normalizeStringList(filters.families),
    profile: profileFacts,
    job: {
      id: job.id,
      title: job.title,
      company: job.company,
      location: job.location,
      mode: job.mode ?? null,
      term: job.term ?? null,
      employment: job.employment ?? null,
      level: job.level ?? null,
      pay: job.pay ?? null,
      currency: job.currency ?? null,
      period: job.period ?? null,
      posted: job.posted ?? null,
      description: job.description ?? null,
    },
  }
  return `fit-${createHash('sha256').update(JSON.stringify(payload)).digest('hex')}`
}

export function fitScoreCacheKey(
  db: DB,
  job: Job,
  query: string,
  filters: Filters,
  env?: Record<string, string | undefined>,
): string {
  return computeFitScoreKey(
    providerIdentity(settings(db), env),
    effectiveSearchQuery(query, filters),
    filters,
    profileFingerprint(db),
    job,
  )
}

function readFitScore(db: DB, key: string, jobId: string): FitScoreEntry | null {
  try {
    const entry = get<FitScoreEntry | null>(db, FIT_SCORES_BUCKET, key, null)
    if (!entry || entry.version !== 1 || entry.key !== key || entry.jobId !== jobId) return null
    if (typeof entry.score !== 'number' || !Number.isFinite(entry.score)) return null
    if (entry.provenance !== 'semantic' && entry.provenance !== 'keyword') return null
    return {
      ...entry,
      score: Math.max(0, Math.min(100, Math.round(entry.score))),
    }
  } catch {
    return null
  }
}

function writeFitScore(
  db: DB,
  key: string,
  jobId: string,
  score: number,
  provenance: FitScoreProvenance,
  identity: { provider: string; model: string },
): void {
  const entry: FitScoreEntry = {
    version: 1,
    key,
    jobId,
    score: Math.max(0, Math.min(100, Math.round(score))),
    provenance,
    provider: identity.provider,
    model: identity.model,
    updatedAt: new Date().toISOString(),
  }
  put(db, FIT_SCORES_BUCKET, key, entry)
}

async function fetchModelScores(
  model: Model,
  effectiveQuery: string,
  jobs: Job[],
): Promise<Record<string, number> | null> {
  if (jobs.length === 0) return {}
  try {
    const response = await model('rank', {
      query: effectiveQuery,
      jobs: jobs.map(j => ({
        id: j.id,
        title: j.title,
        company: j.company,
        location: j.location,
        mode: j.mode,
        term: j.term,
        employment: j.employment,
        level: j.level,
        description: j.description?.slice(0, 1200),
      })),
    })
    if (response && typeof response === 'object' && 'scores' in response) {
      const rawScores = (response as { scores?: unknown }).scores
      if (rawScores && typeof rawScores === 'object' && !Array.isArray(rawScores)) {
        const valid: Record<string, number> = {}
        for (const [id, val] of Object.entries(rawScores as Record<string, unknown>)) {
          if (typeof val === 'number' && Number.isFinite(val)) {
            valid[id] = Math.max(0, Math.min(100, Math.round(val)))
          }
        }
        return valid
      }
    }
  } catch {
    return null
  }
  return null
}

function formatScoreReason(score: number, provenance: FitScoreProvenance): string {
  return provenance === 'semantic'
    ? `Semantic rank: ${score}/100 (model)`
    : `Keyword rank: ${score}/100`
}

async function resolveFitScores(
  jobs: Job[],
  query: string,
  filters: Filters,
  model?: Model,
  opts?: RankOptions,
): Promise<Map<string, FitScoreResult>> {
  const results = new Map<string, FitScoreResult>()
  if (jobs.length === 0) return results

  const effectiveQuery = effectiveSearchQuery(query, filters)
  const db = opts?.db
  const identity = db ? providerIdentity(settings(db), opts?.env) : null
  const profileFacts = db ? profileFingerprint(db) : null

  const cacheKeys = new Map<string, string>()
  const cachedById = new Map<string, FitScoreEntry>()
  for (const job of jobs) {
    if (db && identity && profileFacts) {
      const key = computeFitScoreKey(identity, effectiveQuery, filters, profileFacts, job)
      cacheKeys.set(job.id, key)
      const hit = readFitScore(db, key, job.id)
      if (hit && hit.provenance === 'semantic') {
        cachedById.set(job.id, hit)
      }
    }
  }

  let freshScores: Record<string, number> | null = null
  const jobsToRank = jobs.filter(j => !cachedById.has(j.id))

  if (jobsToRank.length > 0 && typeof model === 'function') {
    freshScores = await fetchModelScores(model, effectiveQuery, jobsToRank)
    if (freshScores && db && identity) {
      for (const job of jobsToRank) {
        if (!Object.prototype.hasOwnProperty.call(freshScores, job.id)) continue
        const key = cacheKeys.get(job.id)
        if (key) writeFitScore(db, key, job.id, freshScores[job.id], 'semantic', identity)
      }
    }
  }

  for (const job of jobs) {
    const fallback = keywordScore(job, effectiveQuery, filters)
    const freshScore = freshScores && Object.prototype.hasOwnProperty.call(freshScores, job.id)
      ? freshScores[job.id]
      : undefined
    const cached = cachedById.get(job.id)

    let score: number
    let provenance: FitScoreProvenance
    let fromCache = false
    if (freshScore !== undefined) {
      score = freshScore
      provenance = 'semantic'
    } else if (cached) {
      score = cached.score
      provenance = cached.provenance
      fromCache = true
    } else {
      score = fallback.score
      provenance = 'keyword'
    }

    results.set(job.id, {
      score,
      provenance,
      reason: formatScoreReason(score, provenance),
      evidence: fallback.evidence,
      cached: fromCache,
    })
  }

  return results
}

export async function fitScore(
  db: DB,
  job: Job,
  query: string,
  filters: Filters,
  opts?: { model?: Model; env?: Record<string, string | undefined> },
): Promise<FitScoreResult> {
  const map = await resolveFitScores([job], query, filters, opts?.model, {
    db,
    env: opts?.env,
  })
  return map.get(job.id)!
}

export async function rankJobs(
  jobs: Job[],
  reasonsById: Map<string, string[]>,
  query: string,
  filters: Filters,
  model?: Model,
  opts?: RankOptions,
): Promise<Job[]> {
  if (jobs.length === 0) return []

  const scores = await resolveFitScores(jobs, query, filters, model, opts)

  const ranked = jobs.map(job => {
    const fit = scores.get(job.id)!
    const reasons = [...(reasonsById.get(job.id) ?? []), fit.reason, ...fit.evidence]
    return {
      ...job,
      score: fit.score,
      reasons: [...new Set(reasons)],
    }
  })

  const minScore = filters.minScore
  const filtered = minScore !== undefined ? ranked.filter(j => (j.score ?? 0) >= minScore) : ranked

  filtered.sort((a, b) => {
    const scoreDiff = (b.score ?? 0) - (a.score ?? 0)
    if (scoreDiff !== 0) return scoreDiff
    const dateA = a.posted ? Date.parse(a.posted) : 0
    const dateB = b.posted ? Date.parse(b.posted) : 0
    if (dateB !== dateA) return dateB - dateA
    return a.id.localeCompare(b.id)
  })

  return filtered
}
