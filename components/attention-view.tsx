'use client'

import { useMemo, useState } from 'react'
import type { Application, Attention } from '../core/types'
import { WorkerStatusBadge } from './app-shell'
import { useBoard } from './board-context'
import {
  attentionLinkLabel,
  attentionPlaceholder,
  formatDateTime,
  groupAttention,
  humanizeAttentionAction,
  humanizeAttentionOption,
  isDueUrgent,
  isMultiOptionAction,
  isSingleOptionAction,
  safeHref,
} from './format'
import { ClockIcon, ExternalLinkIcon } from './icons'

function AttentionCard({
  item,
  applications,
  urgent,
  busy,
  onResolve,
}: {
  item: Attention
  applications: Application[]
  urgent: boolean
  busy: boolean
  onResolve: (id: string, value?: string) => Promise<void>
}) {
  // Never preselect consequential choices; require explicit selection when multiple options exist.
  const [selectedOption, setSelectedOption] = useState('')
  const href = safeHref(item.url)
  const hasMultiple = isMultiOptionAction(item)
  const hasSingle = isSingleOptionAction(item)
  const singleOption = hasSingle ? item.options?.[0] : undefined
  const linkText = attentionLinkLabel(item)
  const actionLabel = singleOption
    ? humanizeAttentionOption(singleOption, applications, item.action)
    : humanizeAttentionAction(item.action)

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
        {href && (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="btn btn-sm"
          >
            {linkText}
            <ExternalLinkIcon size={13} />
          </a>
        )}

        {hasMultiple ? (
          <>
            <label htmlFor={`opt-${item.id}`} className="sr-only">
              Select resolution for {item.title}
            </label>
            <select
              id={`opt-${item.id}`}
              className="select attention-select"
              value={selectedOption}
              onChange={(e) => setSelectedOption(e.target.value)}
            >
              <option value="">{attentionPlaceholder(item.action)}</option>
              {item.options?.map((option) => (
                <option key={option} value={option}>
                  {humanizeAttentionOption(option, applications, item.action)}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy || !selectedOption}
              onClick={() => void onResolve(item.id, selectedOption)}
            >
              {busy ? 'Saving' : actionLabel}
            </button>
          </>
        ) : (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={busy}
            onClick={() => void onResolve(item.id, singleOption)}
          >
            {busy ? 'Saving' : actionLabel}
          </button>
        )}
      </div>
    </article>
  )
}

export function AttentionView() {
  const { state, loading, nowMs, resolveAttention } = useBoard()
  const [busyId, setBusyId] = useState<string | null>(null)

  const applications = state?.applications ?? []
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
          <p className="page-subtitle">Deadlines and open decisions.</p>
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
                  No upcoming deadlines.
                </p>
              </div>
            ) : (
              <div className="attention-list">
                {dueSoon.map((item) => (
                  <AttentionCard
                    key={item.id}
                    item={item}
                    applications={applications}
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
                  No open decisions.
                </p>
              </div>
            ) : (
              <div className="attention-list">
                {decisions.map((item) => (
                  <AttentionCard
                    key={item.id}
                    item={item}
                    applications={applications}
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
