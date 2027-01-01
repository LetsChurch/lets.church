"""A worker's jobs download and upload while another is on the GPU.

Needs the ML packages to import the activities, so CI skips it.
"""

from __future__ import annotations

import asyncio
import gzip
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

pytest.importorskip("torch")
pytest.importorskip("faster_whisper")
pytest.importorskip("nemo")

from temporalio.testing import ActivityEnvironment  # noqa: E402

from src import activities, speech  # noqa: E402
from src.gpu_turn import GpuTurns, WorkerStoppingError  # noqa: E402

WAIT = 5


def use(monkeypatch: Any, tmp_path: Path, s3: Any, diarize: Any, recognize: Any) -> None:
    async def read_audio(_wav: Any) -> list[float]:
        return [0.0] * activities.SAMPLE_RATE

    async def update(*_args: Any) -> None:
        pass

    models = SimpleNamespace(
        gpu=GpuTurns(), diarizer=SimpleNamespace(diarize=diarize), sat=None, whisper_model="x"
    )
    monkeypatch.setenv("TRANSCRIBE_WORKING_DIRECTORY", str(tmp_path))
    for name, fake in {
        "read_bucket_config": lambda *_: SimpleNamespace(bucket="bucket"),
        "get_s3_client": lambda _config: s3,
        "get_model_manager": lambda: models,
        "update_upload_record": update,
        "convert_to_wav": lambda *_: None,
        "read_audio": read_audio,
        "_recognize_with_cohere_transcribe_2": recognize,
        "process_speaker_segments": lambda segments, *_args, **_kw: segments,
    }.items():
        monkeypatch.setattr(activities, name, fake)


def a_word() -> dict[str, Any]:
    return {"word": "Amen", "start": 0.0, "end": 1.0, "probability": 1.0}


@pytest.mark.parametrize("first_fails", [False, True])
def test_the_next_job_downloads_during_this_one_then_takes_the_gpu(
    monkeypatch, tmp_path, first_fails
) -> None:
    second_downloaded, second_uploading = threading.Event(), threading.Event()
    on_gpu = threading.Lock()
    turns: list[str] = []

    class S3:
        def download_file(self, _bucket: str, key: str, path: str) -> None:
            Path(path).write_bytes(key.encode())
            if key == "second":
                second_downloaded.set()

        def upload_file(self, _path: str, _bucket: str, key: str, **_kw: Any) -> None:
            if key.startswith("first"):
                # It can only go on if an upload doesn't keep the GPU.
                assert second_uploading.wait(WAIT)
            else:
                second_uploading.set()

    async def recognize(_models: Any, wav: Path, *_args: Any, **_kw: Any) -> Any:
        text = " " + wav.parts[-3]
        segment = {"start": 0.0, "end": 1.0, "text": text, "words": [a_word()]}
        return activities._Recognized([segment], "en", {"recognizeSeconds": 1.0}, 0.0)

    def diarize(_audio: Any, segments: list[dict[str, Any]]) -> Any:
        assert on_gpu.acquire(blocking=False), "two jobs on the GPU"
        try:
            name = segments[0]["text"].strip()
            turns.append(name)
            if name == "first":
                assert second_downloaded.wait(WAIT)
                if first_fails:
                    raise RuntimeError("out of memory")
            return ["SPEAKER_00"], {}
        finally:
            on_gpu.release()

    use(monkeypatch, tmp_path, S3(), diarize, recognize)

    async def both() -> tuple[Any, Any]:
        first = asyncio.create_task(
            ActivityEnvironment().run(activities.transcribe, "first", "first", "test")
        )
        while not turns:
            await asyncio.sleep(0.01)
        second = ActivityEnvironment().run(activities.transcribe, "second", "second", "test")
        return await asyncio.gather(first, second, return_exceptions=True)

    first, second = asyncio.run(asyncio.wait_for(both(), 2 * WAIT))
    assert turns == ["first", "second"]
    assert second["engine"] == "cohere-transcribe-2.0"
    if first_fails:
        assert isinstance(first, RuntimeError)
    else:
        assert first["engine"] == "cohere-transcribe-2.0"
    assert list(tmp_path.glob("*/*attempt-*")) == [], "both clean up"


def test_slow_storage_doesnt_keep_the_gpu_or_store_later_changes(monkeypatch, tmp_path) -> None:
    diarized = threading.Event()
    stored: list[bytes] = []

    class S3:
        def download_file(self, _bucket: str, _key: str, path: str) -> None:
            Path(path).write_bytes(b"media")

        def upload_file(self, *_args: Any, **_kw: Any) -> None:
            pass

        def put_object(self, Body: bytes, **_kw: Any) -> None:  # noqa: N803
            assert diarized.wait(WAIT), "the job waited for storage"
            stored.append(Body)

    async def recognize(
        _models: Any,
        _wav: Any,
        audio: Any,
        ingest: Any,
        key: str,
        _progress: Any,
        *args: Any,
        **_kw,
    ) -> Any:
        _turn, saving = args
        words = [a_word()]
        await speech.store_words_record(
            *ingest,
            key,
            words,
            "en",
            audio,
            1.0,
            detected=True,
            holes_filled=True,
            loops_checked=True,
            saving=saving,
        )
        return activities._Recognized(activities.words_to_segments(words), "en", {}, 0.0)

    def diarize(_audio: Any, _segments: Any) -> Any:
        diarized.set()
        return ["SPEAKER_00"], {}

    use(monkeypatch, tmp_path, S3(), diarize, recognize)
    asyncio.run(ActivityEnvironment().run(activities.transcribe, "upload", "key", "test"))
    [body] = stored
    assert "speaker" not in gzip.decompress(body).decode().lower()


