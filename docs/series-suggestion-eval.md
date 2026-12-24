# Series suggestion trial: can Jev pick a new upload's series? (2026-12-18)

When a channel uploads a sermon, can Jev (`jev-1.14.0`) say which of the channel's ongoing series it continues, so the upload
form can suggest or pre-select it? Harness, data and every raw result are in `seed-data/eval/series-suggest-20261218/`
(gitignored): `run.py` runs a variant, `score.py` scores it.

## Bottom line

- **Yes. Jev picked the right answer for 93% of uploads and almost never picked the wrong series.** Of 1,362 uploads that
  continue an ongoing series, it chose that series for 95.8%, a different series for 0.4%, and "none" for 3.8%.
- **The probabilities are usable as a confidence cutoff.** At ≥ 0.9, Jev suggests a series for 85% of the uploads that have
  one, and 96.4% of its suggestions match the labels. Many of the misses are gaps in the labels (see "False suggestions"):
  counting the clear ones as right, precision is about 99% at ≥ 0.9.
- **It costs almost nothing.** About 4,500 input tokens per upload: **$0.19 per 1,000 uploads**, p50 0.19 s, p95 0.26 s.
- **The transcript opening and outline help a little.** Without them (title, description, cited passages only), accuracy
  drops from 93.3% to 91.8%, and at ≥ 0.9 Jev suggests for 77% instead of 85%.
- **A rule baseline is much worse:** 78.5% accuracy, wrong series 10.6% of the time.
- **Only one channel was tested** (Bethlehem Bible Church). Run it on other channels before relying on it.

## Method

**Data.** Every upload on the `bbc` channel (2,518), with the series each was put in on 2026-12-18: 121 series covering 1,526
uploads, built from the church website's series tags plus runs of consecutive sermons through one book. Each upload carries its
title, description, the passages its transcript cites most (`BIBLE` annotations), its level-1 outline headings and the first
6,000 characters of its transcript.

**Replay.** Uploads are replayed in publish order. For each one, the candidates are the channel's series that had a sermon
*before* that day and whose latest sermon is within 180 days. Each candidate shows its title (book runs without their year
range, which would leak the future), its sermon count so far, and its last five sermons with their cited passages. Candidates
are ordered by most recent activity.

**Gold.** The upload's series if it's a candidate, otherwise `none`: a standalone sermon, the first sermon of a new series, or
a series resumed after more than 180 days. 20 uploads had no candidates and aren't scored, leaving 2,498: 1,362 series, 1,136
none.

**Question.** One Jev `choice`: one option per candidate (`s1`…`sN`) plus `none`, with guidance that expository series move
through one book in order, topical series share a theme or "part N" titles, and several series can run at once. State:
`{upload, candidateSeries}`.

**Baseline.** Pick the most recently active candidate whose last sermon cites the same main book as the upload, else one whose
last sermon shares two title words, else `none`.

## Results

| Variant | Accuracy | Series cases: right | Wrong series | Said none | None cases: suggested a series |
| --- | ---: | ---: | ---: | ---: | ---: |
| **Jev, full** (+ outline, transcript opening) | **93.3%** | **95.8%** | **0.4%** | 3.8% | 9.7% |
| Jev, metadata only | 91.8% | 93.9% | 0.7% | 5.4% | 10.7% |
| Rule baseline | 78.5% | 77.5% | 10.6% | 12.0% | 20.3% |

By the kind of series the upload belongs to (full): book runs 96.9%, named series 94.1%, none 90.3%.

**Confidence cutoffs (full).** "Suggested correctly" is the share of the 1,362 series cases where Jev's pick is right and
above the cutoff.

| Cutoff | Suggestions | Precision vs. labels | Series cases suggested correctly |
| --- | ---: | ---: | ---: |
| ≥ 0.5 | 1,414 | 92.1% | 95.7% |
| ≥ 0.7 | 1,340 | 94.4% | 92.9% |
| ≥ 0.8 | 1,297 | 95.5% | 91.0% |
| ≥ 0.9 | 1,207 | 96.4% | 85.4% |
| ≥ 0.95 | 1,108 | 96.8% | 78.8% |

Metadata only at ≥ 0.9: 96.7% precision, 77.3% suggested correctly.

## False suggestions are mostly label gaps

Of 110 `none` uploads where Jev suggested a series, a rough automatic check (upload's main cited book matches a book run, or
its title shares words with a named series) puts 63 down to gaps in the labels. Reading the 15 most confident of the rest
showed most are also right, for example:

- "Becoming A Better Theologian (part 35)", "Systematic Theology (part 9)", "Election (part 10) – [Romans 9]": parts of the
  series the church's website never tagged.
- "Commitment To The Church (part 3)" in a Matthew run that began with "Commitment To The Church – [Matthew 16]".
- "Law: What Is It Good For?" (1 Timothy 1:8) in the 1 Timothy run; "God is Just" in the A–Z "Attributes Of God" series.

Real misses look like "The Fall And The Need Of Redemption – [Genesis 3]" → the Ruth series (a redemption theme) and
"Questions & Answers About Forgiveness" → a Matthew run. The 5 wrong-series picks were all between two adjacent runs on the
same book (e.g. John 2014–15 vs. John 2016) at 0.66–0.72, where the line between the runs is itself a judgment call.

## Luna (`openai/gpt-6-luna`, reasoning low)

Same cases and state (`luna.py`, scored by `luna_score.py`). Luna answers in JSON with its choice, a self-reported confidence
and, when it picks `none`, an optional proposed title for a new series.

