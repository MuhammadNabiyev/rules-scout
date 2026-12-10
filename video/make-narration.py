"""One MP3 per narration line with the free Microsoft Edge neural voice en-GB-RyanNeural (calm pace, no music).

    python video/make-narration.py [voice] [outDir]

Writes <outDir>/<id>.mp3, <outDir>/<id>.words.json (word start/end in seconds, used to time the highlights to the
spoken words) and durations.json. Default outDir: video-out/narration.
"""
import asyncio
import json
import pathlib
import re
import subprocess
import sys

import edge_tts
import imageio_ffmpeg

HERE = pathlib.Path(__file__).resolve().parent
VOICE = sys.argv[1] if len(sys.argv) > 1 else "en-GB-RyanNeural"
OUT = pathlib.Path(sys.argv[2]) if len(sys.argv) > 2 else HERE.parent / "video-out" / "narration"
RATE = "-4%"

lines = json.loads((HERE / "narration.json").read_text(encoding="utf-8"))
OUT.mkdir(parents=True, exist_ok=True)
ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()


def duration(path: pathlib.Path) -> float:
    info = subprocess.run([ffmpeg, "-hide_banner", "-i", str(path)], capture_output=True, text=True).stderr
    m = re.search(r"Duration: (\d+):(\d+):([\d.]+)", info)
    return int(m[1]) * 3600 + int(m[2]) * 60 + float(m[3]) if m else 4.0


async def one(line, durations):
    mp3 = OUT / f"{line['id']}.mp3"
    words = []
    comm = edge_tts.Communicate(line["say"], VOICE, rate=RATE, boundary="WordBoundary")
    with open(mp3, "wb") as f:
        async for chunk in comm.stream():
            if chunk["type"] == "audio":
                f.write(chunk["data"])
            elif chunk["type"] == "WordBoundary":
                words.append({"text": chunk["text"], "start": chunk["offset"] / 1e7, "end": (chunk["offset"] + chunk["duration"]) / 1e7})
    (OUT / f"{line['id']}.words.json").write_text(json.dumps(words, indent=1), encoding="utf-8")
    durations[line["id"]] = duration(mp3)
    print(f"{line['id']:<11}{durations[line['id']]:6.2f}s  {len(line['say'].split()):3d} words, {len(words)} boundaries")


async def main():
    durations = {}
    for line in lines:
        await one(line, durations)
    (OUT / "durations.json").write_text(json.dumps(durations, indent=2), encoding="utf-8")
    print(f"speech total {sum(durations.values()):.1f}s")


asyncio.run(main())
