import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { openStore, put } from '../core/store'
import { defaults, type Fact, type Job, type Settings } from '../core/types'
import { ALLOWED_EVENTS, createModel, runUsage, usage } from '../providers/index'
import { computeCostMicros, estimateReservationMicros, resolvePrice, usdToLimitMicros } from '../providers/pricing'
import { buildOpenAIBody } from '../providers/adapters'
import { prepareInput } from '../providers/schemas'

const syntheticJobs: Job[] = [
  {
    id: 'job-1',
    title: 'TypeScript Software Intern',
    company: 'Willow Labs',
    location: 'New York',
    mode: 'Remote',
    term: 'Summer 2027',
    level: 'Intern',
    employment: 'Full-time',
    pay: 38,
    currency: 'USD',
    period: 'hour',
    source: 'synthetic-feed',
    url: 'https://example.org/secret-job-url-1',
    description: 'Build TypeScript web tools and write automated tests.',
    reasons: ['internal-reason-do-not-send'],
  },
  {
    id: 'job-2',
    title: 'Mechanical Field Analyst',
    company: 'Northwind Parts',
    location: 'Austin',
    mode: 'Onsite',
    source: 'synthetic-feed',
    url: 'https://example.org/secret-job-url-2',
    description: 'Inspect hardware inventory logs and coordinate warehouse schedules.',
  },
]

const syntheticFacts: Fact[] = [
  { id: 'f-verified-1', text: 'Built TypeScript testing tools for a campus robotics app.', source: 'C:/private/resume.pdf', verified: true },
  { id: 'f-unverified-2', text: 'Led a secret unverified project DO_NOT_LEAK_UNVERIFIED.', source: 'C:/private/notes.txt', verified: false },
  { id: 'f-verified-3', text: 'Maintained SQLite backup scripts with daily checks.', source: 'synthetic-notes', verified: true, conflict: 'CONFLICT_DO_NOT_LEAK' },
]

