import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourcePath = path.join(root, 'packages/dsh-plugin/client.js');
const source = fs.readFileSync(sourcePath, 'utf8');

// Theme-adaptive colors: the light DSH aliases are too faint for this dense panel.
for (const oldToken of [
  'var(--dsw-alias-label-secondary)',
  'var(--dsw-alias-bg-layer-2)',
  'var(--dsw-alias-border-l1)',
  'var(--dsw-alias-border-l2)',
]) {
  assert.equal(source.includes(oldToken), false, `client CSS must not fall back to low-contrast ${oldToken}`);
}
for (const token of [
  '--od-label-secondary: color-mix(',
  '--od-surface-subtle: color-mix(',
  '--od-border-subtle: color-mix(',
  '--od-border-strong: color-mix(',
]) {
  assert.ok(source.includes(token), `missing theme-adaptive token ${token}`);
}
assert.match(source, /\.od-detail-nav \{[^}]*border-bottom:/, 'detail navigation row should own the divider');
assert.match(source, /\.od-detail-nav \.od-detail-tabs \{[^}]*flex: 1/, 'tabs should share the detail navigation row');
assert.match(source, /\.od-detail-tabs[^}]*overflow-x: auto/, 'narrow detail tabs should scroll instead of covering the batch action');
assert.match(source, /@media \(hover: none\), \(pointer: coarse\) \{\s*\.od-libtab-edit \{ opacity: 1; pointer-events: auto; \}/,
  'touch devices need a visible library rename control');

// Client behavior smoke: download actions expose per-job in-flight feedback.
let factory = null;
globalThis.window = { __ModuleLoader__: { load(definition) { factory = definition.factory; } } };
globalThis.__OMICSDS_CLIENT_TEST__ = true;
try {
  vm.runInThisContext(source, { filename: 'packages/dsh-plugin/client.js' });
  const plugin = factory((name) => {
    if (name === 'react') return { createElement: (...args) => args, Fragment: 'Fragment' };
    throw new Error(`unexpected require: ${name}`);
  });
  const { downloadJobActions } = plugin.__test;
  const propsOf = (result) => result[1] || {};
  const textOf = (node) => {
    if (typeof node === 'string') return node;
    if (Array.isArray(node)) return node.slice(2).map((child) => textOf(child)).join('');
    return '';
  };

  const paused = {
    id: 'job-1', status: 'paused', progress: {},
  };
  const idle = downloadJobActions(paused, {}, { canResume: true });
  assert.equal(idle.length, 1);
  assert.equal(textOf(idle[0][2]), '继续下载');
  assert.equal(propsOf(idle[0]).disabled, false);

  const busy = downloadJobActions(paused, {}, { canResume: true, action: { jobId: 'job-1', kind: 'retry' } });
  assert.equal(textOf(busy[0][2]), '继续中…');
  assert.equal(propsOf(busy[0]).disabled, true);
  assert.equal(propsOf(busy[0])['aria-busy'], 'true');

  const otherJobBusy = downloadJobActions(paused, {}, { canResume: true, action: { jobId: 'job-2', kind: 'pause' } });
  assert.equal(textOf(otherJobBusy[0][2]), '继续下载');
  assert.equal(propsOf(otherJobBusy[0]).disabled, true, 'all panel actions wait while another action is in flight');
  assert.equal(propsOf(otherJobBusy[0])['aria-busy'], undefined);

  const running = { id: 'job-3', status: 'running', progress: {} };
  const runningActions = downloadJobActions(running, {}, {
    action: { jobId: 'job-3', kind: 'cancel' },
  });
  assert.deepEqual(runningActions.map((item) => textOf(item[2])), ['暂停', '取消中…']);
  assert.ok(runningActions.every((item) => propsOf(item).disabled === true));
  assert.equal(propsOf(runningActions[1])['aria-busy'], 'true');

  const failed = downloadJobActions({ id: 'job-4', status: 'failed', progress: {}, error: 'x' }, {}, {
    canResume: false, action: null,
  });
  assert.equal(textOf(failed[0][2]), '重试下载');
  assert.equal(propsOf(failed[0]).disabled, true, 'offline retry stays disabled');
  console.log('client UI contract ok: adaptive theme tokens, detail nav row, in-flight actions, touch rename');
} finally {
  delete globalThis.__OMICSDS_CLIENT_TEST__;
  delete globalThis.window;
}
