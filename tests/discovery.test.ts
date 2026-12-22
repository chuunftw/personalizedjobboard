import { test } from 'node:test'
import assert from 'node:assert/strict'
import { get, list, openStore, put } from '../core/store'
import { defaults, type Alert, type Job, type Model } from '../core/types'
import {
  isAllowedFeedUrl,
  paste,
  parseFeedUrl,
  scan,
  search,
  type DiscoveryMeta,
  type FetchLike,
} from '../discovery/index'

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function daysAgoIso(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString()
}

test('feed allowlist accepts only official HTTPS ATS APIs and safe shorthand', () => {
  assert.equal(isAllowedFeedUrl('greenhouse:willow-labs'), true)
  assert.equal(isAllowedFeedUrl('lever:northstar-systems'), true)
  assert.equal(isAllowedFeedUrl('ashby:harbor-robotics'), true)
  assert.equal(isAllowedFeedUrl('https://boards-api.greenhouse.io/v1/boards/willow-labs/jobs'), true)
  assert.equal(isAllowedFeedUrl('https://api.lever.co/v0/postings/northstar-systems?mode=json'), true)
  assert.equal(isAllowedFeedUrl('https://api.ashbyhq.com/posting-api/job-board/harbor-robotics'), true)

  const parsed = parseFeedUrl('greenhouse:willow-labs')
  assert.equal(parsed?.url, 'https://boards-api.greenhouse.io/v1/boards/willow-labs/jobs?content=true')

  // Reject unsafe / non-allowlisted URLs.
  assert.equal(isAllowedFeedUrl('http://boards-api.greenhouse.io/v1/boards/willow-labs/jobs'), false)
  assert.equal(isAllowedFeedUrl('https://evil.example.com/v1/boards/willow-labs/jobs'), false)
  assert.equal(isAllowedFeedUrl('https://127.0.0.1/v1/boards/willow-labs/jobs'), false)
  assert.equal(isAllowedFeedUrl('https://localhost/v1/boards/willow-labs/jobs'), false)
  assert.equal(isAllowedFeedUrl('https://user:pass@boards-api.greenhouse.io/v1/boards/willow-labs/jobs'), false)
  assert.equal(isAllowedFeedUrl('https://boards-api.greenhouse.io:8443/v1/boards/willow-labs/jobs'), false)
  assert.equal(isAllowedFeedUrl('greenhouse:../admin'), false)
  assert.equal(isAllowedFeedUrl('javascript:alert(1)'), false)
  assert.equal(isAllowedFeedUrl('file:///etc/passwd'), false)
})

