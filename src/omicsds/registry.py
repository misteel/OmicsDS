# -*- coding: utf-8 -*-
"""Local SSD registry of libraries (not stored inside any data disk)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from .util import dump_yaml, load_yaml, local_data_dir, now_iso, resolve_path, state_lock

REGISTRY_SCHEMA = "omics-registry/v1"


def registry_path(home: str | Path | None = None) -> Path:
    return local_data_dir(home) / "registry.yaml"


def catalog_cache_path(home: str | Path | None = None) -> Path:
    return local_data_dir(home) / "catalog.json"


def default_registry() -> dict[str, Any]:
    return {"schema": REGISTRY_SCHEMA, "libraries": []}


def load_registry(home: str | Path | None = None) -> dict[str, Any]:
    p = registry_path(home)
    if not p.exists():
        return default_registry()
    data = load_yaml(p) or {}
    if not isinstance(data, dict):
        raise ValueError(f"registry is not a mapping: {p}")
    data.setdefault("schema", REGISTRY_SCHEMA)
    # All libraries are peers. Ignore legacy single-default / main-role metadata.
    data.pop("default_library", None)
    libs = data.get("libraries")
    data["libraries"] = libs if isinstance(libs, list) else []
    for record in data["libraries"]:
        if isinstance(record, dict):
            record.pop("role", None)
    return data


def save_registry(registry: dict[str, Any], home: str | Path | None = None) -> None:
    with state_lock(home):
        dump_yaml(registry_path(home), registry)


def find_registered(registry: dict[str, Any], *, library_id: str | None = None, path: str | Path | None = None) -> dict | None:
    if library_id:
        for rec in registry.get("libraries", []):
            if rec.get("id") == library_id:
                return rec
    if path is not None:
        want = resolve_path(path)
        for rec in registry.get("libraries", []):
            try:
                if resolve_path(rec.get("path", "")) == want:
                    return rec
            except OSError:
                continue
    return None


def add_library_record(registry: dict[str, Any], record: dict[str, Any]) -> dict[str, Any]:
    """Insert or refresh a library registration. Returns the registry."""
    existing = find_registered(registry, library_id=record.get("id"))
    if existing:
        existing.update({k: v for k, v in record.items() if k in {"name", "path", "last_seen"}})
    else:
        registry.setdefault("libraries", []).append(record)
    return registry


def touch_library(registry: dict[str, Any], library_id: str) -> None:
    rec = find_registered(registry, library_id=library_id)
    if rec:
        rec["last_seen"] = now_iso()
