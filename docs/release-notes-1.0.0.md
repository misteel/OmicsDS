# OmicsDS 1.0.0 发行说明

- 版本：`omicsds 1.0.0`（CLI / Python）、`omicsds-dsh-plugin 1.0.0`（DSH 插件）与 `omicsds` Skill `1.0.0`（仓库与插件内置副本）
- 状态：**发布候选（Release Candidate，2026-12-29）**。最终 Git 标签、GitHub Release、npm/PyPI 发布与插件索引分发由维护者确认后执行。
- 许可证：GPL-3.0-or-later
- 环境要求：Python `>=3.10`；DSH `^0.3.0-rc.3 || ^0.4.0-alpha.2`
- 版本策略：此前开发版 CLI `0.2.11` 与插件 `0.5.15` 的版本号自 1.0.0 起统一为 `1.0.0`；自 2026-12-29 兼容范围修订起，CLI 与 Skill 作为同一套工具链以工具版本号成对发布（当前 `1.0.0`），DSH 插件拥有独立版本号，并通过 `package.json.omicsds.toolchain = { version, compatible }` 声明目标工具版本与兼容范围（当前 `1.0.0` / `^1.0.0`）；只更新插件时可保持工具链不变，现有工具仍在兼容范围内时不要求重装，只有插件需要新工具链时才同步发布新的 CLI 与 Skill 并提升 `toolchain.version`/`compatible`。

## 本版内容

OmicsDS 是面向个人与小型团队的本地组学数据资产管理工具：区分来源数据、稳定可复用的早期产物与项目下游结果，提供可独立运行的 CLI、自动生成的 `INDEX.xlsx`、DSH 插件与数据管理 Skill。