def test_a_waiting_job_goes_back_when_the_worker_stops(monkeypatch, tmp_path) -> None:
    release = threading.Event()
    on_gpu: list[str] = []

    class S3:
        def download_file(self, _bucket: str, _key: str, path: str) -> None:
            Path(path).write_bytes(b"media")

        def upload_file(self, *_args: Any, **_kw: Any) -> None:
            pass

    async def recognize(_models: Any, wav: Path, *_args: Any, **_kw: Any) -> Any:
        on_gpu.append(wav.parts[-3])
        segment = {"start": 0.0, "end": 1.0, "text": " Amen", "words": [a_word()]}
        return activities._Recognized([segment], "en", {}, 0.0)

    def diarize(_audio: Any, _segments: Any) -> Any:
        assert release.wait(WAIT)
        return ["SPEAKER_00"], {}

    use(monkeypatch, tmp_path, S3(), diarize, recognize)

    async def scenario() -> tuple[Any, Any]:
        envs = [ActivityEnvironment(), ActivityEnvironment()]
        jobs = []
        for name, env in zip(("first", "second"), envs, strict=True):
            jobs.append(asyncio.create_task(env.run(activities.transcribe, name, name, "test")))
            while name not in on_gpu:
                await asyncio.sleep(0.01)
        for env in envs:
            env.worker_shutdown()
        with pytest.raises(WorkerStoppingError):
            await asyncio.wait_for(jobs[1], WAIT)
        release.set()
        return await jobs[0], None

    result, _ = asyncio.run(scenario())
    assert result["engine"] == "cohere-transcribe-2.0"


def test_a_stopping_worker_doesnt_download_what_it_wont_transcribe(monkeypatch, tmp_path) -> None:
    async def recognize(*_args: Any, **_kw: Any) -> Any:
        raise AssertionError("it went on")

    # An S3 client that can't do anything.
    use(monkeypatch, tmp_path, None, None, recognize)
    updates: list[dict[str, Any]] = []

    async def update(_id: str, values: dict[str, Any]) -> None:
        updates.append(values)

    monkeypatch.setattr(activities, "update_upload_record", update)
    env = ActivityEnvironment()
    env.worker_shutdown()
    with pytest.raises(WorkerStoppingError):
        asyncio.run(env.run(activities.transcribe, "upload", "key", "test"))
    [started] = updates
    assert started["transcribingStartedAt"], "it still counts as being transcribed"


def test_the_first_error_is_reported_when_memory_cant_be_freed(monkeypatch, tmp_path) -> None:
    class S3:
        def download_file(self, _bucket: str, _key: str, path: str) -> None:
            Path(path).write_bytes(b"media")

    async def recognize(*_args: Any, **_kw: Any) -> Any:
        segment = {"start": 0.0, "end": 1.0, "text": " Amen", "words": [a_word()]}
        return activities._Recognized([segment], "en", {}, 0.0)

    def diarize(*_args: Any) -> Any:
        raise RuntimeError("device-side assert")

    def collect() -> None:
        raise RuntimeError("broken context")

    use(monkeypatch, tmp_path, S3(), diarize, recognize)
    monkeypatch.setattr(activities.gc, "collect", collect)
    with pytest.raises(RuntimeError, match="device-side assert"):
        asyncio.run(ActivityEnvironment().run(activities.transcribe, "upload", "key", "test"))
    assert list(tmp_path.glob("*/*attempt-*")) == []


def test_a_cancelled_job_waits_for_every_upload(monkeypatch) -> None:
    monkeypatch.setattr(
        speech, "activity", SimpleNamespace(heartbeat=lambda *_: None, logger=SimpleNamespace())
    )
    uploaded: list[float] = []

    def upload(seconds: float) -> None:
        time.sleep(seconds)
        uploaded.append(seconds)

    async def scenario() -> None:
        saving = speech.Saving()
        for seconds in (0.1, 0.4):
            saving.start("a copy", speech.blocking(lambda s=seconds: upload(s), "uploading"))
        finishing = asyncio.create_task(saving.finish())
        await asyncio.sleep(0.05)
        finishing.cancel()
        with pytest.raises(asyncio.CancelledError):
            await finishing
        assert uploaded == [0.1, 0.4]

    asyncio.run(scenario())
