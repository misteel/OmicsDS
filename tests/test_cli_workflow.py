# -*- coding: utf-8 -*-
"""End-to-end CLI workflow with synthetic fingerprints, a local HTTP server, and cache refresh."""

from __future__ import annotations

import contextlib
import csv
import hashlib
import io
import json
import os
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

from omicsds.catalog import load_catalog
from omicsds.cli import main
from omicsds.component_files import read_component_files
from omicsds.library import create_library
from omicsds.registry import catalog_cache_path
from omicsds.util import dump_yaml


def read_tsv(path: Path) -> list[dict]:
    with open(path, "r", encoding="utf-8", newline="") as fh:
        return list(csv.DictReader(fh, delimiter="\t"))


class _QuietHandler(BaseHTTPRequestHandler):
    routes: dict[str, bytes] = {}

    def log_message(self, format, *args):  # noqa: A002 - silence test server
        return

    def do_GET(self):  # noqa: N802 - http.server API
        if self.path not in self.routes:
            self.send_error(404)
            return
        data = self.routes[self.path]
        start = 0
        header = self.headers.get("Range")
        if header and header.startswith("bytes="):
            try:
                start = int(header[len("bytes="):].split("-", 1)[0] or "0")
            except ValueError:
                start = 0
            if start >= len(data):
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{len(data)}")
                self.end_headers()
                return
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {start}-{len(data) - 1}/{len(data)}")
            chunk = data[start:]
        else:
            self.send_response(200)
            chunk = data
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(len(chunk)))
        self.end_headers()
        self.wfile.write(chunk)


class CliWorkflowTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.lib = self.root / "Lib"
        self.routes = {
            "/matrix.tsv": ("gene\tvalue\ng1\t1\ng2\t2\n" * 64).encode("utf-8"),
            "/samples.tsv": ("sample\tgroup\ns1\tA\ns2\tB\n" * 32).encode("utf-8"),
        }
        _QuietHandler.routes = self.routes
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _QuietHandler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        base = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.env = mock.patch.dict(os.environ, {"OMICSDS_PROXY": "none", "NO_PROXY": "127.0.0.1,localhost"})
        self.env.start()
        create_library(self.lib, "Synthetic CLI library", home=self.home)
        ds = self.lib / "datasets" / "public" / "SYN-DL"
        ds.mkdir(parents=True, exist_ok=True)
        dataset = {
            "schema": "omics-dataset/v1", "id": "SYN-DL", "title": "Synthetic download workflow",
            "origin": "public", "source": "Local test", "data_type": "bulk RNA-seq", "assay": "RNA-seq",
            "species": "Homo sapiens", "summary": "Synthetic workflow fixture.", "local_state": "not_downloaded",
            "size_gib": 0.0, "source_urls": [base + "/matrix.tsv"],
        }
        dump_yaml(ds / "dataset.yaml", dataset)
        fields = [
            "component_id", "name", "type", "purpose", "purpose_short", "scope", "local_status",
            "bundle_id", "local_dir", "local_size_gib", "source_url", "notes",
        ]
        rows = [
            {
                "component_id": "comp-a", "name": "Downloadable counts", "type": "author_processed",
                "purpose": "用于合成测试的计数矩阵与样本表。", "purpose_short": "计数矩阵", "scope": "",
                "local_status": "not_downloaded", "bundle_id": "", "local_dir": "", "local_size_gib": "",
                "source_url": base + "/matrix.tsv", "notes": "",
            },
            {
                "component_id": "comp-b", "name": "Undocumented component", "type": "other",
                "purpose": "没有登记直接下载源的组件。", "purpose_short": "来源待补", "scope": "",
                "local_status": "not_downloaded", "bundle_id": "", "local_dir": "", "local_size_gib": "",
                "source_url": "https://example.invalid/landing-page", "notes": "",
            },
        ]
        with open(ds / "components.tsv", "w", encoding="utf-8", newline="") as fh:
            writer = csv.DictWriter(fh, fieldnames=fields, delimiter="\t", lineterminator="\n")
            writer.writeheader()
            writer.writerows(rows)
        with open(ds / "downloads.tsv", "w", encoding="utf-8", newline="") as fh:
            writer = csv.DictWriter(fh, fieldnames=["component_id", "path", "url", "size_bytes", "sha256"], delimiter="\t", lineterminator="\n")
            writer.writeheader()
            for name, rel in (("matrix.tsv", "processed/matrix.tsv"), ("samples.tsv", "processed/samples.tsv")):
                data = self.routes["/" + name]
                writer.writerow({
                    "component_id": "comp-a", "path": rel, "url": base + "/" + name,
                    "size_bytes": len(data), "sha256": hashlib.sha256(data).hexdigest(),
                })
        (ds / "README.md").write_text("# SYN-DL\n", encoding="utf-8")
        # A derived asset must survive dataset deletion and appear in the preview.
        asset_dir = self.lib / "derived" / "AS-1"
        asset_dir.mkdir(parents=True, exist_ok=True)
        dump_yaml(asset_dir / "asset.yaml", {
            "schema": "omics-derived-asset/v1", "id": "AS-1", "title": "Reusable summary",
            "derived_from": ["SYN-DL"], "status": "validated",
        })

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.env.stop()
        self.tmp.cleanup()

    def invoke(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = main(["--home", str(self.home), *argv])
        return code, out.getvalue(), err.getvalue()

    def invoke_json(self, *argv):
        code, out, err = self.invoke(*argv, "--json")
        self.assertEqual(code, 0, f"CLI failed: {err}\n{out}")
        return json.loads(out)

    def dataset_dir(self):
        return self.lib / "datasets" / "public" / "SYN-DL"

    def test_download_delete_restore_workflow_and_cache_sync(self):
        downloaded = self.invoke_json("download", "SYN-DL", "--library", str(self.lib), "--component", "comp-a")
        self.assertEqual(downloaded["status"], "done")
        self.assertEqual(downloaded["proxy"]["mode"], "none")
        self.assertEqual(downloaded["result"]["component_ids"], ["comp-a"])
        self.assertEqual(downloaded["result"]["bundle_ids"]["comp-a"][:3], "dl-")
        ds = self.dataset_dir()
        comp_rows = read_tsv(ds / "components.tsv")
        comp_a = next(row for row in comp_rows if row["component_id"] == "comp-a")
        self.assertEqual(comp_a["local_status"], "downloaded")
        self.assertEqual(comp_a["local_dir"], "processed")
        bundle_id = comp_a["bundle_id"]
        bundle = ds / "bundles" / bundle_id
        self.assertEqual((bundle / "files" / "processed" / "matrix.tsv").read_bytes(), self.routes["/matrix.tsv"])
        with open(bundle / "manifest.tsv", encoding="utf-8", newline="") as fh:
            manifest = list(csv.DictReader(fh, delimiter="\t"))
        self.assertEqual({row["path"] for row in manifest}, {"processed/matrix.tsv", "processed/samples.tsv"})
        self.assertTrue(all(len(row["sha256"]) == 64 for row in manifest))
        ownership = read_component_files(ds)
        self.assertEqual(
            [(row["component_id"], row["bundle_id"], row["path"]) for row in ownership],
            [
                ("comp-a", bundle_id, "processed/matrix.tsv"),
                ("comp-a", bundle_id, "processed/samples.tsv"),
            ],
        )
        self.assertTrue((ds / "downloads.tsv").exists())
        cat = load_catalog(self.home)
        ds_rec = next(d for d in cat["datasets"] if d["dataset_id"] == "SYN-DL")
        self.assertEqual(ds_rec["local_state"], "partial")
        comp_rec = next(c for c in ds_rec["components"] if c["component_id"] == "comp-a")
        self.assertEqual(comp_rec["download_file_count"], 2)
        self.assertEqual(comp_rec["download_hash_count"], 2)
        self.assertNotIn("download_paths", comp_rec)
        self.assertNotIn("downloads", ds_rec)
        self.assertEqual(comp_rec["owned_file_count"], 2)
        self.assertEqual(set(comp_rec["owned_file_paths"]), {"processed/matrix.tsv", "processed/samples.tsv"})
        self.assertIn("recycle_bin", cat)

        # No deletion happens without explicit --yes.
        code, out, err = self.invoke("delete", "content", "SYN-DL", "--library", str(self.lib), "--component", "comp-a")
        self.assertNotEqual(code, 0)
        self.assertIn("--yes", err)
        self.assertTrue((bundle / "files" / "processed" / "matrix.tsv").exists())

        preview = self.invoke_json("delete", "content", "SYN-DL", "--library", str(self.lib), "--component", "comp-a", "--dry-run")
        self.assertTrue(preview["can_delete"])
        self.assertEqual([item["component_id"] for item in preview["affected_components"]], ["comp-a"])
        self.assertEqual(preview["estimated_files"], 2)
        removed = self.invoke_json("delete", "content", "SYN-DL", "--library", str(self.lib), "--component", "comp-a", "--yes")
        self.assertTrue(removed["deleted"])
        self.assertFalse(bundle.exists())
        comp_rows = read_tsv(ds / "components.tsv")
        comp_a = next(row for row in comp_rows if row["component_id"] == "comp-a")
        self.assertEqual(comp_a["local_status"], "not_downloaded")
        self.assertEqual(comp_a["bundle_id"], "")
        self.assertEqual(read_component_files(ds), [])
        self.assertTrue((ds / "downloads.tsv").exists())

        # --all selects only the component with a registered download manifest.
        all_job = self.invoke_json("download", "SYN-DL", "--library", str(self.lib), "--all")
        self.assertEqual(all_job["result"]["component_ids"], ["comp-a"])
        self.assertTrue((ds / "downloads.tsv").exists())

        ds_preview = self.invoke_json("delete", "dataset", "SYN-DL", "--library", str(self.lib), "--dry-run")
        self.assertTrue(ds_preview["can_delete"])
        self.assertEqual(ds_preview["bundle_count"], 1)
        self.assertEqual(len(ds_preview["derived_assets"]), 1)
        self.assertTrue((self.lib / "derived" / "AS-1" / "asset.yaml").exists())
        trashed = self.invoke_json("delete", "dataset", "SYN-DL", "--library", str(self.lib), "--yes")
        self.assertTrue(trashed["deleted"])
        trash_id = trashed["trash_entry"]["trash_id"]
        self.assertFalse(ds.exists())
        self.assertTrue((self.lib / "derived" / "AS-1" / "asset.yaml").exists())
        listing = self.invoke_json("trash", "list", "--library", str(self.lib))
        self.assertEqual([entry["trash_id"] for entry in listing["entries"]], [trash_id])
        cat = load_catalog(self.home)
        self.assertEqual(cat["datasets"], [])
        self.assertEqual(len(cat["recycle_bin"]), 1)
        self.assertEqual(cat["recycle_bin"][0]["library_id"], cat["libraries"][0]["id"])
        self.assertTrue(cat["recycle_bin"][0]["library_online"])
        shell = self.lib / ".omics-library" / "trash" / trash_id / "dataset"
        self.assertTrue((shell / "dataset.yaml").exists())
        self.assertTrue((shell / "downloads.tsv").exists())
        shell_rows = read_tsv(shell / "components.tsv")
        self.assertTrue(all(row["local_status"] == "not_downloaded" for row in shell_rows))
        self.assertFalse((shell / "bundles").exists())

        restored = self.invoke_json("trash", "restore", trash_id, "--library", str(self.lib))
        self.assertTrue(restored["restored"])
        self.assertTrue((ds / "components.tsv").exists())
        self.assertTrue((ds / "downloads.tsv").exists())
        self.assertFalse((ds / "bundles").exists())
        self.assertFalse((self.lib / ".omics-library" / "trash" / trash_id).exists())
        cat = load_catalog(self.home)
        self.assertEqual([d["dataset_id"] for d in cat["datasets"]], ["SYN-DL"])
        self.assertEqual(cat["recycle_bin"], [])
        self.assertEqual(cat["datasets"][0]["local_state"], "not_downloaded")
        restored_download = self.invoke_json("download", "SYN-DL", "--library", str(self.lib), "--all")
        self.assertEqual(restored_download["status"], "done")
        self.assertEqual(restored_download["result"]["component_ids"], ["comp-a"])
        self.assertTrue((self.dataset_dir() / "bundles" / restored_download["result"]["bundle_ids"]["comp-a"] / "manifest.tsv").exists())


if __name__ == "__main__":
    unittest.main()
