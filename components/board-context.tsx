'use client'

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { defaults, type Job, type Packet, type Profile, type Settings } from '../core/types'
import { boardClient, BoardApiError } from './board-api'
import { jobsSignature } from './format'
import type { BoardFilters, BoardState, ManualApplicationInput, PasteInput, SearchResponse } from './types'

export type ToastMessage = {
  id: number
  text: string
  tone: 'info' | 'error'
}

type BoardContextValue = {
  state: BoardState | null
  loading: boolean
  apiError: string | null
  nowMs: number
  toasts: ToastMessage[]
  dismissToast: (id: number) => void
  notify: (text: string, tone?: 'info' | 'error') => void
  reload: () => Promise<BoardState | null>
  saveSettings: (next: Settings) => Promise<boolean>
  runSearch: (query: string, filters: BoardFilters, interpret: boolean) => Promise<SearchResponse | null>
  pasteJob: (input: PasteInput) => Promise<boolean>
  previewPacket: (jobId: string) => Promise<Packet | null>
  applyToJob: (jobId: string, packetId: string) => Promise<boolean>
  toggleSaveJob: (jobId: string) => Promise<boolean>
  uploadFiles: (files: File[]) => Promise<boolean>
  saveProfile: (profile: Profile) => Promise<boolean>
  deleteFile: (id: string) => Promise<boolean>
  addManualApplication: (input: ManualApplicationInput) => Promise<boolean>
  correctApplication: (id: string, status: string) => Promise<boolean>
  resolveAttention: (id: string, value?: string) => Promise<boolean>
  syncGmail: () => Promise<boolean>
  disconnectGmail: () => Promise<boolean>
  // Preserved Find Jobs session state across sidebar route navigation and polls
  searchQuery: string
  setSearchQuery: (q: string) => void
  draftFilters: BoardFilters
  setDraftFilters: (f: BoardFilters) => void
  searchResults: Job[] | null
  setSearchResults: (jobs: Job[] | null) => void
  clarifications: string[]
  setClarifications: (items: string[]) => void
  clearSearch: () => void
  interpretEnabled: boolean
  setInterpretEnabled: (enabled: boolean) => void
}

const BoardContext = createContext<BoardContextValue | null>(null)

function normalizeState(raw: BoardState): BoardState {
  return {
    settings: {
      ...defaults,
      ...(raw.settings ?? {}),
      filters: { ...(defaults.filters ?? {}), ...(raw.settings?.filters ?? {}) },
      feeds: Array.isArray(raw.settings?.feeds) ? raw.settings.feeds : [],
    },
    profile: {
      facts: Array.isArray(raw.profile?.facts) ? raw.profile.facts : [],
      answers: raw.profile?.answers && typeof raw.profile.answers === 'object' ? raw.profile.answers : {},
      files: Array.isArray(raw.profile?.files) ? raw.profile.files : [],
    },
    jobs: Array.isArray(raw.jobs) ? raw.jobs : [],
    applications: Array.isArray(raw.applications) ? raw.applications : [],
    attention: Array.isArray(raw.attention) ? raw.attention : [],
    saved: Array.isArray(raw.saved) ? raw.saved : [],
    nextScan: typeof raw.nextScan === 'string' ? raw.nextScan : '',
    scanning: Boolean(raw.scanning),
    lastScan: typeof raw.lastScan === 'string' ? raw.lastScan : undefined,
    workerOnline: typeof raw.workerOnline === 'boolean' ? raw.workerOnline : undefined,
    gmail: raw.gmail && typeof raw.gmail === 'object' ? raw.gmail : {},
    usage: raw.usage && typeof raw.usage === 'object' ? raw.usage : {},
  }
}

function getErrorMessage(err: unknown): string {
  if (err instanceof BoardApiError) {
    if (err.status === 404) {
      return 'Board API endpoint (/api/board) is not connected on this server.'
    }
    return err.message
  }
  if (err instanceof Error) return err.message
  return 'Request failed.'
}

