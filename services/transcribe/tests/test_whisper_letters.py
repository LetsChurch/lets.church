"""Whisper's settings and output (src/pipeline.py)."""

from __future__ import annotations

from src.pipeline import non_latin_tokens


def test_only_letters_of_other_alphabets_are_left_out():
    # As GPT-2 spells the bytes of "café", " “", "耶", "θ", "ש", "Б" and "あ".
    latin = {"cafÃ©": 0, "ĠâĢľ": 1, "Jesus": 2, "ĠÂ£": 3, "<|zh|>": 4, "Å«": 5}
    others = {"èĢ¶": 10, "Î¸": 11, "×©": 12, "Ð": 13, "ãģĤ": 14, "à¤¨": 15, "ì": 16}
    assert non_latin_tokens(latin | others) == sorted(others.values())
