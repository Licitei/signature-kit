from reportlab.lib.enums import TA_CENTER, TA_JUSTIFY, TA_LEFT
from reportlab.lib.styles import ParagraphStyle
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import (BaseDocTemplate, CondPageBreak, Flowable, Frame, PageBreak, PageTemplate, Paragraph,
                                Spacer, Table, TableStyle)

from model import printed_lines

FONT_DIR = "/usr/share/fonts/liberation"
_TTF = {
    "LiberationSans": ("LiberationSans-Regular.ttf", "LiberationSans-Bold.ttf"),
    "LiberationSerif": ("LiberationSerif-Regular.ttf", "LiberationSerif-Bold.ttf"),
}
_BOLD = {"Helvetica": "Helvetica-Bold", "Times-Roman": "Times-Bold", "Courier": "Courier-Bold"}


def fonts(family):
    if family in _TTF:
        regular, bold = _TTF[family]
        if family not in pdfmetrics.getRegisteredFontNames():
            pdfmetrics.registerFont(TTFont(family, f"{FONT_DIR}/{regular}"))
            pdfmetrics.registerFont(TTFont(family + "-Bold", f"{FONT_DIR}/{bold}"))
        return family, family + "-Bold"
    return family, _BOLD[family]


class SigBlock(Flowable):
    def __init__(self, doc, spec, font, bold, size):
        super().__init__()
        self.doc, self.spec, self.font, self.bold, self.size = doc, spec, font, bold, size
        self.leading = size * 1.25
        self.gap = spec.get("gap", 36)

    def _rows(self):
        who = self.spec["who"]
        cols = self.spec.get("cols", 1)
        return [who[i:i + cols] for i in range(0, len(who), cols)], cols

    def _row_height(self, row):
        n = max(len(printed_lines(self.doc, i, self.spec)) for i in row)
        return self.gap + 4 + n * self.leading

    def wrap(self, aw, ah):
        self.aw = aw
        rows, _ = self._rows()
        self.height = sum(self._row_height(r) for r in rows) + self.spec.get("row_gap", 10) * (len(rows) - 1)
        return aw, self.height

    def draw(self):
        c = self.canv
        rows, cols = self._rows()
        colw = self.aw / cols
        y = self.height
        style = self.spec.get("style", "path")
        align = self.spec.get("align", "center")
        for row in rows:
            rh = self._row_height(row)
            line_y = y - self.gap
            for k, idx in enumerate(row):
                width = min(self.spec.get("width", 220), colw - 24)
                if align == "center":
                    x0 = k * colw + (colw - width) / 2
                else:
                    x0 = k * colw + self.spec.get("indent", 0)
                x1 = x0 + width
                if style == "path":
                    c.setLineWidth(self.spec.get("stroke", 0.7))
                    c.line(x0, line_y, x1, line_y)
                elif style == "rect":
                    c.rect(x0, line_y - 0.4, width, 0.8, stroke=0, fill=1)
                elif style == "dashed":
                    c.setLineWidth(0.6)
                    c.setDash(2, 1.5)
                    c.line(x0, line_y, x1, line_y)
                    c.setDash()
                elif style == "text":
                    c.setFont(self.font, self.size)
                    count = max(8, int(width / pdfmetrics.stringWidth("_", self.font, self.size)))
                    under = "_" * count
                    uw = pdfmetrics.stringWidth(under, self.font, self.size)
                    ux = x0 + (width - uw) / 2 if align == "center" else x0
                    c.drawString(ux, line_y + 2, under)
                ty = line_y - 4 - self.size
                for j, text in enumerate(printed_lines(self.doc, idx, self.spec)):
                    c.setFont(self.bold if j == 0 and self.spec.get("bold_first") else self.font, self.size)
                    if align == "center":
                        c.drawCentredString((x0 + x1) / 2, ty, text)
                    else:
                        c.drawString(x0, ty, text)
                    ty -= self.leading
            y -= rh + self.spec.get("row_gap", 10)


