# -*- coding: utf-8 -*-
import csv
import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from openpyxl import load_workbook

from omicsds.assets import add_derived_asset
from omicsds.catalog import load_catalog, refresh_catalog, resolve_dataset, search_datasets
from omicsds.edit import DatasetEditError, update_dataset_metadata
from omicsds.library import LibraryError, create_library, delete_library, inspect_library, register_library, rename_library, unregister_library
from omicsds.migrate import build_migration_plan, write_plan
from omicsds.project import ProjectAuditError, audit_project, write_project_audit
from omicsds.registry import catalog_cache_path, load_registry, registry_path, save_registry
from omicsds.transfer import TransferError, _copy_one_file, apply_migration, verify_library
from omicsds.util import dump_yaml, load_yaml, long_path, remove_tree, write_json


def add_dataset(lib_root: Path, origin: str, dataset_id: str, *, title: str, aliases=None, accession: str = "", components=None, summary_short: str = "", data_type: str = ""):
    base = lib_root / "datasets" / origin / dataset_id
    base.mkdir(parents=True, exist_ok=True)
    doc = {
        "schema": "omics-dataset/v1",
        "id": dataset_id,
        "title": title,
        "aliases": aliases or [],
        "origin": origin,
        "source": "GEO" if origin == "public" else "company",
        "accession": accession,
        "assay": "scRNA-seq",
        "species": "Homo sapiens",
        "tags": ["demo", "test"],
        "summary": "Demo dataset for tests.",
        "study": {"title": "A demo study", "first_author": "Doe", "year": 2024, "journal": "Demo Journal", "doi": "10.1000/demo"},
    }
    if summary_short:
        doc["summary_short"] = summary_short
    if data_type:
        doc["data_type"] = data_type
    dump_yaml(base / "dataset.yaml", doc)
    fd = None
    fields = ["component_id", "name", "type", "purpose", "purpose_short", "scope", "local_status", "bundle_id", "local_dir", "local_size_gib", "source_url", "notes"]
    with open(base / "components.tsv", "w", encoding="utf-8", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=fields, delimiter="\t")
        w.writeheader()
        for c in components or []:
            w.writerow({k: c.get(k, "") for k in fields})
    return base


def add_asset(lib_root: Path, asset_id: str, dataset_id: str):
    d = lib_root / "derived" / asset_id
    d.mkdir(parents=True, exist_ok=True)
    doc = {
        "schema": "omics-derived-asset/v1",
        "id": asset_id,
        "title": "Filtered demo object",
        "description": "QC-filtered object for downstream analyses.",
        "asset_type": "filtered_h5ad",
        "derived_from": [dataset_id],
        "produced_by": {"project": "demo-project", "run": "run-001"},
        "format": "h5ad",
        "size_gib": 0.5,
        "status": "validated",
        "created_at": "2026-12-25T18:00:00+08:00",
        "reuse_notes": "Use for downstream clustering; not for raw QC.",
    }
    dump_yaml(d / "asset.yaml", doc)


class LibraryAndCatalogTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.lib = self.root / "LibMain"

    def tearDown(self):
        self.tmp.cleanup()

    def test_create_library_structure_and_registry(self):
        res = create_library(self.lib, "Test demo library", home=self.home)
        lib_id = res["library"]["id"]
        self.assertTrue((self.lib / ".omics-library" / "library.yaml").exists())
        for rel in ["datasets/public", "datasets/own", "derived", "references", "staging", "legacy"]:
            self.assertTrue((self.lib / rel).is_dir(), rel)
        self.assertTrue((self.lib / "README.md").exists())
        self.assertTrue((self.lib / "INDEX.xlsx").exists())
        wb = load_workbook(self.lib / "INDEX.xlsx", read_only=True)
        self.assertEqual(wb.sheetnames, ["Datasets", "Components", "Derived_Assets"])
        self.assertEqual(wb["Datasets"]["A1"].value, "数据集 ID")
        wb.close()
        reg = load_registry(self.home)
        self.assertNotIn("default_library", reg)
        self.assertNotIn("role", reg["libraries"][0])
        self.assertEqual(len(reg["libraries"]), 1)

    def test_create_rejects_non_empty_and_overlap(self):
        self.lib.mkdir()
        (self.lib / "existing.txt").write_text("do not touch", encoding="utf-8")
        with self.assertRaises(LibraryError):
            create_library(self.lib, "Bad", home=self.home)
        self.assertEqual((self.lib / "existing.txt").read_text(encoding="utf-8"), "do not touch")
        other = self.root / "LibTwo"
        create_library(other, "Main", home=self.home)
        with self.assertRaises(LibraryError):
            create_library(other / "nested", "Nested", home=self.home)

    def test_register_existing_library(self):
        res = create_library(self.lib, "Main", home=self.home)
        self.home2 = self.root / "home2"
        # Drop registry copy and register the existing library from another home.
        self.assertNotIn("default_library", load_registry(self.home2))
        out = register_library(self.lib, home=self.home2)
        self.assertEqual(out["library"]["id"], res["library"]["id"])
        self.assertTrue(load_registry(self.home2)["libraries"])

    def test_rename_library_display_name_only(self):
        res = create_library(self.lib, "Old Display Name", home=self.home)
        lib_id = res["library"]["id"]
        old_path = res["library"]["path"]
        add_dataset(self.lib, "public", "SYN-RENAME", title="Rename demo")
        dataset_yaml = self.lib / "datasets" / "public" / "SYN-RENAME" / "dataset.yaml"
        dataset_bytes = dataset_yaml.read_bytes()
        marker_before = load_yaml(self.lib / ".omics-library" / "library.yaml")

        out = rename_library(lib_id, "Portable Atlas", home=self.home)
        self.assertTrue(out["renamed"])
        self.assertEqual(out["previous_name"], "Old Display Name")
        self.assertEqual(out["library"]["id"], lib_id)
        self.assertEqual(out["library"]["path"], old_path)
        reg = load_registry(self.home)["libraries"][0]
        self.assertEqual(reg["name"], "Portable Atlas")
        self.assertEqual(reg["id"], lib_id)
        self.assertEqual(reg["path"], old_path)
        marker = load_yaml(self.lib / ".omics-library" / "library.yaml")
        self.assertEqual(marker["name"], "Portable Atlas")
        self.assertEqual(marker["id"], lib_id)
        self.assertEqual(marker["created_at"], marker_before["created_at"])
        self.assertEqual(dataset_yaml.read_bytes(), dataset_bytes)
        self.assertIn("- 库名：Portable Atlas\n", (self.lib / "README.md").read_text(encoding="utf-8"))
        self.assertFalse(rename_library(lib_id, "Portable Atlas", home=self.home)["renamed"])

        cat = refresh_catalog(self.home)
        self.assertEqual(cat["libraries"][0]["name"], "Portable Atlas")
        self.assertEqual(cat["datasets"][0]["library_name"], "Portable Atlas")
        # A second device registering this library picks up the name stored in
        # the library marker, not a name kept only in the first registry.
        home2 = self.root / "portable-home"
        register_library(self.lib, home=home2)
        self.assertEqual(load_registry(home2)["libraries"][0]["name"], "Portable Atlas")
        # A stale local registry is reconciled from the marker on refresh.
        stale = load_registry(home2)
        stale["libraries"][0]["name"] = "Stale local name"
        dump_yaml(registry_path(home2), stale)
        refresh_catalog(home2)
        self.assertEqual(load_registry(home2)["libraries"][0]["name"], "Portable Atlas")

        # Offline libraries cannot be renamed consistently; keep the old name.
        moved = self.root / "MovedRenameLibrary"
        self.lib.rename(moved)
        with self.assertRaises(LibraryError):
            rename_library(lib_id, "Offline Rename", home=self.home)
        self.assertEqual(load_registry(self.home)["libraries"][0]["name"], "Portable Atlas")

    def test_cli_rename_updates_cache_without_full_scan(self):
        from omicsds import cli

        res = create_library(self.lib, "Old Cache Name", home=self.home)
        lib_id = res["library"]["id"]
        add_dataset(self.lib, "public", "SYN-CACHE-RENAME", title="Cache rename demo")
        dataset_yaml = self.lib / "datasets" / "public" / "SYN-CACHE-RENAME" / "dataset.yaml"
        dataset_bytes = dataset_yaml.read_bytes()
        refresh_catalog(self.home)

        # Add asset, nested asset and duplicate metadata to the cached snapshot;
        # all display-name references must follow without a library rescan.
        cat = load_catalog(self.home)
        cat["assets"] = [{"library_id": lib_id, "library_name": "Old Cache Name", "asset_id": "SYN-ASSET"}]
        cat["datasets"][0]["derived_assets"] = [{"library_id": lib_id, "library_name": "Old Cache Name", "asset_id": "SYN-ASSET"}]
        cat["duplicates"] = [{
            "kind": "dataset_id", "key": "syn", "dataset_ids": ["SYN-CACHE-RENAME"],
            "libraries": [
                {"id": lib_id, "name": "Old Cache Name", "online": True},
                {"id": "LIB-OTHER", "name": "Other", "online": True},
            ],
        }]
        write_json(catalog_cache_path(self.home), cat)
        index_before = (self.lib / "INDEX.xlsx").read_bytes()

        with mock.patch("omicsds.cli.refresh_catalog", side_effect=AssertionError("full catalog refresh must not run during rename")):
            stdout = io.StringIO()
            with redirect_stdout(stdout):
                rc = cli._cmd_library(SimpleNamespace(
                    library_command="rename", id=lib_id, name="New Fast Name", json=True, home=self.home,
                ))
        self.assertEqual(rc, 0)
        self.assertTrue(json.loads(stdout.getvalue())["renamed"])
        updated = load_catalog(self.home)
        self.assertEqual(updated["libraries"][0]["name"], "New Fast Name")
        self.assertEqual(updated["datasets"][0]["library_name"], "New Fast Name")
        self.assertEqual(updated["assets"][0]["library_name"], "New Fast Name")
        self.assertEqual(updated["datasets"][0]["derived_assets"][0]["library_name"], "New Fast Name")
        self.assertEqual(updated["duplicates"][0]["libraries"][0]["name"], "New Fast Name")
        self.assertEqual(updated["duplicates"][0]["libraries"][1]["name"], "Other")
        self.assertEqual(load_registry(self.home)["libraries"][0]["name"], "New Fast Name")
        self.assertEqual(load_yaml(self.lib / ".omics-library" / "library.yaml")["name"], "New Fast Name")
        self.assertEqual((self.lib / "INDEX.xlsx").read_bytes(), index_before)
        self.assertEqual(dataset_yaml.read_bytes(), dataset_bytes)

    def test_unregister_library_removes_registration_only(self):
        from omicsds import cli

        first = create_library(self.lib, "Keep Contents", home=self.home)
        lib_id = first["library"]["id"]
        other_lib = self.root / "OtherLibrary"
        second = create_library(other_lib, "Other", home=self.home)
        other_id = second["library"]["id"]
        add_dataset(self.lib, "public", "SYN-UNREGISTER", title="Unregister keeps files")
        refresh_catalog(self.home)

        dataset_file = self.lib / "datasets" / "public" / "SYN-UNREGISTER" / "dataset.yaml"
        dataset_bytes = dataset_file.read_bytes()
        marker_before = (self.lib / ".omics-library" / "library.yaml").read_bytes()
        index_before = (self.lib / "INDEX.xlsx").read_bytes()
        readme_before = (self.lib / "README.md").read_bytes()

        # Add cached asset/recycle/duplicate references so cache cleanup is covered.
        cat = load_catalog(self.home)
        cat["assets"] = [{"library_id": lib_id, "library_name": "Keep Contents", "asset_id": "SYN-ASSET"}]
        cat["recycle_bin"] = [{"library_id": lib_id, "trash_id": "SYN-TRASH", "dataset_id": "SYN-TRASH"}]
        cat["duplicates"] = [{
            "kind": "dataset_id", "key": "syn-unregister", "dataset_ids": ["SYN-UNREGISTER"],
            "libraries": [{"id": lib_id, "name": "Keep Contents"}, {"id": other_id, "name": "Other"}],
        }]
        write_json(catalog_cache_path(self.home), cat)

        with mock.patch("omicsds.cli.refresh_catalog", side_effect=AssertionError("full catalog refresh must not run during unregister")):
            stdout = io.StringIO()
            with redirect_stdout(stdout):
                rc = cli._cmd_library(SimpleNamespace(
                    library_command="unregister", id=lib_id, json=True, home=self.home,
                ))
        self.assertEqual(rc, 0)
        payload = json.loads(stdout.getvalue())
        self.assertTrue(payload["unregistered"])
        self.assertTrue(payload["contents_preserved"])
        self.assertEqual(payload["library"]["id"], lib_id)

        registry = load_registry(self.home)
        self.assertEqual([lib["id"] for lib in registry["libraries"]], [other_id])
        updated = load_catalog(self.home)
        self.assertEqual([lib["id"] for lib in updated["libraries"]], [other_id])
        self.assertEqual(updated["datasets"], [])
        self.assertEqual(updated["assets"], [])
        self.assertEqual(updated["recycle_bin"], [])
        self.assertEqual(updated["duplicates"], [])

        # Everything on the library disk remains byte-identical.
        self.assertEqual(dataset_file.read_bytes(), dataset_bytes)
        self.assertEqual((self.lib / ".omics-library" / "library.yaml").read_bytes(), marker_before)
        self.assertEqual((self.lib / "INDEX.xlsx").read_bytes(), index_before)
        self.assertEqual((self.lib / "README.md").read_bytes(), readme_before)

        # The untouched library can be registered again afterwards.
        again = register_library(self.lib, home=self.home)
        self.assertEqual(again["library"]["id"], lib_id)
        self.assertEqual(len(load_registry(self.home)["libraries"]), 2)
        with self.assertRaises(LibraryError):
            unregister_library(lib_id, home=self.root / "missing-home")

    def test_delete_library_completely_removes_directory_and_registration(self):
        from omicsds import cli

        first = create_library(self.lib, "Full Delete Library", home=self.home)
        lib_id = first["library"]["id"]
        other = self.root / "OtherLibraryKeep"
        second = create_library(other, "Other Keep", home=self.home)
        other_id = second["library"]["id"]
        dataset_dir = add_dataset(self.lib, "public", "SYN-DELETE-LIB", title="Deleted with library")
        (dataset_dir / "payload.bin").write_bytes(b"\x00\x01payload")
        (dataset_dir / "readonly.txt").write_text("read only", encoding="utf-8")
        os.chmod(dataset_dir / "readonly.txt", 0o444)
        add_asset(self.lib, "SYN-ASSET-DELETE", "SYN-DELETE-LIB")
        refresh_catalog(self.home)

        # Dry-run validates the target and changes nothing.
        preview = delete_library(lib_id, dry_run=True, home=self.home)
        self.assertTrue(preview["dry_run"])
        self.assertTrue(preview["would_delete"])
        self.assertFalse(preview["deleted"])
        self.assertFalse(preview["unregistered"])
        self.assertTrue(self.lib.exists())
        self.assertEqual(len(load_registry(self.home)["libraries"]), 2)

        # A wrong or missing confirmation name never deletes files.
        for bad_name in ("", "wrong name"):
            with self.assertRaises(LibraryError):
                delete_library(lib_id, confirm_name=bad_name, home=self.home)
            self.assertTrue(self.lib.exists())
            self.assertEqual(len(load_registry(self.home)["libraries"]), 2)

        # The CLI layer requires --yes for an actual deletion.
        with self.assertRaises(LibraryError):
            cli._cmd_library(SimpleNamespace(
                library_command="delete", id=lib_id, confirm_name="Full Delete Library",
                dry_run=False, yes=False, json=True, home=self.home,
            ))
        self.assertTrue(self.lib.exists())

        stdout = io.StringIO()
        with redirect_stdout(stdout):
            rc = cli._cmd_library(SimpleNamespace(
                library_command="delete", id=lib_id, confirm_name="Full Delete Library",
                dry_run=False, yes=True, json=True, home=self.home,
            ))
        self.assertEqual(rc, 0)
        payload = json.loads(stdout.getvalue())
        self.assertTrue(payload["deleted"])
        self.assertTrue(payload["unregistered"])
        self.assertFalse(payload["contents_preserved"])
        self.assertFalse(payload["dry_run"])

        self.assertFalse(self.lib.exists())
        self.assertTrue(other.exists())
        registry = load_registry(self.home)
        self.assertEqual([lib["id"] for lib in registry["libraries"]], [other_id])
        updated = load_catalog(self.home)
        self.assertEqual([lib["id"] for lib in updated["libraries"]], [other_id])
        self.assertEqual(updated["datasets"], [])
        self.assertEqual(updated["assets"], [])

        with self.assertRaises(LibraryError):
            delete_library(lib_id, confirm_name="Full Delete Library", home=self.home)
        with self.assertRaises(LibraryError):
            unregister_library(lib_id, home=self.home)

    def test_delete_library_guards_offline_downloads_marker_protected_paths_and_overlap(self):
        first = create_library(self.lib, "Guarded Library", home=self.home)
        lib_id = first["library"]["id"]
        marker_file = self.lib / ".omics-library" / "library.yaml"

        # Unfinished download jobs block complete deletion.
        jobs_dir = self.home / "download-jobs"
        jobs_dir.mkdir(parents=True, exist_ok=True)
        job_file = jobs_dir / "dl-delete-guard.json"
        write_json(job_file, {
            "schema": "omics-download-job/v1", "id": "dl-delete-guard", "library_id": lib_id,
            "dataset_id": "SYN-GUARD", "component_ids": ["c1"], "status": "running",
        })
        with self.assertRaises(LibraryError) as raised:
            delete_library(lib_id, confirm_name="Guarded Library", home=self.home)
        self.assertIn("下载任务", str(raised.exception))
        self.assertTrue(self.lib.exists())
        job_file.unlink()

        # A marker whose ID differs from the registry is never trusted.
        marker = load_yaml(marker_file) or {}
        marker["id"] = "LIB-MISMATCH"
        dump_yaml(marker_file, marker)
        with self.assertRaises(LibraryError):
            delete_library(lib_id, confirm_name="Guarded Library", home=self.home)
        self.assertTrue(self.lib.exists())
        marker["id"] = lib_id
        dump_yaml(marker_file, marker)

        # Never delete a directory that contains the user's home directory.
        with mock.patch("omicsds.library.Path.home", return_value=self.lib):
            with self.assertRaises(LibraryError):
                delete_library(lib_id, confirm_name="Guarded Library", home=self.home)
        self.assertTrue(self.lib.exists())

        # An offline/unplugged library is left registered and untouched.
        moved = self.root / "MovedOfflineLibrary"
        self.lib.rename(moved)
        with self.assertRaises(LibraryError) as raised:
            delete_library(lib_id, confirm_name="Guarded Library", home=self.home)
        self.assertIn("库目录不存在", str(raised.exception))
        self.assertEqual(len(load_registry(self.home)["libraries"]), 1)
        moved.rename(self.lib)

        # A second registered library nested inside the target blocks deletion.
        nested = self.lib / "datasets" / "nested-registered-library"
        nested.mkdir(parents=True)
        registry = load_registry(self.home)
        registry["libraries"].append({
            "id": "LIB-NESTED-OTHER", "name": "Nested Other", "path": str(nested),
            "added_at": "2026-01-01T00:00:00+08:00",
        })
        save_registry(registry, self.home)
        with self.assertRaises(LibraryError) as raised:
            delete_library(lib_id, confirm_name="Guarded Library", home=self.home)
        self.assertIn("重叠", str(raised.exception))
        self.assertTrue(self.lib.exists())
        self.assertEqual(len(load_registry(self.home)["libraries"]), 2)

    def test_cli_pythonw_null_streams_do_not_crash(self):
        import sys
        from omicsds import cli

        with mock.patch.object(sys, "stdout", None), mock.patch.object(sys, "stderr", None):
            with self.assertRaises(SystemExit) as raised:
                cli.main(["--version"])
            for stream in (sys.stdout, sys.stderr):
                if stream is not None:
                    stream.close()
        self.assertEqual(raised.exception.code, 0)

    def test_cli_edit_defer_index_patches_cache_and_builds_index_later(self):
        from omicsds import cli

        res = create_library(self.lib, "Edit Fast Library", home=self.home)
        lib_id = res["library"]["id"]
        add_dataset(self.lib, "public", "SYN-EDIT-FAST", title="Old title", summary_short="Old short")
        refresh_catalog(self.home)
        index_before = (self.lib / "INDEX.xlsx").read_bytes()
        cache_before = load_catalog(self.home)
        components_before = cache_before["datasets"][0]["components"]

        with mock.patch("omicsds.cli.refresh_catalog", side_effect=AssertionError("edit fast path must not scan the library")):
            stdout = io.StringIO()
            with redirect_stdout(stdout):
                rc = cli._cmd_edit(SimpleNamespace(
                    dataset="SYN-EDIT-FAST", library=str(self.lib),
                    title="Fast edited title", data_type="bulk RNA-seq", assay="RNA-seq",
                    species="Homo sapiens", tags="fast, edited", summary_short="New short",
                    summary="New full summary", defer_index=True, json=True, home=str(self.home),
                ))
            self.assertEqual(rc, 0)
            self.assertEqual(json.loads(stdout.getvalue())["dataset"]["title"], "Fast edited title")
            updated = load_catalog(self.home)
            self.assertEqual(updated["datasets"][0]["title"], "Fast edited title")
            self.assertEqual(updated["datasets"][0]["summary_short"], "New short")
            self.assertEqual(updated["datasets"][0]["tags"], ["fast", "edited"])
            self.assertEqual(updated["datasets"][0]["components"], components_before)
            self.assertEqual((self.lib / "INDEX.xlsx").read_bytes(), index_before)
            self.assertIn("Fast edited title", load_yaml(self.lib / "datasets" / "public" / "SYN-EDIT-FAST" / "dataset.yaml")["title"])

            with redirect_stdout(io.StringIO()):
                rc = cli._cmd_refresh(SimpleNamespace(index_only=True, library_id=lib_id, json=True, home=str(self.home)))
            self.assertEqual(rc, 0)
        wb = load_workbook(self.lib / "INDEX.xlsx", read_only=True)
        values = [cell for row in wb["Datasets"].iter_rows(values_only=True) for cell in row if cell is not None]
        wb.close()
        self.assertIn("Fast edited title", values)

    def test_cli_library_create_and_deferred_register_patch_cache_only(self):
        from omicsds import cli

        with mock.patch("omicsds.cli.refresh_catalog", side_effect=AssertionError("create must not scan libraries")):
            stdout = io.StringIO()
            with redirect_stdout(stdout):
                rc = cli._cmd_library(SimpleNamespace(
                    library_command="create", path=str(self.lib), name="Fast Created", id="LIB-FAST-CREATE",
                    json=True, home=str(self.home),
                ))
            self.assertEqual(rc, 0)
        created = load_catalog(self.home)
        self.assertEqual(created["libraries"][0]["id"], "LIB-FAST-CREATE")
        self.assertEqual(created["libraries"][0]["name"], "Fast Created")
        self.assertEqual(created["libraries"][0]["path"], str(self.lib))
        self.assertEqual(created["libraries"][0]["online"], True)
        self.assertEqual(created["datasets"], [])
        self.assertTrue((self.lib / "INDEX.xlsx").exists())

        other = self.root / "DeferredRegisterLibrary"
        other_home = self.root / "deferred-home"
        create_library(other, "Deferred Library", home=other_home)
        add_dataset(other, "public", "SYN-DEFER-REG", title="Waiting for background scan")
        with mock.patch("omicsds.cli.refresh_catalog", side_effect=AssertionError("deferred register must not scan")):
            with redirect_stdout(io.StringIO()):
                rc = cli._cmd_library(SimpleNamespace(
                    library_command="register", path=str(other), defer_refresh=True, json=True, home=str(other_home),
                ))
            self.assertEqual(rc, 0)
        registered = load_catalog(other_home)
        self.assertEqual(registered["libraries"][0]["name"], "Deferred Library")
        self.assertEqual(registered["libraries"][0]["online"], True)
        self.assertEqual(registered["datasets"], [])
        self.assertTrue((other / "datasets" / "public" / "SYN-DEFER-REG" / "dataset.yaml").exists())

    def test_library_inspect_and_register_with_display_name(self):
        from omicsds import cli

        other = self.root / "InspectLibrary"
        other_home = self.root / "inspect-home"
        create_library(other, "Original Library", home=other_home)
        inspected = inspect_library(other)
        self.assertTrue(inspected["is_library"])
        self.assertEqual(inspected["marker"]["name"], "Original Library")
        self.assertFalse(inspect_library(self.root / "missing-library")["is_library"])
        self.assertFalse(inspect_library(other_home)["is_library"])

        stdout = io.StringIO()
        with redirect_stdout(stdout):
            rc = cli._cmd_library(SimpleNamespace(
                library_command="inspect", path=str(other), json=True, home=str(other_home),
            ))
        self.assertEqual(rc, 0)
        self.assertEqual(json.loads(stdout.getvalue())["marker"]["name"], "Original Library")

        with mock.patch("omicsds.cli.refresh_catalog", side_effect=AssertionError("deferred register must not scan")):
            with redirect_stdout(io.StringIO()):
                rc = cli._cmd_library(SimpleNamespace(
                    library_command="register", path=str(other), name="Preferred Library Name",
                    defer_refresh=True, json=True, home=str(other_home),
                ))
        self.assertEqual(rc, 0)
        registered = load_catalog(other_home)
        self.assertEqual(registered["libraries"][0]["name"], "Preferred Library Name")
        marker = load_yaml(other / ".omics-library" / "library.yaml")
        self.assertEqual(marker["name"], "Preferred Library Name")
        self.assertIn("Preferred Library Name", (other / "README.md").read_text(encoding="utf-8"))

    def test_refresh_writes_cache_after_registry_to_avoid_rescan_loop(self):
        res = create_library(self.lib, "Stamp Order", home=self.home)
        self.assertTrue(res["created"])
        add_dataset(self.lib, "public", "SYN-STAMP-ORDER", title="Stamp order demo")
        refresh_catalog(self.home)
        reg = registry_path(self.home)
        cache = catalog_cache_path(self.home)
        self.assertGreaterEqual(cache.stat().st_mtime_ns, reg.stat().st_mtime_ns)
        # A second refresh also updates last_seen in the registry; the cache
        # must still end up newest so Host polling does not loop immediately.
        refresh_catalog(self.home)
        self.assertGreaterEqual(cache.stat().st_mtime_ns, reg.stat().st_mtime_ns)

    def test_legacy_registry_fields_are_normalized(self):
        create_library(self.lib, "Demo", home=self.home)
        p = registry_path(self.home)
        legacy = load_yaml(p) or {}
        legacy["default_library"] = legacy["libraries"][0]["id"]
        legacy["libraries"][0]["role"] = "main"
        dump_yaml(p, legacy)
        reg = load_registry(self.home)
        self.assertNotIn("default_library", reg)
        self.assertNotIn("role", reg["libraries"][0])
        # The next persisted operation cleans legacy fields from disk too.
        register_library(self.lib, home=self.home)
        saved = load_yaml(p) or {}
        self.assertNotIn("default_library", saved)
        self.assertNotIn("role", saved["libraries"][0])

    def test_catalog_search_show_asset_and_excel(self):
        create_library(self.lib, "Main", home=self.home)
        add_dataset(self.lib, "public", "GSE900001", title="Demo single-cell atlas", aliases=["demo-atlas"], accession="GSE900001",
                    summary_short="Demo atlas for method development.", data_type="单细胞转录组",
                    components=[
                        {"component_id": "raw_fastq", "name": "Raw FASTQ", "type": "raw", "purpose": "Re-align and re-quantify", "local_status": "not_downloaded"},
                        {"component_id": "counts", "name": "Author counts matrix", "type": "author_processed", "purpose": "Downstream expression analysis", "purpose_short": "表达矩阵", "local_status": "downloaded", "bundle_id": "b-001", "local_dir": "batches/counts", "local_size_gib": 0.12},
                        {"component_id": "author_de", "name": "Author DE table", "type": "author_result", "purpose": "Reuse or compare against own DE", "local_status": "not_downloaded"},
                    ])
        add_dataset(self.lib, "own", "OWN-900001", title="Own collaboration project", components=[
            {"component_id": "raw_matrix", "name": "10X matrix", "type": "raw", "purpose": "Raw count matrix", "local_status": "downloaded", "local_size_gib": 7.2},
        ])
        add_asset(self.lib, "ART-900001", "GSE900001")
        cat = refresh_catalog(self.home)
        self.assertEqual(len(cat["datasets"]), 2)
        ds = resolve_dataset(cat, "GSE900001")[0]
        self.assertEqual(ds["local_state"], "partial")
        self.assertEqual(len(ds["components"]), 3)
        self.assertEqual(ds["summary_short"], "Demo atlas for method development.")
        self.assertEqual(ds["data_type"], "单细胞转录组")
        self.assertEqual(ds["components"][1]["purpose_short"], "表达矩阵")
        self.assertEqual(ds["components"][1]["local_dir"], "batches/counts")
        self.assertEqual(len(search_datasets(cat, "表达矩阵")), 1)
        self.assertIn("doi:10.1000/demo", ds["paper_short"])
        self.assertEqual(len(ds["derived_assets"]), 1)
        # search by component purpose / alias
        self.assertEqual(len(search_datasets(cat, "author de")), 1)
        self.assertEqual(search_datasets(cat, "demo-atlas")[0]["dataset_id"], "GSE900001")
        self.assertEqual(len(search_datasets(cat, origin="own")), 1)
        self.assertEqual(resolve_dataset(cat, "no-such"), [])
        # workbook rows
        wb = load_workbook(self.lib / "INDEX.xlsx", read_only=True)
        self.assertEqual(wb["Datasets"].max_row, 3)
        self.assertEqual(wb["Components"].max_row, 5)
        self.assertIn("本地目录", [cell.value for cell in next(wb["Components"].iter_rows(min_row=1, max_row=1))])
        self.assertEqual(wb["Derived_Assets"].max_row, 2)
        wb.close()

    def test_edit_dataset_metadata_and_new_data_type(self):
        create_library(self.lib, "Demo", home=self.home)
        add_dataset(self.lib, "public", "GSE900001", title="Original agent title", accession="GSE900001", components=[])
        meta_path = self.lib / "datasets" / "public" / "GSE900001" / "dataset.yaml"
        original = load_yaml(meta_path) or {}
        original["provenance_note"] = "keep-me"
        dump_yaml(meta_path, original)

        result = update_dataset_metadata(self.lib, "GSE900001", {
            "title": "Researcher title",
            "data_type": "空间代谢组",
            "assay": "MALDI mass spectrometry imaging",
            "species": "Homo sapiens; Mus musculus",
            "tags": "single-cell, 图谱，图谱；review",
            "summary_short": "",
            "summary": "第一行说明\n第二行说明",
        })
        self.assertEqual(result["dataset_id"], "GSE900001")
        saved = load_yaml(meta_path) or {}
        self.assertEqual(saved["title"], "Researcher title")
        self.assertEqual(saved["data_type"], "空间代谢组")
        self.assertEqual(saved["tags"], ["single-cell", "图谱", "review"])
        self.assertNotIn("summary_short", saved)
        self.assertEqual(saved["summary"], "第一行说明\n第二行说明")
        self.assertEqual(saved["provenance_note"], "keep-me")
        self.assertEqual(saved["accession"], "GSE900001")
        self.assertTrue(saved.get("updated_at"))

        cat = refresh_catalog(self.home)
        ds = next(d for d in cat["datasets"] if d["dataset_id"] == "GSE900001")
        self.assertEqual(ds["data_type"], "空间代谢组")
        self.assertEqual(ds["tags"], ["single-cell", "图谱", "review"])
        self.assertEqual(len(search_datasets(cat, "空间代谢组")), 1)
        self.assertEqual(len(search_datasets(cat, "图谱")), 1)

        with self.assertRaises(DatasetEditError):
            update_dataset_metadata(self.lib, "GSE900001", {"id": "changed"})
        with self.assertRaises(DatasetEditError):
            update_dataset_metadata(self.lib, "GSE900001", {"title": "   "})
        with self.assertRaises(DatasetEditError):
            update_dataset_metadata(self.lib, "../outside", {"title": "Bad"})
        self.assertEqual((load_yaml(meta_path) or {}).get("title"), "Researcher title")

        update_dataset_metadata(self.lib, "GSE900001", {"tags": "", "data_type": "新类型"})
        saved = load_yaml(meta_path) or {}
        self.assertNotIn("tags", saved)
        self.assertEqual(saved["data_type"], "新类型")

    def test_offline_cached_catalog_and_duplicate_warning(self):
        create_library(self.lib, "Main", home=self.home)
        add_dataset(self.lib, "public", "GSE900001", title="Demo", accession="GSE900001",
                    components=[{"component_id": "m", "name": "matrix", "type": "author_processed", "purpose": "analysis", "local_status": "downloaded"}])
        # second library containing the same dataset id
        lib2 = self.root / "LibTwo"
        create_library(lib2, "Second", home=self.home)
        add_dataset(lib2, "public", "GSE900001", title="Demo copy", accession="GSE900001",
                    components=[{"component_id": "m", "name": "matrix", "type": "author_processed", "purpose": "analysis", "local_status": "downloaded"}])
        cat = refresh_catalog(self.home)
        self.assertEqual(len(cat["datasets"]), 2)
        self.assertTrue(cat["duplicates"])
        # make first library unavailable (simulate disk detached) by renaming its folder
        moved = self.root / "LibMain_detached"
        self.lib.rename(moved)
        cat2 = refresh_catalog(self.home, write_indexes=False)
        recs = [d for d in cat2["datasets"] if d["dataset_id"] == "GSE900001"]
        self.assertEqual(len(recs), 2)
        offline = [d for d in recs if d["library_name"] == "Main"]
        self.assertEqual(len(offline), 1)
        self.assertFalse(offline[0]["library_online"])
        lib_main = [l for l in cat2["libraries"] if l["name"] == "Main"][0]
        self.assertFalse(lib_main["online"])
        self.assertTrue(lib_main["cached"])
        self.assertTrue(any("offline" in w for w in cat2["warnings"]))


