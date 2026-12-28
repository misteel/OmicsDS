# -*- coding: utf-8 -*-
"""Register a component's manually/agent-downloaded files into a new bundle.

The one-click downloader handles supported PRIDE/ENCODE/GDC/GEO/CATlas runtime
sources and static ``downloads.tsv`` entries.  Very large SRA/ENA raw-read
collections stay outside one-click download; after a user or Agent downloads
them from the official source page, this module ingests the local file/folder
into the library safely:

* copies source files sequentially into a temporary staging directory;
* computes each file's size and SHA-256 while copying;
* commits one new ``ing-*`` bundle with ``manifest.tsv`` / ``bundle.yaml``;
* updates ``components.tsv``, ``dataset.yaml``, README and
  ``component_files.tsv`` atomically.

The source path is only read; it is never modified or deleted.
"""
from __future__ import annotations

import hashlib
import os
import shutil
import time
import uuid
from pathlib import Path
from typing import Any

from .downloads import (
    DownloadError,
    _FileTask,
    _check_component_downloadable,
    _commit_bundles,
    _human_bytes,
    _locate_dataset,
    _read_components_tsv,
    _read_dataset_yaml,
    _validate_download_path,
    ACTIVE_DOWNLOAD_STATUSES,
    find_active_download_job,
)
from .util import is_link_like, long_path, remove_tree

INGEST_CHUNK_SIZE = 4 * 1024 * 1024


class IngestError(Exception):
    """User-facing error raised when local downloaded files cannot be registered."""


def _collect_source_items(source: Path) -> list[tuple[str, Path, int]]:
    if is_link_like(source):
        raise IngestError(f"来源路径是符号链接或联接点（junction），拒绝录入：{source}")
    if source.is_file():
        try:
            size = source.stat().st_size
        except OSError as exc:
            raise IngestError(f"无法读取来源文件：{source}: {exc}") from exc
        return [(source.name, source, int(size))]
    if not source.is_dir():
        raise IngestError(f"来源路径不是文件或文件夹：{source}")
    items: list[tuple[str, Path, int]] = []
    try:
        stack: list[tuple[Path, str]] = [(source, "")]
        while stack:
            current, prefix = stack.pop()
            with os.scandir(long_path(current)) as it:
                entries = sorted(list(it), key=lambda entry: entry.name)
            for entry in entries:
                full = Path(entry.path)
                rel = f"{prefix}{entry.name}"
                if is_link_like(full):
                    raise IngestError(
                        f"来源文件夹包含符号链接、联接点或重解析点（junction），拒绝录入：{rel}"
                    )
                if entry.is_dir(follow_symlinks=False):
                    stack.append((full, rel + "/"))
                elif entry.is_file(follow_symlinks=False):
                    try:
                        size = int(entry.stat(follow_symlinks=False).st_size)
                    except OSError:
                        try:
                            size = int(os.path.getsize(long_path(full)))
                        except OSError as exc:
                            raise IngestError(f"无法读取来源文件大小：{rel}: {exc}") from exc
                    items.append((rel, full, size))
                else:
                    raise IngestError(
                        f"来源文件夹包含不支持的条目类型（符号链接或联接点等），拒绝录入：{rel}"
                    )
    except OSError as exc:
        raise IngestError(f"无法遍历来源文件夹：{source}: {exc}") from exc
    if not items:
        raise IngestError(f"来源文件夹为空：{source}")
    items.sort(key=lambda item: (item[0].casefold(), item[0]))
    return items


def _active_job_for_component(
    home: str | os.PathLike[str] | None,
    lib_root: Path,
    dataset_id: str,
    component_id: str,
) -> str | None:
    job = find_active_download_job(
        home,
        lib_root,
        dataset_id,
        component_ids=[component_id],
        statuses=ACTIVE_DOWNLOAD_STATUSES | {"failed"},
    )
    if job is None:
        return None
    return str(job.get("id") or "未知任务")


