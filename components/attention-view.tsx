'use client'

import { useMemo, useState } from 'react'
import type { Attention } from '../core/types'
import { WorkerStatusBadge } from './app-shell'
import { useBoard } from './board-context'
import { formatDateTime, groupAttention, isDueUrgent, safeHref } from './format'
import { ClockIcon, ExternalLinkIcon } from './icons'

function AttentionCard({
  item,
  urgent,
  busy,
  onResolve,
}: {
  item: Attention
  urgent: boolean
  busy: boolean
  onResolve: (id: string, value?: string) => Promise<void>
}) {
  const [selectedOption, setSelectedOption] = useState(() => item.options?.[0] ?? '')
  const href = safeHref(item.url)
  const hasOptions = Array.isArray(item.options) && item.options.length > 0

  return (
    <article className={`attention-card${urgent ? ' urgent' : ''}`}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
        <h3 className="card-title">{item.title}</h3>
        {item.due && (
          <span className={`tag${urgent ? ' warn' : ''}`}>
            <ClockIcon size={12} />
            <span className="mono">{formatDateTime(item.due)}</span>
          </span>
        )}
      </div>

      <p style={{ margin: 0, fontSize: 13, color: 'var(--text-secondary)' }}>{item.detail}</p>

      <div className="attention-footer">
        {hasOptions && (
          <>
            <label htmlFor={`opt-${item.id}`} className="sr-only">
              Select resolution for {item.title}
            </label>
            <select
              id={`opt-${item.id}`}
              className="select"
              style={{ maxWidth: 220, height: 34, minHeight: 34 }}
              value={selectedOption}
              onChange={(e) => setSelectedOption(e.target.value)}
            >
              {item.options?.map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
          </>
        )}

        {href && !hasOptions ? (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="btn btn-primary btn-sm"
          >
            {item.action || 'Open'}
            <ExternalLinkIcon size={13} />
          </a>
        ) : (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={busy || (hasOptions && !selectedOption)}
            onClick={() => void onResolve(item.id, hasOptions ? selectedOption : undefined)}
          >
            {busy ? 'Saving' : item.action || 'Resolve'}
          </button>
        )}
      </div>
    </article>
  )
}

export function AttentionView() {
  const { state, loading, nowMs, resolveAttention } = useBoard()
  const [busyId, setBusyId] = useState<string | null>(null)

  const { dueSoon, decisions } = useMemo(
    () => groupAttention(state?.attention ?? []),
    [state?.attention],
  )

  const handleResolve = async (id: string, value?: string) => {
    setBusyId(id)
    await resolveAttention(id, value)
    setBusyId(null)
  }

  return (
    <>
      <header className="page-header">
        <div>
          <h1 className="page-title">Needs attention</h1>
          <p className="page-subtitle">
            Time-sensitive deadlines and open decisions grouped so each item takes one action.
          </p>
        </div>
        <div className="header-actions">
          <WorkerStatusBadge />
        </div>
      </header>

      {loading && !state ? (
        <div className="card">
          <div className="empty-state">
            <p className="empty-title">Loading queue</p>
          </div>
        </div>
      ) : (
        <div className="attention-grid">
          <section aria-labelledby="due-soon-heading">
            <div className="card-header">
              <h2 id="due-soon-heading" className="section-title">
                Due soon
              </h2>
              <span className="nav-count">{dueSoon.length}</span>
            </div>
            {dueSoon.length === 0 ? (
              <div className="card">
                <p className="field-hint" style={{ margin: 0 }}>
                  No upcoming deadlines detected.
                </p>
              </div>
            ) : (
              <div className="attention-list">
                {dueSoon.map((item) => (
                  <AttentionCard
                    key={item.id}
                    item={item}
                    urgent={isDueUrgent(item.due, nowMs)}
                    busy={busyId === item.id}
                    onResolve={handleResolve}
                  />
                ))}
              </div>
            )}
          </section>

          <section aria-labelledby="decisions-heading">
            <div className="card-header">
              <h2 id="decisions-heading" className="section-title">
                Decisions
              </h2>
              <span className="nav-count">{decisions.length}</span>
            </div>
            {decisions.length === 0 ? (
              <div className="card">
                <p className="field-hint" style={{ margin: 0 }}>
                  No pending decisions waiting on your input.
                </p>
              </div>
            ) : (
              <div className="attention-list">
                {decisions.map((item) => (
                  <AttentionCard
                    key={item.id}
                    item={item}
                    urgent={false}
                    busy={busyId === item.id}
                    onResolve={handleResolve}
                  />
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </>
  )
}
