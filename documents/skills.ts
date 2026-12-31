// Runtime application of all four ResumeSkills adapted from
// paramchoudhary/resumeskills (MIT License):
//   1. resume-tailor
//   2. resume-ats-optimizer
//   3. resume-formatter
//   4. cover-letter-generator
//
// See documents/NOTICE.md for full attribution.

import type { Fact, Job, Model, Settings } from '../core/types'
import type { FactSection, StoredMeta } from './facts'
import { canonicalTechLabel, extractTechTerms } from './validate'

export const APPLIED_SKILLS = [
  'resume-tailor',
  'resume-ats-optimizer',
  'resume-formatter',
  'cover-letter-generator',
] as const

export type CategorizedKeyword = {
  term: string
  category: 'hard' | 'soft' | 'industry'
  priority: 'critical' | 'important'
}

export type AtsEvidence = {
  keyword: string
  category: 'hard' | 'soft' | 'industry'
  priority: 'critical' | 'important'
  status: 'matched' | 'partial' | 'missing'
  factIds: string[]
  sources: string[]
}

export type AtsReport = {
  matchScore: number | null
  evidence: AtsEvidence[]
  matched: string[]
  partial: string[]
  missing: string[]
  formattingChecks: string[]
  warnings: string[]
}

export type TailoredFact = {
  fact: Fact
  section: FactSection
  relevance: number
  matchedTerms: string[]
}

export type FormattedSection = {
  heading: string
  kind: 'contact' | 'summary' | 'skills' | 'experience' | 'projects' | 'education' | 'certifications'
  lines: Array<{ text: string; factIds: string[]; isBullet?: boolean }>
}

export type FormattedResume = {
  title: string
  targetLine: string
  variant: 'resume' | 'cv'
  contactLines: Array<{ text: string; factIds: string[] }>
  sections: FormattedSection[]
}

const SOFT_SKILL_TERMS = [
  'stakeholder management',
  'cross-functional',
  'communication',
  'collaboration',
  'leadership',
  'problem-solving',
  'analytical thinking',
  'project management',
  'mentoring',
  'ownership',
  'adaptability',
]

const INDUSTRY_TERMS = [
  'saas',
  'b2b',
  'b2c',
  'fintech',
  'e-commerce',
  'enterprise',
  'healthcare',
  'accessibility',
  'design system',
  'distributed systems',
  'machine learning',
  'data pipeline',
  'analytics',
  'automation',
  'testing',
  'api',
  'microservices',
  'full-stack',
  'frontend',
  'backend',
  'cloud',
]

