"""Joining words in text that people read.

Whisper times Chinese and Japanese by the character, and `text` keeps a space
between those as between other words: annotations are placed by counting them. Only
text for reading is without.

Thai, Lao, Burmese and Khmer keep theirs everywhere. They're written with a space
between sentences, which nothing tells from the others, and search needs the rest: it
takes a run of them for one word, where it splits Chinese and Japanese by itself.

packages/util/src/word-spacing.ts has the same rule. Stdlib-only.
"""

from __future__ import annotations

import re
from collections.abc import Iterable

# Han and kana, and the marks of Chinese and Japanese, which have room of their own.
_UNSPACED = (
    r"\u3001-\u30ff\u31f0-\u31ff"
    r"\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff01-\uff0f\uff1a-\uff20\uff3b-\uff9f"
    r"\U00020000-\U0003ffff"
)
_SPACE = re.compile(rf"(?<=[{_UNSPACED}]) +(?=[{_UNSPACED}])")
# With Thai, Lao, Burmese and Khmer: faster-whisper gives none of these a space.
_NEVER_SPACED = re.compile(rf"[{_UNSPACED}\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff]")


def close_up(text: str) -> str:
    return _SPACE.sub("", text)


def join_words(words: Iterable[str]) -> str:
    return close_up(" ".join(words))


def continues_word(before: str, word: str) -> bool:
    """Whether `word`, which came without a space in front, is the rest of
    `before`. Told an unspaced language, faster-whisper makes a word of each token:
    "sons" and "hip"."""
    return bool(
        before
        and word
        and before[-1].isalnum()
        and word[0].isalnum()
        and not _NEVER_SPACED.match(before[-1])
        and not _NEVER_SPACED.match(word[0])
    )
