import { randomUUID } from 'node:crypto'
import { settings, type DB } from '../core/store'
import { MICROS_PER_USD, usdToLimitMicros } from './pricing'

export type LedgerStatus = 'reserved' | 'settled' | 'uncertain' | 'released'

export type UsageSummary = {
  spent: number
  reserved: number
  limit: number
}

export type RunUsage = {
  runId: string
  calls: number
  settled: number
  uncertain: number
  reserved: number
  released: number
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  spent: number
  reservedCost: number
}

export type Reservation = {
  id: string
  month: string
  runId: string
  reservedMicros: number
}

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS provider_ledger (
  id TEXT PRIMARY KEY,
  month TEXT NOT NULL,
  run_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  task TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('reserved','settled','uncertain','released')),
  reserved_micros INTEGER NOT NULL CHECK(reserved_micros >= 0),
  actual_micros INTEGER NOT NULL CHECK(actual_micros >= 0),
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_provider_ledger_month ON provider_ledger(month, status);
CREATE INDEX IF NOT EXISTS idx_provider_ledger_run ON provider_ledger(run_id);
`

function isBusyError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const msg = err.message.toLowerCase()
  return msg.includes('database is locked') || msg.includes('database is busy') || msg.includes('sqlite_busy')
}

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms)
}

function withBusyRetry<T>(fn: () => T): T {
  const maxAttempts = 25
  for (let attempt = 1; ; attempt++) {
    try {
      return fn()
    } catch (err) {
      if (!isBusyError(err) || attempt >= maxAttempts) throw err
      sleepSync(10 + Math.floor(Math.random() * 40))
    }
  }
}

function withImmediateTx<T>(db: DB, fn: () => T): T {
  return withBusyRetry(() => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // Transaction may already be closed/rolled back by SQLite.
      }
      throw err
    }
  })
}

export function monthKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 7)
}

export function ensureSchema(db: DB): void {
  withBusyRetry(() => {
    db.exec(SCHEMA_SQL)
  })
}

function readMonthTotals(db: DB, month: string): { spentMicros: number; reservedMicros: number } {
  const row = db.prepare(`
    SELECT
      COALESCE(SUM(CASE
        WHEN status = 'settled' THEN actual_micros
        WHEN status = 'uncertain' THEN MAX(reserved_micros, actual_micros)
        ELSE 0
      END), 0) AS spent_micros,
      COALESCE(SUM(CASE
        WHEN status = 'reserved' THEN reserved_micros
        ELSE 0
      END), 0) AS reserved_micros
    FROM provider_ledger
    WHERE month = ?
  `).get(month) as { spent_micros: number; reserved_micros: number } | undefined

  return {
    spentMicros: Number(row?.spent_micros ?? 0),
    reservedMicros: Number(row?.reserved_micros ?? 0),
  }
}

export function reserveBudget(
  db: DB,
  params: {
    month: string
    runId: string
    provider: string
    model: string
    task: string
    reservedMicros: number
    limitMicros: number
    nowIso: string
  },
): Reservation | null {
  if (params.limitMicros <= 0) return null
  const amount = Math.max(0, Math.ceil(params.reservedMicros))
  ensureSchema(db)

  return withImmediateTx(db, () => {
    const { spentMicros, reservedMicros } = readMonthTotals(db, params.month)
    if (spentMicros + reservedMicros + amount > params.limitMicros) {
      return null
    }
    const id = randomUUID()
    db.prepare(`
      INSERT INTO provider_ledger (
        id, month, run_id, provider, model, task, status,
        reserved_micros, actual_micros, input_tokens, output_tokens, cached_tokens,
        error_code, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?, 0, 0, 0, 0, NULL, ?, ?)
    `).run(id, params.month, params.runId, params.provider, params.model, params.task, amount, params.nowIso, params.nowIso)

    return { id, month: params.month, runId: params.runId, reservedMicros: amount }
  })
}

export function settleReservation(
  db: DB,
  id: string,
  actualMicros: number,
  tokens: { inputTokens: number; outputTokens: number; cachedTokens: number },
  errorCode: string | null,
  nowIso: string,
): void {
  const safeActual = Math.max(0, Math.ceil(actualMicros))
  const safeIn = Math.max(0, Math.trunc(tokens.inputTokens))
  const safeOut = Math.max(0, Math.trunc(tokens.outputTokens))
  const safeCached = Math.max(0, Math.trunc(tokens.cachedTokens))
  withImmediateTx(db, () => {
    db.prepare(`
      UPDATE provider_ledger
      SET status = 'settled',
          actual_micros = ?,
          input_tokens = ?,
          output_tokens = ?,
          cached_tokens = ?,
          error_code = ?,
          updated_at = ?
      WHERE id = ? AND status = 'reserved'
    `).run(safeActual, safeIn, safeOut, safeCached, errorCode, nowIso, id)
  })
}

export function markUncertain(db: DB, id: string, errorCode: string, nowIso: string): void {
  withImmediateTx(db, () => {
    db.prepare(`
      UPDATE provider_ledger
      SET status = 'uncertain',
          error_code = ?,
          updated_at = ?
      WHERE id = ? AND status = 'reserved'
    `).run(errorCode, nowIso, id)
  })
}

export function releaseReservation(db: DB, id: string, errorCode: string, nowIso: string): void {
  withImmediateTx(db, () => {
    db.prepare(`
      UPDATE provider_ledger
      SET status = 'released',
          actual_micros = 0,
          error_code = ?,
          updated_at = ?
      WHERE id = ? AND status = 'reserved'
    `).run(errorCode, nowIso, id)
  })
}

export function recordMockCall(
  db: DB,
  params: { month: string; runId: string; model: string; task: string; nowIso: string },
): void {
  ensureSchema(db)
  withImmediateTx(db, () => {
    db.prepare(`
      INSERT INTO provider_ledger (
        id, month, run_id, provider, model, task, status,
        reserved_micros, actual_micros, input_tokens, output_tokens, cached_tokens,
        error_code, created_at, updated_at
      ) VALUES (?, ?, ?, 'mock', ?, ?, 'settled', 0, 0, 0, 0, 0, NULL, ?, ?)
    `).run(randomUUID(), params.month, params.runId, params.model, params.task, params.nowIso, params.nowIso)
  })
}

export function usage(db: DB, opts?: { month?: string; now?: Date }): UsageSummary {
  ensureSchema(db)
  const month = opts?.month ?? monthKey(opts?.now)
  const limitMicros = usdToLimitMicros(settings(db).monthlyUSD)
  const { spentMicros, reservedMicros } = readMonthTotals(db, month)
  return {
    spent: spentMicros / MICROS_PER_USD,
    reserved: reservedMicros / MICROS_PER_USD,
    limit: limitMicros / MICROS_PER_USD,
  }
}

export function runUsage(db: DB, runId: string): RunUsage {
  ensureSchema(db)
  const row = db.prepare(`
    SELECT
      COUNT(*) AS calls,
      COALESCE(SUM(CASE WHEN status = 'settled' THEN 1 ELSE 0 END), 0) AS settled,
      COALESCE(SUM(CASE WHEN status = 'uncertain' THEN 1 ELSE 0 END), 0) AS uncertain,
      COALESCE(SUM(CASE WHEN status = 'reserved' THEN 1 ELSE 0 END), 0) AS reserved,
      COALESCE(SUM(CASE WHEN status = 'released' THEN 1 ELSE 0 END), 0) AS released,
      COALESCE(SUM(input_tokens), 0) AS input_tokens,
      COALESCE(SUM(output_tokens), 0) AS output_tokens,
      COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
      COALESCE(SUM(CASE
        WHEN status = 'settled' THEN actual_micros
        WHEN status = 'uncertain' THEN MAX(reserved_micros, actual_micros)
        ELSE 0
      END), 0) AS spent_micros,
      COALESCE(SUM(CASE WHEN status = 'reserved' THEN reserved_micros ELSE 0 END), 0) AS reserved_micros
    FROM provider_ledger
    WHERE run_id = ?
  `).get(runId) as Record<string, number> | undefined

  return {
    runId,
    calls: Number(row?.calls ?? 0),
    settled: Number(row?.settled ?? 0),
    uncertain: Number(row?.uncertain ?? 0),
    reserved: Number(row?.reserved ?? 0),
    released: Number(row?.released ?? 0),
    inputTokens: Number(row?.input_tokens ?? 0),
    outputTokens: Number(row?.output_tokens ?? 0),
    cachedTokens: Number(row?.cached_tokens ?? 0),
    spent: Number(row?.spent_micros ?? 0) / MICROS_PER_USD,
    reservedCost: Number(row?.reserved_micros ?? 0) / MICROS_PER_USD,
  }
}
