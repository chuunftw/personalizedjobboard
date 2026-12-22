// Deterministic Unicode hygiene (Layer A), zero-LLM stylometry scoring,
// and natural-writing cleanup (Layer B) adapted from local clean-user-facing-text
// and humanizer skills (MIT License).

const STRIP_CODEPOINTS = new Set<number>([
  0x00ad, 0x034f, 0x061c, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180b, 0x180c, 0x180d,
  0x180e, 0x180f, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c,
  0x202d, 0x202e, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0x2066, 0x2067, 0x2068,
  0x2069, 0x206a, 0x206b, 0x206c, 0x206d, 0x206e, 0x206f, 0xfeff, 0x3164, 0xffa0,
  0xfff9, 0xfffa, 0xfffb,
  0xfe00, 0xfe01, 0xfe02, 0xfe03, 0xfe04, 0xfe05, 0xfe06, 0xfe07, 0xfe08, 0xfe09,
  0xfe0a, 0xfe0b, 0xfe0c, 0xfe0d, 0xfe0e, 0xfe0f,
])

const SPACE_HOMOGLYPHS = new Set<number>([
  0x00a0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007,
  0x2008, 0x2009, 0x200a, 0x202f, 0x205f, 0x3000,
])

const CURLY_QUOTES: Record<number, string> = {
  0x2018: "'",
  0x2019: "'",
  0x201a: "'",
  0x201b: "'",
  0x201c: '"',
  0x201d: '"',
  0x201e: '"',
  0x201f: '"',
}

function isNoncharacter(cp: number): boolean {
  return (cp >= 0xfdd0 && cp <= 0xfdef) || (cp & 0xfffe) === 0xfffe
}

function isPrivateUse(cp: number): boolean {
  return (
    (cp >= 0xe000 && cp <= 0xf8ff) ||
    (cp >= 0xf0000 && cp <= 0xffffd) ||
    (cp >= 0x100000 && cp <= 0x10fffd)
  )
}

function isReservedIgnorable(cp: number): boolean {
  return (
    cp === 0x2065 ||
    cp === 0xe0000 ||
    (cp >= 0xfff0 && cp <= 0xfff8) ||
    (cp >= 0xe0080 && cp <= 0xe00ff) ||
    (cp >= 0xe01f0 && cp <= 0xe0fff)
  )
}

function isStripCodepoint(cp: number): boolean {
  return (
    STRIP_CODEPOINTS.has(cp) ||
    (cp >= 0xe0100 && cp <= 0xe01ef) ||
    (cp >= 0xe0001 && cp <= 0xe007f) ||
    isNoncharacter(cp) ||
    isReservedIgnorable(cp) ||
    isPrivateUse(cp)
  )
}

export type UnicodeCleanStats = {
  inputLength: number
  outputLength: number
  removedCount: number
  replacedCount: number
}

export function cleanUnicode(text: string): { text: string; stats: UnicodeCleanStats } {
  let removedCount = 0
  let replacedCount = 0
  const out: string[] = []

  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    if (isStripCodepoint(cp)) {
      removedCount++
      continue
    }
    if (SPACE_HOMOGLYPHS.has(cp)) {
      out.push(' ')
      replacedCount++
      continue
    }
    if (cp in CURLY_QUOTES) {
      out.push(CURLY_QUOTES[cp])
      replacedCount++
      continue
    }
    out.push(ch)
  }

  const cleaned = out.join('')
  return {
    text: cleaned,
    stats: {
      inputLength: text.length,
      outputLength: cleaned.length,
      removedCount,
      replacedCount,
    },
  }
}

