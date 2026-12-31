import { load } from 'cheerio'
import type { Alert, Job } from '../core/types'
import {
  cleanHtmlToText,
  enrichJob,
  extractEmployment,
  normalizeCurrency,
  normalizePeriod,
  normalizeSlugName,
  toIsoDate,
} from './normalize'
import { isAllowedRedirectTarget, normalizeUrl, type ParsedFeed } from './safety'

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024
const FETCH_TIMEOUT_MS = 10_000
const MAX_REDIRECTS = 2

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

async function readJsonWithCap(response: Response): Promise<unknown> {
  const lenHeader = response.headers.get('content-length')
  if (lenHeader && Number(lenHeader) > MAX_RESPONSE_BYTES) {
    throw new Error('Feed response exceeds size limit')
  }
  const text = await response.text()
  if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
    throw new Error('Feed response exceeds size limit')
  }
  return JSON.parse(text)
}

export async function fetchAllowlistedFeed(feed: ParsedFeed, fetcher: FetchLike = globalThis.fetch): Promise<unknown> {
  let currentUrl = feed.url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetcher(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (!location) throw new Error('Feed redirect missing location header')
      const resolved = new URL(location, currentUrl).toString()
      if (!isAllowedRedirectTarget(resolved)) {
        throw new Error('Feed redirect target is not allowlisted')
      }
      currentUrl = resolved
      continue
    }

    if (!response.ok) {
      throw new Error(`Feed returned HTTP ${response.status}`)
    }
    return readJsonWithCap(response)
  }
  throw new Error('Feed exceeded redirect limit')
}

export function parseGreenhouseJobs(payload: unknown, slug: string): Job[] {
  if (!payload || typeof payload !== 'object' || !Array.isArray((payload as { jobs?: unknown }).jobs)) {
    throw new Error('Invalid Greenhouse feed payload')
  }
  const company = normalizeSlugName(slug)
  const items = (payload as { jobs: unknown[] }).jobs
  const jobs: Job[] = []

  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const title = typeof row.title === 'string' ? row.title.trim() : ''
    const url = typeof row.absolute_url === 'string' ? row.absolute_url.trim() : ''
    if (!title || !url) continue

    const locationObj = row.location && typeof row.location === 'object'
      ? (row.location as { name?: unknown })
      : undefined
    const location = typeof locationObj?.name === 'string' ? locationObj.name.trim() : ''
    const description = typeof row.content === 'string' ? cleanHtmlToText(row.content) : undefined
    const posted = toIsoDate(row.first_published ?? row.updated_at)
    const closed = row.closed === true || row.active === false

    jobs.push(enrichJob({
      title,
      company,
      url,
      source: 'greenhouse',
      location: location || 'Unspecified',
      description,
      posted,
      closed,
    }))
  }
  return jobs
}

