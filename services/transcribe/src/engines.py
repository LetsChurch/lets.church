"""Choosing between Whisper and Cohere Transcribe 2, and checking the result.

Stdlib-only, so it can be tested without the ML stack.
"""

from __future__ import annotations

import json
import os
import re
import unicodedata
from collections.abc import Iterable
from pathlib import Path
from typing import Any

from .loops import bare, find_loops, repeats

# What `transcript.json` and `upload_record.transcript_engine` call each
# engine. packages/temporal/src/util/transcript-engine.ts mirrors the second.
WHISPER = "whisper"
COHERE_TRANSCRIBE_2 = "cohere-transcribe-2.0"

# The languages Transcribe 2 was trained on (ISO 639-1), without Chinese and
# Japanese: it times those by character, and transcripts join words with spaces.
COHERE_TRANSCRIBE_2_SUPPORTED = frozenset(
    ("ar", "de", "el", "en", "es", "fr", "it", "ko", "nl", "pl", "pt", "vi")
)

# Seconds of audio per model call. The same on every worker, because it can
# change the odd word: a transcript mustn't depend on which GPU took the job.
WINDOW_SECONDS = 180

MODEL = json.loads(
    (Path(__file__).parent.parent / "cohere_transcribe_2" / "model.json").read_text()
)


def model_revision(name: str | None) -> str:
    """`COHERE_TRANSCRIBE_2_MODEL`, which the image sets to the one it has:
    `full`, or `nano` for dev. A typo stops the worker."""
    models = MODEL["models"]
    if (name or "full") not in models:
        raise ValueError(f"COHERE_TRANSCRIBE_2_MODEL must be one of: {', '.join(models)}")
    return models[name or "full"]["revision"]


REVISION = model_revision(os.getenv("COHERE_TRANSCRIBE_2_MODEL"))


def parse_languages(value: str | None) -> frozenset[str]:
    """`COHERE_TRANSCRIBE_2_LANGUAGES`: comma-separated ISO 639-1 codes; empty is off.

    A code Transcribe 2 doesn't support stops the worker: quietly using
    Whisper for it would look like the setting worked.
    """
    languages = {part.strip().lower() for part in (value or "").split(",") if part.strip()}
    if unknown := languages - COHERE_TRANSCRIBE_2_SUPPORTED:
        raise ValueError(f"Transcribe 2 doesn't support: {', '.join(sorted(unknown))}")
    return frozenset(languages)


# Whisper segments run a few seconds each; the diarizer gives every segment one
# speaker, so segments must not run across a change of speaker for long.
MAX_SEGMENT_SECONDS = 15.0
PAUSE_SECONDS = 0.8
_SENTENCE_END = re.compile(r"[.?!。？！…][\"'”’)\]]*$")


