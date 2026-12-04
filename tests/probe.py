"""Open the app with the debug port and run JS expressions given on the command line, printing each result.
usage: python tests/probe.py <book.epub> "<js>" ["<js>" ...]   (a "sleep:1.5" argument waits)"""
import json, os, sys, time, urllib.request
from playwright.sync_api import sync_playwright

PORT = 9339
os.environ["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = f"--remote-debugging-port={PORT} --disable-features=CalculateNativeWinOcclusion --disable-backgrounding-occluded-windows"
os.startfile(sys.argv[1])
try:
    with sync_playwright() as p:
        for _ in range(60):
            try:
                if any("leitor.local/app" in t.get("url", "") for t in json.load(urllib.request.urlopen(f"http://127.0.0.1:{PORT}/json", timeout=2))):
                    break
            except Exception:
                pass
            time.sleep(0.5)
        b = p.chromium.connect_over_cdp(f"http://127.0.0.1:{PORT}")
        page = next(pg for c in b.contexts for pg in c.pages if "leitor.local/app" in pg.url)
        page.wait_for_function("typeof book !== 'undefined' && book && cur.i >= 0", timeout=20000)
        time.sleep(1)
        for js in sys.argv[2:]:
            if js.startswith("sleep:"):
                time.sleep(float(js[6:])); continue
            try:
                print(">", js[:90], "\n ", json.dumps(page.evaluate(js))[:600])
            except Exception as e:
                print(">", js[:90], "\n  ERROR", str(e).splitlines()[0])
        b.close()
finally:
    os.system("taskkill /IM LeitorEPUB.exe /F >NUL 2>&1")
