# -*- coding: utf-8 -*-
"""Per-component local content ownership (``component_files.tsv``).

The legacy metadata only records one directory per component (``local_dir``),
which makes deletion ambiguous when components overlap.  This dataset-root file
links each downloaded component to concrete files inside its bundle::

    component_id | bundle_id | path

``path`` is relative to ``bundles/<bundle_id>/files/`` using forward slashes.
The ownership model is deliberately strict:

* a component contains exactly one file or one folder.  A component with a
  single row owns that file; a component with several rows owns their common
  parent folder as its content root;
* every physical file belongs to exactly one component, and a component may
  only appear in one bundle;
* content roots of different components in the same bundle must not be equal,
  nested or overlapping.  Sibling roots under a common parent folder are fine
  (for example two single-file components living in the same directory);
* deleting a component physically removes all files that form its root and
  frees their space; the component entry itself stays in the dataset shell as
  ``not_downloaded``.
"""

from __future__ import annotations

import csv
import io
from pathlib import Path
from typing import Any, Iterable, Mapping

from .util import atomic_write_text, fs_path_key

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


def derive_component_root(paths: Iterable[Any]) -> dict[str, str]:
    """Return the single content root (``file`` or ``dir``) for a component's files.

    One file means the component owns that file.  Two or more files must all
    live under one common parent folder, which becomes the component's folder
    root (an empty path means the bundle's ``files/`` root).  Paths inside one
    component may not be nested inside each other.
    """
    normalized = [normalize_component_file_path(value) for value in paths]
    if not normalized:
        raise ComponentFilesError("无法推导组件内容根：归属文件为空")
    # Keep the first original spelling for display, but compare paths with the
    # filesystem equivalence key (case-insensitive on Windows).
    by_key: dict[str, str] = {}
    for value in normalized:
        key = fs_path_key(value)
        if key in by_key:
            raise ComponentFilesError(
                f"组件内容根包含重复文件路径（大小写等价）：{by_key[key]} 与 {value}"
            )
        by_key[key] = value
    unique_keys = sorted(by_key)
    # Check ancestors through a set instead of comparing every pair. Large
    # components can own tens of thousands of files; the previous quadratic
    # scan made a routine catalog refresh take about a minute.
    key_set = set(unique_keys)
    for child in unique_keys:
        parts = child.split("/")
        for cut in range(1, len(parts)):
            parent = "/".join(parts[:cut])
            if parent in key_set:
                raise ComponentFilesError(
                    f"同一组件的文件路径不能互相嵌套：{by_key[parent]} 是 {by_key[child]} 的上级路径"
                )
    if len(unique_keys) == 1:
        return {"path": by_key[unique_keys[0]], "kind": "file"}
    common = unique_keys[0].split("/")[:-1]
    for key in unique_keys[1:]:
        parts = key.split("/")[:-1]
        length = 0
        while length < len(common) and length < len(parts) and common[length] == parts[length]:
            length += 1
        common = common[:length]
    if not common:
        return {"path": "", "kind": "dir"}
    display_parts = by_key[unique_keys[0]].split("/")
    return {"path": "/".join(display_parts[: len(common)]), "kind": "dir"}


def content_roots_overlap(first: Mapping[str, Any], second: Mapping[str, Any]) -> bool:
    """True when two content roots are equal or one contains the other."""
    first_path = fs_path_key(first.get("path"))
    second_path = fs_path_key(second.get("path"))
    if first_path == second_path:
        return True
    if not first_path or not second_path:
        return True
    return (
        first_path.startswith(second_path + "/")
        or second_path.startswith(first_path + "/")
    )


def _display_root(root: Mapping[str, Any]) -> str:
    kind = "文件" if root.get("kind") == "file" else "文件夹"
    path = str(root.get("path") or "")
    return f"{path or '（bundle 根目录）'}（{kind}）"


