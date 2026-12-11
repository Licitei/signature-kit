#!/usr/bin/env python3
"""Synthetic Brazilian procurement/contract scanned document generator for SignSpotter.

Generates 512x512 RGB PNGs with exact normalized JSON and YOLO bounding-box labels for:
  0: signature_slot     (empty lines, boxes, table cells, multi-signer blocks)
  1: existing_signature (synthetic handwritten cursive ink + ICP-Brasil digital badges)
  2: rubric_zone        (corner / margin initials zones)
  3: stamp_obstacle     (rubber cartório / protocol stamps)
and 4-way page_orientation labels (0, 90, 180, 270 degrees).

Requires only Pillow and NumPy.
"""

from __future__ import annotations

import argparse
import io
import json
import math
import random
from pathlib import Path
from typing import Dict, List, Sequence, Tuple

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

from model_spec import DETECTION_CLASSES, INPUT_SIZE, ORIENTATION_DEGREES

FIRST_NAMES = [
    "Maria", "Ana", "Juliana", "Fernanda", "Patrícia", "Luciana", "Camila", "Helena",
    "João", "Pedro", "Lucas", "Rafael", "Gustavo", "Thiago", "Marcelo", "Rodrigo",
]
LAST_NAMES = [
    "Souza", "Oliveira", "Pereira", "Lima", "Carvalho", "Ferreira", "Rodrigues",
    "Almeida", "Nascimento", "Araújo", "Ribeiro", "Martins", "Rocha", "Barbosa",
]
COMPANIES = [
    "Alfa Engenharia Ltda.", "Ipê Tecnologia S.A.", "Araucária Serviços Ltda.",
    "Horizonte Consultoria EPP", "Vértice Informática Ltda.", "Cerrado Construções S.A.",
]
AGENCIES = [
    "PREFEITURA MUNICIPAL DE NOVA ESPERANÇA DO SUL",
    "SECRETARIA DE ESTADO DA ADMINISTRAÇÃO",
    "CONSÓRCIO INTERMUNICIPAL DO VALE",
    "CÂMARA MUNICIPAL DE SANTA AURORA",
]
ROLES = [
    "CONTRATANTE", "CONTRATADA", "TESTEMUNHA 1", "TESTEMUNHA 2",
    "PREGOEIRO", "FISCAL DO CONTRATO", "REPRESENTANTE LEGAL", "GESTOR",
]
CLAUSE_LINES = [
    "CLÁUSULA PRIMEIRA - DO OBJETO: Prestação de serviços técnicos especializados.",
    "CLÁUSULA SEGUNDA - DA VIGÊNCIA: O presente instrumento vigorará por 12 meses.",
    "CLÁUSULA TERCEIRA - DO PAGAMENTO: Efetuado em até 30 dias após atesto fiscal.",
    "CLÁUSULA QUARTA - DA FISCALIZAÇÃO: Exercida por servidor formalmente designado.",
    "CLÁUSULA QUINTA - DAS SANÇÕES: Aplicam-se as penalidades da Lei nº 14.133/2021.",
    "E, por estarem assim justas e contratadas, assinam o presente em duas vias.",
]

CLASS_TO_ID: Dict[str, int] = {name: idx for idx, name in enumerate(DETECTION_CLASSES)}


def _load_font(size: int, bold: bool = False) -> ImageFont.ImageFont:
    candidates = (
        [
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
            "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
            "/usr/share/fonts/liberation/LiberationSans-Bold.ttf",
        ]
        if bold
        else [
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            "/usr/share/fonts/TTF/DejaVuSans.ttf",
            "/usr/share/fonts/liberation/LiberationSans-Regular.ttf",
        ]
    )
    for path in candidates:
        if Path(path).exists():
            return ImageFont.truetype(path, size=size)
    return ImageFont.load_default()


def _random_cpf(rng: random.Random) -> str:
    d = [rng.randint(0, 9) for _ in range(11)]
    return f"{d[0]}{d[1]}{d[2]}.{d[3]}{d[4]}{d[5]}.{d[6]}{d[7]}{d[8]}-{d[9]}{d[10]}"


