"""Finds where a transcript is stuck repeating itself, and replaces it.

Transcribe 2 sometimes loops, on a second language or on noise before a service:
"No," 146 times and then hundreds of commas, over half a minute of a sermon.
People repeat themselves too, in choruses and for effect, so a repeat is only a
reason to listen again, with Whisper, and Whisper's words are used only when it
doesn't hear the repeats.
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Sequence
from difflib import SequenceMatcher
from itertools import pairwise
from typing import Any, NamedTuple

from .holes import MIN_HOLE_SECONDS, MIN_SPEECH_SECONDS, Span, fill_hole, speech_seconds

# A loop repeats a short phrase over and over. Choruses and responsive readings
# repeat too, but seldom this often in a row.
MAX_PHRASE = 8
MIN_REPEATS = 6

# How alike two spellings of a phrase are: "Hallelujah" is 0.78 to "Alleluia" and
# 0.56 to "Hallaloo".
MIN_ALIKE = 0.5
MIN_ALIKE_LETTERS = 5
# Whisper leaves out some of a chorus, but not nearly this many for each it hears.
MAX_LEFT_OUT = 8
# How far into the loop Whisper can time a word that was said beside it.
EDGE_SECONDS = 1.0

# Nobody speaks faster, so with more the times are wrong, and it may have gone on
# until the next word, or for this long. The same goes for marks.
MAX_WORDS_PER_SECOND = 10
MAX_SECONDS_UNTIMED = 30.0

# With fewer for each second of a voice, Whisper missed most of it: for a chorus of
# 11 seconds it wrote only "Thank you."
MIN_WORDS_PER_SECOND = 0.5

# "A trillion, trillion, ..." 24 times is the most we've seen anyone say in a row.
MAX_REAL_REPEATS = 30

# Whisper isn't free to repeat itself in its second answer, so for a chorus that's
# wrong. It takes this many different words to believe it, of all its words and for
# each second: 0.56 and 1.1 where a loop hid 20 seconds of speech, and 0.37 of
# "I'm so sorry. I'm really sorry. ...". And a voice for this much of the loop: 0.38
# there, 0.03 over music.
MIN_NEW_WORDS = 6
MIN_NEW_SHARE = 0.4
MIN_NEW_WORDS_PER_SECOND = 0.8
MIN_VOICE = 0.2

_NON_WORD = re.compile(r"[\W_]+")
# "no,,,,,,,,"
_REPEATED_MARK = re.compile(rf"([^\w\s])\1{{{MIN_REPEATS - 1},}}")

Word = dict[str, Any]


def bare(word: str) -> str:
    return _NON_WORD.sub("", word).lower()


def repeats(tokens: Sequence[str], times: int = MIN_REPEATS) -> list[tuple[int, int, int]]:
    """Where a phrase of up to `MAX_PHRASE` tokens comes at least `times`
    times in a row: the start, the end and the length of the phrase."""
    found = []
    i = 0
    while i < len(tokens):
        longest = (i, i, 0)
        for size in range(1, MAX_PHRASE + 1):
            end = i + size
            while end < len(tokens) and tokens[end] == tokens[end - size]:
                end += 1
            if end - i >= size * times and end > longest[1]:
                longest = (i, end, size)
        if longest[2]:
            found.append(longest)
        i = max(longest[1], i + 1)
    return found


class Loop(NamedTuple):
    # Indexes into the words: the first, and the one after the last.
    first: int
    after: int
    # What repeats. Empty for punctuation, which nobody says.
    phrase: list[str]


def _spoken(tokens: Sequence[str]) -> list[str]:
    return [t for token in tokens if (t := bare(token))]


def _parts(words: list[Word]) -> list[str]:
    """Whisper can write a repeat as one word: "great-great-great"."""
    return _spoken([part for w in words for part in w["word"].split("-")])


def _within(words: list[Word], span: Span) -> list[Word]:
    return [w for w in words if span[0] < (w["start"] + w["end"]) / 2 < span[1]]


def _runs(words: list[Word]) -> list[tuple[int, int, int]]:
    # A phrase with a hyphen in it can be too long to find once it's split.
    return repeats(_spoken([w["word"] for w in words])) + repeats(_parts(words))


def _too_many(runs: list[tuple[int, int, int]]) -> bool:
    return any(after - first > MAX_REAL_REPEATS * size for first, after, size in runs)


def may_be_stuck(heard: list[Word], span: Span, looped: list[Word], phrase: list[str]) -> bool:
    """Whether Whisper's answer repeats something during the span, and that isn't
    just the loop's own, said as often as people do."""
    heard = _within(heard, span)
    known = {*phrase, *_parts(looped)}
    if _too_many(_runs(heard)):
        return True
    tokens = _spoken([w["word"] for w in heard])
    for first, after, size in repeats(tokens):
        same = known.issuperset(tokens[first:after])
        if not same and not (phrase and _alike(phrase, tokens[first : first + size])):
            return True
    return False


