import { readRequestBody, RequestBodyTooLargeError } from '@letschurch/util';
import { createFileRoute } from '@tanstack/react-router';

import { getClient } from '@/util/oidc/clients';
import { revokeRefreshToken } from '@/util/oidc/tokens';

// A revocation request is one token plus two short parameters.
export const OIDC_REVOKE_MAX_BODY_BYTES = 8 * 1024;

const NO_STORE = { 'cache-control': 'no-store', pragma: 'no-cache' };

function revokeError(status: number, error: string, description: string) {
  return new Response(
    JSON.stringify({ error, error_description: description }),
    {
      status,
      headers: { 'content-type': 'application/json', ...NO_STORE },
    },
  );
}

/**
 * OAuth 2.0 Token Revocation (RFC 7009). A client ends its grant by sending
 * its refresh token: the token's whole family is revoked. Access tokens are
 * short-lived signed JWTs with no server-side state, so presenting one
 * revokes nothing; they lapse within ACCESS_TOKEN_TTL_SECONDS. As the RFC
 * requires, an unknown or already revoked token still gets 200, so the
 * answer reveals nothing about which tokens exist.
 *
 * All clients are public: the client authenticates by `client_id` alone, and
 * only a refresh token issued to that client is revoked.
 */
export const Route = createFileRoute('/oidc/revoke')({
  component: () => null,
  server: {
    handlers: {
      POST: async ({ request }) => {
        let rawBody: string;
        try {
          rawBody = await readRequestBody(request, OIDC_REVOKE_MAX_BODY_BYTES);
        } catch (error) {
          if (error instanceof RequestBodyTooLargeError) {
            return revokeError(
              413,
              'invalid_request',
              'Request body too large',
            );
          }
          throw error;
        }
        const form = new URLSearchParams(rawBody);
        const clientId = form.get('client_id');
        const client = clientId ? getClient(clientId) : null;
        if (!client) {
          return revokeError(
            401,
            'invalid_client',
            'Unknown or missing client_id',
          );
        }
        const token = form.get('token');
        if (!token) {
          return revokeError(400, 'invalid_request', 'Missing token');
        }

        await revokeRefreshToken(token, client.clientId);
        return new Response(null, { status: 200, headers: NO_STORE });
      },
    },
  },
});
