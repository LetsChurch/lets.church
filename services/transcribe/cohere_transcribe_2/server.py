"""Cohere Transcribe 2 inference as a child process of the transcribe worker.

The model needs transformers 5 and the worker's NeMo release needs
transformers 4, so it can't be imported there. The worker starts this script
with its own interpreter and talks to it over pipes, one JSON object per line
(see ../src/cohere_transcribe_2.py):

    → {"op": "transcribe", "wav": "/path.wav", "language": "en",
       "windowSeconds": 180, "clips": null | [[start, end], ...]}
    ← {"progress": 0.25}            any number of times
    ← {"results": [[{"word", "start", "end"}, ...], ...], "seconds": 12.3}
      `seconds` is inference alone, without loading the model or the audio;
      with `language` null, the model picks one for each clip

    → {"op": "park"}                 move the model to host memory
    ← {"parked": true}

A failed request answers {"error": "..."} and the process stays up. It exits
when its stdin closes, so it never outlives the worker.
"""

from __future__ import annotations

import gc
import json
import os
import sys
import time
from pathlib import Path

import librosa
import numpy as np
import torch
from huggingface_hub import snapshot_download
from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor
from words import place_unaligned

SAMPLE_RATE = 16_000
MODEL = json.loads((Path(__file__).parent / "model.json").read_text())["models"][
    os.getenv("COHERE_TRANSCRIBE_2_MODEL") or "full"
]


def pick_device() -> str:
    if torch.cuda.is_available():
        return "cuda"
    return "mps" if torch.backends.mps.is_available() else "cpu"


def quiet_cut(audio: np.ndarray, target: int, search: int = SAMPLE_RATE * 5) -> int:
    """The quietest 100 ms within `search` samples of `target`, so a window
    edge doesn't split a word."""
    lo, hi = max(0, target - search), min(len(audio), target + search)
    frame = SAMPLE_RATE // 10
    best, best_energy = target, float("inf")
    for start in range(lo, hi - frame, frame // 2):
        energy = float(np.mean(audio[start : start + frame] ** 2))
        if energy < best_energy:
            best, best_energy = start + frame // 2, energy
    return best


def windows(audio: np.ndarray, window_s: float):
    """Slice the audio into windows, which keeps GPU memory flat however long
    the recording is. A short tail joins the last window."""
    size = int(window_s * SAMPLE_RATE)
    start = 0
    while start < len(audio):
        rest = len(audio) - start
        end = len(audio) if rest <= size * 1.2 else quiet_cut(audio, start + size)
        yield start, end
        start = end


def model_folder() -> str:
    """The downloaded model. Transformers must load it by path: by name with
    `local_files_only`, it doesn't find the aligner's tokenizer and quietly
    uses the text one, which gives wrong word times."""
    source = {"repo_id": MODEL["repo"], "revision": MODEL["revision"]}
    try:
        # The image has the weights; don't depend on Hugging Face being up.
        folder = snapshot_download(**source, local_files_only=True)
    except OSError:
        folder = snapshot_download(**source)
    if not (Path(folder) / "alignment_tokenizer" / "tokenizer.json").exists():
        raise RuntimeError(f"{folder} has no alignment tokenizer; download the model again")
    return folder


class Transcriber:
    def __init__(self) -> None:
        self.device = pick_device()
        self.ready = False
        # The weights are bf16, but on a CPU (dev) float32 is a third faster.
        dtype = torch.float32 if self.device == "cpu" else torch.bfloat16
        folder = model_folder()
        self.processor = AutoProcessor.from_pretrained(folder)
        self.model = AutoModelForSpeechSeq2Seq.from_pretrained(folder, dtype=dtype)
        self.model.eval()

    def unpark(self) -> None:
        # Not `model.device`, which is only the first weight's: running out of
        # memory partway leaves the model in two places.
        if not self.ready:
            started = time.time()
            self.model.to(self.device)
            self.ready = True
            print(f"moved to {self.device} in {time.time() - started:.1f}s", file=sys.stderr)

    def park(self) -> None:
        self.ready = False
        self.model.to("cpu")
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

    def window(self, audio: np.ndarray, language: str | None) -> tuple[list[dict], int]:
        """The words, and how many of them the aligner couldn't time."""
        inputs = self.processor.apply_transcription_request(
            audio, language=language, transcript_mode="clean"
        ).to(self.model.device, dtype=self.model.dtype)
        with torch.inference_mode():
            out = self.model.generate(**inputs, return_alignment_logits=True)
        index = inputs["audio_chunk_index"]
        # One text per chunk of the window, which the aligner times against
        # that chunk alone.
        texts = self.processor.decode(out.sequences, skip_special_tokens=True)
        [output] = self.processor.align_word_timestamps(
            texts,
            out.alignment_logits,
            inputs["attention_mask"],
            language=language,
            audio_chunk_index=index,
        )
        if output.get("alignment_error"):
            print(f"alignment: {output['alignment_error']}", file=sys.stderr)
        words = place_unaligned(output, len(audio) / SAMPLE_RATE)
        return words, len(output.get("unaligned_words") or [])

    def transcribe(
        self, wav: str, language: str | None, window_s: float, clips: list | None, progress
    ) -> dict:
        self.unpark()
        audio, _ = librosa.load(wav, sr=SAMPLE_RATE)
        ranges = clips if clips is not None else [[0, len(audio) / SAMPLE_RATE]]
        started = time.monotonic()
        total = sum(end - start for start, end in ranges) or 1.0
        done = 0.0
        results = []
        shares = []
        for clip_start, clip_end in ranges:
            first = max(0, int(clip_start * SAMPLE_RATE))
            clip = audio[first : int(clip_end * SAMPLE_RATE)]
            words: list[dict] = []
            untimed = 0
            for start, end in windows(clip, window_s):
                offset = (first + start) / SAMPLE_RATE
                found, guessed = self.window(clip[start:end], language)
                untimed += guessed
                for word in found:
                    words.append(
                        {
                            "word": word["word"],
                            "start": round(word["start"] + offset, 3),
                            "end": round(word["end"] + offset, 3),
                        }
                    )
                done += (end - start) / SAMPLE_RATE
                progress(min(1.0, done / total))
            results.append(words)
            shares.append(round(untimed / len(words), 4) if words else 0.0)
        return {
            "results": results,
            "seconds": round(time.monotonic() - started, 3),
            "untimedShares": shares,
        }


def main() -> None:
    # Libraries print to stdout, which would corrupt the protocol: keep the
    # real one for replies and point fd 1 at stderr.
    replies = os.fdopen(os.dup(1), "w", buffering=1)
    os.dup2(2, 1)

    def reply(message: dict) -> None:
        replies.write(json.dumps(message) + "\n")
        replies.flush()

    transcriber: Transcriber | None = None
    for line in sys.stdin:
        request = json.loads(line)
        try:
            if request["op"] == "park":
                if transcriber is not None:
                    transcriber.park()
                reply({"parked": True})
            elif request["op"] == "transcribe":
                if transcriber is None:
                    transcriber = Transcriber()
                result = transcriber.transcribe(
                    request["wav"],
                    request["language"],
                    request["windowSeconds"],
                    request.get("clips"),
                    lambda fraction: reply({"progress": fraction}),
                )
                reply(result)
            else:
                reply({"error": f"unknown op {request['op']!r}"})
        except Exception as exc:
            message = f"{type(exc).__name__}: {exc}"
            print(message, file=sys.stderr)
            reply({"error": message})
        # After the except block, whose traceback would keep the failed
        # call's tensors alive.
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()


if __name__ == "__main__":
    main()
