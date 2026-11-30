// user_id_hash: hex SHA-256 over salt + id, computed with Web Crypto so it
// runs everywhere. Hashing is async, so it happens at flush time rather than on
// the application's call path; a small cache keeps repeat users cheap.

const encoder = new TextEncoder()

export async function hashUserId(salt: string, userId: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(salt + userId))
  const bytes = new Uint8Array(digest)
  let hex = ''
  for (let i = 0; i < bytes.length; i++) hex += (bytes[i]! + 0x100).toString(16).slice(1)
  return hex
}

export class UserHasher {
  private cache = new Map<string, string>()

  constructor(
    private readonly salt: string,
    private readonly maxEntries = 10_000,
  ) {}

  async hash(userId: string): Promise<string> {
    const hit = this.cache.get(userId)
    if (hit !== undefined) {
      // Refresh recency.
      this.cache.delete(userId)
      this.cache.set(userId, hit)
      return hit
    }
    const h = await hashUserId(this.salt, userId)
    this.cache.set(userId, h)
    if (this.cache.size > this.maxEntries) {
      this.cache.delete(this.cache.keys().next().value!)
    }
    return h
  }
}
