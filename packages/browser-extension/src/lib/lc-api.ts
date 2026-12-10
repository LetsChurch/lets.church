/**
 * Let's Church API client: the public REST API (`/api/v1`, docs/api.md),
 * authenticated with an OAuth access token from `auth.ts`. Request and
 * response types come from `api.gen.ts`, generated from the API's OpenAPI
 * document (`pnpm generate:api`), so a change to the API that breaks this
 * client fails `check:ts` instead of failing in users' browsers.
 *
 * Runs only in extension contexts (background, queue page, popup) — a Studio
 * content script can't reach lets.church directly, so it goes through the
 * background (see `messages.ts`).
 *
 * Every call retries network failures, 5xx and 429 (honouring Retry-After).
 * That is safe because the calls that create something carry an
 * `idempotencyKey`, so a retry returns the first result instead of creating a
 * second upload; everything else is naturally repeatable.
 */
import createClient from 'openapi-fetch';
import pRetry, { AbortError } from 'p-retry';

import type { components, paths } from './api.gen';
import { getAccessToken, isConnected, NotSignedInError } from './auth';
import { LC_URL } from './config';
import type { DuplicateMatch, LcContext, LcVisibility } from './types';

export { NotSignedInError } from './auth';

const RETRIES = 4;
const MAX_RETRY_AFTER_MS = 60_000;

const client = createClient<paths>({ baseUrl: `${LC_URL}/api/v1` });

client.use({
  async onRequest({ request }) {
    request.headers.set('authorization', `Bearer ${await getAccessToken()}`);
    return request;
  },
});

type ApiErrorBody = { code?: string; message?: string };

/** A non-2xx answer from the API. */
export class ApiError extends Error {
  override name = 'ApiError';
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
  }
}

type Result<T> = { data?: T; error?: unknown; response: Response };

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run one API call with retries. `request` is called again for each attempt.
 * A 401 forces one token refresh (the token may have been revoked early or
 * the clock is off) before giving up.
 */
async function call<T>(
  request: () => Promise<Result<T>>,
  { conflictIsRetryable = false } = {},
): Promise<T> {
  let refreshed = false;
  return pRetry(
    async () => {
      let result: Result<T>;
      try {
        result = await request();
      } catch (err) {
        // Not connected / connection ended: no retry will fix it.
        if (err instanceof NotSignedInError) throw new AbortError(err);
        throw err;
      }
      const { data, error, response } = result;
      if (response.ok) return data as T;

      const body = (error ?? {}) as ApiErrorBody;
      const failure = new ApiError(
        response.status,
        body.code,
        body.message ?? `Let's Church answered ${response.status}.`,
      );

      if (response.status === 401 && !refreshed) {
        refreshed = true;
        await getAccessToken({ force: true });
        throw failure;
      }
      if (response.status === 429) {
        const seconds = Number(response.headers.get('retry-after'));
        await sleep(
          Math.min(
            Number.isFinite(seconds) ? seconds * 1000 : 1000,
            MAX_RETRY_AFTER_MS,
          ),
        );
        throw failure;
      }
      // 409 on an idempotent create: the first attempt is still running.
      if (
        response.status >= 500 ||
        (conflictIsRetryable && response.status === 409)
      ) {
        throw failure;
      }
      throw new AbortError(failure);
    },
    { retries: RETRIES },
  );
}

export type MultipartTarget = {
  uploadId: string;
  s3UploadKey: string;
  s3UploadId: string;
  partSize: number;
  urls: Array<string>;
};

function toTarget(
  uploadId: string,
  multipart: components['schemas']['Multipart'],
): MultipartTarget {
  return {
    uploadId,
    s3UploadId: multipart.id,
    s3UploadKey: multipart.key,
    partSize: multipart.partSize,
    urls: multipart.partUrls,
  };
}

/** Turn API errors into messages a person can act on. */
export function describeApiError(err: unknown): string {
  if (err instanceof NotSignedInError) {
    return err.message;
  }
  if (err instanceof ApiError) {
    if (err.status === 401) {
      return "Your Let's Church connection has ended. Connect again from the extension's menu.";
    }
    if (err.status === 403) {
      return "You don't have permission to upload to this channel.";
    }
    return err.message;
  }
  // fetch() rejects with a bare TypeError ("Failed to fetch" / "NetworkError…")
  // when the request never got a response: offline, blocked, or no host access.
  const cause = (err as { cause?: unknown } | null)?.cause;
  if (err instanceof TypeError || cause instanceof TypeError) {
    return `Couldn't reach Let's Church at ${LC_URL}. Check your connection and that the extension is allowed to access that site.`;
  }
  return err instanceof Error ? err.message : String(err);
}

const uploadPath = '/channels/{channelId}/uploads/{uploadId}' as const;

