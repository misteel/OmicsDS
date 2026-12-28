# -*- coding: utf-8 -*-
"""Release-safety regressions (synthetic fixtures only; no real library/state access)."""

from __future__ import annotations

import contextlib
import csv
import hashlib
import io
import json
import os
import shutil
import subprocess
import tempfile
import threading
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path, PurePosixPath
from unittest import mock

from omicsds import cli
from omicsds import downloads as downloads_module
from omicsds.assets import add_derived_asset
from omicsds.component_files import (
    COMPONENT_FILES_NAME,
    ComponentFilesError,
    content_roots_overlap,
    derive_component_root,
    read_component_files,
    write_component_files,
)
from omicsds.downloads import (
    DownloadError,
    _safe_text,
    _validate_download_url,
    read_download_manifest,
    run_download_job,
)
from omicsds.edit import DatasetEditError, update_dataset_metadata
from omicsds.ingest import (
    IngestError,
    _collect_source_items,
    ingest_downloaded_component,
)
from omicsds.removal import (
    RemovalError,
    delete_component_content,
    delete_dataset,
    list_trash,
    preview_content_delete,
    preview_dataset_delete,
)
from omicsds.transfer import (
    TransferError,
    _copy_source,
    _local_state,
    local_size_gib,
    render_dataset_readme,
)
from omicsds.util import (
    atomic_write_text,
    dump_yaml,
    load_yaml,
    long_path,
    remove_tree,
)

COMPONENT_FIELDS = [
    "component_id", "name", "type", "purpose", "purpose_short", "scope",
    "local_status", "bundle_id", "local_dir", "local_size_gib", "source_url", "notes",
    "download_source_status", "bulk_source", "custom_note",
]
DOWNLOAD_FIELDS = ["component_id", "path", "url", "size_bytes", "sha256"]


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def make_library(root: Path, library_id: str = "LIB-SYN") -> Path:
    (root / ".omics-library").mkdir(parents=True, exist_ok=True)
    dump_yaml(root / ".omics-library" / "library.yaml", {
        "schema": "omics-library/v1",
        "id": library_id,
        "name": "Synthetic safety library",
        "created_at": "2026-01-01T00:00:00+08:00",
    })
    for rel in ("datasets/public", "datasets/own", "derived", "staging", "references", "legacy"):
        (root / rel).mkdir(parents=True, exist_ok=True)
    return root


def make_component(component_id: str, **overrides) -> dict[str, str]:
    row = {key: "" for key in COMPONENT_FIELDS}
    row.update({
        "component_id": component_id,
        "name": component_id,
        "type": "raw",
        "purpose": f"purpose of {component_id}",
        "purpose_short": f"short {component_id}",
        "scope": "synthetic scope",
        "local_status": "not_downloaded",
    })
    for key, value in overrides.items():
        if key not in row:
            raise AssertionError(f"unknown component field in test fixture: {key}")
        row[key] = "" if value is None else str(value)
    return row


def write_components(ds_dir: Path, components: list[dict[str, str]]) -> None:
    with open(ds_dir / "components.tsv", "w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=COMPONENT_FIELDS, delimiter="\t", lineterminator="\n")
        writer.writeheader()
        for row in components:
            writer.writerow({key: row.get(key, "") for key in COMPONENT_FIELDS})


def mutate_components(ds_dir: Path, mutate) -> None:
    path = ds_dir / "components.tsv"
    with open(path, "r", encoding="utf-8-sig", newline="") as fh:
        reader = csv.DictReader(fh, delimiter="\t")
        header = list(reader.fieldnames or [])
        rows = [dict(row) for row in reader]
    mutate(rows)
    with open(path, "w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=header, delimiter="\t", lineterminator="\n")
        writer.writeheader()
        for row in rows:
            writer.writerow({key: row.get(key, "") for key in header})


def add_bundle(ds_dir: Path, bundle_id: str, files: dict[str, bytes]) -> Path:
    bundle_dir = ds_dir / "bundles" / bundle_id
    files_dir = bundle_dir / "files"
    files_dir.mkdir(parents=True, exist_ok=True)
    records = []
    for rel, data in files.items():
        target = files_dir.joinpath(*rel.split("/"))
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        records.append({"path": rel, "size_bytes": len(data), "sha256": sha256(data)})
    with open(bundle_dir / "manifest.tsv", "w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=["path", "size_bytes", "sha256"], delimiter="\t", lineterminator="\n")
        writer.writeheader()
        writer.writerows(records)
    dump_yaml(bundle_dir / "bundle.yaml", {
        "schema": "omics-bundle/v1",
        "id": bundle_id,
        "dataset_id": ds_dir.name,
        "source": "synthetic-test",
        "files_count": len(records),
        "size_bytes": sum(len(data) for data in files.values()),
    })
    return bundle_dir


def make_dataset(
    lib: Path,
    dataset_id: str,
    *,
    components: list[dict[str, str]],
    origin: str = "public",
    dataset_extra: dict | None = None,
    downloads: list[dict] | None = None,
    ownership: list[dict] | None = None,
    bundles: list[tuple[str, dict[str, bytes]]] | None = None,
    assets: list[dict] | None = None,
    create_readme: bool = True,
) -> Path:
    ds_dir = lib / "datasets" / origin / dataset_id
    ds_dir.mkdir(parents=True, exist_ok=True)
    doc = {
        "schema": "omics-dataset/v1",
        "id": dataset_id,
        "title": "Synthetic dataset",
        "origin": origin,
        "source": "SyntheticSource",
        "accession": dataset_id,
        "data_type": "bulk RNA-seq",
        "assay": "RNA-seq",
        "species": "Homo sapiens",
        "tags": ["synthetic"],
        "summary": "Synthetic summary",
        "local_state": _local_state(components),
        "size_gib": local_size_gib(components),
        "updated_at": "2026-01-01T00:00:00+08:00",
    }
    doc.update(dataset_extra or {})
    dump_yaml(ds_dir / "dataset.yaml", doc)
    write_components(ds_dir, components)
    if downloads is not None:
        with open(ds_dir / "downloads.tsv", "w", encoding="utf-8", newline="") as fh:
            writer = csv.DictWriter(fh, fieldnames=DOWNLOAD_FIELDS, delimiter="\t", lineterminator="\n")
            writer.writeheader()
            for row in downloads:
                writer.writerow({key: row.get(key, "") for key in DOWNLOAD_FIELDS})
    for bundle_id, files in bundles or []:
        add_bundle(ds_dir, bundle_id, files)
    if ownership is not None:
        write_component_files(ds_dir, ownership)
    if create_readme:
        (ds_dir / "README.md").write_text(
            render_dataset_readme(doc, components, assets), encoding="utf-8", newline="\n"
        )
    return ds_dir


class _SafetyBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.lib = self.root / "library"
        make_library(self.lib)
        self.env = mock.patch.dict(
            os.environ, {"OMICSDS_PROXY": "none", "NO_PROXY": "127.0.0.1,localhost"}
        )
        self.env.start()
        self.addCleanup(self.env.stop)

    def junction(self, link: Path, target: Path) -> None:
        if os.name != "nt":
            self.skipTest("real Windows junction regression requires Windows")
        target.mkdir(parents=True, exist_ok=True)
        link.parent.mkdir(parents=True, exist_ok=True)
        result = subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(link), str(target)],
            capture_output=True, text=True,
        )
        if result.returncode != 0:
            self.skipTest(f"mklink /J unavailable: {result.stderr.strip()}")

        def cleanup() -> None:
            try:
                if os.path.lexists(long_path(link)):
                    os.rmdir(long_path(link))
            except OSError:
                pass

        self.addCleanup(cleanup)

    def start_http(self, payload: bytes, path: str = "/data.bin"):
        holder = {"payload": payload, "requests": []}

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):  # noqa: A002 - silence server
                return

            def do_GET(self):  # noqa: N802 - http.server API
                holder["requests"].append(self.path)
                if self.path.split("?", 1)[0] != path:
                    self.send_error(404)
                    return
                data = holder["payload"]
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return f"http://127.0.0.1:{server.server_address[1]}", holder

    def run_cli(self, argv: list[str]):
        out = io.StringIO()
        err = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = cli.main(["--home", str(self.home), *argv])
        return code, out.getvalue(), err.getvalue()


