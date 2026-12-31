import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as plugin from '../packages/dsh-plugin/index.js';

const pluginManifest = JSON.parse(
  fs.readFileSync(new URL('../packages/dsh-plugin/package.json', import.meta.url), 'utf8'),
);
assert.equal(
  pluginManifest.engines.dsh,
  '>=0.3.0-rc.3 <1.0.0-0 || ^0.4.0-alpha.2 || ^0.4.1-alpha.1',
  'The continuity-first range should keep 0.x stable DSH releases loadable while prerelease lines need explicit opt-in',
);
assert.deepEqual(
  pluginManifest.omicsds.dsh.tested,
  ['0.3.0-rc.5', '0.4.0-rc.1', '0.4.1-alpha.1'],
  'The manifest should list the DSH versions that were actually tested',
);
{
  const stableManifest = JSON.parse(fs.readFileSync(new URL('../release.json', import.meta.url), 'utf8'));
  const betaManifest = JSON.parse(fs.readFileSync(new URL('../release-beta.json', import.meta.url), 'utf8'));
  const isPrerelease = /-(?:beta|rc)\.\d+$/.test(pluginManifest.version);
  if (isPrerelease) {
    const currentBeta = betaManifest.releases.find((release) => release.version === pluginManifest.version);
    assert.ok(currentBeta, 'The beta release manifest should contain the current prerelease plugin version');
    assert.equal(currentBeta.engines.dsh, pluginManifest.engines.dsh, 'release-beta.json should reuse the plugin engines.dsh range');
    assert.deepEqual(currentBeta.dsh, pluginManifest.omicsds.dsh, 'release-beta.json should record the tested DSH versions');
    assert.deepEqual(currentBeta.toolchain, pluginManifest.omicsds.toolchain, 'The beta plugin should target the current toolchain');
    assert.ok(!stableManifest.releases.some((release) => release.version === pluginManifest.version),
      'A beta plugin version must not appear in the stable release manifest');
  } else {
    const stableRelease = stableManifest.releases.find((release) => release.version === pluginManifest.version);
    assert.ok(stableRelease, 'The stable release manifest should contain the current stable plugin version');
    assert.match(pluginManifest.version, /^\d+\.\d+\.\d+$/, 'A stable plugin version should be a SemVer release');
    assert.equal(stableRelease.engines.dsh, pluginManifest.engines.dsh, 'release.json should reuse the plugin engines.dsh range');
    assert.deepEqual(stableRelease.dsh, pluginManifest.omicsds.dsh, 'release.json should record the tested DSH versions');
    assert.deepEqual(stableRelease.toolchain, pluginManifest.omicsds.toolchain, 'The stable plugin should target the current toolchain');
    assert.equal(stableRelease.toolchain.version, pluginManifest.omicsds.toolchain.version);
  }
  const historicalBeta = betaManifest.releases.find((release) => release.version === '1.1.0-beta.1');
  assert.ok(historicalBeta, 'release-beta.json should retain the archived 1.1.0-beta.1 test release');
  assert.deepEqual(historicalBeta.toolchain, { version: '1.1.0', compatible: '^1.1.0' },
    'The archived beta should keep its historical 1.1.0 toolchain contract');
  const currentArchivedBeta = betaManifest.releases.find((release) => release.version === '1.1.1-beta.1');
  assert.ok(currentArchivedBeta, 'release-beta.json should retain the archived 1.1.1-beta.1 test release');
  assert.deepEqual(currentArchivedBeta.toolchain, { version: '1.1.1', compatible: '^1.1.1' },
    'The archived 1.1.1 beta should keep its historical 1.1.1 toolchain contract');
  assert.ok(betaManifest.releases.every((release) => /-(?:beta|rc)\.\d+$/.test(release.version)),
    'The beta release manifest must contain only prerelease versions');
  assert.ok(stableManifest.releases.every((release) => !/-/.test(release.version)),
    'The stable release manifest must not contain beta or rc versions');
  assert.ok(!stableManifest.releases.some((release) => release.version === '1.1.0-beta.1'),
    'A beta version must not appear in the stable release manifest');
  assert.ok(stableManifest.releases.some((release) => release.version === '1.0.0'),
    'The stable release manifest should retain the published 1.0.0 release');
  assert.ok(stableManifest.releases.some((release) => release.version === '1.1.0'),
    'The stable release manifest should retain the published 1.1.0 release');
}
{
  const hostSource = fs.readFileSync(new URL('../packages/dsh-plugin/index.js', import.meta.url), 'utf8');
  const workerSource = hostSource.slice(hostSource.indexOf('function downloadWorkerCommand('), hostSource.indexOf('function spawnDownload('));
  assert.ok(workerSource.includes("path.join(path.dirname(cli), 'pythonw.exe')")
    && workerSource.indexOf("pythonw.exe") < workerSource.indexOf("'python.exe'"),
    'Windows managed downloads should prefer the console-less pythonw.exe worker');
  const spawnSource = hostSource.slice(hostSource.indexOf('function spawnDownload('), hostSource.indexOf('function ', hostSource.indexOf('function spawnDownload(') + 10));
  assert.ok(spawnSource.includes('detached: true') && spawnSource.includes("stdio: 'ignore'") && spawnSource.includes('windowsHide: true'),
    'The hidden Windows worker must stay detached and must not inherit stdio');
}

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
        try {
          resolve({ status, payload: JSON.parse(body) });
        } catch (err) {
          reject(err);
        }
      },
    };
    route.handler(req, res).catch(reject);
    queueMicrotask(() => {
      req.emit('data', Buffer.from(JSON.stringify(payload ?? {})));
      req.emit('end');
    });
  });
}

