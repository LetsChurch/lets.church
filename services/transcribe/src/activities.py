"""Temporal activity for the transcribe worker.

Pipeline:
  1. Download upload from S3 ingest.
  2. Convert to 16 kHz mono WAV.
  3. Transcribe with Cohere Transcribe 2 for the languages in
     COHERE_TRANSCRIBE_2_LANGUAGES, otherwise (or if its result looks wrong) with
     faster-whisper (word_timestamps + VAD) and CTC word alignment.
  4. Diarize with titanet (speaker labels + 192-dim speaker vectors).
  5. Split into sentences and paragraphs per speaker turn: Whisper's words with
     wtpsplit, which also restores terminal punctuation; Transcribe 2's by their
     own punctuation once punctuation.py has checked it (de, en, fr and it).
  6. Emit VTT with one cue per sentence (long sentences split at word
     boundaries under a duration ceiling), plaintext with `\\n\\n` between
     paragraphs, and a whisper-schema-compatible JSON (with speaker_embeddings).

Progress is streamed through the background queue's `updateUploadRecordWorkflow`
signal — no direct DB writes from this worker.

`retranscribe_words` and `retranscribe_clips` run Transcribe 2 alone, for
redoing older transcripts in place (docs/cohere-transcribe-2-migration.md).
"""

from __future__ import annotations

import asyncio
import gc
import gzip
import json
import logging
import os
import time
import traceback
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, NamedTuple

import torch
from temporalio import activity

from .activity_runtime import (
    attempt_work_dir,
    cleanup_attempt_work_dir,
    run_blocking_with_heartbeat,
)
from .alignment import align_segments, can_align
from .audio import SAMPLE_RATE, convert_to_wav
from .cohere_transcribe_2 import CohereTranscribe2Error, UntimedWordsError
from .diarization import assign_word_speakers
from .engines import (
    COHERE_TRANSCRIBE_2,
    COHERE_TRANSCRIBE_2_SUPPORTED,
    WHISPER,
    is_better_than_whisper,
    is_still_stuck,
    parse_languages,
    transcript_problem,
    words_key,
    words_timings,
    words_to_segments,
)
from .gpu_turn import GpuTurn, WorkerStoppingError
from .language import INTERPRETED, ClipLanguage, why_unclear
from .locations import LEGACY_STORAGE_LOCATION, read_bucket_config
from .models import ModelManager, get_model_manager
from .pipeline import (
    build_transcript_json,
    build_whisper_record,
    iter_whisper_segments,
    non_latin_tokens,
    whisper_language_options,
)
from .punctuation import LANGUAGES as PUNCTUATION_LANGUAGES
from .segmentation import process_speaker_segments, split_punctuated_segments
from .speech import (
    Saving,
    detect_language,
    fetch_wav,
    finish_words,
    gpu_name,
    load_words_record,
    read_audio,
    run_cohere_transcribe_2,
    store_words_record,
    swapping,
)
from .storage import get_s3_client, update_upload_record
from .vtt import segments_to_plaintext, segments_to_vtt

logger = logging.getLogger(__name__)

# Languages of new uploads that go to Transcribe 2; none by default.
COHERE_TRANSCRIBE_2_LANGUAGES = parse_languages(os.getenv("COHERE_TRANSCRIBE_2_LANGUAGES"))


class ThrottledProgressUpdater:
    """Coalesces progress signals so we don't spam Temporal."""

    def __init__(self, upload_record_id: str, throttle_ms: float = 2500):
        self.upload_record_id = upload_record_id
        self.throttle_s = throttle_ms / 1000.0
        self._last_sent_at = 0.0
        self._last_value: float | None = None
        self._lock = asyncio.Lock()

    async def update(self, progress: float, *, force: bool = False) -> None:
        async with self._lock:
            now = time.monotonic()
            if not force:
                if self._last_value is not None and progress == self._last_value:
                    return
                if now - self._last_sent_at < self.throttle_s:
                    return
            self._last_sent_at = now
            self._last_value = progress

        try:
            await update_upload_record(self.upload_record_id, {"transcribingProgress": progress})
        except Exception as exc:
            activity.logger.warning(f"Failed to send progress update {progress}: {exc}")


class _Recognized(NamedTuple):
    segments: list[dict[str, Any]]
    language: str
    timings: dict[str, Any]
    # Recognition that an earlier job did and this one reused.
    reused_seconds: float


