# -*- coding: utf-8 -*-
"""Catalog: scan online libraries, cache metadata for offline libraries, search/show."""

from __future__ import annotations

import csv
import json
import os
from collections import defaultdict
from datetime import datetime
from pathlib import Path
from typing import Any

from .excel import build_index_rows, write_index_xlsx
from .component_files import ComponentFilesError, derive_component_root, read_component_files
from .bulk import BulkError, validate_bulk_descriptor
from .downloads import DownloadError, group_downloads, read_download_manifest
from .library import LibraryError, probe_library, read_marker
from .registry import catalog_cache_path, load_registry, save_registry
from .removal import list_trash
from .util import load_yaml, now_iso, read_json, resolve_path, with_state_lock, write_json


class CatalogError(Exception):
    pass


def _as_list(value: Any) -> list:
    if value is None:
        return []
    if isinstance(value, list):
        return value
    if isinstance(value, (tuple, set)):
        return list(value)
    return [value]


def _str_or_blank(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, (list, tuple)):
        return "; ".join(str(x) for x in value)
    return str(value)


def _num(value: Any) -> float | str:
    if value is None or value == "":
        return ""
    try:
        return round(float(value), 4)
    except (TypeError, ValueError):
        return ""


def format_paper_short(study: Any) -> str:
    if not study:
        return ""
    if isinstance(study, str):
        return study
    if not isinstance(study, dict):
        return ""
    parts = []
    author = study.get("first_author") or study.get("authors") or study.get("author")
    if isinstance(author, list):
        author = author[0] if author else ""
    year = study.get("year") or ""
    journal = study.get("journal") or ""
    if author or year or journal:
        s = ""
        if author:
            s += str(author)
            if year:
                s += f" ({year})"
        elif year:
            s += str(year)
        if journal:
            s += f", {journal}"
        parts.append(s)
    doi = study.get("doi") or ""
    pmid = study.get("pmid") or ""
    if doi:
        parts.append(f"doi:{doi}")
    elif pmid:
        parts.append(f"PMID:{pmid}")
    if parts:
        return "; ".join(parts)
    return _str_or_blank(study.get("title"))


def _compute_local_state(components: list[dict], declared: Any = None) -> str:
    # ``dataset.yaml.local_state`` is derived bookkeeping.  Component records
    # are the source of truth; a stale explicit value must never mask them.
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


def _verify_component_local(
    ds_dir: Path,
    component: dict,
    ownership_rows: list[dict],
    checked_at: str,
) -> None:
    """Lightweight verification of an active component's content root on disk.

    This checks only the component's declared content root (file/folder), not
    every manifest hash; ``omicsds verify`` remains the full integrity check.
    Read-only and metadata-only declarations without a bundle/local_dir are
    reported as unverified rather than failed.
    """
    component["local_verified"] = None
    component["local_verified_at"] = checked_at
    component["local_verification_error"] = ""
    if component.get("local_status") not in {"downloaded", "partial"}:
        return
    bundle_id = str(component.get("bundle_id") or "").strip()
    if not bundle_id or bundle_id in {".", ".."} or any(ch in bundle_id for ch in ("/", "\\")):
        component["local_verification_error"] = "缺少安全的 bundle 信息，无法核实本地内容根"
        return
    files_root = ds_dir / "bundles" / bundle_id / "files"
    cid = component.get("component_id")
    rows = [row for row in ownership_rows if row.get("component_id") == cid]
    if rows:
        try:
            root = derive_component_root([row.get("path", "") for row in rows])
        except ComponentFilesError as exc:
            component["local_verification_error"] = f"归属信息无法推导内容根：{exc}"
            return
        root_path = str(root.get("path") or "")
        parts = [part for part in root_path.split("/") if part]
        target = files_root.joinpath(*parts) if parts else files_root
        label = f"bundles/{bundle_id}/files/{root_path}".rstrip("/")
        try:
            ok = target.is_file() if root.get("kind") == "file" else target.is_dir()
        except OSError:
            ok = False
    else:
        local_dir = str(component.get("local_dir") or "").strip().replace("\\", "/")
        if not local_dir:
            component["local_verification_error"] = "没有文件归属表或 local_dir，无法核实本地内容根"
            return
        parts = local_dir.split("/")
        if any(part in {"", ".", ".."} for part in parts):
            component["local_verification_error"] = "local_dir 不合法，无法核实本地内容根"
            return
        target = files_root.joinpath(*parts)
        label = f"bundles/{bundle_id}/files/{local_dir}"
        try:
            ok = target.is_dir()
        except OSError:
            ok = False
    if ok:
        component["local_verified"] = True
        return
    component["local_verified"] = False
    component["local_verification_error"] = (
        f"登记为 {component.get('local_status')}，但未找到本地内容根 {label}"
    )