def ingest_downloaded_component(
    library_root: str | os.PathLike[str],
    dataset_id: str,
    component_id: str,
    source: str | os.PathLike[str],
    *,
    home: str | os.PathLike[str] | None = None,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Copy one locally downloaded file/folder into a new bundle and register it.

    ``library_root``/``dataset_id``/``component_id`` must identify a known
    component that is currently ``not_downloaded`` or ``unknown`` and has no
    local bundle/directory remnants.  ``source`` is a single file or a folder;
    a folder's internal relative layout is preserved under
    ``<component_id>/`` inside the new bundle.  Existing source files remain
    untouched.
    """
    lib_root = Path(library_root).expanduser().resolve()
    if not lib_root.is_dir():
        raise IngestError(f"库根目录不存在或不是目录：{library_root}")
    did = str(dataset_id or "").strip()
    cid = str(component_id or "").strip()
    if not cid or any(ch in cid for ch in "/\\:") or any(ord(ch) < 32 for ch in cid):
        raise IngestError("组件 ID 不合法")
    try:
        ds_dir = _locate_dataset(lib_root, did)
        dataset_doc = _read_dataset_yaml(ds_dir / "dataset.yaml", did)
        header, component_records = _read_components_tsv(ds_dir / "components.tsv")
    except DownloadError as exc:
        raise IngestError(str(exc)) from exc
    by_id = {record["component_id"].strip(): record for record in component_records}
    if cid not in by_id:
        raise IngestError(f"未知组件: {cid}")
    try:
        _check_component_downloadable(ds_dir, cid, by_id[cid])
    except DownloadError as exc:
        raise IngestError(str(exc)) from exc
    active_job = _active_job_for_component(home, lib_root, did, cid)
    if active_job:
        raise IngestError(
            f"组件 {cid} 存在未完成的下载任务（{active_job}）；请先完成、取消或移除该任务后再录入"
        )
    source_path = Path(source).expanduser()
    if is_link_like(source_path):
        raise IngestError(f"来源路径是符号链接或联接点（junction），拒绝录入：{source_path}")
    try:
        resolved_source = source_path.resolve(strict=True)
    except OSError as exc:
        raise IngestError(f"来源路径不存在或无法访问：{source}") from exc
    items = _collect_source_items(resolved_source)

    seen: set[str] = set()
    for rel, _path, _size in items:
        full_path = f"{cid}/{rel}"
        try:
            validated = _validate_download_path(full_path, "ingest")
        except DownloadError as exc:
            raise IngestError(str(exc)) from exc
        key = validated.casefold()
        if key in seen:
            raise IngestError(f"来源包含大小写不敏感的重复路径：{rel}")
        seen.add(key)
    plan = [(cid, rel, path, size) for rel, path, size in items]
    total_bytes = sum(size for _cid, _rel, _path, size in plan)

    try:
        free_bytes = int(shutil.disk_usage(lib_root).free)
    except OSError as exc:
        raise IngestError(f"无法检查目标磁盘剩余空间：{exc}") from exc
    if total_bytes > free_bytes:
        raise IngestError(
            f"目标磁盘空间不足：需要 {total_bytes} 字节（约 {_human_bytes(total_bytes)}），"
            f"可用 {free_bytes} 字节（约 {_human_bytes(free_bytes)}）；已中止，未复制文件"
        )
    if dry_run:
        return {
            "dataset_id": did,
            "component_id": cid,
            "source": str(resolved_source),
            "dry_run": True,
            "files_count": len(plan),
            "bytes": total_bytes,
            "free_bytes": free_bytes,
            "source_preserved": True,
        }

    job_id = f"ingest-{time.strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:8]}"
    staging_root = lib_root / "staging" / "downloads" / job_id
    files_dir = staging_root / "files"
    tasks: list[_FileTask] = []
    try:
        for rel_cid, rel, source_file, size in plan:
            rel_path = f"{rel_cid}/{rel}"
            target = files_dir.joinpath(*rel_path.split("/"))
            os.makedirs(long_path(target.parent), exist_ok=True)
            digest = hashlib.sha256()
            copied = 0
            try:
                with open(long_path(source_file), "rb") as fin, open(long_path(target), "wb") as fout:
                    while True:
                        chunk = fin.read(INGEST_CHUNK_SIZE)
                        if not chunk:
                            break
                        fout.write(chunk)
                        digest.update(chunk)
                        copied += len(chunk)
            except OSError as exc:
                raise IngestError(f"复制来源文件失败：{source_file}: {exc}") from exc
            if copied != size:
                raise IngestError(
                    f"来源文件在复制过程中发生变化：{rel}（预计 {size} 字节，实际 {copied} 字节）"
                )
            sha256 = digest.hexdigest()
            tasks.append(_FileTask(
                component_id=cid,
                path=rel_path,
                url="local_ingest",
                expected_size=size,
                expected_sha256=sha256,
                target=target,
                actual_size=copied,
                actual_sha256=sha256,
            ))
        try:
            committed = _commit_bundles(
                lib_root=lib_root,
                ds_dir=ds_dir,
                dataset_id=did,
                component_ids=[cid],
                tasks=tasks,
                header=header,
                component_records=component_records,
                dataset_doc=dataset_doc,
                job_id=job_id,
                acquisition_sources={
                    cid: {
                        "mode": "local_ingest",
                        "source": "local_ingest",
                        "label": "本地下载文件录入",
                        "summary": "手动或 Agent 协助下载后的本地文件",
                    }
                },
                bundle_prefix="ing-",
            )
        except DownloadError as exc:
            raise IngestError(str(exc)) from exc
        warning: str | None = None
        try:
            if staging_root.exists():
                remove_tree(staging_root)
        except OSError as exc:
            warning = str(exc)[:300]
        return {
            "dataset_id": did,
            "component_id": cid,
            "source": str(resolved_source),
            "dry_run": False,
            "bundle_id": committed["bundle_ids"][cid],
            "local_dir": committed["local_dirs"][cid],
            "files_count": len(committed["files"]),
            "bytes": committed["bytes"],
            "free_bytes": free_bytes,
            "files": committed["files"],
            "source_preserved": True,
            "warnings": [f"清理临时目录失败：{warning}"] if warning else [],
        }
    except Exception:
        try:
            if staging_root.exists():
                remove_tree(staging_root)
        except OSError:
            pass
        raise
