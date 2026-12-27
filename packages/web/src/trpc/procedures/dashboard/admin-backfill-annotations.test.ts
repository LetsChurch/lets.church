import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Context } from '@/trpc/context';

const mocks = vi.hoisted(() => ({
  cancel: vi.fn(),
  count: vi.fn(),
  failure: vi.fn(),
  progress: vi.fn(),
  run: vi.fn(),
  start: vi.fn(),
}));

vi.mock('@letschurch/temporal/util/annotation-backfill', () => ({
  countPendingAnnotationBackfill: mocks.count,
}));
vi.mock('@/temporal', () => ({
  cancelBackfillAnnotations: mocks.cancel,
  getBackfillAnnotationsFailure: mocks.failure,
  getBackfillAnnotationsProgress: mocks.progress,
  getBackfillAnnotationsRun: mocks.run,
  startBackfillAnnotations: mocks.start,
}));
vi.mock('@/util/maintenance', () => ({
  getMaintenanceConfig: async () => ({ maintenanceMode: false }),
}));
vi.mock('@/util/logger', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) },
}));

import { adminBackfillAnnotationsRouter } from './admin-backfill-annotations';

const caller = (role: 'ADMIN' | 'USER' = 'ADMIN') =>
  adminBackfillAnnotationsRouter.createCaller({
    isSiteAdmin: role === 'ADMIN',
    req: new Request('http://localhost/trpc'),
    resHeaders: new Headers(),
    session: { appUserId: 'user', appUser: { id: 'user', role } },
  } as unknown as Context);

const since = '2026-12-23T00:00:00.000Z';
const input = { since, strategy: 'whole-sermon' as const, limit: 100 };

beforeEach(() => vi.resetAllMocks());

describe('adminBackfillAnnotationsRouter', () => {
  it('refuses everyone but admins', async () => {
    const user = caller('USER');
    for (const call of [
      () => user.getRun(),
      () => user.getProgress(),
      () => user.getRemaining({ since }),
      () => user.start(input),
      () => user.cancel(),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.cancel).not.toHaveBeenCalled();
  });

  it('starts a run with exactly the options given', async () => {
    await caller().start(input);
    expect(mocks.start).toHaveBeenCalledWith(input);
  });

  it.each([
    { ...input, since: '2999-01-01T00:00:00.000Z' },
    { ...input, since: 'yesterday' },
    { ...input, limit: 0 },
    { ...input, strategy: 'window' as never },
  ])('refuses %j without starting anything', async (bad) => {
    await expect(caller().start(bad)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it('says so when a run is already going', async () => {
    const error = new Error('started');
    error.name = 'WorkflowExecutionAlreadyStartedError';
    mocks.start.mockRejectedValue(error);
    await expect(caller().start(input)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
  });

  it('gives the reason only for a run that failed', async () => {
    mocks.failure.mockResolvedValue('out of credit');
    mocks.run.mockResolvedValueOnce({ status: 'running', options: null });
    await expect(caller().getRun()).resolves.toMatchObject({ failure: null });
    mocks.run.mockResolvedValueOnce({ status: 'failed', options: null });
    await expect(caller().getRun()).resolves.toMatchObject({
      failure: 'out of credit',
    });
    mocks.run.mockResolvedValueOnce(null);
    await expect(caller().getRun()).resolves.toBeNull();
  });
});
