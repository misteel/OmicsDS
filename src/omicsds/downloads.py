# -*- coding: utf-8 -*-
"""Download backend for omicsds.

The module resolves each component's download source--preferring a runtime
``bulk_source`` descriptor from ``components.tsv`` and falling back to the
dataset-local ``downloads.tsv`` static manifest--then downloads the resolved
files into library staging with HTTP Range resume, validates their actual size
and SHA-256, and only then commits one new bundle per component and updates
dataset metadata.  It never reads or writes the catalog cache (the CLI refreshes it).

Public API
----------
- :class:`DownloadError`
- :data:`DOWNLOAD_FIELDS`
- :func:`read_download_manifest`
- :func:`group_downloads`
- :func:`resolve_proxy`
- :func:`run_download_job`
"""

from __future__ import annotations

import csv
import hashlib
import http.client
import importlib.util
import io
import json
import math
import os
import re
import signal
import shutil
import socket
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any, Callable, Iterable, Mapping

from .component_files import (
    COMPONENT_FILES_NAME,
    ComponentFilesError,
    read_component_files,
    write_component_files,
)
from .bulk import BulkError, resolve_bulk_source, validate_bulk_descriptor
from .transfer import _local_state, _write_manifest, render_dataset_readme, sha256_file
from .transfer import local_size_gib, read_readme_assets
from .util import (
    atomic_write_text,
    dump_yaml,
    fs_path_key,
    load_yaml,
    local_data_dir,
    long_path,
    now_iso,
    read_json,
    remove_tree,
    library_lock,
    with_library_lock,
    write_json,
)

DOWNLOAD_FIELDS = ["component_id", "path", "url", "size_bytes", "sha256"]
JOB_SCHEMA = "omics-download-job/v1"
USER_AGENT = "omicsds/0.1 (downloads)"
DOWNLOAD_TIMEOUT = 60
CHUNK_SIZE = 1024 * 1024
PROGRESS_SAVE_INTERVAL = 0.5
# A resumable failure only counts against the retry budget when the attempt
# received no new bytes. Progress keeps the automatic resume loop alive.
DOWNLOAD_RETRY_MAX_NO_PROGRESS = 5
DOWNLOAD_RETRY_BASE_DELAY = 2.0
DOWNLOAD_RETRY_MAX_DELAY = 30.0

_DOWNLOAD_REQUIRED_COLUMNS = ("component_id", "path", "url")
_HEX64_RE = re.compile(r"^[0-9a-fA-F]{64}$")
_SIZE_RE = re.compile(r"^[0-9]+$")
_JOB_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_URL_USERINFO_RE = re.compile(r"([A-Za-z][A-Za-z0-9+.-]*://)([^/\s@]+)@")
_URL_IN_TEXT_RE = re.compile(r"[A-Za-z][A-Za-z0-9+.-]*://[^\s'\"<>]+")
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
_CONTENT_RANGE_RE = re.compile(r"^bytes\s+(\d+)-(\d+)/(\d+|\*)$", re.IGNORECASE)
_UNSATISFIED_RANGE_RE = re.compile(r"^bytes\s+\*/(\d+)$", re.IGNORECASE)

_PROXY_SCHEMES = {"http", "https", "socks4", "socks4a", "socks5", "socks5h"}
_COMPONENT_REQUIRED_COLUMNS = ("component_id", "local_status", "bundle_id", "local_dir", "local_size_gib")


class DownloadError(Exception):
    """User-facing error raised by the download backend."""


class DownloadStopped(Exception):
    """Internal cooperative pause/cancel signal from the Host stop request."""

    def __init__(self, mode: str) -> None:
        self.mode = mode
        super().__init__(f"download stopped: {mode}")


@contextmanager
def _defer_termination():
    """Defer SIGINT/SIGTERM while multi-file metadata commit is in flight.

    A hard process kill (for example ``taskkill /F``) cannot be deferred, but
    Ctrl+C / graceful termination from a CLI or agent is delayed until the
    commit critical section ends.
    """
    if threading.current_thread() is not threading.main_thread():
        yield
        return
    previous: list[tuple[int, Any]] = []
    for sig in (getattr(signal, "SIGINT", None), getattr(signal, "SIGTERM", None)):
        if sig is None:
            continue
        try:
            handler = signal.getsignal(sig)
            signal.signal(sig, signal.SIG_IGN)
            previous.append((sig, handler))
        except (ValueError, OSError):
            continue
    try:
        yield
    finally:
        for sig, handler in previous:
            try:
                signal.signal(sig, handler)
            except (ValueError, OSError):
                pass


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------


def _fail(
    message: str, *, resumable: bool = False, discard_staging: bool = False
) -> DownloadError:
    """Create a DownloadError carrying an internal resumable hint."""
    err = DownloadError(message)
    err.resumable = resumable  # type: ignore[attr-defined]
    err.discard_staging = discard_staging  # type: ignore[attr-defined]
    return err


def _safe_text(text: Any, limit: int = 2000) -> str:
    """Hide URL userinfo/query/fragment tokens and control characters in messages."""
    s = str(text)

    def _scrub(match: re.Match[str]) -> str:
        token = match.group(0)
        trailing = ""
        while token and token[-1] in ").,;]>":
            trailing = token[-1] + trailing
            token = token[:-1]
        return _display_url(token) + trailing

    s = _URL_IN_TEXT_RE.sub(_scrub, s)
    s = _URL_USERINFO_RE.sub(r"\1***@", s)
    s = _CONTROL_RE.sub(" ", s).strip()
    return s[:limit]


def _display_url(url: str) -> str:
    """Return a display-safe URL without userinfo, query or fragment."""
    try:
        parts = urllib.parse.urlsplit(url)
    except ValueError:
        return "<url>"
    scheme = parts.scheme or "http"
    host = parts.hostname or ""
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    try:
        port = parts.port
    except ValueError:
        port = None
    path = parts.path or ""
    return f"{scheme}://{host}" + (f":{port}" if port else "") + path


def _unlink(path: Path) -> None:
    try:
        os.unlink(long_path(path))
    except FileNotFoundError:
        pass


def _is_file(path: Path) -> bool:
    return os.path.isfile(long_path(path))


def _exists(path: Path) -> bool:
    return os.path.exists(long_path(path))


def _write_all(fh: Any, data: bytes) -> None:
    view = memoryview(data)
    written = 0
    while written < len(view):
        n = fh.write(view[written:])
        if not n:
            raise OSError("short write to staging file")
        written += int(n)


# ---------------------------------------------------------------------------
# downloads.tsv manifest parsing
# ---------------------------------------------------------------------------


def _validate_download_path(value: str, where: str) -> str:
    """Validate a relative POSIX path from downloads.tsv and return it unchanged."""
    if value == "":
        raise DownloadError(f"{where}: path 不能为空")
    if value != value.strip():
        raise DownloadError(f"{where}: path 不能带首尾空白")
    if any(ord(ch) < 32 for ch in value):
        raise DownloadError(f"{where}: path 包含控制字符")
    if "\\" in value:
        raise DownloadError(f"{where}: path 不能包含反斜杠（请使用正斜杠）")
    if ":" in value:
        raise DownloadError(f"{where}: path 不能包含盘符或冒号")
    if value.startswith("/"):
        raise DownloadError(f"{where}: path 不能是绝对路径")
    parts = value.split("/")
    if any(part == "" for part in parts):
        raise DownloadError(f"{where}: path 不能包含空路径段: {value!r}")
    if any(part in {".", ".."} for part in parts):
        raise DownloadError(f"{where}: path 不能包含 '.' 或 '..' 路径段: {value!r}")
    return value


def _validate_download_url(value: str, where: str) -> str:
    if value == "":
        raise DownloadError(f"{where}: url 不能为空")
    if any(ch.isspace() or ord(ch) < 32 for ch in value) or "\\" in value:
        raise DownloadError(f"{where}: url 包含非法空白或控制字符")
    try:
        parts = urllib.parse.urlsplit(value)
        scheme = parts.scheme.lower()
        host = parts.hostname
        port = parts.port
    except ValueError as exc:
        raise DownloadError(f"{where}: 非法 URL: {_display_url(value)}") from exc
    if scheme not in {"http", "https"}:
        raise DownloadError(f"{where}: 仅支持 http/https URL: {_display_url(value)}")
    if not host:
        raise DownloadError(f"{where}: URL 缺少主机名: {_display_url(value)}")
    if port is not None and not (1 <= port <= 65535):
        raise DownloadError(f"{where}: URL 端口超出范围")
    if "@" in parts.netloc:
        raise DownloadError(f"{where}: URL 不能包含用户信息（userinfo/凭据）: {_display_url(value)}")
    return value


