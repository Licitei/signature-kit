import argparse
import json
import os
import random
import shutil
import sys

import content as C
import measure
import model
import post
import render_docx
import render_html
import render_reportlab
from model import A4, LEGAL, LETTER

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.normpath(os.path.join(HERE, "..", "..", "packages", "engine", "__tests__", "fixtures", "auto-placement"))
WORK = os.environ.get("AUTO_PLACEMENT_WORK", os.path.expanduser("~/.cache/ci-tmp/auto-placement-corpus/work"))
SEED = "signature-kit-auto-placement-v1"

LANDSCAPE_A4 = (A4[1], A4[0])
LANDSCAPE_LETTER = (LETTER[1], LETTER[0])

REVEALS = ["full", "names", "partial", "cpf", "roles", "mixed", "none", "doc_masked", "names_roles"]


def rng_for(doc_id):
    return random.Random(f"{SEED}:{doc_id}")


def person(rng, used, role=None):
    raw, masked = C.cpf(rng)
    return {"name": C.person_name(rng, used), "kind": "CPF", "raw": raw, "masked": masked, "role": role}


def company(rng, used, role):
    raw, masked = C.cnpj(rng)
    return {"name": C.company_name(rng, used), "kind": "CNPJ", "raw": raw, "masked": masked, "role": role,
            "rep": "Representante legal: " + C.person_name(rng, used)}


def parties(rng, roles, companies=()):
    used = set()
    return [company(rng, used, r) if r in companies else person(rng, used, r) for r in roles]


def preamble(signers):
    named = [s for s in signers if s.get("role") and not s["role"].lower().startswith("testemunha")]
    parts = [f"{s['name']}, inscrito(a) no {s['kind']} sob o nº {s['masked']}, doravante denominado(a) {s['role']}" for s in named]
    return "; ".join(parts) + ", têm entre si justo e acordado o presente instrumento, mediante as cláusulas seguintes."


def contract(rng, signers, n_clauses, title=None, rubric_clause=False):
    blocks = [("title", title or f"CONTRATO Nº {rng.randint(10, 99)}/2026"), ("p", preamble(signers))]
    for head, text in C.clauses(rng, n_clauses):
        blocks += [("h", head), ("p", text)]
    if rubric_clause:
        blocks.append(("p", "E, por estarem assim justas e contratadas, as partes rubricam todas as folhas e assinam o presente instrumento."))
    return blocks


def extra_clauses(rng, n):
    blocks = []
    for k in range(n):
        blocks += [("h", f"{k + 1}. {rng.choice(C.CLAUSE_TITLES).title()}"), ("p", C.paragraph(rng, rng.randint(3, 5)))]
    return blocks


def date_line(rng, decoy):
    city, uf = C.city(rng)
    if decoy:
        return ("center", f"{city}/{uf}, ____ de ________________ de 2026.")
    return ("center", f"{city}/{uf}, {C.date_text(rng)}.")


def reveal(doc, mode, rng):
    """Returns the manifest signer list (possibly reordered) and doc-order -> manifest index map."""
    signers = doc["signers"]
    n = len(signers)
    order = list(range(n))
    if mode not in ("none",) and n > 1:
        rng.shuffle(order)
        if order == list(range(n)) and mode in ("full", "partial", "cpf", "mixed"):
            order = order[::-1]
    roles = [s.get("role") for s in signers]
    if doc["label"] and doc["label"][0][0] == "table":
        header = doc["blocks"][-1][1]["header"]
        roles_printed = "Cargo" in header or "Função" in header
    else:
        roles_printed = "role" in doc.get("under", ["name", "doc", "role"])
    unique_roles = all(r for r in roles) and len(set(roles)) == len(roles)
    out = []
    for k, idx in enumerate(order):
        s = signers[idx]
        m = mode
        if mode == "mixed":
            m = ["names", "cpf", "partial", "roles", "doc_masked"][k % 5]
        if m in ("roles", "names_roles") and not roles_printed:
            m = "names"
        if m == "roles" and not unique_roles:
            m = "names"
        entry = {}
        if m in ("full", "names", "names_roles"):
            entry["name"] = s["name"]
        if m == "partial":
            words = [w for w in s["name"].split() if w.lower() not in ("de", "da", "do", "dos", "das")]
            entry["name"] = f"{words[0]} {words[-1]}" if s["kind"] == "CPF" else " ".join(words[:2])
        if m in ("full", "doc_masked"):
            entry["document"] = s["masked"]
        if m == "cpf":
            entry["document"] = s["raw"]
        if m in ("full", "roles", "names_roles") and s.get("role") and roles_printed:
            entry["role"] = s["role"]
        out.append(entry)
    position = {idx: k for k, idx in enumerate(order)}
    return out, position


class Corpus:
    def __init__(self):
        self.docs = []
        self.counter = 0

    def add(self, doc):
        doc.setdefault("margins", (72, 72, 72, 72))
        doc.setdefault("page", A4)
        doc.setdefault("rubrics", False)
        doc.setdefault("label", [("lines", list(range(len(doc["signers"]))))])
        if "reveal" not in doc:
            doc["reveal"] = REVEALS[self.counter % len(REVEALS)]
            self.counter += 1
        anchors = [model.anchor(doc, i) for i in range(len(doc["signers"]))]
        assert len(set(anchors)) == len(anchors), (doc["id"], anchors)
        self.docs.append(doc)


def sig(who, **kw):
    return ("sig", dict(who=who, **kw))


