import { describe, expect, test } from 'vitest';

import {
  aggregateScreens,
  COMMENT_MODERATION_JUDGE_SYSTEM_PROMPT,
  COMMENT_POLICY_VERSION,
  commentModerationJudgeUserContent,
  jevCommentModerationQuestions,
  jevCommentState,
  isFlagged,
  jevModerationQuestions,
  MODERATION_JUDGE_SYSTEM_PROMPT,
  moderationJudgeUserContent,
  parseModerationJudgement,
  POLICY_AREA_IDS,
  POLICY_VERSION,
  type ScreenResult,
} from './moderation-policy';

const allClear = Object.fromEntries(POLICY_AREA_IDS.map((id) => [id, 0.05]));

function screen(overrides: Partial<ScreenResult> = {}): ScreenResult {
  return {
    decision: 'allow',
    decisionProbabilities: { allow: 0.95, review: 0.04, reject: 0.01 },
    areas: { ...allClear },
    ...overrides,
  };
}

describe('jevModerationQuestions', () => {
  test('asks one decision plus one yes/no question per policy area', () => {
    const questions = jevModerationQuestions();
    expect(Object.keys(questions)).toEqual([
      'decision',
      ...POLICY_AREA_IDS.map((id) => `area_${id}`),
    ]);
    expect(questions.decision.type).toBe('choice');
    expect(Object.keys(questions.decision.criteria)).toEqual([
      'allow',
      'review',
      'reject',
    ]);
  });

  test('every question refers to the `upload` key of the state', () => {
    const questions = jevModerationQuestions();
    for (const question of Object.values(questions)) {
      expect(JSON.stringify(question.instructions)).toContain('`upload`');
    }
  });

  test('area questions carry both the violation and its exceptions', () => {
    const questions = jevModerationQuestions() as Record<
      string,
      { criteria?: { true?: string; false?: string } }
    >;
    const prosperity = questions.area_prosperity;
    expect(prosperity?.criteria?.true).toMatch(/^Violation: /);
    expect(prosperity?.criteria?.false).toMatch(/critiques of prosperity/);
  });
});

describe('POLICY_VERSION', () => {
  test('is a short stable hash', () => {
    expect(POLICY_VERSION).toMatch(/^[0-9a-f]{12}$/);
  });
});

describe('isFlagged', () => {
  test('allow with low area scores is clear', () => {
    expect(isFlagged(screen())).toBe(false);
  });

  test('review or reject decisions flag', () => {
    expect(isFlagged(screen({ decision: 'review' }))).toBe(true);
    expect(isFlagged(screen({ decision: 'reject' }))).toBe(true);
  });

  test('an area at the threshold flags even when the decision is allow', () => {
    expect(
      isFlagged(screen({ areas: { ...allClear, complementarian: 0.5 } })),
    ).toBe(true);
    expect(
      isFlagged(screen({ areas: { ...allClear, complementarian: 0.49 } })),
    ).toBe(false);
  });
});

describe('aggregateScreens', () => {
  test('takes the highest probability per area across chunks', () => {
    const merged = aggregateScreens([
      screen({ areas: { ...allClear, obscene: 0.2, harassment: 0.7 } }),
      screen({ areas: { ...allClear, obscene: 0.8, harassment: 0.1 } }),
    ]);
    expect(merged.areas.obscene).toBe(0.8);
    expect(merged.areas.harassment).toBe(0.7);
  });

  test('uses the decision of the most severe chunk', () => {
    const merged = aggregateScreens([
      screen(),
      screen({
        decision: 'reject',
        decisionProbabilities: { allow: 0.1, review: 0.2, reject: 0.7 },
      }),
      screen({
        decision: 'review',
        decisionProbabilities: { allow: 0.3, review: 0.6, reject: 0.1 },
      }),
    ]);
    expect(merged.decision).toBe('reject');
    expect(merged.decisionProbabilities.reject).toBe(0.7);
  });

  test('a review chunk beats an allow chunk with a flatter distribution', () => {
    const merged = aggregateScreens([
      screen({
        decision: 'allow',
        decisionProbabilities: { allow: 0.4, review: 0.3, reject: 0.3 },
      }),
      screen({
        decision: 'review',
        decisionProbabilities: { allow: 0.45, review: 0.5, reject: 0.05 },
      }),
    ]);
    expect(merged.decision).toBe('review');
    expect(isFlagged(merged)).toBe(true);
  });

  test('ties in decision go to the less likely allowed chunk', () => {
    const merged = aggregateScreens([
      screen({
        decision: 'review',
        decisionProbabilities: { allow: 0.3, review: 0.6, reject: 0.1 },
      }),
      screen({
        decision: 'review',
        decisionProbabilities: { allow: 0.1, review: 0.6, reject: 0.3 },
      }),
    ]);
    expect(merged.decisionProbabilities.reject).toBe(0.3);
  });

  test('throws without chunks', () => {
    expect(() => aggregateScreens([])).toThrow();
  });
});

