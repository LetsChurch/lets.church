"""The small detector's guess reaches Transcribe 2, and never Whisper.

Needs the ML packages to import the activities, so CI skips it.
"""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest

pytest.importorskip("torch")
pytest.importorskip("faster_whisper")
pytest.importorskip("nemo")

from temporalio.testing import ActivityEnvironment  # noqa: E402

from src import activities, speech  # noqa: E402
from src.cohere_transcribe_2 import CohereTranscribe2Error, UntimedWordsError  # noqa: E402
from src.residency import EngineResidency


@pytest.fixture
def recognize(monkeypatch: pytest.MonkeyPatch):
    told: list[str] = []

    async def no_words(*_args: Any) -> None:
        return None

    def run(
        detected: str,
        *,
        fails: bool | Exception = False,
        language: str | None = None,
        detect: Any = None,
        **forced: Any,
    ) -> tuple[Any, Any]:
        async def detects(*_args: Any) -> str:
            assert language is None, "an editor's language needs no detecting"
            return detected

        async def cohere_transcribe_2(_models: Any, _wav: Any, spoken: str, **_kw: Any) -> Any:
            told.append(spoken)
            if fails:
                raise fails if isinstance(fails, Exception) else CohereTranscribe2Error("broken")
            words = [
                {"word": f" word{i}", "start": i / 2, "end": i / 2 + 0.4, "probability": 1.0}
                for i in range(20)
            ]
            return [words], 1.5, True

        monkeypatch.setattr(activities, "detect_language", detect or detects)
        monkeypatch.setattr(activities, "run_cohere_transcribe_2", cohere_transcribe_2)
        result = asyncio.run(
            activities._recognize_with_cohere_transcribe_2(
                cast(Any, None),
                Path("audio.wav"),
                [],
                (None, "bucket"),
                "key",
                activities.ThrottledProgressUpdater("upload"),
                language=language,
                **{"engine": None, **forced},
            )
        )
        return result, told

    logger = SimpleNamespace(
        info=lambda *_: None, warning=lambda *_: None, exception=lambda *_: None
    )
    monkeypatch.setattr(activities, "activity", SimpleNamespace(logger=logger))
    monkeypatch.setattr(activities, "COHERE_TRANSCRIBE_2_LANGUAGES", frozenset({"en"}))
    monkeypatch.setattr(activities, "load_words_record", no_words)
    monkeypatch.setattr(activities, "store_words_record", no_words)
    return run


def test_cohere_transcribe_2_is_told_the_detected_language(recognize) -> None:
    result, told = recognize("en")
    assert told == ["en"]
    assert result.language == "en"


def test_an_editors_language_skips_detection(recognize) -> None:
    result, told = recognize("sv", language="en")
    assert told == ["en"]
    assert result.language == "en"


@pytest.mark.parametrize(("detected", "fails"), [("sv", False), ("en", True)])
def test_falling_back_leaves_whisper_to_detect_for_itself(recognize, detected, fails) -> None:
    result, _ = recognize(detected, fails=fails)
    assert isinstance(result, activities._UseWhisper)


FORCED = {"engine": activities.COHERE_TRANSCRIBE_2}


@pytest.mark.parametrize(
    ("detected", "fails", "reason"),
    [
        ("cy", False, "Transcribe 2 doesn't support cy"),
        ("es", UntimedWordsError("30% of words have no time"), "30% of words have no time"),
    ],
)
def test_retranscribing_gives_whisper_what_cohere_transcribe_2_cant_do(
    recognize, detected, fails, reason
) -> None:
    result, _ = recognize(detected, fails=fails, **FORCED)
    assert result == activities._UseWhisper(reason)


def test_retranscribing_tries_languages_that_are_off_for_new_uploads(recognize) -> None:
    result, told = recognize("es", **FORCED)
    assert (result.language, told) == ("es", ["es"])


def test_retranscribing_leaves_out_other_languages(recognize) -> None:
    result, told = recognize("es", **FORCED, languages=["en"])
    assert result == activities._LeftOut("it is in es, which this run leaves out")
    assert told == []
    assert recognize("en", **FORCED, languages=["en"])[0].language == "en"
    assert isinstance(recognize("cy", **FORCED, languages=["en"])[0], activities._UseWhisper)


def test_retranscribing_fails_when_the_model_does(recognize) -> None:
    with pytest.raises(CohereTranscribe2Error):
        recognize("en", fails=True, **FORCED)


def test_a_broken_detector_falls_back_to_whisper(recognize) -> None:
    async def broken(*_args: Any) -> str:
        raise RuntimeError("out of memory")

    result, told = recognize("en", detect=broken)
    assert isinstance(result, activities._UseWhisper)
    assert told == []


def test_a_broken_punctuation_model_fails_as_cohere_transcribe_2(monkeypatch) -> None:
    @asynccontextmanager
    async def turn(_swap: Any) -> Any:
        yield

    class Models:
        engines = SimpleNamespace(cohere_transcribe_2=turn)
        cohere_transcribe_2 = SimpleNamespace(transcribe=lambda *_a, **_kw: ([[]], 1.0))

        @property
        def punctuation(self) -> Any:
            raise RuntimeError("out of memory")

    async def blocking(fn: Any, _detail: str) -> Any:
        return fn()

    monkeypatch.setattr(speech, "blocking", blocking)
    with pytest.raises(CohereTranscribe2Error, match="out of memory"):
        asyncio.run(
            speech.run_cohere_transcribe_2(cast(Any, Models()), Path("a.wav"), "en", [(0, 1)])
        )