def _random_person(rng: random.Random) -> str:
    return f"{rng.choice(FIRST_NAMES)} {rng.choice(LAST_NAMES)} {rng.choice(LAST_NAMES)}"


def _clamp_box(box: Sequence[float]) -> List[float]:
    x0 = max(0.0, min(1.0, float(box[0])))
    y0 = max(0.0, min(1.0, float(box[1])))
    x1 = max(0.0, min(1.0, float(box[2])))
    y1 = max(0.0, min(1.0, float(box[3])))
    return [min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1)]


def _rotate_box_90_cw(box: Sequence[float], turns_cw: int) -> List[float]:
    x0, y0, x1, y1 = box
    turns = turns_cw % 4
    if turns == 0:
        return _clamp_box([x0, y0, x1, y1])
    if turns == 1:
        # 90 deg clockwise: (x, y) -> (1 - y, x)
        return _clamp_box([1.0 - y1, x0, 1.0 - y0, x1])
    if turns == 2:
        return _clamp_box([1.0 - x1, 1.0 - y1, 1.0 - x0, 1.0 - y0])
    # 270 deg clockwise (90 deg CCW): (x, y) -> (y, 1 - x)
    return _clamp_box([y0, 1.0 - x1, y1, 1.0 - x0])


def _transform_box_small_angle(box: Sequence[float], angle_deg: float) -> List[float]:
    """Transform normalized bbox under small PIL.Image.rotate(angle_deg, expand=False)."""
    rad = math.radians(-angle_deg)
    cos_a = math.cos(rad)
    sin_a = math.sin(rad)
    x0, y0, x1, y1 = box
    corners = [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]
    xs: List[float] = []
    ys: List[float] = []
    for cx, cy in corners:
        dx = cx - 0.5
        dy = cy - 0.5
        rx = 0.5 + dx * cos_a - dy * sin_a
        ry = 0.5 + dx * sin_a + dy * cos_a
        xs.append(rx)
        ys.append(ry)
    return _clamp_box([min(xs), min(ys), max(xs), max(ys)])


def _draw_handwritten_signature(
    draw: ImageDraw.ImageDraw,
    rng: random.Random,
    rect_px: Tuple[int, int, int, int],
) -> None:
    x0, y0, x1, y1 = rect_px
    w = max(12, x1 - x0)
    h = max(10, y1 - y0)
    ink = rng.choice([(18, 36, 128), (15, 22, 74), (24, 24, 30), (35, 58, 145)])
    num_strokes = rng.randint(2, 4)
    for stroke_idx in range(num_strokes):
        pts: List[Tuple[float, float]] = []
        steps = rng.randint(22, 40)
        base_y = y0 + h * rng.uniform(0.35, 0.72)
        freq = rng.uniform(2.2, 5.0)
        phase = rng.uniform(0.0, math.tau)
        amp = h * rng.uniform(0.16, 0.36)
        start_x = x0 + w * rng.uniform(0.04, 0.18)
        end_x = x1 - w * rng.uniform(0.04, 0.2)
        for i in range(steps):
            t = i / max(1, steps - 1)
            px = start_x + (end_x - start_x) * t + math.sin(t * math.tau * freq + phase) * w * 0.04
            py = base_y + math.sin(t * math.tau * freq + phase) * amp + math.cos(t * 7.0) * h * 0.08
            px = max(x0 + 2, min(x1 - 2, px))
            py = max(y0 + 2, min(y1 - 2, py))
            pts.append((px, py))
        draw.line(pts, fill=ink, width=rng.randint(1, 3), joint="curve")
        if stroke_idx == 0 and rng.random() < 0.7:
            flourish_y = min(y1 - 2, base_y + h * 0.25)
            draw.line([(start_x, flourish_y), (end_x, flourish_y - rng.uniform(-3, 4))], fill=ink, width=1)


