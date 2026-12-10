import io
import os
import shutil
import subprocess

import numpy as np
from PIL import Image, ImageFilter
from pypdf import PdfWriter, Transformation
from pypdf.generic import (ArrayObject, DictionaryObject, FloatObject, NameObject, NumberObject, RectangleObject,
                           TextStringObject)
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas


def qpdf_rotate(path, spec):
    tmp = path + ".tmp"
    subprocess.run(["qpdf", f"--rotate={spec}", path, tmp], check=True)
    os.replace(tmp, path)


def sideways_matrix(rotate, width, height):
    """Content drawn upright for a display of width x height; returns (user MediaBox size, cm matrix)."""
    if rotate == 90:
        return (height, width), (0, 1, -1, 0, height, 0)
    if rotate == 270:
        return (height, width), (0, -1, 1, 0, 0, width)
    if rotate == 180:
        return (width, height), (-1, 0, 0, -1, width, height)
    raise ValueError(rotate)


def map_box(matrix, box):
    a, b, c, d, e, f = matrix
    xs, ys = [], []
    for x, y in ((box[0], box[1]), (box[2], box[3]), (box[0], box[3]), (box[2], box[1])):
        xs.append(a * x + c * y + e)
        ys.append(b * x + d * y + f)
    return [round(min(xs), 2), round(min(ys), 2), round(max(xs), 2), round(max(ys), 2)]


def sideways(path, rotate, pages):
    writer = PdfWriter(clone_from=path)
    matrices = {}
    for i, page in enumerate(writer.pages):
        if i in pages:
            w, h = float(page.mediabox.width), float(page.mediabox.height)
            (uw, uh), m = sideways_matrix(rotate, w, h)
            page.add_transformation(Transformation(m))
            page.mediabox = RectangleObject([0, 0, uw, uh])
            page.cropbox = RectangleObject([0, 0, uw, uh])
            page[NameObject("/Rotate")] = NumberObject(rotate)
            matrices[i] = m
    with open(path, "wb") as f:
        writer.write(f)
    return matrices


def add_sig_fields(path, fields, sig_flags=None):
    writer = PdfWriter(clone_from=path)
    refs = []
    for field in fields:
        page = writer.pages[field["page"]]
        annot = DictionaryObject({
            NameObject("/Type"): NameObject("/Annot"),
            NameObject("/Subtype"): NameObject("/Widget"),
            NameObject("/FT"): NameObject("/Sig"),
            NameObject("/T"): TextStringObject(field["name"]),
            NameObject("/Rect"): ArrayObject([FloatObject(v) for v in field["rect"]]),
            NameObject("/F"): NumberObject(field.get("flags", 4)),
            NameObject("/P"): page.indirect_reference,
        })
        if field.get("tooltip"):
            annot[NameObject("/TU")] = TextStringObject(field["tooltip"])
        ref = writer._add_object(annot)
        if "/Annots" not in page:
            page[NameObject("/Annots")] = ArrayObject()
        page["/Annots"].append(ref)
        refs.append(ref)
    form = DictionaryObject({NameObject("/Fields"): ArrayObject(refs)})
    if sig_flags is not None:
        form[NameObject("/SigFlags")] = NumberObject(sig_flags)
    writer._root_object[NameObject("/AcroForm")] = writer._add_object(form)
    with open(path, "wb") as f:
        writer.write(f)


def _pdf_str(text):
    raw = text.encode("cp1252")
    return "(" + raw.replace(b"\\", b"\\\\").replace(b"(", b"\\(").replace(b")", b"\\)").decode("latin-1") + ")"


