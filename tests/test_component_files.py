# -*- coding: utf-8 -*-
"""Unit tests for per-component file ownership metadata."""

from __future__ import annotations

import tempfile
import time
import unittest
from pathlib import Path

from omicsds.component_files import (
    COMPONENT_FILES_NAME,
    ComponentFilesError,
    content_roots_overlap,
    derive_component_root,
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

    def test_roundtrip_and_independent_component_files(self):
        rows = [
            {"component_id": "comp-a", "bundle_id": "bundle-1", "path": "processed/counts/matrix.tsv"},
            {"component_id": "comp-a", "bundle_id": "bundle-1", "path": "processed/counts/samples.tsv"},
            {"component_id": "comp-b", "bundle_id": "bundle-1", "path": "processed/annotation.tsv"},
        ]
        write_component_files(self.ds, rows)
        self.assertEqual(read_component_files(self.ds), rows)
        self.assertEqual(len(files_for_component(rows, "comp-a")), 2)
        self.assertEqual(files_for_component(rows, "comp-b"), [rows[2]])
        self.assertEqual(files_for_component(rows, "comp-a", "other-bundle"), [])
        text = (self.ds / COMPONENT_FILES_NAME).read_text(encoding="utf-8")
        self.assertEqual(text.splitlines()[0], "component_id\tbundle_id\tpath")
        # The same physical file cannot be claimed by a second component.
        with self.assertRaises(ComponentFilesError):
            write_component_files(self.ds, rows + [
                {"component_id": "comp-b", "bundle_id": "bundle-1", "path": "processed/counts/matrix.tsv"},
            ])
        (self.ds / COMPONENT_FILES_NAME).write_text(
            "component_id\tbundle_id\tpath\n"
            "comp-a\tbundle-1\tprocessed/counts/matrix.tsv\n"
            "comp-b\tbundle-1\tprocessed/counts/matrix.tsv\n",
            encoding="utf-8",
        )
        with self.assertRaises(ComponentFilesError):
            read_component_files(self.ds)

    def test_one_component_is_one_file_or_one_folder(self):
        self.assertEqual(
            derive_component_root(["shared/a.bin"]),
            {"path": "shared/a.bin", "kind": "file"},
        )
        self.assertEqual(
            derive_component_root(["counts/matrix.tsv", "counts/samples.tsv"]),
            {"path": "counts", "kind": "dir"},
        )
        self.assertEqual(
            derive_component_root(["counts/matrix.tsv", "counts/extra/sub/samples.tsv"]),
            {"path": "counts", "kind": "dir"},
        )
        self.assertEqual(
            derive_component_root(["left/a.bin", "right/b.bin"]),
            {"path": "", "kind": "dir"},
        )
        with self.assertRaises(ComponentFilesError):
            derive_component_root(["group/a.bin", "group/a.bin/child.bin"])
        # Lexical ordering can place siblings between a parent and its child
        # ("a" < "a-copy/x" < "a/child"), so ancestor checks must not rely on
        # adjacent sorted entries only.
        with self.assertRaises(ComponentFilesError):
            derive_component_root(["a", "a-copy/x", "a/child"])

    def test_large_component_root_validation_is_linear(self):
        paths = [f"run-{index:03d}/sample.fastq.gz" for index in range(20000)]
        started = time.perf_counter()
        self.assertEqual(
            derive_component_root(paths),
            {"path": "", "kind": "dir"},
        )
        self.assertLess(time.perf_counter() - started, 3.0)

    def test_sibling_content_roots_under_common_parent_are_allowed(self):
        # Two single-file components in the same parent folder own two distinct files.
        rows = [
            {"component_id": "comp-a", "bundle_id": "b1", "path": "shared/a.bin"},
            {"component_id": "comp-b", "bundle_id": "b1", "path": "shared/b.bin"},
            {"component_id": "comp-c", "bundle_id": "b1", "path": "folders/c/c1.bin"},
            {"component_id": "comp-c", "bundle_id": "b1", "path": "folders/c/c2.bin"},
            {"component_id": "comp-d", "bundle_id": "b1", "path": "folders/note.txt"},
        ]
        write_component_files(self.ds, rows)
        self.assertEqual(read_component_files(self.ds), rows)
        self.assertFalse(content_roots_overlap(
            {"path": "shared/a.bin", "kind": "file"},
            {"path": "shared/b.bin", "kind": "file"},
        ))
        self.assertFalse(content_roots_overlap(
            {"path": "folders/c", "kind": "dir"},
            {"path": "folders/note.txt", "kind": "file"},
        ))
        self.assertTrue(content_roots_overlap(
            {"path": "folders", "kind": "dir"},
            {"path": "folders/note.txt", "kind": "file"},
        ))

    def test_equal_nested_or_overlapping_component_roots_are_rejected(self):
        invalid = [
            # A multi-file component owns folder "shared"; another file lies inside it.
            [
                {"component_id": "comp-a", "bundle_id": "b1", "path": "shared/a1.bin"},
                {"component_id": "comp-a", "bundle_id": "b1", "path": "shared/a2.bin"},
                {"component_id": "comp-b", "bundle_id": "b1", "path": "shared/b.bin"},
            ],
            # Nested folders: parent content root contains child content root.
            [
                {"component_id": "comp-a", "bundle_id": "b1", "path": "group/a1.bin"},
                {"component_id": "comp-a", "bundle_id": "b1", "path": "group/a2.bin"},
                {"component_id": "comp-b", "bundle_id": "b1", "path": "group/sub/c1.bin"},
                {"component_id": "comp-b", "bundle_id": "b1", "path": "group/sub/c2.bin"},
            ],
            # Two folder components claiming the same folder.
            [
                {"component_id": "comp-a", "bundle_id": "b1", "path": "group/a1.bin"},
                {"component_id": "comp-a", "bundle_id": "b1", "path": "group/a2.bin"},
                {"component_id": "comp-b", "bundle_id": "b1", "path": "group/b1.bin"},
                {"component_id": "comp-b", "bundle_id": "b1", "path": "group/b2.bin"},
            ],
            # Files scattered across top-level folders mean the whole bundle root is
            # the component's folder; another component cannot live inside it.
            [
                {"component_id": "comp-a", "bundle_id": "b1", "path": "left/a.bin"},
                {"component_id": "comp-a", "bundle_id": "b1", "path": "right/a.bin"},
                {"component_id": "comp-b", "bundle_id": "b1", "path": "other/b.bin"},
            ],
        ]
        for rows in invalid:
            with self.subTest(components=[row["component_id"] for row in rows]):
                with self.assertRaises(ComponentFilesError):
                    write_component_files(self.ds, rows)
                text = "component_id\tbundle_id\tpath\n" + "".join(
                    f"{row['component_id']}\t{row['bundle_id']}\t{row['path']}\n" for row in rows
                )
                (self.ds / COMPONENT_FILES_NAME).write_text(text, encoding="utf-8")
                with self.assertRaises(ComponentFilesError):
                    read_component_files(self.ds)

    def test_component_cannot_span_bundles_or_nest_its_own_files(self):
        with self.assertRaises(ComponentFilesError):
            write_component_files(self.ds, [
                {"component_id": "comp-a", "bundle_id": "old", "path": "a.bin"},
                {"component_id": "comp-a", "bundle_id": "new", "path": "b.bin"},
            ])
        with self.assertRaises(ComponentFilesError):
            write_component_files(self.ds, [
                {"component_id": "comp-a", "bundle_id": "b1", "path": "a.bin"},
                {"component_id": "comp-a", "bundle_id": "b1", "path": "a.bin/child.bin"},
            ])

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
