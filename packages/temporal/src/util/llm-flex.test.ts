import { Context } from '@temporalio/activity';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type Priority, PRIORITY_REPROCESS, PRIORITY_USER } from '../queues';
import { createChatCompletionTracked, llmFailureOutcome } from './llm';
import { DETERMINISTIC_LLM_FALLBACK_FAILURE } from './llm-completion-guards';
import { computeCost } from './llm-pricing';

const mocks = vi.hoisted(() => {
  process.env.OPENAI_API_KEY = 'test-openai-key';
  process.env.OPENROUTER_API_KEY = 'test-openrouter-key';
  const insertReturning = vi.fn();
  const updateWhere = vi.fn();
  return {
    chatCreate: vi.fn(),
    clientOptions: [] as Array<{ fetch?: unknown; baseURL?: string }>,
    usedClients: [] as Array<{ fetch?: unknown; baseURL?: string }>,
    insertReturning,
    insertValues: vi.fn((_values: unknown) => ({
      returning: insertReturning,
    })),
    updateSet: vi.fn((_values: unknown) => ({ where: updateWhere })),
    updateWhere,
    // Prior output-cap/completeness failures counted from llm_call, or when
    // Flex first refused the upload.
    guardFailures: vi.fn(
      async (): Promise<Array<{ n?: number; first?: Date | null }>> => [
        { n: 0 },
      ],
    ),
  };
});

vi.mock('@letschurch/db', () => ({
  db: {
    insert: vi.fn(() => ({ values: mocks.insertValues })),
    update: vi.fn(() => ({ set: mocks.updateSet })),
    select: vi.fn(() => ({ from: () => ({ where: mocks.guardFailures }) })),
  },
  LlmCall: { id: 'llm_call.id' },
}));

vi.mock('drizzle-orm', () => ({
  and: vi.fn(),
  count: vi.fn(),
  eq: vi.fn(() => 'llm_call.id = call-id'),
  gte: vi.fn(),
  ilike: vi.fn(),
  inArray: vi.fn(),
  min: vi.fn(),
}));

vi.mock('openai', () => ({
  default: class OpenAI {
    constructor(options: { fetch?: unknown; baseURL?: string }) {
      mocks.clientOptions.push(options);
      this.options = options;
    }
    options: { fetch?: unknown; baseURL?: string };
    chat = {
      completions: {
        create: (...args: unknown[]) => {
          mocks.usedClients.push(this.options);
          return mocks.chatCreate(...args);
        },
      },
    };
    embeddings = { create: vi.fn() };
  },
}));

beforeEach(() => {
  mocks.usedClients.length = 0;
  mocks.chatCreate.mockReset();
  mocks.insertReturning.mockReset();
  mocks.insertReturning.mockResolvedValue([{ id: 'call-id' }]);
  mocks.insertValues.mockClear();
  mocks.updateSet.mockClear();
  mocks.updateWhere.mockReset();
  mocks.updateWhere.mockResolvedValue(undefined);
});

