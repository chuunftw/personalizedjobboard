import { createHash } from 'node:crypto'
import { load } from 'cheerio'
import type { Job } from '../core/types'
import { extractAtsCanonicalKey, normalizeUrl } from './safety'

export type DiscoveryMeta = {
  id: string
  firstSeen: string
  lastSeen: string
  seenCount: number
  sources: string[]
  feedUrls: string[]
  closedByFeed?: boolean
  closedAt?: string
}

export type PayInfo = {
  pay?: number
  currency?: string
  period?: string
}

export const FAMILY_KEYWORDS: Record<string, string[]> = {
  software: [
    'software',
    'swe',
    'sde',
    'developer',
    'backend',
    'back-end',
    'frontend',
    'front-end',
    'full-stack',
    'fullstack',
    'full stack',
    'systems',
    'platform',
    'web engineer',
    'mobile',
    'ios',
    'android',
    'application engineer',
    'api',
    'distributed',
    'typescript',
    'javascript',
    'python',
    'java',
    'golang',
    'rust',
    'c++',
    'react',
    'node.js',
  ],
  data: [
    'data engineer',
    'data science',
    'data scientist',
    'data analyst',
    'analytics',
    'business intelligence',
    'bi engineer',
    'etl',
    'sql',
    'warehouse',
    'dbt',
    'airflow',
    'spark',
  ],
  ml: [
    'machine learning',
    'ml engineer',
    'ai engineer',
    'deep learning',
    'nlp',
    'llm',
    'computer vision',
    'pytorch',
    'tensorflow',
    'research scientist',
    'applied scientist',
  ],
  devops: [
    'devops',
    'sre',
    'site reliability',
    'infrastructure',
    'cloud engineer',
    'kubernetes',
    'docker',
    'terraform',
    'ci/cd',
    'observability',
  ],
  security: [
    'security',
    'appsec',
    'infosec',
    'cybersecurity',
    'vulnerability',
    'penetration',
    'iam',
    'threat',
  ],
  product: [
    'product manager',
    'product management',
    'technical product',
    'associate product',
    'product analyst',
  ],
  design: [
    'product designer',
    'ux designer',
    'ui designer',
    'interaction designer',
    'user research',
    'ux researcher',
    'visual designer',
    'figma',
  ],
}

export const REGION_ALIASES: Record<string, string[]> = {
  US: ['us', 'u.s.', 'u.s', 'usa', 'u.s.a.', 'united states', 'america'],
  CA: ['ca', 'canada', 'canadian'],
  UK: ['uk', 'u.k.', 'united kingdom', 'britain', 'great britain', 'england', 'scotland', 'wales'],
  EU: ['eu', 'europe', 'european union', 'eea'],
  EMEA: ['emea', 'europe', 'middle east', 'africa'],
  NA: ['north america', 'na', 'us/canada', 'us & canada', 'usa/canada', 'canada/us'],
  APAC: ['apac', 'asia pacific', 'asia-pacific', 'asia'],
  AU: ['au', 'australia', 'australian'],
  GLOBAL: ['global', 'worldwide', 'anywhere', 'international', 'all countries', 'any location'],
}

const US_STATE_CODES = new Set([
  'al', 'ak', 'az', 'ar', 'ca', 'co', 'ct', 'de', 'fl', 'ga',
  'hi', 'id', 'il', 'in', 'ia', 'ks', 'ky', 'la', 'me', 'md',
  'ma', 'mi', 'mn', 'ms', 'mo', 'mt', 'ne', 'nv', 'nh', 'nj',
  'nm', 'ny', 'nc', 'nd', 'oh', 'ok', 'or', 'pa', 'ri', 'sc',
  'sd', 'tn', 'tx', 'ut', 'vt', 'va', 'wa', 'wv', 'wi', 'wy', 'dc',
])

const US_LOCATION_HINTS = [
  'new york', 'nyc', 'manhattan', 'brooklyn', 'san francisco', 'sf bay', 'bay area',
  'seattle', 'boston', 'austin', 'chicago', 'los angeles', 'atlanta', 'denver',
  'miami', 'portland', 'san diego', 'san jose', 'palo alto', 'mountain view',
  'menlo park', 'redmond', 'bellevue', 'washington, dc', 'washington dc',
  'philadelphia', 'pittsburgh', 'detroit', 'minneapolis', 'raleigh', 'dallas',
  'houston', 'phoenix', 'salt lake', 'boulder', 'cambridge, ma', 'united states',
  'usa', 'u.s.',
]

