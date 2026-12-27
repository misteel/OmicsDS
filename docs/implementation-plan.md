# 实现计划与进度

## 当前阶段：批量迁移与可用化（本机验收完成）+ 界面体验升级

### 已实现

- Python 包 `omicsds`（`pyproject.toml`，入口命令 `omicsds`）
- 库管理：`library create / register / rename / list / status`；所有库地位平等，不设默认库、主库或其他角色
  - 新建空库只创建目录、`.omics-library/library.yaml`、`README.md` 与空 `INDEX.xlsx`
  - 拒绝覆盖非空目录、已登记库或其子目录
  - 注册表与库标记不再写入角色/默认库；旧数据里的兼容字段在读取时忽略，下一次保存时清理
  - `library rename --id <库ID> --name "<新名称>"` 只修改显示名称：同步更新本机注册表、库内 `.omics-library/library.yaml`、生成说明的库名行与本地 catalog 缓存中的库名引用；不扫描数据集、不重建 `INDEX.xlsx`，不移动/重命名文件夹，不改库 ID、数据集路径或数据文件。目录刷新时以库内标记名称为准同步本机注册表，使名称随库跨设备沿用；离线库拒绝重命名
  - 轻量写快路径：`library create` 只创建空库并补缓存；`library register --defer-refresh` 先登记并补缓存，首次扫描交给后台；`edit --defer-index` 只写目标 `dataset.yaml` 并就地更新缓存中该数据集记录、重复组，不扫描其他数据集；`refresh --index-only --library-id <库ID>` 只用缓存重建该库 `INDEX.xlsx`。普通 `edit` / `library register` 默认仍同步刷新以兼容 CLI 用法
- 本机 SSD 注册表与离线 catalog 缓存（`%LOCALAPPDATA%\OmicsDS` 或 `OMICSDS_HOME`）
- 元数据模型：`dataset.yaml`、`components.tsv`、可选 `downloads.tsv`、`reference.yaml`、`derived/*/asset.yaml`、`bundle.yaml` / `manifest.tsv`；库内 `.omics-library/trash/` 保存已删除数据集壳子
  - 可选展示字段：数据集 `summary_short`（一句简介）与组件 `purpose_short`（短用途标签）；完整 `summary` / `purpose` / `notes` 保留并在界面按需展开，旧数据无短字段时自动兼容
- `refresh`：扫描在线库、保留离线库缓存、提示跨库重复数据集，重新生成在线库的 `INDEX.xlsx`
- `search` / `show`：关键词、库、来源、assay、本地状态筛选；详情包含来源论文、组件状态、版本信息与关联可复用资产
- `migrate plan`：从盘点清单生成旧盘 → 新库的 dry-run 计划（JSON + Markdown）；只读源路径存在性
  - 复核标记由调用方通过可选的私有 `--review-flags` JSON 提供，公开代码不含真实数据集或内部项目清单