# ---------------------------------------------------------------------------
# SEC-01: junction/reparse points are never followed by deletion
# ---------------------------------------------------------------------------


class JunctionDeletionSafetyTest(_SafetyBase):
    def test_remove_tree_removes_only_junction_links_root_and_nested(self):
        outside = self.root / "outside" / "keepdir"
        outside.mkdir(parents=True)
        sentinel = outside / "precious.txt"
        sentinel.write_text("keep", encoding="utf-8")
        victim = self.root / "victim"
        (victim / "sub").mkdir(parents=True)
        (victim / "sub" / "regular.txt").write_text("regular", encoding="utf-8")
        nested_link = victim / "escape"
        self.junction(nested_link, outside)
        root_link = self.root / "root_link"
        self.junction(root_link, outside)

        remove_tree(victim)
        remove_tree(root_link)
        self.assertFalse(victim.exists())
        self.assertFalse(os.path.lexists(root_link))
        self.assertEqual(sentinel.read_text(encoding="utf-8"), "keep")
        self.assertTrue(outside.is_dir())

    def test_dataset_delete_junction_positions_preserve_outside_sentinel(self):
        cases = ("bundles-root", "bundle-dir", "files-inside")
        for case in cases:
            with self.subTest(case=case):
                case_root = self.root / case
                lib = make_library(case_root / "lib", library_id=f"LIB-{case}")
                outside = case_root / "outside"
                outside.mkdir(parents=True)
                sentinel = outside / "sentinel.txt"
                sentinel.write_text(f"keep-{case}", encoding="utf-8")
                ds_id = "SYN-JUNCTION"
                comp = make_component("comp-a", local_status="not_downloaded")
                ds_dir = make_dataset(
                    lib, ds_id, components=[comp], downloads=[],
                    dataset_extra={"title": f"Junction case {case}"},
                )
                if case == "bundles-root":
                    self.junction(ds_dir / "bundles", outside)
                elif case == "bundle-dir":
                    self.junction(ds_dir / "bundles" / "b1", outside)
                else:
                    bundle_dir = ds_dir / "bundles" / "b1"
                    (bundle_dir / "files").mkdir(parents=True)
                    dump_yaml(bundle_dir / "bundle.yaml", {
                        "schema": "omics-bundle/v1", "id": "b1", "dataset_id": ds_id,
                    })
                    self.junction(bundle_dir / "files" / "escape", outside)

                preview = preview_dataset_delete(lib, ds_id)
                self.assertTrue(preview["can_delete"])
                self.assertTrue(
                    any("仅移除" in str(item) for item in preview["warnings"]),
                    preview["warnings"],
                )
                result = delete_dataset(lib, ds_id, yes=True)
                self.assertTrue(result["deleted"])
                self.assertEqual(len(list_trash(lib)), 1)
                self.assertFalse(ds_dir.exists())
                self.assertEqual(sentinel.read_text(encoding="utf-8"), f"keep-{case}")
                self.assertTrue(outside.is_dir())


# ---------------------------------------------------------------------------
# SEC-02 / F1: case-insensitive filesystem path equivalence
# ---------------------------------------------------------------------------


