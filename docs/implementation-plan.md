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
- 元数据模型：`dataset.yaml`、`components.tsv`、`reference.yaml`、`derived/*/asset.yaml`、`bundle.yaml` / `manifest.tsv`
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
- 单元测试：`tests/test_core.py`（20 项，覆盖库/目录/Excel、旧注册表字段兼容清理、离线重复、迁移、复核门禁/排除、references/legacy、derived 晋升、版本合并、项目收尾只读审计、Windows 深层路径复制与清理、受控元数据编辑与 `data_type`、组件 `local_dir` 读取与 Excel 列、库显示名重命名与跨设备名称同步、CLI 重命名不触发全库扫描且同步缓存名称、编辑延迟索引只更新缓存后再重建 `INDEX.xlsx`、新建/延迟登记只补缓存不扫描、刷新先写注册表后写缓存以避免轮询重扫循环；全部使用合成标识与夹具）；`tests/test_dsh_plugin.mjs` 为 Host 插件回归测试，覆盖具名导出、`webServer` 注入、9 条路由注册/卸载、默认鉴权策略、缓存命中不触发重扫、无变化轮询与修订变化、后台刷新与轻量写路由立即返回、异步失败状态可轮询，以及打开数据集 `files/`、组件 `local_dir` 和拒绝路径穿越
- DSH 插件（`packages/dsh-plugin/`，v0.4.8，compat `^0.4.0-alpha.2`）：Host 通过本地 HTTP 路由桥接 `omicsds`，使用标准具名 `apply` + `inject: ['webServer']` 导出，由 DSH 注入 HTTP 载体后注册路由；Client 使用 DSH 原生主题变量与原生交互风格。DSH `0.4.0-alpha.2` 升级修复：移除会让新 Loader 忽略注入声明的默认对象导出，改用显式硬注入避免在服务就绪前读取 `webServer`，并增加运行时回归测试
  - 性能与状态：GET `/catalog` 直接返回磁盘缓存快照，修订签名只比较 catalog/registry 文件签名与缓存中的在线标记，不访问外置库路径；页面可见时每 2.5 秒轮询 `/catalog/poll`，比较 catalog/registry 的 mtime+size 并异步检查各库 `.omics-library/library.yaml` 是否存在，避免休眠硬盘同步阻塞 Host 事件循环；库插拔、注册变化或外部 CLI 刷新后自动更新列表。Host 维护后台单飞任务队列：轻量写操作（编辑/重命名/创建库/登记库）路由只入队并立即返回 `accepted`，写入任务优先于排队的派生任务，异步执行 CLI 并同步缓存；成功后自动排队索引（编辑）或扫描（登记）。刷新/索引任务同样异步执行，连续索引合并；完整扫描与轻量写入并发时自动补跑刷新避免旧快照回写，自动任务失败后 30 秒退避重试。`/catalog/poll` 返回 `background` 快照，右上角紧凑刷新按钮在任一后台任务进行中时仅显示按钮内加载动画（不显示状态文字、禁用重复触发），空闲显示“刷新”；写入失败时前端重读缓存回滚乐观更新。Client 使用模块级 catalog/修订与视图状态缓存，跨 DSH 槽位卸载恢复库范围、分类、搜索、筛选、排序、当前详情以及未保存的编辑草稿，请求不随切出取消；短暂确认改为不占布局、不拦截点击的右下角浮层
  - 顶部库范围：始终并列显示「所有库」和每个库标签（状态点表示在线/离线，在线仅显示绿点不写“在线”文字，离线额外标注「离线」；数量），点击切换范围；没有主次、默认库或角色
  - 数据集列表：独立列为数据集（标题、来源、紧凑论文引用）、数据类型、物种、可用内容、大小；跨库多库时增加所在库列；日常列表隐藏内部 ID（搜索仍可命中）；物种在列表、筛选与详情统一显示英文/拉丁学名；数据类型优先显式 `data_type`，否则由 Assay 概括，已知类型前缀仅在展示层与标题拆分；工具区两行布局：第一行「全部 / 公共数据 / 私有数据」分类与右侧搜索框，第二行左侧直接内联数据类型/物种下拉筛选、右侧排序，无结果数量、无筛选按钮；新类型保存后自动进入筛选项
  - 详情编辑：仅在线库可编辑，点击「编辑信息」在当前页面内切换为表单而非模态；预填名称、详情当前显示的简短简介（旧数据的自动提炼简介也回填）、数据类型、Assay、物种、标签、完整说明；物种使用英文/拉丁学名原生下拉，可连续追加多个、移除或输入其他名称；数据类型使用原生下拉列出全部已有类型，并可选「输入新类型…」自由输入，其他可选字段可清空；保存前与初始值比较，完全未变化时只退出编辑、不发送请求、不入队、不触发索引；有变化时 POST `/dataset/update` 白名单校验后入队 `edit --defer-index` 并立即返回，前端乐观更新字段并退出表单；后台写 `dataset.yaml` 与缓存后再排队重建该库 `INDEX.xlsx`，失败回滚；其他技术/来源字段只读
  - 本地文件链接：数据继续保存在 `bundles/<bundle_id>/files/`，说明与 `manifest.tsv` 留在外层；在线库详情提供「打开数据文件夹」直达主 bundle 的 `files/`，已下载/部分下载组件提供「打开所在文件夹」按 `local_dir` 直达组件文件目录；POST `/open-folder` 只接受已登记在线库中的数据集与已知组件，解析并校验 `local_dir`、目标真实路径均位于该 bundle 的 `files/` 内后，经可选 DSH `desktopFiles` 服务打开；离线、缺失或环境不支持时返回明确错误。详情操作区与顶部操作区按钮间距统一为 8px
  - 详情档案页：顶部库标签仍可切换；标题/状态/详情页签/正文统一左对齐；概览（优先 `summary_short`；旧长说明自动去括号统计/清单与状态尾注并取概述性短句，完整说明折叠原文保留）、内容（按类型分组；组件名称与短用途按存储内容显示；文件清单/数量/平台等归入范围、补充说明或本地路径，不在展示层临时隐藏；展开详情显示完整用途/范围/备注；优先 `purpose_short` 否则取任务短语）、版本、可复用资产；复制 ID/引用/路径
  - 可复用资产不设独立全域页，仅在所属数据集详情内展示并可反查来源数据集
  - 新建/登记库弹窗：使用 `uiWorkspace.pickDirectory()` 原生文件夹选择器并回填路径，也支持手动填写；半透明模糊遮罩保留上下文；原生表单语义、Esc 关闭；没有角色或默认库选项；新建库在模态内展示名称/路径核对摘要，返回保留输入，确认后提交，不使用浏览器原生 confirm；确认后立即入队并关闭弹窗，右上角刷新按钮显示“创建库中… / 登记库中… / 扫描库中…”；创建成功后自动选中新库，登记成功后先出现库标签并后台扫描，失败提示并保持原状态