| | Accuracy | Series cases: right | Wrong series | None cases: suggested | $ / 1k uploads | p50 / p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Jev, full | 93.3% | 95.8% | 0.4% | 9.7% | $0.19 | 0.19 s / 0.26 s |
| Luna, low | 92.9% | 94.9% | 0.5% | 9.6% | $0.37 | 0.9 s / 2.7 s |

- **Choosing is a tie, but Luna's confidence is no use as a cutoff.** It says ≥ 0.95 for almost everything, so raising the
  cutoff barely changes anything: 93.7% precision at ≥ 0.95, against Jev's 96.4% at ≥ 0.9.
- **They mostly fail on the same uploads.** Both right 2,273, only Jev 58, only Luna 47, both wrong 120 (largely label gaps).
  Suggesting only where both agree gives 94.0% precision at 93.6% coverage, no better than Jev alone at ≥ 0.7.
- **Luna can name new series, and the names are good.** It marked 80 of the 121 series openers as the start of a new series.
  Most titles match the church's own: "1 Corinthians", "Heresy 101", "The Man Christ Jesus", "Enemies Within The Walls",
  "Simply Trinity Study". Some name the first sermon instead of the series: the Romans 2011–13 run as "Three Imputations",
  conferences by their first talk's theme. A few are wrong: "None Greater" as "The Attributes of God".
- **It also found series the labels missed.** It flagged 371 of 977 sermons in no series as new series. Many are real series
  the website never tagged: "Commonly Misinterpreted Passages", "Theology You Can Use", "Marks of Maturity", "Big Picture
  Theology". Others are one-off sermons on a book, named after the book.

## OpenAI Decisions API (`gpt-6-luna`)

[`POST /v1/decisions`](https://developers.openai.com/api/docs/guides/decisions) is OpenAI's typed-answer endpoint, the same
idea as Jev: it returns a choice with a probability per option, bills input only ($0.10 / M tokens) and generates no text.
`decisions.py` sends Jev's exact state as an `input_json` part and Jev's guidance and option descriptions as one `choice`
question.

| | Accuracy | Series cases: right | Wrong series | None cases: suggested | $ / 1k uploads | p50 / p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Jev | 93.3% | 95.8% | 0.4% | 9.7% | $0.19 | 0.19 s / 0.26 s |
| Decisions API | 92.8% | 96.0% | 0.5% | 10.9% | $0.33 | 0.35 s / 0.52 s |

| Cutoff | Jev: precision / suggested correctly | Decisions: precision / suggested correctly |
| --- | ---: | ---: |
| ≥ 0.7 | 94.4% / 92.9% | 92.8% / 94.3% |
| ≥ 0.8 | 95.5% / 91.0% | 93.7% / 93.3% |
| ≥ 0.9 | 96.4% / 85.4% | 94.3% / 91.5% |
| ≥ 0.95 | 96.8% / 78.8% | 94.7% / 89.6% |

- **It's a tie on accuracy.** Both right on 2,276 uploads, only Jev 55, only Decisions 43, both wrong 124.
- **Its probabilities are usable, but more confident than Jev's.** At the same cutoff it suggests more and is about 2 points
  less precise. Compared at equal coverage (Decisions ≥ 0.9 vs. Jev ≥ 0.8, both ~91%), Jev is about a point more precise,
  which is within the label noise described above.
- **It costs 1.7× Jev and takes 1.8× as long.** Still cheap and fast: $0.33 per 1,000 uploads, half a
  second at p95. No refusals in 2,498 requests.
- **It needs no new provider.** The app already calls OpenAI with `OPENAI_API_KEY`; Jev needs the TypeSafe key and client.

## Caveats

- **One channel.** BBC's titles usually name the passage, and its series are long expositions. Channels with vaguer titles,
  shorter series, or many concurrent ones may do worse; the metadata-only gap suggests transcripts matter more there.
- **Labels are partly derived.** Book-run series were grouped by the church's own book tags and a 120-day gap rule, so their
  boundaries are approximate, and some loose uploads belong in a series (above).
- **No new series.** Jev chooses; it doesn't write. When it says `none`, a new series still needs a title from the uploader.

## Recommendation

Use Jev to choose: it's as accurate as Luna and the Decisions API, the cheapest and fastest, and its probabilities work best
as a cutoff. The Decisions API is a close second and a reasonable choice if one fewer provider matters more than a point of
precision. Use Luna
only when Jev says `none`, to propose a title for a new series. Pre-select the series at ≥ 0.9, show it as a suggestion from 0.6
to 0.9, and show nothing below 0.6. Send the full state
(title, description, cited passages, outline, transcript opening), which needs the transcript, so suggest once transcription
and annotation finish rather than at upload time. Before shipping, rerun this harness on a few other channels' series.

## In production

`suggestUploadSeriesWorkflow` runs detached from `processMediaWorkflow` once a transcript is annotated. It sends Jev the
state and question above (`packages/temporal/src/util/series-suggestion.ts`) and keeps a pick of ≥ 0.7 in
`upload_series_suggestion`. The upload page offers that pick under the series field ("Use this series" or "Dismiss"). Once a
suggestion is dismissed, that upload gets no more. When an import source brought the upload in, in the last 14 days, and it isn't back
catalog (it has a date of its own, within 14 days of the import), the channel's admins get a `SERIES_SUGGESTED` notification, by email by default. It disappears once the
upload is in a series or the suggestion is dismissed.