@unittest.skipUnless(os.name == "nt", "Windows case-insensitive path semantics")
class WindowsCaseSafetyTest(_SafetyBase):
    def test_component_files_reject_case_equivalent_duplicates_and_roots(self):
        # Same physical file claimed by two components only differing in case.
        duplicate = [
            {"component_id": "comp-a", "bundle_id": "b1", "path": "Dir/a.txt"},
            {"component_id": "comp-b", "bundle_id": "b1", "path": "dir/a.txt"},
        ]
        with self.assertRaises(ComponentFilesError):
            write_component_files(self.lib, duplicate)
        (self.lib / COMPONENT_FILES_NAME).write_text(
            "component_id\tbundle_id\tpath\n"
            "comp-a\tb1\tDir/a.txt\n"
            "comp-b\tb1\tdir/a.txt\n",
            encoding="utf-8",
        )
        with self.assertRaises(ComponentFilesError):
            read_component_files(self.lib)
        (self.lib / COMPONENT_FILES_NAME).unlink()

        # Same component: duplicate and parent/child nesting through case variants.
        with self.assertRaises(ComponentFilesError):
            write_component_files(self.lib, [
                {"component_id": "comp-a", "bundle_id": "b1", "path": "Dir/A.txt"},
                {"component_id": "comp-a", "bundle_id": "b1", "path": "dir/a.txt"},
            ])
        with self.assertRaises(ComponentFilesError):
            write_component_files(self.lib, [
                {"component_id": "comp-a", "bundle_id": "b1", "path": "Dir"},
                {"component_id": "comp-a", "bundle_id": "b1", "path": "dir/child.bin"},
            ])
        with self.assertRaises(ComponentFilesError):
            derive_component_root(["Dir", "dir/child.bin"])

        # Different components: equal/nested content roots through case variants.
        overlap_rows = [
            {"component_id": "comp-a", "bundle_id": "b1", "path": "Dir/a.bin"},
            {"component_id": "comp-a", "bundle_id": "b1", "path": "Dir/b.bin"},
            {"component_id": "comp-b", "bundle_id": "b1", "path": "dir/c.bin"},
        ]
        with self.assertRaises(ComponentFilesError):
            write_component_files(self.lib, overlap_rows)
        self.assertTrue(content_roots_overlap(
            {"path": "Dir", "kind": "dir"}, {"path": "dir/c.bin", "kind": "file"}
        ))
        # Sibling single files under a case-variant directory are different files.
        self.assertFalse(content_roots_overlap(
            {"path": "Dir/a.bin", "kind": "file"}, {"path": "dir/b.bin", "kind": "file"}
        ))
        # Display spelling is preserved for valid rows.
        valid = [
            {"component_id": "comp-a", "bundle_id": "b1", "path": "Dir/a.bin"},
            {"component_id": "comp-b", "bundle_id": "b1", "path": "dir/b.bin"},
        ]
        write_component_files(self.lib, valid)
        self.assertEqual(read_component_files(self.lib), valid)

    def test_static_manifest_rejects_case_variant_duplicate_targets(self):
        ds_dir = self.root / "manifest-case"
        ds_dir.mkdir()
        with open(ds_dir / "downloads.tsv", "w", encoding="utf-8", newline="") as fh:
            writer = csv.DictWriter(fh, fieldnames=DOWNLOAD_FIELDS, delimiter="\t", lineterminator="\n")
            writer.writeheader()
            writer.writerow({"component_id": "raw", "path": "Data/A.bin", "url": "https://example.org/1", "size_bytes": "", "sha256": ""})
            writer.writerow({"component_id": "raw", "path": "data/a.bin", "url": "https://example.org/2", "size_bytes": "", "sha256": ""})
        with self.assertRaises(DownloadError) as ctx:
            read_download_manifest(ds_dir)
        self.assertIn("重复", str(ctx.exception))

        with open(ds_dir / "downloads.tsv", "w", encoding="utf-8", newline="") as fh:
            writer = csv.DictWriter(fh, fieldnames=DOWNLOAD_FIELDS, delimiter="\t", lineterminator="\n")
            writer.writeheader()
            writer.writerow({"component_id": "raw", "path": "Data/A.bin", "url": "https://example.org/1", "size_bytes": "", "sha256": ""})
            writer.writerow({"component_id": "processed", "path": "data/a.bin", "url": "https://example.org/2", "size_bytes": "", "sha256": ""})
        rows = read_download_manifest(ds_dir)
        self.assertEqual([row["component_id"] for row in rows], ["raw", "processed"])

    def test_delete_component_case_variant_manifest_matches_and_preserves_other_component(self):
        ds_id = "SYN-CASE-DELETE"
        comps = [
            make_component("comp-a", local_status="downloaded", bundle_id="b1", local_dir="Dir", local_size_gib="0.1"),
            make_component("comp-b", local_status="downloaded", bundle_id="b1", local_dir="dir", local_size_gib="0.2"),
        ]
        ds_dir = make_dataset(self.lib, ds_id, components=comps, downloads=[])
        bundle_dir = ds_dir / "bundles" / "b1"
        files_dir = bundle_dir / "files"
        (files_dir / "Dir").mkdir(parents=True)
        (files_dir / "Dir" / "a.bin").write_bytes(b"AAAA")
        (files_dir / "Dir" / "b.bin").write_bytes(b"BBBBBB")
        with open(bundle_dir / "manifest.tsv", "w", encoding="utf-8", newline="") as fh:
            writer = csv.DictWriter(fh, fieldnames=["path", "size_bytes", "sha256"], delimiter="\t", lineterminator="\n")
            writer.writeheader()
            writer.writerow({"path": "dir/a.bin", "size_bytes": 4, "sha256": sha256(b"AAAA")})
            writer.writerow({"path": "Dir/b.bin", "size_bytes": 6, "sha256": sha256(b"BBBBBB")})
        dump_yaml(bundle_dir / "bundle.yaml", {"schema": "omics-bundle/v1", "id": "b1", "dataset_id": ds_id})
        write_component_files(ds_dir, [
            {"component_id": "comp-a", "bundle_id": "b1", "path": "Dir/a.bin"},
            {"component_id": "comp-b", "bundle_id": "b1", "path": "dir/b.bin"},
        ])

        preview = preview_content_delete(self.lib, ds_id, "comp-a")
        self.assertTrue(preview["can_delete"], preview["warnings"])
        self.assertEqual([item["path"] for item in preview["files_to_delete"]], ["Dir/a.bin"])
        result = delete_component_content(self.lib, ds_id, "comp-a", yes=True)
        self.assertEqual(result["removed_files"], 1)

        self.assertFalse((files_dir / "Dir" / "a.bin").exists())
        self.assertEqual((files_dir / "Dir" / "b.bin").read_bytes(), b"BBBBBB")
        rows = {row["component_id"]: row for row in read_component_files(ds_dir)}
        self.assertEqual(rows, {"comp-b": {"component_id": "comp-b", "bundle_id": "b1", "path": "dir/b.bin"}})
        with open(bundle_dir / "manifest.tsv", "r", encoding="utf-8", newline="") as fh:
            remaining = list(csv.DictReader(fh, delimiter="\t"))
        self.assertEqual([row["path"] for row in remaining], ["Dir/b.bin"])
        with open(ds_dir / "components.tsv", "r", encoding="utf-8", newline="") as fh:
            comp_rows = {row["component_id"]: row for row in csv.DictReader(fh, delimiter="\t")}
        self.assertEqual(comp_rows["comp-b"]["local_status"], "downloaded")
        self.assertEqual(comp_rows["comp-b"]["bundle_id"], "b1")

    def test_legacy_directory_case_variant_overlap_is_blocked(self):
        ds_id = "SYN-CASE-LEGACY"
        comps = [
            make_component("comp-a", local_status="downloaded", bundle_id="b1", local_dir="Dir", local_size_gib="0.1"),
            make_component("comp-b", local_status="downloaded", bundle_id="b1", local_dir="dir", local_size_gib="0.2"),
        ]
        ds_dir = make_dataset(
            self.lib, ds_id, components=comps, downloads=[],
            bundles=[("b1", {"Dir/a.bin": b"AAAA", "Dir/b.bin": b"BBBBBB"})],
            ownership=[{"component_id": "comp-b", "bundle_id": "b1", "path": "dir/b.bin"}],
        )
        before = sorted(p.relative_to(ds_dir).as_posix() for p in ds_dir.rglob("*"))
        preview = preview_content_delete(self.lib, ds_id, "comp-a")
        self.assertFalse(preview["can_delete"])
        self.assertTrue(any("重叠" in item for item in preview["warnings"]), preview["warnings"])
        with self.assertRaises(RemovalError):
            delete_component_content(self.lib, ds_id, "comp-a", yes=True)
        self.assertEqual(sorted(p.relative_to(ds_dir).as_posix() for p in ds_dir.rglob("*")), before)


