import asyncio

import pytest

from src.residency import EngineResidency, keep_both_loaded


class FakeWhisper:
    def __init__(self, gpu):
        self.gpu = gpu
        gpu.add("whisper")

    @property
    def model_is_loaded(self):
        return "whisper" in self.gpu

    def load_model(self):
        self.gpu.add("whisper")

    def unload_model(self, to_cpu):
        assert to_cpu
        self.gpu.discard("whisper")


class FakeCohereTranscribe2:
    broken = False

    def __init__(self, gpu):
        self.gpu = gpu

    def run(self):
        self.gpu.add("cohere_transcribe_2")

    def park(self):
        if self.broken:
            raise RuntimeError("no weights")
        self.gpu.discard("cohere_transcribe_2")

    def close(self):
        self.gpu.discard("cohere_transcribe_2")


async def run_now(fn):
    fn()


def make(keep_both):
    gpu: set[str] = set()
    whisper, cohere_transcribe_2 = FakeWhisper(gpu), FakeCohereTranscribe2(gpu)
    return gpu, cohere_transcribe_2, EngineResidency(whisper, cohere_transcribe_2, keep_both)


def test_swapping_never_has_both_on_the_gpu():
    async def scenario():
        gpu, cohere_transcribe_2, engines = make(keep_both=False)
        for _ in range(2):
            async with engines.cohere_transcribe_2(run_now):
                cohere_transcribe_2.run()
                assert gpu == {"cohere_transcribe_2"}
            async with engines.whisper(run_now):
                assert gpu == {"whisper"}

    asyncio.run(scenario())


def test_swapping_makes_the_other_job_wait():
    async def scenario():
        gpu, cohere_transcribe_2, engines = make(keep_both=False)
        order = []

        async def with_cohere_transcribe_2():
            async with engines.cohere_transcribe_2(run_now):
                cohere_transcribe_2.run()
                await asyncio.sleep(0.01)
                order.append(set(gpu))

        async def with_whisper():
            async with engines.whisper(run_now):
                await asyncio.sleep(0.01)
                order.append(set(gpu))

        await asyncio.gather(with_cohere_transcribe_2(), with_whisper())
        assert order == [{"cohere_transcribe_2"}, {"whisper"}]

    asyncio.run(scenario())


def test_a_failed_job_leaves_the_next_one_able_to_swap():
    async def scenario():
        gpu, cohere_transcribe_2, engines = make(keep_both=False)
        with pytest.raises(RuntimeError):
            async with engines.cohere_transcribe_2(run_now):
                cohere_transcribe_2.run()
                raise RuntimeError("out of memory")
        async with engines.whisper(run_now):
            assert gpu == {"whisper"}

    asyncio.run(scenario())


def test_whisper_comes_back_when_cohere_transcribe_2_cannot_park():
    async def scenario():
        gpu, cohere_transcribe_2, engines = make(keep_both=False)
        async with engines.cohere_transcribe_2(run_now):
            cohere_transcribe_2.run()
            cohere_transcribe_2.broken = True
        async with engines.whisper(run_now):
            assert gpu == {"whisper"}

    asyncio.run(scenario())


def test_keeping_both_moves_nothing():
    async def scenario():
        gpu, cohere_transcribe_2, engines = make(keep_both=True)
        async with engines.cohere_transcribe_2(run_now):
            cohere_transcribe_2.run()
        async with engines.whisper(run_now):
            assert gpu == {"whisper", "cohere_transcribe_2"}

    asyncio.run(scenario())


def test_the_mode_follows_the_card_unless_forced():
    assert keep_both_loaded(32 * 10**9)
    assert not keep_both_loaded(16 * 10**9)
    assert keep_both_loaded(None)
    assert not keep_both_loaded(32 * 10**9, "swap")
    assert keep_both_loaded(16 * 10**9, "both")
    assert keep_both_loaded(32 * 10**9, "auto")
    with pytest.raises(ValueError):
        keep_both_loaded(None, "always")
