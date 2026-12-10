"""Scene definitions for build-video.py: which still, which camera path, which highlight appears when.

Times ("cues"): a number is seconds from the start of the scene; "w:word" is the moment the narrator says that word
(optionally "w:word@2" = 2nd occurrence, "w:word+0.3" = plus an offset); "end" is the end of the narration.
Coordinates are source-image pixels. Sentry stills are 3200x2000; the screenshots were measured in a 2420-wide
preview, so D() converts preview coordinates. The web UI stills are 1440 css px wide at device scale 2, so U()
converts css px, and C() builds a camera key (x, y, width in css px) for them. Every UI highlight is taken from the
element boxes that capture-ui.py measured (video-out/ui/<state>.json), never from hard-coded numbers.
"""
import json
import pathlib

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent
OUT = ROOT / "video-out"
DOCS = ROOT / "docs" / "img"
UI = OUT / "ui"
LAYERS = OUT / "layers"

K = 3200 / 2420


def D(x, y, w, h):
    """preview px (2420 wide) of a Sentry screenshot -> source px"""
    return (x * K, y * K, w * K, h * K)


def U(x, y, w, h):
    """css px of a UI still (device scale 2) -> source px"""
    return (x * 2, y * 2, w * 2, h * 2)


def C(x, y, w):
    """camera key for a UI still, in css px: left edge, top edge, visible width (the height follows at 16:9)"""
    return (x * 2, y * 2, w * 2)


def win(top, bottom):
    """camera key for the css span top..bottom of a UI still, centred on the page column (the width follows at 16:9)"""
    w = (bottom - top) * 16 / 9
    return C((1440 - w) / 2, top, w)


def ui(name):
    return json.loads((UI / f"{name}.json").read_text(encoding="utf-8"))


def rect(r, pad=0):
    return U(r["x"] - pad, r["y"] - pad, r["w"] + 2 * pad, r["h"] + 2 * pad)


def sentry(name):
    return str(DOCS / f"{name}.png")


# ------------------------------------------------------------------------------------------------------------------
home = ui("home")
home_s = ui("home-scrolled")  # the same page with the run history scrolled right, so the Open buttons are in view
v1dev, v3dev, c9, zy = ui("v1-dev"), ui("v3-dev"), ui("v1-cloud9"), ui("v3-zyrelyx")
CW = 1340                  # css width of the camera on a verdict card: the 1200 px column plus a margin
CH = CW * 9 / 16           # ... and its css height
CX = (1440 - CW) / 2       # left edge that centres the column


def chip(r, text):
    return ("chip", r, text)


def box(r):
    return ("box", r)


def spot(r):
    return ("spot", r)


def bars(r, title, data, vmax=None):
    return ("bars", r, title, data, vmax or max(v for _, v in data))


def run_tokens(fname):
    d = json.loads((ROOT / "runs" / fname).read_text(encoding="utf-8"))
    return [(f"call {i + 1}", st["tokens_in"]) for i, st in enumerate(d["steps"])]


V1_TOKENS = run_tokens("20261210-063548-318-v1.json")
V3_TOKENS = run_tokens("20261210-065547-365-v3.json")


# ---- what: the UI home page ---------------------------------------------------------------------------------------
seg_labels = home["seg_labels"]


def mid(r, dx=0, dy=0):
    """centre of a measured css rect, in source px (for the cursor)"""
    return ((r["x"] + r["w"] / 2 + dx) * 2, (r["y"] + r["h"] / 2 + dy) * 2)


what = dict(id="what", kind="screen", segments=[dict(
    src=str(UI / "home.png"), crop=(0, 1700),
    cam=[(0, (0, 0, 2880)), ("w:Three", C(10, 0, 1380)), ("end", C(24, 0, 1304))],   # 1304 css wide = 733 high: header to submit button, ends in the blank gap above "Run history"
    notes=[
        ("w:hackathon", dict(items=[box(rect(home["url_input"], 1))])),
        ("w:Three", dict(items=[spot(rect(home["segmented"], 4))])),
    ],
    cursor=[("w:Three+0.1", (home["segmented"]["x"] * 2 - 160, home["segmented"]["y"] * 2 + 330)),
            ("w:Three+1.0", mid(seg_labels[0], 12, 6)),
            ("w:each", mid(seg_labels[1], 12, 6)),
            ("w:trace", mid(seg_labels[2], 12, 6))],
)])


