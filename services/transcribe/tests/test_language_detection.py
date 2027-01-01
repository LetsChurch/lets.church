"""The language Transcribe 2 is told, and when Whisper detects it instead.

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
from src.gpu_turn import GpuTurn, GpuTurns, WorkerStoppingError  # noqa: E402
from src.language import ClipLanguage  # noqa: E402
from src.residency import EngineResidency

CLIPS = [ClipLanguage(0.0, 30.0, "de", 0.6, 50, 40, "Utan Jakob folde")]


def a_turn() -> GpuTurn:
    return GpuTurns().turn(lambda _detail: None, lambda _line: None, asyncio.Event().wait)


@pytest.fixture
def recognize(monkeypatch: pytest.MonkeyPatch):
    told: list[str] = []

    async def no_words(*_args: Any) -> None:
        return None

    def run(
        detected: str | None,
        *,
        fails: bool | Exception = False,
        language: str | None = None,
        detect: Any = None,
        interpreted: bool = False,
        **forced: Any,
    ) -> tuple[Any, Any]:
        async def detects(*_args: Any) -> speech.HeardLanguage:
            assert language is None, "an editor's language needs no detecting"
            return speech.HeardLanguage(detected, CLIPS, interpreted)

        async def cohere_transcribe_2(_models: Any, _wav: Any, spoken: str, **_kw: Any) -> Any:
            told.append(spoken)
            if fails:
                raise fails if isinstance(fails, Exception) else CohereTranscribe2Error("broken")
            words = [
                {"word": f" word{i}", "start": i / 2, "end": i / 2 + 0.4, "probability": 1.0}
                for i in range(20)
            ]
            return speech.Recognition([words], 1.5, holes_filled=True, loops_checked=True)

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
                a_turn(),
                speech.Saving(),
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


def test_a_stopping_worker_doesnt_send_the_job_to_whisper(recognize) -> None:
    async def stopping(*_args: Any) -> Any:
        raise WorkerStoppingError("the worker is stopping")

    with pytest.raises(WorkerStoppingError):
        recognize(None, detect=stopping)


@pytest.mark.parametrize(("detected", "fails"), [(None, False), ("es", False), ("en", True)])
def test_falling_back_leaves_whisper_to_detect_for_itself(recognize, detected, fails) -> None:
    result, _ = recognize(detected, fails=fails)
    assert isinstance(result, activities._UseWhisper)
    assert result.language_clips == CLIPS


FORCED = {"engine": activities.COHERE_TRANSCRIBE_2}


@pytest.mark.parametrize(
    ("detected", "fails", "reason"),
    [
        (
            None,
            False,
            "not clearly a language Transcribe 2 knows (real words: de 60%)",
        ),
        ("es", UntimedWordsError("30% of words have no time"), "30% of words have no time"),
    ],
)
def test_retranscribing_gives_whisper_what_cohere_transcribe_2_cant_do(
    recognize, detected, fails, reason
) -> None:
    result, _ = recognize(detected, fails=fails, **FORCED)
    assert result == activities._UseWhisper(reason, CLIPS, detected)


def test_whisper_does_an_interpreted_sermon_told_its_in_english(recognize) -> None:
    whisper = activities._UseWhisper(
        "in English and another language by turns, for an interpreter", CLIPS, "en", only_latin=True
    )
    for options in ({}, FORCED, {**FORCED, "languages": ["en"]}):
        assert recognize("en", interpreted=True, **options) == (whisper, [])
    left_out = recognize("en", interpreted=True, **FORCED, languages=["es"])[0]
    assert left_out == activities._LeftOut("it is in en, which this run leaves out")


def test_says_whether_a_language_is_off_or_unsupported(recognize) -> None:
    assert recognize("es")[0].reason == "Transcribe 2 is off for es"
    assert recognize(None, language="sv")[0].reason == "Transcribe 2 doesn't support sv"


def test_retranscribing_tries_languages_that_are_off_for_new_uploads(recognize) -> None:
    result, told = recognize("es", **FORCED)
    assert (result.language, told) == ("es", ["es"])


def test_retranscribing_leaves_out_other_languages(recognize) -> None:
    result, told = recognize("es", **FORCED, languages=["en"])
    assert result == activities._LeftOut("it is in es, which this run leaves out")
    assert told == []
    assert isinstance(
        recognize(None, language="sv", **FORCED, languages=["en"])[0], activities._LeftOut
    )
    assert recognize("en", **FORCED, languages=["en"])[0].language == "en"
    assert isinstance(recognize(None, **FORCED, languages=["en"])[0], activities._UseWhisper)


def test_retranscribing_fails_when_the_model_does(recognize) -> None:
    with pytest.raises(CohereTranscribe2Error):
        recognize("en", fails=True, **FORCED)


def test_a_broken_detector_falls_back_to_whisper(recognize) -> None:
    async def broken(*_args: Any) -> Any:
        raise RuntimeError("out of memory")

    result, told = recognize("en", detect=broken)
    assert isinstance(result, activities._UseWhisper)
    assert told == []


def test_the_language_comes_from_clips_across_the_recording(monkeypatch) -> None:
    pytest.importorskip("wordfreq")
    logged: list[str] = []
    logger = SimpleNamespace(info=logged.append)
    monkeypatch.setattr(speech, "activity", SimpleNamespace(logger=logger))

    @asynccontextmanager
    async def turn(_swap: Any) -> Any:
        yield

    text = "And we know that for those who love God all things work together for good."
    asked: list[Any] = []

    def transcribe(_wav: Any, language: str | None, _window: float, clips: Any, **_kw: Any) -> Any:
        asked.append((language, clips))
        said = [{"word": w, "start": 0.0, "end": 1.0} for w in text.split()]
        return [said for _ in clips], 1.0

    models = SimpleNamespace(
        engines=SimpleNamespace(cohere_transcribe_2=turn),
        cohere_transcribe_2=SimpleNamespace(transcribe=transcribe),
    )

    async def blocking(run: Any, _detail: str) -> Any:
        return run()

    monkeypatch.setattr(speech, "blocking", blocking)
    monkeypatch.setattr(speech, "speech_in", lambda _audio: [(0.0, 100.0)])
    audio = [0.0] * 100 * speech.SAMPLE_RATE
    detect = speech.detect_language(cast(Any, models), Path("a.wav"), audio, a_turn())
    language, clips, _ = asyncio.run(detect)
    assert language == "en"
    [(told, spans)] = asked
    assert told is None
    assert [(c.start, c.end) for c in clips] == spans
    assert len(spans) == 4
    assert text in logged[0]
    assert "en 100% of 15 words" in logged[0]
    assert logged[-1] == "language check: en (1.0s)"

    asked.clear()
    monkeypatch.setattr(speech, "speech_in", lambda _audio: [])
    detect = speech.detect_language(cast(Any, models), Path("a.wav"), audio, a_turn())
    assert asyncio.run(detect) == (None, [], False)
    assert asked == []


def heard_in(monkeypatch, untold: str, told: str) -> tuple[speech.HeardLanguage, list[Any], str]:
    pytest.importorskip("wordfreq")
    logged: list[str] = []
    asked: list[Any] = []

    async def recognized(_models: Any, _wav: Any, language: Any, spans: Any, **options: Any) -> Any:
        asked.append((language, options))
        text = untold if language is None else told
        said = [{"word": w, "start": 0.0, "end": 1.0} for w in text.split()]
        return speech.Recognition([said for _ in spans], 1.0, False, False)

    async def blocking(run: Any, _detail: str) -> Any:
        return run()

    logger = SimpleNamespace(info=logged.append)
    monkeypatch.setattr(speech, "activity", SimpleNamespace(logger=logger))
    monkeypatch.setattr(speech, "run_cohere_transcribe_2", recognized)
    monkeypatch.setattr(speech, "blocking", blocking)
    monkeypatch.setattr(speech, "speech_in", lambda _audio: [(0.0, 600.0)])
    audio = [0.0] * 600 * speech.SAMPLE_RATE
    heard = asyncio.run(speech.detect_language(cast(Any, None), Path("a.wav"), audio, a_turn()))
    return heard, asked, "\n".join(logged)


def test_one_clip_with_a_chinese_interpreter_is_enough(monkeypatch) -> None:
    pytest.importorskip("wordfreq")
    english = "And we know that all things work together for good to them that love God."

    def heard(*clips: str) -> speech.HeardLanguage:
        async def recognized(_models: Any, _wav: Any, language: Any, *_: Any, **_kw: Any) -> Any:
            assert language is None
            said = [[{"word": w, "start": 0.0, "end": 1.0} for w in c.split()] for c in clips]
            return speech.Recognition(said, 1.0, False, False)

        async def blocking(run: Any, _detail: str) -> Any:
            return run()

        logger = SimpleNamespace(info=lambda *_: None)
        monkeypatch.setattr(speech, "activity", SimpleNamespace(logger=logger))
        monkeypatch.setattr(speech, "run_cohere_transcribe_2", recognized)
        monkeypatch.setattr(speech, "blocking", blocking)
        monkeypatch.setattr(speech, "speech_in", lambda _audio: [(0.0, 120.0 * len(clips) - 95)])
        audio = [0.0] * 600 * speech.SAMPLE_RATE
        return asyncio.run(speech.detect_language(cast(Any, None), Path("a.wav"), audio, a_turn()))

    chinese = "我们晓得万事都互相效力,叫爱神的人得益处"
    # The model can also put a space after every character.
    for said in (f"{chinese}。 {english}", chinese, " ".join(chinese), f"{chinese}の"):
        assert heard(english, english, said, english, english)[::2] == ("en", True)
    for said in (
        "嗯",
        "哈利路亚 " * 5,
        "初めに、神は天地創造の業をなされた。人は神に似せて造られた。",
        "太初有道道與神同在 태초에 말씀이 계시니라",
    ):
        clip = f"{said} {english}"
        assert heard(english, english, clip, english, english)[::2] == ("en", False)
    # Too little to say anything about a whole recording.
    assert heard(f"{chinese}{f' {english}' * 12}")[::2] == ("en", False)


GERMAN = "Und wir wissen, dass denen, die Gott lieben, alle Dinge zum Besten dienen."


def test_an_interpreted_sermon_is_in_english(monkeypatch) -> None:
    both = f"And we know that all things work together for good. {GERMAN}"
    heard, asked, logged = heard_in(monkeypatch, GERMAN, both)
    assert (heard.language, heard.interpreted) == ("en", True)
    assert [clip.record()["toldEnglish"] for clip in heard.clips] == [both] * 5
    # Cleaned up, the words would lose sentence ends that this needs.
    assert asked == [(None, {}), ("en", {"as_written": True})]
    assert "interpreter check: 45-75s told English: 43% English, 100% real words" in logged
    assert "interpreter check: English, interpreted (1.0s)" in logged


def test_a_sermon_in_one_other_language_is_not_interpreted(monkeypatch) -> None:
    heard, _, logged = heard_in(monkeypatch, GERMAN, GERMAN)
    assert (heard.language, heard.interpreted) == ("de", False)
    assert logged.endswith("interpreter check: no (1.0s)")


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
    [out], _, holes_filled, loops_checked, _ = asyncio.run(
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
    assert loops_checked


@pytest.mark.parametrize("whisper_fails", [False, True])
def test_whisper_does_the_part_where_the_model_is_stuck(monkeypatch, whisper_fails) -> None:
    on_gpu: list[str] = []

    def turn(engine: str) -> Any:
        @asynccontextmanager
        async def held(_swap: Any) -> Any:
            on_gpu.append(engine)
            yield
            on_gpu.append(f"/{engine}")

        return held

    before = [f"word{i}" for i in range(300)]
    texts = [*before, *["no,"] * 10, "Amen."]
    words = [{"word": w, "start": float(i), "end": i + 1.0} for i, w in enumerate(texts)]
    models = SimpleNamespace(
        engines=SimpleNamespace(cohere_transcribe_2=turn("cohere"), whisper=turn("whisper")),
        cohere_transcribe_2=SimpleNamespace(transcribe=lambda *_a, **_kw: ([words], 1.0)),
        punctuation=lambda bare: [1.0] * len(bare),
    )
    clips: list[int] = []

    def hear(_models: Any, clip: Any, language: str) -> list[dict[str, Any]]:
        if whisper_fails:
            raise RuntimeError("out of memory")
        clips.append(len(clip) // speech.SAMPLE_RATE)
        # Timed from the start of the clip, 2 seconds before the loop.
        return [{"word": "Podemos", "start": 3.0, "end": 4.0, "probability": 0.9}]

    async def blocking(run: Any, _detail: str) -> Any:
        return run()

    monkeypatch.setattr(speech, "blocking", blocking)
    monkeypatch.setattr(speech, "load_audio", lambda _wav: [0.0] * 311 * speech.SAMPLE_RATE)
    monkeypatch.setattr(speech, "hear_with_whisper", hear)
    monkeypatch.setattr(speech, "speech_in", lambda _clip: [(2.0, 4.0)])
    out = asyncio.run(speech.run_cohere_transcribe_2(cast(Any, models), Path("a.wav"), "es"))
    assert on_gpu == [
        "cohere",
        "/cohere",
        "whisper",
        *([] if whisper_fails else ["/whisper"]),
        "cohere",
        "/cohere",
    ]
    assert out.loops_checked is not whisper_fails
    said = out.results[0][300:]
    if whisper_fails:
        assert said == words[300:]
    else:
        assert clips == [13]
        assert said == [{"word": "Podemos", "start": 301.0, "end": 302.0}, words[-1]]


@pytest.mark.parametrize(("sung", "asks_whisper"), [(10, True), (100, False)])
def test_the_words_stay_when_the_models_cannot_be_swapped_back(
    monkeypatch, sung, asks_whisper
) -> None:
    turns: list[str] = []

    @asynccontextmanager
    async def cohere(_swap: Any) -> Any:
        if turns:
            turns.append("cohere again")
            raise RuntimeError("out of memory")
        turns.append("cohere")
        yield

    @asynccontextmanager
    async def whisper(_swap: Any) -> Any:
        turns.append("whisper")
        yield

    texts = [*(f"word{i}" for i in range(300)), *["no,"] * sung, "Amen."]
    words = [{"word": w, "start": float(i), "end": i + 1.0} for i, w in enumerate(texts)]
    models = SimpleNamespace(
        engines=SimpleNamespace(cohere_transcribe_2=cohere, whisper=whisper),
        cohere_transcribe_2=SimpleNamespace(transcribe=lambda *_a, **_kw: ([words], 1.0)),
        punctuation=lambda bare: [1.0] * len(bare),
    )

    async def blocking(run: Any, _detail: str) -> Any:
        return run()

    monkeypatch.setattr(speech, "blocking", blocking)
    monkeypatch.setattr(speech, "redo_loops", lambda _m, _wav, _lang, found: (found, 1.0))
    out = asyncio.run(speech.run_cohere_transcribe_2(cast(Any, models), Path("a.wav"), "es"))
    assert out.results == [words]
    assert not out.holes_filled
    assert ("cohere again" in turns) is asks_whisper
    # With this many, the caller has Whisper do the whole recording.
    assert ("whisper" in turns) is asks_whisper
    assert out.loops_checked is asks_whisper


@pytest.mark.parametrize(
    ("likely", "expected"),
    [
        # Which is the likelier changes with a second more or less of the clip.
        ([("en", 0.55), ("es", 0.42)], "es"),
        ([("es", 0.67), ("en", 0.3)], "es"),
        ([("en", 0.9), ("es", 0.05)], "en"),
        ([("cy", 0.48), ("en", 0.3), ("es", 0.05)], "en"),
    ],
)
def test_whisper_is_told_the_second_language(likely, expected) -> None:
    whisper = SimpleNamespace(
        supported_languages=["en", "es", "cy"],
        detect_language=lambda _clip: (*likely[0], likely),
    )
    models = cast(Any, SimpleNamespace(whisper=whisper))
    assert speech.language_of_loop(models, [], "en") == expected
    # Told Spanish, it writes any English as it is.
    assert speech.language_of_loop(models, [], "es") == "es"
    whisper.supported_languages = ["en"]
    assert speech.language_of_loop(models, [], "en") == "en"


def test_um_stays_in_the_words_of_another_language(monkeypatch) -> None:
    texts = ["God", "um,", "has", *["no,"] * 10, "Amen."]
    words = [{"word": w, "start": float(i), "end": i + 1.0} for i, w in enumerate(texts)]
    clip = [0.0] * 20 * speech.SAMPLE_RATE
    monkeypatch.setattr(speech, "load_audio", lambda _wav: clip)
    monkeypatch.setattr(speech, "speech_in", lambda _clip: [])
    monkeypatch.setattr(speech, "language_of_loop", lambda *_a: "pt")
    heard = ["Deus", "tem", "um", "plano"]
    monkeypatch.setattr(
        speech,
        "hear_with_whisper",
        lambda *_a: [
            {"word": w, "start": 3.0 + i, "end": 4.0 + i, "probability": 1.0}
            for i, w in enumerate(heard)
        ],
    )
    found, _ = speech.redo_loops(cast(Any, None), Path("a.wav"), "en", words)
    assert [w["word"] for w in speech.drop_stumbles(found)] == ["God", "has", *heard, "Amen."]


@pytest.mark.parametrize(
    ("again", "expected"),
    [
        ("my great, great grandfather was a scoundrel but he was one millionth of me", None),
        # A chorus: the second answer to it is no better.
        ("Thank you.", ["great,"] * 40),
    ],
)
def test_whisper_listens_again_when_it_is_stuck_too(monkeypatch, again, expected) -> None:
    texts = ["because", *["great,"] * 40, "Amen."]
    words = [{"word": w, "start": i / 4, "end": (i + 1) / 4} for i, w in enumerate(texts)]
    monkeypatch.setattr(speech, "load_audio", lambda _wav: [0.0] * 11 * speech.SAMPLE_RATE)
    monkeypatch.setattr(speech, "speech_in", lambda _clip: [(0.0, 5.0)])
    monkeypatch.setattr(speech, "language_of_loop", lambda *_a: "en")
    tries = []

    def hear(*_a: Any, retry: bool = False) -> list[dict[str, Any]]:
        tries.append(retry)
        # From the start of the loop, a quarter of a second into the clip.
        heard = again.split() if retry else ["great,"] * 40
        each = 10 / len(heard)
        return [
            {"word": w, "start": 0.25 + i * each, "end": 0.25 + (i + 1) * each}
            for i, w in enumerate(heard)
        ]

    monkeypatch.setattr(speech, "hear_with_whisper", hear)
    found, _ = speech.redo_loops(cast(Any, None), Path("a.wav"), "en", words)
    assert tries == [False, True]
    assert [w["word"] for w in found] == ["because", *(expected or again.split()), "Amen."]


def test_a_run_of_marks_does_not_keep_a_hole_open(monkeypatch) -> None:
    clip = [0.0] * 30 * speech.SAMPLE_RATE
    monkeypatch.setattr(speech, "load_audio", lambda _wav: clip)
    monkeypatch.setattr(speech, "speech_in", lambda _clip: [(0.0, 30.0)])
    words = [{"word": "Before", "start": 0.0, "end": 1.0}]
    words.append({"word": "after", "start": 29.0, "end": 30.0})
    found = [
        {"word": w, "start": 5.0 + i, "end": 6.0 + i}
        for i, w in enumerate(["the", "Lord,,,,,,,,", "is", "good."])
    ]
    model = SimpleNamespace(transcribe=lambda *_a, **_kw: ([found], 1.0))
    models = cast(Any, SimpleNamespace(cohere_transcribe_2=model))
    filled, _ = speech.fill_holes(models, Path("a.wav"), "en", words)
    assert [w["word"] for w in filled] == ["Before", "the", "Lord,", "is", "good.", "after"]


def test_a_verse_reference_from_whisper_is_one_word() -> None:
    transcribe = pytest.importorskip("faster_whisper.transcribe")
    texts = [" Galatians", " 3", ":28", " to", " a", " co", "-worker."]
    segment = transcribe.Segment(
        *(1, 0, 0.0, 7.0, "", [], 0.0, 1.0, 0.0),
        words=[transcribe.Word(float(i), i + 1.0, w, 0.9) for i, w in enumerate(texts)],
        temperature=0.0,
    )
    whisper = SimpleNamespace(
        supported_languages=["en"],
        transcribe=lambda *_a, **_kw: ([segment], SimpleNamespace(language="en")),
    )
    models = cast(Any, SimpleNamespace(whisper=whisper, align=None))
    found = speech.hear_with_whisper(models, [], "en")
    assert [(w["word"], w["start"], w["end"]) for w in found] == [
        ("Galatians", 0, 1),
        ("3:28", 1, 3),
        ("to", 3, 4),
        ("a", 4, 5),
        ("co-worker.", 5, 7),
    ]


def test_all_of_a_long_loop_is_listened_to_for_its_language() -> None:
    def detect_language(clip: list[int]) -> tuple[str, float, list[tuple[str, float]]]:
        # Spanish from 60 seconds on.
        assert len(clip) == 30 * speech.SAMPLE_RATE
        likely = [("es", 0.8), ("en", 0.1)] if clip[-1] else [("en", 0.9), ("es", 0.05)]
        return (*likely[0], likely)

    whisper = SimpleNamespace(supported_languages=["en", "es"], detect_language=detect_language)
    clip = [0] * 60 * speech.SAMPLE_RATE + [1] * 5 * speech.SAMPLE_RATE
    assert speech.language_of_loop(cast(Any, SimpleNamespace(whisper=whisper)), clip, "en") == "es"


@pytest.mark.parametrize("outcome", ["whisper", "cohere", "left out", "whisper leaves out"])
def test_the_whole_activity_finishes_with_either_engine(monkeypatch, tmp_path, outcome) -> None:
    segment = {
        "start": 0.0,
        "end": 1.0,
        "text": " Amen",
        "words": [{"word": " Amen", "start": 0.0, "end": 1.0, "probability": 1.0}],
    }
    given: list[Any] = []

    async def recognize(*_args: Any, **_kw: Any) -> Any:
        if outcome.startswith("whisper"):
            return activities._UseWhisper("it looped", CLIPS, "sv")
        if outcome == "left out":
            return activities._LeftOut("it is in es")
        return activities._Recognized([segment], "en", {"recognizeSeconds": 1.0}, 100.0)

    async def whisper(
        *_args: Any, language: str | None, language_clips: Any, languages: Any, only_latin: bool
    ) -> Any:
        assert not only_latin
        given.append((language, language_clips))
        if languages is not None and "sv" not in languages:
            return activities._LeftOut("it is in sv")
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
        gpu=GpuTurns(),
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

    run = {"languages": ["en"]} if outcome == "whisper leaves out" else None
    result = asyncio.run(
        ActivityEnvironment().run(activities.transcribe, "upload", "key", "test", None, None, run)
    )

    if outcome.endswith(("left out", "leaves out")):
        why = "it is in es" if outcome == "left out" else "it is in sv. Whisper heard it: it looped"
        assert result == {"leftOut": why}
        assert uploaded == [], "the upload keeps its transcript"
        assert not any(u.get("transcribingFinishedAt") for u in updates)
        assert updates[-1] == {"transcribingStartedAt": None, "transcribingProgress": 1.0}
    elif outcome == "whisper":
        assert given == [("sv", CLIPS)], "Whisper is told what was clear"
        assert (result["engine"], result["language"]) == ("whisper", "sv")
        assert (result["whisperReason"], result["words"]) == ("it looped", 1)
        assert result["timings"]["totalSeconds"] < 100
    else:
        assert (result["engine"], result["language"]) == ("cohere-transcribe-2.0", "en")
        assert result["timings"]["totalSeconds"] >= 100


def test_whisper_stops_at_a_language_the_run_leaves_out(monkeypatch, tmp_path) -> None:
    logger = SimpleNamespace(info=lambda *_: None)
    monkeypatch.setattr(
        activities, "activity", SimpleNamespace(logger=logger, heartbeat=lambda *_: None)
    )

    def transcribing() -> Any:
        raise AssertionError("transcribed it anyway")
        yield

    info = SimpleNamespace(language="cy", language_probability=0.9)
    whisper = SimpleNamespace(transcribe=lambda *_a, **_kw: (transcribing(), info))
    result = asyncio.run(
        activities._recognize_with_whisper(
            cast(Any, SimpleNamespace(whisper=whisper)),
            Path("a.wav"),
            [],
            (None, "bucket"),
            "key",
            activities.ThrottledProgressUpdater("upload"),
            tmp_path,
            speech.Saving(),
            language=None,
            language_clips=[],
            languages=["en"],
        )
    )
    assert result == activities._LeftOut("it is in cy, which this run leaves out")


@pytest.mark.parametrize(
    ("languages", "more"), [(None, ""), (["en", "sv"], "; left out unless Whisper hears en or sv")]
)
def test_a_dry_run_says_when_whisper_decides(monkeypatch, tmp_path, languages, more) -> None:
    async def nothing(*_args: Any) -> Any:
        return None

    async def unclear(*_args: Any) -> Any:
        return speech.HeardLanguage(None, CLIPS)

    for name, fake in {
        "_ingest": lambda _location: (None, "bucket"),
        "get_model_manager": lambda: SimpleNamespace(gpu=GpuTurns()),
        "load_words_record": nothing,
        "fetch_wav": nothing,
        "read_audio": nothing,
        "detect_language": unclear,
    }.items():
        monkeypatch.setattr(activities, name, fake)
    monkeypatch.setenv("TRANSCRIBE_WORKING_DIRECTORY", str(tmp_path))
    result = asyncio.run(
        ActivityEnvironment().run(
            activities.retranscribe_words, "upload", "key", "test", None, languages
        )
    )
    assert result == {
        "language": None,
        "skipped": f"not clearly a language Transcribe 2 knows (real words: de 60%){more}",
        "useWhisper": True,
    }

    async def interpreted(*_args: Any) -> Any:
        return speech.HeardLanguage("en", CLIPS, interpreted=True)

    monkeypatch.setattr(activities, "detect_language", interpreted)
    result = asyncio.run(
        ActivityEnvironment().run(
            activities.retranscribe_words, "upload", "key", "test", None, languages
        )
    )
    assert result == {
        "language": "en",
        "skipped": "in English and another language by turns, for an interpreter",
        "useWhisper": True,
    }


@pytest.fixture
def keep(monkeypatch: pytest.MonkeyPatch):
    said = [f"word{i}" for i in range(40)] + ["stuck"] * 13
    words = [{"word": w, "start": i, "end": i + 1} for i, w in enumerate(said)]
    stored: list[Any] = []

    async def store(*args: Any, **_kw: Any) -> None:
        stored.append(args[3])

    logger = SimpleNamespace(warning=lambda *_: None, exception=lambda *_: None)
    monkeypatch.setattr(activities, "activity", SimpleNamespace(logger=logger))
    monkeypatch.setattr(activities, "store_words_record", store)
    monkeypatch.setattr(activities, "gpu_name", lambda: "gpu")

    def run(
        whisper: int = 4,
        *,
        fails: bool = False,
        loops_checked: bool = True,
        forced: bool = False,
        left: int = 1,
        stuck: int = 13,
        rejected_finished: bool = False,
    ) -> tuple[Any, list[Any]]:
        async def finish(*args: Any, **_kw: Any) -> Any:
            if fails:
                raise CohereTranscribe2Error("broken")
            return speech.Recognition([args[3][0][: 40 + left]], args[4] + 1, True, loops_checked)

        monkeypatch.setattr(activities, "finish_words", finish)
        rejected = activities._UseWhisper(
            "20% of words are a repeating loop",
            CLIPS,
            "en",
            rejected=words[: 40 + stuck],
            rejected_seconds=2.0,
            rejected_finished=rejected_finished,
        )
        kept = asyncio.run(
            activities._keep_over_whisper(
                cast(Any, None),
                Path("a.wav"),
                [0.0] * 16000 * 60,
                (None, "bucket"),
                "key",
                rejected,
                [{"words": words[:whisper]}],
                speech.Saving(),
                detected=True,
                forced=forced,
            )
        )
        return kept, stored

    return run


def test_words_rejected_for_a_loop_are_kept_when_whisper_misses_the_rest(keep) -> None:
    kept, stored = keep()
    assert kept.language == "en"
    assert kept.timings == {"recognizeSeconds": 3.0, "gpu": "gpu"}
    assert sum(len(s["words"]) for s in kept.segments) == 41
    assert [len(words) for words in stored] == [41]


def test_whispers_words_are_used_when_it_heard_the_recording(keep) -> None:
    assert keep(30) == (None, [])


def test_words_still_stuck_on_a_second_listen_arent_kept(keep) -> None:
    assert keep(left=12)[0]
    assert keep(left=13)[0] is None


def test_words_that_were_already_finished_are_used_as_they_are(keep) -> None:
    assert keep(rejected_finished=True)[0] is None
    kept, stored = keep(rejected_finished=True, stuck=12, fails=True)
    assert sum(len(s["words"]) for s in kept.segments) == 52
    assert kept.reused_seconds == 2.0
    assert stored == []


@pytest.mark.parametrize("failure", [{"fails": True}, {"loops_checked": False}])
def test_words_with_their_loops_still_in_arent_kept(keep, failure) -> None:
    assert keep(**failure) == (None, [])
    # A retranscription tries again later instead.
    with pytest.raises(CohereTranscribe2Error):
        keep(**failure, forced=True)