# ---------------------------------------------------------------------------
# F2: download/ingest commit merges concurrent edits
# ---------------------------------------------------------------------------


class ConcurrentCommitTest(_SafetyBase):
    def _base_components(self):
        return [
            make_component("raw"),
            make_component("other", custom_note="other-original"),
            make_component(
                "partial_comp", local_status="partial", bundle_id="b-existing",
                local_dir="old", local_size_gib="0.25",
            ),
        ]

    def _base_assets(self):
        return [{"asset_id": "SYN-ASSET-A", "description": "Preserved synthetic asset", "status": "validated"}]

    def _assert_merged_metadata(
        self, ds_dir: Path, title: str, summary: str, tags: list[str],
        expected_raw_path: str = "raw/data.bin",
    ):
        saved = load_yaml(ds_dir / "dataset.yaml")
        self.assertEqual(saved["title"], title)
        self.assertEqual(saved["summary"], summary)
        self.assertEqual(saved["tags"], tags)
        self.assertEqual(saved["data_type"], "bulk RNA-seq")
        self.assertEqual(saved["curation_note"], "keep-concurrent-key")
        with open(ds_dir / "components.tsv", "r", encoding="utf-8-sig", newline="") as fh:
            rows = {row["component_id"]: row for row in csv.DictReader(fh, delimiter="\t")}
        self.assertEqual(rows["other"]["custom_note"], "other-edited-during-transfer")
        self.assertEqual(rows["other"]["name"], "Other edited name")
        self.assertEqual(rows["raw"]["custom_note"], "raw-edited-during-transfer")
        self.assertEqual(rows["partial_comp"]["local_status"], "partial")
        self.assertEqual(rows["partial_comp"]["local_size_gib"], "0.25")
        self.assertIn("concurrent_added", rows)
        self.assertEqual(rows["concurrent_added"]["local_status"], "not_downloaded")
        self.assertEqual(rows["raw"]["local_status"], "downloaded")
        self.assertEqual(saved["local_state"], "partial")
        self.assertEqual(saved["size_gib"], local_size_gib(list(rows.values())))
        readme = (ds_dir / "README.md").read_text(encoding="utf-8")
        self.assertIn(title, readme)
        self.assertIn(summary, readme)
        self.assertIn("SYN-ASSET-A", readme)
        ownership = {
            (row["component_id"], row["bundle_id"], row["path"]) for row in read_component_files(ds_dir)
        }
        self.assertIn(("partial_comp", "b-existing", "old/data.bin"), ownership)
        self.assertTrue(any(cid == "raw" and path == expected_raw_path for cid, _b, path in ownership))
        return saved, rows, ownership

    def _concurrent_edits(self, ds_dir: Path, title: str, summary: str, tags: str) -> None:
        update_dataset_metadata(self.lib, "SYN-CONC", {
            "title": title, "summary": summary, "tags": tags,
        })

        def mutate(rows):
            for row in rows:
                if row["component_id"] == "raw":
                    row["custom_note"] = "raw-edited-during-transfer"
                if row["component_id"] == "other":
                    row["custom_note"] = "other-edited-during-transfer"
                    row["name"] = "Other edited name"
            extra = make_component("concurrent_added")
            rows.append(extra)

        mutate_components(ds_dir, mutate)

    def test_download_commit_preserves_concurrent_edits_other_components_and_partial_size(self):
        payload = b"download-payload" * 5000
        base, holder = self.start_http(payload)
        ds_id = "SYN-CONC"
        ds_dir = make_dataset(
            self.lib, ds_id, components=self._base_components(), assets=self._base_assets(),
            dataset_extra={"title": "Original title", "summary": "Original summary", "curation_note": "keep-concurrent-key"},
            downloads=[{
                "component_id": "raw", "path": "raw/data.bin", "url": base + "/data.bin",
                "size_bytes": len(payload), "sha256": sha256(payload),
            }],
            bundles=[("b-existing", {"old/data.bin": b"partial-data"})],
            ownership=[{"component_id": "partial_comp", "bundle_id": "b-existing", "path": "old/data.bin"}],
        )
        calls = {"count": 0}

        def opener_factory(proxy_info):
            calls["count"] += 1
            if calls["count"] == 1:
                self._concurrent_edits(
                    ds_dir, "Edited during download", "Edited download summary", "edited, download"
                )
            return urllib.request.build_opener(urllib.request.ProxyHandler({}))

        job = run_download_job(
            self.lib, ds_id, ["raw"], home=self.home, opener_factory=opener_factory
        )
        self.assertEqual(job["status"], "done")
        self.assertEqual(len(holder["requests"]), 1)
        self._assert_merged_metadata(
            ds_dir, "Edited during download", "Edited download summary", ["edited", "download"]
        )
        self.assertFalse((self.lib / "staging" / "downloads" / job["id"]).exists())

    def test_ingest_commit_preserves_concurrent_edits_other_components_and_partial_size(self):
        ds_id = "SYN-CONC"
        ds_dir = make_dataset(
            self.lib, ds_id, components=self._base_components(), assets=self._base_assets(),
            dataset_extra={"title": "Original title", "summary": "Original summary", "curation_note": "keep-concurrent-key"},
            bundles=[("b-existing", {"old/data.bin": b"partial-data"})],
            ownership=[{"component_id": "partial_comp", "bundle_id": "b-existing", "path": "old/data.bin"}],
        )
        source = self.root / "ingest-source"
        (source / "nested").mkdir(parents=True)
        (source / "reads.fastq").write_bytes(b"@read\nACGT\n+\nIIII\n")
        (source / "nested" / "more.fastq").write_bytes(b"@read2\nTGCA\n+\nIIII\n")
        real_commit = downloads_module._commit_bundles
        called = {"count": 0}

        def wrapper(**kwargs):
            if called["count"] == 0:
                called["count"] += 1
                self._concurrent_edits(
                    ds_dir, "Edited during ingest", "Edited ingest summary", "edited, ingest"
                )
            return real_commit(**kwargs)

        with mock.patch("omicsds.ingest._commit_bundles", side_effect=wrapper):
            result = ingest_downloaded_component(
                self.lib, ds_id, "raw", source, home=self.home
            )
        self.assertFalse(result["dry_run"])
        self.assertEqual(called["count"], 1)
        self._assert_merged_metadata(
            ds_dir, "Edited during ingest", "Edited ingest summary", ["edited", "ingest"],
            expected_raw_path="raw/reads.fastq",
        )
        self.assertFalse((self.lib / "staging" / "downloads").exists() and any((self.lib / "staging" / "downloads").iterdir()))

    def test_download_aborts_cleanly_when_dataset_disappears_during_transfer(self):
        payload = b"x" * 1024
        base, _holder = self.start_http(payload)
        ds_id = "SYN-GONE"
        ds_dir = make_dataset(
            self.lib, ds_id, components=[make_component("raw")],
            downloads=[{
                "component_id": "raw", "path": "raw/data.bin", "url": base + "/data.bin",
                "size_bytes": len(payload), "sha256": sha256(payload),
            }],
        )
        job_file = self.root / "jobs" / "gone.json"

        def opener_factory(proxy_info):
            shutil.rmtree(ds_dir)
            return urllib.request.build_opener(urllib.request.ProxyHandler({}))

        with self.assertRaises(DownloadError) as ctx:
            run_download_job(
                self.lib, ds_id, ["raw"], home=self.home, job_file=job_file,
                opener_factory=opener_factory,
            )
        self.assertIn("被移除", str(ctx.exception))
        self.assertFalse(ds_dir.exists())
        failed = json.loads(job_file.read_text(encoding="utf-8"))
        self.assertEqual(failed["status"], "failed")
        self.assertFalse(failed["resumable"])
        self.assertIsNone(failed["result"])
        self.assertFalse((self.lib / "staging" / "downloads" / failed["id"]).exists())
        self.assertFalse((self.lib / "staging" / "downloads").exists() and any((self.lib / "staging" / "downloads").iterdir()))

    def test_download_aborts_cleanly_when_target_component_is_removed_during_transfer(self):
        payload = b"y" * 1024
        base, _holder = self.start_http(payload)
        ds_id = "SYN-COMP-GONE"
        ds_dir = make_dataset(
            self.lib, ds_id, components=[make_component("raw"), make_component("other")],
            downloads=[{
                "component_id": "raw", "path": "raw/data.bin", "url": base + "/data.bin",
                "size_bytes": len(payload), "sha256": sha256(payload),
            }],
        )
        job_file = self.root / "jobs" / "comp-gone.json"

        def opener_factory(proxy_info):
            mutate_components(ds_dir, lambda rows: rows.__setitem__(slice(None), [r for r in rows if r["component_id"] != "raw"]))
            return urllib.request.build_opener(urllib.request.ProxyHandler({}))

        with self.assertRaises(DownloadError) as ctx:
            run_download_job(
                self.lib, ds_id, ["raw"], home=self.home, job_file=job_file,
                opener_factory=opener_factory,
            )
        self.assertIn("目标组件已被删除", str(ctx.exception))
        self.assertFalse((ds_dir / "bundles").exists() and any((ds_dir / "bundles").iterdir()))
        self.assertFalse((ds_dir / COMPONENT_FILES_NAME).exists())
        failed = json.loads(job_file.read_text(encoding="utf-8"))
        self.assertEqual(failed["status"], "failed")
        self.assertFalse(failed["resumable"])
        self.assertFalse((self.lib / "staging" / "downloads" / failed["id"]).exists())
        with open(ds_dir / "components.tsv", "r", encoding="utf-8-sig", newline="") as fh:
            remaining = [row["component_id"] for row in csv.DictReader(fh, delimiter="\t")]
        self.assertEqual(remaining, ["other"])


