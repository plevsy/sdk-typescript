import { ContextManager, mergeContext, type Scope } from './context.js'
import {
  MAX_BATCH, MAX_BODY_BYTES, SCHEMA, provider, str, toWire, wireDev, wireRequest, wireTags, wireUsage,
  type Pending, type PendingCall, type WireAttr, type WireSdk,
} from './event.js'
import { UserHasher } from './hash.js'
import { BoundedQueue } from './queue.js'
import { backoffMs, send, type TransportOptions } from './transport.js'
import type {
  CallRecord, CallSink, Context, Defaults, DevBlock, PlevsyConfig, PlevsyError, ShutdownResult, Stats, UseRecord,
} from './types.js'
import { UseAggregator, type UseInput } from './uses.js'
import { isUuidV7, uuidv7 } from './uuidv7.js'
import { SDK_NAME, SDK_VERSION } from './version.js'

const SDK: WireSdk = { name: SDK_NAME, version: SDK_VERSION, lang: 'typescript' }
const ENVELOPE_BYTES = `{"schema":"${SCHEMA}","events":[]}`.length
const MAX_RETRIES = 8

/** A withContext() scope, usable as an explicit argument where context does not propagate. */
export interface PlevsyScope extends CallSink {
  readonly context: Context
  getContext(): Context
  recordCallDeferred(make: () => CallRecord): void
  recordUse(use: UseRecord): void
}

function env(name: string): string | undefined {
  const g = globalThis as {
    process?: { env?: Record<string, string | undefined> }
    Deno?: { env?: { get(n: string): string | undefined } }
  }
  try {
    const v = g.process?.env?.[name]
    if (v) return v
  } catch {
    // process.env may be a guarded proxy.
  }
  try {
    return g.Deno?.env?.get(name) || undefined
  } catch {
    // Deno without --allow-env.
    return undefined
  }
}

function isEdgeRuntime(): boolean {
  const g = globalThis as { navigator?: { userAgent?: string }; EdgeRuntime?: unknown }
  return g.navigator?.userAgent === 'Cloudflare-Workers' || typeof g.EdgeRuntime === 'string'
}

function utf8Length(s: string): number {
  let n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x80) n += 1
    else if (c < 0x800) n += 2
    else if (c >= 0xd800 && c <= 0xdbff) {
      n += 4
      i++
    } else n += 3
  }
  return n
}

// setImmediate where it exists (Node, Bun, Deno), else a zero timeout.
const nextTask: (fn: () => void) => void =
  typeof (globalThis as { setImmediate?: unknown }).setImmediate === 'function'
    ? (fn) => {
        const t = (globalThis as unknown as { setImmediate: (f: () => void) => { unref?: () => void } }).setImmediate(fn)
        t.unref?.()
      }
    : (fn) => {
        setTimeout(fn, 0)
      }

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms) as { unref?: () => void }
    t.unref?.()
  })

interface Deferred {
  base: Context
  call?: CallRecord
  make?: () => CallRecord
  /** When it was recorded; the event's ts unless the record names one. */
  ms: number
  dev: Record<string, string> | undefined
}

export class Plevsy implements CallSink {
  private readonly transport: TransportOptions | undefined
  private readonly release: string | undefined
  private readonly defaults: Defaults
  private readonly hasher: UserHasher | undefined
  private readonly queue: BoundedQueue<Pending>
  private readonly uses: UseAggregator
  private readonly ctx: ContextManager
  private readonly maxBatch: number
  private readonly maxBatchBytes: number
  private readonly flushIntervalMs: number
  private readonly retryBaseMs: number
  private readonly retryMaxMs: number
  private readonly onError: ((e: PlevsyError) => void) | undefined
  private readonly log: ((m: string) => void) | undefined

  private devBlock: Record<string, string> | undefined
  private deferred: Deferred[] = []
  private deferredScheduled = false
  private timer: ReturnType<typeof setInterval> | undefined
  private draining: Promise<void> | undefined
  private batchCap: number
  private closed = false
  private reported = new Set<string>()
  private readonly counters: Stats = { queued: 0, sent: 0, rejected: 0, dropped: 0, overflowed: 0, retries: 0 }

