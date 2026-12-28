# -*- coding: utf-8 -*-
"""Safe removal of local content and restorable dataset shells (library trash).

This module never imports the catalog: callers (CLI/plugin) refresh caches after a
successful mutation.  Destructive operations validate paths first and prefer
same-volume atomic renames.  Component content deletion is staged so a metadata
write failure can put both files and metadata back.
"""

from __future__ import annotations

import csv
import io
import math
import os
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Iterable, Sequence

from .component_files import (
    COMPONENT_FILES_NAME,
    ComponentFilesError,
    content_roots_overlap,
    derive_component_root,
    normalize_component_file_path,
    read_component_files,
    write_component_files,
)
from .transfer import _local_state, local_size_gib, render_dataset_readme
from .util import (
    atomic_write_text,
    dump_yaml,
    fs_path_key,
    is_link_like as _is_link_like,
    load_yaml,
    long_path,
    new_id,
    now_iso,
    remove_tree,
    with_library_lock,
)

TRASH_SCHEMA = "omics-trash/v1"
ACTIVE_STATUSES = frozenset({"downloaded", "partial"})
DATASET_ORIGINS = ("public", "own")
COMPONENT_REQUIRED = ("component_id", "local_status", "bundle_id", "local_dir", "local_size_gib")


class RemovalError(Exception):
    """User-facing error for a refused or failed safe-removal operation."""


# ---------------------------------------------------------------------------
# Path and metadata primitives
# ---------------------------------------------------------------------------


def _safe_segment(value: Any, label: str) -> str:
    """Validate one user-supplied path segment (dataset id, bundle id, trash id)."""
    text = "" if value is None else str(value)
    if not text:
        raise RemovalError(f"{label} must not be empty")
    if text in {".", ".."} or text.endswith(".") or text.endswith(" "):
        raise RemovalError(f"unsafe {label}: {text!r}")
    if any(ch in text for ch in "/\\\x00") or any(ord(ch) < 32 for ch in text):
        raise RemovalError(f"unsafe {label}: {text!r}")
    if any(ch in text for ch in '<>:"|?*'):
        raise RemovalError(f"unsafe {label}: {text!r}")
    return text


def _normalize_local_dir(value: Any, *, label: str) -> str:
    """Normalise local_dir to a safe bundle/files-relative POSIX path.

    Empty string means the bundle/files root.  Parent traversal and Windows
    reserved/invalid path characters are refused; '.' segments are dropped.
    """
    raw = "" if value is None else str(value).strip().replace("\\", "/")
    raw = raw.strip("/")
    if raw in ("", "."):
        return ""
    parts: list[str] = []
    for segment in raw.split("/"):
        if segment in ("", "."):
            continue
        if segment == "..":
            raise RemovalError(f"unsafe {label}: local_dir must not contain '..' ({value!r})")
        if "\x00" in segment or any(ord(ch) < 32 for ch in segment):
            raise RemovalError(f"unsafe {label}: invalid control character in local_dir ({value!r})")
        if (
            ":" in segment
            or any(ch in segment for ch in '<>"|?*')
            or segment.endswith(".")
            or segment.endswith(" ")
        ):
            raise RemovalError(f"unsafe {label}: invalid local_dir segment {segment!r}")
        parts.append(segment)
    return "/".join(parts)


def _dir_covers(parent: str, child: str) -> bool:
    """True when parent is the same directory or an ancestor of child."""
    parent_key = fs_path_key(parent)
    child_key = fs_path_key(child)
    return parent_key == "" or child_key == parent_key or child_key.startswith(parent_key + "/")


def _dirs_overlap(a: str, b: str) -> bool:
    return _dir_covers(a, b) or _dir_covers(b, a)


def _dir_sort_key(value: str) -> tuple[int, str]:
    return (0 if value == "" else 1, value)


def _within(real: Path, base: Path) -> bool:
    try:
        real.relative_to(base)
        return True
    except ValueError:
        return False


def _ensure_real_inside(path: Path, base: Path, label: str) -> Path:
    try:
        real = Path(long_path(path)).resolve(strict=True)
        base_real = Path(long_path(base)).resolve(strict=True)
    except OSError as exc:
        raise RemovalError(f"{label} not found or inaccessible: {path} ({exc})") from exc
    if not _within(real, base_real):
        raise RemovalError(f"{label} resolves outside the allowed root: {path} -> {real}")
    return real


def _assert_no_links(base: Path, parts: Sequence[str]) -> Path:
    current = Path(base)
    for part in parts:
        current = current / part
        if os.path.lexists(long_path(current)) and _is_link_like(current):
            raise RemovalError(f"refusing symbolic link or junction in path: {current}")
    return current


def _ensure_dir_under(root: Path, parts: Sequence[str], label: str) -> Path:
    """Create/validate a directory chain below an already-resolved library root."""
    current = Path(root)
    for part in parts:
        current = current / part
        if os.path.lexists(long_path(current)):
            if _is_link_like(current):
                raise RemovalError(f"refusing symbolic link or junction for {label}: {current}")
            if not current.is_dir():
                raise RemovalError(f"{label} is not a directory: {current}")
        else:
            try:
                current.mkdir()
            except OSError as exc:
                raise RemovalError(f"cannot create {label} {current}: {exc}") from exc
    return current


def _atomic_rename(src: Path, dst: Path) -> None:
    if os.path.lexists(long_path(dst)):
        raise RemovalError(f"target already exists, refusing to overwrite: {dst}")
    try:
        Path(long_path(dst.parent)).mkdir(parents=True, exist_ok=True)
        os.rename(long_path(src), long_path(dst))
    except OSError as exc:
        raise RemovalError(f"failed to move {src} -> {dst}: {exc}") from exc


def _read_bytes(path: Path) -> bytes:
    with open(long_path(path), "rb") as fh:
        return fh.read()


def _atomic_write_bytes(path: Path, data: bytes) -> None:
    path = Path(path)
    Path(long_path(path.parent)).mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    try:
        with open(long_path(tmp), "wb") as fh:
            fh.write(data)
        os.replace(long_path(tmp), long_path(path))
    except Exception:
        try:
            if os.path.lexists(long_path(tmp)):
                os.unlink(long_path(tmp))
        except OSError:
            pass
        raise


def _library_context(library_root: str | os.PathLike[str]) -> tuple[Path, dict[str, Any]]:
    if library_root is None or not str(library_root).strip():
        raise RemovalError("library_root must not be empty")
    try:
        root = Path(library_root).expanduser().resolve(strict=True)
    except OSError as exc:
        raise RemovalError(f"library path not found: {library_root}") from exc
    if not root.is_dir():
        raise RemovalError(f"library path is not a directory: {root}")
    _assert_no_links(root, [".omics-library", "library.yaml"])
    marker = root / ".omics-library" / "library.yaml"
    if not marker.is_file():
        raise RemovalError(f"not a library (missing .omics-library/library.yaml): {root}")
    try:
        doc = load_yaml(marker)
    except Exception as exc:
        raise RemovalError(f"cannot parse library marker {marker}: {exc}") from exc
    if not isinstance(doc, dict) or not str(doc.get("id") or "").strip():
        raise RemovalError(f"invalid library marker (missing id): {marker}")
    return root, doc


def _get_trash_root(root: Path, *, create: bool) -> Path:
    _assert_no_links(root, [".omics-library"])
    omics_dir = root / ".omics-library"
    if not omics_dir.is_dir():
        raise RemovalError(f"library marker directory is missing: {omics_dir}")
    _assert_no_links(omics_dir, ["trash"])
    trash_root = omics_dir / "trash"
    if os.path.lexists(long_path(trash_root)):
        if _is_link_like(trash_root) or not trash_root.is_dir():
            raise RemovalError(f"library trash path is not a real directory: {trash_root}")
    elif create:
        try:
            trash_root.mkdir()
        except OSError as exc:
            raise RemovalError(f"cannot create library trash directory {trash_root}: {exc}") from exc
    return trash_root


def _new_trash_id(trash_root: Path) -> str:
    for _ in range(20):
        candidate = new_id("TRASH")
        if not os.path.lexists(long_path(trash_root / candidate)):
            return candidate
    raise RemovalError("cannot allocate a unique trash id")


def _locate_dataset(root: Path, dataset_id: Any) -> dict[str, Any]:
    dataset_id = "" if dataset_id is None else str(dataset_id)
    _safe_segment(dataset_id, "dataset_id")
    hits: list[tuple[str, Path]] = []
    for origin in DATASET_ORIGINS:
        candidate = _assert_no_links(root, ["datasets", origin, dataset_id])
        if os.path.lexists(long_path(candidate)):
            hits.append((origin, candidate))
    if not hits:
        raise RemovalError(f"dataset not found in library: {dataset_id}")
    if len(hits) > 1:
        raise RemovalError(
            f"dataset id is ambiguous in this library (exists under both public and own): {dataset_id}"
        )
    origin, ds_dir = hits[0]
    if _is_link_like(ds_dir) or not ds_dir.is_dir():
        raise RemovalError(f"dataset path is not a real directory: {ds_dir}")
    _ensure_real_inside(ds_dir, root, "dataset directory")
    yaml_path = ds_dir / "dataset.yaml"
    if _is_link_like(yaml_path):
        raise RemovalError(f"refusing symbolic link dataset.yaml: {yaml_path}")
    if not yaml_path.is_file():
        raise RemovalError(f"dataset.yaml is missing: {yaml_path}")
    try:
        doc = load_yaml(yaml_path)
    except Exception as exc:
        raise RemovalError(f"cannot parse {yaml_path}: {exc}") from exc
    if not isinstance(doc, dict):
        raise RemovalError(f"dataset.yaml is not a mapping: {yaml_path}")
    if str(doc.get("id") or "") != dataset_id:
        raise RemovalError(
            f"dataset.yaml id {doc.get('id')!r} does not match directory name {dataset_id!r}"
        )
    return {
        "origin": origin,
        "ds_dir": ds_dir,
        "doc": doc,
        "relative_path": f"datasets/{origin}/{dataset_id}",
    }


