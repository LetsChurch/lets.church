import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAccessToken: vi.fn(),
  isConnected: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock('./auth', () => ({
  getAccessToken: mocks.getAccessToken,
  isConnected: mocks.isConnected,
  NotSignedInError: class NotSignedInError extends Error {},
}));

// openapi-fetch captures fetch when the client is created.
vi.stubGlobal('fetch', mocks.fetch);
const { ApiError, lcApi } = await import('./lc-api');

const CHANNEL = '33333333-3333-4333-8333-333333333333';
const UPLOAD = '44444444-4444-4444-8444-444444444444';

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const created = {
  upload: { id: UPLOAD, channelId: CHANNEL, watchUrl: 'https://x/media/1' },
  multipart: { id: 'mp', key: `${UPLOAD}/k`, partSize: 10, partUrls: ['u'] },
};

const createInput = {
  channelId: CHANNEL,
  title: 'Sermon',
  description: '',
  publishedAt: new Date('2026-12-06T15:00:00Z'),
  uploadMimeType: 'video/mp4',
  bytes: 10,
  idempotencyKey: '55555555-5555-4555-8555-555555555555',
};

async function sentBodies() {
  return Promise.all(
    mocks.fetch.mock.calls.map(async ([request]) =>
      (request as Request).clone().json(),
    ),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getAccessToken.mockResolvedValue('token-1');
  mocks.isConnected.mockResolvedValue(true);
});

afterAll(() => vi.unstubAllGlobals());

describe('lcApi', () => {
  test('sends the bearer token and maps the created upload', async () => {
    mocks.fetch.mockResolvedValueOnce(json(200, created));
    const target = await lcApi.createUpload(createInput);

    const request = mocks.fetch.mock.calls[0]![0] as Request;
    expect(request.url).toMatch(`/api/v1/channels/${CHANNEL}/uploads`);
    expect(request.headers.get('authorization')).toBe('Bearer token-1');
    expect(target).toEqual({
      uploadId: UPLOAD,
      s3UploadId: 'mp',
      s3UploadKey: `${UPLOAD}/k`,
      partSize: 10,
      urls: ['u'],
    });
  });

  test('retries a failed create with the same idempotency key', async () => {
    mocks.fetch
      .mockResolvedValueOnce(json(502, { code: 'INTERNAL_SERVER_ERROR' }))
      .mockResolvedValueOnce(json(409, { code: 'CONFLICT' }))
      .mockResolvedValueOnce(json(200, created));

    await lcApi.createUpload(createInput);

    const bodies = await sentBodies();
    expect(bodies).toHaveLength(3);
    expect(new Set(bodies.map((b) => b.idempotencyKey))).toEqual(
      new Set([createInput.idempotencyKey]),
    );
  }, 15_000);

  test('a 401 refreshes the token once, then succeeds', async () => {
    mocks.getAccessToken.mockImplementation(async (options) =>
      options?.force ? 'token-2' : 'token-1',
    );
    mocks.fetch
      .mockResolvedValueOnce(json(401, { code: 'UNAUTHORIZED' }))
      .mockResolvedValueOnce(json(200, { username: 'u', channels: [] }));

    await expect(lcApi.getContext()).resolves.toEqual({
      username: 'u',
      channels: [],
    });
    expect(mocks.getAccessToken).toHaveBeenCalledWith({ force: true });
  }, 15_000);

  test('does not retry a client error', async () => {
    mocks.fetch.mockResolvedValue(
      json(403, { code: 'FORBIDDEN', message: 'No upload access.' }),
    );
    const error = await lcApi.createUpload(createInput).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 403, message: 'No upload access.' });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  test('getContext is null when not connected, without a request', async () => {
    mocks.isConnected.mockResolvedValue(false);
    await expect(lcApi.getContext()).resolves.toBeNull();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  test('maps duplicate matches back to their keys', async () => {
    mocks.fetch.mockResolvedValueOnce(
      json(200, {
        matches: [
          {
            key: 'yt1',
            uploadId: UPLOAD,
            title: 'Sermon',
            confidence: 'exact',
          },
        ],
      }),
    );
    const matches = await lcApi.findDuplicates({
      channelId: CHANNEL,
      candidates: [
        {
          key: 'yt1',
          title: 'Sermon',
          publishedAt: new Date('2026-12-06T15:00:00Z'),
          lengthSeconds: null,
          originalFileName: null,
        },
      ],
    });
    expect(matches).toEqual({
      yt1: { uploadId: UPLOAD, title: 'Sermon', confidence: 'exact' },
    });
    const [body] = await sentBodies();
    expect(body.candidates[0]).toEqual({
      key: 'yt1',
      title: 'Sermon',
      publishedAt: '2026-12-06T15:00:00.000Z',
    });
  });
});
