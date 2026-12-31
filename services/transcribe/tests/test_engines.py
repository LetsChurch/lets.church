import pytest

from src.engines import (
    MAX_SEGMENT_SECONDS,
    MODEL,
    build_words_record,
    is_better_than_whisper,
    looped_share,
    model_revision,
    parse_languages,
    reusable_words,
    transcript_problem,
    words_to_segments,
)


def say(text: str, start: float = 0.0, pace: float = 0.5):
    return [
        {"word": w, "start": start + i * pace, "end": start + (i + 0.8) * pace}
        for i, w in enumerate(text.split())
    ]


def test_languages_are_off_by_default_and_reject_unsupported_ones():
    assert parse_languages(None) == frozenset()
    assert parse_languages(" en, ES,") == {"en", "es"}
    with pytest.raises(ValueError, match="sv"):
        parse_languages("en,sv")


def test_segments_break_at_sentences_pauses_and_the_cap():
    words = say("Grace to you. And peace") + say("from God", start=10)
    assert [s["text"] for s in words_to_segments(words)] == [
        "Grace to you.",
        "And peace",
        "from God",
    ]
    long = words_to_segments(say(" ".join(["word"] * 100)))
    assert all(s["end"] - s["start"] <= MAX_SEGMENT_SECONDS for s in long)
    assert [w for s in long for w in s["words"]] == say(" ".join(["word"] * 100))
    assert words_to_segments([]) == []


def test_an_untimed_sentence_joins_the_one_before():
    amen = {"word": "Amen.", "start": 1.4, "end": 1.4}
    words = [*say("Thank you Lord."), amen, *say("Now turn with me.", 1.4)]
    segments = words_to_segments(words)
    assert [s["text"] for s in segments] == ["Thank you Lord. Amen.", "Now turn with me."]
    assert [w for s in segments for w in s["words"]] == words


SPEECH = "Paul writes to the saints in Ephesus and tells them how they were made alive with Christ"


def test_accepts_speech_and_the_repetition_of_worship():
    assert transcript_problem(say(SPEECH), "en") is None
    chorus = "holy holy holy Lord God almighty early in the morning our song shall rise to thee "
    assert transcript_problem(say(SPEECH + " " + chorus * 4), "en") is None
    # Psalm 136: the response after every line.
    psalm = " ".join(f"to him who made thing {n} his love endures forever" for n in range(26))
    assert transcript_problem(say(psalm), "en") is None


def test_rejects_loops_other_scripts_and_silence():
    assert "loop" in (transcript_problem(say(SPEECH + " and so" * 20), "en") or "")
    greek_as_korean = say("the word 그리고 우리가 말씀을 읽고 나서")
    assert "script" in (transcript_problem(greek_as_korean, "en") or "")
    assert "Latin" in (transcript_problem(say("kai ho logos en pros ton theon"), "el") or "")
    assert transcript_problem([], "en") == "no words"
    assert transcript_problem(say("... -"), "en") == "no words"


def test_a_quoted_foreign_word_is_fine():
    assert transcript_problem(say(SPEECH + " the word is λόγος"), "en") is None


def test_looped_share_measures_only_the_loop():
    assert looped_share(["a", "b"] * 6) == 1.0
    assert looped_share(["a", "b"] * 5) == 0.0
    assert looped_share([]) == 0.0


def test_words_are_reused_only_when_transcribing_again_would_give_them():
    record = build_words_record(
        say("Amen."),
        "en",
        2.0,
        0.1,
        "RTX 5090",
        detected=True,
        holes_filled=True,
        loops_checked=True,
        language_clips=[{"language": "en", "realWords": 1.0}],
    )
    assert record["languageClips"] == [{"language": "en", "realWords": 1.0}]
    assert reusable_words(record, "en")
    assert reusable_words(record, None)
    assert not reusable_words(record, "es")
    # The small Whisper that used to detect the language got some wrong.
    assert not reusable_words({**record, "languageClips": []}, None)
    assert reusable_words({**record, "languageClips": []}, "en")
    assert not reusable_words({**record, "revision": "older"}, "en")
    assert not reusable_words({**record, "windowSeconds": 60}, "en")
    assert not reusable_words({**record, "holesFilled": False}, "en")
    # From before the loops were checked: only one with a loop has to be done again.
    unchecked = {k: v for k, v in record.items() if k != "loopCheck"}
    assert reusable_words(unchecked, "en")
    looped = {"words": say("no, " * 9)}
    assert not reusable_words({**unchecked, **looped}, "en")
    assert not reusable_words({**record, **looped, "loopCheck": None}, "en")
    # From when a loop stayed if Whisper was stuck on it too.
    assert not reusable_words({**unchecked, **looped, "loopsChecked": True}, "en")
    assert reusable_words({**record, **looped}, "en")
    assert not reusable_words(None, None)
    # From before the check for an interpreter, a sermon in English could be stored in
    # the interpreter's language.
    spanish = {**record, "language": "es"}
    assert not reusable_words(spanish, None)
    assert reusable_words(spanish, "es")
    checked = [{"language": "es", "toldEnglish": "Y Dios"}]
    assert reusable_words({**spanish, "languageClips": checked}, None)
    # Taken for English when only the English words were counted.
    half = [{"language": "en", "text": "He is the Son of God. 他是神的兒子。"}]
    assert not reusable_words({**record, "languageClips": half}, None)
    assert reusable_words(
        {**record, "languageClips": [{"language": "en", "text": "嗯, yes"}]}, None
    )
    # An editor chose it, so it doesn't answer "detect the language".
    chosen = {**record, "languageDetected": False}
    assert reusable_words(chosen, "en")
    assert not reusable_words(chosen, None)


def test_the_model_is_full_unless_dev_asks_for_nano():
    models = MODEL["models"]
    assert model_revision(None) == model_revision("") == models["full"]["revision"]
    assert model_revision("nano") == models["nano"]["revision"]
    with pytest.raises(ValueError, match="full, nano"):
        model_revision("Nano")


LOOPING = " ".join(f"word{i}" for i in range(40)) + " and so" * 8


def test_a_looping_transcript_is_kept_when_whisper_missed_most_of_the_recording() -> None:
    looping = say(LOOPING)
    assert transcript_problem(looping, "en")
    heard = [f"word{i}" for i in range(21)]
    assert is_better_than_whisper(looping, "en", say(" ".join(heard[:19])), 60)
    # The words in a loop don't count, neither here nor in Whisper's.
    assert not is_better_than_whisper(looping, "en", say(" ".join(heard)), 60)
    assert is_better_than_whisper(looping, "en", say(" ".join(heard[:19]) + " thank you" * 200), 60)
    # In an hour, 40 words are more likely made up.
    assert not is_better_than_whisper(looping, "en", [], 3600)


@pytest.mark.parametrize(
    "text",
    [
        "",
        "안녕하세요 반갑습니다 " * 20,
        # Over music or noise, with nobody speaking.
        "I'm going to be here " + "no, " * 6,
        " ".join(f"word{i}" for i in range(40)) + " no," * 150,
    ],
)
def test_nonsense_isnt_kept_however_little_whisper_wrote(text: str) -> None:
    assert not is_better_than_whisper(say(text), "en", [], 60)
