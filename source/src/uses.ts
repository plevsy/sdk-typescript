// Uses are added up in memory: one bucket per minute per combination of the
// attributes a use carries. A bucket becomes a `use` event when its minute is
// sealed — on the flush after the minute closes, or on flush()/shutdown() for
// the minute still open. The event id is fixed at sealing, so a retried record
// is the same record. Uses for a minute sealed early are counted in a fresh
// bucket; the hub adds two records for the same minute together.

import { minuteStart, type PendingUse, type WireAttr } from './event.js'
import { uuidv7 } from './uuidv7.js'

export const MAX_COUNT = 1_000_000_000
const SEP = '\u0000'

export interface UseInput {
  attr: WireAttr
  userId?: string
  action?: string
  release?: string
  tags?: Record<string, string>
  count: number
}

interface Bucket {
  minute: number
  input: UseInput
}

export class UseAggregator {
  private buckets = new Map<string, Bucket>()

  constructor(private readonly maxKeys: number) {}

  get size(): number {
    return this.buckets.size
  }

  /** Returns false when the bucket limit is reached and the use was not counted. */
  add(u: UseInput, nowMs: number): boolean {
    const minute = nowMs - (nowMs % 60_000)
    const a = u.attr
    let key =
      minute + SEP + (a.feature ?? '') + SEP + (a.module ?? '') + SEP + (a.team ?? '') + SEP +
      (a.service ?? '') + SEP + (a.customer_id ?? '') + SEP + (u.userId ?? '') + SEP +
      (u.action ?? '') + SEP + (u.release ?? '')
    if (u.tags) {
      for (const k of Object.keys(u.tags).sort()) key += SEP + k + '=' + u.tags[k]
    }
    const b = this.buckets.get(key)
    if (b) {
      b.input.count += u.count
      return true
    }
    if (this.buckets.size >= this.maxKeys) return false
    this.buckets.set(key, { minute, input: { ...u } })
    return true
  }

  /** Seals every bucket whose minute started before `beforeMs` (all, if omitted). */
  seal(beforeMs = Infinity): PendingUse[] {
    const out: PendingUse[] = []
    for (const [key, b] of this.buckets) {
      if (b.minute >= beforeMs) continue
      this.buckets.delete(key)
      const ts = minuteStart(b.minute)
      let remaining = b.input.count
      while (remaining > 0) {
        const n = Math.min(remaining, MAX_COUNT)
        remaining -= n
        const e: PendingUse = {
          kind: 'use',
          id: uuidv7(),
          ts,
          count: n,
          attr: b.input.attr,
        }
        if (b.input.userId) e.userId = b.input.userId
        if (b.input.action) e.action = b.input.action
        if (b.input.release) e.release = b.input.release
        if (b.input.tags) e.tags = b.input.tags
        out.push(e)
      }
    }
    return out
  }
}
