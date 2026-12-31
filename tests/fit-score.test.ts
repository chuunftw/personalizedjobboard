import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore, put } from '../core/store'
import { hooks } from '../core/services'
import { defaults, type Filters, type Job, type Model, type Profile } from '../core/types'
import {
  effectiveSearchQuery,
  fitScore,
  fitScoreCacheKey,
  keywordScore,
  search,
} from '../discovery'

function withTempHome(fn: (homeDir: string, dbPath: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'fit-score-test-'))
  const dbPath = join(dir, 'board.sqlite')
  return fn(dir, dbPath).finally(() => {
    rmSync(dir, { recursive: true, force: true })
  })
}

function cleanEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NODE_ENV: process.env.NODE_ENV ?? 'test' }
  for (const [k, v] of Object.entries(process.env)) {
    if (/TOKEN|SECRET|KEY|CRED|PASS|GMAIL|GOOGLE|OPENAI|GEMINI/i.test(k)) continue
    if (v !== undefined) env[k] = v
  }
  return { ...env, ...extra }
}

function baseJob(overrides: Partial<Job> & Pick<Job, 'id' | 'title' | 'company'>): Job {
  return {
    url: `https://example.org/jobs/${overrides.id}`,
    source: 'fixture',
    location: 'Remote - US',
    mode: 'Remote',
    term: 'Summer 2027',
    employment: 'internship',
    level: 'intern',
    pay: 40,
    currency: 'USD',
    period: 'hour',
    posted: new Date().toISOString(),
    description: 'General engineering internship.',
    ...overrides,
  }
}

test('both semantic vs keyword threshold directions agree across search, background search, and eligible', async () => {
  await withTempHome(async (_dir, dbPath) => {
    const db = openStore(dbPath)
    try {
      const filters: Filters = {
        query: 'typescript distributed systems',
        minPay: 30,
        currency: 'USD',
        period: 'hour',
        region: 'US',
        minScore: 70,
      }
      put(db, 'config', 'settings', {
        ...defaults,
        provider: 'openai',
        monthlyUSD: 5,
        filters,
      })

      // Direction 1: keyword score < 70, semantic score >= 70 -> included everywhere.
      const semanticPass = baseJob({
        id: 'sem-pass',
        title: 'Product Platform Intern',
        company: 'Willow Labs',
        description: 'Build reliable backend developer tooling and internal APIs.',
      })
      // Direction 2: keyword score >= 70, semantic score < 70 -> excluded everywhere.
      const semanticFail = baseJob({
        id: 'sem-fail',
        title: 'TypeScript Distributed Systems Intern',
        company: 'Cedar Corp',
        description: 'TypeScript distributed systems role with keyword overlap only.',
      })

      const kwPass = keywordScore(semanticPass, filters.query!, filters).score
      const kwFail = keywordScore(semanticFail, filters.query!, filters).score
      assert.ok(kwPass < 70, `expected keyword score < 70, got ${kwPass}`)
      assert.ok(kwFail >= 70, `expected keyword score >= 70, got ${kwFail}`)

      put(db, 'jobs', semanticPass.id, semanticPass)
      put(db, 'jobs', semanticFail.id, semanticFail)

      let rankCalls = 0
      const rankModel: Model = async (task) => {
        if (task !== 'rank') return null
        rankCalls += 1
        return { scores: { 'sem-pass': 88, 'sem-fail': 42 } }
      }

      // Interactive search populates cache with semantic scores.
      const interactive = await search(db, filters.query!, filters, false, rankModel)
      assert.equal(rankCalls, 1)
      assert.deepEqual(interactive.jobs.map(j => j.id), ['sem-pass'])
      assert.equal(interactive.jobs[0].score, 88)
      assert.ok(interactive.jobs[0].reasons?.some(r => r === 'Semantic rank: 88/100 (model)'))

      // Second interactive search with a NEW model closure reuses cached scores (0 extra calls).
      const secondModel: Model = async () => {
        throw new Error('paid model must not be called on cache hit')
      }
      const repeat = await search(db, '', filters, false, secondModel)
      assert.deepEqual(repeat.jobs.map(j => j.id), ['sem-pass'])
      assert.equal(repeat.jobs[0].score, 88)
      assert.ok(repeat.jobs[0].reasons?.some(r => r === 'Semantic rank: 88/100 (model)'))

      // Background search (no model) reuses semantic scores and provenance.
      const background = await search(db, '', filters, false, undefined)
      assert.deepEqual(background.jobs.map(j => j.id), ['sem-pass'])
      assert.equal(background.jobs[0].score, 88)
      assert.ok(background.jobs[0].reasons?.some(r => r === 'Semantic rank: 88/100 (model)'))

      // Worker eligible() agrees in both directions and ignores spoofed client scores.
      const services = hooks(db)
      assert.equal(await services.eligible({ ...semanticPass, score: 1 }), true)
      assert.equal(await services.eligible({ ...semanticFail, score: 100 }), false)

      // Persisted stale job.score on the jobs table is also never trusted.
      put(db, 'jobs', semanticPass.id, { ...semanticPass, score: 0 })
      put(db, 'jobs', semanticFail.id, { ...semanticFail, score: 100 })
      assert.equal(await services.eligible(semanticPass), true)
      assert.equal(await services.eligible(semanticFail), false)
    } finally {
      db.close()
    }
  })
})

