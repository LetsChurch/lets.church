"""The language comes from what Transcribe 2 writes, not from what it says it heard."""

from __future__ import annotations

import pytest
from hypothesis import given
from hypothesis import strategies as st

from src.language import (
    CLIP_SECONDS,
    CLIPS,
    ClipLanguage,
    clips_to_check,
    identify_clip,
    language_of,
    mixture_of,
    preached_in_english,
    why_unclear,
    word_frequency,
    words_in,
)

ENGLISH = "And we know that for those who love God all things work together for good"
SPANISH = "Y sabemos que a los que aman a Dios todas las cosas les ayudan a bien"
# Transcribe 2's own, for Swedish and Hebrew.
SWEDISH = "Utan Jakob folde Endo Guts Luften, der war der Samaravikta. Ham wil Hellre"
HEBREW = "ガ ド ル ム オ ド ア ポ ハ ガ ド ル ム オ ド ア ポ"
KOREAN = "아주 조금씩 히브리어 알파벳에 노출될 것이고 결국에는 읽는 법을 배우게 될 것입니다"

WORDS = {
    "en": set(ENGLISH.lower().split()),
    "es": set(SPANISH.lower().split()),
    "de": {"jakob", "luften", "der", "war"},
}


def frequency(word: str, language: str) -> float:
    if language == "ko":
        return word_frequency(word, language)
    return 5.0 if word in WORDS.get(language, ()) else 0.0


def identify(text: str) -> ClipLanguage:
    return identify_clip((0.0, 30.0), text, frequency)


@pytest.mark.parametrize(
    ("text", "language"),
    [(ENGLISH, "en"), (SPANISH, "es"), (KOREAN, "ko"), (ENGLISH.upper(), "en")],
)
def test_real_words_tell_the_language(text, language) -> None:
    clip = identify(text)
    assert (clip.language, clip.real_words, clip.is_clear) == (language, 1.0, True)


@pytest.mark.parametrize("text", [SWEDISH, HEBREW, "", "...", "And we know", "And we know. " * 9])
def test_made_up_or_too_few_words_are_unclear(text) -> None:
    assert not identify(text).is_clear


def test_a_name_or_two_is_fine() -> None:
    assert identify(f"{ENGLISH} Mephibosheth").is_clear
    assert not identify(f"{ENGLISH} Shem Arpachshad Shelah").is_clear


def test_the_language_is_where_the_words_are_common() -> None:
    def shared(_word: str, language: str) -> float:
        return {"en": 5.0, "vi": 3.0}.get(language, 0.0)

    assert identify_clip((0.0, 30.0), ENGLISH, shared).language == "en"


def test_contractions_are_words() -> None:
    assert words_in("Paul\u2019s book hasn't") == ["paul's", "book", "hasn't"]

    def lists(word: str, _language: str) -> float:
        return 5.0 if word in {"paul", "s", "book", "hasn't"} else 0.0

    assert identify_clip((0.0, 30.0), "Paul's book hasn't", lists).real_words == 1.0
    assert identify_clip((0.0, 30.0), "Paul's book hasn", lists).real_words == pytest.approx(2 / 3)


def test_arabic_vowel_marks_do_not_cut_words() -> None:
    marked = "\u0643\u0650\u062a\u064e\u0627\u0640\u0628"
    assert words_in(marked) == ["\u0643\u062a\u0627\u0628"]


def test_accents_match_however_they_are_written() -> None:
    def vietnamese(word: str, language: str) -> float:
        return 5.0 if (word, language) == ("đức", "vi") else 0.0

    decomposed = "\u0111u\u031b\u0301c "
    assert identify_clip((0.0, 30.0), decomposed * 10, vietnamese).language == "vi"


