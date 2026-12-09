import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import {
  GetObjectCommand,
  HeadObjectCommand,
  type ServiceInputTypes,
} from '@aws-sdk/client-s3';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { LcS3Client } from './index';

const s3 = new LcS3Client({
  bucket: 'test-bucket',
  region: 'us-east-1',
  endpoint: 'http://127.0.0.1:1',
  accessKeyId: 'test',
  secretAccessKey: 'test',
});
const send = vi.fn<(command: { input: ServiceInputTypes }) => unknown>();
Object.defineProperty(s3.getS3Client(), 'send', { value: send });

const data = Buffer.from('abcdefghij');

// A body that yields some bytes, then fails like a dropped connection.
function droppedBody(bytes: Buffer) {
  const stream = new Readable({ read() {} });
  stream.push(bytes);
  setImmediate(() => stream.destroy(new Error('aborted')));
  return { transformToWebStream: () => stream };
}

function rangeBody(range: string) {
  const [start, end] = range.replace('bytes=', '').split('-').map(Number);
  return {
    transformToWebStream: () =>
      Readable.from([data.subarray(start, (end ?? 0) + 1)]),
  };
}

let dir: string;
beforeEach(async () => {
  send.mockReset();
  dir = await mkdtemp(join(tmpdir(), 'lc-s3-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test('retries a part whose body drops mid-transfer, then finishes', async () => {
  let dropped = false;
  send.mockImplementation(async (command) => {
    if (command instanceof HeadObjectCommand) {
      return { ContentLength: data.length };
    }
    if (command instanceof GetObjectCommand) {
      const range = (command.input as { Range: string }).Range;
      // Drop the second part once, after writing part of it.
      if (range === 'bytes=4-7' && !dropped) {
        dropped = true;
        return { Body: droppedBody(Buffer.from('ef')) };
      }
      return { Body: rangeBody(range) };
    }
    throw new Error('unexpected command');
  });
  const heartbeat = vi.fn();
  const path = join(dir, 'out');

  await s3.streamObjectToFile('key', path, { partSize: 4, heartbeat });

  expect(await readFile(path)).toEqual(data);
  expect(dropped).toBe(true);
  expect(heartbeat).toHaveBeenCalledWith('retrying 4/10');
  expect(heartbeat).toHaveBeenLastCalledWith('10/10');
});

test('does not retry once the signal is aborted', async () => {
  const controller = new AbortController();
  send.mockImplementation(async (command) => {
    if (command instanceof HeadObjectCommand) {
      return { ContentLength: data.length };
    }
    controller.abort(new Error('cancelled'));
    throw new Error('aborted');
  });

  await expect(
    s3.streamObjectToFile('key', join(dir, 'out'), {
      partSize: 4,
      signal: controller.signal,
    }),
  ).rejects.toThrow('cancelled');
  // HEAD plus the single GET: no retries after cancellation.
  expect(send).toHaveBeenCalledTimes(2);
});

test('fetches a part again when its body ends short', async () => {
  let short = false;
  send.mockImplementation(async (command) => {
    if (command instanceof HeadObjectCommand) {
      return { ContentLength: data.length };
    }
    const range = (command.input as { Range: string }).Range;
    // The first try at the second part ends cleanly after 2 of its 4 bytes.
    if (range === 'bytes=4-7' && !short) {
      short = true;
      return {
        Body: {
          transformToWebStream: () => Readable.from([Buffer.from('ef')]),
        },
      };
    }
    return { Body: rangeBody(range) };
  });
  const path = join(dir, 'out');

  await s3.streamObjectToFile('key', path, { partSize: 4 });

  expect(await readFile(path)).toEqual(data);
  expect(short).toBe(true);
});

test('does not retry an S3 4xx such as a deleted object', async () => {
  send.mockImplementation(async (command) => {
    if (command instanceof HeadObjectCommand) {
      return { ContentLength: data.length };
    }
    throw Object.assign(new Error('NoSuchKey'), {
      $metadata: { httpStatusCode: 404 },
    });
  });
  const heartbeat = vi.fn();

  await expect(
    s3.streamObjectToFile('key', join(dir, 'out'), { partSize: 4, heartbeat }),
  ).rejects.toThrow('NoSuchKey');
  expect(send).toHaveBeenCalledTimes(2);
  expect(heartbeat).not.toHaveBeenCalled();
});

test('retries a part when the store throttles', async () => {
  let throttled = false;
  send.mockImplementation(async (command) => {
    if (command instanceof HeadObjectCommand) {
      return { ContentLength: data.length };
    }
    const range = (command.input as { Range: string }).Range;
    if (!throttled) {
      throttled = true;
      throw Object.assign(new Error('Too Many Requests'), {
        $metadata: { httpStatusCode: 429 },
      });
    }
    return { Body: rangeBody(range) };
  });
  const path = join(dir, 'out');

  await s3.streamObjectToFile('key', path, { partSize: 4 });

  expect(await readFile(path)).toEqual(data);
});

test('retries a 400 RequestTimeout', async () => {
  let timedOut = false;
  send.mockImplementation(async (command) => {
    if (command instanceof HeadObjectCommand) {
      return { ContentLength: data.length };
    }
    const range = (command.input as { Range: string }).Range;
    if (!timedOut) {
      timedOut = true;
      throw Object.assign(new Error('RequestTimeout'), {
        name: 'RequestTimeout',
        $metadata: { httpStatusCode: 400 },
      });
    }
    return { Body: rangeBody(range) };
  });
  const path = join(dir, 'out');

  await s3.streamObjectToFile('key', path, { partSize: 4 });

  expect(await readFile(path)).toEqual(data);
});
