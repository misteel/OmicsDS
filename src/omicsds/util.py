# -*- coding: utf-8 -*-
"""Small shared helpers. No business logic here."""

from __future__ import annotations

import datetime as _dt
import json
import os
import tempfile
import time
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


def fs_path_key(value: Any) -> str:
    """Return the filesystem-equivalence key for a relative POSIX path.

    Windows paths are case-insensitive: ``Dir/a.txt`` and ``dir/a.txt`` name the
    same physical file.  Ownership checks, manifest matching and content-root
    comparisons must use this key while keeping the original spelling for
    display and metadata.  On case-sensitive platforms the key is unchanged.
    """
    text = ("" if value is None else str(value)).replace("\\", "/").strip("/")
    return os.path.normcase(text).replace("\\", "/")


def is_link_like(path: str | os.PathLike[str]) -> bool:
    """True for symlinks, Windows junctions and any reparse point.

    Callers must never recurse into or follow such entries.  ``os.path.islink``
    and ``DirEntry.is_symlink`` both miss Windows junctions, while
    ``DirEntry.is_dir(follow_symlinks=False)`` reports them as directories.
    """
    try:
        raw = os.fspath(path)
        extended = long_path(raw)
        if os.path.islink(extended):
            return True
        isjunction = getattr(os.path, "isjunction", None)
        if isjunction is not None and isjunction(extended):
            return True
        if os.name == "nt":
            st = os.lstat(extended)
            attrs = getattr(st, "st_file_attributes", 0)
            if attrs & 0x400:  # FILE_ATTRIBUTE_REPARSE_POINT
                return True
    except OSError:
        return False
    return False


def _remove_link_or_file(path: str) -> None:
    """Remove one link/junction/file without following it."""
    if os.path.isdir(path) and not os.path.islink(path):
        # Windows directory junction (also a directory symlink on some builds).
        os.rmdir(path)
        return
    try:
        os.unlink(path)
    except OSError:
        # Directory symlinks on Windows are removed with rmdir, never recursed.
        os.rmdir(path)


def remove_tree(path: str | os.PathLike[str]) -> None:
    """Recursively remove a directory tree using extended-length paths at every step.

    shutil.rmtree(ignore_errors=True) can silently leave deep Windows staging trees behind
    when individual entries exceed legacy MAX_PATH; this helper fails loudly instead.
    Symlinks, Windows junctions and other reparse points are never followed: only the
    link entry itself is removed, at the root or at any nested depth.
    """
    root = long_path(path)
    if not os.path.lexists(root):
        return
    if is_link_like(root) or os.path.isfile(root):
        _remove_link_or_file(root)
        return
    with os.scandir(root) as it:
        entries = list(it)
    for e in entries:
        ep = e.path
        if is_link_like(ep):
            _remove_link_or_file(ep)
        elif e.is_dir(follow_symlinks=False):
            remove_tree(ep)
        else:
            os.unlink(ep)
    os.rmdir(root)


def atomic_write_text(path: Path, text: str, encoding: str = "utf-8") -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    # A fixed "<name>.tmp" makes concurrent writers truncate each other's temp
    # file and replace an incomplete payload.  Use a unique sibling temp file
    # and clean it up on every failure path.
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding=encoding, newline="\n") as fh:
            fh.write(text)
        # On Windows two concurrent os.replace() calls on the same target can
        # briefly fail with a sharing/access violation while the previous
        # replace is still settling.  Retry those transient errors; every other
        # error fails immediately and cleans the unique temp file below.
        for attempt in range(20):
            try:
                os.replace(tmp, path)
                break
            except OSError as exc:
                transient = isinstance(exc, PermissionError) or getattr(exc, "winerror", None) in (5, 32)
                if not transient or attempt == 19:
                    raise
                time.sleep(min(0.005 * (attempt + 1), 0.05))
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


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
