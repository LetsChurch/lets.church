"""Lightweight runtime helpers shared by Temporal activities and tests."""

from __future__ import annotations

import asyncio
import shutil
from collections.abc import Callable
from pathlib import Path
from typing import TypeVar

T = TypeVar("T")


async def run_blocking_with_heartbeat(
    fn: Callable[[], T],
    *,
    heartbeat: Callable[[str], None],
    detail: str,
    interval_s: float = 30.0,
) -> T:
    """Run blocking work in a thread and defer cancellation until it quiesces."""
    future = asyncio.create_task(asyncio.to_thread(fn))
    shielded = asyncio.shield(future)
    pending_cancel: asyncio.CancelledError | None = None
    current_task = asyncio.current_task()

    while True:
        try:
            done, _ = await asyncio.wait({shielded}, timeout=interval_s)
        except asyncio.CancelledError as exc:
            if pending_cancel is None:
                # Its frames hold the call, and so what the call fails with.
                pending_cancel = exc.with_traceback(None)
            if current_task is not None:
                current_task.uncancel()
            heartbeat(detail)
            continue

        heartbeat(detail)
        if shielded in done:
            break

    try:
        if pending_cancel is not None:
            try:
                shielded.result()
            except BaseException:
                pass
            raise pending_cancel
        return shielded.result()
    finally:
        # An error refers to this frame, and these to the error. In that circle, the
        # memory of a failed GPU call would wait for a garbage collection.
        del future, shielded, done, pending_cancel


def attempt_work_dir(
    work_dir_base: str, upload_record_id: str, *, run_id: str | None, attempt: int
) -> Path:
    """Return the work directory isolated to one Temporal activity attempt. Two workflows
    can be on the same upload, such as when its file is replaced, in the same worker."""
    return Path(work_dir_base) / upload_record_id / f"{run_id}-attempt-{attempt}"


def cleanup_attempt_work_dir(work_dir: Path) -> None:
    """Remove only one attempt's filesystem state."""
    shutil.rmtree(work_dir, ignore_errors=True)
