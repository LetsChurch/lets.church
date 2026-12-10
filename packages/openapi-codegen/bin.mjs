#!/usr/bin/env node
/**
 * lc-openapi-typescript <openapi.json> <output.ts> [--check]
 *
 * Generates TypeScript types for the public API with openapi-typescript.
 * openapi-typescript prints with the TypeScript 5 compiler API, which the
 * TypeScript 7 the rest of the repo uses doesn't ship, so it lives in this
 * package with a TypeScript 5 of its own. Nothing type-checks with that copy.
 *
 * With --check, exits 1 if <output.ts> is stale instead of writing it.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import openapiTS, { astToString } from 'openapi-typescript';

const args = process.argv.slice(2);
const check = args.includes('--check');
const [input, output] = args.filter((arg) => arg !== '--check');
if (!input || !output) {
  console.error(
    'Usage: lc-openapi-typescript <openapi.json> <output.ts> [--check]',
  );
  process.exit(2);
}

const ast = await openapiTS(pathToFileURL(resolve(input)));
const generated = `/**
 * Generated from ${input} by lc-openapi-typescript. Do not edit; regenerate
 * with \`pnpm generate:api\` after the API changes.
 */

${astToString(ast)}`;

if (check) {
  let current = '';
  try {
    current = readFileSync(output, 'utf8');
  } catch {
    // Missing counts as stale.
  }
  if (current !== generated) {
    console.error(
      `${output} is out of date with ${input}. Run \`pnpm generate:api\`.`,
    );
    process.exit(1);
  }
  console.log(`${output} is up to date.`);
} else {
  writeFileSync(output, generated);
  console.log(`Wrote ${output}`);
}
