"""Captures the Rules Scout web UI (npm run web) with headless Chromium: full-page stills of every state the video
needs, plus the page geometry (element boxes) so the video renderer can aim cursors and highlights.

    SCOUT_PORT=4318 SCOUT_RUNS_DIR=video-out/runs-snapshot npm run web     (in another shell)
    python video/capture-ui.py [http://127.0.0.1:4318]

Writes video-out/ui/<state>.png (1440 css px wide, device scale 2) + <state>.json, and the two clean post
screenshots docs/img/ui-verdict-v3.png and docs/img/ui-compare.png (1440 css px wide, device scale 2).
States: home, home-scrolled (run history scrolled right so the Open buttons are in view), and one opened run each.
Headless browser only: no real mouse, no real screen, no API keys, no agent runs (saved runs from the snapshot).
"""
import json
import os
import pathlib
import sys
import urllib.request

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parents[1]
OUT = ROOT / "video-out" / "ui"
DOCS = ROOT / "docs" / "img"
BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:4318"
CHROME = os.environ.get("CHROME_PATH", "C:/Users/AzComp/AppData/Local/ms-playwright/chromium-1243/chrome-win64/chrome.exe")  # a Chromium build Playwright can drive
VIEW_W, VIEW_H = 1440, 810

# the saved runs the video opens (run files are named <utc time>-<version>.json)
WANTED = {
    "v1-dev": "20261210-063548-318-v1.json",       # headline v1 run: 4 calls, 163,436 tokens in
    "v3-dev": "20261210-065547-365-v3.json",       # headline v3 run: 6 of 6 verified
    "v1-cloud9": "20261210-071633-985-v1.json",    # Devpost 403, v1 invents five quotes
    "v3-zyrelyx": "20261210-071431-400-v3.json",   # Devpost 403, v3 says unverified
}
# cosmetic only: the red "new runs are disabled" line (no API keys on the capture machine) is hidden
HIDE_STATUS_JS = "document.getElementById('status').style.setProperty('display', 'none', 'important')"

RECTS_JS = """
() => {
  const r = (n) => { if (!n) return null; const b = n.getBoundingClientRect(); return {x: b.x + scrollX, y: b.y + scrollY, w: b.width, h: b.height}; };
  const t = (n) => { if (!n) return null; const g = document.createRange(); g.selectNodeContents(n); const b = g.getBoundingClientRect(); return {x: b.x + scrollX, y: b.y + scrollY, w: b.width, h: b.height}; };  // the text itself, not the block
  const all = (sel, root = document) => [...root.querySelectorAll(sel)];
  const wrap = (sel) => document.querySelector(sel)?.closest('.table-wrap');
  const out = {
    scrollY: scrollY, page: {w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight},
    header: r(document.querySelector('.site-header h1')),
    form: r(document.querySelector('#scout-form')),
    url_input: r(document.querySelector('#url')),
    segmented: r(document.querySelector('.segmented')),
    seg_labels: all('.segmented label').map(r),
    submit: r(document.querySelector('#submit')),
    compare: r(document.querySelector('#compare')),
    compare_wrap: r(wrap('#compare')),
    compare_title: r(document.querySelector('#compare-title')),
    compare_head: r(document.querySelector('#compare thead')),
    compare_rows: all('#compare tbody tr').map((tr) => ({row: r(tr), cells: all('th,td', tr).map(r), text: all('th,td', tr).map((c) => c.innerText.replace(/\\s+/g, ' ').trim())})),
    history: r(document.querySelector('#history')),
    history_wrap: r(wrap('#history')),
    history_scroll: {left: wrap('#history').scrollLeft, max: wrap('#history').scrollWidth - wrap('#history').clientWidth},
    history_title: r(document.querySelector('#history-title')),
    history_head: r(document.querySelector('#history thead')),
    history_rows: all('#history tbody tr').map((tr) => ({row: r(tr), cells: all('td', tr).map(r), text: all('td', tr).map((c) => c.innerText.replace(/\\s+/g, ' ').trim()), open: r(tr.querySelector('button'))})),
    result: r(document.querySelector('#result')),
    result_title: r(document.querySelector('#result-title')),
    result_title_text: t(document.querySelector('#result-title')),
    overview: r(document.querySelector('.verdict-overview')),
    overview_title: t(document.querySelector('.verdict-overview h3')),
    overview_facts: r(document.querySelector('.verdict-facts')),
    overview_fact_cells: all('.verdict-facts > div').map(r),
    overview_summary: r(document.querySelector('.summary-text')),
    verdict_url: r(document.querySelector('#verdict > .verdict-summary')),
    claims: all('#verdict .claim').map((c) => ({box: r(c), label: c.querySelector('dt')?.innerText ?? '', label_rect: t(c.querySelector('dt')), head: r(c.querySelector('.claim-head')), evidence: r(c.querySelector('.claim-evidence')), badge: r(c.querySelector('.badge')), badge_text: c.querySelector('.badge')?.innerText ?? '', value: r(c.querySelector('.value')), value_text: t(c.querySelector('.value')), quote: r(c.querySelector('.quote')), quote_text: c.querySelector('.quote')?.innerText ?? '', source: r(c.querySelector('.source')), reason: r(c.querySelector('.reason')), reason_text: t(c.querySelector('.reason'))})),
    run_meta: r(document.querySelector('#run-meta')),
    run_meta_text: document.querySelector('#run-meta')?.innerText ?? '',
  };
  return out;
}
"""


