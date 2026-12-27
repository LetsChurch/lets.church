from __future__ import annotations

import pytest

from src.punctuation import drop_false_breaks


def _words(text: str) -> list[dict]:
    return [{"word": w, "start": i, "end": i + 1} for i, w in enumerate(text.split())]


def _fixed(
    text: str, unlikely: set[int], seen: list[list[str]] | None = None, language="en"
) -> str:
    def score(words: list[str]) -> list[float]:
        if seen is not None:
            seen.append(words)
        return [0.001 if i in unlikely else 0.9 for i in range(len(words))]

    words = _words(text)
    out = drop_false_breaks(words, score, language)
    assert [(w["start"], w["end"]) for w in out] == [(w["start"], w["end"]) for w in words]
    return " ".join(w["word"] for w in out)


def test_drops_an_unlikely_period_and_the_capital_after_it():
    text = "Rebuked. I'm. In regular contact in Rome."
    assert _fixed(text, {1}) == "Rebuked. I'm in regular contact in Rome."


def test_a_name_keeps_its_capital():
    assert _fixed("We love. Paul and his letters.", {1}) == "We love Paul and his letters."


def test_a_word_between_two_false_breaks_loses_its_capital_too():
    text = "I'm. In. Regular contact in a regular way."
    assert _fixed(text, {0, 1}) == "I'm in regular contact in a regular way."


@pytest.mark.parametrize(
    "said",
    # However rarely the name is said elsewhere, and however often the word is.
    ["There is no god but God.", "The gods, a god, no god."],
)
def test_one_god_leaves_god_his_capital(said):
    n = len(said.split())
    assert _fixed(f"{said} So thank. God for it.", {n + 1}) == f"{said} So thank God for it."


def test_a_word_mostly_written_as_a_name_stays_one():
    text = "As Mark and Mark say, mark this. Read. Mark again."
    assert _fixed(text, {7}) == "As Mark and Mark say, mark this. Read Mark again."


def test_a_german_ordinal_keeps_its_period():
    assert _fixed("Am 5. Mai kam er.", {1}, language="de") == "Am 5. Mai kam er."
    assert _fixed("Read verse 5. Now go.", {2}) == "Read verse 5 Now go."


def test_the_pronoun_i_is_no_initial():
    assert _fixed("And I. Went to Rome. He went.", {1}) == "And I went to Rome. He went."


def test_a_likely_period_stays():
    assert _fixed("He wept. In that day.", set()) == "He wept. In that day."


@pytest.mark.parametrize(
    "word", ["J.", "J.C.", "Dr.", "Jr.", "a.m.", "i.e.", "well...", "why?", "no!", "."]
)
def test_only_sentence_periods_are_dropped(word):
    assert _fixed(f"So {word} Ryle said.", {1}) == f"So {word} Ryle said."


def test_the_last_period_stays():
    assert _fixed("Amen. Amen.", {0, 1}) == "Amen Amen."


def test_the_model_reads_no_punctuation():
    seen: list[list[str]] = []
    _fixed("Well, it is. It is good, is it?", set(), seen)
    assert seen == [["Well", "it", "is", "it", "is", "good", "is", "it"]]


def test_nothing_to_check_skips_the_model():
    def score(_):
        raise AssertionError("called")

    assert drop_false_breaks([], score, "en") == []
    words = _words("no breaks here")
    assert drop_false_breaks(words, score, "en") == words
