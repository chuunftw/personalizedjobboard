export type FeedKind = 'greenhouse' | 'lever' | 'ashby'

export type ParsedFeed = {
  kind: FeedKind
  slug: string
  url: string
  raw: string
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,80}$/i

const ALLOWED_FEED_HOSTS = new Set([
  'boards-api.greenhouse.io',
  'api.lever.co',
  'api.ashbyhq.com',
])

const TRACKING_PARAMS = new Set([
  'fbclid',
  'gclid',
  'mc_cid',
  'mc_eid',
  'ref',
  'ref_src',
  'source',
  'src',
  'trk',
  'trkinfo',
  'trackingid',
  'euid',
  'midtoken',
  'miderp',
  'otp',
  'lipi',
])

const DISALLOWED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa']

function isUnsafeHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().trim()
  if (!host) return true
  if (host === 'localhost') return true
  if (DISALLOWED_HOST_SUFFIXES.some(suffix => host.endsWith(suffix))) return true
  if (host.includes(':') || host.startsWith('[') || host.endsWith(']')) return true
  if (/^\d+(?:\.\d+)*$/.test(host)) return true
  if (/^0x[0-9a-f]+$/i.test(host)) return true
  return false
}

export function validateSafeUrl(raw: string): URL | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 2048) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:') return null
  if (parsed.username || parsed.password) return null
  if (parsed.port && parsed.port !== '443') return null
  if (isUnsafeHostname(parsed.hostname)) return null
  return parsed
}

export function normalizeUrl(raw: string): string | null {
  const url = validateSafeUrl(raw)
  if (!url) return null

  const host = url.hostname.toLowerCase()
  url.hash = ''

  // Canonicalize common job board URLs before stripping tracking params.
  if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) {
    const viewMatch = url.pathname.match(/\/(?:comm\/)?jobs\/view\/(?:[^/]*-)?(\d+)/i)
    const idParam = url.searchParams.get('currentJobId')
    const jobId = viewMatch?.[1] ?? (idParam && /^\d+$/.test(idParam) ? idParam : null)
    if (jobId) return `https://www.linkedin.com/jobs/view/${jobId}`
  }

  if (host === 'indeed.com' || host.endsWith('.indeed.com')) {
    const jk = url.searchParams.get('jk') ?? url.searchParams.get('vjk')
    if (jk && /^[a-z0-9]{4,40}$/i.test(jk)) {
      return `https://www.indeed.com/viewjob?jk=${jk.toLowerCase()}`
    }
  }

  if (host === 'boards.greenhouse.io' || host === 'job-boards.greenhouse.io') {
    const ghJid = url.searchParams.get('gh_jid')
    const parts = url.pathname.split('/').filter(Boolean)
    if (parts.length >= 3 && parts[1] === 'jobs' && /^\d+$/.test(parts[2])) {
      return `https://boards.greenhouse.io/${parts[0].toLowerCase()}/jobs/${parts[2]}`
    }
    if (parts.length >= 1 && ghJid && /^\d+$/.test(ghJid)) {
      return `https://boards.greenhouse.io/${parts[0].toLowerCase()}/jobs/${ghJid}`
    }
  }

  if (host === 'jobs.lever.co') {
    const parts = url.pathname.split('/').filter(Boolean)
    if (parts.length >= 2) {
      return `https://jobs.lever.co/${parts[0].toLowerCase()}/${parts[1]}`
    }
  }

  if (host === 'jobs.ashbyhq.com') {
    const parts = url.pathname.split('/').filter(Boolean)
    if (parts.length >= 2) {
      return `https://jobs.ashbyhq.com/${parts[0].toLowerCase()}/${parts[1]}`
    }
  }

  const kept = new URLSearchParams()
  for (const [k, v] of url.searchParams.entries()) {
    const lower = k.toLowerCase()
    if (lower.startsWith('utm_') || TRACKING_PARAMS.has(lower)) continue
    kept.append(k, v)
  }
  const sorted = new URLSearchParams([...kept.entries()].sort(([a], [b]) => a.localeCompare(b)))
  url.search = sorted.toString()
  if (url.pathname.length > 1 && url.pathname.endsWith('/')) {
    url.pathname = url.pathname.replace(/\/+$/, '')
  }
  url.hostname = host
  return url.toString()
}

