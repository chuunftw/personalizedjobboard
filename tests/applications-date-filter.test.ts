import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { filterApplications, localDateKey } from '../components/format'

function runInTz(tz: string, code: string): string {
  return execFileSync(process.execPath, [...process.execArgv, '-e', code], {
    env: { ...process.env, TZ: tz },
    encoding: 'utf8',
    cwd: process.cwd(),
  }).trim()
}

test('localDateKey formats local calendar date with zero padding', () => {
  assert.equal(localDateKey(new Date(2026, 0, 5, 23, 59, 59)), '2026-01-05')
})

test('filterApplications matches local display date across UTC offsets', () => {
  const cases = [
    ['America/New_York', '2026-12-21T02:30:00.000Z', '2026-12-20', '2026-12-21', 'Dec 20, 2026'],
    ['Pacific/Auckland', '2026-12-20T22:30:00.000Z', '2026-12-21', '2026-12-20', 'Dec 21, 2026'],
    ['UTC', '2026-12-20T22:30:00.000Z', '2026-12-20', '2026-12-21', 'Dec 20, 2026'],
  ] as const

  for (const [tz, updated, expectedKey, wrongKey, expectedDisplay] of cases) {
    const out = runInTz(
      tz,
      `const { filterApplications, formatShortDate, localDateKey } = require('./components/format')
const app = { id: 'app-tz', job: { id: 'j', company: 'Synthetic Co', title: 'Test', url: 'https://example.org', source: 'manual', location: 'Remote' }, status: 'applied', updated: ${JSON.stringify(updated)}, events: [] }
console.log(JSON.stringify({
  key: localDateKey(new Date(Date.parse(app.updated))),
  display: formatShortDate(app.updated),
  expected: filterApplications([app], { date: ${JSON.stringify(expectedKey)} }).map((a) => a.id),
  wrong: filterApplications([app], { date: ${JSON.stringify(wrongKey)} }).map((a) => a.id),
}))`,
    )
    assert.deepEqual(
      JSON.parse(out),
      { key: expectedKey, display: expectedDisplay, expected: ['app-tz'], wrong: [] },
      tz,
    )
  }
})

test('filterApplications falls back to prefix slice for unparseable updated strings', () => {
  const badApp = {
    id: 'bad-1',
    job: { id: 'j', company: 'Synthetic Co', title: 'Test', url: 'https://example.org', source: 'manual', location: 'Remote' },
    status: 'applied',
    updated: '2026-12-20-invalid',
    events: [],
  }
  assert.deepEqual(filterApplications([badApp], { date: '2026-12-20' }).map((a) => a.id), ['bad-1'])
  assert.deepEqual(filterApplications([badApp], { date: '2026-12-21' }), [])
})

test('localDateKey switches at local midnight in DST timezone', () => {
  const out = runInTz(
    'America/New_York',
    `const { localDateKey } = require('./components/format'); console.log(localDateKey(new Date('2026-07-01T03:59:59.000Z')) + '|' + localDateKey(new Date('2026-07-01T04:00:00.000Z')))`,
  )
  assert.equal(out, '2026-06-30|2026-07-01')
})
