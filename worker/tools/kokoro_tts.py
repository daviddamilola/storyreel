#!/usr/bin/env python3
"""Narration with the open Kokoro voice model, on the CPU.

Usage: kokoro_tts.py <text_file> <out.wav> <voice> <speed> <lang> <model_dir>
The two model files (about 340 MB together) are downloaded once into model_dir from the
kokoro-onnx project's GitHub releases. Needs: pip install kokoro-onnx soundfile
"""
import os, sys, urllib.request

def fail(msg):
    sys.stderr.write(msg + "\n"); sys.exit(2)

if len(sys.argv) != 7: fail(__doc__)
text_file, out, voice, speed, lang, model_dir = sys.argv[1:7]
try:
    import soundfile as sf
    from kokoro_onnx import Kokoro
except Exception as e:
    fail("The kokoro narration provider needs: pip install kokoro-onnx soundfile (" + str(e) + ")")

BASE = os.environ.get("STORYREEL_KOKORO_BASE_URL", "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0")
FILES = {"kokoro-v1.0.onnx": 300_000_000, "voices-v1.0.bin": 20_000_000}  # name -> smallest plausible size
os.makedirs(model_dir, exist_ok=True)
for name, min_size in FILES.items():
    path = os.path.join(model_dir, name)
    if os.path.exists(path) and os.path.getsize(path) >= min_size: continue
    sys.stderr.write(f"Downloading {name} (first run only)...\n")
    tmp = path + ".part"
    try:
        urllib.request.urlretrieve(f"{BASE}/{name}", tmp)
    except Exception as e:
        fail(f"Could not download {name} from {BASE}: {e}")
    if os.path.getsize(tmp) < min_size: fail(f"Downloaded {name} is too small to be the model file")
    os.replace(tmp, path)

text = open(text_file, encoding="utf-8").read().strip().replace("’", "'")
if not text: fail("No text to speak")
k = Kokoro(os.path.join(model_dir, "kokoro-v1.0.onnx"), os.path.join(model_dir, "voices-v1.0.bin"))
voices = sorted(k.get_voices()) if hasattr(k, "get_voices") else []
if voices and voice not in voices: fail(f'Unknown Kokoro voice "{voice}". Available: ' + ", ".join(voices))
audio, sr = k.create(text, voice=voice, speed=float(speed), lang=lang)
sf.write(out, audio, sr)
