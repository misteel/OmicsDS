import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as plugin from '../packages/dsh-plugin/index.js';

const cli = path.resolve(process.cwd(), '.venv', process.platform === 'win32' ? 'Scripts/omicsds.exe' : 'bin/omicsds');
assert.ok(fs.existsSync(cli), `missing CLI for write recovery test: ${cli}`);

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
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'omicsds-host-write-recovery-'));
const home = path.join(tempRoot, 'home');
const libraryRoot = path.join(tempRoot, 'library');
const writeDir = path.join(home, 'write-jobs');
let cleanup = null;
let sleeper = null;

function writeRecord(record) {
  fs.mkdirSync(writeDir, { recursive: true });
  fs.writeFileSync(path.join(writeDir, `${record.id}.json`), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
}

function makeRecord(id, kind, args, extra = {}) {
  return {
    schema: 'omics-write-job/v1',
    id,
    kind,
    reason: 'write',
    args,
    timeout: 600000,
    library_id: null,
    dataset_id: null,
    component_id: null,
    trash_id: null,
    library_ids: null,
    name: null,
    created_at: '2026-01-02T03:04:05.000Z',
    started_at: null,
    finished_at: null,
    status: 'interrupted',
    error: null,
    warnings: [],
    output_library_id: null,
    pid: null,
    ...extra,
  };
}

function startHost() {
  const routes = new Map();
  let dispose = null;
  plugin.apply({
    webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } },
    effect(effect) { dispose = effect(); return dispose; },
  }, { home, cli });
  cleanup = dispose;
  return {
    routes,
    dispose() {
      if (typeof dispose === 'function') dispose();
      if (cleanup === dispose) cleanup = null;
    },
  };
}

async function waitDone(pollRoute, jobId, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await invokeJson(pollRoute, 'GET');
    const bg = last.payload.background;
    if (bg && bg.id === jobId && bg.status === 'done') return bg;
    if (bg && bg.id === jobId && bg.status === 'failed') {
      throw new Error(`background job ${jobId} failed: ${bg.error || 'unknown error'}`);
    }
    await sleep(50);
  }
  throw new Error(`background job ${jobId} did not finish; last=${JSON.stringify(last?.payload?.background)}`);
}

async function waitFileGone(file, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!fs.existsSync(file)) return;
    await sleep(25);
  }
  throw new Error(`persistent write record was not removed: ${file}`);
}