- `migrate apply`：支持 `datasets/public`、`datasets/own`、`references`、`legacy`
  - 复制时单遍读取源盘并计算 SHA-256，写入后读回目标文件再做 SHA-256 校验，随后写 `bundle.yaml` / `manifest.tsv` / `dataset.yaml` / `components.tsv` / `README.md` 并原子移动到目标目录；拒绝覆盖已有目标，失败自动清理 staging
  - 支持 Windows 扩展路径（`\\?\`）创建深层目录与失败树清理
  - `--decisions <review_decisions.json>`：复核门禁，只放行 `verified/high` 的 `copy_all` 与 `copy_with_exclusions`；未匹配任何文件的排除规则会报错回滚，`partial/unverified` / 缺失决策被严格拒绝
  - `copy_with_exclusions`：按源相对路径 glob 排除明确重复/残留文件；源盘文件保留不动；排除规则与复核状态写入目标 `dataset.yaml` / `reference.yaml` 的 `migration_decision`
  - `merge_versions`：将同一数据集的两个参考版本合并为一个 canonical dataset，保留各自全部文件，写入 `versions`、`merged_from_dataset_ids`、旧编号别名；拒绝把成员单独迁移成重复记录
- `asset add`：将用户确认的稳定、大型、早期、可复用产物复制到 `derived/<asset_id>/files/`，逐文件 SHA-256 校验，写 `asset.yaml` / `manifest.tsv` / `README.md`，记录 `derived_from` / project / run / reuse_notes；源文件保留
- `verify`：检查在线库 dataset bundle、references、legacy、derived manifest 的存在性与大小；`--hash` 重算全文件 SHA-256
- `project audit`：只读扫描项目工作区，读取可选 `project.yaml` / `datasets.yaml`，输出可复用晋升候选（按大小/格式启发式提示，需人工确认）、可清理候选与最大文件；**不删除、不移动、不晋升**；清理与晋升仍需用户确认后分别执行
- 受控元数据编辑：`omicsds edit <dataset_id> --library <库路径>` 只允许更新 `title` / `data_type` / `assay` / `species` / `tags` / `summary_short` / `summary`，对空白、标签去重与必填名称做校验，原子写回 `dataset.yaml` 并保留其他键（来源、论文、迁移/复核记录等）；更新 `updated_at` 后刷新 catalog 与 `INDEX.xlsx`
- 内容下载：`download <dataset_id> --library <库> --component <id> [--component ...] [--all]` 读取 `downloads.tsv`（`component_id | path | url | size_bytes | sha256`），严格校验组件存在、未下载/未知且无本地 bundle，路径安全，URL 为 http(s) 直接地址；所有组件先下载到 `staging/downloads/<job_id>/` 暂存并校验声明 size/SHA-256（实际值随后写入 `manifest.tsv`），全部成功后才创建独立 `dl-*` bundle、写 `bundle.yaml` / `manifest.tsv`、更新 `components.tsv` 的本地状态/bundle/local_dir/大小、`dataset.yaml` 的 `local_state`/`size_gib` 与 README，最后刷新 catalog 与 `INDEX.xlsx`。失败不产生半成品 bundle 或改元数据；提交阶段失败回滚。支持 HTTP Range/`.part` 断点续传；服务器忽略 Range 时从头覆盖；416 完整分片可提升校验，否则丢弃重下。任务 JSON 持久化在 `download-jobs/<job_id>.json`，进度节流写入。
- 代理解析：`downloads.resolve_proxy` 在每次下载任务开始时解析，不缓存端口。`OMICSDS_PROXY` 覆盖（`auto`/空=自动，`none`/`direct`/`off`=直连，显式 URL）→ 标准 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` → `urllib.request.getproxies()`（Windows 实时系统代理）；无代理直连。`NO_PROXY` 交默认 proxy_bypass；仅 PAC 不解析 PAC 并按直连标注；SOCKS 代理使用 PySocks（已加入依赖；缺包时给出可操作提示）；代理/URL 错误信息与任务标签均脱敏；已检测到代理时失败不回退直连。
- 文件归属与安全删除后端：新增 `component_files.py` / 数据集根 `component_files.tsv`（`component_id | bundle_id | path`），同一物理文件可被多个活跃组件共享。`preview_content_delete` / `delete_component_content` 改为严格文件级：显式归属优先；旧组件无归属时仅在其目录与同 bundle 其他活跃组件目录不重叠时按独占目录推断；共享/嵌套旧目录无归属时拒绝整目录删除并要求补登记；只删目标拥有且未被其他活跃组件引用的文件，共享文件保留、只移除目标归属行，其他组件状态/文件不动，未归属孤立文件保留。待删文件先移动到库内临时暂存，元数据写失败可恢复；只从 manifest 去掉实际删除文件，还有共享/孤立文件时保留 bundle 并更新统计，否则移除 bundle；同步组件、dataset、README 与 `component_files.tsv`（只移除目标行，保留其他行，空表保留表头）。`preview_dataset_delete` / `delete_dataset` 只在 `yes=True` 执行：准备回收站新壳子（重置组件、清除 `component_files.tsv`、保留 dataset/components/downloads/README 与其他非 bundles 文件）→ 换入 `.omics-library/trash/<id>/dataset/` → 写 `trash.yaml` → 最后删除旧壳子 bundles；准备或 trash.yaml 写入失败回滚。`list_trash` 跳过损坏条目；`trash restore` 校验安全 ID 与库 ID，目标已存在时拒绝覆盖且保留回收站条目，恢复后清除失效归属、组件未下载、`downloads.tsv` 仍在。`purge_trash` 在 `yes=True` 时永久删除指定回收站条目或清空整个库回收站（仅操作 `.omics-library/trash/` 子目录，拒绝符号链接，损坏的遗留条目也一并清空）。
- CLI：新增 `download`、`delete dataset|content`（`--dry-run` / `--yes`）、`trash list|restore|purge`（purge 支持重复 `--library` 一次清空多个在线库，必须 `--yes`）；操作成功后刷新 catalog 与索引，任务/删除/恢复/清空共用现有缓存和 INDEX；下载失败或预览失败返回非零并给出明确错误；`trash list` 可汇总所有在线库回收站。下载成功同时写入 `component_files.tsv` 文件归属。
- 单元测试：`tests/test_core.py`（20 项，覆盖库/目录/Excel、旧注册表字段兼容清理、离线重复、迁移、复核门禁/排除、references/legacy、derived 晋升、版本合并、项目收尾只读审计、Windows 深层路径复制与清理、受控元数据编辑与 `data_type`、组件 `local_dir` 读取与 Excel 列、库显示名重命名与跨设备名称同步、CLI 重命名不触发全库扫描且同步缓存名称、编辑延迟索引只更新缓存后再重建 `INDEX.xlsx`、新建/延迟登记只补缓存不扫描、刷新先写注册表后写缓存以避免轮询重扫循环；全部使用合成标识与夹具）；`tests/test_downloads.py`（42 项：清单校验/分组、直接与环境/显式代理、代理失败不回退、PAC/SOCKS 检测与脱敏、Range/206/200/416 续传、大小/哈希失败与回滚、多组件成功提交与任务进度）；`tests/test_removal.py`（27 项，覆盖显式文件归属删除、共享文件保留、嵌套目录显式归属、旧独占目录兼容推断、旧共享/嵌套无归属拒绝、manifest/bundle 局部更新、事务回滚、路径/链接拒绝、数据集入回收站与恢复、归属清理、损坏条目跳过）；`tests/test_component_files.py`（4 项，覆盖归属表读写/共享引用/非法路径与重复行/重写替换）；`tests/test_cli_workflow.py`（1 项真实 CLI + 本机 HTTP 的下载 → 删除内容 → 删除数据集 → 回收站恢复 → 再次下载与缓存同步闭环）；`tests/test_round14.py`（1 项回收站永久清空：需要 `--yes`、单条/整库/损坏条目清理与缓存刷新）；`tests/test_dsh_plugin.mjs`（Host 路由/鉴权/缓存/后台任务与写路由）；`tests/test_dsh_plugin_workflow.mjs`（真实 CLI + 本地 HTTP 的 Host 端到端：下载队列与文件归属写入、暂停/继续、取消清理、文件级内容删除、数据集回收与恢复、回收站清空、关闭 Host 后离线/未打开不恢复及打开且在线后续传、revision 同步）
- DSH 插件（`packages/dsh-plugin/`，v0.5.1，compat `^0.4.0-alpha.2`）：Host 通过本地 HTTP 路由桥接 `omicsds`，使用标准具名 `apply` + `inject: ['webServer']` 导出，由 DSH 注入 HTTP 载体后注册路由；Client 使用 DSH 原生主题变量与原生交互风格。DSH `0.4.0-alpha.2` 升级修复：移除会让新 Loader 忽略注入声明的默认对象导出，改用显式硬注入避免在服务就绪前读取 `webServer`，并增加运行时回归测试；当前注册 19 条路由（在 16 条基础上新增 `/download/pause`、`/download/cancel`、`/trash/purge`）
  - 性能与状态：GET `/catalog` 直接返回磁盘缓存快照，修订签名只比较 catalog/registry 文件签名与缓存中的在线标记，不访问外置库路径；页面可见时每 2.5 秒轮询 `/catalog/poll`，比较 catalog/registry 的 mtime+size 并异步检查各库 `.omics-library/library.yaml` 是否存在，避免休眠硬盘同步阻塞 Host 事件循环；库插拔、注册变化或外部 CLI 刷新后自动更新列表。Host 维护后台单飞任务队列：轻量写操作（编辑/重命名/创建库/登记库）路由只入队并立即返回 `accepted`，写入任务优先于排队的派生任务，异步执行 CLI 并同步缓存；成功后自动排队索引（编辑）或扫描（登记）。刷新/索引任务同样异步执行，连续索引合并；完整扫描与轻量写入并发时自动补跑刷新避免旧快照回写，自动任务失败后 30 秒退避重试。`/catalog/poll` 返回 `background` 快照，右上角紧凑刷新按钮在任一后台任务进行中时仅显示按钮内加载动画（不显示状态文字、禁用重复触发），空闲显示“刷新”；写入失败时前端重读缓存回滚乐观更新。Client 使用模块级 catalog/修订与视图状态缓存，跨 DSH 槽位卸载恢复库范围、分类、搜索、筛选、排序、当前详情以及未保存的编辑草稿，请求不随切出取消；短暂确认改为不占布局、不拦截点击的右下角浮层
  - 顶部库范围：始终并列显示「所有库」和每个库标签（状态点表示在线/离线，在线仅显示绿点不写“在线”文字，离线额外标注「离线」；数量），点击切换范围；没有主次、默认库或角色
  - 数据集列表：独立列为数据集（标题、来源、紧凑论文引用）、数据类型、物种、可用内容、大小；跨库多库时增加所在库列；日常列表隐藏内部 ID（搜索仍可命中）；物种在列表、筛选与详情统一显示英文/拉丁学名；数据类型优先显式 `data_type`，否则由 Assay 概括，已知类型前缀仅在展示层与标题拆分；工具区两行布局：第一行「全部 / 公共数据 / 私有数据」分类与右侧搜索框，第二行左侧直接内联数据类型/物种下拉筛选、右侧排序，无结果数量、无筛选按钮；新类型保存后自动进入筛选项
  - 详情编辑：仅在线库可编辑，点击「编辑信息」在当前页面内切换为表单而非模态；预填名称、详情当前显示的简短简介（旧数据的自动提炼简介也回填）、数据类型、Assay、物种、标签、完整说明；物种使用英文/拉丁学名原生下拉，可连续追加多个、移除或输入其他名称；数据类型使用原生下拉列出全部已有类型，并可选「输入新类型…」自由输入，其他可选字段可清空；保存前与初始值比较，完全未变化时只退出编辑、不发送请求、不入队、不触发索引；有变化时 POST `/dataset/update` 白名单校验后入队 `edit --defer-index` 并立即返回，前端乐观更新字段并退出表单；后台写 `dataset.yaml` 与缓存后再排队重建该库 `INDEX.xlsx`，失败回滚；其他技术/来源字段只读
  - 本地文件链接：数据继续保存在 `bundles/<bundle_id>/files/`，说明与 `manifest.tsv` 留在外层；在线库详情提供「打开数据文件夹」直达主 bundle 的 `files/`，已下载/部分下载组件提供「打开所在文件夹」按 `local_dir` 直达组件文件目录；POST `/open-folder` 只接受已登记在线库中的数据集与已知组件，解析并校验 `local_dir`、目标真实路径均位于该 bundle 的 `files/` 内后，经可选 DSH `desktopFiles` 服务打开；离线、缺失或环境不支持时返回明确错误。详情操作区与顶部操作区按钮间距统一为 8px
  - 内容生命周期界面：内容页签组件行/展开区显示 `downloads.tsv` 文件数、已知大小、校验数量、可展开文件清单与下载/删除操作；未登记直源显示“未登记直接下载源”，并在同一「下载源」区域直接渲染来源页面链接（无链接时显示“未记录来源链接”）；顶部「下载可下载内容（N）」。组件展开区显示下载排队/运行进度（百分比、字节、当前文件、脱敏网络标签）、已暂停、失败错误与任务控制按钮：排队中/下载中可暂停或取消，已暂停可继续或取消，失败可重试或移除。下载队列独立于元数据队列，Host 维护持久化任务与 PID 文件；只有打开插件后的 `/catalog` 或可见轮询，在异步确认任务所属库在线后才恢复未完成任务，暂停/失败/已完成/已取消任务不自动恢复，Host 启动本身不启动下载。暂停/取消通过终止下载进程并由 Host 保存 `paused` 状态或清理暂存与任务文件；下载路由立即返回 `accepted`，删除预览调用 CLI `--dry-run`，确认执行路由入队 `delete-dataset` / `delete-content`，恢复路由入队 `restore`，清空回收站入队 `trash-purge`。同一数据集/组件有进行中、已暂停或待处理任务时删除被拒绝；下载或元数据后台任务进行中刷新按钮均为加载动画。完成/失败通过右下角提示，目录 revision 变化自动刷新快照。
  - 删除二次确认与回收站：详情「删除数据集」与组件「删除本地内容」按钮采用常亮浅红底色；详情工具栏移除复制 ID/引用/路径按钮。删除数据集先显示安全预览弹窗（bundle/文件/字节、将保留的壳子与下载清单、引用该数据集的 derived 资产、警告），最终按钮为明确文字「确认删除数据集」；「删除本地内容」预览展示 `component_files.tsv` 归属的文件清单、将被删除的文件数与大小、被其他活跃组件共享而保留的文件；旧数据共享/嵌套且无归属时禁止删除并提示补登记（最终按钮「确认删除本地内容」）。弹窗不要求输入 ID、不使用浏览器原生 confirm；提交后入队并关闭。右上角始终显示带垃圾桶图标的回收站按钮（有条目时附数量），空回收站也可打开空状态；回收站弹窗按删除时间列出条目（标题、ID、库、删除时间、已删除内容大小），可恢复，离线库禁用；恢复后壳子回到列表、组件未下载、下载清单保留。弹窗底部「清空回收站（N）」仅统计在线库条目，进入二次确认页列出各在线库将永久删除的壳子数量，确认后后台清空所有在线库回收站，离线库条目保留。
  - 详情档案页：顶部库标签仍可切换；标题/状态/详情页签/正文统一左对齐；概览（优先 `summary_short`；旧长说明自动去括号统计/清单与状态尾注并取概述性短句，完整说明折叠原文保留）、内容（按类型分组；组件名称与短用途按存储内容显示；文件清单/数量/平台等归入范围、补充说明或本地路径，不在展示层临时隐藏；展开详情显示完整用途/范围/备注；优先 `purpose_short` 否则取任务短语）、版本、可复用资产；工具栏保留打开数据文件夹、编辑信息、常亮浅红底的删除数据集，不再提供复制 ID/引用/路径按钮
  - 可复用资产不设独立全域页，仅在所属数据集详情内展示并可反查来源数据集
  - 添加库弹窗：顶部与空状态只保留一个「添加库」按钮，打开模态后在顶部用分段选项切换「新建空库 / 登记已有库」；切换不丢失路径，新建模式缺库名时按路径补齐；使用 `uiWorkspace.pickDirectory()` 原生文件夹选择器并回填路径，也支持手动填写；半透明模糊遮罩保留上下文；原生表单语义、Esc 关闭；没有角色或默认库选项；新建库在模态内展示名称/路径核对摘要，返回保留输入，确认后提交，不使用浏览器原生 confirm；确认后立即入队并关闭弹窗，右上角刷新按钮切换为加载动画（不显示状态文字）；创建成功后自动选中新库，登记成功后先出现库标签并后台扫描，失败提示并保持原状态
