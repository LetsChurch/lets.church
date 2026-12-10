import { createFileRoute } from '@tanstack/react-router';

import { buildOpenApiDocument } from '@/api/document';

// The generated OpenAPI document for the public API. Public: it describes the
// contract, not anyone's data.
export const Route = createFileRoute('/api/v1/openapi.json')({
  component: () => null,
  server: {
    handlers: {
      GET: ({ request }) =>
        new Response(
          JSON.stringify(
            buildOpenApiDocument(
              process.env.WEB_URL ?? new URL(request.url).origin,
            ),
          ),
          {
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'public, max-age=300',
              'access-control-allow-origin': '*',
            },
          },
        ),
    },
  },
});