@pytest.mark.parametrize(
    ("texts", "language"),
    [
        ([ENGLISH] * 5, "en"),
        # A noisy stretch.
        ([ENGLISH, ENGLISH, ENGLISH, SWEDISH, ENGLISH], "en"),
        # An interpreter in two of them.
        ([SPANISH, ENGLISH, ENGLISH, SPANISH, ENGLISH], "en"),
        ([SPANISH, ENGLISH, ENGLISH, SWEDISH, ENGLISH], "en"),
        # Three real ones aren't enough: some of what Transcribe 2 makes of Swedish is.
        ([ENGLISH, ENGLISH, ENGLISH, SWEDISH, SWEDISH], None),
        ([ENGLISH, SWEDISH, ENGLISH, ENGLISH], "en"),
        ([ENGLISH, ENGLISH, SWEDISH], None),
        ([ENGLISH, ENGLISH, SWEDISH, SWEDISH, SWEDISH], None),
        ([ENGLISH, ENGLISH, SPANISH, SPANISH, HEBREW], None),
        # Half isn't most.
        ([ENGLISH, SPANISH], None),
        ([ENGLISH], "en"),
        ([], None),
    ],
)
def test_nearly_all_clips_have_to_be_clear(texts, language) -> None:
    assert language_of([identify(text) for text in texts]) == language


def interpreted(*clips: tuple[str, str]) -> bool:
    """From what's written told nothing and told English."""
    return preached_in_english(
        [identify(untold)._replace(told_english=told) for untold, told in clips], frequency
    )


BOTH = f"{ENGLISH}. {SPANISH}."
CHINESE = "我們曉得萬事都互相效力，叫愛神的人得益處。"


def test_an_interpreter_is_heard_beside_the_preacher() -> None:
    assert interpreted(*[(BOTH, BOTH)] * 5)
    # Told nothing, the model can write only the interpreter's language.
    assert interpreted(*[(SPANISH, BOTH)] * 5)
    assert interpreted(*[(SPANISH, BOTH)] * 3, *[(SPANISH, SPANISH)] * 2)
    # Not in most of it: it could be a guest, or a song.
    assert not interpreted(*[(SPANISH, BOTH)] * 2, *[(SPANISH, SPANISH)] * 3)
    assert not interpreted(*[(SPANISH, SPANISH)] * 5)
    assert interpreted(*[(CHINESE, f"{ENGLISH} {CHINESE}")] * 5)
    assert not interpreted(*[(CHINESE, CHINESE)] * 5)


def test_a_language_the_model_does_not_know_is_not_interpreted() -> None:
    # Told English, it makes English of some of it.
    assert not interpreted(*[(SWEDISH, BOTH)] * 5)
    assert not interpreted(*[(SPANISH, f"{ENGLISH}. {SWEDISH}.")] * 5)
    assert not interpreted(*[(SPANISH, BOTH)] * 3, *[(SWEDISH, SWEDISH)] * 2)
    assert interpreted(*[(SPANISH, BOTH)] * 4, (SWEDISH, SWEDISH))
    # Too few words to say anything.
    assert not interpreted(*[("Dios", "God work together for good")] * 5)
    assert not interpreted(*[(SPANISH, "God work together for good")] * 5)
    assert interpreted(*[(SPANISH, BOTH)] * 3)
    assert not interpreted(*[(SPANISH, BOTH)] * 2)
    assert not interpreted()
    # Not asked.
    assert not preached_in_english([identify(BOTH)] * 5, frequency)


def test_a_clip_in_two_languages_is_measured_by_sentence() -> None:
    assert mixture_of(BOTH, frequency) == (15 / 31, 1.0, 27)
    assert mixture_of(SPANISH, frequency)[:2] == (0.0, 1.0)
    # "all" and "for" are English, but too short to say who is speaking.
    assert mixture_of(f"All for. {SPANISH}.", frequency).english == 0.0
    assert mixture_of(f"{SPANISH}؟ {ENGLISH}", frequency) == mixture_of(BOTH, frequency)
    switched = mixture_of(f"{ENGLISH} {KOREAN} {ENGLISH}, {KOREAN}", frequency)
    assert switched[:2] == (pytest.approx(30 / (30 + 2 * len(words_in(KOREAN)))), 1.0)
    # Chinese has no word list, but its characters count, without a period between.
    mixed = mixture_of(f"{CHINESE} {ENGLISH} {CHINESE}", frequency)
    assert mixed.english == pytest.approx(15 / 53)
    assert mixed.real_words == 1.0
    # That's how the model writes Hebrew.
    assert mixture_of("ガドル神ムオド", frequency).real_words == 0.0
    assert mixture_of("", frequency) == (0.0, 0.0, 0)
    assert str(mixture_of(BOTH, frequency)) == "48% English, 100% real words"


