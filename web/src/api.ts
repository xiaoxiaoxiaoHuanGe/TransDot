import { parseRetryAfterSeconds } from './pairingPolicy'

export type ErrorEnvelope = {
  error?: {
    code?: string
    message?: string
  }
}

export class ApiError extends Error {
  status: number
  code?: string
  retryAfterSeconds?: number

  constructor(message: string, status: number, code?: string, retryAfterSeconds?: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.retryAfterSeconds = retryAfterSeconds
  }
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    cache: 'no-store',
    credentials: 'same-origin',
    headers: {
      Accept: 'application/json',
      ...init?.headers,
    },
  })
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as ErrorEnvelope
    const retryAfterSeconds = response.status === httpStatusTooManyRequests
      ? parseRetryAfterSeconds(response.headers.get('Retry-After'))
      : undefined
    throw new ApiError(body.error?.message || `请求失败（HTTP ${response.status}）`, response.status, body.error?.code, retryAfterSeconds)
  }
  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

export const httpStatusTooManyRequests = 429

export function isAbort(error: unknown) {
  return error instanceof DOMException && error.name === 'AbortError'
}
