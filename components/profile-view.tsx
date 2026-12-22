'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import type { Fact, Profile } from '../core/types'
import { WorkerStatusBadge } from './app-shell'
import { useBoard } from './board-context'
import {
  AlertIcon,
  CheckIcon,
  FileIcon,
  PlusIcon,
  TrashIcon,
  UploadIcon,
} from './icons'

export function ProfileView() {
  const { state, loading, uploadFiles, saveProfile, deleteFile } = useBoard()
  const [draft, setDraft] = useState<Profile>({ facts: [], answers: {}, files: [] })
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [deletingId, setDeletingId] = useState<string | null>(null)

  const [newFactText, setNewFactText] = useState('')
  const [newFactSource, setNewFactSource] = useState('Manual note')
  const [newQuestion, setNewQuestion] = useState('')
  const [newAnswer, setNewAnswer] = useState('')

  const fileInputRef = useRef<HTMLInputElement>(null)
  const seededRef = useRef(false)

  useEffect(() => {
    if (!state) return
    if (!seededRef.current || !dirty) {
      seededRef.current = true
      setDraft({
        facts: state.profile.facts.map((fact) => ({ ...fact })),
        answers: { ...state.profile.answers },
        files: state.profile.files.map((file) => ({ ...file })),
      })
    } else {
      // Keep unsaved fact/answer edits while updating uploaded files list from server
      setDraft((prev) => ({
        ...prev,
        files: state.profile.files.map((file) => ({ ...file })),
      }))
    }
  }, [state, dirty])

  const conflicts = useMemo(
    () => draft.facts.filter((fact) => Boolean(fact.conflict)),
    [draft.facts],
  )
  const answerEntries = useMemo(() => Object.entries(draft.answers), [draft.answers])

  const handleFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return
    const files = Array.from(fileList)
    setUploading(true)
    await uploadFiles(files)
    setUploading(false)
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  const updateFact = (id: string, patch: Partial<Fact>) => {
    setDirty(true)
    setDraft((prev) => ({
      ...prev,
      facts: prev.facts.map((fact) => (fact.id === id ? { ...fact, ...patch } : fact)),
    }))
  }

  const removeFact = (id: string) => {
    setDirty(true)
    setDraft((prev) => ({
      ...prev,
      facts: prev.facts.filter((fact) => fact.id !== id),
    }))
  }

  const addFact = () => {
    if (!newFactText.trim()) return
    setDirty(true)
    const fact: Fact = {
      id: `fact-${Date.now()}`,
      text: newFactText.trim(),
      source: newFactSource.trim() || 'Manual note',
      verified: true,
    }
    setDraft((prev) => ({ ...prev, facts: [fact, ...prev.facts] }))
    setNewFactText('')
  }

  const updateAnswer = (question: string, value: string) => {
    setDirty(true)
    setDraft((prev) => ({
      ...prev,
      answers: { ...prev.answers, [question]: value },
    }))
  }

  const removeAnswer = (question: string) => {
    setDirty(true)
    setDraft((prev) => {
      const next = { ...prev.answers }
      delete next[question]
      return { ...prev, answers: next }
    })
  }

  const addAnswer = () => {
    const q = newQuestion.trim()
    if (!q) return
    setDirty(true)
    setDraft((prev) => ({
      ...prev,
      answers: { ...prev.answers, [q]: newAnswer.trim() },
    }))
    setNewQuestion('')
    setNewAnswer('')
  }

  const handleSaveProfile = async () => {
    setSaving(true)
    const ok = await saveProfile(draft)
    setSaving(false)
    if (ok) setDirty(false)
  }

  const handleDiscard = () => {
    if (!state) return
    setDraft({
      facts: state.profile.facts.map((fact) => ({ ...fact })),
      answers: { ...state.profile.answers },
      files: state.profile.files.map((file) => ({ ...file })),
    })
    setDirty(false)
  }

  const handleDeleteFile = async (id: string) => {
    setDeletingId(id)
    await deleteFile(id)
    setDeletingId(null)
  }

  return (
    <>
      <header className="page-header">
        <div>
          <h1 className="page-title">Profile</h1>
          <p className="page-subtitle">
            Upload source documents, resolve conflicting statements, verify facts, and maintain reusable application answers.
          </p>
        </div>
        <div className="header-actions">
          <WorkerStatusBadge />
          {dirty && (
            <button type="button" className="btn" onClick={handleDiscard}>
              Discard changes
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving || !dirty}
            onClick={() => void handleSaveProfile()}
          >
            {saving ? 'Saving' : 'Save profile'}
          </button>
        </div>
      </header>

      {loading && !state ? (
        <div className="card">
          <div className="empty-state">
            <p className="empty-title">Loading profile</p>
          </div>
        </div>
      ) : (
        <div className="profile-stack">
          <section className="card" aria-labelledby="upload-heading">
            <div className="card-header">
              <div>
                <h2 id="upload-heading" className="section-title">
                  Source documents
                </h2>
                <p className="field-hint" style={{ margin: '4px 0 0' }}>
                  Drop one or more resumes, transcripts, or notes to extract candidate facts.
                </p>
              </div>
              <span className="nav-count">{draft.files.length}</span>
            </div>

            <div
              className={`dropzone${dragging ? ' dragging' : ''}`}
              role="button"
              tabIndex={0}
              aria-label="Upload multiple profile documents"
              onClick={() => fileInputRef.current?.click()}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  fileInputRef.current?.click()
                }
              }}
              onDragOver={(event) => {
                event.preventDefault()
                setDragging(true)
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(event) => {
                event.preventDefault()
                setDragging(false)
                void handleFiles(event.dataTransfer.files)
              }}
            >
              <UploadIcon size={20} />
              <div style={{ fontWeight: 500 }}>
                {uploading ? 'Uploading files' : 'Drag and drop files here, or click to browse'}
              </div>
              <div className="field-hint">
                Supports multiple files at once. Extracted previews and parsing errors appear below.
              </div>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="sr-only"
                aria-label="Choose profile files"
                onChange={(event) => void handleFiles(event.target.files)}
              />
            </div>

            {draft.files.length > 0 && (
              <div className="uploaded-files">
                {draft.files.map((file) => (
                  <div
                    key={file.id}
                    className={`uploaded-file${file.error ? ' has-error' : ''}`}
                  >
                    <div className="uploaded-file-head">
                      <span className="file-row-name" style={{ fontWeight: 500 }}>
                        <FileIcon size={15} />
                        <span>{file.name}</span>
                      </span>
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        disabled={deletingId === file.id}
                        aria-label={`Remove ${file.name}`}
                        onClick={() => void handleDeleteFile(file.id)}
                      >
                        <TrashIcon size={13} />
                        {deletingId === file.id ? 'Removing' : 'Remove'}
                      </button>
                    </div>
                    {file.error ? (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--danger-ink)' }}>
                        <AlertIcon size={14} />
                        <span>{file.error}</span>
                      </div>
                    ) : null}
                    {file.preview ? (
                      <pre className="file-preview-box">{file.preview}</pre>
                    ) : !file.error ? (
                      <span className="field-hint">No text preview available for this file.</span>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </section>

          {conflicts.length > 0 && (
            <section className="banner warn" role="region" aria-labelledby="conflict-heading" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <AlertIcon size={16} />
                <h2 id="conflict-heading" className="card-title" style={{ color: 'var(--warn-ink)' }}>
                  Conflict review ({conflicts.length})
                </h2>
              </div>
              <p style={{ margin: 0, fontSize: 13 }}>
                These facts disagree with another uploaded document. Edit the text, mark verified, or remove the outdated entry before saving.
              </p>
              <div className="fact-list">
                {conflicts.map((fact) => (
                  <div key={fact.id} className="fact-row conflict">
                    <div className="field-hint" style={{ color: 'var(--warn-ink)' }}>
                      Conflict: {fact.conflict}
                    </div>
                    <input
                      className="input"
                      type="text"
                      aria-label={`Edit conflicting fact from ${fact.source}`}
                      value={fact.text}
                      onChange={(e) => updateFact(fact.id, { text: e.target.value })}
                    />
                    <div className="fact-controls">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => updateFact(fact.id, { verified: true, conflict: undefined })}
                      >
                        <CheckIcon size={13} />
                        Keep and verify
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        onClick={() => removeFact(fact.id)}
                      >
                        Remove
                      </button>
                      <span className="field-hint">Source: {fact.source}</span>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          <section className="card" aria-labelledby="facts-heading">
            <div className="card-header">
              <div>
                <h2 id="facts-heading" className="section-title">
                  Profile facts
                </h2>
                <p className="field-hint" style={{ margin: '4px 0 0' }}>
                  Only verified facts are eligible when drafting application packets.
                </p>
              </div>
              <span className="nav-count">
                {draft.facts.filter((f) => f.verified).length} / {draft.facts.length} verified
              </span>
            </div>

            <div className="fact-add-grid">
              <label className="field">
                <span className="field-label">Add fact</span>
                <input
                  className="input"
                  type="text"
                  placeholder="Built a TypeScript CLI tool for batch data validation."
                  value={newFactText}
                  onChange={(e) => setNewFactText(e.target.value)}
                />
              </label>
              <label className="field">
                <span className="field-label">Source</span>
                <input
                  className="input"
                  type="text"
                  placeholder="Manual note"
                  value={newFactSource}
                  onChange={(e) => setNewFactSource(e.target.value)}
                />
              </label>
              <button
                type="button"
                className="btn"
                disabled={!newFactText.trim()}
                onClick={addFact}
              >
                <PlusIcon size={14} />
                Add fact
              </button>
            </div>

            {draft.facts.length === 0 ? (
              <p className="field-hint" style={{ margin: 0 }}>
                No facts yet. Upload documents above or add a fact manually.
              </p>
            ) : (
              <div className="fact-list">
                {draft.facts.map((fact) => (
                  <div key={fact.id} className={`fact-row${fact.conflict ? ' conflict' : ''}`}>
                    <div className="fact-top">
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <label className="sr-only" htmlFor={`fact-${fact.id}`}>
                          Fact text
                        </label>
                        <textarea
                          id={`fact-${fact.id}`}
                          className="textarea"
                          style={{ minHeight: 56 }}
                          value={fact.text}
                          onChange={(e) => updateFact(fact.id, { text: e.target.value })}
                        />
                      </div>
                    </div>
                    <div className="fact-controls" style={{ justifyContent: 'space-between' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                        <label className="checkbox-row">
                          <input
                            type="checkbox"
                            checked={fact.verified}
                            onChange={(e) =>
                              updateFact(fact.id, {
                                verified: e.target.checked,
                                ...(e.target.checked ? { conflict: undefined } : {}),
                              })
                            }
                          />
                          <span>Verified</span>
                        </label>
                        <span className="tag">{fact.source}</span>
                        {fact.conflict && <span className="tag warn">Conflict</span>}
                      </div>
                      <button
                        type="button"
                        className="btn btn-quiet btn-sm"
                        aria-label="Remove fact"
                        onClick={() => removeFact(fact.id)}
                      >
                        <TrashIcon size={14} />
                        Remove
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="card" aria-labelledby="answers-heading">
            <div className="card-header">
              <div>
                <h2 id="answers-heading" className="section-title">
                  Saved answers
                </h2>
                <p className="field-hint" style={{ margin: '4px 0 0' }}>
                  Reusable answers for common application questions such as work authorization or availability.
                </p>
              </div>
              <span className="nav-count">{answerEntries.length}</span>
            </div>

            <div className="settings-grid" style={{ marginBottom: 16 }}>
              <label className="field">
                <span className="field-label">Question</span>
                <input
                  className="input"
                  type="text"
                  placeholder="Work authorization"
                  value={newQuestion}
                  onChange={(e) => setNewQuestion(e.target.value)}
                />
              </label>
              <label className="field">
                <span className="field-label">Answer</span>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    className="input"
                    type="text"
                    placeholder="Authorized to work without sponsorship."
                    value={newAnswer}
                    onChange={(e) => setNewAnswer(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn"
                    disabled={!newQuestion.trim()}
                    onClick={addAnswer}
                  >
                    Add
                  </button>
                </div>
              </label>
            </div>

            {answerEntries.length === 0 ? (
              <p className="field-hint" style={{ margin: 0 }}>
                No saved answers yet.
              </p>
            ) : (
              <div className="fact-list">
                {answerEntries.map(([question, answer]) => (
                  <div key={question} className="fact-row">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                      <label htmlFor={`ans-${question}`} className="field-label">
                        {question}
                      </label>
                      <button
                        type="button"
                        className="btn btn-quiet btn-sm"
                        aria-label={`Remove answer for ${question}`}
                        onClick={() => removeAnswer(question)}
                      >
                        <TrashIcon size={14} />
                        Remove
                      </button>
                    </div>
                    <input
                      id={`ans-${question}`}
                      className="input"
                      type="text"
                      value={answer}
                      onChange={(e) => updateAnswer(question, e.target.value)}
                    />
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </>
  )
}
