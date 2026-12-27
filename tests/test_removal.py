# -*- coding: utf-8 -*-
"""Tests for safe dataset/component deletion and library trash (synthetic fixtures only)."""

from __future__ import annotations

import csv
import hashlib
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from omicsds import removal
from omicsds.library import create_library
from omicsds.removal import (
    RemovalError,
    delete_component_content,
    delete_dataset,
    list_trash,
    preview_content_delete,
    preview_dataset_delete,
    restore_dataset,
)
from omicsds.transfer import _local_state, render_dataset_readme
from omicsds.util import dump_yaml, load_yaml

COMPONENT_FIELDS = [
    "component_id", "name", "type", "purpose", "purpose_short", "scope",
    "local_status", "bundle_id", "local_dir", "local_size_gib", "source_url", "notes", "extra_note",
]
EXTRA_COMPONENT_VALUE = "保留的未知列"
BUNDLE_EXTRA_KEY = "custodian_note"
BUNDLE_EXTRA_VALUE = "keep bundle key"
DATASET_EXTRA_KEY = "curation_note"
DATASET_EXTRA_VALUE = "keep dataset key"
DOWNLOADS_BYTES = (
    "component_id\turl\tstatus\tnote\n"
    "comp-a\thttps://example.invalid/a\tcompleted\tkeep\n"
).encode("utf-8")
MANIFEST_EXTRA_VALUE = "keep-manifest-extra"


def snapshot_tree(root: Path) -> dict[str, bytes]:
    """Relative path -> bytes (dirs with trailing '/', symlinks marked) without following links."""
    root = Path(root)
    out: dict[str, bytes] = {}
    if not root.exists():
        return out
    for dirpath, dirnames, filenames in os.walk(root, topdown=True, followlinks=False):
        base = Path(dirpath)
        rel_dir = base.relative_to(root).as_posix()
        prefix = "" if rel_dir == "." else rel_dir + "/"
        for name in sorted(list(dirnames)):
            path = base / name
            if path.is_symlink():
                out[prefix + name] = b"<symlink>"
                dirnames.remove(name)
            else:
                out[prefix + name + "/"] = b""
        for name in sorted(filenames):
            path = base / name
            out[prefix + name] = b"<symlink>" if path.is_symlink() else path.read_bytes()
    return out


def make_component(component_id: str, **overrides) -> dict[str, str]:
    row = {key: "" for key in COMPONENT_FIELDS}
    row.update(
        {
            "component_id": component_id,
            "name": component_id,
            "type": "author_processed",
            "purpose": f"purpose of {component_id}",
            "purpose_short": f"short {component_id}",
            "scope": "component scope",
            "local_status": "not_downloaded",
            "extra_note": EXTRA_COMPONENT_VALUE,
        }
    )
    row.update(overrides)
    return row


