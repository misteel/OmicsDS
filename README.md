<div align="center">

# OmicsDS

**本地优先的组学数据资产管理工具 · Local-first omics data asset manager**

[![GitHub release](https://img.shields.io/github/v/release/misteel/OmicsDS)](https://github.com/misteel/OmicsDS/releases)
[![PyPI version](https://img.shields.io/pypi/v/omicsds)](https://pypi.org/project/omicsds/)
[![npm version](https://img.shields.io/npm/v/omicsds-dsh-plugin)](https://www.npmjs.com/package/omicsds-dsh-plugin)
[![Python](https://img.shields.io/badge/python-3.10%2B-blue)](pyproject.toml)
[![License: GPLv3](https://img.shields.io/badge/license-GPL--3.0--or--later-blue)](LICENSE)

[功能](#功能) · [组成](#组成) · [安装](#安装) · [快速开始](#快速开始) · [文档](#文档) · [开发](#开发)

</div>

---

OmicsDS 面向个人与小型科研团队，把分散在硬盘里的组学数据整理成**可查询、可追溯、可复用**的本地数据资产库。它由三部分组成：在 DeepSeek Harness（DSH）中提供可视化界面的插件、负责数据读写与下载管理的 Python CLI，以及指导 Agent 按统一规范操作数据的 Skill。

> 当前公开版本：CLI/Skill **v1.1.1**（PyPI 正式版，2026-12-31 发布）；DSH 插件正式版 **v1.1.0**（npm `latest`）与公共测试版 **v1.1.1-beta.1**（2026-12-31 已公开发布，npm `beta` 与 GitHub Pre-release）。`1.1.1-beta.1` 测试版重点补上插件与对话之间的新手闭环引导、库完全删除、Skill 录入完整性规则与界面细节调整，配套工具链为 CLI/Skill **1.1.1**；详情见 [1.1.1-beta.1 测试版说明](docs/release-notes-1.1.1-beta.1.md)。此前的 **v1.0.0** 正式版、**v1.1.0** 正式版与 **v1.1.0-beta.1** 公共测试版保留为历史版本，详见 [1.1.0 发行说明](docs/release-notes-1.1.0.md)、[1.0.0 发行说明](docs/release-notes-1.0.0.md) 与 [1.1.0-beta.1 测试版说明](docs/release-notes-1.1.0-beta.1.md)。

下方默认安装命令按 npm `latest` 的正式版 1.1.0 与工具链 1.1.0 编写；如需参与 1.1.1 测试，请将插件固定为 `omicsds-dsh-plugin@1.1.1-beta.1`（测试版会要求并从 PyPI 安装稳定工具链 1.1.1）。普通安装仍只获得 1.1.0。

## 功能

- **DSH 原生界面**：在 DSH 中浏览本地全部库与数据集，支持按库范围、数据类型和物种筛选，分列列表、详情页签与受控的元数据编辑；库标签行最右侧提供「库管理」，可只移除库在插件中的注册，或输入库名称确认后完全删除库目录与全部数据。主页面顶部的常驻提醒（跨库重复数据集、离线库、刷新失败、目录警告）右侧带关闭按钮；关闭状态按提醒内容保存在本机浏览器存储，提醒内容变化后会重新出现。
- **新手闭环引导**：首次安装组件后，以三步带 SVG 插图的新手引导说明「插件建库 → 对话迁移 → 回插件可视化管理」。建好第一个库后生成简短通用的迁移提示词（`/omicsds 我需要你帮我整理并迁移录入一些组学数据集`），可一键复制；空库继续显示同一提示词与复制按钮。对话中完成迁移或录入后，插件自动显示新库与数据集并给出完成提示；已有库用户自动跳过引导，也可从「关于 → 使用教程」或空库页重新查看。
- **本地优先、离线可用**：注册表与目录缓存存放在本机；外置盘离线时仍可查看已缓存的元数据。
- **结构化数据管理**：每个数据集由 `dataset.yaml`、组件清单、bundle 与可复用资产组成，并自动生成 `INDEX.xlsx`。
- **可追溯的内容下载**：支持静态直链清单与运行时批量来源，断点续传、暂停/继续/取消下载、SHA-256 校验；任务在后台独立运行。
- **安全的删除与回收站**：按组件内容根精确删除到库内回收站，可恢复、永久清空或仅删除本地内容；删除前均预览并要求确认。
- **迁移与核验**：`migrate` 按计划执行「复制 → 逐文件校验 → 原子入库」；`verify --hash` 逐文件校验完整性。
- **版本兼容与更新引导**：插件声明 DSH 硬兼容范围与实际测试过的 DSH 版本，未测试但仍在范围内的宿主会收到可关闭的非阻断提示；「关于 → 版本与更新」区分兼容更新与需要先更新 DSH 的版本。CLI 与 Skill 仍在兼容范围内时不要求重装。
- **数据管理 Skill**：指导 Agent 按统一规范做本地数据核查、复用检查、元数据编辑与项目收尾。

## 组成

| 组件 | 位置 | 说明 |
| --- | --- | --- |
| DSH 插件 | `packages/dsh-plugin/`（npm：`omicsds-dsh-plugin`） | 在 DSH 左侧栏提供 OmicsDS 页面、首次门禁、组件安装/修复与更新检查 |
| CLI | `src/omicsds/`（PyPI：`omicsds`） | 数据读写、下载、迁移、删除、索引与校验 |
| Skill | `skills/omicsds/` | 随插件打包并安装到 `~/.agents/skills/omicsds/`，规范 Agent 操作流程 |

CLI 与 Skill 作为同一套工具链成对发布；插件版本独立，通过 `omicsds.toolchain` 声明目标工具版本与兼容范围（1.1.1-beta.1 测试版为 `version: 1.1.1`、`compatible: ^1.1.1`，对应工具链 1.1.1；已发布的 1.1.0 插件为 `version: 1.1.0`、`compatible: ^1.1.0`；历史插件 1.0.0 为 `version: 1.0.0`、`compatible: ^1.0.0`）。

## 安装

### 方式一：在 DSH 中直接安装 npm 包（推荐）

1. 打开 DSH 左侧的 **Plugins**（「我的」页），点击右上角 **添加插件**。
2. 在包名输入框填写 `omicsds-dsh-plugin`（注册表选择官方 npm registry；如需测试或固定版本，可写 `omicsds-dsh-plugin@1.1.1-beta.1`，或使用 `@1.1.0`、`@1.0.0` 等版本号），确认提示并点击安装。
3. 打开左侧栏的 **OmicsDS**。首次使用时会进入欢迎/安装页；`1.1.1-beta.1` 测试版的兼容工具链为 CLI 与 Skill `1.1.1`，点击「安装 CLI 与 Skill 1.1.1」后插件会创建隔离的 Python 环境（默认 `<home>/runtime/cli-venv`，Windows 下 `<home>` 为 `%LOCALAPPDATA%\OmicsDS`），从 PyPI 安装 `omicsds==1.1.1`，并把随插件打包的 Skill 1.1.1 安装到 `~/.agents/skills/omicsds/`。组件安装完成后进入**新手引导**：三页带 SVG 插图的内容分别介绍「迁移录入」「查询整理」「可视化管理」；点击「新建我的第一个库」打开添加库弹窗（也可登记已有库或暂时跳过）。建好或登记第一个库后会进入升级后的「准备就绪」页，提供简短通用的可复制提示词（`/omicsds 我需要你帮我整理并迁移录入一些组学数据集`），随后点击「进入 OmicsDS」进入主界面。已有库的用户会自动跳过新手引导，直接进入主界面。正式版 1.1.0 对应工具链 1.1.0，不包含这些 1.1.1 测试版新增内容。

要求：系统已安装 **Python 3.10+**（仅在需要安装/修复 CLI 时使用）。插件包已内置 Skill，但不包含 Python 或 CLI 依赖。

> **首次门禁**：当 CLI 或 Skill 缺失、或版本不在插件声明的兼容范围内时显示，没有跳过入口；工具完整且兼容后通过一次。同一插件版本周期内欢迎门禁不会重复出现；若之后后台检测到 CLI/Skill 丢失或不兼容，主界面顶部会显示修复提示条与「修复组件」对话框，只安装/修复缺失或不兼容的组件。

插件也发布在 npm：`omicsds-dsh-plugin`（测试版固定版本写 `omicsds-dsh-plugin@1.1.1-beta.1`，正式版可写 `@1.1.0` 等），可由 DSH 插件管理器从 npm 安装。

也可使用命令行安装或更新：

```powershell
dsh plugin --profile web add omicsds-dsh-plugin
```

桌面 profile 可将 `web` 换成 `desktop`；指定版本时写 `omicsds-dsh-plugin@1.1.1-beta.1`（测试版）或 `omicsds-dsh-plugin@1.1.0`（正式版）。

### 方式二：通过插件市场 Discover 安装（可选）

如果希望在插件市场中浏览和搜索，可在 DSH 的 **Plugins → Discover** 点击 **Add index source**，添加 OmicsDS 插件索引：

```text
https://raw.githubusercontent.com/misteel/OmicsDS/main/index.json
```

随后在列表中选择 **OmicsDS** 并点击 **Install**。插件市场索引只是浏览与发现入口，不是安装所必需的；直接使用上面的「添加插件」方式即可安装 npm 包。

### 方式三：手动安装 CLI 与 Skill

```powershell
# 安装 CLI（Python 3.10+）
python -m pip install "omicsds==1.1.1"
omicsds --version

# 获取 Skill 与仓库文档
git clone https://github.com/misteel/OmicsDS.git
```

Skill 通常由 DSH 插件在欢迎门禁或「修复组件」中自动写入；如需手动安装，可将仓库中的 `skills/omicsds/` 复制到 `~/.agents/skills/omicsds/`（或用 `config.skillDir` / `OMICSDS_SKILL_DIR` 指定位置）。安装后在新会话中输入 `/omicsds` 即可调用。

## 快速开始

### 新手推荐路径（从安装到可视化管理）

1. 安装插件并打开一次 **OmicsDS**，按首次门禁安装兼容工具链（`1.1.1-beta.1` 测试版对应 CLI 与 Skill 1.1.1）。
2. 在新手引导中点击「新建我的第一个库」（或「登记已有库」），填写并确认库的**绝对路径**与**显示名称**。已有库的用户可跳过引导直接进入主界面，或从「关于 → 使用教程」重新查看新手引导。
3. 在「准备就绪」页复制通用提示词（`/omicsds 我需要你帮我整理并迁移录入一些组学数据集`），到 DSH 新开一个对话粘贴发送；也可以先点「进入 OmicsDS」，在空库页复制同一段提示词。Agent 会先运行 `omicsds library status --json` 核对库，并**提示已有库、请求你明确确认目标库**（即使只有一个候选库、或提示词未指定库也要确认）；未确认前不会开始迁移或录入。
4. 告诉 Agent 旧数据的位置。Agent 会先盘点并给出迁移计划，经你确认后按 `omicsds` Skill 规范调用 CLI 完成迁移或录入，最后执行 `omicsds refresh --json`。录入或迁移前，Agent 还会回官方来源查全作者提供的文件与组件：本地已录入的组件与未下载的其他组件（含原始 reads）都会登记到数据集，未下载组件保留来源与获取方式，不会只登记本地目录里的文件。
5. 回到 OmicsDS 插件，新库与数据集会自动显示（无需手动点「刷新」）；随后在插件中浏览、筛选、查看详情/内容/版本、编辑信息、下载或管理回收站。

> 进阶：熟悉后也可以直接在对话里让 Agent 新建或登记库；Agent 会先请你确认绝对路径与显示名称，未确认前不会创建目录或写入库标记。

### 使用 DSH 插件

打开左侧栏「OmicsDS」后：

- 通过顶部标签切换「所有库」或单个库；用「全部 / 公共数据 / 私有数据」、数据类型与物种筛选数据集；
- 点击数据集进入详情，查看概览、内容、版本与可复用资产；点击「编辑信息」可修改名称、数据类型、Assay、物种、标签与简介；
- 在「内容」页签下载未下载的组件、暂停/继续/取消下载，或删除本地内容；
- 点击「添加库」新建空库或登记已有库；点击库标签行最右侧的「库管理」可查看已登记的库：默认选项「仅删除注册（保留数据）」只移除注册、不删除库目录、数据或索引；也可选择「完全删除库」，输入库名称确认后永久删除库目录及其中全部内容（数据、资产、回收站、索引与库标记，不进回收站、不可恢复）；在「回收站」恢复条目或清空回收站；
- 在「关于」页面点击 `Version x.x.x` 打开「版本与更新」，查看当前 DSH、插件、CLI 与 Skill 状态并检查更新；右侧的 `许可` 按钮打开「版本与许可」。

### 常用 CLI 命令

```powershell
# 新建 / 查看 / 登记库
omicsds library create --path X:\OmicsStore --name "组学数据仓库"
omicsds library status
omicsds library register --path X:\ExistingLibrary
omicsds library unregister --id <库 ID> --json   # 仅移除本机注册，不删除库内容
omicsds library delete --id <库 ID> --confirm-name "<库显示名称>" --dry-run   # 预览完全删除
omicsds library delete --id <库 ID> --confirm-name "<库显示名称>" --yes       # 永久删除库目录、全部数据与注册

# 检索与查看数据集
omicsds search 关键词
omicsds show GSE12345

# 刷新、核验、下载与删除预览
omicsds refresh
omicsds verify --hash
omicsds download <dataset_id> --library X:\OmicsStore --component <component_id>
omicsds delete content <dataset_id> --library X:\OmicsStore --component <component_id> --dry-run
omicsds delete dataset <dataset_id> --library X:\OmicsStore --dry-run

# 录入已有文件为组件（先预览再执行）
omicsds ingest <dataset_id> --library X:\OmicsStore --component <component_id> --source <文件或目录> --dry-run
omicsds ingest <dataset_id> --library X:\OmicsStore --component <component_id> --source <文件或目录>
```

## 版本与兼容

当前公开版本：CLI `1.1.1`（PyPI 正式版）· Skill `1.1.1` · DSH 插件 `1.1.0`（npm `latest` 正式版）；公共测试版（已发布）：DSH 插件 `1.1.1-beta.1`（npm `beta` 与 GitHub Pre-release），配套工具链 CLI/Skill `1.1.1`；历史版本：DSH 插件 `1.0.0`（正式）、`1.1.0-beta.1`（公共测试版，历史归档）。

> 插件 `1.1.0` 与工具链 `1.1.0` 已于 2026-12-30 正式发布。`1.1.1-beta.1` 测试版已于 2026-12-31 发布到 npm `beta` 与 GitHub Pre-release，工具链 `1.1.1` 已发布到 PyPI 正式版；变更、验证与升级说明见 [1.1.1-beta.1 测试版说明](docs/release-notes-1.1.1-beta.1.md)。测试版不写入正式 `release.json` 与 `index.json`，也不更新 npm `latest`。`1.1.0-beta.1` 保留为历史归档，npm `beta` 测试入口当前为 `1.1.1-beta.1`。

### 组成与更新权属

- CLI 与 Skill 作为**同一套工具链**以相同版本号成对发布；插件拥有独立版本号。
- 插件清单声明目标工具版本与兼容的 SemVer 范围；`release.json` 中的每个发布版本携带相同的 `toolchain` 约定。
- 只更新插件时，只要现有 CLI/Skill 仍在兼容范围内就自动通过，不会要求重装；只有缺失或不在兼容范围内时才进行安装/修复。
- 安装/修复只处理缺失或不兼容的组件；兼容的 CLI/Skill 保留原样。
- 插件自身的安装与更新由 DSH 插件管理器完成；本插件不会替换自己的运行文件，只负责 CLI 与 Skill 的安装/修复。

### DSH 兼容矩阵

| 插件版本 | DSH 硬兼容范围（`engines.dsh`） | 已测试 DSH（`omicsds.dsh.tested`） | 说明 |
| --- | --- | --- | --- |
| 1.1.1-beta.1（当前公共测试版，npm `beta`） | `>=0.3.0-rc.3 <1.0.0-0` 或 `^0.4.0-alpha.2` 或 `^0.4.1-alpha.1` | `0.3.0-rc.5`、`0.4.0-rc.1`、`0.4.1-alpha.1` | 已发布到 npm `beta` 与 GitHub Pre-release；新增带 SVG 插图的新手引导、准备就绪交接页、空库提示词与完成提示、库完全删除、Skill 的托管 CLI 发现/已有库确认/录入完整性规则与 refresh 收尾规则；验证状态见 1.1.1-beta.1 测试版说明 |
| 1.1.0（当前公开，npm `latest` 正式版） | `>=0.3.0-rc.3 <1.0.0-0` 或 `^0.4.0-alpha.2` 或 `^0.4.1-alpha.1` | `0.3.0-rc.5`、`0.4.0-rc.1`、`0.4.1-alpha.1` | 已发布的 npm `latest`/索引记录；完成 0.4.0 真实界面走查、0.4.1-alpha.1 隔离验证与主 DSH Desktop 公共更新/真实库只读走查 |
| 1.0.0（历史正式版） | `^0.3.0-rc.3` 或 `^0.4.0-alpha.2` | `0.4.0-rc.1`（完整）、`0.3.0-rc.5`（轻量） | 保留在正式清单与索引中；可从 npm 固定版本安装或作为回退 |
| 1.1.0-beta.1（历史公共测试版） | `>=0.3.0-rc.3 <1.0.0-0` 或 `^0.4.0-alpha.2` 或 `^0.4.1-alpha.1` | `0.3.0-rc.5`、`0.4.0-rc.1`、`0.4.1-alpha.1` | 已被 1.1.0 正式版取代；保留为 npm `beta` / `release-beta.json` 历史归档 |

- **硬门禁（由 DSH 执行）**：DSH 按 `engines.dsh` 检查插件安装、更新与加载；不同 DSH 版本的实际执行可能不同（隔离 DSH `0.4.1-alpha.1` web profile 与升级后的主 DSH Desktop 均仍加载已安装的 1.0.0，隔离环境也允许显式重装 1.0.0）。插件只声明真实兼容范围，不用虚假范围绕过检查，也不假定在不受支持的宿主中正常运行。
- **非阻断软提示**：当前 DSH 在范围内但不在 `tested` 列表时，欢迎页、主界面与「关于 → 版本与更新」会提示“不保证全部功能正常”。主界面提示可关闭，关闭记录按（插件版本, DSH 版本）保存；DSH 或插件更新后会重新提示。提示同时说明：插件只是数据库的可视化外壳，不影响 CLI、Skill 和本地数据库的运行。
- **关于页更新**：Host 请求 `release.json` 并区分“兼容当前 DSH 的更新”（引导到 DSH 更新）与“最新版需要先更新 DSH”（只引导更新 DSH，不绕过版本检查）；两者同时存在时会同时说明。最终是否可安装以 DSH 的检查与插件管理器为准。
- **旧 DSH 获取兼容版本**：在 DSH 的 Discover 添加 `https://raw.githubusercontent.com/misteel/OmicsDS/main/index.json` 后，DSH 会按各版本 `engines.dsh` 选择最高兼容当前 DSH 的稳定版。正式发版时需要在 `index.json` 保留全部历史正式版本。该索引托管在本仓库，不需要被第三方插件市场收录。
- **通过「添加插件」输入裸包名**不会自动回退旧版本；如果最新正式版不接受当前 DSH，可更新 DSH，或通过 Discover / 按上表手动安装兼容版本。
- **版本号规则**：错误修复、性能优化等走修订号 `z`；少量功能更新或少量破坏性更新走次版本号 `y`；大规模、结构性更新走主版本号 `x`。少量破坏性更新即使使用 `y`，也必须提供更新说明、用户确认与迁移引导。

完整的策略、状态语义、破坏性数据迁移规则与未决事项见 [版本、兼容性与发布策略](docs/versioning-discussion.md)；正式版与测试版通道、发布顺序与检查清单见 [发布通道](docs/release-channels.md)。测试版不进入 `latest`、正式 `release.json` 或正式 `index.json`；`1.1.0-beta.1` 保留为历史归档，`1.1.1-beta.1` 测试入口为 `release-beta.json`、npm `beta` 与 GitHub Pre-release。

## 数据安全

- 数据始终位于用户自己的本地库中，OmicsDS 不上传数据、不包含遥测。
- 删除数据集、删除本地内容、恢复或清空回收站前都会显示预览或要求明确确认；永久清空回收站需使用 `--yes`。
- 写操作使用后台队列、文件锁与缓存/索引的原子更新，失败时回滚并提示；下载支持续传与校验。
- 删除库在插件中的注册只修改本机 `registry.yaml` 与目录缓存，不修改库目录、标记文件、索引或数据；之后仍可重新登记。
- 完全删除库会永久删除库目录及其中全部内容（数据集与数据文件、资产、回收站、`INDEX.xlsx`、README、`.omics-library` 标记），同时移除注册与目录缓存，不进回收站且不可恢复；CLI 要求用 `--confirm-name` 精确匹配库显示名称并加 `--yes`，会拒绝根目录、符号链接/目录联接、与其他已登记库重叠、包含用户主目录/当前工作目录/OmicsDS 状态目录的路径，以及存在未完成下载任务或库离线/标记不一致的库；插件中同样需要输入库名称确认。需要保留数据时请选「仅删除注册」。
- 请勿对同一个库并行运行多个写操作，也不要让多个 Agent 同时写同一个库。

## 文档

- [1.0.0 发行说明](docs/release-notes-1.0.0.md)：功能、安装、升级、回滚与已知限制
- [1.1.1-beta.1 测试版说明](docs/release-notes-1.1.1-beta.1.md)：公共测试通道、新手闭环引导、Skill 规则、完全删除库、验证与升级说明
- [1.1.0 发行说明](docs/release-notes-1.1.0.md)：正式版变更、公开更新验证、升级/回退与已知限制
- [1.1.0-beta.1 测试版说明](docs/release-notes-1.1.0-beta.1.md)：公共测试通道、变更、升级与验证说明
- [DSH 插件概述](packages/dsh-plugin/docs/DETAIL.md)：功能、首次使用、版本与更新、数据与隐私
- [关于页与版本更新设计](docs/superpowers/specs/2026-12-28-omicsds-about-page-design.md)
- [发布准备计划](docs/release-readiness-plan.md) · [实施记录](docs/implementation-plan.md)
- [版本、兼容性与发布策略](docs/versioning-discussion.md) · [正式版与测试版发布通道](docs/release-channels.md) · [候选功能记录](docs/candidate-features.md)
- [正式更新清单](release.json) · [测试版更新清单](release-beta.json) · [DSH 插件索引](index.json)

## 开发

```powershell
python -m venv .venv
.venv\Scripts\python.exe -m pip install -e .
.venv\Scripts\python.exe -m unittest discover -s tests -v
```

Node 测试位于 `tests/test_*.mjs`，可逐个运行，例如：

```powershell
node tests/test_client_ui_contract.mjs
node tests/test_dsh_plugin_components.mjs
node tests/test_dsh_plugin.mjs
```

开发插件时，可在 DSH 的 Plugins 页面安装本地 `packages/dsh-plugin/` 目录，或由 Agent 通过 `plugin_manager install_bundle` 安装该目录。环境变量（`OMICSDS_HOME`、`OMICSDS_CLI`、`OMICSDS_PYTHON`、`OMICSDS_SKILL_DIR`、`OMICSDS_RELEASE_URL` 等）与内部实现细节见插件 [DETAIL](packages/dsh-plugin/docs/DETAIL.md)。

构建发布物：

```powershell
.venv\Scripts\python.exe -m build
.venv\Scripts\python.exe -m twine check dist\*
cd packages\dsh-plugin
npm.cmd pack
```

## 贡献与反馈

- 问题反馈与功能建议：[GitHub Issues](https://github.com/misteel/OmicsDS/issues)
- 提交问题时请勿包含真实库路径、数据内容、访问令牌或其他敏感信息。

## 许可证

[GPL-3.0-or-later](LICENSE) © 2026 misteel.

Copyright (C) 2026 misteel. This program is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version. See [LICENSE](LICENSE) for the full license text.

---

声明：本项目 `misteel/OmicsDS` 与 GitHub 上的同名仓库 [`nalinigans/OmicsDS`](https://github.com/nalinigans/OmicsDS) **没有任何关联、共同作者或代码继承关系**。虽然有相似的目标，但后者的技术实现、构建方式均与本项目不同；本项目是独立的本地组学数据资产管理工具（DSH 插件 + Python CLI + Agent Skill）。这是一个令人惊讶的巧合，但请注意区分。

## 收录声明

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。
