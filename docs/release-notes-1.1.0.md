# OmicsDS 1.1.0 发行说明

- 状态：**已正式发布（2026-12-30）**
- 发布通道：正式版（npm `latest`、GitHub Release Latest）
- 插件版本：`1.1.0`
- 配套工具链：CLI / Skill `1.1.0`（正式版；`toolchain.version=1.1.0`、`compatible=^1.1.0`）
- 支持 DSH：`>=0.3.0-rc.3 <1.0.0-0 || ^0.4.0-alpha.2 || ^0.4.1-alpha.1`
- 已测试 DSH：`0.3.0-rc.5`、`0.4.0-rc.1`、`0.4.1-alpha.1`（`0.4.1-alpha.1` 完成隔离 web profile 与主 DSH Desktop 升级后的验证）
- 数据格式：沿用 1.0.0 数据格式，无破坏性数据迁移
- 发布入口：
  - npm 插件：<https://www.npmjs.com/package/omicsds-dsh-plugin/v/1.1.0>（`latest`）
  - PyPI CLI/Skill：<https://pypi.org/project/omicsds/1.1.0/>
  - GitHub Release：<https://github.com/misteel/OmicsDS/releases/tag/v1.1.0>
  - 正式更新清单：[release.json](https://github.com/misteel/OmicsDS/blob/main/release.json)
  - DSH Discover 正式索引：[index.json](https://github.com/misteel/OmicsDS/blob/main/index.json)

> 本版本与公共测试版 `1.1.0-beta.1` 保持同一版本基线，验证通过后转为 `1.1.0` 正式版。`1.1.0-beta.1` 的 npm `beta` 标签、[release-beta.json](https://github.com/misteel/OmicsDS/blob/main/release-beta.json) 与 GitHub Pre-release 保留为历史归档；普通用户通过裸包名 `omicsds-dsh-plugin` 或 `latest` 获取本正式版。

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
- 采用连续性优先的宽范围 `>=0.3.0-rc.3 <1.0.0-0 || ^0.4.0-alpha.2 || ^0.4.1-alpha.1`，并单独记录 `omicsds.dsh.tested`；在范围内但未测试的 DSH 版本显示可关闭、不阻断使用的提示。
- 当前 DSH 在范围内但高于、低于或介于已测试版本时，欢迎页、主界面与版本页都会说明不保证完全可用，并提示插件只是数据库的可视化外壳，不影响 CLI、Skill 和本地数据库。
- 主界面 DSH 兼容提示按（插件版本, DSH 版本）记录关闭状态；DSH 或插件版本变化后重新提示。
- 关于页更新检查区分“存在兼容当前 DSH 的更新”与“更新版本需要先更新 DSH”，并分别引导；实际的插件安装/更新仍由 DSH 插件管理器完成。
- `engines.dsh` 显式加入 `^0.4.1-alpha.1`，并在隔离 DSH `0.4.1-alpha.1` web profile 与升级后的主 DSH Desktop `0.4.1-alpha.1` 中验证。

## 升级说明

- **从 1.0.0 升级插件**：在 DSH 的 Plugins → Installed → OmicsDS 更新，或通过「添加插件」安装 `omicsds-dsh-plugin@1.1.0`。首次打开 1.1.0 时会进入欢迎/修复门禁；点击「安装 CLI 与 Skill 1.1.0」，插件会从 PyPI 安装 `omicsds==1.1.0` 并把内置 Skill 1.1.0 安装到用户技能目录（旧 Skill 会先备份）。
- **从 1.1.0-beta.1 升级**：在 DSH 插件页将插件更新到 `1.1.0` 即可。已有 CLI/Skill 1.1.0 在 `^1.1.0` 范围内，不会重装；本版本没有数据格式迁移。
- **CLI/Skill 1.0.0 → 1.1.0**：现有 CLI/Skill 1.0.0 不在 `^1.1.0` 兼容范围内，首次打开插件 1.1.0 时会要求安装/修复到 1.1.0。若默认 pip 镜像尚未同步 `omicsds 1.1.0`，插件会提示找不到发行版；请等待镜像同步后重试，或在插件配置中临时将 `pipIndexUrl` 设为官方 PyPI `https://pypi.org/simple`（不要修改不了解的全局 pip 配置）。
- **手动安装 CLI**：`python -m pip install "omicsds==1.1.0"`，然后运行 `omicsds --version` 确认输出 `omicsds 1.1.0`。

## 回退说明

- **回退插件到 1.0.0**：在 DSH 的 Plugins → Installed 卸载插件 `1.1.0`，再通过「添加插件」安装 `omicsds-dsh-plugin@1.0.0` 并启用。插件 1.0.0 的 `toolchain.compatible=^1.0.0` 接受 CLI/Skill 1.1.0，无需先降级工具链；隔离环境已验证该回退安装并进入主界面。
- 1.0.0 的已发布 `engines.dsh` 不包含 `0.4.1-alpha.1`。实测隔离 DSH `0.4.1-alpha.1` web profile 与升级后的主 DSH Desktop 仍允许已安装的 1.0.0 加载，但不同 DSH 版本或环境可能按兼容范围拒绝；若被拒绝，请将 DSH 回退到 1.0.0 支持的版本，或保持/升级到 1.1.0。
- **回退工具链**：如确需回到 CLI/Skill 1.0.0，在托管 CLI 环境中安装 `omicsds==1.0.0`，并用运行时备份或重新复制的方式恢复 Skill 1.0.0（插件在升级前会将旧 Skill 备份到 `<home>/runtime/backups/skill-*`）。
- 本版本无数据格式迁移，回退插件或工具链不会改变库数据格式。

## 验证结果

- **自动回归**：Python 169 项通过；Node 12/12 套件通过；插件 `index.js`/`client.js` 语法检查、JSON 校验与 `git diff --check` 通过。
- **公共 npm 分发**：`omicsds-dsh-plugin@1.1.0` 发布到 `latest`；公开 tarball 与本地产物 SHA-256 一致，包内 `engines.dsh`、`omicsds.dsh.tested` 与 `omicsds.toolchain` 字段正确；`1.0.0` 仍可从 npm 固定版本安装。
- **公共 PyPI 分发**：`omicsds 1.1.0` 的 wheel 与 sdist 已发布，公开索引中的哈希与本地构建产物一致；干净环境从官方 PyPI 安装后 `omicsds --version` 输出 `omicsds 1.1.0`。
- **隔离 DSH `0.4.1-alpha.1` 真实公共更新链路**：在独立 `DSH_HOME` web profile（不触碰主 DSH、真实库与真实 CLI/Skill）中完成：公共 npm `1.0.0` 在 DSH 插件页打开「显示预发布版本」后升级到 `1.1.0-beta.1`；首次打开从公共 PyPI 自动安装 CLI/Skill 1.1.0，状态 `ready=true`、`dsh_compat.status=tested`；默认正式清单下版本页正常；配置公开 `release-beta.json` 后可从回退的 1.0.0 检测并提示可更新至 `1.1.0-beta.1`；卸载测试版后重新安装公共 1.0.0 并启用成功，且 CLI/Skill 1.1.0 仍兼容。
- **主 DSH Desktop `0.4.1-alpha.1` 真实环境**：主 DSH 由 `0.4.0-rc.1` 升级后，在 Plugins 页面显示并运行 OmicsDS `1.0.0`；打开「显示预发布版本」后成功从公共 npm 更新到 `1.1.0-beta.1`；欢迎门禁显示 DSH `0.4.1-alpha.1 · 已测试`、CLI/Skill 1.0.0 不兼容；从官方 PyPI 安装 CLI 1.1.0 后，插件自动备份旧 Skill 并安装随包 Skill 1.1.0，进入「准备就绪」页并打开主界面：2 个库在线、86 个数据集、约 400 GB；只读查看真实数据集概览/内容/版本页签与「版本与更新」页正常；真实库 `registry.yaml`/`catalog.json` 哈希在验证前后完全一致，真实托管 CLI 为 `omicsds 1.1.0`，真实 Skill 1.1.0 与内置副本一致，旧 Skill 1.0.0 已备份且哈希与升级前快照一致。
- **正式版在主 DSH 的升级验证**：`1.1.0` 发布后，主 DSH 的 Plugins 页面从公开 npm 将插件由 `1.1.0-beta.1` 更新到 `1.1.0`（显示“已更新到 1.1.0 / 新版本已经开始运行”）；打开 OmicsDS 直接进入真实库主界面，版本与更新页显示当前 DSH `0.4.1-alpha.1 · 已测试`、插件 `v1.1.0`、CLI/Skill `v1.1.0 · 在兼容范围内`，且“当前插件 v1.1.0 已是最新兼容版本”，真实库哈希保持不变。
- **主环境安装源说明**：主 DSH 首次点击自动安装时，本机 pip 配置使用阿里云镜像，而该镜像当时尚未同步 `omicsds 1.1.0`，插件报“找不到发行版”；随后由维护者确认并改为用显式官方 PyPI 索引执行与插件相同的 pip 命令（未修改全局 pip 配置与主 profile 配置），再由插件完成 Skill 安装与就绪校验。完整自动安装链路已在隔离环境使用官方 PyPI 验证通过。

## 已知限制

- 完整真实界面走查覆盖 Windows 11 + DSH `0.4.0-rc.1` 与 `0.4.1-alpha.1`；Windows 10、macOS/Linux 未完整验证。
- 默认更新清单地址 `raw.githubusercontent.com` 在本次网络环境中间歇性连接超时（重试可成功）；版本页测试版提示复测使用 jsDelivr 上的同一 `release-beta.json`。该网络波动只影响插件内版本页检查，不影响 DSH 插件页更新与公共 PyPI 安装。
- 主环境验证仅对真实库做只读打开与页签查看，未执行真实库写入、下载、删除、回收站或迁移；这些写操作流程由自动测试与之前的 1.1.0 候选合成库走查覆盖。
- 隔离实测中，DSH `0.4.1-alpha.1` web profile 允许已安装的 1.0.0（`engines.dsh` 不含该版本）加载并允许显式重装；主 DSH Desktop 升级后也仍加载了已安装的 1.0.0。该行为属于 DSH 当前构建的实测结果，插件仍只声明真实兼容范围，不依赖其他 DSH 版本的宽松行为。
- 本版本没有新增破坏性数据格式；后续破坏性更新将按 `docs/versioning-discussion.md` 的数据迁移与用户确认流程执行。

## 构建产物

- 插件正式版：`omicsds-dsh-plugin-1.1.0.tgz`（617,891 B，SHA-256 `4767306a4b6cbb4113fc934f8b42c72033a560c807f81ae1d9b5f4d9c109ddf9`）
- CLI 正式版 wheel：`omicsds-1.1.0-py3-none-any.whl`（146,771 B，SHA-256 `6bf671772f2a19a542244321099a3484fa5ab85a943745e91106fa8203288085`）
- CLI 正式版 sdist：`omicsds-1.1.0.tar.gz`（211,934 B，SHA-256 `2b0da6918766bad9be2fe325cd0d3c956ebf26b450367228cb6b88275208f47c`）
