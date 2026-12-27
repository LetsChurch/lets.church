"""Removes sentence breaks that Transcribe 2 puts in the middle of a sentence.

It ends a sentence at a speaker's pause: "I'm. In regular contact with them."
A punctuation model reads the words without their punctuation, and a period it
finds nearly impossible is dropped. It never adds one: Transcribe 2 rarely
misses a break, and the model is worse at finding them.

On 13 English sermons it dropped 76 of 165 false breaks and 12 of 1,191 good
ones; wtpsplit, which trusts the punctuation it's given, dropped none. Only for
the languages the model was trained on.
"""

from __future__ import annotations

import re
from collections import Counter
from collections.abc import Callable
from typing import Any

LANGUAGES = frozenset(("de", "en", "fr", "it"))

# Drop a period when the model gives a sentence end there at most this chance.
MAX_PROBABILITY = 0.01

# Words the model reads at a time, and the context it gets on either side.
WINDOW_WORDS = 150
CONTEXT_WORDS = 40

# "J. C. Ryle", "Dr. Sproul" and "9 a.m." have periods that end nothing. The same
# list as in packages/temporal/src/util/reword.ts. "I." alone is the pronoun.
_ABBREVIATION = re.compile(r"[A-HJ-Z]\.|(?:[A-Za-z]\.){2,}|(?:Dr|Mr|Mrs|Ms|St|Rev|Jr|Sr|vs)\.")
# German writes "am 5. Mai" and "das 3. Buch Mose".
_ORDINAL = re.compile(r"\d{1,2}\.")
_TRAILING = re.compile(r"[.,;:?!]+$")

# The chance of a sentence end after each word, given the words.
Scorer = Callable[[list[str]], list[float]]


def ends_nothing(word: str, language: str) -> bool:
    """Whether the word's period belongs to it, and doesn't end a sentence."""
    return _ABBREVIATION.fullmatch(word) is not None or (
        language == "de" and _ORDINAL.fullmatch(word) is not None
    )


def _ends_with_period(word: str, language: str) -> bool:
    return re.search(r"[^\W_]\W*\.$", word) is not None and not (
        word.endswith("..") or ends_nothing(word, language)
    )


def _uncapitalize(word: str, lowercase: set[str]) -> str:
    """The word without its capital, if it's one the transcript writes that way."""
    lowered = word[:1].lower() + word[1:]
    return lowered if _TRAILING.sub("", lowered) in lowercase else word


def _lowercase_words(texts: list[str], after_break: list[bool]) -> set[str]:
    """The words written without a capital more often than with one, where no
    sentence starts: "god" once doesn't make "God" one of them."""
    counts = Counter(
        _TRAILING.sub("", t) for t, after in zip(texts, after_break, strict=True) if not after
    )
    return {
        w
        for w, count in counts.items()
        if w[:1].islower()
        and count > counts[w[:1].upper() + w[1:]]
        # However often a sermon names other gods.
        and w not in ("god", "lord")
    }


def drop_false_breaks(
    words: list[dict[str, Any]], score: Scorer, language: str
) -> list[dict[str, Any]]:
    """The words, without the periods `score` rules out and the capitals after them."""
    texts = [w["word"] for w in words]
    if not any(_ends_with_period(t, language) for t in texts):
        return words
    after_break = [True] + [t.endswith((".", "?", "!")) for t in texts[:-1]]
    lowercase = _lowercase_words(texts, after_break)
    # What the model reads mustn't show where the breaks were.
    bare = [
        _uncapitalize(_TRAILING.sub("", t) or t, lowercase) if after else _TRAILING.sub("", t) or t
        for t, after in zip(texts, after_break, strict=True)
    ]
    chances = score(bare)
    out = [dict(w) for w in words]
    # The last word's period has nothing after it to join.
    for i in range(len(out) - 1):
        if _ends_with_period(texts[i], language) and chances[i] <= MAX_PROBABILITY:
            # Not texts[i]: the break before may have taken its capital.
            out[i]["word"] = out[i]["word"][:-1]
            out[i + 1]["word"] = _uncapitalize(out[i + 1]["word"], lowercase)
    return out


class PunctuationModel:
    """The chance that a sentence ends after each word."""

    def __init__(self, repo: str, revision: str, device: str):
        import torch
        from transformers import AutoModelForTokenClassification, AutoTokenizer

        self._torch = torch
        self._device = device
        self._tokenizer = AutoTokenizer.from_pretrained(repo, revision=revision)
        model = AutoModelForTokenClassification.from_pretrained(repo, revision=revision)
        if device == "cuda":
            model = model.half()
        self._model = model.eval().to(device)
        self._ends = [i for i, label in model.config.id2label.items() if label in (".", "?")]

    def __call__(self, words: list[str]) -> list[float]:
        # A word the tokenizer drops (or cuts off) keeps its period.
        chances = [1.0] * len(words)
        for first in range(0, len(words), WINDOW_WORDS):
            start = max(0, first - CONTEXT_WORDS)
            stop = first + WINDOW_WORDS
            batch = self._tokenizer(
                words[start : stop + CONTEXT_WORDS],
                is_split_into_words=True,
                return_tensors="pt",
                truncation=True,
                max_length=512,
            )
            with self._torch.no_grad():
                logits = self._model(**batch.to(self._device)).logits
            ends = logits[0].float().softmax(-1)[:, self._ends].sum(-1).tolist()
            # The label of a word's last piece is the one after the word.
            for piece, word in enumerate(batch.word_ids()):
                if word is not None and first <= start + word < stop:
                    chances[start + word] = ends[piece]
        return chances