export function parseLeverJobs(payload: unknown, slug: string): Job[] {
  if (!Array.isArray(payload)) {
    throw new Error('Invalid Lever feed payload')
  }
  const company = normalizeSlugName(slug)
  const jobs: Job[] = []

  for (const item of payload) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const title = typeof row.text === 'string' ? row.text.trim() : ''
    const url = typeof row.hostedUrl === 'string'
      ? row.hostedUrl.trim()
      : (typeof row.applyUrl === 'string' ? row.applyUrl.trim() : '')
    if (!title || !url) continue

    const categories = row.categories && typeof row.categories === 'object'
      ? (row.categories as Record<string, unknown>)
      : {}
    const location = typeof categories.location === 'string' ? categories.location.trim() : ''
    const commitment = typeof categories.commitment === 'string' ? categories.commitment.trim() : undefined
    const workplaceType = typeof row.workplaceType === 'string'
      ? row.workplaceType
      : (typeof categories.workplaceType === 'string' ? categories.workplaceType : undefined)

    const descParts: string[] = []
    if (typeof row.descriptionPlain === 'string' && row.descriptionPlain.trim()) {
      descParts.push(row.descriptionPlain.trim())
    } else if (typeof row.description === 'string' && row.description.trim()) {
      descParts.push(cleanHtmlToText(row.description))
    }
    if (Array.isArray(row.lists)) {
      for (const list of row.lists) {
        if (!list || typeof list !== 'object') continue
        const l = list as Record<string, unknown>
        if (typeof l.text === 'string') descParts.push(l.text)
        if (typeof l.content === 'string') descParts.push(cleanHtmlToText(l.content))
      }
    }
    if (typeof row.additionalPlain === 'string' && row.additionalPlain.trim()) {
      descParts.push(row.additionalPlain.trim())
    }

    const salary = row.salaryRange && typeof row.salaryRange === 'object'
      ? (row.salaryRange as Record<string, unknown>)
      : undefined
    const pay = typeof salary?.min === 'number' && Number.isFinite(salary.min)
      ? salary.min
      : (typeof salary?.max === 'number' && Number.isFinite(salary.max) ? salary.max : undefined)
    const currency = typeof salary?.currency === 'string' ? normalizeCurrency(salary.currency) : undefined
    const period = typeof salary?.interval === 'string' ? normalizePeriod(salary.interval) : undefined

    const posted = toIsoDate(row.createdAt)
    const mode = workplaceType
      ? (/remote/i.test(workplaceType) ? 'Remote' : (/hybrid/i.test(workplaceType) ? 'Hybrid' : (/on.?site/i.test(workplaceType) ? 'On-site' : undefined)))
      : undefined
    const closed = row.state === 'closed' || row.archived === true

    jobs.push(enrichJob({
      title,
      company,
      url,
      source: 'lever',
      location: location || (mode === 'Remote' ? 'Remote' : 'Unspecified'),
      description: descParts.join(' ').trim() || undefined,
      mode,
      employment: extractEmployment(title, descParts.join(' '), commitment),
      pay,
      currency,
      period,
      posted,
      closed,
    }))
  }
  return jobs
}

export function parseAshbyJobs(payload: unknown, slug: string): Job[] {
  if (!payload || typeof payload !== 'object' || !Array.isArray((payload as { jobs?: unknown }).jobs)) {
    throw new Error('Invalid Ashby feed payload')
  }
  const company = normalizeSlugName(slug)
  const items = (payload as { jobs: unknown[] }).jobs
  const jobs: Job[] = []

  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const title = typeof row.title === 'string' ? row.title.trim() : ''
    const url = typeof row.jobUrl === 'string'
      ? row.jobUrl.trim()
      : (typeof row.applyUrl === 'string' ? row.applyUrl.trim() : '')
    if (!title || !url) continue

    const locationParts: string[] = []
    if (typeof row.location === 'string' && row.location.trim()) locationParts.push(row.location.trim())
    if (Array.isArray(row.secondaryLocations)) {
      for (const sec of row.secondaryLocations) {
        if (sec && typeof sec === 'object' && typeof (sec as { location?: unknown }).location === 'string') {
          locationParts.push((sec as { location: string }).location.trim())
        }
      }
    }

    const description = typeof row.descriptionPlain === 'string' && row.descriptionPlain.trim()
      ? row.descriptionPlain.trim()
      : (typeof row.descriptionHtml === 'string' ? cleanHtmlToText(row.descriptionHtml) : undefined)

    const workplaceType = typeof row.workplaceType === 'string' ? row.workplaceType : undefined
    const mode = row.isRemote === true
      ? 'Remote'
      : (workplaceType
          ? (/remote/i.test(workplaceType) ? 'Remote' : (/hybrid/i.test(workplaceType) ? 'Hybrid' : (/on.?site/i.test(workplaceType) ? 'On-site' : undefined)))
          : undefined)

    let pay: number | undefined
    let currency: string | undefined
    let period: string | undefined
    const comp = row.compensation && typeof row.compensation === 'object'
      ? (row.compensation as Record<string, unknown>)
      : undefined
    if (comp && Array.isArray(comp.summaryComponents)) {
      const salaryComp = comp.summaryComponents.find(c => {
        if (!c || typeof c !== 'object') return false
        const type = (c as { compensationType?: unknown }).compensationType
        return type === undefined || String(type).toLowerCase() === 'salary'
      }) as Record<string, unknown> | undefined
      if (salaryComp) {
        if (typeof salaryComp.minValue === 'number' && Number.isFinite(salaryComp.minValue)) {
          pay = salaryComp.minValue
        } else if (typeof salaryComp.maxValue === 'number' && Number.isFinite(salaryComp.maxValue)) {
          pay = salaryComp.maxValue
        }
        if (typeof salaryComp.currencyCode === 'string') currency = normalizeCurrency(salaryComp.currencyCode)
        if (typeof salaryComp.interval === 'string') period = normalizePeriod(salaryComp.interval)
      }
    }
    const compSummary = typeof comp?.compensationTierSummary === 'string' ? comp.compensationTierSummary : undefined

    const posted = toIsoDate(row.publishedAt ?? row.updatedAt)
    const closed = row.isListed === false || row.status === 'Closed'

    jobs.push(enrichJob({
      title,
      company,
      url,
      source: 'ashby',
      location: locationParts.join('; ') || (mode === 'Remote' ? 'Remote' : 'Unspecified'),
      description: [description, compSummary].filter(Boolean).join(' ').trim() || undefined,
      mode,
      pay,
      currency,
      period,
      posted,
      closed,
    }))
  }
  return jobs
}