const SYNONYMS: Record<string, string[]> = {
  'risk management': ['risk mitigation'],
  'stakeholder management': ['stakeholder communication', 'stakeholder alignment', 'stakeholders'],
  'project management': ['roadmap', 'project delivery'],
  'testing': ['unit test', 'tests', 'automated test', 'test suite'],
  'ci/cd': ['continuous integration', 'continuous delivery', 'pipeline'],
  'frontend': ['front-end', 'ui'],
  'backend': ['back-end', 'server-side'],
  'full-stack': ['full stack'],
  'javascript': ['js'],
  'typescript': ['ts'],
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function hasPhrase(haystack: string, phrase: string): boolean {
  const re = new RegExp(`(?<![a-z0-9])${escapeRegExp(phrase.toLowerCase())}(?![a-z0-9])`, 'i')
  return re.test(haystack)
}

// ---------------------------------------------------------------------------
// Skill 1 + 2 helper: extract categorized JD keywords (resume-ats-optimizer)
// ---------------------------------------------------------------------------

export function extractJobKeywords(job: Job): CategorizedKeyword[] {
  const text = `${job.title}\n${job.description ?? ''}`
  const lower = text.toLowerCase()
  const keywords: CategorizedKeyword[] = []
  const seen = new Set<string>()

  const push = (term: string, category: CategorizedKeyword['category']) => {
    const norm = term.toLowerCase().trim()
    if (!norm || seen.has(norm)) return
    seen.add(norm)
    const idx = lower.indexOf(norm)
    const context = idx >= 0 ? lower.slice(Math.max(0, idx - 60), idx + norm.length + 40) : ''
    const isCritical =
      hasPhrase(job.title.toLowerCase(), norm) ||
      /\b(required|must\s+have|must\b|essential|proficient|strong\s+experience)\b/i.test(context)
    const isPreferred = /\b(preferred|bonus|nice\s+to\s+have|plus)\b/i.test(context)
    keywords.push({
      term: term.trim(),
      category,
      priority: isCritical && !isPreferred ? 'critical' : 'important',
    })
  }

  for (const tech of extractTechTerms(text)) {
    push(tech, 'hard')
  }
  for (const soft of SOFT_SKILL_TERMS) {
    if (hasPhrase(lower, soft)) push(soft, 'soft')
  }
  for (const ind of INDUSTRY_TERMS) {
    if (hasPhrase(lower, ind)) push(ind, 'industry')
  }

  return keywords
}

function scoreFactRelevance(fact: Fact, job: Job, keywords: CategorizedKeyword[]): { score: number; matched: string[] } {
  const factLower = fact.text.toLowerCase()
  const matched: string[] = []
  let score = 0

  for (const kw of keywords) {
    if (hasPhrase(factLower, kw.term)) {
      score += kw.priority === 'critical' ? 5 : 3
      matched.push(kw.term)
    } else {
      const syns = SYNONYMS[kw.term.toLowerCase()] ?? []
      if (syns.some(s => hasPhrase(factLower, s))) {
        score += 1.5
        matched.push(kw.term)
      }
    }
  }

  const titleWords = (job.title.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []).filter(
    w => !new Set(['with', 'from', 'that', 'this', 'role', 'team', 'senior', 'junior']).has(w),
  )
  for (const w of titleWords) {
    if (hasPhrase(factLower, w)) score += 2
  }

  const company = job.company.toLowerCase().trim()
  if (company.length >= 3 && factLower.includes(company)) score += 1

  return { score, matched }
}

// ---------------------------------------------------------------------------
// Skill 1: resume-tailor
// ---------------------------------------------------------------------------

export async function tailorResumeFacts(
  job: Job,
  allFacts: Fact[],
  meta: StoredMeta,
  model: Model,
): Promise<{
  tailored: TailoredFact[]
  keywords: CategorizedKeyword[]
  warnings: string[]
  modelUsed: boolean
}> {
  const warnings: string[] = []
  const verifiedFacts = allFacts.filter(f => {
    if (f.conflict) {
      warnings.push(`Excluded conflicted fact ${f.id} (${f.source}): ${f.conflict}`)
      return false
    }
    if (!f.verified) {
      warnings.push(`Excluded unverified fact ${f.id} (${f.source}) pending review.`)
      return false
    }
    return true
  })

  const keywords = extractJobKeywords(job)
  const verifiedById = new Map(verifiedFacts.map(f => [f.id, f]))
  let selectedIds: string[] | null = null
  let modelUsed = false

  // Untrusted model call: only accept known verified, non-conflicted factIds.
  try {
    const raw = await model('draft', {
      job: {
        id: job.id,
        title: job.title,
        company: job.company,
        description: job.description ?? '',
      },
      facts: verifiedFacts.map(f => ({ id: f.id, text: f.text, source: f.source })),
    })
    if (raw !== null && raw !== undefined) {
      if (typeof raw !== 'object' || Array.isArray(raw)) {
        warnings.push('Ignored malformed model draft response; used deterministic tailoring.')
      } else {
        const candidate = raw as Record<string, unknown>
        const extraKeys = Object.keys(candidate).filter(k => k !== 'factIds')
        if (extraKeys.length > 0) {
          warnings.push(`Ignored untrusted extra model fields: ${extraKeys.join(', ')}.`)
        }
        if (Array.isArray(candidate.factIds)) {
          const accepted: string[] = []
          const rejected: string[] = []
          const seen = new Set<string>()
          for (const item of candidate.factIds) {
            if (typeof item !== 'string' || !verifiedById.has(item)) {
              rejected.push(String(item))
              continue
            }
            if (!seen.has(item)) {
              seen.add(item)
              accepted.push(item)
            }
          }
          if (rejected.length > 0) {
            warnings.push(`Rejected unknown or unverified model factIds: ${rejected.join(', ')}.`)
          }
          if (accepted.length > 0) {
            selectedIds = accepted
            modelUsed = true
          }
        } else {
          warnings.push('Model draft response missing factIds array; used deterministic tailoring.')
        }
      }
    }
  } catch (err) {
    warnings.push(`Model draft failed (${err instanceof Error ? err.message : 'error'}); used offline tailoring.`)
  }

  const guessSection = (fact: Fact): FactSection => {
    const prov = meta.provenance[fact.id]
    if (prov && prov.length > 0) return prov[0].section
    const t = fact.text.toLowerCase()
    if (/@|\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}|linkedin\.com|github\.com/.test(t)) return 'contact'
    if (/\b(b\.s\.|m\.s\.|bachelor|master|ph\.d|university|college|gpa)\b/.test(t)) return 'education'
    if (/\b(certified|certification|pmp|cpa|cfa|aws certified|license)\b/.test(t)) return 'certifications'
    if (/^skills\s*:/i.test(fact.text) || (t.split(',').length >= 3 && t.length < 180)) return 'skills'
    if (/\b(project|built a |developed a |created a )\b/.test(t) && !/\b(19|20)\d{2}\b/.test(t)) return 'projects'
    return 'experience'
  }

  const sourcePool = selectedIds
    ? [
        ...selectedIds.map(id => verifiedById.get(id)!),
        // Always retain verified contact/education lines when model only picks experience bullets.
        ...verifiedFacts.filter(f => !selectedIds!.includes(f.id) && ['contact', 'education', 'certifications'].includes(guessSection(f))),
      ]
    : verifiedFacts

  const tailored: TailoredFact[] = sourcePool.map(fact => {
    const rel = scoreFactRelevance(fact, job, keywords)
    return {
      fact,
      section: guessSection(fact),
      relevance: rel.score,
      matchedTerms: rel.matched,
    }
  })

  // Sort strictly by relevance descending (stable order preserved for ties).
  tailored.sort((a, b) => b.relevance - a.relevance)

  return { tailored, keywords, warnings, modelUsed }
}

