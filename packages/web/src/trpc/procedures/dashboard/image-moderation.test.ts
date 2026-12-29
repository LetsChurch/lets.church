import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const s3 = vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://unused:unused@127.0.0.1:1/unused';
  return {
    down: new Set<string>(),
    hung: new Set<string>(),
    deleted: [] as string[],
  };
});

vi.mock('@letschurch/s3/locations', () => {
  const location = (id: string, configured = true) => ({
    id,
    configured: { PUBLIC: configured },
    public: {
      deleteFile: async (path: string) => {
        if (!configured || s3.down.has(id)) throw new Error(`${id} is down`);
        if (s3.hung.has(id)) await new Promise(() => {});
        s3.deleted.push(`${id}/${path}`);
      },
    },
  });
  const all = [location('old'), location('live'), location('ingest', false)];
  return {
    listLocations: () => all,
    getLocation: (id: string) => all.find((l) => l.id === id),
  };
});

const { deleteImageCopies, deleteLiveImage } =
  await import('./image-moderation');

const image = { path: 'a/avatar.png', location: 'live' };

beforeEach(() => {
  s3.down.clear();
  s3.hung.clear();
  s3.deleted.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

test('deletes the copy on the site, then those storage moves left', async () => {
  await deleteLiveImage(image);
  expect(s3.deleted).toEqual(['live/a/avatar.png']);
  expect(await deleteImageCopies(image)).toEqual([]);
  expect(s3.deleted).toEqual(['live/a/avatar.png', 'old/a/avatar.png']);
});

test('fails when the copy on the site cannot be deleted', async () => {
  s3.down.add('live');
  await expect(deleteLiveImage(image)).rejects.toThrow('live is down');
});

test('reports another location that is down', async () => {
  s3.down.add('old');
  expect(await deleteImageCopies(image)).toMatchObject([{ location: 'old' }]);
});

test('gives up on a location that never answers', async () => {
  vi.useFakeTimers();
  s3.hung.add('old').add('live');
  const copies = deleteImageCopies(image);
  const live = expect(deleteLiveImage(image)).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await copies).toMatchObject([{ location: 'old' }]);
  await live;
});
