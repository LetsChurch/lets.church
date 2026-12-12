// Swap a transcript paragraph for its translation (see
// db schema `TranscriptParagraphTranslation`): the translated text and words,
// with each annotation moved to the word range it covers in the translation
// and OUTLINE headings retitled. A keyword the translation doesn't place is
// left out, a Scripture reference loses its range, and a heading without a
// translated title keeps the original.

export type TranscriptWordRow = { word: string; start: number; end: number };

export type TranslationRow = {
  text: string;
  words: TranscriptWordRow[];
  annotations: Array<{
    annotationId: string;
    startWord: number | null;
    endWord: number | null;
    title?: string;
    kind?: string;
    sourceStartWord?: number | null;
    sourceEndWord?: number | null;
  }>;
};

export function translateParagraph<
  A extends {
    id: string;
    kind: string;
    startWord: number | null;
    endWord: number | null;
    metadata: Record<string, unknown>;
  },
>(
  paragraph: { text: string; words: TranscriptWordRow[] },
  annotations: A[],
  translation: TranslationRow | undefined,
): { text: string; words: TranscriptWordRow[]; annotations: A[] } {
  if (!translation) return { ...paragraph, annotations };
  const placed = new Map(
    translation.annotations.map((t) => [t.annotationId, t]),
  );
  // An annotation rewritten since the translation (the Scripture backfill
  // re-inserts BIBLE rows under new ids) is found by kind and original range.
  const bySource = new Map(
    translation.annotations
      .filter((t) => t.kind && t.sourceStartWord != null)
      .map((t) => [`${t.kind}:${t.sourceStartWord}:${t.sourceEndWord}`, t]),
  );
  const moved: A[] = [];
  for (const a of annotations) {
    const t =
      placed.get(a.id) ??
      (a.startWord === null
        ? undefined
        : bySource.get(`${a.kind}:${a.startWord}:${a.endWord}`));
    if (a.kind === 'OUTLINE') {
      moved.push(
        t?.title ? { ...a, metadata: { ...a.metadata, title: t.title } } : a,
      );
      continue;
    }
    if (
      !t ||
      t.startWord === null ||
      t.endWord === null ||
      t.startWord < 0 ||
      t.endWord > translation.words.length ||
      t.startWord >= t.endWord
    ) {
      // Keep an unplaced Scripture reference without a range: it isn't
      // linked inline, but the Summary tab's Scripture index still lists it.
      // A keyword is a phrase in the original, so it has nothing to show.
      if (a.kind === 'BIBLE') {
        moved.push({ ...a, startWord: null, endWord: null });
      }
      continue;
    }
    moved.push({ ...a, startWord: t.startWord, endWord: t.endWord });
  }
  return {
    text: translation.text,
    words: translation.words,
    annotations: moved,
  };
}

export function languageName(code: string): string {
  // Whisper's code for Javanese, which isn't ISO 639-1 (`jv`).
  if (code === 'jw') return 'Javanese';
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/**
 * The player's subtitle tracks for a transcribed video: the transcript in the
 * language it was spoken in, then each machine translation.
 */
export function captionTracksFor(
  mediaId: string,
  transcriptLanguage: string | null,
  translations: ReadonlyArray<string>,
): Array<{ src: string; srclang: string; label: string }> {
  const base = `/media/${mediaId}/captions.vtt`;
  const spoken = transcriptLanguage ?? 'en';
  return [
    { src: base, srclang: spoken, label: languageName(spoken) },
    ...translations
      .filter((lang) => lang !== spoken)
      .map((lang) => ({
        src: `${base}?lang=${lang}`,
        srclang: lang,
        label: `${languageName(lang)} (translated)`,
      })),
  ];
}
