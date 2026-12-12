#!/usr/bin/env python3
"""Multi-task PyTorch/ROCm trainer for SignSpotter v1 (AMD RX 9050 / CUDA / CPU).

Architecture:
  - Depthwise-separable MobileNet/RepVGG-style backbone (~0.98M params)
  - Anchor-free CenterNet/FCOS detection head on 32x32 stride-16 grid
    (signature_slot, existing_signature, rubric_zone, stamp_obstacle)
  - 4-way page orientation head (0, 90, 180, 270 degrees)

Every layer maps 1-to-1 to model_spec.build_sign_spotter_specs() so trained
checkpoints export losslessly to both .skvm v1 (WebGPU WGSL / Rust WASM) and ONNX INT8.
"""

from __future__ import annotations

import argparse
import json
import math
import time
from pathlib import Path
from typing import Dict, List, Tuple

import numpy as np
from PIL import Image
import torch
import torch.nn as nn
import torch.nn.functional as F
from torch.utils.data import DataLoader, Dataset

from model_spec import (
    ACT_RELU6,
    DETECTION_CLASSES,
    GRID_SIZE,
    INPUT_SIZE,
    NUM_CLASSES,
    NUM_ORIENTATIONS,
    OP_DWCONV3X3,
    OP_GAP_LINEAR,
    OP_HEAD_DECODE,
    OP_PWCONV1X1,
    ORIENTATION_DEGREES,
    SLOT_BACKBONE,
    SLOT_DET_HEAD,
    SLOT_MAIN,
    build_sign_spotter_specs,
)


def select_device(requested: str = "auto") -> torch.device:
    if requested != "auto":
        return torch.device(requested)
    if torch.cuda.is_available():
        return torch.device("cuda")
    if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
        return torch.device("mps")
    return torch.device("cpu")


class SignSpotter(nn.Module):
    def __init__(
        self,
        num_classes: int = NUM_CLASSES,
        num_orientations: int = NUM_ORIENTATIONS,
    ) -> None:
        super().__init__()
        self.num_classes = num_classes
        self.num_orientations = num_orientations
        self.specs = build_sign_spotter_specs(num_classes, num_orientations)
        self.layers = nn.ModuleDict()
        self.bns = nn.ModuleDict()

        for spec in self.specs:
            if spec.op == OP_DWCONV3X3:
                self.layers[spec.name] = nn.Conv2d(
                    spec.in_channels,
                    spec.out_channels,
                    kernel_size=spec.kernel_size,
                    stride=spec.stride,
                    padding=spec.kernel_size // 2,
                    groups=spec.in_channels,
                    bias=not spec.has_bn,
                )
                if spec.has_bn:
                    self.bns[spec.name] = nn.BatchNorm2d(spec.out_channels)
            elif spec.op == OP_PWCONV1X1:
                self.layers[spec.name] = nn.Conv2d(
                    spec.in_channels,
                    spec.out_channels,
                    kernel_size=1,
                    stride=spec.stride,
                    padding=0,
                    bias=not spec.has_bn,
                )
                if spec.has_bn:
                    self.bns[spec.name] = nn.BatchNorm2d(spec.out_channels)
            elif spec.op == OP_GAP_LINEAR:
                self.layers[spec.name] = nn.Linear(spec.in_channels, spec.out_channels, bias=True)

        # Initialize detection heatmap bias for focal loss stability (prior p = 0.01)
        det_out = self.layers["det_out"]
        if isinstance(det_out, nn.Conv2d) and det_out.bias is not None:
            with torch.no_grad():
                det_out.bias.zero_()
                det_out.bias[:num_classes].fill_(-4.595)

    def forward(self, x: torch.Tensor) -> Tuple[torch.Tensor, torch.Tensor]:
        slots: Dict[int, torch.Tensor] = {SLOT_MAIN: x}
        orient_logits: torch.Tensor | None = None

        for spec in self.specs:
            if spec.op == OP_HEAD_DECODE:
                continue
            inp = slots[spec.input_slot]
            if spec.op in (OP_DWCONV3X3, OP_PWCONV1X1):
                out = self.layers[spec.name](inp)
                if spec.has_bn:
                    out = self.bns[spec.name](out)
                if spec.residual:
                    out = out + inp
                if spec.activation == ACT_RELU6:
                    out = F.relu6(out, inplace=True)
                slots[spec.output_slot] = out
            elif spec.op == OP_GAP_LINEAR:
                pooled = inp.mean(dim=(2, 3))
                orient_logits = self.layers[spec.name](pooled)
                slots[spec.output_slot] = orient_logits

        det_map = slots[SLOT_DET_HEAD]
        assert orient_logits is not None
        return det_map, orient_logits


