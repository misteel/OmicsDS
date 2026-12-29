# -*- coding: utf-8 -*-
"""Release-hardening regressions for K2/K3/K5/K6/K7."""

from __future__ import annotations

import csv
import hashlib
import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from omicsds.catalog import refresh_catalog  # noqa: E402
from omicsds.component_files import COMPONENT_FILES_NAME, read_component_files, write_component_files  # noqa: E402
from omicsds.downloads import (  # noqa: E402
    DownloadError,
    DownloadStopped,
    _SafeRedirectHandler,
    _commit_bundles,
    _make_opener,
    download_job_stop_file,
    record_download_refresh,
    run_download_job,
)
from omicsds.edit import update_dataset_metadata  # noqa: E402
from omicsds.library import create_library  # noqa: E402
from omicsds.removal import preview_content_delete  # noqa: E402
from omicsds.transfer import _migration_ownership_rows, apply_migration  # noqa: E402
from omicsds.util import (  # noqa: E402
    LockTimeoutError,
    dump_yaml,
    library_lock,
    load_yaml,
    read_json,
    state_lock,
)

COMPONENT_FIELDS = [
    "component_id", "name", "type", "purpose", "purpose_short", "scope",
    "local_status", "bundle_id", "local_dir", "local_size_gib", "source_url", "notes",
]
DOWNLOAD_FIELDS = ["component_id", "path", "url", "size_bytes", "sha256"]


def _write_tsv(path: Path, fields: list[str], rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=fields, delimiter="\t", lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)


def _component(cid: str, **overrides) -> dict:
    row = {field: "" for field in COMPONENT_FIELDS}
    row.update({
        "component_id": cid, "name": f"{cid} component", "type": "author_processed",
        "purpose": "Synthetic hardening fixture", "purpose_short": cid,
        "local_status": "not_downloaded",
    })
    row.update(overrides)
    return row


def _make_dataset(
    lib: Path,
    dataset_id: str = "SYN-HARD",
    *,
    origin: str = "public",
    components: list[dict] | None = None,
    downloads: list[dict] | None = None,
    dataset_extra: dict | None = None,
) -> Path:
    ds_dir = lib / "datasets" / origin / dataset_id
    ds_dir.mkdir(parents=True, exist_ok=True)
    components = components if components is not None else [_component("raw")]
    doc = {
        "schema": "omics-dataset/v1", "id": dataset_id, "title": "Hardening fixture",
        "origin": origin, "source": "Synthetic", "local_state": "not_downloaded", "size_gib": 0.0,
    }
    if dataset_extra:
        doc.update(dataset_extra)
    dump_yaml(ds_dir / "dataset.yaml", doc)
    _write_tsv(ds_dir / "components.tsv", COMPONENT_FIELDS, components)
    if downloads is not None:
        _write_tsv(ds_dir / "downloads.tsv", DOWNLOAD_FIELDS, downloads)
    return ds_dir


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _spawn(code: str, env_extra: dict[str, str] | None = None) -> subprocess.Popen:
    env = os.environ.copy()
    env["PYTHONPATH"] = str(SRC) + os.pathsep + env.get("PYTHONPATH", "")
    env["PYTHONUTF8"] = "1"
    if env_extra:
        env.update(env_extra)
    return subprocess.Popen([sys.executable, "-X", "utf8", "-c", code], cwd=str(ROOT), env=env,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)


class CrossProcessLockTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"

    def test_state_lock_blocks_other_process_and_releases_after_exit(self) -> None:
        marker = self.root / "locked.marker"
        code = (
            "import sys, time\n"
            f"sys.path.insert(0, {str(SRC)!r})\n"
            "from omicsds.util import state_lock\n"
            f"with state_lock({str(self.home)!r}):\n"
            f"    open({str(marker)!r}, 'w', encoding='utf-8').write('locked')\n"
            "    time.sleep(1.5)\n"
        )
        child = _spawn(code)
        try:
            deadline = time.time() + 8
            while not marker.exists() and time.time() < deadline:
                time.sleep(0.03)
            self.assertTrue(marker.exists(), "child did not acquire the state lock")
            with self.assertRaises(LockTimeoutError):
                with state_lock(self.home, timeout=0.15):
                    pass
            with state_lock(self.home, timeout=2.0):
                with state_lock(self.home, timeout=0.2):
                    pass  # reentrant in one process
            child.wait(timeout=10)
            self.assertEqual(child.returncode, 0, child.stderr.read() if child.stderr else "")
            with state_lock(self.home, timeout=2.0):
                pass
        finally:
            if child.poll() is None:
                child.kill()
            if child.stdout:
                child.stdout.close()
            if child.stderr:
                child.stderr.close()

    def test_library_lock_blocks_other_process_and_does_not_create_files_in_library(self) -> None:
        lib = self.root / "LibLock"
        lib.mkdir()
        marker = self.root / "lib-locked.marker"
        code = (
            "import sys, time\n"
            f"sys.path.insert(0, {str(SRC)!r})\n"
            "from omicsds.util import library_lock\n"
            f"with library_lock({str(lib)!r}):\n"
            f"    open({str(marker)!r}, 'w', encoding='utf-8').write('locked')\n"
            "    time.sleep(1.5)\n"
        )
        child = _spawn(code)
        try:
            deadline = time.time() + 8
            while not marker.exists() and time.time() < deadline:
                time.sleep(0.03)
            self.assertTrue(marker.exists())
            with self.assertRaises(LockTimeoutError):
                with library_lock(lib, timeout=0.15):
                    pass
            self.assertEqual(list(lib.iterdir()), [], "library lock must live outside the library")
            child.wait(timeout=10)
            self.assertEqual(child.returncode, 0, child.stderr.read() if child.stderr else "")
            with library_lock(lib, timeout=2.0):
                with library_lock(lib, timeout=0.2):
                    pass  # reentrant after the other process released
        finally:
            if child.poll() is None:
                child.kill()
            if child.stdout:
                child.stdout.close()
            if child.stderr:
                child.stderr.close()

    def test_concurrent_catalog_entries_are_not_lost(self) -> None:
        children = []
        for index in range(5):
            code = (
                "import sys\n"
                f"sys.path.insert(0, {str(SRC)!r})\n"
                "from omicsds.catalog import sync_cached_library_entry\n"
                f"sync_cached_library_entry({{'id': 'LIB-{index}', 'name': 'Lib {index}', "
                f"'path': {str(self.root / ('lib' + str(index)))!r}, 'last_seen': '2026-01-01'}}, "
                f"home={str(self.home)!r})\n"
            )
            children.append(_spawn(code))
        for child in children:
            try:
                out, err = child.communicate(timeout=15)
                self.assertEqual(child.returncode, 0, err or out)
            finally:
                if child.stdout:
                    child.stdout.close()
                if child.stderr:
                    child.stderr.close()
        data = read_json(self.home / "catalog.json", {})
        ids = {lib.get("id") for lib in data.get("libraries", [])}
        self.assertEqual(ids, {f"LIB-{i}" for i in range(5)})

    def test_concurrent_edits_keep_both_independent_fields(self) -> None:
        lib = self.root / "LibEdit"
        create_library(lib, "Edit lock", home=self.home)
        ds_dir = _make_dataset(lib, "SYN-EDIT", components=[_component("raw")])
        errors: list[BaseException] = []

        def worker(field: str, value: str) -> None:
            try:
                update_dataset_metadata(lib, "SYN-EDIT", {field: value})
            except BaseException as exc:  # pragma: no cover - surfaced by assertion below
                errors.append(exc)

        t1 = threading.Thread(target=worker, args=("title", "Locked title"))
        t2 = threading.Thread(target=worker, args=("summary", "Locked summary"))
        t1.start()
        t2.start()
        t1.join(10)
        t2.join(10)
        self.assertEqual(errors, [])
        saved = load_yaml(ds_dir / "dataset.yaml")
        self.assertEqual(saved["title"], "Locked title")
        self.assertEqual(saved["summary"], "Locked summary")


