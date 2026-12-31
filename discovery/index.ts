import { get, list, put, settings, type DB } from '../core/store'
import type { Alert, Filters, Job, Model } from '../core/types'
import { fetchAllowlistedFeed, parseAlertLeads, parseFeedPayload, type FetchLike } from './feeds'
import { evaluateJob, rankJobs, resolveFilters } from './filter'
import {
  enrichJob,
  isDuplicateJob,
  mergeJobs,
  normalizeSlugName,
  type DiscoveryMeta,
} from './normalize'
import { extractAtsCanonicalKey, normalizeUrl, parseFeedUrl, validateSafeUrl } from './safety'

const JOBS_BUCKET = 'jobs'
const META_BUCKET = 'discovery_meta'

export type ScanOptions = {
  fetcher?: FetchLike
  now?: string
  alertsOnly?: boolean
}

export type PasteInput = {
  url: string
  title?: string
  company?: string
  description?: string
}

export type SearchResult = {
  jobs: Job[]
  filters: Filters
  clarifications: string[]
}

function getMeta(db: DB, id: string, nowIso: string): DiscoveryMeta {
  return get<DiscoveryMeta>(db, META_BUCKET, id, {
    id,
    firstSeen: nowIso,
    lastSeen: nowIso,
    seenCount: 0,
    sources: [],
    feedUrls: [],
  })
}

function saveMeta(db: DB, meta: DiscoveryMeta) {
  put(db, META_BUCKET, meta.id, meta)
}

function upsertJob(
  db: DB,
  existingJobs: Job[],
  incoming: Job,
  nowIso: string,
  options?: { feedUrl?: string; authoritative?: boolean },
): Job {
  const existing = existingJobs.find(j => isDuplicateJob(j, incoming))
  if (existing) {
    const merged = mergeJobs(existing, incoming, { incomingAuthoritative: options?.authoritative })
    put(db, JOBS_BUCKET, merged.id, merged)
    const idx = existingJobs.indexOf(existing)
    existingJobs[idx] = merged

    const meta = getMeta(db, merged.id, nowIso)
    meta.lastSeen = nowIso
    meta.seenCount += 1
    if (!meta.sources.includes(incoming.source)) meta.sources.push(incoming.source)
    if (options?.feedUrl && !meta.feedUrls.includes(options.feedUrl)) meta.feedUrls.push(options.feedUrl)
    if (options?.authoritative) {
      meta.closedByFeed = Boolean(merged.closed)
      meta.closedAt = merged.closed ? (meta.closedAt ?? nowIso) : undefined
    }
    saveMeta(db, meta)
    return merged
  }

  put(db, JOBS_BUCKET, incoming.id, incoming)
  existingJobs.push(incoming)
  const meta: DiscoveryMeta = {
    id: incoming.id,
    firstSeen: nowIso,
    lastSeen: nowIso,
    seenCount: 1,
    sources: [incoming.source],
    feedUrls: options?.feedUrl ? [options.feedUrl] : [],
    closedByFeed: options?.authoritative && incoming.closed ? true : undefined,
    closedAt: incoming.closed ? nowIso : undefined,
  }
  saveMeta(db, meta)
  return incoming
}

/**
 * Fetches allowlisted ATS feeds from settings.feeds, parses email alert leads
 * (LinkedIn, Indeed, generic job emails), safely deduplicates and persists jobs,
 * and marks previously-seen jobs closed when absent from a successful authoritative feed scan.
 */
export async function scan(db: DB, alerts: Alert[] = [], opts?: ScanOptions): Promise<Job[]> {
  const nowIso = opts?.now ?? new Date().toISOString()
  const existingJobs = list<Job>(db, JOBS_BUCKET)
  const touched = new Map<string, Job>()

  if (!opts?.alertsOnly) {
    const fetcher = opts?.fetcher ?? globalThis.fetch
    const cfg = settings(db)

    for (const rawFeed of cfg.feeds ?? []) {
      const parsed = parseFeedUrl(rawFeed)
      if (!parsed) continue

      let payload: unknown
      try {
        payload = await fetchAllowlistedFeed(parsed, fetcher)
      } catch {
        // Failed/errored feed must never close previously known jobs.
        continue
      }

      let feedJobs: Job[]
      try {
        feedJobs = parseFeedPayload(parsed, payload)
      } catch {
        // Invalid payload must never close previously known jobs.
        continue
      }

      const seenIdsThisFeed = new Set<string>()
      for (const incoming of feedJobs) {
        const saved = upsertJob(db, existingJobs, incoming, nowIso, {
          feedUrl: parsed.url,
          authoritative: true,
        })
        seenIdsThisFeed.add(saved.id)
        touched.set(saved.id, saved)
      }

      // Closure tracking: mark open jobs previously seen in THIS feed as closed if absent now.
      for (const job of existingJobs) {
        if (job.closed || seenIdsThisFeed.has(job.id)) continue
        const meta = getMeta(db, job.id, nowIso)
        if (!meta.feedUrls.includes(parsed.url)) continue
        const closedJob: Job = { ...job, closed: true }
        put(db, JOBS_BUCKET, closedJob.id, closedJob)
        meta.closedByFeed = true
        meta.closedAt = meta.closedAt ?? nowIso
        meta.lastSeen = nowIso
        saveMeta(db, meta)
        const idx = existingJobs.indexOf(job)
        if (idx >= 0) existingJobs[idx] = closedJob
        touched.set(closedJob.id, closedJob)
      }
    }
  }

  // Parse LinkedIn, Indeed, and other email alert leads.
  const leadJobs = parseAlertLeads(alerts ?? [])
  for (const incoming of leadJobs) {
    const saved = upsertJob(db, existingJobs, incoming, nowIso)
    touched.set(saved.id, saved)
  }

  return [...touched.values()]
}

