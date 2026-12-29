/**
 * Web client half of the OmicsDS DSH plugin.
 * Single-file dynamic module (React via the host module table); no extra deps.
 * Visual language intentionally follows DSH aliases only: native surface, border,
 * typography, brand and state colors, without a separate theme or decoration layer.
 */
window.__ModuleLoader__.load({
  id: 'omicsds-dsh-plugin',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const API = '/omicsds/api';
    const ABOUT_HEALTH_TIMEOUT_MS = 5000;
    const ABOUT_DEFAULT_REPO_URL = 'https://github.com/misteel/OmicsDS';
    const ABOUT_DEFAULT_ISSUES_URL = `${ABOUT_DEFAULT_REPO_URL}/issues`;
    // The feedback mailbox is stored XOR-encoded so a plain email regex over the
    // client bundle does not find it. It is decoded only when the user asks for
    // the mail action; this is casual-scraper resistance, not secrecy.
    const FEEDBACK_EMAIL_DATA = [101, 71, 67, 73, 89, 110, 121, 106, 27, 28, 25, 4, 73, 69, 71];

    function aboutFeedbackEmail() {
      return String.fromCharCode(...FEEDBACK_EMAIL_DATA.map((code) => code ^ 42));
    }

    function aboutGithubUrls(info) {
      let repository = ABOUT_DEFAULT_REPO_URL;
      let issues = ABOUT_DEFAULT_ISSUES_URL;
      if (info?.status === 'ready') {
        const repo = typeof info.data?.repository_url === 'string' ? info.data.repository_url.trim() : '';
        if (/^https:\/\/github\.com\/[^/\s]+\/[^/\s]+$/.test(repo)) {
          repository = repo;
          issues = `${repo}/issues`;
        }
        const reported = typeof info.data?.issues_url === 'string' ? info.data.issues_url.trim() : '';
        if (/^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues$/.test(reported)) issues = reported;
      }
      return { repository, issues };
    }

    function feedbackKindLabel(kind) {
      if (kind === 'idea') return '功能建议';
      if (kind === 'other') return '其他';
      return '问题反馈';
    }

    function feedbackIssueTitle(form) {
      return `[反馈] ${String(form?.title || '').trim() || 'OmicsDS 反馈'}`;
    }

    function feedbackBody(form) {
      return [
        `**类型**：${feedbackKindLabel(form?.kind)}`,
        '',
        '**详细说明**',
        String(form?.details || '').trim(),
      ].join('\n');
    }

    function feedbackIssueUrl(issuesUrl, form) {
      let base = String(issuesUrl || '').trim().replace(/\/+$/, '');
      if (!/^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues$/.test(base)) base = ABOUT_DEFAULT_ISSUES_URL;
      return `${base}/new?title=${encodeURIComponent(feedbackIssueTitle(form))}&body=${encodeURIComponent(feedbackBody(form))}`;
    }

    function feedbackEmailUrl(email, form) {
      const address = String(email || '').trim();
      if (!/^[^\s@?&]+@[^\s@?&]+\.[^\s@?&]+$/.test(address)) return '';
      return `mailto:${address}?subject=${encodeURIComponent(feedbackIssueTitle(form))}&body=${encodeURIComponent(feedbackBody(form))}`;
    }

    function openExternalLink(url) {
      if (typeof document === 'undefined' || !document.body) return;
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    }

    async function copyTextToClipboard(text) {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        try {
          await navigator.clipboard.writeText(text);
          return true;
        } catch { /* fall through to textarea copy */ }
      }
      if (typeof document === 'undefined' || !document.body) return false;
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      area.style.pointerEvents = 'none';
      document.body.appendChild(area);
      area.select();
      let copied = false;
      try { copied = document.execCommand('copy'); } catch { copied = false; }
      area.remove();
      return copied;
    }

    const GATE_PASSED_VERSION_KEY = 'omicsds.gatePassedVersion';
    function readGatePassedVersion() {
      try {
        return window.localStorage.getItem(GATE_PASSED_VERSION_KEY) || '';
      } catch {
        return '';
      }
    }
    function writeGatePassedVersion(version) {
      try {
        if (version) window.localStorage.setItem(GATE_PASSED_VERSION_KEY, version);
      } catch {
        /* Session memory still keeps the pass for the current client run. */
      }
    }
    // A gate pass is remembered for the plugin version it was verified for.
    // Once tools are complete and aligned for that version, the welcome gate
    // must not appear again until a different plugin version is loaded.
    function gateAllowsMain({ pluginVersion, passedVersion, aligned }) {
      if (aligned) return true;
      return Boolean(pluginVersion && passedVersion && passedVersion === pluginVersion);
    }

    // Survive DSH slot unmounts when the user switches panels inside the app.
    let catalogMemory = null;
    let catalogRequest = null;
    let catalogRevision = null;
    let savedView = null;
    let savedMainScroll = null;
    // Keep the last verified gate and update state across DSH slot unmounts so
    // switching back to the panel does not flash the welcome gate or the update
    // marker while the background refresh is still in flight.
    let componentStatusMemory = null;
    let componentJobMemory = null;
    let updateCheckMemory = null;
    let gatePassedVersionMemory = '';
    // Accepted optimistic writes survive panel remounts. Job IDs come from the
    // Host response so a first-seen failed job (after remount) still rolls back.
    const pendingWrites = new Map();

    function rememberWriteAccepted(result, kind) {
      const accepted = result && typeof result === 'object' ? result.job : null;
      const id = String(result?.accepted_job_id || accepted?.id || '').trim();
      if (!id) return null;
      pendingWrites.set(id, { kind: accepted?.kind || kind, at: Date.now() });
      return id;
    }

    const ORIGIN_LABEL = { public: '公共', own: '自有 / 合作' };
    const COMPONENT_TYPE = {
      raw: '原始数据',
      author_processed: '处理后数据',
      author_result: '作者结果',
      annotation: '注释',
      metadata: '元数据',
      other: '其他',
    };
    const COMPONENT_TYPES = ['author_processed', 'author_result', 'raw', 'annotation', 'metadata', 'other'];
    const COMPONENT_STATUS = {
      downloaded: { label: '已下载', tone: 'ok' },
      partial: { label: '部分', tone: 'warn' },
      not_downloaded: { label: '未下载', tone: 'off' },
      unknown: { label: '待核实', tone: 'idle', hint: '尚未核实本地是否存在；可能未下载、未逐项核对，或需受控访问。' },
    };
    const DOWNLOAD_SOURCE_STATUS = {
      direct: { label: '', hint: '' },
      too_many_files: {
        label: '文件较多，仅提供来源页',
        hint: '该组件文件数超过单组件 20 个直链上限；按约定不登记逐文件直链，请通过来源页面获取。',
      },
      study_level_only: {
        label: '原始 reads，请手动或 Agent 协助下载',
        hint: '原始测序 reads 体量通常很大，不纳入插件一键下载；请从来源页面手动下载，或让 Agent 协助下载；下载后可用 Skill + CLI（omicsds ingest）录入组件。',
      },
      controlled_access: { label: '受控访问，无公开直链', hint: '来源为受控访问数据，需要授权或数据使用协议，无公开直接下载源。' },
      auth_required: { label: '需登录认证，未登记直链', hint: '官方直链当前需机构登录或认证，不作为公开直接下载源；请通过来源页面登录获取。' },
      private_no_public_url: { label: '私有数据，无公开直链', hint: '私有或合作交付数据，无公开可用的直接下载源。' },
      local_generated: { label: '本地自生，无公开直链', hint: '本地生成或工具生成的辅助文件，官方没有对应下载地址。' },
      archive_package: { label: '仅官方整包，未逐文件登记', hint: '本地是官方压缩包解包后的多文件，当前下载器不解包，仅能通过来源页面获取整包。' },
      ambiguous_source: { label: '来源待确认，未登记直链', hint: '来源版本或文件内容一致性尚未确认，暂不登记直接下载源。' },
      no_public_direct_url: { label: '无公开直链', hint: '未找到可公开直接下载的文件；请通过来源页面或研究编号获取。' },
      bulk_runtime: { label: '运行时批量获取', hint: '组件记录来源类型、编号与筛选条件；点击下载时由插件向官方来源解析当前文件清单并顺序下载，无需预存逐文件链接。' },
      unclassified: { label: '未登记直接下载源', hint: 'downloads.tsv 中没有该组件的直接下载地址；可能尚未补全核对，或来源仅提供页面、受控访问或为私有数据。' },
    };
    const WRITE_KIND_LABEL = {
      edit: '编辑信息',
      rename: '重命名库',
      create: '创建库',
      register: '登记库',
      'delete-dataset': '删除数据集',
      'delete-content': '删除本地内容',
      restore: '恢复回收站条目',
      'trash-purge': '清空回收站',
    };
    const DESTRUCTIVE_WRITE_KINDS = new Set(['delete-dataset', 'delete-content', 'trash-purge']);
    const ASSET_STATUS = {
      validated: { label: '已验证', tone: 'ok' },
      reusable: { label: '可复用', tone: 'ok' },
      draft: { label: '草稿', tone: 'idle' },
      deprecated: { label: '已弃用', tone: 'off' },
    };
    const VERSION_ROLE = {
      older_reference_version: '旧参考版本',
      current_reference_version: '当前参考版本',
    };
    const SORT_OPTIONS = [
      ['updated_at', '最近更新'],
      ['title', '名称'],
      ['size_gib', '体积'],
      ['year', '年份'],
      ['dataset_id', 'ID'],
    ];

    async function api(path, options) {
      const res = await fetch(`${API}${path}`, options);
      let data;
      try {
        data = await res.json();
      } catch {
        throw new Error(`响应不是 JSON（HTTP ${res.status}）`);
      }
      if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`);
      return data;
    }

    function text(v) {
      if (v === null || v === undefined) return '';
      if (Array.isArray(v)) return v.join(', ');
      return String(v);
    }

    function compact(value) {
      return text(value).replace(/\s+/g, ' ').trim();
    }

    function formatSize(GiB) {
      const n = Number(GiB);
      if (!Number.isFinite(n) || n <= 0) return '';
      if (n >= 100) return `${n.toFixed(0)} GiB`;
      if (n >= 10) return `${n.toFixed(1)} GiB`;
      if (n >= 1) return `${n.toFixed(2)} GiB`;
      if (n >= 0.01) return `${n.toFixed(3)} GiB`;
      return '<0.01 GiB';
    }

    function formatBytes(bytes) {
      const n = Number(bytes);
      if (!Number.isFinite(n) || n <= 0) return '';
      return formatSize(n / 1024 ** 3);
    }

    function formatAmount(bytes) {
      const n = Number(bytes);
      if (!Number.isFinite(n) || n < 0) return '';
      if (n === 0) return '0 B';
      if (n < 1024) return `${Math.round(n)} B`;
      if (n < 1024 ** 2) return `${(n / 1024).toFixed(n >= 102400 ? 0 : 1)} KiB`;
      if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(n >= 1024 ** 2 * 100 ? 0 : 1)} MiB`;
      return formatSize(n / 1024 ** 3);
    }

    const LARGE_FILE_LIMIT_BYTES = 1024 ** 3;

    function isDownloadableComponent(component) {
      return Boolean(component)
        && (Number(component.download_file_count) > 0 || component.download_bulk_ready === true);
    }

    function componentExpectedBytes(component) {
      const expected = Number(component?.download_expected_bytes);
      if (Number.isFinite(expected) && expected > 0) return expected;
      const known = Number(component?.download_bytes);
      return Number.isFinite(known) && known > 0 ? known : 0;
    }

    function componentExpectedFiles(component) {
      const expected = Number(component?.download_expected_files);
      if (Number.isFinite(expected) && expected > 0) return expected;
      return Number(component?.download_file_count) || 0;
    }

    function triggersLargeConfirm(component) {
      if (!isDownloadableComponent(component)) return false;
      const largeKnown = Number(component.download_large_file_count) || 0;
      if (largeKnown > 0) return true;
      // Confirm not only for a known single file above 1 GiB, but also when
      // the candidate's expected total is above 1 GiB. This covers runtime
      // sources and static components whose total is large even when each
      // individual file is below the limit (or per-file sizes are incomplete).
      return componentExpectedBytes(component) > LARGE_FILE_LIMIT_BYTES;
    }

    function formatWhen(raw) {
      if (!raw) return '';
      const d = new Date(raw);
      if (Number.isNaN(d.getTime())) return String(raw);
      return d.toLocaleString('zh-CN', {
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
      });
    }

    function jobForComponent(jobs, libraryId, datasetId, componentId) {
      const matches = (jobs || []).filter((job) => job
        && job.library_id === libraryId
        && job.dataset_id === datasetId
        && Array.isArray(job.component_ids)
        && job.component_ids.includes(componentId));
      if (!matches.length) return null;
      const active = matches.find((job) => job.status === 'queued' || job.status === 'running');
      if (active) return active;
      return matches.slice().sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))[0];
    }

    function jobForComponentAt(jobs, libraryId, datasetId, componentId, catalogGeneratedAt, nowMs = Date.now()) {
      const job = jobForComponent(jobs, libraryId, datasetId, componentId);
      if (!job || job.status !== 'done') return job;
      const finishedMs = Date.parse(job.finished_at || job.updated_at || job.created_at || '');
      if (!Number.isFinite(finishedMs)) return null;
      const catalogStamp = Date.parse(catalogGeneratedAt || '');
      // Once the catalog was generated at/after the finished job, normal
      // component state owns the UI. This also keeps deletion of local content
      // from being hidden by an old completed download record.
      if (Number.isFinite(catalogStamp) && catalogStamp >= finishedMs) return null;
      if (job.refresh_status === 'failed' || job.refresh_status === 'pending') return job;
      // refresh_status "done" and legacy records without it keep the original
      // 60-second compatibility window so a stuck cache cannot spin forever.
      if (nowMs - finishedMs > 60000) return null;
      return job;
    }

    function downloadJobView(job) {
      if (!job) return null;
      const p = job.progress || {};
      const bytesDone = Number(p.bytes_done) || 0;
      const bytesTotal = Number.isFinite(Number(p.bytes_total)) ? Number(p.bytes_total) : null;
      let pct = Number.isFinite(Number(p.percent)) ? Number(p.percent) : null;
      if (pct === null && bytesTotal && bytesTotal > 0) pct = (bytesDone / bytesTotal) * 100;
      if (pct !== null) pct = Math.max(0, Math.min(100, pct));
      const amount = [formatAmount(bytesDone), bytesTotal ? formatAmount(bytesTotal) : ''].filter(Boolean).join(' / ');
      const current = p.current_file ? `当前文件：${String(p.current_file).split('/').pop()}` : '';
      const phase = p.phase || '';
      const phaseDetail = p.phase_detail || '';
      const warning = Array.isArray(job.warnings) && job.warnings.length ? `注意：${job.warnings[0]}` : '';
      if (job.status === 'queued') return { tone: 'warn', label: '排队中', active: true, detail: '等待下载', error: '', progressText: '' };
      if (job.status === 'running') {
        if (phase === 'committing') {
          return {
            tone: 'warn', label: '正在完成最后写入', active: true,
            detail: phaseDetail || '正在写入数据文件与元数据，请稍候…', error: '', progressText: amount,
          };
        }
        if (phase === 'resolving') {
          return {
            tone: 'warn', label: '解析来源清单中', active: true,
            detail: phaseDetail, error: '', progressText: '',
          };
        }
        if (phase === 'starting') {
          return {
            tone: 'warn', label: '准备下载', active: true,
            detail: phaseDetail || '正在准备下载任务', error: '', progressText: '',
          };
        }
        return {
          tone: 'warn', label: `下载中${pct !== null ? ` ${Math.floor(pct)}%` : ''}`, active: true,
          detail: [amount, current, phaseDetail].filter(Boolean).join(' · '), error: '', progressText: amount,
        };
      }
      if (job.status === 'failed') {
        return {
          tone: 'error', label: '下载失败', active: false,
          detail: amount,
          error: job.error || '未知错误', progressText: amount,
        };
      }
      if (job.status === 'paused') {
        return {
          tone: 'idle', label: '已暂停', active: false,
          detail: amount,
          error: '', progressText: amount,
        };
      }
      if (job.status !== 'done') {
        return {
          tone: 'error', label: '状态未知', active: false,
          detail: amount, error: `未知的下载任务状态：${job.status || '缺失'}`, progressText: amount,
        };
      }
      if (job.refresh_status === 'failed') {
        return {
          tone: 'ok', label: '下载完成，目录待刷新', active: false,
          detail: warning, error: job.refresh_error || '目录刷新失败，请点击右上角“刷新”重试', progressText: amount,
        };
      }
      if (job.refresh_status === 'pending') {
        return {
          tone: 'ok', label: '下载完成，正在更新目录', active: false,
          detail: warning, error: '', progressText: amount,
        };
      }
      return {
        tone: 'ok', label: '下载完成', active: false,
        detail: warning, error: '', progressText: amount,
      };
    }

    function downloadJobPercent(job) {
      if (!job) return null;
      if (job.status === 'done') return 100;
      if (job.status === 'queued') return 0;
      const p = job.progress || {};
      let pct = Number.isFinite(Number(p.percent)) ? Number(p.percent) : null;
      if (pct === null) {
        const done = Number(p.bytes_done) || 0;
        const total = Number(p.bytes_total) || 0;
        if (total > 0) pct = (done / total) * 100;
      }
      return pct === null ? null : Math.max(0, Math.min(100, pct));
    }

    function componentDownloadState(job, pending = false, expectedSizeText = '') {
      if (pending) return { mode: 'loading', title: '正在准备下载…' };
      if (!job) {
        return { mode: 'idle', label: '下载', title: expectedSizeText ? `下载（预计 ${expectedSizeText}）` : '下载' };
      }
      if (job.status === 'done') {
        if (job.refresh_status === 'failed') {
          const detail = job.refresh_error ? `：${job.refresh_error}` : '';
          return {
            mode: 'idle', label: '刷新重试', tone: 'error', disabled: true,
            title: `下载已完成，但目录刷新失败${detail}，请点击右上角“刷新”重试`,
          };
        }
        return { mode: 'loading', title: '下载完成，正在更新目录…' };
      }
      if (job.status === 'queued') return { mode: 'loading', title: '排队中…' };
      if (job.status === 'running') {
        const phase = job.progress?.phase || '';
        if (phase === 'committing') {
          return { mode: 'loading', title: (job.progress?.phase_detail || '').trim() || '正在完成最后写入…' };
        }
        const detail = (job.progress?.phase_detail || '').trim();
        const pct = downloadJobPercent(job);
        const bytesDone = Number(job.progress?.bytes_done) || 0;
        if (phase === 'resolving') {
          return { mode: 'loading', title: detail || '正在解析来源清单…' };
        }
        // Wait for the first received bytes before showing the progress ring;
        // before that it is a loading spinner, the same as the refresh icon.
        if (phase !== 'downloading' || bytesDone <= 0 || pct === null) {
          return {
            mode: 'loading',
            title: detail || (phase === 'downloading' ? '正在连接来源并等待响应…' : '正在准备下载…'),
          };
        }
        return {
          mode: 'progress', percent: pct,
          title: detail || '下载中…',
        };
      }
      if (job.status === 'paused') {
        return { mode: 'idle', label: '继续下载', tone: 'warn', title: '已暂停，点击继续下载' };
      }
      if (job.status === 'failed') {
        return { mode: 'idle', label: '重试下载', tone: 'error', title: `下载失败：${job.error || '未知错误'}（点击重试）` };
      }
      if (job.status !== 'done') {
        return { mode: 'idle', label: '状态未知', tone: 'error', disabled: true, title: `未知的下载任务状态：${job.status || '缺失'}` };
      }
      return { mode: 'idle', label: '下载', title: expectedSizeText ? `下载（预计 ${expectedSizeText}）` : '下载' };
    }

    function DownloadRing({ percent }) {
      const value = Math.max(0, Math.min(100, Number(percent) || 0));
      const radius = 10;
      const circumference = 2 * Math.PI * radius;
      const visualValue = value > 0 ? Math.max(value, 6) : 0;
      const offset = circumference * (1 - visualValue / 100);
      const label = value > 0 && value < 10 ? `${value.toFixed(1)}%` : `${Math.floor(value)}%`;
      return h(React.Fragment, null,
        h('span', {
          className: 'od-dlring', role: 'progressbar', 'aria-label': `下载进度 ${label}`,
          'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(value * 10) / 10,
          'aria-valuetext': label,
        },
          h('svg', { viewBox: '0 0 24 24', 'aria-hidden': true, focusable: 'false' },
            h('circle', { className: 'od-dlring-track', cx: 12, cy: 12, r: radius }),
            h('circle', {
              className: 'od-dlring-fill', cx: 12, cy: 12, r: radius,
              strokeDasharray: `${circumference.toFixed(2)} ${circumference.toFixed(2)}`,
              strokeDashoffset: offset.toFixed(2),
            }),
          ),
        ),
        h('span', { className: 'od-dlring-text', 'aria-hidden': true }, label),
      );
    }

    function DownloadProgressButton({ state, onClick, ariaLabel = '', className = '' }) {
      const view = state || { mode: 'idle', label: '下载', title: '下载' };
      const busy = view.mode === 'loading' || view.mode === 'progress';
      const inactive = busy || view.disabled === true;
      const title = view.title || '下载';
      const handleClick = (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!inactive && typeof onClick === 'function') onClick(event);
      };
      return h('button', {
        type: 'button',
        className: `od-btn od-btn-sm od-dlbtn od-dlbtn-${view.mode}${view.tone ? ` od-dlbtn-${view.tone}` : ''}${className ? ` ${className}` : ''}`,
        title, 'aria-label': busy ? title : (ariaLabel || title), 'aria-busy': busy ? 'true' : undefined,
        'aria-disabled': inactive ? 'true' : undefined, onClick: handleClick,
      },
        view.mode === 'loading' ? h(SpinnerIcon)
          : view.mode === 'progress' ? h(DownloadRing, { percent: view.percent })
          : (view.label || '下载'),
      );
    }

    function downloadJobActions(job, handlers = {}, { canResume = true, action = null } = {}) {
      if (!job) return [];
      const activeKind = action && action.jobId === job.id ? action.kind : '';
      const btn = (kind, label, busyLabel, title, onClick, danger = false, disabled = false) => {
        const loading = activeKind === kind;
        return h('button', {
        type: 'button', className: `od-btn od-btn-sm${danger ? ' od-btn-danger' : ''}`,
        onClick, title, disabled: disabled || Boolean(action),
        'aria-busy': loading ? 'true' : undefined,
      }, loading ? h(React.Fragment, null, h(SpinnerIcon, { className: 'od-btn-spinner' }), busyLabel) : label);
      };
      if (job.status === 'queued' || job.status === 'running') {
        const committing = job.status === 'running' && job.progress?.phase === 'committing';
        return [
          btn(
            'pause', '暂停', '暂停中…',
            committing ? '任务正在完成最后写入，完成后才能暂停' : '暂停下载并保留已下载分片，稍后可从断点继续',
            () => handlers.onPause?.(job.id), false, committing,
          ),
          btn(
            'cancel', '取消下载', '取消中…',
            committing ? '任务正在完成最后写入，完成后才能取消' : '终止并清理未完成的下载分片，不保留任务',
            () => handlers.onCancel?.(job.id), true, committing,
          ),
        ];
      }
      if (job.status === 'paused') {
        return [
          btn('retry', '继续下载', '继续中…', canResume ? '从已保留的分片继续下载' : '库离线，连接磁盘后才能继续下载', () => handlers.onContinue?.(job.id), false, !canResume),
        ];
      }
      if (job.status === 'failed') {
        return [
          btn('retry', '重试下载', '重试中…', canResume ? '重新尝试并从已保留的分片继续' : '库离线，连接磁盘后才能重试下载', () => handlers.onContinue?.(job.id), false, !canResume),
        ];
      }
      return [];
    }

    function downloadJobsChangeToast(previousJobs, nextJobs) {
      const previous = Array.isArray(previousJobs) ? previousJobs : [];
      const next = Array.isArray(nextJobs) ? nextJobs : [];
      const prevMap = new Map(previous.map((job) => [job.id, job]));
      const nextIds = new Set(next.map((job) => job.id));
      const pausedNow = next.filter((job) => {
        const prev = prevMap.get(job.id);
        return job.status === 'paused' && prev && ['queued', 'running'].includes(prev.status);
      });
      const cancelledNow = previous.filter((job) => ['queued', 'running'].includes(job.status) && !nextIds.has(job.id));
      const finishedNow = next.filter((job) => {
        const prev = prevMap.get(job.id);
        return prev && (prev.status === 'queued' || prev.status === 'running')
          && (job.status === 'done' || job.status === 'failed');
      });
      const failed = finishedNow.filter((job) => job.status === 'failed').slice(-1)[0];
      if (failed) return `下载失败：${failed.error || '未知错误'}`;
      const done = finishedNow.filter((job) => job.status === 'done');
      if (done.some((job) => job.refresh_status === 'failed')) {
        return '下载完成，但目录刷新失败，请点击右上角“刷新”重试';
      }
      if (done.some((job) => job.refresh_status === 'pending')) return '下载完成，正在更新目录';
      if (finishedNow.length) return '内容下载完成';
      if (pausedNow.length) return '下载已暂停，可稍后继续';
      if (cancelledNow.length) return '下载已取消，未完成的分片已清理';
      return null;
    }

    function escapeRegExp(s) {
      return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    function tokensOf(query) {
      return compact(query).toLowerCase().split(' ').filter(Boolean);
    }

    function haystack(d) {
      const parts = [
        d.dataset_id, d.title, d.summary, d.summary_short, d.data_type, d.source, d.source_type, d.accession,
        d.assay, d.species, d.paper_short, ...(d.aliases || []), ...(d.tags || []),
        ...(d.external_ids || []),
      ];
      for (const v of Object.values(d.study || {})) if (typeof v === 'string' || typeof v === 'number') parts.push(v);
      for (const c of d.components || []) parts.push(c.component_id, c.name, c.purpose, c.purpose_short, c.type, c.notes);
      for (const a of d.derived_assets || []) parts.push(a.title, a.asset_id, a.description, a.reuse_notes);
      return parts.filter(Boolean).join(' ').toLowerCase();
    }

    // Display-only cleanup for legacy free text. The complete original stays in
    // `summary` / `purpose` / `notes` and is always available in the expanded view.
    function withoutParentheticals(raw) {
      let s = compact(raw);
      let prev;
      do {
        prev = s;
        s = s.replace(/（[^（）]*）/g, '').replace(/\([^()]*\)/g, '');
      } while (s !== prev);
      return s
        .replace(/[ \t\u3000]+/g, ' ')
        .replace(/\s*([，。；：、])\s*/g, '$1')
        .trim();
    }

    // Prefer the short descriptive head of a summary. Counts, file inventories,
    // hashes and other audit details usually live in parentheses or later clauses.
    function autoBrief(raw) {
      const s = compact(raw);
      if (!s) return '';
      const cleaned = withoutParentheticals(s);
      if (!cleaned) return '';
      const first = cleaned.split('。')[0].trim();
      const colon = first.indexOf('：');
      const rawHead = (colon >= 0 ? first.slice(0, colon) : first).trim();
      // Drop a trailing local-status clause even when it appears before the first comma.
      const head = rawHead.replace(/[；;]\s*(?:本地|当前|已下载|尚未|未下载|未解压|核验|校验|全部|其中).*$/, '').trim();
      const rest = colon >= 0 ? first.slice(colon + 1).trim() : '';
      if (head.length >= 16 && head.length <= 76) return head;
      if (head.length < 16 && rest) {
        const tail = rest.split(/[，,；;。]/)[0].trim();
        const combined = `${head}：${tail}`;
        if (combined.length <= 96) return combined;
      }
      if (head.length > 76) {
        const clause = head.split(/[，,；;]/)[0].trim();
        if (clause.length >= 16 && clause.length <= 90) return clause;
      }
      // A trailing “；本地…” / “；未…” is status evidence, not part of the intro.
      const lead = first.split(/[；;]/)[0].trim();
      if (lead.length >= 16 && lead.length < first.length && lead.length <= 96) return lead;
      if (cleaned.length <= 100) return cleaned;
      const cut = Math.min(cleaned.length, 90);
      const at = Math.max(...['，', '、', '；', '：', ',', ';', ':'].map((ch) => cleaned.lastIndexOf(ch, cut)));
      if (at >= 24) return cleaned.slice(0, at).trim();
      return `${cleaned.slice(0, 88).trimEnd()}…`;
    }

    function introOf(d) {
      const full = compact(d.summary);
      const explicit = compact(d.summary_short);
      const brief = explicit || autoBrief(full);
      return { brief, full, hasFull: !!full && full !== brief };
    }

    function studyCitation(study) {
      const s = study || {};
      return [text(s.first_author), text(s.year), text(s.journal)].filter(Boolean).join(' · ');
    }

    function paperLine(d) {
      const citation = studyCitation(d.study);
      if (citation) return citation;
      const short = compact(d.paper_short);
      if (short) return short;
      return d.origin === 'own' ? '自有 / 合作项目' : '未记录来源论文';
    }

    // Presentation-only columns: never rewrite dataset metadata for the list.
    function titleParts(d) {
      const raw = compact(d.title) || compact(d.dataset_id);
      const m = raw.match(/^(single-cell RNA-seq|single-nucleus RNA-seq|single-cell ATAC-seq|single-nucleus ATAC-seq|bulk RNA-seq|scATAC-seq|snATAC-seq|scRNA-seq|snRNA-seq|RNA-seq|ATAC-seq|CUT&Tag|ChIP-seq)\s*[—–-]\s*(.+)$/i);
      if (m) return { title: m[2].trim(), prefix: m[1].trim() };
      return { title: raw, prefix: '' };
    }

    function dataTypeOf(d) {
      const raw = compact(d.assay);
      const a = raw.toLowerCase();
      if (/spatial|stereo-seq|visium|slide-seq/.test(a)) return '空间转录组';
      if (/multiome|multimodal|multi-modal/.test(a)) return '单细胞多组学';
      if (/proteom|mass.?spec|lc-ms|tmt/.test(a)) return '蛋白质组';
      if (/methyl/.test(a)) return 'DNA 甲基化';
      if (/single[- ]?(?:cell|nucleus).*atac|scatac|snatac/.test(a)) return '单细胞 ATAC-seq';
      if (/single[- ]?(?:cell|nucleus).*(?:rna|transcript)|scrna|snrna|smart-seq|drop-seq|cel-seq/.test(a)) return '单细胞转录组';
      if (/bulk.*rna|rna-seq/.test(a)) return 'bulk RNA-seq';
      if (/atac/.test(a)) return 'ATAC-seq';
      if (/chip/.test(a)) return 'ChIP-seq';
      return raw.split(/[（(]/)[0].trim() || '未标注';
    }

    function datasetTypeOf(d) {
      const explicit = compact(d.data_type);
      if (explicit) return explicit;
      const info = titleParts(d);
      return info.prefix || dataTypeOf(d);
    }

    const COMMON_SPECIES = [
      'Homo sapiens',
      'Mus musculus',
      'Rattus norvegicus',
      'Macaca fascicularis',
      'Macaca mulatta',
      'Sus scrofa',
      'Canis lupus familiaris',
      'Oryctolagus cuniculus',
      'Ovis aries',
      'Bos taurus',
      'Gallus gallus',
      'Danio rerio',
      'Drosophila melanogaster',
      'Caenorhabditis elegans',
      'Arabidopsis thaliana',
      'Saccharomyces cerevisiae',
    ];

    // The editor, list, filter, and detail all use the same English/Latin
    // scientific names stored in metadata; no presentation-language mapping.
    function speciesNames(raw) {
      const out = [];
      for (const part of compact(raw).split(/[;；,，\n]+/)) {
        const name = part.trim();
        if (name && !out.includes(name)) out.push(name);
      }
      return out;
    }

    function addSpeciesValue(raw, name) {
      const value = compact(name);
      if (!value) return compact(raw);
      const names = speciesNames(raw);
      if (!names.includes(value)) names.push(value);
      return names.join('; ');
    }

    function removeSpeciesValue(raw, name) {
      return speciesNames(raw).filter((item) => item !== name).join('; ');
    }

    function speciesText(raw) {
      const names = speciesNames(raw);
      if (!names.length) return '未标注';
      if (names.length <= 2) return names.join(' / ');
      return `${names.slice(0, 2).join(' / ')} +${names.length - 2}`;
    }

    function folderNameOf(raw) {
      const s = compact(raw).replace(/[\\/]+$/, '');
      const parts = s.split(/[\\/]/).filter(Boolean);
      return parts.length ? parts[parts.length - 1] : '';
    }

    function tagsFromText(raw) {
      const out = [];
      for (const part of String(raw || '').split(/[,，;；\n]+/)) {
        const tag = part.trim();
        if (tag && !out.includes(tag)) out.push(tag);
      }
      return out;
    }

    function editValuesOf(d) {
      const intro = introOf(d);
      return {
        title: compact(d.title),
        data_type: datasetTypeOf(d),
        assay: compact(d.assay),
        species: compact(d.species),
        tags: (d.tags || []).join(', '),
        // Match what the detail page actually shows. Legacy records without
        // an explicit summary_short are pre-filled with the derived brief.
        summary_short: intro.brief || '',
        summary: text(d.summary).trim(),
      };
    }

    function shortPurpose(c) {
      const explicit = compact(c.purpose_short);
      if (explicit) return explicit;
      const s = withoutParentheticals(c.purpose);
      if (!s) return '';
      // Prefer the task clause (“…，用于查看/分析…”), not the file inventory before it.
      // ASCII commas inside numbers (e.g. "1,136,218 个细胞") are not clause breaks.
      const action = s.match(/[，,；;]\s*(?:可)?(?:用于|用来|供)(.{4,})/);
      if (action) {
        const phrase = action[1].split(/[。；;]/)[0].trim().replace(/^(?:用于|用来|供)?/, '').trim();
        if (phrase.length >= 4 && phrase.length <= 52) return phrase;
      }
      let clause = s.split(/[。；;]|,(?!\d)|，(?!\d)/)[0].trim();
      if (clause.length > 52) clause = clause.replace(/^.*?(?:提供|收录)的/, '').trim();
      if (clause.length > 52) {
        const at = Math.max(...['、', '和', '及'].map((ch) => clause.lastIndexOf(ch, 52)));
        clause = at >= 20 ? clause.slice(0, at) : clause.slice(0, 50);
      }
      return clause.replace(/[，,、和及\s]+$/g, '').trim();
    }

    function datasetVerificationNote(d) {
      if (d?.local_state_verified !== false) return '';
      const warnings = Array.isArray(d?.verification_warnings)
        ? d.verification_warnings.map((item) => compact(item)).filter(Boolean) : [];
      return warnings.length ? warnings.join('；') : '登记状态与本地内容不一致，请刷新目录后核对。';
    }

    function componentStatusOf(c) {
      if (c?.local_verified === false) {
        return {
          label: '待核实（缺文件）',
          tone: 'warn',
          hint: compact(c.local_verification_error) || '登记为已下载或部分下载，但未找到本地内容根；请刷新目录后核对。',
        };
      }
      return COMPONENT_STATUS[c?.local_status] || { label: c?.local_status || '未知', tone: 'idle' };
    }

    function readinessOf(d) {
      if (d?.local_state_verified === false) {
        const warnings = Array.isArray(d?.verification_warnings)
          ? d.verification_warnings.map((item) => compact(item)).filter(Boolean) : [];
        const note = warnings[0] || '登记状态与本地内容不一致，请刷新目录后核对。';
        return { key: 'unverified', label: '登记状态待核实', tone: 'warn', detail: note, title: note };
      }
      const comps = d.components || [];
      const downloaded = comps.filter((c) => c.local_status === 'downloaded');
      const data = downloaded.filter((c) => c.type !== 'metadata');
      const rawMissing = comps.some((c) => c.type === 'raw' && c.local_status !== 'downloaded');
      const notDownloaded = comps.length - downloaded.length;
      if (data.length) {
        const detail = rawMissing
          ? `已下载 ${data.length} 项内容 · 原始数据未下载`
          : `已下载 ${data.length} 项内容${notDownloaded ? ` · 另有 ${notDownloaded} 项未下载` : ''}`;
        return { key: 'ready', label: '内容可用', tone: 'ok', detail };
      }
      if (downloaded.length) return { key: 'metadata_only', label: '仅元数据', tone: 'idle', detail: `已下载 ${downloaded.length} 项元数据` };
      if (comps.some((c) => c.local_status === 'partial')) return { key: 'partial', label: '部分内容', tone: 'warn', detail: '仅有部分文件' };
      if (comps.length) return { key: 'not_downloaded', label: '未下载', tone: 'off', detail: '尚无本地内容' };
      return { key: 'unknown', label: '资料待补', tone: 'idle', detail: '尚未记录内容清单' };
    }

    function missingInfo(d) {
      const issues = [];
      // Internal/company deliverables normally have no public paper; do not flag them.
      if (d.origin !== 'own' && !compact(d.study && d.study.title)) issues.push('论文');
      if (!compact(d.assay)) issues.push('Assay');
      if (!compact(d.species)) issues.push('物种');
      return issues;
    }

    function sourceLinkLabel(url) {
      try {
        const u = new URL(url);
        const host = u.hostname.replace(/^www\./, '');
        let parts = [];
        try { parts = decodeURIComponent(u.pathname || '').split('/').filter(Boolean); }
        catch { parts = (u.pathname || '').split('/').filter(Boolean); }
        const q = u.searchParams;
        if (host === 'doi.org') return `DOI · ${parts.join('/') || '文献'}`;
        if (host === 'pubmed.ncbi.nlm.nih.gov') return `PubMed · ${parts[0] || '文献'}`;
        if (host === 'pmc.ncbi.nlm.nih.gov') return `PMC · ${parts[parts.length - 1] || '全文'}`;
        if (host === 'ncbi.nlm.nih.gov' || host.endsWith('.ncbi.nlm.nih.gov')) {
          const acc = q.get('acc');
          if (parts[0] === 'geo' && acc) return `GEO · ${acc}`;
          const term = q.get('term');
          if (parts[0] === 'sra' && term) return `SRA · ${term}`;
          if (parts[0] === 'bioproject' && parts[1]) return `BioProject · ${parts[1]}`;
          if (parts[0] === 'assembly' && parts[1]) return `Assembly · ${parts[1]}`;
          if (parts.length) return `NCBI · ${parts[parts.length - 1]}`;
          return 'NCBI';
        }
        if (host === 'encodeproject.org' || host.endsWith('.encodeproject.org')) {
          if (parts[0] === 'experiments' && parts[1]) return `ENCODE · ${parts[1]}`;
          if (parts[0] === 'search') return 'ENCODE · 搜索';
          if (parts.length) return `ENCODE · ${parts[parts.length - 1]}`;
          return 'ENCODE 门户';
        }
        if (host === 'pride.ebi.ac.uk' || host.endsWith('.pride.ebi.ac.uk')) {
          const pxd = parts.find((p) => /^PXD\d+$/i.test(p));
          return pxd ? `PRIDE · ${pxd}` : 'PRIDE 门户';
        }
        if (host === 'ebi.ac.uk' || host.endsWith('.ebi.ac.uk')) {
          const last = parts[parts.length - 1];
          if (parts[0] === 'pride') {
            const pxd = parts.find((p) => /^PXD\d+$/i.test(p));
            return pxd ? `PRIDE · ${pxd}` : 'PRIDE 门户';
          }
          if (parts[0] === 'ena') {
            const acc = parts.find((p) => /^(?:PRJ|ERP|SRP|ERR|SRR|DRP|DRR|SAM|ERX|SRX|ERS)[A-Z0-9]+$/i.test(p));
            return acc ? `ENA · ${acc}` : 'ENA 门户';
          }
          if (parts[0] === 'biostudies') {
            const id = parts.find((p) => /^[SED]-[A-Z]+-\d+$/i.test(p)) || last;
            return id ? `BioStudies · ${id}` : 'BioStudies 门户';
          }
          if (parts[0] === 'arrayexpress') {
            const id = parts.find((p) => /^E-[A-Z]+-\d+$/i.test(p)) || last;
            return id ? `ArrayExpress · ${id}` : 'ArrayExpress 门户';
          }
          return last ? `BioStudies · ${last}` : 'EBI 门户';
        }
        if (host === 'cellxgene.cziscience.com') {
          if (parts[0] === 'collections' && parts[1]) return `CELLxGENE · 集合 ${parts[1].slice(0, 8)}`;
          return parts.length ? `CELLxGENE · ${parts[parts.length - 1].slice(0, 14)}` : 'CELLxGENE';
        }
        if (host === 'datasets.cellxgene.cziscience.com') {
          const id = (parts[parts.length - 1] || '').replace(/\.h5ad$/i, '');
          return `CELLxGENE · 数据 ${id.slice(0, 8)}`;
        }
        if (host === 'api.cellxgene.cziscience.com') return 'CELLxGENE API';
        if (host === 'db.cngb.org') {
          const id = parts.find((p) => /^CNP\d+$/i.test(p));
          return id ? `CNGB · ${id}` : 'CNGB 门户';
        }
        if (host === 'gdc.cancer.gov') return parts.includes('publications') ? 'GDC · 发表物' : (parts.length ? `GDC · ${parts[parts.length - 1]}` : 'GDC 门户');
        if (host === 'portal.gdc.cancer.gov') return 'GDC 门户';
        if (host === 'api.gdc.cancer.gov') return parts.length ? `GDC API · ${parts.join('/')}` : 'GDC API';
        if (host === 'ega-archive.org' || host.endsWith('.ega-archive.org')) {
          const id = parts[parts.length - 1];
          return id ? `EGA · ${id}` : 'EGA 门户';
        }
        if (host === 'figshare.com') return `Figshare · ${parts[parts.length - 1] || '数据集'}`;
        if (host === 'nature.com') return 'Nature · 论文';
        if (host === 'github.com') return `GitHub · ${parts[1] || '仓库'}`;
        if (host === 'decoder-genetics.wustl.edu') return parts[0] ? `CATlas · ${parts[0]}` : 'CATlas 门户';
        if (host === 'data.humantumoratlas.org') return 'HTAN 数据门户';
        if (host === 'health.tsinghua.edu.cn') return '清华健康学院 · 数据下载';
        if (parts.length) {
          const last = parts[parts.length - 1];
          if (last && last.length <= 28) return `${host} · ${last}`;
        }
        return host;
      } catch {
        return compact(url).slice(0, 36);
      }
    }

    function sourceLinkEntries(urls) {
      const seen = new Map();
      return (urls || []).filter((u) => /^https?:\/\//i.test(String(u))).map((url, index) => {
        const base = sourceLinkLabel(url);
        const count = (seen.get(base) || 0) + 1;
        seen.set(base, count);
        return { url, label: count === 1 ? base : `${base} #${count}`, key: `${url}-${index}` };
      });
    }

    function StatusDot({ tone = 'idle' }) {
      return h('span', { className: `od-dot od-dot-${tone}`, 'aria-hidden': true });
    }

    function StatusLine({ tone, title, children }) {
      return h('span', { className: 'od-statusline', title: title || undefined }, h(StatusDot, { tone }), h('span', null, children));
    }

    function Highlight({ text: value, tokens }) {
      const s = String(value || '');
      if (!s || !tokens || !tokens.length) return s;
      const re = new RegExp(`(${tokens.slice().sort((a, b) => b.length - a.length).map(escapeRegExp).join('|')})`, 'ig');
      const parts = s.split(re);
      return parts.map((part, i) => (
        i % 2 ? h('mark', { key: i, className: 'od-mark' }, part) : h(React.Fragment, { key: i }, part)
      ));
    }

    function PanelIcon(props) {
      const size = (props && props.size) || 18;
      return h('svg', {
        viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': true,
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.7,
        strokeLinecap: 'round', strokeLinejoin: 'round',
      },
        h('ellipse', { cx: 10, cy: 5.5, rx: 6, ry: 2.4 }),
        h('path', { d: 'M4 5.5v5c0 1.3 2.7 2.4 6 2.4s6-1.1 6-2.4v-5' }),
        h('path', { d: 'M4 10.5v5c0 1.3 2.7 2.4 6 2.4 1 0 1.9-.1 2.8-.3' }),
        h('circle', { cx: 17.5, cy: 17.2, r: 3.4 }),
        h('path', { d: 'm20 19.8 2.2 2.2' }),
      );
    }

    function SearchIcon() {
      return h('svg', {
        viewBox: '0 0 24 24', width: 16, height: 16, 'aria-hidden': true,
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
      }, h('circle', { cx: 11, cy: 11, r: 6.5 }), h('path', { d: 'm16 16 4.5 4.5' }));
    }

    function PencilIcon() {
      return h('svg', {
        viewBox: '0 0 24 24', width: 14, height: 14, 'aria-hidden': true,
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
      }, h('path', { d: 'M4 20h4l10.5-10.5-4-4L4 16v4Z' }), h('path', { d: 'm13.5 6.5 4 4' }));
    }

    function CheckIcon() {
      return h('svg', {
        viewBox: '0 0 24 24', width: 14, height: 14, 'aria-hidden': true,
        fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
      }, h('path', { d: 'm5 12 4.5 4.5L19 7' }));
    }

    function CrossIcon() {
      return h('svg', {
        viewBox: '0 0 24 24', width: 14, height: 14, 'aria-hidden': true,
        fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round',
      }, h('path', { d: 'M6 6l12 12' }), h('path', { d: 'M18 6 6 18' }));
    }

    function SpinnerIcon({ className = '' }) {
      return h('svg', {
        className: `od-spinner${className ? ` ${className}` : ''}`, viewBox: '0 0 24 24', width: 16, height: 16,
        'aria-hidden': true, fill: 'none',
      },
        h('circle', { cx: 12, cy: 12, r: 9, stroke: 'currentColor', strokeOpacity: 0.22, strokeWidth: 2.5 }),
        h('path', { d: 'M21 12a9 9 0 0 0-9-9', stroke: 'currentColor', strokeWidth: 2.5, strokeLinecap: 'round' }),
      );
    }

    function DownloadIcon({ active = false, className = 'od-downloadicon' }) {
      return h('svg', {
        className: `${className}${active ? ' od-downloadicon-active' : ''}`,
        viewBox: '0 0 24 24', width: 16, height: 16, 'aria-hidden': true, fill: 'none',
        stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
      },
        h('g', { className: 'od-download-arrow' },
          h('path', { d: 'M12 3v11' }),
          h('path', { d: 'm7.5 10 4.5 4.5 4.5-4.5' }),
        ),
        h('path', { d: 'M5 19.5h14' }),
      );
    }

    function InfoIcon() {
      return h('svg', {
        className: 'od-abouticon', viewBox: '0 0 20 20', width: 15, height: 15, 'aria-hidden': true,
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
      },
        h('circle', { cx: 10, cy: 10, r: 7.25 }),
        h('path', { d: 'M10 9.2v4.3' }),
        h('circle', { cx: 10, cy: 6.3, r: 0.85, fill: 'currentColor', stroke: 'none' }),
      );
    }

    function AboutSantaHat() {
      return h('svg', {
        className: 'od-aboutbtn-hat', viewBox: '0 0 40 36', 'aria-hidden': true, focusable: 'false',
      },
        h('defs', null,
          h('linearGradient', { id: 'od-abouthat-red', x1: '12', y1: '6', x2: '28', y2: '32', gradientUnits: 'userSpaceOnUse' },
            h('stop', { stopColor: '#ff7884' }),
            h('stop', { offset: '0.5', stopColor: '#e42b46' }),
            h('stop', { offset: '1', stopColor: '#9f112c' }),
          ),
          h('linearGradient', { id: 'od-abouthat-fur', x1: '10', y1: '22', x2: '30', y2: '35', gradientUnits: 'userSpaceOnUse' },
            h('stop', { stopColor: '#ffffff' }),
            h('stop', { offset: '1', stopColor: '#d5e8f6' }),
          ),
        ),
        h('path', { d: 'M8.4 29 C8.6 24.5 10 20.2 12.3 16.2 C14.2 12.9 16.9 9.5 20 6.6 C23.1 9.5 25.8 12.9 27.7 16.2 C30 20.2 31.4 24.5 31.6 29 Z', fill: 'url(#od-abouthat-red)' }),
        h('path', { d: 'M14.2 27.5 C14.6 21.8 16.6 16.2 19.4 11.6', fill: 'none', stroke: '#ffffff', strokeWidth: '1.6', strokeLinecap: 'round', opacity: '0.24' }),
        h('path', { d: 'M25.6 27.8 C25.2 22.8 23.6 18 21.2 14.2', fill: 'none', stroke: '#8f1028', strokeWidth: '1.4', strokeLinecap: 'round', opacity: '0.3' }),
        h('path', { d: 'M5.4 27.4 C6.2 25 9.4 23.7 12.6 24.2 C14.8 23 17.4 23 19.9 23.9 C22.4 23 25 23 27.2 24.2 C30.4 23.7 33.6 25 34.4 27.4 C34.7 30.6 31.5 32.8 27.4 32.5 C25.6 33.6 22.8 33.7 20 33.2 C17.2 33.7 14.4 33.6 12.6 32.5 C8.5 32.8 5.3 30.6 5.4 27.4 Z', fill: 'url(#od-abouthat-fur)' }),
        h('ellipse', { cx: '8.8', cy: '28.2', rx: '3.3', ry: '2.8', fill: '#ffffff' }),
        h('ellipse', { cx: '13', cy: '26.6', rx: '3.6', ry: '3', fill: '#ffffff' }),
        h('ellipse', { cx: '17.7', cy: '25.8', rx: '3.6', ry: '3', fill: '#ffffff' }),
        h('ellipse', { cx: '22.3', cy: '25.8', rx: '3.6', ry: '3', fill: '#ffffff' }),
        h('ellipse', { cx: '27', cy: '26.6', rx: '3.6', ry: '3', fill: '#ffffff' }),
        h('ellipse', { cx: '31.2', cy: '28.2', rx: '3.3', ry: '2.8', fill: '#ffffff' }),
        h('path', { d: 'M9 29.5 C10.4 30.8 12.4 31.2 14 30.6 M15.2 29.6 C16.4 30.8 18.2 31 19.6 30.2 M21 29.4 C22.2 30.6 24 30.8 25.4 30 M26.4 29.2 C27.4 30 28.8 30.2 30 29.6', fill: 'none', stroke: '#c8dff3', strokeWidth: '0.9', strokeLinecap: 'round', opacity: '0.8' }),
        h('circle', { cx: '20', cy: '4.2', r: '4', fill: 'url(#od-abouthat-fur)' }),
        h('circle', { cx: '16.8', cy: '4.6', r: '1.7', fill: '#ffffff' }),
        h('circle', { cx: '23.2', cy: '4.6', r: '1.7', fill: '#f4fbff' }),
        h('circle', { cx: '20', cy: '1.9', r: '1.8', fill: '#ffffff' }),
        h('circle', { cx: '20', cy: '6.8', r: '1.6', fill: '#edf7ff' }),
        h('circle', { cx: '18.8', cy: '2.8', r: '1.2', fill: '#ffffff', opacity: '0.9' }),
      );
    }

    function MailIcon() {
      return h('svg', {
        className: 'od-about-mailicon', viewBox: '0 0 20 20', width: 15, height: 15, 'aria-hidden': true,
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
      },
        h('rect', { x: 2.75, y: 4.5, width: 14.5, height: 11, rx: 2 }),
        h('path', { d: 'm3.5 6 6.5 5 6.5-5' }),
      );
    }

    function TipSleighLeg({ x, y, phase }) {
      return h('g', { transform: `translate(${x} ${y})` },
        h('g', { className: `od-tipbtn-leg od-tipbtn-leg-${phase}` },
          h('path', { d: 'M-0.8 0 Q-0.9 3.8 -0.5 7 L0.7 7.2 Q0.9 3.8 0.8 0 Z', fill: '#d59a52' }),
          h('rect', { x: '-0.9', y: '6.6', width: '2', height: '1.5', rx: '0.45', fill: '#3c2a1e' }),
        ),
      );
    }

    function TipReindeer({ x, y, phase }) {
      const alt = phase === 'a' ? 'b' : 'a';
      return h('g', { transform: `translate(${x} ${y})` },
        h(TipSleighLeg, { x: -2.7, y: 0.9, phase }),
        h(TipSleighLeg, { x: -1.3, y: 0.9, phase: alt }),
        h(TipSleighLeg, { x: 1.7, y: 0.9, phase: alt }),
        h(TipSleighLeg, { x: 3.0, y: 0.9, phase }),
        h('ellipse', { cx: 0, cy: 0, rx: 4.4, ry: 2.6, fill: '#f4b861' }),
        h('ellipse', { cx: -0.2, cy: 0.9, rx: 3.1, ry: 0.95, fill: '#ffdda0', opacity: '0.8' }),
        h('path', { d: 'M-2.2 -2.5 Q0 -3.4 2.2 -2.3 L1.8 -0.8 Q0 -1.6 -1.8 -0.8 Z', fill: '#e94b5a' }),
        h('path', { d: 'M2.5 -1.0 Q4.1 -3.3 5.2 -5.4 L7 -4.6 Q6.4 -2.1 5.1 0 Z', fill: '#e8ad5a' }),
        h('ellipse', { cx: 6.3, cy: -5.1, rx: 2.25, ry: 1.7, fill: '#f2c27a', transform: 'rotate(16 6.3 -5.1)' }),
        h('path', { d: 'M4.9 -6.3 4.4 -8.1 6 -6.9 Z', fill: '#d99a4e' }),
        h('circle', { cx: 6.1, cy: -5.5, r: '0.4', fill: '#2a1a12' }),
        h('circle', { cx: 8.4, cy: -4.4, r: '0.72', fill: '#ff5c6c' }),
        h('path', { d: 'M5.8 -6.8 Q5.2 -9 6.4 -10.4 M5.5 -7.8 4.4 -8.6 M6.2 -8.9 7.4 -9.2 M6.9 -6.5 Q7.3 -8.4 8.5 -9.3 M7.9 -8 8.7 -8.4', fill: 'none', stroke: '#ffe7b8', strokeWidth: '0.9', strokeLinecap: 'round' }),
        h('circle', { cx: -4.3, cy: -1.1, r: '0.95', fill: '#fff3d6' }),
        h('path', { d: 'M2.9 -3.6 Q4.3 -1.8 5.1 0', fill: 'none', stroke: '#e94b5a', strokeWidth: '0.8', strokeLinecap: 'round' }),
        h('circle', { cx: 4.1, cy: -1.2, r: '0.6', fill: '#ffd166' }),
      );
    }

    function TipTree({ x, y, scale }) {
      return h('g', { transform: `translate(${x} ${y}) scale(${scale})` },
        h('rect', { x: '-1', y: '-8', width: '2', height: '8', rx: '0.4', fill: '#6b3f2a' }),
        h('path', { d: 'M0 -22 L-8.8 -3 H8.8 Z', fill: '#0f735a' }),
        h('path', { d: 'M0 -27 L-6.6 -9.5 H6.6 Z', fill: '#148a69' }),
        h('path', { d: 'M0 -32 L-4.2 -16.5 H4.2 Z', fill: '#1ea27a' }),
        h('path', { d: 'M-8.8 -3 Q0 -6 8.8 -3 M-6.6 -9.5 Q0 -12 6.6 -9.5 M-4.2 -16.5 Q0 -18.6 4.2 -16.5', fill: 'none', stroke: '#effcff', strokeWidth: '1.5', strokeLinecap: 'round' }),
        h('circle', { className: 'od-tree-ornament', cx: '-4.5', cy: '-10.5', r: '1.15', fill: '#ff5c6c' }),
        h('circle', { className: 'od-tree-ornament', cx: '4.4', cy: '-12.3', r: '1.05', fill: '#ffd166' }),
        h('circle', { className: 'od-tree-ornament', cx: '-2.2', cy: '-6.4', r: '1', fill: '#5fe3d4' }),
        h('circle', { className: 'od-tree-ornament', cx: '3.4', cy: '-5.6', r: '0.95', fill: '#ff8bd8' }),
        h('circle', { className: 'od-tree-ornament', cx: '-4.2', cy: '-17', r: '0.9', fill: '#ffd166' }),
        h('circle', { className: 'od-tree-ornament', cx: '2.8', cy: '-21.5', r: '0.85', fill: '#5fe3d4' }),
        h('path', { d: 'M0 -37.5 1.1 -34.8 3.8 -33.7 1.1 -32.6 0 -29.9 -1.1 -32.6 -3.8 -33.7 -1.1 -34.8Z', fill: '#ffe08a' }),
      );
    }

    function TipSleighIcon() {
      const tipStars = [[6, 8, 0.7, 0], [15, 5, 0.45, 0.7], [25, 10, 0.55, 1.4], [36, 5, 0.45, 0.3], [43, 12, 0.5, 1.9], [61, 9, 0.45, 1.1], [61, 23, 0.35, 0.5]];
      const tipSnow = [[4, 8, 0.9, 4.8, -0.4], [13, 24, 0.65, 5.8, -2.2], [21, 40, 0.85, 5.1, -1.2], [30, 14, 0.7, 6.2, -3.1], [38, 34, 0.95, 4.9, -0.9], [46, 20, 0.6, 5.5, -2.6], [55, 44, 0.8, 5.3, -1.7], [60, 10, 0.65, 4.6, -3.4]];
      return h('span', { className: 'od-tipbtn-scene', 'aria-hidden': true },
        h('svg', { viewBox: '0 0 64 64', width: 30, height: 30, 'aria-hidden': true },
          h('defs', null,
            h('linearGradient', { id: 'od-tipnight', x1: '0', y1: '0', x2: '0', y2: '64', gradientUnits: 'userSpaceOnUse' },
              h('stop', { stopColor: '#17153f' }),
              h('stop', { offset: '0.58', stopColor: '#1b3a62' }),
              h('stop', { offset: '1', stopColor: '#0f4a57' }),
            ),
            h('linearGradient', { id: 'od-tipsnow', x1: '0', y1: '48', x2: '0', y2: '64', gradientUnits: 'userSpaceOnUse' },
              h('stop', { stopColor: '#dff6ff' }),
              h('stop', { offset: '1', stopColor: '#9fd4ec' }),
            ),
          ),
          h('rect', { x: 0, y: 0, width: 64, height: 64, fill: 'url(#od-tipnight)' }),
          tipStars.map(([cx, cy, r, delay], index) => h('circle', {
            key: `od-star-${index}`, className: 'od-tipbtn-star', cx, cy, r, fill: '#fff7d6',
            style: { animationDelay: `${delay}s` },
          })),
          h('circle', { cx: 51, cy: 12, r: 9.5, fill: '#ffe9a6', opacity: '0.12' }),
          h('circle', { cx: 51, cy: 12, r: 5.1, fill: '#fff3c4' }),
          h('circle', { cx: 49.2, cy: 10.6, r: 1.1, fill: '#f0dba0', opacity: '0.55' }),
          h('circle', { cx: 52.7, cy: 13.8, r: 0.85, fill: '#f0dba0', opacity: '0.5' }),
          h('path', { d: 'M0 47 Q10 41 21 45.5 Q31 49 41 44.5 Q52 40.5 64 46.5 V64 H0 Z', fill: '#7ab7d6', opacity: '0.55' }),
          h(TipTree, { x: 9.5, y: 51, scale: 0.9 }),
          h(TipTree, { x: 54.5, y: 52, scale: 1 }),
          h('path', { d: 'M0 52 Q10 49 23 51.5 Q36 54.5 49 50.5 Q57 48 64 51.5 V64 H0 Z', fill: 'url(#od-tipsnow)' }),
          h('path', { d: 'M0 57 Q14 54 29 56.5 Q44 59 64 55.5 V64 H0 Z', fill: '#eafaff', opacity: '0.7' }),
          h('g', { className: 'od-tipbtn-sleigh-run' },
            h('path', { d: 'M15.6 39.4 Q23 36.4 30.1 39.6', fill: 'none', stroke: '#ffe7b8', strokeWidth: '0.7', strokeLinecap: 'round', opacity: '0.9' }),
            h('path', { d: 'M30.3 39.6 Q37 36.9 43.1 39.2', fill: 'none', stroke: '#ffe7b8', strokeWidth: '0.7', strokeLinecap: 'round', opacity: '0.9' }),
            h(TipReindeer, { x: 26, y: 41, phase: 'b' }),
            h(TipReindeer, { x: 39, y: 40.5, phase: 'a' }),
            h('path', { d: 'M1.3 48.4 Q4.6 50.2 16.6 48.8 M1.3 48.4 Q0.2 47 1.5 45.6', fill: 'none', stroke: '#ffd166', strokeWidth: '1.1', strokeLinecap: 'round' }),
            h('path', { d: 'M2 41 Q1 44.2 3.6 45.6 H15.6 Q17.5 45.6 17.5 43.3 V39.8 H10.6 L9.1 37.8 H3 Z', fill: '#0f7a5e', stroke: '#ffd166', strokeWidth: '0.9', strokeLinejoin: 'round' }),
            h('path', { d: 'M3.1 39.2 Q2.4 35.8 4.2 34.4 Q6.1 34 6.4 36.6 L6.6 40 Z', fill: '#a86a38' }),
            h('path', { d: 'M3.4 36.1 Q4.6 36.7 5.9 36.1', fill: 'none', stroke: '#ffe08a', strokeWidth: '0.6' }),
            h('path', { d: 'M8.2 45 Q7.8 40.2 10.2 39.2 Q13 39.2 13.4 44.4 Z', fill: '#ff334d' }),
            h('path', { d: 'M8.4 43.3 Q10.7 44.4 13.2 43.4', fill: 'none', stroke: '#ffffff', strokeWidth: '1.05', strokeLinecap: 'round' }),
            h('path', { d: 'M8.5 42.1 Q10.7 43 13 42.2', fill: 'none', stroke: '#2a1a12', strokeWidth: '0.9' }),
            h('rect', { x: '10', y: '41.5', width: '1.6', height: '1.4', rx: '0.25', fill: '#ffd166' }),
            h('path', { d: 'M12.3 40.2 Q13.8 40.8 15.1 39.7', fill: 'none', stroke: '#ff334d', strokeWidth: '1.8', strokeLinecap: 'round' }),
            h('circle', { cx: '15.4', cy: '39.6', r: '0.6', fill: '#ffd9b8' }),
            h('circle', { cx: '10.8', cy: '34.9', r: '2.35', fill: '#ffe0c2' }),
            h('circle', { cx: '9.4', cy: '35.8', r: '0.5', fill: '#ff9aa0', opacity: '0.7' }),
            h('circle', { cx: '12.2', cy: '35.8', r: '0.5', fill: '#ff9aa0', opacity: '0.7' }),
            h('circle', { cx: '9.9', cy: '34.7', r: '0.38', fill: '#24130c' }),
            h('circle', { cx: '11.7', cy: '34.7', r: '0.38', fill: '#24130c' }),
            h('circle', { cx: '10.8', cy: '35.55', r: '0.52', fill: '#f2746b' }),
            h('circle', { cx: '10.8', cy: '36.65', r: '0.6', fill: '#ffb3aa', opacity: '0.85' }),
            h('path', { d: 'M8.0 35.8 Q10.7 38.4 13.6 35.8 Q13.4 40.1 10.8 42.2 Q8.0 40.1 8.0 35.8 Z', fill: '#ffffff' }),
            h('path', { d: 'M9.0 36 Q10.8 37.4 12.6 36', fill: 'none', stroke: '#ffffff', strokeWidth: '1.3', strokeLinecap: 'round' }),
            h('path', { d: 'M8.3 34.6 Q9.1 30.5 11.8 29.2 Q13.7 30.3 12.9 32.5 L13.1 34.7 Z', fill: '#ff334d' }),
            h('path', { d: 'M8.0 34.5 Q10.6 33.35 13.1 34.5 L12.9 35.9 Q10.4 34.8 8.1 35.9 Z', fill: '#ffffff' }),
            h('circle', { cx: '13.8', cy: '31.2', r: '1', fill: '#ffffff' }),
            h('rect', { x: '4.1', y: '38.1', width: '2.8', height: '2.5', rx: '0.35', fill: '#3bd6c6' }),
            h('path', { d: 'M5.5 38.1 V40.6 M4.1 39.35 H6.9', fill: 'none', stroke: '#fff3d6', strokeWidth: '0.45' }),
          ),
          tipSnow.map(([cx, cy, r, dur, delay], index) => h('circle', {
            key: `od-snow-${index}`, className: 'od-tipbtn-snowflake', cx, cy, r, fill: '#ffffff', opacity: '0.82',
            style: { animationDuration: `${dur}s`, animationDelay: `${delay}s` },
          })),
        ),
      );
    }

    const THANKS_CREDITS = [
      { kind: 'title', text: '致用户' },
      { kind: 'subtitle', text: '致每一位发现彩蛋的你' },
      { kind: 'line', text: '恭喜你发现了这个隐藏的彩蛋！' },
      { kind: 'line', text: '感谢你选择 OmicsDS。' },
      { kind: 'line', text: '我们知道，这个管理工具可能还不够完美，仍有不足；但我们会不断进步、持续更新，努力带来更好的体验——这一切都离不开你的支持。' },
      { kind: 'line', text: '如果使用中遇到任何困难或建议，欢迎随时联系开发者，或在 GitHub 上提交 Issue。' },
      { kind: 'line', text: '如果你喜欢这个工具插件，欢迎去 GitHub 为我们点上一颗星，或打赏开发者。' },
      { kind: 'line', text: '「返回关于」右侧还藏着一个下雪彩蛋开关——打开它再回到插件页，会有一场雪为你慢慢落下。' },
      { kind: 'line', text: '雪花会悄悄落在按钮、文字与卡片上并渐渐堆积；它不会挡住操作，关掉开关便会放晴。' },
      { kind: 'sign', text: '感谢一路同行' },
      { kind: 'sign', text: '—— OmicsDS 开发者' },
    ];

    function StarIcon() {
      return h('svg', {
        className: 'od-thanks-staricon', viewBox: '0 0 20 20', width: 14, height: 14, 'aria-hidden': true,
      }, h('path', { d: 'M10 1.8 12.5 7.2 18.4 7.9 13.9 12 15.1 17.8 10 14.9 4.9 17.8 6.1 12 1.6 7.9 7.5 7.2Z', fill: 'currentColor' }));
    }

    function GiftIcon() {
      return h('svg', {
        className: 'od-thanks-gifticon', viewBox: '0 0 20 20', width: 15, height: 15, 'aria-hidden': true,
      },
        h('rect', { x: '2.4', y: '8.2', width: '15.2', height: '9.6', rx: '1.3', fill: '#ffd166' }),
        h('rect', { x: '1.4', y: '5.1', width: '17.2', height: '3.7', rx: '1.2', fill: '#ffe8a3' }),
        h('rect', { x: '8.7', y: '5.1', width: '2.6', height: '12.7', fill: '#fff7e6' }),
        h('path', { d: 'M10 5.2 Q6.2 5 5.4 2.8 Q7.7 1.8 9.4 3.7 L10 5.2 Z M10 5.2 Q13.8 5 14.6 2.8 Q12.3 1.8 10.6 3.7 L10 5.2 Z', fill: '#fff7e6' }),
      );
    }

    function ThanksBackdrop() {
      const stars = [[30, 46, 1.5, 0], [82, 28, 1.1, 0.7], [128, 58, 1.3, 1.4], [170, 32, 1, 0.4], [218, 64, 1.4, 1.8], [264, 30, 1.1, 0.9], [312, 52, 1.3, 1.2], [430, 48, 1.1, 0.5], [440, 96, 0.9, 1.6], [22, 96, 1, 0.2], [58, 154, 1.2, 0.6], [406, 160, 1.1, 1.1], [46, 314, 1.2, 1.7], [414, 296, 1.3, 0.3], [184, 30, 0.8, 1.3], [292, 22, 0.9, 0.8], [368, 140, 1.1, 2.1], [88, 248, 0.9, 1.5], [380, 362, 1, 0.9]];
      const sparkles = [[62, 148, 4, 0], [396, 178, 5, 0.8], [112, 324, 3.5, 1.4], [350, 360, 4.5, 2], [34, 244, 3, 1.1], [426, 284, 3.5, 0.5], [148, 104, 2.8, 1.8], [330, 228, 2.6, 0.2]];
      return h('svg', {
        className: 'od-thanks-backdrop', viewBox: '0 0 460 520', preserveAspectRatio: 'xMidYMid slice', 'aria-hidden': true,
      },
        h('defs', null,
          h('linearGradient', { id: 'od-thanks-night', x1: '0', y1: '0', x2: '0', y2: '520', gradientUnits: 'userSpaceOnUse' },
            h('stop', { stopColor: '#101531' }),
            h('stop', { offset: '0.5', stopColor: '#12325a' }),
            h('stop', { offset: '0.82', stopColor: '#0e4b56' }),
            h('stop', { offset: '1', stopColor: '#0a2f3d' }),
          ),
          h('linearGradient', { id: 'od-thanks-aurora', x1: '0', y1: '120', x2: '460', y2: '300', gradientUnits: 'userSpaceOnUse' },
            h('stop', { stopColor: '#5fe3d4', stopOpacity: '0' }),
            h('stop', { offset: '0.35', stopColor: '#4dc8e8', stopOpacity: '0.9' }),
            h('stop', { offset: '0.65', stopColor: '#9b7bff', stopOpacity: '0.8' }),
            h('stop', { offset: '1', stopColor: '#ff8bd8', stopOpacity: '0' }),
          ),
        ),
        h('rect', { x: 0, y: 0, width: 460, height: 520, fill: 'url(#od-thanks-night)' }),
        h('path', { className: 'od-thanks-aurora', d: 'M-20 236 Q90 168 210 208 Q320 244 480 170 V262 Q350 320 220 284 Q100 250 -20 310 Z', fill: 'url(#od-thanks-aurora)', opacity: '0.2' }),
        h('path', { className: 'od-thanks-aurora od-thanks-aurora-b', d: 'M-20 300 Q110 252 230 288 Q340 320 480 258 V322 Q340 368 220 340 Q100 316 -20 360 Z', fill: 'url(#od-thanks-aurora)', opacity: '0.12' }),
        stars.map(([cx, cy, r, delay], index) => h('circle', {
          key: `od-thanks-star-${index}`, className: 'od-thanks-star', cx, cy, r, fill: '#fff7d6',
          style: { animationDelay: `${delay}s` },
        })),
        sparkles.map(([x, y, r, delay], index) => h('path', {
          key: `od-thanks-sparkle-${index}`, className: 'od-thanks-sparkle', fill: '#fff3c4',
          d: `M${x} ${y - r} L${x + r * 0.28} ${y - r * 0.28} L${x + r} ${y} L${x + r * 0.28} ${y + r * 0.28} L${x} ${y + r} L${x - r * 0.28} ${y + r * 0.28} L${x - r} ${y} L${x - r * 0.28} ${y - r * 0.28} Z`,
          style: { animationDelay: `${delay}s` },
        })),
        h('circle', { cx: 380, cy: 84, r: 58, fill: '#ffe9a6', opacity: '0.10' }),
        h('circle', { cx: 380, cy: 84, r: 28, fill: '#fff3c4' }),
        h('circle', { cx: 371, cy: 75, r: 5.6, fill: '#f0dba0', opacity: '0.55' }),
        h('circle', { cx: 391, cy: 93, r: 4.2, fill: '#f0dba0', opacity: '0.5' }),
        h('path', { d: 'M0 404 Q70 354 150 378 Q230 402 310 370 Q380 342 460 382 V520 H0 Z', fill: '#2a6c8f', opacity: '0.55' }),
        h('path', { d: 'M0 446 Q80 424 170 442 Q270 464 360 436 Q420 420 460 438 V520 H0 Z', fill: '#154c66', opacity: '0.78' }),
        h('path', { d: 'M0 486 Q120 466 240 480 Q360 494 460 472 V520 H0 Z', fill: '#256e8d', opacity: '0.55' }),
      );
    }

    function ThanksGarland() {
      const bulbs = [[30, 34, '#ff6b6b', 0], [58, 42, '#5fe3d4', 0.4], [82, 46, '#ffe08a', 0.3], [110, 48, '#ff8bd8', 0.7], [134, 45, '#5fe3d4', 0.6], [162, 42, '#ffe08a', 0.1], [186, 38, '#ff8bd8', 0.2], [214, 42, '#ff6b6b', 0.9], [238, 45, '#ffe08a', 0.5], [264, 43, '#5fe3d4', 0.3], [290, 45, '#ff6b6b', 0.8], [318, 43, '#ffe08a', 0.6], [342, 42, '#5fe3d4', 0.4], [370, 38, '#ff8bd8', 0.5], [394, 35, '#ffe08a', 0.1], [420, 39, '#ff6b6b', 0.7], [446, 39, '#ff8bd8', 0.7], [482, 30, '#ff6b6b', 0.9]];
      const ornaments = [[82, 46, 64, 74, '#e63950', 0, '4.6s'], [158, 38, 52, 62, '#ffd166', -1.4, '5.1s'], [342, 38, 52, 62, '#35c9b8', -2.3, '4.2s'], [404, 36, 56, 66, '#ff8bd8', -0.8, '4.8s'], [462, 27, 46, 56, '#ffd166', -1.9, '4.4s']];
      const bells = [[206, 38, 52, 62, -0.6, '4.9s'], [294, 38, 52, 62, -1.7, '4.3s']];
      return h('svg', { className: 'od-thanks-garland', viewBox: '0 0 500 92', preserveAspectRatio: 'xMidYMid slice', 'aria-hidden': true },
        h('path', { d: 'M-8 20 Q90 60 190 34 Q290 62 390 34 Q455 50 508 20', fill: 'none', stroke: '#0b4d3b', strokeWidth: '18', strokeLinecap: 'round' }),
        h('path', { d: 'M-8 20 Q90 56 190 30 Q290 58 390 30 Q455 46 508 20', fill: 'none', stroke: '#16785d', strokeWidth: '11', strokeLinecap: 'round' }),
        h('path', { d: 'M-6 15 Q90 50 190 26 Q290 52 390 26 Q455 42 506 15', fill: 'none', stroke: '#28a984', strokeWidth: '3.5', strokeLinecap: 'round', opacity: '0.85' }),
        h('path', { d: 'M-4 26 Q90 64 190 38 Q290 64 390 38 Q455 54 504 26', fill: 'none', stroke: '#2d1d12', strokeWidth: '1.4' }),
        bulbs.map(([cx, cy, color, delay], index) => h('g', {
          key: `od-thanks-bulb-${index}`, className: 'od-thanks-bulb', style: { animationDelay: `${delay}s` },
        },
          h('circle', { cx, cy, r: '6', fill: color, opacity: '0.22' }),
          h('circle', { cx, cy, r: '3.2', fill: color }),
          h('circle', { cx: cx - 1, cy: cy - 1, r: '1', fill: '#ffffff', opacity: '0.7' }),
        )),
        ornaments.map(([x, topY, lineEnd, cy, color, delay, dur], index) => h('g', {
          key: `od-thanks-ornament-${index}`, className: 'od-thanks-ornament', style: { animationDelay: `${delay}s`, animationDuration: dur },
        },
          h('line', { x1: x, y1: topY, x2: x, y2: lineEnd, stroke: '#ffe6a0', strokeWidth: '1.2' }),
          h('rect', { x: x - 2.2, y: lineEnd - 1.5, width: '4.4', height: '3.2', rx: '0.8', fill: '#ffd166' }),
          h('circle', { cx: x, cy, r: '9', fill: color }),
          h('circle', { cx: x - 3, cy: cy - 3, r: '2.2', fill: '#ffffff', opacity: '0.45' }),
          h('circle', { cx: x, cy: cy + 2.5, r: '1.1', fill: '#ffe08a', opacity: '0.7' }),
        )),
        bells.map(([x, topY, y1, y2, delay, dur], index) => h('g', {
          key: `od-thanks-bell-${index}`, className: 'od-thanks-ornament', style: { animationDelay: `${delay}s`, animationDuration: dur },
        },
          h('line', { x1: x, y1: topY, x2: x, y2: y1, stroke: '#ffe6a0', strokeWidth: '1.2' }),
          h('path', { d: `M${x - 7} ${y2 - 4} Q${x} ${y1 - 10} ${x + 7} ${y2 - 4} L${x + 9} ${y2} H${x - 9} Z`, fill: '#ffd166', stroke: '#b8860b', strokeWidth: '0.8', strokeLinejoin: 'round' }),
          h('circle', { cx: x, cy: y2 + 2, r: '2.3', fill: '#b8860b' }),
          h('path', { d: `M${x - 3.4} ${y2 - 5} Q${x - 1.6} ${y2 - 8} ${x + 2} ${y2 - 7}`, fill: 'none', stroke: '#fff3c4', strokeWidth: '1', strokeLinecap: 'round', opacity: '0.8' }),
        )),
        h('g', null,
          h('ellipse', { cx: '228', cy: '35', rx: '8', ry: '3.4', fill: '#1e9a76', transform: 'rotate(-28 228 35)' }),
          h('ellipse', { cx: '225', cy: '41', rx: '7', ry: '3', fill: '#28b389', transform: 'rotate(18 225 41)' }),
          h('circle', { cx: '232', cy: '39', r: '2', fill: '#e63950' }),
          h('ellipse', { cx: '272', cy: '35', rx: '8', ry: '3.4', fill: '#1e9a76', transform: 'rotate(28 272 35)' }),
          h('ellipse', { cx: '275', cy: '41', rx: '7', ry: '3', fill: '#28b389', transform: 'rotate(-18 275 41)' }),
          h('circle', { cx: '268', cy: '39', r: '2', fill: '#e63950' }),
        ),
        h('path', { d: 'M250 32 Q232 12 220 26 Q228 42 250 34 Q272 42 280 26 Q268 12 250 32 Z', fill: '#d92b4b', stroke: '#ffd166', strokeWidth: '1.2', strokeLinejoin: 'round' }),
        h('path', { d: 'M250 34 Q240 52 228 58 M250 34 Q260 52 274 58', fill: 'none', stroke: '#d92b4b', strokeWidth: '4.2', strokeLinecap: 'round' }),
        h('circle', { cx: 250, cy: 32, r: '4.4', fill: '#ffd166' }),
      );
    }

    function ThanksDeerLeg({ x, y, phase, dark }) {
      return h('g', { transform: `translate(${x} ${y})` },
        h('g', { className: `od-thanks-deer-leg od-thanks-deer-leg-${phase}` },
          h('path', { d: 'M-3.2 0 Q-2.2 14 -1.6 30 L-2.8 39 L3.2 39 L4 30 Q5.2 14 3.2 0 Z', fill: dark ? '#b9783a' : '#d99a4f', stroke: '#9a5b28', strokeWidth: '0.8' }),
          h('path', { d: 'M-2.4 17 Q0 19 3 17', fill: 'none', stroke: '#9a5b28', strokeWidth: '1', opacity: '0.55' }),
          h('rect', { x: '-3.2', y: '36', width: '7', height: '6.6', rx: '1.6', fill: '#3a2214' }),
        ),
      );
    }

    function ThanksBigReindeer({ x, y, scale = 1 }) {
      return h('g', { transform: `translate(${x} ${y}) scale(${scale})` },
        h('path', { d: 'M31 -45 Q28 -59 31 -69 M31 -57 Q23 -64 20 -72 M32 -62 Q39 -68 41 -76 M37 -47 Q42 -57 49 -60 M38 -52 47 -51', fill: 'none', stroke: '#fff0c8', strokeWidth: '2.6', strokeLinecap: 'round' }),
        h('path', { d: 'M25 -43 Q28 -55 31 -63 M29 -52 Q23 -57 21 -63', fill: 'none', stroke: '#ffe6a0', strokeWidth: '1.8', strokeLinecap: 'round', opacity: '0.8' }),
        h(ThanksDeerLeg, { x: -19, y: 7, phase: 'a', dark: true }),
        h(ThanksDeerLeg, { x: 10, y: 7, phase: 'b', dark: true }),
        h('path', { d: 'M-24 -6 Q-32 -10 -34 -2 Q-33 4 -26 2 Z', fill: '#fff3d6', stroke: '#c8873e', strokeWidth: '0.8' }),
        h('ellipse', { cx: 0, cy: 0, rx: 26, ry: 15, fill: 'url(#od-big-coat)', stroke: '#9a5b28', strokeWidth: '1.2' }),
        h('ellipse', { cx: -2, cy: 5, rx: 18, ry: 8, fill: 'url(#od-big-belly)', opacity: '0.85' }),
        h('path', { d: 'M-19 -11 Q-2 -22 18 -10 L15 1 Q-1 -8 -16 -1 Z', fill: '#c9182f', stroke: '#ffd166', strokeWidth: '1.2', strokeLinejoin: 'round' }),
        h('path', { d: 'M-12 -8 Q0 -15 12 -7 M-8 -2 Q0 -6 8 -1', fill: 'none', stroke: '#ffd166', strokeWidth: '1', opacity: '0.85' }),
        h(ThanksDeerLeg, { x: -11, y: 8, phase: 'b' }),
        h(ThanksDeerLeg, { x: 18, y: 8, phase: 'a' }),
        h('path', { d: 'M16 -11 Q24 -20 28 -37 L40 -33 Q36 -14 26 -2 Z', fill: 'url(#od-big-coat)', stroke: '#9a5b28', strokeWidth: '1', strokeLinejoin: 'round' }),
        h('path', { d: 'M22 -27 Q31 -22 35 -8', fill: 'none', stroke: '#c9182f', strokeWidth: '4', strokeLinecap: 'round' }),
        h('circle', { cx: '27', cy: '-13', r: '2.6', fill: '#ffd166', stroke: '#b8860b', strokeWidth: '0.8' }),
        h('g', { transform: 'rotate(10 38 -37)' },
          h('path', { d: 'M29 -44 Q23 -52 26 -56 Q32 -53 34 -46 Z', fill: '#c8873e', stroke: '#9a5b28', strokeWidth: '0.8' }),
          h('ellipse', { cx: 39, cy: -38, rx: 11, ry: 7.6, fill: 'url(#od-big-coat)', stroke: '#9a5b28', strokeWidth: '1' }),
          h('ellipse', { cx: 47, cy: -34.5, rx: 6.2, ry: 4.6, fill: '#ffe2b0' }),
          h('circle', { cx: 53, cy: -34.5, r: '2.8', fill: 'url(#od-big-nose)' }),
          h('circle', { cx: 39, cy: -40.8, r: '1.7', fill: '#24130c' }),
          h('circle', { cx: 39.6, cy: -41.4, r: '0.55', fill: '#ffffff' }),
          h('path', { d: 'M40 -32 Q44 -30 48 -31', fill: 'none', stroke: '#9a5b28', strokeWidth: '0.9', strokeLinecap: 'round' }),
        ),
      );
    }

    function ThanksSantaScene() {
      return h('svg', {
        className: 'od-thanks-santa-scene', viewBox: '0 0 400 170', width: 380, height: 162, 'aria-hidden': true,
      },
        h('defs', null,
          h('linearGradient', { id: 'od-big-coat', x1: '0', y1: '-15', x2: '0', y2: '15', gradientUnits: 'userSpaceOnUse' }, h('stop', { stopColor: '#f6c784' }), h('stop', { offset: '1', stopColor: '#b9783a' })),
          h('linearGradient', { id: 'od-big-belly', x1: '0', y1: '-4', x2: '0', y2: '12', gradientUnits: 'userSpaceOnUse' }, h('stop', { stopColor: '#ffe9c4' }), h('stop', { offset: '1', stopColor: '#e8b770' })),
          h('radialGradient', { id: 'od-big-nose', cx: '47', cy: '-36', r: '7', gradientUnits: 'userSpaceOnUse' }, h('stop', { stopColor: '#ff8a8a' }), h('stop', { offset: '1', stopColor: '#c9182f' })),
          h('linearGradient', { id: 'od-big-sleigh', x1: '20', y1: '74', x2: '120', y2: '124', gradientUnits: 'userSpaceOnUse' }, h('stop', { stopColor: '#ff5d73' }), h('stop', { offset: '0.55', stopColor: '#d62a4e' }), h('stop', { offset: '1', stopColor: '#9e1238' })),
          h('linearGradient', { id: 'od-big-gold', x1: '0', y1: '60', x2: '160', y2: '140', gradientUnits: 'userSpaceOnUse' }, h('stop', { stopColor: '#fff2bf' }), h('stop', { offset: '0.5', stopColor: '#ffd166' }), h('stop', { offset: '1', stopColor: '#e79a24' })),
          h('linearGradient', { id: 'od-big-red', x1: '0', y1: '20', x2: '0', y2: '110', gradientUnits: 'userSpaceOnUse' }, h('stop', { stopColor: '#ff5d73' }), h('stop', { offset: '1', stopColor: '#b31836' })),
        ),
        h('g', { className: 'od-thanks-santa-bob' },
          h('path', { d: 'M112 68 Q180 54 249 71', fill: 'none', stroke: '#ffe7b8', strokeWidth: '2', strokeLinecap: 'round', opacity: '0.9' }),
          h('path', { d: 'M249 71 Q300 56 343 67', fill: 'none', stroke: '#ffe7b8', strokeWidth: '2', strokeLinecap: 'round', opacity: '0.9' }),
          h('path', { d: 'M16 82 Q24 62 46 60 Q60 62 62 78 L62 92 H20 Z', fill: '#a86a38', stroke: '#7a4a25', strokeWidth: '1.2', strokeLinejoin: 'round' }),
          h('path', { d: 'M26 66 Q38 70 50 65', fill: 'none', stroke: '#ffe08a', strokeWidth: '1.8', strokeLinecap: 'round' }),
          h('rect', { x: '24', y: '74', width: '17', height: '14', rx: '1.6', fill: '#2bb39c', stroke: '#0f7a6b', strokeWidth: '0.8' }),
          h('path', { d: 'M32.5 74 V88 M24 80.5 H41', fill: 'none', stroke: '#fff3c6', strokeWidth: '1.4' }),
          h('path', { d: 'M12 86 Q8 102 24 116 Q36 124 60 124 H118 Q142 124 148 104 Q150 90 136 84 L100 84 Q88 76 72 76 L40 76 Q24 74 12 86 Z', fill: 'url(#od-big-sleigh)', stroke: '#ffd166', strokeWidth: '2.2', strokeLinejoin: 'round' }),
          h('path', { d: 'M14 86 Q42 74 72 77 Q102 80 138 86', fill: 'none', stroke: '#ffe08a', strokeWidth: '2', strokeLinecap: 'round' }),
          h('path', { d: 'M34 106 Q52 90 70 104 Q82 114 96 102 Q108 92 122 102', fill: 'none', stroke: '#ffd166', strokeWidth: '1.8', strokeLinecap: 'round', opacity: '0.9' }),
          h('path', { d: 'M22 119 Q44 111 66 118 Q92 124 124 116', fill: 'none', stroke: '#ffffff', strokeWidth: '2.4', strokeLinecap: 'round', opacity: '0.55' }),
          h('path', { d: 'M58 96 Q53 72 70 62 Q92 57 101 76 L103 102 H64 Z', fill: 'url(#od-big-red)', stroke: '#6d0c23', strokeWidth: '1.4', strokeLinejoin: 'round' }),
          h('path', { d: 'M64 94 Q82 100 103 92', fill: 'none', stroke: '#ffffff', strokeWidth: '3.4', strokeLinecap: 'round' }),
          h('path', { d: 'M62 84 Q82 91 103 82', fill: 'none', stroke: '#2a1a12', strokeWidth: '2.8' }),
          h('rect', { x: '79', y: '81', width: '7.5', height: '7', rx: '1.2', fill: '#ffd166', stroke: '#b8860b', strokeWidth: '0.8' }),
          h('path', { d: 'M98 68 Q110 73 116 66', fill: 'none', stroke: '#e63950', strokeWidth: '6', strokeLinecap: 'round' }),
          h('path', { d: 'M112 65 Q115 68 118 65', fill: 'none', stroke: '#ffffff', strokeWidth: '3.6', strokeLinecap: 'round' }),
          h('circle', { cx: '118', cy: '66', r: '3.4', fill: '#ffe0c2' }),
          h('circle', { cx: '78', cy: '46', r: '15', fill: '#ffe0c2' }),
          h('circle', { cx: '69', cy: '51', r: '3.2', fill: '#ffb3aa', opacity: '0.8' }),
          h('circle', { cx: '87', cy: '51', r: '3.2', fill: '#ffb3aa', opacity: '0.8' }),
          h('circle', { cx: '72.5', cy: '45', r: '1.7', fill: '#1d1208' }),
          h('circle', { cx: '83.5', cy: '45', r: '1.7', fill: '#1d1208' }),
          h('circle', { cx: '73', cy: '44.4', r: '0.55', fill: '#ffffff' }),
          h('circle', { cx: '84', cy: '44.4', r: '0.55', fill: '#ffffff' }),
          h('circle', { cx: '78', cy: '49', r: '2.8', fill: '#f2746b' }),
          h('path', { d: 'M57 46 Q78 52 99 46 Q98 56 88 58 Q82 55 78 55 Q74 55 68 58 Q58 56 57 46 Z', fill: '#ffffff' }),
          h('path', { d: 'M66 54 Q78 60 90 54 Q88 60 78 62 Q68 60 66 54 Z', fill: '#ffffff' }),
          h('path', { d: 'M64 50 Q70 57 78 58 Q86 57 92 50 Q96 66 86 76 Q78 82 69 76 Q59 66 64 50 Z', fill: '#ffffff', stroke: '#e6eef8', strokeWidth: '0.9' }),
          h('path', { d: 'M56 34 Q62 14 78 10 Q92 14 96 30 L98 36 L60 38 Z', fill: 'url(#od-big-red)', stroke: '#6d0c23', strokeWidth: '1.2', strokeLinejoin: 'round' }),
          h('path', { d: 'M55 34 Q78 27 100 34 L97 42 Q77 35 58 43 Z', fill: '#ffffff' }),
          h('circle', { cx: '101', cy: '20', r: '5.4', fill: '#ffffff' }),
          h('path', { d: 'M14 134 Q50 146 140 132 M14 134 Q8 124 16 114 M140 132 Q152 128 148 116', fill: 'none', stroke: 'url(#od-big-gold)', strokeWidth: '5', strokeLinecap: 'round' }),
          h('path', { d: 'M38 123 V137 M118 122 V134', fill: 'none', stroke: '#ffd166', strokeWidth: '3', strokeLinecap: 'round' }),
          h('circle', { cx: '6', cy: '112', r: '3.2', fill: '#ffffff', opacity: '0.5' }),
          h('circle', { cx: '1', cy: '124', r: '2.2', fill: '#ffffff', opacity: '0.38' }),
          h('circle', { cx: '8', cy: '132', r: '2', fill: '#ffffff', opacity: '0.35' }),
          h(ThanksBigReindeer, { x: 222, y: 86, scale: 1 }),
          h(ThanksBigReindeer, { x: 316, y: 82, scale: 1.02 }),
        ),
      );
    }

    function ThanksSnowman() {
      return h('svg', { className: 'od-thanks-snowman', viewBox: '0 0 70 92', 'aria-hidden': true },
        h('ellipse', { cx: 35, cy: 82, rx: 22, ry: 8, fill: '#ffffff', opacity: '0.35' }),
        h('circle', { cx: 35, cy: 68, r: 18, fill: '#f7fdff' }),
        h('circle', { cx: 35, cy: 46, r: 13.5, fill: '#f7fdff' }),
        h('circle', { cx: 35, cy: 25, r: 10.5, fill: '#f7fdff' }),
        h('circle', { cx: 35, cy: 68, r: 14, fill: 'none', stroke: '#cfeafa', strokeWidth: '1.5', opacity: '0.7' }),
        h('path', { d: 'M22 47 Q10 41 4 31 M6 34 2 33 M6 34 5 29 M48 47 Q60 41 66 31 M64 34 68 33 M64 34 65 29', fill: 'none', stroke: '#7a4a25', strokeWidth: '1.8', strokeLinecap: 'round' }),
        h('path', { d: 'M24 35 Q35 41 46 35 L44 42 Q35 46 26 42 Z', fill: '#e63950' }),
        h('path', { d: 'M44 39 Q52 44 50 55 L44 54 Q45 46 41 43 Z', fill: '#e63950' }),
        h('circle', { cx: 31, cy: 23, r: '1.3', fill: '#24130c' }),
        h('circle', { cx: 39, cy: 23, r: '1.3', fill: '#24130c' }),
        h('path', { d: 'M35 25 42 28 35 29 Z', fill: '#ff8a3d' }),
        h('circle', { cx: 28, cy: 29, r: '1.5', fill: '#ff9aa0', opacity: '0.6' }),
        h('circle', { cx: 42, cy: 29, r: '1.5', fill: '#ff9aa0', opacity: '0.6' }),
        h('circle', { cx: 35, cy: 44, r: '1.7', fill: '#2a1a12' }),
        h('circle', { cx: 35, cy: 51, r: '1.7', fill: '#2a1a12' }),
        h('circle', { cx: 35, cy: 61, r: '1.7', fill: '#2a1a12' }),
        h('path', { d: 'M22 17 Q35 12 48 17 L46 20 Q35 16 24 20 Z', fill: '#2a1a12' }),
        h('rect', { x: '26.5', y: '3', width: '17', height: '14', rx: '1.5', fill: '#2a1a12' }),
        h('path', { d: 'M26 3 Q35 7 44 3', fill: 'none', stroke: '#ffd166', strokeWidth: '1.6', strokeLinecap: 'round' }),
      );
    }

    function ThanksSnowDrift({ side }) {
      return h('svg', {
        className: `od-thanks-snowbank od-thanks-snowbank-${side}`, viewBox: '0 0 280 140', 'aria-hidden': true,
      },
        h('path', { d: 'M8 124 C20 106 42 96 66 92 C74 62 104 42 140 46 C162 24 204 22 230 44 C256 44 276 64 272 92 C284 106 276 122 256 126 C234 138 204 132 184 122 C158 136 124 134 100 122 C74 136 34 138 8 124 Z', fill: '#e2f7ff' }),
        h('path', { d: 'M38 108 C64 86 96 78 126 84 C150 64 194 62 220 82 C242 86 254 100 246 112 C228 124 198 124 178 114 C154 126 122 124 102 114 C78 124 52 122 38 108 Z', fill: '#f7fdff', opacity: '0.9' }),
        h('path', { d: 'M18 120 C56 132 88 126 104 118 C130 130 166 130 190 118 C214 130 244 130 256 120 C232 136 202 132 184 124 C158 136 124 134 100 124 C74 136 38 138 18 120 Z', fill: '#9fd4ec', opacity: '0.6' }),
        h('circle', { cx: '72', cy: '76', r: '2.2', fill: '#ffffff', opacity: '0.8' }),
        h('circle', { cx: '118', cy: '58', r: '1.6', fill: '#ffffff', opacity: '0.7' }),
        h('circle', { cx: '166', cy: '70', r: '2', fill: '#ffffff', opacity: '0.75' }),
        h('circle', { cx: '214', cy: '88', r: '1.5', fill: '#ffffff', opacity: '0.7' }),
        h('circle', { cx: '232', cy: '112', r: '1.8', fill: '#ffffff', opacity: '0.65' }),
      );
    }

    function ThanksTree({ side }) {
      const tiers = [
        { d: 'M120 148 C98 166 78 192 54 226 C42 244 28 262 16 278 C50 284 78 272 94 256 C100 268 110 278 120 286 C130 278 140 268 146 256 C162 272 190 284 224 278 C212 262 198 244 186 226 C162 192 142 166 120 148 Z', fill: '#0d6b54' },
        { d: 'M120 110 C100 124 82 148 64 176 C54 190 42 206 34 220 C62 222 84 212 96 200 C102 210 112 218 120 226 C128 218 138 210 144 200 C156 212 178 222 206 220 C198 206 186 190 176 176 C158 148 140 124 120 110 Z', fill: '#117a5f' },
        { d: 'M120 72 C104 84 90 104 76 128 C68 140 60 152 54 164 C76 166 92 158 102 148 C106 156 114 162 120 170 C126 162 134 156 138 148 C148 158 164 166 186 164 C180 152 172 140 164 128 C150 104 136 84 120 72 Z', fill: '#158a6b' },
        { d: 'M120 38 C108 48 96 64 86 84 C80 94 74 104 70 112 C88 114 100 108 108 100 C112 106 116 110 120 116 C124 110 128 106 132 100 C140 108 152 114 170 112 C166 104 160 94 154 84 C144 64 132 48 120 38 Z', fill: '#1b9c78' },
      ];
      const snow = [
        'M120 150 C102 164 84 190 64 218', 'M120 150 C138 164 156 190 176 218',
        'M120 112 C104 124 88 146 72 170', 'M120 112 C136 124 152 146 168 170',
        'M120 74 C108 84 96 102 84 124', 'M120 74 C132 84 144 102 156 124',
        'M120 40 C111 48 102 62 92 80', 'M120 40 C129 48 138 62 148 80',
      ];
      const balls = [
        [68, 252, 8.5, '#ff5c6c'], [88, 262, 7.5, '#ffd166'], [108, 248, 8, '#5fe3d4'], [130, 262, 8.5, '#ff8bd8'], [152, 248, 8, '#ffd166'], [172, 260, 8, '#ff5c6c'],
        [82, 196, 7, '#ff8bd8'], [100, 206, 7.5, '#ffe08a'], [120, 194, 7.5, '#ff5c6c'], [140, 204, 7, '#5fe3d4'], [158, 194, 7, '#ffe08a'],
        [98, 146, 6.5, '#5fe3d4'], [120, 154, 6.5, '#ff5c6c'], [142, 145, 6.5, '#ffd166'],
        [112, 94, 5.5, '#ff8bd8'], [128, 90, 5.5, '#ffe08a'], [120, 72, 5, '#5fe3d4'],
      ];
      const dangling = [
        [24, 274, 288, 296, 8, '#ff5c6c'], [216, 274, 288, 296, 8, '#ffd166'],
        [38, 216, 228, 235, 6.5, '#5fe3d4'], [202, 216, 228, 235, 6.5, '#ff8bd8'],
        [58, 160, 172, 178, 5.5, '#ffd166'], [182, 160, 172, 178, 5.5, '#ff5c6c'],
      ];
      const lights = [
        [62, 240, '#ffe08a', 0], [86, 250, '#5fe3d4', 0.4], [104, 236, '#ff8bd8', 0.8], [136, 236, '#ffe08a', 0.2], [154, 250, '#ff5c6c', 0.6], [178, 240, '#5fe3d4', 1],
        [70, 196, '#ff8bd8', 0.3], [92, 184, '#ffe08a', 0.7], [112, 198, '#5fe3d4', 0.1], [128, 198, '#ff5c6c', 0.9], [148, 184, '#ffe08a', 0.5], [168, 196, '#ff8bd8', 0.2],
        [86, 146, '#5fe3d4', 0.6], [104, 134, '#ffe08a', 0.4], [136, 134, '#ff8bd8', 0.8], [154, 146, '#ffe08a', 0.1],
        [100, 100, '#ffe08a', 0.3], [120, 88, '#5fe3d4', 0.7], [140, 100, '#ff8bd8', 0.5],
      ];
      return h('svg', {
        className: `od-thanks-big-tree od-thanks-big-tree-${side}`, viewBox: '0 0 240 330', 'aria-hidden': true,
      },
        h('g', { className: 'od-thanks-tree-star' },
          h('circle', { cx: '120', cy: '24', r: '24', fill: '#ffe08a', opacity: '0.16' }),
          h('path', { d: 'M120 2 124.7 15.8 139.2 16.2 127.7 24.8 132 39 120 30.8 108 39 112.3 24.8 100.8 16.2 115.3 15.8 Z', fill: '#ffe08a', stroke: '#fff7d6', strokeWidth: '1.5', strokeLinejoin: 'round' }),
          h('circle', { cx: '120', cy: '24', r: '3', fill: '#fff7d6', opacity: '0.85' }),
        ),
        h('rect', { x: '112', y: '278', width: '16', height: '24', rx: '3', fill: '#6b3f2a' }),
        h('path', { d: 'M96 296 H144 L136 326 Q120 330 104 326 Z', fill: '#c9182f', stroke: '#ffd166', strokeWidth: '2', strokeLinejoin: 'round' }),
        h('path', { d: 'M94 293 Q120 286 146 293 L144 302 Q120 296 96 302 Z', fill: '#ffffff', opacity: '0.96' }),
        h('path', { d: 'M116 318 Q120 312 124 318', fill: 'none', stroke: '#ffd166', strokeWidth: '2', strokeLinecap: 'round' }),
        tiers.map((tier, index) => h('path', { key: `od-tree-tier-${side}-${index}`, d: tier.d, fill: tier.fill })),
        h('path', { d: 'M50 226 Q84 242 108 236 M190 226 Q156 242 132 236 M68 178 Q94 192 112 186 M172 178 Q146 192 128 186', fill: 'none', stroke: '#084c3d', strokeWidth: '2', strokeLinecap: 'round', opacity: '0.55' }),
        snow.map((d, index) => h('path', {
          key: `od-tree-snow-${side}-${index}`, d, fill: 'none', stroke: '#f4fdff', strokeWidth: index < 2 ? '5' : index < 4 ? '4.2' : '3.4', strokeLinecap: 'round', opacity: index % 2 === 0 ? '0.88' : '0.66',
        })),
        h('path', { d: 'M52 236 Q86 254 120 242 Q154 230 188 236', fill: 'none', stroke: '#ffd166', strokeWidth: '2.4', strokeDasharray: '0.5 6.5', strokeLinecap: 'round', opacity: '0.95' }),
        h('path', { d: 'M68 184 Q94 198 120 188 Q146 178 172 184', fill: 'none', stroke: '#ffd166', strokeWidth: '2.1', strokeDasharray: '0.5 6', strokeLinecap: 'round', opacity: '0.9' }),
        h('path', { d: 'M84 138 Q102 148 120 140 Q138 132 156 138', fill: 'none', stroke: '#ffd166', strokeWidth: '1.8', strokeDasharray: '0.5 5.5', strokeLinecap: 'round', opacity: '0.9' }),
        h('path', { d: 'M100 96 Q110 102 120 96 Q130 90 140 96', fill: 'none', stroke: '#ffd166', strokeWidth: '1.6', strokeDasharray: '0.5 5', strokeLinecap: 'round', opacity: '0.85' }),
        h('path', { d: 'M44 232 Q44 220 55 220 Q63 220 63 228', fill: 'none', stroke: '#ffffff', strokeWidth: '5', strokeLinecap: 'round' }),
        h('path', { d: 'M44 232 Q44 220 55 220 Q63 220 63 228', fill: 'none', stroke: '#e63950', strokeWidth: '5', strokeDasharray: '5 5', strokeLinecap: 'round' }),
        h('path', { d: 'M196 232 Q196 220 185 220 Q177 220 177 228', fill: 'none', stroke: '#ffffff', strokeWidth: '5', strokeLinecap: 'round' }),
        h('path', { d: 'M196 232 Q196 220 185 220 Q177 220 177 228', fill: 'none', stroke: '#e63950', strokeWidth: '5', strokeDasharray: '5 5', strokeLinecap: 'round' }),
        balls.map(([cx, cy, r, color], index) => h('g', {
          key: `od-tree-ball-${side}-${index}`, className: 'od-thanks-ball',
        },
          h('circle', { cx, cy, r, fill: color, stroke: 'rgba(60,20,10,.35)', strokeWidth: '1' }),
          h('circle', { cx: cx - r * 0.32, cy: cy - r * 0.32, r: r * 0.32, fill: '#ffffff', opacity: '0.55' }),
          h('circle', { cx, cy: cy - r - 1.2, r: '1.4', fill: '#ffd166' }),
        )),
        dangling.map(([x, y0, y1, cy, r, color], index) => h('g', {
          key: `od-tree-dangle-${side}-${index}`, className: 'od-thanks-ball',
        },
          h('line', { x1: x, y1: y0, x2: x, y2: y1, stroke: '#ffe08a', strokeWidth: '1.1' }),
          h('circle', { cx: x, cy, r, fill: color, stroke: 'rgba(60,20,10,.35)', strokeWidth: '1' }),
          h('circle', { cx: x - r * 0.32, cy: cy - r * 0.32, r: r * 0.32, fill: '#ffffff', opacity: '0.55' }),
          h('circle', { cx: x, cy: cy - r - 1.2, r: '1.3', fill: '#ffd166' }),
        )),
        lights.map(([cx, cy, color, delay], index) => h('g', {
          key: `od-tree-light-${side}-${index}`, className: 'od-thanks-bulb', style: { animationDelay: `${delay}s` },
        },
          h('circle', { cx, cy, r: '4', fill: color, opacity: '0.25' }),
          h('circle', { cx, cy, r: '1.8', fill: color }),
          h('circle', { cx: cx - 0.5, cy: cy - 0.5, r: '0.55', fill: '#ffffff', opacity: '0.8' }),
        )),
      );
    }

    function ThanksGifts({ className }) {
      return h('svg', { className, viewBox: '0 0 120 105', 'aria-hidden': true },
        h('defs', null,
          h('linearGradient', { id: 'od-gift-red', x1: '20', y1: '48', x2: '64', y2: '92', gradientUnits: 'userSpaceOnUse' }, h('stop', { stopColor: '#ff6b7a' }), h('stop', { offset: '1', stopColor: '#b31646' })),
          h('linearGradient', { id: 'od-gift-teal', x1: '58', y1: '62', x2: '90', y2: '92', gradientUnits: 'userSpaceOnUse' }, h('stop', { stopColor: '#4be3d0' }), h('stop', { offset: '1', stopColor: '#0f7a6b' })),
          h('linearGradient', { id: 'od-gift-violet', x1: '6', y1: '72', x2: '34', y2: '96', gradientUnits: 'userSpaceOnUse' }, h('stop', { stopColor: '#9b8cff' }), h('stop', { offset: '1', stopColor: '#5541c7' })),
        ),
        h('rect', { x: '56', y: '62', width: '34', height: '28', rx: '3', fill: 'url(#od-gift-teal)' }),
        h('rect', { x: '70', y: '62', width: '6', height: '28', fill: '#ffe08a' }),
        h('rect', { x: '56', y: '72', width: '34', height: '5.5', fill: '#ffe08a' }),
        h('path', { d: 'M73 62 Q65 53 60 58 Q64 65 73 64 Q82 65 86 58 Q81 53 73 62 Z', fill: '#ffe08a' }),
        h('rect', { x: '6', y: '72', width: '28', height: '22', rx: '2.6', fill: 'url(#od-gift-violet)' }),
        h('rect', { x: '17', y: '72', width: '5', height: '22', fill: '#ffd166' }),
        h('rect', { x: '6', y: '80', width: '28', height: '4.6', fill: '#ffd166' }),
        h('rect', { x: '20', y: '48', width: '44', height: '42', rx: '3.4', fill: 'url(#od-gift-red)' }),
        h('rect', { x: '39', y: '48', width: '6.5', height: '42', fill: '#ffe08a' }),
        h('rect', { x: '20', y: '64', width: '44', height: '6.5', fill: '#ffe08a' }),
        h('path', { d: 'M42 48 Q32 36 25 43 Q31 52 42 51 Q53 52 59 43 Q52 36 42 48 Z', fill: '#ffe08a' }),
        h('circle', { cx: '42', cy: '48', r: '4.4', fill: '#fff3c4' }),
        h('path', { d: 'M20 48 Q42 41 64 48', fill: 'none', stroke: '#ffffff', strokeWidth: '2.8', strokeLinecap: 'round', opacity: '0.55' }),
      );
    }

    const SNOW_EGG_STORAGE_KEY = 'omicsds.thanksSnowOn';
    const SNOW_ELAPSED_STORAGE_KEY = 'omicsds.thanksSnowElapsed';
    const ABOUT_EGG_CLICKED_KEY = 'omicsds.thanksEggClicked';
    function readAboutEggClicked() {
      try {
        return window.localStorage.getItem(ABOUT_EGG_CLICKED_KEY) === '1'
          || window.localStorage.getItem(SNOW_EGG_STORAGE_KEY) === '1';
      } catch {
        return false;
      }
    }
    function writeAboutEggClicked() {
      try {
        window.localStorage.setItem(ABOUT_EGG_CLICKED_KEY, '1');
      } catch {
        /* Best effort persistence; the hat still hides for the current session. */
      }
    }
    function readSnowEggOn() {
      try {
        return window.localStorage.getItem(SNOW_EGG_STORAGE_KEY) === '1';
      } catch {
        return false;
      }
    }
    function writeSnowEggOn(on) {
      try {
        if (on) {
          window.localStorage.setItem(SNOW_EGG_STORAGE_KEY, '1');
          window.localStorage.removeItem(SNOW_ELAPSED_STORAGE_KEY);
        } else {
          window.localStorage.removeItem(SNOW_EGG_STORAGE_KEY);
          window.localStorage.removeItem(SNOW_ELAPSED_STORAGE_KEY);
        }
      } catch {
        /* Storage may be unavailable; the in-memory switch state still works for this session. */
      }
    }
    function readSnowElapsed() {
      try {
        const value = Number(window.localStorage.getItem(SNOW_ELAPSED_STORAGE_KEY));
        return Number.isFinite(value) && value > 0 ? Math.min(86400, value) : 0;
      } catch {
        return 0;
      }
    }
    function writeSnowElapsed(seconds) {
      try {
        window.localStorage.setItem(SNOW_ELAPSED_STORAGE_KEY, String(Math.round(seconds * 10) / 10));
      } catch {
        /* Best effort persistence; snow still works without storage. */
      }
    }

    function SnowLayer({ paused = false }) {
      const canvasRef = React.useRef(null);
      const pausedRef = React.useRef(paused);
      pausedRef.current = paused;
      React.useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) return undefined;
        const root = canvas.closest('.od-root');
        if (!root) return undefined;
        if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return undefined;
        const ctx = canvas.getContext('2d');
        if (!ctx) return undefined;

        const CONTROL_SELECTOR = '.od-btn, .od-linkbtn, .od-chip, .od-tag, .od-tab, .od-mode-tab, .od-category, .od-libtab, .od-menutrigger, .od-iconbtn, .od-refreshbtn, .od-aboutbtn, .od-linkchip, .od-pendingwrites-btn, .od-morebtn, .od-input, .od-pickbtn, .od-edit-full, .od-closebtn, .od-species-chip';
        const TEXT_SELECTOR = '.od-title, .od-sub, .od-section-title, .od-row-title, .od-row-paper, .od-detail-title, .od-detail-status, .od-empty-title, .od-label, .od-eyebrow, .od-lead, .od-asset-title, .od-comp-name, .od-listhead, .od-filter-label, .od-muted, .od-hint, .od-type-name, .od-cell-size, .od-cell-species, .od-truncate, .od-ready-detail, .od-row-assets, .od-fact-k, .od-fact-v';
        const CARD_SELECTOR = '.od-dossier, .od-list, .od-empty, .od-notice, .od-download-pop, .od-menu-pop';
        const PANEL_SELECTOR = `${CARD_SELECTOR}, .od-tabpanel, .od-section, .od-editor-body, .od-asset, .od-comp, .od-block, .od-row, .od-group`;
        const ALL_SELECTOR = `${CONTROL_SELECTOR}, ${TEXT_SELECTOR}, ${PANEL_SELECTOR}`;
        const rand = (a, b) => a + Math.random() * (b - a);
        const hash = (n) => {
          const x = Math.sin(n * 12.9898 + 78.233) * 43758.5453;
          return x - Math.floor(x);
        };
        const states = new WeakMap();
        const fontSizes = new WeakMap();
        const snowflakes = [];
        let surfaces = [];
        let elapsed = readSnowElapsed();
        let cssW = 0;
        let cssH = 0;
        let dpr = 1;
        let raf = 0;
        let lastTime = 0;
        let lastPaint = 0;
        let lastScan = 0;
        let persistAt = 0;
        let scrollRaf = 0;
        let mutationScheduled = false;
        let settleTimer = 0;

        const sprite = document.createElement('canvas');
        sprite.width = 64;
        sprite.height = 64;
        const spriteCtx = sprite.getContext('2d');
        const spriteReady = Boolean(spriteCtx);
        if (spriteCtx) {
          const glow = spriteCtx.createRadialGradient(32, 32, 0, 32, 32, 32);
          glow.addColorStop(0, 'rgba(255, 255, 255, 1)');
          glow.addColorStop(0.42, 'rgba(255, 255, 255, 0.88)');
          glow.addColorStop(0.75, 'rgba(245, 251, 255, 0.32)');
          glow.addColorStop(1, 'rgba(235, 248, 255, 0)');
          spriteCtx.fillStyle = glow;
          spriteCtx.fillRect(0, 0, 64, 64);
        }

        const applySize = () => {
          const w = root.clientWidth;
          const hgt = root.clientHeight;
          if (!w || !hgt) {
            cssW = 0;
            cssH = 0;
            return false;
          }
          dpr = Math.min(1.5, window.devicePixelRatio || 1);
          cssW = w;
          cssH = hgt;
          const pw = Math.max(1, Math.round(w * dpr));
          const ph = Math.max(1, Math.round(hgt * dpr));
          if (canvas.width !== pw || canvas.height !== ph) {
            canvas.width = pw;
            canvas.height = ph;
          }
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          return true;
        };

        const spawnFlake = (f, fromTop) => {
          if (!cssW || !cssH) return;
          f.x = rand(-10, cssW + 10);
          f.y = fromTop ? rand(-30, -6) : rand(-20, cssH * 0.96);
          const big = Math.random() < 0.17;
          f.r = big ? rand(2.6, 4.8) : rand(0.75, 2.2);
          f.soft = big;
          f.vy = big ? rand(16, 30) : rand(26, 54);
          f.drift = rand(-7, 7);
          f.sway = rand(5, 17);
          f.swaySpeed = rand(0.6, 1.6);
          f.phase = rand(0, Math.PI * 2);
          f.alpha = big ? rand(0.42, 0.72) : rand(0.65, 0.96);
        };

        const ensureFlakes = () => {
          const target = Math.max(40, Math.min(100, Math.round((cssW * cssH) / 14000)));
          while (snowflakes.length < target) {
            const f = {};
            spawnFlake(f, false);
            snowflakes.push(f);
          }
          if (snowflakes.length > target) snowflakes.length = target;
        };

        const ensureState = (el, kind, rate, maxT, hitGain) => {
          let st = states.get(el);
          if (!st) {
            st = { kind, rate, maxT, hitGain, bonus: 0, seed: rand(1, 997) };
            states.set(el, st);
          }
          return st;
        };

        const scan = () => {
          if (!cssW || !cssH) return;
          const rootRect = root.getBoundingClientRect();
          const next = [];
          const nodes = root.querySelectorAll(ALL_SELECTOR);
          let count = 0;
          for (const el of nodes) {
            if (count > 520) break;
            if (el.closest('.od-snow-layer, .od-modal-backdrop, .od-toast')) continue;
            if (el.parentElement && el.parentElement.closest(CARD_SELECTOR)) continue;
            const isControl = el.matches(CONTROL_SELECTOR);
            const isText = !isControl && el.matches(TEXT_SELECTOR);
            const isPanel = !isControl && !isText && el.matches(PANEL_SELECTOR);
            const rect = el.getBoundingClientRect();
            if (rect.width < 8 || rect.height < 8) continue;
            if (rect.bottom < rootRect.top - 4 || rect.top > rootRect.bottom + 4 || rect.right < rootRect.left - 2 || rect.left > rootRect.right + 2) continue;
            if (isText) {
              if (el.closest(CONTROL_SELECTOR)) continue;
              if (!(el.textContent || '').trim()) continue;
              const st = ensureState(el, 'text', 1 / 68, 2.6, 0.003);
              let fontSize = fontSizes.get(el);
              if (!fontSize) {
                fontSize = parseFloat(window.getComputedStyle(el).fontSize) || 13;
                fontSizes.set(el, fontSize);
              }
              const range = document.createRange();
              range.selectNodeContents(el);
              const lines = Array.from(range.getClientRects()).filter((r) => r.width >= 10 && r.height >= 6 && r.height <= 60 && r.bottom > rootRect.top - 2 && r.top < rootRect.bottom + 2);
              const used = [];
              let lineIndex = 0;
              for (const r of lines) {
                if (lineIndex >= 3) break;
                const lx = r.left - rootRect.left;
                const ly = r.top - rootRect.top;
                if (lx + r.width < 2 || lx > cssW - 2) continue;
                if (used.some((u) => Math.abs(u.x - lx) < 5 && Math.abs(u.y - ly) < 5)) continue;
                used.push({ x: lx, y: ly });
                const drop = Math.max(0, Math.min(3, (r.height - fontSize) * 0.45));
                count += 1;
                next.push({ st, kind: 'text', x: lx, y: ly + drop, w: r.width, h: r.height, maxT: st.maxT, minCov: 0.35, maxCov: 0.98, inset: 0, seed: st.seed + lineIndex * 13.7 });
                lineIndex += 1;
              }
              continue;
            }
            const x = rect.left - rootRect.left;
            const y = rect.top - rootRect.top;
            if (isControl) {
              const narrow = rect.width < 46 || rect.height < 26;
              const st = ensureState(el, 'control', narrow ? 1 / 62 : 1 / 52, narrow ? 3.2 : 4.8, narrow ? 0.004 : 0.006);
              const inset = Math.min(8, Math.max(2, rect.height * 0.26));
              count += 1;
              next.push({ st, kind: 'control', x, y, w: rect.width, h: rect.height, maxT: st.maxT, minCov: 0.34, maxCov: 0.95, inset, seed: st.seed });
            } else if (isPanel) {
              const isRow = el.classList.contains('od-row');
              const isPop = el.matches('.od-download-pop, .od-menu-pop');
              const maxT = isRow ? 2.3 : (isPop ? 4.2 : (el.classList.contains('od-notice') ? 4.4 : 5.4));
              const st = ensureState(el, 'panel', isRow ? 1 / 105 : 1 / 72, maxT, isRow ? 0.0025 : 0.004);
              count += 1;
              next.push({ st, kind: 'panel', x, y, w: rect.width, h: rect.height, maxT, minCov: isRow ? 0.2 : 0.16, maxCov: isRow ? 0.72 : 0.9, inset: isRow ? 10 : 8, seed: st.seed });
            }
          }
          next.sort((a, b) => a.y - b.y || a.x - b.x);
          surfaces = next;
        };

        const drawCap = (s) => {
          const amount = Math.min(1, elapsed * s.st.rate + s.st.bonus);
          if (amount <= 0.012) return;
          const ease = 1 - Math.pow(1 - amount, 1.35);
          const thick = s.maxT * ease;
          if (thick < 0.45) return;
          const cover = s.minCov + (s.maxCov - s.minCov) * (1 - Math.pow(1 - amount, 1.25));
          const avail = Math.max(0, s.w - s.inset * 2);
          const capW = avail * cover;
          if (capW < 6) return;
          const room = Math.max(0, avail - capW);
          const x1 = s.x + s.inset + Math.min(room, Math.max(0, room / 2 + (hash(s.seed + 19.7) - 0.5) * avail * 0.24));
          const y = s.y;
          const seed = s.seed;
          const lobes = Math.max(2, Math.min(7, Math.round(capW / 26)));
          const minH = s.kind === 'text' ? 0.35 : 0.52;
          ctx.beginPath();
          ctx.moveTo(x1, y + thick * 0.34);
          for (let i = 0; i < lobes; i += 1) {
            const a = x1 + (capW * i) / lobes;
            const b = x1 + (capW * (i + 1)) / lobes;
            const mid = (a + b) / 2;
            const h = thick * (minH + (1.04 - minH) * hash(seed + i * 7.31));
            ctx.quadraticCurveTo(mid, y - h * 1.12, b, y - thick * 0.2);
          }
          const drips = 3 + Math.min(5, Math.floor(capW / 42));
          for (let i = drips; i >= 0; i -= 1) {
            const bx = x1 + (capW * i) / drips;
            const by = y + thick * (0.38 + 0.25 * hash(seed + i * 5.17 + 2));
            ctx.lineTo(bx, by);
          }
          ctx.quadraticCurveTo(x1 - thick * 0.35, y + thick * 0.4, x1, y + thick * 0.34);
          ctx.closePath();
          const grad = ctx.createLinearGradient(0, y - thick * 1.1, 0, y + thick * 0.7);
          grad.addColorStop(0, 'rgba(255, 255, 255, 0.97)');
          grad.addColorStop(0.58, 'rgba(246, 252, 255, 0.95)');
          grad.addColorStop(1, 'rgba(196, 227, 250, 0.9)');
          ctx.fillStyle = grad;
          ctx.fill();
          if (s.kind === 'text') {
            ctx.strokeStyle = 'rgba(120, 166, 205, 0.25)';
            ctx.lineWidth = 0.5;
            ctx.stroke();
          }
        };

        const drawFlake = (f) => {
          if (f.soft && spriteReady) {
            const size = f.r * 4.4;
            ctx.globalAlpha = f.alpha;
            ctx.drawImage(sprite, f.x - size / 2, f.y - size / 2, size, size);
            ctx.globalAlpha = 1;
          } else {
            ctx.globalAlpha = f.alpha;
            ctx.fillStyle = '#f8fdff';
            ctx.beginPath();
            ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
            ctx.fill();
            ctx.globalAlpha = 1;
          }
        };

        const frame = (now) => {
          raf = window.requestAnimationFrame(frame);
          if (pausedRef.current || document.visibilityState === 'hidden') {
            lastTime = now;
            return;
          }
          if (!cssW || !cssH || !canvas.isConnected) {
            lastTime = now;
            return;
          }
          if (now - lastPaint < 32) return;
          let dt = (now - lastTime) / 1000;
          lastTime = now;
          lastPaint = now;
          if (!Number.isFinite(dt) || dt < 0) dt = 0;
          dt = Math.min(0.05, dt);
          if (!lastScan || now - lastScan > 1500) {
            scan();
            lastScan = now;
          }
          for (const f of snowflakes) {
            const prevY = f.y;
            f.phase += dt * f.swaySpeed;
            f.x += (f.drift + Math.sin(f.phase) * f.sway) * dt;
            f.y += f.vy * dt;
            if (f.x < -18) f.x = cssW + 18;
            else if (f.x > cssW + 18) f.x = -18;
            let hit = null;
            for (let i = 0; i < surfaces.length; i += 1) {
              const s = surfaces[i];
              if (s.y < prevY - 1.5) continue;
              if (s.y > f.y) break;
              if (f.x < s.x + s.inset || f.x > s.x + s.w - s.inset) continue;
              hit = s;
              break;
            }
            if (hit) {
              hit.st.bonus = Math.min(0.35, hit.st.bonus + hit.st.hitGain);
              spawnFlake(f, true);
            } else if (f.y > cssH + 12) {
              spawnFlake(f, true);
            }
          }
          elapsed += dt;
          if (now - persistAt > 900) {
            persistAt = now;
            writeSnowElapsed(elapsed);
          }
          ctx.clearRect(0, 0, cssW, cssH);
          for (let i = 0; i < surfaces.length; i += 1) drawCap(surfaces[i]);
          for (let i = 0; i < snowflakes.length; i += 1) drawFlake(snowflakes[i]);
        };

        const refresh = () => {
          if (!applySize()) return;
          ensureFlakes();
          if (pausedRef.current) {
            surfaces = [];
            lastScan = 0;
            return;
          }
          scan();
          lastScan = performance.now();
        };
        refresh();
        let resizeObserver = null;
        if (typeof ResizeObserver !== 'undefined') {
          resizeObserver = new ResizeObserver(() => {
            if (applySize()) {
              ensureFlakes();
              if (pausedRef.current) {
                surfaces = [];
                lastScan = 0;
                return;
              }
              scan();
              lastScan = performance.now();
            }
          });
          resizeObserver.observe(root);
        }
        const onScroll = () => {
          if (pausedRef.current || scrollRaf) return;
          scrollRaf = window.requestAnimationFrame(() => {
            scrollRaf = 0;
            if (pausedRef.current) return;
            scan();
            lastScan = performance.now();
          });
        };
        root.addEventListener('scroll', onScroll, true);
        window.addEventListener('resize', refresh);
        let mutationObserver = null;
        if (typeof MutationObserver !== 'undefined') {
          const scanAfterChange = () => {
            if (pausedRef.current) return;
            scan();
            lastScan = performance.now();
            if (settleTimer) window.clearTimeout(settleTimer);
            settleTimer = window.setTimeout(() => {
              settleTimer = 0;
              if (pausedRef.current) return;
              scan();
              lastScan = performance.now();
            }, 240);
          };
          mutationObserver = new MutationObserver(() => {
            if (pausedRef.current || mutationScheduled) return;
            mutationScheduled = true;
            window.requestAnimationFrame(() => {
              mutationScheduled = false;
              if (pausedRef.current) return;
              scanAfterChange();
            });
          });
          mutationObserver.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'hidden', 'open', 'aria-expanded', 'aria-selected'] });
        }
        raf = window.requestAnimationFrame(frame);
        return () => {
          if (readSnowEggOn()) writeSnowElapsed(elapsed);
          window.cancelAnimationFrame(raf);
          if (scrollRaf) window.cancelAnimationFrame(scrollRaf);
          if (settleTimer) window.clearTimeout(settleTimer);
          root.removeEventListener('scroll', onScroll, true);
          window.removeEventListener('resize', refresh);
          if (resizeObserver) resizeObserver.disconnect();
          if (mutationObserver) mutationObserver.disconnect();
        };
      }, []);
      return h('div', { className: `od-snow-layer${paused ? ' od-snow-paused' : ''}`, 'aria-hidden': true },
        h('canvas', { ref: canvasRef, className: 'od-snow-canvas' }));
    }

    function ThanksButtonSnow() {
      return h('svg', { className: 'od-thanks-btn-snow', viewBox: '0 0 200 22', preserveAspectRatio: 'none', 'aria-hidden': true },
        h('path', { d: 'M4 15 C3 9 12 6 22 8 C28 3 42 2 50 6 C58 2 72 2 80 6 C88 2 102 2 110 7 C118 3 132 3 140 7 C148 3 162 3 170 7 C178 4 191 5 195 10 C198 13 195 17 188 17 L180 17 C176 21 168 22 164 18 L150 18 C144 22 134 22 130 18 L116 18 C110 22 100 22 96 18 L82 18 C76 22 66 22 62 18 L48 18 C42 22 32 22 28 18 L15 18 C8 18 4 18 4 15 Z', fill: '#ffffff', opacity: '0.97' }),
        h('path', { d: 'M8 13 C16 10 30 11 42 13 C56 9 72 9 86 12 C102 9 120 9 136 12 C152 9 170 9 188 12', fill: 'none', stroke: '#cde9ff', strokeWidth: '2.2', strokeLinecap: 'round', opacity: '0.85' }),
        h('path', { d: 'M24 10 C28 7 36 7 40 9 M104 9 C110 6 120 6 126 9', fill: 'none', stroke: '#ffffff', strokeWidth: '1.6', strokeLinecap: 'round', opacity: '0.9' }),
        h('circle', { cx: '144', cy: '14.5', r: '1.1', fill: '#eaf7ff', opacity: '0.9' }),
        h('circle', { cx: '72', cy: '15', r: '0.9', fill: '#eaf7ff', opacity: '0.9' }),
      );
    }

    function ThanksDecor() {
      const flakes = [[-4, 6, 8.4, -1.2, 0.9, 0], [1, 13, 11.2, -7.4, 0.55, 1], [5, 4, 6.8, -2.6, 0.8, 0], [9, 9, 9.4, -5.3, 0.85, 0], [13, 3, 5.8, -4.1, 0.7, 0], [17, 16, 12.5, -9.8, 0.5, 1], [21, 7, 8.6, -3.2, 0.85, 0], [25, 11, 10.2, -8.1, 0.8, 1], [29, 4.5, 7.0, -5.9, 0.8, 0], [33, 8, 9.0, -0.8, 0.85, 0], [37, 14, 11.8, -6.2, 0.55, 1], [41, 5.5, 7.6, -2.2, 0.85, 0], [45, 10, 9.8, -7.7, 0.75, 0], [49, 3.5, 6.2, -3.5, 0.7, 0], [53, 12, 10.8, -9.1, 0.55, 1], [57, 6, 8.0, -0.5, 0.9, 0], [61, 8.5, 9.2, -4.8, 0.8, 0], [65, 15, 12.2, -10.4, 0.5, 1], [69, 4, 6.6, -1.8, 0.75, 0], [73, 9.5, 9.6, -6.6, 0.82, 0], [77, 5, 7.4, -3.9, 0.8, 0], [81, 13, 11.4, -8.8, 0.55, 1], [85, 6.5, 8.2, -5.1, 0.85, 0], [89, 3.2, 5.6, -2.4, 0.7, 0], [93, 10.5, 10.0, -7.2, 0.8, 1], [97, 4.8, 7.2, -4.4, 0.8, 0], [101, 8, 9.0, -0.9, 0.8, 0], [106, 12.5, 11.0, -6.9, 0.5, 1], [8, 7, 8.8, -5.7, 0.75, 0], [19, 2.8, 6.0, -1.4, 0.65, 0], [31, 10, 9.8, -4.0, 0.7, 0], [43, 6, 7.8, -6.1, 0.85, 0], [55, 16, 12.8, -10.9, 0.42, 1], [67, 5.5, 7.6, -0.6, 0.8, 0], [79, 9, 9.2, -8.3, 0.85, 0], [91, 7.5, 8.8, -2.9, 0.8, 0], [103, 14, 11.6, -5.4, 0.5, 1], [6, 4, 6.4, -4.7, 0.75, 0], [48, 11.5, 10.5, -9.5, 0.65, 1], [72, 3.6, 6.3, -3.0, 0.7, 0], [13, 15.5, 12.4, -11.2, 0.44, 1], [34, 5.8, 7.9, -6.8, 0.82, 0], [86, 13.5, 11.5, -4.6, 0.52, 1], [100, 4.2, 6.9, -2.0, 0.8, 0], [16, 9.8, 9.7, -7.0, 0.78, 1]];
      return h('div', { className: 'od-thanks-decor', 'aria-hidden': true },
        h(ThanksBackdrop),
        h('div', { className: 'od-thanks-santa-clip' }, h(ThanksSantaScene)),
        h(ThanksGarland),
        h(ThanksTree, { side: 'l' }),
        h(ThanksTree, { side: 'r' }),
        h(ThanksSnowDrift, { side: 'l' }),
        h(ThanksSnowDrift, { side: 'r' }),
        h(ThanksGifts, { className: 'od-thanks-gifts od-thanks-gifts-r' }),
        h(ThanksGifts, { className: 'od-thanks-gifts od-thanks-gifts-l' }),
        h(ThanksSnowman),
        flakes.map(([left, size, dur, delay, opacity, soft], index) => h('span', {
          key: `od-thanks-snow-${index}`, className: 'od-thanks-snow',
          style: { left: `${left}%`, width: `${size}px`, height: `${size}px`, animationDuration: `${dur}s`, animationDelay: `${delay}s`, opacity, filter: soft ? 'blur(1.5px)' : undefined },
        })),
      );
    }

    function AboutMark() {
      return h('svg', {
        className: 'od-about-mark', viewBox: '0 0 64 64', width: 48, height: 48, 'aria-hidden': true,
      },
        h('defs', null,
          h('linearGradient', { id: 'od-about-bg', x1: '8', y1: '6', x2: '56', y2: '58', gradientUnits: 'userSpaceOnUse' },
            h('stop', { stopColor: '#2C9098' }),
            h('stop', { offset: '1', stopColor: '#155A64' }),
          ),
          h('radialGradient', { id: 'od-about-glow', cx: '0', cy: '0', r: '1', gradientUnits: 'userSpaceOnUse', gradientTransform: 'translate(17 10) rotate(47) scale(42)' },
            h('stop', { stopColor: '#FFFFFF', stopOpacity: '.24' }),
            h('stop', { offset: '1', stopColor: '#FFFFFF', stopOpacity: '0' }),
          ),
          h('linearGradient', { id: 'od-about-db', x1: '16', y1: '14', x2: '38', y2: '40', gradientUnits: 'userSpaceOnUse' },
            h('stop', { stopColor: '#FFFFFF' }),
            h('stop', { offset: '1', stopColor: '#D8ECEA' }),
          ),
          h('linearGradient', { id: 'od-about-lens', x1: '35', y1: '33', x2: '52', y2: '54', gradientUnits: 'userSpaceOnUse' },
            h('stop', { stopColor: '#FFE38F' }),
            h('stop', { offset: '1', stopColor: '#F2B43A' }),
          ),
        ),
        h('rect', { x: 3, y: 3, width: 58, height: 58, rx: 15, fill: 'url(#od-about-bg)' }),
        h('rect', { x: 3, y: 3, width: 58, height: 58, rx: 15, fill: 'url(#od-about-glow)' }),
        h('rect', { x: 3.75, y: 3.75, width: 56.5, height: 56.5, rx: 14.25, fill: 'none', stroke: '#FFFFFF', strokeOpacity: '.14', strokeWidth: 1.5 }),
        h('ellipse', { cx: 25.5, cy: 18.5, rx: 12.5, ry: 4.8, fill: 'url(#od-about-db)' }),
        h('path', { d: 'M13 18.5v10.8c0 2.4 5.6 4.4 12.5 4.4s12.5-2 12.5-4.4V18.5', fill: '#F7FBFA', fillOpacity: '.10', stroke: 'url(#od-about-db)', strokeWidth: 2.6, strokeLinejoin: 'round' }),
        h('path', { d: 'M13 23.6c0 2.2 5.6 4 12.5 4s12.5-1.8 12.5-4', fill: 'none', stroke: '#F7FBFA', strokeOpacity: '.55', strokeWidth: 1.5, strokeLinecap: 'round' }),
        h('path', { d: 'M13 29.2c0 2 5.2 3.7 11.8 3.9', fill: 'none', stroke: '#F7FBFA', strokeOpacity: '.35', strokeWidth: 1.4, strokeLinecap: 'round' }),
        h('circle', { cx: 43.5, cy: 42.8, r: 8.7, fill: 'none', stroke: 'url(#od-about-lens)', strokeWidth: 3.8 }),
        h('circle', { cx: 43.5, cy: 42.8, r: 8.7, fill: 'none', stroke: '#FFF2C8', strokeOpacity: '.5', strokeWidth: 1 }),
        h('path', { d: 'M50 49.5 56 55.5', stroke: 'url(#od-about-lens)', strokeWidth: 4.6, strokeLinecap: 'round' }),
        h('circle', { cx: 40.7, cy: 39.7, r: 1.25, fill: '#FFF8E3', fillOpacity: '.9' }),
      );
    }

    function aboutVersionLabel(info) {
      const loading = info?.status === 'loading';
      const data = info?.status === 'ready' ? info.data : null;
      const version = loading ? '…' : (data?.plugin_version ? String(data.plugin_version) : '—');
      return `Version ${version}`;
    }

    const TIP_PRESET_AMOUNTS = [1, 5, 10, 20];
    // 赞赏二维码作为本地 data URL 内嵌，打开赞赏页时不发起任何网络请求。
    const TIP_QR_IMAGES = {
      wechat: 'data:image/png;base64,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',
      alipay: {
        1: 'data:image/jpeg;base64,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',
        5: 'data:image/jpeg;base64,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',
        10: 'data:image/jpeg;base64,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',
        20: 'data:image/jpeg;base64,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',
        general: 'data:image/jpeg;base64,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',
      },
    };

    function tipQrSelection(platform, amount) {
      if (platform === 'wechat') {
        return { key: 'wechat', src: TIP_QR_IMAGES.wechat };
      }
      const preset = TIP_PRESET_AMOUNTS.find((item) => item === Number(amount));
      if (preset !== undefined) {
        return { key: String(preset), src: TIP_QR_IMAGES.alipay[preset] };
      }
      return { key: 'general', src: TIP_QR_IMAGES.alipay.general };
    }

    function DownloadFileList({ libraryId, datasetId, componentId, fileCount = 0 }) {
      const [rows, setRows] = React.useState([]);
      const [total, setTotal] = React.useState(Number(fileCount) || 0);
      const [hasMore, setHasMore] = React.useState(false);
      const [loading, setLoading] = React.useState(false);
      const [error, setError] = React.useState('');
      const pageSize = 100;
      const loadPage = async (offset, append) => {
        if (loading) return;
        setLoading(true);
        setError('');
        try {
          const data = await api('/dataset/downloads', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              library_id: libraryId, dataset_id: datasetId, component_id: componentId, offset, limit: pageSize,
            }),
          });
          setTotal(Number(data.total) || 0);
          setHasMore(!!data.has_more);
          setRows((prev) => (append ? prev.concat(data.rows || []) : (data.rows || [])));
        } catch (err) {
          setError(err?.message || String(err));
        } finally {
          setLoading(false);
        }
      };
      const onToggle = (ev) => {
        if (ev.currentTarget.open && !rows.length && !loading && !error) loadPage(0, false);
      };
      return h('details', { className: 'od-more', onToggle },
        h('summary', null, `查看文件清单${total > 0 ? `（${total} 个）` : ''}`),
        error ? h('div', { className: 'od-jobnote od-jobnote-error' },
          `文件清单读取失败：${error}`,
          h('button', { type: 'button', className: 'od-linkbtn', onClick: () => loadPage(rows.length, rows.length > 0) }, '重试'),
        ) : null,
        rows.length ? h('ul', { className: 'od-pathlist' },
          rows.map((row, idx) => h('li', { key: `${row.path}-${idx}`, className: 'od-pathitem' },
            h('code', { className: 'od-code' }, row.path),
            row.size_bytes !== null && row.size_bytes !== undefined ? h('span', { className: 'od-muted' }, formatAmount(row.size_bytes)) : null,
            row.sha256 ? h('span', { className: 'od-muted' }, 'SHA-256') : null,
          )),
        ) : null,
        loading ? h('div', { className: 'od-muted od-download-loading' }, '正在读取文件清单…') : null,
        hasMore && !loading ? h('button', {
          type: 'button', className: 'od-linkbtn od-morebtn',
          onClick: () => loadPage(rows.length, true),
        }, `加载更多（已显示 ${rows.length} / ${total}）`) : null,
      );
    }

    function TrashIcon() {
      return h('svg', {
        className: 'od-btnicon', viewBox: '0 0 24 24', width: 15, height: 15, 'aria-hidden': true, fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round',
      },
        h('path', { d: 'M4 7h16' }),
        h('path', { d: 'M9 7V4h6v3' }),
        h('path', { d: 'M6.5 7 7.5 20h9l1-13' }),
        h('path', { d: 'M10 11v5' }),
        h('path', { d: 'M14 11v5' }),
      );
    }

    function Fact({ label, children }) {
      return h('div', { className: 'od-fact' },
        h('dt', { className: 'od-fact-k' }, label),
        h('dd', { className: 'od-fact-v' }, children === '' || children === null || children === undefined ? '—' : children),
      );
    }

    function BackIcon() {
      return h('svg', {
        className: 'od-backicon', viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': true,
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.45, strokeLinecap: 'round', strokeLinejoin: 'round',
      }, h('path', { d: 'M9.5 3.5 5 8l4.5 4.5' }), h('path', { d: 'M5.5 8h8' }));
    }

    function BackButton({ onClick, disabled = false, children, buttonRef = null }) {
      return h('button', { type: 'button', ref: buttonRef, className: 'od-linkbtn od-back', onClick, disabled },
        h(BackIcon), h('span', null, children));
    }

    function MenuChevronIcon() {
      return h('svg', {
        className: 'od-menu-chev', viewBox: '0 0 16 16', width: 12, height: 12, 'aria-hidden': true,
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.45, strokeLinecap: 'round', strokeLinejoin: 'round',
      }, h('path', { d: 'M4 6.25 8 10.25 12 6.25' }));
    }

    function SelectMenu({ value, options, onChange, ariaLabel, className = '', block = false, align = 'left', disabled = false }) {
      const opts = (options || []).map((opt) => (
        typeof opt === 'string' || typeof opt === 'number' ? { value: String(opt), label: String(opt) } : opt
      ));
      const [open, setOpen] = React.useState(false);
      const selectedIndex = Math.max(0, opts.findIndex((opt) => opt.value === value));
      const [activeIndex, setActiveIndex] = React.useState(selectedIndex);
      const rootRef = React.useRef(null);
      const triggerRef = React.useRef(null);
      const optionRefs = React.useRef([]);
      const current = opts[selectedIndex] || { value, label: value || '' };
      const close = React.useCallback((restoreFocus = false) => {
        setOpen(false);
        if (restoreFocus && triggerRef.current) triggerRef.current.focus();
      }, []);
      const openMenu = () => {
        if (disabled || !opts.length) return;
        const idx = Math.max(0, opts.findIndex((opt) => opt.value === value));
        setActiveIndex(idx);
        setOpen(true);
      };
      React.useEffect(() => {
        if (!open) return undefined;
        const onDown = (e) => {
          if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false);
        };
        document.addEventListener('mousedown', onDown);
        return () => document.removeEventListener('mousedown', onDown);
      }, [open]);
      React.useEffect(() => {
        if (!open) return;
        const el = optionRefs.current[activeIndex];
        if (el && typeof el.focus === 'function') el.focus({ preventScroll: true });
      }, [open, activeIndex]);
      React.useEffect(() => {
        if (disabled && open) setOpen(false);
      }, [disabled, open]);
      const choose = (opt) => {
        setOpen(false);
        if (triggerRef.current) triggerRef.current.focus();
        if (opt && opt.value !== value) onChange(opt.value, opt);
      };
      const onTriggerKey = (e) => {
        if (disabled) return;
        if (e.key === 'Escape' && open) {
          e.preventDefault();
          e.stopPropagation();
          close(true);
          return;
        }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          if (open) close();
          else openMenu();
        }
      };
      const onOptionKey = (e, idx) => {
        if (!opts.length) return;
        if (e.key === 'ArrowDown') { e.preventDefault(); setActiveIndex((idx + 1) % opts.length); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); setActiveIndex((idx - 1 + opts.length) % opts.length); }
        else if (e.key === 'Home') { e.preventDefault(); setActiveIndex(0); }
        else if (e.key === 'End') { e.preventDefault(); setActiveIndex(opts.length - 1); }
        else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose(opts[idx]); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); }
        else if (e.key === 'Tab') { setOpen(false); }
        else if (e.key.length === 1 && e.key.trim()) {
          const lower = e.key.toLowerCase();
          let next = opts.findIndex((opt, i) => i > idx && String(opt.label).toLowerCase().startsWith(lower));
          if (next < 0) next = opts.findIndex((opt) => String(opt.label).toLowerCase().startsWith(lower));
          if (next >= 0) { e.preventDefault(); setActiveIndex(next); }
        }
      };
      return h('div', {
        className: `od-menu${block ? ' od-menu-block' : ''}${open ? ' od-menu-open' : ''}${className ? ` ${className}` : ''}`,
        ref: rootRef,
      },
        h('button', {
          type: 'button', ref: triggerRef, className: `od-menutrigger${block ? ' od-menutrigger-block' : ''}`,
          disabled, 'aria-haspopup': 'listbox', 'aria-expanded': open ? 'true' : 'false', 'aria-label': ariaLabel,
          onClick: () => (open ? close() : openMenu()), onKeyDown: onTriggerKey,
        },
          h('span', { className: 'od-menu-value' }, current.label || '\u00a0'),
          h(MenuChevronIcon),
        ),
        open ? h('div', {
          className: `od-menu-pop${align === 'right' ? ' od-menu-pop-right' : ''}`, role: 'listbox', 'aria-label': ariaLabel,
        }, opts.map((opt, idx) => h('button', {
          key: `${opt.value}-${idx}`, ref: (el) => { optionRefs.current[idx] = el; }, type: 'button',
          role: 'option', 'aria-selected': opt.value === value, tabIndex: idx === activeIndex ? 0 : -1,
          className: `od-menu-option${opt.value === value ? ' od-menu-option-on' : ''}${idx === activeIndex ? ' od-menu-option-active' : ''}`,
          onClick: () => choose(opt), onMouseEnter: () => setActiveIndex(idx),
          onKeyDown: (e) => onOptionKey(e, idx),
        },
          h('span', { className: 'od-menu-option-label' }, opt.label),
          opt.value === value && !opt.hideCheck ? h(CheckIcon) : null,
        ))) : null,
      );
    }

    function Links({ urls }) {
      const entries = sourceLinkEntries(urls);
      if (!entries.length) return null;
      return h('div', { className: 'od-links' }, entries.map((entry) => h('a', {
        key: entry.key, className: 'od-linkchip', href: entry.url, target: '_blank', rel: 'noreferrer noopener', title: entry.url,
      }, entry.label)));
    }

    function AssetCard({ asset: a, onOpenDataset }) {
      const status = ASSET_STATUS[a.status] || { label: a.status || '未标记', tone: 'idle' };
      const desc = compact(a.description);
      const preview = desc.length > 100 ? desc.slice(0, 98).trimEnd() + '…' : desc;
      const size = formatSize(a.size_gib);
      return h('details', { className: 'od-asset' },
        h('summary', { className: 'od-asset-sum' },
          h('span', { className: 'od-chev', 'aria-hidden': true }, '›'),
          h('span', { className: 'od-asset-main' },
            h('span', { className: 'od-asset-title' }, a.title || a.asset_id),
            h('span', { className: 'od-asset-sub' },
              h('span', { className: 'od-mono' }, a.asset_id),
              a.asset_type ? ` · ${a.asset_type}` : '',
              preview ? ` · ${preview}` : '',
            ),
          ),
          h('span', { className: 'od-asset-side' },
            h(StatusLine, { tone: status.tone }, status.label),
            size ? h('span', { className: 'od-muted' }, size) : null,
          ),
        ),
        h('div', { className: 'od-asset-body' },
          desc ? h('p', { className: 'od-lead' }, desc) : null,
          h('dl', { className: 'od-facts' },
            h(Fact, { label: '来源数据集' }, (a.derived_from || []).length
              ? h('span', { className: 'od-linkrow' }, a.derived_from.map((id) => h('button', {
                  key: id, type: 'button', className: 'od-linkbtn', onClick: () => onOpenDataset(id),
                }, id)))
              : '—'),
            h(Fact, { label: '项目' }, compact(a.project)),
            h(Fact, { label: 'Run' }, compact(a.run)),
            h(Fact, { label: '格式' }, compact(a.format)),
            h(Fact, { label: '大小' }, size),
            h(Fact, { label: '位置' }, h('code', { className: 'od-code' }, a.location || '—')),
          ),
          compact(a.reuse_notes) ? h('div', { className: 'od-block' },
            h('div', { className: 'od-label' }, '复用说明'),
            h('p', { className: 'od-longtext' }, compact(a.reuse_notes)),
          ) : null,
        ),
      );
    }

    function useDialogFocus(active, dialogRef) {
      React.useEffect(() => {
        if (!active || typeof document === 'undefined') return undefined;
        const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const focusable = () => {
          const root = dialogRef.current;
          if (!root) return [];
          return Array.from(root.querySelectorAll(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          )).filter((el) => !el.hasAttribute('aria-hidden')
            && (el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0));
        };
        const timer = setTimeout(() => {
          const root = dialogRef.current;
          if (!root) return;
          const preferred = root.querySelector('[data-autofocus="true"]') || focusable()[0];
          if (preferred && typeof preferred.focus === 'function') preferred.focus({ preventScroll: true });
        }, 0);
        const onKeyDown = (e) => {
          if (e.key !== 'Tab') return;
          const items = focusable();
          if (!items.length) {
            e.preventDefault();
            return;
          }
          const root = dialogRef.current;
          const activeElement = document.activeElement;
          const first = items[0];
          const last = items[items.length - 1];
          if (!root?.contains(activeElement)) {
            e.preventDefault();
            first.focus({ preventScroll: true });
          } else if (e.shiftKey && activeElement === first) {
            e.preventDefault();
            last.focus({ preventScroll: true });
          } else if (!e.shiftKey && activeElement === last) {
            e.preventDefault();
            first.focus({ preventScroll: true });
          }
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => {
          clearTimeout(timer);
          document.removeEventListener('keydown', onKeyDown, true);
          if (previous && previous.isConnected && typeof previous.focus === 'function') {
            try { previous.focus({ preventScroll: true }); } catch { /* best effort */ }
          }
        };
      }, [active, dialogRef]);
    }

    function DatasetDetail({
      dataset: d, onBack, duplicates, onOpenDataset, onEdit, onOpenFolder,
      downloadJobs, catalogGeneratedAt, onDownload, onDownloadAll, onRetryDownload,
      onDeleteDataset, onDeleteContent,
      section = 'overview', onSectionChange = null,
    }) {
      const setSection = (key) => {
        if (typeof onSectionChange === 'function') onSectionChange(key);
      };
      const [batchPrompt, setBatchPrompt] = React.useState(null);
      const [pendingDownload, setPendingDownload] = React.useState(null);
      const pendingDownloadRef = React.useRef(null);
      const [deletePreviewKey, setDeletePreviewKey] = React.useState(null);
      const batchDialogRef = React.useRef(null);
      useDialogFocus(Boolean(batchPrompt), batchDialogRef);
      React.useEffect(() => {
        if (!batchPrompt) return undefined;
        const onKey = (e) => { if (e.key === 'Escape') setBatchPrompt(null); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, [batchPrompt]);
      const lib = { name: d.library_name || d.library_id || '' };
      const readiness = readinessOf(d);
      const intro = introOf(d);
      const titleInfo = titleParts(d);
      const typeName = datasetTypeOf(d);
      const comps = d.components || [];
      const versions = d.versions || [];
      const assets = d.derived_assets || [];
      const issues = missingInfo(d);
      const study = d.study || {};
      const dups = (duplicates || []).filter((g) => (g.dataset_ids || []).includes(d.dataset_id));
      const online = !!d.library_online;
      const size = formatSize(d.size_gib);
      const tabs = [
        ['overview', '概览', null],
        ['components', '内容', comps.length],
        ['versions', '版本', versions.length],
        ['assets', '可复用资产', assets.length],
      ];
      const authors = compact(study.authors || study.first_author);
      const tags = d.tags || [];
      const visibleTags = tags.slice(0, 8);
      const hiddenTags = tags.slice(8);
      const nowMs = Date.now();
      // A done job means "waiting for the catalog refresh". Failed/pending
      // refreshes stay visible until the catalog catches up (or the job is
      // removed); legacy records keep the short compatibility window.
      const jobOf = (c) => jobForComponentAt(
        downloadJobs || [], d.library_id, d.dataset_id, c.component_id, catalogGeneratedAt, nowMs,
      );
      const downloadable = comps.filter((c) => ['not_downloaded', 'unknown'].includes(c.local_status || 'unknown')
        && isDownloadableComponent(c));
      const idleDownloadable = downloadable.filter((c) => !jobOf(c));

      const runDownloadAction = async (pending, action) => {
        if (pendingDownloadRef.current) return;
        pendingDownloadRef.current = pending;
        setPendingDownload(pending);
        try {
          await action();
        } finally {
          if (pendingDownloadRef.current === pending) {
            pendingDownloadRef.current = null;
            setPendingDownload(null);
          }
        }
      };
      const startComponentDownload = (componentId) => runDownloadAction(
        { mode: 'component', componentId },
        () => onDownload(d, componentId),
      );
      const startRetryDownload = (job) => runDownloadAction(
        { mode: 'retry', jobId: job.id },
        () => onRetryDownload(job.id),
      );
      const startBatchDownload = (componentIds) => {
        const explicit = Array.isArray(componentIds) && componentIds.length > 0;
        const ids = explicit ? componentIds : idleDownloadable.map((item) => item.component_id);
        if (!ids.length) return Promise.resolve();
        return runDownloadAction(
          { mode: 'batch', componentIds: ids },
          () => (explicit ? onDownloadAll(d, ids) : onDownloadAll(d)),
        );
      };
      const requestDeleteDataset = async () => {
        if (deletePreviewKey) return;
        const key = 'dataset';
        setDeletePreviewKey(key);
        try {
          await onDeleteDataset(d);
        } finally {
          setDeletePreviewKey((prev) => (prev === key ? null : prev));
        }
      };
      const requestDeleteContent = async (component) => {
        if (deletePreviewKey) return;
        const key = `content:${component.component_id}`;
        setDeletePreviewKey(key);
        try {
          await onDeleteContent(d, component);
        } finally {
          setDeletePreviewKey((prev) => (prev === key ? null : prev));
        }
      };
      const openBatchDownload = () => {
        if (!idleDownloadable.length || pendingDownloadRef.current) return;
        if (idleDownloadable.some(triggersLargeConfirm)) {
          setBatchPrompt({
            dataset: d,
            items: idleDownloadable,
            selected: idleDownloadable.map((item) => item.component_id),
          });
          return;
        }
        startBatchDownload();
      };

      const overview = h('div', { className: 'od-overview' },
        intro.brief ? h('section', { className: 'od-section' },
          h('h3', { className: 'od-section-title' }, '简介'),
          h('p', { className: 'od-lead' }, intro.brief),
          intro.hasFull ? h('details', { className: 'od-more' },
            h('summary', null, '完整说明'),
            h('p', { className: 'od-longtext' }, intro.full),
          ) : null,
        ) : null,
        h('section', { className: 'od-section' },
          h('h3', { className: 'od-section-title' }, '基本信息'),
          h('dl', { className: 'od-facts' },
            h(Fact, { label: '来源' }, [d.source, ORIGIN_LABEL[d.origin] || d.origin].filter(Boolean).join(' · ')),
            h(Fact, { label: 'Accession' }, d.accession),
            h(Fact, { label: '数据类型' }, typeName),
            h(Fact, { label: 'Assay' }, d.assay),
            h(Fact, { label: '物种' }, speciesNames(d.species).join('; ')),
            h(Fact, { label: '内容大小' }, size),
            h(Fact, { label: '所在库' }, `${lib.name}${online ? ' · 在线' : ' · 离线缓存'}`),
            h(Fact, { label: '登记路径' }, d.relative_path ? h('code', { className: 'od-code' }, d.relative_path) : ''),
          ),
          issues.length ? h('div', { className: 'od-inline-note' }, `资料待补：${issues.join('、')}`) : null,
          visibleTags.length ? h('div', { className: 'od-tags' },
            visibleTags.map((t) => h('span', { key: t, className: 'od-tag' }, t)),
            hiddenTags.length ? h('span', { className: 'od-tag od-tag-more', title: hiddenTags.join('、') }, `+${hiddenTags.length}`) : null,
          ) : null,
        ),
        h('section', { className: 'od-section' },
          h('h3', { className: 'od-section-title' }, '来源论文'),
          compact(study.title)
            ? h(React.Fragment, null,
                h('div', { className: 'od-paper-title' }, study.title),
                h('div', { className: 'od-paper-cite' }, studyCitation(study) || '—'),
                h('div', { className: 'od-paper-links' },
                  compact(study.doi) ? h('a', { href: `https://doi.org/${compact(study.doi)}`, target: '_blank', rel: 'noreferrer noopener' }, `DOI ${compact(study.doi)}`) : null,
                  compact(study.doi) && compact(study.pmid) ? h('span', { className: 'od-muted' }, ' · ') : null,
                  compact(study.pmid) ? h('a', { href: `https://pubmed.ncbi.nlm.nih.gov/${compact(study.pmid)}/`, target: '_blank', rel: 'noreferrer noopener' }, `PMID ${compact(study.pmid)}`) : null,
                ),
                authors ? h('details', { className: 'od-more' },
                  h('summary', null, '作者信息'),
                  h('p', { className: 'od-longtext' }, authors),
                ) : null,
              )
            : h('div', { className: 'od-muted' }, d.origin === 'own' ? '自有 / 合作数据，无公开来源论文。' : '尚未记录来源论文。'),
        ),
        Links({ urls: d.source_urls }) ? h('section', { className: 'od-section' },
          h('h3', { className: 'od-section-title' }, '来源链接'),
          h(Links, { urls: d.source_urls }),
        ) : null,
      );

      const groups = COMPONENT_TYPES.map((type) => ({
        type, items: comps.filter((c) => (COMPONENT_TYPES.includes(c.type) ? c.type : 'other') === type),
      })).filter((g) => g.items.length);

      const componentsSection = !comps.length
        ? h('div', { className: 'od-empty od-empty-inline' }, h('div', { className: 'od-muted' }, '尚未记录内容清单。'))
        : h(React.Fragment, null,
            h('div', { className: 'od-groups' },
            groups.map((g) => h('section', { key: g.type, className: 'od-group' },
              h('div', { className: 'od-group-head' },
                h('span', { className: 'od-section-title' }, COMPONENT_TYPE[g.type] || g.type),
                h('span', { className: 'od-muted' }, `${g.items.length} 项`),
              ),
              h('div', { className: 'od-comp-list' },
                g.items.slice().sort((a, b) => {
                  const order = { downloaded: 0, partial: 1, unknown: 2, not_downloaded: 3 };
                  return (order[a.local_status] ?? 9) - (order[b.local_status] ?? 9);
                }).map((c) => {
                  const st = componentStatusOf(c);
                  const briefPurpose = shortPurpose(c);
                  const fullPurpose = compact(c.purpose);
                  const shownPurpose = compact(c.purpose_short) || briefPurpose;
                  const sizeText = formatSize(c.local_size_gib);
                  const expectedBytes = Number(c.download_expected_bytes) || 0;
                  const expectedSizeText = expectedBytes > 0 ? formatAmount(expectedBytes) : '';
                  const sourceStatus = DOWNLOAD_SOURCE_STATUS[c.download_source_status] || DOWNLOAD_SOURCE_STATUS.unclassified;
                  const late = ['not_downloaded', 'unknown'].includes(c.local_status || 'unknown');
                  const job = late ? jobOf(c) : null;
                  const fileCount = Number(c.download_file_count) || 0;
                  const downloadBytes = Number(c.download_bytes) || 0;
                  const hashCount = Number(c.download_hash_count) || 0;
                  const bulkReady = c.download_bulk_ready === true;
                  const expectedFiles = componentExpectedFiles(c);
                  const canDownload = fileCount > 0 || bulkReady;
                  const ownedFiles = Array.isArray(c.owned_file_paths) ? c.owned_file_paths : [];
                  const downloadList = h(DownloadFileList, {
                    libraryId: d.library_id, datasetId: d.dataset_id, componentId: c.component_id, fileCount,
                  });
                  const downloadPending = Boolean(pendingDownload && (
                    (pendingDownload.mode === 'component' && pendingDownload.componentId === c.component_id)
                    || (pendingDownload.mode === 'batch' && Array.isArray(pendingDownload.componentIds)
                      && pendingDownload.componentIds.includes(c.component_id))
                    || (pendingDownload.mode === 'retry' && job && pendingDownload.jobId === job.id)
                  ));
                  const downloadState = online && late && canDownload
                    ? componentDownloadState(job, downloadPending, expectedSizeText)
                    : null;
                  const hasRetryableJob = Boolean(job && (job.status === 'paused' || job.status === 'failed'));
                  return h('details', { key: c.component_id || c.name, className: 'od-comp' },
                    h('summary', { className: 'od-comp-sum' },
                      h('span', { className: 'od-chev', 'aria-hidden': true }, '›'),
                      h('span', { className: 'od-comp-main' },
                h('span', { className: 'od-comp-name', title: c.name || c.component_id || '未命名内容' }, c.name || c.component_id || '未命名内容'),
                        briefPurpose ? h('span', { className: 'od-comp-purpose' }, briefPurpose) : null,
                      ),
                      h('span', { className: 'od-comp-side' },
                        h(StatusLine, { tone: st.tone, title: st.hint || null }, st.label),
                        sizeText ? h('span', { className: 'od-comp-size od-muted' }, sizeText) : null,
                        (!sizeText && expectedSizeText) ? h('span', { className: 'od-comp-size od-muted', title: '下载前预计大小（来自组件级核对汇总，不是逐文件清单）' }, `预计 ${expectedSizeText}`) : null,
                        downloadState ? h('span', { className: 'od-dlslot', onClick: (e) => { e.preventDefault(); e.stopPropagation(); } },
                          h(DownloadProgressButton, {
                            state: downloadState,
                            onClick: hasRetryableJob ? () => startRetryDownload(job) : () => startComponentDownload(c.component_id),
                            ariaLabel: hasRetryableJob && job.status === 'paused' ? '继续下载'
                              : hasRetryableJob ? '重试下载' : `下载 ${c.name || c.component_id || '内容'}`,
                          }),
                        ) : null,
                      ),
                    ),
                    h('div', { className: 'od-comp-body' },
                      fullPurpose && fullPurpose !== shownPurpose ? h('div', { className: 'od-block' },
                        h('div', { className: 'od-label' }, '用途'),
                        h('p', { className: 'od-lead' }, fullPurpose),
                      ) : null,
                      compact(c.scope) ? h('div', { className: 'od-block' },
                        h('div', { className: 'od-label' }, '范围'),
                        h('p', { className: 'od-lead' }, compact(c.scope)),
                      ) : null,
                      compact(c.notes) ? h('div', { className: 'od-block' },
                        h('div', { className: 'od-label' }, '补充说明'),
                        h('p', { className: 'od-longtext' }, compact(c.notes)),
                      ) : null,
                      late ? h('div', { className: 'od-block od-download-block' },
                        h('div', { className: 'od-label' }, canDownload ? '下载源' : '获取方式'),
                        canDownload ? h(React.Fragment, null,
                          bulkReady ? h('div', { className: 'od-download-info' },
                            h('div', null, `运行时批量获取${expectedFiles > 0 ? ` · 预计 ${expectedFiles} 个文件` : ''}`),
                            expectedSizeText ? h('div', { className: 'od-muted' }, `预计下载大小约 ${expectedSizeText}`) : null,
                            h('div', { className: 'od-muted' }, '下载时向官方来源解析当前文件清单，校验文件数和总字节后单文件顺序写入；无需预存逐文件链接。'),
                            fileCount > 0 ? h('div', { className: 'od-muted' }, `静态 downloads.tsv 保留 ${fileCount} 个条目作为兜底；仅在运行时解析失败时改用静态清单。`) : null,
                          ) : null,
                          fileCount > 0 ? h(React.Fragment, null,
                            h('div', { className: 'od-download-info' },
                              `${bulkReady ? '静态兜底清单 ' : ''}${fileCount} 个文件`,
                              downloadBytes > 0 ? ` · ${c.download_size_complete ? '' : '已知至少 '}${formatAmount(downloadBytes)}` : '',
                              hashCount > 0 ? ` · ${hashCount === fileCount ? '全部' : `${hashCount} 个`}含 SHA-256 校验` : '',
                            ),
                            downloadList,
                          ) : null,
                          c.source_url
                            ? h('div', { className: 'od-download-info' }, h('a', {
                                className: 'od-textlink', href: c.source_url, target: '_blank', rel: 'noreferrer noopener', title: c.source_url,
                              }, `来源页面：${sourceLinkLabel(c.source_url)}`))
                            : (bulkReady ? h('div', { className: 'od-download-info od-muted' }, '未记录来源链接') : null),
                        ) : h(React.Fragment, null,
                          expectedSizeText ? h('div', { className: 'od-download-info' }, `预计下载大小约 ${expectedSizeText}`) : null,
                          h('div', { className: 'od-download-info' },
                            h('div', { className: 'od-muted', title: sourceStatus.hint || null }, sourceStatus.label),
                            c.source_url
                              ? h('a', {
                                  className: 'od-textlink', href: c.source_url, target: '_blank', rel: 'noreferrer noopener', title: c.source_url,
                                }, `来源页面：${sourceLinkLabel(c.source_url)}`)
                              : h('div', { className: 'od-muted' }, '未记录来源链接'),
                          ),
                          c.download_source_status === 'study_level_only'
                            ? h('div', { className: 'od-download-info od-muted' }, '插件不提供一键下载：请从来源页面手动下载，或让 Agent 协助下载后使用 Skill + CLI（omicsds ingest）录入。')
                            : null,
                        ),
                      ) : (!late && canDownload ? h('div', { className: 'od-block od-download-block' },
                        h('div', { className: 'od-label' }, '下载源'),
                        bulkReady ? h('div', { className: 'od-download-info' },
                          h('div', null, `运行时批量获取${expectedFiles > 0 ? ` · 预计 ${expectedFiles} 个文件` : ''}`),
                          expectedSizeText ? h('div', { className: 'od-muted' }, `预计下载大小约 ${expectedSizeText}`) : null,
                          h('div', { className: 'od-muted' }, '删除本地内容后可重新下载；下载时向官方来源解析当前文件清单。'),
                          fileCount > 0 ? h('div', { className: 'od-muted' }, `静态 downloads.tsv 保留 ${fileCount} 个条目作为兜底。`) : null,
                          c.source_url ? h('a', {
                            className: 'od-textlink', href: c.source_url, target: '_blank', rel: 'noreferrer noopener', title: c.source_url,
                          }, `来源页面：${sourceLinkLabel(c.source_url)}`) : null,
                        ) : null,
                        fileCount > 0 ? h(React.Fragment, null,
                          h('div', { className: 'od-download-info' },
                            `${bulkReady ? '静态兜底清单 ' : ''}${fileCount} 个文件`,
                            downloadBytes > 0 ? ` · ${c.download_size_complete ? '' : '已知至少 '}${formatAmount(downloadBytes)}` : '',
                            hashCount > 0 ? ` · ${hashCount === fileCount ? '全部' : `${hashCount} 个`}含 SHA-256 校验` : '',
                            h('span', { className: 'od-muted' }, ' · 删除本地内容后可重新下载'),
                          ),
                          downloadList,
                        ) : null,
                      ) : (!late && !bulkReady && fileCount === 0 && (expectedSizeText || (c.download_source_status && c.download_source_status !== 'direct')) ? h('div', { className: 'od-block od-download-block' },
                        h('div', { className: 'od-label' }, '获取方式'),
                        h('div', { className: 'od-download-info' },
                          expectedSizeText ? h('div', null, `预计下载大小约 ${expectedSizeText}`) : null,
                          (c.download_source_status && c.download_source_status !== 'direct')
                            ? h('div', { className: 'od-muted', title: sourceStatus.hint || null }, sourceStatus.label)
                            : null,
                          c.download_source_status === 'study_level_only'
                            ? h('div', { className: 'od-muted' }, '插件不提供一键下载：请从来源页面手动下载，或让 Agent 协助下载后使用 Skill + CLI（omicsds ingest）录入。')
                            : null,
                          c.source_url
                            ? h('a', {
                                className: 'od-textlink', href: c.source_url, target: '_blank', rel: 'noreferrer noopener', title: c.source_url,
                              }, `来源页面：${sourceLinkLabel(c.source_url)}`)
                            : null,
                        ),
                      ) : null)),
                      (c.local_status === 'downloaded' || c.local_status === 'partial') && ownedFiles.length
                        ? h('div', { className: 'od-block od-ownership-block' },
                            h('div', { className: 'od-label' }, '文件归属'),
                            h('details', { className: 'od-more' },
                              h('summary', null, `归属于此内容的 ${ownedFiles.length} 个文件`),
                              h('ul', { className: 'od-pathlist' },
                                ownedFiles.map((path, idx) => h('li', { key: `${path}-${idx}`, className: 'od-pathitem' },
                                  h('code', { className: 'od-code' }, path),
                                )),
                              ),
                            ),
                          )
                        : null,
                      job && job.status === 'failed' ? h('div', { className: 'od-joberror' }, job.error || '未知错误') : null,
                      h('dl', { className: 'od-facts od-facts-comp' },
                        h(Fact, { label: '组件 ID' }, c.component_id ? h('code', { className: 'od-code' }, c.component_id) : ''),
                        h(Fact, { label: 'Bundle' }, c.bundle_id ? h('code', { className: 'od-code' }, c.bundle_id) : ''),
                        online && c.component_id && c.bundle_id && (c.local_status === 'downloaded' || c.local_status === 'partial')
                          ? h(Fact, { label: '本地文件' }, h('button', {
                              type: 'button', className: 'od-linkbtn',
                              title: `在文件管理器中打开组件文件所在文件夹${c.local_dir ? `：${c.local_dir}` : ''}`,
                              onClick: () => onOpenFolder(d, c.component_id),
                            }, '打开所在文件夹'))
                          : null,
                        c.source_url ? h(Fact, { label: '来源' }, h('a', { className: 'od-textlink', href: c.source_url, target: '_blank', rel: 'noreferrer noopener', title: c.source_url }, sourceLinkLabel(c.source_url))) : null,
                      ),
                      online ? (() => {
                        const actions = [];
                        if (c.component_id && c.bundle_id && (c.local_status === 'downloaded' || c.local_status === 'partial')) {
                          actions.push(h('button', {
                            type: 'button', className: 'od-btn od-btn-sm od-btn-danger',
                            onClick: () => requestDeleteContent(c),
                            disabled: Boolean(deletePreviewKey),
                            'aria-busy': deletePreviewKey === `content:${c.component_id}` ? 'true' : undefined,
                            title: '物理删除归属于该内容的全部本地文件并释放空间；组件条目保留为未下载，其他组件不受影响',
                          }, deletePreviewKey === `content:${c.component_id}`
                            ? h(React.Fragment, null, h(SpinnerIcon, { className: 'od-btn-spinner' }), '正在核对…')
                            : '删除本地内容'));
                        }
                        return actions.length ? h('div', { className: 'od-comp-actions' }, actions) : null;
                      })() : null,
                    ),
                  );
                }),
              ),
            )),
          ),
          );

      const versionsSection = !versions.length
        ? h('div', { className: 'od-empty od-empty-inline' }, h('div', { className: 'od-muted' }, '这份数据集没有多版本记录。'))
        : h('div', { className: 'od-version-list' }, versions.map((v) => h('div', { className: 'od-version', key: v.version_id || v.source_dataset_id || text(v) },
            h('div', { className: 'od-version-main' },
              h('div', { className: 'od-strong' }, v.reference_label || v.version_id || '未命名版本'),
              h('div', { className: 'od-small od-muted od-mono' }, [v.version_id, v.delivery_id].filter(Boolean).join(' · ')),
            ),
            h('div', { className: 'od-version-side' },
              v.canonical_for_new_analysis ? h('span', { className: 'od-tag od-tag-accent' }, '推荐用于新分析') : null,
              h('span', { className: 'od-muted' }, VERSION_ROLE[v.role] || v.role || ''),
              formatBytes(v.bytes) ? h('span', { className: 'od-muted' }, formatBytes(v.bytes)) : null,
            ),
          )));

      const assetsSection = !assets.length
        ? h('div', { className: 'od-empty od-empty-inline' }, h('div', { className: 'od-muted' }, '这份数据集还没有关联的可复用资产。'))
        : h('div', { className: 'od-list od-list-assets' }, assets.map((a) => h(AssetCard, { key: a.asset_id, asset: a, onOpenDataset })));

      const body = section === 'overview' ? overview
        : section === 'components' ? componentsSection
        : section === 'versions' ? versionsSection : assetsSection;

      const batchDownloadToolbar = section === 'components' && online && downloadable.length
        ? h('div', { className: 'od-comp-toolbar' },
            h('button', {
              type: 'button', className: 'od-btn od-btn-sm', disabled: !idleDownloadable.length,
              onClick: openBatchDownload,
              title: idleDownloadable.length ? '为所有可下载且尚未下载的内容创建后台下载任务；含大文件或预计总量超过 1 GiB 时会先列出下载项供确认' : '可下载内容正在下载',
            }, h(DownloadIcon, { className: 'od-btnicon' }), `可下载（${idleDownloadable.length}）`),
          )
        : null;

      const detailView = h('div', { className: 'od-detailview od-reveal' },
        h('div', { className: 'od-detail-bar' },
          h(BackButton, { onClick: onBack }, '返回列表'),
          h('div', { className: 'od-detail-actions' },
            h('button', {
              type: 'button', className: 'od-btn', onClick: () => onOpenFolder(d), disabled: !online,
              title: online ? '在文件管理器中打开主数据文件所在文件夹' : '库离线，无法打开文件夹',
            }, '打开数据文件夹'),
            h('button', {
              type: 'button', className: 'od-btn', onClick: () => onEdit(d), disabled: !online,
              'data-action': 'edit-dataset',
              title: online ? '编辑数据集展示与检索信息' : '库离线，不能保存修改',
            }, '编辑信息'),
            online ? h('button', {
              type: 'button', className: 'od-btn od-btn-danger', onClick: requestDeleteDataset,
              disabled: Boolean(deletePreviewKey),
              'aria-busy': deletePreviewKey === 'dataset' ? 'true' : undefined,
              title: '永久删除内容数据文件，并将数据集壳子移入回收站',
            }, deletePreviewKey === 'dataset'
              ? h(React.Fragment, null, h(SpinnerIcon, { className: 'od-btn-spinner' }), '正在核对…')
              : '删除数据集') : null,
          ),
        ),
        h('div', { className: 'od-dossier' },
          h('header', { className: 'od-dossier-head' },
            h('div', { className: 'od-eyebrow' },
              h('span', { className: 'od-mono', title: '稳定的内部编号，用于命令行、跨库关联及文件定位' }, `内部 ID · ${d.dataset_id || ''}`),
              h('span', { className: 'od-tag' }, ORIGIN_LABEL[d.origin] || d.origin || '数据集'),
              h('span', { className: 'od-tag' }, typeName),
              h('span', { className: 'od-muted' }, online ? '在线' : '离线缓存'),
            ),
            h('h2', { className: 'od-detail-title', title: d.title || '' }, titleInfo.title || d.dataset_id || ''),
            h('div', { className: 'od-detail-status' },
              h(StatusLine, { tone: readiness.tone, title: readiness.title || null }, readiness.label),
              h('span', { className: 'od-muted' }, readiness.detail),
              d.last_verified_at ? h('span', { className: 'od-muted' }, `最近核实：${formatWhen(d.last_verified_at)}`) : null,
              size ? h('span', { className: 'od-muted' }, `· ${size}`) : null,
            ),
            d.local_state_verified === false
              ? h('div', { className: 'od-inline-note od-verify-note' }, datasetVerificationNote(d)) : null,
            !online ? h('div', { className: 'od-inline-note' }, `库「${lib.name}」当前离线，仅显示缓存元数据。`) : null,
            dups.length ? h('div', { className: 'od-inline-note' }, '此数据集在多个库中存在；不会自动合并或删除。') : null,
          ),
          h('div', { className: 'od-detail-nav' },
            h('div', { className: 'od-tabs od-detail-tabs', role: 'tablist', 'aria-label': '数据集详情' },
              tabs.map(([key, label, count]) => h('button', {
              key, type: 'button', role: 'tab', id: `od-tab-${key}`, 'aria-selected': section === key,
              'aria-controls': 'od-detail-panel', tabIndex: section === key ? 0 : -1,
              className: `od-tab${section === key ? ' od-tab-on' : ''}`,
              onClick: () => setSection(key),
              onKeyDown: (e) => {
                const keys = tabs.map(([value]) => value);
                const index = keys.indexOf(key);
                if (index < 0) return;
                let next = index;
                if (e.key === 'ArrowRight') next = (index + 1) % keys.length;
                else if (e.key === 'ArrowLeft') next = (index - 1 + keys.length) % keys.length;
                else if (e.key === 'Home') next = 0;
                else if (e.key === 'End') next = keys.length - 1;
                else return;
                e.preventDefault();
                setSection(keys[next]);
                const buttons = Array.from(e.currentTarget.parentElement?.querySelectorAll('[role="tab"]') || []);
                const target = buttons[next];
                if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
              },
              }, label, count !== null && count !== undefined ? h('span', { className: 'od-tab-count' }, count) : null)),
            ),
            batchDownloadToolbar,
          ),
          h('div', { key: section, className: 'od-tabpanel od-reveal', id: 'od-detail-panel', role: 'tabpanel', 'aria-labelledby': `od-tab-${section}`, tabIndex: 0 }, body),
        ),
      );

      const batchPromptModal = batchPrompt ? (() => {
        const selected = new Set(batchPrompt.selected || []);
        const items = batchPrompt.items || [];
        const allSelected = items.length > 0 && items.every((item) => selected.has(item.component_id));
        const selectedItems = items.filter((item) => selected.has(item.component_id));
        const selectedBytes = selectedItems.reduce((sum, item) => sum + componentExpectedBytes(item), 0);
        const toggleItem = (cid) => setBatchPrompt((prev) => {
          if (!prev) return prev;
          const next = new Set(prev.selected || []);
          if (next.has(cid)) next.delete(cid); else next.add(cid);
          return { ...prev, selected: Array.from(next) };
        });
        const toggleAll = () => setBatchPrompt((prev) => {
          if (!prev) return prev;
          return { ...prev, selected: allSelected ? [] : prev.items.map((item) => item.component_id) };
        });
        const closeBatch = () => setBatchPrompt(null);
        const confirmBatch = () => {
          const ids = items.filter((item) => selected.has(item.component_id)).map((item) => item.component_id);
          if (!ids.length) return;
          setBatchPrompt(null);
          startBatchDownload(ids);
        };
        return h('div', {
          className: 'od-modal-backdrop', role: 'presentation',
          onMouseDown: (e) => { if (e.target === e.currentTarget) closeBatch(); },
        }, h('form', {
          className: 'od-modal od-modal-wide', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'od-batch-title',
          ref: batchDialogRef,
          onSubmit: (e) => { e.preventDefault(); confirmBatch(); },
        },
          h('div', { className: 'od-modal-head' },
            h('h2', { className: 'od-modal-title', id: 'od-batch-title' }, '确认批量下载'),
            h('button', { type: 'button', className: 'od-closebtn', onClick: closeBatch, 'aria-label': '关闭' }, '×'),
          ),
          h('div', { className: 'od-modal-modebody' },
            h('p', { className: 'od-modal-desc' }, '所选下载项包含超过 1 GiB 的文件，或预计下载总量超过 1 GiB。全部下载可能耗时较长并占用大量磁盘空间，请勾选要下载的内容后再确认。'),
            h('label', { className: 'od-check' },
              h('input', { type: 'checkbox', checked: allSelected, onChange: toggleAll }),
              `全选（${items.length} 项）`,
            ),
            h('div', { className: 'od-batch-list' }, items.map((c) => {
              const files = componentExpectedFiles(c);
              const bytes = componentExpectedBytes(c);
              const large = triggersLargeConfirm(c);
              const statusLabel = componentStatusOf(c).label || c.local_status || '';
              return h('label', { key: c.component_id, className: 'od-batch-item' },
                h('input', { type: 'checkbox', checked: selected.has(c.component_id), onChange: () => toggleItem(c.component_id) }),
                h('span', { className: 'od-batch-main' },
                  h('span', { className: 'od-batch-name' },
                    c.name || c.component_id || '未命名内容',
                    large ? h('span', { className: 'od-batch-tag' }, '超过 1 GiB') : null,
                  ),
                  h('span', { className: 'od-batch-meta' }, [
                    c.download_bulk_ready ? '运行时来源' : '静态清单',
                    files > 0 ? `${c.download_bulk_ready ? '预计 ' : ''}${files} 个文件` : '',
                    bytes > 0 ? `约 ${formatAmount(bytes)}` : '大小未知',
                    statusLabel,
                  ].filter(Boolean).join(' · ')),
                ),
              );
            })),
            h('div', { className: 'od-batch-summary' }, `已选 ${selectedItems.length} 项${selectedBytes > 0 ? ` · 预计约 ${formatAmount(selectedBytes)}` : ''}`),
            h('div', { className: 'od-modal-actions' },
              h('button', { type: 'button', className: 'od-btn', onClick: closeBatch, 'data-autofocus': 'true' }, '取消'),
              h('button', { type: 'submit', className: 'od-btn od-btn-primary', disabled: !selectedItems.length }, `确认下载（${selectedItems.length}）`),
            ),
          ),
        ));
      })() : null;

      return h(React.Fragment, null, detailView, batchPromptModal);
    }

    function DatasetEditor({ dataset: d, form, setForm, newType, setNewType, typeSuggestions, speciesSuggestions, error, busy, onSubmit, onCancel }) {
      const choices = Array.from(new Set([compact(d.data_type) || datasetTypeOf(d), ...typeSuggestions].filter(Boolean))).sort((a, b) => a.localeCompare(b, 'zh-CN'));
      const [customSpecies, setCustomSpecies] = React.useState(false);
      const [customSpeciesText, setCustomSpeciesText] = React.useState('');
      const selectedSpecies = speciesNames(form.species);
      const allSpecies = Array.from(new Set([
        ...COMMON_SPECIES,
        ...(speciesSuggestions || []),
        ...speciesNames(d.species),
        ...selectedSpecies,
      ]));
      const availableSpecies = allSpecies.filter((name) => !selectedSpecies.includes(name));
      const update = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
      const appendSpecies = (name) => {
        const value = compact(name);
        if (!value) return;
        setForm((f) => ({ ...f, species: addSpeciesValue(f.species, value) }));
        setCustomSpeciesText('');
        setCustomSpecies(false);
      };
      return h('div', { className: 'od-detailview' },
        h('div', { className: 'od-detail-bar' },
          h(BackButton, { onClick: onCancel, disabled: busy }, '返回详情'),
        ),
        h('form', {
          className: 'od-dossier od-dossier-edit od-reveal', onSubmit,
          onKeyDown: (e) => {
            if (e.key !== 'Escape' || busy || e.defaultPrevented) return;
            e.preventDefault();
            onCancel();
          },
        },
          h('header', { className: 'od-dossier-head' },
            h('div', { className: 'od-eyebrow' },
              h('span', { className: 'od-mono', title: '稳定的内部编号，用于命令行、跨库关联及文件定位' }, `内部 ID · ${d.dataset_id || ''}`),
              h('span', { className: 'od-tag' }, ORIGIN_LABEL[d.origin] || d.origin || '数据集'),
              h('span', { className: 'od-tag' }, datasetTypeOf(d)),
            ),
            h('h2', { className: 'od-detail-title' }, '编辑数据集信息'),
            h('p', { className: 'od-editor-desc' }, '只修改展示与检索信息；不会改动文件内容、路径、来源、本地状态或论文引文。'),
          ),
          h('div', { className: 'od-editor-body' },
            h('div', { className: 'od-edit-grid' },
              h('label', { className: 'od-field od-edit-full' },
                h('span', null, '数据集名称（必填）'),
                h('input', { className: 'od-input od-full', value: form.title, disabled: busy, autoFocus: true, onChange: update('title') }),
                h('span', { className: 'od-hint' }, '用研究主题命名；样本数、分组、文件或项目细节放到简介与说明中。'),
              ),
              h('div', { className: 'od-field' },
                h('span', null, '数据类型（必填）'),
                h(SelectMenu, {
                  value: newType ? '__new__' : form.data_type, disabled: busy, ariaLabel: '数据类型', block: true,
                  options: [
                    ...choices.map((x) => ({ value: x, label: x })),
                    { value: '__new__', label: '＋ 输入新类型…' },
                  ],
                  onChange: (value) => {
                    if (value === '__new__') { setNewType(true); setForm((f) => ({ ...f, data_type: '' })); }
                    else { setNewType(false); setForm((f) => ({ ...f, data_type: value })); }
                  },
                }),
                newType ? h('input', {
                  className: 'od-input od-full', value: form.data_type, disabled: busy, autoFocus: true,
                  placeholder: '输入新的数据类型名称', 'aria-label': '新的数据类型名称', onChange: update('data_type'),
                }) : null,
                h('span', { className: 'od-hint' }, '列表与筛选用的大类；可选择已有类型，也可输入新类型。'),
              ),
              h('label', { className: 'od-field' },
                h('span', null, 'Assay（实验方法，可选）'),
                h('input', {
                  className: 'od-input od-full', value: form.assay, disabled: busy,
                  placeholder: '例如 single-cell RNA-seq (10x Genomics)', onChange: update('assay'),
                }),
                h('span', { className: 'od-hint' }, '技术实验方法或平台，与数据类型独立保存。'),
              ),
              h('div', { className: 'od-field' },
                h('span', null, '物种（可选）'),
                h(SelectMenu, {
                  value: '', disabled: busy, ariaLabel: '添加物种', block: true,
                  options: [
                    { value: '', label: availableSpecies.length ? (selectedSpecies.length ? '＋ 添加物种…' : '选择物种…') : '已选全部常见物种', hideCheck: true },
                    ...availableSpecies.map((name) => ({ value: name, label: name })),
                    { value: '__custom__', label: '＋ 输入其他物种…', hideCheck: true },
                  ],
                  onChange: (value) => {
                    if (value === '__custom__') setCustomSpecies(true);
                    else if (value) appendSpecies(value);
                  },
                }),
                customSpecies ? h('div', { className: 'od-inline-add' },
                  h('input', {
                    className: 'od-input od-full', value: customSpeciesText, disabled: busy, autoFocus: true,
                    placeholder: '输入英文/拉丁学名，例如 Homo sapiens', 'aria-label': '新的物种名称',
                    onChange: (e) => setCustomSpeciesText(e.target.value),
                    onKeyDown: (e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        appendSpecies(customSpeciesText);
                      }
                    },
                  }),
                  h('button', {
                    type: 'button', className: 'od-btn', disabled: busy || !customSpeciesText.trim(),
                    onClick: () => appendSpecies(customSpeciesText),
                  }, '添加'),
                ) : null,
                selectedSpecies.length ? h('div', { className: 'od-species-chips' },
                  selectedSpecies.map((name) => h('span', { key: name, className: 'od-species-chip' },
                    name,
                    h('button', {
                      type: 'button', className: 'od-chip-remove', disabled: busy,
                      'aria-label': `移除物种 ${name}`, title: `移除 ${name}`,
                      onClick: () => setForm((f) => ({ ...f, species: removeSpeciesValue(f.species, name) })),
                    }, '×'),
                  )),
                ) : null,
                h('span', { className: 'od-hint' }, '可连续添加多个物种；统一使用英文/拉丁学名。'),
              ),
              h('label', { className: 'od-field' },
                h('span', null, '标签（可选）'),
                h('input', {
                  className: 'od-input od-full', value: form.tags, disabled: busy,
                  placeholder: '例如 单细胞, 图谱, 人', onChange: update('tags'),
                }),
                h('span', { className: 'od-hint' }, '用逗号或分号分隔。'),
              ),
              h('label', { className: 'od-field od-edit-full' },
                h('span', null, '简短简介（选填）'),
                h('input', {
                  className: 'od-input od-full', value: form.summary_short, disabled: busy,
                  placeholder: '一句话说明是什么数据、可用于什么', onChange: update('summary_short'),
                }),
                h('span', { className: 'od-hint' }, '已预填详情中显示的简介；留空时继续由完整说明自动提炼。'),
              ),
              h('label', { className: 'od-field od-edit-full' },
                h('span', null, '完整说明（选填）'),
                h('textarea', {
                  className: 'od-input od-full od-textarea', value: form.summary, rows: 5, disabled: busy,
                  placeholder: '背景、范围、限制条件等完整说明', onChange: update('summary'),
                }),
              ),
            ),
            error ? h('div', { className: 'od-notice od-notice-error', role: 'alert' }, error) : null,
            h('div', { className: 'od-editor-actions' },
              h('button', { type: 'button', className: 'od-btn', disabled: busy, onClick: onCancel }, '取消'),
              h('button', { type: 'submit', className: 'od-btn od-btn-primary', disabled: busy }, busy ? '保存中…' : '保存修改'),
            ),
          ),
        ),
      );
    }

    function DatasetList({ datasets, libraries, scope, setScope, query, setQuery, filters, setFilters, category, setCategory, sort, setSort, onOpen, scanning }) {
      const tokens = tokensOf(query);
      const hasAdvancedFilters = !!(filters.dataType || filters.species);
      const currentLibrary = scope === 'all' ? null : (libraries.find((l) => l.id === scope) || null);
      const scoped = scope === 'all' ? datasets : datasets.filter((d) => d.library_id === scope);
      const showLibrary = scope === 'all' && libraries.length > 1;
      const typeOptions = Array.from(new Set(scoped.map(datasetTypeOf).filter(Boolean))).sort((a, b) => a.localeCompare(b, 'zh-CN'));
      const speciesOptions = Array.from(new Set(scoped.flatMap((d) => speciesNames(d.species)))).sort((a, b) => a.localeCompare(b, 'en'));
      const rows = scoped.filter((d) => {
        if (category !== 'all' && d.origin !== category) return false;
        if (filters.dataType && datasetTypeOf(d) !== filters.dataType) return false;
        if (filters.species && !speciesNames(d.species).includes(filters.species)) return false;
        if (tokens.length && !tokens.every((t) => haystack(d).includes(t))) return false;
        return true;
      }).slice().sort((a, b) => {
        let av;
        let bv;
        if (sort.key === 'size_gib') { av = Number(a.size_gib) || 0; bv = Number(b.size_gib) || 0; }
        else if (sort.key === 'year') { av = Number((a.study || {}).year) || 0; bv = Number((b.study || {}).year) || 0; }
        else if (sort.key === 'updated_at') { av = text(a.updated_at); bv = text(b.updated_at); }
        else if (sort.key === 'title') { av = compact(a.title); bv = compact(b.title); }
        else { av = a.dataset_id; bv = b.dataset_id; }
        let r;
        if (typeof av === 'number' && typeof bv === 'number') r = av - bv;
        else if (sort.key === 'dataset_id') r = String(av).localeCompare(String(bv), 'en', { numeric: true });
        else r = String(av).localeCompare(String(bv), 'zh-CN', { numeric: true, sensitivity: 'base' });
        if (r === 0) r = compact(a.title || a.dataset_id).localeCompare(compact(b.title || b.dataset_id), 'zh-CN');
        return r * sort.dir;
      });
      const anyFilter = !!query || category !== 'all' || hasAdvancedFilters;
      const clearAll = () => {
        setQuery('');
        setCategory('all');
        setFilters({ dataType: '', species: '' });
      };
      const categoryItems = [
        ['all', '全部', scoped.length],
        ['public', '公共数据', scoped.filter((d) => d.origin === 'public').length],
        ['own', '私有数据', scoped.filter((d) => d.origin === 'own').length],
      ];
      return h('div', { className: 'od-view' },
        h('div', { className: 'od-toolbar-main' },
          h('div', { className: 'od-mode-switch od-categories', role: 'group', 'aria-label': '数据类别' },
            categoryItems.map(([key, label, count]) => h('button', {
              key, type: 'button', 'aria-pressed': category === key,
              className: `od-mode-tab od-category${category === key ? ' od-mode-tab-on od-category-on' : ''}`,
              onClick: () => setCategory(key),
            }, label, h('span', { className: 'od-category-count' }, count))),
          ),
          h('div', { className: 'od-searchrow od-search-inline' },
            h('label', { className: 'od-searchbox' },
              h(SearchIcon),
              h('input', {
                className: 'od-input od-search', type: 'search', value: query,
                placeholder: '搜索数据集名称、ID、论文、用途',
                onChange: (e) => setQuery(e.target.value), 'aria-label': '搜索数据集',
              }),
            ),
            query ? h('button', { type: 'button', className: 'od-btn od-btn-ghost', onClick: () => setQuery('') }, '清除') : null,
          ),
        ),
        h('div', { className: 'od-resultbar' },
          h('div', { className: 'od-inlinefilters', role: 'group', 'aria-label': '筛选条件' },
            h('div', { className: 'od-inlinefilter' },
              h('span', { className: 'od-filter-label' }, '数据类型'),
              h(SelectMenu, {
                value: filters.dataType, ariaLabel: '按数据类型筛选',
                options: [{ value: '', label: '全部' }, ...typeOptions.map((x) => ({ value: x, label: x }))],
                onChange: (value) => setFilters((f) => ({ ...f, dataType: value })),
              }),
            ),
            h('div', { className: 'od-inlinefilter' },
              h('span', { className: 'od-filter-label' }, '物种'),
              h(SelectMenu, {
                value: filters.species, ariaLabel: '按物种筛选',
                options: [{ value: '', label: '全部' }, ...speciesOptions.map((x) => ({ value: x, label: x }))],
                onChange: (value) => setFilters((f) => ({ ...f, species: value })),
              }),
            ),
          ),
          h('div', { className: 'od-sort' }, h('span', { className: 'od-filter-label' }, '排序'),
            h(SelectMenu, {
              value: sort.key, ariaLabel: '排序方式', align: 'right',
              options: SORT_OPTIONS.map(([key, label]) => ({ value: key, label })),
              onChange: (key) => {
                setSort({ key, dir: key === 'title' || key === 'dataset_id' ? 1 : -1 });
              },
            }),
          ),
        ),
        !rows.length ? h('div', { className: 'od-empty' },
          h('div', { className: 'od-empty-title' }, scoped.length ? '没有匹配的数据集' : (scanning ? '正在后台扫描这个库…' : (currentLibrary ? '这个库还没有数据集' : '库里还没有数据集'))),
          h('div', { className: 'od-muted' }, scoped.length ? '试试更换关键词，或清除当前筛选条件。' : (scanning ? '扫描完成后会自动显示数据集，期间可以继续操作。' : '使用 Agent 和 omicsds CLI 登记或迁移后，刷新即可看到。')),
          anyFilter ? h('button', { type: 'button', className: 'od-btn', onClick: clearAll }, '清除搜索与筛选') : (scope !== 'all' ? h('button', { type: 'button', className: 'od-btn', onClick: () => setScope('all') }, '查看所有库') : null),
        ) : h('div', { className: `od-list od-table${showLibrary ? ' od-table-with-lib' : ''}` },
          h('div', { className: 'od-listhead' },
            h('span', null, '数据集'),
            h('span', null, '数据类型'),
            h('span', { className: 'od-col-species' }, '物种'),
            h('span', null, '可用内容'),
            h('span', { className: 'od-col-size' }, '大小'),
            showLibrary ? h('span', { className: 'od-col-lib' }, '所在库') : null,
          ),
          rows.map((d) => {
            const ready = readinessOf(d);
            const paper = paperLine(d);
            const size = formatSize(d.size_gib);
            const info = titleParts(d);
            const typeName = datasetTypeOf(d);
            const speciesFull = speciesNames(d.species).join('; ') || '未标注';
            const assetsCount = (d.derived_assets || []).length;
            return h('button', {
              key: `${d.library_id}::${d.dataset_id}`, type: 'button', className: 'od-row',
              onClick: () => onOpen(`${d.library_id}::${d.dataset_id}`),
              title: `查看详情：${d.title || d.dataset_id}`,
              'aria-label': `${info.title || d.dataset_id}，数据类型 ${typeName}，${ready.label}`,
            },
              h('span', { className: 'od-cell od-cell-main' },
                h('span', { className: 'od-row-title' }, h(Highlight, { text: info.title || d.dataset_id, tokens })),
                h('span', { className: 'od-row-sub' },
                  h('span', { className: 'od-tag od-tag-soft' }, ORIGIN_LABEL[d.origin] || d.origin || '数据集'),
              h('span', { className: 'od-row-paper', title: paper }, h(Highlight, { text: paper, tokens })),
                ),
              ),
              h('span', { className: 'od-cell od-cell-type', title: compact(d.assay) || typeName }, h('span', { className: 'od-type-name' }, typeName)),
              h('span', { className: 'od-cell od-cell-species', title: speciesFull }, speciesText(d.species)),
              h('span', { className: 'od-cell od-row-ready' },
                h(StatusLine, { tone: ready.tone, title: ready.title || null }, ready.label),
                h('span', { className: 'od-ready-detail' }, ready.detail),
                assetsCount ? h('span', { className: 'od-row-assets' }, `${assetsCount} 项可复用资产`) : null,
              ),
              h('span', { className: 'od-cell od-cell-size' }, size || '—'),
              showLibrary ? h('span', { className: 'od-cell od-cell-lib', title: d.library_name || d.library_id || '' },
                h('span', { className: 'od-truncate' }, d.library_name || d.library_id || '', d.library_online ? '' : ' · 离线')) : null,
            );
          }),
        ),
      );
    }

    function withLibraryName(catalog, libraryId, name) {
      if (!catalog) return catalog;
      const fixAsset = (asset) => (asset && asset.library_id === libraryId ? { ...asset, library_name: name } : asset);
      const fixRecord = (record) => {
        if (!record || record.library_id !== libraryId) return record;
        const next = { ...record, library_name: name };
        if (Array.isArray(record.derived_assets)) next.derived_assets = record.derived_assets.map(fixAsset);
        return next;
      };
      return {
        ...catalog,
        libraries: (catalog.libraries || []).map((lib) => (lib.id === libraryId ? { ...lib, name } : lib)),
        datasets: (catalog.datasets || []).map(fixRecord),
        assets: (catalog.assets || []).map(fixAsset),
        duplicates: (catalog.duplicates || []).map((group) => ({
          ...group,
          libraries: (group.libraries || []).map((member) => (member.id === libraryId ? { ...member, name } : member)),
        })),
      };
    }

    function withDatasetEdit(catalog, libraryId, datasetId, changes, updatedAt) {
      if (!catalog) return catalog;
      return {
        ...catalog,
        datasets: (catalog.datasets || []).map((dataset) => {
          if (dataset.library_id !== libraryId || dataset.dataset_id !== datasetId) return dataset;
          const next = { ...dataset };
          for (const key of ['title', 'data_type', 'assay', 'species', 'summary_short', 'summary']) next[key] = changes[key] ?? '';
          next.tags = Array.isArray(changes.tags) ? [...changes.tags] : [];
          next.updated_at = updatedAt;
          return next;
        }),
      };
    }

    function backgroundFailureLabel(background) {
      if (!background) return '后台任务失败';
      if (background.kind === 'refresh') return background.reason === 'register' ? '扫描失败' : '刷新失败';
      const labels = {
        edit: '保存失败', rename: '重命名失败', create: '创建失败', register: '登记失败', index: '索引更新失败',
        'delete-dataset': '删除数据集失败', 'delete-content': '删除本地内容失败', restore: '恢复失败',
        'trash-purge': '清空回收站失败',
      };
      return labels[background.kind] || '后台任务失败';
    }

    function pendingWriteKindLabel(kind) {
      return WRITE_KIND_LABEL[kind] || kind || '后台操作';
    }

    function pendingWriteLibraryText(pending, libraries) {
      const list = Array.isArray(libraries) ? libraries : [];
      const nameOf = (id) => (list.find((lib) => lib.id === id) || {}).name || id || '';
      if (Array.isArray(pending?.library_ids) && pending.library_ids.length) {
        return pending.library_ids.map(nameOf).filter(Boolean).join('、');
      }
      if (pending?.library_id) return nameOf(pending.library_id);
      return '';
    }

    function pendingWriteTarget(pending, libraries) {
      if (!pending) return '';
      const libraryText = pendingWriteLibraryText(pending, libraries);
      if (pending.kind === 'rename') return [libraryText, pending.name].filter(Boolean).join(' · ');
      if (pending.kind === 'create' || pending.kind === 'register') return pending.name || libraryText;
      if (pending.kind === 'edit' || pending.kind === 'delete-dataset') {
        return [libraryText, pending.dataset_id].filter(Boolean).join(' · ');
      }
      if (pending.kind === 'delete-content') {
        return [libraryText, pending.dataset_id, pending.component_id].filter(Boolean).join(' · ');
      }
      if (pending.kind === 'restore') return [libraryText, pending.trash_id].filter(Boolean).join(' · ');
      if (pending.kind === 'trash-purge') return libraryText;
      return [libraryText, pending.dataset_id, pending.name].filter(Boolean).join(' · ') || pending.id || '';
    }

    function pendingWriteStatusText(pending) {
      if (pending?.process_alive) return '上次进程仍在运行，请稍候';
      if (pending?.status === 'queued') return '尚未执行';
      return '执行中断，待核对';
    }

    function pendingWriteConfirmation(plan, pending) {
      const p = plan && typeof plan === 'object' ? plan : {};
      const kind = pending?.kind || '';
      if (kind === 'trash-purge' || p.kind === 'trash-purge') {
        const libraries = (Array.isArray(p.libraries) ? p.libraries : []).map((item) => ({
          id: String(item?.id || ''),
          name: String(item?.name || item?.id || ''),
          count: Number(item?.count) || 0,
        }));
        return {
          type: 'trash-purge', libraries,
          total: libraries.reduce((sum, item) => sum + item.count, 0),
          canProceed: libraries.some((item) => item.count > 0),
        };
      }
      if (kind === 'delete-dataset' || p.kind === 'dataset') {
        const assets = (Array.isArray(p.derived_assets) ? p.derived_assets : [])
          .map((asset) => String(asset?.title || asset?.asset_id || '')).filter(Boolean);
        const components = (Array.isArray(p.components) ? p.components : []).map((component) => ({
          component_id: String(component?.component_id || ''),
          name: String(component?.name || component?.component_id || ''),
          local_status: String(component?.local_status || ''),
        }));
        return {
          type: 'delete-dataset',
          title: String(p.title || ''),
          dataset_id: String(p.dataset_id || pending?.dataset_id || ''),
          bundle_count: Number(p.bundle_count) || 0,
          content_files: Number(p.content_files) || 0,
          content_bytes: Number(p.content_bytes) || 0,
          assets,
          components,
          warnings: (Array.isArray(p.warnings) ? p.warnings : []).map(String),
          canProceed: p.can_delete !== false,
          files_to_delete: [],
        };
      }
      const target = p.target && typeof p.target === 'object' ? p.target : {};
      const files = (Array.isArray(p.files_to_delete) ? p.files_to_delete : []).map((item) => ({
        path: String(item?.path || ''),
        size_bytes: item?.size_bytes ?? null,
      }));
      return {
        type: 'delete-content',
        title: String(p.title || ''),
        dataset_id: String(p.dataset_id || pending?.dataset_id || ''),
        component_name: String(target.name || p.component_name || pending?.component_id || target.component_id || ''),
        component_id: String(target.component_id || pending?.component_id || ''),
        estimated_files: Number(p.estimated_files) || files.length,
        estimated_bytes: Number(p.estimated_bytes) || 0,
        files_to_delete: files,
        ownership_source: String(p.ownership_source || ''),
        warnings: (Array.isArray(p.warnings) ? p.warnings : []).map(String),
        canProceed: p.can_delete !== false,
      };
    }

    function LibraryTabs({
      libraries, datasets, scope, onChange,
      renameId, renameName, renameBusy, onRenameStart, onRenameChange, onRenameSubmit, onRenameCancel,
    }) {
      if (!libraries.length) return null;
      const countFor = (id) => (id === 'all' ? datasets.length : datasets.filter((d) => d.library_id === id).length);
      const scopeKeys = ['all', ...libraries.map((item) => item.id)];
      const handleScopeKey = (e, current) => {
        const index = scopeKeys.indexOf(current);
        if (index < 0) return;
        let next = index;
        if (e.key === 'ArrowRight') next = (index + 1) % scopeKeys.length;
        else if (e.key === 'ArrowLeft') next = (index - 1 + scopeKeys.length) % scopeKeys.length;
        else if (e.key === 'Home') next = 0;
        else if (e.key === 'End') next = scopeKeys.length - 1;
        else return;
        e.preventDefault();
        const nextKey = scopeKeys[next];
        onChange(nextKey);
        const target = Array.from(e.currentTarget.closest('[role="tablist"]')?.querySelectorAll('[role="tab"]') || [])
          .find((item) => item.getAttribute('data-scope') === nextKey);
        if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
      };
      return h('div', { className: 'od-libtabs', role: 'tablist', 'aria-label': '选择展示的库范围' },
        h('button', {
          type: 'button', role: 'tab', 'aria-selected': scope === 'all',
          'data-scope': 'all', tabIndex: scope === 'all' ? 0 : -1,
          className: `od-libtab${scope === 'all' ? ' od-libtab-on' : ''}`,
          onClick: () => onChange('all'),
          onKeyDown: (e) => handleScopeKey(e, 'all'),
        }, h('span', { className: 'od-libtab-name' }, '所有库'), h('span', { className: 'od-tab-count' }, countFor('all'))),
        libraries.map((l) => {
          const renaming = renameId === l.id;
          return h('div', {
            key: l.id, role: 'presentation',
            className: `od-libtab-group${l.online ? ' od-libtab-group-editable' : ''}${renaming ? ' od-libtab-group-editing' : ''}`,
          },
            renaming
              ? h('div', { className: `od-libtab od-libtab-editing${scope === l.id ? ' od-libtab-on' : ''}` },
                  h(StatusDot, { tone: l.online ? 'ok' : 'off' }),
                  h('input', {
                    type: 'text', className: 'od-libtab-input', value: renameName, maxLength: 120,
                    'aria-label': '重命名库', placeholder: '库名称', disabled: renameBusy, autoFocus: true,
                    onFocus: (e) => e.currentTarget.select(),
                    onChange: (e) => onRenameChange(e.target.value),
                    onKeyDown: (e) => {
                      if (e.nativeEvent?.isComposing || e.isComposing) return;
                      if (e.key === 'Enter') { e.preventDefault(); onRenameSubmit(l.id); }
                      else if (e.key === 'Escape') { e.preventDefault(); if (!renameBusy) onRenameCancel(); }
                    },
                  }),
                  h('button', {
                    type: 'button', className: 'od-libtab-action od-libtab-confirm', title: '确认', 'aria-label': '确认重命名',
                    disabled: renameBusy, onClick: () => onRenameSubmit(l.id),
                  }, h(CheckIcon)),
                  h('button', {
                    type: 'button', className: 'od-libtab-action', title: '取消', 'aria-label': '取消重命名',
                    disabled: renameBusy, onClick: onRenameCancel,
                  }, h(CrossIcon)),
                )
              : h(React.Fragment, null,
                  h('button', {
                    type: 'button', role: 'tab', 'aria-selected': scope === l.id, title: l.path ? `${l.name} — ${l.path}` : l.name,
                    'data-scope': l.id, tabIndex: scope === l.id ? 0 : -1,
                    'aria-label': `${l.name}，${l.online ? '在线' : '离线'}，${countFor(l.id)} 个数据集`,
                    className: `od-libtab${scope === l.id ? ' od-libtab-on' : ''}${l.online ? '' : ' od-libtab-offline'}`,
                    onClick: () => onChange(l.id),
                    onKeyDown: (e) => handleScopeKey(e, l.id),
                  },
                    h(StatusDot, { tone: l.online ? 'ok' : 'off' }),
                    h('span', { className: 'od-libtab-name' }, l.name),
                    l.online ? null : h('span', { className: 'od-libtab-state' }, '离线'),
                    h('span', { className: 'od-tab-count' }, countFor(l.id)),
                  ),
                  l.online ? h('button', {
                    type: 'button', className: 'od-libtab-edit',
                    title: '重命名', 'aria-label': '重命名',
                    onClick: (e) => { e.stopPropagation(); onRenameStart(l.id); },
                  }, h(PencilIcon)) : null,
                ),
          );
        }),
      );
    }

    function GateStatusRow({ label, ok, detail }) {
      return h('div', {
        className: `od-gate-row${ok === true ? ' od-gate-row-ok' : ok === false ? ' od-gate-row-warn' : ''}`,
      },
        h('span', { className: 'od-gate-row-k' }, label),
        h('span', { className: 'od-gate-row-v' }, detail),
      );
    }

    function OnboardingGate({ status, job, onInstall, onRetry }) {
      const loading = status.status === 'loading' || status.status === 'idle';
      const data = status.status === 'ready' ? status.data : null;
      const pluginVersion = data?.plugin_version || '';
      const cli = data?.cli || {};
      const skill = data?.skill || {};
      const python = data?.python || {};
      const running = Boolean(job && ['running', 'queued'].includes(job.status));
      const failed = Boolean(job && job.status === 'failed');
      const pythonSupported = Boolean(python.found && python.supported);
      const needsCli = !(cli.found && cli.matches);
      const needsSkill = !(skill.found && skill.matches);
      const customCliBlocked = Boolean(cli.found && cli.mode === 'custom' && !cli.matches);
      const pythonBlocked = Boolean(needsCli && !pythonSupported);
      const canInstall = Boolean(data && status.status === 'ready' && !running && !customCliBlocked && !pythonBlocked);
      const cliText = cli.found
        ? `${cli.version ? `v${cli.version}` : '版本未知'}${cli.matches ? ' · 与插件一致' : ` · 需要 v${pluginVersion}`}${cli.auto_update_skipped ? ' · 自动更新已跳过（开发/自定义安装）' : ''}`
        : '未安装';
      const skillText = skill.found
        ? `${skill.version ? `v${skill.version}` : '版本未知'}${skill.matches ? ' · 与插件一致' : ` · 需要 v${pluginVersion}`}`
        : '未安装';
      const pythonText = loading ? '检查中…'
        : pythonSupported ? `已检测到 Python ${python.version}`
          : python.found ? `Python ${python.version} 版本过低（需要 3.10+）`
            : '未检测到 Python 3.10+';
      const dshText = data?.dsh_version ? `${data.dsh_version} · 插件 v${pluginVersion}` : '未能读取版本（插件已由 DSH 加载）';
      const installLabel = needsCli && needsSkill ? `安装 CLI 与 Skill ${pluginVersion}`
        : needsSkill ? `安装 Skill ${pluginVersion}`
          : needsCli ? `安装 CLI ${pluginVersion}`
            : `同步组件 ${pluginVersion}`;
      const actionLabel = running ? '正在安装…'
        : customCliBlocked ? '自定义 CLI 版本不一致'
          : pythonBlocked ? '请先安装 Python 3.10+'
            : failed ? '重试安装' : installLabel;
      return h('div', { className: 'od-gate' },
        h('div', { className: 'od-gate-card' },
          h('div', { className: 'od-gate-hero' },
            h(AboutMark),
            h('div', { className: 'od-gate-eyebrow' }, 'OMICSDS · 首次使用向导'),
            h('h1', { className: 'od-gate-title' }, data ? `安装 OmicsDS ${pluginVersion}` : '欢迎使用 OmicsDS'),
            h('p', { className: 'od-gate-lead' }, 'OmicsDS 是本地优先的组学数据管理工具，由三部分组成：DSH 插件提供界面与桥接，Python CLI 负责数据读写、下载与元数据管理，Skill 负责指导 Agent 按同一套规范操作数据。三者版本必须保持同步，完成本步骤前不会进入主界面。'),
          ),
          loading ? h('div', { className: 'od-gate-progress', role: 'status' }, '正在检查本机组件状态…')
            : status.status === 'error' ? h('div', { className: 'od-gate-error', role: 'alert' }, `无法检测组件状态：${status.error || '未知错误'}`)
              : h('div', { className: 'od-gate-status' },
                h(GateStatusRow, { label: 'Python 运行环境', ok: pythonSupported, detail: pythonText }),
                h(GateStatusRow, { label: 'OmicsDS CLI', ok: Boolean(cli.found && cli.matches), detail: cliText }),
                h(GateStatusRow, { label: 'OmicsDS Skill', ok: Boolean(skill.found && skill.matches), detail: skillText }),
                h(GateStatusRow, { label: 'DSH 版本', ok: undefined, detail: dshText }),
                cli.hint ? h('p', { className: 'od-gate-note' }, cli.hint) : null,
              ),
          running ? h('div', { className: 'od-gate-progress', role: 'status', 'aria-live': 'polite' }, job?.message || '正在安装…') : null,
          failed ? h('div', { className: 'od-gate-error', role: 'alert' }, job?.error || '安装失败，请重试') : null,
          h('div', { className: 'od-gate-actions' },
            h('button', {
              type: 'button', className: 'od-btn od-btn-primary od-gate-install',
              disabled: !canInstall,
              'aria-busy': running ? 'true' : undefined,
              onClick: onInstall,
            }, actionLabel),
            h('button', {
              type: 'button', className: 'od-btn od-gate-recheck',
              disabled: running,
              onClick: onRetry,
            }, '重新检查已安装状态'),
          ),
          h('p', { className: 'od-gate-note' }, needsCli
            ? '安装会创建一个用户目录下的独立 Python 运行环境并安装同版本 OmicsDS CLI，同时把随插件打包的 Skill 备份旧目录后复制到用户技能目录；无需管理员权限，不会改动你的本地数据。需要系统已安装 Python 3.10 或更高版本。'
            : '安装会把随插件打包的 Skill 备份旧目录后复制到用户技能目录；无需管理员权限，不会改动你的本地数据或现有 CLI。'),
          h('div', { className: 'od-gate-links' },
            h('a', { href: 'https://www.python.org/downloads/', target: '_blank', rel: 'noreferrer noopener' }, '安装 Python'),
            h('a', { href: 'https://www.gnu.org/licenses/gpl-3.0.html', target: '_blank', rel: 'noreferrer noopener' }, 'GNU GPLv3 许可'),
          ),
        ),
      );
    }

    function VersionUpdatePanel({ updateCheck, componentStatus, onRefresh }) {
      const statusData = componentStatus.data || {};
      const cli = statusData.cli || {};
      const skill = statusData.skill || {};
      const loading = updateCheck.status === 'loading' || updateCheck.status === 'idle';
      const data = updateCheck.status === 'ready' ? updateCheck.data : null;
      const pluginVersion = statusData.plugin_version || data?.plugin_version || '—';
      const componentsReady = Boolean(statusData.ready);
      const cliDetail = cli.found
        ? `v${cli.version || '未知'}${cli.matches ? ' · 与插件一致' : ` · 与插件 v${pluginVersion} 不一致`}${cli.auto_update_skipped ? ' · 开发/自定义安装，自动更新已跳过' : ''}`
        : '未安装';
      const skillDetail = skill.found
        ? `v${skill.version || '未知'}${skill.matches ? ' · 与插件一致' : ` · 与插件 v${pluginVersion} 不一致`}`
        : '未安装';
      return h('div', { className: 'od-update-panel' },
        h('p', { className: 'od-update-sub' }, '插件、CLI 与 Skill 使用同一版本号发布。点击版本按钮时会检查一次更新；插件本身的更新由 DSH 插件列表完成，CLI 与 Skill 由本插件在确认后同步安装。'),
        h('div', { className: 'od-update-cards' },
          h('div', { className: 'od-update-card' }, h('span', { className: 'od-update-card-k' }, 'OmicsDS 插件'), h('span', { className: 'od-update-card-v' }, `v${pluginVersion}${data?.latest && data.plugin_update_available ? ` → 可更新至 v${data.latest.version}` : ''}`)),
          h('div', { className: 'od-update-card' }, h('span', { className: 'od-update-card-k' }, '当前 DSH'), h('span', { className: 'od-update-card-v' }, data?.dsh_version || statusData.dsh_version || '版本未知')),
          h('div', { className: 'od-update-card' }, h('span', { className: 'od-update-card-k' }, 'OmicsDS CLI'), h('span', { className: 'od-update-card-v' }, cliDetail)),
          h('div', { className: 'od-update-card' }, h('span', { className: 'od-update-card-k' }, 'OmicsDS Skill'), h('span', { className: 'od-update-card-v' }, skillDetail)),
        ),
        loading ? h('p', { className: 'od-update-result' }, '正在检查更新…')
          : updateCheck.status === 'error' ? h('p', { className: 'od-update-result od-update-result-error', role: 'alert' }, `检查更新失败：${updateCheck.error || '未知错误'}`)
            : data ? (data.plugin_update_available && data.latest
              ? h('p', { className: 'od-update-result od-update-result-update' }, `发现兼容当前 DSH ${data.dsh_version} 的新版本 v${data.latest.version}。请前往 DSH 的 Plugins → Installed（或 Discover 插件市场）更新 OmicsDS 插件；插件更新后，首次打开会要求把 CLI 与 Skill 同步更新到新版本。`)
              : componentsReady
                ? h('p', { className: 'od-update-result' }, `当前插件 v${pluginVersion} 已是最新兼容版本（DSH ${data.dsh_version}），CLI 与 Skill 版本与插件一致。`)
                : h('p', { className: 'od-update-result od-update-result-update' }, `当前插件 v${pluginVersion} 已是最新兼容版本（DSH ${data.dsh_version}），但 CLI 或 Skill 尚未与插件版本同步；请返回主界面按提示完成安装。`))
              : h('p', { className: 'od-update-result' }, '尚未检查更新。'),
        h('div', { className: 'od-update-actions' },
          h('button', { type: 'button', className: 'od-btn', onClick: onRefresh, disabled: loading }, loading ? '正在检查…' : '重新检查更新'),
        ),
        h('p', { className: 'od-gate-note' }, '插件本身的更新请在 DSH 的 Plugins → Installed（npm 安装副本会在打开列表时检查 registry 更新）或 Discover 中完成，本插件不会替换自己的运行文件；CLI 与 Skill 不会自动替换，只有你确认后才会安装。'),
      );
    }

    function Panel({ pickDirectory }) {
      const [state, setState] = React.useState(() => ({ loading: !catalogMemory, error: null, catalog: catalogMemory }));
      const [libraryScope, setLibraryScope] = React.useState(() => savedView?.libraryScope || 'all');
      const [query, setQuery] = React.useState(() => savedView?.query || '');
      const [filters, setFilters] = React.useState(() => savedView?.filters || { dataType: '', species: '' });
      const [category, setCategory] = React.useState(() => savedView?.category || 'all');
      const [sort, setSort] = React.useState(() => savedView?.sort || { key: 'updated_at', dir: -1 });
      const [selectedKey, setSelectedKey] = React.useState(() => savedView?.selectedKey || null);
      const [detailSection, setDetailSection] = React.useState(() => savedView?.detailSection || 'overview');
      const [dialog, setDialog] = React.useState(null);
      const [form, setForm] = React.useState({ path: '', name: '' });
      const [nameAuto, setNameAuto] = React.useState(true);
      const [pathProbing, setPathProbing] = React.useState(false);
      const [renameId, setRenameId] = React.useState('');
      const [renameName, setRenameName] = React.useState('');
      const [renameBusy, setRenameBusy] = React.useState(false);
      const renameRequestRef = React.useRef(false);
      const [confirming, setConfirming] = React.useState(false);
      const [picking, setPicking] = React.useState(false);
      const [dialogError, setDialogError] = React.useState('');
      const [busy, setBusy] = React.useState(false);
      const [toast, setToast] = React.useState(null);
      const [background, setBackground] = React.useState(null);
      const backgroundRef = React.useRef(null);
      const refreshRequestRef = React.useRef(false);
      const autoFailureRef = React.useRef(false);
      const pendingScopeRef = React.useRef(null);
      const [editOpen, setEditOpen] = React.useState(() => Boolean(savedView?.editOpen && savedView?.selectedKey));
      const [editForm, setEditForm] = React.useState(() => savedView?.editForm || { title: '', data_type: '', assay: '', species: '', tags: '', summary_short: '', summary: '' });
      const [editNewType, setEditNewType] = React.useState(() => Boolean(savedView?.editNewType));
      const [editError, setEditError] = React.useState('');
      const [editBusy, setEditBusy] = React.useState(false);
      const initialJobs = Array.isArray(catalogMemory?.download_jobs) ? catalogMemory.download_jobs : [];
      const [downloadJobs, setDownloadJobs] = React.useState(() => initialJobs);
      const downloadJobsRef = React.useRef(initialJobs);
      const initialPendingWrites = Array.isArray(catalogMemory?.pending_writes) ? catalogMemory.pending_writes : [];
      const [pendingWriteJobs, setPendingWriteJobs] = React.useState(() => initialPendingWrites);
      const pendingWriteJobsRef = React.useRef(initialPendingWrites);
      const [writeModalOpen, setWriteModalOpen] = React.useState(false);
      const [writeAction, setWriteAction] = React.useState(null);
      const [writeError, setWriteError] = React.useState('');
      const [writeConfirm, setWriteConfirm] = React.useState(null);
      const writeDialogRef = React.useRef(null);
      const pendingWritesButtonRef = React.useRef(null);
      const writeAutoOpenCheckedRef = React.useRef(false);
      const writeWasOpenRef = React.useRef(false);
      const downloadStartingRef = React.useRef(false);
      const [downloadAction, setDownloadAction] = React.useState(null);
      const [downloadPanelOpen, setDownloadPanelOpen] = React.useState(false);
      const downloadPanelRef = React.useRef(null);
      const [actionDialog, setActionDialog] = React.useState(null);
      const [actionBusy, setActionBusy] = React.useState(false);
      const [aboutOpen, setAboutOpen] = React.useState(false);
      const [aboutView, setAboutView] = React.useState('home');
      const [introTab, setIntroTab] = React.useState('concept');
      const [tipPlatform, setTipPlatform] = React.useState('alipay');
      const [tipAmount, setTipAmount] = React.useState(null);
      const [aboutInfo, setAboutInfo] = React.useState({ status: 'idle', data: null });
      const [feedbackKind, setFeedbackKind] = React.useState('bug');
      const [feedbackTitle, setFeedbackTitle] = React.useState('');
      const [feedbackDetails, setFeedbackDetails] = React.useState('');
      const [feedbackError, setFeedbackError] = React.useState('');
      const [snowEggOn, setSnowEggOn] = React.useState(readSnowEggOn);
      const [aboutEggClicked, setAboutEggClicked] = React.useState(readAboutEggClicked);
      const [componentStatus, setComponentStatus] = React.useState(() => componentStatusMemory || { status: 'loading', data: null, error: '' });
      const [componentJob, setComponentJob] = React.useState(() => componentJobMemory || null);
      const [updateCheck, setUpdateCheck] = React.useState(() => updateCheckMemory || { status: 'idle', data: null, error: '' });
      const [gatePassedVersion, setGatePassedVersion] = React.useState(() => {
        if (!gatePassedVersionMemory) gatePassedVersionMemory = readGatePassedVersion();
        return gatePassedVersionMemory;
      });
      const addDialogRef = React.useRef(null);
      const actionDialogRef = React.useRef(null);
      const aboutDialogRef = React.useRef(null);
      const aboutButtonRef = React.useRef(null);
      const aboutBackRef = React.useRef(null);
      const aboutReturnFocusRef = React.useRef('privacy');
      const currentPluginVersion = componentStatus.data?.plugin_version || '';
      const componentsAligned = componentStatus.status === 'ready' && Boolean(componentStatus.data?.ready);
      const gateReady = gateAllowsMain({
        pluginVersion: currentPluginVersion,
        passedVersion: gatePassedVersion,
        aligned: componentsAligned,
      });
      const viewKey = editOpen && selectedKey ? `edit:${selectedKey}` : selectedKey ? `view:${selectedKey}` : 'list';
      const mainScrollRestorePendingRef = React.useRef(true);
      const componentJobRunning = Boolean(componentJob && ['running', 'queued'].includes(componentJob.status));
      const componentJobId = componentJob?.id || '';
      const updateAvailable = updateCheck.status !== 'idle' && Boolean(updateCheck.data?.plugin_update_available);
      const recordGatePassed = React.useCallback((version) => {
        if (!version) return;
        gatePassedVersionMemory = version;
        writeGatePassedVersion(version);
        setGatePassedVersion((prev) => (prev === version ? prev : version));
      }, []);
      const refreshComponentStatus = React.useCallback(async () => {
        setComponentStatus((s) => ({ status: 'loading', data: s.data, error: '' }));
        try {
          const data = await api('/components/status');
          if (data && data.ready && data.plugin_version) recordGatePassed(data.plugin_version);
          setComponentStatus({ status: 'ready', data, error: '' });
          if (data && data.install_job) setComponentJob(data.install_job);
          return data;
        } catch (err) {
          setComponentStatus((s) => ({ status: 'error', data: s.data, error: err?.message || String(err) }));
          return null;
        }
      }, [recordGatePassed]);
      const startComponentInstall = React.useCallback(async () => {
        try {
          const result = await api('/components/install', { method: 'POST' });
          if (result?.job) setComponentJob(result.job);
          else setComponentJob({ status: 'failed', error: 'Host 未返回安装任务', message: '安装失败' });
        } catch (err) {
          setComponentJob({ status: 'failed', error: err?.message || String(err), message: '安装失败' });
        }
      }, []);
      const refreshUpdateCheck = React.useCallback(async () => {
        setUpdateCheck((s) => ({ status: 'loading', data: s.data, error: '' }));
        try {
          const data = await api('/updates/check');
          setUpdateCheck({ status: 'ready', data, error: '' });
          return data;
        } catch (err) {
          setUpdateCheck((s) => ({ status: 'error', data: s.data, error: err?.message || String(err) }));
          return null;
        }
      }, []);
      const closeAbout = React.useCallback(() => {
        setAboutOpen(false);
        setAboutView('home');
        setIntroTab('concept');
        setTipPlatform('alipay');
        setTipAmount(null);
        setFeedbackKind('bug');
        setFeedbackTitle('');
        setFeedbackDetails('');
        setFeedbackError('');
        requestAnimationFrame(() => {
          const trigger = aboutButtonRef.current;
          if (trigger && trigger.isConnected && typeof trigger.focus === 'function') {
            try { trigger.focus({ preventScroll: true }); } catch { /* best effort */ }
          }
        });
      }, []);
      const openAbout = React.useCallback(() => {
        setDownloadPanelOpen(false);
        setAboutView('home');
        setIntroTab('concept');
        setTipPlatform('alipay');
        setTipAmount(null);
        setAboutInfo({ status: 'idle', data: null });
        setAboutOpen(true);
      }, []);
      const openAboutView = React.useCallback((view) => {
        aboutReturnFocusRef.current = view;
        setFeedbackError('');
        if (view === 'intro') setIntroTab('concept');
        if (view === 'tip') { setTipPlatform('alipay'); setTipAmount(null); }
        setAboutView(view);
      }, []);
      const openUpdateView = React.useCallback(() => {
        openAboutView('update');
        refreshComponentStatus();
        refreshUpdateCheck();
      }, [openAboutView, refreshComponentStatus, refreshUpdateCheck]);
      const openThanksEgg = React.useCallback(() => {
        writeAboutEggClicked();
        setAboutEggClicked(true);
        openAboutView('thanks');
      }, [openAboutView]);
      const backToAbout = React.useCallback(() => {
        const returnTo = aboutReturnFocusRef.current === 'thanks' ? 'tip'
          : aboutReturnFocusRef.current === 'update' ? 'version'
            : aboutReturnFocusRef.current;
        setFeedbackError('');
        setAboutView('home');
        requestAnimationFrame(() => {
          const target = aboutDialogRef.current?.querySelector(`[data-about-action="${returnTo}"]`);
          if (target && typeof target.focus === 'function') {
            try { target.focus({ preventScroll: true }); } catch { /* best effort */ }
          }
        });
      }, []);
      const backToThanks = React.useCallback(() => {
        setFeedbackError('');
        setAboutView('thanks');
      }, []);
      useDialogFocus(Boolean(dialog), addDialogRef);
      useDialogFocus(Boolean(actionDialog), actionDialogRef);
      useDialogFocus(Boolean(writeModalOpen), writeDialogRef);
      useDialogFocus(Boolean(aboutOpen), aboutDialogRef);
      const mainRef = React.useRef(null);
      const editWasOpenRef = React.useRef(false);
      const listScrollRef = React.useRef(Number(savedView?.listScrollTop) || 0);
      const restoreListScrollRef = React.useRef(Boolean(savedView?.listScrollTop && !savedView?.selectedKey));

      React.useEffect(() => {
        const wasOpen = editWasOpenRef.current;
        editWasOpenRef.current = editOpen;
        if (!wasOpen || editOpen || !selectedKey) return undefined;
        const raf = requestAnimationFrame(() => {
          const trigger = mainRef.current?.querySelector('[data-action="edit-dataset"]');
          if (trigger && typeof trigger.focus === 'function') trigger.focus({ preventScroll: true });
        });
        return () => cancelAnimationFrame(raf);
      }, [editOpen, selectedKey]);

      React.useEffect(() => {
        if (!downloadPanelOpen || typeof document === 'undefined') return undefined;
        const wrapper = downloadPanelRef.current;
        const trigger = wrapper?.querySelector('.od-downloadbtn');
        const timer = setTimeout(() => {
          const panel = document.getElementById('od-download-panel');
          const target = panel?.querySelector('button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])');
          if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
        }, 0);
        return () => {
          clearTimeout(timer);
          const panel = document.getElementById('od-download-panel');
          const activeElement = document.activeElement;
          const focusInside = Boolean(panel && activeElement && panel.contains(activeElement));
          if (trigger && typeof trigger.focus === 'function'
            && (!activeElement || activeElement === document.body || focusInside)) {
            try { trigger.focus({ preventScroll: true }); } catch { /* best effort */ }
          }
        };
      }, [downloadPanelOpen]);

      React.useEffect(() => {
        if (!aboutOpen) return undefined;
        let cancelled = false;
        const request = new AbortController();
        const timer = setTimeout(() => request.abort(), ABOUT_HEALTH_TIMEOUT_MS);
        setAboutInfo({ status: 'loading', data: null });
        api('/health', { signal: request.signal }).then((data) => {
          if (!cancelled) setAboutInfo({ status: 'ready', data });
        }).catch(() => {
          if (!cancelled) setAboutInfo({ status: 'error', data: null });
        }).finally(() => clearTimeout(timer));
        return () => {
          cancelled = true;
          clearTimeout(timer);
          request.abort();
        };
      }, [aboutOpen]);

      React.useEffect(() => {
        if (!aboutOpen) return undefined;
        const onKey = (e) => { if (e.key === 'Escape') closeAbout(); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, [aboutOpen, closeAbout]);

      React.useEffect(() => {
        if (!aboutOpen || aboutView === 'home') return undefined;
        const raf = requestAnimationFrame(() => {
          const target = aboutBackRef.current;
          if (target && typeof target.focus === 'function') {
            try { target.focus({ preventScroll: true }); } catch { /* best effort */ }
          }
        });
        return () => cancelAnimationFrame(raf);
      }, [aboutOpen, aboutView]);

      React.useEffect(() => {
        // Open once per mount when the first loaded catalog already has pending
        // write operations. Cached memory may be one poll behind the Host, so
        // wait for the first non-empty pending list, then never auto-open again.
        if (writeAutoOpenCheckedRef.current || aboutOpen || !state.catalog || pendingWriteJobs.length === 0) return;
        writeAutoOpenCheckedRef.current = true;
        setWriteModalOpen(true);
      }, [state.catalog, pendingWriteJobs.length, aboutOpen]);

      React.useEffect(() => {
        if (!writeModalOpen) return undefined;
        const onKey = (e) => {
          if (e.key !== 'Escape' || writeAction) return;
          if (writeConfirm) {
            setWriteConfirm(null);
            setWriteError('');
            return;
          }
          setWriteError('');
          setWriteModalOpen(false);
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, [writeModalOpen, writeAction, writeConfirm]);

      React.useEffect(() => {
        if (!writeModalOpen || !writeConfirm) return undefined;
        // Destructive confirmation always starts on the safe "返回" button.
        const timer = setTimeout(() => {
          const safe = writeDialogRef.current?.querySelector('[data-write-safe="true"]');
          if (safe && typeof safe.focus === 'function') safe.focus({ preventScroll: true });
        }, 0);
        return () => clearTimeout(timer);
      }, [writeModalOpen, writeConfirm]);

      React.useEffect(() => {
        if (writeModalOpen && !writeAction && !writeConfirm && pendingWriteJobs.length === 0) {
          setWriteModalOpen(false);
        }
      }, [writeModalOpen, pendingWriteJobs.length, writeAction, writeConfirm]);

      React.useEffect(() => {
        const wasOpen = writeWasOpenRef.current;
        writeWasOpenRef.current = writeModalOpen;
        if (!wasOpen || writeModalOpen) return undefined;
        const raf = requestAnimationFrame(() => {
          const trigger = pendingWritesButtonRef.current;
          if (trigger && trigger.isConnected && typeof trigger.focus === 'function') {
            try { trigger.focus({ preventScroll: true }); } catch { /* best effort */ }
          }
        });
        return () => cancelAnimationFrame(raf);
      }, [writeModalOpen]);

      const applyPendingWrites = React.useCallback((items) => {
        const next = Array.isArray(items) ? items : [];
        pendingWriteJobsRef.current = next;
        setPendingWriteJobs(next);
        if (catalogMemory) catalogMemory = { ...catalogMemory, pending_writes: next };
      }, []);

      const applyDownloadJobs = React.useCallback((jobs) => {
        const next = Array.isArray(jobs) ? jobs : [];
        const previousJobs = downloadJobsRef.current || [];
        downloadJobsRef.current = next;
        setDownloadJobs(next);
        if (catalogMemory) catalogMemory = { ...catalogMemory, download_jobs: next };
        const message = downloadJobsChangeToast(previousJobs, next);
        if (message) setToast(message);
      }, []);

      const applyBackground = React.useCallback((job) => {
        const prev = backgroundRef.current;
        if (!job) {
          backgroundRef.current = null;
          setBackground(null);
          return;
        }
        const prevId = prev?.id || null;
        const prevStatus = prev?.status || null;
        backgroundRef.current = job;
        setBackground(job);
        if (job.status !== 'done' && job.status !== 'failed') return;
        const tracked = job.id ? pendingWrites.get(job.id) : null;
        const trackedTerminal = Boolean(tracked && tracked.kind === job.kind);
        const finishedNow = (prevId === job.id && prevStatus === 'running')
          || (prevId !== null && prevId !== job.id)
          || trackedTerminal;
        if (!finishedNow) return;
        if (trackedTerminal) pendingWrites.delete(job.id);
        if (job.status === 'failed') {
          if (job.kind === 'create' || job.kind === 'register') pendingScopeRef.current = null;
          if (['edit', 'rename', 'create', 'register', 'delete-content', 'delete-dataset'].includes(job.kind)) {
            api('/catalog').then((fresh) => {
              if (fresh && Array.isArray(fresh.libraries)) rememberCatalog(fresh);
            }).catch(() => {});
          }
          const automatic = job.reason === 'auto' || job.reason === 'followup' || job.reason === 'initial';
          if (automatic && autoFailureRef.current) return;
          if (automatic) autoFailureRef.current = true;
          if (automatic) setToast(`后台刷新失败：${job.error || '未知错误'}（稍后自动重试）`);
          else setToast(`${backgroundFailureLabel(job)}：${job.error || '未知错误'}`);
          return;
        }
        autoFailureRef.current = false;
        if ((job.kind === 'create' || job.kind === 'register' || (job.kind === 'refresh' && job.reason === 'register')) && job.output_library_id) {
          pendingScopeRef.current = job.output_library_id;
        }
        if (job.kind === 'refresh') setToast(job.reason === 'register' ? '后台扫描完成' : '后台目录已刷新');
        else if (job.kind === 'edit') setToast('已保存');
        else if (job.kind === 'rename') setToast('已重命名');
        else if (job.kind === 'create') setToast('库已创建');
        else if (job.kind === 'register') setToast('库已登记');
        else if (job.kind === 'index') setToast('后台索引已更新');
        else if (job.kind === 'delete-dataset') setToast('数据集已移入回收站');
        else if (job.kind === 'delete-content') setToast('本地内容已删除');
        else if (job.kind === 'restore') setToast('数据集已恢复，可重新下载内容');
        else if (job.kind === 'trash-purge') setToast('回收站已清空');
      }, []);

      const rememberCatalog = React.useCallback((catalog) => {
        catalogMemory = catalog;
        catalogRevision = catalog.revision || null;
        if (catalog && Object.prototype.hasOwnProperty.call(catalog, 'background')) applyBackground(catalog.background);
        if (catalog && Array.isArray(catalog.download_jobs)) applyDownloadJobs(catalog.download_jobs);
        if (catalog) applyPendingWrites(Array.isArray(catalog.pending_writes) ? catalog.pending_writes : []);
        setState({ loading: false, error: null, catalog });
        const pending = pendingScopeRef.current;
        if (pending && Array.isArray(catalog?.libraries) && catalog.libraries.some((lib) => lib.id === pending)) {
          pendingScopeRef.current = null;
          setLibraryScope(pending);
          setSelectedKey(null);
        }
      }, [applyBackground, applyDownloadJobs, applyPendingWrites]);

      const load = React.useCallback(async (refresh = false) => {
        if (!refresh && catalogMemory) {
          setState({ loading: false, error: null, catalog: catalogMemory });
          return true;
        }
        if (!refresh && catalogRequest) {
          try {
            const catalog = await catalogRequest;
            rememberCatalog(catalog);
            return true;
          } catch (err) {
            setState((s) => ({ ...s, loading: false, error: err.message || String(err), catalog: s.catalog || catalogMemory }));
            return false;
          }
        }
        if (refresh || !catalogMemory) setState((s) => ({ ...s, loading: true }));
        const request = api(refresh ? '/catalog/refresh' : '/catalog', refresh ? { method: 'POST' } : undefined);
        if (!refresh) catalogRequest = request;
        try {
          const catalog = await request;
          rememberCatalog(catalog);
          return true;
        } catch (err) {
          setState((s) => ({ ...s, loading: false, error: err.message || String(err), catalog: s.catalog || catalogMemory }));
          return false;
        } finally {
          if (catalogRequest === request) catalogRequest = null;
        }
      }, [rememberCatalog]);

      React.useEffect(() => { load(false); }, [load]);
      React.useEffect(() => { refreshComponentStatus(); }, [refreshComponentStatus]);
      React.useEffect(() => {
        if (componentStatus.status === 'ready' && componentStatus.data) componentStatusMemory = componentStatus;
      }, [componentStatus]);
      React.useEffect(() => {
        if (componentStatus.status === 'ready' && componentStatus.data?.ready) {
          recordGatePassed(componentStatus.data.plugin_version);
        }
      }, [componentStatus, recordGatePassed]);
      React.useEffect(() => {
        if (componentJob) componentJobMemory = componentJob;
      }, [componentJob]);
      React.useEffect(() => {
        if (updateCheck.status === 'ready' || updateCheck.status === 'error') updateCheckMemory = updateCheck;
      }, [updateCheck]);
      React.useEffect(() => {
        if (!componentJobRunning) return undefined;
        let cancelled = false;
        let timer = null;
        const poll = async () => {
          try {
            const data = await api('/components/status');
            if (cancelled) return;
            if (data && data.ready && data.plugin_version) recordGatePassed(data.plugin_version);
            setComponentStatus({ status: 'ready', data, error: '' });
            if (data && data.install_job) {
              setComponentJob(data.install_job);
              if (!['running', 'queued'].includes(data.install_job.status)) return;
            }
            timer = setTimeout(poll, 700);
          } catch {
            if (!cancelled) timer = setTimeout(poll, 1200);
          }
        };
        timer = setTimeout(poll, 500);
        return () => {
          cancelled = true;
          clearTimeout(timer);
        };
      }, [componentJobRunning, componentJobId, recordGatePassed]);
      React.useEffect(() => {
        if (!gateReady || updateCheck.status !== 'idle') return;
        refreshUpdateCheck();
      }, [gateReady, updateCheck.status, refreshUpdateCheck]);
      React.useEffect(() => {
        if (gateReady || !aboutOpen) return;
        setAboutOpen(false);
        setAboutView('home');
        setIntroTab('concept');
        setTipPlatform('alipay');
        setTipAmount(null);
      }, [gateReady, aboutOpen]);
      React.useEffect(() => {
        let stopped = false;
        let timer = null;
        const schedule = (delay = 2500) => {
          if (!stopped) timer = setTimeout(check, delay);
        };
        const check = async () => {
          if (stopped || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return;
          try {
            const status = await api('/catalog/poll');
            if (stopped) return;
            if (Object.prototype.hasOwnProperty.call(status, 'background')) applyBackground(status.background);
            if (Array.isArray(status.download_jobs)) applyDownloadJobs(status.download_jobs);
            applyPendingWrites(Array.isArray(status.pending_writes) ? status.pending_writes : []);
            if (status.changed && status.datasets) rememberCatalog(status);
            else if (status.revision && status.revision !== catalogRevision) {
              const fresh = await api('/catalog');
              if (!stopped) rememberCatalog(fresh);
            }
          } catch {
            /* transient poll failure: keep current view and retry */
          }
          schedule();
        };
        const onVisibility = () => {
          if (document.visibilityState === 'visible' && !stopped) {
            clearTimeout(timer);
            check();
          }
        };
        timer = setTimeout(check, 700);
        document.addEventListener('visibilitychange', onVisibility);
        return () => {
          stopped = true;
          clearTimeout(timer);
          document.removeEventListener('visibilitychange', onVisibility);
        };
      }, [rememberCatalog, applyBackground, applyDownloadJobs, applyPendingWrites]);
      React.useEffect(() => {
        savedView = {
          libraryScope, query, filters, category, sort, selectedKey, detailSection, editOpen, editForm, editNewType,
          listScrollTop: listScrollRef.current,
        };
      }, [libraryScope, query, filters, category, sort, selectedKey, detailSection, editOpen, editForm, editNewType]);
      React.useLayoutEffect(() => {
        if (!gateReady || selectedKey || !restoreListScrollRef.current) return undefined;
        const apply = () => {
          if (mainRef.current) {
            mainRef.current.scrollTop = listScrollRef.current;
            restoreListScrollRef.current = false;
          }
        };
        apply();
        let raf2 = null;
        const raf1 = requestAnimationFrame(() => {
          apply();
          raf2 = requestAnimationFrame(apply);
        });
        return () => {
          cancelAnimationFrame(raf1);
          if (raf2 !== null) cancelAnimationFrame(raf2);
        };
      }, [selectedKey, gateReady]);
      React.useLayoutEffect(() => {
        if (!gateReady || !mainScrollRestorePendingRef.current) return undefined;
        const saved = savedMainScroll;
        if (!saved || saved.viewKey !== viewKey || viewKey === 'list') {
          mainScrollRestorePendingRef.current = false;
          return undefined;
        }
        const apply = () => {
          if (mainRef.current) {
            mainRef.current.scrollTop = saved.top;
            mainScrollRestorePendingRef.current = false;
          }
        };
        apply();
        let raf2 = null;
        const raf1 = requestAnimationFrame(() => {
          apply();
          raf2 = requestAnimationFrame(apply);
        });
        return () => {
          cancelAnimationFrame(raf1);
          if (raf2 !== null) cancelAnimationFrame(raf2);
        };
      }, [gateReady, viewKey]);
      React.useEffect(() => {
        if (!toast) return undefined;
        const t = setTimeout(() => setToast(null), 3500);
        return () => clearTimeout(t);
      }, [toast]);
      React.useEffect(() => {
        if (!dialog) return undefined;
        const onKey = (e) => { if (e.key === 'Escape' && !busy) setDialog(null); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, [dialog, busy]);
      React.useEffect(() => {
        if (!dialog || confirming) return undefined;
        const pathText = form.path.trim();
        if (!nameAuto) {
          setPathProbing(false);
          return undefined;
        }
        if (!pathText) {
          setPathProbing(false);
          if (form.name) setForm((f) => ({ ...f, name: '' }));
          return undefined;
        }
        if (dialog === 'create') {
          setPathProbing(false);
          const suggested = folderNameOf(pathText);
          if (suggested && form.name !== suggested) setForm((f) => ({ ...f, name: suggested }));
          return undefined;
        }
        let cancelled = false;
        setPathProbing(true);
        const timer = setTimeout(async () => {
          let suggested = folderNameOf(pathText);
          try {
            const info = await api('/library/inspect', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ path: pathText }),
            });
            if (cancelled) return;
            if (info && info.is_library && info.marker && info.marker.name) {
              suggested = String(info.marker.name).trim() || suggested;
            }
          } catch {
            /* fall back to the folder name when inspection fails */
          }
          if (cancelled) return;
          if (suggested) setForm((f) => ({ ...f, name: suggested }));
          setPathProbing(false);
        }, 220);
        return () => {
          cancelled = true;
          clearTimeout(timer);
          setPathProbing(false);
        };
      }, [dialog, confirming, form.path, nameAuto]);
      React.useEffect(() => {
        if (!actionDialog) return undefined;
        const onKey = (e) => { if (e.key === 'Escape' && !actionBusy) setActionDialog(null); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, [actionDialog, actionBusy]);
      React.useEffect(() => {
        if (!downloadPanelOpen) return undefined;
        const onDown = (e) => {
          if (downloadPanelRef.current && !downloadPanelRef.current.contains(e.target)) setDownloadPanelOpen(false);
        };
        const onKey = (e) => { if (e.key === 'Escape') setDownloadPanelOpen(false); };
        document.addEventListener('mousedown', onDown);
        window.addEventListener('keydown', onKey);
        return () => {
          document.removeEventListener('mousedown', onDown);
          window.removeEventListener('keydown', onKey);
        };
      }, [downloadPanelOpen]);
      const cat = state.catalog || { libraries: [], datasets: [], assets: [], duplicates: [], warnings: [] };
      const datasets = cat.datasets || [];
      const libraries = cat.libraries || [];
      React.useEffect(() => {
        if (state.catalog && libraryScope !== 'all' && !libraries.some((l) => l.id === libraryScope)) setLibraryScope('all');
      }, [state.catalog, libraryScope, libraries]);
      const selected = React.useMemo(() => datasets.find((d) => `${d.library_id}::${d.dataset_id}` === selectedKey) || null, [datasets, selectedKey]);
      React.useEffect(() => {
        if (state.catalog && selectedKey && !selected) {
          setSelectedKey(null);
          setEditOpen(false);
        }
      }, [state.catalog, selectedKey, selected]);
      if (!gateReady) {
        if (componentStatus.status === 'loading' && !componentStatus.data) {
          return h('div', { className: 'od-root od-gate-root' },
            h('div', { className: 'od-gate-boot', role: 'status', 'aria-live': 'polite' }, '正在检查本机组件状态…'),
          );
        }
        return h('div', { className: 'od-root od-gate-root' },
          h(OnboardingGate, {
            status: componentStatus,
            job: componentJob,
            onInstall: startComponentInstall,
            onRetry: refreshComponentStatus,
          }),
        );
      }
      const totalSize = datasets.reduce((n, d) => n + (Number(d.size_gib) || 0), 0);
      const onlineCount = libraries.filter((l) => l.online).length;
      const offline = libraries.filter((l) => !l.online);
      const dupCount = (cat.duplicates || []).length;
      const dataTypeSuggestions = Array.from(new Set(datasets.map(datasetTypeOf).filter(Boolean))).sort((a, b) => a.localeCompare(b, 'zh-CN'));
      const speciesSuggestions = Array.from(new Set(datasets.flatMap((d) => speciesNames(d.species)))).sort((a, b) => a.localeCompare(b, 'en'));
      let hud;
      if (!state.catalog && state.loading) hud = '正在读取本地目录…';
      else if (libraries.length) {
        const onlineText = onlineCount === libraries.length ? `${libraries.length} 个库在线` : `${onlineCount}/${libraries.length} 个库在线`;
        hud = `${onlineText} · ${datasets.length} 个数据集${totalSize > 0 ? ` · 约 ${totalSize.toFixed(2)} GiB` : ''}`;
      } else hud = '尚未登记本地库';
      const backgroundRunning = background?.status === 'running';
      const openDialog = (mode) => {
        setDialogError('');
        setConfirming(false);
        setPicking(false);
        setPathProbing(false);
        setNameAuto(true);
        setForm({ path: '', name: '' });
        if (!renameRequestRef.current) {
          setRenameId('');
          setRenameName('');
        }
        setDialog(mode);
      };

      const switchDialogMode = (mode) => {
        if (busy || picking || confirming) return;
        setDialogError('');
        setPicking(false);
        setDialog(mode);
        if (mode === 'create' && !form.name.trim()) {
          const pathText = form.path.trim();
          if (pathText) setForm((f) => ({ ...f, name: folderNameOf(pathText) }));
        }
      };

      const startRename = (libraryId) => {
        if (renameRequestRef.current) return;
        const target = libraries.find((l) => l.id === libraryId) || null;
        if (!target) { setToast('找不到该库，请刷新后重试'); return; }
        if (!target.online) { setToast('库离线，无法修改显示名称'); return; }
        setRenameId(target.id);
        setRenameName(target.name || target.id || '');
      };

      const cancelRename = () => {
        if (renameRequestRef.current) return;
        setRenameId('');
        setRenameName('');
      };

      const submitRename = async (libraryId) => {
        if (renameRequestRef.current) return false;
        const targetId = String(libraryId || renameId || '').trim();
        const newName = String(renameName || '').trim();
        const target = libraries.find((l) => l.id === targetId) || null;
        if (!target) { setToast('找不到要重命名的库，请刷新后重试'); return false; }
        if (!target.online) { setToast('库离线，无法修改显示名称'); return false; }
        if (!newName) { setToast('库显示名称不能为空'); return false; }
        if (newName === String(target.name || target.id || '').trim()) {
          setRenameId('');
          setRenameName('');
          return true;
        }
        renameRequestRef.current = true;
        setRenameBusy(true);
        try {
          const result = await api('/library/rename', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ library_id: targetId, name: newName }),
          });
          rememberWriteAccepted(result, 'rename');
          const optimistic = withLibraryName(catalogMemory || state.catalog, targetId, newName);
          if (optimistic) rememberCatalog({ ...optimistic, background: result.background ?? optimistic.background });
          else if (result.background) applyBackground(result.background);
          setRenameId('');
          setRenameName('');
          return true;
        } catch (err) {
          setToast(`无法重命名：${err?.message || String(err)}`);
          return false;
        } finally {
          renameRequestRef.current = false;
          setRenameBusy(false);
        }
      };

      const chooseFolder = async () => {
        if (busy || picking) return;
        if (typeof pickDirectory !== 'function') { setDialogError('当前环境不支持文件夹选择，请手动填写路径'); return; }
        setPicking(true);
        setDialogError('');
        try {
          const chosen = await pickDirectory();
          if (chosen) {
            const selectedPath = String(chosen).trim();
            if (selectedPath) {
              setForm((f) => ({ ...f, path: selectedPath }));
            }
          }
        } catch (err) {
          setDialogError(err?.message || String(err));
        } finally {
          setPicking(false);
        }
      };

      const submitLibrary = async (ev) => {
        ev.preventDefault();
        if (busy || picking || !dialog) return;
        const path = form.path.trim();
        const name = form.name.trim();
        if (!path) { setDialogError('请填写库根目录'); return; }
        if (dialog === 'register' && pathProbing) { setDialogError('正在读取已有库信息，请稍候'); return; }
        if (!name) { setDialogError('请填写库名称'); return; }
        // Creating is confirmed inside the same native-style dialog, not in a browser popup.
        if (dialog === 'create' && !confirming) { setDialogError(''); setConfirming(true); return; }
        setBusy(true);
        setDialogError('');
        try {
          const result = await api(`/library/${dialog}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ path, name }),
          });
          rememberWriteAccepted(result, dialog);
          if (result.background) applyBackground(result.background);
          setDialog(null);
        } catch (err) {
          setDialogError(err.message || String(err));
        } finally {
          setBusy(false);
        }
      };

      const openListDataset = (key) => {
        if (mainRef.current) listScrollRef.current = mainRef.current.scrollTop;
        setDetailSection('overview');
        setSelectedKey(key);
      };

      const backToList = () => {
        restoreListScrollRef.current = true;
        setDetailSection('overview');
        setSelectedKey(null);
      };

      const openDatasetById = (id) => {
        const d = datasets.find((x) => x.dataset_id === id);
        if (!d) { setToast(`未找到数据集：${id}`); return; }
        setDetailSection('overview');
        setSelectedKey(`${d.library_id}::${d.dataset_id}`);
      };

      const openEditor = (dataset) => {
        setEditForm(editValuesOf(dataset));
        setEditNewType(false);
        setEditError('');
        setEditOpen(true);
      };

      const submitEdit = async (ev) => {
        ev.preventDefault();
        if (editBusy || !selected) return;
        const changes = {
          title: editForm.title.trim(),
          data_type: editForm.data_type.trim(),
          assay: editForm.assay.trim(),
          species: editForm.species.trim(),
          tags: tagsFromText(editForm.tags),
          summary_short: editForm.summary_short.trim(),
          summary: editForm.summary.trim(),
        };
        if (!changes.title) { setEditError('请填写数据集名称'); return; }
        if (!changes.data_type) { setEditError('请填写数据类型；可以输入新的类型名称'); return; }
        const baselineForm = editValuesOf(selected);
        const baselineTags = tagsFromText(baselineForm.tags);
        const unchanged = ['title', 'data_type', 'assay', 'species', 'summary_short', 'summary'].every((key) => changes[key] === String(baselineForm[key] || '').trim())
          && JSON.stringify(changes.tags) === JSON.stringify(baselineTags);
        if (unchanged) {
          setEditOpen(false);
          setEditNewType(false);
          setEditError('');
          return;
        }
        setEditBusy(true);
        setEditError('');
        try {
          const result = await api('/dataset/update', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ library_id: selected.library_id, dataset_id: selected.dataset_id, changes }),
          });
          rememberWriteAccepted(result, 'edit');
          const optimistic = withDatasetEdit(
            catalogMemory || state.catalog,
            selected.library_id, selected.dataset_id, changes, new Date().toISOString(),
          );
          if (optimistic) rememberCatalog({ ...optimistic, background: result.background ?? optimistic.background });
          else if (result.background) applyBackground(result.background);
          setEditOpen(false);
          setEditNewType(false);
        } catch (err) {
          setEditError(err.message || String(err));
        } finally {
          setEditBusy(false);
        }
      };

      const openLocalFolder = async (dataset, componentId) => {
        if (!dataset?.library_online) { setToast('库当前离线，无法打开文件夹'); return; }
        try {
          await api('/open-folder', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              library_id: dataset.library_id,
              dataset_id: dataset.dataset_id,
              ...(componentId ? { component_id: componentId } : {}),
            }),
          });
          setToast(componentId ? '已打开组件所在文件夹' : '已打开数据文件夹');
        } catch (err) {
          setToast(`无法打开文件夹：${err?.message || String(err)}`);
        }
      };

      const startDownload = async (dataset, componentIds, all = false) => {
        if (downloadStartingRef.current || !dataset?.library_online) return;
        downloadStartingRef.current = true;
        try {
          const payload = { library_id: dataset.library_id, dataset_id: dataset.dataset_id };
          if (all) payload.all = true;
          else payload.component_ids = Array.isArray(componentIds) ? componentIds : [componentIds];
          const result = await api('/download', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          });
          if (Array.isArray(result.download_jobs)) applyDownloadJobs(result.download_jobs);
          setToast('已开始下载');
        } catch (err) {
          setToast(`无法开始下载：${err?.message || String(err)}`);
        } finally {
          downloadStartingRef.current = false;
        }
      };

      const retryDownload = async (jobId) => {
        if (downloadStartingRef.current) return;
        downloadStartingRef.current = true;
        setDownloadAction({ jobId, kind: 'retry' });
        try {
          const result = await api('/download/retry', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ job_id: jobId }),
          });
          if (Array.isArray(result.download_jobs)) applyDownloadJobs(result.download_jobs);
          setToast('已继续下载，未完成部分会从断点续传');
        } catch (err) {
          setToast(`无法重试下载：${err?.message || String(err)}`);
        } finally {
          downloadStartingRef.current = false;
          setDownloadAction(null);
        }
      };

      const pauseDownload = async (jobId) => {
        if (downloadStartingRef.current) return;
        downloadStartingRef.current = true;
        setDownloadAction({ jobId, kind: 'pause' });
        try {
          const result = await api('/download/pause', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ job_id: jobId }),
          });
          if (Array.isArray(result.download_jobs)) applyDownloadJobs(result.download_jobs);
          if (result.outcome === 'already_done') setToast(result.message || '下载已完成，无法再暂停');
          else setToast('下载已暂停，可稍后继续');
        } catch (err) {
          setToast(`无法暂停下载：${err?.message || String(err)}`);
        } finally {
          downloadStartingRef.current = false;
          setDownloadAction(null);
        }
      };

      const cancelDownload = async (jobId) => {
        if (downloadStartingRef.current) return;
        const previous = (downloadJobsRef.current || []).find((job) => job.id === jobId);
        downloadStartingRef.current = true;
        setDownloadAction({ jobId, kind: 'cancel' });
        try {
          const result = await api('/download/cancel', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ job_id: jobId }),
          });
          if (Array.isArray(result.download_jobs)) applyDownloadJobs(result.download_jobs);
          if (result.outcome === 'already_done') setToast(result.message || '下载已完成，无法取消');
          else setToast(previous?.status === 'failed' ? '已移除失败任务并清理未完成分片' : '下载任务已取消，未完成分片已清理');
        } catch (err) {
          setToast(`无法取消下载：${err?.message || String(err)}`);
        } finally {
          downloadStartingRef.current = false;
          setDownloadAction(null);
        }
      };

      const removeDownloadRecord = async (job) => {
        if (!job || ['queued', 'running'].includes(job.status) || downloadStartingRef.current) return;
        downloadStartingRef.current = true;
        setDownloadAction({ jobId: job.id, kind: 'remove' });
        try {
          const result = await api('/download/remove', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ job_id: job.id }),
          });
          if (Array.isArray(result.download_jobs)) applyDownloadJobs(result.download_jobs);
          setToast('已删除下载记录');
        } catch (err) {
          setToast(`无法删除下载记录：${err?.message || String(err)}`);
        } finally {
          downloadStartingRef.current = false;
          setDownloadAction(null);
        }
      };

      const clearDownloadRecords = async () => {
        const removable = (downloadJobsRef.current || [])
          .filter((job) => !['queued', 'running'].includes(job.status));
        if (!removable.length || downloadStartingRef.current) return;
        downloadStartingRef.current = true;
        setDownloadAction({ jobId: '', kind: 'clear' });
        try {
          const result = await api('/download/remove', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ all: true }),
          });
          if (Array.isArray(result.download_jobs)) applyDownloadJobs(result.download_jobs);
          const removed = Number(result.removed) || removable.length;
          setToast(`已删除 ${removed} 条下载记录`);
        } catch (err) {
          setToast(`无法删除下载记录：${err?.message || String(err)}`);
        } finally {
          downloadStartingRef.current = false;
          setDownloadAction(null);
        }
      };

      const resolvePendingWrite = async (pending, action, confirm = false) => {
        if (!pending?.id || writeAction) return;
        setWriteAction({ id: pending.id, action });
        setWriteError('');
        try {
          const result = await api('/write-jobs/resolve', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: pending.id, action, confirm: confirm === true }),
          });
          if (Object.prototype.hasOwnProperty.call(result, 'pending_writes')) {
            applyPendingWrites(Array.isArray(result.pending_writes) ? result.pending_writes : []);
          }
          if (result.requires_confirmation) {
            setWriteConfirm({ pending: result.pending_write || pending, plan: result.plan || {} });
            return;
          }
          setWriteConfirm(null);
          if (result.cancelled) setToast('已取消待处理操作');
          else if (result.resolved === 'already_done') setToast('该操作已完成，已移除待办');
          else if (result.accepted) setToast('任务已继续');
          else setToast('已处理待处理操作');
        } catch (err) {
          setWriteError(err?.message || String(err));
        } finally {
          setWriteAction(null);
        }
      };

      const closeWriteModal = () => {
        if (writeAction) return;
        setWriteConfirm(null);
        setWriteError('');
        setWriteModalOpen(false);
      };

      const previewDatasetDelete = async (dataset) => {
        setActionDialog({
          type: 'dataset-delete', step: 'loading', library_id: dataset.library_id,
          dataset_id: dataset.dataset_id, title: dataset.title || dataset.dataset_id, error: '',
        });
        try {
          const result = await api('/dataset/delete/preview', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ library_id: dataset.library_id, dataset_id: dataset.dataset_id }),
          });
          setActionDialog((prev) => (prev && prev.type === 'dataset-delete' && prev.dataset_id === dataset.dataset_id
            ? { ...prev, step: 'confirm', plan: result.plan || {}, error: '' } : prev));
        } catch (err) {
          setActionDialog((prev) => (prev && prev.type === 'dataset-delete' && prev.dataset_id === dataset.dataset_id
            ? { ...prev, step: 'error', error: err?.message || String(err) } : prev));
        }
      };

      const previewContentDelete = async (dataset, component) => {
        const componentId = component.component_id;
        setActionDialog({
          type: 'content-delete', step: 'loading', library_id: dataset.library_id,
          dataset_id: dataset.dataset_id, component_id: componentId,
          title: dataset.title || dataset.dataset_id, component_name: component.name || componentId, error: '',
        });
        try {
          const result = await api('/content/delete/preview', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              library_id: dataset.library_id, dataset_id: dataset.dataset_id, component_id: componentId,
            }),
          });
          setActionDialog((prev) => (prev && prev.type === 'content-delete'
            && prev.dataset_id === dataset.dataset_id && prev.component_id === componentId
            ? { ...prev, step: 'confirm', plan: result.plan || {}, error: '' } : prev));
        } catch (err) {
          setActionDialog((prev) => (prev && prev.type === 'content-delete'
            && prev.dataset_id === dataset.dataset_id && prev.component_id === componentId
            ? { ...prev, step: 'error', error: err?.message || String(err) } : prev));
        }
      };

      const optimisticAfterDelete = (catalog, action) => {
        if (!catalog) return catalog;
        if (action.type === 'dataset-delete') {
          const datasets = (catalog.datasets || []).filter((ds) => !(
            ds.library_id === action.library_id && ds.dataset_id === action.dataset_id
          ));
          return { ...catalog, datasets };
        }
        if (action.type !== 'content-delete') return catalog;
        let changed = false;
        const datasets = (catalog.datasets || []).map((ds) => {
          if (ds.library_id !== action.library_id || ds.dataset_id !== action.dataset_id) return ds;
          let touched = false;
          const components = (ds.components || []).map((component) => {
            if (component.component_id !== action.component_id) return component;
            touched = true;
            changed = true;
            return {
              ...component,
              local_status: 'not_downloaded',
              bundle_id: '',
              local_dir: '',
              local_size_gib: '',
              owned_file_paths: [],
              owned_file_count: 0,
            };
          });
          if (!touched) return ds;
          const active = components.filter((c) => ['downloaded', 'partial'].includes(c.local_status));
          const allDownloaded = components.length > 0 && components.every((c) => c.local_status === 'downloaded');
          const allUnknown = components.length > 0 && components.every((c) => c.local_status === 'unknown');
          const localState = allDownloaded ? 'downloaded' : (active.length ? 'partial' : (allUnknown ? 'unknown' : 'not_downloaded'));
          const size = active.reduce((sum, c) => sum + (Number(c.local_size_gib) || 0), 0);
          return {
            ...ds, components, local_state: localState, size_gib: Math.round(size * 10000) / 10000,
            updated_at: new Date().toISOString(),
          };
        });
        return changed ? { ...catalog, datasets } : catalog;
      };

      const confirmDelete = async () => {
        const action = actionDialog;
        if (!action || actionBusy || !action.plan || action.plan.can_delete === false) return;
        setActionBusy(true);
        setActionDialog((prev) => (prev ? { ...prev, error: '' } : prev));
        const isDataset = action.type === 'dataset-delete';
        try {
          const result = await api(isDataset ? '/dataset/delete' : '/content/delete', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(isDataset
              ? { library_id: action.library_id, dataset_id: action.dataset_id }
              : { library_id: action.library_id, dataset_id: action.dataset_id, component_id: action.component_id }),
          });
          rememberWriteAccepted(result, isDataset ? 'delete-dataset' : 'delete-content');
          const base = catalogMemory || state.catalog;
          if (base) {
            const optimistic = optimisticAfterDelete(base, action);
            rememberCatalog({
              ...optimistic,
              background: result.background ?? optimistic.background,
            });
          } else if (result.background) {
            applyBackground(result.background);
          }
          setActionDialog(null);
        } catch (err) {
          setActionDialog((prev) => (prev ? { ...prev, error: err?.message || String(err) } : prev));
        } finally {
          setActionBusy(false);
        }
      };

      const restoreTrashEntry = async (entry) => {
        if (actionBusy) return;
        const trashId = entry.trash_id || entry.id;
        const busyKey = `${entry.library_id}:${trashId}`;
        setActionBusy(true);
        setActionDialog((prev) => (prev ? { ...prev, error: '', busyTrashId: busyKey } : prev));
        try {
          const result = await api('/trash/restore', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ library_id: entry.library_id, trash_id: trashId }),
          });
          rememberWriteAccepted(result, 'restore');
          if (result.background) applyBackground(result.background);
          setActionDialog(null);
        } catch (err) {
          setActionDialog((prev) => (prev ? { ...prev, error: err?.message || String(err) } : prev));
        } finally {
          setActionBusy(false);
          setActionDialog((prev) => (prev && prev.busyTrashId === busyKey ? { ...prev, busyTrashId: '' } : prev));
        }
      };

      const purgeTrash = async () => {
        if (actionBusy) return;
        const onlineEntries = (cat.recycle_bin || []).filter((entry) => entry.library_online !== false);
        const libraryIds = Array.from(new Set(onlineEntries.map((entry) => entry.library_id).filter(Boolean)));
        if (!libraryIds.length) {
          setActionDialog((prev) => (prev ? { ...prev, error: '没有可清空的在线库回收站条目' } : prev));
          return;
        }
        setActionBusy(true);
        setActionDialog((prev) => (prev ? { ...prev, error: '' } : prev));
        try {
          const result = await api('/trash/purge', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ library_ids: libraryIds }),
          });
          rememberWriteAccepted(result, 'trash-purge');
          if (result.background) applyBackground(result.background);
          setActionDialog(null);
        } catch (err) {
          setActionDialog((prev) => (prev ? { ...prev, error: err?.message || String(err) } : prev));
        } finally {
          setActionBusy(false);
        }
      };

      const changeScope = (id) => {
        if (!renameRequestRef.current) {
          setRenameId('');
          setRenameName('');
        }
        setLibraryScope(id);
        setSelectedKey(null);
      };

      const manualRefresh = async () => {
        if (state.loading || refreshRequestRef.current) return;
        refreshRequestRef.current = true;
        try {
          const result = await api('/catalog/refresh', { method: 'POST' });
          if (Object.prototype.hasOwnProperty.call(result, 'background')) applyBackground(result.background);
        } catch (err) {
          setToast(`无法刷新目录：${err?.message || String(err)}`);
        } finally {
          refreshRequestRef.current = false;
        }
      };

      const downloadActiveCount = downloadJobs.filter((job) => job.status === 'queued' || job.status === 'running').length;
      const trashCount = (cat.recycle_bin || []).length;
      const refreshBusy = state.loading || backgroundRunning;
      const refreshTitle = backgroundRunning
        ? '后台任务进行中，可继续浏览和编辑'
        : (state.loading ? '正在读取本地目录…' : '在后台重新扫描本地目录');
      const sortedDownloadJobs = downloadJobs.slice().sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
      const removableDownloadRecords = sortedDownloadJobs.filter((job) => !['queued', 'running'].includes(job.status));
      const removeRecordLabel = (job) => {
        if (job.status === 'paused' || job.status === 'failed') return '删除下载记录并清理未完成分片';
        if (job.status === 'done') return '删除下载记录';
        return '下载进行中，请先暂停或取消下载';
      };
      const downloadTargetOf = (job) => {
        const dataset = datasets.find((item) => item.dataset_id === job.dataset_id && item.library_id === job.library_id);
        const componentNames = (job.component_ids || []).map((id) => {
          const component = (dataset?.components || []).find((item) => item.component_id === id);
          return component?.name || id;
        });
        const library = libraries.find((item) => item.id === job.library_id);
        return {
          title: dataset?.title || job.dataset_id || '未命名数据集',
          components: componentNames.join('、'),
          library: library?.name || job.library_id || '',
          online: Boolean(library?.online),
        };
      };
      const downloadPanel = h('div', {
        className: 'od-download-pop od-reveal', id: 'od-download-panel', role: 'dialog', 'aria-label': '下载目录',
      },
        h('div', { className: 'od-download-pophead' },
          h('div', null,
            h('div', { className: 'od-download-poptitle' }, '下载目录'),
            h('div', { className: 'od-small od-muted' },
              downloadActiveCount ? `${downloadActiveCount} 个任务进行中` : (downloadJobs.length ? `${downloadJobs.length} 个任务` : '暂无任务'),
            ),
          ),
          h('div', { className: 'od-download-popactions' },
            h('button', {
              type: 'button', className: 'od-btn od-btn-sm od-btn-danger od-download-clear', onClick: clearDownloadRecords,
              disabled: !removableDownloadRecords.length || Boolean(downloadAction),
              'aria-busy': downloadAction?.kind === 'clear' ? 'true' : undefined,
              title: removableDownloadRecords.length ? '删除所有下载记录（进行中的任务保留）' : '没有可删除的下载记录',
              'aria-label': '删除全部记录',
            }, downloadAction?.kind === 'clear'
              ? h(React.Fragment, null, h(SpinnerIcon, { className: 'od-btn-spinner' }), '正在删除…')
              : '删除全部记录'),
            h('button', {
              type: 'button', className: 'od-closebtn od-download-close', onClick: () => setDownloadPanelOpen(false), 'aria-label': '关闭下载目录',
            }, h(CrossIcon)),
          ),
        ),
        sortedDownloadJobs.length ? h('div', { className: 'od-download-list' }, sortedDownloadJobs.map((job) => {
          const view = downloadJobView(job);
          const pct = downloadJobPercent(job);
          const target = downloadTargetOf(job);
          const actions = downloadJobActions(job, {
            onPause: pauseDownload, onContinue: retryDownload, onCancel: cancelDownload,
          }, { canResume: target.online, action: downloadAction });
          const removingThis = downloadAction?.kind === 'remove' && downloadAction.jobId === job.id;
          return h('div', { key: job.id, className: 'od-download-item' },
            h('div', { className: 'od-download-rowtop' },
              h('div', { className: 'od-download-target' },
                h('div', { className: 'od-download-name', title: target.title }, target.title),
                target.components ? h('div', { className: 'od-small od-muted od-download-components', title: target.components }, target.components) : null,
              ),
              h('div', { className: 'od-download-rowactions' },
                h('span', { className: `od-comp-job od-comp-job-${view.tone}` }, view.label),
                h('button', {
                  type: 'button', className: 'od-download-delete',
                  title: removeRecordLabel(job), 'aria-label': removeRecordLabel(job),
                  disabled: ['queued', 'running'].includes(job.status) || Boolean(downloadAction),
                  'aria-busy': removingThis ? 'true' : undefined,
                  onClick: () => removeDownloadRecord(job),
                }, removingThis ? h(SpinnerIcon, { className: 'od-btn-spinner' }) : h(TrashIcon)),
              ),
            ),
            pct !== null ? h('div', { className: 'od-progress', 'aria-hidden': true },
              h('span', {
                className: `od-progress-fill${job.status === 'failed' ? ' od-progress-fill-error' : ''}`,
                style: { width: `${Math.round(pct)}%` },
              }),
            ) : null,
            view.detail ? h('div', { className: 'od-small od-muted od-download-detail' }, view.detail) : null,
            view.error ? h('div', { className: 'od-joberror' }, view.error) : null,
            h('div', { className: 'od-download-foot' },
              h('span', { className: 'od-small od-muted od-download-library' }, target.library),
              actions.length ? h('div', { className: 'od-comp-actions' }, actions) : null,
            ),
          );
        })) : h('div', { className: 'od-download-empty' }, '暂无下载任务'),
      );
      const head = h('div', { className: 'od-head' },
        h('div', { className: 'od-heading' },
          h('div', { className: 'od-title-row' },
            h('h1', { className: 'od-title' }, 'OmicsDS'),
            h('button', {
              type: 'button', ref: aboutButtonRef,
              className: 'od-aboutbtn',
              'data-update': updateAvailable ? 'true' : undefined,
              onClick: openAbout,
              'aria-label': '关于 OmicsDS',
              title: updateAvailable ? '关于 OmicsDS · 有可用更新' : '关于 OmicsDS', 'aria-haspopup': 'dialog',
            }, h(InfoIcon), aboutEggClicked ? null : h(AboutSantaHat),
              updateAvailable ? h('span', { className: 'od-about-update-dot', 'aria-hidden': true }) : null,
            ),
          ),
          h('div', { className: 'od-sub' }, hud),
        ),
        h('div', { className: 'od-actions' },
          pendingWriteJobs.length ? h('button', {
            type: 'button', ref: pendingWritesButtonRef, className: 'od-btn od-pendingwrites-btn',
            onClick: () => {
              if (writeAction) return;
              setWriteError('');
              setWriteModalOpen(true);
            },
            'aria-haspopup': 'dialog', 'aria-expanded': writeModalOpen,
            title: '上次未完成的写操作不会自动执行；请逐条核对后继续或取消',
          }, `待处理操作（${pendingWriteJobs.length}）`) : null,
          h('button', {
            type: 'button', 'aria-busy': refreshBusy, className: 'od-btn od-refreshbtn',
            onClick: manualRefresh, disabled: refreshBusy, title: refreshTitle,
            'aria-label': backgroundRunning ? '后台任务进行中' : '刷新',
          }, refreshBusy ? h(SpinnerIcon) : '刷新'),
          h('div', { className: 'od-download-wrap', ref: downloadPanelRef },
            h('button', {
              type: 'button', 'aria-busy': downloadActiveCount > 0,
              className: `od-btn od-iconbtn od-downloadbtn${downloadActiveCount ? ' od-iconbtn-active' : ''}`,
              'aria-label': downloadActiveCount ? `下载目录，${downloadActiveCount} 个任务进行中` : '下载目录',
              'aria-expanded': downloadPanelOpen, 'aria-controls': 'od-download-panel',
              onClick: () => setDownloadPanelOpen((open) => !open),
              title: downloadActiveCount ? `下载目录（${downloadActiveCount} 个任务进行中）` : '下载目录',
            },
              h(DownloadIcon, { active: downloadActiveCount > 0 }),
              downloadActiveCount ? h('span', { className: 'od-count-badge' }, downloadActiveCount) : null,
            ),
            downloadPanelOpen ? downloadPanel : null,
          ),
          h('button', {
            type: 'button', className: 'od-btn od-btn-withicon',
            onClick: () => { setActionBusy(false); setActionDialog({ type: 'trash', error: '' }); },
            'aria-label': `回收站，${trashCount} 项`, title: '查看回收站，恢复或清空已删除的数据集壳子',
          }, h(TrashIcon), '回收站', trashCount ? h('span', { className: 'od-tab-count' }, trashCount) : null),
          h('button', {
            type: 'button', className: 'od-btn od-btn-primary',
            onClick: () => openDialog('create'), title: '新建空库或登记已有库',
          }, '添加库'),
        ),
      );

      const aboutVersion = aboutVersionLabel(aboutInfo);
      const aboutUrls = aboutGithubUrls(aboutInfo);
      const feedbackEmail = aboutFeedbackEmail();
      const aboutViewTitle = aboutView === 'privacy' ? '隐私声明'
        : aboutView === 'feedback' ? '问题反馈'
          : aboutView === 'intro' ? (introTab === 'tutorial' ? '使用教程' : '产品介绍')
            : aboutView === 'license' ? '版本与许可'
              : aboutView === 'tip' ? '赞赏支持'
                : aboutView === 'thanks' ? '致用户'
                  : aboutView === 'update' ? '版本与更新'
                    : '关于 OmicsDS';
      const feedbackDraft = { kind: feedbackKind, title: feedbackTitle, details: feedbackDetails };
      const feedbackProblem = () => {
        if (!feedbackTitle.trim() || !feedbackDetails.trim()) return '请填写标题和详细说明。';
        return '';
      };
      const validateFeedback = () => {
        const problem = feedbackProblem();
        setFeedbackError(problem);
        return !problem;
      };
      const submitFeedback = (e) => {
        e.preventDefault();
        if (!validateFeedback()) return;
        openExternalLink(feedbackIssueUrl(aboutUrls.issues, feedbackDraft));
        setToast('已打开 GitHub 提交页，请确认后提交');
      };
      const sendEmailFeedback = async () => {
        if (!validateFeedback()) return;
        const emailUrl = feedbackEmailUrl(feedbackEmail, feedbackDraft);
        if (!emailUrl) {
          setFeedbackError('未配置有效的开发者反馈邮箱。');
          return;
        }
        if (emailUrl.length > 1900) {
          setFeedbackError('反馈内容较长，邮件客户端可能无法完整预填。请缩短详细说明后重试，或改用 GitHub Issue 提交。');
          return;
        }
        try {
          await api('/open-mailto', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: emailUrl }),
          });
          setToast('已打开邮件客户端，请确认后发送');
        } catch (err) {
          setFeedbackError(`无法打开邮件客户端：${err?.message || '未知错误'}`);
        }
      };
      const copyDeveloperEmail = async () => {
        const copied = await copyTextToClipboard(feedbackEmail);
        setToast(copied ? '开发者邮箱已复制' : '复制失败，请检查剪贴板权限后重试');
      };
      const aboutHome = h(React.Fragment, null,
        h('div', { className: 'od-about-hero' },
          h(AboutMark),
          h('div', { className: 'od-about-name' }, 'OmicsDS'),
          h('div', { className: 'od-about-tagline' }, '本地组学数据管理库'),
        ),
        h('div', { className: 'od-about-links' },
          h('div', { className: 'od-about-pair od-about-versionrow' },
            h('button', {
              type: 'button',
              className: `od-about-linkbtn od-about-versionbtn${updateAvailable ? ' od-about-versionbtn-update' : ''}`,
              'data-about-action': 'version',
              'aria-label': updateAvailable ? `${aboutVersion}，发现可用更新，查看版本与更新` : `${aboutVersion}，查看版本与更新`,
              title: updateAvailable ? '发现可用更新，查看版本与更新' : '查看版本与更新',
              onClick: openUpdateView,
            },
              updateAvailable ? h('span', { className: 'od-about-version-arrow', 'aria-hidden': true }, '↑') : null,
              aboutVersion,
            ),
            h('button', {
              type: 'button', className: 'od-about-linkbtn od-about-licensebtn', 'data-about-action': 'license',
              'aria-label': '许可声明', title: '查看 GNU GPLv3 许可声明',
              onClick: () => openAboutView('license'),
            }, '许可'),
          ),
          h('div', { className: 'od-about-pair' },
            h('button', {
              type: 'button', className: 'od-about-linkbtn', 'data-about-action': 'intro',
              onClick: () => openAboutView('intro'),
            }, '产品介绍'),
            h('a', {
              className: 'od-about-linkbtn', href: aboutUrls.repository, target: '_blank', rel: 'noreferrer noopener',
              title: '在浏览器打开 GitHub 仓库',
            }, 'GitHub 仓库'),
          ),
          h('div', { className: 'od-about-pair' },
            h('button', {
              type: 'button', className: 'od-about-linkbtn', 'data-about-action': 'privacy',
              onClick: () => openAboutView('privacy'),
            }, '隐私声明'),
            h('button', {
              type: 'button', className: 'od-about-linkbtn', 'data-about-action': 'feedback',
              onClick: () => openAboutView('feedback'),
            }, '问题反馈'),
          ),
          h('div', { className: 'od-about-contactrow' },
            h('button', {
              type: 'button', className: 'od-about-linkbtn od-about-mailbtn',
              title: '点击复制开发者邮箱', onClick: copyDeveloperEmail,
            }, h(MailIcon), h('span', null, '联系开发者')),
            h('button', {
              type: 'button', className: 'od-about-tipbtn', 'data-about-action': 'tip',
              'aria-label': '赞赏支持',
              onClick: openThanksEgg,
            }, h('span', { className: 'od-tipbtn-shine', 'aria-hidden': true }), h(TipSleighIcon),
              h('span', { className: 'od-tipbtn-spark od-tipbtn-spark-a', 'aria-hidden': true }),
              h('span', { className: 'od-tipbtn-spark od-tipbtn-spark-b', 'aria-hidden': true }),
              h('span', { className: 'od-tipbtn-spark od-tipbtn-spark-c', 'aria-hidden': true }),
            ),
          ),
        ),
      );
      const privacyView = h(React.Fragment, null,
        h(BackButton, { buttonRef: aboutBackRef, onClick: backToAbout }, '返回关于'),
        h('div', { className: 'od-about-copy' },
          h('p', { className: 'od-about-lead' }, 'OmicsDS 不会上传你的本地数据内容。'),
          h('p', null, '数据整理、元数据编辑与判断由 Agent 在本机完成；数据集、目录和操作记录保存在你的设备上。'),
          h('h3', null, '联网发生在哪些情况？'),
          h('ul', null,
            h('li', null, 'OmicsDS Skill 和 CLI 协助 Agent 进行本地查询、数据下载、整理和规范录入；API 来源方如何处理请求，适用其自己的隐私政策，请查阅具体 API 提供方的说明。'),
            h('li', null, '插件内的下载链接在录入时由 Agent 整理，OmicsDS 只负责解析并下载数据。'),
            h('li', null, '打开 GitHub 仓库或提交问题反馈时，将在浏览器访问 GitHub；反馈内容只有你在 GitHub 确认提交后才会公开。'),
            h('li', null, '选择“给开发者发邮件”时，会打开本机默认邮件客户端并预填内容；只有你在邮件客户端确认发送后，邮件才会发出。'),
          ),
          h('p', null, '本插件不会额外收集遥测或使用统计，也不会在反馈中自动附带本地路径、数据集名称或文件内容。'),
        ),
      );
      const introConcept = h(React.Fragment, null,
        h('p', { className: 'od-about-lead' }, '我们的目的是让生物医学科研人员能够高效和规范化管理分析过程中的大容量组学数据，告别杂乱且爆满的硬盘。'),
        h('p', null, 'OmicsDS 是一个 Agent协助+本地优先的组学数据管理工具，将数据集解构并整理成可视化、可查询、可追溯的结构化库，在不影响后续工作的情况下将数据迁移到库中统一管理，解放你的本地工作区。'),
        h('h3', null, '管理理念'),
        h('ul', null,
          h('li', null, '规范先于堆积：数据进入库时就登记来源、类型、物种、组件与版本关系，方便自己或团队之后快速找到并理解数据。'),
          h('li', null, '原始数据有边界：整理信息和编辑元数据通过明确入口完成，不随意移动或覆盖原始数据文件。'),
          h('li', null, '磁盘可释放：不再需要的本地内容可以删除并释放空间，组件信息和可用来源保留，之后可重新下载或由 Agent 重新获取。'),
          h('li', null, '解放工作区：把大容量数据集中到库中管理，分析工作区不再需要长期堆放原始数据与重复副本；不再需要的本地内容可以清理，为下一轮分析腾出空间。'),
        ),
        h('h3', null, '运行逻辑'),
        h('ul', null,
          h('li', null, 'Agent、Skill 与 CLI 协作：Agent 理解需求并决定步骤，omicsds Skill 约束流程，omicsds CLI 在本地执行查询、下载、登记、校验和受控整理。'),
          h('li', null, '插件提供可视化与确认：OmicsDS 插件按本地缓存展示库与数据集，提供筛选、详情、信息编辑、下载控制和回收站操作；扫描与写入在后台完成。'),
        ),
      );
      const introTutorial = h(React.Fragment, null,
        h('h3', null, '使用场景'),
        h('ul', null,
          h('li', null, '新数据规范化入库：分析过程中下载或产生的大容量数据，在对话中调用 Skill（/omicsds）即可让 Agent 做规范整理和登记，再进入库中管理。'),
          h('li', null, '整理已有的大量杂乱数据：硬盘中已有的大量杂乱堆积数据，也可以交给 Agent 协助盘点、制定整理计划，并在你确认后分批整理。'),
          h('li', null, '释放分析工作区：把不再需要长期放在分析盘的数据集中到库中管理；本地副本清理后仍保留组件信息与可用来源，为下一轮分析腾出空间。'),
          h('li', null, '跨项目检索与复用：通过数据集、组件、来源和标签快速查找已有数据与分析产出，减少重复下载和重复整理。'),
        ),
        h('h3', null, '基本流程'),
        h('p', null, '按下面的顺序开始使用 OmicsDS。'),
        h('ol', null,
          h('li', null, h('strong', null, '添加库：'), '在面板右上角点击“添加库”，新建空库或登记已有库；库是后续所有数据集与资产的根目录。'),
          h('li', null, h('strong', null, '录入数据：'), '在对话中告诉 Agent 你的目标，例如“帮我把这个目录里的组学数据登记到 OmicsDS”；Agent 会按 Skill 规范使用 CLI 完成整理、下载、录入与校验。'),
          h('li', null, h('strong', null, '浏览与筛选：'), '在顶部切换库和“全部 / 公共数据 / 私有数据”，按数据类型、物种筛选，或搜索名称、ID、论文与标签；点击数据集进入详情。'),
          h('li', null, h('strong', null, '下载与清理：'), '在详情页开始下载，在右上角“下载目录”查看进度、暂停、继续或取消；删除本地内容会释放文件但保留组件信息，删除数据集会先进入“回收站”，可恢复或清空。'),
        ),
        h('p', null, '需要更多帮助时，可通过“问题反馈”联系开发者，或查看“GitHub 仓库”中的项目文档。'),
      );
      const introView = h(React.Fragment, null,
        h(BackButton, { buttonRef: aboutBackRef, onClick: backToAbout }, '返回关于'),
        h('div', { className: 'od-mode-switch od-about-kinds', role: 'group', 'aria-label': '产品介绍内容' },
          h('button', {
            type: 'button', className: `od-mode-tab${introTab === 'concept' ? ' od-mode-tab-on' : ''}`,
            'aria-pressed': introTab === 'concept', onClick: () => setIntroTab('concept'),
          }, '产品介绍'),
          h('button', {
            type: 'button', className: `od-mode-tab${introTab === 'tutorial' ? ' od-mode-tab-on' : ''}`,
            'aria-pressed': introTab === 'tutorial', onClick: () => setIntroTab('tutorial'),
          }, '使用教程'),
        ),
        h('div', { className: 'od-about-copy' }, introTab === 'tutorial' ? introTutorial : introConcept),
      );
      const licenseView = h(React.Fragment, null,
        h(BackButton, { buttonRef: aboutBackRef, onClick: backToAbout }, '返回关于'),
        h('div', { className: 'od-about-copy' },
          h('p', { className: 'od-about-lead' }, 'GNU General Public License v3.0 or later'),
          h('p', null, `${aboutVersion} · Copyright (C) 2026 misteel`),
          h('p', null, '本程序是自由软件：你可以依据自由软件基金会发布的 GNU 通用公共许可证第 3 版（或任何更高版本）的条款重新分发和/或修改它。'),
          h('p', null, '本程序按“现状”分发，不附带任何担保；甚至不附带适销性或特定用途适用性的默示担保。详情请见 GNU 通用公共许可证。'),
          h('p', null, '你应该已随本程序收到一份 GNU 通用公共许可证副本。如果没有，可以查看 ', h('a', {
            href: 'https://www.gnu.org/licenses/gpl-3.0.html', target: '_blank', rel: 'noreferrer noopener',
          }, 'GNU GPLv3 全文'), '；完整许可文本也包含在项目的 LICENSE 文件中。'),
        ),
      );
      const updateView = h(React.Fragment, null,
        h(BackButton, { buttonRef: aboutBackRef, onClick: backToAbout }, '返回关于'),
        h(VersionUpdatePanel, { updateCheck, componentStatus, onRefresh: refreshUpdateCheck }),
      );
      const thanksView = h(React.Fragment, null,
        h(ThanksDecor),
        h('div', { className: 'od-thanks-viewport', tabIndex: 0, role: 'region', 'aria-label': '致谢词（自动滚动播放）' },
          h('div', { className: 'od-thanks-marquee' },
            [0, 1].map((copyIndex) => h('div', {
              key: `od-thanks-copy-${copyIndex}`,
              className: `od-thanks-segment${copyIndex === 1 ? ' od-thanks-segment-dup' : ''}`,
              'aria-hidden': copyIndex === 1 ? 'true' : undefined,
            }, THANKS_CREDITS.map((item, index) => h('p', {
              key: `od-thanks-line-${copyIndex}-${index}`,
              className: item.kind === 'title' ? 'od-thanks-title' : item.kind === 'subtitle' ? 'od-thanks-subtitle' : item.kind === 'sign' ? 'od-thanks-sign' : 'od-thanks-line',
            }, item.text)))),
          ),
        ),
        h('div', { className: 'od-thanks-actions' },
          h('a', {
            className: 'od-thanks-btn od-thanks-btn-star',
            href: aboutUrls.repository, target: '_blank', rel: 'noreferrer noopener',
            'aria-label': '去 GitHub 给我 Star（在新标签页打开）',
          }, h(StarIcon), h('span', { className: 'od-thanks-btn-label' }, '去 GitHub 给我 Star'),
            h('span', { className: 'od-thanks-btn-spark od-thanks-btn-spark-a', 'aria-hidden': true }),
            h('span', { className: 'od-thanks-btn-spark od-thanks-btn-spark-b', 'aria-hidden': true }),
            h(ThanksButtonSnow)),
          h('button', {
            type: 'button', className: 'od-thanks-btn od-thanks-btn-tip',
            onClick: () => openAboutView('tip'),
          }, h(GiftIcon), h('span', { className: 'od-thanks-btn-label' }, '打赏开发者'),
            h('span', { className: 'od-thanks-btn-spark od-thanks-btn-spark-a', 'aria-hidden': true }),
            h('span', { className: 'od-thanks-btn-spark od-thanks-btn-spark-b', 'aria-hidden': true }),
            h(ThanksButtonSnow)),
        ),
      );
      const tipQr = tipQrSelection(tipPlatform, tipAmount);
      const tipHasPreset = typeof tipAmount === 'number';
      const tipQrAlt = tipPlatform === 'wechat'
        ? '微信赞赏码'
        : (tipHasPreset ? `支付宝 ¥${tipAmount} 固定金额收款码` : '支付宝通用收款码');
      const tipQrCaption = tipPlatform === 'alipay' && tipHasPreset
        ? `¥${tipAmount}`
        : '赞赏支持 OmicsDS';
      const tipView = h(React.Fragment, null,
        h(BackButton, { buttonRef: aboutBackRef, onClick: backToThanks }, '返回致谢'),
        h('div', { className: 'od-mode-switch od-about-kinds od-tip-platforms', role: 'group', 'aria-label': '赞赏平台' },
          h('button', {
            type: 'button', className: `od-mode-tab${tipPlatform === 'alipay' ? ' od-mode-tab-on' : ''}`,
            'aria-pressed': tipPlatform === 'alipay', onClick: () => setTipPlatform('alipay'),
          }, '支付宝'),
          h('button', {
            type: 'button', className: `od-mode-tab${tipPlatform === 'wechat' ? ' od-mode-tab-on' : ''}`,
            'aria-pressed': tipPlatform === 'wechat', onClick: () => setTipPlatform('wechat'),
          }, '微信'),
        ),
        h('div', { className: 'od-tip-stage' },
          tipPlatform === 'alipay' ? h('div', { className: 'od-tip-amounts', role: 'group', 'aria-label': '赞赏金额' },
            TIP_PRESET_AMOUNTS.map((amount) => h('button', {
              key: amount, type: 'button',
              className: `od-tip-amount${tipAmount === amount ? ' od-tip-amount-on' : ''}`,
              'aria-pressed': tipAmount === amount,
              onClick: () => setTipAmount(amount),
            }, `¥${amount}`)),
            h('button', {
              type: 'button',
              className: `od-tip-amount${tipAmount === 'other' ? ' od-tip-amount-on' : ''}`,
              'aria-pressed': tipAmount === 'other',
              onClick: () => setTipAmount('other'),
            }, '其他金额'),
          ) : null,
          h('div', { className: 'od-tip-qrwrap' },
            tipQr.src ? h('img', {
              className: 'od-tip-qr od-tip-qr-image', src: tipQr.src, alt: tipQrAlt,
              width: 168, height: 168, draggable: false,
            }) : h('div', {
              className: 'od-tip-qr od-tip-qr-empty', role: 'img', 'aria-label': `${tipQrAlt}（待配置）`,
            }, '二维码待配置'),
            h('p', { className: 'od-about-note od-tip-caption' }, tipQrCaption),
          ),
        ),
        h('p', { className: 'od-about-note od-tip-note' }, '赞赏用于版本更新与新项目开发，以及购买番茄味乐事薯片。'),
      );
      const feedbackView = h(React.Fragment, null,
        h(BackButton, { buttonRef: aboutBackRef, onClick: backToAbout }, '返回关于'),
        h('p', { className: 'od-about-note' }, '表单不会直接上传。GitHub 按钮会打开预填的 Issue 页面，需要你确认提交且内容公开；邮件按钮会打开默认邮件客户端中的预填邮件，需要你确认发送。请勿包含敏感信息。'),
        h('form', { className: 'od-about-form', onSubmit: submitFeedback, noValidate: true },
          h('div', { className: 'od-mode-switch od-about-kinds', role: 'group', 'aria-label': '反馈类型' },
            h('button', {
              type: 'button', className: `od-mode-tab${feedbackKind === 'bug' ? ' od-mode-tab-on' : ''}`,
              'aria-pressed': feedbackKind === 'bug', onClick: () => setFeedbackKind('bug'),
            }, '问题反馈'),
            h('button', {
              type: 'button', className: `od-mode-tab${feedbackKind === 'idea' ? ' od-mode-tab-on' : ''}`,
              'aria-pressed': feedbackKind === 'idea', onClick: () => setFeedbackKind('idea'),
            }, '功能建议'),
            h('button', {
              type: 'button', className: `od-mode-tab${feedbackKind === 'other' ? ' od-mode-tab-on' : ''}`,
              'aria-pressed': feedbackKind === 'other', onClick: () => setFeedbackKind('other'),
            }, '其他'),
          ),
          h('label', { className: 'od-field od-about-field' }, '标题',
            h('input', {
              className: 'od-input', type: 'text', value: feedbackTitle, maxLength: 120,
              placeholder: '一句话说明问题或建议', required: true,
              onChange: (e) => { setFeedbackTitle(e.target.value); if (feedbackError) setFeedbackError(''); },
            }),
          ),
          h('label', { className: 'od-field od-about-field' }, '详细说明',
            h('textarea', {
              className: 'od-input od-textarea', rows: 5, value: feedbackDetails, maxLength: 4000,
              placeholder: '请描述发生了什么、你期望的结果，或复现步骤', required: true,
              onChange: (e) => { setFeedbackDetails(e.target.value); if (feedbackError) setFeedbackError(''); },
            }),
          ),
          h('div', { className: 'od-hint od-about-hint' }, '可在打开的链接中上传视频或图片以帮助我们快速定位问题'),
          feedbackError ? h('div', { className: 'od-about-error', role: 'alert' }, feedbackError) : null,
          h('div', { className: 'od-about-form-actions' },
            h('button', { type: 'button', className: 'od-btn', onClick: sendEmailFeedback }, '给开发者发邮件'),
            h('button', { type: 'submit', className: 'od-btn od-btn-primary' }, '通过 GitHub Issue 提交'),
          ),
        ),
      );
      const aboutModal = aboutOpen ? h('div', {
        className: 'od-modal-backdrop', role: 'presentation',
        onMouseDown: (e) => { if (e.target === e.currentTarget) closeAbout(); },
      }, h('div', {
        className: `od-modal od-modal-about${aboutView === 'thanks' ? ' od-modal-thanks' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'od-about-title',
        'data-about-view': aboutView,
        ref: aboutDialogRef,
      },
        h('div', { className: aboutView === 'thanks' ? 'od-modal-head od-thanks-head' : 'od-modal-head' },
          aboutView === 'thanks' ? h('div', { className: 'od-thanks-headtools' },
            h(BackButton, { buttonRef: aboutBackRef, onClick: backToAbout }, '返回关于'),
            h('button', {
              type: 'button', role: 'switch', 'aria-checked': snowEggOn ? 'true' : 'false',
              className: `od-thanks-switch${snowEggOn ? ' od-thanks-switch-on' : ''}`,
              'aria-label': '下雪彩蛋开关',
              onClick: () => setSnowEggOn((on) => {
                const next = !on;
                writeSnowEggOn(next);
                return next;
              }),
            }, h('span', { className: 'od-thanks-switch-knob', 'aria-hidden': true })),
            h('h2', { className: 'od-thanks-sr', id: 'od-about-title' }, aboutViewTitle),
          ) : h('h2', { className: 'od-modal-title', id: 'od-about-title' }, aboutViewTitle),
          h('button', { type: 'button', className: 'od-closebtn', onClick: closeAbout, 'aria-label': '关闭' }, '×'),
        ),
        h('div', {
          className: `od-about-body od-modal-modebody${aboutView === 'home' ? '' : ' od-about-body-detail'}`,
        },
          aboutView === 'privacy' ? privacyView
            : aboutView === 'feedback' ? feedbackView
              : aboutView === 'intro' ? introView
                : aboutView === 'license' ? licenseView
                  : aboutView === 'tip' ? tipView
                    : aboutView === 'thanks' ? thanksView
                      : aboutView === 'update' ? updateView
                        : aboutHome,
        ),
        h('div', { className: 'od-modal-actions' },
          h('button', { type: 'button', className: 'od-btn', onClick: closeAbout }, '关闭'),
        ),
      )) : null;

      if (!state.catalog && state.loading) {
        return h('div', { className: 'od-root' }, head, h('div', { className: 'od-main' }, h('div', { className: 'od-loading' }, '正在读取本地目录…')), snowEggOn ? h(SnowLayer, { paused: aboutOpen }) : null, aboutModal);
      }

      const confirmingCreate = dialog === 'create' && confirming;
      const dialogs = dialog ? h('div', {
        className: 'od-modal-backdrop', role: 'presentation',
        onMouseDown: (e) => { if (e.target === e.currentTarget && !busy) setDialog(null); },
      }, h('form', {
        className: 'od-modal od-modal-library', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'od-dialog-title', ref: addDialogRef, onSubmit: submitLibrary,
        },
        h('div', { className: 'od-modal-head' },
          h('h2', { className: 'od-modal-title', id: 'od-dialog-title' }, confirmingCreate ? '确认新建库' : '添加库'),
          h('button', { type: 'button', className: 'od-closebtn', onClick: () => setDialog(null), disabled: busy, 'aria-label': '关闭' }, '×'),
        ),
        !confirmingCreate ? h('div', { className: 'od-mode-switch', role: 'tablist', 'aria-label': '添加库方式' },
          h('button', {
            type: 'button', role: 'tab', 'aria-selected': dialog === 'create',
            'data-mode': 'create', tabIndex: dialog === 'create' ? 0 : -1,
            className: `od-mode-tab${dialog === 'create' ? ' od-mode-tab-on' : ''}`,
            onClick: () => switchDialogMode('create'),
            onKeyDown: (e) => {
              if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
              e.preventDefault();
              switchDialogMode('register');
              setTimeout(() => {
                const target = document.querySelector('.od-mode-switch [data-mode="register"]');
                if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
              }, 0);
            },
          }, '新建空库'),
          h('button', {
            type: 'button', role: 'tab', 'aria-selected': dialog === 'register',
            'data-mode': 'register', tabIndex: dialog === 'register' ? 0 : -1,
            className: `od-mode-tab${dialog === 'register' ? ' od-mode-tab-on' : ''}`,
            onClick: () => switchDialogMode('register'),
            onKeyDown: (e) => {
              if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
              e.preventDefault();
              switchDialogMode('create');
              setTimeout(() => {
                const target = document.querySelector('.od-mode-switch [data-mode="create"]');
                if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
              }, 0);
            },
          }, '登记已有库'),
        ) : null,
        confirmingCreate
          ? h('div', { key: 'confirm', className: 'od-modal-modebody' },
              h('p', { className: 'od-modal-desc' }, '请核对空库的位置和名称。创建后只初始化目录结构和索引，不复制数据。'),
              h('div', { className: 'od-confirm' },
                h('dl', { className: 'od-facts od-facts-comp' },
                  h(Fact, { label: '库名称' }, form.name.trim()),
                ),
                h('div', null,
                  h('div', { className: 'od-label' }, '库根目录'),
                  h('code', { className: 'od-code od-confirm-path' }, form.path.trim()),
                ),
              ),
            )
          : h('div', { key: dialog, className: 'od-modal-modebody' },
              h('p', { className: 'od-modal-desc' }, dialog === 'create' ? '新建空库，只初始化目录结构和索引，不复制数据。' : '登记已有库，不移动数据文件；库名称已按库内信息预填，可修改。'),
              h('div', { className: 'od-field' },
                h('label', { htmlFor: 'od-lib-path' }, dialog === 'create' ? '库根目录' : '已有库根目录'),
                h('div', { className: 'od-pathrow' },
                  h('input', {
                    id: 'od-lib-path', className: 'od-input od-pathinput', value: form.path, disabled: busy || picking,
                    placeholder: dialog === 'create' ? '例如 X:\\OmicsStore' : '包含 .omics-library 的库根目录',
                    onChange: (e) => setForm((f) => ({ ...f, path: e.target.value })), autoFocus: true, 'data-autofocus': 'true',
                  }),
                  h('button', { type: 'button', className: 'od-btn od-pickbtn', onClick: chooseFolder, disabled: busy || picking }, picking ? '选择中…' : '选择文件夹…'),
                ),
                h('span', { className: 'od-hint' }, dialog === 'create' ? '可手动填写，也可选择现有文件夹；新建库请选择空文件夹或尚不存在的位置。' : '选择包含 .omics-library 的库文件夹，也可以手动填写路径。'),
              ),
              h('label', { className: 'od-field' },
                h('span', null, '库名称'),
                h('input', {
                  className: 'od-input od-full', value: form.name, disabled: busy || picking,
                  placeholder: dialog === 'create' ? '例如 实验组学库' : (pathProbing ? '正在读取库名称…' : (nameAuto ? '选择库文件夹后自动预填' : '请输入库名称')),
                  onChange: (e) => {
                    const nextName = e.target.value;
                    setForm((f) => ({ ...f, name: nextName }));
                    setNameAuto(false);
                  },
                }),
                h('span', { className: 'od-hint' }, dialog === 'register'
                  ? (pathProbing ? '正在读取已有库的名称…' : '已按库内名称或文件夹名预填，可修改显示名称；不改文件夹或数据。')
                  : '创建后可随时在库标签处重命名；只改显示名称，不改文件夹或数据。'),
              ),
            ),
        dialogError ? h('div', { className: 'od-notice od-notice-error', role: 'alert' }, dialogError) : null,
        h('div', { className: 'od-modal-actions' },
          h('button', {
            type: 'button', className: 'od-btn', disabled: busy,
            onClick: () => { if (confirmingCreate) { setDialogError(''); setConfirming(false); } else setDialog(null); },
          }, confirmingCreate ? '返回修改' : '取消'),
          h('button', {
            type: 'submit', className: 'od-btn od-btn-primary',
            disabled: busy || picking || (dialog === 'register' && pathProbing), autoFocus: confirmingCreate,
          }, busy ? '处理中…' : (dialog === 'register' && pathProbing ? '读取库信息…' : (confirmingCreate ? '确认创建' : (dialog === 'create' ? '创建空库' : '登记库')))),
        ),
      )) : null;

      const actionModal = actionDialog ? (() => {
        const a = actionDialog;
        const libName = (id) => (libraries.find((l) => l.id === id) || {}).name || id || '';
        const closeAction = () => { if (!actionBusy) setActionDialog(null); };
        const modalTitle = a.type === 'trash' ? '回收站' : (a.type === 'dataset-delete' ? '删除数据集' : '删除本地内容');
        let body = null;
        if (a.type === 'trash') {
          const entries = (cat.recycle_bin || []).slice().sort((x, y) => String(y.deleted_at || '').localeCompare(String(x.deleted_at || '')));
          const onlineEntries = entries.filter((entry) => entry.library_online !== false);
          if (a.purgeConfirm) {
            const counts = new Map();
            for (const entry of onlineEntries) {
              const name = entry.library_name || libName(entry.library_id);
              counts.set(name, (counts.get(name) || 0) + 1);
            }
            body = h(React.Fragment, null,
              h('p', { className: 'od-modal-desc' }, '将永久删除以下在线库回收站中的数据集壳子及其中的元数据、下载清单，无法恢复。内容文件在删除数据集时已移除；离线库的回收站条目会保留。'),
              h('div', { className: 'od-confirm' },
                h('dl', { className: 'od-facts od-facts-comp' },
                  h(Fact, { label: '将永久清空' }, `${onlineEntries.length} 项数据集壳子`),
                ),
                [...counts.entries()].length ? h('ul', { className: 'od-danger-list' },
                  [...counts.entries()].map(([name, count]) => h('li', { key: name }, `${name}：${count} 项`)),
                ) : null,
              ),
              h('div', { className: 'od-notice od-notice-warn' }, '壳子清除后无法再恢复；如需保留，请返回并选择对应条目的「恢复」。'),
              h('div', { className: 'od-modal-actions' },
                h('button', {
                  type: 'button', className: 'od-btn', disabled: actionBusy,
                  onClick: () => setActionDialog((prev) => (prev ? { ...prev, purgeConfirm: false, error: '' } : prev)),
                }, '返回'),
                h('button', {
                  type: 'button', className: 'od-btn od-btn-danger-solid', onClick: purgeTrash,
                  disabled: actionBusy || !onlineEntries.length,
                }, actionBusy ? '正在提交…' : '确认清空回收站'),
              ),
            );
          } else {
            body = h(React.Fragment, null,
              h('p', { className: 'od-modal-desc' }, '已删除的数据集在此保留元数据壳子与下载清单。内容数据文件在删除时已永久移除；恢复后可手动重新下载内容。'),
              entries.length ? h('div', { className: 'od-trash-list' }, entries.map((entry) => {
                const trashId = entry.trash_id || entry.id;
                const online = entry.library_online !== false;
                const restoringThis = actionBusy && a.busyTrashId === `${entry.library_id}:${trashId}`;
                return h('div', { key: `${entry.library_id}:${trashId}`, className: 'od-trash-item' },
                  h('div', { className: 'od-trash-main' },
                    h('div', { className: 'od-trash-title' }, entry.title || entry.dataset_id || '未命名数据集'),
                    h('div', { className: 'od-small od-muted' }, [
                      entry.dataset_id, entry.library_name || libName(entry.library_id), formatWhen(entry.deleted_at),
                    ].filter(Boolean).join(' · ')),
                    h('div', { className: 'od-small od-muted' }, `已删除内容 ${formatAmount(entry.content_bytes || 0)}；恢复后组件为未下载状态`),
                  ),
                  h('button', {
                    type: 'button', className: 'od-btn od-btn-sm', disabled: actionBusy || !online,
                    'aria-busy': restoringThis ? 'true' : undefined,
                    onClick: () => restoreTrashEntry(entry),
                    title: online ? '恢复数据集壳子到原库列表' : '库离线，连接磁盘后恢复',
                  }, restoringThis
                    ? h(React.Fragment, null, h(SpinnerIcon, { className: 'od-btn-spinner' }), '恢复中…')
                    : (online ? '恢复' : '库离线')),
                );
              })) : h('div', { className: 'od-empty od-empty-inline' }, h('div', { className: 'od-muted' }, '回收站为空。')),
              h('div', { className: 'od-modal-actions od-modal-actions-split' },
                h('button', {
                  type: 'button', className: 'od-btn od-btn-danger',
                  disabled: actionBusy || !onlineEntries.length,
                  onClick: () => setActionDialog((prev) => (prev ? { ...prev, purgeConfirm: true, error: '' } : prev)),
                  title: onlineEntries.length ? '永久删除当前所有在线库回收站中的数据集壳子' : '没有位于在线库的回收站条目可清空',
                }, onlineEntries.length ? `清空回收站（${onlineEntries.length}）` : '清空回收站'),
                h('button', { type: 'button', className: 'od-btn', onClick: closeAction, disabled: actionBusy }, '关闭'),
              ),
            );
          }
        } else if (a.step === 'loading') {
          body = h('div', { className: 'od-loading-inline' }, h(SpinnerIcon), '正在核对将删除的范围与受影响内容…');
        } else if (a.step === 'error' || !a.plan) {
          body = h(React.Fragment, null,
            h('div', { className: 'od-notice od-notice-error', role: 'alert' }, a.error || '无法读取删除预览'),
            h('div', { className: 'od-modal-actions' },
              h('button', { type: 'button', className: 'od-btn', onClick: closeAction }, '关闭'),
            ),
          );
        } else if (a.type === 'dataset-delete') {
          const plan = a.plan;
          const assets = plan.derived_assets || [];
          const canDelete = plan.can_delete !== false;
          const warnings = (plan.warnings || []).filter((warning) => {
            const text = String(warning || '');
            return !text.startsWith('将永久删除该数据集 bundles')
              && !(assets.length && text.includes('可复用资产引用该数据集'));
          });
          body = h(React.Fragment, null,
            h('p', { className: 'od-modal-desc' }, '将永久删除内容文件，并把数据集信息移入回收站；恢复后组件为未下载，可重新下载。'),
            h('div', { className: 'od-confirm' },
              h('dl', { className: 'od-facts od-facts-comp' },
                h(Fact, { label: '数据集' }, [plan.title, plan.dataset_id].filter(Boolean).join(' · ')),
                h(Fact, { label: '将删除' }, `${Number(plan.bundle_count) || 0} 个 bundle · ${Number(plan.content_files) || 0} 个文件 · ${formatAmount(plan.content_bytes || 0)}`),
              ),
            ),
            assets.length ? h('div', { className: 'od-notice od-notice-warn' },
              `将保留引用该数据集的可复用资产：${assets.map((asset) => asset.title || asset.asset_id).filter(Boolean).join('、')}。`,
            ) : null,
            warnings.map((warning, idx) => h('div', { key: idx, className: 'od-notice od-notice-warn' }, warning)),
            !canDelete ? h('div', { className: 'od-notice od-notice-error' }, '当前状态无法删除该数据集，请先处理上面的提示。') : null,
            h('div', { className: 'od-modal-actions' },
              h('button', { type: 'button', className: 'od-btn', onClick: closeAction, disabled: actionBusy, autoFocus: true, 'data-autofocus': 'true' }, '取消'),
              h('button', {
                type: 'button', className: 'od-btn od-btn-danger-solid', onClick: confirmDelete,
                disabled: actionBusy || !canDelete, 'aria-busy': actionBusy ? 'true' : undefined,
              }, actionBusy
                ? h(React.Fragment, null, h(SpinnerIcon, { className: 'od-btn-spinner' }), '正在删除…')
                : '确认删除数据集'),
            ),
          );
        } else {
          const plan = a.plan;
          const target = plan.target || {};
          const canDelete = plan.can_delete !== false;
          const filesToDelete = Array.isArray(plan.files_to_delete) ? plan.files_to_delete : [];
          const warnings = canDelete ? [] : (plan.warnings || []);
          body = h(React.Fragment, null,
            h('p', { className: 'od-modal-desc' }, '只删除本地文件，组件信息与下载源保留，之后可重新下载。'),
            h('div', { className: 'od-confirm' },
              h('dl', { className: 'od-facts od-facts-comp' },
                h(Fact, { label: '数据集' }, [plan.title || a.title, plan.dataset_id || a.dataset_id].filter(Boolean).join(' · ')),
                h(Fact, { label: '内容' }, target.name || a.component_name || target.component_id || a.component_id),
                h(Fact, { label: '将删除' }, `${Number(plan.estimated_files) || 0} 个文件 · ${formatAmount(plan.estimated_bytes || 0)}`),
              ),
            ),
            plan.ownership_source === 'exclusive_directory' ? h('div', { className: 'od-notice od-notice-warn' },
              '未登记文件归属，将按独占文件夹删除。',
            ) : null,
            filesToDelete.length ? h('details', { className: 'od-more' },
              h('summary', null, `查看将删除的文件（${filesToDelete.length}）`),
              h('ul', { className: 'od-pathlist' },
                filesToDelete.map((item, idx) => h('li', { key: `${item.path}-${idx}`, className: 'od-pathitem' },
                  h('code', { className: 'od-code' }, item.path),
                  item.size_bytes !== null && item.size_bytes !== undefined ? h('span', { className: 'od-muted' }, formatAmount(item.size_bytes)) : null,
                )),
              ),
            ) : null,
            warnings.map((warning, idx) => h('div', { key: idx, className: 'od-notice od-notice-warn' }, warning)),
            !canDelete ? h('div', { className: 'od-notice od-notice-error' }, '当前状态无法删除本地内容，请先处理上面的提示。') : null,
            h('div', { className: 'od-modal-actions' },
              h('button', { type: 'button', className: 'od-btn', onClick: closeAction, disabled: actionBusy, autoFocus: true, 'data-autofocus': 'true' }, '取消'),
              h('button', {
                type: 'button', className: 'od-btn od-btn-danger-solid', onClick: confirmDelete,
                disabled: actionBusy || !canDelete, 'aria-busy': actionBusy ? 'true' : undefined,
              }, actionBusy
                ? h(React.Fragment, null, h(SpinnerIcon, { className: 'od-btn-spinner' }), '正在删除…')
                : '确认删除本地内容'),
            ),
          );
        }
        return h('div', {
          className: 'od-modal-backdrop', role: 'presentation',
          onMouseDown: (e) => { if (e.target === e.currentTarget && !actionBusy) setActionDialog(null); },
        }, h('div', {
          className: `od-modal${a.type === 'trash' ? ' od-modal-wide' : ''}`,
          role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'od-action-title',
          ref: actionDialogRef,
        },
          h('div', { className: 'od-modal-head' },
            h('h2', { className: 'od-modal-title', id: 'od-action-title' }, modalTitle),
            h('button', { type: 'button', className: 'od-closebtn', onClick: closeAction, disabled: actionBusy, 'aria-label': '关闭' }, '×'),
          ),
          h('div', {
            key: `${a.type}:${a.step || 'ready'}:${a.purgeConfirm ? 'purge' : 'main'}`,
            className: 'od-modal-modebody',
          }, body),
          a.error && a.step !== 'error' ? h('div', { className: 'od-notice od-notice-error', role: 'alert' }, a.error) : null,
        ));
      })() : null;

      const writeModal = writeModalOpen ? (() => {
        const busy = Boolean(writeAction);
        let body = null;
        let modalTitle = '待处理操作';
        if (writeConfirm) {
          modalTitle = '确认继续执行';
          const pending = writeConfirm.pending || {};
          const conf = pendingWriteConfirmation(writeConfirm.plan, pending);
          const warnings = conf.warnings || [];
          const backToPending = () => {
            if (busy) return;
            setWriteConfirm(null);
            setWriteError('');
          };
          const confirmActions = h('div', { className: 'od-modal-actions' },
            h('button', {
              type: 'button', className: 'od-btn', disabled: busy,
              'data-write-safe': 'true', 'data-autofocus': 'true', onClick: backToPending,
            }, '返回'),
            h('button', {
              type: 'button', className: 'od-btn od-btn-danger-solid',
              disabled: busy || !conf.canProceed, 'aria-busy': busy ? 'true' : undefined,
              onClick: () => resolvePendingWrite(pending, 'continue', true),
            }, busy
              ? h(React.Fragment, null, h(SpinnerIcon, { className: 'od-btn-spinner' }), '处理中…')
              : '确认继续执行'),
          );
          if (conf.type === 'trash-purge') {
            body = h(React.Fragment, null,
              h('p', { className: 'od-modal-desc' }, '此操作将永久清空下列在线库回收站中的数据集壳子，无法恢复。请再次确认后继续。'),
              h('div', { className: 'od-confirm' },
                h('dl', { className: 'od-facts od-facts-comp' },
                  h(Fact, { label: '操作' }, pendingWriteKindLabel(pending.kind)),
                  h(Fact, { label: '将永久清空' }, `${conf.total} 项数据集壳子`),
                ),
                conf.libraries.length ? h('ul', { className: 'od-danger-list' },
                  conf.libraries.map((item) => h('li', { key: item.id || item.name }, `${item.name}：${item.count} 项`)),
                ) : null,
              ),
              !conf.canProceed ? h('div', { className: 'od-notice od-notice-error' }, '没有可清空的在线库回收站条目，无法继续执行。') : null,
              confirmActions,
            );
          } else if (conf.type === 'delete-dataset') {
            body = h(React.Fragment, null,
              h('p', { className: 'od-modal-desc' }, '将永久删除内容文件，并把数据集信息移入回收站；恢复后组件为未下载，可重新下载。请再次确认。'),
              h('div', { className: 'od-confirm' },
                h('dl', { className: 'od-facts od-facts-comp' },
                  h(Fact, { label: '数据集' }, [conf.title, conf.dataset_id].filter(Boolean).join(' · ') || pending.dataset_id || ''),
                  h(Fact, { label: '将删除' }, `${conf.bundle_count} 个 bundle · ${conf.content_files} 个文件 · ${formatAmount(conf.content_bytes)}`),
                ),
                conf.components.length ? h('details', { className: 'od-more' },
                  h('summary', null, `查看受影响内容组件（${conf.components.length}）`),
                  h('ul', { className: 'od-pathlist' }, conf.components.map((component, idx) => h('li', {
                    key: `${component.component_id}-${idx}`, className: 'od-pathitem',
                  },
                    h('code', { className: 'od-code' }, component.name || component.component_id),
                    component.component_id && component.name !== component.component_id
                      ? h('span', { className: 'od-muted' }, component.component_id) : null,
                  ))),
                ) : null,
              ),
              conf.assets.length ? h('div', { className: 'od-notice od-notice-warn' },
                `将保留引用该数据集的可复用资产：${conf.assets.join('、')}。`,
              ) : null,
              warnings.map((warning, idx) => h('div', { key: idx, className: 'od-notice od-notice-warn' }, warning)),
              !conf.canProceed ? h('div', { className: 'od-notice od-notice-error' }, '当前状态无法继续删除该数据集。') : null,
              confirmActions,
            );
          } else {
            body = h(React.Fragment, null,
              h('p', { className: 'od-modal-desc' }, '只删除本地文件，组件信息与下载源保留，之后可重新下载。请再次确认。'),
              h('div', { className: 'od-confirm' },
                h('dl', { className: 'od-facts od-facts-comp' },
                  h(Fact, { label: '数据集' }, [conf.title, conf.dataset_id].filter(Boolean).join(' · ') || pending.dataset_id || ''),
                  h(Fact, { label: '内容' }, conf.component_name || conf.component_id || ''),
                  h(Fact, { label: '将删除' }, `${conf.estimated_files} 个文件 · ${formatAmount(conf.estimated_bytes)}`),
                ),
                conf.ownership_source === 'exclusive_directory'
                  ? h('div', { className: 'od-notice od-notice-warn' }, '未登记文件归属，将按独占文件夹删除。') : null,
                conf.files_to_delete.length ? h('details', { className: 'od-more' },
                  h('summary', null, `查看将删除的文件（${conf.files_to_delete.length}）`),
                  h('ul', { className: 'od-pathlist' }, conf.files_to_delete.map((item, idx) => h('li', {
                    key: `${item.path}-${idx}`, className: 'od-pathitem',
                  },
                    h('code', { className: 'od-code' }, item.path),
                    item.size_bytes !== null && item.size_bytes !== undefined
                      ? h('span', { className: 'od-muted' }, formatAmount(item.size_bytes)) : null,
                  ))),
                ) : null,
              ),
              warnings.map((warning, idx) => h('div', { key: idx, className: 'od-notice od-notice-warn' }, warning)),
              !conf.canProceed ? h('div', { className: 'od-notice od-notice-error' }, '当前状态无法继续删除本地内容。') : null,
              confirmActions,
            );
          }
        } else {
          body = h(React.Fragment, null,
            h('p', { className: 'od-modal-desc' }, '以下写操作已在之前确认，但尚未完成。系统不会自动执行；请先核对目标，再选择继续或取消。破坏性操作继续前会再次确认。'),
            pendingWriteJobs.length ? h('div', { className: 'od-write-list' }, pendingWriteJobs.map((pending) => {
              const alive = Boolean(pending.process_alive);
              const disabled = busy || alive;
              const busyThis = writeAction?.id === pending.id;
              const continueBusy = busyThis && writeAction?.action === 'continue';
              const cancelBusy = busyThis && writeAction?.action === 'cancel';
              const target = pendingWriteTarget(pending, libraries);
              const busyTitle = busyThis ? '正在处理，请稍候' : '正在处理其他操作，请稍候';
              return h('div', { key: pending.id, className: 'od-write-item' },
                h('div', { className: 'od-write-main' },
                  h('div', { className: 'od-write-title' },
                    pendingWriteKindLabel(pending.kind),
                    target ? h('span', { className: 'od-write-target' }, ` · ${target}`) : null,
                  ),
                  h('div', { className: 'od-small od-muted' }, [pending.id, formatWhen(pending.created_at)].filter(Boolean).join(' · ')),
                  h('div', { className: 'od-small od-write-status' }, pendingWriteStatusText(pending)),
                  pending.error ? h('div', { className: 'od-joberror' }, pending.error) : null,
                ),
                h('div', { className: 'od-write-actions' },
                  h('button', {
                    type: 'button', className: 'od-btn od-btn-sm', disabled,
                    'aria-busy': continueBusy ? 'true' : undefined,
                    title: alive ? '上次进程仍在运行，请稍候' : (busy ? busyTitle : '重新核对并继续这条写操作'),
                    onClick: () => resolvePendingWrite(pending, 'continue', false),
                  }, continueBusy
                    ? h(React.Fragment, null, h(SpinnerIcon, { className: 'od-btn-spinner' }), '处理中…')
                    : '继续任务'),
                  h('button', {
                    type: 'button', className: 'od-btn od-btn-sm od-btn-danger', disabled,
                    'aria-busy': cancelBusy ? 'true' : undefined,
                    title: alive ? '上次进程仍在运行，无法取消' : (busy ? busyTitle : '取消这条待处理操作，不再执行'),
                    onClick: () => resolvePendingWrite(pending, 'cancel', false),
                  }, cancelBusy
                    ? h(React.Fragment, null, h(SpinnerIcon, { className: 'od-btn-spinner' }), '处理中…')
                    : '取消任务'),
                ),
              );
            })) : h('div', { className: 'od-empty od-empty-inline' }, h('div', { className: 'od-muted' }, '暂无待处理操作。')),
          );
        }
        return h('div', {
          className: 'od-modal-backdrop', role: 'presentation',
          onMouseDown: (e) => { if (e.target === e.currentTarget) closeWriteModal(); },
        }, h('div', {
          className: 'od-modal od-modal-wide od-write-modal',
          role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'od-write-title',
          ref: writeDialogRef,
        },
          h('div', { className: 'od-modal-head' },
            h('h2', { className: 'od-modal-title', id: 'od-write-title' }, modalTitle),
            h('button', {
              type: 'button', className: 'od-closebtn', onClick: closeWriteModal, disabled: busy,
              'aria-label': '关闭', 'data-autofocus': !writeConfirm ? 'true' : undefined,
            }, '×'),
          ),
          h('div', {
            key: writeConfirm ? `confirm:${writeConfirm.pending?.id || ''}` : 'list',
            className: 'od-modal-modebody',
          }, body),
          writeError ? h('div', { className: 'od-notice od-notice-error', role: 'alert' }, writeError) : null,
        ));
      })() : null;

      return h('div', { className: 'od-root' },
        head,
        h('div', {
          className: 'od-main', ref: mainRef,
          onScroll: (e) => {
            const top = e.currentTarget.scrollTop;
            savedMainScroll = { viewKey, top };
            if (!selectedKey) {
              listScrollRef.current = top;
              if (savedView) savedView.listScrollTop = listScrollRef.current;
            }
          },
        },
          h('div', { className: 'od-page' },
            h(LibraryTabs, {
              libraries, datasets, scope: libraryScope, onChange: changeScope,
              renameId, renameName, renameBusy,
              onRenameStart: startRename, onRenameChange: setRenameName,
              onRenameSubmit: submitRename, onRenameCancel: cancelRename,
            }),
            state.error && datasets.length ? h('div', { className: 'od-notice od-notice-warn' }, `刷新目录失败：${state.error}。当前显示本地缓存。`) : null,
            offline.length ? h('div', { className: 'od-notice od-notice-warn' }, `离线库：${offline.map((l) => l.name).join('、')}。可查看缓存元数据，连接磁盘后刷新。`) : null,
            dupCount ? h('div', { className: 'od-notice od-notice-warn' }, `发现 ${dupCount} 组跨库重复数据集；不会自动合并或删除。`) : null,
            (cat.warnings || []).filter((w) => !/offline/i.test(w) && !/离线/.test(w)).slice(0, 2).map((w, i) => h('div', { className: 'od-notice od-notice-warn', key: i }, w)),

            state.error && !datasets.length ? h('div', { className: 'od-notice od-notice-error' }, `无法读取本地目录：${state.error}`) : null,
            !state.loading && !state.error && !libraries.length ? h('div', { className: 'od-empty' },
              h('div', { className: 'od-empty-title' }, '还没有登记本地库'),
              h('div', { className: 'od-muted' }, '创建空库，或登记磁盘上已有的库。'),
              h('div', { className: 'od-empty-actions' },
                h('button', {
                  type: 'button', className: 'od-btn od-btn-primary',
                  onClick: () => openDialog('create'), title: '新建空库或登记已有库',
                }, '添加库'),
              ),
            ) : null,
            !selected && libraries.length ? h(DatasetList, {
              datasets, libraries, scope: libraryScope, setScope: setLibraryScope,
              query, setQuery, filters, setFilters, category, setCategory, sort, setSort,
              onOpen: openListDataset,
              scanning: backgroundRunning && background.reason === 'register',
            }) : null,
            selected && editOpen ? h(DatasetEditor, {
              key: selectedKey, dataset: selected, form: editForm, setForm: setEditForm,
              newType: editNewType, setNewType: setEditNewType,
              typeSuggestions: dataTypeSuggestions, speciesSuggestions,
              error: editError, busy: editBusy, onSubmit: submitEdit, onCancel: () => { if (!editBusy) setEditOpen(false); },
            }) : selected ? h(DatasetDetail, {
              key: selectedKey, dataset: selected, catalogGeneratedAt: cat.generated_at || null,
              section: detailSection, onSectionChange: setDetailSection,
              onBack: backToList,
              duplicates: cat.duplicates || [], onOpenDataset: openDatasetById, onEdit: openEditor,
              onOpenFolder: openLocalFolder,
              downloadJobs, onDownload: (dataset, componentId) => startDownload(dataset, [componentId], false),
              onDownloadAll: (dataset, componentIds) => (Array.isArray(componentIds) && componentIds.length
                ? startDownload(dataset, componentIds, false)
                : startDownload(dataset, null, true)), onRetryDownload: retryDownload,
              onDeleteDataset: previewDatasetDelete, onDeleteContent: previewContentDelete,
            }) : null,
          ),
        ),
        snowEggOn ? h(SnowLayer, { paused: aboutOpen }) : null,
        dialogs,
        actionModal,
        writeModal,
        aboutModal,
        toast ? h('div', { className: 'od-toast', role: 'status', 'aria-live': 'polite' }, toast) : null,
      );
    }

    const CSS = `
.od-root {
  /* Theme-adaptive tokens: DSH's light alias values are too faint on white for this dense panel. */
  --od-label-secondary: color-mix(in srgb, var(--dsw-alias-label-primary) 78%, var(--dsw-alias-bg-base));
  --od-surface-subtle: color-mix(in srgb, var(--dsw-alias-label-primary) 11%, var(--dsw-alias-bg-base));
  --od-border-subtle: color-mix(in srgb, var(--dsw-alias-label-primary) 22%, var(--dsw-alias-bg-base));
  --od-border-strong: color-mix(in srgb, var(--dsw-alias-label-primary) 32%, var(--dsw-alias-bg-base));
  --od-text-warn: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 55%, var(--dsw-alias-label-primary));
  --od-text-error: color-mix(in srgb, var(--dsw-alias-state-error-primary) 78%, var(--dsw-alias-label-primary));
  --od-shadow-sm: 0 4px 16px rgba(0, 0, 0, .16);
  --od-shadow-lg: 0 12px 34px rgba(0, 0, 0, .24), 0 2px 6px rgba(0, 0, 0, .10);
  position: relative; display: flex; flex-direction: column; height: 100%; min-height: 0; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base); font: 13px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
}
.od-root { color-scheme: light; }
body[data-ds-dark-theme] .od-root { color-scheme: dark; }
    .od-snow-layer { position: absolute; inset: 0; z-index: 30; overflow: hidden; pointer-events: none; }
.od-snow-paused { opacity: 0; visibility: hidden; }
.od-snow-canvas { display: block; width: 100%; height: 100%; pointer-events: none; }
.od-head { position: relative; z-index: auto; flex: none; display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 16px 28px 13px; }
.od-heading { min-width: 0; }
.od-title { margin: 0; font-size: 20px; font-weight: 600; line-height: 1.3; letter-spacing: 0; }
.od-title-row { display: flex; align-items: center; gap: 7px; min-width: 0; }
.od-aboutbtn { position: relative; overflow: visible; display: inline-flex; align-items: center; justify-content: center; width: 21px; height: 21px; padding: 0; box-sizing: border-box; flex: none; border: 0; border-radius: 5px; background: var(--od-surface-subtle); color: var(--od-label-secondary); font: inherit; line-height: 1; cursor: pointer; }
.od-aboutbtn .od-abouticon { display: block; width: 11.25px; height: 11.25px; flex: none; }
.od-aboutbtn-hat { position: absolute; top: -16px; right: -4px; width: 27px; height: 23px; overflow: visible; z-index: 2; filter: drop-shadow(0 2px 3px rgba(0, 0, 0, .35)); transform: rotate(-4deg); transform-origin: 50% 92%; animation: od-abouthat-sway 3.6s ease-in-out infinite; }
.od-aboutbtn:hover .od-aboutbtn-hat, .od-aboutbtn:focus-visible .od-aboutbtn-hat { animation-duration: 1.15s; }
    @keyframes od-abouthat-sway { 0%, 100% { transform: rotate(-6deg) translateY(0); } 50% { transform: rotate(-1deg) translateY(-1px); } }
.od-aboutbtn:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 17%, var(--dsw-alias-bg-base)); color: var(--dsw-alias-label-primary); }
.od-aboutbtn:active { background: color-mix(in srgb, var(--dsw-alias-label-primary) 21%, var(--dsw-alias-bg-base)); }
.od-sub { margin-top: 3px; font-size: 12px; line-height: 1.4; color: var(--od-label-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.od-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
.od-actions > .od-btn { height: 32px; box-sizing: border-box; padding-top: 0; padding-bottom: 0; }
.od-iconbtn { position: relative; width: 32px; height: 32px; padding: 0; box-sizing: border-box; justify-content: center; }
.od-iconbtn-active { color: var(--dsw-alias-brand-primary); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, var(--od-border-subtle)); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent); }
.od-iconbtn-active:hover:not(:disabled) { color: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, transparent); }
.od-downloadicon { display: block; width: 16px; height: 16px; flex: none; overflow: visible; }
.od-downloadicon-active .od-download-arrow { animation: od-download-bounce .9s ease-in-out infinite; }
@keyframes od-download-bounce { 0%, 100% { transform: translateY(-1.5px); opacity: .55; } 45%, 62% { transform: translateY(2.5px); opacity: 1; } }
.od-count-badge { position: absolute; top: -5px; right: -5px; min-width: 15px; height: 15px; padding: 0 4px; box-sizing: border-box; border-radius: 999px; background: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-base); font-size: 10px; font-weight: 600; line-height: 15px; text-align: center; font-variant-numeric: tabular-nums; }
.od-btn-withicon { gap: 6px; }
.od-btnicon { display: block; width: 15px; height: 15px; flex: none; }
.od-dlslot { display: inline-flex; align-items: center; justify-content: center; flex: none; }
.od-dlbtn { min-width: 44px; box-sizing: border-box; justify-content: center; gap: 0; flex: none; }
.od-dlbtn[aria-disabled="true"] { cursor: default; }
.od-dlbtn[aria-disabled="true"]:hover { background: var(--dsw-alias-bg-layer-1); border-color: var(--od-border-subtle); }
.od-dlbtn-progress { gap: 5px; color: var(--dsw-alias-brand-primary); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 42%, var(--od-border-subtle)); }
.od-dlbtn-warn { color: var(--od-text-warn); border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 35%, var(--od-border-subtle)); }
.od-dlbtn-error { color: var(--od-text-error); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 42%, var(--od-border-subtle)); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, var(--dsw-alias-bg-layer-1)); }
.od-dlbtn .od-spinner { width: 16px; height: 16px; margin: 0; color: inherit; }
.od-dlring { display: block; width: 16px; height: 16px; flex: none; color: currentColor; }
.od-dlring svg { display: block; width: 16px; height: 16px; }
.od-dlring-track, .od-dlring-fill { fill: none; stroke-width: 2.5; }
.od-dlring-track { stroke: color-mix(in srgb, currentColor 20%, transparent); }
.od-dlring-fill { stroke: currentColor; stroke-linecap: round; transform: rotate(-90deg); transform-origin: 50% 50%; transition: stroke-dashoffset .35s linear; }
.od-dlring-text { font-size: 11.5px; line-height: 1; font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }
.od-download-wrap { position: relative; display: inline-flex; }
.od-download-pop { position: absolute; top: calc(100% + 8px); right: 0; z-index: 40; width: min(390px, calc(100vw - 32px)); max-height: min(65vh, 520px); display: flex; flex-direction: column; overflow: hidden; background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--od-border-strong); border-radius: 10px; box-shadow: var(--od-shadow-lg); }
.od-download-pophead { flex: none; display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; padding: 11px 12px 9px; border-bottom: 1px solid var(--od-border-subtle); }
.od-download-poptitle { font-size: 13px; font-weight: 600; line-height: 1.45; }
.od-download-popactions { display: flex; align-items: center; gap: 6px; flex: none; }
.od-download-popactions .od-download-clear { flex: none; box-sizing: border-box; height: 26px; padding: 0 9px; gap: 0; line-height: 1; border: 0; border-radius: 6px; }
.od-download-popactions .od-download-close { display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; padding: 0; border-radius: 6px; flex: none; box-sizing: border-box; }
.od-download-popactions .od-download-close:hover:not(:disabled) { background: var(--od-surface-subtle); }
.od-download-popactions .od-download-close svg { display: block; }
.od-download-list { overflow: auto; padding: 8px; display: flex; flex-direction: column; gap: 8px; }
.od-download-item { flex: none; border: 1px solid var(--od-border-subtle); border-radius: 8px; padding: 9px 10px; display: flex; flex-direction: column; gap: 6px; background: var(--dsw-alias-bg-base); }
.od-download-rowtop { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; }
.od-download-rowactions { display: flex; align-items: center; gap: 6px; flex: none; }
.od-download-delete { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; padding: 0; border: 0; border-radius: 6px; background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 16%, transparent); color: var(--dsw-alias-state-error-primary); cursor: pointer; flex: none; box-sizing: border-box; }
.od-download-delete:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 24%, transparent); }
.od-download-delete:disabled { opacity: .4; cursor: default; }
.od-download-target { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.od-download-name { font-size: 12.5px; font-weight: 550; line-height: 1.45; overflow-wrap: anywhere; }
.od-download-components { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.od-progress { height: 5px; border-radius: 999px; background: var(--od-surface-subtle); overflow: hidden; }
.od-progress-fill { display: block; height: 100%; border-radius: inherit; background: var(--dsw-alias-brand-primary); transition: width .25s ease; }
.od-progress-fill-error { background: var(--dsw-alias-state-error-primary); }
.od-download-detail { line-height: 1.45; overflow-wrap: anywhere; }
.od-download-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.od-download-library { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.od-download-empty { padding: 22px 12px; text-align: center; color: var(--od-label-secondary); font-size: 12.5px; }
.od-main { flex: 1; min-width: 0; min-height: 0; overflow-x: hidden; overflow-y: auto; scrollbar-gutter: stable; padding: 6px 28px 52px; }
.od-page { max-width: 1180px; width: 100%; margin: 0 auto; display: flex; flex-direction: column; gap: 12px; }
.od-view { display: flex; flex-direction: column; gap: 12px; }
.od-loading { margin: 90px auto; text-align: center; color: var(--od-label-secondary); font-size: 13px; }
.od-btn { display: inline-flex; align-items: center; gap: 5px; border: 1px solid var(--od-border-subtle); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); border-radius: 8px; padding: 5px 11px; font: inherit; font-size: 12.5px; line-height: 1.5; cursor: pointer; white-space: nowrap; }
.od-btn:hover:not(:disabled) { background: var(--od-surface-subtle); border-color: var(--od-border-strong); }
.od-btn:disabled { opacity: .55; cursor: default; }
.od-btn[aria-busy="true"]:disabled { opacity: 1; }
.od-btn-primary { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-base); font-weight: 500; }
.od-btn-primary:hover:not(:disabled) { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); opacity: .9; }
.od-refreshbtn { min-width: 50px; justify-content: center; }
.od-spinner { display: block; width: 16px; height: 16px; flex: none; color: var(--dsw-alias-label-primary); animation: od-spin .8s linear infinite; }
.od-spinner.od-btn-spinner { width: 14px; height: 14px; color: inherit; }
@keyframes od-spin { to { transform: rotate(360deg); } }
.od-btn-ghost { background: transparent; border-color: transparent; color: var(--od-label-secondary); }
.od-btn-ghost:hover:not(:disabled) { background: var(--od-surface-subtle); border-color: transparent; color: var(--dsw-alias-label-primary); }
.od-btn-sm { padding: 3px 9px; font-size: 12px; border-radius: 6px; }
.od-btn-danger { color: var(--dsw-alias-state-error-primary); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 14%, transparent); border-color: transparent; }
.od-btn-danger:hover:not(:disabled) { color: var(--dsw-alias-state-error-primary); border-color: transparent; background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 20%, transparent); }
.od-btn-danger-solid { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 26%, transparent); border-color: transparent; color: var(--dsw-alias-state-error-primary); font-weight: 600; }
.od-btn-danger-solid:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 32%, transparent); border-color: transparent; opacity: 1; }
.od-linkbtn { border: 0; background: transparent; color: var(--dsw-alias-brand-primary); font: inherit; font-size: inherit; cursor: pointer; padding: 0; text-align: left; }
.od-linkbtn:hover { text-decoration: underline; }
    .od-btn:focus-visible, .od-aboutbtn:focus-visible, .od-about-linkbtn:focus-visible, .od-about-tipbtn:focus-visible, .od-thanks-btn:focus-visible, .od-thanks-viewport:focus-visible, .od-tip-amount:focus-visible, .od-dlbtn:focus-visible, .od-linkbtn:focus-visible, .od-row:focus-visible, .od-chip:focus-visible, .od-chip-remove:focus-visible, .od-category:focus-visible, .od-tab:focus-visible, .od-mode-tab:focus-visible, .od-menutrigger:focus-visible, .od-menu-option:focus-visible, .od-libtab:focus-visible, .od-libtab-edit:focus-visible, .od-libtab-action:focus-visible, .od-input:focus-visible, .od-closebtn:focus-visible, .od-download-delete:focus-visible, .od-root summary:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
    .od-thanks-switch:focus-visible { outline: 2px solid #ffe08a; outline-offset: 2px; }
.od-notice { border-radius: 8px; padding: 8px 11px; font-size: 12.5px; line-height: 1.5; border: 1px solid var(--od-border-subtle); background: var(--dsw-alias-bg-layer-1); }
.od-notice-ok { border-color: var(--dsw-alias-state-success-primary); }
.od-notice-warn { border-color: var(--dsw-alias-state-warn-primary); }
.od-notice-error { border-color: var(--dsw-alias-state-error-primary); }
.od-tabs { display: flex; align-items: center; gap: 20px; border-bottom: 1px solid var(--od-border-subtle); }
.od-top-tabs { margin-top: 2px; }
.od-detail-nav { display: flex; align-items: center; gap: 12px; padding: 0 20px; border-bottom: 1px solid var(--od-border-subtle); }
.od-detail-nav .od-detail-tabs { flex: 1 1 auto; min-width: 0; padding: 0; border-bottom: 0; overflow-x: auto; overflow-y: hidden; scrollbar-width: none; -ms-overflow-style: none; }
.od-detail-nav .od-detail-tabs::-webkit-scrollbar { display: none; width: 0; height: 0; }
.od-detail-nav .od-tab { flex: none; }
.od-tab { position: relative; display: inline-flex; align-items: center; gap: 6px; border: 0; background: transparent; color: var(--od-label-secondary); font: inherit; font-size: 13px; line-height: 1.5; padding: 8px 1px 9px; margin-bottom: -1px; cursor: pointer; }
.od-tab:hover { color: var(--dsw-alias-label-primary); }
.od-tab-on { color: var(--dsw-alias-label-primary); font-weight: 600; border-bottom: 2px solid var(--dsw-alias-brand-primary); }
.od-tab-count { font-size: 11px; font-weight: 500; color: var(--od-label-secondary); background: var(--od-surface-subtle); border-radius: 999px; padding: 0 6px; line-height: 17px; }
.od-libtabs { display: flex; align-items: center; gap: 2px; flex-wrap: wrap; border-bottom: 1px solid var(--od-border-subtle); margin-bottom: 2px; }
.od-libtab-group { position: relative; display: inline-flex; align-items: center; margin-bottom: -1px; }
.od-libtab { position: relative; display: inline-flex; align-items: center; gap: 6px; border: 0; border-bottom: 2px solid transparent; margin-bottom: -1px; background: transparent; color: var(--od-label-secondary); font: inherit; font-size: 13px; line-height: 1.5; padding: 7px 11px 8px; cursor: pointer; }
.od-libtabs > .od-libtab:first-child { padding-left: 1px; }
.od-libtab-group .od-libtab { margin-bottom: 0; }
.od-libtab-group-editable .od-libtab { padding-right: 32px; }
.od-libtab-edit { position: absolute; right: 4px; top: 50%; z-index: 1; display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; padding: 0; border: 0; border-radius: 6px; background: transparent; color: var(--od-label-secondary); cursor: pointer; opacity: 0; pointer-events: none; transform: translateY(-50%); }
.od-libtab-group:hover .od-libtab-edit, .od-libtab-edit:focus-visible { opacity: 1; pointer-events: auto; }
.od-libtab-edit:hover { background: var(--od-surface-subtle); color: var(--dsw-alias-label-primary); }
.od-libtab-editing { gap: 5px; padding-right: 4px; cursor: default; }
.od-libtab-editing .od-libtab-input { width: 176px; max-width: 32vw; height: 26px; padding: 0 7px; box-sizing: border-box; border: 1px solid #c9cdd2; border-radius: 6px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 1.4; outline: none; }
.od-libtab-editing .od-libtab-input:focus { border-color: var(--dsw-alias-brand-primary); }
.od-libtab-action { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; flex: none; padding: 0; border: 0; border-radius: 6px; background: transparent; color: var(--od-label-secondary); cursor: pointer; }
.od-libtab-action:hover:not(:disabled) { background: var(--od-surface-subtle); color: var(--dsw-alias-label-primary); }
.od-libtab-confirm { color: var(--dsw-alias-label-primary); }
.od-libtab-action:disabled { opacity: .5; cursor: default; }
.od-libtab:hover { color: var(--dsw-alias-label-primary); }
.od-libtab-on { color: var(--dsw-alias-label-primary); font-weight: 600; border-bottom-color: var(--dsw-alias-brand-primary); }
.od-libtab-name { max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.od-libtab-state { font-size: 11px; font-weight: 400; color: var(--od-label-secondary); }
.od-libtab-offline .od-libtab-state { color: var(--od-text-warn); }
.od-toolbar-main { display: flex; align-items: center; gap: 16px; }
    .od-categories { width: fit-content; flex: none; margin: 0; }
    .od-categories .od-category { gap: 6px; padding: 5px 11px; font-size: 13px; }
    .od-categories .od-category-count { font-size: 11px; color: var(--od-label-secondary); font-weight: 400; }
    .od-categories .od-category-on .od-category-count { color: var(--od-label-secondary); font-weight: 500; }
.od-chip { display: inline-flex; align-items: center; gap: 5px; border: 1px solid var(--od-border-subtle); border-radius: 7px; background: transparent; color: var(--od-label-secondary); font: inherit; font-size: 12px; padding: 3px 9px; cursor: pointer; white-space: nowrap; }
.od-chip:hover { background: var(--od-surface-subtle); color: var(--dsw-alias-label-primary); }
.od-chip-on { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-label-primary); background: var(--od-surface-subtle); }
.od-chip-off { border-style: dashed; }
.od-chip-removable { padding-right: 4px; }
.od-chip-x { color: var(--od-label-secondary); font-size: 14px; line-height: 1; padding: 0 3px; }
.od-searchrow { display: flex; align-items: center; gap: 8px; }
.od-search-inline { flex: 1; min-width: 240px; max-width: 460px; margin-left: auto; justify-content: flex-end; }
.od-searchbox { position: relative; flex: 1; min-width: 0; display: flex; align-items: center; color: var(--od-label-secondary); }
.od-searchbox > svg { position: absolute; left: 11px; pointer-events: none; }
    .od-input { height: 34px; border: 1px solid var(--od-border-strong); border-radius: 8px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); padding: 0 10px; font: inherit; font-size: 13px; box-sizing: border-box; outline: none; }
    .od-input:focus { border-color: var(--dsw-alias-brand-primary); }
.od-search { width: 100%; padding-left: 34px; background: var(--dsw-alias-bg-layer-1); }
.od-input::placeholder { color: var(--od-label-secondary); opacity: .75; }
    .od-full { width: 100%; }
    .od-menu { position: relative; display: inline-flex; min-width: 0; }
    .od-menu-block { display: flex; width: 100%; }
    .od-menutrigger { display: inline-flex; align-items: center; justify-content: space-between; gap: 8px; height: 30px; padding: 0 8px 0 10px; box-sizing: border-box; border: 1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 16%, transparent); border-radius: 8px; background: color-mix(in srgb, var(--dsw-alias-label-primary) 5%, var(--dsw-alias-bg-base)); color: var(--dsw-alias-label-primary); font: inherit; font-size: 12.5px; line-height: 1.4; cursor: pointer; white-space: nowrap; transition: background-color .14s ease, border-color .14s ease, color .14s ease; }
    .od-menutrigger:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-label-primary) 9%, var(--dsw-alias-bg-base)); border-color: color-mix(in srgb, var(--dsw-alias-label-primary) 26%, transparent); }
    .od-menu-open > .od-menutrigger { border-color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-label-primary) 7%, var(--dsw-alias-bg-base)); }
    .od-menutrigger:disabled { opacity: .55; cursor: default; }
    .od-menutrigger-block { width: 100%; height: 34px; padding: 0 10px; border-radius: 8px; background: var(--dsw-alias-bg-base); border-color: var(--od-border-strong); font-size: 13px; }
    .od-menu-value { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .od-menu-chev { flex: none; color: var(--od-label-secondary); transition: transform .14s ease; }
    .od-menu-open .od-menu-chev { transform: rotate(180deg); }
    .od-menu-pop { position: absolute; top: calc(100% + 5px); left: 0; z-index: 35; box-sizing: border-box; min-width: 100%; width: max-content; max-width: min(360px, calc(100vw - 32px)); max-height: 300px; overflow: auto; padding: 5px; border: 1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 15%, transparent); border-radius: 10px; background: color-mix(in srgb, var(--dsw-alias-bg-layer-1) 30%, var(--dsw-alias-bg-base)); box-shadow: 0 14px 32px rgba(0, 0, 0, .32), 0 1px 3px rgba(0, 0, 0, .2); animation: od-menu-in .14s ease-out; transform-origin: top left; }
    .od-menu-pop-right { left: auto; right: 0; transform-origin: top right; }
    .od-menu-block .od-menu-pop { width: 100%; max-width: 100%; }
    .od-menu-option { display: flex; align-items: center; justify-content: space-between; gap: 12px; width: 100%; box-sizing: border-box; min-height: 30px; padding: 5px 9px; border: 0; border-radius: 7px; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12.5px; line-height: 1.45; text-align: left; cursor: pointer; }
    .od-menu-option:hover, .od-menu-option-active { background: color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent); }
    .od-menu-option:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }
    .od-menu-option-on { font-weight: 550; }
    .od-menu-option-on svg { flex: none; color: var(--dsw-alias-brand-primary); }
    .od-menu-option-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    @keyframes od-menu-in { from { opacity: 0; transform: translateY(-3px) scale(.985); } to { opacity: 1; transform: translateY(0) scale(1); } }
    .od-inlinefilter, .od-sort { display: inline-flex; align-items: center; gap: 6px; min-height: 32px; color: var(--od-label-secondary); font-size: 12px; white-space: nowrap; }
    .od-filter-label { color: var(--od-label-secondary); font-size: 12px; }
.od-resultbar { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 6px 16px; padding: 0 2px; font-size: 12px; color: var(--od-label-secondary); }
.od-inlinefilters { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 14px; min-width: 0; }
.od-list { border: 1px solid var(--od-border-subtle); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); overflow: hidden; }
.od-table .od-listhead, .od-table .od-row { display: grid; grid-template-columns: minmax(260px, 2fr) minmax(124px, .82fr) minmax(84px, .5fr) minmax(172px, .95fr) 82px; align-items: center; column-gap: 18px; }
.od-table.od-table-with-lib .od-listhead, .od-table.od-table-with-lib .od-row { grid-template-columns: minmax(230px, 1.8fr) minmax(118px, .78fr) minmax(80px, .48fr) minmax(166px, .92fr) 78px 110px; }
.od-listhead { padding: 8px 14px; border-bottom: 1px solid var(--od-border-subtle); font-size: 12px; line-height: 1.45; color: var(--od-label-secondary); }
.od-table .od-listhead span { min-width: 0; white-space: nowrap; }
.od-col-size { text-align: right; }
.od-row { width: 100%; border: 0; border-bottom: 1px solid var(--od-border-subtle); background: transparent; color: inherit; font: inherit; text-align: left; padding: 11px 14px; cursor: pointer; }
.od-row:last-child { border-bottom: 0; }
.od-row:hover { background: var(--od-surface-subtle); }
.od-row:focus-visible { outline-offset: -2px; }
.od-cell { display: block; min-width: 0; }
.od-cell-main { display: flex; flex-direction: column; gap: 3px; }
.od-row-title { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; font-size: 13.5px; font-weight: 550; line-height: 1.45; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.od-row-sub { display: flex; align-items: center; gap: 6px; min-width: 0; overflow: hidden; color: var(--od-label-secondary); font-size: 12px; line-height: 1.45; }
.od-row-id { flex: none; font-size: 11.5px; }
.od-row-sub .od-tag { flex: none; }
.od-row-paper { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--od-label-secondary); font-size: 12px; line-height: 1.45; }
.od-type-name { display: block; font-size: 12.5px; line-height: 1.45; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.od-cell-species { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-primary); font-size: 12.5px; line-height: 1.45; }
.od-row-ready { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.od-statusline { display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; line-height: 1.45; white-space: nowrap; color: var(--dsw-alias-label-primary); }
.od-dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; box-sizing: border-box; flex: none; }
.od-dot-ok { background: var(--dsw-alias-state-success-primary); }
.od-dot-warn { background: var(--dsw-alias-state-warn-primary); }
.od-dot-error { background: var(--dsw-alias-state-error-primary); }
.od-dot-idle { background: var(--dsw-alias-state-idle-primary); }
.od-dot-off { background: transparent; border: 1px solid var(--od-label-secondary); opacity: .8; }
.od-ready-detail { color: var(--od-label-secondary); font-size: 11.5px; line-height: 1.4; }
.od-cell-size { color: var(--dsw-alias-label-primary); font-size: 12.5px; line-height: 1.45; text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.od-cell-lib { min-width: 0; color: var(--od-label-secondary); font-size: 12px; line-height: 1.45; }
.od-truncate { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.od-row-assets { color: var(--dsw-alias-brand-primary); font-size: 11.5px; line-height: 1.4; white-space: nowrap; }
.od-mono { font-family: "SF Mono", "Cascadia Mono", Consolas, monospace; font-size: .94em; letter-spacing: 0; }
.od-code { font-family: "SF Mono", "Cascadia Mono", Consolas, monospace; font-size: 12px; color: var(--od-label-secondary); overflow-wrap: anywhere; }
.od-sep { color: var(--od-label-secondary); opacity: .55; }
.od-muted { color: var(--od-label-secondary); }
.od-small { font-size: 12px; }
.od-strong { font-weight: 600; }
.od-mark { background: var(--od-surface-subtle); color: var(--dsw-alias-label-primary); border-radius: 2px; padding: 0; }
.od-tag { display: inline-flex; align-items: center; border: 1px solid var(--od-border-subtle); border-radius: 5px; padding: 0 6px; font-size: 11.5px; line-height: 20px; color: var(--od-label-secondary); white-space: nowrap; background: transparent; }
.od-tag-soft { border-color: transparent; background: var(--od-surface-subtle); padding: 0 5px; line-height: 18px; }
.od-tag-accent { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); }
.od-tags { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 10px; }
.od-empty { padding: 48px 20px; text-align: center; border: 1px solid var(--od-border-subtle); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); }
.od-empty-inline { border: 0; background: transparent; padding: 18px 0; text-align: left; }
.od-empty-title { font-size: 14px; font-weight: 600; margin-bottom: 4px; }
.od-empty-actions { display: flex; justify-content: center; gap: 8px; margin-top: 14px; }
.od-empty .od-muted { font-size: 12.5px; }
.od-empty > .od-btn { margin-top: 14px; }
.od-detailview { display: flex; flex-direction: column; gap: 10px; }
.od-detail-bar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
    .od-back { display: inline-flex; align-items: center; gap: 6px; margin-left: -8px; padding: 4px 8px; border-radius: 7px; font-size: 12.5px; color: var(--od-label-secondary); transition: background-color .14s ease, color .14s ease; }
    .od-back:hover:not(:disabled) { color: var(--dsw-alias-label-primary); text-decoration: none; background: color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent); }
    .od-back:disabled { opacity: .55; cursor: default; }
    .od-backicon { flex: none; transition: transform .14s ease; }
    .od-back:hover:not(:disabled) .od-backicon { transform: translateX(-1.5px); }
.od-detail-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.od-dossier { border: 1px solid var(--od-border-subtle); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); overflow: hidden; }
.od-dossier-head { padding: 18px 20px 14px; }
.od-eyebrow { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; margin-bottom: 8px; color: var(--od-label-secondary); font-size: 12px; }
.od-detail-title { margin: 0; font-size: 20px; font-weight: 600; line-height: 1.4; letter-spacing: -.01em; overflow-wrap: anywhere; }
.od-detail-status { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-top: 8px; color: var(--od-label-secondary); font-size: 12px; }
.od-dossier-edit .od-dossier-head { padding-bottom: 14px; border-bottom: 1px solid var(--od-border-subtle); }
.od-editor-desc { margin: 8px 0 0; color: var(--od-label-secondary); font-size: 12.5px; line-height: 1.55; }
.od-editor-body { padding: 18px 20px 22px; display: flex; flex-direction: column; gap: 14px; max-width: 960px; }
.od-editor-actions { display: flex; justify-content: flex-end; gap: 8px; }
.od-inline-note { margin-top: 8px; color: var(--od-label-secondary); font-size: 12px; line-height: 1.5; }
.od-tabpanel { padding: 16px 20px 22px; }
.od-tabpanel:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }
.od-section { padding: 0 0 16px; margin-bottom: 16px; border-bottom: 1px solid var(--od-border-subtle); }
.od-section:last-child { padding-bottom: 0; margin-bottom: 0; border-bottom: 0; }
.od-section-title { margin: 0 0 8px; font-size: 12.5px; font-weight: 600; line-height: 1.4; color: var(--dsw-alias-label-primary); }
.od-lead { margin: 0; font-size: 13px; line-height: 1.65; color: var(--dsw-alias-label-primary); max-width: 80ch; overflow-wrap: anywhere; }
.od-longtext { margin: 0; font-size: 12.5px; line-height: 1.7; color: var(--od-label-secondary); max-width: 82ch; overflow-wrap: anywhere; white-space: pre-wrap; }
.od-more { margin-top: 6px; font-size: 12px; color: var(--od-label-secondary); }
.od-more > summary { cursor: pointer; width: fit-content; color: var(--dsw-alias-brand-primary); user-select: none; padding: 1px 0; }
.od-more > summary:hover { text-decoration: underline; }
.od-more[open] > summary { margin-bottom: 5px; }
.od-facts { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 24px; row-gap: 8px; margin: 0; }
.od-fact { display: grid; grid-template-columns: 84px minmax(0, 1fr); gap: 8px; align-items: start; }
.od-fact-k { color: var(--od-label-secondary); font-size: 12px; line-height: 1.6; }
.od-fact-v { margin: 0; color: var(--dsw-alias-label-primary); font-size: 12.5px; line-height: 1.6; overflow-wrap: anywhere; min-width: 0; }
.od-facts-comp { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--od-border-subtle); }
.od-links { display: flex; flex-wrap: wrap; gap: 6px; }
    .od-linkchip { display: inline-flex; align-items: center; max-width: 100%; border: 1px solid var(--od-border-subtle); border-radius: 7px; padding: 3px 9px; color: var(--od-label-secondary); text-decoration: none; font-size: 12px; line-height: 1.5; transition: background-color .14s ease, color .14s ease, border-color .14s ease; }
    .od-linkchip:hover { color: var(--dsw-alias-label-primary); background: var(--od-surface-subtle); border-color: color-mix(in srgb, var(--dsw-alias-label-primary) 18%, transparent); }
.od-textlink { color: var(--dsw-alias-brand-primary); text-decoration: none; }
.od-textlink:hover { text-decoration: underline; }
.od-paper-title { font-size: 13px; font-weight: 550; line-height: 1.55; max-width: 80ch; }
.od-paper-cite { margin-top: 3px; color: var(--od-label-secondary); font-size: 12px; line-height: 1.5; }
.od-paper-links { margin-top: 4px; font-size: 12px; }
.od-paper-links a { color: var(--dsw-alias-brand-primary); text-decoration: none; }
.od-paper-links a:hover { text-decoration: underline; }
.od-groups { display: flex; flex-direction: column; gap: 16px; }
.od-group-head { display: flex; align-items: baseline; gap: 8px; margin-bottom: 6px; }
.od-group-head .od-section-title { margin: 0; }
.od-group-head .od-muted { font-size: 11.5px; }
.od-comp-list { border: 1px solid var(--od-border-subtle); border-radius: 8px; overflow: hidden; background: var(--dsw-alias-bg-base); }
.od-comp { border-bottom: 1px solid var(--od-border-subtle); }
.od-comp:last-child { border-bottom: 0; }
.od-comp > summary, .od-asset > summary { list-style: none; }
.od-comp > summary::-webkit-details-marker, .od-asset > summary::-webkit-details-marker { display: none; }
.od-comp-sum { display: grid; grid-template-columns: 14px minmax(0, 1fr) auto; align-items: center; gap: 8px; padding: 9px 11px; cursor: pointer; }
.od-comp-sum:hover { background: var(--od-surface-subtle); }
.od-comp[open] > .od-comp-sum { background: var(--od-surface-subtle); }
.od-chev { color: var(--od-label-secondary); font-size: 16px; line-height: 1; display: inline-block; transition: transform .12s ease; }
details[open] > summary .od-chev { transform: rotate(90deg); }
.od-comp-main { min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.od-comp-name { font-size: 12.5px; font-weight: 500; line-height: 1.45; color: var(--dsw-alias-label-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.od-comp-purpose { font-size: 12px; line-height: 1.4; color: var(--od-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.od-comp-side { display: flex; align-items: center; gap: 10px; white-space: nowrap; }
.od-comp-size { font-size: 11.5px; }
.od-comp-body { padding: 2px 12px 14px 33px; display: flex; flex-direction: column; gap: 10px; }
.od-comp-toolbar { display: flex; justify-content: flex-end; align-items: center; flex: none; }
.od-comp-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.od-comp-job { font-size: 11.5px; line-height: 1.45; font-weight: 500; white-space: nowrap; }
.od-comp-job-warn { color: var(--od-text-warn); }
.od-comp-job-idle { color: var(--od-label-secondary); }
.od-comp-job-error { color: var(--od-text-error); }
.od-comp-job-ok { color: var(--od-label-secondary); }
    .od-download-info { font-size: 12px; line-height: 1.5; color: var(--od-label-secondary); }
    .od-download-loading { margin-top: 4px; }
    .od-morebtn { margin-top: 6px; }
    .od-download-block .od-more { margin-top: 4px; }
.od-jobnote { display: flex; flex-direction: column; gap: 4px; padding: 8px 10px; border: 1px solid var(--od-border-subtle); border-radius: 7px; background: var(--od-surface-subtle); }
.od-jobnote-error { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, var(--od-border-subtle)); }
.od-jobline { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; min-width: 0; }
.od-jobline .od-spinner { width: 14px; height: 14px; }
.od-joberror { color: var(--od-text-error); font-size: 12px; line-height: 1.5; overflow-wrap: anywhere; }
.od-pathlist { margin: 6px 0 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 4px; }
.od-pathitem { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; min-width: 0; }
.od-pathitem .od-code { overflow-wrap: anywhere; }
.od-block { min-width: 0; }
.od-label { margin-bottom: 2px; font-size: 11.5px; font-weight: 600; color: var(--od-label-secondary); }
.od-version-list { display: flex; flex-direction: column; }
.od-version { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 11px 0; border-bottom: 1px solid var(--od-border-subtle); }
.od-version:first-child { padding-top: 2px; }
.od-version:last-child { border-bottom: 0; padding-bottom: 0; }
.od-version-main { min-width: 0; }
.od-version-side { display: flex; flex-direction: column; align-items: flex-end; gap: 3px; flex: none; font-size: 12px; }
.od-list-assets { background: var(--dsw-alias-bg-layer-1); }
.od-asset { border-bottom: 1px solid var(--od-border-subtle); }
.od-asset:last-child { border-bottom: 0; }
.od-asset-sum { display: grid; grid-template-columns: 14px minmax(0, 1fr) auto; align-items: center; gap: 8px; padding: 11px 14px; cursor: pointer; }
.od-asset-sum:hover, .od-asset[open] > .od-asset-sum { background: var(--od-surface-subtle); }
.od-asset-main { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.od-asset-title { font-size: 13px; font-weight: 550; line-height: 1.45; }
.od-asset-sub { display: block; font-size: 12px; line-height: 1.45; color: var(--od-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.od-asset-side { display: flex; align-items: center; gap: 10px; white-space: nowrap; font-size: 12px; }
.od-asset-body { padding: 2px 14px 16px 35px; display: flex; flex-direction: column; gap: 10px; }
.od-linkrow { display: inline-flex; flex-wrap: wrap; gap: 10px; }
.od-modal-backdrop { position: fixed; inset: 0; z-index: 50; background: rgba(0, 0, 0, .44); -webkit-backdrop-filter: blur(3px); backdrop-filter: blur(3px); display: flex; align-items: center; justify-content: center; padding: 24px; animation: od-fade-in .14s ease-out; }
.od-modal { width: min(480px, 100%); max-height: 90vh; overflow: auto; padding: 18px 20px 16px; display: flex; flex-direction: column; gap: 12px; background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--od-border-strong); border-radius: 12px; box-sizing: border-box; box-shadow: var(--od-shadow-lg); animation: od-dialog-in .16s ease-out; }
.od-modal-library { width: min(500px, 100%); min-height: 360px; }
.od-modal-library .od-modal-actions { margin-top: auto; }
    .od-modal-modebody { display: flex; flex-direction: column; gap: 12px; animation: od-mode-in .16s ease-out; }
    .od-reveal { animation: od-mode-in .18s ease-out; }
    .od-download-pop.od-reveal { transform-origin: top right; }
    @keyframes od-mode-in { from { opacity: 0; transform: translateY(3px); } to { opacity: 1; transform: translateY(0); } }
    @keyframes od-fade-in { from { opacity: 0; } to { opacity: 1; } }
    @keyframes od-dialog-in { from { opacity: 0; transform: translateY(4px) scale(.985); } to { opacity: 1; transform: translateY(0) scale(1); } }
.od-modal-wide { width: min(600px, 100%); }
.od-modal-about { width: min(420px, 100%); padding: 18px 22px 16px; gap: 10px; }
.od-modal-about .od-modal-head { align-items: center; }
.od-about-body { display: flex; flex-direction: column; align-items: center; gap: 14px; padding: 6px 0 4px; text-align: center; }
.od-about-hero { display: flex; flex-direction: column; align-items: center; gap: 3px; }
.od-about-mark { display: block; width: 48px; height: 48px; flex: none; margin-bottom: 2px; }
.od-about-name { font-size: 20px; font-weight: 600; line-height: 1.3; letter-spacing: 0; }
.od-about-tagline { font-size: 12.5px; line-height: 1.45; color: var(--od-label-secondary); }
.od-about-links { display: flex; flex-direction: column; align-items: stretch; gap: 8px; width: min(176px, 100%); }
.od-about-linkbtn { display: inline-flex; align-items: center; justify-content: center; box-sizing: border-box; width: 100%; border: 0; border-radius: 8px; background: var(--od-surface-subtle); color: var(--dsw-alias-label-primary); padding: 7px 12px; font: inherit; font-size: 12.5px; line-height: 1.45; cursor: pointer; text-align: center; text-decoration: none; font-variant-numeric: tabular-nums; }
.od-about-linkbtn:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 17%, var(--dsw-alias-bg-base)); }
.od-about-linkbtn:active { background: color-mix(in srgb, var(--dsw-alias-label-primary) 21%, var(--dsw-alias-bg-base)); }
.od-about-pair { display: flex; align-items: stretch; gap: 8px; width: 100%; }
.od-about-pair .od-about-linkbtn { flex: 1; width: auto; min-width: 0; padding-left: 6px; padding-right: 6px; white-space: nowrap; }
.od-about-versionrow .od-about-linkbtn:first-child { flex: 1; }
.od-about-versionrow .od-about-licensebtn { flex: none; padding-left: 10px; padding-right: 10px; }
.od-about-mailbtn { gap: 6px; }
.od-about-mailicon { flex: none; }
.od-about-contactrow { display: flex; align-items: stretch; gap: 8px; width: 100%; }
.od-about-contactrow .od-about-linkbtn { flex: 1; width: auto; min-width: 0; }
    @keyframes od-tipbtn-breathe { 0%, 100% { box-shadow: 0 2px 10px rgba(92, 63, 255, .36), 0 0 14px rgba(54, 230, 210, .24), inset 0 1px 0 rgba(255, 255, 255, .2); } 50% { box-shadow: 0 3px 16px rgba(92, 63, 255, .58), 0 0 24px rgba(255, 139, 216, .4), inset 0 1px 0 rgba(255, 255, 255, .3); } }
    @keyframes od-tipbtn-shine { 0%, 55% { transform: translateX(-160%) skewX(-18deg); opacity: 0; } 65% { opacity: 1; } 85%, 100% { transform: translateX(320%) skewX(-18deg); opacity: 0; } }
    @keyframes od-tipbtn-sleigh-ride { 0% { transform: translate(-52px, 0); opacity: 0; } 5% { opacity: 1; } 26% { transform: translate(8px, 0); opacity: 1; } 58% { transform: translate(8px, 0); opacity: 1; } 82% { transform: translate(64px, 0); opacity: 1; } 84%, 100% { transform: translate(64px, 0); opacity: 0; } }
    @keyframes od-tipbtn-gallop-a { 0% { transform: rotate(24deg); } 6.5% { transform: rotate(-24deg); } 13% { transform: rotate(24deg); } 19.5% { transform: rotate(-24deg); } 26% { transform: rotate(0deg); } 58% { transform: rotate(0deg); } 64.5% { transform: rotate(24deg); } 71% { transform: rotate(-24deg); } 77.5% { transform: rotate(24deg); } 84%, 100% { transform: rotate(0deg); } }
    @keyframes od-tipbtn-gallop-b { 0% { transform: rotate(-24deg); } 6.5% { transform: rotate(24deg); } 13% { transform: rotate(-24deg); } 19.5% { transform: rotate(24deg); } 26% { transform: rotate(0deg); } 58% { transform: rotate(0deg); } 64.5% { transform: rotate(-24deg); } 71% { transform: rotate(24deg); } 77.5% { transform: rotate(-24deg); } 84%, 100% { transform: rotate(0deg); } }
    @keyframes od-tipbtn-snowfall { from { transform: translateY(-64px); } to { transform: translateY(64px); } }
    @keyframes od-tipbtn-star-soft { 0%, 100% { opacity: .35; } 50% { opacity: 1; } }
    @keyframes od-tipbtn-twinkle { 0%, 100% { transform: scale(.55); opacity: .55; } 50% { transform: scale(1.15); opacity: 1; } }
    .od-about-tipbtn { position: relative; isolation: isolate; flex: none; display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; padding: 0; box-sizing: border-box; border: 0; border-radius: 10px; background: linear-gradient(145deg, #2a1a63 0%, #103c52 55%, #54204a 100%); color: #fff; font: inherit; line-height: 1; cursor: pointer; overflow: visible; box-shadow: 0 2px 10px rgba(92, 63, 255, .36), 0 0 14px rgba(54, 230, 210, .24), inset 0 1px 0 rgba(255, 255, 255, .2); animation: od-tipbtn-breathe 3.8s ease-in-out infinite; transition: transform .18s ease, filter .2s ease; }
    .od-about-tipbtn::before { content: ''; position: absolute; inset: -1.5px; border-radius: 11.5px; padding: 1.5px; background: conic-gradient(from 0deg, #8b6cff, #36e6d2, #ffe08a, #ff8bd8, #8b6cff); -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0); -webkit-mask-composite: xor; mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0); mask-composite: exclude; pointer-events: none; z-index: 2; }
    .od-tipbtn-shine { position: absolute; inset: 0; border-radius: 10px; overflow: hidden; pointer-events: none; z-index: 3; }
    .od-tipbtn-shine::after { content: ''; position: absolute; top: -30%; bottom: -30%; left: 0; width: 42%; background: linear-gradient(90deg, transparent, rgba(255, 255, 255, .58), transparent); opacity: 0; animation: od-tipbtn-shine 4.8s ease-in-out infinite; }
    .od-about-tipbtn:hover { transform: translateY(-1px) scale(1.08); filter: brightness(1.1) saturate(1.1); box-shadow: 0 5px 18px rgba(92, 63, 255, .55), 0 0 26px rgba(255, 139, 216, .45), inset 0 1px 0 rgba(255, 255, 255, .32); }
    .od-about-tipbtn:active { transform: translateY(0) scale(.95); }
    .od-tipbtn-scene { position: absolute; left: 1px; top: 1px; z-index: 1; display: block; width: 30px; height: 30px; border-radius: 8px; overflow: hidden; pointer-events: none; }
    .od-tipbtn-scene svg { display: block; width: 100%; height: 100%; }
    .od-tipbtn-sleigh-run { animation: od-tipbtn-sleigh-ride 6.8s ease-in-out infinite; transform: translate(8px, 0); }
    .od-tipbtn-leg { transform-box: fill-box; transform-origin: 50% 0%; }
    .od-tipbtn-leg-a { animation: od-tipbtn-gallop-a 6.8s ease-in-out infinite; }
    .od-tipbtn-leg-b { animation: od-tipbtn-gallop-b 6.8s ease-in-out infinite; }
    .od-tipbtn-snowflake { animation: od-tipbtn-snowfall linear infinite; }
    .od-tipbtn-star { animation: od-tipbtn-star-soft 3.4s ease-in-out infinite; }
    .od-tipbtn-spark { position: absolute; display: block; pointer-events: none; z-index: 4; background: linear-gradient(135deg, #fffdf0, #ffe08a 48%, #ff9edb); clip-path: polygon(50% 0%, 61% 39%, 100% 50%, 61% 61%, 50% 100%, 39% 61%, 0% 50%, 39% 39%); animation: od-tipbtn-twinkle 2.6s ease-in-out infinite; }
    .od-tipbtn-spark-a { top: -5px; right: -6px; width: 10px; height: 10px; filter: drop-shadow(0 0 4px rgba(255, 214, 120, .95)); }
    .od-tipbtn-spark-b { bottom: -3px; left: -4px; width: 7px; height: 7px; background: linear-gradient(135deg, #e8ffff, #67f0e6); filter: drop-shadow(0 0 3px rgba(92, 233, 224, .9)); animation-delay: .9s; }
    .od-tipbtn-spark-c { top: -1px; left: -4px; width: 4px; height: 4px; background: #fffbe6; border-radius: 50%; clip-path: none; filter: drop-shadow(0 0 4px #ffe08a); animation-delay: 1.6s; }
.od-about-body-detail { align-items: stretch; text-align: left; gap: 10px; padding-top: 2px; }
.od-about-body-detail .od-back { align-self: flex-start; margin-left: -4px; }
.od-about-copy { display: flex; flex-direction: column; gap: 10px; color: var(--od-label-secondary); font-size: 12.5px; line-height: 1.6; }
.od-about-copy p { margin: 0; }
.od-about-copy .od-about-lead { color: var(--dsw-alias-label-primary); font-weight: 550; }
.od-about-copy h3 { margin: 3px 0 0; color: var(--dsw-alias-label-primary); font-size: 12.5px; font-weight: 600; line-height: 1.45; }
.od-about-copy ul, .od-about-copy ol { display: flex; flex-direction: column; gap: 6px; margin: 0; }
.od-about-copy ul { padding-left: 18px; }
.od-about-copy ol { padding-left: 20px; }
.od-about-copy strong { color: var(--dsw-alias-label-primary); font-weight: 600; }
.od-about-copy a { color: var(--dsw-alias-label-primary); text-decoration: underline; text-underline-offset: 2px; }
    .od-about-note { margin: 0; color: var(--od-label-secondary); font-size: 12px; line-height: 1.55; }
    .od-modal-about.od-modal-thanks { position: relative; width: min(460px, calc(100vw - 40px)); padding: 0; gap: 0; overflow: visible; border: 1px solid rgba(255, 224, 138, .5); border-radius: 18px; background: linear-gradient(160deg, #101531 0%, #11315a 45%, #0e4b56 75%, #0a2f3d 100%); box-shadow: 0 24px 60px rgba(3, 8, 24, .55), inset 0 1px 0 rgba(255, 255, 255, .1), 0 0 34px rgba(255, 205, 100, .12); }
    .od-modal-thanks .od-modal-head { position: relative; z-index: 4; padding: 18px 24px 0; align-items: center; }
    .od-thanks-headtools { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .od-thanks-sr { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
    .od-thanks-switch { position: relative; flex: none; width: 34px; height: 20px; padding: 0; box-sizing: border-box; border-radius: 999px; border: 1px solid rgba(255, 224, 138, .32); background: rgba(255, 255, 255, .08); color: #fff7e6; font: inherit; cursor: pointer; transition: background-color .18s ease, border-color .18s ease, box-shadow .18s ease; }
    .od-thanks-switch:hover { border-color: rgba(255, 224, 138, .55); background: rgba(255, 255, 255, .14); }
    .od-thanks-switch-knob { position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 50%; background: linear-gradient(160deg, rgba(255, 247, 230, .85), rgba(255, 224, 138, .55)); box-shadow: 0 1px 3px rgba(0, 0, 0, .35); transition: transform .18s ease, background .18s ease; }
    .od-thanks-switch-on { border-color: rgba(230, 247, 255, .95); background: linear-gradient(135deg, #f2fbff 0%, #a7e2ff 48%, #63bff7 100%); box-shadow: 0 0 12px rgba(150, 220, 255, .65), inset 0 1px 0 rgba(255, 255, 255, .7); }
    .od-thanks-switch-on .od-thanks-switch-knob { transform: translateX(14px); background: radial-gradient(circle at 35% 30%, #ffffff, #dff4ff); box-shadow: 0 1px 4px rgba(30, 95, 140, .45); }
    .od-thanks-switch-on:hover { background: linear-gradient(135deg, #f8fdff, #b9ebff 50%, #7ccaf9); border-color: #ffffff; }
    .od-modal-thanks .od-closebtn { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; padding: 0; border-radius: 50%; border: 1px solid rgba(255, 224, 138, .35); background: rgba(255, 255, 255, .10); color: #fff7e6; line-height: 1; }
    .od-modal-thanks .od-closebtn:hover { background: rgba(255, 224, 138, .22); color: #fff; }
    .od-modal-thanks .od-modal-actions { display: none; }
    .od-modal-thanks .od-about-body { position: relative; z-index: 2; padding: 30px 24px 26px; gap: 12px; align-items: stretch; text-align: left; }
    .od-modal-thanks .od-back { position: relative; z-index: 3; align-self: flex-start; margin-left: 0; padding: 4px 11px; border-radius: 999px; border: 1px solid rgba(255, 224, 138, .28); background: rgba(255, 255, 255, .08); color: #ffe6a0; }
    .od-modal-thanks .od-back:hover { background: rgba(255, 224, 138, .18); color: #fff7e6; }
    .od-thanks-decor { position: absolute; inset: 0; z-index: 1; pointer-events: none; overflow: visible; }
    .od-thanks-backdrop { position: absolute; inset: 0; display: block; width: 100%; height: 100%; overflow: visible; pointer-events: none; }
    .od-thanks-star { animation: od-tipbtn-star-soft 3.4s ease-in-out infinite; }
    .od-thanks-garland { position: absolute; top: -18px; left: -18px; width: calc(100% + 36px); height: 86px; overflow: visible; pointer-events: none; z-index: 2; filter: drop-shadow(0 6px 8px rgba(0, 0, 0, .28)); }
    .od-thanks-bulb { animation: od-thanks-bulb 2.6s ease-in-out infinite; }
    .od-thanks-ornament { transform-box: fill-box; transform-origin: 50% 0%; animation: od-thanks-sway 4.6s ease-in-out infinite alternate; }
    .od-thanks-big-tree { position: absolute; bottom: -60px; width: 200px; height: 286px; overflow: visible; pointer-events: none; z-index: 4; transform-origin: 50% 100%; filter: drop-shadow(0 12px 18px rgba(0, 0, 0, .42)); animation: od-thanks-sway 8s ease-in-out infinite alternate; }
    .od-thanks-big-tree-l { left: -96px; }
    .od-thanks-big-tree-r { right: -96px; animation-delay: -2.7s; }
    .od-thanks-snowbank { position: absolute; bottom: -56px; width: 280px; height: 140px; overflow: visible; pointer-events: none; z-index: 3; filter: drop-shadow(0 8px 14px rgba(0, 0, 0, .3)); }
    .od-thanks-snowbank-l { left: -256px; }
    .od-thanks-snowbank-r { right: -256px; }
    .od-thanks-gifts { position: absolute; overflow: visible; pointer-events: none; z-index: 5; filter: drop-shadow(0 8px 12px rgba(0, 0, 0, .35)); animation: od-thanks-bob 4.6s ease-in-out infinite; }
    .od-thanks-gifts-r { right: -146px; bottom: 6px; width: 170px; height: 150px; }
    .od-thanks-gifts-l { left: -126px; bottom: 28px; width: 130px; height: 114px; animation-delay: -2.2s; }
    .od-thanks-snow { position: absolute; top: -18px; display: block; border-radius: 50%; background: radial-gradient(circle at 35% 35%, #ffffff 0%, rgba(255, 255, 255, .9) 46%, rgba(255, 255, 255, 0) 74%); box-shadow: 0 0 9px rgba(255, 255, 255, .55); animation-name: od-thanks-fall; animation-timing-function: linear; animation-iteration-count: infinite; z-index: 7; }
    .od-thanks-santa-clip { position: fixed; inset: 0; z-index: 1; overflow: hidden; pointer-events: none; }
    .od-thanks-santa-scene { position: absolute; top: 50%; left: 0; width: 380px; height: 162px; margin-top: -81px; overflow: visible; pointer-events: none; z-index: 1; filter: drop-shadow(0 10px 18px rgba(0, 0, 0, .4)); animation: od-thanks-santa-ride 28s linear infinite; }
    .od-thanks-santa-bob { animation: od-thanks-santa-bob 1.5s ease-in-out infinite alternate; }
    .od-thanks-deer-leg { transform-box: fill-box; transform-origin: 50% 0%; }
    .od-thanks-deer-leg-a { animation: od-thanks-deer-gallop-a .55s ease-in-out infinite alternate; }
    .od-thanks-deer-leg-b { animation: od-thanks-deer-gallop-b .55s ease-in-out infinite alternate; }
    .od-thanks-aurora { animation: od-thanks-aurora-flow 12s ease-in-out infinite alternate; }
    .od-thanks-aurora-b { animation-delay: -5s; }
    .od-thanks-sparkle { animation: od-tipbtn-star-soft 3.8s ease-in-out infinite; filter: drop-shadow(0 0 5px rgba(255, 224, 138, .7)); }
    .od-thanks-snowman { position: absolute; left: -178px; bottom: 32px; width: 72px; height: 96px; overflow: visible; pointer-events: none; z-index: 6; filter: drop-shadow(0 8px 12px rgba(0, 0, 0, .35)); animation: od-thanks-bob 5.2s ease-in-out infinite; }
    .od-thanks-tree-star { animation: od-tipbtn-star-soft 3.6s ease-in-out infinite; }
    .od-thanks-viewport { position: relative; z-index: 2; height: 276px; overflow: hidden; border-radius: 10px; background: radial-gradient(ellipse at 50% 45%, rgba(6, 12, 32, 0) 0%, rgba(6, 12, 32, .26) 68%, rgba(6, 12, 32, .5) 100%); -webkit-mask-image: linear-gradient(to bottom, transparent 0%, #000 13%, #000 86%, transparent 100%); mask-image: linear-gradient(to bottom, transparent 0%, #000 13%, #000 86%, transparent 100%); }
    .od-thanks-marquee { position: absolute; top: 0; left: 0; right: 0; display: flex; flex-direction: column; animation: od-thanks-roll 30s linear infinite; will-change: transform; }
    .od-thanks-segment { display: flex; flex-direction: column; align-items: center; gap: 11px; padding: 22px 8px; text-align: center; color: #fff7e6; }
    @keyframes od-thanks-roll { from { transform: translateY(0); } to { transform: translateY(-50%); } }
    @keyframes od-thanks-fall { 0% { transform: translate3d(0, -24px, 0) rotate(0deg); opacity: 0; } 10% { opacity: 1; } 88% { opacity: .92; } 100% { transform: translate3d(-24px, 600px, 0) rotate(180deg); opacity: 0; } }
    @keyframes od-thanks-sway { from { transform: rotate(-2deg); } to { transform: rotate(2deg); } }
    @keyframes od-thanks-bulb { 0%, 100% { opacity: .35; } 50% { opacity: 1; } }
    @keyframes od-thanks-aurora-flow { from { opacity: .1; transform: translateY(-4px); } to { opacity: .26; transform: translateY(4px); } }
    @keyframes od-thanks-santa-ride { from { transform: translateX(-380px); } to { transform: translateX(100vw); } }
    @keyframes od-thanks-santa-bob { from { transform: translateY(-2.5px); } to { transform: translateY(2.5px); } }
    @keyframes od-thanks-deer-gallop-a { from { transform: rotate(-24deg); } to { transform: rotate(24deg); } }
    @keyframes od-thanks-deer-gallop-b { from { transform: rotate(24deg); } to { transform: rotate(-24deg); } }
    @keyframes od-thanks-bob { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-4px); } }
    .od-thanks-title { margin: 0; color: #ffe08a; font-size: 22px; font-weight: 650; line-height: 1.3; letter-spacing: .05em; text-shadow: 0 2px 12px rgba(255, 190, 80, .45); }
    .od-thanks-subtitle { margin: -4px 0 4px; color: rgba(255, 243, 214, .82); font-size: 11px; line-height: 1.4; letter-spacing: .22em; }
    .od-thanks-line { margin: 0; max-width: 360px; color: rgba(255, 247, 230, .96); font-size: 13px; line-height: 1.75; text-shadow: 0 1px 8px rgba(5, 12, 35, .85); }
    .od-thanks-sign { margin: 1px 0 0; color: #ffd166; font-size: 12px; line-height: 1.55; letter-spacing: .1em; text-shadow: 0 1px 6px rgba(5, 12, 35, .7); }
    .od-thanks-actions { position: relative; z-index: 2; display: flex; gap: 10px; width: 100%; }
    .od-thanks-btn { position: relative; flex: 1 1 0; min-width: 0; display: inline-flex; align-items: center; justify-content: center; gap: 6px; box-sizing: border-box; padding: 9px 12px; border-radius: 11px; font: inherit; font-size: 12.5px; line-height: 1.45; font-weight: 600; text-align: center; text-decoration: none; cursor: pointer; overflow: visible; transition: transform .16s ease, filter .16s ease, box-shadow .2s ease; }
    .od-thanks-btn-star { border: 1px solid rgba(255, 248, 214, .75); background: repeating-linear-gradient(120deg, rgba(255, 255, 255, .16) 0 5px, transparent 5px 12px), linear-gradient(145deg, #ffecad 0%, #ffc857 52%, #f0a020 100%); color: #2a1608; box-shadow: 0 4px 14px rgba(245, 166, 35, .32), inset 0 1px 0 rgba(255, 255, 255, .55); }
    .od-thanks-btn-star:hover { transform: translateY(-1px); filter: brightness(1.06) saturate(1.05); box-shadow: 0 6px 18px rgba(255, 190, 80, .44), inset 0 1px 0 rgba(255, 255, 255, .65); }
    .od-thanks-btn-tip { border: 1px solid rgba(255, 224, 138, .62); background: radial-gradient(circle at 18% 18%, rgba(255, 255, 255, .22) 0 1.6px, transparent 2.4px), repeating-linear-gradient(120deg, rgba(255, 255, 255, .08) 0 5px, transparent 5px 12px), linear-gradient(145deg, #ff4d63 0%, #c21b4a 55%, #861035 100%); color: #fff7e6; box-shadow: 0 4px 14px rgba(227, 57, 80, .32), inset 0 1px 0 rgba(255, 255, 255, .22); }
    .od-thanks-btn-tip:hover { transform: translateY(-1px); filter: brightness(1.08) saturate(1.05); box-shadow: 0 6px 18px rgba(227, 57, 80, .45), inset 0 1px 0 rgba(255, 255, 255, .3); }
    .od-thanks-btn:active { transform: translateY(0) scale(.97); }
    .od-thanks-btn-label { position: relative; z-index: 1; }
    .od-thanks-staricon, .od-thanks-gifticon { position: relative; z-index: 1; flex: none; display: block; }
    .od-thanks-staricon { filter: drop-shadow(0 1px 1px rgba(110, 60, 0, .3)); }
    .od-thanks-gifticon { filter: drop-shadow(0 1px 2px rgba(70, 8, 25, .35)); }
    .od-thanks-btn-spark { position: absolute; display: block; pointer-events: none; z-index: 2; background: linear-gradient(135deg, #fffdf0, #fff3c4 45%, #ffd166); clip-path: polygon(50% 0%, 61% 39%, 100% 50%, 61% 61%, 50% 100%, 39% 61%, 0% 50%, 39% 39%); animation: od-tipbtn-twinkle 2.5s ease-in-out infinite; filter: drop-shadow(0 0 4px rgba(255, 224, 138, .95)); }
    .od-thanks-btn-spark-a { top: -5px; right: -4px; width: 10px; height: 10px; }
    .od-thanks-btn-spark-b { bottom: -4px; left: -3px; width: 6px; height: 6px; background: linear-gradient(135deg, #eaffff, #7bf0e6); filter: drop-shadow(0 0 3px rgba(120, 240, 230, .9)); animation-delay: .9s; }
    .od-thanks-btn-snow { position: absolute; top: -8px; left: -5px; width: calc(100% + 10px); height: 17px; overflow: visible; pointer-events: none; z-index: 2; filter: drop-shadow(0 3px 3px rgba(12, 30, 60, .28)); }
    .od-tip-stage { position: relative; display: flex; align-items: flex-start; justify-content: center; width: 100%; }
    .od-tip-platforms { align-self: center; }
    .od-tip-amounts { position: absolute; right: calc(50% + 98px); top: 0; display: flex; flex-direction: column; gap: 8px; width: 72px; }
    .od-tip-amount { width: 100%; box-sizing: border-box; border: 0; border-radius: 8px; background: var(--od-surface-subtle); color: var(--dsw-alias-label-primary); padding: 7px 6px; font: inherit; font-size: 12.5px; line-height: 1.45; cursor: pointer; text-align: center; font-variant-numeric: tabular-nums; }
    .od-tip-amount:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 17%, var(--dsw-alias-bg-base)); }
    .od-tip-amount-on { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 18%, var(--dsw-alias-bg-base)); font-weight: 600; }
    .od-tip-amount-on:hover { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 24%, var(--dsw-alias-bg-base)); }
    .od-tip-qrwrap { display: flex; flex-direction: column; align-items: center; gap: 8px; width: 228px; flex: none; }
    .od-tip-qr { display: flex; align-items: center; justify-content: center; width: 168px; height: 168px; box-sizing: border-box; border-radius: 10px; }
    .od-tip-qr-image { padding: 8px; background: #fff; object-fit: contain; }
    .od-tip-qr-empty { padding: 12px; border: 1px dashed var(--od-border-strong); background: var(--od-surface-subtle); color: var(--od-label-secondary); font-size: 12px; text-align: center; }
    .od-tip-caption, .od-tip-note { text-align: center; }
    .od-tip-caption { white-space: nowrap; min-height: 19px; }
.od-about-form { display: flex; flex-direction: column; gap: 10px; width: 100%; text-align: left; }
.od-about-kinds { max-width: 100%; }
.od-about-field .od-input { width: 100%; }
.od-about-field .od-textarea { min-height: 96px; }
.od-about-hint { margin-top: -5px; }
.od-about-error { color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 1.5; }
.od-about-form-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-top: 2px; }
.od-modal-about .od-modal-actions { margin-top: 2px; }
.od-modal-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.od-modal-title { margin: 0; font-size: 16px; font-weight: 600; line-height: 1.4; }
.od-closebtn { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; flex: none; border: 0; border-radius: 6px; background: transparent; color: var(--od-label-secondary); font: inherit; font-size: 21px; line-height: 1; padding: 0; cursor: pointer; }
.od-closebtn:hover:not(:disabled) { color: var(--dsw-alias-label-primary); background: var(--od-surface-subtle); }
.od-modal-desc { margin: -4px 0 0; color: var(--od-label-secondary); font-size: 12.5px; line-height: 1.55; }
.od-mode-switch { display: flex; align-items: center; gap: 2px; padding: 2px; width: fit-content; max-width: 100%; box-sizing: border-box; border: 1px solid var(--od-border-subtle); border-radius: 8px; background: var(--od-surface-subtle); }
.od-mode-tab { border: 0; background: transparent; color: var(--od-label-secondary); font: inherit; font-size: 12.5px; line-height: 1.5; padding: 4px 12px; border-radius: 6px; cursor: pointer; white-space: nowrap; transition: background-color .14s ease, color .14s ease; }
.od-mode-tab:hover { color: var(--dsw-alias-label-primary); }
.od-mode-tab-on { background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-weight: 550; box-shadow: 0 1px 3px rgba(0, 0, 0, .14); }
.od-field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--od-label-secondary); }
.od-pathrow { display: flex; align-items: center; gap: 8px; }
.od-pathinput { flex: 1; min-width: 0; width: auto; }
.od-pickbtn { flex: none; height: 34px; box-sizing: border-box; }
.od-hint { font-size: 11.5px; line-height: 1.45; color: var(--od-label-secondary); }
.od-edit-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 14px; }
.od-edit-full { grid-column: 1 / -1; }
.od-inline-add { display: flex; align-items: center; gap: 6px; margin-top: 6px; }
.od-inline-add .od-input { flex: 1; min-width: 0; width: auto; }
.od-inline-add .od-btn { flex: none; height: 34px; }
.od-species-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
.od-species-chip { display: inline-flex; align-items: center; gap: 2px; padding: 2px 4px 2px 9px; border: 1px solid var(--od-border-subtle); border-radius: 999px; background: var(--od-surface-subtle); color: var(--dsw-alias-label-primary); font-size: 12px; line-height: 1.5; }
.od-chip-remove { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; padding: 0; border: 0; border-radius: 50%; background: transparent; color: var(--od-label-secondary); font: inherit; font-size: 15px; line-height: 1; cursor: pointer; }
.od-chip-remove:hover:not(:disabled) { background: var(--od-surface-subtle); color: var(--dsw-alias-label-primary); }
.od-chip-remove:disabled { opacity: .45; cursor: default; }
.od-input.od-textarea { height: auto; min-height: 92px; padding: 8px 10px; line-height: 1.55; resize: vertical; }
.od-check { display: flex; align-items: center; gap: 7px; font-size: 12.5px; color: var(--dsw-alias-label-primary); cursor: pointer; width: fit-content; }
.od-check input { width: 14px; height: 14px; margin: 0; accent-color: var(--dsw-alias-brand-primary); }
.od-batch-list { display: flex; flex-direction: column; gap: 6px; max-height: 48vh; overflow: auto; padding: 2px 2px 2px 0; }
.od-batch-item { display: flex; align-items: flex-start; gap: 9px; padding: 9px 11px; border: 1px solid var(--od-border-subtle); border-radius: 8px; background: var(--dsw-alias-bg-base); cursor: pointer; }
.od-batch-item input { width: 14px; height: 14px; margin: 2px 0 0; accent-color: var(--dsw-alias-brand-primary); flex: none; }
.od-batch-main { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.od-batch-name { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12.5px; font-weight: 550; line-height: 1.45; overflow-wrap: anywhere; }
.od-batch-meta { font-size: 11.5px; line-height: 1.45; color: var(--od-label-secondary); overflow-wrap: anywhere; }
.od-batch-tag { font-size: 10.5px; font-weight: 500; line-height: 17px; padding: 0 5px; border-radius: 5px; color: var(--od-text-warn); border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, var(--od-border-subtle)); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent); }
.od-batch-summary { font-size: 12px; color: var(--od-label-secondary); }
.od-confirm { display: flex; flex-direction: column; gap: 10px; padding: 12px; border: 1px solid var(--od-border-subtle); border-radius: 8px; background: var(--dsw-alias-bg-base); }
.od-confirm .od-facts-comp { margin: 0; padding: 0; border-top: 0; row-gap: 4px; grid-template-columns: 1fr; }
.od-confirm-path { display: block; white-space: normal; overflow-wrap: anywhere; line-height: 1.55; }
.od-loading-inline { display: flex; align-items: center; gap: 8px; min-height: 54px; color: var(--od-label-secondary); font-size: 12.5px; }
.od-trash-list { display: flex; flex-direction: column; gap: 8px; max-height: 52vh; overflow: auto; padding-right: 2px; }
.od-trash-item { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 10px 12px; border: 1px solid var(--od-border-subtle); border-radius: 8px; background: var(--dsw-alias-bg-base); }
.od-trash-main { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.od-trash-title { font-size: 13px; font-weight: 550; line-height: 1.45; overflow-wrap: anywhere; }
.od-danger-list { margin: 6px 0 0; padding-left: 19px; display: flex; flex-direction: column; gap: 2px; }
.od-danger-list li { overflow-wrap: anywhere; }
.od-write-list { display: flex; flex-direction: column; gap: 8px; max-height: 52vh; overflow: auto; padding-right: 2px; }
.od-write-item { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 10px 12px; border: 1px solid var(--od-border-subtle); border-radius: 8px; background: var(--dsw-alias-bg-base); }
.od-write-main { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.od-write-title { font-size: 13px; font-weight: 550; line-height: 1.45; overflow-wrap: anywhere; }
.od-write-target { font-weight: 400; color: var(--od-label-secondary); overflow-wrap: anywhere; }
.od-write-status { color: var(--od-label-secondary); overflow-wrap: anywhere; }
.od-write-actions { display: flex; flex-wrap: wrap; gap: 6px; justify-content: flex-end; flex: none; }
.od-modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 2px; }
.od-modal-actions-split { justify-content: space-between; }
.od-toast { position: fixed; right: 24px; bottom: 24px; z-index: 60; max-width: min(360px, calc(100vw - 48px)); padding: 8px 12px; border-radius: 8px; border: 1px solid var(--od-border-strong); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); box-shadow: var(--od-shadow-sm); font-size: 12.5px; line-height: 1.5; pointer-events: none; }
.od-aboutbtn[data-update="true"] { color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, var(--od-surface-subtle)); }
.od-about-update-dot { position: absolute; bottom: -2px; right: -2px; width: 7px; height: 7px; box-sizing: border-box; border-radius: 50%; background: var(--dsw-alias-brand-primary); box-shadow: 0 0 0 2px var(--dsw-alias-bg-base); pointer-events: none; }
.od-about-version-arrow { display: inline-block; margin-right: 4px; font-weight: 700; line-height: 1; }
.od-about-versionbtn-update { color: var(--dsw-alias-brand-primary); font-weight: 600; }
.od-about-versionbtn-update:hover { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 16%, var(--dsw-alias-bg-base)); }
.od-modal-about[data-about-view="update"] { width: min(500px, 100%); }
.od-update-panel { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.od-update-sub { margin: 0; color: var(--od-label-secondary); font-size: 12px; line-height: 1.6; }
.od-update-cards { display: flex; flex-direction: column; gap: 6px; }
.od-update-card { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; padding: 8px 10px; border: 1px solid var(--od-border-subtle); border-radius: 8px; background: var(--od-surface-subtle); }
.od-update-card-k { flex: none; font-size: 12px; font-weight: 550; color: var(--od-label-secondary); }
.od-update-card-v { min-width: 0; font-size: 12px; line-height: 1.5; text-align: right; overflow-wrap: anywhere; }
.od-update-result { margin: 0; padding: 9px 11px; border: 1px solid var(--od-border-subtle); border-radius: 8px; background: var(--dsw-alias-bg-base); font-size: 12.5px; line-height: 1.55; overflow-wrap: anywhere; }
.od-update-result-update { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 46%, var(--od-border-subtle)); color: var(--dsw-alias-brand-primary); }
.od-update-result-error { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 46%, var(--od-border-subtle)); color: var(--od-text-error); }
.od-update-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.od-gate-root { align-items: center; justify-content: center; overflow-y: auto; padding: 28px; box-sizing: border-box; }
.od-gate-boot { margin: auto; padding: 14px 18px; color: var(--od-label-secondary); font-size: 13px; line-height: 1.6; text-align: center; }
.od-gate { width: min(580px, 100%); margin: auto; }
.od-gate-card { display: flex; flex-direction: column; gap: 16px; padding: 26px 28px 22px; border: 1px solid var(--od-border-strong); border-radius: 16px; background: var(--dsw-alias-bg-layer-1); box-shadow: var(--od-shadow-lg); box-sizing: border-box; }
.od-gate-hero { display: flex; flex-direction: column; align-items: center; gap: 6px; text-align: center; }
.od-gate-hero .od-about-mark { width: 56px; height: 56px; margin-bottom: 4px; }
.od-gate-eyebrow { font-size: 10.5px; font-weight: 600; line-height: 1.4; letter-spacing: .12em; color: var(--od-label-secondary); }
.od-gate-title { margin: 0; font-size: 20px; font-weight: 600; line-height: 1.35; letter-spacing: 0; }
.od-gate-lead { margin: 2px 0 0; max-width: 460px; color: var(--od-label-secondary); font-size: 12.5px; line-height: 1.65; }
.od-gate-status { display: flex; flex-direction: column; gap: 7px; min-width: 0; }
.od-gate-row { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; padding: 9px 11px; border: 1px solid var(--od-border-subtle); border-radius: 8px; background: var(--od-surface-subtle); }
.od-gate-row-k { flex: none; font-size: 12.5px; font-weight: 550; line-height: 1.5; }
.od-gate-row-v { min-width: 0; color: var(--od-label-secondary); font-size: 12px; line-height: 1.5; text-align: right; overflow-wrap: anywhere; }
.od-gate-row-ok .od-gate-row-v { color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 72%, var(--dsw-alias-label-primary)); }
.od-gate-row-warn .od-gate-row-v { color: var(--od-text-warn); }
.od-gate-actions { display: flex; align-items: center; justify-content: center; gap: 8px; flex-wrap: wrap; }
.od-gate-install, .od-gate-recheck { min-height: 34px; padding: 7px 16px; box-sizing: border-box; justify-content: center; }
.od-gate-install { font-weight: 600; }
.od-gate-progress { padding: 9px 11px; border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 38%, var(--od-border-subtle)); border-radius: 8px; background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, transparent); color: var(--dsw-alias-label-primary); font-size: 12.5px; line-height: 1.55; overflow-wrap: anywhere; }
.od-gate-error { padding: 9px 11px; border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 46%, var(--od-border-subtle)); border-radius: 8px; background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 9%, transparent); color: var(--od-text-error); font-size: 12.5px; line-height: 1.55; overflow-wrap: anywhere; }
.od-gate-note { margin: 0; color: var(--od-label-secondary); font-size: 11.5px; line-height: 1.6; }
.od-gate-links { display: flex; align-items: center; justify-content: center; gap: 16px; flex-wrap: wrap; }
.od-gate-links a { color: var(--dsw-alias-label-primary); font-size: 12px; text-decoration: underline; text-underline-offset: 2px; }
.od-gate-links a:hover { color: var(--dsw-alias-brand-primary); }
@media (max-width: 1000px) {
  .od-table .od-listhead, .od-table .od-row, .od-table.od-table-with-lib .od-listhead, .od-table.od-table-with-lib .od-row { grid-template-columns: minmax(0, 1fr) minmax(112px, .68fr) minmax(166px, .9fr) 76px; column-gap: 14px; }
  .od-col-species, .od-cell-species, .od-col-lib, .od-cell-lib { display: none; }
}
@media (max-width: 880px) {
  .od-head { padding: 14px 18px 10px; align-items: flex-start; }
  .od-main { padding: 6px 18px 40px; }
  .od-toolbar-main { align-items: stretch; flex-direction: column; gap: 8px; }
  .od-search-inline { max-width: none; min-width: 0; width: 100%; margin-left: 0; }
  .od-table .od-listhead { display: none; }
  .od-table .od-row, .od-table.od-table-with-lib .od-row { grid-template-columns: minmax(0, 1fr) auto; row-gap: 5px; column-gap: 12px; align-items: start; }
  .od-cell-main { grid-column: 1; grid-row: 1; }
  .od-cell-size { grid-column: 2; grid-row: 1; align-self: start; }
  .od-cell-type { grid-column: 1; grid-row: 2; }
  .od-row-ready { grid-column: 1 / -1; grid-row: 3; flex-direction: row; align-items: center; flex-wrap: wrap; gap: 7px; }
  .od-facts { grid-template-columns: 1fr; }
  .od-libtabs { flex-wrap: nowrap; overflow-x: auto; }
  .od-libtab { flex: none; }
}
@media (max-width: 560px) {
  .od-title { font-size: 18px; }
  .od-modal-about { padding: 16px 18px 14px; }
  .od-gate-root { padding: 12px; justify-content: flex-start; }
  .od-gate { margin: auto; }
  .od-gate-card { padding: 20px 16px 18px; gap: 13px; }
  .od-gate-title { font-size: 18px; }
  .od-gate-row { flex-direction: column; align-items: flex-start; gap: 2px; }
  .od-gate-row-v { text-align: left; }
  .od-gate-actions { flex-direction: column; align-items: stretch; }
  .od-gate-install, .od-gate-recheck { width: 100%; }
  .od-update-card { flex-direction: column; align-items: flex-start; gap: 2px; }
  .od-update-card-v { text-align: left; }
  .od-about-links { gap: 7px; }
  .od-tip-amounts { right: calc(50% + 92px); width: 60px; }
  .od-tip-amount { padding: 6px 2px; font-size: 11.5px; }
  .od-head { flex-wrap: wrap; gap: 10px; }
  .od-detail-title { font-size: 18px; }
  .od-detail-status { align-items: flex-start; }
  .od-fact { grid-template-columns: 76px minmax(0, 1fr); }
  .od-comp-sum { grid-template-columns: 14px minmax(0, 1fr); }
  .od-comp-side { grid-column: 2; justify-content: flex-start; padding-bottom: 2px; }
  .od-asset-sum { grid-template-columns: 14px minmax(0, 1fr); }
  .od-asset-side { grid-column: 2; justify-content: flex-start; padding-bottom: 2px; }
  .od-actions .od-btn { padding: 5px 9px; }
  .od-tabs { gap: 14px; overflow-x: auto; }
  .od-tab { white-space: nowrap; }
  .od-detail-nav { gap: 8px; padding: 0 16px; }
  .od-edit-grid { grid-template-columns: 1fr; }
  .od-edit-full { grid-column: auto; }
  .od-write-item { flex-direction: column; }
  .od-write-actions { justify-content: flex-start; }
}
@media (hover: none), (pointer: coarse) {
  .od-libtab-edit { opacity: 1; pointer-events: auto; }
}
    @media (max-width: 420px) {
      .od-modal-about.od-modal-thanks { width: calc(100vw - 24px); }
      .od-thanks-actions { flex-direction: column; }
      .od-thanks-btn { width: 100%; }
    }
    @media (prefers-reduced-motion: reduce) {
      .od-chev, .od-mode-tab, .od-progress-fill, .od-dlring-fill, .od-menutrigger, .od-menu-chev, .od-linkchip, .od-back, .od-backicon, .od-about-tipbtn, .od-thanks-btn, .od-thanks-switch, .od-thanks-switch-knob { transition: none; }
      .od-spinner, .od-downloadicon-active .od-download-arrow, .od-modal-modebody, .od-reveal, .od-menu-pop, .od-modal-backdrop, .od-modal, .od-about-tipbtn, .od-aboutbtn-hat, .od-tipbtn-shine::after, .od-tipbtn-sleigh-run, .od-tipbtn-leg, .od-tipbtn-snowflake, .od-tipbtn-star, .od-tipbtn-spark, .od-thanks-marquee, .od-thanks-star, .od-thanks-sparkle, .od-thanks-aurora, .od-thanks-bulb, .od-thanks-ornament, .od-thanks-santa-scene, .od-thanks-santa-bob, .od-thanks-deer-leg, .od-thanks-snowman, .od-thanks-big-tree, .od-thanks-tree-star, .od-thanks-gifts, .od-thanks-btn-spark, .od-thanks-snow { animation: none; }
      .od-tipbtn-shine { display: none; }
      .od-thanks-snow { display: none; }
      .od-snow-layer { display: none; }
      .od-thanks-santa-scene { left: 50%; margin-left: -190px; transform: none; }
      .od-thanks-viewport { overflow-y: auto; -webkit-mask-image: none; mask-image: none; background: rgba(8, 15, 40, .45); }
      .od-thanks-marquee { position: static; animation: none; will-change: auto; }
      .od-thanks-segment { padding-top: 14px; padding-bottom: 14px; }
      .od-thanks-segment-dup { display: none; }
    }
    /* Dark-theme overrides that the DSH token set does not yet cover. */
    body[data-ds-dark-theme] .od-root .od-libtab-editing .od-libtab-input { border-color: rgba(255, 255, 255, .22); background: rgba(255, 255, 255, .06); }
    body[data-ds-dark-theme] .od-root .od-libtab-editing .od-libtab-input:focus { border-color: var(--dsw-alias-brand-primary); }
`;

    const plugin = {
      inject: ['slots'],
      apply(ctx) {
        const pickDirectory = async () => {
          const ui = ctx.get?.('uiWorkspace');
          if (!ui || typeof ui.pickDirectory !== 'function') throw new Error('当前 DSH 环境不支持文件夹选择，请手动填写路径');
          return ui.pickDirectory();
        };
        const MainPanel = (props) => h(Panel, { ...props, pickDirectory });
        ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: 'omicsds', order: 40, label: 'OmicsDS',
        }, PanelIcon)));
        ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: 'omicsds',
        }, MainPanel)));
        ctx.effect(() => {
          // Keep exactly one stylesheet across hot reloads and re-compositions.
          for (const stale of document.querySelectorAll('style[data-omicsds-plugin="styles"]')) {
            try { stale.remove(); } catch { /* ignore */ }
          }
          const el = document.createElement('style');
          el.setAttribute('data-omicsds-plugin', 'styles');
          el.textContent = CSS;
          document.head.appendChild(el);
          const sweep = () => {
            for (const tag of document.querySelectorAll('style[data-omicsds-plugin="styles"]')) {
              if (tag !== el) { try { tag.remove(); } catch { /* ignore */ } }
            }
          };
          sweep();
          queueMicrotask(sweep);
          const sweepTimer = setTimeout(sweep, 400);
          return () => { clearTimeout(sweepTimer); try { el.remove(); } catch { /* ignore */ } };
        });
      },
    };
    if (typeof globalThis !== 'undefined' && globalThis.__OMICSDS_CLIENT_TEST__) {
      Object.defineProperty(plugin, '__test', {
        value: {
          triggersLargeConfirm, componentExpectedBytes, componentExpectedFiles, isDownloadableComponent,
          downloadJobActions, aboutVersionLabel, aboutGithubUrls, aboutFeedbackEmail,
          feedbackIssueUrl, feedbackEmailUrl,
          downloadJobView, componentDownloadState, jobForComponentAt, downloadJobsChangeToast,
          pendingWriteKindLabel, pendingWriteTarget, pendingWriteStatusText, pendingWriteConfirmation,
          readinessOf, componentStatusOf, datasetVerificationNote,
          tipQrSelection,
          OnboardingGate, VersionUpdatePanel,
          gateAllowsMain, readGatePassedVersion, writeGatePassedVersion,
        },
        enumerable: false,
      });
    }
    return plugin;
  },
});
