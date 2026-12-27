# -*- coding: utf-8 -*-
"""Runtime bulk download-source resolution.

The static ``downloads.tsv`` manifest requires every URL to be stored in
dataset metadata.  A component may instead record a small ``bulk_source``
descriptor in ``components.tsv``.  At download time :func:`resolve_bulk_source`
asks the official source API/directory for the current file list, validates it
against the descriptor's expected file count and total bytes, and returns rows
in the same shape as :func:`omicsds.downloads.read_download_manifest`.

Every HTTP request made here uses the opener passed by the caller.  The
download engine builds that opener once from the job's resolved proxy settings,
so runtime list resolution and file downloads share the same proxy policy and
never silently fall back to a direct connection.
"""
from __future__ import annotations

import gzip
import hashlib
import http.client
import json
import re
import socket
import time
import urllib.error
import urllib.parse
import urllib.request
from html.parser import HTMLParser
from typing import Any, Callable, Iterable, Mapping

BULK_PROVIDERS = ("pride", "encode", "gdc", "geo", "catlas")
BULK_USER_AGENT = "omicsds-bulk/0.2"
DEFAULT_TIMEOUT = 60.0
MAX_API_BYTES = 64 * 1024 * 1024
CATLAS_PEAKS_URL = "https://decoder-genetics.wustl.edu/catlasv1/humanenhancer/data/Peaks/"
_RETRY_STATUS = {408, 425, 429, 500, 502, 503, 504}
_UUID_RE = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)
_PXD_RE = re.compile(r"^PXD\d{5,}$")
_ENCSR_RE = re.compile(r"^ENCSR[0-9A-Z]+$")
_ENCFF_RE = re.compile(r"^ENCFF[0-9A-Z]+$")
_GSE_RE = re.compile(r"^GSE\d{3,}$")
_GSM_RE = re.compile(r"^GSM\d{3,}$")
_ILLEGAL_FILENAME_CHARS = set('<>:"/\\|?*')

_sleep = time.sleep


class BulkError(Exception):
    """A runtime source could not be validated or resolved safely."""


class _HTTPStatusError(BulkError):
    def __init__(self, message: str, status: int | None = None) -> None:
        super().__init__(message)
        self.status = status


class _Response:
    __slots__ = ("status", "headers", "url", "body")

    def __init__(self, status: int, headers: Any, url: str, body: bytes) -> None:
        self.status = status
        self.headers = headers
        self.url = url
        self.body = body


def _safe_text(value: Any, limit: int = 300) -> str:
    text = re.sub(r"[\x00-\x1f\x7f]+", " ", str(value or ""))
    return text.strip()[:limit]


def _display_url(url: str) -> str:
    """Return a credential-free URL summary suitable for error messages."""
    try:
        parts = urllib.parse.urlsplit(str(url))
        host = parts.hostname or ""
        if parts.port and parts.port not in (80, 443):
            host = f"{host}:{parts.port}"
        base = f"{parts.scheme}://{host}{parts.path or '/'}"
    except Exception:
        base = "(invalid URL)"
    return base if len(base) <= 180 else base[:177] + "..."


def _header(headers: Any, name: str) -> Any:
    if headers is None:
        return None
    try:
        value = headers.get(name)
        if value is not None:
            return value
    except Exception:
        pass
    try:
        for key, value in headers.items():
            if str(key).lower() == name.lower():
                return value
    except Exception:
        pass
    return None


def _header_int(headers: Any, name: str) -> int | None:
    raw = _header(headers, name)
    if raw is None:
        return None
    text = str(raw).strip()
    if not text.isdigit():
        return None
    return int(text)


def _retry_delay(attempt: int) -> float:
    return min(1.0 * (2 ** attempt), 8.0)


def _http_request(
    opener: Any,
    url: str,
    *,
    method: str = "GET",
    data: bytes | None = None,
    headers: Mapping[str, str] | None = None,
    timeout: float = DEFAULT_TIMEOUT,
    max_bytes: int = MAX_API_BYTES,
    retries: int = 3,
) -> _Response:
    if opener is None or not hasattr(opener, "open"):
        raise BulkError("运行时来源解析缺少可用的网络 opener")
    request_headers = {
        "User-Agent": BULK_USER_AGENT,
        "Accept": "application/json, application/octet-stream, text/plain, */*",
        "Accept-Encoding": "identity",
    }
    if headers:
        request_headers.update({str(k): str(v) for k, v in headers.items()})
    for attempt in range(retries + 1):
        request = urllib.request.Request(url, data=data, headers=request_headers, method=method)
        try:
            resp = opener.open(request, timeout=timeout)
        except urllib.error.HTTPError as exc:
            code = int(getattr(exc, "code", 0) or 0)
            try:
                exc.close()
            except Exception:
                pass
            if code in _RETRY_STATUS and attempt < retries:
                _sleep(_retry_delay(attempt))
                continue
            raise _HTTPStatusError(
                f"请求 {_display_url(url)} 失败：HTTP {code}", status=code
            ) from exc
        except (urllib.error.URLError, http.client.HTTPException, OSError, TimeoutError, socket.timeout) as exc:
            if attempt < retries:
                _sleep(_retry_delay(attempt))
                continue
            reason = getattr(exc, "reason", None) or exc.__class__.__name__
            raise BulkError(
                f"请求 {_display_url(url)} 失败：{exc.__class__.__name__}: {_safe_text(reason, 160)}"
            ) from exc
        try:
            raw_status = getattr(resp, "status", None)
            if raw_status is None and hasattr(resp, "getcode"):
                raw_status = resp.getcode()
            status = int(raw_status or 0)
            resp_headers = getattr(resp, "headers", None)
            if status not in (200, 206):
                raise BulkError(f"请求 {_display_url(url)} 返回意外状态 HTTP {status}")
            if method == "HEAD":
                body = b""
            else:
                content_length = _header_int(resp_headers, "Content-Length")
                if content_length is not None and content_length > max_bytes:
                    raise BulkError(f"响应过大（{content_length} 字节）：{_display_url(url)}")
                chunks: list[bytes] = []
                total = 0
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > max_bytes:
                        raise BulkError(f"响应超过大小上限 {max_bytes} 字节：{_display_url(url)}")
                    chunks.append(chunk)
                body = b"".join(chunks)
            final_url = url
            try:
                final_url = str(resp.geturl() or url)
            except Exception:
                pass
            return _Response(status, resp_headers, final_url, body)
        finally:
            try:
                resp.close()
            except Exception:
                pass
    raise BulkError(f"请求 {_display_url(url)} 多次重试后仍失败")