def api_runs():
    with urllib.request.urlopen(f"{BASE}/api/runs") as r:
        return json.load(r)["runs"]


def open_page(pw_browser, scale):
    ctx = pw_browser.new_context(viewport={"width": VIEW_W, "height": VIEW_H}, device_scale_factor=scale,
                                 locale="en-US", timezone_id="Asia/Baku", bypass_csp=True)  # bypass_csp: wait_for_function evals strings
    page = ctx.new_page()
    page.goto(BASE, wait_until="networkidle")
    page.evaluate(HIDE_STATUS_JS)  # CSSOM, not an inline <style>: the page has a strict CSP
    page.evaluate("document.fonts.ready")
    # the compare table is re-rendered once every run's detail has loaded (verified-fields column)
    page.wait_for_function("[...document.querySelectorAll('#compare tbody tr')].every(tr => /\\/6/.test(tr.lastElementChild.previousElementSibling.innerText))", timeout=15000)
    page.evaluate("""Promise.all(['400 16px "Public Sans"', '600 16px "Public Sans"', '700 20px "Public Sans"', '400 14px "IBM Plex Mono"'].map((f) => document.fonts.load(f)))""")
    print("  fonts:", page.evaluate("""['600 16px "Public Sans"', '400 14px "IBM Plex Mono"'].map((f) => document.fonts.check(f))"""))
    page.mouse.move(VIEW_W - 4, VIEW_H - 4)
    return ctx, page


