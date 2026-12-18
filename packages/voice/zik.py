"""Trợ lý giọng nói ZiK chạy ngoại tuyến trên laptop."""

import argparse
from collections import deque
import http.client
import json
import logging
from logging.handlers import RotatingFileHandler
import os
from pathlib import Path
from queue import Empty, SimpleQueue
import re
import shutil
import sys
from threading import Event, Thread
import time
from urllib.parse import urlsplit
import wave

import numpy as np
import sherpa_onnx as sherpa
import sounddevice as sd

from download_models import ASR, ASR_MODELS, HERE, KWS, KWS_MODELS, TTS, TTS_MODEL, VAD


RATE = 16000
BLOCK = 512
MAX_SECONDS = 15
OUTPUT_TAIL = 0.12
UNREACHABLE = "Không kết nối được AgentHub."
CANCEL_WORDS = {"dừng", "thôi", "hủy", "huỷ"}


def load_config(create):
    example = HERE / "config.example.json"
    user_config = HERE / "config.json"
    if create and not user_config.exists():
        shutil.copyfile(example, user_config)
    config = json.loads(example.read_text(encoding="utf-8-sig"))
    if user_config.exists():
        config.update(json.loads(user_config.read_text(encoding="utf-8-sig")))
    for key in ("modelsDir", "tokenFile", "logFile"):
        config[key] = HERE / Path(os.path.expandvars(config[key])).expanduser()
    if not 1000 <= config["waitMs"] <= 300000:
        raise ValueError("waitMs phải từ 1000 đến 300000")
    if config["followUpSeconds"] < 0:
        raise ValueError("followUpSeconds phải từ 0 trở lên")
    return config


class SpeechModels:
    def __init__(self, config):
        root = config["modelsDir"]
        kws = root / KWS
        asr = root / ASR
        tts = root / TTS
        required = [kws / name for name in (*KWS_MODELS, "tokens.txt", "keywords-zik.txt")]
        required += [asr / name for name in (*ASR_MODELS, "tokens.txt")]
        required += [root / VAD, tts / TTS_MODEL, tts / "tokens.txt", tts / "espeak-ng-data/phontab"]
        for path in required:
            if not path.is_file():
                raise FileNotFoundError(f"Thiếu {path.name}. Hãy chạy download_models.py.")
        self.kws = sherpa.KeywordSpotter(
            str(kws / "tokens.txt"), *(str(kws / name) for name in KWS_MODELS),
            str(kws / "keywords-zik.txt"), num_threads=1,
            keywords_score=config["keywordsScore"], keywords_threshold=config["keywordsThreshold"],
        )
        self.asr = sherpa.OfflineRecognizer.from_transducer(
            *(str(asr / name) for name in ASR_MODELS), str(asr / "tokens.txt"), num_threads=2,
        )
        vad = sherpa.VadModelConfig(
            silero_vad=sherpa.SileroVadModelConfig(
                model=str(root / VAD), min_silence_duration=1.2, window_size=BLOCK,
                max_speech_duration=MAX_SECONDS,
            ),
            sample_rate=RATE, num_threads=1,
        )
        self.vad = sherpa.VoiceActivityDetector(vad, buffer_size_in_seconds=MAX_SECONDS + 2)
        voice = sherpa.OfflineTtsVitsModelConfig(
            model=str(tts / TTS_MODEL), tokens=str(tts / "tokens.txt"),
            data_dir=str(tts / "espeak-ng-data"),
        )
        self.tts = sherpa.OfflineTts(sherpa.OfflineTtsConfig(
            model=sherpa.OfflineTtsModelConfig(vits=voice, num_threads=2),
        ))

    def wake(self, stream, block):
        stream.accept_waveform(RATE, block)
        while self.kws.is_ready(stream):
            self.kws.decode_stream(stream)
            if keyword := self.kws.get_result(stream):
                return keyword
        return ""

    def transcribe(self, samples):
        stream = self.asr.create_stream()
        stream.accept_waveform(RATE, samples)
        self.asr.decode_stream(stream)
        return stream.result.text.strip()

    def finish_recording(self):
        self.vad.flush()
        if self.vad.empty():
            return ""
        return self.transcribe(self.vad.front.samples)


def resample(samples, source_rate, target_rate):
    if source_rate == target_rate or not len(samples):
        return samples
    count = round(len(samples) * target_rate / source_rate)
    positions = np.arange(count) * source_rate / target_rate
    return np.interp(positions, np.arange(len(samples)), samples).astype(np.float32)


def recognized_words(text):
    text = text.casefold()
    if "<unk>" in text or "�" in text:
        return ""
    return " ".join(re.findall(r"[^\W_]+", text))