def _get_json(opener: Any, url: str, *, timeout: float = DEFAULT_TIMEOUT, max_bytes: int = MAX_API_BYTES) -> tuple[Any, Any]:
    resp = _http_request(opener, url, timeout=timeout, max_bytes=max_bytes)
    try:
        parsed = json.loads(resp.body.decode("utf-8-sig"))
    except (UnicodeError, ValueError) as exc:
        raise BulkError(f"{_display_url(url)} 返回了无法解析的 JSON") from exc
    return parsed, resp.headers


def _post_json(opener: Any, url: str, payload: Any, *, timeout: float = DEFAULT_TIMEOUT, max_bytes: int = MAX_API_BYTES) -> Any:
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    resp = _http_request(
        opener,
        url,
        method="POST",
        data=data,
        headers={"Content-Type": "application/json", "Accept": "application/json"},
        timeout=timeout,
        max_bytes=max_bytes,
    )
    try:
        return json.loads(resp.body.decode("utf-8-sig"))
    except (UnicodeError, ValueError) as exc:
        raise BulkError(f"{_display_url(url)} 返回了无法解析的 JSON") from exc


def _quote_url(url: str) -> str:
    """Normalize an official source URL to credential-free HTTPS.

    Spaces are percent-encoded and existing percent escapes are preserved so
    names such as ``CD4%2B`` are not double encoded.  Fragments are dropped.
    """
    text = str(url or "").strip()
    if not text or any(ord(ch) < 32 or ch.isspace() for ch in text) or "\\" in text:
        raise BulkError(f"来源返回了非法 URL：{_safe_text(text, 120)}")
    parts = urllib.parse.urlsplit(text)
    scheme = parts.scheme.lower()
    if scheme == "ftp":
        scheme = "https"
    elif scheme == "http":
        scheme = "https"
    elif scheme != "https":
        raise BulkError(f"来源返回了不支持的 URL 协议：{_safe_text(text, 120)}")
    host = (parts.hostname or "").lower()
    if not host:
        raise BulkError(f"来源 URL 缺少主机名：{_safe_text(text, 120)}")
    if parts.username or parts.password:
        raise BulkError("来源 URL 不得包含凭据")
    try:
        port = parts.port
    except ValueError as exc:
        raise BulkError(f"来源 URL 端口不合法：{_safe_text(text, 120)}") from exc
    if port not in (None, 80, 443):
        raise BulkError(f"来源 URL 端口不合法：{_safe_text(text, 120)}")
    netloc = host if port in (None, 443) else f"{host}:{port}"
    path = urllib.parse.quote(parts.path or "/", safe="/:@!$&'()*+,;=-._~%")
    query = urllib.parse.quote(parts.query, safe="=&?/:;+,%.-_~@!$'()*")
    return f"{scheme}://{netloc}{path}" + (f"?{query}" if query else "")


def _host_allowed(url: str, hosts: Iterable[str], *, suffix: str | None = None) -> str:
    normalized = _quote_url(url)
    parsed = urllib.parse.urlsplit(normalized)
    host = (parsed.hostname or "").lower()
    allowed = {str(item).lower() for item in hosts}
    if host not in allowed and not (suffix and host.endswith(suffix)):
        raise BulkError(f"来源 URL 主机不在允许列表内：{_display_url(normalized)}")
    return normalized


