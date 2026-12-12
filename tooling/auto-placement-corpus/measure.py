import re
import subprocess
import unicodedata
import xml.etree.ElementTree as ET

import pdfplumber

NS = "{http://www.w3.org/1999/xhtml}"
UNDERSCORES = re.compile(r"^_{6,}[.,;:]?$")
STAMP_HEIGHT = 70.0


def norm(text):
    text = unicodedata.normalize("NFKD", text)
    text = "".join(ch for ch in text if not unicodedata.combining(ch))
    return re.sub(r"[^\w/.-]+", "", text.casefold()).strip(".")


def text_pages(pdf):
    out = subprocess.run(["pdftotext", "-bbox-layout", pdf, "-"], check=True, capture_output=True).stdout
    root = ET.fromstring(out)
    pages = []
    for page in root.iter(NS + "page"):
        lines = []
        for line in page.iter(NS + "line"):
            words = [{"text": w.text or "", "x0": float(w.get("xMin")), "top": float(w.get("yMin")),
                      "x1": float(w.get("xMax")), "bottom": float(w.get("yMax"))} for w in line.iter(NS + "word")]
            if words:
                lines.append(words)
        pages.append({"width": float(page.get("width")), "height": float(page.get("height")), "lines": lines,
                      "words": [w for ln in lines for w in ln]})
    return pages


def vector_segments(pdf):
    pages = []
    with pdfplumber.open(pdf) as doc:
        for page in doc.pages:
            segs = []
            for obj in page.lines + page.rects + page.curves:
                width = obj["x1"] - obj["x0"]
                height = obj["bottom"] - obj["top"]
                if width >= 40 and height <= 2.5:
                    segs.append({"x0": obj["x0"], "x1": obj["x1"], "top": obj["top"], "bottom": obj["bottom"], "kind": "path"})
            pages.append({"segments": segs, "edges": page.edges, "images": page.images})
    return pages


def underscore_segments(words):
    segs = []
    for w in words:
        if UNDERSCORES.match(w["text"]):
            segs.append({"x0": w["x0"], "x1": w["x1"], "top": w["bottom"] - 1.5, "bottom": w["bottom"], "kind": "text", "word": w})
    return segs


def find_anchor(page, anchor):
    tokens = [norm(t) for t in anchor.split() if norm(t)]
    hits = []
    for line in page["lines"]:
        texts = [norm(w["text"]) for w in line]
        for i in range(len(texts) - len(tokens) + 1):
            if texts[i:i + len(tokens)] == tokens:
                ws = line[i:i + len(tokens)]
                hits.append({"x0": min(w["x0"] for w in ws), "x1": max(w["x1"] for w in ws),
                             "top": min(w["top"] for w in ws), "bottom": max(w["bottom"] for w in ws)})
        if 2 <= len(texts) < len(tokens) and tokens[:len(texts)] == texts:
            hits.append({"x0": min(w["x0"] for w in line), "x1": max(w["x1"] for w in line),
                         "top": min(w["top"] for w in line), "bottom": max(w["bottom"] for w in line)})
    return sorted(hits, key=lambda b: (b["top"], b["x0"]))


def _overlaps(a, b, pad=0.0):
    return a["x0"] < b["x1"] + pad and b["x0"] < a["x1"] + pad and a["top"] < b["bottom"] + pad and b["top"] < a["bottom"] + pad


def stamp_rect(page, seg, x0=None, x1=None, base=None):
    x0 = seg["x0"] if x0 is None else x0
    x1 = seg["x1"] if x1 is None else x1
    base = seg["top"] if base is None else base
    limit = max(0.0, base - STAMP_HEIGHT)
    for w in page["words"]:
        if seg.get("word") is w or _overlaps(w, seg):
            continue
        if w["x0"] < x1 and w["x1"] > x0 and w["bottom"] <= base + 0.01:
            limit = max(limit, w["bottom"])
    top = limit + 0.5 if limit > max(0.0, base - STAMP_HEIGHT) else limit
    return x0, top, x1, base


def to_pdf_box(page, x0, top, x1, bottom):
    h = page["height"]
    return [round(x0, 2), round(h - bottom, 2), round(x1, 2), round(h - top, 2)]


