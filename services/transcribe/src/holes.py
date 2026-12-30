"""Fills holes in a Transcribe 2 transcript: speech it skipped in a long pass.

It can leave out a few seconds, such as a phrase quoted in Greek, that it writes
down when it hears them in a short clip. So each hole with enough speech in it is
transcribed again by itself.

In 9 hours of English recordings, 17 of 958 gaps had enough speech in them, and one
was a skipped phrase. The rest were hesitations, which the second pass leaves out
too. With less than PAD_SECONDS around a hole, it can make up sentences in silence.
"""

from __future__ import annotations

import math
import re
from typing import Any

# Shorter ones are pauses and hesitations.
MIN_HOLE_SECONDS = 2.0
MIN_SPEECH_SECONDS = 1.5
PAD_SECONDS = 2.0
# A word or two is a hesitation, or one from the edge of the hole.
MIN_NEW_WORDS = 3
# How far a word may reach past the hole: the two passes time words a little
# differently.
_SLACK_SECONDS = 0.15
# Words this near the hole may be heard again in it.
_NEAR_WORDS = 8

Word = dict[str, Any]
Span = tuple[float, float]


def find_holes(words: list[Word], duration: float) -> list[Span]:
    """The stretches of the audio without words."""
    ends = [0.0, *(w["end"] for w in words)]
    starts = [*(w["start"] for w in words), duration]
    return [
        (end, start)
        for end, start in zip(ends, starts, strict=True)
        if start - end >= MIN_HOLE_SECONDS
    ]


def padded(hole: Span, duration: float) -> Span:
    return max(0.0, hole[0] - PAD_SECONDS), min(duration, hole[1] + PAD_SECONDS)


def speech_seconds(span: Span, speech: list[Span]) -> float:
    start, end = span
    return sum(max(0.0, min(end, b) - max(start, a)) for a, b in speech)


def has_speech(hole: Span, speech: list[Span]) -> bool:
    return speech_seconds(hole, speech) >= MIN_SPEECH_SECONDS


def _bare(word: Word) -> str:
    return re.sub(r"[^\w]+", "", word["word"].lower())


def _overlap(first: list[Word], second: list[Word]) -> int:
    """How many words end `first` and also start `second`."""
    for n in range(min(len(first), len(second), _NEAR_WORDS), 0, -1):
        if [_bare(w) for w in first[-n:]] == [_bare(w) for w in second[:n]]:
            return n
    return 0


def fill_hole(
    words: list[Word],
    hole: Span,
    heard: list[Word],
    min_new_words: int = MIN_NEW_WORDS,
    edge_seconds: float = math.inf,
) -> list[Word]:
    """`words` with those of `heard`, a transcript of the hole and what's around
    it, that belong in the hole. Unchanged when it has too few new ones. Farther
    than `edge_seconds` from an end, the words beside the hole are said again."""
    start, end = hole
    split = next((i for i, w in enumerate(words) if w["start"] >= end), len(words))
    before, after = words[:split], words[split:]
    found = [
        w
        for w in heard
        if w["start"] >= start - _SLACK_SECONDS and w["end"] <= end + _SLACK_SECONDS
        # And not only beside it.
        if w["start"] < end and w["end"] > start
    ]
    # The words on either side, timed into the hole this time.
    if found and found[0]["start"] - start <= edge_seconds:
        found = found[_overlap(before, found) :]
    if found and end - found[-1]["end"] <= edge_seconds:
        found = found[: len(found) - _overlap(found, after)]
    near = {_bare(w) for w in [*before[-_NEAR_WORDS:], *after[:_NEAR_WORDS]]}
    if sum(_bare(w) not in near for w in found) < min_new_words:
        return words
    kept = [{**w, "start": max(start, w["start"]), "end": min(end, w["end"])} for w in found]
    return [*before, *kept, *after]