def _read_components(path: Path, dataset_id: str, warnings: list[str]) -> list[dict]:
    if not path.exists():
        return []
    rows: list[dict] = []
    try:
        with open(path, "r", encoding="utf-8-sig", newline="") as fh:
            reader = csv.DictReader(fh, delimiter="\t")
            for raw in reader:
                if not any((v or "").strip() for v in raw.values() if isinstance(v, str)):
                    continue
                raw_expected = (raw.get("download_size_bytes") or "").strip()
                expected_bytes = int(raw_expected) if raw_expected.isdigit() else None
                raw_bulk = (raw.get("bulk_source") or "").strip()
                bulk_source: dict | None = None
                if raw_bulk:
                    try:
                        bulk_source = validate_bulk_descriptor(json.loads(raw_bulk))
                    except (BulkError, ValueError, TypeError) as exc:
                        warnings.append(
                            f"invalid bulk_source for {dataset_id}/{(raw.get('component_id') or '').strip()}: {exc}"
                        )
                if bulk_source is not None:
                    bulk_expected = int(bulk_source["expected_bytes"])
                    if expected_bytes is not None and expected_bytes != bulk_expected:
                        warnings.append(
                            f"download_size_bytes mismatch for {dataset_id}/{(raw.get('component_id') or '').strip()}: "
                            f"{expected_bytes} != {bulk_expected}; using bulk_source"
                        )
                    expected_bytes = bulk_expected
                rows.append({
                    "dataset_id": dataset_id,
                    "component_id": (raw.get("component_id") or "").strip(),
                    "name": (raw.get("name") or "").strip(),
                    "type": (raw.get("type") or "").strip(),
                    "purpose": (raw.get("purpose") or "").strip(),
                    "purpose_short": (raw.get("purpose_short") or "").strip(),
                    "scope": (raw.get("scope") or "").strip(),
                    "local_status": (raw.get("local_status") or "unknown").strip() or "unknown",
                    "bundle_id": (raw.get("bundle_id") or "").strip(),
                    "local_dir": (raw.get("local_dir") or "").strip().replace("\\", "/"),
                    "local_size_gib": _num(raw.get("local_size_gib")),
                    "source_url": (raw.get("source_url") or "").strip(),
                    "notes": (raw.get("notes") or "").strip(),
                    "download_expected_bytes": expected_bytes,
                    "download_expected_files": (
                        int(bulk_source["expected_file_count"]) if bulk_source is not None else None
                    ),
                    "download_bulk_ready": bulk_source is not None,
                    "bulk_source": bulk_source,
                    "download_source_status": (raw.get("download_source_status") or "").strip(),
                })
    except Exception as exc:
        warnings.append(f"cannot read components for {dataset_id}: {exc}")
    return rows


