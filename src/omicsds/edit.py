# -*- coding: utf-8 -*-
"""Controlled edits of user-facing dataset metadata.

Only descriptive fields are writable here. Identity, provenance, local paths,
components, assets, and paper citation remain owned by registration/migration.
"""

from __future__ import annotations

import os
import re
from typing import Any

from .transfer import (
    read_component_rows,
    read_readme_assets,
    render_dataset_readme,
)
from .util import atomic_write_text, dump_yaml, load_yaml, now_iso, resolve_path, with_library_lock

EDITABLE_FIELDS = ("title", "data_type", "assay", "species", "tags", "summary_short", "summary")


class DatasetEditError(ValueError):
    """User-facing metadata edit validation error."""


def _normalize_tags(value: Any) -> list[str]:
    if value is None:
        return []
    if isinstance(value, str):
        parts = re.split(r"[,，;；\n]+", value)
    elif isinstance(value, (list, tuple)):
        parts = []
        for item in value:
            if item is None:
                continue
            parts.extend(re.split(r"[,，;；\n]+", str(item)))
    else:
        raise DatasetEditError("tags must be a list or a comma-separated string")
    out: list[str] = []
    seen: set[str] = set()
    for part in parts:
        tag = str(part).strip()
        if tag and tag not in seen:
            seen.add(tag)
            out.append(tag)
    return out


@with_library_lock("library_root")
def update_dataset_metadata(
    library_root: str | os.PathLike[str],
    dataset_id: str,
    changes: dict[str, Any],
) -> dict[str, Any]:
    """Update whitelisted fields in one dataset.yaml, preserving all other keys."""
    root = resolve_path(library_root)
    ident = str(dataset_id or "").strip()
    if not ident or ident in {".", ".."} or any(sep in ident for sep in ("/", "\\")):
        raise DatasetEditError("invalid dataset id")
    if not isinstance(changes, dict) or not changes:
        raise DatasetEditError("no editable fields supplied")
    unknown = sorted(set(changes) - set(EDITABLE_FIELDS))
    if unknown:
        raise DatasetEditError(f"field is not editable: {', '.join(unknown)}")

    candidates = [
        root / "datasets" / origin / ident / "dataset.yaml"
        for origin in ("public", "own")
    ]
    existing = [p for p in candidates if p.is_file()]
    if not existing:
        raise DatasetEditError(f"dataset not found in library: {ident}")
    if len(existing) > 1:
        raise DatasetEditError(f"dataset id exists in more than one origin: {ident}")

    path = existing[0]
    loaded = load_yaml(path)
    if not isinstance(loaded, dict):
        raise DatasetEditError(f"dataset.yaml is not a mapping: {path}")
    updated = dict(loaded)

    for key, value in changes.items():
        if key == "tags":
            tags = _normalize_tags(value)
            if tags:
                updated[key] = tags
            else:
                updated.pop(key, None)
            continue
        text_value = "" if value is None else str(value).strip()
        if key == "title" and not text_value:
            raise DatasetEditError("title must not be empty")
        if key == "data_type" and not text_value:
            raise DatasetEditError("data_type must not be empty")
        if text_value:
            updated[key] = text_value
        else:
            updated.pop(key, None)

    updated_at = now_iso()
    updated["updated_at"] = updated_at
    readme_path = path.parent / "README.md"
    components = read_component_rows(path.parent)
    assets = read_readme_assets(readme_path)
    if assets is None:
        # No existing README table: fall back to derived/ asset metadata so the
        # regenerated README still lists reusable outputs.
        try:
            from .removal import _scan_derived_assets

            _, scanned_assets, _ = _scan_derived_assets(root, ident)
            assets = scanned_assets
        except Exception:
            assets = None
    readme_text = render_dataset_readme(updated, components, assets)
    old_bytes = path.read_bytes()
    try:
        dump_yaml(path, updated)
        try:
            atomic_write_text(readme_path, readme_text)
        except Exception:
            # Keep dataset.yaml and README consistent if the README write fails.
            try:
                path.write_bytes(old_bytes)
            except OSError:
                pass
            raise
    except Exception as exc:
        raise DatasetEditError(f"cannot write dataset metadata: {exc}") from exc
    return {
        "dataset_id": ident,
        "library": str(root),
        "updated_fields": sorted(changes),
        "updated_at": updated_at,
        "dataset": updated,
    }
