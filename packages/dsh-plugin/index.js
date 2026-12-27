/**
 * Host half of the Omics Data DSH plugin.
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
    if (path.isAbsolute(c) || c.includes(path.sep)) {
      if (fs.existsSync(c)) return c;
    } else {
      return c; // resolved through PATH; execFile will report a clear error if missing
    }
  }
  return null;
}

async function callCli(cli, args, home, timeout = 120000) {
  const { stdout } = await execFileAsync(cli, args, {
    cwd: here,
    env: { ...process.env, OMICSDS_HOME: home, PYTHONUTF8: '1' },
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout,
    windowsHide: true,
  });
  return stdout;
}

function readCache(home) {
  try {
    const text = fs.readFileSync(path.join(home, 'catalog.json'), 'utf8');
    return JSON.parse(text);
  } catch {
    return null;
  }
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

function isWithinPath(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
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

  let libraryRoot;
  try {
    libraryRoot = fs.realpathSync(String(lib.path || ''));
  } catch {
    throw new Error('库路径当前不可用');
  }
  const datasetRoot = path.resolve(libraryRoot, String(dataset.relative_path));
  if (!isWithinPath(libraryRoot, datasetRoot)) throw new Error('数据集登记路径不在库目录内');
  const bundleFiles = path.resolve(datasetRoot, 'bundles', bundleId, 'files');
  if (!isWithinPath(libraryRoot, bundleFiles)) throw new Error('数据目录不在库目录内');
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
  let resumeTimer = null;
  const WRITE_KINDS = new Set(['edit', 'rename', 'create', 'register', 'restore', 'delete-dataset', 'delete-content']);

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
      progress: {
        files_total: Number(progress.files_total) || 0,
        files_done: Number(progress.files_done) || 0,
        bytes_total: Number.isFinite(Number(progress.bytes_total)) ? Number(progress.bytes_total) : null,
        bytes_done: Number(progress.bytes_done) || 0,
        current_file: progress.current_file || null,
        current_bytes: Number(progress.current_bytes) || 0,
        current_total: Number.isFinite(Number(progress.current_total)) ? Number(progress.current_total) : null,
        percent: Number.isFinite(Number(progress.percent)) ? Number(progress.percent) : null,
      },
    };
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
    return readDownloadJobs().filter((job) => job.status === 'queued' || job.status === 'running');
  }

  function hasActiveDownloadFor(datasetId, componentIds = null) {
    const wanted = componentIds ? new Set(componentIds.map(String)) : null;
    return activeDownloadJobs().some((job) => {
      if (String(job.dataset_id || '') !== String(datasetId || '')) return false;
      if (!wanted) return true;
      return (job.component_ids || []).some((id) => wanted.has(String(id)));
    });
  }

  function spawnDownload(jobId) {
    if (downloadDisposed || activeDownload) return;
    const job = readDownloadJob(jobId);
    if (!job) return;
    if (job.status === 'done' || job.status === 'failed') return;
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
    const args = ['download', String(job.dataset_id), '--library', String(job.library_root), '--job-file', file, '--json'];
    let child;
    try {
      child = spawn(cli, args, {
        cwd: here,
        env: { ...process.env, OMICSDS_HOME: home, PYTHONUTF8: '1' },
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch (err) {
      markDownloadFailed(jobId, `无法启动下载进程：${err?.message || String(err)}`);
      return;
    }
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

  function finishDownload(jobId, code, reason) {
    if (!activeDownload || activeDownload.id !== jobId) return;
    if (activeDownload.external && activeDownload.timer) clearInterval(activeDownload.timer);
    const wasExternal = !!activeDownload.external;
    activeDownload = null;
    removeWorkerPid(jobId);
    if (downloadDisposed) return;
    const job = readDownloadJob(jobId);
    if (!wasExternal && job && job.status !== 'done' && job.status !== 'failed') {
      markDownloadFailed(jobId, code === 0 ? '下载进程已结束，但未写入完成状态' : (reason || '下载进程异常退出'));
    }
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
      if (current && (current.status === 'done' || current.status === 'failed')) {
        clearInterval(state.timer);
        if (activeDownload === state) {
          activeDownload = null;
          removeWorkerPid(jobId);
          if (!downloadDisposed) pumpDownloads();
        }
        return;
      }
      if (!alive) {
        clearInterval(state.timer);
        if (activeDownload === state) {
          activeDownload = null;
          removeWorkerPid(jobId);
          const latest = readDownloadJob(jobId);
          if (latest && latest.status !== 'done' && latest.status !== 'failed') {
            const stamp = nowIso();
            writeDownloadJob({ ...latest, status: 'queued', error: null, updated_at: stamp });
            downloadQueue.unshift(jobId);
          }
          if (!downloadDisposed) pumpDownloads();
        }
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
      if (!job || job.status === 'done' || job.status === 'failed') continue;
      spawnDownload(jobId);
      return;
    }
  }

  function resumeInterruptedDownloads() {
    if (downloadDisposed) return;
    const jobs = readDownloadJobs();
    for (const job of jobs) {
      if (job.status === 'done' || job.status === 'failed') continue;
      const pid = readWorkerPid(job.id);
      if (pid && pidAlive(pid) && attachExternalDownload(job.id)) continue;
      if (pid) removeWorkerPid(job.id);
      if (job.status === 'running') {
        try {
          writeDownloadJob({ ...job, status: 'queued', error: null, updated_at: nowIso() });
        } catch { /* spawn will surface the failure */ }
      }
      enqueueDownload(job.id);
    }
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
      progress: {
        files_total: 0, files_done: 0, bytes_total: null, bytes_done: 0,
        current_file: null, current_bytes: 0, current_total: null, percent: null,
      },
      result: null,
    };
  }

  function jobSnapshot() {
    if (!currentJob) return null;
    return {
      ...currentJob,
      warnings: Array.isArray(currentJob.warnings) ? [...currentJob.warnings] : [],
    };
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
      cli: { found: !!cli, path: cli || '', home, warning: cli ? null : '未找到 omicsds CLI；仅显示本地缓存。' },
    };
  }

  function pumpJobs() {
    if (jobRunning) return;
    const next = jobQueue.shift();
    if (!next) return;
    jobRunning = true;
    const startGen = mutationGen;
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
    const cli = getCli();
    const run = cli ? callCli(cli, next.args, home, next.timeout || 30 * 60 * 1000) : Promise.reject(new Error('未找到 omicsds CLI'));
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
      } else if (next.kind === 'restore' || next.kind === 'delete-dataset' || next.kind === 'delete-content') {
        markMutation();
      }
      // A lightweight write landed while a full scan was running: scan once
      // more so its older snapshot can never remain cached.
      if (next.kind === 'refresh' && mutationGen !== startGen && !jobQueue.some((job) => job.kind === 'refresh')) {
        jobQueue.push({ id: ++jobSeq, kind: 'refresh', reason: 'followup', args: ['refresh', '--json'], timeout: 30 * 60 * 1000 });
      }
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
    // Authoritative small writes jump ahead of queued derived work. They never
    // block the HTTP response; the UI applies optimistic state immediately.
    jobQueue.unshift({
      id: ++jobSeq,
      kind,
      reason: 'write',
      args,
      timeout: meta.timeout || 10 * 60 * 1000,
      library_id: meta.library_id || null,
      dataset_id: meta.dataset_id || null,
      name: meta.name || null,
    });
    pumpJobs();
    return jobSnapshot();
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
      cli: { found: !!cli, path: cli || '', home, warning: cli ? null : '未找到 omicsds CLI；仅显示本地缓存。' },
    };
  }

  function collect(webServer) {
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
        home,
        cli: { found: !!cli, path: cli || '' },
        catalog_cached: fs.existsSync(path.join(home, 'catalog.json')),
      });
    });

    route('GET', `${API}/catalog`, async (_req, res) => {
      // Hot path: return the last local snapshot immediately. Only an explicit
      // refresh or a write runs the scanning CLI and INDEX regeneration.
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
      const cached = readCache(home);
      if (!cached) {
        if (!autoRefreshCoolingDown() && !writeJobActive()) requestRefresh('auto');
        sendJson(res, 200, { ok: true, changed: false, revision: null, background: jobSnapshot(), download_jobs: downloadJobSnapshots() });
        return;
      }
      // Disk insertion/removal or a new registration changes the cheap live
      // signature while the cached online flags are stale → schedule a scan in
      // the background and answer this poll immediately.
      if (await catalogNeedsRefresh(cached)) {
        if (!autoRefreshCoolingDown() && !writeJobActive()) requestRefresh('auto');
        sendJson(res, 200, { ok: true, changed: false, revision: revisionFor(cached), background: jobSnapshot(), download_jobs: downloadJobSnapshots() });
        return;
      }
      // A CLI refresh by the Skill/Agent already updated catalog.json. Report
      // its new lightweight revision; the Client fetches that fresh snapshot.
      sendJson(res, 200, { ok: true, changed: false, revision: revisionFor(cached), background: jobSnapshot(), download_jobs: downloadJobSnapshots() });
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
      const job = requestWrite('edit', args, { library_id: libraryId, dataset_id: datasetId });
      sendJson(res, 200, { ok: true, accepted: true, background: job, job });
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

    route('POST', `${API}/library/create`, async (req, res) => {
      const body = await readJsonBody(req);
      const targetPath = String(body.path || '').trim();
      const name = String(body.name || '').trim();
      if (!targetPath) throw new Error('请填写库根目录路径');
      if (!name) throw new Error('请填写库名称');
      const cli = getCli();
      if (!cli) throw new Error('未找到 omicsds CLI，无法创建库');
      const args = ['library', 'create', '--path', targetPath, '--name', name, '--json'];
      const job = requestWrite('create', args, { name });
      sendJson(res, 200, { ok: true, accepted: true, background: job, job });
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
      const job = requestWrite('rename', ['library', 'rename', '--id', libraryId, '--name', name, '--json'], { library_id: libraryId, name });
      sendJson(res, 200, { ok: true, accepted: true, background: job, job });
    });

    route('POST', `${API}/library/register`, async (req, res) => {
      const body = await readJsonBody(req);
      const targetPath = String(body.path || '').trim();
      if (!targetPath) throw new Error('请填写已有库的根目录路径');
      const cli = getCli();
      if (!cli) throw new Error('未找到 omicsds CLI，无法登记库');
      const args = ['library', 'register', '--path', targetPath, '--defer-refresh', '--json'];
      const job = requestWrite('register', args, {});
      sendJson(res, 200, { ok: true, accepted: true, background: job, job });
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

    route('POST', `${API}/download`, async (req, res) => {
      const body = await readJsonBody(req);
      const libraryId = String(body.library_id || '').trim();
      const datasetId = String(body.dataset_id || '').trim();
      if (!libraryId || !datasetId) throw new Error('缺少数据集所属库或数据集 ID');
      const { catalog, lib } = onlineLibrary(libraryId);
      const dataset = catalogDataset(catalog, libraryId, datasetId);
      const components = Array.isArray(dataset.components) ? dataset.components : [];
      const active = activeDownloadJobs().filter((job) => job.dataset_id === datasetId && job.library_id === libraryId);
      const busyComponents = new Set(active.flatMap((job) => job.component_ids || []).map(String));
      let componentIds;
      if (body.all === true) {
        componentIds = components
          .filter((component) => ['not_downloaded', 'unknown'].includes(component.local_status || 'unknown'))
          .filter((component) => Number(component.download_file_count) > 0)
          .map((component) => component.component_id)
          .filter((id) => !busyComponents.has(String(id)));
        if (!componentIds.length) throw new Error('没有可下载的内容：请刷新目录确认未下载内容已登记直接下载源');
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
          if (!(Number(component.download_file_count) > 0)) throw new Error('该内容尚未登记直接下载源');
          if (busyComponents.has(componentId)) throw new Error('该内容正在下载中');
        }
      }
      if (hasActiveDownloadFor(datasetId, componentIds)) throw new Error('所选内容已有下载任务');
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
      if (job.status !== 'failed') throw new Error('只有失败的下载任务可以重试');
      const { catalog, lib } = onlineLibrary(String(job.library_id || ''));
      if (path.resolve(String(lib.path || '')) !== path.resolve(String(job.library_root || ''))) {
        throw new Error('库路径已变化，请刷新目录后重新发起下载');
      }
      const dataset = catalogDataset(catalog, String(job.library_id), String(job.dataset_id || ''));
      const components = Array.isArray(dataset.components) ? dataset.components : [];
      for (const componentId of job.component_ids || []) {
        const component = components.find((item) => item.component_id === componentId);
        if (!component) throw new Error(`找不到内容：${componentId}`);
        if (!['not_downloaded', 'unknown'].includes(component.local_status || 'unknown')) {
          throw new Error('所选内容已有本地文件，无需重试下载');
        }
        if (!(Number(component.download_file_count) > 0)) throw new Error('该内容尚未登记直接下载源');
      }
      if (activeDownload && activeDownload.id === jobId) throw new Error('该下载任务仍在运行');
      if (hasActiveDownloadFor(String(job.dataset_id || ''), job.component_ids || [])) throw new Error('所选内容已有其他下载任务');
      const stamp = nowIso();
      writeDownloadJob({ ...job, status: 'queued', error: null, resumable: true, finished_at: null, updated_at: stamp });
      enqueueDownload(jobId);
      sendJson(res, 200, {
        ok: true,
        accepted: true,
        job: publicDownloadJob(readDownloadJob(jobId)),
        download_jobs: downloadJobSnapshots(),
      });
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
      if (hasActiveDownloadFor(datasetId)) throw new Error('该数据集正在下载中；请等待下载完成后再删除');
      const args = ['delete', 'dataset', datasetId, '--library', lib.path, '--yes', '--json'];
      const job = requestWrite('delete-dataset', args, {
        library_id: libraryId, dataset_id: datasetId, timeout: 60 * 60 * 1000,
      });
      sendJson(res, 200, { ok: true, accepted: true, background: job, job });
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
      if (hasActiveDownloadFor(datasetId, [componentId])) throw new Error('该内容正在下载中；请等待下载完成后再删除');
      const args = [
        'delete', 'content', datasetId, '--library', lib.path, '--component', componentId, '--yes', '--json',
      ];
      const job = requestWrite('delete-content', args, {
        library_id: libraryId, dataset_id: datasetId, timeout: 60 * 60 * 1000,
      });
      sendJson(res, 200, { ok: true, accepted: true, background: job, job });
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
      const job = requestWrite('restore', args, {
        library_id: libraryId, timeout: 30 * 60 * 1000,
      });
      sendJson(res, 200, { ok: true, accepted: true, background: job, job });
    });
    return disposers;
  }

  ctx.effect(() => {
    const webServer = ctx.webServer ?? ctx.get?.('webServer');
    if (!webServer || typeof webServer.register !== 'function') {
      throw new Error('[omicsds] webServer service is unavailable');
    }
    const disposers = collect(webServer);
    resumeTimer = setTimeout(() => {
      resumeTimer = null;
      try { resumeInterruptedDownloads(); } catch { /* queue errors are surfaced per job */ }
    }, 350);
    if (typeof resumeTimer.unref === 'function') resumeTimer.unref();
    return () => {
      downloadDisposed = true;
      if (resumeTimer) clearTimeout(resumeTimer);
      if (activeDownload?.external && activeDownload.timer) clearInterval(activeDownload.timer);
      for (const dispose of disposers) {
        try { dispose(); } catch { /* ignore single disposer errors */ }
      }
    };
  });
}
