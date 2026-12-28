# -*- coding: utf-8 -*-
"""Migrate a verified entry from a dry-run plan into a library, with copy verification.

This module copies from the read-only source into a staging folder inside the target
library, verifies SHA-256 of every copied file, writes bundle/manifest/dataset docs,
then atomically moves the dataset folder into place. Source is only read.
"""

from __future__ import annotations

import csv
import fnmatch
import hashlib
import math
import os
import shutil
import uuid
from pathlib import Path, PurePosixPath
from typing import Any

from .component_files import ComponentFilesError, derive_component_root, write_component_files
from .migrate import LEGACY, MIGRATION_BUNDLE_ID, OWN, PUBLIC, REF
from .util import (
    atomic_write_text,
    dump_yaml,
    is_link_like,
    load_yaml,
    long_path,
    now_iso,
    read_json,
    remove_tree,
    fs_path_key,
    with_library_lock,
)

COMPONENT_FIELDS = [
    "component_id", "name", "type", "purpose", "purpose_short", "scope",
    "local_status", "bundle_id", "local_dir", "local_size_gib", "source_url", "notes",
]
VALID_COMPONENT_STATUS = {"downloaded", "partial", "not_downloaded", "unknown"}
ACTIVE_LOCAL_STATUSES = frozenset({"downloaded", "partial"})


class TransferError(Exception):
    pass


def sha256_file(path: str | os.PathLike[str], chunk: int = 4 * 1024 * 1024) -> str:
    h = hashlib.sha256()
    with open(long_path(path), "rb") as fh:
        while True:
            b = fh.read(chunk)
            if not b:
                break
            h.update(b)
    return h.hexdigest()


def _copy_one_file(src: Path, dst: Path, verify: bool) -> tuple[int, str]:
    """Copy once while hashing the source stream, then (optionally) read back dst to verify.

    Compared with copy2 + separate source hash + destination hash, this avoids a second
    full read of the slow source disk. The destination is still read back from disk when
    verify=True so a write/disk corruption is caught by a real SHA-256 comparison.
    """
    # Use the extended-length prefix here too: Path.mkdir() on an already existing
    # very deep staging directory would otherwise raise WinError 206 before open().
    Path(long_path(dst.parent)).mkdir(parents=True, exist_ok=True)
    h = hashlib.sha256()
    size = 0
    chunk = 4 * 1024 * 1024
    with open(long_path(src), "rb", buffering=0) as fin, open(long_path(dst), "wb", buffering=0) as fout:
        while True:
            buf = fin.read(chunk)
            if not buf:
                break
            view = memoryview(buf)
            h.update(view)
            written = 0
            while written < len(buf):
                n = fout.write(view[written:])
                if not n:
                    raise TransferError(f"short write while copying: {src} -> {dst}")
                written += n
            size += len(buf)
    try:
        shutil.copystat(long_path(src), long_path(dst))
    except OSError:
        # Metadata preservation must not hide a successful, hashable data copy.
        pass
    src_hash = h.hexdigest()
    if verify:
        actual_size = os.path.getsize(long_path(dst))
        if actual_size != size:
            raise TransferError(f"size mismatch after copy: {src} -> {dst} ({actual_size} != {size})")
        if sha256_file(dst) != src_hash:
            raise TransferError(f"checksum mismatch after copy: {src} -> {dst}")
    return size, src_hash


def _norm_rel(value: str | os.PathLike[str]) -> str:
    """Normalise a library-relative path or review glob to forward-slash form."""
    return str(value).replace("\\", "/").strip("/")


def _matches_exclude(rel: str, pattern: str) -> bool:
    """Match a source-relative path against a review decision's exclude glob.

    A trailing '/**' prunes the whole directory (and matches the directory itself);
    other patterns use shell-style globbing (including '*' for chunk suffixes).
    """
    rel_n = _norm_rel(rel)
    pat_n = _norm_rel(pattern)
    if pat_n.endswith("/**"):
        prefix = pat_n[:-3].rstrip("/")
        return rel_n == prefix or rel_n.startswith(prefix + "/")
    return fnmatch.fnmatchcase(rel_n, pat_n)


