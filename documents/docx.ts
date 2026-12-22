import { BorderStyle, Document, Packer, Paragraph, TextRun } from 'docx'
import mammoth from 'mammoth'
import { cleanUnicode } from './hygiene'
import type { FormattedResume } from './skills'

const FONT = 'Calibri'

export async function renderResumeDocx(resume: FormattedResume): Promise<Uint8Array> {
  const children: Paragraph[] = []

  // Document title (single-column body — never header/footer).
  children.push(
    new Paragraph({
      spacing: { after: 80 },
      children: [new TextRun({ text: cleanUnicode(resume.title).text, bold: true, size: 32, font: FONT })],
    }),
  )

  if (resume.targetLine) {
    children.push(
      new Paragraph({
        spacing: { after: 40 },
        children: [new TextRun({ text: cleanUnicode(resume.targetLine).text, size: 20, font: FONT })],
      }),
    )
  }

  for (const contact of resume.contactLines) {
    children.push(
      new Paragraph({
        spacing: { after: 40 },
        children: [new TextRun({ text: cleanUnicode(contact.text).text, size: 20, font: FONT })],
      }),
    )
  }

  for (const section of resume.sections) {
    children.push(
      new Paragraph({
        spacing: { before: 200, after: 80 },
        border: {
          bottom: { color: '555555', size: 6, style: BorderStyle.SINGLE, space: 2 },
        },
        children: [
          new TextRun({
            text: cleanUnicode(section.heading).text.toUpperCase(),
            bold: true,
            size: 24,
            font: FONT,
          }),
        ],
      }),
    )

    for (const line of section.lines) {
      const text = cleanUnicode(line.text).text
      children.push(
        new Paragraph({
          spacing: { after: 60 },
          bullet: line.isBullet ? { level: 0 } : undefined,
          children: [new TextRun({ text, size: 21, font: FONT })],
        }),
      )
    }
  }

  const doc = new Document({
    sections: [
      {
        properties: {
          page: {
            margin: { top: 936, right: 936, bottom: 936, left: 936 }, // 0.65in in twips
          },
        },
        children,
      },
    ],
  })

  const buffer = await Packer.toBuffer(doc)
  return new Uint8Array(buffer)
}

export async function renderCoverLetterDocx(
  title: string,
  contactLines: string[],
  paragraphs: string[],
): Promise<Uint8Array> {
  const children: Paragraph[] = []

  children.push(
    new Paragraph({
      spacing: { after: 80 },
      children: [new TextRun({ text: cleanUnicode(title).text, bold: true, size: 30, font: FONT })],
    }),
  )

  for (const contact of contactLines) {
    children.push(
      new Paragraph({
        spacing: { after: 40 },
        children: [new TextRun({ text: cleanUnicode(contact).text, size: 20, font: FONT })],
      }),
    )
  }

  children.push(new Paragraph({ spacing: { after: 120 }, children: [] }))

  for (const p of paragraphs) {
    const subLines = p.split(/\r?\n/)
    for (const sub of subLines) {
      if (!sub.trim()) continue
      children.push(
        new Paragraph({
          spacing: { after: 100 },
          children: [new TextRun({ text: cleanUnicode(sub).text, size: 21, font: FONT })],
        }),
      )
    }
  }

  const doc = new Document({
    sections: [
      {
        properties: {
          page: {
            margin: { top: 936, right: 936, bottom: 936, left: 936 },
          },
        },
        children,
      },
    ],
  })

  const buffer = await Packer.toBuffer(doc)
  return new Uint8Array(buffer)
}

export async function extractDocxText(bytes: Uint8Array): Promise<string> {
  const result = await mammoth.extractRawText({ buffer: Buffer.from(bytes) })
  return cleanUnicode(result.value ?? '').text.trim()
}
