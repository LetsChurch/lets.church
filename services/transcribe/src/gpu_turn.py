"""Jobs take turns on the GPU.

A worker can run several jobs at once (MAX_CONCURRENT_ACTIVITY_TASK_EXECUTIONS), so
that one downloads or uploads while another is on the GPU. Only one is on it at a
time: the models take one job each, and the memory is sized for that.
"""

from __future__ import annotations

import asyncio
import heapq
import time
from collections.abc import Awaitable, Callable
from itertools import count

# Temporal's, for a job without one. Lower goes first.
DEFAULT_PRIORITY = 3
# How many later jobs can go ahead of one, for each step they're more urgent. Without an
# end to it, a long import could keep a job waiting until its time limit.
AHEAD_PER_STEP = 5


class WorkerStoppingError(RuntimeError):
    """The worker was told to stop before the job's turn came, so another worker should
    have it. Waiting here could take all the time the worker has left to finish in."""


class GpuTurns:
    """The most urgent job goes next, as in Temporal's queue, and then the one that
    asked first. A new upload mustn't wait for the archive's jobs, but those do get
    their turn."""

    def __init__(self) -> None:
        self._taken = False
        self._asked = count()
        self._waiting: list[tuple[int, int, asyncio.Future[None]]] = []

    def ask(self, priority: int) -> asyncio.Future[None]:
        """Done once the GPU is the caller's, to `pass_on` after. Cancel it to leave."""
        turn: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        asked = next(self._asked)
        if self._taken:
            place = asked + priority * AHEAD_PER_STEP
            heapq.heappush(self._waiting, (place, asked, turn))
        else:
            self._taken = True
            turn.set_result(None)
        return turn

    def pass_on(self) -> None:
        while self._waiting:
            *_, turn = heapq.heappop(self._waiting)
            if not turn.cancelled():
                turn.set_result(None)
                return
        self._taken = False

    def turn(
        self,
        heartbeat: Callable[[str], None],
        log: Callable[[str], None],
        stopping: Callable[[], Awaitable[object]],
        priority: int | None = None,
        interval_s: float = 30.0,
    ) -> GpuTurn:
        """`stopping` returns when the worker is told to stop."""
        return GpuTurn(self, heartbeat, log, stopping, priority or DEFAULT_PRIORITY, interval_s)


class GpuTurn:
    """One job's turn: `take` it before the first step on the GPU, and `release` it
    after the last, or when the job fails. Both can be called again."""

    def __init__(
        self,
        turns: GpuTurns,
        heartbeat: Callable[[str], None],
        log: Callable[[str], None],
        stopping: Callable[[], Awaitable[object]],
        priority: int,
        interval_s: float,
    ):
        self._turns = turns
        self._heartbeat = heartbeat
        self._log = log
        self._stopping = stopping
        self._priority = priority
        self._interval_s = interval_s
        self._holding = False
        self._taken_at = 0.0
        # How long it took to get, which is no part of what the job costs.
        self.waited_seconds = 0.0

    async def take(self) -> None:
        if self._holding:
            return
        started = time.monotonic()
        turn = self._turns.ask(self._priority)
        stopping = asyncio.ensure_future(self._stopping())
        beating = asyncio.create_task(self._keep_beating())
        try:
            # Lets `stopping` say so first, when the GPU is free.
            await asyncio.sleep(0)
            await asyncio.wait({turn, stopping}, return_when=asyncio.FIRST_COMPLETED)
            self._holding = turn.done() and not stopping.done()
        finally:
            beating.cancel()
            stopping.cancel()
            # It may have come just as this was cancelled.
            if not self._holding and not turn.cancel():
                self._turns.pass_on()
        if not self._holding:
            raise WorkerStoppingError("the worker is stopping")
        self._taken_at = time.monotonic()
        waited = self._taken_at - started
        self.waited_seconds += waited
        self._log(f"GPU turn: waited {waited:.1f}s")

    def release(self) -> None:
        if self._holding:
            self._holding = False
            self._turns.pass_on()
            self._log(f"GPU turn over: {time.monotonic() - self._taken_at:.1f}s")

    async def _keep_beating(self) -> None:
        # The jobs ahead can take longer than Temporal's heartbeat timeout.
        while True:
            self._heartbeat("waiting for the GPU")
            await asyncio.sleep(self._interval_s)