describe('createChatCompletionTracked Flex processing', () => {
  it('uses the Flex timeout and records Batch-rate cost without Batch tagging', async () => {
    mocks.chatCreate.mockResolvedValue({
      choices: [{ finish_reason: 'stop', message: { content: 'done' } }],
      service_tier: 'flex',
      usage: {
        prompt_tokens: 1_000_000,
        completion_tokens: 1_000_000,
      },
    });

    const standardCost = computeCost('openai/gpt-6-luna', 1_000_000, 1_000_000);
    expect(standardCost).not.toBeNull();

    await createChatCompletionTracked({
      model: 'openai/gpt-6-luna',
      messages: [{ role: 'user', content: 'work' }],
      service_tier: 'flex',
      tracking: { activity: 'annotateTranscript' },
    });

    expect(mocks.chatCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gpt-6-luna',
        service_tier: 'flex',
      }),
      { maxRetries: 0, timeout: 60 * 60 * 1000 },
    );
    expect(mocks.insertValues.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        activity: 'annotateTranscript',
        outcome: 'started',
      }),
    );
    const settled = mocks.updateSet.mock.calls[0]?.[0];
    expect(settled).toEqual(
      expect.objectContaining({
        computedCostUsd: String((standardCost ?? 0) * 0.5),
        outcome: 'success',
      }),
    );
    expect(settled).not.toHaveProperty('viaBatch');
  });

  it('sends long-request calls through clients with the long-request fetch', async () => {
    mocks.chatCreate.mockResolvedValue({
      choices: [{ finish_reason: 'stop', message: { content: 'done' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
    const call = (activity: string) =>
      createChatCompletionTracked({
        model: 'openai/gpt-6-luna',
        messages: [{ role: 'user', content: 'work' }],
        tracking: { activity },
      });

    const long = [
      'annotateTranscript',
      'summarizeUpload',
      'generateStudyGuide',
      'evalAnnotate',
      'evalSummarize',
    ];
    for (const activity of long) await call(activity);
    await call('searchParseQuery');

    expect(mocks.usedClients[0]?.fetch).toBeInstanceOf(Function);
    for (let i = 1; i < long.length; i += 1) {
      expect(mocks.usedClients[i]?.fetch).toBe(mocks.usedClients[0]?.fetch);
    }
    // Interactive calls keep Node's fetch.
    expect(mocks.usedClients[long.length]?.fetch).toBeUndefined();
  });

  it('gives a background content-filter fallback the long timeout', async () => {
    mocks.chatCreate
      .mockResolvedValueOnce({
        choices: [
          { finish_reason: 'content_filter', message: { content: null } },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 0 },
      })
      .mockResolvedValueOnce({
        choices: [{ finish_reason: 'stop', message: { content: 'done' } }],
        usage: { prompt_tokens: 10, completion_tokens: 10 },
      });

    await createChatCompletionTracked({
      model: 'openai/gpt-6-luna',
      messages: [{ role: 'user', content: 'work' }],
      fallbackModel: 'anthropic/claude-haiku-4-5',
      tracking: { activity: 'annotateTranscript' },
    });

    expect(mocks.usedClients[1]).toMatchObject({
      baseURL: 'https://openrouter.ai/api/v1',
      fetch: expect.any(Function),
    });
    expect(mocks.chatCreate.mock.calls[1]?.[1]).toEqual({
      maxRetries: 0,
      timeout: 60 * 60 * 1000,
    });
  });

  it("gives other long-request fallbacks the SDK's default timeout", async () => {
    mocks.chatCreate
      .mockResolvedValueOnce({
        choices: [
          { finish_reason: 'content_filter', message: { content: null } },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 0 },
      })
      .mockResolvedValueOnce({
        choices: [{ finish_reason: 'stop', message: { content: 'done' } }],
        usage: { prompt_tokens: 10, completion_tokens: 10 },
      });

    await createChatCompletionTracked({
      model: 'openai/gpt-6-luna',
      messages: [{ role: 'user', content: 'work' }],
      fallbackModel: 'anthropic/claude-haiku-4-5',
      tracking: { activity: 'generateStudyGuide' },
    });

    expect(mocks.usedClients[1]?.fetch).toEqual(expect.any(Function));
    expect(mocks.chatCreate.mock.calls[1]?.[1]).toEqual({
      maxRetries: 0,
      timeout: 10 * 60 * 1000,
    });
  });

  it('does not send the OpenAI service tier or reasoning effort to an OpenRouter fallback', async () => {
    mocks.chatCreate
      .mockResolvedValueOnce({
        choices: [
          { finish_reason: 'content_filter', message: { content: null } },
        ],
        service_tier: 'flex',
        usage: { prompt_tokens: 10, completion_tokens: 0 },
      })
      .mockResolvedValueOnce({
        choices: [{ finish_reason: 'stop', message: { content: 'done' } }],
        usage: { prompt_tokens: 10, completion_tokens: 10 },
      });

    await createChatCompletionTracked({
      model: 'openai/gpt-6-luna',
      messages: [{ role: 'user', content: 'work' }],
      service_tier: 'flex',
      reasoning_effort: 'high',
      fallbackModel: 'anthropic/claude-haiku-4-5',
      tracking: { activity: 'annotateTranscript' },
    });

    expect(mocks.chatCreate.mock.calls[0]?.[0]).toMatchObject({
      reasoning_effort: 'high',
    });
    const fallbackBody = mocks.chatCreate.mock.calls[1]?.[0];
    expect(fallbackBody).toMatchObject({
      model: 'anthropic/claude-haiku-4-5',
    });
    expect(fallbackBody).not.toHaveProperty('service_tier');
    expect(fallbackBody).not.toHaveProperty('reasoning_effort');
  });

  it('disables SDK retries and makes deterministic fallback guards non-retryable', async () => {
    mocks.chatCreate
      .mockResolvedValueOnce({
        choices: [
          { finish_reason: 'content_filter', message: { content: null } },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 0 },
      })
      .mockResolvedValueOnce({
        choices: [{ finish_reason: 'length', message: { content: 'partial' } }],
        usage: { prompt_tokens: 10, completion_tokens: 10 },
      });

    await expect(
      createChatCompletionTracked({
        model: 'openai/gpt-6-luna',
        messages: [{ role: 'user', content: 'work' }],
        fallbackModel: 'anthropic/claude-haiku-4-5',
        tracking: { activity: 'annotateTranscript' },
      }),
    ).rejects.toMatchObject({
      nonRetryable: true,
      type: DETERMINISTIC_LLM_FALLBACK_FAILURE,
    });

    expect(mocks.chatCreate.mock.calls[1]?.[1]).toEqual({
      maxRetries: 0,
      timeout: 60 * 60 * 1000,
    });
    expect(mocks.insertValues).toHaveBeenCalledTimes(2);
    expect(mocks.updateSet.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({ outcome: 'guard_length_truncation' }),
    );
  });

  it('retries an output-cap failure on early attempts', async () => {
    mocks.chatCreate.mockResolvedValueOnce({
      choices: [{ finish_reason: 'length', message: { content: 'partial' } }],
      usage: { prompt_tokens: 10, completion_tokens: 10 },
    });

    const err = await createChatCompletionTracked({
      model: 'openai/gpt-6-luna',
      messages: [{ role: 'user', content: 'work' }],
      fallbackModel: 'anthropic/claude-haiku-4-5',
      tracking: { activity: 'annotateTranscript' },
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err).not.toMatchObject({ nonRetryable: true });
    // No content-filter, so no fallback model call either.
    expect(mocks.chatCreate).toHaveBeenCalledOnce();
  });

  describe('inside an activity', () => {
    const lengthCompletion = {
      choices: [{ finish_reason: 'length', message: { content: 'partial' } }],
      usage: { prompt_tokens: 10, completion_tokens: 10 },
    };
    const call = () =>
      createChatCompletionTracked({
        model: 'openai/gpt-6-luna',
        messages: [{ role: 'user', content: 'work' }],
        tracking: { activity: 'annotateTranscript', uploadRecordId: 'up-1' },
      });
    let current: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      current = vi.spyOn(Context, 'current').mockReturnValue({
        // Late attempt: attempts alone (e.g. after Flex 429s) don't matter.
        info: { attempt: 9, scheduledTimestampMs: 0 },
      } as never);
      mocks.chatCreate.mockResolvedValueOnce(lengthCompletion);
    });

    afterEach(() => {
      current.mockRestore();
      mocks.guardFailures.mockReset().mockResolvedValue([{ n: 0 }]);
    });

    it('retries while output-cap failures have not repeated', async () => {
      mocks.guardFailures.mockResolvedValue([{ n: 1 }]);

      const err = await call().catch((e: unknown) => e);
      expect(err).not.toMatchObject({ nonRetryable: true });
    });

    it('fails non-retryably once output-cap failures repeat three times', async () => {
      mocks.guardFailures.mockResolvedValue([{ n: 3 }]);

      await expect(call()).rejects.toMatchObject({
        nonRetryable: true,
        type: DETERMINISTIC_LLM_FALLBACK_FAILURE,
      });
    });

    it('reports an aborted request as the activity cancellation', async () => {
      const controller = new AbortController();
      const cancelled = new Error('Activity cancelled');
      current.mockReturnValue({
        info: { attempt: 1, scheduledTimestampMs: 0 },
        cancellationSignal: controller.signal,
      } as never);
      mocks.chatCreate.mockReset().mockImplementation(async () => {
        controller.abort(cancelled);
        throw new Error('Request was aborted.');
      });

      await expect(call()).rejects.toBe(cancelled);
      expect(mocks.chatCreate).toHaveBeenCalledOnce();
      expect(mocks.chatCreate.mock.calls[0]?.[1]).toMatchObject({
        signal: controller.signal,
      });
      expect(mocks.updateSet.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({ outcome: 'cancelled' }),
      );
    });

    it('limits a fallback to what is left of the attempt', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const now = Date.now();
      current.mockReturnValue({
        info: {
          attempt: 1,
          scheduledTimestampMs: 0,
          // Queued for an hour: queue time doesn't count against the
          // 75-minute attempt.
          currentAttemptScheduledTimestampMs: now - 60 * 60_000,
          startToCloseTimeoutMs: 75 * 60_000,
        },
      } as never);
      mocks.chatCreate
        .mockReset()
        .mockImplementationOnce(async () => {
          // The primary call takes 50 minutes.
          vi.setSystemTime(now + 50 * 60_000);
          return {
            choices: [
              { finish_reason: 'content_filter', message: { content: null } },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 0 },
          };
        })
        .mockResolvedValueOnce({
          choices: [{ finish_reason: 'stop', message: { content: 'done' } }],
          usage: { prompt_tokens: 10, completion_tokens: 10 },
        });

      await createChatCompletionTracked({
        model: 'openai/gpt-6-luna',
        messages: [{ role: 'user', content: 'work' }],
        fallbackModel: 'anthropic/claude-haiku-4-5',
        tracking: { activity: 'annotateTranscript', uploadRecordId: 'up-1' },
      });

      vi.useRealTimers();
      // 25 minutes left, less a minute's margin.
      const timeout = mocks.chatCreate.mock.calls[1]?.[1]?.timeout as number;
      expect(timeout).toBeLessThanOrEqual(24 * 60_000);
      expect(timeout).toBeGreaterThan(23 * 60_000);
    });

    it("limits a study guide's fallback to its 10-minute attempt", async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const now = Date.now();
      current.mockReturnValue({
        info: {
          attempt: 1,
          scheduledTimestampMs: 0,
          currentAttemptScheduledTimestampMs: now,
          startToCloseTimeoutMs: 10 * 60_000,
        },
      } as never);
      mocks.chatCreate
        .mockReset()
        .mockImplementationOnce(async () => {
          // The primary call takes 4 minutes.
          vi.setSystemTime(now + 4 * 60_000);
          return {
            choices: [
              { finish_reason: 'content_filter', message: { content: null } },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 0 },
          };
        })
        .mockResolvedValueOnce({
          choices: [{ finish_reason: 'stop', message: { content: 'done' } }],
          usage: { prompt_tokens: 10, completion_tokens: 10 },
        });

      await createChatCompletionTracked({
        model: 'openai/gpt-6-luna',
        messages: [{ role: 'user', content: 'work' }],
        fallbackModel: 'anthropic/claude-haiku-4-5',
        tracking: { activity: 'generateStudyGuide', uploadRecordId: 'up-1' },
      });

      vi.useRealTimers();
      // 6 minutes left, less a minute's margin.
      const timeout = mocks.chatCreate.mock.calls[1]?.[1]?.timeout as number;
      expect(timeout).toBeLessThanOrEqual(5 * 60_000);
      expect(timeout).toBeGreaterThan(4 * 60_000);
    });

    it('keeps retrying if the failure count cannot be read', async () => {
      mocks.guardFailures.mockRejectedValue(new Error('db down'));

      const err = await call().catch((e: unknown) => e);
      expect(err).not.toMatchObject({ nonRetryable: true });
    });
  });

  describe('when Flex refuses a call', () => {
    const refusal = Object.assign(
      new Error(
        '429 Flex does not have sufficient resources available to fulfill your request.',
      ),
      { status: 429 },
    );
    const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);
    const call = (activity = 'annotateTranscript') =>
      createChatCompletionTracked({
        model: 'openai/gpt-6-luna',
        messages: [{ role: 'user', content: 'work' }],
        service_tier: 'flex',
        tracking: { activity, uploadRecordId: 'up-1' },
      });
    const tiers = () =>
      mocks.chatCreate.mock.calls.map(
        ([body]) => (body as { service_tier?: string }).service_tier,
      );
    const inActivity = (priority?: Priority) =>
      current.mockReturnValue({
        info: {
          attempt: 6,
          scheduledTimestampMs: 0,
          priority,
        },
      } as never);
    let current: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      current = vi.spyOn(Context, 'current');
      inActivity({ priorityKey: PRIORITY_USER });
      mocks.guardFailures.mockResolvedValue([{ first: minutesAgo(31) }]);
      mocks.chatCreate.mockRejectedValueOnce(refusal).mockResolvedValueOnce({
        choices: [{ finish_reason: 'stop', message: { content: 'done' } }],
        service_tier: 'default',
        usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 },
      });
    });

    afterEach(() => {
      current.mockRestore();
      mocks.guardFailures.mockReset().mockResolvedValue([{ n: 0 }]);
    });

    it('uses the standard tier after half an hour, at its price', async () => {
      await expect(call()).resolves.toMatchObject({ service_tier: 'default' });

      expect(tiers()).toEqual(['flex', 'default']);
      // A long sermon needs more than the SDK's ten minutes there too.
      expect(mocks.chatCreate.mock.calls[1]?.[1]).toEqual({
        maxRetries: 0,
        timeout: 60 * 60 * 1000,
      });
      // Both calls are recorded.
      expect(mocks.updateSet.mock.calls.map(([row]) => row)).toEqual([
        expect.objectContaining({ outcome: 'create_failed' }),
        expect.objectContaining({
          outcome: 'success',
          computedCostUsd: String(
            computeCost('openai/gpt-6-luna', 1_000_000, 1_000_000),
          ),
        }),
      ]);
    });

    it.each([
      ['has not refused for long', () => [{ first: minutesAgo(29) }]],
      ['has no refusal on record', () => [{ first: null }]],
    ])('keeps waiting while it %s', async (_, rows) => {
      mocks.guardFailures.mockResolvedValue(rows());

      await expect(call()).rejects.toBe(refusal);
      expect(tiers()).toEqual(['flex']);
    });

    it('keeps waiting in bulk work over the archive', async () => {
      inActivity({ priorityKey: PRIORITY_REPROCESS });
      await expect(call()).rejects.toBe(refusal);

      inActivity();
      mocks.chatCreate.mockReset().mockRejectedValue(refusal);
      await expect(call('backfillAnnotations')).rejects.toBe(refusal);
      expect(tiers()).toEqual(['flex']);
    });

    it('does not take our own rate limit, or a timeout, for a refusal', async () => {
      for (const err of [
        Object.assign(new Error('429 Rate limit reached for gpt-6-luna'), {
          status: 429,
        }),
        new Error('Request timed out.'),
      ]) {
        mocks.chatCreate.mockReset().mockRejectedValue(err);
        await expect(call()).rejects.toBe(err);
        expect(tiers()).toEqual(['flex']);
      }
    });

    it('keeps waiting if the refusals cannot be read', async () => {
      mocks.guardFailures.mockRejectedValue(new Error('db down'));

      await expect(call()).rejects.toBe(refusal);
    });

    it('reports the standard tier failing, without a third call', async () => {
      const down = new Error('Connection error.');
      mocks.chatCreate
        .mockReset()
        .mockRejectedValueOnce(refusal)
        .mockRejectedValueOnce(down);

      await expect(call()).rejects.toBe(down);
      expect(tiers()).toEqual(['flex', 'default']);
    });
  });

  it('returns a completed provider response when settling its audit row fails', async () => {
    mocks.chatCreate.mockResolvedValue({
      choices: [{ finish_reason: 'stop', message: { content: 'done' } }],
      usage: { prompt_tokens: 10, completion_tokens: 10 },
    });
    mocks.updateWhere.mockRejectedValueOnce(new Error('database unavailable'));

    await expect(
      createChatCompletionTracked({
        model: 'openai/gpt-6-luna',
        messages: [{ role: 'user', content: 'work' }],
        tracking: { activity: 'annotateTranscript' },
      }),
    ).resolves.toMatchObject({
      choices: [{ message: { content: 'done' } }],
    });
    expect(mocks.chatCreate).toHaveBeenCalledOnce();
  });

  describe('prompts OpenAI refuses outright', () => {
    const refusal = Object.assign(new Error('Invalid prompt: flagged'), {
      status: 400,
      code: 'invalid_prompt',
    });
    const request = {
      model: 'openai/gpt-6-luna',
      messages: [],
      tracking: { activity: 'annotateTranscript', uploadRecordId: 'upload' },
    };

    it('go to the fallback model', async () => {
      mocks.chatCreate.mockRejectedValueOnce(refusal).mockResolvedValueOnce({
        choices: [{ finish_reason: 'stop', message: { content: 'done' } }],
      });
      await createChatCompletionTracked({
        ...request,
        fallbackModel: 'anthropic/test-fallback',
      });
      expect(mocks.chatCreate).toHaveBeenCalledTimes(2);
      expect(mocks.updateSet).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'guard_content_filter' }),
      );
    });

    const viaFallback = async (status: number, metadata: object) => {
      mocks.chatCreate.mockRejectedValueOnce(refusal).mockRejectedValueOnce(
        Object.assign(new Error('Forbidden'), {
          status,
          error: { code: status, metadata },
        }),
      );
      return llmFailureOutcome(
        await createChatCompletionTracked({
          ...request,
          fallbackModel: 'anthropic/test-fallback',
        }).catch((err: unknown) => err),
      );
    };

    it('are refused for good when the fallback rejects them too', async () => {
      expect(await viaFallback(403, { flagged_input: 'x' })).toBe(
        'guard_content_filter',
      );
      expect(
        await viaFallback(400, { error_type: 'context_length_exceeded' }),
      ).toBe('guard_content_filter');
    });

    it('are not repeated once both models refused them', async () => {
      mocks.chatCreate.mockRejectedValueOnce(refusal).mockRejectedValueOnce(
        Object.assign(new Error('Forbidden'), {
          status: 403,
          error: { code: 403, metadata: { error_type: 'refusal' } },
        }),
      );
      await expect(
        createChatCompletionTracked({
          ...request,
          fallbackModel: 'anthropic/test-fallback',
          guardAttempts: 3,
        }),
      ).rejects.toMatchObject({ nonRetryable: true });
      expect(mocks.chatCreate).toHaveBeenCalledTimes(2);
    });

    it('recognizes a refusal in a 200 response without choices', async () => {
      mocks.chatCreate.mockRejectedValueOnce(refusal).mockResolvedValueOnce({
        error: { code: 403, metadata: { error_type: 'refusal' } },
      });
      await expect(
        createChatCompletionTracked({
          ...request,
          fallbackModel: 'anthropic/test-fallback',
        }),
      ).rejects.toMatchObject({ nonRetryable: true });
    });

    it('are not refused when the OpenRouter budget is spent', async () => {
      expect(
        await viaFallback(403, { limit_source: 'openrouter_key_limit' }),
      ).toBe('create_failed');
    });

    it('may work later when the fallback is only busy', async () => {
      const busy = Object.assign(new Error('Busy'), { status: 429 });
      mocks.chatCreate
        .mockRejectedValueOnce(refusal)
        .mockRejectedValueOnce(busy);
      await expect(
        createChatCompletionTracked({
          ...request,
          fallbackModel: 'anthropic/test-fallback',
        }),
      ).rejects.toBe(busy);
    });

    it('fail without one', async () => {
      mocks.chatCreate.mockRejectedValue(refusal);
      await expect(createChatCompletionTracked(request)).rejects.toBe(refusal);
      expect(llmFailureOutcome(refusal)).toBe('guard_content_filter');
    });

    it("don't include other bad requests", async () => {
      const badRequest = Object.assign(new Error('Bad'), { status: 400 });
      mocks.chatCreate.mockRejectedValue(badRequest);
      await expect(
        createChatCompletionTracked({
          ...request,
          fallbackModel: 'anthropic/test-fallback',
        }),
      ).rejects.toBe(badRequest);
      expect(mocks.chatCreate).toHaveBeenCalledTimes(1);
    });
  });

  describe('guardAttempts', () => {
    const completion = (content: string) => ({
      choices: [{ finish_reason: 'stop', message: { content } }],
    });
    const request = {
      model: 'openai/gpt-6-luna',
      messages: [],
      guardAttempts: 3,
      guards: (c: {
        choices: Array<{ message: { content: string | null } }>;
      }) =>
        c.choices[0]?.message.content === 'good'
          ? { outcome: 'success', errorMessage: null }
          : { outcome: 'guard_invalid_response', errorMessage: 'bad output' },
    };

    it('retries bad output in place', async () => {
      mocks.chatCreate
        .mockResolvedValueOnce(completion('bad'))
        .mockResolvedValueOnce(completion('good'));
      await createChatCompletionTracked(request);
      expect(mocks.chatCreate).toHaveBeenCalledTimes(2);
      expect(mocks.chatCreate.mock.calls[0]?.[0]).not.toHaveProperty(
        'guardAttempts',
      );
    });

    it('then fails non-retryably with the outcome', async () => {
      mocks.chatCreate.mockResolvedValue(completion('bad'));
      const error = await createChatCompletionTracked(request).catch(
        (err: unknown) => err,
      );
      expect(error).toMatchObject({
        type: DETERMINISTIC_LLM_FALLBACK_FAILURE,
        nonRetryable: true,
      });
      expect(llmFailureOutcome(error)).toBe('guard_invalid_response');
      expect(mocks.chatCreate).toHaveBeenCalledTimes(3);
    });

    it("stops early once the activity's calls have failed too often", async () => {
      vi.spyOn(Context, 'current').mockReturnValue({
        info: { scheduledTimestampMs: 0 },
        cancellationSignal: new AbortController().signal,
      } as never);
      mocks.guardFailures.mockResolvedValue([{ n: 12 }]);
      mocks.chatCreate.mockResolvedValue(completion('bad'));
      await expect(
        createChatCompletionTracked({
          ...request,
          tracking: { activity: 'annotateTranscript', uploadRecordId: 'u' },
        }),
      ).rejects.toThrow('bad output');
      expect(mocks.chatCreate).toHaveBeenCalledTimes(1);
      mocks.guardFailures.mockResolvedValue([{ n: 0 }]);
      vi.restoreAllMocks();
    });

    it('counts an empty response as bad output', async () => {
      mocks.chatCreate.mockResolvedValue(completion(''));
      await expect(createChatCompletionTracked(request)).rejects.toMatchObject({
        type: DETERMINISTIC_LLM_FALLBACK_FAILURE,
      });
      expect(mocks.chatCreate).toHaveBeenCalledTimes(3);
    });

    it('treats a response without choices as a provider error', async () => {
      mocks.chatCreate.mockResolvedValue({ error: { message: 'oops' } });
      const error = await createChatCompletionTracked(request).catch(
        (err: unknown) => err,
      );
      expect(String(error)).toContain('oops');
      expect(llmFailureOutcome(error)).toBe('create_failed');
      expect(mocks.chatCreate).toHaveBeenCalledTimes(1);
    });

    it('leaves provider errors to Temporal', async () => {
      mocks.chatCreate.mockRejectedValue(new Error('429'));
      await expect(createChatCompletionTracked(request)).rejects.toThrow('429');
      expect(mocks.chatCreate).toHaveBeenCalledTimes(1);
    });
  });

  it.each(['annotateTranscript', 'backfillAnnotations', 'touchUpTranscript'])(
    'lets %s use Flex',
    async (activity) => {
      mocks.chatCreate.mockResolvedValue({
        choices: [{ finish_reason: 'stop', message: { content: 'done' } }],
      });
      await createChatCompletionTracked({
        model: 'openai/gpt-6-luna',
        messages: [{ role: 'user', content: 'work' }],
        service_tier: 'flex',
        tracking: { activity },
      });
      expect(mocks.chatCreate).toHaveBeenCalledTimes(1);
    },
  );

  it('rejects Flex on user-facing tracked activities', async () => {
    await expect(
      createChatCompletionTracked({
        model: 'openai/gpt-6-luna',
        messages: [{ role: 'user', content: 'work' }],
        service_tier: 'flex',
        tracking: { activity: 'searchAnswerAgent' },
      }),
    ).rejects.toThrow(
      'OpenAI Flex is restricted to tracked background annotation and summary activities',
    );
    expect(mocks.chatCreate).not.toHaveBeenCalled();
  });
});
