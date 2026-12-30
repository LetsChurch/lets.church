"""The raw whisper record keeps every field faster-whisper returns."""

from __future__ import annotations

import json
from dataclasses import dataclass, field

from src.pipeline import build_whisper_record


@dataclass
class Word:
    start: float
    end: float
    word: str
    probability: float


@dataclass
class Segment:
    id: int
    start: float
    end: float
    text: str
    tokens: list[int]
    avg_logprob: float
    no_speech_prob: float
    words: list[Word] | None


@dataclass
class Options:
    beam_size: int
    vad_filter: bool


@dataclass
class Info:
    language: str
    language_probability: float
    duration: float
    all_language_probs: list[tuple[str, float]] | None
    transcription_options: Options
    vad_options: dict = field(default_factory=dict)


def test_whisper_record_round_trips_through_json():
    info = Info(
        language="sv",
        language_probability=0.97,
        duration=12.5,
        all_language_probs=[("sv", 0.97), ("no", 0.02)],
        transcription_options=Options(beam_size=5, vad_filter=True),
    )
    seg = Segment(
        id=1,
        start=0.0,
        end=1.2,
        text=" Hej på er",
        tokens=[50364, 4237],
        avg_logprob=-0.21,
        no_speech_prob=0.01,
        words=[Word(0.0, 0.4, " Hej", 0.99)],
    )

    record = json.loads(
        json.dumps(build_whisper_record("large-v2", info, [seg], [{"language": "de"}]))
    )

    assert record["model"] == "large-v2"
    assert record["languageClips"] == [{"language": "de"}]
    assert record["info"]["language"] == "sv"
    assert record["info"]["all_language_probs"] == [["sv", 0.97], ["no", 0.02]]
    assert record["info"]["transcription_options"] == {"beam_size": 5, "vad_filter": True}
    assert record["segments"][0]["tokens"] == [50364, 4237]
    assert record["segments"][0]["text"] == " Hej på er"
    assert record["segments"][0]["words"][0] == {
        "start": 0.0,
        "end": 0.4,
        "word": " Hej",
        "probability": 0.99,
    }