def _copy_source(
    src: Path,
    dst: Path,
    manifest_rel: PurePosixPath,
    records: list[dict],
    verify: bool,
    *,
    rel_to_source: PurePosixPath | None = None,
    excluded=None,
    skipped: list[dict] | None = None,
) -> None:
    if is_link_like(src):
        raise TransferError(f"symlink or junction is not supported in migration: {src}")
    scan_rel = rel_to_source if rel_to_source is not None else manifest_rel
    if os.path.isdir(long_path(src)):
        if excluded is not None and excluded(scan_rel.as_posix()):
            if skipped is not None:
                skipped.append({"path": scan_rel.as_posix(), "kind": "directory"})
            return
        Path(long_path(dst)).mkdir(parents=True, exist_ok=True)
        with os.scandir(long_path(src)) as it:
            entries = sorted(list(it), key=lambda e: e.name)
        for e in entries:
            child_rel = manifest_rel / e.name
            child_scan_rel = scan_rel / e.name
            if is_link_like(e.path):
                raise TransferError(f"symlink or junction is not supported in migration: {e.path}")
            if e.is_dir(follow_symlinks=False):
                _copy_source(Path(e.path), dst / e.name, child_rel, records, verify,
                             rel_to_source=child_scan_rel, excluded=excluded, skipped=skipped)
            elif e.is_file(follow_symlinks=False):
                if excluded is not None and excluded(child_scan_rel.as_posix()):
                    if skipped is not None:
                        skipped.append({
                            "path": child_scan_rel.as_posix(), "kind": "file",
                            "size_bytes": os.path.getsize(long_path(Path(e.path))),
                        })
                    continue
                size, digest = _copy_one_file(Path(e.path), dst / e.name, verify)
                records.append({"path": child_rel.as_posix(), "size_bytes": size, "sha256": digest})
            else:
                raise TransferError(f"unsupported filesystem entry: {e.path}")
    elif os.path.isfile(long_path(src)):
        if excluded is not None and excluded(scan_rel.as_posix()):
            if skipped is not None:
                skipped.append({
                    "path": scan_rel.as_posix(), "kind": "file",
                    "size_bytes": os.path.getsize(long_path(src)),
                })
            return
        dst.parent.mkdir(parents=True, exist_ok=True)
        size, digest = _copy_one_file(src, dst, verify)
        records.append({"path": manifest_rel.as_posix(), "size_bytes": size, "sha256": digest})
    else:
        raise TransferError(f"source path not found or not a regular file/directory: {src}")


def _local_state(components: list[dict]) -> str:
    statuses = [c.get("local_status", "unknown") for c in components]
    if not statuses:
        return "unknown"
    if all(s == "downloaded" for s in statuses):
        return "downloaded"
    if any(s in {"downloaded", "partial"} for s in statuses):
        return "partial"
    if all(s == "unknown" for s in statuses):
        return "unknown"
    return "not_downloaded"


def _migration_ownership_rows(
    records: list[dict],
    components: list[dict],
) -> tuple[list[dict[str, str]], dict[str, list[str]]]:
    """Infer safe per-file ownership for a migrated dataset when unambiguous.

    A single active component owns all migrated files.  With several active
    components, each must have a non-empty ``local_dir`` and its file prefix
    must be disjoint from the others.  Anything ambiguous is left without an
    ownership table so the existing safe legacy inference/refusal still applies.
    """
    paths = [str(record.get("path") or "") for record in records if record.get("path")]
    active = [
        component for component in components
        if component.get("local_status") in ACTIVE_LOCAL_STATUSES
    ]
    if not paths or not active:
        return [], {}
    component_ids = [str(component.get("component_id") or "").strip() for component in active]
    if any(not cid for cid in component_ids) or len(set(component_ids)) != len(component_ids):
        return [], {}
    assignments: dict[str, list[str]] = {}
    if len(active) == 1:
        assignments[component_ids[0]] = list(paths)
    else:
        used: set[str] = set()
        for component, cid in zip(active, component_ids):
            local_dir = str(component.get("local_dir") or "").strip().replace("\\", "/").strip("/")
            if not local_dir:
                return [], {}
            prefix = fs_path_key(local_dir)
            selected = [
                path for path in paths
                if fs_path_key(path) == prefix or fs_path_key(path).startswith(prefix + "/")
            ]
            if not selected:
                return [], {}
            selected_keys = {fs_path_key(path) for path in selected}
            if used & selected_keys:
                return [], {}
            used |= selected_keys
            assignments[cid] = selected
    rows = [
        {"component_id": cid, "bundle_id": MIGRATION_BUNDLE_ID, "path": path}
        for cid, owned_paths in assignments.items()
        for path in owned_paths
    ]
    return rows, assignments


def local_size_gib(components: Any) -> float:
    """Sum component local_size_gib for active (downloaded or partial) components.

    This is the single size_gib definition shared by download/ingest commit and
    content deletion; both used to disagree when a dataset had partial content.
    """
    total = 0.0
    for component in components or []:
        if not isinstance(component, dict):
            continue
        if str(component.get("local_status") or "").strip() not in ACTIVE_LOCAL_STATUSES:
            continue
        raw = str(component.get("local_size_gib") or "").strip()
        if not raw:
            continue
        try:
            value = float(raw)
        except (TypeError, ValueError):
            continue
        if math.isfinite(value):
            total += value
    return round(total, 4)


