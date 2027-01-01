"""Transcribe 2 runs shared by the `transcribe` and `retranscribe_*` activities."""

from __future__ import annotations

import asyncio
import gzip
import json
import logging
import time
from collections.abc import Awaitable, Callable, Coroutine
from dataclasses import replace
from pathlib import Path
from typing import Any, NamedTuple

import torch
from botocore.exceptions import ClientError
from faster_whisper.vad import VadOptions, get_speech_timestamps
from temporalio import activity

from .activity_runtime import run_blocking_with_heartbeat
from .alignment import align_segments, can_align
from .audio import (
    SAMPLE_RATE,
    convert_to_wav,
    load_audio,
)
from .citations import LANGUAGE as CITATIONS_LANGUAGE
from .citations import join_citations
from .cohere_transcribe_2 import CohereTranscribe2Error
from .engines import (
    COHERE_TRANSCRIBE_2_SUPPORTED,
    WINDOW_SECONDS,
    build_words_record,
    has_chinese,
    reusable_words,
    transcript_problem,
    words_key,
)
from .gpu_turn import GpuTurn
from .holes import Span, fill_hole, find_holes, has_speech, padded
from .language import (
    MIN_INTERPRETED_CLIPS,
    ClipLanguage,
    clips_to_check,
    identify_clip,
    language_of,
    mixture_of,
    preached_in_english,
)
from .loops import (
    both_may_be_stuck,
    find_loops,
    hears_past_repeats,
    loop_span,
    replace_loop,
    without_repeated_marks,
)
from .models import ModelManager
from .pipeline import iter_whisper_segments
from .punctuation import LANGUAGES as PUNCTUATION_LANGUAGES
from .punctuation import drop_false_breaks
from .stumbles import LANGUAGE as STUMBLES_LANGUAGE
from .stumbles import drop_stumbles

logger = logging.getLogger(__name__)


def gpu_name() -> str | None:
    return torch.cuda.get_device_name(0) if torch.cuda.is_available() else None


async def blocking(fn: Callable[[], Any], detail: str) -> Any:
    return await run_blocking_with_heartbeat(fn, heartbeat=activity.heartbeat, detail=detail)


class Saving:
    """Archive copies that upload while the job goes on, so the GPU doesn't wait for
    storage. They aren't worth failing a transcription over."""

    def __init__(self) -> None:
        self._tasks: list[asyncio.Task[None]] = []

    def start(self, what: str, upload: Coroutine[Any, Any, Any]) -> None:
        async def save() -> None:
            try:
                await upload
            except Exception as err:
                activity.logger.warning(f"failed to store {what}: {err}")

        self._tasks.append(asyncio.create_task(save()))

    async def finish(self) -> None:
        # Cancelled, it still waits for them all: with exceptions, `gather` would stop at
        # the first, and an upload could outlive the job.
        await asyncio.gather(*self._tasks, return_exceptions=True)


def swapping(fn: Callable[[], None]) -> Awaitable[None]:
    return blocking(fn, "swapping models")


def speech_in(audio: Any) -> list[Span]:
    """When someone is speaking, in seconds."""
    options = VadOptions(min_silence_duration_ms=300, speech_pad_ms=0)
    return [
        (s["start"] / SAMPLE_RATE, s["end"] / SAMPLE_RATE)
        for s in get_speech_timestamps(audio, options)
    ]


class HeardLanguage(NamedTuple):
    # The one to tell Transcribe 2, or None when it isn't clearly one it knows.
    language: str | None
    # What says so (see language.py).
    clips: list[ClipLanguage]
    # In English with an interpreter. That's for Whisper, told English: it leaves the
    # interpreter out, where Transcribe 2 mixes the two.
    interpreted: bool = False


