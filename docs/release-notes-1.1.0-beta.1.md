# OmicsDS 1.1.0-beta.1 测试版说明

- 状态：**已公开发布（2026-12-30），已由 1.1.0 正式版取代，保留为历史测试版记录**（正式版见 [1.1.0 发行说明](release-notes-1.1.0.md)）
- 发布通道：公共测试版（npm `beta` dist-tag、GitHub Pre-release）
- 插件版本：`1.1.0-beta.1`
- 配套工具链：CLI / Skill `1.1.0`（正式版本；本测试版插件以 `toolchain.version=1.1.0`、`compatible=^1.1.0` 为目标）
- 支持 DSH：`>=0.3.0-rc.3 <1.0.0-0 || ^0.4.0-alpha.2 || ^0.4.1-alpha.1`
- 已测试 DSH：`0.3.0-rc.5`、`0.4.0-rc.1`、`0.4.1-alpha.1`（0.4.1-alpha.1 完成隔离 web profile 的加载、组件安装与公共更新链路验证；主 DSH Desktop 升级后也完成了测试版公共更新与真实库只读走查）
- 数据格式：沿用 1.0.0 数据格式，无破坏性数据迁移
- 发布入口：
  - npm 插件测试版：<https://www.npmjs.com/package/omicsds-dsh-plugin/v/1.1.0-beta.1>（发布当时 `latest` 为 `1.0.0`；当前 `latest` 为 `1.1.0`）
  - PyPI CLI/Skill 正式版：<https://pypi.org/project/omicsds/1.1.0/>
  - GitHub Pre-release：<https://github.com/misteel/OmicsDS/releases/tag/v1.1.0-beta.1>
  - 测试更新清单：[release-beta.json](https://github.com/misteel/OmicsDS/blob/main/release-beta.json)

> 这是面向更新测试与实机验证的公共测试版，发布时不会更新 npm `latest` 标签，也不写入正式 `release.json` 与 `index.json`。现已被 `1.1.0` 正式版取代，普通用户请使用 `omicsds-dsh-plugin@1.1.0`；`1.1.0-beta.1` 的 npm `beta`、`release-beta.json` 与 GitHub Pre-release 保留为历史归档。

## 本版本主要变化

### 人工测试反馈修正（1.0.0 → 1.1.0）

- 插件简介改为简洁的用户价值说明。
- 首次安装 CLI 与 Skill 完成后显示「准备就绪」成功过渡页，用户点击「进入 OmicsDS」后才进入主界面。
- 库标签行最右侧新增「库管理」按钮，可只移除库在插件中的注册，不删除库目录、库数据、标记、README 或 `INDEX.xlsx`。
- 新增 CLI `omicsds library unregister --id <库ID> --json`。
- 「关于 → 版本与更新」页面调整卡片顺序，移除单独的 CLI/Skill 兼容范围卡片。
- Windows 后台下载改用无控制台窗口的 `pythonw.exe` worker，下载继续独立后台运行。
- 删除本地内容期间显示「正在删除本地内容…」，隐藏该组件的下载/重试及批量下载入口，避免误操作。
- 大小显示统一为 `KB / MB / GB / TB / PB / EB`（1024 进制、去除多余尾零）。

### 版本兼容与更新体验

- 接受 DSH 原生 `engines.dsh` 硬兼容门禁，不绕过不兼容的宿主检查。
- 采用连续性优先的宽范围，并单独记录 `omicsds.dsh.tested`；在范围内但未测试的 DSH 版本显示可关闭、不阻断使用的提示。
- 当前 DSH 在范围内但高于、低于或介于已测试版本时，欢迎页、主界面与版本页都会说明不保证完全可用，并提示插件只是数据库的可视化外壳，不影响 CLI、Skill 和本地数据库。
- 主界面 DSH 兼容提示按（插件版本, DSH 版本）记录关闭状态；DSH 或插件版本变化后重新提示。
- 关于页更新检查区分“存在兼容当前 DSH 的更新”与“更新版本需要先更新 DSH”，并分别引导；实际的插件安装/更新仍由 DSH 插件管理器完成。
- `engines.dsh` 显式加入 `^0.4.1-alpha.1`，并在隔离 DSH `0.4.1-alpha.1` web profile 中验证插件加载、Host 健康检查、欢迎页、主界面与公共更新链路。

## 升级与验证说明

- **插件更新**：在 DSH 插件页更新或安装 `omicsds-dsh-plugin@1.1.0-beta.1`。由于它是预发布版本，DSH 已安装插件的版本列表中可能需要打开「显示预发布版本」。已在隔离 DSH `0.4.1-alpha.1` web profile 中完成从公共 npm `1.0.0` 到 `1.1.0-beta.1` 的实际更新。
- **CLI/Skill 更新**：插件欢迎/修复流程会要求兼容的 CLI/Skill `1.1.0`，并从公共 PyPI 安装 `omicsds==1.1.0`。现有的 CLI/Skill 1.0.0 不在 `^1.1.0` 兼容范围内，首次打开 1.1.0-beta.1 时会进入安装/修复门禁；隔离验证中该流程已从公共 PyPI 自动完成安装并进入主界面。
- **测试版更新提示**：如需在插件「版本与更新」页检查测试版，请将插件配置 `releaseUrl` 或环境变量 `OMICSDS_RELEASE_URL` 指向 `release-beta.json` 的公开地址；默认 `release.json` 只记录正式版。
- **回退**：在 DSH 的 Plugins → Installed 卸载测试版，再通过「添加插件」安装 `omicsds-dsh-plugin@1.0.0`。隔离 DSH `0.4.1-alpha.1` web profile 中该回退安装并启用成功；插件 1.0.0 的 `toolchain.compatible=^1.0.0` 接受现有 CLI/Skill 1.1.0，无需先降级工具链。本版本没有数据格式迁移。1.0.0 的已发布 `engines.dsh` 不包含 `0.4.1-alpha.1`；若其他 DSH 版本或环境按兼容范围拒绝加载 1.0.0，请将 DSH 一并回退到受支持版本，或待 1.1.0 正式版发布。

## 已知限制

- 发布时完整真实界面走查环境为 Windows 11 + DSH `0.4.0-rc.1`，DSH `0.4.1-alpha.1` 完成了隔离 web profile 验证；发布后主 DSH Desktop 已升级到 `0.4.1-alpha.1`，并完成测试版公共更新、CLI/Skill 1.1.0 安装与真实库只读走查（主环境 CLI 因阿里云镜像尚未同步而从官方 PyPI 安装）。
- 默认更新清单地址 `raw.githubusercontent.com` 在本次网络环境中间歇性连接超时（重试可成功）；测试版更新提示复测使用 jsDelivr 上的同一 `release-beta.json`。该网络波动可能影响插件版本页检查，不影响 DSH 插件更新与公共 PyPI 安装。
- macOS/Linux、Windows 10、真实外网下载、真实库写入与完整迁移流程仍未验证。
- 本版本没有新增破坏性数据格式；后续破坏性更新将按 `docs/versioning-discussion.md` 的数据迁移与用户确认流程执行。

## 公开发布与构建产物

- 插件测试版：`omicsds-dsh-plugin-1.1.0-beta.1.tgz`（617,696 B，SHA-256 `84dc6377a22c11451eb8940b45ca9a74ee16771c8687e7f9d29298bd431cdf7d`）
- CLI 正式版 wheel：`omicsds-1.1.0-py3-none-any.whl`（146,771 B，SHA-256 `6bf671772f2a19a542244321099a3484fa5ab85a943745e91106fa8203288085`）
- CLI 正式版 sdist：`omicsds-1.1.0.tar.gz`（211,934 B，SHA-256 `2b0da6918766bad9be2fe325cd0d3c956ebf26b450367228cb6b88275208f47c`）

公共分发核验：

- PyPI 已发布 `omicsds 1.1.0`；公开 JSON/简单索引中的文件大小与 SHA-256 与本地构建产物一致，干净虚拟环境从官方 PyPI 安装后 `omicsds --version` 输出 `omicsds 1.1.0`。
- npm 已发布 `omicsds-dsh-plugin@1.1.0-beta.1` 到 `beta` 标签；`dist-tags` 为 `latest: 1.0.0`、`beta: 1.1.0-beta.1`；从公共 npm 执行 `npm pack omicsds-dsh-plugin@1.1.0-beta.1` 得到的 tarball 与本地产物 SHA-256 一致，包内 `engines` 与 `omicsds.toolchain` 字段正确。
- 测试版发布时正式 `release.json` 与 `index.json` 仍只记录已发布的 `1.0.0`；1.1.0 正式版发布后已追加 `1.1.0`；`release-beta.json` 只包含 `1.1.0-beta.1`，保留为历史归档。

## 公共更新链路验证（隔离环境）

2026-12-30 在隔离的 DSH `0.4.1-alpha.1` npm web profile 中使用公共 registry 完成以下验证；未修改主 DSH、主 profile、真实库、真实托管 CLI 与真实 Skill：

- **DSH 插件更新**：公共 npm 插件 `1.0.0` 安装于隔离 profile；DSH 插件详情打开「显示预发布版本」后显示 `1.1.0-beta.1`（含 `预发布`、`beta` 标签与发布日期），确认更新后成功从默认安装源更新并开始运行。Host 与 profile 均确认插件版本为 `1.1.0-beta.1`，`latest` 标签仍为 `1.0.0`。
- **公共 PyPI 组件安装**：首次打开测试版进入欢迎门禁，显示 `当前插件 v1.1.0-beta.1`、`DSH 0.4.1-alpha.1 · 已测试`、CLI/Skill 未安装；点击「安装 CLI 与 Skill 1.1.0」后进入「准备就绪」页。隔离托管 CLI 运行 `omicsds --version` 返回 `omicsds 1.1.0`，Skill frontmatter 为 `version: 1.1.0`；Host `/omicsds/api/components/status` 返回 `plugin_version=1.1.0-beta.1`、`toolchain={version:1.1.0,compatible:^1.1.0}`、`dsh_version=0.4.1-alpha.1`、`dsh_compat.status=tested`、`ready=true`。
- **版本与更新**：默认 `release.json` 下版本页显示 CLI/Skill 1.1.0 在兼容范围内且已完整安装。配置公开 `release-beta.json` 后 Host 检查返回 `compatible_releases=["1.1.0-beta.1"]`；从回退后的插件 `1.0.0` 检查时返回 `plugin_update_available=true`、`latest=1.1.0-beta.1`，界面版本按钮显示更新箭头并提示「OmicsDS 插件 v1.0.0 → 可更新至 v1.1.0-beta.1」，引导前往 DSH 插件页更新。
- **回退**：在隔离 DSH 插件页卸载 `1.1.0-beta.1` 并重新安装公共 `1.0.0` 后启用成功；Host 返回 `plugin_version=1.0.0`、`toolchain={version:1.0.0,compatible:^1.0.0}`、CLI/Skill 1.1.0 均 `compatible=true`、`ready=true`，主界面可进入。
- **DSH 兼容门禁观察**：该 DSH `0.4.1-alpha.1` web profile 允许已安装的 `1.0.0`（其 `engines.dsh` 不含 `0.4.1-alpha.1`）加载运行，也允许通过插件页显式重新安装它；这属于当前 DSH 构建的实测行为，不代表插件声明支持该组合或其他 DSH 版本也会如此。
