import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createBoardClient, BoardApiError } from '../components/board-api'
import {
  applicationStatusTone,
  attentionLinkLabel,
  attentionPlaceholder,
  countActiveFilters,
  dedupeStatusOptions,
  descriptionExcerpt,
  filterApplications,
  filterDisplayReasons,
  formatAge,
  formatCountdown,
  formatFamilyLabel,
  formatLevelLabel,
  formatMinPayChip,
  formatPay,
  getGmailLink,
  groupAttention,
  humanizeApplicationStatus,
  humanizeAttentionAction,
  humanizeAttentionOption,
  humanizeSource,
  isMultiOptionAction,
  isSingleOptionAction,
  jobsSignature,
  safeHref,
  splitCommaList,
  splitLines,
  toggleListValue,
} from '../components/format'
import { APPLICATION_STATUSES, EMPLOYMENT_TYPES, EXPERIENCE_LEVELS, ROLE_FAMILIES } from '../components/types'
import { createMockBoardHandler, createSyntheticBoardState } from './ui-mock'

test('safeHref permits http, https, and single-slash relative paths only', () => {
  assert.equal(safeHref('https://example.org/job/1'), 'https://example.org/job/1')
  assert.equal(safeHref('http://localhost:3000/test'), 'http://localhost:3000/test')
  assert.equal(safeHref('/api/files/p1/resume.pdf'), '/api/files/p1/resume.pdf')
  assert.equal(safeHref('//evil.example/x'), undefined)
  assert.equal(safeHref('javascript:alert(1)'), undefined)
  assert.equal(safeHref('data:text/html,hi'), undefined)
  assert.equal(safeHref(''), undefined)
})

test('formatPay displays currency, period, and honest missing value', () => {
  assert.equal(formatPay({ pay: 35, currency: 'USD', period: 'hour' }), '$35/hr')
  assert.equal(formatPay({ pay: 120000, currency: 'USD', period: 'year' }), '$120,000/yr')
  assert.equal(formatPay({ pay: 42, currency: 'CAD', period: 'month' }), 'CA$42/mo')
  assert.equal(formatPay({}), 'Not listed')
  assert.equal(formatPay({ pay: 0 }), 'Not listed')
})

test('formatCountdown and formatAge compute deterministic tabular strings', () => {
  const base = Date.parse('2026-12-22T12:00:00.000Z')
  assert.equal(formatCountdown('2026-12-22T12:05:09.000Z', base), '5:09')
  assert.equal(formatCountdown('2026-12-22T13:02:04.000Z', base), '1:02:04')
  assert.equal(formatCountdown('2026-12-22T11:59:00.000Z', base), 'Due now')
  assert.equal(formatAge('2026-12-22T09:00:00.000Z', base), '3h')
  assert.equal(formatAge('2026-12-20T12:00:00.000Z', base), '2d')
  assert.equal(formatAge(undefined, base), 'Unknown')
})

test('descriptionExcerpt returns null when missing and truncates cleanly on word boundary', () => {
  assert.equal(descriptionExcerpt(undefined), null)
  assert.equal(descriptionExcerpt('   \n\t '), null)
  const longText = 'Build reliable TypeScript services for local scheduling pipelines. '.repeat(8)
  const excerpt = descriptionExcerpt(longText, 120)
  assert.ok(excerpt && excerpt.endsWith('...') && excerpt.length <= 124)
})

test('filter helpers toggle values, split lists, and count active fields', () => {
  assert.deepEqual(toggleListValue(['Remote'], 'Hybrid'), ['Remote', 'Hybrid'])
  assert.deepEqual(toggleListValue(['Remote', 'Hybrid'], 'remote'), ['Hybrid'])
  assert.deepEqual(splitCommaList('Toronto, New York, , London'), ['Toronto', 'New York', 'London'])
  assert.deepEqual(splitLines('https://a.example\r\n\nhttps://b.example\n'), ['https://a.example', 'https://b.example'])
  assert.equal(
    countActiveFilters({
      families: ['software'],
      modes: ['Remote'],
      minPay: 30,
      allowUnknown: false,
      strict: true,
    }),
    5,
  )
})

test('filter option values match canonical discovery taxonomy with separate data and ml', () => {
  assert.deepEqual(
    ROLE_FAMILIES.map((opt) => opt.value),
    ['software', 'data', 'ml', 'devops', 'security', 'product', 'design'],
  )
  assert.deepEqual(
    EXPERIENCE_LEVELS.map((opt) => opt.value),
    ['intern', 'entry', 'senior', 'staff', 'lead'],
  )
  assert.deepEqual(
    EMPLOYMENT_TYPES.map((opt) => opt.value),
    ['full-time', 'part-time', 'internship', 'contract', 'co-op'],
  )
  assert.equal(formatFamilyLabel('software'), 'Software engineering')
  assert.equal(formatFamilyLabel('data'), 'Data')
  assert.equal(formatFamilyLabel('ml'), 'ML / AI')
  assert.equal(formatLevelLabel('entry'), 'Entry / New grad')
})

