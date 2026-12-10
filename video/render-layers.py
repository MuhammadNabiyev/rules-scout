"""Renders the typographic layers of the video with headless Chromium (Fraunces + IBM Plex Mono, same type as the web UI):

  video-out/layers/chrome-<id>.png   1920x1080 paper background, thin frame rule, caption band (one per scene)
  video-out/layers/card-title.png    title card (2x)
  video-out/layers/card-close.png    closing card (2x)
  video-out/layers/code.png/.json    the instrumentation "screen" (1680x945 css, 2x) and the boxes of its rows

    python video/render-layers.py

The moving parts (pan/zoom, highlight boxes, cursor) are drawn per frame by build-video.py.
"""
import html
import json
import os
import pathlib
import urllib.request

from playwright.sync_api import sync_playwright

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent
OUT = ROOT / "video-out"
LAYERS = OUT / "layers"
FONTS = OUT / "fonts"
CHROME = os.environ.get("CHROME_PATH", "C:/Users/AzComp/AppData/Local/ms-playwright/chromium-1243/chrome-win64/chrome.exe")  # a Chromium build Playwright can drive

PAPER, INK, MUTED, RULE, ACCENT = "#f4f0e8", "#24241f", "#625f55", "#c8c2b5", "#c9361b"
SX, SY, SW, SH = 120, 24, 1680, 945          # where the screen sits in the 1920x1080 frame
REPO = "https://github.com/MuhammadNabiyev/rules-scout"

FONT_URLS = {
    "Fraunces.ttf": "https://github.com/google/fonts/raw/main/ofl/fraunces/Fraunces%5BSOFT%2CWONK%2Copsz%2Cwght%5D.ttf",
    "IBMPlexMono-Regular.ttf": "https://github.com/google/fonts/raw/main/ofl/ibmplexmono/IBMPlexMono-Regular.ttf",
    "IBMPlexMono-Medium.ttf": "https://github.com/google/fonts/raw/main/ofl/ibmplexmono/IBMPlexMono-Medium.ttf",
}


def ensure_fonts():
    FONTS.mkdir(parents=True, exist_ok=True)
    for name, url in FONT_URLS.items():
        if not (FONTS / name).exists():
            urllib.request.urlretrieve(url, FONTS / name)


BASE_CSS = f"""
@font-face {{ font-family: 'Fraunces'; src: url('../fonts/Fraunces.ttf'); font-weight: 100 900; }}
@font-face {{ font-family: 'Plex'; src: url('../fonts/IBMPlexMono-Regular.ttf'); font-weight: 400; }}
@font-face {{ font-family: 'Plex'; src: url('../fonts/IBMPlexMono-Medium.ttf'); font-weight: 500 700; }}
* {{ box-sizing: border-box; margin: 0; padding: 0; }}
html, body {{ background: {PAPER}; color: {INK}; }}
body {{ -webkit-font-smoothing: antialiased; font-feature-settings: 'lnum' 1; }}
.serif {{ font-family: 'Fraunces', Georgia, serif; font-variation-settings: 'opsz' 72, 'SOFT' 0, 'WONK' 0; }}
.mono {{ font-family: 'Plex', Consolas, monospace; }}
"""


def trace_glyph(rows, width, bar_h=15, gap=11):
    """A tiny waterfall: rows of (start, length[, accent]) in 0..100 units."""
    out = [f'<div style="position:relative;width:{width}px;height:{len(rows) * (bar_h + gap)}px">']
    for i, row in enumerate(rows):
        start, length = row[0], row[1]
        color = ACCENT if len(row) > 2 else INK
        opacity = 1 if len(row) > 2 else 0.88
        out.append(
            f'<div style="position:absolute;top:{i * (bar_h + gap)}px;left:{start / 100 * width:.1f}px;'
            f'width:{length / 100 * width:.1f}px;height:{bar_h}px;background:{color};opacity:{opacity}"></div>')
    out.append("</div>")
    return "".join(out)


def chrome_html(caption):
    return f"""<!doctype html><meta charset=utf-8><style>{BASE_CSS}
body {{ width:1920px; height:1080px; position:relative; overflow:hidden; }}
.frame {{ position:absolute; left:{SX - 1}px; top:{SY - 1}px; width:{SW + 2}px; height:{SH + 2}px; border:1px solid {INK}; opacity:.78; }}
.cap {{ position:absolute; left:{SX}px; top:{SY + SH + 1}px; width:{SW}px; height:{1080 - SY - SH - 1}px; display:flex; align-items:center; gap:22px; }}
.cap i {{ flex:none; width:11px; height:11px; background:{ACCENT}; transform:translateY(1px); }}
.cap p {{ font-size:35px; line-height:1.22; font-weight:430; letter-spacing:0; font-variation-settings:'opsz' 18, 'SOFT' 0, 'WONK' 0; }}
</style><div class=frame></div><div class="cap serif"><i></i><p>{html.escape(caption)}</p></div>"""


