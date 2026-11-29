"""Fetch the pinned, acted CREMA-D subset used by the acoustic model."""

import concurrent.futures
from contextlib import closing
from http.client import HTTPException, HTTPSConnection
from pathlib import Path
import re
import sys
from tempfile import TemporaryDirectory
import time

REVISION = "1658cd342dff90010aa843eaeebd53610a08b1dc"
SOURCE_PATH = f"/media/CheyneyComputerScience/CREMA-D/{REVISION}/AudioWAV"
SENTENCES = ("DFA", "IOM", "ITH", "ITS", "IWL", "MTI", "TAI", "TIE")
CLASSES = ("ANG", "DIS", "FEA", "HAP", "NEU", "SAD")
RECORDING_NAME = re.compile(r"[0-9]{4}_[A-Z]{3}_(?:ANG|DIS|FEA|HAP|NEU|SAD)_(?:XX|LO|MD|HI)\.wav")
MAX_WAV_BYTES = 300_000


def complete_wave(header, size):
    return (44 <= size <= MAX_WAV_BYTES and header[:4] == b"RIFF" and header[8:12] == b"WAVE"
            and int.from_bytes(header[4:8], "little") + 8 == size)


def fetch(folder, filename):
    if not RECORDING_NAME.fullmatch(filename):
        raise ValueError(f"Invalid CREMA-D recording name: {filename!r}")
    target = folder / filename
    if target.is_file() and not target.is_symlink():
        with target.open("rb") as cached:
            header = cached.read(12)
            if complete_wave(header, cached.seek(0, 2)):
                return True
    for attempt in range(4):
        try:
            with closing(HTTPSConnection("media.githubusercontent.com", timeout=15)) as connection:
                connection.request("GET", f"{SOURCE_PATH}/{filename}")
                with connection.getresponse() as response:
                    if response.status == 404:
                        return False
                    if response.status != 200:
                        raise HTTPException(f"CREMA-D returned HTTP {response.status}")
                    expected = response.length
                    audio = response.read(MAX_WAV_BYTES + 1)
                    if expected is not None and len(audio) < expected:
                        raise HTTPException(f"Incomplete recording: {filename}")
            if not complete_wave(audio[:12], len(audio)):
                raise ValueError(f"Invalid WAV: {filename}")
            with TemporaryDirectory(dir=folder) as staging:
                staged = Path(staging) / filename
                staged.write_bytes(audio)
                staged.replace(target)
            return True
        except (OSError, HTTPException):
            if attempt == 3:
                raise
        time.sleep(1 + attempt)


def main():
    folder = Path(sys.argv[1])
    folder.mkdir(parents=True, exist_ok=True)
    filenames = sys.argv[2:] or [f"{actor}_{sentence}_{emotion}_XX.wav"
                                for actor in range(1001, 1092) for sentence in SENTENCES for emotion in CLASSES]
    with concurrent.futures.ThreadPoolExecutor(max_workers=16) as workers:
        fetched = sum(workers.map(lambda name: fetch(folder, name), filenames))
    print(f"Available source recordings: {fetched}/{len(filenames)}")


if __name__ == "__main__":
    main()
