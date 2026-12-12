import os
import shutil
import subprocess

from docx import Document
from docx.enum.section import WD_SECTION
from docx.enum.table import WD_ROW_HEIGHT_RULE, WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Pt

from model import printed_lines

SOFFICE = "/usr/bin/soffice"


def _border(el_parent, tag, edges, size=6):
    bdr = OxmlElement(tag)
    for edge in ("top", "left", "bottom", "right", "insideH", "insideV"):
        e = OxmlElement(f"w:{edge}")
        if edge in edges:
            e.set(qn("w:val"), "single")
            e.set(qn("w:sz"), str(size))
            e.set(qn("w:space"), "0")
            e.set(qn("w:color"), "000000")
        else:
            e.set(qn("w:val"), "nil")
        bdr.append(e)
    el_parent.append(bdr)


def _para_bottom_border(paragraph):
    _border(paragraph._p.get_or_add_pPr(), "w:pBdr", {"bottom"})


def _cell_borders(cell, edges):
    _border(cell._tc.get_or_add_tcPr(), "w:tcBorders", edges)


def _no_table_borders(table):
    tbl_pr = table._tbl.tblPr
    _border(tbl_pr, "w:tblBorders", set())


def _fmt(p, align=WD_ALIGN_PARAGRAPH.CENTER, before=0, after=0):
    p.alignment = align
    p.paragraph_format.space_before = Pt(before)
    p.paragraph_format.space_after = Pt(after)
    p.paragraph_format.line_spacing = 1.0
    return p


def _sig_contents(container, doc, idx, spec, width_pt, first_para=None):
    style = spec.get("style", "text")
    gap = spec.get("gap", 36)
    p = first_para if first_para is not None else container.add_paragraph()
    if style == "text":
        _fmt(p, before=gap)
        count = spec.get("underscores") or int(min(spec.get("width", 200), width_pt - 8) / (0.56 * doc.get("size", 11)))
        p.add_run("_" * count)
    elif style == "pborder":
        _fmt(p, before=gap)
        side = max(0.0, (width_pt - spec.get("width", 200)) / 2)
        p.paragraph_format.left_indent = Pt(side)
        p.paragraph_format.right_indent = Pt(side)
        _para_bottom_border(p)
    elif style == "celltop":
        _fmt(p)
    p.paragraph_format.keep_with_next = True
    texts = printed_lines(doc, idx, spec)
    for k, text in enumerate(texts):
        q = _fmt(container.add_paragraph())
        q.paragraph_format.keep_with_next = k < len(texts) - 1
        q.add_run(text)


def _sig_block(document, doc, spec, text_width):
    who = spec["who"]
    cols = spec.get("cols", 1)
    style = spec.get("style", "text")
    if cols == 1 and style != "celltop":
        for idx in who:
            _sig_contents(document, doc, idx, spec, text_width)
        return
    rows = [who[i:i + cols] for i in range(0, len(who), cols)]
    gutter = 28.0
    if style == "celltop" and cols == 1:
        side = (text_width - spec.get("width", 220)) / 2
        widths, slots = [side, spec.get("width", 220), side], [1]
    else:
        cw = (text_width - gutter * (cols - 1)) / cols
        widths = []
        for k in range(cols):
            widths += ([gutter] if k else []) + [cw]
        slots = [2 * k for k in range(cols)]
    per_row = 2 if style == "celltop" else 1
    table = document.add_table(rows=len(rows) * per_row, cols=len(widths))
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    table.autofit = False
    _no_table_borders(table)
    for row_cells in table.rows:
        for c, wpt in zip(row_cells.cells, widths):
            c.width = Pt(wpt)
    for col, wpt in zip(table._tbl.tblGrid.findall(qn("w:gridCol")), widths):
        col.set(qn("w:w"), str(int(wpt * 20)))
    for r, row in enumerate(rows):
        for k, slot in enumerate(slots):
            if style == "celltop":
                spacer = table.cell(r * 2, slot)
                spacer.paragraphs[0].paragraph_format.space_before = Pt(spec.get("gap", 36))
                cell = table.cell(r * 2 + 1, slot)
            else:
                cell = table.cell(r, slot)
            if k >= len(row):
                continue
            if style == "celltop":
                _cell_borders(cell, {"top"})
            _sig_contents(cell, doc, row[k], spec, widths[slot] - 12, first_para=cell.paragraphs[0])


