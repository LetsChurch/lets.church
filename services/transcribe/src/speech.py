"""Transcribe 2 runs shared by the `transcribe` and `retranscribe_*` activities."""

from __future__ import annotations

import asyncio
import gzip
import json
import logging
import subprocess
from collections.abc import Awaitable, Callable, Coroutine
from pathlib import Path, PurePosixPath
from typing import Any

import torch
from botocore.exceptions import ClientError
from faster_whisper.vad import VadOptions, get_speech_timestamps
from temporalio import activity

from .activity_runtime import run_blocking_with_heartbeat
from .audio import (
    SAMPLE_RATE,
    convert_to_wav,
    load_audio,
    playlist_files,
    unversion_playlist,
)
from .citations import LANGUAGE as CITATIONS_LANGUAGE
from .citations import join_citations
from .cohere_transcribe_2 import CohereTranscribe2Error
from .engines import (
    WINDOW_SECONDS,
    build_words_record,
    reusable_words,
    transcript_problem,
    words_key,
)
from .holes import Span, fill_hole, find_holes, has_speech, padded
from .models import ModelManager
from .pipeline import whisper_language_options
from .punctuation import LANGUAGES as PUNCTUATION_LANGUAGES
from .punctuation import drop_false_breaks
from .stumbles import LANGUAGE as STUMBLES_LANGUAGE
from .stumbles import drop_stumbles

logger = logging.getLogger(__name__)


def gpu_name() -> str | None:
    return torch.cuda.get_device_name(0) if torch.cuda.is_available() else None


async def blocking(fn: Callable[[], Any], detail: str) -> Any:
    return await run_blocking_with_heartbeat(fn, heartbeat=activity.heartbeat, detail=detail)


def swapping(fn: Callable[[], None]) -> Awaitable[None]:
    return blocking(fn, "swapping models")


async def detect_language(models: ModelManager, audio: Any) -> str:
    """The language to tell Transcribe 2, by the vote Whisper takes when it
    transcribes without one."""
    language, probability, _ = await blocking(
        lambda: models.language_detector.detect_language(
            audio, vad_filter=True, **whisper_language_options(None)
        ),
        "detecting language",
    )
    activity.logger.info(f"detected language: {language} ({probability:.2f})")
    return language


def speech_in(audio: Any) -> list[Span]:
    """When someone is speaking, in seconds."""
    options = VadOptions(min_silence_duration_ms=300, speech_pad_ms=0)
    return [
        (s["start"] / SAMPLE_RATE, s["end"] / SAMPLE_RATE)
        for s in get_speech_timestamps(audio, options)
    ]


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
            words = fill_hole(words, hole, found)
    logger.info(f"listened again to {len(holes)} holes: {len(words) - before} more words")
    return words, seconds


