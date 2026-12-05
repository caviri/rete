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
  arcs    <network.json> <image> <positions.json> [overlay.png]
                                          fit a curve to each drawn arc and record
                                          it in the positions file
  lines guess  <positions> <guess.json>
                                          a starting break for each name, in a review file
                                          to correct by eye against the photograph
  lines sheets <positions> <image> <guess.json> <outdir> [per-sheet]
                                          contact sheets of the crops, each labelled
                                          with id, name and the guessed break
  lines fix    <guess.json> <fixes.txt>   corrections read off the photograph, one per
                                          line: id|first line|second line|...  (id|?
                                          when the name cannot be read)
  lines apply  <positions> <guess.json>   write the reviewed breaks into the positions
                                          file as a "lines" field on each node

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
    byname, types = {}, {}
    for n in d["nodes"]:
        byname.setdefault(n["name"], []).append(n["id"])
        types[n["id"]] = n["type"].split("#")[-1]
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
        if types.get(ids[k]):
            nodes[-1]["type"] = types[ids[k]]     # what it is ON THIS SHEET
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


DASHED = {"FinancialTransaction", "FinancialConnection", "FinancialAssociation",
          "BlockedFailedTransaction", "SaleTransfer", "SaleProperty", "SingleNearby"}


def cmd_arcs(net, image, positions, overlay=None):
    """Find the curve he drew for each arc.

    The two ends are known (the traced names). The curve between them is
    searched for: the one that lies on the most pencil in the photograph wins,
    and takes that pencil so no other arc can settle on it. An arc whose
    best curve still misses too much pencil is left out, and the page falls back
    to its own rule for that one. Recorded as "arcs", in file order: {s, o, b}
    for a circular arc (b = bow as a signed fraction of the chord, positive to
    the normal (-dy, dx)) or {s, o, c: [x, y]} for a Bezier (control point in
    photo pixels), each with the share of it that lies on pencil ("fit").
    """
    from PIL import Image, ImageDraw, ImageFilter
    d, names, _ = load_net(net)
    pos = json.loads(pathlib.Path(positions).read_text(encoding="utf-8"))
    at = {n["id"]: (n["x"], n["y"]) for n in pos["nodes"]}
    im = Image.open(image).convert("L")
    w, h = im.size
    # the darkest neighbour, slightly spread: a pencil line is a pixel or two wide
    g = im.filter(ImageFilter.MinFilter(5)).filter(ImageFilter.GaussianBlur(1.2))
    px = g.load()
    hist = sorted(g.resize((128, 128)).getdata())
    paper = hist[len(hist) // 2]
    ink_at = max(10, int((paper - hist[len(hist) // 50]) * 0.30))   # this much darker than paper is pencil

    import math
    used = bytearray(w * h)      # pencil already given to an arc

    # He drew with a compass and with curves. Two families are tried for each
    # arc: a CIRCULAR arc through the two names (one number, how far it bows, as
    # a signed fraction of the chord; positive is to the left-hand normal
    # (-dy, dx)), and a quadratic BEZIER (a control point), for the lines that
    # are not part of a circle.
    BOWS = [i / 100.0 for i in range(-80, 81, 2)]
    HS = [i / 50.0 for i in range(-22, 23)]
    US = [-0.2, -0.1, 0.1, 0.2]

    def circle_pts(ax, ay, bx, by, bow, ts):
        dx, dy = bx - ax, by - ay
        dist = math.hypot(dx, dy)
        if abs(bow) < 0.004:
            return [(ax + dx * t, ay + dy * t) for t in ts]
        nx, ny = -dy / dist, dx / dist
        sag = bow * dist
        r = (dist * dist / 4 + sag * sag) / (2 * abs(sag))
        sgn = 1 if sag > 0 else -1
        cx = (ax + bx) / 2 - nx * sgn * (r - abs(sag))
        cy = (ay + by) / 2 - ny * sgn * (r - abs(sag))
        a0 = math.atan2(ay - cy, ax - cx)
        # go round by way of the top of the bow, so an arc of more than half a
        # circle is taken the long way
        am = math.atan2((ay + by) / 2 + ny * sag - cy, (ax + bx) / 2 + nx * sag - cx)
        d1 = am - a0
        while d1 > math.pi:
            d1 -= 2 * math.pi
        while d1 < -math.pi:
            d1 += 2 * math.pi
        da = 2 * d1
        return [(cx + r * math.cos(a0 + da * t), cy + r * math.sin(a0 + da * t)) for t in ts]

    def bezier_pts(ax, ay, bx, by, cx, cy, ts):
        return [((1 - t) ** 2 * ax + 2 * (1 - t) * t * cx + t * t * bx,
                 (1 - t) ** 2 * ay + 2 * (1 - t) * t * cy + t * t * by) for t in ts]

    def cover(pts):
        hit = 0
        for x, y in pts:
            xi, yi = int(x + 0.5), int(y + 0.5)
            if 0 <= xi < w and 0 <= yi < h and not used[yi * w + xi] and paper - px[xi, yi] >= ink_at:
                hit += 1
        return hit / len(pts)

    def claim(pts):
        for x, y in pts:
            x, y = int(x + 0.5), int(y + 0.5)
            for yy in range(max(0, y - 3), min(h, y + 4)):
                for xx in range(max(0, x - 3), min(w, x + 4)):
                    used[yy * w + xx] = 1

    def fit_one(e):
        (ax, ay), (bx, by) = at[e["source"]], at[e["target"]]
        dx, dy = bx - ax, by - ay
        dist = math.hypot(dx, dy)
        nx, ny = -dy / dist, dx / dist
        # a sample every ~6 px between the rims of the two names
        k = max(30, min(170, int(dist / 6)))
        ts = [0.13 + 0.74 * i / (k - 1) for i in range(k)]
        best = (-1.0, None)
        for bow in BOWS:
            sc = cover(circle_pts(ax, ay, bx, by, bow, ts)) - 0.05 * abs(bow)
            if sc > best[0]:
                best = (sc, ("b", bow))
        for hh in HS:
            for uu in US:
                cx = (ax + bx) / 2 + dx * uu + nx * hh * dist * 2
                cy = (ay + by) / 2 + dy * uu + ny * hh * dist * 2
                sc = cover(bezier_pts(ax, ay, bx, by, cx, cy, ts)) - 0.05 * abs(hh) - 0.08
                if sc > best[0]:
                    best = (sc, ("c", cx, cy))
        kind = best[1]
        dense = [0.1 + 0.8 * i / 199 for i in range(200)]
        if kind[0] == "b":
            return cover(circle_pts(ax, ay, bx, by, kind[1], ts)), kind, circle_pts(ax, ay, bx, by, kind[1], dense)
        return (cover(bezier_pts(ax, ay, bx, by, kind[1], kind[2], ts)), kind,
                bezier_pts(ax, ay, bx, by, kind[1], kind[2], dense))

    edges = []
    for i, e in enumerate(d["links"]):
        a, b = at.get(e["source"]), at.get(e["target"])
        if a and b and math.hypot(a[0] - b[0], a[1] - b[1]) >= 30:
            edges.append((i, e))
    total = len(edges)
    # the clearest arcs first; each takes its pencil, so that two arcs into the
    # same name cannot both settle on the one line
    first = sorted(edges, key=lambda ie: -fit_one(ie[1])[0])
    found, drawn = {}, {}
    for i, e in first:
        fit, kind, pts = fit_one(e)
        need = 0.36 if e["type"].split("#")[-1] in DASHED else 0.70
        if fit >= need:
            claim(pts)
            rec = {"s": e["source"], "o": e["target"]}
            if kind[0] == "b":
                rec["b"] = round(kind[1], 2)
            else:
                rec["c"] = [int(round(kind[1])), int(round(kind[2]))]
            rec["fit"] = round(fit, 2)
            found[i] = rec
            drawn[i] = pts
    out = [found[i] for i in sorted(found)]
    kept = len(out)
    pos["arcs"] = out
    keys = ["networkId", "image", "paper", "nodes", "arcs"]
    pos = {k: pos[k] for k in keys if k in pos}
    pathlib.Path(positions).write_text(json.dumps(pos, indent=1, ensure_ascii=False) + "\n",
                                       encoding="utf-8", newline="\n")
    print(f"{kept} of {total} arcs fitted (paper {paper}, pencil at {ink_at} darker)")
    if overlay:
        rgb = Image.open(image).convert("RGB")
        dr = ImageDraw.Draw(rgb, "RGBA")
        for i in sorted(drawn):
            dr.line(drawn[i], fill=(230, 0, 0, 170), width=2)
        rgb.save(overlay)
        print(overlay)
    return 0


def _seed(name, kind):
    """A starting break to be checked against the photograph: a circled company
    one word to a line, a person's last word on its own line, a trailing
    "- place -" kept whole, a note wrapped at about 24 characters."""
    words = name.split()
    tail = []
    if len(words) > 3 and words[-1] == "-" and "-" in words[:-1]:
        j = len(words) - 2 - words[:-1][::-1].index("-")
        words, tail = words[:j], [" ".join(words[j:])]
    if kind in ("FinalInfo", "Final"):
        out, cur = [], ""
        for w in words:
            if cur and len(cur) + 1 + len(w) > 24:
                out.append(cur)
                cur = w
            else:
                cur = (cur + " " + w).strip()
        return out + ([cur] if cur else []) + tail
    if kind in ("Institution", "MergedInstitution"):
        return words + tail
    if len(words) >= 2:
        return [" ".join(words[:-1]), words[-1]] + tail
    return words + tail


def lines_guess(positions, out):
    pos = json.loads(pathlib.Path(positions).read_text(encoding="utf-8"))
    guess = {}
    for n in pos["nodes"]:
        guess[n["id"]] = {"name": n["name"], "type": n.get("type", "?"), "lines": _seed(n["name"], n.get("type", "?"))}
    pathlib.Path(out).write_text(json.dumps(guess, indent=1, ensure_ascii=False) + "\n",
                                 encoding="utf-8", newline="\n")
    two = sum(1 for g in guess.values() if len(g["lines"]) > 1)
    print(f"{len(guess)} names, {two} on more than one line -> {out}")


def lines_sheets(positions, image, guess, outdir, per=24):
    from PIL import Image, ImageDraw
    per = int(per)
    pos = json.loads(pathlib.Path(positions).read_text(encoding="utf-8"))
    gs = json.loads(pathlib.Path(guess).read_text(encoding="utf-8"))
    im = Image.open(image).convert("RGB")
    out = pathlib.Path(outdir)
    out.mkdir(parents=True, exist_ok=True)
    cw, ch, z, cols = 250, 96, 2, 3
    lab_h = 34
    f = _font(13)
    cells = []
    for n in pos["nodes"]:
        g = gs.get(n["id"])
        if n.get("type", "").startswith("Year"):
            continue                    # one figure, one line
        x0, y0 = n["x"] - cw // 2, n["y"] - ch // 2
        t = im.crop((x0, y0, x0 + cw, y0 + ch)).resize((cw * z, ch * z), Image.LANCZOS)
        cell = Image.new("RGB", (cw * z, ch * z + lab_h), "white")
        cell.paste(t, (0, 0))
        dr = ImageDraw.Draw(cell)
        dr.line([(cw, ch - 6), (cw, ch + 6)], fill=(230, 0, 0), width=1)
        dr.rectangle([0, 0, cw * z - 1, ch * z + lab_h - 1], outline=(150, 150, 150))
        shown = " / ".join(g["lines"]) if g and g.get("lines") else "?"
        dr.text((3, ch * z + 2), f'{n["id"]} {n.get("type", "?")[:5]}', fill=(0, 0, 160), font=f)
        dr.text((3, ch * z + 17), shown[:75], fill=(0, 0, 0), font=f)
        cells.append(cell)
    rows = (per + cols - 1) // cols
    for s in range(0, len(cells), per):
        chunk = cells[s:s + per]
        sheet = Image.new("RGB", (cols * cw * z, rows * (ch * z + lab_h)), "white")
        for i, c in enumerate(chunk):
            sheet.paste(c, ((i % cols) * cw * z, (i // cols) * (ch * z + lab_h)))
        name = out / f"{pathlib.Path(positions).stem}_{s // per + 1:02d}.png"
        sheet.save(name)
        print(name)


def _flat(parts):
    """The letters of some lines, spaces left out: he sometimes breaks inside a
    hyphenated word (Neo- / Florida), which is still the same name."""
    return "".join("".join(parts).split())


def lines_fix(guess, fixes):
    path = pathlib.Path(guess)
    gs = json.loads(path.read_text(encoding="utf-8"))
    for row in pathlib.Path(fixes).read_text(encoding="utf-8").splitlines():
        row = row.strip()
        if not row or row.startswith("#"):
            continue
        i, *parts = row.split("|")
        i = i.strip()
        if i not in gs:
            sys.exit(f"unknown id {i}")
        parts = [q.strip() for q in parts]
        gs[i]["lines"] = None if parts == ["?"] else parts
        if gs[i]["lines"] and _flat(parts) != _flat([gs[i]["name"]]):
            sys.exit(f'{i}: {parts} does not spell {gs[i]["name"]!r}')
    path.write_text(json.dumps(gs, indent=1, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")


def lines_apply(positions, guess):
    """Write each reviewed break into the node as "lines". A name whose entry has
    "lines": null (unreadable on the photograph) is left without the field."""
    path = pathlib.Path(positions)
    pos = json.loads(path.read_text(encoding="utf-8"))
    gs = json.loads(pathlib.Path(guess).read_text(encoding="utf-8"))
    put = skip = 0
    for n in pos["nodes"]:
        g = gs.get(n["id"])
        n.pop("lines", None)
        if not g or not g.get("lines"):
            skip += 1
            print("no lines:", n["id"], n["name"])
            continue
        if _flat(g["lines"]) != _flat([n["name"]]):
            sys.exit(f'lines of {n["id"]} do not spell the name: {g["lines"]} vs {n["name"]!r}')
        n["lines"] = list(g["lines"])
        put += 1
    path.write_text(json.dumps(pos, indent=1, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")
    print(f"{put} names got lines, {skip} without")


def cmd_lines(sub=None, *args):
    subs = {"guess": lines_guess, "sheets": lines_sheets, "fix": lines_fix, "apply": lines_apply}
    if sub not in subs:
        sys.exit(__doc__)
    return subs[sub](*args)


if __name__ == "__main__":
    cmds = {"nodes": cmd_nodes, "build": cmd_build, "arcs": cmd_arcs, "tiles": cmd_tiles, "overlay": cmd_overlay, "check": cmd_check,
            "lines": cmd_lines}
    if len(sys.argv) < 2 or sys.argv[1] not in cmds:
        sys.exit(__doc__)
    sys.exit(cmds[sys.argv[1]](*sys.argv[2:]) or 0)
