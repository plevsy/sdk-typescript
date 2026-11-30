// wrapOpenAI: an llm_call for every chat.completions.create, responses.create
// and embeddings.create — plain, streamed, or made by the stream(), parse()
// and runTools() helpers. An AzureOpenAI client, or one whose base URL is an
// Azure OpenAI endpoint, is recorded as azure_openai.
//
// Streaming chat completions only report usage when the request sets
// stream_options.include_usage. When the application has not set it, the
// wrapper does, and hides the extra final chunk (empty choices, usage only),
// so the application receives the chunks it would have received anyway.
//
// Token classes are sent disjoint (spec/EVENTS-V2.md, "From a provider's
// usage"): cached tokens are subtracted from prompt/input tokens and reasoning
// tokens from completion/output tokens. Cache writes are not sent: the catalog
// has no untimed cache-write class, so they stay in input_tokens.
//
// The response's service_tier is sent verbatim as request.service_tier. `flex`
// is billed at batch rates, so it is also sent as batch; no tier is mapped
// onto fast_mode, which is a different multiplier.

import type { Provider, Usage } from '../types.js'
import { begin, emitError, emitOk, nonNeg, observe, observeStream, wrapClient, type Handler, type Sink, type Spec } from './shared.js'

interface ChatUsage {
  prompt_tokens?: number
  completion_tokens?: number
  prompt_tokens_details?: { cached_tokens?: number } | null
  completion_tokens_details?: { reasoning_tokens?: number } | null
}

interface ResponsesUsage {
  input_tokens?: number
  output_tokens?: number
  input_tokens_details?: { cached_tokens?: number } | null
  output_tokens_details?: { reasoning_tokens?: number } | null
}

function disjoint(input: unknown, output: unknown, cached: unknown, reasoning: unknown): Usage {
  const cr = nonNeg(cached)
  const r = nonNeg(reasoning)
  const u: Usage = {
    inputTokens: Math.max(0, (nonNeg(input) ?? 0) - (cr ?? 0)),
    outputTokens: Math.max(0, (nonNeg(output) ?? 0) - (r ?? 0)),
  }
  if (cr) u.cacheReadTokens = cr
  if (r) u.reasoningTokens = r
  return u
}

export function chatUsage(u: ChatUsage | undefined | null): Usage {
  return disjoint(
    u?.prompt_tokens,
    u?.completion_tokens,
    u?.prompt_tokens_details?.cached_tokens,
    u?.completion_tokens_details?.reasoning_tokens,
  )
}

export function responsesUsage(u: ResponsesUsage | undefined | null): Usage {
  return disjoint(
    u?.input_tokens,
    u?.output_tokens,
    u?.input_tokens_details?.cached_tokens,
    u?.output_tokens_details?.reasoning_tokens,
  )
}

function tierFlags(tier: unknown): { batch?: boolean; serviceTier?: string } {
  if (typeof tier !== 'string' || !tier) return {}
  return tier === 'flex' ? { serviceTier: tier, batch: true } : { serviceTier: tier }
}

export function providerOf(client: object): Provider {
  try {
    const name = (client as { constructor?: { name?: string } }).constructor?.name
    if (name === 'AzureOpenAI') return 'azure_openai'
    const base = String((client as { baseURL?: unknown }).baseURL ?? '')
    const host = /^https?:\/\/([^/:]+)/i.exec(base)?.[1]?.toLowerCase() ?? ''
    if (
      host.endsWith('.openai.azure.com') ||
      host.endsWith('.cognitiveservices.azure.com') ||
      host.endsWith('.services.ai.azure.com')
    ) {
      return 'azure_openai'
    }
  } catch {
    // Fall through.
  }
  return 'openai'
}

type Kind = 'chat' | 'responses' | 'embeddings'