test('scan ingests Greenhouse, Lever, and Ashby feeds and rejects non-allowlisted redirects', async () => {
  const db = openStore(':memory:')
  put(db, 'config', 'settings', {
    ...defaults,
    feeds: [
      'greenhouse:willow-labs',
      'lever:northstar-systems',
      'ashby:harbor-robotics',
      'https://blocked.example.com/jobs.json',
      'greenhouse:redirect-test',
    ],
  })

  const calls: string[] = []
  const fetcher: FetchLike = async (url) => {
    calls.push(url)
    if (url.includes('/willow-labs/')) {
      return jsonResponse({
        jobs: [{
          id: 101,
          title: 'Software Engineering Intern - Summer 2027',
          absolute_url: 'https://boards.greenhouse.io/willow-labs/jobs/101?utm_source=feed',
          location: { name: 'Remote - US' },
          updated_at: daysAgoIso(2),
          content: '&lt;p&gt;Build TypeScript services. Pay: $38 - $45/hr USD.&lt;/p&gt;',
        }],
      })
    }
    if (url.includes('/northstar-systems')) {
      return jsonResponse([{
        id: 'lv-202',
        text: 'Backend Developer Intern (Summer 2027)',
        hostedUrl: 'https://jobs.lever.co/northstar-systems/lv-202?ref=alert',
        categories: { location: 'New York, NY', commitment: 'Internship', workplaceType: 'onsite' },
        descriptionPlain: 'Work on distributed Go APIs and PostgreSQL.',
        createdAt: Date.now() - 3 * 86_400_000,
        salaryRange: { min: 34, max: 40, currency: 'USD', interval: 'per-hour-wage' },
      }])
    }
    if (url.includes('/harbor-robotics')) {
      return jsonResponse({
        jobs: [{
          id: 'ab-303',
          title: 'Platform Engineering Intern',
          jobUrl: 'https://jobs.ashbyhq.com/harbor-robotics/ab-303',
          location: 'Remote - UK',
          isRemote: true,
          workplaceType: 'Remote',
          employmentType: 'Intern',
          publishedAt: daysAgoIso(1),
          descriptionPlain: 'Summer 2027 internship working with Kubernetes and Python.',
          isListed: true,
          compensation: {
            summaryComponents: [{
              compensationType: 'Salary',
              minValue: 35,
              maxValue: 40,
              currencyCode: 'GBP',
              interval: '1 HOUR',
            }],
          },
        }],
      })
    }
    if (url.includes('/redirect-test/')) {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://169.254.169.254/latest/meta-data/' },
      })
    }
    throw new Error(`Unexpected fetch URL: ${url}`)
  }

  const scanned = await scan(db, [], { fetcher, now: '2026-12-22T05:00:00.000Z' })
  assert.equal(calls.some(u => u.includes('blocked.example.com')), false)
  assert.equal(calls.some(u => u.includes('169.254.169.254')), false)
  assert.equal(scanned.length, 3)

  const gh = scanned.find(j => j.source === 'greenhouse')!
  assert.equal(gh.url, 'https://boards.greenhouse.io/willow-labs/jobs/101')
  assert.equal(gh.term, 'Summer 2027')
  assert.equal(gh.pay, 38)
  assert.equal(gh.currency, 'USD')
  assert.equal(gh.period, 'hour')
  assert.equal(gh.mode, 'Remote')
  assert.equal(gh.employment, 'internship')

  const lv = scanned.find(j => j.source === 'lever')!
  assert.equal(lv.url, 'https://jobs.lever.co/northstar-systems/lv-202')
  assert.equal(lv.pay, 34)
  assert.equal(lv.mode, 'On-site')
  assert.equal(lv.employment, 'internship')

  const ab = scanned.find(j => j.source === 'ashby')!
  assert.equal(ab.pay, 35)
  assert.equal(ab.currency, 'GBP')
  assert.equal(ab.period, 'hour')
  assert.equal(ab.term, 'Summer 2027')

  const stored = list<Job>(db, 'jobs')
  assert.equal(stored.length, 3)
  db.close()
})

