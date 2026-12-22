'use client'

import { useEffect, useId, useRef, useState } from 'react'
import type { Job } from '../core/types'
import { descriptionExcerpt, safeHref } from './format'
import { ExternalLinkIcon, InfoIcon } from './icons'

export function DescriptionPopover({
  job,
  children,
}: {
  job: Job
  children?: React.ReactNode
}) {
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [pinned, setPinned] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const closeTimer = useRef<number | null>(null)
  const popoverId = useId()

  const open = hovered || focused || pinned
  const excerpt = descriptionExcerpt(job.description, 300)
  const href = safeHref(job.url)

  const clearTimer = () => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }

  useEffect(() => {
    if (!pinned) return
    const handleOutside = (event: MouseEvent | TouchEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setPinned(false)
      }
    }
    document.addEventListener('mousedown', handleOutside)
    document.addEventListener('touchstart', handleOutside)
    return () => {
      document.removeEventListener('mousedown', handleOutside)
      document.removeEventListener('touchstart', handleOutside)
    }
  }, [pinned])

  useEffect(() => {
    return () => clearTimer()
  }, [])

  return (
    <div
      ref={wrapRef}
      className="desc-wrap"
      onMouseEnter={() => {
        clearTimer()
        setHovered(true)
      }}
      onMouseLeave={() => {
        clearTimer()
        closeTimer.current = window.setTimeout(() => setHovered(false), 140)
      }}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!wrapRef.current?.contains(event.relatedTarget as Node | null)) {
          setFocused(false)
        }
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.stopPropagation()
          setPinned(false)
          setHovered(false)
          setFocused(false)
          triggerRef.current?.focus()
        }
      }}
    >
      {children}
      <button
        ref={triggerRef}
        type="button"
        className="desc-info-btn"
        aria-label={`Published description for ${job.title} at ${job.company}`}
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        onClick={(event) => {
          event.stopPropagation()
          setPinned((prev) => !prev)
        }}
      >
        <InfoIcon size={15} />
      </button>

      {open && (
        <div
          id={popoverId}
          role="dialog"
          aria-label="Published description"
          className="desc-popover"
        >
          <p className="desc-popover-title">Published description</p>
          {excerpt ? (
            <p className="desc-popover-text">{excerpt}</p>
          ) : (
            <p className="desc-popover-missing">
              No description published by this source.
            </p>
          )}
          {href ? (
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className="desc-popover-link"
              onClick={(event) => event.stopPropagation()}
            >
              Open original posting
              <ExternalLinkIcon size={13} />
            </a>
          ) : (
            <span className="job-sub">Original posting link unavailable</span>
          )}
        </div>
      )}
    </div>
  )
}