const CA_LOCATION_HINTS = [
  'canada', 'toronto', 'vancouver', 'montreal', 'montréal', 'ottawa',
  'waterloo', 'calgary', 'edmonton', 'winnipeg', 'halifax', 'quebec',
  ', on', ', bc', ', ab', ', qc',
]

const UK_LOCATION_HINTS = ['united kingdom', 'london', 'manchester', 'edinburgh', 'bristol', 'cambridge, uk', 'oxford, uk', ', uk', 'england', 'scotland']

const EU_LOCATION_HINTS = [
  'germany', 'berlin', 'munich', 'frankfurt', 'france', 'paris', 'netherlands',
  'amsterdam', 'spain', 'madrid', 'barcelona', 'ireland', 'dublin', 'sweden',
  'stockholm', 'poland', 'warsaw', 'italy', 'milan', 'portugal', 'lisbon',
  'belgium', 'brussels', 'austria', 'vienna', 'denmark', 'copenhagen', 'finland',
  'helsinki', 'europe', 'eu ', '(eu)', 'emea',
]

const AU_LOCATION_HINTS = ['australia', 'sydney', 'melbourne', 'brisbane', 'perth', ', nsw', ', vic']

const CLOSED_PHRASES = [
  'this job is no longer available',
  'no longer accepting applications',
  'this position has been filled',
  'position has been closed',
  'applications are closed',
  'job posting has expired',
  'this listing has expired',
  'this role is closed',
  'job is closed',
]

const SOURCE_AUTHORITY: Record<string, number> = {
  greenhouse: 4,
  lever: 4,
  ashby: 4,
  paste: 2,
  linkedin: 1,
  indeed: 1,
  email: 1,
  fixture: 3,
}

export function cleanHtmlToText(input?: string): string {
  if (!input) return ''
  let text = input
  // Greenhouse often double-encodes HTML tags as entities.
  if (/&lt;[a-z/]/i.test(text)) {
    text = load(`<div>${text}</div>`).text()
  }
  const $ = load(text)
  $('script, style, noscript').remove()
  return $.text().replace(/\s+/g, ' ').trim()
}

export function toIsoDate(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value
    const d = new Date(ms)
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
  }
  if (typeof value === 'string' && value.trim()) {
    const d = new Date(value.trim())
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
  }
  return undefined
}

export function normalizeSlugName(slug: string): string {
  return slug
    .replace(/[-_]+/g, ' ')
    .trim()
    .replace(/\b\w/g, c => c.toUpperCase())
}

export function normalizeToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

export function normalizePeriod(raw?: string): string | undefined {
  if (!raw) return undefined
  const s = raw.toLowerCase().trim()
  if (/(?:per[-_\s]?hour|hourly|\bhour\b|\bhr\b|\bhrs\b|\/h\b|an hour|1 hour)/.test(s)) return 'hour'
  if (/(?:per[-_\s]?year|yearly|annual|annually|\byear\b|\byr\b|\byrs\b|1 year)/.test(s)) return 'year'
  if (/(?:per[-_\s]?month|monthly|\bmonth\b|\bmo\b|1 month)/.test(s)) return 'month'
  if (/(?:per[-_\s]?week|weekly|\bweek\b|\bwk\b|1 week)/.test(s)) return 'week'
  return undefined
}

export function normalizeCurrency(raw?: string): string | undefined {
  if (!raw) return undefined
  const s = raw.toUpperCase().trim()
  if (s === 'USD' || s === 'US$' || s === 'US') return 'USD'
  if (s === 'CAD' || s === 'CA$' || s === 'C$') return 'CAD'
  if (s === 'EUR' || s === '€' || s === 'EURO') return 'EUR'
  if (s === 'GBP' || s === '£') return 'GBP'
  if (s === 'AUD' || s === 'AU$' || s === 'A$') return 'AUD'
  if (s === 'CHF' || s === 'JPY' || s === 'SGD' || s === 'INR' || s === 'NZD') return s
  return undefined
}

export function normalizeRegionCode(raw?: string): string | undefined {
  if (!raw) return undefined
  const lower = raw.toLowerCase().trim()
  for (const [code, aliases] of Object.entries(REGION_ALIASES)) {
    if (code.toLowerCase() === lower || aliases.includes(lower)) return code
  }
  return raw.toUpperCase().trim()
}

