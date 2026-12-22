import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import fontkit from '@pdf-lib/fontkit'
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib'
import { cleanUnicode } from './hygiene'
import type { FormattedResume } from './skills'

const PAGE_WIDTH = 612 // US Letter 8.5in
const PAGE_HEIGHT = 792 // US Letter 11in
const MARGIN = 47 // ~0.65in (within ATS 0.5"-1" recommendation)
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2

const REGULAR_FONT_CANDIDATES = [
  'arial.ttf',
  'calibri.ttf',
  'segoeui.ttf',
  'dejavusans.ttf',
  'liberationsans-regular.ttf',
  'notosans-regular.ttf',
]

const BOLD_FONT_CANDIDATES = [
  'arialbd.ttf',
  'calibrib.ttf',
  'segoeuib.ttf',
  'dejavusans-bold.ttf',
  'liberationsans-bold.ttf',
  'notosans-bold.ttf',
]

const FALLBACK_REGULAR_CANDIDATES = [
  'malgun.ttf',
  'nirmala.ttf',
  'tahoma.ttf',
  'micross.ttf',
  'seguisym.ttf',
  'segoeui.ttf',
  'arial.ttf',
  'dejavusans.ttf',
  'notosans-regular.ttf',
]

const FALLBACK_BOLD_CANDIDATES = [
  'malgunbd.ttf',
  'nirmalab.ttf',
  'tahomabd.ttf',
  'arialbd.ttf',
  'calibrib.ttf',
  'dejavusans-bold.ttf',
  'notosans-bold.ttf',
]

type FontFileEntry = {
  name: string
  path: string
}

type LoadedFont = {
  name: string
  font: PDFFont
  chars: Set<number>
}

type FontRun = {
  font: PDFFont
  text: string
}

const fontBytesCache = new Map<string, Uint8Array>()

function systemFontDirs(): string[] {
  const dirs: string[] = []
  if (process.env.PDF_FONT_DIR) {
    dirs.push(process.env.PDF_FONT_DIR)
  }
  const winDir = process.env.WINDIR || process.env.SystemRoot
  if (winDir) {
    dirs.push(join(winDir, 'Fonts'))
  } else if (process.platform === 'win32') {
    dirs.push('C:\\Windows\\Fonts')
  }
  dirs.push(
    '/usr/share/fonts/truetype/dejavu',
    '/usr/share/fonts/truetype/liberation',
    '/usr/share/fonts/truetype/noto',
    '/usr/share/fonts/truetype',
    '/System/Library/Fonts/Supplemental',
    '/System/Library/Fonts',
  )
  return dirs
}

function discoverFontFiles(): Map<string, FontFileEntry> {
  const found = new Map<string, FontFileEntry>()
  for (const dir of systemFontDirs()) {
    if (!existsSync(dir)) continue
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      continue
    }
    for (const file of entries) {
      const lower = file.toLowerCase()
      if (!lower.endsWith('.ttf') && !lower.endsWith('.otf')) continue
      if (!found.has(lower)) {
        found.set(lower, { name: file, path: join(dir, file) })
      }
    }
  }
  return found
}

function readFontBytes(filePath: string): Uint8Array {
  const cached = fontBytesCache.get(filePath)
  if (cached) return cached
  const bytes = new Uint8Array(readFileSync(filePath))
  fontBytesCache.set(filePath, bytes)
  return bytes
}

export function normalizePdfText(text: string): string {
  // Only strip invisible carrier characters and normalize curly quotes / exotic spaces.
  // Never strip visible letters, accents, non-Latin scripts, or meaningful symbols.
  return cleanUnicode(text).text
}

