// The names services/transcribe/src/engines.py gives the speech models, in
// `transcript.json`, `upload_record.transcript_engine` and `transcription_run`.
// Dependency-free: imported by workflows and the web app.

export const WHISPER = 'whisper';
export const COHERE_TRANSCRIBE_2 = 'cohere-transcribe-2.0';

export type TranscriptEngine = typeof WHISPER | typeof COHERE_TRANSCRIBE_2;

// It hasn't been tried on the others. English that Whisper transcribes is
// mostly language lessons, whose mistakes and fragments are meant.
// To add a language, add it here: nothing else goes by its name.
export const TOUCH_UP_LANGUAGES: Record<TranscriptEngine, readonly string[]> = {
  [COHERE_TRANSCRIBE_2]: ['en'],
  [WHISPER]: ['sv'],
};

/** Whether touch-up-transcript.ts corrects these transcripts. */
export function getsTouchUp(
  engine: string | null | undefined,
  language: string | null | undefined,
): boolean {
  const languages =
    engine === COHERE_TRANSCRIBE_2 || engine === WHISPER
      ? TOUCH_UP_LANGUAGES[engine]
      : [];
  return languages.includes(language ?? '');
}

/** How an existing transcript is replaced (docs/cohere-transcribe-2-migration.md). */
export const RETRANSCRIBE_MODES = [
  'reconcile',
  'whole-sermon',
  'full',
  // Keeps Whisper's words: only touch-up-transcript.ts, for the languages above.
  'touch-up',
] as const;
export type RetranscribeMode = (typeof RETRANSCRIBE_MODES)[number];

/**
 * Whose speakers a `full` retranscription keeps instead of working them out
 * again: those of uploads where someone named or labelled one, or everyone's.
 * The other modes always keep them.
 */
export const KEEP_SPEAKERS = ['named', 'all'] as const;
export type KeepSpeakers = (typeof KEEP_SPEAKERS)[number];
/** What a run can be given. `none` deletes names, so it's never the default. */
export const KEEP_SPEAKERS_CHOICES = [...KEEP_SPEAKERS, 'none'] as const;
export type KeepSpeakersChoice = (typeof KEEP_SPEAKERS_CHOICES)[number];
