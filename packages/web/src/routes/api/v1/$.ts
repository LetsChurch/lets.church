import { createFileRoute } from '@tanstack/react-router';

import { handleApiRequest } from '@/api/handler.server';

// The public API (docs/api.md): every method goes to the one handler so an
// unknown method or path still gets a JSON error rather than the app's HTML.
const handle = ({ request }: { request: Request }) => handleApiRequest(request);

export const Route = createFileRoute('/api/v1/$')({
  component: () => null,
  server: {
    handlers: {
      GET: handle,
      POST: handle,
      PUT: handle,
      PATCH: handle,
      DELETE: handle,
    },
  },
});