def build_specs():
    corpus = Corpus()
    add = corpus.add

    # docx-libreoffice
    variants = [("text", 1, ["CONTRATANTE"], A4, 2, "Liberation Serif"),
                ("pborder", 1, ["CONTRATANTE", "CONTRATADA"], LETTER, 8, "Liberation Sans"),
                ("celltop", 2, ["CONTRATANTE", "CONTRATADA"], A4, 12, "Liberation Serif"),
                ("text", 2, ["CONTRATANTE", "CONTRATADA", "Testemunha 1", "Testemunha 2"], A4, 18, "Liberation Sans"),
                ("pborder", 2, ["LOCADOR", "LOCATÁRIO", "FIADOR"], LETTER, 5, "Liberation Serif"),
                ("celltop", 1, ["OUTORGANTE"], A4, 26, "Liberation Mono")]
    for i, (style, cols, roles, page, clauses, font) in enumerate(variants):
        did = f"docx-libreoffice/contrato-{i + 1:02d}"
        rng = rng_for(did)
        signers = parties(rng, roles, companies={"CONTRATADA"})
        blocks = contract(rng, signers, clauses, rubric_clause=i % 2 == 1)
        if i == 5:
            blocks += extra_clauses(rng, 22)
        blocks.append(date_line(rng, i % 2 == 0))
        blocks.append(sig(list(range(len(signers))), cols=cols, style=style, width=200, gap=30 + 6 * i))
        add(dict(id=did, category="docx-libreoffice", backend="libreoffice", page=page, font=font, size=10 + (i % 3),
                 margins=(70 + 6 * i, 60, 64, 56 + 4 * i), signers=signers, blocks=blocks, rubrics=i % 2 == 1,
                 upper_names=i in (1, 3), doc_fmt=["{kind}: {masked}", "{kind} nº {masked}"][i % 2],
                 notes=f"Signature lines as {'underscore text' if style == 'text' else 'paragraph bottom border' if style == 'pborder' else 'table cell top borders'}."))

    # chrome-print
    variants = [("border", "grid", 1, ["CONTRATANTE"], A4, 3),
                ("hr", "grid", 2, ["CONTRATANTE", "CONTRATADA"], LETTER, 6),
                ("svg", "flex", 3, ["CONTRATANTE", "CONTRATADA", "INTERVENIENTE"], A4, 10),
                ("border", "flex", 2, ["CONTRATANTE", "CONTRATADA", "Testemunha 1", "Testemunha 2"], A4, 14),
                ("text", "grid", 2, ["CEDENTE", "CESSIONÁRIA"], LETTER, 4),
                ("border", "grid", 1, ["DECLARANTE", "Responsável técnico"], LEGAL, 20)]
    for i, (style, layout, cols, roles, page, clauses) in enumerate(variants):
        did = f"chrome-print/termo-{i + 1:02d}"
        rng = rng_for(did)
        signers = parties(rng, roles, companies={"CONTRATADA", "CESSIONÁRIA"})
        blocks = contract(rng, signers, clauses, title=f"TERMO DE ACORDO Nº {rng.randint(100, 999)}/2026") + [date_line(rng, i == 4)]
        blocks.append(sig(list(range(len(signers))), cols=cols, layout=layout, style=style, width=190, gap=34 + 4 * i))
        add(dict(id=did, category="chrome-print", backend="chrome", page=page, font=["Liberation Serif", "Liberation Sans"][i % 2],
                 size=10 + (i % 2), margins=(54 + 8 * i, 54, 60, 50 + 6 * i), signers=signers, blocks=blocks,
                 under=[["name", "doc", "role"], ["role", "name", "doc"], ["name", "role"]][i % 3] if i != 1 else ["name", "doc", "role"],
                 notes=f"Chrome print, {style} lines, {layout} layout with {cols} column(s)."))

    # reportlab
    variants = [("path", 1, ["CONTRATANTE", "CONTRATADA"], A4, 4, "Helvetica"),
                ("rect", 2, ["CONTRATANTE", "CONTRATADA"], LETTER, 9, "Times-Roman"),
                ("dashed", 1, ["COMPRADOR"], A4, 1, "LiberationSans"),
                ("text", 2, ["CONTRATANTE", "CONTRATADA", "Testemunha 1", "Testemunha 2"], A4, 22, "Courier"),
                ("path", 3, ["SÓCIO 1", "SÓCIO 2", "SÓCIO 3"], LETTER, 12, "LiberationSerif"),
                ("rect", 1, ["CONTRATANTE", "CONTRATADA", "Testemunha"], A4, 34, "Helvetica")]
    for i, (style, cols, roles, page, clauses, font) in enumerate(variants):
        did = f"reportlab/instrumento-{i + 1:02d}"
        rng = rng_for(did)
        signers = parties(rng, roles, companies={"CONTRATADA"})
        blocks = contract(rng, signers, clauses, rubric_clause=i in (1, 3, 5))
        if i == 5:
            blocks += extra_clauses(rng, 26)
        blocks.append(date_line(rng, i in (0, 3)))
        blocks.append(sig(list(range(len(signers))), cols=cols, style=style, width=[210, 180, 240, 170, 140, 260][i],
                          gap=[30, 40, 28, 36, 32, 44][i], align="left" if i == 4 else "center", bold_first=i % 2 == 0))
        add(dict(id=did, category="reportlab", backend="reportlab", page=page, font=font, size=[10, 11, 10.5, 9, 10, 11][i],
                 margins=(60 + 5 * i, 56, 70, 60), signers=signers, blocks=blocks, rubrics=i in (1, 3, 5),
                 header="Documento de exemplo – corpus sintético" if i % 2 == 0 else None,
                 notes=f"ReportLab canvas, {style} signature lines." + (" Rubric footer underscores on every page (decoy)." if i in (1, 3, 5) else "")))

    # path-lines: no underscores anywhere
    variants = [("reportlab", "path", 1, ["CONTRATANTE", "CONTRATADA"], A4, 5),
                ("chrome", "border", 2, ["CONTRATANTE", "CONTRATADA"], LETTER, 8),
                ("libreoffice", "pborder", 1, ["DECLARANTE"], A4, 2),
                ("reportlab", "rect", 2, ["LOCADORA", "LOCATÁRIA", "Testemunha 1", "Testemunha 2"], LETTER, 16),
                ("libreoffice", "celltop", 2, ["CONTRATANTE", "CONTRATADA", "ANUENTE"], A4, 11)]
    for i, (backend, style, cols, roles, page, clauses) in enumerate(variants):
        did = f"path-lines/acordo-{i + 1:02d}"
        rng = rng_for(did)
        signers = parties(rng, roles, companies={"CONTRATADA", "LOCADORA"})
        blocks = contract(rng, signers, clauses) + [date_line(rng, False)]
        blocks.append(sig(list(range(len(signers))), cols=cols, style=style, width=200, gap=32))
        add(dict(id=did, category="path-lines", backend=backend, page=page, font={"reportlab": "Helvetica", "chrome": "Liberation Sans", "libreoffice": "Liberation Serif"}[backend],
                 size=10.5, margins=(66, 66, 62, 58), signers=signers, blocks=blocks, under=["name", "doc", "role"],
                 notes="Signature lines are vector paths only; name, CPF/CNPJ and role printed under each line."))

    # text-lines: underscores only
    variants = [("reportlab", 1, ["CONTRATANTE", "CONTRATADA"], A4, 3, "Times-Roman"),
                ("chrome", 2, ["CONTRATANTE", "CONTRATADA", "Testemunha 1", "Testemunha 2"], A4, 9, "Liberation Serif"),
                ("libreoffice", 1, ["DECLARANTE"], LETTER, 1, "Liberation Sans"),
                ("libreoffice", 2, ["PROMITENTE VENDEDOR", "PROMISSÁRIO COMPRADOR"], A4, 13, "Liberation Serif"),
                ("reportlab", 2, ["CONTRATANTE", "CONTRATADA", "Testemunha"], LETTER, 24, "Courier")]
    for i, (backend, cols, roles, page, clauses, font) in enumerate(variants):
        did = f"text-lines/contrato-{i + 1:02d}"
        rng = rng_for(did)
        signers = parties(rng, roles, companies={"CONTRATADA"})
        blocks = contract(rng, signers, clauses) + [date_line(rng, i % 2 == 0)]
        blocks.append(sig(list(range(len(signers))), cols=cols, style="text", width=190, gap=30, align="center"))
        add(dict(id=did, category="text-lines", backend=backend, page=page, font=font, size=10.5, margins=(64, 64, 60, 60),
                 signers=signers, blocks=blocks, upper_names=i % 2 == 1, rubrics=i == 4,
                 notes="Signature lines are underscore text runs only."))

    # two-column
    variants = [("chrome", ["CONTRATANTE", "CONTRATADA"], A4, 12, 2), ("chrome", ["DECLARANTE"], LETTER, 8, 1),
                ("libreoffice", ["CONTRATANTE", "CONTRATADA", "Testemunha 1", "Testemunha 2"], A4, 14, 2),
                ("libreoffice", ["OUTORGANTE", "OUTORGADO"], LETTER, 10, 2),
                ("reportlab", ["CONTRATANTE", "CONTRATADA"], A4, 14, 1)]
    for i, (backend, roles, page, clauses, cols) in enumerate(variants):
        did = f"two-column/edital-{i + 1:02d}"
        rng = rng_for(did)
        signers = parties(rng, roles, companies={"CONTRATADA"})
        body = C.clauses(rng, clauses)
        blocks = [("title", f"TERMO DE COOPERAÇÃO Nº {rng.randint(10, 99)}/2026"), ("p", preamble(signers))]
        two_col = backend == "reportlab"
        if two_col:
            for h, p in body:
                blocks += [("h", h), ("p", p)]
        else:
            blocks.append(("columns", body))
        blocks.append(date_line(rng, i == 1))
        blocks.append(sig(list(range(len(signers))), cols=cols, style={"chrome": "border", "libreoffice": "text" if i == 2 else "pborder", "reportlab": "path"}[backend],
                          width=170 if not two_col else 150, gap=34))
        add(dict(id=did, category="two-column", backend=backend, page=page, font="Liberation Serif" if backend != "reportlab" else "Times-Roman",
                 size=10, margins=(56, 56, 56, 56), signers=signers, blocks=blocks, two_column=two_col,
                 notes="Two-column body." + (" Signature block flows inside a text column." if two_col else " Signature block spans the full width after the columns.")))

    # mid-page
    variants = [("reportlab", ["CONTRATANTE", "CONTRATADA"], A4, 3, 14), ("chrome", ["DECLARANTE"], LETTER, 2, 10),
                ("libreoffice", ["CONTRATANTE", "CONTRATADA"], A4, 9, 22), ("reportlab", ["CONTRATANTE", "CONTRATADA", "Testemunha 1", "Testemunha 2"], LETTER, 4, 30),
                ("chrome", ["LICITANTE"], A4, 1, 18)]
    for i, (backend, roles, page, clauses, annex) in enumerate(variants):
        did = f"mid-page/contrato-anexo-{i + 1:02d}"
        rng = rng_for(did)
        signers = parties(rng, roles, companies={"CONTRATADA", "LICITANTE"})
        blocks = contract(rng, signers, clauses) + [date_line(rng, i == 0)]
        blocks.append(sig(list(range(len(signers))), cols=2 if len(signers) > 1 else 1,
                          style={"reportlab": "path", "chrome": "border", "libreoffice": "text"}[backend], width=180, gap=34))
        blocks += [("space", 18), ("title", "ANEXO I – TERMO DE REFERÊNCIA"), ("p", "Este anexo integra o instrumento para todos os fins.")]
        blocks += extra_clauses(rng, annex)
        add(dict(id=did, category="mid-page", backend=backend, page=page, font={"reportlab": "Helvetica", "chrome": "Liberation Sans", "libreoffice": "Liberation Serif"}[backend],
                 size=10, margins=(60, 60, 60, 60), signers=signers, blocks=blocks,
                 notes="Signature block in the middle of a page, followed by an annex that continues on later pages."))

    # signature-table
    variants = [("reportlab", 3, A4, ["Nome", "CPF", "Assinatura"], 2), ("reportlab", 4, LETTER, ["Nome", "Cargo", "CPF", "Assinatura"], 6),
                ("chrome", 2, A4, ["Nome", "CPF", "Assinatura"], 1), ("chrome", 4, A4, ["Nome", "Função", "CPF", "Assinatura"], 9),
                ("libreoffice", 3, LETTER, ["Nome", "CPF", "Assinatura"], 4)]
    for i, (backend, n, page, header, paras) in enumerate(variants):
        did = f"signature-table/ata-{i + 1:02d}"
        rng = rng_for(did)
        roles = ["Presidente", "Secretário(a)", "Membro", "Membro suplente"][:n]
        signers = parties(rng, roles)
        blocks = [("title", f"ATA DA REUNIÃO ORDINÁRIA Nº {rng.randint(1, 40)}/2026"),
                  ("p", "Aos dias do mês corrente, reuniram-se os membros da comissão para deliberar sobre a pauta abaixo.")]
        for _ in range(paras):
            blocks.append(("p", C.paragraph(rng, 4)))
        blocks.append(("p", "Nada mais havendo a tratar, foi lavrada a presente ata, que vai assinada pelos presentes."))
        widths = [0.38, 0.24, 0.38] if len(header) == 3 else [0.3, 0.18, 0.2, 0.32]
        blocks.append(("sigtable", dict(who=list(range(n)), header=header, widths=widths, row_h=[34, 40, 38, 30, 42][i], shade=i % 2 == 0)))
        add(dict(id=did, category="signature-table", backend=backend, page=page, font={"reportlab": "Helvetica", "chrome": "Liberation Sans", "libreoffice": "Liberation Serif"}[backend],
                 size=10, margins=(54, 54, 60, 60), signers=signers, blocks=blocks, label=[("table", list(range(n)))],
                 th_bg="#e5e5e5" if i == 3 else "#fff",
                 notes="Ruled signature table; expected rect is the empty Assinatura cell of the signer's row; line is the cell's bottom rule."))

    # side-by-side
    variants = [("reportlab", ["CONTRATANTE", "CONTRATADA", "Testemunha 1", "Testemunha 2"], 2, A4, 6),
                ("chrome", ["CONTRATANTE", "CONTRATADA", "INTERVENIENTE ANUENTE"], 3, LANDSCAPE_A4, 4),
                ("libreoffice", ["CONTRATANTE", "CONTRATADA", "Testemunha 1", "Testemunha 2"], 2, LETTER, 10),
                ("chrome", ["CONTRATANTE", "CONTRATADA", "Testemunha 1", "Testemunha 2"], 2, A4, 2),
                ("reportlab", ["CONTRATANTE", "CONTRATADA", "Testemunha 1", "Testemunha 2", "Testemunha 3", "Testemunha 4"], 3, LETTER, 3)]
    for i, (backend, roles, cols, page, clauses) in enumerate(variants):
        did = f"side-by-side/contrato-{i + 1:02d}"
        rng = rng_for(did)
        signers = parties(rng, roles, companies={"CONTRATADA"})
        blocks = contract(rng, signers, clauses) + [date_line(rng, i % 2 == 1)]
        main = [k for k, r in enumerate(roles) if not r.startswith("Testemunha")]
        wit = [k for k, r in enumerate(roles) if r.startswith("Testemunha")]
        style = {"reportlab": "path", "chrome": "border", "libreoffice": "celltop"}[backend]
        blocks.append(sig(main, cols=min(cols, len(main)), style=style, width=170, gap=34))
        if wit:
            blocks.append(("h", "TESTEMUNHAS:"))
            blocks.append(sig(wit, cols=cols, style=style, width=150, gap=30))
        add(dict(id=did, category="side-by-side", backend=backend, page=page, font="Liberation Sans" if backend != "reportlab" else "Helvetica",
                 size=9.5, margins=(50, 50, 56, 56), signers=signers, blocks=blocks,
                 under=[["role", "name", "doc"], ["name", "doc", "role"]][i % 2],
                 notes="Signature columns side by side (parties, then witnesses)."))

    build_br_roles(add)
    build_rotated(add)
    build_sig_fields(add)
    build_no_anchor(add)
    build_scans(add)
    return corpus.docs


