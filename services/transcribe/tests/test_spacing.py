"""Tests for joining words that are written without spaces (src/spacing.py)."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from src.pipeline import iter_whisper_segments
from src.segmentation import end_sentence
from src.spacing import close_up, join_words
from src.vtt import segments_to_plaintext, segments_to_vtt


@pytest.mark.parametrize(
    ("words", "text"),
    [
        (["神", "愛", "世", "人。", "他們"], "神愛世人。他們"),
        (["当", "神", "恢复", "的时候,", "这", "些"], "当神恢复的时候, 这些"),
        (["神", "の", "愛"], "神の愛"),
        (["พระเจ้า", "ทรง", "รัก."], "พระเจ้า ทรง รัก."),
        (["第", "23", "節", "Amen.", "主", "啊"], "第 23 節 Amen. 主啊"),
        (["For", "God", "so", "loved"], "For God so loved"),
        # Korean has spaces.
        (["하나님이", "세상을"], "하나님이 세상을"),
        ([], ""),
    ],
)
def test_joins_words_as_they_are_written(words, text):
    assert join_words(words) == text


def test_line_breaks_stay():
    assert close_up("神 愛\n\n世 人") == "神愛\n\n世人"


@pytest.mark.parametrize(
    ("sentence", "ended"),
    [
        ("他 是 人。", "他 是 人。"),
        ("他 是 人", "他 是 人。"),
        ("他 是 人，", "他 是 人。"),
        ("他 說「來！」", "他 說「來！」"),
        ("यह सीखने का हिस्सा है।", "यह सीखने का हिस्सा है।"),
        ("यह सीखने का हिस्सा है", "यह सीखने का हिस्सा है।"),
        ("هل تؤمن؟", "هل تؤمن؟"),
        ("พระเจ้าทรงรัก", "พระเจ้าทรงรัก."),
        ("ဘုရားသခင်", "ဘုရားသခင်။"),
        ("ဘုရား၊", "ဘုရား။"),
        ("ព្រះទ្រង់", "ព្រះទ្រង់។"),
        ("ព្រះទ្រង់។", "ព្រះទ្រង់។"),
        ("He is risen", "He is risen."),
        ("he writes,", "he writes."),
    ],
)
def test_a_sentence_gets_one_ending(sentence, ended):
    assert end_sentence(sentence) == ended


def test_marathi_ends_with_a_period():
    assert end_sentence("देव प्रेम आहे", "mr") == "देव प्रेम आहे."


def _heard(*words: str) -> list[dict]:
    timed = [
        SimpleNamespace(word=w, start=float(i), end=i + 1.0, probability=0.9)
        for i, w in enumerate(words)
    ]
    segment = SimpleNamespace(start=0.0, end=9.0, text="".join(words), words=timed)
    [out] = iter_whisper_segments([segment])
    return out["words"]


def test_english_words_in_chinese_are_whole():
    words = _heard(" awaiting", " sons", "hip,", " gro", "an", "神", "的")
    assert [w["word"] for w in words] == ["awaiting", "sonship,", "groan", "神", "的"]
    assert (words[1]["start"], words[1]["end"]) == (1.0, 3.0)


def test_thai_words_stay_apart():
    assert [w["word"] for w in _heard("พระ", "เจ้า", "ทรง")] == ["พระ", "เจ้า", "ทรง"]


def test_a_hyphen_still_starts_a_word_of_its_own():
    assert [w["word"] for w in _heard(" co", "-labor", " God's")] == ["co", "-labor", "God's"]


def test_captions_and_downloads_have_no_gaps():
    words = [{"word": w, "start": i, "end": i + 1} for i, w in enumerate(["神", "愛", "人。"])]
    segment = {"start": 0, "end": 3, "text": "神 愛 人。", "words": words}
    assert segments_to_vtt([segment]).split("\n")[3] == "神愛人。"
    assert segments_to_vtt([segment], 2.5).split("\n")[3] == "神愛"
    assert segments_to_plaintext([segment, segment]) == "神愛人。神愛人。"
