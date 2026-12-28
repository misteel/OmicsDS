# -*- coding: utf-8 -*-
from __future__ import annotations

import contextlib
import csv
import hashlib
import http.client
import json
import os
import re
import socket
import tempfile
import threading
import time
import unittest
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

from omicsds.downloads import (
    DOWNLOAD_FIELDS,
    DownloadError,
    USER_AGENT,
    _open_with_transient_retry,
    _staging_component_key,
    group_downloads,
    read_download_manifest,
    resolve_proxy,
    run_download_job,
)
from omicsds.bulk import BulkError
from omicsds.transfer import render_dataset_readme
from omicsds.util import dump_yaml, load_yaml, local_data_dir, read_json

# ---------------------------------------------------------------------------
# Local HTTP test servers (files + minimal forwarding proxy)
# ---------------------------------------------------------------------------


class _FileServerState:
    def __init__(self, routes: dict[str, bytes], *, support_range: bool = True):
        self.routes = dict(routes)
        self.support_range = support_range
        self.interrupt: dict[str, int] = {}
        self.interrupt_sequence: dict[str, list[int]] = {}
        self.bad_content_range_start = False
        self.requests: list[dict] = []
        self.responses: list[tuple[str, int]] = []
        self.lock = threading.Lock()
        self.on_request = None


class _FileHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "OmicsTestFiles/1.0"

    def log_message(self, fmt, *args):  # keep test output quiet
        pass

    def _record_response(self, path: str, status: int) -> None:
        state = self.server.state
        with state.lock:
            state.responses.append((path, int(status)))

    def _send_body(self, path: str, status: int, body: bytes, extra: list[tuple[str, str]], interrupt: int | None) -> None:
        self._record_response(path, status)
        self.send_response(status)
        for name, value in extra:
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        try:
            if interrupt is not None:
                self.wfile.write(body[: max(0, min(interrupt, len(body)))])
                self.wfile.flush()
                try:
                    self.connection.shutdown(socket.SHUT_WR)
                except OSError:
                    pass
            else:
                self.wfile.write(body)
                self.wfile.flush()
        except OSError:
            pass

    def do_GET(self):
        state = self.server.state
        path = urllib.parse.urlsplit(self.path).path
        request_headers = {k.lower(): v for k, v in self.headers.items()}
        with state.lock:
            state.requests.append({"path": path, "headers": request_headers})
            queued_interrupts = state.interrupt_sequence.get(path)
            if queued_interrupts:
                interrupt = queued_interrupts.pop(0)
            else:
                interrupt = state.interrupt.pop(path, None)
            support_range = state.support_range
            bad_range_start = state.bad_content_range_start
        if state.on_request is not None:
            state.on_request(path, request_headers)

        data = state.routes.get(path)
        if data is None:
            self._send_body(path, 404, b"not found", [], None)
            return

        range_header = self.headers.get("Range")
        match = re.fullmatch(r"bytes=(\d+)-", range_header.strip()) if (support_range and range_header) else None
        if match:
            start = int(match.group(1))
            if start >= len(data):
                self._record_response(path, 416)
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{len(data)}")
                self.send_header("Content-Length", "0")
                self.send_header("Connection", "close")
                self.end_headers()
                self.close_connection = True
                return
            body = data[start:]
            header_start = 0 if bad_range_start else start
            self._send_body(
                path,
                206,
                body,
                [("Content-Range", f"bytes {header_start}-{len(data) - 1}/{len(data)}")],
                interrupt,
            )
            return

        self._send_body(path, 200, data, [], interrupt)


class _ProxyState:
    def __init__(self):
        self.requests: list[str] = []
        self.lock = threading.Lock()


class _ForwardProxyHandler(BaseHTTPRequestHandler):
    """Minimal HTTP forward proxy for absolute-URI GET requests (no CONNECT)."""

    protocol_version = "HTTP/1.1"
    server_version = "OmicsTestProxy/1.0"

    def log_message(self, fmt, *args):
        pass

    def do_GET(self):
        state = self.server.state
        with state.lock:
            state.requests.append(self.path)
        try:
            target = urllib.parse.urlsplit(self.path)
        except ValueError:
            target = None
        if target is None or target.scheme != "http" or not target.hostname:
            try:
                self.send_error(400, "absolute http URI required")
            except OSError:
                pass
            self.close_connection = True
            return
        conn = http.client.HTTPConnection(target.hostname, target.port or 80, timeout=10)
        try:
            path = target.path or "/"
            if target.query:
                path += "?" + target.query
            headers = {
                k: v
                for k, v in self.headers.items()
                if k.lower() not in {"proxy-connection", "proxy-authorization", "connection", "host"}
            }
            headers["Connection"] = "close"
            conn.request("GET", path, headers=headers)
            resp = conn.getresponse()
            body = resp.read()
            status = resp.status
            resp_headers = resp.getheaders()
        except Exception:
            try:
                self.send_error(502, "bad gateway")
            except OSError:
                pass
            self.close_connection = True
            return
        finally:
            try:
                conn.close()
            except Exception:
                pass
        try:
            self.send_response(status)
            for name, value in resp_headers:
                if name.lower() in {"connection", "transfer-encoding", "content-length", "server", "date"}:
                    continue
                self.send_header(name, value)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)
            self.wfile.flush()
        except OSError:
            pass
        self.close_connection = True


class _HttpTestServer:
    def __init__(self, handler_cls, state):
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
        self.httpd.daemon_threads = True
        self.httpd.state = state
        self.host, self.port = self.httpd.server_address[:2]
        self.thread = threading.Thread(
            target=self.httpd.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True
        )

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, exc_type, exc, tb):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)
        return False


@contextlib.contextmanager
def _dead_port():
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    try:
        yield port
    finally:
        sock.close()


# ---------------------------------------------------------------------------
# Environment and fixture helpers
# ---------------------------------------------------------------------------


