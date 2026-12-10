"""Builds video-out/rules-scout-demo.mp4 from stills, highlights and the narration. Everything is drawn per frame here:
pan/zoom on a still, highlight boxes and chips timed to spoken words, a cursor with click ripple on the UI scenes,
the paper frame and caption band (layers/chrome-*.png), cards, and a thin progress line.

    python video/build-video.py                 # all scenes
    python video/build-video.py --only v1trace  # re-render one scene (then re-run without --only to join)
    python video/build-video.py --probe v1trace:6.5,v2trace:9   # stills of single moments into video-out/probe/

Inputs : video-out/narration/*.mp3 + *.words.json + durations.json (video/make-narration.py),
         video-out/layers/* (video/render-layers.py), video-out/ui/* (video/capture-ui.py), docs/img/*.png
Output : video-out/rules-scout-demo.mp4 (1920x1080 30 fps, H.264 yuv420p + AAC, narration only, no music),
         video-out/timeline.json (scene start/end, for the YouTube description)
"""
import argparse
import json
import math
import pathlib
import re
import subprocess
import sys
from multiprocessing import Pool

import cv2
import imageio_ffmpeg
import numpy as np
from PIL import Image, ImageDraw, ImageFont

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import scenes as S  # noqa: E402

OUT = S.OUT
FF = imageio_ffmpeg.get_ffmpeg_exe()
FPS = 30
W, H = 1920, 1080
SX, SY, SW, SH = 120, 24, 1680, 945
SS = 2                       # supersampling of the pan/zoom window
LEAD, TAIL = 0.35, 0.5       # silence before / after each narration line
FADE = 0.22                  # fade from/to paper at scene edges
NOTE_FADE = 0.3              # highlight cross-fade
PAPER, INK, ACCENT = (244, 240, 232), (36, 36, 31), (201, 54, 27)
FONT_MONO = str(OUT / "fonts" / "IBMPlexMono-Medium.ttf")

NARR = {e["id"]: e for e in json.loads((S.HERE / "narration.json").read_text(encoding="utf-8"))}
DUR = json.loads((OUT / "narration" / "durations.json").read_text(encoding="utf-8"))


def scene_length(sc):
    return max(LEAD + DUR[sc["id"]] + TAIL, S.MIN_LEN.get(sc["id"], 0))


# ---------------------------------------------------------------------------------------------------------------------
# cues
def norm(t):
    return re.sub(r"[^\w.\-]", "", t.lower()).strip(".-")


def load_words(sid):
    return json.loads((OUT / "narration" / f"{sid}.words.json").read_text(encoding="utf-8"))


def cue(spec, words, length):
    if isinstance(spec, (int, float)):
        return float(spec)
    m = re.match(r"^(w:)?([^+@]*?)(?:@(\d+))?(?:\s*([+-]\d+(?:\.\d+)?))?$", spec.strip())
    kind, key, nth, off = m.group(1), m.group(2), int(m.group(3) or 1), float(m.group(4) or 0)
    if not kind:
        base = {"end": LEAD + (words[-1]["end"] if words else 0), "start": 0.0}[key]
        return base + off
    want = norm(key)
    hits = [w for w in words if norm(w["text"]) == want or norm(w["text"].split()[0]) == want]
    if len(hits) < nth:
        raise SystemExit(f"cue {spec!r}: word not found in narration")
    return LEAD + hits[nth - 1]["start"] + off


def smooth(u):
    u = min(max(u, 0.0), 1.0)
    return u * u * (3 - 2 * u)


def cam_at(kfs, t):
    if t <= kfs[0][0]:
        return kfs[0][1]
    for (ta, a), (tb, b) in zip(kfs, kfs[1:]):
        if t <= tb:
            u = smooth((t - ta) / (tb - ta)) if tb > ta else 1.0
            return tuple(x + (y - x) * u for x, y in zip(a, b))
    return kfs[-1][1]


# ---------------------------------------------------------------------------------------------------------------------
# annotated variants of a still
_font_cache = {}


def mono(size):
    if size not in _font_cache:
        _font_cache[size] = ImageFont.truetype(FONT_MONO, size)
    return _font_cache[size]


