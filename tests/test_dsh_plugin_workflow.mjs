import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import * as plugin from '../packages/dsh-plugin/index.js';

const cli = path.resolve(process.cwd(), '.venv', process.platform === 'win32' ? 'Scripts/omicsds.exe' : 'bin/omicsds');
assert.ok(fs.existsSync(cli), `missing CLI for integration test: ${cli}`);
const routes = {};
const data = Buffer.from('gene\tvalue\n' + 'g1\t1\n'.repeat(4096), 'utf8');
const dataSha = createHash('sha256').update(data).digest('hex');
routes['/counts.tsv'] = data;
const slowData = Buffer.alloc(3 * 1024 * 1024, 0x61);
const slowSha = createHash('sha256').update(slowData).digest('hex');
routes['/slow.bin'] = slowData;
const slowResponses = new Set();
const requests = [];
const server = http.createServer((req, res) => {
  requests.push({ url: req.url, range: req.headers.range || null });
  const body = routes[req.url];
  if (!body) { res.statusCode = 404; res.end(); return; }
  let start = 0;
  let status = 200;
  if (req.headers.range && req.headers.range.startsWith('bytes=')) {
    const parsed = Number(req.headers.range.slice('bytes='.length).split('-', 1)[0] || '0');
    if (Number.isInteger(parsed) && parsed >= 0 && parsed < body.length) {
      start = parsed;
      status = 206;
    }
  }
  const chunk = body.subarray(start);
  const headers = {
    'content-type': 'application/octet-stream', 'content-length': chunk.length, 'accept-ranges': 'bytes',
  };
  if (status === 206) headers['content-range'] = `bytes ${start}-${body.length - 1}/${body.length}`;
  res.writeHead(status, headers);
  if (req.url === '/slow.bin' && !req.headers.range) {
    // Deliver more than one downloader read chunk, then hold the connection open
    // so the test can terminate the worker mid-file and exercise Host resume.
    res.write(chunk.subarray(0, 1536 * 1024));
    slowResponses.add(res);
    res.on('close', () => slowResponses.delete(res));
    return;
  }
  res.end(chunk);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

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
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'omicsds-host-workflow-'));
const home = path.join(tempRoot, 'home');
const libraryRoot = path.join(tempRoot, 'library');
const oldEnv = { proxy: process.env.OMICSDS_PROXY, noProxy: process.env.NO_PROXY };
let cleanup = null;