function setConfig(db: ReturnType<typeof openStore>, overrides: Partial<Settings>) {
  put(db, 'config', 'settings', { ...defaults, ...overrides })
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function captureConsole() {
  const calls: unknown[] = []
  const origLog = console.log
  const origWarn = console.warn
  const origErr = console.error
  console.log = (...args: unknown[]) => calls.push(args)
  console.warn = (...args: unknown[]) => calls.push(args)
  console.error = (...args: unknown[]) => calls.push(args)
  return {
    calls,
    restore() {
      console.log = origLog
      console.warn = origWarn
      console.error = origErr
    },
  }
}

test('mock adapter handles all four tasks with minimum data and zero spend', async () => {
  const db = openStore(':memory:')
  setConfig(db, { provider: 'mock', monthlyUSD: 0 })
  const fixedNow = () => new Date('2026-12-22T12:00:00.000Z')
  const model = createModel(db, { runId: 'run-mock', now: fixedNow })

  const filters = await model('search', {
    query: 'remote intern full-time $35/hour Summer 2027',
    filters: { region: 'US', extraSecret: 'SECRET_TOKEN' },
  })
  assert.deepEqual(filters, {
    modes: ['Remote'],
    levels: ['Intern'],
    employment: ['Full-time'],
    minPay: 35,
    currency: 'USD',
    period: 'hour',
    term: 'Summer 2027',
  })

  const ranked = (await model('rank', {
    query: 'TypeScript remote intern',
    jobs: syntheticJobs,
  })) as { scores: Record<string, number> }
  assert.ok(ranked.scores['job-1'] > ranked.scores['job-2'])
  assert.ok(ranked.scores['job-1'] >= 0 && ranked.scores['job-1'] <= 100)
  assert.ok(ranked.scores['job-2'] >= 0 && ranked.scores['job-2'] <= 100)

  const drafted = (await model('draft', {
    job: syntheticJobs[0],
    facts: syntheticFacts,
  })) as { factIds: string[] }
  assert.deepEqual(drafted.factIds, ['f-verified-1'])
  assert.ok(!drafted.factIds.includes('f-unverified-2'))

  const classified = await model('classify', { text: 'We would like to invite you to an interview next week.' })
  assert.deepEqual(classified, { event: 'interview' })
  assert.deepEqual(await model('classify', { text: 'Thanks for applying. We received your application.' }), { event: 'confirmation' })
  assert.deepEqual(await model('classify', { text: 'Unfortunately we are not moving forward.' }), { event: 'rejection' })
  assert.deepEqual(await model('classify', { text: 'We are pleased to offer you the position.' }), { event: 'offer' })
  assert.deepEqual(await model('classify', { text: 'Please complete the coding challenge assessment.' }), { event: 'assessment' })
  assert.deepEqual(await model('classify', { text: 'Random synthetic newsletter update.' }), { event: 'other' })

  assert.equal(await model('search', { query: '' }), null)
  assert.equal(await model('classify', {}), null)

  assert.deepEqual(usage(db, { now: fixedNow() }), { spent: 0, reserved: 0, limit: 0 })
  const run = runUsage(db, 'run-mock')
  assert.equal(run.calls, 9)
  assert.equal(run.settled, 9)
  assert.equal(run.spent, 0)
  db.close()
})

test('openai adapter validates fixtures, enforces minimum data, bills full input rate, and logs nothing', async () => {
  const db = openStore(':memory:')
  setConfig(db, { provider: 'openai', monthlyUSD: 5 })
  const fixedNow = () => new Date('2026-12-22T12:00:00.000Z')
  const seenRequests: { url: string; headers: Headers; body: string }[] = []
  const fixtures: unknown[] = [
    { modes: ['Remote'], levels: ['Intern'], minPay: 30, currency: 'usd', term: null, blocked: null, query: null, families: null, employment: null, locations: null, region: null, strict: null, period: null, allowUnknown: null, minScore: null, maxDays: null },
    { items: [{ id: 'job-1', score: 92 }, { id: 'job-2', score: 15 }] },
    { factIds: ['f-verified-1', 'f-verified-3', 'f-verified-1'] },
    { event: 'interview' },
  ]
  const fakeKey = 'sk-synthetic-openai-test-key'
  const consoleSpy = captureConsole()
  try {
    const model = createModel(db, {
      runId: 'run-openai',
      now: fixedNow,
      env: { OPENAI_API_KEY: fakeKey, OPENAI_MODEL: 'gpt-4o-mini' },
      fetch: async (input, init) => {
        const body = String(init?.body ?? '')
        seenRequests.push({ url: String(input), headers: new Headers(init?.headers), body })
        const content = JSON.stringify(fixtures.shift())
        return jsonResponse({
          choices: [{ message: { content } }],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 200,
            prompt_tokens_details: { cached_tokens: 500 },
          },
        })
      },
    })

    const s = await model('search', { query: 'remote intern', filters: { secretField: 'LEAK_CHECK_SEARCH' } })
    assert.deepEqual(s, { modes: ['Remote'], levels: ['Intern'], minPay: 30, currency: 'USD' })

    const r = await model('rank', { query: 'typescript', jobs: syntheticJobs })
    assert.deepEqual(r, { scores: { 'job-1': 92, 'job-2': 15 } })

    const d = await model('draft', { job: syntheticJobs[0], facts: syntheticFacts })
    assert.deepEqual(d, { factIds: ['f-verified-1', 'f-verified-3'] })

    const c = await model('classify', { text: 'Let us schedule a technical screen.', from: 'PRIVATE_SENDER@example.org' })
    assert.deepEqual(c, { event: 'interview' })

    assert.equal(seenRequests.length, 4)
    for (const req of seenRequests) {
      assert.equal(req.url, 'https://api.openai.com/v1/chat/completions')
      assert.equal(req.headers.get('authorization'), `Bearer ${fakeKey}`)
      assert.ok(!req.url.includes(fakeKey))
      const parsed = JSON.parse(req.body)
      assert.equal(parsed.response_format.type, 'json_schema')
      assert.equal(parsed.response_format.json_schema.strict, true)
      assert.equal(parsed.max_completion_tokens > 0, true)
    }

    // Verify minimum data stripping
    assert.ok(!seenRequests[0].body.includes('LEAK_CHECK_SEARCH'))
    assert.ok(!seenRequests[1].body.includes('secret-job-url-1'))
    assert.ok(!seenRequests[1].body.includes('internal-reason-do-not-send'))
    assert.ok(!seenRequests[2].body.includes('DO_NOT_LEAK_UNVERIFIED'))
    assert.ok(!seenRequests[2].body.includes('C:/private/resume.pdf'))
    assert.ok(!seenRequests[2].body.includes('CONFLICT_DO_NOT_LEAK'))
    assert.ok(!seenRequests[3].body.includes('PRIVATE_SENDER@example.org'))

    // 4 calls * (1000 * 0.15 + 200 * 0.60) micros = 4 * 270 = 1080 micros = $0.00108
    // Cached tokens are intentionally NOT discounted.
    assert.deepEqual(usage(db, { now: fixedNow() }), { spent: 0.00108, reserved: 0, limit: 5 })
    const run = runUsage(db, 'run-openai')
    assert.equal(run.calls, 4)
    assert.equal(run.settled, 4)
    assert.equal(run.inputTokens, 4000)
    assert.equal(run.outputTokens, 800)
    assert.equal(run.cachedTokens, 2000)
    assert.equal(run.spent, 0.00108)

    // Ensure no console output and no secrets/inputs in ledger rows
    assert.equal(consoleSpy.calls.length, 0)
    const rows = JSON.stringify(db.prepare('SELECT * FROM provider_ledger').all())
    assert.ok(!rows.includes(fakeKey))
    assert.ok(!rows.includes('Willow Labs'))
    assert.ok(!rows.includes('technical screen'))
  } finally {
    consoleSpy.restore()
    db.close()
  }
})

