"""Every word and mark of Transcribe 2's text survives the aligner."""

from __future__ import annotations

from cohere_transcribe_2.words import place_unaligned


def output(text: str, chunks: list[str], unaligned: tuple[tuple[int, str], ...] = ()):
    return {
        "text": text,
        "chunks": [{"text": w, "timestamp": (i, i + 0.5)} for i, w in enumerate(chunks)],
        "unaligned_words": [{"index": i, "text": w} for i, w in unaligned],
    }


def words(*args) -> list[str]:
    return [w["word"] for w in place_unaligned(output(*args), 10.0)]


def test_keeps_marks_the_aligner_leaves_out():
    assert words("Q & A with 5 % off.", ["Q", "A", "with", "5", "off."]) == [
        "Q",
        "&",
        "A",
        "with",
        "5",
        "%",
        "off.",
    ]
    assert words("Comment ? Bien !", ["Comment", "Bien"]) == ["Comment", "?", "Bien", "!"]
    assert words("« Dieu » dit-il", ["Dieu", "dit-il"]) == ["«", "Dieu", "»", "dit-il"]


def test_languages_without_spaces():
    assert words("神は愛。アーメン", ["神", "は", "愛", "アーメン"]) == [
        "神",
        "は",
        "愛",
        "。",
        "アーメン",
    ]


def test_spreads_untimed_words_between_their_neighbors():
    got = place_unaligned(output("a b — c d", ["a", "d"], ((1, "b"), (2, "c"))), 10.0)
    assert [(w["word"], w["start"], w["end"]) for w in got] == [
        ("a", 0, 0.5),
        ("b", 0.5, 0.75),
        ("—", 0.75, 0.75),
        ("c", 0.75, 1.0),
        ("d", 1, 1.5),
    ]


def test_leaves_words_alone_that_are_not_from_the_text():
    assert words("something else", ["a", "b"]) == ["a", "b"]
    assert words("", []) == []
