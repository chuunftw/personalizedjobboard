'use client'

import { useEffect, useRef } from 'react'
import type { Job, Packet } from '../core/types'
import { formatPay, safeHref } from './format'
import { AlertIcon, CloseIcon, DownloadIcon, ExternalLinkIcon, FileIcon } from './icons'

type PacketDrawerProps = {
  job: Job | null
  packet: Packet | null
  loading: boolean
  submitting: boolean
  liveMode: boolean
  alreadyApplied: boolean
  onClose: () => void
  onSubmit: (jobId: string, packetId: string) => Promise<void>
}

export function PacketDrawer({
  job,
  packet,
  loading,
  submitting,
  liveMode,
  alreadyApplied,
  onClose,
  onSubmit,
}: PacketDrawerProps) {
  const closeBtnRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!job) return
    const previousFocus = document.activeElement as HTMLElement | null
    closeBtnRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      previousFocus?.focus?.()
    }
  }, [job, onClose])

  if (!job) return null

  const postingHref = safeHref(job.url)
  const answerEntries = packet ? Object.entries(packet.answers ?? {}) : []

  return (
    <div
      className="drawer-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        className="drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="packet-drawer-title"
      >
        <div className="drawer-header">
          <div style={{ minWidth: 0 }}>
            <h2 id="packet-drawer-title" className="drawer-title">
              Application packet
            </h2>
            <p className="drawer-subtitle">
              {job.title} at {job.company}
            </p>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="btn btn-quiet btn-icon"
            aria-label="Close packet preview"
            onClick={onClose}
          >
            <CloseIcon size={18} />
          </button>
        </div>

        <div className="drawer-body">
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <span className={`mode-pill ${liveMode ? 'live' : 'dry'}`}>
              {liveMode ? 'Manual handoff' : 'Dry run'}
            </span>
            <span className="tag">{job.location || 'Location unspecified'}</span>
            {job.mode && <span className="tag">{job.mode}</span>}
            <span className="tag tabular">{formatPay(job)}</span>
            {postingHref && (
              <a
                href={postingHref}
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn-quiet btn-sm"
              >
                Original posting
                <ExternalLinkIcon size={13} />
              </a>
            )}
          </div>

          <p className="field-hint" style={{ margin: 0 }}>
            External postings require manual submission on the employer form. Queuing saves this packet for handoff.
          </p>

          {loading ? (
            <div className="empty-state">
              <p className="empty-title">Preparing packet preview</p>
              <p className="empty-detail">Assembling verified facts and materials.</p>
            </div>
          ) : !packet ? (
            <div className="banner error" role="alert">
              <span>Could not load a packet preview for this role.</span>
            </div>
          ) : (
            <>
              {packet.warnings.length > 0 && (
                <div className="banner warn" role="status" style={{ marginBottom: 0 }}>
                  <AlertIcon size={16} />
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <strong style={{ fontWeight: 500 }}>Review before queuing</strong>
                    {packet.warnings.map((warning, idx) => (
                      <span key={`${warning}-${idx}`}>{warning}</span>
                    ))}
                  </div>
                </div>
              )}

              <section>
                <h3 className="card-title" style={{ marginBottom: 8 }}>
                  Drafted text
                </h3>
                <pre className="packet-paper">{packet.text || 'No packet text generated.'}</pre>
              </section>

              <section>
                <h3 className="card-title" style={{ marginBottom: 8 }}>
                  Materials
                </h3>
                {packet.files.length === 0 ? (
                  <p className="field-hint" style={{ margin: 0 }}>
                    No files attached to this packet.
                  </p>
                ) : (
                  <div className="file-list-inline">
                    {packet.files.map((file) => {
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
              </section>

              {answerEntries.length > 0 && (
                <section>
                  <h3 className="card-title" style={{ marginBottom: 8 }}>
                    Included answers
                  </h3>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {answerEntries.map(([question, answer]) => (
                      <div key={question} className="card card-compact">
                        <div className="field-label" style={{ marginBottom: 4 }}>
                          {question}
                        </div>
                        <div style={{ fontSize: 13, color: 'var(--text-secondary)', whiteSpace: 'pre-wrap' }}>
                          {answer || 'No answer provided'}
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              <section>
                <div className="field-hint">
                  Packet ID: <span className="mono">{packet.id}</span> · Verified facts used:{' '}
                  <span className="mono">{packet.factIds.length}</span>
                </div>
              </section>
            </>
          )}
        </div>

        <div className="drawer-footer">
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={loading || !packet || submitting || alreadyApplied}
            onClick={() => {
              if (packet) void onSubmit(job.id, packet.id)
            }}
          >
            {alreadyApplied
              ? 'Already in applications'
              : submitting
                ? 'Queuing'
                : liveMode
                  ? 'Queue for handoff'
                  : 'Queue dry run'}
          </button>
        </div>
      </div>
    </div>
  )
}