# ---------------------------------------------------------------------------
# F4: CLI/backend deletion gate + download conflict check
# ---------------------------------------------------------------------------


class DownloadDeletionGateTest(_SafetyBase):
    def _delete_fixture(self, ds_id: str = "SYN-DELETE-GATE"):
        comps = [
            make_component("comp-a", local_status="downloaded", bundle_id="b1", local_dir="a", local_size_gib="0.1"),
            make_component("comp-b", local_status="not_downloaded"),
        ]
        ds_dir = make_dataset(
            self.lib, ds_id, components=comps, downloads=[],
            bundles=[("b1", {"a/file.bin": b"owned-data"})],
            ownership=[{"component_id": "comp-a", "bundle_id": "b1", "path": "a/file.bin"}],
        )
        return ds_dir

    def _write_job(self, job_id: str, status: str, ds_id: str, components: list[str], lib: Path | None = None):
        jobs = self.home / "download-jobs"
        jobs.mkdir(parents=True, exist_ok=True)
        job = {
            "schema": "omics-download-job/v1", "id": job_id,
            "library_id": "LIB-SYN", "library_root": str((lib or self.lib).resolve()),
            "dataset_id": ds_id, "component_ids": components, "status": status,
        }
        (jobs / f"{job_id}.json").write_text(json.dumps(job), encoding="utf-8")
        return jobs / f"{job_id}.json"

    def test_cli_delete_rejected_for_running_and_paused_jobs_without_residue(self):
        ds_id = "SYN-DELETE-GATE"
        ds_dir = self._delete_fixture(ds_id)
        job_file = self._write_job("dl-active", "running", ds_id, ["comp-a"])
        original_job = job_file.read_bytes()

        for status in ("running", "paused"):
            with self.subTest(status=status, operation="dataset"):
                job = json.loads(original_job)
                job["status"] = status
                job_file.write_text(json.dumps(job), encoding="utf-8")
                code, _out, err = self.run_cli(
                    ["delete", "dataset", ds_id, "--library", str(self.lib), "--yes", "--json"]
                )
                self.assertEqual(code, 1)
                self.assertIn("下载任务", err)
                self.assertIn("dl-active", err)
                self.assertTrue(ds_dir.exists())
                self.assertEqual((ds_dir / "bundles" / "b1" / "files" / "a" / "file.bin").read_bytes(), b"owned-data")
                self.assertEqual(list_trash(self.lib), [])

            with self.subTest(status=status, operation="content"):
                job = json.loads(original_job)
                job["status"] = status
                job_file.write_text(json.dumps(job), encoding="utf-8")
                code, _out, err = self.run_cli(
                    ["delete", "content", ds_id, "--library", str(self.lib),
                     "--component", "comp-a", "--yes", "--json"]
                )
                self.assertEqual(code, 1)
                self.assertIn("下载任务", err)
                self.assertIn("dl-active", err)
                self.assertTrue((ds_dir / "bundles" / "b1" / "files" / "a" / "file.bin").exists())

        # Rejected attempts must not create failed-task records or new staging.
        self.assertEqual(sorted(p.name for p in (self.home / "download-jobs").iterdir()), ["dl-active.json"])
        staging = self.lib / "staging" / "downloads"
        self.assertFalse(staging.exists() and any(staging.iterdir()))
        self.assertFalse(os.path.lexists(self.lib / ".omics-library" / "trash"))

    def test_cli_delete_rejected_for_paused_job_with_cross_library_same_dataset_allowed(self):
        ds_id = "SYN-CROSS-LIB"
        ds_dir = self._delete_fixture(ds_id)
        other_lib = make_library(self.root / "other-lib", library_id="LIB-OTHER")
        # A paused job in a *different* library with the same dataset id/component must not block.
        self._write_job("dl-other", "paused", ds_id, ["comp-a"], lib=other_lib)
        code, _out, err = self.run_cli(
            ["delete", "dataset", ds_id, "--library", str(self.lib), "--yes", "--json"]
        )
        self.assertEqual(code, 0, err)
        self.assertFalse(ds_dir.exists())
        self.assertEqual(len(list_trash(self.lib)), 1)
        self.assertEqual(len(list_trash(other_lib)), 0)

    def test_download_start_refuses_conflicting_active_job_for_same_library_and_component(self):
        payload = b"conflict-payload"
        base, holder = self.start_http(payload)
        ds_id = "SYN-DL-CONFLICT"
        make_dataset(
            self.lib, ds_id, components=[make_component("raw"), make_component("other")],
            downloads=[{
                "component_id": "raw", "path": "raw/data.bin", "url": base + "/data.bin",
                "size_bytes": len(payload), "sha256": sha256(payload),
            }],
        )
        job_file = self.root / "jobs" / "new-download.json"
        for status in ("running", "paused", "queued"):
            with self.subTest(status=status):
                active_file = self._write_job(f"dl-conflict-{status}", status, ds_id, ["raw"])
                with self.assertRaises(DownloadError) as ctx:
                    run_download_job(
                        self.lib, ds_id, ["raw"], home=self.home, job_file=job_file,
                        opener_factory=lambda info: urllib.request.build_opener(urllib.request.ProxyHandler({})),
                    )
                message = str(ctx.exception)
                self.assertIn("下载任务", message)
                self.assertIn(f"dl-conflict-{status}", message)
                self.assertFalse(job_file.exists())
                self.assertEqual(holder["requests"], [])
                active_file.unlink()

        # A same-id dataset in another library must not be blocked by this library's active job.
        other_lib = make_library(self.root / "other-lib", library_id="LIB-OTHER")
        other_base, _other_holder = self.start_http(payload)
        make_dataset(
            other_lib, ds_id, components=[make_component("raw")],
            downloads=[{
                "component_id": "raw", "path": "raw/data.bin", "url": other_base + "/data.bin",
                "size_bytes": len(payload), "sha256": sha256(payload),
            }],
        )
        job = run_download_job(
            other_lib, ds_id, ["raw"], home=self.home,
            opener_factory=lambda info: urllib.request.build_opener(urllib.request.ProxyHandler({})),
        )
        self.assertEqual(job["status"], "done")

    def test_download_different_component_same_dataset_is_not_blocked_by_active_job(self):
        payload = b"different-component"
        base, _holder = self.start_http(payload)
        ds_id = "SYN-DL-OTHER"
        make_dataset(
            self.lib, ds_id, components=[make_component("raw"), make_component("other")],
            downloads=[
                {"component_id": "raw", "path": "raw/data.bin", "url": base + "/data.bin",
                 "size_bytes": len(payload), "sha256": sha256(payload)},
                {"component_id": "other", "path": "other/data.bin", "url": base + "/data.bin",
                 "size_bytes": len(payload), "sha256": sha256(payload)},
            ],
        )
        self._write_job("dl-other-component", "running", ds_id, ["other"])
        job = run_download_job(
            self.lib, ds_id, ["raw"], home=self.home,
            opener_factory=lambda info: urllib.request.build_opener(urllib.request.ProxyHandler({})),
        )
        self.assertEqual(job["status"], "done")