def _validate_grouping(rows: list[dict[str, str]]) -> None:
    """Enforce one content root per component and non-overlapping roots per bundle."""
    component_bundles: dict[str, str] = {}
    groups: dict[tuple[str, str], list[str]] = {}
    bundle_display: dict[str, str] = {}
    for row in rows:
        component_id = row["component_id"]
        bundle_id = row["bundle_id"]
        previous_bundle = component_bundles.setdefault(component_id, bundle_id)
        if fs_path_key(previous_bundle) != fs_path_key(bundle_id):
            raise ComponentFilesError(
                f"{COMPONENT_FILES_NAME}：组件 {component_id} 同时归属多个 bundle"
                f"（{previous_bundle}、{bundle_id}）；一个组件只能包含一个文件或文件夹，"
                "不能跨 bundle 归属。"
            )
        bundle_key = fs_path_key(bundle_id)
        bundle_display.setdefault(bundle_key, bundle_id)
        groups.setdefault((bundle_key, component_id), []).append(row["path"])

    roots_by_bundle: dict[str, dict[str, dict[str, str]]] = {}
    for (bundle_key, component_id), paths in groups.items():
        bundle_id = bundle_display.get(bundle_key, bundle_key)
        try:
            root = derive_component_root(paths)
        except ComponentFilesError as exc:
            raise ComponentFilesError(
                f"{COMPONENT_FILES_NAME} 组件 {component_id}（bundle {bundle_id}）：{exc}"
            ) from exc
        roots_by_bundle.setdefault(bundle_key, {})[component_id] = root

    for bundle_key, roots in roots_by_bundle.items():
        bundle_id = bundle_display.get(bundle_key, bundle_key)
        items = sorted(roots.items())
        for index, (first_id, first_root) in enumerate(items):
            for second_id, second_root in items[index + 1 :]:
                if content_roots_overlap(first_root, second_root):
                    raise ComponentFilesError(
                        f"{COMPONENT_FILES_NAME}：组件 {first_id} 的内容根 {_display_root(first_root)} "
                        f"与组件 {second_id} 的内容根 {_display_root(second_root)} 相等或互相嵌套"
                        f"（bundle {bundle_id}）；一个组件只能是一个文件或文件夹，"
                        "不同组件的内容不能相等、嵌套或互相关联。"
                    )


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
    seen_files: set[tuple[str, str]] = set()
    for line_number, raw in enumerate(reader, start=2):
        if not any((value or "").strip() for value in raw.values() if isinstance(value, str)):
            continue
        component_id = _clean_identifier(raw.get("component_id"), "component_id", line_number)
        bundle_id = _clean_identifier(raw.get("bundle_id"), "bundle_id", line_number)
        rel_path = normalize_component_file_path(raw.get("path"), row_number=line_number)
        key = (fs_path_key(bundle_id), fs_path_key(rel_path))
        if key in seen_files:
            raise ComponentFilesError(
                f"{COMPONENT_FILES_NAME} 第 {line_number} 行：文件 {rel_path} 重复归属或重复行"
                f"（{bundle_id}；每个文件只能归属一个组件）"
            )
        seen_files.add(key)
        rows.append({"component_id": component_id, "bundle_id": bundle_id, "path": rel_path})
    _validate_grouping(rows)
    return rows


def write_component_files(dataset_dir: str | Path, rows: Iterable[Mapping[str, Any]]) -> None:
    """Atomically write ownership rows; the header is always present."""
    normalized: list[dict[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for index, row in enumerate(rows, start=1):
        component_id = _clean_identifier(row.get("component_id"), "component_id", index + 1)
        bundle_id = _clean_identifier(row.get("bundle_id"), "bundle_id", index + 1)
        rel_path = normalize_component_file_path(row.get("path"), row_number=index + 1)
        key = (fs_path_key(bundle_id), fs_path_key(rel_path))
        if key in seen:
            raise ComponentFilesError(
                f"{COMPONENT_FILES_NAME} 文件重复归属或重复行：{bundle_id} / {rel_path}（每个文件只能归属一个组件）"
            )
        seen.add(key)
        normalized.append({"component_id": component_id, "bundle_id": bundle_id, "path": rel_path})
    _validate_grouping(normalized)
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
        if wanted_bundle is not None and fs_path_key(row_bundle) != fs_path_key(wanted_bundle):
            continue
        result.append({"component_id": ident, "bundle_id": row_bundle, "path": normalize_component_file_path(row.get("path"))})
    return result