def read_component_rows(dataset_dir: str | os.PathLike[str]) -> list[dict[str, str]]:
    """Best-effort read of components.tsv for README regeneration."""
    path = Path(dataset_dir) / "components.tsv"
    if not path.is_file() or is_link_like(path):
        return []
    try:
        with open(long_path(path), "r", encoding="utf-8-sig", newline="") as fh:
            return [dict(row) for row in csv.DictReader(fh, delimiter="\t")]
    except (OSError, UnicodeError, csv.Error):
        return []


def read_readme_assets(readme_path: Path) -> list[dict[str, str]] | None:
    """Best-effort parse of an existing README asset table so it survives regeneration."""
    try:
        lines = readme_path.read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeError):
        return None
    try:
        start = next(i for i, line in enumerate(lines) if line.strip() == "## 可复用资产")
    except StopIteration:
        return None
    assets: list[dict[str, str]] = []
    for line in lines[start + 1:]:
        if line.startswith("## "):
            break
        if not line.startswith("|"):
            continue
        cells = [cell.strip() for cell in line.strip().strip("|").split("|")]
        if len(cells) < 3:
            continue
        if cells[0] in {"资产", ""} or all(set(cell) <= set("-: ") for cell in cells):
            continue
        assets.append({"asset_id": cells[0], "description": cells[1], "status": cells[2]})
    return assets or None


def refresh_dataset_readme(
    dataset_dir: str | os.PathLike[str], assets: list[dict[str, str]] | None = None
) -> None:
    """Regenerate a dataset README from the current dataset.yaml/components.tsv.

    When ``assets`` is omitted the existing README asset table is preserved.
    """
    ds_dir = Path(dataset_dir)
    yaml_path = ds_dir / "dataset.yaml"
    try:
        doc = load_yaml(yaml_path)
    except Exception as exc:
        raise TransferError(f"cannot read dataset metadata for README: {yaml_path}: {exc}") from exc
    if not isinstance(doc, dict):
        raise TransferError(f"dataset.yaml is not a mapping: {yaml_path}")
    components = read_component_rows(ds_dir)
    readme_path = ds_dir / "README.md"
    if assets is None:
        assets = read_readme_assets(readme_path)
    atomic_write_text(readme_path, render_dataset_readme(doc, components, assets))


def render_dataset_readme(dataset: dict, components: list[dict], assets: list[dict] | None = None) -> str:
    """One-screen human-readable summary, generated from structured metadata."""
    lines = [f"# {dataset.get('id') or dataset.get('dataset_id')} — {dataset.get('title', '')}", ""]
    summary = dataset.get("summary")
    if summary:
        lines += [str(summary), ""]
    lines += [
        f"- 来源类型：{dataset.get('origin', '')}" + (f" / {dataset['source_type']}" if dataset.get("source_type") else "")
        + f"；来源：{dataset.get('source', '') or '—'}",
        f"- Accession / ID：{dataset.get('accession') or dataset.get('id') or '—'}",
        f"- Assay：{dataset.get('assay') or '—'}；物种：{dataset.get('species') or '—'}",
        f"- 本地状态：{dataset.get('local_state') or 'unknown'}；大小：{dataset.get('size_gib', '—')} GiB",
    ]
    study = dataset.get("study") or {}
    if isinstance(study, dict) and study:
        paper = study.get("title") or ""
        bits = []
        if study.get("first_author"):
            bits.append(str(study["first_author"]))
        if study.get("year"):
            bits.append(str(study["year"]))
        if study.get("journal"):
            bits.append(str(study["journal"]))
        if study.get("doi"):
            bits.append("doi:" + str(study["doi"]))
        if study.get("pmid"):
            bits.append("PMID:" + str(study["pmid"]))
        if paper:
            lines.append(f"- 论文：{paper}" + (f"（{'；'.join(bits)}）" if bits else ""))
    lines += ["", "## 作者/来源组件", "", "| 组件 | 说明 | 类型 | 本地状态 |", "|---|---|---|---|"]
    for c in components:
        status = c.get("local_status", "unknown")
        lines.append(f"| {c.get('name', '')} | {c.get('purpose_short') or c.get('purpose', '')} | {c.get('type', '')} | {status} |")
    if assets:
        lines += ["", "## 可复用资产", "", "| 资产 | 用途 | 状态 |", "|---|---|---|"]
        for a in assets:
            lines.append(f"| {a.get('asset_id', '')} | {a.get('description', '')} | {a.get('status', '')} |")
    lines += ["", "> 本文件由 omicsds 从 dataset.yaml / components.tsv 自动生成，请勿手工维护。"]
    return "\n".join(lines).rstrip() + "\n"