async def detect_language(
    models: ModelManager, wav_path: Path, audio: Any, turn: GpuTurn
) -> HeardLanguage:
    duration = len(audio) / SAMPLE_RATE
    spans = await blocking(lambda: clips_to_check(speech_in(audio), duration), "finding speech")
    if not spans:
        activity.logger.info("language check: no speech")
        return HeardLanguage(None, [])
    await turn.take()
    heard = await run_cohere_transcribe_2(models, wav_path, None, spans)
    clips = await blocking(
        lambda: [
            identify_clip(span, " ".join(w["word"] for w in words))
            for span, words in zip(spans, heard.results, strict=True)
        ],
        "telling the language",
    )
    language = language_of(clips)
    for clip in clips:
        activity.logger.info(f"language check: {clip}: {clip.text[:120]!r}")
    activity.logger.info(f"language check: {language or 'unclear'} ({heard.seconds:.1f}s)")
    if language == "en":
        # In most clips, the model can leave a Chinese interpreter out.
        interpreted = len(clips) >= MIN_INTERPRETED_CLIPS and any(
            has_chinese(clip.text) for clip in clips
        )
        if interpreted:
            activity.logger.info("interpreter check: English, interpreted into Chinese")
        return HeardLanguage(language, clips, interpreted)

    told = await run_cohere_transcribe_2(models, wav_path, "en", spans, as_written=True)
    clips = [
        clip._replace(told_english=" ".join(w["word"] for w in words))
        for clip, words in zip(clips, told.results, strict=True)
    ]

    def is_interpreted() -> bool:
        for clip in clips:
            text = clip.told_english or ""
            activity.logger.info(
                f"interpreter check: {clip.start:.0f}-{clip.end:.0f}s told English: "
                f"{mixture_of(text)}; told nothing: {mixture_of(clip.text)}: {text[:120]!r}"
            )
        return preached_in_english(clips)

    if await blocking(is_interpreted, "looking for an interpreter"):
        activity.logger.info(f"interpreter check: English, interpreted ({told.seconds:.1f}s)")
        return HeardLanguage("en", clips, interpreted=True)
    activity.logger.info(f"interpreter check: no ({told.seconds:.1f}s)")
    return HeardLanguage(language, clips)


def fill_holes(
    models: ModelManager, wav_path: Path, language: str, words: list[dict[str, Any]]
) -> tuple[list[dict[str, Any]], float]:
    """The words with the speech they skip (see holes.py), and the seconds of
    inference that took."""
    audio = load_audio(str(wav_path))
    duration = len(audio) / SAMPLE_RATE
    holes = find_holes(words, duration)
    if not holes:
        return words, 0.0
    speech = speech_in(audio)
    holes = [hole for hole in holes if has_speech(hole, speech)]
    if not holes:
        return words, 0.0
    heard, seconds = models.cohere_transcribe_2.transcribe(
        wav_path,
        language,
        WINDOW_SECONDS,
        [padded(hole, duration) for hole in holes],
        drop_untimed=True,
    )
    before = len(words)
    for hole, found in zip(holes, heard, strict=True):
        if not transcript_problem(found, language):
            words = fill_hole(words, hole, without_repeated_marks(found))
    logger.info(f"listened again to {len(holes)} holes: {len(words) - before} more words")
    return words, seconds


# How sure Whisper has to be that a clip is in another language than the recording.
MIN_OTHER_LANGUAGE = 0.3


def language_of_loop(models: ModelManager, clip: Any, language: str) -> str:
    """The language to tell Whisper. Transcribe 2 gets stuck where a speaker is
    interpreted. Told English, Whisper would translate the other language; told
    the other, it writes both as they are."""
    if language != "en" or len(models.whisper.supported_languages) == 1:
        return language
    # It listens to 30 seconds at a time.
    size = 30 * SAMPLE_RATE
    last = max(0, len(clip) - size)
    probability, other = max(
        (probability, other)
        for start in [*range(0, last, size), last]
        for other, probability in models.whisper.detect_language(clip[start : start + size])[2]
        # Music sounds like Welsh to it.
        if other != language and other in COHERE_TRANSCRIBE_2_SUPPORTED
    )
    return other if probability >= MIN_OTHER_LANGUAGE else language


def _whole_words(segment: Any) -> Any:
    """Whisper gives "3:28" as two words, the second without a space before it."""
    words: list[Any] = []
    for word in segment.words or []:
        if words and not word.word[:1].isspace():
            words[-1] = replace(words[-1], word=words[-1].word + word.word, end=word.end)
        else:
            words.append(word)
    return replace(segment, words=words)


# The longest run of tokens that Whisper may write twice when it's asked again. That
# leaves "great-great-great" a way out, into the words after it. Its own way out,
# picking words at random, made up announcements over the music before a service.
RETRY_NGRAM = 5


def hear_with_whisper(
    models: ModelManager, clip: Any, language: str, *, retry: bool = False
) -> list[dict[str, Any]]:
    """Whisper's words for a short clip, timed from its start."""
    found, info = models.whisper.transcribe(
        clip,
        beam_size=5,
        word_timestamps=True,
        condition_on_previous_text=False,
        # Only its first answer. Given a chorus, that repeats, so by default it would
        # go on to pick words at random: "Thank you.", "Hallaloo".
        temperature=0.0,
        no_repeat_ngram_size=RETRY_NGRAM if retry else 0,
        language=language,
    )
    segments = list(iter_whisper_segments(map(_whole_words, found)))
    if models.align is not None and can_align(info.language):
        segments = align_segments(clip, segments, models.align)
    return [w for seg in segments for w in seg["words"] if w["word"]]