test('incremental cache only ranks new jobs and never caches keyword fallback', async () => {
  await withTempHome(async (_dir, dbPath) => {
    const db = openStore(dbPath)
    try {
      const filters: Filters = { query: 'backend', minPay: 30, currency: 'USD', period: 'hour', region: 'US' }
      put(db, 'config', 'settings', { ...defaults, provider: 'openai', monthlyUSD: 5, filters })

      const j1 = baseJob({ id: 'j1', title: 'Backend Intern', company: 'Northstar' })
      const j2 = baseJob({ id: 'j2', title: 'API Intern', company: 'Harbor' })
      put(db, 'jobs', j1.id, j1)

      // Model-less call falls back to keyword without poisoning cache.
      const before = await search(db, '', filters, false, undefined)
      assert.ok(before.jobs[0].reasons?.some(r => /^Keyword rank: \d+\/100$/.test(r)))

      // Failing model falls back to keyword without poisoning cache.
      const nullModel: Model = async () => null
      const afterNull = await search(db, '', filters, false, nullModel)
      assert.ok(afterNull.jobs[0].reasons?.some(r => /^Keyword rank: \d+\/100$/.test(r)))

      // Now model succeeds for j1 and caches semantic score.
      const rankedBatches: string[][] = []
      const model: Model = async (task, input) => {
        if (task !== 'rank') return null
        const ids = (input as { jobs: { id: string }[] }).jobs.map(j => j.id)
        rankedBatches.push(ids)
        return {
          scores: Object.fromEntries(ids.map(id => [id, id === 'j1' ? 81 : 90])),
        }
      }

      const r1 = await search(db, '', filters, false, model)
      assert.deepEqual(rankedBatches, [['j1']])
      assert.equal(r1.jobs[0].score, 81)

      // Adding j2 sends ONLY j2 to the model.
      put(db, 'jobs', j2.id, j2)
      const r2 = await search(db, '', filters, false, model)
      assert.deepEqual(rankedBatches, [['j1'], ['j2']])
      assert.deepEqual(r2.jobs.map(j => ({ id: j.id, score: j.score })), [
        { id: 'j2', score: 90 },
        { id: 'j1', score: 81 },
      ])
    } finally {
      db.close()
    }
  })
})

