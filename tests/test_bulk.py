# -*- coding: utf-8 -*-
from __future__ import annotations

import argparse
import gzip
import json
import tempfile
import unittest
import urllib.parse
from pathlib import Path
from unittest import mock

from omicsds.bulk import BulkError, resolve_bulk_source, validate_bulk_descriptor
from omicsds.catalog import _read_components
from omicsds.cli import _cmd_download


class FakeResponse:
    def __init__(self, status, headers, body, url):
        self.status = status
        self.headers = headers
        self._body = body or b""
        self._url = url

    def read(self, n=-1):
        if n is None or n < 0:
            chunk, self._body = self._body, b""
            return chunk
        chunk, self._body = self._body[:n], self._body[n:]
        return chunk

    def geturl(self):
        return self._url

    def close(self):
        pass


class FakeOpener:
    def __init__(self, handler):
        self.handler = handler
        self.requests = []

    def open(self, request, timeout=None):
        self.requests.append(request)
        result = self.handler(request)
        if isinstance(result, Exception):
            raise result
        status, headers, body = result
        return FakeResponse(status or 200, headers or {}, body or b"", request.full_url)


def request_json(handler, request):
    return json.loads(handler(request))


class BulkDescriptorValidationTest(unittest.TestCase):
    def test_valid_pride_descriptor_normalizes_filters(self):
        desc = validate_bulk_descriptor({
            "provider": "PRIDE",
            "accession": "pxd000001",
            "categories": ["raw", "RAW"],
            "suffixes": ["raw"],
            "expected_file_count": 2,
            "expected_bytes": 123,
        })
        self.assertEqual(desc["provider"], "pride")
        self.assertEqual(desc["accession"], "PXD000001")
        self.assertEqual(desc["categories"], ["RAW"])
        self.assertEqual(desc["suffixes"], [".raw"])
        self.assertEqual(desc["expected_file_count"], 2)
        self.assertEqual(desc["expected_bytes"], 123)

    def test_invalid_descriptors_are_rejected(self):
        base = {"expected_file_count": 1, "expected_bytes": 1}
        bad = [
            {**base, "provider": "unknown"},
            {"provider": "pride", "accession": "PXD000001"},
            {"provider": "pride", "accession": "bad", "suffixes": [".raw"], **base},
            {"provider": "pride", "accession": "PXD000001", **base},
            {"provider": "geo", "series": "GSE1", "include_suffixes": [".bw"], **base},
            {**base, "provider": "encode", "experiments": ["ENCSR000AAA"], "extra": 1},
            {**base, "provider": "gdc"},
            {**base, "provider": "gdc", "file_ids": ["11111111-1111-1111-1111-111111111111"], "manifest_url": "https://gdc.cancer.gov/system/files/public/file/a.txt"},
            {**base, "provider": "catlas", "base_url": "https://example.org/catlas/"},
        ]
        for desc in bad:
            with self.subTest(desc=desc):
                with self.assertRaises(BulkError):
                    validate_bulk_descriptor(desc)

    def test_gdc_file_ids_are_lowercased_and_deduplicated_shape_checked(self):
        desc = validate_bulk_descriptor({
            "provider": "gdc",
            "file_ids": ["11111111-1111-1111-1111-111111111111"],
            "expected_file_count": 1,
            "expected_bytes": 0,
        })
        self.assertEqual(desc["file_ids"], ["11111111-1111-1111-1111-111111111111"])
        with self.assertRaises(BulkError):
            validate_bulk_descriptor({
                "provider": "gdc",
                "file_ids": ["11111111-1111-1111-1111-111111111111", "11111111-1111-1111-1111-111111111111"],
                "expected_file_count": 2,
                "expected_bytes": 0,
            })


