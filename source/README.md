# @plevsy/sdk

Every LLM call your application makes, reported to a Plevsy hub or edge with
its model, tokens, cost inputs and attribution. Never the prompt. It can also
report that a feature was used, so cost can be weighed against use.

- ESM and CommonJS, TypeScript types, Node 20+, Bun, Deno, Cloudflare Workers,
  Vercel Edge. Only `fetch` and `crypto.subtle` on the hot path.
- Zero runtime dependencies. Provider SDKs are optional peer dependencies, and
  each wrapper is its own entry point.
- Never throws into your code. The added cost on the call path is measured
  below.

## Install

```sh
npm install @plevsy/sdk
```

The SDK sends `plevsy.event.v3`, so it needs a Plevsy hub or edge that
accepts it: v0.1.0 or later. One that does not answers 400 and nothing is
stored; `onError` reports it as `http`.

## Quickstart

```ts
import Anthropic from '@anthropic-ai/sdk'
import { createPlevsy } from '@plevsy/sdk'
import { wrapAnthropic } from '@plevsy/sdk/anthropic'

const plevsy = createPlevsy() // PLEVSY_ENDPOINT, PLEVSY_INGEST_KEY from the environment
const anthropic = wrapAnthropic(new Anthropic(), plevsy)
```

Use `anthropic` as before. Every `messages.create()` now reaches Plevsy as an
`llm_call` event, batched and sent in the background.

## Attribution context

Say what a call was for, and every call inside the scope carries it, across
`await`s and without leaking into concurrent requests:

```ts
app.use((req, _res, next) =>
  plevsy.withContext({ customerId: req.get('x-customer-id'), userId: req.user?.id, traceId: req.id }, () => next()),
)

app.post('/summarise', async (req, res) => {
  plevsy.setContext({ feature: 'ticket-summary' }) // adds to this request's scope
  const msg = await anthropic.messages.create({ ... })
  ...
})
```

| Field | Sent as |
| ----- | ------- |
| `feature`, `module`, `team`, `service` | as given (`team`, `service`, `feature`, `module` can also come from `defaults`) |
| `customerId` | `attr.customer_id`, as given |
| `userId` | `attr.user_id_hash`: SHA-256 over your salt + the id, computed in the process. The raw id never leaves it |
| `sessionId`, `traceId` | as given |
| `tags` | up to 20 string tags |

Precedence: fields on the call, then the innermost `withContext()`, then
`setContext()` outside any scope (process-wide), then `defaults`.

`setContext()` inside a scope changes that scope. Outside a scope it changes
the process-wide context, so don't call it per request there: use
`withContext()`.

**Where context propagates.** Context follows `await`s using `AsyncLocalStorage`,
which the SDK finds on its own in Node 20.16+, Bun and Deno. Elsewhere, pass it
in:

```ts
import { AsyncLocalStorage } from 'node:async_hooks' // Workers: compatibility_flags = ["nodejs_als"]
const plevsy = createPlevsy({ asyncLocalStorage: AsyncLocalStorage })
```

Without it, `withContext()` still hands its callback a scope to use
explicitly, so nothing is ever attributed to the wrong request:

```ts
await plevsy.withContext({ customerId }, async (scope) => {
  const client = wrapOpenAI(openai, scope) // or scope.recordCall(...), scope.recordUse(...)
})
```

`plevsy.contextPropagates` says which applies.

## Provider wrappers

```ts
import { wrapAnthropic } from '@plevsy/sdk/anthropic' // @anthropic-ai/sdk
import { wrapOpenAI } from '@plevsy/sdk/openai'       // openai (and Azure OpenAI)
import { wrapGoogle } from '@plevsy/sdk/google'       // @google/genai
```

A wrapper returns the same client behind a Proxy. Return values, errors,
streams, `withResponse()` and helper methods behave exactly as before. It
records:

| Provider | Calls |
| -------- | ----- |
| Anthropic | `messages.create` and `beta.messages.create`: plain and `stream: true`, and those made by `messages.stream()` and `messages.parse()`. `withOptions()` clients too |
| OpenAI | `chat.completions.create`, `responses.create`, `embeddings.create`: plain and streamed, and those made by `chat.completions.stream()`, `chat.completions.parse()` and `responses.stream()` |
| Google | `models.generateContent`, `generateContentStream`, `embedContent`, and calls made by chats created with `chats.create()` |

Each call becomes one event with:

- the model **as the provider returned it** (e.g. `gpt-5-2026-08-07`);
- token counts in disjoint classes (see below);
- latency and status. A failed call records the provider's error code and
  HTTP status, and the error is rethrown unchanged;
- `batch`, `fast_mode` and `region` where the provider reports them.

**Streams** are recorded from their final usage when the stream ends. If your
code stops reading early, the call is recorded with the usage seen so far and
`error_code: "stream_abandoned"`.

**Token classes are disjoint**, as the hub prices each class separately:
`input_tokens` excludes cache reads and writes, `output_tokens` excludes
reasoning, and the two cache writes exclude each other. The mapping follows
the contract's table in [EVENTS-V2.md](https://github.com/plevsy/plevsy/blob/main/docs/EVENTS-V2.md#from-a-providers-usage):

| | input | cache read | cache write (5 min) | cache write (1 h) | output | reasoning |
| - | ----- | ---------- | ------------------- | ----------------- | ------ | --------- |
| Anthropic | `input_tokens` | `cache_read_input_tokens` | `cache_creation.ephemeral_5m_input_tokens`, else `cache_creation_input_tokens` | `cache_creation.ephemeral_1h_input_tokens` | `output_tokens` − thinking | `output_tokens_details.thinking_tokens` |
| OpenAI chat | `prompt_tokens` − cached | `cached_tokens` | not sent: stays in input | — | `completion_tokens` − reasoning | `reasoning_tokens` |
| OpenAI responses | `input_tokens` − cached | `cached_tokens` | not sent: stays in input | — | `output_tokens` − reasoning | `reasoning_tokens` |
| Google | `promptTokenCount` − cached | `cachedContentTokenCount` | — | — | `candidatesTokenCount` | `thoughtsTokenCount` |

**OpenAI streaming.** Chat completion streams report usage only when the request
sets `stream_options: { include_usage: true }`. When your request doesn't set
it, the wrapper sets it and hides the extra final chunk (empty `choices`,
usage only) from your loop. Your code sees exactly the chunks it would have
seen without the wrapper. If you set `include_usage` yourself, the chunk is
passed through.

**Service tiers.** The tier Anthropic or OpenAI reports serving a call on is
sent verbatim as `request.service_tier`. The hub stores it but doesn't price
it yet, so a `priority` call is priced at the standard rate and can be found by
its tier. An OpenAI `flex` call is also sent with `batch: true`, since flex is
billed at batch rates, and an Anthropic `batch` tier likewise. No tier is
mapped onto `fast_mode`: that is Anthropic's fast mode, a different
multiplier.

**Azure OpenAI.** Wrap an `AzureOpenAI` client, or an `OpenAI` client whose base
URL is on `*.openai.azure.com`, `*.cognitiveservices.azure.com` or
`*.services.ai.azure.com`, and calls are recorded as `azure_openai`.

**Google embeddings.** `embedContent` reports token counts on Vertex AI only.
On the Gemini API the call is recorded with zero tokens.

## Anything else: the manual path

Bedrock, Mistral, a self-hosted model, a provider SDK without a wrapper:

```ts
const started = Date.now()
const res = await bedrock.send(new ConverseCommand({ modelId, messages }))
plevsy.recordCall({
  provider: 'bedrock',
  model: modelId,
  usage: { inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens, cacheReadTokens: res.usage.cacheReadInputTokens },
  request: { endpoint: 'converse', latencyMs: Date.now() - started, region: 'eu-west-1' },
})
```

`recordCall()` takes the context like a wrapped call does. Fields on the call
win over the context.

**Recording a call more than once.** A caller that reads calls from a log
after the fact, and may read the same one again after a crash, can give each
call a fixed id so the hub stores it once:

```ts
import { stableEventId } from '@plevsy/sdk'

const ts = new Date(entry.timestamp)
plevsy.recordCall({ ..., ts, eventId: await stableEventId(ts.getTime(), `${sessionId}/${messageId}`) })
```

The id must be a UUID v7 and the `ts` must be the same each time. A call can
also carry its own `dev` block, in place of the one set with `plevsy.dev()`.

A coding tool's request that also reaches Plevsy another way, as Claude Code's
does through its OpenTelemetry export to an edge, takes the id the spec's id
rule 2 makes from the tool, the session and the request id alone, so both
halves meet under one id however far apart their times are:

```ts
import { stableRequestEventId } from '@plevsy/sdk'

plevsy.recordCall({ ..., eventId: await stableRequestEventId('claude-code', sessionId, requestId) })
```