function collectFontChain(
  doc: PDFDocument,
  discovered: Map<string, FontFileEntry>,
  primaryCandidates: string[],
  fallbackCandidates: string[],
) {
  const loaded: LoadedFont[] = []
  const triedPaths = new Set<string>()
  const pendingFallbacks: FontFileEntry[] = []

  const pushUnique = (entry: FontFileEntry | undefined) => {
    if (!entry || triedPaths.has(entry.path)) return
    triedPaths.add(entry.path)
    pendingFallbacks.push(entry)
  }

  let primaryEntry: FontFileEntry | undefined
  for (const name of primaryCandidates) {
    const entry = discovered.get(name)
    if (entry) {
      primaryEntry = entry
      break
    }
  }
  for (const name of fallbackCandidates) {
    pushUnique(discovered.get(name))
  }

  const embedEntry = async (entry: FontFileEntry): Promise<LoadedFont> => {
    const bytes = readFontBytes(entry.path)
    const font = await doc.embedFont(bytes, { subset: true })
    return {
      name: entry.name,
      font,
      chars: new Set(font.getCharacterSet()),
    }
  }

  const init = async (fallbackStandard: StandardFonts): Promise<void> => {
    if (primaryEntry) {
      triedPaths.add(primaryEntry.path)
      loaded.push(await embedEntry(primaryEntry))
    } else {
      const stdFont = await doc.embedFont(fallbackStandard)
      loaded.push({
        name: fallbackStandard,
        font: stdFont,
        chars: new Set(stdFont.getCharacterSet()),
      })
    }
  }

  const findFontForCodePoint = async (cp: number): Promise<LoadedFont | null> => {
    for (const item of loaded) {
      if (item.chars.has(cp)) return item
    }
    while (pendingFallbacks.length > 0) {
      const next = pendingFallbacks.shift()!
      try {
        const embedded = await embedEntry(next)
        loaded.push(embedded)
        if (embedded.chars.has(cp)) return embedded
      } catch {
        // Skip unreadable or incompatible system font file and keep searching.
      }
    }
    return null
  }

  const segment = async (text: string): Promise<FontRun[]> => {
    const safe = normalizePdfText(text)
    if (!safe) return []
    const runs: FontRun[] = []
    const missing = new Map<string, number>()

    for (const ch of safe) {
      const cp = ch.codePointAt(0) ?? 0
      const resolved = await findFontForCodePoint(cp)
      if (!resolved) {
        missing.set(ch, cp)
        continue
      }
      const prev = runs[runs.length - 1]
      if (prev && prev.font === resolved.font) {
        prev.text += ch
      } else {
        runs.push({ font: resolved.font, text: ch })
      }
    }

    if (missing.size > 0) {
      const details = [...missing.entries()]
        .map(([ch, cp]) => `"${ch}" (U+${cp.toString(16).toUpperCase().padStart(4, '0')})`)
        .join(', ')
      throw new Error(
        `PDF rendering failed: unsupported Unicode glyph(s) with no matching installed font: ${details}`,
      )
    }

    return runs
  }

  const measureRuns = (runs: FontRun[], size: number): number =>
    runs.reduce((total, run) => total + run.font.widthOfTextAtSize(run.text, size), 0)

  const measureText = async (text: string, size: number): Promise<number> => {
    const runs = await segment(text)
    return measureRuns(runs, size)
  }

  return { init, segment, measureRuns, measureText }
}

async function wrapText(
  text: string,
  chain: ReturnType<typeof collectFontChain>,
  size: number,
  maxWidth: number,
): Promise<FontRun[][]> {
  const safe = normalizePdfText(text).trim()
  if (!safe) return []
  // Validate glyphs across the entire block upfront so errors report every missing glyph once.
  await chain.segment(safe)

  const words = safe.split(/\s+/)
  const lines: string[] = []
  let current = ''

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word
    if ((await chain.measureText(candidate, size)) <= maxWidth) {
      current = candidate
    } else {
      if (current) lines.push(current)
      if ((await chain.measureText(word, size)) > maxWidth) {
        let slice = ''
        for (const ch of word) {
          if ((await chain.measureText(slice + ch, size)) <= maxWidth) {
            slice += ch
          } else {
            if (slice) lines.push(slice)
            slice = ch
          }
        }
        current = slice
      } else {
        current = word
      }
    }
  }
  if (current) lines.push(current)
  return Promise.all(lines.map(line => chain.segment(line)))
}

function drawRuns(
  page: PDFPage,
  runs: FontRun[],
  x: number,
  y: number,
  size: number,
  color: ReturnType<typeof rgb>,
): void {
  let cursorX = x
  for (const run of runs) {
    page.drawText(run.text, { x: cursorX, y, size, font: run.font, color })
    cursorX += run.font.widthOfTextAtSize(run.text, size)
  }
}

