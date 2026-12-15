// Starts an app's built server (.output) and loads one page from it, so a build
// that can't serve a request fails before it's deployed. CI runs this inside
// the image it is about to deploy; to run it on a local build:
//
//   pnpm --filter @letschurch/web run build
//   node scripts/ci/boot-check.mjs web
//
// The server gets only the made-up settings below, none of the caller's
// environment, and nothing listens at the addresses in them. So each page must
// be one that renders without a database or any other service. If this fails on
// a setting the app has just started to require, add a made-up value here, and
// check that production has the real one before deploying.
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const TIMEOUT_MS = 90_000;
const NOWHERE = '127.0.0.1:1';
// A port nothing holds, so the page can only come from the server under test.
const PORT = await freePort();

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on('error', reject);
    probe.listen(0, () => {
      const { port } = probe.address();
      probe.close(() => resolve(String(port)));
    });
  });
}

function throwawaySigningJwk() {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' });
  return JSON.stringify({ ...jwk, kid: 'boot-check', alg: 'ES256' });
}

const apps = {
  web: {
    dir: 'packages/web',
    page: '/auth/login',
    // Text that is on the page but not on an error page.
    contains: 'Forgot your password?',
    env: {
      ADMIN_EMAIL: 'nobody@example.com',
      DATABASE_URL: `postgres://nobody:nothing@${NOWHERE}/nothing`,
      DOWNLOAD_URL: `http://${NOWHERE}`,
      HCAPTCHA_SECRET_KEY: 'none',
      HCAPTCHA_SITE_KEY: 'none',
      IMGPROXY_KEY: 'none',
      IMGPROXY_SALT: 'none',
      IMGPROXY_URL: `http://${NOWHERE}`,
      JWT_SECRET: '00'.repeat(64),
      MAPBOX_MAP_TOKEN: 'none',
      MAPBOX_SEARCHBOX_TOKEN: 'none',
      OIDC_ISSUER: `http://${NOWHERE}`,
      OIDC_SIGNING_JWK: throwawaySigningJwk(),
      OPENAI_API_KEY: 'none',
      OPENROUTER_API_KEY: 'none',
      OPENSEARCH_URL: `http://${NOWHERE}`,
      TEMPORAL_ADDRESS: 'none',
      WEB_URL: `http://localhost:${PORT}`,
      ZXCVBN_MINIMUM_SCORE: '3',
    },
  },
  letsbible: {
    dir: 'packages/lets.bible',
    page: '/search',
    contains: 'Search a reference, phrase, topic, or idea.',
    env: {
      LETS_BIBLE_DATABASE_URL: `postgres://nobody:nothing@${NOWHERE}/nothing`,
      OIDC_CLIENT_ID: 'none',
      OIDC_ISSUER: `http://${NOWHERE}`,
      OIDC_POST_LOGOUT_REDIRECT_URI: `http://${NOWHERE}`,
      OIDC_REDIRECT_URI: `http://${NOWHERE}`,
      OPENSEARCH_URL: `http://${NOWHERE}`,
    },
  },
};

const app = apps[process.argv[2]];
if (!app) {
  console.error(
    `Usage: boot-check.mjs <${Object.keys(apps).join('|')}> [repo root]`,
  );
  process.exit(2);
}

const root = process.argv[3] ?? path.join(import.meta.dirname, '../..');
const server = spawn(process.execPath, ['.output/server/index.mjs'], {
  cwd: path.join(root, app.dir),
  env: { NODE_ENV: 'production', PORT, ...app.env },
  stdio: 'inherit',
});
let exited = null;
server.on('error', (error) => {
  exited = `couldn't start: ${error.message}`;
});
server.on('exit', (code, signal) => {
  exited ??= `exited with ${signal ?? `code ${code}`}`;
});

const url = `http://127.0.0.1:${PORT}${app.page}`;

/** Why the app failed the check, or null if it served the page. */
async function check() {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (exited) return `The server ${exited}`;
    let response;
    try {
      response = await fetch(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      // Not listening yet.
      if (error?.cause?.code === 'ECONNREFUSED') {
        await sleep(500);
        continue;
      }
      return `${app.page} failed: ${error}`;
    }
    const body = await response.text();
    if (response.status !== 200) {
      return `${app.page} returned ${response.status}: ${body.slice(0, 500)}`;
    }
    if (!body.includes(app.contains)) {
      return `${app.page} returned 200 without "${app.contains}"`;
    }
    return null;
  }
  return `The server wasn't listening after ${TIMEOUT_MS / 1000} seconds`;
}

const failure = await check().catch((error) => `${app.page} failed: ${error}`);
server.kill('SIGKILL');
if (failure) {
  console.error(`\nBoot check failed. ${failure}`);
  process.exit(1);
}
console.log(`\nBoot check passed: ${app.page} loaded.`);
process.exit(0);