def _draw_digital_badge(
    draw: ImageDraw.ImageDraw,
    rng: random.Random,
    rect_px: Tuple[int, int, int, int],
    signer_name: str,
    font_small: ImageFont.ImageFont,
) -> None:
    x0, y0, x1, y1 = rect_px
    border = rng.choice([(30, 80, 140), (22, 110, 70), (50, 50, 60)])
    bg = rng.choice([(242, 247, 255), (244, 252, 247), (248, 248, 248)])
    draw.rectangle([x0, y0, x1, y1], fill=bg, outline=border, width=1)
    qr_size = min(y1 - y0 - 8, 26)
    if qr_size >= 10:
        qx0 = x0 + 4
        qy0 = y0 + 4
        draw.rectangle([qx0, qy0, qx0 + qr_size, qy0 + qr_size], outline=(40, 40, 40), width=1)
        cell = max(2, qr_size // 5)
        for gy in range(0, qr_size - cell, cell):
            for gx in range(0, qr_size - cell, cell):
                if rng.random() < 0.52:
                    draw.rectangle([qx0 + gx, qy0 + gy, qx0 + gx + cell - 1, qy0 + gy + cell - 1], fill=(25, 25, 25))
    tx = x0 + qr_size + 8
    draw.text((tx, y0 + 4), "ASSINADO DIGITALMENTE", fill=border, font=font_small)
    draw.text((tx, y0 + 15), signer_name[:22].upper(), fill=(30, 30, 30), font=font_small)
    draw.text((tx, y0 + 26), "ICP-Brasil | 10/12/2026", fill=(70, 70, 70), font=font_small)


def _draw_stamp_obstacle(
    draw: ImageDraw.ImageDraw,
    rng: random.Random,
    rect_px: Tuple[int, int, int, int],
    font_small: ImageFont.ImageFont,
) -> None:
    x0, y0, x1, y1 = rect_px
    color = rng.choice([(135, 32, 68), (58, 42, 138), (155, 40, 36), (34, 82, 130)])
    if rng.random() < 0.5:
        draw.ellipse([x0, y0, x1, y1], outline=color, width=2)
        draw.ellipse([x0 + 4, y0 + 4, x1 - 4, y1 - 4], outline=color, width=1)
        cy = (y0 + y1) // 2
        draw.text((x0 + 8, cy - 8), "CARTÓRIO", fill=color, font=font_small)
        draw.text((x0 + 10, cy + 2), "CONFERE", fill=color, font=font_small)
    else:
        draw.rectangle([x0, y0, x1, y1], outline=color, width=2)
        draw.text((x0 + 5, y0 + 6), "PROTOCOLO Nº", fill=color, font=font_small)
        draw.text((x0 + 5, y0 + 18), f"{rng.randint(10000, 99999)}/2026", fill=color, font=font_small)


def _apply_scanner_augmentations(
    image: Image.Image,
    boxes: List[Dict[str, object]],
    rng: random.Random,
) -> Tuple[Image.Image, List[Dict[str, object]], int]:
    # 1. Small deskew jitter (-3.5..+3.5 deg)
    if rng.random() < 0.75:
        skew = rng.uniform(-3.5, 3.5)
        bg_val = rng.randint(232, 248)
        image = image.rotate(skew, resample=Image.Resampling.BILINEAR, fillcolor=(bg_val, bg_val, bg_val))
        for item in boxes:
            item["box"] = _transform_box_small_angle(item["box"], skew)  # type: ignore[arg-type]

    # 2. Macro 4-way page orientation (0, 90, 180, 270)
    orientation = rng.choice(ORIENTATION_DEGREES)
    turns_cw = orientation // 90
    if turns_cw == 1:
        image = image.transpose(Image.Transpose.ROTATE_270)
    elif turns_cw == 2:
        image = image.transpose(Image.Transpose.ROTATE_180)
    elif turns_cw == 3:
        image = image.transpose(Image.Transpose.ROTATE_90)
    for item in boxes:
        item["box"] = _rotate_box_90_cw(item["box"], turns_cw)  # type: ignore[arg-type]

    # 3. Uneven lighting gradient & shadow
    arr = np.asarray(image, dtype=np.float32)
    h, w, _ = arr.shape
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    xx /= float(w)
    yy /= float(h)
    angle = rng.uniform(0.0, math.tau)
    grad = (xx - 0.5) * math.cos(angle) + (yy - 0.5) * math.sin(angle)
    strength = rng.uniform(0.04, 0.22)
    shade = np.clip(1.0 + grad * strength - rng.uniform(0.0, 0.08), 0.72, 1.08)
    arr *= shade[:, :, None]

    # 4. Gaussian sensor noise + scanner dust specks
    noise_std = rng.uniform(2.0, 10.0)
    np_rng = np.random.default_rng(rng.randint(0, 2**31 - 1))
    arr += np_rng.normal(0.0, noise_std, size=arr.shape).astype(np.float32)
    speck_count = rng.randint(5, 35)
    sy = np_rng.integers(0, h, size=speck_count)
    sx = np_rng.integers(0, w, size=speck_count)
    arr[sy, sx, :] = rng.uniform(40.0, 130.0)

    out = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), mode="RGB")

    # 5. Subtle defocus blur
    if rng.random() < 0.45:
        out = out.filter(ImageFilter.GaussianBlur(radius=rng.uniform(0.3, 0.9)))

    # 6. JPEG compression artifacts
    if rng.random() < 0.85:
        buf = io.BytesIO()
        out.save(buf, format="JPEG", quality=rng.randint(38, 86))
        buf.seek(0)
        out = Image.open(buf).convert("RGB")

    # Drop any box that became degenerate
    valid_boxes = [
        item
        for item in boxes
        if (item["box"][2] - item["box"][0]) > 0.015 and (item["box"][3] - item["box"][1]) > 0.012  # type: ignore[index]
    ]
    return out, valid_boxes, orientation


