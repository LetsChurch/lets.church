// Pure layer for translating a transcript while carrying its annotations.
//
// The model sees each paragraph behind a `[[n]]` marker, with the paragraph's
// inline annotations as markdown links to short ids (`[Johannes 3:16](#a4)`)
// and its OUTLINE headings as `[[hN]] title` lines. It returns the same
// markers in English, with each link around the English words it corresponds
// to. Parsing the links back out gives each annotation's word range in the
// translation, so one annotation row is shown in every language.

export type TranslationParagraph = {
  id: string;
  order: number;
  start: number;
  end: number;
  text: string;
  words: ReadonlyArray<{ word: string }>;
};

export type TranslationAnnotation = {
  id: string;
  paragraphId: string;
  kind: 'OUTLINE' | 'BIBLE' | 'KEYWORD';
  startWord: number | null;
  endWord: number | null;
  metadata: Record<string, unknown>;
};

export type TranslatedWord = { word: string; start: number; end: number };

export type TranslatedAnnotation = {
  annotationId: string;
  startWord: number | null;
  endWord: number | null;
  title?: string;
  // The annotation's kind and word range in the original, so it can still be
  // matched after a rewrite gives it a new id (the Scripture backfill deletes
  // and re-inserts BIBLE rows).
  kind?: TranslationAnnotation['kind'];
  sourceStartWord?: number | null;
  sourceEndWord?: number | null;
};

export type TranslatedParagraph = {
  paragraphId: string;
  text: string;
  words: TranslatedWord[];
  annotations: TranslatedAnnotation[];
};

export type TranslationChunk = {
  /** Paragraphs in this chunk, by their position in the chunk's markers. */
  paragraphs: TranslationParagraph[];
  /** Short link id (`a4`, `h2`) → annotation id. */
  refs: Map<string, string>;
  /** Annotation id → the annotation it names. */
  sources: Map<string, TranslationAnnotation>;
  /** The document sent to the model. */
  body: string;
};

// About 2-3k words per call keeps each request well inside one Flex call's
// output budget and lets a chunk be retried on its own.
export const DEFAULT_CHUNK_WORDS = 2500;

