"""Turns the aligner's output back into every word of the text. No imports, so
the tests can load it without the model's environment."""

from __future__ import annotations


def place_unaligned(output: dict, duration: float) -> list[dict]:
    """The words in order, with the ones the model couldn't time spread evenly
    between their timed neighbors, so no word is dropped."""
    unaligned = {u["index"]: u["text"] for u in output.get("unaligned_words") or []}
    timed = iter(output["chunks"])
    words: list[dict] = []
    for i in range(len(output["chunks"]) + len(unaligned)):
        if i in unaligned:
            words.append({"word": unaligned[i], "start": None, "end": None})
        else:
            chunk = next(timed)
            start, end = chunk["timestamp"]
            words.append({"word": chunk["text"], "start": start, "end": end})
    i = 0
    while i < len(words):
        if words[i]["start"] is not None:
            i += 1
            continue
        j = i
        while j < len(words) and words[j]["start"] is None:
            j += 1
        lo = words[i - 1]["end"] if i > 0 else 0.0
        hi = words[j]["start"] if j < len(words) else duration
        step = max(0.0, hi - lo) / (j - i)
        for k in range(i, j):
            words[k]["start"] = lo + step * (k - i)
            words[k]["end"] = lo + step * (k - i + 1)
        i = j
    return restore_marks(words, output["text"])


def restore_marks(words: list[dict], text: str) -> list[dict]:
    """Put back what the aligner leaves out because it has no sound to time: an
    "&", or the "?" French sets off with a space. Each is a word of its own, as
    in the text: annotations are placed by counting the words between spaces."""
    out: list[dict] = []

    def add_marks(skipped: str, time: float) -> None:
        out.extend({"word": mark, "start": time, "end": time} for mark in skipped.split())

    at = 0
    for word in words:
        found = text.find(word["word"], at)
        if found == -1:
            # Not the text these words are from; better without the marks.
            return words
        add_marks(text[at:found], out[-1]["end"] if out else word["start"])
        out.append(word)
        at = found + len(word["word"])
    if out:
        add_marks(text[at:], out[-1]["end"])
    return out
