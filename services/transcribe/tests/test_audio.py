import shutil
import subprocess
import wave

import pytest

pytest.importorskip("numpy")

from src.audio import convert_to_wav, playlist_files, unversion_playlist

PLAYLIST = """#EXTM3U
#EXT-X-MAP:URI="AUDIO_init.mp4?v=123"
#EXTINF:7.0,
AUDIO_0000.m4s?v=123
#EXT-X-ENDLIST
"""


def test_a_playlist_names_plain_files():
    plain = PLAYLIST.replace("?v=123", "")
    assert unversion_playlist(PLAYLIST) == plain
    assert unversion_playlist(plain) == plain
    assert playlist_files(plain) == {"AUDIO_init.mp4", "AUDIO_0000.m4s"}


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="needs ffmpeg")
def test_ffmpeg_reads_a_versioned_rendition(tmp_path):
    playlist = tmp_path / "AUDIO.m3u8"
    subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=duration=3", "-c:a", "aac"]
        + ["-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", "AUDIO_init.mp4"]
        + ["-hls_segment_filename", str(tmp_path / "AUDIO_%04d.m4s"), "-hls_list_size", "0"]
        + [str(playlist)],
        check=True,
        cwd=tmp_path,
    )
    versioned = playlist.read_text().replace(".m4s", ".m4s?v=1").replace("init.mp4", "init.mp4?v=1")
    playlist.write_text(unversion_playlist(versioned))
    convert_to_wav(playlist, tmp_path / "out.wav")
    with wave.open(str(tmp_path / "out.wav")) as out:
        assert out.getnframes() / out.getframerate() == pytest.approx(3, abs=0.2)