def test_no_room_for_cohere_transcribe_2_fails_as_cohere_transcribe_2(monkeypatch) -> None:
    async def blocking(run: Any, _detail: str) -> Any:
        return run()

    monkeypatch.setattr(speech, "blocking", blocking)

    def unload_model(**_kw: Any) -> None:
        raise RuntimeError("host out of memory")

    whisper = SimpleNamespace(model_is_loaded=True, unload_model=unload_model)
    engines = EngineResidency(whisper, cast(Any, None), keep_both=False)
    models = SimpleNamespace(engines=engines)
    with pytest.raises(CohereTranscribe2Error, match="host out of memory"):
        asyncio.run(speech.run_cohere_transcribe_2(cast(Any, models), Path("a.wav"), "en"))


def test_the_words_before_each_cleanup_are_recorded(monkeypatch) -> None:
    @asynccontextmanager
    async def turn(_swap: Any) -> Any:
        yield

    text = "I'm. In the the Galatians 3 28 in Rome."
    words = [{"word": w, "start": i, "end": i + 1} for i, w in enumerate(text.split())]
    models = SimpleNamespace(
        engines=SimpleNamespace(cohere_transcribe_2=turn),
        cohere_transcribe_2=SimpleNamespace(transcribe=lambda *_a, **_kw: ([words], 1.0)),
        punctuation=lambda bare: [0.0] * len(bare),
    )

    async def blocking(run: Any, _detail: str) -> Any:
        return run()

    monkeypatch.setattr(speech, "blocking", blocking)
    steps: dict[str, list[str]] = {}
    [out], _, holes_filled = asyncio.run(
        speech.run_cohere_transcribe_2(cast(Any, models), Path("a.wav"), "en", steps=steps)
    )
    assert {step: " ".join(said) for step, said in steps.items()} == {
        "recognized": text,
        "stumbles": "I'm. In the Galatians 3 28 in Rome.",
        "breaks": "I'm in the Galatians 3 28 in Rome.",
    }
    assert " ".join(w["word"] for w in out) == "I'm in the Galatians 3:28 in Rome."
    # "a.wav" can't be read, so the transcript is used with its holes.
    assert not holes_filled


@pytest.mark.parametrize("outcome", ["whisper", "cohere", "left out"])
def test_the_whole_activity_finishes_with_either_engine(monkeypatch, tmp_path, outcome) -> None:
    segment = {
        "start": 0.0,
        "end": 1.0,
        "text": " Amen",
        "words": [{"word": " Amen", "start": 0.0, "end": 1.0, "probability": 1.0}],
    }
    given: list[str | None] = []

    async def recognize(*_args: Any, **_kw: Any) -> Any:
        if outcome == "whisper":
            return activities._UseWhisper("it looped")
        if outcome == "left out":
            return activities._LeftOut("it is in es")
        return activities._Recognized([segment], "en", {"recognizeSeconds": 1.0}, 100.0)

    async def whisper(*_args: Any, language: str | None, **_kw: Any) -> Any:
        given.append(language)
        return activities._WhisperResult([segment], "sv", 1.0, 1.0)

    async def read_audio(_wav: Any) -> list[float]:
        return [0.0] * activities.SAMPLE_RATE

    updates: list[dict[str, Any]] = []
    uploaded: list[str] = []

    async def update(_id: str, values: dict[str, Any]) -> None:
        updates.append(values)

    class S3:
        def download_file(self, _bucket: str, _key: str, path: str) -> None:
            Path(path).write_bytes(b"media")

        def upload_file(self, _path: str, _bucket: str, key: str, **_kw: Any) -> None:
            uploaded.append(key)

    @asynccontextmanager
    async def loaded(_run: Any):
        yield

    models = SimpleNamespace(
        engines=SimpleNamespace(whisper=loaded),
        diarizer=SimpleNamespace(diarize=lambda _audio, segments: (["SPEAKER_00"], {})),
        sat=None,
        whisper_model="large-v2",
    )
    monkeypatch.setenv("TRANSCRIBE_WORKING_DIRECTORY", str(tmp_path))
    for name, fake in {
        "read_bucket_config": lambda *_: SimpleNamespace(bucket="bucket"),
        "get_s3_client": lambda _config: S3(),
        "get_model_manager": lambda: models,
        "update_upload_record": update,
        "convert_to_wav": lambda *_: None,
        "read_audio": read_audio,
        "_recognize_with_cohere_transcribe_2": recognize,
        "_recognize_with_whisper": whisper,
        "process_speaker_segments": lambda segments, *_args, **_kw: segments,
    }.items():
        monkeypatch.setattr(activities, name, fake)

    result = asyncio.run(ActivityEnvironment().run(activities.transcribe, "upload", "key", "test"))

    if outcome == "left out":
        assert result == {"leftOut": "it is in es"}
        assert uploaded == [], "the upload keeps its transcript"
        assert not any(u.get("transcribingFinishedAt") for u in updates)
        assert updates[-1] == {"transcribingStartedAt": None, "transcribingProgress": 1.0}
    elif outcome == "whisper":
        assert given == [None], "Whisper detects the language itself"
        assert (result["engine"], result["language"]) == ("whisper", "sv")
        assert (result["whisperReason"], result["words"]) == ("it looped", 1)
        assert result["timings"]["totalSeconds"] < 100
    else:
        assert (result["engine"], result["language"]) == ("cohere-transcribe-2.0", "en")
        assert result["timings"]["totalSeconds"] >= 100