def build_br_roles(add):
    # Ata de sessão pública de pregão
    for i, (backend, page) in enumerate([("reportlab", A4), ("chrome", A4), ("libreoffice", LETTER)]):
        did = f"br-roles/ata-pregao-{i + 1:02d}"
        rng = rng_for(did)
        used = set()
        signers = [person(rng, used, "Pregoeiro(a)"), person(rng, used, "Equipe de apoio"), person(rng, used, "Equipe de apoio")]
        lic = company(rng, used, "Representante legal")
        lic["name"] = lic["rep"].split(": ", 1)[1]
        signers.append(lic)
        agency = rng.choice(C.AGENCIES)
        city, uf = C.city(rng)
        blocks = [("title", f"ATA DA SESSÃO PÚBLICA – PREGÃO ELETRÔNICO Nº {rng.randint(10, 90)}/2026"), ("center", agency),
                  ("p", f"Às nove horas do dia designado, reuniram-se o(a) Pregoeiro(a) {signers[0]['name']} e a Equipe de apoio, "
                        f"para a sessão pública referente à {rng.choice(C.OBJECTS)}.")]
        for _ in range(4 + 4 * i):
            blocks.append(("p", C.paragraph(rng, 3)))
        blocks.append(("p", f"Local e data: {city}/{uf}, ____ de ______________ de 2026."))
        blocks.append(sig([0], cols=1, style={"reportlab": "path", "chrome": "border", "libreoffice": "pborder"}[backend], width=220, gap=36))
        blocks.append(sig([1, 2], cols=2, style={"reportlab": "path", "chrome": "border", "libreoffice": "celltop"}[backend], width=180, gap=36))
        blocks.append(("p", "Licitante vencedor:"))
        blocks.append(sig([3], cols=1, style={"reportlab": "text", "chrome": "text", "libreoffice": "text"}[backend], width=220, gap=30))
        add(dict(id=did, category="br-roles", backend=backend, page=page, font="Liberation Serif" if backend != "reportlab" else "Times-Roman",
                 size=10.5, margins=(62, 62, 60, 60), signers=signers, blocks=blocks, under=["name", "role", "doc"],
                 reveal=["roles", "names_roles", "mixed"][i],
                 notes="Pregoeiro(a), two Equipe de apoio members and the bidder's Representante legal; 'Local e data' underscore line is a decoy."))
    # Contract with role labels above names and date decoy line
    for i, (backend, page) in enumerate([("reportlab", LETTER), ("chrome", A4), ("libreoffice", A4)]):
        did = f"br-roles/contrato-papeis-{i + 1:02d}"
        rng = rng_for(did)
        signers = parties(rng, ["CONTRATANTE", "CONTRATADA", "Testemunha 1", "Testemunha 2"], companies={"CONTRATADA"})
        city, uf = C.city(rng)
        blocks = contract(rng, signers, 4 + 5 * i)
        blocks.append(("p", f"{city}, ___ de ________ de 2026."))
        blocks.append(("p", "Local e data: ________________________________"))
        style = {"reportlab": "text", "chrome": "border", "libreoffice": "text"}[backend]
        blocks.append(sig([0, 1], cols=2, style=style, width=180, gap=40))
        blocks.append(sig([2, 3], cols=2, style=style, width=160, gap=36))
        add(dict(id=did, category="br-roles", backend=backend, page=page, font="Liberation Sans" if backend != "reportlab" else "Helvetica",
                 size=10, margins=(60, 60, 60, 60), signers=signers, blocks=blocks, under=["role", "name", "doc"],
                 reveal=["roles", "cpf", "full"][i],
                 notes="Roles printed above the names under each line; standalone 'Local e data' underscore lines must not be chosen."))