export function parseFeedPayload(feed: ParsedFeed, payload: unknown): Job[] {
  if (feed.kind === 'greenhouse') return parseGreenhouseJobs(payload, feed.slug)
  if (feed.kind === 'lever') return parseLeverJobs(payload, feed.slug)
  return parseAshbyJobs(payload, feed.slug)
}

function detectAlertSource(alert: Alert, url: string): 'linkedin' | 'indeed' | 'email' {
  const host = url.toLowerCase()
  const meta = `${alert.from} ${alert.subject}`.toLowerCase()
  if (host.includes('linkedin.com') || meta.includes('linkedin')) return 'linkedin'
  if (host.includes('indeed.com') || meta.includes('indeed')) return 'indeed'
  return 'email'
}

function isJobLeadUrl(url: string): boolean {
  const lower = url.toLowerCase()
  if (/(?:unsubscribe|preferences|settings|privacy|help|feedback|terms|notifications|email-settings|jobalert\/manage)/.test(lower)) {
    return false
  }
  if (lower.includes('linkedin.com/jobs/view/')) return true
  if (lower.includes('indeed.com/viewjob?jk=')) return true
  if (lower.includes('boards.greenhouse.io/') && lower.includes('/jobs/')) return true
  if (lower.includes('jobs.lever.co/')) return true
  if (lower.includes('jobs.ashbyhq.com/')) return true
  return /\/jobs?\/|\/careers?\/|\/positions?\/|\/roles?\//i.test(lower)
}

function parseLeadHeaderLine(text: string): { title: string; company: string; location: string } {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  // Support "Title - Company - Location", "Title | Company | Location", or "Title · Company · Location".
  const parts = cleaned.split(/\s+(?:[-–—|·])\s+/).map(p => p.trim()).filter(Boolean)
  if (parts.length >= 3) {
    return { title: parts[0], company: parts[1], location: parts.slice(2).join(' - ') }
  }
  if (parts.length === 2) {
    return { title: parts[0], company: parts[1], location: '' }
  }
  return { title: cleaned, company: '', location: '' }
}

