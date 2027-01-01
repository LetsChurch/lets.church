"""Jobs take turns on the GPU, and give theirs up however they end."""

import asyncio

import pytest

from src.gpu_turn import GpuTurn, GpuTurns, WorkerStoppingError


async def never() -> None:
    await asyncio.Event().wait()


def turn_of(
    turns: GpuTurns,
    beats: list[str] | None = None,
    interval_s: float = 60.0,
    stopping=never,
    priority: int | None = None,
) -> GpuTurn:
    heartbeat = (beats if beats is not None else []).append
    return turns.turn(heartbeat, lambda _line: None, stopping, priority, interval_s)


def test_one_job_at_a_time_in_the_order_they_asked():
    async def scenario():
        turns = GpuTurns()
        on_gpu = 0
        order: list[int] = []

        async def job(name: int) -> None:
            nonlocal on_gpu
            turn = turn_of(turns)
            await turn.take()
            on_gpu += 1
            assert on_gpu == 1
            order.append(name)
            await asyncio.sleep(0.01)
            on_gpu -= 1
            turn.release()

        await asyncio.gather(*(job(name) for name in range(4)))
        assert order == [0, 1, 2, 3]

    asyncio.run(scenario())


def test_a_new_upload_goes_before_the_archive():
    async def scenario():
        turns = GpuTurns()
        order: list[str] = []
        first = turn_of(turns, priority=5)
        await first.take()

        async def job(name: str, priority: int | None) -> None:
            turn = turn_of(turns, priority=priority)
            await turn.take()
            order.append(name)
            turn.release()

        jobs = []
        for name, priority in [("archive 1", 5), ("archive 2", 5), ("no say", None), ("new", 1)]:
            jobs.append(asyncio.create_task(job(name, priority)))
            await asyncio.sleep(0.01)
        first.release()
        await asyncio.gather(*jobs)
        assert order == ["new", "no say", "archive 1", "archive 2"]

    asyncio.run(scenario())


def test_a_stream_of_new_uploads_doesnt_hold_up_the_archive_for_good():
    async def scenario():
        turns = GpuTurns()
        order: list[int] = []
        busy = turn_of(turns)
        await busy.take()

        async def job(priority: int) -> None:
            turn = turn_of(turns, priority=priority)
            await turn.take()
            order.append(priority)
            await asyncio.sleep(0)
            turn.release()

        async def slot() -> None:
            for _ in range(40):
                await job(1)

        archive = asyncio.create_task(job(5))
        await asyncio.sleep(0.01)
        slots = [asyncio.create_task(slot()) for _ in range(2)]
        await asyncio.sleep(0.01)
        busy.release()
        await asyncio.gather(archive, *slots)
        assert 15 <= order.index(5) <= 20

    asyncio.run(scenario())


def test_taking_or_releasing_twice_is_harmless():
    async def scenario():
        turns = GpuTurns()
        first, second = turn_of(turns), turn_of(turns)
        first.release()
        await first.take()
        await first.take()
        first.release()
        await second.take()
        first.release()
        third = asyncio.create_task(turn_of(turns).take())
        await asyncio.sleep(0.01)
        assert not third.done(), "the first job can't give up the second's turn"
        second.release()
        await third

    asyncio.run(scenario())


def test_a_waiting_job_heartbeats_and_counts_its_wait():
    async def scenario():
        turns = GpuTurns()
        beats: list[str] = []
        first, second = turn_of(turns), turn_of(turns, beats, interval_s=0.01)
        await first.take()
        waiting = asyncio.create_task(second.take())
        await asyncio.sleep(0.1)
        first.release()
        await waiting
        assert len(beats) >= 3
        assert second.waited_seconds >= 0.09
        assert first.waited_seconds < 0.05
        so_far = len(beats)
        await asyncio.sleep(0.05)
        assert len(beats) == so_far, "it stops once it has the GPU"

    asyncio.run(scenario())


@pytest.mark.parametrize("handed_over", [False, True])
def test_a_job_cancelled_while_waiting_doesnt_keep_the_gpu(handed_over):
    async def scenario():
        turns = GpuTurns()
        first, second, third = (turn_of(turns) for _ in range(3))
        await first.take()
        waiting = asyncio.create_task(second.take())
        after = asyncio.create_task(third.take())
        await asyncio.sleep(0)
        if handed_over:
            # Cancelled just as its turn comes, before it can run.
            first.release()
        waiting.cancel()
        with pytest.raises(asyncio.CancelledError):
            await waiting
        second.release()
        first.release()
        await asyncio.wait_for(after, 1)

    asyncio.run(scenario())


@pytest.mark.parametrize("on_gpu", [False, True])
def test_a_stopping_worker_hands_back_the_jobs_that_arent_on_the_gpu(on_gpu):
    async def scenario():
        turns, stop = GpuTurns(), asyncio.Event()

        async def stopping() -> None:
            await stop.wait()

        first, second = turn_of(turns, stopping=stopping), turn_of(turns, stopping=stopping)
        if on_gpu:
            await first.take()
            waiting = asyncio.create_task(second.take())
            await asyncio.sleep(0.01)
            stop.set()
        else:
            stop.set()
            waiting = asyncio.create_task(second.take())
        with pytest.raises(WorkerStoppingError):
            await asyncio.wait_for(waiting, 1)
        # The one on it keeps it, and the one sent away left nothing behind.
        await first.take() if on_gpu else None
        first.release()
        await asyncio.wait_for(turn_of(turns).take(), 1)

    asyncio.run(scenario())