// A marker normally sits alone on its line, but a model may start the
// paragraph on the same line; the rest of the line is then its first text.
const PARAGRAPH_MARKER_RE = /^\[\[(\d+)\]\][ \t]*(.*)$/;
const HEADING_MARKER_RE = /^\[\[h(\d+)\]\][ \t]*(.*)$/;
const LINK_RE = /\[([^\]]+?)\]\(#(a\d+)\)/g;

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
 * A paragraph's text with its inline annotations wrapped as `[span](#aN)`.
 * Word ranges index `paragraph.words`; overlapping ranges keep the first
 * (BIBLE sorts before KEYWORD), since a link can't nest inside another.
 */
function markUpParagraph(
  paragraph: TranslationParagraph,
  inline: TranslationAnnotation[],
  nextRef: (annotation: TranslationAnnotation, prefix: 'a') => string,
): string {
  const words = paragraph.words.map((w) => w.word);
  const sorted = inline
    .filter(
      (
        a,
      ): a is TranslationAnnotation & { startWord: number; endWord: number } =>
        a.startWord !== null &&
        a.endWord !== null &&
        a.startWord >= 0 &&
        a.endWord <= words.length &&
        a.startWord < a.endWord,
    )
    // filter() made a new array, so sorting in place is safe; toSorted is
    // ES2023 and the transcode worker still compiles this against ES2022.
    .sort(
      (l, r) =>
        l.startWord - r.startWord ||
        (l.kind === 'BIBLE' ? 0 : 1) - (r.kind === 'BIBLE' ? 0 : 1),
    );
  const out: string[] = [];
  let i = 0;
  for (const a of sorted) {
    if (a.startWord < i) continue;
    out.push(...words.slice(i, a.startWord));
    const span = words
      .slice(a.startWord, a.endWord)
      .join(' ')
      .replaceAll('[', '(')
      .replaceAll(']', ')');
    out.push(`[${span}](#${nextRef(a, 'a')})`);
    i = a.endWord;
  }
  out.push(...words.slice(i));
  // Brackets in plain words would read as markup; there are none in speech
  // transcripts in practice, but keep the document unambiguous.
  return out.join(' ');
}

/** Split the transcript into model-sized chunks of marked-up paragraphs. */
export function buildTranslationChunks(
  paragraphs: TranslationParagraph[],
  annotations: TranslationAnnotation[],
  maxWords: number = DEFAULT_CHUNK_WORDS,
): TranslationChunk[] {
  const byParagraph = new Map<string, TranslationAnnotation[]>();
  for (const a of annotations) {
    const list = byParagraph.get(a.paragraphId);
    if (list) list.push(a);
    else byParagraph.set(a.paragraphId, [a]);
  }
  const chunks: TranslationChunk[] = [];
  let current: TranslationChunk | null = null;
  let currentWords = 0;
  let lines: string[] = [];

  const flush = () => {
    if (current) {
      current.body = lines.join('\n').trimEnd();
      chunks.push(current);
    }
    current = null;
    currentWords = 0;
    lines = [];
  };

  for (const paragraph of paragraphs) {
    // Nothing to translate; the caller stores an empty translation for it.
    if (paragraph.words.length === 0) continue;
    if (current && currentWords + paragraph.words.length > maxWords) flush();
    const chunk: TranslationChunk = (current ??= {
      paragraphs: [],
      refs: new Map(),
      sources: new Map(),
      body: '',
    });
    const counters = { a: 0, h: 0 };
    for (const ref of chunk.refs.keys()) {
      counters[ref[0] as 'a' | 'h'] += 1;
    }
    const nextRef = (annotation: TranslationAnnotation, prefix: 'a' | 'h') => {
      const ref = `${prefix}${++counters[prefix]}`;
      chunk.refs.set(ref, annotation.id);
      chunk.sources.set(annotation.id, annotation);
      return ref;
    };

    const own = byParagraph.get(paragraph.id) ?? [];
    for (const heading of own.filter((a) => a.kind === 'OUTLINE')) {
      const title = heading.metadata.title;
      if (typeof title !== 'string' || !title.trim()) continue;
      lines.push(`[[${nextRef(heading, 'h')}]] ${title.trim()}`);
    }
    lines.push(`[[${chunk.paragraphs.length + 1}]]`);
    lines.push(
      markUpParagraph(
        paragraph,
        own.filter((a) => a.kind !== 'OUTLINE'),
        nextRef,
      ),
    );
    lines.push('');
    chunk.paragraphs.push(paragraph);
    currentWords += paragraph.words.length;
  }
  flush();
  return chunks;
}

export function buildTranslationSystemPrompt(sourceLanguage: string): string {
  const source = languageName(sourceLanguage);
  return `You translate sermon transcripts from ${source} into English.

The transcript comes as numbered paragraphs. Each paragraph starts with a marker line such as [[1]], and some paragraphs have heading lines before them such as [[h1]] Title.

Rules:
- Output every marker line exactly as given, in the same order, each followed by that paragraph's English translation. Never merge, split, drop or renumber paragraphs.
- Translate heading lines too, keeping their [[hN]] marker at the start of the line.
- Some words are wrapped as links, for example [Johannes 3:16](#a4). Keep every link, with the same #id, around the English words that carry the same meaning, for example [John 3:16](#a4). Do not add links, and do not change ids.
- Translate faithfully and naturally, as a careful human translator would. This is transcribed speech: keep the speaker's voice, repetitions and asides. Do not summarize, explain or correct the speaker.
- Write Bible book names, references and well-known verses the way English Bibles do.
- Output only the translated document: no preamble, no notes, no code fences.`;
}

function plainWithLinkRanges(markup: string): {
  text: string;
  links: Array<{ ref: string; start: number; end: number }>;
} {
  let text = '';
  const links: Array<{ ref: string; start: number; end: number }> = [];
  let last = 0;
  for (const match of markup.matchAll(LINK_RE)) {
    const index = match.index ?? 0;
    text += markup.slice(last, index);
    const start = text.length;
    text += match[1] ?? '';
    links.push({ ref: match[2] as string, start, end: text.length });
    last = index + match[0].length;
  }
  text += markup.slice(last);
  return { text, links };
}

/**
 * Turn one paragraph's translated markup into words with timings spread over
 * the original paragraph's duration (by character length), plus each linked
 * annotation's word range.
 */
export function resolveTranslatedParagraph(
  paragraph: TranslationParagraph,
  markup: string,
  refs: Map<string, string>,
  sources: Map<string, TranslationAnnotation> = new Map(),
): Omit<TranslatedParagraph, 'annotations'> & {
  annotations: TranslatedAnnotation[];
} {
  const { text: raw, links } = plainWithLinkRanges(markup.trim());
  // Collapse whitespace while keeping link ranges pointing at the same words.
  const tokens: Array<{ word: string; start: number; end: number }> = [];
  for (const m of raw.matchAll(/\S+/g)) {
    const start = m.index ?? 0;
    tokens.push({ word: m[0], start, end: start + m[0].length });
  }
  const text = tokens.map((t) => t.word).join(' ');

  const totalChars = tokens.reduce((n, t) => n + t.word.length, 0) || 1;
  const duration = Math.max(0, paragraph.end - paragraph.start);
  let elapsed = 0;
  const words = tokens.map((t) => {
    const start = paragraph.start + (elapsed / totalChars) * duration;
    elapsed += t.word.length;
    const end = paragraph.start + (elapsed / totalChars) * duration;
    return {
      word: t.word,
      start: Math.round(start * 1000) / 1000,
      end: Math.round(end * 1000) / 1000,
    };
  });

  const annotations: TranslatedAnnotation[] = [];
  const seen = new Set<string>();
  for (const link of links) {
    const annotationId = refs.get(link.ref);
    if (!annotationId || seen.has(annotationId)) continue;
    const first = tokens.findIndex((t) => t.end > link.start);
    let last = -1;
    for (let i = tokens.length - 1; i >= 0; i--) {
      if ((tokens[i] as (typeof tokens)[number]).start < link.end) {
        last = i;
        break;
      }
    }
    if (first < 0 || last < first) continue;
    seen.add(annotationId);
    const source = sources.get(annotationId);
    annotations.push({
      annotationId,
      startWord: first,
      endWord: last + 1,
      ...(source
        ? {
            kind: source.kind,
            sourceStartWord: source.startWord,
            sourceEndWord: source.endWord,
          }
        : {}),
    });
  }
  return { paragraphId: paragraph.id, text, words, annotations };
}

/**
 * Parse a model reply for one chunk. Returns the paragraphs it could place
 * (by marker) and the markers that were missing or empty, so the caller can
 * retry just those.
 */
export function parseTranslationChunk(
  chunk: TranslationChunk,
  reply: string,
): { translated: TranslatedParagraph[]; missing: TranslationParagraph[] } {
  const stripped = reply
    .trim()
    .replace(/^```(?:markdown|md|text)?\s*/i, '')
    .replace(/\s*```$/, '');

  const bodies = new Map<number, string[]>();
  const headingsBefore = new Map<
    number,
    Array<{ ref: string; title: string }>
  >();
  let pendingHeadings: Array<{ ref: string; title: string }> = [];
  let currentIndex: number | null = null;
  for (const line of stripped.split('\n')) {
    const heading = HEADING_MARKER_RE.exec(line.trim());
    if (heading) {
      pendingHeadings.push({
        ref: `h${heading[1]}`,
        title: (heading[2] ?? '').trim(),
      });
      currentIndex = null;
      continue;
    }
    const marker = PARAGRAPH_MARKER_RE.exec(line.trim());
    if (marker) {
      currentIndex = Number(marker[1]);
      if (!bodies.has(currentIndex)) bodies.set(currentIndex, []);
      if (marker[2]?.trim()) bodies.get(currentIndex)?.push(marker[2]);
      if (pendingHeadings.length > 0) {
        headingsBefore.set(currentIndex, pendingHeadings);
        pendingHeadings = [];
      }
      continue;
    }
    if (currentIndex !== null) bodies.get(currentIndex)?.push(line);
  }

  const translated: TranslatedParagraph[] = [];
  const missing: TranslationParagraph[] = [];
  for (const [i, paragraph] of chunk.paragraphs.entries()) {
    const body = bodies
      .get(i + 1)
      ?.join(' ')
      .trim();
    if (!body) {
      missing.push(paragraph);
      continue;
    }
    const resolved = resolveTranslatedParagraph(
      paragraph,
      body,
      chunk.refs,
      chunk.sources,
    );
    for (const { ref, title } of headingsBefore.get(i + 1) ?? []) {
      const annotationId = chunk.refs.get(ref);
      if (!annotationId || !title) continue;
      resolved.annotations.push({
        annotationId,
        startWord: null,
        endWord: null,
        title,
        kind: 'OUTLINE',
      });
    }
    translated.push(resolved);
  }
  return { translated, missing };
}
