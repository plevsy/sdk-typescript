// What the provider wrappers share: a Proxy that intercepts chosen methods and
// leaves everything else untouched, observation of a call's result that keeps
// the provider SDK's own promise type (and its withResponse()/asResponse()),
// and stream instrumentation that reads usage as chunks pass through.
//
// Nothing here may throw into the application or change what it receives,
// apart from the one documented case (the OpenAI usage chunk).

import type { CallRecord, CallSink, Context, Provider, RequestInfo, Usage } from '../types.js'

const WRAPPED = Symbol.for('plevsy.wrapped')

/** A sink that can also say what the context was when the call was made. */
export interface Sink extends CallSink {
  getContext?(): Context
  /**
   * Builds and records the call after the current task, so the application
   * gets its response first. `make` runs later; it must not throw.
   */
  recordCallDeferred?(make: () => CallRecord): void
}

/** On the response path: one closure and a push. The record is built later. */
function deliver(sink: Sink, make: () => CallRecord): void {
  if (sink.recordCallDeferred) sink.recordCallDeferred(make)
  else sink.recordCall(make())
}

type Lazy<T> = T | (() => T)
const force = <T>(v: Lazy<T>): T => (typeof v === 'function' ? (v as () => T)() : v)

/** Intercepts a method: gets the original, the object it belongs to, the args, and the proxy. */
export type Handler = (orig: (...a: unknown[]) => unknown, self: object, args: unknown[], proxy: object) => unknown

/**
 * A spec maps property names to: a nested spec (wrap that object too), a
 * Handler, `'self'` (a helper that must run with `this` = the proxy so the
 * calls it makes internally are seen, e.g. messages.stream()), or `'client'`
 * (returns a new client, e.g. withOptions(), which is wrapped in turn).
 */
export interface Spec {
  [prop: string]: Spec | Handler | 'self' | 'client'
}

export function isWrapped(o: unknown): boolean {
  return typeof o === 'object' && o !== null && (o as Record<symbol, unknown>)[WRAPPED] === true
}

export function wrapClient<T extends object>(client: T, spec: Spec, rewrap: (c: object) => object): T {
  if (isWrapped(client)) return client
  const root: { proxy?: object } = {}
  const proxy = wrapObject(client, spec, root, rewrap)
  root.proxy = proxy
  return proxy
}

function wrapObject<T extends object>(target: T, spec: Spec, root: { proxy?: object }, rewrap: (c: object) => object): T {
  const cache = new Map<PropertyKey, { src: unknown; out: unknown }>()
  const proxy: T = new Proxy(target, {
    get(t, p) {
      if (p === WRAPPED) return true
      // Resources reach the client through `_client`; handing them the proxy
      // makes helper methods that call back through it visible to us.
      if (p === '_client' && root.proxy && proxy !== root.proxy) return root.proxy
      const v = Reflect.get(t, p, t)
      const hit = cache.get(p)
      if (hit && hit.src === v) return hit.out
      const s = typeof p === 'string' && Object.prototype.hasOwnProperty.call(spec, p) ? spec[p] : undefined
      let out: unknown = v
      if (typeof v === 'function') {
        const fn = v as (...a: unknown[]) => unknown
        if (typeof s === 'function') {
          out = (...args: unknown[]) => s(fn, t, args, proxy)
        } else if (s === 'self') {
          out = (...args: unknown[]) => fn.apply(proxy, args)
        } else if (s === 'client') {
          out = (...args: unknown[]) => {
            const r = fn.apply(t, args)
            return r && typeof r === 'object' ? rewrap(r) : r
          }
        } else {
          // Bound to the real object: SDK classes keep private state that a
          // Proxy receiver cannot reach.
          out = fn.bind(t)
        }
      } else if (s && typeof s === 'object' && v && typeof v === 'object') {
        out = wrapObject(v as object, s, root, rewrap)
      }
      cache.set(p, { src: v, out })
      return out
    },
  })
  return proxy
}


/** Runs fn and swallows anything it throws: instrumentation must never break a call. */
export function safely(fn: () => void): void {
  try {
    fn()
  } catch {
    // Never surface into the application's call path.
  }
}

