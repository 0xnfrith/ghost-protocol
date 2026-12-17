"""The waking animation's two gifs: "coming online" (a scan across a bar, dots that count) and "online" (a steady pulse).
Dark ground, the brand's cyan, a monospace face (DejaVu Sans Mono was used). Run once; the files are committed to
docker/gp/waking/ and pinned by their sha256 in docker/gp/wakinggifs.mjs, never made at build time.

    python3 tools/waking-gifs/make.py <font.ttf> docker/gp/waking
"""
import sys
from PIL import Image, ImageDraw, ImageFont

W, H = 360, 96
VOID = (6, 6, 10)
RULE = (30, 36, 44)
FG = (233, 238, 244)
CYAN = (0, 212, 255)
CYAN_DIM = (0, 153, 204)


def frame(font_big, font_small, title, line, bar_at=None, glow=1.0):
    im = Image.new("RGB", (W, H), VOID)
    d = ImageDraw.Draw(im)
    d.rectangle([0, 0, W - 1, H - 1], outline=RULE)
    d.text((20, 16), title, font=font_big, fill=CYAN)
    shade = tuple(int(c * glow) for c in FG)
    d.text((20, 50), line, font=font_small, fill=shade)
    d.rectangle([20, 76, W - 21, 79], fill=RULE)
    if bar_at is not None:
        x = 20 + int((W - 41 - 60) * bar_at)
        d.rectangle([x, 76, x + 60, 79], fill=CYAN)
    else:
        d.rectangle([20, 76, W - 21, 79], fill=tuple(int(c * glow) for c in CYAN))
    return im.convert("P", palette=Image.ADAPTIVE, colors=16)


def main(font_path, out):
    big = ImageFont.truetype(font_path, 22)
    small = ImageFont.truetype(font_path, 14)
    n = 12
    coming = [frame(big, small, "GHOST PROTOCOL", "COMING ONLINE" + "." * (i % 4), bar_at=i / (n - 1)) for i in range(n)]
    coming[0].save(f"{out}/coming-online.gif", save_all=True, append_images=coming[1:], duration=110, loop=0, optimize=False)
    glows = [1.0, 0.9, 0.8, 0.72, 0.8, 0.9]
    online = [frame(big, small, "GHOST PROTOCOL", "ONLINE", glow=g) for g in glows]
    online[0].save(f"{out}/online.gif", save_all=True, append_images=online[1:], duration=160, loop=0, optimize=False)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