def _draw_gaussian(heatmap: np.ndarray, cx: int, cy: int, radius: int) -> None:
    diameter = 2 * radius + 1
    sigma = max(diameter / 6.0, 0.5)
    y_grid, x_grid = np.ogrid[-radius : radius + 1, -radius : radius + 1]
    gauss = np.exp(-(x_grid * x_grid + y_grid * y_grid) / (2.0 * sigma * sigma)).astype(np.float32)

    h, w = heatmap.shape
    left, right = min(cx, radius), min(w - cx, radius + 1)
    top, bottom = min(cy, radius), min(h - cy, radius + 1)
    if left + right <= 0 or top + bottom <= 0:
        return

    patch = heatmap[cy - top : cy + bottom, cx - left : cx + right]
    g_patch = gauss[radius - top : radius + bottom, radius - left : radius + right]
    np.maximum(patch, g_patch, out=patch)


class SignSpotterDataset(Dataset):
    def __init__(self, dataset_dir: Path, split: str) -> None:
        self.dataset_dir = dataset_dir
        manifest = json.loads((dataset_dir / "annotations.json").read_text(encoding="utf-8"))
        self.samples = [s for s in manifest["samples"] if s["split"] == split]
        self.orient_to_idx = {deg: idx for idx, deg in enumerate(ORIENTATION_DEGREES)}

    def __len__(self) -> int:
        return len(self.samples)

    def __getitem__(self, index: int) -> Dict[str, torch.Tensor]:
        sample = self.samples[index]
        img = Image.open(self.dataset_dir / sample["image"]).convert("RGB")
        if img.size != (INPUT_SIZE, INPUT_SIZE):
            img = img.resize((INPUT_SIZE, INPUT_SIZE), Image.Resampling.BILINEAR)
        arr = np.asarray(img, dtype=np.float32) / 255.0
        tensor_img = torch.from_numpy(arr.transpose(2, 0, 1))

        heatmap = np.zeros((NUM_CLASSES, GRID_SIZE, GRID_SIZE), dtype=np.float32)
        reg_target = np.zeros((4, GRID_SIZE, GRID_SIZE), dtype=np.float32)
        reg_mask = np.zeros((GRID_SIZE, GRID_SIZE), dtype=np.float32)

        gt_boxes: List[List[float]] = []
        gt_classes: List[int] = []

        for ann in sample["annotations"]:
            cls_id = int(ann["class_id"])
            x0, y0, x1, y1 = [float(v) for v in ann["box"]]
            bw = max(1e-4, x1 - x0)
            bh = max(1e-4, y1 - y0)
            cx = (x0 + x1) * 0.5
            cy = (y0 + y1) * 0.5
            gx_f = cx * GRID_SIZE
            gy_f = cy * GRID_SIZE
            gx = min(GRID_SIZE - 1, max(0, int(gx_f)))
            gy = min(GRID_SIZE - 1, max(0, int(gy_f)))
            radius = max(1, int(round(min(bw, bh) * GRID_SIZE * 0.35)))
            _draw_gaussian(heatmap[cls_id], gx, gy, radius)
            reg_target[0, gy, gx] = gx_f - gx
            reg_target[1, gy, gx] = gy_f - gy
            reg_target[2, gy, gx] = bw
            reg_target[3, gy, gx] = bh
            reg_mask[gy, gx] = 1.0
            gt_boxes.append([x0, y0, x1, y1])
            gt_classes.append(cls_id)

        orient_idx = self.orient_to_idx[int(sample["page_orientation"])]
        return {
            "image": tensor_img,
            "heatmap": torch.from_numpy(heatmap),
            "reg_target": torch.from_numpy(reg_target),
            "reg_mask": torch.from_numpy(reg_mask),
            "orientation": torch.tensor(orient_idx, dtype=torch.long),
            "gt_boxes": torch.tensor(gt_boxes if gt_boxes else [[0.0, 0.0, 0.0, 0.0]], dtype=torch.float32),
            "gt_classes": torch.tensor(gt_classes if gt_classes else [-1], dtype=torch.long),
        }


