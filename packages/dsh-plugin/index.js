/**
 * Host half of the OmicsDS DSH plugin.
 * Thin bridge: serve read-only catalog data to the browser panel and proxy
 * "create library" / "register library" to the local `omicsds` CLI.
 * No data files are written directly here.
 */
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const API = '/omicsds/api';

function normalizePluginUrl(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim().replace(/^git\+/, '').replace(/\.git$/, '');
  return /^https?:\/\/\S+$/.test(trimmed) ? trimmed : '';
}

function readPluginMeta() {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(here, 'package.json'), 'utf8'));
    const repository = manifest.repository;
    const repositoryUrl = normalizePluginUrl(
      typeof repository === 'string' ? repository : repository && repository.url,
    );
    const bugs = manifest.bugs;
    const issuesUrl = normalizePluginUrl(typeof bugs === 'string' ? bugs : bugs && bugs.url);
    return {
      version: typeof manifest.version === 'string' ? manifest.version : '',
      repositoryUrl,
      issuesUrl,
    };
  } catch {
    return { version: '', repositoryUrl: '', issuesUrl: '' };
  }
}
const pluginMeta = readPluginMeta();
const pluginVersion = pluginMeta.version;

// The feedback mailbox is stored XOR-encoded, matching client.js, so it is
// not discoverable by a plain email regex in the published plugin sources.
const FEEDBACK_EMAIL_DATA = [101, 71, 67, 73, 89, 110, 121, 106, 27, 28, 25, 4, 73, 69, 71];
const FEEDBACK_EMAIL_ADDRESS = String.fromCharCode(...FEEDBACK_EMAIL_DATA.map((code) => code ^ 42));

function launchNativeMailto(url) {
  return new Promise((resolve, reject) => {
    let command;
    let args;
    if (process.platform === 'win32') {
      command = 'rundll32.exe';
      args = ['url.dll,FileProtocolHandler', url];
    } else if (process.platform === 'darwin') {
      command = 'open';
      args = [url];
    } else {
      command = 'xdg-open';
      args = [url];
    }
    let child;
    try {
      child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    } catch (err) {
      reject(err);
      return;
    }
    let settled = false;
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve();
    });
  });
}

// Hard dependency: DSH only calls apply once the HTTP carrier is available.
export const inject = ['webServer'];

function resolveHome(config = {}) {
  if (config && typeof config.home === 'string' && config.home.trim()) return path.resolve(config.home.trim());
  if (process.env.OMICSDS_HOME) return path.resolve(process.env.OMICSDS_HOME);
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'OmicsDS');
  }
  return path.join(os.homedir(), '.local', 'share', 'omicsds');
}

function isExecutableFile(file) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findExecutableOnPath(command) {
  const dirs = (process.env.PATH || '')
    .split(path.delimiter)
    .map((part) => part.trim().replace(/^"+|"+$/g, ''))
    .filter(Boolean);
  const extensions = process.platform === 'win32'
    ? (path.extname(command)
      ? ['']
      : (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean).map((ext) => ext.toLowerCase()))
    : [''];
  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, `${command}${ext}`);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

function resolveCli(config = {}) {
  const candidates = [];
  if (config && typeof config.cli === 'string' && config.cli.trim()) candidates.push(config.cli.trim());
  if (process.env.OMICSDS_CLI) candidates.push(process.env.OMICSDS_CLI);
  // Development convenience: the plugin lives at <repo>/packages/dsh-plugin.
  const repoRoot = path.resolve(here, '..', '..');
  if (process.platform === 'win32') candidates.push(path.join(repoRoot, '.venv', 'Scripts', 'omicsds.exe'));
  else candidates.push(path.join(repoRoot, '.venv', 'bin', 'omicsds'));
  candidates.push('omicsds');
  for (const c of candidates) {
    if (path.isAbsolute(c) || c.includes(path.sep) || c.includes('/') || c.includes('\\')) {
      if (isExecutableFile(c)) return c;
    } else {
      const found = findExecutableOnPath(c);
      if (found) return found;
    }
  }
  return null;
}

function callCli(cli, args, home, timeout = 120000, onStart = null) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = execFile(cli, args, {
        cwd: here,
        env: { ...process.env, OMICSDS_HOME: home, PYTHONUTF8: '1' },
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
        timeout,
        windowsHide: true,
      }, (err, stdout, stderr) => {
        if (err) {
          if (stderr && !err.stderr) err.stderr = stderr;
          if (stdout && !err.stdout) err.stdout = stdout;
          reject(err);
          return;
        }
        resolve(stdout);
      });
    } catch (err) {
      reject(err);
      return;
    }
    if (typeof onStart === 'function') {
      try { onStart(child); } catch { /* pid recording is best-effort */ }
    }
  });
}

