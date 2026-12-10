"""Checks every label in manifest.json against the PDFs, independently of the generator's measuring code."""
import collections
import json
import os
import re
import subprocess
import sys
import tempfile
import unicodedata
import xml.etree.ElementTree as ET

import numpy as np
from PIL import Image
from pypdf import PdfReader

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.normpath(os.path.join(HERE, "..", "..", "packages", "engine", "__tests__", "fixtures", "auto-placement"))
NS = "{http://www.w3.org/1999/xhtml}"
CATEGORIES = ["docx-libreoffice", "chrome-print", "reportlab", "path-lines", "text-lines", "two-column", "mid-page",
              "signature-table", "side-by-side", "br-roles", "rotated", "sig-fields", "scanned", "no-anchor", "mixed"]
RENDER_DPI = 144
EPS = 0.6


def tokens(text):
    text = unicodedata.normalize("NFKD", text)
    text = "".join(ch for ch in text if not unicodedata.combining(ch)).casefold()
    return [t for t in re.split(r"[^\w]+", text) if t]


def to_display(rotate, a, b, x, y):
    if rotate == 0:
        return x, y
    if rotate == 90:
        return y, a - x
    if rotate == 180:
        return a - x, b - y
    if rotate == 270:
        return b - y, x
    raise ValueError(rotate)


def box_to_display(rotate, a, b, box):
    pts = [to_display(rotate, a, b, x, y) for x in (box[0], box[2]) for y in (box[1], box[3])]
    return [min(p[0] for p in pts), min(p[1] for p in pts), max(p[0] for p in pts), max(p[1] for p in pts)]


def words_by_page(pdf, heights):
    """Word boxes in bottom-left coordinates of the (displayed) space pdftotext was run in; heights are the displayed page heights."""
    out = subprocess.run(["pdftotext", "-bbox", pdf, "-"], check=True, capture_output=True).stdout
    pages = []
    for page, h in zip(ET.fromstring(out).iter(NS + "page"), heights):
        pages.append([{"text": w.text or "", "box": [float(w.get("xMin")), h - float(w.get("yMax")), float(w.get("xMax")), h - float(w.get("yMin"))]}
                      for w in page.iter(NS + "word")])
    return pages


def intersects(a, b, tol=EPS):
    return a[0] < b[2] - tol and b[0] < a[2] - tol and a[1] < b[3] - tol and b[1] < a[3] - tol


def render(pdf, page, tmp):
    prefix = os.path.join(tmp, "r")
    subprocess.run(["pdftoppm", "-r", str(RENDER_DPI), "-gray", "-png", "-f", str(page + 1), "-l", str(page + 1), "-singlefile", pdf, prefix], check=True)
    return np.asarray(Image.open(prefix + ".png").convert("L"))


def pixel_box(img, dbox, disp_h, inset=0.0):
    s = RENDER_DPI / 72.0
    x0, y0, x1, y1 = dbox[0] + inset, dbox[1] + inset, dbox[2] - inset, dbox[3] - inset
    c0, c1 = int(round(x0 * s)), int(round(x1 * s))
    r0, r1 = int(round((disp_h - y1) * s)), int(round((disp_h - y0) * s))
    return img[max(0, r0):max(0, r1), max(0, c0):max(0, c1)]


