# -*- coding: utf-8 -*-
"""Command-line interface for omicsds (MVP)."""

from __future__ import annotations

import argparse
import csv
import json
import os
import sys
from pathlib import Path
from typing import Any

from . import __version__
from .assets import add_derived_asset
from .bulk import BulkError, validate_bulk_descriptor
from .catalog import (
    remove_cached_library,
    rebuild_indexes_from_cache,
    refresh_catalog,
    resolve_dataset,
    search_datasets,
    sync_cached_dataset_edit,
    sync_cached_library_entry,
    sync_cached_library_name,
)
from .edit import DatasetEditError, update_dataset_metadata
from .downloads import (
    DownloadError,
    DownloadStopped,
    group_downloads,
    read_download_manifest,
    record_download_refresh,
    run_download_job,
)
from .ingest import IngestError, ingest_downloaded_component
from .library import (
    LibraryError,
    create_library,
    delete_library,
    inspect_library,
    probe_library,
    register_library,
    rename_library,
    unregister_library,
)
from .migrate import MigrationError, build_migration_plan, write_plan
from .project import ProjectAuditError, audit_project, write_project_audit
from .registry import load_registry
from .removal import (
    RemovalError,
    delete_component_content,
    delete_dataset,
    list_trash,
    preview_content_delete,
    preview_dataset_delete,
    purge_trash,
    restore_dataset,
)
from .transfer import TransferError, apply_migration, verify_library
from .util import local_data_dir, resolve_path


def _print_json(obj: Any) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False, indent=2) + "\n")


def _warn(messages: list[str]) -> None:
    for m in messages:
        sys.stderr.write(f"提示: {m}\n")


def _cmd_library(args: argparse.Namespace) -> int:
    sub = args.library_command
    home = args.home
    if sub == "create":
        result = create_library(args.path, args.name, library_id=args.id, home=home)
        # An empty library already has its INDEX.xlsx; only patch the cache.
        cat = sync_cached_library_entry(result["library"], home=home)
        if args.json:
            _print_json(result)
        else:
            lib = result["library"]
            print(f"已创建库：{lib['name']}")
            print(f"  ID：{lib['id']}")
            print(f"  路径：{lib['path']}")
            print("已初始化目录、README.md、INDEX.xlsx，并登记到本机库注册表。")
        _warn(cat.get("warnings", []))
        return 0
    if sub == "register":
        result = register_library(args.path, home=home)
        requested_name = str(getattr(args, "name", "") or "").strip()
        if requested_name and requested_name != str(result["library"].get("name") or "").strip():
            renamed = rename_library(result["library"]["id"], requested_name, home=home)
            result["library"]["name"] = renamed["library"]["name"]
            result["renamed"] = bool(renamed.get("renamed"))
        if getattr(args, "defer_refresh", False):
            # Plugin returns immediately and runs the initial dataset scan in
            # the background; the cache entry makes the library visible now.
            cat = sync_cached_library_entry(result["library"], home=home)
        else:
            cat = refresh_catalog(home, update_registry=False)
        if args.json:
            _print_json(result)
        else:
            lib = result["library"]
            print(f"已登记已有库：{lib['name']} ({lib['id']})")
            print(f"  路径：{lib['path']}")
        _warn(cat.get("warnings", []))
        return 0
    if sub == "inspect":
        result = inspect_library(args.path)
        if args.json:
            _print_json(result)
        elif result.get("is_library"):
            marker = result.get("marker") or {}
            print(f"已有的组学库：{marker.get('name') or marker.get('id') or '未命名'} ({marker.get('id') or '—'})")
            print(f"  路径：{result.get('path')}")
        else:
            print(f"该路径不是有效的组学库：{result.get('path')}（{result.get('reason') or '未找到库标记'}）")
        return 0
    if sub == "rename":
        result = rename_library(args.id, args.name, home=home)
        # Interactive rename must stay fast: only patch display names in the
        # cached catalog instead of scanning every dataset / rebuilding INDEX.
        cat = sync_cached_library_name(result["library"]["id"], result["library"]["name"], home=home)
        if args.json:
            _print_json(result)
        else:
            lib = result["library"]
            if result.get("renamed"):
                print(f"已修改库显示名称：{result.get('previous_name', '')} → {lib['name']}")
            else:
                print(f"库显示名称未变化：{lib['name']}")
            print(f"  库 ID：{lib['id']}")
            print(f"  路径（未改动）：{lib['path']}")
        if cat is not None:
            _warn(cat.get("warnings", []))
        return 0
    if sub == "unregister":
        result = unregister_library(args.id, home=home)
        cat = remove_cached_library(result["library"]["id"], home=home)
        if args.json:
            _print_json(result)
        else:
            lib = result["library"]
            print(f"已删除库在插件中的注册：{lib['name']} ({lib['id']})")
            print(f"  原路径（未改动）：{lib['path']}")
            print("库目录、库内数据与索引文件均未删除；之后仍可重新登记该库。")
        if cat is not None:
            _warn(cat.get("warnings", []))
        return 0
    if sub == "delete":
        dry_run = bool(getattr(args, "dry_run", False))
        if not dry_run and not bool(getattr(args, "yes", False)):
            raise LibraryError("完全删除库必须同时提供 --confirm-name 与 --yes；可先用 --dry-run 预览")
        result = delete_library(
            args.id,
            confirm_name=str(getattr(args, "confirm_name", "") or ""),
            dry_run=dry_run,
            home=home,
        )
        cat = None
        cache_warning = ""
        if not result.get("dry_run"):
            try:
                cat = remove_cached_library(result["library"]["id"], home=home)
            except Exception as exc:
                cache_warning = f"目录缓存清理失败，将在下次刷新时修正：{exc}"
        if args.json:
            _print_json(result)
        else:
            lib = result["library"]
            if result.get("dry_run"):
                print(f"将完全删除库：{lib['name']} ({lib['id']})")
                print(f"  路径：{lib['path']}")
                print("预览通过，未删除任何文件。确认后需提供 --confirm-name 与 --yes。")
            else:
                print(f"已完全删除库：{lib['name']} ({lib['id']})")
                print(f"  已删除路径：{lib['path']}")
                print("库目录、全部数据与库标记已永久删除，并从本机注册表移除；无法恢复。")
        if cache_warning:
            _warn([cache_warning])
        elif cat is not None:
            _warn(cat.get("warnings", []))
        return 0
    if sub == "list" or sub == "status":
        cat = refresh_catalog(home, write_indexes=False, update_registry=False)
        if args.json:
            _print_json({"libraries": cat.get("libraries", []), "datasets": len(cat.get("datasets", [])), "warnings": cat.get("warnings", [])})
            return 0
        print("库列表" if sub == "list" else "库状态")
        if not cat.get("libraries"):
            print("  （尚无已登记的库。使用 'omicsds library create --path <目录> --name <名称>' 新建。）")
        for lib in cat.get("libraries", []):
            status = "在线" if lib.get("online") else "离线"
            extra = ""
            if not lib.get("online"):
                if lib.get("cached"):
                    extra = "（显示缓存元数据）"
                if lib.get("error"):
                    extra += f" — {lib['error']}"
            n_ds = sum(1 for d in cat.get("datasets", []) if d.get("library_id") == lib.get("id"))
            print(f"- {lib['id']} | {lib['name']} | {status}{extra} | {n_ds} 个数据集 | {lib.get('path','')}")
        _warn(cat.get("warnings", []))
        return 0
    raise LibraryError(f"unknown library subcommand: {sub}")


