import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as plugin from '../packages/dsh-plugin/index.js';

const cli = path.resolve(process.cwd(), '.venv', process.platform === 'win32' ? 'Scripts/omicsds.exe' : 'bin/omicsds');
assert.ok(fs.existsSync(cli), `missing CLI for download refresh test: ${cli}`);

async function invokeJson(route, method, payload) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.method = method;
    req.destroy = () => {};
    let status = 0;
    const res = {
      writableEnded: false,
      writeHead(code) { status = code; },
      end(body) {
        res.writableEnded = true;
        try { resolve({ status, payload: JSON.parse(body) }); } catch (err) { reject(err); }
      },
    };
    route.handler(req, res).catch(reject);
    queueMicrotask(() => {
      req.emit('data', Buffer.from(JSON.stringify(payload ?? {})));
      req.emit('end');
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'omicsds-host-download-refresh-'));
const home = path.join(tempRoot, 'home');
const libraryRoot = path.join(tempRoot, 'library');
let cleanup = null;

function startHost(homeDir, cliPath) {
  const routes = new Map();
  let dispose = null;
  plugin.apply({
    webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } },
    effect(effect) { dispose = effect(); return dispose; },
  }, { home: homeDir, cli: cliPath });
  cleanup = dispose;
  return {
    routes,
    dispose() {
      if (typeof dispose === 'function') dispose();
      if (cleanup === dispose) cleanup = null;
    },
  };
}

function makeDoneDownloadJob(id, refreshStatus, refreshError = '') {
  return {
    schema: 'omics-download-job/v1',
    id,
    library_id: 'LIB-REFRESH',
    library_root: libraryRoot,
    dataset_id: 'SYN-MISSING',
    component_ids: ['c1'],
    status: 'done',
    created_at: '2020-01-01T00:00:00.000Z',
    started_at: '2020-01-01T00:00:01.000Z',
    updated_at: '2020-01-01T00:00:02.000Z',
    finished_at: '2020-01-01T00:00:02.000Z',
    error: null,
    resumable: true,
    proxy: null,
    refresh_status: refreshStatus,
    refresh_error: refreshError,
    progress: {
      files_total: 1, files_done: 1, bytes_total: 4, bytes_done: 4, current_file: null,
      current_bytes: 0, current_total: null, percent: 100, phase: 'done', phase_detail: '',
    },
    preflight: null,
    warnings: [],
    result: null,
  };
}

async function waitForRefresh(pollRoute, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await invokeJson(pollRoute, 'GET');
    const bg = last.payload.background;
    if (bg && bg.kind === 'refresh' && bg.status === 'done') return bg;
    if (bg && bg.kind === 'refresh' && bg.status === 'failed') return bg;
    await sleep(50);
  }
  throw new Error(`refresh job did not settle: ${JSON.stringify(last?.payload?.background)}`);
}

