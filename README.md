# 组学数据管理（工作名）

面向个人与小型团队的本地组学数据资产管理工具：区分来源数据、稳定可复用的早期产物与项目下游结果，提供可独立运行的 CLI、自动生成的 `INDEX.xlsx`、DSH 插件和数据管理 Skill。

> **状态：核心 CLI、DSH 插件（本地数据集浏览 + 新建/登记库）与数据管理 Skill 已实现，并在本机真实库完成验收。** 正式发行流程尚未完成。

## 已具备

- 多库注册表（保存在本机 SSD，不依赖数据盘在线）；所有库地位平等，不设默认库、主库或其他角色
- 新建空库 / 登记已有库 / 重命名库显示名 / 库状态查看（`library.yaml`、目录骨架、README）
- 数据集 `dataset.yaml` + `components.tsv` + 可选 `downloads.tsv` / `component_files.tsv`、自产资产 `asset.yaml` 的读取与校验
- 本地目录缓存 + 离线库缓存元数据
- `search` / `show`：按 ID、别名、论文、组件名/用途等检索，支持筛选与跨库重复提示
- 每个在线库自动生成 `INDEX.xlsx`（Datasets / Components / Derived_Assets，带筛选、冻结表头）
- 迁移 dry-run 规划：只读源目录 + 盘点清单，输出 JSON/Markdown 计划，不复制/删除源数据
- `migrate apply`：按计划把指定数据集迁入库（复制 → 逐文件 SHA-256 校验 → bundle/manifest/dataset 文档 → 原子就位，拒绝覆盖已有数据集）；支持 `datasets/public`、`datasets/own`、`references` 与 `legacy`
- **迁移复核门禁**：`--decisions <review_decisions.json>` 只放行 `verified/high` 的 `copy_all` / `copy_with_exclusions`；后者按源相对路径 glob 排除重复/残留并记录依据，未匹配任何文件的规则会报错并清理 staging；`partial/unverified`、缺失决定或 `merge_versions` 不会自动当作已验证排除处理
- **多版本数据集**：已核验的 `merge_versions` 版本组可合并为一个 dataset 记录，保留各版本文件与 `versions` / `aliases` / `merged_from_dataset_ids` 元数据，并拒绝把成员单独迁移造成重复记录
- **可复用资产晋升**（`asset add`）：把工作区中稳定的大型早期产物复制进 `derived/<asset_id>/files/`，逐文件 SHA-256 校验并写 `asset.yaml`、`manifest.tsv`、`README.md`，记录 `derived_from` / project / run / reuse_notes；源文件保留不删除
- **内容下载与自适应代理（`download`）**：按数据集根目录 `downloads.tsv` 登记的直接下载源，将未下载/未知状态的组件下载到新的独立 bundle；先在暂存区下载并校验预期大小与 SHA-256，全部成功后才写 `manifest.tsv` / `bundle.yaml`、`component_files.tsv` 文件归属、原子更新 `components.tsv`、`dataset.yaml` 与生成说明。下载任务状态持久化在本机 SSD，支持 HTTP Range 与 `.part` 断点续传、手动暂停/继续与取消；关闭 DSH 或中断后，只有重新打开插件且任务所属库在线时才会自动续传，库离线时保留分片等待。每次任务开始时自动检测代理（系统代理或环境变量），未开代理则直连；无弹出设置窗口，显式覆盖通过 `OMICSDS_PROXY` 环境变量完成。代理连接失败不会静默改走直连。
- **安全删除与回收站（文件级）**：`delete content` 只删除归属于该组件的具体文件；同一物理文件被多个活跃组件共享时保留文件、只移除目标组件的归属，其他组件状态与文件不动。新下载会自动写入 `component_files.tsv` 文件归属；旧数据无文件归属时，仅当组件目录与其他活跃组件目录不重叠才按独占目录推断文件，目录共享/嵌套且无归属记录时拒绝整目录删除并要求补登记。`delete dataset` 永久删除 `bundles/` 内容文件并清除失效文件归属，将数据集壳子（`dataset.yaml`、`components.tsv`、`downloads.tsv`、`README.md`）移入库内 `.omics-library/trash/`，保留 `derived/` 并提示引用它的资产；`trash list` / `trash restore` 可查看并恢复到列表，恢复后组件为未下载状态，可重新下载内容；`trash purge` 可在明确确认后永久清空回收站壳子（不影响已删除的内容文件或库内其他数据）。破坏性命令均支持 `--dry-run` 预览，实际删除/清空必须显式传 `--yes`。
- `verify`：检查在线库的 dataset bundle、references、legacy 与 derived manifest；加 `--hash` 时重算并校验 SHA-256
- **DSH 插件**（`packages/dsh-plugin/`）：左侧栏「组学数据」原生风格页面，以缓存优先加载并保持视图，支持顶部并列切换所有库/单个库、全部/公共数据/私有数据分类、常驻的数据类型与物种筛选、分列列表、详情页签、受控的数据集信息编辑、从详情直达数据/组件文件目录、库显示名重命名、按数据集归属的可复用资产、离线库提示和带原生文件夹选择的「添加库」（弹窗内切换新建空库或登记已有库）；轻量写入只等待小文件与缓存，全库扫描和索引重建在后台单飞任务中完成，不阻塞界面操作
- **数据管理 Skill**（`skills/omics-data-steward/`）：本地数据核查、复用检查、面向界面的短文案约定与项目收尾建议（不负责联网找候选数据集）