class BulkAdapterTest(unittest.TestCase):
    def test_pride_paginates_filters_by_category_and_suffix_and_converts_ftp(self):
        def record(name, category, size, location):
            return {
                "accession": "acc-" + name,
                "fileName": name,
                "fileSizeBytes": size,
                "fileCategory": {"value": category},
                "checksum": "a" * 40,
                "publicFileLocations": [{"name": "FTP Protocol", "value": location}],
            }

        pages = {
            0: ([
                record("a.raw", "RAW", 100, "ftp://ftp.pride.ebi.ac.uk/pride/data/archive/2022/07/PXD000001/a.raw"),
                record("b.mzidentml", "SEARCH", 50, "ftp://ftp.pride.ebi.ac.uk/pride/data/archive/2022/07/PXD000001/b.mzidentml"),
            ], 3),
            1: ([
                record("c.raw", "RAW", 200, "https://ftp.pride.ebi.ac.uk/pride/data/archive/2022/07/PXD000001/c.raw"),
            ], 3),
        }

        def handler(request):
            parsed = urllib.parse.urlsplit(request.full_url)
            self.assertEqual(parsed.hostname, "www.ebi.ac.uk")
            page = int(urllib.parse.parse_qs(parsed.query)["page"][0])
            batch, total = pages[page]
            return 200, {"total_records": str(total), "Content-Length": "0"}, json.dumps(batch).encode()

        opener = FakeOpener(handler)
        result = resolve_bulk_source({
            "provider": "pride",
            "accession": "PXD000001",
            "categories": ["RAW"],
            "suffixes": [".raw"],
            "expected_file_count": 2,
            "expected_bytes": 300,
        }, "raw_ms_files", opener=opener)
        self.assertEqual(result["label"], "PRIDE · PXD000001")
        self.assertEqual(result["file_count"], 2)
        self.assertEqual(result["bytes_total"], 300)
        self.assertEqual([row["path"] for row in result["rows"]], ["raw_ms_files/a.raw", "raw_ms_files/c.raw"])
        self.assertTrue(all(row["url"].startswith("https://ftp.pride.ebi.ac.uk/") for row in result["rows"]))
        self.assertTrue(all(row["sha256"] is None for row in result["rows"]))
        self.assertEqual(len(opener.requests), 2)

        with self.assertRaises(BulkError) as ctx:
            resolve_bulk_source({
                "provider": "pride",
                "accession": "PXD000001",
                "categories": ["RAW"],
                "expected_file_count": 2,
                "expected_bytes": 301,
            }, "raw_ms_files", opener=FakeOpener(handler))
        self.assertIn("运行时清单不一致", str(ctx.exception))
        self.assertIn("301", str(ctx.exception))

    def test_encode_filters_released_public_files_and_exclusions(self):
        graph = [
            {"accession": "ENCFFAAA001", "status": "released", "restricted": False, "no_file_available": False,
             "file_format": "fastq", "output_type": "reads", "output_category": "raw data", "file_size": 10,
             "href": "/files/ENCFFAAA001/@@download/ENCFFAAA001.fastq.gz", "dataset": "/experiments/ENCSR000AAA/", "assembly": None},
            {"accession": "ENCFFAAA002", "status": "released", "restricted": False, "no_file_available": False,
             "file_format": "bam", "output_type": "alignments", "output_category": "alignment", "file_size": 20,
             "href": "/files/ENCFFAAA002/@@download/ENCFFAAA002.bam", "dataset": "/experiments/ENCSR000AAA/", "assembly": None},
            {"accession": "ENCFFAAA003", "status": "released", "restricted": False, "no_file_available": False,
             "file_format": "bed", "output_type": "peaks", "output_category": "annotation", "file_size": 30,
             "href": "/files/ENCFFAAA003/@@download/ENCFFAAA003.bed.gz", "dataset": "/experiments/ENCSR000AAA/", "assembly": "GRCh38"},
            {"accession": "ENCFFAAA004", "status": "revoked", "restricted": False, "no_file_available": False,
             "file_format": "fastq", "output_type": "reads", "output_category": "raw data", "file_size": 40,
             "href": "/files/ENCFFAAA004/@@download/ENCFFAAA004.fastq.gz", "dataset": "/experiments/ENCSR000AAA/"},
            {"accession": "ENCFFAAA005", "status": "released", "restricted": True, "no_file_available": False,
             "file_format": "fastq", "output_type": "reads", "output_category": "raw data", "file_size": 50,
             "href": "/files/ENCFFAAA005/@@download/ENCFFAAA005.fastq.gz", "dataset": "/experiments/ENCSR000AAA/"},
            {"accession": "ENCFFAAA006", "status": "released", "restricted": False, "no_file_available": False,
             "file_format": "fastq", "output_type": "reads", "output_category": "raw data", "file_size": 60,
             "href": "/files/ENCFFAAA006/@@download/ENCFFAAA006.fastq.gz", "dataset": "/experiments/ENCSR000AAA/"},
            {"accession": "ENCFFLOCAL1", "status": "released", "restricted": False, "no_file_available": False,
             "file_format": "fastq", "output_type": "reads", "output_category": "raw data", "file_size": 70,
             "href": "/files/ENCFFLOCAL1/@@download/ENCFFLOCAL1.fastq.gz", "dataset": "/experiments/ENCSR000AAA/"},
        ]

        def handler(request):
            parsed = urllib.parse.urlsplit(request.full_url)
            self.assertEqual(parsed.hostname, "www.encodeproject.org")
            query = urllib.parse.parse_qs(parsed.query)
            self.assertIn("/experiments/ENCSR000AAA/", query["dataset"])
            self.assertIn("href", query["field"])
            return 200, {"Content-Type": "application/json"}, json.dumps({"@graph": graph, "total": len(graph)}).encode()

        opener = FakeOpener(handler)
        desc = {
            "provider": "encode",
            "experiments": ["ENCSR000AAA"],
            "include_output_categories": ["raw data", "alignment"],
            "exclude_accessions": ["ENCFFAAA006"],
            "exclude_local_files": True,
            "expected_file_count": 2,
            "expected_bytes": 30,
        }
        result = resolve_bulk_source(desc, "raw_reads", opener=opener, local_accessions={"ENCFFLOCAL1"})
        self.assertEqual([row["path"] for row in result["rows"]], ["raw_reads/ENCFFAAA001.fastq.gz", "raw_reads/ENCFFAAA002.bam"])
        self.assertEqual(result["bytes_total"], 30)
        self.assertEqual(result["label"], "ENCODE · 1 个实验")
        self.assertEqual(len(opener.requests), 1)
        self.assertTrue(all(row["url"].startswith("https://www.encodeproject.org/files/") for row in result["rows"]))
        self.assertTrue(all(row["sha256"] is None for row in result["rows"]))

    def test_gdc_file_ids_are_posted_and_only_open_files_allowed(self):
        file_id = "11111111-1111-1111-1111-111111111111"
        other_id = "22222222-2222-2222-2222-222222222222"

        def handler(request):
            self.assertEqual(request.get_method(), "POST")
            self.assertEqual(request.full_url, "https://api.gdc.cancer.gov/files")
            body = json.loads(request.data.decode("utf-8"))
            self.assertEqual(body["filters"]["content"]["field"], "file_id")
            self.assertEqual(set(body["filters"]["content"]["value"]), {file_id, other_id})
            hits = [
                {"file_id": file_id, "file_name": "a.tsv", "file_size": 10, "access": "open", "md5sum": "m1"},
                {"file_id": other_id, "file_name": "b.tsv", "file_size": 20, "access": "open", "md5sum": "m2"},
            ]
            return 200, {"Content-Type": "application/json"}, json.dumps({"data": {"hits": hits, "pagination": {"total": 2}}}).encode()

        opener = FakeOpener(handler)
        desc = {
            "provider": "gdc", "file_ids": [file_id, other_id],
            "expected_file_count": 2, "expected_bytes": 30,
        }
        result = resolve_bulk_source(desc, "gdc_files", opener=opener)
        self.assertEqual([row["path"] for row in result["rows"]], ["gdc_files/a.tsv", "gdc_files/b.tsv"])
        self.assertEqual({row["url"] for row in result["rows"]}, {
            f"https://api.gdc.cancer.gov/data/{file_id}", f"https://api.gdc.cancer.gov/data/{other_id}",
        })
        self.assertTrue(all(row["sha256"] is None for row in result["rows"]))

        def controlled_handler(request):
            hits = [{"file_id": file_id, "file_name": "a.tsv", "file_size": 10, "access": "controlled"}]
            return 200, {"Content-Type": "application/json"}, json.dumps({"data": {"hits": hits, "pagination": {"total": 1}}}).encode()

        with self.assertRaises(BulkError) as ctx:
            resolve_bulk_source({
                "provider": "gdc", "file_ids": [file_id],
                "expected_file_count": 1, "expected_bytes": 10,
            }, "gdc_files", opener=FakeOpener(controlled_handler))
        self.assertIn("不是开放访问", str(ctx.exception))

    def test_gdc_manifest_exclusions_and_manifest_file(self):
        rows = [
            "11111111-1111-1111-1111-111111111111\tkeep-a.txt\taaa\t100",
            "22222222-2222-2222-2222-222222222222\texclude-name.txt\tbbb\t200",
            "33333333-3333-3333-3333-333333333333\texclude-id.txt\tccc\t300",
        ]
        manifest = ("id\tfilename\tmd5\tsize\n" + "\n".join(rows) + "\n").encode("utf-8")
        manifest_url = "https://gdc.cancer.gov/system/files/public/file/example-manifest.txt"

        def handler(request):
            self.assertEqual(request.get_method(), "GET")
            self.assertEqual(request.full_url, manifest_url)
            return 200, {"Content-Type": "text/plain", "Content-Length": str(len(manifest))}, manifest

        opener = FakeOpener(handler)
        desc = {
            "provider": "gdc",
            "manifest_url": manifest_url,
            "exclude_file_ids": ["33333333-3333-3333-3333-333333333333"],
            "exclude_file_names": ["exclude-name.txt"],
            "include_manifest_file": True,
            "expected_file_count": 2,
            "expected_bytes": 100 + len(manifest),
        }
        result = resolve_bulk_source(desc, "open_files", opener=opener)
        self.assertEqual([row["path"] for row in result["rows"]], [
            "open_files/example-manifest.txt", "open_files/keep-a.txt",
        ])
        manifest_row = next(row for row in result["rows"] if row["path"].endswith("example-manifest.txt"))
        self.assertEqual(manifest_row["url"], manifest_url)
        self.assertEqual(manifest_row["size_bytes"], len(manifest))
        self.assertEqual(len(opener.requests), 1)

    def test_geo_soft_parsing_and_head_sizes(self):
        soft = "\n".join([
            "^SERIES = GSE000001",
            "!Series_supplementary_file = https://ftp.ncbi.nlm.nih.gov/geo/series/GSE000nnn/GSE000001/suppl/series.txt",
            "^SAMPLE = GSM1000001",
            "!Sample_supplementary_file_1 = ftp://ftp.ncbi.nlm.nih.gov/geo/samples/GSM1000nnn/GSM1000001/suppl/GSM1000001_a.bw",
            "!Sample_supplementary_file_2 = ftp://ftp.ncbi.nlm.nih.gov/geo/samples/GSM1000nnn/GSM1000001/suppl/GSM1000001_b.txt",
            "^SAMPLE = GSM1000002",
            "!Sample_supplementary_file_1 = ftp://ftp.ncbi.nlm.nih.gov/geo/samples/GSM1000nnn/GSM1000002/suppl/GSM1000002_c.bw",
        ]) + "\n"
        soft_gz = gzip.compress(soft.encode("utf-8"))
        sizes = {"GSM1000001_a.bw": 11, "GSM1000002_c.bw": 22}

        def handler(request):
            parsed = urllib.parse.urlsplit(request.full_url)
            if request.get_method() == "HEAD":
                self.assertEqual(parsed.scheme, "https")
                self.assertEqual(parsed.hostname, "ftp.ncbi.nlm.nih.gov")
                name = parsed.path.rsplit("/", 1)[-1]
                return 200, {"Content-Length": str(sizes[name])}, b""
            self.assertEqual(parsed.path, "/geo/series/GSE000nnn/GSE000001/soft/GSE000001_family.soft.gz")
            return 200, {"Content-Type": "application/gzip"}, soft_gz

        opener = FakeOpener(handler)
        desc = {
            "provider": "geo", "series": "GSE000001", "scope": "gsm_suppl",
            "include_suffixes": [".bw"], "expected_file_count": 2, "expected_bytes": 33,
        }
        result = resolve_bulk_source(desc, "bigwig", opener=opener)
        self.assertEqual([row["path"] for row in result["rows"]], [
            "bigwig/GSM1000001/GSM1000001_a.bw", "bigwig/GSM1000002/GSM1000002_c.bw",
        ])
        self.assertEqual([row["size_bytes"] for row in result["rows"]], [11, 22])
        self.assertTrue(all(row["url"].startswith("https://ftp.ncbi.nlm.nih.gov/geo/samples/") for row in result["rows"]))
        self.assertEqual(sum(1 for request in opener.requests if request.get_method() == "HEAD"), 2)

        with self.assertRaises(BulkError):
            resolve_bulk_source({**desc, "expected_bytes": 34}, "bigwig", opener=FakeOpener(handler))

    def test_catlas_parses_directory_sizes_and_normalizes_display_names(self):
        html = (
            '<html><body><table>'
            '<tr class="file"><td></td><td><a href="A%20Cardiomyocyte.bed.gz"><span class="name">A Cardiomyocyte.bed.gz</span></a></td><td data-order="10">10 B</td></tr>'
            '<tr class="file"><td></td><td><a href="Alveolar%20Type%202%20%28Immune%29.bed.gz"><span class="name">Alveolar Type 2 (Immune).bed.gz</span></a></td><td data-order="20">20 B</td></tr>'
            '<tr class="file"><td></td><td><a href="Fetal%20T%20Lymphocyte%201%20%28CD4%2B%29.bed.gz"><span class="name">Fetal T Lymphocyte 1 (CD4+).bed.gz</span></a></td><td data-order="30">30 B</td></tr>'
            '<tr class="file"><td></td><td><a href="Notes.txt"><span class="name">Notes.txt</span></a></td><td data-order="5">5 B</td></tr>'
            '</table></body></html>'
        ).encode("utf-8")
        base = "https://decoder-genetics.wustl.edu/catlasv1/humanenhancer/data/Peaks/"

        def handler(request):
            self.assertEqual(request.full_url, base)
            return 200, {"Content-Type": "text/html"}, html

        opener = FakeOpener(handler)
        desc = {
            "provider": "catlas", "base_url": base, "include_suffixes": [".bed.gz"],
            "expected_file_count": 3, "expected_bytes": 60,
        }
        result = resolve_bulk_source(desc, "catlas", opener=opener)
        self.assertEqual([row["path"] for row in result["rows"]], [
            "catlas/A_Cardiomyocyte.bed.gz",
            "catlas/Alveolar_Type_2_Immune.bed.gz",
            "catlas/Fetal_T_Lymphocyte_1_CD4+.bed.gz",
        ])
        self.assertEqual(result["rows"][2]["url"], base + "Fetal_T_Lymphocyte_1_CD4%2B.bed.gz")
        self.assertEqual(result["bytes_total"], 60)
        self.assertEqual(len(opener.requests), 1)