def words_to_segments(words: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Group Transcribe 2's flat word list into the segments the diarizer and
    the sentence splitter take: up to a sentence end, a pause, or the cap."""
    segments: list[dict[str, Any]] = []
    current: list[dict[str, Any]] = []

    def flush() -> None:
        if not current:
            return
        if segments and current[-1]["end"] <= current[0]["start"]:
            # A word the model couldn't time, with no room between its
            # neighbors: the diarizer can't give a segment of no length a speaker.
            current[:0] = segments.pop()["words"]
        segments.append(
            {
                "start": current[0]["start"],
                "end": current[-1]["end"],
                "text": " ".join(w["word"] for w in current),
                "words": list(current),
            }
        )
        current.clear()

    for word in words:
        if current and (
            word["start"] - current[-1]["end"] > PAUSE_SECONDS
            or word["end"] - current[0]["start"] > MAX_SEGMENT_SECONDS
        ):
            flush()
        current.append(word)
        if _SENTENCE_END.search(word["word"]):
            flush()
    flush()
    return segments


# Unicode names start with the script's name ("GREEK SMALL LETTER ALPHA").
_SCRIPTS: dict[str, tuple[str, ...]] = {
    "ar": ("ARABIC",),
    "el": ("GREEK",),
    "ko": ("HANGUL",),
}
# Names and loanwords are often in Latin letters, so allow some in the others.
MAX_FOREIGN_LETTERS = 0.1
MAX_LATIN_IN_OTHER_SCRIPT = 0.4

# With more of the text than this in loops (loops.py), the rest can't be trusted
# either.
MAX_LOOPED_SHARE = 0.05


# Raise it when what's done about a loop changes, so that words with one in them are
# checked again. The first version, which wrote `loopsChecked`, kept a loop when
# Whisper was stuck too.
LOOP_CHECK = 2


def looped_share(tokens: list[str]) -> float:
    """The share of tokens inside a loop."""
    looped = sum(after - first for first, after, _ in repeats(tokens))
    return looped / len(tokens) if tokens else 0.0


def script_problem(words: Iterable[dict[str, Any]], language: str) -> str | None:
    """Why the letters can't be the language's, or None if they can."""
    expected = _SCRIPTS.get(language, ("LATIN",))
    counts = {"expected": 0, "latin": 0, "foreign": 0}
    for char in "".join(w["word"] for w in words):
        if not char.isalpha():
            continue
        script = unicodedata.name(char, "").split(" ")[0]
        if script in expected:
            counts["expected"] += 1
        elif script == "LATIN":
            counts["latin"] += 1
        else:
            counts["foreign"] += 1
    letters = sum(counts.values())
    if letters:
        if counts["foreign"] / letters > MAX_FOREIGN_LETTERS:
            return f"{counts['foreign'] / letters:.0%} of letters are in another script"
        if counts["latin"] / letters > MAX_LATIN_IN_OTHER_SCRIPT:
            return f"{counts['latin'] / letters:.0%} of letters are Latin, not {language}"
    return None


def transcript_problem(words: list[dict[str, Any]], language: str) -> str | None:
    """Why a Transcribe 2 transcript can't be trusted, or None if it can.

    Given audio it can't handle, the model answers with fluent text in another
    language or script, or loops on a phrase, and reports no error: Koine Greek
    lessons came back with Chinese and Korean characters in them.
    """
    tokens = [t for w in words if (t := bare(w["word"]))]
    if not tokens:
        return "no words"

    if problem := script_problem(words, language):
        return problem
    share = looped_share(tokens)
    if share > MAX_LOOPED_SHARE:
        return f"{share:.0%} of words are a repeating loop"
    return None


# To be kept anyway, a looping transcript needs this many words outside the loops, in
# all and by the minute, and no more than this share in them: with nobody speaking, the
# model writes little else.
MIN_WORDS_TO_KEEP = 20
MIN_WORDS_PER_MINUTE_TO_KEEP = 10
MAX_LOOPED_TO_KEEP = 0.35
# What's still said this many times in a row after a second listen isn't a chorus.
MAX_REPEATS_TO_KEEP = 12


def _outside_loops(words: Iterable[dict[str, Any]]) -> tuple[int, float]:
    """How many words aren't in a loop, and the share that is."""
    tokens = [t for w in words if (t := bare(w["word"]))]
    share = looped_share(tokens)
    return round(len(tokens) * (1 - share)), share


def is_better_than_whisper(
    words: list[dict[str, Any]], language: str, whisper: list[dict[str, Any]], duration: float
) -> bool:
    """Whether to keep a transcript that was rejected for its loops alone, because
    Whisper has written less than half as many words, loops aside.

    Whisper is given only what sounds like speech to a voice detector. In an old
    recording of a funeral, that was 27 seconds of 48 minutes.
    """
    if script_problem(words, language):
        return False
    said, looped = _outside_loops(words)
    enough = max(MIN_WORDS_TO_KEEP, MIN_WORDS_PER_MINUTE_TO_KEEP * duration / 60)
    if said < enough or looped > MAX_LOOPED_TO_KEEP:
        return False
    return _outside_loops(whisper)[0] * 2 < said


def is_still_stuck(words: list[dict[str, Any]]) -> bool:
    tokens = [t for w in words if (t := bare(w["word"]))]
    return bool(repeats(tokens, MAX_REPEATS_TO_KEEP + 1))


def words_key(s3_upload_key: str) -> str:
    """Where Transcribe 2's own output is kept, next to the source."""
    return f"{s3_upload_key}.cohere-transcribe-2.json.gz"


def build_words_record(
    words: list[dict[str, Any]],
    language: str,
    duration: float,
    recognize_seconds: float,
    gpu: str | None,
    *,
    detected: bool,
    holes_filled: bool,
    loops_checked: bool,
    total_seconds: float | None = None,
    steps: dict[str, list[str]] | None = None,
    language_clips: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    return {
        "engine": COHERE_TRANSCRIBE_2,
        "revision": REVISION,
        "punctuationRevision": MODEL["punctuation"]["revision"],
        "windowSeconds": WINDOW_SECONDS,
        "language": language,
        # False when an editor chose it, who may since have changed their mind.
        "languageDetected": detected,
        # What each clip that decided it said (language.py), for when someone
        # asks why. Empty when an editor chose it.
        "languageClips": language_clips or [],
        # False when listening to the holes failed, so another run tries again.
        "holesFilled": holes_filled,
        # The same for the loops, with which version of the check.
        "loopCheck": LOOP_CHECK if loops_checked else None,
        "duration": duration,
        # Kept with the words, so a later run that reuses them still reports
        # how long they took and on what.
        "recognizeSeconds": recognize_seconds,
        # With fetching and decoding the audio, when that's all the job did.
        "totalSeconds": total_seconds,
        "gpu": gpu,
        # The words before each cleanup, for the dashboard's Transcript Steps
        # page: "recognized" is Transcribe 2's own, "stumbles" is after
        # stumbles.py and "breaks" after punctuation.py. `words` is after all of them.
        "steps": steps or {},
        "words": words,
    }


# Of 5,300 sermons, four had Chinese among the English, in phrases of 20 characters and
# more. Stray characters, for a "hmm", were alone.
CHINESE_PHRASE = re.compile(r"[\u3400-\u9fff]{4,}")
# Chinese, which has no word list in language.py, or spaces. With kana it's
# Japanese, which is how the model writes Hebrew and Hindi.
HAN = re.compile(r"[\u3400-\u9fff]")
# Not "・", which Chinese puts in foreign names.
KANA = re.compile(r"[\u3040-\u30fa\u30fc-\u30ff]")
_KANA_OR_HANGUL = re.compile(r"[\u3040-\u30fa\u30fc-\u30ff\uac00-\ud7a3]")
# Different ones, in 30 seconds. An interpreter says more, and a phrase that's quoted, or
# "hallelujah" over and over, has fewer.
MIN_CHINESE = 10


def has_chinese(text: str) -> bool:
    """Whether a clip of an English recording has a Chinese interpreter in it. Not by
    the phrase, since the model can put a space after every character. Among Japanese
    or Korean letters, it's what the model writes for Hebrew or Greek."""
    characters = HAN.findall(text)
    others = len(_KANA_OR_HANGUL.findall(text))
    return len(set(characters)) >= MIN_CHINESE and others * 4 < len(characters)


def _detected_as_now(record: dict[str, Any]) -> bool:
    # Without the clips, a small Whisper detected it, which heard Welsh and Arabic in
    # English.
    clips = record.get("languageClips")
    if record.get("languageDetected") is not True or not clips:
        return False
    # Otherwise from before the check for an interpreter: it could be in English after
    # all, or half in Chinese.
    return all("toldEnglish" in clip for clip in clips) or (
        record.get("language") == "en"
        and not any(
            CHINESE_PHRASE.search(text) or has_chinese(text)
            for clip in clips
            if (text := clip.get("text"))
        )
    )


def reusable_words(record: Any, language: str | None) -> bool:
    """Whether a stored record is what transcribing again would give."""
    return (
        isinstance(record, dict)
        and record.get("engine") == COHERE_TRANSCRIBE_2
        and record.get("revision") == REVISION
        and record.get("punctuationRevision") == MODEL["punctuation"]["revision"]
        and record.get("windowSeconds") == WINDOW_SECONDS
        and record.get("holesFilled") is True
        and (_detected_as_now(record) if language is None else record.get("language") == language)
        and isinstance(record.get("words"), list)
        and (record.get("loopCheck") == LOOP_CHECK or not find_loops(record["words"]))
    )


def words_timings(record: dict[str, Any]) -> dict[str, Any]:
    return {
        "audioSeconds": record["duration"],
        "recognizeSeconds": record.get("recognizeSeconds"),
        "totalSeconds": record.get("totalSeconds"),
        "gpu": record.get("gpu"),
    }
