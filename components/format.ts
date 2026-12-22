import type { Application, Attention, Job } from '../core/types'
import type { BoardFilters } from './types'

export function safeHref(raw?: string | null): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (trimmed.startsWith('/')) {
    return trimmed.startsWith('//') ? undefined : trimmed
  }
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString()
    }
    return undefined
  } catch {
    return undefined
  }
}

export function formatPay(job: Pick<Job, 'pay' | 'currency' | 'period'>): string {
  if (typeof job.pay !== 'number' || !Number.isFinite(job.pay) || job.pay <= 0) {
    return 'Not listed'
  }
  const currency = job.currency || 'USD'
  let formatted: string
  try {
    formatted = new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      maximumFractionDigits: job.pay % 1 === 0 ? 0 : 2,
    }).format(job.pay)
  } catch {
    formatted = `${currency} ${job.pay.toLocaleString('en-US')}`
  }
  if (!job.period) return formatted
  const unit = job.period === 'hour' ? 'hr' : job.period === 'month' ? 'mo' : job.period === 'year' ? 'yr' : job.period
  return `${formatted}/${unit}`
}

export function formatMoney(amount: number, currency = 'USD'): string {
  if (!Number.isFinite(amount)) return `${currency} 0`
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      maximumFractionDigits: 0,
    }).format(amount)
  } catch {
    return `${currency} ${Math.round(amount).toLocaleString('en-US')}`
  }
}

export function formatUsageUSD(amount?: number): string {
  const value = typeof amount === 'number' && Number.isFinite(amount) ? amount : 0
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value)
}

export function formatAge(iso?: string, nowMs = Date.now()): string {
  if (!iso) return 'Unknown'
  const parsed = Date.parse(iso)
  if (Number.isNaN(parsed)) return 'Unknown'
  const diffMs = nowMs - parsed
  if (diffMs < 0) {
    const daysAhead = Math.ceil(Math.abs(diffMs) / 86_400_000)
    return daysAhead <= 1 ? 'Soon' : `In ${daysAhead}d`
  }
  const minutes = Math.floor(diffMs / 60_000)
  if (minutes < 1) return 'Just now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}d`
  const months = Math.floor(days / 30)
  return `${months}mo`
}

export function formatShortDate(iso?: string): string {
  if (!iso) return 'Not set'
  const parsed = Date.parse(iso)
  if (Number.isNaN(parsed)) return iso
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(parsed))
}

export function formatDateTime(iso?: string): string {
  if (!iso) return 'Not yet'
  const parsed = Date.parse(iso)
  if (Number.isNaN(parsed)) return iso
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(parsed))
}

export function formatCountdown(nextScanIso?: string, nowMs = Date.now()): string {
  if (!nextScanIso) return 'Unscheduled'
  const target = Date.parse(nextScanIso)
  if (Number.isNaN(target)) return 'Unscheduled'
  const remainingSec = Math.max(0, Math.floor((target - nowMs) / 1000))
  if (remainingSec === 0) return 'Due now'
  const hours = Math.floor(remainingSec / 3600)
  const minutes = Math.floor((remainingSec % 3600) / 60)
  const seconds = remainingSec % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  if (hours > 0) return `${hours}:${pad(minutes)}:${pad(seconds)}`
  return `${minutes}:${pad(seconds)}`
}

export function descriptionExcerpt(description?: string, maxLength = 280): string | null {
  if (!description) return null
  const normalized = description.replace(/\s+/g, ' ').trim()
  if (!normalized) return null
  if (normalized.length <= maxLength) return normalized
  const slice = normalized.slice(0, maxLength)
  const lastSpace = slice.lastIndexOf(' ')
  return `${(lastSpace > maxLength * 0.6 ? slice.slice(0, lastSpace) : slice).trim()}...`
}

export function formatMinPayChip(filters: BoardFilters): string | null {
  if (typeof filters.minPay !== 'number' || filters.minPay <= 0) return null
  const prefix = filters.exclusivePay ? 'Over' : 'Min'
  const currency = filters.currency || 'USD'
  const suffix = filters.period ? `/${filters.period}` : ''
  return `${prefix} ${currency} ${filters.minPay}${suffix}`
}

export function countActiveFilters(filters: BoardFilters): number {
  let count = 0
  if (filters.families?.length) count += filters.families.length
  if (filters.levels?.length) count += filters.levels.length
  if (filters.employment?.length) count += filters.employment.length
  if (filters.modes?.length) count += filters.modes.length
  if (filters.locations?.length) count += filters.locations.length
  if (filters.region?.trim()) count += 1
  if (typeof filters.minPay === 'number' && filters.minPay > 0) count += 1
  if (filters.strict) count += 1
  if (filters.allowUnknown === false) count += 1
  if (filters.term?.trim()) count += 1
  if (filters.blocked?.length) count += filters.blocked.length
  if (typeof filters.minScore === 'number' && filters.minScore > 0) count += 1
  if (typeof filters.maxDays === 'number' && filters.maxDays > 0) count += 1
  return count
}

export function toggleListValue(list: string[] | undefined, value: string): string[] {
  const current = list ? [...list] : []
  const idx = current.findIndex((item) => item.toLowerCase() === value.toLowerCase())
  if (idx >= 0) {
    current.splice(idx, 1)
    return current
  }
  return [...current, value]
}

export function splitCommaList(value: string): string[] {
  return value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
}

