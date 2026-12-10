"""Render the DEV cover: python video/render-cover.py

Reuses the video's fonts, palette and Chromium configuration. The comparison
comes from the same stored runs cited in docs/POST.md; bars share a zero origin.
Writes docs/img/cover.png (1000x420) and a 250px review copy under video-out/.
"""
import json
import runpy

from PIL import Image
from playwright.sync_api import sync_playwright


def main():
    from pathlib import Path

    video = Path(__file__).resolve().parent
    layers = runpy.run_path(str(video / "render-layers.py"))
    root = layers["ROOT"]
    out = layers["LAYERS"]
    out.mkdir(parents=True, exist_ok=True)
    layers["ensure_fonts"]()

    sources = (
        ("v1", "20261210-063548-318-v1.json"),
        ("v3", "20261210-065547-365-v3.json"),
    )
    values = []
    for version, filename in sources:
        run = json.loads((root / "runs" / filename).read_text(encoding="utf-8"))
        values.append((version, run["totals"]["tokens_in"]))
    maximum = max(value for _, value in values)
    rows = "".join(
        f'<div class="row {version}"><span class="version mono">{version}</span>'
        f'<span class="number mono">{value:,}</span>'
        f'<div class="plot"><div class="bar" style="width:{value / maximum * 100:.6f}%"></div></div></div>'
        for version, value in values
    )
    markup = f"""<!doctype html><meta charset="utf-8">
<title>Rules Scout — DEV cover</title><style>{layers['BASE_CSS']}
body {{ width:1000px; height:420px; padding:32px 48px; overflow:hidden; }}
h1 {{ font-size:88px; line-height:1.12; font-weight:750; letter-spacing:-.04em; }}
.subtitle {{ margin-top:12px; font-size:32px; line-height:1.25; font-weight:450; }}
section {{ margin-top:28px; padding-top:16px; border-top:1px solid {layers['RULE']}; }}
h2 {{ font-size:22px; line-height:28px; font-weight:500; color:{layers['MUTED']}; }}
.row {{ display:grid; grid-template-columns:56px 204px 1fr; gap:24px; align-items:center; height:68px; }}
.version {{ font-size:28px; }}
.number {{ font-size:40px; line-height:1.2; font-weight:500; letter-spacing:-.025em; text-align:right; }}
.plot {{ height:28px; }}
.bar {{ height:100%; background:{layers['INK']}; }}
.v3 {{ color:{layers['ACCENT']}; }}
.v3 .bar {{ background:{layers['ACCENT']}; }}
</style><h1>Rules Scout</h1>
<p class="subtitle">What Sentry's agent traces showed me</p>
<section aria-label="Input token comparison"><h2>Input tokens</h2>{rows}</section>"""
    html_path = out / "dev-cover.html"
    html_path.write_text(markup, encoding="utf-8")
    target = root / "docs" / "img" / "cover.png"
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=layers["CHROME"])
        page = browser.new_page(viewport={"width": 1000, "height": 420}, device_scale_factor=1)
        page.goto(html_path.as_uri())
        page.evaluate("document.fonts.ready")
        assert page.evaluate("document.fonts.check('750 88px \"Public Sans\"') && document.fonts.check('500 40px Plex')"), "Cover fonts did not load"
        assert page.locator("section").bounding_box()["y"] + page.locator("section").bounding_box()["height"] <= 420
        page.screenshot(path=str(target))
        browser.close()
    with Image.open(target) as cover:
        assert cover.size == (1000, 420) and cover.format == "PNG"
        cover.resize((250, 105), Image.Resampling.LANCZOS).save(out / "dev-cover-250.png")
    print(f"Rendered {target} (1000x420 PNG); thumbnail: {out / 'dev-cover-250.png'}")


if __name__ == "__main__":
    main()