def _load_dataset_dir(ds_dir: Path, origin: str, lib: dict, online: bool, warnings: list[str]) -> dict | None:
    yaml_path = ds_dir / "dataset.yaml"
    doc: dict[str, Any] = {}
    if yaml_path.exists():
        try:
            loaded = load_yaml(yaml_path)
            if isinstance(loaded, dict):
                doc = loaded
            else:
                warnings.append(f"dataset.yaml is not a mapping: {yaml_path}")
        except Exception as exc:
            warnings.append(f"cannot read {yaml_path}: {exc}")
    else:
        warnings.append(f"missing dataset.yaml: {yaml_path}")
    dir_id = ds_dir.name
    dataset_id = str(doc.get("id") or dir_id)
    if dataset_id != dir_id:
        warnings.append(f"dataset id '{dataset_id}' does not match directory '{dir_id}'")
    title = str(doc.get("title") or dataset_id)
    components = _read_components(ds_dir / "components.tsv", dataset_id, warnings)
    download_rows: list[dict] = []
    download_error: str | None = None
    try:
        download_rows = read_download_manifest(ds_dir)
    except DownloadError as exc:
        download_error = str(exc)
        warnings.append(f"cannot read downloads.tsv for {dataset_id}: {exc}")
    grouped_downloads = group_downloads(download_rows) if download_rows else {}
    ownership_rows: list[dict] = []
    ownership_error: str | None = None
    try:
        ownership_rows = read_component_files(ds_dir)
    except ComponentFilesError as exc:
        ownership_error = str(exc)
        warnings.append(f"cannot read component_files.tsv for {dataset_id}: {exc}")
    ownership_by_component: dict[str, list[str]] = defaultdict(list)
    for row in ownership_rows:
        ownership_by_component[row["component_id"]].append(row["path"])
    checked_at = now_iso()
    for component in components:
        rows = grouped_downloads.get(component["component_id"], [])
        component["download_file_count"] = len(rows)
        component["download_bytes"] = sum(row["size_bytes"] for row in rows if row.get("size_bytes") is not None)
        component["download_size_complete"] = bool(rows) and all(row.get("size_bytes") is not None for row in rows)
        component["download_hash_count"] = sum(1 for row in rows if row.get("sha256"))
        known_sizes = [int(row["size_bytes"]) for row in rows if row.get("size_bytes") is not None]
        component["download_max_file_bytes"] = max(known_sizes) if known_sizes else 0
        component["download_large_file_count"] = sum(1 for size in known_sizes if size > 1024**3)
        if component.get("download_expected_files") is None and rows:
            component["download_expected_files"] = len(rows)
        if component.get("download_expected_bytes") is None and rows and component["download_size_complete"]:
            component["download_expected_bytes"] = component["download_bytes"]
        owned_paths = ownership_by_component.get(component["component_id"], [])
        component["owned_file_count"] = len(owned_paths)
        component["owned_file_paths"] = list(owned_paths)
        _verify_component_local(ds_dir, component, ownership_rows, checked_at)
    active_components = [
        component for component in components
        if component.get("local_status") in {"downloaded", "partial"}
    ]
    active_flags = [component.get("local_verified") for component in active_components]
    if not active_components:
        local_state_verified: bool | None = None
    elif any(flag is False for flag in active_flags):
        local_state_verified = False
    elif any(flag is None for flag in active_flags):
        local_state_verified = None
    else:
        local_state_verified = True
    verification_warnings = [
        f"组件 {component.get('name') or component.get('component_id') or '?'}："
        f"{component.get('local_verification_error') or '未找到本地内容根'}"
        for component in active_components
        if component.get("local_verified") is False
    ]
    study = doc.get("study")
    size = _num(doc.get("size_gib"))
    if size == "":
        sizes = [c["local_size_gib"] for c in components if isinstance(c.get("local_size_gib"), (int, float))]
        size = round(sum(sizes), 3) if sizes else ""
    accession = doc.get("accession") or ""
    external_ids = _as_list(doc.get("external_ids"))
    if not accession and external_ids:
        accession = external_ids[0] if len(external_ids) == 1 else ", ".join(map(str, external_ids))
    updated_at = doc.get("updated_at") or ""
    if not updated_at:
        try:
            updated_at = datetime.fromtimestamp(yaml_path.stat().st_mtime).astimezone().isoformat(timespec="seconds")
        except OSError:
            updated_at = ""
    ds = {
        "dataset_id": dataset_id,
        "title": title,
        "aliases": [str(a) for a in _as_list(doc.get("aliases"))],
        "summary": _str_or_blank(doc.get("summary")),
        "summary_short": _str_or_blank(doc.get("summary_short")),
        "origin": origin,
        "source": _str_or_blank(doc.get("source")),
        "source_type": _str_or_blank(doc.get("source_type")),
        "accession": _str_or_blank(accession),
        "external_ids": [str(x) for x in external_ids],
        "data_type": _str_or_blank(doc.get("data_type")),
        "assay": _str_or_blank(doc.get("assay")),
        "species": _str_or_blank(doc.get("species")),
        "tags": [str(t) for t in _as_list(doc.get("tags"))],
        "study": study if isinstance(study, dict) else {},
        "versions": [v for v in (doc.get("versions") or []) if isinstance(v, dict)] if isinstance(doc.get("versions"), list) else [],
        "paper_short": format_paper_short(study),
        "source_urls": [str(u) for u in _as_list(doc.get("source_urls"))],
        "local_state": _compute_local_state(components),
        "local_state_verified": local_state_verified,
        "last_verified_at": checked_at,
        "verification_warnings": verification_warnings,
        "size_gib": size,
        "updated_at": _str_or_blank(updated_at),
        "library_id": lib.get("id"),
        "library_name": lib.get("name") or lib.get("id"),
        "library_online": bool(online),
        "relative_path": f"datasets/{origin}/{dir_id}",
        "components": components,
        "download_manifest_error": download_error,
        "component_files_error": ownership_error,
        "derived_assets": [],
    }
    return ds


