// Derive a human-friendly default upload title from an original file name.
//
// A name that already contains spaces was written by a person, so it is kept
// as typed (casing and punctuation intact); only the extension is dropped and
// whitespace runs are collapsed:
//   "Jonah -  BSB  Audio.mp4"   -> "Jonah - BSB Audio"
//
// A name without spaces is treated as a slug: separators (-, _, and . unless
// between digits) become spaces and each all-lowercase word gets a capital first
// letter; words that already have capitals are kept (so acronyms and names
// like iPhone survive):
//   "my-great-sermon.mp4"       -> "My Great Sermon"
//   "2024_01_05_sunday-service" -> "2024 01 05 Sunday Service"
//   "BSB_audio.mp3"             -> "BSB Audio"
//   "iPhone-recording.mov"      -> "iPhone Recording"
//
// Returns '' when nothing usable remains, so callers can fall back.
export function titleFromFileName(fileName: string): string {
  // Drop the extension. It must start with a letter (or be 3gp/3gpp/3g2), so a
  // trailing number such as the verse in "Romans 8.28", the version in
  // "notes-v1.2" or the resolution in "sermon.1080p" is kept.
  const base = fileName.replace(/\.(?:[a-z][a-z0-9]{0,7}|3gpp?|3g2)$/i, '');

  // An OS or browser adds a marker to a duplicate download or copy
  // ("sermon (1)", "sermon copy 2", "sermon - Copy (2)"). If the name is a
  // slug apart from that marker, drop it so the slug is still cleaned up. A
  // name typed with spaces keeps it: there "(3)" or "Copy" may be the title's.
  const marker = /\s+(?:-\s+)?(?:\(\d+\)|(copy)(?:\s+\(?\d+\)?)?)\s*$/i.exec(
    base,
  );
  const unmarked = marker ? base.slice(0, marker.index) : base;
  const isSlug =
    !/\s/.test(unmarked.trim()) &&
    // "Carbon Copy" is a title, "sunday_service copy" a copied slug.
    (!marker?.[1] || /[_\-.]/.test(unmarked));
  const slug = isSlug ? unmarked : null;

  if (slug === null) {
    return base.replace(/\s+/g, ' ').trim();
  }

  return (
    slug
      // A dot between digits is a decimal or verse (v1.2, 8.28), not a break.
      .replace(/[_-]+|(?<!\d)\.+|\.+(?!\d)/g, ' ')
      .trim()
      .split(' ')
      .filter(Boolean)
      // Leave words that already carry capitals (BSB, iPhone) as they are.
      .map((word) =>
        /\p{Lu}/u.test(word)
          ? word
          : word.charAt(0).toUpperCase() + word.slice(1),
      )
      .join(' ')
  );
}
