// Sends one batch: POST {endpoint}/v1/events. Classifies the outcome so the
// client knows whether to retry, split, or give up, and parses the partial
// acceptance body the hub answers 202 with.

export type SendOutcome =
  | { type: 'ok'; accepted: number; rejected: { index: number; reason: string }[] }
  | { type: 'retry'; status?: number; retryAfterMs?: number; message: string; cause?: unknown }
  | { type: 'too_large'; status: number }
  | { type: 'fatal'; status: number; message: string }

export interface TransportOptions {
  endpoint: string
  ingestKey: string
  timeoutMs: number
  fetch: typeof fetch
}

const RETRY_STATUSES = new Set([408, 429])

export function eventsUrl(endpoint: string): string {
  return endpoint.replace(/\/+$/, '') + '/v1/events'
}

/** Retry-After as seconds or an HTTP date; undefined if absent or unreadable. */
export function parseRetryAfter(value: string | null, nowMs = Date.now()): number | undefined {
  if (!value) return undefined
  const v = value.trim()
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(parseFloat(v) * 1000)
  const at = Date.parse(v)
  if (Number.isNaN(at)) return undefined
  return Math.max(0, at - nowMs)
}

/** Full-jitter exponential backoff, or the server's Retry-After if longer. */
export function backoffMs(attempt: number, baseMs: number, maxMs: number, retryAfterMs?: number, rand = Math.random): number {
  const ceiling = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1))
  const jittered = Math.round(rand() * ceiling)
  return retryAfterMs !== undefined ? Math.max(retryAfterMs, jittered) : jittered
}

function parseAccepted(body: unknown, sent: number): Extract<SendOutcome, { type: 'ok' }> {
  const b = (body ?? {}) as { accepted?: unknown; rejected?: unknown }
  const rejected: { index: number; reason: string }[] = []
  if (Array.isArray(b.rejected)) {
    for (const r of b.rejected as { index?: unknown; reason?: unknown }[]) {
      if (r && typeof r.index === 'number') {
        rejected.push({ index: r.index, reason: typeof r.reason === 'string' ? r.reason : 'rejected' })
      }
    }
  }
  const accepted = typeof b.accepted === 'number' ? b.accepted : sent - rejected.length
  return { type: 'ok', accepted, rejected }
}

export async function send(opts: TransportOptions, body: string, eventCount: number): Promise<SendOutcome> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs)
  let res: Response
  try {
    res = await opts.fetch(eventsUrl(opts.endpoint), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opts.ingestKey}`,
        'content-type': 'application/json',
      },
      body,
      signal: controller.signal,
    })
  } catch (err) {
    return { type: 'retry', message: `network error: ${(err as Error)?.message ?? String(err)}`, cause: err }
  } finally {
    clearTimeout(timer)
  }

  if (res.status >= 200 && res.status < 300) {
    let parsed: unknown
    try {
      const text = await res.text()
      parsed = text ? JSON.parse(text) : undefined
    } catch {
      parsed = undefined
    }
    return parseAccepted(parsed, eventCount)
  }

  let detail = ''
  try {
    detail = (await res.text()).slice(0, 500)
  } catch {
    // Body unreadable; the status says enough.
  }
  const message = `hub answered ${res.status}${detail ? `: ${detail}` : ''}`
  if (res.status === 413) return { type: 'too_large', status: 413 }
  if (RETRY_STATUSES.has(res.status) || res.status >= 500) {
    return {
      type: 'retry',
      status: res.status,
      retryAfterMs: parseRetryAfter(res.headers.get('retry-after')),
      message,
    }
  }
  return { type: 'fatal', status: res.status, message }
}
