"""Pipeline helpers shared by the Temporal activity and the seed CLI.

The two callers do the same orchestration — whisper → CTC align → titanet
diarize → wtpsplit segmentation → build camelCase transcript JSON — but
they need different surrounding glue (Temporal heartbeats/progress in the
activity, plain prints in the script). The two stages most prone to silent
drift are the whisper-iter → internal-segment shape and the final JSON
serialization (any field rename here breaks every downstream consumer), so
those live here and are imported by both. The orchestration stays inline at
each call site to keep step-by-step logging / progress / heartbeats local.
"""

from __future__ import annotations

import dataclasses
from collections.abc import Iterable, Iterator, Mapping
from typing import Any

from .spacing import continues_word


def whisper_language_options(language: str | None) -> dict[str, Any]:
    """faster-whisper's language arguments: forced to `language` when given.

    With no language, Whisper detects it by majority over the first five
    30-second windows rather than just the first: a sermon often opens with a
    song, a reading or a greeting in another language. faster-whisper stops at
    the first window above the threshold, so a threshold of 1 makes it vote; an
    odd count keeps a two-language split from tying (a tie goes to the opening
    language). Forcing "en" for everything made it translate non-English
    sermons into English instead of transcribing them, so a language is only
    forced when an editor set one for the upload or it was clear (language.py).
    """
    if language:
        return {"language": language}
    return {"language_detection_segments": 5, "language_detection_threshold": 1.0}


def non_latin_tokens(vocabulary: Mapping[str, int]) -> list[int]:
    """Whisper's tokens for letters of other alphabets, for a recording that's to be
    in English only. Told English, it still writes an interpreter down in Chinese when
    one speaks before there's any English, and then goes on doing it.

    The vocabulary spells a token's bytes as characters, as GPT-2's does.
    """
    printable = [*range(33, 127), *range(161, 173), *range(174, 256)]
    others = (b for b in range(256) if b not in printable)
    byte_of = {chr(b): b for b in printable} | {chr(256 + i): b for i, b in enumerate(others)}

    def starts_other_letter(byte: int) -> bool:
        # Below 0xC6 it's Latin, and 0xE2 is punctuation like the dash.
        return 0xC6 <= byte <= 0xDF or byte in (0xE0, 0xE1) or byte >= 0xE3

    return sorted(
        token
        for spelled, token in vocabulary.items()
        if not spelled.startswith("<|")
        and any(starts_other_letter(byte_of.get(c, 0)) for c in spelled)
    )


def iter_whisper_segments(segments_iter: Iterable[Any]) -> Iterator[dict[str, Any]]:
    """Convert faster-whisper's segment iterator to our internal dict shape.

    Yielded as a generator so callers (the activity) can interleave their own
    side effects between segments — e.g. progress updates derived from
    `seg["end"] / duration`. Eager consumers (the seed CLI) just wrap with
    `list(...)`.
    """
    for seg in segments_iter:
        words: list[dict[str, Any]] = []
        for w in seg.words or []:
            if words and w.word and continues_word(words[-1]["word"], w.word):
                last = words[-1]
                last["word"] += w.word.strip()
                last["end"] = round(w.end, 3)
                last["probability"] = min(last["probability"], round(w.probability, 4))
                continue
            words.append(
                {
                    "word": w.word.strip() if w.word else "",
                    "start": round(w.start, 3),
                    "end": round(w.end, 3),
                    "probability": round(w.probability, 4),
                }
            )
        yield {
            "start": round(seg.start, 3),
            "end": round(seg.end, 3),
            "text": seg.text.strip(),
            "words": words,
        }


def build_whisper_record(
    model: str,
    info: Any,
    segments: Iterable[Any],
    language_clips: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """faster-whisper's own output, before alignment, diarization or segmentation.

    Kept for posterity: every field faster-whisper returns (detected language
    and its probabilities, per-segment tokens, log-probs, no-speech
    probability, words) plus the options it ran with, so transcripts can be
    re-derived or audited later without running whisper again. `languageClips` is
    what Transcribe 2 made of the recording first, when it was asked.
    """
    return {
        "model": model,
        "info": dataclasses.asdict(info),
        "languageClips": language_clips or [],
        "segments": [dataclasses.asdict(seg) for seg in segments],
    }


def build_transcript_json(
    segments: list[dict[str, Any]],
    speaker_vectors: dict[str, list[float]],
    language: str,
    duration: float | None,
    plain_text: str,
    engine: str | None = None,
) -> dict[str, Any]:
    """Serialize internal (snake_case) segment dicts to the camelCase JSON.

    This is the JS-consumed contract — keys are camelCase, dummies dropped,
    `originalStart`/`originalEnd` propagated from CTC alignment when present.
    Mirrored by the zod schema at
    `packages/temporal/src/util/transcript-json.ts::transcriptJsonSchema`.
    """
    json_segments: list[dict[str, Any]] = []
    for seg in segments:
        json_words: list[dict[str, Any]] = []
        for w in seg.get("words", []):
            word_dict: dict[str, Any] = {
                "word": str(w["word"]),
                "start": float(w["start"]),
                "end": float(w["end"]),
                "probability": float(w.get("probability", 1.0)),
                "speaker": w.get("speaker"),
            }
            # `original_*` are populated by `align_segments`; absent on words
            # that fell back to whisper timings (start/end already are the
            # originals there).
            if "original_start" in w:
                word_dict["originalStart"] = float(w["original_start"])
                word_dict["originalEnd"] = float(w["original_end"])
            json_words.append(word_dict)

        # Derive segment-level originals from the words' originals so they
        # survive wtpsplit re-segmentation. Skipped when no word carries them.
        originals = [w for w in json_words if "originalStart" in w]
        seg_dict: dict[str, Any] = {
            "start": float(seg.get("start", 0.0)),
            "end": float(seg.get("end", 0.0)),
            "text": str(seg.get("text", "")),
            "speaker": seg.get("speaker"),
            "paragraphIdx": seg.get("paragraph_idx"),
            "isParagraphStart": seg.get("is_paragraph_start"),
            "words": json_words,
        }
        if originals:
            seg_dict["originalStart"] = originals[0]["originalStart"]
            seg_dict["originalEnd"] = originals[-1]["originalEnd"]
        json_segments.append(seg_dict)

    return {
        "language": language or "en",
        # Which model wrote the words; engines.py names them.
        "engine": engine,
        "duration": duration,
        "text": plain_text,
        "speakerEmbeddings": speaker_vectors,
        "segments": json_segments,
    }