class _LeftOut(NamedTuple):
    """Why a retranscription leaves the upload as it is."""

    reason: str


class _UseWhisper(NamedTuple):
    reason: str
    # What Transcribe 2 made of the language, kept with Whisper's output.
    language_clips: list[ClipLanguage] = []
    # When that was clear, so that Whisper doesn't hear another: it takes some
    # accents for Welsh.
    language: str | None = None
    # Leave out what's said in another alphabet.
    only_latin: bool = False
    # What Transcribe 2 wrote, when that can't be trusted, and the seconds it took.
    rejected: list[dict[str, Any]] = []
    rejected_seconds: float = 0.0
    # Whether they've been through `finish_words`, now or in an earlier run.
    rejected_finished: bool = False


class _WhisperResult(NamedTuple):
    segments: list[dict[str, Any]]
    language: str
    recognize_seconds: float
    align_seconds: float


def _cant_do_reason(language: str) -> str:
    if language in COHERE_TRANSCRIBE_2_SUPPORTED:
        return f"Transcribe 2 is off for {language}"
    return f"Transcribe 2 doesn't support {language}"


def _left_out_reason(language: str) -> str:
    return f"it is in {language}, which this run leaves out"


def _count_words(segments: list[dict[str, Any]]) -> int:
    return sum(len(seg.get("words") or []) for seg in segments)


def _gpu_turn(models: ModelManager) -> GpuTurn:
    return models.gpu.turn(
        activity.heartbeat,
        activity.logger.info,
        activity.wait_for_worker_shutdown,
        activity.info().priority.priority_key,
    )


async def _free_gpu_after(exc: BaseException | None) -> None:
    """The next job needs the memory that a failed call's frames hold on to."""

    def free() -> None:
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

    while exc is not None:
        traceback.clear_frames(exc.__traceback__)
        exc = exc.__cause__ or exc.__context__
    try:
        await run_blocking_with_heartbeat(
            free, heartbeat=activity.heartbeat, detail="freeing memory"
        )
    except Exception:
        # It can fail the way the call did, which is the error to report.
        activity.logger.exception("can't free the GPU's memory")


def _hand_back_if_stopping() -> None:
    """It wouldn't get a turn on the GPU, so there's no use in getting it ready."""
    if activity.is_worker_shutdown():
        raise WorkerStoppingError("the worker is stopping")


async def _recognize_with_cohere_transcribe_2(
    models: ModelManager,
    wav_path: Path,
    audio: Any,
    ingest: tuple[Any, str],
    s3_upload_key: str,
    progress: ThrottledProgressUpdater,
    turn: GpuTurn,
    saving: Saving,
    *,
    language: str | None,
    engine: str | None,
    languages: list[str] | None = None,
) -> _Recognized | _UseWhisper | _LeftOut:
    """Transcribe 2's segments, or why to use Whisper: switched off for this
    upload or its language, or a result that can't be trusted.

    Forced, it's tried whatever the settings say, and a failure of the model
    itself is raised instead: the retranscription tries again later.

    Whisper is told the language when it's clear here, and otherwise detects it.
    """
    forced = engine == COHERE_TRANSCRIBE_2
    enabled = COHERE_TRANSCRIBE_2_SUPPORTED if forced else COHERE_TRANSCRIBE_2_LANGUAGES
    if engine == WHISPER or not enabled:
        return _UseWhisper("Transcribe 2 is off")

    detected = language is None
    try:
        stored = await load_words_record(*ingest, s3_upload_key, language)
    except Exception:
        if forced:
            raise
        # They only save work.
        activity.logger.exception("can't read stored words; transcribing again")
        stored = None
    if stored is not None:
        language = stored["language"]
    clips: list[ClipLanguage] = []
    interpreted = False
    if language is None:
        try:
            language, clips, interpreted = await detect_language(models, wav_path, audio, turn)
        except WorkerStoppingError:
            raise
        except Exception:
            if forced:
                raise
            activity.logger.exception("can't detect the language; using Whisper")
            return _UseWhisper("its language couldn't be detected")
        if language is None:
            return _UseWhisper(why_unclear(clips), clips)
    if languages is not None and language not in languages:
        return _LeftOut(_left_out_reason(language))
    if interpreted:
        return _UseWhisper(INTERPRETED, clips, language, only_latin=True)
    if language not in enabled:
        return _UseWhisper(_cant_do_reason(language), clips, language)
    steps: dict[str, list[str]] = {}
    holes_filled = loops_checked = False
    finished = True
    if stored is not None:
        words, recognize_seconds = stored["words"], stored.get("recognizeSeconds") or 0.0
        activity.logger.info(f"using stored Transcribe 2 words: {len(words)}")
    else:
        await turn.take()
        try:
            recognition = await run_cohere_transcribe_2(
                models,
                wav_path,
                language,
                on_progress=lambda f: progress.update(round(0.15 + f * 0.40, 4)),
                steps=steps,
            )
            [words], recognize_seconds, holes_filled, loops_checked, finished = recognition
        except CohereTranscribe2Error as err:
            if forced and not isinstance(err, UntimedWordsError):
                raise
            # A new upload shouldn't wait on the new engine being fixed.
            activity.logger.exception("Transcribe 2 failed; using Whisper")
            return _UseWhisper(str(err), clips, language)
        activity.logger.info(f"Transcribe 2 done: language={language} words={len(words)}")

    if problem := transcript_problem(words, language):
        activity.logger.warning(f"Transcribe 2 result rejected ({problem}); using Whisper")
        return _UseWhisper(
            problem,
            clips,
            language,
            rejected=words,
            rejected_seconds=recognize_seconds,
            rejected_finished=finished,
        )

    reused_seconds = 0.0
    if stored is not None:
        timings = words_timings(stored)
        reused_seconds = recognize_seconds
    else:
        timings = {"recognizeSeconds": recognize_seconds, "gpu": gpu_name()}
        # An archive copy, like Whisper's: not worth failing over.
        try:
            await store_words_record(
                *ingest,
                s3_upload_key,
                words,
                language,
                audio,
                recognize_seconds,
                detected=detected,
                holes_filled=holes_filled,
                loops_checked=loops_checked,
                steps=steps,
                language_clips=clips,
                saving=saving,
            )
        except Exception as err:
            activity.logger.warning(f"failed to store Transcribe 2 words: {err}")
    return _Recognized(words_to_segments(words), language, timings, reused_seconds)


