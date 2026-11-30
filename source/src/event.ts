// Event shapes, and the one place wire objects are built. Every field sent is
// named here explicitly: nothing from the application is ever spread into an
// event, so content cannot reach the wire by accident.

import type { DevBlock, Provider, RequestInfo, Usage } from './types.js'

export const SCHEMA = 'plevsy.event.v3'
export const MAX_BATCH = 1000
export const MAX_BODY_BYTES = 256 * 1024

const PROVIDERS = new Set<Provider>([
  'anthropic', 'openai', 'google', 'azure_openai', 'bedrock', 'mistral', 'other',
])

/** Keys the hub refuses at any depth. A tag by one of these names is dropped. */
export const CONTENT_KEYS = new Set([
  'prompt', 'messages', 'completion', 'content', 'input_text', 'user_id',
])

export interface WireUsage {
  input_tokens: number
  output_tokens: number
  cache_write_tokens?: number
  cache_write_1h_tokens?: number
  cache_read_tokens?: number
  reasoning_tokens?: number
}

export interface WireAttr {
  feature?: string
  module?: string
  team?: string
  service?: string
  customer_id?: string
  user_id_hash?: string
  session_id?: string
  trace_id?: string
}

export interface WireSdk {
  name: string
  version: string
  lang: string
}

interface PendingBase {
  id: string
  /** Creation time in ms (formatted at send time, off the call path), or a minute-start string. */
  ts: number | string
  attr: WireAttr
  /** Raw user id, held in memory until it is hashed at flush time. */
  userId?: string
  tags?: Record<string, string>
  release?: string
}

export interface PendingCall extends PendingBase {
  kind: 'llm_call'
  provider: Provider
  model: string
  usage: WireUsage
  request?: Record<string, unknown>
  dev?: Record<string, string>
}

export interface PendingUse extends PendingBase {
  kind: 'use'
  count: number
  action?: string
}

export type Pending = PendingCall | PendingUse

export function str(v: unknown, max = 256): string | undefined {
  if (v === undefined || v === null) return undefined
  const s = typeof v === 'string' ? v : String(v)
  if (s.length === 0) return undefined
  return s.length > max ? s.slice(0, max) : s
}

function count(v: unknown): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined
  return v <= 0 ? 0 : Math.round(v)
}

export function provider(p: unknown): Provider {
  return PROVIDERS.has(p as Provider) ? (p as Provider) : 'other'
}

export function wireUsage(u: Usage | undefined): WireUsage {
  const out: WireUsage = {
    input_tokens: count(u?.inputTokens) ?? 0,
    output_tokens: count(u?.outputTokens) ?? 0,
  }
  const cw = count(u?.cacheWriteTokens)
  const cw1h = count(u?.cacheWrite1hTokens)
  const cr = count(u?.cacheReadTokens)
  const rt = count(u?.reasoningTokens)
  if (cw !== undefined) out.cache_write_tokens = cw
  if (cw1h !== undefined) out.cache_write_1h_tokens = cw1h
  if (cr !== undefined) out.cache_read_tokens = cr
  if (rt !== undefined) out.reasoning_tokens = rt
  return out
}

export function wireRequest(r: RequestInfo | undefined): Record<string, unknown> | undefined {
  if (!r) return undefined
  const out: Record<string, unknown> = {}
  const endpoint = str(r.endpoint)
  if (endpoint) out.endpoint = endpoint
  if (typeof r.streaming === 'boolean') out.streaming = r.streaming
  if (typeof r.batch === 'boolean') out.batch = r.batch
  if (typeof r.fastMode === 'boolean') out.fast_mode = r.fastMode
  const region = str(r.region)
  if (region) out.region = region
  const latency = count(r.latencyMs)
  if (latency !== undefined) out.latency_ms = latency
  if (r.status === 'ok' || r.status === 'error') out.status = r.status
  const code = str(r.errorCode)
  if (code) out.error_code = code
  if (typeof r.httpStatus === 'number' && r.httpStatus >= 100 && r.httpStatus <= 599) {
    out.http_status = Math.trunc(r.httpStatus)
  }
  const tier = str(r.serviceTier)
  if (tier) out.service_tier = tier
  return Object.keys(out).length ? out : undefined
}

export function wireDev(d: DevBlock | undefined): Record<string, string> | undefined {
  if (!d) return undefined
  const out: Record<string, string> = {}
  const set = (k: string, v: unknown) => {
    const s = str(v)
    if (s) out[k] = s
  }
  set('developer_id', d.developerId)
  set('ticket_id', d.ticketId)
  set('repo', d.repo)
  set('branch', d.branch)
  set('tool', d.tool)
  return Object.keys(out).length ? out : undefined
}

/** At most 20 tags, keys 1–64 characters, string values up to 256. */
export function wireTags(...sources: (Record<string, unknown> | undefined)[]): Record<string, string> | undefined {
  let out: Record<string, string> | undefined
  let n = 0
  for (const src of sources) {
    if (!src) continue
    for (const k of Object.keys(src)) {
      if (k.length === 0 || k.length > 64 || CONTENT_KEYS.has(k)) continue
      const v = str(src[k])
      if (v === undefined) continue
      out ??= {}
      if (!(k in out)) {
        if (n >= 20) continue
        n++
      }
      out[k] = v
    }
  }
  return out
}

/** ISO 8601 UTC at the start of the minute holding `ms`. */
export function minuteStart(ms: number): string {
  return new Date(ms - (ms % 60_000)).toISOString().replace('.000Z', 'Z')
}

export function toWire(e: Pending, userIdHash: string | undefined, sdk: WireSdk): Record<string, unknown> {
  const ts = typeof e.ts === 'number' ? new Date(e.ts).toISOString() : e.ts
  const attr: WireAttr = { ...e.attr }
  if (userIdHash) attr.user_id_hash = userIdHash
  if (e.kind === 'llm_call') {
    const out: Record<string, unknown> = {
      kind: 'llm_call',
      event_id: e.id,
      ts,
      provider: e.provider,
      model: e.model,
      usage: e.usage,
    }
    if (e.request) out.request = e.request
    if (Object.keys(attr).length) out.attr = attr
    if (e.dev) out.dev = e.dev
    if (e.tags) out.tags = e.tags
    out.sdk = sdk
    if (e.release) out.release = e.release
    return out
  }
  const out: Record<string, unknown> = {
    kind: 'use',
    event_id: e.id,
    ts,
    count: e.count,
    attr,
  }
  if (e.action) out.action = e.action
  if (e.release) out.release = e.release
  if (e.tags) out.tags = e.tags
  out.sdk = sdk
  return out
}