@with_library_lock("library_root")
def apply_migration(
    plan_path: str | os.PathLike[str],
    library_root: str | os.PathLike[str],
    dataset_ids: list[str],
    metadata_path: str | os.PathLike[str] | None = None,
    *,
    verify: bool = True,
    decisions_path: str | os.PathLike[str] | None = None,
) -> list[dict[str, Any]]:
    """Apply selected dataset entries from a plan. Refuses to overwrite existing datasets.

    Reviewed entries require a decision file. Only decisions marked verified/high may be
    applied; copy_with_exclusions additionally prunes the listed source-relative globs.
    Provisional (partial/unverified) exclusions are refused under the strict gate.
    """
    plan = read_json(Path(plan_path), default=None)
    if not isinstance(plan, dict) or plan.get("schema") != "omics-migration-plan/v1":
        raise TransferError(f"not a migration plan: {plan_path}")
    metadata: dict = {}
    if metadata_path:
        meta_doc = load_yaml(Path(metadata_path)) or {}
        metadata = meta_doc.get("datasets") if isinstance(meta_doc, dict) else None
        if not isinstance(metadata, dict):
            raise TransferError("metadata file must contain a 'datasets' mapping")
    decisions_doc: dict = {}
    decisions: dict = {}
    if decisions_path:
        loaded = read_json(Path(decisions_path), default=None)
        if not isinstance(loaded, dict) or not isinstance(loaded.get("decisions"), dict):
            raise TransferError(f"not a migration review decisions file: {decisions_path}")
        if loaded.get("schema") and loaded.get("schema") != "omics-migration-review/v1":
            raise TransferError(f"unsupported review decisions schema: {loaded.get('schema')}")
        decisions_doc = loaded
        decisions = loaded["decisions"]
    lib = Path(library_root)
    if not (lib / ".omics-library" / "library.yaml").exists():
        raise TransferError(f"target is not a library: {lib}")
    source_root = Path(plan["source_root"])
    entries = {e["dataset_id"]: e for e in plan.get("entries", [])}
    merge_groups = decisions_doc.get("merge_groups") or []
    results: list[dict[str, Any]] = []
    for dataset_id in dataset_ids:
        entry = entries.get(dataset_id)
        merge_group: dict[str, Any] | None = None
        if entry is None:
            for group in merge_groups:
                if group.get("merged_dataset_id") != dataset_id:
                    continue
                members = [str(m) for m in (group.get("members") or [])]
                if not members:
                    raise TransferError(f"merge group for {dataset_id} has no members")
                member_entries = []
                for mid in members:
                    me = entries.get(mid)
                    if not isinstance(me, dict):
                        raise TransferError(f"merge group {dataset_id}: member {mid} not found in plan")
                    if me.get("action") != "copy":
                        raise TransferError(f"merge group {dataset_id}: member {mid} is not a copy action")
                    member_entries.append(me)
                zones = {str(me.get("zone")) for me in member_entries}
                if len(zones) != 1 or next(iter(zones)) not in (PUBLIC, OWN):
                    raise TransferError(f"merge group {dataset_id}: members must share datasets/public or datasets/own zone")
                zone_m = next(iter(zones))
                merged_paths: list[dict[str, Any]] = []
                for me in member_entries:
                    for pi in me.get("paths", []):
                        if not pi.get("exists"):
                            raise TransferError(f"merge group {dataset_id}: source path missing {pi.get('source_rel')}")
                        mp = dict(pi)
                        mp["target_rel"] = f"{zone_m}/{dataset_id}/bundles/{MIGRATION_BUNDLE_ID}/files/{pi['source_rel']}"
                        merged_paths.append(mp)
                total_bytes_m = sum(int(me.get("size_bytes") or 0) for me in member_entries)
                entry = {
                    "dataset_id": dataset_id,
                    "title": group.get("title") or member_entries[0].get("title") or dataset_id,
                    "category": member_entries[0].get("category", ""),
                    "zone": zone_m,
                    "action": "copy",
                    "size_bytes": total_bytes_m,
                    "size_gib": round(total_bytes_m / 1024**3, 3),
                    "paths": merged_paths,
                    "flags": [f"合并版本组：{', '.join(members)}"],
                    "review_required": True,
                    "merged_from": members,
                }
                merge_group = group
                break
        elif merge_groups:
            for group in merge_groups:
                if dataset_id in [str(m) for m in (group.get("members") or [])]:
                    raise TransferError(
                        f"dataset {dataset_id} belongs to merge group {group.get('merged_dataset_id')}; "
                        f"apply the canonical merged dataset instead"
                    )
        if not entry:
            raise TransferError(f"dataset not found in plan: {dataset_id}")
        if entry.get("action") != "copy":
            raise TransferError(f"dataset {dataset_id} is marked action={entry.get('action')}, refusing to apply")
        decision = decisions.get(dataset_id)
        decision_info: dict[str, Any] | None = None
        excluded_patterns: list[str] = []
        if merge_group is not None:
            # The merge group carries its gate on the reviewed member(s) with recommendation=merge_versions.
            decision = None
            for mid in [str(m) for m in (merge_group.get("members") or [])]:
                md = decisions.get(mid)
                if isinstance(md, dict) and md.get("recommendation") == "merge_versions":
                    decision = md
                    break
            recommendation = str((decision or {}).get("recommendation", ""))
            verification = str((decision or {}).get("verification_status", "")).lower()
            confidence = str((decision or {}).get("confidence", "")).lower()
            if decision is None:
                raise TransferError(f"merge group {dataset_id}: no member decision with recommendation=merge_versions")
            if verification != "verified" or confidence != "high":
                raise TransferError(
                    f"merge group {dataset_id}: strict review gate refuses merge_versions with "
                    f"verification_status={verification or 'unknown'}, confidence={confidence or 'unknown'}"
                )
            decision_info = {
                "recommendation": "merge_versions",
                "verification_status": verification,
                "confidence": confidence,
                "review_generated_at": decisions_doc.get("generated_at", ""),
                "exclude_paths": [],
                "merged_from_dataset_ids": [str(m) for m in (merge_group.get("members") or [])],
            }
        elif entry.get("review_required"):
            if not isinstance(decision, dict):
                raise TransferError(
                    f"dataset {dataset_id} requires review before copy: {'; '.join(entry.get('flags', []))}; "
                    f"no matching decision in {decisions_path or '(no --decisions file supplied)'}"
                )
            recommendation = str(decision.get("recommendation", ""))
            verification = str(decision.get("verification_status", "")).lower()
            confidence = str(decision.get("confidence", "")).lower()
            if recommendation not in {"copy_all", "copy_with_exclusions"}:
                raise TransferError(
                    f"dataset {dataset_id}: decision recommendation={recommendation!r} cannot be applied directly "
                    "(merge_versions / skip / needs_user need a separate path)"
                )
            if verification != "verified" or confidence != "high":
                raise TransferError(
                    f"dataset {dataset_id}: strict review gate refuses {recommendation} with "
                    f"verification_status={verification or 'unknown'}, confidence={confidence or 'unknown'}; "
                    "resolve the review to verified/high or keep the files without exclusions"
                )
            if recommendation == "copy_with_exclusions":
                excluded_patterns = [_norm_rel(p) for p in (decision.get("exclude_paths") or []) if str(p).strip()]
                if not excluded_patterns:
                    raise TransferError(f"dataset {dataset_id}: copy_with_exclusions requires non-empty exclude_paths")
            decision_info = {
                "recommendation": recommendation,
                "verification_status": verification,
                "confidence": confidence,
                "review_generated_at": decisions_doc.get("generated_at", ""),
                "exclude_paths": excluded_patterns,
            }
        zone = entry.get("zone")
        if zone not in (PUBLIC, OWN, REF, LEGACY):
            raise TransferError(f"dataset {dataset_id}: unsupported zone '{zone}'")
        final_dir = lib / zone / dataset_id
        if final_dir.exists():
            raise TransferError(f"target already exists, refusing to overwrite: {final_dir}")
        tmp_dir = lib / "staging" / f"migrate-{dataset_id}-{uuid.uuid4().hex[:8]}"
        tmp_dir.mkdir(parents=True, exist_ok=False)
        try:
            records: list[dict] = []
            skipped: list[dict] = []
            hits: dict[str, list[str]] = {p: [] for p in excluded_patterns}

            def matcher(rel: str) -> bool:
                matched = [p for p in excluded_patterns if _matches_exclude(rel, p)]
                for p in matched:
                    hits[p].append(rel)
                return bool(matched)

            bundle_id = None
            if zone in (PUBLIC, OWN):
                meta = metadata.get(dataset_id)
                if not isinstance(meta, dict):
                    raise TransferError(f"metadata missing for dataset {dataset_id} in {metadata_path}")
                bundle_id = MIGRATION_BUNDLE_ID
                bundle_files = tmp_dir / "bundles" / bundle_id / "files"
                for pi in entry.get("paths", []):
                    if not pi.get("exists"):
                        raise TransferError(f"source path missing: {pi.get('source_rel')}")
                    src = source_root / pi["source_rel"]
                    prefix = f"{zone}/{dataset_id}/"
                    if not str(pi.get("target_rel", "")).startswith(prefix):
                        raise TransferError(f"unexpected target path in plan: {pi.get('target_rel')}")
                    rel_inside = pi["target_rel"][len(prefix):]
                    dst = tmp_dir / rel_inside
                    expected = bundle_files / pi["source_rel"]
                    if dst != expected:
                        raise TransferError(f"plan target mapping mismatch for {dataset_id}: {rel_inside}")
                    _copy_source(
                        src, dst, PurePosixPath(pi["source_rel"].replace("\\", "/")), records, verify,
                        rel_to_source=PurePosixPath(_norm_rel(pi["source_rel"])),
                        excluded=matcher if excluded_patterns else None, skipped=skipped,
                    )
                records.sort(key=lambda r: r["path"])
                total_bytes = sum(r["size_bytes"] for r in records)
                if not records:
                    raise TransferError(f"no files copied for dataset {dataset_id}")
                if excluded_patterns:
                    unmatched = [p for p in excluded_patterns if not hits[p]]
                    if unmatched:
                        raise TransferError(
                            f"dataset {dataset_id}: exclude patterns matched no source files: {'; '.join(unmatched)}"
                        )

                bundle_dir = tmp_dir / "bundles" / bundle_id
                dump_yaml(bundle_dir / "bundle.yaml", {
                    "schema": "omics-bundle/v1",
                    "id": bundle_id,
                    "dataset_id": dataset_id,
                    "acquired_at": now_iso(),
                    "source": "migration",
                    "source_root": str(source_root),
                    "note": "Migrated from old library; relative source paths preserved under files/.",
                    "files_count": len(records),
                    "size_bytes": total_bytes,
                    **({"merged_from": entry["merged_from"]} if entry.get("merged_from") else {}),
                })
                _write_manifest(bundle_dir / "manifest.tsv", records)

                raw_components = meta.get("components") or []
                if not isinstance(raw_components, list) or not raw_components:
                    raise TransferError(f"metadata for {dataset_id} must include a non-empty components list")
                components = []
                for c in raw_components:
                    if not isinstance(c, dict):
                        raise TransferError(f"component metadata for {dataset_id} is not a mapping")
                    cc = {k: c.get(k, "") for k in COMPONENT_FIELDS}
                    if cc["local_status"] not in VALID_COMPONENT_STATUS:
                        raise TransferError(f"invalid local_status in {dataset_id}: {cc['local_status']!r}")
                    components.append(cc)
                ownership_rows, ownership_assignments = _migration_ownership_rows(records, components)
                ownership_generated = False
                ownership_note = ""
                if ownership_rows:
                    try:
                        write_component_files(tmp_dir, ownership_rows)
                    except ComponentFilesError as exc:
                        ownership_rows = []
                        ownership_assignments = {}
                        ownership_note = f"无法自动生成逐文件归属（{exc}）；保留旧独占目录推断"
                        try:
                            (tmp_dir / "component_files.tsv").unlink(missing_ok=True)
                        except OSError:
                            pass
                    else:
                        ownership_generated = True
                        size_by_path = {
                            fs_path_key(str(record.get("path") or "")): int(record.get("size_bytes") or 0)
                            for record in records
                        }
                        by_cid = {component["component_id"]: component for component in components}
                        for cid, owned_paths in ownership_assignments.items():
                            root = derive_component_root(owned_paths)
                            root_path = str(root.get("path") or "")
                            if root.get("kind") == "file":
                                folder = str(PurePosixPath(root_path).parent)
                                if folder == ".":
                                    folder = ""
                            else:
                                folder = root_path
                            component = by_cid[cid]
                            component["bundle_id"] = MIGRATION_BUNDLE_ID
                            component["local_dir"] = folder
                            component["local_size_gib"] = str(round(
                                sum(size_by_path.get(fs_path_key(path), 0) for path in owned_paths) / 1024**3,
                                6,
                            ))
                elif len([c for c in components if c["local_status"] in ACTIVE_LOCAL_STATUSES]) > 1:
                    ownership_note = "多组件共用迁移目录且无法按 local_dir 唯一归属；保留旧独占目录推断"
                with open(tmp_dir / "components.tsv", "w", encoding="utf-8", newline="") as fh:
                    w = csv.DictWriter(fh, fieldnames=COMPONENT_FIELDS, delimiter="\t", lineterminator="\n")
                    w.writeheader()
                    w.writerows(components)

                dataset = {k: v for k, v in meta.items() if k != "components"}
                dataset["schema"] = "omics-dataset/v1"
                dataset["id"] = dataset_id
                dataset["origin"] = "public" if zone == PUBLIC else "own"
                dataset.setdefault("last_checked", now_iso()[:10])
                dataset["updated_at"] = now_iso()
                dataset["local_state"] = _local_state(components)
                dataset["size_gib"] = round(total_bytes / 1024**3, 4)
                if decision_info:
                    dataset["migration_decision"] = decision_info
                if merge_group is not None:
                    dataset.setdefault("versions", merge_group.get("versions") or [])
                    dataset["merged_from_dataset_ids"] = list(entry.get("merged_from") or [])
                    aliases = list(dataset.get("aliases") or [])
                    for mid in dataset["merged_from_dataset_ids"]:
                        if mid not in aliases:
                            aliases.append(mid)
                    dataset["aliases"] = aliases
                dump_yaml(tmp_dir / "dataset.yaml", dataset)
                (tmp_dir / "README.md").write_text(render_dataset_readme(dataset, components, []), encoding="utf-8", newline="\n")
            else:
                # Shared references and legacy archives: copy into original/, keep a manifest relative to the archive root.
                for pi in entry.get("paths", []):
                    if not pi.get("exists"):
                        raise TransferError(f"source path missing: {pi.get('source_rel')}")
                    src = source_root / pi["source_rel"]
                    prefix = f"{zone}/{dataset_id}/"
                    if not str(pi.get("target_rel", "")).startswith(prefix):
                        raise TransferError(f"unexpected target path in plan: {pi.get('target_rel')}")
                    rel_inside = pi["target_rel"][len(prefix):]
                    dst = tmp_dir / rel_inside
                    expected = tmp_dir / "original" / pi["source_rel"]
                    if dst != expected:
                        raise TransferError(f"plan target mapping mismatch for {dataset_id}: {rel_inside}")
                    manifest_rel = PurePosixPath("original") / PurePosixPath(pi["source_rel"].replace("\\", "/"))
                    _copy_source(
                        src, dst, manifest_rel, records, verify,
                        rel_to_source=PurePosixPath(_norm_rel(pi["source_rel"])),
                        excluded=matcher if excluded_patterns else None, skipped=skipped,
                    )
                records.sort(key=lambda r: r["path"])
                total_bytes = sum(r["size_bytes"] for r in records)
                if not records:
                    raise TransferError(f"no files copied for dataset {dataset_id}")
                if excluded_patterns:
                    unmatched = [p for p in excluded_patterns if not hits[p]]
                    if unmatched:
                        raise TransferError(
                            f"dataset {dataset_id}: exclude patterns matched no source files: {'; '.join(unmatched)}"
                        )
                _write_manifest(tmp_dir / "manifest.tsv", records)
                meta = metadata.get(dataset_id) if isinstance(metadata, dict) else None
                if not isinstance(meta, dict):
                    meta = {}
                title = meta.get("title") or entry.get("title") or dataset_id
                if zone == REF:
                    ref_doc = {
                        "schema": "omics-reference/v1",
                        "id": dataset_id,
                        "title": title,
                        "kind": meta.get("kind", "shared_reference"),
                        "source": "migration",
                        "created_at": now_iso(),
                        "files_count": len(records),
                        "size_bytes": total_bytes,
                        "note": "Migrated shared reference/annotation. Original relative paths are under original/.",
                    }
                    if decision_info:
                        ref_doc["migration_decision"] = decision_info
                    dump_yaml(tmp_dir / "reference.yaml", ref_doc)
                    (tmp_dir / "README.md").write_text(
                        f"# {dataset_id} — {title}\n\n共享参考/注释归档。原始相对路径保留在 `original/` 下；逐文件清单与校验见 `manifest.tsv`。\n",
                        encoding="utf-8", newline="\n",
                    )
                else:
                    (tmp_dir / "README.md").write_text(
                        f"# {dataset_id} — {title}\n\n旧盘中非交付型的分析与衍生文件，只读 legacy 归档。保留原始相对路径于 `original/` 下；不进入新规范的可复用资产推荐。逐文件清单见 `manifest.tsv`。\n",
                        encoding="utf-8", newline="\n",
                    )
            final_dir.parent.mkdir(parents=True, exist_ok=True)
            os.replace(long_path(tmp_dir), long_path(final_dir))
            results.append({
                "dataset_id": dataset_id,
                "kind": "dataset" if zone in (PUBLIC, OWN) else ("reference" if zone == REF else "legacy"),
                "library": str(lib),
                "relative_path": f"{zone}/{dataset_id}",
                "files": len(records),
                "bytes": total_bytes,
                "sha256_verified": bool(verify),
                "bundle_id": bundle_id,
                "excluded_patterns": excluded_patterns,
                "excluded_entries": len(skipped),
                "excluded_bytes_known": sum(int(s.get("size_bytes", 0)) for s in skipped),
                "ownership_generated": ownership_generated if zone in (PUBLIC, OWN) else False,
                "ownership_rows": len(ownership_rows) if zone in (PUBLIC, OWN) else 0,
                **({"ownership_note": ownership_note} if zone in (PUBLIC, OWN) and ownership_note else {}),
                **({"merged_from": entry["merged_from"]} if entry.get("merged_from") else {}),
            })
        except Exception as exc:
            if tmp_dir.exists():
                try:
                    remove_tree(tmp_dir)
                except OSError as cleanup_exc:
                    raise TransferError(f"{exc}; cleanup failed for {tmp_dir}: {cleanup_exc}") from exc
            raise
    return results