async def _keep_over_whisper(
    models: ModelManager,
    wav_path: Path,
    audio: Any,
    ingest: tuple[Any, str],
    s3_upload_key: str,
    rejected: _UseWhisper,
    whisper: list[dict[str, Any]],
    saving: Saving,
    *,
    detected: bool,
    forced: bool,
) -> _Recognized | None:
    """Transcribe 2's words after all, with their loops heard again, when Whisper has
    missed most of the recording."""
    words, language = rejected.rejected, rejected.language
    heard = [w for segment in whisper for w in segment.get("words") or []]
    if language is None or not is_better_than_whisper(
        words, language, heard, len(audio) / SAMPLE_RATE
    ):
        return None
    activity.logger.warning(
        f"Whisper wrote only {len(heard)} words; keeping Transcribe 2's {len(words)}"
    )
    if rejected.rejected_finished:
        # Twice, it could take real words for stumbles. And stored again, they'd lose how
        # they came about.
        if is_still_stuck(words):
            return None
        timings = {"recognizeSeconds": rejected.rejected_seconds, "gpu": gpu_name()}
        return _Recognized(words_to_segments(words), language, timings, rejected.rejected_seconds)
    steps: dict[str, list[str]] = {}
    try:
        [words], seconds, holes_filled, loops_checked, _ = await finish_words(
            models,
            wav_path,
            language,
            [words],
            rejected.rejected_seconds,
            whole=True,
            steps=steps,
        )
        if not loops_checked:
            raise CohereTranscribe2Error("Listening to the repeats again failed")
    except CohereTranscribe2Error:
        if forced:
            raise
        activity.logger.exception("can't finish Transcribe 2's words; using Whisper's")
        return None
    if is_still_stuck(words):
        activity.logger.warning("it's still stuck; using Whisper's words")
        return None
    try:
        await store_words_record(
            *ingest,
            s3_upload_key,
            words,
            language,
            audio,
            seconds,
            detected=detected,
            holes_filled=holes_filled,
            loops_checked=loops_checked,
            steps=steps,
            language_clips=rejected.language_clips,
            saving=saving,
        )
    except Exception as err:
        activity.logger.warning(f"failed to store Transcribe 2 words: {err}")
    timings = {"recognizeSeconds": seconds, "gpu": gpu_name()}
    return _Recognized(words_to_segments(words), language, timings, 0.0)