def redo_loops(
    models: ModelManager, wav_path: Path, language: str, words: list[dict[str, Any]]
) -> tuple[list[dict[str, Any]], float]:
    """The words with Whisper's where Transcribe 2 was stuck (see loops.py), and
    the seconds that took."""
    audio = load_audio(str(wav_path))
    duration = len(audio) / SAMPLE_RATE
    started = time.monotonic()
    # From the last, so that the indexes of the others stay right.
    for loop in reversed(find_loops(words)):
        span = loop_span(words, loop, duration)
        start, end = padded(span, duration)
        clip = audio[int(start * SAMPLE_RATE) : int(end * SAMPLE_RATE)]
        told = language_of_loop(models, clip, language)
        # For `drop_stumbles`.
        mark = {} if told == language else {"language": told}
        voice = speech_in(clip)
        within = (span[0] - start, span[1] - start)
        found = hear_with_whisper(models, clip, told)
        looped = words[loop.first : loop.after]
        past_repeats = False
        if retried := both_may_be_stuck(found, within, looped, loop.phrase):
            again = hear_with_whisper(models, clip, told, retry=True)
            if past_repeats := hears_past_repeats(again, within, looped, loop.phrase, voice):
                found = again
        heard = [
            {"word": w["word"], "start": start + w["start"], "end": start + w["end"], **mark}
            for w in found
        ]
        speech = [(start + a, start + b) for a, b in voice]
        before = len(words)
        words = replace_loop(words, loop, span, heard, speech, past_repeats=past_repeats)
        logger.info(
            f"repeats at {span[0]:.0f}-{span[1]:.0f}s: "
            f"{len(looped)} words -> {len(words) - before + len(looped)}"
            f"{' (Whisper listened twice)' if retried else ''}"
        )
    return words, time.monotonic() - started


class Recognition(NamedTuple):
    # The words of each clip.
    results: list[list[dict[str, Any]]]
    # Of inference.
    seconds: float
    # Whether these were listened to again; never for clips.
    holes_filled: bool
    loops_checked: bool
    # False for the model's own words, which haven't been through `finish_words`.
    finished: bool = True


async def swap(park_whisper: Callable[[], None]) -> None:
    try:
        await swapping(park_whisper)
    except Exception as exc:
        raise CohereTranscribe2Error(f"Making room for Transcribe 2 failed: {exc}") from exc


async def run_cohere_transcribe_2(
    models: ModelManager,
    wav_path: Path,
    language: str | None,
    clips: list[tuple[float, float]] | None = None,
    on_progress: Callable[[float], Coroutine[Any, Any, None]] | None = None,
    steps: dict[str, list[str]] | None = None,
    as_written: bool = False,
) -> Recognition:
    """Transcribe 2's words for each clip, or for the whole file. The words of the
    first clip after each step but the last go into `steps`. Only clips can be
    without a language, and those get the model's words as they are, like any
    `as_written`."""
    loop = asyncio.get_running_loop()

    def report(fraction: float) -> None:
        if on_progress:
            asyncio.run_coroutine_threadsafe(on_progress(fraction), loop)

    async with models.engines.cohere_transcribe_2(swap):
        results, seconds = await blocking(
            lambda: models.cohere_transcribe_2.transcribe(
                wav_path, language, WINDOW_SECONDS, clips, on_progress=report
            ),
            "transcribing with Transcribe 2",
        )
    as_heard = Recognition(
        results, seconds, holes_filled=False, loops_checked=False, finished=False
    )
    if language is None or as_written:
        return as_heard
    if clips is None and find_loops(results[0]) and transcript_problem(results[0], language):
        # The caller asks the same and has Whisper do the whole recording. With
        # words added or cleaned away, it could get another answer.
        return as_heard
    return await finish_words(
        models, wav_path, language, results, seconds, whole=clips is None, steps=steps
    )


