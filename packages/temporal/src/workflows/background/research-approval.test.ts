import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  researchApproval: vi.fn(),
  failApprovalResearch: vi.fn(),
  buildApprovalRequestEmail: vi.fn(),
  sendEmail: vi.fn(),
  startChild: vi.fn(),
}));

vi.mock('@temporalio/workflow', () => {
  class CancelledFailure extends Error {}
  return {
    CancelledFailure,
    isCancellation: (err: unknown) => err instanceof CancelledFailure,
    log: { warn: vi.fn() },
    proxyActivities: () =>
      new Proxy(
        {},
        { get: (_t, name: string) => mocks[name as keyof typeof mocks] },
      ),
    ParentClosePolicy: { ABANDON: 'ABANDON' },
    setCurrentDetails: vi.fn(),
    startChild: mocks.startChild,
  };
});

const { CancelledFailure } = await import('@temporalio/workflow');
const { approvalRequestEmailWorkflow, researchApprovalWorkflow } =
  await import('./research-approval');

const subject = { kind: 'channel' as const, id: 'c1' };
const email = { subject: 'Approve channel: Grace' };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.researchApproval.mockResolvedValue({ outcome: 'complete' });
  mocks.failApprovalResearch.mockResolvedValue(undefined);
  mocks.buildApprovalRequestEmail.mockResolvedValue(email);
  mocks.startChild.mockImplementation(async (workflow, { args }) =>
    workflow(...args),
  );
});

describe('researchApprovalWorkflow', () => {
  test('emails the admin after the research', async () => {
    await researchApprovalWorkflow(subject, { notify: true });
    expect(mocks.sendEmail).toHaveBeenCalledWith({ kind: 'plaintext', email });
    expect(mocks.failApprovalResearch).not.toHaveBeenCalled();
    expect(mocks.startChild).toHaveBeenCalledWith(
      approvalRequestEmailWorkflow,
      expect.objectContaining({ parentClosePolicy: 'ABANDON' }),
    );
  });

  test('still emails when the research and recording its failure both fail', async () => {
    mocks.researchApproval.mockRejectedValue(new Error('no'));
    mocks.failApprovalResearch.mockRejectedValue(new Error('no'));
    await expect(
      researchApprovalWorkflow(subject, { notify: true }),
    ).resolves.toEqual({ outcome: 'failed' });
    expect(mocks.failApprovalResearch).toHaveBeenCalledWith(subject);
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
  });

  test('sends nothing on a re-run, or once deleted or approved', async () => {
    await researchApprovalWorkflow(subject);
    expect(mocks.startChild).not.toHaveBeenCalled();
    mocks.buildApprovalRequestEmail.mockResolvedValue(null);
    await approvalRequestEmailWorkflow(subject);
    mocks.researchApproval.mockResolvedValue({ outcome: 'missing' });
    await researchApprovalWorkflow(subject, { notify: true });
    expect(mocks.buildApprovalRequestEmail).toHaveBeenCalledTimes(1);
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  test('stops when cancelled', async () => {
    mocks.researchApproval.mockRejectedValue(new CancelledFailure('stop'));
    await expect(
      researchApprovalWorkflow(subject, { notify: true }),
    ).rejects.toThrow('stop');
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });
});