test('filterApplications matches status against both status and outcome and dedupes casing', () => {
  const state = createSyntheticBoardState(Date.parse('2026-12-22T12:00:00.000Z'))
  const apps = [
    ...state.applications,
    {
      id: 'app-offer',
      job: state.jobs[2],
      status: 'applied',
      outcome: 'offer',
      updated: '2026-12-22T10:00:00.000Z',
      events: [],
    },
  ]

  const byOutcome = filterApplications(apps, { status: 'offer' })
  assert.equal(byOutcome.length, 1)
  assert.equal(byOutcome[0].id, 'app-offer')

  const options = dedupeStatusOptions(APPLICATION_STATUSES, [
    ...apps,
    { ...apps[0], id: 'dup', status: 'Interview' },
    { ...apps[0], id: 'dup2', status: 'interview' },
  ])
  assert.equal(options.filter((opt) => opt.value === 'interview').length, 1)
  assert.equal(humanizeApplicationStatus('needs_handoff'), 'Needs handoff')
  assert.equal(applicationStatusTone('needs_handoff'), 'warn')
  assert.equal(applicationStatusTone('uncertain'), 'warn')
  assert.equal(applicationStatusTone('failed'), 'danger')
  assert.equal(applicationStatusTone('assessment'), 'ok')
  assert.equal(applicationStatusTone('received'), '')
  assert.equal(humanizeSource('fixture'), 'Fixture')
  assert.deepEqual(
    filterDisplayReasons(['Keyword rank: 91/100', 'TypeScript match'], 91),
    ['TypeScript match'],
  )
  assert.deepEqual(
    filterDisplayReasons(['Keyword rank: 91/100', 'TypeScript match'], undefined),
    ['Keyword rank: 91/100', 'TypeScript match'],
  )
})

test('filterApplications searches company/role/source/date/status and extracts Gmail link', () => {
  const state = createSyntheticBoardState(new Date(2026, 11, 22, 12, 0, 0).getTime())
  const bySource = filterApplications(state.applications, { source: 'Greenhouse' })
  assert.equal(bySource.length, 1)
  assert.equal(bySource[0].job.company, 'Willow Labs')
  assert.equal(
    getGmailLink(bySource[0]),
    'https://mail.google.com/mail/u/0/#inbox/synthetic-thread-1',
  )

  const byStatus = filterApplications(state.applications, { status: 'Applied' })
  assert.equal(byStatus.length, 1)
  assert.equal(byStatus[0].job.company, 'Cedar Systems')

  const byDate = filterApplications(state.applications, { date: '2026-12-20' })
  assert.equal(byDate.length, 1)
  assert.equal(byDate[0].id, 'app-2')

  const byQuery = filterApplications(state.applications, { search: 'RCPT-48192' })
  assert.equal(byQuery.length, 1)
  assert.equal(byQuery[0].id, 'app-1')
})

test('groupAttention splits items into dueSoon (chronological) and decisions', () => {
  const state = createSyntheticBoardState(Date.parse('2026-12-22T12:00:00.000Z'))
  const grouped = groupAttention(state.attention)
  assert.deepEqual(grouped.dueSoon.map((i) => i.id), ['att-1'])
  assert.deepEqual(grouped.decisions.map((i) => i.id), ['att-2', 'att-3', 'att-4'])
})

test('attention helpers humanize worker machine keys, map review_match IDs, and label links', () => {
  const state = createSyntheticBoardState(Date.parse('2026-12-22T12:00:00.000Z'))
  assert.equal(humanizeAttentionAction('manual_handoff'), 'Manual handoff')
  assert.equal(humanizeAttentionAction('reconcile_submission'), 'Verify submission')
  assert.equal(humanizeAttentionAction('deadline'), 'Mark done')
  assert.equal(humanizeAttentionAction('review_match'), 'Match application')
  assert.equal(humanizeAttentionAction('resolve_conflict'), 'Resolve conflict')

  assert.equal(humanizeAttentionOption('confirm_submitted'), 'Confirm submitted')
  assert.equal(humanizeAttentionOption('retry_safe'), 'Retry submission')
  assert.equal(humanizeAttentionOption('mark_applied'), 'Mark applied')
  assert.equal(humanizeAttentionOption('done'), 'Mark done')
  assert.equal(humanizeAttentionOption('ignore'), 'Ignore alert')
  assert.equal(
    humanizeAttentionOption('app-1', state.applications, 'review_match'),
    'Willow Labs: Software engineering intern',
  )

  const deadline = state.attention.find((i) => i.id === 'att-1')!
  const reconcile = state.attention.find((i) => i.id === 'att-2')!
  const handoff = state.attention.find((i) => i.id === 'att-3')!
  const ambiguous = state.attention.find((i) => i.id === 'att-4')!
  assert.equal(isSingleOptionAction(deadline), true)
  assert.equal(isMultiOptionAction(deadline), false)
  assert.equal(isMultiOptionAction(reconcile), true)
  assert.equal(attentionLinkLabel(handoff), 'Open employer form')
  assert.equal(attentionLinkLabel(reconcile), 'Open posting')
  assert.equal(attentionLinkLabel(ambiguous), 'Open email')
  assert.equal(attentionPlaceholder('review_match'), 'Select application...')
  assert.equal(attentionPlaceholder('reconcile_submission'), 'Select verification result...')
})

