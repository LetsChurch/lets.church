import sys
import textwrap

import pytest

from src.cohere_transcribe_2 import CohereTranscribe2, CohereTranscribe2Error, UntimedWordsError

# Speaks server.py's protocol without a model. The wav's name says what to do.
SERVER = textwrap.dedent(
    """
    import json, os, sys
    print("a library's banner", file=sys.stderr)
    def reply(**message): print(json.dumps(message), flush=True)
    for line in sys.stdin:
        request = json.loads(line)
        if request["op"] == "park":
            reply(parked=True)
        elif request["wav"] == "crash":
            sys.exit(3)
        elif request["wav"] == "error":
            reply(error="out of memory")
        elif request["wav"] == "hang":
            reply(progress=0.5)
            import time; time.sleep(60)
        elif request["wav"] == "garbage":
            print("not json", flush=True)
        else:
            reply(progress=0.5)
            reply(progress=1.0)
            word = {"word": request["language"], "start": 0, "end": os.getpid()}
            reply(results=[[word] for _ in request["clips"] or [None]], seconds=1.5,
                  untimedShares=[
                      0.5 if request["wav"] == "untimed" and not (c and c[0] == 100) else 0.1
                      for c in request["clips"] or [None]
                  ])
    """
)


@pytest.fixture
def engine():
    client = CohereTranscribe2([sys.executable, "-c", SERVER])
    yield client
    client.close()


def pid(engine):
    [[word], *_], _ = engine.transcribe("a.wav", "en", 180)
    return word["end"]


def test_returns_words_time_and_progress(engine):
    progress = []
    results, seconds = engine.transcribe(
        "a.wav", "es", 180, clips=[(0, 1), (5, 6)], on_progress=progress.append
    )
    assert [[w["word"] for w in clip] for clip in results] == [["es"], ["es"]]
    assert seconds == 1.5
    assert progress == [0.5, 1.0]


def test_made_up_times_are_refused_except_in_short_clips(engine):
    with pytest.raises(UntimedWordsError, match="50%"):
        engine.transcribe("untimed", "sv", 180)
    engine.transcribe("untimed", "sv", 180, clips=[(0, 1)])
    with pytest.raises(UntimedWordsError):
        engine.transcribe("untimed", "sv", 180, clips=[(0, 1), (5, 65)])


def test_a_clip_with_made_up_times_does_not_cost_the_others_their_words(engine):
    clips = [(0, 1), (5, 65), (100, 160)]
    results, _ = engine.transcribe("untimed", "sv", 180, clips=clips, drop_untimed=True)
    assert [len(clip) for clip in results] == [1, 0, 1]


def test_one_process_serves_every_request(engine):
    first = pid(engine)
    engine.park()
    assert pid(engine) == first


def test_a_failed_request_keeps_the_process(engine):
    first = pid(engine)
    with pytest.raises(CohereTranscribe2Error, match="out of memory"):
        engine.transcribe("error", "en", 180)
    assert pid(engine) == first


@pytest.mark.parametrize("wav", ["crash", "garbage"])
def test_a_broken_process_is_replaced(engine, wav):
    first = pid(engine)
    with pytest.raises(CohereTranscribe2Error):
        engine.transcribe(wav, "en", 180)
    assert pid(engine) != first


def test_a_hung_process_is_stopped():
    client = CohereTranscribe2([sys.executable, "-c", SERVER], stall_seconds=0.5)
    with pytest.raises(CohereTranscribe2Error, match="exited"):
        client.transcribe("hang", "en", 180)
    client.close()


def test_a_missing_interpreter_is_an_error():
    with pytest.raises(CohereTranscribe2Error):
        CohereTranscribe2(["/nope/python"]).transcribe("a.wav", "en", 180)


def test_parking_before_first_use_starts_nothing():
    CohereTranscribe2(["/nope/python"]).park()