class RedirectSafetyTest(unittest.TestCase):
    def test_redirect_handler_allows_http_schemes_and_rejects_unsafe_hops(self) -> None:
        handler = _SafeRedirectHandler()
        req = urllib.request.Request("https://example.org/start")
        allowed = handler.redirect_request(req, None, 302, "Found", {}, "https://cdn.example.org/file?x=1")
        self.assertEqual(allowed.full_url, "https://cdn.example.org/file?x=1")
        for target in (
            "http://example.org/plain",  # https downgrade
            "file:///C:/secret.txt",
            "ftp://ftp.example.org/file",
            "https://user:pass@example.org/file",
            "data:text/plain,secret",
            "https:///missing-host",
        ):
            with self.subTest(target=target), self.assertRaises(DownloadError):
                handler.redirect_request(urllib.request.Request("https://example.org/start"), None, 302, "Found", {}, target)
        http_upgrade = handler.redirect_request(
            urllib.request.Request("http://example.org/start"), None, 302, "Found", {}, "https://example.org/final"
        )
        self.assertEqual(http_upgrade.full_url, "https://example.org/final")

    def test_default_opener_follows_safe_redirect_and_stops_loops(self) -> None:
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802
                if self.path == "/redirect":
                    self.send_response(302)
                    self.send_header("Location", "/final")
                    self.end_headers()
                elif self.path == "/final":
                    body = b"redirect-ok"
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                else:
                    self.send_response(302)
                    self.send_header("Location", "/loop")
                    self.end_headers()

            def log_message(self, *args):
                return

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        opener = _make_opener({"proxies": {}}, None)
        base = f"http://127.0.0.1:{server.server_address[1]}"
        with opener.open(f"{base}/redirect", timeout=5) as resp:
            self.assertEqual(resp.read(), b"redirect-ok")
        with self.assertRaises(urllib.error.HTTPError):
            opener.open(f"{base}/loop", timeout=5)


class _QuietHandler(http.server.BaseHTTPRequestHandler):
    payload = b""
    requests: list[dict] = []

    def do_GET(self):  # noqa: N802
        self.__class__.requests.append({"path": self.path, "range": self.headers.get("Range")})
        if self.headers.get("Range"):
            self.send_response(416)
            self.send_header("Content-Range", f"bytes */{len(self.payload)}")
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Length", str(len(self.payload)))
        self.end_headers()
        self.wfile.write(self.payload)

    def log_message(self, *args):
        return


class DownloadControlAndRefreshTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.lib = self.root / "LibDownload"
        create_library(self.lib, "Download hardening", home=self.home)
        self.payload = b"hardening-download-payload"
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _QuietHandler)
        _QuietHandler.payload = self.payload
        thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/file.bin"
        self.ds_dir = _make_dataset(
            self.lib, "SYN-DL",
            components=[_component("raw")],
            downloads=[{"component_id": "raw", "path": "raw/file.bin", "url": self.url,
                        "size_bytes": str(len(self.payload)), "sha256": _sha(self.payload)}],
        )

    def _new_job_file(self, job_id: str) -> Path:
        job_file = self.home / "download-jobs" / f"{job_id}.json"
        job_file.parent.mkdir(parents=True, exist_ok=True)
        job_file.write_text(json.dumps({
            "schema": "omics-download-job/v1", "id": job_id,
            "dataset_id": "SYN-DL", "library_root": str(self.lib),
            "component_ids": ["raw"], "status": "queued",
        }), encoding="utf-8")
        return job_file

    def test_stop_request_before_start_pauses_without_writing_metadata(self) -> None:
        job_file = self._new_job_file("dl-pause-1")
        download_job_stop_file(job_file).write_text("pause", encoding="utf-8")
        with self.assertRaises(DownloadStopped) as ctx:
            run_download_job(
                self.lib, "SYN-DL", ["raw"], home=self.home, job_id="dl-pause-1", job_file=job_file,
            )
        self.assertEqual(ctx.exception.mode, "pause")
        saved = read_json(job_file, {})
        self.assertEqual(saved["status"], "paused")
        self.assertTrue(saved["resumable"])
        self.assertEqual(saved["refresh_status"], "pending")
        self.assertFalse((self.ds_dir / COMPONENT_FILES_NAME).exists())
        with open(self.ds_dir / "components.tsv", encoding="utf-8", newline="") as fh:
            row = next(r for r in csv.DictReader(fh, delimiter="\t") if r["component_id"] == "raw")
        self.assertEqual(row["local_status"], "not_downloaded")

    def test_stop_request_cancel_leaves_nonterminal_job_for_host_finalize(self) -> None:
        job_file = self._new_job_file("dl-cancel-1")
        download_job_stop_file(job_file).write_text("cancel", encoding="utf-8")
        with self.assertRaises(DownloadStopped) as ctx:
            run_download_job(
                self.lib, "SYN-DL", ["raw"], home=self.home, job_id="dl-cancel-1", job_file=job_file,
            )
        self.assertEqual(ctx.exception.mode, "cancel")
        saved = read_json(job_file, {})
        self.assertEqual(saved["status"], "running")
        self.assertFalse((self.ds_dir / COMPONENT_FILES_NAME).exists())

    def test_stop_request_during_commit_is_ignored_and_job_completes(self) -> None:
        job_file = self._new_job_file("dl-commit-1")
        seen_phase = []

        def committing_probe(**kwargs):
            data = read_json(job_file, {})
            seen_phase.append((data.get("progress") or {}).get("phase"))
            download_job_stop_file(job_file).write_text("cancel", encoding="utf-8")
            return _commit_bundles(**kwargs)

        with mock.patch("omicsds.downloads._commit_bundles", side_effect=committing_probe):
            job = run_download_job(
                self.lib, "SYN-DL", ["raw"], home=self.home, job_id="dl-commit-1", job_file=job_file,
            )
        self.assertEqual(seen_phase, ["committing"])
        self.assertEqual(job["status"], "done")
        self.assertTrue((self.ds_dir / COMPONENT_FILES_NAME).exists())
        self.assertEqual(read_json(job_file, {})["refresh_status"], "pending")

    def test_record_refresh_status_success_and_failure(self) -> None:
        job_file = self.root / "refresh-job.json"
        job_file.write_text(json.dumps({
            "schema": "omics-download-job/v1", "id": "dl-refresh", "status": "done",
            "refresh_status": "pending", "refresh_error": "", "warnings": ["worker warning"],
        }), encoding="utf-8")
        ok = record_download_refresh(job_file, True, "", ["catalog warning"])
        self.assertEqual(ok["refresh_status"], "done")
        self.assertEqual(ok["refresh_error"], "")
        self.assertIn("catalog warning", ok["warnings"])
        failed = record_download_refresh(job_file, False, "disk is read-only", ["disk is read-only"])
        self.assertEqual(failed["refresh_status"], "failed")
        self.assertEqual(failed["refresh_error"], "disk is read-only")
        self.assertIsNone(record_download_refresh(self.root / "missing.json", True))

    def test_cli_download_records_refresh_done_on_job_file(self) -> None:
        job_file = self._new_job_file("dl-cli-refresh")
        env = os.environ.copy()
        env.update({
            "PYTHONPATH": str(SRC) + os.pathsep + env.get("PYTHONPATH", ""),
            "OMICSDS_HOME": str(self.home),
            "OMICSDS_PROXY": "none",
            "NO_PROXY": "127.0.0.1,localhost",
            "PYTHONUTF8": "1",
        })
        result = subprocess.run([
            sys.executable, "-X", "utf8", "-m", "omicsds", "--home", str(self.home), "download", "SYN-DL",
            "--library", str(self.lib), "--job-file", str(job_file), "--json",
        ], cwd=str(ROOT), env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr or result.stdout)
        saved = read_json(job_file, {})
        self.assertEqual(saved["status"], "done")
        self.assertEqual(saved["refresh_status"], "done")
        self.assertEqual(saved["refresh_error"], "")
        payload = json.loads(result.stdout)
        self.assertEqual(payload["refresh_status"], "done")


class MigrationOwnershipAndVerificationTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"

    def _migration_fixture(self, components: list[dict]):
        lib = self.root / "LibMigrate"
        create_library(lib, "Migration hardening", home=self.home)
        source = self.root / "source"
        files = {
            "old/processed/counts.tsv": b"gene\tvalue\ng1\t1\n",
            "old/raw/reads.fastq": b"@read\nACGT\n+\nIIII\n",
        }
        paths = []
        for rel, data in files.items():
            target = source / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            paths.append({
                "source_rel": rel,
                "target_rel": f"datasets/public/MIG-1/bundles/migrated-001/files/{rel}",
                "exists": True,
                "size_bytes": len(data),
            })
        plan = {
            "schema": "omics-migration-plan/v1", "source_root": str(source),
            "entries": [{"dataset_id": "MIG-1", "title": "Migrated", "zone": "datasets/public",
                         "action": "copy", "paths": paths, "size_bytes": sum(len(v) for v in files.values())}],
        }
        plan_dir = self.root / "plan"
        plan_dir.mkdir(parents=True, exist_ok=True)
        plan_path = plan_dir / "migration_plan.json"
        plan_path.write_text(json.dumps(plan), encoding="utf-8")
        meta_path = self.root / "meta.yaml"
        dump_yaml(meta_path, {"datasets": {"MIG-1": {
            "title": "Migrated", "source": "Synthetic", "components": components,
        }}})
        results = apply_migration(plan_path, lib, ["MIG-1"], meta_path)
        return lib, results[0], lib / "datasets" / "public" / "MIG-1"

    def test_single_active_component_migration_generates_ownership_and_allows_delete_preview(self) -> None:
        components = [
            _component("counts", local_status="downloaded", bundle_id="migrated-001"),
            _component("raw", local_status="not_downloaded"),
        ]
        lib, result, ds_dir = self._migration_fixture(components)
        self.assertTrue(result["ownership_generated"])
        self.assertEqual(result["ownership_rows"], 2)
        rows = read_component_files(ds_dir)
        self.assertEqual({row["component_id"] for row in rows}, {"counts"})
        self.assertEqual({row["bundle_id"] for row in rows}, {"migrated-001"})
        self.assertTrue((ds_dir / COMPONENT_FILES_NAME).exists())
        with open(ds_dir / "components.tsv", encoding="utf-8", newline="") as fh:
            saved = {row["component_id"]: row for row in csv.DictReader(fh, delimiter="\t")}
        self.assertEqual(saved["counts"]["bundle_id"], "migrated-001")
        self.assertTrue(saved["counts"]["local_dir"])
        preview = preview_content_delete(lib, "MIG-1", "counts")
        self.assertTrue(preview["can_delete"], preview)
        self.assertEqual(preview["ownership_source"], "component_files")

    def test_multiple_components_with_unique_local_dirs_get_disjoint_ownership(self) -> None:
        components = [
            _component("counts", local_status="downloaded", bundle_id="migrated-001", local_dir="old/processed"),
            _component("raw", local_status="downloaded", bundle_id="migrated-001", local_dir="old/raw"),
        ]
        lib, result, ds_dir = self._migration_fixture(components)
        self.assertTrue(result["ownership_generated"])
        rows = read_component_files(ds_dir)
        by_component = {}
        for row in rows:
            by_component.setdefault(row["component_id"], []).append(row["path"])
        self.assertEqual(by_component["counts"], ["old/processed/counts.tsv"])
        self.assertEqual(by_component["raw"], ["old/raw/reads.fastq"])
        self.assertTrue(preview_content_delete(lib, "MIG-1", "counts")["can_delete"])
        self.assertTrue(preview_content_delete(lib, "MIG-1", "raw")["can_delete"])

    def test_ambiguous_multi_component_migration_leaves_no_ownership_table(self) -> None:
        components = [
            _component("counts", local_status="downloaded", bundle_id="migrated-001"),
            _component("raw", local_status="downloaded", bundle_id="migrated-001"),
        ]
        _lib, result, ds_dir = self._migration_fixture(components)
        self.assertFalse(result["ownership_generated"])
        self.assertIn("ownership_note", result)
        self.assertFalse((ds_dir / COMPONENT_FILES_NAME).exists())

    def test_ownership_helper_handles_overlapping_dirs_and_single_active(self) -> None:
        records = [{"path": "old/a/x.txt", "size_bytes": 1}, {"path": "old/a/b/y.txt", "size_bytes": 1}]
        ambiguous = [
            {"component_id": "a", "local_status": "downloaded", "local_dir": "old/a"},
            {"component_id": "b", "local_status": "downloaded", "local_dir": "old/a/b"},
        ]
        self.assertEqual(_migration_ownership_rows(records, ambiguous), ([], {}))
        single = [
            {"component_id": "a", "local_status": "downloaded", "local_dir": ""},
            {"component_id": "b", "local_status": "not_downloaded", "local_dir": ""},
        ]
        rows, assignments = _migration_ownership_rows(records, single)
        self.assertEqual(assignments, {"a": ["old/a/x.txt", "old/a/b/y.txt"]})
        self.assertEqual(len(rows), 2)

    def test_state_verification_and_ignored_explicit_local_state(self) -> None:
        lib = self.root / "LibVerify"
        create_library(lib, "Verification", home=self.home)
        ds_dir = _make_dataset(
            lib, "SYN-VERIFY",
            components=[_component("raw", local_status="downloaded", bundle_id="b1", local_dir="data")],
            dataset_extra={"local_state": "not_downloaded"},
        )
        data_dir = ds_dir / "bundles" / "b1" / "files" / "data"
        data_dir.mkdir(parents=True)
        (data_dir / "file.bin").write_bytes(b"x")
        cat = refresh_catalog(self.home)
        ds = next(d for d in cat["datasets"] if d["dataset_id"] == "SYN-VERIFY")
        self.assertEqual(ds["local_state"], "downloaded", "explicit local_state must not mask component facts")
        self.assertTrue(ds["local_state_verified"])
        self.assertTrue(ds["components"][0]["local_verified"])
        self.assertTrue(ds["last_verified_at"])
        (data_dir / "file.bin").unlink()
        data_dir.rmdir()
        cat2 = refresh_catalog(self.home)
        ds2 = next(d for d in cat2["datasets"] if d["dataset_id"] == "SYN-VERIFY")
        self.assertFalse(ds2["local_state_verified"])
        self.assertFalse(ds2["components"][0]["local_verified"])
        self.assertTrue(ds2["verification_warnings"])

    def test_explicit_ownership_missing_file_marks_unverified(self) -> None:
        lib = self.root / "LibOwn"
        create_library(lib, "Ownership verify", home=self.home)
        ds_dir = _make_dataset(
            lib, "SYN-OWN",
            components=[_component("raw", local_status="downloaded", bundle_id="b1", local_dir="data")],
        )
        write_component_files(ds_dir, [{"component_id": "raw", "bundle_id": "b1", "path": "data/file.bin"}])
        (ds_dir / "bundles" / "b1" / "files" / "data").mkdir(parents=True)
        # Ownership says a concrete file; directory exists but the file is absent.
        cat = refresh_catalog(self.home)
        ds = next(d for d in cat["datasets"] if d["dataset_id"] == "SYN-OWN")
        self.assertFalse(ds["components"][0]["local_verified"])
        self.assertFalse(ds["local_state_verified"])


if __name__ == "__main__":
    unittest.main()