def _print_dataset_table(rows: list[dict]) -> None:
    if not rows:
        print("未找到匹配的数据集。")
        return
    print(f"共 {len(rows)} 条结果：")
    print(f"{'数据集 ID':<28} {'标题':<34} {'来源':<8} {'本地状态':<12} {'库':<20}")
    for d in rows:
        title = d.get("title", "")
        if len(title) > 32:
            title = title[:31] + "…"
        lib = d.get("library_name", "")
        if not d.get("library_online"):
            lib = "离线:" + lib
        if len(lib) > 18:
            lib = lib[:17] + "…"
        print(f"{d.get('dataset_id',''):<28} {title:<34} {d.get('origin',''):<8} {d.get('local_state',''):<12} {lib:<20}")


def _cmd_search(args: argparse.Namespace) -> int:
    cat = refresh_catalog(args.home, write_indexes=False, update_registry=False)
    rows = search_datasets(cat, args.query or "", library=args.library, origin=args.origin, assay=args.assay, state=args.state, include_offline=not args.online_only)
    if args.json:
        _print_json(rows)
    else:
        _print_dataset_table(rows)
        if cat.get("duplicates"):
            for g in cat["duplicates"]:
                if any((d.get("dataset_id") in g.get("dataset_ids", [])) for d in rows):
                    libs = ", ".join(f"{l.get('name')}({'在线' if l.get('online') else '离线'})" for l in g.get("libraries", []))
                    print(f"⚠ 重复数据集提示：{g.get('dataset_ids')} 同时存在于 {libs}")
    return 0


def _format_study(study: dict) -> list[str]:
    if not study:
        return []
    out = []
    if study.get("title"):
        out.append(f"  论文标题：{study['title']}")
    authors = study.get("authors") or study.get("first_author")
    if authors:
        out.append(f"  作者：{', '.join(map(str, authors)) if isinstance(authors, list) else authors}")
    meta = []
    for k, label in (("year", "年份"), ("journal", "期刊"), ("doi", "DOI"), ("pmid", "PMID"), ("url", "链接")):
        if study.get(k):
            meta.append(f"{label}: {study[k]}")
    if meta:
        out.append("  " + "; ".join(meta))
    return out


def _print_dataset_card(d: dict) -> None:
    print(f"\n{d.get('dataset_id')} — {d.get('title')}")
    print(f"  来源类型：{d.get('origin')}" + (f" / {d.get('source_type')}" if d.get("source_type") else "") + f"；来源：{d.get('source') or '—'}")
    ids = d.get("accession") or ", ".join(d.get("external_ids") or []) or "—"
    print(f"  Accession / 外部 ID：{ids}")
    print(f"  Assay：{d.get('assay') or '—'}；物种：{d.get('species') or '—'}；标签：{', '.join(d.get('tags') or []) or '—'}")
    state = "在线" if d.get("library_online") else "离线（显示缓存元数据）"
    print(f"  所在库：{d.get('library_name')} [{state}]；本地状态：{d.get('local_state')}；大小：{d.get('size_gib') or '—'} GiB")
    print(f"  相对路径：{d.get('relative_path')}")
    if d.get("summary"):
        print(f"  摘要：{d['summary']}")
    for line in _format_study(d.get("study") or {}):
        print(line)
    comps = d.get("components") or []
    print(f"\n  作者/来源组件（{len(comps)} 项）：")
    if not comps:
        print("    （无组件清单）")
    for c in comps:
        status = c.get("local_status") or "unknown"
        extra = f"；bundle={c['bundle_id']}" if c.get("bundle_id") else ""
        size = f"；{c['local_size_gib']} GiB" if c.get("local_size_gib") not in ("", None) else ""
        print(f"    - {c.get('component_id','')} | {c.get('name','')} | {c.get('type','')} | 本地: {status}{extra}{size}")
        if c.get("purpose"):
            print(f"      用途：{c['purpose']}")
    assets = d.get("derived_assets") or []
    if assets:
        print(f"\n  可复用资产（{len(assets)} 项）：")
        for a in assets:
            print(f"    - {a.get('asset_id')} | {a.get('title')} | {a.get('status') or '—'} | {a.get('description') or ''}")


def _cmd_show(args: argparse.Namespace) -> int:
    cat = refresh_catalog(args.home, write_indexes=False, update_registry=False)
    matches = resolve_dataset(cat, args.dataset)
    if not matches:
        sys.stderr.write(f"错误: 未找到数据集：{args.dataset}\n")
        return 1
    if args.json:
        _print_json(matches if len(matches) != 1 else matches[0])
        return 0
    if len(matches) > 1:
        print(f"⚠ 该标识在 {len(matches)} 个位置匹配到多条记录（可能跨库重复），全部列出：")
    for d in matches:
        _print_dataset_card(d)
    return 0