def render(doc, out_path):
    font, bold = fonts(doc["font"])
    size = doc.get("size", 10.5)
    w, h = doc["page"]
    ml, mr, mt, mb = doc["margins"]
    body = ParagraphStyle("body", fontName=font, fontSize=size, leading=size * 1.35, alignment=TA_JUSTIFY, spaceAfter=size * 0.6)
    head = ParagraphStyle("head", parent=body, fontName=bold, alignment=TA_LEFT, spaceBefore=size * 0.4)
    title = ParagraphStyle("title", parent=body, fontName=bold, fontSize=size + 3, leading=(size + 3) * 1.3, alignment=TA_CENTER, spaceAfter=size)
    center = ParagraphStyle("center", parent=body, alignment=TA_CENTER)
    right = ParagraphStyle("right", parent=body, alignment=2)

    if doc.get("two_column"):
        gutter = 18
        cw = (w - ml - mr - gutter) / 2
        frames = [Frame(ml, mb, cw, h - mt - mb, id="c1", leftPadding=0, rightPadding=0, topPadding=0, bottomPadding=0),
                  Frame(ml + cw + gutter, mb, cw, h - mt - mb, id="c2", leftPadding=0, rightPadding=0, topPadding=0, bottomPadding=0)]
    else:
        frames = [Frame(ml, mb, w - ml - mr, h - mt - mb, id="f", leftPadding=0, rightPadding=0, topPadding=0, bottomPadding=0)]

    def on_page(c, d):
        c.saveState()
        c.setFont(font, 8)
        if not doc.get("no_footer"):
            c.drawRightString(w - mr, mb / 2, f"Página {d.page}")
        if doc.get("header"):
            c.drawString(ml, h - mt / 2, doc["header"])
        if doc.get("rubrics"):
            under = "_" * 14
            c.drawString(ml, mb / 2, f"Rubricas: {under}   {under}")
        c.restoreState()

    story = []
    for block in doc["blocks"]:
        kind = block[0]
        if kind == "title":
            story.append(Paragraph(block[1], title))
        elif kind == "h":
            story.append(Paragraph(block[1], head))
        elif kind == "p":
            story.append(Paragraph(block[1], body))
        elif kind == "center":
            story.append(Paragraph(block[1], center))
        elif kind == "right":
            story.append(Paragraph(block[1], right))
        elif kind == "space":
            story.append(Spacer(1, block[1]))
        elif kind == "pagebreak":
            story.append(PageBreak())
        elif kind == "sig":
            sig = SigBlock(doc, block[1], font, bold, block[1].get("size", size))
            story.append(CondPageBreak(60))
            story.append(sig)
        elif kind == "sigtable":
            spec = block[1]
            header = spec.get("header", ["Nome", "CPF", "Assinatura"])
            rows = [header]
            for idx in spec["who"]:
                s = doc["signers"][idx]
                values = {"Nome": s["name"], "CPF": s["masked"], "CPF/CNPJ": s["masked"], "Cargo": s.get("role", ""), "Função": s.get("role", ""), "Assinatura": ""}
                rows.append([values[k] for k in header])
            avail = w - ml - mr
            widths = spec.get("widths", [0.42, 0.23, 0.35])
            t = Table(rows, colWidths=[avail * f for f in widths], rowHeights=[size * 1.9] + [spec.get("row_h", 38)] * (len(rows) - 1), repeatRows=1)
            t.setStyle(TableStyle([
                ("FONT", (0, 0), (-1, -1), font, size - 1),
                ("FONT", (0, 0), (-1, 0), bold, size - 1),
                ("GRID", (0, 0), (-1, -1), 0.6, "black"),
                ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
            ] + ([("BACKGROUND", (0, 0), (-1, 0), "#dddddd")] if spec.get("shade") else [])))
            story.append(t)
            story.append(Spacer(1, 12))
    template = PageTemplate(id="main", frames=frames, onPage=on_page, pagesize=(w, h))
    pdf = BaseDocTemplate(out_path, pagesize=(w, h), pageTemplates=[template], title=doc.get("title_meta", "Documento"),
                          author="Corpus sintético", leftMargin=ml, rightMargin=mr, topMargin=mt, bottomMargin=mb,
                          invariant=1)
    pdf.build(story)