def read_download_manifest(dataset_dir: str | os.PathLike[str]) -> list[dict[str, Any]]:
    """Read and strictly validate ``<dataset_dir>/downloads.tsv``.

    Returns ``[]`` when the file does not exist.  Required columns are
    ``component_id``, ``path`` and ``url``; optional columns are ``size_bytes``
    and ``sha256``.  Extra columns are ignored.  Every returned row is a
    normalised mapping with ``component_id``, forward-slash ``path``, ``url``,
    ``size_bytes`` (``int`` or ``None``) and lowercase ``sha256`` (``str`` or
    ``None``).  Empty values, duplicate ``(component_id, path)`` pairs, unsafe
    paths, non-http(s) URLs, invalid sizes and invalid SHA-256 values raise
    :class:`DownloadError` with a line number.
    """
    path = Path(dataset_dir) / "downloads.tsv"
    if not path.exists():
        return []
    if not path.is_file():
        raise DownloadError(f"downloads.tsv 不是普通文件: {path}")
    try:
        # Python 3.10's csv reader rejects NUL with a bare "line contains NUL"
        # error that has no line number; Python 3.11+ passes it through and the
        # row validator reports the line. Reject it here for a consistent,
        # line-numbered error across all supported Python versions.
        with open(path, "r", encoding="utf-8-sig", newline="") as fh:
            for lineno, line in enumerate(fh, start=1):
                if "\x00" in line:
                    raise DownloadError(f"downloads.tsv 第 {lineno} 行: 含 NUL 控制字符")
        with open(path, "r", encoding="utf-8-sig", newline="") as fh:
            raw_rows = list(csv.reader(fh, delimiter="\t"))
    except (OSError, UnicodeError, csv.Error) as exc:
        raise DownloadError(f"无法读取 downloads.tsv: {exc}") from exc
    if not raw_rows:
        raise DownloadError("downloads.tsv 缺少表头")
    header = [cell.strip() for cell in raw_rows[0]]
    if len(set(header)) != len(header):
        raise DownloadError("downloads.tsv 表头存在重复列名")
    missing = [name for name in _DOWNLOAD_REQUIRED_COLUMNS if name not in header]
    if missing:
        raise DownloadError("downloads.tsv 表头缺少必需列: " + ", ".join(missing))
    col = {name: idx for idx, name in enumerate(header)}
    rows: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for lineno, cells in enumerate(raw_rows[1:], start=2):
        if not any(cell.strip() for cell in cells):
            continue
        where = f"downloads.tsv 第 {lineno} 行"
        if len(cells) > len(header):
            raise DownloadError(f"{where}: 列数多于表头（{len(cells)} > {len(header)}）")
        if len(cells) < len(header):
            cells = cells + [""] * (len(header) - len(cells))

        component_id = cells[col["component_id"]].strip()
        if not component_id or any(ord(ch) < 32 for ch in component_id):
            raise DownloadError(f"{where}: component_id 为空或包含控制字符")
        rel_path = _validate_download_path(cells[col["path"]], where)
        url = _validate_download_url(cells[col["url"]].strip(), where)

        size: int | None = None
        if "size_bytes" in col:
            raw_size = cells[col["size_bytes"]].strip()
            if raw_size:
                if not _SIZE_RE.fullmatch(raw_size):
                    raise DownloadError(f"{where}: 非法 size_bytes: {raw_size!r}")
                size = int(raw_size)

        sha: str | None = None
        if "sha256" in col:
            raw_sha = cells[col["sha256"]].strip()
            if raw_sha:
                if not _HEX64_RE.fullmatch(raw_sha):
                    raise DownloadError(f"{where}: sha256 必须是 64 位十六进制字符串")
                sha = raw_sha.lower()

        key = (component_id, fs_path_key(rel_path))
        if key in seen:
            raise DownloadError(f"{where}: 重复的 (component_id, path): {component_id!r} / {rel_path!r}")
        seen.add(key)
        rows.append({
            "component_id": component_id,
            "path": rel_path,
            "url": url,
            "size_bytes": size,
            "sha256": sha,
        })
    return rows


def group_downloads(rows: Iterable[Mapping[str, Any]]) -> dict[str, list[dict[str, Any]]]:
    """Group manifest rows by ``component_id``, preserving first-seen order."""
    groups: dict[str, list[dict[str, Any]]] = {}
    for row in rows:
        cid = str(row.get("component_id", ""))
        groups.setdefault(cid, []).append(dict(row))
    return groups


# ---------------------------------------------------------------------------
# Proxy resolution
# ---------------------------------------------------------------------------


def _socks_available() -> bool:
    """Whether PySocks (import name ``socks``) is importable in this interpreter."""
    return importlib.util.find_spec("socks") is not None


def _env_get_ci(env: Mapping[str, Any], name: str) -> tuple[str | None, str | None]:
    """Case-insensitive non-empty environment lookup. Returns (actual_key, value)."""
    for key in (name, name.lower(), name.upper()):
        if key in env:
            value = env.get(key)
            if value is not None and str(value).strip() != "":
                return key, str(value).strip()
    target = name.upper()
    for key, value in env.items():
        if str(key).upper() == target and value is not None and str(value).strip() != "":
            return str(key), str(value).strip()
    return None, None


def _validate_proxy_url(raw: str, *, source_label: str, allow_default_scheme: bool) -> str:
    value = str(raw).strip()
    if not value or any(ch.isspace() or ord(ch) < 32 for ch in value):
        raise DownloadError(f"代理配置（{source_label}）不是有效的代理 URL")
    if "://" not in value:
        if allow_default_scheme:
            value = "http://" + value
        else:
            raise DownloadError(
                f"代理配置（{source_label}）必须是带协议的 URL（http://、https://、socks4://、socks5:// 或 socks5h://）"
            )
    try:
        parts = urllib.parse.urlsplit(value)
        scheme = parts.scheme.lower()
        host = parts.hostname
        port = parts.port
    except ValueError as exc:
        raise DownloadError(f"代理配置（{source_label}）不是有效的代理 URL") from exc
    if scheme not in _PROXY_SCHEMES:
        raise DownloadError(
            f"代理配置（{source_label}）使用了不支持的协议 {scheme or '（空）'}；支持 http、https、socks4、socks5、socks5h"
        )
    if not host:
        raise DownloadError(f"代理配置（{source_label}）缺少主机名")
    if port is not None and not (1 <= port <= 65535):
        raise DownloadError(f"代理配置（{source_label}）端口超出范围")
    return value


def _ensure_socks_available(proxies: Mapping[str, str]) -> None:
    for value in proxies.values():
        try:
            scheme = urllib.parse.urlsplit(value).scheme.lower()
        except ValueError:
            scheme = ""
        if scheme.startswith("socks") and not _socks_available():
            raise DownloadError(
                "检测到 SOCKS 代理，但当前 Python 环境未安装 PySocks。"
                "请执行 pip install PySocks 后重试，或设置 OMICSDS_PROXY=none 直连。"
            )


def _redact_proxy_url(value: str) -> str:
    """Return scheme://host[:port] with any userinfo/path/query removed."""
    raw = value if "://" in value else "http://" + value
    try:
        parts = urllib.parse.urlsplit(raw)
        scheme = parts.scheme.lower() or "http"
        host = parts.hostname or ""
        port = parts.port
    except ValueError:
        return "<代理>"
    if not host:
        return "<代理>"
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    return f"{scheme}://{host}" + (f":{port}" if port else "")


def _describe_proxies(proxies: Mapping[str, str]) -> str:
    by_value: dict[str, list[str]] = {}
    for key in ("http", "https", "socks"):
        value = proxies.get(key)
        if value:
            by_value.setdefault(value, []).append(key)
    return "，".join(f"{'/'.join(keys)}={_redact_proxy_url(value)}" for value, keys in by_value.items())


def resolve_proxy(
    environ: Mapping[str, Any] | None = None,
    *,
    getproxies_fn: Callable[[], Mapping[str, Any]] | None = None,
) -> dict[str, Any]:
    """Resolve the effective proxy configuration for one download job.

    Called at the start of every job (never cached across jobs).  Returns
    ``{"mode": "auto"|"none"|"explicit", "source": str, "label": str,
    "proxies": dict}`` where ``proxies`` is ready for
    ``urllib.request.ProxyHandler`` and ``label`` is a Chinese, credential-free
    description.

    ``OMICSDS_PROXY`` overrides everything: ``auto``/empty means automatic,
    ``none``/``direct``/``off`` means direct, and an ``http``/``https``/``socks``
    URL selects an explicit proxy (used for both http and https targets).
    Automatic mode checks ``HTTP_PROXY``/``HTTPS_PROXY``/``ALL_PROXY`` (any
    case) first: http targets prefer ``HTTP_PROXY`` then ``ALL_PROXY``; https
    targets prefer ``HTTPS_PROXY`` then ``ALL_PROXY``.  ``NO_PROXY`` is not
    consumed here and keeps working through urllib's default ``proxy_bypass``.

    When no standard proxy variable is set and ``environ`` is ``None``,
    ``getproxies_fn`` (default ``urllib.request.getproxies``) is consulted so a
    newly configured Windows system proxy is seen on the next job.  When an
    explicit ``environ`` mapping is passed, only that mapping is inspected
    unless ``getproxies_fn`` is supplied (keeps tests deterministic).  PAC
    contents are never fetched; a PAC-only system configuration is reported as
    direct with an explicit source.  SOCKS proxies require PySocks and raise
    :class:`DownloadError` with an actionable message when it is missing.
    """
    env: Mapping[str, Any] = os.environ if environ is None else environ
    _, override = _env_get_ci(env, "OMICSDS_PROXY")
    if override is not None:
        lowered = override.lower()
        if lowered in {"none", "direct", "off"}:
            return {
                "mode": "none",
                "source": "OMICSDS_PROXY",
                "label": "直连（OMICSDS_PROXY 指定，忽略环境与系统代理）",
                "proxies": {},
            }
        if lowered != "auto":
            value = _validate_proxy_url(override, source_label="OMICSDS_PROXY", allow_default_scheme=False)
            proxies = {"http": value, "https": value}
            _ensure_socks_available(proxies)
            return {
                "mode": "explicit",
                "source": "OMICSDS_PROXY",
                "label": "显式代理（OMICSDS_PROXY）：" + _describe_proxies(proxies),
                "proxies": proxies,
            }

    # Automatic mode: standard environment variables first.
    proxies: dict[str, str] = {}
    used_vars: list[str] = []

    def pick(names: tuple[str, ...]) -> tuple[str | None, str | None]:
        for name in names:
            key, value = _env_get_ci(env, name)
            if value is not None:
                return key, value
        return None, None

    http_var, http_value = pick(("HTTP_PROXY", "ALL_PROXY"))
    https_var, https_value = pick(("HTTPS_PROXY", "ALL_PROXY"))
    if http_value is not None:
        proxies["http"] = _validate_proxy_url(http_value, source_label=http_var or "HTTP_PROXY", allow_default_scheme=True)
        if http_var and http_var not in used_vars:
            used_vars.append(http_var)
    if https_value is not None:
        proxies["https"] = _validate_proxy_url(https_value, source_label=https_var or "HTTPS_PROXY", allow_default_scheme=True)
        if https_var and https_var not in used_vars:
            used_vars.append(https_var)
    if proxies:
        _ensure_socks_available(proxies)
        return {
            "mode": "auto",
            "source": "env:" + ",".join(used_vars),
            "label": "自动代理（环境变量）：" + _describe_proxies(proxies),
            "proxies": proxies,
        }

    getter = getproxies_fn
    if getter is None and environ is None:
        getter = urllib.request.getproxies
    system: Mapping[str, Any] = {}
    if getter is not None:
        try:
            loaded = getter()
        except Exception as exc:
            raise DownloadError(f"读取系统代理设置失败：{_safe_text(str(exc), 200)}") from exc
        if isinstance(loaded, Mapping):
            system = loaded
    sys_lower: dict[str, str] = {}
    for key, value in system.items():
        if isinstance(key, str) and value is not None and str(value).strip():
            sys_lower[key.lower()] = str(value).strip()
    sys_proxies: dict[str, str] = {}
    if sys_lower.get("http") or sys_lower.get("https") or sys_lower.get("all"):
        sys_http = sys_lower.get("http") or sys_lower.get("all")
        sys_https = sys_lower.get("https") or sys_lower.get("all")
        if sys_http:
            sys_proxies["http"] = _validate_proxy_url(sys_http, source_label="系统代理", allow_default_scheme=True)
        if sys_https:
            sys_proxies["https"] = _validate_proxy_url(sys_https, source_label="系统代理", allow_default_scheme=True)
    if sys_proxies:
        _ensure_socks_available(sys_proxies)
        return {
            "mode": "auto",
            "source": "getproxies()",
            "label": "自动代理（系统代理设置）：" + _describe_proxies(sys_proxies),
            "proxies": sys_proxies,
        }
    if sys_lower.get("auto"):
        return {
            "mode": "none",
            "source": "getproxies-pac-only",
            "label": "直连（系统仅配置 PAC 自动代理，未读取 PAC 内容）",
            "proxies": {},
        }
    return {
        "mode": "none",
        "source": "direct",
        "label": "直连（未配置代理）",
        "proxies": {},
    }