export function BoardProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<BoardState | null>(null)
  const [loading, setLoading] = useState(true)
  const [apiError, setApiError] = useState<string | null>(null)
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [toasts, setToasts] = useState<ToastMessage[]>([])
  const toastSeq = useRef(1)
  const filtersSeeded = useRef(false)
  const appliedSearchRef = useRef<{ query: string; filters: BoardFilters } | null>(null)
  const lastJobsSigRef = useRef<string | null>(null)
  const searchInFlightRef = useRef(false)
  const pendingResearchRef = useRef(false)
  const searchSeqRef = useRef(0)

  const [searchQuery, setSearchQuery] = useState('')
  const [draftFilters, setDraftFilters] = useState<BoardFilters>({})
  const [searchResults, setSearchResults] = useState<Job[] | null>(null)
  const [clarifications, setClarifications] = useState<string[]>([])
  const [interpretEnabled, setInterpretEnabled] = useState(true)

  const dismissToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((item) => item.id !== id))
  }, [])

  const notify = useCallback((text: string, tone: 'info' | 'error' = 'info') => {
    const id = toastSeq.current++
    setToasts((prev) => [...prev.slice(-3), { id, text, tone }])
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id))
    }, tone === 'error' ? 5200 : 3200)
  }, [])

  const runBackgroundSearch = useCallback(async () => {
    const applied = appliedSearchRef.current
    if (!applied) return
    if (searchInFlightRef.current) {
      pendingResearchRef.current = true
      return
    }
    const seq = ++searchSeqRef.current
    searchInFlightRef.current = true
    pendingResearchRef.current = false
    try {
      const result = await boardClient.search(applied.query, applied.filters, false, {
        background: true,
      })
      if (seq === searchSeqRef.current && appliedSearchRef.current !== null) {
        setSearchResults(Array.isArray(result.jobs) ? result.jobs : [])
      }
    } catch {
      // Quietly ignore background re-evaluation errors during polling.
    } finally {
      if (seq === searchSeqRef.current) {
        searchInFlightRef.current = false
        if (pendingResearchRef.current && appliedSearchRef.current !== null) {
          pendingResearchRef.current = false
          void runBackgroundSearch()
        }
      }
    }
  }, [])

  const fetchState = useCallback(async (signal?: AbortSignal): Promise<BoardState | null> => {
    try {
      const next = normalizeState(await boardClient.getState(signal))
      const nextSig = jobsSignature(next.jobs)
      const jobsChanged = lastJobsSigRef.current !== null && lastJobsSigRef.current !== nextSig
      lastJobsSigRef.current = nextSig

      setState(next)
      setApiError(null)
      if (!filtersSeeded.current) {
        filtersSeeded.current = true
        setDraftFilters({ ...(next.settings.filters ?? {}) })
      }
      if (jobsChanged && appliedSearchRef.current !== null) {
        void runBackgroundSearch()
      }
      return next
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return null
      setApiError(getErrorMessage(err))
      return null
    } finally {
      setLoading(false)
    }
  }, [runBackgroundSearch])

  // Initial load + background poll every 10s (preserves focus, scroll, filters, and open previews)
  useEffect(() => {
    const controller = new AbortController()
    void fetchState(controller.signal)
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void fetchState()
      }
    }, 10_000)
    return () => {
      controller.abort()
      window.clearInterval(interval)
    }
  }, [fetchState])

  // Local 1-second tick for worker countdown display
  useEffect(() => {
    const timer = window.setInterval(() => {
      setNowMs(Date.now())
    }, 1000)
    return () => window.clearInterval(timer)
  }, [])

  const mutate = useCallback(
    async (
      run: () => Promise<unknown>,
      successText: string,
    ): Promise<boolean> => {
      try {
        await run()
        await fetchState()
        if (successText) notify(successText, 'info')
        return true
      } catch (err) {
        notify(getErrorMessage(err), 'error')
        return false
      }
    },
    [fetchState, notify],
  )

  const saveSettings = useCallback(
    (next: Settings) => mutate(() => boardClient.saveSettings(next), 'Settings saved'),
    [mutate],
  )

  const runSearch = useCallback(
    async (query: string, filters: BoardFilters, interpret: boolean): Promise<SearchResponse | null> => {
      const seq = ++searchSeqRef.current
      searchInFlightRef.current = true
      pendingResearchRef.current = false
      const submittedFilters = structuredClone(filters)
      appliedSearchRef.current = { query, filters: submittedFilters }
      try {
        const result = await boardClient.search(query, submittedFilters, interpret)
        if (seq !== searchSeqRef.current) return null
        const resolvedFilters =
          result.filters && typeof result.filters === 'object'
            ? structuredClone(result.filters)
            : submittedFilters
        appliedSearchRef.current = { query, filters: resolvedFilters }
        setSearchResults(Array.isArray(result.jobs) ? result.jobs : [])
        if (result.filters && typeof result.filters === 'object') {
          setDraftFilters(result.filters)
        }
        setClarifications(Array.isArray(result.clarifications) ? result.clarifications : [])
        return result
      } catch (err) {
        if (seq === searchSeqRef.current) {
          notify(getErrorMessage(err), 'error')
        }
        return null
      } finally {
        if (seq === searchSeqRef.current) {
          searchInFlightRef.current = false
          if (pendingResearchRef.current && appliedSearchRef.current !== null) {
            pendingResearchRef.current = false
            void runBackgroundSearch()
          }
        }
      }
    },
    [notify, runBackgroundSearch],
  )

  const clearSearch = useCallback(() => {
    searchSeqRef.current += 1
    searchInFlightRef.current = false
    pendingResearchRef.current = false
    appliedSearchRef.current = null
    setSearchQuery('')
    setDraftFilters({ ...(state?.settings.filters ?? {}) })
    setSearchResults(null)
    setClarifications([])
  }, [state?.settings.filters])

  const pasteJob = useCallback(
    (input: PasteInput) => mutate(() => boardClient.pasteJob(input), 'Posting added'),
    [mutate],
  )

  const previewPacket = useCallback(
    async (jobId: string): Promise<Packet | null> => {
      try {
        return await boardClient.previewPacket(jobId)
      } catch (err) {
        notify(getErrorMessage(err), 'error')
        return null
      }
    },
    [notify],
  )

  const applyToJob = useCallback(
    (jobId: string, packetId: string) =>
      mutate(
        () => boardClient.applyToJob(jobId, packetId),
        state?.settings.live ? 'Packet queued for manual handoff' : 'Dry-run packet queued',
      ),
    [mutate, state?.settings.live],
  )

  const toggleSaveJob = useCallback(
    (jobId: string) =>
      mutate(() => boardClient.toggleSaveJob(jobId), ''),
    [mutate],
  )

  const uploadFiles = useCallback(
    (files: File[]) => mutate(() => boardClient.uploadFiles(files), `Uploaded ${files.length} file${files.length === 1 ? '' : 's'}`),
    [mutate],
  )

  const saveProfile = useCallback(
    (profile: Profile) => mutate(() => boardClient.saveProfile(profile), 'Profile saved'),
    [mutate],
  )

  const deleteFile = useCallback(
    (id: string) => mutate(() => boardClient.deleteFile(id), 'File removed'),
    [mutate],
  )

  const addManualApplication = useCallback(
    (input: ManualApplicationInput) =>
      mutate(() => boardClient.addManualApplication(input), 'Application added'),
    [mutate],
  )

  const correctApplication = useCallback(
    (id: string, status: string) =>
      mutate(() => boardClient.correctApplication(id, status), 'Status updated'),
    [mutate],
  )

  const resolveAttention = useCallback(
    (id: string, value?: string) =>
      mutate(() => boardClient.resolveAttention(id, value), 'Item updated'),
    [mutate],
  )

  const syncGmail = useCallback(
    () => mutate(() => boardClient.syncGmail(), 'Gmail synced'),
    [mutate],
  )

  const disconnectGmail = useCallback(
    () => mutate(() => boardClient.disconnectGmail(), 'Gmail disconnected'),
    [mutate],
  )

  const value = useMemo<BoardContextValue>(
    () => ({
      state,
      loading,
      apiError,
      nowMs,
      toasts,
      dismissToast,
      notify,
      reload: () => fetchState(),
      saveSettings,
      runSearch,
      pasteJob,
      previewPacket,
      applyToJob,
      toggleSaveJob,
      uploadFiles,
      saveProfile,
      deleteFile,
      addManualApplication,
      correctApplication,
      resolveAttention,
      syncGmail,
      disconnectGmail,
      searchQuery,
      setSearchQuery,
      draftFilters,
      setDraftFilters,
      searchResults,
      setSearchResults,
      clarifications,
      setClarifications,
      clearSearch,
      interpretEnabled,
      setInterpretEnabled,
    }),
    [
      state,
      loading,
      apiError,
      nowMs,
      toasts,
      dismissToast,
      notify,
      fetchState,
      saveSettings,
      runSearch,
      pasteJob,
      previewPacket,
      applyToJob,
      toggleSaveJob,
      uploadFiles,
      saveProfile,
      deleteFile,
      addManualApplication,
      correctApplication,
      resolveAttention,
      syncGmail,
      disconnectGmail,
      searchQuery,
      draftFilters,
      searchResults,
      clarifications,
      clearSearch,
      interpretEnabled,
    ],
  )

  return <BoardContext.Provider value={value}>{children}</BoardContext.Provider>
}

export function useBoard() {
  const ctx = useContext(BoardContext)
  if (!ctx) {
    throw new Error('useBoard must be used inside BoardProvider')
  }
  return ctx
}
