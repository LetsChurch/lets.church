"""Whisper is forced to an editor's language, and detects one otherwise."""

from __future__ import annotations

from src.pipeline import whisper_language_options


def test_forces_the_given_language() -> None:
    assert whisper_language_options("sv") == {"language": "sv"}


def test_detects_by_majority_without_one() -> None:
    expected = {"language_detection_segments": 5, "language_detection_threshold": 1.0}
    assert whisper_language_options(None) == expected
    assert whisper_language_options("") == expected