_PROXY_ENV_NAMES = {"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "OMICSDS_PROXY"}


@contextlib.contextmanager
def clean_proxy_env(**overrides):
    saved = {}
    for key in list(os.environ):
        if key.upper() in _PROXY_ENV_NAMES:
            saved[key] = os.environ.pop(key)
    for key, value in overrides.items():
        os.environ[key] = value
    try:
        yield
    finally:
        for key in list(os.environ):
            if key.upper() in _PROXY_ENV_NAMES:
                os.environ.pop(key, None)
        os.environ.update(saved)


@contextlib.contextmanager
def offline_proxy_env(**overrides):
    """Clean proxy env and prevent real system proxies / proxy_bypass from leaking into tests."""
    with mock.patch("urllib.request.getproxies", return_value={}), mock.patch(
        "urllib.request.proxy_bypass", return_value=False
    ):
        with clean_proxy_env(**overrides):
            yield


STANDARD_COMPONENT_FIELDS = [
    "component_id", "name", "type", "purpose", "purpose_short", "scope",
    "local_status", "bundle_id", "local_dir", "local_size_gib", "source_url", "notes",
]
STANDARD_DOWNLOAD_FIELDS = ["component_id", "path", "url", "size_bytes", "sha256"]


def component(cid: str, **overrides) -> dict:
    row = {k: "" for k in STANDARD_COMPONENT_FIELDS}
    row.update({
        "component_id": cid,
        "name": f"{cid.title()} component",
        "type": "raw",
        "purpose": f"Purpose for {cid}",
        "purpose_short": f"Short {cid}",
        "scope": "synthetic test scope",
        "local_status": "not_downloaded",
    })
    row.update(overrides)
    return row


def download_row(cid: str, rel: str, url: str, size=None, sha=None) -> dict:
    return {
        "component_id": cid,
        "path": rel,
        "url": url,
        "size_bytes": "" if size is None else str(size),
        "sha256": "" if sha is None else str(sha),
    }


def write_tsv(path: Path, header: list[str], rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="") as fh:
        writer = csv.writer(fh, delimiter="\t", lineterminator="\n")
        writer.writerow(header)
        for row in rows:
            writer.writerow([row.get(name, "") for name in header])


def make_dataset(
    lib_root: Path,
    dataset_id: str = "SYN-DL",
    *,
    origin: str = "public",
    components: list[dict] | None = None,
    component_header: list[str] | None = None,
    downloads: list[dict] | None = None,
    download_header: list[str] | None = None,
    dataset_extra: dict | None = None,
    marker: bool = True,
    marker_id: str = "LIB-TEST",
    assets: list[dict] | None = None,
) -> Path:
    if marker:
        dump_yaml(lib_root / ".omics-library" / "library.yaml", {
            "schema": "omics-library/v1",
            "id": marker_id,
            "name": "Synthetic test library",
            "created_at": "2026-01-01T00:00:00+08:00",
        })
    ds_dir = lib_root / "datasets" / origin / dataset_id
    ds_dir.mkdir(parents=True, exist_ok=True)
    components = components if components is not None else [component("raw")]
    header = component_header or STANDARD_COMPONENT_FIELDS
    dataset = {
        "schema": "omics-dataset/v1",
        "id": dataset_id,
        "title": "Synthetic download demo",
        "origin": origin,
        "source": "GEO",
        "accession": dataset_id,
        "assay": "scRNA-seq",
        "species": "Homo sapiens",
        "summary": "Synthetic dataset used by download tests.",
        "local_state": "not_downloaded",
        "size_gib": 0.0,
    }
    if dataset_extra:
        dataset.update(dataset_extra)
    dump_yaml(ds_dir / "dataset.yaml", dataset)
    write_tsv(ds_dir / "components.tsv", header, components)
    if downloads is not None:
        write_tsv(ds_dir / "downloads.tsv", download_header or STANDARD_DOWNLOAD_FIELDS, downloads)
    if assets is not None:
        (ds_dir / "README.md").write_text(
            render_dataset_readme(dataset, components, assets), encoding="utf-8", newline="\n"
        )
    return ds_dir


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class _DownloadJobTestBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.lib = self.root / "LibMain"
        self.lib.mkdir(parents=True, exist_ok=True)


# ---------------------------------------------------------------------------
# downloads.tsv manifest and grouping tests
# ---------------------------------------------------------------------------


class DownloadManifestTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name) / "dataset"
        self.dir.mkdir()

    def test_missing_manifest_returns_empty_list(self):
        self.assertEqual(read_download_manifest(self.dir), [])
        self.assertEqual(read_download_manifest(self.dir / "not-a-dir"), [])
        self.assertTrue(DOWNLOAD_FIELDS == ["component_id", "path", "url", "size_bytes", "sha256"])

    def test_valid_manifest_normalizes_fields_and_ignores_extra_columns(self):
        digest = sha(b"demo").upper()
        header = ["component_id", "path", "url", "size_bytes", "sha256", "ignored_note"]
        rows = [
            {"component_id": " raw ", "path": "nested/run1/a.fastq", "url": " https://example.org/a.fastq ",
             "size_bytes": "12345", "sha256": digest, "ignored_note": "hello"},
            {"component_id": "processed", "path": "matrix.tsv", "url": "http://example.org/m.tsv",
             "size_bytes": "", "sha256": "", "ignored_note": "blank optionals"},
            {"component_id": "raw", "path": "b.fastq", "url": "https://example.org/b.fastq",
             "size_bytes": " 7 ", "sha256": "   " + ("A" * 64) + "  ", "ignored_note": ""},
        ]
        write_tsv(self.dir / "downloads.tsv", header, rows)
        out = read_download_manifest(self.dir)
        self.assertEqual(len(out), 3)
        self.assertEqual(out[0], {
            "component_id": "raw",
            "path": "nested/run1/a.fastq",
            "url": "https://example.org/a.fastq",
            "size_bytes": 12345,
            "sha256": digest.lower(),
        })
        self.assertEqual(out[1], {
            "component_id": "processed",
            "path": "matrix.tsv",
            "url": "http://example.org/m.tsv",
            "size_bytes": None,
            "sha256": None,
        })
        self.assertEqual(out[2]["size_bytes"], 7)
        self.assertEqual(out[2]["sha256"], "a" * 64)
        self.assertNotIn("ignored_note", out[0])

    def test_optional_columns_may_be_absent_and_same_path_in_other_component_is_allowed(self):
        header = ["url", "path", "component_id"]  # arbitrary column order
        rows = [
            {"component_id": "raw", "path": "data/a.txt", "url": "https://example.org/a"},
            {"component_id": "processed", "path": "data/a.txt", "url": "https://example.org/b"},
        ]
        write_tsv(self.dir / "downloads.tsv", header, rows)
        out = read_download_manifest(self.dir)
        self.assertEqual([r["component_id"] for r in out], ["raw", "processed"])
        self.assertEqual([r["size_bytes"] for r in out], [None, None])
        self.assertEqual([r["sha256"] for r in out], [None, None])

    def test_blank_lines_are_ignored(self):
        text = "component_id\tpath\turl\na\ta.txt\thttps://example.org/a\n\n   \n"
        (self.dir / "downloads.tsv").write_text(text, encoding="utf-8")
        out = read_download_manifest(self.dir)
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0]["path"], "a.txt")

    def test_invalid_values_raise_download_error_with_line_number(self):
        good_url = "https://example.org/file"
        path_cases = [
            "/etc/passwd", "C:/data/a.txt", "C:data/a.txt", "data\\a.txt", "data//a.txt",
            "data/./a.txt", "data/../a.txt", "../a.txt", "data/a.txt/", "data/a.txt ",
            "a\x00b.txt",
        ]
        for bad in path_cases:
            with self.subTest(path=bad):
                # Python 3.10's csv writer refuses to emit a NUL character even
                # though the manifest reader must reject it. Write the raw TSV
                # so this invalid-path regression works on Python 3.10 as well.
                with open(self.dir / "downloads.tsv", "w", encoding="utf-8", newline="") as fh:
                    fh.write("\t".join(STANDARD_DOWNLOAD_FIELDS) + "\n")
                    for row in (
                        download_row("raw", "ok.txt", good_url),
                        download_row("raw", bad, good_url),
                    ):
                        fh.write("\t".join(str(row.get(name, "")) for name in STANDARD_DOWNLOAD_FIELDS) + "\n")
                with self.assertRaises(DownloadError) as ctx:
                    read_download_manifest(self.dir)
                self.assertIn("第 3 行", str(ctx.exception))

        url_cases = [
            "ftp://example.org/a", "file:///C:/secret.txt", "example.org/a", "http:///a", "https://",
            "http://exa mple.org/a", "javascript:alert(1)", "http://example.org\\a", "http://example.org/a b",
        ]
        for bad in url_cases:
            with self.subTest(url=bad):
                write_tsv(self.dir / "downloads.tsv", STANDARD_DOWNLOAD_FIELDS, [
                    download_row("raw", "ok.txt", good_url),
                    download_row("raw", "a.txt", bad),
                ])
                with self.assertRaises(DownloadError) as ctx:
                    read_download_manifest(self.dir)
                self.assertIn("第 3 行", str(ctx.exception))

        for bad_size in ["-1", "abc", "1.5", "+2", "1e3", "1 2", "0x10"]:
            with self.subTest(size=bad_size):
                write_tsv(self.dir / "downloads.tsv", STANDARD_DOWNLOAD_FIELDS, [
                    download_row("raw", "a.txt", good_url, size=bad_size),
                ])
                with self.assertRaises(DownloadError) as ctx:
                    read_download_manifest(self.dir)
                self.assertIn("第 2 行", str(ctx.exception))

        for bad_sha in ["abc", "a" * 63, "a" * 65, "g" * 64, "z" + "0" * 63, "0" * 63 + " "]:
            with self.subTest(sha=bad_sha):
                write_tsv(self.dir / "downloads.tsv", STANDARD_DOWNLOAD_FIELDS, [
                    download_row("raw", "a.txt", good_url, sha=bad_sha),
                ])
                with self.assertRaises(DownloadError) as ctx:
                    read_download_manifest(self.dir)
                self.assertIn("第 2 行", str(ctx.exception))

        for empty_field in ["component_id", "path", "url"]:
            with self.subTest(empty=empty_field):
                row = download_row("raw", "a.txt", good_url)
                row[empty_field] = ""
                write_tsv(self.dir / "downloads.tsv", STANDARD_DOWNLOAD_FIELDS, [row])
                with self.assertRaises(DownloadError) as ctx:
                    read_download_manifest(self.dir)
                self.assertIn("第 2 行", str(ctx.exception))

    def test_duplicate_component_path_rejected_and_other_rows_report_line(self):
        rows = [
            download_row("raw", "data/a.txt", "https://example.org/1"),
            download_row("processed", "data/a.txt", "https://example.org/2"),
            download_row("raw", "data/a.txt", "https://example.org/3"),
        ]
        write_tsv(self.dir / "downloads.tsv", STANDARD_DOWNLOAD_FIELDS, rows)
        with self.assertRaises(DownloadError) as ctx:
            read_download_manifest(self.dir)
        self.assertIn("第 4 行", str(ctx.exception))
        self.assertIn("重复", str(ctx.exception))

    def test_malformed_files_and_headers_rejected(self):
        (self.dir / "downloads.tsv").write_text("", encoding="utf-8")
        with self.assertRaises(DownloadError):
            read_download_manifest(self.dir)

        write_tsv(self.dir / "downloads.tsv", ["component_id", "path"], [])
        with self.assertRaises(DownloadError) as ctx:
            read_download_manifest(self.dir)
        self.assertIn("url", str(ctx.exception))

        write_tsv(self.dir / "downloads.tsv", ["component_id", "path", "path", "url"], [])
        with self.assertRaises(DownloadError):
            read_download_manifest(self.dir)

        (self.dir / "downloads.tsv").write_text(
            "component_id\tpath\turl\nraw\ta.txt\thttps://example.org/a\textra\n", encoding="utf-8"
        )
        with self.assertRaises(DownloadError) as ctx:
            read_download_manifest(self.dir)
        self.assertIn("第 2 行", str(ctx.exception))

    def test_group_downloads_preserves_order_and_returns_copies(self):
        rows = [
            {"component_id": "b", "path": "1", "url": "https://e/1", "size_bytes": 1, "sha256": None},
            {"component_id": "a", "path": "2", "url": "https://e/2", "size_bytes": None, "sha256": None},
            {"component_id": "b", "path": "3", "url": "https://e/3", "size_bytes": 3, "sha256": None},
        ]
        groups = group_downloads(rows)
        self.assertEqual(list(groups.keys()), ["b", "a"])
        self.assertEqual([r["path"] for r in groups["b"]], ["1", "3"])
        self.assertEqual([r["path"] for r in groups["a"]], ["2"])
        groups["b"][0]["path"] = "changed"
        self.assertEqual(rows[0]["path"], "1")


# ---------------------------------------------------------------------------
# Proxy resolution tests
# ---------------------------------------------------------------------------