export function extractAtsCanonicalKey(rawUrl: string): string | null {
  const normalized = normalizeUrl(rawUrl)
  if (!normalized) return null
  const url = new URL(normalized)
  const host = url.hostname.toLowerCase()
  const parts = url.pathname.split('/').filter(Boolean)

  if (host === 'boards.greenhouse.io' && parts.length >= 3 && parts[1] === 'jobs') {
    return `greenhouse:${parts[0].toLowerCase()}:${parts[2]}`
  }
  if (host === 'jobs.lever.co' && parts.length >= 2) {
    return `lever:${parts[0].toLowerCase()}:${parts[1]}`
  }
  if (host === 'jobs.ashbyhq.com' && parts.length >= 2) {
    return `ashby:${parts[0].toLowerCase()}:${parts[1]}`
  }
  if (host === 'www.linkedin.com' && parts.length >= 3 && parts[0] === 'jobs' && parts[1] === 'view') {
    return `linkedin:${parts[2]}`
  }
  if (host === 'www.indeed.com' && parts[0] === 'viewjob') {
    const jk = url.searchParams.get('jk')
    if (jk) return `indeed:${jk.toLowerCase()}`
  }
  return null
}

export function parseFeedUrl(raw: string): ParsedFeed | null {
  const trimmed = raw.trim()
  if (!trimmed) return null

  const shorthand = trimmed.match(/^(greenhouse|lever|ashby):([a-z0-9][a-z0-9_-]{0,80})$/i)
  if (shorthand) {
    const kind = shorthand[1].toLowerCase() as FeedKind
    const slug = shorthand[2]
    if (!SLUG_RE.test(slug)) return null
    if (kind === 'greenhouse') {
      return {
        kind,
        slug,
        raw: trimmed,
        url: `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs?content=true`,
      }
    }
    if (kind === 'lever') {
      return {
        kind,
        slug,
        raw: trimmed,
        url: `https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json`,
      }
    }
    return {
      kind,
      slug,
      raw: trimmed,
      url: `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}?includeCompensation=true`,
    }
  }

  const url = validateSafeUrl(trimmed)
  if (!url) return null
  const host = url.hostname.toLowerCase()
  if (!ALLOWED_FEED_HOSTS.has(host)) return null

  if (host === 'boards-api.greenhouse.io') {
    const match = url.pathname.match(/^\/v1\/boards\/([a-z0-9][a-z0-9_-]{0,80})\/jobs\/?$/i)
    if (!match) return null
    const slug = match[1]
    return {
      kind: 'greenhouse',
      slug,
      raw: trimmed,
      url: `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs?content=true`,
    }
  }

  if (host === 'api.lever.co') {
    const match = url.pathname.match(/^\/v0\/postings\/([a-z0-9][a-z0-9_-]{0,80})\/?$/i)
    if (!match) return null
    const slug = match[1]
    return {
      kind: 'lever',
      slug,
      raw: trimmed,
      url: `https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json`,
    }
  }

  if (host === 'api.ashbyhq.com') {
    const match = url.pathname.match(/^\/posting-api\/job-board\/([a-z0-9][a-z0-9_-]{0,80})\/?$/i)
    if (!match) return null
    const slug = match[1]
    return {
      kind: 'ashby',
      slug,
      raw: trimmed,
      url: `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}?includeCompensation=true`,
    }
  }

  return null
}

export function isAllowedFeedUrl(raw: string): boolean {
  return parseFeedUrl(raw) !== null
}

export function isAllowedRedirectTarget(raw: string): boolean {
  const url = validateSafeUrl(raw)
  if (!url) return false
  return ALLOWED_FEED_HOSTS.has(url.hostname.toLowerCase()) && parseFeedUrl(raw) !== null
}