def _write_manifest(path: Path, records: list[dict]) -> None:
    with open(path, "w", encoding="utf-8", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=["path", "size_bytes", "sha256"], delimiter="\t", lineterminator="\n")
        w.writeheader()
        w.writerows(records)


def _check_manifest(manifest: Path, base_dir: Path, label: str, issues: list[str], full_hash: bool) -> tuple[int, int]:
    files_checked = 0
    bytes_checked = 0
    with open(manifest, "r", encoding="utf-8-sig", newline="") as fh:
        for row in csv.DictReader(fh, delimiter="\t"):
            rel = row.get("path", "")
            p = base_dir / Path(*rel.split("/"))
            if not os.path.exists(long_path(p)):
                issues.append(f"{label}: missing file {rel}")
                continue
            try:
                size = os.path.getsize(long_path(p))
            except OSError as exc:
                issues.append(f"{label}: cannot stat {rel}: {exc}")
                continue
            files_checked += 1
            bytes_checked += size
            if str(size) != str(row.get("size_bytes", "")):
                issues.append(f"{label}: size mismatch {rel} ({size} != {row.get('size_bytes')})")
            if full_hash and sha256_file(p) != row.get("sha256"):
                issues.append(f"{label}: sha256 mismatch {rel}")
    return files_checked, bytes_checked


