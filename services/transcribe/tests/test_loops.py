from __future__ import annotations

import pytest

from src.engines import transcript_problem
from src.loops import (
    bare,
    both_may_be_stuck,
    find_loops,
    hears_past_repeats,
    loop_span,
    may_be_stuck,
    replace_loop,
)


def _words(text: str, start: float = 0.0, each: float = 0.5) -> list[dict]:
    return [
        {"word": w, "start": start + i * each, "end": start + (i + 1) * each}
        for i, w in enumerate(text.split())
    ]


def _text(words: list[dict]) -> str:
    return " ".join(w["word"] for w in words)


def _redo(before: str, stuck: str, after: str, heard: str, speech=None, **options) -> str:
    """The transcript once Whisper has heard `heard` where the model was stuck."""
    words = _words(f"{before} {stuck} {after}")
    [loop] = find_loops(words)
    span = loop_span(words, loop, words[-1]["end"])
    listened = _words(heard, span[0], (span[1] - span[0]) / max(1, len(heard.split())))
    if speech is None:
        # For about as long as what's heard.
        speech = [(span[0], min(span[1], span[0] + max(2.0, len(listened) * 0.5)))]
    out = replace_loop(words, loop, span, listened, speech, **options)
    assert all(a["end"] <= b["start"] + 1e-6 for a, b in zip(out, out[1:], strict=False))
    return _text(out)


@pytest.mark.parametrize(
    "stuck",
    [
        # From real transcripts. The first is of a Spanish sermon with an interpreter.
        "No," + " no," * 144 + " no,,,,,,,, no," + "," * 200,
        "I'm gonna be honest with you. " * 13,
        "I'm just gonna go with this weird " * 6,
        "No, " * 20 + ", " * 300,
        ". " * 6,
    ],
)
def test_finds_where_the_model_is_stuck(stuck):
    words = _words(f"podamos descansar {stuck} Voy a pedirle al pastor")
    [loop] = find_loops(words)
    assert _text(words[: loop.first]) == "podamos descansar"
    assert _text(words[loop.after :]) == "Voy a pedirle al pastor"


@pytest.mark.parametrize(
    "text",
    [
        "Holy, holy, holy, Lord God Almighty",
        "Amen, amen, I say to you",
        "It is finished. It is finished. It is finished. It is finished.",
        "no, no, no, no, that is not what he said",
        "praise him in the sanctuary praise him in the heavens " * 5,
        "to him who made the sun his love endures forever to him who made the moon "
        "his love endures forever to him who made the stars his love endures forever",
        "Wait ... and then he said, well... no.",
        "",
    ],
)
def test_ordinary_repetition_is_not_looked_at(text):
    assert find_loops(_words(text)) == []


def test_marks_near_a_loop_are_part_of_it_but_not_another_loop():
    words = _words("and " + "no, " * 9 + "no,,,,,,, no, " + ", " * 9 + "then")
    [loop] = find_loops(words)
    assert (loop.first, loop.after, loop.phrase) == (1, len(words) - 1, ["no"])
    words = _words("and " + "no, " * 9 + "and so " + "yes, " * 9 + "then")
    assert [(loop.first, loop.after, loop.phrase) for loop in find_loops(words)] == [
        (1, 10, ["no"]),
        (12, 21, ["yes"]),
    ]


def test_puts_what_whisper_heard_in_its_place():
    heard = "y animarnos. No, no me van a hacer eso. Podemos ver a Dios. Voy a"
    assert _redo("descansar y animarnos.", "No, " * 40, "Voy a pedirle", heard) == (
        "descansar y animarnos. No, no me van a hacer eso. Podemos ver a Dios. Voy a pedirle"
    )


def test_a_loop_at_either_end():
    assert _redo("", "so " * 9, "Good morning.", "Welcome.") == "Welcome. Good morning."
    assert _redo("Go in peace.", "so " * 9, "", "Amen.") == "Go in peace. Amen."
    assert _redo("", "so " * 9, "", "Amen.") == "Amen."


def test_marks_that_end_the_transcript():
    words = _words("we said world,,,,,,,, " + ", " * 9)
    [loop] = find_loops(words)
    assert _text(words[loop.first : loop.after]) == "world,,,,,,,, , , , , , , , , ,"
    assert loop_span(words, loop, 60.0) == (6.0, 36.0)


def test_a_few_repeats_do_not_make_many_real():
    assert _redo("And", "no, " * 157, "then", "No, no, no.") == "And No, no, no. then"


