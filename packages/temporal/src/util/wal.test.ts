import { describe, expect, it } from 'vitest';

import { walArchiveLagBytes } from './wal';

const MB16 = 16 * 1024 * 1024;

describe('walArchiveLagBytes', () => {
  it('is zero when the segment before the current one is archived', () => {
    expect(
      walArchiveLagBytes(
        '00000001000000AB00000010',
        '00000001000000AB0000000F',
        MB16,
      ),
    ).toBe(0);
  });

  it('counts whole segments waiting to be archived', () => {
    expect(
      walArchiveLagBytes(
        '00000001000000AB00000010',
        '00000001000000AB0000000C',
        MB16,
      ),
    ).toBe(3 * MB16);
  });

  it('counts across a log id boundary', () => {
    // 16 MiB segments: 256 per log id, so AB/FF is followed by AC/00.
    expect(
      walArchiveLagBytes(
        '00000001000000AC00000001',
        '00000001000000AB000000FE',
        MB16,
      ),
    ).toBe(2 * MB16);
  });

  it('honors a non-default segment size', () => {
    const mb64 = 64 * 1024 * 1024;
    // 64 segments per log id.
    expect(
      walArchiveLagBytes(
        '000000010000000200000000',
        '00000001000000010000003E',
        mb64,
      ),
    ).toBe(mb64);
  });

  it('reads the segment a backup label or partial segment is named after', () => {
    expect(
      walArchiveLagBytes(
        '00000001000000AB00000010',
        '00000001000000AB0000000D.00000028.backup',
        MB16,
      ),
    ).toBe(2 * MB16);
    expect(
      walArchiveLagBytes(
        '00000002000000AB00000010',
        '00000001000000AB0000000E.partial',
        MB16,
      ),
    ).toBe(MB16);
  });

  it('reports no backlog for a timeline history file', () => {
    expect(
      walArchiveLagBytes('00000002000000AB00000010', '00000002.history', MB16),
    ).toBe(0);
  });

  it('counts everything before the current segment when nothing is archived', () => {
    expect(walArchiveLagBytes('000000010000000000000004', null, MB16)).toBe(
      3 * MB16,
    );
  });

  it('never goes negative', () => {
    expect(
      walArchiveLagBytes(
        '00000001000000AB00000010',
        '00000001000000AB00000010',
        MB16,
      ),
    ).toBe(0);
  });
});