- 数据管理 Skill（`skills/omics-data-steward/SKILL.md`）：本地核查、复用检查、主题式数据集标题规范（不照搬论文标题、不堆 accession/统计/交付编号，细节留在长字段）、面向界面的短文案约定（`summary_short` / `purpose_short` 与长字段分层）、组件 `local_dir` 路径约定、物种统一英文/拉丁学名、CLI/Skill 变更后的目录刷新、迁移决策规则、`asset add`、`project audit` 项目收尾建议；同步安装到 Agent 技能目录

- 本轮界面体验：在线库标签的铅笔重命名图标只在悬停标签或键盘聚焦到按钮时显示，选中但未悬停时不常显，不新增顶部按钮；悬停提示只显示「重命名」。点击后在标签原位切换为名称输入框与确认/取消按钮，不弹窗；Enter 确认、Esc 取消，保存中禁用输入，成功后退出编辑并提示。仍只修改注册表、库标记与生成说明中的显示名，不改文件夹/库 ID/路径/数据；确认时 CLI 只写库标记、注册表、README 并同步本地 catalog 缓存中的 libraries/datasets/assets/duplicates 名称，不触发全库扫描或 `INDEX.xlsx` 重建，避免等待数据盘；POST `/library/rename` 转发 CLI 并返回更新后的缓存。目录刷新时仍从库标记同步名称。数据分类组增加可见底色与边框，选中态使用更深的浅灰/深灰底色和清晰边框；筛选/排序内联下拉改成带可见底色、描边和品牌色焦点态的完整控件；插件根节点按主题设置 `color-scheme` 并显式指定所有原生 `option` 的实色底色与文字，修复深色主题下拉白底白字，保证两种主题一致可见；主滚动区使用稳定滚动条槽并限制横向溢出，详情内容页签切换不横向跳动
- 本轮非阻塞化：建立“前端乐观更新 + 后台权威写入 + 缓存就地补丁 + 后台单飞派生任务”模型。信息编辑、重命名、创建库、登记库与手动刷新全部入队立即返回，不等待硬盘；编辑信息/重命名在值完全未变化时只退出编辑，不创建任务、不触发索引重建。前端对编辑字段与库名引用做乐观更新，后台按写入优先顺序持久化，成功后自动排队索引/扫描；失败时重新读取服务端缓存回滚乐观修改并提示。右上角刷新按钮保持紧凑尺寸：空闲显示“刷新”，任一后台任务进行中仅显示按钮内加载动画并禁用重复触发，不显示状态文字；完成/失败由短暂提示反馈，标题下统计行不追加后台状态。索引任务可合并，完整刷新期间发生轻量写入时自动补跑刷新；修正 `refresh_catalog` 写入顺序为先保存注册表再写 `catalog.json`，避免刚完成的刷新因注册表时间更新而立刻被轮询误判为需要重扫；Host 初始读取与修订签名不触碰外置盘，库标记探测异步非阻塞。

### 本机私有验收摘要

真实库的盘点清单、迁移计划、复核决定、元数据补全、数据集编号与版本、文件统计和本机路径/进度只保留在本机私有审计目录与本地库中，**不纳入公开仓库**。公开仓库只保留程序、模板与合成测试夹具。

本机验收已覆盖：dry-run 规划、未解决复核项门禁、按规则排除重复/残留、共享参考与 legacy 归档、自有/合作数据的版本合并、derived 资产晋升工具、项目只读收尾审计，以及最终全库 `verify --hash` 校验；具体私有验收数字仅保存在本地。

### 尚未完成 / 可选后续

- 真实项目收尾与 derived 资产的实际晋升，需用户确认具体候选；当前工具不会自动删除/清理/晋升
- 插件真实拔盘后的离线提示端到端验证；当前插件只读 + 新建/登记库，不做收尾/异常面板
- 发布：完善用户文档、安装说明、版本标签与 Release
