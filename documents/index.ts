import { extname } from 'node:path'
import { get, list, put, settings, type DB } from '../core/store'
import type { Fact, Job, Model, Packet, Profile } from '../core/types'
import { extractDocxText, renderCoverLetterDocx, renderResumeDocx } from './docx'
import {
  emptyMeta,
  extractFactsFromText,
  mergeExtractedFacts,
  recomputeConflicts,
  removeFileProvenance,
  type StoredMeta,
} from './facts'
import { cleanAndHumanizeProse, cleanUnicode } from './hygiene'
import {
  extractPdfText,
  renderCoverLetterPdf,
  renderResumePdf,
  verifyPdfExtractionOrder,
} from './pdf'
import {
  analyzeAtsEvidence,
  APPLIED_SKILLS,
  buildCoverLetter,
  formatResume,
  tailorResumeFacts,
  type FormattedResume,
} from './skills'
import {
  deleteOriginal,
  readPacketFile,
  safeSegment,
  sanitizeFileName,
  sanitizeFileSegment,
  sha256Hex,
  writeImmutablePacketFile,
  writeOriginal,
} from './storage'
import { validateClaims, type ClaimItem } from './validate'

const PROFILE_BUCKET = 'profile'
const PROFILE_ID = 'current'
const META_ID = 'meta'
const PACKETS_BUCKET = 'packets'
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024 // 10 MB

const TEXT_EXTENSIONS = new Set(['.txt', '.md', '.markdown', '.text'])
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

function emptyProfile(): Profile {
  return { facts: [], answers: {}, files: [] }
}

function loadMeta(db: DB): StoredMeta {
  return get<StoredMeta>(db, PROFILE_BUCKET, META_ID, emptyMeta())
}

function saveMeta(db: DB, meta: StoredMeta): void {
  put(db, PROFILE_BUCKET, META_ID, meta)
}

export function profile(db: DB): Profile {
  return get<Profile>(db, PROFILE_BUCKET, PROFILE_ID, emptyProfile())
}

export function saveProfile(db: DB, next: Profile): Profile {
  const cleanedFacts: Fact[] = (next.facts ?? []).map(f => ({
    id: f.id,
    text: cleanUnicode(String(f.text ?? '')).text.trim(),
    source: cleanUnicode(String(f.source ?? 'manual')).text.trim() || 'manual',
    verified: Boolean(f.verified),
    ...(f.conflict ? { conflict: f.conflict } : {}),
  })).filter(f => f.id && f.text)

  const recomputed = recomputeConflicts(cleanedFacts)
  const reviewedFacts = recomputed.map((fact, idx) => {
    const incoming = cleanedFacts[idx]?.conflict
    // Clear auto-generated pairwise conflict messages once resolved,
    // while keeping any explicit manual conflict marker intact.
    if (!fact.conflict && incoming && !/^(Date|Title) conflict for /.test(incoming)) {
      return { ...fact, conflict: incoming }
    }
    return fact
  })
  const cleanedAnswers: Record<string, string> = {}
  for (const [k, v] of Object.entries(next.answers ?? {})) {
    const key = cleanUnicode(k).text.trim()
    const val = cleanUnicode(String(v ?? '')).text.trim()
    if (key && val) cleanedAnswers[key] = val
  }

  const saved: Profile = {
    facts: reviewedFacts,
    answers: cleanedAnswers,
    files: Array.isArray(next.files) ? next.files : [],
  }
  put(db, PROFILE_BUCKET, PROFILE_ID, saved)
  return saved
}

function makePreview(text: string, maxLen = 500): string {
  const compact = cleanUnicode(text).text.replace(/\s+/g, ' ').trim()
  if (compact.length <= maxLen) return compact
  return `${compact.slice(0, maxLen - 3).trimEnd()}...`
}