## 快速开始（开发版）

要求 Python 3.10+（开发验证使用 3.12）。依赖：`PyYAML`、`openpyxl`、`PySocks`（可选 SOCKS 代理支持；未安装时 SOCKS 代理会给出明确安装提示，HTTP/HTTPS 代理不受影响）。

```powershell
python -m venv .venv
.venv\Scripts\python -m pip install -e .
.venv\Scripts\omicsds.exe library create --path X:\OmicsStore --name "组学数据仓库"
.venv\Scripts\omicsds.exe library status
.venv\Scripts\omicsds.exe library rename --id <库 ID> --name "新的库显示名称"
.venv\Scripts\omicsds.exe search 示例关键词
.venv\Scripts\omicsds.exe show GSE12345
.venv\Scripts\omicsds.exe refresh
.venv\Scripts\omicsds.exe verify --hash
.venv\Scripts\omicsds.exe download <dataset_id> --library X:\OmicsStore --component <component_id>
.venv\Scripts\omicsds.exe delete content <dataset_id> --library X:\OmicsStore --component <component_id> --dry-run
.venv\Scripts\omicsds.exe delete dataset <dataset_id> --library X:\OmicsStore --dry-run
.venv\Scripts\omicsds.exe trash list --library X:\OmicsStore
```

- 本机注册表/缓存默认位于 `%LOCALAPPDATA%\OmicsDS`（非 Windows 为 `~/.local/share/omicsds`），可用环境变量 `OMICSDS_HOME` 覆盖。
- 迁移 dry-run：

```powershell
.venv\Scripts\omicsds.exe migrate plan `
  --source <旧盘数据目录> `
  --inventory <盘点清单 CSV> `
  --out <计划输出目录> `
  --target X:\OmicsStore
```

- 迁移执行（仅迁入确认过的数据集；会逐文件校验并拒绝覆盖已有数据集）：

```powershell
.venv\Scripts\omicsds.exe migrate apply `
  --plan <计划输出目录>\migration_plan.json `
  --library X:\OmicsStore `
  --dataset <dataset_id> `
  --meta <补全元数据 YAML> `
  --decisions <复核决策 JSON，仅带复核标记的数据集需要>