# ---------------------------------------------------------------------------
# Dataset metadata helpers
# ---------------------------------------------------------------------------


def _validate_dataset_id(dataset_id: Any) -> str:
    if not isinstance(dataset_id, str):
        raise DownloadError("dataset_id 必须是字符串")
    did = dataset_id
    if not did or did != did.strip() or did in {".", ".."}:
        raise DownloadError(f"非法的 dataset_id: {dataset_id!r}")
    if any(ch in did for ch in "/\\:") or any(ord(ch) < 32 for ch in did):
        raise DownloadError(f"非法的 dataset_id（不能包含路径分隔符、盘符或控制字符）: {dataset_id!r}")
    return did


def _locate_dataset(root: Path, dataset_id: str) -> Path:
    matches: list[Path] = []
    for origin in ("public", "own"):
        base = root / "datasets" / origin
        candidate = base / dataset_id
        if candidate.is_dir() and candidate.name == dataset_id:
            try:
                candidate.resolve().relative_to(base.resolve())
            except (OSError, ValueError) as exc:
                raise DownloadError(f"数据集目录越出库边界: {candidate}") from exc
            matches.append(candidate)
    if not matches:
        raise DownloadError(f"数据集不存在: {root}/datasets/public|own/{dataset_id}")
    if len(matches) > 1:
        raise DownloadError(f"数据集 {dataset_id} 同时存在于 datasets/public 与 datasets/own，无法确定目标")
    return matches[0]


def _read_library_id(root: Path) -> str:
    marker = root / ".omics-library" / "library.yaml"
    if not marker.exists():
        return ""
    try:
        doc = load_yaml(marker)
    except Exception as exc:
        raise DownloadError(f"无法解析库标识文件 {marker}: {_safe_text(str(exc), 200)}") from exc
    if not isinstance(doc, dict) or not doc.get("id") or doc.get("schema") != "omics-library/v1":
        raise DownloadError(f"库标识文件无效: {marker}")
    return str(doc["id"])


ACTIVE_DOWNLOAD_STATUSES = frozenset({"queued", "running", "paused"})


def find_active_download_job(
    home: str | os.PathLike[str] | None,
    library_root: str | os.PathLike[str],
    dataset_id: str,
    *,
    component_ids: Iterable[str] | None = None,
    exclude_job_id: str | None = None,
    statuses: Iterable[str] = ACTIVE_DOWNLOAD_STATUSES,
) -> dict[str, Any] | None:
    """Return the first job in ``<home>/download-jobs`` that conflicts with a target.

    A job matches only when its library resolves to ``library_root`` (or, for a
    record without a root, its library_id matches the marker), its dataset_id is
    equal and—when ``component_ids`` is given—at least one component overlaps.
    ``statuses`` defaults to queued/running/paused (the deletion gate).
    """
    jobs_dir = local_data_dir(home) / "download-jobs"
    if not jobs_dir.is_dir():
        return None
    try:
        lib_root = Path(library_root).expanduser().resolve()
    except OSError:
        return None
    wanted_statuses = {str(item).strip().lower() for item in statuses}
    wanted_components = (
        {str(item).strip() for item in component_ids} if component_ids is not None else None
    )
    library_id_cache: str | None = None
    try:
        job_paths = sorted(jobs_dir.glob("*.json"))
    except OSError:
        return None
    for path in job_paths:
        try:
            job = read_json(path, default=None)
        except Exception:
            continue
        if not isinstance(job, dict):
            continue
        status = str(job.get("status") or "").strip().lower()
        if status not in wanted_statuses:
            continue
        job_id = str(job.get("id") or path.stem)
        if exclude_job_id and job_id == exclude_job_id:
            continue
        if str(job.get("dataset_id") or "") != dataset_id:
            continue
        root = job.get("library_root")
        matched = False
        if root:
            try:
                matched = Path(str(root)).expanduser().resolve() == lib_root
            except OSError:
                matched = False
        else:
            if library_id_cache is None:
                try:
                    library_id_cache = _read_library_id(lib_root)
                except DownloadError:
                    library_id_cache = ""
            job_library_id = str(job.get("library_id") or "")
            # A record without any library locator cannot be proven to belong
            # to another library; match conservatively so deletion/start gates
            # do not silently ignore a legacy or hand-written job file.
            matched = (not job_library_id) or job_library_id == library_id_cache
        if not matched:
            continue
        if wanted_components is not None:
            job_components = {str(item).strip() for item in (job.get("component_ids") or [])}
            if not (wanted_components & job_components):
                continue
        return job
    return None


def _normalize_component_ids(component_ids: Any) -> list[str]:
    if component_ids is None:
        raise DownloadError("至少需要指定一个 component_id")
    if isinstance(component_ids, str):
        raw: list[Any] = [component_ids]
    else:
        try:
            raw = list(component_ids)
        except TypeError as exc:
            raise DownloadError("component_ids 必须是组件 ID 列表") from exc
    ids: list[str] = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, str):
            raise DownloadError("component_id 必须是字符串")
        cid = item.strip()
        if not cid:
            raise DownloadError("component_id 不能为空")
        if cid not in seen:
            seen.add(cid)
            ids.append(cid)
    if not ids:
        raise DownloadError("至少需要指定一个 component_id")
    return ids


def _validate_job_id(job_id: Any) -> str:
    if not isinstance(job_id, str):
        raise DownloadError(f"非法的任务 ID: {job_id!r}")
    value = job_id.strip()
    if not value or value != job_id or ".." in value or not _JOB_ID_RE.fullmatch(value):
        raise DownloadError(f"非法的任务 ID（仅允许字母、数字、点、下划线和连字符）: {job_id!r}")
    return value


def _read_dataset_yaml(path: Path, dataset_id: str) -> dict[str, Any]:
    if not path.is_file():
        raise DownloadError(f"缺少 dataset.yaml: {path}")
    try:
        doc = load_yaml(path)
    except Exception as exc:
        raise DownloadError(f"无法解析 dataset.yaml: {_safe_text(str(exc), 200)}") from exc
    if not isinstance(doc, dict):
        raise DownloadError(f"dataset.yaml 不是映射: {path}")
    if doc.get("id") not in (None, "") and str(doc.get("id")) != dataset_id:
        raise DownloadError(f"dataset.yaml 的 id 与目标数据集不一致: {doc.get('id')!r} != {dataset_id!r}")
    return doc


def _read_components_tsv(path: Path) -> tuple[list[str], list[dict[str, str]]]:
    if not path.is_file():
        raise DownloadError(f"缺少 components.tsv: {path}")
    try:
        with open(path, "r", encoding="utf-8-sig", newline="") as fh:
            for lineno, line in enumerate(fh, start=1):
                if "\x00" in line:
                    raise DownloadError(f"components.tsv 第 {lineno} 行: 含 NUL 控制字符")
        with open(path, "r", encoding="utf-8-sig", newline="") as fh:
            raw_rows = list(csv.reader(fh, delimiter="\t"))
    except (OSError, UnicodeError, csv.Error) as exc:
        raise DownloadError(f"无法读取 components.tsv: {exc}") from exc
    if not raw_rows:
        raise DownloadError("components.tsv 缺少表头")
    header = list(raw_rows[0])
    if len(set(header)) != len(header):
        raise DownloadError("components.tsv 表头存在重复列名")
    missing = [name for name in _COMPONENT_REQUIRED_COLUMNS if name not in header]
    if missing:
        raise DownloadError("components.tsv 缺少必需列: " + ", ".join(missing))
    records: list[dict[str, str]] = []
    seen: set[str] = set()
    for lineno, cells in enumerate(raw_rows[1:], start=2):
        if not any(cell.strip() for cell in cells):
            continue
        if len(cells) > len(header):
            raise DownloadError(f"components.tsv 第 {lineno} 行列数多于表头")
        if len(cells) < len(header):
            cells = cells + [""] * (len(header) - len(cells))
        rec = {name: cells[idx] for idx, name in enumerate(header)}
        cid = rec.get("component_id", "").strip()
        if not cid:
            raise DownloadError(f"components.tsv 第 {lineno} 行缺少 component_id")
        if cid in seen:
            raise DownloadError(f"components.tsv 第 {lineno} 行 component_id 重复: {cid}")
        seen.add(cid)
        records.append(rec)
    return header, records


def _render_components_tsv(header: list[str], records: list[dict[str, str]]) -> str:
    buf = io.StringIO()
    writer = csv.writer(buf, delimiter="\t", lineterminator="\n")
    writer.writerow(header)
    for rec in records:
        writer.writerow([rec.get(name, "") for name in header])
    return buf.getvalue()


def _check_component_downloadable(ds_dir: Path, cid: str, rec: Mapping[str, str]) -> None:
    status = (rec.get("local_status") or "").strip()
    if status not in {"not_downloaded", "unknown"}:
        raise DownloadError(
            f"组件 {cid} 的 local_status 为 {status or '（空）'}，仅 not_downloaded/unknown 可下载；"
            "已下载的组件请先删除本地内容"
        )
    bundle_id = (rec.get("bundle_id") or "").strip()
    if bundle_id:
        raise DownloadError(f"组件 {cid} 仍记录本地 bundle（{bundle_id}）；请先删除本地内容再下载")
    local_dir = (rec.get("local_dir") or "").strip()
    if local_dir:
        raise DownloadError(f"组件 {cid} 仍记录本地目录（{local_dir}）；请先删除本地内容再下载")
    raw_size = (rec.get("local_size_gib") or "").strip()
    if raw_size:
        try:
            size_value = float(raw_size)
        except ValueError:
            size_value = 0.0
        if math.isfinite(size_value) and size_value > 0:
            raise DownloadError(f"组件 {cid} 仍记录本地大小 {raw_size} GiB；请先删除本地内容再下载")


