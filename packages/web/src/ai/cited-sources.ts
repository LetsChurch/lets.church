import { type AnswerSource, answerSourceKey } from './answer-stream';

// The sources sent up front are the full citation map (so any inline [N] badge
// can resolve while streaming). The chip row, though, should list only the
// sources the answer actually cited — derived from the [N] markers present so
// far, in their original order.
export function pickCitedSources(
  answer: string,
  sources: AnswerSource[],
): AnswerSource[] {
  const cited = new Set<number>();
  // Cheap path: numbered [N] / [N, M] markers.
  const numRe = /\[(\d+(?:\s*,\s*\d+)*)\](?!\()/g;
  let m: RegExpExecArray | null = numRe.exec(answer);
  while (m !== null) {
    for (const part of m[1].split(',')) {
      const n = Number(part.trim());
      if (n >= 1 && n <= sources.length) cited.add(n);
    }
    m = numRe.exec(answer);
  }
  // Dig path: [upload:id@sec] tokens — one upload can support several distinct
  // moments, so resolve the complete (id, timestamp) identity.
  const upRe = /\[upload:([A-Za-z0-9]+)@(\d+)\]/g;
  m = upRe.exec(answer);
  while (m !== null) {
    const key = `${m[1]}@${Number(m[2])}`;
    const i = sources.findIndex((source) => answerSourceKey(source) === key);
    if (i !== -1) cited.add(i + 1);
    m = upRe.exec(answer);
  }
  return sources.filter((_, i) => cited.has(i + 1));
}