def draw_items(img, items, ox, oy, stroke, dim=0.6):
    """img: PIL RGB (cropped still); items in absolute source coords; (ox, oy) = crop offset."""
    d = ImageDraw.Draw(img)
    spots = [it for it in items if it[0] == "spot"]
    if spots:  # dim everything outside the spotlighted rects
        arr = np.asarray(img).astype(np.float32)
        mask = Image.new("L", img.size, 0)
        md = ImageDraw.Draw(mask)
        for _, (x, y, w, h) in spots:
            md.rounded_rectangle((x - ox - 6, y - oy - 6, x - ox + w + 6, y - oy + h + 6), radius=14, fill=255)
        m = (np.asarray(mask).astype(np.float32) / 255.0)[..., None]
        wash = arr * (1 - dim) + np.array(PAPER, np.float32) * dim
        img.paste(Image.fromarray((arr * m + wash * (1 - m)).astype(np.uint8)))
        d = ImageDraw.Draw(img)
    for it in items:
        kind = it[0]
        if kind in ("box", "spot"):
            x, y, w, h = it[1]
            x, y = x - ox, y - oy
            pad = 8 if kind == "box" else 6
            r = (x - pad, y - pad, x + w + pad, y + h + pad)
            d.rounded_rectangle(r, radius=12, outline=(255, 252, 246), width=stroke + 4)
            d.rounded_rectangle(r, radius=12, outline=ACCENT, width=stroke)
        elif kind == "bars":  # small horizontal bar chart drawn into an empty area of a still
            (x, y, w, h), title, data, vmax = it[1], it[2], it[3], it[4]
            x, y = x - ox, y - oy
            d.rectangle((x, y, x + w, y + h), fill=(250, 247, 241), outline=INK, width=3)
            d.text((x + 30, y + 24), title, font=mono(30), fill=(98, 95, 85))
            head = 92
            rh = (h - head - 18) / len(data)
            left, right = 250, 300
            for i, (label, val) in enumerate(data):
                cy = y + head + i * rh + rh / 2
                d.text((x + 30, cy), label, font=mono(int(rh * 0.42)), fill=INK, anchor="lm")
                bw = max(6, (w - left - right) * val / vmax)
                d.rectangle((x + left, cy - rh * 0.27, x + left + bw, cy + rh * 0.27), fill=ACCENT)
                d.text((x + left + bw + 18, cy), f"{val:,}", font=mono(int(rh * 0.42)), fill=INK, anchor="lm")
        elif kind == "chip":
            (x, y, w, h), text = it[1], it[2]
            x, y = x - ox, y - oy
            font = mono(int(h * 0.68))
            tw = d.textlength(text, font=font)
            w = max(w, tw + h * 0.9)
            d.rounded_rectangle((x - 3, y - 3, x + w + 3, y + h + 3), radius=h * 0.28 + 3, fill=(255, 252, 246))
            d.rounded_rectangle((x, y, x + w, y + h), radius=h * 0.28, fill=ACCENT)
            d.text((x + w / 2, y + h / 2 + 1), text, font=font, fill=(255, 250, 244), anchor="mm")


def build_variants(seg, words, length, base_rgb, ox, oy, stroke):
    dim = seg.get("dim", 0.6)
    """[(t_on, PIL image)] — variant 0 is the plain still; each note group switches to a new variant."""
    variants = [(-1e9, Image.fromarray(base_rgb))]
    active = []
    for spec, group in seg.get("notes", []):
        t = cue(spec, words, length)
        active = (active if group.get("keep") else []) + list(group["items"])
        img = Image.fromarray(base_rgb)
        if active:
            draw_items(img, active, ox, oy, stroke, dim)
        variants.append((t, img))
    variants.sort(key=lambda v: v[0])
    return variants


# ---------------------------------------------------------------------------------------------------------------------
def make_cursor():
    k = 4
    im = Image.new("RGBA", (34 * k, 46 * k), (0, 0, 0, 0))
    pts = [(2, 2), (2, 34), (10, 27), (16, 41), (22, 38), (16, 25), (27, 25)]
    pts = [(x * k, y * k) for x, y in pts]
    sh = Image.new("RGBA", im.size, (0, 0, 0, 0))
    ImageDraw.Draw(sh).polygon([(x + 3 * k, y + 3 * k) for x, y in pts], fill=(0, 0, 0, 90))
    sh = sh.filter(__import__("PIL.ImageFilter", fromlist=["x"]).GaussianBlur(2 * k))
    im = Image.alpha_composite(sh, im)
    d = ImageDraw.Draw(im)
    d.polygon(pts, fill=(250, 248, 243), outline=(250, 248, 243), width=3 * k)
    d.polygon(pts, fill=INK)
    return np.asarray(im.resize((34, 46), Image.LANCZOS))


def paste_rgba(frame, sprite, x, y, alpha=1.0):
    h, w = sprite.shape[:2]
    x0, y0 = int(round(x)), int(round(y))
    x1, y1 = min(x0 + w, frame.shape[1]), min(y0 + h, frame.shape[0])
    if x1 <= 0 or y1 <= 0 or x0 >= frame.shape[1] or y0 >= frame.shape[0]:
        return
    sx0, sy0 = max(0, -x0), max(0, -y0)
    x0, y0 = max(x0, 0), max(y0, 0)
    sp = sprite[sy0:sy0 + (y1 - y0), sx0:sx0 + (x1 - x0)]
    a = (sp[..., 3:4].astype(np.float32) / 255.0) * alpha
    region = frame[y0:y1, x0:x1].astype(np.float32)
    frame[y0:y1, x0:x1] = (region * (1 - a) + sp[..., :3].astype(np.float32) * a).astype(np.uint8)


