// wrapAnthropic: an llm_call for every messages.create — plain, streamed, or
// made for you by messages.stream(), parse() or the beta tool runner — on both
// client.messages and client.beta.messages.
//
// Token classes are sent disjoint (spec/EVENTS-V2.md, "From a provider's
// usage"): Anthropic's input_tokens already excludes cache reads and writes;
// its output_tokens includes thinking, so thinking is moved out of output into
// reasoning_tokens; and its cache writes are split by lifetime into
// cache_write_tokens (five-minute) and cache_write_1h_tokens (one-hour).
// When only the total is reported, it goes in cache_write_tokens.

import type { Usage } from '../types.js'
import { begin, emitError, emitOk, nonNeg, observe, observeStream, wrapClient, type Handler, type Sink, type Spec } from './shared.js'

interface AnthropicUsage {
  input_tokens?: number | null
  output_tokens?: number | null
  cache_creation_input_tokens?: number | null
  cache_read_input_tokens?: number | null
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number } | null
  output_tokens_details?: { thinking_tokens?: number } | null
  service_tier?: string | null
  speed?: string | null
  inference_geo?: string | null
}

interface AnthropicMessage {
  model?: string
  usage?: AnthropicUsage
}

export function anthropicUsage(u: AnthropicUsage | undefined): Usage {
  const thinking = nonNeg(u?.output_tokens_details?.thinking_tokens) ?? 0
  const output = nonNeg(u?.output_tokens) ?? 0
  const out: Usage = {
    inputTokens: nonNeg(u?.input_tokens) ?? 0,
    outputTokens: Math.max(0, output - thinking),
  }
  const w5m = nonNeg(u?.cache_creation?.ephemeral_5m_input_tokens)
  const w1h = nonNeg(u?.cache_creation?.ephemeral_1h_input_tokens)
  if (w5m !== undefined || w1h !== undefined) {
    out.cacheWriteTokens = w5m ?? 0
    if (w1h) out.cacheWrite1hTokens = w1h
  } else {
    const total = nonNeg(u?.cache_creation_input_tokens)
    if (total !== undefined) out.cacheWriteTokens = total
  }
  const cacheRead = nonNeg(u?.cache_read_input_tokens)
  if (cacheRead !== undefined) out.cacheReadTokens = cacheRead
  if (thinking > 0) out.reasoningTokens = Math.min(thinking, output)
  return out
}

function flags(u: AnthropicUsage | undefined, body: { speed?: unknown }) {
  const out: { batch?: boolean; fastMode?: boolean; region?: string; serviceTier?: string } = {}
  if (typeof u?.service_tier === 'string' && u.service_tier) out.serviceTier = u.service_tier
  if (u?.service_tier === 'batch') out.batch = true
  if (u?.speed === 'fast' || (u?.speed == null && body.speed === 'fast')) out.fastMode = true
  if (typeof u?.inference_geo === 'string' && u.inference_geo) out.region = u.inference_geo
  return out
}

/** Folds a stream's usage updates: later non-null values win. */
function mergeUsage(into: AnthropicUsage, from: AnthropicUsage | undefined): void {
  if (!from) return
  for (const k of Object.keys(from) as (keyof AnthropicUsage)[]) {
    const v = from[k]
    if (v !== null && v !== undefined) (into as Record<string, unknown>)[k] = v
  }
}

function createHandler(sink: Sink, endpoint: string): Handler {
  return (orig, self, args) => {
    const body = (args[0] ?? {}) as { model?: unknown; stream?: unknown; speed?: unknown }
    const streaming = body.stream === true
    const base = begin(sink, 'anthropic', endpoint, streaming, body.model)
    let result: unknown
    try {
      result = orig.apply(self, args)
    } catch (e) {
      emitError(sink, base, e)
      throw e
    }

    if (!streaming) {
      return observe<AnthropicMessage>(result, {
        value(msg) {
          emitOk(sink, base, msg?.model, () => anthropicUsage(msg?.usage), () => flags(msg?.usage, body))
          return msg
        },
        error: (e) => emitError(sink, base, e),
      })
    }

    return observe<object>(result, {
      value(stream) {
        let model: string | undefined
        const usage: AnthropicUsage = {}
        let seen = false
        return observeStream<object, { type?: string; message?: AnthropicMessage; usage?: AnthropicUsage }>(stream, {
          chunk(ev) {
            if (ev.type === 'message_start') {
              model = ev.message?.model
              mergeUsage(usage, ev.message?.usage)
              seen = true
            } else if (ev.type === 'message_delta') {
              mergeUsage(usage, ev.usage)
            }
          },
          end: () => emitOk(sink, base, model, () => anthropicUsage(usage), () => flags(usage, body)),
          error: (e) => emitError(sink, base, e, model, seen ? () => anthropicUsage(usage) : undefined, () => flags(usage, body)),
          abandoned: () =>
            emitError(sink, base, { name: 'StreamAbandoned', code: 'stream_abandoned' }, model, seen ? () => anthropicUsage(usage) : undefined, () => flags(usage, body)),
        })
      },
      error: (e) => emitError(sink, base, e),
    })
  }
}

function spec(sink: Sink): Spec {
  const messages = (endpoint: string): Spec => ({
    create: createHandler(sink, endpoint),
    // Helpers that call create() internally: run them against the proxy.
    stream: 'self',
    parse: 'self',
    toolRunner: 'self',
  })
  return {
    messages: messages('messages'),
    beta: { messages: messages('beta.messages') },
    withOptions: 'client',
  }
}

/**
 * Returns the client, proxied: every Messages API call it makes is recorded to
 * `plevsy` (a Plevsy client, or a withContext() scope). Nothing else changes.
 */
export function wrapAnthropic<T extends object>(client: T, plevsy: Sink): T {
  const s = spec(plevsy)
  const rewrap = (c: object): object => wrapClient(c, s, rewrap)
  return wrapClient(client, s, rewrap)
}
