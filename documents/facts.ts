import type { Fact } from '../core/types'
import { cleanUnicode } from './hygiene'
import { sha256Hex } from './storage'

export type FactSection =
  | 'contact'
  | 'summary'
  | 'skills'
  | 'experience'
  | 'projects'
  | 'education'
  | 'certifications'
  | 'other'

export type FactProvenance = {
  fileId: string
  fileName: string
  section: FactSection
}

export type StoredMeta = {
  files: Record<string, { id: string; name: string; storedName: string; hash: string; uploadedAt: string }>
  provenance: Record<string, FactProvenance[]>
}

export function emptyMeta(): StoredMeta {
  return { files: {}, provenance: {} }
}

const SECTION_PATTERNS: Array<[FactSection, RegExp]> = [
  ['summary', /^(?:professional\s+)?summary$|^profile$|^objective$|^about$/i],
  ['skills', /^(?:technical\s+)?skills$|^technologies$|^tools(?:\s*&\s*technologies)?$/i],
  ['experience', /^(?:professional\s+|work\s+|relevant\s+)?experience$|^employment(?:\s+history)?$|^work\s+history$/i],
  ['projects', /^(?:selected\s+|technical\s+)?projects$/i],
  ['education', /^education$|^academic\s+background$/i],
  ['certifications', /^certifications?$|^licenses?(?:\s*&\s*certifications?)?$/i],
  ['contact', /^contact(?:\s+info(?:rmation)?)?$/i],
]