def build_rotated(add):
    def qpdf_rot(spec):
        def run(doc, pdf, labels, work):
            post.qpdf_rotate(pdf, spec)
            return labels
        return run

    def sideways(rotate):
        def run(doc, pdf, labels, work):
            matrices = post.sideways(pdf, rotate, set(range(64)))
            for lab in labels:
                m = matrices[lab["page"]]
                lab["line"] = post.map_box(m, lab["line"])
                lab["rect"] = post.map_box(m, lab["rect"])
            return labels
        return run

    variants = [("reportlab", A4, 8, [qpdf_rot("+90:2")], "Page 2 (signature page) carries /Rotate 90; content is upright in user space."),
                ("chrome", LETTER, 6, [qpdf_rot("180")], "Every page carries /Rotate 180."),
                ("reportlab", LANDSCAPE_A4, 5, [], "Landscape A4 MediaBox (no /Rotate)."),
                ("reportlab", LANDSCAPE_LETTER, 3, [sideways(90)], "Portrait MediaBox with /Rotate 90; content drawn sideways so it reads upright when displayed (scanner-style). Lines are vertical in user space."),
                ("libreoffice", LANDSCAPE_A4, 4, [sideways(270)], "Portrait MediaBox with /Rotate 270; content upright on display. Lines are vertical in user space."),
                ("libreoffice", LETTER, 12, [qpdf_rot("270")], "Every page carries /Rotate 270; content upright in user space.")]
    for i, (backend, page, clauses, posts, note) in enumerate(variants):
        did = f"rotated/documento-{i + 1:02d}"
        rng = rng_for(did)
        signers = parties(rng, ["CONTRATANTE", "CONTRATADA", "Testemunha"][: 1 + i % 3], companies={"CONTRATADA"})
        blocks = contract(rng, signers, clauses) + [date_line(rng, i % 2 == 0)]
        if i == 0:
            blocks = blocks[:6] + [("pagebreak",)] + blocks[6:]
        blocks.append(sig(list(range(len(signers))), cols=2 if len(signers) > 1 else 1,
                          style={"reportlab": "path", "chrome": "border", "libreoffice": "pborder" if i == 4 else "text"}[backend], width=180, gap=34))
        add(dict(id=did, category="rotated", backend=backend, page=page, font="Liberation Sans" if backend != "reportlab" else "Helvetica",
                 size=10, margins=(60, 60, 60, 60), signers=signers, blocks=blocks, post=posts, notes=note))


