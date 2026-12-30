# OmicsDS 1.1.0-beta.1 测试版说明

- 状态：**已公开发布（2026-12-30）**
- 发布通道：公共测试版（npm `beta` dist-tag、GitHub Pre-release）
- 插件版本：`1.1.0-beta.1`
- 配套工具链：CLI / Skill `1.1.0`（正式版本；本测试版插件以 `toolchain.version=1.1.0`、`compatible=^1.1.0` 为目标）
- 支持 DSH：`>=0.3.0-rc.3 <1.0.0-0 || ^0.4.0-alpha.2 || ^0.4.1-alpha.1`
- 已测试 DSH：`0.3.0-rc.5`、`0.4.0-rc.1`、`0.4.1-alpha.1`（其中 0.4.1-alpha.1 为隔离 web profile 验证）
- 数据格式：沿用 1.0.0 数据格式，无破坏性数据迁移
- 发布入口：
  - npm 插件测试版：<https://www.npmjs.com/package/omicsds-dsh-plugin/v/1.1.0-beta.1>（`latest` 仍为 `1.0.0`）
  - PyPI CLI/Skill 正式版：<https://pypi.org/project/omicsds/1.1.0/>
  - GitHub Pre-release：<https://github.com/misteel/OmicsDS/releases/tag/v1.1.0-beta.1>
  - 测试更新清单：[release-beta.json](https://github.com/misteel/OmicsDS/blob/main/release-beta.json)

> 这是面向更新测试与实机验证的公共测试版，不会更新 npm `latest` 标签，也不写入正式 `release.json` 与 `index.json`。普通用户继续使用 `omicsds-dsh-plugin@1.0.0`；知道精确版本的测试者可安装 `omicsds-dsh-plugin@1.1.0-beta.1` 或通过 DSH 插件页的预发布版本显示进行测试。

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
- `engines.dsh` 显式加入 `^0.4.1-alpha.1`，并在隔离 DSH `0.4.1-alpha.1` web profile 中验证插件加载、Host 健康检查、欢迎页与主界面。

## 升级与验证说明

- **插件更新**：在 DSH 插件页更新或安装 `omicsds-dsh-plugin@1.1.0-beta.1`。由于它是预发布版本，DSH 已安装插件的版本列表中可能需要打开「显示预发布版本」。
- **CLI/Skill 更新**：插件欢迎/修复流程会要求兼容的 CLI/Skill `1.1.0`，并从公共 PyPI 安装 `omicsds==1.1.0`。现有的 CLI/Skill 1.0.0 不在 `^1.1.0` 兼容范围内，首次打开 1.1.0-beta.1 时会进入安装/修复门禁。
- **测试版更新提示**：如需在插件「版本与更新」页检查测试版，请将插件配置 `releaseUrl` 或环境变量 `OMICSDS_RELEASE_URL` 指向 `release-beta.json` 的公开地址；默认 `release.json` 只记录正式版。
- **回退**：测试版插件可回退安装 `omicsds-dsh-plugin@1.0.0`；如需回退工具链，请同时安装 CLI/Skill `1.0.0`。本版本没有数据格式迁移。

## 已知限制

- 完整真实界面走查环境为 Windows 11 + DSH `0.4.0-rc.1`；DSH `0.4.1-alpha.1` 仅完成隔离 web profile 验证，Desktop 安装器与真实库完整流程尚未验证。
- 真实公共 npm/PyPI 更新链路、DSH 版本列表中的实际更新操作与预发布显示尚待主 DSH 更新到 `0.4.1-alpha.1` 后验证。
- macOS/Linux、Windows 10、真实外网下载、真实库写入与完整迁移流程仍未验证。
- 本版本没有新增破坏性数据格式；后续破坏性更新将按 `docs/versioning-discussion.md` 的数据迁移与用户确认流程执行。

## 公开发布与构建产物

- 插件测试版：`omicsds-dsh-plugin-1.1.0-beta.1.tgz`（617,696 B，SHA-256 `84dc6377a22c11451eb8940b45ca9a74ee16771c8687e7f9d29298bd431cdf7d`）
- CLI 正式版 wheel：`omicsds-1.1.0-py3-none-any.whl`（146,771 B，SHA-256 `6bf671772f2a19a542244321099a3484fa5ab85a943745e91106fa8203288085`）
- CLI 正式版 sdist：`omicsds-1.1.0.tar.gz`（211,934 B，SHA-256 `2b0da6918766bad9be2fe325cd0d3c956ebf26b450367228cb6b88275208f47c`）

公共分发核验：

- PyPI 已发布 `omicsds 1.1.0`；公开 JSON/简单索引中的文件大小与 SHA-256 与本地构建产物一致，干净虚拟环境从官方 PyPI 安装后 `omicsds --version` 输出 `omicsds 1.1.0`。
- npm 已发布 `omicsds-dsh-plugin@1.1.0-beta.1` 到 `beta` 标签；`dist-tags` 为 `latest: 1.0.0`、`beta: 1.1.0-beta.1`；从公共 npm 执行 `npm pack omicsds-dsh-plugin@1.1.0-beta.1` 得到的 tarball 与本地产物 SHA-256 一致，包内 `engines` 与 `omicsds.toolchain` 字段正确。
- 正式 `release.json` 与 `index.json` 仍只记录已发布的 `1.0.0`；`release-beta.json` 只包含 `1.1.0-beta.1`。
