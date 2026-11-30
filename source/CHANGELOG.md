# Changelog

All notable changes to `@plevsy/sdk`. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [0.3.1] — 2026-11-30

First release on npm. The same code as 0.3.0. Speaks `plevsy.event.v3` and
needs a Plevsy hub or edge v0.1.0 or later. `@plevsy/plevsy` 0.3.1 is the
same package under a second name. Problems are reported on
[plevsy/plevsy](https://github.com/plevsy/plevsy/issues), where the
package's `bugs` link now points.

## [0.3.0] — 2026-11-29

Withdrawn from npm on 2026-11-29, the day it was published, for a fault in
its registry record. 0.3.1 is the same code.

### Added

- `createPlevsy()`: batched, retried delivery to a Plevsy hub or edge, with a
  bounded queue, partial-acceptance handling and `onError` reporting.
  Configured from options or `PLEVSY_*` environment variables.
- Attribution context with `withContext()`, `setContext()` and `getContext()`,
  propagated with `AsyncLocalStorage` where the runtime has it, and with an
  explicit scope where it does not.
- User ids hashed in the process (SHA-256 over a tenant salt + the id); without
  a salt they are dropped, never sent unsalted.
- `recordCall()` for any provider; `recordUse()` for feature uses, added up
  per minute per attribute combination.
- Provider wrappers as separate entry points: `@plevsy/sdk/anthropic`,
  `@plevsy/sdk/openai` (including Azure OpenAI and the Responses API) and
  `@plevsy/sdk/google` (`@google/genai`), with streaming, errors and disjoint
  token classes mapped as the contract's per-provider table says, including
  Anthropic's one-hour cache writes (`cache_write_1h_tokens`) and the
  provider's service tier (`request.service_tier`).
- For a caller that records a call from a log after the fact:
  `recordCall({ eventId })` with a UUID v7 the caller gives (anything else is
  refused as `event_id_invalid`), `stableEventId(ms, key)` and
  `stableRequestEventId(tool, sessionId, requestId)` for ids that are the same
  on every retry, and `isUuidV7()`.
- `plevsy.dev()`, `recordCall({ dev })` and the opt-in `devFromGit()` helper
  (`@plevsy/sdk/git`), whose ticket pattern finds a Jira key anywhere in the
  branch name.
- `flush()`, `shutdown()` (which resolves to `{ unsent }`, the ids of the
  events dropped at the deadline) and opt-in process exit hooks.
- [docs/PRIVACY.md](docs/PRIVACY.md): every field the SDK can send, checked
  against the code by a test.
- Licensed under Apache-2.0, with a NOTICE.

[0.3.1]: https://www.npmjs.com/package/@plevsy/sdk/v/0.3.1
[0.3.0]: https://github.com/plevsy/sdk-typescript/releases/tag/v0.3.0