def both_may_be_stuck(heard: list[Word], span: Span, looped: list[Word], phrase: list[str]) -> bool:
    """When either has a repeat that people could have said, the loop stays."""
    if not phrase:
        return _too_many(_runs(_within(heard, span)))
    return _too_many(_runs(looped)) and may_be_stuck(heard, span, looped, phrase)


def _new_words(words: list[Word], looped: list[Word]) -> int:
    """How many different words there are besides repeats and the looped words."""
    parts = _parts(words)
    repeated = {i for first, after, _ in repeats(parts, 2) for i in range(first, after)}
    return len({p for i, p in enumerate(parts) if i not in repeated} - {*_parts(looped)})


def _has_enough_new(words: list[Word], looped: list[Word], seconds: float) -> bool:
    new = _new_words(words, looped)
    return (
        new >= MIN_NEW_WORDS
        and new >= MIN_NEW_SHARE * len(_parts(words))
        and new >= MIN_NEW_WORDS_PER_SECOND * seconds
    )


def hears_past_repeats(
    words: list[Word], span: Span, looped: list[Word], phrase: list[str], speech: list[Span]
) -> bool:
    """Whether a second answer from Whisper has enough besides repeats and the
    looped words for the loop to have hidden real speech. `speech` is when a voice
    was detected. Each word counts once, since a model that's stuck can also vary its
    phrase: "I'm sorry. I'm so sorry. I'm very sorry."."""
    seconds = span[1] - span[0]
    return (
        not may_be_stuck(words, span, looped, phrase)
        and _has_enough_new(_within(words, span), looped, seconds)
        and speech_seconds(span, speech) >= MIN_VOICE * seconds
    )


def find_loops(words: list[Word]) -> list[Loop]:
    # Marks can be words of their own, between the repeats as well.
    said = [i for i, w in enumerate(words) if bare(w["word"])]
    tokens = [bare(words[i]["word"]) for i in said]
    spans = [
        (said[first], said[after - 1] + 1, tokens[first : first + size])
        for first, after, size in repeats(tokens)
    ]
    spans += [(i, i + 1, []) for i, w in enumerate(words) if _REPEATED_MARK.search(w["word"])]
    spans += [
        (before + 1, after, [])
        for before, after in pairwise([-1, *said, len(words)])
        if after - before > MIN_REPEATS
    ]
    loops: list[Loop] = []
    for first, after, phrase in sorted(spans):
        # The marks after it belong to it.
        while after < len(words) and not bare(words[after]["word"]):
            after += 1
        last = loops[-1] if loops else None
        if last and after <= last.after:
            continue
        # With nothing else said between them, a run of marks belongs to a repeat too.
        if (
            last
            and not (last.phrase and phrase)
            and set(_spoken([w["word"] for w in words[last.first : after]]))
            <= {*last.phrase, *phrase}
        ):
            loops[-1] = Loop(last.first, max(last.after, after), last.phrase or phrase)
        else:
            loops.append(Loop(max(first, last.after) if last else first, after, phrase))
    return loops


def _is_too_fast(looped: list[Word], span: Span) -> bool:
    said = len(_spoken([w["word"] for w in looped]))
    return said > MAX_WORDS_PER_SECOND * (span[1] - span[0])


def loop_span(words: list[Word], loop: Loop, duration: float) -> Span:
    """When it was said, with the pauses beside it. Longer gaps are holes, for
    holes.py."""
    start, end = words[loop.first]["start"], words[loop.after - 1]["end"]
    before = words[loop.first - 1]["end"] if loop.first > 0 else 0.0
    after = words[loop.after]["start"] if loop.after < len(words) else duration
    if not loop.phrase:
        # Marks have no time of their own, and any word they're on is real.
        start = before = end
    if not loop.phrase or _is_too_fast(words[loop.first : loop.after], (start, end)):
        end = max(end, min(after, start + MAX_SECONDS_UNTIMED))
    return (
        before if start - before < MIN_HOLE_SECONDS else start,
        after if after - end < MIN_HOLE_SECONDS else end,
    )