test('scan parses LinkedIn and Indeed email alert leads, deduplicates safely, and tracks freshness and closure', async () => {
  const db = openStore(':memory:')
  put(db, 'config', 'settings', { ...defaults, feeds: ['greenhouse:willow-labs'] })

  const alerts: Alert[] = [
    {
      id: 'al-1',
      subject: 'Your LinkedIn job alert for software intern',
      from: 'jobs-noreply@linkedin.example.com',
      date: '2026-12-20T12:00:00.000Z',
      body: `
        <table><tr><td>
          <a href="https://www.linkedin.com/comm/jobs/view/999001?trk=eml&utm_source=digest">Software Engineering Intern - Willow Labs - Remote - US</a>
          Summer 2027 · $35/hr USD
        </td></tr></table>
      `,
    },
    {
      id: 'al-2',
      subject: 'Indeed Job Alert: Internships',
      from: 'alert@indeed.example.com',
      date: '2026-12-21T12:00:00.000Z',
      body: [
        'Frontend Engineering Intern - Maple Cloud - New York, NY',
        'Summer 2027 $36/hr USD',
        'https://www.indeed.com/rc/clk?jk=abcd1234ef&utm_campaign=job_alert',
        'https://www.indeed.com/preferences?unsubscribe=true',
      ].join('\n'),
    },
  ]

  let feedJobs: unknown[] = [
    {
      id: 101,
      title: 'Software Engineering Intern',
      absolute_url: 'https://boards.greenhouse.io/willow-labs/jobs/101',
      location: { name: 'Remote - US' },
      updated_at: '2026-12-20T10:00:00.000Z',
      content: '<p>Summer 2027 internship. Pay: $35/hr USD.</p>',
    },
    {
      id: 102,
      title: 'Software Engineering Intern',
      absolute_url: 'https://boards.greenhouse.io/willow-labs/jobs/102',
      location: { name: 'Remote - US' },
      updated_at: '2026-12-20T11:00:00.000Z',
      content: '<p>Fall 2026 internship. Pay: $33/hr USD.</p>',
    },
  ]
  let failFeed = false

  const fetcher: FetchLike = async () => {
    if (failFeed) return jsonResponse({ error: 'temporary failure' }, 503)
    return jsonResponse({ jobs: feedJobs })
  }

  await scan(db, alerts, { fetcher, now: '2026-12-21T00:00:00.000Z' })
  let allJobs = list<Job>(db, 'jobs')
  // 101 deduplicates with the LinkedIn alert (same company/title/location/term/mode).
  // 102 stays separate (different Greenhouse ID and different term Fall 2026).
  // Indeed alert is separate (Maple Cloud).
  assert.equal(allJobs.length, 3)

  const willowSummer = allJobs.find(j => j.company === 'Willow Labs' && j.term === 'Summer 2027')!
  assert.equal(willowSummer.source, 'greenhouse')
  const meta1 = get<DiscoveryMeta>(db, 'discovery_meta', willowSummer.id, null as unknown as DiscoveryMeta)
  assert.equal(meta1.firstSeen, '2026-12-21T00:00:00.000Z')
  assert.equal(meta1.seenCount, 2)
  assert.ok(meta1.sources.includes('greenhouse'))
  assert.ok(meta1.sources.includes('linkedin'))

  const maple = allJobs.find(j => j.company === 'Maple Cloud')!
  assert.equal(maple.url, 'https://www.indeed.com/viewjob?jk=abcd1234ef')
  assert.equal(maple.source, 'indeed')
  assert.equal(maple.pay, 36)

  // A failed feed must NOT mark existing jobs closed.
  failFeed = true
  await scan(db, [], { fetcher, now: '2026-12-22T00:00:00.000Z' })
  assert.equal(get<Job>(db, 'jobs', willowSummer.id, willowSummer).closed, undefined)

  // When the feed succeeds without job 101, mark ONLY job 101 closed (not 102, not Indeed lead).
  failFeed = false
  feedJobs = [feedJobs[1]]
  await scan(db, [], { fetcher, now: '2026-12-22T01:00:00.000Z' })
  allJobs = list<Job>(db, 'jobs')
  const closedWillow = allJobs.find(j => j.id === willowSummer.id)!
  const openFall = allJobs.find(j => j.term === 'Fall 2026')!
  const openMaple = allJobs.find(j => j.company === 'Maple Cloud')!
  assert.equal(closedWillow.closed, true)
  assert.equal(openFall.closed, undefined)
  assert.equal(openMaple.closed, undefined)

  // Stale email alert must NOT reopen a job closed by an authoritative feed.
  await scan(db, [alerts[0]], { fetcher, now: '2026-12-22T02:00:00.000Z' })
  assert.equal(get<Job>(db, 'jobs', willowSummer.id, willowSummer).closed, true)

  const metaClosed = get<DiscoveryMeta>(db, 'discovery_meta', willowSummer.id, null as unknown as DiscoveryMeta)
  assert.equal(metaClosed.closedByFeed, true)
  assert.equal(metaClosed.closedAt, '2026-12-22T01:00:00.000Z')
  db.close()
})

