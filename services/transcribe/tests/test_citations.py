from __future__ import annotations

import pytest

from src.citations import join_citations


def _words(text: str) -> list[dict]:
    return [{"word": w, "start": i, "end": i + 1} for i, w in enumerate(text.split())]


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("Galatians 3 28 says", "Galatians 3:28 says"),
        ("in Isaiah 53, 6, all we", "in Isaiah 53:6, all we"),
        ("Isaiah 53, 6 says", "Isaiah 53:6 says"),
        ("Isaiah 53, 6", "Isaiah 53:6"),
        ("Genesis 15, 5. Then he", "Genesis 15:5. Then he"),
        ("1 Kings 7 23 through 26.", "1 Kings 7:23 through 26."),
        ("John 3 16-18 says", "John 3:16-18 says"),
        ("Psalm 119 105", "Psalm 119:105"),
        ("1 John 4 8 Romans 5", "1 John 4:8 Romans 5"),
        ("Romans 8 28 and 29", "Romans 8:28 and 29"),
        ("1 John 4 8, 1 Corinthians 13", "1 John 4:8, 1 Corinthians 13"),
        ("Mark 1 1 and Luke 2 7", "Mark 1:1 and Luke 2:7"),
    ],
)
def test_joins_a_chapter_and_verse(raw, expected):
    assert " ".join(w["word"] for w in join_citations(_words(raw))) == expected


@pytest.mark.parametrize(
    "text",
    [
        # Lists of chapters.
        "Psalms 22, 23 and 24",
        "Psalm 22, 24, and 27",
        "Matthew 5, 7 through 9",
        "Matthew 5 6 7",
        "John 14 15 16 and 17",
        "Psalm 1 2 and 3 are",
        # Something counted.
        "Acts 2, 120 people",
        "John 20 30 minutes",
        "Matthew 28, 11 disciples went",
        "Matthew 28 11 disciples went",
        "Romans 8, 39 verses of glory",
        "Luke 15, 3 parables",
        "Acts 2, 120 believers",
        "Acts 2 120 souls",
        "Luke 2 12 year old Jesus",
        "John 21 153 fish",
        # The next book.
        "Romans 8 1 Corinthians 15",
        "Romans 8, 1 Corinthians 15",
        # Not a chapter or verse of the book.
        "John 30 16",
        "John 3 200",
        "John 0 5",
        "Acts 2 3,000 were added",
        # Already written, or not a book.
        "John 3:16 says",
        "John 3 verse 16",
        "chapter 3 28",
        "job 3 4",
        "Romans 8. 28 people came",
        "John 3",
        "John",
        "",
    ],
)
def test_leaves_everything_else(text):
    words = _words(text)
    assert join_citations(words) == words


def test_the_joined_word_lasts_as_long_as_both():
    assert join_citations(_words("John 3 16 says"))[1:] == [
        {"word": "3:16", "start": 1, "end": 3},
        {"word": "says", "start": 3, "end": 4},
    ]
