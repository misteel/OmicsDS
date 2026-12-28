import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as plugin from '../packages/dsh-plugin/index.js';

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

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'omicsds-host-paths-'));
const home = path.join(tempRoot, 'home');
const libraryRoot = path.join(tempRoot, 'library');
let cleanup = null;
let junctionPath = null;
try {
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(libraryRoot, '.omics-library'), { recursive: true });
  fs.writeFileSync(path.join(libraryRoot, '.omics-library', 'library.yaml'), 'id: LIB-SEC\nname: Security fixture\n', 'utf8');

  const normalData = path.join(libraryRoot, 'datasets', 'public', 'DS-OK', 'bundles', 'b1', 'files');
  fs.mkdirSync(normalData, { recursive: true });
  fs.writeFileSync(path.join(normalData, 'ok.txt'), 'ok', 'utf8');

  // A dataset directory that is a Windows junction to a directory outside the
  // library. downloads.tsv must never be read through it.
  const outsideDataset = path.join(tempRoot, 'outside-dataset');
  fs.mkdirSync(outsideDataset, { recursive: true });
  fs.writeFileSync(path.join(outsideDataset, 'downloads.tsv'), [
    'component_id\tpath\turl\tsize_bytes\tsha256',
    'c1\texternal_secret_filename.bin\thttps://example.invalid/secret\t7\t',
    '',
  ].join('\n'), 'utf8');
  const datasetsDir = path.join(libraryRoot, 'datasets', 'public');
  fs.mkdirSync(datasetsDir, { recursive: true });
  junctionPath = path.join(datasetsDir, 'DS-JUNC');
  fs.symlinkSync(outsideDataset, junctionPath, process.platform === 'win32' ? 'junction' : 'dir');

  const catalog = {
    schema: 'omics-catalog/v1',
    libraries: [{ id: 'LIB-SEC', name: 'Security fixture', path: libraryRoot, online: true }],
    datasets: [
      {
        dataset_id: 'DS-OK', title: 'Normal dataset', library_id: 'LIB-SEC', relative_path: 'datasets/public/DS-OK',
        components: [{ component_id: 'ok', local_status: 'downloaded', bundle_id: 'b1', local_dir: '' }],
      },
      {
        dataset_id: 'DS-CRAFT', title: 'Crafted bundle', library_id: 'LIB-SEC', relative_path: 'datasets/public/DS-CRAFT',
        components: [{ component_id: 'crafted', local_status: 'downloaded', bundle_id: '../../../../.omics-library/decoy', local_dir: '' }],
      },
      {
        dataset_id: 'DS-JUNC', title: 'Junction dataset', library_id: 'LIB-SEC', relative_path: 'datasets/public/DS-JUNC',
        components: [{ component_id: 'c1', local_status: 'not_downloaded', bundle_id: '', local_dir: '' }],
      },
    ],
    assets: [], recycle_bin: [], duplicates: [], warnings: [],
  };
  fs.writeFileSync(path.join(home, 'catalog.json'), JSON.stringify(catalog), 'utf8');

  const routes = new Map();
  const openedFolders = [];
  plugin.apply({
    webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } },
    effect(effect) { cleanup = effect(); return cleanup; },
    get(name) {
      if (name !== 'desktopFiles') return undefined;
      return {
        canOpen() { return true; },
        async open(request) { openedFolders.push(request.path); return { opened: true }; },
      };
    },
  }, { home });

  const openRoute = routes.get('/omicsds/api/open-folder');
  const normal = await invokeJson(openRoute, 'POST', {
    library_id: 'LIB-SEC', dataset_id: 'DS-OK', component_id: 'ok',
  });
  assert.equal(normal.status, 200, JSON.stringify(normal.payload));
  assert.equal(openedFolders.length, 1);
  assert.equal(fs.realpathSync(openedFolders[0]), fs.realpathSync(normalData));

  const crafted = await invokeJson(openRoute, 'POST', {
    library_id: 'LIB-SEC', dataset_id: 'DS-CRAFT', component_id: 'crafted',
  });
  assert.equal(crafted.status, 400, JSON.stringify(crafted.payload));
  assert.equal(crafted.payload.ok, false);
  assert.match(crafted.payload.error, /bundle ID 不合法/);
  assert.equal(openedFolders.length, 1, 'crafted bundle id must never be opened');

  const downloadsRoute = routes.get('/omicsds/api/dataset/downloads');
  const downloads = await invokeJson(downloadsRoute, 'POST', {
    library_id: 'LIB-SEC', dataset_id: 'DS-JUNC', component_id: 'c1',
  });
  assert.equal(downloads.status, 400, JSON.stringify(downloads.payload));
  assert.equal(downloads.payload.ok, false);
  assert.doesNotMatch(JSON.stringify(downloads.payload), /external_secret_filename/);
  console.log('omicsds DSH host path security ok: bundle id and dataset junction blocked');
} finally {
  if (typeof cleanup === 'function') cleanup();
  if (junctionPath) {
    try {
      if (process.platform === 'win32') fs.rmdirSync(junctionPath);
      else fs.unlinkSync(junctionPath);
    } catch { /* already removed */ }
  }
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* Windows handle release */ }
}