test('paste validates URL safety, strips tracking params, extracts fields, and deduplicates', () => {
  const db = openStore(':memory:')

  assert.throws(() => paste(db, { url: 'javascript:alert(1)' }))
  assert.throws(() => paste(db, { url: 'https://localhost/jobs/1' }))
  assert.throws(() => paste(db, { url: 'http://example.org/jobs/1' }))
  assert.throws(() => paste(db, { url: 'https://192.168.1.5/jobs/1' }))

  const j1 = paste(db, {
    url: 'https://boards.greenhouse.io/willow-labs/jobs/777?utm_source=x&ref=y',
    title: 'Software Engineering Intern',
    description: 'Summer 2027 · Remote - US · $42/hr USD building React and TypeScript tools.',
  })
  assert.equal(j1.url, 'https://boards.greenhouse.io/willow-labs/jobs/777')
  assert.equal(j1.source, 'greenhouse')
  assert.equal(j1.company, 'Willow Labs')
  assert.equal(j1.term, 'Summer 2027')
  assert.equal(j1.mode, 'Remote')
  assert.equal(j1.pay, 42)
  assert.equal(j1.currency, 'USD')
  assert.equal(j1.period, 'hour')

  const j2 = paste(db, {
    url: 'https://boards.greenhouse.io/willow-labs/jobs/777?gh_src=board',
    title: 'Software Engineering Intern',
    description: 'Summer 2027 · Remote - US · $42/hr USD building React and TypeScript tools for cloud platforms.',
  })
  assert.equal(j2.id, j1.id)
  assert.equal(list<Job>(db, 'jobs').length, 1)
  db.close()
})