const AI_PHRASE_PATTERNS: Array<{ re: RegExp; label: string; weight: number }> = [
  { re: /\bdelve(?:s|d)?\s+into\b/gi, label: 'delve into', weight: 1.2 },
  { re: /\ba\s+testament\s+to\b/gi, label: 'a testament to', weight: 1.1 },
  { re: /\brich\s+tapestry(?:\s+of)?\b/gi, label: 'rich tapestry', weight: 1.3 },
  { re: /\bplays?\s+a\s+(?:pivotal|crucial|vital|key)\s+role\b/gi, label: 'plays a pivotal/crucial role', weight: 1.0 },
  { re: /\bin\s+(?:today'?s|the)\s+(?:(?:fast-paced|ever-evolving|digital|rapidly\s+changing)\s+)*(?:world|landscape|era|environment)\b/gi, label: "in today's fast-paced world/landscape", weight: 1.4 },
  { re: /\bit\s+is\s+(?:important|essential|crucial|worth\s+noting)\s+to\s+(?:note|remember|consider|highlight)\b/gi, label: 'it is important/crucial to note', weight: 0.9 },
  { re: /\bnot\s+only\b[\w\s,]+\bbut\s+(?:also\s+)?(?:serves\s+to|acts\s+as|highlights)\b/gi, label: 'not only ... but also serves to', weight: 0.8 },
  { re: /\bserve(?:s|d)?\s+as\s+a\s+(?:beacon|reminder|catalyst|cornerstone)\b/gi, label: 'serves as a beacon/catalyst/cornerstone', weight: 1.1 },
  { re: /\bunderscore(?:s|d)?\s+the\s+(?:importance|need|significance)\b/gi, label: 'underscores the importance/need', weight: 0.9 },
  { re: /\bfoster(?:s|ing|ed)?\s+a\s+(?:sense|culture|deeper\s+understanding)\b/gi, label: 'fosters a sense/culture', weight: 0.9 },
  { re: /\bseamlessly\s+(?:integrates?|integrated|blends?|combine[sd]?)\b/gi, label: 'seamlessly integrates/blends', weight: 1.0 },
  { re: /\bnavigat(?:e|ing|es|ed)\s+the\s+(?:complexities|intricacies|nuances)\b/gi, label: 'navigating the complexities/nuances', weight: 1.0 },
  { re: /\bmultifaceted\s+(?:nature|approach|landscape)\b/gi, label: 'multifaceted nature/approach', weight: 1.0 },
  { re: /\bharness(?:ing|ed|es)?\s+the\s+power\s+of\b/gi, label: 'harnessing the power of', weight: 1.0 },
  { re: /\ba\s+myriad\s+of\b/gi, label: 'a myriad of', weight: 0.8 },
  { re: /\bparadigm\s+shift\b/gi, label: 'paradigm shift', weight: 0.9 },
  { re: /\bholistic\s+(?:approach|view|perspective)\b/gi, label: 'holistic approach/perspective', weight: 0.9 },
  { re: /\bin\s+conclusion\b[,\s]/gi, label: 'in conclusion', weight: 0.8 },
  { re: /\bto\s+summarize\b[,\s]/gi, label: 'to summarize', weight: 0.8 },
  { re: /\bultimately\b[,\s]/gi, label: 'ultimately,', weight: 0.6 },
  { re: /\bfurthermore\b[,\s]/gi, label: 'furthermore,', weight: 0.6 },
  { re: /\bmoreover\b[,\s]/gi, label: 'moreover,', weight: 0.6 },
  { re: /\bas\s+an\s+ai\b/gi, label: 'as an AI', weight: 1.5 },
  { re: /\bi\s+hope\s+this\s+helps\b/gi, label: 'I hope this helps', weight: 1.2 },
  { re: /\bstands?\s+as\s+a\s+testament\b/gi, label: 'stands as a testament to', weight: 1.1 },
  { re: /\b(?:reflecting|symbolizing|showcasing|underscoring)\s+(?:the|a|its)\b/gi, label: 'shallow -ing analysis', weight: 0.9 },
  { re: /\b(?:nestled|vibrant|breathtaking)\b/gi, label: 'sales language', weight: 0.8 },
  { re: /\b(?:game[- ]changer|game-changing)\b/gi, label: 'game-changer', weight: 0.9 },
  { re: /\b(?:unparalleled|unprecedented)\b/gi, label: 'unparalleled/unprecedented', weight: 0.7 },
  { re: /\b(?:world-class|state-of-the-art|cutting-edge)\b/gi, label: 'world-class/state-of-the-art', weight: 0.8 },
  { re: /\b(?:revolutionary|groundbreaking)\b/gi, label: 'revolutionary/groundbreaking', weight: 0.6 },
  { re: /\b(?:leverag(?:e|ing|ed|es)|utiliz(?:e|ing|ed|es))\b/gi, label: 'leverage/utilize', weight: 0.8 },
  { re: /\bboasts?\b/gi, label: 'boasts', weight: 0.6 },
  { re: /\bit['’]?s\s+not\s+just\b/gi, label: "it's not just X, it's Y", weight: 0.8 },
  { re: /\bnot\s+just\b.{0,60}\bbut\s+also\b/gi, label: 'not just X but also Y', weight: 0.8 },
  { re: /\bdive(?:s|d)?\s+into\b/gi, label: 'dive into', weight: 0.7 },
  { re: /\blet['’]?s\s+(?:dive\s+in|get\s+started)\b/gi, label: "let's dive in", weight: 0.7 },
  { re: /\bin\s+order\s+to\b/gi, label: 'in order to', weight: 0.6 },
  { re: /\bdue\s+to\s+the\s+fact\s+that\b/gi, label: 'due to the fact that', weight: 0.8 },
  { re: /\bit(?:['’]s| is)\s+worth\s+noting\s+that\b/gi, label: 'it is worth noting that', weight: 0.8 },
  { re: /\b(?:needless\s+to\s+say|it\s+goes\s+without\s+saying)\b/gi, label: 'needless to say', weight: 0.8 },
  { re: /\bthe\s+future\s+looks\s+bright\b/gi, label: 'the future looks bright', weight: 0.9 },
  { re: /\b(?:sure\s+thing!?|great\s+question!?|happy\s+to\s+help)\b/gi, label: 'assistant chatter', weight: 0.6 },
]

export type StylometryReport = {
  wordCount: number
  sentenceCount: number
  burstinessCv: number | null
  lexicalDiversity: number
  aiNgramDensity: number
  matchedPhrases: string[]
  score: number | null
  densityTier: 'low' | 'medium' | 'high' | 'uncalibrated'
  status: 'ok' | 'insufficient_length'
}

const MIN_SAMPLE_WORDS = 30
const FULL_WEIGHT_WORDS = 100

function extractWords(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}'-]+/gu) ?? []).filter(Boolean)
}

function extractSentences(text: string): string[] {
  const lines = text
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('```'))
  const raw = lines.join('\n')
  if (!raw) return []

  const chunks: string[] = []
  const re = /(?<=[.!?])\s+|\n+/g
  let last = 0
  for (const m of raw.matchAll(re)) {
    const idx = m.index ?? 0
    const gap = m[0]
    const nextChar = raw[idx + gap.length] ?? ''
    const prev = raw.slice(Math.max(0, idx - 4), idx).toLowerCase()
    const startsSentence = /[\p{Lu}\d"'(\[]/u.test(nextChar)
    if (gap.includes('\n') || (startsSentence && !prev.endsWith('e.g.') && !prev.endsWith('i.e.'))) {
      chunks.push(raw.slice(last, idx))
      last = idx + gap.length
    }
  }
  chunks.push(raw.slice(last))
  return chunks.map(s => s.trim()).filter(Boolean)
}

function computeMattr(words: string[], windowSize = 50): number {
  const n = words.length
  if (n === 0) return 0
  if (n <= windowSize) return new Set(words).size / n

  const counts = new Map<string, number>()
  for (let i = 0; i < windowSize; i++) {
    counts.set(words[i], (counts.get(words[i]) ?? 0) + 1)
  }
  let total = counts.size / windowSize
  const windows = n - windowSize + 1
  for (let i = 1; i < windows; i++) {
    const leaving = words[i - 1]
    const entering = words[i + windowSize - 1]
    const nextLeave = (counts.get(leaving) ?? 1) - 1
    if (nextLeave === 0) counts.delete(leaving)
    else counts.set(leaving, nextLeave)
    counts.set(entering, (counts.get(entering) ?? 0) + 1)
    total += counts.size / windowSize
  }
  return total / windows
}

export function scoreStylometry(text: string): StylometryReport {
  const words = extractWords(text)
  const wordCount = words.length
  const sentences = extractSentences(text)
  const mattr = computeMattr(words)

  const matchedPhrases: string[] = []
  let totalWeight = 0
  for (const p of AI_PHRASE_PATTERNS) {
    p.re.lastIndex = 0
    const hits = text.match(p.re)
    if (hits && hits.length > 0) {
      matchedPhrases.push(`${p.label} (${hits.length}x)`)
      totalWeight += hits.length * p.weight
    }
  }

  if (wordCount < MIN_SAMPLE_WORDS) {
    return {
      wordCount,
      sentenceCount: sentences.length,
      burstinessCv: null,
      lexicalDiversity: Number(mattr.toFixed(4)),
      aiNgramDensity: 0,
      matchedPhrases,
      score: null,
      densityTier: 'uncalibrated',
      status: 'insufficient_length',
    }
  }

  const lengths = sentences.map(s => extractWords(s).length).filter(n => n > 0)
  let cv: number | null = null
  if (lengths.length >= 2) {
    const mean = lengths.reduce((a, b) => a + b, 0) / lengths.length
    const variance = lengths.reduce((a, b) => a + (b - mean) ** 2, 0) / (lengths.length - 1)
    cv = mean > 0 ? Math.sqrt(variance) / mean : 0
  }

  const density = totalWeight / (wordCount / 100)
  const burstinessScore =
    cv === null ? null : cv < 0.25 ? 0.95 : cv < 0.35 ? 0.8 : cv < 0.45 ? 0.5 : cv < 0.55 ? 0.25 : 0.05
  const ngramScore = density >= 2 ? 1 : density >= 1 ? 0.75 : density >= 0.5 ? 0.45 : density > 0 ? 0.2 : 0
  const diversityScore = mattr >= 0.68 && mattr <= 0.76 ? 0.4 : 0.1

  const raw =
    burstinessScore === null
      ? (ngramScore * 0.45 + diversityScore * 0.1) / 0.55
      : burstinessScore * 0.45 + ngramScore * 0.45 + diversityScore * 0.1
  const dampener =
    wordCount < FULL_WEIGHT_WORDS
      ? 0.4 + 0.6 * ((wordCount - MIN_SAMPLE_WORDS) / (FULL_WEIGHT_WORDS - MIN_SAMPLE_WORDS))
      : 1
  const score = Number(Math.min(1, Math.max(0, raw * dampener)).toFixed(4))
  const densityTier = score >= 0.65 ? 'high' : score >= 0.4 ? 'medium' : 'low'

  return {
    wordCount,
    sentenceCount: sentences.length,
    burstinessCv: cv === null ? null : Number(cv.toFixed(4)),
    lexicalDiversity: Number(mattr.toFixed(4)),
    aiNgramDensity: Number(density.toFixed(4)),
    matchedPhrases,
    score,
    densityTier,
    status: 'ok',
  }
}

type ReplaceRule = [RegExp, string | ((match: string, ...args: string[]) => string)]

const HUMANIZER_REPLACEMENTS: ReplaceRule[] = [
  [/\b(?:Great question|Certainly|Of course|Sure thing|Happy to help)[!.?]?\s*/gi, ''],
  [/\bI hope this helps[.!]?\s*/gi, ''],
  [/\bAs an AI(?: language model)?,?\s*/gi, ''],
  [/\bLet['’]s (?:dive in|explore|break this down|get started)[.:]?\s*/gi, ''],
  [/\bHere['’]s (?:what you need to know|the thing)[.:]?\s*/gi, ''],
  [/\bIn order to\b/g, 'To'],
  [/\bin order to\b/g, 'to'],
  [/\bdue to the fact that\b/gi, 'because'],
  [/\bit is (?:important|essential|crucial|worth noting) to (?:note|remember|consider) that\s*/gi, ''],
  [/\bit['’]?s worth noting that\s*/gi, ''],
  [/\bAdditionally,\s+/g, ''],
  [/\bMoreover,\s+/g, ''],
  [/\bFurthermore,\s+/g, ''],
  [/\bUltimately,\s+/g, ''],
  [/\bLeverag(?:e|ed|ing|es)\b/g, m => (m.endsWith('ed') ? 'Used' : m.endsWith('ing') ? 'Using' : m.endsWith('es') ? 'Uses' : 'Use')],
  [/\bleverag(?:e|ed|ing|es)\b/g, m => (m.endsWith('ed') ? 'used' : m.endsWith('ing') ? 'using' : m.endsWith('es') ? 'uses' : 'use')],
  [/\bUtiliz(?:e|ed|ing|es)\b/g, m => (m.endsWith('ed') ? 'Used' : m.endsWith('ing') ? 'Using' : m.endsWith('es') ? 'Uses' : 'Use')],
  [/\butiliz(?:e|ed|ing|es)\b/g, m => (m.endsWith('ed') ? 'used' : m.endsWith('ing') ? 'using' : m.endsWith('es') ? 'uses' : 'use')],
  [/\bseamlessly\s+/gi, ''],
  [/\bdelve(?:d|s)?\s+into\b/gi, 'examine'],
  [/\ba myriad of\b/gi, 'many'],
  [/\bserves as\b/gi, 'is'],
  [/\bstands as\b/gi, 'is'],
  [/\bboasts\b/gi, 'has'],
  [/\bplays a (?:pivotal|crucial|vital|key) role in\b/gi, 'supports'],
  [/\bharness(?:ing|ed|es)? the power of\b/gi, 'using'],
  [/\b(?:game[- ]changer|game-changing|world-class|state-of-the-art|cutting-edge|groundbreaking|revolutionary|unparalleled|unprecedented)\s+/gi, ''],
  [/\b(?:vibrant|breathtaking|nestled|tapestry|testament)\b/gi, ''],
  [/\bin today['’]s (?:fast-paced|ever-evolving|digital|rapidly changing) (?:world|landscape|era|environment),?\s*/gi, ''],
  [/\bnot only\s+([^,.;]+?)\s*,?\s*but also\s+/gi, '$1 and '],
  [/\bnot just\s+([^,.;]+?)\s*,?\s*but\s+/gi, '$1 and '],
  [/\*\*([^*]+)\*\*/g, '$1'],
  [/\s*→\s*/g, ': '],
]

export type HygieneResult = {
  text: string
  removedUnicode: number
  replacedUnicode: number
  stylometryBefore: StylometryReport
  stylometryAfter: StylometryReport
  editsApplied: string[]
}

export function cleanAndHumanizeProse(input: string): HygieneResult {
  const editsApplied: string[] = []

  // Layer A (before)
  const pre = cleanUnicode(input)
  let text = pre.text

  // Measure before
  const stylometryBefore = scoreStylometry(text)

  // Layer B: remove em/en dashes and spaced double hyphens in prose, keeping ASCII date hyphens intact.
  const withoutDashes = text
    .replace(/(\d{4})\s*[–—]\s*(\d{4}|Present)/gi, '$1 - $2')
    .replace(/([A-Za-z]{3,}\s+\d{4})\s*[–—]\s*([A-Za-z]{3,}\s+\d{4}|Present)/gi, '$1 - $2')
    .replace(/\s*[—–]\s*/g, ', ')
    .replace(/\s+--\s+/g, ', ')
  if (withoutDashes !== text) {
    editsApplied.push('Replaced em/en dashes with plain punctuation')
    text = withoutDashes
  }

  for (const [pattern, replacement] of HUMANIZER_REPLACEMENTS) {
    const next =
      typeof replacement === 'string'
        ? text.replace(pattern, replacement)
        : text.replace(pattern, replacement)
    if (next !== text) {
      editsApplied.push(`Cleaned phrase pattern ${pattern.source.slice(0, 40)}`)
      text = next
    }
  }

  // Collapse accidental double spaces or ", ," created by removals while keeping line breaks.
  text = text
    .replace(/,\s*,/g, ',')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/^[ \t]+/gm, line => line)
    .replace(/ +([,.;:])/g, '$1')
    .replace(/(^|[.!?]\s+|\n)([a-z][^\s]*)/g, (full, sep: string, word: string) => {
      if (word.includes('@') || word.includes('://') || /^(?:www\.|linkedin\.com|github\.com)/i.test(word)) {
        return full
      }
      return `${sep}${word[0].toUpperCase()}${word.slice(1)}`
    })
    .trim()

  // Layer A (after)
  const post = cleanUnicode(text)
  const stylometryAfter = scoreStylometry(post.text)

  return {
    text: post.text,
    removedUnicode: pre.stats.removedCount + post.stats.removedCount,
    replacedUnicode: pre.stats.replacedCount + post.stats.replacedCount,
    stylometryBefore,
    stylometryAfter,
    editsApplied,
  }
}
