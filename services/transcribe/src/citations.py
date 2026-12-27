"""Writes Bible citations with a colon where Transcribe 2 has two numbers:
"Galatians 3 28", or "Isaiah 53, 6".

This is the part of an LLM copyedit of 13 sermons that a rule can do: all 9 it
joined there were right. Lowering the capitals Transcribe 2 puts in the middle
of a sentence was right 12 times and wrong 12, because many start a spoken
quotation. Commas can't be had from the punctuation model's scores either.
"""

from __future__ import annotations

import re
from typing import Any

LANGUAGE = "en"

# How many chapters each book has, and verses in its longest.
_BOOKS = {
    name: (chapters, verses)
    for names, chapters, verses in (
        ("Genesis", 50, 67), ("Exodus", 40, 51), ("Leviticus", 27, 59), ("Numbers", 36, 89),
        ("Deuteronomy", 34, 68), ("Joshua", 24, 63), ("Judges", 21, 57), ("Ruth", 4, 23), ("Samuel", 31, 58),
        ("Kings", 25, 66), ("Chronicles", 36, 81), ("Ezra", 10, 70), ("Nehemiah", 13, 73), ("Esther", 10, 32),
        ("Job", 42, 41), ("Psalm Psalms", 150, 176), ("Proverbs", 31, 36), ("Ecclesiastes", 12, 29),
        ("Isaiah", 66, 38), ("Jeremiah", 52, 64), ("Lamentations", 5, 66), ("Ezekiel", 48, 63),
        ("Daniel", 12, 49), ("Hosea", 14, 23), ("Joel", 3, 32), ("Amos", 9, 27), ("Jonah", 4, 17), ("Micah", 7, 20),
        ("Nahum", 3, 19), ("Habakkuk", 3, 20), ("Zephaniah", 3, 20), ("Haggai", 2, 23), ("Zechariah", 14, 23),
        ("Malachi", 4, 18), ("Matthew", 28, 75), ("Mark", 16, 72), ("Luke", 24, 80), ("John", 21, 71),
        ("Acts", 28, 60), ("Romans", 16, 39), ("Corinthians", 16, 58), ("Galatians", 6, 31), ("Ephesians", 6, 33),
        ("Philippians", 4, 30), ("Colossians", 4, 29), ("Thessalonians", 5, 28), ("Timothy", 6, 26),
        ("Titus", 3, 16), ("Hebrews", 13, 40), ("James", 5, 27), ("Peter", 5, 25), ("Revelation", 22, 29),
    )
    for name in names.split()
}  # fmt: skip
_CHAPTER = re.compile(r"(\d{1,3})(,?)")
_VERSE = re.compile(r"(\d{1,3})((?:[-–]\d{1,3})?[.,;:?!]*[\"”’')]*)")
_COUNTED = re.compile(
    r"(?:people|believers|soldiers|men|women|children|sons|brothers|disciples|apostles|prophets|kings|lepers"
    r"|tribes|parables|miracles|signs|things|questions|points|verses|chapters|books|words"
    r"|years?|months?|weeks?|days?|hours?|minutes?|times|percent|fish|loaves|baskets|different|more|other)\W*"
)
# After "Matthew 28, 11" anything may be counted, so only join before a word that
# can't be.
_FOLLOWS = re.compile(
    r"(?:a|an|the|this|that|these|those|i|you|he|she|it|we|they|there|where|when|which|who"
    r"|what|how|if|for|but|so|in|on|at|of|as|is|was|are|says?|said|tells?|reads?|and|or|to"
    r"|through|because|therefore|then|now|paul|jesus|god)\W*",
    re.IGNORECASE,
)
# What makes "Psalm 22, 24" a list of chapters.
_LIST_GOES_ON = re.compile(r"(?:and|or|to|through|\d+)\W*")


def join_citations(words: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """ "Galatians 3 28" as "Galatians 3:28", one word said over both numbers."""
    out: list[dict[str, Any]] = []
    i = 0
    while i < len(words):
        out.append(words[i])
        book = _BOOKS.get(words[i]["word"])
        i += 1
        if book is None or i + 1 >= len(words):
            continue
        chapter = _CHAPTER.fullmatch(words[i]["word"])
        verse = _VERSE.fullmatch(words[i + 1]["word"])
        if not chapter or not verse:
            continue
        first, second = int(chapter[1]), int(verse[1])
        if not 1 <= first <= book[0] or not 1 <= second <= book[1]:
            continue
        after = words[i + 2]["word"] if i + 2 < len(words) else ""
        # "Romans 8 1 Corinthians 15".
        if not verse[2] and second <= 3 and after.rstrip(".,;:?!") in _BOOKS:
            continue
        if not verse[2].endswith((".", ";", "?", "!")):
            goes_on = _LIST_GOES_ON.fullmatch(after) is not None
            # "1 Corinthians" after a comma is the next book.
            next_book = i + 3 < len(words) and words[i + 3]["word"] in _BOOKS
            # "Matthew 5 6 7", "Psalm 1 2 and 3", "Acts 2, 120 people".
            if (
                (after[:1].isdigit() and not next_book)
                or (goes_on and not next_book and (chapter[2] or second == first + 1))
                or _COUNTED.fullmatch(after)
                or (chapter[2] and not verse[2] and after and not _FOLLOWS.fullmatch(after))
            ):
                continue
        if chapter[2] and second == first + 1:
            continue
        joined = {**words[i], "word": f"{first}:{words[i + 1]['word']}"}
        out.append({**joined, "end": words[i + 1]["end"]})
        i += 2
    return out