def _sig_table(document, doc, spec):
    header = spec.get("header", ["Nome", "CPF", "Assinatura"])
    table = document.add_table(rows=1 + len(spec["who"]), cols=len(header))
    table.style = "Table Grid"
    for k, h in enumerate(header):
        table.cell(0, k).paragraphs[0].add_run(h).bold = True
    for r, idx in enumerate(spec["who"], start=1):
        s = doc["signers"][idx]
        values = {"Nome": s["name"], "CPF": s["masked"], "Cargo": s.get("role", ""), "Assinatura": ""}
        for k, h in enumerate(header):
            table.cell(r, k).paragraphs[0].add_run(values[h])
        table.rows[r].height = Pt(spec.get("row_h", 38))
        table.rows[r].height_rule = WD_ROW_HEIGHT_RULE.AT_LEAST
    document.add_paragraph()


def _set_cols(section, num):
    sect_pr = section._sectPr
    for old in sect_pr.findall(qn("w:cols")):
        sect_pr.remove(old)
    cols = OxmlElement("w:cols")
    cols.set(qn("w:num"), str(num))
    cols.set(qn("w:space"), "360")
    sect_pr.append(cols)


def build(doc, path):
    w, h = doc["page"]
    ml, mr, mt, mb = doc["margins"]
    document = Document()
    section = document.sections[0]
    section.page_width, section.page_height = Pt(w), Pt(h)
    section.left_margin, section.right_margin = Pt(ml), Pt(mr)
    section.top_margin, section.bottom_margin = Pt(mt), Pt(mb)
    normal = document.styles["Normal"]
    normal.font.name = doc.get("font", "Liberation Serif")
    normal.element.rPr.rFonts.set(qn("w:eastAsia"), normal.font.name)
    normal.font.size = Pt(doc.get("size", 11))
    normal.paragraph_format.space_after = Pt(4)
    text_width = w - ml - mr
    if doc.get("rubrics"):
        footer = section.footer.paragraphs[0]
        footer.alignment = WD_ALIGN_PARAGRAPH.RIGHT
        run = footer.add_run("Rubricas: " + "_" * 12 + "   " + "_" * 12)
        run.font.size = Pt(8)
    for block in doc["blocks"]:
        kind = block[0]
        if kind == "title":
            p = _fmt(document.add_paragraph(), after=10)
            r = p.add_run(block[1])
            r.bold = True
            r.font.size = Pt(doc.get("size", 11) + 3)
        elif kind == "h":
            p = _fmt(document.add_paragraph(), WD_ALIGN_PARAGRAPH.LEFT, before=6, after=2)
            p.add_run(block[1]).bold = True
        elif kind == "p":
            _fmt(document.add_paragraph(), WD_ALIGN_PARAGRAPH.JUSTIFY, after=6).add_run(block[1])
        elif kind == "center":
            _fmt(document.add_paragraph(), after=6).add_run(block[1])
        elif kind == "right":
            _fmt(document.add_paragraph(), WD_ALIGN_PARAGRAPH.RIGHT, after=6).add_run(block[1])
        elif kind == "space":
            _fmt(document.add_paragraph(), before=block[1])
        elif kind == "pagebreak":
            document.add_page_break()
        elif kind == "columns":
            sec = document.add_section(WD_SECTION.CONTINUOUS)
            _set_cols(sec, 2)
            for t, ptext in block[1]:
                p = _fmt(document.add_paragraph(), WD_ALIGN_PARAGRAPH.LEFT, before=4, after=2)
                p.add_run(t).bold = True
                _fmt(document.add_paragraph(), WD_ALIGN_PARAGRAPH.JUSTIFY, after=6).add_run(ptext)
            sec2 = document.add_section(WD_SECTION.CONTINUOUS)
            _set_cols(sec2, 1)
        elif kind == "sig":
            _sig_block(document, doc, block[1], text_width)
        elif kind == "sigtable":
            _sig_table(document, doc, block[1])
    document.core_properties.author = "Corpus sintético"
    document.core_properties.title = doc.get("title_meta", "Documento")
    document.save(path)


def render(doc, out_path, work_dir):
    src = os.path.join(work_dir, doc["id"].replace("/", "_") + ".docx")
    build(doc, src)
    profile = "file://" + os.path.join(work_dir, "lo-profile")
    subprocess.run([SOFFICE, f"-env:UserInstallation={profile}", "--headless", "--convert-to", "pdf", "--outdir", work_dir, src],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    shutil.move(os.path.join(work_dir, doc["id"].replace("/", "_") + ".pdf"), out_path)