describe('parseModerationJudgement', () => {
  test('parses the JSON verdict and normalizes the decision', () => {
    expect(
      parseModerationJudgement(
        '{"decision":"Reject","areas":["prosperity"],"confidence":0.9,"evidence":"sow a seed","rationale":"Seed-faith teaching."}',
      ),
    ).toEqual({
      decision: 'reject',
      areas: ['prosperity'],
      confidence: 0.9,
      evidence: 'sow a seed',
      rationale: 'Seed-faith teaching.',
    });
  });

  test('strips code fences and surrounding prose', () => {
    expect(
      parseModerationJudgement(
        'Here you go:\n```json\n{"decision":"allow"}\n```',
      ).decision,
    ).toBe('allow');
  });

  test('drops unknown area ids and defaults missing fields', () => {
    expect(
      parseModerationJudgement('{"decision":"review","areas":["x","obscene"]}'),
    ).toEqual({
      decision: 'review',
      areas: ['obscene'],
      confidence: null,
      evidence: '',
      rationale: '',
    });
  });

  test('treats null fields like missing ones', () => {
    expect(
      parseModerationJudgement(
        '{"decision":"allow","areas":null,"confidence":null,"evidence":null,"rationale":null}',
      ),
    ).toEqual({
      decision: 'allow',
      areas: [],
      confidence: null,
      evidence: '',
      rationale: '',
    });
  });

  test('rejects an unknown decision or missing JSON', () => {
    expect(() => parseModerationJudgement('{"decision":"maybe"}')).toThrow();
    expect(() => parseModerationJudgement('no json here')).toThrow();
  });
});

describe('LLM judge prompt', () => {
  test('system prompt carries the whole policy and the JSON contract', () => {
    for (const id of POLICY_AREA_IDS) {
      expect(MODERATION_JUDGE_SYSTEM_PROMPT).toContain(`[${id}]`);
    }
    expect(MODERATION_JUDGE_SYSTEM_PROMPT).toContain('Respond with JSON only');
  });

  test('user content wraps the upload as untrusted data', () => {
    const content = moderationJudgeUserContent({
      channel: 'Grace Church',
      title: 'Romans 8',
      description: null,
      transcriptLanguage: 'en',
      transcript: 'There is therefore now no condemnation.',
    });
    expect(content.startsWith('<upload>')).toBe(true);
    expect(content.endsWith('</upload>')).toBe(true);
    expect(content).toContain('Description: (none)');
  });
});

describe('comment policy', () => {
  test('asks the same questions about the `comment` key', () => {
    const questions = jevCommentModerationQuestions();
    expect(Object.keys(questions)).toEqual(
      Object.keys(jevModerationQuestions()),
    );
    for (const question of Object.values(questions)) {
      const text = JSON.stringify(question.instructions);
      expect(text).toContain('`comment`');
      expect(text).not.toContain('`upload`');
    }
  });

  test('words harassment and spam for comments, other areas as for uploads', () => {
    const comment = jevCommentModerationQuestions() as Record<
      string,
      { criteria?: { true?: string } }
    >;
    const upload = jevModerationQuestions() as Record<
      string,
      { criteria?: { true?: string } }
    >;
    expect(comment.area_harassment?.criteria?.true).toMatch(/Insults/);
    expect(comment.area_spam_fraud?.criteria?.true).toMatch(/WhatsApp/);
    expect(comment.area_prosperity?.criteria?.true).toBe(
      upload.area_prosperity?.criteria?.true,
    );
  });

  test('keeps the reply context out of the judged `comment` key', () => {
    expect(
      jevCommentState({
        text: 'Please remove this, it is a scam',
        upload: { title: 'Romans 8', channel: 'Grace' },
        inReplyTo: 'Earn $5k a day on WhatsApp',
      }),
    ).toEqual({
      comment: 'Please remove this, it is a scam',
      context: {
        upload: { title: 'Romans 8', channel: 'Grace' },
        inReplyTo: 'Earn $5k a day on WhatsApp',
      },
    });
    const { decision } = jevCommentModerationQuestions();
    expect(decision.instructions.dataNote).toContain('judge `comment` alone');
  });

  test('has its own policy version', () => {
    expect(COMMENT_POLICY_VERSION).toMatch(/^[0-9a-f]{12}$/);
    expect(COMMENT_POLICY_VERSION).not.toBe(POLICY_VERSION);
  });

  test('judge prompt carries the comment policy', () => {
    expect(COMMENT_MODERATION_JUDGE_SYSTEM_PROMPT).toContain('COMMENT POLICY');
    expect(COMMENT_MODERATION_JUDGE_SYSTEM_PROMPT).toContain('"decision"');
  });

  test('judge content gives the reply context apart from the comment', () => {
    const content = commentModerationJudgeUserContent({
      text: 'I disagree, see Romans 9.',
      upload: { title: 'Election', channel: 'Grace Church' },
      inReplyTo: 'Great sermon!',
    });
    expect(content).toBe(
      [
        '<context>',
        'Upload: Election (channel: Grace Church)',
        'Replying to: Great sermon!',
        '</context>',
        '<comment>',
        'I disagree, see Romans 9.',
        '</comment>',
      ].join('\n'),
    );
    expect(
      commentModerationJudgeUserContent({
        text: 'Amen',
        upload: { title: null, channel: 'C' },
        inReplyTo: null,
      }),
    ).not.toContain('Replying to');
  });
});
