import { createFileRoute, Link } from '@tanstack/react-router';
import { createServerFn } from '@tanstack/react-start';

import {
  API_ERROR_EXAMPLE,
  API_ERRORS,
  API_LIMITS,
  createUploadExample,
  uploadPartsExample,
} from '@/api/guide';
import { API_SCOPE_CATEGORIES } from '@/api/scopes';

const API_URL = 'https://lets.church/api/v1';
const SPEC_URL = `${API_URL}/openapi.json`;

type ReferenceOperation = {
  method: string;
  path: string;
  summary: string;
  description: string | null;
  scope: string | null;
};

type ReferenceGroup = { tag: string; operations: Array<ReferenceOperation> };

const METHOD_ORDER = ['get', 'post', 'put', 'patch', 'delete'];

// The operation list, read from the OpenAPI snapshot (the contract CI keeps in
// step with the router) on the server, so the page lists exactly what the API
// serves without shipping the whole document to the browser.
const $getApiReference = createServerFn({ method: 'GET' }).handler(
  async (): Promise<Array<ReferenceGroup>> => {
    const { default: spec } = await import('../../../../openapi/api.json');
    const tags = (spec.tags ?? []).map((tag) => tag.name);
    const groups = new Map<string, Array<ReferenceOperation>>(
      tags.map((tag) => [tag, []]),
    );
    for (const [path, item] of Object.entries(spec.paths)) {
      for (const method of METHOD_ORDER) {
        const operation = (item as Record<string, unknown>)[method] as
          | {
              summary?: string;
              description?: string;
              tags?: Array<string>;
              security?: Array<{ bearer?: Array<string> }>;
            }
          | undefined;
        if (!operation) {
          continue;
        }
        const tag = operation.tags?.[0] ?? 'Other';
        const list = groups.get(tag) ?? [];
        list.push({
          method: method.toUpperCase(),
          path,
          summary: operation.summary ?? '',
          description: operation.description ?? null,
          scope: operation.security?.[0]?.bearer?.[0] ?? null,
        });
        groups.set(tag, list);
      }
    }
    return [...groups]
      .filter(([, operations]) => operations.length > 0)
      .map(([tag, operations]) => ({ tag, operations }));
  },
);

export const Route = createFileRoute('/_main/about/api')({
  component: RouteComponent,
  loader: () => $getApiReference(),
  head: () => ({
    meta: [
      { title: "Let's Church API - Let's Church" },
      {
        name: 'description',
        content:
          "Upload sermons to your Let's Church channel and manage their details, series and speakers from your own scripts and tools with the Let's Church API.",
      },
    ],
    links: [
      { rel: 'canonical', href: 'https://lets.church/about/api' },
      {
        rel: 'alternate',
        type: 'text/plain',
        href: '/about/api/llms.txt',
        title: 'For AI assistants',
      },
    ],
  }),
});