  constructor(config: PlevsyConfig = {}) {
    this.onError = config.onError
    this.log =
      typeof config.debug === 'function'
        ? config.debug
        : config.debug
          ? (m: string) => console.debug(`[plevsy] ${m}`)
          : undefined

    const endpoint = config.endpoint ?? env('PLEVSY_ENDPOINT')
    const ingestKey = config.ingestKey ?? env('PLEVSY_INGEST_KEY')
    const f = config.fetch ?? (globalThis.fetch?.bind(globalThis) as typeof fetch | undefined)
    if (endpoint && ingestKey && f) {
      this.transport = {
        endpoint,
        ingestKey,
        timeoutMs: config.requestTimeoutMs ?? 10_000,
        fetch: f,
      }
    } else {
      const missing = [!endpoint && 'endpoint (PLEVSY_ENDPOINT)', !ingestKey && 'ingestKey (PLEVSY_INGEST_KEY)', !f && 'fetch']
        .filter(Boolean)
        .join(', ')
      this.reportOnce('config', { code: 'config', message: `Plevsy is disabled: missing ${missing}. Nothing will be sent.` })
    }

    this.release = str(config.release ?? env('PLEVSY_RELEASE'), 64)
    this.defaults = config.defaults ?? {}
    const salt = config.userSalt ?? env('PLEVSY_USER_SALT')
    this.hasher = salt ? new UserHasher(salt) : undefined
    this.maxBatch = Math.max(1, Math.min(MAX_BATCH, config.maxBatch ?? 500))
    this.batchCap = this.maxBatch
    this.maxBatchBytes = Math.max(1024, Math.min(MAX_BODY_BYTES, config.maxBatchBytes ?? MAX_BODY_BYTES - 4096))
    this.queue = new BoundedQueue(Math.max(1, config.maxQueue ?? 10_000))
    this.uses = new UseAggregator(Math.max(1, config.maxUseKeys ?? 10_000))
    this.ctx = new ContextManager(config.asyncLocalStorage)
    this.flushIntervalMs = config.flushIntervalMs ?? (isEdgeRuntime() ? 0 : 2000)
    this.retryBaseMs = config.retryBaseMs ?? 500
    this.retryMaxMs = config.retryMaxMs ?? 30_000

    if (config.exitHooks) this.installExitHooks()
  }

  // ---- attribution ------------------------------------------------------

  /** Runs fn with ctx merged over the current context. The scope is also passed to fn. */
  withContext<R>(ctx: Context, fn: (scope: PlevsyScope) => R): R {
    // Errors thrown here are fn's own and belong to the application.
    return this.ctx.run(ctx ?? {}, (s) => fn(this.scopeHandle(s)))
  }

  /** Merges into the current withContext() scope, or into the process-wide context outside one. */
  setContext(ctx: Context): void {
    try {
      this.ctx.set(ctx)
    } catch (err) {
      this.internal(err)
    }
  }

  getContext(): Context {
    return this.ctx.current()
  }

  /** Whether withContext() scopes follow async calls in this runtime. */
  get contextPropagates(): boolean {
    return this.ctx.propagates
  }

  /** Sets the dev block sent with every call from here on; null clears it. */
  dev(block: DevBlock | null): void {
    this.devBlock = block ? wireDev(block) : undefined
  }

  // ---- recording ----------------------------------------------------------

  /**
   * Records one call. On the call path this only takes the time, the context
   * and a shallow copy of `call`; the event is built, and its id assigned, on
   * the next task — or by flush()/shutdown(), which take pending records
   * first. Either way the id is fixed before the event is first sent.
   */
  recordCall(call: CallRecord): void {
    this.recordIn(this.ctx.current(), call)
  }

  private recordIn(base: Context, call: CallRecord): void {
    try {
      if (!this.transport || this.closed) return
      const snap: CallRecord = {
        ...call, usage: { ...call.usage }, request: call.request && { ...call.request }, tags: call.tags && { ...call.tags }, dev: call.dev && { ...call.dev },
      }
      this.defer({ base, call: snap, ms: Date.now(), dev: this.devBlock })
    } catch (err) {
      this.internal(err)
    }
  }

  recordUse(use: UseRecord): void {
    this.recordUseIn(this.ctx.current(), use)
  }

  /**
   * For the provider wrappers: `make` builds the record after the current
   * task, so the response reaches the application first.
   */
  recordCallDeferred(make: () => CallRecord): void {
    this.deferMake(this.ctx.current(), make)
  }