It is a UUID v7 in form whose time field carries no time.
`spec/event-id-oracle.json`, the spec's oracle, holds it to the edge's.

## Uses

A use says that a feature was used, whether or not it called a model. Uses are
added up in memory and sent as one record per minute for each combination of
attributes:

```ts
plevsy.recordUse({ feature: 'payment-x', module: 'checkout', action: 'completed', customerId: 'acme' })
plevsy.recordUse({ feature: 'export', count: 25 })
```

`feature` or `module` is required, and either can come from the context. `userId`
is hashed as for calls. Adding it gives a record per user per minute, which
makes "how many users used X" answerable at the price of more records. Uses
never carry a session or trace id.

## Dev block

For calls made while developing (a coding tool, an eval run), attach who made
them and for which ticket:

```ts
plevsy.dev({ developerId: 'dana', ticketId: 'ABC-142', repo: 'acme/app', branch: 'feature/ABC-142-cache', tool: 'claude-code' })
plevsy.dev(null) // stop
```

To read the branch, ticket and repository from the local checkout, call the
helper (Node, Bun, Deno). The SDK never looks at git unless you do:

```ts
import { devFromGit } from '@plevsy/sdk/git'

plevsy.dev(devFromGit({ developerId: 'dana', tool: 'claude-code' }))
// ticket from the branch name: a Jira key by default; pass ticketPattern: /#(\d+)/ for others
```

The repository is reduced to `owner/name`, so credentials in a remote URL never
leave the process.

## Lifecycle

- `await plevsy.flush()` sends everything queued, including the uses of the
  minute still open.
- `await plevsy.shutdown({ timeoutMs: 5000 })` flushes with a deadline, then
  stops. Events still unsent at the deadline are dropped and reported, and
  their ids are returned as `{ unsent }`.
- `createPlevsy({ exitHooks: true })` flushes on `beforeExit`, `SIGTERM` and
  `SIGINT` wherever Node's `process` events exist (Node, and Bun and Deno
  through their Node compatibility). This is opt-in. If the SDK is the only
  listener for a signal, it re-raises the signal after flushing, so the
  process still exits.

**Serverless and edge runtimes** freeze or end the process between requests,
so flush per request. On Cloudflare Workers and Vercel Edge the background
timer is off by default:

```ts
ctx.waitUntil(plevsy.flush())        // Cloudflare Workers
after(() => plevsy.flush())          // Next.js (next/server)
```

## Errors

The SDK never throws into your code. Everything it has to say goes to
`onError`:

```ts
createPlevsy({ onError: (e) => logger.warn({ plevsy: e }, e.message) })
```

| `code` | When |
| ------ | ---- |
| `config` | no endpoint or ingest key: the SDK is a no-op (reported once) |
| `salt_missing` | a `userId` was given without a salt: the id was dropped (reported once) |
| `rejected` | the hub refused one event: `eventIndex`, `eventId`, `kind`, `reason` |
| `http` / `network` | a batch failed. Retryable failures carry `retryInMs` |
| `dropped` | events given up on: a non-retryable 4xx, or the shutdown deadline |
| `queue_overflow` | the queue was full and the oldest events were dropped (reported once, counted in `stats()`) |
| `use_invalid` | a use without feature or module, or with a bad count |
| `event_id_invalid` | a call's `eventId` is not a UUID v7: the call was not sent |
| `internal` | a bug in the SDK, caught |

`plevsy.stats()` returns counters: `queued`, `sent`, `rejected`, `dropped`,
`overflowed`, `retries`.

## Delivery

- `POST {endpoint}/v1/events`, schema `plevsy.event.v3`, batched by count
  (`maxBatch`), size (256 KiB) and time (`flushIntervalMs`), and as soon as a
  batch is full.
- Each event's UUID v7 id is fixed before its first send, so a retried batch
  is stored once.
- Retried on network errors, 408, 429 and 5xx, with exponential backoff and
  full jitter, waiting at least `Retry-After`. Up to 8 attempts per flush; a
  batch that still fails is kept for the next flush. Other 4xx responses are
  not retried. A 413 splits the batch.
- A 202 with partial acceptance reports each rejected event through `onError`
  with its index.
- The queue is bounded (`maxQueue`). On overflow the oldest events are
  dropped and counted.

## Configuration

