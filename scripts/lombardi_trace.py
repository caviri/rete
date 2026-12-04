#!/usr/bin/env python3
"""Helpers for tracing where Lombardi put each name on the real sheet.

The digitized networks (lombardinetworks.net) carry who-connects-to-whom but no
coordinates. The positions under web/lombardi-src/positions/ were read off the
MoMA photographs with these helpers:

  nodes   <network.json>                  the names to find, with their neighbours
  build   <network.json> <image> <coords.tsv> <positions.json>
                                          name<TAB>x<TAB>y lines -> a positions file
  tiles   <image> <outdir>                2x tiles with a pixel grid, for reading
  overlay <image> <positions.json> <out>  the traced names drawn back on the photo
  check   <network.json> <positions.json> what is missing, duplicated or off-sheet

Coordinates are pixels of the photograph, origin top-left. The photographs
themselves stay at moma.org and are not part of this repository.
"""
import json
import pathlib
import sys

TILE_W, TILE_H, STEP_X, STEP_Y, ZOOM = 700, 560, 650, 500, 2


def load_net(path):
    d = json.loads(pathlib.Path(path).read_text(encoding="utf-8"))
    names = {n["id"]: n["name"] for n in d["nodes"]}
    nb = {n["id"]: [] for n in d["nodes"]}
    for e in d["links"]:
        nb.setdefault(e["source"], []).append("-> " + names.get(e["target"], "?"))
        nb.setdefault(e["target"], []).append("<- " + names.get(e["source"], "?"))
    return d, names, nb


def cmd_nodes(net):
    d, names, nb = load_net(net)
    for n in d["nodes"]:
        ty = n["type"].split("#")[-1] or "?"
        print(f'{n["id"]}\t{n["name"]}\t{ty}\t{" | ".join(nb[n["id"]])}')


