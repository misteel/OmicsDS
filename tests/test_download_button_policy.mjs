import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let factory = null;
globalThis.window = { __ModuleLoader__: { load(definition) { factory = definition.factory; } } };
globalThis.__OMICSDS_CLIENT_TEST__ = true;
try {
  const source = fs.readFileSync(path.join(root, 'packages/dsh-plugin/client.js'), 'utf8');
  vm.runInThisContext(source, { filename: 'packages/dsh-plugin/client.js' });
  assert.equal(typeof factory, 'function');
  const plugin = factory((name) => {
    if (name === 'react') return { createElement: (...args) => args };
    throw new Error(`unexpected require: ${name}`);
  });
  const { triggersLargeConfirm } = plugin.__test;
  const component = (overrides = {}) => ({
    download_file_count: 1,
    download_bulk_ready: false,
    download_large_file_count: 0,
    download_size_complete: true,
    download_expected_bytes: 1024,
    ...overrides,
  });

  assert.equal(triggersLargeConfirm(component()), false, 'small static file does not prompt');
  assert.equal(
    triggersLargeConfirm(component({ download_large_file_count: 1, download_expected_bytes: 2 * 1024 ** 3 })),
    true,
    'known single file above 1 GiB prompts',
  );
  assert.equal(
    triggersLargeConfirm(component({
      download_file_count: 18,
      download_size_complete: true,
      download_large_file_count: 0,
      download_expected_bytes: 13778565177,
    })),
    true,
    'large total must prompt even when every individual known file is below 1 GiB',
  );
  assert.equal(
    triggersLargeConfirm(component({
      download_file_count: 0,
      download_bulk_ready: true,
      download_expected_bytes: 2 * 1024 ** 3,
    })),
    true,
    'runtime source with expected total above 1 GiB prompts',
  );
  assert.equal(
    triggersLargeConfirm(component({
      download_file_count: 0,
      download_bulk_ready: true,
      download_expected_bytes: 1024,
    })),
    false,
    'small runtime source does not prompt',
  );
  assert.equal(
    triggersLargeConfirm(component({ download_file_count: 0, download_bulk_ready: false })),
    false,
    'not downloadable does not prompt',
  );
  console.log('download button policy ok: large-file/total confirmation');
} finally {
  delete globalThis.__OMICSDS_CLIENT_TEST__;
  delete globalThis.window;
}
