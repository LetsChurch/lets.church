/**
 * The public API's OpenAPI document, generated from the API router's
 * procedures (their `openapi` meta, input and output schemas). Served at
 * `/api/v1/openapi.json` and snapshotted to `packages/web/openapi/api.json`
 * (`pnpm generate:openapi`), which CI checks so a contract change always
 * shows up in review.
 */
import { generateOpenApiDocument, type OpenAPIObject } from 'trpc-to-openapi';

import { apiRouter } from './router';
import { API_SCOPE_CATEGORIES } from './scopes';

export const API_VERSION = '1.0.0';
export const API_BASE_PATH = '/api/v1';

const scopeList = API_SCOPE_CATEGORIES.flatMap((category) =>
  category.scopes.map((entry) => `- \`${entry.scope}\`: ${entry.label}`),
).join('\n');

const description = `The Let's Church public API.

Authenticate every request with \`Authorization: Bearer <token>\`, where the token is either an API key (\`lc_…\`, created under Account → Security → API keys) or an OAuth access token issued to a first-party app. A credential acts for its owner and can never do more than its owner could in the dashboard; its scopes, and for API keys the channels it is limited to, narrow that further.

Each operation lists the scope it needs in its security requirement:

${scopeList}

Errors are JSON: \`{ "code": "NOT_FOUND", "message": "…" }\`, with an \`issues\` array when the request failed validation. A 429 carries \`Retry-After\`.

Mutations that create something accept an optional \`idempotencyKey\` (a UUID). Resend the same key when retrying the same operation and you get the original result instead of a duplicate.`;

type OpenApiMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';

/**
 * Record each operation's scope in its security requirement. OpenAPI 3.1
 * allows role names there for non-OAuth schemes, and viewers and generators
 * show them; trpc-to-openapi only emits `bearer: []`.
 */
function addOperationScopes(document: OpenAPIObject): OpenAPIObject {
  for (const procedure of Object.values(apiRouter._def.procedures)) {
    const meta = (
      procedure as {
        _def: {
          meta?: {
            scope?: string;
            openapi?: { method: string; path: string };
          };
        };
      }
    )._def.meta;
    if (!meta?.scope || !meta.openapi) {
      continue;
    }
    const method = meta.openapi.method.toLowerCase() as OpenApiMethod;
    const operation = document.paths?.[meta.openapi.path]?.[method];
    if (operation) {
      operation.security = [{ bearer: [meta.scope] }];
    }
  }
  return document;
}

export function buildOpenApiDocument(baseUrl: string): OpenAPIObject {
  const document = generateOpenApiDocument(apiRouter, {
    title: "Let's Church API",
    description,
    version: API_VERSION,
    baseUrl: `${baseUrl.replace(/\/+$/, '')}${API_BASE_PATH}`,
    tags: ['Account', 'Uploads', 'Series', 'Speakers'],
    securitySchemes: {
      bearer: {
        type: 'http',
        scheme: 'bearer',
        description:
          'An API key (lc_…) or an OAuth access token carrying API scopes.',
      },
    },
  });
  return addOperationScopes(document);
}