async function extractFileContent(
  name: string,
  mime: string,
  bytes: Uint8Array,
): Promise<{ text: string; ext: string }> {
  const ext = extname(name).toLowerCase()

  if (bytes.byteLength === 0) {
    throw new Error('File is empty.')
  }
  if (bytes.byteLength > MAX_UPLOAD_BYTES) {
    throw new Error(`File exceeds ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB limit.`)
  }

  const isPdf = ext === '.pdf' || mime === 'application/pdf'
  const isDocx = ext === '.docx' || mime === DOCX_MIME
  const isText =
    TEXT_EXTENSIONS.has(ext) ||
    mime === 'text/plain' ||
    mime === 'text/markdown'

  if (isPdf) {
    const header = Buffer.from(bytes.subarray(0, 5)).toString('ascii')
    if (!header.startsWith('%PDF-')) {
      throw new Error('Invalid PDF header or corrupted PDF file.')
    }
    const text = await extractPdfText(bytes)
    if (!text.trim()) {
      throw new Error('No selectable text found in PDF (scanned or image-only PDFs are unsupported).')
    }
    return { text, ext: '.pdf' }
  }

  if (isDocx) {
    const text = await extractDocxText(bytes)
    if (!text.trim()) {
      throw new Error('No readable text found in DOCX document.')
    }
    return { text, ext: '.docx' }
  }

  if (isText) {
    const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
    const cleaned = cleanUnicode(text).text.trim()
    if (!cleaned) {
      throw new Error('Text file contains no readable content.')
    }
    return { text: cleaned, ext: ext || '.txt' }
  }

  throw new Error(`Unsupported file type "${ext || mime || 'unknown'}". Upload PDF, DOCX, TXT, or MD files.`)
}

export async function upload(db: DB, files: File[]): Promise<Profile> {
  const current = profile(db)
  let meta = loadMeta(db)
  let facts = [...current.facts]
  const profileFiles = [...current.files]

  for (const file of files) {
    const rawName = file?.name || 'upload.txt'
    const displayName = cleanUnicode(rawName).text.trim() || 'upload.txt'
    const mime = (file?.type || '').toLowerCase()

    let bytes: Uint8Array
    try {
      bytes = new Uint8Array(await file.arrayBuffer())
    } catch (err) {
      const failId = `file-err-${sha256Hex(`${displayName}:${Date.now()}:${Math.random()}`).slice(0, 10)}`
      profileFiles.push({
        id: failId,
        name: displayName,
        preview: '',
        error: `Failed to read uploaded file: ${err instanceof Error ? err.message : 'read error'}`,
      })
      continue
    }

    const hash = sha256Hex(bytes)
    const existingByHash = Object.values(meta.files).find(f => f.hash === hash)

    try {
      const { text, ext } = await extractFileContent(displayName, mime, bytes)
      const fileId = existingByHash?.id ?? `file-${hash.slice(0, 12)}`
      const storedName = existingByHash?.storedName ?? writeOriginal(fileId, ext, bytes)
      const preview = makePreview(text)

      if (!existingByHash) {
        meta.files[fileId] = {
          id: fileId,
          name: displayName,
          storedName,
          hash,
          uploadedAt: new Date().toISOString(),
        }
        profileFiles.push({ id: fileId, name: displayName, preview })
      } else {
        const idx = profileFiles.findIndex(f => f.id === fileId)
        if (idx >= 0) {
          profileFiles[idx] = { id: fileId, name: displayName, preview }
        } else {
          profileFiles.push({ id: fileId, name: displayName, preview })
        }
      }

      const extracted = extractFactsFromText(text, fileId, displayName)
      const merged = mergeExtractedFacts(facts, extracted, meta, fileId, displayName)
      facts = merged.facts
      meta = merged.meta
    } catch (err) {
      const failId = `file-err-${hash.slice(0, 10)}`
      const errorMsg = err instanceof Error ? err.message : 'Extraction failed.'
      const existingErrIdx = profileFiles.findIndex(f => f.id === failId)
      const entry = { id: failId, name: displayName, preview: '', error: errorMsg }
      if (existingErrIdx >= 0) profileFiles[existingErrIdx] = entry
      else profileFiles.push(entry)
    }
  }

  const nextProfile: Profile = {
    facts,
    answers: current.answers,
    files: profileFiles,
  }
  put(db, PROFILE_BUCKET, PROFILE_ID, nextProfile)
  saveMeta(db, meta)
  return nextProfile
}