// DSH 0.3.x and 0.4 unwrap a default export before reading a plugin object.
// Keeping named exports only preserves `inject` on both loader generations.
assert.equal(plugin.default, undefined);
assert.equal(typeof plugin.apply, 'function');
assert.deepEqual(plugin.inject, ['webServer']);

const routes = new Map();
let cleanup;
const ctx = {
  webServer: {
    register(route) {
      assert.ok(!routes.has(`${route.kind} ${route.path}`), `duplicate route ${route.path}`);
      routes.set(`${route.kind} ${route.path}`, route);
      return () => routes.delete(`${route.kind} ${route.path}`);
    },
  },
  effect(effect) {
    cleanup = effect();
    return cleanup;
  },
};

plugin.apply(ctx, {});
const expected = [
  'exact /omicsds/api/health',
  'exact /omicsds/api/components/status',
  'exact /omicsds/api/components/install',
  'exact /omicsds/api/updates/check',
  'exact /omicsds/api/catalog',
  'exact /omicsds/api/catalog/poll',
  'exact /omicsds/api/catalog/refresh',
  'exact /omicsds/api/content/delete',
  'exact /omicsds/api/content/delete/preview',
  'exact /omicsds/api/dataset/downloads',
  'exact /omicsds/api/dataset/delete',
  'exact /omicsds/api/dataset/delete/preview',
  'exact /omicsds/api/dataset/update',
  'exact /omicsds/api/download',
  'exact /omicsds/api/download/cancel',
  'exact /omicsds/api/download/pause',
  'exact /omicsds/api/download/remove',
  'exact /omicsds/api/download/retry',
  'exact /omicsds/api/open-mailto',
  'exact /omicsds/api/open-folder',
  'exact /omicsds/api/library/create',
  'exact /omicsds/api/library/inspect',
  'exact /omicsds/api/library/delete',
  'exact /omicsds/api/library/rename',
  'exact /omicsds/api/library/register',
  'exact /omicsds/api/library/unregister',
  'exact /omicsds/api/trash/purge',
  'exact /omicsds/api/trash/restore',
  'exact /omicsds/api/write-jobs/resolve',
];
assert.deepEqual([...routes.keys()].sort(), expected.sort());
for (const route of routes.values()) {
  assert.equal(typeof route.handler, 'function');
  assert.equal(route.auth, undefined, 'routes keep the DSH default authenticated policy');
}
assert.equal(typeof cleanup, 'function');
cleanup();
assert.equal(routes.size, 0);

assert.throws(() => plugin.apply({ effect(fn) { fn(); } }, {}), /webServer service is unavailable/);
console.log(`omicsds DSH host smoke ok: ${expected.length} routes`);

