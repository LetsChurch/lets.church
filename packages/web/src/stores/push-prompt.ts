import { atom } from 'nanostores';

export type PushPromptReason = 'follow' | 'comment';

/**
 * Set right after someone does the thing push would tell them about, which is
 * the only time we offer it. Written from event handlers only (browser).
 */
export const $pushPrompt = atom<PushPromptReason | null>(null);

const DISMISSED_KEY = 'lc-push-prompt-dismissed';

export function offerPush(reason: PushPromptReason) {
  try {
    if (localStorage.getItem(DISMISSED_KEY)) return;
  } catch {
    // Without storage we couldn't remember a "no", so don't ask.
    return;
  }
  $pushPrompt.set(reason);
}

/** Once answered, either way, it isn't offered again in this browser. */
export function dismissPushPrompt() {
  $pushPrompt.set(null);
  try {
    localStorage.setItem(DISMISSED_KEY, '1');
  } catch {
    // Nothing to remember it in.
  }
}
