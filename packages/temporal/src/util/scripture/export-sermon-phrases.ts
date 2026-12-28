import { createReadStream, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { gzipSync } from 'node:zlib';

import { phrase } from '../english';

// Writes data/sermon-phrases.tsv.gz to stdout: the words, and runs of two and
// three, that our sermons use, with how many use them. `just
// export-sermon-phrases <channels.tsv> <transcripts.tsv>...` tells what goes in.

// Fewer is often one speech model's mistake, or one show's own name.
const MIN_SERMONS = 20;
const MIN_CHANNELS = 3;
const MAX_RUN = 3;
// A counter for each hash, so that only what can be frequent enough is kept.
const COUNTERS = 2 ** 28;

const [channelsFile, ...files] = process.argv.slice(2);
if (!channelsFile || files.length === 0) {
  throw new Error('Usage: export-sermon-phrases channels.tsv transcripts.tsv…');
}
const channelOf = new Map(
  readFileSync(channelsFile, 'utf8')
    .split('\n')
    .map((line) => line.split('\t'))
    .map(([upload = '', channel = '']) => [upload, channel]),
);

function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  }
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  return ((h ^ (h >>> 13)) >>> 0) % COUNTERS;
}

/** The runs in each sermon. Its paragraphs are on consecutive lines. */
async function* sermons(): AsyncGenerator<{ id: string; runs: Set<string> }> {
  for (const file of files) {
    let id = '';
    let runs = new Set<string>();
    for await (const line of createInterface({
      input: createReadStream(file),
    })) {
      const tab = line.indexOf('\t');
      if (line.slice(0, tab) !== id) {
        if (id) yield { id, runs };
        id = line.slice(0, tab);
        runs = new Set();
      }
      const words = phrase(line.slice(tab + 1))
        .trim()
        .split(' ');
      for (let i = 0; i < words.length; i++) {
        let run = '';
        for (let n = 0; n < MAX_RUN && i + n < words.length; n++) {
          run += `${n > 0 ? ' ' : ''}${words[i + n]}`;
          if (run) runs.add(run);
        }
      }
    }
    if (id) yield { id, runs };
  }
}

const counters = new Uint8Array(COUNTERS);
for await (const { runs } of sermons()) {
  for (const run of runs) {
    const at = hash(run);
    counters[at] = Math.min(255, (counters[at] ?? 0) + 1);
  }
}
const found = new Map<string, { sermons: number; channels: Set<string> }>();
for await (const { id, runs } of sermons()) {
  const channel = channelOf.get(id);
  for (const run of runs) {
    if ((counters[hash(run)] ?? 0) < MIN_SERMONS) continue;
    let entry = found.get(run);
    if (!entry) found.set(run, (entry = { sermons: 0, channels: new Set() }));
    entry.sermons += 1;
    if (channel && entry.channels.size < MIN_CHANNELS) {
      entry.channels.add(channel);
    }
  }
}
const lines = [...found]
  .filter(
    ([, { sermons: n, channels }]) =>
      n >= MIN_SERMONS && channels.size >= MIN_CHANNELS,
  )
  .map(([run, { sermons: n }]) => Buffer.from(`${run}\t${n}\n`))
  // By bytes, the order `sermonsWith` looks them up in.
  .sort(Buffer.compare);
process.stdout.write(gzipSync(Buffer.concat(lines), { level: 9 }));