```

复核结论只有达到 `verified/high` 才能被自动应用；排除的文件仍保留在旧盘、不复制进新库；迁移后的 `dataset.yaml`（或 `reference.yaml`）会保存 `migration_decision` 供追溯。`references` / `legacy` 归档不需要元数据 YAML。

`migrate plan` 可用可选的 `--review-flags <mapping.json>` 传入私有复核标记（`dataset_id -> 说明`）；真实数据集的复核标记不随公开代码分发。

## 界面文案与展示字段

为让插件保持简洁可读，元数据可使用两个可选短字段（旧数据缺少时保持兼容）：

- `dataset.yaml` 的 `summary_short`：一句面向用户的简介，说明是什么数据、可用于什么；`summary` 保留完整说明，在详情页折叠展示。
- `components.tsv` 的 `purpose_short`：组件的简短用途标签；完整 `purpose`、`scope`、`notes` 保留，核验证据与技术细节放在 `notes` 中按需展开。
- `components.tsv` 的 `local_dir`：该组件本地文件所在的目录，相对 `bundles/<bundle_id>/files/`，使用正斜杠；未下载组件留空。
- 组件 `name` 只写简洁且可独立识别组件的名称，不把文件清单、数量、平台标记等塞进括号；这些细节写在 `scope`、`notes` 或 `local_dir` 中。界面原样展示真实组件名称，不再用展示层隐藏来掩盖元数据问题。

### 库内数据路径

实际数据文件保留在 `<库>/datasets/<origin>/<dataset_id>/bundles/<bundle_id>/files/`，不直接混入数据集目录。数据集目录中的 `dataset.yaml`、`components.tsv` 描述内容，bundle 目录中的 `bundle.yaml`、`manifest.tsv` 记录批次、版本、大小与校验和；这种分层支持多来源、多版本和迁移溯源，因此不把数据平铺到数据集根目录。

插件把底层结构隐藏在一次点击之后：详情页「打开数据文件夹」直接进入主 bundle 的 `files/`；组件的「打开所在文件夹」读取 `local_dir`，直接进入该组件文件所在子目录。当前数据集中每个数据集只有一个 `migrated-001` bundle；未来数据出现多个 bundle 时，组件入口仍按各自 `bundle_id` 定位，数据集入口使用第一个有本地文件的 bundle。缺少 `local_dir` 的旧组件回退到 bundle 的 `files/` 根目录。目录定位只读，不移动或改写数据文件。

没有短字段时，界面会保守提炼展示文案：简介先去括号中的文件/统计清单和尾部本地状态注记，再取概述性短分句；组件用途优先取「用于……」的任务短语，否则取简短首分句。完整 `summary` / `purpose` / `scope` / `notes` 原文保留在展开视图中，提炼只影响展示，不改写本地元数据。

### 下载清单 `downloads.tsv` 与代理

数据集根目录的 `downloads.tsv` 登记未下载内容的逐文件直接下载源，列固定为：

```text
component_id | path | url | size_bytes | sha256
```

- 一个组件可登记多行文件；`path` 相对新 bundle 的 `files/`，必须是安全的正斜杠相对路径，拒绝绝对路径、盘符与 `..`。`url` 只接受 `http(s)://` 直接文件地址，不接受落地页作为直链。`size_bytes` 与 `sha256` 可选；提供时下载后必须匹配，否则不落正式目录。
- 未登记 `downloads.tsv` 的组件不代表不能下载，插件不会猜测或抓取 `source_url` 网页，而是显示「未登记直接下载源」并允许打开来源页。当前真实库中旧组件只有来源链接，需要后续单独补全直接文件清单；安装/升级不会改动现有元数据。
- 每个下载成功的组件进入一个新的 `dl-*` bundle；文件实际大小与 SHA-256 始终写入该 bundle 的 `manifest.tsv`，并原子更新组件状态、`dataset.yaml` 与 README。`downloads.tsv` 保留，便于删除本地内容或恢复回收站后重新下载。
- **代理**：下载默认自动模式。每次任务开始时重新解析，不缓存启动时端口：`OMICSDS_PROXY` 覆盖 → `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` → 操作系统代理（Windows 实时读取系统代理开关与地址）；都没有则直连。`OMICSDS_PROXY=none` 可强制直连，`OMICSDS_PROXY=http://127.0.0.1:<端口>` 可显式指定代理。TUN 全局代理通常表现为直连；仅配置 PAC 而不提供普通代理地址时不会解析 PAC 脚本，请使用 TUN 或显式 `OMICSDS_PROXY`。自动或显式检测到代理后，连接失败不会静默回退直连；请检查代理端口或切换网络后重试。HTTP/HTTPS 与 SOCKS（PySocks）代理均支持，任务标签和错误信息不写入代理凭据。
- **后台、暂停、取消与续传**：插件把下载交给独立于元数据写/索引队列的单飞下载进程。任务状态写入本机 `download-jobs/<任务ID>.json`，数据先进入库内 `staging/downloads/<任务ID>/`。内容任务区可对排队中/下载中的任务点「暂停」保留 `.part`，稍后「继续下载」；对已暂停任务可继续或取消；取消会终止下载进程并清理未完成分片与任务记录，失败或已暂停任务也可「移除任务」。关闭 DSH 时正在运行的下载进程可能被终止；已下载字节保留为 `.part`，只有在**重新打开插件且任务所属库在线**时才自动重新排队并续传，库离线时保持等待；服务器不支持 Range 时该文件从头重下；全部文件校验通过前不会创建 bundle 或改动正式元数据。暂停、失败或已取消的任务不会自动恢复。

