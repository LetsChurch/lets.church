import shutil
import subprocess
import wave

import pytest

pytest.importorskip("numpy")

from src.audio import convert_to_wav


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="needs ffmpeg")
def test_takes_the_audio_out_of_a_video(tmp_path):
    # Without a file extension, as originals are stored.
    source = tmp_path / "download"
    subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=duration=3:size=64x64"]
        + ["-f", "lavfi", "-i", "sine=duration=3", "-c:a", "aac", "-f", "mp4", str(source)],
        check=True,
    )
    convert_to_wav(source, tmp_path / "out.wav")
    with wave.open(str(tmp_path / "out.wav")) as out:
        assert (out.getnchannels(), out.getframerate()) == (1, 16000)
        assert out.getnframes() / 16000 == pytest.approx(3, abs=0.2)
