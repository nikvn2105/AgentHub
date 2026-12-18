"""Install the pinned sherpa-onnx release assets and tokenize the wake phrases."""

import argparse
import hashlib
import shutil
import sys
import tarfile
import tempfile
from pathlib import Path
from urllib.request import urlopen


HERE = Path(__file__).resolve().parent
RELEASES = "https://github.com/k2-fsa/sherpa-onnx/releases/download"
KWS = "sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01"
ASR = "sherpa-onnx-zipformer-vi-30M-int8-2026-02-09"
TTS = "vits-piper-vi_VN-vivos-x_low-int8"
VAD = "silero_vad.onnx"

KWS_MODELS = tuple(f"{part}-epoch-12-avg-2-chunk-16-left-64.int8.onnx"
                   for part in ("encoder", "decoder", "joiner"))
ASR_MODELS = ("encoder.int8.onnx", "decoder.onnx", "joiner.int8.onnx")
TTS_MODEL = "vi_VN-vivos-x_low.onnx"

# Asset names and sizes from the GitHub releases API. The older KWS release
# has no published digest, so its SHA-256 was computed from the release asset.
ASSETS = (
    ("kws-models", KWS + ".tar.bz2", 17626723,
     "f170013b4716e41b62b9bfd809687c207cef798ef9bc6534d524e17af9b6561a",
     (*KWS_MODELS, "tokens.txt", "bpe.model")),
    ("asr-models", VAD, 643854,
     "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6", ()),
    ("asr-models", ASR + ".tar.bz2", 26442384,
     "da8b637947091829d7ee9eda23da2a4ec7caa399233a3f4e34eb719fb2ea6b9b",
     (*ASR_MODELS, "tokens.txt")),
    ("tts-models", TTS + ".tar.bz2", 14683150,
     "dcbae732d8f8b574f66e3fb147d9210cf4bbeadaec498308dcddb85e5bf0122f",
     (TTS_MODEL, "tokens.txt", "espeak-ng-data/phontab")),
)


def install_asset(target, tag, name, size, digest, required):
    archive = name.endswith(".tar.bz2")
    installed = target / name.removesuffix(".tar.bz2")
    marker = installed / ".verified"
    if (archive and marker.is_file() and marker.read_text() == f"{size} {digest}"
        and all((installed / path).is_file() for path in required)) or (
        not archive and installed.is_file() and installed.stat().st_size == size
        and hashlib.sha256(installed.read_bytes()).hexdigest() == digest
    ):
        print(f"Đã có {name}", flush=True)
        return

    with tempfile.TemporaryDirectory(dir=target) as temp:
        part = Path(temp) / name
        print(f"Đang tải {name} ({size / 1024 ** 2:.1f} MiB)…", flush=True)
        sha = hashlib.sha256()
        received = 0
        with urlopen(f"{RELEASES}/{tag}/{name}", timeout=60) as response, part.open("wb") as out:
            while block := response.read(1024 * 1024):
                received += len(block)
                if received > size:
                    raise ValueError(f"{name}: dữ liệu vượt quá kích thước công bố")
                out.write(block)
                sha.update(block)
        if received != size or sha.hexdigest() != digest:
            raise ValueError(f"{name}: sai kích thước hoặc SHA-256")

        if archive:
            print(f"Đang giải nén {name}…", flush=True)
            with tarfile.open(part) as bundle:
                bundle.extractall(temp, filter="data")
            extracted = Path(temp) / installed.name
            if not all((extracted / path).is_file() for path in required):
                raise ValueError(f"{name}: thiếu tệp mô hình")
            if installed.exists():
                shutil.copytree(extracted, installed, dirs_exist_ok=True)
            else:
                extracted.rename(installed)
            marker.write_text(f"{size} {digest}")
        else:
            part.replace(installed)
        print(f"Đã kiểm tra {name} (SHA-256 {sha.hexdigest()})", flush=True)


def write_keywords(target):
    model = target / KWS
    # SentencePiece pieces from this release's bpe.model, in sherpa's
    # text2token format. Keeping these fixed avoids a tokenizer dependency.
    phrases = {
        "HEY ZIK": "▁HE Y ▁ Z I K",
        "HEY ZICK": "▁HE Y ▁ Z IC K",
        "HAY ZIK": "▁HA Y ▁ Z I K",
        "HAZIK": "▁HA Z I K",
        "HAZICK": "▁HA Z IC K",
    }
    vocabulary = {line.split()[0] for line in (model / "tokens.txt").read_text(encoding="utf-8").splitlines()}
    if any(token not in vocabulary for pieces in phrases.values() for token in pieces.split()):
        raise ValueError("Từ đánh thức không khớp bộ token của mô hình KWS")
    keywords = "".join(f"{pieces} @HEY_ZIK\n" for pieces in phrases.values())
    path = model / "keywords-zik.txt"
    if not path.is_file() or path.read_text(encoding="utf-8") != keywords:
        path.write_text(keywords, encoding="utf-8")
    print(f"Từ đánh thức: {', '.join(phrases)}", flush=True)


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dir", type=Path, default=HERE / "models")
    target = parser.parse_args().dir.resolve()
    target.mkdir(parents=True, exist_ok=True)
    try:
        for asset in ASSETS:
            install_asset(target, *asset)
        write_keywords(target)
    except (OSError, ValueError, tarfile.TarError) as exc:
        parser.exit(1, f"Không cài được mô hình: {exc}\n")


if __name__ == "__main__":
    main()