# ---------------------------------------------------------------------------
# F5: bundle keeps minimal structure when inactive ownership rows remain
# ---------------------------------------------------------------------------


class BundleRetentionTest(_SafetyBase):
    def test_delete_component_keeps_bundle_when_inactive_ownership_rows_remain(self):
        ds_id = "SYN-RESIDUAL"
        comps = [
            make_component("comp-a", local_status="downloaded", bundle_id="b1", local_dir="a", local_size_gib="0.1"),
            make_component("comp-b", local_status="not_downloaded"),
        ]
        ds_dir = make_dataset(
            self.lib, ds_id, components=comps, downloads=[],
            bundles=[("b1", {"a/file.bin": b"AAAA"})],
            ownership=[
                {"component_id": "comp-a", "bundle_id": "b1", "path": "a/file.bin"},
                {"component_id": "comp-b", "bundle_id": "b1", "path": "old/stale.bin"},
            ],
        )
        preview = preview_content_delete(self.lib, ds_id, "comp-a")
        self.assertTrue(preview["can_delete"])
        result = delete_component_content(self.lib, ds_id, "comp-a", yes=True)

        self.assertEqual(result["removed_bundles"], [])
        bundle_dir = ds_dir / "bundles" / "b1"
        self.assertTrue(bundle_dir.is_dir())
        self.assertTrue((bundle_dir / "manifest.tsv").is_file())
        self.assertTrue((bundle_dir / "bundle.yaml").is_file())
        self.assertFalse((bundle_dir / "files" / "a" / "file.bin").exists())
        self.assertEqual(read_component_files(ds_dir), [
            {"component_id": "comp-b", "bundle_id": "b1", "path": "old/stale.bin"}
        ])
        with open(bundle_dir / "manifest.tsv", "r", encoding="utf-8", newline="") as fh:
            self.assertEqual(list(csv.DictReader(fh, delimiter="\t")), [])
        self.assertTrue(any("保留" in item and "归属" in item for item in result["warnings"]), result["warnings"])
        with open(ds_dir / "components.tsv", "r", encoding="utf-8", newline="") as fh:
            rows = {row["component_id"]: row for row in csv.DictReader(fh, delimiter="\t")}
        self.assertEqual(rows["comp-a"]["local_status"], "not_downloaded")
        self.assertEqual(rows["comp-b"]["local_status"], "not_downloaded")

    def test_content_delete_size_gib_counts_remaining_partial_components(self):
        ds_id = "SYN-SIZE-PARTIAL"
        comps = [
            make_component("comp-a", local_status="downloaded", bundle_id="b1", local_dir="a", local_size_gib="0.5"),
            make_component("comp-b", local_status="partial", bundle_id="b2", local_dir="b", local_size_gib="1.25"),
        ]
        ds_dir = make_dataset(
            self.lib, ds_id, components=comps, downloads=[],
            bundles=[("b1", {"a/file.bin": b"AAAA"}), ("b2", {"b/file.bin": b"BBBB"})],
            ownership=[
                {"component_id": "comp-a", "bundle_id": "b1", "path": "a/file.bin"},
                {"component_id": "comp-b", "bundle_id": "b2", "path": "b/file.bin"},
            ],
        )
        delete_component_content(self.lib, ds_id, "comp-a", yes=True)
        saved = load_yaml(ds_dir / "dataset.yaml")
        self.assertEqual(saved["local_state"], "partial")
        self.assertEqual(saved["size_gib"], 1.25)