def test_the_words_beside_the_loop_can_be_said_again_in_it():
    words = _words("Worship the Lord. " + "no, " * 30 + "God is good")
    [loop] = find_loops(words)
    heard = [*_words("The Lord is my shepherd", 4.5), *_words("for God is good", 8.0)]
    out = replace_loop(words, loop, loop_span(words, loop, 60.0), heard, [(4.5, 10.0)])
    assert _text(out) == "Worship the Lord. The Lord is my shepherd for God is good God is good"


def test_marks_between_the_repeats_do_not_hide_them():
    stuck = "no, no, , no, , , no, no, , no, no, no, , , , no, no, no, , no, , no,"
    words = _words(f"and {stuck} then")
    [loop] = find_loops(words)
    assert (loop.first, loop.after, loop.phrase) == (1, len(words) - 1, ["no"])


@pytest.mark.parametrize("last", ["said", "said,,,,,,,,"])
def test_what_was_said_while_the_model_wrote_only_marks(last):
    # Marks of their own have no time.
    marks = [{"word": ",", "start": 1.0, "end": 1.0}] * 40
    words = [*_words(f"he {last}"), *marks, *_words("then we go", 16.0)]
    [loop] = find_loops(words)
    span = loop_span(words, loop, 60.0)
    assert span == (1.0, 16.0)
    heard = _words("said that God is good to all who call on him", 0.7, 1.0)
    out = replace_loop(words, loop, span, heard, [(1.5, 11.0)])
    assert _text(out).replace("said,", "said") == (
        "he said that God is good to all who call on him then we go"
    )
    out = replace_loop(words, loop, span, [], [(1.5, 11.0)])
    assert _text(out).replace("said,", "said") == "he said , then we go"


def test_nothing_takes_its_place_when_nobody_speaks():
    stuck = "I'm gonna be honest with you. " * 13
    assert _redo("Hello.", stuck, "Good morning.", "", speech=[]) == "Hello. Good morning."


@pytest.mark.parametrize(
    ("said", "heard"),
    [
        ("Stay home if you can. " * 9, "Stay home if you can. " * 9),
        # A congregation, of which Whisper left some out.
        ("we love you Lord " * 11, "We love you, Lord. " * 4 + "We love you. We bless you."),
        # And one taken from the middle of the phrase.
        ("you Lord we love " * 6, "We love you Lord. We love you Lord. We love you"),
        # The two spell it differently.
        ("Hallelujah! " * 8, "Alleluia, " * 8),
        ("Job, " * 6, "Job, job, job, job."),
        ("He is worthy. " * 8, "He's worthy. " * 4),
        ("Hallelujah! " * 8, "Alleluia, " * 3),
        ("Hallelujah! " * 8, "All of you Hallaloo Hallaloo Hallaloo"),
        ("Hallelujah! " * 8, "할렐루야 " * 4),
        # It can skip one altogether, though someone was speaking.
        ("Hallelujah. " * 10, ""),
        ("Hallelujah. " * 10, "..."),
    ],
)
def test_real_repetition_stays_as_it_was(said, heard):
    said = said.strip()
    assert _redo("And then:", said, "Let us pray.", heard) == f"And then: {said} Let us pray."


def test_a_hymn_counts_though_no_voice_is_detected_in_it():
    chorus = "Hallelujah! " * 8
    out = _redo("Sing:", chorus, "Let us pray.", "Alleluia, " * 8, speech=[])
    assert out == f"Sing: {chorus}Let us pray."
    heard = "Holy is the Lord God Almighty."
    out = _redo("Sing:", "Holy, " * 8, "Let us pray.", heard, speech=[])
    assert out == f"Sing: {heard} Let us pray."


def test_a_chorus_with_a_run_of_marks_stays():
    said = "Hallelujah, " * 12 + "Hallelujah,,,,,,,,"
    out = _redo("Sing:", said, "Let us pray.", "Hallelujah! " * 5)
    assert out == "Sing: " + "Hallelujah, " * 13 + "Let us pray."


@pytest.mark.parametrize(
    ("said", "kept"),
    [("Hallelujah. " * 10, "Hallelujah. " * 10), ("world,,,,,,,, ", "world, ")],
)
@pytest.mark.parametrize("each", [0.5, 0.1])
def test_what_whisper_misses_stays_when_it_hears_the_words_beside_it(said, kept, each):
    words = _words(f"And we sing together: {said}Let us pray.", each=each)
    [loop] = find_loops(words)
    span = loop_span(words, loop, 60.0)
    # Timed into the loop a little.
    heard = [{"word": "together:", "start": span[0] - each, "end": span[0] + 0.05}]
    out = replace_loop(words, loop, span, heard, [(0.0, 60.0)])
    assert _text(out) == f"And we sing together: {kept}Let us pray."