def _cmd_edit(args: argparse.Namespace) -> int:
    changes = {}
    for attr, key in (
        ("title", "title"), ("data_type", "data_type"), ("assay", "assay"),
        ("species", "species"), ("tags", "tags"), ("summary_short", "summary_short"),
        ("summary", "summary"),
    ):
        value = getattr(args, attr, None)
        if value is not None:
            changes[key] = value
    if not changes:
        raise DatasetEditError("没有提供要修改的字段")
    result = update_dataset_metadata(args.library, args.dataset, changes)
    if getattr(args, "defer_index", False):
        cat = sync_cached_dataset_edit(args.library, args.dataset, result["dataset"], home=args.home)
    else:
        cat = refresh_catalog(args.home)
    if args.json:
        _print_json(result)
    else:
        print(f"已更新数据集：{result['dataset_id']}")
        print(f"  更新字段：{', '.join(result['updated_fields'])}")
        print(f"  更新时间：{result['updated_at']}")
    if cat is not None:
        _warn(cat.get("warnings", []))
    return 0


def _cmd_refresh(args: argparse.Namespace) -> int:
    if getattr(args, "index_only", False):
        cat = rebuild_indexes_from_cache(args.home, library_id=getattr(args, "library_id", None))
    else:
        cat = refresh_catalog(args.home, write_indexes=True)
    if args.json:
        _print_json({"generated_at": cat.get("generated_at"), "libraries": cat.get("libraries", []), "datasets": len(cat.get("datasets", [])), "assets": len(cat.get("assets", [])), "warnings": cat.get("warnings", [])})
    else:
        online = sum(1 for l in cat.get("libraries", []) if l.get("online"))
        print(f"已刷新索引：{online}/{len(cat.get('libraries', []))} 个库在线；数据集 {len(cat.get('datasets', []))} 条；资产 {len(cat.get('assets', []))} 条。")
        for lib in cat.get("libraries", []):
            print(f"  - {lib.get('name')} ({lib.get('id')}): {'在线' if lib.get('online') else '离线/缓存'}")
    _warn(cat.get("warnings", []))
    return 0


def _find_dataset_dir(library_root: Path, dataset_id: str) -> Path:
    ident = str(dataset_id or "").strip()
    if not ident or ident in {".", ".."} or any(sep in ident for sep in ("/", "\\")):
        raise DownloadError("数据集 ID 不合法")
    for origin in ("public", "own"):
        candidate = library_root / "datasets" / origin / ident
        if candidate.is_dir():
            return candidate
    raise DownloadError(f"在库中找不到数据集：{ident}")


def _refresh_after_action(home: str | None, warnings: list[str]) -> bool:
    try:
        cat = refresh_catalog(home)
    except Exception as exc:  # the destructive action already succeeded; keep its result visible
        warnings.append(f"操作已完成，但刷新目录缓存或索引失败：{exc}")
        return False
    warnings.extend(cat.get("warnings", []))
    return True


def _cmd_download(args: argparse.Namespace) -> int:
    library_root = resolve_path(args.library)
    if not library_root.is_dir():
        raise DownloadError(f"库目录不存在：{library_root}")
    job_file = resolve_path(args.job_file) if getattr(args, "job_file", None) else None
    job_meta: dict[str, Any] | None = None
    job_id: str | None = None
    if job_file is not None:
        if not job_file.exists():
            raise DownloadError(f"下载任务文件不存在：{job_file}")
        try:
            loaded = json.loads(job_file.read_text(encoding="utf-8"))
        except Exception as exc:
            raise DownloadError(f"无法读取下载任务文件：{exc}") from exc
        if not isinstance(loaded, dict):
            raise DownloadError("下载任务文件不是 JSON 对象")
        job_meta = loaded
        if str(job_meta.get("dataset_id") or "") != args.dataset:
            raise DownloadError("下载任务文件与数据集不匹配")
        if resolve_path(job_meta.get("library_root") or "") != library_root:
            raise DownloadError("下载任务文件与库路径不匹配")
        job_id = str(job_meta.get("id") or "").strip() or None
        component_ids = [str(x).strip() for x in (job_meta.get("component_ids") or []) if str(x).strip()]
        if not component_ids:
            raise DownloadError("下载任务文件没有要下载的内容")
    else:
        component_ids = [str(x).strip() for x in (getattr(args, "component", None) or []) if str(x).strip()]
        if getattr(args, "all", False):
            ds_dir = _find_dataset_dir(library_root, args.dataset)
            downloads = read_download_manifest(ds_dir)
            manifest_ids = list(group_downloads(downloads).keys())
            statuses: dict[str, str] = {}
            bulk_ids: list[str] = []
            components_path = ds_dir / "components.tsv"
            if components_path.exists():
                with open(components_path, "r", encoding="utf-8-sig", newline="") as fh:
                    for row in csv.DictReader(fh, delimiter="\t"):
                        cid = (row.get("component_id") or "").strip()
                        if cid:
                            statuses[cid] = (row.get("local_status") or "unknown").strip() or "unknown"
                            raw_bulk = (row.get("bulk_source") or "").strip()
                            if raw_bulk:
                                try:
                                    validate_bulk_descriptor(json.loads(raw_bulk))
                                except (BulkError, ValueError, TypeError):
                                    pass
                                else:
                                    bulk_ids.append(cid)
            selected = [
                cid for cid in dict.fromkeys(manifest_ids + bulk_ids)
                if statuses.get(cid) in {"not_downloaded", "unknown"}
            ]
            component_ids = list(dict.fromkeys(component_ids + selected))
        component_ids = list(dict.fromkeys(component_ids))
        if not component_ids:
            raise DownloadError("没有可下载的内容；请使用 --component 指定内容，或使用 --all 选择所有可下载内容")

    try:
        job = run_download_job(
            library_root, args.dataset, component_ids,
            home=args.home, job_id=job_id, job_file=job_file if job_meta is not None else None,
        )
    except DownloadStopped:
        # Pause/cancel are finalized by the Host from the stop request file;
        # a stopped worker must not run a follow-up catalog refresh.
        return 0
    refresh_warnings: list[str] = []
    refresh_ok = _refresh_after_action(args.home, refresh_warnings)
    job_path = job.get("job_file") if isinstance(job.get("job_file"), str) and job.get("job_file") else None
    if not job_path and job_file is not None:
        job_path = str(job_file)
    if job_path:
        try:
            refreshed_job = record_download_refresh(
                job_path,
                refresh_ok,
                refresh_warnings[0] if not refresh_ok and refresh_warnings else "",
                refresh_warnings,
            )
        except Exception as exc:
            refresh_warnings.append(f"下载已完成，但记录目录刷新状态失败：{exc}")
        else:
            if isinstance(refreshed_job, dict):
                job["refresh_status"] = refreshed_job.get("refresh_status")
                job["refresh_error"] = refreshed_job.get("refresh_error", "")
    job_warnings = [str(item) for item in (job.get("warnings") or [])] if isinstance(job.get("warnings"), list) else []
    warnings = job_warnings + refresh_warnings
    payload = dict(job)
    payload["warnings"] = warnings
    if args.json:
        _print_json(payload)
    else:
        print(f"已下载数据集 {args.dataset} 的内容：{', '.join(component_ids)}")
        progress = job.get("progress") or {}
        print(f"  文件：{progress.get('files_done', 0)}/{progress.get('files_total', 0)}；字节：{progress.get('bytes_done', 0)}")
        if job.get("proxy"):
            print(f"  网络：{job['proxy'].get('label', '')}")
        print(f"  任务状态文件：{job.get('job_file', '')}" if job.get("job_file") else "")
    _warn(warnings)
    return 0