def test_says_what_it_heard() -> None:
    clips = [identify(ENGLISH), identify(SWEDISH), identify(HEBREW)]
    assert why_unclear(clips) == (
        "not clearly a language Transcribe 2 knows (real words: en 100%, de 38%, none)"
    )
    assert why_unclear([]) == "no speech to tell its language from"
    assert str(clips[0]) == "0-30s en 100% of 15 words (14 different)"
    assert clips[1].record() == {
        "start": 0.0,
        "end": 30.0,
        "language": "de",
        "realWords": 0.385,
        "words": 13,
        "differentWords": 12,
        "text": SWEDISH,
    }
    assert clips[1]._replace(told_english="").record()["toldEnglish"] == ""


def test_clips_are_spread_over_the_speech_not_the_recording() -> None:
    assert clips_to_check([(0.0, 3000.0)], 3000.0) == [
        (start, start + 30.0) for start in (285.0, 885.0, 1485.0, 2085.0, 2685.0)
    ]
    # An hour of silence before the last ten minutes.
    clips = clips_to_check([(3600.0, 4200.0)], 4200.0)
    assert [start for start, _ in clips] == [3645.0, 3765.0, 3885.0, 4005.0, 4125.0]


def test_a_short_recording_has_fewer_clips() -> None:
    assert clips_to_check([(1.0, 8.0)], 9.5) == [(0.0, 9.5)]
    assert clips_to_check([(0.0, 60.0)], 60.0) == [(0.0, 30.0), (30.0, 60.0)]
    assert clips_to_check([], 600.0) == []


@given(
    st.lists(st.tuples(st.floats(0.1, 500), st.floats(0.1, 500)), min_size=1, max_size=20),
    st.floats(0, 100),
)
def test_clips_stay_inside_the_recording(gaps, tail) -> None:
    speech, at = [], 0.0
    for silence, length in gaps:
        speech.append((at + silence, at + silence + length))
        at = speech[-1][1]
    duration = at + tail
    clips = clips_to_check(speech, duration)
    assert 1 <= len(clips) <= CLIPS
    assert clips == sorted(clips)
    for start, end in clips:
        assert 0 <= start < end <= duration
        # The client takes a longer clip's words to need exact times.
        assert end - start <= CLIP_SECONDS
        assert any(a < end and b > start for a, b in speech)


def test_the_real_word_lists() -> None:
    pytest.importorskip("wordfreq")
    for text, language in [(ENGLISH, "en"), (SPANISH, "es")]:
        clip = identify_clip((0.0, 30.0), text)
        assert (clip.language, clip.is_clear) == (language, True)
    contractions = (
        "The Lord hasn't forgotten us, and we shouldn't forget him. We weren't there when he "
        "died, but he hadn't left us alone, so we mustn't despair and we needn't fear."
    )
    assert identify_clip((0.0, 30.0), contractions).real_words == 1.0
    assert not identify_clip((0.0, 30.0), SWEDISH).is_clear
    assert not identify_clip((0.0, 30.0), HEBREW).is_clear


def test_a_foreign_name_in_chinese_isnt_japanese():
    assert mixture_of("約翰・加爾文是一位牧師。", frequency).real_words == 1


def test_a_clip_half_in_chinese_isnt_clearly_english():
    half = identify_clip(
        (0, 30), f"{ENGLISH} 我們看見他的身份是何等的尊貴。他是神的兒子。", frequency
    )
    assert not half.is_clear
    assert identify_clip((0, 30), ENGLISH, frequency).real_words == 1
    assert half.different_words > 20
    stray = identify_clip((0, 30), f"{ENGLISH} 嗯,嗯,嗯,嗯,嗯,嗯,嗯,嗯", frequency)
    assert stray.words < half.words
