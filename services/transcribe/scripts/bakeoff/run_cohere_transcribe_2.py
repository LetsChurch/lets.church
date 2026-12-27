"""Transcribe a set of 16 kHz mono WAVs with Cohere Transcribe 2.0 (or Nano).

Bake-off harness, not production code: it runs on a laptop (MPS) or a GPU box
(CUDA) with transformers from git main, which is the only place the model's
code lives until the next transformers release.

    python -I run_cohere_transcribe_2.py --model CohereLabs/cohere-transcribe-2.0 \
        --sample sample.tsv --audio-dir audio --out-dir out/t2

`sample.tsv` columns: group, upload id, channel, length, whisper language,
title (see select_sample.sql). Languages Transcribe 2 supports are passed
explicitly, as production would after a language-ID step; anything else is run
in auto mode so the output shows what happens without the Whisper fallback.

Writes one `<id>.json` per file: model, mode, language, seconds of audio,
wall-clock seconds, the transcript and its word timings.
"""

from __future__ import annotations

import argparse
import csv
import json
import time
from pathlib import Path

import librosa
import torch
from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor

SUPPORTED = {"ar", "de", "el", "en", "es", "fr", "it", "ja", "ko", "nl", "pl", "pt", "vi", "zh"}
SR = 16_000
# Transformers batches every ≤35 s chunk of the input in one generate call;
# feeding a 30-minute file at once is ~50 chunks, which fits on a 48 GB Mac.
# Windowing keeps memory flat on smaller GPUs. Window edges are cut on the
# quietest 100 ms near the boundary so a word is never split.
WINDOW_S = 600


def device() -> str:
    if torch.cuda.is_available():
        return "cuda"
    if torch.backends.mps.is_available():
        return "mps"
    return "cpu"


def quiet_cut(audio, target: int, search: int = SR * 5) -> int:
    """Index of the quietest 100 ms frame within ±search samples of target."""
    lo, hi = max(0, target - search), min(len(audio), target + search)
    frame = SR // 10
    best, best_energy = target, float("inf")
    for start in range(lo, hi - frame, frame // 2):
        energy = float((audio[start : start + frame] ** 2).mean())
        if energy < best_energy:
            best, best_energy = start + frame // 2, energy
    return best


def windows(audio, window_s: int = WINDOW_S):
    start = 0
    while start < len(audio):
        end = (
            len(audio)
            if len(audio) - start <= window_s * SR * 1.2
            else quiet_cut(audio, start + window_s * SR)
        )
        yield start, end
        start = end


def transcribe(model, proc, audio, language, mode, window_s: int = WINDOW_S):
    words, texts = [], []
    for start, end in windows(audio, window_s):
        clip = audio[start:end]
        inputs = proc.apply_transcription_request(clip, language=language, transcript_mode=mode).to(
            model.device, dtype=model.dtype
        )
        with torch.inference_mode():
            out = model.generate(**inputs, return_alignment_logits=True)
        text = proc.decode(
            out.sequences, skip_special_tokens=True, audio_chunk_index=inputs["audio_chunk_index"]
        )
        ts = proc.align_word_timestamps(
            text,
            out.alignment_logits,
            inputs["attention_mask"],
            language=language or "en",
            audio_chunk_index=inputs["audio_chunk_index"],
        )[0]
        offset = start / SR
        texts.append(text[0])
        words += [
            {
                "word": c["text"],
                "start": round(c["timestamp"][0] + offset, 3),
                "end": round(c["timestamp"][1] + offset, 3),
            }
            for c in ts["chunks"]
        ]
        if ts.get("unaligned_words"):
            print(
                f"  unaligned in window @{offset:.0f}s: {len(ts['unaligned_words'])} ({ts.get('alignment_error')})"
            )
    return " ".join(texts), words


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="CohereLabs/cohere-transcribe-2.0")
    ap.add_argument("--sample", type=Path, required=True)
    ap.add_argument("--audio-dir", type=Path, required=True)
    ap.add_argument("--out-dir", type=Path, required=True)
    ap.add_argument("--mode", default="clean", choices=["clean", "verbatim"])
    ap.add_argument(
        "--window-s", type=int, default=WINDOW_S, help="seconds of audio per generate call"
    )
    ap.add_argument("--groups", help="comma-separated sample groups to run, e.g. en,long")
    args = ap.parse_args()
    args.out_dir.mkdir(parents=True, exist_ok=True)

    dev = device()
    proc = AutoProcessor.from_pretrained(args.model)
    model = (
        AutoModelForSpeechSeq2Seq.from_pretrained(args.model, dtype=torch.bfloat16).to(dev).eval()
    )

    rows = list(csv.reader(args.sample.open(), delimiter="\t"))
    groups = set(args.groups.split(",")) if args.groups else None
    for group, upload_id, channel, _length, whisper_lang, title in rows:
        if groups is not None and group not in groups:
            continue
        out_path = args.out_dir / f"{upload_id}.json"
        wav = args.audio_dir / f"{upload_id}.wav"
        if out_path.exists() or not wav.exists():
            continue
        lang = whisper_lang.rstrip("?")
        language = lang if lang in SUPPORTED else None
        audio, _ = librosa.load(wav, sr=SR)
        t = time.time()
        text, words = transcribe(model, proc, audio, language, args.mode, args.window_s)
        wall = time.time() - t
        secs = len(audio) / SR
        out_path.write_text(
            json.dumps(
                {
                    "uploadId": upload_id,
                    "group": group,
                    "channel": channel,
                    "title": title,
                    "model": args.model,
                    "mode": args.mode,
                    "windowSeconds": args.window_s,
                    "language": language,
                    "whisperLanguage": lang,
                    "audioSeconds": secs,
                    "wallSeconds": wall,
                    "text": text,
                    "words": words,
                },
                ensure_ascii=False,
            )
        )
        print(
            f"{group:5} {upload_id} {secs / 60:5.1f} min in {wall:6.1f}s ({secs / wall:5.1f}x) lang={language} words={len(words)}"
        )


if __name__ == "__main__":
    main()