def _load_assets(root: Path, lib: dict, online: bool, warnings: list[str]) -> list[dict]:
    base = root / "derived"
    assets: list[dict] = []
    if not base.exists():
        return assets
    try:
        entries = sorted([p for p in base.iterdir() if p.is_dir()])
    except OSError as exc:
        warnings.append(f"cannot list derived assets in {base}: {exc}")
        return assets
    for d in entries:
        ap = d / "asset.yaml"
        if not ap.exists():
            continue
        try:
            doc = load_yaml(ap) or {}
            if not isinstance(doc, dict):
                raise ValueError("asset.yaml is not a mapping")
        except Exception as exc:
            warnings.append(f"cannot read {ap}: {exc}")
            continue
        asset_id = str(doc.get("id") or d.name)
        produced = doc.get("produced_by") if isinstance(doc.get("produced_by"), dict) else {}
        links = doc.get("derived_from") or []
        if not isinstance(links, list):
            links = [links] if links else []
        assets.append({
            "asset_id": asset_id,
            "title": _str_or_blank(doc.get("title") or asset_id),
            "description": _str_or_blank(doc.get("description")),
            "asset_type": _str_or_blank(doc.get("asset_type")),
            "derived_from": [str(x) for x in links if x],
            "project": _str_or_blank(doc.get("project") or produced.get("project")),
            "run": _str_or_blank(doc.get("run") or produced.get("run")),
            "format": _str_or_blank(doc.get("format")),
            "size_gib": _num(doc.get("size_gib")),
            "status": _str_or_blank(doc.get("status")),
            "created_at": _str_or_blank(doc.get("created_at")),
            "reuse_notes": _str_or_blank(doc.get("reuse_notes")),
            "location": f"derived/{d.name}",
            "library_id": lib.get("id"),
            "library_name": lib.get("name") or lib.get("id"),
            "library_online": bool(online),
        })
    return assets


def _load_library(root: Path, lib: dict, warnings: list[str]) -> tuple[list[dict], list[dict]]:
    datasets: list[dict] = []
    for origin in ("public", "own"):
        base = root / "datasets" / origin
        if not base.exists():
            continue
        try:
            entries = sorted([p for p in base.iterdir() if p.is_dir()])
        except OSError as exc:
            warnings.append(f"cannot list {base}: {exc}")
            continue
        for ds_dir in entries:
            ds = _load_dataset_dir(ds_dir, origin, lib, True, warnings)
            if ds:
                datasets.append(ds)
    assets = _load_assets(root, lib, True, warnings)
    by_id = {d["dataset_id"]: d for d in datasets}
    for asset in assets:
        for parent in asset.get("derived_from", []):
            parent_id = str(parent).split("@", 1)[0]
            ds = by_id.get(parent_id)
            if ds is not None and asset not in ds["derived_assets"]:
                ds["derived_assets"].append(asset)
    return datasets, assets


def _duplicate_groups(datasets: list[dict]) -> list[dict]:
    groups: dict[tuple[str, str], list[dict]] = defaultdict(list)
    for ds in datasets:
        if ds.get("dataset_id"):
            groups[("dataset_id", str(ds["dataset_id"]).lower())].append(ds)
        acc = (ds.get("accession") or "").strip()
        if acc:
            groups[("accession", acc.lower())].append(ds)
    seen: set[tuple[str, ...]] = set()
    out = []
    for (kind, key), members in groups.items():
        # unique by dataset_id + library_id
        uniq = {}
        for m in members:
            uniq[(m.get("dataset_id"), m.get("library_id"))] = m
        if len(uniq) > 1:
            sig = tuple(sorted(f"{a}@{b}" for a, b in uniq))
            if sig in seen:
                continue
            seen.add(sig)
            out.append({
                "kind": kind,
                "key": key,
                "dataset_ids": sorted({m.get("dataset_id") for m in uniq.values()}),
                "libraries": [{"id": m.get("library_id"), "name": m.get("library_name"), "online": m.get("library_online")} for m in uniq.values()],
            })
    return out