try {
  const env = { ...process.env, OMICSDS_HOME: home, PYTHONUTF8: '1' };
  execFileSync(cli, ['--home', home, 'library', 'create', '--path', libraryRoot, '--name', 'Recovery fixture'], {
    env, encoding: 'utf8',
  });
  const fixtureDataset = (datasetId, title, componentStatus = 'not_downloaded', componentId = 'comp-recovery') => {
    const dir = path.join(libraryRoot, 'datasets', 'public', datasetId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'dataset.yaml'), [
      'schema: omics-dataset/v1',
      `id: ${datasetId}`,
      `title: ${title}`,
      'origin: public',
      'source: Local test',
      'data_type: bulk RNA-seq',
      'assay: RNA-seq',
      'species: Homo sapiens',
      'summary: Synthetic recovery fixture.',
      'local_state: not_downloaded',
      'size_gib: 0.0',
      '',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(dir, 'components.tsv'), [
      'component_id\tname\ttype\tpurpose\tpurpose_short\tscope\tlocal_status\tbundle_id\tlocal_dir\tlocal_size_gib\tsource_url\tnotes',
      `${componentId}\tRecovery component\tauthor_processed\tRecovery fixture.\tRecovery\t\t${componentStatus}\t\t\t\t\t`,
      '',
    ].join('\n'), 'utf8');
    return dir;
  };
  const recordDir = fixtureDataset('SYN-REC', 'Original title');
  const deleteDir = fixtureDataset('SYN-DEL', 'Delete me');
  execFileSync(cli, ['--home', home, 'refresh', '--json'], { env, encoding: 'utf8' });
  const registryText = fs.readFileSync(path.join(home, 'registry.yaml'), 'utf8');
  const libraryId = registryText.match(/id:\s*(\S+)/)?.[1];
  assert.ok(libraryId, 'library id is discoverable');

  const editArgs = (title) => [
    'edit', 'SYN-REC', '--library', libraryRoot, '--title', title,
    '--data-type', 'bulk RNA-seq', '--assay', 'RNA-seq', '--species', 'Homo sapiens',
    '--tags', '', '--summary-short', '', '--summary', 'Recovered summary', '--defer-index', '--json',
  ];
  const readTitle = () => (fs.readFileSync(path.join(recordDir, 'dataset.yaml'), 'utf8').match(/^title:\s*(.*)$/m) || [])[1];

  // Coalesce two synthetic recovered intents across a restart, including id collision checks.
  writeRecord(makeRecord('job-101', 'edit', editArgs('Should not auto run'), {
    library_id: libraryId, dataset_id: 'SYN-REC', started_at: '2026-01-02T03:04:06.000Z', status: 'interrupted',
  }));
  writeRecord(makeRecord('job-102', 'edit', editArgs('Recovered title'), {
    library_id: libraryId, dataset_id: 'SYN-REC', status: 'running', pid: 999999,
    started_at: '2026-01-02T03:04:06.000Z',
  }));
  let host = startHost();
  const catalogRoute = host.routes.get('/omicsds/api/catalog');
  const pollRoute = host.routes.get('/omicsds/api/catalog/poll');
  const updateRoute = host.routes.get('/omicsds/api/dataset/update');
  const resolveRoute = host.routes.get('/omicsds/api/write-jobs/resolve');

  const initialCatalog = await invokeJson(catalogRoute, 'GET');
  assert.equal(initialCatalog.status, 200);
  await sleep(150);
  assert.equal(readTitle(), 'Original title', 'recovered writes must not execute automatically');
  assert.equal(initialCatalog.payload.pending_writes.length, 2);
  const pendingIds = initialCatalog.payload.pending_writes.map((item) => item.id).sort();
  assert.deepEqual(pendingIds, ['job-101', 'job-102']);
  for (const pending of initialCatalog.payload.pending_writes) {
    assert.equal(pending.process_alive, false);
    assert.equal(pending.status, 'interrupted');
    assert.equal(Object.prototype.hasOwnProperty.call(pending, 'args'), false, 'pending list must not expose args');
    assert.equal(JSON.stringify(pending).includes(libraryRoot), false, 'pending list must not expose full paths');
  }
  const interruptedDisk = JSON.parse(fs.readFileSync(path.join(writeDir, 'job-102.json'), 'utf8'));
  assert.equal(interruptedDisk.status, 'interrupted', 'dead running record is atomically marked interrupted');
  assert.deepEqual(interruptedDisk.args, editArgs('Recovered title'), 'interrupted record keeps id and args');

  // A fresh accepted write persists synchronously before returning accepted and does not reuse job-102.
  const acceptedWrite = await invokeJson(updateRoute, 'POST', {
    library_id: libraryId,
    dataset_id: 'SYN-REC',
    changes: {
      title: 'Persisted title', data_type: 'bulk RNA-seq', assay: 'RNA-seq', species: 'Homo sapiens',
      tags: [], summary_short: '', summary: 'Recovered summary',
    },
  });
  assert.equal(acceptedWrite.status, 200, JSON.stringify(acceptedWrite.payload));
  assert.equal(acceptedWrite.payload.accepted, true);
  assert.equal(acceptedWrite.payload.accepted_job_id, 'job-103', 'job sequence starts after the largest restored id');
  const persistedPath = path.join(writeDir, 'job-103.json');
  assert.equal(fs.existsSync(persistedPath), true, 'accepted write intent is on disk immediately');
  const persisted = JSON.parse(fs.readFileSync(persistedPath, 'utf8'));
  assert.equal(persisted.schema, 'omics-write-job/v1');
  assert.equal(persisted.id, 'job-103');
  assert.equal(persisted.kind, 'edit');
  assert.equal(['queued', 'running'].includes(persisted.status), true);
  assert.equal(Array.isArray(persisted.args), true);
  assert.equal(persisted.library_id, libraryId);
  assert.equal(persisted.dataset_id, 'SYN-REC');
  await waitFileGone(persistedPath);
  assert.equal(fs.existsSync(persistedPath), false, 'completed write removes its persistent record');
  assert.equal(readTitle(), 'Persisted title');

  // Cancel removes only the recovered intent and its disk record.
  const cancelled = await invokeJson(resolveRoute, 'POST', { id: 'job-101', action: 'cancel' });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.payload));
  assert.equal(cancelled.payload.cancelled, true);
  assert.equal(cancelled.payload.pending_writes.some((item) => item.id === 'job-101'), false);
  assert.equal(fs.existsSync(path.join(writeDir, 'job-101.json')), false);
  assert.equal(readTitle(), 'Persisted title');

  // Continue re-queues a recovered non-destructive write with its original id.
  const continued = await invokeJson(resolveRoute, 'POST', { id: 'job-102', action: 'continue' });
  assert.equal(continued.status, 200, JSON.stringify(continued.payload));
  assert.equal(continued.payload.accepted, true);
  assert.equal(continued.payload.pending_writes.some((item) => item.id === 'job-102'), false);
  await waitFileGone(path.join(writeDir, 'job-102.json'));
  assert.equal(fs.existsSync(path.join(writeDir, 'job-102.json')), false);
  assert.equal(readTitle(), 'Recovered title');
  host.dispose();

  // Destructive delete-dataset: preview first (still on disk), then confirm and execute.
  writeRecord(makeRecord('job-104', 'delete-dataset', [
    'delete', 'dataset', 'SYN-DEL', '--library', libraryRoot, '--yes', '--json',
  ], { library_id: libraryId, dataset_id: 'SYN-DEL' }));
  host = startHost();
  const resolveRoute2 = host.routes.get('/omicsds/api/write-jobs/resolve');
  const pollRoute2 = host.routes.get('/omicsds/api/catalog/poll');
  const needConfirm = await invokeJson(resolveRoute2, 'POST', { id: 'job-104', action: 'continue', confirm: false });
  assert.equal(needConfirm.status, 200, JSON.stringify(needConfirm.payload));
  assert.equal(needConfirm.payload.requires_confirmation, true);
  assert.equal(needConfirm.payload.plan.dataset_id, 'SYN-DEL');
  assert.equal(needConfirm.payload.pending_write.args, undefined, 'confirmation payload uses public pending shape');
  assert.equal(fs.existsSync(deleteDir), true, 'preview must not delete the dataset');
  assert.equal(fs.existsSync(path.join(writeDir, 'job-104.json')), true, 'pending record survives preview');

  const confirmed = await invokeJson(resolveRoute2, 'POST', { id: 'job-104', action: 'continue', confirm: true });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.payload));
  assert.equal(confirmed.payload.accepted, true);
  assert.deepEqual(confirmed.payload.pending_writes, []);
  await waitDone(pollRoute2, 'job-104');
  for (let i = 0; i < 40 && fs.existsSync(path.join(writeDir, 'job-104.json')); i += 1) await sleep(25);
  assert.equal(fs.existsSync(path.join(writeDir, 'job-104.json')), false);
  assert.equal(fs.existsSync(deleteDir), false, 'confirmed delete removes the dataset directory');
  host.dispose();

  // Continuing an already-completed destructive intent removes the record without re-running it.
  writeRecord(makeRecord('job-105', 'delete-dataset', [
    'delete', 'dataset', 'SYN-DEL', '--library', libraryRoot, '--yes', '--json',
  ], { library_id: libraryId, dataset_id: 'SYN-DEL' }));
  host = startHost();
  const resolveRoute3 = host.routes.get('/omicsds/api/write-jobs/resolve');
  const resolveAlready = await invokeJson(resolveRoute3, 'POST', { id: 'job-105', action: 'continue', confirm: false });
  assert.equal(resolveAlready.status, 200, JSON.stringify(resolveAlready.payload));
  assert.equal(resolveAlready.payload.resolved, 'already_done');
  assert.deepEqual(resolveAlready.payload.pending_writes, []);
  assert.equal(fs.existsSync(path.join(writeDir, 'job-105.json')), false);
  host.dispose();

  // A live old process blocks both continue and cancel; polling turns it into interrupted when it ends.
  sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
  await sleep(100);
  assert.ok(sleeper.pid > 0);
  writeRecord(makeRecord('job-106', 'rename', [
    'library', 'rename', '--id', libraryId, '--name', 'Running rename', '--json',
  ], { library_id: libraryId, name: 'Running rename', status: 'running', pid: sleeper.pid, started_at: '2026-01-02T03:04:06.000Z' }));
  host = startHost();
  const resolveRoute4 = host.routes.get('/omicsds/api/write-jobs/resolve');
  const pollRoute4 = host.routes.get('/omicsds/api/catalog/poll');
  const livePoll = await invokeJson(pollRoute4, 'GET');
  const livePending = livePoll.payload.pending_writes.find((item) => item.id === 'job-106');
  assert.equal(livePending.process_alive, true);
  assert.equal(livePending.status, 'running');
  const blockedCancel = await invokeJson(resolveRoute4, 'POST', { id: 'job-106', action: 'cancel' });
  assert.equal(blockedCancel.status, 400);
  assert.match(blockedCancel.payload.error, /上次操作仍在运行，请等待其完成后再处理/);
  const blockedContinue = await invokeJson(resolveRoute4, 'POST', { id: 'job-106', action: 'continue' });
  assert.equal(blockedContinue.status, 400);
  assert.match(blockedContinue.payload.error, /上次操作仍在运行，请等待其完成后再处理/);
  assert.equal(fs.existsSync(path.join(writeDir, 'job-106.json')), true, 'blocked actions keep the pending record');
  sleeper.kill();
  await new Promise((resolve) => sleeper.once('exit', resolve));
  sleeper = null;
  let afterExit = null;
  for (let i = 0; i < 40; i += 1) {
    afterExit = await invokeJson(pollRoute4, 'GET');
    const item = afterExit.payload.pending_writes.find((entry) => entry.id === 'job-106');
    if (item && item.status === 'interrupted' && item.process_alive === false) break;
    await sleep(50);
  }
  const endedPending = afterExit.payload.pending_writes.find((item) => item.id === 'job-106');
  assert.equal(endedPending.process_alive, false);
  assert.equal(endedPending.status, 'interrupted');
  const cleaned = await invokeJson(resolveRoute4, 'POST', { id: 'job-106', action: 'cancel' });
  assert.equal(cleaned.status, 200, JSON.stringify(cleaned.payload));
  assert.equal(cleaned.payload.cancelled, true);
  assert.equal(fs.existsSync(path.join(writeDir, 'job-106.json')), false);
  host.dispose();
  host = null;

  // Unknown id / bad schema / bad kind are rejected without touching valid files.
  writeRecord(makeRecord('job-107', 'trash-purge', [
    'trash', 'purge', '--library', libraryRoot, '--yes', '--json',
  ], { library_ids: [libraryId] }));
  const badRecord = makeRecord('job-108', 'edit', ['not', 'a', 'write']);
  badRecord.schema = 'wrong/v9';
  writeRecord(badRecord);
  // An edit intent with valid schema but non-edit arguments must never be queued.
  writeRecord(makeRecord('job-109', 'edit', [
    'delete', 'dataset', 'SYN-REC', '--library', libraryRoot, '--yes', '--json',
  ], { library_id: libraryId, dataset_id: 'SYN-REC' }));
  // Disk truth beats a stale catalog: content already marked not_downloaded on
  // disk resolves as done even when the cached catalog still says downloaded.
  const staleDir = fixtureDataset('SYN-STALE', 'Stale catalog dataset', 'downloaded', 'comp-stale');
  execFileSync(cli, ['--home', home, 'refresh', '--json'], { env, encoding: 'utf8' });
  const staleComponents = path.join(staleDir, 'components.tsv');
  fs.writeFileSync(staleComponents, fs.readFileSync(staleComponents, 'utf8').replace(
    'comp-stale\tRecovery component\tauthor_processed\tRecovery fixture.\tRecovery\t\tdownloaded',
    'comp-stale\tRecovery component\tauthor_processed\tRecovery fixture.\tRecovery\t\tnot_downloaded',
  ), 'utf8');
  writeRecord(makeRecord('job-110', 'delete-content', [
    'delete', 'content', 'SYN-STALE', '--library', libraryRoot, '--component', 'comp-stale', '--yes', '--json',
  ], { library_id: libraryId, dataset_id: 'SYN-STALE', component_id: 'comp-stale' }));
  // A component still downloaded on disk must not be treated as already deleted.
  const activeDir = fixtureDataset('SYN-ACTIVE', 'Active content', 'downloaded', 'comp-active');
  writeRecord(makeRecord('job-111', 'delete-content', [
    'delete', 'content', 'SYN-ACTIVE', '--library', libraryRoot, '--component', 'comp-active', '--yes', '--json',
  ], { library_id: libraryId, dataset_id: 'SYN-ACTIVE', component_id: 'comp-active' }));
  // Restore of a trash entry that no longer exists resolves as done.
  writeRecord(makeRecord('job-112', 'restore', [
    'trash', 'restore', 'TRASH-MISSING', '--library', libraryRoot, '--json',
  ], { library_id: libraryId, trash_id: 'TRASH-MISSING' }));
  // A purge intent whose library path is unavailable must fail closed, not "done".
  writeRecord(makeRecord('job-113', 'trash-purge', [
    'trash', 'purge', '--library', path.join(tempRoot, 'missing-library'), '--yes', '--json',
  ]));
  host = startHost();
  const resolveRoute5 = host.routes.get('/omicsds/api/write-jobs/resolve');
  const unknown = await invokeJson(resolveRoute5, 'POST', { id: 'job-999', action: 'continue' });
  assert.equal(unknown.status, 400);
  const badKind = await invokeJson(resolveRoute5, 'POST', { id: 'job-108', action: 'continue' });
  assert.equal(badKind.status, 400);
  assert.equal(fs.existsSync(path.join(writeDir, 'job-108.json')), true, 'invalid records are left untouched');
  const badEdit = await invokeJson(resolveRoute5, 'POST', { id: 'job-109', action: 'continue' });
  assert.equal(badEdit.status, 400, JSON.stringify(badEdit.payload));
  assert.match(badEdit.payload.error, /待处理操作参数不合法/);
  assert.equal(fs.existsSync(path.join(writeDir, 'job-109.json')), true, 'malformed edit intent is left untouched');
  assert.equal(fs.existsSync(recordDir), true, 'malformed edit intent did not run a delete');
  const purgePreview = await invokeJson(resolveRoute5, 'POST', { id: 'job-107', action: 'continue', confirm: false });
  assert.equal(purgePreview.status, 200, JSON.stringify(purgePreview.payload));
  assert.equal(purgePreview.payload.requires_confirmation, true);
  assert.equal(purgePreview.payload.plan.kind, 'trash-purge');
  assert.equal(purgePreview.payload.plan.libraries.some((item) => item.id === libraryId && item.count >= 1), true);
  assert.equal(fs.existsSync(path.join(writeDir, 'job-107.json')), true, 'trash purge preview does not remove the record');
  const staleDone = await invokeJson(resolveRoute5, 'POST', { id: 'job-110', action: 'continue', confirm: false });
  assert.equal(staleDone.status, 200, JSON.stringify(staleDone.payload));
  assert.equal(staleDone.payload.resolved, 'already_done', 'on-disk not_downloaded wins over stale catalog downloaded');
  assert.equal(fs.existsSync(path.join(writeDir, 'job-110.json')), false);
  assert.equal(fs.existsSync(staleDir), true, 'already-done content deletion keeps the dataset shell');
  const activeNotDone = await invokeJson(resolveRoute5, 'POST', { id: 'job-111', action: 'continue', confirm: false });
  assert.equal(activeNotDone.payload.resolved, undefined, 'downloaded component on disk is not already deleted');
  assert.equal(fs.existsSync(path.join(writeDir, 'job-111.json')), true, 'unconfirmed active content deletion stays pending');
  assert.equal(fs.existsSync(activeDir), true, 'preview must not delete active content');
  const restoreDone = await invokeJson(resolveRoute5, 'POST', { id: 'job-112', action: 'continue' });
  assert.equal(restoreDone.status, 200, JSON.stringify(restoreDone.payload));
  assert.equal(restoreDone.payload.resolved, 'already_done');
  assert.equal(fs.existsSync(path.join(writeDir, 'job-112.json')), false);
  const missingLibrary = await invokeJson(resolveRoute5, 'POST', { id: 'job-113', action: 'continue', confirm: false });
  assert.equal(missingLibrary.status, 400, JSON.stringify(missingLibrary.payload));
  assert.equal(fs.existsSync(path.join(writeDir, 'job-113.json')), true, 'unavailable library purge stays pending');
  host.dispose();
  console.log('omicsds DSH write recovery ok: persisted intents, restart list, cancel/continue, destructive confirm, disk-verified already-done, strict args, live pid guard');
} finally {
  if (sleeper && !sleeper.killed) {
    try { sleeper.kill(); } catch { /* already gone */ }
  }
  if (typeof cleanup === 'function') cleanup();
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* Windows handle release */ }
}
