A4 = (595.28, 841.89)
LETTER = (612.0, 792.0)
LEGAL = (612.0, 1008.0)


def doc_text(doc, signer):
    fmt = doc.get("doc_fmt", "{kind}: {masked}")
    return fmt.format(kind=signer["kind"], masked=signer["masked"], raw=signer["raw"])


def printed_lines(doc, idx, spec=None):
    signer = doc["signers"][idx]
    under = signer.get("under") or (spec or {}).get("under") or doc.get("under", ["name", "doc", "role"])
    out = []
    for key in under:
        if key == "name":
            out.append(signer["name"].upper() if doc.get("upper_names") else signer["name"])
        elif key == "doc" and signer.get("masked"):
            out.append(doc_text(doc, signer))
        elif key == "role" and signer.get("role"):
            out.append(signer["role"])
        elif key == "rep" and signer.get("rep"):
            out.append(signer["rep"])
    return out


def anchor(doc, idx):
    return printed_lines(doc, idx)[0] if not doc["signers"][idx].get("anchor") else doc["signers"][idx]["anchor"]
