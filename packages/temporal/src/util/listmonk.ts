import { z } from 'zod';

// The parts of listmonk's subscriber API the Users list needs
// (docs/listmonk.md). Checked against listmonk 5.1.

const envSchema = z.object({
  LISTMONK_INTERNAL_URL: z.string().optional(),
  LISTMONK_API_USER: z.string().optional(),
  LISTMONK_API_TOKEN: z.string().optional(),
  LISTMONK_USERS_LIST_ID: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.coerce.number().int().positive().optional(),
  ),
});

const subscriberSchema = z.object({
  id: z.number(),
  email: z.string(),
  name: z.string(),
  status: z.enum(['enabled', 'disabled', 'blocklisted']),
  attribs: z.record(z.string(), z.unknown()).nullable(),
  lists: z
    .array(
      z.object({
        id: z.number(),
        subscription_status: z.enum([
          'unconfirmed',
          'confirmed',
          'unsubscribed',
        ]),
      }),
    )
    .nullable()
    .transform((lists) => lists ?? []),
});

export type Subscriber = z.infer<typeof subscriberSchema>;

const oneSchema = z.object({ data: subscriberSchema });
const manySchema = z.object({
  data: z.object({
    results: z
      .array(subscriberSchema)
      .nullable()
      .transform((results) => results ?? []),
  }),
});

/** Has no response text or query: both can hold an email address. */
export class ListmonkError extends Error {
  constructor(
    method: string,
    path: string,
    readonly status: number,
  ) {
    super(`listmonk ${method} ${path.split('?')[0]} failed: ${status}`);
    this.name = 'ListmonkError';
  }

  /** listmonk answered, and refused this request in particular. */
  get refused() {
    return this.status >= 400 && this.status < 500;
  }
}

export type Listmonk = ReturnType<typeof createListmonk>;

/** A client for the Users list, or null where it isn't configured. */
export function listmonkFromEnv(): Listmonk | null {
  const env = envSchema.parse(process.env);
  if (
    !env.LISTMONK_INTERNAL_URL ||
    !env.LISTMONK_API_USER ||
    !env.LISTMONK_API_TOKEN ||
    !env.LISTMONK_USERS_LIST_ID
  ) {
    return null;
  }
  return createListmonk({
    url: env.LISTMONK_INTERNAL_URL,
    user: env.LISTMONK_API_USER,
    token: env.LISTMONK_API_TOKEN,
    usersListId: env.LISTMONK_USERS_LIST_ID,
  });
}

export function createListmonk({
  url,
  user,
  token,
  usersListId,
}: {
  url: string;
  user: string;
  token: string;
  usersListId: number;
}) {
  const authorization = `Basic ${Buffer.from(`${user}:${token}`).toString('base64')}`;

  async function send(method: string, path: string, body?: unknown) {
    return fetch(`${url}${path}`, {
      method,
      headers: {
        Authorization: authorization,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  }

  async function request(method: string, path: string, body?: unknown) {
    const response = await send(method, path, body);
    if (!response.ok) throw new ListmonkError(method, path, response.status);
    return response.json();
  }

  async function changeUsersList(
    subscriberId: number,
    change: { action: 'add'; status: string } | { action: 'remove' },
  ) {
    await request('PUT', '/api/subscribers/lists', {
      ids: [subscriberId],
      target_list_ids: [usersListId],
      ...change,
    });
  }

  async function get(id: number): Promise<Subscriber | null> {
    const path = `/api/subscribers/${id}`;
    const response = await send('GET', path);
    if (!response.ok) {
      // An unknown id is a 400 here, told apart only by its message.
      const missing =
        response.status === 404 ||
        (response.status === 400 &&
          (await response.text()).includes('not found'));
      if (missing) return null;
      throw new ListmonkError('GET', path, response.status);
    }
    return oneSchema.parse(await response.json()).data;
  }

  return {
    usersListId,

    get,

    async findByEmail(email: string): Promise<Subscriber | null> {
      // `query` is an SQL condition, so the address is quoted as a literal.
      const literal = `'${email.toLowerCase().replaceAll("'", "''")}'`;
      const query = new URLSearchParams({
        query: `LOWER(subscribers.email) = ${literal}`,
      });
      const { data } = manySchema.parse(
        await request('GET', `/api/subscribers?${query}`),
      );
      return data.results[0] ?? null;
    },

    async all(): Promise<Subscriber[]> {
      return manySchema.parse(
        await request('GET', '/api/subscribers?per_page=all'),
      ).data.results;
    },

    /** Create a subscriber on the Users list. */
    async create(email: string): Promise<Subscriber> {
      return oneSchema.parse(
        await request('POST', '/api/subscribers', {
          email,
          name: email.split('@')[0],
          status: 'enabled',
          lists: [usersListId],
          preconfirm_subscriptions: true,
        }),
      ).data;
    },

    /**
     * Move a subscriber to another address. This replaces the whole record: a
     * list left out here is one they are dropped from. So it starts from a
     * fresh copy, or it would undo what they changed in listmonk since. Their
     * status on each list is kept. If they never confirmed the newsletter,
     * listmonk sends its confirmation email to the new address.
     */
    async setEmail(id: number, email: string) {
      const subscriber = await get(id);
      if (!subscriber) throw new Error(`listmonk subscriber ${id} is gone`);
      await request('PUT', `/api/subscribers/${id}`, {
        email,
        name: subscriber.name,
        status: subscriber.status,
        attribs: subscriber.attribs ?? {},
        lists: subscriber.lists.map((list) => list.id),
      });
    },

    setOnUsersList: (id: number, status: 'confirmed' | 'unsubscribed') =>
      changeUsersList(id, { action: 'add', status }),

    removeFromUsersList: (id: number) =>
      changeUsersList(id, { action: 'remove' }),
  };
}