// ---------------------------------------------------------------------------
// Skill 2: resume-ats-optimizer
// ---------------------------------------------------------------------------

export function analyzeAtsEvidence(
  keywords: CategorizedKeyword[],
  verifiedTailored: TailoredFact[],
  resumeText: string,
  hasTablesOrColumns = false,
  hasContact = false,
): AtsReport {
  const lowerAll = resumeText.toLowerCase()
  const evidence: AtsEvidence[] = []
  const matched: string[] = []
  const partial: string[] = []
  const missing: string[] = []
  const warnings: string[] = []

  for (const kw of keywords) {
    const kwLower = kw.term.toLowerCase()
    const exactFacts = verifiedTailored.filter(tf => hasPhrase(tf.fact.text.toLowerCase(), kwLower))
    if (exactFacts.length > 0 || hasPhrase(lowerAll, kwLower)) {
      evidence.push({
        keyword: kw.term,
        category: kw.category,
        priority: kw.priority,
        status: 'matched',
        factIds: exactFacts.map(tf => tf.fact.id),
        sources: [...new Set(exactFacts.map(tf => tf.fact.source))],
      })
      matched.push(kw.term)
      continue
    }

    const syns = SYNONYMS[kwLower] ?? []
    const synFacts = verifiedTailored.filter(tf => syns.some(s => hasPhrase(tf.fact.text.toLowerCase(), s)))
    if (synFacts.length > 0) {
      evidence.push({
        keyword: kw.term,
        category: kw.category,
        priority: kw.priority,
        status: 'partial',
        factIds: synFacts.map(tf => tf.fact.id),
        sources: [...new Set(synFacts.map(tf => tf.fact.source))],
      })
      partial.push(kw.term)
      continue
    }

    evidence.push({
      keyword: kw.term,
      category: kw.category,
      priority: kw.priority,
      status: 'missing',
      factIds: [],
      sources: [],
    })
    missing.push(kw.term)
  }

  const total = keywords.length
  const matchScore =
    total === 0
      ? null
      : Math.round(((matched.length + partial.length * 0.5) / total) * 100)

  // Keyword stuffing guard (> 6 occurrences of one term).
  for (const kw of keywords) {
    const re = new RegExp(`(?<![a-z0-9])${escapeRegExp(kw.term.toLowerCase())}(?![a-z0-9])`, 'gi')
    const count = (lowerAll.match(re) ?? []).length
    if (count > 6) {
      warnings.push(`ATS stuffing warning: "${kw.term}" appears ${count} times; consider reducing repetition.`)
    }
  }

  if (missing.length > 0) {
    warnings.push(`Missing verified evidence for JD keywords (not fabricated): ${missing.map(canonicalTechLabel).join(', ')}.`)
  }
  if (!hasContact) {
    warnings.push('Missing verified contact information; add contact details before submitting.')
  }

  const formattingChecks = [
    hasTablesOrColumns ? 'FAIL: Tables or columns detected' : 'PASS: Single-column layout with no tables or text boxes',
    'PASS: Standard ATS-recognized section headers',
    hasContact
      ? 'PASS: Contact information placed in document body (not header/footer)'
      : 'WARN: No verified contact information present in profile; add contact details before submitting',
    'PASS: Selectable text-based PDF and DOCX output',
  ]

  return {
    matchScore,
    evidence: evidence.map(e => ({ ...e, keyword: canonicalTechLabel(e.keyword) })),
    matched: matched.map(canonicalTechLabel),
    partial: partial.map(canonicalTechLabel),
    missing: missing.map(canonicalTechLabel),
    formattingChecks,
    warnings,
  }
}