# ---- instrument: the code card ------------------------------------------------------------------------------------
code = json.loads((LAYERS / "code.json").read_text(encoding="utf-8"))


def cr(name, pad=8):
    r = code[name]
    return (2 * (r["x"] - pad), 2 * (r["y"] - pad), 2 * (r["w"] + 2 * pad), 2 * (r["h"] + 2 * pad))


instrument = dict(id="instrument", kind="screen", segments=[dict(
    src=str(LAYERS / "code.png"), dim=0.42,
    cam=[(0, (0, 0, 3360)), ("end", (70, 40, 3220))],
    notes=[
        ("w:preload", dict(items=[spot(cr("integ", 0))])),
        ("w:Gemini", dict(items=[spot(cr("integ", 0)), spot(cr("gen"))])),
        ("w:run", dict(items=[spot(cr("agent"))])),
        ("w:tool", dict(items=[spot(cr("tool"))])),
        ("w:retry", dict(items=[spot(cr("retry"))])),
        ("w:wait+0.9", dict(items=[])),
    ],
)])

# ---- v1ui: scroll the run history to the Open buttons, click the saved v1 run, then read the verdict card ------------
hi = home_s["history_index"]["v1-dev"]
row = home_s["history_rows"][hi]
ob, hw = row["open"], home_s["history_wrap"]
vis_row = dict(x=hw["x"] + 8, y=row["row"]["y"], w=hw["w"] - 16, h=row["row"]["h"])   # the part of the row inside the scroll box
# the camera starts on a row boundary and ends at the bottom of the history box, so no row is cut in half
bottom = hw["y"] + hw["h"] + 12
tops = [r["row"]["y"] for r in home_s["history_rows"]]
y0a = min((t for t in tops if t <= row["row"]["y"] - 480), key=lambda t: abs((bottom - t) * 16 / 9 - 1340))
HW = (bottom - y0a) * 16 / 9                                                         # camera width that fits that span at 16:9
cx, cy = mid(ob)
r0 = v1dev["result"]["y"]
ov, ovf = v1dev["overview"], v1dev["overview_fact_cells"][3]
v1ui = dict(id="v1ui", kind="screen", segments=[
    dict(src=str(UI / "home-scrolled.png"), crop=(int(y0a * 2) - 40, int(bottom * 2) + 40),
         cam=[(0, C((1440 - HW) / 2, y0a, HW))],
         notes=[(0.4, dict(items=[spot(rect(vis_row, 2))]))],
         cursor=[(0.2, (2 * (hw["x"] + 640), 2 * (y0a + 120))), (1.9, (cx, cy))], clicks=[2.0], cursor_hide=2.5),
    dict(src=str(UI / "v1-dev.png"), t0=2.45, xf=0.25, crop=(int((r0 - 60) * 2), int((r0 + 1560) * 2)),
         cam=[(2.45, C(CX, r0 - 30, CW)), (5.3, C(CX, r0 - 30, CW)), (6.5, C(CX, 640, CW)), ("end", C(CX, 640, CW))],
         notes=[("w:answers", dict(items=[box(rect(ov, 0))])),
                ("w:nothing", dict(items=[box(rect(c["badge"], 3)) for c in v1dev["claims"][:6]]))]),
])


# ---- v1trace ------------------------------------------------------------------------------------------------------
W1 = (650, 520, 2550)
v1trace = dict(id="v1trace", kind="screen", segments=[dict(
    src=sentry("v1-waterfall"),
    cam=[(0, (0, 100, 3200)), (1.4, W1), ("end", (650, 520, 2550))],
    notes=[
        ("w:Each", dict(items=[bars(D(600, 1040, 1780, 430), "gen_ai.usage.input_tokens, per model call", V1_TOKENS)])),
        ("w:fifteen", dict(keep=True, items=[chip(D(1215, 464, 185, 34), "1,559 in")])),
        ("w:to", dict(keep=True, items=[chip(D(1215, 609, 185, 34), "36,507 in"), chip(D(1215, 754, 185, 34), "53,441 in"),
                                         chip(D(1215, 899, 185, 34), "71,929 in")])),
        ("w:thousand+0.7", dict(keep=True, items=[chip(D(1040, 427, 360, 34), "163,436 in, 17.8 s"), box(D(425, 432, 1970, 575))])),
    ],
)])