function createHandler(sink: Sink, provider: Provider, kind: Kind, endpoint: string): Handler {
  return (orig, self, args) => {
    let body = (args[0] ?? {}) as {
      model?: unknown
      stream?: unknown
      stream_options?: { include_usage?: unknown } | null
    }
    const streaming = body.stream === true
    let hideUsageChunk = false
    if (kind === 'chat' && streaming && body.stream_options?.include_usage !== true) {
      body = { ...body, stream_options: { ...(body.stream_options ?? {}), include_usage: true } }
      args = [body, ...args.slice(1)]
      hideUsageChunk = true
    }
    const base = begin(sink, provider, endpoint, streaming, body.model)
    let result: unknown
    try {
      result = orig.apply(self, args)
    } catch (e) {
      emitError(sink, base, e)
      throw e
    }

    if (!streaming) {
      return observe<{ model?: string; usage?: unknown; service_tier?: unknown; status?: unknown; error?: { code?: unknown } | null }>(result, {
        value(res) {
          if (kind === 'embeddings') {
            const u = res?.usage as { prompt_tokens?: number } | undefined
            emitOk(sink, base, res?.model, { inputTokens: nonNeg(u?.prompt_tokens) ?? 0, outputTokens: 0 })
          } else if (kind === 'chat') {
            emitOk(sink, base, res?.model, () => chatUsage(res?.usage as ChatUsage), () => tierFlags(res?.service_tier))
          } else if (res?.status === 'failed') {
            emitError(sink, base, { code: res.error?.code ?? 'response_failed' }, res.model, () => responsesUsage(res.usage as ResponsesUsage), () => tierFlags(res.service_tier))
          } else {
            emitOk(sink, base, res?.model, () => responsesUsage(res?.usage as ResponsesUsage), () => tierFlags(res?.service_tier))
          }
          return res
        },
        error: (e) => emitError(sink, base, e),
      })
    }

    return observe<object>(result, {
      value(stream) {
        if (kind === 'chat') return observeChat(stream, sink, base, hideUsageChunk)
        return observeResponses(stream, sink, base)
      },
      error: (e) => emitError(sink, base, e),
    })
  }
}

type Base = ReturnType<typeof begin>

function observeChat(stream: object, sink: Sink, base: Base, hideUsageChunk: boolean): object {
  let model: string | undefined
  let usage: ChatUsage | undefined
  let tier: unknown
  return observeStream<object, { model?: string; usage?: ChatUsage | null; choices?: unknown[]; service_tier?: unknown }>(stream, {
    chunk(c) {
      if (c.model) model = c.model
      if (c.service_tier) tier = c.service_tier
      if (c.usage) {
        usage = c.usage
        if (hideUsageChunk && Array.isArray(c.choices) && c.choices.length === 0) return false
      }
    },
    end: () => emitOk(sink, base, model, () => chatUsage(usage), () => tierFlags(tier)),
    error: (e) => emitError(sink, base, e, model, usage ? () => chatUsage(usage) : undefined),
    abandoned: () => emitError(sink, base, { code: 'stream_abandoned' }, model, usage ? () => chatUsage(usage) : undefined),
  })
}

interface ResponseEvent {
  type?: string
  response?: { model?: string; usage?: ResponsesUsage | null; service_tier?: unknown; error?: { code?: unknown } | null }
  code?: unknown
}

function observeResponses(stream: object, sink: Sink, base: Base): object {
  let model: string | undefined
  let usage: ResponsesUsage | undefined
  let tier: unknown
  let failure: unknown
  return observeStream<object, ResponseEvent>(stream, {
    chunk(ev) {
      const r = ev.response
      if (r?.model) model = r.model
      if (r?.usage) usage = r.usage
      if (r?.service_tier) tier = r.service_tier
      if (ev.type === 'response.failed') failure = { code: r?.error?.code ?? 'response_failed' }
      else if (ev.type === 'error') failure = { code: ev.code ?? 'stream_error' }
    },
    end: () =>
      failure
        ? emitError(sink, base, failure, model, usage ? () => responsesUsage(usage) : undefined, () => tierFlags(tier))
        : emitOk(sink, base, model, () => responsesUsage(usage), () => tierFlags(tier)),
    error: (e) => emitError(sink, base, e, model, usage ? () => responsesUsage(usage) : undefined),
    abandoned: () => emitError(sink, base, { code: 'stream_abandoned' }, model, usage ? () => responsesUsage(usage) : undefined),
  })
}

function spec(sink: Sink, provider: Provider): Spec {
  const completions: Spec = {
    create: createHandler(sink, provider, 'chat', 'chat.completions'),
    stream: 'self',
    parse: 'self',
    runTools: 'self',
  }
  const helpersOnly: Spec = { stream: 'self', parse: 'self', runTools: 'self' }
  return {
    chat: { completions },
    responses: {
      create: createHandler(sink, provider, 'responses', 'responses'),
      stream: 'self',
      parse: 'self',
    },
    embeddings: { create: createHandler(sink, provider, 'embeddings', 'embeddings') },
    beta: { chat: { completions: helpersOnly } },
    withOptions: 'client',
  }
}

/**
 * Returns the client, proxied: every chat completion, response and embedding
 * it makes is recorded to `plevsy` (a Plevsy client, or a withContext()
 * scope). Nothing else changes, apart from the hidden usage chunk above.
 */
export function wrapOpenAI<T extends object>(client: T, plevsy: Sink): T {
  const rewrap = (c: object): object => wrapClient(c, spec(plevsy, providerOf(c)), rewrap)
  return wrapClient(client, spec(plevsy, providerOf(client)), rewrap)
}