def paper_colour(image):
    """The colour of the sheet itself: the median pixel of the photograph (a
    drawing is mostly paper), as #rrggbb."""
    from PIL import Image
    im = Image.open(image).convert("RGB").resize((96, 96))
    px = list(im.getdata())
    med = [sorted(c[i] for c in px)[len(px) // 2] for i in range(3)]
    return "#%02x%02x%02x" % tuple(med)


def cmd_build(net, image, tsv, out):
    from PIL import Image
    d, _, _ = load_net(net)
    byname = {}
    for n in d["nodes"]:
        byname.setdefault(n["name"], []).append(n["id"])
    w, h = Image.open(image).size
    nodes, used, bad = [], {}, 0
    for line in pathlib.Path(tsv).read_text(encoding="utf-8").splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        name, x, y = line.split("\t")
        ids = byname.get(name)
        k = used.get(name, 0)
        used[name] = k + 1
        if not ids or k >= len(ids):
            print("no such name (or listed too often):", repr(name)); bad += 1
            continue
        nodes.append({"id": ids[k], "name": name, "x": int(float(x)), "y": int(float(y))})
    net_id = pathlib.Path(net).stem
    pathlib.Path(out).write_text(json.dumps(
        {"networkId": net_id, "image": {"width": w, "height": h},
         "paper": paper_colour(image), "nodes": nodes},
        indent=1, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")
    print(len(nodes), "written,", bad, "rejected")
    return 1 if bad else 0


def _font(size):
    from PIL import ImageFont
    for name in ("arial.ttf", "DejaVuSans.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            pass
    return ImageFont.load_default()


def _tiles(im):
    w, h = im.size
    xs = list(range(0, max(1, w - TILE_W + STEP_X), STEP_X))
    ys = list(range(0, max(1, h - TILE_H + STEP_Y), STEP_Y))
    for y0 in ys:
        for x0 in xs:
            x0c, y0c = min(x0, max(0, w - TILE_W)), min(y0, max(0, h - TILE_H))
            yield x0c, y0c, min(w, x0c + TILE_W), min(h, y0c + TILE_H)


def cmd_tiles(image, outdir):
    from PIL import Image, ImageDraw
    out = pathlib.Path(outdir)
    out.mkdir(parents=True, exist_ok=True)
    im = Image.open(image).convert("RGB")
    f = _font(15)
    for x0, y0, x1, y1 in _tiles(im):
        t = im.crop((x0, y0, x1, y1)).resize(((x1 - x0) * ZOOM, (y1 - y0) * ZOOM), Image.LANCZOS)
        dr = ImageDraw.Draw(t, "RGBA")
        for gx in range((x0 // 50 + 1) * 50, x1, 50):
            major = gx % 100 == 0
            dr.line([((gx - x0) * ZOOM, 0), ((gx - x0) * ZOOM, t.height)],
                    fill=(0, 90, 255, 70 if major else 28), width=1)
            if major:
                dr.text(((gx - x0) * ZOOM + 2, 1), str(gx), fill=(0, 60, 220, 255), font=f)
        for gy in range((y0 // 50 + 1) * 50, y1, 50):
            major = gy % 100 == 0
            dr.line([(0, (gy - y0) * ZOOM), (t.width, (gy - y0) * ZOOM)],
                    fill=(0, 90, 255, 70 if major else 28), width=1)
            if major:
                dr.text((1, (gy - y0) * ZOOM + 1), str(gy), fill=(0, 60, 220, 255), font=f)
        t.save(out / f"tile_x{x0}_y{y0}.png")
        print(out / f"tile_x{x0}_y{y0}.png")


def cmd_overlay(image, positions, outdir):
    from PIL import Image, ImageDraw
    out = pathlib.Path(outdir)
    out.mkdir(parents=True, exist_ok=True)
    im = Image.open(image).convert("RGB")
    pos = json.loads(pathlib.Path(positions).read_text(encoding="utf-8"))
    f = _font(15)
    for x0, y0, x1, y1 in _tiles(im):
        t = im.crop((x0, y0, x1, y1)).resize(((x1 - x0) * ZOOM, (y1 - y0) * ZOOM), Image.LANCZOS)
        dr = ImageDraw.Draw(t, "RGBA")
        for n in pos["nodes"]:
            if not (x0 <= n["x"] < x1 and y0 <= n["y"] < y1):
                continue
            px, py = (n["x"] - x0) * ZOOM, (n["y"] - y0) * ZOOM
            dr.ellipse([px - 5, py - 5, px + 5, py + 5], fill=(230, 0, 0, 220))
            dr.text((px + 7, py - 8), n["name"], fill=(200, 0, 0, 255), font=f,
                    stroke_width=2, stroke_fill=(255, 255, 255, 230))
        t.save(out / f"overlay_x{x0}_y{y0}.png")
        print(out / f"overlay_x{x0}_y{y0}.png")
    # one whole-sheet view as well
    whole = im.copy()
    dr = ImageDraw.Draw(whole, "RGBA")
    for n in pos["nodes"]:
        dr.ellipse([n["x"] - 5, n["y"] - 5, n["x"] + 5, n["y"] + 5], fill=(230, 0, 0, 220))
        dr.text((n["x"] + 7, n["y"] - 8), n["name"], fill=(200, 0, 0, 255), font=f,
                stroke_width=2, stroke_fill=(255, 255, 255, 230))
    whole.save(out / "overlay_whole.png")
    print(out / "overlay_whole.png")


def cmd_check(net, positions):
    from collections import Counter
    d, names, _ = load_net(net)
    pos = json.loads(pathlib.Path(positions).read_text(encoding="utf-8"))
    w, h = pos["image"]["width"], pos["image"]["height"]
    seen = Counter(n["id"] for n in pos["nodes"])
    bad = 0
    for n in pos["nodes"]:
        if n["id"] not in names:
            print("unknown id", n["id"], n.get("name")); bad += 1
        elif names[n["id"]] != n.get("name"):
            print("name mismatch", n["id"], repr(n.get("name")), "!=", repr(names[n["id"]])); bad += 1
        if not (0 <= n["x"] <= w and 0 <= n["y"] <= h):
            print("off the sheet", n["id"], n.get("name"), n["x"], n["y"]); bad += 1
    for i, c in seen.items():
        if c > 1:
            print("duplicate id", i, names.get(i)); bad += 1
    pts = [(n["x"], n["y"], n["name"]) for n in pos["nodes"]]
    for i in range(len(pts)):
        for j in range(i + 1, len(pts)):
            if abs(pts[i][0] - pts[j][0]) < 8 and abs(pts[i][1] - pts[j][1]) < 8:
                print("same spot", pts[i][2], "/", pts[j][2]); bad += 1
    missing = [i for i in names if i not in seen]
    for i in missing:
        print("not placed", i, names[i])
    print(f"{len(seen)} of {len(names)} placed, {len(missing)} not placed, {bad} problems")
    return 1 if bad else 0


if __name__ == "__main__":
    cmds = {"nodes": cmd_nodes, "build": cmd_build, "tiles": cmd_tiles, "overlay": cmd_overlay, "check": cmd_check}
    if len(sys.argv) < 2 or sys.argv[1] not in cmds:
        sys.exit(__doc__)
    sys.exit(cmds[sys.argv[1]](*sys.argv[2:]) or 0)
