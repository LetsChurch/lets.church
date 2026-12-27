"""Try the migration's rescue step on every annotation compare.py could not carry.

    python -I rescue.py --sample sample.tsv --baseline baseline.jsonl \
        --annotations annotations.jsonl --new-dir out/t2 --audio-dir audio \
        [--extra-audio-dir audio_ext] --report rescue.json

For each lost inline annotation it re-transcribes a short clip around the
span's old time range, widened to whole sentences of the new transcript. If
the clip contains the span's words, Transcribe 2 skipped them in the long-form
pass: the clip's words replace those sentences and the annotation is remapped. If it doesn't, the
words weren't heard, which in production holds the upload back for review.

`--extra-audio-dir` holds longer audio for uploads whose annotations sit past
the bake-off's 30-minute cut; the rescue then reads from it.
"""

from __future__ import annotations

import argparse
import csv
import importlib.util
import json
from difflib import SequenceMatcher
from pathlib import Path

import librosa
import torch
from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor

HERE = Path(__file__).resolve().parent
SR = 16_000
PAD_S = 3.0
# Share of the span's (normalized) words that must appear, in order, in the
# clip's transcript for the span to count as heard.
MIN_COVERAGE = 0.6


def load_sibling(name: str):
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


compare = load_sibling("compare")
run_t2 = load_sibling("run_cohere_transcribe_2")