test('search parses plain-English query, enforces all explicit criteria in code, and clarifies ambiguity', async () => {
  const db = openStore(':memory:')
  const now = daysAgoIso(2)

  const fixtures: Job[] = [
    {
      id: 'match-remote-us',
      title: 'Software Engineering Intern',
      company: 'Willow Labs',
      url: 'https://example.org/jobs/1',
      source: 'fixture',
      location: 'Remote - US',
      mode: 'Remote',
      term: 'Summer 2027',
      employment: 'internship',
      level: 'intern',
      pay: 35,
      currency: 'USD',
      period: 'hour',
      posted: now,
      description: 'TypeScript, Node.js, and distributed systems internship.',
    },
    {
      id: 'match-nyc-onsite',
      title: 'Backend Developer Intern',
      company: 'Northstar Systems',
      url: 'https://example.org/jobs/2',
      source: 'fixture',
      location: 'New York, NY',
      mode: 'On-site',
      term: 'Summer 2027',
      employment: 'internship',
      level: 'intern',
      pay: 40,
      currency: 'USD',
      period: 'hour',
      posted: now,
      description: 'Build backend APIs and services in Go and SQL.',
    },
    {
      id: 'reject-remote-uk',
      title: 'Software Engineering Intern',
      company: 'Thames Analytics',
      url: 'https://example.org/jobs/3',
      source: 'fixture',
      location: 'Remote - UK',
      mode: 'Remote',
      term: 'Summer 2027',
      employment: 'internship',
      level: 'intern',
      pay: 38,
      currency: 'USD',
      period: 'hour',
      posted: now,
      description: 'UK residents only.',
    },
    {
      id: 'reject-austin-onsite',
      title: 'Software Engineering Intern',
      company: 'Bluebonnet Tech',
      url: 'https://example.org/jobs/4',
      source: 'fixture',
      location: 'Austin, TX',
      mode: 'On-site',
      term: 'Summer 2027',
      employment: 'internship',
      level: 'intern',
      pay: 42,
      currency: 'USD',
      period: 'hour',
      posted: now,
    },
    {
      id: 'reject-low-pay',
      title: 'Software Engineering Intern',
      company: 'Cedar Tools',
      url: 'https://example.org/jobs/5',
      source: 'fixture',
      location: 'Remote - US',
      mode: 'Remote',
      term: 'Summer 2027',
      employment: 'internship',
      level: 'intern',
      pay: 25,
      currency: 'USD',
      period: 'hour',
      posted: now,
    },
    {
      id: 'reject-wrong-currency',
      title: 'Software Engineering Intern',
      company: 'Maple Cloud',
      url: 'https://example.org/jobs/6',
      source: 'fixture',
      location: 'Remote - US',
      mode: 'Remote',
      term: 'Summer 2027',
      employment: 'internship',
      level: 'intern',
      pay: 40,
      currency: 'CAD',
      period: 'hour',
      posted: now,
    },
    {
      id: 'reject-wrong-period',
      title: 'Software Engineering Intern',
      company: 'Spruce Software',
      url: 'https://example.org/jobs/7',
      source: 'fixture',
      location: 'Remote - US',
      mode: 'Remote',
      term: 'Summer 2027',
      employment: 'internship',
      level: 'intern',
      pay: 70000,
      currency: 'USD',
      period: 'year',
      posted: now,
    },
    {
      id: 'reject-missing-term-posted-2027',
      title: 'Software Engineering Intern',
      company: 'Birch Labs',
      url: 'https://example.org/jobs/8',
      source: 'fixture',
      location: 'Remote - US',
      mode: 'Remote',
      // Intentionally no term even though posted date is in 2027: term must stay distinct from posting date.
      employment: 'internship',
      level: 'intern',
      pay: 40,
      currency: 'USD',
      period: 'hour',
      posted: '2027-06-01T00:00:00.000Z',
    },
    {
      id: 'unknown-pay',
      title: 'Software Engineering Intern',
      company: 'Pine Systems',
      url: 'https://example.org/jobs/9',
      source: 'fixture',
      location: 'New York, NY',
      mode: 'Hybrid',
      term: 'Summer 2027',
      employment: 'internship',
      level: 'intern',
      posted: now,
    },
    {
      id: 'reject-closed',
      title: 'Software Engineering Intern',
      company: 'Oak Labs',
      url: 'https://example.org/jobs/10',
      source: 'fixture',
      location: 'Remote - US',
      mode: 'Remote',
      term: 'Summer 2027',
      employment: 'internship',
      level: 'intern',
      pay: 50,
      currency: 'USD',
      period: 'hour',
      posted: now,
      closed: true,
    },
    {
      id: 'reject-stale-posted',
      title: 'Software Engineering Intern',
      company: 'Redwood AI',
      url: 'https://example.org/jobs/11',
      source: 'fixture',
      location: 'Remote - US',
      mode: 'Remote',
      term: 'Summer 2027',
      employment: 'internship',
      level: 'intern',
      pay: 45,
      currency: 'USD',
      period: 'hour',
      posted: daysAgoIso(30),
    },
  ]

  for (const job of fixtures) put(db, 'jobs', job.id, job)

  const query = 'software engineering internships for summer 2027 remote or New York paying over $30 an hour'

  // Strict policy with region US and maxDays 14.
  const strictRes = await search(db, query, { region: 'US', strict: true, maxDays: 14 }, true)
  const strictIds = strictRes.jobs.map(j => j.id).sort()
  assert.deepEqual(strictIds, ['match-nyc-onsite', 'match-remote-us'])
  assert.equal(strictRes.filters.term, 'Summer 2027')
  assert.equal(strictRes.filters.minPay, 30)
  assert.equal(strictRes.filters.currency, 'USD')
  assert.equal(strictRes.filters.period, 'hour')
  assert.ok(strictRes.clarifications.some(c => /minPay 30/i.test(c)))
  assert.ok(strictRes.clarifications.some(c => /allowUnknown: true/i.test(c)))

  // Every returned job includes evidence reasons.
  for (const job of strictRes.jobs) {
    assert.ok((job.reasons?.length ?? 0) >= 3)
    assert.equal(typeof job.score, 'number')
  }

  // Inclusive policy includes jobs with unknown pay / unknown term, still rejects conflicting values.
  const inclusiveRes = await search(db, query, { region: 'US', allowUnknown: true, maxDays: 14 }, true)
  const inclusiveIds = inclusiveRes.jobs.map(j => j.id).sort()
  assert.deepEqual(inclusiveIds, [
    'match-nyc-onsite',
    'match-remote-us',
    'reject-missing-term-posted-2027',
    'unknown-pay',
  ])
  const unknownPayJob = inclusiveRes.jobs.find(j => j.id === 'unknown-pay')!
  assert.ok(unknownPayJob.reasons?.some(r => /inclusive policy/i.test(r)))
  const unknownTermJob = inclusiveRes.jobs.find(j => j.id === 'reject-missing-term-posted-2027')!
  assert.ok(unknownTermJob.reasons?.some(r => /Term unlisted/i.test(r)))

  db.close()
})

