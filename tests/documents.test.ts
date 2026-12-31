import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { Document, Packer, Paragraph, TextRun } from 'docx'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { exampleProfile, sample } from '../core/demo'
import { list, openStore, put, type DB } from '../core/store'
import { defaults, type Job, type Model, type Packet, type Settings } from '../core/types'
import {
  APPLIED_SKILLS,
  cleanAndHumanizeProse,
  cleanUnicode,
  deleteFile,
  download,
  draft,
  extractDocxText,
  extractPdfText,
  profile,
  saveProfile,
  scoreStylometry,
  upload,
  validateClaims,
  verifyPdfExtractionOrder,
} from '../documents/index'
import {
  analyzeAtsEvidence,
  buildCoverLetter,
  extractCandidateName,
  extractJobKeywords,
} from '../documents/skills'
import { resolveInside, sanitizeFileName, sanitizeFileSegment } from '../documents/storage'

const tempHomes: string[] = []

function setupTempEnv(): { db: DB; homeDir: string } {
  const homeDir = mkdtempSync(join(tmpdir(), 'pjb-docs-test-'))
  tempHomes.push(homeDir)
  process.env.BOARD_HOME = homeDir
  const db = openStore(':memory:')
  return { db, homeDir }
}

after(() => {
  for (const dir of tempHomes) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore cleanup issues on Windows temp dirs.
    }
  }
})

async function makeSyntheticPdf(lines: string[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  const page = doc.addPage([612, 792])
  let y = 740
  for (const line of lines) {
    page.drawText(line, { x: 50, y, size: 11, font })
    y -= 18
  }
  return doc.save()
}

async function makeBlankPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  doc.addPage([612, 792])
  return doc.save()
}

async function makeSyntheticDocx(lines: string[]): Promise<Uint8Array> {
  const doc = new Document({
    sections: [
      {
        children: lines.map(line => new Paragraph({ children: [new TextRun(line)] })),
      },
    ],
  })
  return new Uint8Array(await Packer.toBuffer(doc))
}

function makeFile(name: string, data: string | Uint8Array, type: string): File {
  const part: BlobPart =
    typeof data === 'string'
      ? data
      : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
  return new File([part], name, { type })
}

