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

    // Survive DSH slot unmounts when the user switches panels inside the app.
    let catalogMemory = null;
    let catalogRequest = null;
    let catalogRevision = null;
    let savedView = null;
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
        viewBox: '0 0 20 20', width: 15, height: 15, 'aria-hidden': true,
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
      },
        h('circle', { cx: 10, cy: 10, r: 7.25 }),
        h('path', { d: 'M10 9.2v4.3' }),
        h('circle', { cx: 10, cy: 6.3, r: 0.85, fill: 'currentColor', stroke: 'none' }),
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

    function HeartIcon() {
      return h('svg', {
        viewBox: '0 0 20 20', width: 15, height: 15, 'aria-hidden': true,
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
      }, h('path', { d: 'M10 16.1S3.5 12 3.5 7.6a3.5 3.5 0 0 1 6.5-2 3.5 3.5 0 0 1 6.5 2c0 4.4-6.5 8.5-6.5 8.5Z' }));
    }

    function DieIcon() {
      return h('svg', {
        viewBox: '0 0 20 20', width: 15, height: 15, 'aria-hidden': true,
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinejoin: 'round',
      },
        h('rect', { x: 3, y: 3, width: 14, height: 14, rx: 3 }),
        h('circle', { cx: 7, cy: 7, r: 0.9, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 13, cy: 7, r: 0.9, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 10, cy: 10, r: 0.9, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 7, cy: 13, r: 0.9, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 13, cy: 13, r: 0.9, fill: 'currentColor', stroke: 'none' }),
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

    const TIP_PRESET_AMOUNTS = [1, 2, 5, 10];
    const TIP_AMOUNT_MAX = 9999;
    const TIP_RANDOM_MIN = 1;
    const TIP_RANDOM_MAX = 50;
    // 赞赏二维码作为本地 data URL 内嵌，打开赞赏页时不发起任何网络请求。
    // 由开发者提供图片后填入；空字符串时页面显示“二维码待配置”占位。
    const TIP_QR_IMAGES = {
      wechat: '',
      alipay: { 1: '', 2: '', 5: '', 10: '', general: '' },
    };

    function tipAmountNumber(value) {
      const text = String(value ?? '').trim();
      if (!/^\d{1,4}$/.test(text)) return null;
      const number = Number(text);
      return number >= 1 && number <= TIP_AMOUNT_MAX ? number : null;
    }

    function tipRandomAmount() {
      return TIP_RANDOM_MIN + Math.floor(Math.random() * (TIP_RANDOM_MAX - TIP_RANDOM_MIN + 1));
    }

    function tipQrSelection(platform, amount) {
      if (platform === 'wechat') {
        return { key: 'wechat', src: TIP_QR_IMAGES.wechat, manualAmount: null };
      }
      const number = tipAmountNumber(amount);
      if (number === null) {
        return { key: 'general', src: TIP_QR_IMAGES.alipay.general, manualAmount: null };
      }
      if (TIP_PRESET_AMOUNTS.includes(number)) {
        return { key: String(number), src: TIP_QR_IMAGES.alipay[number], manualAmount: null };
      }
      return { key: 'general', src: TIP_QR_IMAGES.alipay.general, manualAmount: number };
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
    }) {
      const [section, setSection] = React.useState('overview');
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

    function Panel({ pickDirectory }) {
      const [state, setState] = React.useState(() => ({ loading: !catalogMemory, error: null, catalog: catalogMemory }));
      const [libraryScope, setLibraryScope] = React.useState(() => savedView?.libraryScope || 'all');
      const [query, setQuery] = React.useState(() => savedView?.query || '');
      const [filters, setFilters] = React.useState(() => savedView?.filters || { dataType: '', species: '' });
      const [category, setCategory] = React.useState(() => savedView?.category || 'all');
      const [sort, setSort] = React.useState(() => savedView?.sort || { key: 'updated_at', dir: -1 });
      const [selectedKey, setSelectedKey] = React.useState(() => savedView?.selectedKey || null);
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
      const [tipPlatform, setTipPlatform] = React.useState('wechat');
      const [tipAmount, setTipAmount] = React.useState('');
      const [aboutInfo, setAboutInfo] = React.useState({ status: 'idle', data: null });
      const [feedbackKind, setFeedbackKind] = React.useState('bug');
      const [feedbackTitle, setFeedbackTitle] = React.useState('');
      const [feedbackDetails, setFeedbackDetails] = React.useState('');
      const [feedbackError, setFeedbackError] = React.useState('');
      const addDialogRef = React.useRef(null);
      const actionDialogRef = React.useRef(null);
      const aboutDialogRef = React.useRef(null);
      const aboutButtonRef = React.useRef(null);
      const aboutBackRef = React.useRef(null);
      const aboutReturnFocusRef = React.useRef('privacy');
      const closeAbout = React.useCallback(() => {
        setAboutOpen(false);
        setAboutView('home');
        setIntroTab('concept');
        setTipPlatform('wechat');
        setTipAmount('');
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
        setTipPlatform('wechat');
        setTipAmount('');
        setAboutInfo({ status: 'idle', data: null });
        setAboutOpen(true);
      }, []);
      const openAboutView = React.useCallback((view) => {
        aboutReturnFocusRef.current = view;
        setFeedbackError('');
        if (view === 'intro') setIntroTab('concept');
        if (view === 'tip') { setTipPlatform('wechat'); setTipAmount(''); }
        setAboutView(view);
      }, []);
      const backToAbout = React.useCallback(() => {
        const returnTo = aboutReturnFocusRef.current;
        setFeedbackError('');
        setAboutView('home');
        requestAnimationFrame(() => {
          const target = aboutDialogRef.current?.querySelector(`[data-about-action="${returnTo}"]`);
          if (target && typeof target.focus === 'function') {
            try { target.focus({ preventScroll: true }); } catch { /* best effort */ }
          }
        });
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
          libraryScope, query, filters, category, sort, selectedKey, editOpen, editForm, editNewType,
          listScrollTop: listScrollRef.current,
        };
      }, [libraryScope, query, filters, category, sort, selectedKey, editOpen, editForm, editNewType]);
      React.useLayoutEffect(() => {
        if (selectedKey || !restoreListScrollRef.current) return undefined;
        restoreListScrollRef.current = false;
        const apply = () => {
          if (mainRef.current) mainRef.current.scrollTop = listScrollRef.current;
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
      }, [selectedKey]);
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
        setSelectedKey(key);
      };

      const backToList = () => {
        restoreListScrollRef.current = true;
        setSelectedKey(null);
      };

      const openDatasetById = (id) => {
        const d = datasets.find((x) => x.dataset_id === id);
        if (!d) { setToast(`未找到数据集：${id}`); return; }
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
              type: 'button', ref: aboutButtonRef, className: 'od-aboutbtn',
              onClick: openAbout,
              'aria-label': '关于 OmicsDS', title: '关于 OmicsDS', 'aria-haspopup': 'dialog',
            }, h(InfoIcon)),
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
              type: 'button', className: 'od-about-linkbtn', 'data-about-action': 'version',
              onClick: () => setToast('内容稍后补充'),
            }, aboutVersion),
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
              'aria-label': '赞赏支持', title: '赞赏支持',
              onClick: () => openAboutView('tip'),
            }, h(HeartIcon)),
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
      const tipAmountNumeric = tipAmountNumber(tipAmount);
      const tipQr = tipQrSelection(tipPlatform, tipAmount);
      const tipQrAlt = tipPlatform === 'wechat'
        ? '微信赞赏码'
        : (tipAmountNumeric !== null && tipQr.manualAmount === null ? `支付宝 ¥${tipAmountNumeric} 固定金额收款码` : '支付宝通用收款码');
      const tipQrCaption = tipPlatform === 'wechat'
        ? '微信扫一扫，赞赏支持 OmicsDS'
        : tipQr.manualAmount !== null
          ? `请扫码后手动输入 ¥${tipQr.manualAmount}`
          : tipAmountNumeric !== null
            ? `支付宝扫一扫，金额 ¥${tipAmountNumeric}`
            : '请选择或输入金额，或扫码后手动输入金额';
      const tipView = h(React.Fragment, null,
        h(BackButton, { buttonRef: aboutBackRef, onClick: backToAbout }, '返回关于'),
        h('div', { className: 'od-mode-switch od-about-kinds', role: 'group', 'aria-label': '赞赏平台' },
          h('button', {
            type: 'button', className: `od-mode-tab${tipPlatform === 'wechat' ? ' od-mode-tab-on' : ''}`,
            'aria-pressed': tipPlatform === 'wechat', onClick: () => setTipPlatform('wechat'),
          }, '微信'),
          h('button', {
            type: 'button', className: `od-mode-tab${tipPlatform === 'alipay' ? ' od-mode-tab-on' : ''}`,
            'aria-pressed': tipPlatform === 'alipay', onClick: () => setTipPlatform('alipay'),
          }, '支付宝'),
        ),
        tipPlatform === 'alipay' ? h('div', { className: 'od-tip-controls' },
          h('div', { className: 'od-tip-amounts', role: 'group', 'aria-label': '赞赏金额' },
            TIP_PRESET_AMOUNTS.map((amount) => h('button', {
              key: amount, type: 'button',
              className: `od-tip-amount${tipAmountNumeric === amount ? ' od-tip-amount-on' : ''}`,
              'aria-pressed': tipAmountNumeric === amount,
              onClick: () => setTipAmount(String(amount)),
            }, `¥${amount}`)),
          ),
          h('div', { className: 'od-tip-custom' },
            h('input', {
              className: 'od-input od-tip-input', type: 'text', inputMode: 'numeric', pattern: '[0-9]*',
              value: tipAmount, maxLength: 4, 'aria-label': '自定义赞赏金额（元）', placeholder: '自定义金额',
              onChange: (e) => setTipAmount(e.target.value.replace(/\D/g, '').slice(0, 4)),
            }),
            h('button', {
              type: 'button', className: 'od-tip-dice', title: '随机金额（1–50 元）', 'aria-label': '随机金额（1–50 元）',
              onClick: () => setTipAmount(String(tipRandomAmount())),
            }, h(DieIcon)),
          ),
          tipAmount !== '' && tipAmountNumeric === null
            ? h('div', { className: 'od-tip-hint-error', role: 'alert' }, '请输入 1–9999 元的整数金额')
            : null,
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
        className: 'od-modal od-modal-about', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'od-about-title',
        ref: aboutDialogRef,
      },
        h('div', { className: 'od-modal-head' },
          h('h2', { className: 'od-modal-title', id: 'od-about-title' }, aboutViewTitle),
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
                    : aboutHome,
        ),
        h('div', { className: 'od-modal-actions' },
          h('button', { type: 'button', className: 'od-btn', onClick: closeAbout }, '关闭'),
        ),
      )) : null;

      if (!state.catalog && state.loading) {
        return h('div', { className: 'od-root' }, head, h('div', { className: 'od-main' }, h('div', { className: 'od-loading' }, '正在读取本地目录…')), aboutModal);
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
            if (!selectedKey) {
              listScrollRef.current = e.currentTarget.scrollTop;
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
  display: flex; flex-direction: column; height: 100%; min-height: 0; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base); font: 13px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
}
.od-root { color-scheme: light; }
body[data-ds-dark-theme] .od-root { color-scheme: dark; }
.od-head { position: relative; z-index: 10; flex: none; display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 16px 28px 13px; }
.od-heading { min-width: 0; }
.od-title { margin: 0; font-size: 20px; font-weight: 600; line-height: 1.3; letter-spacing: 0; }
.od-title-row { display: flex; align-items: center; gap: 7px; min-width: 0; }
.od-aboutbtn { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; padding: 0; box-sizing: border-box; flex: none; border: 0; border-radius: 7px; background: var(--od-surface-subtle); color: var(--od-label-secondary); font: inherit; line-height: 1; cursor: pointer; }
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
    .od-btn:focus-visible, .od-aboutbtn:focus-visible, .od-about-linkbtn:focus-visible, .od-about-tipbtn:focus-visible, .od-tip-amount:focus-visible, .od-tip-dice:focus-visible, .od-dlbtn:focus-visible, .od-linkbtn:focus-visible, .od-row:focus-visible, .od-chip:focus-visible, .od-chip-remove:focus-visible, .od-category:focus-visible, .od-tab:focus-visible, .od-mode-tab:focus-visible, .od-menutrigger:focus-visible, .od-menu-option:focus-visible, .od-libtab:focus-visible, .od-libtab-edit:focus-visible, .od-libtab-action:focus-visible, .od-input:focus-visible, .od-closebtn:focus-visible, .od-download-delete:focus-visible, .od-root summary:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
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
    .od-about-tipbtn { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; padding: 0; box-sizing: border-box; border: 0; border-radius: 8px; background: var(--od-surface-subtle); color: var(--od-label-secondary); font: inherit; line-height: 1; cursor: pointer; }
    .od-about-tipbtn:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 17%, var(--dsw-alias-bg-base)); color: var(--dsw-alias-label-primary); }
    .od-about-tipbtn:active { background: color-mix(in srgb, var(--dsw-alias-label-primary) 21%, var(--dsw-alias-bg-base)); }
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
    .od-tip-controls { display: flex; flex-direction: column; gap: 8px; width: 100%; text-align: left; }
    .od-tip-amounts { display: flex; gap: 6px; width: 100%; }
    .od-tip-amount { flex: 1 1 0; min-width: 0; border: 0; border-radius: 8px; background: var(--od-surface-subtle); color: var(--dsw-alias-label-primary); padding: 6px 4px; font: inherit; font-size: 12.5px; line-height: 1.45; cursor: pointer; text-align: center; font-variant-numeric: tabular-nums; }
    .od-tip-amount:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 17%, var(--dsw-alias-bg-base)); }
    .od-tip-amount-on { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 18%, var(--dsw-alias-bg-base)); font-weight: 600; }
    .od-tip-amount-on:hover { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 24%, var(--dsw-alias-bg-base)); }
    .od-tip-custom { display: flex; align-items: stretch; gap: 6px; }
    .od-tip-input { flex: 1; min-width: 0; height: 32px; padding: 6px 9px; font-size: 12.5px; text-align: center; }
    .od-tip-dice { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; padding: 0; box-sizing: border-box; border: 0; border-radius: 8px; background: var(--od-surface-subtle); color: var(--od-label-secondary); cursor: pointer; }
    .od-tip-dice:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 17%, var(--dsw-alias-bg-base)); color: var(--dsw-alias-label-primary); }
    .od-tip-dice:active { background: color-mix(in srgb, var(--dsw-alias-label-primary) 21%, var(--dsw-alias-bg-base)); }
    .od-tip-hint-error { color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 1.5; }
    .od-tip-qrwrap { display: flex; flex-direction: column; align-items: center; gap: 8px; width: 100%; }
    .od-tip-qr { display: flex; align-items: center; justify-content: center; width: 168px; height: 168px; box-sizing: border-box; border-radius: 10px; }
    .od-tip-qr-image { padding: 8px; background: #fff; object-fit: contain; }
    .od-tip-qr-empty { padding: 12px; border: 1px dashed var(--od-border-strong); background: var(--od-surface-subtle); color: var(--od-label-secondary); font-size: 12px; text-align: center; }
    .od-tip-caption, .od-tip-note { text-align: center; }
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
  .od-about-links { gap: 7px; }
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
    @media (prefers-reduced-motion: reduce) {
      .od-chev, .od-mode-tab, .od-progress-fill, .od-dlring-fill, .od-menutrigger, .od-menu-chev, .od-linkchip, .od-back, .od-backicon { transition: none; }
      .od-spinner, .od-downloadicon-active .od-download-arrow, .od-modal-modebody, .od-reveal, .od-menu-pop, .od-modal-backdrop, .od-modal { animation: none; }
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
          tipAmountNumber, tipRandomAmount, tipQrSelection,
        },
        enumerable: false,
      });
    }
    return plugin;
  },
});