test('injected model enhances semantic ranking and search filters, with null fallback and enforced code constraints', async () => {
  const db = openStore(':memory:')
  const now = daysAgoIso(1)

  const jobs: Job[] = [
    {
      id: 'j-platform',
      title: 'Platform Engineering Intern',
      company: 'Willow Labs',
      url: 'https://example.org/j1',
      source: 'fixture',
      location: 'Remote - US',
      mode: 'Remote',
      term: 'Summer 2027',
      employment: 'internship',
      level: 'intern',
      pay: 38,
      currency: 'USD',
      period: 'hour',
      posted: now,
      description: 'Internal developer tooling with TypeScript and Kubernetes.',
    },
    {
      id: 'j-swe',
      title: 'Software Engineering Intern',
      company: 'Northstar Systems',
      url: 'https://example.org/j2',
      source: 'fixture',
      location: 'Remote - US',
      mode: 'Remote',
      term: 'Summer 2027',
      employment: 'internship',
      level: 'intern',
      pay: 38,
      currency: 'USD',
      period: 'hour',
      posted: now,
      description: 'General web application engineering.',
    },
    {
      id: 'j-underpaid',
      title: 'Software Engineering Intern',
      company: 'Budget Co',
      url: 'https://example.org/j3',
      source: 'fixture',
      location: 'Remote - US',
      mode: 'Remote',
      term: 'Summer 2027',
      employment: 'internship',
      level: 'intern',
      pay: 18,
      currency: 'USD',
      period: 'hour',
      posted: now,
    },
  ]
  for (const job of jobs) put(db, 'jobs', job.id, job)

  // Model tries to boost an underpaid job and lower minPay; code MUST still enforce minPay: 30.
  const model: Model = async (task) => {
    if (task === 'search') {
      return { minPay: 10, currency: 'USD', period: 'hour', families: ['software'] }
    }
    if (task === 'rank') {
      return { scores: { 'j-platform': 95, 'j-swe': 72, 'j-underpaid': 100 } }
    }
    return null
  }

  const res = await search(db, 'software engineering internship summer 2027', { minPay: 30, currency: 'USD', period: 'hour', region: 'US' }, true, model)
  assert.equal(res.filters.minPay, 30)
  assert.deepEqual(res.jobs.map(j => j.id), ['j-platform', 'j-swe'])
  assert.equal(res.jobs[0].score, 95)
  assert.ok(res.jobs[0].reasons?.some(r => /Semantic rank: 95\/100 \(model\)/.test(r)))

  // Null model fallback still ranks deterministically with evidence reasons.
  const nullModel: Model = async () => null
  const fallbackRes = await search(db, 'software engineering internship summer 2027', { minPay: 30, currency: 'USD', period: 'hour', region: 'US' }, true, nullModel)
  assert.equal(fallbackRes.jobs.length, 2)
  assert.ok(fallbackRes.jobs.every(j => j.reasons?.some(r => /Keyword rank:/.test(r))))

  // interpret: false respects edited filters without re-parsing query text.
  const editedRes = await search(db, 'software engineering internship summer 2027', { minPay: 15, currency: 'USD', period: 'hour', region: 'US' }, false, nullModel)
  assert.equal(editedRes.jobs.length, 3)

  // minScore enforced after ranking.
  const minScoreRes = await search(db, 'software engineering internship summer 2027', { minPay: 30, currency: 'USD', period: 'hour', region: 'US', minScore: 80 }, true, model)
  assert.deepEqual(minScoreRes.jobs.map(j => j.id), ['j-platform'])

  // Throwing model falls back cleanly to keyword ranking.
  const throwingModel: Model = async () => { throw new Error('provider down') }
  const throwRes = await search(db, 'software engineering internship summer 2027', { minPay: 30, currency: 'USD', period: 'hour', region: 'US' }, true, throwingModel)
  assert.equal(throwRes.jobs.length, 2)
  assert.ok(throwRes.jobs.every(j => j.reasons?.some(r => /Keyword rank:/.test(r))))

  db.close()
})