class ResolveProxyTest(unittest.TestCase):
    def test_direct_when_nothing_configured(self):
        info = resolve_proxy({}, getproxies_fn=lambda: {})
        self.assertEqual(info["mode"], "none")
        self.assertEqual(info["source"], "direct")
        self.assertEqual(info["proxies"], {})
        self.assertIn("直连", info["label"])

    def test_omicsds_proxy_override_none_direct_off_and_auto(self):
        env_http_only = {"HTTP_PROXY": "http://127.0.0.1:1111"}
        for value in ["none", "direct", "off", "NONE"]:
            with self.subTest(override=value):
                info = resolve_proxy({"OMICSDS_PROXY": value, **env_http_only})
                self.assertEqual(info["mode"], "none")
                self.assertEqual(info["source"], "OMICSDS_PROXY")
                self.assertEqual(info["proxies"], {})
                self.assertIn("直连", info["label"])

        for value in ["auto", "", "AUTO"]:
            with self.subTest(override=value):
                info = resolve_proxy({"OMICSDS_PROXY": value, **env_http_only}, getproxies_fn=lambda: {})
                self.assertEqual(info["mode"], "auto")
                self.assertEqual(info["proxies"], {"http": "http://127.0.0.1:1111"})
                self.assertEqual(info["source"], "env:HTTP_PROXY")

    def test_environment_case_insensitive_protocol_priority_and_all_fallback(self):
        info = resolve_proxy({
            "http_proxy": "http://127.0.0.1:1001",
            "HTTPS_PROXY": "http://127.0.0.1:1002",
            "ALL_PROXY": "http://127.0.0.1:1003",
        })
        self.assertEqual(info["mode"], "auto")
        self.assertEqual(info["proxies"], {
            "http": "http://127.0.0.1:1001",
            "https": "http://127.0.0.1:1002",
        })
        self.assertEqual(info["source"], "env:http_proxy,HTTPS_PROXY")

        info = resolve_proxy({"ALL_PROXY": "127.0.0.1:1003"})
        self.assertEqual(info["proxies"], {
            "http": "http://127.0.0.1:1003",
            "https": "http://127.0.0.1:1003",
        })
        self.assertEqual(info["source"], "env:ALL_PROXY")

        info = resolve_proxy({"HTTP_PROXY": "http://127.0.0.1:1001"})
        self.assertEqual(info["proxies"], {"http": "http://127.0.0.1:1001"})

        info = resolve_proxy({"https_proxy": "http://127.0.0.1:1002"})
        self.assertEqual(info["proxies"], {"https": "http://127.0.0.1:1002"})
        self.assertEqual(info["source"], "env:https_proxy")

    def test_no_proxy_is_not_consumed_and_env_beats_getproxies(self):
        called = []
        info = resolve_proxy(
            {"HTTP_PROXY": "http://127.0.0.1:1001", "NO_PROXY": "localhost,127.0.0.1"},
            getproxies_fn=lambda: called.append(True) or {"https": "http://127.0.0.1:9999"},
        )
        self.assertEqual(called, [])
        self.assertEqual(info["proxies"], {"http": "http://127.0.0.1:1001"})
        self.assertNotIn("no", info["proxies"])
        self.assertNotIn("no_proxy", info["proxies"])
        for key in ("mode", "source", "label", "proxies"):
            self.assertIn(key, info)

    def test_explicit_proxy_and_label_redaction(self):
        secret = "s3cret-pass"
        info = resolve_proxy({"OMICSDS_PROXY": f"http://alice:{secret}@127.0.0.1:8888"})
        self.assertEqual(info["mode"], "explicit")
        self.assertEqual(info["source"], "OMICSDS_PROXY")
        self.assertEqual(info["proxies"], {
            "http": f"http://alice:{secret}@127.0.0.1:8888",
            "https": f"http://alice:{secret}@127.0.0.1:8888",
        })
        self.assertNotIn("alice", info["label"])
        self.assertNotIn(secret, info["label"])
        self.assertIn("127.0.0.1:8888", info["label"])
        self.assertIn("显式代理", info["label"])

    def test_explicit_proxy_rejects_invalid_values_without_echoing_credentials(self):
        for bad in ["ftp://user:secret@127.0.0.1:8888", "127.0.0.1:8888", "http://", "http://user:secret@127.0.0.1:70000"]:
            with self.subTest(value=bad):
                with self.assertRaises(DownloadError) as ctx:
                    resolve_proxy({"OMICSDS_PROXY": bad})
                self.assertNotIn("secret", str(ctx.exception))

    def test_socks_proxy_requires_actionable_pysocks_message(self):
        with mock.patch("omicsds.downloads._socks_available", return_value=False):
            with self.assertRaises(DownloadError) as ctx:
                resolve_proxy({"OMICSDS_PROXY": "socks5://user:pw123@127.0.0.1:1080"})
            message = str(ctx.exception)
            self.assertIn("PySocks", message)
            self.assertIn("pip install PySocks", message)
            self.assertNotIn("pw123", message)
            with self.assertRaises(DownloadError):
                resolve_proxy({"ALL_PROXY": "socks4://127.0.0.1:1080"})
        with mock.patch("omicsds.downloads._socks_available", return_value=True):
            info = resolve_proxy({"OMICSDS_PROXY": "socks5h://bob:pw123@127.0.0.1:1080"})
            self.assertEqual(info["mode"], "explicit")
            self.assertIn("socks5h://127.0.0.1:1080", info["label"])
            self.assertNotIn("bob", info["label"])
            self.assertNotIn("pw123", info["label"])
            self.assertEqual(info["proxies"]["https"], "socks5h://bob:pw123@127.0.0.1:1080")

    def test_getproxies_fallback_is_injected_and_not_cached(self):
        info = resolve_proxy({}, getproxies_fn=lambda: {"https": "http://127.0.0.1:9443"})
        self.assertEqual(info["mode"], "auto")
        self.assertEqual(info["source"], "getproxies()")
        self.assertEqual(info["proxies"], {"https": "http://127.0.0.1:9443"})
        info2 = resolve_proxy({}, getproxies_fn=lambda: {"http": "http://127.0.0.1:9000"})
        self.assertEqual(info2["proxies"], {"http": "http://127.0.0.1:9000"})
        info3 = resolve_proxy({"OMICSDS_PROXY": "http://127.0.0.1:9001"})
        self.assertEqual(info3["mode"], "explicit")
        info4 = resolve_proxy({"OMICSDS_PROXY": "none"})
        self.assertEqual(info4["mode"], "none")

    def test_pac_only_treated_as_direct_without_reading_pac(self):
        with mock.patch("urllib.request.urlopen", side_effect=AssertionError("PAC must not be fetched")):
            info = resolve_proxy({}, getproxies_fn=lambda: {"auto": "http://pac.invalid/proxy.pac"})
        self.assertEqual(info["mode"], "none")
        self.assertEqual(info["proxies"], {})
        self.assertIn("pac", info["source"])
        self.assertIn("PAC", info["label"])
        info = resolve_proxy({}, getproxies_fn=lambda: {"auto": "http://pac.invalid/x.pac", "no": "localhost"})
        self.assertEqual(info["mode"], "none")
        self.assertEqual(info["source"], "getproxies-pac-only")
        info = resolve_proxy({}, getproxies_fn=lambda: {"no": "localhost"})
        self.assertEqual(info["source"], "direct")

    def test_explicit_environ_map_does_not_call_real_getproxies_unless_injected(self):
        with mock.patch("urllib.request.getproxies", side_effect=AssertionError("real getproxies must not run")):
            info = resolve_proxy({})
        self.assertEqual(info["mode"], "none")
        self.assertEqual(info["source"], "direct")

    def test_default_environ_none_uses_patched_urllib_getproxies(self):
        with clean_proxy_env():
            with mock.patch("urllib.request.getproxies", return_value={"http": "http://127.0.0.1:7777"}):
                info = resolve_proxy()
        self.assertEqual(info["mode"], "auto")
        self.assertEqual(info["source"], "getproxies()")
        self.assertEqual(info["proxies"], {"http": "http://127.0.0.1:7777"})

        with clean_proxy_env(HTTP_PROXY="http://127.0.0.1:8888"):
            with mock.patch("urllib.request.getproxies", return_value={"http": "http://127.0.0.1:7777"}):
                info = resolve_proxy()
        self.assertEqual(info["proxies"], {"http": "http://127.0.0.1:8888"})
        self.assertEqual(info["source"], "env:HTTP_PROXY")


# ---------------------------------------------------------------------------
# Download job tests
# ---------------------------------------------------------------------------