- **CLI 与库管理**：多库注册表、新建/登记/重命名库、`search` / `show`、`refresh` / `verify`、迁移计划与执行、可复用资产晋升、下载与内容删除、回收站恢复/永久清空，以及 `dataset.yaml`、`components.tsv`、`downloads.tsv`、`component_files.tsv`、`manifest.tsv` 等一致化写入与索引重建。
- **数据安全与恢复**：跨进程状态锁与库锁、提交前并发编辑合并保护、Windows junction 非递归删除、下载/ingest 提交临界保护、下载停止与暂存清理、写任务持久化与待处理操作确认、下载完成后的目录刷新补偿、重定向逐跳限制、内容大小口径统一等。
- **DSH 插件**：原生风格的数据集列表、详情、编辑、下载/暂停/继续/取消、回收站、添加库与库重命名；下载目录面板、批量下载确认、焦点陷阱与键盘页签；「关于」弹窗与「版本与许可」「版本与更新」「产品介绍 / 使用教程」「隐私声明」「问题反馈」等子页；「联系开发者」与反馈双出口（GitHub Issue / 本机邮件客户端）。
- **首次使用门禁、兼容范围与一键安装**：插件在 `package.json` 的 `omicsds.toolchain` 声明工具链契约：`version` 为安装/修复使用的目标工具版本（当前 `1.0.0`），`compatible` 为兼容 SemVer 范围（当前 `^1.0.0`，即 `>=1.0.0 <2.0.0`）。门禁只有一个判断点——CLI 与 Skill 是否完整且版本在兼容范围内（Host 计算 `ready`）；插件版本可独立更新，只更新插件时只要工具仍在兼容范围内就自动通过，不再强迫用户重装未改动的 CLI/Skill。每个插件版本在没有该版本通过记录时执行一次校验：状态尚未返回只显示中性的「正在检查本机组件状态…」；工具完整且兼容则直接通过，否则只显示欢迎/安装页，不进入主界面；页面不提供「跳过」「稍后再说」或关闭入口，Esc 也不关闭，并列出插件、CLI、Skill 三部分介绍、Python/CLI/Skill/DSH 状态与兼容范围；CLI/Skill 行显示「在兼容范围内」或「不兼容（需要 <range>）」。通过后把当前插件版本记入模块内存与 `localStorage` 的 `omicsds.gatePassedVersion`——**该插件版本周期内欢迎门禁不再出现**（切回面板、重载页面/插件、重启 DSH 均不再拦截；版本与更新页仍显示实际状态）；只有插件更新到新版本才再次校验一次，若新插件的兼容范围仍接受现有工具则自动通过并记录新版本。**同版本周期内组件异常提示与修复**：后台每 30 秒静默检查一次（页面恢复可见时立即检查，隐藏时跳过）；发现 CLI/Skill 缺失或不在兼容范围内时，不重新弹欢迎门禁，而是在主界面顶部显示「OmicsDS 组件需要修复」提示条与「修复组件」按钮；点击打开修复对话框，列出 Python/CLI/Skill 状态、兼容范围、目标工具版本、进度与错误，运行中不可关闭，自定义 CLI 不兼容或缺少 Python 3.10+ 时禁用并说明原因；修复只安装/修复缺失或不兼容的组件，兼容组件保留原样，成功后对话框自动关闭并提示「OmicsDS 组件已恢复兼容」，后台复查恢复兼容时提示条自动消失。用户点击「安装 CLI 与 Skill <工具目标版本>」（或仅缺一项时的对应按钮）后，Host 单飞安装：检查内置 Skill 版本等于 `toolchain.version`、查找 Python 3.10+、在 `<home>/runtime/cli-venv` 创建隔离 venv 并安装 `omicsds==<toolchain.version>`（支持 `config.cliWheel`/`OMICSDS_CLI_WHEEL` 本地 wheel 与 `config.pipIndexUrl`/`OMICSDS_PIP_INDEX_URL` 镜像），需要安装 Skill 时备份旧 Skill 后原地覆盖 `~/.agents/skills/omicsds/` 中的同名文件并清理旧目录多出的条目（不先删除技能目录，避免 Windows 上目录被占用时重建报 EPERM），最后校验新装 CLI 与 Skill 版本等于目标工具版本且落在兼容范围内；已在兼容范围内的 CLI 保留原路径不重装，已在兼容范围内的 Skill 不备份、不覆盖。显式自定义 CLI 不在兼容范围内时拒绝自动替换并提示更新到兼容范围或移除自定义配置；可编辑或 PATH 中的 CLI 不在兼容范围内时会创建并使用托管 CLI，但保留原安装；缺少 Python 3.10+ 时按钮禁用或安装失败并给出明确错误；失败时门禁/修复对话框保持、旧 Skill 保留，可重试。
- **版本与更新检查**：点击关于页版本按钮不再显示占位提示，而是打开「版本与更新」子页并重新读取组件状态与 `release.json`；发现兼容当前 DSH 的新版本时，版本按钮前显示向上箭头并强调，关于按钮上显示更新标记。`release.json` 位于仓库根目录（`schema: omicsds-release/v1`），每项含 `version`、`engines.dsh`、`toolchain`（`version` 与 `compatible`）与 `python`；Host 校验 `toolchain` 结构并回传 `latest.toolchain`，按运行中的 DSH 版本与 SemVer 规则筛选兼容 release（`^0.3.0-rc.3` 不接受 `0.4.0-rc.1`，`^0.4.0-alpha.2` 不接受 `0.4.1-rc.1` 等），取最高兼容版本。更新请求仅由 Host 发起，默认 HTTPS、8 秒超时（可配置）、校验响应大小/JSON/版本/engines/toolchain 与重定向最终地址；仓库未公开或清单不可达时只显示检查失败提示，不影响本地功能。插件本身不在运行时替换自己：发现新版本后引导用户前往 DSH 的 Plugins → Installed（npm 安装副本会在打开列表时检查 registry 更新）或 Discover 插件市场更新；插件升级后首次打开只重新校验一次：现有 CLI/Skill 仍在兼容范围内则自动通过，只有缺失或不兼容时才进入门禁并按新工具链目标安装/修复。版本与更新子页显示 CLI / Skill 兼容范围与目标工具版本、各组件「在兼容范围内 / 不兼容（需要 range）」，发现更新时说明仅当工具缺失或不在新插件兼容范围内才需安装/修复；当前已是最新但未就绪时如实说明缺失或不兼容并引导返回主界面点击「修复组件」。
- **面板切换不闪烁门禁、保留位置与状态**：组件状态、安装任务与更新检查结果缓存在客户端模块级，门禁通过记录按插件版本持久化；同一插件版本周期内从其他 DSH 面板切回 OmicsDS 时直接显示原主界面并在后台静默刷新组件状态，不再闪现欢迎页或更新标记，也不会因后台检测波动重新弹出；同版本周期内后台检测到 CLI/Skill 缺失或不再兼容时，改在主界面顶部显示「OmicsDS 组件需要修复」提示条与「修复组件」对话框（不重新弹欢迎门禁），修复成功后自动关闭并提示已恢复兼容；只有插件更新到新版本时才重新校验一次。修正列表滚动恢复等待门禁放行与主滚动容器挂载后再执行；新增详情/编辑视图滚动位置记录，并把数据集详情当前页签（概览/内容/版本/可复用资产）纳入视图状态，切出再切回后保留原滚动位置、所选数据集与详情页签；切换到其他数据集或返回列表时页签重置为概览。
- **关于页彩蛋与「致用户」子页**：主页「关于」按钮缩为 21×21px（原 28px 的 3/4），正上方戴直立红白圣诞帽（仅首次点击圆角矩形彩蛋按钮前显示，点击后隐藏并持久记录）；关于页底部圣诞雪橇彩蛋按钮打开全窗口圣诞冬夜主题的「致用户」页，致谢词头尾相接无缝循环，并含「去 GitHub 给我 Star」与「打赏开发者」两个入口。
- **赞赏支持子页**：平台切换居中排列「支付宝 / 微信」，默认支付宝；微信直接展示赞赏码，支付宝二维码水平居中，左侧绝对定位避让 ¥1、¥5、¥10、¥20 定额按钮与「其他金额」按钮（不提供自定义金额输入与骰子随机）；未选择/「其他金额」展示通用收款码并显示“赞赏支持 OmicsDS”，定额展示对应固定金额码并只显示“¥X”；6 张二维码均为本地内嵌 data URL，不联网加载。
- **下雪彩蛋**：「致用户」页「返回关于」右侧的开关（默认关闭）开启并回到插件页后，插件区域内飘雪并随时间在按钮、标签页、搜索框、筛选器、标题/文字行等独立元素顶边缓慢积雪；所有卡片类容器（详情/编辑大卡片、数据集列表、空态、提示条、下载/菜单弹层）只在最外顶边积雪，内部不积雪；下载目录与下拉菜单浮层盖住雪景。开关状态与累积下雪时长写入 `localStorage`，切出插件页再切回或重新加载后仍保持下雪与原有积雪；关闭开关立即清除；`prefers-reduced-motion` 下停用。滚动致谢文案含下雪彩蛋介绍。
- **数据管理 Skill**：本地数据核查、复用检查、元数据与并发写约束、收尾建议；frontmatter 声明 `version: 1.0.0`，等于工具链版本（CLI 与 Skill 保持同步发布）；DSH 插件版本独立并声明兼容范围。仓库 `skills/omicsds/`、插件包内置的 `packages/dsh-plugin/skill/omicsds/` 与本机安装副本保持一致；普通用户经欢迎门禁或主界面「修复组件」自动安装/修复，无需手工复制。