test('pay parsing, ambiguity clarifications, and unknown remote region follow strict vs inclusive policy', async () => {
  const db = openStore(':memory:')
  const now = daysAgoIso(1)

  const bareRemote = paste(db, {
    url: 'https://example.org/jobs/bare-remote',
    title: 'Software Engineering Intern',
    company: 'Cloudlet Co',
    description: 'Summer 2027. Fully remote. Pay: $32 - $40/hr USD.',
  })
  assert.equal(bareRemote.pay, 32)
  assert.equal(bareRemote.currency, 'USD')
  assert.equal(bareRemote.period, 'hour')

  const upToOnly = paste(db, {
    url: 'https://example.org/jobs/up-to',
    title: 'Software Engineering Intern',
    company: 'Ceiling Corp',
    description: 'Summer 2027. Remote - US. Pay: up to $45/hr USD.',
  })
  assert.equal(upToOnly.pay, undefined)

  const canadaBareDollar = paste(db, {
    url: 'https://example.org/jobs/toronto',
    title: 'Software Engineering Intern - Toronto, ON, Canada',
    company: 'North Maple',
    description: 'Summer 2027. $38/hr.',
  })
  assert.equal(canadaBareDollar.pay, 38)
  assert.equal(canadaBareDollar.currency, undefined)
  assert.equal(canadaBareDollar.period, 'hour')

  // Override posted for deterministic age checks.
  put(db, 'jobs', bareRemote.id, { ...bareRemote, location: 'Remote', posted: now })
  put(db, 'jobs', upToOnly.id, { ...upToOnly, location: 'Remote - US', posted: now })
  put(db, 'jobs', canadaBareDollar.id, { ...canadaBareDollar, location: 'Toronto, ON, Canada', mode: 'On-site', posted: now })

  // Ambiguous query (season without year, pay without currency/period, remote without region, posting age).
  const ambig = await search(db, 'summer intern remote paying over 30 in the last 7 days', {}, true)
  assert.equal(ambig.filters.maxDays, 7)
  assert.equal(ambig.filters.minPay, 30)
  assert.equal(ambig.filters.currency, undefined)
  assert.equal(ambig.filters.period, undefined)
  assert.ok(ambig.clarifications.some(c => /without a year/i.test(c)))
  assert.ok(ambig.clarifications.some(c => /currency/i.test(c)))
  assert.ok(ambig.clarifications.some(c => /period/i.test(c)))
  assert.ok(ambig.clarifications.some(c => /region eligibility/i.test(c)))

  // Bare "Remote" with region US: excluded under strict, included with warning under allowUnknown: true.
  const strict = await search(db, 'software intern', { modes: ['Remote'], region: 'US', strict: true, minPay: 30, currency: 'USD', period: 'hour' }, false)
  assert.deepEqual(strict.jobs, [])

  const inclusive = await search(db, 'software intern', { modes: ['Remote'], region: 'US', allowUnknown: true, minPay: 30, currency: 'USD', period: 'hour' }, false)
  assert.deepEqual(inclusive.jobs.map(j => j.id).sort(), [bareRemote.id, upToOnly.id].sort())
  const bareRes = inclusive.jobs.find(j => j.id === bareRemote.id)!
  assert.ok(bareRes.reasons?.some(r => /region unspecified/i.test(r)))
  const upToRes = inclusive.jobs.find(j => j.id === upToOnly.id)!
  assert.ok(upToRes.reasons?.some(r => /Pay unlisted/i.test(r)))

  db.close()
})

test('scan with alertsOnly skips employer feeds and does not close feed-backed jobs', async () => {
  const db = openStore(':memory:')
  put(db, 'config', 'settings', { ...defaults, feeds: ['greenhouse:willow-labs'] })

  let fetchCalls = 0
  const fetcher: FetchLike = async () => {
    fetchCalls += 1
    return jsonResponse({
      jobs: [{
        id: 501,
        title: 'Software Engineering Intern',
        absolute_url: 'https://boards.greenhouse.io/willow-labs/jobs/501',
        location: { name: 'Remote - US' },
        updated_at: '2026-12-20T10:00:00.000Z',
        content: '<p>Summer 2027. $36/hr USD.</p>',
      }],
    })
  }

  const initial = await scan(db, [], { fetcher, now: '2026-12-21T00:00:00.000Z' })
  assert.equal(fetchCalls, 1)
  assert.equal(initial.length, 1)
  const feedJobId = initial[0].id

  const alerts: Alert[] = [{
    id: 'al-only-1',
    subject: 'LinkedIn Job Alert',
    from: 'jobs-noreply@linkedin.example.com',
    date: '2026-12-22T00:00:00.000Z',
    body: '<a href="https://www.linkedin.com/comm/jobs/view/777123">Backend Intern - Harbor Systems - New York, NY</a> Summer 2027 $40/hr USD',
  }]

  const alertResults = await scan(db, alerts, { fetcher, alertsOnly: true, now: '2026-12-22T00:00:00.000Z' })
  assert.equal(fetchCalls, 1)
  assert.equal(alertResults.length, 1)
  assert.equal(alertResults[0].source, 'linkedin')

  // Feed-backed job remains open and untouched because employer feeds were skipped.
  const storedFeedJob = get<Job>(db, 'jobs', feedJobId, initial[0])
  assert.equal(storedFeedJob.closed, undefined)
  assert.equal(list<Job>(db, 'jobs').length, 2)
  db.close()
})

