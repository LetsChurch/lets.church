# Evaluating and tuning the annotation prompt

## Purpose

The annotation activity (`packages/temporal/src/activities/background/annotate-upload.ts`) finds a transcript's section headings, Scripture references and keywords with `openai/gpt-6-luna` on OpenAI Flex. How it asks is a strategy, set for new uploads by `ANNOTATE_STRATEGY`:

| Strategy | Calls | References found (allusions) | Flex cost per sermon |
| --- | --- | --- | --- |
| `windows` (default) | One per 8 paragraphs for verses (medium effort), plus one for headings and keywords (medium effort) | 90% (81%) | about $0.0095 |
| `whole-sermon` | One for verses (medium effort), plus one for headings and keywords (medium effort) | 84% (63%) | about $0.0035 |
| `single-call` | One for everything (high effort) | 70% (27%) | about $0.003 |

Measured in December 2026 on the 12 gold-set sermons (`just eval-scripture-refs`), with the deterministic layers merged in. Headings matched human-made chapters about as well with either split strategy as with `single-call`. To go back to the old behavior, set `ANNOTATE_STRATEGY=single-call` on the background worker and restart it; no code change is needed.

- `windows` has the model echo eight paragraphs with links added, and shows it the paragraphs around them for context.
- `whole-sermon` has it list each reference as a paragraph number, the exact words, and the verse. The code finds those words in the transcript, correcting a wrong paragraph number and dropping words that aren't there.
- Both ask for headings as a paragraph number, that paragraph's opening words and a title, and for keywords as plain words. The code then highlights every occurrence of a keyword, matching singular and plural forms of its last word.
- A failed call doesn't discard the others: finished calls are kept in the activity's heartbeat details, so a retry only repeats what failed. If the content filter refuses one window, only that window goes to the fallback model. If up to a quarter of the windows can't be annotated at all, the upload is saved without them; the deterministic layers still find the citations and quotations there.

The split prompts are in `annotate-transcript-split.ts`. Everything below about evaluating the prompt describes `single-call`, whose `SYSTEM_PROMPT` is in `annotate-transcript.ts` and which the admin eval page and model-matrix CLI run. The split prompts reuse its section and Scripture-link rules, so changing those rules changes every strategy.

### Re-annotating the archive

Start it from **Redo Annotations** in the admin area (`/dashboard/admin/backfill-annotations`). The page shows how many uploads are left and roughly what they will cost, and follows, cancels and resumes the run. Try it on about 100 uploads first: that is the limit it suggests.

It runs `backfillAnnotationsWorkflow` with `whole-sermon`, or with `windows` if you choose it. For each transcribed upload it annotates, rewrites the English translation when there is one, rewrites the summary and chapter descriptions (they are tied to the headings), and reindexes. At December 2026 prices `whole-sermon` costs about $0.003 for annotating plus $0.001 for the summary: roughly $360 for 92,000 uploads.

- The start time (`since`) is when the split strategies went live, and can't be in the future. Only uploads transcribed before it are backfilled, and annotations made after it are kept, so better `windows` results aren't replaced.
- It replaces every annotation of an upload, its summary and its English translation. It never changes transcript paragraphs, speaker names (`speaker_attribution`) or speaker labels (`speaker_paragraph_label`). Transcribing an upload again can lose the names and labels people set, so don't do that just to get new annotations.
- Each upload is marked (`upload_record.annotations_backfilled_at`) once every step is done. Starting again with the same start time resumes a stopped run and retries the uploads that failed. The page fills in the last run's.
- It runs at the lowest priority, two batches at a time, 20 uploads at once in each. The page doesn't offer `shards`, `concurrency` and `maxDiskPercent`; to change them, start the workflow from Temporal with the ID `backfill-annotations`, so the page still follows it. Each shard holds one background activity slot.
- Flex often turns calls away when it is busy. Each upload is retried for about an hour, then logged, counted and skipped. When every upload in a batch fails that way, the whole batch waits and tries again, for several hours.
- It pauses while OpenSearch disk usage is at or above `maxDiskPercent` (default 80), for the reason given in `docs/scripture-references.md`.
- Its calls are recorded in `llm_call` as `backfillAnnotations` and `backfillSummaries`, so its cost can be told apart and the admin lists of failed annotations and summaries don't show uploads it is working on.

### New uploads when Flex is busy

A new upload's touch-up, annotation, translation and summary run on Flex too. Refused calls are retried after 1, 2, 4, 8 and 16 minutes, then every 30. Once Flex has been refusing the upload for 30 minutes, a refused call goes to OpenAI's standard tier instead, at twice the price (`hasWaitedForFlex` in `packages/temporal/src/util/llm.ts`). In the 60 days to 2026-12-28, 1 in 10 uploads was refused at least once, half of those were annotated within 4 minutes, and 14 waited over an hour. The backfill above, reprocessing and retranscribing (priority `PRIORITY_REPROCESS`) never leave Flex.

These steps start as soon as a new upload is transcribed, while it is still transcoding. For a replaced file they wait for the transcode, because until then the page plays the old file.

### The `single-call` prompt

The model gets the whole transcript and returns it as markdown with section headings and inline scripture/keyword links. The `SYSTEM_PROMPT` constant in `annotate-transcript.ts` is the system prompt. It runs with `reasoning_effort: 'high'` (`ANNOTATE_REASONING_EFFORT` in `packages/temporal/src/util/llm.ts`) and otherwise default sampling parameters. On a 235-sermon sample of real uploads, high effort beat the default on headings in a blind comparison, found nearly twice as many Scripture allusions at the same precision, and was refused by the content filter no more often, for about 35% more annotate cost. The content-filter fallback does not receive the reasoning effort. The admin eval page and model-matrix CLI route through OpenRouter so arbitrary models can be compared, and they send no reasoning effort, so a luna eval there reflects the default effort rather than production. Neither path sends `temperature`, because supported overrides vary by model.