async function renderLinesToPdf(
  blocks: Array<
    | { kind: 'title'; text: string }
    | { kind: 'contact'; text: string }
    | { kind: 'heading'; text: string }
    | { kind: 'body'; text: string }
    | { kind: 'bullet'; text: string }
    | { kind: 'spacer'; height: number }
  >,
): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  doc.registerFontkit(fontkit)

  const discovered = discoverFontFiles()
  const regular = collectFontChain(doc, discovered, REGULAR_FONT_CANDIDATES, FALLBACK_REGULAR_CANDIDATES)
  const bold = collectFontChain(doc, discovered, BOLD_FONT_CANDIDATES, FALLBACK_BOLD_CANDIDATES)
  await regular.init(StandardFonts.Helvetica)
  await bold.init(StandardFonts.HelveticaBold)
  const ink = rgb(0.1, 0.1, 0.1)

  let page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT])
  let y = PAGE_HEIGHT - MARGIN

  const ensureSpace = (needed: number) => {
    if (y - needed < MARGIN) {
      page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT])
      y = PAGE_HEIGHT - MARGIN
    }
  }

  for (const block of blocks) {
    if (block.kind === 'spacer') {
      y -= block.height
      continue
    }

    if (block.kind === 'title') {
      const size = 16
      const lineHeight = 20
      const lines = await wrapText(block.text, bold, size, CONTENT_WIDTH)
      for (const runs of lines) {
        ensureSpace(lineHeight)
        drawRuns(page, runs, MARGIN, y - size, size, ink)
        y -= lineHeight
      }
      y -= 4
      continue
    }

    if (block.kind === 'contact') {
      const size = 10
      const lineHeight = 13.5
      const lines = await wrapText(block.text, regular, size, CONTENT_WIDTH)
      for (const runs of lines) {
        ensureSpace(lineHeight)
        drawRuns(page, runs, MARGIN, y - size, size, ink)
        y -= lineHeight
      }
      continue
    }

    if (block.kind === 'heading') {
      const size = 12
      const lineHeight = 16
      ensureSpace(lineHeight + 28)
      y -= 8
      const runs = await bold.segment(block.text.toUpperCase())
      drawRuns(page, runs, MARGIN, y - size, size, ink)
      y -= lineHeight - 2
      page.drawLine({
        start: { x: MARGIN, y },
        end: { x: PAGE_WIDTH - MARGIN, y },
        thickness: 0.75,
        color: rgb(0.35, 0.35, 0.35),
      })
      y -= 6
      continue
    }

    if (block.kind === 'bullet') {
      const size = 10.5
      const lineHeight = 14
      const indent = 12
      const bulletRuns = await bold.segment('-')
      const lines = await wrapText(block.text, regular, size, CONTENT_WIDTH - indent)
      for (let i = 0; i < lines.length; i++) {
        ensureSpace(lineHeight)
        if (i === 0) {
          drawRuns(page, bulletRuns, MARGIN, y - size, size, ink)
        }
        drawRuns(page, lines[i], MARGIN + indent, y - size, size, ink)
        y -= lineHeight
      }
      y -= 2
      continue
    }

    const size = 10.5
    const lineHeight = 14.5
    const lines = await wrapText(block.text, regular, size, CONTENT_WIDTH)
    for (const runs of lines) {
      ensureSpace(lineHeight)
      drawRuns(page, runs, MARGIN, y - size, size, ink)
      y -= lineHeight
    }
    y -= 4
  }

  return doc.save()
}

export async function renderResumePdf(resume: FormattedResume): Promise<Uint8Array> {
  const blocks: Parameters<typeof renderLinesToPdf>[0] = []
  blocks.push({ kind: 'title', text: resume.title })
  if (resume.targetLine) {
    blocks.push({ kind: 'contact', text: resume.targetLine })
  }
  for (const line of resume.contactLines) {
    blocks.push({ kind: 'contact', text: line.text })
  }
  blocks.push({ kind: 'spacer', height: 6 })
  for (const section of resume.sections) {
    blocks.push({ kind: 'heading', text: section.heading })
    for (const line of section.lines) {
      blocks.push({ kind: line.isBullet ? 'bullet' : 'body', text: line.text })
    }
  }
  return renderLinesToPdf(blocks)
}

export async function renderCoverLetterPdf(
  title: string,
  contactLines: string[],
  paragraphs: string[],
): Promise<Uint8Array> {
  const blocks: Parameters<typeof renderLinesToPdf>[0] = []
  blocks.push({ kind: 'title', text: title })
  for (const c of contactLines) {
    blocks.push({ kind: 'contact', text: c })
  }
  blocks.push({ kind: 'spacer', height: 12 })
  for (const p of paragraphs) {
    for (const sub of p.split(/\r?\n/)) {
      if (sub.trim()) blocks.push({ kind: 'body', text: sub })
    }
    blocks.push({ kind: 'spacer', height: 4 })
  }
  return renderLinesToPdf(blocks)
}