export interface Observer<T> {
  /** Called with the parsed result; returns what the application receives. */
  value(v: T): T
  error(e: unknown): void
}

/**
 * Observes a provider call's result.
 *
 * A Stainless APIPromise (Anthropic, OpenAI) is returned as it is: the
 * observer is attached beside its lazy parse step rather than chained after
 * it, so the application's await gains no extra step and withResponse() and
 * asResponse() are untouched. The side branch is attached before anything
 * else can await the parsed value, so it runs first — which is what lets a
 * stream be instrumented in place before the application reads from it. On
 * this path `value` must not replace the result.
 *
 * Any other promise is chained normally, and `value` may replace the result.
 */
export function observe<T>(result: unknown, obs: Observer<T>): unknown {
  // One call, one event, however many ways the result is awaited.
  let settled = false
  const guarded = (v: T): T => {
    if (settled) return v
    settled = true
    try {
      return obs.value(v)
    } catch {
      return v
    }
  }
  const failed = (e: unknown) => {
    if (settled) return
    settled = true
    safely(() => obs.error(e))
  }

  const api = result as {
    parseResponse?: (client: unknown, props: unknown) => unknown
    responsePromise?: Promise<unknown>
    _thenUnwrap?: unknown
    then?: unknown
  }
  if (
    api &&
    typeof api._thenUnwrap === 'function' &&
    typeof api.parseResponse === 'function' &&
    api.responsePromise &&
    typeof api.responsePromise.then === 'function'
  ) {
    const parse = api.parseResponse
    api.parseResponse = function (this: unknown, client: unknown, props: unknown) {
      const parsed = parse.call(this, client, props)
      if (parsed && typeof (parsed as Promise<T>).then === 'function') {
        ;(parsed as Promise<T>).then(guarded, failed)
      } else {
        guarded(parsed as T)
      }
      return parsed
    }
    // Helpers such as parse() derive a new promise with _thenUnwrap(), and
    // some SDK versions build that from the original parse function rather
    // than from parseResponse. See the value on its way through either way.
    const thenUnwrap = api._thenUnwrap as (f: (v: T, props: unknown) => unknown) => unknown
    ;(api as { _thenUnwrap: unknown })._thenUnwrap = function (this: unknown, transform: (v: T, props: unknown) => unknown) {
      return thenUnwrap.call(this, (v: T, props: unknown) => transform(guarded(v), props))
    }
    api.responsePromise.then(undefined, failed)
    return result
  }
  if (api && typeof api.then === 'function') {
    return (result as Promise<T>).then(guarded, (e) => {
      failed(e)
      throw e
    })
  }
  return guarded(result as T)
}

export interface StreamObserver<C> {
  /** Sees each chunk; returning false hides it from the application. */
  chunk(c: C): boolean | void
  end(): void
  error(e: unknown): void
  /** The application stopped reading before the stream ended. */
  abandoned(): void
}

async function* observeIterator<C>(src: AsyncIterator<C>, obs: StreamObserver<C>): AsyncGenerator<C> {
  let settled = false
  try {
    for (;;) {
      const r = await src.next()
      if (r.done) break
      let keep: boolean | void = true
      try {
        keep = obs.chunk(r.value)
      } catch {
        keep = true
      }
      if (keep !== false) yield r.value
    }
    settled = true
    safely(() => obs.end())
  } catch (e) {
    settled = true
    safely(() => obs.error(e))
    throw e
  } finally {
    if (!settled) {
      safely(() => obs.abandoned())
      await src.return?.()
    }
  }
}

/**
 * Instruments a stream in place when it is a Stainless Stream (its `iterator`
 * backs for-await, tee() and toReadableStream() alike), or returns a wrapping
 * async generator for a plain async iterable (Google).
 */
