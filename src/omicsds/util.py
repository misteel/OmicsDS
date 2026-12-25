# -*- coding: utf-8 -*-
"""Small shared helpers. No business logic here."""

from __future__ import annotations

import datetime as _dt
import json
import os
import uuid
from pathlib import Path
from typing import Any


def now_iso() -> str:
    return _dt.datetime.now().astimezone().isoformat(timespec="seconds")


def new_id(prefix: str, n: int = 8) -> str:
    return f"{prefix}-{uuid.uuid4().hex[:n].upper()}"


def local_data_dir(home: str | os.PathLike[str] | None = None) -> Path:
    """Local SSD location for the library registry and offline catalog cache."""
    if home is not None:
        return Path(home).expanduser().resolve()
    env = os.environ.get("OMICSDS_HOME")
    if env:
        return Path(env).expanduser().resolve()
    if os.name == "nt":
        base = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        return Path(base) / "OmicsDS"
    return Path.home() / ".local" / "share" / "omicsds"


def long_path(path: str | os.PathLike[str]) -> str:
    """Return a Windows extended-length path when needed; harmless elsewhere."""
    p = os.path.abspath(os.fspath(path))
    if os.name == "nt" and not p.startswith("\\\\?\\"):
        return "\\\\?\\" + p
    return p


def remove_tree(path: str | os.PathLike[str]) -> None:
    """Recursively remove a directory tree using extended-length paths at every step.

    shutil.rmtree(ignore_errors=True) can silently leave deep Windows staging trees behind
    when individual entries exceed legacy MAX_PATH; this helper fails loudly instead.
    """
    root = long_path(path)
    if not os.path.lexists(root):
        return
    if os.path.islink(root) or os.path.isfile(root):
        os.unlink(root)
        return
    with os.scandir(root) as it:
        entries = list(it)
    for e in entries:
        ep = e.path
        if e.is_dir(follow_symlinks=False):
            remove_tree(ep)
        else:
            os.unlink(ep)
    os.rmdir(root)


def atomic_write_text(path: Path, text: str, encoding: str = "utf-8") -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding=encoding, newline="\n")
    os.replace(tmp, path)


def read_json(path: Path, default: Any = None) -> Any:
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except FileNotFoundError:
        return default


def write_json(path: Path, data: Any) -> None:
    atomic_write_text(Path(path), json.dumps(data, ensure_ascii=False, indent=2) + "\n")


def load_yaml(path: Path) -> Any:
    import yaml

    with open(path, "r", encoding="utf-8") as fh:
        return yaml.safe_load(fh)


def dump_yaml(path: Path, data: Any) -> None:
    import yaml

    text = yaml.safe_dump(data, allow_unicode=True, sort_keys=False, default_flow_style=False)
    atomic_write_text(Path(path), text)


def resolve_path(path: str | os.PathLike[str]) -> Path:
    return Path(path).expanduser().resolve(strict=False)
