"""Voice messages: speech to text with Whisper (faster-whisper), on the AI server itself.

The chat's microphone button records a short message in the browser and sends it to POST /transcribe; the text
comes back into the message box, where the user can fix it before sending. The journal's Speak button does the same
for entries, in 2-minute pieces for long ones; the words go into the entry, to check before saving. The audio never leaves Steady's own
server (no Google or Apple speech service), and it isn't stored: it's read in memory and dropped.

Settings (environment variables):
    WHISPER_MODEL   a faster-whisper model name: tiny, base, small (default), medium, large-v3-turbo, ...
                    "small" handles many languages, is about 0.5 GB, and turns 10 s of speech into text in about
                    a second or two on a laptop CPU
    WHISPER_DEVICE  cpu (default) or cuda
    VOICE           off: no voice messages (the endpoint answers 503)

Browsers record in different formats (Chrome and Firefox: WebM/Opus; Safari on iPhone and Mac: MP4/AAC); the
decoder (PyAV, FFmpeg) reads all of them.
"""

import io
import os
import threading

import numpy as np

MAX_AUDIO_BYTES = 10 * 1024 * 1024  # about 5 minutes of Safari's AAC; the website stops recording at 2
MAX_SECONDS = 150
RATE = 16000  # what Whisper listens at


class VoiceError(Exception):
    """A problem with the recording, in words the user can act on."""


def audio_kind(data: bytes) -> str | None:
    """The recording's format from its first bytes (its name and type can't be trusted), or None."""
    if data[:4] == b"\x1aE\xdf\xa3":
        return "webm"
    if data[:4] == b"OggS":
        return "ogg"
    if data[4:8] == b"ftyp":
        return "mp4"
    if data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        return "wav"
    if data[:3] == b"ID3" or (len(data) > 1 and data[0] == 0xFF and data[1] & 0xE0 == 0xE0):
        return "mp3"  # also AAC in ADTS frames, which starts the same way
    if data[:4] == b"FORM" and data[8:12] in (b"AIFF", b"AIFC"):
        return "aiff"
    return None


def decode(data: bytes) -> np.ndarray:
    """The recording as 16 kHz mono samples between -1 and 1. (faster-whisper's own decoder passes an option PyAV 19
    no longer has, so it's done here; it also lets the length be checked before any transcribing.)"""
    import av  # PyAV, installed with faster-whisper

    chunks = []
    with av.open(io.BytesIO(data), mode="r") as container:
        resampler = av.AudioResampler(format="s16", layout="mono", rate=RATE)
        for frame in container.decode(audio=0):
            for piece in resampler.resample(frame):
                chunks.append(piece.to_ndarray().reshape(-1))
            if sum(len(c) for c in chunks) > MAX_SECONDS * RATE:
                raise VoiceError("the recording is too long; keep voice messages under 2 minutes")
        for piece in resampler.resample(None):
            chunks.append(piece.to_ndarray().reshape(-1))
    if not chunks:
        raise VoiceError("the recording has no sound in it")
    return np.concatenate(chunks).astype(np.float32) / 32768.0


class Transcriber:
    """Loads the Whisper model on first use (or with warm_up), once, and shares it between requests."""

    def __init__(self, model: str | None = None, device: str | None = None):
        self.model_name = model or os.getenv("WHISPER_MODEL", "small")
        self.device = device or os.getenv("WHISPER_DEVICE", "cpu")
        self._model = None
        self._lock = threading.Lock()

    def model(self):
        with self._lock:
            if self._model is None:
                from faster_whisper import WhisperModel  # imported here: the server starts without it if VOICE=off

                self._model = WhisperModel(self.model_name, device=self.device,
                                           compute_type="int8" if self.device == "cpu" else "float16")
            return self._model

    def warm_up(self) -> None:
        """Download (the first time) and load the model, so the first voice message doesn't wait for it."""
        try:
            self.model()
        except Exception as error:  # noqa: BLE001 (no network, no disk: voice messages fail later with a clear error)
            print(f"Voice messages: couldn't load Whisper {self.model_name!r} yet: {error!r}")

    def transcribe(self, data: bytes) -> dict:
        """{'text', 'language', 'seconds'} for a recording. Raises VoiceError for recordings it can't use."""
        if not data:
            raise VoiceError("the recording is empty")
        if len(data) > MAX_AUDIO_BYTES:
            raise VoiceError("the recording is too long; keep voice messages under 2 minutes")
        if audio_kind(data) is None:
            raise VoiceError("that isn't an audio recording Steady can read")
        try:
            audio = decode(data)
        except VoiceError:
            raise
        except Exception as error:  # a damaged file, an unknown codec
            raise VoiceError(f"the recording couldn't be read ({type(error).__name__})") from None
        # vad_filter skips silence (a pause before speaking would otherwise invite made-up words); each message is
        # short and stands alone, so no conditioning on earlier text.
        segments, info = self.model().transcribe(audio, beam_size=5, vad_filter=True, condition_on_previous_text=False)
        text = " ".join(segment.text.strip() for segment in segments).strip()
        return {"text": text, "language": info.language, "seconds": round(len(audio) / RATE, 1)}
