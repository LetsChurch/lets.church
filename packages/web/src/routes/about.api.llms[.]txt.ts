import { createFileRoute } from '@tanstack/react-router';

import { buildOpenApiDocument } from '@/api/document';
import { buildApiLlmsTxt, type LlmsTxtDocument } from '@/api/llms-txt';

// The API guide as Markdown for AI assistants (llmstxt.org). Public, like the
// OpenAPI document it is rendered from.
export const Route = createFileRoute('/about/api/llms.txt')({
  component: () => null,
  server: {
    handlers: {
      GET: ({ request }) => {
        const origin = process.env.WEB_URL ?? new URL(request.url).origin;
        return new Response(
          buildApiLlmsTxt(
            buildOpenApiDocument(origin) as LlmsTxtDocument,
            origin,
          ),
          {
            headers: {
              'content-type': 'text/plain; charset=utf-8',
              'cache-control': 'public, max-age=300',
              'access-control-allow-origin': '*',
            },
          },
        );
      },
    },
  },
});