export function observeStream<S extends object, C>(stream: S, obs: StreamObserver<C>): S {
  const s = stream as { iterator?: () => AsyncIterator<C> } & Partial<AsyncIterable<C>>
  if (typeof s.iterator === 'function') {
    const orig = s.iterator
    s.iterator = function (this: unknown) {
      return observeIterator(orig.call(this), obs)
    }
    return stream
  }
  if (typeof s[Symbol.asyncIterator] === 'function') {
    return observeIterator(s[Symbol.asyncIterator]!(), obs) as unknown as S
  }
  return stream
}

/** Status, and the most specific code the error carries. */
export function errorInfo(err: unknown): { errorCode: string; httpStatus?: number } {
  const e = (err ?? {}) as {
    status?: unknown
    code?: unknown
    type?: unknown
    name?: unknown
    message?: unknown
    error?: { type?: unknown; code?: unknown; error?: { type?: unknown } }
  }
  const httpStatus = typeof e.status === 'number' ? e.status : undefined
  const name = typeof e.name === 'string' ? e.name : ''
  let code: unknown =
    e.error?.error?.type ?? // Anthropic: { type: 'error', error: { type } }
    (typeof e.code === 'string' ? e.code : undefined) ?? // OpenAI
    (typeof e.type === 'string' ? e.type : undefined) ??
    e.error?.type ??
    e.error?.code
  if (!code && typeof e.message === 'string') {
    // Google: the body is in the message, e.g. "status": "RESOURCE_EXHAUSTED".
    code = /"status"\s*:\s*"([A-Z_]+)"/.exec(e.message)?.[1]
  }
  if (!code) {
    if (/Timeout/i.test(name)) code = 'timeout'
    else if (/Abort/i.test(name)) code = 'aborted'
    else if (/Connection/i.test(name)) code = 'connection_error'
    else code = httpStatus ? `http_${httpStatus}` : name || 'error'
  }
  return { errorCode: String(code), httpStatus }
}

export interface CallBase {
  provider: Provider
  endpoint: string
  streaming: boolean
  requestedModel: string
  context: Context | undefined
  /** Wall clock at the start: the event's ts, and the base of its latency (sent in whole ms). */
  startedAt: number
}

export function begin(sink: Sink, provider: Provider, endpoint: string, streaming: boolean, model: unknown): CallBase {
  let context: Context | undefined
  safely(() => {
    context = sink.getContext?.()
  })
  return {
    provider,
    endpoint,
    streaming,
    requestedModel: typeof model === 'string' ? model : 'unknown',
    context,
    startedAt: Date.now(),
  }
}

/**
 * Records a completed call. Only the latency is taken now; usage mapping and
 * the record itself are built after the response has reached the application.
 */
export function emitOk(sink: Sink, b: CallBase, model: string | undefined, usage: Lazy<Usage>, extra?: Lazy<Partial<RequestInfo>>): void {
  const latencyMs = Date.now() - b.startedAt
  safely(() =>
    deliver(sink, () => ({
      ...b.context,
      provider: b.provider,
      model: model || b.requestedModel,
      usage: force(usage),
      ts: new Date(b.startedAt),
      request: {
        endpoint: b.endpoint,
        streaming: b.streaming,
        latencyMs,
        status: 'ok',
        ...(extra && force(extra)),
      },
    })),
  )
}

export function emitError(sink: Sink, b: CallBase, err: unknown, model?: string, usage?: Lazy<Usage | undefined>, extra?: Lazy<Partial<RequestInfo>>): void {
  const latencyMs = Date.now() - b.startedAt
  safely(() =>
    deliver(sink, () => {
      const info = errorInfo(err)
      return {
        ...b.context,
        provider: b.provider,
        model: model || b.requestedModel,
        usage: (usage && force(usage)) ?? { inputTokens: 0, outputTokens: 0 },
        ts: new Date(b.startedAt),
        request: {
          endpoint: b.endpoint,
          streaming: b.streaming,
          latencyMs,
          status: 'error',
          errorCode: info.errorCode,
          httpStatus: info.httpStatus,
          ...(extra && force(extra)),
        },
      }
    }),
  )
}

export function nonNeg(n: unknown): number | undefined {
  return typeof n === 'number' && Number.isFinite(n) ? Math.max(0, n) : undefined
}