def _cmd_ingest(args: argparse.Namespace) -> int:
    library_root = resolve_path(args.library)
    result = ingest_downloaded_component(
        library_root,
        args.dataset,
        args.component,
        resolve_path(args.source),
        home=args.home,
        dry_run=bool(getattr(args, "dry_run", False)),
    )
    warnings: list[str] = []
    if not result.get("dry_run"):
        _refresh_after_action(args.home, warnings)
    all_warnings = [str(item) for item in (result.get("warnings") or [])] + warnings
    payload = dict(result)
    payload["warnings"] = all_warnings
    if args.json:
        _print_json(payload)
    elif result.get("dry_run"):
        print(f"预检通过（未写入）：组件 {args.component} 将录入 {result['files_count']} 个文件，共 {result['bytes']} 字节")
        print(f"  可用空间：{result['free_bytes']} 字节；源文件保留：{result['source_preserved']}")
    else:
        print(f"已录入数据集 {args.dataset} 的组件：{args.component}")
        print(f"  Bundle：{result['bundle_id']}；目录：{result['local_dir']}")
        print(f"  文件：{result['files_count']} 个；字节：{result['bytes']}；源文件保留：{result['source_preserved']}")
    _warn(all_warnings)
    return 0


def _cmd_delete(args: argparse.Namespace) -> int:
    library_root = resolve_path(args.library)
    home = local_data_dir(args.home)
    sub = args.delete_command
    warnings: list[str] = []
    if sub == "dataset":
        if args.dry_run:
            payload = preview_dataset_delete(library_root, args.dataset)
        else:
            if not args.yes:
                raise RemovalError("删除数据集需要 --yes 明确确认；请先用 --dry-run 查看影响并让用户确认")
            result = delete_dataset(library_root, args.dataset, yes=True, home=home)
            _refresh_after_action(args.home, warnings)
            payload = dict(result)
            payload["warnings"] = list(result.get("warnings") or []) + warnings
    elif sub == "content":
        if not args.component:
            raise RemovalError("请使用 --component 指定要删除本地内容的内容 ID")
        if args.dry_run:
            payload = preview_content_delete(library_root, args.dataset, args.component)
        else:
            if not args.yes:
                raise RemovalError("删除本地内容需要 --yes 明确确认；请先用 --dry-run 查看影响并让用户确认")
            result = delete_component_content(
                library_root, args.dataset, args.component, yes=True, home=home
            )
            _refresh_after_action(args.home, warnings)
            payload = dict(result)
            payload["warnings"] = list(result.get("warnings") or []) + warnings
    else:
        raise RemovalError(f"unknown delete subcommand: {sub}")

    if args.json:
        _print_json(payload)
    elif sub == "dataset" and args.dry_run:
        print(f"将删除数据集：{payload.get('title') or payload.get('dataset_id')}")
        print(f"  内容：{payload.get('bundle_count', 0)} 个 bundle、{payload.get('content_files', 0)} 个文件、{payload.get('content_bytes', 0)} 字节")
        print("  壳子将移入回收站；恢复后组件为未下载，可重新下载。")
        assets = payload.get("derived_assets") or []
        if assets:
            print("  引用的可复用资产（保留不删）：" + "、".join(str(a.get("title") or a.get("asset_id")) for a in assets))
    elif sub == "dataset":
        entry = payload.get("trash_entry") or {}
        print(f"已将数据集移入回收站：{payload.get('dataset_id') or entry.get('dataset_id')}（条目 {entry.get('trash_id') or entry.get('id') or '—'}）")
        print(f"  内容文件已永久删除：{payload.get('content_bytes', entry.get('content_bytes', 0))} 字节")
    elif sub == "content" and args.dry_run:
        print(f"将物理删除本地内容：{payload.get('component_id')}（一个组件对应一个文件或文件夹）")
        print(f"  将删除归属于该内容的全部文件：{payload.get('estimated_files', 0)} 个、约 {payload.get('estimated_bytes', 0)} 字节")
        print("  组件条目、来源与 downloads.tsv 保留，状态改为未下载，之后可重新下载；其他组件不受影响。")
    else:
        print(f"已物理删除本地内容：{payload.get('component_id')}；移除文件 {payload.get('removed_files', 0)} 个、释放 {payload.get('freed_bytes', 0)} 字节")
        print("  组件条目保留并改为未下载，之后可重新下载。")
    _warn(payload.get("warnings", []) or [])
    return 0