class DownloadJobSuccessTest(_DownloadJobTestBase):
    def test_success_multi_component_bundles_manifests_metadata_readme_and_job(self):
        payload_a1 = bytes(range(256)) * 600  # 153600 bytes
        payload_a2 = b"second-file-content\n" * 700
        payload_b = b"processed-matrix\n" * 900
        routes = {"/a1.fastq": payload_a1, "/sub/a2.fastq": payload_a2, "/matrix.tsv": payload_b}
        state = _FileServerState(routes)
        with _HttpTestServer(_FileHandler, state) as srv, offline_proxy_env():
            base = f"http://127.0.0.1:{srv.port}"
            header = STANDARD_COMPONENT_FIELDS + ["custom_note"]
            comps = [
                component("raw", custom_note="keep-raw-note"),
                component("processed", custom_note="keep-processed-note"),
                component("extra", custom_note="keep-extra-note"),
            ]
            downloads = [
                download_row("raw", "fastq/run1/a.fastq", base + "/a1.fastq", len(payload_a1), sha(payload_a1).upper()),
                download_row("raw", "fastq/run1/sub/a2.fastq", base + "/sub/a2.fastq"),
                download_row("processed", "counts/matrix.tsv", base + "/matrix.tsv", len(payload_b), sha(payload_b)),
            ]
            assets = [
                {"asset_id": "SYN-ASSET-1", "description": "Synthetic reusable asset", "status": "validated"},
                {"asset_id": "SYN-ASSET-2", "description": "Another asset", "status": "draft"},
            ]
            ds_dir = make_dataset(
                self.lib, components=comps, component_header=header, downloads=downloads, assets=assets,
                dataset_extra={"title": "Preserved original title", "source": "UnitTestSource"},
            )
            job = run_download_job(self.lib, "SYN-DL", ["raw", "processed"], home=self.home)

            # ---- job document ----
            self.assertEqual(job["schema"], "omics-download-job/v1")
            job_id = job["id"]
            self.assertRegex(job_id, r"^dl-\d{8}-\d{6}-[0-9a-f]{8}$")
            job_path = local_data_dir(self.home) / "download-jobs" / f"{job_id}.json"
            self.assertTrue(job_path.is_file())
            disk_job = read_json(job_path)
            self.assertEqual(disk_job, job)
            self.assertEqual(job["job_file"], str(job_path))
            self.assertEqual(job["library_id"], "LIB-TEST")
            self.assertEqual(job["library_root"], str(self.lib.resolve()))
            self.assertEqual(job["dataset_id"], "SYN-DL")
            self.assertEqual(job["component_ids"], ["raw", "processed"])
            self.assertEqual(job["status"], "done")
            self.assertTrue(job["created_at"] and job["started_at"] and job["updated_at"] and job["finished_at"])
            self.assertIsNone(job["error"])
            self.assertFalse(job["resumable"])
            self.assertIsNotNone(job["result"])
            self.assertEqual(job["proxy"]["mode"], "none")
            self.assertEqual(job["proxy"]["source"], "direct")
            self.assertNotIn("proxies", job["proxy"])
            total_bytes = len(payload_a1) + len(payload_a2) + len(payload_b)
            self.assertEqual(job["progress"]["files_total"], 3)
            self.assertEqual(job["progress"]["files_done"], 3)
            self.assertEqual(job["progress"]["bytes_total"], total_bytes)
            self.assertEqual(job["progress"]["bytes_done"], total_bytes)
            self.assertIsNone(job["progress"]["current_file"])
            self.assertEqual(job["progress"]["current_bytes"], 0)
            self.assertEqual(job["progress"]["percent"], 100.0)

            # ---- result summary ----
            result = job["result"]
            self.assertEqual(result["dataset_id"], "SYN-DL")
            self.assertEqual(result["component_ids"], ["raw", "processed"])
            self.assertEqual(result["bytes"], total_bytes)
            self.assertEqual(set(result["bundle_ids"]), {"raw", "processed"})
            self.assertEqual(set(result["local_dirs"]), {"raw", "processed"})
            raw_bundle = result["bundle_ids"]["raw"]
            proc_bundle = result["bundle_ids"]["processed"]
            self.assertRegex(raw_bundle, r"^dl-[0-9a-f]{8}$")
            self.assertRegex(proc_bundle, r"^dl-[0-9a-f]{8}$")
            self.assertNotEqual(raw_bundle, proc_bundle)
            self.assertEqual(result["local_dirs"], {"raw": "fastq/run1", "processed": "counts"})
            self.assertEqual(len(result["files"]), 3)
            by_path = {(f["component_id"], f["path"]): f for f in result["files"]}
            self.assertEqual(by_path[("raw", "fastq/run1/a.fastq")]["sha256"], sha(payload_a1))
            self.assertEqual(by_path[("raw", "fastq/run1/sub/a2.fastq")]["size_bytes"], len(payload_a2))
            self.assertEqual(by_path[("raw", "fastq/run1/sub/a2.fastq")]["sha256"], sha(payload_a2))
            self.assertEqual(by_path[("processed", "counts/matrix.tsv")]["sha256"], sha(payload_b))

            # ---- bundles on disk ----
            bundles_dir = ds_dir / "bundles"
            self.assertEqual(sorted(p.name for p in bundles_dir.iterdir()), sorted([raw_bundle, proc_bundle]))
            raw_dir = bundles_dir / raw_bundle
            proc_dir = bundles_dir / proc_bundle
            self.assertEqual((raw_dir / "files" / "fastq" / "run1" / "a.fastq").read_bytes(), payload_a1)
            self.assertEqual((raw_dir / "files" / "fastq" / "run1" / "sub" / "a2.fastq").read_bytes(), payload_a2)
            self.assertEqual((proc_dir / "files" / "counts" / "matrix.tsv").read_bytes(), payload_b)
            raw_yaml = load_yaml(raw_dir / "bundle.yaml")
            self.assertEqual(raw_yaml["schema"], "omics-bundle/v1")
            self.assertEqual(raw_yaml["id"], raw_bundle)
            self.assertEqual(raw_yaml["dataset_id"], "SYN-DL")
            self.assertEqual(raw_yaml["source"], "downloads.tsv")
            self.assertEqual(raw_yaml["component_id"], "raw")
            self.assertEqual(raw_yaml["files_count"], 2)
            self.assertEqual(raw_yaml["size_bytes"], len(payload_a1) + len(payload_a2))
            self.assertEqual(raw_yaml["job_id"], job_id)
            self.assertTrue(raw_yaml["acquired_at"])
            self.assertTrue(raw_yaml["note"])
            proc_yaml = load_yaml(proc_dir / "bundle.yaml")
            self.assertEqual(proc_yaml["files_count"], 1)
            self.assertEqual(proc_yaml["size_bytes"], len(payload_b))
            with open(raw_dir / "manifest.tsv", "r", encoding="utf-8", newline="") as fh:
                raw_manifest = list(csv.DictReader(fh, delimiter="\t"))
            self.assertEqual(list(raw_manifest[0].keys()), ["path", "size_bytes", "sha256"])
            self.assertEqual([r["path"] for r in raw_manifest], ["fastq/run1/a.fastq", "fastq/run1/sub/a2.fastq"])
            self.assertEqual(raw_manifest[0]["size_bytes"], str(len(payload_a1)))
            self.assertEqual(raw_manifest[0]["sha256"], sha(payload_a1))
            self.assertEqual(raw_manifest[1]["size_bytes"], str(len(payload_a2)))
            self.assertEqual(raw_manifest[1]["sha256"], sha(payload_a2))

            # ---- components.tsv updated, unknown columns/order preserved ----
            with open(ds_dir / "components.tsv", "r", encoding="utf-8", newline="") as fh:
                raw_rows = list(csv.reader(fh, delimiter="\t"))
            self.assertEqual(raw_rows[0], header)
            updated = {r[0]: dict(zip(header, r)) for r in raw_rows[1:]}
            raw_rec = updated["raw"]
            self.assertEqual(raw_rec["local_status"], "downloaded")
            self.assertEqual(raw_rec["bundle_id"], raw_bundle)
            self.assertEqual(raw_rec["local_dir"], "fastq/run1")
            raw_bytes = len(payload_a1) + len(payload_a2)
            self.assertEqual(raw_rec["local_size_gib"], str(round(raw_bytes / 1024**3, 6)))
            self.assertEqual(raw_rec["custom_note"], "keep-raw-note")
            self.assertEqual(raw_rec["name"], "Raw component")
            self.assertEqual(raw_rec["purpose"], "Purpose for raw")
            self.assertEqual(updated["processed"]["local_status"], "downloaded")
            self.assertEqual(updated["processed"]["bundle_id"], proc_bundle)
            self.assertEqual(updated["processed"]["local_dir"], "counts")
            self.assertEqual(updated["processed"]["local_size_gib"], str(round(len(payload_b) / 1024**3, 6)))
            self.assertEqual(updated["processed"]["custom_note"], "keep-processed-note")
            extra_rec = updated["extra"]
            self.assertEqual(extra_rec["local_status"], "not_downloaded")
            self.assertEqual(extra_rec["bundle_id"], "")
            self.assertEqual(extra_rec["local_dir"], "")
            self.assertEqual(extra_rec["local_size_gib"], "")
            self.assertEqual(extra_rec["custom_note"], "keep-extra-note")

            # ---- dataset.yaml recomputed ----
            dataset_doc = load_yaml(ds_dir / "dataset.yaml")
            self.assertEqual(dataset_doc["schema"], "omics-dataset/v1")
            self.assertEqual(dataset_doc["id"], "SYN-DL")
            self.assertEqual(dataset_doc["title"], "Preserved original title")
            self.assertEqual(dataset_doc["source"], "UnitTestSource")
            self.assertEqual(dataset_doc["local_state"], "partial")
            expected_gib = round(
                float(raw_rec["local_size_gib"]) + float(updated["processed"]["local_size_gib"]), 4
            )
            self.assertEqual(dataset_doc["size_gib"], expected_gib)
            self.assertTrue(dataset_doc["updated_at"])

            # ---- README regenerated and existing asset section preserved ----
            readme = (ds_dir / "README.md").read_text(encoding="utf-8")
            self.assertIn("本地状态：partial", readme)
            self.assertIn("## 可复用资产", readme)
            self.assertIn("| SYN-ASSET-1 | Synthetic reusable asset | validated |", readme)
            self.assertIn("| SYN-ASSET-2 | Another asset | draft |", readme)
            self.assertIn("| Raw component |", readme)

            # ---- staging cleaned ----
            self.assertFalse((self.lib / "staging" / "downloads" / job_id).exists())

            # ---- request headers ----
            self.assertEqual(len(state.requests), 3)
            for req in state.requests:
                self.assertEqual(req["headers"].get("accept-encoding"), "identity")
                self.assertEqual(req["headers"].get("user-agent"), USER_AGENT)
                self.assertNotIn("range", req["headers"])
            self.assertEqual([code for _path, code in state.responses], [200, 200, 200])

    def test_single_component_single_file_local_dir_empty_for_root_file_and_unregistered_library(self):
        payload = b"root-level-file"
        state = _FileServerState({"/root.bin": payload})
        with _HttpTestServer(_FileHandler, state) as srv, offline_proxy_env():
            ds_dir = make_dataset(
                self.lib, dataset_id="SYN-OWN", origin="own", marker=False,
                components=[component("raw")],
                downloads=[download_row("raw", "root.bin", f"http://127.0.0.1:{srv.port}/root.bin", len(payload), sha(payload))],
            )
            job_file = self.root / "jobs" / "own-job.json"
            job = run_download_job(
                self.lib, "SYN-OWN", ["raw"], home=self.home, job_file=job_file
            )
            self.assertTrue(job_file.is_file())
            self.assertEqual(job["library_id"], "")
            self.assertEqual(job["status"], "done")
            self.assertEqual(job["result"]["local_dirs"], {"raw": ""})
            bundle_id = job["result"]["bundle_ids"]["raw"]
            self.assertTrue((ds_dir / "bundles" / bundle_id / "files" / "root.bin").is_file())
            dataset_doc = load_yaml(ds_dir / "dataset.yaml")
            self.assertEqual(dataset_doc["local_state"], "downloaded")
            with open(ds_dir / "components.tsv", "r", encoding="utf-8", newline="") as fh:
                rows = list(csv.DictReader(fh, delimiter="\t"))
            self.assertEqual(rows[0]["local_dir"], "")
            self.assertEqual(rows[0]["local_status"], "downloaded")
            self.assertEqual(rows[0]["local_size_gib"], str(round(len(payload) / 1024**3, 6)))

    def test_progress_written_while_running_and_after_each_file(self):
        payloads = {"/one.bin": b"one" * 5000, "/two.bin": b"two" * 7000}
        state = _FileServerState(payloads)
        snapshots: dict[str, dict] = {}
        job_file = self.root / "jobs" / "progress-job.json"
        ds_dir = make_dataset(
            self.lib,
            components=[component("raw")],
            downloads=[
                download_row("raw", "one.bin", "http://placeholder/one.bin"),
                download_row("raw", "two.bin", "http://placeholder/two.bin"),
            ],
        )
        with _HttpTestServer(_FileHandler, state) as srv, offline_proxy_env():
            # URLs are patched in the manifest once the server port is known.
            write_tsv(ds_dir / "downloads.tsv", STANDARD_DOWNLOAD_FIELDS, [
                download_row("raw", "one.bin", f"http://127.0.0.1:{srv.port}/one.bin", len(payloads["/one.bin"]), sha(payloads["/one.bin"])),
                download_row("raw", "two.bin", f"http://127.0.0.1:{srv.port}/two.bin", len(payloads["/two.bin"]), sha(payloads["/two.bin"])),
            ])

            def on_request(path: str, headers: dict) -> None:
                if path == "/two.bin":
                    snapshots["second_request"] = read_json(job_file)

            state.on_request = on_request
            job = run_download_job(self.lib, "SYN-DL", ["raw"], home=self.home, job_file=job_file)
        snap = snapshots["second_request"]
        self.assertEqual(snap["status"], "running")
        self.assertEqual(snap["error"], None)
        self.assertIsNone(snap["result"])
        self.assertEqual(snap["progress"]["files_total"], 2)
        self.assertEqual(snap["progress"]["files_done"], 1)
        self.assertEqual(snap["progress"]["bytes_done"], len(payloads["/one.bin"]))
        self.assertEqual(
            snap["progress"]["percent"],
            round(len(payloads["/one.bin"]) / sum(len(v) for v in payloads.values()) * 100.0, 2),
        )
        self.assertEqual(job["status"], "done")
        self.assertEqual(job["progress"]["files_done"], 2)
        self.assertEqual(job["progress"]["percent"], 100.0)
        self.assertEqual(job["id"], snap["id"])
        self.assertEqual(job["created_at"], snap["created_at"])

    def test_opener_factory_is_invoked_with_proxy_info_and_used(self):
        payload = b"via-factory"
        state = _FileServerState({"/factory.bin": payload})
        with _HttpTestServer(_FileHandler, state) as srv, offline_proxy_env():
            calls = []

            def factory(info: dict):
                calls.append(info)
                return __import__("urllib.request", fromlist=["build_opener"]).build_opener(
                    __import__("urllib.request", fromlist=["ProxyHandler"]).ProxyHandler(info["proxies"])
                )

            make_dataset(
                self.lib,
                components=[component("raw")],
                downloads=[download_row("raw", "factory.bin", f"http://127.0.0.1:{srv.port}/factory.bin", len(payload), sha(payload))],
            )
            job = run_download_job(self.lib, "SYN-DL", ["raw"], home=self.home, opener_factory=factory)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["mode"], "none")
        self.assertEqual(calls[0]["source"], "direct")
        self.assertEqual(calls[0]["proxies"], {})
        self.assertIn("label", calls[0])
        self.assertEqual(job["status"], "done")
        self.assertEqual(len(state.requests), 1)