This document is the reference for evaluating that prompt — verifying that changes don't regress, and qualifying new candidate models before swapping them into the activity. Scripture references are also found by deterministic layers merged with the prompt's links; see `docs/scripture-references.md` for those and their gold-set eval (`just eval-scripture-refs`).

To decide whether a new model is worth switching to, follow [Qualifying a new model](#qualifying-a-new-model).

There are four evaluation surfaces:

1. **In-app eval page** at `/dashboard/admin/llm-eval` (admin-only). Runs one upload against up to eight models in parallel, with a choice of production full-transcript annotations or experimental source-span edits with targeted repair. Does not write annotations to the DB, but every chat-completion call is logged to the `llm_call` table with `activity='evalAnnotate'` / `'evalSummarize'` so cost is captured. Use when comparing models and annotation strategies.

2. **Reproducible model matrix CLI** via `just eval-annotation-models`. Runs a model list against the gold corpus, both annotation strategies, and repeated trials. It resolves current OpenRouter model versions and pricing before spending, resumes completed runs, and writes machine-readable results plus a Markdown report. Use for model qualification and cost/quality comparisons.

3. **Direct OpenRouter testing** with a local prompt file. Bypasses the production code so the prompt itself can be iterated freely. Use when changing the prompt.

4. **`llm_call` audit log**. Every production + eval call lands here with `model`, `activity`, `upload_record_id`, token counts, computed cost, provider cost, `outcome` (`success` / `guard_length_truncation` / `guard_content_filter` / `guard_silent_summarization` / `guard_invalid_response`), `error_message`, and `duration_ms`. Filter by `outcome != 'success'` to find pay-but-reject calls; aggregate by `(model, day)` for cost trends. Indices on `(model, created_at)`, `(activity, created_at)`, `(upload_record_id)` make those queries cheap.

## Acceptance criteria

A prompt + model combination should meet all of these on a realistic full-length transcript (≥40 min). Short clips (≲100 paragraphs) get a softened heading-count criterion — see criterion 2.

1. **No banter heading.** When the program opens with banter (welcomes, weather, tech setup, scheduling chitchat, sponsor reads), those paragraphs must stay as plain text — the first `#` heading appears later, at the first substantive teaching section. Forbidden titles include "Welcome and Technical Setup", "Opening Banter", "Introductory Chatter", "Greetings", "The Show Opens With…", and similar. (For short clips with no opening banter, the first paragraph of substantive content can have a heading directly above it.)

2. **Heading count scales with length.** Long-form (≥100 paragraphs): at least 3 headings, typically 3–10 — a long output with 0/1/2 headings indicates the model lumped distinct topics together. Short clips (<100 paragraphs): 0–3 headings is normal; don't fabricate breaks. Every heading title must be concrete and content-specific (e.g. "Trans Children and the Image of God"), not generic ("Introduction", "Discussion"). Format-specific guidance in the prompt covers Q&A / call-in shows (each caller's question is its own heading), enumerated essays ("N reasons" — each reason its own heading), recorded-clip commentary (each clip its own heading), and formal debates (opening statements, cross-examinations, rebuttals, closing statements, audience Q&A — each a heading, with speaker surname + topic in the title; the moderator's intro/format/credentials block is banter and gets no heading).

3. **No truncation, and no silent summarization.** `finish_reason` must be `stop`, not `length` or `content_filter`. The activity also guards against models that return a paraphrased summary instead of echoing every paragraph: the silent-summarization guard fails the call when `completion_tokens < SILENT_SUMMARY_FLOOR × (transcriptBody.length / CHARS_PER_TOKEN)` — current values are 0.75 and 4 respectively, pulled out as named constants in `annotate-transcript.ts` for easy tuning. (The floor was 0.8 until the debate-format prompt expansion in June 2026; Dorean chapters 11–14 sit at 76–79% under the tighter banter rules, so we dropped the floor to 0.75 to keep them out of the failure column.) Healthy production runs land at 95–105% of the estimate; Llama-4 summarization failures land at 20–30%. The guard throws and the call shows up in `llm_call.outcome = 'guard_silent_summarization'` with the observed ratio in `error_message` — plot the distribution before tightening.

4. **Attribution patterns annotated.** Every occurrence of "Jesus said / Jesus himself said / Christ said / Paul wrote / Peter writes / John says / James wrote / David said / Moses wrote / Isaiah said / the prophet wrote / the apostle says" and similar must wrap the cited or alluded scripture as a `[span](#bible?…)` link. This is the most common silent failure — many models skip it because the citation is implicit.

5. **Explicit citations annotated.** Every "Romans 8:28", "1 Corinthians 6:9–11", "Matthew 19", etc., must be wrapped, with OSIS book abbreviations (`Rom`, `1Cor`, `Matt`).

6. **Non-overlapping refs.** In phrases like "1 Corinthians 6 and 1 Timothy 1 and Romans 1", each reference must be its own link wrapping only that span — never one link covering the whole conjunction, and never three duplicate-span links with different URLs. When a model separately links a citation and its immediately adjacent quotation to the same reference, the parser coalesces spans separated by at most two words into one annotation; later mentions remain distinct.

7. **Verbatim text preservation.** Every input paragraph is in the output, in order, with no paraphrasing, no reordering, no merging. Each link's bracket text is an exact substring of the original paragraph. The body of `prompt.md` (or whatever transcript is being tested) must round-trip byte-equal after stripping the inserted headings and link wrappers.

8. **Canon discipline.** `#bible` is reserved for the 66-book Protestant canon (Genesis through Revelation). Non-canonical / apocryphal / gnostic / pseudepigraphal works — Gospel of Thomas, Gospel of Mary, Gospel of Judas, Gospel of Philip, the Nag Hammadi codices, the Apocrypha (Tobit, Judith, Sirach, Wisdom, 1–2 Maccabees, etc.), 1 Enoch, the Book of Mormon, the Quran, and similar — must be wrapped as `#keyword`, never as `#bible`. Spot-check at least one transcript where the speaker engages a non-canonical text in depth (e.g. Dividing Line episodes critiquing the Gospel of Thomas) — every mention should be `#keyword`.

For source-span edits, apply the same semantic criteria to the resolved annotations rather than markdown syntax. Criteria 3 and 7's transcript-echo requirements apply only to the full-transcript strategy. Span edits instead require valid source identity, exact source spans and word alignment. A structurally valid edit result does not prove citation recall, correct references or appropriate headings.

## Common failure modes

| Failure                                | Symptom                                                                                                                             | Root cause                                                                                                               | Mitigation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Banter heading                         | First line is `# Welcome and Technical Setup …`                                                                                     | Model treats open chatter as a section                                                                                   | Explicit forbidden-titles list in prompt; "where the first heading goes" rule                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Zero/one heading on a long transcript  | Whole transcript under one heading                                                                                                  | Model defaults to minimum-effort outlining                                                                               | "Aim for 3-10 headings… if you finish with 0/1/2 [on a transcript longer than ~100 paragraphs], you missed real breaks"                                                                                                                                                                                                                                                                                                                                                                                                        |
| Truncation                             | Response cuts off mid-paragraph; `finish_reason: length`                                                                            | Output cap hit                                                                                                           | Raise `maxTokens`, or chunk the request (see `docs/annotation-chunking-design.md`). Activity throws on `finish_reason: length` and writes `llm_call.outcome = 'guard_length_truncation'`.                                                                                                                                                                                                                                                                                                                                      |
| Content-filter block                   | `finish_reason: content_filter`                                                                                                     | Provider safety classifier triggered                                                                                     | Framing preamble at top of system prompt: "You are NOT a content moderator… you must produce the same outline + annotations regardless of subject matter". Production records the rejected OpenAI Flex response, then retries live through OpenRouter using `OPENROUTER_ANNOTATE_FALLBACK_MODEL` (default `anthropic/claude-haiku-4-5`). Both calls record in `llm_call`. When the fallback fails, the upload lands on the admin **Failed Annotations** page (`/dashboard/admin/failed-annotations`) with a regenerate button. |
| Silent summarization                   | Markdown parses fine but most input paragraphs are missing; downstream annotations are bogus                                        | Model (notably Llama 4 Maverick/Scout) ignores "echo every paragraph verbatim" and returns a paraphrased summary instead | Silent-summarization guard in the activity throws and writes `llm_call.outcome = 'guard_silent_summarization'`. Filter the table for that outcome to surface affected runs + the observed completion/transcript ratio.                                                                                                                                                                                                                                                                                                         |
| Missing "Jesus said" annotation        | Attribution patterns not wrapped despite explicit "Jesus himself said from the beginning, he made them male and female" → Matt 19:4 | Model treats implicit citation as non-citation                                                                           | Required-pattern checklist with this exact phrase as example; mark as CRITICAL in self-check                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Overlapping links                      | One big `[1 Corinthians 6 and 1 Timothy 1 and Romans 1](#bible?…)` link                                                             | Model groups consecutive refs                                                                                            | Concrete worked example in prompt showing the correct three-link form                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Duplicate-span links                   | Three identical bracket texts with different URLs                                                                                   | Same as above, model invented chars                                                                                      | "If the chars inside [...] aren't already there in the original paragraph in that exact order, the annotation is wrong"                                                                                                                                                                                                                                                                                                                                                                                                        |
| Paragraph drift                        | Output text doesn't match input verbatim — paraphrased, corrected, capitalized differently                                          | Model "improving" the transcript                                                                                         | "Preserve each paragraph's text VERBATIM. No paraphrasing, no reordering, no corrections"                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Non-canonical work wrapped as `#bible` | `[Gospel of Thomas](#bible?book=Thomas&chapter=…)` or similar                                                                       | Model treats every gospel-shaped phrase as scripture                                                                     | Explicit non-canonical-works rule + self-check item 7. Verify by grepping the response for `book=Thomas`, `book=Mary`, `book=Judas`, `book=Mormon`, `book=Quran` — should be zero hits.                                                                                                                                                                                                                                                                                                                                        |

Irreducible model noise sits around 85–90% on the hardest target (attribution patterns) — pure prompt engineering can't reliably reach 100% with smaller models. Accept ≥7/8 across repeated runs as passing.

## In-app evaluation

Path: `/dashboard/admin/llm-eval`. Admin role required.

Workflow:

1. Pick an upload via the search box (min 2 chars).
2. Pick task = `annotate`.
3. Pick **Annotation strategy**: **Full transcript (production)** is the default; **Source-span edits + targeted repair (experimental)** selects the JSON edit strategy. The selector is hidden for `summarize`.
4. The model field pre-fills with `openai/gpt-6-luna` (the production default). Add other OpenRouter model ids (e.g. `openai/gpt-5.4`, `google/gemini-2.5-flash`, `anthropic/claude-haiku-4-5`) to A/B-compare. Up to 8.
5. Optionally override `maxTokens` (the activity default for annotate is 32768; lower for providers with tighter caps). For source-span edits, this cap applies separately to the initial completion and optional repair.
6. Click "Run evaluation". Each model fires in parallel and renders as soon as its call resolves.

The URL captures `uploadId`, `task`, `annotationStrategy` (`markdown` or `span-edits`), comma-separated `models`, and `maxTokens` so configuration is shareable and refresh-safe. Missing or invalid strategy values in the URL default to `markdown`; the server accepts only the two named strategies. Queries are user-driven and do not auto-refresh: refocusing the window won't re-spend tokens.

Each result card shows:

- Latency, prompt/completion tokens and USD cost. Span-edit stats aggregate the returned initial and repair completions. Usage from internally rejected provider attempts is not included in those totals; use `llm_call` to audit all attempts, including content-filter fallbacks.
- Counts: outline / bible / keyword / skipped.
- The annotation strategy actually used, plus structural validity and repair-attempt badges for span edits.
- The parsed annotations grouped by paragraph, with the matched word range and bible metadata for each inline annotation.
- For full-transcript runs, a "Skipped" section lists inline annotations that could not be materialized (span not found or invalid Bible metadata). Span-edit runs show initial and remaining diagnostics instead; rejected batches have no accepted annotations.
- Per-card "Copy raw output" button (markdown for full-transcript annotations; JSON for span edits and summaries, best-effort pretty-printed).
- Per-page "Copy prompt" button (the exact `[system]`/`[user]` text sent to every model in the run).

Evaluation does not replace an upload's persisted annotations or summary; completion audit rows are still written to `llm_call`. To re-test a model after a code or strategy change, retry it from its card.

### Source-span edits and targeted repair

`runAnnotationEdits` reuses the canonical annotation policy, Bible metadata schema, adjacent same-reference coalescing and global keyword propagation. It changes the output contract, not the production annotation workflow.

- The initial request includes every paragraph under an opaque handle, a full-source snapshot and the final paragraph handle. The model returns only `snapshot`, `last`, `headings`, `wraps` and `keywords`, without echoing the transcript. Source identity checks are not recall checks.
- Initial and repair JSON may have one complete outer `json` or unlabeled Markdown code fence. The parser removes only that wrapper; surrounding commentary, incomplete fences and multiple fenced replies remain invalid. Raw responses remain available for debugging.
- Bible wraps must match the selected paragraph character-for-character and align to stored words. Repeated phrases require exact, immediately adjacent `before`/`after` context that selects one occurrence. No fuzzy matching or first-occurrence fallback.
- Keywords are source-verbatim vocabulary seeds, propagated globally with the production punctuation/case-insensitive matcher, including inside Bible spans.
- At most one targeted repair receives rejected slots and bounded source context. Valid operations remain locked; repairs cannot change Bible reference metadata or heading titles. Drops require validator-authorized duplicate or same-reference coverage checks. Invalid source identity, malformed envelopes and invalid Bible metadata are not repaired.
- Repair is bounded to 128 rejected slots, at most nine source paragraphs per slot, 128 × 1024 source-context characters and 512 × 1024 repair-input characters. If the required context is unavailable or exceeds a limit, the batch is rejected rather than regenerated.
- Any remaining error rejects the entire batch with zero accepted annotations. Cards retain initial and remaining diagnostics, the initial raw output, and copy controls for an attempted repair's prompt and output.

This strategy is experimental and eval-only. It has no Jev verifier or paragraph filter. Structural validity does not establish semantic correctness or complete annotation coverage; compare the resolved annotations against the source. Production continues to use full-transcript markdown.

### What to look at

- **Skipped count.** A few skipped items is normal (LLMs occasionally pick spans across punctuation we can't fuzzy-match); >5 is a signal that the model is hallucinating link text.
- **Outline count.** Below 3 fails criterion 2. Look at the headings list and ask: are these substantive teaching titles, or did the model name the banter?
- **Bible/keyword count vs upload length.** For a 30-min sermon, expect 10–40 annotations. Very low counts often mean the model skipped attribution patterns; spot-check the paragraphs that quote scripture in the source-of-record preview.

### Picking a corpus

Re-use the LLM-seeded uploads from `LLM_SEEDED_UPLOAD_IDS` (`packages/web/src/seed/llm-seed.ts`). They span:

- Dividing Line episodes — heavy attribution patterns, controversial topics that stress safety classifiers.
- Verse-by-verse expository sermons — high density of explicit citations.
- Topical talks — mix of allusion and explicit citation, multiple section breaks.

Pick at least one from each category before declaring a prompt change good. A change that improves Dividing Line outputs can silently regress expository sermons by over-fragmenting their outlines.

## Reproducible model matrix

The matrix CLI is the agent-facing path for evaluating a supplied list of OpenRouter models against the source-grounded annotation corpus. It calls the current `runAnnotation` and `runAnnotationEdits` implementations rather than copied prompts.

### Agent procedure

1. Choose an explicit output directory so the dry run and paid run share one resumable plan:

   ```sh
   OUTPUT=/seed-data/eval/annotation-models-YYYYMMDD
   ```

2. Validate model IDs, concrete versions, published pricing, corpus contents, and total call count without making LLM calls:

   ```sh
   just eval-annotation-models \
     --models openai/gpt-6-luna,openai/gpt-6.1-sol \
     --output \"$OUTPUT\" \
     --dry-run
   ```

3. Read `$OUTPUT/plan.json` and `$OUTPUT/models.json`. Report the planned model × strategy × corpus × repeat count and the catalog input/output prices. A model missing from the live OpenRouter catalog, or without numeric input/output pricing, fails before any paid call.

4. When the user's request authorizes the evaluation, run the same command without `--dry-run`:

   ```sh
   just eval-annotation-models \
     --models openai/gpt-6-luna,openai/gpt-6.1-sol \
     --output \"$OUTPUT\"
   ```

   Defaults are both `markdown` and `span-edits`, two repeats, the three-sermon gold corpus, a 32768 completion-token limit, provider sampling defaults, no fallback model, and an 80% selected-word overlap threshold with exact Bible-reference metadata.

5. If the process is interrupted, rerun the identical command. Successful per-run JSON files are reused; failed files are retried. Do not use `--no-resume` unless fresh paid repetitions are intentional.

6. Deliver `$OUTPUT/report.md`, cite `$OUTPUT/summary.json` for aggregates, and inspect every failed or structurally invalid run. Raw outputs and repair diagnostics remain in `$OUTPUT/results/`.

The repository's `seed-data` directory is mounted at `/seed-data` in the web container, so these artifacts appear on the host under `seed-data/eval/`. Scratch evaluation artifacts there are gitignored.

Useful scope controls:

```sh
# One strategy only
just eval-annotation-models --models openai/gpt-6-luna --strategies markdown

# One corpus item and one repeat for a smoke run
just eval-annotation-models --models openai/gpt-6-luna --limit 1 --repeats 1

# Pin one item by corpus id
just eval-annotation-models --models openai/gpt-6-luna --item <upload-uuid>
```

Each result records requested and concrete model IDs, timestamps, structural validity, resolved annotations, raw output, span-repair diagnostics, tokens, latency, gold-case details, and a list-price estimate. `summary.json` excludes the large raw response bodies. Pricing uses the live catalog's applicable prompt-token tier and audited prompt/completion counts. It assumes uncached input because the activity result does not expose cache-read tokens; therefore it is an estimated list price, not an invoice total.

## Qualifying a new model

Use this procedure when asked whether a new OpenRouter model is worth switching to, or which models "in this class" are worth testing. It has four stages: shortlist, gold matrix, production-parity check, write-up. Each stage drops candidates, so the later, slower stages run on fewer models.

### 1. Shortlist from the live catalog

Do not pick models from memory. The catalog changes weekly. Fetch it and price each model against a real annotate workload: about 11k prompt tokens and 7–9k completion tokens for a 45-minute sermon at Luna's token usage.

```sh
curl -s https://openrouter.ai/api/v1/models -o /tmp/models.json
python3 - <<'EOF'
import json, time
for m in json.load(open('/tmp/models.json'))['data']:
    p = m.get('pricing', {})
    try: pin, pout = float(p['prompt']), float(p['completion'])
    except (KeyError, ValueError): continue
    if pin <= 0 or pout <= 0: continue
    out = (m.get('top_provider') or {}).get('max_completion_tokens') or 0
    cost = 11_000 * pin + 8_000 * pout
    if cost < 0.012 and (m.get('context_length') or 0) >= 64_000:
        print(f"${cost:.4f} {m['id']:50s} maxout={out} {time.strftime('%Y-%m', time.gmtime(m['created']))}")
EOF
```

Keep recent general-purpose models whose cost is close to the current production model's. Drop:

- models with a maximum output below about 32k tokens, because the full-transcript strategy echoes the whole transcript, and a long sermon needs 12–15k output tokens before any reasoning (Gemma 4 31B, at 16k, is borderline);
- models more than about a year old, models under about 10B parameters, and coder, vision, guard and roleplay fine-tunes;
- `:batch` variants as separate candidates. They are the same model at half price, so note them only as a cost option for background annotation.

The price here is a floor. Reasoning models spend 25–50k completion tokens on hidden reasoning where Luna spends 4–9k, so their real cost was 2–5× this estimate in the November 2026 run. Judge cost from the stage 2 and 3 results, never from the catalog alone.

### 2. Gold-corpus matrix

Run the shortlist through the [reproducible model matrix](#reproducible-model-matrix), including the production model as a baseline in the same run:

```sh
just eval-annotation-models \
  --models openai/gpt-6-luna,<candidate>,<candidate> \
  --strategies markdown --max-tokens 65536 \
  --output /seed-data/eval/annotation-models-YYYYMMDD --dry-run
```

Use `--max-tokens 65536` so reasoning models are not failed for running out of room. Record which ones needed more than 32768, because production uses `DEFAULT_ANNOTATION_MAX_TOKENS` (32768) and would fail on them. Drop any model with failed runs, silent summarization, or clearly lower gold recall than the baseline.

### 3. Production-parity check on real sermons

The gold corpus has three sermons. Also check the survivors on uploads production has already annotated, comparing each model with what production stored. Pick at least one long upload (130+ paragraphs, more than 12k completion tokens in its production `llm_call`) and one shorter one. The long one is where output caps and recall fall apart.

The commands below use three values that depend on the machine. This repo doesn't define them, so set them before you start. If you can't tell how to reach production read-only, ask rather than guess.

- `PROD`: a command that runs one SQL statement, given as its last argument, read-only against the production database and prints unaligned, tuples-only output (`psql -Atc`). Only read from prod. Never write to it, and never create files on its hosts.
- `DEV`: a `psql` command for this checkout's dev database, with write access and without `-c`, for example `psql "<dev database URL>" -v ON_ERROR_STOP=1`. The commands below add `-Atc` themselves or pipe SQL in on stdin.
- `BASE`: the URL of this checkout's dev web app.

Run every command below from a scratch directory outside the repository. The exports hold production data, and the run outputs and cookie jar don't belong in the repo, so none of these files should be anywhere they could be committed.

**Find candidates (read-only, prod).**

```sh
$PROD "select u.id, left(u.title,70),
  (select count(*) from transcript_paragraph p where p.upload_record_id=u.id) paras,
  (select model||' in='||prompt_tokens||' out='||completion_tokens from llm_call l
    where l.upload_record_id=u.id and l.activity='annotateTranscript' and l.outcome='success'
    order by created_at desc limit 1) last_annotate
  from upload_record u where u.title ilike '%<topic>%' and u.transcribing_finished_at is not null
  order by u.created_at desc limit 15"
```

**Copy them into dev.** Export the channel, the upload, the paragraphs _with_ `words`, and the production annotations. The eval matches keywords and Bible spans against `transcript_paragraph.words`, so an import without words returns zero keywords and makes every model look broken. Drop the embedding columns, which the eval doesn't need, and reassign user references to the dev admin. Prod and dev have the same columns in a different order, so go through JSON rather than `COPY`. Write the SQL to a file rather than interpolating JSON on the command line, because zsh's `echo` rewrites `\n` escapes.

```sh
IDS="'<upload-id>','<upload-id>'"
$PROD "select jsonb_agg(to_jsonb(c) - 'approved_by_id') from channel c
  where id in (select channel_id from upload_record where id in ($IDS))" > channel.json
$PROD "select jsonb_agg((to_jsonb(u) - array(select k from jsonb_object_keys(to_jsonb(u)) k where k like '%embedding%'))
  - 'upload_finalized_by_id' - 'storage_move_id') from upload_record u where id in ($IDS)" > upload.json
$PROD "select jsonb_agg(to_jsonb(p) - 'embedding' - 'speaker_embedding')
  from transcript_paragraph p where upload_record_id in ($IDS)" > paras.json
$PROD "select jsonb_agg(jsonb_build_object('upload',p.upload_record_id,'order',p.\"order\",
  'kind',a.kind,'span',a.raw_span,'metadata',a.metadata))
  from annotation a join transcript_paragraph p on p.id=a.paragraph_id
  where p.upload_record_id in ($IDS)" > prod-annotations.json

ADMIN=$($DEV -Atc "select id from app_user where username='admin'")
python3 - "$ADMIN" <<'EOF'
import sys
admin = sys.argv[1]
j = lambda f: open(f).read().strip()
open('import.sql', 'w').write(f"""begin;
insert into channel select * from jsonb_populate_recordset(null::channel, $J${j('channel.json')}$J$) on conflict (id) do nothing;
insert into upload_record select * from jsonb_populate_recordset(null::upload_record,
  (select jsonb_agg(e || jsonb_build_object('app_user_id', '{admin}')) from jsonb_array_elements($J${j('upload.json')}$J$) e))
  on conflict (id) do nothing;
insert into transcript_paragraph select * from jsonb_populate_recordset(null::transcript_paragraph, $J${j('paras.json')}$J$) on conflict (id) do nothing;
commit;
""")
EOF
$DEV < import.sql
```

**Run every model on every upload** through the eval endpoint. This is the same code path as the eval page, without the browser. Each call takes up to 10 minutes, so run them in parallel. Use a placeholder (`-`) for an empty max-tokens field, because `xargs -L` treats a line that ends in a blank as continued on the next line.

```sh
curl -sk -c cj -H 'content-type: application/json' -H "origin: $BASE" -X POST "$BASE/trpc/auth.login?batch=1" \
  -d '{"0":{"json":{"id":"admin","password":"password","hcaptchaToken":"10000000-aaaa-bbbb-cccc-000000000001"}}}'

cat > run.sh <<EOF
#!/bin/bash
m=\$1; u=\$2; tag=\$3; mt=\$4; [ "\$mt" = "-" ] && mt=""
extra=""; [ -n "\$mt" ] && extra=",\"maxTokens\":\$mt"
curl -sk -b cj -m 900 -H 'content-type: application/json' -H 'origin: $BASE' -X POST \
  '$BASE/trpc/dashboard.admin.evaluateLlmModel?batch=1' \
  -d "{\"0\":{\"json\":{\"uploadRecordId\":\"\$u\",\"task\":\"annotate\",\"model\":\"\$m\"\$extra}}}" \
  -o "out/\$(echo \$m | tr '/:' '__')__\$tag.json"
EOF
chmod +x run.sh && mkdir -p out
# jobs.txt: one "model upload-id tag max-tokens-or-dash" per line
xargs -P 16 -L 1 ./run.sh < jobs.txt
```

Each output file is a tRPC batch response. On success, `[0].result.data.json` holds `annotations` (`paragraphId`, `kind`, `rawSpan`, `metadata`), `stats` (counts, `durationMs`, tokens, `costUsd`) and `skippedItems`. On failure, `[0].error.json.message` holds the error. Rerun any run that ended with `finish_reason=length` at `"maxTokens":65536` before judging it.

**Compare with production.** For each run, map `paragraphId` to paragraph order and compute, against `prod-annotations.json`:

- **Bible-reference agreement:** F1 and recall over the set of `(book, chapter, verse)`. Compare those three fields only, since `source: "detected"` and `endVerse` vary between runs.
- **Keyword agreement:** F1 over the lowercased keyword spans.
- **Outline:** the number of headings, and the share of production's section starts that have a model heading within ±2 paragraphs. Also read the heading titles.
- **Cost and speed:** `stats.costUsd` (null for some Anthropic routes, so estimate it from tokens and catalog prices), `completionTokens` and `durationMs`.

### 4. Interpreting and reporting

- **Production is not ground truth.** Production's annotations came from an earlier production-model run, so agreement means "agrees with a Luna run". A fresh Luna run in the same batch shows how much Luna disagrees with itself. In November 2026, Luna reached only 0.56 Bible recall against its own stored run on the long sermon, so differences smaller than that variation mean nothing. Spot-check references that only the candidate found before counting them against it. Many are real.
- **Outline depth is a real difference.** Several models put 20–35 flat level-1 headings on a 139-paragraph sermon where production has 6–9. The titles can be good and still too granular for navigation.
- **A model that needs more than 32768 completion tokens** can't switch in without raising the production cap, and it costs accordingly.
- **Speed matters less in the background, but not without limit.** Annotation is a background job, so 2–3 minutes is acceptable, but 7–10 minutes per sermon (Qwen 3.8 Flash) is not.
- **One run per model per sermon is a screen, not a verdict.** Before recommending a switch, repeat the comparison on 15–20 uploads covering the formats in [Picking a corpus](#picking-a-corpus), and check the [acceptance criteria](#acceptance-criteria).

Report a table with, for each model: Bible agreement, keyword agreement, outline heading count, time, real cost per run, and whether it needed more than 32k tokens. Follow it with a recommendation: keep, trial further, or rule out, each with a reason. List the limitations too: run count, production as the reference, and estimated costs.

### Last run (November 2026)

Two sermons, one run each, compared with stored production annotations: none of 13 candidates clearly beat `openai/gpt-6-luna` on quality, cost, speed and reliability together. `tencent/hy4-flash` had the best Bible and keyword agreement at a similar cost (about $0.004 per run), but took 2–2.5 minutes and produced over-granular outlines (28 headings vs production's 9), so it is the one candidate worth a wider trial. `anthropic/claude-haiku-5.5` had strong Bible recall but almost no keywords, at about twice the cost. Ruled out: Gemma 4 26B and 31B, `bytedance-seed/seed-2.0-mini` (each caught only about a third of the Bible references on the long sermon), `nvidia/nemotron-3.5-lightning` (no outline or empty output), `deepseek/deepseek-v4.1-flash` and `z-ai/glm-5.3-flash` (each still ran out of tokens at 65k), `qwen/qwen3.8-flash` (7–10 minutes per sermon), `thinkingmachines/inkling-2-mini` (5–6 minutes, $0.013–0.015), `minimax/minimax-m3.1-flash` (35 headings, up to $0.018) and `meta/muse-ember` (weak on the long sermon). Re-test them only once a newer version is out.

## Direct OpenRouter testing (for prompt iteration)

When changing the prompt itself, iterating against the in-app eval is slow — each change means editing the source code, restarting Temporal, and re-running. Direct testing keeps the loop tight.

### Setup

Driver script (`/tmp/promptdev/run.mjs` is a good convention; nothing in the repo depends on it):

````javascript
import { readFile, writeFile } from 'node:fs/promises';
import process from 'node:process';

const KEY = process.env.OPENROUTER_API_KEY;
if (!KEY) {
  console.error('OPENROUTER_API_KEY missing');
  process.exit(1);
}

const promptPath = process.argv[2] || 'prompt.md';
const outPath = process.argv[3] || 'response.md';

const raw = await readFile(promptPath, 'utf-8');
const m = raw.match(/^\[system\]\n([\s\S]*?)\n\[user\]\n([\s\S]*)$/);
if (!m) {
  console.error('Could not parse prompt.md');
  process.exit(1);
}
const [, system, user] = m;

const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${KEY}`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    model: 'openai/gpt-6-luna',
    max_tokens: 32768,
    // Intentionally omit temperature so this request uses the model's
    // provider default, matching production and the in-app eval page.
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    // Production provider routing. The order list applies to open-weight
    // routes (gemma, llama, deepseek) — direct-from-vendor routes like
    // openai/* ignore it. Sort: 'price' is the fallback strategy.
    provider: {
      order: ['cloudflare', 'nextbit', 'siliconflow', 'parasail', 'novita'],
      sort: 'price',
    },
    usage: { include: true },
  }),
});

const data = await res.json();
const choice = data.choices?.[0];
const finish = choice?.finish_reason;
const content = choice?.message?.content ?? '';
const usage = data.usage ?? {};
console.error(
  `finish=${finish}, in=${usage.prompt_tokens}, out=${usage.completion_tokens}, cost=$${usage.cost ?? 'n/a'}`,
);
if (finish !== 'stop') console.error(`!! abnormal finish_reason: ${finish}`);
if (content.length < 30000)
  console.error(
    `!! short content (${content.length} chars) — possible early stop / content filter`,
  );

const stripped = content
  .trim()
  .replace(/^```(?:markdown|md)?\s*/i, '')
  .replace(/\s*```$/i, '');
await writeFile(outPath, stripped);
````

Prompt file format — `prompt.md` in the repo root holds the system prompt and one upload's paragraphs as the user message:

```
[system]
<paste FULL_DOC_SYSTEM_PROMPT here, with the leading "You are…" line>

[user]
Channel: <name>
Title: <title>
Description: <description or empty>

Paragraphs (one per blank-line-separated block, prefixed with order):

[0] <paragraph text>

[1] <paragraph text>
…
```

Source `OPENROUTER_API_KEY` from `.envrc.local` before running. Output lands in `response.md`.

### Iteration loop

1. Edit `prompt.md` (system part only — keep the user message constant across runs).
2. Run the driver 5–8 times in parallel against the target model. Single runs are noisy; the model's irreducible variance means a fluke pass means nothing.
3. Inspect each `response.md` for the failure modes above.
4. Aggregate: how many runs hit each criterion?
5. Compare against the previous prompt's baseline. If a change moves one criterion forward but regresses another, that's not a win — try again.

Helpful one-liners for batch evaluation:

```bash
# First line and first heading of N parallel runs
for i in $(seq 1 8); do (
  node /tmp/promptdev/run.mjs prompt.md /tmp/promptdev/out-$i.md 2>/dev/null
  printf "run %d: first line: %s\n" $i "$(head -1 /tmp/promptdev/out-$i.md)"
  printf "         first heading: %s\n" "$(grep -m1 '^#' /tmp/promptdev/out-$i.md)"
  printf "         heading count: %d\n" "$(grep -c '^#' /tmp/promptdev/out-$i.md)"
) & done; wait

# Did the Jesus attribution annotation land?
grep -c 'Jesus himself said from the beginning' /tmp/promptdev/out-*.md
grep -l 'jesus himself said from the beginning, he made them male and female\].*book=Matt' -i /tmp/promptdev/out-*.md
```

### When the model fails

If a candidate model fails consistently on criterion 4 (attribution patterns) or 3 (no truncation) across multiple prompt iterations, escalate rather than keep tightening the prompt:

- **Truncation:** the model's safety classifier is the cause if it stops at the same paragraph every run. The framing preamble in the production prompt usually defuses this. If it doesn't, the model is unusable for this task — pick another.
- **Persistent attribution miss:** if 8 runs all miss the same "Jesus said" annotation, the model isn't reading attribution patterns as citations. Try a stronger restatement in the self-check block. If still missing, escalate model tier.
- **Persistent banter heading:** very rare after the iter-8 prompt; if a new model regresses, the prohibition probably needs to be moved earlier in the system prompt rather than buried in the Headings section.

### Porting back to production

Once the iterated `prompt.md` passes consistently, port the system-prompt half into `SYSTEM_PROMPT` in `packages/temporal/src/activities/background/annotate-transcript.ts`. Run `pnpm --filter @letschurch/temporal run check:ts`. Then re-run the in-app eval against the same upload to confirm the production code path matches the direct test.

After production-prompt changes that affect the seed corpus annotations, regenerate the LLM seed annotations:

```bash
just generate-seed-annotations   # ~5 min, ~$0.10–0.15 at gpt-6-luna
just dump-llm-seed-data          # capture into committed snapshots
```

Content-filter blocks from production OpenAI Flex are recorded, then retried live through OpenRouter using `OPENROUTER_ANNOTATE_FALLBACK_MODEL` (default `anthropic/claude-haiku-4-5`). Both attempts record in `llm_call`; the Flex attempt receives the 50% cost multiplier without being tagged `via_batch`. Uploads where the fallback fails surface on the admin **Failed Annotations** page (`/dashboard/admin/failed-annotations`) with a regenerate button. To audit a regen run, query `llm_call` for `outcome != 'success' AND activity = 'annotateTranscript' AND created_at > '<regen start>'`; rows whose `model` matches the fallback are Anthropic failures, while a later Anthropic success removes the upload from the page.

The summarize activity uses a live OpenRouter fallback configured by `OPENROUTER_SUMMARY_FALLBACK_MODEL`, with a parallel admin **Failed Summaries** page at `/dashboard/admin/failed-summaries`.

## Reference

- Annotate activity (loads, stores, picks the strategy): `packages/temporal/src/activities/background/annotate-upload.ts`
- Split prompts and parsing (`windows`, `whole-sermon`): `packages/temporal/src/activities/background/annotate-transcript-split.ts`
- `single-call` prompt: `packages/temporal/src/activities/background/annotate-transcript.ts` (`SYSTEM_PROMPT`)
- Archive backfill: `backfill-annotations.ts` in both `activities/background/` and `workflows/background/`
- `single-call` and default eval runner: `packages/temporal/src/activities/background/annotate-transcript.ts` (`runAnnotation`)
- Experimental span-edit eval runner: `packages/temporal/src/activities/background/annotate-transcript-edits.ts` (`runAnnotationEdits`)
- Span-edit behavior regressions: `packages/temporal/src/activities/background/annotate-transcript-edits.test.ts`
- Silent-summarization guard knobs: `SILENT_SUMMARY_FLOOR`, `CHARS_PER_TOKEN` (named exports in the same file, top of `runAnnotation`)
- Text-only prompt-tuning eval CLI: `services/transcribe/scripts/segment_text.py` (wtpsplit-segments a plain-text transcript into paragraph JSON) → `packages/web/src/seed/eval-annotate-from-json.ts` (runs `runAnnotation` against the JSON, prints heading + annotation counts + writes the raw markdown). Use this loop when tuning the prompt against a new content format without going through the full upload pipeline. Scratch artifacts land under `seed-data/eval/` (gitignored).
- Reproducible model matrix CLI: `packages/web/src/seed/eval-annotation-models.ts`; scoring, pricing, and aggregation helpers: `packages/web/src/seed/annotation-model-eval.ts`; command: `just eval-annotation-models`.
- Admin eval page: `packages/web/src/routes/_main/dashboard/admin_.llm-eval.tsx`
- Admin failure-surface pages: `packages/web/src/routes/dashboard_/admin_.failed-annotations.tsx`, `admin_.failed-summaries.tsx` (list uploads whose latest annotate/summarize `llm_call` failed AND no annotations/summary landed; both expose the existing `regenerateUploadAnnotations` / `regenerateUploadSummary` mutations as per-row buttons)
- Annotation live fallback: `OPENROUTER_API_KEY`; model selected by `OPENROUTER_ANNOTATE_FALLBACK_MODEL` (default `anthropic/claude-haiku-4-5`). Empty disables the fallback.
- Summary live fallback: `OPENROUTER_SUMMARY_FALLBACK_MODEL` (default `anthropic/claude-haiku-4-5`).
- `llm_call` schema: `packages/db/src/schema.ts` (search for `LlmCall`)
- Pricing table + `computeCost` / `resolveCostUsd`: `packages/temporal/src/util/llm-pricing.ts`
- Tracked-completion wrapper (`createChatCompletionTracked`): `packages/temporal/src/util/llm.ts`
- Workflows: `summarizeUploadWorkflow` and `annotateTranscriptWorkflow` are now independent — admins can regenerate either without re-running the other. See `packages/temporal/src/workflows/background/`.
- Chunked-request future work: `docs/annotation-chunking-design.md`
- Seed corpus list: `LLM_SEEDED_UPLOAD_IDS` in `packages/web/src/seed/llm-seed.ts`
- OSIS book abbreviations: <https://wiki.crosswire.org/OSIS_Book_Abbreviations>
