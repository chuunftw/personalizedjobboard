import { PDFDocument, StandardFonts, rgb, type PDFFont } from 'pdf-lib'
import { cleanUnicode } from './hygiene'
import type { FormattedResume } from './skills'

const PAGE_WIDTH = 612 // US Letter 8.5in
const PAGE_HEIGHT = 792 // US Letter 11in
const MARGIN = 47 // ~0.65in (within ATS 0.5"-1" recommendation)
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2

export function toWinAnsiSafe(text: string): string {
  const cleaned = cleanUnicode(text).text
  // Map common punctuation outside basic ASCII / safe WinAnsi to clean ASCII equivalents.
  const normalized = cleaned
    .replace(/[•·▪◦‣]/g, '-')
    .replace(/[–—]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/…/g, '...')
    .replace(/→/g, ':')
  // Strip any remaining non-WinAnsi characters so pdf-lib never throws.
  return normalized.replace(/[^\x20-\x7E\xA0-\xFF]/g, '')
}

function wrapText(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const safe = toWinAnsiSafe(text).trim()
  if (!safe) return []
  const words = safe.split(/\s+/)
  const lines: string[] = []
  let current = ''

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
      current = candidate
    } else {
      if (current) lines.push(current)
      // If a single long token exceeds maxWidth, hard-break it cleanly.
      if (font.widthOfTextAtSize(word, size) > maxWidth) {
        let slice = ''
        for (const ch of word) {
          if (font.widthOfTextAtSize(slice + ch, size) <= maxWidth) {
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
  return lines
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
  const regular = await doc.embedFont(StandardFonts.Helvetica)
  const bold = await doc.embedFont(StandardFonts.HelveticaBold)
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
      const lines = wrapText(block.text, bold, size, CONTENT_WIDTH)
      for (const line of lines) {
        ensureSpace(lineHeight)
        page.drawText(line, { x: MARGIN, y: y - size, size, font: bold, color: ink })
        y -= lineHeight
      }
      y -= 4
      continue
    }

    if (block.kind === 'contact') {
      const size = 10
      const lineHeight = 13.5
      const lines = wrapText(block.text, regular, size, CONTENT_WIDTH)
      for (const line of lines) {
        ensureSpace(lineHeight)
        page.drawText(line, { x: MARGIN, y: y - size, size, font: regular, color: ink })
        y -= lineHeight
      }
      continue
    }

    if (block.kind === 'heading') {
      const size = 12
      const lineHeight = 16
      // Keep heading with at least two body lines to avoid orphan headings.
      ensureSpace(lineHeight + 28)
      y -= 8
      const safe = toWinAnsiSafe(block.text).toUpperCase()
      page.drawText(safe, { x: MARGIN, y: y - size, size, font: bold, color: ink })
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
      const lines = wrapText(block.text, regular, size, CONTENT_WIDTH - indent)
      for (let i = 0; i < lines.length; i++) {
        ensureSpace(lineHeight)
        if (i === 0) {
          page.drawText('-', { x: MARGIN, y: y - size, size, font: bold, color: ink })
        }
        page.drawText(lines[i], { x: MARGIN + indent, y: y - size, size, font: regular, color: ink })
        y -= lineHeight
      }
      y -= 2
      continue
    }

    // body
    const size = 10.5
    const lineHeight = 14.5
    const lines = wrapText(block.text, regular, size, CONTENT_WIDTH)
    for (const line of lines) {
      ensureSpace(lineHeight)
      page.drawText(line, { x: MARGIN, y: y - size, size, font: regular, color: ink })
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

  const normalized = extractedText.toLowerCase().replace(/\s+/g, ' ')
  const missingMarkers: string[] = []
  let lastIndex = -1
  let outOfOrder = false

  for (const marker of expectedOrderMarkers) {
    const normMarker = toWinAnsiSafe(marker).toLowerCase().replace(/\s+/g, ' ').trim()
    if (!normMarker) continue
    const idx = normalized.indexOf(normMarker)
    if (idx === -1) {
      missingMarkers.push(marker)
      continue
    }
    if (idx < lastIndex) {
      outOfOrder = true
    } else {
      lastIndex = idx
    }
  }

  return {
    ok: missingMarkers.length === 0 && !outOfOrder,
    extractedText,
    missingMarkers,
    outOfOrder,
  }
}
