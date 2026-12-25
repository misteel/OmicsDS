# -*- coding: utf-8 -*-
"""Read-only migration planning from the audit inventory. Never writes to the source."""

from __future__ import annotations

import csv
import os
from collections import defaultdict
from pathlib import Path
from typing import Any

from .util import long_path, now_iso, write_json

PUBLIC = "datasets/public"
OWN = "datasets/own"
REF = "references"
LEGACY = "legacy"
SKIP = "skip"
REVIEW = "review"
MIGRATION_BUNDLE_ID = "migrated-001"

ZONE_BY_CATEGORY_PREFIX = [
    ("公共数据集", PUBLIC),
    ("共享参考/索引", REF),
    ("分析衍生结果", LEGACY),
    ("自测/公司交付", OWN),
    ("疑似自测/合作方", OWN),
    ("公共数据（下载未完成）", SKIP),
]

# Review annotations are private inventory data, not part of the public package.
# Callers pass a dataset_id -> message mapping through `review_flags` (or the CLI's
# optional `--review-flags <mapping.json>`); no real dataset IDs live in source.
REVIEW_FLAGS: dict[str, str] = {}


class MigrationError(Exception):
    pass


def _split_paths(value: str) -> list[str]:
    return [p.strip().replace("/", "\\").strip("\\") for p in (value or "").split(";") if p.strip()]


def _exists(src_root: Path, rel: str) -> bool:
    p = os.path.join(str(src_root), rel)
    try:
        return os.path.exists(long_path(p))
    except OSError:
        return False


def _zone_for(category: str) -> str:
    cat = (category or "").strip()
    for prefix, zone in ZONE_BY_CATEGORY_PREFIX:
        if cat.startswith(prefix):
            return zone
    return REVIEW