test('multi-upload extracts PDF, DOCX, and text while isolating failed uploads', async () => {
  const { db, homeDir } = setupTempEnv()
  try {
    const pdfBytes = await makeSyntheticPdf([
      'Jordan Example',
      'jordan@example.org | (555) 010-2000',
      'SKILLS',
      'TypeScript, React, SQL, Python',
      'EXPERIENCE',
      'Software Engineer Intern at Cedar Labs (Jan 2024 - May 2024)',
      'Built a React dashboard that cut query wait time by 30%.',
    ])
    const docxBytes = await makeSyntheticDocx([
      'EDUCATION',
      'B.S. Computer Science, Harbor University, 2022 - 2026',
      'PROJECTS',
      'Created a Python ETL pipeline processing 12000 synthetic rows daily.',
    ])
    const blankPdf = await makeBlankPdf()

    const files = [
      makeFile('synthetic_resume.pdf', pdfBytes, 'application/pdf'),
      makeFile('synthetic_notes.docx', docxBytes, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
      makeFile('extra_notes.md', '- Built automated SQL checks with 98% test pass rate.\n', 'text/markdown'),
      makeFile('scanned_blank.pdf', blankPdf, 'application/pdf'),
      makeFile('corrupt.pdf', 'not-a-valid-pdf', 'application/pdf'),
      makeFile('empty.txt', '', 'text/plain'),
      makeFile('photo.png', new Uint8Array([137, 80, 78, 71]), 'image/png'),
    ]

    const p = await upload(db, files)
    assert.equal(p.files.length, 7)

    const okFiles = p.files.filter(f => !f.error)
    const errFiles = p.files.filter(f => Boolean(f.error))
    assert.equal(okFiles.length, 3)
    assert.equal(errFiles.length, 4)

    for (const ok of okFiles) {
      assert.ok(ok.preview.length > 10, `Expected non-empty preview for ${ok.name}`)
    }
    for (const bad of errFiles) {
      assert.equal(bad.preview, '')
      assert.ok(bad.error && bad.error.length > 5)
    }

    assert.match(errFiles.find(f => f.name === 'scanned_blank.pdf')?.error ?? '', /No selectable text/i)
    assert.match(errFiles.find(f => f.name === 'corrupt.pdf')?.error ?? '', /Invalid PDF/i)
    assert.match(errFiles.find(f => f.name === 'empty.txt')?.error ?? '', /empty/i)
    assert.match(errFiles.find(f => f.name === 'photo.png')?.error ?? '', /Unsupported/i)

    // Newly extracted facts default to unverified pending human review.
    assert.ok(p.facts.length >= 6)
    assert.ok(p.facts.every(f => f.verified === false))
    assert.ok(p.facts.every(f => f.source.length > 0))

    // Originals stored under BOARD_HOME/originals
    const originals = readdirSync(join(homeDir, 'originals'))
    assert.equal(originals.length, 3)
  } finally {
    db.close()
  }
})

test('source provenance, dedup, date/title conflict detection, review, and deletion', async () => {
  const { db, homeDir } = setupTempEnv()
  try {
    const fileA = makeFile(
      'notes_a.txt',
      [
        'EXPERIENCE',
        'Software Engineer at Willow Labs (Jan 2023 - May 2024)',
        'Maintained TypeScript APIs serving 4000 daily requests.',
        'Product Analyst at Pine Corp (2021 - 2022)',
      ].join('\n'),
      'text/plain',
    )
    const fileB = makeFile(
      'notes_b.txt',
      [
        'EXPERIENCE',
        'Software Engineer at Willow Labs (Jun 2023 - Aug 2024)',
        'Maintained TypeScript APIs serving 4000 daily requests.',
        'Senior Product Analyst at Pine Corp (2021 - 2022)',
        'Only in file B: built SQL reporting queries.',
      ].join('\n'),
      'text/plain',
    )

    const p = await upload(db, [fileA, fileB])

    // Exact duplicate bullet merged into ONE fact with combined provenance.
    const dupFacts = p.facts.filter(f => f.text.includes('Maintained TypeScript APIs'))
    assert.equal(dupFacts.length, 1)
    assert.match(dupFacts[0].source, /notes_a\.txt/)
    assert.match(dupFacts[0].source, /notes_b\.txt/)

    // Date conflict detected on Willow Labs entries.
    const willowFacts = p.facts.filter(f => f.text.includes('Willow Labs'))
    assert.equal(willowFacts.length, 2)
    assert.ok(willowFacts.every(f => f.conflict && /Date conflict/i.test(f.conflict)))

    // Title conflict detected on Pine Corp entries.
    const pineFacts = p.facts.filter(f => f.text.includes('Pine Corp'))
    assert.equal(pineFacts.length, 2)
    assert.ok(pineFacts.every(f => f.conflict && /Title conflict/i.test(f.conflict)))

    // Delete file B: exclusive fact disappears, shared fact stays with updated provenance, conflicts resolve!
    const fileBEntry = p.files.find(f => f.name === 'notes_b.txt')!
    const afterDelete = deleteFile(db, fileBEntry.id)
    assert.equal(afterDelete.files.length, 1)
    assert.ok(!afterDelete.facts.some(f => f.text.includes('Only in file B')))
    const sharedAfter = afterDelete.facts.find(f => f.text.includes('Maintained TypeScript APIs'))
    assert.ok(sharedAfter)
    assert.equal(sharedAfter!.source, 'notes_a.txt')
    assert.ok(afterDelete.facts.every(f => !f.conflict))

    // Original file on disk for file B was removed.
    const originals = readdirSync(join(homeDir, 'originals'))
    assert.equal(originals.length, 1)

    // Review via saveProfile marks selected facts verified and persists answers.
    const reviewed = saveProfile(db, {
      ...afterDelete,
      facts: afterDelete.facts.map(f => ({ ...f, verified: true })),
      answers: { 'Work authorization?': 'Authorized to work in the US.' },
    })
    assert.ok(reviewed.facts.every(f => f.verified === true))
    assert.equal(profile(db).answers['Work authorization?'], 'Authorized to work in the US.')
  } finally {
    db.close()
  }
})

test('draft generates tailored materials for two jobs, honors optional/required cover and CV settings, and versions immutably', async () => {
  const { db } = setupTempEnv()
  try {
    saveProfile(db, {
      files: [],
      answers: { 'What is your preferred location?': 'Remote or New York.' },
      facts: [
        { id: 'c1', text: 'Alex Sample | alex@example.org | (555) 010-1234', source: 'profile', verified: true },
        { id: 's1', text: 'Skills: Python, SQL, TypeScript, React, PostgreSQL', source: 'profile', verified: true },
        { id: 'e1', text: 'Built a Python and SQL analytics pipeline reducing batch runtime by 40% in 2024.', source: 'resume.pdf', verified: true },
        { id: 'e2', text: 'Developed a TypeScript and React design system used across 6 internal web apps.', source: 'resume.pdf', verified: true },
        { id: 'e3', text: 'Unverified note: claimed Terraform certification.', source: 'draft.txt', verified: false },
        { id: 'e4', text: 'Conflicted role at ExampleCo (2022 - 2023).', source: 'old.txt', verified: true, conflict: 'Date conflict' },
        { id: 'ed1', text: 'B.S. Computer Science, Meadow State University, 2024', source: 'resume.pdf', verified: true },
      ],
    })

    const backendJob: Job = {
      id: 'job-backend-1',
      title: 'Backend Data Engineer',
      company: 'Northwind Data',
      url: 'https://example.org/jobs/backend',
      source: 'fixture',
      location: 'Remote',
      description: 'Required: Python, SQL, PostgreSQL, Kubernetes, Terraform. Build reliable data pipelines.',
      questions: ['What is your preferred location?', 'Expected start date?'],
      coverRequired: false,
    }

    const frontendJob: Job = {
      id: 'job-frontend-2',
      title: 'Kubernetes Frontend Engineer',
      company: 'Bright UI Corp',
      url: 'https://example.org/jobs/frontend',
      source: 'fixture',
      location: 'New York',
      description: 'Must have TypeScript, React, and accessibility experience. Kubernetes bonus.',
      coverRequired: true,
    }

    // Settings: cover=false, cv=false, label=<private gmail label> -> backend gets concise resume PDF+DOCX, NO cover letter, and label must never leak.
    const privateLabel = 'PrivateGmailLabel-XYZ-99'
    put(db, 'config', 'settings', { ...defaults, cover: false, cv: false, label: privateLabel } satisfies Settings)
    const offlineModel: Model = async () => null
    const pktA1 = await draft(db, backendJob, offlineModel)

    assert.equal(pktA1.jobId, backendJob.id)
    assert.equal(pktA1.files.length, 2)
    assert.ok(pktA1.files.every(f => f.name.startsWith('Resume_')))
    assert.ok(pktA1.files.every(f => f.url.startsWith(`/api/files/${encodeURIComponent(pktA1.id)}/`)))
    assert.ok(!pktA1.text.includes(privateLabel), 'Private Gmail settings.label must not appear in packet.text')
    assert.ok(!pktA1.warnings.join('\n').includes(privateLabel), 'Private Gmail settings.label must not appear in warnings')
    assert.ok(!pktA1.files.some(f => f.name.includes(privateLabel) || f.url.includes(privateLabel)), 'Private Gmail settings.label must not appear in filenames')
    assert.ok(!pktA1.factIds.includes('e3')) // unverified excluded
    assert.ok(!pktA1.factIds.includes('e4')) // conflicted excluded
    assert.ok(!pktA1.text.includes('Unverified note'))
    // Tailoring reordered Python/SQL fact ahead of React fact.
    assert.ok(pktA1.text.indexOf('analytics pipeline') < pktA1.text.indexOf('design system'))
    // ATS evidence lists missing keywords without fabricating them into resume claims.
    assert.match(pktA1.text, /Missing.*kubernetes/i)
    assert.match(pktA1.text, /Missing.*terraform/i)
    assert.equal(pktA1.answers['What is your preferred location?'], 'Remote or New York.')
    assert.equal(pktA1.answers['Expected start date?'], undefined)
    assert.ok(pktA1.warnings.some(w => /Expected start date/i.test(w)))
    for (const skill of APPLIED_SKILLS) {
      assert.match(pktA1.text, new RegExp(skill))
    }

    // Verify selectable PDF extraction order and DOCX extraction for Job A.
    const pdfFileA = pktA1.files.find(f => f.name.endsWith('.pdf'))!
    const docxFileA = pktA1.files.find(f => f.name.endsWith('.docx'))!
    const pdfResA = download(db, pktA1.id, pdfFileA.name)
    assert.equal(pdfResA.status, 200)
    assert.match(pdfResA.headers.get('cache-control') ?? '', /immutable/)
    assert.equal(pdfResA.headers.get('x-content-type-options'), 'nosniff')
    const pdfBytesA = new Uint8Array(await pdfResA.arrayBuffer())
    const pdfCheckA = await verifyPdfExtractionOrder(pdfBytesA, [
      'RESUME',
      'PROFESSIONAL SUMMARY',
      'SKILLS',
      'PROFESSIONAL EXPERIENCE',
      'EDUCATION',
    ])
    assert.equal(pdfCheckA.ok, true, `PDF check failed: ${JSON.stringify(pdfCheckA)}`)
    const extractedPdfA = await extractPdfText(pdfBytesA)
    assert.match(extractedPdfA, /analytics pipeline/i)
    assert.ok(!extractedPdfA.includes(privateLabel), 'Private Gmail settings.label must not appear in exported PDF')

    const docxResA = download(db, pktA1.id, docxFileA.name)
    assert.equal(docxResA.status, 200)
    const docxTextA = await extractDocxText(new Uint8Array(await docxResA.arrayBuffer()))
    assert.match(docxTextA, /PROFESSIONAL EXPERIENCE/)
    assert.match(docxTextA, /analytics pipeline/i)
    assert.ok(!docxTextA.includes(privateLabel), 'Private Gmail settings.label must not appear in exported DOCX')

    // Settings: cover=false, cv=true -> frontend has coverRequired=true so BOTH CV and cover letter are generated!
    // Also job title contains "Kubernetes" which is NOT in verified facts — must NOT fail or fabricate Kubernetes claim.
    put(db, 'config', 'settings', { ...defaults, cover: false, cv: true } satisfies Settings)
    const pktB = await draft(db, frontendJob, offlineModel)
    assert.equal(pktB.jobId, frontendJob.id)
    assert.equal(pktB.files.length, 4)
    assert.ok(pktB.files.some(f => f.name.startsWith('CV_') && f.name.endsWith('.pdf')))
    assert.ok(pktB.files.some(f => f.name.startsWith('CV_') && f.name.endsWith('.docx')))
    assert.ok(pktB.files.some(f => f.name.startsWith('CoverLetter_') && f.name.endsWith('.pdf')))
    assert.ok(pktB.files.some(f => f.name.startsWith('CoverLetter_') && f.name.endsWith('.docx')))
    assert.ok(pktB.warnings.some(w => /requires one/i.test(w)))
    // Frontend tailoring prioritizes React/TypeScript in summary, skills, and cover letter ahead of Python/SQL.
    assert.match(pktB.text, /PROFESSIONAL SUMMARY\nVerified experience includes TypeScript, React\./)
    assert.match(pktB.text, /TECHNICAL SKILLS\nTypeScript, React,/)
    const coverB = pktB.text.split('COVER LETTER\n')[1] ?? ''
    assert.ok(coverB.indexOf('design system') < coverB.indexOf('analytics pipeline'))
    assert.match(coverB, /Sincerely,\nAlex Sample/)
    // Job title keyword "Kubernetes" must NOT self-match as candidate evidence.
    assert.match(pktB.text, /Missing.*Kubernetes/i)
    // Natural cover letter avoids banned cliché opener.
    assert.doesNotMatch(pktB.text, /I am writing to apply/i)
    assert.doesNotMatch(pktB.text, /Please find my resume attached/i)

    // Versioned immutability: drafting backendJob again creates v2 without overwriting v1.
    put(db, 'config', 'settings', { ...defaults, cover: true, cv: false } satisfies Settings)
    const pktA2 = await draft(db, backendJob, offlineModel)
    assert.notEqual(pktA2.id, pktA1.id)
    assert.match(pktA2.id, /-v2-/)
    assert.equal(pktA2.files.length, 4)
    assert.equal(download(db, pktA1.id, pdfFileA.name).status, 200)
    assert.equal(list<Packet>(db, 'packets').length, 3)

    // Path traversal / unknown file blocked.
    assert.equal(download(db, pktA1.id, '../secret.txt').status, 404)
    assert.equal(download(db, 'missing-packet', pdfFileA.name).status, 404)
  } finally {
    db.close()
  }
})

test('untrusted model responses are validated and cannot inject unknown IDs or prose', async () => {
  const { db } = setupTempEnv()
  try {
    saveProfile(db, {
      files: [],
      answers: {},
      facts: [
        { id: 'f1', text: 'Built TypeScript services with automated tests.', source: 'resume.pdf', verified: true },
        { id: 'f2', text: 'Unverified claim about 20 years of Rust.', source: 'draft.txt', verified: false },
      ],
    })

    const job: Job = {
      id: 'job-untrusted',
      title: 'TypeScript Engineer',
      company: 'Acme Synthetic',
      url: 'https://example.org/jobs/ts',
      source: 'fixture',
      location: 'Remote',
      description: 'TypeScript and automated tests.',
    }

    const maliciousModel: Model = async () => ({
      factIds: ['f1', 'f2', 'invented-id-99'],
      extraText: 'Awarded Nobel Prize and led 500 engineers using Kubernetes.',
    })

    const pkt = await draft(db, job, maliciousModel)
    assert.ok(pkt.factIds.includes('f1'))
    assert.ok(!pkt.factIds.includes('f2'))
    assert.ok(!pkt.factIds.includes('invented-id-99'))
    assert.ok(!pkt.text.includes('Nobel Prize'))
    assert.ok(!pkt.text.includes('20 years of Rust'))
    assert.ok(pkt.warnings.some(w => /untrusted extra model fields/i.test(w)))
    assert.ok(pkt.warnings.some(w => /Rejected unknown or unverified model factIds/i.test(w)))

    // Throwing model falls back cleanly offline.
    const throwingModel: Model = async () => {
      throw new Error('upstream timeout')
    }
    const pktFallback = await draft(db, job, throwingModel)
    assert.ok(pktFallback.factIds.includes('f1'))
    assert.ok(pktFallback.warnings.some(w => /upstream timeout/i.test(w)))
  } finally {
    db.close()
  }
})

test('text hygiene strips invisible Unicode and humanizes AI clichés while preserving facts and emails', () => {
  const dirty =
    'Great question! \u200B\uFEFFIn today\u2019s fast-paced world, we seamlessly\u00A0leveraged TypeScript — reducing build time by 35%.\n' +
    'Additionally, it is important to note that we built a reliable SQL reporting job serving 1200 daily queries across three internal teams.\n' +
    'Moreover, we documented our test workflow clearly and kept contact details at alex@example.org for recruiting replies.\n' +
    'I hope this helps!'

  const cleanedUnicode = cleanUnicode(dirty)
  assert.ok(cleanedUnicode.stats.removedCount >= 2)
  assert.ok(cleanedUnicode.stats.replacedCount >= 2)

  const beforeScore = scoreStylometry(dirty)
  assert.equal(beforeScore.status, 'ok')
  assert.ok(beforeScore.matchedPhrases.length >= 4)

  const humanized = cleanAndHumanizeProse(dirty)
  assert.ok(!humanized.text.includes('\u200B'))
  assert.ok(!humanized.text.includes('\uFEFF'))
  assert.ok(!humanized.text.includes('—'))
  assert.doesNotMatch(humanized.text, /Great question!/i)
  assert.doesNotMatch(humanized.text, /I hope this helps/i)
  assert.doesNotMatch(humanized.text, /\bleveraged\b/i)
  assert.doesNotMatch(humanized.text, /\bseamlessly\b/i)
  assert.doesNotMatch(humanized.text, /\bAdditionally,\b/i)
  assert.doesNotMatch(humanized.text, /\bMoreover,\b/i)
  assert.match(humanized.text, /^We used TypeScript/)
  assert.match(humanized.text, /35%/)
  assert.match(humanized.text, /1200/)
  assert.match(humanized.text, /alex@example\.org/)
  assert.ok(!humanized.text.trim().endsWith('!'))
  assert.equal(humanized.stylometryAfter.matchedPhrases.length, 0)
  assert.ok(
    (humanized.stylometryAfter.score ?? 0) < (humanized.stylometryBefore.score ?? 1),
    'Expected stylometry score to drop after hygiene/humanizer pass',
  )
})

test('post-edit claim validator rejects invented facts, numbers, years, and keywords', () => {
  const verifiedFacts = [
    {
      id: 'f1',
      text: 'Built a TypeScript CLI tool in 2024 that reduced test runtime by 30%.',
      source: 'resume.pdf',
      verified: true,
    },
  ]
  const job: Job = {
    id: 'job-check',
    title: 'Platform Engineer',
    company: 'Orion Systems',
    url: 'https://example.org/jobs/platform',
    source: 'fixture',
    location: 'Remote',
    description: 'Requires Kubernetes, Terraform, and TypeScript.',
  }

  const result = validateClaims(
    [
      { section: 'experience', factIds: ['f1'], text: 'Built a TypeScript CLI tool in 2024 reducing test runtime by 30%.' },
      { section: 'experience', factIds: ['f1'], text: 'Built a TypeScript CLI tool in 2024 reducing test runtime by 85%.' },
      { section: 'experience', factIds: ['f1'], text: 'Built a TypeScript CLI tool in 2019 reducing test runtime by 30%.' },
      { section: 'experience', factIds: ['f1'], text: 'Built a TypeScript and Kubernetes CLI tool in 2024 reducing test runtime by 30%.' },
      { section: 'experience', factIds: [], text: 'Led a global payments migration across 12 regions.' },
      { section: 'experience', factIds: ['missing'], text: 'TypeScript tool from 2024.' },
      { section: 'experience', factIds: ['f1'], text: 'Managed executive board strategy and quarterly investor summits.' },
    ],
    verifiedFacts,
    {},
    job,
  )

  assert.equal(result.accepted.length, 1)
  assert.equal(result.rejected.length, 6)
  assert.ok(result.rejected.some(r => /number "85%"/i.test(r.reason)))
  assert.ok(result.rejected.some(r => /year "2019"/i.test(r.reason)))
  assert.ok(result.rejected.some(r => /keyword "kubernetes"/i.test(r.reason)))
  assert.ok(result.rejected.some(r => /no verified, non-conflicted fact IDs/i.test(r.reason)))
  assert.ok(result.rejected.some(r => /content tokens/i.test(r.reason)))
  assert.deepEqual(result.usedFactIds, ['f1'])
})

test('PDF preserves accented Latin and non-Latin scripts via fontkit and fails explicitly on unsupported glyphs', async () => {
  const { db } = setupTempEnv()
  try {
    const privateLabel = 'Jobs-Inbox-Secret-42'
    put(db, 'config', 'settings', { ...defaults, cover: true, cv: false, label: privateLabel } satisfies Settings)

    saveProfile(db, {
      files: [],
      answers: {},
      facts: [
        { id: 'c1', text: 'José Núñez | jose.nunez@example.org | (555) 010-5555', source: 'profile', verified: true },
        { id: 'e1', text: 'Built TypeScript localization tools in Łódź with résumé validation support.', source: 'resume.pdf', verified: true },
        { id: 'e2', text: 'Collaborated with Ольга Соколова on SQL pipeline checks.', source: 'resume.pdf', verified: true },
        { id: 'e3', text: 'Tracked Σ and α quality metrics across Python jobs.', source: 'resume.pdf', verified: true },
        { id: 'e4', text: 'Prepared Seoul documentation with 김민수 (서울).', source: 'resume.pdf', verified: true },
      ],
    })

    const job: Job = {
      id: 'job-unicode',
      title: 'Software Engineer',
      company: 'Global Synth',
      url: 'https://example.org/jobs/unicode',
      source: 'fixture',
      location: 'Remote',
      description: 'TypeScript, SQL, and Python.',
    }

    const pkt = await draft(db, job, async () => null)
    assert.ok(!pkt.text.includes(privateLabel))

    const resumePdf = pkt.files.find(f => f.name.startsWith('Resume_') && f.name.endsWith('.pdf'))!
    const coverPdf = pkt.files.find(f => f.name.startsWith('CoverLetter_') && f.name.endsWith('.pdf'))!
    const resumeDocx = pkt.files.find(f => f.name.startsWith('Resume_') && f.name.endsWith('.docx'))!

    const pdfText = await extractPdfText(new Uint8Array(await download(db, pkt.id, resumePdf.name).arrayBuffer()))
    const coverPdfText = await extractPdfText(new Uint8Array(await download(db, pkt.id, coverPdf.name).arrayBuffer()))
    const docxText = await extractDocxText(new Uint8Array(await download(db, pkt.id, resumeDocx.name).arrayBuffer()))

    for (const expected of ['José Núñez', 'Łódź', 'résumé', 'Ольга Соколова', 'Σ', 'α', '김민수', '서울']) {
      assert.ok(pdfText.includes(expected), `Expected PDF to preserve "${expected}", got:\n${pdfText}`)
      assert.ok(docxText.includes(expected), `Expected DOCX to preserve "${expected}"`)
    }
    assert.ok(coverPdfText.includes('José Núñez'), `Expected cover letter PDF to preserve "José Núñez"`)
    assert.ok(!pdfText.includes(privateLabel))
    assert.ok(!coverPdfText.includes(privateLabel))
    assert.ok(!docxText.includes(privateLabel))

    // Unsupported glyph (Gothic letter U+10348) must fail explicitly rather than silently corrupting claims.
    saveProfile(db, {
      files: [],
      answers: {},
      facts: [
        { id: 'c1', text: 'Alex Sample | alex@example.org', source: 'profile', verified: true },
        { id: 'bad1', text: 'Worked on synthetic glyph 𐍈 verification.', source: 'resume.pdf', verified: true },
      ],
    })
    await assert.rejects(
      () => draft(db, job, async () => null),
      /unsupported Unicode glyph.*U\+10348/i,
    )
  } finally {
    db.close()
  }
})

test('demo exampleProfile + sample with cover=true cv=true passes PDF order, casings, contact, cover hygiene, and fail-closed checks', async () => {
  const { db } = setupTempEnv()
  try {
    saveProfile(db, exampleProfile)
    put(db, 'config', 'settings', { ...defaults, cover: true, cv: true } satisfies Settings)

    const pkt = await draft(db, sample, async () => null)

    // PDF extraction order must pass with zero WARN / outOfOrder errors.
    assert.ok(!pkt.warnings.some(w => /PDF extraction order/i.test(w)), `Unexpected PDF order warning: ${pkt.warnings.join('; ')}`)
    assert.match(pkt.text, /PDF extraction order verified: PASS/)

    // Canonical TypeScript casing in summary, skills, and ATS review (never "Typescript").
    assert.match(pkt.text, /TECHNICAL SKILLS\nTypeScript\n/)
    assert.match(pkt.text, /Verified experience includes TypeScript\./)
    assert.ok(!/\bTypescript\b/.test(pkt.text), 'Expected canonical "TypeScript" casing, found "Typescript"')

    // No duplicate bullet line between PROFESSIONAL SUMMARY and PROJECTS.
    const bulletMatches = pkt.text.match(/Built a TypeScript library for student projects\./g) ?? []
    assert.equal(bulletMatches.length, 1, `Expected CV bullet to appear once, got ${bulletMatches.length}`)

    // Missing contact info must NEVER report PASS.
    assert.ok(!/PASS: Contact information/i.test(pkt.text), 'Absent contact info must not pass ATS contact check')
    assert.match(pkt.text, /WARN: No verified contact information/i)
    assert.ok(pkt.warnings.some(w => /Missing verified contact information/i.test(w)))

    // Cover letter: complete sentence (no bare fragment), no dangling "Sincerely,", no "team" awkwardness, no meta prose, no duplicate lines.
    const coverSection = pkt.text.split('COVER LETTER\n')[1] ?? ''
    assert.ok(coverSection.length > 0, 'Expected COVER LETTER section')
    assert.match(coverSection, /I built a TypeScript library for student projects\./)
    assert.ok(!/Sincerely,/i.test(coverSection), 'Cover letter without verified candidate name must not emit dangling "Sincerely,"')
    assert.ok(!/intern team/i.test(coverSection), 'Expected "role" rather than "intern team"')
    assert.ok(!/Across my verified notes/i.test(coverSection), 'Expected no meta-commentary prose')
    assert.ok(!pkt.warnings.some(w => /Rejected unsupported cover-letter claim/i.test(w)), `Unexpected cover rejection: ${pkt.warnings.join('; ')}`)

    // Inspect actual extracted CV PDF and Cover Letter PDF text order.
    const cvPdf = pkt.files.find(f => f.name.startsWith('CV_') && f.name.endsWith('.pdf'))!
    const cvBytes = new Uint8Array(await download(db, pkt.id, cvPdf.name).arrayBuffer())
    const cvCheck = await verifyPdfExtractionOrder(cvBytes, [
      'CURRICULUM VITAE',
      'PROFESSIONAL SUMMARY',
      'TECHNICAL SKILLS',
      'PROJECTS',
    ])
    assert.equal(cvCheck.ok, true, `Expected CV PDF order ok, got ${JSON.stringify(cvCheck)}`)

    // Real out-of-order check still catches swapped headings!
    const outOfOrderCheck = await verifyPdfExtractionOrder(cvBytes, [
      'CURRICULUM VITAE',
      'PROJECTS',
      'TECHNICAL SKILLS',
    ])
    assert.equal(outOfOrderCheck.ok, false)
    assert.equal(outOfOrderCheck.outOfOrder, true)

    // Unreadable/blank PDF fails order verification closed.
    const blankBytes = await makeBlankPdf()
    const blankCheck = await verifyPdfExtractionOrder(blankBytes, ['CURRICULUM VITAE'])
    assert.equal(blankCheck.ok, false)
    assert.equal(blankCheck.outOfOrder, true)

    // Empty/unverified profile must fail closed and never export empty claims.
    saveProfile(db, { files: [], answers: {}, facts: [] })
    await assert.rejects(
      () => draft(db, sample, async () => null),
      /no verified, validated candidate claims/i,
    )
    saveProfile(db, {
      files: [],
      answers: {},
      facts: [{ id: 'u1', text: 'Unverified note only.', source: 'notes.txt', verified: false }],
    })
    await assert.rejects(
      () => draft(db, sample, async () => null),
      /no verified, validated candidate claims/i,
    )
  } finally {
    db.close()
  }
})

test('extractCandidateName and cover-letter signoff bind provenance to matched name fact and omit when uncertain', () => {
  const emailFirst = [
    {
      fact: { id: 'c-email', text: 'alex.sample@example.org', source: 'profile', verified: true },
      section: 'contact' as const,
      relevance: 0,
      matchedTerms: [],
    },
    {
      fact: { id: 'c-loc', text: 'New York, NY', source: 'profile', verified: true },
      section: 'contact' as const,
      relevance: 0,
      matchedTerms: [],
    },
    {
      fact: { id: 'c-arb', text: 'Available Immediately', source: 'profile', verified: true },
      section: 'contact' as const,
      relevance: 0,
      matchedTerms: [],
    },
    {
      fact: { id: 'c-name', text: 'Alex Sample | (555) 010-9999', source: 'resume.pdf', verified: true },
      section: 'contact' as const,
      relevance: 0,
      matchedTerms: [],
    },
  ]

  const match = extractCandidateName(emailFirst)
  assert.deepEqual(match, { name: 'Alex Sample', factId: 'c-name' })

  const tailoredWithBody = [
    ...emailFirst,
    {
      fact: { id: 'e-1', text: 'Built a TypeScript CLI tool for automated checks.', source: 'resume.pdf', verified: true },
      section: 'projects' as const,
      relevance: 5,
      matchedTerms: ['TypeScript'],
    },
  ]
  const dummyAts = { matchScore: 100, evidence: [], matched: ['TypeScript'], partial: [], missing: [], formattingChecks: [], warnings: [] }
  const cover = buildCoverLetter(sample, tailoredWithBody, dummyAts, { ...defaults, cover: true })
  const signoff = cover.paragraphs.find(p => p.text.startsWith('Sincerely,'))
  assert.ok(signoff, 'Expected sign-off when verified name fact exists')
  assert.equal(signoff!.text, 'Sincerely,\nAlex Sample')
  assert.deepEqual(signoff!.factIds, ['c-name'])
  assert.ok(!signoff!.factIds.includes('c-email'))

  // Uncertain contact lines (email, location, label, arbitrary words, unverified name) must omit sign-off.
  const uncertainContacts = [
    { fact: { id: 'u1', text: 'contact@example.org', source: 'p', verified: true }, section: 'contact' as const, relevance: 0, matchedTerms: [] },
    { fact: { id: 'u2', text: 'San Francisco, CA', source: 'p', verified: true }, section: 'contact' as const, relevance: 0, matchedTerms: [] },
    { fact: { id: 'u3', text: 'Remote', source: 'p', verified: true }, section: 'contact' as const, relevance: 0, matchedTerms: [] },
    { fact: { id: 'u4', text: 'Location: Austin', source: 'p', verified: true }, section: 'contact' as const, relevance: 0, matchedTerms: [] },
    { fact: { id: 'u5', text: 'Available Now', source: 'p', verified: true }, section: 'contact' as const, relevance: 0, matchedTerms: [] },
    { fact: { id: 'u6', text: 'Software Engineer', source: 'p', verified: true }, section: 'contact' as const, relevance: 0, matchedTerms: [] },
    { fact: { id: 'u7', text: 'Jordan Example | (555) 010-2222', source: 'p', verified: false }, section: 'contact' as const, relevance: 0, matchedTerms: [] },
  ]
  assert.equal(extractCandidateName(uncertainContacts), null)

  const coverNoSignoff = buildCoverLetter(
    sample,
    [...uncertainContacts, tailoredWithBody[tailoredWithBody.length - 1]],
    dummyAts,
    { ...defaults, cover: true },
  )
  assert.ok(!coverNoSignoff.paragraphs.some(p => /Sincerely,/i.test(p.text)))
})

test('education and certification-only verified facts produce grounded required cover letter and surface BLOCKED when impossible', async () => {
  const { db } = setupTempEnv()
  try {
    saveProfile(db, {
      files: [],
      answers: {},
      facts: [
        { id: 'c1', text: 'Jordan Example | jordan@example.org', source: 'profile', verified: true },
        { id: 'ed1', text: 'B.S. Computer Science, Meadow State University, 2026', source: 'transcript.pdf', verified: true },
        { id: 'cert1', text: 'AWS Certified Cloud Practitioner (2025)', source: 'cert.pdf', verified: true },
      ],
    })
    put(db, 'config', 'settings', { ...defaults, cover: false, cv: false } satisfies Settings)

    const requiredCoverJob: Job = {
      id: 'job-edu-cover',
      title: 'Cloud Support Intern',
      company: 'Horizon Cloud',
      url: 'https://example.org/jobs/cloud',
      source: 'fixture',
      location: 'Remote',
      description: 'AWS and computer science fundamentals.',
      coverRequired: true,
    }

    const pkt = await draft(db, requiredCoverJob, async () => null)
    assert.ok(pkt.files.some(f => f.name.startsWith('CoverLetter_') && f.name.endsWith('.pdf')))
    assert.ok(pkt.files.some(f => f.name.startsWith('CoverLetter_') && f.name.endsWith('.docx')))
    assert.ok(pkt.warnings.some(w => /requires one/i.test(w)))
    assert.ok(!pkt.warnings.some(w => /BLOCKED:/i.test(w)))

    const coverSection = pkt.text.split('COVER LETTER\n')[1] ?? ''
    assert.match(coverSection, /B\.S\. Computer Science, Meadow State University, 2026\./)
    assert.match(coverSection, /AWS Certified Cloud Practitioner \(2025\)\./)
    assert.match(coverSection, /Sincerely,\nJordan Example/)
    assert.ok(pkt.factIds.includes('ed1'))
    assert.ok(pkt.factIds.includes('cert1'))

    // Verify extracted cover letter PDF includes both grounded facts.
    const coverPdfFile = pkt.files.find(f => f.name.startsWith('CoverLetter_') && f.name.endsWith('.pdf'))!
    const coverPdfText = await extractPdfText(new Uint8Array(await download(db, pkt.id, coverPdfFile.name).arrayBuffer()))
    assert.match(coverPdfText, /Meadow State University/)
    assert.match(coverPdfText, /AWS Certified Cloud Practitioner/)

    // Direct buildCoverLetter with zero usable non-contact verified facts reports no-verified-claims (never silently succeeds).
    const emptyCover = buildCoverLetter(
      requiredCoverJob,
      [{ fact: { id: 'c1', text: 'Jordan Example | jordan@example.org', source: 'profile', verified: true }, section: 'contact', relevance: 0, matchedTerms: [] }],
      { matchScore: 0, evidence: [], matched: [], partial: [], missing: [], formattingChecks: [], warnings: [] },
      { ...defaults, cover: false },
    )
    assert.equal(emptyCover.include, false)
    assert.equal(emptyCover.reason, 'no-verified-claims')

    // End-to-end draft() with only contact line fails closed because no candidate claims exist.
    saveProfile(db, {
      files: [],
      answers: {},
      facts: [{ id: 'c1', text: 'Jordan Example | jordan@example.org', source: 'profile', verified: true }],
    })
    await assert.rejects(
      () => draft(db, requiredCoverJob, async () => null),
      /no verified, validated candidate claims/i,
    )
  } finally {
    db.close()
  }
})

test('export filenames sanitize employer and role segments before assembly while preserving path protections', async () => {
  const { db, homeDir } = setupTempEnv()
  try {
    // Existing basename/path protections on sanitizeFileName and resolveInside remain intact.
    assert.equal(sanitizeFileName('../../evil/path.pdf'), 'path.pdf')
    assert.equal(sanitizeFileName('..\\..\\evil\\path.docx'), 'path.docx')
    assert.throws(() => resolveInside(homeDir, '../secret.txt'), /Invalid file name/)
    assert.throws(() => resolveInside(homeDir, 'a/b.pdf'), /Invalid file name/)
    assert.throws(() => resolveInside(homeDir, 'a\\b.pdf'), /Invalid file name/)
    assert.throws(() => resolveInside(homeDir, 'a..b.pdf'), /Invalid file name/)

    // Reserved punctuation, slashes, backslashes, dots, and empty-after-cleaning fallbacks.
    assert.equal(sanitizeFileSegment('AI/ML Engineer', 'role', 28), 'AI_ML_Engineer')
    assert.equal(sanitizeFileSegment('UI\\UX Designer', 'role', 28), 'UI_UX_Designer')
    assert.equal(sanitizeFileSegment('Acme Inc.: <A|B*?"C>..', 'company', 28), 'Acme_Inc_A_B_C')
    assert.equal(sanitizeFileSegment('///\\\\:*?"<>|..', 'company', 28), 'company')
    assert.equal(sanitizeFileSegment('Node.js / R&D', 'role', 28), 'Node_js_R_D')

    saveProfile(db, {
      files: [],
      answers: {},
      facts: [
        { id: 'c1', text: 'Alex Sample | alex@example.org | (555) 010-1234', source: 'profile', verified: true },
        { id: 's1', text: 'Skills: Python, TypeScript, React, SQL', source: 'profile', verified: true },
        { id: 'e1', text: 'Built Python ML evaluation scripts and TypeScript UI tools in 2025.', source: 'resume.pdf', verified: true },
      ],
    })

    const cases: Array<{ job: Job; cv: boolean; expectedPrefix: string; expectedCompany: string; expectedTitle: string }> = [
      {
        job: {
          id: 'job-slash-aiml',
          title: 'AI/ML Engineer',
          company: 'North/South Inc.: R&D',
          url: 'https://example.org/jobs/aiml',
          source: 'fixture',
          location: 'Remote',
          description: 'Python and SQL experience.',
        },
        cv: false,
        expectedPrefix: 'Resume_',
        expectedCompany: 'North_South_Inc_R_D',
        expectedTitle: 'AI_ML_Engineer',
      },
      {
        job: {
          id: 'job-slash-uiux',
          title: 'UI/UX Designer',
          company: 'Pixel/Craft: Studio',
          url: 'https://example.org/jobs/uiux-slash',
          source: 'fixture',
          location: 'Remote',
          description: 'TypeScript and React UI work.',
        },
        cv: true,
        expectedPrefix: 'CV_',
        expectedCompany: 'Pixel_Craft_Studio',
        expectedTitle: 'UI_UX_Designer',
      },
      {
        job: {
          id: 'job-backslash-uiux',
          title: 'UI\\UX Designer',
          company: 'Pixel\\Craft: <Studio>*?',
          url: 'https://example.org/jobs/uiux',
          source: 'fixture',
          location: 'Remote',
          description: 'TypeScript and React UI work.',
        },
        cv: true,
        expectedPrefix: 'CV_',
        expectedCompany: 'Pixel_Craft_Studio',
        expectedTitle: 'UI_UX_Designer',
      },
      {
        job: {
          id: 'job-reserved-only',
          title: 'Node.js/API "Lead"|v2..',
          company: '///\\\\:*?"<>|',
          url: 'https://example.org/jobs/reserved',
          source: 'fixture',
          location: 'Remote',
          description: 'TypeScript and Python.',
        },
        cv: false,
        expectedPrefix: 'Resume_',
        expectedCompany: 'company',
        expectedTitle: 'Node_js_API_Lead_v2',
      },
    ]

    for (const tc of cases) {
      put(db, 'config', 'settings', { ...defaults, cover: true, cv: tc.cv } satisfies Settings)
      const pkt = await draft(db, tc.job, async () => null)

      assert.equal(pkt.files.length, 4, `Expected 4 exports for ${tc.job.id}`)
      const names = pkt.files.map(f => f.name)
      assert.equal(new Set(names).size, 4, `Expected 4 distinct filenames for ${tc.job.id}, got ${names.join(', ')}`)

      const expectedNames = [
        `${tc.expectedPrefix}${tc.expectedCompany}_${tc.expectedTitle}_v1.pdf`,
        `${tc.expectedPrefix}${tc.expectedCompany}_${tc.expectedTitle}_v1.docx`,
        `CoverLetter_${tc.expectedCompany}_${tc.expectedTitle}_v1.pdf`,
        `CoverLetter_${tc.expectedCompany}_${tc.expectedTitle}_v1.docx`,
      ]
      assert.deepEqual(names, expectedNames)

      for (const file of pkt.files) {
        assert.match(file.name, /^[A-Za-z0-9_-]+\.(pdf|docx)$/)
        assert.equal(file.url, `/api/files/${encodeURIComponent(pkt.id)}/${encodeURIComponent(file.name)}`)
        const res = download(db, pkt.id, file.name)
        assert.equal(res.status, 200, `Expected 200 downloading ${file.name}`)
        assert.equal(res.headers.get('content-disposition'), `attachment; filename="${file.name}"`)
        const bytes = new Uint8Array(await res.arrayBuffer())
        assert.ok(bytes.byteLength > 0, `Expected non-empty bytes for ${file.name}`)
        if (file.name.endsWith('.pdf')) {
          const text = await extractPdfText(bytes)
          assert.match(text, /evaluation scripts/i)
        } else {
          const text = await extractDocxText(bytes)
          assert.match(text, /evaluation scripts/i)
        }
      }

      // Crafted stripped/traversal filenames must not resolve.
      assert.equal(download(db, pkt.id, 'ML_Engineer_v1.pdf').status, 404)
      assert.equal(download(db, pkt.id, `../${names[0]}`).status, 404)
      assert.equal(download(db, pkt.id, `AI/ML_Engineer_v1.pdf`).status, 404)
    }
  } finally {
    db.close()
  }
})

test('ATS match score reports insufficient job info when zero keywords are extracted and scores present criteria normally', async () => {
  const { db } = setupTempEnv()
  try {
    const sparseJob: Job = {
      id: 'job-no-keywords',
      title: 'Office Coordinator',
      company: 'Northwind Studio',
      url: 'https://example.org/jobs/coordinator',
      source: 'fixture',
      location: 'Remote',
      description: 'Help with daily office scheduling and general support tasks.',
    }
    const sparseKeywords = extractJobKeywords(sparseJob)
    assert.deepEqual(sparseKeywords, [])

    const zeroReport = analyzeAtsEvidence(sparseKeywords, [], 'Organized scheduling logs for weekly reviews.')
    assert.equal(zeroReport.matchScore, null)
    assert.deepEqual(zeroReport.matched, [])
    assert.deepEqual(zeroReport.partial, [])
    assert.deepEqual(zeroReport.missing, [])

    // Present criteria: exact match (1), partial synonym (0.5), missing (0) => 1.5 / 3 = 50%
    const presentReport = analyzeAtsEvidence(
      [
        { term: 'typescript', category: 'hard', priority: 'critical' },
        { term: 'ci/cd', category: 'hard', priority: 'important' },
        { term: 'kubernetes', category: 'hard', priority: 'important' },
      ],
      [
        {
          fact: { id: 'f1', text: 'Built automated checks in TypeScript with continuous integration pipelines.', source: 'resume.pdf', verified: true },
          section: 'experience',
          relevance: 5,
          matchedTerms: ['typescript'],
        },
      ],
      'Built automated checks in TypeScript with continuous integration pipelines.',
    )
    assert.equal(presentReport.matchScore, 50)
    assert.deepEqual(presentReport.matched, ['TypeScript'])
    assert.deepEqual(presentReport.partial, ['CI/CD'])
    assert.deepEqual(presentReport.missing, ['Kubernetes'])

    // End-to-end draft() output for missing vs present criteria.
    saveProfile(db, {
      files: [],
      answers: {},
      facts: [
        { id: 'c1', text: 'Jordan Example | jordan@example.org', source: 'profile', verified: true },
        { id: 'e1', text: 'Built TypeScript services and organized weekly scheduling logs.', source: 'resume.pdf', verified: true },
      ],
    })
    put(db, 'config', 'settings', { ...defaults, cover: false, cv: false } satisfies Settings)

    const sparsePacket = await draft(db, sparseJob, async () => null)
    assert.match(sparsePacket.text, /^Match score: Not enough job information to score$/m)
    assert.doesNotMatch(sparsePacket.text, /Match score:\s*\d+%/)

    const criteriaJob: Job = {
      id: 'job-with-keywords',
      title: 'TypeScript Engineer',
      company: 'Northwind Studio',
      url: 'https://example.org/jobs/ts-eng',
      source: 'fixture',
      location: 'Remote',
      description: 'Required: TypeScript and Kubernetes.',
    }
    const criteriaKeywords = extractJobKeywords(criteriaJob)
    assert.ok(criteriaKeywords.length > 0)

    const criteriaPacket = await draft(db, criteriaJob, async () => null)
    assert.match(criteriaPacket.text, /^Match score: 50%$/m)
    assert.doesNotMatch(criteriaPacket.text, /Not enough job information to score/)
  } finally {
    db.close()
  }
})
