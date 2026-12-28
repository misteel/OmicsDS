import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as plugin from '../packages/dsh-plugin/index.js';

const cli = path.resolve(process.cwd(), '.venv', process.platform === 'win32' ? 'Scripts/omicsds.exe' : 'bin/omicsds');
assert.ok(fs.existsSync(cli), `missing CLI for queue test: ${cli}`);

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
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'omicsds-host-queue-'));
const home = path.join(tempRoot, 'home');
const libraryRoot = path.join(tempRoot, 'library');
let cleanup = null;
try {
  const env = { ...process.env, OMICSDS_HOME: home, PYTHONUTF8: '1' };
  execFileSync(cli, ['--home', home, 'library', 'create', '--path', libraryRoot, '--name', 'Queue fixture'], {
    env, encoding: 'utf8',
  });
  const dsDir = path.join(libraryRoot, 'datasets', 'public', 'SYN-QUEUE');
  fs.mkdirSync(dsDir, { recursive: true });
  const datasetPath = path.join(dsDir, 'dataset.yaml');
  fs.writeFileSync(datasetPath, [
    'schema: omics-dataset/v1',
    'id: SYN-QUEUE',
    'title: Initial title',
    'origin: public',
    'source: Local test',
    'data_type: bulk RNA-seq',
    'assay: RNA-seq',
    'species: Homo sapiens',
    'summary: Keep this summary',
    'local_state: not_downloaded',
    'size_gib: 0.0',
    '',
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(dsDir, 'components.tsv'), [
    'component_id\tname\ttype\tpurpose\tpurpose_short\tscope\tlocal_status\tbundle_id\tlocal_dir\tlocal_size_gib\tsource_url\tnotes',
    'comp-queue\tQueue component\tauthor_processed\tQueue fixture.\tQueue\t\tnot_downloaded\t\t\t\t\t',
    '',
  ].join('\n'), 'utf8');
  execFileSync(cli, ['--home', home, 'refresh', '--json'], { env, encoding: 'utf8' });

  const routes = new Map();
  plugin.apply({
    webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } },
    effect(effect) { cleanup = effect(); return cleanup; },
  }, { home, cli });
  const updateRoute = routes.get('/omicsds/api/dataset/update');
  const pollRoute = routes.get('/omicsds/api/catalog/poll');

  async function submit(title) {
    return invokeJson(updateRoute, 'POST', {
      library_id: fs.readFileSync(path.join(home, 'registry.yaml'), 'utf8').match(/id:\s*(\S+)/)?.[1],
      dataset_id: 'SYN-QUEUE',
      changes: {
        title, data_type: 'bulk RNA-seq', assay: 'RNA-seq', species: 'Homo sapiens',
        tags: [], summary_short: '', summary: 'Keep this summary',
      },
    });
  }

  // Three accepted writes arrive while the first edit is still running. They
  // must execute in submission order, and each response must identify its own
  // accepted job rather than the currently executing one.
  const responses = await Promise.all([submit('EDIT-1'), submit('EDIT-2'), submit('EDIT-3')]);
  for (const response of responses) assert.equal(response.status, 200, JSON.stringify(response.payload));
  const acceptedIds = responses.map((response) => response.payload.accepted_job_id);
  assert.equal(acceptedIds.every((id) => /^job-\d+$/.test(id || '')), true, `accepted ids: ${acceptedIds}`);
  assert.equal(new Set(acceptedIds).size, 3, 'each accepted write has its own job id');
  assert.equal(responses.every((response) => response.payload.job?.kind === 'edit'), true);
  assert.equal(responses[0].payload.background.kind, 'edit');

  let settled = false;
  for (let i = 0; i < 400; i += 1) {
    await sleep(50);
    const poll = await invokeJson(pollRoute, 'GET');
    const bg = poll.payload.background;
    if (bg && bg.kind === 'index' && bg.status === 'done') {
      settled = true;
      break;
    }
    if (bg && bg.status === 'failed') {
      throw new Error(`background job failed: ${bg.error || bg.kind}`);
    }
  }
  assert.equal(settled, true, 'queued edits and follow-up index job settle');
  const finalYaml = fs.readFileSync(datasetPath, 'utf8');
  assert.match(finalYaml, /^title: EDIT-3$/m, `latest edit must win, got:\n${finalYaml}`);
  assert.match(finalYaml, /^summary: Keep this summary$/m);
  console.log('omicsds DSH host queue ok: accepted ids distinct, edits FIFO, latest value wins');
} finally {
  if (typeof cleanup === 'function') cleanup();
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* Windows handle release */ }
}