def label_lines(pdf, anchors):
    """anchors: list of anchor strings in document order. Returns list of {page, line, rect} per anchor."""
    tpages = text_pages(pdf)
    vpages = vector_segments(pdf)
    used = set()
    results = []
    for anchor in anchors:
        found = None
        for pi, page in enumerate(tpages):
            segs = vpages[pi]["segments"] + underscore_segments(page["words"])
            for box in find_anchor(page, anchor):
                cx = (box["x0"] + box["x1"]) / 2
                best = None
                for si, seg in enumerate(segs):
                    if (pi, si) in used:
                        continue
                    dist = box["top"] - seg["bottom"]
                    if -1.0 <= dist <= 28 and seg["x0"] - 2 <= cx <= seg["x1"] + 2:
                        if best is None or dist < best[0]:
                            best = (dist, si, seg)
                if best:
                    found = (pi, best[1], best[2])
                    break
            if found:
                break
        if not found:
            raise RuntimeError(f"{pdf}: no signature line found above anchor {anchor!r}")
        pi, si, seg = found
        used.add((pi, si))
        page = tpages[pi]
        rect = stamp_rect(page, seg)
        results.append({"page": pi, "line": to_pdf_box(page, seg["x0"], seg["top"], seg["x1"], seg["bottom"]),
                        "rect": to_pdf_box(page, *rect)})
    return results


def _grid(pdf_page_objects):
    horiz, vert = [], []
    for obj in pdf_page_objects:
        width = obj["x1"] - obj["x0"]
        height = obj["bottom"] - obj["top"]
        if height <= 2.5 and width >= 8:
            horiz.append({"x0": obj["x0"], "x1": obj["x1"], "y": (obj["top"] + obj["bottom"]) / 2})
        elif width <= 2.5 and height >= 8:
            vert.append({"x": (obj["x0"] + obj["x1"]) / 2, "top": obj["top"], "bottom": obj["bottom"]})
    return horiz, vert


def label_table(pdf, anchors, header="Assinatura"):
    tpages = text_pages(pdf)
    grids = []
    with pdfplumber.open(pdf) as doc:
        for page in doc.pages:
            grids.append(_grid(page.lines + page.rects + page.curves))
    results = []
    for anchor in anchors:
        found = None
        for pi, page in enumerate(tpages):
            horiz, vert = grids[pi]
            for head in find_anchor(page, header):
                for box in find_anchor(page, anchor):
                    if box["top"] <= head["bottom"]:
                        continue
                    cy = (box["top"] + box["bottom"]) / 2
                    hx = (head["x0"] + head["x1"]) / 2
                    vs = [v for v in vert if v["top"] - 1 <= cy <= v["bottom"] + 1]
                    lefts = [v["x"] for v in vs if v["x"] <= head["x0"] + 1]
                    rights = [v["x"] for v in vs if v["x"] >= head["x1"] - 1]
                    hs = [h for h in horiz if h["x0"] - 1 <= hx <= h["x1"] + 1]
                    tops = [h["y"] for h in hs if h["y"] <= box["top"]]
                    bottoms = [h["y"] for h in hs if h["y"] >= box["bottom"]]
                    if lefts and rights and tops and bottoms:
                        found = (pi, max(lefts), min(rights), max(tops), min(bottoms))
                        break
                if found:
                    break
            if found:
                break
        if not found:
            raise RuntimeError(f"{pdf}: table cell for {anchor!r} not found")
        pi, left, right, top, bottom = found
        page = tpages[pi]
        inset = 1.5
        results.append({"page": pi, "line": to_pdf_box(page, left, bottom - 0.5, right, bottom + 0.5),
                        "rect": to_pdf_box(page, left + inset, top + inset, right - inset, bottom - inset)})
    return results


def blank_after_text(pdf, bottom_margin, min_height=60):
    page = text_pages(pdf)[-1]
    body = [w for w in page["words"] if w["bottom"] < page["height"] - bottom_margin]
    x0 = min(w["x0"] for w in body)
    x1 = max(w["x1"] for w in body)
    last = max(w["bottom"] for w in body)
    top, bottom = last + 6, page["height"] - bottom_margin
    if bottom - top < min_height:
        return None, len(text_pages(pdf)) - 1
    return to_pdf_box(page, x0, top, x1, bottom), len(text_pages(pdf)) - 1


def blank_after_images(pdf, bottom_margin):
    vpages = vector_segments(pdf)
    pi = len(vpages) - 1
    images = vpages[pi]["images"]
    with pdfplumber.open(pdf) as doc:
        height = float(doc.pages[pi].height)
    x0 = min(i["x0"] for i in images)
    x1 = max(i["x1"] for i in images)
    last = max(i["bottom"] for i in images)
    return pi, [round(x0, 2), round(bottom_margin, 2), round(x1, 2), round(height - last - 6, 2)]
