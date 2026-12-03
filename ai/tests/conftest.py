"""Shared test setup."""

import os

# Tests never start the real long-term memory (it would call the model and write ai/memory/).
# This runs before any test imports ai.server.
os.environ["MEMORY"] = "off"
# Nor the Whisper model for voice messages (it would download 0.5 GB and load it); tests use a fake transcriber.
os.environ["VOICE"] = "off"
