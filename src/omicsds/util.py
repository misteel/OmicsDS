# -*- coding: utf-8 -*-
"""Small shared helpers. No business logic here."""

from __future__ import annotations

import datetime as _dt
import functools
import hashlib
import inspect
import json
import os
import tempfile
import threading
import time
import uuid
from contextlib import contextmanager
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


# ---------------------------------------------------------------------------
# Cross-process locks
# ---------------------------------------------------------------------------


class LockTimeoutError(RuntimeError):
    """Raised when another process holds an operation lock for too long."""


_LOCAL_GUARD = threading.Lock()
_LOCAL_RLOCKS: dict[str, threading.RLock] = {}
_LOCAL_DEPTH: dict[str, int] = {}
_LOCAL_FILES: dict[str, Any] = {}
DEFAULT_LOCK_TIMEOUT = 120.0


def _lock_key(path: Path) -> str:
    try:
        resolved = path.resolve(strict=False)
    except OSError:
        resolved = path.absolute()
    return os.path.normcase(str(resolved))


def _acquire_os_lock(lock_path: Path, timeout: float, what: str) -> Any:
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    fh = open(lock_path, "a+b")
    deadline = time.monotonic() + max(0.0, timeout)
    try:
        if os.name == "nt":
            import msvcrt

            fh.seek(0, os.SEEK_END)
            if fh.tell() == 0:
                fh.write(b"\0")
                fh.flush()
            while True:
                fh.seek(0)
                try:
                    msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
                    return fh
                except OSError:
                    if time.monotonic() >= deadline:
                        raise LockTimeoutError(
                            f"等待{what}操作锁超时（{lock_path}）；另一进程可能正在执行写操作，请稍后重试"
                        ) from None
                    time.sleep(0.05)
        else:
            import fcntl

            while True:
                try:
                    fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                    return fh
                except OSError:
                    if time.monotonic() >= deadline:
                        raise LockTimeoutError(
                            f"等待{what}操作锁超时（{lock_path}）；另一进程可能正在执行写操作，请稍后重试"
                        ) from None
                    time.sleep(0.05)
    except BaseException:
        try:
            fh.close()
        except OSError:
            pass
        raise


def _release_os_lock(fh: Any) -> None:
    try:
        if os.name == "nt":
            import msvcrt

            fh.seek(0)
            msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
    except OSError:
        pass
    finally:
        try:
            fh.close()
        except OSError:
            pass


@contextmanager
def file_lock(lock_path: str | os.PathLike[str], *, timeout: float = DEFAULT_LOCK_TIMEOUT, what: str = "数据"):
    """Reentrant in-process and OS-level advisory lock on one lock file.

    The OS releases the lock when a process exits or crashes, so a stale lock
    file never permanently blocks later operations.
    """
    path = Path(lock_path)
    key = _lock_key(path)
    with _LOCAL_GUARD:
        rlock = _LOCAL_RLOCKS.setdefault(key, threading.RLock())
    if not rlock.acquire(timeout=max(0.0, timeout)):
        raise LockTimeoutError(f"等待{what}操作锁超时；另一进程可能正在执行写操作，请稍后重试")
    fh: Any = None
    depth = 0
    try:
        with _LOCAL_GUARD:
            depth = _LOCAL_DEPTH.get(key, 0)
        if depth > 0:
            with _LOCAL_GUARD:
                _LOCAL_DEPTH[key] = depth + 1
        else:
            fh = _acquire_os_lock(path, timeout, what)
            with _LOCAL_GUARD:
                _LOCAL_FILES[key] = fh
                _LOCAL_DEPTH[key] = 1
        yield
    finally:
        release_os = False
        with _LOCAL_GUARD:
            current = _LOCAL_DEPTH.get(key, 0)
            if current > 1:
                _LOCAL_DEPTH[key] = current - 1
            else:
                _LOCAL_DEPTH.pop(key, None)
                held = _LOCAL_FILES.pop(key, None)
                if held is not None:
                    fh = held
                    release_os = True
        if release_os and fh is not None:
            _release_os_lock(fh)
        rlock.release()


@contextmanager
def state_lock(home: str | os.PathLike[str] | None = None, *, timeout: float = DEFAULT_LOCK_TIMEOUT):
    """Serialize catalog/registry/INDEX read-modify-write in the local state dir."""
    with file_lock(local_data_dir(home) / "locks" / "state.lock", timeout=timeout, what="目录缓存与注册表"):
        yield


@contextmanager
def library_lock(library_root: str | os.PathLike[str], *, timeout: float = DEFAULT_LOCK_TIMEOUT):
    """Serialize metadata/bundle mutations for one library across processes.

    The lock file lives in the per-user temp directory keyed by the canonical
    library path, so read-only previews never create files inside the library
    and the library snapshot remains unchanged.
    """
    root = resolve_path(library_root)
    key = os.path.normcase(str(root))
    digest = hashlib.sha256(key.encode("utf-8")).hexdigest()[:32]
    lock_path = Path(tempfile.gettempdir()) / "omicsds-locks" / f"{digest}.lock"
    with file_lock(lock_path, timeout=timeout, what="库元数据"):
        yield


def with_library_lock(arg_name: str = "library_root", *, timeout: float = DEFAULT_LOCK_TIMEOUT):
    """Decorator: run a function under the lock for its library-root argument."""

    def decorator(fn):
        signature = inspect.signature(fn)

        @functools.wraps(fn)
        def wrapper(*args, **kwargs):
            try:
                bound = signature.bind_partial(*args, **kwargs)
            except TypeError:
                return fn(*args, **kwargs)
            raw_root = bound.arguments.get(arg_name)
            if raw_root is None:
                return fn(*args, **kwargs)
            with library_lock(raw_root, timeout=timeout):
                return fn(*args, **kwargs)

        return wrapper

    return decorator


def with_state_lock(arg_name: str = "home", *, timeout: float = DEFAULT_LOCK_TIMEOUT):
    """Decorator: run a function under the local-state lock for its home argument."""

    def decorator(fn):
        signature = inspect.signature(fn)

        @functools.wraps(fn)
        def wrapper(*args, **kwargs):
            bound = signature.bind_partial(*args, **kwargs)
            home = bound.arguments.get(arg_name)
            with state_lock(home, timeout=timeout):
                return fn(*args, **kwargs)

        return wrapper

    return decorator