def collate_samples(batch: List[Dict[str, torch.Tensor]]) -> Dict[str, object]:
    return {
        "image": torch.stack([b["image"] for b in batch]),
        "heatmap": torch.stack([b["heatmap"] for b in batch]),
        "reg_target": torch.stack([b["reg_target"] for b in batch]),
        "reg_mask": torch.stack([b["reg_mask"] for b in batch]),
        "orientation": torch.stack([b["orientation"] for b in batch]),
        "gt_boxes": [b["gt_boxes"] for b in batch],
        "gt_classes": [b["gt_classes"] for b in batch],
    }


def centernet_focal_loss(pred_logits: torch.Tensor, target: torch.Tensor) -> torch.Tensor:
    pred = torch.sigmoid(pred_logits).clamp(1e-6, 1.0 - 1e-6)
    pos_mask = target.eq(1.0).float()
    neg_weights = torch.pow(1.0 - target, 4.0)

    pos_loss = -torch.log(pred) * torch.pow(1.0 - pred, 2.0) * pos_mask
    neg_loss = -torch.log(1.0 - pred) * torch.pow(pred, 2.0) * neg_weights * (1.0 - pos_mask)
    num_pos = pos_mask.sum().clamp(min=1.0)
    return (pos_loss.sum() + neg_loss.sum()) / num_pos


def compute_loss(
    det_map: torch.Tensor,
    orient_logits: torch.Tensor,
    heatmap_gt: torch.Tensor,
    reg_target: torch.Tensor,
    reg_mask: torch.Tensor,
    orient_gt: torch.Tensor,
) -> Tuple[torch.Tensor, Dict[str, float]]:
    hm_logits = det_map[:, :NUM_CLASSES]
    reg_pred = torch.sigmoid(det_map[:, NUM_CLASSES : NUM_CLASSES + 4])

    loss_hm = centernet_focal_loss(hm_logits, heatmap_gt)
    mask = reg_mask.unsqueeze(1)
    denom = mask.sum().clamp(min=1.0) * 4.0
    loss_reg = (F.l1_loss(reg_pred, reg_target, reduction="none") * mask).sum() / denom
    loss_orient = F.cross_entropy(orient_logits, orient_gt)
    total = loss_hm + 2.5 * loss_reg + 0.5 * loss_orient
    return total, {
        "total": float(total.item()),
        "hm": float(loss_hm.item()),
        "reg": float(loss_reg.item()),
        "orient": float(loss_orient.item()),
    }


def decode_detections(
    det_map: torch.Tensor,
    score_threshold: float = 0.25,
    max_dets: int = 32,
) -> List[List[Tuple[int, float, List[float]]]]:
    hm = torch.sigmoid(det_map[:, :NUM_CLASSES])
    reg = torch.sigmoid(det_map[:, NUM_CLASSES : NUM_CLASSES + 4])
    pooled = F.max_pool2d(hm, kernel_size=3, stride=1, padding=1)
    peaks = hm * (pooled == hm).float()

    batch_size = det_map.shape[0]
    results: List[List[Tuple[int, float, List[float]]]] = []
    for b in range(batch_size):
        dets: List[Tuple[int, float, List[float]]] = []
        p_b = peaks[b]
        r_b = reg[b]
        ys, xs, cs = torch.where(p_b.permute(1, 2, 0) >= score_threshold)
        scores = p_b[cs, ys, xs]
        order = torch.argsort(scores, descending=True)[:max_dets]
        for idx in order:
            c = int(cs[idx].item())
            gy = int(ys[idx].item())
            gx = int(xs[idx].item())
            score = float(scores[idx].item())
            dx = float(r_b[0, gy, gx].item())
            dy = float(r_b[1, gy, gx].item())
            bw = float(r_b[2, gy, gx].item())
            bh = float(r_b[3, gy, gx].item())
            cx = (gx + dx) / GRID_SIZE
            cy = (gy + dy) / GRID_SIZE
            box = [
                max(0.0, cx - bw * 0.5),
                max(0.0, cy - bh * 0.5),
                min(1.0, cx + bw * 0.5),
                min(1.0, cy + bh * 0.5),
            ]
            dets.append((c, score, box))
        results.append(dets)
    return results