def _cmd_trash(args: argparse.Namespace) -> int:
    sub = args.trash_command
    warnings: list[str] = []
    if sub == "list":
        entries: list[dict] = []
        if args.library:
            try:
                entries = list_trash(resolve_path(args.library))
            except RemovalError as exc:
                raise RemovalError(f"无法读取回收站：{exc}") from exc
        else:
            registry = load_registry(args.home)
            for rec in registry.get("libraries", []):
                online, _error = probe_library(rec)
                if not online:
                    continue
                try:
                    for entry in list_trash(resolve_path(rec.get("path", ""))):
                        item = dict(entry)
                        item["library_id"] = rec.get("id")
                        item["library_name"] = rec.get("name") or rec.get("id")
                        entries.append(item)
                except Exception as exc:
                    warnings.append(f"cannot read recycle bin for library '{rec.get('name') or rec.get('id')}': {exc}")
        entries.sort(key=lambda item: str(item.get("deleted_at") or ""), reverse=True)
        payload = {"entries": entries, "warnings": warnings}
        if args.json:
            _print_json(payload)
        else:
            if not entries:
                print("回收站为空。")
            for entry in entries:
                print(f"- {entry.get('trash_id') or entry.get('id')} | {entry.get('dataset_id')} | {entry.get('title') or ''} | 已删除内容 {entry.get('content_bytes', 0)} 字节 | 删除时间 {entry.get('deleted_at') or '—'}")
        _warn(warnings)
        return 0
    if sub == "restore":
        result = restore_dataset(resolve_path(args.library), args.trash_id)
        _refresh_after_action(args.home, warnings)
        payload = dict(result)
        payload["warnings"] = warnings
        if args.json:
            _print_json(payload)
        else:
            print(f"已恢复数据集：{result.get('dataset_id')} → {result.get('relative_path')}")
            print("  内容仍为未下载状态；可在插件或 CLI 使用已保留的下载清单重新下载。")
        _warn(warnings)
        return 0
    if sub == "purge":
        if not getattr(args, "yes", False):
            raise RemovalError("清空回收站需要 --yes 明确确认；这会永久删除保留的数据集壳子，无法恢复")
        roots = args.library if isinstance(args.library, list) else [args.library]
        results: list[dict[str, Any]] = []
        errors: list[str] = []
        for raw_root in roots:
            root = resolve_path(raw_root)
            try:
                results.append(purge_trash(root, trash_id=getattr(args, "trash_id", None), yes=True))
            except (RemovalError, OSError, ValueError) as exc:
                errors.append(f"{root}: {exc}")
        _refresh_after_action(args.home, warnings)
        if errors:
            raise RemovalError("部分回收站条目未能清空：" + "；".join(errors) + "；目录缓存已刷新")
        payload = {
            "purged": True,
            "libraries": results,
            "removed_count": sum(int(item.get("removed_count", 0)) for item in results),
            "freed_files": sum(int(item.get("freed_files", 0)) for item in results),
            "freed_bytes": sum(int(item.get("freed_bytes", 0)) for item in results),
            "warnings": warnings,
        }
        if args.json:
            _print_json(payload)
        else:
            print(f"已永久清空回收站：{payload['removed_count']} 项、{payload['freed_files']} 个文件、{payload['freed_bytes']} 字节")
        _warn(warnings)
        return 0
    raise RemovalError(f"unknown trash subcommand: {sub}")


