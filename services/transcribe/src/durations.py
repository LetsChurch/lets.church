"""Duration strings from the environment. Stdlib only, so tests run without torch."""

from __future__ import annotations

import re
from datetime import timedelta

_DURATION_UNITS = {"ms": 0.001, "s": 1, "m": 60, "h": 3600, "d": 86400, "w": 604800}


def parse_duration(value: str) -> timedelta:
    """Parse a duration the way the TS workers read TEMPORAL_SHUTDOWN_GRACE_TIME
    (the `ms` package's short forms): "90s", "5m", "1h", "1d", "500ms". A bare
    number is milliseconds, as there. Anything else raises ValueError, so a typo
    stops the worker at startup instead of shutting it down early."""
    match = re.fullmatch(r"\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)?\s*", value)
    if not match:
        raise ValueError(f"invalid duration: {value!r}")
    return timedelta(seconds=float(match.group(1)) * _DURATION_UNITS[match.group(2) or "ms"])