def _iou(a: List[float], b: List[float]) -> float:
    ix0 = max(a[0], b[0])
    iy0 = max(a[1], b[1])
    ix1 = min(a[2], b[2])
    iy1 = min(a[3], b[3])
    inter = max(0.0, ix1 - ix0) * max(0.0, iy1 - iy0)
    area_a = max(0.0, a[2] - a[0]) * max(0.0, a[3] - a[1])
    area_b = max(0.0, b[2] - b[0]) * max(0.0, b[3] - b[1])
    return inter / max(area_a + area_b - inter, 1e-8)


@torch.no_grad()
def evaluate(model: SignSpotter, loader: DataLoader, device: torch.device) -> Dict[str, float]:
    model.eval()
    orient_correct = 0
    orient_total = 0
    preds_by_cls: Dict[int, List[Tuple[float, int, List[float]]]] = {c: [] for c in range(NUM_CLASSES)}
    gts_by_cls: Dict[int, Dict[int, List[List[float]]]] = {c: {} for c in range(NUM_CLASSES)}
    img_counter = 0

    for batch in loader:
        images = batch["image"].to(device, non_blocking=True)
        orient_gt = batch["orientation"].to(device, non_blocking=True)
        det_map, orient_logits = model(images)

        orient_pred = orient_logits.argmax(dim=1)
        orient_correct += int((orient_pred == orient_gt).sum().item())
        orient_total += int(orient_gt.numel())

        decoded = decode_detections(det_map, score_threshold=0.15)
        gt_boxes_batch: List[torch.Tensor] = batch["gt_boxes"]
        gt_classes_batch: List[torch.Tensor] = batch["gt_classes"]

        for b_idx, dets in enumerate(decoded):
            image_id = img_counter
            img_counter += 1
            for cls_id, score, box in dets:
                preds_by_cls[cls_id].append((score, image_id, box))
            gt_b = gt_boxes_batch[b_idx].tolist()
            gt_c = gt_classes_batch[b_idx].tolist()
            for box, cls_id in zip(gt_b, gt_c):
                if cls_id < 0:
                    continue
                gts_by_cls[int(cls_id)].setdefault(image_id, []).append(box)

    aps: List[float] = []
    per_class: Dict[str, float] = {}
    for cls_id, cls_name in enumerate(DETECTION_CLASSES):
        gt_map = gts_by_cls[cls_id]
        total_gt = sum(len(v) for v in gt_map.values())
        if total_gt == 0:
            per_class[f"ap50_{cls_name}"] = 0.0
            continue
        preds = sorted(preds_by_cls[cls_id], key=lambda item: item[0], reverse=True)
        matched = {img_id: [False] * len(boxes) for img_id, boxes in gt_map.items()}
        tp = np.zeros(len(preds), dtype=np.float32)
        fp = np.zeros(len(preds), dtype=np.float32)
        for idx, (_, img_id, box) in enumerate(preds):
            candidates = gt_map.get(img_id, [])
            best_iou = 0.0
            best_j = -1
            for j, gt_box in enumerate(candidates):
                if matched[img_id][j]:
                    continue
                val = _iou(box, gt_box)
                if val > best_iou:
                    best_iou = val
                    best_j = j
            if best_iou >= 0.5 and best_j >= 0:
                tp[idx] = 1.0
                matched[img_id][best_j] = True
            else:
                fp[idx] = 1.0

        cum_tp = np.cumsum(tp)
        cum_fp = np.cumsum(fp)
        recalls = cum_tp / float(total_gt)
        precisions = cum_tp / np.maximum(cum_tp + cum_fp, 1e-8)
        ap = 0.0
        for thr in np.linspace(0.0, 1.0, 11):
            p = float(np.max(precisions[recalls >= thr])) if np.any(recalls >= thr) else 0.0
            ap += p / 11.0
        aps.append(ap)
        per_class[f"ap50_{cls_name}"] = ap

    return {
        "mAP50": float(np.mean(aps)) if aps else 0.0,
        "orient_acc": orient_correct / max(1, orient_total),
        **per_class,
    }