def test_words_across_the_ends_of_the_loop_are_kept():
    words = _words("we said " + "no, " * 20 + "then")
    [loop] = find_loops(words)
    heard = [
        {"word": "said", "start": 0.4, "end": 1.1},
        {"word": "Dios", "start": 0.8, "end": 1.3},
        {"word": "es", "start": 1.3, "end": 2.0},
        {"word": "bueno", "start": 10.5, "end": 11.2},
        {"word": "then", "start": 10.9, "end": 11.6},
    ]
    out = replace_loop(words, loop, loop_span(words, loop, 12.0), heard, [(0.8, 2.0), (10.5, 12.0)])
    assert _text(out) == "we said Dios es bueno then"
    assert [(w["start"], w["end"]) for w in out[2:5]] == [(1.0, 1.3), (1.3, 2.0), (10.5, 11.0)]


@pytest.mark.parametrize("chorus", ["Hallelujah! " * 5, ""])
def test_only_what_was_heard_during_the_loop_counts(chorus):
    # The model also missed what came after. That's a hole, for later.
    words = [*_words("Sing: " + "Hallelujah! " * 8), *_words("Let us pray.", 30.0)]
    [loop] = find_loops(words)
    span = loop_span(words, loop, 60.0)
    assert span == (0.5, 4.5)
    later = _words("Please be seated. " + "Amen. " * 9, 5.0)
    heard = [*_words(chorus, 0.5, 0.8), *later]
    assert replace_loop(words, loop, span, heard, [(0.0, 60.0)]) == words
    heard = [*_words("Dios es bueno siempre.", 0.5), *later]
    out = replace_loop(words, loop, span, heard, [(0.0, 60.0)])
    assert _text(out) == "Sing: Dios es bueno siempre. Let us pray."


def test_nobody_says_it_that_fast():
    words = [*_words("no, " * 60, 0.5, 0.05), *_words("Let us pray.", 32.0)]
    [loop] = find_loops(words)
    span = loop_span(words, loop, 60.0)
    assert span == (0.0, 32.0)
    heard = _words("No, no me van a hacer eso.", 0.5, 0.7)
    out = replace_loop(words, loop, span, heard, [(0.5, 5.5)])
    assert _text(out) == "No, no me van a hacer eso. Let us pray."
    # It may be real all the same.
    assert replace_loop(words, loop, span, _words("No, " * 9, 0.5, 2.0), []) == words


@pytest.mark.parametrize("each", [0.01, 0.0])
def test_a_loop_in_no_time_goes_when_whisper_hears_only_what_is_around_it(each):
    words = [*_words("he told them"), *_words("no, " * 40, 1.5, each)]
    words += _words("and then he left", words[-1]["end"])
    [loop] = find_loops(words)
    heard = _words("he told them and then he left")
    out = replace_loop(words, loop, loop_span(words, loop, 9.0), heard, [(0.0, 9.0)])
    assert _text(out) == "he told them and then he left"


@pytest.mark.parametrize(
    ("stuck", "heard"), [("no, ", "Yo yo lo lo hago todo"), ("the, ", "He, he said")]
)
def test_another_short_word_is_not_another_spelling(stuck, heard):
    assert _redo("Y dijo", stuck * 40, "then", heard) == f"Y dijo {heard} then"


def test_marks_further_on_do_not_count_against_a_chorus():
    words = _words("Sing " + "Hallelujah, " * 12 + "and we thank you today ,,,,,,, Amen")
    chorus, marks = find_loops(words)
    assert (chorus.after, marks.phrase) == (13, [])
    span = loop_span(words, chorus, 60.0)
    heard = _words("Hallelujah. " * 4 + "and we thank you today", 0.5, 1.5)
    assert replace_loop(words, chorus, span, heard, [(0.0, 60.0)]) == words


def test_a_repeat_from_whisper_does_not_replace_marks():
    out = _redo("we said", ", " * 60, "then", "thank you. " * 12)
    assert out == "we said , then"


def test_marks_that_whisper_sets_apart_are_kept():
    heard = "— Peter & Paul went . Est-ce vrai ? Oui !"
    assert _redo("So", "no, " * 20, "then", heard) == f"So {heard[2:]} then"


def test_a_repeated_number_is_not_another_spelling():
    assert _redo("So", "no, " * 20, "then", "7 7 is it") == "So 7 7 is it then"


