import { askJev } from '../activities/background/moderate-upload';
import type { ReadPage } from '../browser/page-reader';
import { approvalQuestions } from '../util/approval-questions';
import { clipText } from '../util/clip-text';
import {
  isJevConfigured,
  JevBadResponseError,
  JevInputTooLargeError,
} from '../util/jev';
import { type ApprovalSubmission, describeSubmission } from './submission';

// About 15k tokens of English, leaving room for the questions in Jev's 32k.
const START_CHARS = 60_000;
const MIN_CHARS = 8_000;

/** An even share of the budget each, so one long page can't crowd out the rest. */
export function sharePages(
  pages: ReadonlyArray<Pick<ReadPage, 'url' | 'title' | 'text'>>,
  maxChars: number,
) {
  const each = Math.floor(maxChars / Math.max(1, pages.length));
  return pages.map((p) => ({
    url: p.url,
    title: p.title,
    text: clipText(p.text, each),
  }));
}

/**
 * Jev's own reading of the pages the agent opened: each question's
 * probability. Null when no page loaded or there's no key.
 */
export async function screenPages(
  submission: ApprovalSubmission,
  pages: ReadonlyArray<ReadPage>,
): Promise<Record<string, number> | null> {
  const readable = pages.filter((p) => p.text.length > 0);
  // Error pages are still screened, or a site could hide a page behind a 404,
  // but reading nothing else isn't a clean result.
  const loaded = readable.some((p) => p.status === null || p.status < 400);
  if (!isJevConfigured() || !loaded) return null;
  const questions = approvalQuestions();
  for (let maxChars = START_CHARS; ; maxChars = Math.floor(maxChars / 2)) {
    try {
      const response = await askJev({
        activity: 'screenApproval',
        uploadRecordId: null,
        questions,
        state: {
          request: describeSubmission(submission),
          pages: sharePages(readable, maxChars),
        },
      });
      return Object.fromEntries(
        Object.keys(questions).map((id) => {
          const answer = response.answers[id];
          if (answer?.type !== 'noul') {
            throw new JevBadResponseError(`Jev did not answer ${id}`);
          }
          return [id, answer.noul];
        }),
      );
    } catch (error) {
      if (error instanceof JevInputTooLargeError && maxChars / 2 >= MIN_CHARS) {
        continue;
      }
      throw error;
    }
  }
}