def verify_library(library_root: str | os.PathLike[str], *, full_hash: bool = False) -> dict[str, Any]:
    """Check dataset bundles, references and legacy archives. With full_hash=False only existence/size are checked."""
    root = Path(library_root)
    issues: list[str] = []
    files_checked = 0
    bytes_checked = 0
    bundles_checked = 0
    references_checked = 0
    legacy_checked = 0
    derived_checked = 0
    for origin in ("public", "own"):
        base = root / "datasets" / origin
        if not base.exists():
            continue
        for ds_dir in sorted([p for p in base.iterdir() if p.is_dir()]):
            for req in ("dataset.yaml", "components.tsv"):
                if not (ds_dir / req).exists():
                    issues.append(f"{ds_dir.name}: missing {req}")
            bundles = ds_dir / "bundles"
            if not bundles.exists():
                continue
            for bdir in sorted([p for p in bundles.iterdir() if p.is_dir()]):
                manifest = bdir / "manifest.tsv"
                if not manifest.exists():
                    issues.append(f"{ds_dir.name}/{bdir.name}: missing manifest.tsv")
                    continue
                bundles_checked += 1
                fc, bc = _check_manifest(manifest, bdir / "files", f"{ds_dir.name}/{bdir.name}", issues, full_hash)
                files_checked += fc
                bytes_checked += bc
    for sub, counter_name in (("references", "references"), ("legacy", "legacy")):
        base = root / sub
        if not base.exists():
            continue
        for d in sorted([p for p in base.iterdir() if p.is_dir()]):
            manifest = d / "manifest.tsv"
            if not manifest.exists():
                continue
            if sub == "references":
                references_checked += 1
            else:
                legacy_checked += 1
            fc, bc = _check_manifest(manifest, d, f"{sub}/{d.name}", issues, full_hash)
            files_checked += fc
            bytes_checked += bc
    derived_base = root / "derived"
    if derived_base.exists():
        for d in sorted([p for p in derived_base.iterdir() if p.is_dir()]):
            manifest = d / "manifest.tsv"
            if not manifest.exists():
                continue
            derived_checked += 1
            fc, bc = _check_manifest(manifest, d / "files", f"derived/{d.name}", issues, full_hash)
            files_checked += fc
            bytes_checked += bc
    return {
        "library": str(root), "ok": not issues,
        "bundles_checked": bundles_checked,
        "references_checked": references_checked,
        "legacy_checked": legacy_checked,
        "derived_checked": derived_checked,
        "files_checked": files_checked, "bytes_checked": bytes_checked, "issues": issues,
    }