def handwritten_pdf(path, width, height, texts, lines, fields):
    """texts: (x, y, size, str); lines: (x0, y, x1, width); fields: {name, rect}. Writes a minimal PDF by hand."""
    ops = []
    for x, y, size, text in texts:
        ops.append(f"BT /F1 {size} Tf {x} {y} Td {_pdf_str(text)} Tj ET")
    for x0, y, x1, lw in lines:
        ops.append(f"{lw} w {x0} {y} m {x1} {y} l S")
    content = "\n".join(ops).encode("latin-1")
    objects = []

    def add(body):
        objects.append(body)
        return len(objects)

    catalog = add(None)
    pages = add(None)
    font = add(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>")
    stream = add(b"<< /Length %d >>\nstream\n" % len(content) + content + b"\nendstream")
    page = add(None)
    field_ids = []
    for field in fields:
        r = " ".join(f"{v:.2f}" for v in field["rect"])
        ap = add(b"<< /Type /XObject /Subtype /Form /BBox [0 0 %.2f %.2f] /Length 0 >>\nstream\n\nendstream" % (
            field["rect"][2] - field["rect"][0], field["rect"][3] - field["rect"][1]))
        field_ids.append(add(f"<< /Type /Annot /Subtype /Widget /FT /Sig /T {_pdf_str(field['name'])} /Rect [{r}] /F 4 /P {page} 0 R /AP << /N {ap} 0 R >> >>".encode("latin-1")))
    annots = " ".join(f"{i} 0 R" for i in field_ids)
    objects[catalog - 1] = f"<< /Type /Catalog /Pages {pages} 0 R /AcroForm << /Fields [{annots}] >> >>".encode()
    objects[pages - 1] = f"<< /Type /Pages /Kids [{page} 0 R] /Count 1 >>".encode()
    objects[page - 1] = (f"<< /Type /Page /Parent {pages} 0 R /MediaBox [0 0 {width} {height}] "
                         f"/Resources << /Font << /F1 {font} 0 R >> >> /Contents {stream} 0 R /Annots [{annots}] >>").encode()
    out = bytearray(b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")
    offsets = []
    for i, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{i} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode()
    for off in offsets:
        out += f"{off:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {len(objects) + 1} /Root {catalog} 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    with open(path, "wb") as f:
        f.write(bytes(out))


def rasterize(pdf, dpi, work_dir):
    prefix = os.path.join(work_dir, "ras")
    for name in os.listdir(work_dir):
        if name.startswith("ras"):
            os.remove(os.path.join(work_dir, name))
    subprocess.run(["pdftoppm", "-r", str(dpi), "-gray", "-png", pdf, prefix], check=True)
    files = sorted(f for f in os.listdir(work_dir) if f.startswith("ras"))
    return [Image.open(os.path.join(work_dir, f)).convert("L") for f in files]


def degrade(img, rng, skew=True, paper=True):
    if skew:
        img = img.rotate(rng.uniform(-0.9, 0.9), resample=Image.BICUBIC, fillcolor=255)
    arr = np.asarray(img, dtype=np.float32)
    nrng = np.random.default_rng(rng.randint(0, 2**31))
    if paper:
        arr = arr * 0.93 + 8
    arr += nrng.normal(0, 6, arr.shape)
    specks = nrng.random(arr.shape) < 0.0008
    arr[specks] = 60
    out = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8))
    return out.filter(ImageFilter.GaussianBlur(0.4))


def _jpeg(img, quality):
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=quality, optimize=True)
    buf.seek(0)
    return buf


def content_box(img, threshold=200, pad=8):
    arr = np.asarray(img) < threshold
    rows = np.where(arr.any(axis=1))[0]
    cols = np.where(arr.any(axis=0))[0]
    return (max(0, cols[0] - pad), max(0, rows[0] - pad), min(img.width, cols[-1] + pad), min(img.height, rows[-1] + pad))


def scan_full(src_pdf, out_pdf, page_sizes, dpi, rng, work_dir, quality=45):
    images = rasterize(src_pdf, dpi, work_dir)
    c = canvas.Canvas(out_pdf, pageCompression=1, invariant=1)
    for img, (w, h) in zip(images, page_sizes):
        c.setPageSize((w, h))
        c.drawImage(ImageReader(_jpeg(degrade(img, rng), quality)), 0, 0, w, h)
        c.showPage()
    c.save()


def scan_partial(src_pdf, out_pdf, page_sizes, dpi, rng, work_dir, strips=1, quality=45):
    """Full-page images on all but the last page; the last page only carries its content band as image(s)."""
    images = rasterize(src_pdf, dpi, work_dir)
    c = canvas.Canvas(out_pdf, pageCompression=1, invariant=1)
    scale = 72.0 / dpi
    for n, (img, (w, h)) in enumerate(zip(images, page_sizes)):
        c.setPageSize((w, h))
        if n < len(images) - 1:
            c.drawImage(ImageReader(_jpeg(degrade(img, rng), quality)), 0, 0, w, h)
        else:
            x0, y0, x1, y1 = content_box(img)
            band = degrade(img.crop((x0, y0, x1, y1)), rng, skew=False, paper=False)
            bounds = np.linspace(0, band.height, strips + 1).astype(int)
            for s in range(strips):
                part = band.crop((0, bounds[s], band.width, bounds[s + 1]))
                top_px = y0 + bounds[s]
                c.drawImage(ImageReader(_jpeg(part, quality)), x0 * scale, h - (top_px + part.height) * scale,
                            part.width * scale, part.height * scale)
        c.showPage()
    c.save()


def append_scanned(digital_pdf, annex_pdf, out_pdf, page_sizes, dpi, rng, work_dir):
    scanned = os.path.join(work_dir, "annex-scan.pdf")
    scan_full(annex_pdf, scanned, page_sizes, dpi, rng, work_dir)
    subprocess.run(["qpdf", "--empty", "--pages", digital_pdf, scanned, "--", out_pdf], check=True)


def compact(path):
    tmp = path + ".tmp"
    subprocess.run(["qpdf", "--object-streams=generate", "--compress-streams=y", "--recompress-flate",
                    "--deterministic-id", path, tmp], check=True)
    shutil.move(tmp, path)