export const lcApi = {
  /** `null` when the extension isn't connected. */
  async getContext(): Promise<LcContext | null> {
    if (!(await isConnected())) {
      return null;
    }
    try {
      return await call(() => client.GET('/me'));
    } catch (err) {
      if (
        err instanceof NotSignedInError ||
        (err instanceof ApiError && err.status === 401)
      ) {
        return null;
      }
      throw err;
    }
  },

  async findDuplicates(input: {
    channelId: string;
    candidates: Array<{
      key: string;
      title: string;
      publishedAt: Date;
      lengthSeconds: number | null;
      originalFileName: string | null;
    }>;
  }): Promise<Record<string, DuplicateMatch>> {
    const { matches } = await call(() =>
      client.POST('/channels/{channelId}/uploads/find-duplicates', {
        params: { path: { channelId: input.channelId } },
        body: {
          candidates: input.candidates.map((c) => ({
            key: c.key,
            title: c.title,
            publishedAt: c.publishedAt.toISOString(),
            ...(c.lengthSeconds !== null
              ? { lengthSeconds: c.lengthSeconds }
              : {}),
            ...(c.originalFileName ? { fileName: c.originalFileName } : {}),
          })),
        },
      }),
    );
    return Object.fromEntries(matches.map(({ key, ...match }) => [key, match]));
  },

  async createUpload(input: {
    channelId: string;
    title: string;
    description: string;
    publishedAt: Date;
    originalFileName?: string;
    uploadMimeType: string;
    bytes: number;
    visibility?: LcVisibility;
    /** One per mirror attempt; retries reuse it. */
    idempotencyKey: string;
  }): Promise<MultipartTarget> {
    const created = await call(
      () =>
        client.POST('/channels/{channelId}/uploads', {
          params: { path: { channelId: input.channelId } },
          body: {
            title: input.title,
            description: input.description,
            publishedAt: input.publishedAt.toISOString(),
            ...(input.originalFileName
              ? { fileName: input.originalFileName }
              : {}),
            mimeType: input.uploadMimeType,
            sizeBytes: input.bytes,
            ...(input.visibility ? { visibility: input.visibility } : {}),
            idempotencyKey: input.idempotencyKey,
          },
        }),
      { conflictIsRetryable: true },
    );
    return toTarget(created.upload.id, created.multipart);
  },

  async finalizeUpload(input: {
    channelId: string;
    uploadId: string;
    s3UploadId: string;
    s3UploadKey: string;
    s3PartETags: Array<string>;
  }): Promise<{ uploadId: string }> {
    const { upload } = await call(() =>
      client.POST(`${uploadPath}/complete`, {
        params: {
          path: { channelId: input.channelId, uploadId: input.uploadId },
        },
        body: {
          multipart: { id: input.s3UploadId, key: input.s3UploadKey },
          partETags: input.s3PartETags,
        },
      }),
    );
    return { uploadId: upload.id };
  },

  async abortUpload(input: {
    channelId: string;
    uploadId: string;
    s3UploadId: string;
    s3UploadKey: string;
  }): Promise<{ uploadId: string }> {
    const { upload } = await call(() =>
      client.POST(`${uploadPath}/abort`, {
        params: {
          path: { channelId: input.channelId, uploadId: input.uploadId },
        },
        body: { multipart: { id: input.s3UploadId, key: input.s3UploadKey } },
      }),
    );
    return { uploadId: upload.id };
  },

  async createThumbnailUpload(input: {
    channelId: string;
    uploadId: string;
    uploadMimeType: 'image/jpeg' | 'image/png' | 'image/webp';
    bytes: number;
    idempotencyKey: string;
  }): Promise<Omit<MultipartTarget, 'uploadId'>> {
    const { multipart } = await call(
      () =>
        client.POST(`${uploadPath}/thumbnail`, {
          params: {
            path: { channelId: input.channelId, uploadId: input.uploadId },
          },
          body: {
            mimeType: input.uploadMimeType,
            sizeBytes: input.bytes,
            idempotencyKey: input.idempotencyKey,
          },
        }),
      { conflictIsRetryable: true },
    );
    const { uploadId: _uploadId, ...target } = toTarget(
      input.uploadId,
      multipart,
    );
    return target;
  },

  async finalizeThumbnailUpload(input: {
    channelId: string;
    uploadId: string;
    s3UploadId: string;
    s3UploadKey: string;
    s3PartETags: Array<string>;
  }): Promise<{ uploadId: string }> {
    const { upload } = await call(() =>
      client.POST(`${uploadPath}/thumbnail/complete`, {
        params: {
          path: { channelId: input.channelId, uploadId: input.uploadId },
        },
        body: {
          multipart: { id: input.s3UploadId, key: input.s3UploadKey },
          partETags: input.s3PartETags,
        },
      }),
    );
    return { uploadId: upload.id };
  },

  async abortThumbnailUpload(input: {
    channelId: string;
    uploadId: string;
    s3UploadId: string;
    s3UploadKey: string;
  }): Promise<{ uploadId: string }> {
    const { upload } = await call(() =>
      client.POST(`${uploadPath}/thumbnail/abort`, {
        params: {
          path: { channelId: input.channelId, uploadId: input.uploadId },
        },
        body: { multipart: { id: input.s3UploadId, key: input.s3UploadKey } },
      }),
    );
    return { uploadId: upload.id };
  },
};