try {
  const env = { ...process.env, OMICSDS_HOME: home, PYTHONUTF8: '1' };
  execFileSync(cli, ['--home', home, 'library', 'create', '--path', libraryRoot, '--name', 'Refresh fixture'], {
    env, encoding: 'utf8',
  });
  execFileSync(cli, ['--home', home, 'refresh', '--json'], { env, encoding: 'utf8' });
  const registryText = fs.readFileSync(path.join(home, 'registry.yaml'), 'utf8');
  const libraryId = registryText.match(/id:\s*(\S+)/)?.[1];
  assert.ok(libraryId);
  const jobsDir = path.join(home, 'download-jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const doneJob = makeDoneDownloadJob('dl-refresh-test', 'pending');
  doneJob.library_id = libraryId;
  const doneJobPath = path.join(jobsDir, `${doneJob.id}.json`);
  fs.writeFileSync(doneJobPath, JSON.stringify(doneJob, null, 2), 'utf8');
  const stagingDir = path.join(libraryRoot, 'staging', 'downloads', doneJob.id);
  fs.mkdirSync(stagingDir, { recursive: true });
  fs.writeFileSync(path.join(stagingDir, 'part.bin'), 'kept', 'utf8');

  // Host/open-catalog compensation: done+pending download schedules one refresh,
  // and the successful refresh settles the download's refresh status atomically.
  const host = startHost(home, cli);
  const catalogRoute = host.routes.get('/omicsds/api/catalog');
  const pollRoute = host.routes.get('/omicsds/api/catalog/poll');
  const pauseRoute = host.routes.get('/omicsds/api/download/pause');
  const cancelRoute = host.routes.get('/omicsds/api/download/cancel');
  const opened = await invokeJson(catalogRoute, 'GET');
  assert.equal(opened.status, 200, JSON.stringify(opened.payload));
  assert.deepEqual(opened.payload.pending_writes, []);
  const listed = opened.payload.download_jobs.find((job) => job.id === doneJob.id);
  assert.equal(listed.refresh_status, 'pending');
  assert.equal(listed.refresh_error, '');
  const refreshBg = await waitForRefresh(pollRoute);
  assert.equal(refreshBg.status, 'done', refreshBg.error || 'refresh should succeed');
  let settledJob = null;
  for (let i = 0; i < 60; i += 1) {
    settledJob = JSON.parse(fs.readFileSync(doneJobPath, 'utf8'));
    if (settledJob.refresh_status === 'done') break;
    await sleep(50);
  }
  assert.equal(settledJob.refresh_status, 'done', 'successful refresh clears pending refresh state');
  assert.equal(settledJob.refresh_error, '');
  assert.equal(typeof settledJob.refresh_updated_at, 'string');
  assert.equal(settledJob.status, 'done');
  assert.equal(settledJob.updated_at, doneJob.updated_at, 'refresh settlement does not rewrite unrelated job timestamps');

  // A completed download ignores late pause/cancel requests: HTTP 200 already_done
  // without deleting the job record or staging content.
  const pausedLate = await invokeJson(pauseRoute, 'POST', { job_id: doneJob.id });
  assert.equal(pausedLate.status, 200, JSON.stringify(pausedLate.payload));
  assert.equal(pausedLate.payload.ok, true);
  assert.equal(pausedLate.payload.accepted, false);
  assert.equal(pausedLate.payload.outcome, 'already_done');
  assert.match(pausedLate.payload.message, /下载已完成，无法再暂停/);
  assert.equal(pausedLate.payload.job.id, doneJob.id);
  assert.equal(pausedLate.payload.job.refresh_status, 'done');
  assert.equal(pausedLate.payload.download_jobs.some((job) => job.id === doneJob.id), true);
  assert.equal(fs.existsSync(doneJobPath), true);
  assert.equal(fs.existsSync(path.join(stagingDir, 'part.bin')), true);
  const cancelledLate = await invokeJson(cancelRoute, 'POST', { job_id: doneJob.id });
  assert.equal(cancelledLate.status, 200, JSON.stringify(cancelledLate.payload));
  assert.equal(cancelledLate.payload.accepted, false);
  assert.equal(cancelledLate.payload.outcome, 'already_done');
  assert.match(cancelledLate.payload.message, /下载已完成，无法取消/);
  assert.equal(cancelledLate.payload.job.id, doneJob.id);
  assert.equal(cancelledLate.payload.download_jobs.some((job) => job.id === doneJob.id), true);
  assert.equal(fs.existsSync(doneJobPath), true);
  assert.equal(fs.existsSync(path.join(stagingDir, 'part.bin')), true);
  host.dispose();

  // A failed refresh leaves refresh_status failed and is not auto-requeued in this session.
  const failedHome = path.join(tempRoot, 'failed-home');
  fs.mkdirSync(path.join(failedHome, 'download-jobs'), { recursive: true });
  const failedJob = makeDoneDownloadJob('dl-refresh-failed', 'failed', 'previous refresh failure');
  const failedJobPath = path.join(failedHome, 'download-jobs', `${failedJob.id}.json`);
  fs.writeFileSync(failedJobPath, JSON.stringify(failedJob, null, 2), 'utf8');
  fs.writeFileSync(path.join(failedHome, 'catalog.json'), JSON.stringify({
    schema: 'omics-catalog/v1', generated_at: '2020-01-01T00:00:03.000Z',
    libraries: [], datasets: [], assets: [], recycle_bin: [], duplicates: [], warnings: [],
  }), 'utf8');
  const fakeCli = path.join(failedHome, process.platform === 'win32' ? 'fake-cli.exe' : 'fake-cli');
  fs.writeFileSync(fakeCli, 'not a real executable', 'utf8');
  const failedHost = startHost(failedHome, fakeCli);
  const failedCatalog = await invokeJson(failedHost.routes.get('/omicsds/api/catalog'), 'GET');
  assert.equal(failedCatalog.status, 200);
  assert.equal(failedCatalog.payload.download_jobs.find((job) => job.id === failedJob.id).refresh_status, 'failed');
  const failedPollRoute = failedHost.routes.get('/omicsds/api/catalog/poll');
  let failedBg = null;
  for (let i = 0; i < 60; i += 1) {
    await sleep(50);
    const poll = await invokeJson(failedPollRoute, 'GET');
    const bg = poll.payload.background;
    if (bg && bg.kind === 'refresh' && bg.status === 'failed') { failedBg = bg; break; }
  }
  assert.ok(failedBg, 'auto compensation refresh should fail with the fake CLI');
  const failedId = failedBg.id;
  for (let i = 0; i < 6; i += 1) {
    await sleep(60);
    const poll = await invokeJson(failedPollRoute, 'GET');
    assert.equal(poll.payload.background?.id, failedId, 'same job is not auto-requeued after refresh failure');
    assert.equal(poll.payload.background?.status, 'failed');
  }
  const afterFailure = JSON.parse(fs.readFileSync(failedJobPath, 'utf8'));
  assert.equal(afterFailure.refresh_status, 'failed', 'failed refresh keeps download refresh status for manual retry');
  assert.equal(afterFailure.refresh_error, 'previous refresh failure');
  failedHost.dispose();
  console.log('omicsds DSH download refresh ok: compensation refresh settles done jobs, failed refresh stays for manual retry, late stop is already_done');
} finally {
  if (typeof cleanup === 'function') cleanup();
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* Windows handle release */ }
}