@with_state_lock("home")
def refresh_catalog(home: str | os.PathLike[str] | None = None, *, write_indexes: bool = True, update_registry: bool = True) -> dict[str, Any]:
    """Scan online libraries, keep cached records for offline libraries, save cache, regenerate INDEX.xlsx for online libraries."""
    registry = load_registry(home)
    cache_path = catalog_cache_path(home)
    previous = read_json(cache_path, default={}) or {}
    prev_datasets = previous.get("datasets", []) if isinstance(previous, dict) else []
    prev_assets = previous.get("assets", []) if isinstance(previous, dict) else []
    prev_recycle = previous.get("recycle_bin", []) if isinstance(previous, dict) else []
    prev_ds_by_lib: dict[str, list[dict]] = defaultdict(list)
    prev_assets_by_lib: dict[str, list[dict]] = defaultdict(list)
    prev_recycle_by_lib: dict[str, list[dict]] = defaultdict(list)
    for d in prev_datasets:
        prev_ds_by_lib[d.get("library_id")].append(d)
    for a in prev_assets:
        prev_assets_by_lib[a.get("library_id")].append(a)
    for entry in prev_recycle if isinstance(prev_recycle, list) else []:
        if isinstance(entry, dict):
            prev_recycle_by_lib[entry.get("library_id")].append(entry)

    warnings: list[str] = []
    libraries: list[dict] = []
    datasets: list[dict] = []
    assets: list[dict] = []
    recycle_bin: list[dict] = []
    changed_registry = False

    for rec in registry.get("libraries", []):
        online, error = probe_library(rec)
        if online:
            # The in-library marker is the portable source of truth. Sync its
            # display name back into this machine's local registry on refresh.
            try:
                marker = read_marker(Path(rec["path"]))
            except (LibraryError, OSError, KeyError, TypeError):
                marker = None
            marker_name = str((marker or {}).get("name") or "").strip()
            if marker_name and rec.get("name") != marker_name:
                rec["name"] = marker_name
                changed_registry = True
        lib_info = {
            "id": rec.get("id"),
            "name": rec.get("name") or rec.get("id"),
            "path": rec.get("path", ""),
            "online": bool(online),
            "error": error,
            "last_seen": rec.get("last_seen"),
            "cached": False,
        }
        if online:
            try:
                ds_list, asset_list = _load_library(Path(rec["path"]), rec, warnings)
                datasets.extend(ds_list)
                assets.extend(asset_list)
                try:
                    for entry in list_trash(Path(rec["path"])):
                        item = dict(entry)
                        item["library_id"] = rec.get("id")
                        item["library_name"] = lib_info["name"]
                        item["library_online"] = True
                        recycle_bin.append(item)
                except Exception as exc:
                    warnings.append(f"cannot read recycle bin for library '{lib_info['name']}': {exc}")
                if update_registry:
                    rec["last_seen"] = now_iso()
                    changed_registry = True
            except Exception as exc:
                lib_info["online"] = False
                lib_info["error"] = f"scan failed: {exc}"
                warnings.append(f"scan failed for {rec.get('name')}: {exc}")
                # fall back to cache if available
                for d in prev_ds_by_lib.get(rec.get("id"), []):
                    nd = dict(d); nd["library_online"] = False; datasets.append(nd)
                for a in prev_assets_by_lib.get(rec.get("id"), []):
                    na = dict(a); na["library_online"] = False; assets.append(na)
                for entry in prev_recycle_by_lib.get(rec.get("id"), []):
                    ne = dict(entry); ne["library_online"] = False; ne["library_name"] = lib_info["name"]; recycle_bin.append(ne)
                lib_info["cached"] = bool(prev_ds_by_lib.get(rec.get("id")))
        else:
            cached_ds = []
            for d in prev_ds_by_lib.get(rec.get("id"), []):
                nd = dict(d); nd["library_online"] = False; nd["library_name"] = lib_info["name"]; cached_ds.append(nd)
            cached_assets = []
            for a in prev_assets_by_lib.get(rec.get("id"), []):
                na = dict(a); na["library_online"] = False; na["library_name"] = lib_info["name"]; cached_assets.append(na)
            datasets.extend(cached_ds)
            assets.extend(cached_assets)
            for entry in prev_recycle_by_lib.get(rec.get("id"), []):
                ne = dict(entry); ne["library_online"] = False; ne["library_name"] = lib_info["name"]; recycle_bin.append(ne)
            lib_info["cached"] = bool(cached_ds or cached_assets)
            if error:
                warnings.append(f"library '{lib_info['name']}' is offline: {error}")
        libraries.append(lib_info)

    catalog = {
        "schema": "omics-catalog/v1",
        "generated_at": now_iso(),
        "home": str(cache_path.parent),
        "libraries": libraries,
        "datasets": datasets,
        "assets": assets,
        "recycle_bin": recycle_bin,
        "duplicates": _duplicate_groups(datasets),
        "warnings": warnings,
    }
    # Save the registry first so catalog.json is always the newest stamp.
    # Host polling compares registry mtime to cache mtime to detect external
    # registrations; writing the cache first would make a completed refresh
    # look stale immediately and trigger an endless background rescan loop.
    if changed_registry:
        save_registry(registry, home)
    write_json(cache_path, catalog)

    if write_indexes:
        for lib in libraries:
            if not lib.get("online"):
                continue
            ds_for_lib = [d for d in datasets if d.get("library_id") == lib["id"] and d.get("library_online")]
            assets_for_lib = [a for a in assets if a.get("library_id") == lib["id"] and a.get("library_online")]
            ds_rows, comp_rows, asset_rows = build_index_rows(ds_for_lib, assets_for_lib)
            try:
                write_index_xlsx(Path(lib["path"]) / "INDEX.xlsx", ds_rows, comp_rows, asset_rows)
            except Exception as exc:
                catalog["warnings"].append(f"cannot update INDEX.xlsx for library '{lib['name']}': {exc}")
                write_json(cache_path, catalog)
    return catalog