def build_migration_plan(
    source_root: str | os.PathLike[str],
    inventory_csv: str | os.PathLike[str],
    target_library: str | None = None,
    *,
    review_flags: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Build a dry-run plan from the inventory CSV. Reads source root existence only; does not scan/modify content."""
    flag_map = REVIEW_FLAGS if review_flags is None else review_flags
    if not isinstance(flag_map, dict):
        raise MigrationError("review_flags must be a mapping of dataset_id -> explanation")
    src_root = Path(source_root)
    if not src_root.exists():
        raise MigrationError(f"source root not found: {src_root}")
    inv_path = Path(inventory_csv)
    if not inv_path.exists():
        raise MigrationError(f"inventory CSV not found: {inv_path}")
    entries: list[dict[str, Any]] = []
    warnings: list[str] = []
    seen_paths: defaultdict[str, list[str]] = defaultdict(list)
    with open(inv_path, "r", encoding="utf-8-sig", newline="") as fh:
        reader = csv.DictReader(fh)
        for line_no, row in enumerate(reader, start=2):
            dataset_id = (row.get("dataset_id") or "").strip()
            category = (row.get("category") or "").strip()
            if not dataset_id:
                warnings.append(f"line {line_no}: empty dataset_id; skipped")
                continue
            paths = _split_paths(row.get("included_paths") or row.get("relative_path") or "")
            if not paths:
                warnings.append(f"{dataset_id}: no source paths; skipped")
                continue
            zone = _zone_for(category)
            action = "skip" if zone == SKIP else "copy"
            flags: list[str] = []
            if dataset_id in flag_map:
                flags.append(str(flag_map[dataset_id]))
            if zone == REVIEW:
                flags.append(f"未识别分类，需人工确认：{category}")
            path_infos = []
            missing = []
            for rel in paths:
                exists = _exists(src_root, rel)
                seen_paths[rel].append(dataset_id)
                if not exists:
                    missing.append(rel)
                if zone == SKIP:
                    target_rel = None
                elif zone in (PUBLIC, OWN):
                    target_rel = f"{zone}/{dataset_id}/bundles/{MIGRATION_BUNDLE_ID}/files/{rel}"
                elif zone == REF:
                    target_rel = f"{zone}/{dataset_id}/original/{rel}"
                elif zone == LEGACY:
                    target_rel = f"{LEGACY}/{dataset_id}/original/{rel}"
                else:
                    target_rel = f"{REVIEW}/{dataset_id}/original/{rel}"
                path_infos.append({
                    "source_rel": rel,
                    "exists": exists,
                    "target_rel": target_rel,
                })
            if missing:
                flags.append(f"源路径不存在（{len(missing)} 个，可能被移动/清理）：{'; '.join(missing[:3])}" + (" ..." if len(missing) > 3 else ""))
            try:
                size_bytes = int(row.get("size_bytes") or 0)
            except ValueError:
                size_bytes = 0
            entries.append({
                "dataset_id": dataset_id,
                "title": (row.get("dataset_name") or "").strip(),
                "category": category,
                "zone": zone,
                "action": action,
                "size_bytes": size_bytes,
                "size_gib": round(size_bytes / 1024**3, 3) if size_bytes else 0,
                "paths": path_infos,
                "flags": flags,
                "review_required": bool(flags),
                "source_relative_path": (row.get("relative_path") or "").strip(),
            })
    # exact duplicate source paths (a source path must belong to exactly one dataset entry)
    overlaps = {p: ids for p, ids in seen_paths.items() if len(set(ids)) > 1}
    if overlaps:
        warnings.append(f"发现 {len(overlaps)} 个源路径出现在多个条目中，需要人工确认归属")
    zone_totals: dict[str, dict[str, Any]] = defaultdict(lambda: {"rows": 0, "size_bytes": 0})
    for e in entries:
        z = zone_totals[e["zone"]]
        z["rows"] += 1
        if e["action"] == "copy":
            z["size_bytes"] += e["size_bytes"]
    skipped_bytes = sum(e["size_bytes"] for e in entries if e["action"] == "skip")
    planned_bytes = sum(e["size_bytes"] for e in entries if e["action"] == "copy")
    plan = {
        "schema": "omics-migration-plan/v1",
        "generated_at": now_iso(),
        "mode": "dry-run",
        "source_root": str(src_root),
        "target_library": target_library or "",
        "inventory_csv": str(inv_path),
        "summary": {
            "rows": len(entries),
            "copy_rows": sum(1 for e in entries if e["action"] == "copy"),
            "skip_rows": sum(1 for e in entries if e["action"] == "skip"),
            "review_required_rows": sum(1 for e in entries if e["review_required"]),
            "planned_bytes": planned_bytes,
            "planned_gib": round(planned_bytes / 1024**3, 3),
            "skipped_bytes": skipped_bytes,
            "skipped_gib": round(skipped_bytes / 1024**3, 3),
            "missing_paths": sum(1 for e in entries for p in e["paths"] if not p["exists"]),
            "zone_totals": {k: {"rows": v["rows"], "size_bytes": v["size_bytes"], "gib": round(v["size_bytes"] / 1024**3, 3)} for k, v in zone_totals.items()},
            "overlapping_source_paths": len(overlaps),
        },
        "warnings": warnings,
        "overlaps": overlaps,
        "entries": entries,
    }
    return plan


def write_plan(plan: dict[str, Any], out_dir: str | os.PathLike[str]) -> tuple[Path, Path]:
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    json_path = out / "migration_plan.json"
    write_json(json_path, plan)
    s = plan["summary"]
    lines = [
        "# G 盘 → 新库迁移 dry-run 计划",
        "",
        f"- 生成时间：{plan['generated_at']}",
        f"- 源：`{plan['source_root']}`（只读，未修改）",
        f"- 目标库：`{plan.get('target_library') or '（未指定）'}`（本次不写入）",
        f"- 清单来源：`{plan['inventory_csv']}`",
        f"- 总条目：{s['rows']}；拟复制 {s['copy_rows']} 条（{s['planned_gib']} GiB）；跳过 {s['skip_rows']} 条（{s['skipped_gib']} GiB）；需复核 {s['review_required_rows']} 条；缺失源路径 {s['missing_paths']} 个。",
        "",
        "## 分区汇总",
        "",
        "| 目标分区 | 条目数 | 大小 (GiB) |",
        "|---|---:|---:|",
    ]
    for z, v in sorted(s["zone_totals"].items(), key=lambda kv: -kv[1]["size_bytes"]):
        lines.append(f"| `{z}` | {v['rows']} | {v['gib']} |")
    lines += ["", "## 需先复核 / 注意的条目", ""]
    flagged = [e for e in plan["entries"] if e["review_required"]]
    if flagged:
        for e in flagged:
            lines.append(f"- **{e['dataset_id']}**（{e['size_gib']} GiB，{e['zone']}）：{'；'.join(e['flags'])}")
    else:
        lines.append("（无）")
    lines += ["", "## 不迁入新库（跳过）", ""]
    skipped = [e for e in plan["entries"] if e["action"] == "skip"]
    if skipped:
        for e in skipped:
            lines.append(f"- {e['dataset_id']}：{e['category']}（{e['size_gib']} GiB）")
    else:
        lines.append("（无）")
    lines += ["", "## 说明", "", "- 本计划是 dry-run：只读源路径存在性并生成计划文件；不复制、不移动、不删除 G 盘内容。", "- 实际迁移前需确认标记的复核项、补齐标准元数据，并核对源数据是否有变化。", "- 完整逐条映射见同目录 `migration_plan.json`。", ""]
    md_path = out / "migration_plan.md"
    md_path.write_text("\n".join(lines), encoding="utf-8", newline="\n")
    return json_path, md_path
