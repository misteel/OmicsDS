# -*- coding: utf-8 -*-
"""Per-component local file ownership (``component_files.tsv``).

The legacy metadata only records one directory per component (``local_dir``),
which makes deletion ambiguous when components share or nest directories.  This
dataset-root file links each downloaded component to concrete files inside its
bundle::

    component_id | bundle_id | path

``path`` is relative to ``bundles/<bundle_id>/files/`` using forward slashes.
One physical file may be listed for several components; deletion must therefore
remove ownership of the target component and physically delete only files that
no other active component still references.
"""

from __future__ import annotations

import csv
import io
from pathlib import Path
from typing import Any, Iterable, Mapping

from .util import atomic_write_text

COMPONENT_FILES_NAME = "component_files.tsv"
COMPONENT_FILES_FIELDS = ["component_id", "bundle_id", "path"]
REQUIRED_FIELDS = tuple(COMPONENT_FILES_FIELDS)


class ComponentFilesError(Exception):
    """Malformed component-file ownership data."""


def _clean_identifier(value: Any, label: str, row_number: int) -> str:
    text = "" if value is None else str(value).strip()
    if not text:
        raise ComponentFilesError(f"component_files.tsv 第 {row_number} 行缺少 {label}")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in text):
        raise ComponentFilesError(f"component_files.tsv 第 {row_number} 行 {label} 含控制字符")
    if "/" in text or "\\" in text or text in {".", ".."}:
        raise ComponentFilesError(f"component_files.tsv 第 {row_number} 行 {label} 不合法：{text!r}")
    return text


def normalize_component_file_path(value: Any, *, row_number: int | None = None) -> str:
    """Validate and return a safe bundle-relative POSIX path."""
    where = f"component_files.tsv 第 {row_number} 行" if row_number is not None else "component_files.tsv"
    if value is None:
        raise ComponentFilesError(f"{where} path 为空")
    raw = str(value)
    if raw != raw.strip():
        raise ComponentFilesError(f"{where} path 首尾不能有空白：{raw!r}")
    if not raw:
        raise ComponentFilesError(f"{where} path 为空")
    if "\\" in raw:
        raise ComponentFilesError(f"{where} path 必须使用正斜杠：{raw!r}")
    if raw.startswith("/") or raw.endswith("/"):
        raise ComponentFilesError(f"{where} path 不能以斜杠开头或结尾：{raw!r}")
    if ":" in raw:
        raise ComponentFilesError(f"{where} path 不能包含盘符或冒号：{raw!r}")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in raw):
        raise ComponentFilesError(f"{where} path 含控制字符")
    parts = raw.split("/")
    if any(part in {"", ".", ".."} for part in parts):
        raise ComponentFilesError(f"{where} path 含空段、'.' 或 '..'：{raw!r}")
    return raw


def read_component_files(dataset_dir: str | Path) -> list[dict[str, str]]:
    """Read ``component_files.tsv``; a missing or header-only file means no rows."""
    path = Path(dataset_dir) / COMPONENT_FILES_NAME
    if not path.exists():
        return []
    try:
        text = path.read_text(encoding="utf-8-sig")
    except OSError as exc:
        raise ComponentFilesError(f"无法读取 {COMPONENT_FILES_NAME}: {exc}") from exc
    reader = csv.DictReader(io.StringIO(text, newline=""), delimiter="\t")
    fields = [str(name or "").strip() for name in (reader.fieldnames or [])]
    missing = [name for name in REQUIRED_FIELDS if name not in fields]
    if missing:
        raise ComponentFilesError(f"{COMPONENT_FILES_NAME} 缺少列：{', '.join(missing)}")
    rows: list[dict[str, str]] = []
    seen: set[tuple[str, str, str]] = set()
    for line_number, raw in enumerate(reader, start=2):
        if not any((value or "").strip() for value in raw.values() if isinstance(value, str)):
            continue
        component_id = _clean_identifier(raw.get("component_id"), "component_id", line_number)
        bundle_id = _clean_identifier(raw.get("bundle_id"), "bundle_id", line_number)
        rel_path = normalize_component_file_path(raw.get("path"), row_number=line_number)
        key = (component_id, bundle_id, rel_path)
        if key in seen:
            raise ComponentFilesError(
                f"{COMPONENT_FILES_NAME} 第 {line_number} 行重复：{component_id} / {bundle_id} / {rel_path}"
            )
        seen.add(key)
        rows.append({"component_id": component_id, "bundle_id": bundle_id, "path": rel_path})
    return rows


def write_component_files(dataset_dir: str | Path, rows: Iterable[Mapping[str, Any]]) -> None:
    """Atomically write ownership rows; the header is always present."""
    normalized: list[dict[str, str]] = []
    seen: set[tuple[str, str, str]] = set()
    for index, row in enumerate(rows, start=1):
        component_id = _clean_identifier(row.get("component_id"), "component_id", index + 1)
        bundle_id = _clean_identifier(row.get("bundle_id"), "bundle_id", index + 1)
        rel_path = normalize_component_file_path(row.get("path"), row_number=index + 1)
        key = (component_id, bundle_id, rel_path)
        if key in seen:
            raise ComponentFilesError(f"{COMPONENT_FILES_NAME} 重复行：{component_id} / {bundle_id} / {rel_path}")
        seen.add(key)
        normalized.append({"component_id": component_id, "bundle_id": bundle_id, "path": rel_path})
    out = io.StringIO(newline="")
    writer = csv.DictWriter(out, fieldnames=COMPONENT_FILES_FIELDS, delimiter="\t", lineterminator="\n")
    writer.writeheader()
    writer.writerows(normalized)
    atomic_write_text(Path(dataset_dir) / COMPONENT_FILES_NAME, out.getvalue())


def files_for_component(
    rows: Iterable[Mapping[str, Any]], component_id: str, bundle_id: str | None = None
) -> list[dict[str, str]]:
    """Return normalized ownership rows for one component (optionally one bundle)."""
    ident = str(component_id or "").strip()
    wanted_bundle = str(bundle_id).strip() if bundle_id is not None else None
    result: list[dict[str, str]] = []
    for row in rows:
        if str(row.get("component_id") or "").strip() != ident:
            continue
        row_bundle = str(row.get("bundle_id") or "").strip()
        if wanted_bundle is not None and row_bundle != wanted_bundle:
            continue
        result.append({"component_id": ident, "bundle_id": row_bundle, "path": normalize_component_file_path(row.get("path"))})
    return result
