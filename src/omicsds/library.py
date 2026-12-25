# -*- coding: utf-8 -*-
"""Library (storage root) creation, marker reading and registration."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from .excel import write_index_xlsx
from .registry import add_library_record, find_registered, load_registry, save_registry
from .util import dump_yaml, load_yaml, new_id, now_iso, resolve_path

LIBRARY_SCHEMA = "omics-library/v1"
MARKER_DIR = ".omics-library"
MARKER_NAME = "library.yaml"
LIBRARY_DIRS = [
    "datasets/public",
    "datasets/own",
    "derived",
    "references",
    "staging",
    "legacy",
]

LIBRARY_README = """# 组学数据主库

- 库名：{name}
- 库 ID：{library_id}
- 创建时间：{created_at}

## 目录

- `datasets/public/<dataset_id>/`：作者/公共来源的整套数据（原始、作者预处理、结果等放在一起）
- `datasets/own/<dataset_id>/`：自测/合作等自有来源的原始交付包（保留原结构）
- `derived/<asset_id>/`：我们自产、稳定、大型、可复用的早期处理资产
- `references/`：基因组、索引、注释等共享参考
- `staging/`：下载与处理临时区，完成后清理
- `legacy/`：从旧盘迁入的非交付型旧分析产物（只读归档）
- `INDEX.xlsx`：本库自动生成的只读总览（Datasets / Components / Derived_Assets）

详细说明见项目仓库 docs/。本库由 omicsds 管理；请不要手工改名或移动数据目录。
"""


class LibraryError(Exception):
    """User-facing library operation error."""


def marker_path(root: str | os.PathLike[str]) -> Path:
    return Path(root) / MARKER_DIR / MARKER_NAME


def read_marker(root: str | os.PathLike[str]) -> dict[str, Any] | None:
    p = marker_path(root)
    if not p.exists():
        return None
    try:
        data = load_yaml(p) or {}
    except Exception as exc:  # malformed marker should be surfaced as unreadable
        raise LibraryError(f"cannot parse library marker {p}: {exc}") from exc
    if not isinstance(data, dict) or not data.get("id") or data.get("schema") != LIBRARY_SCHEMA:
        raise LibraryError(f"invalid library marker: {p}")
    return data


def _overlaps(a: Path, b: Path) -> bool:
    """True if paths are equal or one is nested inside the other."""
    try:
        a.relative_to(b)
        return True
    except ValueError:
        pass
    try:
        b.relative_to(a)
        return True
    except ValueError:
        return False


def create_library(root: str | os.PathLike[str], name: str, *, library_id: str | None = None, role: str = "other", home: str | os.PathLike[str] | None = None, set_default: bool | None = None) -> dict[str, Any]:
    """Create an empty library by initializing directories and a marker. No data is copied."""
    name = (name or "").strip()
    if not name:
        raise LibraryError("library name must not be empty")
    target = resolve_path(root)
    registry = load_registry(home)

    # Do not create inside, around, or on top of an already registered library.
    for rec in registry.get("libraries", []):
        if rec.get("path"):
            if _overlaps(target, resolve_path(rec["path"])):
                raise LibraryError(f"path overlaps with registered library '{rec.get('name')}' ({rec.get('path')})")

    if target.exists():
        if not target.is_dir():
            raise LibraryError(f"target exists and is not a directory: {target}")
        if marker_path(target).exists():
            raise LibraryError(f"target is already a library: {target}. Use 'library register' instead.")
        existing = [p for p in target.iterdir() if p.name not in {"$RECYCLE.BIN", "System Volume Information"}]
        if existing:
            raise LibraryError(f"target directory is not empty: {target}. Choose an empty directory (e.g. a new 'OmicsStore' folder).")
    else:
        target.mkdir(parents=True, exist_ok=True)

    if library_id is None:
        while True:
            library_id = new_id("LIB")
            if not find_registered(registry, library_id=library_id):
                break
    elif find_registered(registry, library_id=library_id):
        raise LibraryError(f"library id already registered: {library_id}")

    created_at = now_iso()
    for rel in LIBRARY_DIRS:
        (target / rel).mkdir(parents=True, exist_ok=True)

    marker = {
        "schema": LIBRARY_SCHEMA,
        "id": library_id,
        "name": name,
        "role": role,
        "created_at": created_at,
    }
    dump_yaml(marker_path(target), marker)
    (target / "README.md").write_text(LIBRARY_README.format(name=name, library_id=library_id, created_at=created_at), encoding="utf-8", newline="\n")
    write_index_xlsx(target / "INDEX.xlsx", [], [], [])

    record = {"id": library_id, "name": name, "path": str(target), "role": role, "added_at": created_at, "last_seen": created_at}
    make_default = True if set_default is None and not registry.get("libraries") else bool(set_default)
    add_library_record(registry, record, make_default=make_default)
    save_registry(registry, home)
    return {"library": record, "marker": marker, "created": True}


def register_library(root: str | os.PathLike[str], *, home: str | os.PathLike[str] | None = None, set_default: bool = False) -> dict[str, Any]:
    """Register an existing library (marker already present) without modifying its contents."""
    target = resolve_path(root)
    marker = read_marker(target)
    if not marker:
        raise LibraryError(f"not a library (missing {MARKER_DIR}/{MARKER_NAME}): {target}")
    registry = load_registry(home)
    same_id = find_registered(registry, library_id=marker["id"])
    if same_id and resolve_path(same_id.get("path", "")) != target:
        # Same library ID moved to a new path (e.g. drive letter changed). Update registration.
        same_id["path"] = str(target)
        same_id["name"] = marker.get("name", same_id.get("name", marker["id"]))
    record = {
        "id": marker["id"],
        "name": marker.get("name", marker["id"]),
        "path": str(target),
        "role": marker.get("role", "other"),
        "added_at": (same_id or {}).get("added_at") or marker.get("created_at") or now_iso(),
        "last_seen": now_iso(),
    }
    add_library_record(registry, record, make_default=set_default)
    save_registry(registry, home)
    return {"library": record, "marker": marker, "created": same_id is None}


def set_default_library(library_id: str, *, home: str | os.PathLike[str] | None = None) -> None:
    registry = load_registry(home)
    if not find_registered(registry, library_id=library_id):
        raise LibraryError(f"library not registered: {library_id}")
    registry["default_library"] = library_id
    save_registry(registry, home)


def probe_library(record: dict[str, Any]) -> tuple[bool, str | None]:
    """Check whether a registered library is currently available and has a matching marker."""
    p = record.get("path")
    if not p:
        return False, "no path registered"
    root = Path(p)
    if not root.exists():
        return False, "path not found (disk not connected?)"
    try:
        marker = read_marker(root)
    except LibraryError as exc:
        return False, str(exc)
    if not marker:
        return False, "library marker not found at registered path"
    if marker.get("id") != record.get("id"):
        return False, f"marker id mismatch: found {marker.get('id')}, expected {record.get('id')}"
    return True, None
