from datetime import timedelta

import pytest

from src.durations import parse_duration


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("3600s", timedelta(hours=1)),
        ("90s", timedelta(seconds=90)),
        ("5m", timedelta(minutes=5)),
        ("1h", timedelta(hours=1)),
        ("500ms", timedelta(milliseconds=500)),
        ("1d", timedelta(days=1)),
        ("3600000", timedelta(hours=1)),
        ("0s", timedelta()),
    ],
)
def test_parse_duration(value: str, expected: timedelta) -> None:
    assert parse_duration(value) == expected


@pytest.mark.parametrize("value", ["", "soon", "1 hour", "-5s", "5y"])
def test_parse_duration_rejects_garbage(value: str) -> None:
    with pytest.raises(ValueError):
        parse_duration(value)