### 文件归属 `component_files.tsv`

旧结构中 `components.tsv` 的 `local_dir` 只记录“组件所在文件夹”，无法在共享或嵌套目录时判断每个文件属于谁。新模型在数据集根目录增加可选的 `component_files.tsv`，把已下载组件逐个链接到 bundle 内的具体文件：

```text
component_id | bundle_id | path
```

- `path` 相对 `bundles/<bundle_id>/files/`，必须是安全的正斜杠相对路径；`component_id+bundle_id+path` 唯一。同一路径可被多个组件列出，表示共享同一文件。
- 下载任务成功后自动为新下载的每个组件写入对应文件行；文件级删除时同步移除目标组件的归属行，其他组件的归属不动。数据集删除/入回收站时清除壳子里的 `component_files.tsv`，避免恢复后留下指向已删除 bundle 的失效记录。
- 旧数据集没有该文件时，仅当某活跃组件的 `local_dir` 与同 bundle 所有其他活跃组件目录都不重叠，才允许兼容推断该独占目录内的文件；若目录相等/祖先/后代且没有显式归属，删除预览会返回不可删除并提示补充 `component_files.tsv`，不再按目录整组删除。清单中的孤立文件（不属于任何活跃组件）永不因组件删除而清除。
- 删除单个组件：只移除其拥有且未与其他活跃组件共享的文件，从 manifest 去掉这些记录并更新 bundle 统计；有其他组件共享的文件保留，其他组件状态不动。目标组件恢复 `not_downloaded` 并清空 `bundle_id` / `local_dir` / `local_size_gib`，保留组件条目和 `downloads.tsv`；bundle 无剩余文件且无其他活跃组件引用时才移除整个 bundle。

### 删除、回收站与恢复

- **删除数据集**：`delete dataset <dataset>` 会永久删除 `bundles/` 下的内容数据文件，并先/期间将整个数据集壳子移入库内 `.omics-library/trash/<回收站ID>/dataset/`。壳子保留 `dataset.yaml`、`components.tsv`、`downloads.tsv`、`README.md` 及所有非 `bundles/` 文件；组件在壳子中重置为未下载，`derived/` 资产不删除，若资产的 `derived_from` 引用被删数据集会在预览中列出。恢复只需 `trash restore <回收站ID> --library <库根目录>`；目标路径已存在时拒绝覆盖并保留回收站条目。
- **二次确认**：CLI 的实际删除必须传 `--yes`，否则只报错不执行；先用 `--dry-run` 查看预览。插件中「删除数据集」先打开影响预览，再点击明确标注「确认删除数据集」的红色最终按钮；「删除本地内容」同理。操作提交后进入后台队列，由 Host 调用 CLI 执行并刷新目录缓存与索引。

可复用资产晋升（仅在用户确认后执行；不会删除源文件）：

```powershell
.venv\Scripts\omicsds.exe asset add `
  --library X:\OmicsStore `
  --source <稳定早期产物路径> `
  --title "<标题>" --description "<用途>" --asset-type filtered_h5ad `
  --derived-from <dataset_id> --project <项目> --run <run> --status reusable
```

完整设计见 [设计稿](docs/design/2026-12-25-组学数据管理方案设计稿.md)，实现进度见 [实现计划](docs/implementation-plan.md)。

## DSH 插件（开发版）

插件是 `packages/dsh-plugin/` 下的独立 DSH bundle（`omicsds-dsh-plugin`）。在 DSH 的 Plugins 页面使用本地目录安装，或由 Agent 通过 `plugin_manager install_bundle` 安装该目录。