def ask(config, text):
    try:
        url = urlsplit(config["daemonUrl"])
        if url.scheme not in {"http", "https"} or not url.hostname or url.username is not None:
            raise ValueError("daemonUrl")
        token = config["tokenFile"].read_text(encoding="utf-8-sig").strip()
        if not token:
            raise ValueError("tokenFile")
        connection_type = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
        connection = connection_type(url.hostname, url.port, timeout=config["waitMs"] / 1000 + 10)
        try:
            body = json.dumps({
                "text": text, "voice": True, "conversationId": config["conversationId"],
                "waitMs": config["waitMs"],
            }).encode("utf-8")
            connection.request("POST", url.path.rstrip("/") + "/api/assistant/ask", body, {
                "Authorization": f"Bearer {token}", "Content-Type": "application/json",
            })
            response = connection.getresponse()
            if response.status != 200:
                logging.warning("AgentHub trả mã HTTP %d", response.status)
                return UNREACHABLE
            spoken = json.load(response).get("spokenReply")
            if not isinstance(spoken, str) or not spoken.strip():
                raise ValueError("spokenReply")
            return spoken.strip()
        finally:
            connection.close()
    except (OSError, ValueError, AttributeError, http.client.HTTPException) as exc:
        # Log only the error type. Exceptions can include request headers.
        logging.warning("Yêu cầu tới AgentHub thất bại (%s)", type(exc).__name__)
        return UNREACHABLE


class Assistant:
    def __init__(self, config, models):
        self.config = config
        self.models = models
        self.frames = deque(maxlen=32)
        self.hotkey = Event()
        self.mic_ready_at = 0.0

    def capture(self, data, _frames, _time, _status):
        self.frames.append(data[:, 0].copy())

    def read_mic(self):
        try:
            block = self.frames.popleft()
        except IndexError:
            time.sleep(0.01)
            return None
        if time.monotonic() < self.mic_ready_at:
            return None
        return resample(block, self.input_rate, RATE)

    def take_hotkey(self):
        if not self.hotkey.is_set():
            return False
        self.hotkey.clear()
        return True

    def wait_for_wake(self, seconds=None):
        stream = self.models.kws.create_stream()
        deadline = float("inf") if seconds is None else time.monotonic() + seconds
        while time.monotonic() < deadline:
            if self.take_hotkey():
                return True
            block = self.read_mic()
            if block is not None and self.models.wake(stream, block):
                return True
        return False

    def listen(self, start_seconds=None):
        vad = self.models.vad
        vad.reset()
        self.frames.clear()
        start = max(time.monotonic(), self.mic_ready_at)
        deadline = start + (MAX_SECONDS if start_seconds is None else start_seconds)
        speech_started = False
        while time.monotonic() < deadline:
            if self.hotkey.is_set():
                return None
            block = self.read_mic()
            if block is not None:
                vad.accept_waveform(block)
                if not speech_started and vad.is_speech_detected():
                    speech_started = True
                    if start_seconds is not None:
                        deadline = time.monotonic() + MAX_SECONDS
                if not vad.empty():
                    break
        if not speech_started and vad.empty():
            return None
        return self.models.finish_recording()

    def play(self, samples, sample_rate, *, allow_wake=False):
        if self.take_hotkey():
            return True
        device = self.config["outputDevice"]
        info = sd.query_devices(device, "output")
        output_rate = int(info["default_samplerate"])
        samples = resample(np.asarray(samples, dtype=np.float32), sample_rate, output_rate)
        if not len(samples):
            return False
        position = 0

        def output(data, frames, _time, _status):
            nonlocal position
            chunk = samples[position:position + frames]
            data[:len(chunk)] = chunk[:, None]
            data[len(chunk):] = 0
            position += len(chunk)
            if position == len(samples):
                raise sd.CallbackStop

        self.frames.clear()
        if allow_wake:
            self.mic_ready_at = 0.0
            wake_stream = self.models.kws.create_stream()
        with sd.OutputStream(device=device, samplerate=output_rate,
                             channels=min(2, info["max_output_channels"]), dtype="float32",
                             latency="low", callback=output) as stream:
            try:
                while stream.active:
                    if self.take_hotkey():
                        return True
                    if allow_wake:
                        block = self.read_mic()
                        if block is not None and self.models.wake(wake_stream, block):
                            return True
                    else:
                        time.sleep(0.025)
            finally:
                if stream.active:
                    stream.abort()
                self.frames.clear()
                self.mic_ready_at = time.monotonic() + OUTPUT_TAIL
        return False

    def tone(self, frequency):
        timeline = np.arange(int(0.16 * RATE)) / RATE
        return self.play(0.25 * np.sin(2 * np.pi * frequency * timeline) * np.hanning(len(timeline)), RATE)

    def speak(self, text):
        # Speaker mode listens in the gaps between sentences. Headsets can
        # opt in to wake detection throughout playback when echo is inaudible.
        allow_wake = self.config["wakeDuringPlayback"]
        sentences = [text] if allow_wake else re.split(r"(?<=[.!?…])\s+", text.strip())
        for index, sentence in enumerate(sentences):
            if self.take_hotkey():
                return True
            if index and self.wait_for_wake(1.0):
                return True
            audio = self.models.tts.generate(sentence)
            if self.play(audio.samples, audio.sample_rate, allow_wake=allow_wake):
                return True
        return False

    def ask_and_speak(self, text):
        answer = SimpleQueue()
        Thread(target=lambda: answer.put(ask(self.config, text)), daemon=True).start()
        filler_at = time.monotonic() + 2
        stream = self.models.kws.create_stream()
        while True:
            if self.take_hotkey():
                return True
            try:
                reply = answer.get_nowait()
            except Empty:
                if time.monotonic() >= filler_at:
                    if self.speak("Để em xem…"):
                        return True
                    filler_at = float("inf")
                    stream = self.models.kws.create_stream()
                block = self.read_mic()
                if block is not None and self.models.wake(stream, block):
                    return True
            else:
                return self.speak(reply)

    def run(self):
        import keyboard

        device = self.config["inputDevice"]
        self.input_rate = RATE
        try:
            sd.check_input_settings(device=device, channels=1, samplerate=RATE, dtype="float32")
        except sd.PortAudioError:
            self.input_rate = int(sd.query_devices(device, "input")["default_samplerate"])
        hotkey = keyboard.add_hotkey(self.config["hotkey"], self.hotkey.set)
        try:
            with sd.InputStream(device=device, samplerate=self.input_rate, channels=1, dtype="float32",
                                blocksize=round(BLOCK * self.input_rate / RATE), callback=self.capture):
                logging.info("Đang chờ hey ZiK hoặc %s", self.config["hotkey"])
                while self.wait_for_wake():
                    self.converse()
        finally:
            keyboard.remove_hotkey(hotkey)

    def converse(self):
        while True:
            self.tone(880)
            start_seconds = None
            while True:
                text = self.listen(start_seconds)
                if self.take_hotkey():
                    break
                if text is not None:
                    logging.info("Nhận dạng: %s", text or "(trống)")
                words = recognized_words(text or "")
                if words in CANCEL_WORDS:
                    return
                if not words:
                    if text is not None or start_seconds is None:
                        if self.tone(260):
                            break
                    return
                if self.ask_and_speak(text):
                    break
                start_seconds = self.config["followUpSeconds"]
                if not start_seconds:
                    return


