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
    if (name === 'react') return { createElement: (...args) => args, Fragment: 'Fragment' };
    throw new Error(`unexpected require: ${name}`);
  });
  const {
    downloadJobView, componentDownloadState, jobForComponentAt, downloadJobsChangeToast,
    downloadJobActions, pendingWriteKindLabel, pendingWriteTarget, pendingWriteStatusText,
    pendingWriteConfirmation, readinessOf, componentStatusOf, datasetVerificationNote,
  } = plugin.__test;

  const finishedAt = '2026-01-02T03:00:00.000Z';
  const finishedMs = Date.parse(finishedAt);
  const catalogBefore = new Date(finishedMs - 60000).toISOString();
  const catalogAfter = new Date(finishedMs + 60000).toISOString();
  const nowLater = finishedMs + 10 * 60 * 1000;
  const runningJob = (progress) => ({
    id: 'dl-1', library_id: 'LIB', dataset_id: 'DS', component_ids: ['c1'],
    status: 'running', created_at: finishedAt, progress,
  });
  const doneJob = (refreshStatus, extra = {}) => ({
    id: 'dl-done', library_id: 'LIB', dataset_id: 'DS', component_ids: ['c1'],
    status: 'done', created_at: finishedAt, finished_at: finishedAt, updated_at: finishedAt,
    progress: { phase: 'done' }, ...(refreshStatus === undefined ? {} : { refresh_status: refreshStatus }), ...extra,
  });

  // K3: done+failed/pending stay attached until the catalog catches up.
  assert.equal(jobForComponentAt([runningJob({ phase: 'downloading' })], 'LIB', 'DS', 'c1', catalogAfter, nowLater).status, 'running');
  assert.equal(jobForComponentAt([doneJob('failed')], 'LIB', 'DS', 'c1', catalogAfter, nowLater), null,
    'catalog generated after completion ignores even failed-refresh old jobs (deletion must remain visible)');
  assert.equal(jobForComponentAt([doneJob('pending')], 'LIB', 'DS', 'c1', catalogAfter, nowLater), null);
  assert.equal(jobForComponentAt([doneJob('failed')], 'LIB', 'DS', 'c1', catalogBefore, nowLater)?.id, 'dl-done',
    'failed refresh has no 60-second fallback');
  assert.equal(jobForComponentAt([doneJob('pending')], 'LIB', 'DS', 'c1', catalogBefore, nowLater)?.id, 'dl-done',
    'pending refresh has no 60-second fallback');
  assert.equal(jobForComponentAt([doneJob('done')], 'LIB', 'DS', 'c1', catalogBefore, nowLater), null,
    'refresh_status done keeps old 60-second catalog compatibility window');
  assert.equal(jobForComponentAt([doneJob(undefined)], 'LIB', 'DS', 'c1', catalogBefore, nowLater), null,
    'legacy done records keep old 60-second window');
  assert.equal(jobForComponentAt([doneJob(undefined)], 'LIB', 'DS', 'c1', catalogBefore, finishedMs + 30000)?.id, 'dl-done');

  // K2/K3 pure component button states.
  assert.deepEqual(componentDownloadState(null, true), { mode: 'loading', title: '正在准备下载…' });
  assert.equal(componentDownloadState({ status: 'queued', progress: {} }).mode, 'loading');
  assert.deepEqual(componentDownloadState(runningJob({ phase: 'committing', phase_detail: '正在写入元数据…' })), {
    mode: 'loading', title: '正在写入元数据…',
  });
  assert.deepEqual(componentDownloadState(runningJob({ phase: 'committing' })), {
    mode: 'loading', title: '正在完成最后写入…',
  });
  const doneFailedState = componentDownloadState(doneJob('failed', { refresh_error: 'index write denied' }));
  assert.equal(doneFailedState.mode, 'idle');
  assert.equal(doneFailedState.label, '刷新重试');
  assert.equal(doneFailedState.tone, 'error');
  assert.equal(doneFailedState.disabled, true);
  assert.match(doneFailedState.title, /下载已完成，但目录刷新失败/);
  assert.match(doneFailedState.title, /index write denied/);
  assert.equal(componentDownloadState(doneJob('pending')).mode, 'loading');
  assert.equal(componentDownloadState(doneJob('pending')).title, '下载完成，正在更新目录…');
  assert.equal(componentDownloadState(doneJob('done')).mode, 'loading');

  const committingView = downloadJobView(runningJob({ phase: 'committing', phase_detail: '写入元数据', bytes_done: 5, bytes_total: 10 }));
  assert.equal(committingView.active, true);
  assert.equal(committingView.label, '正在完成最后写入');
  assert.equal(committingView.detail, '写入元数据');
  const committingFallback = downloadJobView(runningJob({ phase: 'committing', bytes_done: 5, bytes_total: 10 }));
  assert.match(committingFallback.detail, /正在写入数据文件与元数据/);
  const viewFailed = downloadJobView(doneJob('failed', { refresh_error: 'refresh boom' }));
  assert.equal(viewFailed.tone, 'ok', 'done+failed refresh stays neutral');
  assert.equal(viewFailed.active, false);
  assert.equal(viewFailed.label, '下载完成，目录待刷新');
  assert.equal(viewFailed.error, 'refresh boom');
  assert.equal(downloadJobView(doneJob('failed')).error, '目录刷新失败，请点击右上角“刷新”重试');
  const viewPending = downloadJobView(doneJob('pending'));
  assert.equal(viewPending.label, '下载完成，正在更新目录');
  assert.equal(viewPending.tone, 'ok');
  assert.equal(viewPending.error, '');
  assert.equal(downloadJobView(doneJob('done')).label, '下载完成');
  assert.equal(downloadJobView(doneJob(undefined)).label, '下载完成');

  const runningNormal = downloadJobActions(runningJob({ phase: 'downloading' }), {}, {});
  assert.deepEqual(runningNormal.map((item) => item[1].disabled), [false, false]);
  const runningCommit = downloadJobActions(runningJob({ phase: 'committing' }), {}, {});
  assert.deepEqual(runningCommit.map((item) => item[1].disabled), [true, true]);
  assert.ok(runningCommit.every((item) => /完成最后写入/.test(item[1].title)));
  assert.ok(runningCommit.every((item) => item[1]['aria-disabled'] === undefined), 'buttons use native disabled while committing');

  // K3: first completion toast, no duplicate toast on refresh settlement.
  assert.equal(downloadJobsChangeToast(
    [runningJob({})],
    [{ ...doneJob('pending'), id: 'dl-1', status: 'done' }],
  ), '下载完成，正在更新目录');
  assert.equal(downloadJobsChangeToast(
    [runningJob({})],
    [doneJob('failed', { id: 'dl-1', finished_at: new Date().toISOString() })],
  ), '下载完成，但目录刷新失败，请点击右上角“刷新”重试');
  assert.equal(downloadJobsChangeToast(
    [runningJob({})],
    [{ ...doneJob('done'), id: 'dl-1', finished_at: new Date().toISOString() }],
  ), '内容下载完成');
  assert.equal(downloadJobsChangeToast(
    [doneJob('failed')],
    [doneJob('done', { refresh_updated_at: new Date().toISOString() })],
  ), null, 'refresh failure -> done settlement does not repeat a completion toast');
  assert.equal(downloadJobsChangeToast([], []), null);

  // K4: labels, status, targets and destructive confirmation data conversions.
  assert.equal(pendingWriteKindLabel('delete-content'), '删除本地内容');
  assert.equal(pendingWriteKindLabel('trash-purge'), '清空回收站');
  const libs = [{ id: 'LIB-A', name: 'Alpha' }, { id: 'LIB-B', name: 'Beta' }];
  assert.equal(pendingWriteStatusText({ process_alive: true, status: 'running' }), '上次进程仍在运行，请稍候');
  assert.equal(pendingWriteStatusText({ process_alive: false, status: 'queued' }), '尚未执行');
  assert.equal(pendingWriteStatusText({ process_alive: false, status: 'interrupted' }), '执行中断，待核对');
  assert.equal(pendingWriteTarget({ kind: 'edit', library_id: 'LIB-A', dataset_id: 'DS-1' }, libs), 'Alpha · DS-1');
  assert.equal(pendingWriteTarget({ kind: 'rename', library_id: 'LIB-A', name: 'New name' }, libs), 'Alpha · New name');
  assert.equal(pendingWriteTarget({ kind: 'create', name: 'Fresh library' }, libs), 'Fresh library');
  assert.equal(pendingWriteTarget({ kind: 'delete-content', library_id: 'LIB-B', dataset_id: 'DS-2', component_id: 'comp-1' }, libs),
    'Beta · DS-2 · comp-1');
  assert.equal(pendingWriteTarget({ kind: 'restore', library_id: 'LIB-A', trash_id: 'trash-1' }, libs), 'Alpha · trash-1');
  assert.equal(pendingWriteTarget({ kind: 'trash-purge', library_ids: ['LIB-A', 'LIB-B'] }, libs), 'Alpha、Beta');

  const contentConfirmation = pendingWriteConfirmation({
    kind: 'content', dataset_id: 'DS-2', title: 'Dataset two', can_delete: true,
    target: { name: 'Counts matrix', component_id: 'comp-1' },
    estimated_files: 2, estimated_bytes: 30,
    files_to_delete: [{ path: 'raw/a.txt', size_bytes: 10 }, { path: 'raw/b.txt', size_bytes: 20 }],
    warnings: ['careful'],
  }, { kind: 'delete-content', dataset_id: 'DS-2', component_id: 'comp-1' });
  assert.equal(contentConfirmation.type, 'delete-content');
  assert.equal(contentConfirmation.component_name, 'Counts matrix');
  assert.equal(contentConfirmation.files_to_delete.length, 2);
  assert.equal(contentConfirmation.estimated_bytes, 30);
  assert.equal(contentConfirmation.canProceed, true);
  assert.deepEqual(contentConfirmation.warnings, ['careful']);
  const blockedConfirmation = pendingWriteConfirmation({ kind: 'content', can_delete: false }, { kind: 'delete-content' });
  assert.equal(blockedConfirmation.canProceed, false);

  const datasetConfirmation = pendingWriteConfirmation({
    kind: 'dataset', title: 'Dataset two', dataset_id: 'DS-2', bundle_count: 1, content_files: 3, content_bytes: 4096,
    components: [{ component_id: 'comp-1', name: 'Counts matrix', local_status: 'downloaded' }],
    derived_assets: [{ asset_id: 'asset-1', title: 'Reusable table' }], can_delete: true, warnings: ['kept warning'],
  }, { kind: 'delete-dataset', dataset_id: 'DS-2' });
  assert.equal(datasetConfirmation.type, 'delete-dataset');
  assert.equal(datasetConfirmation.bundle_count, 1);
  assert.equal(datasetConfirmation.content_files, 3);
  assert.deepEqual(datasetConfirmation.assets, ['Reusable table']);
  assert.equal(datasetConfirmation.components[0].component_id, 'comp-1');
  assert.equal(datasetConfirmation.canProceed, true);

  const purgeConfirmation = pendingWriteConfirmation({
    kind: 'trash-purge', libraries: [{ id: 'LIB-A', name: 'Alpha', count: 2 }, { id: 'LIB-B', name: 'Beta', count: 1 }],
  }, { kind: 'trash-purge' });
  assert.equal(purgeConfirmation.type, 'trash-purge');
  assert.equal(purgeConfirmation.total, 3);
  assert.equal(purgeConfirmation.canProceed, true);
  assert.equal(pendingWriteConfirmation({ kind: 'trash-purge', libraries: [] }, { kind: 'trash-purge' }).canProceed, false);

  // K7: registry-vs-disk verification display stays warning-only and never
  // turns a downloaded component into a download button candidate.
  const unverifiedDataset = {
    local_state_verified: false,
    verification_warnings: ['已登记 downloaded，但未找到本地内容根：comp-missing'],
    last_verified_at: '2026-01-02T04:05:06.000Z',
    components: [{ component_id: 'comp-missing', local_status: 'downloaded' }],
  };
  const unverifiedReadiness = readinessOf(unverifiedDataset);
  assert.equal(unverifiedReadiness.label, '登记状态待核实');
  assert.equal(unverifiedReadiness.tone, 'warn');
  assert.equal(unverifiedReadiness.detail, '已登记 downloaded，但未找到本地内容根：comp-missing');
  assert.equal(unverifiedReadiness.title, unverifiedReadiness.detail);
  assert.notEqual(unverifiedReadiness.label, '内容可用');
  assert.equal(readinessOf({
    local_state_verified: false, verification_warnings: ['first warning', 'second warning'],
  }).detail, 'first warning');
  assert.match(datasetVerificationNote(unverifiedDataset), /comp-missing/);
  assert.equal(datasetVerificationNote({ local_state_verified: true }), '');
  assert.match(datasetVerificationNote({ local_state_verified: false }), /登记状态与本地内容不一致/);
  assert.equal(readinessOf({ components: [{ local_status: 'downloaded', type: 'raw' }] }).label, '内容可用');
  assert.equal(readinessOf({ local_state_verified: true, components: [{ local_status: 'downloaded', type: 'raw' }] }).label, '内容可用');
  const missingComponent = componentStatusOf({
    local_status: 'downloaded', local_verified: false, local_verification_error: '内容根不存在',
  });
  assert.equal(missingComponent.label, '待核实（缺文件）');
  assert.equal(missingComponent.tone, 'warn');
  assert.equal(missingComponent.hint, '内容根不存在');
  assert.equal(componentStatusOf({ local_status: 'downloaded', local_verified: true }).label, '已下载');
  assert.equal(componentStatusOf({ local_status: 'not_downloaded', local_verified: null }).label, '未下载');
  assert.ok(source.includes('c?.local_verified === false'));
  assert.ok(source.includes('最近核实：'));
  assert.ok(source.includes('datasetVerificationNote(d)'));
  assert.ok(source.includes('od-inline-note od-verify-note'));

  // Static UI contract checks for the newly added modal and already_done handling.
  assert.ok(source.includes('/write-jobs/resolve'));
  assert.ok(source.includes('pending_writes'));
  assert.ok(source.includes('待处理操作（'));
  assert.ok(source.includes("'data-write-safe': 'true'"));
  assert.ok(source.includes('确认继续执行'));
  assert.ok(source.includes('aria-modal'));
  assert.ok(source.includes('上次操作仍在运行') === false, 'Host owns the running-process error text');
  assert.equal((source.match(/result\.outcome === 'already_done'/g) || []).length >= 2, true,
    'pause and cancel both handle already_done responses');
  assert.ok(source.includes("'aria-disabled': inactive ? 'true' : undefined"));
  console.log('client recovery UI contract ok: refresh-aware job state/toasts, committing disabled actions, pending-write modal data');
} finally {
  delete globalThis.__OMICSDS_CLIENT_TEST__;
  delete globalThis.window;
}