function RouteComponent() {
  const reference = Route.useLoaderData();

  return (
    <div className="prose prose-lg dark:prose-invert mx-auto max-w-4xl px-4 py-8">
      <h2>Let's Church API</h2>
      <p>
        The Let's Church API lets your own scripts and tools upload sermons to
        your channel and manage them: their details, series, speakers and
        thumbnails. It's how you can send recordings to Let's Church straight
        from your church's workflow, or move a library over from another
        platform.
      </p>
      <p>The API lives at:</p>
      <pre>
        <code>{API_URL}</code>
      </pre>
      <p>
        Its full description is an OpenAPI 3.1 document at{' '}
        <a href={SPEC_URL}>
          <code>{SPEC_URL}</code>
        </a>
        . Most languages have tools that generate a client from it, and tools
        like Postman can import it. Using an AI assistant? Point it at{' '}
        <a href="/about/api/llms.txt">
          <code>/about/api/llms.txt</code>
        </a>
        , this guide and the full reference as plain text.
      </p>

      <h3>Get an API key</h3>
      <ol>
        <li>
          Sign in and open{' '}
          <Link to="/dashboard/account/security">
            Account → Security → API keys
          </Link>
          .
        </li>
        <li>
          Choose <strong>Create key</strong>, name it after where it will be
          used, and pick what it may do (see <a href="#scopes">Scopes</a>). You
          can limit it to some of your channels and choose when it expires.
        </li>
        <li>
          Copy the key. It's shown only once, so keep it somewhere safe, like a
          password manager or your CI's secret store.
        </li>
      </ol>
      <p>
        A key acts as you. It can never do more than you can do in the
        dashboard, and its permissions and channels narrow that further. If a
        key leaks, delete it on the same page; it stops working right away.
      </p>

      <h3>Authenticate</h3>
      <p>Send the key in the Authorization header of every request:</p>
      <pre>
        <code>{`curl ${API_URL}/me -H "Authorization: Bearer $LC_API_KEY"`}</code>
      </pre>
      <p>
        <code>GET /me</code> returns your username and the channels you can
        upload to, with their ids. Most operations take a channel id in the
        path.
      </p>

      <h3 id="scopes">Scopes</h3>
      <p>
        Each key has a set of scopes. Every operation needs one; a key without
        it gets 403 with the missing scope named.
      </p>
      <table>
        <thead>
          <tr>
            <th>Scope</th>
            <th>Allows</th>
          </tr>
        </thead>
        <tbody>
          {API_SCOPE_CATEGORIES.flatMap((category) =>
            category.scopes.map((entry) => (
              <tr key={entry.scope}>
                <td>
                  <code>{entry.scope}</code>
                </td>
                <td>{entry.label}</td>
              </tr>
            )),
          )}
        </tbody>
      </table>

      <h3>Upload a sermon</h3>
      <p>
        Files go straight to storage in parts, so large recordings upload
        quickly and a failed part can be sent again without starting over.
      </p>
      <ol>
        <li>
          <strong>Create the upload.</strong>{' '}
          <code>POST /channels/{'{channelId}'}/uploads</code> with its title and
          other details, plus the file's name, type and size. The response holds
          the new upload and a <code>multipart</code> object: a{' '}
          <code>partSize</code> and one upload URL per part.
        </li>
        <li>
          <strong>Send the parts.</strong> Split the file into{' '}
          <code>partSize</code> pieces (the last may be smaller),{' '}
          <code>PUT</code> each piece to its URL, and keep each response's{' '}
          <code>ETag</code> header. The URLs work for 12 hours.
        </li>
        <li>
          <strong>Complete it.</strong>{' '}
          <code>POST …/uploads/{'{uploadId}'}/complete</code> with the{' '}
          <code>multipart</code> id and key and the ETags in order. Processing
          starts: transcoding, then the transcript.
        </li>
        <li>
          <strong>Check on it.</strong>{' '}
          <code>GET …/uploads/{'{uploadId}'}</code> shows its status. Once the
          transcript is ready you can attribute speakers.
        </li>
      </ol>
      <pre>
        <code>{createUploadExample(API_URL)}</code>
      </pre>
      <pre>
        <code>{uploadPartsExample(API_URL)}</code>
      </pre>
      <p>
        A custom thumbnail works the same way, through <code>…/thumbnail</code>{' '}
        and <code>…/thumbnail/complete</code>, and must be completed before the
        file upload is: after that the upload no longer accepts one. To give up
        on an upload, <code>…/abort</code> deletes it. An upload whose file
        never arrives is deleted automatically after two days.
      </p>
      <p>
        Moving a library from another platform?{' '}
        <code>POST /channels/{'{channelId}'}/uploads/find-duplicates</code>{' '}
        checks up to 100 videos at a time against what's already on your
        channel, so you can skip the ones you've uploaded before.
      </p>

      <h3>Retrying safely</h3>
      <p>
        Networks fail, so retry. The operations that create something take an
        optional <code>idempotencyKey</code>: a UUID you make once for each
        thing you create and send again, unchanged, on every retry.
      </p>
      <ul>
        <li>
          A retry with the same key gets the original result instead of a second
          upload. A retried upload comes back with fresh part URLs.
        </li>
        <li>
          409 means the first request with that key is still running. Wait a
          moment and retry.
        </li>
        <li>
          422 means the key was already used for something else. Make a new key
          for each new thing.
        </li>
        <li>Keys are remembered for 24 hours.</li>
      </ul>
      <p>
        Edits and completing an upload are safe to retry as they are. A retried
        cancel succeeds while the delete is still running and returns 404 once
        the upload is gone, so treat that 404 as done.
      </p>

      <h3>Errors</h3>
      <p>Errors come back as JSON:</p>
      <pre>
        <code>{API_ERROR_EXAMPLE}</code>
      </pre>
      <table>
        <thead>
          <tr>
            <th>Status</th>
            <th>Meaning</th>
          </tr>
        </thead>
        <tbody>
          {API_ERRORS.map((error) => (
            <tr key={error.status}>
              <td>{error.status}</td>
              <td>{error.when}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h3>Limits</h3>
      <ul>
        {API_LIMITS.map((limit) => (
          <li key={limit}>{limit}</li>
        ))}
      </ul>

      <h3>Operations</h3>
      <p>
        Every operation, with the scope it needs. The{' '}
        <a href={SPEC_URL}>OpenAPI document</a> has the request and response
        details.
      </p>
      {reference.map((group) => (
        <section key={group.tag}>
          <h4>{group.tag}</h4>
          <dl>
            {group.operations.map((operation) => (
              <div key={`${operation.method} ${operation.path}`}>
                <dt>
                  <code>
                    {operation.method} {operation.path}
                  </code>
                </dt>
                <dd>
                  <strong>{operation.summary}.</strong>
                  {operation.description ? ` ${operation.description}` : ''}
                  {operation.scope ? (
                    <>
                      {' '}
                      Scope: <code>{operation.scope}</code>.
                    </>
                  ) : null}
                </dd>
              </div>
            ))}
          </dl>
        </section>
      ))}

      <p>
        Questions, or something the API should do? Email us at{' '}
        <a href="mailto:contact@lets.church">contact@lets.church</a>
      </p>
    </div>
  );
}