def title_html():
    glyph = trace_glyph([(0, 22), (6, 9), (13, 9), (20, 12), (31, 8), (37, 11), (45, 7), (50, 10, 1), (58, 6)], 560)
    return f"""<!doctype html><meta charset=utf-8><style>{BASE_CSS}
body {{ width:1920px; height:1080px; position:relative; overflow:hidden; }}
.top {{ position:absolute; left:120px; right:120px; top:84px; display:flex; justify-content:space-between; font-size:19px; letter-spacing:.16em; text-transform:uppercase; color:{MUTED}; padding-bottom:20px; border-bottom:2px solid {INK}; }}
h1 {{ position:absolute; left:112px; top:300px; font-size:218px; line-height:1; font-weight:480; letter-spacing:-.04em; }}
h2 {{ position:absolute; left:124px; top:560px; font-size:64px; line-height:1.18; font-weight:380; letter-spacing:-.012em; }}
h2 b {{ color:{ACCENT}; font-weight:500; }}
.glyph {{ position:absolute; right:120px; top:760px; }}
.foot {{ position:absolute; left:124px; bottom:84px; font-size:22px; color:{MUTED}; }}
</style>
<div class="top mono"><span>Sentry Agent Tracing Challenge</span><span>demo</span></div>
<h1 class=serif>Rules Scout</h1>
<h2 class=serif><b>&mdash;</b> what Sentry&rsquo;s agent traces<br>taught me</h2>
<div class=glyph>{glyph}</div>
<div class="foot mono">Gemini via @google/genai &nbsp;&middot;&nbsp; @sentry/node v11</div>"""


def close_html():
    glyph = trace_glyph([(0, 20), (6, 9), (6, 9), (16, 8), (26, 10, 1)], 560)
    return f"""<!doctype html><meta charset=utf-8><style>{BASE_CSS}
body {{ width:1920px; height:1080px; position:relative; overflow:hidden; }}
.top {{ position:absolute; left:120px; right:120px; top:84px; display:flex; justify-content:space-between; font-size:19px; letter-spacing:.16em; text-transform:uppercase; color:{MUTED}; padding-bottom:20px; border-bottom:2px solid {INK}; }}
h1 {{ position:absolute; left:116px; top:250px; font-size:136px; line-height:1.04; font-weight:460; letter-spacing:-.035em; }}
h1 em {{ font-style:normal; color:{ACCENT}; }}
.url {{ position:absolute; left:124px; top:640px; font-size:41px; font-weight:500; padding-bottom:16px; border-bottom:3px solid {ACCENT}; }}
.sub {{ position:absolute; left:124px; top:740px; font-size:26px; color:{MUTED}; line-height:1.5; }}
.glyph {{ position:absolute; right:120px; top:792px; }}
</style>
<div class="top mono"><span>Rules Scout</span><span>Sentry Agent Tracing Challenge</span></div>
<h1 class=serif>Traced with Sentry<br><em>Agent Tracing</em></h1>
<div class="url mono">{REPO}</div>
<div class="sub mono">v1 &rarr; v2 &rarr; v3, one trace at a time</div>
<div class=glyph>{glyph}</div>"""