- 数据管理 Skill（`skills/omics-data-steward/SKILL.md`）：本地核查、复用检查、主题式数据集标题规范（不照搬论文标题、不堆 accession/统计/交付编号，细节留在长字段）、面向界面的短文案约定（`summary_short` / `purpose_short` 与长字段分层）、组件 `local_dir` 路径约定、物种统一英文/拉丁学名、完整可下载内容 `downloads.tsv` 登记规则与直接地址/大小/SHA-256 边界、自动代理说明、下载/删除/回收站先预览后确认流程、CLI/Skill 变更后的目录刷新、迁移决策规则、`asset add`、`project audit` 项目收尾建议；同步安装到 Agent 技能目录

- 本轮界面体验：在线库标签的铅笔重命名图标只在悬停标签或键盘聚焦到按钮时显示，选中但未悬停时不常显，不新增顶部按钮；悬停提示只显示「重命名」。点击后在标签原位切换为名称输入框与确认/取消按钮，不弹窗；Enter 确认、Esc 取消，保存中禁用输入，成功后退出编辑并提示。仍只修改注册表、库标记与生成说明中的显示名，不改文件夹/库 ID/路径/数据；确认时 CLI 只写库标记、注册表、README 并同步本地 catalog 缓存中的 libraries/datasets/assets/duplicates 名称，不触发全库扫描或 `INDEX.xlsx` 重建，避免等待数据盘；POST `/library/rename` 转发 CLI 并返回更新后的缓存。目录刷新时仍从库标记同步名称。数据分类组增加可见底色与边框，选中态使用更深的浅灰/深灰底色和清晰边框；筛选/排序内联下拉改成带可见底色、描边和品牌色焦点态的完整控件；插件根节点按主题设置 `color-scheme` 并显式指定所有原生 `option` 的实色底色与文字，修复深色主题下拉白底白字，保证两种主题一致可见；主滚动区使用稳定滚动条槽并限制横向溢出，详情内容页签切换不横向跳动
- 本轮非阻塞化：建立“前端乐观更新 + 后台权威写入 + 缓存就地补丁 + 后台单飞派生任务”模型。信息编辑、重命名、创建库、登记库与手动刷新全部入队立即返回，不等待硬盘；编辑信息/重命名在值完全未变化时只退出编辑，不创建任务、不触发索引重建。前端对编辑字段与库名引用做乐观更新，后台按写入优先顺序持久化，成功后自动排队索引/扫描；失败时重新读取服务端缓存回滚乐观修改并提示。右上角刷新按钮保持紧凑尺寸：空闲显示“刷新”，任一后台任务进行中仅显示按钮内加载动画并禁用重复触发，不显示状态文字；完成/失败由短暂提示反馈，标题下统计行不追加后台状态。索引任务可合并，完整刷新期间发生轻量写入时自动补跑刷新；修正 `refresh_catalog` 写入顺序为先保存注册表再写 `catalog.json`，避免刚完成的刷新因注册表时间更新而立刻被轮询误判为需要重扫；Host 初始读取与修订签名不触碰外置盘，库标记探测异步非阻塞。
- 第十三轮内容生命周期：新增 `downloads.tsv` 完整直接下载清单、`download` 下载引擎（自动代理、暂存校验、独立 bundle、续传、持久任务）、`delete content` / `delete dataset`（安全边界、当时按目录整组清理、壳子入回收站、资产保留）与 `trash list/restore`；目录整组删除在第十五轮已改为文件级归属删除。插件新增下载/删除/回收站界面与二次确认，下载独立队列与元数据队列协同。当前真实库中已有未下载组件尚未补全直接文件清单，本轮不修改真实库；这作为后续独立元数据核查任务保留。
- 第十四轮下载控制与界面精简：删除详情复制 ID/引用/路径按钮；两个删除入口改为常亮浅红底；未登记直接源在「下载源」区域直接显示来源页面链接。新增下载暂停/继续/取消与失败任务移除，取消清理暂存与任务记录；自动续传改为仅在用户打开插件且任务所属库在线（含异步验证库标记）时触发，Host 启动或库离线时保持等待，暂停/失败/已完成/已取消不自动恢复。新增回收站永久清空（单条/整库、CLI 多库、`--yes`、损坏条目清理、在线库范围确认）。
- 第十五轮文件级归属、下载目录与入口精简：新增 `component_files.tsv`（`component_id | bundle_id | path`）与 `component_files.py`；下载成功自动写入归属；删除组件只删目标拥有且未被其他活跃组件共享的文件，共享文件保留、其他组件不动，旧独占目录兼容推断、旧共享/嵌套无归属拒绝整目录删除；数据集入回收站时清除失效归属。右上角新增常驻下载图标与「下载目录」浮层（任务列表、进度、暂停/继续/取消/重试/移除），有排队/下载任务时图标箭头动画并在角标显示数量；回收站按钮改为始终常驻（含空状态）；刷新按钮只反映元数据后台任务。新建库与登记已有库合并为单个「添加库」按钮，弹窗内分段切换模式。详情已下载组件显示文件归属清单，删除弹窗按文件级预览。

