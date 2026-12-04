# Leitor EPUB

A Windows EPUB reader (2026-12-03): a small native `LeitorEPUB.exe` (C# 5, .NET Framework 4.8 `csc`, no SDK) hosting Edge WebView2,
with the reader written in HTML/JS in `web\`. Registered per user as the `.epub` handler (no admin).

## Use

- Double-click any `.epub`, or Start menu > **Leitor EPUB**, or drag a file onto the window, or Ctrl+O.
- **Pages** mode: arrows / Page Down / Space / mouse wheel / click the left or right third of the page. One, two or three columns
  (Automático picks by window width; three on a wide 4K window).
- **Scroll** mode (Aparência > Leitura > Rolagem): the whole book is one column with one scroll bar, like a PDF. Page Down / Space / →
  move exactly one screen, ↑ ↓ nudge, the wheel scrolls freely, chapters follow each other without reloading. Chapters near the view
  load ahead and far ones unload; heights start as estimates and, when a chapter above the view gets its real height, the scroll
  position is corrected so the text on screen does not move.
- Pages mode loads the next chapter in a second, hidden frame and swaps it in when laid out: no blank page. One wheel gesture
  (a notch, a flick, a trackpad swipe with its inertia) turns one page.
- T table of contents, Ctrl+F search (accent- and case-insensitive), F / F11 fullscreen, Ctrl + / − / 0 or Ctrl+wheel text size,
  Alt+← or Backspace back after following a link. Footnote links open in a popup.
- The bottom line is the book's spine: one tick per chapter, spaced by real length; click or drag (the book follows the drag in scroll
  mode), hover to see the chapter.
- Places are kept as chapter + character offset of the first character on screen, so switching modes, resizing or changing the font
  keeps the same line.
- Themes Claro / Sépia / Noite, fonts (book's own, Sitka, Georgia, Palatino, Segoe UI), line height, margins, alignment.
- **Interface** scale: Automática makes the window at least as large as 150% Windows scaling on a 4K monitor (no change at 175% or above);
  or 100-200% by hand. The exe is per-monitor DPI aware (`src\app.manifest`), so text renders at the panel's full resolution.
- Reading position, settings and the recent-books list (with cover thumbnails) live in WebView2 storage under
  `%LOCALAPPDATA%\LeitorEPUB\`; window size in `window.txt` there.

Requirements: Windows 10 or 11 with the Microsoft Edge WebView2 Runtime (built into Windows 11, and installed with Edge on 10).
.NET Framework 4.8 is part of Windows; no SDK is needed to build.

## Build, install, test

```powershell
.\build.ps1        # -> dist\ (downloads the WebView2 SDK nupkg into _deps\ if missing)
.\install.ps1      # -> %LOCALAPPDATA%\Programs\Leitor EPUB, Start menu, .epub association (HKCU)
.\uninstall.ps1    # -Purge also deletes reading positions
python tests\drive.py shell "<book.epub>" <outdir>   # opens the book through the Windows association and drives the real app
```

`tests\drive.py` starts the app with `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9339` and drives it with Playwright
`connect_over_cdp`: 37 checks (paging, no blank page between chapters, one page per wheel flick, footnotes, search, spine click and drag,
DPI, three columns, whole-book scroll, Page Down = one screen, view steady while neighbours load, place kept across modes and font
changes, interface zoom, library). Last run 2026-12-04: 37/37. The checks were written against one particular book (they look for its title and chapter names),
so point them at your own book and adjust those strings. `tests\probe.py` runs JS expressions in the live app.

## How it works

- The host serves everything from one made-up origin, `https://leitor.local/` (WebResourceRequested; nothing touches the network):
  `/app/...` = `web\`, `/book/<token>/...` = entries of the open zip, `/meta/<token>/sizes.json` = entry sizes (spine weights).
- Chapters load as real same-origin pages in an iframe; `reader.js` injects one `<style>` that lays the body out in CSS columns
  (pages) or as a centred scrolling column (scroll), and pages by `scrollLeft` / `scrollTop`.
- EPUB 2 books often keep XHTML in `.html` files (`<a id="x"/>`); the host sniffs the XHTML namespace and serves those as
  `application/xhtml+xml`, and the reader re-loads a chapter with `?as=html` if the XML parser fails.
- Fixed-layout (pre-paginated) books show one scaled page per screen.

## Traps met

- **SmartScreen made every page and chapter wait ~2 s** (2026-12-04): WebView2 checks each navigation's reputation online, and for the
  made-up `https://leitor.local/` the check waits about 2 s before giving up. Measured in the app with no debugger attached: 2,045-2,198 ms
  per chapter frame with it, 15-97 ms with `CoreWebView2.Settings.IsReputationCheckingRequired = false`. Not the cause (tested): the
  custom WebResourceRequested stream, Content-Length, XHTML vs HTML parsing, or virtual-host folder mapping (also 2 s).
- `assoc .epub` / `ftype` in cmd only show machine-wide (HKLM) associations: they say "not found" for a working per-user one.
  Check with `AssocQueryStringW` (shlwapi) instead.
- Windows only lets the user replace an existing `UserChoice`; when no app has been chosen for `.epub` yet, the HKCU registration makes
  Leitor EPUB the default directly. If another app is chosen later, `install.ps1` opens Settings > Default apps.
- Without the DPI manifest the window was bitmap-stretched to 175% (blurry on 4K).
- A covered window stops rendering in Chromium (screenshots time out, smooth scroll stalls); the test turns off occlusion tracking.

## License

MIT, see `LICENSE`.
