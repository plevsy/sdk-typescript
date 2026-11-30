// Attribution context. Where AsyncLocalStorage exists (Node 20.16+, Bun, Deno,
// Workers with nodejs_compat, Vercel Edge), withContext() scopes follow the
// async call tree, so concurrent requests never see each other's context.
// Where it does not, a scope is still available as an explicit argument, and
// the implicit context is only the process-wide one set with setContext().

import type { AsyncLocalStorageClass, AsyncLocalStorageLike, Context } from './types.js'

export interface Scope {
  ctx: Context
}

function findAls(): AsyncLocalStorageClass | undefined {
  const g = globalThis as {
    AsyncLocalStorage?: AsyncLocalStorageClass
    process?: { getBuiltinModule?: (id: string) => { AsyncLocalStorage?: AsyncLocalStorageClass } | undefined }
  }
  if (typeof g.AsyncLocalStorage === 'function') return g.AsyncLocalStorage
  try {
    const mod = g.process?.getBuiltinModule?.('node:async_hooks')
    if (mod && typeof mod.AsyncLocalStorage === 'function') return mod.AsyncLocalStorage
  } catch {
    // Not available in this runtime.
  }
  return undefined
}

export function mergeContext(base: Context, over: Context | undefined): Context {
  if (!over) return base
  const out: Context = { ...base }
  for (const k of Object.keys(over) as (keyof Context)[]) {
    const v = over[k]
    if (v === undefined) continue
    if (k === 'tags') {
      out.tags = { ...base.tags, ...(v as Record<string, string>) }
    } else {
      ;(out as Record<string, unknown>)[k] = v
    }
  }
  return out
}

export class ContextManager {
  private global: Context = {}
  private readonly als: AsyncLocalStorageLike<Scope> | undefined

  constructor(alsClass?: AsyncLocalStorageClass | null) {
    const Als = alsClass === null ? undefined : (alsClass ?? findAls())
    this.als = Als ? new Als<Scope>() : undefined
  }

  get propagates(): boolean {
    return this.als !== undefined
  }

  current(): Context {
    const scope = this.als?.getStore()
    return scope ? scope.ctx : this.global
  }

  run<R>(ctx: Context, fn: (scope: Scope) => R): R {
    const scope: Scope = { ctx: mergeContext(this.current(), ctx) }
    return this.als ? this.als.run(scope, () => fn(scope)) : fn(scope)
  }

  /**
   * Inside a withContext() scope, merges into that scope (and whatever it
   * starts from then on). Outside any scope, merges into the process-wide
   * context every scope starts from.
   */
  set(ctx: Context): void {
    const scope = this.als?.getStore()
    if (scope) scope.ctx = mergeContext(scope.ctx, ctx)
    else this.global = mergeContext(this.global, ctx)
  }
}
