import { beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  executeChild: vi.fn(async (): Promise<unknown> => undefined),
  getFinalizedUploadKey: vi.fn(async () => 'upload-1/key'),
  patched: vi.fn(() => true),
  recordTranscriptPipelineVersion: vi.fn(async () => undefined),
  storeTranscriptParagraphs: vi.fn(),
}));

vi.mock('@temporalio/workflow', () => ({
  executeChild: mocks.executeChild,
  patched: mocks.patched,
  proxyActivities: () => mocks,
}));
vi.mock('./annotate-transcript', () => ({ annotateTranscriptWorkflow: {} }));
vi.mock('./index-document', () => ({ indexDocumentWorkflow: {} }));
vi.mock('./summarize-upload', () => ({ summarizeUploadWorkflow: {} }));

import { rebuildTranscriptParagraphsWorkflow } from './rebuild-transcript-paragraphs';

beforeEach(() => vi.clearAllMocks());

test.each([
  ['a current transcript', false, 1],
  ['an older one', true, 0],
  ["one an older worker doesn't say that of", undefined, 0],
])('%s keeps its version when rebuilt', async (_, outdated, times) => {
  mocks.storeTranscriptParagraphs.mockResolvedValue({
    changed: true,
    outdated,
  });
  await rebuildTranscriptParagraphsWorkflow('upload-1');
  expect(mocks.recordTranscriptPipelineVersion).toHaveBeenCalledTimes(times);
});

test('a rebuild from before the change runs no new activities', async () => {
  mocks.patched.mockReturnValueOnce(false);
  mocks.storeTranscriptParagraphs.mockResolvedValue({ changed: true });
  await rebuildTranscriptParagraphsWorkflow('upload-1');
  expect(mocks.getFinalizedUploadKey).not.toHaveBeenCalled();
  expect(mocks.recordTranscriptPipelineVersion).not.toHaveBeenCalled();
});

test('a rebuild that fails to annotate leaves the version put back', async () => {
  mocks.storeTranscriptParagraphs.mockResolvedValue({
    changed: true,
    outdated: false,
  });
  mocks.executeChild.mockRejectedValueOnce(new Error('no annotations'));
  await expect(rebuildTranscriptParagraphsWorkflow('upload-1')).rejects.toThrow(
    'no annotations',
  );
  expect(mocks.recordTranscriptPipelineVersion).not.toHaveBeenCalled();
});