  private deferMake(base: Context, make: () => CallRecord): void {
    if (!this.transport || this.closed) return
    this.defer({ base, make, ms: Date.now(), dev: this.devBlock })
  }

  private defer(d: Deferred): void {
    this.deferred.push(d)
    if (!this.deferredScheduled) {
      this.deferredScheduled = true
      nextTask(() => this.runDeferred())
    }
  }

  private runDeferred(): void {
    this.deferredScheduled = false
    const items = this.deferred
    if (items.length === 0) return
    this.deferred = []
    for (const d of items) this.build(d)
  }

  private build(d: Deferred): void {
    try {
      const call = d.call ?? d.make!()
      const c = mergeContext(d.base, call)
      const given = call.ts instanceof Date ? call.ts.getTime() : NaN
      const ms = Number.isFinite(given) ? given : d.ms
      if (call.eventId !== undefined && !isUuidV7(call.eventId)) {
        this.counters.dropped++
        this.report({ code: 'event_id_invalid', message: `eventId must be a UUID v7 (lower case); the call was not sent.`, eventId: String(call.eventId) })
        return
      }
      const e: PendingCall = {
        kind: 'llm_call',
        id: call.eventId ?? uuidv7(ms),
        ts: ms,
        provider: provider(call.provider),
        model: str(call.model, 128) ?? 'unknown',
        usage: wireUsage(call.usage),
        attr: this.attr(c, true),
      }
      const request = wireRequest(call.request)
      if (request) e.request = request
      const userId = this.userId(c.userId)
      if (userId) e.userId = userId
      const tags = c.tags && wireTags(c.tags)
      if (tags) e.tags = tags
      const dev = call.dev ? wireDev(call.dev) : d.dev
      if (dev) e.dev = dev
      const release = str(call.release, 64) ?? this.release
      if (release) e.release = release
      this.enqueue(e)
    } catch (err) {
      this.internal(err)
    }
  }

  private recordUseIn(base: Context, use: UseRecord): void {
    try {
      if (!this.transport || this.closed) return
      const c = mergeContext(
        { feature: base.feature, module: base.module, team: base.team, service: base.service, customerId: base.customerId, userId: base.userId, tags: base.tags },
        use,
      )
      const attr = this.attr(c, false)
      if (!attr.feature?.trim() && !attr.module?.trim()) {
        this.report({ code: 'use_invalid', message: 'recordUse() needs a feature or a module; the use was not counted.' })
        return
      }
      const n = use.count ?? 1
      if (!Number.isInteger(n) || n < 1) {
        this.report({ code: 'use_invalid', message: `recordUse() count must be a positive integer, got ${String(n)}; the use was not counted.` })
        return
      }
      const u: UseInput = { attr, count: n }
      const userId = this.userId(c.userId)
      if (userId) u.userId = userId
      const action = str(use.action, 64)
      if (action) u.action = action
      if (this.release) u.release = this.release
      const tags = c.tags && wireTags(c.tags)
      if (tags) u.tags = tags
      if (!this.uses.add(u, Date.now())) {
        this.counters.overflowed += n
        this.reportOnce('use_keys', { code: 'queue_overflow', message: 'Too many distinct use combinations this minute (maxUseKeys); further new combinations are not counted until the next flush.' })
        return
      }
      this.startTimer()
    } catch (err) {
      this.internal(err)
    }
  }

  private attr(c: Context, isCall: boolean): WireAttr {
    const a: WireAttr = {}
    const feature = str(c.feature ?? this.defaults.feature)
    const module = str(c.module ?? this.defaults.module)
    const team = str(c.team ?? this.defaults.team)
    const service = str(c.service ?? this.defaults.service)
    const customer = str(c.customerId)
    if (feature) a.feature = feature
    if (module) a.module = module
    if (team) a.team = team
    if (service) a.service = service
    if (customer) a.customer_id = customer
    if (isCall) {
      const session = str(c.sessionId)
      const trace = str(c.traceId)
      if (session) a.session_id = session
      if (trace) a.trace_id = trace
    }
    return a
  }

  private userId(id: string | undefined): string | undefined {
    if (id === undefined || id === null || id === '') return undefined
    if (!this.hasher) {
      this.reportOnce('salt', {
        code: 'salt_missing',
        message:
          'A userId was given but no salt is configured, so it was dropped: unsalted hashes of user ids can be reversed. ' +
          'Set `userSalt` in createPlevsy() or the PLEVSY_USER_SALT environment variable.',
      })
      return undefined
    }
    return String(id)
  }