def _common_parent_dir(paths: Iterable[str]) -> str:
    parent_parts = [PurePosixPath(rel).parent.parts for rel in paths]
    if not parent_parts:
        return ""
    prefix = list(parent_parts[0])
    for parts in parent_parts[1:]:
        n = 0
        while n < len(prefix) and n < len(parts) and prefix[n] == parts[n]:
            n += 1
        prefix = prefix[:n]
    return "/".join(prefix)


# Backward-compatible private alias; README asset parsing now lives in transfer
# so edit/assets/download/removal share the same implementation.
_existing_assets = read_readme_assets


# ---------------------------------------------------------------------------
# HTTP transfer with Range resume
# ---------------------------------------------------------------------------


def _hget(headers: Any, name: str) -> Any:
    if headers is None:
        return None
    getter = getattr(headers, "get", None)
    if getter is None:
        return None
    value = getter(name)
    if value is None:
        value = getter(name.lower())
    return value


def _header_int(value: Any) -> int | None:
    if value is None:
        return None
    try:
        number = int(str(value).strip())
    except (TypeError, ValueError):
        return None
    return number if number >= 0 else None


def _parse_content_range(value: Any) -> tuple[int, int, int | None] | None:
    if not value:
        return None
    match = _CONTENT_RANGE_RE.match(str(value).strip())
    if not match:
        return None
    start = int(match.group(1))
    end = int(match.group(2))
    total = None if match.group(3) == "*" else int(match.group(3))
    if end < start:
        return None
    if total is not None and (total <= 0 or end >= total):
        return None
    return start, end, total


def _verify_staged(target: Path, url: str, expected_size: int | None, expected_sha256: str | None) -> tuple[int, str]:
    try:
        size = os.path.getsize(long_path(target))
        digest = sha256_file(target)
    except OSError as exc:
        raise _fail(f"无法读取已下载文件 {target.name}: {exc}", resumable=False) from exc
    if expected_size is not None and size != expected_size:
        _unlink(target)
        raise _fail(
            f"文件大小校验失败（{_display_url(url)}，文件 {target.name}）："
            f"期望 {expected_size} 字节，实际 {size} 字节",
            resumable=False,
        )
    if expected_sha256 is not None and digest != expected_sha256:
        _unlink(target)
        raise _fail(
            f"SHA-256 校验失败（{_display_url(url)}，文件 {target.name}）："
            f"期望 {expected_sha256}，实际 {digest}",
            resumable=False,
        )
    return size, digest


def _network_failure(url: str, exc: BaseException) -> DownloadError:
    reason = _safe_text(str(exc), 300) or exc.__class__.__name__
    return _fail(f"下载失败（{_display_url(url)}）: {reason}", resumable=True)


def _is_transient_download_exception(exc: BaseException) -> bool:
    if isinstance(exc, (
        http.client.RemoteDisconnected,
        ConnectionResetError,
        ConnectionAbortedError,
        BrokenPipeError,
        http.client.BadStatusLine,
    )):
        return True
    if isinstance(exc, urllib.error.URLError):
        reason = getattr(exc, "reason", None)
        if isinstance(reason, (
            ssl.SSLEOFError,
            ConnectionResetError,
            ConnectionAbortedError,
            BrokenPipeError,
            TimeoutError,
            socket.timeout,
            http.client.RemoteDisconnected,
            http.client.BadStatusLine,
        )):
            return True
        if isinstance(reason, ssl.SSLError) and "EOF" in str(reason).upper():
            return True
    return False


def _sleep_with_stop(seconds: float, check_stop: Callable[[], None] | None = None) -> None:
    if check_stop is not None:
        check_stop()
    if seconds > 0:
        time.sleep(seconds)
    if check_stop is not None:
        check_stop()


def _open_with_transient_retry(
    opener: Any,
    request_factory: Callable[[], urllib.request.Request],
    url: str,
    on_retry: Callable[[int, int], None] | None = None,
    check_stop: Callable[[], None] | None = None,
) -> Any:
    """Retry a small number of connection-closed failures with the same opener/URL."""
    attempts = 5
    for index in range(attempts):
        if check_stop is not None:
            check_stop()
        try:
            return opener.open(request_factory(), timeout=DOWNLOAD_TIMEOUT)
        except DownloadStopped:
            raise
        except urllib.error.HTTPError:
            raise
        except Exception as exc:
            if not _is_transient_download_exception(exc) or index + 1 >= attempts:
                raise
            if on_retry is not None:
                try:
                    on_retry(index + 2, attempts)
                except Exception:
                    pass
            _sleep_with_stop(min(1.0 * (2 ** index), 8.0), check_stop)
    raise _network_failure(url, RuntimeError("download retry exhausted"))


def _fetch_one(
    opener: Any,
    *,
    url: str,
    target: Path,
    expected_size: int | None,
    expected_sha256: str | None,
    on_progress: Callable[[int, int | None], None] | None = None,
    on_connect_retry: Callable[[int, int], None] | None = None,
    check_stop: Callable[[], None] | None = None,
) -> tuple[int, str]:
    """Download one file into staging with Range resume and verify it.

    A ``.part`` sibling is kept on interruption so a later attempt can send
    ``Range: bytes=<offset>-``.  ``206`` responses must start at the current
    partial size and are appended; ``200`` responses overwrite from scratch;
    ``416`` either promotes an already complete partial (server reports the
    same total) or discards the partial and retries once without Range.
    """
    def check() -> None:
        if check_stop is not None:
            check_stop()

    check()
    part = target.with_name(target.name + ".part")
    os.makedirs(long_path(target.parent), exist_ok=True)

    def report(current: int, total: int | None) -> None:
        if on_progress is not None:
            on_progress(int(current), None if total is None else int(total))

    # Reuse a complete staged file from an earlier interrupted job if still valid.
    if _exists(target):
        check()
        if not _is_file(target):
            raise _fail(f"暂存目标不是普通文件: {target.name}", resumable=False)
        try:
            existing_size = os.path.getsize(long_path(target))
            existing_digest = sha256_file(target)
        except OSError as exc:
            raise _fail(f"无法读取暂存文件 {target.name}: {exc}", resumable=False) from exc
        if (expected_size is None or existing_size == expected_size) and (
            expected_sha256 is None or existing_digest == expected_sha256
        ):
            _unlink(part)
            report(existing_size, existing_size)
            return existing_size, existing_digest
        _unlink(target)
        _unlink(part)

    for attempt in (1, 2):
        check()
        use_range = False
        part_size = 0
        if _is_file(part):
            part_size = os.path.getsize(long_path(part))
            if part_size > 0 and not (expected_size is not None and part_size > expected_size):
                use_range = True
            else:
                _unlink(part)
                part_size = 0
        headers = {"User-Agent": USER_AGENT, "Accept-Encoding": "identity"}
        if use_range:
            headers["Range"] = f"bytes={part_size}-"
        try:
            resp = _open_with_transient_retry(
                opener,
                lambda headers=headers: urllib.request.Request(url, headers=headers, method="GET"),
                url,
                on_retry=on_connect_retry,
                check_stop=check_stop,
            )
        except DownloadStopped:
            raise
        except urllib.error.HTTPError as exc:
            code = int(getattr(exc, "code", 0) or 0)
            error_headers = getattr(exc, "headers", None)
            try:
                exc.close()
            except Exception:
                pass
            if code == 416 and use_range:
                total = None
                match = _UNSATISFIED_RANGE_RE.match(str(_hget(error_headers, "Content-Range") or "").strip())
                if match:
                    total = int(match.group(1))
                if total is not None and total == part_size:
                    try:
                        os.replace(long_path(part), long_path(target))
                    except OSError as replace_exc:
                        raise _fail(f"无法完成暂存文件写入: {replace_exc}", resumable=False) from replace_exc
                    size, digest = _verify_staged(target, url, expected_size, expected_sha256)
                    report(size, size)
                    return size, digest
                _unlink(part)
                continue
            raise _fail(
                f"下载 {_display_url(url)} 失败：HTTP {code}",
                resumable=(code >= 500 or code in (408, 429)),
            )
        except (urllib.error.URLError, http.client.HTTPException, OSError, TimeoutError, socket.timeout) as exc:
            raise _network_failure(url, exc) from exc

        try:
            try:
                raw_status = getattr(resp, "status", None)
                if raw_status is None and hasattr(resp, "getcode"):
                    raw_status = resp.getcode()
                status = int(raw_status or 0)
                resp_headers = getattr(resp, "headers", None)
            except Exception as exc:
                raise _network_failure(url, exc) from exc
            total: int | None = None
            try:
                if status == 206:
                    if not use_range:
                        raise _fail("服务器返回 HTTP 206，但本次并未请求 Range 续传", resumable=False)
                    parsed = _parse_content_range(_hget(resp_headers, "Content-Range"))
                    if parsed is None:
                        _unlink(part)
                        raise _fail(
                            "续传响应缺少有效的 Content-Range 头: "
                            + _safe_text(str(_hget(resp_headers, "Content-Range") or "（缺失）"), 120),
                            resumable=False,
                        )
                    start, end, total = parsed
                    if start != part_size:
                        _unlink(part)
                        raise _fail(
                            f"续传响应 Content-Range 起点不匹配：期望 {part_size}，实际 {start}",
                            resumable=False,
                        )
                    content_length = _header_int(_hget(resp_headers, "Content-Length"))
                    if content_length is not None and content_length != end - start + 1:
                        _unlink(part)
                        raise _fail("续传响应的 Content-Length 与 Content-Range 长度不一致", resumable=False)
                    mode = "ab"
                    offset = part_size
                    expected_total = total if total is not None else (
                        offset + content_length if content_length is not None else None
                    )
                elif status == 200:
                    mode = "wb"
                    offset = 0
                    content_length = _header_int(_hget(resp_headers, "Content-Length"))
                    expected_total = content_length
                else:
                    raise _fail(f"下载 {_display_url(url)} 时服务器返回意外状态 HTTP {status}", resumable=False)
            except DownloadError:
                raise

            current = offset
            progress_total = expected_total if expected_total is not None else expected_size
            report(current, progress_total)
            try:
                fh = open(long_path(part), mode, buffering=0)
            except OSError as exc:
                raise _fail(f"无法写入暂存文件 {part.name}: {exc}", resumable=False) from exc
            with fh:
                while True:
                    check()
                    try:
                        buf = resp.read(CHUNK_SIZE)
                    except http.client.IncompleteRead as exc:
                        partial = exc.partial or b""
                        if partial:
                            try:
                                _write_all(fh, partial)
                            except OSError as write_exc:
                                raise _fail(f"写入暂存文件失败: {write_exc}", resumable=False) from write_exc
                            current += len(partial)
                            report(current, progress_total)
                        raise _fail(f"下载连接提前中断（已保留 {current} 字节用于续传）", resumable=True) from exc
                    except (OSError, http.client.HTTPException) as exc:
                        raise _fail(
                            f"下载连接中断（已保留 {current} 字节用于续传）: {_safe_text(str(exc), 200)}",
                            resumable=True,
                        ) from exc
                    if not buf:
                        break
                    try:
                        _write_all(fh, buf)
                    except OSError as exc:
                        raise _fail(f"写入暂存文件失败: {exc}", resumable=False) from exc
                    current += len(buf)
                    report(current, progress_total)

            check()
            if content_length is not None and (current - offset) < content_length:
                raise _fail(f"下载响应提前结束（连接中断，已保留 {current} 字节用于续传）", resumable=True)
            if status == 206 and total is not None and current != total:
                raise _fail(f"续传响应不完整（已保留 {current}/{total} 字节用于续传）", resumable=True)
            check()
            try:
                os.replace(long_path(part), long_path(target))
            except OSError as exc:
                raise _fail(f"无法完成暂存文件写入: {exc}", resumable=False) from exc
            break
        finally:
            try:
                resp.close()
            except Exception:
                pass
    else:  # pragma: no cover - the loop either returns, raises or breaks above
        raise _fail("下载失败：多次收到 HTTP 416 Range Not Satisfiable", resumable=False)

    check()
    size, digest = _verify_staged(target, url, expected_size, expected_sha256)
    report(size, size)
    return size, digest


