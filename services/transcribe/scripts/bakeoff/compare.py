"""Compare Transcribe 2 output against the production (Whisper) transcript, and
simulate carrying existing annotations onto the new words.

    python -I compare.py --baseline baseline.jsonl --annotations annotations.jsonl \
        --new-dir out/t2 --report report.json --review review.html

There is no human reference transcript, so "disagreement" (a WER between the two
systems) says how much changes, not which side is right. The review HTML lists
every disagreement with a player cued to it so a person can listen and judge.

Annotation carry-over models the migration in docs (re-word in place): paragraph
ids and boundaries stay; each new word goes to the paragraph its midpoint falls
in; an inline annotation's [startWord, endWord) is mapped through a word
alignment of old → new, falling back to the span's time range.
"""

from __future__ import annotations

import argparse
import bisect
import html
import json
import re
import statistics
from difflib import SequenceMatcher
from pathlib import Path

CLIP_S = 1800  # the bake-off transcribed the first 30 minutes of each upload
PUNCT = re.compile(r"[^\w']+", re.UNICODE)


_UNITS = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split()
_TENS = {
    "twenty": 20,
    "thirty": 30,
    "forty": 40,
    "fifty": 50,
    "sixty": 60,
    "seventy": 70,
    "eighty": 80,
    "ninety": 90,
}
_ORDINALS = {"first": 1, "second": 2, "third": 3, "fourth": 4, "fifth": 5, "sixth": 6, "seventh": 7, "eighth": 8, "ninth": 9, "tenth": 10,
             "eleventh": 11, "twelfth": 12}  # fmt: skip
_NUMBER_WORDS = {w: i for i, w in enumerate(_UNITS)} | _TENS | _ORDINALS
for _t, _tv in _TENS.items():
    for _u in range(1, 10):
        _NUMBER_WORDS[_t + _UNITS[_u]] = _tv + _u  # "thirty-three" normalizes to "thirtythree"
ORDINAL_SUFFIX = re.compile(r"^(\d+)(?:st|nd|rd|th)$")


def norm(w: str) -> str:
    """Lowercase, strip punctuation, and write numbers as digits, so "First
    Corinthians two thirteen" and "1 Corinthians 2 .13" compare equal (Whisper
    writes digits, Transcribe 2 sometimes spells them out)."""
    t = PUNCT.sub("", w.lower()).strip("'")
    if t in _NUMBER_WORDS:
        return str(_NUMBER_WORDS[t])
    m = ORDINAL_SUFFIX.match(t)
    return m.group(1) if m else t


CHAPTER_VERSE = re.compile(r"(?<=\d)\s*[.:]\s*(?=\d)")


def norm_tokens(words: list[str]) -> list[str]:
    """Normalized tokens with chapter:verse split apart, so "2.13", "2:13",
    "2 .13" and "two thirteen" all become ["2", "13"]."""
    out: list[str] = []
    for w in words:
        out += [t for part in CHAPTER_VERSE.split(w) if (t := norm(part))]
    return out


def load_jsonl(p: Path):
    return [json.loads(line) for line in p.open() if line.strip()]


def repeat_loops(tokens: list[str], n: int = 4, times: int = 3) -> int:
    """Count places where an n-gram repeats ≥ `times` in a row (a decoder loop)."""
    loops, i = 0, 0
    while i + n * times <= len(tokens):
        gram = tokens[i : i + n]
        k = 1
        while tokens[i + k * n : i + (k + 1) * n] == gram:
            k += 1
        if k >= times:
            loops += 1
            i += k * n
        else:
            i += 1
    return loops


def align(old: list[str], new: list[str]):
    sm = SequenceMatcher(None, old, new, autojunk=False)
    return sm.get_opcodes()


