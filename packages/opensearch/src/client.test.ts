import { once } from 'node:events';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

// An OpenSearch that answers when told to.
const requests: Array<{ response: ServerResponse; closed: Promise<unknown> }> =
  [];
let server: Server;
let os: typeof import('./client');

beforeAll(async () => {
  server = createServer((request, response) => {
    request.resume();
    requests.push({ response, closed: once(response, 'close') });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  vi.stubEnv('OPENSEARCH_URL', `http://127.0.0.1:${port}`);
  vi.resetModules();
  os = await import('./client');
});
beforeEach(() => {
  requests.length = 0;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await os.client.close();
  server.closeAllConnections();
  server.close();
});

const answer = (response: ServerResponse) =>
  response
    .writeHead(200, { 'content-type': 'application/json' })
    .end('{"took":1}');
const arrived = (count: number) =>
  vi.waitFor(() => expect(requests).toHaveLength(count));

describe('withVisitorSignal', () => {
  it('closes the connection of every search when the visitor leaves', async () => {
    const visitor = new AbortController();
    const searches = os.withVisitorSignal(visitor.signal, () =>
      Promise.allSettled([os.osSearch({ index: 'a' }), os.osMsearch([{}, {}])]),
    );
    await arrived(2);
    visitor.abort();
    await Promise.all(requests.map(({ closed }) => closed));
    const results = await searches;
    expect(results.map(({ status }) => status)).toEqual([
      'rejected',
      'rejected',
    ]);
  });

  it('starts no search for a visitor who has left', async () => {
    await expect(
      os.withVisitorSignal(AbortSignal.abort(), () =>
        os.osSearch({ index: 'a' }),
      ),
    ).rejects.toThrow();
    expect(requests).toHaveLength(0);
  });

  it("doesn't retry, but searches for no visitor still do", async () => {
    const stays = new AbortController().signal;
    const failed = os.withVisitorSignal(stays, () =>
      os.osSearch({ index: 'a' }),
    );
    const refused = expect(failed).rejects.toThrow();
    await arrived(1);
    requests[0]?.response.destroy();
    await refused;
    expect(requests).toHaveLength(1);

    const retried = os.osSearch({ index: 'a' });
    await arrived(2);
    requests[1]?.response.destroy();
    await arrived(3);
    answer(requests[2]!.response);
    await expect(retried).resolves.toEqual({ took: 1 });
  });
});
