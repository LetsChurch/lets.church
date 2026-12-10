/**
 * Facts the public API guide states in two places: the /about/api page and
 * /about/api/llms.txt. Both read them from here so they can't disagree. The
 * operation reference in each comes from the OpenAPI document itself.
 */

export const API_ERRORS: ReadonlyArray<{ status: number; when: string }> = [
  {
    status: 400,
    when: 'The request failed validation. `issues` lists each problem and where it is.',
  },
  { status: 401, when: 'The key is missing, wrong, deleted or expired.' },
  {
    status: 403,
    when: 'The key lacks the scope, or you lack permission in that channel.',
  },
  {
    status: 404,
    when: 'Not found, or in a channel the key is not allowed to use.',
  },
  {
    status: 409,
    when: 'Not possible right now: a request with the same idempotencyKey is still running, the transcript isn’t ready yet, or you tried to cancel a file upload that was already completed.',
  },
  {
    status: 422,
    when: 'An idempotencyKey was reused for a different request.',
  },
  {
    status: 429,
    when: 'Too many requests. Wait the number of seconds in the Retry-After header.',
  },
  {
    status: 500,
    when: 'Something went wrong on our side. Try again later.',
  },
  {
    status: 503,
    when: 'A scheduled publish couldn’t be set up. The message says whether anything was saved.',
  },
];

export const API_LIMITS: ReadonlyArray<string> = [
  'Each key can make a burst of 120 requests, refilling at 2 per second. Creating uploads also counts toward the same limits as the dashboard.',
  'Request bodies can be up to 1 MiB.',
  'A file can have up to 10,000 parts.',
];

export const API_ERROR_EXAMPLE = JSON.stringify(
  {
    code: 'FORBIDDEN',
    message: 'This credential is missing the "series:write" scope.',
  },
  null,
  2,
);

export function createUploadExample(apiUrl: string) {
  return `curl -X POST ${apiUrl}/channels/$CHANNEL_ID/uploads \\
  -H "Authorization: Bearer $LC_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "title": "The Good Shepherd",
    "fileName": "2026-12-06.mp4",
    "mimeType": "video/mp4",
    "sizeBytes": 734003200,
    "idempotencyKey": "3b8f6c1e-4c1a-4d0e-9a59-2f0d6f0b9c11"
  }'`;
}

export function uploadPartsExample(apiUrl: string) {
  return `const { upload, multipart } = await createResponse.json();
const etags = [];
for (let i = 0; i < multipart.partUrls.length; i++) {
  const chunk = file.slice(i * multipart.partSize, (i + 1) * multipart.partSize);
  const res = await fetch(multipart.partUrls[i], { method: 'PUT', body: chunk });
  etags.push(res.headers.get('ETag'));
}

await fetch(\`${apiUrl}/channels/\${channelId}/uploads/\${upload.id}/complete\`, {
  method: 'POST',
  headers: {
    Authorization: \`Bearer \${apiKey}\`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    multipart: { id: multipart.id, key: multipart.key },
    partETags: etags,
  }),
});`;
}