def test_a_word_before_the_loop_is_not_doubled_across_a_mark():
    words = _words("we sing together — " + "no, " * 20 + "then", each=1.0)
    [loop] = find_loops(words)
    heard = _words("together Dios es bueno", 3.9)
    out = replace_loop(words, loop, loop_span(words, loop, 60.0), heard, [(0.0, 8.0)])
    assert _text(out) == "we sing together — Dios es bueno then"


def test_a_word_or_two_for_a_long_chorus_does_not_replace_it():
    chorus = "Hallelujah. " * 10
    out = _redo("Mighty God.", chorus, "Father,", "Thank you.", speech=[(0.0, 60.0)])
    assert out == f"Mighty God. {chorus}Father,"


def test_a_repeat_of_something_else_does_not_make_the_loop_real():
    out = _redo("So", "I'm gonna be honest. " * 9, "Good morning.", "Thank you. Thank you.")
    assert out == "So Thank you. Thank you. Good morning."


def test_a_repeat_among_other_words_does_not_make_the_loop_real():
    heard = "No, no, that is what the Lord said to Job when he answered him"
    assert _redo("And", "no, " * 40, "then", heard) == f"And {heard} then"


def test_saying_it_once_does_not_make_the_loop_real():
    phrase = "I'm gonna be honest with you."
    assert _redo("So", f"{phrase} " * 13, "Good morning.", phrase) == f"So {phrase} Good morning."


def test_when_whisper_is_stuck_too_only_the_marks_go():
    stuck = "no, " * 40 + "no,,,,,,,, " + ", " * 50
    out = _redo("And", stuck, "then", "go go go go go go go")
    assert out == "And" + " no," * 41 + " , then"


SCOUNDREL = "was a scoundrel, but he was one millionth of the scoundrel that I am."


def test_real_repeats_are_kept_in_a_second_answer():
    # BBC Sunday School, 2026-10-25: the loop hid 20 seconds of speech.
    heard = f"my {'great, ' * 8}grandfather {SCOUNDREL}"
    stuck = "great, " * 34
    assert _redo("because,", stuck, "Like", heard, past_repeats=True) == f"because, {heard} Like"
    # What was said just before the loop isn't new.
    before = "He turned around and told everybody there"
    heard = "turned around and told everybody there"
    stuck = "holy, " * 10
    assert _redo(before, stuck, "Amen.", heard, past_repeats=True) == f"{before} {stuck}Amen."
    heard = f"{heard} {'holy, ' * 6}"
    assert _redo(before, stuck, "Amen.", heard, past_repeats=True) == f"{before} {stuck}Amen."


def test_a_laugh_does_not_cost_a_first_answer():
    heard = "and he laughed ha-ha-ha-ha-ha-ha-ha at them because they were wrong"
    words = _words("no, " * 40)
    assert not may_be_stuck(_words(heard), (0.0, 20.0), words, ["no"])
    assert _redo("Then,", "no, " * 40, "Amen.", heard) == f"Then, {heard} Amen."


def test_repeats_in_a_first_answer_are_not_trusted():
    heard, stuck = f"my {'great, ' * 8}grandfather {SCOUNDREL}", "great, " * 150
    assert _redo("because,", stuck, "Like", heard) == f"because, {stuck}Like"


@pytest.mark.parametrize(
    ("looped", "heard", "asked"),
    [
        ("great, " * 150, "great, " * 150, True),
        ("great, " * 150, f"because, you know, my {'great, ' * 40}", True),
        # Whisper can write them as one word.
        ("great, " * 150, f"because, you know, my {'great-' * 40}great", True),
        # Stuck for only part of it.
        ("no, " * 150, f"{SCOUNDREL} {SCOUNDREL} {'no, ' * 40}", True),
        ("said, " * 200, "I'm sorry. " * 8, True),
        # Splitting it at the hyphen makes the phrase too long to find.
        ("no, " * 60, "He is our great high-priest and King forever. " * 7, True),
        ("great, " * 150, SCOUNDREL, False),
        ("great, " * 150, "", False),
        # Both heard it, as often as people say things.
        ("We love you, Lord. " * 8, "We love you, Lord. " * 8, False),
        ("ha, " * 20, "ha-" * 19 + "ha", False),
        # However much else it heard.
        ("Hallelujah, " * 8, f"{'Hallelujah, ' * 6}praise the Lord all you people today", False),
        ("trillion, " * 70, f"one in a {'trillion, ' * 24} {SCOUNDREL}", False),
        ("trillion, " * 24, f"one in a {'trillion, ' * 24} chance", False),
    ],
)
def test_when_whisper_is_asked_again(looped, heard, asked):
    words = _words(looped)
    [loop] = find_loops(words)
    assert may_be_stuck(_words(heard), (0.0, 1000.0), words, loop.phrase) is asked


