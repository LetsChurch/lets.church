# Moving transcription to Cohere Transcribe 2

Status: built, off by default in production (2026-12-23). Nothing there uses Transcribe 2 until
`COHERE_TRANSCRIBE_2_LANGUAGES` is set on the transcribe worker or someone starts a
retranscription. The bake-off that led here is [at the end](#bake-off); its
scripts are in `services/transcribe/scripts/bakeoff/`.

## What changes

[Cohere Transcribe 2.0](https://huggingface.co/CohereLabs/cohere-transcribe-2.0)
is an open-weights (Apache 2.0) 2B speech recognition model. It replaces two of
the transcribe worker's four steps:

| Step                              | With Transcribe 2                                                                                                                                                             |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| faster-whisper `large-v2`         | Transcribe 2, in the language it writes clips of it in                                                                                                                        |
| wav2vec2 alignment                | Gone: Transcribe 2 times the words itself, in every language it supports                                                                                                      |
| titanet diarization               | Kept: Transcribe 2 doesn't identify speakers. Voices now have to be a little closer to count as one speaker, with either model (`DIARIZATION_DISTANCE_THRESHOLD`, 0.8 to 0.7) |
| wtpsplit sentences and paragraphs | In de, en, fr and it: [other steps](#punctuation). Otherwise unchanged                                                                                                        |

Transcribe 2 [tells the language](#language) too, from clips of the recording. The large
Whisper loads only to transcribe what Transcribe 2 can't, or for a stretch where
Transcribe 2 [got stuck](#loops). We accept ar, de, el, en, es, fr, it, ko, nl, pl, pt and
vi. The model also knows ja and zh, but times them by character.

## Language

We need to know it: uploads in a language Transcribe 2 doesn't support, such as Swedish or
Hebrew, go to the large Whisper, and later steps (punctuation, translation, search) depend
on it. Transcribe 2 can pick the language itself (`language=None`), but doesn't say which one
it picked. So `src/language.py` works it out from what it writes:

1. Take five 30-second clips, evenly spread over the time someone is speaking. The opening
   alone can be a song, or a greeting in another language.
2. Transcribe 2 writes each down, without being told a language.
3. A clip's language is the one its words are most common in, by the word lists of the
   [`wordfreq`](https://github.com/rspeer/wordfreq) package. It's clear when 90% of the
   words, at least 10 of them different, are real words of that language.
4. When at least four of the five clips are clear, and more than half are in the same language, the
   recording is in it, and Transcribe 2 is told so for the whole of it. Otherwise Whisper takes
   the recording and detects the language itself.

When the language is clear but Transcribe 2 can't be used after all (it's off for that
language, or its transcript fails a check), Whisper is told the language. A run limited to some
languages leaves an upload as it is when either model hears another.

The last check matters because Transcribe 2 always writes something. In a language it wasn't
trained on, that's Japanese characters (Hebrew, Hindi, Turkish), nonsense (Welsh, Russian) or
text that looks like German or Dutch (Swedish, Norwegian, Danish). A text language
detector (`lingua`) took the last kind for real German and Dutch. Now and then it
translates a Swedish clip into real Dutch or English, so three clear clips of five aren't
enough.

An editor's `language_override` skips all this.

Tried on 2026-12-30 on 208 public uploads. The 90% was set on others; needing four clear clips
rather than three was decided partway through these. They were one from each of 95
channels, 25 with an interpreter or another language in the title, 70 in Swedish and 18 in other
languages.

| In                                    | Uploads | Taken for                                           |
| ------------------------------------- | ------- | --------------------------------------------------- |
| English                               | 92      | English                                             |
| Interpreted, or in Spanish            | 25      | The language most of the clips are in (19 en, 6 es) |
| Swedish                               | 71      | None, so Whisper                                    |
| es, it, vi                            | 3       | The right one                                       |
| he, zh, id, mn, th, and Greek lessons | 16      | None, so Whisper                                    |
| No speech but one phrase              | 1       | None, so Whisper                                    |

All five clips were clear in 91 of the 92 in English, and four in the other. In Swedish, two
uploads had three clear clips and none had four. The nine sermons that had come out in Welsh or
Arabic were all taken for English. In public recordings of 40 languages (FLEURS), only Galician
was taken for another one, and Polish narrowly went to Whisper. By production's speeds, two and a
half more minutes of audio should take a 5090 about a second and the 4060 Ti about two; it hasn't
been timed there.

It replaced a small Whisper (`small`), which voted over the first five 30-second windows of
speech. That one heard Welsh or Arabic in some British and other English speakers for a whole
sermon, and the large Whisper then wrote it in Welsh. The larger ones did too,
except `large-v3`, and so did a detector that isn't Whisper (VoxLingua107 ECAPA).

Known limits:

- Galician is taken for Spanish, because Transcribe 2 writes it as good Spanish. Afrikaans,
  Luxembourgish and Catalan came close to passing as Dutch, German, and Portuguese or Spanish.
- Scripture readings in the smaller word lists fall just short: in Psalm 23, 77% of the words
  are real in Arabic, 88% in German and just under 90% in Greek. Two such clips and Whisper
  takes the recording. English is fine, except for a list of names (75% in Genesis 10).
- A recording that switches languages too often for most clips to be clearly in one goes to
  Whisper.

### Sermons with an interpreter

When a preacher speaks English and an interpreter repeats each sentence, the transcript should
be the English. The clips above can't be relied on to show that: Transcribe 2 often writes only the
interpreter's language, and even translates the preacher into it. So unless the language is
clearly English (in a Chinese phrase, each character counts as a word that isn't), it writes the
same clips down again, this time told they're in English. It then
writes both speakers, and leaves a clip with no English in it as it was. The recording is in
English with an interpreter when (`preached_in_english`):

- in at least four of the five clips, both times, 90% of the words are real words of the
  language of their sentence, and
- in more than half of the clips, told English, at least a fifth of the words are in English
  sentences.

Whisper then transcribes the whole recording, told it's in English, and leaves the interpreter out.
Transcribe 2 mixes the two languages. Whisper can't use letters of other alphabets here
(`non_latin_tokens`): where a sermon opened in Chinese, it wrote both languages down to the end.

When the language is English, ten different Chinese characters in one of at least three clips are enough by
themselves (`has_chinese`). In four sermons,
Transcribe 2 left the interpreter out of the other four clips, then wrote Chinese in 18%
to 37% of the paragraphs.

The first condition is for languages Transcribe 2 doesn't know. Told English, it makes
English-looking text of Swedish, with real English sentences here and there.

Tried on 2026-12-30 on 76 recordings in German, Dutch, Spanish, Chinese and Swedish: 27 of the
28 with an interpreter were found, and none of the 48 without one was taken for English. Of the
26 in Swedish, none had more than three clips of real words when the model was told nothing.
Another ten or so in seven other languages had no English in what the model wrote. It adds the
same two and a half minutes of audio again, and only for recordings that aren't clearly in
English.

Known limits:

- It can't tell which of the two is preaching. A sermon in Chinese interpreted into English
  also comes out in English only, from the interpreter, which is what most visitors read.
- A recording with under a minute of speech has too few clips to be taken for interpreted.
- An interpreted sermon with English in fewer than three clips keeps the interpreter's language.
  Setting `language_override` to `en` isn't enough: that skips this check, and Transcribe 2 mixes the
  two. Whisper has to do it as well, which only a channel can be set to (`always_whisper`).
- A recording mostly in English where the language is already clear isn't checked, so
  Transcribe 2 writes the interpreter down too.

### Finding out why

- The worker logs a `language check` line for each clip, with its time, likeliest language, share
  of real words and the start of its text, then the answer, and `interpreter check` lines for
  the same clips told English. When Whisper takes over, `using
  Whisper:` has the reason.
- The same clips, with their whole text, stay with the source file in the ingest bucket, as
  `languageClips`: in `.cohere-transcribe-2.json.gz`, or `.whisper.json.gz` when Whisper took
  the recording. `toldEnglish` is what the second check wrote. It's empty when an editor chose the language. An upload
  that a run leaves out keeps neither file, only the shares, in the reason on its row.
- For a retranscription, the reason is on its row on the **Retranscribe** page.

## Skipped speech

In a long pass Transcribe 2 now and then leaves out a few seconds of speech that
it writes down when it hears them in a short clip. So `fill_holes`
(`services/transcribe/src/speech.py`) listens again to every stretch of 2 seconds
or more without words that has at least 1.5 seconds of speech in it, with 2 seconds
on either side. What it hears goes in when three or more of its words aren't
already beside the hole (`src/holes.py`). It runs for new uploads and
retranscriptions, in every language, before the steps below. If it fails, the
transcript is used without it.

Measured on 12 English recordings (9.3 hours): of 958 gaps of 2 seconds or more, 17
had enough speech to listen to again, under 2 minutes of audio in all. One was a real
skip, five words of Greek, and it was filled; nothing was added to the others. Finding
the speech takes about 5 seconds per hour of audio on a laptop. With 0.3 seconds on
either side instead of 2, the model made up sentences in silent gaps.

Known limits:

- A skipped word or two stays skipped: that can't be told from a hesitation.
- Speech is only found where the transcript has a gap. If the words around it were
  stretched over it, there isn't one.

`reconcile` has a [rescue step](#how-reconcile-works) as well, which compares with
the old transcript instead.

## Loops

Transcribe 2 now and then gets stuck on a phrase. In a Spanish sermon with an
interpreter, 32 seconds came out as "no," 157 times and then hundreds of commas; over
the noise before a service it wrote "I'm gonna be honest with you" 13 times. A
transcript with more than 5% of its words in loops goes to Whisper as a whole
(`transcript_problem`), but these were a smaller share, and commas didn't count.

Whisper is given only what sounds like speech to a voice detector, which in an old recording
can be next to nothing: 27 seconds of a 48-minute funeral. So when Whisper writes less than half
as many words as Transcribe 2, not counting loops in either, Transcribe 2's are kept, with the
loops heard again as below (`_keep_over_whisper`). The funeral has 4,260 words that way, and had
77 from Whisper. It's not for a transcript in another script. And since the model makes up little
but loops over music or noise, nor for one with:

- more than 35% of its words in loops, or a phrase more than 12 times in a row after the second
  listen;
- under 20 words outside the loops, or under 10 a minute.

A dry run doesn't have Whisper transcribe, so it lists these as Whisper's.

So `redo_loops` (`services/transcribe/src/speech.py`) has the large Whisper listen
again to each stretch where a phrase of up to 8 words, or a punctuation mark, comes
6 times or more in a row (`src/loops.py`). It runs for new uploads and
retranscriptions, before the holes are filled, which takes care of speech missed just
after a loop:

- **Whisper repeats something too, and Transcribe 2 has its repeat up to 30 times:** it
  may be real, such as a chorus, and Transcribe 2's words stay. After a run of
  punctuation, it's Whisper's repeat that may be.
- **Both may be stuck:** Transcribe 2 has it more than 30 times, or it's punctuation, and
  Whisper has anything more than 30 times or, for a phrase, repeats something else. So Whisper listens
  once more, this time not allowed to write any run of 5 tokens twice. That answer counts only when at least 40% of it is new: different words, not
  repeats nor the looped words. It also takes at least 6 of those, 0.8 for each second of
  the loop, a voice detected in a fifth of the loop, and nothing it may be stuck on.
- **Whisper is still stuck, or writes little or nothing where a voice is detected:**
  it's no help, and Transcribe 2's words stay, without the runs of punctuation.
- **Anything else:** Whisper's words go in, with their own times.
  When it hears nothing, and no voice is detected either, the loop just goes.

In an English recording, Whisper is told the stretch's second language when there may be
one that Transcribe 2 supports. Told "en", it translated the Spanish above into English;
told "es", it wrote down both. Its first answer is kept from trying again by itself: a
chorus repeats, which by default makes it pick words at random, and one of ten
"Hallelujah"s became "Thank you." If this step fails, the transcript is used as it was. Words
kept from a run before this step are used again only if they have no loops.

Tried on 2026-12-29 with both full models: the Spanish sermon got its missing half
minute back in both languages. In nine English recordings chosen for real repetition
(25 repeats: "Hallelujah" up to 12 times, a congregation repeating "We love you, Lord", a
tweet read out nine times), all of it stayed. Three whole services with hymns had no
repeats to check. Finding them takes under 10 ms a sermon, and Whisper listens to
about 5 to 45 seconds for each. We had no recording of a loop over noise to try.

Asking Whisper again was tried on 2026-12-30 with 22 stretches from production. It
brought back 20 seconds of speech behind 150 times "great", and a sentence spoken over
microphone feedback (211 times "said"), though the sentence before that one is now there
twice. The other 20 came out as they did without it.

Known limits:

- Fewer than 6 repeats aren't looked at: people say things five times.
- A real repeat is lost when Whisper hears it only once, among other words.
- A real repeat said more than 30 times can be lost when both hear it and Whisper's second
  answer has enough other words. That's how the speech behind a hundred "great"s that both
  wrote is found, so the two can't be told apart.
- When Whisper is asked again, it can't write 5 tokens it already has, such as a second
  "in the name of the", so it may change or skip a phrase that was said twice. In a
  language such as Greek, that can be a single long word. And the limit counts Whisper's
  timestamps, so a phrase of up to 4 tokens that gets a segment of its own each time can
  still repeat. Then the loop stays.
- A loop over noise stays when Whisper gets stuck on the noise too, or a voice is
  detected in it. When Whisper makes something up there, that goes in. We
  can't tell noise from singing: in three services, the voice detector heard nothing
  through whole verses of the hymns.
- A sung repeat goes when Whisper writes little or nothing there and no voice is detected.

## Punctuation

Transcribe 2 ends sentences at a speaker's pauses ("I'm. In regular contact
with them."), and paragraphs end at sentence ends. wtpsplit, made for text with
too few breaks, trusts the ones it's given and fixes none of these. So:

1. `src/stumbles.py` leaves out "um" and small words said twice by hesitation ("in in the
   church"), in English. Transcribe 2's `clean` mode leaves most out already. Doubled words that
   are often right ("that that", "is is", "on on") or meant ("holy, holy", "I, I am the
   LORD") stay. Whisper's transcripts don't get this step.
2. `src/punctuation.py` reads the words without their punctuation through
   [fullstop-punctuation-multilang-large](https://huggingface.co/oliverguhr/fullstop-punctuation-multilang-large)
   and drops a period where it gives a sentence end 1% or less. These steps run right
   after Transcribe 2, so stored words have them done.
3. `src/citations.py` writes "Galatians 3 28" as "Galatians 3:28" (English).
4. `split_punctuated_segments` cuts sentences and paragraphs at what's left.
5. `touchUpTranscript`, a step of `processMediaWorkflow` before the paragraphs
   are annotated, has Luna copyedit eight paragraphs at a time, in every
   language but Chinese and Japanese: without spaces between words, its answer
   can't be matched to them. Only its punctuation and capitals are used
   (`packages/temporal/src/util/touch-up.ts`). In the same answer it lists words it
   thinks were misheard, and code decides which to replace; see
   [Misheard words](#misheard-words). It also lists what was said in Greek, Hebrew
   or Aramaic; see [below](#greek-hebrew-and-aramaic). If it fails for 3 hours (3 days in a
   `full` retranscription, which then reports it), the transcript is used as it was. `reconcile` and `whole-sermon` skip this step.
   A new upload shows the uncorrected transcript until then; one with a finished
   transcript of the same file keeps showing that, with its annotations.

   A passage that the model refuses, or gives back with other words, is tried once more with
   `OPENROUTER_ANNOTATE_FALLBACK_MODEL`, for its punctuation only. If that fails too, or takes two
   minutes, it stays as it was.

To see what each step changed in a transcript, a site admin can open **Transcript
Steps** in the **Admin actions** menu on the upload's page. It reads the files kept next to the
source: `.cohere-transcribe-2.json.gz` has the words before steps 1 to 3 (`steps`) and
before step 5 (`words`), `.touch-up.json.gz` has what step 5 did, with every
misheard word Luna listed, used or not, `.whisper.json.gz` has Whisper's own output, and the
backup has what `reconcile` and `whole-sermon` replaced.

Measured on 13 English sermons (23,627 words), counting only breaks where
OpenAI's `gpt-transcribe` and Whisper agree with each other:

|              | False breaks removed, of 165 | Good ones lost, of 1,191 | Missing ones added, of 69 | Commas, F1 |
| ------------ | ---------------------------- | ------------------------ | ------------------------- | ---------- |
| wtpsplit     | 0                            | 0                        | 0                         | 82         |
| Steps 1 to 3 | 76                           | 12                       | 0                         | 82         |
| All four     | 88                           | 10                       | 13                        | 85         |

Whisper keeps wtpsplit: its problem is missing breaks, and wtpsplit adds half of
them, better than this model does (F1 87 against 85).

### Misheard words

Luna reads the text without hearing the audio, so it sometimes "corrects" what
was really said ("are you ignorant?" to "arrogant"). A correction
(`packages/temporal/src/util/misheard.ts`) has to sound like the original and
leave the numbers alone. In English it also needs one of these:

- **A name in the program.** It's in the channel's name, the title or the
  description.
- **What was heard isn't a word.** It's in neither the dictionary nor an English
  Bible, and its consonants are nearly the correction's: "propitiary" to
  "propitiatory", "Haggad" to "Haggai".
- **The two sound the same.** All their consonants match, and the passage
  doesn't also use the word where it's right: "Armenian" to "Arminian", "flesh in
  the pan" to "flash in the pan". A name isn't changed to an ordinary word, or a
  word to its opposite ("morality" to "immorality").
- **It completes a verse.** With the words around it, the correction is in the
  KJV, WEB or BSB, and what was heard isn't: "philosophy and empty to seed" to
  "empty deceit". It can sound a bit more different ("place of the school" to
  "skull").
- **Preachers say it that way.** With the words around it, the correction is in at
  least ten times as many of our sermons as what was heard: "fiery guard" to
  "fiery dart", "West Venture Confession" to "Westminster". The counts are in
  `packages/temporal/src/util/scripture/data/sermon-phrases.tsv.gz`: the words, and
  runs of two and three, said in at least 20 of 21,000 sermons, on at least three
  channels, so that one show's repeated mistake doesn't count.
  `just export-sermon-phrases` makes it.

A full name preachers say isn't changed to one that sounds different: on a show
with Abner Chou as its guest, "Dr. Abendroth" becomes "Dr. Abner", and its host
stays Mike Abendroth.

Anything else, mostly one real word for another that sounds different, stays as
heard. No other transcript is needed, so new uploads get the same corrections as
old ones.

Graded against `gpt-transcribe` listening to the moment each word was said, on
Luna's corrections for whole sermons at low effort:

|                                    | Listed | Used | Right | Wrong | Unclear |
| ---------------------------------- | ------ | ---- | ----- | ----- | ------- |
| 89 sermons the rules were tuned on | 570    | 322  | 277   | 15    | 30      |
| 35 more sermons                    | 223    | 121  | 108   | 6     | 7       |

A wrong one is mostly a speaker's own slip or misquote put right, or a rare word
taken for a commoner one. Refusing two words that sound the same when sermons have
the heard one more often was tried: it stopped about two mistakes and 24 right
corrections.

In other languages the model's word is taken if it's spelled much like what was
heard. That was set on Swedish: on 8 excerpts and 2 runs it
listed 257 corrections, 230 were used, and of those 191 were right or had
AssemblyAI Universal 3.6 Pro or ElevenLabs Scribe v3 agreeing. Medium effort
listed more, but twice as many wrong ones, at twice the cost.

The others were tried on 29 uploads in 23 languages (2026-12-28), nearly all by
Aleph with Beth and Alpha with Angela, and read through rather than graded.

### Greek, Hebrew and Aramaic

Both speech models write these as nonsense English ("kai theas ein halagas").
In the same answer Luna also lists each such phrase and what it was
("καὶ θεὸς ἦν ὁ λόγος"). Code (`packages/temporal/src/util/original-language.ts`)
keeps one only if every word is in the Bible's Greek, Hebrew or Aramaic text, or is
a dictionary form of one that is, and sounds like what was heard. A word the
model lists once is marked every time it's said in the passage, unless English
speakers use it too ("Abraham", "logos").

The transcript keeps the words as heard: in the paragraph, the captions, the
text file and search. The phrase is an `ORIGINAL` annotation over them, stored
with the paragraphs, so annotating again leaves it. The transcript on the site
shows it in its own letters in place of the heard words, and hovering, tapping
or focusing it tells how it's said, what each word means and what was heard.
Only transcripts that get step 5 have them.

Each word is stored with its Strong's number and dictionary form, which is what
an index of original-language words would need: all forms of a word share both.
Prepositions with an ending (לוֹ, "to him") have no number, only the dictionary form.
The search on a transcript [finds them](#searching-a-transcript), and so does the
[site search](#searching-the-site). Hebrew and Aramaic numbers start with H, Greek with G,
and Strong's gives the New Testament's Aramaic (talitha, ephphatha) G numbers.

The word list is `util/scripture/data/original-words.tsv.gz`, made by
`just lb-export-original-words` from lets.bible's STEPBible data (CC BY 4.0, credited
in the popup).

Measured on 10 Greek excerpts from the Dividing Line, 187 of 195 words were
right (96%). In 15 Hebrew and Aramaic excerpts from 4 channels, every phrase
kept fit what was being discussed, read by eye without a key. It adds about 8% to
the cost of step 5. Known limits:

- A wrong ending can pass, when both forms are in the Bible and sound alike.
- Words that are only in the Septuagint are left as heard.
- A phrase is found again by the words listed, so one the model copies wrong is
  left as heard.
- In a long quotation the model can skip one of several words that sound the same:
  twice, John 1:1 came back without its second ἦν. A heard word that nothing in the
  answer accounts for is put back when it's written the same as another one in the
  phrase (`restoreSkipped`). It changed 2 of 152 saved phrases, both rightly. A
  skipped word that is in the phrase once stays out.

#### Searching a transcript

The search on the media page's transcript, in the desktop pane and the phone
drawer, finds these phrases by whatever people type for them. FlexSearch indexes
only the words as heard ("halagos"), so
`packages/web/src/util/original-search.ts` matches the phrases separately. The
spelling rules are in `packages/util/src/original-words.ts`, which the site search
uses too:

| Typed                                           | Finds              | Rule                                                                                                                                             |
| ----------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `λογος`, `שמע`                                  | λόγος, שְׁמַע         | Its own letters. Accents, vowel points and final forms don't matter. The start of a word is enough, from 2 letters.                              |
| `kyrios`, `kurios`; `chesed`, `hesed`, `khesed` | κύριος; חֶסֶד        | Transliteration, with the spellings that differ between books treated as the same (`SAME_SOUNDS`). The start of a word is enough from 4 letters. |
| `logos`, `elohim`                               | λόγου, אֱלֹהֵינוּ      | The dictionary form, when another form was said.                                                                                                 |
| `grace`                                         | χάριτος            | The English meaning, or the start of one of its words from 3 letters.                                                                            |
| `G3056`, `H2617`                                | λόγος, חֶסֶד         | The Strong's number, whole. It needs its letter: `3056` alone is searched only as text.                                                          |
| `greek`, `hebrew`, `aramaic`                    | Every phrase in it | The language's name, from 4 letters.                                                                                                             |
| `yhwh`, `yahweh`, `jehovah`; `yerushalayim`     | יְהוָה; יְרוּשָׁלִַם       | The usual spellings of a name that the rules don't make (`USUAL_SPELLINGS`).                                                                     |

Each word typed is looked up in both the text and the phrases, and a paragraph
has to have all of them, so `John logos` works. `El-Shaddai`, `λόγος/word` and
`H3068,H3069` count as two words each. `transcript-search.ts` does this
in the browser, when someone first searches; nothing is stored or sent. The
transcript highlights the whole phrase, with the same matcher.

When the transcript has such a phrase, the search bar shows an info icon
(`packages/web/src/components/original-search-hint.tsx`). It lists the ways to
search, using the clearest word said most in that transcript, and choosing one
runs the search.

English words that sound like Greek or Hebrew would light up phrases for no
reason. That's why a spelling that isn't exact needs at least three sounds in
common, and why `COMMON` lists words that never match a phrase. To add a spelling, add a rule to
`SAME_SOUNDS` and a case to `original-search.test.ts`. On one transcript, 1,688
English searches found the same paragraphs with and without phrase matching.

Known limits:

- A few English words still match by accident ("poor" finds πορνεία).
- FlexSearch splits "sh'ma" into "sh" and "ma", so it also lists unrelated
  paragraphs. `shema` and `shma` don't.

#### Searching the site

The media index has two more fields on a paragraph with such a phrase, both from
its `ORIGINAL` annotations (`splitOriginals` in
`packages/opensearch/src/original-words.ts`):

- `originals`: for each word, its letters, spellings, dictionary form and Strong's
  number, normalized. A search makes the same keys from what was typed
  (`originalQueryTerms`), so matching is by whole words.
- `originalParts`: the paragraph with the phrases in their own letters, not
  indexed. Result snippets come from it, so they show λόγος and not "halagos".

The query (`packages/opensearch/src/original-words.ts`) is one more clause beside
the English text, in the results, snippets, facets, counts and AI search. Most of the
words typed have to be in the paragraph, in either form. It differs from the
search on a transcript in three ways:

- The English meaning and the language's name don't count: "grace" and "greek"
  would bring in every sermon with a Greek word for it.
- Words have to be whole.
- About 1,500 everyday English words are also a spelling of a Greek or Hebrew one
  ("time" is τιμή, "love" sounds like לֵב). They're listed in
  `english-lookalikes.ts`, and a search for one means the English word. Rarer words
  and names can still match by accident, so a match by English letters scores far
  below one in the text. Greek or Hebrew letters score level with the text,
  which has them too in a sermon in that language, and Strong's numbers above it.

The AI answers read these passages in their own letters too: `searchMedia` puts them
in from the annotations, and `grepTranscript` and `recallWindows` get them from the
index. Quotes and meanings are still matched against the words as heard. A search
for one that any sermon in its scope says skips the answer's similarity cutoff, because a Greek word by itself
isn't close to anything ("kyrios" scored 0.298, with the cutoff at 0.3). For the same
reason, the ranking by meaning never puts such a sermon lower than the search by words
did.

On the dev index, 1,457 ordinary searches (keywords, logged searches and common
words) found the same number of sermons with and without the clause, in the same
order except for "adonai".

To turn it on, run the mappings (`push-mappings`, which each deploy does), then
index the uploads again. A retranscription does that for its own upload. Uploads
without these annotations have nothing to add, so no full reindex is needed.

## New uploads

`services/transcribe/src/activities.py::transcribe` uses Transcribe 2 when all
of these hold, and Whisper otherwise:

- the language is in `COHERE_TRANSCRIBE_2_LANGUAGES` (empty by default);
- the upload's channel isn't set to always use Whisper (the microphone button
  on the admin Channels page; meant for language lessons such as Aleph with
  Beth and Alpha with Angela);
- the result passes the checks in `src/engines.py`: mostly the language's own
  script, and no long repeating loop;
- Transcribe 2 didn't fail.

`transcript.json` and `upload_record.transcript_engine` name the model that
wrote the transcript. When an ordinary reprocess switches an upload with several
speakers from one model to the other, the names people gave its speakers are
dropped: the same speaker number can now be someone else.

### A process of its own

Transcribe 2 needs transformers 5, and the worker's NeMo needs transformers 4.
So `services/transcribe/cohere_transcribe_2/` is a separate `uv` project, and the worker
runs its `server.py` as a child process, started on first use. The model
revision is pinned in `model.json`, and torch, torchaudio and transformers are
pinned in `pyproject.toml`. Its torch is built for CUDA 13.2, which needs
**NVIDIA driver 595 or newer** on every GPU node (all five prod GPUs had
595.112.07 on 2026-12-10).

The image includes it only when built with `COHERE_TRANSCRIBE_2=1`, which
`docker-bake.hcl` sets. It adds about 10 GB. On ARM (Docker on a
Mac) it installs CPU-only torch and adds about 5 GB.

### Development

Dev transcribes English with Transcribe 2 too, so it runs the same steps as
production, but with the 450M `nano` model. `COHERE_TRANSCRIBE_2_MODEL` picks the
model when the image is built; the default outside `docker-compose.yml` is `full`.
Other languages go to `tiny.en`, as before. To use Whisper alone, set both
`COHERE_TRANSCRIBE_2` and `COHERE_TRANSCRIBE_2_LANGUAGES` to nothing in
`.envrc.local`.

Measured on 2026-12-26 on 9 minutes of English from three recordings, on the CPU of an
M4 Pro in Docker:

|                                   | `tiny.en`                      | `nano`                       |
| --------------------------------- | ------------------------------ | ---------------------------- |
| Time                              | 41 s (27 s of it word timings) | 40 s (6 s of it punctuation) |
| Words that differ from `full`     | 3.6%                           | 1.2%                         |
| Median word start, next to `full` | 61 ms                          | under 10 ms                  |

`nano` tells the language as well as `full` did for 31 of 32 uploads, all but the wedding
with one phrase, which it took for English. It makes `full`'s
mistakes at pauses ("never want to just. Freely give"), which `tiny.en` doesn't.

### Jobs at once

A transcription downloads, converts, uses the GPU and uploads, and about a third of
its time isn't on the GPU. So a worker can take several jobs at once
(`MAX_CONCURRENT_ACTIVITY_TASK_EXECUTIONS`), and one downloads or uploads while
another is on the GPU. Only one is on it at a time, by priority and then in the order
they ask, though none is passed over for good (`src/gpu_turn.py`), so the models and the memory they need stay as with one job.
The log says when each turn starts, how long the job waited, and how long it took.

From the step times of 815 uploads in the archive run (2027-01-01), a simulation puts
two jobs at 1.3 to 1.5 times the speed of one, depending on the GPU, and three at 1.3
to 1.6; a fourth adds nothing. Letting one job's speakers be worked out while
another is transcribed would add up to another tenth, but needs more memory.

A job can wait behind a long one while another GPU is free, so its time limit allows
six more hours for that. A worker that's told to stop finishes the job on its GPU and
hands the others back, for another worker to start over.

### GPU memory

Cards with at least 24 GB (the 5090s) keep both speech models loaded. Smaller ones (the
4060 Ti) swap: the model not in use waits in host memory. `MODEL_RESIDENCY`
forces `both` or `swap`. Swapping doesn't change the output.

Measured on the prod 4060 Ti (2026-12-10), with a 4.4 GiB tensor standing in for
Transcribe 2:

| Step                               | GPU used  | Time              |
| ---------------------------------- | --------- | ----------------- |
| Idle worker                        | 7,214 MiB |                   |
| + Whisper large-v2 fp16, after use | 11,151    | 2.2 s (from disk) |
| `unload_model(to_cpu=True)`        | 7,375     | 1.6 s             |
| + 4.4 GiB torch alloc              | 11,879    |                   |
| 4.4 GiB GPU → CPU, `empty_cache()` | 7,373     | 1.9 s             |
| 4.4 GiB CPU → GPU                  | 11,879    | 0.7 s             |
| Whisper `load_model()` from CPU    | 10,989    | 0.6 s             |

The "idle worker" already holds its own large-v2: the test loaded a second one.
So with both models loaded the worker should need about 7.2 GB, plus 6.3 GB at
Transcribe 2's peak: 13-14 GB of 16.
Swapping may turn out to be unnecessary there. Try `MODEL_RESIDENCY=both` on that
card during the dry run.

CTranslate2 hands back its memory on unload, and repeated cycles didn't creep.
Transcribe 2's own peak (6.3 GB for a 180-second window on the Mac) next to the
other loaded models still has to be checked on that card.

## Retranscribing existing uploads

Start a run from the admin's **Retranscribe** page, or with `just retranscribe`.
Every run says how each transcript is replaced:

| Mode           | Paragraphs and speakers                                 | Annotations                     | Summary    | LLM cost                                   |
| -------------- | ------------------------------------------------------- | ------------------------------- | ---------- | ------------------------------------------ |
| `reconcile`    | Kept, with new words                                    | Kept, moved onto the new words  | Kept       | None                                       |
| `whole-sermon` | Kept, with new words                                    | Made again, one pass per sermon | Made again | Annotation, summary, translation           |
| `full`         | Made again; speakers kept if [asked](#keeping-speakers) | Made again                      | Made again | Everything, as for a new upload            |
| `touch-up`     | Speakers kept, paragraphs cut again                     | Made again                      | Made again | Touch-up, annotation, summary, translation |

All four embed the changed paragraphs again and reindex the upload.

`whole-sermon`, `full` and `touch-up` mark the upload as annotated, so Redo Annotations
passes over it. Restoring puts back the times it was transcribed.

On Flex, whole-sermon annotation costs about $0.0035 an upload, the
`windows` strategy about $0.0095, and the summary about $0.001. Translation and
`full`'s other LLM steps come on top and weren't measured.

`touch-up` is for uploads that keep Whisper's words. It uses no GPU: it runs the
touch-up a new upload gets on Whisper's stored transcript, then annotates with
the usual strategy. Channels that always use Whisper are included, as their new
uploads are. An upload is held back when it has been touched up already or its transcript file is missing. A
dry run lists the uploads it would pick, at no cost. If annotating fails after the
transcript was corrected, use Redo Annotations: later runs pass over it.

`full` keeps the speakers of uploads where someone named or labelled one (see Keeping speakers).
When told to work them out again, it removes the labels and names set by hand. Names stay when there is only one
speaker. Prod had 426 labels and 1,550 names
on 2026-12-09. With **Work them out again** chosen, the page lists the speakers whose names the
chosen uploads would lose and how many uploads that affects, and says so again
before a real run starts. An upload that has one speaker now is counted as at
risk, since the new transcript may find more. `just retranscribe` gives no such
warning.

`full` backs up the old transcript, then does everything in one GPU job, as for a
new upload, so each original is downloaded once. The new transcript replaces the
old one however long either is. The page shows how many words each has, for
information only.

#### Keeping speakers

`full` has an option for the old transcript's speakers (**Speakers** on the page,
`keepSpeakers` for `just retranscribe`):

- **Keep where people named them** (`named`, the default): uploads where someone
  named a speaker, labelled a paragraph, or asked to name one and is waiting for
  an answer keep their speakers, names, labels and requests. The rest get new
  ones.
- **Keep all** (`all`): every upload keeps its speakers, including the ones
  that were split into too many. For uploads transcribed in early June 2026
  that is most of them, so prefer `named` for the archive.
- **Work them out again** (`none`): new speakers for every upload. The names go,
  and waiting requests are cancelled; restoring doesn't bring requests back.

Each new sentence goes to whoever spoke at that time in the old transcript, and
paragraphs end where that speaker changes (`util/keep-speakers.ts`). A label put
on one paragraph becomes the speaker of the sentences there. Voiceprints are kept
too. Mistakes in the old speakers stay, and speech the old transcript skipped
goes to the nearest speaker in time.

A run picks uploads that Whisper transcribed, in the chosen languages, most
popular first. Ones an earlier run held back or failed on come last, so a run
with a limit gets to new uploads. Uploads with no language on record are included, and left alone if
they turn out to be in another language, whichever model hears it. Uploads whose file was replaced and not
processed since are left out: their transcript and audio are still the old
file's. It goes at the
lowest priority, so a waiting new upload always goes next, and it waits while the search
cluster's disk is 80% full. Each upload is tried once per run, and its outcome
is in the `retranscription` table and on the page. A database, storage or model outage of up
to about 15 minutes is waited out; when 20 uploads in a row fail, the run stops
with an error instead of going through the rest. Only one run goes at a time.

`full` works on 24 uploads at once, and `whole-sermon` and `touch-up` on 6. A finished
one is replaced while slower ones go on. After every 2,000 uploads the run
starts a new workflow history, and only then waits for all that are in progress. Each can
hold a background worker slot for up to an hour while it waits on the LLM, and prod
has 32 slots (8 workers of 4) for everything. An upload in `full` is on a GPU for
about a quarter of its time, so 24 should keep all five GPUs busy. To go faster, add
workers or [jobs per worker](#jobs-at-once), and pass a higher `concurrency`: about 32
for three jobs each. A run that's going keeps the one it started with.

Replacing an upload's file stops any retranscription of the old one.

No mode runs the moderation screen again on a file that has had one, and neither
does a bulk reprocess: the recording is the same, and a flag would put uploads an
admin dismissed back in the queue. So speech that Whisper skipped goes on the page
unscreened. `full` does screen an upload that never was, or whose title or
description changed since.

Cancelling a run stops the uploads that are waiting for a GPU. One that's on a GPU
may get its new transcript before it notices. The run finishes the uploads whose
transcripts are being replaced, so none is left without annotations. In every mode
but `reconcile` that can take hours.

### Dry runs

A dry run transcribes and reports what would happen, and changes nothing. Each
dry run with a limit checks the same uploads, so check 200 in one run, not in
four of 50. The
new words are kept beside the original in the private ingest bucket
(`….cohere-transcribe-2.json.gz`), so the real run doesn't transcribe again.

### How reconcile works

`packages/temporal/src/util/reword.ts` lines the old words up with the new ones,
ignoring case, punctuation and how numbers are written ("2 .13" and "two
thirteen" match) and asking for the same time to within 3 seconds, then by text
alone for what's left. Each new word goes to the paragraph its neighbours came from,
and each annotation moves to the words that matched its own. A long stretch
Whisper skipped becomes new paragraphs, cutting a paragraph in two if it falls
inside one that has no annotation across it. They name no speaker unless the
whole recording has one: whoever Whisper skipped may not be the person speaking
before and after. A paragraph with no speech left in the
new transcript is removed, and its heading moves to the next one. That also removes a
speaker label someone put on just that paragraph.

When something is missing from the new transcript, the worker listens again to
just that passage, cut at sentence ends, because the long pass sometimes skips a
phrase. If the clip has the words, and skips nothing the long pass heard, it goes
in.

An upload is **held back**, unchanged and with the reason on the page, when:

- an annotation still has no place after listening again, or a removed
  paragraph's heading would land on one that has its own;
- a Bible reference has a different book or number in the new words, such as 8:20 for
  8:28: the old reference could be the wrong one (numbers written as words are
  only understood in English);
- fewer than half of the old words are in the new transcript, or the two are too
  different to line up in 30 seconds;
- a paragraph would grow past what search can index;
- too much is missing to listen to again.

In every mode that transcribes, one is also held back when its file was replaced
while it waited, or when it is being processed already.

When Transcribe 2 doesn't support the language, couldn't time a fifth of its words,
or gave a result that fails the checks for new uploads, `reconcile` and
`whole-sermon` hold the upload back. `full` has Whisper transcribe it again, then
does the rest as usual, so it gets new paragraphs, annotations and a summary. The
page says which and why. Later runs skip it unless it is named.

So reconcile never loses an annotation silently. In the 2026-12 trial on two
seed sermons, all 13 missing passages were ones Whisper had invented, so expect
some held-back uploads to need `whole-sermon` or a person's look rather than
more listening.

The English translation of a non-English transcript keeps the text made from the
old words. Its highlights still point at the right annotations. Paragraphs that
reconcile adds have no English until the upload is translated again. When it cuts
a paragraph in two, the English stays whole with the first half, without the
second half's highlights.

### Undoing it

Before anything is replaced, the transcript, annotations, summary and speaker
names are saved to the ingest bucket (`….whisper-transcript.json.gz`).
**Restore Whisper's** on the page, or `just restore-transcript <upload id>`, puts them back. Runs on an
already replaced transcript never overwrite that backup, and later runs skip a
restored upload unless it is named. A named upload that Transcribe 2 transcribed
whole is held back in `reconcile` and `whole-sermon`, which would undo its
corrected punctuation; `full` makes it again.

A restore isn't a setting: reprocessing a restored upload uses Transcribe 2 again
if it's on for the language. Set the channel to always use Whisper to prevent
that. An upload that had no summary before stays in search with the replaced
words until it's summarized.

### Alongside other work

Deleting an upload cancels its retranscription. An upload can't be moved to
another storage location while it's being retranscribed, or the other way round. Annotating or
translating an upload while its words change fails and starts over, so
highlights can't land on the wrong words.

## Speed

Every transcription adds a row to `transcription_run`: the model, the GPU, the
length of the audio, and the seconds each step took. The Retranscribe page shows
how many times faster than real time each model is, and sets the two side by
side for every upload both have done.

- **Recognition** is getting the words and their timings: for Whisper,
  transcription plus alignment. Compare the models by this.
- **Whole job** also covers downloading and finding speakers. `reconcile` and
  `whole-sermon` keep the old speakers, so their jobs have less to do and are
  labeled "New words only".

Whisper runs from before this was recorded have only a start and a finish. That
is saved as a whole-job time before a retranscription overwrites it. To compare
recognition on the same uploads, reprocess a few with Whisper first; they are
timed step by step from now on. Runs that an earlier reprocess overwrote are
gone.

## Rollout

Deploy between runs, not during one: the background workers may be new before the
transcribe workers are, and an old one fails on arguments it doesn't know.

Each step ends at a check; nothing after it starts until the check passes.

1. **Deploy, off.** Build the image with `COHERE_TRANSCRIBE_2=1` and leave
   `COHERE_TRANSCRIBE_2_LANGUAGES` empty. New uploads behave as before.
2. **Prove it on our GPUs.** Dry-run `reconcile` on about 200 English uploads
   from many channels. Check the speeds, the 4060 Ti's peak memory (below about
   14 GB), and the held-back share. Then listen to a sample of disagreements:
   nobody has yet judged by ear which model is right.
3. **Set the channels** that should always use Whisper.
4. **New uploads:** set `COHERE_TRANSCRIBE_2_LANGUAGES=en`. Read a sample for a week, then
   add languages one at a time. Keep Greek off until it works on Koine lessons.
5. **Existing uploads:** a real run of about 100. Check captions, outline,
   Scripture chips, speakers, translations and search on their pages. Then
   everything in English, then each other language that step 4 has covered.
6. **Held-back uploads:** choose per case to leave them on Whisper or run
   `whole-sermon` on them.
7. **Uploads with no paragraphs** (1,883 on 2026-12-09) have nothing to keep. The
   Reprocess page's migration does them.

The Reprocess page can also go by transcript pipeline version instead of engine: "Only
uploads older than transcript pipeline version 2" leaves out whatever this pipeline has
transcribed and annotated, with either engine. Whisper-only channels and
languages are included, unlike on the Retranscribe page. An upload gets the
version when its transcript, annotations and summary are done, there or in any
Retranscribe mode but `reconcile`; not if the punctuation touch-up or annotating
failed; the annotation backfill doesn't change it.
Unlike Retranscribe, it keeps no backup of the old transcript.

Decide on the mode before running the annotation backfill (the admin's **Redo
Annotations** page) over the archive:
annotating again there and then retranscribing with `whole-sermon` or `full` pays
for the same annotations twice. `reconcile` afterwards keeps them.

At the Mac's 60× real time on each of five GPUs, the archive's 64,800 hours
would take about 9 days. Step 2 replaces that guess.

## Bake-off

Run 2026-12-09 on 25 prod uploads (first 30 minutes of each), using the
Transcribe 2 2B model in `clean` mode on an M4 Pro Mac (MPS, bf16). The
comparison baseline is the transcript currently in prod (Whisper large-v2 plus
wav2vec2 alignment). There is no human reference transcript, so
"disagreement" measures how much changed, not which system is right;
`compare.py --review` writes an HTML page with a player cued to each
disagreement so a person can judge. Inputs: `select_sample.sql`, then
`run_cohere_transcribe_2.py`, then `compare.py`.

Sample: 14 English sermons and talks (one per random channel, 25–70 min long),
3 long English uploads (over 100 min), 3 Swedish, 3 Hebrew lessons and 2
Biblical Greek lessons.

### English (17 uploads)

- **Speed:** 60–67× realtime on the Mac (about 28 s per 30 minutes of audio),
  even though the model ran from git-main transformers on MPS.
- **Disagreement with Whisper:** a median of about 3% of words (0.9% to 8.5%),
  leaving out the Camping debate below. Nobody has yet listened to judge
  which side is right in each disagreement; that is what `review.html` is for.
- **Whisper dropped speech.** In _Harold Camping Debates Dr. James White_,
  Whisper produced 2,610 words for the first 30 minutes and Transcribe 2
  produced 4,839. Whisper skipped whole turns of Camping speaking (phone-line
  audio); Transcribe 2 transcribed them. Gaps like this are why the re-word
  plan needs its "fill gaps" step.
- **No decoder loops** (repeated n-grams) from either system on this sample.
- **Word timings** matched our wav2vec2-aligned timings to within 31–45 ms
  (median per upload), so the wav2vec2 step can go.
- **Scripture references are formatted better.** Transcribe 2 wrote
  references as `3:16` 16 times. Whisper wrote none that way; it produces
  forms like `2 .13`. That should help exact-match search.

**Annotation carry-over (English):** 585 annotations on these clips.

| Outcome                                      | BIBLE | KEYWORD | OUTLINE |
| -------------------------------------------- | ----- | ------- | ------- |
| Exact (same words)                           | 411   | 50      | —       |
| Partial (same passage, an edge word differs) | 53    | 9       | —       |
| Paragraph-level (always survives)            | —     | —       | 60      |
| Lost before the rescue step                  | 2     | 0       | —       |
| Lost after the rescue step                   | 0     | 0       | —       |

(Exact counts use number-normalized matching, so "verse one" matches "verse 1".)

That is **99.7% carried before the rescue step, and 100% after it**. A spot check of the partials found every one on
the right passage. They differ by a word at an edge, such as "verses 1 -3"
vs "verses one through 3", or a sentence boundary moving.

Only one of the two losses was real:

- **"your will be done on earth…"** starts at 30:06, past the 30-minute cut
  the bake-off transcribed. It is an artifact of the test.
- **"1 Corinthians 2 .13"** was a Transcribe 2 deletion. Its 10-minute
  window read "…raw propositions. These details…". Re-transcribing just that
  12-second stretch gave "…raw propositions. 1 Corinthians 2 13. These
  details…" in both modes. Long-form decoding occasionally skips a short
  phrase, and a targeted re-check recovers it. That is the rescue step in
  [How reconcile works](#how-reconcile-works).

### Non-English (8 uploads)

- **Swedish and Hebrew (unsupported, auto mode):** unusable, as expected. One
  Swedish file produced 388 words for 30 minutes, and alignment failed on
  whole windows. These must stay on Whisper, which the language routing
  already handles.
- **Biblical Greek lessons (detected `el`, which is supported):** Transcribe 2
  failed. It emitted Korean and Japanese characters mixed into Greek
  ("Εγώ, 디ダスカロス"), and alignment failed. Whisper's output, while
  imperfect, is far better. These are Koine Greek with Erasmian pronunciation,
  not Modern Greek. Lessons:
  - **Roll out by language and channel, not "every supported language."**
    Start with `en`. Add other languages only after spot-checking real uploads
    in them. Exclude language-teaching channels (Aleph with Beth, Alpha with
    Angela).
  - **Validate the output before writing it.** Reject a result whose
    characters fall outside the expected writing system for the language, or
    whose word count falls far below Whisper's for the same audio. Treat a
    rejected upload like an unsupported language and keep the Whisper
    transcript.

### Not yet measured

- Throughput on our own CUDA GPUs, with vLLM, for the migration schedule.
- Human verification of the disagreement stretches in `review.html`, beyond
  the spot checks above.
- Whether the in-place re-word misbehaves on paragraphs Whisper got badly
  wrong. The dry run will count emptied and added paragraphs.