export function deleteFile(db: DB, id: string): Profile {
  const current = profile(db)
  const meta = loadMeta(db)
  const targetFile = current.files.find(f => f.id === id)
  const stored = meta.files[id]

  if (stored) {
    deleteOriginal(stored.storedName)
  }

  const remainingFiles = current.files.filter(f => f.id !== id)
  const cleaned = removeFileProvenance(current.facts, meta, id, targetFile?.name)

  const nextProfile: Profile = {
    facts: cleaned.facts,
    answers: current.answers,
    files: remainingFiles,
  }
  put(db, PROFILE_BUCKET, PROFILE_ID, nextProfile)
  saveMeta(db, cleaned.meta)
  return nextProfile
}

function matchAnswers(job: Job, profileAnswers: Record<string, string>): { answers: Record<string, string>; unanswered: string[] } {
  const answers: Record<string, string> = {}
  const unanswered: string[] = []
  const byLower = new Map<string, string>()
  for (const [k, v] of Object.entries(profileAnswers)) {
    byLower.set(k.trim().toLowerCase(), v)
  }

  for (const q of job.questions ?? []) {
    const exact = profileAnswers[q]
    const matched = exact ?? byLower.get(q.trim().toLowerCase())
    if (matched) answers[q] = matched
    else unanswered.push(q)
  }

  return { answers, unanswered }
}

function formatResumeAsText(resume: FormattedResume): string {
  const lines: string[] = [resume.title, resume.targetLine]
  for (const c of resume.contactLines) lines.push(c.text)
  for (const section of resume.sections) {
    lines.push('', section.heading)
    for (const line of section.lines) {
      lines.push(line.isBullet ? `- ${line.text}` : line.text)
    }
  }
  return lines.join('\n')
}

function formatCandidateEvidenceText(resume: FormattedResume): string {
  // Exclude resume title and targetLine so the job posting's own title cannot self-match ATS keywords.
  const lines: string[] = []
  for (const section of resume.sections) {
    for (const line of section.lines) {
      lines.push(line.text)
    }
  }
  return lines.join('\n')
}

function fileUrl(packetId: string, name: string): string {
  return `/api/files/${encodeURIComponent(packetId)}/${encodeURIComponent(name)}`
}