def carry_annotations(paragraphs, old_words, new_words, opcodes, annotations):
    """Returns per-annotation outcome: exact | partial | time | lost | block."""
    # Matched words map 1:1. Substituted words ("1" → "one", "has" → "had")
    # map proportionally onto their replacement, so a span keeps its edges;
    # `exact_old` records which old words matched verbatim.
    old_to_new: dict[int, int] = {}
    exact_old: set[int] = set()
    for tag, i1, i2, j1, j2 in opcodes:
        if tag == "equal":
            for k in range(i2 - i1):
                old_to_new[i1 + k] = j1 + k
                exact_old.add(i1 + k)
        elif tag == "replace":
            for k in range(i2 - i1):
                old_to_new[i1 + k] = j1 + (k * (j2 - j1)) // (i2 - i1)
    # global offset of each paragraph's first word in the flattened old stream
    offset, para_offset, para_bounds = 0, {}, []
    for p in paragraphs:
        para_offset[p["id"]] = offset
        offset += len(p["words"])
    starts = [p["start"] for p in paragraphs]
    # assign each new word to a paragraph by midpoint (the re-word-in-place rule)
    new_para = [
        max(0, bisect.bisect_right(starts, (w["start"] + w["end"]) / 2) - 1) for w in new_words
    ]
    para_index = {p["id"]: i for i, p in enumerate(paragraphs)}

    outcomes = []
    for a in annotations:
        if a["paragraphId"] not in para_offset:
            continue
        if a["startWord"] is None:
            outcomes.append(("block", a, None))  # OUTLINE: paragraph id survives
            continue
        base = para_offset[a["paragraphId"]]
        span = range(base + a["startWord"], base + a["endWord"])
        mapped = [old_to_new[i] for i in span if i in old_to_new]
        pi = para_index[a["paragraphId"]]
        if mapped:
            lo, hi = min(mapped), max(mapped) + 1
            # A substituted last word may expand to several ("33rd" → "thirty third").
            last = span.stop - 1
            if last in old_to_new and last not in exact_old:
                for tag, i1, i2, j1, j2 in opcodes:
                    if tag == "replace" and i1 <= last < i2 and last == i2 - 1:
                        hi = max(hi, j2)
            verbatim = all(i in exact_old for i in span)
            kind = "exact" if verbatim and hi - lo == len(span) else "partial"
        else:
            t0 = old_words[span.start]["start"] if span.start < len(old_words) else None
            t1 = old_words[span.stop - 1]["end"] if span.stop - 1 < len(old_words) else None
            hits = [
                j
                for j, w in enumerate(new_words)
                if t0 is not None and t1 is not None and w["start"] < t1 and w["end"] > t0
            ]
            if not hits:
                outcomes.append(("lost", a, None))
                continue
            lo, hi, kind = min(hits), max(hits) + 1, "time"
        # must stay inside the annotation's (preserved) paragraph
        inside = [j for j in range(lo, hi) if new_para[j] == pi]
        if not inside:
            outcomes.append(("lost", a, None))
            continue
        new_span = " ".join(new_words[j]["word"] for j in range(min(inside), max(inside) + 1))
        outcomes.append((kind, a, new_span))
    return outcomes


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--baseline", type=Path, required=True)
    ap.add_argument("--annotations", type=Path, required=True)
    ap.add_argument("--new-dir", type=Path, required=True)
    ap.add_argument("--report", type=Path, required=True)
    ap.add_argument("--review", type=Path)
    ap.add_argument("--audio-url-prefix", default="../audio/")
    args = ap.parse_args()

    baselines = {b["id"]: b for b in load_jsonl(args.baseline)}
    anns_by_upload: dict[str, list] = {}
    for a in load_jsonl(args.annotations):
        anns_by_upload.setdefault(a["uploadRecordId"], []).append(a)

    report, review = [], []
    totals: dict[str, int] = {}
    for path in sorted(args.new_dir.glob("*.json")):
        new = json.loads(path.read_text())
        uid = new["uploadId"]
        base = baselines.get(uid)
        if not base:
            continue
        paragraphs = base["paragraphs"]
        old_words = [w for p in paragraphs for w in p["words"] if w["start"] < CLIP_S]
        new_words = [w for w in new["words"] if w["start"] < CLIP_S]
        old_n = [norm(w["word"]) for w in old_words]
        new_n = [norm(w["word"]) for w in new_words]
        ops = align(old_n, new_n)
        sub = sum(max(i2 - i1, j2 - j1) for t, i1, i2, j1, j2 in ops if t == "replace")
        dele = sum(i2 - i1 for t, i1, i2, *_ in ops if t == "delete")
        ins = sum(j2 - j1 for t, _a, _b, j1, j2 in ops if t == "insert")
        disagreement = (sub + dele + ins) / max(1, len(old_n))

        # timing: matched words' start offsets
        deltas = [
            abs(old_words[i1 + k]["start"] - new_words[j1 + k]["start"])
            for t, i1, i2, j1, j2 in ops
            if t == "equal"
            for k in range(i2 - i1)
        ]
        # long stretches one side has and the other doesn't (≥ 8 words)
        old_only = [
            (old_words[i1]["start"], " ".join(old_n[i1:i2]))
            for t, i1, i2, j1, j2 in ops
            if t == "delete" and i2 - i1 >= 8
        ]
        new_only = [
            (new_words[j1]["start"], " ".join(new_n[j1:j2]))
            for t, i1, i2, j1, j2 in ops
            if t == "insert" and j2 - j1 >= 8
        ]

        outcomes = carry_annotations(
            paragraphs, old_words, new_words, ops, anns_by_upload.get(uid, [])
        )
        counts: dict[str, int] = {}
        for kind, a, _ in outcomes:
            key = f"{a['kind']}:{kind}"
            counts[key] = counts.get(key, 0) + 1
            totals[key] = totals.get(key, 0) + 1

        has_punct = sum(1 for w in new_words if re.search(r"[.,?!;:]$", w["word"]))
        has_upper = sum(1 for w in new_words if w["word"][:1].isupper())
        row = {
            "uploadId": uid,
            "group": new["group"],
            "channel": new["channel"],
            "title": new["title"],
            "language": new["language"],
            "whisperLanguage": new["whisperLanguage"],
            "speedX": round(new["audioSeconds"] / new["wallSeconds"], 1),
            "oldWords": len(old_n),
            "newWords": len(new_n),
            "disagreement": round(disagreement, 4),
            "medianTimingDeltaS": round(statistics.median(deltas), 3) if deltas else None,
            "p90TimingDeltaS": round(statistics.quantiles(deltas, n=10)[-1], 3)
            if len(deltas) > 10
            else None,
            "oldRepeatLoops": repeat_loops(old_n),
            "newRepeatLoops": repeat_loops(new_n),
            "oldOnlyStretches": old_only[:20],
            "newOnlyStretches": new_only[:20],
            "punctuatedWordShare": round(has_punct / max(1, len(new_words)), 3),
            "capitalizedWordShare": round(has_upper / max(1, len(new_words)), 3),
            "annotations": counts,
        }
        report.append(row)

        if args.review:
            items = []
            for t, i1, i2, j1, j2 in ops:
                if t == "equal" or max(i2 - i1, j2 - j1) < 2:
                    continue
                at = old_words[i1]["start"] if i1 < len(old_words) else new_words[j1]["start"]
                ctx_o = " ".join(w["word"] for w in old_words[max(0, i1 - 4) : i2 + 4])
                ctx_n = " ".join(w["word"] for w in new_words[max(0, j1 - 4) : j2 + 4])
                items.append((at, t, ctx_o, ctx_n))
            carried = [(k, a, s) for k, a, s in outcomes if k in ("partial", "time", "lost")]
            review.append((row, items, carried))

    args.report.write_text(
        json.dumps({"totals": totals, "uploads": report}, indent=2, ensure_ascii=False)
    )

    if args.review:
        parts = [
            "<!doctype html><meta charset=utf-8><title>Transcribe 2 bake-off review</title>",
            "<style>body{font:14px system-ui;max-width:1100px;margin:2em auto}td{vertical-align:top;padding:4px 8px;border-bottom:1px solid #ddd}"
            ".o{color:#a33}.n{color:#262}h2{margin-top:2em}audio{height:28px}</style>",
            "<h1>Transcribe 2 vs production Whisper</h1><p>Each row is a stretch the two systems disagree on. Play it, then decide who's right.</p>",
        ]
        for row, items, carried in review:
            src = html.escape(f"{args.audio_url_prefix}{row['uploadId']}.wav")
            parts.append(
                f"<h2>{html.escape(row['title'])}</h2><p>{html.escape(row['channel'])} · {row['group']} · "
                f"disagreement {row['disagreement']:.1%} · {len(items)} stretches</p><table>"
            )
            for at, t, o, n in items[:60]:
                parts.append(
                    f"<tr><td><audio controls preload=none src='{src}#t={max(0, at - 2):.1f},{at + 8:.1f}'></audio><br>{at:.0f}s {t}</td>"
                    f"<td class=o>Whisper: {html.escape(o)}</td><td class=n>T2: {html.escape(n)}</td></tr>"
                )
            parts.append("</table>")
            if carried:
                parts.append("<h3>Annotations not carried exactly</h3><table>")
                for k, a, s in carried:
                    parts.append(
                        f"<tr><td>{a['kind']} {k}</td><td class=o>{html.escape(a.get('rawSpan') or '')}</td>"
                        f"<td class=n>{html.escape(s or '—')}</td><td>{html.escape(json.dumps(a['metadata']))}</td></tr>"
                    )
                parts.append("</table>")
        args.review.write_text("\n".join(parts))

    print(json.dumps(totals, indent=2))
    for r in report:
        print(
            f"{r['group']:5} {r['disagreement']:6.1%} speed {r['speedX']:5.1f}x timing p50 {r['medianTimingDeltaS']}s "
            f"loops {r['oldRepeatLoops']}/{r['newRepeatLoops']} oldOnly {len(r['oldOnlyStretches'])} newOnly {len(r['newOnlyStretches'])} "
            f"punct {r['punctuatedWordShare']} {r['title'][:50]}"
        )


if __name__ == "__main__":
    main()