export function normalizeTerm(raw?: string): string | undefined {
  if (!raw) return undefined
  const m1 = raw.match(/\b(spring|summer|fall|autumn|winter)\s*(20\d{2})\b/i)
  if (m1) {
    const season = m1[1].toLowerCase() === 'autumn' ? 'Fall' : m1[1][0].toUpperCase() + m1[1].slice(1).toLowerCase()
    return `${season} ${m1[2]}`
  }
  const m2 = raw.match(/\b(20\d{2})\s*(spring|summer|fall|autumn|winter)\b/i)
  if (m2) {
    const season = m2[2].toLowerCase() === 'autumn' ? 'Fall' : m2[2][0].toUpperCase() + m2[2].slice(1).toLowerCase()
    return `${season} ${m2[1]}`
  }
  return undefined
}

/**
 * Extracts explicit term from job text only. Never derives term from posting date.
 */
export function extractTerm(title?: string, location?: string, description?: string): string | undefined {
  return normalizeTerm(title) ?? normalizeTerm(location) ?? normalizeTerm(description)
}

export function extractEmployment(title?: string, description?: string, explicit?: string): string | undefined {
  const source = `${explicit ?? ''} ${title ?? ''}`.toLowerCase()
  if (/\bco-?op\b/.test(source)) return 'co-op'
  if (/\bintern(?:ship)?s?\b/.test(source)) return 'internship'
  if (/\bpart[\s-]?time\b/.test(source)) return 'part-time'
  if (/\b(?:contract|contractor|temporary|temp)\b/.test(source)) return 'contract'
  if (/\bfull[\s-]?time\b|\bfte\b/.test(source)) return 'full-time'

  const desc = (description ?? '').toLowerCase()
  if (/\bco-?op\b/.test(desc)) return 'co-op'
  if (/\b(?:this|our|the)\s+(?:summer\s+20\d{2}\s+|fall\s+20\d{2}\s+)?intern(?:ship)?\b|\binternship\s+program\b/.test(desc)) return 'internship'
  if (/\bpart[\s-]?time\b/.test(desc)) return 'part-time'
  if (/\bfull[\s-]?time\b/.test(desc)) return 'full-time'
  return undefined
}

export function extractLevel(title?: string, description?: string, employment?: string): string | undefined {
  const t = (title ?? '').toLowerCase()
  if (employment === 'internship' || employment === 'co-op' || /\bintern(?:ship)?\b|\bco-?op\b/.test(t)) return 'intern'
  if (/\b(?:staff|principal|distinguished|fellow)\b/.test(t)) return 'staff'
  if (/\b(?:lead|engineering manager|tech lead|head of)\b/.test(t)) return 'lead'
  if (/\b(?:senior|sr\.?|iii|iv)\b/.test(t)) return 'senior'
  if (/\b(?:junior|jr\.?|entry[\s-]?level|new grad|new graduate|university grad|associate)\b/.test(t)) return 'entry'
  const d = (description ?? '').toLowerCase()
  if (/\b(?:new grad|entry[\s-]?level|0[-–]2 years)\b/.test(d)) return 'entry'
  return undefined
}

