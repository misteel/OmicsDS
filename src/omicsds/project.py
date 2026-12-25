# -*- coding: utf-8 -*-
"""Read-only project workspace audit for project wrap-up (收尾).

The audit is deliberately non-destructive: it only reads the project directory, lists
candidates for keeping/cleanup/promotion and never deletes, moves or promotes a file.
Actual promotion is a separate, explicit `omicsds asset add` action after user confirmation.
"""

from __future__ import annotations

import os
from pathlib import Path, PurePosixPath
from typing import Any

from .util import load_yaml, long_path, now_iso, write_json

SKIP_DIR_NAMES = {".git", ".hg", ".svn", ".venv", "venv", "node_modules", ".mypy_cache", ".pytest_cache", ".ruff_cache", ".tox"}
CLEANUP_DIR_NAMES = {"tmp", "temp", ".cache", "__pycache__", ".ipynb_checkpoints"}
CLEANUP_GLOBS = ("*.tmp", "*.temp", "*.bak", "*.orig", "*.partial", "*.crdownload", "*~", "*.log")
CODE_SUFFIXES = {".py", ".r", ".rmd", ".sh", ".ps1", ".jl", ".ipynb", ".js", ".ts", ".jsx", ".tsx", ".yaml", ".yml", ".toml", ".json", ".ini", ".cfg", ".dockerfile"}
REPORT_SUFFIXES = {".md", ".txt", ".html", ".htm", ".pdf", ".docx", ".pptx", ".png", ".jpg", ".jpeg", ".svg", ".csv", ".tsv", ".xlsx", ".xls", ".tex"}
# Candidate early-stage, reusable objects. This is only a heuristic hint, never an auto-promotion.
REUSE_SUFFIXES = {".h5ad", ".h5", ".hdf5", ".zarr", ".parquet", ".feather", ".rds", ".qs", ".npz", ".pt", ".pth", ".pkl", ".pickle", ".bam", ".cram", ".bw", ".bigwig"}


class ProjectAuditError(Exception):
    pass


def _norm(path: str) -> str:
    return str(path).replace("\\", "/")


def _dir_stats(path: Path) -> tuple[int, int]:
    total = 0
    count = 0
    for root, _dirs, files in os.walk(long_path(path)):
        for name in files:
            p = os.path.join(root, name)
            try:
                total += os.path.getsize(p)
                count += 1
            except OSError:
                continue
    return total, count


def _is_cleanup(parts: tuple[str, ...]) -> bool:
    import fnmatch

    if any(part.lower() in CLEANUP_DIR_NAMES for part in parts[:-1]):
        return True
    name = parts[-1].lower()
    return any(fnmatch.fnmatchcase(name, pat) for pat in CLEANUP_GLOBS)


