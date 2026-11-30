// Reads the dev block from the local git checkout: the branch, a ticket id
// taken from the branch name, and the repository from the origin remote.
// Node, Bun and Deno only, and only when called: the SDK never looks at git
// on its own.

import { execFileSync } from 'node:child_process'
import type { DevBlock } from './types.js'

/**
 * A Jira key such as ABC-123, anywhere in the branch name: `ABC-123`,
 * `feature/ABC-123-x`, `ABC-123_x`. Not a letter or digit on either side, so
 * `XABC-1` and `ABC-12a` are not keys, but `_` and `-` are separators.
 */
export const DEFAULT_TICKET_PATTERN = /(?<![A-Za-z0-9])([A-Z][A-Z0-9]+-\d+)(?![A-Za-z0-9])/

export interface GitDevOptions {
  /** Directory of the checkout. Defaults to the current directory. */
  cwd?: string
  /** The first capture group (or the whole match) is the ticket id. */
  ticketPattern?: RegExp
  developerId?: string
  tool?: string
}

function git(args: string[], cwd?: string): string | undefined {
  try {
    const out = execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 })
    return out.toString('utf8').trim() || undefined
  } catch {
    return undefined
  }
}

/** `owner/name` from a remote URL, with any credentials in it discarded. */
export function repoFromRemote(url: string | undefined): string | undefined {
  if (!url) return undefined
  const cleaned = url.trim().replace(/\.git$/, '').replace(/\/+$/, '')
  // scp-like: git@host:owner/name
  const scp = /^[^@/]+@[^:/]+:(.+)$/.exec(cleaned)
  let path: string | undefined = scp?.[1]
  if (!path) {
    try {
      path = new URL(cleaned).pathname.replace(/^\/+/, '')
    } catch {
      return undefined
    }
  }
  return path || undefined
}

export function ticketFromBranch(branch: string | undefined, pattern: RegExp = DEFAULT_TICKET_PATTERN): string | undefined {
  if (!branch) return undefined
  const m = pattern.exec(branch)
  return m ? (m[1] ?? m[0]) : undefined
}

export function devFromGit(opts: GitDevOptions = {}): DevBlock {
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], opts.cwd)
  const block: DevBlock = {}
  if (branch && branch !== 'HEAD') block.branch = branch
  const ticket = ticketFromBranch(block.branch, opts.ticketPattern)
  if (ticket) block.ticketId = ticket
  const repo = repoFromRemote(git(['remote', 'get-url', 'origin'], opts.cwd))
  if (repo) block.repo = repo
  if (opts.developerId) block.developerId = opts.developerId
  if (opts.tool) block.tool = opts.tool
  return block
}
