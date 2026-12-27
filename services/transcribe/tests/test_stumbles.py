from __future__ import annotations

import pytest

from src.stumbles import drop_stumbles


def _words(text: str) -> list[dict]:
    return [{"word": w, "start": i, "end": i + 1} for i, w in enumerate(text.split())]


def _dropped(text: str) -> str:
    return " ".join(w["word"] for w in drop_stumbles(_words(text)))


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("into the the heart of Israel", "into the heart of Israel"),
        ("from the the the the head", "from the head"),
        ("And And John's communicating", "And John's communicating"),
        ("Greek New Testaments were and and all", "Greek New Testaments were and all"),
        ("And that's, that's what made it.", "And that's what made it."),
        ("The the persecution", "The persecution"),
        ("the The persecution", "the persecution"),
        ("here in in verse 17", "here in verse 17"),
        ("So I I don't want", "So I don't want"),
        ("it\u2019s it\u2019s fascinating", "it\u2019s fascinating"),
        ("and to, to, to go", "and to go"),
        ("one of of my my friends", "one of my friends"),
        ("It is. And and we go", "It is. And we go"),
        ("It is. In in verse 3", "It is. In verse 3"),
        ("the um the heart", "the heart"),
    ],
)
def test_drops_a_small_word_begun_twice(raw, expected):
    assert _dropped(raw) == expected


@pytest.mark.parametrize(
    "text",
    [
        "I know that that is true",
        "what it is is a gift",
        "all that he had had was gone",
        "going on on the 21st",
        "before we do this this week",
        "Holy, holy, holy is the Lord",
        "very very good",
        "Truly, truly, I say",
        "I, I am the LORD, and besides me",
        "he, he alone",
        "You, you help her now.",
        "come in in the morning",
        "the room I was in in college",
        "the world we\u2019re in in 2020",
        "tuning in in the evening",
        "the town I grew up in in Ohio",
        "the people we minister to to this day",
        "How Great Thou Art and And Can It Be",
        "the key to To Kill a Mockingbird",
        "a vitamin A a day",
        "Who am I I ask you",
        "so do we we think",
        "so was he he told me",
        "so can we we must watch",
        "the man he was referring to to come",
        "the person he's thinking of of course",
        "My, my, my, what a Savior",
        "after World War I I moved",
        "bring a A. W. Tozer",
        "A A. W. Tozer book",
        "King James I I think",
        "He said the. The next",
        "the the the the the the end",
        "Section 3 3 times",
        "",
    ],
)
def test_keeps_what_may_be_meant(text):
    assert _dropped(text) == text


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("Um, come to me", "Come to me"),
        ("He left. Uh, but then", "He left. But then"),
        ("Um, uh, you know", "You know"),
        ("we, uh, had", "we, had"),
        ("that was, um. And then", "that was. And then"),
        ("He left. Um. And then", "He left. And then"),
        ("Uh huh. I had", "Uh huh. I had"),
        ("Uh-huh. Ah, that", "Uh-huh. Ah, that"),
        ("the UM campus", "the UM campus"),
        ("Um.", ""),
    ],
)
def test_drops_um(raw, expected):
    assert _dropped(raw) == expected


def test_keeps_the_time_of_the_word_that_goes_on():
    [the, heart] = drop_stumbles(_words("the the heart"))
    assert (the["start"], the["end"], heart["start"]) == (1, 2, 2)