class MigrationPlanTest(unittest.TestCase):
    def test_dry_run_plan_and_no_source_changes(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            src = root / "source"
            (src / "pub" / "sub").mkdir(parents=True)
            (src / "pub" / "sub" / "data.txt").write_text("hello", encoding="utf-8")
            (src / "own" / "delivery").mkdir(parents=True)
            (src / "own" / "delivery" / "raw.txt").write_text("raw", encoding="utf-8")
            (src / "incomplete").mkdir()
            inv = root / "inventory.csv"
            with open(inv, "w", encoding="utf-8-sig", newline="") as fh:
                w = csv.writer(fh)
                w.writerow(["dataset_id", "dataset_name", "category", "relative_path", "included_paths", "size_bytes"])
                w.writerow(["PUB-TEST", "测试公共数据", "公共数据集", "pub", "pub", "1200"])
                w.writerow(["OWN-TEST", "测试自有数据", "自测/公司交付（待确认）", "own/delivery", "own/delivery", "300"])
                w.writerow(["INC-TEST", "未完成", "公共数据（下载未完成）", "incomplete", "incomplete", "50"])
            before = sorted(str(p.relative_to(src)) for p in src.rglob("*"))
            plan = build_migration_plan(src, inv, target_library=str(root / "newlib"))
            self.assertEqual(plan["mode"], "dry-run")
            self.assertEqual(plan["summary"]["rows"], 3)
            self.assertEqual(plan["summary"]["copy_rows"], 2)
            self.assertEqual(plan["summary"]["skip_rows"], 1)
            self.assertEqual(plan["summary"]["missing_paths"], 0)
            zones = {e["dataset_id"]: e["zone"] for e in plan["entries"]}
            self.assertEqual(zones, {"PUB-TEST": "datasets/public", "OWN-TEST": "datasets/own", "INC-TEST": "skip"})
            pub = [e for e in plan["entries"] if e["dataset_id"] == "PUB-TEST"][0]
            self.assertEqual(pub["paths"][0]["target_rel"], "datasets/public/PUB-TEST/bundles/migrated-001/files/pub")
            jp, mp = write_plan(plan, root / "plan_out")
            self.assertTrue(jp.exists() and mp.exists())
            self.assertIn("dry-run", jp.read_text(encoding="utf-8"))
            after = sorted(str(p.relative_to(src)) for p in src.rglob("*"))
            self.assertEqual(before, after)


class MigrationApplyTest(unittest.TestCase):
    def test_apply_pilot_dataset_verify_and_refuse_overwrite(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            home = root / "home"
            lib = root / "LibMain"
            create_library(lib, "Main", home=home)
            src = root / "source"
            data_dir = src / "old" / "GSE900001"
            data_dir.mkdir(parents=True)
            (data_dir / "processed_counts.csv").write_text("gene,count\nA,1\n", encoding="utf-8")
            inv = root / "inventory.csv"
            with open(inv, "w", encoding="utf-8-sig", newline="") as fh:
                w = csv.writer(fh)
                w.writerow(["dataset_id", "dataset_name", "category", "relative_path", "included_paths", "size_bytes"])
                w.writerow(["PUB-TEST", "测试数据", "公共数据集", "old/GSE900001", "old/GSE900001", "20"])
            meta_path = root / "meta.yaml"
            dump_yaml(meta_path, {"datasets": {"PUB-TEST": {
                "title": "Pilot dataset",
                "aliases": ["pilot-alias"],
                "source": "GEO",
                "source_type": "public",
                "accession": "GSE900001",
                "assay": "bulk RNA-seq",
                "species": "Mus musculus",
                "summary": "Pilot summary",
                "study": {"title": "Pilot paper", "first_author": "Doe", "year": 2024, "journal": "J", "doi": "10.1/x"},
                "components": [
                    {"component_id": "counts", "name": "processed_counts.csv", "type": "author_processed", "purpose": "downstream analysis", "local_status": "downloaded", "bundle_id": "migrated-001"},
                    {"component_id": "raw", "name": "raw reads", "type": "raw", "purpose": "realign", "local_status": "not_downloaded"},
                ],
            }}})
            plan = build_migration_plan(src, inv, target_library=str(lib))
            jp, _ = write_plan(plan, root / "plan")
            results = apply_migration(jp, lib, ["PUB-TEST"], meta_path)
            self.assertEqual(results[0]["files"], 1)
            ds_dir = lib / "datasets" / "public" / "PUB-TEST"
            self.assertTrue((ds_dir / "dataset.yaml").exists())
            self.assertTrue((ds_dir / "components.tsv").exists())
            self.assertTrue((ds_dir / "README.md").exists())
            self.assertTrue((ds_dir / "bundles" / "migrated-001" / "manifest.tsv").exists())
            copied = ds_dir / "bundles" / "migrated-001" / "files" / "old" / "GSE900001" / "processed_counts.csv"
            self.assertTrue(copied.exists())
            self.assertEqual(copied.read_text(encoding="utf-8"), "gene,count\nA,1\n")
            cat = refresh_catalog(home)
            rec = resolve_dataset(cat, "pilot-alias")[0]
            self.assertEqual(rec["local_state"], "partial")
            self.assertEqual(rec["size_gib"], 0.0)  # tiny fixture, rounded to 4 decimals
            self.assertEqual(len(rec["components"]), 2)
            wb = load_workbook(lib / "INDEX.xlsx", read_only=True)
            self.assertEqual(wb["Datasets"].max_row, 2)
            wb.close()
            v = verify_library(lib, full_hash=True)
            self.assertTrue(v["ok"], v)
            self.assertEqual(v["files_checked"], 1)
            # same-size tampering is caught only by full hash check
            copied.write_text("gene,count\nA,2\n", encoding="utf-8")
            self.assertTrue(verify_library(lib, full_hash=False)["ok"])
            self.assertFalse(verify_library(lib, full_hash=True)["ok"])
            with self.assertRaises(TransferError):
                apply_migration(jp, lib, ["PUB-TEST"], meta_path)

    def test_apply_reference_and_legacy_archives(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            home = root / "home"
            lib = root / "LibMain"
            create_library(lib, "Main", home=home)
            src = root / "source"
            (src / "ref" / "index").mkdir(parents=True)
            (src / "ref" / "index" / "genome.fa").write_text(">chr1\nACGT\n", encoding="utf-8")
            (src / "legacy_out" / "run1").mkdir(parents=True)
            (src / "legacy_out" / "run1" / "result.tsv").write_text("x\ty\n1\t2\n", encoding="utf-8")
            inv = root / "inventory.csv"
            with open(inv, "w", encoding="utf-8-sig", newline="") as fh:
                w = csv.writer(fh)
                w.writerow(["dataset_id", "dataset_name", "category", "relative_path", "included_paths", "size_bytes"])
                w.writerow(["REF-TEST", "测试参考", "共享参考/索引", "ref", "ref", "14"])
                w.writerow(["LEG-TEST", "旧分析产物", "分析衍生结果", "legacy_out", "legacy_out", "8"])
            plan = build_migration_plan(src, inv, target_library=str(lib))
            jp, _ = write_plan(plan, root / "plan")
            results = apply_migration(jp, lib, ["REF-TEST", "LEG-TEST"], None)
            self.assertEqual({r["kind"] for r in results}, {"reference", "legacy"})
            ref_dir = lib / "references" / "REF-TEST"
            self.assertTrue((ref_dir / "reference.yaml").exists())
            self.assertTrue((ref_dir / "manifest.tsv").exists())
            self.assertTrue((ref_dir / "original" / "ref" / "index" / "genome.fa").exists())
            leg_dir = lib / "legacy" / "LEG-TEST"
            self.assertTrue((leg_dir / "manifest.tsv").exists())
            self.assertTrue((leg_dir / "original" / "legacy_out" / "run1" / "result.tsv").exists())
            v = verify_library(lib, full_hash=True)
            self.assertTrue(v["ok"], v)
            self.assertEqual(v["references_checked"], 1)
            self.assertEqual(v["legacy_checked"], 1)
            self.assertEqual(v["files_checked"], 2)

    def test_review_decisions_gate_and_exclusions(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            home = root / "home"
            lib = root / "LibMain"
            create_library(lib, "Main", home=home)
            src = root / "source"
            data_dir = src / "facs" / "DEMO001"
            data_dir.mkdir(parents=True)
            (data_dir / "DEMO001_RAW.tar").write_bytes(b"complete-tar")
            (data_dir / "DEMO001_RAW.tar.chunk1").write_bytes(b"chunk-one")
            (data_dir / "DEMO001_RAW.tar.part").write_bytes(b"part")
            ref_dir = src / "shared_ref" / "motifs"
            ref_dir.mkdir(parents=True)
            (ref_dir / "motifs.tsv").write_text("tf\tmotif\n", encoding="utf-8")
            inv = root / "inventory.csv"
            with open(inv, "w", encoding="utf-8-sig", newline="") as fh:
                w = csv.writer(fh)
                w.writerow(["dataset_id", "dataset_name", "category", "relative_path", "included_paths", "size_bytes"])
                w.writerow(["PUB-DEMO-FACS", "测试 FACS", "公共数据集", "facs/DEMO001", "facs/DEMO001", "100"])
                w.writerow(["REF-DEMO-SHARED", "测试共享参考", "共享参考/索引", "shared_ref", "shared_ref", "100"])
            meta_path = root / "meta.yaml"
            dump_yaml(meta_path, {"datasets": {"PUB-DEMO-FACS": {
                "title": "Reviewed FACS dataset", "source": "GEO", "accession": "DEMO001",
                "components": [{"component_id": "raw-tar", "name": "DEMO001_RAW.tar", "type": "author_processed",
                                "purpose": "test", "local_status": "downloaded"}],
            }}})
            plan = build_migration_plan(
                src, inv, target_library=str(lib),
                review_flags={
                    "PUB-DEMO-FACS": "fixture: incomplete download parts",
                    "REF-DEMO-SHARED": "fixture: multi-path reference",
                },
            )
            jp, _ = write_plan(plan, root / "plan")
            decision_path = root / "decisions.json"
            base_decision = {
                "schema": "omics-migration-review/v1", "generated_at": "2026-12-25T19:00:00+08:00",
                "decisions": {
                    "PUB-DEMO-FACS": {
                        "recommendation": "copy_with_exclusions", "verification_status": "partial", "confidence": "unverified",
                        "exclude_paths": ["facs/DEMO001/DEMO001_RAW.tar.chunk*", "facs/DEMO001/DEMO001_RAW.tar.part"],
                    },
                    "REF-DEMO-SHARED": {"recommendation": "copy_all", "verification_status": "verified", "confidence": "high"},
                },
            }
            decision_path.write_text(json.dumps(base_decision), encoding="utf-8")
            # Strict gate: a provisional exclusion decision must not run.
            with self.assertRaises(TransferError):
                apply_migration(jp, lib, ["PUB-DEMO-FACS"], meta_path, decisions_path=decision_path)
            self.assertFalse((lib / "datasets" / "public" / "PUB-DEMO-FACS").exists())
            self.assertFalse((lib / "staging" / "PUB-DEMO-FACS").exists())
            with self.assertRaises(TransferError):
                apply_migration(jp, lib, ["PUB-DEMO-FACS"], meta_path)
            # Verified/high exclusion is allowed and prunes only the matching files.
            base_decision["decisions"]["PUB-DEMO-FACS"].update(verification_status="verified", confidence="high")
            decision_path.write_text(json.dumps(base_decision), encoding="utf-8")
            results = apply_migration(jp, lib, ["PUB-DEMO-FACS", "REF-DEMO-SHARED"], meta_path,
                                      decisions_path=decision_path)
            self.assertEqual(len(results), 2)
            fac = results[0]
            self.assertEqual(fac["files"], 1)
            self.assertEqual(fac["excluded_entries"], 2)
            ds_dir = lib / "datasets" / "public" / "PUB-DEMO-FACS"
            files_dir = ds_dir / "bundles" / "migrated-001" / "files" / "facs" / "DEMO001"
            self.assertTrue((files_dir / "DEMO001_RAW.tar").exists())
            self.assertFalse((files_dir / "DEMO001_RAW.tar.chunk1").exists())
            self.assertFalse((files_dir / "DEMO001_RAW.tar.part").exists())
            ds_doc = load_yaml(ds_dir / "dataset.yaml")
            self.assertEqual(ds_doc["migration_decision"]["verification_status"], "verified")
            self.assertEqual(len(ds_doc["migration_decision"]["exclude_paths"]), 2)
            # copy_all verified/high is allowed for a reviewed reference and keeps every file.
            ref_dir_out = lib / "references" / "REF-DEMO-SHARED"
            self.assertTrue((ref_dir_out / "original" / "shared_ref" / "motifs" / "motifs.tsv").exists())
            self.assertEqual(load_yaml(ref_dir_out / "reference.yaml")["migration_decision"]["recommendation"], "copy_all")
            v = verify_library(lib, full_hash=True)
            self.assertTrue(v["ok"], v)
            self.assertEqual(v["files_checked"], 2)
            # A verified decision with an exclude glob that matches nothing is refused atomically.
            lib2 = root / "LibSecond"
            create_library(lib2, "Second", home=root / "home2")
            bad = json.loads(json.dumps(base_decision))
            bad["decisions"]["PUB-DEMO-FACS"]["exclude_paths"] = ["facs/DEMO001/no_such_file*"]
            bad_path = root / "bad_decisions.json"
            bad_path.write_text(json.dumps(bad), encoding="utf-8")
            with self.assertRaises(TransferError):
                apply_migration(jp, lib2, ["PUB-DEMO-FACS"], meta_path, decisions_path=bad_path)
            self.assertFalse((lib2 / "datasets" / "public" / "PUB-DEMO-FACS").exists())
            self.assertEqual(list((lib2 / "staging").glob("*")), [])

    def test_merge_two_reference_versions_into_one_dataset(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            lib = root / "LibMain"
            create_library(lib, "Main", home=root / "home")
            src = root / "source"
            j1 = src / "old" / "release-a"
            j2 = src / "new" / "release-b"
            (j1 / "02.Bam").mkdir(parents=True)
            (j2 / "01.RawData").mkdir(parents=True)
            (j2 / "02.Bam").mkdir(parents=True)
            (j1 / "02.Bam" / "sample.bam").write_bytes(b"old-reference-bam")
            (j2 / "01.RawData" / "sample.fq.gz").write_bytes(b"raw-fastq")
            (j2 / "02.Bam" / "sample.bam").write_bytes(b"new-reference-bam")
            inv = root / "inventory.csv"
            with open(inv, "w", encoding="utf-8-sig", newline="") as fh:
                w = csv.writer(fh)
                w.writerow(["dataset_id", "dataset_name", "category", "relative_path", "included_paths", "size_bytes"])
                w.writerow(["ST-DEMO-OLD", "旧参考", "自测/公司交付", "old/release-a", "old/release-a", "100"])
                w.writerow(["ST-DEMO-NEW", "新参考", "自测/公司交付", "new/release-b", "new/release-b", "100"])
            meta_path = root / "own_meta.yaml"
            dump_yaml(meta_path, {"datasets": {"ST-DEMO-MERGED": {
                "title": "Merged two-version project", "source": "company", "source_type": "own",
                "aliases": ["demo-alias"], "tags": ["bulk RNA-seq"],
                "components": [
                    {"component_id": "old-bam", "name": "old BAM", "type": "author_result", "purpose": "old reference alignment", "local_status": "downloaded", "bundle_id": "migrated-001"},
                    {"component_id": "new-bam", "name": "new BAM", "type": "author_result", "purpose": "new reference alignment", "local_status": "downloaded", "bundle_id": "migrated-001"},
                ],
            }}})
            group = {
                "merged_dataset_id": "ST-DEMO-MERGED",
                "members": ["ST-DEMO-OLD", "ST-DEMO-NEW"],
                "versions": [
                    {"version_id": "old-reference", "source_dataset_id": "ST-DEMO-OLD"},
                    {"version_id": "new-reference", "source_dataset_id": "ST-DEMO-NEW"},
                ],
            }
            decisions_doc = {
                "schema": "omics-migration-review/v1", "generated_at": "2026-12-25T19:00:00+08:00",
                "decisions": {"ST-DEMO-OLD": {
                    "recommendation": "merge_versions", "verification_status": "partial", "confidence": "unverified",
                }},
                "merge_groups": [group],
            }
            decisions_path = root / "decisions.json"
            decisions_path.write_text(json.dumps(decisions_doc), encoding="utf-8")
            plan = build_migration_plan(src, inv, target_library=str(lib),
                                        review_flags={"ST-DEMO-OLD": "fixture: compare two reference versions"})
            jp, _ = write_plan(plan, root / "plan")
            # Provisional merge decisions are refused.
            with self.assertRaises(TransferError):
                apply_migration(jp, lib, ["ST-DEMO-MERGED"], meta_path, decisions_path=decisions_path)
            self.assertFalse((lib / "datasets" / "own" / "ST-DEMO-MERGED").exists())
            decisions_doc["decisions"]["ST-DEMO-OLD"].update(verification_status="verified", confidence="high")
            decisions_path.write_text(json.dumps(decisions_doc), encoding="utf-8")
            # Members cannot be applied separately when a merge plan is in effect.
            with self.assertRaises(TransferError):
                apply_migration(jp, lib, ["ST-DEMO-OLD"], meta_path, decisions_path=decisions_path)
            results = apply_migration(jp, lib, ["ST-DEMO-MERGED"], meta_path, decisions_path=decisions_path)
            self.assertEqual(len(results), 1)
            self.assertEqual(results[0]["dataset_id"], "ST-DEMO-MERGED")
            self.assertEqual(results[0]["files"], 3)
            self.assertEqual(len(results[0]["merged_from"]), 2)
            ds_dir = lib / "datasets" / "own" / "ST-DEMO-MERGED"
            files_dir = ds_dir / "bundles" / "migrated-001" / "files"
            self.assertTrue((files_dir / "old" / "release-a" / "02.Bam" / "sample.bam").exists())
            self.assertTrue((files_dir / "new" / "release-b" / "01.RawData" / "sample.fq.gz").exists())
            ds_doc = load_yaml(ds_dir / "dataset.yaml")
            self.assertEqual(ds_doc["id"], "ST-DEMO-MERGED")
            self.assertEqual([v["version_id"] for v in ds_doc["versions"]], ["old-reference", "new-reference"])
            self.assertEqual(ds_doc["merged_from_dataset_ids"], ["ST-DEMO-OLD", "ST-DEMO-NEW"])
            self.assertIn("ST-DEMO-OLD", ds_doc["aliases"])
            self.assertEqual(ds_doc["migration_decision"]["recommendation"], "merge_versions")
            cat = refresh_catalog(root / "home")
            self.assertEqual(len(resolve_dataset(cat, "ST-DEMO-MERGED")[0]["versions"]), 2)
            v = verify_library(lib, full_hash=True)
            self.assertTrue(v["ok"], v)
            self.assertEqual(v["bundles_checked"], 1)
            self.assertEqual(v["files_checked"], 3)
            self.assertEqual(list((lib / "staging").glob("*")), [])

    def test_add_derived_asset_and_catalog_link(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            home = root / "home"
            lib = root / "LibMain"
            create_library(lib, "Main", home=home)
            add_dataset(lib, "public", "GSE900001", title="Source dataset", accession="GSE900001",
                        components=[{"component_id": "counts", "name": "counts", "type": "author_processed", "purpose": "analysis", "local_status": "downloaded"}])
            src = root / "project_workspace" / "filtered"
            (src / "sub").mkdir(parents=True)
            (src / "filtered.h5ad").write_text("demo h5ad", encoding="utf-8")
            (src / "sub" / "markers.tsv").write_text("gene\tcluster\nA\t1\n", encoding="utf-8")
            res = add_derived_asset(
                lib, src, asset_id="ART-TEST", title="Filtered demo object", description="QC-filtered object for downstream analysis",
                asset_type="filtered_h5ad", derived_from=["GSE900001"], project="demo", run="r1", fmt="h5ad",
                status="reusable", reuse_notes="Use for clustering only",
            )
            self.assertEqual(res["asset_id"], "ART-TEST")
            self.assertEqual(res["files"], 2)
            self.assertTrue(src.exists(), "source must remain when promoting an asset")
            adir = lib / "derived" / "ART-TEST"
            self.assertTrue((adir / "asset.yaml").exists())
            self.assertTrue((adir / "manifest.tsv").exists())
            self.assertTrue((adir / "files" / "filtered.h5ad").exists())
            cat = refresh_catalog(home)
            ds = resolve_dataset(cat, "GSE900001")[0]
            self.assertEqual(len(ds["derived_assets"]), 1)
            self.assertEqual(ds["derived_assets"][0]["asset_id"], "ART-TEST")
            v = verify_library(lib, full_hash=True)
            self.assertTrue(v["ok"], v)
            self.assertEqual(v["derived_checked"], 1)
            self.assertEqual(v["files_checked"], 2)
            with self.assertRaises(TransferError):
                add_derived_asset(lib, src, asset_id="ART-TEST", title="dup", description="dup", asset_type="x", derived_from=["GSE900001"])


class LongPathCopyTest(unittest.TestCase):
    def test_copy_into_deep_destination_uses_extended_path(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            src = root / "source.bin"
            payload = b"omics-long-path-check" * 10000
            src.write_bytes(payload)
            seg = "long-segment-" + "x" * 50
            top = root / seg
            deep = top
            for _ in range(6):
                deep = deep / seg
            deep = deep / "payload.bin"
            self.assertGreater(len(str(deep)), 300)
            Path(long_path(deep.parent)).mkdir(parents=True, exist_ok=True)
            try:
                size, digest = _copy_one_file(src, deep, verify=True)
                self.assertEqual(size, len(payload))
                self.assertEqual(len(digest), 64)
                self.assertEqual(Path(long_path(deep)).read_bytes(), payload)
            finally:
                remove_tree(top)
            self.assertFalse(Path(long_path(top)).exists())


class ProjectAuditTest(unittest.TestCase):
    def test_read_only_project_audit_lists_candidates_without_changes(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            proj = root / "my_project"
            (proj / "early").mkdir(parents=True)
            (proj / "results").mkdir(parents=True)
            (proj / "tmp").mkdir(parents=True)
            (proj / "__pycache__").mkdir(parents=True)
            (proj / "store.zarr").mkdir(parents=True)
            (proj / "project.yaml").write_text("name: Demo project\nstatus: active\n", encoding="utf-8")
            (proj / "datasets.yaml").write_text("candidate: []\n", encoding="utf-8")
            (proj / "analysis.py").write_text("print('keep code')\n", encoding="utf-8")
            (proj / "report.md").write_text("# keep report\n", encoding="utf-8")
            (proj / "run.log").write_text("log\n", encoding="utf-8")
            (proj / "early" / "filtered.h5ad").write_bytes(b"filtered-object")
            (proj / "results" / "final.h5ad").write_bytes(b"downstream-result")
            (proj / "tmp" / "scratch.bin").write_bytes(b"scratch")
            (proj / "__pycache__" / "analysis.cpython-312.pyc").write_bytes(b"cache")
            (proj / "store.zarr" / "chunk.bin").write_bytes(b"zarr-chunk")
            before = {str(p.relative_to(proj)): p.read_bytes() for p in proj.rglob("*") if p.is_file()}
            report = audit_project(proj, min_reuse_mb=0)
            self.assertTrue(report["read_only"])
            self.assertEqual(report["project"]["name"], "Demo project")
            reuse_paths = {r["path"] for r in report["reuse_candidates"]}
            cleanup_paths = {r["path"] for r in report["cleanup_candidates"]}
            self.assertIn("early/filtered.h5ad", reuse_paths)
            self.assertIn("store.zarr", reuse_paths)
            self.assertIn("tmp", cleanup_paths)
            self.assertIn("__pycache__", cleanup_paths)
            self.assertIn("run.log", cleanup_paths)
            self.assertGreaterEqual(report["summary"]["by_category"]["code"]["count"], 3)
            self.assertGreaterEqual(report["summary"]["by_category"]["report"]["count"], 1)
            # Audit is read-only: nothing was deleted, moved, or promoted.
            after = {str(p.relative_to(proj)): p.read_bytes() for p in proj.rglob("*") if p.is_file()}
            self.assertEqual(before, after)
            self.assertFalse((proj / "derived").exists())
            out = root / "audit_out"
            jp, mp = write_project_audit(report, out)
            self.assertTrue(jp.exists())
            md = mp.read_text(encoding="utf-8")
            self.assertIn("只读", md)
            self.assertIn("early/filtered.h5ad", md)
            self.assertIn("未删除、移动、晋升", md)
            again = {str(p.relative_to(proj)): p.read_bytes() for p in proj.rglob("*") if p.is_file()}
            self.assertEqual(before, again)
            # Files below the explicit size threshold are not promoted to reuse candidates.
            high_threshold = audit_project(proj, min_reuse_mb=100)
            self.assertEqual(high_threshold["reuse_candidates"], [])
            with self.assertRaises(ProjectAuditError):
                audit_project(root / "missing", min_reuse_mb=0)


if __name__ == "__main__":
    unittest.main()