# ---------------------------------------------------------------------------
# Job persistence and staging/bundle helpers
# ---------------------------------------------------------------------------


class _JobStore:
    def __init__(self, path: Path, data: dict[str, Any]) -> None:
        self.path = path
        self.data = data

    def save(self) -> None:
        self.data["updated_at"] = now_iso()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        write_json(self.path, self.data)


def download_job_stop_file(job_file: str | os.PathLike[str]) -> Path:
    """Sidecar file used by the Host to request a cooperative pause/cancel."""
    return Path(str(job_file) + ".stop")


def read_stop_request(stop_path: str | os.PathLike[str]) -> str:
    try:
        mode = Path(stop_path).read_text(encoding="utf-8").strip().lower()
    except OSError:
        return ""
    return mode if mode in {"pause", "cancel"} else ""


def record_download_refresh(
    job_file: str | os.PathLike[str],
    refresh_ok: bool,
    refresh_error: str = "",
    warnings: Iterable[Any] | None = None,
) -> dict[str, Any] | None:
    """Persist the post-commit catalog refresh outcome on the job document.

    The Host starts its follow-up refresh when this is ``failed`` (or still
    ``pending`` after a crash); successful targeted refreshes mark it ``done``.
    """
    path = Path(job_file)
    data = read_json(path, default=None)
    if not isinstance(data, dict):
        return None
    data["refresh_status"] = "done" if refresh_ok else "failed"
    data["refresh_error"] = "" if refresh_ok else _safe_text(refresh_error or "目录缓存或索引刷新失败", 1000)
    data["refresh_updated_at"] = now_iso()
    existing = data.get("warnings") if isinstance(data.get("warnings"), list) else []
    merged = [str(item) for item in existing]
    for item in warnings or []:
        text = _safe_text(item, 1000)
        if text and text not in merged:
            merged.append(text)
    data["warnings"] = merged[:20]
    data["updated_at"] = now_iso()
    write_json(path, data)
    return data


@dataclass
class _FileTask:
    component_id: str
    path: str
    url: str
    expected_size: int | None
    expected_sha256: str | None
    target: Path
    actual_size: int | None = None
    actual_sha256: str | None = None


def _initial_progress() -> dict[str, Any]:
    return {
        "files_total": 0,
        "files_done": 0,
        "bytes_total": 0,
        "bytes_done": 0,
        "current_file": None,
        "current_bytes": 0,
        "current_total": None,
        "percent": 0.0,
        "phase": "starting",
        "phase_detail": "",
    }


def _human_bytes(value: int) -> str:
    amount = float(max(0, int(value)))
    for unit in ("B", "KiB", "MiB", "GiB", "TiB", "PiB"):
        if amount < 1024.0 or unit == "PiB":
            return f"{amount:.0f} {unit}" if unit == "B" else f"{amount:.2f} {unit}"
        amount /= 1024.0
    return f"{amount:.2f} PiB"


def _collect_local_encode_accessions(ds_dir: Path, component_records: Iterable[Mapping[str, Any]]) -> set[str]:
    """Collect ENCFF accessions owned by already-local components of this dataset."""
    local_components = {
        str(record.get("component_id") or "").strip()
        for record in component_records
        if str(record.get("local_status") or "").strip() in {"downloaded", "partial"}
    }
    if not local_components:
        return set()
    try:
        ownership_rows = read_component_files(ds_dir)
    except ComponentFilesError:
        return set()
    found: set[str] = set()
    for row in ownership_rows:
        if str(row.get("component_id") or "") not in local_components:
            continue
        found.update(re.findall(r"ENCFF[A-Z0-9]+", str(row.get("path") or "").upper()))
    return found


def _staging_component_key(index: int, cid: str) -> str:
    stem = re.sub(r"[^A-Za-z0-9._-]+", "_", cid).strip("._-")[:40] or "component"
    digest = hashlib.sha1(cid.encode("utf-8")).hexdigest()[:8]
    return f"{index + 1:03d}-{stem}-{digest}"


def _staging_has_bytes(files_dir: Path) -> bool:
    if not files_dir.exists():
        return False
    try:
        for dirpath, _dirnames, filenames in os.walk(long_path(files_dir)):
            for filename in filenames:
                try:
                    if os.path.getsize(os.path.join(dirpath, filename)) > 0:
                        return True
                except OSError:
                    return True
    except OSError:
        return False
    return False


def _compute_percent(
    all_sizes_known: bool,
    bytes_total: int,
    files_total: int,
    files_done: int,
    bytes_done: int,
) -> float:
    if files_total <= 0:
        return 0.0
    if all_sizes_known and bytes_total > 0:
        pct = bytes_done / bytes_total * 100.0
    else:
        pct = files_done / files_total * 100.0
    return round(max(0.0, min(100.0, pct)), 2)


