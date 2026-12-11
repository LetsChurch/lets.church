import { describe, expect, it } from 'vitest';

import {
  PRIORITY_IMPORT,
  PRIORITY_SYSTEM,
  PRIORITY_USER,
  toPriority,
} from './queues';

describe('toPriority', () => {
  it('keeps one of our priorities', () => {
    expect(toPriority({ priorityKey: PRIORITY_USER })).toEqual({
      priorityKey: PRIORITY_USER,
    });
    expect(toPriority({ priorityKey: PRIORITY_IMPORT })).toEqual({
      priorityKey: PRIORITY_IMPORT,
    });
  });

  it('maps a run without one to Temporal’s default, PRIORITY_SYSTEM', () => {
    expect(toPriority(undefined)).toEqual({ priorityKey: PRIORITY_SYSTEM });
    expect(toPriority({})).toEqual({ priorityKey: PRIORITY_SYSTEM });
  });

  it('maps an unknown key to PRIORITY_SYSTEM', () => {
    // oxlint-disable-next-line temporal/priority-constant -- an unknown key on purpose
    expect(toPriority({ priorityKey: 9 })).toEqual({
      priorityKey: PRIORITY_SYSTEM,
    });
  });
});
