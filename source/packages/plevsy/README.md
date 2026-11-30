# @plevsy/plevsy

An alias of [`@plevsy/sdk`](https://www.npmjs.com/package/@plevsy/sdk). Everything,
including the `/anthropic`, `/openai`, `/google` and `/git` entry points, is
re-exported unchanged, so either name works:

```ts
import { createPlevsy } from '@plevsy/plevsy'
import { wrapAnthropic } from '@plevsy/plevsy/anthropic'
```

New code should depend on `@plevsy/sdk` directly. Documentation is in its
[README](https://www.npmjs.com/package/@plevsy/sdk).

## Problems and questions

Report a problem on [plevsy/plevsy](https://github.com/plevsy/plevsy/issues), where Plevsy takes
issues for the hub, the edge and every package: the version (`npm ls @plevsy/plevsy`),
what you did, and what happened. Never paste an API key, a token, a prompt
or customer data into an issue. A security problem goes by email to
[contact@plevsy.com](mailto:contact@plevsy.com), not into a public issue.

## License

Apache-2.0: see [LICENSE](LICENSE) and [NOTICE](NOTICE).
