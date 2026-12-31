'use client'

import { useEffect, useRef, useState } from 'react'
import { defaults, type Settings } from '../core/types'
import { WorkerStatusBadge } from './app-shell'
import { useBoard } from './board-context'
import {
  formatDateTime,
  formatUsageUSD,
  splitCommaList,
  splitLines,
  toggleListValue,
} from './format'
import { AlertIcon, MailIcon } from './icons'
import {
  type BoardFilters,
  CURRENCIES,
  EMPLOYMENT_TYPES,
  EXPERIENCE_LEVELS,
  MAX_PAY_BY_PERIOD,
  PAY_PERIODS,
  PROVIDERS,
  ROLE_FAMILIES,
  WORK_MODES,
} from './types'

type SettingsDraft = Omit<Settings, 'filters'> & { filters: BoardFilters }

export function SettingsView() {
  const { state, loading, saveSettings, syncGmail, disconnectGmail } = useBoard()
  const [draft, setDraft] = useState<SettingsDraft>(defaults)
  const [feedsText, setFeedsText] = useState('')
  const [locationsText, setLocationsText] = useState('')
  const [blockedText, setBlockedText] = useState('')
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [disconnecting, setDisconnecting] = useState(false)
  const seededRef = useRef(false)

  useEffect(() => {
    if (!state) return
    if (!seededRef.current || !dirty) {
      seededRef.current = true
      setDraft({
        ...defaults,
        ...state.settings,
        filters: { ...defaults.filters, ...(state.settings.filters ?? {}) },
        feeds: [...(state.settings.feeds ?? [])],
      })
      setFeedsText((state.settings.feeds ?? []).join('\n'))
      setLocationsText((state.settings.filters?.locations ?? []).join(', '))
      setBlockedText((state.settings.filters?.blocked ?? []).join(', '))
    }
  }, [state, dirty])

  const update = (patch: Partial<Settings>) => {
    setDirty(true)
    setDraft((prev) => ({ ...prev, ...patch }))
  }

  const updateFilters = (patch: Partial<BoardFilters>) => {
    setDirty(true)
    setDraft((prev) => ({
      ...prev,
      filters: { ...prev.filters, ...patch },
    }))
  }

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault()
    setSaving(true)
    const payload: Settings = {
      ...draft,
      feeds: splitLines(feedsText),
      filters: {
        ...draft.filters,
        locations: splitCommaList(locationsText),
        blocked: splitCommaList(blockedText),
      },
    }
    const ok = await saveSettings(payload)
    setSaving(false)
    if (ok) {
      setDraft(payload)
      setDirty(false)
    }
  }

  const handleDiscard = () => {
    if (!state) return
    setDraft({
      ...defaults,
      ...state.settings,
      filters: { ...defaults.filters, ...(state.settings.filters ?? {}) },
      feeds: [...(state.settings.feeds ?? [])],
    })
    setFeedsText((state.settings.feeds ?? []).join('\n'))
    setLocationsText((state.settings.filters?.locations ?? []).join(', '))
    setBlockedText((state.settings.filters?.blocked ?? []).join(', '))
    setDirty(false)
  }

  const period = draft.filters.period || 'hour'
  const payRange = MAX_PAY_BY_PERIOD[period] ?? MAX_PAY_BY_PERIOD.hour
  const minPayValue = typeof draft.filters.minPay === 'number' ? draft.filters.minPay : 0

  const gmail = state?.gmail ?? {}
  const gmailConnected = Boolean(gmail.connected)
  const gmailEmail = typeof gmail.email === 'string' ? gmail.email : undefined
  const gmailLastSync = typeof gmail.lastSync === 'string' ? gmail.lastSync : undefined
  const gmailError = typeof gmail.error === 'string' ? gmail.error : undefined

  const spent = typeof state?.usage.spent === 'number' ? state.usage.spent : 0
  const reserved = typeof state?.usage.reserved === 'number' ? state.usage.reserved : 0
  const limit = typeof state?.usage.limit === 'number' ? state.usage.limit : draft.monthlyUSD

  return (
    <form className="settings-stack" onSubmit={handleSave}>
      <header className="page-header" style={{ marginBottom: 4 }}>
        <div>
          <h1 className="page-title">Settings</h1>
          <p className="page-subtitle">Filters, feeds, automation, budget, and Gmail</p>
        </div>
        <div className="header-actions">
          <WorkerStatusBadge />
          {dirty && (
            <button type="button" className="btn" onClick={handleDiscard}>
              Discard
            </button>
          )}
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? 'Saving' : 'Save settings'}
          </button>
        </div>
      </header>

      {loading && !state ? (
        <div className="card">
          <div className="empty-state">
            <p className="empty-title">Loading settings</p>
          </div>
        </div>
      ) : (
        <>
          <section className="card" aria-labelledby="defaults-heading">
            <div className="card-header">
              <h2 id="defaults-heading" className="section-title">
                Default search filters
              </h2>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
              <label className="field">
                <span className="field-label">Default query</span>
                <input
                  className="input"
                  type="text"
                  placeholder="TypeScript backend or product engineering"
                  value={draft.filters.query ?? ''}
                  onChange={(e) => updateFilters({ query: e.target.value })}
                />
              </label>

              <fieldset className="field" style={{ border: 'none', padding: 0, margin: 0 }}>
                <legend className="field-label" style={{ marginBottom: 6 }}>
                  Role families
                </legend>
                <div className="checkbox-grid">
                  {ROLE_FAMILIES.map((family) => {
                    const checked = (draft.filters.families ?? []).some(
                      (v) => v.toLowerCase() === family.value,
                    )
                    return (
                      <label key={family.value} className={`check-chip${checked ? ' selected' : ''}`}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            updateFilters({
                              families: toggleListValue(draft.filters.families, family.value),
                            })
                          }
                        />
                        <span>{family.label}</span>
                      </label>
                    )
                  })}
                </div>
              </fieldset>

              <div className="settings-grid">
                <fieldset className="field" style={{ border: 'none', padding: 0, margin: 0 }}>
                  <legend className="field-label" style={{ marginBottom: 6 }}>
                    Experience levels
                  </legend>
                  <div className="checkbox-grid">
                    {EXPERIENCE_LEVELS.map((level) => {
                      const checked = (draft.filters.levels ?? []).some(
                        (v) => v.toLowerCase() === level.value,
                      )
                      return (
                        <label key={level.value} className={`check-chip${checked ? ' selected' : ''}`}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() =>
                              updateFilters({
                                levels: toggleListValue(draft.filters.levels, level.value),
                              })
                            }
                          />
                          <span>{level.label}</span>
                        </label>
                      )
                    })}
                  </div>
                </fieldset>

                <fieldset className="field" style={{ border: 'none', padding: 0, margin: 0 }}>
                  <legend className="field-label" style={{ marginBottom: 6 }}>
                    Employment types
                  </legend>
                  <div className="checkbox-grid">
                    {EMPLOYMENT_TYPES.map((emp) => {
                      const checked = (draft.filters.employment ?? []).some(
                        (v) => v.toLowerCase() === emp.value,
                      )
                      return (
                        <label key={emp.value} className={`check-chip${checked ? ' selected' : ''}`}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() =>
                              updateFilters({
                                employment: toggleListValue(draft.filters.employment, emp.value),
                              })
                            }
                          />
                          <span>{emp.label}</span>
                        </label>
                      )
                    })}
                  </div>
                </fieldset>
              </div>

              <fieldset className="field" style={{ border: 'none', padding: 0, margin: 0 }}>
                <legend className="field-label" style={{ marginBottom: 6 }}>
                  Work modes
                </legend>
                <div className="checkbox-grid">
                  {WORK_MODES.map((mode) => {
                    const checked = (draft.filters.modes ?? []).includes(mode)
                    return (
                      <label key={mode} className={`check-chip${checked ? ' selected' : ''}`}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            updateFilters({ modes: toggleListValue(draft.filters.modes, mode) })
                          }
                        />
                        <span>{mode}</span>
                      </label>
                    )
                  })}
                </div>
              </fieldset>

              <div className="settings-grid">
                <label className="field">
                  <span className="field-label">Remote region</span>
                  <input
                    className="input"
                    type="text"
                    placeholder="North America"
                    value={draft.filters.region ?? ''}
                    onChange={(e) => updateFilters({ region: e.target.value })}
                  />
                </label>
                <label className="field">
                  <span className="field-label">Preferred locations</span>
                  <input
                    className="input"
                    type="text"
                    placeholder="New York, Toronto, London"
                    value={locationsText}
                    onChange={(e) => {
                      setDirty(true)
                      setLocationsText(e.target.value)
                    }}
                  />
                </label>
                <label className="field">
                  <span className="field-label">Target term</span>
                  <input
                    className="input"
                    type="text"
                    placeholder="Summer 2027"
                    value={draft.filters.term ?? ''}
                    onChange={(e) => updateFilters({ term: e.target.value })}
                  />
                </label>
                <label className="field">
                  <span className="field-label">Blocked terms</span>
                  <input
                    className="input"
                    type="text"
                    placeholder="unpaid, clearance"
                    value={blockedText}
                    onChange={(e) => {
                      setDirty(true)
                      setBlockedText(e.target.value)
                    }}
                  />
                </label>
              </div>

              <div className="field">
                <span className="field-label">Minimum pay</span>
                <div className="pay-slider-row">
                  <label htmlFor="min-pay-slider" className="sr-only">
                    Minimum pay slider
                  </label>
                  <input
                    id="min-pay-slider"
                    type="range"
                    min={0}
                    max={payRange.max}
                    step={payRange.step}
                    value={Math.min(minPayValue, payRange.max)}
                    onChange={(e) => updateFilters({ minPay: Number(e.target.value) })}
                  />
                  <label htmlFor="min-pay-number" className="sr-only">
                    Minimum pay amount
                  </label>
                  <input
                    id="min-pay-number"
                    className="input pay-number-input tabular"
                    type="number"
                    min={0}
                    step={1}
                    value={minPayValue}
                    onChange={(e) =>
                      updateFilters({
                        minPay: e.target.value === '' ? 0 : Math.max(0, Number(e.target.value)),
                      })
                    }
                  />
                </div>
              </div>

              <div className="filter-grid">
                <label className="field">
                  <span className="field-label">Currency</span>
                  <select
                    className="select"
                    value={draft.filters.currency ?? 'USD'}
                    onChange={(e) => updateFilters({ currency: e.target.value })}
                  >
                    {CURRENCIES.map((cur) => (
                      <option key={cur} value={cur}>
                        {cur}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span className="field-label">Pay period</span>
                  <select
                    className="select"
                    value={draft.filters.period ?? 'hour'}
                    onChange={(e) => updateFilters({ period: e.target.value })}
                  >
                    {PAY_PERIODS.map((p) => (
                      <option key={p} value={p}>
                        Per {p}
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
                    value={draft.filters.minScore ?? ''}
                    onChange={(e) =>
                      updateFilters({
                        minScore: e.target.value === '' ? undefined : Number(e.target.value),
                      })
                    }
                  />
                </label>
                <label className="field">
                  <span className="field-label">Max posting age (days)</span>
                  <input
                    className="input tabular"
                    type="number"
                    min={1}
                    value={draft.filters.maxDays ?? ''}
                    onChange={(e) =>
                      updateFilters({
                        maxDays: e.target.value === '' ? undefined : Number(e.target.value),
                      })
                    }
                  />
                </label>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap' }}>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={Boolean(draft.filters.exclusivePay)}
                      onChange={(e) => updateFilters({ exclusivePay: e.target.checked })}
                    />
                    <span>Strictly over minimum pay</span>
                  </label>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={!draft.filters.strict && draft.filters.allowUnknown !== false}
                      disabled={Boolean(draft.filters.strict)}
                      aria-describedby={draft.filters.strict ? 'settings-unknown-pay-hint' : undefined}
                      onChange={(e) => updateFilters({ allowUnknown: e.target.checked })}
                    />
                    <span>Include postings with unknown pay</span>
                  </label>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={Boolean(draft.filters.strict)}
                      onChange={(e) => updateFilters({ strict: e.target.checked })}
                    />
                    <span>Require strict filter match</span>
                  </label>
                </div>
                {draft.filters.strict && (
                  <p id="settings-unknown-pay-hint" className="field-hint" style={{ margin: 0 }}>
                    Strict mode excludes jobs missing values for active filters, including pay, currency, or period. Turn off strict mode to include unknown pay.
                  </p>
                )}
              </div>
            </div>
          </section>

          <section className="card" aria-labelledby="feeds-heading">
            <div className="card-header">
              <h2 id="feeds-heading" className="section-title">
                Feeds and schedule
              </h2>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              <label className="field">
                <span className="field-label">Allowlisted feed URLs (one per line)</span>
                <textarea
                  className="textarea mono"
                  placeholder="greenhouse:company"
                  value={feedsText}
                  onChange={(e) => {
                    setDirty(true)
                    setFeedsText(e.target.value)
                  }}
                />
              </label>

              <div className="settings-grid">
                <label className="field">
                  <span className="field-label">Scan interval (minutes)</span>
                  <input
                    className="input tabular"
                    type="number"
                    min={1}
                    value={draft.intervalMinutes}
                    onChange={(e) =>
                      update({ intervalMinutes: Math.max(1, Number(e.target.value) || 60) })
                    }
                  />
                </label>
                <label className="field">
                  <span className="field-label">Daily application cap</span>
                  <input
                    className="input tabular"
                    type="number"
                    min={0}
                    value={draft.dailyCap}
                    onChange={(e) =>
                      update({ dailyCap: Math.max(0, Number(e.target.value) || 0) })
                    }
                  />
                </label>
              </div>
            </div>
          </section>

          <section className="card" aria-labelledby="automation-heading">
            <div className="card-header">
              <h2 id="automation-heading" className="section-title">
                Automation and packets
              </h2>
            </div>

            <div>
              <div className="toggle-row">
                <div>
                  <div className="field-label">Pause worker</div>
                  <div className="field-hint">Stops scans and queued packets.</div>
                </div>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={draft.paused}
                    onChange={(e) => update({ paused: e.target.checked })}
                  />
                  <span>{draft.paused ? 'Paused' : 'Running'}</span>
                </label>
              </div>

              <div className="toggle-row">
                <div>
                  <div className="field-label">Live submission</div>
                  <div className="field-hint">
                    Unavailable: no approved connector scope exists (and a daily cap above 0 is required). External postings queue packets for manual handoff on the employer form.
                  </div>
                </div>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={draft.live}
                    disabled={!draft.live}
                    onChange={(e) => {
                      if (!e.target.checked) update({ live: false })
                    }}
                  />
                  <span>{draft.live ? 'Handoff only' : 'Dry run'}</span>
                </label>
              </div>

              {draft.live && (
                <div className="banner warn" role="status" style={{ marginTop: 12, marginBottom: 4 }}>
                  <AlertIcon size={16} />
                  <span>No approved live connector exists. Turn this off to return to dry-run mode; external postings always use manual handoff.</span>
                </div>
              )}

              <div className="toggle-row">
                <div>
                  <div className="field-label">Auto-queue eligible matches</div>
                  <div className="field-hint">Queues packets for matching roles up to the daily cap (external postings hand off manually)</div>
                </div>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={draft.autoApply}
                    onChange={(e) => update({ autoApply: e.target.checked })}
                  />
                  <span>{draft.autoApply ? 'On' : 'Off'}</span>
                </label>
              </div>

              <div className="toggle-row">
                <div>
                  <div className="field-label">Include cover letter</div>
                  <div className="field-hint">Generate a cover letter per packet.</div>
                </div>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={draft.cover}
                    onChange={(e) => update({ cover: e.target.checked })}
                  />
                  <span>{draft.cover ? 'Included' : 'Omitted'}</span>
                </label>
              </div>

              <div className="toggle-row">
                <div>
                  <div className="field-label">Include CV attachment</div>
                  <div className="field-hint">Attach the generated CV per packet.</div>
                </div>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={draft.cv}
                    onChange={(e) => update({ cv: e.target.checked })}
                  />
                  <span>{draft.cv ? 'Included' : 'Omitted'}</span>
                </label>
              </div>
            </div>
          </section>

          <section className="card" aria-labelledby="provider-heading">
            <div className="card-header">
              <h2 id="provider-heading" className="section-title">
                Model provider and budget
              </h2>
              <span className="field-hint mono">
                Spent {formatUsageUSD(spent)} · Reserved {formatUsageUSD(reserved)} · Cap {formatUsageUSD(limit)}
              </span>
            </div>

            <div className="settings-grid">
              <label className="field">
                <span className="field-label">Provider</span>
                <select
                  className="select"
                  value={draft.provider}
                  onChange={(e) =>
                    update({ provider: e.target.value as Settings['provider'] })
                  }
                >
                  {PROVIDERS.map((p) => (
                    <option key={p.value} value={p.value}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span className="field-label">Monthly budget (USD)</span>
                <input
                  className="input tabular"
                  type="number"
                  min={0}
                  step={1}
                  value={draft.monthlyUSD}
                  onChange={(e) =>
                    update({ monthlyUSD: Math.max(0, Number(e.target.value) || 0) })
                  }
                />
              </label>
            </div>
          </section>

          <section className="card" aria-labelledby="gmail-heading">
            <div className="card-header">
              <h2 id="gmail-heading" className="section-title">
                Gmail sync
              </h2>
              <span className={`tag${gmailConnected ? ' ok' : ''}`}>
                {gmailConnected ? 'Connected' : 'Not connected'}
              </span>
            </div>

            {gmailError && (
              <div className="banner error" role="alert">
                <span>{gmailError}</span>
              </div>
            )}

            <div className="settings-grid" style={{ marginBottom: 16 }}>
              <label className="field">
                <span className="field-label">Gmail label</span>
                <input
                  className="input"
                  type="text"
                  placeholder="Jobs/Alerts"
                  value={draft.label}
                  onChange={(e) => update({ label: e.target.value })}
                />
                <span className="field-hint">Required before OAuth sync fetches messages</span>
              </label>
              <label className="field">
                <span className="field-label">Lookback window (days)</span>
                <input
                  className="input tabular"
                  type="number"
                  min={1}
                  max={90}
                  value={draft.lookbackDays}
                  onChange={(e) =>
                    update({ lookbackDays: Math.min(90, Math.max(1, Number(e.target.value) || 7)) })
                  }
                />
              </label>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
              <div className="field-hint">
                {gmailConnected ? (
                  <>
                    Account: <span className="mono">{gmailEmail || 'Connected account'}</span>
                    {gmailLastSync ? ` · Last sync ${formatDateTime(gmailLastSync)}` : ''}
                  </>
                ) : (
                  'Credentials come from server environment variables'
                )}
              </div>

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {!gmailConnected ? (
                  <a href="/api/gmail" className="btn">
                    <MailIcon size={15} />
                    Connect Gmail
                  </a>
                ) : (
                  <>
                    <button
                      type="button"
                      className="btn"
                      disabled={syncing}
                      onClick={async () => {
                        setSyncing(true)
                        await syncGmail()
                        setSyncing(false)
                      }}
                    >
                      {syncing ? 'Syncing' : 'Sync now'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger"
                      disabled={disconnecting}
                      onClick={async () => {
                        setDisconnecting(true)
                        await disconnectGmail()
                        setDisconnecting(false)
                      }}
                    >
                      {disconnecting ? 'Disconnecting' : 'Disconnect'}
                    </button>
                  </>
                )}
              </div>
            </div>
          </section>
        </>
      )}
    </form>
  )
}