def load_catalog(home: str | os.PathLike[str] | None = None) -> dict[str, Any]:
    data = read_json(catalog_cache_path(home), default=None)
    return data if isinstance(data, dict) else {"schema": "omics-catalog/v1", "libraries": [], "datasets": [], "assets": [], "duplicates": [], "warnings": []}


def _rename_catalog_library_refs(catalog: dict[str, Any], library_id: str, new_name: str) -> bool:
    """Update every display-name reference to one library inside a catalog snapshot."""
    changed = False

    def apply_library_name(record: Any) -> None:
        nonlocal changed
        if isinstance(record, dict) and record.get("library_id") == library_id and record.get("library_name") != new_name:
            record["library_name"] = new_name
            changed = True

    libraries = catalog.get("libraries")
    if isinstance(libraries, list):
        for lib in libraries:
            if isinstance(lib, dict) and lib.get("id") == library_id and lib.get("name") != new_name:
                lib["name"] = new_name
                changed = True
    for key in ("datasets", "assets"):
        records = catalog.get(key)
        if isinstance(records, list):
            for record in records:
                apply_library_name(record)
                if key == "datasets" and isinstance(record, dict) and isinstance(record.get("derived_assets"), list):
                    for asset in record["derived_assets"]:
                        apply_library_name(asset)
    duplicates = catalog.get("duplicates")
    if isinstance(duplicates, list):
        for group in duplicates:
            members = group.get("libraries") if isinstance(group, dict) else None
            if isinstance(members, list):
                for member in members:
                    if isinstance(member, dict) and member.get("id") == library_id and member.get("name") != new_name:
                        member["name"] = new_name
                        changed = True
    return changed


@with_state_lock("home")
def sync_cached_library_name(library_id: str, name: str, *, home: str | os.PathLike[str] | None = None) -> dict[str, Any] | None:
    """Update a library display name in the cached catalog without scanning any library.

    Used after ``rename_library`` so an interactive rename only writes the small
    registry/marker/README files and this JSON cache. Dataset files and
    INDEX.xlsx are not touched; the next full refresh reconciles everything.
    """
    ident = str(library_id or "").strip()
    new_name = str(name or "").strip()
    if not ident or not new_name:
        raise CatalogError("library id and name must not be empty")
    cache_path = catalog_cache_path(home)
    catalog = read_json(cache_path, default=None)
    if not isinstance(catalog, dict):
        return None
    if _rename_catalog_library_refs(catalog, ident, new_name):
        write_json(cache_path, catalog)
    return catalog


