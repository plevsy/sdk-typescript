# What @plevsy/sdk sends, and what it never can

The SDK reports the **cost facts** of each LLM call (which model, how many
tokens of each kind, how long it took, whether it failed) and **who it was
for** (the attribution your application gives it). It never reports what was
said.

This page is written from the code. The list of fields below is checked by
`test/unit/privacy.test.ts`: the test builds the largest event the SDK can
produce and fails if it contains a field this page does not list, or if this
page lists one the SDK no longer sends.

## Where it goes

Only to the `endpoint` you configure (`POST {endpoint}/v1/events`), with your
ingest key in the `Authorization` header. The SDK makes no other network
requests: no telemetry of its own, no update checks, no third parties.

## Every field it can send

An event is built field by field in `src/event.ts`. Nothing from your
application or from a provider response is copied across wholesale, so a field
not listed here cannot be sent.

### An AI call (`kind: "llm_call"`)

| Field | What it holds | Where it comes from |
| ----- | ------------- | ------------------- |
| `kind` | `"llm_call"` | the SDK |
| `event_id` | a UUID v7 | the SDK, or your `recordCall()` |
| `ts` | when the call started | the clock, or your `recordCall()` |
| `provider` | `anthropic`, `openai`, `google`, `azure_openai`, `bedrock`, `mistral` or `other` | the wrapper, or your `recordCall()` |
| `model` | the model id as the provider returned it | the provider's response |
| `usage.input_tokens` | tokens in, excluding cache reads and writes | the provider's response |
| `usage.output_tokens` | tokens out, excluding reasoning | the provider's response |
| `usage.cache_read_tokens` | tokens read from a prompt cache | the provider's response |
| `usage.cache_write_tokens` | tokens written to a prompt cache for five minutes, or for an unreported time | the provider's response |
| `usage.cache_write_1h_tokens` | tokens written to a prompt cache for one hour | the provider's response |
| `usage.reasoning_tokens` | reasoning / thinking tokens | the provider's response |
| `request.endpoint` | which API method, e.g. `messages`, `chat.completions` | the wrapper |
| `request.streaming` | whether the call streamed | the request |
| `request.batch` | billed at batch rates | the provider's response |
| `request.fast_mode` | served at a premium speed tier | the provider's response |
| `request.region` | where inference ran, when the provider says | the provider's response |
| `request.latency_ms` | how long the call took | the clock |
| `request.status` | `ok` or `error` | the outcome |
| `request.error_code` | the provider's error **code**, e.g. `rate_limit_error` — never its message | the provider's error |
| `request.http_status` | the HTTP status of a failed call | the provider's error |
| `request.service_tier` | the tier the provider reports serving the call on, e.g. `priority` | the provider's response |
| `attr.feature` | your feature name | your context |
| `attr.module` | your module name | your context |
| `attr.team` | your team name | your context |
| `attr.service` | your service name | your context |
| `attr.customer_id` | your customer id, **as given** | your context |
| `attr.user_id_hash` | SHA-256 of your salt + the user id | your context, hashed in the process |
| `attr.session_id` | your session id, as given | your context |
| `attr.trace_id` | your trace id, as given | your context |
| `dev.developer_id` | a developer id, as given | `plevsy.dev()` or the call |
| `dev.ticket_id` | a ticket id | `plevsy.dev()` or the call, or the branch name if you use `devFromGit()` |
| `dev.repo` | `owner/name` of the repository | `plevsy.dev()` or the call, or the origin remote if you use `devFromGit()` |
| `dev.branch` | the branch name | `plevsy.dev()` or the call, or git if you use `devFromGit()` |
| `dev.tool` | the coding tool, as given | `plevsy.dev()` or the call |
| `tags.<key>` | up to 20 string tags of yours | your context |
| `sdk.name` | `@plevsy/sdk` | the SDK |
| `sdk.version` | the SDK's version | the SDK |
| `sdk.lang` | `typescript` | the SDK |
| `release` | your product's version | your config |

### A minute of uses (`kind: "use"`)

| Field | What it holds |
| ----- | ------------- |
| `kind` | `"use"` |
| `event_id` | a UUID v7 |
| `ts` | the start of the minute |
| `count` | how many uses in that minute |
| `action` | what happened, e.g. `completed`, as given |
| `attr.feature` | as for a call |
| `attr.module` | as for a call |
| `attr.team` | as for a call |
| `attr.service` | as for a call |
| `attr.customer_id` | as for a call |
| `attr.user_id_hash` | as for a call |
| `tags.<key>` | as for a call |
| `sdk.name` | as for a call |
| `sdk.version` | as for a call |
| `sdk.lang` | as for a call |
| `release` | as for a call |

A use never carries a session or trace id, a model, tokens or a dev block.

## What it never sends

- **Prompts, messages, system prompts, completions, or any other content** —
  in any direction, in any field. The wrappers read only the usage block, the
  model id, the service tier, the region and, on failure, the error code of a
  provider response; they never read message content, tool definitions, tool
  calls or tool results, images, files, or embeddings.
- **Provider error messages.** They can quote the request, so only the error
  code and HTTP status are sent.
- **Raw user ids.** `userId` is hashed in the process with your salt
  (`userSalt`, or `PLEVSY_USER_SALT`). Without a salt the user id is dropped,
  not sent unsalted, and `onError` says so once.
- **Request parameters**: temperature, max tokens, tool lists, stop sequences
  and the like.
- **Provider API keys, request ids, or headers.**
- **Anything about the machine**: host names, IP addresses, environment
  variables other than the `PLEVSY_*` settings it reads, file paths.
- **Credentials in a git remote.** `devFromGit()` keeps only `owner/name`.

The hub refuses content fields by name at any depth (`prompt`, `messages`,
`completion`, `content`, `input_text`, `user_id`). The SDK also drops a tag
whose key is one of those names, before sending.

## What depends on you

The attribution fields carry what your application puts in them. The SDK
cannot tell a customer id from an email address:

- `customerId`, `sessionId`, `traceId`, the `dev` fields and **tag values**
  are sent as given. Don't put personal data or content in them.
- `user_id_hash` is **pseudonymous, not anonymous**: anyone holding your salt
  can recompute it for a known id. Keep the salt as secret as the ingest key,
  and use one per tenant.

## Reading the SDK itself

The code that decides what leaves the process is short:

- `src/event.ts` — the only place wire objects are built (`toWire`, `wire*`).
- `src/client.ts` — what `recordCall()` and `recordUse()` take from their
  arguments and the context.
- `src/providers/*.ts` — what each wrapper reads from a provider response.