def check_item(item, errors, tmp):
    name = item["file"]
    path = os.path.join(ROOT, name)

    def fail(msg):
        errors.append(f"{name}: {msg}")

    if not os.path.exists(path):
        return fail("missing file")
    if item["category"] not in CATEGORIES or not name.startswith(item["category"] + "/"):
        fail("bad category")
    if item["source"] not in ("libreoffice", "chrome", "reportlab", "handwritten", "scan"):
        fail("bad source")
    reader = PdfReader(path)
    n_pages = len(reader.pages)
    signers = item["signers"]
    expected = item["expected"]
    seen = collections.Counter(e["signer"] for e in expected)
    if item.get("expectWarning"):
        if item["category"] == "scanned" and expected:
            fail("full-page scans must not carry expectations")
    else:
        if sorted(seen) != list(range(len(signers))) or any(v != 1 for v in seen.values()):
            fail(f"each signer needs exactly one expectation: {dict(seen)}")
    norm = os.path.join(tmp, "norm.pdf")
    subprocess.run(["qpdf", "--rotate=0", path, norm], check=True)
    boxes = [([float(v) for v in pg.mediabox], int(pg.get("/Rotate", 0)) % 360) for pg in reader.pages]
    user_words = words_by_page(norm, [mb[3] for mb, _ in boxes])
    display_words = words_by_page(path, [mb[3] if r in (0, 180) else mb[2] for mb, r in boxes])
    if item["source"] == "scan":
        if any(user_words[p] for p in range(n_pages) if item["category"] == "scanned"):
            fail("scan has a text layer")
    for e in expected:
        p = e["page"]
        if not 0 <= p < n_pages:
            fail(f"page {p} out of range")
            continue
        page = reader.pages[p]
        mb = [float(v) for v in page.mediabox]
        if mb[0] != 0 or mb[1] != 0:
            fail("non-zero MediaBox origin")
        a, b = mb[2], mb[3]
        rotate = int(page.get("/Rotate", 0)) % 360
        rect = e["rect"]
        if not (rect[0] >= -EPS and rect[1] >= -EPS and rect[2] <= a + EPS and rect[3] <= b + EPS):
            fail(f"rect {rect} outside page {mb}")
        if rect[2] - rect[0] < 30 or rect[3] - rect[1] < 12:
            fail(f"rect {rect} too small")
        line = e.get("line")
        if line:
            if not (line[0] >= -EPS and line[1] >= -EPS and line[2] <= a + EPS and line[3] <= b + EPS):
                fail(f"line {line} outside page")
            if min(line[2] - line[0], line[3] - line[1]) > 3.01:
                fail(f"line {line} is not thin")
        if e.get("field"):
            widgets = [r.get_object() for r in page.get("/Annots", [])]
            match = [w for w in widgets if w.get("/T") == e["field"]]
            if len(match) != 1:
                fail(f"field {e['field']} not on page {p}")
            else:
                w = match[0]
                frect = [float(v) for v in w["/Rect"]]
                if w.get("/FT") != "/Sig" or "/V" in w:
                    fail(f"field {e['field']} is not an empty /Sig field")
                if max(abs(u - v) for u, v in zip(frect, rect)) > 0.05:
                    fail(f"field rect {frect} != expected {rect}")
        words = user_words[p]
        ignore = []
        if line:
            grown = [line[0] - 1, line[1] - 1, line[2] + 1, line[3] + 1]
            ignore = [w for w in words if intersects(w["box"], grown, 0) and set(w["text"]) <= set("_.,;:")]
        for w in words:
            if w in ignore:
                continue
            if intersects(w["box"], rect):
                fail(f"rect {rect} intersects word {w['text']!r} {w['box']}")
                break
        if line:
            horizontal = (line[2] - line[0]) >= (line[3] - line[1])
            if horizontal:
                lbox, rbox, space = line, rect, words
            else:
                lbox, rbox, space = box_to_display(rotate, a, b, line), box_to_display(rotate, a, b, rect), display_words[p]
            below = [w["text"] for w in space if 0 <= lbox[1] - w["box"][3] <= 52 and w["box"][0] < lbox[2] + 30 and w["box"][2] > lbox[0] - 30]
            near = [w["text"] for w in space if 0 <= lbox[1] - w["box"][3] <= 20 and w["box"][0] < lbox[2] and w["box"][2] > lbox[0]]
            row = [w["text"] for w in space if w["box"][1] < rbox[3] and w["box"][3] > rbox[1] and w["box"][2] <= rbox[0] + EPS]
            if near:
                check_identity(signers[e["signer"]], below, fail, f"line {line}")
            elif row:
                check_identity(signers[e["signer"]], row, fail, f"table row {rect}")
            else:
                fail(f"no text below line {line} nor in its table row")
        dbox = box_to_display(rotate, a, b, rect)
        disp_h = b if rotate in (0, 180) else a
        img = render(path, p, tmp)
        crop = pixel_box(img, dbox, disp_h, inset=1.5)
        dark = float((crop < 150).mean()) if crop.size else 1.0
        if dark > 0.002:
            fail(f"rect {rect} is not blank when rendered ({dark:.4f} dark)")
        if line:
            dl = box_to_display(rotate, a, b, line)
            horizontal_d = (dl[2] - dl[0]) >= (dl[3] - dl[1])
            grow = [dl[0] + 2, dl[1] - 2.5, dl[2] - 2, dl[3] + 2.5] if horizontal_d else [dl[0] - 2.5, dl[1] + 2, dl[2] + 2.5, dl[3] - 2]
            band = pixel_box(img, grow, disp_h)
            inked = (band < 170).any(axis=0 if horizontal_d else 1) if band.size else np.array([False])
            if inked.mean() < 0.5:
                fail(f"line {line} is not drawn ink when rendered ({inked.mean():.2f} covered)")


def check_identity(signer, words, fail, where):
    have = set()
    for w in words:
        have.update(tokens(w))
    digits = "".join(re.sub(r"\D", "", w) for w in words)
    if signer.get("name"):
        missing = [t for t in tokens(signer["name"]) if t not in have]
        if missing:
            fail(f"{where}: signer name {signer['name']!r} not printed next to it (missing {missing})")
    if signer.get("document"):
        if re.sub(r"\D", "", signer["document"]) not in digits:
            fail(f"{where}: document {signer['document']} not printed next to it")
    if signer.get("role"):
        missing = [t for t in tokens(signer["role"]) if t not in have]
        if missing:
            fail(f"{where}: role {signer['role']!r} not printed next to it")


def main():
    manifest = json.load(open(os.path.join(ROOT, "manifest.json"), encoding="utf-8"))
    errors = []
    with tempfile.TemporaryDirectory(dir=os.environ.get("AUTO_PLACEMENT_WORK")) as tmp:
        for item in manifest:
            check_item(item, errors, tmp)
    counts = collections.Counter(m["category"] for m in manifest)
    files = sorted(os.path.relpath(os.path.join(d, f), ROOT) for d, _, fs in os.walk(ROOT) for f in fs if f.endswith(".pdf"))
    listed = sorted(m["file"] for m in manifest)
    if files != listed:
        errors.append(f"PDF files and manifest differ: {set(files) ^ set(listed)}")
    for cat in CATEGORIES:
        if counts[cat] < (3 if cat == "mixed" else 5):
            errors.append(f"category {cat} has only {counts[cat]} documents")
    size = sum(os.path.getsize(os.path.join(ROOT, f)) for f in files)
    if size > 6 * 1024 * 1024:
        errors.append(f"corpus too large: {size} bytes")
    for cat in CATEGORIES:
        print(f"{cat:18s} {counts[cat]}")
    print(f"total {len(manifest)} documents, {size / 1024 / 1024:.2f} MiB")
    for e in errors:
        print("ERROR", e)
    print("OK" if not errors else f"{len(errors)} error(s)")
    sys.exit(1 if errors else 0)


if __name__ == "__main__":
    main()