// Hot-path GET /catalog must serve the on-disk snapshot without invoking a scan.
const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'omicsds-host-smoke-'));
try {
  const snapshot = {
    schema: 'omics-catalog/v1', libraries: [], datasets: [{ dataset_id: 'SYNTHETIC-DEMO' }],
    assets: [], duplicates: [], warnings: [],
  };
  fs.writeFileSync(path.join(tempHome, 'catalog.json'), JSON.stringify(snapshot), 'utf8');
  const cacheRoutes = [];
  const openedFolders = [];
  const desktopFiles = {
    canOpen() { return true; },
    async open(request) { openedFolders.push(request.path); return { opened: true }; },
  };
  plugin.apply({
    webServer: { register(route) { cacheRoutes.push(route); return () => {}; } },
    effect(effect) { return effect(); },
    get(name) { return name === 'desktopFiles' ? desktopFiles : undefined; },
  }, { home: tempHome });
  const healthRoute = cacheRoutes.find((route) => route.path === '/omicsds/api/health');
  const health = await invokeJson(healthRoute, 'GET');
  assert.equal(health.status, 200);
  assert.equal(health.payload.ok, true);
  assert.equal(health.payload.plugin_version, pluginManifest.version);
  assert.equal(health.payload.repository_url, 'https://github.com/misteel/OmicsDS');
  assert.equal(health.payload.issues_url, 'https://github.com/misteel/OmicsDS/issues');
  assert.equal(typeof health.payload.cli.found, 'boolean');
  if (health.payload.cli.found) {
    assert.ok(path.isAbsolute(health.payload.cli.path), 'detected CLI must resolve to a concrete executable path');
  }
  const getCatalog = cacheRoutes.find((route) => route.path === '/omicsds/api/catalog');
  let status = 0;
  let payload;
  await getCatalog.handler({ method: 'GET' }, {
    writableEnded: false,
    writeHead(code) { status = code; },
    end(body) { payload = JSON.parse(body); },
  });
  assert.equal(status, 200);
  assert.equal(payload.cached, true);
  assert.equal(payload.datasets[0].dataset_id, 'SYNTHETIC-DEMO');
  assert.equal(typeof payload.revision, 'string');
  assert.deepEqual(payload.pending_writes, []);
  const pollCatalog = cacheRoutes.find((route) => route.path === '/omicsds/api/catalog/poll');
  let pollStatus = 0;
  let pollPayload;
  await pollCatalog.handler({ method: 'GET' }, {
    writableEnded: false,
    writeHead(code) { pollStatus = code; },
    end(body) { pollPayload = JSON.parse(body); },
  });
  assert.equal(pollStatus, 200);
  assert.equal(pollPayload.changed, false);
  assert.equal(pollPayload.revision, payload.revision);
  assert.deepEqual(pollPayload.pending_writes, []);
  // A CLI/Skill refresh rewrites catalog.json. The next lightweight poll must
  // expose a different revision so the Client fetches the new snapshot.
  snapshot.datasets.push({ dataset_id: 'SYNTHETIC-DEMO-2' });
  fs.writeFileSync(path.join(tempHome, 'catalog.json'), JSON.stringify(snapshot), 'utf8');
  const pollAfterExternalRefresh = await new Promise((resolve) => {
    pollCatalog.handler({ method: 'GET' }, {
      writableEnded: false,
      writeHead(code) { pollStatus = code; },
      end(body) { resolve({ status: pollStatus, payload: JSON.parse(body) }); },
    });
  });
  assert.equal(pollAfterExternalRefresh.status, 200);
  assert.equal(pollAfterExternalRefresh.payload.changed, false);
  assert.notEqual(pollAfterExternalRefresh.payload.revision, payload.revision);

  // Opening is restricted to folders inside an online registered library.
  const libraryDir = path.join(tempHome, 'library');
  const datasetDir = path.join(libraryDir, 'datasets', 'public', 'SYNTHETIC-DEMO');
  const bundleDir = path.join(datasetDir, 'bundles', 'bundle-1');
  const filesDir = path.join(bundleDir, 'files');
  const componentDir = path.join(filesDir, 'sub', 'dir');
  const otherComponentDir = path.join(filesDir, 'other', 'place');
  fs.mkdirSync(path.join(libraryDir, '.omics-library'), { recursive: true });
  fs.mkdirSync(componentDir, { recursive: true });
  fs.mkdirSync(otherComponentDir, { recursive: true });
  fs.writeFileSync(path.join(filesDir, 'root.txt'), 'synthetic\n', 'utf8');
  fs.writeFileSync(path.join(otherComponentDir, 'data.txt'), 'synthetic\n', 'utf8');
  fs.writeFileSync(path.join(libraryDir, '.omics-library', 'library.yaml'), 'name: Synthetic\n', 'utf8');
  snapshot.libraries = [{ id: 'LIB-SYNTH', name: 'Synthetic', path: libraryDir, online: true }];
  snapshot.datasets = [{
    dataset_id: 'SYNTHETIC-DEMO', library_id: 'LIB-SYNTH',
    relative_path: path.join('datasets', 'public', 'SYNTHETIC-DEMO'),
    components: [
      { component_id: 'component-1', bundle_id: 'bundle-1', local_status: 'downloaded', local_dir: 'sub/dir' },
      { component_id: 'component-2', bundle_id: 'bundle-1', local_status: 'downloaded', local_dir: 'other/place' },
      { component_id: 'component-root', bundle_id: 'bundle-1', local_status: 'downloaded', local_dir: '' },
      { component_id: 'bad-traversal', bundle_id: 'bundle-1', local_status: 'downloaded', local_dir: '../../outside' },
    ],
  }];
  fs.writeFileSync(path.join(tempHome, 'catalog.json'), JSON.stringify(snapshot), 'utf8');
  const openRoute = cacheRoutes.find((route) => route.path === '/omicsds/api/open-folder');
  const openedDataset = await invokeJson(openRoute, 'POST', {
    library_id: 'LIB-SYNTH', dataset_id: 'SYNTHETIC-DEMO',
  });
  assert.equal(openedDataset.status, 200);
  assert.equal(openedDataset.payload.opened, true);
  assert.equal(openedFolders.at(-1), fs.realpathSync(filesDir));
  const openedBundle = await invokeJson(openRoute, 'POST', {
    library_id: 'LIB-SYNTH', dataset_id: 'SYNTHETIC-DEMO', component_id: 'component-1',
  });
  assert.equal(openedBundle.status, 200);
  assert.equal(openedFolders.at(-1), fs.realpathSync(componentDir));
  const openedOther = await invokeJson(openRoute, 'POST', {
    library_id: 'LIB-SYNTH', dataset_id: 'SYNTHETIC-DEMO', component_id: 'component-2',
  });
  assert.equal(openedOther.status, 200);
  assert.equal(openedFolders.at(-1), fs.realpathSync(otherComponentDir));
  assert.notEqual(openedFolders.at(-1), fs.realpathSync(componentDir));
  const openedRootLegacy = await invokeJson(openRoute, 'POST', {
    library_id: 'LIB-SYNTH', dataset_id: 'SYNTHETIC-DEMO', component_id: 'component-root',
  });
  assert.equal(openedRootLegacy.status, 200);
  assert.equal(openedFolders.at(-1), fs.realpathSync(filesDir));
  const rejectedBundle = await invokeJson(openRoute, 'POST', {
    library_id: 'LIB-SYNTH', dataset_id: 'SYNTHETIC-DEMO', component_id: 'bad-traversal',
  });
  assert.equal(rejectedBundle.status, 400);
  assert.match(rejectedBundle.payload.error, /不在数据文件目录内/);
  assert.equal(openedFolders.length, 4);
  const mailtoRoute = cacheRoutes.find((route) => route.path === '/omicsds/api/open-mailto');
  const rejectedMailto = await invokeJson(mailtoRoute, 'POST', { url: 'mailto:someone@example.com?subject=x' });
  assert.equal(rejectedMailto.status, 400);
  assert.match(rejectedMailto.payload.error, /不允许打开该邮件链接/);
  const rejectedLongMailto = await invokeJson(mailtoRoute, 'POST', {
    url: `mailto:someone@example.com?body=${'x'.repeat(1900)}`,
  });
  assert.equal(rejectedLongMailto.status, 400);

  // Download file lists are served lazily with pagination instead of bloating catalog.json.
  fs.writeFileSync(path.join(datasetDir, 'downloads.tsv'), [
    'component_id\tpath\turl\tsize_bytes\tsha256',
    'component-1\tcomponent-1/first.bin\thttps://example.org/first.bin\t10\t',
    'component-1\tcomponent-1/second.bin\thttps://example.org/second.bin\t20\t',
    'component-1\tcomponent-1/third.bin\thttps://example.org/third.bin\t30\tabc',
    'component-2\tcomponent-2/other.bin\thttps://example.org/other.bin\t5\t',
  ].join('\n'), 'utf8');
  const downloadsRoute = cacheRoutes.find((route) => route.path === '/omicsds/api/dataset/downloads');
  const firstPage = await invokeJson(downloadsRoute, 'POST', {
    library_id: 'LIB-SYNTH', dataset_id: 'SYNTHETIC-DEMO', component_id: 'component-1', offset: 0, limit: 2,
  });
  assert.equal(firstPage.status, 200);
  assert.equal(firstPage.payload.total, 3);
  assert.equal(firstPage.payload.has_more, true);
  assert.deepEqual(firstPage.payload.rows.map((row) => row.path), ['component-1/first.bin', 'component-1/second.bin']);
  assert.equal(firstPage.payload.rows[0].size_bytes, 10);
  assert.equal(firstPage.payload.rows[0].sha256, '');
  const secondPage = await invokeJson(downloadsRoute, 'POST', {
    library_id: 'LIB-SYNTH', dataset_id: 'SYNTHETIC-DEMO', component_id: 'component-1', offset: 2, limit: 2,
  });
  assert.equal(secondPage.status, 200);
  assert.equal(secondPage.payload.total, 3);
  assert.equal(secondPage.payload.has_more, false);
  assert.deepEqual(secondPage.payload.rows.map((row) => row.path), ['component-1/third.bin']);
  assert.equal(secondPage.payload.rows[0].sha256, 'abc');
  const unknownComponent = await invokeJson(downloadsRoute, 'POST', {
    library_id: 'LIB-SYNTH', dataset_id: 'SYNTHETIC-DEMO', component_id: 'missing-component',
  });
  assert.equal(unknownComponent.status, 400);
  assert.match(unknownComponent.payload.error, /找不到该组件/);
} finally {
  fs.rmSync(tempHome, { recursive: true, force: true });
}
console.log('omicsds DSH host cache smoke ok');