export function parseAlertLeads(alerts: Alert[]): Job[] {
  const jobs: Job[] = []
  const seen = new Set<string>()

  for (const alert of alerts) {
    const body = alert.body ?? ''
    if (!body.trim()) continue
    const posted = toIsoDate(alert.date)

    if (/<a\s/i.test(body)) {
      const $ = load(body)
      $('a[href]').each((_, el) => {
        const href = $(el).attr('href')
        if (!href) return
        const normalized = normalizeUrl(href)
        if (!normalized || !isJobLeadUrl(normalized) || seen.has(normalized)) return

        const anchorText = $(el).text().replace(/\s+/g, ' ').trim()
        const containerText = $(el).closest('tr, li, p, div').text().replace(/\s+/g, ' ').trim()
        const parsed = parseLeadHeaderLine(anchorText || containerText)
        if (!parsed.title) return

        // Try to pick company/location from trailing sibling text when anchor only had title.
        let { title, company, location } = parsed
        if ((!company || !location) && containerText && containerText !== anchorText) {
          const remainder = containerText.replace(anchorText, '').replace(/^[\s\-–—|·,]+/, '').trim()
          const extra = remainder.split(/\s*(?:[·|]|[-–—])\s*/).map(p => p.trim()).filter(Boolean)
          if (!company && extra[0]) company = extra[0]
          if (!location && extra[1]) location = extra[1]
        }

        seen.add(normalized)
        jobs.push(enrichJob({
          title,
          company: company || 'Unknown Company',
          url: normalized,
          source: detectAlertSource(alert, normalized),
          location: location || 'Unspecified',
          description: containerText || anchorText,
          posted,
        }))
      })
    }

    // Also parse plain-text lines containing https:// URLs.
    const lines = body.replace(/<[^>]+>/g, '\n').split(/\r?\n/).map(l => l.trim()).filter(Boolean)
    let blockStart = 0
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const urlMatches = line.match(/https:\/\/[^\s<>)"']+/g)
      if (!urlMatches) continue

      const contextLines = lines.slice(Math.max(blockStart, i - 3), i).filter(l => !l.includes('https://'))
      const nextLine = i + 1 < lines.length && !lines[i + 1].includes('https://') ? lines[i + 1] : ''
      blockStart = i + 1

      for (const rawUrl of urlMatches) {
        const cleanedUrl = rawUrl.replace(/[.,;]+$/, '')
        const normalized = normalizeUrl(cleanedUrl)
        if (!normalized || !isJobLeadUrl(normalized) || seen.has(normalized)) continue

        const withoutUrl = line.replace(rawUrl, '').replace(/[()[\]]/g, '').trim()
        const headerText = withoutUrl.length >= 6 || (withoutUrl && line.includes(`(${rawUrl})`))
          ? withoutUrl
          : (contextLines.find(l => /\s+(?:[-–—|·])\s+/.test(l)) ?? contextLines[0] ?? '')
        const parsed = parseLeadHeaderLine(headerText)
        let { title, company, location } = parsed
        if (!title) continue
        if ((!company || !location) && nextLine) {
          const extra = nextLine.split(/\s*(?:[·|]|[-–—])\s*/).map(p => p.trim()).filter(Boolean)
          if (!company && extra[0] && !/\$|\b(?:remote|hybrid|on-?site)\b/i.test(extra[0])) {
            company = extra[0]
            if (!location && extra[1]) location = extra[1]
          } else if (!location && /\b(?:remote|new york|nyc|san francisco|seattle|boston|austin|toronto|london)\b/i.test(nextLine)) {
            location = nextLine
          }
        }
        // An inline listing starts at the link. Earlier lines can belong to the previous job or email greeting.
        const details = headerText === withoutUrl ? [withoutUrl] : contextLines
        if (company !== parsed.company || location !== parsed.location) details.push(nextLine)
        const desc = details.filter(Boolean).join(' ').trim()

        seen.add(normalized)
        jobs.push(enrichJob({
          title,
          company: company || 'Unknown Company',
          url: normalized,
          source: detectAlertSource(alert, normalized),
          location: location || 'Unspecified',
          description: desc || undefined,
          posted,
        }))
      }
    }
  }

  return jobs
}
