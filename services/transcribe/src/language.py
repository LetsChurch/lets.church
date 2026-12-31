"""Working out a recording's language from what Transcribe 2 writes.

Told no language, Transcribe 2 picks one and doesn't say which. In a language it
wasn't trained on, it still writes something: Hebrew and Hindi in Japanese
characters, Welsh as nonsense, and Swedish as text that looks like German or Dutch
but is made of words neither has. So a clip is in a language when nearly all of its
words are real words of it.

Stdlib-only until `word_frequency` is called, so it can be tested without the ML
stack.
"""

from __future__ import annotations

import math
import re
import unicodedata
from collections import Counter
from collections.abc import Callable
from typing import Any, NamedTuple

from .engines import CHINESE_PHRASE, COHERE_TRANSCRIBE_2_SUPPORTED
from .holes import Span

# The model hears up to 35 seconds at a time, and picks one language for them.
CLIP_SECONDS = 30
# Spread over the recording: the opening can be a song or a greeting in another
# language. An odd number, so that two languages can't tie.
CLIPS = 5

# Measured on 2026-12-30: sermons had 95-100% real words, and other languages the
# model can't write at most 89%, but for Galician, which it writes as Spanish.
MIN_REAL_WORDS = 0.9
# Different ones. Fewer can all be real by chance, and stuck on "Amen.", the model
# repeats it.
MIN_WORDS = 10
# One of four or five can be a song or noise. Not more: Transcribe 2 translates the
# odd Swedish clip into real Dutch or English.
MIN_CLEAR_CLIPS = 0.75
# On the Zipf scale, about once in three million words. Rarer entries in the word
# lists are mostly foreign words and typos.
MIN_FREQUENCY = 2.5

# A shorter sentence can be real words of a few languages, so it says little about
# which one it's in.
MIN_SENTENCE_WORDS = 4
# Of a clip's words, for the preacher to be speaking English in it. Measured on
# 2026-12-30: nearly all of an interpreted sermon's clips had 23% or more, and in
# 45 recordings in one other language there was none at all.
MIN_ENGLISH = 0.2

# Fewer say too little about a whole recording: one English sentence in a short
# video in Spanish would have all of it translated.
MIN_INTERPRETED_CLIPS = 3

# How common a word is in a language, on the Zipf scale; 0 when it isn't in it.
Frequency = Callable[[str, str], float]


def word_frequency(word: str, language: str) -> float:
    if language == "ko":
        # Its word list needs a parser of its own, and no other language is
        # written in Hangul.
        return 5.0 if unicodedata.name(word[0], "").startswith("HANGUL") else 0.0
    from wordfreq import zipf_frequency

    return zipf_frequency(word, language)


class ClipLanguage(NamedTuple):
    start: float
    end: float
    # The likeliest, whether or not enough of the words are real words of it.
    language: str | None
    real_words: float
    words: int
    different_words: int
    text: str
    # What Transcribe 2 writes when it's told the clip is in English. Only asked when
    # the recording isn't clearly in English.
    told_english: str | None = None

    @property
    def is_clear(self) -> bool:
        return self.different_words >= MIN_WORDS and self.real_words >= MIN_REAL_WORDS

    def __str__(self) -> str:
        guess = f"{self.language} {self.real_words:.0%}" if self.language else "nothing"
        return f"{self.start:.0f}-{self.end:.0f}s {guess} of {self.words} words ({self.different_words} different)"

    def record(self) -> dict[str, Any]:
        return {
            "start": self.start,
            "end": self.end,
            "language": self.language,
            "realWords": round(self.real_words, 3),
            "words": self.words,
            "differentWords": self.different_words,
            "text": self.text,
            **({} if self.told_english is None else {"toldEnglish": self.told_english}),
        }


def clips_to_check(speech: list[Span], duration: float) -> list[Span]:
    """Up to `CLIPS` clips, evenly spread over the time someone is speaking."""
    total = sum(end - start for start, end in speech)
    if total <= 0:
        return []
    count = min(CLIPS, math.ceil(total / CLIP_SECONDS))
    clips: list[Span] = []
    for i in range(count):
        left = total * (i + 0.5) / count
        middle = speech[-1][1]
        for start, end in speech:
            if left <= end - start:
                middle = start + left
                break
            left -= end - start
        latest = max(0.0, duration - CLIP_SECONDS)
        # A whole second, so that a clip's length is exact. Rounded up, to reach the
        # end of the recording.
        start = float(math.ceil(min(max(0.0, middle - CLIP_SECONDS / 2), latest)))
        clips.append((start, min(duration, start + CLIP_SECONDS)))
    return clips


# "hasn't" is one word.
_WORD = re.compile(r"[^\W\d_]+(?:'[^\W\d_]+)*")


def words_in(text: str) -> list[str]:
    composed = unicodedata.normalize("NFC", text).lower().replace("\u2019", "'")
    # Arabic's vowel marks and stretched letters, which the word lists don't have.
    # Left in, they would cut a word into pieces short enough to be real words.
    plain = "".join(c for c in composed if unicodedata.category(c) != "Mn" and c != "\u0640")
    return _WORD.findall(plain)