def field_rect(lab, height=42):
    x0, _, x1, top = lab["line"]
    top_limit = lab["rect"][3]
    return [x0, top + 1, x1, min(top + 1 + height, top_limit)]


def build_sig_fields(add):
    def fields_over_lines(names, sig_flags=None, skip=()):
        def run(doc, pdf, labels, work):
            fields = []
            for idx, lab in enumerate(labels):
                if idx in skip:
                    continue
                rect = [round(v, 2) for v in field_rect(lab)]
                fields.append({"page": lab["page"], "name": names[idx], "rect": rect})
                lab["rect"], lab["field"] = rect, names[idx]
            post.add_sig_fields(pdf, fields, sig_flags)
            return labels
        return run

    def fields_in_cells(names):
        def run(doc, pdf, labels, work):
            fields = []
            for idx, lab in enumerate(labels):
                rect = [round(lab["rect"][0] + 1, 2), round(lab["rect"][1] + 1, 2), round(lab["rect"][2] - 1, 2), round(lab["rect"][3] - 1, 2)]
                fields.append({"page": lab["page"], "name": names[idx], "rect": rect, "tooltip": "Assinatura digital"})
                lab["rect"], lab["field"] = rect, names[idx]
            post.add_sig_fields(pdf, fields, 1)
            return labels
        return run

    # 1: reportlab, fields over both lines, decoy date line + rubric footer
    did = "sig-fields/contrato-campos-01"
    rng = rng_for(did)
    signers = parties(rng, ["CONTRATANTE", "CONTRATADA"], companies={"CONTRATADA"})
    blocks = contract(rng, signers, 7, rubric_clause=True) + [date_line(rng, True)]
    blocks.append(sig([0, 1], cols=1, style="path", width=230, gap=40))
    add(dict(id=did, category="sig-fields", backend="reportlab", page=A4, font="Helvetica", size=10.5, signers=signers, blocks=blocks,
             rubrics=True, post=[fields_over_lines(["Assinatura_Contratante", "Assinatura_Contratada"])],
             notes="Empty /Sig fields over both signature lines; date underscores and rubric footer are decoys."))

    # 2: chrome table, fields in cells
    did = "sig-fields/lista-campos-02"
    rng = rng_for(did)
    signers = parties(rng, ["Coordenador(a)", "Relator(a)", "Membro"])
    blocks = [("title", "LISTA DE PRESENÇA E APROVAÇÃO"), ("p", C.paragraph(rng, 4)), ("p", C.paragraph(rng, 3)),
              ("sigtable", dict(who=[0, 1, 2], header=["Nome", "CPF", "Assinatura"], row_h=40))]
    add(dict(id=did, category="sig-fields", backend="chrome", page=LETTER, font="Liberation Sans", size=10, signers=signers, blocks=blocks,
             label=[("table", [0, 1, 2])], post=[fields_in_cells(["sig_coord", "sig_relator", "sig_membro"])],
             notes="Empty /Sig fields inside the Assinatura cells of a ruled table (SigFlags 1)."))

    # 3: docx, fields for the parties only; witness keeps a plain line
    did = "sig-fields/contrato-campos-03"
    rng = rng_for(did)
    signers = parties(rng, ["CONTRATANTE", "CONTRATADA", "Testemunha"], companies={"CONTRATADA"})
    blocks = contract(rng, signers, 9) + [date_line(rng, True)]
    blocks.append(sig([0, 1], cols=2, style="celltop", width=200, gap=40))
    blocks.append(sig([2], cols=1, style="text", width=200, gap=34))
    add(dict(id=did, category="sig-fields", backend="libreoffice", page=A4, font="Liberation Serif", size=11, signers=signers, blocks=blocks,
             post=[fields_over_lines(["ContratanteSig", "ContratadaSig", None], skip={2})],
             notes="Fields for CONTRATANTE and CONTRATADA only; the witness has no field, so its expectation is the underscore line."))

    # 4 + 5: hand-written PDFs
    for n, (w, h) in enumerate([A4, LETTER], start=4):
        did = f"sig-fields/manual-{n:02d}"
        rng = rng_for(did)
        signers = parties(rng, ["DECLARANTE", "TESTEMUNHA"] if n == 4 else ["EMITENTE"])
        y = h - 90
        texts = [(72, y, 14, "DECLARAÇÃO DE RECEBIMENTO" if n == 4 else "RECIBO DE QUITAÇÃO")]
        y -= 30
        for sentence in C.paragraph(rng, 3).split(". "):
            for chunk in [sentence[k:k + 85] for k in range(0, len(sentence), 85)]:
                texts.append((72, y, 10, chunk))
                y -= 14
        city, uf = C.city(rng)
        texts.append((72, y - 10, 10, f"{city}/{uf}, ____ de ______________ de 2026."))
        y -= 90
        lines, fields = [], []
        for k, s in enumerate(signers):
            x0 = 72 + k * 250
            lines.append((x0, y, x0 + 210, 0.7))
            texts += [(x0, y - 13, 9, s["name"]), (x0, y - 25, 9, f"CPF {s['masked']}"), (x0, y - 37, 9, s["role"])]
            fields.append({"name": f"signature{k + 1}", "rect": [x0, y + 2, x0 + 210, y + 46]})
        texts.append((72, 90, 9, "Visto do setor: ____________________"))
        doc = dict(id=did, category="sig-fields", backend="handwritten", page=(w, h), signers=signers, blocks=[], under=["name", "doc", "role"],
                   handwritten=dict(texts=texts, lines=lines, fields=fields), label=[("fields", list(range(len(signers))))],
                   notes="Hand-written PDF objects (no generator library): Helvetica text, stroked lines and empty /Sig widgets with empty appearance streams; 'Visto' underscore line is a decoy.")
        add(doc)

    # 6: reportlab, field away from any line + decoy line for a non-signer
    did = "sig-fields/termo-campo-06"
    rng = rng_for(did)
    used = set()
    signers = [person(rng, used, "RESPONSÁVEL")]
    decoy = person(rng, used, "Gestor do contrato (não assina digitalmente)")
    blocks = contract(rng, signers + [decoy], 3, title="TERMO DE RECEBIMENTO DEFINITIVO")
    blocks.append(date_line(rng, False))
    blocks.append(sig([0, 1], cols=2, style="path", width=180, gap=36))
    blocks.append(("space", 30))
    blocks.append(("p", "Assinatura digital do responsável (campo reservado):"))
    add(dict(id=did, category="sig-fields", backend="reportlab", page=LETTER, font="Times-Roman", size=11,
             signers=signers + [decoy], blocks=blocks, label=[("lines", [0, 1])], reveal="names",
             post=[reserved_box_field("CampoAssinaturaResponsavel")],
             notes="The only signer owns an empty /Sig field placed in a reserved box below the visible lines; both drawn lines are decoys."))