def generate_sample(rng: random.Random) -> Tuple[Image.Image, List[Dict[str, object]], int]:
    size = INPUT_SIZE
    paper = rng.choice([(252, 251, 248), (247, 246, 241), (255, 255, 255), (244, 244, 242)])
    img = Image.new("RGB", (size, size), color=paper)
    draw = ImageDraw.Draw(img)

    font_title = _load_font(12, bold=True)
    font_body = _load_font(9, bold=False)
    font_small = _load_font(8, bold=False)

    ink_dark = (25, 25, 28)
    ink_muted = (75, 75, 82)

    # Header + contract prose block
    draw.text((34, 20), rng.choice(AGENCIES), fill=ink_dark, font=font_title)
    draw.line([(34, 38), (size - 34, 38)], fill=(120, 120, 125), width=1)
    draw.text((34, 46), f"CONTRATO ADMINISTRATIVO Nº {rng.randint(10, 999)}/2026", fill=ink_dark, font=font_title)

    y = 70
    num_clauses = rng.randint(3, 5)
    for line in rng.sample(CLAUSE_LINES, k=num_clauses):
        draw.text((34, y), line, fill=ink_dark, font=font_body)
        y += rng.randint(16, 22)
        draw.line([(34, y - 4), (size - rng.randint(45, 110), y - 4)], fill=(215, 215, 218), width=1)

    draw.text((34, y + 6), "Florianópolis/SC, 10 de dezembro de 2026.", fill=ink_muted, font=font_body)
    y += 28

    annotations: List[Dict[str, object]] = []

    def add_ann(cls_name: str, px_rect: Tuple[int, int, int, int]) -> None:
        annotations.append(
            {
                "class_id": CLASS_TO_ID[cls_name],
                "class_name": cls_name,
                "box": _clamp_box(
                    [px_rect[0] / size, px_rect[1] / size, px_rect[2] / size, px_rect[3] / size]
                ),
            }
        )

    layout = rng.choice(["side_by_side", "boxed", "table", "stacked"])

    if layout == "side_by_side":
        rows = rng.choice([1, 2])
        for r in range(rows):
            base_y = min(size - 95, y + 48 + r * 92)
            for col in range(2):
                x0 = 36 + col * 234
                x1 = x0 + 206
                slot_rect = (x0, base_y - 44, x1, base_y + 2)
                draw.line([(x0, base_y), (x1, base_y)], fill=ink_dark, width=1)
                signer = _random_person(rng) if col == 0 else rng.choice(COMPANIES)
                role = ROLES[(r * 2 + col) % len(ROLES)]
                draw.text((x0 + 4, base_y + 5), signer[:28], fill=ink_dark, font=font_small)
                draw.text((x0 + 4, base_y + 16), f"{role} | CPF {_random_cpf(rng)}", fill=ink_muted, font=font_small)
                if rng.random() < 0.45:
                    if rng.random() < 0.65:
                        _draw_handwritten_signature(draw, rng, slot_rect)
                    else:
                        _draw_digital_badge(draw, rng, slot_rect, signer, font_small)
                    add_ann("existing_signature", slot_rect)
                else:
                    add_ann("signature_slot", slot_rect)

    elif layout == "boxed":
        for col in range(2):
            x0 = 36 + col * 234
            x1 = x0 + 206
            y0 = min(size - 130, y + 18)
            y1 = y0 + 66
            draw.rectangle([x0, y0, x1, y1], outline=(80, 80, 88), width=1)
            role = ROLES[col]
            signer = _random_person(rng)
            draw.text((x0 + 6, y0 + 4), f"ASSINATURA - {role}", fill=ink_muted, font=font_small)
            inner = (x0 + 6, y0 + 18, x1 - 6, y1 - 14)
            draw.text((x0 + 6, y1 - 12), signer[:26], fill=ink_dark, font=font_small)
            if rng.random() < 0.45:
                if rng.random() < 0.55:
                    _draw_handwritten_signature(draw, rng, inner)
                else:
                    _draw_digital_badge(draw, rng, inner, signer, font_small)
                add_ann("existing_signature", inner)
            else:
                add_ann("signature_slot", inner)

    elif layout == "table":
        tx0, tx1 = 34, size - 34
        col1, col2 = 200, 315
        ty = min(size - 160, y + 14)
        row_h = 40
        draw.rectangle([tx0, ty, tx1, ty + 20], fill=(235, 237, 242), outline=(90, 90, 95), width=1)
        draw.text((tx0 + 6, ty + 5), "SIGNATÁRIO", fill=ink_dark, font=font_small)
        draw.text((col1 + 6, ty + 5), "CARGO / DOC", fill=ink_dark, font=font_small)
        draw.text((col2 + 6, ty + 5), "ASSINATURA", fill=ink_dark, font=font_small)
        ty += 20
        for row_idx in range(3):
            ry0 = ty + row_idx * row_h
            ry1 = ry0 + row_h
            if ry1 > size - 36:
                break
            draw.rectangle([tx0, ry0, tx1, ry1], outline=(100, 100, 108), width=1)
            draw.line([(col1, ry0), (col1, ry1)], fill=(100, 100, 108), width=1)
            draw.line([(col2, ry0), (col2, ry1)], fill=(100, 100, 108), width=1)
            signer = _random_person(rng)
            draw.text((tx0 + 5, ry0 + 12), signer[:22], fill=ink_dark, font=font_small)
            draw.text((col1 + 5, ry0 + 12), ROLES[row_idx % len(ROLES)][:16], fill=ink_muted, font=font_small)
            cell_rect = (col2 + 4, ry0 + 4, tx1 - 4, ry1 - 4)
            if rng.random() < 0.4:
                _draw_handwritten_signature(draw, rng, cell_rect)
                add_ann("existing_signature", cell_rect)
            else:
                add_ann("signature_slot", cell_rect)

    else:  # stacked
        for idx in range(3):
            base_y = min(size - 52, y + 48 + idx * 72)
            x0, x1 = 126, 386
            slot_rect = (x0, base_y - 38, x1, base_y + 2)
            draw.line([(x0, base_y), (x1, base_y)], fill=ink_dark, width=1)
            signer = _random_person(rng)
            draw.text((x0 + 16, base_y + 4), f"{signer} - {ROLES[idx]}", fill=ink_dark, font=font_small)
            if rng.random() < 0.4:
                if rng.random() < 0.6:
                    _draw_handwritten_signature(draw, rng, slot_rect)
                else:
                    _draw_digital_badge(draw, rng, slot_rect, signer, font_small)
                add_ann("existing_signature", slot_rect)
            else:
                add_ann("signature_slot", slot_rect)

    # Optional rubric zone in bottom-right or bottom-left corner
    if rng.random() < 0.7:
        if rng.random() < 0.5:
            rx0, ry0, rx1, ry1 = size - 108, size - 46, size - 26, size - 16
        else:
            rx0, ry0, rx1, ry1 = 26, size - 46, 108, size - 16
        draw.rectangle([rx0, ry0, rx1, ry1], outline=(140, 140, 145), width=1)
        draw.text((rx0 + 4, ry1 - 11), "Rubrica", fill=ink_muted, font=font_small)
        add_ann("rubric_zone", (rx0, ry0, rx1, ry1))

    # Optional cartório / protocol rubber stamp obstacle
    if rng.random() < 0.55:
        sx0 = rng.randint(size - 130, size - 88)
        sy0 = rng.randint(44, 118)
        stamp_rect = (sx0, sy0, sx0 + 68, sy0 + 44)
        _draw_stamp_obstacle(draw, rng, stamp_rect, font_small)
        add_ann("stamp_obstacle", stamp_rect)

    return _apply_scanner_augmentations(img, annotations, rng)