export async function draft(db: DB, job: Job, model: Model): Promise<Packet> {
  const currentProfile = profile(db)
  const meta = loadMeta(db)
  const currentSettings = settings(db)
  const warnings: string[] = []

  // 1. Skill: resume-tailor (with untrusted model handling + offline fallback)
  const tailoredResult = await tailorResumeFacts(job, currentProfile.facts, meta, model)
  warnings.push(...tailoredResult.warnings)

  const verifiedFacts = currentProfile.facts.filter(f => f.verified && !f.conflict)

  // 2. Skill: resume-formatter (initial single-column ATS-safe structure)
  const rawResume = formatResume(job, tailoredResult.tailored, tailoredResult.keywords, currentSettings)

  // 3. Explicit text hygiene + natural writing pass on resume prose
  let totalRemovedUnicode = 0
  let totalReplacedUnicode = 0
  const hygieneEdits = new Set<string>()
  const rawResumeBeforeHygiene = formatResumeAsText(rawResume)

  const resumeClaims: ClaimItem[] = []
  const resumeSectionOrder: Array<{ heading: string; kind: FormattedResume['sections'][number]['kind'] }> = []
  const sectionLineMeta = new Map<number, { isBullet?: boolean }>()

  for (const c of rawResume.contactLines) {
    const cleaned = cleanAndHumanizeProse(c.text)
    totalRemovedUnicode += cleaned.removedUnicode
    totalReplacedUnicode += cleaned.replacedUnicode
    cleaned.editsApplied.forEach(e => hygieneEdits.add(e))
    sectionLineMeta.set(resumeClaims.length, { isBullet: false })
    resumeClaims.push({ section: 'contact', text: cleaned.text, factIds: c.factIds })
  }

  for (const section of rawResume.sections) {
    resumeSectionOrder.push({ heading: section.heading, kind: section.kind })
    for (const line of section.lines) {
      const cleaned = cleanAndHumanizeProse(line.text)
      totalRemovedUnicode += cleaned.removedUnicode
      totalReplacedUnicode += cleaned.replacedUnicode
      cleaned.editsApplied.forEach(e => hygieneEdits.add(e))
      sectionLineMeta.set(resumeClaims.length, { isBullet: line.isBullet })
      resumeClaims.push({ section: section.kind, text: cleaned.text, factIds: line.factIds })
    }
  }

  // 4. Post-edit claim validation on tailored resume
  const resumeValidation = validateClaims(resumeClaims, verifiedFacts, currentProfile.answers, job)
  for (const rej of resumeValidation.rejected) {
    warnings.push(`Rejected unsupported resume claim (${rej.section}): ${rej.reason}`)
  }

  // Reconstruct formatted resume strictly from validated non-empty accepted claims.
  const acceptedContactLines = resumeValidation.accepted
    .filter(c => c.section === 'contact' && c.text.trim().length > 0)
    .map(c => ({ text: c.text.trim(), factIds: c.factIds }))

  const acceptedSections: FormattedResume['sections'] = []
  for (const sec of resumeSectionOrder) {
    const seenSectionLines = new Set<string>()
    const lines = resumeValidation.accepted
      .filter(c => c.section === sec.kind && c.text.trim().length > 0)
      .filter(c => {
        const key = c.text.trim().toLowerCase().replace(/\s+/g, ' ')
        if (seenSectionLines.has(key)) return false
        seenSectionLines.add(key)
        return true
      })
      .map(c => ({
        text: c.text.trim(),
        factIds: c.factIds,
        isBullet: sec.kind === 'experience' || sec.kind === 'projects',
      }))
    if (lines.length > 0) {
      acceptedSections.push({ heading: sec.heading, kind: sec.kind, lines })
    }
  }

  const claimLineCount = acceptedSections.reduce((sum, s) => sum + s.lines.length, 0)
  if (claimLineCount === 0) {
    throw new Error('Cannot export packet: no verified, validated candidate claims available.')
  }

  const finalResume: FormattedResume = {
    title: rawResume.title,
    targetLine: rawResume.targetLine,
    variant: rawResume.variant,
    contactLines: acceptedContactLines,
    sections: acceptedSections,
  }

  const finalResumeText = formatResumeAsText(finalResume)
  const resumeHygieneSummary = cleanAndHumanizeProse(rawResumeBeforeHygiene)

  // 5. Skill: resume-ats-optimizer (evidence review against validated candidate claims only)
  const ats = analyzeAtsEvidence(
    tailoredResult.keywords,
    tailoredResult.tailored,
    formatCandidateEvidenceText(finalResume),
    false,
    finalResume.contactLines.length > 0,
  )
  warnings.push(...ats.warnings)

  // 6. Skill: cover-letter-generator (optional or required)
  const rawCover = buildCoverLetter(job, tailoredResult.tailored, ats, currentSettings)
  let finalCoverParagraphs: string[] = []
  let includeCover = false
  const usedFactIds = new Set<string>(resumeValidation.usedFactIds)

  if (rawCover.include) {
    if (rawCover.reason === 'required-override') {
      warnings.push('Cover letter generated because the job posting requires one (settings.cover is false).')
    }
    const coverClaims: ClaimItem[] = rawCover.paragraphs.map(p => {
      const cleaned = cleanAndHumanizeProse(p.text)
      totalRemovedUnicode += cleaned.removedUnicode
      totalReplacedUnicode += cleaned.replacedUnicode
      cleaned.editsApplied.forEach(e => hygieneEdits.add(e))
      return { section: p.section, text: cleaned.text, factIds: p.factIds }
    })

    const coverValidation = validateClaims(coverClaims, verifiedFacts, currentProfile.answers, job)
    for (const rej of coverValidation.rejected) {
      warnings.push(`Rejected unsupported cover-letter claim (${rej.section}): ${rej.reason}`)
    }
    const hasBodyClaim = coverValidation.accepted.some(c => c.section === 'cover-letter' && c.text.trim().length > 0)
    if (hasBodyClaim) {
      for (const id of coverValidation.usedFactIds) usedFactIds.add(id)
      const seenCover = new Set<string>()
      finalCoverParagraphs = coverValidation.accepted
        .map(c => c.text.trim())
        .filter(text => {
          if (!text) return false
          const key = text.toLowerCase().replace(/\s+/g, ' ')
          if (seenCover.has(key)) return false
          seenCover.add(key)
          return true
        })
      includeCover = finalCoverParagraphs.length > 0
    } else {
      warnings.push(
        job.coverRequired
          ? 'BLOCKED: Required cover letter could not be exported because no validated candidate claim lines remained after post-edit verification.'
          : 'Omitted cover letter: no validated candidate claim lines remained after post-edit verification.',
      )
    }
  } else if (job.coverRequired || currentSettings.cover) {
    warnings.push(
      job.coverRequired
        ? 'BLOCKED: Required cover letter could not be generated because no verified non-contact candidate facts are available.'
        : 'Cover letter omitted: no verified non-contact candidate facts are available.',
    )
  }

  // 7. Answer matching (never invent answers)
  const { answers, unanswered } = matchAnswers(job, currentProfile.answers)
  if (unanswered.length > 0) {
    warnings.push(`Unanswered job questions (review required): ${unanswered.join(' | ')}`)
  }

  // 8. Versioned immutable packet ID
  const existingForJob = list<Packet>(db, PACKETS_BUCKET).filter(p => p.jobId === job.id)
  const version = existingForJob.length + 1
  const jobSlug = safeSegment(job.id).slice(0, 24)
  const packetId = `pkt-${jobSlug}-v${version}-${sha256Hex(`${job.id}:${version}:${Date.now()}:${Math.random()}`).slice(0, 8)}`
  const companySeg = sanitizeFileSegment(job.company, 'company', 28)
  const titleSeg = sanitizeFileSegment(job.title, 'role', 28)
  const basePrefix = sanitizeFileName(
    `${finalResume.variant === 'cv' ? 'CV' : 'Resume'}_${companySeg}_${titleSeg}_v${version}`,
  )

  const filesToWrite: Array<{ name: string; bytes: Uint8Array }> = []

  // Render & verify selectable PDF (fail closed if unreadable or out of order)
  const resumePdfName = `${basePrefix}.pdf`
  const resumePdfBytes = await renderResumePdf(finalResume)
  const pdfMarkers = [finalResume.title, ...finalResume.sections.map(s => s.heading)]
  const pdfCheck = await verifyPdfExtractionOrder(resumePdfBytes, pdfMarkers)
  if (!pdfCheck.ok) {
    throw new Error(
      `PDF extraction order verification failed (missing: ${pdfCheck.missingMarkers.join(', ') || 'none'}, outOfOrder: ${pdfCheck.outOfOrder}).`,
    )
  }
  filesToWrite.push({ name: resumePdfName, bytes: resumePdfBytes })

  // Render ATS-safe DOCX
  const resumeDocxName = `${basePrefix}.docx`
  const resumeDocxBytes = await renderResumeDocx(finalResume)
  if (resumeDocxBytes.byteLength === 0) {
    throw new Error('DOCX rendering failed: generated empty document.')
  }
  filesToWrite.push({ name: resumeDocxName, bytes: resumeDocxBytes })

  // Render cover letter PDF & DOCX when included (fail closed if unreadable or out of order)
  if (includeCover && finalCoverParagraphs.length > 0) {
    const coverPrefix = sanitizeFileName(`CoverLetter_${companySeg}_${titleSeg}_v${version}`)
    const coverTitle = `Cover Letter - ${job.title} at ${job.company}`
    const contactPlain = finalResume.contactLines.map(c => c.text)

    const coverPdfName = `${coverPrefix}.pdf`
    const coverPdfBytes = await renderCoverLetterPdf(coverTitle, contactPlain, finalCoverParagraphs)
    const coverPdfCheck = await verifyPdfExtractionOrder(coverPdfBytes, [
      coverTitle,
      ...finalCoverParagraphs,
    ])
    if (!coverPdfCheck.ok) {
      throw new Error(
        `Cover letter PDF extraction order verification failed (missing: ${coverPdfCheck.missingMarkers.join(', ') || 'none'}, outOfOrder: ${coverPdfCheck.outOfOrder}).`,
      )
    }
    filesToWrite.push({ name: coverPdfName, bytes: coverPdfBytes })

    const coverDocxName = `${coverPrefix}.docx`
    const coverDocxBytes = await renderCoverLetterDocx(coverTitle, contactPlain, finalCoverParagraphs)
    if (coverDocxBytes.byteLength === 0) {
      throw new Error('Cover letter DOCX rendering failed: generated empty document.')
    }
    filesToWrite.push({ name: coverDocxName, bytes: coverDocxBytes })
  }

  // Only persist immutable packet files after every validation check passes.
  const files: Packet['files'] = []
  for (const item of filesToWrite) {
    writeImmutablePacketFile(packetId, item.name, item.bytes)
    files.push({ name: item.name, url: fileUrl(packetId, item.name) })
  }

  // Build readable packet review text
  const textParts: string[] = [
    finalResumeText,
    '',
    'ATS EVIDENCE REVIEW',
    ats.matchScore === null
      ? 'Match score: Not enough job information to score'
      : `Match score: ${ats.matchScore}%`,
    `Matched (${ats.matched.length}): ${ats.matched.join(', ') || 'none'}`,
    `Partial (${ats.partial.length}): ${ats.partial.join(', ') || 'none'}`,
    `Missing (${ats.missing.length}): ${ats.missing.join(', ') || 'none'}`,
    ...ats.formattingChecks.map(c => `- ${c}`),
    '',
    'TEXT HYGIENE AND NATURAL WRITING',
    `Skills applied: ${APPLIED_SKILLS.join(', ')}`,
    `Unicode removed: ${totalRemovedUnicode}, replaced: ${totalReplacedUnicode}`,
    `Stylometry before: ${resumeHygieneSummary.stylometryBefore.score ?? 'insufficient_length'} (${resumeHygieneSummary.stylometryBefore.densityTier})`,
    `Stylometry after: ${resumeHygieneSummary.stylometryAfter.score ?? 'insufficient_length'} (${resumeHygieneSummary.stylometryAfter.densityTier})`,
    `Post-edit claim validation: ${resumeValidation.accepted.length} accepted, ${resumeValidation.rejected.length} rejected`,
    `PDF extraction order verified: PASS`,
  ]
  if (includeCover && finalCoverParagraphs.length > 0) {
    textParts.push('', 'COVER LETTER', ...finalCoverParagraphs)
  }

  const packet: Packet = {
    id: packetId,
    jobId: job.id,
    text: textParts.join('\n'),
    factIds: [...usedFactIds],
    answers,
    files,
    warnings,
  }

  put(db, PACKETS_BUCKET, packet.id, packet)
  return packet
}