test('cross-process worker eligible and background search share cached semantic scores', async () => {
  await withTempHome(async (dir, dbPath) => {
    const db = openStore(dbPath)
    const filters: Filters = {
      query: 'rust compiler',
      minPay: 30,
      currency: 'USD',
      period: 'hour',
      region: 'US',
      minScore: 75,
    }
    const passJob = baseJob({
      id: 'xp-pass',
      title: 'Systems Intern',
      company: 'Maple Cloud',
      description: 'Low-level developer tools.',
    })
    const failJob = baseJob({
      id: 'xp-fail',
      title: 'Rust Compiler Intern',
      company: 'Birch Labs',
      description: 'Rust compiler engineering role.',
    })
    try {
      put(db, 'config', 'settings', {
        ...defaults,
        provider: 'openai',
        monthlyUSD: 5,
        filters,
      })
      put(db, 'jobs', passJob.id, passJob)
      put(db, 'jobs', failJob.id, failJob)

      const model: Model = async (task) => task === 'rank'
        ? { scores: { 'xp-pass': 91, 'xp-fail': 40 } }
        : null

      const first = await search(db, 'rust compiler', filters, false, model)
      assert.deepEqual(first.jobs.map(j => j.id), ['xp-pass'])
    } finally {
      db.close()
    }

    // Separate OS process opening the same SQLite DB with no credentials set.
    const scriptPath = join(dir, 'cross-process-check.ts')
    writeFileSync(scriptPath, `
      import assert from 'node:assert/strict'
      import { openStore, get } from ${JSON.stringify(join(process.cwd(), 'core', 'store.ts'))}
      import { hooks } from ${JSON.stringify(join(process.cwd(), 'core', 'services.ts'))}
      import { search } from ${JSON.stringify(join(process.cwd(), 'discovery', 'index.ts'))}
      const db = openStore()
      async function main() {
        try {
          const passJob = get(db, 'jobs', 'xp-pass', null)
          const failJob = get(db, 'jobs', 'xp-fail', null)
          const bg = await search(db, '', { query: 'rust compiler', minPay: 30, currency: 'USD', period: 'hour', region: 'US', minScore: 75 }, false, undefined)
          assert.deepEqual(bg.jobs.map((j: { id: string }) => j.id), ['xp-pass'])
          assert.equal(bg.jobs[0].score, 91)
          assert.ok(bg.jobs[0].reasons?.some((r: string) => r === 'Semantic rank: 91/100 (model)'))
          const svc = hooks(db)
          assert.equal(await svc.eligible({ ...passJob, score: 5 }), true)
          assert.equal(await svc.eligible({ ...failJob, score: 99 }), false)
          console.log('CROSS_PROCESS_OK')
        } finally {
          db.close()
        }
      }
      void main()
    `)
    const out = execFileSync(process.execPath, ['--import', 'tsx', scriptPath], {
      cwd: process.cwd(),
      env: cleanEnv({ BOARD_HOME: dir }),
      encoding: 'utf8',
    })
    assert.match(out, /CROSS_PROCESS_OK/)
  })
})

test('default search empty string matches filters.query and normalizes whitespace', async () => {
  await withTempHome(async (_dir, dbPath) => {
    const db = openStore(dbPath)
    try {
      const filters: Filters = {
        query: '  typescript systems  ',
        minPay: 30,
        currency: 'USD',
        period: 'hour',
        region: 'US',
        minScore: 75,
      }
      put(db, 'config', 'settings', {
        ...defaults,
        provider: 'openai',
        monthlyUSD: 5,
        filters,
      })

      const job = baseJob({ id: 'q-job', title: 'Platform Intern', company: 'Willow Labs' })
      put(db, 'jobs', job.id, job)

      assert.equal(effectiveSearchQuery('', filters), 'typescript systems')
      assert.equal(effectiveSearchQuery('typescript systems', {}), 'typescript systems')
      assert.equal(
        fitScoreCacheKey(db, job, '', filters),
        fitScoreCacheKey(db, job, 'typescript systems', { ...filters, query: undefined }),
      )

      let calls = 0
      const model: Model = async (task) => {
        if (task !== 'rank') return null
        calls += 1
        return { scores: { 'q-job': 84 } }
      }

      // Seed via explicit query (without filters.query).
      const explicit = await search(db, 'typescript systems', { ...filters, query: undefined }, false, model)
      assert.equal(calls, 1)
      assert.equal(explicit.jobs[0].score, 84)

      // Default search '' with filters.query reuses the exact same cache entry.
      const defaultSearch = await search(db, '', filters, false, undefined)
      assert.equal(defaultSearch.jobs[0].score, 84)
      assert.ok(defaultSearch.jobs[0].reasons?.some(r => r === 'Semantic rank: 84/100 (model)'))

      // Worker eligible() reuses it too (0 extra calls).
      assert.equal(await hooks(db).eligible(job), true)
      assert.equal(calls, 1)
    } finally {
      db.close()
    }
  })
})