## 验证基线（2026-12-29）

- Python 3.12.14：`python -m unittest discover -s tests` 全量 **167 项通过**。
- Node 24.13.1：`tests/test_*.mjs` 共 **12 个测试文件全部通过**（插件 Host/Client、安全、队列、写恢复、下载刷新、文件策略、License/Skill 契约、客户端 UI 契约，以及新增的组件状态/更新检查/托管安装与升级测试）。
- 静态与发布前检查：`node --check packages/dsh-plugin/client.js`、`node --check packages/dsh-plugin/index.js`、`git diff --check` 通过；当前跟踪树隐私扫描无真实后端口令/本机路径命中；`npm pack --dry-run` 结构检查通过（12 个文件，含 README、`skill/omicsds/SKILL.md` 与 `LICENSE`）；Skill 仓库与插件内置副本哈希一致，`release.json`、`pyproject.toml`、`src/omicsds/__init__.py`、仓库与内置 Skill 的工具链版本均为 `1.0.0`；插件 `package.json.version` 为 `1.0.0`，`release.json` 当前条目的 `toolchain` 与清单一致。
- 新增测试覆盖：本地 HTTP 清单的 `engines.dsh` 兼容筛选（含预发布版本元组与 `^`/`~` 上界规则）、HTTP 错误/无效 JSON/无效 engines/超时/非本机 HTTP 与缺失 DSH 版本、显式自定义与可编辑 CLI 保护、Python 缺失错误、仅补装 Skill、无 CLI 时隔离 venv 全新安装（合成 wheel）与 0.9.0→1.0.0 托管 CLI 升级及旧 Skill 备份；界面门禁与版本面板通过静态契约和渲染断言检查。2026-12-29 兼容范围修订后新增：兼容但版本不同（Skill 1.0.5 在 `^1.0.0` 内被接受且修复不重装/不备份）、仅更新插件（1.1.0/toolchain 1.0.0 现有工具仍 ready 且无需重装）、插件≠工具版本时安装目标 1.0.0、工具链升到 `^2.0.0` 后旧工具不兼容、缺少 toolchain 的旧清单严格回退精确匹配、修复对话框渲染/禁用/进度/错误/自定义阻塞/Python 缺失/全部兼容与 30 秒后台检测静态断言。
- 关于页/致谢页/下雪彩蛋已通过契约测试与系统级即时截图走查；历史完整审计证据（数据安全、协助测试、DSH 兼容性、可访问性等）保存在维护者本地 `audit/release/1.0.0/`，不随公开仓库分发。
- 实机走查（2026-12-29，Windows 11 + DSH `0.4.0-rc.1`，真实本地库全程只读；当时门禁按严格同版本校验，随后按维护者要求改为兼容范围模型，见下文复测）：首次打开插件显示不可跳过的欢迎门禁（检测到 Python 3.14.5、版本一致的可编辑 CLI 1.0.0、缺少版本的旧 Skill）；点击「安装 Skill 1.0.0」后真实写入 `version: 1.0.0` 的 Skill 并自动进入主界面；「关于 → Version 1.0.0 → 版本与更新」子页正常显示插件/DSH/CLI/Skill 状态与「重新检查更新」。默认 GitHub raw `release.json` 因仓库尚未公开返回 HTTP 404，子页如实显示「检查更新失败：无法获取发布清单：HTTP 404」。实机过程中发现并修复：Windows 上先删除技能目录再立即重建会被仍持有旧目录句柄的进程阻塞（`EPERM: operation not permitted, mkdir`），且回滚同样失败；安装器改为**备份后原地覆盖同名文件并清理旧目录多出的条目**，不再删除技能目录，门禁/更新自动测试与真实界面安装复测均通过，旧 Skill 已保留在 `<home>/runtime/backups/`。

