# -*- coding: utf-8 -*-
"""Promote a stable, reusable early-stage output from a project workspace into a library's derived/ area."""

from __future__ import annotations

import csv
import os
import uuid
from pathlib import Path, PurePosixPath
from typing import Any

from .transfer import TransferError, _copy_source, _write_manifest, refresh_dataset_readme
from .util import dump_yaml, is_link_like, long_path, new_id, now_iso, remove_tree, with_library_lock


@with_library_lock("library_root")
def add_derived_asset(
    library_root: str | os.PathLike[str],
    source_path: str | os.PathLike[str],
    *,
    asset_id: str | None = None,
    title: str,
    description: str,
    asset_type: str,
    derived_from: list[str] | None = None,
    project: str = "",
    run: str = "",
    fmt: str = "",
    status: str = "validated",
    reuse_notes: str = "",
    verify: bool = True,
) -> dict[str, Any]:
    """Copy source into derived/<asset_id>/files, SHA-256 verify, write asset.yaml + manifest.tsv.

    The source is only read; the caller (Agent/Skill) may remove workspace copies after user confirmation.
    """
    if not (title or "").strip():
        raise TransferError("title must not be empty")
    if not (description or "").strip():
        raise TransferError("description must not be empty")
    if not (asset_type or "").strip():
        raise TransferError("asset_type must not be empty")
    derived = [str(x) for x in (derived_from or []) if str(x).strip()]
    if not derived:
        raise TransferError("at least one --derived-from dataset ID is required")
    lib = Path(library_root)
    if not (lib / ".omics-library" / "library.yaml").exists():
        raise TransferError(f"target is not a library: {lib}")
    src = Path(source_path).expanduser().resolve(strict=False)
    if not src.exists():
        raise TransferError(f"source path not found: {src}")
    if is_link_like(src):
        raise TransferError(f"symlink or junction sources are not supported: {src}")
    if asset_id is None:
        while True:
            asset_id = new_id("ART")
            if not (lib / "derived" / asset_id).exists():
                break
    final_dir = lib / "derived" / asset_id
    if final_dir.exists():
        raise TransferError(f"derived asset already exists, refusing to overwrite: {final_dir}")
    tmp_dir = lib / "staging" / f"asset-{asset_id}-{uuid.uuid4().hex[:8]}"
    tmp_dir.mkdir(parents=True, exist_ok=False)
    try:
        files_dir = tmp_dir / "files"
        files_dir.mkdir(parents=True, exist_ok=True)
        records: list[dict] = []
        if src.is_dir():
            # copy directory contents directly under files/
            with os.scandir(long_path(src)) as it:
                entries = sorted(list(it), key=lambda e: e.name)
            for e in entries:
                _copy_source(Path(e.path), files_dir / e.name, PurePosixPath(e.name), records, verify)
        else:
            _copy_source(src, files_dir / src.name, PurePosixPath(src.name), records, verify)
        records.sort(key=lambda r: r["path"])
        total = sum(r["size_bytes"] for r in records)
        if not records:
            raise TransferError(f"no files copied from {src}")
        _write_manifest(tmp_dir / "manifest.tsv", records)
        produced_by: dict[str, str] = {}
        if project:
            produced_by["project"] = project
        if run:
            produced_by["run"] = run
        asset = {
            "schema": "omics-derived-asset/v1",
            "id": asset_id,
            "title": title.strip(),
            "description": description.strip(),
            "asset_type": asset_type.strip(),
            "derived_from": derived,
            "produced_by": produced_by,
            "format": fmt.strip(),
            "size_gib": round(total / 1024**3, 4),
            "files_count": len(records),
            "files_manifest": "manifest.tsv",
            "status": status,
            "created_at": now_iso(),
            "reuse_notes": reuse_notes.strip(),
            "validation": "sha256 verified on copy" if verify else "copied without hash verification",
        }
        dump_yaml(tmp_dir / "asset.yaml", asset)
        (tmp_dir / "README.md").write_text(
            f"# {asset_id} — {asset['title']}\n\n{asset['description']}\n\n"
            f"- 类型：{asset['asset_type']}\n- 来源数据集：{', '.join(derived)}\n"
            f"- 产生项目/run：{project or '—'} / {run or '—'}\n- 状态：{status}\n"
            f"- 大小：{asset['size_gib']} GiB（{len(records)} 个文件）\n"
            + (f"- 复用说明：{reuse_notes}\n" if reuse_notes else "")
            + "\n> 本文件由 omicsds 从 asset.yaml 生成；逐文件哈希见 manifest.tsv。\n",
            encoding="utf-8", newline="\n",
        )
        final_dir.parent.mkdir(parents=True, exist_ok=True)
        os.replace(long_path(tmp_dir), long_path(final_dir))
        readme_warnings: list[str] = []
        for dataset_id in derived:
            ds_dir = None
            for origin in ("public", "own"):
                candidate = lib / "datasets" / origin / dataset_id
                if candidate.is_dir():
                    ds_dir = candidate
                    break
            if ds_dir is None:
                continue
            try:
                from .removal import _scan_derived_assets

                _, readme_assets, asset_warnings = _scan_derived_assets(lib, dataset_id)
                refresh_dataset_readme(ds_dir, assets=readme_assets)
                readme_warnings.extend(asset_warnings)
            except Exception as exc:
                readme_warnings.append(f"无法重建数据集 {dataset_id} 的 README：{exc}")
        return {
            "asset_id": asset_id,
            "library": str(lib),
            "relative_path": f"derived/{asset_id}",
            "files": len(records),
            "bytes": total,
            "sha256_verified": bool(verify),
            "status": status,
            "derived_from": derived,
            "warnings": readme_warnings,
        }
    except Exception as exc:
        if tmp_dir.exists():
            try:
                remove_tree(tmp_dir)
            except OSError as cleanup_exc:
                raise TransferError(f"{exc}; cleanup failed for {tmp_dir}: {cleanup_exc}") from exc
        raise