async def _recognize_with_whisper(
    models: ModelManager,
    wav_path: Path,
    audio: Any,
    ingest: tuple[Any, str],
    s3_upload_key: str,
    progress: ThrottledProgressUpdater,
    work_dir: Path,
    saving: Saving,
    *,
    language: str | None,
    language_clips: list[ClipLanguage],
    languages: list[str] | None = None,
    only_latin: bool = False,
) -> _WhisperResult | _LeftOut:
    """Whisper's segments with aligned word timings, unless `languages` leaves out
    the language it hears."""
    activity.heartbeat("transcribing")
    started = time.monotonic()
    # In threads, each step of it, to let the worker's other jobs go on meanwhile.
    segments_iter, info = await run_blocking_with_heartbeat(
        lambda: models.whisper.transcribe(
            str(wav_path),
            beam_size=5,
            vad_filter=True,
            word_timestamps=True,
            # -1 stands for those it leaves out by default.
            suppress_tokens=[
                -1,
                *(non_latin_tokens(models.whisper.hf_tokenizer.get_vocab()) if only_latin else []),
            ],
            **whisper_language_options(language),
        ),
        heartbeat=activity.heartbeat,
        detail="transcribing",
    )

    # Before anything is transcribed or stored: Whisper does that as it's read.
    if languages is not None and info.language not in languages:
        activity.logger.info(
            f"Whisper heard {info.language} ({info.language_probability:.2f}); left out"
        )
        return _LeftOut(_left_out_reason(info.language))

    segments: list[dict[str, Any]] = []
    raw_segments: list[Any] = []

    def recording(it):
        for seg in it:
            raw_segments.append(seg)
            yield seg

    duration = info.duration or 1.0
    # iter_whisper_segments yields each segment as a dict; we accumulate
    # while emitting progress so the worker doesn't block on a final
    # `await` after the entire (potentially long) transcription completes.
    heard = iter_whisper_segments(recording(segments_iter))
    frac = 0.0
    # faster-whisper transcribes lazily as this iterator is drained, so each
    # `next()` is real work.
    while seg := await run_blocking_with_heartbeat(
        lambda: next(heard, None),
        heartbeat=activity.heartbeat,
        detail=f"transcribing {frac:.0%}",
    ):
        segments.append(seg)
        frac = min(seg["end"] / duration, 1.0)
        await progress.update(round(0.15 + frac * 0.40, 4))

    recognize_seconds = time.monotonic() - started
    await progress.update(0.55, force=True)
    activity.logger.info(
        f"transcription done: language={info.language} "
        f"({info.language_probability:.2f}) segments={len(segments)} "
        f"duration={info.duration:.2f}s"
    )

    # Keep whisper's raw output next to the source in the (private) ingest
    # bucket; deleting the upload deletes its whole ingest prefix.
    ingest_s3, s3_ingest_bucket = ingest
    whisper_key = f"{s3_upload_key}.whisper.json.gz"
    whisper_path = work_dir / "whisper.json.gz"
    whisper_path.write_bytes(
        gzip.compress(
            json.dumps(
                build_whisper_record(
                    models.whisper_model,
                    info,
                    raw_segments,
                    [clip.record() for clip in language_clips],
                ),
                default=str,
            ).encode()
        )
    )
    saving.start(
        whisper_key,
        run_blocking_with_heartbeat(
            lambda: ingest_s3.upload_file(
                str(whisper_path),
                s3_ingest_bucket,
                whisper_key,
                ExtraArgs={"ContentType": "application/gzip"},
            ),
            heartbeat=activity.heartbeat,
            detail="uploading whisper output",
        ),
    )
    raw_segments.clear()

    # CTC forced alignment refines whisper's word_timestamps to true
    # frame ranges (much tighter for word-level highlighting). Skipped via
    # ALIGN_ENABLED=false; falls back per-segment on internal errors.
    # Bind to a local: the `is not None` narrowing doesn't carry into the
    # lambda, which reads the attribute again when it runs.
    align_model = models.align
    started = time.monotonic()
    if align_model is not None and can_align(info.language):
        segments = await run_blocking_with_heartbeat(
            lambda: align_segments(audio, segments, align_model),
            heartbeat=activity.heartbeat,
            detail="aligning",
        )
        activity.logger.info("alignment done")
    elif align_model is not None:
        activity.logger.info(f"alignment skipped: language={info.language}")
    return _WhisperResult(
        segments, info.language or "en", recognize_seconds, time.monotonic() - started
    )