# ---------------------------------------------------------------------------
# SEC-05: ingest/migration refuse source junctions
# ---------------------------------------------------------------------------


class SourceJunctionTest(_SafetyBase):
    def test_ingest_rejects_junction_in_source_and_root(self):
        ds_id = "SYN-INGEST-JUNCTION"
        ds_dir = make_dataset(self.lib, ds_id, components=[make_component("raw")], downloads=[])
        outside = self.root / "outside"
        outside.mkdir()
        (outside / "not_requested.txt").write_bytes(b"outside-secret")
        source = self.root / "source"
        (source / "real").mkdir(parents=True)
        (source / "real" / "ok.txt").write_bytes(b"requested")
        self.junction(source / "extra", outside)

        with self.assertRaises(IngestError) as ctx:
            _collect_source_items(source)
        self.assertTrue(any(word in str(ctx.exception) for word in ("符号链接", "联接点", "junction")))
        before_components = (ds_dir / "components.tsv").read_bytes()
        before_dataset = (ds_dir / "dataset.yaml").read_bytes()
        with self.assertRaises(IngestError):
            ingest_downloaded_component(self.lib, ds_id, "raw", source, home=self.home)
        self.assertEqual((ds_dir / "components.tsv").read_bytes(), before_components)
        self.assertEqual((ds_dir / "dataset.yaml").read_bytes(), before_dataset)
        self.assertFalse((ds_dir / "bundles").exists())
        self.assertFalse((ds_dir / COMPONENT_FILES_NAME).exists())
        self.assertEqual((outside / "not_requested.txt").read_bytes(), b"outside-secret")

        # Source root itself being a junction is refused before resolve() can follow it.
        root_link = self.root / "source-root-link"
        self.junction(root_link, source)
        with self.assertRaises(IngestError):
            _collect_source_items(root_link)
        with self.assertRaises(IngestError):
            ingest_downloaded_component(self.lib, ds_id, "raw", root_link, home=self.home)
        self.assertFalse((ds_dir / "bundles").exists())

    def test_transfer_copy_source_refuses_junction(self):
        source = self.root / "migrate-source"
        (source / "real").mkdir(parents=True)
        (source / "real" / "ok.txt").write_bytes(b"requested")
        outside = self.root / "migrate-outside"
        outside.mkdir()
        (outside / "not_requested.txt").write_bytes(b"outside-secret")
        self.junction(source / "extra", outside)
        dst = self.root / "migrate-dst"
        with self.assertRaises(TransferError):
            _copy_source(source, dst, PurePosixPath("pkg"), [], True)
        self.assertFalse((dst / "extra" / "not_requested.txt").exists())
        self.assertEqual((outside / "not_requested.txt").read_bytes(), b"outside-secret")


# ---------------------------------------------------------------------------
# S2: required data_type, README regeneration, atomic write, URL hygiene
# ---------------------------------------------------------------------------


