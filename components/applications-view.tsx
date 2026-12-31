'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Application } from '../core/types'
import { WorkerStatusBadge } from './app-shell'
import { useBoard } from './board-context'
import {
  applicationStatusTone,
  dedupeStatusOptions,
  filterApplications,
  formatDateTime,
  formatPay,
  formatShortDate,
  getGmailLink,
  humanizeApplicationStatus,
  humanizeSource,
  localDateKey,
  safeHref,
} from './format'
import {
  CloseIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FileIcon,
  MailIcon,
  PlusIcon,
  SearchIcon,
} from './icons'
import { APPLICATION_STATUSES } from './types'
import { useDialogFocus } from './use-dialog-focus'

function localNoonIso(dateKey: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey.trim())
  if (!match) return new Date().toISOString()
  const [, year, month, day] = match
  const localNoon = new Date(Number(year), Number(month) - 1, Number(day), 12, 0, 0, 0)
  return Number.isNaN(localNoon.getTime()) ? new Date().toISOString() : localNoon.toISOString()
}

export function ApplicationsView() {
  const { state, loading, addManualApplication, correctApplication } = useBoard()

  const [search, setSearch] = useState('')
  const [sourceFilter, setSourceFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [dateFilter, setDateFilter] = useState('')

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [manualOpen, setManualOpen] = useState(false)

  const [manualCompany, setManualCompany] = useState('')
  const [manualTitle, setManualTitle] = useState('')
  const [manualUrl, setManualUrl] = useState('')
  const [manualLocation, setManualLocation] = useState('')
  const [manualSource, setManualSource] = useState('manual')
  const [manualStatus, setManualStatus] = useState<string>('applied')
  const [manualDate, setManualDate] = useState<string | undefined>(undefined)
  const effectiveManualDate = manualDate ?? localDateKey(new Date())
  const [addingManual, setAddingManual] = useState(false)

  const [correctionStatus, setCorrectionStatus] = useState('')
  const [savingCorrection, setSavingCorrection] = useState(false)
  const drawerRef = useRef<HTMLDivElement>(null)
  const closeBtnRef = useRef<HTMLButtonElement>(null)
  const closeDetail = useCallback(() => setSelectedId(null), [])

  const applications = state?.applications ?? []

  const sources = useMemo(
    () => Array.from(new Set(applications.map((app) => app.job.source).filter(Boolean))).sort(),
    [applications],
  )
  const statusOptions = useMemo(
    () => dedupeStatusOptions(APPLICATION_STATUSES, applications),
    [applications],
  )

  const filtered = useMemo(
    () =>
      filterApplications(applications, {
        search,
        source: sourceFilter,
        status: statusFilter,
        date: dateFilter,
      }),
    [applications, search, sourceFilter, statusFilter, dateFilter],
  )

  const selected: Application | null = useMemo(
    () => applications.find((app) => app.id === selectedId) ?? null,
    [applications, selectedId],
  )

  useEffect(() => {
    if (selected) {
      setCorrectionStatus((selected.outcome || selected.status).toLowerCase())
    }
  }, [selected?.id, selected?.status, selected?.outcome])

  useDialogFocus(Boolean(selected), drawerRef, closeDetail, closeBtnRef)

  const handleAddManual = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!manualCompany.trim() || !manualTitle.trim()) return
    setAddingManual(true)
    const id = `manual-${Date.now()}`
    const ok = await addManualApplication({
      job: {
        id,
        company: manualCompany.trim(),
        title: manualTitle.trim(),
        url: manualUrl.trim(),
        source: manualSource.trim() || 'manual',
        location: manualLocation.trim() || 'Unspecified',
      },
      status: manualStatus,
      date: localNoonIso(effectiveManualDate),
    })
    setAddingManual(false)
    if (ok) {
      setManualCompany('')
      setManualTitle('')
      setManualUrl('')
      setManualLocation('')
      setManualSource('manual')
      setManualStatus('applied')
      setManualDate(undefined)
      setManualOpen(false)
    }
  }

  const handleSaveCorrection = async () => {
    if (!selected || !correctionStatus) return
    const current = (selected.outcome || selected.status).toLowerCase()
    if (correctionStatus === current) return
    setSavingCorrection(true)
    await correctApplication(selected.id, correctionStatus)
    setSavingCorrection(false)
  }

  const postingHref = selected ? safeHref(selected.job.url) : undefined
  const gmailHref = selected ? getGmailLink(selected) : undefined

  return (
    <>
      <header className="page-header">
        <div>
          <h1 className="page-title">Applications</h1>
          <p className="page-subtitle">Packets, receipts, and timelines</p>
        </div>
        <div className="header-actions">
          <WorkerStatusBadge />
          <button
            type="button"
            className="btn btn-primary"
            aria-expanded={manualOpen}
            onClick={() => setManualOpen((prev) => !prev)}
          >
            <PlusIcon size={15} />
            Add application
          </button>
        </div>
      </header>

      {manualOpen && (
        <form className="paste-panel" onSubmit={handleAddManual} aria-label="Add manual application">
          <div className="card-header" style={{ marginBottom: 0 }}>
            <h2 className="card-title">Log a manual application</h2>
            <button
              type="button"
              className="btn btn-quiet btn-icon"
              aria-label="Close manual add form"
              onClick={() => setManualOpen(false)}
            >
              <CloseIcon size={16} />
            </button>
          </div>
          <div className="filter-grid">
            <label className="field">
              <span className="field-label">Company</span>
              <input
                className="input"
                type="text"
                required
                value={manualCompany}
                onChange={(e) => setManualCompany(e.target.value)}
                placeholder="Cedar Systems"
              />
            </label>
            <label className="field">
              <span className="field-label">Role</span>
              <input
                className="input"
                type="text"
                required
                value={manualTitle}
                onChange={(e) => setManualTitle(e.target.value)}
                placeholder="Product engineer"
              />
            </label>
            <label className="field">
              <span className="field-label">Posting URL (optional)</span>
              <input
                className="input"
                type="url"
                value={manualUrl}
                onChange={(e) => setManualUrl(e.target.value)}
                placeholder="https://company.example/jobs/42"
              />
            </label>
            <label className="field">
              <span className="field-label">Location</span>
              <input
                className="input"
                type="text"
                value={manualLocation}
                onChange={(e) => setManualLocation(e.target.value)}
                placeholder="Remote"
              />
            </label>
            <label className="field">
              <span className="field-label">Source</span>
              <input
                className="input"
                type="text"
                value={manualSource}
                onChange={(e) => setManualSource(e.target.value)}
                placeholder="manual"
              />
            </label>
            <label className="field">
              <span className="field-label">Status</span>
              <select
                className="select"
                value={manualStatus}
                onChange={(e) => setManualStatus(e.target.value)}
              >
                {statusOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">Date</span>
              <input
                className="input mono"
                type="date"
                required
                value={effectiveManualDate}
                onChange={(e) => setManualDate(e.target.value)}
              />
            </label>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button type="button" className="btn" onClick={() => setManualOpen(false)}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={addingManual}>
              {addingManual ? 'Saving' : 'Save application'}
            </button>
          </div>
        </form>
      )}

      <div className="filters-bar" role="search" aria-label="Filter applications">
        <div className="search-input-wrap">
          <SearchIcon size={16} />
          <label htmlFor="app-search" className="sr-only">
            Search company, role, source, or status
          </label>
          <input
            id="app-search"
            className="input"
            type="search"
            placeholder="Search company, role, or receipt"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>

        <label className="sr-only" htmlFor="app-source-filter">
          Filter by source
        </label>
        <select
          id="app-source-filter"
          className="select"
          value={sourceFilter}
          onChange={(e) => setSourceFilter(e.target.value)}
        >
          <option value="">All sources</option>
          {sources.map((src) => (
            <option key={src} value={src}>
              {humanizeSource(src)}
            </option>
          ))}
        </select>

        <label className="sr-only" htmlFor="app-status-filter">
          Filter by status
        </label>
        <select
          id="app-status-filter"
          className="select"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
        >
          <option value="">All statuses</option>
          {statusOptions.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>

        <label className="sr-only" htmlFor="app-date-filter">
          Filter by date
        </label>
        <input
          id="app-date-filter"
          className="input mono"
          type="date"
          value={dateFilter}
          onChange={(e) => setDateFilter(e.target.value)}
        />
      </div>

      <div className="table-wrap">
        {loading && !state ? (
          <div className="empty-state">
            <p className="empty-title">Loading applications</p>
          </div>
        ) : filtered.length === 0 ? (
          <div className="empty-state">
            <p className="empty-title">No applications match</p>
            <p className="empty-detail">
              Adjust filters or add an application manually
            </p>
          </div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>Company</th>
                <th>Role</th>
                <th>Source</th>
                <th>Status</th>
                <th>Updated</th>
                <th>Receipt</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((app) => (
                <tr
                  key={app.id}
                  className={selectedId === app.id ? 'selected' : undefined}
                  tabIndex={0}
                  aria-selected={selectedId === app.id}
                  onClick={() => setSelectedId(app.id)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      setSelectedId(app.id)
                    }
                  }}
                >
                  <td style={{ fontWeight: 500 }}>{app.job.company}</td>
                  <td>{app.job.title}</td>
                  <td style={{ color: 'var(--text-secondary)' }}>{humanizeSource(app.job.source)}</td>
                  <td>
                    <span className={`tag ${applicationStatusTone(app.outcome || app.status)}`}>
                      {humanizeApplicationStatus(app.outcome || app.status)}
                    </span>
                  </td>
                  <td className="mono" style={{ color: 'var(--text-secondary)' }}>
                    {formatShortDate(app.updated)}
                  </td>
                  <td className="mono" style={{ color: 'var(--text-muted)' }}>
                    {app.receipt ? app.receipt : 'None'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {selected && (
        <div
          className="drawer-backdrop"
          role="presentation"
          onClick={(event) => {
            if (event.target === event.currentTarget) setSelectedId(null)
          }}
        >
          <div
            ref={drawerRef}
            className="drawer"
            role="dialog"
            aria-modal="true"
            aria-labelledby="app-detail-title"
          >
            <div className="drawer-header">
              <div>
                <h2 id="app-detail-title" className="drawer-title">
                  {selected.job.company}
                </h2>
                <p className="drawer-subtitle">{selected.job.title}</p>
              </div>
              <button
                ref={closeBtnRef}
                type="button"
                className="btn btn-quiet btn-icon"
                aria-label="Close application details"
                onClick={closeDetail}
              >
                <CloseIcon size={18} />
              </button>
            </div>

            <div className="drawer-body">
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                <span className={`tag ${applicationStatusTone(selected.status)}`}>
                  {humanizeApplicationStatus(selected.status)}
                </span>
                {selected.outcome && (
                  <span className={`tag ${applicationStatusTone(selected.outcome)}`}>
                    {humanizeApplicationStatus(selected.outcome)}
                  </span>
                )}
                <span className="tag">{humanizeSource(selected.job.source)}</span>
                <span className="tag tabular">{formatPay(selected.job)}</span>
              </div>

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {postingHref ? (
                  <a
                    href={postingHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn btn-sm"
                  >
                    <ExternalLinkIcon size={14} />
                    Original posting
                  </a>
                ) : (
                  <span className="field-hint">Original posting link not recorded</span>
                )}
                {gmailHref ? (
                  <a
                    href={gmailHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn btn-sm"
                  >
                    <MailIcon size={14} />
                    Open Gmail thread
                  </a>
                ) : (
                  <span className="field-hint">No linked Gmail thread</span>
                )}
              </div>

              <section className="card card-compact">
                <h3 className="card-title" style={{ marginBottom: 8 }}>
                  Receipt and correction
                </h3>
                <div className="field-hint" style={{ marginBottom: 10 }}>
                  Receipt: <span className="mono">{selected.receipt || 'Not recorded'}</span> · Updated{' '}
                  <span className="mono">{formatDateTime(selected.updated)}</span>
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <label htmlFor="correct-status" className="sr-only">
                    Correct application status
                  </label>
                  <select
                    id="correct-status"
                    className="select"
                    value={correctionStatus}
                    onChange={(e) => setCorrectionStatus(e.target.value)}
                  >
                    {statusOptions.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={
                      savingCorrection ||
                      !correctionStatus ||
                      correctionStatus === (selected.outcome || selected.status).toLowerCase()
                    }
                    onClick={() => void handleSaveCorrection()}
                  >
                    {savingCorrection ? 'Updating' : 'Update status'}
                  </button>
                </div>
              </section>

              <section>
                <h3 className="card-title" style={{ marginBottom: 10 }}>
                  Timeline
                </h3>
                {selected.events.length === 0 ? (
                  <p className="field-hint" style={{ margin: 0 }}>
                    No events recorded yet.
                  </p>
                ) : (
                  <div className="timeline">
                    {selected.events.map((event, idx) => {
                      const eventMail = safeHref(event.emailUrl)
                      return (
                        <div key={`${event.at}-${idx}`} className="timeline-item">
                          <span className="timeline-text">{event.text}</span>
                          <span className="timeline-meta">
                            <span className="mono">{formatDateTime(event.at)}</span>
                            {eventMail && (
                              <a
                                href={eventMail}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="summary-link"
                              >
                                Gmail link
                              </a>
                            )}
                          </span>
                        </div>
                      )
                    })}
                  </div>
                )}
              </section>

              <section>
                <h3 className="card-title" style={{ marginBottom: 10 }}>
                  Exact materials
                </h3>
                {!selected.packet ? (
                  <p className="field-hint" style={{ margin: 0 }}>
                    No generated packet is attached to this application.
                  </p>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                    {selected.packet.files.length > 0 && (
                      <div className="file-list-inline">
                        {selected.packet.files.map((file) => {
                          const fileHref = safeHref(file.url)
                          return fileHref ? (
                            <a
                              key={file.url}
                              href={fileHref}
                              download={file.name}
                              className="file-row-link"
                            >
                              <span className="file-row-name">
                                <FileIcon size={15} />
                                <span>{file.name}</span>
                              </span>
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--accent-ink)', fontWeight: 500 }}>
                                <DownloadIcon size={14} />
                                Download
                              </span>
                            </a>
                          ) : (
                            <div key={file.name} className="file-row-link">
                              <span className="file-row-name">
                                <FileIcon size={15} />
                                <span>{file.name}</span>
                              </span>
                              <span className="job-sub">Link unavailable</span>
                            </div>
                          )
                        })}
                      </div>
                    )}
                    <pre className="packet-paper">{selected.packet.text || 'No packet text recorded.'}</pre>
                  </div>
                )}
              </section>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
