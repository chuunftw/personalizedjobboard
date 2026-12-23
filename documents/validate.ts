// Post-edit claim validation: ensures every candidate claim, number, date,
// and keyword in generated resume/cover-letter prose traces to verified profile
// facts or answers. Rejects invented facts, numbers, and keywords.

import type { Fact, Job } from '../core/types'

export type ClaimItem = {
  text: string
  factIds: string[]
  section: string
}

export type RejectedClaim = {
  section: string
  text: string
  reason: string
}

export type ValidationResult = {
  accepted: ClaimItem[]
  rejected: RejectedClaim[]
  usedFactIds: string[]
}

const NUMBER_TOKEN_RE = /\$?\d+(?:[.,]\d+)*(?:%|K|M|B|\+)?/gi

// Canonical capitalization for technical / industry keywords.
const CANONICAL_TECH_TERMS = [
  'TypeScript', 'JavaScript', 'Python', 'Java', 'Go', 'Golang', 'Rust', 'C++', 'C#', 'Ruby', 'PHP', 'Swift', 'Kotlin',
  'SQL', 'PostgreSQL', 'MySQL', 'SQLite', 'MongoDB', 'Redis', 'GraphQL', 'REST', 'gRPC',
  'React', 'Next.js', 'Vue', 'Angular', 'Svelte', 'Node.js', 'Deno', 'Django', 'Flask', 'FastAPI', 'Spring', 'Express',
  'AWS', 'GCP', 'Azure', 'Docker', 'Kubernetes', 'Terraform', 'Ansible', 'Jenkins', 'GitHub Actions', 'CI/CD',
  'Kafka', 'RabbitMQ', 'Spark', 'Airflow', 'Snowflake', 'BigQuery', 'Tableau', 'Looker', 'Power BI',
  'Salesforce', 'HubSpot', 'Jira', 'Figma', 'Pandas', 'NumPy', 'PyTorch', 'TensorFlow', 'Scikit-learn',
  'Linux', 'Git', 'Agile', 'Scrum', 'PMP', 'CPA', 'CFA', 'HIPAA', 'SOC 2', 'GDPR', 'OSHA', 'Six Sigma', 'Kanban',
  'HTML', 'CSS', 'Tailwind', 'Playwright', 'Jest', 'Vitest', 'Cypress',
] as const

const CANONICAL_TECH_MAP = new Map<string, string>(
  CANONICAL_TECH_TERMS.map(term => [term.toLowerCase().replace(/\s+/g, ' '), term]),
)

export function canonicalTechLabel(term: string): string {
  const key = term.trim().toLowerCase().replace(/\s+/g, ' ')
  return CANONICAL_TECH_MAP.get(key) ?? term.trim()
}