function readCache(home) {
  try {
    const text = fs.readFileSync(path.join(home, 'catalog.json'), 'utf8');
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let value = n;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return index === 0 ? `${value.toFixed(0)} B` : `${value.toFixed(2)} ${units[index]}`;
}

function sendJson(res, status, obj) {
  try {
    if (res.writableEnded) return;
    const body = JSON.stringify(obj);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(body);
  } catch {
    /* response may already be closed */
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(new Error(`invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function readComponentDownloads(datasetDir, componentId, offset, limit) {
  const file = path.join(datasetDir, 'downloads.tsv');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    throw new Error('该组件没有可读取的 downloads.tsv 清单，请刷新目录');
  }
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const header = (lines[0] || '').split('\t').map((cell) => cell.trim());
  const col = {
    component_id: header.indexOf('component_id'),
    path: header.indexOf('path'),
    url: header.indexOf('url'),
    size_bytes: header.indexOf('size_bytes'),
    sha256: header.indexOf('sha256'),
  };
  if (col.component_id < 0 || col.path < 0 || col.url < 0) {
    throw new Error('downloads.tsv 表头不合法，请刷新目录');
  }
  const rows = [];
  let total = 0;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    const cells = line.split('\t');
    if (cells[col.component_id] !== componentId) continue;
    total += 1;
    if (total <= offset || rows.length >= limit) continue;
    const rawSize = col.size_bytes >= 0 ? String(cells[col.size_bytes] || '').trim() : '';
    rows.push({
      path: String(cells[col.path] || ''),
      size_bytes: /^[0-9]+$/.test(rawSize) ? Number(rawSize) : null,
      sha256: col.sha256 >= 0 ? String(cells[col.sha256] || '').trim() : '',
    });
  }
  return {
    component_id: componentId,
    total,
    offset,
    limit,
    has_more: offset + rows.length < total,
    rows,
  };
}

function isWithinPath(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function isSafePathSegment(value) {
  const text = String(value || '');
  if (!text || text === '.' || text === '..' || text.endsWith('.') || text.endsWith(' ')) return false;
  if (/[\\/\0<>:"|?*\x00-\x1f]/.test(text)) return false;
  return true;
}

function resolveOpenFolder(catalog, body) {
  const libraryId = String(body?.library_id || '').trim();
  const datasetId = String(body?.dataset_id || '').trim();
  const componentId = String(body?.component_id || '').trim();
  if (!libraryId || !datasetId) throw new Error('缺少数据集所属库或数据集 ID');
  if (!catalog) throw new Error('目录缓存不可用，请先刷新');
  const lib = (catalog.libraries || []).find((item) => item.id === libraryId);
  if (!lib) throw new Error('找不到数据集所属库，请先刷新目录');
  if (!lib.online) throw new Error('库当前离线，无法打开文件夹');
  const dataset = (catalog.datasets || []).find((item) => item.library_id === libraryId && item.dataset_id === datasetId);
  if (!dataset) throw new Error('找不到该数据集，请先刷新目录');
  if (!dataset.relative_path) throw new Error('该数据集缺少登记路径');
  const components = dataset.components || [];
  const active = components.filter((item) => item.bundle_id
    && (item.local_status === 'downloaded' || item.local_status === 'partial'));
  let component = null;
  if (componentId) {
    component = components.find((item) => item.component_id === componentId) || null;
    if (!component) throw new Error('找不到该组件，请先刷新目录');
    if (!component.bundle_id || !(component.local_status === 'downloaded' || component.local_status === 'partial')) {
      throw new Error('该组件没有可打开的本地文件夹');
    }
  }
  const bundleId = component ? component.bundle_id : active[0]?.bundle_id;
  if (!bundleId) throw new Error('该数据集没有可打开的本地数据文件夹');
  if (!isSafePathSegment(bundleId)) throw new Error('bundle ID 不合法，无法打开本地数据文件夹');

  let libraryRoot;
  try {
    libraryRoot = fs.realpathSync(String(lib.path || ''));
  } catch {
    throw new Error('库路径当前不可用');
  }
  const datasetRoot = path.resolve(libraryRoot, String(dataset.relative_path));
  if (!isWithinPath(libraryRoot, datasetRoot)) throw new Error('数据集登记路径不在库目录内');
  let datasetReal;
  try {
    datasetReal = fs.realpathSync(datasetRoot);
  } catch {
    throw new Error('数据集目录当前不可用');
  }
  if (!isWithinPath(libraryRoot, datasetReal)) throw new Error('数据集目录不在库目录内');
  const bundlesRoot = path.resolve(datasetReal, 'bundles');
  const bundleFiles = path.resolve(bundlesRoot, bundleId, 'files');
  if (!isWithinPath(bundlesRoot, bundleFiles) || !isWithinPath(libraryRoot, bundleFiles)) {
    throw new Error('数据目录不在该数据集的 bundle 目录内');
  }
  let filesRoot;
  try {
    filesRoot = fs.realpathSync(bundleFiles);
  } catch {
    throw new Error('数据文件目录不存在或尚未下载');
  }
  try {
    if (!fs.statSync(filesRoot).isDirectory()) throw new Error('not a directory');
  } catch {
    throw new Error('数据文件路径不是文件夹');
  }
  let target = filesRoot;
  if (component) {
    const localDir = String(component.local_dir || '').trim();
    if (localDir) {
      target = path.resolve(filesRoot, localDir);
      if (!isWithinPath(filesRoot, target)) throw new Error('组件目录不在数据文件目录内');
    }
  }

  let resolved;
  try {
    resolved = fs.realpathSync(target);
  } catch {
    throw new Error(component ? '组件文件夹不存在' : '数据集文件夹不存在');
  }
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error('目标路径当前不可访问');
  }
  if (!stat.isDirectory()) throw new Error('目标不是文件夹');
  if (!isWithinPath(libraryRoot, resolved)) throw new Error('目标路径不在库目录内');
  if (!isWithinPath(filesRoot, resolved)) throw new Error('目标路径不在数据文件目录内');
  return resolved;
}

export function apply(ctx, config = {}) {
  const home = resolveHome(config);
  const getCli = () => resolveCli(config);
  const catalogPath = path.join(home, 'catalog.json');
  const registryPath = path.join(home, 'registry.yaml');
  let jobSeq = 0;
  let jobQueue = [];
  let jobRunning = false;
  let currentJob = null;
  let mutationGen = 0;
  let lastFailureAt = 0;
  let downloadQueue = [];
  let activeDownload = null;
  let downloadDisposed = false;
  const WRITE_KINDS = new Set(['edit', 'rename', 'create', 'register', 'restore', 'delete-dataset', 'delete-content', 'trash-purge']);
  const WRITE_SCHEMA = 'omics-write-job/v1';
  const DESTRUCTIVE_WRITE_KINDS = new Set(['delete-dataset', 'delete-content', 'trash-purge']);
  const recoveredWrites = new Map();
  const autoRefreshScheduled = new Set();

  function nowIso() {
    return new Date().toISOString();
  }

  function downloadsDir() {
    return path.join(home, 'download-jobs');
  }

  function safeDownloadId(value) {
    return /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(String(value || ''));
  }

  function jobFileFor(jobId) {
    if (!safeDownloadId(jobId)) return null;
    return path.join(downloadsDir(), `${jobId}.json`);
  }

  function pidFileFor(jobId) {
    const file = jobFileFor(jobId);
    return file ? `${file}.pid` : null;
  }

  function longFsPath(value) {
    const abs = path.resolve(String(value || ''));
    if (process.platform === 'win32' && !abs.startsWith('\\\\?\\')) return `\\\\?\\${abs}`;
    return abs;
  }

  async function removeDirTree(dir) {
    if (!dir) return true;
    // Windows may keep a file handle open for a short time after the worker
    // process exits. Retry instead of silently returning success with stale
    // `.part` files and no job record left to clean them up.
    for (let attempt = 0; attempt < 15; attempt += 1) {
      try {
        fs.rmSync(longFsPath(dir), { recursive: true, force: true, maxRetries: 3 });
        return true;
      } catch { /* retry below */ }
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        return true;
      } catch { /* retry below */ }
      if (!fs.existsSync(dir) && !fs.existsSync(longFsPath(dir))) return true;
      if (attempt < 14) await sleepMs(Math.min(500, 100 * (attempt + 1)));
    }
    return !fs.existsSync(dir) && !fs.existsSync(longFsPath(dir));
  }

  function jobStagingDir(job) {
    if (!job?.library_root || !job?.id) return null;
    const root = path.resolve(String(job.library_root));
    const target = path.resolve(root, 'staging', 'downloads', String(job.id));
    if (!isWithinPath(root, target)) return null;
    return target;
  }

  function sleepMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function waitUntil(predicate, timeoutMs = 6000, intervalMs = 50) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return true;
      await sleepMs(intervalMs);
    }
    return predicate();
  }

  function readJsonFile(file) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return null;
    }
  }

  function atomicWriteJsonFile(file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
  }

  function writeJobsDir() {
    return path.join(home, 'write-jobs');
  }

  function safeWriteJobId(value) {
    return /^job-[1-9]\d*$/.test(String(value || ''));
  }

  function writeRecordFile(jobId) {
    if (!safeWriteJobId(jobId)) return null;
    return path.join(writeJobsDir(), `${jobId}.json`);
  }

  function validWriteRecord(record, expectedId = null) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
    if (record.schema !== WRITE_SCHEMA) return false;
    if (!safeWriteJobId(record.id)) return false;
    if (expectedId && record.id !== expectedId) return false;
    if (!WRITE_KINDS.has(record.kind)) return false;
    if (!Array.isArray(record.args) || !record.args.every((item) => typeof item === 'string')) return false;
    return true;
  }

  function normalizeLibraryIds(value) {
    if (!Array.isArray(value)) return null;
    const ids = [...new Set(value.map((item) => String(item || '').trim()).filter(Boolean))];
    return ids.length ? ids : null;
  }

  function persistWriteRecord(record) {
    const file = writeRecordFile(record?.id);
    if (!file) throw new Error('写任务 ID 不合法');
    atomicWriteJsonFile(file, record);
  }

  function deleteWriteRecordFile(jobId) {
    const file = writeRecordFile(jobId);
    if (!file) return;
    try {
      fs.unlinkSync(file);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  }

  function publicPendingWrite(record) {
    if (!record) return null;
    const processAlive = record.status === 'running' && Boolean(record.pid) && pidAlive(record.pid);
    return {
      id: record.id,
      kind: record.kind,
      library_id: record.library_id ?? null,
      dataset_id: record.dataset_id ?? null,
      component_id: record.component_id ?? null,
      trash_id: record.trash_id ?? null,
      library_ids: Array.isArray(record.library_ids) ? [...record.library_ids] : [],
      name: record.name ?? null,
      created_at: record.created_at || null,
      started_at: record.started_at || null,
      status: record.status || 'interrupted',
      process_alive: processAlive,
      error: record.error ?? null,
    };
  }

  function refreshRecoveredWrites() {
    for (const [id, record] of recoveredWrites) {
      if (record.status !== 'running') continue;
      if (record.pid && pidAlive(record.pid)) continue;
      const next = { ...record, status: 'interrupted' };
      try { persistWriteRecord(next); } catch { /* keep the in-memory pending record visible */ }
      recoveredWrites.set(id, next);
    }
  }

  function pendingWritesSnapshot() {
    refreshRecoveredWrites();
    return [...recoveredWrites.values()]
      .map(publicPendingWrite)
      .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
  }

  function recoverInterruptedWrites() {
    let names = [];
    try {
      names = fs.readdirSync(writeJobsDir()).filter((name) => name.endsWith('.json'));
    } catch {
      return;
    }
    for (const name of names) {
      const match = /^(job-([1-9]\d*))\.json$/.exec(name);
      if (!match) continue;
      const id = match[1];
      const numeric = Number(match[2]);
      // Never reuse a persisted id, even if that file is stale or invalid.
      if (Number.isSafeInteger(numeric)) jobSeq = Math.max(jobSeq, numeric);
      const record = readJsonFile(path.join(writeJobsDir(), name));
      if (!validWriteRecord(record, id)) continue;
      if (record.status === 'done' || record.status === 'failed') {
        try { deleteWriteRecordFile(id); } catch { /* ignore stale residue */ }
        continue;
      }
      if (!['queued', 'running', 'interrupted'].includes(record.status)) continue;
      let next = { ...record };
      if (record.status === 'queued') {
        next = { ...next, status: 'interrupted' };
      } else if (record.status === 'running' && (!record.pid || !pidAlive(record.pid))) {
        next = { ...next, status: 'interrupted' };
      }
      if (next.status !== record.status) {
        try { persistWriteRecord(next); } catch { /* still expose it in this session */ }
      }
      recoveredWrites.set(id, next);
    }
  }

  function writeRecordFromRequest(kind, args, meta, jobId, createdAt) {
    return {
      schema: WRITE_SCHEMA,
      id: jobId,
      kind,
      reason: 'write',
      args: [...args],
      timeout: meta.timeout || 10 * 60 * 1000,
      library_id: meta.library_id || null,
      dataset_id: meta.dataset_id || null,
      component_id: meta.component_id || null,
      trash_id: meta.trash_id || null,
      library_ids: normalizeLibraryIds(meta.library_ids),
      name: meta.name || null,
      created_at: createdAt,
      started_at: null,
      finished_at: null,
      status: 'queued',
      error: null,
      warnings: [],
      output_library_id: null,
      pid: null,
    };
  }

  function writeRecordForQueueItem(next) {
    return writeRecordFromRequest(
      next.kind,
      Array.isArray(next.args) ? next.args : [],
      next,
      `job-${next.id}`,
      next.created_at || nowIso(),
    );
  }

  function markWriteRunning(next) {
    const jobId = `job-${next.id}`;
    const existing = readJsonFile(writeRecordFile(jobId));
    const base = validWriteRecord(existing, jobId) ? existing : writeRecordForQueueItem(next);
    const stamp = nowIso();
    persistWriteRecord({
      ...base,
      schema: WRITE_SCHEMA,
      id: jobId,
      kind: next.kind,
      reason: 'write',
      args: Array.isArray(next.args) ? [...next.args] : [...base.args],
      timeout: next.timeout || base.timeout || 10 * 60 * 1000,
      library_id: next.library_id ?? base.library_id ?? null,
      dataset_id: next.dataset_id ?? base.dataset_id ?? null,
      component_id: next.component_id ?? base.component_id ?? null,
      trash_id: next.trash_id ?? base.trash_id ?? null,
      library_ids: normalizeLibraryIds(next.library_ids ?? base.library_ids),
      name: next.name ?? base.name ?? null,
      created_at: base.created_at || next.created_at || stamp,
      started_at: stamp,
      finished_at: null,
      status: 'running',
      error: null,
      warnings: [],
      output_library_id: null,
      pid: null,
    });
  }

  function recordWritePid(next, pid) {
    const jobId = `job-${next.id}`;
    const record = readJsonFile(writeRecordFile(jobId));
    if (!validWriteRecord(record, jobId) || record.status !== 'running') return;
    if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) return;
    try {
      persistWriteRecord({ ...record, pid: Number(pid) });
    } catch { /* best-effort pid recording */ }
  }

  function readDownloadJobs() {
    let names = [];
    try {
      names = fs.readdirSync(downloadsDir()).filter((name) => name.endsWith('.json'));
    } catch {
      return [];
    }
    const jobs = [];
    for (const name of names) {
      const job = readJsonFile(path.join(downloadsDir(), name));
      if (!job || typeof job !== 'object') continue;
      if (job.schema !== 'omics-download-job/v1' || !safeDownloadId(job.id)) continue;
      if (`${job.id}.json` !== name) continue;
      if (!Array.isArray(job.component_ids) || !job.component_ids.length) continue;
      jobs.push(job);
    }
    jobs.sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
    return jobs;
  }

  function readDownloadJob(jobId) {
    const file = jobFileFor(jobId);
    if (!file) return null;
    return readJsonFile(file);
  }

  function writeDownloadJob(job) {
    const file = jobFileFor(job?.id);
    if (!file) throw new Error('下载任务 ID 不合法');
    atomicWriteJsonFile(file, job);
  }

  function publicDownloadJob(job) {
    if (!job) return null;
    const progress = job.progress && typeof job.progress === 'object' ? job.progress : {};
    return {
      id: job.id,
      library_id: job.library_id || null,
      dataset_id: job.dataset_id || '',
      component_ids: Array.isArray(job.component_ids) ? [...job.component_ids] : [],
      status: job.status || 'queued',
      created_at: job.created_at || null,
      started_at: job.started_at || null,
      updated_at: job.updated_at || null,
      finished_at: job.finished_at || null,
      error: job.error || null,
      resumable: job.resumable !== false,
      proxy: job.proxy || null,
      refresh_status: job.refresh_status ?? null,
      refresh_error: job.refresh_error ?? null,
      refresh_updated_at: job.refresh_updated_at ?? null,
      progress: {
        files_total: Number(progress.files_total) || 0,
        files_done: Number(progress.files_done) || 0,
        bytes_total: Number.isFinite(Number(progress.bytes_total)) ? Number(progress.bytes_total) : null,
        bytes_done: Number(progress.bytes_done) || 0,
        current_file: progress.current_file || null,
        current_bytes: Number(progress.current_bytes) || 0,
        current_total: Number.isFinite(Number(progress.current_total)) ? Number(progress.current_total) : null,
        percent: Number.isFinite(Number(progress.percent)) ? Number(progress.percent) : null,
        phase: progress.phase || null,
        phase_detail: progress.phase_detail || '',
      },
      preflight: job.preflight && typeof job.preflight === 'object' ? {
        required_bytes: Number.isFinite(Number(job.preflight.required_bytes)) ? Number(job.preflight.required_bytes) : null,
        free_bytes: Number.isFinite(Number(job.preflight.free_bytes)) ? Number(job.preflight.free_bytes) : null,
        all_sizes_known: job.preflight.all_sizes_known !== false,
      } : null,
      warnings: Array.isArray(job.warnings) ? job.warnings.map(String).slice(0, 10) : [],
    };
  }

  function isDownloadableComponent(component) {
    return Boolean(component) && (Number(component.download_file_count) > 0 || component.download_bulk_ready === true);
  }

  function ensureDownloadSpace(library, components) {
    let required = 0;
    let allKnown = true;
    for (const component of components) {
      if (!component) continue;
      const expected = Number(component.download_expected_bytes);
      if (Number.isFinite(expected) && expected > 0) {
        required += expected;
        if (component.download_bulk_ready === true || component.download_size_complete) continue;
        if (Number(component.download_file_count) > 0) allKnown = false;
        continue;
      }
      const known = Number(component.download_bytes);
      if (Number.isFinite(known) && known > 0) {
        required += known;
        allKnown = false;
      } else {
        allKnown = false;
      }
    }
    if (!(required > 0)) return;
    let free = null;
    try {
      const stat = fs.statfsSync(String(library?.path || ''));
      free = Number(stat.bsize) * Number(stat.bavail);
    } catch {
      return;
    }
    if (!Number.isFinite(free)) return;
    if (required > free) {
      throw new Error(
        `目标磁盘空间不足：${allKnown ? '需要' : '已知需要至少'} ${formatBytes(required)}（${required} 字节），`
        + `可用 ${formatBytes(free)}（${free} 字节）；已中止，未开始下载`,
      );
    }
  }

  function downloadJobSnapshots() {
    return readDownloadJobs().map(publicDownloadJob);
  }

  function pidAlive(pid) {
    const n = Number(pid);
    if (!Number.isInteger(n) || n <= 0) return false;
    try {
      process.kill(n, 0);
      return true;
    } catch (err) {
      return err?.code === 'EPERM';
    }
  }

  function readWorkerPid(jobId) {
    try {
      const pid = Number(fs.readFileSync(pidFileFor(jobId), 'utf8').trim());
      return Number.isInteger(pid) && pid > 0 ? pid : null;
    } catch {
      return null;
    }
  }

  function removeWorkerPid(jobId) {
    try { fs.unlinkSync(pidFileFor(jobId)); } catch { /* already gone */ }
  }

  function stopRequestFileFor(jobId) {
    const file = jobFileFor(jobId);
    return file ? `${file}.stop` : null;
  }

  function removeStopRequest(jobId) {
    const file = stopRequestFileFor(jobId);
    if (!file) return;
    try { fs.unlinkSync(file); } catch { /* already gone */ }
  }

  function writeStopRequest(jobId, mode) {
    const file = stopRequestFileFor(jobId);
    if (!file) throw new Error('下载任务 ID 不合法');
    fs.mkdirSync(downloadsDir(), { recursive: true });
    fs.writeFileSync(file, mode === 'pause' ? 'pause' : 'cancel', 'utf8');
  }

  function isCommittingJob(job) {
    return job?.progress?.phase === 'committing';
  }

  async function waitForDownloadCommit(jobId, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const latest = readDownloadJob(jobId);
      if (latest?.status === 'done') return { done: true, job: latest };
      const active = activeDownload?.id === jobId;
      if (!active) {
        if (!latest || !isCommittingJob(latest)) return { done: false, job: latest };
      }
      if (Date.now() >= deadline) break;
      await sleepMs(100);
    }
    const latest = readDownloadJob(jobId);
    if (latest?.status === 'done') return { done: true, job: latest };
    if (activeDownload?.id === jobId || isCommittingJob(latest)) {
      throw new Error('任务正在完成最后写入，请稍后重试');
    }
    return { done: false, job: latest };
  }

  function maybeScheduleDownloadRefresh(job) {
    if (!job || job.status !== 'done') return false;
    if (job.refresh_status !== 'failed' && job.refresh_status !== 'pending') return false;
    if (!safeDownloadId(job.id)) return false;
    if (autoRefreshScheduled.has(job.id)) return false;
    // One automatic attempt per job id in this Host process. A failed refresh
    // leaves refresh_status failed/pending for a manual retry, never a loop.
    autoRefreshScheduled.add(job.id);
    requestRefresh('download-refresh', {});
    return true;
  }

  function schedulePendingDownloadRefreshes() {
    const jobs = readDownloadJobs();
    const present = new Set(jobs.map((job) => job.id));
    for (const id of [...autoRefreshScheduled]) {
      if (!present.has(id)) autoRefreshScheduled.delete(id);
    }
    for (const job of jobs) maybeScheduleDownloadRefresh(job);
  }

  function settleDownloadRefreshAfterSuccess(startedAt) {
    const startedMs = Date.parse(startedAt || '');
    if (!Number.isFinite(startedMs)) return;
    for (const listed of readDownloadJobs()) {
      if (listed.status !== 'done') continue;
      if (listed.refresh_status !== 'failed' && listed.refresh_status !== 'pending') continue;
      const finishedMs = Date.parse(listed.finished_at || listed.updated_at || listed.created_at || '');
      if (!Number.isFinite(finishedMs) || finishedMs > startedMs) continue;
      const latest = readDownloadJob(listed.id) || listed;
      if (latest.status !== 'done') continue;
      if (latest.refresh_status !== 'failed' && latest.refresh_status !== 'pending') continue;
      try {
        writeDownloadJob({
          ...latest,
          refresh_status: 'done',
          refresh_error: '',
          refresh_updated_at: nowIso(),
        });
      } catch { /* a later manual refresh can try again */ }
    }
  }

  function markDownloadFailed(jobId, message) {
    const job = readDownloadJob(jobId);
    if (!job || job.status === 'done' || job.status === 'failed') return;
    const stamp = nowIso();
    writeDownloadJob({
      ...job,
      status: 'failed',
      resumable: true,
      error: String(message || '下载进程异常退出').slice(0, 500),
      finished_at: stamp,
      updated_at: stamp,
    });
  }

  function activeDownloadJobs() {
    return readDownloadJobs().filter((job) => ['queued', 'running', 'paused'].includes(job.status));
  }

  function hasActiveDownloadFor(libraryId, datasetId, componentIds = null, excludeJobId = null) {
    const wanted = componentIds ? new Set(componentIds.map(String)) : null;
    return activeDownloadJobs().some((job) => {
      if (excludeJobId && job.id === excludeJobId) return false;
      if (String(job.library_id || '') !== String(libraryId || '')) return false;
      if (String(job.dataset_id || '') !== String(datasetId || '')) return false;
      if (!wanted) return true;
      return (job.component_ids || []).some((id) => wanted.has(String(id)));
    });
  }

  function downloadWorkerCommand(cli, args) {
    if (process.platform === 'win32' && path.basename(cli).toLowerCase() === 'omicsds.exe') {
      const python = path.join(path.dirname(cli), 'python.exe');
      if (fs.existsSync(python)) {
        // Avoid the Windows console-script launcher: it spawns a second
        // process, so killing the launcher can leave the Python worker alive
        // and holding staging file handles for a long time.
        return { command: python, args: ['-m', 'omicsds', ...args] };
      }
    }
    return { command: cli, args };
  }

  function spawnDownload(jobId) {
    if (downloadDisposed || activeDownload) return;
    const job = readDownloadJob(jobId);
    if (!job) return;
    if (['done', 'failed', 'paused', 'cancelled'].includes(job.status)) return;
    const cli = getCli();
    if (!cli) {
      markDownloadFailed(jobId, '未找到 omicsds CLI，无法下载');
      return;
    }
    const file = jobFileFor(jobId);
    if (!file || !job.library_root || !job.dataset_id) {
      markDownloadFailed(jobId, '下载任务信息不完整');
      return;
    }
    removeStopRequest(jobId);
    const args = ['download', String(job.dataset_id), '--library', String(job.library_root), '--job-file', file, '--json'];
    let child;
    try {
      const worker = downloadWorkerCommand(cli, args);
      child = spawn(worker.command, worker.args, {
        cwd: here,
        env: { ...process.env, OMICSDS_HOME: home, PYTHONUTF8: '1' },
        // The worker owns its persistent job file and does not depend on the
        // browser panel staying open. Detach it so page switches, panel
        // reloads, or a normal DSH exit cannot terminate an in-flight download.
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch (err) {
      markDownloadFailed(jobId, `无法启动下载进程：${err?.message || String(err)}`);
      return;
    }
    child.unref?.();
    activeDownload = { id: jobId, child, external: false };
    if (child.pid) {
      try {
        fs.mkdirSync(downloadsDir(), { recursive: true });
        fs.writeFileSync(pidFileFor(jobId), String(child.pid), 'utf8');
      } catch { /* resume can still be driven by job file */ }
    }
    child.on('error', (err) => finishDownload(jobId, null, `无法启动下载进程：${err?.message || String(err)}`));
    child.on('exit', (code, signal) => finishDownload(jobId, code, `下载进程已退出（${signal || `代码 ${code}`}）`));
  }

  function markDownloadCleanupFailed(jobId, fallbackJob = null) {
    const stamp = nowIso();
    const message = '已终止下载，但未完成分片清理失败；任务已保留，请稍后再次删除该记录以重试清理。';
    const current = readDownloadJob(jobId) || fallbackJob;
    if (current) {
      try {
        writeDownloadJob({
          ...current, status: 'failed', resumable: false, error: message, finished_at: stamp, updated_at: stamp,
        });
      } catch { /* keep the original record if it cannot be rewritten */ }
    }
    return message;
  }

  async function finalizeDownloadStop(jobId, mode, fallbackJob = null) {
    try {
      const job = readDownloadJob(jobId) || fallbackJob;
      // A worker that reached the commit phase may finish and write status
      // "done" after a stop was requested. Never delete that completed result.
      if (job && job.status === 'done') {
        maybeScheduleDownloadRefresh(job);
        return job;
      }
      if (mode === 'pause') {
        if (job && !['done', 'failed', 'paused', 'cancelled'].includes(job.status)) {
          const stamp = nowIso();
          const paused = {
            ...job, status: 'paused', resumable: true, error: null, finished_at: stamp, updated_at: stamp,
          };
          try {
            writeDownloadJob(paused);
            return paused;
          } catch { /* the persisted running job will be offered for recovery next time */ }
        }
        return job;
      }
      if (mode === 'cancel') {
        const stage = job ? jobStagingDir(job) : null;
        if (stage) {
          const cleaned = await removeDirTree(stage);
          if (!cleaned) throw new Error(markDownloadCleanupFailed(jobId, job));
        }
        const file = jobFileFor(jobId);
        if (file) {
          try {
            fs.unlinkSync(file);
          } catch (err) {
            if (err?.code !== 'ENOENT') throw new Error(markDownloadCleanupFailed(jobId, job));
          }
        }
        autoRefreshScheduled.delete(jobId);
        return null;
      }
      return job;
    } finally {
      removeWorkerPid(jobId);
      removeStopRequest(jobId);
    }
  }

  function finishDownload(jobId, code, reason) {
    if (!activeDownload || activeDownload.id !== jobId) return;
    const state = activeDownload;
    if (state.external && state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
    if (state.stopMode === 'pause' || state.stopMode === 'cancel') {
      if (state.finalizing) return;
      state.finalizing = true;
      // Keep the download slot occupied until staging cleanup actually
      // finishes, so stopDownload() cannot answer "cleaned" too early.
      finalizeDownloadStop(jobId, state.stopMode, state.job || null)
        .catch((err) => { state.stopError = err?.message || String(err); })
        .finally(() => {
          if (activeDownload === state) activeDownload = null;
          if (!downloadDisposed) pumpDownloads();
        });
      return;
    }
    activeDownload = null;
    removeWorkerPid(jobId);
    removeStopRequest(jobId);
    if (downloadDisposed) return;
    const job = readDownloadJob(jobId);
    if (!state.external && job && !['done', 'failed', 'paused', 'cancelled'].includes(job.status)) {
      markDownloadFailed(jobId, code === 0 ? '下载进程已结束，但未写入完成状态' : (reason || '下载进程异常退出'));
    }
    const latest = readDownloadJob(jobId) || job;
    if (latest?.status === 'done' && (code === 0 || state.external)) maybeScheduleDownloadRefresh(latest);
    pumpDownloads();
  }

  function attachExternalDownload(jobId) {
    if (downloadDisposed || activeDownload) return false;
    const job = readDownloadJob(jobId);
    const pid = readWorkerPid(jobId);
    if (!job || !pid || !pidAlive(pid)) return false;
    const state = { id: jobId, child: null, external: true, pid, timer: null };
    state.timer = setInterval(() => {
      const current = readDownloadJob(jobId);
      const alive = pidAlive(pid);
      if (!alive) {
        clearInterval(state.timer);
        state.timer = null;
        if (activeDownload === state) {
          if (state.stopMode === 'pause' || state.stopMode === 'cancel') {
            if (state.finalizing) return;
            state.finalizing = true;
            finalizeDownloadStop(jobId, state.stopMode, state.job || current || job)
              .catch((err) => { state.stopError = err?.message || String(err); })
              .finally(() => {
                if (activeDownload === state) activeDownload = null;
                if (!downloadDisposed) pumpDownloads();
              });
          } else {
            activeDownload = null;
            removeWorkerPid(jobId);
            removeStopRequest(jobId);
            const latest = readDownloadJob(jobId);
            if (latest && ['queued', 'running'].includes(latest.status)) {
              const stamp = nowIso();
              writeDownloadJob({ ...latest, status: 'queued', error: null, updated_at: stamp });
              downloadQueue.unshift(jobId);
            } else if (latest?.status === 'done') {
              maybeScheduleDownloadRefresh(latest);
            }
            if (!downloadDisposed) pumpDownloads();
          }
        }
        return;
      }
      if (current && ['done', 'failed', 'paused', 'cancelled'].includes(current.status)) {
        clearInterval(state.timer);
        state.timer = null;
        if (activeDownload === state) {
          activeDownload = null;
          removeWorkerPid(jobId);
          removeStopRequest(jobId);
          if (current.status === 'done') maybeScheduleDownloadRefresh(current);
          if (!downloadDisposed) pumpDownloads();
        }
        return;
      }
    }, 500);
    activeDownload = state;
    return true;
  }

  function enqueueDownload(jobId) {
    if (downloadDisposed) return;
    if (activeDownload?.id === jobId || downloadQueue.includes(jobId)) return;
    downloadQueue.push(jobId);
    pumpDownloads();
  }

  function pumpDownloads() {
    if (downloadDisposed || activeDownload) return;
    while (downloadQueue.length) {
      const jobId = downloadQueue.shift();
      const job = readDownloadJob(jobId);
      if (!job || !['queued', 'running'].includes(job.status)) continue;
      spawnDownload(jobId);
      return;
    }
  }

  async function jobLibraryOnline(job) {
    const catalog = readCache(home);
    if (!catalog) return false;
    const libraryId = String(job?.library_id || '');
    const jobRoot = String(job?.library_root || '');
    const libs = Array.isArray(catalog.libraries) ? catalog.libraries : [];
    const lib = (libraryId && libs.find((item) => String(item.id || '') === libraryId))
      || (jobRoot && libs.find((item) => item.path && path.resolve(String(item.path)) === path.resolve(jobRoot)));
    if (!lib || !lib.online) return false;
    // The cached online flag may be stale right after an unplug: verify the
    // marker asynchronously before starting a worker.
    return libraryAvailable(lib);
  }

  async function maybeResumeInterruptedDownloads() {
    if (downloadDisposed) return;
    const jobs = readDownloadJobs();
    for (const job of jobs) {
      // Paused, failed, done and cancelled jobs only change through explicit user action.
      if (!['queued', 'running'].includes(job.status)) continue;
      // Only resume after the plugin is opened (catalog/poll request) for a library
      // currently known to be online. Offline libraries keep their partial jobs.
      if (!(await jobLibraryOnline(job))) continue;
      if (downloadQueue.includes(job.id) || activeDownload?.id === job.id) continue;
      const pid = readWorkerPid(job.id);
      if (pid && pidAlive(pid)) {
        if (job.status === 'running' && attachExternalDownload(job.id)) continue;
      }
      if (pid) removeWorkerPid(job.id);
      if (job.status === 'running') {
        try {
          writeDownloadJob({ ...job, status: 'queued', error: null, updated_at: nowIso() });
        } catch { /* spawn will surface the failure */ }
      }
      enqueueDownload(job.id);
    }
  }

  async function forceKillDownloadState(state) {
    const pid = state.external ? state.pid : state.child?.pid;
    if (process.platform === 'win32' && pid) {
      try {
        await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
      } catch {
        try { process.kill(pid, 'SIGTERM'); } catch { /* already exited */ }
      }
    } else if (pid) {
      try { process.kill(pid, 'SIGTERM'); } catch { /* already exited */ }
    } else if (state.child) {
      try { state.child.kill(); } catch { /* already exited */ }
    }
  }

  async function stopDownload(job, mode) {
    const jobId = job.id;
    if (activeDownload?.id === jobId) {
      const state = activeDownload;
      let latest = readDownloadJob(jobId) || job;
      if (latest.status === 'done') return latest;
      if (isCommittingJob(latest)) {
        // Never interrupt the commit critical section: no stop file and no kill.
        const outcome = await waitForDownloadCommit(jobId);
        if (outcome.done) return outcome.job;
        if (activeDownload?.id !== jobId) {
          if (state.stopError) throw new Error(state.stopError);
          return outcome.job;
        }
        latest = readDownloadJob(jobId) || latest;
      }
      state.stopMode = mode;
      state.job = latest;
      let stopWritten = false;
      try {
        try {
          writeStopRequest(jobId, mode);
          stopWritten = true;
        } catch (err) {
          state.stopMode = undefined;
          state.job = undefined;
          throw new Error(`无法写入停止请求：${err?.message || String(err)}`);
        }
        const cleared = await waitUntil(() => activeDownload?.id !== jobId, 20000);
        if (cleared) {
          if (state.stopError) throw new Error(state.stopError);
          return readDownloadJob(jobId) || null;
        }
        const after = readDownloadJob(jobId) || latest;
        if (after?.status === 'done') return after;
        if (isCommittingJob(after)) {
          // The worker entered the commit critical section before seeing the
          // stop request. Wait for completion; a timeout must not kill it.
          let outcome;
          try {
            outcome = await waitForDownloadCommit(jobId);
          } catch (err) {
            if (activeDownload === state) {
              state.stopMode = undefined;
              state.job = undefined;
            }
            throw err;
          }
          if (outcome.done) return outcome.job;
          if (activeDownload?.id !== jobId) {
            if (state.stopError) throw new Error(state.stopError);
            return outcome.job;
          }
        }
        await forceKillDownloadState(state);
        const clearedAfterKill = await waitUntil(() => activeDownload?.id !== jobId, 20000);
        if (!clearedAfterKill) throw new Error('下载进程未及时响应，请稍后重试');
        if (state.stopError) throw new Error(state.stopError);
        return readDownloadJob(jobId) || null;
      } finally {
        if (stopWritten) removeStopRequest(jobId);
      }
    }
    downloadQueue = downloadQueue.filter((item) => item !== jobId);
    const pid = readWorkerPid(jobId);
    if (pid && pidAlive(pid)) {
      if (process.platform === 'win32') {
        try {
          await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
        } catch {
          try { process.kill(pid, 'SIGTERM'); } catch { /* already exited */ }
        }
      } else {
        try { process.kill(pid, 'SIGTERM'); } catch { /* already exited */ }
      }
      const gone = await waitUntil(() => !pidAlive(pid), 20000);
      if (!gone) throw new Error('下载进程未及时响应，请稍后重试');
    }
    if (mode === 'pause') {
      if (job.status === 'paused') return job;
      if (!['queued', 'running'].includes(job.status)) {
        throw new Error('只有排队中、下载中或已暂停的任务可以暂停');
      }
      removeWorkerPid(jobId);
      removeStopRequest(jobId);
      const stamp = nowIso();
      const paused = { ...job, status: 'paused', resumable: true, error: null, finished_at: stamp, updated_at: stamp };
      writeDownloadJob(paused);
      return paused;
    }
    if (!['queued', 'running', 'paused', 'failed'].includes(job.status)) {
      throw new Error(job.status === 'done' ? '已完成的下载任务不能取消' : '当前下载任务无法取消');
    }
    const finalized = await finalizeDownloadStop(jobId, 'cancel', job);
    return finalized?.status === 'done' ? finalized : null;
  }

  function makeDownloadJob(library, dataset, componentIds) {
    const now = nowIso();
    const id = `dl-${Date.now()}-${randomBytes(4).toString('hex')}`;
    return {
      schema: 'omics-download-job/v1',
      id,
      library_id: library.id,
      library_root: path.resolve(String(library.path || '')),
      dataset_id: dataset.dataset_id,
      component_ids: [...componentIds],
      status: 'queued',
      created_at: now,
      started_at: null,
      updated_at: now,
      finished_at: null,
      error: null,
      resumable: true,
      proxy: null,
      refresh_status: 'pending',
      refresh_error: '',
      progress: {
        files_total: 0, files_done: 0, bytes_total: null, bytes_done: 0,
        current_file: null, current_bytes: 0, current_total: null, percent: null,
        phase: 'queued', phase_detail: '',
      },
      preflight: null,
      warnings: [],
      result: null,
    };
  }

  function snapshotJob(job) {
    if (!job) return null;
    return {
      ...job,
      warnings: Array.isArray(job.warnings) ? [...job.warnings] : [],
    };
  }

  function jobSnapshot() {
    return snapshotJob(currentJob);
  }

  function emptyCatalogState() {
    const cli = getCli();
    return {
      schema: 'omics-catalog/v1',
      generated_at: new Date().toISOString(),
      home,
      libraries: [],
      datasets: [],
      assets: [],
      recycle_bin: [],
      duplicates: [],
      warnings: [],
      ok: true,
      cached: true,
      revision: null,
      background: jobSnapshot(),
      download_jobs: downloadJobSnapshots(),
      pending_writes: pendingWritesSnapshot(),
      cli: { found: !!cli, path: cli || '', home, warning: cli ? null : '未找到 omicsds CLI；仅显示本地缓存。' },
    };
  }

  function pumpJobs() {
    if (jobRunning) return;
    const next = jobQueue.shift();
    if (!next) return;
    jobRunning = true;
    const startGen = mutationGen;
    const isWrite = WRITE_KINDS.has(next.kind);
    currentJob = {
      id: `job-${next.id}`,
      kind: next.kind,
      reason: next.reason || '',
      library_id: next.library_id || null,
      dataset_id: next.dataset_id || null,
      name: next.name || null,
      status: 'running',
      started_at: new Date().toISOString(),
      finished_at: null,
      error: null,
      warnings: [],
      output_library_id: next.output_library_id || null,
    };
    const refreshStartedAt = currentJob.started_at;
    if (isWrite) {
      try { markWriteRunning(next); } catch { /* keep processing; accepted work is already durable */ }
    }
    const cli = getCli();
    const onChild = isWrite ? (child) => recordWritePid(next, child?.pid) : null;
    const run = cli
      ? callCli(cli, next.args, home, next.timeout || 30 * 60 * 1000, onChild)
      : Promise.reject(new Error('未找到 omicsds CLI'));
    run.then((stdout) => {
      let summary = {};
      try { summary = JSON.parse(stdout || '{}'); } catch { /* summary is optional */ }
      const outputLibraryId = summary?.library?.id || currentJob.output_library_id || null;
      currentJob = {
        ...currentJob,
        status: 'done',
        finished_at: new Date().toISOString(),
        warnings: Array.isArray(summary.warnings) ? summary.warnings : [],
        output_library_id: outputLibraryId,
      };
      if (next.kind === 'edit') {
        markMutation();
        if (next.library_id) requestIndex(next.library_id, 'edit');
      } else if (next.kind === 'rename' || next.kind === 'create') {
        markMutation();
      } else if (next.kind === 'register') {
        markMutation();
        requestRefresh('register', { output_library_id: outputLibraryId });
      } else if (next.kind === 'restore' || next.kind === 'delete-dataset' || next.kind === 'delete-content' || next.kind === 'trash-purge') {
        markMutation();
      }
      // A lightweight write landed while a full scan was running: scan once
      // more so its older snapshot can never remain cached.
      if (next.kind === 'refresh' && mutationGen !== startGen && !jobQueue.some((job) => job.kind === 'refresh')) {
        jobQueue.push({ id: ++jobSeq, kind: 'refresh', reason: 'followup', args: ['refresh', '--json'], timeout: 30 * 60 * 1000 });
      }
      if (next.kind === 'refresh') settleDownloadRefreshAfterSuccess(refreshStartedAt);
    }).catch((err) => {
      lastFailureAt = Date.now();
      const detail = String(err?.stderr || err?.message || err).trim();
      currentJob = {
        ...currentJob,
        status: 'failed',
        finished_at: new Date().toISOString(),
        error: detail.slice(0, 500),
      };
    }).finally(() => {
      if (isWrite) {
        // Best-effort cleanup must never rewrite currentJob's completed result.
        try {
          deleteWriteRecordFile(`job-${next.id}`);
        } catch {
          try {
            const jobId = `job-${next.id}`;
            const stale = readJsonFile(writeRecordFile(jobId));
            if (validWriteRecord(stale, jobId)) {
              persistWriteRecord({
                ...stale,
                status: currentJob?.status === 'done' ? 'done' : 'failed',
                finished_at: currentJob?.finished_at || nowIso(),
                error: currentJob?.status === 'failed' ? (currentJob.error || null) : null,
              });
            }
          } catch { /* stale file is ignored or cleaned on the next start */ }
        }
      }
      jobRunning = false;
      pumpJobs();
    });
  }

  function requestRefresh(reason = 'manual', meta = {}) {
    if (jobRunning && currentJob?.kind === 'refresh') return jobSnapshot();
    if (jobQueue.some((job) => job.kind === 'refresh')) return jobSnapshot();
    jobQueue.push({
      id: ++jobSeq,
      kind: 'refresh',
      reason,
      args: ['refresh', '--json'],
      timeout: 30 * 60 * 1000,
      output_library_id: meta.output_library_id || null,
    });
    pumpJobs();
    return jobSnapshot();
  }

  function requestIndex(libraryId, reason = 'edit') {
    const ident = String(libraryId || '').trim();
    if (!ident) return jobSnapshot();
    // A running/queued full refresh rebuilds indexes from a full scan. If that
    // refresh began before this mutation, its completion enqueues a follow-up.
    if ((jobRunning && currentJob?.kind === 'refresh') || jobQueue.some((job) => job.kind === 'refresh')) return jobSnapshot();
    if (jobQueue.some((job) => job.kind === 'index' && job.library_id === ident)) return jobSnapshot();
    jobQueue.push({
      id: ++jobSeq,
      kind: 'index',
      reason,
      library_id: ident,
      args: ['refresh', '--index-only', '--library-id', ident, '--json'],
      timeout: 10 * 60 * 1000,
    });
    pumpJobs();
    return jobSnapshot();
  }

  function markMutation() {
    mutationGen += 1;
  }

  function writeJobActive() {
    return (jobRunning && WRITE_KINDS.has(currentJob?.kind)) || jobQueue.some((job) => WRITE_KINDS.has(job.kind));
  }

  function requestWrite(kind, args, meta = {}) {
    // Authoritative small writes jump ahead of queued derived work, but keep
    // FIFO order among writes themselves so rapid edits cannot overtake each
    // other and lose the latest value. They never block the HTTP response; the
    // UI applies optimistic state immediately.
    const seq = jobSeq + 1;
    const acceptedId = `job-${seq}`;
    const createdAt = nowIso();
    const queued = {
      id: seq,
      kind,
      reason: 'write',
      args: [...args],
      timeout: meta.timeout || 10 * 60 * 1000,
      library_id: meta.library_id || null,
      dataset_id: meta.dataset_id || null,
      component_id: meta.component_id || null,
      trash_id: meta.trash_id || null,
      library_ids: normalizeLibraryIds(meta.library_ids),
      name: meta.name || null,
      created_at: createdAt,
    };
    // Persist the user's accepted write intent synchronously before it can be
    // observed as accepted. A failed durable write must not enqueue anything.
    persistWriteRecord(writeRecordFromRequest(kind, queued.args, queued, acceptedId, createdAt));
    jobSeq = seq;
    const queuedSnapshot = {
      id: acceptedId,
      kind,
      reason: 'write',
      library_id: queued.library_id,
      dataset_id: queued.dataset_id,
      name: queued.name,
      status: 'queued',
      started_at: null,
      finished_at: null,
      error: null,
      warnings: [],
      output_library_id: null,
    };
    let insertAt = jobQueue.findIndex((item) => !WRITE_KINDS.has(item.kind));
    if (insertAt < 0) insertAt = jobQueue.length;
    jobQueue.splice(insertAt, 0, queued);
    pumpJobs();
    const accepted = currentJob?.id === acceptedId ? snapshotJob(currentJob) : queuedSnapshot;
    // `background` remains the currently executing job for compatibility with
    // the existing polling UI; `job` identifies the task accepted by this call.
    return { background: jobSnapshot(), job: accepted };
  }

  function autoRefreshCoolingDown() {
    return !jobRunning && currentJob?.status === 'failed' && Date.now() - lastFailureAt < 30000;
  }

  function fileSignature(filePath) {
    try {
      const stat = fs.statSync(filePath);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return '0:0';
    }
  }

  async function libraryAvailable(lib) {
    try {
      await fs.promises.access(path.join(String(lib.path || ''), '.omics-library', 'library.yaml'), fs.constants.F_OK);
      return true;
    } catch {
      return false;
    }
  }

  function revisionFor(catalog) {
    const libraries = (catalog.libraries || [])
      .map((lib) => `${lib.id}:${lib.online ? 'up' : 'down'}`)
      .join(',');
    return `${fileSignature(catalogPath)}|${fileSignature(registryPath)}|${libraries}`;
  }

  async function catalogNeedsRefresh(catalog) {
    try {
      const catalogMtime = fs.statSync(catalogPath).mtimeMs;
      const registryMtime = fs.statSync(registryPath).mtimeMs;
      if (registryMtime > catalogMtime) return true;
    } catch {
      // A missing registry with a cached catalog has no new registration to pick up.
    }
    const libraries = Array.isArray(catalog.libraries) ? catalog.libraries : [];
    const mismatches = await Promise.all(libraries.map(async (lib) => Boolean(lib.online) !== await libraryAvailable(lib)));
    return mismatches.some(Boolean);
  }

  function cachedState() {
    const cached = readCache(home);
    if (!cached) return null;
    const cli = getCli();
    return {
      ...cached,
      ok: true,
      cached: true,
      revision: revisionFor(cached),
      background: jobSnapshot(),
      download_jobs: downloadJobSnapshots(),
      pending_writes: pendingWritesSnapshot(),
      cli: { found: !!cli, path: cli || '', home, warning: cli ? null : '未找到 omicsds CLI；仅显示本地缓存。' },
    };
  }

  function collect(webServer) {
    recoverInterruptedWrites();
    const disposers = [];
    const guard = (fn) => async (req, res) => {
      try {
        await fn(req, res);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || String(err) });
      }
    };
    const route = (method, pathName, handler) => {
      const wrapped = guard(async (req, res) => {
        if (req.method !== method) {
          sendJson(res, 405, { ok: false, error: `method ${req.method} not allowed; expected ${method}` });
          return;
        }
        await handler(req, res);
      });
      try {
        const dispose = webServer.register({ kind: 'exact', path: pathName, handler: wrapped });
        if (typeof dispose === 'function') disposers.push(dispose);
      } catch (err) {
        console.error(`[omicsds] register ${pathName} failed: ${err.message}`);
      }
    };

    route('GET', `${API}/health`, async (_req, res) => {
      const cli = getCli();
      sendJson(res, 200, {
        ok: true,
        plugin_version: pluginVersion,
        repository_url: pluginMeta.repositoryUrl,
        issues_url: pluginMeta.issuesUrl,
        home,
        cli: { found: !!cli, path: cli || '' },
        catalog_cached: fs.existsSync(path.join(home, 'catalog.json')),
      });
    });

    route('GET', `${API}/catalog`, async (_req, res) => {
      // Hot path: return the last local snapshot immediately. Only an explicit
      // refresh or a write runs the scanning CLI and INDEX regeneration.
      // Opening the panel is also the signal that may resume interrupted
      // downloads for libraries that are currently online.
      try { await maybeResumeInterruptedDownloads(); } catch { /* per-job failures are persisted in job files */ }
      try { schedulePendingDownloadRefreshes(); } catch { /* refresh scheduling is best-effort */ }
      const state = cachedState();
      if (state) {
        sendJson(res, 200, state);
        return;
      }
      const job = autoRefreshCoolingDown() ? jobSnapshot() : requestRefresh('initial');
      sendJson(res, 200, { ...emptyCatalogState(), background: job });
    });

    route('POST', `${API}/catalog/refresh`, async (_req, res) => {
      const job = requestRefresh('manual');
      const state = cachedState();
      if (state) {
        sendJson(res, 200, { ...state, accepted: true, background: job });
        return;
      }
      sendJson(res, 200, { ...emptyCatalogState(), accepted: true, background: job });
    });

    route('GET', `${API}/catalog/poll`, async (_req, res) => {
      // Poll requests exist only while the panel is mounted and visible, so
      // resume is tied to an open plugin and re-checked as libraries come online.
      try { await maybeResumeInterruptedDownloads(); } catch { /* per-job failures are persisted in job files */ }
      try { schedulePendingDownloadRefreshes(); } catch { /* refresh scheduling is best-effort */ }
      const cached = readCache(home);
      if (!cached) {
        if (!autoRefreshCoolingDown() && !writeJobActive()) requestRefresh('auto');
        sendJson(res, 200, {
          ok: true, changed: false, revision: null, background: jobSnapshot(),
          download_jobs: downloadJobSnapshots(), pending_writes: pendingWritesSnapshot(),
        });
        return;
      }
      // Disk insertion/removal or a new registration changes the cheap live
      // signature while the cached online flags are stale → schedule a scan in
      // the background and answer this poll immediately.
      if (await catalogNeedsRefresh(cached)) {
        if (!autoRefreshCoolingDown() && !writeJobActive()) requestRefresh('auto');
        sendJson(res, 200, {
          ok: true, changed: false, revision: revisionFor(cached), background: jobSnapshot(),
          download_jobs: downloadJobSnapshots(), pending_writes: pendingWritesSnapshot(),
        });
        return;
      }
      // A CLI refresh by the Skill/Agent already updated catalog.json. Report
      // its new lightweight revision; the Client fetches that fresh snapshot.
      sendJson(res, 200, {
        ok: true, changed: false, revision: revisionFor(cached), background: jobSnapshot(),
        download_jobs: downloadJobSnapshots(), pending_writes: pendingWritesSnapshot(),
      });
    });

    route('POST', `${API}/dataset/update`, async (req, res) => {
      const body = await readJsonBody(req);
      const libraryId = String(body.library_id || '').trim();
      const datasetId = String(body.dataset_id || '').trim();
      const changes = body.changes && typeof body.changes === 'object' && !Array.isArray(body.changes) ? body.changes : {};
      if (!libraryId || !datasetId) throw new Error('缺少数据集所属库或数据集 ID');
      const allowed = ['title', 'data_type', 'assay', 'species', 'tags', 'summary_short', 'summary'];
      const keys = Object.keys(changes);
      if (!keys.length) throw new Error('没有可保存的修改');
      const unknown = keys.filter((key) => !allowed.includes(key));
      if (unknown.length) throw new Error(`字段不可编辑：${unknown.join('、')}`);
      const catalog = readCache(home);
      const lib = (catalog?.libraries || []).find((item) => item.id === libraryId);
      if (!lib) throw new Error('找不到数据集所属库，请先刷新目录');
      if (!lib.online) throw new Error('库当前离线，不能保存修改');
      const cli = getCli();
      if (!cli) throw new Error('未找到 omicsds CLI，无法保存数据集信息');
      const args = ['edit', datasetId, '--library', lib.path];
      for (const key of keys) {
        const value = changes[key];
        if (key === 'tags') {
          if (!Array.isArray(value)) throw new Error('标签必须是列表');
          args.push('--tags', value.map((item) => String(item)).join(','));
        } else {
          if (typeof value !== 'string') throw new Error(`${key} 必须是文本`);
          args.push(`--${key.replaceAll('_', '-')}`, value);
        }
      }
      args.push('--defer-index', '--json');
      // Authoritative write happens in the background queue; the Client shows
      // the optimistic edit immediately and watches this job via polling.
      const accepted = requestWrite('edit', args, { library_id: libraryId, dataset_id: datasetId });
      sendJson(res, 200, {
        ok: true, accepted: true, background: accepted.background, job: accepted.job,
        accepted_job_id: accepted.job?.id || null,
      });
    });

    route('POST', `${API}/open-folder`, async (req, res) => {
      const body = await readJsonBody(req);
      const catalog = readCache(home);
      const target = resolveOpenFolder(catalog, body);
      // Optional Host service: use the safe lookup; reading ctx.desktopFiles
      // directly throws under Cordis when it was not declared in inject.
      const desktopFiles = ctx.get?.('desktopFiles');
      if (!desktopFiles || typeof desktopFiles.open !== 'function') {
        throw new Error('当前 DSH 环境不支持打开本地文件夹');
      }
      if (typeof desktopFiles.canOpen === 'function' && !(await desktopFiles.canOpen())) {
        throw new Error('当前环境未启用本地文件夹打开');
      }
      // DSH owns the verified desktop hand-off; this plugin only resolves a
      // folder inside an explicitly registered, online library.
      await desktopFiles.open({ path: target }, new AbortController().signal);
      sendJson(res, 200, { ok: true, opened: true });
    });

    route('POST', `${API}/open-mailto`, async (req, res) => {
      const body = await readJsonBody(req);
      const url = typeof body.url === 'string' ? body.url.trim() : '';
      if (!url || url.length > 1900 || /[\r\n]/.test(url)
        || !url.startsWith(`mailto:${FEEDBACK_EMAIL_ADDRESS}?`)) {
        throw new Error('不允许打开该邮件链接');
      }
      await launchNativeMailto(url);
      sendJson(res, 200, { ok: true, opened: true });
    });

    route('POST', `${API}/dataset/downloads`, async (req, res) => {
      const body = await readJsonBody(req);
      const libraryId = String(body.library_id || '').trim();
      const datasetId = String(body.dataset_id || '').trim();
      const componentId = String(body.component_id || '').trim();
      if (!libraryId || !datasetId || !componentId) throw new Error('缺少数据集所属库、数据集或组件 ID');
      const { catalog, lib } = onlineLibrary(libraryId);
      const dataset = catalogDataset(catalog, libraryId, datasetId);
      const component = (dataset.components || []).find((item) => item.component_id === componentId);
      if (!component) throw new Error('找不到该组件，请先刷新目录');
      if (!dataset.relative_path) throw new Error('该数据集缺少登记路径');
      let libraryRoot;
      try {
        libraryRoot = fs.realpathSync(String(lib.path || ''));
      } catch {
        throw new Error('库路径当前不可用');
      }
      const datasetRoot = path.resolve(libraryRoot, String(dataset.relative_path));
      if (!isWithinPath(libraryRoot, datasetRoot)) throw new Error('数据集登记路径不在库目录内');
      let datasetReal;
      try {
        datasetReal = fs.realpathSync(datasetRoot);
      } catch {
        throw new Error('数据集目录当前不可用');
      }
      if (!isWithinPath(libraryRoot, datasetReal)) throw new Error('数据集目录不在库目录内');
      const downloadsFile = path.join(datasetReal, 'downloads.tsv');
      if (fs.existsSync(downloadsFile)) {
        let downloadsReal;
        try {
          downloadsReal = fs.realpathSync(downloadsFile);
        } catch {
          throw new Error('downloads.tsv 当前不可访问');
        }
        if (!isWithinPath(datasetReal, downloadsReal)) throw new Error('downloads.tsv 不在数据集目录内');
      }
      const rawOffset = Number(body.offset);
      const rawLimit = Number(body.limit);
      const offset = Math.max(0, Number.isFinite(rawOffset) ? Math.trunc(rawOffset) : 0);
      const limit = Math.min(500, Math.max(1, Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 100));
      const page = readComponentDownloads(datasetReal, componentId, offset, limit);
      sendJson(res, 200, { ok: true, ...page });
    });

    route('POST', `${API}/library/create`, async (req, res) => {
      const body = await readJsonBody(req);
      const targetPath = String(body.path || '').trim();
      const name = String(body.name || '').trim();
      if (!targetPath) throw new Error('请填写库根目录路径');
      if (!name) throw new Error('请填写库名称');
      const cli = getCli();
      if (!cli) throw new Error('未找到 omicsds CLI，无法创建库');
      const args = ['library', 'create', '--path', targetPath, '--name', name, '--json'];
      const accepted = requestWrite('create', args, { name });
      sendJson(res, 200, {
        ok: true, accepted: true, background: accepted.background, job: accepted.job,
        accepted_job_id: accepted.job?.id || null,
      });
    });

    route('POST', `${API}/library/rename`, async (req, res) => {
      const body = await readJsonBody(req);
      const libraryId = String(body.library_id || '').trim();
      const name = String(body.name || '').trim();
      if (!libraryId) throw new Error('缺少库 ID');
      if (!name) throw new Error('请填写库显示名称');
      const cli = getCli();
      if (!cli) throw new Error('未找到 omicsds CLI，无法修改库显示名称');
      const catalog = readCache(home);
      const target = (catalog?.libraries || []).find((item) => item.id === libraryId);
      if (!target) throw new Error('找不到要重命名的库，请刷新后重试');
      if (!target.online) throw new Error('库离线，无法修改显示名称');
      const accepted = requestWrite('rename', ['library', 'rename', '--id', libraryId, '--name', name, '--json'], { library_id: libraryId, name });
      sendJson(res, 200, {
        ok: true, accepted: true, background: accepted.background, job: accepted.job,
        accepted_job_id: accepted.job?.id || null,
      });
    });

    route('POST', `${API}/library/register`, async (req, res) => {
      const body = await readJsonBody(req);
      const targetPath = String(body.path || '').trim();
      const name = String(body.name || '').trim();
      if (!targetPath) throw new Error('请填写已有库的根目录路径');
      if (!name) throw new Error('请填写库名称');
      const cli = getCli();
      if (!cli) throw new Error('未找到 omicsds CLI，无法登记库');
      const args = ['library', 'register', '--path', targetPath, '--name', name, '--defer-refresh', '--json'];
      const accepted = requestWrite('register', args, { name });
      sendJson(res, 200, {
        ok: true, accepted: true, background: accepted.background, job: accepted.job,
        accepted_job_id: accepted.job?.id || null,
      });
    });

    route('POST', `${API}/library/inspect`, async (req, res) => {
      const body = await readJsonBody(req);
      const targetPath = String(body.path || '').trim();
      if (!targetPath) throw new Error('请填写已有库的根目录路径');
      const cli = getCli();
      if (!cli) throw new Error('未找到 omicsds CLI，无法读取库信息');
      try {
        const stdout = await callCli(cli, ['library', 'inspect', '--path', targetPath, '--json'], home, 15000);
        const parsed = JSON.parse(stdout);
        sendJson(res, 200, { ok: true, ...parsed });
      } catch (err) {
        sendJson(res, 200, { ok: true, is_library: false, path: targetPath, reason: String(err?.message || err) });
      }
    });

    function onlineLibrary(libraryId) {
      const catalog = readCache(home);
      if (!catalog) throw new Error('目录缓存不可用，请先刷新');
      const lib = (catalog.libraries || []).find((item) => item.id === libraryId);
      if (!lib) throw new Error('找不到数据集所属库，请先刷新目录');
      if (!lib.online) throw new Error('库当前离线，无法执行该操作');
      return { catalog, lib };
    }

    function catalogDataset(catalog, libraryId, datasetId) {
      const dataset = (catalog.datasets || []).find((item) => item.library_id === libraryId && item.dataset_id === datasetId);
      if (!dataset) throw new Error('找不到该数据集，请先刷新目录');
      return dataset;
    }

    function writeArgValue(args, flag) {
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === flag && i + 1 < args.length) return String(args[i + 1]);
      }
      return null;
    }

    function writeArgValues(args, flag) {
      const values = [];
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === flag && i + 1 < args.length) values.push(String(args[i + 1]));
      }
      return values;
    }

    function validateWriteArgsForKind(record) {
      const args = Array.isArray(record?.args) ? record.args : [];
      if (!args.every((item) => typeof item === 'string')) return false;
      const kind = record?.kind;
      if (kind === 'edit') {
        if (args[0] !== 'edit' || !isSafePathSegment(String(args[1] || ''))) return false;
        if (!writeArgValue(args, '--library')) return false;
        return !record.dataset_id || String(record.dataset_id) === String(args[1]);
      }
      if (kind === 'rename') {
        if (args[0] !== 'library' || args[1] !== 'rename') return false;
        const libraryId = writeArgValue(args, '--id');
        if (!libraryId || !writeArgValue(args, '--name')) return false;
        return !record.library_id || String(record.library_id) === String(libraryId);
      }
      if (kind === 'create' || kind === 'register') {
        return args[0] === 'library' && args[1] === kind
          && Boolean(writeArgValue(args, '--path')) && Boolean(writeArgValue(args, '--name'));
      }
      if (kind === 'delete-dataset') {
        if (args[0] !== 'delete' || args[1] !== 'dataset') return false;
        if (!isSafePathSegment(String(args[2] || ''))) return false;
        if (record.dataset_id && String(record.dataset_id) !== String(args[2])) return false;
        return Boolean(writeArgValue(args, '--library'));
      }
      if (kind === 'delete-content') {
        if (args[0] !== 'delete' || args[1] !== 'content') return false;
        if (!isSafePathSegment(String(args[2] || ''))) return false;
        if (record.dataset_id && String(record.dataset_id) !== String(args[2])) return false;
        const component = String(writeArgValue(args, '--component') || '');
        if (!component) return false;
        if (record.component_id && String(record.component_id) !== component) return false;
        return Boolean(writeArgValue(args, '--library'));
      }
      if (kind === 'restore') {
        if (args[0] !== 'trash' || args[1] !== 'restore') return false;
        const trashId = String(args[2] || '');
        if (!isSafePathSegment(trashId)) return false;
        if (record.trash_id && String(record.trash_id) !== trashId) return false;
        return Boolean(writeArgValue(args, '--library'));
      }
      if (kind === 'trash-purge') {
        if (args[0] !== 'trash' || args[1] !== 'purge') return false;
        return writeArgValues(args, '--library').length > 0;
      }
      return false;
    }

    function verifiedWriteLibraryPath(record, rawPath, catalog) {
      if (!rawPath) throw new Error('待处理操作缺少库路径');
      const abs = path.resolve(String(rawPath));
      const libraries = Array.isArray(catalog?.libraries) ? catalog.libraries : [];
      const known = record.library_id
        ? libraries.find((item) => item.id === record.library_id)
        : libraries.find((item) => item.path && path.resolve(String(item.path)) === abs);
      if (record.library_id && !known) {
        throw new Error('找不到待处理操作对应的库，请先刷新目录');
      }
      if (known?.path && path.resolve(String(known.path)) !== abs) {
        throw new Error('待处理操作中的库路径与当前目录不一致，请先刷新目录');
      }
      return abs;
    }

    function accessibleLibraryDir(libraryPath) {
      let stat = null;
      try { stat = fs.statSync(libraryPath); } catch { /* unavailable library */ }
      if (!stat?.isDirectory()) throw new Error('库路径当前不可用，无法核对待处理操作');
    }

    function datasetOriginDirs(libraryPath, datasetId) {
      if (!isSafePathSegment(datasetId)) return [];
      const dirs = [];
      for (const origin of ['public', 'own']) {
        const target = path.resolve(libraryPath, 'datasets', origin, datasetId);
        if (isWithinPath(libraryPath, target)) dirs.push(target);
      }
      return dirs;
    }

    function parseTsvRows(text) {
      const clean = String(text || '').replace(/^\uFEFF/, '');
      const rows = [];
      for (const line of clean.split(/\r?\n/)) {
        if (!line.trim()) continue;
        rows.push(line.split('\t').map((cell) => cell.trim()));
      }
      return rows;
    }

    function deleteDatasetAlreadyDone(record) {
      const args = record.args || [];
      const datasetId = String(args[2] || '');
      const catalog = readCache(home);
      const libraryPath = verifiedWriteLibraryPath(record, writeArgValue(args, '--library'), catalog);
      accessibleLibraryDir(libraryPath);
      const candidates = datasetOriginDirs(libraryPath, datasetId);
      return candidates.length > 0 && candidates.every((item) => !fs.existsSync(item));
    }

    function deleteContentAlreadyDone(record) {
      const args = record.args || [];
      const datasetId = String(args[2] || '');
      const componentId = String(writeArgValue(args, '--component') || record.component_id || '');
      const catalog = readCache(home);
      const libraryPath = verifiedWriteLibraryPath(record, writeArgValue(args, '--library'), catalog);
      if (!componentId) return false;
      accessibleLibraryDir(libraryPath);
      const dirs = datasetOriginDirs(libraryPath, datasetId);
      if (!dirs.length) return false;
      const existing = dirs.filter((dir) => fs.existsSync(dir));
      if (!existing.length) return true; // the dataset shell itself is gone
      // Verify the on-disk component status rather than the possibly stale
      // catalog cache. Unreadable metadata is never treated as already done.
      let verifiedAny = false;
      for (const dir of existing) {
        let text;
        try {
          text = fs.readFileSync(path.join(dir, 'components.tsv'), 'utf8');
        } catch {
          return false;
        }
        const rows = parseTsvRows(text);
        if (rows.length < 1) return false;
        const header = rows[0];
        const idIndex = header.indexOf('component_id');
        const statusIndex = header.indexOf('local_status');
        if (idIndex < 0 || statusIndex < 0) return false;
        const row = rows.slice(1).find((item) => (item[idIndex] || '') === componentId);
        if (!row) return false;
        verifiedAny = true;
        const status = row[statusIndex] || 'unknown';
        if (!['not_downloaded', 'unknown'].includes(status)) return false;
      }
      return verifiedAny;
    }

    function restoreAlreadyDone(record) {
      const args = record.args || [];
      const trashId = String(record.trash_id || args[2] || '');
      if (!trashId || !isSafePathSegment(trashId)) return false;
      const catalog = readCache(home);
      const libraryPath = verifiedWriteLibraryPath(record, writeArgValue(args, '--library'), catalog);
      accessibleLibraryDir(libraryPath);
      if (!fs.existsSync(path.join(libraryPath, '.omics-library', 'library.yaml'))) {
        throw new Error('库路径不是有效库，无法核对待处理操作');
      }
      const entry = path.resolve(libraryPath, '.omics-library', 'trash', trashId);
      if (!isWithinPath(libraryPath, entry)) return false;
      return !fs.existsSync(entry);
    }

    async function trashPurgeSummary(record) {
      const cli = getCli();
      if (!cli) throw new Error('未找到 omicsds CLI，无法核对待处理操作');
      const catalog = readCache(home);
      const libraries = Array.isArray(catalog?.libraries) ? catalog.libraries : [];
      const roots = [];
      const seen = new Set();
      for (const raw of writeArgValues(record.args || [], '--library')) {
        const abs = path.resolve(String(raw));
        const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
        if (seen.has(key)) continue;
        seen.add(key);
        accessibleLibraryDir(abs);
        roots.push(abs);
      }
      if (!roots.length) throw new Error('待处理操作缺少库路径');
      const idByPath = new Map();
      for (const item of libraries) {
        if (item?.id && item?.path) idByPath.set(path.resolve(String(item.path)), item.id);
      }
      const plans = [];
      for (const root of roots) {
        // Count against the real trash on disk (via the CLI's validated trash
        // reader) so a stale catalog cannot report "nothing to purge".
        const stdout = await callCli(cli, ['trash', 'list', '--library', root, '--json'], home, 60000);
        let parsed;
        try {
          parsed = JSON.parse(stdout || '{}');
        } catch {
          throw new Error('无法解析回收站列表结果');
        }
        if (!parsed || !Array.isArray(parsed.entries)) throw new Error('无法解析回收站列表结果');
        const count = parsed.entries.length;
        if (count <= 0) continue;
        const id = idByPath.get(root) || path.basename(root) || 'library';
        const lib = libraries.find((item) => item.id === id);
        plans.push({ id, name: lib?.name || id, count });
      }
      return { libraries: plans, total: plans.reduce((sum, item) => sum + item.count, 0) };
    }

    function writePreviewArgs(record) {
      const args = (record.args || []).filter((arg) => !['--yes', '--dry-run', '--json'].includes(arg));
      return [...args, '--dry-run', '--json'];
    }

    async function previewWriteRecord(record) {
      const cli = getCli();
      if (!cli) throw new Error('未找到 omicsds CLI，无法核对待处理操作');
      const stdout = await callCli(cli, writePreviewArgs(record), home, 120000);
      try {
        return JSON.parse(stdout || '{}');
      } catch {
        throw new Error('无法解析操作预览结果');
      }
    }

    route('POST', `${API}/download`, async (req, res) => {
      const body = await readJsonBody(req);
      const libraryId = String(body.library_id || '').trim();
      const datasetId = String(body.dataset_id || '').trim();
      if (!libraryId || !datasetId) throw new Error('缺少数据集所属库或数据集 ID');
      const { catalog, lib } = onlineLibrary(libraryId);
      const dataset = catalogDataset(catalog, libraryId, datasetId);
      const components = Array.isArray(dataset.components) ? dataset.components : [];
      const active = readDownloadJobs().filter((job) => job.dataset_id === datasetId && job.library_id === libraryId
        && ['queued', 'running', 'paused', 'failed'].includes(job.status));
      const busyComponents = new Set(active.flatMap((job) => job.component_ids || []).map(String));
      let componentIds;
      if (body.all === true) {
        componentIds = components
          .filter((component) => ['not_downloaded', 'unknown'].includes(component.local_status || 'unknown'))
          .filter(isDownloadableComponent)
          .map((component) => component.component_id)
          .filter((id) => !busyComponents.has(String(id)));
        if (!componentIds.length) throw new Error('没有可下载的内容：请刷新目录确认未下载内容已登记直接下载源或运行时来源');
      } else {
        componentIds = Array.isArray(body.component_ids) ? body.component_ids.map((id) => String(id || '').trim()).filter(Boolean) : [];
        if (!componentIds.length) throw new Error('请选择要下载的内容');
        componentIds = [...new Set(componentIds)];
        for (const componentId of componentIds) {
          const component = components.find((item) => item.component_id === componentId);
          if (!component) throw new Error(`找不到内容：${componentId}`);
          if (!['not_downloaded', 'unknown'].includes(component.local_status || 'unknown')) {
            throw new Error('该内容已有本地文件；如需重新下载，请先删除本地内容');
          }
          if (!isDownloadableComponent(component)) throw new Error('该内容尚未登记直接下载源或运行时来源');
          if (busyComponents.has(componentId)) throw new Error('该内容已有进行中、已暂停或待处理的任务');
        }
      }
      if (hasActiveDownloadFor(libraryId, datasetId, componentIds)) throw new Error('所选内容已有下载任务');
      ensureDownloadSpace(lib, componentIds.map((id) => components.find((item) => item.component_id === id)));
      const job = makeDownloadJob(lib, dataset, componentIds);
      writeDownloadJob(job);
      enqueueDownload(job.id);
      sendJson(res, 200, {
        ok: true,
        accepted: true,
        job: publicDownloadJob(job),
        download_jobs: downloadJobSnapshots(),
      });
    });

    route('POST', `${API}/download/retry`, async (req, res) => {
      const body = await readJsonBody(req);
      const jobId = String(body.job_id || '').trim();
      if (!safeDownloadId(jobId)) throw new Error('下载任务 ID 不合法');
      const job = readDownloadJob(jobId);
      if (!job) throw new Error('找不到下载任务');
      if (!['failed', 'paused'].includes(job.status)) throw new Error('只有失败或已暂停的下载任务可以继续');
      const { catalog, lib } = onlineLibrary(String(job.library_id || ''));
      if (path.resolve(String(lib.path || '')) !== path.resolve(String(job.library_root || ''))) {
        throw new Error('库路径已变化，请刷新目录后重新发起下载');
      }
      const dataset = catalogDataset(catalog, String(job.library_id), String(job.dataset_id || ''));
      const components = Array.isArray(dataset.components) ? dataset.components : [];
      const selectedComponents = [];
      for (const componentId of job.component_ids || []) {
        const component = components.find((item) => item.component_id === componentId);
        if (!component) throw new Error(`找不到内容：${componentId}`);
        if (!['not_downloaded', 'unknown'].includes(component.local_status || 'unknown')) {
          throw new Error('所选内容已有本地文件，无需重试下载');
        }
        if (!isDownloadableComponent(component)) throw new Error('该内容尚未登记直接下载源或运行时来源');
        selectedComponents.push(component);
      }
      if (activeDownload && activeDownload.id === jobId) throw new Error('该下载任务仍在运行');
      if (hasActiveDownloadFor(String(job.library_id || ''), String(job.dataset_id || ''), job.component_ids || [], jobId)) {
        throw new Error('所选内容已有其他下载任务');
      }
      ensureDownloadSpace(lib, selectedComponents);
      const stamp = nowIso();
      removeStopRequest(jobId);
      writeDownloadJob({
        ...job,
        status: 'queued',
        error: null,
        resumable: true,
        finished_at: null,
        refresh_status: 'pending',
        refresh_error: '',
        refresh_updated_at: null,
        updated_at: stamp,
      });
      enqueueDownload(jobId);
      sendJson(res, 200, {
        ok: true,
        accepted: true,
        job: publicDownloadJob(readDownloadJob(jobId)),
        download_jobs: downloadJobSnapshots(),
      });
    });

    route('POST', `${API}/download/pause`, async (req, res) => {
      const body = await readJsonBody(req);
      const jobId = String(body.job_id || '').trim();
      if (!safeDownloadId(jobId)) throw new Error('下载任务 ID 不合法');
      const job = readDownloadJob(jobId);
      if (!job) throw new Error('找不到下载任务');
      if (job.status === 'done') {
        sendJson(res, 200, {
          ok: true, accepted: false, outcome: 'already_done', message: '下载已完成，无法再暂停',
          job: publicDownloadJob(job), download_jobs: downloadJobSnapshots(),
        });
        return;
      }
      if (!['queued', 'running', 'paused'].includes(job.status)) throw new Error('当前下载任务无法暂停');
      if (job.status === 'paused') {
        sendJson(res, 200, { ok: true, accepted: true, job: publicDownloadJob(job), download_jobs: downloadJobSnapshots() });
        return;
      }
      const stopped = await stopDownload(job, 'pause');
      const latest = readDownloadJob(jobId) || (stopped?.status === 'done' ? stopped : null);
      if (latest?.status === 'done') {
        sendJson(res, 200, {
          ok: true, accepted: false, outcome: 'already_done', message: '下载已完成，无法再暂停',
          job: publicDownloadJob(latest), download_jobs: downloadJobSnapshots(),
        });
        return;
      }
      sendJson(res, 200, {
        ok: true, accepted: true,
        job: publicDownloadJob(latest),
        download_jobs: downloadJobSnapshots(),
      });
    });

    route('POST', `${API}/download/cancel`, async (req, res) => {
      const body = await readJsonBody(req);
      const jobId = String(body.job_id || '').trim();
      if (!safeDownloadId(jobId)) throw new Error('下载任务 ID 不合法');
      const job = readDownloadJob(jobId);
      if (!job) throw new Error('找不到下载任务');
      if (job.status === 'done') {
        sendJson(res, 200, {
          ok: true, accepted: false, outcome: 'already_done', message: '下载已完成，无法取消',
          job: publicDownloadJob(job), download_jobs: downloadJobSnapshots(),
        });
        return;
      }
      if (!['queued', 'running', 'paused', 'failed'].includes(job.status)) {
        throw new Error('当前下载任务无法取消');
      }
      const stopped = await stopDownload(job, 'cancel');
      const latest = readDownloadJob(jobId) || (stopped?.status === 'done' ? stopped : null);
      if (latest?.status === 'done') {
        sendJson(res, 200, {
          ok: true, accepted: false, outcome: 'already_done', message: '下载已完成，无法取消',
          job: publicDownloadJob(latest), download_jobs: downloadJobSnapshots(),
        });
        return;
      }
      sendJson(res, 200, { ok: true, accepted: true, job: null, download_jobs: downloadJobSnapshots() });
    });

    route('POST', `${API}/download/remove`, async (req, res) => {
      const body = await readJsonBody(req);
      const removeRecord = async (job) => {
        if (job.status === 'paused' || job.status === 'failed') {
          await stopDownload(job, 'cancel');
          return;
        }
        removeWorkerPid(job.id);
        removeStopRequest(job.id);
        const stage = jobStagingDir(job);
        if (stage) {
          const cleaned = await removeDirTree(stage);
          if (!cleaned) throw new Error('清理未完成分片失败，请稍后重试删除下载记录');
        }
        const file = jobFileFor(job.id);
        if (file) {
          try { fs.unlinkSync(file); } catch (err) {
            if (err?.code !== 'ENOENT') throw err;
          }
        }
        autoRefreshScheduled.delete(job.id);
        removeStopRequest(job.id);
      };
      if (body.all === true) {
        let removed = 0;
        const skipped = [];
        for (const job of readDownloadJobs()) {
          if (job.status === 'queued' || job.status === 'running') {
            skipped.push(job.id);
            continue;
          }
          await removeRecord(job);
          removed += 1;
        }
        sendJson(res, 200, {
          ok: true, removed, skipped, download_jobs: downloadJobSnapshots(),
        });
        return;
      }
      const jobId = String(body.job_id || '').trim();
      if (!safeDownloadId(jobId)) throw new Error('下载任务 ID 不合法');
      const job = readDownloadJob(jobId);
      if (!job) throw new Error('找不到下载任务');
      if (job.status === 'queued' || job.status === 'running') {
        throw new Error('进行中的下载任务不能删除记录；请先暂停或取消下载');
      }
      await removeRecord(job);
      sendJson(res, 200, { ok: true, removed: 1, download_jobs: downloadJobSnapshots() });
    });

    route('POST', `${API}/dataset/delete/preview`, async (req, res) => {
      const body = await readJsonBody(req);
      const libraryId = String(body.library_id || '').trim();
      const datasetId = String(body.dataset_id || '').trim();
      if (!libraryId || !datasetId) throw new Error('缺少数据集所属库或数据集 ID');
      const { lib } = onlineLibrary(libraryId);
      const cli = getCli();
      if (!cli) throw new Error('未找到 omicsds CLI，无法预览删除');
      const stdout = await callCli(cli, ['delete', 'dataset', datasetId, '--library', lib.path, '--dry-run', '--json'], home, 120000);
      sendJson(res, 200, { ok: true, plan: JSON.parse(stdout || '{}') });
    });

    route('POST', `${API}/dataset/delete`, async (req, res) => {
      const body = await readJsonBody(req);
      const libraryId = String(body.library_id || '').trim();
      const datasetId = String(body.dataset_id || '').trim();
      if (!libraryId || !datasetId) throw new Error('缺少数据集所属库或数据集 ID');
      const { catalog, lib } = onlineLibrary(libraryId);
      catalogDataset(catalog, libraryId, datasetId);
      const cli = getCli();
      if (!cli) throw new Error('未找到 omicsds CLI，无法删除数据集');
      if (hasActiveDownloadFor(libraryId, datasetId)) throw new Error('该数据集有进行中或已暂停的下载任务；请先完成或取消下载后再删除');
      const args = ['delete', 'dataset', datasetId, '--library', lib.path, '--yes', '--json'];
      const accepted = requestWrite('delete-dataset', args, {
        library_id: libraryId, dataset_id: datasetId, timeout: 60 * 60 * 1000,
      });
      sendJson(res, 200, {
        ok: true, accepted: true, background: accepted.background, job: accepted.job,
        accepted_job_id: accepted.job?.id || null,
      });
    });

    route('POST', `${API}/content/delete/preview`, async (req, res) => {
      const body = await readJsonBody(req);
      const libraryId = String(body.library_id || '').trim();
      const datasetId = String(body.dataset_id || '').trim();
      const componentId = String(body.component_id || '').trim();
      if (!libraryId || !datasetId || !componentId) throw new Error('缺少库、数据集或内容 ID');
      const { lib } = onlineLibrary(libraryId);
      const cli = getCli();
      if (!cli) throw new Error('未找到 omicsds CLI，无法预览删除');
      const stdout = await callCli(cli, [
        'delete', 'content', datasetId, '--library', lib.path, '--component', componentId, '--dry-run', '--json',
      ], home, 120000);
      sendJson(res, 200, { ok: true, plan: JSON.parse(stdout || '{}') });
    });

    route('POST', `${API}/content/delete`, async (req, res) => {
      const body = await readJsonBody(req);
      const libraryId = String(body.library_id || '').trim();
      const datasetId = String(body.dataset_id || '').trim();
      const componentId = String(body.component_id || '').trim();
      if (!libraryId || !datasetId || !componentId) throw new Error('缺少库、数据集或内容 ID');
      const { catalog, lib } = onlineLibrary(libraryId);
      const dataset = catalogDataset(catalog, libraryId, datasetId);
      const component = (dataset.components || []).find((item) => item.component_id === componentId);
      if (!component) throw new Error('找不到要删除的内容，请先刷新目录');
      const cli = getCli();
      if (!cli) throw new Error('未找到 omicsds CLI，无法删除本地内容');
      if (hasActiveDownloadFor(libraryId, datasetId, [componentId])) {
        throw new Error('该内容有进行中或已暂停的下载任务；请先完成或取消下载后再删除');
      }
      const args = [
        'delete', 'content', datasetId, '--library', lib.path, '--component', componentId, '--yes', '--json',
      ];
      const accepted = requestWrite('delete-content', args, {
        library_id: libraryId, dataset_id: datasetId, component_id: componentId, timeout: 60 * 60 * 1000,
      });
      sendJson(res, 200, {
        ok: true, accepted: true, background: accepted.background, job: accepted.job,
        accepted_job_id: accepted.job?.id || null,
      });
    });

    route('POST', `${API}/trash/restore`, async (req, res) => {
      const body = await readJsonBody(req);
      const libraryId = String(body.library_id || '').trim();
      const trashId = String(body.trash_id || '').trim();
      if (!libraryId || !trashId) throw new Error('缺少库或回收站条目 ID');
      if (!safeDownloadId(trashId)) throw new Error('回收站条目 ID 不合法');
      const { lib } = onlineLibrary(libraryId);
      const cli = getCli();
      if (!cli) throw new Error('未找到 omicsds CLI，无法恢复数据集');
      const args = ['trash', 'restore', trashId, '--library', lib.path, '--json'];
      const accepted = requestWrite('restore', args, {
        library_id: libraryId, trash_id: trashId, timeout: 30 * 60 * 1000,
      });
      sendJson(res, 200, {
        ok: true, accepted: true, background: accepted.background, job: accepted.job,
        accepted_job_id: accepted.job?.id || null,
      });
    });

    route('POST', `${API}/trash/purge`, async (req, res) => {
      const body = await readJsonBody(req);
      const libraryIds = Array.isArray(body.library_ids)
        ? [...new Set(body.library_ids.map((id) => String(id || '').trim()).filter(Boolean))]
        : [];
      if (!libraryIds.length) throw new Error('请选择要清空回收站的在线库');
      const catalog = readCache(home);
      if (!catalog) throw new Error('目录缓存不可用，请先刷新');
      const roots = [];
      for (const libraryId of libraryIds) {
        const lib = (catalog.libraries || []).find((item) => item.id === libraryId);
        if (!lib) throw new Error('找不到要清空的库，请先刷新目录');
        if (!lib.online) throw new Error('库当前离线，无法清空其回收站');
        roots.push(String(lib.path || ''));
      }
      if (roots.some((root) => !root)) throw new Error('库路径缺失，无法清空回收站');
      const cli = getCli();
      if (!cli) throw new Error('未找到 omicsds CLI，无法清空回收站');
      const args = ['trash', 'purge'];
      for (const root of roots) args.push('--library', root);
      args.push('--yes', '--json');
      const accepted = requestWrite('trash-purge', args, { library_ids: libraryIds, timeout: 30 * 60 * 1000 });
      sendJson(res, 200, {
        ok: true, accepted: true, background: accepted.background, job: accepted.job,
        accepted_job_id: accepted.job?.id || null,
      });
    });

    route('POST', `${API}/write-jobs/resolve`, async (req, res) => {
      const body = await readJsonBody(req);
      const id = String(body.id || '').trim();
      const action = String(body.action || '').trim();
      if (!safeWriteJobId(id)) throw new Error('待处理操作 ID 不合法');
      if (action !== 'continue' && action !== 'cancel') throw new Error('待处理操作动作不合法');
      const numeric = Number(id.slice(4));
      if (!Number.isSafeInteger(numeric) || numeric <= 0) throw new Error('待处理操作 ID 不合法');
      refreshRecoveredWrites();
      const record = recoveredWrites.get(id);
      if (!record) throw new Error('找不到该待处理操作');
      if (!validWriteRecord(record, id)) throw new Error('待处理操作记录不合法');
      if (record.status === 'running' && record.pid && pidAlive(record.pid)) {
        throw new Error('上次操作仍在运行，请等待其完成后再处理');
      }
      if (action === 'cancel') {
        deleteWriteRecordFile(id);
        recoveredWrites.delete(id);
        sendJson(res, 200, { ok: true, cancelled: true, pending_writes: pendingWritesSnapshot() });
        return;
      }
      if (!validateWriteArgsForKind(record)) throw new Error('待处理操作参数不合法');
      if (DESTRUCTIVE_WRITE_KINDS.has(record.kind) && body.confirm !== true) {
        let alreadyDone = false;
        if (record.kind === 'delete-dataset') {
          alreadyDone = deleteDatasetAlreadyDone(record);
        } else if (record.kind === 'delete-content') {
          alreadyDone = deleteContentAlreadyDone(record);
        } else if (record.kind === 'trash-purge') {
          const summary = await trashPurgeSummary(record);
          if (summary.total === 0) {
            alreadyDone = true;
          } else {
            sendJson(res, 200, {
              ok: true, requires_confirmation: true, pending_write: publicPendingWrite(record),
              plan: { kind: 'trash-purge', libraries: summary.libraries },
            });
            return;
          }
        }
        if (alreadyDone) {
          deleteWriteRecordFile(id);
          recoveredWrites.delete(id);
          sendJson(res, 200, { ok: true, resolved: 'already_done', pending_writes: pendingWritesSnapshot() });
          return;
        }
        const plan = await previewWriteRecord(record);
        sendJson(res, 200, {
          ok: true, requires_confirmation: true, pending_write: publicPendingWrite(record), plan,
        });
        return;
      }
      if (record.kind === 'restore' && restoreAlreadyDone(record)) {
        deleteWriteRecordFile(id);
        recoveredWrites.delete(id);
        sendJson(res, 200, { ok: true, resolved: 'already_done', pending_writes: pendingWritesSnapshot() });
        return;
      }
      const queuedRecord = {
        ...record,
        status: 'queued',
        started_at: null,
        finished_at: null,
        pid: null,
        error: null,
        warnings: [],
        output_library_id: null,
      };
      // Persist the reset queued state before releasing the recovered record;
      // another DSH exit leaves it recoverable for the next start.
      persistWriteRecord(queuedRecord);
      recoveredWrites.delete(id);
      jobSeq = Math.max(jobSeq, numeric);
      const queued = {
        id: numeric,
        kind: queuedRecord.kind,
        reason: 'write',
        args: [...queuedRecord.args],
        timeout: queuedRecord.timeout || 10 * 60 * 1000,
        library_id: queuedRecord.library_id || null,
        dataset_id: queuedRecord.dataset_id || null,
        component_id: queuedRecord.component_id || null,
        trash_id: queuedRecord.trash_id || null,
        library_ids: normalizeLibraryIds(queuedRecord.library_ids),
        name: queuedRecord.name || null,
        created_at: queuedRecord.created_at || nowIso(),
      };
      let insertAt = jobQueue.findIndex((item) => !WRITE_KINDS.has(item.kind));
      if (insertAt < 0) insertAt = jobQueue.length;
      jobQueue.splice(insertAt, 0, queued);
      pumpJobs();
      sendJson(res, 200, { ok: true, accepted: true, pending_writes: pendingWritesSnapshot() });
    });
    return disposers;
  }

  ctx.effect(() => {
    const webServer = ctx.webServer ?? ctx.get?.('webServer');
    if (!webServer || typeof webServer.register !== 'function') {
      throw new Error('[omicsds] webServer service is unavailable');
    }
    const disposers = collect(webServer);
    return () => {
      downloadDisposed = true;
      if (activeDownload?.external && activeDownload.timer) clearInterval(activeDownload.timer);
      for (const dispose of disposers) {
        try { dispose(); } catch { /* ignore single disposer errors */ }
      }
    };
  });
}
