"""Which of the two speech models is on the GPU.

With both loaded the worker needs an estimated 14-15 GB, too close to a 16 GB
card's limit to assume it fits. So a card that size holds one at a time and
parks the other in host memory, until a run there has shown otherwise. That
changes only speed (2-3 s a swap), never the transcript.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import asynccontextmanager
from typing import Any, Protocol

logger = logging.getLogger(__name__)

KEEP_BOTH_MIN_BYTES = 24 * 10**9


def keep_both_loaded(total_gpu_bytes: int | None, override: str | None = None) -> bool:
    """`override` is MODEL_RESIDENCY: "both" or "swap" forces a mode, so the
    swap path can be tried on a big card. No GPU has nothing to swap."""
    if override in ("both", "swap"):
        return override == "both"
    if override not in (None, "", "auto"):
        raise ValueError(f"MODEL_RESIDENCY must be auto, both or swap, not {override!r}")
    return total_gpu_bytes is None or total_gpu_bytes >= KEEP_BOTH_MIN_BYTES


# Runs a blocking callable while the activity heartbeats.
Runner = Callable[[Callable[[], None]], Awaitable[None]]


class Parkable(Protocol):
    def park(self) -> None: ...

    def close(self) -> None: ...


class EngineResidency:
    """Hands out the GPU to one engine at a time when they can't share it.

    What is loaded is read from the models, not remembered: a job that failed
    halfway through a swap leaves the next one to finish it.
    """

    def __init__(self, whisper: Any, cohere_transcribe_2: Parkable, keep_both: bool):
        # CTranslate2's own handle: has unload_model, load_model, model_is_loaded.
        self._whisper = whisper
        self._cohere_transcribe_2 = cohere_transcribe_2
        self._keep_both = keep_both
        self._lock = asyncio.Lock()

    @asynccontextmanager
    async def whisper(self, run: Runner) -> AsyncGenerator[None]:
        async with self._holding(run, self._load_whisper):
            yield

    @asynccontextmanager
    async def cohere_transcribe_2(self, run: Runner) -> AsyncGenerator[None]:
        async with self._holding(run, self._park_whisper):
            yield

    @asynccontextmanager
    async def _holding(self, run: Runner, swap: Callable[[], None]) -> AsyncGenerator[None]:
        if self._keep_both:
            yield
            return
        async with self._lock:
            await run(swap)
            yield

    def _load_whisper(self) -> None:
        if not self._whisper.model_is_loaded:
            try:
                self._cohere_transcribe_2.park()
            except Exception:
                # Whisper is the fallback, so it mustn't depend on the other
                # engine working. Ending its process frees the GPU too.
                logger.exception("Transcribe 2 failed to park; stopping it")
                self._cohere_transcribe_2.close()
            self._whisper.load_model()

    def _park_whisper(self) -> None:
        # Transcribe 2 moves itself back onto the GPU when it's next used.
        if self._whisper.model_is_loaded:
            self._whisper.unload_model(to_cpu=True)