# ---------------------------------------------------------------------------------------------------------------------
class Segment:
    def __init__(self, seg, words, length, is_card):
        self.seg, self.words, self.length = seg, words, length
        src = cv2.imread(seg["src"], cv2.IMREAD_COLOR)
        if src is None:
            raise SystemExit(f"missing still {seg['src']}")
        rgb = cv2.cvtColor(src, cv2.COLOR_BGR2RGB)
        self.oy = 0
        if seg.get("crop"):
            y0, y1 = max(0, seg["crop"][0]), min(rgb.shape[0], seg["crop"][1])
            rgb, self.oy = rgb[y0:y1], y0
        self.ox = 0
        self.rgb = np.ascontiguousarray(rgb)
        self.ih, self.iw = self.rgb.shape[:2]
        self.out_w, self.out_h = (W, H) if is_card else (SW, SH)
        ui = "UI" if "ui" in pathlib.Path(seg["src"]).parts else ""
        stroke = 5 if ui else 6
        self.variants = [(t, np.asarray(img)) for t, img in build_variants(seg, words, length, self.rgb, self.ox, self.oy, stroke)]
        self.cam = [(cue(t, words, length), c) for t, c in seg["cam"]]
        self.cam.sort(key=lambda k: k[0])
        self.t0 = cue(seg.get("t0", 0), words, length)
        self.xf = seg.get("xf", 0.0)
        self.cursor = [(cue(t, words, length), p) for t, p in seg.get("cursor", [])]
        self.clicks = [cue(t, words, length) for t in seg.get("clicks", [])]
        self.cursor_hide = cue(seg["cursor_hide"], words, length) if "cursor_hide" in seg else None

    def window(self, t):
        x0, y0, w = cam_at(self.cam, t)
        w = min(w, self.iw)
        h = w * self.out_h / self.out_w
        x0 = min(max(x0, 0), self.iw - w)
        y0 = min(max(y0 - self.oy, 0), self.ih - h) + self.oy
        return x0, y0, w

    def warp(self, arr, t):
        x0, y0, w = self.window(t)
        s = self.out_w * SS / w
        M = np.float32([[s, 0, -(x0 - self.ox) * s], [0, s, -(y0 - self.oy) * s]])
        big = cv2.warpAffine(arr, M, (self.out_w * SS, self.out_h * SS), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)
        return cv2.resize(big, (self.out_w, self.out_h), interpolation=cv2.INTER_AREA)

    def render(self, t):
        vs = self.variants
        i = max(j for j, v in enumerate(vs) if v[0] <= t)
        frame = self.warp(vs[i][1], t)
        if i > 0:
            u = smooth((t - vs[i][0]) / NOTE_FADE)
            if u < 1:
                prev = self.warp(vs[i - 1][1], t)
                frame = cv2.addWeighted(frame, u, prev, 1 - u, 0)
        return self.draw_cursor(frame, t)

    def draw_cursor(self, frame, t):
        if not self.cursor or t < self.cursor[0][0]:
            return frame
        alpha = smooth((t - self.cursor[0][0]) / 0.25)
        if self.cursor_hide is not None:
            alpha *= 1 - smooth((t - self.cursor_hide) / 0.2)
        if alpha <= 0:
            return frame
        kfs = [(tt, p) for tt, p in self.cursor]
        pos = cam_at([(tt, (p[0], p[1], 0)) for tt, p in kfs], t)
        x0, y0, w = self.window(t)
        s = self.out_w / w
        px, py = (pos[0] - x0) * s, (pos[1] - y0) * s
        frame = frame.copy()
        for ct in self.clicks:
            u = (t - ct) / 0.5
            if 0 <= u <= 1:
                over = frame.copy()
                cv2.circle(over, (int(px), int(py)), int(10 + 46 * smooth(u)), ACCENT, 4, cv2.LINE_AA)
                frame = cv2.addWeighted(over, 0.85 * (1 - u), frame, 1 - 0.85 * (1 - u), 0)
        paste_rgba(frame, CURSOR, px - 2, py - 2, alpha)
        return frame


CURSOR = make_cursor()