// Common technical / industry keyword patterns that should never appear invented in a candidate claim.
const TECH_TERM_RE =
  /\b(?:TypeScript|JavaScript|Python|Java|Go|Golang|Rust|C\+\+|C#|Ruby|PHP|Swift|Kotlin|SQL|PostgreSQL|MySQL|SQLite|MongoDB|Redis|GraphQL|REST|gRPC|React|Next\.js|Vue|Angular|Svelte|Node\.js|Deno|Django|Flask|FastAPI|Spring|Express|AWS|GCP|Azure|Docker|Kubernetes|Terraform|Ansible|Jenkins|GitHub\s+Actions|CI\/CD|Kafka|RabbitMQ|Spark|Airflow|Snowflake|BigQuery|Tableau|Looker|Power\s*BI|Salesforce|HubSpot|Jira|Figma|Pandas|NumPy|PyTorch|TensorFlow|Scikit-learn|Linux|Git|Agile|Scrum|PMP|CPA|CFA|HIPAA|SOC\s*2|GDPR|OSHA|Six\s+Sigma|Kanban|HTML|CSS|Tailwind|Playwright|Jest|Vitest|Cypress)\b/gi

const DATE_YEAR_RE = /\b(19\d{2}|20\d{2})\b/g

function tokenizeContent(text: string): string[] {
  const stop = new Set([
    'my', 'me', 'we', 'us', 'at', 'on', 'in', 'to', 'of', 'by', 'as', 'is', 'it',
    'or', 'an', 'be', 'do', 'so', 'up', 'no', 'if',
    'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'our',
    'have', 'has', 'had', 'are', 'was', 'were', 'been', 'will', 'would', 'can',
    'could', 'about', 'across', 'also', 'more', 'most', 'very', 'well', 'such',
    'role', 'team', 'work', 'worked', 'working', 'company', 'position', 'job',
    'experience', 'skills', 'using', 'used', 'use', 'built', 'build', 'made',
    'years', 'year', 'new', 'over', 'than', 'then', 'when', 'where', 'which',
    'while', 'both', 'each', 'some', 'many', 'including', 'through', 'well',
    'strong', 'help', 'bring', 'contributed', 'deliver', 'delivered', 'focus',
    'align', 'aligned', 'match', 'matched', 'applying', 'application', 'thank',
    'sincerely', 'dear', 'hiring', 'manager', 'regards', 'hello', 'discuss',
    'welcome', 'chance', 'opportunity', 'team', 'background', 'relevant',
    'opening', 'focuses', 'matches', 'verified', 'connects', 'directly',
    'already', 'shipped', 'includes', 'posting', 'covers', 'overlap', 'notes',
  ])
  return (text.toLowerCase().match(/[\p{L}\p{N}+#./-]+/gu) ?? [])
    .map(w => w.replace(/^[./-]+|[./-]+$/g, ''))
    .filter(w => w.length >= 2 && !stop.has(w))
}

function normalizeNumber(token: string): string {
  return token.toLowerCase().replace(/,/g, '')
}

export function extractNumbers(text: string): string[] {
  return (text.match(NUMBER_TOKEN_RE) ?? []).map(normalizeNumber)
}

export function extractTechTerms(text: string): string[] {
  const set = new Set<string>()
  for (const m of text.matchAll(TECH_TERM_RE)) {
    set.add(m[0].toLowerCase().replace(/\s+/g, ' '))
  }
  return [...set]
}

export function extractYears(text: string): string[] {
  return text.match(DATE_YEAR_RE) ?? []
}

function isContactOrHeaderLine(section: string): boolean {
  return section === 'contact' || section === 'header' || section === 'signoff'
}

export function validateClaims(
  claims: ClaimItem[],
  verifiedFacts: Fact[],
  answers: Record<string, string>,
  job: Job,
): ValidationResult {
  const factById = new Map<string, Fact>()
  for (const f of verifiedFacts) {
    if (f.verified && !f.conflict) {
      factById.set(f.id, f)
    }
  }

  const allAllowedText = [
    ...[...factById.values()].map(f => f.text),
    ...Object.values(answers),
  ].join(' \n ')

  const allowedNumbers = new Set(extractNumbers(allAllowedText))
  const allowedYears = new Set(extractYears(allAllowedText))
  const allowedTech = new Set(extractTechTerms(allAllowedText))
  const allowedTokens = new Set(tokenizeContent(allAllowedText))
  // Job title & company may be referenced accurately in summary/cover-letter context (not as fake past roles/skills).
  const jobMetaTokens = new Set(tokenizeContent(`${job.title} ${job.company}`))
  const jobMetaNumbers = new Set(extractNumbers(`${job.title} ${job.company}`))

  const accepted: ClaimItem[] = []
  const rejected: RejectedClaim[] = []
  const usedFactIds = new Set<string>()

  for (const claim of claims) {
    const trimmed = claim.text.trim()
    if (!trimmed) continue

    if (isContactOrHeaderLine(claim.section)) {
      // Even contact/header lines must reference verified facts or job metadata.
      const validIds = claim.factIds.filter(id => factById.has(id))
      for (const id of validIds) usedFactIds.add(id)
      accepted.push({ ...claim, text: trimmed, factIds: validIds })
      continue
    }

    const backingFacts = claim.factIds
      .map(id => factById.get(id))
      .filter((f): f is Fact => Boolean(f))

    if (backingFacts.length === 0) {
      rejected.push({
        section: claim.section,
        text: trimmed,
        reason: 'Unsupported claim: no verified, non-conflicted fact IDs attached.',
      })
      continue
    }

    const backingText = backingFacts.map(f => f.text).join(' \n ')
    const backingNumbers = new Set(extractNumbers(backingText))
    const backingYears = new Set(extractYears(backingText))
    const backingTech = new Set(extractTechTerms(backingText))
    const backingTokens = new Set(tokenizeContent(backingText))

    // 1. Reject invented years/dates.
    const claimYears = extractYears(trimmed)
    const inventedYear = claimYears.find(y => {
      if (backingYears.has(y)) return false
      if (claim.section === 'summary' && allowedYears.has(y)) return false
      return true
    })
    if (inventedYear) {
      rejected.push({
        section: claim.section,
        text: trimmed,
        reason: `Invented or altered year "${inventedYear}" is not present in the backing verified fact(s).`,
      })
      continue
    }

    // 2. Reject invented or altered numbers / metrics / percentages / currency.
    const claimNumbers = extractNumbers(trimmed)
    const inventedNumber = claimNumbers.find(num => {
      if (backingNumbers.has(num)) return false
      if (claim.section === 'cover-letter' && jobMetaNumbers.has(num)) return false
      if (claim.section === 'summary' && allowedNumbers.has(num)) return false
      return true
    })
    if (inventedNumber) {
      rejected.push({
        section: claim.section,
        text: trimmed,
        reason: `Invented or altered number "${inventedNumber}" is not present in the backing verified fact(s).`,
      })
      continue
    }

    // 3. Reject invented technical keywords/certifications not in backing facts.
    const claimTech = extractTechTerms(trimmed)
    const inventedTech = claimTech.find(term => {
      if (backingTech.has(term)) return false
      if ((claim.section === 'summary' || claim.section === 'cover-letter') && allowedTech.has(term)) {
        return false
      }
      return true
    })
    if (inventedTech) {
      rejected.push({
        section: claim.section,
        text: trimmed,
        reason: `Invented keyword "${inventedTech}" is not supported by the verified profile facts.`,
      })
      continue
    }

    // 4. Content overlap check against backing facts (+ job title/company for cover-letter/summary).
    const claimTokens = tokenizeContent(trimmed)
    if (claimTokens.length > 0) {
      const supportedCount = claimTokens.filter(tok => {
        if (backingTokens.has(tok) || allowedTokens.has(tok)) return true
        if ((claim.section === 'summary' || claim.section === 'cover-letter') && jobMetaTokens.has(tok)) {
          return true
        }
        return false
      }).length
      const overlap = supportedCount / claimTokens.length
      if (overlap < 0.65) {
        rejected.push({
          section: claim.section,
          text: trimmed,
          reason: `Unsupported claim: only ${Math.round(overlap * 100)}% of content tokens trace to verified facts.`,
        })
        continue
      }
    }

    for (const f of backingFacts) usedFactIds.add(f.id)
    accepted.push({
      section: claim.section,
      text: trimmed,
      factIds: backingFacts.map(f => f.id),
    })
  }

  return {
    accepted,
    rejected,
    usedFactIds: [...usedFactIds],
  }
}