async def finish_words(
    models: ModelManager,
    wav_path: Path,
    language: str,
    results: list[list[dict[str, Any]]],
    seconds: float,
    *,
    whole: bool,
    steps: dict[str, list[str]] | None = None,
) -> Recognition:
    """Transcribe 2's words with what it got stuck on or skipped heard again, for a
    `whole` recording, and without its false breaks and stumbles."""

    def record(step: str) -> None:
        if steps is not None and results:
            steps[step] = [w["word"] for w in results[0]]

    holes_filled = loops_checked = False
    if whole:
        loops_checked = not find_loops(results[0])
        # Before the holes: what the model missed while stuck isn't one yet.
        if not loops_checked:
            # As for the holes, a failure isn't worth another.
            try:
                async with models.engines.whisper(swapping):
                    redone, extra = await blocking(
                        lambda: redo_loops(models, wav_path, language, results[0]),
                        "listening to the repeats again",
                    )
                results, seconds = [redone], seconds + extra
                loops_checked = True
            except Exception:
                logger.exception("can't check the transcript's repeats")
        # The transcript is good without it, so a failure isn't worth another.
        try:
            async with models.engines.cohere_transcribe_2(swap):
                filled, extra = await blocking(
                    lambda: fill_holes(models, wav_path, language, results[0]),
                    "listening to the holes again",
                )
            results, seconds = [filled], seconds + extra
            holes_filled = True
        except Exception:
            logger.exception("can't fill the transcript's holes")
    if language in PUNCTUATION_LANGUAGES:
        spoken = language
        record("recognized")
        # First: the model below reads the words better without them.
        if language == STUMBLES_LANGUAGE:
            results = [
                [{k: v for k, v in w.items() if k != "language"} for w in drop_stumbles(words)]
                for words in results
            ]
            record("stumbles")
        # Here, so that every use of the words, stored ones included, has them
        # without the false breaks.
        try:
            results = await blocking(
                lambda: [drop_false_breaks(words, models.punctuation, spoken) for words in results],
                "checking sentence breaks",
            )
        except Exception as exc:
            raise CohereTranscribe2Error(f"Checking sentence breaks failed: {exc}") from exc
    if language == CITATIONS_LANGUAGE:
        record("breaks")
        results = [join_citations(words) for words in results]
    return Recognition(results, seconds, holes_filled, loops_checked)


async def load_words_record(s3: Any, bucket: str, s3_upload_key: str, language: str | None) -> Any:
    """An earlier run's words for this source file, if transcribing it again
    would give the same ones."""

    def read() -> Any:
        try:
            body = s3.get_object(Bucket=bucket, Key=words_key(s3_upload_key))["Body"].read()
        except ClientError as err:
            if err.response.get("Error", {}).get("Code") in ("NoSuchKey", "404"):
                return None
            raise
        return json.loads(gzip.decompress(body))

    record = await blocking(read, "looking for stored words")
    return record if reusable_words(record, language) else None


async def store_words_record(
    s3: Any,
    bucket: str,
    s3_upload_key: str,
    words: list[dict[str, Any]],
    language: str,
    audio: Any,
    recognize_seconds: float,
    *,
    detected: bool,
    holes_filled: bool,
    loops_checked: bool,
    total_seconds: float | None = None,
    steps: dict[str, list[str]] | None = None,
    language_clips: list[ClipLanguage] | None = None,
    saving: Saving | None = None,
) -> dict[str, Any]:
    """With `saving`, the upload goes on in the background. The record is of the words as
    they are now: later steps add to them."""
    record = build_words_record(
        words,
        language,
        len(audio) / SAMPLE_RATE,
        recognize_seconds,
        gpu_name(),
        detected=detected,
        holes_filled=holes_filled,
        loops_checked=loops_checked,
        total_seconds=total_seconds,
        steps=steps,
        language_clips=[clip.record() for clip in language_clips or []],
    )
    body = gzip.compress(json.dumps(record, ensure_ascii=False).encode())
    storing = blocking(
        lambda: s3.put_object(
            Bucket=bucket,
            Key=words_key(s3_upload_key),
            Body=body,
            ContentType="application/gzip",
        ),
        "storing words",
    )
    if saving is None:
        await storing
    else:
        saving.start("Transcribe 2 words", storing)
    return record


async def fetch_wav(s3_upload_key: str, ingest: tuple[Any, str], work_dir: Path) -> Path:
    """The original's audio as a 16 kHz WAV."""
    work_dir.mkdir(parents=True, exist_ok=True)
    wav_path = work_dir / "audio.wav"

    def fetch() -> None:
        s3, bucket = ingest
        source = work_dir / "download"
        s3.download_file(bucket, s3_upload_key, str(source))
        convert_to_wav(source, wav_path)
        source.unlink(missing_ok=True)

    await blocking(fetch, "fetching audio")
    return wav_path


async def read_audio(wav_path: Path) -> Any:
    return await blocking(lambda: load_audio(str(wav_path)), "loading audio")