export function extractMode(title?: string, location?: string, description?: string, explicit?: string): string | undefined {
  const primary = `${explicit ?? ''} ${title ?? ''} ${location ?? ''}`.toLowerCase()
  if (/\b(?:not remote|no remote|in-?person only|on-?site only|in-?office only)\b/.test(primary)) return 'On-site'
  if (/\bhybrid\b/.test(primary)) return 'Hybrid'
  if (/\b(?:remote|work from home|wfh|distributed|anywhere)\b/.test(primary)) return 'Remote'
  if (/\b(?:on-?site|onsite|in-?office|in-?person)\b/.test(primary)) return 'On-site'

  const desc = (description ?? '').toLowerCase()
  if (/\b(?:not\s+(?:a\s+)?remote|no remote|never\s+(?:a\s+)?remote|non-remote|remote work (?:is )?not|on-?site only|in-?office only|5 days (?:a week )?in (?:the )?office)\b/.test(desc)) return 'On-site'
  if (/\bhybrid\b/.test(desc)) return 'Hybrid'
  if (/\b(?:fully remote|100% remote|remote[- ]first|work remotely|work from home)\b|\bremote\s+(?:(?:test|qa)\s+)?(?:position|role)\b(?!\s+(?:is\s+)?(?:not\s+(?:available|offered|permitted|allowed|possible|supported|an?\s+option)|unavailable)\b)|\bremote\s*[-–(]|·\s*remote\b/.test(desc)) return 'Remote'
  if (/\b(?:on-?site|onsite|in-?office)\b/.test(desc)) return 'On-site'
  return undefined
}

function inferCountryFromLocation(location?: string): string | undefined {
  if (!location) return undefined
  const lower = ` ${location.toLowerCase()} `
  if (CA_LOCATION_HINTS.some(h => lower.includes(h))) return 'CA'
  if (UK_LOCATION_HINTS.some(h => lower.includes(h))) return 'UK'
  if (AU_LOCATION_HINTS.some(h => lower.includes(h))) return 'AU'
  if (EU_LOCATION_HINTS.some(h => lower.includes(h))) return 'EU'
  if (US_LOCATION_HINTS.some(h => lower.includes(h))) return 'US'
  const stateMatch = lower.match(/,\s*([a-z]{2})(?:\b|\s|,)/)
  if (stateMatch) {
    const code = stateMatch[1].toLowerCase()
    if (code === 'on' || code === 'bc' || code === 'ab' || code === 'qc') return 'CA'
    if (code === 'uk') return 'UK'
    if (US_STATE_CODES.has(code)) return 'US'
  }
  return undefined
}

function parseAmount(raw: string, hasK: boolean): number | undefined {
  const num = Number(raw.replace(/,/g, ''))
  if (!Number.isFinite(num) || num <= 0) return undefined
  return hasK ? num * 1000 : num
}

export function extractPay(text?: string, location?: string): PayInfo {
  if (!text) return {}

  // Avoid claiming "up to $X" as guaranteed minimum pay.
  const sanitized = text.replace(/\bup to\s+(?:ca\$|au\$|us\$|c\$|a\$|cad|usd|eur|gbp|aud|[$€£])?\s*[\d,.]+k?(?:\s*(?:\/|per|an|a)\s*(?:hour|hr|year|yr|month|mo|week|wk))?/gi, ' ')

  const currencyPat = '(CA\\$|AU\\$|US\\$|C\\$|A\\$|\\bCAD\\b|\\bUSD\\b|\\bEUR\\b|\\bGBP\\b|\\bAUD\\b|[$€£])'
  const amountPat = '(\\d{1,3}(?:,\\d{3})+(?:\\.\\d{1,2})?|\\d+(?:\\.\\d{1,2})?)(k)?'
  const periodPat = '(?:\\s*(?:\\/|per\\s+|an\\s+|a\\s+|-)\\s*(hour|hr|hrs|hourly|year|yr|yrs|yearly|annual|annually|month|mo|monthly|week|wk|weekly)\\b|\\s+(hourly|annually|yearly|monthly|weekly)\\b)'

  // Match currency + amount (+ optional range) + optional period.
  const re = new RegExp(
    `${currencyPat}?\\s*${amountPat}(?:\\s*(?:[-–—]|to)\\s*${currencyPat}?\\s*${amountPat})?${periodPat}?`,
    'gi',
  )

  let best: PayInfo = {}
  let bestScore = 0
  const country = inferCountryFromLocation(location)

  for (const match of sanitized.matchAll(re)) {
    const rawCur1 = match[1]
    const amt1 = match[2]
    const k1 = Boolean(match[3])
    const rawCur2 = match[4]
    const amt2 = match[5]
    const k2 = Boolean(match[6])
    const rawPer = match[7] ?? match[8]

    // Must have either a currency marker or a pay period to avoid matching random numbers like "2027".
    if (!rawCur1 && !rawCur2 && !rawPer) continue
    // Ignore bare years like "2027" with no currency/period.
    const val1 = parseAmount(amt1, k1)
    if (!val1) continue
    if (!rawCur1 && !rawPer && val1 >= 1990 && val1 <= 2100) continue
    // Require at least one strong compensation signal: explicit period or currency symbol/code with plausible magnitude.
    if (!rawPer && !k1 && val1 < 10) continue
    if (val1 >= 1990 && val1 <= 2099 && !rawCur1 && !rawCur2) continue

    const val2 = amt2 ? parseAmount(amt2, k2 || (k1 && Number(amt2.replace(/,/g, '')) < 1000)) : undefined
    // Use conservative lower bound for ranges so we never over-promise minimum pay.
    const pay = val2 !== undefined ? Math.min(val1, val2) : val1

    let currency: string | undefined
    const curToken = rawCur1 ?? rawCur2
    if (curToken) {
      if (curToken === '$') {
        // Bare '$' is ambiguous in clearly non-US countries unless USD is explicitly stated.
        if (country && country !== 'US') {
          currency = /\bUSD\b/i.test(sanitized) ? 'USD' : undefined
        } else {
          currency = 'USD'
        }
      } else {
        currency = normalizeCurrency(curToken)
      }
    }

    const period = normalizePeriod(rawPer)
    const candidateScore = (currency ? 2 : 0) + (period ? 2 : 0) + (val2 !== undefined ? 1 : 0)
    if (candidateScore > bestScore) {
      best = { pay, currency, period }
      bestScore = candidateScore
    }
  }

  return best
}

export function extractClosed(text?: string): boolean {
  if (!text) return false
  const lower = text.toLowerCase()
  return CLOSED_PHRASES.some(phrase => lower.includes(phrase))
}

export function detectFamilies(job: Pick<Job, 'title' | 'description'>): string[] {
  const title = (job.title ?? '').toLowerCase()
  const combined = `${title} ${(job.description ?? '').toLowerCase()}`
  const found: string[] = []
  for (const [family, keywords] of Object.entries(FAMILY_KEYWORDS)) {
    if (keywords.some(kw => title.includes(kw))) {
      found.push(family)
    }
  }
  if (found.length > 0) return found
  for (const [family, keywords] of Object.entries(FAMILY_KEYWORDS)) {
    if (keywords.some(kw => combined.includes(kw))) {
      found.push(family)
    }
  }
  return found
}

export type RegionEligibility = {
  /** Eligible region codes, or ['GLOBAL'] if unrestricted, or [] if unknown. */
  regions: string[]
  /** True when the posting explicitly restricts remote work to specific region(s). */
  explicit: boolean
}

export function extractRegionEligibility(job: Pick<Job, 'location' | 'description' | 'mode'>): RegionEligibility {
  const loc = (job.location ?? '').toLowerCase()
  const desc = (job.description ?? '').toLowerCase()
  const regions = new Set<string>()
  let explicit = false

  // Global / worldwide signals.
  if (/\b(?:global|worldwide|anywhere|any country|international)\b/.test(loc) ||
      /\b(?:remote\s*[-–(]?\s*(?:global|worldwide|anywhere)|hire from anywhere|work from anywhere)\b/.test(desc)) {
    return { regions: ['GLOBAL'], explicit: true }
  }

  // Check explicit region restrictions in location first.
  const checkText = (text: string, isLocation: boolean) => {
    const pushRegion = (code: string) => {
      regions.add(code)
      explicit = true
    }

    if (/\b(?:north america|us\s*(?:&|\/|and)\s*canada|canada\s*(?:&|\/|and)\s*us|usa\s*(?:&|\/|and)\s*canada)\b/.test(text)) {
      pushRegion('NA')
      pushRegion('US')
      pushRegion('CA')
    }
    if (/\b(?:united states|u\.s\.a\.|u\.s\.|usa)\b/.test(text) || /(?:^|[\s,(/-])us(?:$|[\s,)/-])/.test(text)) {
      if (isLocation || /\b(?:remote|located|eligible|authorized|based|residents?|only|within)\b/.test(text)) {
        pushRegion('US')
      }
    }
    if (/\b(?:canada|canadian)\b/.test(text) || (isLocation && /\b(?:toronto|vancouver|montreal|ottawa|waterloo)\b/.test(text))) {
      pushRegion('CA')
    }
    if (/\b(?:united kingdom|great britain|england|scotland|wales)\b/.test(text) ||
        /(?:^|[\s,(/-])uk(?:$|[\s,)/-])/.test(text) ||
        (isLocation && /\blondon\b/.test(text))) {
      pushRegion('UK')
    }
    if (/\b(?:emea)\b/.test(text)) {
      pushRegion('EMEA')
      pushRegion('EU')
      pushRegion('UK')
    }
    if (/\b(?:european union|europe|eea)\b/.test(text) || /(?:^|[\s,(/-])eu(?:$|[\s,)/-])/.test(text)) {
      pushRegion('EU')
    }
    if (/\b(?:australia|australian)\b/.test(text) || (isLocation && /\b(?:sydney|melbourne)\b/.test(text))) {
      pushRegion('AU')
    }
    if (/\b(?:apac|asia[- ]pacific)\b/.test(text)) {
      pushRegion('APAC')
    }
  }

  if (loc && !/^remote$/i.test(loc.trim())) {
    checkText(loc, true)
    const inferred = inferCountryFromLocation(job.location)
    if (inferred) {
      regions.add(inferred)
      explicit = true
    }
  }

  // Only scan description sentences that describe remote/location/eligibility constraints.
  if (desc) {
    const sentences = desc.split(/(?<=[.!?\n])\s+/)
    for (const sentence of sentences) {
      if (/\b(?:remote\s+(?:in|only|from|within)|must (?:be located|reside|live|work) (?:in|from)|eligible to work in|open to candidates in|based in|residents? of)\b/.test(sentence)) {
        checkText(sentence, false)
      }
    }
  }

  return { regions: [...regions], explicit }
}

export function jobMatchesRegion(eligibility: RegionEligibility, targetRegion: string): 'match' | 'mismatch' | 'unknown' {
  const code = normalizeRegionCode(targetRegion)
  if (!code) return 'unknown'
  if (code === 'GLOBAL') return 'match'
  if (!eligibility.explicit || eligibility.regions.length === 0) return 'unknown'
  if (eligibility.regions.includes('GLOBAL')) return 'match'
  if (eligibility.regions.includes(code)) return 'match'
  if (code === 'NA' && (eligibility.regions.includes('US') || eligibility.regions.includes('CA'))) return 'match'
  if (code === 'EMEA' && (eligibility.regions.includes('EU') || eligibility.regions.includes('UK'))) return 'match'
  return 'mismatch'
}

export function enrichJob(raw: Omit<Job, 'id'> & { id?: string }): Job {
  const normalizedUrl = normalizeUrl(raw.url) ?? raw.url.trim()
  const title = raw.title.trim()
  const company = raw.company.trim()
  const location = raw.location.trim()
  const description = raw.description ? raw.description.replace(/\s+/g, ' ').trim() : undefined

  const employment = raw.employment ? raw.employment.toLowerCase() : extractEmployment(title, description)
  const level = raw.level ? raw.level.toLowerCase() : extractLevel(title, description, employment)
  const mode = raw.mode ?? extractMode(title, location, description)
  const term = raw.term ? (normalizeTerm(raw.term) ?? raw.term.trim()) : extractTerm(title, location, description)
  const payLocationHint = location && location.toLowerCase() !== 'unspecified' ? location : title
  const parsedPay = extractPay(`${title} ${location} ${description ?? ''}`, payLocationHint)
  const pay = raw.pay !== undefined && Number.isFinite(raw.pay) ? raw.pay : parsedPay.pay
  const currency = raw.currency ? normalizeCurrency(raw.currency) : parsedPay.currency
  const period = raw.period ? normalizePeriod(raw.period) : parsedPay.period
  const posted = toIsoDate(raw.posted)
  const closed = raw.closed === true || extractClosed(`${title} ${description ?? ''}`)

  const id = raw.id?.trim() || makeStableJobId(normalizedUrl, company, title, location, term)

  const job: Job = {
    id,
    title,
    company,
    url: normalizedUrl,
    source: raw.source,
    location,
  }
  if (description) job.description = description
  if (mode) job.mode = mode
  if (pay !== undefined) job.pay = pay
  if (currency) job.currency = currency
  if (period) job.period = period
  if (term) job.term = term
  if (level) job.level = level
  if (employment) job.employment = employment
  if (posted) job.posted = posted
  if (closed) job.closed = true
  if (raw.questions?.length) job.questions = raw.questions
  if (raw.coverRequired !== undefined) job.coverRequired = raw.coverRequired
  if (raw.score !== undefined) job.score = raw.score
  if (raw.reasons?.length) job.reasons = raw.reasons

  return job
}

export function makeStableJobId(url: string, company: string, title: string, location: string, term?: string): string {
  const atsKey = extractAtsCanonicalKey(url)
  const basis = atsKey ?? `${url}|${normalizeToken(company)}|${normalizeToken(title)}|${normalizeToken(location)}|${normalizeToken(term ?? '')}`
  return `job-${createHash('sha256').update(basis).digest('hex').slice(0, 12)}`
}

export function isDuplicateJob(a: Job, b: Job): boolean {
  const atsA = extractAtsCanonicalKey(a.url)
  const atsB = extractAtsCanonicalKey(b.url)

  // Same ATS canonical identifier is definitely the same posting.
  if (atsA && atsB && atsA === atsB) return true

  // Same normalized URL is definitely the same posting.
  const urlA = normalizeUrl(a.url)
  const urlB = normalizeUrl(b.url)
  if (urlA && urlB && urlA === urlB) return true

  // If both are from the same ATS with distinct explicit IDs, never collapse them.
  if (atsA && atsB) {
    const [kindA] = atsA.split(':')
    const [kindB] = atsB.split(':')
    if (kindA === kindB) return false
  }

  // Safe fuzzy match on normalized (company, title, location) with strict conflict guards.
  const compA = normalizeToken(a.company)
  const compB = normalizeToken(b.company)
  const titleA = normalizeToken(a.title)
  const titleB = normalizeToken(b.title)
  if (!compA || !compB || compA !== compB) return false
  if (!titleA || !titleB || titleA !== titleB) return false

  // Term conflict prevents merging e.g. Summer 2027 vs Fall 2026 postings.
  if (a.term && b.term && normalizeToken(a.term) !== normalizeToken(b.term)) return false
  // Employment conflict prevents merging Internship vs Full-time postings.
  if (a.employment && b.employment && normalizeToken(a.employment) !== normalizeToken(b.employment)) return false
  // Mode conflict prevents merging Remote vs On-site requisitions.
  if (a.mode && b.mode && normalizeToken(a.mode) !== normalizeToken(b.mode)) return false

  const locA = normalizeToken(a.location)
  const locB = normalizeToken(b.location)
  if (!locA || !locB) return false
  if (locA !== locB) return false

  return true
}

export function mergeJobs(existing: Job, incoming: Job, options?: { incomingAuthoritative?: boolean }): Job {
  const existingAuth = SOURCE_AUTHORITY[existing.source] ?? 1
  const incomingAuth = SOURCE_AUTHORITY[incoming.source] ?? 1
  const preferIncomingUrl = options?.incomingAuthoritative || incomingAuth > existingAuth

  const merged: Job = {
    id: existing.id,
    title: preferIncomingUrl && incoming.title ? incoming.title : (existing.title || incoming.title),
    company: preferIncomingUrl && incoming.company ? incoming.company : (existing.company || incoming.company),
    url: preferIncomingUrl ? incoming.url : existing.url,
    source: preferIncomingUrl ? incoming.source : existing.source,
    location: existing.location && existing.location.length >= incoming.location.length
      ? existing.location
      : (incoming.location || existing.location),
  }

  const desc = (incoming.description?.length ?? 0) > (existing.description?.length ?? 0)
    ? incoming.description
    : (existing.description ?? incoming.description)
  if (desc) merged.description = desc

  const pick = <T>(a: T | undefined, b: T | undefined): T | undefined =>
    preferIncomingUrl ? (b ?? a) : (a ?? b)

  const mode = pick(existing.mode, incoming.mode)
  const pay = pick(existing.pay, incoming.pay)
  const currency = pick(existing.currency, incoming.currency)
  const period = pick(existing.period, incoming.period)
  const term = pick(existing.term, incoming.term)
  const level = pick(existing.level, incoming.level)
  const employment = pick(existing.employment, incoming.employment)
  const posted = pick(existing.posted, incoming.posted)
  const questions = existing.questions?.length ? existing.questions : incoming.questions
  const coverRequired = pick(existing.coverRequired, incoming.coverRequired)

  if (mode) merged.mode = mode
  if (pay !== undefined) merged.pay = pay
  if (currency) merged.currency = currency
  if (period) merged.period = period
  if (term) merged.term = term
  if (level) merged.level = level
  if (employment) merged.employment = employment
  if (posted) merged.posted = posted
  if (questions?.length) merged.questions = questions
  if (coverRequired !== undefined) merged.coverRequired = coverRequired

  // Closure: authoritative feed wins; otherwise preserve closed=true so stale email leads don't reopen.
  if (options?.incomingAuthoritative) {
    if (incoming.closed) merged.closed = true
  } else if (existing.closed || incoming.closed) {
    merged.closed = true
  }

  return merged
}
