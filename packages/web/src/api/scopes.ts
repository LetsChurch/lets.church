/**
 * What an API credential may do (docs/api.md, docs/security.md "Public API").
 *
 * Procedures declare the fine-grained scope they need in their meta; the
 * key-creation UI groups the same scopes into categories so a user can grant a
 * whole category or drill in and pick a subset. A credential never gains more
 * than its owner could do in the dashboard: scopes only narrow that.
 *
 * Add scopes here, never inline in a procedure, so the UI, the OpenAPI
 * document and the checks all read one list. Never rename or reuse a scope
 * string once shipped: keys and OAuth grants already in the wild carry it.
 */
import { z } from 'zod';

export const API_SCOPE_CATEGORIES = [
  {
    id: 'account',
    label: 'Account',
    scopes: [
      {
        scope: 'account:read',
        label: 'View your username and the channels you can upload to',
      },
    ],
  },
  {
    id: 'uploads',
    label: 'Uploads',
    scopes: [
      {
        scope: 'uploads:read',
        label: 'View uploads, processing status and speaker labels',
      },
      {
        scope: 'uploads:write',
        label:
          'Create, upload, edit and cancel uploads, set thumbnails and attribute speakers',
      },
    ],
  },
  {
    id: 'series',
    label: 'Series',
    scopes: [
      { scope: 'series:read', label: 'View a channel’s series' },
      { scope: 'series:write', label: 'Create series' },
    ],
  },
  {
    id: 'speakers',
    label: 'Speakers',
    scopes: [
      { scope: 'speakers:read', label: 'View a channel’s speakers' },
      { scope: 'speakers:write', label: 'Create speakers' },
    ],
  },
] as const;

export type ApiScopeCategory = (typeof API_SCOPE_CATEGORIES)[number];
export type ApiScope = ApiScopeCategory['scopes'][number]['scope'];

export const API_SCOPES = API_SCOPE_CATEGORIES.flatMap((category) =>
  category.scopes.map((entry) => entry.scope),
) as ReadonlyArray<ApiScope>;

const apiScopeSet = new Set<string>(API_SCOPES);

export function isApiScope(value: string): value is ApiScope {
  return apiScopeSet.has(value);
}

export const ApiScopeSchema = z.enum(API_SCOPES as [ApiScope, ...ApiScope[]]);

/**
 * The API scopes in an OAuth `scope` string. Unknown and OIDC scopes
 * (`openid`, `profile`, …) are dropped: they grant nothing here.
 */
export function apiScopesFromOAuthScope(
  scope: string,
): ReadonlyArray<ApiScope> {
  return scope.split(/\s+/).filter(isApiScope);
}

/** Scopes sorted in catalog order with duplicates removed, for storage. */
export function normalizeScopes(
  scopes: Iterable<ApiScope>,
): ReadonlyArray<ApiScope> {
  const wanted = new Set(scopes);
  return API_SCOPES.filter((scope) => wanted.has(scope));
}
