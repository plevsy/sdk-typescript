/** The providers the v2 contract names. Anything else is sent as `other`. */
export type Provider =
  | 'anthropic'
  | 'openai'
  | 'google'
  | 'azure_openai'
  | 'bedrock'
  | 'mistral'
  | 'other'

/**
 * Token counts for one call. The classes are disjoint: `inputTokens` excludes
 * cache reads and writes, `outputTokens` excludes reasoning, and the two
 * cache writes exclude each other. The hub prices each class separately and
 * adds them up.
 */
export interface Usage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  /** Five-minute cache write, or a write of unknown lifetime. */
  cacheWriteTokens?: number
  /** One-hour cache write. */
  cacheWrite1hTokens?: number
  reasoningTokens?: number
}

/** What the call was part of. Every field is optional. */
export interface Context {
  feature?: string
  module?: string
  team?: string
  service?: string
  customerId?: string
  /** Hashed with the tenant salt before it leaves the process; never sent raw. */
  userId?: string
  sessionId?: string
  traceId?: string
  tags?: Record<string, string>
}

export interface Defaults {
  feature?: string
  module?: string
  team?: string
  service?: string
}

export interface DevBlock {
  developerId?: string
  ticketId?: string
  repo?: string
  branch?: string
  tool?: string
}

export interface RequestInfo {
  /** Which API was called, e.g. `messages` or `chat.completions`. */
  endpoint?: string
  streaming?: boolean
  batch?: boolean
  fastMode?: boolean
  region?: string
  latencyMs?: number
  status?: 'ok' | 'error'
  errorCode?: string
  httpStatus?: number
  /** The tier the provider reports serving the call on, verbatim, e.g. `priority`. */
  serviceTier?: string
}

export interface CallRecord extends Context {
  provider: Provider | (string & {})
  /** The model id exactly as the provider returned it. */
  model: string
  usage: Usage
  request?: RequestInfo
  release?: string
  /** When the call happened. Defaults to now. */
  ts?: Date
  /**
   * The event's id, for a caller that may record the same call more than once
   * and wants it stored once: a UUID v7, e.g. from `stableEventId()`. A value
   * that is not one is refused (`event_id_invalid`) and the call is not sent.
   * Defaults to a new id.
   */
  eventId?: string
  /** A dev block for this call alone, in place of the one set with `plevsy.dev()`. */
  dev?: DevBlock
}

export interface UseRecord {
  feature?: string
  module?: string
  /** What happened, e.g. `started` or `completed`. Absent means used. */
  action?: string
  team?: string
  service?: string
  customerId?: string
  userId?: string
  tags?: Record<string, string>
  count?: number
}

export type PlevsyErrorCode =
  | 'config'
  | 'salt_missing'
  | 'rejected'
  | 'http'
  | 'network'
  | 'dropped'
  | 'queue_overflow'
  | 'use_invalid'
  | 'event_id_invalid'
  | 'internal'

/** Everything the SDK wants to tell the application goes through `onError`. */
export interface PlevsyError {
  code: PlevsyErrorCode
  message: string
  /** For `rejected`: the event's index in the batch that was sent. */
  eventIndex?: number
  eventId?: string
  kind?: 'llm_call' | 'use'
  /** The hub's reason, for `rejected`. */
  reason?: string
  httpStatus?: number
  /** How many events the error concerns. */
  count?: number
  /** For retryable failures: when the next attempt will be made. */
  retryInMs?: number
  cause?: unknown
}

export interface PlevsyConfig {
  /** Hub or edge base URL. Falls back to PLEVSY_ENDPOINT. */
  endpoint?: string
  /** Falls back to PLEVSY_INGEST_KEY. */
  ingestKey?: string
  /** The version of your product. Falls back to PLEVSY_RELEASE. */
  release?: string
  defaults?: Defaults
  /**
   * Tenant salt for hashing user ids. Falls back to PLEVSY_USER_SALT. Without
   * one, user ids are dropped rather than sent unsalted.
   */
  userSalt?: string
  /** 0 disables the timer (edge runtimes: call flush() in waitUntil). */
  flushIntervalMs?: number
  /** Events per request, at most 1000. */
  maxBatch?: number
  /** Bytes per request body, at most 256 KiB. */
  maxBatchBytes?: number
  /** Events held in memory. Overflow drops the oldest. */
  maxQueue?: number
  /** Distinct use combinations held for the open minutes. */
  maxUseKeys?: number
  /** Per-request timeout. */
  requestTimeoutMs?: number
  /** Retry backoff bounds. */
  retryBaseMs?: number
  retryMaxMs?: number
  onError?: (error: PlevsyError) => void
  debug?: boolean | ((message: string) => void)
  /** Flush on process exit (Node, Bun, Deno). Off by default. */
  exitHooks?: boolean
  /**
   * AsyncLocalStorage class, for runtimes where the SDK cannot find it on its
   * own (Cloudflare Workers without process.getBuiltinModule, Node < 20.16).
   * null turns propagation off: context is then only explicit (scopes) or
   * process-wide (setContext outside a scope).
   */
  asyncLocalStorage?: AsyncLocalStorageClass | null
  /** Replace fetch, e.g. for a proxy agent. */
  fetch?: typeof fetch
}

export interface AsyncLocalStorageLike<T> {
  getStore(): T | undefined
  run<R>(store: T, fn: () => R): R
}

export type AsyncLocalStorageClass = new <T>() => AsyncLocalStorageLike<T>

/** What provider wrappers need from a Plevsy client or a context scope. */
export interface CallSink {
  recordCall(call: CallRecord): void
}

/** What `shutdown()` reports. */
export interface ShutdownResult {
  /**
   * Ids of the events still unsent at the deadline, which were dropped. A
   * caller that recorded them with its own `eventId` can record them again
   * later and they will be stored once.
   */
  unsent: string[]
}

export interface Stats {
  queued: number
  sent: number
  rejected: number
  dropped: number
  /** Events dropped because the queue was full. */
  overflowed: number
  retries: number
}