class DownloadJobResumeTest(_DownloadJobTestBase):
    def test_interrupted_download_resumes_automatically_with_range_206(self):
        payload = bytes((i * 31 + 7) % 256 for i in range(180_000))
        state = _FileServerState({"/big.bin": payload})
        state.interrupt["/big.bin"] = 70_000
        job_file = self.root / "jobs" / "resume-job.json"
        with _HttpTestServer(_FileHandler, state) as srv, offline_proxy_env():
            ds_dir = make_dataset(
                self.lib,
                components=[component("raw")],
                downloads=[download_row(
                    "raw", "big/data.bin", f"http://127.0.0.1:{srv.port}/big.bin", len(payload), sha(payload)
                )],
            )
            with mock.patch("omicsds.downloads.time.sleep"):
                job = run_download_job(self.lib, "SYN-DL", ["raw"], home=self.home, job_file=job_file)
            self.assertEqual(job["status"], "done")
            self.assertIsNone(job["error"])
            self.assertFalse(job["resumable"])
            self.assertEqual(job["progress"]["files_done"], 1)
            self.assertEqual(job["progress"]["bytes_done"], len(payload))
            self.assertEqual(job["progress"]["percent"], 100.0)
            self.assertEqual(read_json(job_file), job)
            self.assertEqual(len(state.requests), 2)
            self.assertNotIn("range", state.requests[0]["headers"])
            range_header = state.requests[1]["headers"].get("range")
            self.assertRegex(range_header or "", r"^bytes=\d+-$")
            partial_size = int(range_header.split("=")[1].rstrip("-"))
            self.assertGreater(partial_size, 0)
            self.assertLess(partial_size, len(payload))
            self.assertEqual([code for _p, code in state.responses], [200, 206])
            bundle_id = job["result"]["bundle_ids"]["raw"]
            stored = ds_dir / "bundles" / bundle_id / "files" / "big" / "data.bin"
            self.assertEqual(stored.read_bytes(), payload)
            with open(ds_dir / "bundles" / bundle_id / "manifest.tsv", "r", encoding="utf-8", newline="") as fh:
                manifest = list(csv.DictReader(fh, delimiter="\t"))
            self.assertEqual(manifest[0]["size_bytes"], str(len(payload)))
            self.assertEqual(manifest[0]["sha256"], sha(payload))
            self.assertFalse((self.lib / "staging" / "downloads" / job["id"]).exists())

    def test_repeated_drops_that_keep_advancing_do_not_exhaust_retry_budget(self):
        payload = bytes((i * 17 + 3) % 256 for i in range(200_000))
        state = _FileServerState({"/flaky.bin": payload})
        state.interrupt_sequence["/flaky.bin"] = [15_000] * 6
        job_file = self.root / "jobs" / "flaky-progress-job.json"
        with _HttpTestServer(_FileHandler, state) as srv, offline_proxy_env():
            ds_dir = make_dataset(
                self.lib,
                components=[component("raw")],
                downloads=[download_row(
                    "raw", "flaky/data.bin", f"http://127.0.0.1:{srv.port}/flaky.bin", len(payload), sha(payload)
                )],
            )
            with mock.patch("omicsds.downloads.time.sleep") as sleep:
                job = run_download_job(self.lib, "SYN-DL", ["raw"], home=self.home, job_file=job_file)
            self.assertEqual(job["status"], "done")
            self.assertEqual(len(state.requests), 7)
            self.assertNotIn("range", state.requests[0]["headers"])
            for index in range(1, 7):
                self.assertEqual(state.requests[index]["headers"].get("range"), f"bytes={index * 15_000}-")
            # Every interruption made progress, so the backoff stayed at the
            # base delay and the retry budget kept resetting.
            self.assertEqual(sleep.call_args_list, [mock.call(2.0)] * 6)
            bundle_id = job["result"]["bundle_ids"]["raw"]
            stored = ds_dir / "bundles" / bundle_id / "files" / "flaky" / "data.bin"
            self.assertEqual(stored.read_bytes(), payload)
            self.assertEqual(job["result"]["files"][0]["sha256"], sha(payload))

    def test_resumable_failure_without_progress_stops_after_five_retries(self):
        payload = b"no-progress-payload" * 50
        state = _FileServerState({"/data.bin": payload})
        job_file = self.root / "jobs" / "no-progress-job.json"
        with _HttpTestServer(_FileHandler, state) as srv, offline_proxy_env():
            make_dataset(
                self.lib,
                components=[component("raw")],
                downloads=[download_row(
                    "raw", "data.bin", f"http://127.0.0.1:{srv.port}/data.bin", len(payload), sha(payload)
                )],
            )
            simulated = DownloadError("模拟持续网络中断")
            simulated.resumable = True
            with mock.patch("omicsds.downloads._fetch_one", side_effect=simulated) as fetch, mock.patch(
                "omicsds.downloads.time.sleep"
            ) as sleep:
                with self.assertRaises(DownloadError):
                    run_download_job(self.lib, "SYN-DL", ["raw"], home=self.home, job_file=job_file)
            # One initial attempt plus five retries; only the five retries wait.
            self.assertEqual(fetch.call_count, 6)
            self.assertEqual(
                sleep.call_args_list,
                [mock.call(2.0), mock.call(4.0), mock.call(8.0), mock.call(16.0), mock.call(30.0)],
            )
        job = read_json(job_file)
        self.assertEqual(job["status"], "failed")
        self.assertIn("模拟持续网络中断", job["error"])

    def test_server_ignoring_range_restarts_from_scratch_without_corruption(self):
        payload = bytes(range(256)) * 700  # 179200 bytes
        state = _FileServerState({"/data.bin": payload})
        state.interrupt["/data.bin"] = 40_000
        state.support_range = False
        job_file = self.root / "jobs" / "ignore-range-job.json"
        with _HttpTestServer(_FileHandler, state) as srv, offline_proxy_env():
            ds_dir = make_dataset(
                self.lib,
                components=[component("raw")],
                downloads=[download_row(
                    "raw", "data.bin", f"http://127.0.0.1:{srv.port}/data.bin", len(payload), sha(payload)
                )],
            )
            job = run_download_job(self.lib, "SYN-DL", ["raw"], home=self.home, job_file=job_file)
            self.assertEqual(job["status"], "done")
            self.assertEqual(len(state.requests), 2)
            self.assertNotIn("range", state.requests[0]["headers"])
            self.assertEqual(state.requests[1]["headers"].get("range"), "bytes=40000-")
            self.assertEqual([code for _p, code in state.responses], [200, 200])
            bundle_id = job["result"]["bundle_ids"]["raw"]
            stored = ds_dir / "bundles" / bundle_id / "files" / "data.bin"
            self.assertEqual(stored.read_bytes(), payload)
            self.assertEqual(job["result"]["files"][0]["sha256"], sha(payload))
            self.assertFalse((self.lib / "staging" / "downloads" / job["id"]).exists())

    def test_416_with_complete_partial_promotes_and_verifies(self):
        payload = b"complete-partial-payload-" * 2500
        state = _FileServerState({"/data.bin": payload})
        job_id = "dl-416-complete"
        job_file = self.root / "jobs" / "416-complete.json"
        with _HttpTestServer(_FileHandler, state) as srv, offline_proxy_env():
            ds_dir = make_dataset(
                self.lib,
                components=[component("raw")],
                downloads=[download_row(
                    "raw", "data.bin", f"http://127.0.0.1:{srv.port}/data.bin", len(payload), sha(payload)
                )],
            )
            target = (
                self.lib / "staging" / "downloads" / job_id / "files"
                / _staging_component_key(0, "raw") / "data.bin"
            )
            part = target.with_name(target.name + ".part")
            part.parent.mkdir(parents=True, exist_ok=True)
            part.write_bytes(payload)
            job = run_download_job(
                self.lib, "SYN-DL", ["raw"], home=self.home, job_id=job_id, job_file=job_file
            )
            self.assertEqual(job["status"], "done")
            self.assertEqual(len(state.requests), 1)
            self.assertEqual(state.requests[0]["headers"].get("range"), f"bytes={len(payload)}-")
            self.assertEqual([code for _p, code in state.responses], [416])
            bundle_id = job["result"]["bundle_ids"]["raw"]
            stored = ds_dir / "bundles" / bundle_id / "files" / "data.bin"
            self.assertEqual(stored.read_bytes(), payload)
            self.assertFalse(part.exists())
            self.assertFalse((self.lib / "staging" / "downloads" / job_id).exists())

    def test_416_with_mismatched_partial_discards_it_and_retries_fresh(self):
        payload = b"actual-small-resource" * 3000
        state = _FileServerState({"/data.bin": payload})
        job_id = "dl-416-mismatch"
        job_file = self.root / "jobs" / "416-mismatch.json"
        with _HttpTestServer(_FileHandler, state) as srv, offline_proxy_env():
            ds_dir = make_dataset(
                self.lib,
                components=[component("raw")],
                downloads=[download_row("raw", "data.bin", f"http://127.0.0.1:{srv.port}/data.bin")],
            )
            target = (
                self.lib / "staging" / "downloads" / job_id / "files"
                / _staging_component_key(0, "raw") / "data.bin"
            )
            part = target.with_name(target.name + ".part")
            part.parent.mkdir(parents=True, exist_ok=True)
            part.write_bytes(b"\x00" * (len(payload) + 5000))  # larger than the served resource
            job = run_download_job(
                self.lib, "SYN-DL", ["raw"], home=self.home, job_id=job_id, job_file=job_file
            )
            self.assertEqual(job["status"], "done")
            self.assertEqual(len(state.requests), 2)
            self.assertEqual(state.requests[0]["headers"].get("range"), f"bytes={len(payload) + 5000}-")
            self.assertNotIn("range", state.requests[1]["headers"])
            self.assertEqual([code for _p, code in state.responses], [416, 200])
            bundle_id = job["result"]["bundle_ids"]["raw"]
            stored = ds_dir / "bundles" / bundle_id / "files" / "data.bin"
            self.assertEqual(stored.read_bytes(), payload)
            self.assertEqual(job["result"]["files"][0]["sha256"], sha(payload))

    def test_206_content_range_start_mismatch_is_rejected_without_appending(self):
        payload = b"payload-for-bad-range" * 300
        state = _FileServerState({"/data.bin": payload})
        state.bad_content_range_start = True
        job_file = self.root / "jobs" / "bad-range.json"
        with _HttpTestServer(_FileHandler, state) as srv, offline_proxy_env():
            ds_dir = make_dataset(
                self.lib,
                components=[component("raw")],
                downloads=[download_row(
                    "raw", "data.bin", f"http://127.0.0.1:{srv.port}/data.bin", len(payload), sha(payload)
                )],
            )
            target = (
                self.lib / "staging" / "downloads" / "dl-bad-range" / "files"
                / _staging_component_key(0, "raw") / "data.bin"
            )
            part = target.with_name(target.name + ".part")
            part.parent.mkdir(parents=True, exist_ok=True)
            part.write_bytes(b"X" * 1000)
            with self.assertRaises(DownloadError) as ctx:
                run_download_job(
                    self.lib, "SYN-DL", ["raw"], home=self.home, job_id="dl-bad-range", job_file=job_file
                )
            self.assertIn("Content-Range", str(ctx.exception))
            job = read_json(job_file)
            self.assertEqual(job["status"], "failed")
            self.assertFalse(job["resumable"])
            self.assertFalse(part.exists(), "mismatched .part must be removed, never appended")
            self.assertFalse((ds_dir / "bundles").exists() and any((ds_dir / "bundles").iterdir()))
            with open(ds_dir / "components.tsv", "r", encoding="utf-8", newline="") as fh:
                components = list(csv.DictReader(fh, delimiter="\t"))
            self.assertEqual(components[0]["local_status"], "not_downloaded")
            self.assertEqual(len(state.requests), 1)
            self.assertEqual(state.requests[0]["headers"].get("range"), "bytes=1000-")

    def test_plugin_style_queued_job_file_is_reused_and_completed(self):
        payload = b"plugin-created-job-payload" * 300
        state = _FileServerState({"/data.bin": payload})
        plugin_id = f"dl-{int(time.time() * 1000)}-a1b2c3d4"
        job_file = self.home / "download-jobs" / f"{plugin_id}.json"
        created = "2026-12-27T16:00:00.000Z"
        with _HttpTestServer(_FileHandler, state) as srv, offline_proxy_env():
            ds_dir = make_dataset(
                self.lib,
                components=[component("raw")],
                downloads=[download_row(
                    "raw", "data.bin", f"http://127.0.0.1:{srv.port}/data.bin", len(payload), sha(payload)
                )],
            )
            # Shape written by the DSH plugin host before it spawns the CLI worker.
            plugin_job = {
                "schema": "omics-download-job/v1",
                "id": plugin_id,
                "library_id": "LIB-TEST",
                "library_root": str(self.lib.resolve()),
                "dataset_id": "SYN-DL",
                "component_ids": ["raw"],
                "status": "queued",
                "created_at": created,
                "started_at": None,
                "updated_at": created,
                "finished_at": None,
                "error": None,
                "resumable": True,
                "proxy": None,
                "progress": {
                    "files_total": 0, "files_done": 0, "bytes_total": None, "bytes_done": 0,
                    "current_file": None, "current_bytes": 0, "current_total": None, "percent": None,
                },
                "result": None,
            }
            job_file.parent.mkdir(parents=True, exist_ok=True)
            job_file.write_text(json.dumps(plugin_job, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

            job = run_download_job(
                self.lib, "SYN-DL", ["raw"], home=self.home, job_id=plugin_id, job_file=job_file
            )
            self.assertEqual(job["id"], plugin_id)
            self.assertEqual(job["created_at"], created)
            self.assertEqual(job["job_file"], str(job_file))
            self.assertEqual(job["status"], "done")
            self.assertEqual(job["dataset_id"], "SYN-DL")
            self.assertEqual(job["component_ids"], ["raw"])
            self.assertEqual(job["library_id"], "LIB-TEST")
            self.assertEqual(job["error"], None)
            self.assertFalse(job["resumable"])
            self.assertEqual(job["progress"]["percent"], 100.0)
            self.assertTrue(job["started_at"])
            self.assertTrue(job["finished_at"])
            self.assertEqual(read_json(job_file), job)
            bundle_id = job["result"]["bundle_ids"]["raw"]
            self.assertEqual((ds_dir / "bundles" / bundle_id / "files" / "data.bin").read_bytes(), payload)
            self.assertFalse((self.lib / "staging" / "downloads" / plugin_id).exists())

    def test_existing_job_mismatch_is_rejected_without_overwriting_job_file(self):
        job_file = self.root / "jobs" / "existing.json"
        payload = b"abc"
        state = _FileServerState({"/a.bin": payload})
        with _HttpTestServer(_FileHandler, state) as srv, offline_proxy_env():
            make_dataset(
                self.lib,
                components=[component("raw"), component("processed")],
                downloads=[download_row("raw", "a.bin", f"http://127.0.0.1:{srv.port}/a.bin")],
            )
            job = run_download_job(
                self.lib, "SYN-DL", ["raw"], home=self.home, job_id="dl-existing", job_file=job_file
            )
            before = job_file.read_bytes()
            with self.assertRaises(DownloadError):
                run_download_job(
                    self.lib, "SYN-DL", ["processed"], home=self.home, job_file=job_file
                )
            self.assertEqual(job_file.read_bytes(), before)
            self.assertEqual(job["status"], "done")


class DownloadJobFailureTest(_DownloadJobTestBase):
    def test_hash_mismatch_after_download_leaves_no_bundle_and_no_metadata_changes(self):
        payload = b"real-content-" * 400
        state = _FileServerState({"/data.bin": payload})
        job_file = self.root / "jobs" / "bad-hash.json"
        with _HttpTestServer(_FileHandler, state) as srv, offline_proxy_env():
            ds_dir = make_dataset(
                self.lib,
                components=[component("raw")],
                downloads=[download_row(
                    "raw", "raw/data.bin", f"http://127.0.0.1:{srv.port}/data.bin", len(payload), sha(b"not-the-content")
                )],
            )
            before = {
                "components": (ds_dir / "components.tsv").read_bytes(),
                "dataset": (ds_dir / "dataset.yaml").read_bytes(),
            }
            with self.assertRaises(DownloadError) as ctx:
                run_download_job(self.lib, "SYN-DL", ["raw"], home=self.home, job_file=job_file)
            self.assertIn("SHA-256", str(ctx.exception))
            job = read_json(job_file)
            self.assertEqual(job["status"], "failed")
            self.assertFalse(job["resumable"])
            self.assertIsNone(job["result"])
            self.assertIn("SHA-256", job["error"])
            self.assertEqual((ds_dir / "components.tsv").read_bytes(), before["components"])
            self.assertEqual((ds_dir / "dataset.yaml").read_bytes(), before["dataset"])
            self.assertFalse((ds_dir / "README.md").exists())
            self.assertFalse((ds_dir / "bundles").exists() and any((ds_dir / "bundles").iterdir()))
            # the invalid staged target is removed
            self.assertEqual(list((self.lib / "staging" / "downloads" / job["id"]).rglob("data.bin")), [])
            self.assertEqual(len(state.requests), 1)

    def test_size_mismatch_after_download_leaves_no_bundle_and_no_metadata_changes(self):
        payload = b"size-check-" * 250
        state = _FileServerState({"/data.bin": payload})
        job_file = self.root / "jobs" / "bad-size.json"
        with _HttpTestServer(_FileHandler, state) as srv, offline_proxy_env():
            ds_dir = make_dataset(
                self.lib,
                components=[component("raw")],
                downloads=[download_row(
                    "raw", "raw/data.bin", f"http://127.0.0.1:{srv.port}/data.bin", len(payload) + 1, None
                )],
            )
            components_before = (ds_dir / "components.tsv").read_bytes()
            dataset_before = (ds_dir / "dataset.yaml").read_bytes()
            with self.assertRaises(DownloadError) as ctx:
                run_download_job(self.lib, "SYN-DL", ["raw"], home=self.home, job_file=job_file)
            self.assertIn("文件大小校验失败", str(ctx.exception))
            job = read_json(job_file)
            self.assertEqual(job["status"], "failed")
            self.assertFalse(job["resumable"])
            self.assertEqual((ds_dir / "components.tsv").read_bytes(), components_before)
            self.assertEqual((ds_dir / "dataset.yaml").read_bytes(), dataset_before)
            self.assertFalse((ds_dir / "bundles").exists() and any((ds_dir / "bundles").iterdir()))

    def test_later_component_or_file_failure_leaves_no_partial_bundle_or_metadata_change(self):
        payload = b"first-file-ok" * 200
        state = _FileServerState({"/ok.bin": payload})  # /missing.bin returns 404
        job_file = self.root / "jobs" / "later-failure.json"
        with _HttpTestServer(_FileHandler, state) as srv, offline_proxy_env():
            base = f"http://127.0.0.1:{srv.port}"
            ds_dir = make_dataset(
                self.lib,
                components=[component("raw"), component("processed")],
                downloads=[
                    download_row("raw", "a.bin", base + "/ok.bin", len(payload), sha(payload)),
                    download_row("processed", "b.bin", base + "/missing.bin"),
                ],
            )
            components_before = (ds_dir / "components.tsv").read_bytes()
            dataset_before = (ds_dir / "dataset.yaml").read_bytes()
            with self.assertRaises(DownloadError) as ctx:
                run_download_job(self.lib, "SYN-DL", ["raw", "processed"], home=self.home, job_file=job_file)
            self.assertIn("HTTP 404", str(ctx.exception))
            job = read_json(job_file)
            self.assertEqual(job["status"], "failed")
            self.assertFalse(job["resumable"])
            self.assertEqual((ds_dir / "components.tsv").read_bytes(), components_before)
            self.assertEqual((ds_dir / "dataset.yaml").read_bytes(), dataset_before)
            self.assertFalse((ds_dir / "README.md").exists())
            bundles_dir = ds_dir / "bundles"
            self.assertFalse(bundles_dir.exists() and any(bundles_dir.iterdir()))
            # first file remains staged (usable by a retry), but no bundle exists
            staging = self.lib / "staging" / "downloads" / job["id"]
            self.assertTrue(list(staging.rglob("a.bin")))
            self.assertEqual(job["progress"]["files_done"], 1)

    def test_metadata_commit_failure_rolls_back_bundles_and_metadata(self):
        payload = b"rollback-check" * 100
        state = _FileServerState({"/data.bin": payload})
        job_file = self.root / "jobs" / "rollback.json"
        with _HttpTestServer(_FileHandler, state) as srv, offline_proxy_env():
            ds_dir = make_dataset(
                self.lib,
                components=[component("raw")],
                downloads=[download_row(
                    "raw", "data.bin", f"http://127.0.0.1:{srv.port}/data.bin", len(payload), sha(payload)
                )],
            )
            components_before = (ds_dir / "components.tsv").read_bytes()
            dataset_before = (ds_dir / "dataset.yaml").read_bytes()
            from omicsds import util as util_module

            def flaky_atomic(path, text, encoding="utf-8"):
                if Path(path).name == "README.md":
                    raise OSError("simulated disk failure while writing README")
                return util_module.atomic_write_text(Path(path), text, encoding=encoding)

            with mock.patch("omicsds.downloads.atomic_write_text", side_effect=flaky_atomic):
                with self.assertRaises(DownloadError):
                    run_download_job(self.lib, "SYN-DL", ["raw"], home=self.home, job_file=job_file)
            job = read_json(job_file)
            self.assertEqual(job["status"], "failed")
            self.assertFalse(job["resumable"])
            self.assertEqual((ds_dir / "components.tsv").read_bytes(), components_before)
            self.assertEqual((ds_dir / "dataset.yaml").read_bytes(), dataset_before)
            self.assertFalse((ds_dir / "README.md").exists())
            bundles_dir = ds_dir / "bundles"
            self.assertFalse(bundles_dir.exists() and any(bundles_dir.iterdir()))

    def test_rejections_no_manifest_unknown_component_missing_entry_and_already_downloaded(self):
        state = _FileServerState({"/a.bin": b"a"})
        with _HttpTestServer(_FileHandler, state) as srv, offline_proxy_env():
            url = f"http://127.0.0.1:{srv.port}/a.bin"

            # 1) no downloads.tsv at all
            ds_dir = make_dataset(self.lib, dataset_id="SYN-NO-MANIFEST", components=[component("raw")])
            job_file = self.root / "jobs" / "no-manifest.json"
            components_before = (ds_dir / "components.tsv").read_bytes()
            with self.assertRaises(DownloadError) as ctx:
                run_download_job(self.lib, "SYN-NO-MANIFEST", ["raw"], home=self.home, job_file=job_file)
            self.assertIn("downloads.tsv", str(ctx.exception))
            self.assertEqual((ds_dir / "components.tsv").read_bytes(), components_before)
            job = read_json(job_file)
            self.assertEqual(job["status"], "failed")
            self.assertFalse(job["resumable"])

            # 2) manifest exists but requested component has no entry
            ds_dir = make_dataset(
                self.lib, dataset_id="SYN-NO-ENTRY",
                components=[component("raw"), component("processed")],
                downloads=[download_row("raw", "a.bin", url)],
            )
            job_file = self.root / "jobs" / "no-entry.json"
            components_before = (ds_dir / "components.tsv").read_bytes()
            with self.assertRaises(DownloadError) as ctx:
                run_download_job(self.lib, "SYN-NO-ENTRY", ["processed"], home=self.home, job_file=job_file)
            self.assertIn("没有下载条目", str(ctx.exception))
            self.assertEqual((ds_dir / "components.tsv").read_bytes(), components_before)

            # 3) unknown component
            ds_dir = make_dataset(
                self.lib, dataset_id="SYN-UNKNOWN",
                components=[component("raw")],
                downloads=[download_row("raw", "a.bin", url)],
            )
            job_file = self.root / "jobs" / "unknown.json"
            with self.assertRaises(DownloadError) as ctx:
                run_download_job(self.lib, "SYN-UNKNOWN", ["raw", "ghost"], home=self.home, job_file=job_file)
            self.assertIn("未知组件", str(ctx.exception))

            # 4) already downloaded / local remnant metadata variants are all refused
            variants = [
                {"local_status": "downloaded"},
                {"local_status": "partial"},
                {"local_status": "not_downloaded", "bundle_id": "dl-old"},
                {"local_status": "unknown", "local_dir": "raw/data"},
                {"local_status": "not_downloaded", "local_size_gib": "0.5"},
            ]
            for idx, overrides in enumerate(variants):
                with self.subTest(overrides=overrides):
                    did = f"SYN-ALREADY-{idx}"
                    ds_dir = make_dataset(
                        self.lib, dataset_id=did,
                        components=[component("raw", **overrides)],
                        downloads=[download_row("raw", "a.bin", url)],
                    )
                    job_file = self.root / "jobs" / f"already-{idx}.json"
                    components_before = (ds_dir / "components.tsv").read_bytes()
                    with self.assertRaises(DownloadError):
                        run_download_job(self.lib, did, ["raw"], home=self.home, job_file=job_file)
                    self.assertEqual((ds_dir / "components.tsv").read_bytes(), components_before)
                    self.assertFalse((ds_dir / "bundles").exists() and any((ds_dir / "bundles").iterdir()))
                    failed = read_json(job_file)
                    self.assertEqual(failed["status"], "failed")
                    self.assertFalse(failed["resumable"])
            self.assertEqual(len(state.requests), 0, "preflight rejections must not touch the network")

    def test_dataset_id_boundary_exact_match_and_missing_components_tsv(self):
        payload = b"ok"
        state = _FileServerState({"/a.bin": payload})
        with _HttpTestServer(_FileHandler, state) as srv, offline_proxy_env():
            make_dataset(
                self.lib, dataset_id="SYN-DL",
                components=[component("raw")],
                downloads=[download_row("raw", "a.bin", f"http://127.0.0.1:{srv.port}/a.bin")],
            )
            for bad_id in ["", ".", "..", "../SYN-DL", "public/SYN-DL", "a\\b", "a:b"]:
                with self.subTest(dataset_id=bad_id):
                    with self.assertRaises(DownloadError):
                        run_download_job(self.lib, bad_id, ["raw"], home=self.home)
            with self.assertRaises(DownloadError):
                run_download_job(self.lib, "syn-dl", ["raw"], home=self.home)  # exact match required
            with self.assertRaises(DownloadError):
                run_download_job(self.lib, "DOES-NOT-EXIST", ["raw"], home=self.home)
            with self.assertRaises(DownloadError):
                run_download_job(self.lib, "SYN-DL", [], home=self.home)
            self.assertEqual(len(state.requests), 0)

            ds_dir = make_dataset(self.lib, dataset_id="SYN-NO-COMPONENTS", components=[component("raw")])
            (ds_dir / "components.tsv").unlink()
            with self.assertRaises(DownloadError) as ctx:
                run_download_job(self.lib, "SYN-NO-COMPONENTS", ["raw"], home=self.home)
            self.assertIn("components.tsv", str(ctx.exception))

    def test_invalid_job_id_rejected(self):
        make_dataset(self.lib, components=[component("raw")], downloads=[])
        for bad in ["../x", "a/b", "a\\b", "", "..", "bad id", "x" * 200]:
            with self.subTest(job_id=bad):
                with self.assertRaises(DownloadError):
                    run_download_job(self.lib, "SYN-DL", ["raw"], home=self.home, job_id=bad)


class DownloadJobProxyTest(_DownloadJobTestBase):
    def test_explicit_http_proxy_success_and_credentials_redacted_from_job(self):
        payload = b"proxied-download-payload" * 500
        file_state = _FileServerState({"/data.bin": payload})
        proxy_state = _ProxyState()
        secret = "sup3r-secret-proxy-pass"
        with _HttpTestServer(_FileHandler, file_state) as files, _HttpTestServer(
            _ForwardProxyHandler, proxy_state
        ) as proxy, offline_proxy_env(OMICSDS_PROXY=f"http://alice:{secret}@127.0.0.1:{proxy.port}"):
            ds_dir = make_dataset(
                self.lib,
                components=[component("raw")],
                downloads=[download_row(
                    "raw", "data.bin", f"http://127.0.0.1:{files.port}/data.bin", len(payload), sha(payload)
                )],
            )
            job_file = self.root / "jobs" / "proxy-ok.json"
            job = run_download_job(self.lib, "SYN-DL", ["raw"], home=self.home, job_file=job_file)
            self.assertEqual(job["status"], "done")
            self.assertEqual(len(proxy_state.requests), 1)
            self.assertTrue(proxy_state.requests[0].startswith(f"http://127.0.0.1:{files.port}/"))
            self.assertEqual(len(file_state.requests), 1)
            self.assertEqual(job["proxy"]["mode"], "explicit")
            self.assertEqual(job["proxy"]["source"], "OMICSDS_PROXY")
            self.assertNotIn("alice", job["proxy"]["label"])
            self.assertNotIn(secret, job["proxy"]["label"])
            self.assertIn(f"127.0.0.1:{proxy.port}", job["proxy"]["label"])
            self.assertNotIn("proxies", job["proxy"])
            job_text = job_file.read_text(encoding="utf-8")
            self.assertNotIn("alice", job_text)
            self.assertNotIn(secret, job_text)
            bundle_id = job["result"]["bundle_ids"]["raw"]
            stored = ds_dir / "bundles" / bundle_id / "files" / "data.bin"
            self.assertEqual(stored.read_bytes(), payload)

    def test_omicsds_proxy_none_ignores_environment_and_system_proxy(self):
        payload = b"direct-even-with-env-proxy" * 300
        file_state = _FileServerState({"/data.bin": payload})
        proxy_state = _ProxyState()
        with _HttpTestServer(_FileHandler, file_state) as files, _HttpTestServer(
            _ForwardProxyHandler, proxy_state
        ) as proxy, offline_proxy_env(
            OMICSDS_PROXY="none",
            HTTP_PROXY=f"http://127.0.0.1:{proxy.port}",
            HTTPS_PROXY=f"http://127.0.0.1:{proxy.port}",
            ALL_PROXY=f"http://127.0.0.1:{proxy.port}",
        ):
            ds_dir = make_dataset(
                self.lib,
                components=[component("raw")],
                downloads=[download_row(
                    "raw", "data.bin", f"http://127.0.0.1:{files.port}/data.bin", len(payload), sha(payload)
                )],
            )
            job_file = self.root / "jobs" / "proxy-none.json"
            job = run_download_job(self.lib, "SYN-DL", ["raw"], home=self.home, job_file=job_file)
            self.assertEqual(job["status"], "done")
            self.assertEqual(job["proxy"]["mode"], "none")
            self.assertEqual(job["proxy"]["source"], "OMICSDS_PROXY")
            self.assertEqual(proxy_state.requests, [])
            self.assertEqual(len(file_state.requests), 1)
            bundle_id = job["result"]["bundle_ids"]["raw"]
            self.assertEqual((ds_dir / "bundles" / bundle_id / "files" / "data.bin").read_bytes(), payload)

    def test_bad_explicit_proxy_fails_without_direct_fallback_and_redacts_credentials(self):
        payload = b"must-not-be-fetched-directly"
        file_state = _FileServerState({"/data.bin": payload})
        secret = "topsecret-proxy-password"
        with _dead_port() as dead_port, _HttpTestServer(_FileHandler, file_state) as files, offline_proxy_env(
            OMICSDS_PROXY=f"http://bob:{secret}@127.0.0.1:{dead_port}"
        ):
            ds_dir = make_dataset(
                self.lib,
                components=[component("raw")],
                downloads=[download_row(
                    "raw", "data.bin", f"http://127.0.0.1:{files.port}/data.bin", len(payload), sha(payload)
                )],
            )
            components_before = (ds_dir / "components.tsv").read_bytes()
            dataset_before = (ds_dir / "dataset.yaml").read_bytes()
            job_file = self.root / "jobs" / "proxy-fail.json"
            with mock.patch("omicsds.downloads.time.sleep"), self.assertRaises(DownloadError) as ctx:
                run_download_job(self.lib, "SYN-DL", ["raw"], home=self.home, job_file=job_file)
            self.assertNotIn(secret, str(ctx.exception))
            self.assertEqual(file_state.requests, [], "explicit proxy failure must never fall back to direct")
            self.assertEqual((ds_dir / "components.tsv").read_bytes(), components_before)
            self.assertEqual((ds_dir / "dataset.yaml").read_bytes(), dataset_before)
            self.assertFalse((ds_dir / "bundles").exists() and any((ds_dir / "bundles").iterdir()))
            job = read_json(job_file)
            self.assertEqual(job["status"], "failed")
            self.assertFalse(job["resumable"])
            self.assertIsNone(job["result"])
            self.assertEqual(job["proxy"]["mode"], "explicit")
            self.assertNotIn(secret, job["proxy"]["label"])
            self.assertNotIn("bob", job["proxy"]["label"])
            job_text = job_file.read_text(encoding="utf-8")
            self.assertNotIn(secret, job_text)
            self.assertNotIn("bob", job_text)
            self.assertEqual(job["error"], str(ctx.exception))
            self.assertTrue(job["error"])

    def test_auto_getproxies_at_job_start_is_used(self):
        payload = b"auto-system-proxy-payload" * 400
        file_state = _FileServerState({"/data.bin": payload})
        proxy_state = _ProxyState()
        with _HttpTestServer(_FileHandler, file_state) as files, _HttpTestServer(
            _ForwardProxyHandler, proxy_state
        ) as proxy, clean_proxy_env(), mock.patch(
            "urllib.request.proxy_bypass", return_value=False
        ), mock.patch(
            "urllib.request.getproxies", return_value={"http": f"http://127.0.0.1:{proxy.port}"}
        ):
            ds_dir = make_dataset(
                self.lib,
                components=[component("raw")],
                downloads=[download_row(
                    "raw", "data.bin", f"http://127.0.0.1:{files.port}/data.bin", len(payload), sha(payload)
                )],
            )
            job_file = self.root / "jobs" / "auto-proxy.json"
            job = run_download_job(self.lib, "SYN-DL", ["raw"], home=self.home, job_file=job_file)
            self.assertEqual(job["status"], "done")
            self.assertEqual(job["proxy"]["mode"], "auto")
            self.assertEqual(job["proxy"]["source"], "getproxies()")
            self.assertIn("系统代理", job["proxy"]["label"])
            self.assertNotIn("proxies", job["proxy"])
            self.assertEqual(len(proxy_state.requests), 1)
            self.assertEqual(len(file_state.requests), 1)
            bundle_id = job["result"]["bundle_ids"]["raw"]
            self.assertEqual((ds_dir / "bundles" / bundle_id / "files" / "data.bin").read_bytes(), payload)

    def test_environment_proxy_is_used_automatically(self):
        payload = b"env-proxy-payload" * 300
        file_state = _FileServerState({"/data.bin": payload})
        proxy_state = _ProxyState()
        with _HttpTestServer(_FileHandler, file_state) as files, _HttpTestServer(
            _ForwardProxyHandler, proxy_state
        ) as proxy, offline_proxy_env(HTTP_PROXY=f"http://127.0.0.1:{proxy.port}"):
            ds_dir = make_dataset(
                self.lib,
                components=[component("raw")],
                downloads=[download_row(
                    "raw", "data.bin", f"http://127.0.0.1:{files.port}/data.bin", len(payload), sha(payload)
                )],
            )
            job_file = self.root / "jobs" / "env-proxy.json"
            job = run_download_job(self.lib, "SYN-DL", ["raw"], home=self.home, job_file=job_file)
            self.assertEqual(job["status"], "done")
            self.assertEqual(job["proxy"]["mode"], "auto")
            self.assertEqual(job["proxy"]["source"], "env:HTTP_PROXY")
            self.assertEqual(len(proxy_state.requests), 1)
            self.assertEqual(len(file_state.requests), 1)
            bundle_id = job["result"]["bundle_ids"]["raw"]
            self.assertEqual((ds_dir / "bundles" / bundle_id / "files" / "data.bin").read_bytes(), payload)


class TransientRetryTest(unittest.TestCase):
    def test_transient_open_retries_and_reports_attempt_progress(self):
        calls = []
        notices = []

        class Opener:
            def open(self, request, timeout=None):
                calls.append(timeout)
                if len(calls) == 1:
                    raise http.client.RemoteDisconnected("closed before response")
                return object()

        with mock.patch("omicsds.downloads.time.sleep"):
            result = _open_with_transient_retry(
                Opener(),
                lambda: object(),
                "https://example.org/data.bin",
                on_retry=lambda attempt, total: notices.append((attempt, total)),
            )
        self.assertIsNotNone(result)
        self.assertEqual(len(calls), 2)
        self.assertEqual(notices, [(2, 5)])


class DownloadJobRuntimeBulkTest(_DownloadJobTestBase):
    @staticmethod
    def _bulk_desc(size: int, count: int = 1) -> dict:
        return {
            "provider": "geo", "series": "GSE000001", "scope": "gsm_suppl",
            "include_suffixes": [".bw"], "expected_file_count": count, "expected_bytes": size,
        }

    def _runtime_result(self, cid: str, url: str, size: int) -> dict:
        return {
            "component_id": cid,
            "provider": "geo",
            "rows": [{
                "component_id": cid,
                "path": f"{cid}/GSM123/file.bw",
                "url": url,
                "size_bytes": size,
                "sha256": None,
            }],
            "file_count": 1,
            "bytes_total": size,
            "label": "GEO · GSE000001",
            "source": "runtime:geo:GSE000001",
            "summary": "GEO GSE000001 样本级补充文件（测试）",
        }

    def test_runtime_source_takes_priority_uses_same_proxy_opener_and_records_source(self):
        runtime_payload = b"runtime-payload" * 200
        static_payload = b"static-fallback-payload" * 100
        state = _FileServerState({"/runtime.bin": runtime_payload, "/static.bin": static_payload})
        captured: dict = {}
        created_openers: list = []
        with _HttpTestServer(_FileHandler, state) as srv, offline_proxy_env():
            base = f"http://127.0.0.1:{srv.port}"
            desc = self._bulk_desc(len(runtime_payload))
            header = STANDARD_COMPONENT_FIELDS + ["bulk_source"]
            ds_dir = make_dataset(
                self.lib,
                components=[component("raw", bulk_source=json.dumps(desc))],
                component_header=header,
                downloads=[download_row("raw", "raw/static.bin", base + "/static.bin", len(static_payload))],
            )
            downloads_before = (ds_dir / "downloads.tsv").read_bytes()

            def factory(proxy_info):
                self.assertEqual(proxy_info["mode"], "none")
                opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
                created_openers.append(opener)
                return opener

            def fake_resolve(descriptor, cid, **kwargs):
                captured["descriptor"] = descriptor
                captured["cid"] = cid
                captured.update(kwargs)
                return self._runtime_result(cid, base + "/runtime.bin", len(runtime_payload))

            with mock.patch("omicsds.downloads.resolve_bulk_source", side_effect=fake_resolve):
                job = run_download_job(
                    self.lib, "SYN-DL", ["raw"], home=self.home,
                    opener_factory=factory,
                )

            self.assertEqual(job["status"], "done")
            self.assertEqual(captured["cid"], "raw")
            self.assertEqual(captured["descriptor"]["provider"], "geo")
            self.assertIs(captured["opener"], created_openers[0], "runtime resolution must share the download opener")
            self.assertEqual([req["path"] for req in state.requests], ["/runtime.bin"])
            self.assertEqual((ds_dir / "downloads.tsv").read_bytes(), downloads_before)
            self.assertEqual(job["warnings"], [])
            self.assertEqual(job["progress"]["phase"], "done")
            self.assertEqual(job["preflight"]["required_bytes"], len(runtime_payload))
            self.assertGreater(job["preflight"]["free_bytes"], 0)
            self.assertEqual(job["result"]["sources"]["raw"]["mode"], "runtime")
            self.assertEqual(job["result"]["sources"]["raw"]["source"], "runtime:geo:GSE000001")
            bundle_id = job["result"]["bundle_ids"]["raw"]
            bundle_yaml = load_yaml(ds_dir / "bundles" / bundle_id / "bundle.yaml")
            self.assertEqual(bundle_yaml["source"], "runtime:geo:GSE000001")
            self.assertIn("Runtime bulk manifest resolved", bundle_yaml["note"])
            self.assertEqual(
                (ds_dir / "bundles" / bundle_id / "files" / "raw" / "GSM123" / "file.bw").read_bytes(),
                runtime_payload,
            )

    def test_runtime_failure_falls_back_to_static_manifest_with_warning(self):
        static_payload = b"static-fallback" * 150
        state = _FileServerState({"/static.bin": static_payload, "/runtime.bin": b"should-not-download"})
        with _HttpTestServer(_FileHandler, state) as srv, offline_proxy_env():
            base = f"http://127.0.0.1:{srv.port}"
            desc = self._bulk_desc(len(static_payload) + 1)
            header = STANDARD_COMPONENT_FIELDS + ["bulk_source"]
            ds_dir = make_dataset(
                self.lib,
                components=[component("raw", bulk_source=json.dumps(desc))],
                component_header=header,
                downloads=[download_row("raw", "raw/static.bin", base + "/static.bin", len(static_payload))],
            )
            with mock.patch(
                "omicsds.downloads.resolve_bulk_source",
                side_effect=BulkError("模拟运行时清单不一致"),
            ):
                job = run_download_job(self.lib, "SYN-DL", ["raw"], home=self.home)

            self.assertEqual(job["status"], "done")
            self.assertEqual([req["path"] for req in state.requests], ["/static.bin"])
            self.assertEqual(len(job["warnings"]), 1)
            self.assertIn("运行时来源解析失败", job["warnings"][0])
            self.assertIn("模拟运行时清单不一致", job["warnings"][0])
            self.assertIn("静态清单兜底", job["warnings"][0])
            self.assertEqual(job["result"]["sources"]["raw"]["mode"], "static_fallback")
            bundle_id = job["result"]["bundle_ids"]["raw"]
            bundle_yaml = load_yaml(ds_dir / "bundles" / bundle_id / "bundle.yaml")
            self.assertEqual(bundle_yaml["source"], "downloads.tsv")
            self.assertIn("static fallback", bundle_yaml["note"])

    def test_invalid_bulk_descriptor_with_static_manifest_falls_back_with_warning(self):
        payload = b"static-after-invalid-descriptor"
        state = _FileServerState({"/data.bin": payload})
        with _HttpTestServer(_FileHandler, state) as srv, offline_proxy_env():
            url = f"http://127.0.0.1:{srv.port}/data.bin"
            header = STANDARD_COMPONENT_FIELDS + ["bulk_source"]
            ds_dir = make_dataset(
                self.lib,
                components=[component("raw", bulk_source="{not valid json")],
                component_header=header,
                downloads=[download_row("raw", "raw/data.bin", url, len(payload))],
            )
            job = run_download_job(self.lib, "SYN-DL", ["raw"], home=self.home)
            self.assertEqual(job["status"], "done")
            self.assertEqual(job["result"]["sources"]["raw"]["mode"], "static_fallback")
            self.assertEqual(len(job["warnings"]), 1)
            self.assertIn("bulk_source 描述无效", job["warnings"][0])
            self.assertEqual(len(state.requests), 1)
            self.assertTrue((ds_dir / "bundles").exists())

    def test_runtime_failure_without_static_fallback_aborts_without_bundles(self):
        with offline_proxy_env():
            desc = self._bulk_desc(123)
            header = STANDARD_COMPONENT_FIELDS + ["bulk_source"]
            ds_dir = make_dataset(
                self.lib,
                components=[component("raw", bulk_source=json.dumps(desc))],
                component_header=header,
                downloads=None,
            )
            components_before = (ds_dir / "components.tsv").read_bytes()
            job_file = self.root / "jobs" / "bulk-fail.json"
            with mock.patch(
                "omicsds.downloads.resolve_bulk_source",
                side_effect=BulkError("解析到 0 个文件，描述符预计 1 个"),
            ):
                with self.assertRaises(DownloadError) as ctx:
                    run_download_job(self.lib, "SYN-DL", ["raw"], home=self.home, job_file=job_file)
            self.assertIn("运行时来源解析失败", str(ctx.exception))
            self.assertIn("没有该组件的静态兜底清单", str(ctx.exception))
            self.assertEqual((ds_dir / "components.tsv").read_bytes(), components_before)
            self.assertFalse((ds_dir / "bundles").exists())
            failed = read_json(job_file)
            self.assertEqual(failed["status"], "failed")
            self.assertFalse(failed["resumable"])
            self.assertIsNone(failed["result"])

    def test_runtime_source_auto_resumes_mid_file_network_drop(self):
        payload = bytes((i * 37 + 11) % 256 for i in range(160_000))
        state = _FileServerState({"/runtime.bin": payload})
        state.interrupt["/runtime.bin"] = 45_000
        with _HttpTestServer(_FileHandler, state) as srv, offline_proxy_env():
            base = f"http://127.0.0.1:{srv.port}"
            desc = self._bulk_desc(len(payload))
            header = STANDARD_COMPONENT_FIELDS + ["bulk_source"]
            ds_dir = make_dataset(
                self.lib,
                components=[component("raw", bulk_source=json.dumps(desc))],
                component_header=header,
                downloads=None,
            )
            with mock.patch(
                "omicsds.downloads.resolve_bulk_source",
                return_value=self._runtime_result("raw", base + "/runtime.bin", len(payload)),
            ), mock.patch("omicsds.downloads.time.sleep"):
                job = run_download_job(self.lib, "SYN-DL", ["raw"], home=self.home)
            self.assertEqual(job["status"], "done")
            self.assertEqual(len(state.requests), 2)
            self.assertNotIn("range", state.requests[0]["headers"])
            self.assertEqual(state.requests[1]["headers"].get("range"), "bytes=45000-")
            self.assertEqual(job["progress"]["files_done"], 1)
            self.assertEqual(job["progress"]["bytes_done"], len(payload))
            bundle_id = job["result"]["bundle_ids"]["raw"]
            stored = ds_dir / "bundles" / bundle_id / "files" / "raw" / "GSM123" / "file.bw"
            self.assertEqual(stored.read_bytes(), payload)

    def test_capacity_preflight_fails_before_any_download_and_reports_need_and_free(self):
        payload = b"x" * 100
        state = _FileServerState({"/data.bin": payload})
        with _HttpTestServer(_FileHandler, state) as srv, offline_proxy_env():
            url = f"http://127.0.0.1:{srv.port}/data.bin"
            ds_dir = make_dataset(
                self.lib,
                components=[component("raw")],
                downloads=[download_row("raw", "raw/data.bin", url, len(payload))],
            )
            components_before = (ds_dir / "components.tsv").read_bytes()
            job_file = self.root / "jobs" / "no-space.json"
            with mock.patch("omicsds.downloads.shutil.disk_usage", return_value=mock.Mock(free=10)):
                with self.assertRaises(DownloadError) as ctx:
                    run_download_job(self.lib, "SYN-DL", ["raw"], home=self.home, job_file=job_file)
            message = str(ctx.exception)
            self.assertIn("目标磁盘空间不足", message)
            self.assertIn("需要 100 字节", message)
            self.assertIn("可用 10 字节", message)
            self.assertIn("未写入数据", message)
            self.assertEqual(state.requests, [])
            self.assertEqual((ds_dir / "components.tsv").read_bytes(), components_before)
            self.assertFalse((ds_dir / "bundles").exists())
            failed = read_json(job_file)
            self.assertEqual(failed["status"], "failed")
            self.assertFalse(failed["resumable"])


if __name__ == "__main__":
    unittest.main()