def reserved_box_field(name):
    def run(doc, pdf, labels, work):
        pages = measure.text_pages(pdf)
        pi = len(pages) - 1
        page = pages[pi]
        hits = measure.find_anchor(page, "Assinatura digital do responsável (campo reservado):")
        box = hits[-1]
        top = page["height"] - box["bottom"] - 8
        rect = [round(box["x0"], 2), round(top - 60, 2), round(box["x0"] + 220, 2), round(top, 2)]
        post.add_sig_fields(pdf, [{"page": pi, "name": name, "rect": rect}], None)
        doc["signers"] = doc["signers"][:1]
        return [{"page": pi, "rect": rect, "field": name}]
    return run


def build_no_anchor(add):
    variants = [("reportlab", A4, 2, "DECLARAÇÃO DE INEXISTÊNCIA DE FATO IMPEDITIVO"),
                ("chrome", LETTER, 5, "DECLARAÇÃO DE ENQUADRAMENTO COMO ME/EPP"),
                ("libreoffice", A4, 9, "PROCURAÇÃO"),
                ("reportlab", LETTER, 14, "RELATÓRIO TÉCNICO DE VISTORIA"),
                ("chrome", A4, 3, "CARTA DE APRESENTAÇÃO DE PROPOSTA"),
                ("libreoffice", LETTER, 1, "DECLARAÇÃO DE CIÊNCIA")]
    for i, (backend, page, paras, title) in enumerate(variants):
        did = f"no-anchor/declaracao-{i + 1:02d}"
        rng = rng_for(did)
        signers = parties(rng, ["DECLARANTE"] if i % 2 == 0 else ["Representante legal"])
        blocks = [("title", title), ("p", f"{signers[0]['name']}, inscrito(a) no CPF sob o nº {signers[0]['masked']}, declara, para os devidos fins, o que segue.")]
        for _ in range(paras):
            blocks.append(("p", C.paragraph(rng, 4)))
        blocks.append(date_line(rng, False))
        add(dict(id=did, category="no-anchor", backend=backend, page=page, font="Liberation Serif" if backend != "reportlab" else "Times-Roman",
                 size=11, margins=(72, 72, 72, 72), signers=signers, blocks=blocks, label=[("blank", [0])], reveal="names",
                 notes="No signature line at all; expected rect is the blank area after the last text on the last page (between body margins)."))


