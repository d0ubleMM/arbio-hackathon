"""Fetch the pinned, acted CREMA-D subset used by the acoustic model."""

import concurrent.futures
from pathlib import Path
import socket
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.request import urlopen

REVISION = "1658cd342dff90010aa843eaeebd53610a08b1dc"
SOURCE = f"https://media.githubusercontent.com/media/CheyneyComputerScience/CREMA-D/{REVISION}/AudioWAV"
SENTENCES = ("DFA", "IOM", "ITH", "ITS", "IWL", "MTI", "TAI", "TIE")
CLASSES = ("ANG", "DIS", "FEA", "HAP", "NEU", "SAD")


def fetch(folder, filename):
    target = folder / filename
    if target.exists():
        return True
    for attempt in range(4):
        try:
            with urlopen(f"{SOURCE}/{filename}", timeout=15) as response:
                audio = response.read(300_000)
            if audio[:4] != b"RIFF" or audio[8:12] != b"WAVE":
                raise ValueError(f"Invalid WAV: {filename}")
            target.write_bytes(audio)
            return True
        except HTTPError as error:
            if error.code == 404:
                return False
            if attempt == 3:
                raise
        except (URLError, socket.timeout):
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
