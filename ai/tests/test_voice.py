"""Tests for voice messages (ai/src/ai/voice.py and POST /transcribe) without the Whisper model: the format checks,
decoding, the limits and the endpoint's answers. The model itself was tried on generated speech in Safari's
(MP4/AAC), Chrome's (WebM/Opus) and AIFF formats: word for word right, about 2.5 s for 5.5 s of speech."""

import io
import math
import struct
import wave

import pytest
from fastapi.testclient import TestClient

import ai.server
from ai import voice


def wav(seconds: float, rate: int = 8000) -> bytes:
    """A beep as a WAV file."""
    frames = b"".join(struct.pack("<h", int(8000 * math.sin(2 * math.pi * 440 * i / rate))) for i in range(int(seconds * rate)))
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(frames)
    return out.getvalue()


@pytest.mark.parametrize("head,kind", [
    (b"\x1aE\xdf\xa3" + b"\0" * 8, "webm"), (b"OggS" + b"\0" * 8, "ogg"), (b"\0\0\0\x20ftypM4A ", "mp4"),
    (b"RIFF\0\0\0\0WAVE", "wav"), (b"ID3\x04" + b"\0" * 8, "mp3"), (b"FORM\0\0\0\0AIFF", "aiff"),
    (b"%PDF-1.7", None), (b"<html>", None),
])
def test_formats_are_told_by_their_first_bytes(head, kind):
    assert voice.audio_kind(head) == kind


def test_decoding_gives_16_khz_mono_samples():
    samples = voice.decode(wav(1.5))
    assert abs(len(samples) - 1.5 * voice.RATE) < voice.RATE * 0.05 and -1 <= samples.min() and samples.max() <= 1


def test_a_too_long_recording_is_refused_before_transcribing(monkeypatch):
    monkeypatch.setattr(voice, "MAX_SECONDS", 1)
    with pytest.raises(voice.VoiceError, match="too long"):
        voice.decode(wav(3))


@pytest.mark.parametrize("data,message", [(b"", "empty"), (b"<html>hello</html>", "isn't an audio recording"),
                                          (b"OggS" + b"\0" * 100, "couldn't be read")])
def test_bad_recordings_are_plain_errors(data, message):
    with pytest.raises(voice.VoiceError, match=message):
        voice.Transcriber().transcribe(data)  # all fail before the model is needed


class FakeTranscriber:
    def __init__(self, result=None, error=None):
        self.result, self.error, self.calls = result, error, 0

    def transcribe(self, data):
        self.calls += 1
        if self.error:
            raise self.error
        return self.result


@pytest.fixture
def api(monkeypatch) -> TestClient:
    monkeypatch.setattr(ai.server, "STORE", "fixture")
    return TestClient(ai.server.app)


def send(api, data=b"OggS" + b"\0" * 50):
    return api.post("/transcribe", files={"file": ("voice.ogg", data, "audio/ogg")})


def test_the_text_comes_back(api, monkeypatch):
    fake = FakeTranscriber({"text": "Move my gym to 6 PM.", "language": "en", "seconds": 2.1})
    monkeypatch.setattr(ai.server, "transcriber", fake)
    assert send(api).json() == {"text": "Move my gym to 6 PM.", "language": "en", "seconds": 2.1}


def test_a_bad_recording_is_a_400_the_page_can_show(api, monkeypatch):
    monkeypatch.setattr(ai.server, "transcriber", FakeTranscriber(error=voice.VoiceError("the recording is empty")))
    response = send(api)
    assert response.status_code == 400 and response.json()["detail"] == "Couldn't turn that into text: the recording is empty"


def test_a_huge_upload_is_refused_without_transcribing(api, monkeypatch):
    fake = FakeTranscriber({"text": "x"})
    monkeypatch.setattr(ai.server, "transcriber", fake)
    monkeypatch.setattr(voice, "MAX_AUDIO_BYTES", 100)
    assert send(api, b"OggS" + b"\0" * 200).status_code == 413 and fake.calls == 0


def test_voice_can_be_switched_off(api, monkeypatch):
    monkeypatch.setattr(ai.server, "transcriber", None)
    assert send(api).status_code == 503


def test_real_data_mode_needs_a_login(api, monkeypatch):
    monkeypatch.setattr(ai.server, "STORE", "supabase")
    assert send(api).status_code == 401