def _read_component_table(path: Path) -> tuple[list[str], list[dict[str, str]]]:
    if _is_link_like(path):
        raise RemovalError(f"refusing symbolic link components.tsv: {path}")
    if not os.path.lexists(long_path(path)):
        raise RemovalError(f"missing components.tsv: {path}")
    if not os.path.isfile(long_path(path)):
        raise RemovalError(f"components.tsv is not a file: {path}")
    try:
        with open(long_path(path), "r", encoding="utf-8-sig", newline="") as fh:
            reader = csv.DictReader(fh, delimiter="\t")
            fieldnames = list(reader.fieldnames or [])
            if not fieldnames:
                raise RemovalError(f"components.tsv has no header: {path}")
            if len(set(fieldnames)) != len(fieldnames):
                raise RemovalError(f"components.tsv has duplicate columns: {path}")
            missing = [name for name in COMPONENT_REQUIRED if name not in fieldnames]
            if missing:
                raise RemovalError(f"components.tsv is missing required columns {missing}: {path}")
            rows: list[dict[str, str]] = []
            for raw in reader:
                if None in raw:
                    raise RemovalError(f"components.tsv row has more fields than the header: {path}")
                row = {key: ("" if raw.get(key) is None else str(raw.get(key))) for key in fieldnames}
                if not any(value.strip() for value in row.values()):
                    continue
                rows.append(row)
    except RemovalError:
        raise
    except Exception as exc:
        raise RemovalError(f"cannot read components.tsv {path}: {exc}") from exc
    return fieldnames, rows


def _write_component_table(path: Path, fieldnames: Sequence[str], rows: Iterable[dict[str, str]]) -> None:
    buf = io.StringIO(newline="")
    writer = csv.DictWriter(buf, fieldnames=list(fieldnames), delimiter="\t", lineterminator="\n")
    writer.writeheader()
    for row in rows:
        writer.writerow({key: "" if row.get(key) is None else str(row.get(key)) for key in fieldnames})
    atomic_write_text(path, buf.getvalue())


def _read_manifest(path: Path) -> tuple[list[str], list[dict[str, str]]]:
    if _is_link_like(path):
        raise RemovalError(f"refusing symbolic link manifest.tsv: {path}")
    if not os.path.lexists(long_path(path)):
        raise RemovalError(f"missing manifest.tsv: {path}")
    if not os.path.isfile(long_path(path)):
        raise RemovalError(f"manifest.tsv is not a file: {path}")
    try:
        with open(long_path(path), "r", encoding="utf-8-sig", newline="") as fh:
            reader = csv.DictReader(fh, delimiter="\t")
            fields = list(reader.fieldnames or [])
            if "path" not in fields:
                raise ValueError("manifest.tsv has no 'path' column")
            if len(set(fields)) != len(fields):
                raise ValueError("manifest.tsv has duplicate columns")
            rows: list[dict[str, str]] = []
            for raw in reader:
                if None in raw:
                    raise ValueError("row has more fields than the header")
                row = {key: ("" if raw.get(key) is None else str(raw.get(key))) for key in fields}
                if not any(value.strip() for value in row.values()):
                    continue
                rows.append(row)
    except RemovalError:
        raise
    except Exception as exc:
        raise RemovalError(f"cannot read manifest.tsv {path}: {exc}") from exc
    return fields, rows


def _write_manifest(path: Path, fields: Sequence[str], rows: Iterable[dict[str, str]]) -> None:
    buf = io.StringIO(newline="")
    writer = csv.DictWriter(buf, fieldnames=list(fields), delimiter="\t", lineterminator="\n")
    writer.writeheader()
    for row in rows:
        writer.writerow({key: "" if row.get(key) is None else str(row.get(key)) for key in fields})
    atomic_write_text(path, buf.getvalue())


def _manifest_record_size(row: dict[str, Any], files_dir: Path) -> int:
    raw = str(row.get("size_bytes") or "").strip()
    try:
        value = int(raw)
        if value >= 0:
            return value
    except (TypeError, ValueError):
        pass
    rel = str(row.get("path") or "").replace("\\", "/")
    parts = [part for part in rel.split("/") if part not in ("", ".")]
    if not parts or any(part == ".." for part in parts) or ":" in rel:
        return 0
    candidate = files_dir.joinpath(*parts)
    try:
        if os.path.isfile(long_path(candidate)) and not _is_link_like(candidate):
            return int(os.path.getsize(long_path(candidate)))
    except OSError:
        pass
    return 0


def _manifest_rows_size(rows: Iterable[dict[str, Any]], files_dir: Path) -> int:
    return sum(_manifest_record_size(row, files_dir) for row in rows)


def _path_in_roots(rel_path: Any, roots: Sequence[str]) -> bool:
    """Path-boundary check: root 'foo' matches 'foo' and 'foo/x' but never 'foobar'."""
    text = fs_path_key(rel_path)
    for root in roots:
        root_key = fs_path_key(root)
        if root_key == "":
            return True
        if text == root_key or text.startswith(root_key + "/"):
            return True
    return False


def _walk_stats(base: Path, *, strict_links: bool, label: str = "") -> tuple[int, int, int]:
    """Count regular files/bytes. Strict mode refuses any link or unsupported entry."""
    count = 0
    total = 0
    links = 0
    stack = [Path(base)]
    while stack:
        current = stack.pop()
        try:
            with os.scandir(long_path(current)) as it:
                entries = list(it)
        except OSError as exc:
            raise RemovalError(f"cannot scan {label or current}: {exc}") from exc
        for entry in entries:
            path = current / entry.name
            if _is_link_like(path):
                if strict_links:
                    raise RemovalError(
                        f"refusing to delete: symbolic link or junction found under {label or base}: {path}"
                    )
                links += 1
                continue
            if entry.is_dir(follow_symlinks=False):
                stack.append(path)
            elif entry.is_file(follow_symlinks=False):
                try:
                    total += int(os.path.getsize(long_path(path)))
                except OSError as exc:
                    if strict_links:
                        raise RemovalError(f"cannot stat {path}: {exc}") from exc
                    continue
                count += 1
            elif strict_links:
                raise RemovalError(
                    f"refusing to delete: unsupported filesystem entry under {label or base}: {path}"
                )
    return count, total, links


# ---------------------------------------------------------------------------
# Value helpers
# ---------------------------------------------------------------------------


def _num_or_blank(value: Any) -> float | str:
    if value is None:
        return ""
    text = str(value).strip()
    if text == "":
        return ""
    try:
        number = float(text)
    except (TypeError, ValueError):
        return ""
    return round(number, 4) if math.isfinite(number) else ""


def _num_value(value: Any) -> float:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value) if math.isfinite(float(value)) else 0.0
    text = str(value or "").strip()
    if not text:
        return 0.0
    try:
        number = float(text)
    except ValueError:
        return 0.0
    return number if math.isfinite(number) else 0.0


def _safe_int(value: Any, default: int = 0) -> int:
    try:
        if isinstance(value, bool):
            return int(value)
        return int(value)
    except (TypeError, ValueError):
        return default