def identify_clip(clip: Span, text: str, frequency: Frequency = word_frequency) -> ClipLanguage:
    """The language the words are most common in, and how many are real words of it.

    Not the one with the most real words: the lists have common words of other
    languages too, and all of a short English text can be in the Vietnamese one.
    """
    # Each character of a Chinese phrase is a word, or a clip half in Chinese and half
    # in English would be clearly English.
    words = words_in(CHINESE_PHRASE.sub(lambda phrase: f" {' '.join(phrase[0])} ", text))
    if not words:
        return ClipLanguage(*clip, None, 0.0, 0, 0, text)

    def common(word: str, language: str) -> float:
        whole = frequency(word, language)
        if "'" not in word:
            return whole
        # "l'amour" and "Paul's" are two.
        return max(whole, min(frequency(part, language) for part in word.split("'")))

    # Zipf frequencies are logarithms, so their sum is the likelihood of the words.
    _, language, found = max(
        (sum(found), language, found)
        for language in sorted(COHERE_TRANSCRIBE_2_SUPPORTED)
        for found in [[common(word, language) for word in words]]
    )
    share = sum(f >= MIN_FREQUENCY for f in found) / len(words)
    return ClipLanguage(
        *clip, language if share else None, share, len(words), len(set(words)), text
    )


# After a sentence, or between Latin letters and those of another script: an
# interpreter starts when the preacher stops, whether or not there's a period.
# Kana and Han, Hangul, Arabic and Greek.
_OTHER_SCRIPT = r"\u3040-\u9fff\uac00-\ud7af\u0620-\u06ff\u0370-\u03ff\u1f00-\u1fff"
_SENTENCES = re.compile(
    r"(?<=[.?!…。？！؟۔;\u037e])\s*"
    rf"|(?<=[{_OTHER_SCRIPT}])[\s,，、،]*(?=[A-Za-z])"
    rf"|(?<=[A-Za-z,.])\s*(?=[{_OTHER_SCRIPT}])"
)


# Chinese, which has no word list here, or spaces. With kana it's Japanese, which is how the
# model writes Hebrew and Hindi.
_HAN = re.compile(r"[\u3400-\u9fff]")
# Not "・", which Chinese puts in foreign names.
_KANA = re.compile(r"[\u3040-\u30fa\u30fc-\u30ff]")


class Mixture(NamedTuple):
    """What a clip in more than one language is made of, as shares of its words."""

    english: float
    # Real words of the language of the sentence they're in.
    real_words: float
    different_words: int

    @property
    def is_clear(self) -> bool:
        return self.different_words >= MIN_WORDS and self.real_words >= MIN_REAL_WORDS

    def __str__(self) -> str:
        return f"{self.english:.0%} English, {self.real_words:.0%} real words"


def mixture_of(text: str, frequency: Frequency = word_frequency) -> Mixture:
    total = english = 0
    real = 0.0
    different: set[str] = set()
    for sentence in _SENTENCES.split(text):
        characters = _HAN.findall(sentence)
        rest = _HAN.sub(" ", sentence)
        found = identify_clip((0.0, 0.0), rest, frequency)
        different.update(characters, words_in(rest))
        total += found.words + len(characters)
        real += found.real_words * found.words
        if not _KANA.search(sentence):
            real += len(characters)
        if (
            found.language == "en"
            and found.words >= MIN_SENTENCE_WORDS
            and found.real_words >= MIN_REAL_WORDS
        ):
            english += found.words
    if not total:
        return Mixture(0.0, 0.0, 0)
    return Mixture(english / total, real / total, len(different))


def language_of(clips: list[ClipLanguage]) -> str | None:
    """The language that more than half of the clips are in, when nearly all of
    them are clearly in some language."""
    clear = Counter(clip.language for clip in clips if clip.is_clear)
    if not clear or clear.total() < MIN_CLEAR_CLIPS * len(clips):
        return None
    [(language, count)] = clear.most_common(1)
    return language if count * 2 > len(clips) else None


def preached_in_english(clips: list[ClipLanguage], frequency: Frequency = word_frequency) -> bool:
    """Whether it's in English and another language by turns, rather than only in
    another language, from what Transcribe 2 writes told nothing and told English.

    Told nothing, it can put a whole clip in the interpreter's language, or even
    translate the preacher into it. Told English, it writes what each of them says,
    and leaves a clip with no English in it as it was. The exception is a language it
    doesn't know: Swedish then looks like English, but not all of it is real words,
    either way.
    """
    asked = [c for c in clips if c.told_english is not None]
    if len(asked) < MIN_INTERPRETED_CLIPS:
        return False
    told = [mixture_of(c.told_english or "", frequency) for c in asked]
    untold = [mixture_of(c.text, frequency) for c in asked]
    return all(
        sum(m.is_clear for m in mixtures) >= MIN_CLEAR_CLIPS * len(asked)
        for mixtures in (told, untold)
    ) and sum(m.english >= MIN_ENGLISH for m in told) * 2 > len(asked)


INTERPRETED = "in English and another language by turns, for an interpreter"


def why_unclear(clips: list[ClipLanguage]) -> str:
    if not clips:
        return "no speech to tell its language from"
    heard = ", ".join(f"{c.language} {c.real_words:.0%}" if c.language else "none" for c in clips)
    return f"not clearly a language Transcribe 2 knows (real words: {heard})"