test('cache invalidates on relevant profile, preference, provider, model, job, and query changes', async () => {
  await withTempHome(async (_dir, dbPath) => {
    const db = openStore(dbPath)
    try {
      const filters: Filters = { query: 'backend', families: ['software'], minScore: 60 }
      const prof: Profile = {
        facts: [{ id: 'f1', text: 'Built TypeScript APIs.', source: 'resume', verified: true }],
        answers: { authorized: 'Yes' },
        files: [],
      }
      put(db, 'profile', 'current', prof)
      put(db, 'config', 'settings', { ...defaults, provider: 'openai', monthlyUSD: 5, filters })

      const job = baseJob({ id: 'inv-1', title: 'Backend Intern', company: 'Northstar' })
      put(db, 'jobs', job.id, job)

      const envA = { OPENAI_MODEL: 'gpt-4o-mini' }
      const envB = { OPENAI_MODEL: 'gpt-4.1-mini' }
      const baseKey = fitScoreCacheKey(db, job, '', filters, envA)

      // Irrelevant changes keep the exact same key.
      assert.equal(
        fitScoreCacheKey(db, job, '', { ...filters, minScore: 90, minPay: 50, strict: true }, envA),
        baseKey,
      )
      assert.equal(
        fitScoreCacheKey(db, { ...job, score: 99, reasons: ['stale'] }, '', filters, envA),
        baseKey,
      )
      put(db, 'config', 'settings', { ...defaults, provider: 'openai', monthlyUSD: 5, dailyCap: 99, paused: true, filters })
      assert.equal(fitScoreCacheKey(db, job, '', filters, envA), baseKey)

      put(db, 'profile', 'current', {
        ...prof,
        answers: { authorized: 'No' },
        facts: [...prof.facts, { id: 'f2', text: 'Draft unverified fact.', source: 'upload', verified: false }],
      })
      assert.equal(fitScoreCacheKey(db, job, '', filters, envA), baseKey)

      // Relevant changes produce new keys.
      assert.notEqual(fitScoreCacheKey(db, job, '', { ...filters, families: ['data'] }, envA), baseKey)
      assert.notEqual(fitScoreCacheKey(db, job, '', { ...filters, query: 'frontend' }, envA), baseKey)
      assert.notEqual(fitScoreCacheKey(db, { ...job, description: 'Updated job requirements.' }, '', filters, envA), baseKey)
      assert.notEqual(fitScoreCacheKey(db, { ...job, pay: 55 }, '', filters, envA), baseKey)
      assert.notEqual(fitScoreCacheKey(db, job, '', filters, envB), baseKey)

      put(db, 'config', 'settings', { ...defaults, provider: 'gemini', monthlyUSD: 5, filters })
      assert.notEqual(fitScoreCacheKey(db, job, '', filters, envA), baseKey)

      // Verified profile fact added, edited, unverified, or conflicted invalidates.
      put(db, 'config', 'settings', { ...defaults, provider: 'openai', monthlyUSD: 5, filters })
      put(db, 'profile', 'current', {
        ...prof,
        facts: [{ id: 'f1', text: 'Built Go and TypeScript APIs.', source: 'resume', verified: true }],
      })
      assert.notEqual(fitScoreCacheKey(db, job, '', filters, envA), baseKey)

      put(db, 'profile', 'current', {
        ...prof,
        facts: [{ id: 'f1', text: 'Built TypeScript APIs.', source: 'resume', verified: true, conflict: 'date mismatch' }],
      })
      assert.notEqual(fitScoreCacheKey(db, job, '', filters, envA), baseKey)

      // End-to-end: changing verified profile fact triggers re-score via model and updates eligible().
      put(db, 'profile', 'current', prof)
      const scored1 = await fitScore(db, job, '', filters, {
        env: envA,
        model: async (task) => (task === 'rank' ? { scores: { 'inv-1': 85 } } : null),
      })
      assert.equal(scored1.score, 85)
      assert.equal(scored1.provenance, 'semantic')
      assert.equal(await hooks(db).eligible(job), true)

      // Changing verified fact invalidates cached 85; with no API key configured, falls back to keyword.
      put(db, 'profile', 'current', {
        ...prof,
        facts: [
          ...prof.facts,
          { id: 'f3', text: 'Led distributed storage migration.', source: 'resume', verified: true },
        ],
      })
      const afterProfileChange = await fitScore(db, job, '', filters, { env: envA })
      assert.equal(afterProfileChange.provenance, 'keyword')
      assert.equal(afterProfileChange.cached, false)
    } finally {
      db.close()
    }
  })
})