def _is_repeated(phrase: list[str], tokens: list[str]) -> bool:
    """Whether the phrase comes twice, whichever of its words it's taken to start
    with."""
    size = len(phrase)
    for turn in range(size):
        turned = phrase[turn:] + phrase[:turn]
        found = [i for i in range(len(tokens) - size + 1) if tokens[i : i + size] == turned]
        if found and found[-1] - found[0] >= size:
            return True
    return False


def _script(text: str) -> str | None:
    return unicodedata.name(text[0], "").split(" ")[0] if text[0].isalpha() else None


def _alike(phrase: list[str], other: list[str]) -> bool:
    text = "".join(other)
    # Most short words are alike.
    if max(len(text), len("".join(phrase))) < MIN_ALIKE_LETTERS:
        return False
    scripts = {_script(text), _script(phrase[0])}
    # Told Korean, Whisper writes "Hallelujah" in Korean letters.
    return (len(scripts) == 2 and None not in scripts) or any(
        SequenceMatcher(None, "".join(phrase[turn:] + phrase[:turn]), text).ratio() >= MIN_ALIKE
        for turn in range(len(phrase))
    )


def _is_real(phrase: list[str], looped: int, tokens: list[str]) -> bool:
    """Whether Whisper, which heard `tokens`, heard a repeat too and little else,
    even if it has fewer than the `looped` words of the loop."""
    same = _is_repeated(phrase, tokens) and sum(token in phrase for token in tokens)
    # The two can spell it differently.
    alike = sum(
        after - first
        for first, after, size in repeats(tokens, 2)
        if _alike(phrase, tokens[first : first + size])
    )
    heard = max(same, alike)
    return 0 < heard >= len(tokens) / 2 and heard * MAX_LEFT_OUT >= looped


def without_repeated_marks(words: list[Word]) -> list[Word]:
    out: list[Word] = []
    for word in words:
        text = _REPEATED_MARK.sub(r"\1", word["word"])
        if bare(text) or not out or out[-1]["word"] != text:
            out.append({**word, "word": text})
    return out


def replace_loop(
    words: list[Word],
    loop: Loop,
    span: Span,
    heard: list[Word],
    speech: list[Span],
    *,
    past_repeats: bool = False,
) -> list[Word]:
    """`words` with what Whisper heard in place of the loop, unless it's real or may
    be. `speech` is when a voice was detected. It misses most singing, so it says
    something only where it finds one, or where Whisper hears nothing either: then
    nothing takes the loop's place. With `past_repeats`, `hears_past_repeats` has
    checked what repeats in it."""
    before, looped, after = words[: loop.first], words[loop.first : loop.after], words[loop.after :]
    start, end = span
    kept = [*before, *without_repeated_marks(looped), *after]
    if not loop.phrase:
        before = [*before, *(w for w in without_repeated_marks(looped) if bare(w["word"]))]
    # Speech runs on across both ends, unlike a hole's.
    heard = [
        {**w, "start": max(start, w["start"]), "end": min(end, w["end"])}
        for w in heard
        if start < (w["start"] + w["end"]) / 2 < end
    ]
    while heard and not bare(heard[0]["word"]):
        heard.pop(0)
    # Marks of their own before the loop would hide a word that both have.
    split = len(before)
    while split > 0 and not bare(before[split - 1]["word"]):
        split -= 1
    replaced = fill_hole([*before[:split], *after], span, heard, 0, EDGE_SECONDS)
    replaced[split:split] = before[split:]
    tokens = _spoken([w["word"] for w in heard])
    voice = speech_seconds(span, speech)
    added = replaced[split : len(replaced) - len(after)]
    if new := len(_spoken([w["word"] for w in added])):
        missed = new < voice * MIN_WORDS_PER_SECOND
    else:
        missed = not loop.phrase or (
            voice >= min(MIN_SPEECH_SECONDS, (end - start) / 2) and not _is_too_fast(looped, span)
        )
    # When Whisper gets stuck as well, neither can be trusted.
    said = len(_spoken([w["word"] for w in looped]))
    stuck = repeats(tokens) or _too_many(_runs(heard))
    real = loop.phrase and _is_real(loop.phrase, said, tokens)
    # A second answer has been checked for those, but some of it may be from outside
    # the loop.
    unproven = not _has_enough_new(added, looped, end - start) if past_repeats else stuck or real
    if missed or unproven:
        return kept
    return replaced