def _parse_sort_time(text: str) -> float:
    value = text.strip()
    if not value:
        raise ValueError("empty timestamp")
    if value.endswith(("Z", "z")):
        value = value[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError as exc:
        raise ValueError(f"invalid timestamp: {text!r}") from exc
    return parsed.timestamp()


def _reset_component_rows(
    rows: Iterable[dict[str, str]], affected_ids: set[str] | None
) -> list[dict[str, str]]:
    """Reset matched components (None means all rows) while preserving columns/other rows."""
    result: list[dict[str, str]] = []
    for row in rows:
        new_row = dict(row)
        if affected_ids is None or (row.get("component_id") or "").strip() in affected_ids:
            new_row["local_status"] = "not_downloaded"
            new_row["bundle_id"] = ""
            new_row["local_dir"] = ""
            new_row["local_size_gib"] = ""
        result.append(new_row)
    return result


# ---------------------------------------------------------------------------
# Derived assets (read-only references)
# ---------------------------------------------------------------------------


def _scan_derived_assets(
    root: Path, dataset_id: str
) -> tuple[list[dict[str, str]], list[dict[str, str]], list[str]]:
    """Return (preview assets, README asset rows, warnings); never modifies derived/."""
    assets: list[dict[str, str]] = []
    readme_assets: list[dict[str, str]] = []
    warnings: list[str] = []
    base = root / "derived"
    if not os.path.lexists(long_path(base)):
        return assets, readme_assets, warnings
    if _is_link_like(base) or not base.is_dir():
        warnings.append(f"derived 目录不可用或为符号链接，未能检查关联资产：{base}")
        return assets, readme_assets, warnings
    try:
        with os.scandir(long_path(base)) as it:
            names = sorted(entry.name for entry in it)
    except OSError as exc:
        warnings.append(f"无法列出 derived 资产目录 {base}: {exc}")
        return assets, readme_assets, warnings
    for name in names:
        asset_dir = base / name
        if _is_link_like(asset_dir) or not asset_dir.is_dir():
            continue
        meta_path = asset_dir / "asset.yaml"
        if not os.path.lexists(long_path(meta_path)):
            continue
        if _is_link_like(meta_path):
            warnings.append(f"跳过符号链接资产元数据：{meta_path}")
            continue
        try:
            doc = load_yaml(meta_path)
        except Exception as exc:
            warnings.append(f"无法读取资产元数据 {meta_path}: {exc}；对应资产不会被修改")
            continue
        if not isinstance(doc, dict):
            warnings.append(f"资产元数据不是映射，已跳过：{meta_path}；对应资产不会被修改")
            continue
        links = doc.get("derived_from") or []
        if isinstance(links, str):
            link_items: list[Any] = [links]
        elif isinstance(links, (list, tuple, set)):
            link_items = list(links)
        else:
            link_items = [links]
        matched = False
        for item in link_items:
            if item is None:
                continue
            parent_id = str(item).strip().split("@", 1)[0].strip()
            if parent_id == dataset_id:
                matched = True
                break
        if not matched:
            continue
        asset_id = str(doc.get("id") or asset_dir.name)
        title = str(doc.get("title") or asset_id)
        assets.append({"asset_id": asset_id, "title": title})
        readme_assets.append(
            {
                "asset_id": asset_id,
                "description": str(doc.get("description") or ""),
                "status": str(doc.get("status") or ""),
            }
        )
    return assets, readme_assets, warnings


# ---------------------------------------------------------------------------
# Dataset preview / delete
# ---------------------------------------------------------------------------


def _dataset_content_stats(ds_dir: Path, warnings: list[str]) -> tuple[int, int, int]:
    """Return (bundle_count, content_files, content_bytes) for <ds>/bundles."""
    bundles = ds_dir / "bundles"
    if not os.path.lexists(long_path(bundles)):
        return 0, 0, 0
    if _is_link_like(bundles):
        warnings.append("bundles 是符号链接或联接点，不会跟随其外部内容；删除时仅移除该链接本身。")
        return 0, 0, 0
    if not bundles.is_dir():
        warnings.append("bundles 不是目录；删除时将移除该条目，无法统计内容文件。")
        return 0, 0, 0
    try:
        with os.scandir(long_path(bundles)) as it:
            entries = sorted(list(it), key=lambda entry: entry.name)
    except OSError as exc:
        raise RemovalError(f"cannot list bundles directory {bundles}: {exc}") from exc
    bundle_dirs: list[Path] = []
    for entry in entries:
        path = bundles / entry.name
        if _is_link_like(path):
            warnings.append(f"bundles/{entry.name} 是符号链接或联接点，不会跟随；删除时仅移除链接本身。")
            continue
        if entry.is_dir(follow_symlinks=False):
            bundle_dirs.append(path)
        elif entry.is_file(follow_symlinks=False):
            warnings.append(f"bundles/{entry.name} 是未归入 bundle 目录的文件，将随 bundles 一并删除。")
        else:
            warnings.append(f"bundles/{entry.name} 不是普通文件或目录，将随 bundles 一并移除。")
    total_files = 0
    total_bytes = 0
    for bundle_dir in bundle_dirs:
        bundle_id = bundle_dir.name
        manifest = bundle_dir / "manifest.tsv"
        files_dir = bundle_dir / "files"
        used_manifest = False
        if _is_link_like(manifest):
            warnings.append(f"bundle {bundle_id} 的 manifest.tsv 是符号链接，忽略并按目录遍历统计。")
        elif os.path.lexists(long_path(manifest)):
            try:
                _, mrows = _read_manifest(manifest)
                total_files += len(mrows)
                total_bytes += _manifest_rows_size(mrows, files_dir)
                used_manifest = True
            except RemovalError as exc:
                warnings.append(f"bundle {bundle_id} 的 manifest.tsv 无法读取（{exc}），改为遍历 files/ 统计。")
        else:
            warnings.append(f"bundle {bundle_id} 缺少 manifest.tsv，文件数与字节数按目录遍历估算。")
        if used_manifest:
            continue
        if _is_link_like(files_dir) or not files_dir.is_dir():
            warnings.append(f"bundle {bundle_id} 缺少可遍历的 files/ 目录，内容文件统计为 0。")
            continue
        files_count, bytes_count, links_skipped = _walk_stats(files_dir, strict_links=False)
        total_files += files_count
        total_bytes += bytes_count
        if links_skipped:
            warnings.append(
                f"bundle {bundle_id} 的 files/ 含 {links_skipped} 个符号链接或联接点，遍历统计已跳过"
                "（删除时仅移除链接本身）。"
            )
    return len(bundle_dirs), total_files, total_bytes


def _dataset_plan(root: Path, marker: dict[str, Any], dataset_id: Any) -> dict[str, Any]:
    located = _locate_dataset(root, dataset_id)
    dataset_id = str(dataset_id)
    ds_dir: Path = located["ds_dir"]
    doc: dict[str, Any] = located["doc"]
    origin: str = located["origin"]
    fieldnames, rows = _read_component_table(ds_dir / "components.tsv")
    warnings: list[str] = []
    warnings.append(
        "将永久删除该数据集 bundles 下的全部本地内容文件（不可恢复），仅将数据集壳子"
        "（dataset.yaml、components.tsv、downloads.tsv、README.md 及其他非 bundles 文件）移入库内回收站；"
        "恢复后可重新下载内容。derived/ 下的可复用资产保留、不自动删除。"
    )
    bundle_count, content_files, content_bytes = _dataset_content_stats(ds_dir, warnings)
    assets, readme_assets, asset_warnings = _scan_derived_assets(root, dataset_id)
    warnings.extend(asset_warnings)
    if assets:
        names = "、".join(asset["asset_id"] for asset in assets)
        warnings.append(
            f"检测到 {len(assets)} 个可复用资产引用该数据集（{names}）：资产保留在 derived/，不会自动删除。"
        )
    components_summary = [
        {
            "component_id": (row.get("component_id") or "").strip(),
            "name": (row.get("name") or "").strip(),
            "type": (row.get("type") or "").strip(),
            "purpose_short": (row.get("purpose_short") or row.get("purpose") or "").strip(),
            "local_status": (row.get("local_status") or "").strip(),
            "bundle_id": (row.get("bundle_id") or "").strip(),
            "local_dir": (row.get("local_dir") or "").strip(),
            "local_size_gib": _num_or_blank(row.get("local_size_gib")),
        }
        for row in rows
    ]
    preview = {
        "kind": "dataset",
        "library_id": str(marker["id"]),
        "dataset_id": dataset_id,
        "title": str(doc.get("title") or dataset_id),
        "origin": origin,
        "relative_path": located["relative_path"],
        "bundle_count": bundle_count,
        "content_files": content_files,
        "content_bytes": content_bytes,
        "components": components_summary,
        "derived_assets": assets,
        "warnings": warnings,
        "has_downloads_manifest": (ds_dir / "downloads.tsv").is_file(),
        "can_delete": True,
    }
    return {
        "preview": preview,
        "root": root,
        "marker": marker,
        "ds_dir": ds_dir,
        "origin": origin,
        "doc": doc,
        "fieldnames": fieldnames,
        "rows": rows,
        "warnings": warnings,
        "readme_assets": readme_assets,
        "derived_assets": assets,
    }


@with_library_lock("library_root")
def preview_dataset_delete(library_root: str | os.PathLike[str], dataset_id: Any) -> dict[str, Any]:
    """Describe what deleting a dataset would move to trash/delete. Read-only."""
    root, marker = _library_context(library_root)
    return _dataset_plan(root, marker, dataset_id)["preview"]


def _snapshot_files(paths: Iterable[Path]) -> dict[Path, bytes | None]:
    snapshots: dict[Path, bytes | None] = {}
    for path in paths:
        if _is_link_like(path):
            raise RemovalError(f"refusing symbolic link metadata file: {path}")
        if os.path.lexists(long_path(path)):
            if not os.path.isfile(long_path(path)):
                raise RemovalError(f"metadata path is not a file: {path}")
            try:
                snapshots[path] = _read_bytes(path)
            except OSError as exc:
                raise RemovalError(f"cannot read metadata file {path}: {exc}") from exc
        else:
            snapshots[path] = None
    return snapshots


def _restore_snapshots(snapshots: dict[Path, bytes | None]) -> list[str]:
    errors: list[str] = []
    for path, data in snapshots.items():
        try:
            if data is None:
                if os.path.lexists(long_path(path)):
                    if _is_link_like(path) or os.path.isdir(long_path(path)):
                        raise OSError(f"refusing to remove non-regular metadata path: {path}")
                    os.unlink(long_path(path))
            else:
                _atomic_write_bytes(path, data)
        except Exception as exc:
            errors.append(f"{path}: {exc}")
    return errors


def _trash_entry_from_trash(doc: dict[str, Any]) -> dict[str, Any]:
    trash_id = str(doc.get("id") or "")
    raw_warnings = doc.get("warnings") or []
    if isinstance(raw_warnings, str):
        raw_warnings = [raw_warnings]
    warnings = (
        [str(item) for item in raw_warnings] if isinstance(raw_warnings, (list, tuple)) else []
    )
    return {
        "id": trash_id,
        "trash_id": trash_id,
        "dataset_id": str(doc.get("dataset_id") or ""),
        "title": str(doc.get("title") or doc.get("dataset_id") or ""),
        "origin": str(doc.get("origin") or ""),
        "original_rel": str(doc.get("original_rel") or ""),
        "deleted_at": str(doc.get("deleted_at") or ""),
        "content_bytes": _safe_int(doc.get("content_bytes"), 0),
        "content_files": _safe_int(doc.get("content_files"), 0),
        "bundle_count": _safe_int(doc.get("bundle_count"), 0),
        "library_id": str(doc.get("library_id") or ""),
        "warnings": warnings,
    }


def _rollback_trash_shell(
    entry_dir: Path,
    ds_dir: Path,
    moved_names: list[str],
    snapshots: dict[str, bytes | None],
) -> list[str]:
    """Best-effort rollback of a partially prepared trash shell back to datasets/.

    All non-bundle entries are first moved into a fresh '.shell-new' directory; the
    original shell (which still contains bundles) is then swapped out.  Depending on
    how far that sequence got, this restores the original directory layout, original
    metadata bytes and every moved entry before renaming the complete shell back.
    It returns a list of rollback errors (empty means fully restored).
    """
    errors: list[str] = []
    dataset_dir = entry_dir / "dataset"
    new_shell = entry_dir / ".shell-new"
    old_shell = entry_dir / ".shell-old"
    rollback_new = entry_dir / ".shell-rollback-new"

    # 1) Put the original shell (with bundles) back at entry_dir/dataset and locate
    #    the prepared directory that holds the moved non-bundle entries.
    source_new: Path | None = None
    try:
        if os.path.lexists(long_path(old_shell)):
            # Swap happened: the prepared shell is at dataset/, original shell at .shell-old.
            if os.path.lexists(long_path(dataset_dir)):
                if os.path.lexists(long_path(rollback_new)):
                    remove_tree(rollback_new)
                os.rename(long_path(dataset_dir), long_path(rollback_new))
                source_new = rollback_new
            os.rename(long_path(old_shell), long_path(dataset_dir))
        elif os.path.lexists(long_path(new_shell)):
            # No complete swap yet: original shell is still at dataset/ (possibly
            # missing moved entries) and prepared entries are in .shell-new.
            source_new = new_shell
    except Exception as exc:
        return [f"restore shell directory layout: {exc}"]

    # 2) Restore original metadata bytes and move every original entry back.
    if source_new is not None and os.path.lexists(long_path(source_new)):
        try:
            for name, data in snapshots.items():
                target = source_new / name
                if data is None:
                    if os.path.lexists(long_path(target)):
                        if _is_link_like(target) or os.path.isdir(long_path(target)):
                            raise OSError(f"refusing to remove non-file metadata path: {target}")
                        os.unlink(long_path(target))
                else:
                    _atomic_write_bytes(target, data)
        except Exception as exc:
            errors.append(f"restore shell metadata: {exc}")
        for name in reversed(moved_names):
            source = source_new / name
            destination = dataset_dir / name
            if not os.path.lexists(long_path(source)):
                continue
            try:
                if os.path.lexists(long_path(destination)):
                    raise OSError(f"destination already exists: {destination}")
                os.rename(long_path(source), long_path(destination))
            except Exception as exc:
                errors.append(f"restore entry {name}: {exc}")
        missing = [name for name in moved_names if not os.path.lexists(long_path(dataset_dir / name))]
        if missing:
            errors.append("entries missing from restored shell: " + ", ".join(missing))

    if errors:
        return errors
    # 3) Only move the complete original shell back when no rollback step failed.
    try:
        if os.path.lexists(long_path(ds_dir)):
            errors.append(f"original dataset path already exists: {ds_dir}")
        elif not os.path.lexists(long_path(dataset_dir)):
            errors.append(f"original shell directory is missing: {dataset_dir}")
        else:
            os.rename(long_path(dataset_dir), long_path(ds_dir))
    except Exception as exc:
        errors.append(f"move shell back: {exc}")
    if errors:
        return errors
    try:
        remove_tree(entry_dir)
    except Exception as exc:
        errors.append(f"cleanup trash entry {entry_dir}: {exc}")
    return errors


def _active_download_conflict(
    home: str | os.PathLike[str] | None,
    root: Path,
    dataset_id: str,
    component_id: str | None = None,
) -> dict[str, Any] | None:
    """Return an active/paused download job for the same library/dataset(/component)."""
    if home is None:
        return None
    from .downloads import ACTIVE_DOWNLOAD_STATUSES, find_active_download_job

    return find_active_download_job(
        home,
        root,
        dataset_id,
        component_ids=[component_id] if component_id is not None else None,
        statuses=ACTIVE_DOWNLOAD_STATUSES,
    )


@with_library_lock("library_root")
def delete_dataset(
    library_root: str | os.PathLike[str],
    dataset_id: Any,
    *,
    yes: bool = False,
    home: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    """Move a dataset shell to library trash and permanently delete its bundles content."""
    if not yes:
        raise RemovalError("delete_dataset requires explicit confirmation (yes=True); nothing was changed")
    root, marker = _library_context(library_root)
    plan = _dataset_plan(root, marker, dataset_id)
    preview = plan["preview"]
    dataset_id = preview["dataset_id"]
    ds_dir: Path = plan["ds_dir"]
    origin: str = plan["origin"]
    doc: dict[str, Any] = plan["doc"]
    fieldnames: list[str] = plan["fieldnames"]
    rows: list[dict[str, str]] = plan["rows"]
    warnings: list[str] = list(preview["warnings"])
    library_id = str(marker["id"])
    conflict = _active_download_conflict(home, root, dataset_id)
    if conflict is not None:
        raise RemovalError(
            f"数据集 {dataset_id} 存在进行中或已暂停的下载任务"
            f"（{conflict.get('id') or '未知任务'}，状态 {conflict.get('status') or '未知'}）；"
            "请先完成、取消或等待该任务结束后再删除；未删除任何内容"
        )
    trash_root = _get_trash_root(root, create=True)
    trash_id = _new_trash_id(trash_root)
    entry_dir = trash_root / trash_id
    try:
        entry_dir.mkdir()
    except OSError as exc:
        raise RemovalError(f"cannot create trash entry directory {entry_dir}: {exc}") from exc
    dataset_dir = entry_dir / "dataset"
    new_shell = entry_dir / ".shell-new"
    old_shell = entry_dir / ".shell-old"
    moved_names: list[str] = []
    snapshots: dict[str, bytes | None] = {}
    # 1) 同库同卷原子移动整个数据集目录，正式 datasets 目录立即不再有该数据集。
    try:
        _atomic_rename(ds_dir, dataset_dir)
    except Exception as exc:
        try:
            if entry_dir.is_dir() and not any(entry_dir.iterdir()):
                entry_dir.rmdir()
        except OSError:
            pass
        raise RemovalError(f"failed to move dataset {dataset_id} into trash: {exc}") from exc

    # 2) 在回收站条目内准备“新壳子”：
    #    - 把原壳子的所有非 bundles 顶层条目移动到 .shell-new（rename，不复制数据）；
    #    - 在 .shell-new 中重写 components.tsv / dataset.yaml / README.md；
    #    - 原子换入为 dataset/，原壳子（此时只剩 bundles）暂存为 .shell-old。
    #    在此阶段任何失败都可以恢复原元数据与全部条目，并把完整数据集移回 datasets/。
    try:
        reset_rows = _reset_component_rows(rows, None)
        new_doc = dict(doc)
        new_doc["local_state"] = "not_downloaded"
        new_doc["size_gib"] = 0.0
        new_doc["updated_at"] = now_iso()
        readme_text = render_dataset_readme(new_doc, reset_rows, plan["readme_assets"])
        new_shell.mkdir()
        try:
            with os.scandir(long_path(dataset_dir)) as it:
                top_names = sorted(entry.name for entry in it)
        except OSError as exc:
            raise RemovalError(f"cannot list dataset shell {dataset_dir}: {exc}") from exc
        for name in top_names:
            # 回收站壳子已删除全部内容文件，不再保留指向旧 bundle 的文件归属表；
            # 旧壳子（含 bundles 与该归属表）会在最后整目录清理，回滚时它仍留在原壳子中。
            if name in {"bundles", COMPONENT_FILES_NAME}:
                continue
            source = dataset_dir / name
            destination = new_shell / name
            os.rename(long_path(source), long_path(destination))
            moved_names.append(name)
        for name in ("components.tsv", "dataset.yaml", "README.md"):
            path = new_shell / name
            if _is_link_like(path):
                raise RemovalError(f"refusing symbolic link metadata file in dataset shell: {path}")
            if os.path.lexists(long_path(path)):
                if not os.path.isfile(long_path(path)):
                    raise RemovalError(f"dataset shell metadata path is not a file: {path}")
                try:
                    snapshots[name] = _read_bytes(path)
                except OSError as exc:
                    raise RemovalError(f"cannot read dataset shell metadata {path}: {exc}") from exc
            else:
                snapshots[name] = None
        _write_component_table(new_shell / "components.tsv", fieldnames, reset_rows)
        dump_yaml(new_shell / "dataset.yaml", new_doc)
        atomic_write_text(new_shell / "README.md", readme_text)
        # 先换出原壳子；若换入失败，把原壳子目录名恢复后再统一回滚。
        _atomic_rename(dataset_dir, old_shell)
        try:
            _atomic_rename(new_shell, dataset_dir)
        except Exception:
            _atomic_rename(old_shell, dataset_dir)
            raise
        deleted_at = now_iso()
        trash_doc = {
            "schema": TRASH_SCHEMA,
            "id": trash_id,
            "library_id": library_id,
            "dataset_id": dataset_id,
            "title": preview["title"],
            "origin": origin,
            "original_rel": preview["relative_path"],
            "deleted_at": deleted_at,
            "content_bytes": preview["content_bytes"],
            "content_files": preview["content_files"],
            "bundle_count": preview["bundle_count"],
            "components_reset": len(reset_rows),
            "warnings": list(warnings),
        }
        dump_yaml(entry_dir / "trash.yaml", trash_doc)
    except Exception as exc:
        rollback_errors = _rollback_trash_shell(entry_dir, ds_dir, moved_names, snapshots)
        if not rollback_errors:
            raise RemovalError(
                f"failed to delete dataset {dataset_id}; original dataset was restored: {exc}"
            ) from exc
        raise RemovalError(
            f"failed to delete dataset {dataset_id}: {exc}; rollback incomplete: "
            + "；".join(rollback_errors)
            + f"。请检查回收站目录 {entry_dir}（trash_id={trash_id}），原数据集可能仍在其中或已被移回。"
        ) from exc

    # 3) 新壳子与 trash.yaml 已就绪；此时才真正删除旧壳子里的 bundles 内容。
    #    即使这一步失败，回收站壳子也是完整、一致的（仅可能残留旧 bundles 目录）。
    try:
        remove_tree(old_shell)
    except Exception as exc:
        warnings.append(f"删除 bundles 内容失败（旧壳子可能仍有残留）：{exc}")
        trash_doc["warnings"] = list(warnings)
        try:
            dump_yaml(entry_dir / "trash.yaml", trash_doc)
        except Exception:
            pass
        raise RemovalError(
            f"dataset {dataset_id} 已移入回收站（trash_id={trash_id}）且壳子已重置，"
            f"但删除 bundles 内容失败：{exc}。残留目录：{old_shell}；"
            "回收站条目仍可列出/恢复，请检查后手动清理残留内容。"
        ) from exc

    return {
        "deleted": True,
        "trash_entry": _trash_entry_from_trash(trash_doc),
        "derived_assets": list(plan["derived_assets"]),
        "warnings": list(warnings),
        "library_id": library_id,
    }


# ---------------------------------------------------------------------------
# Trash listing / restore
# ---------------------------------------------------------------------------


def _load_trash_entry(root: Path, marker_id: str, trash_id: str) -> tuple[Path, Path, dict[str, Any]]:
    _safe_segment(trash_id, "trash_id")
    _assert_no_links(root, [".omics-library"])
    omics_dir = root / ".omics-library"
    if not omics_dir.is_dir():
        raise RemovalError(f"library marker directory is missing: {omics_dir}")
    _assert_no_links(omics_dir, ["trash"])
    trash_root = omics_dir / "trash"
    if _is_link_like(trash_root) or not trash_root.is_dir():
        raise RemovalError(f"library trash directory is missing or invalid: {trash_root}")
    entry_dir = _assert_no_links(trash_root, [trash_id])
    if _is_link_like(entry_dir) or not entry_dir.is_dir():
        raise RemovalError(f"trash entry not found: {trash_id}")
    _ensure_real_inside(entry_dir, trash_root, "trash entry")

    yaml_path = entry_dir / "trash.yaml"
    if _is_link_like(yaml_path):
        raise RemovalError(f"trash.yaml is a symbolic link: {yaml_path}")
    if not yaml_path.is_file():
        raise RemovalError(f"trash entry is missing trash.yaml: {trash_id}")
    try:
        doc = load_yaml(yaml_path)
    except Exception as exc:
        raise RemovalError(f"cannot parse trash.yaml for {trash_id}: {exc}") from exc
    if not isinstance(doc, dict):
        raise RemovalError(f"trash.yaml is not a mapping: {trash_id}")
    if doc.get("schema") != TRASH_SCHEMA:
        raise RemovalError(f"unsupported trash schema in {trash_id}: {doc.get('schema')!r}")
    if str(doc.get("id") or "") != trash_id:
        raise RemovalError(
            f"trash.yaml id does not match entry directory {trash_id}: {doc.get('id')!r}"
        )
    if str(doc.get("library_id") or "") != marker_id:
        raise RemovalError(
            f"trash entry {trash_id} belongs to another library: {doc.get('library_id')!r}"
        )
    dataset_id = str(doc.get("dataset_id") or "")
    _safe_segment(dataset_id, "trash dataset_id")
    origin = str(doc.get("origin") or "")
    if origin not in DATASET_ORIGINS:
        raise RemovalError(f"trash entry {trash_id} has invalid origin: {origin!r}")
    original_rel = str(doc.get("original_rel") or "")
    expected_rel = f"datasets/{origin}/{dataset_id}"
    if original_rel != expected_rel:
        raise RemovalError(
            f"trash entry {trash_id} has unsafe or mismatched original_rel: {original_rel!r} "
            f"(expected {expected_rel!r})"
        )
    deleted_at = str(doc.get("deleted_at") or "").strip()
    if not deleted_at:
        raise RemovalError(f"trash entry {trash_id} has no deleted_at")
    try:
        _parse_sort_time(deleted_at)
    except ValueError as exc:
        raise RemovalError(f"trash entry {trash_id} has invalid deleted_at: {deleted_at!r}") from exc

    shell_dir = _assert_no_links(entry_dir, ["dataset"])
    if _is_link_like(shell_dir) or not shell_dir.is_dir():
        raise RemovalError(f"trash entry {trash_id} has no dataset shell directory")
    _ensure_real_inside(shell_dir, entry_dir, "trash dataset shell")
    shell_yaml = shell_dir / "dataset.yaml"
    if _is_link_like(shell_yaml) or not shell_yaml.is_file():
        raise RemovalError(f"trash entry {trash_id} shell is missing dataset.yaml")
    try:
        shell_doc = load_yaml(shell_yaml)
    except Exception as exc:
        raise RemovalError(f"trash entry {trash_id} shell dataset.yaml cannot be parsed: {exc}") from exc
    if not isinstance(shell_doc, dict) or str(shell_doc.get("id") or "") != dataset_id:
        raise RemovalError(
            f"trash entry {trash_id} shell dataset.yaml id does not match {dataset_id!r}"
        )
    shell_components = shell_dir / "components.tsv"
    if _is_link_like(shell_components) or not shell_components.is_file():
        raise RemovalError(f"trash entry {trash_id} shell is missing components.tsv")
    return entry_dir, shell_dir, doc


def list_trash(library_root: str | os.PathLike[str]) -> list[dict[str, Any]]:
    """List valid trash entries (newest deleted_at first); corrupt entries are skipped."""
    root, marker = _library_context(library_root)
    marker_id = str(marker["id"])
    trash_root = _get_trash_root(root, create=False)
    if not os.path.lexists(long_path(trash_root)):
        return []
    try:
        with os.scandir(long_path(trash_root)) as it:
            entries = sorted(list(it), key=lambda entry: entry.name)
    except OSError as exc:
        raise RemovalError(f"cannot list trash directory {trash_root}: {exc}") from exc
    collected: list[tuple[float, str, dict[str, Any]]] = []
    for entry in entries:
        path = trash_root / entry.name
        if _is_link_like(path) or not entry.is_dir(follow_symlinks=False):
            continue
        try:
            _, _, doc = _load_trash_entry(root, marker_id, entry.name)
            timestamp = _parse_sort_time(str(doc.get("deleted_at") or ""))
        except Exception:
            # 单个损坏条目（任意异常）都不应让整个回收站列表失败。
            continue
        light = _trash_entry_from_trash(doc)
        collected.append((timestamp, light["id"], light))
    collected.sort(key=lambda item: (item[0], item[1]), reverse=True)
    return [item[2] for item in collected]


@with_library_lock("library_root")
def purge_trash(
    library_root: str | os.PathLike[str],
    *,
    trash_id: Any | None = None,
    yes: bool = False,
) -> dict[str, Any]:
    """Permanently remove one trash entry or empty the whole library trash.

    Only the library's own ``.omics-library/trash`` children are touched.  Each
    entry is validated and measured before deletion; symlinks are refused.  The
    caller is responsible for an explicit user confirmation and for passing
    ``yes=True``.  Dataset content was already removed when the shell entered
    the trash; purging only removes retained metadata shells.
    """
    if not yes:
        raise RemovalError("purge_trash requires explicit confirmation (yes=True); nothing was changed")
    root, marker = _library_context(library_root)
    marker_id = str(marker["id"])
    trash_root = _get_trash_root(root, create=False)
    removed: list[dict[str, Any]] = []
    freed_files = 0
    freed_bytes = 0
    if trash_id is not None:
        wanted = str(trash_id).strip()
        _safe_segment(wanted, "trash_id")
        entry_dir, _shell_dir, doc = _load_trash_entry(root, marker_id, wanted)
        files, bytes_count, _ = _walk_stats(entry_dir, strict_links=True, label=f"trash/{wanted}")
        remove_tree(entry_dir)
        freed_files = files
        freed_bytes = bytes_count
        removed.append(_trash_entry_from_trash(doc))
    elif os.path.lexists(long_path(trash_root)):
        try:
            with os.scandir(long_path(trash_root)) as it:
                entries = sorted(list(it), key=lambda e: e.name)
        except OSError as exc:
            raise RemovalError(f"cannot list trash directory {trash_root}: {exc}") from exc
        for entry in entries:
            entry_path = trash_root / entry.name
            _assert_no_links(trash_root, [entry.name])
            if _is_link_like(entry_path):
                raise RemovalError(f"refusing symbolic link in trash: {entry_path}")
            if not entry.is_dir(follow_symlinks=False):
                raise RemovalError(f"unexpected non-directory entry in trash: {entry_path}")
            files, bytes_count, _ = _walk_stats(entry_path, strict_links=True, label=f"trash/{entry.name}")
            try:
                _entry_dir, _shell_dir, doc = _load_trash_entry(root, marker_id, entry.name)
                light = _trash_entry_from_trash(doc)
            except RemovalError:
                light = {
                    "id": entry.name, "trash_id": entry.name, "dataset_id": "", "title": "",
                    "origin": "", "original_rel": "", "deleted_at": "", "content_bytes": 0,
                    "content_files": 0, "bundle_count": 0, "library_id": marker_id, "warnings": [],
                }
            remove_tree(entry_path)
            freed_files += files
            freed_bytes += bytes_count
            removed.append(light)
    return {
        "purged": True,
        "library_id": marker_id,
        "removed": removed,
        "removed_count": len(removed),
        "freed_files": freed_files,
        "freed_bytes": freed_bytes,
    }


@with_library_lock("library_root")
def restore_dataset(library_root: str | os.PathLike[str], trash_id: Any) -> dict[str, Any]:
    """Move a trash shell back to its original datasets/public|own path. Never overwrites."""
    root, marker = _library_context(library_root)
    marker_id = str(marker["id"])
    trash_id = "" if trash_id is None else str(trash_id)
    _safe_segment(trash_id, "trash_id")
    entry_dir, shell_dir, doc = _load_trash_entry(root, marker_id, trash_id)
    dataset_id = str(doc["dataset_id"])
    origin = str(doc["origin"])
    relative_path = f"datasets/{origin}/{dataset_id}"
    # 目标路径必须不存在；存在时保留回收站条目，明确拒绝覆盖。
    _assert_no_links(root, ["datasets", origin])
    ds_parent = _ensure_dir_under(root, ["datasets", origin], "dataset origin directory")
    target = ds_parent / dataset_id
    if os.path.lexists(long_path(target)):
        raise RemovalError(
            f"target dataset path already exists, refusing to overwrite: {relative_path} "
            "(trash entry was left intact)"
        )
    _ensure_real_inside(ds_parent, root, "dataset origin directory")
    if _is_link_like(shell_dir) or not shell_dir.is_dir():
        raise RemovalError(f"trash entry {trash_id} has no valid dataset shell directory")
    # 兼容旧版本产生的回收站壳子：内容文件已删除，恢复后组件均为未下载，
    # 因此不得保留指向旧 bundle 的文件归属表。目标已存在时上面已拒绝，不会动 trash。
    stale_ownership = shell_dir / COMPONENT_FILES_NAME
    if os.path.lexists(long_path(stale_ownership)):
        if _is_link_like(stale_ownership) or stale_ownership.is_dir():
            raise RemovalError(
                f"trash entry {trash_id} has an unsafe {COMPONENT_FILES_NAME}; refusing to restore"
            )
        try:
            os.unlink(long_path(stale_ownership))
        except OSError as exc:
            raise RemovalError(
                f"cannot remove stale {COMPONENT_FILES_NAME} from trash entry {trash_id}: {exc}"
            ) from exc
    try:
        # 同一库同卷：dataset 壳子目录原子 rename 回 datasets，然后再清理回收站条目。
        os.rename(long_path(shell_dir), long_path(target))
    except OSError as exc:
        raise RemovalError(f"failed to restore dataset {dataset_id} from trash: {exc}") from exc
    try:
        remove_tree(entry_dir)
    except OSError as exc:
        raise RemovalError(
            f"dataset restored to {relative_path}, but failed to clean trash entry {entry_dir}: {exc}"
        ) from exc
    return {
        "restored": True,
        "trash_id": trash_id,
        "dataset_id": dataset_id,
        "relative_path": relative_path,
        "library_id": marker_id,
    }


# ---------------------------------------------------------------------------
# Component content preview / delete (file-level ownership)
# ---------------------------------------------------------------------------


def _read_ownership_rows(ds_dir: Path) -> list[dict[str, str]]:
    """Read component_files.tsv; malformed ownership data is a hard error."""
    path = ds_dir / COMPONENT_FILES_NAME
    if _is_link_like(path):
        raise RemovalError(f"refusing symbolic link {COMPONENT_FILES_NAME}: {path}")
    try:
        rows = read_component_files(ds_dir)
    except ComponentFilesError as exc:
        raise RemovalError(f"无法读取 {COMPONENT_FILES_NAME}：{exc}") from exc
    except Exception as exc:
        raise RemovalError(f"无法读取 {COMPONENT_FILES_NAME}：{exc}") from exc
    return [
        {
            "component_id": str(row.get("component_id") or "").strip(),
            "bundle_id": str(row.get("bundle_id") or "").strip(),
            "path": str(row.get("path") or ""),
        }
        for row in rows
    ]


def _safe_bundle_rel_path(value: Any, label: str = "component file path") -> str:
    try:
        return normalize_component_file_path(value)
    except ComponentFilesError as exc:
        raise RemovalError(f"unsafe {label}: {exc}") from exc


def _validated_bundle_paths(root: Path, ds_dir: Path, bundle_id: str) -> tuple[Path, Path, Path]:
    """Return (bundles_dir, bundle_dir, bundle_files) after refusing link-like paths."""
    bundles_dir = ds_dir / "bundles"
    bundle_dir = bundles_dir / bundle_id
    bundle_files = bundle_dir / "files"
    _assert_no_links(ds_dir, ["bundles"])
    if _is_link_like(bundle_dir):
        raise RemovalError(f"refusing symbolic link or junction bundle directory: {bundle_dir}")
    if bundle_dir.is_dir():
        _assert_no_links(bundle_dir, ["files"])
        if _is_link_like(bundle_files):
            raise RemovalError(f"refusing symbolic link or junction bundle files directory: {bundle_files}")
    return bundles_dir, bundle_dir, bundle_files


def _check_target_file(
    root: Path, ds_dir: Path, bundle_id: str, rel: str
) -> tuple[Path | None, int | None]:
    """Return (absolute path, size) for an existing regular bundle file.

    Missing files return (None, None). Link-like components, non-files and paths
    resolving outside bundle/files raise RemovalError before any change.
    """
    _, _, bundle_files = _validated_bundle_paths(root, ds_dir, bundle_id)
    parts = rel.split("/")
    _assert_no_links(bundle_files, parts)
    if not bundle_files.is_dir():
        return None, None
    ds_dir_real = _ensure_real_inside(ds_dir, root, "dataset directory")
    bundle_files_real = _ensure_real_inside(bundle_files, ds_dir_real, "bundle files")
    file_path = bundle_files.joinpath(*parts)
    if _is_link_like(file_path):
        raise RemovalError(f"refusing symbolic link or junction component file: {file_path}")
    if not os.path.lexists(long_path(file_path)):
        return None, None
    if not os.path.isfile(long_path(file_path)):
        raise RemovalError(f"component file path is not a regular file: {file_path}")
    _ensure_real_inside(file_path, bundle_files_real, "component file")
    try:
        size = int(os.path.getsize(long_path(file_path)))
    except OSError as exc:
        raise RemovalError(f"cannot stat component file {file_path}: {exc}") from exc
    return file_path, size


def _collect_regular_files(directory: Path) -> list[tuple[str, int]]:
    """Recursively collect (directory-relative POSIX path, size); refuse links/unsupported entries."""
    files: list[tuple[str, int]] = []
    stack: list[tuple[Path, str]] = [(Path(directory), "")]
    while stack:
        current, prefix = stack.pop()
        try:
            with os.scandir(long_path(current)) as it:
                entries = list(it)
        except OSError as exc:
            raise RemovalError(f"cannot scan directory {current}: {exc}") from exc
        for entry in entries:
            path = current / entry.name
            rel = f"{prefix}/{entry.name}" if prefix else entry.name
            if _is_link_like(path):
                raise RemovalError(
                    f"refusing symbolic link or junction under component directory: {path}"
                )
            if entry.is_dir(follow_symlinks=False):
                stack.append((path, rel))
            elif entry.is_file(follow_symlinks=False):
                try:
                    size = int(os.path.getsize(long_path(path)))
                except OSError as exc:
                    raise RemovalError(f"cannot stat component file {path}: {exc}") from exc
                files.append((rel, size))
            else:
                raise RemovalError(
                    f"unsupported filesystem entry under component directory: {path}"
                )
    files.sort()
    return files


def _has_remaining_file_entries(directory: Path) -> bool:
    """True if any non-directory entry (file/link/other) remains under directory."""
    if _is_link_like(directory) or not directory.is_dir():
        return True
    stack = [Path(directory)]
    try:
        while stack:
            current = stack.pop()
            with os.scandir(long_path(current)) as it:
                entries = list(it)
            for entry in entries:
                path = current / entry.name
                if _is_link_like(path):
                    return True
                if entry.is_dir(follow_symlinks=False):
                    stack.append(path)
                else:
                    return True
    except OSError:
        return True
    return False


def _prune_empty_parent_dirs(bundle_files: Path, deleted_paths: Iterable[str]) -> None:
    """Remove only directories that became empty because deleted files were removed."""
    if _is_link_like(bundle_files) or not bundle_files.is_dir():
        return
    candidates: set[str] = set()
    for rel in deleted_paths:
        parts = rel.split("/")[:-1]
        for index in range(1, len(parts) + 1):
            candidates.add("/".join(parts[:index]))
    # Deepest directories first, so a fully emptied chain is pruned bottom-up.
    for rel_dir in sorted(candidates, key=lambda value: (value.count("/"), len(value)), reverse=True):
        directory = bundle_files.joinpath(*rel_dir.split("/"))
        if _is_link_like(directory) or not os.path.isdir(long_path(directory)):
            continue
        try:
            with os.scandir(long_path(directory)) as it:
                if next(it, None) is None:
                    os.rmdir(long_path(directory))
        except OSError:
            continue


def _norm_manifest_path(value: Any) -> str:
    text = str(value or "").replace("\\", "/")
    while text.startswith("./"):
        text = text[2:]
    return text


def _content_plan(
    root: Path, marker: dict[str, Any], dataset_id: Any, component_id: Any
) -> dict[str, Any]:
    """Build a read-only file-level deletion plan and public preview."""
    comp_id = "" if component_id is None else str(component_id).strip()
    if not comp_id:
        raise RemovalError("component_id must not be empty")
    located = _locate_dataset(root, dataset_id)
    dataset_id = str(dataset_id)
    ds_dir: Path = located["ds_dir"]
    doc: dict[str, Any] = located["doc"]
    origin: str = located["origin"]
    fieldnames, rows = _read_component_table(ds_dir / "components.tsv")
    matches = [
        (index, row)
        for index, row in enumerate(rows)
        if (row.get("component_id") or "").strip() == comp_id
    ]
    if not matches:
        raise RemovalError(f"component not found in dataset {dataset_id}: {comp_id}")
    if len(matches) > 1:
        raise RemovalError(f"duplicate component_id in components.tsv: {comp_id}")
    target_index, target_row = matches[0]
    target_name = (target_row.get("name") or "").strip()
    status = (target_row.get("local_status") or "").strip()
    bundle_raw = (target_row.get("bundle_id") or "").strip()
    target_dir = _normalize_local_dir(target_row.get("local_dir"), label=f"component {comp_id}")
    ownership_rows = _read_ownership_rows(ds_dir)
    ownership_path_existed = os.path.lexists(long_path(ds_dir / COMPONENT_FILES_NAME))
    warnings: list[str] = []
    target_entry = {
        "component_id": comp_id,
        "name": target_name,
        "bundle_id": bundle_raw,
        "local_dir": target_dir,
        "local_size_gib": _num_or_blank(target_row.get("local_size_gib")),
    }
    public: dict[str, Any] = {
        "kind": "content",
        "library_id": str(marker["id"]),
        "dataset_id": dataset_id,
        "component_id": comp_id,
        "target": {
            "component_id": comp_id,
            "name": target_name,
            "bundle_id": bundle_raw,
            "local_dir": target_dir,
        },
        "affected_components": [target_entry],
        "shared": False,
        "delete_roots": [],
        "estimated_files": 0,
        "estimated_bytes": 0,
        "files_to_delete": [],
        "kept_shared_files": [],
        "estimated_shared_files": 0,
        "ownership_source": "none",
        "warnings": warnings,
        "can_delete": False,
    }
    plan: dict[str, Any] = {
        "public": public,
        "root": root,
        "marker": marker,
        "ds_dir": ds_dir,
        "origin": origin,
        "doc": doc,
        "fieldnames": fieldnames,
        "rows": rows,
        "component_id": comp_id,
        "target_index": target_index,
        "target_row": target_row,
        "target_bundle_id": "",
        "target_entry": target_entry,
        "ownership_rows": ownership_rows,
        "ownership_path_existed": ownership_path_existed,
        "ownership_write_needed": False,
        "warnings": warnings,
        "can_delete": False,
        "ownership_source": "none",
        "bundles_dir": None,
        "bundle_dir": None,
        "bundle_files": None,
        "manifest_fields": None,
        "manifest_rows": None,
        "bundle_doc_base": None,
        "bundle_yaml_missing": False,
        "other_active": False,
        "files_to_delete": [],
        "kept_shared_files": [],
        "deleted_paths": set(),
    }
    if status not in ACTIVE_STATUSES:
        warnings.append(
            f"目标组件当前 local_status={status or '空'}（不是 downloaded/partial），没有可删除的本地内容。"
        )
        return plan
    if not bundle_raw:
        warnings.append("目标组件标记为已下载/部分下载，但缺少 bundle_id，无法定位本地内容，拒绝删除。")
        return plan
    bundle_id = _safe_segment(bundle_raw, "bundle_id")
    bundle_key = fs_path_key(bundle_id)
    plan["target_bundle_id"] = bundle_id

    # 同 bundle 的 active 组件及其归属状态。
    active: list[dict[str, Any]] = []
    for index, row in enumerate(rows):
        row_status = (row.get("local_status") or "").strip()
        row_bundle = (row.get("bundle_id") or "").strip()
        if row_status in ACTIVE_STATUSES and fs_path_key(row_bundle) == bundle_key:
            cid = (row.get("component_id") or "").strip()
            directory = _normalize_local_dir(
                row.get("local_dir"), label=f"component {cid or index}"
            )
            active.append(
                {
                    "index": index,
                    "row": row,
                    "component_id": cid,
                    "dir": directory,
                    "rows_b": [
                        item["path"]
                        for item in ownership_rows
                        if item["component_id"] == cid
                        and fs_path_key(item["bundle_id"]) == bundle_key
                    ],
                    "rows_foreign": [
                        item
                        for item in ownership_rows
                        if item["component_id"] == cid
                        and fs_path_key(item["bundle_id"]) != bundle_key
                    ],
                }
            )
    for item in active:
        item["explicit_paths"] = sorted(set(item["rows_b"]))
        item["has_explicit"] = bool(item["explicit_paths"])
        item["has_foreign"] = bool(item["rows_foreign"])
        item["explicit_root"] = (
            derive_component_root(item["explicit_paths"]) if item["has_explicit"] else None
        )
    for item in active:
        item["overlaps_other"] = any(
            other["index"] != item["index"] and _dirs_overlap(item["dir"], other["dir"])
            for other in active
        )
        # 一个组件只能是一个文件或文件夹；旧组件没有归属时，它的 local_dir 视为一个
        # 文件夹内容根，不能包含或嵌入其他组件已登记的单一内容根。
        item["legacy_explicit_overlap"] = any(
            other["index"] != item["index"]
            and other["explicit_root"] is not None
            and content_roots_overlap(
                {"path": item["dir"], "kind": "dir"}, other["explicit_root"]
            )
            for other in active
        )
        item["legacy_eligible"] = (
            (not item["has_explicit"])
            and (not item["has_foreign"])
            and (not item["overlaps_other"])
            and (not item["legacy_explicit_overlap"])
        )
        item["unknown"] = (not item["has_explicit"]) and (not item["legacy_eligible"])
    target_c = next((item for item in active if item["index"] == target_index), None)
    if target_c is None:
        warnings.append("目标组件未出现在同 bundle 的已下载/部分下载组件集合中，拒绝删除。")
        return plan
    other_active_items = [item for item in active if item["index"] != target_index]
    plan["other_active"] = bool(other_active_items)
    if target_c["has_explicit"]:
        ownership_source = "component_files"
    elif target_c["legacy_eligible"]:
        ownership_source = "exclusive_directory"
    else:
        ownership_source = "none"
    public["ownership_source"] = ownership_source
    plan["ownership_source"] = ownership_source

    ownership_blockers: list[str] = []
    if target_c["has_foreign"]:
        foreign_bundles = sorted({row["bundle_id"] for row in target_c["rows_foreign"]})
        ownership_blockers.append(
            f"目标组件在 {COMPONENT_FILES_NAME} 中存在不属于当前 bundle {bundle_id} 的归属行"
            f"（bundle_id={', '.join(foreign_bundles)}），归属不一致，拒绝文件级删除。"
        )
    if not target_c["has_explicit"] and not target_c["legacy_eligible"]:
        if target_c["overlaps_other"] or target_c["legacy_explicit_overlap"]:
            warnings.append(
                "目标组件目录与其他组件目录或内容根相等、嵌套或重叠，且未登记合法内容归属。"
                "一个组件只能是一个文件或文件夹，不同组件内容不能嵌套或关联；"
                "请把组件文件拆分到互不重叠的独立文件夹或独立 bundle，或补齐符合规则的"
                " component_files.tsv 后再删除，不会整目录删除。"
            )
        warnings.extend(ownership_blockers)
        return plan
    if ownership_blockers:
        warnings.extend(ownership_blockers)
        return plan

    # 校验 bundle / manifest / bundle.yaml。
    bundles_dir, bundle_dir, bundle_files = _validated_bundle_paths(root, ds_dir, bundle_id)
    plan.update(
        {
            "bundles_dir": bundles_dir,
            "bundle_dir": bundle_dir,
            "bundle_files": bundle_files,
        }
    )
    blockers: list[str] = []
    bundle_dir_ok = bundle_dir.is_dir()
    bundle_files_ok = False
    if not bundle_dir_ok:
        blockers.append(f"bundle 目录不存在：datasets/{origin}/{dataset_id}/bundles/{bundle_id}")
    else:
        bundle_files_ok = bundle_files.is_dir()
        if not bundle_files_ok:
            blockers.append(
                f"bundle files 目录不存在：datasets/{origin}/{dataset_id}/bundles/{bundle_id}/files"
            )
    manifest_fields: list[str] | None = None
    manifest_rows: list[dict[str, str]] | None = None
    if bundle_dir_ok:
        manifest_path = bundle_dir / "manifest.tsv"
        if _is_link_like(manifest_path):
            raise RemovalError(f"refusing symbolic link manifest.tsv: {manifest_path}")
        if not os.path.lexists(long_path(manifest_path)):
            blockers.append(f"缺少 manifest.tsv：bundles/{bundle_id}/manifest.tsv")
        else:
            try:
                manifest_fields, manifest_rows = _read_manifest(manifest_path)
            except RemovalError as exc:
                blockers.append(str(exc))
    bundle_doc_base: dict[str, Any] | None = None
    bundle_yaml_missing = False
    if bundle_dir_ok:
        bundle_yaml_path = bundle_dir / "bundle.yaml"
        if _is_link_like(bundle_yaml_path):
            raise RemovalError(f"refusing symbolic link bundle.yaml: {bundle_yaml_path}")
        if os.path.lexists(long_path(bundle_yaml_path)):
            if not bundle_yaml_path.is_file():
                blockers.append(f"bundle.yaml 不是普通文件：bundles/{bundle_id}/bundle.yaml")
            else:
                try:
                    loaded_bundle = load_yaml(bundle_yaml_path)
                except Exception as exc:
                    blockers.append(f"无法解析 bundle.yaml：{exc}")
                else:
                    if isinstance(loaded_bundle, dict):
                        bundle_doc_base = loaded_bundle
                    else:
                        blockers.append(f"bundle.yaml 不是映射：bundles/{bundle_id}/bundle.yaml")
        else:
            bundle_yaml_missing = True
    plan.update(
        {
            "manifest_fields": manifest_fields,
            "manifest_rows": manifest_rows,
            "bundle_doc_base": bundle_doc_base,
            "bundle_yaml_missing": bundle_yaml_missing,
        }
    )
    if blockers:
        warnings.extend(blockers)
        return plan

    # 解析目标拥有且实际存在的文件；显式映射优先，旧独占目录才做目录推断。
    manifest_paths_map = {
        fs_path_key(_norm_manifest_path(row.get("path"))): row for row in (manifest_rows or [])
    }
    target_files_map: dict[str, int] = {}
    file_blockers: list[str] = []
    if ownership_source == "component_files":
        for rel in target_c["explicit_paths"]:
            safe_rel = _safe_bundle_rel_path(rel)
            if fs_path_key(safe_rel) not in manifest_paths_map:
                file_blockers.append(
                    f"{COMPONENT_FILES_NAME} 中目标组件登记的文件不在 manifest.tsv 中：{safe_rel}"
                )
            file_path, size = _check_target_file(root, ds_dir, bundle_id, safe_rel)
            if file_path is None or size is None:
                file_blockers.append(
                    f"{COMPONENT_FILES_NAME} 中目标组件登记的文件在磁盘上不存在：{safe_rel}"
                )
            else:
                target_files_map[safe_rel] = size
    else:
        # 旧组件没有显式归属时，只按独占目录推断；其他 active 组件显式拥有的文件
        # 仍归其他组件（显式归属优先），不纳入 target 的推断集合。
        other_explicit_paths: set[str] = set()
        for item in active:
            if item["index"] != target_index and item["has_explicit"]:
                other_explicit_paths.update(fs_path_key(path) for path in item["explicit_paths"])
        target_parts = target_c["dir"].split("/") if target_c["dir"] else []
        _assert_no_links(bundle_files, target_parts)
        ds_dir_real = _ensure_real_inside(ds_dir, root, "dataset directory")
        bundle_files_real = _ensure_real_inside(bundle_files, ds_dir_real, "bundle files")
        target_path = bundle_files.joinpath(*target_parts) if target_parts else bundle_files
        if _is_link_like(target_path):
            raise RemovalError(
                f"refusing symbolic link or junction component directory: {target_path}"
            )
        if not os.path.lexists(long_path(target_path)):
            file_blockers.append(
                f"目标组件本地目录不存在：bundles/{bundle_id}/files/{target_c['dir'] or '.'}"
            )
        elif not target_path.is_dir():
            file_blockers.append(
                f"目标组件本地目录不是目录：bundles/{bundle_id}/files/{target_c['dir'] or '.'}"
            )
        else:
            _ensure_real_inside(target_path, bundle_files_real, "component directory")
            disk_files = _collect_regular_files(target_path)
            prefix = target_c["dir"] + "/" if target_c["dir"] else ""
            for rel_from_dir, size in disk_files:
                rel_bundle = prefix + rel_from_dir
                if fs_path_key(rel_bundle) not in other_explicit_paths:
                    target_files_map[rel_bundle] = size
    if file_blockers:
        warnings.extend(file_blockers)
        return plan

    # 独占归属：目标组件显式行中的全部文件，或旧独占目录推断出的全部文件，
    # 都是目标组件自己的文件；不存在“共享文件物理保留”的情况。
    deleted_paths = sorted(target_files_map)
    deleted_keys = {fs_path_key(path) for path in deleted_paths}
    files_to_delete = [
        {"bundle_id": bundle_id, "path": path, "size_bytes": target_files_map[path]}
        for path in deleted_paths
    ]
    kept_shared_files: list[dict[str, Any]] = []
    remaining_manifest = [
        row
        for row in (manifest_rows or [])
        if fs_path_key(_norm_manifest_path(row.get("path"))) not in deleted_keys
    ]
    if ownership_source == "exclusive_directory":
        warnings.append(
            "目标组件未登记 component_files.tsv 内容归属，且其 local_dir 与其他组件目录/内容根均不重叠；"
            "按独占目录推断文件归属（一个组件即一个文件夹，仅删除该目录内归属于它的文件）。"
        )
    warnings.append(
        "每个文件只归属一个组件；仅物理删除归属于目标组件的全部文件，"
        "其他组件内容、归属行与未归属孤立文件保持不动。"
    )
    if not other_active_items and not remaining_manifest:
        warnings.append(
            f"若 bundle 内没有其他保留文件，删除后将移除整个 bundle 目录（含 manifest.tsv、bundle.yaml）。"
        )
    public.update(
        {
            "shared": False,
            "estimated_files": len(files_to_delete),
            "estimated_bytes": sum(item["size_bytes"] for item in files_to_delete),
            "files_to_delete": files_to_delete,
            "kept_shared_files": kept_shared_files,
            "estimated_shared_files": 0,
            "can_delete": True,
        }
    )
    ownership_write_needed = ownership_path_existed or any(
        row["component_id"] == comp_id for row in ownership_rows
    )
    plan.update(
        {
            "can_delete": True,
            "ownership_write_needed": ownership_write_needed,
            "files_to_delete": files_to_delete,
            "kept_shared_files": kept_shared_files,
            "deleted_paths": set(deleted_paths),
            "deleted_keys": deleted_keys,
        }
    )
    return plan


@with_library_lock("library_root")
def preview_content_delete(
    library_root: str | os.PathLike[str], dataset_id: Any, component_id: Any
) -> dict[str, Any]:
    """Describe file-level component content deletion. Read-only."""
    root, marker = _library_context(library_root)
    return _content_plan(root, marker, dataset_id, component_id)["public"]


@with_library_lock("library_root")
def delete_component_content(
    library_root: str | os.PathLike[str],
    dataset_id: Any,
    component_id: Any,
    *,
    yes: bool = False,
    home: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    """Physically delete all files owned by the target component, then reset its metadata."""
    if not yes:
        raise RemovalError(
            "delete_component_content requires explicit confirmation (yes=True); nothing was changed"
        )
    root, marker = _library_context(library_root)
    plan = _content_plan(root, marker, dataset_id, component_id)
    conflict = _active_download_conflict(
        home, root, str(plan["public"]["dataset_id"]), str(plan["component_id"])
    )
    if conflict is not None:
        raise RemovalError(
            f"组件 {plan['component_id']} 存在进行中或已暂停的下载任务"
            f"（{conflict.get('id') or '未知任务'}，状态 {conflict.get('status') or '未知'}）；"
            "请先完成、取消或等待该任务结束后再删除；未删除任何内容"
        )
    if not plan["can_delete"]:
        raise RemovalError("cannot delete component content: " + "；".join(plan["warnings"]))
    comp_id: str = plan["component_id"]
    public: dict[str, Any] = plan["public"]
    dataset_id = public["dataset_id"]
    ds_dir: Path = plan["ds_dir"]
    doc: dict[str, Any] = plan["doc"]
    fieldnames: list[str] = plan["fieldnames"]
    rows: list[dict[str, str]] = plan["rows"]
    bundle_id: str = plan["target_bundle_id"]
    bundle_dir: Path = plan["bundle_dir"]
    bundle_files: Path = plan["bundle_files"]
    warnings: list[str] = list(plan["warnings"])
    library_id = str(marker["id"])
    ownership_rows: list[dict[str, str]] = [dict(row) for row in plan["ownership_rows"]]
    manifest_fields: list[str] = list(plan["manifest_fields"] or [])
    manifest_rows: list[dict[str, str]] = [
        dict(row) for row in (plan["manifest_rows"] or [])
    ]

    # 1) 重新校验全部待删文件；缺失/链接/越界在任何改动前拒绝。
    checked_files: list[tuple[str, Path, int]] = []
    for entry in plan["files_to_delete"]:
        rel = _safe_bundle_rel_path(entry["path"])
        file_path, size = _check_target_file(root, ds_dir, bundle_id, rel)
        if file_path is None or size is None:
            raise RemovalError(f"target file disappeared before deletion: {rel}")
        checked_files.append((rel, file_path, size))
    deleted_files = [
        {"bundle_id": bundle_id, "path": rel, "size_bytes": size}
        for rel, _path, size in checked_files
    ]
    deleted_paths = {item["path"] for item in deleted_files}
    deleted_keys = {fs_path_key(path) for path in deleted_paths}
    kept_shared_files = [dict(item) for item in plan["kept_shared_files"]]
    removed_files = len(deleted_files)
    freed_bytes = sum(item["size_bytes"] for item in deleted_files)

    # 2) 准备新元数据（全部在内存中完成）。
    new_rows = _reset_component_rows(rows, {comp_id})
    new_doc = dict(doc)
    new_doc["local_state"] = _local_state(new_rows)
    new_doc["size_gib"] = local_size_gib(new_rows)
    new_doc["updated_at"] = now_iso()
    _, readme_assets, _ = _scan_derived_assets(root, dataset_id)
    readme_text = render_dataset_readme(new_doc, new_rows, readme_assets)
    remaining_manifest = [
        row
        for row in manifest_rows
        if fs_path_key(_norm_manifest_path(row.get("path"))) not in deleted_keys
    ]
    ownership_remaining = [
        row for row in ownership_rows if row["component_id"] != comp_id
    ]
    bundle_key = fs_path_key(bundle_id)
    bundle_ownership_remaining = [
        row for row in ownership_remaining if fs_path_key(row.get("bundle_id")) == bundle_key
    ]

    comp_path = ds_dir / "components.tsv"
    yaml_path = ds_dir / "dataset.yaml"
    readme_path = ds_dir / "README.md"
    ownership_path = ds_dir / COMPONENT_FILES_NAME
    manifest_path = bundle_dir / "manifest.tsv"
    bundle_yaml_path = bundle_dir / "bundle.yaml"
    ownership_write_needed = bool(plan["ownership_write_needed"])
    snapshot_paths: list[Path] = [comp_path, yaml_path, readme_path, manifest_path, bundle_yaml_path]
    if ownership_write_needed:
        snapshot_paths.append(ownership_path)
    snapshots = _snapshot_files(snapshot_paths)
    bundle_doc_base = plan["bundle_doc_base"]
    bundle_yaml_missing = bool(plan["bundle_yaml_missing"])
    if os.path.lexists(long_path(bundle_yaml_path)):
        if not isinstance(bundle_doc_base, dict):
            raise RemovalError(f"bundle.yaml is not a mapping: {bundle_yaml_path}")
        new_bundle_doc = dict(bundle_doc_base)
    else:
        new_bundle_doc = {
            "schema": "omics-bundle/v1",
            "id": bundle_id,
            "dataset_id": dataset_id,
        }

    # 3) 事务：先把待删文件移入库内暂存（保留相对路径），再写元数据；失败恢复。
    staging_root = _ensure_dir_under(root, ["staging"], "staging directory")
    stage_dir = staging_root / f"removal-{uuid.uuid4().hex[:12]}"
    try:
        stage_dir.mkdir()
    except OSError as exc:
        raise RemovalError(f"cannot create removal staging directory {stage_dir}: {exc}") from exc
    moved: list[tuple[Path, Path]] = []
    bundle_moved = False
    remove_whole_bundle = False
    try:
        try:
            for rel, file_path, _size in checked_files:
                destination = stage_dir / "files" / bundle_id / Path(*rel.split("/"))
                _atomic_rename(file_path, destination)
                moved.append((file_path, destination))
            remaining_physical = _has_remaining_file_entries(bundle_files)
            remove_whole_bundle = (
                (not plan["other_active"])
                and (len(remaining_manifest) == 0)
                and (not remaining_physical)
                and (not bundle_ownership_remaining)
            )
            if (
                bundle_ownership_remaining
                and (not plan["other_active"])
                and not remaining_manifest
                and not remaining_physical
            ):
                owners = "、".join(sorted({row["component_id"] for row in bundle_ownership_remaining}))
                warnings.append(
                    f"bundle {bundle_id} 仍有其他组件的归属行（{owners}），为避免悬挂引用"
                    "保留 bundle 最小结构（manifest.tsv/bundle.yaml），不删除整个 bundle。"
                )
            if remove_whole_bundle:
                _atomic_rename(bundle_dir, stage_dir / "bundle")
                bundle_moved = True
            _write_component_table(comp_path, fieldnames, new_rows)
            dump_yaml(yaml_path, new_doc)
            atomic_write_text(readme_path, readme_text)
            if ownership_write_needed:
                try:
                    write_component_files(ds_dir, ownership_remaining)
                except ComponentFilesError as exc:
                    raise RemovalError(f"无法写入 {COMPONENT_FILES_NAME}：{exc}") from exc
            if not remove_whole_bundle:
                _write_manifest(manifest_path, manifest_fields, remaining_manifest)
                new_bundle_doc["files_count"] = len(remaining_manifest)
                new_bundle_doc["size_bytes"] = _manifest_rows_size(
                    remaining_manifest, bundle_files
                )
                dump_yaml(bundle_yaml_path, new_bundle_doc)
                _prune_empty_parent_dirs(bundle_files, deleted_paths)
        except Exception as exc:
            rollback_errors: list[str] = []
            if bundle_moved:
                try:
                    _atomic_rename(stage_dir / "bundle", bundle_dir)
                except Exception as rb_exc:
                    rollback_errors.append(f"restore bundle directory: {rb_exc}")
            rollback_errors.extend(_restore_snapshots(snapshots))
            for source, staged in reversed(moved):
                try:
                    _atomic_rename(staged, source)
                except Exception as rb_exc:
                    rollback_errors.append(f"restore file {source}: {rb_exc}")
            try:
                if os.path.lexists(long_path(stage_dir)):
                    remove_tree(stage_dir)
            except Exception as rb_exc:
                rollback_errors.append(f"cleanup {stage_dir}: {rb_exc}")
            if rollback_errors:
                raise RemovalError(
                    f"failed to delete component content for {comp_id}: {exc}; rollback incomplete: "
                    + "；".join(rollback_errors)
                    + f"。请检查暂存目录 {stage_dir}。"
                ) from exc
            raise RemovalError(
                f"failed to delete component content for {comp_id}; files and metadata were restored: {exc}"
            ) from exc
        # 4) 提交：清除暂存区，暂存文件才真正释放。
        try:
            remove_tree(stage_dir)
        except OSError as exc:
            warnings.append(
                f"内容已从 bundle 移除且元数据已更新，但临时暂存区清理失败，请手动清理：{stage_dir}（{exc}）"
            )
        if not remove_whole_bundle and bundle_yaml_missing:
            warnings.append(f"bundle {bundle_id} 缺少 bundle.yaml，已重建最小元数据。")
    finally:
        try:
            if (
                os.path.lexists(long_path(stage_dir))
                and stage_dir.is_dir()
                and not any(stage_dir.iterdir())
            ):
                stage_dir.rmdir()
        except OSError:
            pass

    return {
        "deleted": True,
        "library_id": library_id,
        "dataset_id": dataset_id,
        "component_id": comp_id,
        "affected_components": [dict(entry) for entry in public["affected_components"]],
        "removed_components": [comp_id],
        "deleted_files": deleted_files,
        "kept_shared_files": kept_shared_files,
        "removed_files": removed_files,
        "freed_bytes": freed_bytes,
        "removed_bundles": [bundle_id] if remove_whole_bundle else [],
        "warnings": list(warnings),
    }