function detectSection(line: string): FactSection | null {
  const cleaned = line.replace(/[:\-_=*#]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (cleaned.length < 3 || cleaned.length > 40) return null
  for (const [section, re] of SECTION_PATTERNS) {
    if (re.test(cleaned)) return section
  }
  return null
}

function normalizeForDedup(text: string): string {
  return text
    .toLowerCase()
    .replace(/^[-*•·]+\s*/, '')
    .replace(/[.,;:!?'"`()\[\]{}]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function makeFactId(text: string): string {
  return `f-${sha256Hex(normalizeForDedup(text)).slice(0, 12)}`
}

export function extractFactsFromText(
  rawText: string,
  fileId: string,
  fileName: string,
): Array<{ fact: Fact; section: FactSection }> {
  const cleaned = cleanUnicode(rawText).text
  const lines = cleaned.split(/\r?\n/)
  const out: Array<{ fact: Fact; section: FactSection }> = []
  let section: FactSection = 'other'
  const seenLocal = new Set<string>()

  for (const rawLine of lines) {
    const trimmed = rawLine.trim().replace(/\s+/g, ' ')
    if (!trimmed) continue

    const heading = detectSection(trimmed)
    if (heading) {
      section = heading
      continue
    }

    const stripped = trimmed.replace(/^[-*•·–—]+\s+/, '').trim()
    if (stripped.length < 4) continue

    // Classify obvious contact lines at top of document if section is still 'other'.
    let effectiveSection: FactSection = section
    if (section === 'other' && (/@/.test(stripped) || /\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}/.test(stripped) || /^linkedin\.com|^github\.com/i.test(stripped))) {
      effectiveSection = 'contact'
    }

    const key = normalizeForDedup(stripped)
    if (!key || seenLocal.has(key)) continue
    seenLocal.add(key)

    out.push({
      fact: {
        id: makeFactId(stripped),
        text: stripped,
        source: fileName,
        verified: false,
      },
      section: effectiveSection,
    })
  }

  return out
}

const DATE_RANGE_RE =
  /\b((?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{4}|\d{1,2}\/\d{4}|\d{4})\s*(?:-|–|—|to)\s*((?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{4}|\d{1,2}\/\d{4}|\d{4}|Present|Current)\b/i

const MONTH_MAP: Record<string, string> = {
  jan: '01', january: '01',
  feb: '02', february: '02',
  mar: '03', march: '03',
  apr: '04', april: '04',
  may: '05',
  jun: '06', june: '06',
  jul: '07', july: '07',
  aug: '08', august: '08',
  sep: '09', sept: '09', september: '09',
  oct: '10', october: '10',
  nov: '11', november: '11',
  dec: '12', december: '12',
}

export function normalizeDateToken(token: string): string {
  const trimmed = token.trim()
  if (/^(present|current)$/i.test(trimmed)) return 'present'
  const my = trimmed.match(/^([A-Za-z]+)\s+(\d{4})$/)
  if (my) {
    const mm = MONTH_MAP[my[1].toLowerCase()]
    if (mm) return `${my[2]}-${mm}`
  }
  const slash = trimmed.match(/^(\d{1,2})\/(\d{4})$/)
  if (slash) {
    return `${slash[2]}-${slash[1].padStart(2, '0')}`
  }
  return trimmed
}

function normalizeOrg(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\b(inc|llc|ltd|corp|corporation|co|company|labs?)\b\.?/gi, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

function normalizeTitle(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

type RoleRecord = {
  factId: string
  source: string
  orgRaw: string
  orgNorm: string
  titleRaw: string
  titleNorm: string
  dateRaw: string
  dateNorm: string
  startYear: number | null
  endYear: number | null
}

function parseYear(normDate: string): number | null {
  if (normDate === 'present') return 9999
  const m = normDate.match(/^(\d{4})/)
  return m ? Number(m[1]) : null
}

function rangesOverlap(a: RoleRecord, b: RoleRecord): boolean {
  if (a.startYear === null || a.endYear === null || b.startYear === null || b.endYear === null) {
    return a.dateNorm === b.dateNorm
  }
  return a.startYear <= b.endYear && b.startYear <= a.endYear
}

function parseRoleRecord(fact: Fact): RoleRecord | null {
  const text = fact.text.trim()
  const dateMatch = text.match(DATE_RANGE_RE)
  if (!dateMatch) return null

  const dateRaw = dateMatch[0].trim()
  const dateNorm = `${normalizeDateToken(dateMatch[1])}..${normalizeDateToken(dateMatch[2])}`
  const startYear = parseYear(normalizeDateToken(dateMatch[1]))
  const endYear = parseYear(normalizeDateToken(dateMatch[2]))

  // Strip the date range and surrounding brackets/separators to isolate title & org.
  const withoutDate = text
    .replace(dateMatch[0], '')
    .replace(/\(\s*\)/g, '')
    .replace(/[|\-–—,]+\s*$/, '')
    .replace(/^\s*[|\-–—,]+\s*/, '')
    .trim()

  let titleRaw = ''
  let orgRaw = ''

  const atMatch = withoutDate.match(/^(.+?)\s+(?:at|@)\s+(.+)$/i)
  if (atMatch) {
    titleRaw = atMatch[1].trim()
    orgRaw = atMatch[2].trim()
  } else {
    const parts = withoutDate
      .split(/\s*(?:\||—|–| - |,)\s*/)
      .map(p => p.trim())
      .filter(Boolean)
    if (parts.length < 2) return null
    // Heuristic: if the first segment looks like a role title (Engineer/Developer/Intern/etc.), treat it as title.
    const roleHint = /\b(engineer|developer|intern|analyst|manager|designer|architect|scientist|lead|specialist|coordinator|director|consultant|researcher|associate|administrator|developer)\b/i
    if (roleHint.test(parts[0]) && !roleHint.test(parts[1])) {
      titleRaw = parts[0]
      orgRaw = parts[1]
    } else if (roleHint.test(parts[1]) && !roleHint.test(parts[0])) {
      orgRaw = parts[0]
      titleRaw = parts[1]
    } else {
      titleRaw = parts[0]
      orgRaw = parts[1]
    }
  }

  const orgNorm = normalizeOrg(orgRaw)
  const titleNorm = normalizeTitle(titleRaw)
  if (!orgNorm || !titleNorm || orgNorm.length < 2 || titleNorm.length < 2) return null

  return {
    factId: fact.id,
    source: fact.source,
    orgRaw,
    orgNorm,
    titleRaw,
    titleNorm,
    dateRaw,
    dateNorm,
    startYear,
    endYear,
  }
}

export function recomputeConflicts(facts: Fact[]): Fact[] {
  const records: RoleRecord[] = []
  for (const f of facts) {
    const rec = parseRoleRecord(f)
    if (rec) records.push(rec)
  }

  const conflictMap = new Map<string, string[]>()
  const addConflict = (id: string, msg: string) => {
    const list = conflictMap.get(id) ?? []
    if (!list.includes(msg)) list.push(msg)
    conflictMap.set(id, list)
  }

  for (let i = 0; i < records.length; i++) {
    for (let j = i + 1; j < records.length; j++) {
      const a = records[i]
      const b = records[j]
      if (a.orgNorm !== b.orgNorm) continue

      const sameTitle = a.titleNorm === b.titleNorm
      const sameDate = a.dateNorm === b.dateNorm

      if (sameTitle && !sameDate) {
        const msgA = `Date conflict for ${a.orgRaw} (${a.titleRaw}): "${a.dateRaw}" (${a.source}) vs "${b.dateRaw}" (${b.source})`
        const msgB = `Date conflict for ${b.orgRaw} (${b.titleRaw}): "${b.dateRaw}" (${b.source}) vs "${a.dateRaw}" (${a.source})`
        addConflict(a.factId, msgA)
        addConflict(b.factId, msgB)
      } else if (!sameTitle && (sameDate || rangesOverlap(a, b))) {
        const msgA = `Title conflict for ${a.orgRaw} (${a.dateRaw}): "${a.titleRaw}" (${a.source}) vs "${b.titleRaw}" (${b.source})`
        const msgB = `Title conflict for ${b.orgRaw} (${b.dateRaw}): "${b.titleRaw}" (${b.source}) vs "${a.titleRaw}" (${a.source})`
        addConflict(a.factId, msgA)
        addConflict(b.factId, msgB)
      }
    }
  }

  return facts.map(f => {
    const messages = conflictMap.get(f.id)
    if (messages && messages.length > 0) {
      return { ...f, conflict: messages.join('; ') }
    }
    const { conflict: _unused, ...rest } = f
    return rest
  })
}

export function mergeExtractedFacts(
  existing: Fact[],
  extracted: Array<{ fact: Fact; section: FactSection }>,
  meta: StoredMeta,
  fileId: string,
  fileName: string,
): { facts: Fact[]; meta: StoredMeta } {
  const byNorm = new Map<string, Fact>()
  const outFacts: Fact[] = existing.map(f => {
    const copy = { ...f }
    byNorm.set(normalizeForDedup(f.text), copy)
    return copy
  })

  const nextProvenance: Record<string, FactProvenance[]> = {}
  for (const [k, v] of Object.entries(meta.provenance)) {
    nextProvenance[k] = [...v]
  }

  for (const item of extracted) {
    const key = normalizeForDedup(item.fact.text)
    const found = byNorm.get(key)
    if (found) {
      const provList = nextProvenance[found.id] ?? []
      if (!provList.some(p => p.fileId === fileId)) {
        provList.push({ fileId, fileName, section: item.section })
      }
      nextProvenance[found.id] = provList
      const sources = new Set(
        found.source
          .split(';')
          .map(s => s.trim())
          .filter(Boolean),
      )
      sources.add(fileName)
      found.source = [...sources].join('; ')
    } else {
      let id = item.fact.id
      let counter = 2
      while (outFacts.some(f => f.id === id)) {
        id = `${item.fact.id}-${counter++}`
      }
      const created: Fact = {
        id,
        text: item.fact.text,
        source: fileName,
        verified: false,
      }
      outFacts.push(created)
      byNorm.set(key, created)
      nextProvenance[id] = [{ fileId, fileName, section: item.section }]
    }
  }

  const checked = recomputeConflicts(outFacts)
  return {
    facts: checked,
    meta: { files: { ...meta.files }, provenance: nextProvenance },
  }
}

export function removeFileProvenance(
  facts: Fact[],
  meta: StoredMeta,
  fileId: string,
  fileName?: string,
): { facts: Fact[]; meta: StoredMeta } {
  const nextFiles = { ...meta.files }
  delete nextFiles[fileId]
  const nextProvenance: Record<string, FactProvenance[]> = {}
  const kept: Fact[] = []

  for (const fact of facts) {
    const provList = meta.provenance[fact.id]
    if (!provList || provList.length === 0) {
      // Fact had no tracked upload provenance (e.g., manually added) — keep it unless source matches only this fileName.
      if (fileName && fact.source.trim() === fileName) {
        continue
      }
      kept.push(fact)
      continue
    }

    const remaining = provList.filter(p => p.fileId !== fileId)
    if (remaining.length === 0) {
      // Fact came exclusively from the deleted file — remove it.
      continue
    }

    nextProvenance[fact.id] = remaining
    const uniqueNames = [...new Set(remaining.map(p => p.fileName))]
    kept.push({
      ...fact,
      source: uniqueNames.join('; '),
    })
  }

  return {
    facts: recomputeConflicts(kept),
    meta: { files: nextFiles, provenance: nextProvenance },
  }
}