test('mock provider uses the same cache reuse policy as paid providers', async () => {
  await withTempHome(async (_dir, dbPath) => {
    const db = openStore(dbPath)
    try {
      const filters: Filters = {
        query: 'platform',
        minPay: 30,
        currency: 'USD',
        period: 'hour',
        region: 'US',
        minScore: 70,
      }
      put(db, 'config', 'settings', { ...defaults, provider: 'mock', filters })

      const job = baseJob({
        id: 'mock-1',
        title: 'Associate Intern',
        company: 'Pine Systems',
        description: 'Generalist engineering team.',
      })
      put(db, 'jobs', job.id, job)
      assert.ok(keywordScore(job, filters.query!, filters).score < 70)

      let calls = 0
      await search(db, '', filters, false, async (task) => {
        if (task !== 'rank') return null
        calls += 1
        return { scores: { 'mock-1': 82 } }
      })
      assert.equal(calls, 1)

      // Repeat search with a failing/throwing model still reuses cached semantic score (0 extra calls).
      const afterFail = await search(db, '', filters, false, async () => {
        throw new Error('must not be called on warm cache')
      })
      assert.deepEqual(afterFail.jobs.map(j => j.id), ['mock-1'])
      assert.equal(afterFail.jobs[0].score, 82)
      assert.ok(afterFail.jobs[0].reasons?.some(r => r === 'Semantic rank: 82/100 (model)'))

      const bg = await search(db, '', filters, false, undefined)
      assert.deepEqual(bg.jobs.map(j => j.id), ['mock-1'])
      assert.equal(bg.jobs[0].score, 82)
      assert.ok(bg.jobs[0].reasons?.some(r => r === 'Semantic rank: 82/100 (model)'))
      assert.equal(await hooks(db).eligible(job), true)
    } finally {
      db.close()
    }
  })
})

test('cold cache background search and eligible agree on keyword fallback without calling models', async () => {
  await withTempHome(async (_dir, dbPath) => {
    const db = openStore(dbPath)
    try {
      // Empty query: mock provider runMock scores 50, while keywordScore scores 55 + 5 (pay) + 3 (posted) = 63.
      const filters: Filters = { minPay: 30, currency: 'USD', period: 'hour', region: 'US', minScore: 60 }
      put(db, 'config', 'settings', { ...defaults, provider: 'mock', filters })

      const job = baseJob({ id: 'cold-1', title: 'Software Intern', company: 'Acorn Labs' })
      put(db, 'jobs', job.id, job)
      assert.equal(keywordScore(job, '', filters).score, 63)

      const bg = await search(db, '', filters, false, undefined)
      assert.deepEqual(bg.jobs.map(j => j.id), ['cold-1'])
      assert.equal(bg.jobs[0].score, 63)
      assert.ok(bg.jobs[0].reasons?.some(r => r === 'Keyword rank: 63/100'))

      // eligible() must use the exact same cold keyword fallback (63 >= 60), NOT mock's 50.
      assert.equal(await hooks(db).eligible(job), true)

      // No model calls / ledger table should have been created by eligible().
      const ledger = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='provider_ledger'").get()
      assert.equal(ledger, undefined)

      // Raising minScore above keyword fallback (64 > 63) rejects in both background search and eligible().
      const tighter = { ...filters, minScore: 64 }
      put(db, 'config', 'settings', { ...defaults, provider: 'mock', filters: tighter })
      assert.deepEqual((await search(db, '', tighter, false, undefined)).jobs, [])
      assert.equal(await hooks(db).eligible(job), false)
    } finally {
      db.close()
    }
  })
})