def _descriptor_digest(desc: Mapping[str, Any]) -> str:
    canonical = json.dumps(desc, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha1(canonical.encode("utf-8")).hexdigest()[:12]


def _require_int(desc: Mapping[str, Any], key: str, *, minimum: int) -> int:
    value = desc.get(key)
    if isinstance(value, bool) or not isinstance(value, int) or value < minimum:
        raise BulkError(f"bulk_source.{key} 必须是 >= {minimum} 的整数")
    return value


def _string_list(
    desc: Mapping[str, Any],
    key: str,
    *,
    required: bool = False,
    pattern: re.Pattern[str] | None = None,
    upper: bool = False,
    lower: bool = False,
    suffix: bool = False,
    default: list[str] | None = None,
) -> list[str] | None:
    if key not in desc:
        if required:
            raise BulkError(f"bulk_source 缺少字段：{key}")
        return default
    value = desc[key]
    if not isinstance(value, list) or not value:
        raise BulkError(f"bulk_source.{key} 必须是非空字符串数组")
    out: list[str] = []
    seen: set[str] = set()
    for item in value:
        if not isinstance(item, str) or not item.strip():
            raise BulkError(f"bulk_source.{key} 包含空值或非字符串项")
        text = item.strip()
        if suffix and not text.startswith("."):
            text = "." + text
        if upper:
            text = text.upper()
        elif lower:
            text = text.lower()
        if pattern is not None and not pattern.fullmatch(text):
            raise BulkError(f"bulk_source.{key} 含非法值：{_safe_text(text, 80)}")
        if text not in seen:
            seen.add(text)
            out.append(text)
    if not out:
        raise BulkError(f"bulk_source.{key} 不能为空")
    return out


def validate_bulk_descriptor(descriptor: Any) -> dict[str, Any]:
    """Validate and normalize a component's ``bulk_source`` descriptor."""
    if not isinstance(descriptor, Mapping):
        raise BulkError("bulk_source 必须是 JSON 对象")
    if not descriptor:
        raise BulkError("bulk_source 不能为空对象")
    desc = dict(descriptor)
    provider = str(desc.get("provider") or "").strip().lower()
    if provider not in BULK_PROVIDERS:
        raise BulkError(f"不支持的 bulk_source.provider：{_safe_text(provider, 40) or '（空）'}")
    common = {"provider", "expected_file_count", "expected_bytes"}
    allowed = {
        "pride": common | {"accession", "categories", "suffixes", "exclude_suffixes", "exclude_names"},
        "encode": common | {
            "experiments", "include_output_categories", "exclude_output_categories",
            "output_types", "file_formats", "assemblies", "exclude_accessions", "exclude_local_files",
        },
        "gdc": common | {"file_ids", "manifest_url", "exclude_file_ids", "exclude_file_names", "include_manifest_file"},
        "geo": common | {"series", "scope", "include_suffixes", "include_gsms", "exclude_gsms"},
        "catlas": common | {"base_url", "include_suffixes"},
    }[provider]
    unknown = sorted(set(desc) - allowed)
    if unknown:
        raise BulkError(f"bulk_source 含未知字段：{', '.join(unknown)}")
    out: dict[str, Any] = {
        "provider": provider,
        "expected_file_count": _require_int(desc, "expected_file_count", minimum=1),
        "expected_bytes": _require_int(desc, "expected_bytes", minimum=0),
    }

    if provider == "pride":
        accession = str(desc.get("accession") or "").strip().upper()
        if not _PXD_RE.fullmatch(accession):
            raise BulkError("bulk_source.accession 必须是 PRIDE PXD 编号")
        out["accession"] = accession
        categories = _string_list(desc, "categories", upper=True)
        suffixes = _string_list(desc, "suffixes", lower=True, suffix=True)
        exclude_suffixes = _string_list(desc, "exclude_suffixes", lower=True, suffix=True)
        exclude_names = _string_list(desc, "exclude_names")
        if not categories and not suffixes:
            raise BulkError("bulk_source(pride) 至少需要 categories 或 suffixes 之一")
        if categories:
            out["categories"] = categories
        if suffixes:
            out["suffixes"] = suffixes
        if exclude_suffixes:
            out["exclude_suffixes"] = exclude_suffixes
        if exclude_names:
            out["exclude_names"] = exclude_names
        return out

    if provider == "encode":
        experiments = _string_list(desc, "experiments", required=True, pattern=_ENCSR_RE, upper=True)
        assert experiments is not None
        out["experiments"] = sorted(experiments)
        include_categories = _string_list(desc, "include_output_categories", lower=True)
        exclude_categories = _string_list(desc, "exclude_output_categories", lower=True)
        if include_categories and exclude_categories and set(include_categories) & set(exclude_categories):
            raise BulkError("bulk_source(encode) 的 include/exclude output categories 不能重叠")
        output_types = _string_list(desc, "output_types", lower=True)
        file_formats = _string_list(desc, "file_formats", lower=True)
        assemblies = _string_list(desc, "assemblies", lower=True)
        exclude_accessions = _string_list(desc, "exclude_accessions", pattern=_ENCFF_RE, upper=True)
        for key, value in (
            ("include_output_categories", include_categories),
            ("exclude_output_categories", exclude_categories),
            ("output_types", output_types),
            ("file_formats", file_formats),
            ("assemblies", assemblies),
            ("exclude_accessions", exclude_accessions),
        ):
            if value:
                out[key] = value
        exclude_local = desc.get("exclude_local_files", False)
        if not isinstance(exclude_local, bool):
            raise BulkError("bulk_source.exclude_local_files 必须是布尔值")
        out["exclude_local_files"] = exclude_local
        return out

    if provider == "gdc":
        has_ids = "file_ids" in desc
        has_manifest = "manifest_url" in desc
        if has_ids == has_manifest:
            raise BulkError("bulk_source(gdc) 必须且只能提供 file_ids 或 manifest_url 之一")
        if has_ids:
            if any(k in desc for k in ("exclude_file_ids", "exclude_file_names", "include_manifest_file")):
                raise BulkError("bulk_source(gdc) 的 file_ids 模式不支持 exclude_file_ids/exclude_file_names/include_manifest_file")
            raw = desc.get("file_ids")
            if not isinstance(raw, list) or not raw:
                raise BulkError("bulk_source.file_ids 必须是非空字符串数组")
            ids: list[str] = []
            for item in raw:
                if not isinstance(item, str) or not _UUID_RE.fullmatch(item.strip()):
                    raise BulkError(f"bulk_source.file_ids 含非法 UUID：{_safe_text(item, 60)}")
                value = item.strip().lower()
                if value in ids:
                    raise BulkError(f"bulk_source.file_ids 含重复项：{value}")
                ids.append(value)
            out["file_ids"] = ids
            return out
        manifest_url = _quote_url(str(desc.get("manifest_url") or ""))
        manifest_host = (urllib.parse.urlsplit(manifest_url).hostname or "").lower()
        if manifest_host not in {"gdc.cancer.gov", "www.gdc.cancer.gov"}:
            raise BulkError("bulk_source.manifest_url 必须指向 gdc.cancer.gov")
        if not (urllib.parse.urlsplit(manifest_url).path.startswith("/system/files/public/file/") and manifest_url.endswith(".txt")):
            raise BulkError("bulk_source.manifest_url 不是受支持的 GDC 清单地址")
        out["manifest_url"] = manifest_url
        exclude_ids = _string_list(desc, "exclude_file_ids", pattern=_UUID_RE)
        if exclude_ids is not None:
            out["exclude_file_ids"] = [item.lower() for item in exclude_ids]
        exclude_names = _string_list(desc, "exclude_file_names")
        if exclude_names:
            out["exclude_file_names"] = exclude_names
        include_manifest = desc.get("include_manifest_file", False)
        if not isinstance(include_manifest, bool):
            raise BulkError("bulk_source.include_manifest_file 必须是布尔值")
        out["include_manifest_file"] = include_manifest
        return out

    if provider == "geo":
        series = str(desc.get("series") or "").strip().upper()
        if not _GSE_RE.fullmatch(series):
            raise BulkError("bulk_source.series 必须是 GEO GSE 编号")
        out["series"] = series
        scope = str(desc.get("scope") or "gsm_suppl").strip().lower()
        if scope != "gsm_suppl":
            raise BulkError("bulk_source(geo) 当前仅支持 scope=gsm_suppl")
        out["scope"] = scope
        include_suffixes = _string_list(desc, "include_suffixes", required=True, lower=True, suffix=True)
        out["include_suffixes"] = include_suffixes or []
        include_gsms = _string_list(desc, "include_gsms", pattern=_GSM_RE, upper=True)
        exclude_gsms = _string_list(desc, "exclude_gsms", pattern=_GSM_RE, upper=True)
        if include_gsms and exclude_gsms and set(include_gsms) & set(exclude_gsms):
            raise BulkError("bulk_source(geo) 的 include_gsms/exclude_gsms 不能重叠")
        if include_gsms:
            out["include_gsms"] = include_gsms
        if exclude_gsms:
            out["exclude_gsms"] = exclude_gsms
        return out

    # catlas
    base_url = _quote_url(str(desc.get("base_url") or CATLAS_PEAKS_URL))
    parsed = urllib.parse.urlsplit(base_url)
    if (parsed.hostname or "").lower() != "decoder-genetics.wustl.edu" or not parsed.path.startswith("/catlasv1/humanenhancer/data/"):
        raise BulkError("bulk_source.base_url 必须指向 CATlas 官方数据目录")
    if not base_url.endswith("/"):
        base_url += "/"
    out["base_url"] = base_url
    include_suffixes = _string_list(desc, "include_suffixes", lower=True, suffix=True, default=[".bed.gz"])
    out["include_suffixes"] = include_suffixes or [".bed.gz"]
    return out


def _validate_relpath(relpath: str) -> str:
    if not isinstance(relpath, str) or not relpath or relpath != relpath.strip():
        raise BulkError("来源返回了空文件名或带首尾空白的文件名")
    if any(ord(ch) < 32 for ch in relpath) or "\\" in relpath or ":" in relpath:
        raise BulkError(f"来源返回了不安全的文件路径：{_safe_text(relpath, 120)}")
    parts = relpath.split("/")
    for part in parts:
        if not part or part in {".", ".."}:
            raise BulkError(f"来源返回了不安全的文件路径：{_safe_text(relpath, 120)}")
        if part != part.strip() or part.endswith("."):
            raise BulkError(f"来源返回了不安全的文件名：{_safe_text(part, 120)}")
        if any(ch in _ILLEGAL_FILENAME_CHARS for ch in part):
            raise BulkError(f"来源返回了 Windows 不支持的文件名：{_safe_text(part, 120)}")
    return relpath


def _validate_output_url(url: str) -> str:
    if not isinstance(url, str) or not url or any(ch.isspace() or ord(ch) < 32 for ch in url):
        raise BulkError("来源返回了空 URL 或含空白的 URL")
    try:
        parts = urllib.parse.urlsplit(url)
        scheme = parts.scheme.lower()
        host = parts.hostname
        port = parts.port
    except ValueError as exc:
        raise BulkError(f"来源返回了非法 URL：{_safe_text(url, 120)}") from exc
    if scheme not in {"http", "https"} or not host:
        raise BulkError(f"来源返回了非 HTTP(S) URL：{_safe_text(url, 120)}")
    if parts.username or parts.password:
        raise BulkError("来源 URL 不得包含凭据")
    if port is not None and not (1 <= port <= 65535):
        raise BulkError("来源 URL 端口不合法")
    return url


def _finalize(
    provider: str,
    desc: Mapping[str, Any],
    component_id: str,
    entries: list[dict[str, Any]],
    *,
    label: str,
    source: str,
    summary: str,
) -> dict[str, Any]:
    if not entries:
        raise BulkError("运行时来源没有解析到任何文件；已中止，不写入文件")
    rows: list[dict[str, Any]] = []
    seen: dict[str, tuple[str, int]] = {}
    for entry in entries:
        relpath = _validate_relpath(entry["relpath"])
        url = _validate_output_url(entry["url"])
        size = entry["size_bytes"]
        if isinstance(size, bool) or not isinstance(size, int) or size < 0:
            raise BulkError(f"文件 {_safe_text(relpath, 80)} 的大小未知或不合法，已中止")
        key = relpath.casefold()
        if key in seen:
            previous_url, previous_size = seen[key]
            if previous_url == url and previous_size == size:
                continue
            raise BulkError(f"运行时来源返回了重复文件路径：{_safe_text(relpath, 120)}")
        seen[key] = (url, size)
        rows.append({
            "component_id": component_id,
            "path": f"{component_id}/{relpath}",
            "url": url,
            "size_bytes": size,
            "sha256": None,
        })
    rows.sort(key=lambda row: (row["path"].casefold(), row["path"]))
    expected_count = desc["expected_file_count"]
    expected_bytes = desc["expected_bytes"]
    total_bytes = sum(row["size_bytes"] for row in rows)
    if len(rows) != expected_count:
        raise BulkError(
            f"{provider} 运行时清单不一致：解析到 {len(rows)} 个文件，描述符预计 {expected_count} 个；已中止，不写入文件"
        )
    if total_bytes != expected_bytes:
        raise BulkError(
            f"{provider} 运行时清单不一致：解析到总大小 {total_bytes} 字节，描述符预计 {expected_bytes} 字节；已中止，不写入文件"
        )
    return {
        "component_id": component_id,
        "provider": provider,
        "rows": rows,
        "file_count": len(rows),
        "bytes_total": total_bytes,
        "label": label,
        "source": source,
        "summary": summary,
    }


def _cached(cache: dict[str, Any] | None, key: str, loader: Callable[[], Any]) -> Any:
    if cache is None:
        return loader()
    if key not in cache:
        cache[key] = loader()
    return cache[key]


def _pride_url(record: Mapping[str, Any]) -> str:
    locations = record.get("publicFileLocations")
    if not isinstance(locations, list):
        locations = []
    candidates: list[str] = []
    for location in locations:
        if isinstance(location, Mapping):
            value = str(location.get("value") or "").strip()
            if value:
                candidates.append(value)
    ordered = [value for value in candidates if value.lower().startswith("https://")]
    ordered += [value for value in candidates if value.lower().startswith("ftp://")]
    for value in ordered:
        try:
            url = _quote_url(value)
        except BulkError:
            continue
        host = (urllib.parse.urlsplit(url).hostname or "").lower()
        if host in {"ftp.pride.ebi.ac.uk", "pride.ebi.ac.uk"} or host.endswith(".pride.ebi.ac.uk"):
            return url
    raise BulkError(f"PRIDE 文件 {_safe_text(record.get('fileName'), 100)} 缺少可用的官方下载地址")


def _resolve_pride(
    desc: Mapping[str, Any], cid: str, opener: Any, timeout: float, cache: dict[str, Any] | None
) -> dict[str, Any]:
    accession = desc["accession"]
    key = f"pride:{accession}"

    def load_records() -> list[dict[str, Any]]:
        page = 0
        records: list[dict[str, Any]] = []
        total: int | None = None
        while True:
            url = f"https://www.ebi.ac.uk/pride/ws/archive/v3/projects/{accession}/files?page={page}&size=100"
            resp = _http_request(opener, url, timeout=timeout)
            try:
                batch = json.loads(resp.body.decode("utf-8-sig"))
            except (UnicodeError, ValueError) as exc:
                raise BulkError(f"PRIDE {accession} 文件列表返回了无法解析的 JSON") from exc
            if not isinstance(batch, list):
                raise BulkError(f"PRIDE {accession} 文件列表不是数组")
            if any(not isinstance(item, dict) for item in batch):
                raise BulkError(f"PRIDE {accession} 文件列表包含非法记录")
            if total is None:
                raw_total = _header(resp.headers, "total_records")
                if raw_total is None:
                    raw_total = _header(resp.headers, "Total-Records")
                if raw_total is not None and str(raw_total).strip().isdigit():
                    total = int(str(raw_total).strip())
            records.extend(batch)
            if total is not None:
                if len(records) >= total:
                    break
            elif not batch or len(batch) < 100:
                break
            if not batch:
                break
            page += 1
            if page > 500:
                raise BulkError(f"PRIDE {accession} 分页超过上限")
        if total is not None and len(records) != total:
            raise BulkError(f"PRIDE {accession} 分页返回 {len(records)} 条，与 total_records={total} 不符")
        if not records:
            raise BulkError(f"PRIDE {accession} 没有返回任何文件")
        seen_acc: set[str] = set()
        seen_name: set[str] = set()
        for record in records:
            name = record.get("fileName")
            if not isinstance(name, str) or not name.strip():
                raise BulkError(f"PRIDE {accession} 文件记录缺少 fileName")
            accession_value = str(record.get("accession") or "").strip()
            if accession_value:
                if accession_value in seen_acc:
                    raise BulkError(f"PRIDE {accession} 文件记录 accession 重复：{accession_value}")
                seen_acc.add(accession_value)
            if name in seen_name:
                raise BulkError(f"PRIDE {accession} 文件记录 fileName 重复：{safe_name(name)}")
            seen_name.add(name)
        return records

    records = _cached(cache, key, load_records)
    categories = {value.casefold() for value in desc.get("categories", [])}
    suffixes = tuple(desc.get("suffixes", []))
    exclude_suffixes = tuple(desc.get("exclude_suffixes", []))
    exclude_names = {value.casefold() for value in desc.get("exclude_names", [])}
    entries: list[dict[str, Any]] = []
    for record in records:
        name = str(record.get("fileName") or "").strip()
        category_value = record.get("fileCategory")
        category = ""
        if isinstance(category_value, Mapping):
            category = str(category_value.get("value") or "").strip().casefold()
        lower_name = name.casefold()
        if categories and category not in categories:
            continue
        if suffixes and not lower_name.endswith(suffixes):
            continue
        if exclude_suffixes and lower_name.endswith(exclude_suffixes):
            continue
        if lower_name in exclude_names:
            continue
        raw_size = record.get("fileSizeBytes")
        if isinstance(raw_size, bool) or not isinstance(raw_size, int) or raw_size < 0:
            raise BulkError(f"PRIDE {accession} 文件 {safe_name(name)} 的 fileSizeBytes 未知或不合法")
        entries.append({"relpath": name, "url": _pride_url(record), "size_bytes": raw_size})
    return _finalize(
        "pride", desc, cid, entries,
        label=f"PRIDE · {accession}",
        source=f"runtime:pride:{accession}",
        summary=f"PRIDE {accession} 官方文件列表（按类别/后缀筛选）",
    )


def _encode_file_url(href: str) -> str:
    href = str(href or "").strip()
    if href.startswith("/"):
        url = "https://www.encodeproject.org" + href
    else:
        url = href
    url = _host_allowed(url, {"www.encodeproject.org", "encodeproject.org"})
    path = urllib.parse.urlsplit(url).path
    if not path.startswith("/files/"):
        raise BulkError(f"ENCODE 文件 href 不合法：{_safe_text(href, 120)}")
    return url


def _resolve_encode(
    desc: Mapping[str, Any],
    cid: str,
    opener: Any,
    timeout: float,
    cache: dict[str, Any] | None,
    local_accessions: set[str] | None,
) -> dict[str, Any]:
    experiments = tuple(desc["experiments"])
    key = "encode:" + ",".join(experiments)

    def load_files() -> list[dict[str, Any]]:
        fields = [
            "accession", "status", "restricted", "file_format", "file_type",
            "output_type", "output_category", "file_size", "md5sum", "href",
            "assembly", "dataset", "no_file_available",
        ]
        params: list[tuple[str, str]] = [
            ("type", "File"), ("format", "json"), ("limit", "all"),
        ]
        params.extend(("field", field) for field in fields)
        params.extend(("dataset", f"/experiments/{item}/") for item in experiments)
        url = "https://www.encodeproject.org/search/?" + urllib.parse.urlencode(params)
        payload, _headers = _get_json(opener, url, timeout=timeout)
        if not isinstance(payload, Mapping):
            raise BulkError("ENCODE 搜索接口返回的不是 JSON 对象")
        graph = payload.get("@graph")
        if not isinstance(graph, list):
            raise BulkError("ENCODE 搜索接口响应缺少 @graph")
        total = payload.get("total")
        if isinstance(total, int) and total > len(graph):
            raise BulkError(f"ENCODE 搜索结果不完整：total={total}，返回 {len(graph)} 条")
        wanted = set(experiments)
        seen: dict[str, dict[str, Any]] = {}
        out: list[dict[str, Any]] = []
        for item in graph:
            if not isinstance(item, Mapping):
                continue
            accession = str(item.get("accession") or "").strip().upper()
            if not _ENCFF_RE.fullmatch(accession):
                raise BulkError(f"ENCODE 搜索返回了非法文件编号：{_safe_text(item.get('accession'), 80)}")
            datasets = item.get("dataset")
            if isinstance(datasets, str):
                datasets = [datasets]
            if not isinstance(datasets, list):
                datasets = []
            dataset_exps = {
                str(value).strip().strip("/").split("/")[-1].upper()
                for value in datasets if isinstance(value, str)
            }
            if not (dataset_exps & wanted):
                raise BulkError(f"ENCODE 搜索结果包含不属于所选实验的文件：{accession}")
            if str(item.get("status") or "").strip().lower() != "released":
                continue
            if item.get("restricted") is True or item.get("no_file_available") is True:
                continue
            href = item.get("href")
            if not isinstance(href, str) or not href.strip():
                continue
            raw_size = item.get("file_size")
            if isinstance(raw_size, bool) or not isinstance(raw_size, int) or raw_size < 0:
                raw_size = None
            record = {
                "accession": accession,
                "href": href.strip(),
                "size_bytes": raw_size,
                "output_category": str(item.get("output_category") or "").strip().casefold(),
                "output_type": str(item.get("output_type") or "").strip().casefold(),
                "file_format": str(item.get("file_format") or "").strip().casefold(),
                "assembly": str(item.get("assembly") or "").strip().casefold(),
            }
            if accession in seen:
                previous = seen[accession]
                if previous["href"] != record["href"] or previous["size_bytes"] != record["size_bytes"]:
                    raise BulkError(f"ENCODE 文件 {accession} 出现相互冲突的重复记录")
                continue
            seen[accession] = record
            out.append(record)
        return out

    all_files = _cached(cache, key, load_files)
    include_categories = set(desc.get("include_output_categories", []))
    exclude_categories = set(desc.get("exclude_output_categories", []))
    output_types = set(desc.get("output_types", []))
    file_formats = set(desc.get("file_formats", []))
    assemblies = set(desc.get("assemblies", []))
    excluded_accessions = set(desc.get("exclude_accessions", []))
    local = {str(item).strip().upper() for item in (local_accessions or set())}
    entries: list[dict[str, Any]] = []
    for record in all_files:
        accession = record["accession"]
        if accession in excluded_accessions:
            continue
        if desc.get("exclude_local_files") and accession in local:
            continue
        if include_categories and record["output_category"] not in include_categories:
            continue
        if record["output_category"] in exclude_categories:
            continue
        if output_types and record["output_type"] not in output_types:
            continue
        if file_formats and record["file_format"] not in file_formats:
            continue
        if assemblies and record["assembly"] not in assemblies:
            continue
        if record["size_bytes"] is None or record["size_bytes"] <= 0:
            raise BulkError(f"ENCODE 文件 {accession} 的 file_size 未知或不合法")
        url = _encode_file_url(record["href"])
        filename = urllib.parse.unquote(urllib.parse.urlsplit(url).path.rsplit("/", 1)[-1])
        if not filename:
            raise BulkError(f"ENCODE 文件 {accession} 的 href 缺少文件名")
        entries.append({"relpath": filename, "url": url, "size_bytes": record["size_bytes"]})
    return _finalize(
        "encode", desc, cid, entries,
        label=f"ENCODE · {len(experiments)} 个实验",
        source=f"runtime:encode:{_descriptor_digest(desc)}",
        summary=f"ENCODE 官方搜索接口（{len(experiments)} 个实验，筛选 released 公开文件）",
    )


def _gdc_file_url(file_id: str) -> str:
    return f"https://api.gdc.cancer.gov/data/{file_id}"


def _resolve_gdc(
    desc: Mapping[str, Any], cid: str, opener: Any, timeout: float, cache: dict[str, Any] | None
) -> dict[str, Any]:
    entries: list[dict[str, Any]] = []
    if "file_ids" in desc:
        ids = list(desc["file_ids"])
        key = "gdc_files:" + ",".join(sorted(ids))

        def load_metadata() -> dict[str, dict[str, Any]]:
            found: dict[str, dict[str, Any]] = {}
            for start in range(0, len(ids), 500):
                chunk = ids[start:start + 500]
                payload = {
                    "filters": {"op": "in", "content": {"field": "file_id", "value": chunk}},
                    "fields": "file_id,file_name,file_size,md5sum,access",
                    "format": "JSON",
                    "size": len(chunk),
                    "from": 0,
                }
                data = _post_json(opener, "https://api.gdc.cancer.gov/files", payload, timeout=timeout)
                if not isinstance(data, Mapping):
                    raise BulkError("GDC 文件接口返回的不是 JSON 对象")
                body = data.get("data")
                if not isinstance(body, Mapping):
                    raise BulkError("GDC 文件接口响应缺少 data")
                hits = body.get("hits")
                if not isinstance(hits, list):
                    raise BulkError("GDC 文件接口响应缺少 data.hits")
                pagination = body.get("pagination") if isinstance(body.get("pagination"), Mapping) else {}
                total = pagination.get("total")
                if isinstance(total, int) and total > len(hits):
                    raise BulkError(f"GDC 文件接口返回不完整：total={total}，返回 {len(hits)} 条")
                for item in hits:
                    if not isinstance(item, Mapping):
                        continue
                    file_id = str(item.get("file_id") or item.get("id") or "").strip().lower()
                    if not _UUID_RE.fullmatch(file_id):
                        raise BulkError(f"GDC 文件接口返回了非法 file_id：{_safe_text(file_id, 60)}")
                    found[file_id] = dict(item)
            missing = [file_id for file_id in ids if file_id not in found]
            if missing:
                raise BulkError(f"GDC 文件接口未返回 {len(missing)} 个请求的文件（例如 {missing[0]}）")
            return found

        metadata = _cached(cache, key, load_metadata)
        for file_id in ids:
            item = metadata[file_id]
            if str(item.get("access") or "").strip().lower() != "open":
                raise BulkError(f"GDC 文件 {file_id} 不是开放访问（access={_safe_text(item.get('access'), 30) or '未知'}），已中止")
            filename = str(item.get("file_name") or "").strip()
            raw_size = item.get("file_size")
            if isinstance(raw_size, bool) or not isinstance(raw_size, int) or raw_size < 0:
                raise BulkError(f"GDC 文件 {file_id} 的 file_size 未知或不合法")
            entries.append({
                "relpath": filename,
                "url": _gdc_file_url(file_id),
                "size_bytes": raw_size,
            })
        return _finalize(
            "gdc", desc, cid, entries,
            label="GDC · 开放文件",
            source=f"runtime:gdc:{_descriptor_digest(desc)}",
            summary="GDC 官方文件 API（逐 file_id 校验 access=open）",
        )

    manifest_url = desc["manifest_url"]
    key = "gdc_manifest:" + manifest_url

    def load_manifest() -> tuple[list[dict[str, Any]], bytes]:
        resp = _http_request(opener, manifest_url, timeout=timeout)
        try:
            text = resp.body.decode("utf-8-sig")
        except UnicodeError as exc:
            raise BulkError("GDC 清单不是有效的 UTF-8 文本") from exc
        lines = [line for line in text.splitlines() if line.strip()]
        if not lines:
            raise BulkError("GDC 清单为空")
        header = [cell.strip() for cell in lines[0].split("\t")]
        required = {"id", "filename", "size"}
        if not required.issubset(set(header)):
            raise BulkError("GDC 清单缺少 id/filename/size 列")
        col = {name: idx for idx, name in enumerate(header)}
        rows: list[dict[str, Any]] = []
        seen_ids: set[str] = set()
        seen_names: set[str] = set()
        for lineno, line in enumerate(lines[1:], start=2):
            cells = line.split("\t")
            if len(cells) < len(header):
                cells += [""] * (len(header) - len(cells))
            file_id = cells[col["id"]].strip()
            filename = cells[col["filename"]].strip()
            raw_size = cells[col["size"]].strip()
            if not _UUID_RE.fullmatch(file_id):
                raise BulkError(f"GDC 清单第 {lineno} 行 id 不是合法 UUID")
            file_id = file_id.lower()
            if not raw_size.isdigit():
                raise BulkError(f"GDC 清单第 {lineno} 行 size 不合法")
            if not filename:
                raise BulkError(f"GDC 清单第 {lineno} 行缺少 filename")
            if file_id in seen_ids:
                raise BulkError(f"GDC 清单第 {lineno} 行 id 重复")
            if filename.casefold() in seen_names:
                raise BulkError(f"GDC 清单第 {lineno} 行 filename 重复")
            seen_ids.add(file_id)
            seen_names.add(filename.casefold())
            rows.append({"file_id": file_id, "filename": filename, "size_bytes": int(raw_size)})
        return rows, resp.body

    manifest_rows, manifest_body = _cached(cache, key, load_manifest)
    exclude_ids = set(desc.get("exclude_file_ids", []))
    exclude_names = {value.casefold() for value in desc.get("exclude_file_names", [])}
    for row in manifest_rows:
        if row["file_id"] in exclude_ids or row["filename"].casefold() in exclude_names:
            continue
        entries.append({
            "relpath": row["filename"],
            "url": _gdc_file_url(row["file_id"]),
            "size_bytes": row["size_bytes"],
        })
    if desc.get("include_manifest_file"):
        manifest_name = urllib.parse.unquote(urllib.parse.urlsplit(manifest_url).path.rsplit("/", 1)[-1])
        if not manifest_name:
            raise BulkError("GDC 清单地址缺少文件名")
        size = len(manifest_body)
        entries.append({
            "relpath": manifest_name,
            "url": manifest_url,
            "size_bytes": size,
        })
    return _finalize(
        "gdc", desc, cid, entries,
        label="GDC · 开放文件",
        source=f"runtime:gdc:{_descriptor_digest(desc)}",
        summary="GDC 官方开放清单（按清单 id/filename/size）",
    )
def _resolve_geo(
    desc: Mapping[str, Any], cid: str, opener: Any, timeout: float, cache: dict[str, Any] | None
) -> dict[str, Any]:
    series = desc["series"]
    digits = series[3:]
    prefix = "GSE" + (digits[:-3] if len(digits) > 3 else digits) + "nnn"
    soft_url = f"https://ftp.ncbi.nlm.nih.gov/geo/series/{prefix}/{series}/soft/{series}_family.soft.gz"
    key = "geo_soft:" + series

    def load_samples() -> list[dict[str, Any]]:
        resp = _http_request(opener, soft_url, timeout=timeout)
        try:
            text = gzip.decompress(resp.body).decode("utf-8", "replace")
        except (OSError, EOFError) as exc:
            raise BulkError(f"GEO {series} 的 SOFT 文件无法解压") from exc
        samples: list[dict[str, Any]] = []
        current: dict[str, Any] | None = None
        for line in text.splitlines():
            if line.startswith("^SAMPLE = "):
                gsm = line.split("=", 1)[1].strip()
                if not _GSM_RE.fullmatch(gsm):
                    raise BulkError(f"GEO {series} SOFT 中样本编号不合法：{_safe_text(gsm, 40)}")
                current = {"gsm": gsm, "urls": []}
                samples.append(current)
            elif line.startswith("!Sample_supplementary_file") and current is not None:
                value = line.split("=", 1)[1].strip() if "=" in line else ""
                if value:
                    current["urls"].append(value)
        if not samples:
            raise BulkError(f"GEO {series} 的 SOFT 中没有样本记录")
        return samples

    samples = _cached(cache, key, load_samples)
    include_suffixes = tuple(desc["include_suffixes"])
    include_gsms = set(desc.get("include_gsms", []))
    exclude_gsms = set(desc.get("exclude_gsms", []))
    entries: list[dict[str, Any]] = []
    seen_urls: dict[str, int] = {}
    for sample in samples:
        gsm = sample["gsm"]
        if include_gsms and gsm not in include_gsms:
            continue
        if gsm in exclude_gsms:
            continue
        for raw_url in sample["urls"]:
            url = _quote_url(raw_url)
            parsed = urllib.parse.urlsplit(url)
            host = (parsed.hostname or "").lower()
            if host not in {"ftp.ncbi.nlm.nih.gov", "www.ncbi.nlm.nih.gov", "ncbi.nlm.nih.gov"}:
                raise BulkError(f"GEO {series} 样本文件地址主机不在允许列表内：{_display_url(url)}")
            if not parsed.path.startswith("/geo/samples/"):
                raise BulkError(f"GEO {series} 样本文件地址不是样本级 GEO 路径：{_display_url(url)}")
            filename = urllib.parse.unquote(parsed.path.rsplit("/", 1)[-1])
            if not filename or not filename.lower().endswith(include_suffixes):
                continue
            if url in seen_urls:
                continue
            size = _probe_size(opener, url, timeout, cache)
            seen_urls[url] = size
            entries.append({
                "relpath": f"{gsm}/{filename}",
                "url": url,
                "size_bytes": size,
            })
    return _finalize(
        "geo", desc, cid, entries,
        label=f"GEO · {series}",
        source=f"runtime:geo:{series}",
        summary=f"GEO {series} 样本级补充文件（SOFT 解析，逐文件 HEAD 大小）",
    )


def _probe_size(opener: Any, url: str, timeout: float, cache: dict[str, Any] | None) -> int:
    key = "head:" + url
    if cache is not None and key in cache:
        return cache[key]

    def load() -> int:
        try:
            resp = _http_request(opener, url, method="HEAD", timeout=timeout, retries=2)
            size = _header_int(resp.headers, "Content-Length")
            if size is not None:
                return size
        except _HTTPStatusError as exc:
            if exc.status not in {403, 405, 501}:
                raise
        resp = _http_request(
            opener, url, method="GET",
            headers={"Range": "bytes=0-0"}, timeout=timeout, retries=2, max_bytes=1024,
        )
        content_range = str(_header(resp.headers, "Content-Range") or "").strip()
        match = re.fullmatch(r"bytes\s+0-0/(\d+)", content_range)
        if not match:
            raise BulkError(f"无法确认文件大小（缺少有效的 Content-Length/Content-Range）：{_display_url(url)}")
        return int(match.group(1))

    size = load()
    if cache is not None:
        cache[key] = size
    return size


class _CatlasParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.rows: list[dict[str, Any]] = []
        self.row: dict[str, Any] | None = None
        self.in_name = False
        self.name_parts: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attr = {key: (value or "") for key, value in attrs}
        if tag == "tr":
            classes = attr.get("class", "").split()
            self.row = {"href": None, "name": None, "size": None} if "file" in classes else None
        elif self.row is not None and tag == "a" and self.row["href"] is None:
            self.row["href"] = attr.get("href") or None
        elif self.row is not None and tag == "span" and "name" in attr.get("class", "").split():
            self.in_name = True
            self.name_parts = []
        elif self.row is not None and tag == "td" and "data-order" in attr:
            value = attr.get("data-order", "").strip()
            if value.isdigit() and self.row["size"] is None:
                self.row["size"] = int(value)

    def handle_data(self, data: str) -> None:
        if self.in_name:
            self.name_parts.append(data)

    def handle_endtag(self, tag: str) -> None:
        if tag == "span" and self.in_name and self.row is not None:
            self.row["name"] = "".join(self.name_parts).strip()
            self.in_name = False
        elif tag == "tr" and self.row is not None:
            if self.row["name"] and self.row["href"] and self.row["size"] is not None:
                self.rows.append(self.row)
            self.row = None


def _catlas_filename(display_name: str) -> str:
    # The directory UI shows human-readable names with parentheses/spaces; the
    # actual downloadable files replace whitespace with underscores and strip
    # parentheses, keeping their contents (e.g. "Alveolar Type 2 (Immune)"
    # -> "Alveolar_Type_2_Immune").
    return re.sub(r"\s+", "_", display_name.replace("(", "").replace(")", "")).strip()


def _resolve_catlas(
    desc: Mapping[str, Any], cid: str, opener: Any, timeout: float, cache: dict[str, Any] | None
) -> dict[str, Any]:
    base_url = desc["base_url"]
    key = "catlas:" + base_url

    def load_rows() -> list[dict[str, Any]]:
        resp = _http_request(opener, base_url, timeout=timeout)
        try:
            html = resp.body.decode("utf-8", "replace")
        except Exception as exc:
            raise BulkError("CATlas 目录页面无法解码") from exc
        parser = _CatlasParser()
        try:
            parser.feed(html)
            parser.close()
        except Exception as exc:
            raise BulkError("CATlas 目录页面无法解析") from exc
        if not parser.rows:
            raise BulkError("CATlas 目录页面没有可识别的文件条目")
        return parser.rows

    rows = _cached(cache, key, load_rows)
    suffixes = tuple(desc["include_suffixes"])
    entries: list[dict[str, Any]] = []
    for row in rows:
        display = str(row.get("name") or "").strip()
        if not display or not display.lower().endswith(suffixes):
            continue
        filename = _catlas_filename(display)
        if not filename or not filename.lower().endswith(suffixes):
            raise BulkError(f"CATlas 文件名规范化后不符合筛选条件：{_safe_text(display, 100)}")
        encoded = urllib.parse.quote(filename, safe="._-")
        entries.append({
            "relpath": filename,
            "url": base_url + encoded,
            "size_bytes": int(row["size"]),
        })
    segment = [part for part in urllib.parse.urlsplit(base_url).path.split("/") if part]
    directory = segment[-1] if segment else "目录"
    return _finalize(
        "catlas", desc, cid, entries,
        label=f"CATlas · {directory}",
        source=f"runtime:catlas:{_descriptor_digest(desc)}",
        summary=f"CATlas 官方目录 {directory}（按目录精确大小与规范化文件名）",
    )


def safe_name(value: Any, limit: int = 100) -> str:
    return _safe_text(value, limit)


def resolve_bulk_source(
    descriptor: Any,
    component_id: str,
    *,
    opener: Any,
    timeout: float = DEFAULT_TIMEOUT,
    local_accessions: Iterable[str] | None = None,
    cache: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Resolve a validated ``bulk_source`` into static-manifest-shaped rows.

    The returned mapping has ``rows`` (component_id/path/url/size_bytes/sha256),
    ``file_count``, ``bytes_total``, ``provider``, ``label``, ``source`` and
    ``summary``.  File count and total bytes are compared with the descriptor's
    ``expected_file_count`` and ``expected_bytes``; any mismatch raises
    :class:`BulkError` before the engine starts writing files.
    """
    desc = validate_bulk_descriptor(descriptor)
    cid = str(component_id or "").strip()
    if not cid or any(ord(ch) < 32 for ch in cid) or any(ch in cid for ch in '/\\:') or cid in {".", ".."}:
        raise BulkError(f"组件 ID 不适合作为下载路径：{_safe_text(component_id, 80)}")
    if cache is None:
        cache = {}
    provider = desc["provider"]
    if provider == "pride":
        return _resolve_pride(desc, cid, opener, timeout, cache)
    if provider == "encode":
        local = {str(item).strip().upper() for item in (local_accessions or set())}
        return _resolve_encode(desc, cid, opener, timeout, cache, local)
    if provider == "gdc":
        return _resolve_gdc(desc, cid, opener, timeout, cache)
    if provider == "geo":
        return _resolve_geo(desc, cid, opener, timeout, cache)
    return _resolve_catlas(desc, cid, opener, timeout, cache)
