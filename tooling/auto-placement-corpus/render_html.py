import html
import os
import subprocess

from model import printed_lines

CHROME = "/usr/bin/google-chrome-stable"


def _sig_cell(doc, idx, spec):
    style = spec.get("style", "border")
    width = spec.get("width", 220)
    lines = "".join(f"<div class='sl'>{html.escape(t)}</div>" for t in printed_lines(doc, idx, spec))
    if style == "border":
        line = f"<div class='rule' style='width:{width}pt'></div>"
    elif style == "hr":
        line = f"<hr style='width:{width}pt'>"
    elif style == "text":
        count = spec.get("underscores") or int(width / (0.56 * doc.get("size", 10.5)))
        line = f"<div class='under'>{'_' * count}</div>"
    elif style == "svg":
        line = (f"<svg width='{width}pt' height='4pt' viewBox='0 0 {width} 4' style='display:block;margin:0 auto'>"
                f"<line x1='0' y1='2' x2='{width}' y2='2' stroke='#000' stroke-width='0.8'/></svg>")
    else:
        raise ValueError(style)
    return f"<div class='sig'>{line}{lines}</div>"


def _sig_block(doc, spec):
    cols = spec.get("cols", 1)
    layout = spec.get("layout", "grid")
    cells = "".join(_sig_cell(doc, i, spec) for i in spec["who"])
    gap = spec.get("gap", 40)
    if layout == "flex":
        return f"<div class='sigs flex' style='padding-top:{gap}pt'>{cells}</div>"
    return f"<div class='sigs' style='grid-template-columns:repeat({cols},1fr);padding-top:{gap}pt'>{cells}</div>"


def _table(doc, spec):
    header = spec.get("header", ["Nome", "CPF", "Assinatura"])
    head = "".join(f"<th>{html.escape(h)}</th>" for h in header)
    rows = []
    for idx in spec["who"]:
        s = doc["signers"][idx]
        values = {"Nome": s["name"], "CPF": s["masked"], "CPF/CNPJ": s["masked"], "Cargo": s.get("role", ""), "Função": s.get("role", ""), "Assinatura": ""}
        rows.append("<tr>" + "".join(f"<td>{html.escape(values[h])}</td>" for h in header) + "</tr>")
    return f"<table class='st' style='--rowh:{spec.get('row_h', 38)}pt'><thead><tr>{head}</tr></thead><tbody>{''.join(rows)}</tbody></table>"


def build_html(doc):
    w, h = doc["page"]
    ml, mr, mt, mb = doc["margins"]
    size = doc.get("size", 10.5)
    parts = []
    for block in doc["blocks"]:
        kind = block[0]
        if kind == "title":
            parts.append(f"<h1>{html.escape(block[1])}</h1>")
        elif kind == "h":
            parts.append(f"<h2>{html.escape(block[1])}</h2>")
        elif kind == "p":
            parts.append(f"<p>{html.escape(block[1])}</p>")
        elif kind == "center":
            parts.append(f"<p class='c'>{html.escape(block[1])}</p>")
        elif kind == "right":
            parts.append(f"<p class='r'>{html.escape(block[1])}</p>")
        elif kind == "space":
            parts.append(f"<div style='height:{block[1]}pt'></div>")
        elif kind == "pagebreak":
            parts.append("<div class='pb'></div>")
        elif kind == "columns":
            inner = "".join(f"<h2>{html.escape(t)}</h2><p>{html.escape(p)}</p>" for t, p in block[1])
            parts.append(f"<div class='cols'>{inner}</div>")
        elif kind == "sig":
            parts.append(_sig_block(doc, block[1]))
        elif kind == "sigtable":
            parts.append(_table(doc, block[1]))
    css = f"""
@page {{ size: {w}pt {h}pt; margin: {mt}pt {mr}pt {mb}pt {ml}pt; }}
html, body {{ margin:0; padding:0; background:#fff; color:#000; }}
body {{ font-family: '{doc.get('font', 'Liberation Serif')}'; font-size:{size}pt; line-height:1.4; }}
h1 {{ font-size:{size + 3}pt; text-align:center; margin:0 0 10pt; }}
h2 {{ font-size:{size}pt; margin:8pt 0 3pt; }}
p {{ margin:0 0 6pt; text-align:justify; }}
p.c {{ text-align:center; }} p.r {{ text-align:right; }}
.pb {{ break-after:page; }}
.cols {{ column-count:2; column-gap:20pt; }}
.sigs {{ display:grid; column-gap:16pt; row-gap:{doc.get('row_gap', 30)}pt; break-inside:avoid; }}
.sigs.flex {{ display:flex; justify-content:space-around; flex-wrap:wrap; }}
.sig {{ text-align:center; break-inside:avoid; }}
.sig .rule {{ border-top:{doc.get('rule', '0.8pt solid #000')}; margin:0 auto 3pt; }}
.sig hr {{ border:0; border-top:0.7pt solid #000; margin:0 auto 3pt; }}
.sig .under {{ white-space:nowrap; overflow:hidden; }}
.sl {{ line-height:1.25; }}
table.st {{ width:100%; border-collapse:collapse; margin:8pt 0; break-inside:avoid; }}
table.st th, table.st td {{ border:0.75pt solid #000; padding:2pt 4pt; text-align:left; font-size:{size - 1}pt; }}
table.st td {{ height:var(--rowh); }}
table.st th {{ background:{doc.get('th_bg', '#fff')}; }}
"""
    return f"<!doctype html><html lang='pt-BR'><head><meta charset='utf-8'><title>{html.escape(doc.get('title_meta', 'Documento'))}</title><style>{css}</style></head><body>{''.join(parts)}</body></html>"


def render(doc, out_path, work_dir):
    src = os.path.join(work_dir, doc["id"].replace("/", "_") + ".html")
    with open(src, "w", encoding="utf-8") as f:
        f.write(build_html(doc))
    profile = os.path.join(work_dir, "chrome-profile")
    subprocess.run([CHROME, "--headless", "--disable-gpu", "--no-sandbox", f"--user-data-dir={profile}",
                    "--no-pdf-header-footer", "--generate-pdf-document-outline=false",
                    f"--print-to-pdf={os.path.abspath(out_path)}", "file://" + os.path.abspath(src)],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
