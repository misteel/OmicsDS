# -*- coding: utf-8 -*-
"""Generate a read-only INDEX.xlsx workbook snapshot for a library."""

from __future__ import annotations

import os
import tempfile
from pathlib import Path
from typing import Iterable

from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

DATASET_COLUMNS = [
    ("dataset_id", "数据集 ID"),
    ("title", "名称"),
    ("data_type", "数据类型"),
    ("origin", "来源类型"),
    ("source", "来源"),
    ("accession", "Accession / 外部 ID"),
    ("assay", "Assay"),
    ("species", "物种"),
    ("paper_short", "来源论文"),
    ("local_state", "本地状态"),
    ("library_name", "所在库"),
    ("library_online", "库在线"),
    ("size_gib", "大小 GiB"),
    ("derived_asset_count", "可复用资产数"),
    ("updated_at", "更新时间"),
    ("tags_text", "标签"),
]

COMPONENT_COLUMNS = [
    ("dataset_id", "数据集 ID"),
    ("dataset_title", "数据集名称"),
    ("component_id", "组件 ID"),
    ("name", "组件 / 文件"),
    ("type", "类型"),
    ("purpose", "用途"),
    ("purpose_short", "简短用途"),
    ("scope", "范围"),
    ("local_status", "本地状态"),
    ("bundle_id", "本地 Bundle"),
    ("local_dir", "本地目录"),
    ("local_size_gib", "本地大小 GiB"),
    ("source_url", "来源链接"),
    ("notes", "备注"),
]

ASSET_COLUMNS = [
    ("asset_id", "资产 ID"),
    ("title", "名称"),
    ("description", "用途说明"),
    ("asset_type", "资产类型"),
    ("derived_from_text", "来源数据集"),
    ("project", "产生项目"),
    ("run", "产生 Run"),
    ("format", "格式"),
    ("size_gib", "大小 GiB"),
    ("status", "状态"),
    ("location", "位置"),
    ("created_at", "创建时间"),
    ("reuse_notes", "复用说明"),
]


def _write_sheet(ws, columns, rows: Iterable[dict]) -> None:
    headers = [h for _, h in columns]
    ws.append(headers)
    for cell in ws[1]:
        cell.font = Font(bold=True)
        cell.fill = PatternFill("solid", fgColor="DCE6F1")
        cell.alignment = Alignment(vertical="center")
    for row in rows:
        ws.append([row.get(k, "") for k, _ in columns])
    ws.freeze_panes = "A2"
    if ws.max_row >= 1:
        ws.auto_filter.ref = f"A1:{get_column_letter(len(headers))}{max(ws.max_row, 2)}"
    # Reasonable fixed widths; long text columns wrap.
    wrap_keys = {"paper_short", "tags_text", "purpose", "notes", "description", "reuse_notes", "name", "title", "derived_from_text"}
    for idx, (key, _) in enumerate(columns, start=1):
        width = 34 if key in wrap_keys else max(12, min(28, len(str(key)) + 10))
        ws.column_dimensions[get_column_letter(idx)].width = width
        if key in wrap_keys:
            for cell in ws[get_column_letter(idx)][1:]:
                cell.alignment = Alignment(wrap_text=True, vertical="top")
    ws.row_dimensions[1].height = 20


def write_index_xlsx(path: str | os.PathLike[str], datasets: list[dict], components: list[dict], assets: list[dict]) -> None:
    """Write INDEX.xlsx atomically. Lists are already flattened rows for one library."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    wb = Workbook()
    ws = wb.active
    ws.title = "Datasets"
    _write_sheet(ws, DATASET_COLUMNS, datasets)
    _write_sheet(wb.create_sheet("Components"), COMPONENT_COLUMNS, components)
    _write_sheet(wb.create_sheet("Derived_Assets"), ASSET_COLUMNS, assets)
    fd, tmp = tempfile.mkstemp(prefix=".index-", suffix=".xlsx", dir=str(path.parent))
    os.close(fd)
    try:
        wb.save(tmp)
        wb.close()
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


def build_index_rows(datasets: list[dict], assets: list[dict]) -> tuple[list[dict], list[dict], list[dict]]:
    """Flatten catalog records into the three INDEX sheets' row dicts."""
    ds_rows = []
    comp_rows = []
    for d in datasets:
        ds = {
            "dataset_id": d.get("dataset_id", ""),
            "title": d.get("title", ""),
            "data_type": d.get("data_type", ""),
            "origin": d.get("origin", ""),
            "source": d.get("source", ""),
            "accession": d.get("accession") or ", ".join(map(str, d.get("external_ids") or [])),
            "assay": d.get("assay", ""),
            "species": d.get("species", ""),
            "paper_short": d.get("paper_short", ""),
            "local_state": d.get("local_state", ""),
            "library_name": d.get("library_name", ""),
            "library_online": "是" if d.get("library_online") else "否（缓存）",
            "size_gib": d.get("size_gib", ""),
            "derived_asset_count": len(d.get("derived_assets") or []),
            "updated_at": d.get("updated_at", ""),
            "tags_text": ", ".join(map(str, d.get("tags") or [])),
        }
        ds_rows.append(ds)
        for c in d.get("components") or []:
            comp_rows.append({
                "dataset_id": d.get("dataset_id", ""),
                "dataset_title": d.get("title", ""),
                "component_id": c.get("component_id", ""),
                "name": c.get("name", ""),
                "type": c.get("type", ""),
                "purpose": c.get("purpose", ""),
                "purpose_short": c.get("purpose_short", ""),
                "scope": c.get("scope", ""),
                "local_status": c.get("local_status", ""),
                "bundle_id": c.get("bundle_id", ""),
                "local_dir": c.get("local_dir", ""),
                "local_size_gib": c.get("local_size_gib", ""),
                "source_url": c.get("source_url", ""),
                "notes": c.get("notes", ""),
            })
    asset_rows = [{**a, "derived_from_text": "; ".join(map(str, a.get("derived_from") or []))} for a in assets]
    return ds_rows, comp_rows, asset_rows
