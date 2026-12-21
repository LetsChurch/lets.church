// Runs only the oracle files (`*.oracle.test.ts`), for the gap check
// (`oracle-gaps --config vitest.oracle.config.ts`). The `unit` project in
// vite.config.ts picks the same files up, so `pnpm test` runs them too; this
// config leaves out the Storybook browser project, the app's Vite plugins, and
// everything else that the gap check doesn't need.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    include: ['src/**/*.oracle.test.ts'],
    environment: 'node',
    // Two Vitest 5 variants are installed (web's Vite peer sees postcss
    // 8.5.6, the other packages' 8.5.31), and pnpm links the one shared
    // @tanstack/oracles to the other variant. Inlining it makes its
    // `import 'vitest'` resolve to the runner that is actually running.
    server: { deps: { inline: ['@tanstack/oracles'] } },
  },
});