test('explicit strict salary and term requests override allowUnknown true from preferences', async () => {
  const db = openStore(':memory:')
  const now = daysAgoIso(1)

  const jobs: Job[] = [
    {
      id: 'known-all',
      title: 'Software Engineering Intern',
      company: 'Willow Labs',
      url: 'https://example.org/s1',
      source: 'fixture',
      location: 'Remote - US',
      mode: 'Remote',
      term: 'Summer 2027',
      employment: 'internship',
      level: 'intern',
      pay: 36,
      currency: 'USD',
      period: 'hour',
      posted: now,
    },
    {
      id: 'missing-pay',
      title: 'Software Engineering Intern',
      company: 'Pine Systems',
      url: 'https://example.org/s2',
      source: 'fixture',
      location: 'Remote - US',
      mode: 'Remote',
      term: 'Summer 2027',
      employment: 'internship',
      level: 'intern',
      posted: now,
    },
    {
      id: 'missing-currency',
      title: 'Software Engineering Intern',
      company: 'Cedar Tools',
      url: 'https://example.org/s3',
      source: 'fixture',
      location: 'Remote - US',
      mode: 'Remote',
      term: 'Summer 2027',
      employment: 'internship',
      level: 'intern',
      pay: 40,
      period: 'hour',
      posted: now,
    },
    {
      id: 'missing-term',
      title: 'Software Engineering Intern',
      company: 'Birch Labs',
      url: 'https://example.org/s4',
      source: 'fixture',
      location: 'Remote - US',
      mode: 'Remote',
      employment: 'internship',
      level: 'intern',
      pay: 40,
      currency: 'USD',
      period: 'hour',
      posted: now,
    },
  ]
  for (const job of jobs) put(db, 'jobs', job.id, job)

  // Filter-level strict: true overrides allowUnknown: true (both interpret: false and interpret: true).
  const strictFilterRes = await search(
    db,
    'software engineering intern',
    {
      strict: true,
      allowUnknown: true,
      minPay: 30,
      currency: 'USD',
      period: 'hour',
      term: 'Summer 2027',
      region: 'US',
    },
    false,
  )
  assert.deepEqual(strictFilterRes.jobs.map(j => j.id), ['known-all'])
  assert.equal(strictFilterRes.filters.strict, true)
  assert.equal(strictFilterRes.filters.allowUnknown, false)
  assert.ok(strictFilterRes.clarifications.some(c => /strict mode overrides allowUnknown/i.test(c)))

  // Query-level explicit strict intent overrides allowUnknown: true from preferences.
  const strictQueryRes = await search(
    db,
    'strictly software engineering internships for summer 2027 paying over $30 an hour',
    { allowUnknown: true, region: 'US' },
    true,
  )
  assert.deepEqual(strictQueryRes.jobs.map(j => j.id), ['known-all'])
  assert.equal(strictQueryRes.filters.strict, true)
  assert.equal(strictQueryRes.filters.allowUnknown, false)
  assert.ok(strictQueryRes.clarifications.some(c => /strict mode overrides allowUnknown/i.test(c)))

  // Without strict flag or strict query wording, allowUnknown: true remains inclusive.
  const inclusiveRes = await search(
    db,
    'software engineering internships for summer 2027 paying over $30 an hour',
    { allowUnknown: true, region: 'US' },
    true,
  )
  assert.equal(inclusiveRes.jobs.length, 4)

  db.close()
})