@pytest.mark.parametrize(
    ("times", "asked"),
    # Up to 30 can be real, though Whisper runs away on it.
    [(150, True), (24, False)],
)
def test_whisper_is_asked_again_only_when_both_may_be_stuck(times, asked):
    looped = _words("holy, " * times)
    assert both_may_be_stuck(_words("holy, " * 60), (0.0, 1000.0), looped, ["holy"]) is asked


def test_what_whisper_hears_behind_a_run_of_marks_can_be_real():
    marks = _words(", " * 20)
    assert both_may_be_stuck(_words("holy, " * 60), (0.0, 1000.0), marks, [])
    assert not both_may_be_stuck(_words("holy, " * 8), (0.0, 1000.0), marks, [])


def test_only_what_is_heard_during_the_loop_counts_as_stuck():
    heard = _words(f"{'amen, ' * 8}{SCOUNDREL}")
    looped = _words("great, " * 40)
    assert may_be_stuck(heard, (0.0, 1000.0), looped, ["great"])
    assert not may_be_stuck(heard, (4.0, 1000.0), looped, ["great"])


def _phrase(looped: str) -> list[str]:
    return [bare(word) for word in looped.split()]


def test_a_few_words_do_not_replace_a_short_repeat():
    # Eight "yes"es, which Whisper first heard as "yeah".
    heard = _words("Thank you very much.", 0.0, 0.6)
    assert not hears_past_repeats(heard, (0.0, 2.4), _words("yes"), ["yes"], [(0.0, 2.4)])


def test_a_second_answer_that_is_stuck_does_not_count():
    different = " ".join(f"word{chr(97 + i // 26)}{chr(97 + i % 26)}" for i in range(60))
    heard = _words(f"{different} {'no, ' * 80}", 0.0, 60 / 140)
    assert not hears_past_repeats(heard, (0.0, 60.0), _words("great"), ["great"], [(0.0, 30.0)])
    heard = _words(f"{different} {'no, ' * 8}", 0.0, 60 / 68)
    assert not hears_past_repeats(heard, (0.0, 60.0), _words("great"), ["great"], [(0.0, 30.0)])
    heard = _words(f"{different} {'great, ' * 20}", 0.0, 60 / 80)
    assert hears_past_repeats(heard, (0.0, 60.0), _words("great"), ["great"], [(0.0, 30.0)])


@pytest.mark.parametrize(
    ("looped", "again", "believed"),
    [
        ("great", f"my {'great, ' * 8}grandfather {SCOUNDREL}", True),
        ("great", "great, " * 30, False),
        # Given a chorus.
        ("hallelujah", "Thank you.", False),
        ("hallelujah", "Hallelujah, " * 9 + "thank you.", False),
        ("hallelujah", "Hallelujah, amen, hallelujah, Lord, " * 5 + "hallelujah", False),
        (
            "we love you lord",
            "We love you, Lord. We love you, Jesus. We love you, God. We love you, Father.",
            False,
        ),
        (
            "our high-priest",
            "our high-priest, Lord, our high-priest, yes, our high-priest, amen, our high-priest",
            False,
        ),
        # Stuck on something else, and varying it.
        (
            "said",
            "I'm sorry. I'm so sorry. I'm really sorry. I'm very sorry. I'm just sorry.",
            False,
        ),
        ("no", "please subscribe to our channel and hit the bell now " * 3, False),
        ("great", "", False),
    ],
)
def test_a_second_answer_counts_only_with_speech_in_it(looped, again, believed):
    speech = [(0.0, 5.0)]
    heard = _words(again, 0.0, 12 / max(1, len(again.split())))
    assert (
        hears_past_repeats(heard, (0.0, 12.0), _words(looped), _phrase(looped), speech) is believed
    )


def test_a_second_answer_does_not_count_over_music():
    # Whisper made this up; a voice was detected for 0.7 of 23 seconds.
    heard = _words("It's an honor to be a part of this wonderful event. Thank you.")
    assert not hears_past_repeats(heard, (0.0, 6.0), _words("no"), ["no"], [(0.0, 0.7)])


def test_a_transcript_mostly_in_loops_still_goes_to_whisper_as_a_whole():
    assert "loop" in (transcript_problem(_words("He is risen " + "no, " * 40), "en") or "")