- 界面直接使用 DSH 原生颜色、字体、输入与表面层，不引入独立主题；
- 插件 `0.5.1` 声明兼容 DSH `^0.4.0-alpha.2`：Host 使用标准具名 `apply` + `inject: ['webServer']` 导出，待 HTTP 服务就绪后注册 19 条路由，并沿用 DSH 的默认鉴权策略；
- **性能、后台任务与状态保持**：进入页面时直接读取本地目录缓存，不触发全库扫描；轻量写入走“前端乐观更新 + 后台权威写入 + 缓存就地补丁 + 后台派生任务”：编辑信息、重命名、新建/登记库提交后前端立即返回，不等待磁盘；由 Host 后台队列执行真实写入，成功后再排队重建 `INDEX.xlsx` 或扫描新库，连续任务合并。若后台写入失败，前端自动重新读取缓存并回滚乐观修改，同时提示错误；后台任务进行中可继续浏览和编辑。主滚动区预留稳定滚动条槽并限制横向溢出，切换「概览 / 内容 / 版本 / 可复用资产」不会因滚动条出现而横向跳动；切到其他页面再回来会立即恢复原库范围、分类、搜索、筛选、排序与当前详情，后台请求也不会因切出而取消；
- **顶部刷新按钮兼作后台状态指示**：右上角保持紧凑尺寸，无任务时显示「刷新」，可手动启动后台刷新；只要有元数据后台任务（保存/重命名/创建库/登记库/扫描库/刷新/更新索引/删除/恢复/清空回收站）进行中，按钮内只显示加载动画并禁用重复触发，不显示状态文字，列表仍可操作；下载任务由旁边的下载图标单独指示，不再和元数据任务混用刷新按钮。完成或失败通过右下角提示反馈。标题下的统计行也不追加后台状态文字；
- **右上角下载目录与常驻回收站**：新增常驻下载图标按钮，点击展开「下载目录」面板，列出每个下载任务的数据集、组件、所属库、状态、进度条、字节/当前文件/脱敏网络说明与错误，并可直接暂停、继续、取消下载、重试下载或移除任务；无任务时面板显示空状态。有排队中/下载中任务时，下载图标中的箭头做向下循环动画并在按钮角标显示进行中数量；暂停、失败或已完成但无进行中任务时图标静止。回收站按钮也始终显示（带垃圾桶图标，有回收站条目时附数量胶囊），即使为空也可打开弹窗查看空状态；
- **自动检测磁盘与目录变化**：页面可见时每 2.5 秒轻量检查目录快照、注册表与各库标记文件，不扫描数据文件；进入页面/读取缓存与生成修订签名只读取 SSD 上的注册表与 `catalog.json`，不触碰外置数据盘；轮询中的库标记存在性检查改为异步非阻塞，不卡住 Host 事件循环，也不让进入页面等待休眠硬盘唤醒。插拔库自动更新在线/离线状态；Agent/Skill 用 CLI 新增、编辑、下载或登记数据并刷新目录后，打开中的插件自动更新列表，不弹确认横幅、不需要手动点「刷新」。发现状态变化或点击「刷新」时只启动后台任务并立即返回，后台任务期间右上角按钮只显示加载动画，任务完成后再读取新快照。自动任务失败后短暂退避再重试，切到后台时暂停检查；即使外置硬盘处于休眠，第一次写入也由后台队列等待磁盘唤醒并完成，前端不再等待；
- **顶部库范围**始终并列显示「所有库」及每个已登记库，并带数据集数量：在线状态只显示绿色圆点，不显示“在线”文字；离线库保留状态点并额外标注「离线」。点击即可切换范围。库是平等的数据位置，没有默认库或主从角色。在线库标签在悬停（或键盘聚焦到按钮）时显示右侧铅笔重命名图标，选中但未悬停时不常显；不新增顶部按钮，悬停提示只显示「重命名」。点击后直接在标签原位切换为名称输入框与确认/取消按钮，不弹出对话框；Enter 确认、Esc 取消；名称没有变化时只退出编辑，不提交后台任务。它只修改该库的**显示名称**：名称同时写入本机注册表和库内 `.omics-library/library.yaml`，并同步更新生成说明与本地目录缓存中的显示名；确认时只处理这些小文件，不扫描数据集、不重建 `INDEX.xlsx`，因此不必等待数据盘。不重命名磁盘文件夹、不改库 ID 或数据集路径。名称随库标记保存，换电脑登记该库时沿用同一名称；离线库不显示重命名入口；
- **列表按列组织**：数据集（标题、来源与紧凑论文引用）、数据类型、物种、可用内容、大小；跨库查看「所有库」且存在多个库时增加「所在库」列。物种在列表、筛选与详情中统一显示元数据中的英文/拉丁学名，不再映射成中文俗名；日常列表不再显示内部 ID，搜索仍可命中，详情页以「内部 ID」说明其用途。数据类型优先使用元数据 `data_type`，未填写时再从 Assay 概括；标题中已有的类型前缀只在展示层拆到独立列，元数据原文不改写；
- 工具区只保留两行：第一行左侧为「全部 / 公共数据 / 私有数据」三个大类，右侧为搜索框；第二行直接内联显示「数据类型」与「物种」两个下拉筛选，最右侧是排序，不再显示结果数量或“筛选”按钮。分类组有可见的容器底色与边框，选中项使用更深的浅灰/深灰底色和清晰边框；筛选和排序下拉整体有可见底色、描边与品牌色焦点态；所有原生下拉的选项弹出层随浅/深主题切换 `color-scheme` 并显式设置对应底色与文字，深色下不会出现白底白字，两种主题下都能清楚识别。不按所属类型、Assay 或标签细分，也不把原始数据、资料待补、多版本等内部信息当作顶层分类；关键词高亮与库范围联动保留；
- **可编辑信息**：详情页「编辑信息」在页面内切换到表单，不弹窗；可修改名称（必填）、数据类型（必填，原生下拉列出全部已有类型，并可选「输入新类型…」）、Assay、物种、标签、简短简介与完整说明；字段均预填当前值，简短简介会回填详情当前显示的文本（旧数据由完整说明自动提炼的版本也会带入），物种以英文/拉丁学名下拉添加，可连续追加多个、移除或输入其他名称。除名称与数据类型外均可留空；点击保存/按确认时先与初始值比较，**没有任何字段变化则只退出编辑，不发送请求、不入队、不触发索引重建**；有变化时保存不等待硬盘，列表、详情、搜索与筛选立即按新值更新（乐观更新），后台队列随后写 `dataset.yaml` 并就地更新目录缓存中的该数据集记录，再重建 `INDEX.xlsx`；若后台写入失败自动回滚并提示。ID、来源、Accession、论文引文、文件内容、路径、本地状态、组件与资产不会被此表单修改；
- **本地文件链接**：在线库详情右上角「打开数据文件夹」直接打开主 bundle 的 `bundles/<bundle_id>/files/`；展开已下载或部分下载的组件可点「打开所在文件夹」，按 `local_dir` 进入组件文件目录。Host 只允许打开已登记、在线库中通过 catalog 与路径校验且实际存在的目录，并校验 `local_dir` 与真实路径均位于该 bundle 的 `files/` 内，再经 DSH `desktopFiles` 服务交给桌面文件管理器；离线、目录缺失或环境不支持时以浮层说明。详情操作区按钮间距与顶部操作区统一为 8px；
- **内容下载与本地内容删除**：详情「内容」页签中，未下载且已登记 `downloads.tsv` 直接源的内容显示「下载」，已下载/部分下载的内容显示「删除本地内容」；顶部提供「下载可下载内容（N）」批量入口。下载前无需弹窗或选择代理，任务自动检测网络；内容展开后可查看文件清单、文件数、已知大小与 SHA-256 覆盖情况，未登记直接源时在「下载源」区域直接给出来源页面链接；已下载且有文件归属的组件可展开查看「归属于此内容的 N 个文件」。下载中/排队中/已暂停/失败/完成状态显示在组件行、任务说明与右上角下载目录面板中，包含进度、当前文件和脱敏后的网络说明；排队中/下载中可「暂停」或「取消下载」，已暂停可「继续下载」或「取消下载」，失败可「重试下载」或「移除任务」。下载任务独立于元数据队列，由持久化 JSON 任务文件驱动独立 CLI 进程；下载成功后自动写入 component_files.tsv；关闭 DSH 后任务与 `.part` 保留，只有重新打开插件且库在线时才自动接续。进行中或已暂停的下载会阻止同一内容/数据集的删除，完成后目录缓存与索引自动刷新。离线库不显示下载与删除入口；
- **删除二次确认与回收站**：详情右上角「删除数据集」与组件「删除本地内容」按钮使用常亮的浅红底色便于识别；点击后先请求安全预览，弹窗列出将永久删除的内容文件/bundle 数量、将保留在回收站中的壳子内容、`derived/` 中引用该数据集的可复用资产与警告；只有点击明确的「确认删除数据集」/「确认删除本地内容」才提交后台任务。组件删除预览列出归属于该组件、实际将删除的文件清单与大小，以及仍被其他组件共享而保留的文件；共享目录或嵌套目录不再整目录清除，若旧数据没有文件归属且目录重叠，则禁止删除并提示补充 component_files.tsv。删除完成后数据集从列表消失；右上角始终常驻「回收站」按钮（有内容时附数量），弹窗展示已删除数据集的标题、ID、所在库、删除时间与已删除内容大小，可「恢复」到原库列表，恢复后组件为未下载状态并保留下载清单；离线库的回收站条目禁用恢复并提示先连接磁盘。弹窗底部提供「清空回收站（N）」，仅统计在线库条目；点击后进入二次确认页，列出各库将永久删除的壳子数量，确认后由后台清空在线库回收站，离线库条目保留。详情工具栏不再放置复制 ID/引用/路径按钮；
- **通知不打断浏览**：保存、下载控制、手动刷新等短暂反馈显示在右下角浮层，不占页面布局、不挤动内容、不拦截点击；只有离线、目录读取失败或跨库重复等需要用户知晓的持续状态才保留顶部提示条；
- 可复用资产只属于对应数据集，在详情页签内显示来源、项目、Run、状态与复用说明；主界面不再设独立的资产浏览页；
- 右上角只保留一个「添加库」按钮（空状态也使用同一按钮），打开模态后在顶部用分段选项切换「新建空库 / 登记已有库」，调用 `omicsds` CLI（确认后入队执行，只初始化/登记，不搬数据）。路径既可手动填写，也可点击「选择文件夹…」调用 DSH 原生目录选择器；模态使用半透明模糊遮罩保留页面上下文。新建空库只核对名称与路径，不询问库角色或默认库；最终确认仍在模态内完成，可返回修改并保留输入，Esc 关闭；确认后对话框立即关闭、不等硬盘，刷新按钮切换为加载动画；创建成功后新库标签自动出现并选中，登记成功后先出现库标签并继续后台扫描，数据集完成后自动显示，失败则提示且保留原状态；
- 插件自动发现 CLI 的顺序：配置/环境变量 `OMICSDS_CLI` → 仓库 `.venv` → PATH 中的 `omicsds`。数据目录注册表默认 `%LOCALAPPDATA%\OmicsDS`（或 `OMICSDS_HOME`）。

