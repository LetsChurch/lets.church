import '@tanstack/react-start/server-only';
import { TRPCError } from '@trpc/server';
import { getHTTPStatusCodeFromError } from '@trpc/server/http';
import { createOpenApiFetchHandler } from 'trpc-to-openapi';

import logger from '@/util/logger';

import { authenticateApiRequest, buildApiContext } from './auth';
import { API_BASE_PATH } from './document';
import { apiRouter } from './router';

const moduleLogger = logger.child({ module: 'api/handler' });

/**
 * Every body is a small JSON document. The largest is completing a
 * 10,000-part upload: one quoted ETag per part comes to well under half of
 * this.
 */
export const API_MAX_BODY_BYTES = 1024 * 1024;

const INTERNAL_ERROR_MESSAGE = 'Something went wrong. Please try again later.';

// What to say when a procedure threw a bare code (tRPC then uses the code
// itself as the message).
const DEFAULT_MESSAGES: Partial<Record<TRPCError['code'], string>> = {
  BAD_REQUEST: 'The request is not valid.',
  UNAUTHORIZED: 'Authentication required.',
  FORBIDDEN: 'You do not have permission to do that in this channel.',
  NOT_FOUND: 'Not found.',
  CONFLICT: 'The request conflicts with the current state. Try again.',
  TOO_MANY_REQUESTS: 'Too many requests. Try again later.',
  SERVICE_UNAVAILABLE: 'The site is down for maintenance. Try again later.',
};

export type ApiErrorBody = {
  code: TRPCError['code'];
  message: string;
  issues?: unknown;
};

/**
 * The error body clients see. Internal errors never carry their message
 * (it can name tables, hosts or SQL); everything else keeps the message the
 * procedure chose, since those are written for the caller.
 */
function apiErrorBody(
  error: TRPCError,
  message: string,
  issues?: unknown,
): ApiErrorBody {
  const text =
    error.code === 'INTERNAL_SERVER_ERROR'
      ? INTERNAL_ERROR_MESSAGE
      : message === error.code
        ? (DEFAULT_MESSAGES[error.code] ?? message)
        : message;
  return issues
    ? { code: error.code, message: text, issues }
    : { code: error.code, message: text };
}

function jsonResponse(status: number, body: unknown, headers: Headers) {
  headers.set('content-type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(body), { status, headers });
}

async function respond(request: Request): Promise<Response> {
  // Responses are per-credential and carry presigned URLs; never cache them.
  const resHeaders = new Headers({ 'cache-control': 'no-store' });

  // Authenticate before the bridge routes or reads the body, so a caller
  // without a working credential can't make the server buffer one.
  let auth;
  try {
    auth = await authenticateApiRequest(request, resHeaders);
  } catch (cause) {
    const error =
      cause instanceof TRPCError
        ? cause
        : new TRPCError({ code: 'INTERNAL_SERVER_ERROR', cause });
    if (error.code === 'INTERNAL_SERVER_ERROR') {
      moduleLogger.error(
        { err: error.cause ?? error },
        'API authentication failed',
      );
    }
    return jsonResponse(
      getHTTPStatusCodeFromError(error),
      apiErrorBody(error, error.message),
      resHeaders,
    );
  }

  const response = await createOpenApiFetchHandler({
    endpoint: API_BASE_PATH,
    router: apiRouter,
    req: request,
    maxBodySize: API_MAX_BODY_BYTES,
    createContext: ({ resHeaders: bridgeHeaders }) => {
      for (const [key, value] of resHeaders) bridgeHeaders.set(key, value);
      return buildApiContext(request, bridgeHeaders, auth);
    },
    onError: ({ error, path }) => {
      if (error.code === 'INTERNAL_SERVER_ERROR') {
        moduleLogger.error(
          { err: error.cause ?? error, context: { procedure: path } },
          'API request failed',
        );
      }
    },
    formatErrorBody: ({ body, error }) =>
      apiErrorBody(error, body.message, body.issues),
  });

  // Headers the bridge didn't set itself (cache-control on early errors).
  for (const [key, value] of resHeaders) {
    if (!response.headers.has(key)) response.headers.set(key, value);
  }
  return response;
}

/**
 * Handle a request to `/api/v1/*`. Always answers with JSON and never
 * throws. Only the method, path, status and timing are logged: never the
 * Authorization header, the query string or bodies.
 */
export async function handleApiRequest(request: Request): Promise<Response> {
  const start = Date.now();
  const { pathname } = new URL(request.url);

  let response: Response;
  try {
    response = await respond(request);
  } catch (err) {
    moduleLogger.error(
      { err: err instanceof Error ? err : new Error(String(err)) },
      'API request crashed',
    );
    const error = new TRPCError({ code: 'INTERNAL_SERVER_ERROR' });
    response = jsonResponse(
      500,
      apiErrorBody(error, error.message),
      new Headers({ 'cache-control': 'no-store' }),
    );
  }

  moduleLogger.info(
    {
      context: {
        method: request.method,
        path: pathname,
        status: response.status,
        durationMs: Date.now() - start,
      },
    },
    'API request',
  );
  return response;
}
