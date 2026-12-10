/**
 * Keep `packages/web/openapi/api.json` in step with the API router.
 *
 *   pnpm generate:openapi   rewrite the snapshot
 *   pnpm check:openapi      fail if the snapshot is stale (runs in CI)
 *
 * The snapshot makes every contract change visible in review, and gives
 * client generators (Swift, Kotlin, TypeScript) a file to build from.
 */
import { readFile, writeFile } from 'node:fs/promises';

const SNAPSHOT = new URL('../../openapi/api.json', import.meta.url);
// The snapshot always names production, whatever WEB_URL is locally.
const PUBLIC_ORIGIN = 'https://lets.church';

// The router's modules check this at import; nothing here queries the
// database, so a placeholder is enough (as in the unit tests).
process.env.DATABASE_URL ??= 'postgres://unused:unused@127.0.0.1:1/unused';

const { buildOpenApiDocument } = await import('./document');
const generated = `${JSON.stringify(buildOpenApiDocument(PUBLIC_ORIGIN), null, 2)}\n`;

if (process.argv.includes('--write')) {
  await writeFile(SNAPSHOT, generated);
  console.log(`Wrote ${SNAPSHOT.pathname}`);
} else {
  const current = await readFile(SNAPSHOT, 'utf8').catch(() => '');
  if (current !== generated) {
    console.error(
      'openapi/api.json is out of date with the API router. Run `pnpm --filter @letschurch/web generate:openapi` and commit the result.',
    );
    process.exit(1);
  }
  console.log('openapi/api.json is up to date.');
}
