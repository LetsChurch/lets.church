"""align_segments never fails a transcript over word timing.

Needs torch, so CI's torch-free test job skips it; run it in the full env
(`uv run pytest`).
"""

from __future__ import annotations

from typing import Any, cast

import pytest

torch = pytest.importorskip("torch")
np = pytest.importorskip("numpy")

from src.alignment import MAX_ALIGN_SEGMENT_SECONDS, AlignModel, align_segments  # noqa: E402
from src.audio import SAMPLE_RATE  # noqa: E402

VOCAB = "-|abcdefghijklmnopqrstuvwxyz"


class FakeModel:
    """Stands in for wav2vec2: records each input length, then raises or
    returns uniform emissions (one frame per 320 samples, like wav2vec2)."""

    def __init__(self, error: Exception | None = None) -> None:
        self.error = error
        self.input_samples: list[int] = []

    def __call__(self, chunk):
        self.input_samples.append(chunk.shape[1])
        if self.error is not None:
            raise self.error
        frames = chunk.shape[1] // 320
        return torch.zeros(1, frames, len(VOCAB)), None


def make_am(model: FakeModel) -> AlignModel:
    return AlignModel(
        # Duck-typed stand-in for the torch module.
        model=cast(Any, model),
        dictionary={c: i for i, c in enumerate(VOCAB)},
        blank_id=0,
        device="cpu",
    )


def seg(start: float, end: float, text: str = "hello world") -> dict:
    words = text.split()
    step = (end - start) / len(words)
    return {
        "start": start,
        "end": end,
        "text": text,
        "words": [
            {"word": w, "start": start + i * step, "end": start + (i + 1) * step}
            for i, w in enumerate(words)
        ],
    }


def audio(seconds: float):
    return np.zeros(int(seconds * SAMPLE_RATE), dtype=np.float32)


def test_long_segment_keeps_whisper_timings_without_running_the_model():
    model = FakeModel()
    long = seg(0.0, MAX_ALIGN_SEGMENT_SECONDS + 400)
    out = align_segments(audio(MAX_ALIGN_SEGMENT_SECONDS + 400), [long], make_am(model))
    assert out == [long]
    assert model.input_samples == []


def test_normal_segment_is_still_aligned():
    model = FakeModel()
    short = seg(0.0, 5.0)
    out = align_segments(audio(5.0), [short], make_am(model))
    assert model.input_samples == [5 * SAMPLE_RATE]
    assert [w["word"] for w in out[0]["words"]] == ["hello", "world"]


@pytest.mark.parametrize(
    "error",
    [
        torch.OutOfMemoryError("CUDA out of memory. Tried to allocate 13.34 GiB."),
        RuntimeError("cuDNN error: CUDNN_STATUS_ALLOC_FAILED"),
        RuntimeError("CUDA error: out of memory"),
    ],
)
def test_oom_falls_back_per_segment_and_keeps_going(error):
    model = FakeModel(error)
    segments = [seg(0.0, 5.0), seg(5.0, 10.0, "good morning")]
    out = align_segments(audio(10.0), segments, make_am(model))
    assert out == segments
    assert len(model.input_samples) == 2


def test_other_model_errors_still_raise():
    model = FakeModel(RuntimeError("CUDA error: an illegal memory access was encountered"))
    with pytest.raises(RuntimeError, match="illegal memory access"):
        align_segments(audio(5.0), [seg(0.0, 5.0)], make_am(model))