  private enqueue(e: Pending): void {
    const dropped = this.queue.push(e)
    this.counters.queued++
    if (dropped) {
      this.counters.overflowed++
      this.reportOnce('overflow', { code: 'queue_overflow', message: 'The event queue is full (maxQueue); the oldest events are being dropped. See stats().overflowed.' })
    }
    this.startTimer()
    if (this.queue.size >= this.batchCap && this.flushIntervalMs > 0 && !this.draining) {
      const t = setTimeout(() => void this.drainSafe(), 0) as { unref?: () => void }
      t.unref?.()
    }
  }

  // ---- delivery -----------------------------------------------------------

  private startTimer(): void {
    if (this.timer || this.flushIntervalMs <= 0 || this.closed) return
    this.timer = setInterval(() => {
      this.sealUses(false)
      if (this.queue.size > 0 && !this.draining) void this.drainSafe()
    }, this.flushIntervalMs)
    ;(this.timer as { unref?: () => void }).unref?.()
  }

  private sealUses(all: boolean): void {
    const now = Date.now()
    const sealed = this.uses.seal(all ? Infinity : now - (now % 60_000))
    for (const u of sealed) this.enqueue(u)
  }

  /** Sends everything queued, including the uses of the minute still open. */
  async flush(): Promise<void> {
    try {
      this.runDeferred()
      this.sealUses(true)
      await this.drainSafe()
    } catch (err) {
      this.internal(err)
    }
  }

  /**
   * Flushes with a deadline, then stops. Events still unsent at the deadline
   * are dropped and reported, and their ids returned.
   */
  async shutdown(opts: { timeoutMs?: number } = {}): Promise<ShutdownResult> {
    const result: ShutdownResult = { unsent: [] }
    if (this.closed) return result
    try {
      this.runDeferred()
      this.sealUses(true)
      this.closed = true
      if (this.timer) clearInterval(this.timer)
      this.timer = undefined
      const deadline = Date.now() + (opts.timeoutMs ?? 5000)
      await this.drainSafe(deadline)
      const left = this.queue.size
      if (left > 0) {
        for (const e of this.queue.take(left)) result.unsent.push(e.id)
        this.counters.dropped += left
        this.report({ code: 'dropped', message: `Shutdown deadline reached with ${left} events unsent; they were dropped.`, count: left })
      }
    } catch (err) {
      this.internal(err)
    }
    return result
  }

  stats(): Stats {
    return { ...this.counters }
  }

  private drainSafe(deadline?: number): Promise<void> {
    if (!this.transport) return Promise.resolve()
    const run = async () => {
      // Wait for a pass already running, then make our own: events queued
      // after it started must be sent before flush() returns.
      while (this.draining) await this.draining.catch(() => undefined)
      const p = this.drain(deadline).catch((err) => this.internal(err))
      this.draining = p
      try {
        await p
      } finally {
        if (this.draining === p) this.draining = undefined
      }
    }
    return run()
  }

  private async drain(deadline?: number): Promise<void> {
    const t = this.transport!
    while (this.queue.size > 0) {
      const batch = await this.nextBatch()
      if (!batch) continue
      const { items, body } = batch

      let attempt = 0
      for (;;) {
        attempt++
        const outcome = await send(t, body, items.length)
        if (outcome.type === 'ok') {
          this.batchCap = this.maxBatch
          this.counters.sent += outcome.accepted
          for (const r of outcome.rejected) {
            const e = items[r.index]
            this.counters.rejected++
            this.report({
              code: 'rejected',
              message: `The hub rejected event ${r.index}${e ? ` (${e.kind} ${e.id})` : ''}: ${r.reason}`,
              eventIndex: r.index,
              eventId: e?.id,
              kind: e?.kind,
              reason: r.reason,
            })
          }
          this.log?.(`sent ${items.length} events, ${outcome.accepted} accepted`)
          break
        }
        if (outcome.type === 'too_large') {
          if (items.length > 1) {
            this.batchCap = Math.max(1, Math.ceil(items.length / 2))
            this.requeue(items)
          } else {
            this.drop(items, `The hub refused a single event as too large (413).`, 413)
          }
          break
        }
        if (outcome.type === 'fatal') {
          this.drop(items, `Events were not accepted and will not be retried: ${outcome.message}`, outcome.status)
          break
        }
        // Retryable.
        const wait = backoffMs(attempt, this.retryBaseMs, this.retryMaxMs, outcome.retryAfterMs)
        const outOfTime = deadline !== undefined && Date.now() + wait > deadline
        if (attempt >= MAX_RETRIES || outOfTime) {
          this.requeue(items)
          this.report({ code: outcome.status ? 'http' : 'network', message: `${outcome.message}; ${items.length} events kept for the next flush.`, httpStatus: outcome.status, count: items.length, cause: outcome.cause })
          return
        }
        this.counters.retries++
        this.report({ code: outcome.status ? 'http' : 'network', message: `${outcome.message}; retrying in ${wait} ms.`, httpStatus: outcome.status, count: items.length, retryInMs: wait, cause: outcome.cause })
        await sleep(wait)
      }
    }
  }

