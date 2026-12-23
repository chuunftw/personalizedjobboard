'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useEffect, useState } from 'react'
import { useBoard } from './board-context'
import { formatAge, formatCountdown, formatUsageUSD } from './format'
import {
  BriefcaseIcon,
  CloseIcon,
  InboxIcon,
  MenuIcon,
  SearchIcon,
  SettingsIcon,
  UserIcon,
} from './icons'

export function WorkerStatusBadge() {
  const { state, apiError, nowMs } = useBoard()

  if ((apiError && !state) || state?.workerOnline === false) {
    return (
      <div className="worker-badge">
        <span className="status-dot offline" aria-hidden="true" />
        <span>Worker offline</span>
      </div>
    )
  }
  if (!state) {
    return (
      <div className="worker-badge">
        <span className="status-dot" aria-hidden="true" />
        <span>Loading worker</span>
      </div>
    )
  }
  if (state.scanning) {
    return (
      <div className="worker-badge">
        <span className="status-dot scanning" aria-hidden="true" />
        <span>Scanning feeds</span>
      </div>
    )
  }
  if (state.settings.paused) {
    return (
      <div className="worker-badge">
        <span className="status-dot paused" aria-hidden="true" />
        <span>Worker paused</span>
      </div>
    )
  }
  return (
    <div className="worker-badge">
      <span className="status-dot active" aria-hidden="true" />
      <span>
        Next scan <span className="mono">{formatCountdown(state.nextScan, nowMs)}</span>
      </span>
    </div>
  )
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname()
  const { state, apiError, nowMs, toasts, dismissToast } = useBoard()
  const [navOpen, setNavOpen] = useState(false)

  useEffect(() => {
    setNavOpen(false)
  }, [pathname])

  useEffect(() => {
    if (!navOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setNavOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [navOpen])

  const navItems = [
    { href: '/', label: 'Find jobs', icon: SearchIcon, count: state?.jobs.length },
    { href: '/applications', label: 'Applications', icon: BriefcaseIcon, count: state?.applications.length },
    { href: '/attention', label: 'Needs attention', icon: InboxIcon, count: state?.attention.length },
    { href: '/profile', label: 'Profile', icon: UserIcon, count: state?.profile.facts.length },
    { href: '/settings', label: 'Settings', icon: SettingsIcon },
  ]

  const isLive = Boolean(state?.settings.live)
  const workerOffline = Boolean((apiError && !state) || state?.workerOnline === false)
  const workerStatusAnnouncement = workerOffline
    ? 'Worker offline'
    : state?.scanning
      ? 'Scanning feeds'
      : state?.settings.paused
        ? 'Worker paused'
        : state
          ? 'Worker active'
          : 'Connecting to worker'
  const spent = typeof state?.usage.spent === 'number' ? state.usage.spent : 0
  const limit = typeof state?.usage.limit === 'number' ? state.usage.limit : 0

  return (
    <div className="app-shell">
      <a href="#main-content" className="skip-link">
        Skip to content
      </a>

      <div className="mobile-topbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <button
            type="button"
            className="btn btn-icon"
            aria-label="Open navigation"
            aria-expanded={navOpen}
            onClick={() => setNavOpen(true)}
          >
            <MenuIcon size={18} />
          </button>
          <span className="brand-name">Personal Job Board</span>
        </div>
        <WorkerStatusBadge />
      </div>

      <div
        className={`sidebar-backdrop${navOpen ? ' open' : ''}`}
        aria-hidden="true"
        onClick={() => setNavOpen(false)}
      />

      <aside className={`sidebar${navOpen ? ' open' : ''}`} aria-label="Primary navigation">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Link href="/" className="brand" onClick={() => setNavOpen(false)}>
            <span className="brand-mark" aria-hidden="true">
              <BriefcaseIcon size={16} />
            </span>
            <span className="brand-name">Personal Job Board</span>
          </Link>
          {navOpen && (
            <button
              type="button"
              className="btn btn-quiet btn-icon"
              aria-label="Close navigation"
              onClick={() => setNavOpen(false)}
            >
              <CloseIcon size={16} />
            </button>
          )}
        </div>

        <nav className="nav-section" aria-label="Workspace">
          <div className="nav-label">Workspace</div>
          {navItems.map((item) => {
            const active = item.href === '/' ? pathname === '/' : pathname.startsWith(item.href)
            const Icon = item.icon
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`nav-link${active ? ' active' : ''}`}
                aria-current={active ? 'page' : undefined}
                onClick={() => setNavOpen(false)}
              >
                <Icon size={16} />
                <span>{item.label}</span>
                {typeof item.count === 'number' && (
                  <span className="nav-count">{item.count}</span>
                )}
              </Link>
            )
          })}
        </nav>

        <div className="sidebar-spacer" />

        <div className="worker-card" aria-label="Worker status">
          <div className="worker-row">
            <span
              className={`status-dot ${
                workerOffline
                  ? 'offline'
                  : state?.scanning
                    ? 'scanning'
                    : state?.settings.paused
                      ? 'paused'
                      : state
                        ? 'active'
                        : ''
              }`}
              aria-hidden="true"
            />
            <span>
              {workerOffline
                ? 'Worker offline'
                : state?.scanning
                  ? 'Scanning feeds'
                  : state?.settings.paused
                    ? 'Worker paused'
                    : state
                      ? 'Worker active'
                      : 'Connecting'}
            </span>
          </div>

          <div className="worker-meta">
            <div className="worker-kv">
              <span>Next scan</span>
              <span className="mono">
                {workerOffline
                  ? 'Offline'
                  : state?.scanning
                    ? 'Now'
                    : state?.settings.paused
                      ? 'Paused'
                      : state
                        ? formatCountdown(state.nextScan, nowMs)
                        : '-'}
              </span>
            </div>
            <div className="worker-kv">
              <span>Last scan</span>
              <span className="mono">
                {state?.lastScan ? formatAge(state.lastScan, nowMs) : 'None'}
              </span>
            </div>
            {(limit > 0 || spent > 0) && (
              <div className="worker-kv">
                <span>Budget</span>
                <span className="mono">
                  {formatUsageUSD(spent)}
                  {limit > 0 ? ` / ${formatUsageUSD(limit)}` : ''}
                </span>
              </div>
            )}
          </div>

          <span className={`mode-pill ${isLive ? 'live' : 'dry'}`}>
            {isLive ? 'Manual handoff' : 'Dry run'}
          </span>
        </div>
      </aside>

      <main id="main-content" className="main-content">
        {apiError && !state && (
          <div className="banner error" role="alert">
            <span>{apiError}</span>
          </div>
        )}
        {children}
      </main>

      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {workerStatusAnnouncement}
      </div>

      <div className="toast-region" aria-live="polite" aria-atomic="true">
        {toasts.map((toast) => (
          <div key={toast.id} className={`toast${toast.tone === 'error' ? ' error' : ''}`}>
            <span>{toast.text}</span>
            <button
              type="button"
              aria-label="Dismiss message"
              onClick={() => dismissToast(toast.id)}
            >
              <CloseIcon size={14} />
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}
