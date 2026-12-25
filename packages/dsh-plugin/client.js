/**
 * Web client half of the Omics Data DSH plugin.
 * Single-file dynamic module (React via the host module table); no extra deps.
 */
window.__ModuleLoader__.load({
  id: 'omicsds-dsh-plugin',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const API = '/omicsds/api';

    const ORIGIN_LABEL = { public: '公共', own: '自有' };
    const STATUS_LABEL = {
      downloaded: '已下载',
      partial: '部分下载',
      not_downloaded: '未下载',
      unknown: '未知',
    };
    const STATUS_TONE = {
      downloaded: 'ok',
      partial: 'warn',
      not_downloaded: 'muted',
      unknown: 'idle',
    };
    const COMPONENT_TYPE = {
      raw: '原始数据',
      author_processed: '作者预处理',
      author_result: '作者结果',
      annotation: '注释',
      metadata: '元数据',
      other: '其他',
    };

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

    function haystack(d) {
      const parts = [
        d.dataset_id, d.title, d.summary, d.source, d.source_type, d.accession,
        d.assay, d.species, d.paper_short, ...(d.aliases || []), ...(d.tags || []),
        ...(d.external_ids || []),
      ];
      for (const v of Object.values(d.study || {})) if (typeof v === 'string' || typeof v === 'number') parts.push(v);
      for (const c of d.components || []) parts.push(c.component_id, c.name, c.purpose, c.type, c.bundle_id, c.notes);
      return parts.filter(Boolean).join(' ').toLowerCase();
    }

    function sortValue(d, key) {
      if (key === 'derived_count') return (d.derived_assets || []).length;
      return d[key] ?? '';
    }

    function compareValues(a, b) {
      if (typeof a === 'number' && typeof b === 'number') return a - b;
      return String(a).localeCompare(String(b), 'zh-CN', { numeric: true, sensitivity: 'base' });
    }

    function Badge({ tone = 'idle', children, title }) {
      return h('span', { className: `od-badge od-badge-${tone}`, title }, children);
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

    function StudyView({ study }) {
      if (!study || !Object.keys(study).length) return h('div', { className: 'od-muted' }, '未记录来源论文信息');
      const doi = study.doi ? String(study.doi) : '';
      const pmid = study.pmid ? String(study.pmid) : '';
      return h('div', { className: 'od-kv' },
        study.title ? h('div', { className: 'od-kv-row' }, h('div', { className: 'od-k' }, '论文'), h('div', { className: 'od-v od-strong' }, study.title)) : null,
        study.first_author || study.authors ? h('div', { className: 'od-kv-row' }, h('div', { className: 'od-k' }, '作者'), h('div', { className: 'od-v' }, text(study.authors || study.first_author))) : null,
        study.year || study.journal ? h('div', { className: 'od-kv-row' }, h('div', { className: 'od-k' }, '出处'), h('div', { className: 'od-v' }, [study.year, study.journal].filter(Boolean).join(' · '))) : null,
        doi || pmid ? h('div', { className: 'od-kv-row' }, h('div', { className: 'od-k' }, '标识'), h('div', { className: 'od-v' },
          doi ? h('a', { href: `https://doi.org/${doi}`, target: '_blank', rel: 'noreferrer noopener' }, `DOI: ${doi}`) : null,
          doi && pmid ? ' · ' : null,
          pmid ? h('a', { href: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`, target: '_blank', rel: 'noreferrer noopener' }, `PMID: ${pmid}`) : null,
        )) : null,
      );
    }

    function DatasetDetail({ dataset: d, libraries, onBack, duplicates }) {
      const lib = (libraries || []).find((x) => x.id === d.library_id) || {};
      const online = !!d.library_online;
      const dups = (duplicates || []).filter((g) => (g.dataset_ids || []).includes(d.dataset_id));
      return h('div', { className: 'od-stack' },
        h('button', { className: 'od-linkbtn', onClick: onBack }, '← 返回列表'),
        !online ? h('div', { className: 'od-banner od-banner-warn' },
          `库「${d.library_name || d.library_id}」当前离线：以下为缓存元数据；文件相关操作不可用。请连接硬盘后刷新。`) : null,
        dups.length ? h('div', { className: 'od-banner od-banner-warn' },
          `跨库重复提示：数据集 ${d.dataset_id} 在多个库中出现。请确认使用哪一份。`) : null,
        h('div', { className: 'od-card od-detail-head' },
          h('div', null,
            h('div', { className: 'od-idsmall' }, d.dataset_id || ''),
            h('h2', { className: 'od-detail-title' }, d.title || d.dataset_id || ''),
            d.summary ? h('p', { className: 'od-summary' }, d.summary) : null,
          ),
          h('div', { className: 'od-badge-row' },
            h(Badge, { tone: d.origin === 'public' ? 'info' : 'default' }, ORIGIN_LABEL[d.origin] || d.origin || '未知类型'),
            h(Badge, { tone: STATUS_TONE[d.local_state] || 'idle' }, STATUS_LABEL[d.local_state] || d.local_state || '未知状态'),
          ),
        ),
        h('div', { className: 'od-card od-pad' },
          h('h3', { className: 'od-h3' }, '基本信息'),
          h('div', { className: 'od-kv od-kv-2' },
            kv('数据集 ID', d.dataset_id),
            kv('来源', [d.source, d.source_type].filter(Boolean).join(' / ') || '—'),
            kv('Accession / 外部 ID', d.accession || text(d.external_ids) || '—'),
            kv('Assay', d.assay || '—'),
            kv('物种', d.species || '—'),
            kv('所在库', `${d.library_name || d.library_id || '—'}（${online ? '在线' : '离线缓存'}）`),
            kv('本地状态', STATUS_LABEL[d.local_state] || d.local_state || '未知'),
            kv('大小', d.size_gib !== '' && d.size_gib !== undefined && d.size_gib !== null ? `${d.size_gib} GiB` : '—'),
            kv('相对路径', d.relative_path || '—'),
            kv('最近更新', d.updated_at || '—'),
          ),
          (d.tags || []).length ? h('div', { className: 'od-tags' }, (d.tags || []).map((t) => h('span', { className: 'od-tag', key: t }, t))) : null,
        ),
        (d.versions || []).length ? h('div', { className: 'od-card od-pad' },
          h('h3', { className: 'od-h3' }, '版本'),
          h('div', { className: 'od-table-wrap' },
            h('table', { className: 'od-table' },
              h('thead', null, h('tr', null, ['版本 ID', '来源交付号', '参考版本', '说明'].map((t) => h('th', { key: t }, t)))),
              h('tbody', null, (d.versions || []).map((v) => h('tr', { key: v.version_id || v.source_dataset_id || String(v) },
                h('td', null,
                  h('div', { className: 'od-strong' }, v.version_id || '—'),
                  v.source_dataset_id ? h('div', { className: 'od-small od-muted' }, v.source_dataset_id) : null,
                ),
                h('td', null, v.delivery_id || '—'),
                h('td', null, v.reference_label || '—'),
                h('td', null, [v.role, v.canonical_for_new_analysis ? '新分析推荐' : ''].filter(Boolean).join(' · ') || v.notes || '—'),
              ))),
            ),
          ),
        ) : null,
        h('div', { className: 'od-card od-pad' },
          h('h3', { className: 'od-h3' }, '来源论文 / 项目'),
          h(StudyView, { study: d.study || {} }),
          (d.source_urls || []).length ? h('div', { className: 'od-srclinks' }, '来源链接：', (d.source_urls || []).map((u, i) => h('a', { key: i, href: u, target: '_blank', rel: 'noreferrer noopener' }, u))) : null,
        ),
        h('div', { className: 'od-card' },
          h('div', { className: 'od-card-h' }, h('span', null, '作者/来源组件'), h('span', { className: 'od-muted' }, `${(d.components || []).length} 项`)),
          h('div', { className: 'od-table-wrap' },
            (d.components || []).length ? h('table', { className: 'od-table' },
              h('thead', null, h('tr', null,
                ['组件', '用途', '类型', '本地状态', '本地位置 / 大小'].map((t) => h('th', { key: t }, t)),
              )),
              h('tbody', null, (d.components || []).map((c) => h('tr', { key: c.component_id || c.name },
                h('td', null,
                  h('div', { className: 'od-strong' }, c.name || c.component_id || '—'),
                  c.component_id && c.name ? h('div', { className: 'od-small od-muted' }, c.component_id) : null,
                  c.scope ? h('div', { className: 'od-small od-muted' }, c.scope) : null,
                ),
                h('td', null, c.purpose || '—', c.notes ? h('div', { className: 'od-small od-muted' }, c.notes) : null),
                h('td', null, COMPONENT_TYPE[c.type] || c.type || '—'),
                h('td', null, h(Badge, { tone: STATUS_TONE[c.local_status] || 'idle' }, STATUS_LABEL[c.local_status] || c.local_status || '未知')),
                h('td', null, c.bundle_id || '', c.local_size_gib !== '' && c.local_size_gib !== undefined ? h('div', { className: 'od-small od-muted' }, `${c.local_size_gib} GiB`) : null),
              ))),
            ) : h('div', { className: 'od-pad od-muted' }, '暂无组件清单（components.tsv）。'),
          ),
        ),
        (d.derived_assets || []).length
          ? h('div', { className: 'od-card' },
              h('div', { className: 'od-card-h' }, h('span', null, '可复用资产'), h('span', { className: 'od-muted' }, `${(d.derived_assets || []).length} 项`)),
              h('div', { className: 'od-table-wrap' },
                h('table', { className: 'od-table' },
                  h('thead', null, h('tr', null, ['资产', '用途', '状态', '复用说明'].map((t) => h('th', { key: t }, t)))),
                  h('tbody', null, (d.derived_assets || []).map((a) => h('tr', { key: a.asset_id },
                    h('td', null, h('div', { className: 'od-strong' }, a.title || a.asset_id), h('div', { className: 'od-small od-muted' }, a.asset_id)),
                    h('td', null, a.description || '—'),
                    h('td', null, a.status || '—'),
                    h('td', null, a.reuse_notes || '—'),
                  ))),
                ),
              ),
            )
          : null,
      );
    }

    function kv(k, v) {
      return h('div', { className: 'od-kv-row', key: k }, h('div', { className: 'od-k' }, k), h('div', { className: 'od-v' }, v || '—'));
    }

    function Panel() {
      const [state, setState] = React.useState({ loading: true, error: null, catalog: null });
      const [query, setQuery] = React.useState('');
      const [filters, setFilters] = React.useState({ library: '', origin: '', status: '' });
      const [sort, setSort] = React.useState({ key: 'dataset_id', dir: 1 });
      const [selectedKey, setSelectedKey] = React.useState(null);
      const [dialog, setDialog] = React.useState(null); // 'create' | 'register' | null
      const [form, setForm] = React.useState({ path: '', name: '', role: 'other' });
      const [dialogError, setDialogError] = React.useState('');
      const [busy, setBusy] = React.useState(false);
      const [toast, setToast] = React.useState(null);

      const load = React.useCallback(async (showSpinner = true) => {
        if (showSpinner) setState((s) => ({ ...s, loading: true }));
        try {
          const catalog = await api('/catalog');
          setState({ loading: false, error: null, catalog });
        } catch (err) {
          setState((s) => ({ loading: false, error: err.message || String(err), catalog: s.catalog }));
        }
      }, []);

      React.useEffect(() => { load(); }, [load]);
      React.useEffect(() => {
        if (!toast) return undefined;
        const t = setTimeout(() => setToast(null), 5000);
        return () => clearTimeout(t);
      }, [toast]);

      const cat = state.catalog || { libraries: [], datasets: [], assets: [], duplicates: [], warnings: [] };
      const datasets = cat.datasets || [];
      const libraries = cat.libraries || [];
      const selected = React.useMemo(() => datasets.find((d) => `${d.library_id}::${d.dataset_id}` === selectedKey) || null, [datasets, selectedKey]);

      const filtered = React.useMemo(() => {
        const q = query.trim().toLowerCase();
        const rows = datasets.filter((d) => {
          if (filters.library && d.library_id !== filters.library) return false;
          if (filters.origin && d.origin !== filters.origin) return false;
          if (filters.status && d.local_state !== filters.status) return false;
          if (q && !haystack(d).includes(q)) return false;
          return true;
        });
        rows.sort((a, b) => {
          const av = sortValue(a, sort.key);
          const bv = sortValue(b, sort.key);
          let r;
          if (sort.key === 'library_name' || sort.key === 'origin') r = (String(av) + '').localeCompare(String(bv) + '');
          else r = compareValues(av, bv);
          if (sort.key === 'dataset_id') r = String(av).localeCompare(String(bv), 'en', { numeric: true });
          return r * sort.dir;
        });
        return rows;
      }, [datasets, query, filters, sort]);

      function toggleSort(key) {
        setSort((s) => s.key === key ? { key, dir: -s.dir } : { key, dir: 1 });
      }

      function openDialog(mode) {
        setDialogError('');
        setForm({ path: '', name: '', role: 'other' });
        setDialog(mode);
      }

      async function submitLibrary(ev) {
        ev.preventDefault();
        if (busy || !dialog) return;
        const path = form.path.trim();
        const name = form.name.trim();
        if (!path) { setDialogError('请填写路径'); return; }
        if (dialog === 'create' && !name) { setDialogError('请填写库名称'); return; }
        if (dialog === 'create') {
          const ok = window.confirm(`将创建空库：\n\n路径：${path}\n名称：${name}\n\n只会初始化目录、库标记、README 和空 INDEX.xlsx；不会格式化磁盘，也不会搬数据。继续？`);
          if (!ok) return;
        }
        setBusy(true);
        setDialogError('');
        try {
          const result = await api(`/library/${dialog}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(dialog === 'create' ? { path, name, role: form.role } : { path }),
          });
          setState({ loading: false, error: null, catalog: result });
          setDialog(null);
          setToast(dialog === 'create' ? `已创建空库：${name}` : '已登记已有库');
        } catch (err) {
          setDialogError(err.message || String(err));
        } finally {
          setBusy(false);
        }
      }

      const offline = libraries.filter((l) => !l.online);
      const dupCount = (cat.duplicates || []).length;
      const totalSize = datasets.reduce((n, d) => n + (Number(d.size_gib) || 0), 0);
      const hud = `库 ${libraries.filter((l) => l.online).length}/${libraries.length} 在线 · 数据集 ${datasets.length} · 约 ${totalSize.toFixed(2)} GiB`;

      return h('div', { className: 'od-root' },
        h('div', { className: 'od-head' },
          h('div', null,
            h('h1', { className: 'od-title' }, '组学数据'),
            h('div', { className: 'od-sub' }, hud),
          ),
          h('div', { className: 'od-actions' },
            h('button', { className: 'od-btn', onClick: () => load(false), disabled: state.loading, title: '重新读取本地目录' }, state.loading ? '读取中…' : '刷新'),
            h('button', { className: 'od-btn', onClick: () => openDialog('register') }, '登记已有库'),
            h('button', { className: 'od-btn od-btn-primary', onClick: () => openDialog('create') }, '＋ 新建库'),
          ),
        ),
        h('div', { className: 'od-main' },
          h('div', { className: 'od-page' },
            toast ? h('div', { className: 'od-banner od-banner-ok' }, toast) : null,
            state.error && cat.datasets?.length ? h('div', { className: 'od-banner od-banner-warn' }, `刷新目录失败：${state.error}（显示的是本地缓存）`) : null,
            offline.length ? h('div', { className: 'od-banner od-banner-warn' },
              `未连接库：${offline.map((l) => l.name).join('、')}。仍可搜索和查看缓存元数据；文件相关操作不可用。连接硬盘后点“刷新”。`,
            ) : null,
            dupCount ? h('div', { className: 'od-banner od-banner-warn' },
              `发现跨库重复数据集（${dupCount} 组）：${(cat.duplicates || []).slice(0, 3).map((g) => (g.dataset_ids || []).join('/')).join('；')}${dupCount > 3 ? ' …' : ''}。不会自动合并或删除。`,
            ) : null,
            (cat.warnings || []).filter((w) => !/offline/i.test(w) && !/离线/.test(w)).slice(0, 3).map((w, i) => h('div', { className: 'od-banner od-banner-warn', key: i }, w)),

            !selected ? h('div', { className: 'od-stack' },
              libraries.length ? h('div', { className: 'od-libstrip' }, libraries.map((l) => h('button', {
                key: l.id,
                className: `od-chip ${filters.library === l.id ? 'od-chip-on' : ''} ${l.online ? '' : 'od-chip-off'}`,
                onClick: () => setFilters((f) => ({ ...f, library: f.library === l.id ? '' : l.id })),
                title: l.path,
              }, `${l.online ? '●' : '○'} ${l.name}${l.online ? '' : '（离线）'}`))) : null,
              h('div', { className: 'od-card od-filterbar' },
                h('input', {
                  className: 'od-input od-search', type: 'search', value: query,
                  placeholder: '搜索数据集 ID、名称、别名、论文、assay、组件用途…',
                  onChange: (e) => setQuery(e.target.value),
                  'aria-label': '搜索数据集',
                }),
                h('select', { className: 'od-select', value: filters.library, onChange: (e) => setFilters((f) => ({ ...f, library: e.target.value })), 'aria-label': '筛选库' },
                  h('option', { value: '' }, '全部库'),
                  libraries.map((l) => h('option', { key: l.id, value: l.id }, `${l.name}${l.online ? '' : '（离线）'}`)),
                ),
                h('select', { className: 'od-select', value: filters.origin, onChange: (e) => setFilters((f) => ({ ...f, origin: e.target.value })), 'aria-label': '筛选来源' },
                  h('option', { value: '' }, '全部类型'),
                  h('option', { value: 'public' }, '公共'),
                  h('option', { value: 'own' }, '自有'),
                ),
                h('select', { className: 'od-select', value: filters.status, onChange: (e) => setFilters((f) => ({ ...f, status: e.target.value })), 'aria-label': '筛选本地状态' },
                  h('option', { value: '' }, '全部本地状态'),
                  Object.entries(STATUS_LABEL).map(([k, v]) => h('option', { key: k, value: k }, v)),
                ),
                h('button', { className: 'od-linkbtn', onClick: () => { setQuery(''); setFilters({ library: '', origin: '', status: '' }); }, title: '清除搜索与筛选' }, '清空'),
              ),
              state.error && !cat.datasets?.length ? h('div', { className: 'od-banner od-banner-error' }, `无法读取本地目录：${state.error}`) : null,
              !state.loading && !state.error && !libraries.length ? h('div', { className: 'od-card od-empty' },
                h('div', { className: 'od-empty-title' }, '还没有登记任何库'),
                h('div', { className: 'od-muted' }, '点右上角「新建库」创建空库，或「登记已有库」接入已有库。'),
              ) : null,
              libraries.length && !datasets.length ? h('div', { className: 'od-card od-empty' },
                h('div', { className: 'od-empty-title' }, '库里还没有数据集'),
                h('div', { className: 'od-muted' }, '可使用 Agent + 数据管理 Skill / CLI 登记或迁移数据集；登记后在此刷新即可看到。'),
              ) : null,
              datasets.length ? h('div', { className: 'od-card' },
                h('div', { className: 'od-card-h' },
                  h('span', null, `${filtered.length} / ${datasets.length} 个数据集`),
                  h('span', { className: 'od-muted' }, '点击列名排序 · 点击行查看详情'),
                ),
                h('div', { className: 'od-table-wrap' },
                  h('table', { className: 'od-table od-table-click' },
                    h('thead', null, h('tr', null,
                      [['dataset_id', '数据集'], ['origin', '类型'], ['assay', 'Assay / 物种'], ['local_state', '本地状态'], ['library_name', '所在库'], ['derived_count', '可复用'], ['paper_short', '来源论文']].map(([key, label]) => h('th', { key },
                        h('button', { className: 'od-th-btn', onClick: () => toggleSort(key) }, label, sort.key === key ? ` ${sort.dir > 0 ? '▲' : '▼'}` : ''),
                      )),
                    )),
                    h('tbody', null, filtered.length ? filtered.map((d) => h('tr', {
                      key: `${d.library_id}::${d.dataset_id}`,
                      tabIndex: 0,
                      role: 'button',
                      onClick: () => setSelectedKey(`${d.library_id}::${d.dataset_id}`),
                      onKeyDown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelectedKey(`${d.library_id}::${d.dataset_id}`); } },
                    },
                      h('td', null,
                        h('div', { className: 'od-strong' }, d.title || d.dataset_id),
                        h('div', { className: 'od-small od-muted' }, d.dataset_id),
                      ),
                      h('td', null, ORIGIN_LABEL[d.origin] || d.origin || '—'),
                      h('td', null,
                        h('div', null, d.assay || '—'),
                        h('div', { className: 'od-small od-muted' }, d.species || ''),
                      ),
                      h('td', null, h(Badge, { tone: STATUS_TONE[d.local_state] || 'idle' }, STATUS_LABEL[d.local_state] || d.local_state || '未知')),
                      h('td', null,
                        h('div', null, d.library_name || d.library_id),
                        h('div', { className: 'od-small ' + (d.library_online ? 'od-muted' : 'od-warn-text') }, d.library_online ? '在线' : '离线缓存'),
                      ),
                      h('td', null, (d.derived_assets || []).length ? `${(d.derived_assets || []).length} 项` : '—'),
                      h('td', { className: 'od-paper' }, d.paper_short || '—'),
                    )) : h('tr', null, h('td', { colSpan: 7, className: 'od-empty-row' }, '没有符合条件的数据集。试试清空筛选或换关键词。'))),
                  ),
                ),
              ) : null,
            ) : h(DatasetDetail, { dataset: selected, libraries, duplicates: cat.duplicates || [], onBack: () => setSelectedKey(null) }),

            dialog ? h('div', { className: 'od-modal-backdrop', onMouseDown: (e) => { if (e.target === e.currentTarget && !busy) setDialog(null); } },
              h('form', { className: 'od-card od-modal', onSubmit: submitLibrary },
                h('h2', { className: 'od-modal-title' }, dialog === 'create' ? '新建库' : '登记已有库'),
                h('p', { className: 'od-muted od-small' },
                  dialog === 'create'
                    ? '初始化一个新的空库。只创建目录、库标记、README 和空 INDEX.xlsx；不会格式化磁盘，不会搬数据，也不会修改已有文件。'
                    : '把已经存在的库（根目录下应有 .omics-library/library.yaml）登记到本机目录；不修改库内容。',
                ),
                h('label', { className: 'od-field' }, '库根目录',
                  h('input', { className: 'od-input od-full', value: form.path, placeholder: dialog === 'create' ? '例如 X:\\OmicsStore' : '已有库的根目录', onChange: (e) => setForm((f) => ({ ...f, path: e.target.value })), autoFocus: true }),
                ),
                dialog === 'create' ? h(React.Fragment, null,
                  h('label', { className: 'od-field' }, '库名称',
                    h('input', { className: 'od-input od-full', value: form.name, placeholder: '例如 5TB 组学主库', onChange: (e) => setForm((f) => ({ ...f, name: e.target.value })) }),
                  ),
                  h('label', { className: 'od-field' }, '角色',
                    h('select', { className: 'od-select od-full', value: form.role, onChange: (e) => setForm((f) => ({ ...f, role: e.target.value })) },
                      h('option', { value: 'other' }, '普通库'),
                      h('option', { value: 'main' }, '主库'),
                    ),
                  ),
                ) : null,
                dialogError ? h('div', { className: 'od-banner od-banner-error' }, dialogError) : null,
                h('div', { className: 'od-modal-actions' },
                  h('button', { type: 'button', className: 'od-btn', onClick: () => setDialog(null), disabled: busy }, '取消'),
                  h('button', { type: 'submit', className: 'od-btn od-btn-primary', disabled: busy }, busy ? '处理中…' : (dialog === 'create' ? '创建新库' : '登记已有库')),
                ),
              )) : null,
          ),
        ),
      );
    }

    const CSS = `
.od-root { display: flex; flex-direction: column; height: 100%; min-height: 0; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base); font: 14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
.od-head { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 14px 24px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.od-title { margin: 0; font-size: 18px; font-weight: 600; letter-spacing: 0; }
.od-sub { margin-top: 2px; font-size: 12.5px; color: var(--dsw-alias-label-secondary); }
.od-main { flex: 1; min-height: 0; overflow: auto; padding: 18px 24px 48px; }
.od-page { max-width: 1280px; width: 100%; margin: 0 auto; display: flex; flex-direction: column; gap: 14px; }
.od-stack { display: flex; flex-direction: column; gap: 14px; }
.od-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.od-btn { border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); border-radius: 8px; padding: 6px 12px; font: inherit; font-size: 13px; cursor: pointer; white-space: nowrap; }
.od-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); }
.od-btn:disabled { opacity: .55; cursor: default; }
.od-btn-primary { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-base); font-weight: 500; }
.od-linkbtn { border: 0; background: transparent; color: var(--dsw-alias-brand-primary); font: inherit; font-size: 13px; cursor: pointer; padding: 2px 0; text-align: left; }
.od-linkbtn:hover { text-decoration: underline; }
.od-card { border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); overflow: hidden; }
.od-pad { padding: 16px 18px; }
.od-card-h { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 16px; border-bottom: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-secondary); font-size: 12.5px; }
.od-banner { border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); border-radius: 10px; padding: 9px 13px; font-size: 13px; }
.od-banner-warn { border-color: var(--dsw-alias-state-warn-primary); color: var(--dsw-alias-state-warn-primary); }
.od-banner-error { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }
.od-banner-ok { border-color: var(--dsw-alias-state-success-primary); color: var(--dsw-alias-state-success-primary); }
.od-libstrip { display: flex; flex-wrap: wrap; gap: 8px; }
.od-chip { border: 1px solid var(--dsw-alias-border-l1); border-radius: 999px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; padding: 2px 10px; cursor: pointer; }
.od-chip-on { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); }
.od-chip-off { border-style: dashed; }
.od-filterbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 10px 12px; overflow: visible; }
.od-input, .od-select { height: 32px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); padding: 0 10px; font: inherit; font-size: 13px; box-sizing: border-box; outline: none; }
.od-input:focus, .od-select:focus { border-color: var(--dsw-alias-brand-primary); }
.od-search { flex: 1; min-width: 240px; }
.od-full { width: 100%; }
.od-table-wrap { overflow-x: auto; }
.od-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.od-table th { text-align: left; font-weight: 500; color: var(--dsw-alias-label-secondary); padding: 9px 12px; border-bottom: 1px solid var(--dsw-alias-border-l1); white-space: nowrap; background: var(--dsw-alias-bg-layer-1); }
.od-table td { padding: 10px 12px; vertical-align: top; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.od-table tbody tr:last-child td { border-bottom: 0; }
.od-table-click tbody tr { cursor: pointer; }
.od-table-click tbody tr:hover { background: var(--dsw-alias-bg-layer-2); }
.od-table-click tbody tr:focus { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: -1px; }
.od-th-btn { border: 0; background: transparent; color: inherit; font: inherit; padding: 0; cursor: pointer; white-space: nowrap; }
.od-th-btn:hover { color: var(--dsw-alias-label-primary); }
.od-strong { font-weight: 500; }
.od-small { font-size: 12px; }
.od-muted { color: var(--dsw-alias-label-secondary); }
.od-warn-text { color: var(--dsw-alias-state-warn-primary); }
.od-paper { max-width: 260px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.5; }
.od-badge { display: inline-block; border: 1px solid currentColor; border-radius: 999px; padding: 0 7px; font-size: 11.5px; line-height: 20px; white-space: nowrap; }
.od-badge-ok { color: var(--dsw-alias-state-success-primary); }
.od-badge-warn { color: var(--dsw-alias-state-warn-primary); }
.od-badge-info { color: var(--dsw-alias-brand-primary); }
.od-badge-error { color: var(--dsw-alias-state-error-primary); }
.od-badge-muted { color: var(--dsw-alias-label-secondary); }
.od-badge-idle { color: var(--dsw-alias-state-idle-primary); }
.od-badge-default { color: var(--dsw-alias-label-secondary); }
.od-empty { padding: 34px 24px; text-align: center; }
.od-empty-title { font-size: 15px; font-weight: 500; margin-bottom: 4px; }
.od-empty-row { text-align: center; padding: 28px 12px !important; color: var(--dsw-alias-label-secondary); }
.od-detail-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; padding: 16px 18px; }
.od-detail-title { margin: 0 0 4px; font-size: 19px; font-weight: 600; line-height: 1.35; }
.od-idsmall { color: var(--dsw-alias-label-secondary); font-size: 12px; font-family: "SF Mono", Consolas, monospace; margin-bottom: 3px; }
.od-summary { margin: 6px 0 0; color: var(--dsw-alias-label-secondary); font-size: 13px; }
.od-badge-row { display: flex; gap: 6px; flex-wrap: wrap; justify-content: flex-end; }
.od-h3 { margin: 0 0 10px; font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
.od-kv { display: grid; grid-template-columns: minmax(90px, 150px) 1fr; column-gap: 12px; row-gap: 6px; }
.od-kv-row { display: contents; }
.od-k { color: var(--dsw-alias-label-secondary); font-size: 12.5px; }
.od-v { min-width: 0; overflow-wrap: anywhere; font-size: 13px; }
.od-kv-2 { row-gap: 7px; }
.od-tags { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 12px; }
.od-tag { font-size: 11.5px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; padding: 0 6px; color: var(--dsw-alias-label-secondary); }
.od-srclinks { margin-top: 10px; font-size: 12px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.od-srclinks a, .od-v a { color: var(--dsw-alias-brand-primary); text-decoration: none; }
.od-srclinks a { margin-right: 10px; }
.od-srclinks a:hover, .od-v a:hover { text-decoration: underline; }
.od-modal-backdrop { position: fixed; inset: 0; z-index: 50; background: var(--dsw-alias-bg-overlay); display: flex; align-items: center; justify-content: center; padding: 24px; }
.od-modal { width: min(540px, 100%); max-height: 90vh; overflow: auto; padding: 20px; display: flex; flex-direction: column; gap: 12px; background: var(--dsw-alias-bg-layer-1); border-color: var(--dsw-alias-border-l2); }
.od-modal-title { margin: 0; font-size: 16px; font-weight: 600; }
.od-field { display: flex; flex-direction: column; gap: 4px; font-size: 12.5px; color: var(--dsw-alias-label-secondary); }
.od-modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
.od-banner + .od-banner { margin-top: -6px; }
`;

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: 'omicsds', order: 40, label: '组学数据',
        }, PanelIcon)));
        ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: 'omicsds',
        }, Panel)));
        ctx.effect(() => {
          const el = document.createElement('style');
          el.setAttribute('data-omicsds-plugin', 'styles');
          el.textContent = CSS;
          document.head.appendChild(el);
          return () => { try { el.remove(); } catch { /* ignore */ } };
        });
      },
    };
  },
});