  private async nextBatch(): Promise<{ items: Pending[]; body: string } | undefined> {
    const taken = this.queue.take(this.batchCap)
    const items: Pending[] = []
    const parts: string[] = []
    let bytes = ENVELOPE_BYTES
    for (let i = 0; i < taken.length; i++) {
      const e = taken[i]!
      const hash = e.userId && this.hasher ? await this.hasher.hash(e.userId) : undefined
      const json = JSON.stringify(toWire(e, hash, SDK))
      const size = utf8Length(json) + (parts.length ? 1 : 0)
      if (bytes + size > this.maxBatchBytes) {
        if (parts.length === 0) {
          this.drop([e], `An event of ${size} bytes exceeds the request limit and was dropped.`)
          continue
        }
        this.requeue(taken.slice(i))
        break
      }
      bytes += size
      parts.push(json)
      items.push(e)
    }
    if (items.length === 0) return undefined
    return { items, body: `{"schema":"${SCHEMA}","events":[${parts.join(',')}]}` }
  }

  private requeue(items: Pending[]): void {
    const lost = this.queue.unshiftAll(items)
    if (lost > 0) {
      this.counters.overflowed += lost
      this.reportOnce('overflow', { code: 'queue_overflow', message: 'The event queue is full (maxQueue); the oldest events are being dropped. See stats().overflowed.' })
    }
  }

  private drop(items: Pending[], message: string, status?: number): void {
    this.counters.dropped += items.length
    this.report({ code: status ? 'http' : 'dropped', message, httpStatus: status, count: items.length })
  }

  // ---- reporting ------------------------------------------------------------

  private report(e: PlevsyError): void {
    this.log?.(`${e.code}: ${e.message}`)
    if (!this.onError) return
    try {
      this.onError(e)
    } catch {
      // A throwing handler must not break delivery.
    }
  }

  private reportOnce(key: string, e: PlevsyError): void {
    if (this.reported.has(key)) return
    this.reported.add(key)
    this.report(e)
  }

  private internal(err: unknown): void {
    this.report({ code: 'internal', message: `Internal SDK error: ${(err as Error)?.message ?? String(err)}`, cause: err })
  }

  private scopeHandle(s: Scope): PlevsyScope {
    return {
      get context() {
        return s.ctx
      },
      getContext: () => s.ctx,
      recordCall: (call) => this.recordIn(s.ctx, call),
      recordCallDeferred: (make) => this.deferMake(s.ctx, make),
      recordUse: (use) => this.recordUseIn(s.ctx, use),
    }
  }

  private installExitHooks(): void {
    const proc = (globalThis as { process?: NodeLikeProcess }).process
    if (!proc?.once) return
    proc.once('beforeExit', () => void this.shutdown())
    for (const sig of ['SIGTERM', 'SIGINT'] as const) {
      const handler = () => {
        void this.shutdown().finally(() => {
          // We were the only listener: restore the default of exiting.
          if ((proc.listenerCount?.(sig) ?? 0) === 0) proc.kill?.(proc.pid!, sig)
        })
      }
      proc.once(sig, handler)
    }
  }
}

interface NodeLikeProcess {
  once(event: string, fn: () => void): void
  listenerCount?(event: string): number
  kill?(pid: number, sig: string): void
  pid?: number
}

export function createPlevsy(config?: PlevsyConfig): Plevsy {
  return new Plevsy(config)
}