- 面板切换复测（2026-12-29）：将数据集列表滚动到中部后切到 DSH「插件」面板再切回 OmicsDS，列表仍停在原来的数据集行；打开数据集详情并切到「内容」页签后切出再切回，仍是同一数据集、仍是「内容」页签；切回过程不再显示欢迎门禁。自动化在 `test_client_ui_contract.mjs` 增加模块缓存、滚动恢复时机、详情/编辑滚动与详情页签保持的契约断言。

- 版本周期门禁复测（2026-12-29）：门禁通过后记录 `omicsds.gatePassedVersion=1.0.0`；临时将本机 Skill 的 `SKILL.md` 改名隐藏并重载插件后，打开 OmicsDS 仍直接进入主界面，没有重新弹出欢迎门禁；随后恢复 `SKILL.md` 并重载，界面与 Skill 均正常。自动化在 `test_client_ui_contract.mjs` 增加 `gateAllowsMain` 判定矩阵（未确认+不完整→拦截、完整对齐→通过、同版本已确认+不完整→仍放行、新版本+不完整→重新校验、无当前版本→不信任旧记录）与 `omicsds.gatePassedVersion` 存取/不可用降级测试。
- 兼容范围与组件异常修复复测（2026-12-29）：在已通过门禁的 1.0.0 插件上临时将本机 Skill 的 `SKILL.md` 改名隐藏并重载插件，打开 OmicsDS 仍直接进入主界面（不重弹欢迎门禁），顶部出现「OmicsDS 组件需要修复」提示条，说明 Skill 缺失或不在兼容范围内、当前插件 v1.0.0 需要 CLI 与 Skill 位于兼容范围 `^1.0.0` 内（目标工具版本 v1.0.0）；点击「修复组件」打开修复对话框，显示 Python 3.14.5、OmicsDS CLI v1.0.0「在兼容范围内 · 自动更新已跳过（开发/自定义安装）」、Skill「未安装」，主按钮为「安装/修复 Skill 1.0.0」；点击后对话框自动关闭，右下角提示「OmicsDS 组件已恢复兼容」，提示条消失，Skill 恢复为 `version: 1.0.0` 且与内置副本 SHA-256 一致。随后在插件保持打开、不重载的情况下再次隐藏 `SKILL.md`，约 30 秒内提示条自动出现；恢复 `SKILL.md` 后约 30 秒内提示条自动消失，证明同版本周期内后台检测与修复引导生效。自动化新增前述兼容/修复场景与 UI 契约断言；Node 全量 12/12 套件、Python 167 项测试全部通过。
- 公开发布与公开链路复核（2026-12-30）：GitHub 仓库经历史清理（`F:\OmicsStore` 替换为通用路径 `X:\OmicsStore`、提交邮箱改为 GitHub noreply）后设为公开，`main` 为 `31cd643`；已创建 `v1.0.0` 标签与 GitHub Release（附 wheel/sdist）。npm `omicsds-dsh-plugin@1.0.0`（发布时间 2026-12-29T16:33:18.701Z）与 PyPI `omicsds 1.0.0` 已公开发布；PyPI 两个产物的 SHA-256 与本地 `dist/` 一致（whl `8c6e7f8ef968bc852c680664d0ba9b80a6da41be1daea9e0659a7a329cbb72a1`、tar.gz `19dba01494ba14e6c1ce4c500ea61f94760223e57be214f1593ffbd21016b9ab`）。验证：从官方 PyPI 在全新 venv 中安装 `omicsds==1.0.0` 成功并输出 `omicsds 1.0.0`；从官方 npm registry 安装 `omicsds-dsh-plugin@1.0.0` 成功，包内包含 README、Skill、LICENSE 等，内置 Skill 与仓库副本 SHA-256 一致；`index.json` 通过 DSH 市场索引校验器解析；`release.json` 与 `index.json` 经 GitHub raw 公开可访问。

