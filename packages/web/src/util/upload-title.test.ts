import { describe, expect, it } from 'vitest';

import { titleFromFileName } from './upload-title';

describe('titleFromFileName', () => {
  describe('names with spaces (written by a person)', () => {
    it('keeps casing and hyphens, collapsing whitespace runs', () => {
      expect(titleFromFileName('Jonah -  BSB  Audio.mp4')).toBe(
        'Jonah - BSB Audio',
      );
    });

    it('keeps underscores and dots inside the name', () => {
      expect(titleFromFileName('Ps. 23 – the_good_shepherd.MOV')).toBe(
        'Ps. 23 – the_good_shepherd',
      );
    });

    it('does not capitalize lowercase words', () => {
      expect(titleFromFileName('sermon on the mount.mp3')).toBe(
        'sermon on the mount',
      );
    });

    it('trims leading and trailing whitespace and tabs', () => {
      expect(titleFromFileName('  Easter\tSunday  .m4a')).toBe('Easter Sunday');
    });

    it('works without an extension', () => {
      expect(titleFromFileName('Jonah - BSB Audio')).toBe('Jonah - BSB Audio');
    });
  });

  describe('slug names (no spaces)', () => {
    it('turns separators into spaces and capitalizes each word', () => {
      expect(titleFromFileName('my-great-sermon.mp4')).toBe('My Great Sermon');
      expect(titleFromFileName('2024_01_05_sunday-service')).toBe(
        '2024 01 05 Sunday Service',
      );
    });

    it('splits on dots unless they sit between digits', () => {
      expect(titleFromFileName('sunday.service.2024.mp4')).toBe(
        'Sunday Service 2024',
      );
      expect(titleFromFileName('episode.01.mp3')).toBe('Episode 01');
      expect(titleFromFileName('2024.01.05.sermon.mp4')).toBe(
        '2024.01.05 Sermon',
      );
    });

    it('collapses runs of mixed separators', () => {
      expect(titleFromFileName('__my--great..sermon__.mp4')).toBe(
        'My Great Sermon',
      );
    });

    it('does not lowercase acronyms or mixed case', () => {
      expect(titleFromFileName('BSB_audio.mp3')).toBe('BSB Audio');
      expect(titleFromFileName('iPhone-recording.MOV')).toBe(
        'iPhone Recording',
      );
    });

    it('keeps a single word as is apart from the first letter', () => {
      expect(titleFromFileName('jonah.mp4')).toBe('Jonah');
      expect(titleFromFileName('BSB.mp4')).toBe('BSB');
    });
  });

  describe('duplicate markers', () => {
    it('drops a "(n)" or "copy" suffix so a slug is still cleaned up', () => {
      expect(titleFromFileName('my-great-sermon (1).mp4')).toBe(
        'My Great Sermon',
      );
      expect(titleFromFileName('sunday_service copy.mov')).toBe(
        'Sunday Service',
      );
      expect(titleFromFileName('sunday_service copy 2.mov')).toBe(
        'Sunday Service',
      );
    });

    it('handles the Windows " - Copy" formats on a slug', () => {
      expect(titleFromFileName('my-sermon - Copy.mp4')).toBe('My Sermon');
      expect(titleFromFileName('my-sermon - Copy (2).mp4')).toBe('My Sermon');
    });

    it('leaves a typed name as typed, since the suffix may be its own', () => {
      expect(titleFromFileName('Jonah - BSB Audio (2).mp4')).toBe(
        'Jonah - BSB Audio (2)',
      );
      expect(titleFromFileName('Hebrews Series (3).mp4')).toBe(
        'Hebrews Series (3)',
      );
      expect(titleFromFileName('Carbon Copy.mp3')).toBe('Carbon Copy');
      expect(titleFromFileName('Sunday Service - Copy (2).mp4')).toBe(
        'Sunday Service - Copy (2)',
      );
    });

    it('keeps "copy" or parentheses that are part of the title', () => {
      expect(titleFromFileName('Copy.mp4')).toBe('Copy');
      expect(titleFromFileName('Psalm 23 (KJV).mp3')).toBe('Psalm 23 (KJV)');
      expect(titleFromFileName('Matthew 5 (Part 1).mp3')).toBe(
        'Matthew 5 (Part 1)',
      );
    });
  });

  describe('extensions', () => {
    it('drops a trailing extension of any case', () => {
      expect(titleFromFileName('Jonah Audio.WAV')).toBe('Jonah Audio');
    });

    it('drops only the last extension', () => {
      expect(titleFromFileName('Jonah Audio.final.mp4')).toBe(
        'Jonah Audio.final',
      );
    });

    it('keeps a trailing number that is not an extension', () => {
      expect(titleFromFileName('Romans 8.28')).toBe('Romans 8.28');
      expect(titleFromFileName('Romans 8.28.mp3')).toBe('Romans 8.28');
      expect(titleFromFileName('notes-v1.2')).toBe('Notes V1.2');
      expect(titleFromFileName('romans-8.28.mp3')).toBe('Romans 8.28');
    });

    it('keeps a dotted suffix that starts with a digit', () => {
      expect(titleFromFileName('Romans 8.28a')).toBe('Romans 8.28a');
      expect(titleFromFileName('rec 1.5x')).toBe('rec 1.5x');
      expect(titleFromFileName('sermon.1080p')).toBe('Sermon 1080p');
      expect(titleFromFileName('sermon.1080p.mp4')).toBe('Sermon 1080p');
    });

    it('drops 3gp, 3gpp and 3g2 extensions', () => {
      expect(titleFromFileName('phone-video.3gp')).toBe('Phone Video');
      expect(titleFromFileName('voice.3gpp')).toBe('Voice');
      expect(titleFromFileName('Phone Video.3G2')).toBe('Phone Video');
    });

    it('keeps a suffix too long to be an extension', () => {
      expect(titleFromFileName('Jonah.verylongsuffix')).toBe(
        'Jonah Verylongsuffix',
      );
    });
  });

  it('returns empty when nothing usable remains', () => {
    expect(titleFromFileName('')).toBe('');
    expect(titleFromFileName('.mp4')).toBe('');
    expect(titleFromFileName('---.mp4')).toBe('');
    expect(titleFromFileName('   .mp4')).toBe('');
  });
});