test('gemini adapter validates fixtures, sends key in header only, and bills thoughtsTokenCount', async () => {
  const db = openStore(':memory:')
  setConfig(db, { provider: 'gemini', monthlyUSD: 5 })
  const fixedNow = () => new Date('2026-12-22T12:00:00.000Z')
  const seenRequests: { url: string; headers: Headers; body: string }[] = []
  const fixtures: unknown[] = [
    { modes: ['Hybrid'], minScore: 70 },
    { items: [{ id: 'job-1', score: 88 }] },
    { factIds: ['f-verified-1'] },
    { event: 'offer' },
  ]
  const fakeKey = 'AIza-synthetic-gemini-test-key'
  const model = createModel(db, {
    runId: 'run-gemini',
    now: fixedNow,
    env: { GEMINI_API_KEY: fakeKey },
    fetch: async (input, init) => {
      const body = String(init?.body ?? '')
      seenRequests.push({ url: String(input), headers: new Headers(init?.headers), body })
      const text = JSON.stringify(fixtures.shift())
      return jsonResponse({
        candidates: [{ content: { parts: [{ text }] } }],
        usageMetadata: {
          promptTokenCount: 1000,
          candidatesTokenCount: 100,
          thoughtsTokenCount: 150,
          cachedContentTokenCount: 200,
          totalTokenCount: 1300, // 50 extra uncategorized tokens -> total output billed = 300
        },
      })
    },
  })

  assert.deepEqual(await model('search', { query: 'hybrid roles' }), { modes: ['Hybrid'], minScore: 70 })
  assert.deepEqual(await model('rank', { query: 'ts', jobs: syntheticJobs }), { scores: { 'job-1': 88 } })
  assert.deepEqual(await model('draft', { job: syntheticJobs[0], facts: syntheticFacts }), { factIds: ['f-verified-1'] })
  assert.deepEqual(await model('classify', { text: 'Offer letter attached.' }), { event: 'offer' })

  for (const req of seenRequests) {
    assert.equal(req.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent')
    assert.ok(!req.url.includes(fakeKey))
    assert.ok(!req.url.includes('?'))
    assert.equal(req.headers.get('x-goog-api-key'), fakeKey)
    const parsed = JSON.parse(req.body)
    assert.equal(parsed.generationConfig.responseMimeType, 'application/json')
    assert.ok(parsed.generationConfig.responseSchema)
    assert.ok(parsed.generationConfig.maxOutputTokens > 0)
    assert.equal('temperature' in parsed.generationConfig, false)
    assert.equal('thinkingConfig' in parsed.generationConfig, false)
  }

  // Per call: input 1000 * 0.30 = 300 micros; output max(100+150, 1300-1000)=300 * 2.50 = 750 micros -> 1050 micros
  // 4 calls = 4200 micros = $0.0042
  assert.deepEqual(usage(db, { now: fixedNow() }), { spent: 0.0042, reserved: 0, limit: 5 })
  const run = runUsage(db, 'run-gemini')
  assert.equal(run.outputTokens, 1200)
  assert.equal(run.spent, 0.0042)
  db.close()
})

test('invalid structured outputs return null and still settle actual billed usage', async () => {
  const db = openStore(':memory:')
  setConfig(db, { provider: 'openai', monthlyUSD: 5 })
  const fixedNow = () => new Date('2026-12-22T12:00:00.000Z')
  const badOutputs: unknown[] = [
    { unknownKey: true },
    { minScore: 150 },
    { currency: 'DOLLARS' },
    { items: [{ id: 'hallucinated-id', score: 50 }] },
    { items: [{ id: 'job-1', score: 101 }] },
    { items: [{ id: 'job-1', score: 50 }, { id: 'job-1', score: 60 }] },
    { factIds: ['f-unverified-2'] },
    { factIds: ['f-does-not-exist'] },
    { event: 'promoted' },
  ]
  const tasks: Array<['search' | 'rank' | 'draft' | 'classify', unknown]> = [
    ['search', { query: 'test' }],
    ['search', { query: 'test' }],
    ['search', { query: 'test' }],
    ['rank', { query: 'test', jobs: syntheticJobs }],
    ['rank', { query: 'test', jobs: syntheticJobs }],
    ['rank', { query: 'test', jobs: syntheticJobs }],
    ['draft', { job: syntheticJobs[0], facts: syntheticFacts }],
    ['draft', { job: syntheticJobs[0], facts: syntheticFacts }],
    ['classify', { text: 'hello' }],
  ]

  let i = 0
  const model = createModel(db, {
    runId: 'run-invalid',
    now: fixedNow,
    env: { OPENAI_API_KEY: 'sk-test' },
    fetch: async () =>
      jsonResponse({
        choices: [{ message: { content: JSON.stringify(badOutputs[i++]) } }],
        usage: { prompt_tokens: 100, completion_tokens: 50 },
      }),
  })

  for (const [task, input] of tasks) {
    assert.equal(await model(task, input), null)
  }

  // 9 calls * (100 * 0.15 + 50 * 0.60) = 9 * 45 = 405 micros = $0.000405
  assert.deepEqual(usage(db, { now: fixedNow() }), { spent: 0.000405, reserved: 0, limit: 5 })
  const run = runUsage(db, 'run-invalid')
  assert.equal(run.settled, 9)
  assert.equal(run.uncertain, 0)
  assert.ok(ALLOWED_EVENTS.includes('other'))
  db.close()
})

test('provider errors classify released vs uncertain failures conservatively', async () => {
  const db = openStore(':memory:')
  setConfig(db, { provider: 'openai', monthlyUSD: 5 })
  const fixedNow = () => new Date('2026-12-22T12:00:00.000Z')

  // Released HTTP statuses (401, 403, 404, 429) leave spent at 0
  for (const status of [401, 403, 404, 429]) {
    const model = createModel(db, {
      runId: `run-${status}`,
      now: fixedNow,
      env: { OPENAI_API_KEY: 'sk-test' },
      fetch: async () => new Response('sensitive-error-body', { status }),
    })
    assert.equal(await model('classify', { text: 'Application received.' }), null)
    const u = usage(db, { now: fixedNow() })
    assert.equal(u.spent, 0)
    assert.equal(u.reserved, 0)
  }

  // Uncertain failures (500, 408, network error, timeout, missing usage, invalid JSON) charge reservedMicros as spent
  const uncertainCases: Array<{ name: string; fn: typeof fetch }> = [
    { name: '500', fn: async () => new Response('boom', { status: 500 }) },
    { name: '408', fn: async () => new Response('timeout', { status: 408 }) },
    { name: '400', fn: async () => new Response('ambiguous', { status: 400 }) },
    { name: 'network', fn: async () => { throw new TypeError('socket hang up') } },
    {
      name: 'timeout',
      fn: async () => {
        const err = new Error('aborted')
        err.name = 'AbortError'
        throw err
      },
    },
    { name: 'missing-usage', fn: async () => jsonResponse({ choices: [{ message: { content: '{"event":"other"}' } }] }) },
    { name: 'malformed-json', fn: async () => new Response('{not json', { status: 200 }) },
  ]

  let prevSpent = 0
  for (const tc of uncertainCases) {
    const model = createModel(db, {
      runId: `run-${tc.name}`,
      now: fixedNow,
      env: { OPENAI_API_KEY: 'sk-test' },
      fetch: tc.fn,
    })
    assert.equal(await model('classify', { text: 'Application received.' }), null, tc.name)
    const u = usage(db, { now: fixedNow() })
    assert.equal(u.reserved, 0, tc.name)
    assert.ok(u.spent > prevSpent, `expected ${tc.name} to charge conservative spend`)
    prevSpent = u.spent
  }

  const allRows = JSON.stringify(db.prepare('SELECT * FROM provider_ledger').all())
  assert.ok(!allRows.includes('sensitive-error-body'))
  db.close()
})

test('missing key, insecure baseUrl, empty inputs, fail-closed pricing, and month isolation', async () => {
  const db = openStore(':memory:')
  setConfig(db, { provider: 'openai', monthlyUSD: 1 })
  let fetchCalls = 0
  const env: Record<string, string | undefined> = {}
  const model = createModel(db, {
    now: () => new Date('2026-12-22T12:00:00.000Z'),
    env,
    fetch: async () => {
      fetchCalls++
      return jsonResponse({})
    },
  })

  // Missing key
  assert.equal(await model('classify', { text: 'hello' }), null)
  assert.equal(fetchCalls, 0)

  // Empty rank / draft with only unverified facts short-circuit with 0 HTTP calls
  env.OPENAI_API_KEY = 'sk-test'
  assert.deepEqual(await model('rank', { query: 'test', jobs: [] }), { scores: {} })
  assert.deepEqual(await model('draft', { job: syntheticJobs[0], facts: [syntheticFacts[1]] }), { factIds: [] })
  assert.equal(fetchCalls, 0)

  // Insecure remote HTTP base URL rejected
  env.OPENAI_BASE_URL = 'http://example.com/v1'
  assert.equal(await model('classify', { text: 'hello' }), null)
  assert.equal(fetchCalls, 0)

  // Pricing fail-closed & rounding checks
  assert.equal(usdToLimitMicros(0), 0)
  assert.equal(usdToLimitMicros(-5), 0)
  assert.equal(usdToLimitMicros(1.2345679), 1_234_567)

  assert.equal(resolvePrice('openai', 'unknown-future-model', {}), null)
  assert.equal(resolvePrice('openai', 'unknown-future-model', { OPENAI_INPUT_USD_PER_MTOK: '1.0' }), null)
  assert.equal(resolvePrice('gemini', 'gemini-2.5-flash', {}), null)
  assert.equal(resolvePrice('gemini', 'gemini-2.5-pro', {}), null)
  assert.equal(resolvePrice('gemini', 'gemini-3.5-flash-lite', { GEMINI_INPUT_USD_PER_MTOK: 'not-a-number' }), null)
  assert.equal(resolvePrice('gemini', 'gemini-3.5-flash-lite', { GEMINI_OUTPUT_USD_PER_MTOK: '-1' }), null)

  // gemini-3.8-flash uses conservative post-intro standard rate ($1.50 / $7.50)
  const flash38 = resolvePrice('gemini', 'gemini-3.8-flash', {})
  assert.deepEqual(flash38, { inputPerMTok: 1.5, outputPerMTok: 7.5, source: 'table' })

  const customUnknown = resolvePrice('openai', 'unknown-future-model', { OPENAI_INPUT_USD_PER_MTOK: '1.0', OPENAI_OUTPUT_USD_PER_MTOK: '2.0' })
  assert.deepEqual(customUnknown, { inputPerMTok: 1.0, outputPerMTok: 2.0, source: 'env' })
  assert.equal(computeCostMicros(customUnknown!, 1000, 500), 2000)

  const validOverride = resolvePrice('openai', 'gpt-4o-mini', { OPENAI_INPUT_USD_PER_MTOK: '1.0', OPENAI_OUTPUT_USD_PER_MTOK: '2.0' })
  assert.equal(validOverride?.source, 'env')
  assert.equal(computeCostMicros(validOverride!, 1000, 500), 2000)

  // Unlisted/deprecated model fails closed inside createModel with 0 HTTP calls and 0 spend/reserved
  setConfig(db, { provider: 'gemini', monthlyUSD: 1 })
  const unknownGemini = createModel(db, {
    now: () => new Date('2026-12-22T12:00:00.000Z'),
    env: { GEMINI_API_KEY: 'gm-test', GEMINI_MODEL: 'gemini-2.5-flash' },
    fetch: async () => {
      fetchCalls++
      return jsonResponse({})
    },
  })
  assert.equal(await unknownGemini('classify', { text: 'test' }), null)
  assert.equal(fetchCalls, 0)
  assert.deepEqual(usage(db, { month: '2026-12' }), { spent: 0, reserved: 0, limit: 1 })

  // Month isolation
  setConfig(db, { provider: 'openai', monthlyUSD: 1 })
  const decModel = createModel(db, {
    now: () => new Date('2026-12-31T23:59:00.000Z'),
    env: { OPENAI_API_KEY: 'sk-test' },
    fetch: async () =>
      jsonResponse({
        choices: [{ message: { content: '{"event":"other"}' } }],
        usage: { prompt_tokens: 1000, completion_tokens: 100 },
      }),
  })
  assert.deepEqual(await decModel('classify', { text: 'test' }), { event: 'other' })
  assert.ok(usage(db, { month: '2026-12' }).spent > 0)
  assert.equal(usage(db, { month: '2027-01' }).spent, 0)
  db.close()
})

test('in-flight reservation blocks concurrent calls that exceed monthly cap', async () => {
  const db = openStore(':memory:')
  const now = () => new Date('2026-12-22T12:00:00.000Z')
  const prepared = prepareInput('classify', { text: 'Interview scheduled tomorrow.' })!
  const body = buildOpenAIBody(prepared, 'gpt-4o-mini', 128)
  const price = resolvePrice('openai', 'gpt-4o-mini', {})!
  const singleReserveMicros = estimateReservationMicros(price, Buffer.byteLength(body, 'utf8'), 128)

  // Allow exactly 1 reservation at a time (1.5x single reserve)
  setConfig(db, { provider: 'openai', monthlyUSD: (singleReserveMicros * 1.5) / 1_000_000 })

  let releaseFirst!: () => void
  let markStarted!: () => void
  const startedPromise = new Promise<void>((r) => {
    markStarted = r
  })
  let fetchCalls = 0

  const model = createModel(db, {
    now,
    env: { OPENAI_API_KEY: 'sk-test', OPENAI_MODEL: 'gpt-4o-mini' },
    fetch: async () => {
      fetchCalls++
      markStarted()
      await new Promise<void>((r) => {
        releaseFirst = r
      })
      return jsonResponse({
        choices: [{ message: { content: '{"event":"interview"}' } }],
        usage: { prompt_tokens: 100, completion_tokens: 20 },
      })
    },
  })

  const firstCall = model('classify', { text: 'Interview scheduled tomorrow.' })
  await startedPromise

  // While first is in-flight, reserved equals singleReserveMicros
  const mid = usage(db, { now: now() })
  assert.equal(Math.round(mid.reserved * 1_000_000), singleReserveMicros)
  assert.equal(mid.spent, 0)

  // Second concurrent call exceeds cap because first is reserved
  const secondResult = await model('classify', { text: 'Interview scheduled tomorrow.' })
  assert.equal(secondResult, null)
  assert.equal(fetchCalls, 1)

  // Finish first call; reservation clears and actual spend settles
  releaseFirst()
  assert.deepEqual(await firstCall, { event: 'interview' })
  const after = usage(db, { now: now() })
  assert.equal(after.reserved, 0)
  assert.equal(after.spent, computeCostMicros(price, 100, 20) / 1_000_000)
  db.close()
})

test('uncertain failure consumes budget cap and blocks subsequent live calls', async () => {
  const db = openStore(':memory:')
  const now = () => new Date('2026-12-22T12:00:00.000Z')
  const prepared = prepareInput('classify', { text: 'Interview scheduled tomorrow.' })!
  const body = buildOpenAIBody(prepared, 'gpt-4o-mini', 128)
  const price = resolvePrice('openai', 'gpt-4o-mini', {})!
  const singleReserveMicros = estimateReservationMicros(price, Buffer.byteLength(body, 'utf8'), 128)

  // Allow exactly 1 reservation total
  setConfig(db, { provider: 'openai', monthlyUSD: singleReserveMicros / 1_000_000 })
  let fetchCalls = 0
  const model = createModel(db, {
    now,
    env: { OPENAI_API_KEY: 'sk-test', OPENAI_MODEL: 'gpt-4o-mini' },
    fetch: async () => {
      fetchCalls++
      return new Response('server error', { status: 503 })
    },
  })

  assert.equal(await model('classify', { text: 'Interview scheduled tomorrow.' }), null)
  assert.equal(fetchCalls, 1)
  const afterFirst = usage(db, { now: now() })
  assert.equal(afterFirst.reserved, 0)
  assert.equal(Math.round(afterFirst.spent * 1_000_000), singleReserveMicros)

  // Budget is now exhausted by the uncertain 503 failure; next call must NOT hit fetch
  assert.equal(await model('classify', { text: 'Interview scheduled tomorrow.' }), null)
  assert.equal(fetchCalls, 1)
  db.close()
})

test('loopback HTTP server integration works for openai and gemini adapters', async () => {
  let lastAuth = ''
  let lastGeminiKey = ''
  let lastUrl = ''
  const server = createServer((req, res) => {
    lastUrl = req.url ?? ''
    if (lastUrl === '/chat/completions') {
      lastAuth = String(req.headers.authorization ?? '')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        choices: [{ message: { content: '{"event":"assessment"}' } }],
        usage: { prompt_tokens: 50, completion_tokens: 10 },
      }))
      return
    }
    lastGeminiKey = String(req.headers['x-goog-api-key'] ?? '')
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      candidates: [{ content: { parts: [{ text: '{"event":"rejection"}' }] } }],
      usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10 },
    }))
  })

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const address = server.address() as { port: number }
  const baseUrl = `http://127.0.0.1:${address.port}`
  const db = openStore(':memory:')
  try {
    setConfig(db, { provider: 'openai', monthlyUSD: 1 })
    const openaiModel = createModel(db, {
      env: { OPENAI_API_KEY: 'sk-loop', OPENAI_BASE_URL: baseUrl },
    })
    assert.deepEqual(await openaiModel('classify', { text: 'Please finish the coding test.' }), { event: 'assessment' })
    assert.equal(lastAuth, 'Bearer sk-loop')

    setConfig(db, { provider: 'gemini', monthlyUSD: 1 })
    const geminiModel = createModel(db, {
      env: { GEMINI_API_KEY: 'gm-loop', GEMINI_BASE_URL: baseUrl },
    })
    assert.deepEqual(await geminiModel('classify', { text: 'We decided not to proceed.' }), { event: 'rejection' })
    assert.equal(lastGeminiKey, 'gm-loop')
    assert.ok(!lastUrl.includes('gm-loop'))
  } finally {
    db.close()
    server.close()
  }
})

