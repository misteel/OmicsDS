# -*- coding: utf-8 -*-
from __future__ import annotations

import contextlib
import csv
import hashlib
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from omicsds import cli
from omicsds.ingest import IngestError, ingest_downloaded_component
from omicsds.util import dump_yaml, load_yaml

COMPONENT_HEADER = [
    "component_id", "name", "type", "purpose", "purpose_short", "scope",
    "local_status", "bundle_id", "local_dir", "local_size_gib", "source_url", "notes",
    "download_source_status", "bulk_source",
]


def make_dataset(lib: Path, *, status: str = "not_downloaded") -> Path:
    (lib / ".omics-library").mkdir(parents=True, exist_ok=True)
    dump_yaml(lib / ".omics-library" / "library.yaml", {
        "schema": "omics-library/v1", "id": "LIB-INGEST", "name": "Ingest test library",
        "created_at": "2026-12-28T00:00:00+08:00",
    })
    ds_dir = lib / "datasets" / "public" / "SYN-ING"
    ds_dir.mkdir(parents=True, exist_ok=True)
    dump_yaml(ds_dir / "dataset.yaml", {
        "schema": "omics-dataset/v1", "id": "SYN-ING", "title": "Ingest synthetic dataset",
        "origin": "public", "source": "Test source", "accession": "SYN-ING",
        "assay": "ATAC-seq", "species": "Homo sapiens", "summary": "Synthetic ingestion fixture.",
        "local_state": "not_downloaded", "size_gib": 0.0,
    })
    row = [
        "raw_reads", "Raw reads", "raw", "原始测序 reads", "重新比对/定量", "SRA 研究级数据",
        status, "old-bundle" if status == "downloaded" else "", "old/dir" if status == "downloaded" else "",
        "0.5" if status == "downloaded" else "", "https://example.org/study", "keep-notes",
        "study_level_only", "",
    ]
    with open(ds_dir / "components.tsv", "w", encoding="utf-8", newline="") as fh:
        writer = csv.writer(fh, delimiter="\t", lineterminator="\n")
        writer.writerow(COMPONENT_HEADER)
        writer.writerow(row)
    return ds_dir


def component_rows(ds_dir: Path) -> list[dict[str, str]]:
    with open(ds_dir / "components.tsv", encoding="utf-8-sig", newline="") as fh:
        return list(csv.DictReader(fh, delimiter="\t"))


