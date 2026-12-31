'use client'

import Link from 'next/link'
import { useCallback, useMemo, useRef, useState } from 'react'
import type { Job, Packet } from '../core/types'
import { WorkerStatusBadge } from './app-shell'
import { useBoard } from './board-context'
import { DescriptionPopover } from './description-popover'
import {
  countActiveFilters,
  filterDisplayReasons,
  formatAge,
  formatEmploymentLabel,
  formatFamilyLabel,
  formatLevelLabel,
  formatMinPayChip,
  formatPay,
  groupAttention,
  humanizeApplicationStatus,
  humanizeAttentionAction,
  humanizeSource,
  isDueUrgent,
  splitCommaList,
  toggleListValue,
} from './format'
import {
  BookmarkIcon,
  CloseIcon,
  PlusIcon,
  SearchIcon,
  SlidersIcon,
} from './icons'
import { PacketDrawer } from './packet-drawer'
import {
  type BoardFilters,
  CURRENCIES,
  EMPLOYMENT_TYPES,
  EXPERIENCE_LEVELS,
  PAY_PERIODS,
  ROLE_FAMILIES,
  WORK_MODES,
} from './types'

type FilterChip = {
  label: string
  clear: (filters: BoardFilters) => BoardFilters
}

function buildFilterChips(filters: BoardFilters): FilterChip[] {
  const chips: FilterChip[] = []
  for (const family of filters.families ?? []) {
    chips.push({
      label: formatFamilyLabel(family),
      clear: (f) => ({ ...f, families: (f.families ?? []).filter((v) => v !== family) }),
    })
  }
  for (const level of filters.levels ?? []) {
    chips.push({
      label: formatLevelLabel(level),
      clear: (f) => ({ ...f, levels: (f.levels ?? []).filter((v) => v !== level) }),
    })
  }
  for (const emp of filters.employment ?? []) {
    chips.push({
      label: formatEmploymentLabel(emp),
      clear: (f) => ({ ...f, employment: (f.employment ?? []).filter((v) => v !== emp) }),
    })
  }
  for (const mode of filters.modes ?? []) {
    chips.push({
      label: mode,
      clear: (f) => ({ ...f, modes: (f.modes ?? []).filter((v) => v !== mode) }),
    })
  }
  for (const loc of filters.locations ?? []) {
    chips.push({
      label: loc,
      clear: (f) => ({ ...f, locations: (f.locations ?? []).filter((v) => v !== loc) }),
    })
  }
  if (filters.region?.trim()) {
    chips.push({
      label: `Region: ${filters.region}`,
      clear: (f) => ({ ...f, region: '' }),
    })
  }
  const payChipLabel = formatMinPayChip(filters)
  if (payChipLabel) {
    chips.push({
      label: payChipLabel,
      clear: (f) => ({ ...f, minPay: undefined, exclusivePay: false }),
    })
  }
  if (filters.allowUnknown === false && !filters.strict) {
    chips.push({
      label: 'Hide unknown pay',
      clear: (f) => ({ ...f, allowUnknown: true }),
    })
  }
  if (filters.strict) {
    chips.push({
      label: 'Strict match',
      clear: (f) => ({ ...f, strict: false }),
    })
  }
  if (filters.term?.trim()) {
    chips.push({
      label: `Term: ${filters.term}`,
      clear: (f) => ({ ...f, term: '' }),
    })
  }
  if (typeof filters.minScore === 'number' && filters.minScore > 0) {
    chips.push({
      label: `Score ${filters.minScore}+`,
      clear: (f) => ({ ...f, minScore: undefined }),
    })
  }
  if (typeof filters.maxDays === 'number' && filters.maxDays > 0) {
    chips.push({
      label: `Posted within ${filters.maxDays}d`,
      clear: (f) => ({ ...f, maxDays: undefined }),
    })
  }
  for (const term of filters.blocked ?? []) {
    chips.push({
      label: `Exclude: ${term}`,
      clear: (f) => ({ ...f, blocked: (f.blocked ?? []).filter((v) => v !== term) }),
    })
  }
  return chips
}

