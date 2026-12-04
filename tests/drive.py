"""Drive the real LeitorEPUB.exe through WebView2's DevTools port.

usage: python tests/drive.py <exe | shell> <book.epub> <outdir>
'shell' opens the book the way a double-click does (ShellExecute -> the registered handler).
Launches the app with the book, connects with Playwright over CDP, exercises the reader and saves screenshots.
Prints one line per check; exits 1 if any check failed.
"""
import json, os, subprocess, sys, time, urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright

exe, epub, out = sys.argv[1], sys.argv[2], Path(sys.argv[3])
out.mkdir(parents=True, exist_ok=True)
PORT = 9339
# a covered window stops rendering in Chromium (screenshots stall, smooth scrolling freezes): keep it painting
ARGS = f"--remote-debugging-port={PORT} --disable-features=CalculateNativeWinOcclusion --disable-backgrounding-occluded-windows --disable-renderer-backgrounding"
env = dict(os.environ, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=ARGS)
if exe == "shell":
    os.environ.update(env)
    os.startfile(epub)
    proc = None
else:
    proc = subprocess.Popen([exe, epub], env=env)
fails = 0


def check(name, ok, detail=""):
    global fails
    print(("PASS " if ok else "FAIL ") + name + (f"  ({detail})" if detail else ""), flush=True)
    if not ok:
        fails += 1


def shot(page, path):
    try:
        page.screenshot(path=str(path), timeout=8000)
    except Exception as e:
        print("note: screenshot skipped", path.name, str(e).splitlines()[0])


