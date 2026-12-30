"""Client for the Transcribe 2 child process (../cohere_transcribe_2/server.py)."""

from __future__ import annotations

import json
import logging
import os
import subprocess
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

# The longest wait for the next line of a reply. Covers loading the model or a
# window of audio many times over, even on a CPU; past it, the process hangs.
STALL_SECONDS = 20 * 60

PROJECT = Path(__file__).parent.parent / "cohere_transcribe_2"


class CohereTranscribe2Error(RuntimeError):
    """The model failed on a request, or its process died."""


class UntimedWordsError(CohereTranscribe2Error):
    """Too many words have made-up times to use the transcript."""


# The words the aligner fails on are spread between their neighbors, which is
# fine for a few. When it fails outright, that's every word of a window.
MAX_UNTIMED_SHARE = 0.2
# A hole in a transcript can be longer (holes.py).
MAX_UNTIMED_CLIP_SECONDS = 30.0


def default_command() -> list[str]:
    python = os.getenv("COHERE_TRANSCRIBE_2_PYTHON") or str(PROJECT / ".venv" / "bin" / "python")
    return [python, str(PROJECT / "server.py")]


class CohereTranscribe2:
    """Starts the process on first use and restarts it if it died.

    Calls block, one at a time.
    """

    def __init__(self, command: list[str] | None = None, stall_seconds: float = STALL_SECONDS):
        self._command = command or default_command()
        self._stall_seconds = stall_seconds
        self._process: subprocess.Popen[str] | None = None
        self._lock = threading.Lock()

    def transcribe(
        self,
        wav: str | Path,
        language: str | None,
        window_seconds: float,
        clips: list[tuple[float, float]] | None = None,
        on_progress: Callable[[float], None] | None = None,
        drop_untimed: bool = False,
    ) -> tuple[list[list[dict[str, Any]]], float]:
        """The words of each clip, or of the whole file as one when `clips` is
        None, timed from the start of the file; and the seconds of inference
        they took, without loading the model or the audio. With no `language`, the
        model picks one for each clip and doesn't say which. A clip with too many
        words it can't time is an error, or has no words with `drop_untimed`."""
        reply = self._request(
            {
                "op": "transcribe",
                "wav": str(wav),
                "language": language,
                "windowSeconds": window_seconds,
                "clips": clips,
            },
            on_progress,
        )
        results = reply["results"]
        for i, share in enumerate(reply["untimedShares"]):
            if share:
                logger.info(f"Transcribe 2 couldn't time {share:.1%} of the words")
            # In a clip of a few seconds, a guess is never far out.
            is_long = clips is None or clips[i][1] - clips[i][0] > MAX_UNTIMED_CLIP_SECONDS
            if is_long and share > MAX_UNTIMED_SHARE:
                if not drop_untimed:
                    raise UntimedWordsError(f"{share:.0%} of the words couldn't be timed")
                results[i] = []
        return results, reply["seconds"]

    def park(self) -> None:
        """Free the GPU, keeping the model in host memory. Nothing to do when
        the process isn't running."""
        if self._process is not None and self._process.poll() is None:
            self._request({"op": "park"})

    def close(self) -> None:
        """Stop the process; the next call starts a new one."""
        with self._lock:
            self._stop()

    def _stop(self) -> None:
        process, self._process = self._process, None
        if process is None:
            return
        if process.stdin:
            try:
                process.stdin.close()
            except OSError:
                pass
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
        if process.stdout:
            process.stdout.close()

    def _running(self) -> subprocess.Popen[str]:
        if self._process is not None and self._process.poll() is None:
            return self._process
        self._stop()
        logger.info("starting the Transcribe 2 process")
        self._process = subprocess.Popen(
            self._command,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            # A signal meant for the worker mustn't cut a request short; the
            # process exits when the worker closes its stdin or dies.
            start_new_session=True,
        )
        return self._process

    def _read_line(self, process: subprocess.Popen[str]) -> str:
        """The next line, or "" once the process ends, which a hung one is
        made to: the activity can't be cancelled while this waits."""
        assert process.stdout
        watchdog = threading.Timer(self._stall_seconds, process.kill)
        watchdog.daemon = True
        watchdog.start()
        try:
            return process.stdout.readline()
        finally:
            watchdog.cancel()

    def _request(
        self, message: dict[str, Any], on_progress: Callable[[float], None] | None = None
    ) -> dict[str, Any]:
        with self._lock:
            try:
                process = self._running()
                assert process.stdin and process.stdout
                process.stdin.write(json.dumps(message) + "\n")
                process.stdin.flush()
                while line := self._read_line(process):
                    reply = json.loads(line)
                    if "progress" in reply:
                        if on_progress:
                            on_progress(reply["progress"])
                        continue
                    if "error" in reply:
                        raise CohereTranscribe2Error(reply["error"])
                    return reply
            except CohereTranscribe2Error:
                raise
            except Exception as exc:
                # Half a request or reply may be in the pipes, so start over.
                self._stop()
                raise CohereTranscribe2Error(f"Transcribe 2 request failed: {exc}") from exc
            process = self._process
            self._stop()
            code = process.returncode if process else None
            raise CohereTranscribe2Error(f"Transcribe 2 process exited (code {code})")