# ---- v2trace ------------------------------------------------------------------------------------------------------
v2trace = dict(id="v2trace", kind="screen", segments=[dict(
    src=sentry("v2-waterfall"),
    cam=[(0, (0, 100, 3200)), (1.4, (630, 520, 2570)), ("end", (650, 560, 2550))],
    notes=[
        ("w:staircase", dict(items=[box(D(1402, 463, 250, 1030)), chip(D(1740, 590, 520, 40), "10 calls, one after another")])),
        ("w:83.5", dict(keep=True, items=[chip(D(1760, 427, 330, 34), "83.5 s in all")])),
        ("w:retry", dict(items=[box(D(500, 1262, 1180, 112)), chip(D(1740, 1296, 640, 40), "2 failed attempts, cause not recorded")])),
        ("w:hid", dict(keep=True, items=[chip(D(1640, 1420, 700, 40), "step 8: 59.2 s (below this view)")])),
    ],
)])

# ---- retries ------------------------------------------------------------------------------------------------------
retry_rows = [698, 807, 916]
retries = dict(id="retries", kind="screen", segments=[dict(
    src=sentry("v1-429-retries"),
    cam=[(0, (0, 100, 3200)), (1.4, W1), ("end", (650, 520, 2550))],
    notes=[
        ("w:37", dict(items=[box(D(556, retry_rows[0] - 19, 1840, 38))])),
        ("w:45", dict(keep=True, items=[box(D(556, retry_rows[1] - 19, 1840, 38))])),
        ("w:45@2", dict(keep=True, items=[box(D(556, retry_rows[2] - 19, 1840, 38))])),
        ("w:wasted", dict(keep=True, items=[chip(D(1040, 427, 360, 34), "127 s waiting of 131 s")])),
    ],
)])

# ---- v3trace ------------------------------------------------------------------------------------------------------
v3trace = dict(id="v3trace", kind="screen", segments=[dict(
    src=sentry("v3-waterfall"),
    cam=[(0, (0, 100, 3200)), (1.4, W1), ("end", (650, 520, 2550))],
    notes=[
        ("w:parallel", dict(items=[box(D(556, 680, 1840, 110)), chip(D(1760, 681, 520, 36), "2 pages in parallel")])),
        ("w:digests", dict(items=[bars(D(600, 1168, 1780, 300), "input tokens per call, same scale as v1", V3_TOKENS, 71929)])),
        ("w:84", dict(keep=True, items=[chip(D(1040, 427, 360, 34), "26,321 in, 5 calls")])),
        ("w:22.6", dict(keep=True, items=[box(D(556, 1043, 1840, 36)), chip(D(1180, 1044, 480, 34), "writes the verdict: 14.1 s")])),
    ],
)])

# ---- v3ui ---------------------------------------------------------------------------------------------------------
r3 = v3dev["result"]["y"]
v3ui = dict(id="v3ui", kind="screen", segments=[dict(
    src=str(UI / "v3-dev.png"), crop=(int((r3 - 60) * 2), int((r3 + 1560) * 2)),
    cam=[(0, C(CX, r3 - 30, CW)), (0.5, C(CX, r3 - 30, CW)), (4.2, C(CX, 790, CW))],
    notes=[("w:six", dict(items=[box(rect(v3dev["overview_fact_cells"][3], 4))])),
           ("w:verified", dict(items=[box(rect(c["badge"], 3)) for c in v3dev["claims"][:6]])),
           ("w:quote", dict(items=[box(rect(c["evidence"], 4)) for c in v3dev["claims"][:6]]))],
)])


