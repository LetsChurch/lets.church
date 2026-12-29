import { beforeEach, expect, test, vi } from 'vitest';

const { inserted, selects, images, jev, stored } = vi.hoisted(() => ({
  /** The locations that have the image's file. */
  stored: new Set<string>(),
  inserted: [] as Record<string, unknown>[],
  /**
   * What each query returns, in order: the existing screen, the owner, and the
   * owner again once Jev has answered.
   */
  selects: [] as unknown[][],
  images: vi.fn(),
  jev: vi.fn(),
}));

vi.mock('@letschurch/db', () => {
  const query: object = new Proxy(
    {},
    {
      get: (_, key) =>
        key === 'where'
          ? () => Promise.resolve(selects.shift() ?? [])
          : () => query,
    },
  );
  const table = new Proxy({}, { get: () => ({}) });
  return {
    db: {
      select: () => query,
      insert: () => ({
        values: (row: Record<string, unknown>) => {
          inserted.push(row);
          return { onConflictDoNothing: () => Promise.resolve() };
        },
      }),
    },
    AppUser: table,
    Channel: table,
    ImageModeration: table,
    Organization: table,
    UploadRecord: table,
  };
});
vi.mock('drizzle-orm', () => ({
  and: vi.fn(),
  eq: vi.fn(),
  isNull: vi.fn(),
  sql: vi.fn(),
}));
vi.mock('@letschurch/s3/locations', () => ({
  getLocation: (id: string) => ({
    public: {
      streamObjectToFile: () =>
        stored.has(id)
          ? Promise.resolve()
          : Promise.reject(new Error(`NoSuchKey in ${id}`)),
    },
  }),
}));
vi.mock('mkdirp', () => ({ mkdirp: vi.fn() }));
vi.mock('rimraf', () => ({ rimraf: vi.fn() }));
vi.mock('../../util/moderation-image', () => ({ moderationImages: images }));
vi.mock('../../util/jev', () => ({
  isJevConfigured: () => true,
  jevModelId: (model: string) => model,
}));
vi.mock('./create-upload-state', () => ({
  mapUploadTypeToStateType: () => 'ORGANIZATION_AVATAR',
}));
vi.mock('./moderate-upload', () => ({
  rethrowJevFailure: (error: unknown) => {
    throw error;
  },
  screenWithJev: jev,
}));

import screenImageModeration from './moderate-image';

const image = {
  path: 'org/organizationAvatar-x.png',
  imageType: 'organizationAvatar',
  targetId: 'org',
} as const;

const owner = { excluded: false, location: 'loc' };

beforeEach(() => {
  inserted.length = 0;
  stored.clear();
  stored.add('loc');
  selects.splice(0, selects.length, [], [owner], [owner]);
  images.mockReset();
  images.mockResolvedValue([Buffer.from('x')]);
  jev.mockReset();
  jev.mockImplementation(() =>
    Promise.resolve({
      decision: 'allow',
      decisionProbabilities: { allow: 1 },
      areas: { obscene: 0 },
    }),
  );
});

test('an image Jev allows is stored as clear', async () => {
  expect(await screenImageModeration(image)).toEqual({
    outcome: 'screened',
    flagged: false,
  });
  expect(inserted).toMatchObject([{ organizationId: 'org', status: 'CLEAR' }]);
});

test('nothing is asked about an image its owner no longer uses', async () => {
  selects[1] = [];
  expect(await screenImageModeration(image)).toEqual({
    outcome: 'skipped',
    reason: 'not-in-use',
  });
  expect(jev).not.toHaveBeenCalled();
  expect(inserted).toEqual([]);
});

test.each([
  ['deleted or replaced', [], 'not-in-use'],
  ['excluded', [{ ...owner, excluded: true }], 'channel-excluded'],
])('an image %s while Jev looks is not queued', async (_, after, reason) => {
  selects[2] = after;
  expect(await screenImageModeration(image)).toEqual({
    outcome: 'skipped',
    reason,
  });
  expect(jev).toHaveBeenCalled();
  expect(inserted).toEqual([]);
});

test('an image moved to other storage is read from there', async () => {
  stored.delete('loc');
  stored.add('new');
  selects[1] = [{ excluded: false, location: 'new' }];
  expect(await screenImageModeration(image)).toMatchObject({
    outcome: 'screened',
  });
});

test('an image in use whose file is missing is not passed over', async () => {
  stored.clear();
  await expect(screenImageModeration(image)).rejects.toThrow('NoSuchKey');
  expect(inserted).toEqual([]);
});

test('a flagged image waits for an admin', async () => {
  jev.mockResolvedValue({
    decision: 'allow',
    decisionProbabilities: { allow: 0.6 },
    areas: { obscene: 0.9 },
  });
  expect(await screenImageModeration(image)).toMatchObject({ flagged: true });
  expect(inserted).toMatchObject([{ status: 'PENDING' }]);
});