### 本机私有验收摘要

真实库的盘点清单、迁移计划、复核决定、元数据补全、数据集编号与版本、文件统计和本机路径/进度只保留在本机私有审计目录与本地库中，**不纳入公开仓库**。公开仓库只保留程序、模板与合成测试夹具。

本机验收已覆盖：dry-run 规划、未解决复核项门禁、按规则排除重复/残留、共享参考与 legacy 归档、自有/合作数据的版本合并、derived 资产晋升工具、项目只读收尾审计，以及最终全库 `verify --hash` 校验；具体私有验收数字仅保存在本地。

### 尚未完成 / 可选后续

- 现有库中旧未下载组件的直接下载清单补全：需逐数据集联网核对直接文件地址、路径、大小与 SHA-256 后写入 `downloads.tsv`；本轮未改动真实库，也不自动抓取来源页。
- 真实项目收尾与 derived 资产的实际晋升，需用户确认具体候选；不把 `delete` 当自动清理。
- 现有真实库中旧组件若共享或嵌套目录，需要按实际文件补登记 `component_files.tsv` 后才能按文件删除；本轮未修改真实库归属元数据，旧独占目录可由插件兼容推断，旧重叠目录会明确拒绝整目录删除并提示补登记。
- 下载限速与代理设置弹窗（当前仅自动检测与环境变量覆盖）未实现；永久清空回收站、下载暂停/继续/取消已实现。
- 真实 SOCKS 代理连通与 HTTPS CONNECT 链路的端到端实测；当前已实现 PySocks 检测、依赖安装与错误提示，单测覆盖 HTTP 转发代理、环境/系统代理解析与失败不回退。
- 插件真实拔盘后的离线提示端到端验证；离线时下载/删除/恢复入口禁用，自动续传等待库恢复在线。
- 发布：完善用户文档、安装说明、版本标签与 Release