function contentTypeFor(name: string): string {
  const ext = extname(name).toLowerCase()
  if (ext === '.pdf') return 'application/pdf'
  if (ext === '.docx') return DOCX_MIME
  if (ext === '.txt' || ext === '.md') return 'text/plain; charset=utf-8'
  return 'application/octet-stream'
}

export function download(db: DB, packetId: string, name: string): Response {
  let decodedName: string
  let decodedId: string
  try {
    decodedId = decodeURIComponent(packetId)
    decodedName = decodeURIComponent(name)
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid file request.' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  const packet = get<Packet | null>(db, PACKETS_BUCKET, decodedId, null)
  if (!packet) {
    return new Response(JSON.stringify({ error: 'Packet not found.' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  const allowed = packet.files.find(f => f.name === decodedName)
  if (!allowed) {
    return new Response(JSON.stringify({ error: 'File not found in packet.' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  const bytes = readPacketFile(decodedId, decodedName)
  if (!bytes) {
    return new Response(JSON.stringify({ error: 'File bytes not found.' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  return new Response(Buffer.from(bytes), {
    status: 200,
    headers: {
      'Content-Type': contentTypeFor(decodedName),
      'Content-Disposition': `attachment; filename="${sanitizeFileName(decodedName)}"`,
      'Cache-Control': 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}

export { validateClaims } from './validate'
export { cleanUnicode, scoreStylometry, cleanAndHumanizeProse } from './hygiene'
export { extractPdfText, verifyPdfExtractionOrder } from './pdf'
export { extractDocxText } from './docx'
export { APPLIED_SKILLS } from './skills'