test('monthly cap is atomic across concurrent OS processes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pjb-provider-conc-'))
  const dbPath = join(dir, 'board.sqlite')
  const db = openStore(dbPath)
  const nowIso = '2026-12-22T12:00:00.000Z'
  const prepared = prepareInput('classify', { text: 'Interview invitation.' })!
  const body = buildOpenAIBody(prepared, 'gpt-4o-mini', 128)
  const price = resolvePrice('openai', 'gpt-4o-mini', {})!
  const singleReserveMicros = estimateReservationMicros(price, Buffer.byteLength(body, 'utf8'), 128)

  // Cap permits at most 3 concurrent in-flight reservations
  const limitUSD = (singleReserveMicros * 3 + 10) / 1_000_000
  setConfig(db, { provider: 'openai', monthlyUSD: limitUSD })
  db.close()

  const tsxCli = resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs')
  const workerScript = `
    import { openStore } from './core/store'
    import { createModel } from './providers/index'
    async function main() {
      const db = openStore(process.env.TEST_DB_PATH!)
      const model = createModel(db, {
        now: () => new Date('${nowIso}'),
        env: { OPENAI_API_KEY: 'sk-proc', OPENAI_MODEL: 'gpt-4o-mini' },
        fetch: async () => {
          await new Promise((r) => setTimeout(r, 450))
          return new Response(JSON.stringify({
            choices: [{ message: { content: '{"event":"interview"}' } }],
            usage: { prompt_tokens: 100, completion_tokens: 20 }
          }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        },
      })
      const out = await model('classify', { text: 'Interview invitation.' })
      console.log(out ? 'ACCEPTED' : 'REJECTED')
      db.close()
    }
    main().catch((err) => { console.error(err); process.exit(1) })
  `

  try {
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveProc) => {
          const child = spawn(process.execPath, [tsxCli, '-e', workerScript], {
            env: { ...process.env, TEST_DB_PATH: dbPath },
            stdio: ['ignore', 'pipe', 'pipe'],
          })
          let stdout = ''
          let stderr = ''
          child.stdout.on('data', (d) => { stdout += String(d) })
          child.stderr.on('data', (d) => { stderr += String(d) })
          child.on('close', (code) => resolveProc({ code, stdout: stdout.trim(), stderr: stderr.trim() }))
        }),
      ),
    )

    for (const r of results) {
      assert.equal(r.code, 0, `child failed: ${r.stderr}`)
    }
    const accepted = results.filter((r) => r.stdout === 'ACCEPTED').length
    const rejected = results.filter((r) => r.stdout === 'REJECTED').length
    assert.equal(accepted + rejected, 8)
    assert.equal(accepted, 3, `expected exactly 3 accepted under concurrent cap, got ${accepted}`)
    assert.equal(rejected, 5)

    const verifyDb = openStore(dbPath)
    try {
      const u = usage(verifyDb, { month: '2026-12' })
      assert.equal(u.reserved, 0)
      assert.ok(u.spent <= u.limit)
      const expectedSpent = (3 * computeCostMicros(price, 100, 20)) / 1_000_000
      assert.equal(u.spent, expectedSpent)
    } finally {
      verifyDb.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
