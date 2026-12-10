/**
 * Pure helpers over a transcript's speaker labels. A transcript is split into
 * paragraphs, each tagged with the label of whoever is speaking ("SPEAKER_00",
 * …); attributing a label to a channel speaker names every paragraph under it.
 */

export type LabeledParagraph = {
  order: number;
  start: number;
  end: number;
  effectiveLabel: string | null;
};

export type LabelAttribution = {
  label: string;
  speakerId: string;
  speakerName: string;
};

export type SpeakerLabelSummary = {
  label: string;
  /** Total length of this label's paragraphs, in seconds. */
  speakingSeconds: number;
  paragraphCount: number;
  speaker: { id: string; name: string } | null;
};

/**
 * One entry per label, longest-speaking first. Ties go to the label heard
 * first, so the order (and the primary pick below) is stable between calls.
 */
export function summarizeSpeakerLabels(
  paragraphs: ReadonlyArray<LabeledParagraph>,
  attributions: ReadonlyArray<LabelAttribution>,
): Array<SpeakerLabelSummary> {
  const byLabel = new Map<
    string,
    { seconds: number; count: number; firstOrder: number }
  >();

  for (const paragraph of paragraphs) {
    const label = paragraph.effectiveLabel;
    if (!label) continue;
    const length = paragraph.end - paragraph.start;
    const seconds = Number.isFinite(length) && length > 0 ? length : 0;
    const entry = byLabel.get(label);
    if (entry) {
      entry.seconds += seconds;
      entry.count += 1;
      entry.firstOrder = Math.min(entry.firstOrder, paragraph.order);
    } else {
      byLabel.set(label, { seconds, count: 1, firstOrder: paragraph.order });
    }
  }

  const speakerByLabel = new Map(
    attributions.map((a) => [
      a.label,
      { id: a.speakerId, name: a.speakerName },
    ]),
  );

  return [...byLabel.entries()]
    .sort(
      ([, a], [, b]) => b.seconds - a.seconds || a.firstOrder - b.firstOrder,
    )
    .map(([label, entry]) => ({
      label,
      // Millisecond precision; avoids float noise like 12.300000000000001.
      speakingSeconds: Math.round(entry.seconds * 1000) / 1000,
      paragraphCount: entry.count,
      speaker: speakerByLabel.get(label) ?? null,
    }));
}

/** The label that speaks for the longest, or null when there are no labels. */
export function pickPrimarySpeakerLabel(
  paragraphs: ReadonlyArray<LabeledParagraph>,
): string | null {
  return summarizeSpeakerLabels(paragraphs, [])[0]?.label ?? null;
}