def generate_dataset(output_dir: Path, count: int, val_ratio: float, seed: int) -> Dict[str, object]:
    rng = random.Random(seed)
    for split in ("train", "val"):
        (output_dir / "images" / split).mkdir(parents=True, exist_ok=True)
        (output_dir / "labels" / split).mkdir(parents=True, exist_ok=True)

    val_count = max(1, int(round(count * val_ratio))) if count > 1 else 0
    manifest_samples: List[Dict[str, object]] = []
    class_counts: Dict[str, int] = {name: 0 for name in DETECTION_CLASSES}
    orientation_counts: Dict[str, int] = {str(deg): 0 for deg in ORIENTATION_DEGREES}

    for idx in range(count):
        split = "val" if idx >= count - val_count else "train"
        stem = f"doc_{idx:06d}"
        img, anns, orientation = generate_sample(rng)

        img_rel = f"images/{split}/{stem}.png"
        lbl_rel = f"labels/{split}/{stem}.txt"
        img.save(output_dir / img_rel, format="PNG")

        yolo_lines: List[str] = []
        for ann in anns:
            x0, y0, x1, y1 = ann["box"]  # type: ignore[misc]
            cx = (x0 + x1) * 0.5
            cy = (y0 + y1) * 0.5
            bw = x1 - x0
            bh = y1 - y0
            cls_id = int(ann["class_id"])  # type: ignore[arg-type]
            yolo_lines.append(f"{cls_id} {cx:.6f} {cy:.6f} {bw:.6f} {bh:.6f}")
            class_counts[str(ann["class_name"])] += 1

        (output_dir / lbl_rel).write_text("\n".join(yolo_lines) + ("\n" if yolo_lines else ""), encoding="utf-8")
        orientation_counts[str(orientation)] += 1
        manifest_samples.append(
            {
                "id": stem,
                "split": split,
                "image": img_rel,
                "label": lbl_rel,
                "width": INPUT_SIZE,
                "height": INPUT_SIZE,
                "page_orientation": orientation,
                "annotations": anns,
            }
        )

    manifest = {
        "format": "sign-spotter-dataset-v1",
        "classes": list(DETECTION_CLASSES),
        "orientations": list(ORIENTATION_DEGREES),
        "count": count,
        "seed": seed,
        "class_counts": class_counts,
        "orientation_counts": orientation_counts,
        "samples": manifest_samples,
    }
    (output_dir / "annotations.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")

    yaml_lines = [
        f"path: {output_dir.resolve()}",
        "train: images/train",
        "val: images/val",
        f"nc: {len(DETECTION_CLASSES)}",
        f"names: {list(DETECTION_CLASSES)}",
    ]
    (output_dir / "dataset.yaml").write_text("\n".join(yaml_lines) + "\n", encoding="utf-8")
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate synthetic scanned documents for SignSpotter.")
    parser.add_argument("--output", type=Path, required=True, help="Output dataset directory")
    parser.add_argument("--count", type=int, default=2000, help="Total number of synthetic pages")
    parser.add_argument("--val-ratio", type=float, default=0.1, help="Validation split fraction")
    parser.add_argument("--seed", type=int, default=42, help="PRNG seed")
    args = parser.parse_args()

    manifest = generate_dataset(args.output, args.count, args.val_ratio, args.seed)
    print(
        json.dumps(
            {
                "output": str(args.output),
                "count": manifest["count"],
                "class_counts": manifest["class_counts"],
                "orientation_counts": manifest["orientation_counts"],
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
