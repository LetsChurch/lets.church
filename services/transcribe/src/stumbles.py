"""Leaves out hesitations: "um", and small words said twice ("in in the church").

Transcribe 2 leaves most of them out itself. Which words may go was decided on
13,396 doubled words in 1,600 sermons. Left alone are the ones that are often
right twice ("I know that that is true", "what it is is", "going on on Friday",
"do this this week"), and everything said twice for emphasis ("holy, holy").
"""

from __future__ import annotations

import re
from typing import Any

LANGUAGE = "en"

_FILLER = re.compile(r"[Uu](?:m+|h+|hm)|[Ee]rm")
# "Uh huh" and "uh oh" are answers.
_ANSWER = re.compile(r"(?:huh|oh)\W*", re.IGNORECASE)

# Nobody says these twice on purpose, with or without a comma.
_SMALL = frozenset(
    "the a an and or but if to of in your our their"
    " it's that's there's he's she's they're we're you're i'm".split()
)
# "He, he alone", "I, I am the LORD" (Isaiah 43:11) and "My, my" are on purpose.
_WITHOUT_COMMA = frozenset("i we they he she my".split())
# These can end a clause that the next phrase starts with again: "the town I grew
# up in in Ohio", "the people we minister to to this day", "thinking of of course".
# So they only go after a word that no clause ends with.
_CAN_END_CLAUSE = frozenset(("in", "to", "of"))
_STARTS_PHRASE = frozenset(
    "and but or so that which as because when then than now here there not just also even only"
    " again back one some all many most much each any none kind sort part out".split()
)
# "Who am I I ask you", "so do we we think", "neither he nor they they said".
_BEFORE_LAST_PRONOUN = frozenset(
    "am are is was were be do does did have has had can could will would shall should may might must"
    " nor than".split()
)
# "World War I I think", "King James I I think".
_NUMBERED = re.compile(
    r"(?:war|part|volume|book|chapter|type|phase|class|act)"
    r"|(?:james|charles|elizabeth|george|william|henry|edward|richard|mary|john|louis|francis|nicholas"
    r"|frederick|philip|leo|darius|artaxerxes|xerxes|cyrus|herod|napoleon|ptolemy|antiochus|seleucus)",
    re.IGNORECASE,
)

# More than this in a row is the model looping, which `transcript_problem` should see.
_MAX_IN_A_ROW = 4

_WORD = re.compile(r"([A-Za-z]+(?:['’][a-z]+)?)(\W*)")


def _split(word: str) -> tuple[str, str]:
    """The letters, and the punctuation after them; no letters for anything else."""
    match = _WORD.fullmatch(word)
    return (match[1], match[2]) if match else ("", word)


def _capitalize(word: dict[str, Any]) -> dict[str, Any]:
    return {**word, "word": word["word"][:1].upper() + word["word"][1:]}


def _drop_fillers(words: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    capital = False
    for i, word in enumerate(words):
        letters, after = _split(word["word"])
        following = words[i + 1]["word"] if i + 1 < len(words) else ""
        if (
            not _FILLER.fullmatch(letters)
            # "Um" is a word in Portuguese and German.
            or word.get("language")
            or (not after and _ANSWER.fullmatch(following))
        ):
            out.append(_capitalize(word) if capital else word)
            capital = False
            continue
        starts = _starts_sentence(out[-1]["word"] if out else "")
        capital = capital or (starts and letters[0].isupper())
        if after.startswith((".", "?", "!")) and not starts:
            # "That was, um. And then": its sentence still ends.
            before = out[-1]["word"].rstrip(",;:")
            out[-1] = {**out[-1], "word": before + after}
    return out


def _starts_sentence(before: str) -> bool:
    return before.rstrip("\"”’')").endswith((".", "?", "!")) or not before


def _is_stumble(before: str, first: str, second: str) -> bool:
    """Whether `first` is `second` begun too early."""
    word, between = _split(first)
    again, ending = _split(second)
    small = word.lower().replace("’", "'")
    if not word or small != again.lower().replace("’", "'"):
        return False
    previous, _ = _split(before)
    if small == "i" and _NUMBERED.fullmatch(previous):
        return False
    if small == "a" and ending.startswith("."):
        return False
    if small in _WITHOUT_COMMA and previous.lower() in _BEFORE_LAST_PRONOUN:
        return False
    # "A A. W. Tozer book", "we sang How Great and And Can It Be", "vitamin A a day".
    starts = _starts_sentence(before)
    if small != "the" and word[0] != again[0] and not (starts and word[0].isupper()):
        return False
    if (
        small in _CAN_END_CLAUSE
        and previous
        and not starts
        and previous.lower() not in _STARTS_PHRASE
    ):
        return False
    return (small in _SMALL and between in ("", ",")) or (small in _WITHOUT_COMMA and not between)


def drop_stumbles(words: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The words without "um" and without the first of a small word said twice.
    Those in another language have it as `language`."""
    words = _drop_fillers(words)
    texts = [w["word"] for w in words]
    out: list[dict[str, Any]] = []
    i = 0
    while i < len(words):
        end = i
        while end + 1 < len(words) and _is_stumble(
            texts[i - 1] if i else "", texts[end], texts[end + 1]
        ):
            end += 1
        if end - i >= _MAX_IN_A_ROW:
            out.extend(words[i : end + 1])
        else:
            # The last one, said when the sentence goes on, spelled as the first.
            letters, _ = _split(texts[i])
            _, after = _split(texts[end])
            out.append({**words[end], "word": letters + after} if end > i else words[i])
        i = end + 1
    return out