@with_state_lock("home")
def sync_cached_library_entry(record: dict[str, Any], *, home: str | os.PathLike[str] | None = None) -> dict[str, Any]:
    """Insert/update one library in the cached catalog without scanning its data.

    Used by fast library create/register paths. Existing cached datasets for the
    same library ID are preserved and re-labelled; a missing cache gets a valid
    skeleton so the plugin can render immediately.
    """
    ident = str((record or {}).get("id") or "").strip()
    if not ident:
        raise CatalogError("library id must not be empty")
    name = str(record.get("name") or ident)
    cache_path = catalog_cache_path(home)
    catalog = read_json(cache_path, default=None)
    if not isinstance(catalog, dict):
        catalog = {
            "schema": "omics-catalog/v1",
            "generated_at": now_iso(),
            "home": str(cache_path.parent),
            "libraries": [],
            "datasets": [],
            "assets": [],
            "recycle_bin": [],
            "duplicates": [],
            "warnings": [],
        }
    libraries = catalog.get("libraries")
    if not isinstance(libraries, list):
        libraries = []
        catalog["libraries"] = libraries
    entry = {
        "id": ident,
        "name": name,
        "path": str(record.get("path", "")),
        "online": True,
        "error": None,
        "last_seen": record.get("last_seen"),
        "cached": False,
    }
    existing = next((lib for lib in libraries if isinstance(lib, dict) and lib.get("id") == ident), None)
    if existing is not None:
        existing.update(entry)
    else:
        libraries.append(entry)
    _rename_catalog_library_refs(catalog, ident, name)
    write_json(cache_path, catalog)
    return catalog


@with_state_lock("home")
def sync_cached_dataset_edit(
    library_root: str | os.PathLike[str],
    dataset_id: str,
    updated_doc: dict[str, Any],
    *,
    home: str | os.PathLike[str] | None = None,
) -> dict[str, Any] | None:
    """Patch one edited dataset's display fields in the cached catalog without rescanning.

    Only whitelisted metadata can change in ``update_dataset_metadata``; fields
    derived from components, study citation or assets stay untouched.
    """
    cache_path = catalog_cache_path(home)
    catalog = read_json(cache_path, default=None)
    if not isinstance(catalog, dict):
        return None
    root = resolve_path(library_root)
    libraries = catalog.get("libraries") if isinstance(catalog.get("libraries"), list) else []
    library_ids = {
        str(lib.get("id"))
        for lib in libraries
        if isinstance(lib, dict) and lib.get("path") and resolve_path(lib.get("path", "")) == root
    }
    datasets = catalog.get("datasets")
    if not isinstance(datasets, list):
        return None
    ident = str(dataset_id or "").strip()
    candidates = [
        ds for ds in datasets
        if isinstance(ds, dict) and str(ds.get("dataset_id") or "") == ident
        and (not library_ids or str(ds.get("library_id") or "") in library_ids)
    ]
    if len(candidates) != 1:
        return None
    doc = updated_doc if isinstance(updated_doc, dict) else {}
    rec = candidates[0]
    rec["title"] = str(doc.get("title") or ident)
    rec["summary"] = _str_or_blank(doc.get("summary"))
    rec["summary_short"] = _str_or_blank(doc.get("summary_short"))
    rec["data_type"] = _str_or_blank(doc.get("data_type"))
    rec["assay"] = _str_or_blank(doc.get("assay"))
    rec["species"] = _str_or_blank(doc.get("species"))
    rec["tags"] = [str(t) for t in _as_list(doc.get("tags"))]
    rec["updated_at"] = _str_or_blank(doc.get("updated_at"))
    catalog["duplicates"] = _duplicate_groups(datasets)
    write_json(cache_path, catalog)
    return catalog