# ---------------------------------------------------------------------------------------------------------------------
def render_scene(args):
    sid, start, total, only_times = args
    sc = next(s for s in S.SCENES if s["id"] == sid)
    words = load_words(sid)
    length = scene_length(sc)
    is_card = sc["kind"] == "card"
    segs = [Segment(sg, words, length, is_card) for sg in sc["segments"]]
    chrome = None if is_card else np.asarray(Image.open(OUT / "layers" / f"chrome-{sid}.png").convert("RGB"))
    paper = np.full((H, W, 3), PAPER, np.uint8)

    def frame_at(t):
        # pick the segment whose t0 <= t; cross-fade from the previous one during its xf
        idx = max(i for i, sg in enumerate(segs) if sg.t0 <= t + 1e-6)
        sg = segs[idx]
        content = sg.render(t)
        if idx > 0 and sg.xf > 0 and t < sg.t0 + sg.xf:
            u = smooth((t - sg.t0) / sg.xf)
            content = cv2.addWeighted(content, u, segs[idx - 1].render(t), 1 - u, 0)
        if is_card:
            fr = content
        else:
            fr = chrome.copy()
            fr[SY:SY + SH, SX:SX + SW] = content
        a = min(1.0, smooth(t / FADE), smooth((length - t) / FADE))
        if a < 1:
            fr = cv2.addWeighted(fr, a, paper, 1 - a, 0)
        if not is_card:
            p = (start + t) / total
            fr[H - 4:H, 0:int(W * p)] = ACCENT
        return fr

    if only_times is not None:
        return [(t, frame_at(t)) for t in only_times]

    n = int(round(length * FPS))
    path = OUT / "scenes" / f"{sid}.mp4"
    path.parent.mkdir(exist_ok=True)
    cmd = [FF, "-hide_banner", "-loglevel", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS),
           "-i", "-", "-c:v", "libx264", "-preset", "medium", "-crf", "19", "-pix_fmt", "yuv420p", "-r", str(FPS), "-g", "60", str(path)]
    p = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    for k in range(n):
        p.stdin.write(np.ascontiguousarray(frame_at(k / FPS)).tobytes())
    p.stdin.close()
    if p.wait() != 0:
        raise SystemExit(f"ffmpeg failed for {sid}")
    print(f"{sid:<11} {length:5.1f}s  {n} frames", flush=True)
    return sid


def timeline():
    t, tl = 0.0, []
    for sc in S.SCENES:
        L = scene_length(sc)
        tl.append({"id": sc["id"], "scene": NARR[sc["id"]]["scene"], "start": round(t, 2), "length": round(L, 2)})
        t += L
    return tl, t


def join(tl, total):
    listing = OUT / "scenes" / "list.txt"
    listing.write_text("".join(f"file '{(OUT / 'scenes' / (e['id'] + '.mp4')).as_posix()}'\n" for e in tl), encoding="utf-8")
    inputs, chains = [], []
    for i, e in enumerate(tl):
        inputs += ["-i", str(OUT / "narration" / f"{e['id']}.mp3")]
        ms = int((e["start"] + LEAD) * 1000)
        chains.append(f"[{i + 1}:a]aformat=sample_rates=48000:channel_layouts=stereo,adelay={ms}|{ms}[a{i}]")
    mix = "".join(f"[a{i}]" for i in range(len(tl))) + f"amix=inputs={len(tl)}:normalize=0:dropout_transition=0,loudnorm=I=-16:TP=-1.5:LRA=9,atrim=0:{total:.3f}[a]"
    final = OUT / "rules-scout-demo.mp4"
    subprocess.run([FF, "-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", str(listing), *inputs,
                    "-filter_complex", ";".join(chains + [mix]), "-map", "0:v", "-map", "[a]", "-c:v", "copy",
                    "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movflags", "+faststart", str(final)], check=True)
    return final


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", help="comma separated scene ids to (re)render, no join")
    ap.add_argument("--probe", help="id:t[,t...][;id:t] -> still frames in video-out/probe/")
    ap.add_argument("--procs", type=int, default=5)
    a = ap.parse_args()
    tl, total = timeline()
    (OUT / "timeline.json").write_text(json.dumps({"total": round(total, 2), "scenes": tl}, indent=1), encoding="utf-8")
    starts = {e["id"]: e["start"] for e in tl}
    if a.probe:
        (OUT / "probe").mkdir(exist_ok=True)
        for part in a.probe.split(";"):
            sid, ts = part.split(":")
            times = [float(x) for x in ts.split(",")]
            for t, fr in render_scene((sid, starts[sid], total, times)):
                Image.fromarray(fr).save(OUT / "probe" / f"{sid}-{t:05.2f}.png")
        return
    ids = a.only.split(",") if a.only else [e["id"] for e in tl]
    jobs = [(i, starts[i], total, None) for i in ids]
    with Pool(a.procs) as pool:
        for _ in pool.imap_unordered(render_scene, jobs):
            pass
    if not a.only:
        final = join(tl, total)
        mb = final.stat().st_size / 1e6
        print(f"done: {final}  {total:.1f}s  {mb:.1f} MB")
    else:
        print("scenes rendered; run without --only to join")


if __name__ == "__main__":
    main()