def code_html():
    return f"""<!doctype html><meta charset=utf-8><style>{BASE_CSS}
body {{ width:{SW}px; height:{SH}px; position:relative; overflow:hidden; background:#faf7f1; }}
.kicker {{ position:absolute; left:84px; top:64px; font-size:19px; letter-spacing:.16em; text-transform:uppercase; color:{MUTED}; }}
h1 {{ position:absolute; left:80px; top:104px; font-size:60px; line-height:1.1; font-weight:480; letter-spacing:-.02em; width:1500px; }}
h1 b {{ color:{ACCENT}; font-weight:500; }}
.code {{ position:absolute; left:84px; top:386px; width:700px; font-size:25px; line-height:1.62; color:{INK}; white-space:pre; }}
.code .c {{ color:{MUTED}; }}
.code .l {{ display:block; padding:0 10px; margin:0 -10px; }}
.tree {{ position:absolute; left:868px; top:386px; width:740px; }}
.tree .row {{ display:flex; align-items:center; gap:14px; padding:15px 0; border-top:1px solid {RULE}; }}
.tree .row:last-child {{ border-bottom:1px solid {RULE}; }}
.tree .row.k1 {{ padding-left:34px; }}
.tree .op {{ font-size:24px; font-weight:600; letter-spacing:-.01em; }}
.tree .note {{ font-size:19px; color:{MUTED}; line-height:1.35; }}
.tree .txt {{ flex:1; }}
.pill {{ flex:none; font-size:15px; letter-spacing:.12em; text-transform:uppercase; padding:5px 11px; border:1.5px solid {INK}; }}
.pill.m {{ background:{ACCENT}; border-color:{ACCENT}; color:#fff; }}
.lab {{ position:absolute; top:326px; font-size:16px; letter-spacing:.14em; text-transform:uppercase; color:{MUTED}; }}
</style>
<div class="kicker mono">Instrumentation</div>
<h1 class=serif>Automatic spans for Gemini.<br><b>Manual</b> spans for the agent.</h1>
<div class="lab mono" style="left:84px">src/instrument.ts &nbsp;(abridged)</div>
<div class="lab mono" style="left:868px">One run, as Sentry shows it</div>
<div class="code mono" id="code"><span class="l c">Sentry.init({{</span><span class="l">  environment,<span class="c">   // the agent version: v1 | v2 | v3</span></span><span class="l">  tracesSampleRate: 1.0,</span><span class="l" id="integ">  integrations: [
    Sentry.googleGenAIIntegration({{
      recordInputs: true,
      recordOutputs: true,
    }}),
  ],</span><span class="l c">}});</span></div>
<div class="tree" id="tree">
  <div class="row" id="r-agent"><span class="txt"><div class="op mono">gen_ai.invoke_agent</div><div class="note mono">&ldquo;Rules Scout v3&rdquo; &middot; the whole run</div></span><span class="pill m mono">manual</span></div>
  <div class="row k1" id="r-gen"><span class="txt"><div class="op mono">gen_ai.generate_content</div><div class="note mono">every Gemini call &middot; tokens, inputs, outputs</div></span><span class="pill mono">auto</span></div>
  <div class="row k1" id="r-tool"><span class="txt"><div class="op mono">gen_ai.execute_tool</div><div class="note mono">fetch_pages &middot; extract_sections &middot; finish</div></span><span class="pill m mono">manual</span></div>
  <div class="row k1" id="r-retry"><span class="txt"><div class="op mono">retry.backoff</div><div class="note mono">each wait, after a 429 RESOURCE_EXHAUSTED</div></span><span class="pill m mono">manual</span></div>
</div>"""


def main():
    ensure_fonts()
    LAYERS.mkdir(parents=True, exist_ok=True)
    narr = json.loads((HERE / "narration.json").read_text(encoding="utf-8"))
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=CHROME)

        def shot(name, markup, w, h, scale=1, clip=None):
            f = LAYERS / f"{name}.html"
            f.write_text(markup, encoding="utf-8")
            page = browser.new_page(viewport={"width": w, "height": h}, device_scale_factor=scale)
            page.goto(f.as_uri())
            page.evaluate("document.fonts.ready")
            page.evaluate("Promise.all(['460 30px Fraunces', '500 20px Plex', '600 20px Plex'].map(f => document.fonts.load(f)))")
            page.wait_for_timeout(250)
            page.screenshot(path=str(LAYERS / f"{name}.png"))
            rects = None
            if name == "code":
                rects = page.evaluate("""() => { const r = (id) => { const b = document.getElementById(id).getBoundingClientRect(); return {x: b.x, y: b.y, w: b.width, h: b.height}; };
                    return {integ: r('integ'), code: r('code'), agent: r('r-agent'), gen: r('r-gen'), tool: r('r-tool'), retry: r('r-retry'), tree: r('tree')}; }""")
                (LAYERS / "code.json").write_text(json.dumps(rects, indent=1), encoding="utf-8")
            page.close()
            return rects

        for e in narr:
            if e["id"] in ("title", "close"):
                continue
            shot(f"chrome-{e['id']}", chrome_html(e["caption"]), 1920, 1080)
        shot("card-title", title_html(), 1920, 1080, scale=2)
        shot("card-close", close_html(), 1920, 1080, scale=2)
        shot("code", code_html(), SW, SH, scale=2)
        browser.close()
    print("layers ->", LAYERS)


if __name__ == "__main__":
    main()