def row_index_for(page, started_iso):
    return page.evaluate(
        """(iso) => { const want = new Date(iso).toLocaleString();
             return [...document.querySelectorAll('#history tbody tr')].findIndex(tr => tr.firstElementChild.innerText.trim() === want); }""",
        started_iso)


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    DOCS.mkdir(parents=True, exist_ok=True)
    runs = api_runs()
    by_file = {}
    for r in runs:
        stamp = r["started_at"]  # 2026-12-10T06:35:48.318Z
        key = stamp[:10].replace("-", "") + "-" + stamp[11:19].replace(":", "") + "-" + stamp[20:23] + "-" + r["version"] + ".json"
        by_file[key] = r
    for name, fname in WANTED.items():
        if fname not in by_file:
            raise SystemExit(f"run {fname} is not served by the UI at {BASE}")

    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=CHROME)

        # ---- video states (device scale 2) --------------------------------------------------------------
        ctx, page = open_page(browser, 2)
        info = page.evaluate(RECTS_JS)
        info["viewport"] = {"w": VIEW_W, "h": VIEW_H}
        info["runs"] = {n: by_file[f]["started_at"] for n, f in WANTED.items()}
        info["history_index"] = {n: row_index_for(page, by_file[f]["started_at"]) for n, f in WANTED.items()}
        page.screenshot(path=str(OUT / "home.png"), full_page=True)
        (OUT / "home.json").write_text(json.dumps(info, indent=1), encoding="utf-8")
        print("home", info["page"], info["history_index"])
        # the run history is wider than the page column: scroll it all the way right, so the Open buttons are in view
        page.evaluate("(() => { const w = document.querySelector('#history').closest('.table-wrap'); w.scrollLeft = w.scrollWidth; })()")
        page.wait_for_timeout(150)
        info = page.evaluate(RECTS_JS)
        info["viewport"] = {"w": VIEW_W, "h": VIEW_H}
        info["history_index"] = {n: row_index_for(page, by_file[f]["started_at"]) for n, f in WANTED.items()}
        page.screenshot(path=str(OUT / "home-scrolled.png"), full_page=True)
        (OUT / "home-scrolled.json").write_text(json.dumps(info, indent=1), encoding="utf-8")
        print("home-scrolled", info["history_scroll"])
        ctx.close()

        for name, fname in WANTED.items():
            ctx, page = open_page(browser, 2)
            idx = row_index_for(page, by_file[fname]["started_at"])
            assert idx >= 0, name
            page.locator("#history tbody tr").nth(idx).locator("button").click()
            page.wait_for_function("!document.querySelector('#result').hidden && document.querySelector('#verdict .claim, #verdict .status')")
            page.wait_for_timeout(400)
            page.mouse.move(VIEW_W - 4, VIEW_H - 4)
            info = page.evaluate(RECTS_JS)
            info["viewport"] = {"w": VIEW_W, "h": VIEW_H}
            page.screenshot(path=str(OUT / f"{name}.png"), full_page=True)
            (OUT / f"{name}.json").write_text(json.dumps(info, indent=1), encoding="utf-8")
            print(name, info["page"], "result y", info["result"]["y"], "h", info["result"]["h"], [c["badge_text"] for c in info["claims"]])
            ctx.close()

        # ---- clean screenshots for the DEV post / README (1440 css px wide, device scale 2) -------------------
        # ui-compare: the page top (header, form), the v1/v2/v3 comparison and the first rows of the run history
        ctx, page = open_page(browser, 2)
        bottom = page.evaluate("(() => { const rows = document.querySelectorAll('#history tbody tr'); const b = rows[Math.min(9, rows.length - 1)].getBoundingClientRect(); return b.bottom + scrollY + 1; })()")
        page.screenshot(path=str(DOCS / "ui-compare.png"), full_page=True, clip={"x": 0, "y": 0, "width": VIEW_W, "height": bottom})
        ctx.close()

        # ui-verdict-v3: the saved v3 run opened; the form is hidden so the verdict card sits right under the header
        ctx, page = open_page(browser, 2)
        idx = row_index_for(page, by_file[WANTED["v3-dev"]]["started_at"])
        page.locator("#history tbody tr").nth(idx).locator("button").click()
        page.wait_for_function("!document.querySelector('#result').hidden && document.querySelector('#verdict .claim')")
        page.evaluate("for (const sel of ['.workspace > h2', '#scout-form']) document.querySelector(sel).style.setProperty('display', 'none', 'important')")
        page.mouse.move(VIEW_W - 4, VIEW_H - 4)
        page.wait_for_timeout(300)
        geo = page.evaluate("(() => { const r = document.querySelector('#result').getBoundingClientRect(); return {bottom: r.bottom + scrollY + 24}; })()")
        page.screenshot(path=str(DOCS / "ui-verdict-v3.png"), full_page=True,
                        clip={"x": 0, "y": 0, "width": VIEW_W, "height": min(geo["bottom"], 1900)})
        ctx.close()
        browser.close()
    print("done")


if __name__ == "__main__":
    main()