def _cmd_migrate(args: argparse.Namespace) -> int:
    if args.migrate_command == "plan":
        review_flags = None
        if getattr(args, "review_flags", None):
            try:
                review_flags = json.loads(Path(args.review_flags).read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                raise MigrationError(f"cannot read review flags JSON: {exc}") from exc
            if not isinstance(review_flags, dict):
                raise MigrationError("review flags JSON must be a dataset_id -> explanation mapping")
        plan = build_migration_plan(args.source, args.inventory, target_library=args.target, review_flags=review_flags)
        json_path, md_path = write_plan(plan, args.out)
        s = plan["summary"]
        if args.json:
            _print_json({"json": str(json_path), "markdown": str(md_path), "summary": s})
        else:
            print("迁移 dry-run 计划已生成（未复制/移动/删除任何数据）：")
            print(f"  JSON：{json_path}")
            print(f"  摘要：{md_path}")
            print(f"  总条目 {s['rows']}：拟复制 {s['copy_rows']} 条（{s['planned_gib']} GiB）；跳过 {s['skip_rows']} 条；需复核 {s['review_required_rows']} 条；缺失源路径 {s['missing_paths']} 个。")
        _warn(plan.get("warnings", []))
        return 0
    if args.migrate_command == "apply":
        results = apply_migration(
            args.plan, args.library, args.datasets, args.meta,
            decisions_path=getattr(args, "decisions", None),
        )
        cat = refresh_catalog(args.home)
        if args.json:
            _print_json({"applied": results, "warnings": cat.get("warnings", [])})
        else:
            for r in results:
                kind = r.get("kind", "dataset")
                print(f"已迁入（校验通过）[{kind}]：{r['dataset_id']} -> {r['library']}\\{r['relative_path']}")
                suffix = f"bundle={r['bundle_id']}" if r.get("bundle_id") else "reference/legacy archive"
                print(f"  文件 {r['files']} 个；{r['bytes']} 字节；{suffix}")
                if r.get("excluded_patterns"):
                    print(f"  已按复核结论排除 {r.get('excluded_entries', 0)} 项（{len(r['excluded_patterns'])} 条规则；源文件仍保留在旧盘）")
            print(f"目录已刷新：数据集 {len(cat.get('datasets', []))} 条，资产 {len(cat.get('assets', []))} 条。")
        _warn(cat.get("warnings", []))
        return 0
    raise MigrationError(f"unknown migrate subcommand: {args.migrate_command}")


def _cmd_asset(args: argparse.Namespace) -> int:
    if args.asset_command != "add":
        raise TransferError(f"unknown asset subcommand: {args.asset_command}")
    res = add_derived_asset(
        args.library, args.source, asset_id=args.id, title=args.title, description=args.description,
        asset_type=args.asset_type, derived_from=args.derived_from, project=args.project, run=args.run,
        fmt=args.format, status=args.status, reuse_notes=args.reuse_notes,
    )
    cat = refresh_catalog(args.home)
    warnings = list(cat.get("warnings", [])) + list(res.get("warnings") or [])
    if args.json:
        _print_json({"added": res, "warnings": warnings})
    else:
        print(f"已登记可复用资产：{res['asset_id']} -> {res['library']}\\{res['relative_path']}")
        print(f"  文件 {res['files']} 个；{res['bytes']} 字节；SHA-256 校验={'是' if res['sha256_verified'] else '否'}；状态={res['status']}")
        print(f"目录已刷新：数据集 {len(cat.get('datasets', []))} 条，资产 {len(cat.get('assets', []))} 条。")
    _warn(warnings)
    return 0


def _cmd_project(args: argparse.Namespace) -> int:
    if args.project_command != "audit":
        raise ProjectAuditError(f"unknown project subcommand: {args.project_command}")
    report = audit_project(args.project_dir, min_reuse_mb=args.min_reuse_mb)
    json_path = md_path = None
    if args.out:
        json_path, md_path = write_project_audit(report, args.out)
    if args.json:
        _print_json({
            "json": str(json_path) if json_path else None,
            "markdown": str(md_path) if md_path else None,
            **report,
        })
    else:
        s = report["summary"]
        print("项目收尾只读审计（未删除/移动/晋升任何文件）：")
        print(f"  项目：{report['project_dir']}")
        print(f"  扫描 {s['files_scanned']} 个文件，{s['total_bytes']} 字节（{s['total_gib']} GiB）。")
        print(f"  可复用晋升候选 {len(report['reuse_candidates'])} 项；可清理候选 {len(report['cleanup_candidates'])} 项（仅建议）。")
        for r in report["reuse_candidates"][:12]:
            print(f"    候选晋升：{r['path']}（{r['size_bytes']} 字节，{r['kind']}）")
        for r in report["cleanup_candidates"][:12]:
            print(f"    建议清理：{r['path']}（{r['size_bytes']} 字节，{r['kind']}）")
        if json_path:
            print(f"  报告 JSON：{json_path}")
            print(f"  报告摘要：{md_path}")
    for w in report.get("warnings", []):
        _warn([w])
    return 0


def _cmd_verify(args: argparse.Namespace) -> int:
    cat = refresh_catalog(args.home, write_indexes=False, update_registry=False)
    target_libs = cat.get("libraries", [])
    if args.library:
        key = args.library.lower()
        target_libs = [l for l in target_libs if key in {str(l.get("id", "")).lower(), str(l.get("name", "")).lower()}]
    results = []
    all_ok = True
    for lib in target_libs:
        if not lib.get("online"):
            results.append({"library": lib.get("name"), "ok": False, "skipped": True, "issues": ["offline; cannot verify files"]})
            all_ok = False
            continue
        r = verify_library(lib["path"], full_hash=args.hash)
        r["library_name"] = lib.get("name")
        results.append(r)
        if not r["ok"]:
            all_ok = False
    if args.json:
        _print_json(results)
    else:
        for r in results:
            if r.get("skipped"):
                print(f"跳过（离线）：{r.get('library')}")
                continue
            print(f"{'通过' if r['ok'] else '发现问题'}：{r.get('library_name', r.get('library'))}；bundle {r['bundles_checked']} 个；reference {r.get('references_checked', 0)} 个；legacy {r.get('legacy_checked', 0)} 个；derived {r.get('derived_checked', 0)} 个；文件 {r['files_checked']} 个；{r['bytes_checked']} 字节" + ("（已校验 SHA-256）" if args.hash else "（仅检查存在性与大小）"))
            for issue in r.get("issues", []):
                print(f"  - {issue}")
    return 0 if all_ok else 1


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="omicsds", description="OmicsDS — 组学数据本地资产管理 CLI（MVP）")
    p.add_argument("--version", action="version", version=f"omicsds {__version__}")
    p.add_argument("--home", default=None, help="本机注册表/缓存目录（默认 %%LOCALAPPDATA%%/OmicsDS 或 OMICSDS_HOME）")
    sub = p.add_subparsers(dest="command", required=True)

    lib = sub.add_parser("library", help="库管理：新建、登记、重命名、删除注册/完全删除、列表（所有库地位平等）")
    libsub = lib.add_subparsers(dest="library_command", required=True)
    c = libsub.add_parser("create", help="新建一个空库（初始化目录与索引，不搬数据）")
    c.add_argument("--path", required=True, help="新库根目录，例如 X:\\OmicsStore")
    c.add_argument("--name", required=True, help="库的显示名称")
    c.add_argument("--id", dest="id", default=None, help="库 ID（默认自动生成）")
    c.add_argument("--json", action="store_true")
    c.set_defaults(func=_cmd_library)
    r = libsub.add_parser("register", help="登记一个已存在的库（不修改库内容）")
    r.add_argument("--path", required=True)
    r.add_argument("--name", default=None, help="可选：登记后显示的库名称（与库内名称不同时同步更新库显示名）")
    r.add_argument("--defer-refresh", dest="defer_refresh", action="store_true", help="仅登记并更新本地缓存，首次扫描留给后台刷新")
    r.add_argument("--json", action="store_true")
    r.set_defaults(func=_cmd_library)
    ins = libsub.add_parser("inspect", help="只读查看一个路径是否为 omicsds 库并读取名称（不登记、不修改）")
    ins.add_argument("--path", required=True)
    ins.add_argument("--json", action="store_true")
    ins.set_defaults(func=_cmd_library)
    rn = libsub.add_parser("rename", help="只修改库的显示名称（不改文件夹、库 ID 或数据）")
    rn.add_argument("--id", dest="id", required=True, help="要重命名的库 ID")
    rn.add_argument("--name", required=True, help="新的库显示名称")
    rn.add_argument("--json", action="store_true")
    rn.set_defaults(func=_cmd_library)
    ur = libsub.add_parser("unregister", help="删除库在插件中的注册（不删除库目录、数据或索引）")
    ur.add_argument("--id", dest="id", required=True, help="要删除注册的库 ID")
    ur.add_argument("--json", action="store_true")
    ur.set_defaults(func=_cmd_library)
    dl = libsub.add_parser("delete", help="完全删除库目录及其本机注册（永久删除全部数据，不可恢复）")
    dl.add_argument("--id", dest="id", required=True, help="要完全删除的库 ID")
    dl.add_argument("--confirm-name", dest="confirm_name", default="", help="必须与库显示名称完全一致，用于确认完全删除")
    dl.add_argument("--dry-run", dest="dry_run", action="store_true", help="只校验并显示将完全删除的库，不执行删除")
    dl.add_argument("--yes", action="store_true", help="确认永久删除（非 --dry-run 时必填）")
    dl.add_argument("--json", action="store_true")
    dl.set_defaults(func=_cmd_library)
    ls = libsub.add_parser("list", help="列出已登记的库及在线状态")
    ls.add_argument("--json", action="store_true")
    ls.set_defaults(func=_cmd_library)
    st = libsub.add_parser("status", help="显示库状态（同 list）")
    st.add_argument("--json", action="store_true")
    st.set_defaults(func=_cmd_library)
    q = sub.add_parser("search", help="在本地目录中搜索数据集（支持离线缓存）")
    q.add_argument("query", nargs="?", default="", help="关键词：ID、别名、标题、论文、组件名/用途等")
    q.add_argument("--library", default=None, help="限定库 ID 或库名")
    q.add_argument("--origin", default=None, choices=["public", "own"], help="来源类型")
    q.add_argument("--assay", default=None, help="按 assay 子串筛选")
    q.add_argument("--state", default=None, help="按本地状态筛选：downloaded/partial/not_downloaded/unknown")
    q.add_argument("--online-only", action="store_true", help="只显示在线库的数据集")
    q.add_argument("--json", action="store_true")
    q.set_defaults(func=_cmd_search)

    sh = sub.add_parser("show", help="显示一个数据集的详情、组件与关联可复用资产")
    sh.add_argument("dataset", help="数据集 ID 或别名")
    sh.add_argument("--json", action="store_true")
    sh.set_defaults(func=_cmd_show)

    ed = sub.add_parser("edit", help="编辑数据集的展示与检索元数据（不修改文件、来源或论文引文）")
    ed.add_argument("dataset", help="数据集 ID")
    ed.add_argument("--library", required=True, help="数据集所在库根目录")
    ed.add_argument("--title", default=None, help="数据集名称（必填，不能为空）")
    ed.add_argument("--data-type", default=None, help="显示用数据类型大类，可填新类型")
    ed.add_argument("--assay", default=None, help="技术实验方法/平台；传空字符串清空")
    ed.add_argument("--species", default=None, help="物种，多个用分号分隔；传空字符串清空")
    ed.add_argument("--tags", default=None, help="逗号分隔标签；传空字符串清空")
    ed.add_argument("--summary-short", default=None, help="简短简介；传空字符串清空并回落自动提炼")
    ed.add_argument("--summary", default=None, help="完整说明；传空字符串清空")
    ed.add_argument("--defer-index", dest="defer_index", action="store_true", help="只更新 dataset.yaml 与本地缓存，不等待全库扫描和索引重建")
    ed.add_argument("--json", action="store_true")
    ed.set_defaults(func=_cmd_edit)

    dld = sub.add_parser("download", help="按运行时来源或 downloads.tsv 静态清单下载未下载内容（运行时优先、自动检测代理；支持断点续传）")
    dld.add_argument("dataset", help="数据集 ID")
    dld.add_argument("--library", required=True, help="数据集所在库根目录")
    dld.add_argument("--component", action="append", default=[], help="要下载的内容 ID，可重复指定")
    dld.add_argument("--all", action="store_true", help="选择该数据集中所有已登记下载源（运行时来源或静态清单）且尚未下载的内容")
    dld.add_argument("--job-file", dest="job_file", default=None, help="持久化下载任务 JSON（通常由插件后台队列提供）")
    dld.add_argument("--json", action="store_true")
    dld.set_defaults(func=_cmd_download)

    ing = sub.add_parser("ingest", help="录入手动或 Agent 协助下载的本地文件/文件夹为一个组件的新 bundle（复制、SHA-256、更新元数据；源文件保留）")
    ing.add_argument("dataset", help="数据集 ID")
    ing.add_argument("--library", required=True, help="数据集所在库根目录")
    ing.add_argument("--component", required=True, help="要录入的组件 ID")
    ing.add_argument("--source", required=True, help="已下载的本地文件或文件夹路径（只读复制，不修改源文件）")
    ing.add_argument("--dry-run", dest="dry_run", action="store_true", help="只检查来源路径、组件状态与目标磁盘空间，不复制文件")
    ing.add_argument("--json", action="store_true")
    ing.set_defaults(func=_cmd_ingest)

    dl = sub.add_parser("delete", help="删除内容：清理组件本地文件，或将数据集内容清空后把壳子移入回收站（需要 --yes）")
    dlsub = dl.add_subparsers(dest="delete_command", required=True)
    dd = dlsub.add_parser("dataset", help="永久删除数据集内容文件，并把数据集壳子移入回收站")
    dd.add_argument("dataset", help="数据集 ID")
    dd.add_argument("--library", required=True, help="数据集所在库根目录")
    dd.add_argument("--dry-run", dest="dry_run", action="store_true", help="只预览影响，不修改文件")
    dd.add_argument("--yes", action="store_true", help="明确确认执行不可逆操作")
    dd.add_argument("--json", action="store_true")
    dd.set_defaults(func=_cmd_delete)
    dc = dlsub.add_parser("content", help="物理删除一个组件的本地内容并保留未下载条目（一个组件对应一个文件或文件夹）")
    dc.add_argument("dataset", help="数据集 ID")
    dc.add_argument("--library", required=True, help="数据集所在库根目录")
    dc.add_argument("--component", required=True, help="内容 ID")
    dc.add_argument("--dry-run", dest="dry_run", action="store_true", help="只预览受影响内容，不修改文件")
    dc.add_argument("--yes", action="store_true", help="明确确认执行不可逆操作")
    dc.add_argument("--json", action="store_true")
    dc.set_defaults(func=_cmd_delete)

    tr = sub.add_parser("trash", help="回收站：查看已删除的数据集壳子，或恢复回列表")
    trsub = tr.add_subparsers(dest="trash_command", required=True)
    tl = trsub.add_parser("list", help="列出回收站条目")
    tl.add_argument("--library", default=None, help="限定库根目录；省略时列出所有在线库")
    tl.add_argument("--json", action="store_true")
    tl.set_defaults(func=_cmd_trash)
    trr = trsub.add_parser("restore", help="恢复回收站中的数据集壳子（内容仍需重新下载）")
    trr.add_argument("trash_id", help="回收站条目 ID")
    trr.add_argument("--library", required=True, help="原数据集所在库根目录")
    trr.add_argument("--json", action="store_true")
    trr.set_defaults(func=_cmd_trash)
    trp = trsub.add_parser("purge", help="永久清空回收站中保留的壳子（仅清空壳子，内容文件早已删除；需要 --yes）")
    trp.add_argument("--library", action="append", required=True, help="要清空的库根目录，可重复指定多个库")
    trp.add_argument("--trash-id", dest="trash_id", default=None, help="只清空指定回收站条目（配合单个库使用）")
    trp.add_argument("--yes", action="store_true", help="明确确认永久清空，无法恢复")
    trp.add_argument("--json", action="store_true")
    trp.set_defaults(func=_cmd_trash)

    rf = sub.add_parser("refresh", help="刷新本地目录缓存并重新生成在线库的 INDEX.xlsx")
    rf.add_argument("--index-only", dest="index_only", action="store_true", help="不扫描数据，只用现有目录缓存重建 INDEX.xlsx")
    rf.add_argument("--library-id", dest="library_id", default=None, help="仅重建指定库的 INDEX.xlsx（配合 --index-only）")
    rf.add_argument("--json", action="store_true")
    rf.set_defaults(func=_cmd_refresh)

    vf = sub.add_parser("verify", help="校验在线库的数据集与 bundle manifest（可选全文件 SHA-256）")
    vf.add_argument("--library", default=None, help="限定库 ID 或库名；默认所有已登记库")
    vf.add_argument("--hash", action="store_true", help="同时重算并校验每个文件的 SHA-256（较慢）")
    vf.add_argument("--json", action="store_true")
    vf.set_defaults(func=_cmd_verify)

    asset = sub.add_parser("asset", help="可复用 derived 资产管理")
    assetsub = asset.add_subparsers(dest="asset_command", required=True)
    aa = assetsub.add_parser("add", help="把一个稳定、可复用的早期产物登记进库的 derived/ 并校验")
    aa.add_argument("--library", required=True, help="目标库根目录")
    aa.add_argument("--source", required=True, help="要入库的文件或目录（源只读，不删除）")
    aa.add_argument("--id", default=None, help="资产 ID（默认自动生成 ART-xxxxxxxx）")
    aa.add_argument("--title", required=True)
    aa.add_argument("--description", required=True, help="一句话用途")
    aa.add_argument("--asset-type", required=True, help="如 filtered_h5ad / counts_matrix / embeddings / annotation")
    aa.add_argument("--derived-from", action="append", required=True, dest="derived_from", help="来源 dataset_id，可重复")
    aa.add_argument("--project", default="")
    aa.add_argument("--run", default="")
    aa.add_argument("--format", default="")
    aa.add_argument("--status", default="validated", choices=["validated", "reusable", "deprecated", "draft"])
    aa.add_argument("--reuse-notes", default="")
    aa.add_argument("--json", action="store_true")
    aa.set_defaults(func=_cmd_asset)

    pj = sub.add_parser("project", help="项目收尾（只读审计与候选清单）")
    pjsub = pj.add_subparsers(dest="project_command", required=True)
    pa = pjsub.add_parser("audit", help="只读审计项目工作区：可复用晋升候选/可清理候选/最大文件（不执行修改）")
    pa.add_argument("--project-dir", required=True, help="项目工作区根目录（只读）")
    pa.add_argument("--out", default=None, help="可选：输出 project_audit.json / .md 的目录")
    pa.add_argument("--min-reuse-mb", type=float, default=100.0, help="列为可复用候选的最小对象大小（MiB，默认 100）")
    pa.add_argument("--json", action="store_true")
    pa.set_defaults(func=_cmd_project)

    mg = sub.add_parser("migrate", help="迁移相关（只读规划）")
    mgsub = mg.add_subparsers(dest="migrate_command", required=True)
    mp = mgsub.add_parser("plan", help="根据盘点清单生成 G→新库的 dry-run 迁移计划")
    mp.add_argument("--source", required=True, help="旧数据根目录（示例占位：X:\\OldOmicsData）")
    mp.add_argument("--inventory", required=True, help="盘点 datasets_inventory.csv 路径")
    mp.add_argument("--out", required=True, help="输出计划目录")
    mp.add_argument("--target", default=None, help="目标库根目录（仅记录在计划中，不写入）")
    mp.add_argument("--review-flags", default=None, help="可选：私有复核标记 JSON 映射 dataset_id -> 说明（不随公开代码分发）")
    mp.add_argument("--json", action="store_true")
    mp.set_defaults(func=_cmd_migrate)
    ma = mgsub.add_parser("apply", help="按计划把指定数据集迁入新库（复制、逐文件校验、生成文档）")
    ma.add_argument("--plan", required=True, help="migration_plan.json 路径")
    ma.add_argument("--library", required=True, help="目标库根目录，例如 X:\\OmicsStore")
    ma.add_argument("--dataset", action="append", required=True, dest="datasets", help="要迁入的 dataset_id，可重复指定")
    ma.add_argument("--meta", default=None, help="数据集的补全元数据 YAML（datasets mapping；references/legacy 可省略）")
    ma.add_argument("--decisions", default=None, help="复核决策 JSON（已是 verified/high 的 copy_all / copy_with_exclusions 才会放行）")
    ma.add_argument("--json", action="store_true")
    ma.set_defaults(func=_cmd_migrate)
    return p


def main(argv: list[str] | None = None) -> int:
    # pythonw.exe has no console streams; use devnull when launched hidden.
    if sys.stdout is None:
        sys.stdout = open(os.devnull, "w", encoding="utf-8")
    if sys.stderr is None:
        sys.stderr = open(os.devnull, "w", encoding="utf-8")
    # Keep piped/captured output UTF-8 even on Windows consoles with legacy code pages.
    for stream in (sys.stdout, sys.stderr):
        try:
            if hasattr(stream, "reconfigure"):
                stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except (LibraryError, MigrationError, TransferError, ProjectAuditError, DownloadError, IngestError, RemovalError, OSError, ValueError) as exc:
        sys.stderr.write(f"错误: {exc}\n")
        return 1


if __name__ == "__main__":
    sys.exit(main())
