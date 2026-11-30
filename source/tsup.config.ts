import { defineConfig } from 'tsup'

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    anthropic: 'src/anthropic.ts',
    openai: 'src/openai.ts',
    google: 'src/google.ts',
    git: 'src/git.ts',
  },
  format: ['esm', 'cjs'],
  // tsup's dts step sets baseUrl, which TypeScript 6 deprecates.
  dts: { compilerOptions: { ignoreDeprecations: '6.0' } },
  target: 'es2022',
  platform: 'neutral',
  external: ['node:child_process'],
  // Deno resolves Node built-ins only with the node: prefix.
  removeNodeProtocol: false,
  splitting: false,
  treeshake: true,
  clean: true,
  sourcemap: true,
})