function inferPasteMeta(url: string): { source: string; company?: string; title?: string } {
  const canonicalKey = extractAtsCanonicalKey(url)
  if (canonicalKey) {
    const [kind, slug] = canonicalKey.split(':')
    if (kind === 'greenhouse' || kind === 'lever' || kind === 'ashby') {
      return { source: kind, company: normalizeSlugName(slug) }
    }
    if (kind === 'linkedin' || kind === 'indeed') {
      return { source: kind }
    }
  }
  const parsed = new URL(url)
  const parts = parsed.pathname.split('/').filter(Boolean)
  const last = parts[parts.length - 1]
  const titleHint = last && !/^\d+$/.test(last) && !/^[a-f0-9-]{20,}$/i.test(last)
    ? last.replace(/[-_]+/g, ' ').trim()
    : undefined
  return { source: 'paste', title: titleHint }
}

/**
 * Safely validates, normalizes, extracts metadata from, deduplicates, and persists a pasted job URL.
 */
export function paste(db: DB, input: PasteInput): Job {
  const safe = validateSafeUrl(input.url)
  if (!safe) {
    throw new Error('Invalid or unsafe URL. Only valid https:// public URLs are allowed.')
  }
  const normalizedUrl = normalizeUrl(safe.toString())
  if (!normalizedUrl) {
    throw new Error('Invalid or unsafe URL. Only valid https:// public URLs are allowed.')
  }

  const nowIso = new Date().toISOString()
  const hint = inferPasteMeta(normalizedUrl)
  const title = input.title?.trim() || hint.title || 'Untitled Role'
  const company = input.company?.trim() || hint.company || 'Unknown Company'
  const description = input.description?.trim() || undefined

  const job = enrichJob({
    title,
    company,
    url: normalizedUrl,
    source: hint.source,
    location: 'Unspecified',
    description,
    posted: nowIso,
  })

  // If location was embedded in title/description as e.g. "Remote - US" or "New York, NY", preserve it cleanly.
  if (job.location === 'Unspecified' && job.mode === 'Remote') {
    job.location = 'Remote'
  }

  const existingJobs = list<Job>(db, JOBS_BUCKET)
  return upsertJob(db, existingJobs, job, nowIso)
}

/**
 * Searches persisted jobs with optional plain-English filter interpretation,
 * strict code-enforced criteria, ambiguity clarifications, and semantic+keyword ranking.
 */
export async function search(
  db: DB,
  query: string,
  filters: Filters = {},
  interpret = false,
  model?: Model,
): Promise<SearchResult> {
  const { filters: effectiveFilters, clarifications } = await resolveFilters(query, filters, interpret, model)
  const allJobs = list<Job>(db, JOBS_BUCKET)
  const nowMs = Date.now()

  const passed: Job[] = []
  const reasonsById = new Map<string, string[]>()
  const unknownCounts = new Map<string, number>()

  for (const job of allJobs) {
    const result = evaluateJob(job, effectiveFilters, nowMs)
    if (result.passed) {
      passed.push(job)
      reasonsById.set(job.id, result.reasons)
    } else if (result.unknownExcluded && result.unknownReason) {
      unknownCounts.set(result.unknownReason, (unknownCounts.get(result.unknownReason) ?? 0) + 1)
    }
  }

  if (unknownCounts.size > 0) {
    const summary = [...unknownCounts.entries()].map(([field, count]) => `${count} missing ${field}`).join(', ')
    clarifications.push(`Excluded jobs due to unknown fields (${summary}). Enable inclusive mode (allowUnknown: true) to review them.`)
  }

  const ranked = await rankJobs(passed, reasonsById, query, effectiveFilters, model, { db })
  return {
    jobs: ranked,
    filters: effectiveFilters,
    clarifications,
  }
}

export { isAllowedFeedUrl, parseFeedUrl, type ParsedFeed, type FeedKind } from './safety'
export {
  parseQuery,
  evaluateJob,
  keywordScore,
  fitScore,
  fitScoreCacheKey,
  effectiveSearchQuery,
  type FitScoreProvenance,
  type FitScoreEntry,
  type FitScoreResult,
  type RankOptions,
} from './filter'
export { enrichJob, isDuplicateJob, mergeJobs, extractTerm, extractPay, extractRegionEligibility } from './normalize'
export type { DiscoveryMeta } from './normalize'
export type { FetchLike } from './feeds'
