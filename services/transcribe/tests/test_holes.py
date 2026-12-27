from __future__ import annotations

from src.holes import fill_hole, find_holes, has_speech, padded


def _words(text: str, start: float, each: float = 0.5) -> list[dict]:
    return [
        {"word": w, "start": start + i * each, "end": start + (i + 1) * each}
        for i, w in enumerate(text.split())
    ]


def _text(words: list[dict]) -> str:
    return " ".join(w["word"] for w in words)


# "what Paul wrote" ends at 1.5 s and "Exhu ta panta" starts at 6.5 s.
WORDS = [*_words("what Paul wrote.", 0), *_words("Exhu ta panta", 6.5)]
HOLE = (1.5, 6.5)


def test_finds_the_stretches_without_words():
    assert find_holes(WORDS, 9) == [HOLE]
    assert find_holes(WORDS, 12) == [HOLE, (8.0, 12)]
    assert find_holes([], 30) == [(0.0, 30)]
    assert padded(HOLE, 7) == (0.0, 7)


def test_counts_only_the_speech_in_the_hole():
    assert has_speech(HOLE, [(0, 2.5), (5.5, 9)])
    assert not has_speech(HOLE, [(0, 2.0), (6.0, 9)])
    assert not has_speech(HOLE, [])


def test_adds_the_words_it_skipped():
    heard = _words("Paul wrote. Alhemin heis the os hapater, Exhu ta", 0.5)
    filled = fill_hole(WORDS, HOLE, heard)
    assert _text(filled) == "what Paul wrote. Alhemin heis the os hapater, Exhu ta panta"
    assert all(a["end"] <= b["start"] for a, b in zip(filled, filled[1:], strict=False))


def test_leaves_out_a_word_that_is_only_near_the_hole():
    edges = [
        {"word": "uh", "start": 1.37, "end": 1.48},
        *_words("Alhemin heis hapater", 3),
        {"word": "q", "start": 6.53, "end": 6.6},
    ]
    filled = fill_hole(WORDS, HOLE, edges)
    assert _text(filled) == "what Paul wrote. Alhemin heis hapater Exhu ta panta"


def test_a_word_from_before_the_hole_does_not_hide_a_repeat():
    heard = [
        {"word": "uh", "start": 1.37, "end": 1.48},
        *_words("wrote. alhe heis hapa", 1.52),
    ]
    assert _text(fill_hole(WORDS, HOLE, heard)) == "what Paul wrote. alhe heis hapa Exhu ta panta"


def test_keeps_every_word_when_times_step_back():
    words = [
        {"word": "we", "start": 9, "end": 9.5},
        {"word": "read", "start": 9.5, "end": 10.2},
        {"word": "it", "start": 10.0, "end": 10.1},
        {"word": "Now", "start": 14, "end": 14.4},
    ]
    filled = fill_hole(words, (10.1, 14), _words("alhe heis hapa", 11))
    assert _text(filled) == "we read it alhe heis hapa Now"


def test_leaves_out_the_words_beside_the_hole():
    heard = _words("wrote. Alhemin heis hapater Exhu", 1.5)
    assert _text(fill_hole(WORDS, HOLE, heard)) == (
        "what Paul wrote. Alhemin heis hapater Exhu ta panta"
    )


def test_adds_nothing_for_a_hesitation_or_what_it_has_already():
    for heard in ("", "um, well", "what Paul wrote", "ta panta what Paul Exhu"):
        assert fill_hole(WORDS, HOLE, _words(heard, 2)) == WORDS