| Option | Environment | Default | |
| ------ | ----------- | ------- | - |
| `endpoint` | `PLEVSY_ENDPOINT` | — | hub or edge base URL |
| `ingestKey` | `PLEVSY_INGEST_KEY` | — | |
| `release` | `PLEVSY_RELEASE` | — | your product's version, on every event |
| `userSalt` | `PLEVSY_USER_SALT` | — | salt for `user_id_hash`. Without it user ids are dropped |
| `defaults` | | `{}` | `feature`, `module`, `team`, `service` |
| `flushIntervalMs` | | `2000` (`0` on Workers and Vercel Edge) | `0` disables the timer |
| `maxBatch` | | `500` | events per request, at most 1000 |
| `maxBatchBytes` | | `258048` | bytes per request, at most 256 KiB |
| `maxQueue` | | `10000` | events held in memory |
| `maxUseKeys` | | `10000` | distinct use combinations held per minute |
| `requestTimeoutMs` | | `10000` | |
| `retryBaseMs` / `retryMaxMs` | | `500` / `30000` | backoff bounds |
| `onError` | | — | see [Errors](#errors) |
| `debug` | | `false` | `true` logs to `console.debug`, or pass a function |
| `exitHooks` | | `false` | flush on process exit |
| `asyncLocalStorage` | | found automatically | pass the class where it isn't; `null` turns propagation off |
| `fetch` | | global `fetch` | e.g. for a proxy |

## Privacy

What is sent: the provider and model, token counts, latency, status, error
**codes**, the attribution you give it (with the user id hashed), your tags,
dev block and release, and the SDK's name and version.

What is never sent: prompts, messages, completions or any other content;
provider error messages; raw user ids; request parameters; API keys; anything
about the machine.

[docs/PRIVACY.md](docs/PRIVACY.md) lists every field, where each comes from,
and what depends on you (attribution values are sent as given). A test keeps
that list equal to what the code actually emits.

## Overhead

Measured with `npm run bench` on the built package (Node 26, darwin/arm64):

| | per call |
| - | -------: |
| `recordCall()` | 82 ns |
| `recordCall()` inside `withContext()` | 106 ns |
| `recordUse()` | 178 ns |
| wrapped `anthropic.messages.create()`, added latency | 340–460 ns |
| wrapped `openai.chat.completions.create()`, added latency | 360–750 ns |
| … added CPU including building the event, after the response | 1.2–2.5 µs |

For scale, one `JSON.stringify` of an event is about 260 ns on the same
machine.

On the call path, `recordCall()` only takes the time, the context and a
shallow copy. The event is built, and the user id hashed, on the next task,
after the response has reached your code. Serialization and network happen in
the background.

The wrapper figures compare wrapped and unwrapped clients answering from
memory, as the median of 15 interleaved rounds. They vary by about ±150 ns
between runs. Most of what a wrapper adds is the Proxy and the promise side
branch that reads the response. A real LLM call takes hundreds of
milliseconds.

CI runs the benchmark as a regression tripwire (`npm run bench:check`). Each
figure is taken as a ratio to a `JSON.stringify` measured in the same run,
which evens out most of the difference between machines but not all of it:
on a CI runner the wrapped clients measure three to four times their laptop
ratio. The baseline is therefore measured on the runner the check runs on,
and the run fails if a ratio goes past 3× the value recorded in
`bench/baseline.json`.

## Tests

Wrapper tests run the real provider SDK clients against fixture responses,
with no network. In 0.1.0 those fixtures are written from each provider's
documented wire format, not recorded from live calls. Before 1.0 they will be
replaced by one recorded response per provider per endpoint, made by a
fixture refresh script.

Every request any test makes is also held to the edge's API description,
since the SDK sends to a hub or an edge alike. Development dependency: `yaml` (eemeli/yaml, ISC, no
dependencies) reads that document in the tests; nothing the package ships
uses it.

## Problems and questions

Report a problem on [plevsy/plevsy](https://github.com/plevsy/plevsy/issues), where Plevsy takes
issues for the hub, the edge and every package: the version (`npm ls @plevsy/sdk`),
what you did, and what happened. Never paste an API key, a token, a prompt
or customer data into an issue. A security problem goes by email to
[contact@plevsy.com](mailto:contact@plevsy.com), not into a public issue.

## Also published as

`@plevsy/plevsy` re-exports this package unchanged, entry points included.

## License

Apache-2.0: see [LICENSE](LICENSE) and [NOTICE](NOTICE). Copyright 2026
Plevsy (plevsy.com).

The source is not public. The npm packages are published from
[plevsy/sdk-typescript](https://github.com/plevsy/sdk-typescript), which
holds the released artefacts only; [plevsy.com](https://plevsy.com) is where
Plevsy is documented.
