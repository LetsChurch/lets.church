import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  screenCommentModeration: vi.fn(),
  judgeCommentModeration: vi.fn(),
  buildCommentModerationAlertEmail: vi.fn(),
  sendEmail: vi.fn(async () => undefined),
  triggerPagerDutyAlert: vi.fn(async () => undefined),
  patched: vi.fn((_id: string) => true),
}));

vi.mock('@temporalio/workflow', () => {
  class CancelledFailure extends Error {}
  class ContinueAsNew extends Error {}
  class ApplicationFailure extends Error {
    constructor(
      message: string,
      readonly type: string,
    ) {
      super(message);
    }
  }
  return {
    ActivityCancellationType: {},
    ApplicationFailure,
    CancelledFailure,
    ContinueAsNew,
    condition: vi.fn(async (fn: () => boolean) => fn()),
    isCancellation: (err: unknown) => err instanceof CancelledFailure,
    log: { warn: vi.fn() },
    patched: mocks.patched,
    proxyActivities: () =>
      new Proxy(
        {},
        { get: (_t, name: string) => mocks[name as keyof typeof mocks] },
      ),
    setCurrentDetails: vi.fn(),
    workflowInfo: () => ({ workflowId: 'moderateComment:post:c1' }),
  };
});

const { ApplicationFailure, CancelledFailure } =
  (await import('@temporalio/workflow')) as never as {
    ApplicationFailure: new (message: string, type: string) => Error;
    CancelledFailure: new (message: string) => Error;
  };
const { moderateCommentWorkflow } = await import('./moderate-comment');

/** Like a Temporal ActivityFailure: a generic message wrapping the real one. */
function activityFailure(cause: Error): Error {
  return new Error('Activity task failed', { cause });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.screenCommentModeration.mockResolvedValue({
    outcome: 'screened',
    flagged: true,
    needsJudgement: true,
  });
  mocks.judgeCommentModeration.mockResolvedValue({
    outcome: 'judged',
    decision: 'reject',
  });
  mocks.buildCommentModerationAlertEmail.mockResolvedValue({ to: 'a' });
});

describe('moderateCommentWorkflow paging', () => {
  test('a screen that fails for good pages, keyed by failure type, and still fails', async () => {
    const error = activityFailure(
      new ApplicationFailure('Jev refused the key', 'JevAuthRejected'),
    );
    mocks.screenCommentModeration.mockRejectedValue(error);

    await expect(moderateCommentWorkflow('c1')).rejects.toBe(error);
    expect(mocks.triggerPagerDutyAlert).toHaveBeenCalledOnce();
    expect(mocks.triggerPagerDutyAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        dedupKey: 'moderation:screen-comment:JevAuthRejected',
        severity: 'error',
        summary:
          'Moderation screen-comment failed (JevAuthRejected): Jev refused the key',
        component: 'moderation',
      }),
    );
  });

  test('a second opinion that runs out of retries pages after the alert goes out', async () => {
    const error = activityFailure(new Error('Flex timed out'));
    mocks.judgeCommentModeration.mockRejectedValue(error);

    await expect(moderateCommentWorkflow('c1', { notify: true })).rejects.toBe(
      error,
    );
    expect(mocks.sendEmail).toHaveBeenCalledOnce();
    expect(mocks.triggerPagerDutyAlert).toHaveBeenCalledWith(
      expect.objectContaining({ dedupKey: 'moderation:judge-comment:Error' }),
    );
  });

  test('a failed alert email pages as a warning without failing the run', async () => {
    mocks.sendEmail.mockRejectedValue(activityFailure(new Error('SMTP down')));

    await expect(
      moderateCommentWorkflow('c1', { notify: true }),
    ).resolves.toMatchObject({ judgement: { decision: 'reject' } });
    expect(mocks.triggerPagerDutyAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        dedupKey: 'moderation:alert-email:Error',
        severity: 'warning',
      }),
    );
  });

  test('a failure specific to one comment pages only as a warning', async () => {
    mocks.screenCommentModeration.mockRejectedValue(
      activityFailure(
        new ApplicationFailure(
          'Jev rejected the request',
          'JevRequestRejected',
        ),
      ),
    );
    await expect(moderateCommentWorkflow('c1')).rejects.toBeDefined();
    expect(mocks.triggerPagerDutyAlert).toHaveBeenCalledWith(
      expect.objectContaining({ severity: 'warning' }),
    );
  });

  test('cancellation is not paged', async () => {
    const error = new CancelledFailure('cancelled');
    mocks.screenCommentModeration.mockRejectedValue(error);

    await expect(moderateCommentWorkflow('c1')).rejects.toBe(error);
    expect(mocks.triggerPagerDutyAlert).not.toHaveBeenCalled();
  });

  test('a failed page never replaces the original error', async () => {
    const error = activityFailure(new Error('Jev down'));
    mocks.screenCommentModeration.mockRejectedValue(error);
    mocks.triggerPagerDutyAlert.mockRejectedValue(new Error('PD down'));

    await expect(moderateCommentWorkflow('c1')).rejects.toBe(error);
  });

  test('a run started before paging existed replays without paging', async () => {
    mocks.patched.mockReturnValue(false);
    const error = activityFailure(new Error('Jev down'));
    mocks.screenCommentModeration.mockRejectedValue(error);

    await expect(moderateCommentWorkflow('c1')).rejects.toBe(error);
    expect(mocks.triggerPagerDutyAlert).not.toHaveBeenCalled();
    mocks.patched.mockReturnValue(true);
  });

  test('a clear screen pages nothing', async () => {
    mocks.screenCommentModeration.mockResolvedValue({
      outcome: 'screened',
      flagged: false,
      needsJudgement: false,
    });
    await moderateCommentWorkflow('c1', { notify: true });
    expect(mocks.triggerPagerDutyAlert).not.toHaveBeenCalled();
  });

  test('a retried screen that finds its own flag still emails the admin', async () => {
    mocks.screenCommentModeration.mockResolvedValue({
      outcome: 'unchanged',
      needsJudgement: true,
    });
    await moderateCommentWorkflow('c1', { notify: true });
    expect(mocks.buildCommentModerationAlertEmail).toHaveBeenCalledWith('c1');
    expect(mocks.sendEmail).toHaveBeenCalledOnce();
  });
});