def train(args: argparse.Namespace) -> None:
    device = select_device(args.device)
    print(f"Device: {device} (torch {torch.__version__}, cuda/rocm={torch.cuda.is_available()})")
    if device.type == "cuda":
        print(f"GPU: {torch.cuda.get_device_name(0)}")

    train_ds = SignSpotterDataset(args.data, "train")
    val_ds = SignSpotterDataset(args.data, "val")
    train_loader = DataLoader(
        train_ds,
        batch_size=args.batch_size,
        shuffle=True,
        num_workers=args.workers,
        pin_memory=(device.type == "cuda"),
        collate_fn=collate_samples,
    )
    val_loader = DataLoader(
        val_ds,
        batch_size=args.batch_size,
        shuffle=False,
        num_workers=args.workers,
        pin_memory=(device.type == "cuda"),
        collate_fn=collate_samples,
    )

    model = SignSpotter().to(device)
    param_count = sum(p.numel() for p in model.parameters())
    print(f"SignSpotter parameters: {param_count:,}")

    optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=1e-4)
    total_steps = max(1, args.epochs * len(train_loader))
    warmup_steps = min(len(train_loader), max(1, total_steps // 20))

    def lr_lambda(step: int) -> float:
        if step < warmup_steps:
            return float(step + 1) / float(warmup_steps)
        progress = (step - warmup_steps) / max(1, total_steps - warmup_steps)
        return 0.05 + 0.95 * 0.5 * (1.0 + math.cos(math.pi * progress))

    scheduler = torch.optim.lr_scheduler.LambdaLR(optimizer, lr_lambda)
    use_bf16 = device.type == "cuda" and torch.cuda.is_bf16_supported()

    args.output.mkdir(parents=True, exist_ok=True)
    best_score = -1.0

    for epoch in range(1, args.epochs + 1):
        model.train()
        t0 = time.perf_counter()
        running_loss = 0.0
        for batch in train_loader:
            images = batch["image"].to(device, non_blocking=True)
            heatmap = batch["heatmap"].to(device, non_blocking=True)
            reg_target = batch["reg_target"].to(device, non_blocking=True)
            reg_mask = batch["reg_mask"].to(device, non_blocking=True)
            orient_gt = batch["orientation"].to(device, non_blocking=True)

            optimizer.zero_grad(set_to_none=True)
            if use_bf16:
                with torch.amp.autocast("cuda", dtype=torch.bfloat16):
                    det_map, orient_logits = model(images)
                    loss, _ = compute_loss(det_map, orient_logits, heatmap, reg_target, reg_mask, orient_gt)
            else:
                det_map, orient_logits = model(images)
                loss, _ = compute_loss(det_map, orient_logits, heatmap, reg_target, reg_mask, orient_gt)

            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), max_norm=5.0)
            optimizer.step()
            scheduler.step()
            running_loss += float(loss.item())

        metrics = evaluate(model, val_loader, device)
        elapsed = time.perf_counter() - t0
        avg_loss = running_loss / max(1, len(train_loader))
        score = 0.7 * metrics["mAP50"] + 0.3 * metrics["orient_acc"]
        print(
            f"Epoch {epoch:03d}/{args.epochs:03d} | loss={avg_loss:.4f} | "
            f"mAP50={metrics['mAP50']:.4f} | orient={metrics['orient_acc']:.4f} | {elapsed:.1f}s"
        )

        payload = {
            "epoch": epoch,
            "model_state_dict": model.state_dict(),
            "metrics": metrics,
            "config": {
                "input_size": INPUT_SIZE,
                "num_classes": NUM_CLASSES,
                "num_orientations": NUM_ORIENTATIONS,
                "classes": list(DETECTION_CLASSES),
                "orientations": list(ORIENTATION_DEGREES),
            },
        }
        torch.save(payload, args.output / "last.pt")
        if score > best_score:
            best_score = score
            torch.save(payload, args.output / "best.pt")

    print(f"Training complete. Best composite score: {best_score:.4f} -> {args.output / 'best.pt'}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Train SignSpotter v1 on AMD RX 9050 ROCm / CUDA / CPU.")
    parser.add_argument("--data", type=Path, required=True, help="Dataset directory generated by generate_dataset.py")
    parser.add_argument("--output", type=Path, default=Path("runs/sign-spotter"), help="Checkpoint output directory")
    parser.add_argument("--epochs", type=int, default=40, help="Number of training epochs")
    parser.add_argument("--batch-size", type=int, default=32, help="Mini-batch size")
    parser.add_argument("--lr", type=float, default=3e-3, help="Peak AdamW learning rate")
    parser.add_argument("--workers", type=int, default=4, help="DataLoader worker processes")
    parser.add_argument("--device", type=str, default="auto", help="Device: auto, cuda, mps, cpu")
    args = parser.parse_args()
    train(args)


if __name__ == "__main__":
    main()