test('formatMinPayChip distinguishes exclusive over vs inclusive min', () => {
  assert.equal(formatMinPayChip({}), null)
  assert.equal(formatMinPayChip({ minPay: 0, currency: 'USD', period: 'hour' }), null)
  assert.equal(
    formatMinPayChip({ minPay: 30, currency: 'USD', period: 'hour' }),
    'Min USD 30/hour',
  )
  assert.equal(
    formatMinPayChip({ minPay: 30, currency: 'USD', period: 'hour', exclusivePay: false }),
    'Min USD 30/hour',
  )
  assert.equal(
    formatMinPayChip({ minPay: 30, currency: 'USD', period: 'hour', exclusivePay: true }),
    'Over USD 30/hour',
  )
})

test('jobsSignature detects job additions and field changes', () => {
  const state = createSyntheticBoardState(Date.parse('2026-12-22T12:00:00.000Z'))
  const sig1 = jobsSignature(state.jobs)
  const sig2 = jobsSignature(state.jobs)
  assert.equal(sig1, sig2)

  const changedPay = state.jobs.map((j, idx) => (idx === 0 ? { ...j, pay: 99 } : j))
  assert.notEqual(sig1, jobsSignature(changedPay))
})

test('boardClient search sends background:true and interpret:false when requested', async () => {
  const bodies: Record<string, unknown>[] = []
  const handler = createMockBoardHandler()
  const client = createBoardClient(async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    bodies.push(body)
    const result = handler(body)
    return new Response(JSON.stringify(result.json), { status: result.status })
  })

  await client.search('remote', { modes: ['Remote'], minPay: 35, exclusivePay: true }, false, { background: true })
  assert.deepEqual(bodies[0], {
    action: 'search',
    query: 'remote',
    filters: { modes: ['Remote'], minPay: 35, exclusivePay: true },
    interpret: false,
    background: true,
  })
})

test('boardClient posts JSON actions and multipart upload per CONTRACTS.md', async () => {
  const handler = createMockBoardHandler()
  const calls: { url: string; contentType: string | null; action: string | null }[] = []

  const client = createBoardClient(async (input, init) => {
    const url = String(input)
    if (init?.body instanceof FormData) {
      calls.push({ url, contentType: 'multipart/form-data', action: String(init.body.get('action')) })
      const files = init.body.getAll('files')
      assert.equal(files.length, 2)
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    calls.push({ url, contentType: 'application/json', action: String(body.action) })
    const result = handler(body)
    return new Response(JSON.stringify(result.json), { status: result.status })
  })

  const initial = await client.getState()
  assert.equal(initial.jobs.length, 4)

  const search = await client.search('remote intern', {}, true)
  assert.equal(search.jobs.length, 1)
  assert.deepEqual(search.filters.modes, ['Remote'])

  const packet = await client.previewPacket('job-2')
  assert.equal(packet.jobId, 'job-2')
  assert.equal(packet.warnings.length, 1)

  await client.applyToJob('job-2', packet.id)
  await client.toggleSaveJob('job-3')
  await client.pasteJob({ url: 'https://example.org/jobs/pasted-1', title: 'QA engineer' })
  await client.correctApplication('app-2', 'Interview')
  await client.resolveAttention('att-2', 'confirm_submitted')
  await client.saveSettings({ ...initial.settings, paused: true, dailyCap: 3 })
  await client.uploadFiles([
    new File(['a'], 'resume.txt', { type: 'text/plain' }),
    new File(['b'], 'notes.txt', { type: 'text/plain' }),
  ])

  const updated = await client.getState()
  assert.equal(updated.settings.paused, true)
  assert.equal(updated.settings.dailyCap, 3)
  assert.ok(updated.saved.includes('job-3'))
  assert.equal(updated.jobs[0].source, 'pasted')
  assert.equal(updated.attention.find((a) => a.id === 'att-2'), undefined)

  await assert.rejects(
    () => client.previewPacket('missing-job'),
    (err: unknown) => err instanceof BoardApiError && err.status === 404 && /Job not found/.test(err.message),
  )

  assert.equal(calls.every((c) => c.url === '/api/board'), true)
  assert.ok(calls.some((c) => c.contentType === 'multipart/form-data' && c.action === 'upload'))
})