async def run_cohere_transcribe_2(
    models: ModelManager,
    wav_path: Path,
    language: str,
    clips: list[tuple[float, float]] | None = None,
    on_progress: Callable[[float], Coroutine[Any, Any, None]] | None = None,
    steps: dict[str, list[str]] | None = None,
) -> tuple[list[list[dict[str, Any]]], float, bool]:
    """The words of each clip, the seconds of inference they took, and whether
    the holes were listened to (never for clips). The words of the first clip
    after each step but the last go into `steps`."""
    loop = asyncio.get_running_loop()

    def record(step: str) -> None:
        if steps is not None and results:
            steps[step] = [w["word"] for w in results[0]]

    def report(fraction: float) -> None:
        if on_progress:
            asyncio.run_coroutine_threadsafe(on_progress(fraction), loop)

    async def swap(park_whisper: Callable[[], None]) -> None:
        try:
            await swapping(park_whisper)
        except Exception as exc:
            raise CohereTranscribe2Error(f"Making room for Transcribe 2 failed: {exc}") from exc

    async with models.engines.cohere_transcribe_2(swap):
        results, seconds = await blocking(
            lambda: models.cohere_transcribe_2.transcribe(
                wav_path, language, WINDOW_SECONDS, clips, on_progress=report
            ),
            "transcribing with Transcribe 2",
        )
        holes_filled = False
        if clips is None:
            # The transcript is good without it, so a failure isn't worth another.
            try:
                filled, extra = await blocking(
                    lambda: fill_holes(models, wav_path, language, results[0]),
                    "listening to the holes again",
                )
                results, seconds = [filled], seconds + extra
                holes_filled = True
            except Exception:
                logger.exception("can't fill the transcript's holes")
    if language in PUNCTUATION_LANGUAGES:
        record("recognized")
        # First: the model below reads the words better without them.
        if language == STUMBLES_LANGUAGE:
            results = [drop_stumbles(words) for words in results]
            record("stumbles")
        # Here, so that every use of the words, stored ones included, has them
        # without the false breaks.
        try:
            results = await blocking(
                lambda: [
                    drop_false_breaks(words, models.punctuation, language) for words in results
                ],
                "checking sentence breaks",
            )
        except Exception as exc:
            raise CohereTranscribe2Error(f"Checking sentence breaks failed: {exc}") from exc
    if language == CITATIONS_LANGUAGE:
        record("breaks")
        results = [join_citations(words) for words in results]
    return results, seconds, holes_filled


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
    total_seconds: float | None = None,
    steps: dict[str, list[str]] | None = None,
) -> dict[str, Any]:
    record = build_words_record(
        words,
        language,
        len(audio) / SAMPLE_RATE,
        recognize_seconds,
        gpu_name(),
        detected=detected,
        holes_filled=holes_filled,
        total_seconds=total_seconds,
        steps=steps,
    )
    body = gzip.compress(json.dumps(record, ensure_ascii=False).encode())
    await blocking(
        lambda: s3.put_object(
            Bucket=bucket,
            Key=words_key(s3_upload_key),
            Body=body,
            ContentType="application/gzip",
        ),
        "storing words",
    )
    return record


async def fetch_wav(
    upload_record_id: str,
    s3_upload_key: str,
    ingest: tuple[Any, str],
    public: tuple[Any, str],
    work_dir: Path,
) -> Path:
    """The upload's audio as a 16 kHz WAV, from its audio-only HLS rendition
    when it has one: a tiny fraction of a video original's size."""
    work_dir.mkdir(parents=True, exist_ok=True)
    wav_path = work_dir / "audio.wav"

    def fetch() -> None:
        s3, bucket = public
        hls_dir = work_dir / "hls"
        hls_dir.mkdir(exist_ok=True)
        names: set[str] = set()
        pages = s3.get_paginator("list_objects_v2").paginate(
            Bucket=bucket, Prefix=f"{upload_record_id}/AUDIO"
        )
        for page in pages:
            for item in page.get("Contents", []):
                name = PurePosixPath(item["Key"]).name
                if is_audio_rendition(name):
                    s3.download_file(bucket, item["Key"], str(hls_dir / name))
                    names.add(name)
        if "AUDIO.m3u8" in names:
            playlist = hls_dir / "AUDIO.m3u8"
            playlist.write_text(unversion_playlist(playlist.read_text()))
            # ffmpeg skips a missing segment without an error, which would time
            # every word after it too early.
            if missing := playlist_files(playlist.read_text()) - names:
                problem = f"{len(missing)} files are missing"
            else:
                try:
                    convert_to_wav(playlist, wav_path)
                    return
                except subprocess.CalledProcessError as err:
                    problem = repr(err.stderr[-500:])
            activity.logger.warning(f"can't use the HLS audio, so using the source: {problem}")
        source = work_dir / "download"
        ingest_s3, ingest_bucket = ingest
        ingest_s3.download_file(ingest_bucket, s3_upload_key, str(source))
        convert_to_wav(source, wav_path)
        source.unlink(missing_ok=True)

    await blocking(fetch, "fetching audio")
    return wav_path


def is_audio_rendition(name: str) -> bool:
    """AUDIO.m3u8 and its segments, but not AUDIO_DOWNLOAD's file."""
    return name.startswith(("AUDIO.", "AUDIO_")) and not name.startswith("AUDIO_DOWNLOAD")


async def read_audio(wav_path: Path) -> Any:
    return await blocking(lambda: load_audio(str(wav_path)), "loading audio")