export function FindJobsView() {
  const {
    state,
    loading,
    nowMs,
    searchQuery,
    setSearchQuery,
    draftFilters,
    setDraftFilters,
    searchResults,
    setSearchResults,
    clarifications,
    clearSearch,
    interpretEnabled,
    setInterpretEnabled,
    runSearch,
    pasteJob,
    previewPacket,
    applyToJob,
    toggleSaveJob,
  } = useBoard()

  const [filtersOpen, setFiltersOpen] = useState(false)
  const [pasteOpen, setPasteOpen] = useState(false)
  const [searching, setSearching] = useState(false)
  const [tab, setTab] = useState<'all' | 'saved'>('all')

  const [pasteUrl, setPasteUrl] = useState('')
  const [pasteTitle, setPasteTitle] = useState('')
  const [pasteCompany, setPasteCompany] = useState('')
  const [pasteDescription, setPasteDescription] = useState('')
  const [pasting, setPasting] = useState(false)

  const [activeJob, setActiveJob] = useState<Job | null>(null)
  const [activePacket, setActivePacket] = useState<Packet | null>(null)
  const [packetLoading, setPacketLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const previewSeqRef = useRef(0)

  const savedSet = useMemo(() => new Set(state?.saved ?? []), [state?.saved])
  const appliedJobIds = useMemo(
    () => new Set((state?.applications ?? []).map((app) => app.job.id)),
    [state?.applications],
  )

  const visibleJobs = useMemo(() => {
    const base = searchResults ?? state?.jobs ?? []
    if (tab === 'saved') {
      return base.filter((job) => savedSet.has(job.id))
    }
    return base
  }, [searchResults, state?.jobs, tab, savedSet])

  const filterChips = useMemo(() => buildFilterChips(draftFilters), [draftFilters])
  const activeFilterCount = useMemo(() => countActiveFilters(draftFilters), [draftFilters])

  const { dueSoon, decisions } = useMemo(
    () => groupAttention(state?.attention ?? []),
    [state?.attention],
  )
  const attentionSummary = useMemo(
    () => [...dueSoon, ...decisions].slice(0, 4),
    [dueSoon, decisions],
  )
  const recentApplications = useMemo(
    () =>
      [...(state?.applications ?? [])]
        .sort((a, b) => Date.parse(b.updated) - Date.parse(a.updated))
        .slice(0, 4),
    [state?.applications],
  )

  const handleSearch = useCallback(
    async (overrideFilters?: BoardFilters) => {
      setSearching(true)
      const nextFilters = overrideFilters ?? draftFilters
      try {
        await runSearch(searchQuery, nextFilters, interpretEnabled)
      } finally {
        setSearching(false)
      }
    },
    [draftFilters, interpretEnabled, runSearch, searchQuery],
  )

  const handleClearSearch = () => {
    clearSearch()
  }

  const handlePasteSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!pasteUrl.trim()) return
    setPasting(true)
    const ok = await pasteJob({
      url: pasteUrl.trim(),
      title: pasteTitle.trim() || undefined,
      company: pasteCompany.trim() || undefined,
      description: pasteDescription.trim() || undefined,
    })
    setPasting(false)
    if (ok) {
      setPasteUrl('')
      setPasteTitle('')
      setPasteCompany('')
      setPasteDescription('')
      setPasteOpen(false)
    }
  }

  const openPreview = useCallback(
    async (job: Job) => {
      const seq = ++previewSeqRef.current
      setActiveJob(job)
      setActivePacket(null)
      setPacketLoading(true)
      const packet = await previewPacket(job.id)
      if (seq !== previewSeqRef.current) return
      setActivePacket(packet)
      setPacketLoading(false)
    },
    [previewPacket],
  )

  const closePreview = useCallback(() => {
    previewSeqRef.current += 1
    setActiveJob(null)
    setActivePacket(null)
    setPacketLoading(false)
  }, [])

  const handleSubmitPacket = useCallback(
    async (jobId: string, packetId: string) => {
      setSubmitting(true)
      const ok = await applyToJob(jobId, packetId)
      setSubmitting(false)
      if (ok) {
        setActiveJob(null)
        setActivePacket(null)
      }
    },
    [applyToJob],
  )

  const updateFilter = (patch: Partial<BoardFilters>) => {
    setDraftFilters({ ...draftFilters, ...patch })
  }

  return (
    <>
      <header className="page-header">
        <div>
          <h1 className="page-title">Find jobs</h1>
          <p className="page-subtitle">Open roles and application packets</p>
        </div>
        <div className="header-actions">
          <WorkerStatusBadge />
          <button
            type="button"
            className="btn"
            aria-expanded={pasteOpen}
            onClick={() => setPasteOpen((prev) => !prev)}
          >
            <PlusIcon size={15} />
            Paste posting
          </button>
        </div>
      </header>

      {pasteOpen && (
        <form className="paste-panel" onSubmit={handlePasteSubmit} aria-label="Paste job posting">
          <div className="card-header" style={{ marginBottom: 0 }}>
            <h2 className="card-title">Add a posting by URL</h2>
            <button
              type="button"
              className="btn btn-quiet btn-icon"
              aria-label="Close paste form"
              onClick={() => setPasteOpen(false)}
            >
              <CloseIcon size={16} />
            </button>
          </div>
          <div className="filter-grid">
            <label className="field">
              <span className="field-label">Posting URL</span>
              <input
                className="input"
                type="url"
                required
                placeholder="https://company.example/careers/role"
                value={pasteUrl}
                onChange={(e) => setPasteUrl(e.target.value)}
              />
            </label>
            <label className="field">
              <span className="field-label">Title (optional)</span>
              <input
                className="input"
                type="text"
                placeholder="Software engineering intern"
                value={pasteTitle}
                onChange={(e) => setPasteTitle(e.target.value)}
              />
            </label>
            <label className="field">
              <span className="field-label">Company (optional)</span>
              <input
                className="input"
                type="text"
                placeholder="Willow Labs"
                value={pasteCompany}
                onChange={(e) => setPasteCompany(e.target.value)}
              />
            </label>
          </div>
          <label className="field">
            <span className="field-label">Published description (optional)</span>
            <textarea
              className="textarea"
              placeholder="Paste the published role summary (URLs are not fetched)"
              value={pasteDescription}
              onChange={(e) => setPasteDescription(e.target.value)}
            />
          </label>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button type="button" className="btn" onClick={() => setPasteOpen(false)}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={pasting || !pasteUrl.trim()}>
              {pasting ? 'Adding' : 'Add posting'}
            </button>
          </div>
        </form>
      )}

      <div className="find-layout">
        <section aria-label="Job search and results">
          <form
            className="search-panel"
            onSubmit={(event) => {
              event.preventDefault()
              void handleSearch()
            }}
          >
            <div className="search-bar">
              <div className="search-input-wrap">
                <SearchIcon size={16} />
                <label htmlFor="job-search-input" className="sr-only">
                  Search jobs in plain English
                </label>
                <input
                  id="job-search-input"
                  className="input"
                  type="search"
                  placeholder="Search roles, e.g. remote TypeScript intern"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </div>
              <button
                type="button"
                className="btn"
                aria-expanded={filtersOpen}
                onClick={() => setFiltersOpen((prev) => !prev)}
              >
                <SlidersIcon size={15} />
                Filters{activeFilterCount > 0 ? ` (${activeFilterCount})` : ''}
              </button>
              <button type="submit" className="btn btn-primary" disabled={searching}>
                {searching ? 'Searching' : 'Search'}
              </button>
            </div>

            <div className="search-controls">
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={interpretEnabled}
                  onChange={(e) => setInterpretEnabled(e.target.checked)}
                />
                <span>Parse plain-English filters</span>
              </label>

              {searchResults !== null && (
                <button type="button" className="btn btn-quiet btn-sm" onClick={handleClearSearch}>
                  Reset to all discovered jobs
                </button>
              )}
            </div>

            {clarifications.length > 0 && (
              <div className="banner warn" role="status" style={{ marginBottom: 0 }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <strong style={{ fontWeight: 500 }}>Clarify search criteria</strong>
                  {clarifications.map((item, idx) => (
                    <span key={`${item}-${idx}`}>{item}</span>
                  ))}
                </div>
              </div>
            )}

            {filterChips.length > 0 && (
              <div className="active-filters-row" aria-label="Active filters">
                {filterChips.map((chip) => (
                  <span key={chip.label} className="filter-chip">
                    <span>{chip.label}</span>
                    <button
                      type="button"
                      aria-label={`Remove filter ${chip.label}`}
                      onClick={() => {
                        const updated = chip.clear(draftFilters)
                        setDraftFilters(updated)
                        if (searchResults !== null) {
                          void handleSearch(updated)
                        }
                      }}
                    >
                      <CloseIcon size={12} />
                    </button>
                  </span>
                ))}
              </div>
            )}

            {filtersOpen && (
              <div className="filters-drawer" aria-label="Editable filters">
                <div className="filter-grid">
                  <div className="field">
                    <span className="field-label">Role families</span>
                    <div className="checkbox-grid">
                      {ROLE_FAMILIES.map((family) => {
                        const checked = (draftFilters.families ?? []).some(
                          (v) => v.toLowerCase() === family.value,
                        )
                        return (
                          <label key={family.value} className={`check-chip${checked ? ' selected' : ''}`}>
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                updateFilter({
                                  families: toggleListValue(draftFilters.families, family.value),
                                })
                              }
                            />
                            <span>{family.label}</span>
                          </label>
                        )
                      })}
                    </div>
                  </div>
                </div>

                <div className="settings-grid">
                  <div className="field">
                    <span className="field-label">Experience levels</span>
                    <div className="checkbox-grid">
                      {EXPERIENCE_LEVELS.map((level) => {
                        const checked = (draftFilters.levels ?? []).some(
                          (v) => v.toLowerCase() === level.value,
                        )
                        return (
                          <label key={level.value} className={`check-chip${checked ? ' selected' : ''}`}>
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                updateFilter({
                                  levels: toggleListValue(draftFilters.levels, level.value),
                                })
                              }
                            />
                            <span>{level.label}</span>
                          </label>
                        )
                      })}
                    </div>
                  </div>

                  <div className="field">
                    <span className="field-label">Work modes</span>
                    <div className="checkbox-grid">
                      {WORK_MODES.map((mode) => {
                        const checked = (draftFilters.modes ?? []).includes(mode)
                        return (
                          <label key={mode} className={`check-chip${checked ? ' selected' : ''}`}>
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                updateFilter({ modes: toggleListValue(draftFilters.modes, mode) })
                              }
                            />
                            <span>{mode}</span>
                          </label>
                        )
                      })}
                    </div>
                  </div>
                </div>

                <div className="field">
                  <span className="field-label">Employment type</span>
                  <div className="checkbox-grid">
                    {EMPLOYMENT_TYPES.map((emp) => {
                      const checked = (draftFilters.employment ?? []).some(
                        (v) => v.toLowerCase() === emp.value,
                      )
                      return (
                        <label key={emp.value} className={`check-chip${checked ? ' selected' : ''}`}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() =>
                              updateFilter({
                                employment: toggleListValue(draftFilters.employment, emp.value),
                              })
                            }
                          />
                          <span>{emp.label}</span>
                        </label>
                      )
                    })}
                  </div>
                </div>

                <div className="filter-grid">
                  <label className="field">
                    <span className="field-label">Locations</span>
                    <input
                      className="input"
                      type="text"
                      placeholder="Toronto, New York"
                      value={(draftFilters.locations ?? []).join(', ')}
                      onChange={(e) => updateFilter({ locations: splitCommaList(e.target.value) })}
                    />
                  </label>
                  <label className="field">
                    <span className="field-label">Remote region</span>
                    <input
                      className="input"
                      type="text"
                      placeholder="North America"
                      value={draftFilters.region ?? ''}
                      onChange={(e) => updateFilter({ region: e.target.value })}
                    />
                  </label>
                  <label className="field">
                    <span className="field-label">Term</span>
                    <input
                      className="input"
                      type="text"
                      placeholder="Summer 2027"
                      value={draftFilters.term ?? ''}
                      onChange={(e) => updateFilter({ term: e.target.value })}
                    />
                  </label>
                  <label className="field">
                    <span className="field-label">Blocked terms</span>
                    <input
                      className="input"
                      type="text"
                      placeholder="clearance, unpaid"
                      value={(draftFilters.blocked ?? []).join(', ')}
                      onChange={(e) => updateFilter({ blocked: splitCommaList(e.target.value) })}
                    />
                  </label>
                </div>

                <div className="filter-grid">
                  <label className="field">
                    <span className="field-label">Minimum pay</span>
                    <input
                      className="input tabular"
                      type="number"
                      min={0}
                      placeholder="0"
                      value={draftFilters.minPay ?? ''}
                      onChange={(e) =>
                        updateFilter({ minPay: e.target.value === '' ? undefined : Number(e.target.value) })
                      }
                    />
                  </label>
                  <label className="field">
                    <span className="field-label">Currency</span>
                    <select
                      className="select"
                      value={draftFilters.currency ?? 'USD'}
                      onChange={(e) => updateFilter({ currency: e.target.value })}
                    >
                      {CURRENCIES.map((cur) => (
                        <option key={cur} value={cur}>
                          {cur}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    <span className="field-label">Period</span>
                    <select
                      className="select"
                      value={draftFilters.period ?? 'hour'}
                      onChange={(e) => updateFilter({ period: e.target.value })}
                    >
                      {PAY_PERIODS.map((period) => (
                        <option key={period} value={period}>
                          Per {period}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    <span className="field-label">Minimum score</span>
                    <input
                      className="input tabular"
                      type="number"
                      min={0}
                      max={100}
                      placeholder="0"
                      value={draftFilters.minScore ?? ''}
                      onChange={(e) =>
                        updateFilter({
                          minScore: e.target.value === '' ? undefined : Number(e.target.value),
                        })
                      }
                    />
                  </label>
                  <label className="field">
                    <span className="field-label">Max age (days)</span>
                    <input
                      className="input tabular"
                      type="number"
                      min={1}
                      placeholder="Any"
                      value={draftFilters.maxDays ?? ''}
                      onChange={(e) =>
                        updateFilter({
                          maxDays: e.target.value === '' ? undefined : Number(e.target.value),
                        })
                      }
                    />
                  </label>
                </div>

                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
                      <label className="checkbox-row">
                        <input
                          type="checkbox"
                          checked={Boolean(draftFilters.exclusivePay)}
                          onChange={(e) => updateFilter({ exclusivePay: e.target.checked })}
                        />
                        <span>Strictly over minimum pay</span>
                      </label>
                      <label className="checkbox-row">
                        <input
                          type="checkbox"
                          checked={!draftFilters.strict && draftFilters.allowUnknown !== false}
                          disabled={Boolean(draftFilters.strict)}
                          aria-describedby={draftFilters.strict ? 'find-unknown-pay-hint' : undefined}
                          onChange={(e) => updateFilter({ allowUnknown: e.target.checked })}
                        />
                        <span>Include unknown pay</span>
                      </label>
                      <label className="checkbox-row">
                        <input
                          type="checkbox"
                          checked={Boolean(draftFilters.strict)}
                          onChange={(e) => updateFilter({ strict: e.target.checked })}
                        />
                        <span>Strict filter match</span>
                      </label>
                    </div>
                    {draftFilters.strict && (
                      <p id="find-unknown-pay-hint" className="field-hint" style={{ margin: 0 }}>
                        Strict mode excludes jobs missing values for active filters, including pay, currency, or period. Turn off strict mode to include unknown pay.
                      </p>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => setDraftFilters({})}
                    >
                      Clear filters
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => void handleSearch()}
                    >
                      Apply filters
                    </button>
                  </div>
                </div>
              </div>
            )}
          </form>

          <div className="job-toolbar">
            <div className="tabs" role="tablist" aria-label="Job list filter">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'all'}
                className={`tab-btn${tab === 'all' ? ' active' : ''}`}
                onClick={() => setTab('all')}
              >
                All jobs <span className="mono">{(searchResults ?? state?.jobs ?? []).length}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'saved'}
                className={`tab-btn${tab === 'saved' ? ' active' : ''}`}
                onClick={() => setTab('saved')}
              >
                Saved <span className="mono">{savedSet.size}</span>
              </button>
            </div>
            <span className="field-hint">
              {searchResults !== null ? 'Showing filtered search results' : 'Ordered by rank'}
            </span>
          </div>

          <div className="job-list">
            {loading && !state ? (
              <div className="empty-state">
                <p className="empty-title">Loading roles</p>
                <p className="empty-detail">Waiting for board state from the local server.</p>
              </div>
            ) : visibleJobs.length === 0 ? (
              <div className="empty-state">
                <p className="empty-title">
                  {tab === 'saved' ? 'No saved jobs yet' : 'No matching roles found'}
                </p>
                <p className="empty-detail">
                  {tab === 'saved'
                    ? 'Bookmark roles to keep them here'
                    : 'Adjust filters, paste a posting, or wait for the next scan'}
                </p>
              </div>
            ) : (
              visibleJobs.map((job) => {
                const isSaved = savedSet.has(job.id)
                const isApplied = appliedJobIds.has(job.id)
                const needsReview = Boolean(job.coverRequired || (job.questions?.length ?? 0) > 0)
                const displayReasons = filterDisplayReasons(job.reasons, job.score)
                return (
                  <article key={job.id} className={`job-row${job.closed ? ' closed' : ''}`}>
                    <div className="job-main">
                      <div className="job-title-line">
                        <DescriptionPopover job={job}>
                          <button
                            type="button"
                            className="job-title-btn"
                            onClick={() => void openPreview(job)}
                          >
                            {job.title}
                          </button>
                        </DescriptionPopover>
                        {typeof job.score === 'number' && (
                          <span className={`score-pill${job.score >= 80 ? ' high' : ''}`}>
                            {Math.round(job.score)}
                          </span>
                        )}
                        {job.closed && <span className="tag danger">Closed</span>}
                      </div>

                      <div className="job-company-line">
                        <span>{job.company}</span>
                        <span aria-hidden="true">·</span>
                        <span>{humanizeSource(job.source)}</span>
                        {job.term && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{job.term}</span>
                          </>
                        )}
                        {isApplied && <span className="tag ok">Tracked</span>}
                      </div>

                      {displayReasons.length > 0 && (
                        <div className="job-reasons">
                          {displayReasons.slice(0, 4).map((reason, idx) => (
                            <span key={`${reason}-${idx}`} className="tag">
                              {reason}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="job-loc">
                      <span>{job.location || 'Location unspecified'}</span>
                      <span className="job-sub">{job.mode || 'Mode unspecified'}</span>
                    </div>

                    <div className="job-pay">
                      <span>{formatPay(job)}</span>
                      <span className="job-sub mono">{formatAge(job.posted, nowMs)}</span>
                    </div>

                    <div className="job-actions">
                      <button
                        type="button"
                        className={`btn btn-icon${isSaved ? ' saved' : ''}`}
                        aria-label={isSaved ? `Remove ${job.title} from saved` : `Save ${job.title}`}
                        aria-pressed={isSaved}
                        onClick={() => void toggleSaveJob(job.id)}
                      >
                        <BookmarkIcon size={15} filled={isSaved} />
                      </button>
                      <button
                        type="button"
                        className={`btn btn-sm${isApplied || needsReview ? '' : ' btn-primary'}`}
                        disabled={Boolean(job.closed)}
                        onClick={() => void openPreview(job)}
                      >
                        {isApplied ? 'Packet' : needsReview ? 'Review' : 'Preview'}
                      </button>
                    </div>
                  </article>
                )
              })
            )}
          </div>
        </section>

        <aside className="summary-rail" aria-label="Board summaries">
          <div className="card card-compact">
            <div className="card-header">
              <h2 className="card-title">Needs attention</h2>
              <Link href="/attention" className="summary-link">
                View all
              </Link>
            </div>
            {attentionSummary.length === 0 ? (
              <p className="field-hint" style={{ margin: 0 }}>
                No open items
              </p>
            ) : (
              <div className="summary-list">
                {attentionSummary.map((item) => (
                  <div key={item.id} className="summary-item">
                    <span className="summary-item-title">{item.title}</span>
                    <div className="summary-item-meta">
                      <span>{item.due ? 'Due soon' : 'Decision'}</span>
                      <span className="mono" style={isDueUrgent(item.due, nowMs) ? { color: 'var(--warn-ink)' } : undefined}>
                        {item.due ? formatAge(item.due, nowMs) : humanizeAttentionAction(item.action)}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="card card-compact">
            <div className="card-header">
              <h2 className="card-title">Recent applications</h2>
              <Link href="/applications" className="summary-link">
                View all
              </Link>
            </div>
            {recentApplications.length === 0 ? (
              <p className="field-hint" style={{ margin: 0 }}>
                Reviewed and added applications appear here
              </p>
            ) : (
              <div className="summary-list">
                {recentApplications.map((app) => (
                  <div key={app.id} className="summary-item">
                    <span className="summary-item-title">{app.job.company}</span>
                    <div className="summary-item-meta">
                      <span>{humanizeApplicationStatus(app.outcome || app.status)}</span>
                      <span className="mono">{formatAge(app.updated, nowMs)}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </aside>
      </div>

      <PacketDrawer
        job={activeJob}
        packet={activePacket}
        loading={packetLoading}
        submitting={submitting}
        liveMode={Boolean(state?.settings.live)}
        alreadyApplied={activeJob ? appliedJobIds.has(activeJob.id) : false}
        onClose={closePreview}
        onSubmit={handleSubmitPacket}
      />
    </>
  )
}
