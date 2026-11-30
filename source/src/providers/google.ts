// wrapGoogle, for @google/genai: an llm_call for every models.generateContent,
// generateContentStream and embedContent, and for chats created through the
// wrapped client (a chat calls the models module it was created with, so the
// wrapper hands it the wrapped one).
//
// Token classes are sent disjoint (spec/EVENTS-V2.md, "From a provider's
// usage"): cachedContentTokenCount is counted inside promptTokenCount and is
// subtracted out; thoughtsTokenCount is already separate from
// candidatesTokenCount.
//
// embedContent reports token counts only on Vertex AI (per-embedding
// statistics). On the Gemini API it reports none, and the call is sent with
// zero tokens.

import type { Usage } from '../types.js'
import { begin, emitError, emitOk, nonNeg, observe, observeStream, wrapClient, type Handler, type Sink, type Spec } from './shared.js'

interface UsageMetadata {
  promptTokenCount?: number
  candidatesTokenCount?: number
  cachedContentTokenCount?: number
  thoughtsTokenCount?: number
}

interface GenerateResponse {
  modelVersion?: string
  usageMetadata?: UsageMetadata
}

export function googleUsage(u: UsageMetadata | undefined): Usage {
  const cached = nonNeg(u?.cachedContentTokenCount)
  const thoughts = nonNeg(u?.thoughtsTokenCount)
  const prompt = nonNeg(u?.promptTokenCount) ?? 0
  const out: Usage = {
    inputTokens: Math.max(0, prompt - (cached ?? 0)),
    outputTokens: nonNeg(u?.candidatesTokenCount) ?? 0,
  }
  if (cached) out.cacheReadTokens = cached
  if (thoughts) out.reasoningTokens = thoughts
  return out
}

function modelName(m: unknown): unknown {
  return typeof m === 'string' ? m.replace(/^models\//, '') : m
}

function generateHandler(sink: Sink, streaming: boolean): Handler {
  const endpoint = streaming ? 'generateContentStream' : 'generateContent'
  return (orig, self, args) => {
    const params = (args[0] ?? {}) as { model?: unknown }
    const base = begin(sink, 'google', endpoint, streaming, modelName(params.model))
    let result: unknown
    try {
      result = orig.apply(self, args)
    } catch (e) {
      emitError(sink, base, e)
      throw e
    }
    if (!streaming) {
      return observe<GenerateResponse>(result, {
        value(res) {
          emitOk(sink, base, res?.modelVersion, () => googleUsage(res?.usageMetadata))
          return res
        },
        error: (e) => emitError(sink, base, e),
      })
    }
    return observe<object>(result, {
      value(gen) {
        let model: string | undefined
        let usage: UsageMetadata | undefined
        return observeStream<object, GenerateResponse>(gen, {
          chunk(c) {
            if (c?.modelVersion) model = c.modelVersion
            if (c?.usageMetadata) usage = c.usageMetadata
          },
          end: () => emitOk(sink, base, model, () => googleUsage(usage)),
          error: (e) => emitError(sink, base, e, model, usage ? () => googleUsage(usage) : undefined),
          abandoned: () => emitError(sink, base, { code: 'stream_abandoned' }, model, usage ? () => googleUsage(usage) : undefined),
        })
      },
      error: (e) => emitError(sink, base, e),
    })
  }
}

function embedHandler(sink: Sink): Handler {
  return (orig, self, args) => {
    const params = (args[0] ?? {}) as { model?: unknown }
    const base = begin(sink, 'google', 'embedContent', false, modelName(params.model))
    let result: unknown
    try {
      result = orig.apply(self, args)
    } catch (e) {
      emitError(sink, base, e)
      throw e
    }
    return observe<{ embeddings?: { statistics?: { tokenCount?: number } }[] }>(result, {
      value(res) {
        let tokens = 0
        for (const e of res?.embeddings ?? []) tokens += nonNeg(e?.statistics?.tokenCount) ?? 0
        emitOk(sink, base, undefined, { inputTokens: tokens, outputTokens: 0 })
        return res
      },
      error: (e) => emitError(sink, base, e),
    })
  }
}

/**
 * Returns the client, proxied: every generate and embed call it makes is
 * recorded to `plevsy` (a Plevsy client, or a withContext() scope).
 */
export function wrapGoogle<T extends object>(client: T, plevsy: Sink): T {
  const spec: Spec = {
    models: {
      generateContent: generateHandler(plevsy, false),
      generateContentStream: generateHandler(plevsy, true),
      embedContent: embedHandler(plevsy),
    },
  }
  const wrapped = wrapClient(client, spec, (c) => c)
  // Chats call the models module they were created with: give them ours.
  spec.chats = {
    create: (orig, self, args) => {
      const chat = orig.apply(self, args) as { modelsModule?: unknown } | undefined
      try {
        if (chat && typeof chat === 'object' && 'modelsModule' in chat) {
          chat.modelsModule = (wrapped as { models?: unknown }).models
        }
      } catch {
        // Leave the chat unwrapped rather than break it.
      }
      return chat
    },
  }
  return wrapped
}