@with_state_lock("home")
def remove_cached_library(library_id: str, *, home: str | os.PathLike[str] | None = None) -> dict[str, Any] | None:
    """Drop one library and its cached records without scanning or touching disk content."""
    ident = str(library_id or "").strip()
    if not ident:
        raise CatalogError("library id must not be empty")
    cache_path = catalog_cache_path(home)
    catalog = read_json(cache_path, default=None)
    if not isinstance(catalog, dict):
        return None
    changed = False
    libraries = catalog.get("libraries")
    if isinstance(libraries, list):
        kept = [lib for lib in libraries if not (isinstance(lib, dict) and str(lib.get("id") or "") == ident)]
        if len(kept) != len(libraries):
            catalog["libraries"] = kept
            changed = True
    for key in ("datasets", "assets", "recycle_bin"):
        items = catalog.get(key)
        if isinstance(items, list):
            kept = [item for item in items if not (isinstance(item, dict) and str(item.get("library_id") or "") == ident)]
            if len(kept) != len(items):
                catalog[key] = kept
                changed = True
    if changed:
        datasets = catalog.get("datasets")
        if isinstance(datasets, list):
            catalog["duplicates"] = _duplicate_groups(datasets)
        catalog["generated_at"] = now_iso()
        write_json(cache_path, catalog)
    return catalog


@with_state_lock("home")
def rebuild_indexes_from_cache(
    home: str | os.PathLike[str] | None = None,
    *,
    library_id: str | None = None,
) -> dict[str, Any]:
    """Regenerate INDEX.xlsx for cached online libraries without scanning datasets."""
    catalog = load_catalog(home)
    warnings = list(catalog.get("warnings") or [])
    datasets = catalog.get("datasets") if isinstance(catalog.get("datasets"), list) else []
    assets = catalog.get("assets") if isinstance(catalog.get("assets"), list) else []
    libraries = catalog.get("libraries") if isinstance(catalog.get("libraries"), list) else []
    for lib in libraries:
        if not isinstance(lib, dict) or not lib.get("online"):
            continue
        if library_id and lib.get("id") != library_id:
            continue
        ds_for_lib = [d for d in datasets if isinstance(d, dict) and d.get("library_id") == lib.get("id") and d.get("library_online")]
        assets_for_lib = [a for a in assets if isinstance(a, dict) and a.get("library_id") == lib.get("id") and a.get("library_online")]
        ds_rows, comp_rows, asset_rows = build_index_rows(ds_for_lib, assets_for_lib)
        try:
            write_index_xlsx(Path(lib.get("path", "")) / "INDEX.xlsx", ds_rows, comp_rows, asset_rows)
        except Exception as exc:
            warnings.append(f"cannot update INDEX.xlsx for library '{lib.get('name')}': {exc}")
    catalog["warnings"] = warnings
    return catalog


def search_datasets(catalog: dict[str, Any], query: str = "", *, library: str | None = None, origin: str | None = None, assay: str | None = None, state: str | None = None, include_offline: bool = True) -> list[dict]:
    q = (query or "").strip().lower()
    out = []
    for d in catalog.get("datasets", []):
        if library:
            key = library.lower()
            if key not in {str(d.get("library_id", "")).lower(), str(d.get("library_name", "")).lower()}:
                continue
        if origin and str(d.get("origin", "")).lower() != origin.lower():
            continue
        if assay and assay.lower() not in str(d.get("assay", "")).lower():
            continue
        if state and state.lower() != str(d.get("local_state", "")).lower():
            continue
        if not include_offline and not d.get("library_online"):
            continue
        if q:
            fields = [
                d.get("dataset_id"), d.get("title"), " ".join(d.get("aliases", [])), d.get("summary"), d.get("summary_short"), d.get("source"),
                d.get("accession"), d.get("data_type"), d.get("assay"), d.get("species"), " ".join(d.get("tags", [])), d.get("paper_short"), d.get("source_type"),
            ]
            for s in d.get("study", {}).values():
                if isinstance(s, (str, int, float)):
                    fields.append(str(s))
            for c in d.get("components", []):
                fields.extend([c.get("name"), c.get("purpose"), c.get("purpose_short"), c.get("component_id")])
            haystack = " ".join(str(x) for x in fields if x).lower()
            if q not in haystack:
                continue
        out.append(d)
    return out


def resolve_dataset(catalog: dict[str, Any], identifier: str) -> list[dict]:
    """Exact dataset_id match first; then case-insensitive id/alias match. Multiple libraries may return multiple records."""
    ident = (identifier or "").strip()
    exact = [d for d in catalog.get("datasets", []) if d.get("dataset_id") == ident]
    if exact:
        return exact
    lower = ident.lower()
    exact_fold = [d for d in catalog.get("datasets", []) if str(d.get("dataset_id", "")).lower() == lower]
    if exact_fold:
        return exact_fold
    return [d for d in catalog.get("datasets", []) if lower in {str(a).lower() for a in d.get("aliases", [])}]
