# -*- coding: utf-8 -*-
"""Round 14 backend checks: permanent trash purge and CLI confirmation behavior."""

from __future__ import annotations

import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path

from omicsds.catalog import load_catalog
from omicsds.cli import main
from omicsds.library import create_library
from omicsds.removal import RemovalError, delete_dataset, list_trash, purge_trash
from omicsds.util import dump_yaml


class PurgeTrashTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.lib = self.root / "Lib"
        create_library(self.lib, "Synthetic purge library", home=self.home)

    def tearDown(self):
        self.tmp.cleanup()

    def make_dataset(self, dataset_id: str) -> None:
        ds = self.lib / "datasets" / "public" / dataset_id
        ds.mkdir(parents=True, exist_ok=True)
        dump_yaml(ds / "dataset.yaml", {
            "schema": "omics-dataset/v1", "id": dataset_id, "title": f"Synthetic {dataset_id}",
            "origin": "public", "source": "Local test", "local_state": "not_downloaded", "size_gib": 0.0,
        })
        fields = ["component_id", "name", "type", "purpose", "purpose_short", "scope", "local_status",
                  "bundle_id", "local_dir", "local_size_gib", "source_url", "notes"]
        (ds / "components.tsv").write_text(
            "\t".join(fields) + "\n"
            + "\t".join(["comp-1", "Synthetic content", "other", "测试", "测试", "", "not_downloaded", "", "", "", "", ""]) + "\n",
            encoding="utf-8",
        )
        (ds / "downloads.tsv").write_text("component_id\tpath\turl\tsize_bytes\tsha256\n", encoding="utf-8")
        (ds / "README.md").write_text(f"# {dataset_id}\n", encoding="utf-8")

    def invoke(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = main(["--home", str(self.home), *argv])
        return code, out.getvalue(), err.getvalue()

    def test_purge_requires_yes_and_removes_only_trash_shells(self):
        self.make_dataset("SYN-A")
        self.make_dataset("SYN-B")
        first = delete_dataset(self.lib, "SYN-A", yes=True)
        second = delete_dataset(self.lib, "SYN-B", yes=True)
        self.assertEqual(len(list_trash(self.lib)), 2)
        trash_root = self.lib / ".omics-library" / "trash"
        (trash_root / "ORPHAN-CORRUPT").mkdir()  # no trash.yaml: still belongs to the trash and must be emptied
        with self.assertRaises(RemovalError):
            purge_trash(self.lib, yes=False)
        self.assertEqual(len(list_trash(self.lib)), 2)
        single = purge_trash(self.lib, trash_id=first["trash_entry"]["trash_id"], yes=True)
        self.assertTrue(single["purged"])
        self.assertEqual(single["removed_count"], 1)
        self.assertEqual([entry["dataset_id"] for entry in list_trash(self.lib)], ["SYN-B"])
        # CLI requires explicit --yes, then clears the remaining shell, corrupt entry and refreshes cache.
        code, out, err = self.invoke("trash", "purge", "--library", str(self.lib), "--json")
        self.assertNotEqual(code, 0)
        self.assertIn("--yes", err)
        self.assertEqual(len(list_trash(self.lib)), 1)
        code, out, err = self.invoke("trash", "purge", "--library", str(self.lib), "--yes", "--json")
        self.assertEqual(code, 0, err + out)
        payload = json.loads(out)
        self.assertTrue(payload["purged"])
        self.assertEqual(payload["removed_count"], 2)
        self.assertEqual(list_trash(self.lib), [])
        self.assertEqual(list(trash_root.iterdir()), [])
        self.assertEqual(load_catalog(self.home).get("recycle_bin"), [])
        # The deleted dataset content is gone; untouched dataset directories remain absent.
        self.assertFalse((self.lib / "datasets" / "public" / "SYN-A").exists())
        self.assertFalse((self.lib / "datasets" / "public" / "SYN-B").exists())
        self.assertTrue((self.lib / ".omics-library" / "library.yaml").exists())
        self.assertFalse((self.root / "outside").exists())
        # A second single-entry purge of the already removed id fails safely.
        with self.assertRaises(RemovalError):
            purge_trash(self.lib, trash_id=second["trash_entry"]["trash_id"], yes=True)


if __name__ == "__main__":
    unittest.main()
