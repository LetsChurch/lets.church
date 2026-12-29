import {
  AppApiKey,
  AppSession,
  AppUser,
  OidcAuthorizationCode,
  OidcRefreshToken,
} from '@letschurch/db';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { deleteUserAccount } from './delete-user';

const mocks = vi.hoisted(() => ({
  apiKeySet: vi.fn(),
  apiKeyWhere: vi.fn(),
  authorizationCodeWhere: vi.fn(),
  delete: vi.fn(),
  refreshSet: vi.fn(),
  refreshWhere: vi.fn(),
  sessionSet: vi.fn(),
  sessionWhere: vi.fn(),
  transaction: vi.fn(),
  update: vi.fn(),
  userReturning: vi.fn(),
  userSet: vi.fn(),
  userWhere: vi.fn(),
}));

vi.mock('@/util/oidc/backchannel-logout', () => ({
  sendBackchannelLogout: vi.fn(async () => {}),
}));

const syncListmonkUser = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/util/listmonk-sync', () => ({ syncListmonkUser }));

vi.mock('@letschurch/db', async () => {
  // The hoisted mock needs the real schema objects without importing the
  // connection-bearing package entry before DATABASE_URL can be replaced.
  const schema = await import('@letschurch/db/schema');
  return {
    ...schema,
    db: { transaction: mocks.transaction },
  };
});

const actingAdminId = '00000000-0000-4000-8000-000000000001';
const appUserId = '00000000-0000-4000-8000-000000000002';

beforeEach(() => {
  vi.clearAllMocks();

  mocks.userReturning.mockResolvedValue([{ id: appUserId }]);
  mocks.userWhere.mockReturnValue({ returning: mocks.userReturning });
  mocks.userSet.mockReturnValue({ where: mocks.userWhere });
  mocks.sessionWhere.mockResolvedValue([]);
  mocks.sessionSet.mockReturnValue({ where: mocks.sessionWhere });
  mocks.authorizationCodeWhere.mockResolvedValue([]);
  mocks.delete.mockReturnValue({ where: mocks.authorizationCodeWhere });
  mocks.refreshWhere.mockResolvedValue([]);
  mocks.refreshSet.mockReturnValue({ where: mocks.refreshWhere });
  mocks.apiKeyWhere.mockResolvedValue([]);
  mocks.apiKeySet.mockReturnValue({ where: mocks.apiKeyWhere });
  mocks.update
    .mockReturnValueOnce({ set: mocks.userSet })
    .mockReturnValueOnce({ set: mocks.sessionSet })
    .mockReturnValueOnce({ set: mocks.refreshSet })
    .mockReturnValueOnce({ set: mocks.apiKeySet });
  mocks.transaction.mockImplementation(async (callback) =>
    callback({
      delete: mocks.delete,
      update: mocks.update,
      // revokeApiKeysForUser takes the shared per-user advisory lock first.
      execute: vi.fn(),
    }),
  );
});

describe('deleteUserAccount', () => {
  it('soft-deletes the user and revokes every renewable credential atomically', async () => {
    await expect(
      deleteUserAccount({ actingAdminId, appUserId }),
    ).resolves.toBeUndefined();

    expect(mocks.transaction).toHaveBeenCalledOnce();
    expect(mocks.update).toHaveBeenNthCalledWith(1, AppUser);
    expect(mocks.update).toHaveBeenNthCalledWith(2, AppSession);
    expect(mocks.delete).toHaveBeenCalledWith(OidcAuthorizationCode);
    expect(mocks.update).toHaveBeenNthCalledWith(3, OidcRefreshToken);
    expect(mocks.update).toHaveBeenNthCalledWith(4, AppApiKey);

    const userUpdate = mocks.userSet.mock.calls[0]?.[0];
    const sessionUpdate = mocks.sessionSet.mock.calls[0]?.[0];
    const refreshUpdate = mocks.refreshSet.mock.calls[0]?.[0];
    const apiKeyUpdate = mocks.apiKeySet.mock.calls[0]?.[0];
    expect(userUpdate).toEqual({
      deletedAt: expect.any(Date),
      updatedAt: expect.any(Date),
    });
    expect(userUpdate.deletedAt).toBe(userUpdate.updatedAt);
    expect(sessionUpdate).toEqual({ deletedAt: userUpdate.deletedAt });
    expect(refreshUpdate).toEqual({ revokedAt: userUpdate.deletedAt });
    expect(apiKeyUpdate).toEqual({ revokedAt: userUpdate.deletedAt });
    expect(syncListmonkUser).toHaveBeenCalledExactlyOnceWith(appUserId);
  });

  it('rejects self-deletion before opening a transaction', async () => {
    await expect(
      deleteUserAccount({
        actingAdminId,
        appUserId: actingAdminId,
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'You cannot delete yourself.',
    });

    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('reports missing and already-deleted users as not found', async () => {
    mocks.userReturning.mockResolvedValue([]);

    await expect(
      deleteUserAccount({ actingAdminId, appUserId }),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'User not found',
    });

    expect(mocks.update).toHaveBeenCalledOnce();
    expect(mocks.sessionSet).not.toHaveBeenCalled();
    expect(mocks.delete).not.toHaveBeenCalled();
  });
});
