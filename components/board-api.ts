import type { Packet, Profile, Settings } from '../core/types'
import type { BoardFilters, BoardState, ManualApplicationInput, PasteInput, SearchResponse } from './types'

export class BoardApiError extends Error {
  status: number
  constructor(message: string, status = 500) {
    super(message)
    this.name = 'BoardApiError'
    this.status = status
  }
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

async function readJson<T>(response: Response): Promise<T> {
  let payload: unknown = null
  const text = await response.text()
  if (text) {
    try {
      payload = JSON.parse(text)
    } catch {
      if (!response.ok) {
        throw new BoardApiError(`Request failed (${response.status}).`, response.status)
      }
      throw new BoardApiError('Server returned invalid JSON.', response.status)
    }
  }
  if (!response.ok) {
    const errMsg =
      payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string'
        ? payload.error
        : `Request failed (${response.status}).`
    throw new BoardApiError(errMsg, response.status)
  }
  if (payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string') {
    throw new BoardApiError(payload.error, response.status)
  }
  return payload as T
}

export function createBoardClient(fetcher: FetchLike = (...args) => fetch(...args)) {
  async function post<T>(body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const response = await fetcher('/api/board', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    })
    return readJson<T>(response)
  }

  return {
    getState(signal?: AbortSignal) {
      return post<BoardState>({ action: 'state' }, signal)
    },
    saveSettings(settings: Settings) {
      return post<Record<string, unknown>>({ action: 'settings', settings })
    },
    search(
      query: string,
      filters: BoardFilters,
      interpret: boolean,
      opts?: { background?: boolean },
    ) {
      return post<SearchResponse>({
        action: 'search',
        query,
        filters,
        interpret,
        ...(opts?.background ? { background: true } : {}),
      })
    },
    pasteJob(input: PasteInput) {
      return post<Record<string, unknown>>({ action: 'paste', ...input })
    },
    previewPacket(jobId: string) {
      return post<Packet>({ action: 'preview', jobId })
    },
    applyToJob(jobId: string, packetId: string) {
      return post<Record<string, unknown>>({ action: 'apply', jobId, packetId })
    },
    toggleSaveJob(jobId: string) {
      return post<Record<string, unknown>>({ action: 'saveJob', jobId })
    },
    async uploadFiles(files: File[]) {
      const formData = new FormData()
      formData.append('action', 'upload')
      for (const file of files) {
        formData.append('files', file, file.name)
      }
      const response = await fetcher('/api/board', {
        method: 'POST',
        body: formData,
      })
      return readJson<Record<string, unknown>>(response)
    },
    saveProfile(profile: Profile) {
      return post<Record<string, unknown>>({ action: 'profile', profile })
    },
    deleteFile(id: string) {
      return post<Record<string, unknown>>({ action: 'deleteFile', id })
    },
    addManualApplication(input: ManualApplicationInput) {
      return post<Record<string, unknown>>({ action: 'manual', ...input })
    },
    correctApplication(id: string, status: string) {
      return post<Record<string, unknown>>({ action: 'correct', id, status })
    },
    resolveAttention(id: string, value?: string) {
      return post<Record<string, unknown>>(
        value === undefined ? { action: 'resolve', id } : { action: 'resolve', id, value },
      )
    },
    syncGmail() {
      return post<Record<string, unknown>>({ action: 'sync' })
    },
    disconnectGmail() {
      return post<Record<string, unknown>>({ action: 'disconnect' })
    },
  }
}

export type BoardClient = ReturnType<typeof createBoardClient>
export const boardClient = createBoardClient()