def audit_project(project_dir: str | os.PathLike[str], *, min_reuse_mb: float = 100.0) -> dict[str, Any]:
    """Scan a project workspace read-only and return wrap-up candidates.

    Files under tmp/temp/cache/log-like names are cleanup candidates (suggestions only).
    Large early-stage object files are reuse candidates for explicit `asset add` after
    user confirmation; downstream or report files are deliberately left in the workspace.
    """
    root = Path(project_dir).expanduser().resolve()
    if not root.is_dir():
        raise ProjectAuditError(f"project directory not found: {root}")
    if min_reuse_mb < 0:
        raise ProjectAuditError("min_reuse_mb must be >= 0")
    threshold = int(min_reuse_mb * 1024 * 1024)
    warnings: list[str] = []
    project_meta: Any = {}
    datasets_meta: Any = {}
    for fname, target in (("project.yaml", "project"), ("datasets.yaml", "datasets")):
        p = root / fname
        if p.exists():
            try:
                loaded = load_yaml(p) or {}
            except Exception as exc:
                warnings.append(f"cannot read {fname}: {exc}")
                loaded = {}
            if target == "project":
                project_meta = loaded if isinstance(loaded, dict) else {}
            else:
                datasets_meta = loaded if isinstance(loaded, (dict, list)) else {}
    categories: dict[str, dict[str, int]] = {
        k: {"count": 0, "size_bytes": 0}
        for k in ("code", "report", "reuse_candidate", "cleanup_candidate", "other")
    }
    reuse_candidates: list[dict[str, Any]] = []
    cleanup_candidates: list[dict[str, Any]] = []
    largest_files: list[dict[str, Any]] = []
    total_bytes = 0
    scanned = 0
    root_long = long_path(root)
    for cur, dirs, files in os.walk(root_long):
        dirs.sort()
        files.sort()
        cur_path = Path(cur)
        try:
            rel_dir = PurePosixPath(_norm(os.path.relpath(cur, root_long)))
        except ValueError:
            continue
        # Prune environment/VCS internals entirely; they are not project deliverables.
        dirs[:] = [d for d in dirs if d not in SKIP_DIR_NAMES and not os.path.islink(os.path.join(cur, d))]
        keep_dirs: list[str] = []
        for d in dirs:
            rel = (rel_dir / d)
            parts = tuple(rel.parts)
            full = cur_path / d
            if d.lower().endswith(".zarr"):
                size, count = _dir_stats(full)
                scanned += count
                total_bytes += size
                rec = {
                    "path": rel.as_posix(), "kind": "directory", "size_bytes": size, "files": count,
                    "category": "reuse_candidate" if size >= threshold else "other",
                    "reason": "AnnData/Zarr 对象候选：稳定、大型、早期且可复用才考虑晋升；下游结果默认留工作区",
                }
                if rec["category"] == "reuse_candidate":
                    categories["reuse_candidate"]["count"] += 1
                    categories["reuse_candidate"]["size_bytes"] += size
                    reuse_candidates.append(rec)
                else:
                    categories["other"]["count"] += 1
                    categories["other"]["size_bytes"] += size
                continue
            if _is_cleanup(parts + ("dummy",)):
                # Cached/temporary directory: record matching files below as cleanup candidates.
                size, count = _dir_stats(full)
                if count:
                    scanned += count
                    total_bytes += size
                    rec = {
                        "path": rel.as_posix(), "kind": "directory", "size_bytes": size, "files": count,
                        "category": "cleanup_candidate", "reason": "临时/缓存目录，建议确认后可清理；本工具只读不删除",
                    }
                    cleanup_candidates.append(rec)
                    categories["cleanup_candidate"]["count"] += 1
                    categories["cleanup_candidate"]["size_bytes"] += size
                continue
            keep_dirs.append(d)
        dirs[:] = keep_dirs
        for name in files:
            full = cur_path / name
            if os.path.islink(full):
                warnings.append(f"symlink skipped: {(rel_dir / name).as_posix()}")
                continue
            try:
                size = os.path.getsize(full)
            except OSError as exc:
                warnings.append(f"cannot stat {(rel_dir / name).as_posix()}: {exc}")
                continue
            rel = (rel_dir / name).as_posix()
            scanned += 1
            total_bytes += size
            suffix = Path(name).suffix.lower()
            if _is_cleanup(tuple(PurePosixPath(rel).parts)):
                category = "cleanup_candidate"
                reason = "临时/日志/备份/下载残留候选，建议确认后可清理；本工具只读不删除"
            elif suffix in REUSE_SUFFIXES and size >= threshold:
                category = "reuse_candidate"
                reason = "稳定、大型、早期且可复用才考虑用 asset add 晋升；下游/晚期结果默认留工作区"
            elif suffix in CODE_SUFFIXES:
                category = "code"
                reason = "代码/配置，留工作区"
            elif suffix in REPORT_SUFFIXES:
                category = "report"
                reason = "报告/表格/图，默认留工作区"
            else:
                category = "other"
                reason = "其他文件，需人工判断；默认留工作区"
            categories[category]["count"] += 1
            categories[category]["size_bytes"] += size
            rec = {"path": rel, "kind": "file", "size_bytes": size, "category": category, "reason": reason}
            if category == "reuse_candidate":
                reuse_candidates.append(rec)
            elif category == "cleanup_candidate":
                cleanup_candidates.append(rec)
            largest_files.append(rec)
    reuse_candidates.sort(key=lambda r: (-r["size_bytes"], r["path"]))
    cleanup_candidates.sort(key=lambda r: (-r["size_bytes"], r["path"]))
    largest_files.sort(key=lambda r: (-r["size_bytes"], r["path"]))
    return {
        "schema": "omics-project-audit/v1",
        "generated_at": now_iso(),
        "project_dir": str(root),
        "read_only": True,
        "thresholds": {"min_reuse_mb": min_reuse_mb},
        "project": project_meta,
        "datasets": datasets_meta,
        "warnings": warnings,
        "summary": {
            "files_scanned": scanned,
            "total_bytes": total_bytes,
            "total_gib": round(total_bytes / 1024**3, 4),
            "by_category": categories,
            "reuse_candidates": len(reuse_candidates),
            "cleanup_candidates": len(cleanup_candidates),
        },
        "reuse_candidates": reuse_candidates,
        "cleanup_candidates": cleanup_candidates,
        "largest_files": largest_files[:30],
        "notice": "审计只读：未删除、移动、晋升或修改任何项目文件。候选清单需用户确认；晋升用 `omicsds asset add`，清理仍需另行确认。",
    }


