// UUID v7 (RFC 9562): 48 bits of Unix milliseconds, then randomness. Ids made
// in the same millisecond use rand_a as a counter so they sort in creation
// order, which keeps a batch's ids monotonic.
//
// This runs on the application's call path, so it avoids allocation: random
// bytes come from a pooled buffer and the string is built from lookup tables.

const HEX: string[] = []
for (let i = 0; i < 256; i++) HEX.push((i + 0x100).toString(16).slice(1))

const POOL_SIZE = 8 * 1024
const pool = new Uint8Array(POOL_SIZE)
let poolPos = POOL_SIZE

let lastMs = -1
let counter = 0

export function uuidv7(now: number = Date.now()): string {
  if (poolPos + 10 > POOL_SIZE) {
    crypto.getRandomValues(pool)
    poolPos = 0
  }
  const p = poolPos
  poolPos += 10

  let ms = now
  if (ms <= lastMs) {
    ms = lastMs
    counter++
    if (counter > 0xfff) {
      // Counter exhausted within one millisecond: borrow the next one.
      ms = ++lastMs
      counter = pool[p]! & 0x7f
    }
  } else {
    lastMs = ms
    // Start low in the range so the counter has room to grow.
    counter = pool[p]! & 0x7f
  }

  const hi = Math.floor(ms / 0x1000000) // top 24 of the 48 bits
  const lo = ms % 0x1000000 // bottom 24
  return (
    HEX[(hi >>> 16) & 0xff]! + HEX[(hi >>> 8) & 0xff]! + HEX[hi & 0xff]! + HEX[(lo >>> 16) & 0xff]! + '-' +
    HEX[(lo >>> 8) & 0xff]! + HEX[lo & 0xff]! + '-' +
    HEX[0x70 | ((counter >>> 8) & 0x0f)]! + HEX[counter & 0xff]! + '-' +
    HEX[0x80 | (pool[p + 1]! & 0x3f)]! + HEX[pool[p + 2]!]! + '-' +
    HEX[pool[p + 3]!]! + HEX[pool[p + 4]!]! + HEX[pool[p + 5]!]! + HEX[pool[p + 6]!]! + HEX[pool[p + 7]!]! + HEX[pool[p + 8]!]!
  )
}

const V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export function isUuidV7(s: unknown): s is string {
  return typeof s === 'string' && V7.test(s)
}

/**
 * A UUID v7 that is the same every time it is made from the same inputs: the
 * 48-bit time is `ms`, and every other bit comes from SHA-256 of `key`. For a
 * caller that may record the same call twice (a retry after a crash, a
 * re-read log) and wants the hub to store it once. `key` must name the call
 * uniquely, and `ms` must be the same on every attempt: the hub deduplicates
 * on the id and expects one `ts` per id.
 */
export async function stableEventId(ms: number, key: string): Promise<string> {
  if (!Number.isInteger(ms) || ms < 0 || ms > 0xffffffffffff) throw new RangeError('stableEventId: ms must be a Unix time in milliseconds')
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)))
  const hi = Math.floor(ms / 0x1000000)
  const lo = ms % 0x1000000
  return (
    HEX[(hi >>> 16) & 0xff]! + HEX[(hi >>> 8) & 0xff]! + HEX[hi & 0xff]! + HEX[(lo >>> 16) & 0xff]! + '-' +
    HEX[(lo >>> 8) & 0xff]! + HEX[lo & 0xff]! + '-' +
    HEX[0x70 | (h[0]! & 0x0f)]! + HEX[h[1]!]! + '-' +
    HEX[0x80 | (h[2]! & 0x3f)]! + HEX[h[3]!]! + '-' +
    HEX[h[4]!]! + HEX[h[5]!]! + HEX[h[6]!]! + HEX[h[7]!]! + HEX[h[8]!]! + HEX[h[9]!]!
  )
}

/**
 * The id of a coding-tool request's event by the spec's id rule 2
 * (plevsy docs/EVENTS-V4.md, *Event ids*): every bit from SHA-256 of
 * `plevsy-event-id/2`, `tool`, `sessionId` and `requestId`, each after a NUL
 * byte, shaped as a UUID v7 the hub accepts, whose time field carries no
 * time. The same request gets the same id wherever it is made: here, and on
 * the edge for the request's other half, so the two meet under one id. The
 * spec's oracle (spec/event-id-oracle.json) holds the two to one derivation.
 * For a call with no request id, use `stableEventId`.
 */
export async function stableRequestEventId(tool: string, sessionId: string, requestId: string): Promise<string> {
  for (const [name, v] of [['tool', tool], ['sessionId', sessionId], ['requestId', requestId]] as const) {
    if (typeof v !== 'string' || v === '') throw new TypeError(`stableRequestEventId: ${name} must be a non-empty string`)
  }
  const h = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`plevsy-event-id/2\0${tool}\0${sessionId}\0${requestId}`)),
  )
  return (
    HEX[h[0]!]! + HEX[h[1]!]! + HEX[h[2]!]! + HEX[h[3]!]! + '-' +
    HEX[h[4]!]! + HEX[h[5]!]! + '-' +
    HEX[0x70 | (h[6]! & 0x0f)]! + HEX[h[7]!]! + '-' +
    HEX[0x80 | (h[8]! & 0x3f)]! + HEX[h[9]!]! + '-' +
    HEX[h[10]!]! + HEX[h[11]!]! + HEX[h[12]!]! + HEX[h[13]!]! + HEX[h[14]!]! + HEX[h[15]!]!
  )
}
