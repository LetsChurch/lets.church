import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import * as Sentry from '@sentry/node';
import { afterAll, expect, test, vi } from 'vitest';

import { initSentry } from './sentry';

const server = createServer((_, response) => response.end('{}'));
afterAll(async () => {
  vi.unstubAllEnvs();
  await Sentry.close(100);
  server.close();
});

test("an error report leaves out the address in a listmonk lookup's URL", async () => {
  vi.stubEnv('NODE_ENV', 'production');
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  initSentry('http://key@127.0.0.1:9/1');
  let requests = '';
  Sentry.getClient()!.on('beforeSendEvent', (event) => {
    requests = JSON.stringify(event.breadcrumbs);
  });

  const query = new URLSearchParams({
    query: "LOWER(subscribers.email) = 'person@example.com'",
  });
  await fetch(`http://127.0.0.1:${port}/api/subscribers?${query}`);
  Sentry.captureException(new Error('unrelated'));
  await Sentry.flush(500);

  // The request is reported, without its query.
  expect(requests).toContain('/api/subscribers');
  expect(requests).not.toContain('person');
});