// Runtime bulk components are downloadable; the Host rejects batches whose
// known required bytes exceed free space before creating a job.
const bulkHome = fs.mkdtempSync(path.join(os.tmpdir(), 'omicsds-host-bulk-'));
try {
  const bulkLibrary = path.join(bulkHome, 'library');
  fs.mkdirSync(path.join(bulkLibrary, '.omics-library'), { recursive: true });
  fs.writeFileSync(path.join(bulkLibrary, '.omics-library', 'library.yaml'), 'id: LIB-BULK\nname: Bulk library\n', 'utf8');
  fs.writeFileSync(path.join(bulkHome, 'catalog.json'), JSON.stringify({
    schema: 'omics-catalog/v1',
    libraries: [{ id: 'LIB-BULK', name: 'Bulk library', path: bulkLibrary, online: true }],
    datasets: [
      {
        dataset_id: 'SYN-BULK', library_id: 'LIB-BULK', title: 'Bulk dataset',
        components: [
          {
            component_id: 'bulk-comp', name: 'Runtime bulk', local_status: 'not_downloaded',
            download_file_count: 0, download_bulk_ready: true, download_expected_files: 2,
            download_expected_bytes: 100, download_size_complete: false,
          },
          {
            component_id: 'static-comp', name: 'Static fallback', local_status: 'not_downloaded',
            download_file_count: 1, download_bytes: 50, download_size_complete: true,
            download_expected_bytes: 50, download_bulk_ready: false,
          },
        ],
      },
      {
        dataset_id: 'SYN-HUGE', library_id: 'LIB-BULK', title: 'Too large dataset',
        components: [{
          component_id: 'huge-comp', name: 'Huge runtime bulk', local_status: 'not_downloaded',
          download_file_count: 0, download_bulk_ready: true, download_expected_files: 1,
          download_expected_bytes: 1e18, download_size_complete: false,
        }],
      },
    ],
    assets: [], duplicates: [], warnings: [],
  }), 'utf8');
  const fakeBulkCli = path.join(bulkHome, process.platform === 'win32' ? 'fake-cli.exe' : 'fake-cli');
  fs.writeFileSync(fakeBulkCli, 'not a real executable', 'utf8');
  const bulkRoutes = [];
  let bulkCleanup;
  plugin.apply({
    webServer: { register(route) { bulkRoutes.push(route); return () => {}; } },
    effect(effect) { bulkCleanup = effect(); return bulkCleanup; },
  }, { home: bulkHome, cli: fakeBulkCli });
  const bulkDownloadRoute = bulkRoutes.find((route) => route.path === '/omicsds/api/download');
  const tooLarge = await invokeJson(bulkDownloadRoute, 'POST', {
    library_id: 'LIB-BULK', dataset_id: 'SYN-HUGE', component_ids: ['huge-comp'],
  });
  assert.equal(tooLarge.status, 400);
  assert.match(tooLarge.payload.error, /目标磁盘空间不足/);
  assert.match(tooLarge.payload.error, /需要/);
  assert.match(tooLarge.payload.error, /可用/);
  const bulkAll = await invokeJson(bulkDownloadRoute, 'POST', {
    library_id: 'LIB-BULK', dataset_id: 'SYN-BULK', all: true,
  });
  assert.equal(bulkAll.status, 200, JSON.stringify(bulkAll.payload));
  assert.equal(bulkAll.payload.accepted, true);
  assert.deepEqual(bulkAll.payload.job.component_ids, ['bulk-comp', 'static-comp']);
  assert.equal(bulkAll.payload.job.progress.phase, 'queued');
  if (typeof bulkCleanup === 'function') bulkCleanup();
} finally {
  fs.rmSync(bulkHome, { recursive: true, force: true });
}
console.log('omicsds DSH host bulk download smoke ok');