def test_wav(path, config, models, no_ask):
    with wave.open(str(path), "rb") as wav:
        if wav.getsampwidth() != 2:
            raise ValueError("--test-wav cần tệp WAV PCM 16 bit")
        samples = np.frombuffer(wav.readframes(wav.getnframes()), dtype="<i2")
        samples = samples.reshape(-1, wav.getnchannels()).mean(axis=1).astype(np.float32) / 32768
        samples = resample(samples, wav.getframerate(), RATE)
    # KWS needs trailing frames to confirm a wake word at the end of the file.
    padded = np.pad(samples, (0, RATE))
    stream = models.kws.create_stream()
    for offset in range(0, len(padded), BLOCK):
        keyword = models.wake(stream, padded[offset:offset + BLOCK])
        if keyword:
            print(f"Từ đánh thức: {keyword}")
            break
    else:
        print("Từ đánh thức: không phát hiện")
        return
    models.vad.reset()
    start = offset + BLOCK
    for offset in range(start, min(len(samples), start + MAX_SECONDS * RATE), BLOCK):
        models.vad.accept_waveform(padded[offset:offset + BLOCK])
        if not models.vad.empty():
            break
    text = models.finish_recording()
    print(f"Nhận dạng: {text or '(trống)'}")
    words = recognized_words(text)
    if words and words not in CANCEL_WORDS and not no_ask:
        print(f"Trả lời: {ask(config, text)}")


def main():
    for output in (sys.stdout, sys.stderr):
        if output is not None:
            output.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--test-wav", type=Path, help="Kiểm tra bằng WAV PCM 16 bit thay cho micro")
    parser.add_argument("--no-ask", action="store_true", help="Bỏ qua daemon khi kiểm tra WAV")
    args = parser.parse_args()
    if args.no_ask and not args.test_wav:
        parser.error("--no-ask cần --test-wav")
    try:
        config = load_config(create=args.test_wav is None)
        if args.test_wav is None:
            config["logFile"].parent.mkdir(parents=True, exist_ok=True)
            handler = RotatingFileHandler(config["logFile"], maxBytes=1024 * 1024, backupCount=1, encoding="utf-8")
            logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s", handlers=[handler])
        models = SpeechModels(config)
        if args.test_wav:
            test_wav(args.test_wav, config, models, args.no_ask)
        else:
            Assistant(config, models).run()
    except KeyboardInterrupt:
        logging.info("Đã dừng ZiK")
    except (OSError, EOFError, ValueError, TypeError, wave.Error, RuntimeError, sd.PortAudioError) as exc:
        if logging.getLogger().handlers:
            logging.error("ZiK: %s", exc)
        if sys.stderr is not None:
            print(f"ZiK: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
