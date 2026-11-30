# plevsy/sdk-typescript

The source and the published artefacts of [`@plevsy/sdk`](https://www.npmjs.com/package/@plevsy/sdk) and [`@plevsy/plevsy`](https://www.npmjs.com/package/@plevsy/plevsy), version 0.3.1, by [Plevsy](https://plevsy.com).

`source/` is this version's source, at the tag `source/v0.3.1`: what rebuilds the tarballs, the
code with its build and package configuration. Each release here carries the npm
tarballs and their `SHA256SUMS`; npm publishes the same tarballs, from this
repository's `npm-publish` workflow, and `reproduce` rebuilds them from
`source/` on every release. One commit per version, by Plevsy: development
happens elsewhere, so there is no history here, and the repository takes no
issues or pull requests (below). Plevsy's hub, edge and control plane are
not open source.

## Build it yourself

With Node 24.22.3 and npm 11.21.2, as the release built with, on Linux
(where the release and the `reproduce` workflow build it):

```sh
git clone --depth 1 --branch source/v0.3.1 https://github.com/plevsy/sdk-typescript
cd sdk-typescript
.github/reproduce.sh
```

It copies `source/`, runs `npm ci --ignore-scripts`, `npm run build` and
`npm pack`, and compares each tarball with npm's. By hand, in `source/`:

```sh
npm ci --ignore-scripts && npm run build
npm pack --ignore-scripts
npm view @plevsy/sdk@0.3.1 dist.integrity
(cd packages/plevsy && npm pack --ignore-scripts)
npm view @plevsy/plevsy@0.3.1 dist.integrity
openssl dgst -sha512 -binary plevsy-sdk-0.3.1.tgz | openssl base64 -A; echo
```

The integrity npm has for each, which the rebuilt tarball matches:

- `@plevsy/sdk@0.3.1`: `sha512-AUUWwIaJwdw4Y8SVyzP7lphJ9Fb+me95YvPImsM0xXj+hOcBQXYYp7uxgghdDclPGNxNpxfJv8j8pzkgWwdNRg==`
- `@plevsy/plevsy@0.3.1`: `sha512-L3d80mWT98As7YEepzzU1OLJADwURhAo1m0ZBRwrfUECuLngR1YPIps/8urSGdB4Sq5h05yO3EIjpM3BVz95tA==`

A tarball is gzip, and with another Node the same files are compressed to
other bytes: the integrity then differs while every file inside is the
same, which `.github/reproduce.sh --contents` checks (`gzip -dc` both
tarballs and compare). On 2026-11-30 a Mac with Node 26 gave other bytes
than npm's for the same files; Node 24.22.3 with npm 11.21.2 on Linux gives
npm's, which is what the `reproduce` workflow checks.

The tests are not in the public tree: `source/` holds what rebuilds the tarballs, and nothing else.

## Install

```sh
npm install @plevsy/sdk
npm install @plevsy/plevsy
```

## Problems and questions

Report a problem on [plevsy/plevsy](https://github.com/plevsy/plevsy/issues), where Plevsy takes issues
for the hub, the edge and every package: the version, what you did, and
what happened. Never paste an API key, a token, a prompt or customer data
into an issue. A security problem goes by email to
[contact@plevsy.com](mailto:contact@plevsy.com), not into a public issue.

## Documentation

Plevsy is documented at [plevsy.com](https://plevsy.com). The hub and the
edge are closed source, released as signed builds in
[plevsy/plevsy](https://github.com/plevsy/plevsy).

## Licence

Apache-2.0: see [LICENSE](LICENSE) and [NOTICE](NOTICE). Copyright 2026
Plevsy (plevsy.com).