## 安装

### 普通用户（v1.0.0 公开发布）

1. 在 DSH 中安装 OmicsDS 插件：打开左侧 **Plugins**（「我的」页）→ 右上角 **添加插件** → 输入 `omicsds-dsh-plugin@1.0.0`（注册表选择官方 npm registry）→ 确认并安装。也可以在 **Plugins → Discover** 点击 **Add index source**，添加 `https://raw.githubusercontent.com/misteel/OmicsDS/main/index.json` 后选择 OmicsDS 并点击 **Install**（可选方式；市场索引仅用于浏览与发现，不是安装所必需的）。
2. 打开左侧栏「OmicsDS」。若本机 CLI 或 Skill 缺失、或版本不在插件声明的兼容范围内，会先进入不可跳过的欢迎门禁；页面显示 Python/CLI/Skill/DSH 状态与兼容范围。
3. 系统需已安装 **Python 3.10+**（仅当需要安装/修复 CLI 时需要）。点击「安装 CLI 与 Skill <目标工具版本>」（当前 `1.0.0`），插件会创建 `<home>/runtime/cli-venv` 隔离环境、从 PyPI 安装 `omicsds==<目标工具版本>`（或配置的 wheel/镜像源），并写入随包内置的 Skill；等待显示完成并自动进入主界面。
4. 新开一个 DSH 会话后，Agent 即可使用 `omicsds` Skill。插件后续有新版本时，按「版本与更新」提示在 DSH 的 Plugins → Installed 或 Discover 中更新插件；若新插件仍兼容现有 CLI/Skill 则无需重装，再次打开自动通过；只有版本不兼容或缺失时才进入门禁或显示「修复组件」引导。