class IngestTest(unittest.TestCase):
    def test_ingest_folder_creates_bundle_hashes_ownership_and_metadata(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lib = root / "lib"
            home = root / "home"
            ds_dir = make_dataset(lib)
            source = root / "downloads"
            (source / "nested").mkdir(parents=True)
            first = source / "a.fastq"
            second = source / "nested" / "b.fastq"
            first.write_bytes(b"@read1\nACGT\n+\nIIII\n")
            second.write_bytes(b"@read2\nTGCA\n+\nIIII\n" * 3)
            result = ingest_downloaded_component(lib, "SYN-ING", "raw_reads", source, home=home)

            self.assertFalse(result["dry_run"])
            self.assertRegex(result["bundle_id"], r"^ing-[0-9a-f]{8}$")
            self.assertEqual(result["local_dir"], "raw_reads")
            self.assertEqual(result["files_count"], 2)
            self.assertEqual(result["bytes"], first.stat().st_size + second.stat().st_size)
            self.assertEqual(result["source_preserved"], True)
            self.assertTrue(first.exists() and second.exists())
            self.assertEqual(result["warnings"], [])

            bundle_dir = ds_dir / "bundles" / result["bundle_id"]
            self.assertEqual((bundle_dir / "files" / "raw_reads" / "a.fastq").read_bytes(), first.read_bytes())
            self.assertEqual(
                (bundle_dir / "files" / "raw_reads" / "nested" / "b.fastq").read_bytes(),
                second.read_bytes(),
            )
            bundle_yaml = load_yaml(bundle_dir / "bundle.yaml")
            self.assertEqual(bundle_yaml["source"], "local_ingest")
            self.assertIn("locally downloaded files", bundle_yaml["note"])
            with open(bundle_dir / "manifest.tsv", encoding="utf-8", newline="") as fh:
                manifest = {row["path"]: row for row in csv.DictReader(fh, delimiter="\t")}
            self.assertEqual(manifest["raw_reads/a.fastq"]["sha256"], hashlib.sha256(first.read_bytes()).hexdigest())
            self.assertEqual(manifest["raw_reads/nested/b.fastq"]["size_bytes"], str(second.stat().st_size))

            rows = component_rows(ds_dir)
            self.assertEqual(rows[0]["local_status"], "downloaded")
            self.assertEqual(rows[0]["bundle_id"], result["bundle_id"])
            self.assertEqual(rows[0]["local_dir"], "raw_reads")
            self.assertEqual(rows[0]["notes"], "keep-notes")
            self.assertEqual(rows[0]["download_source_status"], "study_level_only")
            dataset = load_yaml(ds_dir / "dataset.yaml")
            self.assertEqual(dataset["local_state"], "downloaded")
            readme = (ds_dir / "README.md").read_text(encoding="utf-8")
            self.assertIn("Raw reads", readme)
            with open(ds_dir / "component_files.tsv", encoding="utf-8-sig", newline="") as fh:
                ownership = {(row["component_id"], row["path"]) for row in csv.DictReader(fh, delimiter="\t")}
            self.assertEqual(ownership, {
                ("raw_reads", "raw_reads/a.fastq"),
                ("raw_reads", "raw_reads/nested/b.fastq"),
            })
            self.assertFalse((lib / "staging" / "downloads").exists() and any((lib / "staging" / "downloads").iterdir()))

    def test_dry_run_does_not_copy_or_change_metadata_and_capacity_preflight_aborts(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lib = root / "lib"
            home = root / "home"
            ds_dir = make_dataset(lib)
            source = root / "downloads"
            source.mkdir()
            payload = b"data" * 20
            (source / "sample.bin").write_bytes(payload)
            before = (ds_dir / "components.tsv").read_bytes()
            dry = ingest_downloaded_component(lib, "SYN-ING", "raw_reads", source, home=home, dry_run=True)
            self.assertTrue(dry["dry_run"])
            self.assertEqual(dry["files_count"], 1)
            self.assertEqual(dry["bytes"], len(payload))
            self.assertEqual((ds_dir / "components.tsv").read_bytes(), before)
            self.assertFalse((ds_dir / "bundles").exists())

            with mock.patch("omicsds.ingest.shutil.disk_usage", return_value=mock.Mock(free=1)):
                with self.assertRaises(IngestError) as ctx:
                    ingest_downloaded_component(lib, "SYN-ING", "raw_reads", source, home=home)
            self.assertIn("目标磁盘空间不足", str(ctx.exception))
            self.assertIn("未复制文件", str(ctx.exception))
            self.assertEqual((ds_dir / "components.tsv").read_bytes(), before)
            self.assertFalse((ds_dir / "bundles").exists())

    def test_ingest_rejects_already_downloaded_missing_source_and_active_job(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lib = root / "lib"
            home = root / "home"
            ds_dir = make_dataset(lib, status="downloaded")
            source = root / "downloads"
            source.mkdir()
            (source / "sample.bin").write_bytes(b"data")
            with self.assertRaises(IngestError) as ctx:
                ingest_downloaded_component(lib, "SYN-ING", "raw_reads", source, home=home)
            self.assertIn("local_status", str(ctx.exception))

            ds_dir = make_dataset(lib)
            with self.assertRaises(IngestError) as ctx:
                ingest_downloaded_component(lib, "SYN-ING", "raw_reads", root / "missing", home=home)
            self.assertIn("来源路径不存在", str(ctx.exception))

            jobs = home / "download-jobs"
            jobs.mkdir(parents=True)
            (jobs / "dl-active.json").write_text(json.dumps({
                "schema": "omics-download-job/v1", "id": "dl-active", "dataset_id": "SYN-ING",
                "library_root": str(lib.resolve()), "component_ids": ["raw_reads"], "status": "running",
            }), encoding="utf-8")
            with self.assertRaises(IngestError) as ctx:
                ingest_downloaded_component(lib, "SYN-ING", "raw_reads", source, home=home)
            self.assertIn("未完成的下载任务", str(ctx.exception))

    def test_cli_ingest_dry_run_and_real_ingest(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lib = root / "lib"
            home = root / "home"
            ds_dir = make_dataset(lib)
            source = root / "downloads"
            source.mkdir()
            payload = b"cli-ingest-payload\n" * 9
            (source / "reads.fastq").write_bytes(payload)
            common = ["--home", str(home), "ingest", "SYN-ING", "--library", str(lib),
                      "--component", "raw_reads", "--source", str(source), "--json"]
            out = io.StringIO()
            with mock.patch("omicsds.cli._refresh_after_action"):
                with contextlib.redirect_stdout(out):
                    code = cli.main(common + ["--dry-run"])
            self.assertEqual(code, 0)
            dry = json.loads(out.getvalue())
            self.assertTrue(dry["dry_run"])
            self.assertFalse((ds_dir / "bundles").exists())

            out = io.StringIO()
            with mock.patch("omicsds.cli._refresh_after_action"):
                with contextlib.redirect_stdout(out):
                    code = cli.main(common)
            self.assertEqual(code, 0)
            result = json.loads(out.getvalue())
            self.assertFalse(result["dry_run"])
            self.assertEqual(result["files_count"], 1)
            self.assertEqual(result["bytes"], len(payload))
            self.assertEqual(component_rows(ds_dir)[0]["bundle_id"], result["bundle_id"])


if __name__ == "__main__":
    unittest.main()