// Lazy-load pdfjs-dist legacy Node build to avoid bundler/worker issues.
async function loadPdfJs() {
  return import('pdfjs-dist/legacy/build/pdf.mjs')
}

export async function extractPdfText(bytes: Uint8Array): Promise<string> {
  const pdfjs = await loadPdfJs()
  const copy = new Uint8Array(bytes)
  const doc = await pdfjs.getDocument({
    data: copy,
    useSystemFonts: true,
    disableFontFace: true,
    isEvalSupported: false,
    verbosity: 0,
  }).promise

  const pages: string[] = []
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p)
      const content = await page.getTextContent()
      const lines: string[] = []
      let currentLine = ''
      let lastY: number | null = null

      for (const item of content.items) {
        if (!('str' in item)) continue
        const str = item.str
        const y = Array.isArray(item.transform) ? Math.round(item.transform[5]) : null
        if (lastY !== null && y !== null && Math.abs(y - lastY) > 4) {
          if (currentLine.trim()) lines.push(currentLine.trim())
          currentLine = str
        } else {
          currentLine = currentLine && str && !currentLine.endsWith(' ') && !str.startsWith(' ')
            ? `${currentLine} ${str}`
            : `${currentLine}${str}`
        }
        if (y !== null) lastY = y
        if (item.hasEOL) {
          if (currentLine.trim()) lines.push(currentLine.trim())
          currentLine = ''
          lastY = null
        }
      }
      if (currentLine.trim()) lines.push(currentLine.trim())
      pages.push(lines.join('\n'))
    }
  } finally {
    await doc.destroy()
  }

  return pages.join('\n\n').trim()
}

export type PdfVerification = {
  ok: boolean
  extractedText: string
  missingMarkers: string[]
  outOfOrder: boolean
}

export async function verifyPdfExtractionOrder(
  bytes: Uint8Array,
  expectedOrderMarkers: string[],
): Promise<PdfVerification> {
  const extractedText = await extractPdfText(bytes)
  if (!extractedText.trim()) {
    return { ok: false, extractedText, missingMarkers: expectedOrderMarkers, outOfOrder: true }
  }

  const lines = extractedText
    .split(/\r?\n/)
    .map(l => l.trim().toLowerCase().replace(/\s+/g, ' '))
    .filter(Boolean)
  const normalized = lines.join(' ')

  // Precompute character start offsets for each line so line matches and substring matches share one cursor.
  const lineStarts: number[] = []
  let offset = 0
  for (const line of lines) {
    lineStarts.push(offset)
    offset += line.length + 1
  }

  const missingMarkers: string[] = []
  let lineCursor = 0
  let charCursor = 0
  let outOfOrder = false

  for (const marker of expectedOrderMarkers) {
    const normMarker = normalizePdfText(marker).toLowerCase().replace(/\s+/g, ' ').trim()
    if (!normMarker) continue

    // Prefer exact standalone line matches first (prevents heading "PROJECTS" matching "student projects." in prose).
    const exactLineAfter = lines.findIndex((line, i) => i >= lineCursor && line === normMarker)
    if (exactLineAfter !== -1) {
      lineCursor = exactLineAfter + 1
      charCursor = lineStarts[exactLineAfter] + lines[exactLineAfter].length
      continue
    }

    const exactLineBefore = lines.findIndex((line, i) => i < lineCursor && line === normMarker)
    if (exactLineBefore !== -1) {
      outOfOrder = true
      continue
    }

    // Fallback: sequential substring match starting at the current cursor (handles wrapped multi-line paragraphs).
    const subAfter = normalized.indexOf(normMarker, charCursor)
    if (subAfter !== -1) {
      charCursor = subAfter + normMarker.length
      while (lineCursor < lines.length && lineStarts[lineCursor] + lines[lineCursor].length < charCursor) {
        lineCursor++
      }
      continue
    }

    const subBefore = normalized.indexOf(normMarker)
    if (subBefore !== -1) {
      outOfOrder = true
      continue
    }

    missingMarkers.push(marker)
  }

  return {
    ok: missingMarkers.length === 0 && !outOfOrder,
    extractedText,
    missingMarkers,
    outOfOrder,
  }
}