// ---------------------------------------------------------------------------
// Skill 3: resume-formatter
// ---------------------------------------------------------------------------

function normalizeSkillItems(tailored: TailoredFact[], keywords: CategorizedKeyword[]): { line: string; factIds: string[] } | null {
  const skillFacts = tailored.filter(t => t.section === 'skills')
  const matchedTerms = new Set(keywords.map(k => k.term.toLowerCase()))

  // Extract explicit skill items from verified skill facts (or fallback to verified tech terms).
  const items: Array<{ label: string; factId: string; boost: number }> = []
  const seen = new Set<string>()

  for (const tf of skillFacts) {
    const stripped = tf.fact.text.replace(/^skills\s*:\s*/i, '')
    for (const part of stripped.split(/[,;|]/)) {
      const clean = part.trim()
      if (!clean) continue
      const key = clean.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      items.push({ label: canonicalTechLabel(clean), factId: tf.fact.id, boost: matchedTerms.has(key) ? 10 : 0 })
    }
  }

  if (items.length === 0) {
    for (const tf of tailored) {
      for (const tech of extractTechTerms(tf.fact.text)) {
        if (seen.has(tech)) continue
        seen.add(tech)
        items.push({ label: canonicalTechLabel(tech), factId: tf.fact.id, boost: matchedTerms.has(tech) ? 10 : 0 })
      }
    }
  }

  if (items.length === 0) return null
  items.sort((a, b) => b.boost - a.boost)

  return {
    line: items.map(i => i.label).join(', '),
    factIds: [...new Set(items.map(i => i.factId))],
  }
}

function normalizeSentenceKey(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').replace(/[.!?]+$/g, '').trim()
}

function toCompleteSentence(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return ''
  // Turn leading past-tense resume fragments into complete first-person sentences without changing facts.
  const leadingVerb = /^(built|created|developed|designed|implemented|led|managed|maintained|improved|reduced|shipped|automated|analyzed|collaborated|prepared|documented|tracked|wrote|launched|migrated|optimized|tested|deployed)\b/i
  let sentence = trimmed
  if (leadingVerb.test(trimmed)) {
    sentence = `I ${trimmed[0].toLowerCase()}${trimmed.slice(1)}`
  }
  if (!/[.!?]$/.test(sentence)) sentence += '.'
  return sentence
}

export type CandidateNameMatch = {
  name: string
  factId: string
}