@activity.defn
async def transcribe(
    upload_record_id: str,
    s3_upload_key: str,
    storage_location: str | None = None,
    language: str | None = None,
    engine: str | None = None,
    run: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Transcribe + diarize + wtpsplit-segment one upload; emit VTT, JSON, plaintext.

    `storage_location` selects the location whose ingest bucket holds the
    source and whose public bucket receives the transcripts. It is optional only
    so workflows started before multi-location storage (two args) still run.
    `language` (ISO 639-1) forces that language: an editor set it because
    detection got it wrong. Left out, it's detected.
    `engine` forces "whisper" (the channel opted out of Transcribe 2) or
    "cohere-transcribe-2.0" (retranscribing), which still gives Whisper what
    Transcribe 2 can't do, with `whisperReason` saying why. Left out,
    COHERE_TRANSCRIBE_2_LANGUAGES decides.
    `run` is for a retranscription run, which leaves an upload as it is, and returns
    only why, as `leftOut`, when its language isn't in `languages`.
    """
    location_id = storage_location or LEGACY_STORAGE_LOCATION
    started = time.monotonic()
    activity.logger.info(
        f"transcribe start: upload={upload_record_id} key={s3_upload_key} "
        f"location={location_id} language={language or 'detect'} engine={engine or 'auto'}"
    )

    work_dir_base = os.environ.get("TRANSCRIBE_WORKING_DIRECTORY", "/data/transcribe")

    # Segmentation knobs. `threshold` is wtpsplit's sentence-boundary
    # threshold; `paragraph_threshold` is the paragraph-boundary one
    # (set explicitly so a future wtpsplit default change doesn't shift
    # output silently). `target_chars` post-merges paragraphs within a
    # speaker group to at least that many characters — wtpsplit's
    # paragraph signal rarely fires on continuous ASR transcripts so
    # this is the knob that actually controls paragraph size for the
    # audience-facing transcript view. 0 disables merging.
    sentence_threshold = float(os.getenv("WTPSPLIT_SENTENCE_THRESHOLD", "0.4"))
    paragraph_threshold = float(os.getenv("WTPSPLIT_PARAGRAPH_THRESHOLD", "0.5"))
    paragraph_target_chars = int(os.getenv("PARAGRAPH_TARGET_CHARS", "200"))

    ingest_config = read_bucket_config(location_id, "INGEST")
    public_config = read_bucket_config(location_id, "PUBLIC")
    s3_ingest_bucket = ingest_config.bucket
    s3_public_bucket = public_config.bucket

    ingest_s3 = get_s3_client(ingest_config)
    public_s3 = get_s3_client(public_config)
    progress = ThrottledProgressUpdater(upload_record_id)

    models = get_model_manager()
    turn = _gpu_turn(models)
    saving = Saving()
    info = activity.info()
    work_dir = attempt_work_dir(
        work_dir_base, upload_record_id, run_id=info.workflow_run_id, attempt=info.attempt
    )
    download_path = work_dir / "download"
    wav_path = work_dir / "audio.wav"

    # Mark transcribing started. ISO 8601 strings are coerced back to Date by
    # the TS update-upload-record activity (`coerceDates`).
    await update_upload_record(
        upload_record_id,
        {"transcribingStartedAt": datetime.now(UTC).isoformat()},
    )

    try:
        _hand_back_if_stopping()
        work_dir.mkdir(parents=True, exist_ok=True)
        await run_blocking_with_heartbeat(
            lambda: ingest_s3.download_file(s3_ingest_bucket, s3_upload_key, str(download_path)),
            heartbeat=activity.heartbeat,
            detail="downloading media",
        )
        size_mb = download_path.stat().st_size / (1024 * 1024)
        activity.logger.info(f"downloaded {size_mb:.2f} MB")
        await progress.update(0.05)

        _hand_back_if_stopping()
        await run_blocking_with_heartbeat(
            lambda: convert_to_wav(download_path, wav_path),
            heartbeat=activity.heartbeat,
            detail="converting to wav",
        )
        download_path.unlink(missing_ok=True)
        await progress.update(0.10)

        # Decoding a multi-hour file takes a while; every stage below reads it.
        audio = await read_audio(wav_path)
        await progress.update(0.15)

        async def left_out(why: _LeftOut) -> dict[str, Any]:
            turn.release()
            # It keeps its old transcript, which is complete.
            await update_upload_record(
                upload_record_id, {"transcribingStartedAt": None, "transcribingProgress": 1.0}
            )
            return {"leftOut": why.reason}

        languages = run.get("languages") if run else None

        # 1. Transcribe with word-level timestamps.
        recognized = await _recognize_with_cohere_transcribe_2(
            models,
            wav_path,
            audio,
            (ingest_s3, s3_ingest_bucket),
            s3_upload_key,
            progress,
            turn,
            saving,
            language=language,
            engine=engine,
            languages=languages,
        )
        if isinstance(recognized, _LeftOut):
            return await left_out(recognized)
        # Everything from here to the paragraphs is on the GPU.
        await turn.take()
        whisper_reason = None
        if isinstance(recognized, _Recognized):
            segments = recognized.segments
            transcript_engine = COHERE_TRANSCRIBE_2
            transcript_language = recognized.language
            timings = dict(recognized.timings)
            reused_seconds = recognized.reused_seconds
        else:
            # Not worth saying when it was asked for.
            whisper_reason = None if engine == WHISPER else recognized.reason
            activity.logger.info(f"using Whisper: {recognized.reason}")
            async with models.engines.whisper(swapping):
                whisper = await _recognize_with_whisper(
                    models,
                    wav_path,
                    audio,
                    (ingest_s3, s3_ingest_bucket),
                    s3_upload_key,
                    progress,
                    work_dir,
                    saving,
                    language=language or recognized.language,
                    language_clips=recognized.language_clips,
                    languages=languages,
                    only_latin=recognized.only_latin,
                )
            if isinstance(whisper, _LeftOut):
                return await left_out(
                    _LeftOut(f"{whisper.reason}. Whisper heard it: {recognized.reason}")
                )
            reused_seconds = 0.0
            kept = await _keep_over_whisper(
                models,
                wav_path,
                audio,
                (ingest_s3, s3_ingest_bucket),
                s3_upload_key,
                recognized,
                whisper.segments,
                saving,
                detected=language is None,
                forced=engine == COHERE_TRANSCRIBE_2,
            )
            if kept is not None:
                whisper_reason = None
                segments, transcript_language, timings, reused_seconds = kept
                transcript_engine = COHERE_TRANSCRIBE_2
            else:
                segments = whisper.segments
                transcript_language = whisper.language
                transcript_engine = WHISPER
                timings = {
                    "recognizeSeconds": whisper.recognize_seconds,
                    "alignSeconds": whisper.align_seconds,
                    "gpu": gpu_name(),
                    "model": models.whisper_model,
                }
        duration = len(audio) / SAMPLE_RATE
        await progress.update(0.65, force=True)

        # 3. Diarize with titanet (speaker labels + speaker vectors).
        stage_started = time.monotonic()
        per_segment_labels, speaker_vectors = await run_blocking_with_heartbeat(
            lambda: models.diarizer.diarize(audio, segments),
            heartbeat=activity.heartbeat,
            detail="diarizing",
        )
        for seg, label in zip(segments, per_segment_labels, strict=True):
            seg["speaker"] = label
        assign_word_speakers(segments)
        timings["diarizeSeconds"] = time.monotonic() - stage_started
        await progress.update(0.80, force=True)
        activity.logger.info(
            f"diarization done: speakers={len(speaker_vectors)} ({sorted(speaker_vectors.keys())})"
        )

        # 4. Split into sentences and paragraphs, per speaker turn. wtpsplit also
        # adds the sentence ends that Whisper misses.
        before = len(segments)
        if (
            transcript_engine == COHERE_TRANSCRIBE_2
            and transcript_language in PUNCTUATION_LANGUAGES
            and paragraph_target_chars > 0
        ):
            segments = split_punctuated_segments(
                segments, transcript_language, paragraph_target_chars
            )
        else:
            segments = await run_blocking_with_heartbeat(
                lambda: process_speaker_segments(
                    segments,
                    models.sat,
                    threshold=sentence_threshold,
                    paragraph_threshold=paragraph_threshold,
                    paragraph_target_chars=paragraph_target_chars,
                    language=transcript_language,
                ),
                heartbeat=activity.heartbeat,
                detail="segmenting sentences",
            )
        turn.release()
        paragraph_count = sum(1 for s in segments if s.get("is_paragraph_start"))
        activity.logger.info(
            f"segmentation done: segments {before} -> {len(segments)}, paragraphs={paragraph_count}"
        )
        await progress.update(0.90, force=True)

        # 4. Build VTT (one cue per paragraph) + plaintext (\\n\\n between paragraphs).
        vtt_text = segments_to_vtt(segments)
        plain_text = segments_to_plaintext(segments)

        # 5. Build the transcript JSON via the shared camelCase serializer
        # (`src/pipeline.py`). Internal Python dicts stay snake_case; only
        # this final shape goes to JS consumers.
        transcript_json = build_transcript_json(
            segments=segments,
            speaker_vectors=speaker_vectors,
            language=transcript_language,
            duration=duration,
            plain_text=plain_text,
            engine=transcript_engine,
        )

        vtt_path = work_dir / "transcript.vtt"
        json_path = work_dir / "transcript.json"
        txt_path = work_dir / "transcript.txt"
        vtt_path.write_text(vtt_text)
        json_path.write_text(json.dumps(transcript_json))
        txt_path.write_text(plain_text)

        # 6. Upload artifacts to the public bucket (matches the TS transcribe
        # activity — these need to be served to the front-end). The original
        # ingest object stays where it was; we only write transcripts to public.
        transcript_key = f"{upload_record_id}/transcript.vtt"
        transcript_json_key = f"{upload_record_id}/transcript.json"
        transcript_txt_key = f"{upload_record_id}/transcript.txt"
        # The JSON first: `publishStoredTranscript` goes by it to tell whether any of
        # them were replaced.
        uploads = [
            (json_path, transcript_json_key, "application/json"),
            (vtt_path, transcript_key, "text/vtt"),
            (txt_path, transcript_txt_key, "text/plain; charset=utf-8"),
        ]

        def upload() -> None:
            for path, key, content_type in uploads:
                public_s3.upload_file(
                    str(path), s3_public_bucket, key, ExtraArgs={"ContentType": content_type}
                )

        await run_blocking_with_heartbeat(
            upload, heartbeat=activity.heartbeat, detail="uploading transcript"
        )
        activity.logger.info(
            f"uploaded: {transcript_key}, {transcript_json_key}, {transcript_txt_key}"
        )
        await progress.update(1.0, force=True)
        await update_upload_record(
            upload_record_id,
            {"transcribingFinishedAt": datetime.now(UTC).isoformat()},
        )

        return {
            "transcriptKey": transcript_key,
            "transcriptJsonKey": transcript_json_key,
            "additionalKeys": [transcript_txt_key],
            "engine": transcript_engine,
            "language": transcript_language,
            "whisperReason": whisper_reason,
            "words": _count_words(segments),
            # What each engine costs in time, kept per run (transcription_run).
            "timings": {
                **timings,
                "audioSeconds": duration,
                # As if it had recognized the speech itself, so the time can be
                # compared with Whisper's.
                "totalSeconds": time.monotonic() - started - turn.waited_seconds + reused_seconds,
            },
        }
    except WorkerStoppingError:
        # Nothing has gone wrong; another worker starts it over. Meanwhile it still counts
        # as being transcribed, or the upload could be moved or announced.
        activity.logger.info("handing the job back: the worker is stopping")
        raise
    except Exception as exc:
        activity.logger.exception("transcribe failed")
        await _free_gpu_after(exc)
        turn.release()
        # Reset both timestamps so the upload doesn't look like it succeeded.
        # Retranscribing, the old transcript is still good, and without a finish
        # time it would drop off the page and out of search.
        reset: dict[str, Any] = {"transcribingStartedAt": None}
        if engine != COHERE_TRANSCRIBE_2:
            reset["transcribingFinishedAt"] = None
        try:
            await update_upload_record(upload_record_id, reset)
        except Exception:
            activity.logger.exception("failed to reset transcribing timestamps")
        raise
    finally:
        turn.release()
        try:
            await saving.finish()
        finally:
            cleanup_attempt_work_dir(work_dir)


def _ingest(location_id: str) -> tuple[Any, str]:
    config = read_bucket_config(location_id, "INGEST")
    return get_s3_client(config), config.bucket


def _retranscribe_dir(upload_record_id: str) -> Path:
    info = activity.info()
    # Apart from `transcribe`'s, which may be running for the same upload.
    base = Path(os.environ.get("TRANSCRIBE_WORKING_DIRECTORY", "/data/transcribe"))
    return attempt_work_dir(
        str(base / "retranscribe" / info.activity_type),
        upload_record_id,
        run_id=info.workflow_run_id,
        attempt=info.attempt,
    )


@activity.defn
async def retranscribe_words(
    upload_record_id: str,
    s3_upload_key: str,
    storage_location: str,
    language: str | None = None,
    languages: list[str] | None = None,
) -> dict[str, Any]:
    """Transcribe 2's words for an existing upload, stored next to its source.

    Changes nothing about the upload itself. Returns `wordsKey`, or `skipped`
    with the reason when the language isn't supported or the result can't be
    trusted, with `useWhisper` when `transcribe` would have Whisper try (it can still
    keep these words over Whisper's), or when `languages` leaves it out. Words from an earlier run (a dry run) are reused.
    """
    started = time.monotonic()
    ingest = _ingest(storage_location)
    models = get_model_manager()
    turn = _gpu_turn(models)

    def skip(found: str) -> dict[str, Any] | None:
        if languages is not None and found not in languages:
            return {"language": found, "skipped": _left_out_reason(found)}
        if found not in COHERE_TRANSCRIBE_2_SUPPORTED:
            return {
                "language": found,
                "skipped": _cant_do_reason(found),
                "useWhisper": True,
            }
        return None

    if language is not None and (skipped := skip(language)):
        return skipped
    record = await load_words_record(*ingest, s3_upload_key, language)
    if record is None:
        work_dir = _retranscribe_dir(upload_record_id)
        try:
            wav_path = await fetch_wav(s3_upload_key, ingest, work_dir)
            audio = await read_audio(wav_path)
            spoken, clips, interpreted = language, [], False
            if spoken is None:
                spoken, clips, interpreted = await detect_language(models, wav_path, audio, turn)
            if spoken is None:
                reason = why_unclear(clips)
                if languages is not None:
                    reason += f"; left out unless Whisper hears {' or '.join(languages)}"
                return {"language": None, "skipped": reason, "useWhisper": True}
            if skipped := skip(spoken):
                return skipped
            if interpreted:
                return {"language": spoken, "skipped": INTERPRETED, "useWhisper": True}
            steps: dict[str, list[str]] = {}
            await turn.take()
            try:
                [words], seconds, holes_filled, loops_checked, _ = await run_cohere_transcribe_2(
                    models, wav_path, spoken, steps=steps
                )
            except UntimedWordsError as err:
                return {"language": spoken, "skipped": str(err), "useWhisper": True}
            turn.release()
            record = await store_words_record(
                *ingest,
                s3_upload_key,
                words,
                spoken,
                audio,
                seconds,
                detected=language is None,
                holes_filled=holes_filled,
                loops_checked=loops_checked,
                total_seconds=time.monotonic() - started - turn.waited_seconds,
                steps=steps,
                language_clips=clips,
            )
        except Exception as exc:
            await _free_gpu_after(exc)
            raise
        finally:
            turn.release()
            cleanup_attempt_work_dir(work_dir)

    if skipped := skip(record["language"]):
        return skipped
    result = {"language": record["language"], "timings": words_timings(record)}
    if problem := transcript_problem(record["words"], record["language"]):
        return {**result, "skipped": problem, "useWhisper": True}
    return {**result, "wordsKey": words_key(s3_upload_key)}


@activity.defn
async def retranscribe_clips(
    upload_record_id: str,
    s3_upload_key: str,
    storage_location: str,
    language: str,
    clips: list[list[float]],
) -> list[list[dict[str, Any]]]:
    """Transcribe 2's words for each [start, end] of the upload, in seconds.

    The rescue step of an in-place retranscription: the model sometimes skips
    a phrase in a long pass that it hears in a short clip. A clip that can't be
    trusted comes back empty, which keeps the long pass's words.
    """
    ingest = _ingest(storage_location)
    models = get_model_manager()
    turn = _gpu_turn(models)
    work_dir = _retranscribe_dir(upload_record_id)
    try:
        wav_path = await fetch_wav(s3_upload_key, ingest, work_dir)
        await turn.take()
        results, *_ = await run_cohere_transcribe_2(
            models, wav_path, language, [(start, end) for start, end in clips]
        )
        return [[] if transcript_problem(words, language) else words for words in results]
    except Exception as exc:
        await _free_gpu_after(exc)
        raise
    finally:
        turn.release()
        cleanup_attempt_work_dir(work_dir)