export function splitLines(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

export type ApplicationFilter = {
  search?: string
  source?: string
  status?: string
  date?: string
}

export function filterApplications(
  applications: Application[],
  filter: ApplicationFilter,
): Application[] {
  const query = filter.search?.trim().toLowerCase() ?? ''
  const source = filter.source?.trim().toLowerCase() ?? ''
  const status = filter.status?.trim().toLowerCase() ?? ''
  const datePrefix = filter.date?.trim() ?? ''

  return applications
    .filter((app) => {
      if (source && app.job.source.toLowerCase() !== source) return false
      if (status && app.status.toLowerCase() !== status) return false
      if (datePrefix) {
        const updatedDay = app.updated.slice(0, 10)
        if (updatedDay !== datePrefix) return false
      }
      if (query) {
        const haystack = [
          app.job.company,
          app.job.title,
          app.job.source,
          app.status,
          app.receipt ?? '',
          app.outcome ?? '',
        ]
          .join(' ')
          .toLowerCase()
        if (!haystack.includes(query)) return false
      }
      return true
    })
    .sort((a, b) => Date.parse(b.updated) - Date.parse(a.updated))
}

export function groupAttention(items: Attention[]): {
  dueSoon: Attention[]
  decisions: Attention[]
} {
  const dueSoon: Attention[] = []
  const decisions: Attention[] = []
  for (const item of items) {
    if (item.due) {
      dueSoon.push(item)
    } else {
      decisions.push(item)
    }
  }
  dueSoon.sort((a, b) => {
    const aTime = Date.parse(a.due ?? '')
    const bTime = Date.parse(b.due ?? '')
    if (Number.isNaN(aTime) && Number.isNaN(bTime)) return 0
    if (Number.isNaN(aTime)) return 1
    if (Number.isNaN(bTime)) return -1
    return aTime - bTime
  })
  return { dueSoon, decisions }
}

export function getGmailLink(app: Application): string | undefined {
  for (let i = app.events.length - 1; i >= 0; i -= 1) {
    const url = safeHref(app.events[i]?.emailUrl)
    if (url) return url
  }
  return undefined
}

export function isDueUrgent(dueIso?: string, nowMs = Date.now()): boolean {
  if (!dueIso) return false
  const ms = Date.parse(dueIso)
  if (Number.isNaN(ms)) return false
  return ms - nowMs <= 48 * 3_600_000
}

export function jobsSignature(jobs: Job[]): string {
  return JSON.stringify(
    jobs.map((job) => [
      job.id,
      job.title,
      job.company,
      job.url,
      job.source,
      job.location,
      job.mode ?? '',
      job.pay ?? null,
      job.currency ?? '',
      job.period ?? '',
      job.term ?? '',
      job.posted ?? '',
      Boolean(job.closed),
      job.score ?? null,
      job.reasons ?? [],
      job.description ?? '',
    ]),
  )
}

const ATTENTION_ACTION_LABELS: Record<string, string> = {
  manual_handoff: 'Manual handoff',
  reconcile_submission: 'Verify submission',
  needs_answers: 'Add answers',
  apply_failed: 'Review failure',
  deadline: 'Mark done',
  review_unmatched: 'Review alert',
  resolve_conflict: 'Resolve conflict',
  review_match: 'Match application',
}

const ATTENTION_OPTION_LABELS: Record<string, string> = {
  mark_applied: 'Mark applied',
  confirm_submitted: 'Confirm submitted',
  retry_safe: 'Retry submission',
  mark_failed: 'Mark failed',
  retry: 'Retry',
  dismiss: 'Dismiss',
  ignore: 'Ignore alert',
  done: 'Mark done',
  offer: 'Offer',
  rejected: 'Rejected',
  withdrawn: 'Withdrawn',
}

function titleizeKey(raw: string): string {
  const spaced = raw.replace(/[_-]+/g, ' ').trim()
  if (!spaced) return 'Resolve'
  return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

export function humanizeAttentionAction(action: string): string {
  const key = action.trim().toLowerCase()
  return ATTENTION_ACTION_LABELS[key] ?? titleizeKey(action)
}

export function humanizeAttentionOption(
  option: string,
  applications: Application[] = [],
  action?: string,
): string {
  const key = option.trim().toLowerCase()
  if (ATTENTION_OPTION_LABELS[key]) {
    return ATTENTION_OPTION_LABELS[key]
  }
  const app = applications.find((item) => item.id === option || item.job.id === option)
  if (app) {
    return `${app.job.company}: ${app.job.title}`
  }
  if (action === 'review_match') {
    return option.length > 24 ? `${option.slice(0, 21)}...` : option
  }
  return titleizeKey(option)
}

export function attentionLinkLabel(item: Attention): string {
  const href = safeHref(item.url)
  if (!href) return 'Open link'
  if (href.includes('mail.google.com')) return 'Open email'
  if (item.action === 'manual_handoff') return 'Open employer form'
  if (item.action === 'reconcile_submission' || item.action === 'needs_answers' || item.action === 'apply_failed') {
    return 'Open posting'
  }
  if (item.due) return 'Open link'
  return 'Open posting'
}

export function isSingleOptionAction(item: Attention): boolean {
  return Array.isArray(item.options) && item.options.length === 1
}

export function isMultiOptionAction(item: Attention): boolean {
  return Array.isArray(item.options) && item.options.length > 1
}

export function attentionPlaceholder(action: string): string {
  if (action === 'review_match') return 'Select application...'
  if (action === 'resolve_conflict') return 'Select outcome...'
  if (action === 'reconcile_submission') return 'Select verification result...'
  return 'Select action...'
}