def _human_bytes(n: int) -> str:
    if n >= 1024**3:
        return f"{n / 1024**3:.3f} GiB"
    if n >= 1024**2:
        return f"{n / 1024**2:.1f} MiB"
    if n >= 1024:
        return f"{n / 1024:.1f} KiB"
    return f"{n} B"


def render_project_audit_markdown(report: dict[str, Any]) -> str:
    s = report["summary"]
    lines = [
        "# 项目收尾审计（只读）",
        "",
        f"- 生成时间：{report['generated_at']}",
        f"- 项目目录：`{report['project_dir']}`",
        f"- 扫描：{s['files_scanned']} 个文件，共 {_human_bytes(s['total_bytes'])}（{s['total_gib']} GiB）",
        f"- 候选：可复用晋升候选 {s['reuse_candidates']} 项；可清理候选 {s['cleanup_candidates']} 项。",
        "",
        "> 本报告只读生成，**未删除、移动、晋升或修改任何文件**。以下只是候选，必须经用户确认后才执行；清理建议不等于自动删除。",
        "",
        "## 分类汇总",
        "",
        "| 分类 | 数量 | 大小 |",
        "|---|---:|---:|",
    ]
    labels = {"code": "代码/配置", "report": "报告/表格/图", "reuse_candidate": "可复用晋升候选", "cleanup_candidate": "可清理候选", "other": "其他"}
    for k in ("code", "report", "reuse_candidate", "cleanup_candidate", "other"):
        v = s["by_category"][k]
        lines.append(f"| {labels[k]}（{k}） | {v['count']} | {_human_bytes(v['size_bytes'])} |")
    lines += ["", "## 可复用晋升候选（需人工确认）", ""]
    if report["reuse_candidates"]:
        lines += ["| 路径 | 大小 | 类型 | 说明 |", "|---|---:|---|---|"]
        for r in report["reuse_candidates"]:
            lines.append(f"| `{r['path']}` | {_human_bytes(r['size_bytes'])} | {r['kind']} | {r['reason']} |")
    else:
        lines.append("（无。可通过降低阈值重新审计；不晋升的对象默认留在工作区。）")
    lines += ["", "## 可清理候选（仅建议，不删除）", ""]
    if report["cleanup_candidates"]:
        lines += ["| 路径 | 大小 | 类型 | 说明 |", "|---|---:|---|---|"]
        for r in report["cleanup_candidates"]:
            lines.append(f"| `{r['path']}` | {_human_bytes(r['size_bytes'])} | {r['kind']} | {r['reason']} |")
    else:
        lines.append("（无）")
    lines += ["", "## 最大的文件（前 30）", ""]
    if report["largest_files"]:
        lines += ["| 路径 | 大小 | 分类 |", "|---|---:|---|"]
        for r in report["largest_files"]:
            lines.append(f"| `{r['path']}` | {_human_bytes(r['size_bytes'])} | {r['category']} |")
    else:
        lines.append("（无）")
    if report.get("warnings"):
        lines += ["", "## 警告", ""] + [f"- {w}" for w in report["warnings"]]
    lines += ["", "## 下一步（需用户确认）", "", "1. 确认要晋升的稳定早期可复用产物：`omicsds asset add --library <库路径> --source <该产物路径> --title ... --description ... --asset-type ... --derived-from <dataset_id>`；不会删除源文件。", "2. 确认要清理的临时/重复项后，由用户或 Agent 单独执行；本命令不删除。", "3. 需要时更新项目 `project.yaml` / `datasets.yaml`（保留已有字段和决定）；把最终复用/清理决定记录下来。", ""]
    return "\n".join(lines)


def write_project_audit(report: dict[str, Any], out_dir: str | os.PathLike[str]) -> tuple[Path, Path]:
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    json_path = out / "project_audit.json"
    write_json(json_path, report)
    md_path = out / "project_audit.md"
    md_path.write_text(render_project_audit_markdown(report), encoding="utf-8", newline="\n")
    return json_path, md_path
