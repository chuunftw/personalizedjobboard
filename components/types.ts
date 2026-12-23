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

export type FilterOption = {
  value: string
  label: string
}

export const ROLE_FAMILIES: readonly FilterOption[] = [
  { value: 'software', label: 'Software engineering' },
  { value: 'data', label: 'Data' },
  { value: 'ml', label: 'ML / AI' },
  { value: 'devops', label: 'DevOps / Infrastructure' },
  { value: 'security', label: 'Security' },
  { value: 'product', label: 'Product' },
  { value: 'design', label: 'Design' },
]

export const EXPERIENCE_LEVELS: readonly FilterOption[] = [
  { value: 'intern', label: 'Intern' },
  { value: 'entry', label: 'Entry / New grad' },
  { value: 'senior', label: 'Senior' },
  { value: 'staff', label: 'Staff / Principal' },
  { value: 'lead', label: 'Lead' },
]

export const EMPLOYMENT_TYPES: readonly FilterOption[] = [
  { value: 'full-time', label: 'Full-time' },
  { value: 'part-time', label: 'Part-time' },
  { value: 'internship', label: 'Internship' },
  { value: 'contract', label: 'Contract' },
  { value: 'co-op', label: 'Co-op' },
]

export const WORK_MODES = ['Remote', 'Hybrid', 'On-site'] as const

export const CURRENCIES = ['USD', 'CAD', 'EUR', 'GBP', 'AUD'] as const

export const PAY_PERIODS = ['hour', 'month', 'year'] as const

export const APPLICATION_STATUSES = [
  'queued',
  'prepared',
  'needs_handoff',
  'needs_answers',
  'submitting',
  'uncertain',
  'failed',
  'applied',
  'received',
  'viewed',
  'assessment',
  'interview',
  'offer',
  'withdrawn',
  'rejected',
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
