// A bounded FIFO. When full, pushing drops the oldest entry and returns it so
// the caller can count it. Backed by a ring buffer: push and shift are O(1).

export class BoundedQueue<T> {
  private buf: (T | undefined)[]
  private head = 0
  private len = 0

  constructor(readonly capacity: number) {
    if (!(capacity >= 1)) throw new RangeError('capacity must be at least 1')
    this.buf = new Array(capacity)
  }

  get size(): number {
    return this.len
  }

  /** Appends; returns the entry dropped to make room, if any. */
  push(item: T): T | undefined {
    let dropped: T | undefined
    if (this.len === this.capacity) {
      dropped = this.shift()
    }
    this.buf[(this.head + this.len) % this.capacity] = item
    this.len++
    return dropped
  }

  shift(): T | undefined {
    if (this.len === 0) return undefined
    const item = this.buf[this.head]
    this.buf[this.head] = undefined
    this.head = (this.head + 1) % this.capacity
    this.len--
    return item
  }

  /**
   * Puts items back at the front, in order, for a batch that must be sent
   * again. Returns how many were dropped because newer entries filled the room.
   */
  unshiftAll(items: T[]): number {
    let dropped = 0
    for (let i = items.length - 1; i >= 0; i--) {
      if (this.len === this.capacity) {
        // Full of newer events: the older ones being returned are the ones to lose.
        dropped += i + 1
        break
      }
      this.head = (this.head - 1 + this.capacity) % this.capacity
      this.buf[this.head] = items[i]
      this.len++
    }
    return dropped
  }

  take(n: number): T[] {
    const out: T[] = []
    while (out.length < n && this.len > 0) out.push(this.shift()!)
    return out
  }
}