// Lightweight HTTP requests must never wait for a background CLI scan.
const jobHome = fs.mkdtempSync(path.join(os.tmpdir(), 'omicsds-host-jobs-'));
try {
  const jobLibrary = path.join(jobHome, 'library');
  fs.mkdirSync(path.join(jobLibrary, '.omics-library'), { recursive: true });
  fs.writeFileSync(path.join(jobLibrary, '.omics-library', 'library.yaml'), 'id: LIB-JOB\nname: Job library\n', 'utf8');
  fs.writeFileSync(path.join(jobHome, 'catalog.json'), JSON.stringify({
    schema: 'omics-catalog/v1',
    libraries: [{ id: 'LIB-JOB', name: 'Job library', path: jobLibrary, online: true }],
    datasets: [], assets: [], duplicates: [], warnings: [],
  }), 'utf8');
  const fakeCli = path.join(jobHome, process.platform === 'win32' ? 'fake-cli.exe' : 'fake-cli');
  fs.writeFileSync(fakeCli, 'not a real executable', 'utf8');
  const jobRoutes = [];
  let jobCleanup;
  plugin.apply({
    webServer: { register(route) { jobRoutes.push(route); return () => {}; } },
    effect(effect) { jobCleanup = effect(); return jobCleanup; },
  }, { home: jobHome, cli: fakeCli });
  const refreshRoute = jobRoutes.find((route) => route.path === '/omicsds/api/catalog/refresh');
  const startedAt = Date.now();
  const accepted = await invokeJson(refreshRoute, 'POST', {});
  const elapsedMs = Date.now() - startedAt;
  assert.equal(accepted.status, 200);
  assert.equal(accepted.payload.accepted, true);
  assert.equal(accepted.payload.background.kind, 'refresh');
  assert.equal(accepted.payload.background.status, 'running');
  assert.ok(elapsedMs < 1000, `manual refresh should return immediately, took ${elapsedMs}ms`);
  const pollRoute = jobRoutes.find((route) => route.path === '/omicsds/api/catalog/poll');
  let lastPoll = null;
  for (let i = 0; i < 60; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    lastPoll = await invokeJson(pollRoute, 'GET');
    if (lastPoll.payload.background?.status === 'failed') break;
  }
  assert.equal(lastPoll.payload.background.status, 'failed');
  assert.ok(lastPoll.payload.background.error, 'background failure detail is exposed');
  assert.equal(lastPoll.payload.changed, false);

  // Lightweight writes are accepted immediately and executed in the queue.
  const updateRoute = jobRoutes.find((route) => route.path === '/omicsds/api/dataset/update');
  const writeStartedAt = Date.now();
  const acceptedEdit = await invokeJson(updateRoute, 'POST', {
    library_id: 'LIB-JOB', dataset_id: 'SYN-JOB-EDIT',
    changes: { title: 'Optimistic title', data_type: 'bulk RNA-seq' },
  });
  const writeElapsedMs = Date.now() - writeStartedAt;
  assert.equal(acceptedEdit.status, 200);
  assert.equal(acceptedEdit.payload.accepted, true);
  assert.equal(acceptedEdit.payload.background.kind, 'edit');
  assert.equal(acceptedEdit.payload.background.status, 'running');
  assert.ok(writeElapsedMs < 1000, `write request should return immediately, took ${writeElapsedMs}ms`);
  let editPoll = null;
  for (let i = 0; i < 60; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    editPoll = await invokeJson(pollRoute, 'GET');
    if (editPoll.payload.background?.id === acceptedEdit.payload.background.id && editPoll.payload.background.status === 'failed') break;
  }
  assert.equal(editPoll.payload.background.status, 'failed');
  if (typeof jobCleanup === 'function') jobCleanup();
} finally {
  fs.rmSync(jobHome, { recursive: true, force: true });
}
console.log('omicsds DSH host background job smoke ok');
