import type {
  Application,
  Attention,
  Filters,
  Job,
  Packet,
  Profile,
  Settings,
} from '../core/types'

export type GmailStatus = {
  connected?: boolean
  email?: string
  lastSync?: string
  error?: string
  label?: string
  [key: string]: unknown
}

export type UsageSummary = {
  spent?: number
  reserved?: number
  limit?: number
  [key: string]: unknown
}

export type BoardFilters = Filters & {
  exclusivePay?: boolean
}

export type BoardState = {
  settings: Settings
  profile: Profile
  jobs: Job[]
  applications: Application[]
  attention: Attention[]
  saved: string[]
  nextScan: string
  scanning: boolean
  lastScan?: string
  workerOnline?: boolean
  gmail: GmailStatus
  usage: UsageSummary
}

export type SearchResponse = {
  jobs: Job[]
  filters: BoardFilters
  clarifications: string[]
}

export type PasteInput = {
  url: string
  title?: string
  company?: string
  description?: string
}

export type ManualApplicationInput = {
  job: Job
  status: string
  date: string
}

export const ROLE_FAMILIES = [
  'Software engineering',
  'Data and ML',
  'Product',
  'Design',
  'Security',
  'Infrastructure',
  'Research',
  'Operations',
] as const

export const EXPERIENCE_LEVELS = [
  'Intern',
  'New grad',
  'Junior',
  'Mid',
  'Senior',
  'Staff',
] as const

export const EMPLOYMENT_TYPES = [
  'Full-time',
  'Part-time',
  'Internship',
  'Contract',
  'Co-op',
] as const

export const WORK_MODES = ['Remote', 'Hybrid', 'On-site'] as const

export const CURRENCIES = ['USD', 'CAD', 'EUR', 'GBP', 'AUD'] as const

export const PAY_PERIODS = ['hour', 'month', 'year'] as const

export const APPLICATION_STATUSES = [
  'Queued',
  'Applied',
  'Under review',
  'Interview',
  'Offer',
  'Withdrawn',
  'Rejected',
] as const

export const PROVIDERS = [
  { value: 'mock', label: 'Offline mock' },
  { value: 'gemini', label: 'Gemini' },
  { value: 'openai', label: 'OpenAI' },
] as const

export const MAX_PAY_BY_PERIOD: Record<string, { max: number; step: number }> = {
  hour: { max: 150, step: 1 },
  month: { max: 20000, step: 250 },
  year: { max: 350000, step: 5000 },
}