class CatalogBulkFieldsTest(unittest.TestCase):
    def test_catalog_reads_valid_bulk_source_and_warns_on_invalid(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "components.tsv"
            valid = {
                "provider": "geo", "series": "GSE000001", "scope": "gsm_suppl",
                "include_suffixes": [".bw"], "expected_file_count": 36, "expected_bytes": 1234,
            }
            path.write_text(
                "component_id\tdownload_size_bytes\tdownload_source_status\tbulk_source\n"
                f"good\t\ttoo_many_files\t{json.dumps(valid)}\n"
                "bad\t\ttoo_many_files\t{\"provider\":\"nope\"}\n",
                encoding="utf-8",
            )
            warnings: list[str] = []
            rows = _read_components(path, "SYN-BULK", warnings)
            self.assertEqual(len(rows), 2)
            good, bad = rows
            self.assertTrue(good["download_bulk_ready"])
            self.assertEqual(good["download_expected_files"], 36)
            self.assertEqual(good["download_expected_bytes"], 1234)
            self.assertEqual(good["bulk_source"]["provider"], "geo")
            self.assertFalse(bad["download_bulk_ready"])
            self.assertIsNone(bad["bulk_source"])
            self.assertTrue(any("invalid bulk_source" in warning for warning in warnings))


class CliBulkSelectionTest(unittest.TestCase):
    def test_download_all_includes_runtime_bulk_components(self):
        with tempfile.TemporaryDirectory() as tmp:
            lib = Path(tmp) / "lib"
            ds_dir = lib / "datasets" / "public" / "SYN-BULK"
            ds_dir.mkdir(parents=True)
            valid = json.dumps({
                "provider": "geo", "series": "GSE000001", "scope": "gsm_suppl",
                "include_suffixes": [".bw"], "expected_file_count": 1, "expected_bytes": 10,
            })
            (ds_dir / "components.tsv").write_text(
                "component_id\tlocal_status\tbulk_source\n"
                "static\tnot_downloaded\t\n"
                f"bulk\tnot_downloaded\t{valid}\n"
                f"already\tnot_downloaded\t{valid}\n"
                "done\tdownloaded\t\n",
                encoding="utf-8",
            )
            (ds_dir / "downloads.tsv").write_text(
                "component_id\tpath\turl\tsize_bytes\tsha256\n"
                "static\tstatic/a.bin\thttps://example.org/a.bin\t10\t\n"
                "done\tdone/b.bin\thttps://example.org/b.bin\t10\t\n",
                encoding="utf-8",
            )
            home = Path(tmp) / "home"
            captured: dict = {}

            def fake_run(library_root, dataset_id, component_ids, **kwargs):
                captured["component_ids"] = list(component_ids)
                return {"status": "done", "warnings": [], "progress": {}, "proxy": {}}

            args = argparse.Namespace(
                library=str(lib), dataset="SYN-BULK", component=[], all=True,
                job_file=None, home=str(home), json=True,
            )
            with mock.patch("omicsds.cli.run_download_job", side_effect=fake_run), \
                    mock.patch("omicsds.cli._refresh_after_action"), \
                    mock.patch("omicsds.cli._print_json"):
                self.assertEqual(_cmd_download(args), 0)
            self.assertEqual(captured["component_ids"], ["static", "bulk", "already"])
            # The test fixture intentionally marks two components not_downloaded;
            # order follows manifest ids first, then bulk_source ids.


if __name__ == "__main__":
    unittest.main()