def build_scans(add):
    full = [("reportlab", A4, 1, "DECLARAÇÃO DE RESIDÊNCIA", True), ("chrome", LETTER, 2, "TERMO DE COMPROMISSO", False),
            ("reportlab", A4, 2, "CONTRATO DE LOCAÇÃO", False), ("libreoffice", A4, 3, "ATA DE ASSEMBLEIA", False),
            ("reportlab", LETTER, 1, "DECLARAÇÃO DE HIPOSSUFICIÊNCIA", True)]
    for i, (backend, page, pages, title, blank_end) in enumerate(full):
        did = f"scanned/digitalizado-{i + 1:02d}"
        rng = rng_for(did)
        signers = parties(rng, ["DECLARANTE"] if blank_end else ["CONTRATANTE", "CONTRATADA"])
        blocks = [("title", title), ("p", preamble(signers))]
        for _ in range(2 if blank_end else 6 * pages):
            blocks.append(("p", C.paragraph(rng, 4)))
        if not blank_end:
            blocks.append(date_line(rng, True))
            blocks.append(sig([0, 1], cols=2, style="path" if backend == "reportlab" else "text", width=180, gap=30))
            blocks += extra_clauses(rng, 4)
        add(dict(id=did, category="scanned", backend=backend, page=page, font="Times-Roman" if backend == "reportlab" else "Liberation Serif",
                 size=11, signers=signers, blocks=blocks, label=[], scan=dict(kind="full", dpi=[90, 80, 100, 85, 75][i]),
                 expectWarning=True, reveal="names",
                 notes="Image-only scan covering every full page (noise + skew, no text layer): no geometry for placement."
                       + (" The page visibly ends with blank space, but it is part of the raster." if blank_end else " Signature lines exist only as pixels.")))
    partial = [("reportlab", A4, 1, 1), ("chrome", LETTER, 1, 3), ("libreoffice", A4, 4, 1), ("reportlab", LETTER, 6, 4)]
    for i, (backend, page, paras, strips) in enumerate(partial):
        did = f"scanned/recorte-{i + 1:02d}"
        rng = rng_for(did)
        signers = parties(rng, ["DECLARANTE"])
        blocks = [("title", "DECLARAÇÃO"), ("p", preamble(signers))]
        for _ in range(paras):
            blocks.append(("p", C.paragraph(rng, 4)))
        blocks.append(date_line(rng, False))
        add(dict(id=did, category="scanned", backend=backend, page=page, font="Times-Roman" if backend == "reportlab" else "Liberation Sans",
                 size=11, signers=signers, blocks=blocks, no_footer=True, label=[], scan=dict(kind="partial", dpi=[90, 80, 100, 85][i], strips=strips),
                 reveal="names",
                 notes=f"Image-only page(s); the last page holds the scanned content band as {strips} image strip(s) on a white page, so the blank area below the images is found by geometry."))
    for i, (backend, page) in enumerate([("reportlab", A4), ("chrome", LETTER), ("libreoffice", A4)]):
        did = f"mixed/contrato-anexo-digitalizado-{i + 1:02d}"
        rng = rng_for(did)
        signers = parties(rng, ["CONTRATANTE", "CONTRATADA"], companies={"CONTRATADA"})
        blocks = contract(rng, signers, 5 + 6 * i) + [date_line(rng, i == 1)]
        blocks.append(sig([0, 1], cols=2, style={"reportlab": "path", "chrome": "border", "libreoffice": "text"}[backend], width=180, gap=34))
        add(dict(id=did, category="mixed", backend=backend, page=page, font="Helvetica" if backend == "reportlab" else "Liberation Serif",
                 size=10.5, signers=signers, blocks=blocks, scan=dict(kind="annex", dpi=80),
                 notes="Digital contract pages followed by a scanned (image-only) annex page; signatures belong on the digital signature lines."))