def _make_opener(proxy_info: Mapping[str, Any], opener_factory: Callable[[dict[str, Any]], Any] | None) -> Any:
    """Create the urllib opener.

    ``opener_factory`` (if given) is called with the full proxy-info mapping
    returned by :func:`resolve_proxy` and must return an object supporting
    ``open(request, timeout=...)``.  Proxy credentials are never persisted by
    the job store; the default opener uses ``ProxyHandler(proxies)`` with the
    resolved mapping, and never falls back to a direct connection.
    """
    proxy_copy = dict(proxy_info)
    if opener_factory is not None:
        return opener_factory(proxy_copy)
    handler = urllib.request.ProxyHandler(dict(proxy_info.get("proxies") or {}))
    return urllib.request.build_opener(handler, _SafeRedirectHandler())


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Follow redirects only through safe HTTP(S) hops.

    Legitimate download sources frequently redirect to a CDN or mirror, so
    cross-host redirects over http/https remain allowed.  Scheme downgrades,
    non-HTTP schemes (file/ftp/data/...) and URL userinfo are never followed.
    """

    max_redirections = 5
    max_repeats = 3

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        candidate = str(newurl or "").replace(" ", "%20")
        try:
            parts = urllib.parse.urlsplit(candidate)
            scheme = parts.scheme.lower()
            host = parts.hostname
            port = parts.port
            username = parts.username
            password = parts.password
            previous_scheme = urllib.parse.urlsplit(req.full_url).scheme.lower()
        except ValueError as exc:
            raise _fail(f"下载重定向地址不合法: {_display_url(str(newurl or ''))}", resumable=False) from exc
        if scheme not in {"http", "https"}:
            raise _fail(
                f"拒绝不安全的下载重定向：仅允许 http/https，实际为 {scheme or '（空）'}（{_display_url(candidate)}）",
                resumable=False,
            )
        if not host:
            raise _fail(f"下载重定向缺少主机名: {_display_url(candidate)}", resumable=False)
        if port is not None and not (1 <= port <= 65535):
            raise _fail(f"下载重定向端口不合法: {_display_url(candidate)}", resumable=False)
        if username is not None or password is not None:
            raise _fail(f"拒绝包含用户名或密码的重定向地址: {_display_url(candidate)}", resumable=False)
        if previous_scheme == "https" and scheme == "http":
            raise _fail(
                f"拒绝从 HTTPS 降级到 HTTP 的下载重定向: {_display_url(candidate)}",
                resumable=False,
            )
        return super().redirect_request(req, fp, code, msg, headers, candidate)


def _allocate_bundle_id(bundles_dir: Path, used: set[str], build_root: Path, prefix: str = "dl-") -> str:
    for _ in range(1000):
        candidate = f"{prefix}{uuid.uuid4().hex[:8]}"
        if candidate in used:
            continue
        if _exists(bundles_dir / candidate) or _exists(build_root / candidate):
            continue
        return candidate
    raise _fail("无法生成唯一 bundle ID", resumable=False)


def _restore_bytes(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".rollback.tmp")
    with open(long_path(tmp), "wb") as fh:
        fh.write(data)
    os.replace(long_path(tmp), long_path(path))


@with_library_lock("lib_root")
def _commit_bundles(
    *,
    lib_root: Path,
    ds_dir: Path,
    dataset_id: str,
    component_ids: list[str],
    tasks: list[_FileTask],
    header: list[str],
    component_records: list[dict[str, str]],
    dataset_doc: dict[str, Any],
    job_id: str,
    acquisition_sources: Mapping[str, Mapping[str, str]] | None = None,
    bundle_prefix: str = "dl-",
) -> dict[str, Any]:
    """Create one bundle per component and merge results into the *latest* metadata.

    The header/component_records/dataset_doc arguments are the job-start snapshots
    kept for API compatibility.  All metadata is re-read at commit time and only
    download/ingest-owned fields are merged, so concurrent edits to title,
    summary, tags, other components or ownership rows survive a long transfer.
    """
    # ---- Commit-time precondition check against the latest on-disk state. ----
    try:
        located_ds = _locate_dataset(lib_root, dataset_id)
    except DownloadError as exc:
        raise _fail(
            f"数据集 {dataset_id} 在下载/录入期间已被移除或无法定位，已中止提交且未创建 bundle：{exc}",
            resumable=False,
            discard_staging=True,
        ) from exc
    if located_ds.resolve() != ds_dir.resolve():
        raise _fail(
            f"数据集 {dataset_id} 的目录在下载/录入期间发生变化，已中止提交且未创建 bundle",
            resumable=False,
            discard_staging=True,
        )
    bundles_dir = ds_dir / "bundles"
    bundles_dir_existed = bundles_dir.exists()
    build_root = lib_root / "staging" / "downloads" / job_id / "build"
    tasks_by_comp: dict[str, list[_FileTask]] = {cid: [] for cid in component_ids}
    for task in tasks:
        tasks_by_comp[task.component_id].append(task)

    components_path = ds_dir / "components.tsv"
    dataset_path = ds_dir / "dataset.yaml"
    readme_path = ds_dir / "README.md"
    ownership_path = ds_dir / COMPONENT_FILES_NAME
    try:
        header, component_records = _read_components_tsv(components_path)
        dataset_doc = _read_dataset_yaml(dataset_path, dataset_id)
    except DownloadError as exc:
        raise _fail(
            f"数据集 {dataset_id} 的元数据在下载/录入期间已被移除或无法读取，已中止提交：{exc}",
            resumable=False,
            discard_staging=True,
        ) from exc
    by_id = {record["component_id"].strip(): record for record in component_records}
    missing_targets = [cid for cid in component_ids if cid not in by_id]
    if missing_targets:
        raise _fail(
            "下载/录入期间目标组件已被删除或不再存在: "
            + ", ".join(missing_targets)
            + "；已中止提交且未创建 bundle",
            resumable=False,
            discard_staging=True,
        )
    for cid in component_ids:
        try:
            _check_component_downloadable(ds_dir, cid, by_id[cid])
        except DownloadError as exc:
            raise _fail(
                f"下载/录入期间组件 {cid} 的状态已变化，已中止提交以免覆盖并发修改：{exc}",
                resumable=False,
                discard_staging=True,
            ) from exc
    try:
        old_components_bytes = components_path.read_bytes()
        old_dataset_bytes = dataset_path.read_bytes()
        old_readme_bytes = readme_path.read_bytes() if readme_path.exists() else None
        old_ownership_bytes = ownership_path.read_bytes() if ownership_path.exists() else None
    except OSError as exc:
        raise _fail(
            f"无法读取最新元数据快照，已中止提交：{exc}",
            resumable=False,
            discard_staging=True,
        ) from exc
    try:
        existing_ownership = read_component_files(ds_dir)
    except ComponentFilesError as exc:
        raise _fail(f"无法读取 {COMPONENT_FILES_NAME}：{exc}", resumable=False) from exc
    existing_assets = read_readme_assets(readme_path)

    plan: list[dict[str, Any]] = []
    moved: list[tuple[Path, Path]] = []
    try:
        used_ids: set[str] = set()
        for cid in component_ids:
            bundle_id = _allocate_bundle_id(bundles_dir, used_ids, build_root, bundle_prefix)
            used_ids.add(bundle_id)
            build_dir = build_root / bundle_id
            build_files = build_dir / "files"
            os.makedirs(long_path(build_files), exist_ok=True)
            records: list[dict[str, Any]] = []
            for task in tasks_by_comp[cid]:
                rel = task.path
                destination = build_files.joinpath(*rel.split("/"))
                os.makedirs(long_path(destination.parent), exist_ok=True)
                try:
                    os.replace(long_path(task.target), long_path(destination))
                except OSError as exc:
                    raise _fail(f"移动已下载文件到 bundle 失败: {exc}", resumable=False) from exc
                try:
                    size = task.actual_size if task.actual_size is not None else os.path.getsize(long_path(destination))
                    digest = task.actual_sha256 or sha256_file(destination)
                except OSError as exc:
                    raise _fail(f"读取已下载文件失败: {exc}", resumable=False) from exc
                records.append({"path": rel, "size_bytes": int(size), "sha256": digest})
            records_sorted = sorted(records, key=lambda item: item["path"])
            local_dir = _common_parent_dir(record["path"] for record in records)
            component_bytes = sum(record["size_bytes"] for record in records)
            acquisition = dict((acquisition_sources or {}).get(cid) or {})
            mode = str(acquisition.get("mode") or "static")
            if mode == "runtime":
                bundle_source = str(acquisition.get("source") or "runtime:unknown")
                bundle_note = (
                    f"Runtime bulk manifest resolved by omicsds from {acquisition.get('summary') or bundle_source}; "
                    "every file is verified against its resolved size and SHA-256 when provided."
                )
            elif mode == "static_fallback":
                bundle_source = "downloads.tsv"
                bundle_note = (
                    "Downloaded from the downloads.tsv static fallback after runtime bulk-source resolution failed; "
                    "every file is verified against its declared size and SHA-256 when provided."
                )
            elif mode == "local_ingest":
                bundle_source = "local_ingest"
                bundle_note = (
                    "Registered from locally downloaded files (manual or agent-assisted) by omicsds ingest; "
                    "every file is verified against its source size and SHA-256 computed during ingestion."
                )
            else:
                bundle_source = "downloads.tsv"
                bundle_note = (
                    "Downloaded from downloads.tsv by omicsds; every file is verified against its "
                    "declared size and SHA-256 when provided."
                )
            dump_yaml(build_dir / "bundle.yaml", {
                "schema": "omics-bundle/v1",
                "id": bundle_id,
                "dataset_id": dataset_id,
                "source": bundle_source,
                "acquired_at": now_iso(),
                "files_count": len(records),
                "size_bytes": component_bytes,
                "note": bundle_note,
                "component_id": cid,
                "job_id": job_id,
            })
            _write_manifest(build_dir / "manifest.tsv", records_sorted)
            plan.append({
                "component_id": cid,
                "bundle_id": bundle_id,
                "build_dir": build_dir,
                "local_dir": local_dir,
                "size_bytes": component_bytes,
                "records": records,
            })

        bundles_dir.mkdir(parents=True, exist_ok=True)
        for item in plan:
            bundle_id = item["bundle_id"]
            final_dir = bundles_dir / bundle_id
            if _exists(final_dir):
                raise _fail(f"bundle 目录已存在，拒绝覆盖: {bundle_id}", resumable=False)
            try:
                os.replace(long_path(item["build_dir"]), long_path(final_dir))
            except OSError as exc:
                raise _fail(f"提交 bundle 失败: {exc}", resumable=False) from exc
            moved.append((final_dir, item["build_dir"]))

        plan_by_cid = {item["component_id"]: item for item in plan}
        for cid in component_ids:
            item = plan_by_cid[cid]
            record = by_id[cid]
            record["local_status"] = "downloaded"
            record["bundle_id"] = item["bundle_id"]
            record["local_dir"] = item["local_dir"]
            record["local_size_gib"] = str(round(item["size_bytes"] / 1024**3, 6))

        new_components_text = _render_components_tsv(header, component_records)
        new_dataset = dict(dataset_doc)
        statuses = [{"local_status": (record.get("local_status") or "").strip()} for record in component_records]
        new_dataset["local_state"] = _local_state(statuses)
        new_dataset["size_gib"] = local_size_gib(component_records)
        new_dataset["updated_at"] = now_iso()
        new_readme = render_dataset_readme(new_dataset, component_records, existing_assets)
        replaced_components = set(component_ids)
        ownership_rows = [
            row for row in existing_ownership if row["component_id"] not in replaced_components
        ]
        for item in plan:
            bundle_id = item["bundle_id"]
            for record in item["records"]:
                ownership_rows.append({
                    "component_id": item["component_id"],
                    "bundle_id": bundle_id,
                    "path": record["path"],
                })

        atomic_write_text(components_path, new_components_text)
        dump_yaml(dataset_path, new_dataset)
        atomic_write_text(readme_path, new_readme)
        write_component_files(ds_dir, ownership_rows)
    except Exception:
        # Roll back any bundle already moved into the formal directory and all metadata.
        for final_dir, build_dir in reversed(moved):
            try:
                if _exists(final_dir) and not _exists(build_dir):
                    os.replace(long_path(final_dir), long_path(build_dir))
            except OSError:
                pass
        try:
            _restore_bytes(components_path, old_components_bytes)
        except OSError:
            pass
        try:
            _restore_bytes(dataset_path, old_dataset_bytes)
        except OSError:
            pass
        try:
            if old_readme_bytes is None:
                if readme_path.exists():
                    _unlink(readme_path)
            else:
                _restore_bytes(readme_path, old_readme_bytes)
        except OSError:
            pass
        try:
            if old_ownership_bytes is None:
                if ownership_path.exists():
                    _unlink(ownership_path)
            else:
                _restore_bytes(ownership_path, old_ownership_bytes)
        except OSError:
            pass
        if not bundles_dir_existed:
            try:
                if bundles_dir.exists() and not any(bundles_dir.iterdir()):
                    bundles_dir.rmdir()
            except OSError:
                pass
        raise

    bundle_ids = {item["component_id"]: item["bundle_id"] for item in plan}
    local_dirs = {item["component_id"]: item["local_dir"] for item in plan}
    files: list[dict[str, Any]] = []
    for item in plan:
        for record in item["records"]:
            files.append({
                "component_id": item["component_id"],
                "path": record["path"],
                "size_bytes": record["size_bytes"],
                "sha256": record["sha256"],
            })
    return {
        "dataset_id": dataset_id,
        "component_ids": list(component_ids),
        "bundle_ids": bundle_ids,
        "files": files,
        "bytes": sum(item["size_bytes"] for item in plan),
        "local_dirs": local_dirs,
    }


# ---------------------------------------------------------------------------
# Main job entry point
# ---------------------------------------------------------------------------


def run_download_job(
    library_root: str | os.PathLike[str],
    dataset_id: str,
    component_ids: Iterable[str] | str,
    *,
    home: str | os.PathLike[str] | None = None,
    job_id: str | None = None,
    job_file: str | os.PathLike[str] | None = None,
    opener_factory: Callable[[dict[str, Any]], Any] | None = None,
) -> dict[str, Any]:
    """Download one or more dataset components into new bundles.

    Parameters
    ----------
    library_root:
        Library root directory.  It may be registered or unregistered; the
        library id recorded in the job comes from ``.omics-library/library.yaml``
        (``""`` when the marker is absent).
    dataset_id:
        Exact dataset directory name under ``datasets/public`` or ``datasets/own``.
    component_ids:
        One or more component ids from ``components.tsv``.  Every requested
        component must have ``local_status`` of ``not_downloaded`` or ``unknown``,
        no recorded/remaining local bundle or directory, and at least one row in
        ``downloads.tsv``.
    home:
        Local data root used for ``<home>/download-jobs/<job_id>.json`` when
        ``job_file`` is omitted.  Defaults to :func:`omicsds.util.local_data_dir`.
    job_id, job_file:
        Optional explicit identity/storage.  Re-running with an existing job
        file (or the default job file of an existing ``job_id``) reuses its id
        and staging directory, resets the job to ``running`` and resumes from
        staged files/``.part`` data.  It must match the same dataset, library
        and component list.
    opener_factory:
        Optional test hook: called once with the resolved proxy-info dict and
        must return an opener with ``open(request, timeout=...)``.  When omitted
        a urllib opener using ``ProxyHandler(proxy_info["proxies"])`` is built.

    Notes
    -----
    Proxy settings are resolved once at the start of each job.  All files are
    first downloaded and validated in ``staging/downloads/<job_id>/files``; only
    after every requested component succeeds are bundles created and metadata
    updated.  A failure writes ``status="failed"``, ``resumable`` and a
    credential-free ``error`` to the job JSON, leaves formal metadata untouched,
    and raises :class:`DownloadError`.  On success the job JSON has
    ``status="done"`` and the returned mapping is that job document.  Its
    ``result`` contains ``dataset_id``, ``component_ids``, ``bundle_ids``
    (component -> bundle), ``files`` (list of component_id/path/size_bytes/
    sha256), ``bytes`` (total downloaded bytes) and ``local_dirs``
    (component -> common parent directory relative to the bundle's ``files/``).
    The job document also records its own storage path as ``job_file``.
    """
    lib_root = Path(library_root).expanduser().resolve()
    if not lib_root.is_dir():
        raise DownloadError(f"库根目录不存在或不是目录: {library_root}")
    did = _validate_dataset_id(dataset_id)
    _locate_dataset(lib_root, did)
    cids = _normalize_component_ids(component_ids)
    if job_id is not None:
        job_id = _validate_job_id(job_id)

    default_jobs_dir = local_data_dir(home) / "download-jobs"
    existing: dict[str, Any] | None = None
    candidate: Path | None = None
    if job_file is not None:
        candidate = Path(job_file).expanduser()
    elif job_id is not None:
        candidate = default_jobs_dir / f"{job_id}.json"
    if candidate is not None and candidate.exists():
        try:
            loaded = read_json(candidate, default=None)
        except Exception as exc:
            raise DownloadError(f"无法读取已有任务文件 {candidate}: {exc}") from exc
        if not isinstance(loaded, dict) or loaded.get("schema") != JOB_SCHEMA:
            raise DownloadError(f"已有任务文件格式不正确: {candidate}")
        existing = loaded
        ex_id = existing.get("id")
        if not isinstance(ex_id, str):
            raise DownloadError(f"已有任务文件缺少有效的 id: {candidate}")
        ex_id = _validate_job_id(ex_id)
        if job_id is not None and job_id != ex_id:
            raise DownloadError(f"job_id 与已有任务文件中的 id 不一致: {job_id} != {ex_id}")
        if existing.get("dataset_id") != did:
            raise DownloadError(
                f"已有任务文件属于其他数据集: {existing.get('dataset_id')!r} != {did!r}（{candidate}）"
            )
        ex_root = existing.get("library_root")
        if ex_root:
            try:
                same_root = Path(str(ex_root)).expanduser().resolve() == lib_root
            except OSError:
                same_root = False
            if not same_root:
                raise DownloadError(f"已有任务文件属于其他库: {ex_root}（{candidate}）")
        ex_cids = _normalize_component_ids(existing.get("component_ids"))
        if ex_cids != cids:
            raise DownloadError(f"已有任务文件的组件列表与本次请求不一致: {candidate}")
        job_id = ex_id
        created_at = existing.get("created_at") if isinstance(existing.get("created_at"), str) and existing.get("created_at") else now_iso()
    else:
        created_at = now_iso()
        if job_id is None:
            while True:
                stamp = time.strftime("%Y%m%d-%H%M%S", time.localtime())
                candidate_id = f"dl-{stamp}-{uuid.uuid4().hex[:8]}"
                if (default_jobs_dir / f"{candidate_id}.json").exists():
                    continue
                if _exists(lib_root / "staging" / "downloads" / candidate_id):
                    continue
                if candidate is not None and candidate.exists():
                    continue
                job_id = candidate_id
                break

    job_path = candidate if job_file is not None and candidate is not None else default_jobs_dir / f"{job_id}.json"
    job_root = lib_root / "staging" / "downloads" / job_id
    files_dir = job_root / "files"
    conflict = find_active_download_job(
        home,
        lib_root,
        did,
        component_ids=cids,
        exclude_job_id=job_id,
    )
    if conflict is not None:
        other_components = {str(item).strip() for item in (conflict.get("component_ids") or [])}
        overlapping = [cid for cid in cids if cid in other_components]
        raise DownloadError(
            f"组件 {', '.join(overlapping) or ', '.join(cids)} 已有进行中或已暂停的下载任务"
            f"（{conflict.get('id') or '未知任务'}，状态 {conflict.get('status') or '未知'}）；"
            "请先等待该任务完成，或暂停/取消后再继续"
        )
    started_at = now_iso()
    job: dict[str, Any] = {
        "schema": JOB_SCHEMA,
        "id": job_id,
        "job_file": str(job_path),
        "library_id": "",
        "library_root": str(lib_root),
        "dataset_id": did,
        "component_ids": list(cids),
        "status": "running",
        "created_at": created_at,
        "started_at": started_at,
        "updated_at": started_at,
        "finished_at": None,
        "error": None,
        "resumable": False,
        "proxy": {"mode": "auto", "source": "pending", "label": "正在解析代理设置"},
        "progress": _initial_progress(),
        "preflight": None,
        "warnings": [],
        "result": None,
        "refresh_status": "pending",
        "refresh_error": "",
        "refresh_updated_at": None,
    }
    store = _JobStore(job_path, job)
    stop_path = download_job_stop_file(job_path)

    def check_stop() -> None:
        mode = read_stop_request(stop_path)
        if mode:
            raise DownloadStopped(mode)

    # Check the active-job conflict and persist the first job record atomically
    # under the library lock, so two external CLIs cannot both pass the check
    # before either task file exists.
    with library_lock(lib_root):
        conflict_now = find_active_download_job(
            home,
            lib_root,
            did,
            component_ids=cids,
            exclude_job_id=job_id,
        )
        if conflict_now is not None:
            other_components = {str(item).strip() for item in (conflict_now.get("component_ids") or [])}
            overlapping = [cid for cid in cids if cid in other_components]
            raise DownloadError(
                f"组件 {', '.join(overlapping) or ', '.join(cids)} 已有进行中或已暂停的下载任务"
                f"（{conflict_now.get('id') or '未知任务'}，状态 {conflict_now.get('status') or '未知'}）；"
                "请先等待该任务完成，或暂停/取消后再继续"
            )
        try:
            store.save()
        except Exception as exc:
            raise DownloadError(f"无法写入任务状态文件 {job_path}: {exc}") from exc

    try:
        check_stop()
        ds_dir = _locate_dataset(lib_root, did)
        job["library_id"] = _read_library_id(lib_root)

        # Proxy is resolved once per job run (never cached from startup/previous run).
        proxy_info = resolve_proxy()
        job["proxy"] = {
            "mode": proxy_info["mode"],
            "source": proxy_info["source"],
            "label": proxy_info["label"],
        }
        store.save()
        check_stop()

        dataset_doc = _read_dataset_yaml(ds_dir / "dataset.yaml", did)
        header, component_records = _read_components_tsv(ds_dir / "components.tsv")
        by_id = {record["component_id"].strip(): record for record in component_records}
        unknown = [cid for cid in cids if cid not in by_id]
        if unknown:
            raise DownloadError("未知组件: " + ", ".join(unknown))
        for cid in cids:
            _check_component_downloadable(ds_dir, cid, by_id[cid])

        static_error: DownloadError | None = None
        static_rows: list[dict[str, Any]] = []
        try:
            static_rows = read_download_manifest(ds_dir)
        except DownloadError as exc:
            static_error = exc
        static_groups = group_downloads(static_rows) if static_rows else {}
        bulk_descs: dict[str, dict[str, Any] | None] = {}
        bulk_errors: dict[str, str] = {}
        for cid in cids:
            raw_bulk = (by_id[cid].get("bulk_source") or "").strip()
            if not raw_bulk:
                bulk_descs[cid] = None
                continue
            try:
                bulk_descs[cid] = validate_bulk_descriptor(json.loads(raw_bulk))
            except Exception as exc:
                bulk_descs[cid] = None
                bulk_errors[cid] = f"组件 {cid} 的 bulk_source 描述无效：{exc}"
        if static_error is not None:
            for cid in cids:
                if bulk_descs.get(cid) is not None:
                    continue
                if bulk_errors.get(cid):
                    if not static_groups.get(cid):
                        raise DownloadError(
                            bulk_errors[cid] + "；downloads.tsv 无法读取，不能作为静态兜底"
                        )
                    continue
                if not static_groups.get(cid):
                    raise static_error
            job["warnings"].append(
                _safe_text(f"downloads.tsv 无法读取（{static_error}）；本次仅使用运行时来源", 1000)
            )
        for cid in cids:
            if bulk_descs.get(cid) is not None or static_groups.get(cid):
                continue
            if bulk_errors.get(cid):
                raise DownloadError(
                    bulk_errors[cid] + "；downloads.tsv 中没有该组件的静态兜底清单"
                )
        missing_entries = [cid for cid in cids if not static_groups.get(cid) and bulk_descs.get(cid) is None and not bulk_errors.get(cid)]
        if missing_entries:
            raise DownloadError("以下组件在 downloads.tsv 中没有下载条目: " + ", ".join(missing_entries))

        opener = _make_opener(proxy_info, opener_factory)
        local_encff = _collect_local_encode_accessions(ds_dir, component_records)
        resolver_cache: dict[str, Any] = {}
        groups: dict[str, list[dict[str, Any]]] = {}
        acquisition_sources: dict[str, dict[str, str]] = {}
        for cid in cids:
            static_entries = list(static_groups.get(cid) or [])
            desc = bulk_descs.get(cid)
            if desc is not None:
                check_stop()
                job["progress"] = {
                    **_initial_progress(),
                    "phase": "resolving",
                    "phase_detail": f"正在解析 {cid} 的来源清单…",
                    "files_total": desc["expected_file_count"],
                    "bytes_total": desc["expected_bytes"],
                }
                store.save()
                try:
                    resolved = resolve_bulk_source(
                        desc,
                        cid,
                        opener=opener,
                        local_accessions=local_encff,
                        cache=resolver_cache,
                    )
                except BulkError as exc:
                    if static_entries:
                        message = f"组件 {cid} 运行时来源解析失败，已使用 downloads.tsv 静态清单兜底：{exc}"
                        job["warnings"].append(_safe_text(message, 1000))
                        groups[cid] = static_entries
                        acquisition_sources[cid] = {
                            "mode": "static_fallback",
                            "source": "downloads.tsv",
                            "label": "静态清单兜底",
                            "summary": "downloads.tsv",
                        }
                        continue
                    raise DownloadError(
                        f"组件 {cid} 运行时来源解析失败：{exc}；downloads.tsv 中没有该组件的静态兜底清单，已中止"
                    ) from exc
                groups[cid] = list(resolved["rows"])
                acquisition_sources[cid] = {
                    "mode": "runtime",
                    "source": resolved["source"],
                    "label": resolved["label"],
                    "summary": resolved["summary"],
                }
            else:
                if bulk_errors.get(cid) and static_entries:
                    job["warnings"].append(_safe_text(bulk_errors[cid] + "；已使用 downloads.tsv 静态清单兜底", 1000))
                groups[cid] = static_entries
                acquisition_sources[cid] = {
                    "mode": "static_fallback" if bulk_errors.get(cid) else "static",
                    "source": "downloads.tsv",
                    "label": "downloads.tsv 静态清单",
                    "summary": "downloads.tsv",
                }

        check_stop()
        tasks: list[_FileTask] = []
        for index, cid in enumerate(cids):
            comp_dir = files_dir / _staging_component_key(index, cid)
            if not groups.get(cid):
                raise DownloadError(f"组件 {cid} 没有可下载条目")
            for row in groups[cid]:
                if str(row.get("component_id") or "") != cid:
                    raise DownloadError(f"组件 {cid} 的下载清单包含其他组件条目")
                rel_path = _validate_download_path(row["path"], f"组件 {cid} 下载清单")
                url = _validate_download_url(row["url"], f"组件 {cid} 下载清单")
                tasks.append(_FileTask(
                    component_id=cid,
                    path=rel_path,
                    url=url,
                    expected_size=row["size_bytes"],
                    expected_sha256=row["sha256"],
                    target=comp_dir.joinpath(*rel_path.split("/")),
                ))
        files_total = len(tasks)
        bytes_total_known = sum(task.expected_size or 0 for task in tasks)
        all_sizes_known = all(task.expected_size is not None for task in tasks)
        try:
            disk = shutil.disk_usage(lib_root)
            free_bytes = int(disk.free)
        except OSError as exc:
            raise DownloadError(f"无法检查目标磁盘剩余空间：{exc}") from exc
        if bytes_total_known > free_bytes:
            required_text = (
                f"需要 {bytes_total_known} 字节" if all_sizes_known
                else f"已知需要至少 {bytes_total_known} 字节"
            )
            raise DownloadError(
                f"目标磁盘空间不足：{required_text}（约 {_human_bytes(bytes_total_known)}），"
                f"可用 {free_bytes} 字节（约 {_human_bytes(free_bytes)}）；已中止，未写入数据"
            )
        job["preflight"] = {
            "required_bytes": bytes_total_known,
            "free_bytes": free_bytes,
            "all_sizes_known": all_sizes_known,
        }
        job["progress"] = {
            "files_total": files_total,
            "files_done": 0,
            "bytes_total": bytes_total_known,
            "bytes_done": 0,
            "current_file": None,
            "current_bytes": 0,
            "current_total": None,
            "percent": 0.0,
            "phase": "downloading",
            "phase_detail": "",
        }
        store.save()

        os.makedirs(long_path(files_dir), exist_ok=True)

        completed_bytes = 0
        last_save = time.monotonic()

        def save_progress(*, force: bool = False) -> None:
            nonlocal last_save
            now_mono = time.monotonic()
            if force or (now_mono - last_save) >= PROGRESS_SAVE_INTERVAL:
                store.save()
                last_save = time.monotonic()

        for task in tasks:
            check_stop()
            job["progress"]["current_file"] = f"{task.component_id}/{task.path}"
            job["progress"]["current_bytes"] = 0
            job["progress"]["current_total"] = task.expected_size
            job["progress"]["bytes_done"] = completed_bytes
            job["progress"]["percent"] = _compute_percent(
                all_sizes_known, bytes_total_known, files_total, job["progress"]["files_done"], completed_bytes
            )
            job["progress"]["phase_detail"] = "正在连接来源并等待响应…"
            save_progress(force=True)

            def on_file_progress(current: int, total: int | None) -> None:
                job["progress"]["phase_detail"] = ""
                job["progress"]["current_bytes"] = current
                job["progress"]["current_total"] = total
                job["progress"]["bytes_done"] = completed_bytes + current
                job["progress"]["percent"] = _compute_percent(
                    all_sizes_known,
                    bytes_total_known,
                    files_total,
                    job["progress"]["files_done"],
                    completed_bytes + current,
                )
                save_progress()

            def on_connect_retry(next_attempt: int, total_attempts: int) -> None:
                job["progress"]["phase_detail"] = f"连接中断，正在重试连接（{next_attempt}/{total_attempts}）…"
                try:
                    save_progress(force=True)
                except Exception:
                    pass

            # Both runtime and static downloads resume from the retained .part
            # with Range retries. Only consecutive attempts that add no new
            # bytes consume the retry budget; a flaky link that keeps moving
            # forward receives a fresh budget after every successful resume.
            no_progress_failures = 0
            while True:
                check_stop()
                attempt_start_bytes = int(job["progress"].get("current_bytes") or 0)
                try:
                    size, digest = _fetch_one(
                        opener,
                        url=task.url,
                        target=task.target,
                        expected_size=task.expected_size,
                        expected_sha256=task.expected_sha256,
                        on_progress=on_file_progress,
                        on_connect_retry=on_connect_retry,
                        check_stop=check_stop,
                    )
                    break
                except DownloadError as exc:
                    if not getattr(exc, "resumable", False):
                        raise
                    current_bytes = int(job["progress"].get("current_bytes") or 0)
                    made_progress = current_bytes > attempt_start_bytes
                    if made_progress:
                        no_progress_failures = 0
                        delay = DOWNLOAD_RETRY_BASE_DELAY
                        detail = "下载中断，进度已保留，即将从断点续传重试…"
                    else:
                        no_progress_failures += 1
                        if no_progress_failures > DOWNLOAD_RETRY_MAX_NO_PROGRESS:
                            raise
                        delay = min(
                            DOWNLOAD_RETRY_BASE_DELAY * (2 ** (no_progress_failures - 1)),
                            DOWNLOAD_RETRY_MAX_DELAY,
                        )
                        detail = (
                            f"下载中断，{delay:g} 秒后从断点续传重试"
                            f"（连续无新数据 {no_progress_failures}/{DOWNLOAD_RETRY_MAX_NO_PROGRESS}）…"
                        )
                    job["progress"]["phase_detail"] = detail
                    try:
                        save_progress(force=True)
                    except Exception:
                        pass
                    if delay > 0:
                        _sleep_with_stop(delay, check_stop)
            task.actual_size = size
            task.actual_sha256 = digest
            job["progress"]["phase_detail"] = ""
            completed_bytes += size
            job["progress"]["files_done"] += 1
            job["progress"]["bytes_done"] = completed_bytes
            job["progress"]["current_file"] = None
            job["progress"]["current_bytes"] = 0
            job["progress"]["current_total"] = None
            job["progress"]["percent"] = _compute_percent(
                all_sizes_known, bytes_total_known, files_total, job["progress"]["files_done"], completed_bytes
            )
            save_progress(force=True)

        check_stop()
        job["progress"]["phase"] = "committing"
        job["progress"]["phase_detail"] = "正在写入数据集元数据（最后一步，请稍候）…"
        store.save()
        with _defer_termination():
            result = _commit_bundles(
                lib_root=lib_root,
                ds_dir=ds_dir,
                dataset_id=did,
                component_ids=cids,
                tasks=tasks,
                header=header,
                component_records=component_records,
                dataset_doc=dataset_doc,
                job_id=job_id,
                acquisition_sources=acquisition_sources,
            )
        result["sources"] = acquisition_sources
        cleanup_warning: str | None = None
        try:
            remove_tree(job_root)
        except OSError as exc:
            cleanup_warning = _safe_text(str(exc), 300)
        if cleanup_warning:
            result["cleanup_warning"] = cleanup_warning
        total_actual = completed_bytes
        job["progress"].update({
            "files_total": files_total,
            "files_done": files_total,
            "bytes_total": total_actual,
            "bytes_done": total_actual,
            "current_file": None,
            "current_bytes": 0,
            "current_total": None,
            "percent": 100.0,
            "phase": "done",
            "phase_detail": "",
        })
        job["status"] = "done"
        job["error"] = None
        job["resumable"] = False
        job["finished_at"] = now_iso()
        job["result"] = result
        store.save()
        return job
    except DownloadStopped as stopped:
        if stopped.mode == "pause":
            job["status"] = "paused"
            job["resumable"] = True
            job["error"] = None
            job["finished_at"] = now_iso()
            job["refresh_status"] = "pending"
            job["refresh_error"] = ""
            job["progress"]["phase_detail"] = "已暂停，可稍后继续"
            try:
                store.save()
            except Exception:
                pass
        # For cancel the job stays non-terminal; the Host finalizes cleanup and
        # removes the task record after the worker exits.
        raise
    except Exception as exc:
        err = exc if isinstance(exc, DownloadError) else _fail(
            f"下载任务失败: {_safe_text(str(exc), 500) or exc.__class__.__name__}", resumable=False
        )
        hint = bool(getattr(err, "resumable", False))
        resumable = hint and _staging_has_bytes(files_dir)
        job["status"] = "failed"
        job["resumable"] = resumable
        job["error"] = _safe_text(str(err), 2000)
        job["finished_at"] = now_iso()
        job["result"] = None
        try:
            store.save()
        except Exception as save_exc:
            raise DownloadError(f"{job['error']}；同时无法写入失败状态到 {job_path}: {save_exc}") from exc
        if getattr(err, "discard_staging", False):
            try:
                if job_root.exists():
                    remove_tree(job_root)
            except OSError:
                pass
        raise _fail(job["error"], resumable=resumable) from exc
