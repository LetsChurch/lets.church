import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const queries = vi.hoisted(() => ({
  signal: undefined as AbortSignal | undefined,
}));
vi.mock('@letschurch/opensearch', () => ({
  withVisitorSignal: (signal: AbortSignal, run: () => unknown) => {
    queries.signal = signal;
    return run();
  },
}));

import { createSearchGate, searchForVisitor } from './search-gate';

const stays = new AbortController().signal;

/** A search that finishes when told to. */
function search() {
  const { promise, resolve } = Promise.withResolvers<string>();
  return { run: vi.fn(() => promise), finish: () => resolve('found') };
}

describe('search gate', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs as many as it may, and the next in line as each finishes', async () => {
    const gate = createSearchGate({ running: 2, waiting: 5, maxWaitMs: 1000 });
    const searches = Array.from({ length: 4 }, search);
    const results = searches.map((s) => gate.run(stays, s.run));
    await vi.advanceTimersByTimeAsync(0);
    const started = () => searches.map((s) => s.run.mock.calls.length);
    expect(started()).toEqual([1, 1, 0, 0]);

    searches[1]?.finish();
    await expect(results[1]).resolves.toBe('found');
    expect(started()).toEqual([1, 1, 1, 0]);

    for (const s of searches) s.finish();
    await expect(Promise.all(results)).resolves.toHaveLength(4);
  });

  it('turns away those past the end of the line', async () => {
    const gate = createSearchGate({ running: 1, waiting: 1, maxWaitMs: 1000 });
    const first = search();
    const second = search();
    const third = search();
    const results = [first, second].map((s) => gate.run(stays, s.run));
    await expect(gate.run(stays, third.run)).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
    expect(third.run).not.toHaveBeenCalled();
    first.finish();
    second.finish();
    await Promise.all(results);
  });

  it('turns away those that wait too long, and never starts them', async () => {
    const gate = createSearchGate({ running: 1, waiting: 1, maxWaitMs: 1000 });
    const slow = search();
    const waiting = search();
    const result = gate.run(stays, slow.run);
    const refused = expect(gate.run(stays, waiting.run)).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
    await vi.advanceTimersByTimeAsync(1000);
    await refused;
    slow.finish();
    await result;
    expect(waiting.run).not.toHaveBeenCalled();
  });

  it("gives up the place of a visitor who leaves, and doesn't run theirs", async () => {
    const gate = createSearchGate({ running: 1, waiting: 1, maxWaitMs: 1000 });
    const first = search();
    const gone = search();
    const next = search();
    const visitor = new AbortController();
    const running = gate.run(stays, first.run);
    const left = expect(
      gate.run(visitor.signal, gone.run),
    ).rejects.toMatchObject({ code: 'CLIENT_CLOSED_REQUEST' });
    visitor.abort();
    await left;

    const waiting = gate.run(stays, next.run);
    first.finish();
    next.finish();
    await expect(Promise.all([running, waiting])).resolves.toHaveLength(2);
    expect(gone.run).not.toHaveBeenCalled();
    await expect(gate.run(visitor.signal, gone.run)).rejects.toMatchObject({
      code: 'CLIENT_CLOSED_REQUEST',
    });
  });

  it('frees the place of a search that fails', async () => {
    const gate = createSearchGate({ running: 1, waiting: 0, maxWaitMs: 1000 });
    await expect(
      gate.run(stays, () => Promise.reject(new Error('timed out'))),
    ).rejects.toThrow('timed out');
    await expect(gate.run(stays, async () => 'found')).resolves.toBe('found');
  });
});

describe('searchForVisitor', () => {
  it('reports a failure as the visitor leaving only if they left', async () => {
    const fail = () => Promise.reject(new Error('Request aborted'));
    await expect(searchForVisitor(stays, fail)).rejects.toThrow(
      'Request aborted',
    );
    await expect(
      searchForVisitor(AbortSignal.abort(), fail),
    ).rejects.toMatchObject({ code: 'CLIENT_CLOSED_REQUEST' });
  });

  it("cancels a search's other queries when one fails, or the visitor leaves", async () => {
    await expect(
      searchForVisitor(stays, () => Promise.reject(new Error('full'))),
    ).rejects.toThrow('full');
    expect(queries.signal?.aborted).toBe(true);

    await searchForVisitor(stays, async () => 'found');
    expect(queries.signal?.aborted).toBe(false);

    const visitor = new AbortController();
    const { run, finish } = search();
    const result = searchForVisitor(visitor.signal, run);
    visitor.abort();
    expect(queries.signal?.aborted).toBe(true);
    finish();
    await result;
  });
});
