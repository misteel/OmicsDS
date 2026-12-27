# -*- coding: utf-8 -*-
"""Unit tests for per-component file ownership metadata."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from omicsds.component_files import (
    COMPONENT_FILES_NAME,
    ComponentFilesError,
    files_for_component,
    read_component_files,
    write_component_files,
)


class ComponentFilesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.ds = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_missing_or_header_only_means_no_rows(self):
        self.assertEqual(read_component_files(self.ds), [])
        (self.ds / COMPONENT_FILES_NAME).write_text("component_id\tbundle_id\tpath\n", encoding="utf-8")
        self.assertEqual(read_component_files(self.ds), [])

    def test_roundtrip_and_shared_file_references(self):
        rows = [
            {"component_id": "comp-a", "bundle_id": "bundle-1", "path": "processed/matrix.tsv"},
            {"component_id": "comp-a", "bundle_id": "bundle-1", "path": "processed/shared.tsv"},
            {"component_id": "comp-b", "bundle_id": "bundle-1", "path": "processed/shared.tsv"},
        ]
        write_component_files(self.ds, rows)
        self.assertEqual(read_component_files(self.ds), rows)
        self.assertEqual(len(files_for_component(rows, "comp-a")), 2)
        self.assertEqual(files_for_component(rows, "comp-b"), [rows[2]])
        self.assertEqual(files_for_component(rows, "comp-a", "other-bundle"), [])
        text = (self.ds / COMPONENT_FILES_NAME).read_text(encoding="utf-8")
        self.assertEqual(text.splitlines()[0], "component_id\tbundle_id\tpath")

    def test_invalid_paths_and_duplicates_rejected(self):
        bad_rows = [
            ("../escape", "parent traversal"),
            ("/absolute", "absolute path"),
            ("a\\b", "backslash"),
            ("C:/drive", "colon/drive"),
            ("a//b", "empty segment"),
            ("a/./b", "dot segment"),
            ("a/b/", "trailing slash"),
            (" a/b", "leading whitespace"),
        ]
        for path, label in bad_rows:
            with self.subTest(label=label):
                with self.assertRaises(ComponentFilesError):
                    write_component_files(self.ds, [{"component_id": "comp-a", "bundle_id": "b", "path": path}])
        good = {"component_id": "comp-a", "bundle_id": "bundle-1", "path": "processed/matrix.tsv"}
        with self.assertRaises(ComponentFilesError):
            write_component_files(self.ds, [good, dict(good)])
        # read() also rejects duplicate rows and malformed headers with row-numbered errors
        (self.ds / COMPONENT_FILES_NAME).write_text(
            "component_id\tbundle_id\tpath\n"
            "comp-a\tbundle-1\tprocessed/matrix.tsv\n"
            "comp-a\tbundle-1\tprocessed/matrix.tsv\n",
            encoding="utf-8",
        )
        with self.assertRaises(ComponentFilesError):
            read_component_files(self.ds)
        (self.ds / COMPONENT_FILES_NAME).write_text("component_id\tpath\ncomp-a\tx\n", encoding="utf-8")
        with self.assertRaises(ComponentFilesError):
            read_component_files(self.ds)

    def test_writes_are_atomic_and_allow_next_download_to_replace_rows(self):
        write_component_files(self.ds, [
            {"component_id": "comp-a", "bundle_id": "old", "path": "a.bin"},
            {"component_id": "comp-b", "bundle_id": "keep", "path": "b.bin"},
        ])
        rows = [row for row in read_component_files(self.ds) if row["component_id"] != "comp-a"]
        rows.append({"component_id": "comp-a", "bundle_id": "new", "path": "a2.bin"})
        write_component_files(self.ds, rows)
        self.assertEqual(read_component_files(self.ds), [
            {"component_id": "comp-b", "bundle_id": "keep", "path": "b.bin"},
            {"component_id": "comp-a", "bundle_id": "new", "path": "a2.bin"},
        ])
        self.assertEqual([p.name for p in self.ds.iterdir()], [COMPONENT_FILES_NAME])


if __name__ == "__main__":
    unittest.main()