def annex_doc(doc_id, page):
    rng = rng_for(doc_id + ":annex")
    blocks = [("title", "ANEXO – PLANILHA DE QUANTITATIVOS (CÓPIA DIGITALIZADA)")]
    for _ in range(9):
        blocks.append(("p", C.paragraph(rng, 4)))
    return dict(id=doc_id.replace("/", "_") + "-annex", page=page, margins=(60, 60, 60, 60), font="Courier", size=10, blocks=blocks, signers=[])


def render(doc, out_pdf, work):
    backend = doc["backend"]
    if backend == "reportlab":
        render_reportlab.render(doc, out_pdf)
    elif backend == "chrome":
        render_html.render(doc, out_pdf, work)
    elif backend == "libreoffice":
        render_docx.render(doc, out_pdf, work)
    elif backend == "handwritten":
        hw = doc["handwritten"]
        post.handwritten_pdf(out_pdf, *doc["page"], hw["texts"], hw["lines"], hw["fields"])
    else:
        raise ValueError(backend)


def page_sizes(pdf):
    from pypdf import PdfReader
    return [(float(p.mediabox.width), float(p.mediabox.height)) for p in PdfReader(pdf).pages]


def label(doc, pdf):
    results = {}
    for kind, who in doc["label"]:
        anchors = [model.anchor(doc, i) for i in who]
        if kind == "lines":
            found = measure.label_lines(pdf, anchors)
        elif kind == "table":
            found = measure.label_table(pdf, anchors)
        elif kind == "fields":
            found = []
            for i in who:
                field = doc["handwritten"]["fields"][i]
                found.append({"page": 0, "line": [round(v, 2) for v in measure.label_lines(pdf, [model.anchor(doc, i)])[0]["line"]],
                              "rect": field["rect"], "field": field["name"]})
        elif kind == "blank":
            rect, pi = measure.blank_after_text(pdf, doc["margins"][3])
            if rect is None:
                doc["expectWarning"] = True
                doc["notes"] = "No signature line and the last page is filled down to the bottom margin: no confident placement."
                continue
            found = [{"page": pi, "rect": rect}] * len(who)
        for i, lab in zip(who, found):
            results[i] = dict(lab)
    return [results[i] for i in sorted(results)]


def build_one(doc, work):
    out_pdf = os.path.join(OUT, doc["id"] + ".pdf")
    os.makedirs(os.path.dirname(out_pdf), exist_ok=True)
    tmp_pdf = os.path.join(work, doc["id"].replace("/", "_") + ".pdf")
    render(doc, tmp_pdf, work)
    labels = label(doc, tmp_pdf)
    scan = doc.get("scan")
    source = {"reportlab": "reportlab", "chrome": "chrome", "libreoffice": "libreoffice", "handwritten": "handwritten"}[doc["backend"]]
    rng = rng_for(doc["id"] + ":scan")
    if scan and scan["kind"] == "full":
        post.scan_full(tmp_pdf, out_pdf, page_sizes(tmp_pdf), scan["dpi"], rng, work)
        labels, source = [], "scan"
    elif scan and scan["kind"] == "partial":
        post.scan_partial(tmp_pdf, out_pdf, page_sizes(tmp_pdf), scan["dpi"], rng, work, strips=scan["strips"])
        pi, rect = measure.blank_after_images(out_pdf, doc["margins"][3])
        labels, source = [{"page": pi, "rect": rect}], "scan"
    elif scan and scan["kind"] == "annex":
        annex = annex_doc(doc["id"], doc["page"])
        annex_pdf = os.path.join(work, annex["id"] + ".pdf")
        render_reportlab.render(annex, annex_pdf)
        post.append_scanned(tmp_pdf, annex_pdf, out_pdf, page_sizes(annex_pdf), scan["dpi"], rng, work)
    else:
        shutil.copyfile(tmp_pdf, out_pdf)
    for fn in doc.get("post", []):
        labels = fn(doc, out_pdf, labels, work)
    post.compact(out_pdf)
    rng = rng_for(doc["id"] + ":reveal")
    signers, position = reveal(doc, doc["reveal"], rng)
    expected = []
    for idx, lab in enumerate(labels):
        entry = {"signer": position[idx], "page": lab["page"]}
        if lab.get("line"):
            entry["line"] = lab["line"]
        entry["rect"] = lab["rect"]
        if lab.get("field"):
            entry["field"] = lab["field"]
        expected.append(entry)
    expected.sort(key=lambda e: e["signer"])
    item = {"file": doc["id"] + ".pdf", "category": doc["category"], "source": source, "signers": signers,
            "expected": expected, "rubrics": bool(doc.get("rubrics"))}
    if doc.get("expectWarning"):
        item["expectWarning"] = True
    if doc.get("notes"):
        item["notes"] = doc["notes"] + ("" if doc["reveal"] != "none" else " Signers carry no identifying data: expected order is document order.")
    return item


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--only", help="substring filter on document ids")
    args = parser.parse_args()
    os.makedirs(WORK, exist_ok=True)
    docs = build_specs()
    if args.only:
        docs = [d for d in docs if args.only in d["id"]]
    else:
        for name in os.listdir(OUT) if os.path.isdir(OUT) else []:
            path = os.path.join(OUT, name)
            if os.path.isdir(path):
                shutil.rmtree(path)
    manifest_path = os.path.join(OUT, "manifest.json")
    previous = {}
    if args.only and os.path.exists(manifest_path):
        previous = {m["file"]: m for m in json.load(open(manifest_path, encoding="utf-8"))}
    for doc in docs:
        item = build_one(doc, WORK)
        previous[item["file"]] = item
        print(f"{item['file']}: {len(item['expected'])} expected", file=sys.stderr)
    order = [d["id"] + ".pdf" for d in build_specs()]
    items = [previous[f] for f in order if f in previous]
    with open(manifest_path, "w", encoding="utf-8") as f:
        json.dump(items, f, ensure_ascii=False, indent=1)
        f.write("\n")


if __name__ == "__main__":
    main()