> 公开发布（2026-12-30）：PyPI `omicsds 1.0.0`（https://pypi.org/project/omicsds/1.0.0/ ）、npm `omicsds-dsh-plugin@1.0.0`（https://www.npmjs.com/package/omicsds-dsh-plugin/v/1.0.0 ）、GitHub Release `v1.0.0` 与 DSH 插件索引 `index.json`、更新清单 `release.json` 均已公开。发布后已从公开 PyPI 在全新 venv 中安装并验证 `omicsds 1.0.0`，也从公开 npm registry 安装插件包并核对内置 Skill 哈希。DSH 插件包已包含内置 Skill，但不包含 Python 及其依赖，因此仍然要求系统已有 Python 3.10+。

### 开发 / 手动安装

```powershell
# 1) CLI（在仓库根目录）
python -m venv .venv
.venv\Scripts\python -m pip install -e .

# 2) 验证 CLI
.venv\Scripts\omicsds.exe --version   # 应显示 omicsds 1.0.0
.venv\Scripts\omicsds.exe library status

# 3) 插件：在 DSH 的 Plugins 页面以本地目录安装/启用
#    目录：packages/dsh-plugin（或经由 plugin_manager 安装该目录）

# 4) Skill：通常由欢迎门禁自动写入；也可手动复制 skills/omicsds/ 到 ~/.agents/skills/omicsds/
```

开发用可编辑 CLI（仓库 `.venv`）会被识别为「开发/自定义安装」：版本在插件兼容范围内时门禁/修复只补装缺失或不兼容的 Skill、不创建托管 venv；若不在兼容范围内，点击安装会创建并使用托管 CLI，但不会删除仓库 `.venv`。显式 `config.cli`/`OMICSDS_CLI` 指定的自定义 CLI 不在兼容范围内时不会自动替换，需先更新该 CLI 到兼容范围或移除自定义路径配置。可用 `config.cliWheel`/`OMICSDS_CLI_WHEEL` 指向本地 wheel 进行离线测试。

安装说明与完整命令示例另见 [README](../README.md)；插件使用、组件安装与 27 条路由说明见 [插件 DETAIL](../packages/dsh-plugin/docs/DETAIL.md)。

## 从开发版升级到 1.0.0

1. **先备份并停止写入**：结束或取消正在进行的下载、删除、编辑与待处理写任务；按需备份 `%LOCALAPPDATA%\OmicsDS`（或自定义 `OMICSDS_HOME`）中的注册表、缓存、任务目录，以及库内元数据与数据文件。旧 Skill 目录会在需要安装/修复 Skill 时自动备份到 `<home>/runtime/backups/skill-<时间戳>/`；兼容范围内的 Skill 不会被覆盖或备份；插件升级也建议先保留一份旧 Skill 副本。
2. **更新插件**：发布后通过 DSH 的 Plugins → Installed（npm 安装副本）或 Discover（Git/索引安装副本）更新，或由维护者以本地目录重新安装/停用再启用。本地目录/link/tarball 安装没有自动更新，需要手动重新安装或重链接；关于页应显示 `Version 1.0.0`。
3. **校验或修复 CLI 与 Skill**：更新后的插件首次打开只重新校验一次。若现有 CLI 与 Skill 仍在插件兼容范围内（例如只更新插件而未提升工具链），自动通过并记录新插件版本的通过状态，无需重装；只有缺失或不兼容时才进入欢迎门禁（或同版本周期内主界面顶部「修复组件」）。普通用户点击安装/修复即可：已有托管 CLI 仅在不在兼容范围内时按目标工具版本升级（例如 0.9.0→1.0.0），Skill 仅在缺失或不兼容时备份旧目录后替换为内置工具链版本；兼容组件保留原样。开发用可编辑 CLI 可用 `.venv\Scripts\python -m pip install -e .` 手动更新；显式自定义 CLI 需自行升级到兼容范围或移除自定义路径配置。确认 CLI 与 Skill 均在兼容范围内（`GET /omicsds/api/components/status` 返回 `ready: true`）后即可进入主界面。
4. **验证**：关于页显示 `Version 1.0.0`；点击版本按钮打开「版本与更新」，可「重新检查更新」并查看 CLI / Skill 兼容范围与目标工具版本；`GET /omicsds/api/components/status` 返回 `ready: true` 与 `toolchain` 字段；新 DSH 会话中可调用 `omicsds` Skill。
5. 本次版本不改变 `dataset.yaml`、`registry.yaml`、缓存与任务文件的格式，无需额外数据迁移；首次打开时如存在旧待处理写任务，按界面提示逐条确认继续或取消。升级后如需回退，参见下一节。

