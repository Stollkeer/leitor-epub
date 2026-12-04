"""Draws the app icon (an open book on binding-cloth indigo) into assets/leitor.ico."""
import sys
from pathlib import Path
from PIL import Image, ImageDraw

INDIGO = (47, 75, 143, 255)
PAPER = (252, 252, 250, 255)
SHADE = (214, 220, 232, 255)

def draw(size: int) -> Image.Image:
    s = 1024
    im = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    d.rounded_rectangle((40, 40, s - 40, s - 40), radius=200, fill=INDIGO)
    # two pages, slightly curved at the top, meeting at the gutter
    cx, top, bot = s // 2, 270, 770
    left = [(cx, top + 40), (cx - 90, top), (210, top + 10), (210, bot), (cx - 90, bot - 10), (cx, bot + 30)]
    right = [(cx, top + 40), (cx + 90, top), (s - 210, top + 10), (s - 210, bot), (cx + 90, bot - 10), (cx, bot + 30)]
    d.polygon(left, fill=PAPER)
    d.polygon(right, fill=SHADE)
    # text lines on the left page
    for k in range(5):
        y = top + 110 + k * 85
        d.rounded_rectangle((280, y, cx - 70, y + 22), radius=11, fill=(47, 75, 143, 90))
    d.line([(cx, top + 40), (cx, bot + 30)], fill=INDIGO, width=14)
    return im.resize((size, size), Image.LANCZOS)

if __name__ == "__main__":
    out = Path(sys.argv[1] if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent / "assets" / "leitor.ico")
    out.parent.mkdir(parents=True, exist_ok=True)
    big = draw(256)
    big.save(out, sizes=[(16, 16), (20, 20), (24, 24), (32, 32), (40, 40), (48, 48), (64, 64), (128, 128), (256, 256)])
    big.save(out.with_suffix(".png"))
    print(out)