def write_components(ds_dir: Path, rows: list[dict[str, str]], fields=COMPONENT_FIELDS) -> None:
    with open(Path(ds_dir) / "components.tsv", "w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=list(fields), delimiter="\t", lineterminator="\n")
        writer.writeheader()
        for row in rows:
            writer.writerow({key: row.get(key, "") for key in fields})


def read_tsv(path: Path) -> tuple[list[str], list[dict[str, str]]]:
    with open(path, "r", encoding="utf-8-sig", newline="") as fh:
        reader = csv.DictReader(fh, delimiter="\t")
        return list(reader.fieldnames or []), list(reader)


def add_bundle(
    ds_dir: Path,
    bundle_id: str,
    files: dict[str, bytes],
    *,
    dataset_id: str,
    write_manifest: bool = True,
    manifest_extra: bool = False,
) -> Path:
    bundle_dir = Path(ds_dir) / "bundles" / bundle_id
    files_dir = bundle_dir / "files"
    files_dir.mkdir(parents=True, exist_ok=True)
    records: list[dict[str, object]] = []
    for rel, data in files.items():
        path = files_dir.joinpath(*rel.split("/"))
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        records.append(
            {
                "path": rel,
                "size_bytes": len(data),
                "sha256": hashlib.sha256(data).hexdigest(),
            }
        )
    if write_manifest:
        fields = ["path", "size_bytes", "sha256"] + (["extra_manifest"] if manifest_extra else [])
        with open(bundle_dir / "manifest.tsv", "w", encoding="utf-8", newline="") as fh:
            writer = csv.DictWriter(fh, fieldnames=fields, delimiter="\t", lineterminator="\n")
            writer.writeheader()
            for record in records:
                out = dict(record)
                if manifest_extra:
                    out["extra_manifest"] = MANIFEST_EXTRA_VALUE
                writer.writerow(out)
    dump_yaml(
        bundle_dir / "bundle.yaml",
        {
            "schema": "omics-bundle/v1",
            "id": bundle_id,
            "dataset_id": dataset_id,
            "acquired_at": "2026-01-01T00:00:00+08:00",
            "source": "test-download",
            "note": "synthetic test bundle",
            "files_count": len(records),
            "size_bytes": sum(len(data) for data in files.values()),
            BUNDLE_EXTRA_KEY: BUNDLE_EXTRA_VALUE,
        },
    )
    return bundle_dir


def add_dataset(
    lib: Path,
    origin: str,
    dataset_id: str,
    *,
    title: str | None = None,
    components: list[dict[str, str]],
    bundles: list[tuple[str, dict[str, bytes]]] | None = None,
    downloads: bool = True,
) -> tuple[Path, dict]:
    ds_dir = Path(lib) / "datasets" / origin / dataset_id
    ds_dir.mkdir(parents=True, exist_ok=True)
    title = title or f"Title {dataset_id}"
    rows = list(components)
    active_sizes = [
        float(row.get("local_size_gib") or 0)
        for row in rows
        if (row.get("local_status") or "") in {"downloaded", "partial"}
        and str(row.get("local_size_gib") or "").strip()
    ]
    doc = {
        "schema": "omics-dataset/v1",
        "id": dataset_id,
        "title": title,
        "origin": origin,
        "source": "GEO" if origin == "public" else "company",
        "source_type": "public" if origin == "public" else "own",
        "accession": dataset_id,
        "assay": "scRNA-seq",
        "species": "Homo sapiens",
        "summary": f"Summary for {dataset_id}.",
        "summary_short": f"Short summary for {dataset_id}.",
        "study": {
            "title": "Synthetic removal study",
            "first_author": "Tester",
            "year": 2026,
            "journal": "Test Journal",
            "doi": "10.1000/removal",
        },
        "local_state": _local_state(rows),
        "size_gib": round(sum(active_sizes), 4),
        "updated_at": "2026-01-01T00:00:00+08:00",
        DATASET_EXTRA_KEY: DATASET_EXTRA_VALUE,
    }
    dump_yaml(ds_dir / "dataset.yaml", doc)
    write_components(ds_dir, rows)
    if downloads:
        (ds_dir / "downloads.tsv").write_bytes(DOWNLOADS_BYTES)
    (ds_dir / "README.md").write_text(render_dataset_readme(doc, rows, []), encoding="utf-8", newline="\n")
    for bundle_id, files in bundles or []:
        add_bundle(ds_dir, bundle_id, files, dataset_id=dataset_id)
    return ds_dir, doc


def add_derived(
    lib: Path,
    asset_id: str,
    *,
    title: str,
    derived_from: list[str],
    payload: bytes = b"derived payload",
) -> Path:
    asset_dir = Path(lib) / "derived" / asset_id
    (asset_dir / "files").mkdir(parents=True, exist_ok=True)
    (asset_dir / "files" / "data.bin").write_bytes(payload)
    dump_yaml(
        asset_dir / "asset.yaml",
        {
            "schema": "omics-derived-asset/v1",
            "id": asset_id,
            "title": title,
            "description": f"description of {asset_id}",
            "asset_type": "filtered_h5ad",
            "derived_from": derived_from,
            "produced_by": {"project": "demo", "run": "r1"},
            "status": "validated",
            "size_gib": 0.01,
        },
    )
    (asset_dir / "manifest.tsv").write_text(
        "path\tsize_bytes\tsha256\nfiles/data.bin\t15\t" + "0" * 64 + "\n",
        encoding="utf-8",
        newline="\n",
    )
    return asset_dir


def add_rich_dataset(lib: Path, dataset_id: str, origin: str = "public"):
    """Dataset with 3 components, one bundle, downloads.tsv, extra file and derived assets."""
    ds_dir, doc = add_dataset(
        lib,
        origin,
        dataset_id,
        title=f"Rich {dataset_id}",
        components=[
            make_component(
                "comp-1", name="Component One", local_status="downloaded",
                bundle_id="b1", local_dir="one", local_size_gib="0.5",
            ),
            make_component(
                "comp-2", name="Component Two", local_status="partial",
                bundle_id="b1", local_dir="two", local_size_gib="0.25",
            ),
            make_component("comp-3", name="Component Three", local_status="not_downloaded"),
        ],
        bundles=[],
    )
    add_bundle(
        ds_dir,
        "b1",
        {"one/a.bin": b"A" * 100, "two/b.bin": b"B" * 50, "extra/c.bin": b"C" * 25},
        dataset_id=dataset_id,
    )
    (ds_dir / "notes").mkdir(parents=True, exist_ok=True)
    (ds_dir / "notes" / "extra.txt").write_text("keep this non-bundle file\n", encoding="utf-8")
    assets = {
        "one": add_derived(
            lib, f"ART-ONE-{dataset_id}", title="Filtered object",
            derived_from=[dataset_id, f"{dataset_id}@v2"], payload=b"derived-one",
        ),
        "other": add_derived(
            lib, f"ART-OTHER-{dataset_id}", title="Other object",
            derived_from=["OTHER-DS@v1"], payload=b"derived-other",
        ),
        "version": add_derived(
            lib, f"ART-VERSION-{dataset_id}", title="Versioned object",
            derived_from=["OTHER-DS", f"{dataset_id}@2026.1"], payload=b"derived-version",
        ),
    }
    return ds_dir, doc, assets


def write_trash_entry(
    lib: Path,
    trash_id: str,
    *,
    dataset_id: str | None = None,
    origin: str = "public",
    deleted_at: str = "2026-01-01T00:00:00+08:00",
    library_id: str | None = None,
    schema: str = "omics-trash/v1",
    original_rel: str | None = None,
    with_shell: bool = True,
    shell_dataset_id: str | None = None,
    doc_id: str | None = None,
    title: str | None = None,
) -> Path:
    dataset_id = dataset_id or f"DS-{trash_id}"
    entry_dir = Path(lib) / ".omics-library" / "trash" / trash_id
    entry_dir.mkdir(parents=True, exist_ok=True)
    if with_shell:
        shell = entry_dir / "dataset"
        shell.mkdir(parents=True, exist_ok=True)
        dump_yaml(
            shell / "dataset.yaml",
            {
                "schema": "omics-dataset/v1",
                "id": shell_dataset_id or dataset_id,
                "title": title or f"Title {dataset_id}",
                "origin": origin,
                "local_state": "not_downloaded",
                "size_gib": 0.0,
            },
        )
        write_components(shell, [make_component("comp-1")])
        (shell / "README.md").write_text("# restored shell\n", encoding="utf-8")
    trash_doc = {
        "schema": schema,
        "id": doc_id if doc_id is not None else trash_id,
        "library_id": library_id or "LIB-PLACEHOLDER",
        "dataset_id": dataset_id,
        "title": title or f"Title {dataset_id}",
        "origin": origin,
        "original_rel": original_rel or f"datasets/{origin}/{dataset_id}",
        "deleted_at": deleted_at,
        "content_bytes": 123,
        "content_files": 2,
        "bundle_count": 1,
        "components_reset": 1,
        "warnings": ["shell kept"],
    }
    dump_yaml(entry_dir / "trash.yaml", trash_doc)
    return entry_dir


class RemovalBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.lib = self.root / "LibRemoval"
        self.home = self.root / "home"
        result = create_library(self.lib, "Removal test library", home=self.home)
        self.library_id = result["library"]["id"]

    def tearDown(self):
        self.tmp.cleanup()


class ComponentContentRemovalTest(RemovalBase):
    def test_single_component_independent_directory_to_not_downloaded(self):
        ds_dir, _ = add_dataset(
            self.lib,
            "public",
            "DS-SINGLE",
            components=[
                make_component(
                    "comp-a", name="Counts A", local_status="downloaded",
                    bundle_id="b1", local_dir="a", local_size_gib="0.5",
                ),
                make_component(
                    "comp-b", name="Counts B", local_status="downloaded",
                    bundle_id="b1", local_dir="b", local_size_gib="0.25",
                ),
                make_component("comp-c", name="Unused", local_status="not_downloaded"),
            ],
            bundles=[("b1", {"a/a1.bin": b"A" * 100, "a/sub/a2.bin": b"B" * 50, "b/b1.bin": b"C" * 30})],
        )
        downloads_before = (ds_dir / "downloads.tsv").read_bytes()
        before = snapshot_tree(ds_dir)

        preview = preview_content_delete(self.lib, "DS-SINGLE", "comp-a")
        self.assertEqual(preview["kind"], "content")
        self.assertEqual(preview["library_id"], self.library_id)
        self.assertEqual(preview["dataset_id"], "DS-SINGLE")
        self.assertEqual(preview["component_id"], "comp-a")
        self.assertEqual(
            preview["target"],
            {"component_id": "comp-a", "name": "Counts A", "bundle_id": "b1", "local_dir": "a"},
        )
        self.assertEqual(
            preview["affected_components"],
            [{
                "component_id": "comp-a", "name": "Counts A", "bundle_id": "b1",
                "local_dir": "a", "local_size_gib": 0.5,
            }],
        )
        self.assertFalse(preview["shared"])
        self.assertEqual(preview["delete_roots"], [{"bundle_id": "b1", "local_dir": "a"}])
        self.assertEqual(preview["estimated_files"], 2)
        self.assertEqual(preview["estimated_bytes"], 150)
        self.assertTrue(preview["can_delete"])
        self.assertTrue(preview["warnings"])
        self.assertEqual(snapshot_tree(ds_dir), before, "preview must not modify files")

        with self.assertRaises(RemovalError):
            delete_component_content(self.lib, "DS-SINGLE", "comp-a")
        self.assertEqual(snapshot_tree(ds_dir), before, "yes=False must not modify files")

        result = delete_component_content(self.lib, "DS-SINGLE", "comp-a", yes=True)
        self.assertTrue(result["deleted"])
        self.assertEqual(result["library_id"], self.library_id)
        self.assertEqual(result["dataset_id"], "DS-SINGLE")
        self.assertEqual(result["component_id"], "comp-a")
        self.assertEqual(result["removed_components"], ["comp-a"])
        self.assertEqual(result["affected_components"], preview["affected_components"])
        self.assertEqual(result["deleted_roots"], preview["delete_roots"])
        self.assertEqual(result["removed_files"], 2)
        self.assertEqual(result["freed_bytes"], 150)
        self.assertEqual(result["removed_bundles"], [])
        self.assertTrue(result["warnings"])

        bundle_files = ds_dir / "bundles" / "b1" / "files"
        self.assertFalse((bundle_files / "a").exists())
        self.assertEqual((bundle_files / "b" / "b1.bin").read_bytes(), b"C" * 30)

        fields, rows = read_tsv(ds_dir / "components.tsv")
        self.assertEqual(fields, COMPONENT_FIELDS)
        by_id = {row["component_id"]: row for row in rows}
        self.assertEqual(by_id["comp-a"]["local_status"], "not_downloaded")
        for key in ("bundle_id", "local_dir", "local_size_gib"):
            self.assertEqual(by_id["comp-a"][key], "")
        self.assertEqual(by_id["comp-a"]["extra_note"], EXTRA_COMPONENT_VALUE)
        self.assertEqual(by_id["comp-a"]["purpose"], "purpose of comp-a")
        self.assertEqual(by_id["comp-a"]["local_status"], "not_downloaded")
        self.assertEqual(by_id["comp-b"]["local_status"], "downloaded")
        self.assertEqual(by_id["comp-b"]["bundle_id"], "b1")
        self.assertEqual(by_id["comp-b"]["local_dir"], "b")
        self.assertEqual(by_id["comp-b"]["extra_note"], EXTRA_COMPONENT_VALUE)
        self.assertEqual(by_id["comp-c"]["local_status"], "not_downloaded")

        mfields, mrows = read_tsv(ds_dir / "bundles" / "b1" / "manifest.tsv")
        self.assertEqual(mfields, ["path", "size_bytes", "sha256"])
        self.assertEqual([row["path"] for row in mrows], ["b/b1.bin"])
        bundle_doc = load_yaml(ds_dir / "bundles" / "b1" / "bundle.yaml")
        self.assertEqual(bundle_doc["files_count"], 1)
        self.assertEqual(bundle_doc["size_bytes"], 30)
        self.assertEqual(bundle_doc[BUNDLE_EXTRA_KEY], BUNDLE_EXTRA_VALUE)

        dataset_doc = load_yaml(ds_dir / "dataset.yaml")
        self.assertEqual(dataset_doc["local_state"], "partial")
        self.assertEqual(dataset_doc["size_gib"], 0.25)
        self.assertEqual(dataset_doc[DATASET_EXTRA_KEY], DATASET_EXTRA_VALUE)
        self.assertNotEqual(dataset_doc["updated_at"], "2026-01-01T00:00:00+08:00")
        self.assertIn("Counts A", (ds_dir / "README.md").read_text(encoding="utf-8"))
        self.assertEqual((ds_dir / "downloads.tsv").read_bytes(), downloads_before)
        self.assertEqual(list((self.lib / "staging").iterdir()), [])

    def test_manifest_boundary_and_unknown_columns_preserved(self):
        ds_dir, _ = add_dataset(
            self.lib,
            "public",
            "DS-BOUNDARY",
            components=[
                make_component(
                    "comp-foo", local_status="downloaded", bundle_id="b1",
                    local_dir="foo", local_size_gib="0.1",
                ),
                make_component(
                    "comp-foobar", local_status="downloaded", bundle_id="b1",
                    local_dir="foobar", local_size_gib="0.2",
                ),
            ],
            bundles=[],
        )
        add_bundle(
            ds_dir,
            "b1",
            {"foo/x.bin": b"X" * 10, "foobar/y.bin": b"Y" * 20, "foo-file.bin": b"Z" * 5},
            dataset_id="DS-BOUNDARY",
            manifest_extra=True,
        )
        before = snapshot_tree(ds_dir)
        preview = preview_content_delete(self.lib, "DS-BOUNDARY", "comp-foo")
        self.assertEqual([c["component_id"] for c in preview["affected_components"]], ["comp-foo"])
        self.assertEqual(preview["delete_roots"], [{"bundle_id": "b1", "local_dir": "foo"}])
        # "foo" must not swallow "foobar/y.bin" or "foo-file.bin" in manifest statistics.
        self.assertEqual(preview["estimated_files"], 1)
        self.assertEqual(preview["estimated_bytes"], 10)
        self.assertEqual(snapshot_tree(ds_dir), before)

        result = delete_component_content(self.lib, "DS-BOUNDARY", "comp-foo", yes=True)
        self.assertEqual(result["removed_files"], 1)
        self.assertEqual(result["freed_bytes"], 10)
        self.assertEqual(result["removed_bundles"], [])
        files_dir = ds_dir / "bundles" / "b1" / "files"
        self.assertFalse((files_dir / "foo").exists())
        self.assertEqual((files_dir / "foobar" / "y.bin").read_bytes(), b"Y" * 20)
        self.assertEqual((files_dir / "foo-file.bin").read_bytes(), b"Z" * 5)

        mfields, mrows = read_tsv(ds_dir / "bundles" / "b1" / "manifest.tsv")
        self.assertEqual(mfields, ["path", "size_bytes", "sha256", "extra_manifest"])
        self.assertEqual([row["path"] for row in mrows], ["foobar/y.bin", "foo-file.bin"])
        self.assertTrue(all(row["extra_manifest"] == MANIFEST_EXTRA_VALUE for row in mrows))
        bundle_doc = load_yaml(ds_dir / "bundles" / "b1" / "bundle.yaml")
        self.assertEqual(bundle_doc["files_count"], 2)
        self.assertEqual(bundle_doc["size_bytes"], 25)
        self.assertEqual(bundle_doc[BUNDLE_EXTRA_KEY], BUNDLE_EXTRA_VALUE)

        _, rows = read_tsv(ds_dir / "components.tsv")
        by_id = {row["component_id"]: row for row in rows}
        self.assertEqual(by_id["comp-foo"]["local_status"], "not_downloaded")
        self.assertEqual(by_id["comp-foo"]["extra_note"], EXTRA_COMPONENT_VALUE)
        self.assertEqual(by_id["comp-foobar"]["local_status"], "downloaded")
        self.assertEqual(by_id["comp-foobar"]["bundle_id"], "b1")
        self.assertEqual(by_id["comp-foobar"]["local_dir"], "foobar")
        dataset_doc = load_yaml(ds_dir / "dataset.yaml")
        self.assertEqual(dataset_doc["local_state"], "partial")
        self.assertEqual(dataset_doc["size_gib"], 0.2)

    def test_only_component_removes_whole_bundle_and_keeps_other_bundle(self):
        ds_dir, _ = add_dataset(
            self.lib,
            "public",
            "DS-WHOLE",
            components=[
                make_component(
                    "comp-a", local_status="downloaded", bundle_id="b1",
                    local_dir="data", local_size_gib="0.4",
                ),
                make_component(
                    "comp-b", local_status="downloaded", bundle_id="b2",
                    local_dir="data-b", local_size_gib="0.6",
                ),
            ],
            bundles=[
                ("b1", {"data/one.bin": b"1" * 40}),
                ("b2", {"data-b/two.bin": b"2" * 60}),
            ],
        )
        preview = preview_content_delete(self.lib, "DS-WHOLE", "comp-a")
        self.assertTrue(preview["can_delete"])
        self.assertTrue(any("整个 bundle" in warning for warning in preview["warnings"]))
        result = delete_component_content(self.lib, "DS-WHOLE", "comp-a", yes=True)
        self.assertEqual(result["removed_bundles"], ["b1"])
        self.assertEqual(result["removed_files"], 1)
        self.assertEqual(result["freed_bytes"], 40)
        self.assertFalse((ds_dir / "bundles" / "b1").exists())
        self.assertTrue((ds_dir / "bundles" / "b2" / "manifest.tsv").exists())
        self.assertEqual(
            (ds_dir / "bundles" / "b2" / "files" / "data-b" / "two.bin").read_bytes(), b"2" * 60
        )
        _, rows = read_tsv(ds_dir / "components.tsv")
        by_id = {row["component_id"]: row for row in rows}
        self.assertEqual(by_id["comp-a"]["local_status"], "not_downloaded")
        self.assertEqual(by_id["comp-a"]["bundle_id"], "")
        self.assertEqual(by_id["comp-b"]["local_status"], "downloaded")
        self.assertEqual(by_id["comp-b"]["local_dir"], "data-b")
        dataset_doc = load_yaml(ds_dir / "dataset.yaml")
        self.assertEqual(dataset_doc["local_state"], "partial")
        self.assertEqual(dataset_doc["size_gib"], 0.6)
        self.assertEqual(list((self.lib / "staging").iterdir()), [])

    def test_shared_directory_marks_all_group_components(self):
        ds_dir, _ = add_dataset(
            self.lib,
            "public",
            "DS-SHARED",
            components=[
                make_component(
                    "comp-a", local_status="downloaded", bundle_id="b1",
                    local_dir="shared", local_size_gib="0.1",
                ),
                make_component(
                    "comp-b", local_status="downloaded", bundle_id="b1",
                    local_dir="shared", local_size_gib="0.2",
                ),
                make_component(
                    "comp-c", local_status="downloaded", bundle_id="b1",
                    local_dir="other", local_size_gib="0.3",
                ),
            ],
            bundles=[(
                "b1",
                {"shared/f1.bin": b"S" * 100, "shared/sub/f2.bin": b"T" * 50, "other/keep.bin": b"K" * 70},
            )],
        )
        before = snapshot_tree(ds_dir)
        preview = preview_content_delete(self.lib, "DS-SHARED", "comp-a")
        self.assertEqual([c["component_id"] for c in preview["affected_components"]], ["comp-a", "comp-b"])
        self.assertTrue(preview["shared"])
        self.assertEqual(preview["delete_roots"], [{"bundle_id": "b1", "local_dir": "shared"}])
        self.assertEqual(preview["estimated_files"], 2)
        self.assertEqual(preview["estimated_bytes"], 150)
        self.assertTrue(any("not_downloaded" in warning for warning in preview["warnings"]))
        self.assertEqual(snapshot_tree(ds_dir), before)

        result = delete_component_content(self.lib, "DS-SHARED", "comp-a", yes=True)
        self.assertEqual(result["removed_components"], ["comp-a", "comp-b"])
        self.assertEqual(result["affected_components"], preview["affected_components"])
        self.assertEqual(result["removed_files"], 2)
        self.assertEqual(result["freed_bytes"], 150)
        self.assertEqual(result["removed_bundles"], [])
        files_dir = ds_dir / "bundles" / "b1" / "files"
        self.assertFalse((files_dir / "shared").exists())
        self.assertEqual((files_dir / "other" / "keep.bin").read_bytes(), b"K" * 70)
        _, rows = read_tsv(ds_dir / "components.tsv")
        by_id = {row["component_id"]: row for row in rows}
        for component_id in ("comp-a", "comp-b"):
            self.assertEqual(by_id[component_id]["local_status"], "not_downloaded")
            self.assertEqual(by_id[component_id]["bundle_id"], "")
            self.assertEqual(by_id[component_id]["local_dir"], "")
            self.assertEqual(by_id[component_id]["local_size_gib"], "")
        self.assertEqual(by_id["comp-c"]["local_status"], "downloaded")
        self.assertEqual(by_id["comp-c"]["local_dir"], "other")
        _, mrows = read_tsv(ds_dir / "bundles" / "b1" / "manifest.tsv")
        self.assertEqual([row["path"] for row in mrows], ["other/keep.bin"])
        dataset_doc = load_yaml(ds_dir / "dataset.yaml")
        self.assertEqual(dataset_doc["local_state"], "partial")
        self.assertEqual(dataset_doc["size_gib"], 0.3)

    def test_nested_child_expands_to_parent_closure(self):
        ds_dir, _ = add_dataset(
            self.lib,
            "public",
            "DS-NESTED",
            components=[
                make_component(
                    "comp-parent", local_status="downloaded", bundle_id="b1",
                    local_dir="group", local_size_gib="0.4",
                ),
                make_component(
                    "comp-child", local_status="downloaded", bundle_id="b1",
                    local_dir="group/child", local_size_gib="0.2",
                ),
                make_component(
                    "comp-sibling", local_status="downloaded", bundle_id="b1",
                    local_dir="group/sibling", local_size_gib="0.1",
                ),
                make_component(
                    "comp-other", local_status="downloaded", bundle_id="b1",
                    local_dir="unrelated", local_size_gib="0.3",
                ),
            ],
            bundles=[(
                "b1",
                {
                    "group/root.bin": b"R" * 10,
                    "group/child/c.bin": b"C" * 20,
                    "group/sibling/s.bin": b"S" * 30,
                    "unrelated/u.bin": b"U" * 40,
                },
            )],
        )
        preview = preview_content_delete(self.lib, "DS-NESTED", "comp-child")
        affected_ids = [c["component_id"] for c in preview["affected_components"]]
        self.assertEqual(affected_ids[0], "comp-child")
        self.assertEqual(set(affected_ids), {"comp-child", "comp-parent", "comp-sibling"})
        self.assertTrue(preview["shared"])
        # Ancestor covers child + sibling; covered subdirectories must not be listed again.
        self.assertEqual(preview["delete_roots"], [{"bundle_id": "b1", "local_dir": "group"}])
        self.assertEqual(preview["estimated_files"], 3)
        self.assertEqual(preview["estimated_bytes"], 60)
        self.assertNotIn("comp-other", affected_ids)

        result = delete_component_content(self.lib, "DS-NESTED", "comp-child", yes=True)
        self.assertEqual(set(result["removed_components"]), {"comp-child", "comp-parent", "comp-sibling"})
        self.assertEqual(result["deleted_roots"], [{"bundle_id": "b1", "local_dir": "group"}])
        self.assertEqual(result["removed_files"], 3)
        self.assertEqual(result["freed_bytes"], 60)
        self.assertEqual(result["removed_bundles"], [])
        files_dir = ds_dir / "bundles" / "b1" / "files"
        self.assertFalse((files_dir / "group").exists())
        self.assertEqual((files_dir / "unrelated" / "u.bin").read_bytes(), b"U" * 40)
        _, rows = read_tsv(ds_dir / "components.tsv")
        by_id = {row["component_id"]: row for row in rows}
        for component_id in ("comp-parent", "comp-child", "comp-sibling"):
            self.assertEqual(by_id[component_id]["local_status"], "not_downloaded")
            self.assertEqual(by_id[component_id]["local_dir"], "")
        self.assertEqual(by_id["comp-other"]["local_status"], "downloaded")
        self.assertEqual(by_id["comp-other"]["local_dir"], "unrelated")
        _, mrows = read_tsv(ds_dir / "bundles" / "b1" / "manifest.tsv")
        self.assertEqual([row["path"] for row in mrows], ["unrelated/u.bin"])
        dataset_doc = load_yaml(ds_dir / "dataset.yaml")
        self.assertEqual(dataset_doc["local_state"], "partial")
        self.assertEqual(dataset_doc["size_gib"], 0.3)

    def test_bundle_root_local_dir_covers_every_component(self):
        ds_dir, _ = add_dataset(
            self.lib,
            "public",
            "DS-ROOT",
            components=[
                make_component(
                    "comp-root", local_status="downloaded", bundle_id="b1",
                    local_dir="", local_size_gib="0.5",
                ),
                make_component(
                    "comp-sub", local_status="downloaded", bundle_id="b1",
                    local_dir="sub", local_size_gib="0.25",
                ),
                make_component(
                    "comp-deep", local_status="downloaded", bundle_id="b1",
                    local_dir="sub/deep", local_size_gib="0.1",
                ),
                make_component(
                    "comp-other-bundle", local_status="downloaded", bundle_id="b2",
                    local_dir="x", local_size_gib="0.75",
                ),
            ],
            bundles=[("b1", {"root.txt": b"R" * 12, "sub/a.bin": b"A" * 34, "sub/deep/b.bin": b"B" * 56})],
        )
        add_bundle(
            ds_dir, "b2", {"x/c.bin": b"C" * 78}, dataset_id="DS-ROOT"
        )
        preview = preview_content_delete(self.lib, "DS-ROOT", "comp-root")
        self.assertEqual(
            set(c["component_id"] for c in preview["affected_components"]),
            {"comp-root", "comp-sub", "comp-deep"},
        )
        self.assertTrue(preview["shared"])
        self.assertEqual(preview["delete_roots"], [{"bundle_id": "b1", "local_dir": ""}])
        self.assertEqual(preview["estimated_files"], 3)
        self.assertEqual(preview["estimated_bytes"], 102)
        self.assertTrue(any("整个 bundle" in warning for warning in preview["warnings"]))

        result = delete_component_content(self.lib, "DS-ROOT", "comp-root", yes=True)
        self.assertEqual(result["removed_bundles"], ["b1"])
        self.assertEqual(result["removed_files"], 3)
        self.assertEqual(result["freed_bytes"], 102)
        self.assertFalse((ds_dir / "bundles" / "b1").exists())
        self.assertEqual(
            (ds_dir / "bundles" / "b2" / "files" / "x" / "c.bin").read_bytes(), b"C" * 78
        )
        _, rows = read_tsv(ds_dir / "components.tsv")
        by_id = {row["component_id"]: row for row in rows}
        for component_id in ("comp-root", "comp-sub", "comp-deep"):
            self.assertEqual(by_id[component_id]["local_status"], "not_downloaded")
            self.assertEqual(by_id[component_id]["bundle_id"], "")
        self.assertEqual(by_id["comp-other-bundle"]["local_status"], "downloaded")
        dataset_doc = load_yaml(ds_dir / "dataset.yaml")
        self.assertEqual(dataset_doc["local_state"], "partial")
        self.assertEqual(dataset_doc["size_gib"], 0.75)

    def test_local_dir_normalization(self):
        ds_dir, _ = add_dataset(
            self.lib,
            "public",
            "DS-NORM",
            components=[
                make_component(
                    "comp-a", local_status="downloaded", bundle_id="b1",
                    local_dir=" .\\sub\\nested\\ ", local_size_gib="0.2",
                ),
                make_component(
                    "comp-b", local_status="downloaded", bundle_id="b1",
                    local_dir="./sub/other", local_size_gib="0.1",
                ),
            ],
            bundles=[("b1", {"sub/nested/f.bin": b"F" * 7, "sub/other/g.bin": b"G" * 3})],
        )
        preview = preview_content_delete(self.lib, "DS-NORM", "comp-a")
        self.assertEqual(preview["target"]["local_dir"], "sub/nested")
        self.assertEqual(preview["delete_roots"], [{"bundle_id": "b1", "local_dir": "sub/nested"}])
        self.assertEqual([c["component_id"] for c in preview["affected_components"]], ["comp-a"])
        result = delete_component_content(self.lib, "DS-NORM", "comp-a", yes=True)
        self.assertEqual(result["removed_files"], 1)
        self.assertEqual(result["freed_bytes"], 7)
        self.assertFalse((ds_dir / "bundles" / "b1" / "files" / "sub" / "nested").exists())
        self.assertTrue((ds_dir / "bundles" / "b1" / "files" / "sub" / "other" / "g.bin").exists())

    def test_invalid_states_are_safely_rejected(self):
        # 1) Not downloaded: preview reports can_delete=False, delete refuses, nothing changes.
        ds_idle, _ = add_dataset(
            self.lib,
            "public",
            "DS-IDLE",
            components=[make_component("comp-a", local_status="not_downloaded")],
        )
        before = snapshot_tree(ds_idle)
        preview = preview_content_delete(self.lib, "DS-IDLE", "comp-a")
        self.assertFalse(preview["can_delete"])
        self.assertFalse(preview["affected_components"])
        self.assertEqual(preview["delete_roots"], [])
        self.assertTrue(preview["warnings"])
        with self.assertRaises(RemovalError):
            delete_component_content(self.lib, "DS-IDLE", "comp-a", yes=True)
        self.assertEqual(snapshot_tree(ds_idle), before)

        # 2) Missing manifest: preview can_delete=False, delete refuses, files untouched.
        ds_nomanifest, _ = add_dataset(
            self.lib,
            "public",
            "DS-NOMANIFEST",
            components=[
                make_component(
                    "comp-a", local_status="downloaded", bundle_id="b1",
                    local_dir="a", local_size_gib="0.1",
                )
            ],
        )
        add_bundle(ds_nomanifest, "b1", {"a/f.bin": b"F" * 9}, dataset_id="DS-NOMANIFEST", write_manifest=False)
        before = snapshot_tree(ds_nomanifest)
        preview = preview_content_delete(self.lib, "DS-NOMANIFEST", "comp-a")
        self.assertFalse(preview["can_delete"])
        self.assertTrue(any("manifest.tsv" in warning for warning in preview["warnings"]))
        self.assertTrue(any("缺少 manifest.tsv" in warning for warning in preview["warnings"]))
        with self.assertRaises(RemovalError):
            delete_component_content(self.lib, "DS-NOMANIFEST", "comp-a", yes=True)
        self.assertEqual(snapshot_tree(ds_nomanifest), before)

        # 3) Missing target directory: preview can_delete=False, delete refuses, metadata untouched.
        ds_nodir, _ = add_dataset(
            self.lib,
            "public",
            "DS-NODIR",
            components=[
                make_component(
                    "comp-a", local_status="downloaded", bundle_id="b1",
                    local_dir="missing", local_size_gib="0.1",
                )
            ],
        )
        add_bundle(ds_nodir, "b1", {"other/x.bin": b"X" * 4}, dataset_id="DS-NODIR")
        before = snapshot_tree(ds_nodir)
        preview = preview_content_delete(self.lib, "DS-NODIR", "comp-a")
        self.assertFalse(preview["can_delete"])
        self.assertTrue(any("不存在" in warning for warning in preview["warnings"]))
        with self.assertRaises(RemovalError):
            delete_component_content(self.lib, "DS-NODIR", "comp-a", yes=True)
        self.assertEqual(snapshot_tree(ds_nodir), before)

        # 4) Missing bundle directory: preview can_delete=False, delete refuses.
        ds_nobundle, _ = add_dataset(
            self.lib,
            "public",
            "DS-NOBUNDLE",
            components=[
                make_component(
                    "comp-a", local_status="downloaded", bundle_id="b404",
                    local_dir="a", local_size_gib="0.1",
                )
            ],
        )
        before = snapshot_tree(ds_nobundle)
        preview = preview_content_delete(self.lib, "DS-NOBUNDLE", "comp-a")
        self.assertFalse(preview["can_delete"])
        with self.assertRaises(RemovalError):
            delete_component_content(self.lib, "DS-NOBUNDLE", "comp-a", yes=True)
        self.assertEqual(snapshot_tree(ds_nobundle), before)

        # 5) Unknown component / dataset are refused.
        with self.assertRaises(RemovalError):
            preview_content_delete(self.lib, "DS-IDLE", "no-such-component")
        with self.assertRaises(RemovalError):
            preview_content_delete(self.lib, "no-such-dataset", "comp-a")

    def test_path_traversal_local_dir_and_bundle_id_rejected(self):
        outside = self.root / "outside"
        outside.mkdir(parents=True, exist_ok=True)
        sentinel = outside / "precious.txt"
        sentinel.write_bytes(b"do not touch")
        outside_before = snapshot_tree(outside)

        ds_bad, _ = add_dataset(
            self.lib,
            "public",
            "DS-TRAVERSAL",
            components=[
                make_component(
                    "comp-a", local_status="downloaded", bundle_id="b1",
                    local_dir="a", local_size_gib="0.1",
                ),
                make_component(
                    "comp-bad", local_status="downloaded", bundle_id="b1",
                    local_dir="../outside", local_size_gib="0.1",
                ),
            ],
            bundles=[("b1", {"a/f.bin": b"A" * 3, "ok.txt": b"O" * 2})],
        )
        before = snapshot_tree(ds_bad)
        for component_id in ("comp-a", "comp-bad"):
            with self.assertRaises(RemovalError):
                preview_content_delete(self.lib, "DS-TRAVERSAL", component_id)
            with self.assertRaises(RemovalError):
                delete_component_content(self.lib, "DS-TRAVERSAL", component_id, yes=True)
        self.assertEqual(snapshot_tree(ds_bad), before)
        self.assertEqual(snapshot_tree(outside), outside_before)

        # Also reject an embedded traversal and drive/absolute colon path.
        ds_bad2, _ = add_dataset(
            self.lib,
            "public",
            "DS-TRAVERSAL-2",
            components=[
                make_component(
                    "comp-a", local_status="downloaded", bundle_id="b1",
                    local_dir="a/../../outside", local_size_gib="0.1",
                )
            ],
            bundles=[("b1", {"a/f.bin": b"A"})],
        )
        before2 = snapshot_tree(ds_bad2)
        with self.assertRaises(RemovalError):
            preview_content_delete(self.lib, "DS-TRAVERSAL-2", "comp-a")
        with self.assertRaises(RemovalError):
            delete_component_content(self.lib, "DS-TRAVERSAL-2", "comp-a", yes=True)
        self.assertEqual(snapshot_tree(ds_bad2), before2)

        ds_drive, _ = add_dataset(
            self.lib,
            "public",
            "DS-TRAVERSAL-3",
            components=[
                make_component(
                    "comp-a", local_status="downloaded", bundle_id="b1",
                    local_dir="C:/Windows/System32", local_size_gib="0.1",
                )
            ],
            bundles=[("b1", {"a/f.bin": b"A"})],
        )
        with self.assertRaises(RemovalError):
            preview_content_delete(self.lib, "DS-TRAVERSAL-3", "comp-a")
        self.assertTrue((ds_drive / "bundles" / "b1" / "files" / "a" / "f.bin").exists())

        ds_badbundle, _ = add_dataset(
            self.lib,
            "public",
            "DS-BADBUNDLE",
            components=[
                make_component(
                    "comp-a", local_status="downloaded", bundle_id="../evil",
                    local_dir="a", local_size_gib="0.1",
                )
            ],
        )
        before3 = snapshot_tree(ds_badbundle)
        with self.assertRaises(RemovalError):
            preview_content_delete(self.lib, "DS-BADBUNDLE", "comp-a")
        with self.assertRaises(RemovalError):
            delete_component_content(self.lib, "DS-BADBUNDLE", "comp-a", yes=True)
        self.assertEqual(snapshot_tree(ds_badbundle), before3)
        self.assertEqual(snapshot_tree(outside), outside_before)

    def test_symlinks_are_refused(self):
        outside = self.root / "outside-link"
        outside.mkdir(parents=True, exist_ok=True)
        (outside / "precious.txt").write_bytes(b"do not touch outside")
        outside_before = snapshot_tree(outside)

        ds_dir, _ = add_dataset(
            self.lib,
            "public",
            "DS-SYMLINK",
            components=[
                make_component(
                    "comp-a", local_status="downloaded", bundle_id="b1",
                    local_dir="a", local_size_gib="0.1",
                ),
                make_component(
                    "comp-link", local_status="downloaded", bundle_id="b1",
                    local_dir="linked", local_size_gib="0.1",
                ),
            ],
            bundles=[("b1", {"a/real.bin": b"R" * 5})],
        )
        files_dir = ds_dir / "bundles" / "b1" / "files"
        try:
            os.symlink(outside, files_dir / "linked", target_is_directory=True)
        except (OSError, NotImplementedError) as exc:
            self.skipTest(f"directory symlink unavailable on this system: {exc}")
        before = snapshot_tree(ds_dir)
        # The delete root itself is a link -> preview/delete must refuse immediately.
        with self.assertRaises(RemovalError):
            preview_content_delete(self.lib, "DS-SYMLINK", "comp-link")
        with self.assertRaises(RemovalError):
            delete_component_content(self.lib, "DS-SYMLINK", "comp-link", yes=True)
        self.assertEqual(snapshot_tree(ds_dir), before)
        self.assertEqual(snapshot_tree(outside), outside_before)

        # A link nested inside an otherwise real delete root is caught before any change.
        try:
            os.symlink(outside / "precious.txt", files_dir / "a" / "escape.txt", target_is_directory=False)
        except (OSError, NotImplementedError) as exc:
            self.skipTest(f"file symlink unavailable on this system: {exc}")
        before_nested = snapshot_tree(ds_dir)
        preview = preview_content_delete(self.lib, "DS-SYMLINK", "comp-a")
        self.assertTrue(preview["can_delete"])  # preview estimates from manifest, does not deep-scan
        with self.assertRaises(RemovalError):
            delete_component_content(self.lib, "DS-SYMLINK", "comp-a", yes=True)
            self.assertEqual(snapshot_tree(ds_dir), before_nested)
            self.assertTrue((files_dir / "a" / "real.bin").exists())
            self.assertEqual(snapshot_tree(outside), outside_before)

    def test_content_delete_metadata_failure_restores_files_and_metadata(self):
        ds_dir, _ = add_dataset(
            self.lib,
            "public",
            "DS-CONTENTFAIL",
            components=[
                make_component(
                    "comp-a", local_status="downloaded", bundle_id="b1",
                    local_dir="a", local_size_gib="0.1",
                ),
                make_component(
                    "comp-b", local_status="downloaded", bundle_id="b1",
                    local_dir="b", local_size_gib="0.2",
                ),
            ],
            bundles=[("b1", {"a/f.bin": b"A" * 9, "b/g.bin": b"B" * 7})],
        )
        before = snapshot_tree(ds_dir)
        original_dump = removal.dump_yaml

        def failing_dump(path, data):
            if Path(path).name == "dataset.yaml":
                raise RuntimeError("simulated dataset.yaml write failure")
            return original_dump(path, data)

        with mock.patch.object(removal, "dump_yaml", side_effect=failing_dump):
            with self.assertRaises(RemovalError) as ctx:
                delete_component_content(self.lib, "DS-CONTENTFAIL", "comp-a", yes=True)
        self.assertIn("restored", str(ctx.exception))
        self.assertEqual(snapshot_tree(ds_dir), before)
        self.assertEqual(list((self.lib / "staging").iterdir()), [])

    def test_link_like_entries_are_refused_even_without_os_symlink_privilege(self):
        # Windows without Developer Mode cannot create symlinks.  Simulate the OS link
        # flag for the specific paths to exercise the refusal branches deterministically.
        ds_dir, _ = add_dataset(
            self.lib,
            "public",
            "DS-LINKMOCK",
            components=[
                make_component(
                    "comp-link", local_status="downloaded", bundle_id="b1",
                    local_dir="linked", local_size_gib="0.1",
                ),
                make_component(
                    "comp-a", local_status="downloaded", bundle_id="b1",
                    local_dir="a", local_size_gib="0.1",
                ),
            ],
            bundles=[("b1", {"linked/inside.bin": b"L" * 4, "a/real.bin": b"R" * 3, "a/escape.txt": b"E" * 2})],
        )
        real_is_link_like = removal._is_link_like

        def fake_root_link(path):
            candidate = Path(path)
            if candidate.name == "linked" and candidate.parent.name == "files":
                return True
            return real_is_link_like(path)

        with mock.patch.object(removal, "_is_link_like", side_effect=fake_root_link):
            before = snapshot_tree(ds_dir)
            with self.assertRaises(RemovalError):
                preview_content_delete(self.lib, "DS-LINKMOCK", "comp-link")
            with self.assertRaises(RemovalError):
                delete_component_content(self.lib, "DS-LINKMOCK", "comp-link", yes=True)
            self.assertEqual(snapshot_tree(ds_dir), before)

        def fake_nested_link(path):
            return Path(path).name == "escape.txt" or real_is_link_like(path)

        with mock.patch.object(removal, "_is_link_like", side_effect=fake_nested_link):
            before = snapshot_tree(ds_dir)
            preview = preview_content_delete(self.lib, "DS-LINKMOCK", "comp-a")
            self.assertTrue(preview["can_delete"])
            with self.assertRaises(RemovalError):
                delete_component_content(self.lib, "DS-LINKMOCK", "comp-a", yes=True)
            self.assertEqual(snapshot_tree(ds_dir), before)
            self.assertTrue((ds_dir / "bundles" / "b1" / "files" / "a" / "real.bin").exists())


class DatasetTrashTest(RemovalBase):
    def test_dataset_preview_is_read_only_and_reports_details(self):
        ds_dir, _doc, assets = add_rich_dataset(self.lib, "DS-PUBLIC")
        before = snapshot_tree(self.lib)
        preview = preview_dataset_delete(self.lib, "DS-PUBLIC")
        self.assertEqual(snapshot_tree(self.lib), before, "preview must not modify any file")

        self.assertEqual(preview["kind"], "dataset")
        self.assertEqual(preview["library_id"], self.library_id)
        self.assertEqual(preview["dataset_id"], "DS-PUBLIC")
        self.assertEqual(preview["title"], "Rich DS-PUBLIC")
        self.assertEqual(preview["origin"], "public")
        self.assertEqual(preview["relative_path"], "datasets/public/DS-PUBLIC")
        self.assertEqual(preview["bundle_count"], 1)
        self.assertEqual(preview["content_files"], 3)
        self.assertEqual(preview["content_bytes"], 175)
        self.assertEqual(
            set(preview),
            {
                "kind", "library_id", "dataset_id", "title", "origin", "relative_path",
                "bundle_count", "content_files", "content_bytes", "components",
                "derived_assets", "warnings", "has_downloads_manifest", "can_delete",
            },
        )
        self.assertEqual(len(preview["components"]), 3)
        comp1 = next(c for c in preview["components"] if c["component_id"] == "comp-1")
        self.assertEqual(comp1["name"], "Component One")
        self.assertEqual(comp1["local_status"], "downloaded")
        self.assertEqual(comp1["bundle_id"], "b1")
        self.assertEqual(comp1["local_dir"], "one")
        self.assertEqual(comp1["local_size_gib"], 0.5)
        comp3 = next(c for c in preview["components"] if c["component_id"] == "comp-3")
        self.assertEqual(comp3["local_status"], "not_downloaded")
        self.assertEqual(
            preview["derived_assets"],
            [
                {"asset_id": "ART-ONE-DS-PUBLIC", "title": "Filtered object"},
                {"asset_id": "ART-VERSION-DS-PUBLIC", "title": "Versioned object"},
            ],
        )
        joined = "\n".join(preview["warnings"])
        self.assertIn("资产保留", joined)
        self.assertIn("不自动删除", joined)
        self.assertIn("ART-ONE-DS-PUBLIC", joined)
        self.assertNotIn("ART-OTHER-DS-PUBLIC", joined)
        self.assertTrue(preview["has_downloads_manifest"])
        self.assertTrue(preview["can_delete"])

        with self.assertRaises(RemovalError):
            delete_dataset(self.lib, "DS-PUBLIC")
        self.assertEqual(snapshot_tree(self.lib), before, "yes=False must not modify files")

    def test_dataset_delete_moves_shell_to_trash_preserves_assets_and_downloads(self):
        ds_dir, doc_before, assets = add_rich_dataset(self.lib, "DS-PUBLIC")
        other_ds, _ = add_dataset(
            self.lib,
            "public",
            "DS-OTHER",
            components=[
                make_component(
                    "comp-x", local_status="downloaded", bundle_id="b1",
                    local_dir="x", local_size_gib="0.1",
                )
            ],
            bundles=[("b1", {"x/x.bin": b"X" * 11})],
        )
        derived_before = snapshot_tree(self.lib / "derived")
        other_before = snapshot_tree(other_ds)
        downloads_before = (ds_dir / "downloads.tsv").read_bytes()
        preview = preview_dataset_delete(self.lib, "DS-PUBLIC")

        result = delete_dataset(self.lib, "DS-PUBLIC", yes=True)
        self.assertTrue(result["deleted"])
        self.assertEqual(result["library_id"], self.library_id)
        self.assertEqual(result["derived_assets"], preview["derived_assets"])
        self.assertEqual(result["warnings"], preview["warnings"])
        self.assertFalse((self.lib / "datasets" / "public" / "DS-PUBLIC").exists())
        self.assertEqual(snapshot_tree(self.lib / "derived"), derived_before)
        self.assertEqual(snapshot_tree(other_ds), other_before)

        entry = result["trash_entry"]
        for key in ("id", "trash_id"):
            self.assertTrue(entry[key])
        self.assertEqual(entry["id"], entry["trash_id"])
        self.assertEqual(entry["dataset_id"], "DS-PUBLIC")
        self.assertEqual(entry["title"], "Rich DS-PUBLIC")
        self.assertEqual(entry["origin"], "public")
        self.assertEqual(entry["original_rel"], "datasets/public/DS-PUBLIC")
        self.assertEqual(entry["content_bytes"], 175)
        self.assertEqual(entry["content_files"], 3)
        self.assertEqual(entry["bundle_count"], 1)
        self.assertEqual(entry["library_id"], self.library_id)
        self.assertIsInstance(entry["warnings"], list)
        self.assertTrue(entry["deleted_at"])
        self.assertIn("资产保留", "\n".join(entry["warnings"]))

        trash_id = entry["trash_id"]
        entry_dir = self.lib / ".omics-library" / "trash" / trash_id
        shell = entry_dir / "dataset"
        self.assertTrue(shell.is_dir())
        for rel in ("dataset.yaml", "components.tsv", "downloads.tsv", "README.md", "notes/extra.txt"):
            self.assertTrue((shell / rel).is_file(), rel)
        self.assertFalse((shell / "bundles").exists(), "bundles content must be really deleted")
        self.assertEqual((shell / "downloads.tsv").read_bytes(), downloads_before)
        self.assertEqual((shell / "notes" / "extra.txt").read_text(encoding="utf-8"), "keep this non-bundle file\n")

        fields, rows = read_tsv(shell / "components.tsv")
        self.assertEqual(fields, COMPONENT_FIELDS)
        self.assertEqual(len(rows), 3)
        for row in rows:
            self.assertEqual(row["local_status"], "not_downloaded")
            self.assertEqual(row["bundle_id"], "")
            self.assertEqual(row["local_dir"], "")
            self.assertEqual(row["local_size_gib"], "")
            self.assertEqual(row["extra_note"], EXTRA_COMPONENT_VALUE)
        self.assertEqual({row["component_id"] for row in rows}, {"comp-1", "comp-2", "comp-3"})
        self.assertEqual(next(r for r in rows if r["component_id"] == "comp-1")["purpose"], "purpose of comp-1")

        shell_doc = load_yaml(shell / "dataset.yaml")
        self.assertEqual(shell_doc["id"], "DS-PUBLIC")
        self.assertEqual(shell_doc["title"], "Rich DS-PUBLIC")
        self.assertEqual(shell_doc["local_state"], "not_downloaded")
        self.assertEqual(shell_doc["size_gib"], 0)
        self.assertEqual(shell_doc[DATASET_EXTRA_KEY], DATASET_EXTRA_VALUE)
        self.assertEqual(shell_doc["summary"], doc_before["summary"])
        self.assertEqual(shell_doc["study"], doc_before["study"])
        self.assertEqual(shell_doc["accession"], "DS-PUBLIC")
        readme = (shell / "README.md").read_text(encoding="utf-8")
        self.assertIn("Rich DS-PUBLIC", readme)
        self.assertIn("Component One", readme)
        self.assertIn("not_downloaded", readme)
        self.assertIn("ART-ONE-DS-PUBLIC", readme)
        self.assertNotIn("ART-OTHER-DS-PUBLIC", readme)

        trash_doc = load_yaml(entry_dir / "trash.yaml")
        self.assertEqual(trash_doc["schema"], "omics-trash/v1")
        self.assertEqual(trash_doc["id"], trash_id)
        self.assertEqual(trash_doc["library_id"], self.library_id)
        self.assertEqual(trash_doc["dataset_id"], "DS-PUBLIC")
        self.assertEqual(trash_doc["title"], "Rich DS-PUBLIC")
        self.assertEqual(trash_doc["origin"], "public")
        self.assertEqual(trash_doc["original_rel"], "datasets/public/DS-PUBLIC")
        self.assertEqual(trash_doc["deleted_at"], entry["deleted_at"])
        self.assertEqual(trash_doc["content_bytes"], 175)
        self.assertEqual(trash_doc["content_files"], 3)
        self.assertEqual(trash_doc["bundle_count"], 1)
        self.assertEqual(trash_doc["components_reset"], 3)
        self.assertEqual(trash_doc["warnings"], entry["warnings"])

        listed = list_trash(self.lib)
        self.assertEqual(len(listed), 1)
        self.assertEqual(listed[0], entry)
        self.assertEqual(listed[0]["trash_id"], trash_id)
        self.assertEqual(list((self.lib / "staging").iterdir()), [])

    def test_dataset_delete_without_manifest_uses_traversal_stats(self):
        ds_dir, _ = add_dataset(
            self.lib,
            "public",
            "DS-NOMAN",
            components=[
                make_component(
                    "comp-a", local_status="downloaded", bundle_id="b1",
                    local_dir="data", local_size_gib="0.1",
                )
            ],
            bundles=[],
        )
        add_bundle(
            ds_dir, "b1",
            {"data/x.bin": b"x" * 40, "data/sub/y.bin": b"y" * 60, "other/z.bin": b"z" * 5},
            dataset_id="DS-NOMAN",
            write_manifest=False,
        )
        preview = preview_dataset_delete(self.lib, "DS-NOMAN")
        self.assertEqual(preview["bundle_count"], 1)
        self.assertEqual(preview["content_files"], 3)
        self.assertEqual(preview["content_bytes"], 105)
        self.assertTrue(any("缺少 manifest.tsv" in warning for warning in preview["warnings"]))
        self.assertTrue(preview["can_delete"])
        result = delete_dataset(self.lib, "DS-NOMAN", yes=True)
        self.assertEqual(result["trash_entry"]["content_files"], 3)
        self.assertEqual(result["trash_entry"]["content_bytes"], 105)
        shell = self.lib / ".omics-library" / "trash" / result["trash_entry"]["trash_id"] / "dataset"
        self.assertFalse((shell / "bundles").exists())
        self.assertTrue((shell / "components.tsv").is_file())

    def test_dataset_delete_prepare_failure_restores_original_dataset(self):
        ds_dir, _doc, _assets = add_rich_dataset(self.lib, "DS-PREPFAIL")
        before = snapshot_tree(ds_dir)
        derived_before = snapshot_tree(self.lib / "derived")
        original_dump = removal.dump_yaml

        def failing_dump(path, data):
            if Path(path).name == "dataset.yaml":
                raise RuntimeError("simulated metadata write failure")
            return original_dump(path, data)

        with mock.patch.object(removal, "dump_yaml", side_effect=failing_dump):
            with self.assertRaises(RemovalError) as ctx:
                delete_dataset(self.lib, "DS-PREPFAIL", yes=True)
        self.assertIn("original dataset was restored", str(ctx.exception))
        self.assertTrue(ds_dir.is_dir())
        self.assertEqual(snapshot_tree(ds_dir), before)
        self.assertEqual(snapshot_tree(self.lib / "derived"), derived_before)
        self.assertEqual(list_trash(self.lib), [])
        trash_root = self.lib / ".omics-library" / "trash"
        if trash_root.exists():
            self.assertEqual(list(trash_root.iterdir()), [])

    def test_dataset_delete_trash_yaml_failure_rolls_back_swapped_shell(self):
        ds_dir, _doc, _assets = add_rich_dataset(self.lib, "DS-SWAPFAIL")
        before = snapshot_tree(ds_dir)
        original_dump = removal.dump_yaml

        def failing_dump(path, data):
            if Path(path).name == "trash.yaml":
                raise RuntimeError("simulated trash.yaml write failure")
            return original_dump(path, data)

        with mock.patch.object(removal, "dump_yaml", side_effect=failing_dump):
            with self.assertRaises(RemovalError) as ctx:
                delete_dataset(self.lib, "DS-SWAPFAIL", yes=True)
        self.assertIn("original dataset was restored", str(ctx.exception))
        self.assertTrue(ds_dir.is_dir())
        self.assertEqual(snapshot_tree(ds_dir), before)
        self.assertEqual(list_trash(self.lib), [])
        trash_root = self.lib / ".omics-library" / "trash"
        if trash_root.exists():
            self.assertEqual(list(trash_root.iterdir()), [])

    def test_dataset_delete_cleanup_failure_keeps_valid_trash_shell_and_restores(self):
        ds_dir, _doc, _assets = add_rich_dataset(self.lib, "DS-CLEANUPFAIL")
        original_remove_tree = removal.remove_tree

        def failing_remove_tree(path):
            if Path(str(path)).name == ".shell-old":
                raise OSError("simulated bundle cleanup failure")
            return original_remove_tree(path)

        with mock.patch.object(removal, "remove_tree", side_effect=failing_remove_tree):
            with self.assertRaises(RemovalError) as ctx:
                delete_dataset(self.lib, "DS-CLEANUPFAIL", yes=True)
        self.assertIn("trash_id=", str(ctx.exception))
        self.assertFalse(ds_dir.exists(), "dataset must not stay half-deleted under datasets")
        listed = list_trash(self.lib)
        self.assertEqual(len(listed), 1)
        entry = listed[0]
        entry_dir = self.lib / ".omics-library" / "trash" / entry["trash_id"]
        shell = entry_dir / "dataset"
        self.assertTrue((shell / "dataset.yaml").is_file())
        self.assertTrue((shell / "components.tsv").is_file())
        self.assertFalse((shell / "bundles").exists())
        self.assertTrue(any("删除 bundles 内容失败" in warning for warning in entry["warnings"]))
        self.assertTrue((entry_dir / ".shell-old" / "bundles").is_dir())

        restored = restore_dataset(self.lib, entry["trash_id"])
        self.assertTrue(restored["restored"])
        self.assertTrue(ds_dir.is_dir())
        self.assertFalse(entry_dir.exists(), "restore cleans the whole entry including residual old shell")
        self.assertFalse((ds_dir / "bundles").exists())
        _, rows = read_tsv(ds_dir / "components.tsv")
        self.assertTrue(all(row["local_status"] == "not_downloaded" for row in rows))

    def test_restore_roundtrip_public_and_own(self):
        for origin in ("public", "own"):
            with self.subTest(origin=origin):
                dataset_id = f"DS-RESTORE-{origin.upper()}"
                ds_dir, _doc, assets = add_rich_dataset(self.lib, dataset_id, origin=origin)
                downloads_before = (ds_dir / "downloads.tsv").read_bytes()
                derived_before = snapshot_tree(self.lib / "derived")
                delete_result = delete_dataset(self.lib, dataset_id, yes=True)
                trash_id = delete_result["trash_entry"]["trash_id"]
                self.assertFalse(ds_dir.exists())
                listed_ids = [item["trash_id"] for item in list_trash(self.lib)]
                self.assertIn(trash_id, listed_ids)
                entry_dir = self.lib / ".omics-library" / "trash" / trash_id
                self.assertTrue(entry_dir.is_dir())

                restored = restore_dataset(self.lib, trash_id)
                self.assertEqual(
                    restored,
                    {
                        "restored": True,
                        "trash_id": trash_id,
                        "dataset_id": dataset_id,
                        "relative_path": f"datasets/{origin}/{dataset_id}",
                        "library_id": self.library_id,
                    },
                )
                self.assertTrue(ds_dir.is_dir())
                self.assertFalse(entry_dir.exists(), "trash entry directory must be cleaned")
                self.assertNotIn(trash_id, [item["trash_id"] for item in list_trash(self.lib)])
                self.assertEqual((ds_dir / "downloads.tsv").read_bytes(), downloads_before)
                self.assertFalse((ds_dir / "bundles").exists())
                self.assertEqual(snapshot_tree(self.lib / "derived"), derived_before)
                _, rows = read_tsv(ds_dir / "components.tsv")
                self.assertEqual(len(rows), 3)
                self.assertTrue(all(row["local_status"] == "not_downloaded" for row in rows))
                self.assertTrue(all(row["bundle_id"] == "" for row in rows))
                restored_doc = load_yaml(ds_dir / "dataset.yaml")
                self.assertEqual(restored_doc["id"], dataset_id)
                self.assertEqual(restored_doc["local_state"], "not_downloaded")
                self.assertEqual(restored_doc["size_gib"], 0)
                self.assertTrue((ds_dir / "README.md").is_file())
                snapshot_after_restore = snapshot_tree(ds_dir)

                with self.assertRaises(RemovalError):
                    restore_dataset(self.lib, trash_id)
                self.assertEqual(snapshot_tree(ds_dir), snapshot_after_restore)

    def test_restore_refuses_existing_target_and_keeps_trash(self):
        ds_dir, _doc, _assets = add_rich_dataset(self.lib, "DS-CONFLICT")
        delete_result = delete_dataset(self.lib, "DS-CONFLICT", yes=True)
        trash_id = delete_result["trash_entry"]["trash_id"]
        entry_dir = self.lib / ".omics-library" / "trash" / trash_id
        trash_before = snapshot_tree(entry_dir)

        ds_dir.mkdir(parents=True, exist_ok=True)
        sentinel = ds_dir / "sentinel.txt"
        sentinel.write_bytes(b"existing target must survive")

        with self.assertRaises(RemovalError):
            restore_dataset(self.lib, trash_id)
        self.assertEqual(sentinel.read_bytes(), b"existing target must survive")
        self.assertEqual(snapshot_tree(entry_dir), trash_before, "failed restore must keep trash intact")
        self.assertIn(trash_id, [item["trash_id"] for item in list_trash(self.lib)])

        sentinel.unlink()
        ds_dir.rmdir()
        restored = restore_dataset(self.lib, trash_id)
        self.assertTrue(restored["restored"])
        self.assertFalse(entry_dir.exists())
        self.assertTrue((ds_dir / "dataset.yaml").is_file())
        self.assertTrue((ds_dir / "components.tsv").is_file())
        self.assertFalse((ds_dir / "bundles").exists())

    def test_list_trash_sorts_and_skips_corrupt_entries(self):
        trash_root = self.lib / ".omics-library" / "trash"
        trash_root.mkdir(parents=True, exist_ok=True)
        # Valid entries, intentionally created out of chronological order.
        write_trash_entry(
            self.lib, "TRASH-OLD", dataset_id="DS-OLD", deleted_at="2026-01-01T10:00:00+08:00",
            library_id=self.library_id,
        )
        write_trash_entry(
            self.lib, "TRASH-NEW", dataset_id="DS-NEW", origin="own",
            deleted_at="2026-03-01T10:00:00+08:00", library_id=self.library_id,
        )
        write_trash_entry(
            self.lib, "TRASH-MID", dataset_id="DS-MID", deleted_at="2026-02-01T10:00:00+08:00",
            library_id=self.library_id,
        )
        # Corrupt entries: all must be skipped without failing the whole listing.
        write_trash_entry(
            self.lib, "TRASH-BADSCHEMA", dataset_id="DS-BADSCHEMA", schema="bogus/v9",
            deleted_at="2026-04-01T10:00:00+08:00", library_id=self.library_id,
        )
        write_trash_entry(
            self.lib, "TRASH-NOSHELL", dataset_id="DS-NOSHELL", with_shell=False,
            deleted_at="2026-04-02T10:00:00+08:00", library_id=self.library_id,
        )
        write_trash_entry(
            self.lib, "TRASH-IDMISMATCH", dataset_id="DS-IDMISMATCH", doc_id="TRASH-OTHER",
            deleted_at="2026-04-03T10:00:00+08:00", library_id=self.library_id,
        )
        write_trash_entry(
            self.lib, "TRASH-FOREIGN", dataset_id="DS-FOREIGN", library_id="LIB-OTHER",
            deleted_at="2026-04-04T10:00:00+08:00",
        )
        write_trash_entry(
            self.lib, "TRASH-BADREL", dataset_id="DS-BADREL", original_rel="../outside",
            deleted_at="2026-04-05T10:00:00+08:00", library_id=self.library_id,
        )
        write_trash_entry(
            self.lib, "TRASH-BADDATE", dataset_id="DS-BADDATE", deleted_at="not-a-date",
            library_id=self.library_id,
        )
        write_trash_entry(
            self.lib, "TRASH-SHELLID", dataset_id="DS-SHELLID", shell_dataset_id="OTHER-ID",
            deleted_at="2026-04-06T10:00:00+08:00", library_id=self.library_id,
        )
        bad_yaml_dir = trash_root / "TRASH-BADYAML"
        bad_yaml_dir.mkdir(parents=True, exist_ok=True)
        (bad_yaml_dir / "trash.yaml").write_text("id: [unclosed\n", encoding="utf-8")
        (trash_root / "NOT-A-DIR.txt").write_text("ignore me", encoding="utf-8")

        listed = list_trash(self.lib)
        self.assertEqual([item["trash_id"] for item in listed], ["TRASH-NEW", "TRASH-MID", "TRASH-OLD"])
        self.assertEqual([item["id"] for item in listed], ["TRASH-NEW", "TRASH-MID", "TRASH-OLD"])
        self.assertTrue(all(item["trash_id"] == item["id"] for item in listed))
        self.assertEqual(listed[0]["origin"], "own")
        self.assertEqual(listed[0]["deleted_at"], "2026-03-01T10:00:00+08:00")
        self.assertEqual(listed[0]["dataset_id"], "DS-NEW")
        self.assertEqual(listed[0]["library_id"], self.library_id)

        # Corrupt entries still exist on disk but are ignored by list_trash.
        self.assertTrue((trash_root / "TRASH-BADSCHEMA").is_dir())
        # A valid-looking entry with a bad deleted_at is also refused by restore.
        with self.assertRaises(RemovalError):
            restore_dataset(self.lib, "TRASH-BADDATE")

    def test_path_safety_for_dataset_ids_ids_and_trash_metadata(self):
        outside = self.root / "outside-ds"
        outside.mkdir(parents=True, exist_ok=True)
        (outside / "precious.txt").write_bytes(b"precious")
        outside_before = snapshot_tree(outside)

        for bad_id in ("../outside", "..", ".", "a/b", "a\\b", "C:evil", ""):
            with self.subTest(dataset_id=bad_id):
                with self.assertRaises(RemovalError):
                    preview_dataset_delete(self.lib, bad_id)
                with self.assertRaises(RemovalError):
                    delete_dataset(self.lib, bad_id, yes=True)

        # dataset.yaml id mismatch is refused and nothing moves.
        mismatch = self.lib / "datasets" / "public" / "DS-MISMATCH"
        mismatch.mkdir(parents=True, exist_ok=True)
        dump_yaml(mismatch / "dataset.yaml", {"schema": "omics-dataset/v1", "id": "OTHER-ID", "title": "Mismatch"})
        write_components(mismatch, [make_component("comp-a")])
        mismatch_before = snapshot_tree(mismatch)
        with self.assertRaises(RemovalError):
            preview_dataset_delete(self.lib, "DS-MISMATCH")
        with self.assertRaises(RemovalError):
            delete_dataset(self.lib, "DS-MISMATCH", yes=True)
        self.assertEqual(snapshot_tree(mismatch), mismatch_before)

        # Symlinked dataset directory escaping the library is refused; outside untouched.
        outside_dataset = outside / "LINKED-DS"
        (outside_dataset / "bundles" / "b1" / "files" / "a").mkdir(parents=True, exist_ok=True)
        dump_yaml(
            outside_dataset / "dataset.yaml",
            {"schema": "omics-dataset/v1", "id": "DS-LINKED", "title": "Escaping dataset"},
        )
        write_components(
            outside_dataset,
            [make_component("comp-a", local_status="downloaded", bundle_id="b1", local_dir="a", local_size_gib="0.1")],
        )
        (outside_dataset / "bundles" / "b1" / "files" / "a" / "precious.bin").write_bytes(b"precious bundle")
        outside_before = snapshot_tree(outside)
        try:
            os.symlink(outside_dataset, self.lib / "datasets" / "public" / "DS-LINKED", target_is_directory=True)
            symlink_available = True
        except (OSError, NotImplementedError):
            symlink_available = False
        if symlink_available:
            with self.assertRaises(RemovalError):
                preview_dataset_delete(self.lib, "DS-LINKED")
            with self.assertRaises(RemovalError):
                delete_dataset(self.lib, "DS-LINKED", yes=True)
            self.assertEqual(snapshot_tree(outside), outside_before)

        # Trash entry metadata with a malicious / mismatched original_rel is refused.
        trash_root = self.lib / ".omics-library" / "trash"
        trash_root.mkdir(parents=True, exist_ok=True)
        for trash_id, original_rel in (
            ("TRASH-EVIL", "../outside-ds/LINKED-DS"),
            ("TRASH-MISMATCH", "datasets/public/OTHER-DS"),
        ):
            write_trash_entry(
                self.lib, trash_id, dataset_id="DS-TRASH", original_rel=original_rel,
                library_id=self.library_id,
            )
            before = snapshot_tree(trash_root / trash_id)
            with self.assertRaises(RemovalError):
                restore_dataset(self.lib, trash_id)
            self.assertEqual(snapshot_tree(trash_root / trash_id), before)
            self.assertNotIn(trash_id, [item["trash_id"] for item in list_trash(self.lib)])
            self.assertFalse((self.lib / "datasets" / "public" / "DS-TRASH").exists())
        self.assertEqual(snapshot_tree(outside), outside_before)

        for bad_trash in ("../outside", "..", ".", "a/b", "a\\b", ""):
            with self.subTest(trash_id=bad_trash):
                with self.assertRaises(RemovalError):
                    restore_dataset(self.lib, bad_trash)


if __name__ == "__main__":
    unittest.main()