try {
  process.env.OMICSDS_PROXY = 'none';
  process.env.NO_PROXY = '127.0.0.1,localhost';
  const env = { ...process.env, OMICSDS_HOME: home, PYTHONUTF8: '1' };
  execFileSync(cli, ['--home', home, 'library', 'create', '--path', libraryRoot, '--name', 'Synthetic workflow'], {
    env, encoding: 'utf8',
  });
  const libraryId = fs.readFileSync(path.join(home, 'registry.yaml'), 'utf8').match(/id:\s*(\S+)/)?.[1];
  assert.ok(libraryId, 'synthetic library id exists');
  const dsDir = path.join(libraryRoot, 'datasets', 'public', 'SYN-HOST');
  fs.mkdirSync(dsDir, { recursive: true });
  fs.writeFileSync(path.join(dsDir, 'dataset.yaml'), [
    'schema: omics-dataset/v1', 'id: SYN-HOST', 'title: Synthetic host workflow', 'origin: public',
    'source: Local test', 'data_type: bulk RNA-seq', 'assay: RNA-seq', 'species: Homo sapiens',
    'summary: Synthetic host fixture.', 'local_state: not_downloaded', 'size_gib: 0.0', '',
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(dsDir, 'components.tsv'), [
    'component_id\tname\ttype\tpurpose\tpurpose_short\tscope\tlocal_status\tbundle_id\tlocal_dir\tlocal_size_gib\tsource_url\tnotes',
    `comp-host\tCounts for host flow\tauthor_processed\t用于宿主端到端测试的计数矩阵。\t计数矩阵\t\tnot_downloaded\t\t\t\t${baseUrl}/counts.tsv\t`,
    '',
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(dsDir, 'downloads.tsv'), [
    'component_id\tpath\turl\tsize_bytes\tsha256',
    `comp-host\tprocessed/counts.tsv\t${baseUrl}/counts.tsv\t${data.length}\t${dataSha}`,
    '',
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(dsDir, 'README.md'), '# SYN-HOST\n', 'utf8');
  const assetDir = path.join(libraryRoot, 'derived', 'AS-HOST');
  fs.mkdirSync(assetDir, { recursive: true });
  fs.writeFileSync(path.join(assetDir, 'asset.yaml'), [
    'schema: omics-derived-asset/v1', 'id: AS-HOST', 'title: Reusable host summary',
    'derived_from:', '  - SYN-HOST', 'status: validated', '',
  ].join('\n'), 'utf8');
  execFileSync(cli, ['--home', home, 'refresh', '--json'], { env, encoding: 'utf8' });

  const registered = new Map();
  const ctx = {
    webServer: {
      register(route) {
        registered.set(route.path, route);
        return () => registered.delete(route.path);
      },
    },
    effect(effect) { cleanup = effect(); return cleanup; },
  };
  plugin.apply(ctx, { home, cli });
  const route = (name) => registered.get(`/omicsds/api/${name}`);
  let catalogRoute = route('catalog');
  let pollRoute = route('catalog/poll');
  let downloadRoute = route('download');
  const initialCatalog = await invokeJson(catalogRoute, 'GET');
  assert.equal(initialCatalog.status, 200);
  assert.equal(initialCatalog.payload.datasets[0].components[0].local_status, 'not_downloaded');
  assert.equal(initialCatalog.payload.datasets[0].components[0].download_file_count, 1);
  assert.equal(Array.isArray(initialCatalog.payload.download_jobs), true);
  assert.equal(Array.isArray(initialCatalog.payload.recycle_bin), true);
  let revision = initialCatalog.payload.revision;

  async function refreshCatalog() {
    const response = await invokeJson(catalogRoute, 'GET');
    assert.equal(response.status, 200);
    revision = response.payload.revision;
    return response.payload;
  }
  async function waitDownloadJob(jobId) {
    for (let i = 0; i < 250; i += 1) {
      const poll = await invokeJson(pollRoute, 'GET');
      const job = (poll.payload.download_jobs || []).find((item) => item.id === jobId);
      if (job && job.status === 'done') return job;
      if (job && job.status === 'failed') throw new Error(`download failed: ${job.error}`);
      await sleep(80);
    }
    throw new Error(`download job ${jobId} did not finish`);
  }
  async function waitCatalogRevision(previous) {
    for (let i = 0; i < 250; i += 1) {
      await sleep(80);
      const poll = await invokeJson(pollRoute, 'GET');
      if (poll.payload.revision && poll.payload.revision !== previous) return poll.payload.revision;
    }
    throw new Error('catalog revision did not change after background work');
  }
  async function waitBackground(kind) {
    for (let i = 0; i < 300; i += 1) {
      const poll = await invokeJson(pollRoute, 'GET');
      const background = poll.payload.background;
      if (background && background.kind === kind && background.status === 'done') return background;
      if (background && background.kind === kind && background.status === 'failed') {
        throw new Error(`${kind} failed: ${background.error}`);
      }
      await sleep(80);
    }
    throw new Error(`background job ${kind} did not finish`);
  }

  // 1) Host download queue runs the real CLI; files, metadata and cache update.
  const startedAt = Date.now();
  const started = await invokeJson(downloadRoute, 'POST', {
    library_id: libraryId, dataset_id: 'SYN-HOST', component_ids: ['comp-host'],
  });
  assert.equal(started.status, 200, JSON.stringify(started.payload));
  assert.equal(started.payload.accepted, true);
  assert.ok(Date.now() - startedAt < 1000, 'download request returns immediately');
  assert.equal(['queued', 'running'].includes(started.payload.job.status), true);
  const firstJob = await waitDownloadJob(started.payload.job.id);
  assert.equal(firstJob.progress.percent, 100);
  assert.equal(firstJob.proxy.mode, 'none');
  await waitCatalogRevision(revision);
  let catalog = await refreshCatalog();
  assert.equal(catalog.datasets[0].local_state, 'downloaded');
  assert.equal(catalog.datasets[0].components[0].local_status, 'downloaded');
  const bundleId = catalog.datasets[0].components[0].bundle_id;
  assert.ok(bundleId.startsWith('dl-'));
  assert.deepEqual(
    fs.readFileSync(path.join(dsDir, 'bundles', bundleId, 'files', 'processed', 'counts.tsv')),
    data,
  );
  assert.equal(fs.existsSync(path.join(home, 'download-jobs', `${started.payload.job.id}.json.pid`)), false);
  const duplicateDownload = await invokeJson(downloadRoute, 'POST', {
    library_id: libraryId, dataset_id: 'SYN-HOST', component_ids: ['comp-host'],
  });
  assert.equal(duplicateDownload.status, 400);
  assert.match(duplicateDownload.payload.error, /先删除本地内容|正在下载中/);

  // 2) Preview then delete component local content through the metadata write queue.
  const contentPreview = await invokeJson(route('content/delete/preview'), 'POST', {
    library_id: libraryId, dataset_id: 'SYN-HOST', component_id: 'comp-host',
  });
  assert.equal(contentPreview.status, 200, JSON.stringify(contentPreview.payload));
  assert.equal(contentPreview.payload.plan.can_delete, true);
  assert.equal(contentPreview.payload.plan.estimated_files, 1);
  const acceptedDelete = await invokeJson(route('content/delete'), 'POST', {
    library_id: libraryId, dataset_id: 'SYN-HOST', component_id: 'comp-host',
  });
  assert.equal(acceptedDelete.status, 200, JSON.stringify(acceptedDelete.payload));
  assert.equal(acceptedDelete.payload.background.kind, 'delete-content');
  await waitBackground('delete-content');
  let nextRevision = await waitCatalogRevision(revision);
  assert.notEqual(nextRevision, revision);
  catalog = await refreshCatalog();
  assert.equal(catalog.datasets[0].components[0].local_status, 'not_downloaded');
  assert.equal(fs.existsSync(path.join(dsDir, 'bundles', bundleId)), false);
  assert.equal(fs.existsSync(path.join(dsDir, 'downloads.tsv')), true);

  // 3) Download all again, then delete the dataset (content removed, shell to recycle bin).
  const again = await invokeJson(downloadRoute, 'POST', {
    library_id: libraryId, dataset_id: 'SYN-HOST', all: true,
  });
  assert.equal(again.status, 200, JSON.stringify(again.payload));
  await waitDownloadJob(again.payload.job.id);
  await waitCatalogRevision(revision);
  catalog = await refreshCatalog();
  assert.equal(catalog.datasets[0].components[0].local_status, 'downloaded');
  const datasetPreview = await invokeJson(route('dataset/delete/preview'), 'POST', {
    library_id: libraryId, dataset_id: 'SYN-HOST',
  });
  assert.equal(datasetPreview.status, 200, JSON.stringify(datasetPreview.payload));
  assert.equal(datasetPreview.payload.plan.can_delete, true);
  assert.equal(datasetPreview.payload.plan.bundle_count, 1);
  assert.equal(datasetPreview.payload.plan.derived_assets.length, 1);
  const acceptedDatasetDelete = await invokeJson(route('dataset/delete'), 'POST', {
    library_id: libraryId, dataset_id: 'SYN-HOST',
  });
  assert.equal(acceptedDatasetDelete.status, 200, JSON.stringify(acceptedDatasetDelete.payload));
  assert.equal(acceptedDatasetDelete.payload.background.kind, 'delete-dataset');
  await waitBackground('delete-dataset');
  await waitCatalogRevision(revision);
  catalog = await refreshCatalog();
  assert.equal(catalog.datasets.length, 0);
  assert.equal(catalog.recycle_bin.length, 1);
  assert.equal(catalog.recycle_bin[0].dataset_id, 'SYN-HOST');
  assert.equal(fs.existsSync(dsDir), false);
  assert.equal(fs.existsSync(path.join(assetDir, 'asset.yaml')), true);
  const trashId = catalog.recycle_bin[0].trash_id;

  // 4) Restore the shell from recycle bin; content stays not downloaded and downloads.tsv remains.
  const restore = await invokeJson(route('trash/restore'), 'POST', { library_id: libraryId, trash_id: trashId });
  assert.equal(restore.status, 200, JSON.stringify(restore.payload));
  assert.equal(restore.payload.background.kind, 'restore');
  await waitBackground('restore');
  await waitCatalogRevision(revision);
  catalog = await refreshCatalog();
  assert.equal(catalog.datasets.length, 1);
  assert.equal(catalog.datasets[0].components[0].local_status, 'not_downloaded');
  assert.equal(catalog.recycle_bin.length, 0);
  assert.equal(fs.existsSync(path.join(dsDir, 'downloads.tsv')), true);
  assert.equal(fs.existsSync(path.join(dsDir, 'bundles')), false);

  // 5) Close the plugin host/worker mid-download, then let a fresh Host instance
  // auto-resume the persistent job from its Range checkpoint.
  const resumeDir = path.join(libraryRoot, 'datasets', 'public', 'SYN-RESUME');
  fs.mkdirSync(resumeDir, { recursive: true });
  fs.writeFileSync(path.join(resumeDir, 'dataset.yaml'), [
    'schema: omics-dataset/v1', 'id: SYN-RESUME', 'title: Synthetic resume workflow', 'origin: public',
    'source: Local test', 'data_type: bulk RNA-seq', 'assay: RNA-seq', 'species: Homo sapiens',
    'summary: Synthetic resume fixture.', 'local_state: not_downloaded', 'size_gib: 0.0', '',
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(resumeDir, 'components.tsv'), [
    'component_id\tname\ttype\tpurpose\tpurpose_short\tscope\tlocal_status\tbundle_id\tlocal_dir\tlocal_size_gib\tsource_url\tnotes',
    `comp-resume\tResumable content\tauthor_processed\t用于宿主断点续传测试的大文件。\t大文件\t\tnot_downloaded\t\t\t\t${baseUrl}/slow.bin\t`,
    '',
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(resumeDir, 'downloads.tsv'), [
    'component_id\tpath\turl\tsize_bytes\tsha256',
    `comp-resume\traw/slow.bin\t${baseUrl}/slow.bin\t${slowData.length}\t${slowSha}`,
    '',
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(resumeDir, 'README.md'), '# SYN-RESUME\n', 'utf8');
  execFileSync(cli, ['--home', home, 'refresh', '--json'], { env, encoding: 'utf8' });
  catalog = await refreshCatalog();
  assert.equal(catalog.datasets.some((item) => item.dataset_id === 'SYN-RESUME'), true);

  const resumeStart = await invokeJson(downloadRoute, 'POST', {
    library_id: libraryId, dataset_id: 'SYN-RESUME', component_ids: ['comp-resume'],
  });
  assert.equal(resumeStart.status, 200, JSON.stringify(resumeStart.payload));
  const resumeJobId = resumeStart.payload.job.id;
  function findParts(dir) {
    if (!fs.existsSync(dir)) return [];
    const found = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) found.push(...findParts(full));
      else if (entry.name.endsWith('.part')) found.push(full);
    }
    return found;
  }
  let partialBytes = 0;
  for (let i = 0; i < 300; i += 1) {
    const parts = findParts(path.join(libraryRoot, 'staging', 'downloads', resumeJobId));
    partialBytes = parts.reduce((sum, file) => sum + fs.statSync(file).size, 0);
    if (partialBytes >= 1024 * 1024) break;
    await sleep(50);
  }
  assert.ok(partialBytes >= 1024 * 1024, `worker should have written a partial file, got ${partialBytes} bytes`);
  const pidFile = path.join(home, 'download-jobs', `${resumeJobId}.json.pid`);
  const workerPid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(Number.isInteger(workerPid) && workerPid > 0, 'worker pid persisted');
  // Simulate DSH closing: dispose the Host instance without touching job files,
  // then terminate the worker process that DSH would have owned.
  cleanup();
  cleanup = null;
  try { process.kill(workerPid, 'SIGTERM'); } catch { /* already exited */ }
  for (let i = 0; i < 100; i += 1) {
    let alive = false;
    try { process.kill(workerPid, 0); alive = true; } catch { alive = false; }
    if (!alive) break;
    await sleep(50);
  }
  // A fresh Host instance scans persisted jobs and resumes the running job.
  plugin.apply(ctx, { home, cli });
  catalogRoute = route('catalog');
  pollRoute = route('catalog/poll');
  downloadRoute = route('download');
  const resumedJob = await waitDownloadJob(resumeJobId);
  assert.equal(resumedJob.status, 'done');
  await waitCatalogRevision(revision);
  catalog = await refreshCatalog();
  const resumeDataset = catalog.datasets.find((item) => item.dataset_id === 'SYN-RESUME');
  assert.ok(resumeDataset, 'resumed dataset present in fresh catalog');
  assert.equal(resumeDataset.components[0].local_status, 'downloaded');
  const resumeBundle = resumeDataset.components[0].bundle_id;
  assert.deepEqual(
    fs.readFileSync(path.join(resumeDir, 'bundles', resumeBundle, 'files', 'raw', 'slow.bin')),
    slowData,
  );
  const slowRequests = requests.filter((item) => item.url === '/slow.bin');
  assert.ok(slowRequests.some((item) => item.range && item.range !== 'bytes=0-'), 'resume used an HTTP Range request');
  assert.equal(fs.existsSync(pidFile), false);
  console.log('omicsds DSH host workflow ok: download, delete content, recycle dataset, restore, resume after host restart');
} finally {
  if (typeof cleanup === 'function') cleanup();
  for (const response of slowResponses) {
    try { response.destroy(); } catch { /* socket already closed */ }
  }
  await new Promise((resolve) => server.close(resolve));
  if (oldEnv.proxy === undefined) delete process.env.OMICSDS_PROXY; else process.env.OMICSDS_PROXY = oldEnv.proxy;
  if (oldEnv.noProxy === undefined) delete process.env.NO_PROXY; else process.env.NO_PROXY = oldEnv.noProxy;
  // Background workers are awaited above; remove the synthetic home/library after the server is closed.
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* Windows may still release a worker handle briefly */ }
}