def transcribe_clip(model, proc, audio, t0: float, t1: float, language):
    a0, a1 = max(0, int(t0 * SR)), min(len(audio), int(t1 * SR))
    clip = audio[a0:a1]
    inputs = proc.apply_transcription_request(clip, language=language, transcript_mode="clean").to(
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
    offset = a0 / SR
    words = [
        {
            "word": c["text"],
            "start": round(c["timestamp"][0] + offset, 3),
            "end": round(c["timestamp"][1] + offset, 3),
        }
        for c in ts["chunks"]
    ]
    return text[0], words


SENTENCE_END = (".", "?", "!")
EDGE_S = 0.25


def sentence_window(new_words, t0: float, t1: float, audio_s: float):
    """Indexes [lo, hi) of the new words to replace and the clip's time range.

    The window runs from the start of the sentence before the gap (the old
    span's time range, [t0, t1]) to the end of the sentence after it, so the
    re-transcribed words replace whole sentences and the seams fall on
    sentence boundaries instead of mid-phrase.
    """
    before = [i for i, w in enumerate(new_words) if w["end"] <= t0]
    after = [i for i, w in enumerate(new_words) if w["start"] >= t1]
    lo = 0
    if before:
        lo = before[-1]
        while lo > 0 and not new_words[lo - 1]["word"].endswith(SENTENCE_END):
            lo -= 1
    hi = len(new_words)
    if after:
        hi = after[0]
        while hi < len(new_words) and not new_words[hi]["word"].endswith(SENTENCE_END):
            hi += 1
        hi = min(hi + 1, len(new_words))
    clip_start = new_words[lo]["start"] - EDGE_S if before else max(0.0, t0 - PAD_S)
    clip_end = new_words[hi - 1]["end"] + EDGE_S if after else min(audio_s, t1 + PAD_S)
    return lo, hi, max(0.0, clip_start), min(audio_s, clip_end)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="CohereLabs/cohere-transcribe-2.0")
    ap.add_argument("--sample", type=Path, required=True)
    ap.add_argument("--baseline", type=Path, required=True)
    ap.add_argument("--annotations", type=Path, required=True)
    ap.add_argument("--new-dir", type=Path, required=True)
    ap.add_argument("--audio-dir", type=Path, required=True)
    ap.add_argument("--extra-audio-dir", type=Path)
    ap.add_argument("--report", type=Path, required=True)
    ap.add_argument(
        "--languages", help="comma-separated: only rescue uploads in these languages (e.g. en)"
    )
    args = ap.parse_args()
    only = set(args.languages.split(",")) if args.languages else None

    languages = {}
    for _g, uid, _c, _l, whisper_lang, _t in csv.reader(args.sample.open(), delimiter="\t"):
        lang = whisper_lang.rstrip("?")
        languages[uid] = lang if lang in run_t2.SUPPORTED else None

    baselines = {b["id"]: b for b in compare.load_jsonl(args.baseline)}
    anns_by_upload: dict[str, list] = {}
    for a in compare.load_jsonl(args.annotations):
        anns_by_upload.setdefault(a["uploadRecordId"], []).append(a)

    proc = AutoProcessor.from_pretrained(args.model)
    model = (
        AutoModelForSpeechSeq2Seq.from_pretrained(args.model, dtype=torch.bfloat16)
        .to(run_t2.device())
        .eval()
    )

    results = []
    for path in sorted(args.new_dir.glob("*.json")):
        new = json.loads(path.read_text())
        uid = new["uploadId"]
        if only is not None and languages[uid] not in only:
            continue
        wav = args.extra_audio_dir / f"{uid}.wav" if args.extra_audio_dir else None
        wav = wav if wav and wav.exists() else args.audio_dir / f"{uid}.wav"
        audio, _ = librosa.load(wav, sr=SR)
        clip_s = len(audio) / SR
        paragraphs = baselines[uid]["paragraphs"]
        anns = anns_by_upload.get(uid, [])
        # Only annotations whose span lies inside the audio we have.
        para_words = {p["id"]: p["words"] for p in paragraphs}
        anns = [
            a
            for a in anns
            if a["startWord"] is None
            or para_words[a["paragraphId"]][a["endWord"] - 1]["end"] <= clip_s
        ]

        def carry(new_words):
            old_words = [w for p in paragraphs for w in p["words"] if w["start"] < clip_s]
            ops = compare.align(
                [compare.norm(w["word"]) for w in old_words],
                [compare.norm(w["word"]) for w in new_words],
            )
            return compare.carry_annotations(paragraphs, old_words, new_words, ops, anns)

        new_words = new["words"]
        lost = [a for kind, a, _ in carry(new_words) if kind == "lost"]
        if not lost:
            continue
        print(f"\n{new['title'][:60]} — {len(lost)} lost, language={languages[uid]}")

        attempts = []
        for a in lost:
            span_words = para_words[a["paragraphId"]][a["startWord"] : a["endWord"]]
            t0, t1 = span_words[0]["start"], span_words[-1]["end"]
            lo, hi, c0, c1 = sentence_window(new_words, t0, t1, len(audio) / SR)
            clip_text, clip_words = transcribe_clip(model, proc, audio, c0, c1, languages[uid])
            span_n = compare.norm_tokens([w["word"] for w in span_words])
            clip_n = compare.norm_tokens([w["word"] for w in clip_words])
            blocks = [
                b
                for b in SequenceMatcher(None, span_n, clip_n, autojunk=False).get_matching_blocks()
                if b.size
            ]
            coverage = sum(b.size for b in blocks) / max(1, len(span_n))
            heard = coverage >= MIN_COVERAGE and bool(blocks)
            if heard:
                new_words = new_words[:lo] + clip_words + new_words[hi:]
            attempts.append(
                {
                    "annotationId": a["id"],
                    "kind": a["kind"],
                    "metadata": a["metadata"],
                    "oldSpan": " ".join(w["word"] for w in span_words),
                    "oldTime": [t0, t1],
                    "clipText": clip_text,
                    "coverage": round(coverage, 2),
                    "heard": heard,
                    "clipRange": [round(c0, 2), round(c1, 2)],
                    "replacedText": " ".join(
                        w["word"] for w in new["words"] if c0 <= w["start"] < c1
                    ),
                }
            )

        # Remap once more against the spliced words.
        after = {a["id"]: (kind, span) for kind, a, span in carry(new_words)}
        for at in attempts:
            kind, span = after.get(at["annotationId"], ("lost", None))
            at["outcomeAfterRescue"] = kind
            at["newSpan"] = span
            c0, c1 = at["clipRange"]
            at["textAfter"] = " ".join(
                w["word"] for w in new_words if c0 - 4 <= w["start"] < c1 + 4
            )
            print(
                f"  {at['kind']:7} {'HEARD' if at['heard'] else 'not heard'} cov={at['coverage']:.2f} → {kind:7} "
                f"| old: {at['oldSpan'][:70]!r}\n{'':10}clip: {at['clipText'][:110]!r}"
                + (f"\n{'':10}new span: {span[:90]!r}" if span else "")
                + (f"\n{'':10}text after splice: {at['textAfter']!r}" if at["heard"] else "")
            )
        results.append(
            {
                "uploadId": uid,
                "title": new["title"],
                "language": languages[uid],
                "attempts": attempts,
            }
        )

    args.report.write_text(json.dumps(results, indent=2, ensure_ascii=False))
    flat = [at for r in results for at in r["attempts"]]
    print(
        f"\n{len(flat)} lost annotations: {sum(at['heard'] for at in flat)} heard on re-check, "
        f"{sum(at['outcomeAfterRescue'] != 'lost' for at in flat)} carried after splicing"
    )


if __name__ == "__main__":
    main()