# ---- blocked1: v1 on the Devpost 403 -------------------------------------------------------------------------------
rc = c9["result"]["y"]
claims9 = c9["claims"]
tt = c9["result_title_text"]
BW = win(c9["verdict_url"]["y"] - 30, claims9[5]["box"]["y"] - 1)   # url line down to the end of the fifth claim
blocked1 = dict(id="blocked1", kind="screen", segments=[dict(
    src=str(UI / "v1-cloud9.png"), crop=(int((rc - 60) * 2), int((rc + 1560) * 2)),
    cam=[(0, C(CX, rc - 30, CW)), (3.0, C(CX, rc - 30, CW)), (4.2, BW), ("end", BW)],
    notes=[
        ("w:four", dict(items=[chip(U(tt["x"] + tt["w"] + 24, tt["y"] + tt["h"] / 2 - 15, 120, 30), "2 fetches: HTTP 403")])),
        ("w:Version", dict(items=[box(rect(c["badge"], 3)) for c in claims9[:5]])),
        ("w:five", dict(items=[box(rect(c["evidence"], 4)) for c in claims9[:5]])),
    ],
)])

# ---- blocked2: v3 on a blocked page -------------------------------------------------------------------------------
rz = zy["result"]["y"]
cl = zy["claims"]
ZW = win(zy["verdict_url"]["y"] - 30, cl[6]["box"]["y"] - 1)         # url line down to the end of the sixth claim
blocked2 = dict(id="blocked2", kind="screen", segments=[dict(
    src=str(UI / "v3-zyrelyx.png"), crop=(int((rz - 60) * 2), int((rz + 1560) * 2)),
    cam=[(0, C(CX, rz - 30, CW)), (1.5, C(CX, rz - 30, CW)), (2.5, ZW), ("end", ZW)],
    notes=[
        ("w:unverified", dict(items=[box(rect(c["badge"], 3)) for c in cl[:6]])),
        ("w:overruling", dict(items=[box(rect(c["reason_text"], 5)) for c in cl[3:6]])),
        ("w:fifteen", dict(items=[box(rect(cl[3]["reason_text"], 5))])),
    ],
)])


# ---- compare: the table -------------------------------------------------------------------------------------------
rows = home["compare_rows"]


def cell(i, j, pad=-6):
    return box(rect(rows[i]["cells"][j], pad))


ct = home["compare_title"]
CMP = win(ct["y"] - 32, home["history_rows"][2]["row"]["y"])   # from above the title down to a row boundary, so no history row is cut in half
compare = dict(id="compare", kind="screen", segments=[dict(
    src=str(UI / "home.png"), crop=(0, int((home["history_rows"][2]["row"]["y"] + 20) * 2)),
    cam=[(0, (0, 0, 2880)), (1.2, CMP), ("end", CMP)],
    notes=[
        ("w:tokens", dict(items=[cell(0, 1), cell(2, 1)])),
        ("w:four", dict(items=[cell(0, 6), cell(2, 6)])),
        ("w:faster", dict(items=[cell(0, 3), cell(2, 3)])),
    ],
)])


# ---- agents: Sentry Agents dashboard -------------------------------------------------------------------------------
agents = dict(id="agents", kind="screen", segments=[dict(
    src=sentry("agents-overview"),
    cam=[(0, (0, 100, 3200)), (1.2, (550, 170, 2650)), ("w:every", (550, 170, 2650)), ("w:every+1.2", (550, 509, 2650))],
    notes=[
        ("w:runs", dict(items=[box(D(1085, 190, 648, 605))])),
        ("w:tool", dict(items=[box(D(1746, 190, 649, 605))])),
        ("w:cost", dict(items=[box(D(423, 190, 649, 605))])),
        ("w:every", dict(items=[box(D(423, 805, 1972, 700))])),
    ],
)])

title = dict(id="title", kind="card", segments=[dict(
    src=str(LAYERS / "card-title.png"), cam=[(0, (0, 0, 3840)), ("end", (60, 40, 3700))])])
close = dict(id="close", kind="card", segments=[dict(
    src=str(LAYERS / "card-close.png"), cam=[(0, (0, 0, 3840)), ("end", (60, 40, 3700))])])

SCENES = [title, what, instrument, v1ui, v1trace, v2trace, retries, v3trace, v3ui, blocked1, blocked2, compare, agents, close]
MIN_LEN = {"title": 6.2, "close": 7.0}