## 数据管理 Skill

把 `skills/omics-data-steward/` 复制到 Agent 的 skills 目录（本机为 `~/.agents/skills/omics-data-steward/`），新会话即可在技能目录中看到 `omics-data-steward`。它会指导 Agent 使用 `omicsds` 做本地核查、复用检查、按主题式标题与短文案规范写元数据、统一用英文/拉丁学名记录物种、登记完整的未下载内容与直接下载清单、录入后刷新目录以及给出收尾建议。下载只针对 `downloads.tsv` 已登记直链的组件，联网核对直接地址属于单独的数据核查任务；删除数据集、删除本地内容、恢复回收站、永久清空回收站前都必须先展示预览或条目并经用户明确确认，实际执行时才使用 `--yes`。数据集标题只保留简洁研究主题，不照搬论文标题，也不把 accession、样本数、交付编号或文件清单写进标题；这些细节分别保留在 `study`、`accession`、`summary` 与组件字段中。

## 仓库边界

- 本仓库只包含程序、模板、通用文档和脱敏示例；`audit/`（私有盘点、决策记录）已被 `.gitignore` 排除。
- 不提交真实组学数据、合作项目资料、本机路径、密钥或大文件。
- 用户数据保存在各自的本地库中，由用户自行管理。

## 开发

```powershell
.venv\Scripts\python -m unittest discover -s tests -v
node tests/test_dsh_plugin.mjs
node tests/test_dsh_plugin_workflow.mjs
```

## License

MIT