## 回滚

1. 1.0.0 是首个稳定版，没有更早的稳定标签；回滚目标是升级前记录的开发版提交（升级前先执行 `git rev-parse HEAD` 并保留旧安装副本）。
2. 回滚前再次停止下载/写任务并备份当前 `OMICSDS_HOME` 与库元数据；切勿在提交写入或后台删除进行中切换版本。
3. 切回旧提交并在 `.venv` 中重新 `pip install -e .`；在 DSH 中重新安装/启用旧插件目录并重载；恢复旧 Skill 副本。
4. 如旧版本写入后出现异常，按升级前备份恢复 `OMICSDS_HOME` 与库元数据；数据文件仍保持原目录结构。插件 `localStorage` 中的下雪彩蛋开关/圣诞帽记录仅为界面偏好，回滚不会影响数据，可按需清除。
5. 1.0.0 新增的托管 CLI 位于 `<home>/runtime/cli-venv`，旧 Skill 备份位于 `<home>/runtime/backups/`；回滚后它们默认保留。若需完全回到开发布局，可移除托管目录；若需旧 Skill，可从备份目录恢复。旧插件不识别 Skill `version` 字段也没关系，它只读取 `name`/`description`。

## 已知限制与未验证范围

- **平台**：完整实测环境为 Windows 11 + DSH `0.4.0-rc.1`；Windows 10 未做兼容性测试；macOS/Linux 尚未适配与验证。插件包已内置 Skill，但不包含 Python CLI 与依赖；自动安装代码含 POSIX 分支（`bin/` 路径、`python3` 候选）但本轮只在 Windows 实测，macOS/Linux 用户即使安装了插件也不能仅靠下载插件运行。
- **分发状态（v1.0.0 已发布）**：PyPI `omicsds 1.0.0`、npm `omicsds-dsh-plugin@1.0.0`、GitHub 仓库与 `v1.0.0` Release 已公开，DSH 插件索引 `index.json` 与更新清单 `release.json` 可经 GitHub raw 访问；公开安装链路已在发布后复核：官方 PyPI 全新 venv 安装成功（`omicsds --version` = `omicsds 1.0.0`），官方 npm registry 安装成功且内置 Skill 与仓库副本 SHA-256 一致。
- **版本与更新检查的边界**：更新清单只做兼容筛选与提示，不下载、校验哈希或替换插件自身；DSH 插件更新依赖 DSH 插件管理器（npm 安装副本在打开 Plugins → Installed 时检查 registry 更新，Git 安装副本走 Discover 的 Git 更新，本地目录/link/tarball 安装无自动更新）。`release.json` 缺失 `engines.dsh` 的条目不会被推荐；`toolchain` 若存在必须为 `{ version: 合法 SemVer, compatible: 非空字符串 }`，否则该清单被拒绝；更新检查失败不会阻止本地功能。组件安装任务保存在 Host 内存中，插件重载后不保留上一次任务的进度/错误，只保留已经写入磁盘的 CLI、Skill 与备份。
- **自动安装边界**：需要系统已有 Python 3.10+ 和可用的 pip 包源（PyPI 或自定义镜像/本地 wheel）；插件不安装 Python，也不使用管理员权限。托管环境创建、pip 安装或版本校验失败时门禁保持并可重试；CLI 升级成功但 Skill 失败时不会回滚已升级的 CLI，重试即可补齐。显式自定义 CLI 不在兼容范围内时不会自动替换。旧 Skill 备份只保留常规文件与目录，不复制符号链接/特殊文件。已在兼容范围内的组件不会重装、覆盖或备份。
- **门禁通过记录与周期内异常提示**：通过结果保存在当前浏览器来源的 `localStorage`（`omicsds.gatePassedVersion`）和当前客户端模块会话中；清除站点数据、更换浏览器或使用其他 profile 后会重新执行一次校验，若工具仍完整且兼容则自动通过、不显示欢迎页。按“每插件版本只校验一次”的设计，同一版本周期内即使后续手动删除或改动 CLI/Skill，也不会再次弹出欢迎门禁；此时主界面顶部会显示「OmicsDS 组件需要修复」提示条与「修复组件」对话框引导修复（后台每 30 秒及页面恢复可见时检查，运行中不可关闭），「版本与更新」页也如实显示实际缺失/不兼容状态；修复成功后提示自动消失。
- **DSH 版本**：`0.3.0-rc.5` 仅完成隔离 web profile 轻量实机验证（版本检查、`/omicsds/api/health`、面板与添加库弹窗）；`0.3.0-rc.3`/`rc.4` 未单独实测；0.3.x 的完整数据流程、桌面版打开文件夹与原生目录选择器未端到端验收。
- **Python**：`>=3.10`；3.10.20、3.11.15、3.12.14 在 2026-12-28 基线上全量通过；3.14.5 仅完成隔离安装验证；1.0.0 版本统一后的全量回归在 Python 3.12.14 上执行。
- **未执行的专项验证**：真实 SOCKS/HTTPS CONNECT 代理、真实外置盘/U 盘拔插与休眠重连、真实干净新机的 DSH 界面人工安装（公开 PyPI/npm 源已在隔离临时环境验证）、真实机器上的升级/回滚演练、Narrator、125%/150% 缩放、窄窗/超长文本、真实触屏与高对比度矩阵。托管 CLI 的全新安装与 0.9.0→1.0.0 升级已用隔离 venv 与合成无依赖 wheel 自动验证；真实 PyPI 网络、代理环境与大下载量未覆盖。
- **残余行为边界**：下载提交最后阶段被 `taskkill /F`、断电等强杀时无法延迟停止，未实现 WAL 自动回滚半提交；下载完成后目录刷新补偿每个 Host 会话当前最多一次，必要时手动刷新；K7 本地状态核实只核对内容根存在性；真实库全程只读，删除/恢复/回滚等破坏性演练在临时合成库或隔离副本完成。
- **仓库历史**：仓库已于 2026-12-30 公开；公开前已重写提交历史，将旧文档中的本机库路径替换为通用路径，并将全部提交作者/提交者邮箱改为 GitHub noreply 邮箱；未在历史中发现访问令牌、私钥、审计目录或数据文件。
- **本版不含**：独立安装器、DSH 插件自身热替换（插件更新交由 DSH 插件管理器）、下载限速、代理设置弹窗、压缩包自动解包、SRA/ENA 等原始 reads 一键下载、macOS/Linux 适配。

## 反馈与支持

- 问题与建议：通过插件的「问题反馈」提交 GitHub Issue 或给开发者发邮件（不直接上传数据）；也可直接访问仓库 Issues。
- 喜欢这个工具：可在 GitHub 项目页点 Star，或通过「致用户」页的「打赏开发者」支持后续版本更新与新项目开发。

## 相关文档

- [README](../README.md)
- [发布准备方案与检查表](release-readiness-plan.md)
- [关于页设计稿](superpowers/specs/2026-12-28-omicsds-about-page-design.md)
- [实现计划](implementation-plan.md)
- [插件 DETAIL](../packages/dsh-plugin/docs/DETAIL.md)