class MetadataConsistencyTest(_SafetyBase):
    def test_edit_rejects_clearing_data_type_and_rebuilds_readme(self):
        ds_id = "SYN-EDIT"
        comps = [make_component("raw", local_status="not_downloaded")]
        ds_dir = make_dataset(
            self.lib, ds_id, components=comps,
            dataset_extra={"title": "Old title", "summary": "Old summary", "data_type": "bulk RNA-seq"},
        )
        update_dataset_metadata(self.lib, ds_id, {
            "title": "New title", "summary": "New summary", "data_type": "spatial transcriptomics",
        })
        readme = (ds_dir / "README.md").read_text(encoding="utf-8")
        self.assertIn("New title", readme)
        self.assertIn("New summary", readme)
        self.assertNotIn("Old title", readme)
        self.assertNotIn("Old summary", readme)
        saved = load_yaml(ds_dir / "dataset.yaml")
        self.assertEqual(saved["data_type"], "spatial transcriptomics")
        before_yaml = (ds_dir / "dataset.yaml").read_bytes()
        before_readme = (ds_dir / "README.md").read_bytes()
        for bad in ("", "   ", None):
            with self.subTest(bad=bad):
                with self.assertRaises(DatasetEditError):
                    update_dataset_metadata(self.lib, ds_id, {"data_type": bad})
                self.assertEqual((ds_dir / "dataset.yaml").read_bytes(), before_yaml)
                self.assertEqual((ds_dir / "README.md").read_bytes(), before_readme)

    def test_edit_readme_preserves_asset_table(self):
        ds_id = "SYN-EDIT-ASSET"
        ds_dir = make_dataset(
            self.lib, ds_id, components=[make_component("raw")],
            assets=[{"asset_id": "SYN-ASSET-B", "description": "Preserved asset", "status": "reusable"}],
            dataset_extra={"title": "Asset title", "summary": "Asset summary", "data_type": "bulk RNA-seq"},
        )
        update_dataset_metadata(self.lib, ds_id, {"title": "Asset title updated"})
        readme = (ds_dir / "README.md").read_text(encoding="utf-8")
        self.assertIn("Asset title updated", readme)
        self.assertIn("SYN-ASSET-B", readme)
        self.assertIn("Preserved asset", readme)

    def test_asset_add_rebuilds_referenced_dataset_readme(self):
        ds_id = "SYN-ASSET-DS"
        ds_dir = make_dataset(
            self.lib, ds_id, components=[make_component("raw")],
            dataset_extra={"title": "Current dataset title", "summary": "Current dataset summary"},
        )
        # Simulate a stale README (e.g. produced by an older version before edit rebuilt it).
        (ds_dir / "README.md").write_text("# STALE TITLE\n\nSTALE SUMMARY\n", encoding="utf-8")
        src = self.root / "asset-source"
        src.mkdir()
        (src / "filtered.h5ad").write_bytes(b"filtered-content")
        result = add_derived_asset(
            self.lib, src, asset_id="ART-SYN-1", title="Filtered object",
            description="QC-filtered synthetic object", asset_type="filtered_h5ad",
            derived_from=[ds_id], project="demo", run="r1", fmt="h5ad",
        )
        self.assertEqual(result["asset_id"], "ART-SYN-1")
        readme = (ds_dir / "README.md").read_text(encoding="utf-8")
        self.assertIn("Current dataset title", readme)
        self.assertIn("Current dataset summary", readme)
        self.assertIn("ART-SYN-1", readme)
        self.assertIn("QC-filtered synthetic object", readme)
        self.assertNotIn("STALE TITLE", readme)
        self.assertNotIn("STALE SUMMARY", readme)

    def test_atomic_write_text_uses_unique_temp_files_and_cleans_up(self):
        work = self.root / "atomic-work"
        work.mkdir()
        target = work / "meta.txt"
        target.write_text("initial", encoding="utf-8")
        values = [f"writer-{index}-" + ("x" * 200) + "\n" for index in range(8)]
        barrier = threading.Barrier(len(values))
        errors: list[BaseException] = []

        def writer(value: str) -> None:
            try:
                barrier.wait(timeout=10)
                for _ in range(4):
                    atomic_write_text(target, value)
            except BaseException as exc:  # pragma: no cover - failure diagnostics
                errors.append(exc)

        threads = [threading.Thread(target=writer, args=(value,)) for value in values]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=20)
        self.assertEqual(errors, [])
        self.assertIn(target.read_text(encoding="utf-8"), values)
        self.assertEqual(sorted(p.name for p in work.iterdir()), ["meta.txt"])

        failing = work / "failing.txt"
        failing.write_text("old", encoding="utf-8")
        with mock.patch("omicsds.util.os.replace", side_effect=OSError("simulated replace failure")):
            with self.assertRaises(OSError):
                atomic_write_text(failing, "new")
        self.assertEqual(failing.read_text(encoding="utf-8"), "old")
        self.assertEqual(sorted(p.name for p in work.iterdir()), ["failing.txt", "meta.txt"])

    def test_static_url_rejects_userinfo_and_redacts_query_tokens(self):
        manifest_dir = self.root / "url-manifest"
        manifest_dir.mkdir()

        def write_manifest(url: str) -> None:
            with open(manifest_dir / "downloads.tsv", "w", encoding="utf-8", newline="") as fh:
                writer = csv.DictWriter(fh, fieldnames=DOWNLOAD_FIELDS, delimiter="\t", lineterminator="\n")
                writer.writeheader()
                writer.writerow({"component_id": "raw", "path": "a.bin", "url": url, "size_bytes": "", "sha256": ""})

        write_manifest("https://alice:s3cr3t-pass@example.org/a.bin")
        with self.assertRaises(DownloadError) as ctx:
            read_download_manifest(manifest_dir)
        message = str(ctx.exception)
        self.assertNotIn("alice", message)
        self.assertNotIn("s3cr3t-pass", message)
        self.assertIn("用户信息", message)

        # Legal query URLs remain accepted and unchanged (they may be signed links).
        legal = "https://example.org/a.bin?token=ALLOWED_TOKEN&part=1#section"
        write_manifest(legal)
        rows = read_download_manifest(manifest_dir)
        self.assertEqual(rows[0]["url"], legal)

        with self.assertRaises(DownloadError) as ctx:
            _validate_download_url(
                "ftp://alice:s3cr3t-pass@example.org/a.bin?token=FAKE_TOKEN#frag", "test"
            )
        message = str(ctx.exception)
        for secret in ("alice", "s3cr3t-pass", "FAKE_TOKEN", "frag"):
            self.assertNotIn(secret, message)
        self.assertIn("仅支持 http/https", message)

        safe = _safe_text("下载失败 https://example.org/a.bin?token=FAKE_TOKEN#secret-fragment")
        self.assertNotIn("FAKE_TOKEN", safe)
        self.assertNotIn("secret-fragment", safe)
        self.assertIn("https://example.org/a.bin", safe)
        self.assertIn("下载失败", safe)
        self.assertEqual(
            _validate_download_url(legal, "test"),
            legal,
        )


if __name__ == "__main__":
    unittest.main()