test('warm cache after model failure stays consistent between search and eligible', async () => {
  await withTempHome(async (_dir, dbPath) => {
    const db = openStore(dbPath)
    try {
      for (const provider of ['mock', 'openai'] as const) {
        const filters: Filters = {
          query: 'distributed compilers',
          minPay: 30,
          currency: 'USD',
          period: 'hour',
          region: 'US',
          minScore: 75,
        }
        put(db, 'config', 'settings', { ...defaults, provider, monthlyUSD: 5, filters })
        const job = baseJob({
          id: `warm-fail-${provider}`,
          title: 'Associate Intern',
          company: 'Spruce Tech',
          description: 'Generalist role.',
        })
        put(db, 'jobs', job.id, job)
        assert.ok(keywordScore(job, filters.query!, filters).score < 75)

        // Warm cache with semantic pass (88 >= 75).
        const seeded = await search(db, '', filters, false, async (task) => (
          task === 'rank' ? { scores: { [job.id]: 88 } } : null
        ))
        assert.deepEqual(seeded.jobs.map(j => j.id), [job.id])

        // Subsequent search with null/throwing model must keep cached semantic 88, matching eligible().
        const nullRes = await search(db, '', filters, false, async () => null)
        const throwRes = await search(db, '', filters, false, async () => {
          throw new Error('upstream outage')
        })
        assert.deepEqual(nullRes.jobs.map(j => j.id), [job.id])
        assert.equal(nullRes.jobs[0].score, 88)
        assert.ok(nullRes.jobs[0].reasons?.some(r => r === 'Semantic rank: 88/100 (model)'))
        assert.deepEqual(throwRes.jobs.map(j => j.id), [job.id])
        assert.equal(throwRes.jobs[0].score, 88)
        assert.ok(throwRes.jobs[0].reasons?.some(r => r === 'Semantic rank: 88/100 (model)'))
        assert.equal(await hooks(db).eligible(job), true)
      }
    } finally {
      db.close()
    }
  })
})

test('hard requirements are always rechecked against latest persisted job and filters', async () => {
  await withTempHome(async (_dir, dbPath) => {
    const db = openStore(dbPath)
    try {
      const filters: Filters = {
        query: 'backend',
        minPay: 35,
        exclusivePay: true,
        currency: 'USD',
        period: 'hour',
        region: 'US',
        blocked: ['Blocked Co'],
        minScore: 70,
      }
      put(db, 'config', 'settings', { ...defaults, provider: 'openai', monthlyUSD: 5, filters })

      const job = baseJob({ id: 'hr-1', title: 'Backend Intern', company: 'Harbor', pay: 40 })
      put(db, 'jobs', job.id, job)

      await search(db, '', filters, false, async (task) => (
        task === 'rank' ? { scores: { 'hr-1': 95 } } : null
      ))
      const svc = hooks(db)
      assert.equal(await svc.eligible(job), true)

      // Job closed in DB: rejected even if client passes open copy with high score.
      put(db, 'jobs', job.id, { ...job, closed: true })
      assert.equal(await svc.eligible({ ...job, closed: false, score: 100 }), false)

      // URL changed in DB: rejected even if client passes old URL with high score.
      put(db, 'jobs', job.id, { ...job, url: 'https://example.org/jobs/moved' })
      assert.equal(await svc.eligible({ ...job, score: 100 }), false)

      // Pay dropped to exact minPay under exclusivePay: rejected.
      put(db, 'jobs', job.id, { ...job, pay: 35 })
      assert.equal(await svc.eligible({ ...job, pay: 45, score: 100 }), false)

      // Company updated to blocked term: rejected.
      put(db, 'jobs', job.id, { ...job, company: 'Blocked Co' })
      assert.equal(await svc.eligible({ ...job, company: 'Harbor', score: 100 }), false)

      // Restore job, tighten settings.filters.minPay above job.pay: rejected even with cached score 95.
      put(db, 'jobs', job.id, job)
      put(db, 'config', 'settings', {
        ...defaults,
        provider: 'openai',
        monthlyUSD: 5,
        filters: { ...filters, minPay: 50 },
      })
      assert.equal(await svc.eligible({ ...job, score: 100 }), false)
    } finally {
      db.close()
    }
  })
})