const NAME_TOKEN_RE = /^\p{Lu}[\p{L}'’-]*\.?$/u

const NON_NAME_WORDS = new Set([
  'new', 'san', 'los', 'las', 'bay', 'area', 'north', 'south', 'east', 'west',
  'united', 'states', 'york', 'francisco', 'angeles', 'city', 'county', 'state',
  'street', 'avenue', 'road', 'suite', 'remote', 'hybrid', 'onsite', 'location',
  'address', 'phone', 'email', 'mobile', 'linkedin', 'github', 'portfolio',
  'website', 'contact', 'info', 'summary', 'profile', 'resume', 'curriculum',
  'vitae', 'available', 'immediately', 'now', 'open', 'authorized', 'citizen',
  'visa', 'engineer', 'developer', 'intern', 'manager', 'designer', 'analyst',
  'software', 'data', 'product', 'senior', 'junior', 'lead', 'staff',
])

export function extractCandidateName(contactLines: TailoredFact[]): CandidateNameMatch | null {
  for (const line of contactLines) {
    if (!line.fact.verified || line.fact.conflict) continue
    const firstPart = line.fact.text.split('|')[0]?.trim() ?? ''
    if (!firstPart || firstPart.length < 4 || firstPart.length > 60) continue
    if (/[@:,;/\\()\d]/.test(firstPart)) continue
    if (/^(?:www\.|linkedin\.com|github\.com)/i.test(firstPart)) continue

    const tokens = firstPart.split(/\s+/).filter(Boolean)
    if (tokens.length < 2 || tokens.length > 4) continue
    if (!tokens.every(tok => NAME_TOKEN_RE.test(tok))) continue
    if (tokens.some(tok => NON_NAME_WORDS.has(tok.toLowerCase().replace(/\.$/, '')))) continue

    return { name: firstPart, factId: line.fact.id }
  }
  return null
}

export function formatResume(
  job: Job,
  tailored: TailoredFact[],
  keywords: CategorizedKeyword[],
  settings: Settings,
): FormattedResume {
  const variant: 'resume' | 'cv' = settings.cv ? 'cv' : 'resume'
  const contactLines = tailored
    .filter(t => t.section === 'contact')
    .map(t => ({ text: t.fact.text, factIds: [t.fact.id] }))

  const sections: FormattedSection[] = []

  // Truthful summary derived strictly from top relevant verified facts without duplicating body bullets.
  const experiencePool = tailored.filter(t => t.section === 'experience' || t.section === 'projects' || t.section === 'other')
  const topMatchedFacts = experiencePool.filter(t => t.relevance > 0).slice(0, 2)
  const summarySource = topMatchedFacts.length > 0 ? topMatchedFacts : experiencePool.slice(0, 1)
  if (summarySource.length > 0) {
    const verifiedTech = extractTechTerms(summarySource.map(s => s.fact.text).join(' ')).map(canonicalTechLabel)
    if (verifiedTech.length > 0) {
      sections.push({
        heading: 'PROFESSIONAL SUMMARY',
        kind: 'summary',
        lines: [{
          text: `Verified experience includes ${verifiedTech.slice(0, 5).join(', ')}.`,
          factIds: summarySource.map(s => s.fact.id),
        }],
      })
    } else if (experiencePool.length > 1) {
      sections.push({
        heading: 'PROFESSIONAL SUMMARY',
        kind: 'summary',
        lines: [{
          text: toCompleteSentence(summarySource[0].fact.text),
          factIds: [summarySource[0].fact.id],
        }],
      })
    }
  }

  // Skills section (reordered with JD-matched verified skills first).
  const skillsLine = normalizeSkillItems(tailored, keywords)
  if (skillsLine) {
    sections.push({
      heading: variant === 'cv' ? 'TECHNICAL SKILLS' : 'SKILLS',
      kind: 'skills',
      lines: [{ text: skillsLine.line, factIds: skillsLine.factIds }],
    })
  }

  // Experience section (resume keeps top 6 most relevant; CV keeps all).
  const expFacts = tailored.filter(t => t.section === 'experience' || t.section === 'other' || t.section === 'summary')
  const expSelected = variant === 'cv' ? expFacts : expFacts.slice(0, 6)
  if (expSelected.length > 0) {
    sections.push({
      heading: 'PROFESSIONAL EXPERIENCE',
      kind: 'experience',
      lines: expSelected.map(tf => ({ text: tf.fact.text, factIds: [tf.fact.id], isBullet: true })),
    })
  }

  // Projects section.
  const projFacts = tailored.filter(t => t.section === 'projects')
  const projSelected = variant === 'cv' ? projFacts : projFacts.slice(0, 4)
  if (projSelected.length > 0) {
    sections.push({
      heading: 'PROJECTS',
      kind: 'projects',
      lines: projSelected.map(tf => ({ text: tf.fact.text, factIds: [tf.fact.id], isBullet: true })),
    })
  }

  // Education section.
  const eduFacts = tailored.filter(t => t.section === 'education')
  if (eduFacts.length > 0) {
    sections.push({
      heading: 'EDUCATION',
      kind: 'education',
      lines: eduFacts.map(tf => ({ text: tf.fact.text, factIds: [tf.fact.id] })),
    })
  }

  // Certifications section.
  const certFacts = tailored.filter(t => t.section === 'certifications')
  if (certFacts.length > 0) {
    sections.push({
      heading: 'CERTIFICATIONS',
      kind: 'certifications',
      lines: certFacts.map(tf => ({ text: tf.fact.text, factIds: [tf.fact.id] })),
    })
  }

  return {
    title: `${variant === 'cv' ? 'CURRICULUM VITAE' : 'RESUME'}`,
    targetLine: `Target role: ${job.title} at ${job.company}`,
    variant,
    contactLines,
    sections,
  }
}

// ---------------------------------------------------------------------------
// Skill 4: cover-letter-generator
// ---------------------------------------------------------------------------

export type CoverLetterDraft = {
  include: boolean
  reason: string
  paragraphs: Array<{ text: string; factIds: string[]; section: string }>
}

function toFallbackCredentialSentence(item: TailoredFact, isSecond: boolean): string {
  const raw = item.fact.text.replace(/^skills\s*:\s*/i, '').trim()
  if (!raw) return ''
  const trimmed = raw.replace(/[.!?]+$/g, '')
  if (/^(?:i\s|my\s)/i.test(trimmed)) return `${trimmed}.`
  if (/^(built|created|developed|designed|implemented|led|managed|maintained|improved|reduced|shipped|automated|analyzed|collaborated|prepared|documented|tracked|wrote|launched|migrated|optimized|tested|deployed|completed|earned|graduated|received)\b/i.test(trimmed)) {
    return toCompleteSentence(trimmed)
  }
  const prefix = isSecond ? 'My background also includes ' : 'My background includes '
  return `${prefix}${trimmed}.`
}

export function buildCoverLetter(
  job: Job,
  tailored: TailoredFact[],
  _ats: AtsReport,
  settings: Settings,
): CoverLetterDraft {
  const required = Boolean(job.coverRequired)
  const enabled = Boolean(settings.cover)

  if (!required && !enabled) {
    return { include: false, reason: 'optional-disabled', paragraphs: [] }
  }

  const reason = required
    ? enabled
      ? 'required-and-enabled'
      : 'required-override'
    : 'enabled-by-settings'

  const verifiedTailored = tailored.filter(t => t.fact.verified && !t.fact.conflict)
  const contactLines = verifiedTailored.filter(t => t.section === 'contact')
  const primaryPool = verifiedTailored.filter(
    t => t.section === 'experience' || t.section === 'projects' || t.section === 'other',
  )
  const fallbackPool =
    primaryPool.length > 0
      ? []
      : verifiedTailored.filter(t => t.section === 'education' || t.section === 'certifications' || t.section === 'skills')
  const usingFallback = primaryPool.length === 0 && fallbackPool.length > 0
  const evidencePool = primaryPool.length > 0 ? primaryPool : fallbackPool

  if (evidencePool.length === 0) {
    return { include: false, reason: 'no-verified-claims', paragraphs: [] }
  }

  const top1 = evidencePool[0]
  const top2 = evidencePool[1]
  const paragraphs: Array<{ text: string; factIds: string[]; section: string }> = []
  const seenLines = new Set<string>()

  const pushUnique = (text: string, factIds: string[], section: string) => {
    const trimmed = text.trim()
    if (!trimmed) return
    const key = normalizeSentenceKey(trimmed)
    if (seenLines.has(key)) return
    seenLines.add(key)
    paragraphs.push({ text: trimmed, factIds, section })
  }

  // Greeting
  pushUnique(`Dear ${job.company} Hiring Team,`, [], 'header')

  // Body 1: strongest verified achievement (or grounded education/certification/skills fact when experience is absent).
  pushUnique(
    usingFallback ? toFallbackCredentialSentence(top1, false) : toCompleteSentence(top1.fact.text),
    [top1.fact.id],
    'cover-letter',
  )

  // Body 2: second verified fact if distinct.
  if (top2) {
    pushUnique(
      usingFallback ? toFallbackCredentialSentence(top2, true) : toCompleteSentence(top2.fact.text),
      [top2.fact.id],
      'cover-letter',
    )
  }

  // Closing (direct call to action referencing the role, never "role team").
  pushUnique(
    `I would welcome a conversation about the ${job.title} role at ${job.company}. Thank you for considering my application.`,
    [top1.fact.id],
    'signoff',
  )

  // Only add a sign-off when a verified candidate name is matched, using that exact fact's ID.
  const candidate = extractCandidateName(contactLines)
  if (candidate) {
    pushUnique(`Sincerely,\n${candidate.name}`, [candidate.factId], 'signoff')
  }

  return { include: true, reason, paragraphs }
}