DOC = "visibleFrame.contentDocument"
try:
    with sync_playwright() as p:
        for _ in range(60):   # wait until the app page exists, then connect
            try:
                targets = json.load(urllib.request.urlopen(f"http://127.0.0.1:{PORT}/json", timeout=2))
                if any("leitor.local/app" in t.get("url", "") for t in targets):
                    break
            except Exception:
                pass
            time.sleep(0.5)
        browser = p.chromium.connect_over_cdp(f"http://127.0.0.1:{PORT}")
        page = next(pg for c in browser.contexts for pg in c.pages if "leitor.local/app" in pg.url)
        logs = []
        page.on("console", lambda m: logs.append(f"{m.type}: {m.text}"))
        page.context.on("response", lambda r: logs.append(f"error: HTTP {r.status} {r.url}") if r.status >= 400 else None)
        idle = lambda: page.wait_for_function("document.querySelector('#loading').hidden", timeout=20000)

        page.wait_for_function("document.querySelector('#book-title') && document.querySelector('#book-title').textContent.length > 0", timeout=20000)
        idle(); time.sleep(0.8)
        # start every run from the same place and mode
        page.evaluate("setSetting('columns','auto'); setSetting('fontScale',100); setSetting('theme','light')")
        if page.evaluate("S.flow") != "paged":
            page.evaluate("switchFlow('paged')"); time.sleep(1)
        title = page.text_content("#book-title")
        check("book opened", "Psychology and Alchemy" in title, title)

        state = lambda: page.evaluate(f"({{i: cur.i, screen: cur.screen, screens: cur.screens, pct: document.querySelector('#percent').textContent, chap: document.querySelector('#chapter-name').textContent, url: {DOC}.URL}})")
        check("toc parsed (NCX)", page.evaluate("book.flatToc.length") > 10, f"{page.evaluate('book.flatToc.length')} entries")

        # ---------------- pages mode
        page.click("#btn-toc"); time.sleep(0.4)
        shot(page, out / "02_toc.png")
        page.locator("#toc a", has_text="Initial Dreams").first.click()
        idle(); time.sleep(0.6)
        s = state()
        check("toc jump", "ch02" in s["url"], json.dumps(s))
        shot(page, out / "03_chapter.png")
        before = state()
        page.keyboard.press("ArrowRight"); time.sleep(0.3)
        after = state()
        check("next page", after["screen"] == before["screen"] + 1, f"{before['screen']}->{after['screen']} of {after['screens']}")
        page.keyboard.press("ArrowLeft"); time.sleep(0.3)
        check("prev page", state()["screen"] == before["screen"])
        g = page.evaluate("geo")
        check("geometry", g["Fw"] == g["n"] * g["colW"] + (g["n"] - 1) * g["g"] + 2 * g["m"], json.dumps(g))

        # crossing into the next chapter never shows a blank page: count every time the cover (#loading) appears
        page.evaluate("""window.__blank = 0; new MutationObserver(() => { if (!document.querySelector('#loading').hidden) window.__blank++; })
            .observe(document.querySelector('#loading'), {attributes: true});""")
        i0 = state()["i"]
        page.evaluate("showScreen(cur.screens - 1)"); time.sleep(0.2)
        frame_before = page.evaluate("visibleFrame.id")
        page.keyboard.press("ArrowRight")
        for _ in range(40):
            if state()["i"] == i0 + 1:
                break
            time.sleep(0.1)
        time.sleep(0.3)
        s2 = state()
        check("pages: crosses chapters", s2["i"] == i0 + 1, json.dumps(s2))
        check("pages: no blank page between chapters", page.evaluate("window.__blank") == 0 and page.evaluate("visibleFrame.id") != frame_before,
              f"blank={page.evaluate('window.__blank')}, frame {frame_before}->{page.evaluate('visibleFrame.id')}")
        page.keyboard.press("ArrowLeft")
        for _ in range(40):
            if state()["i"] == i0:
                break
            time.sleep(0.1)
        time.sleep(0.3)
        check("pages: back to previous chapter, last page", state()["i"] == i0 and state()["screen"] == state()["screens"] - 1, json.dumps(state()))
        page.keyboard.press("ArrowRight"); time.sleep(0.8)

        # one wheel gesture (a burst of events, like a trackpad flick with inertia) turns exactly one page
        b = state()
        page.mouse.move(900, 450)
        for _ in range(14):
            page.mouse.wheel(0, 60); time.sleep(0.03)
        time.sleep(0.4)
        a = state()
        check("pages: one flick = one page", (a["i"], a["screen"]) == (b["i"], b["screen"] + 1), f"{b['screen']} -> {a['screen']}")

        # settings
        page.click("#btn-settings"); time.sleep(0.3)
        page.click("#settings [data-v=sepia]"); time.sleep(0.2)
        page.click("#font-up"); page.click("#font-up"); time.sleep(0.6)
        shot(page, out / "05_settings_sepia.png")
        check("font scale", page.evaluate("S.fontScale") == 120)
        page.click("#settings [data-v=light]"); page.click("#font-down"); page.click("#font-down"); page.keyboard.press("Escape")
        time.sleep(0.5)

        # footnote popup
        found = False
        for _ in range(6):
            has = page.evaluate(f"""(() => {{ const d = {DOC};
                const a = Array.from(d.querySelectorAll('a[href]')).find(a => looksLikeNoteRef(a));
                if (!a) return false; showScreen(screenOfRect(a.getBoundingClientRect())); return true; }})()""")
            if has:
                time.sleep(0.3)
                page.evaluate(f"(() => {{ const d = {DOC}; Array.from(d.querySelectorAll('a[href]')).find(a => looksLikeNoteRef(a)).click(); }})()")
                time.sleep(0.8)
                found = page.evaluate("!document.querySelector('#note').hidden && document.querySelector('#note-body').textContent.length > 5")
                shot(page, out / "07_note.png")
                break
            page.evaluate("goTo(cur.i + 1, {screen: 0})"); time.sleep(0.8)
        check("footnote popup", found)
        page.keyboard.press("Escape")

        # search
        page.keyboard.press("Control+f"); time.sleep(0.3)
        page.fill("#search-input", "mandala")
        page.keyboard.press("Enter")
        page.wait_for_function("!document.querySelector('#search-status').textContent.endsWith('…')", timeout=60000)
        check("search results", page.locator("#search-results li").count() > 5, page.text_content("#search-status"))
        page.locator("#search-results button").nth(3).click()
        time.sleep(1.2)
        hl = page.evaluate(f"""(() => {{ const w = {DOC}.defaultView; const h = w.CSS.highlights.get('leitor-search');
            if (!h) return null; const r = [...h][0].getClientRects()[0]; return r && {{l: r.left, t: r.top, txt: [...h][0].toString()}}; }})()""")
        check("search hit visible", bool(hl) and 0 <= hl["l"] < page.evaluate("geo.Fw"), json.dumps(hl))
        page.click("#search-panel .close")

        # the spine: click at 50%
        box = page.locator("#spine").bounding_box()
        page.mouse.click(box["x"] + box["width"] * 0.5, box["y"] + box["height"] / 2)
        time.sleep(1.2)
        pct = int(page.text_content("#percent").rstrip("%"))
        check("pages: spine jump ~50%", 44 <= pct <= 56, f"{pct}%")

        dpr = page.evaluate("devicePixelRatio")
        check("high-DPI rendering", dpr >= 1.24, f"devicePixelRatio={dpr}")
        page.evaluate("setSetting('columns', '3')"); time.sleep(0.8)
        check("three columns", page.evaluate("geo.n") == 3)
        page.evaluate("setSetting('columns', 'auto')"); time.sleep(0.6)

        # ---------------- scroll mode: the whole book in one column
        page.locator("#toc a", has_text="Initial Dreams").first.evaluate("a => a.click()")
        time.sleep(1.0)
        page.keyboard.press("ArrowRight"); page.keyboard.press("ArrowRight"); time.sleep(0.4)
        before_a = page.evaluate("currentAnchor()")
        page.click("#btn-settings"); page.click("#settings [data-v=scroll]"); page.keyboard.press("Escape"); time.sleep(1.5)
        after_a = page.evaluate("currentAnchor()")
        check("scroll mode on", page.evaluate("isScroll() && !document.querySelector('#flow').hidden"))
        check("place kept switching pages -> scroll", after_a["i"] == before_a["i"] and after_a["t"] is not None and abs(after_a["t"] - before_a["t"]) < 400,
              f"{before_a} -> {after_a}")
        info = page.evaluate("({sections: flow.sections.length, spine: book.spine.length, sh: flowBox.scrollHeight, ch: flowBox.clientHeight})")
        check("one scroll bar for the whole book", info["sections"] == info["spine"] and info["sh"] > info["ch"] * 40, json.dumps(info))
        shot(page, out / "13_scroll.png")

        g = page.evaluate("geo")
        top0 = page.evaluate("flowBox.scrollTop")
        page.keyboard.press("PageDown"); time.sleep(0.9)
        top1 = page.evaluate("flowBox.scrollTop")
        check("Page Down = one screen", abs((top1 - top0) - g["step"]) <= 2, f"moved {top1 - top0}px, step {g['step']}px")
        page.keyboard.press("ArrowDown"); time.sleep(0.4)
        top2 = page.evaluate("flowBox.scrollTop")
        check("arrow nudges", 60 <= top2 - top1 <= 68, f"{top2 - top1}px")

        # wheel over the text (inside a chapter frame) scrolls the book
        page.mouse.move(900, 500)
        t = page.evaluate("flowBox.scrollTop"); page.mouse.wheel(0, 400); time.sleep(0.7)
        check("wheel over the text scrolls", page.evaluate("flowBox.scrollTop") > t + 100, f"{t} -> {page.evaluate('flowBox.scrollTop')}")

        # into the next chapter by plain scrolling: no reload, no blank, the next chapter is already there
        page.evaluate("window.__blank = 0")
        i0 = page.evaluate("cur.i")
        page.evaluate("goTo(cur.i, {atEnd: true})"); time.sleep(0.8)
        ready_next = page.evaluate("(() => { const s = flow.sections[cur.i + 1]; return !!(s && s.frame && s.frame.contentDocument && s.frame.contentDocument.body && s.measured); })()")
        check("next chapter loaded before it is reached", ready_next)
        shot(page, out / "14_scroll_seam.png")
        for _ in range(3):
            page.keyboard.press("PageDown"); time.sleep(0.8)
        check("scroll flows into the next chapter", page.evaluate("cur.i") == i0 + 1 and page.evaluate("window.__blank") == 0,
              f"i {i0} -> {page.evaluate('cur.i')}, blank={page.evaluate('window.__blank')}")

        # a far jump: the text on screen must not move while the chapters around it load and get their real heights
        page.evaluate("goTo(spineTarget(0.8).i, {fraction: spineTarget(0.8).f})"); time.sleep(0.4)
        a1 = page.evaluate("currentAnchor()")
        time.sleep(2.5)
        a2 = page.evaluate("currentAnchor()")
        check("view steady while neighbours load", a1["i"] == a2["i"] and a1["t"] is not None and abs(a1["t"] - a2["t"]) < 80, f"{a1} -> {a2}")

        # far chapters are unloaded (memory), near ones kept
        loaded = page.evaluate("flow.sections.filter(s => s.frame).map(s => s.i)")
        check("only nearby chapters stay loaded", len(loaded) <= 9 and page.evaluate("cur.i") in loaded, json.dumps(loaded))

        # drag on the spine: the book follows the pointer, release lands there
        box = page.locator("#spine").bounding_box()
        y = box["y"] + box["height"] / 2
        page.mouse.move(box["x"] + box["width"] * 0.2, y); page.mouse.down()
        tops = []
        for k in range(1, 9):
            page.mouse.move(box["x"] + box["width"] * (0.2 + 0.05 * k), y); time.sleep(0.12)
            tops.append(page.evaluate("flowBox.scrollTop"))
        page.mouse.up(); time.sleep(1.5)
        pct = int(page.text_content("#percent").rstrip("%"))
        check("spine drag follows live", all(b > a for a, b in zip(tops, tops[1:])), f"{[round(t) for t in tops]}")
        check("spine drag lands ~60%", 54 <= pct <= 68, f"{pct}%")
        shot(page, out / "15_scroll_after_drag.png")

        # font change in scroll mode keeps the place
        a1 = page.evaluate("currentAnchor()")
        page.evaluate("setSetting('fontScale', 130)"); time.sleep(1.2)
        a2 = page.evaluate("currentAnchor()")
        check("place kept on font change (scroll)", a1["i"] == a2["i"] and a1["t"] is not None and abs(a2["t"] - a1["t"]) < 300, f"{a1} -> {a2}")
        page.evaluate("setSetting('fontScale', 100)"); time.sleep(1.0)

        saved = page.evaluate("JSON.parse(localStorage.getItem('leitor.pos:' + book.path))")
        check("scroll position saved", saved["i"] == page.evaluate("cur.i") and saved.get("t") is not None, json.dumps(saved))

        # back to pages at the same place
        a1 = page.evaluate("currentAnchor()")
        page.click("#btn-settings"); page.click("#settings [data-v=paged]"); page.keyboard.press("Escape"); time.sleep(1.5)
        a2 = page.evaluate("currentAnchor()")
        # pages show a whole screen, so the first word of the screen can be a little before the scroll position
        check("place kept switching scroll -> pages", a1["i"] == a2["i"] and a2["t"] is not None and abs(a2["t"] - a1["t"]) < 4000, f"{a1} -> {a2}")

        # interface scale
        page.click("#btn-settings"); page.click("#settings [data-key=uiScale] [data-v='1.5']"); time.sleep(1.0)
        dpr2 = page.evaluate("devicePixelRatio")
        check("interface 150%", abs(dpr2 - dpr * 1.5) < 0.05, f"{dpr} -> {dpr2}")
        page.click("#settings [data-key=uiScale] [data-v=auto]"); page.keyboard.press("Escape"); time.sleep(0.8)
        check("interface auto", abs(page.evaluate("devicePixelRatio") - dpr) < 0.05)

        # library view
        page.click("#btn-library"); time.sleep(0.6)
        shot(page, out / "11_library.png")
        check("recent list", page.locator("#recent li").count() >= 1)
        check("cover thumb", page.evaluate("!!(JSON.parse(localStorage.getItem('leitor.recent'))[0].cover)"))

        errs = [l for l in logs if l.startswith("error")]
        check("no console errors", not errs, "; ".join(errs[:3]))
        browser.close()
finally:
    if proc:
        proc.terminate()
    else:
        subprocess.run(["taskkill", "/IM", "LeitorEPUB.exe", "/F"], capture_output=True)
print("FAILURES:", fails)
sys.exit(1 if fails else 0)
