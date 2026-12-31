# OmicsDS for DeepSeek Harness

在 DeepSeek Harness（DSH）中浏览、编辑、下载与管理本地组学数据集库的插件。OmicsDS 由三部分组成：

- **DSH 插件**（本包）：提供 OmicsDS 原生风格页面、带 SVG 插图的新手引导、库/数据集浏览、受控编辑、下载/删除、回收站、库管理（仅移除注册 / 完全删除库）与组件安装/修复界面；
- **OmicsDS CLI**（PyPI 包 `omicsds`）：负责本地数据读写、下载与元数据管理；
- **OmicsDS Skill**（已随本插件内置）：指导 Agent 按同一套规范操作本地数据。

## 安装

### 在 DSH 中直接安装（推荐）

1. 打开 DSH 左侧栏的 **Plugins**（「我的」页），点击右上角的 **添加插件**；
2. 在包名输入框填写 `omicsds-dsh-plugin`（注册表选择官方 npm registry；当前 `latest` 为正式版 1.1.1，如需固定版本可写 `omicsds-dsh-plugin@1.1.1`，历史版本可写 `@1.1.0`、`@1.0.0`），确认后安装；
3. 打开左侧栏的 **OmicsDS**。首次使用时会进入欢迎门禁：当前正式版对应的兼容工具链为 CLI/Skill `1.1.1`，若本机还没有兼容的 CLI 与 Skill，点击「安装 CLI 与 Skill 1.1.1」即可由插件在用户目录创建隔离 Python 环境、从 PyPI 安装 `omicsds==1.1.1`，并安装随插件打包的 Skill 1.1.1。组件安装成功后进入**新手引导**（三页带 SVG 插图：迁移录入、查询整理、可视化管理）；点击「新建我的第一个库」打开添加库弹窗，建好或登记第一个库后进入「准备就绪」页，可复制通用迁移提示词（`/omicsds 我需要你帮我整理并迁移录入一些组学数据集`），再点击「进入 OmicsDS」。已有库的用户会自动跳过引导直接进入主界面。主页面顶部的常驻提醒可通过右侧 × 按钮关闭，关闭状态按提醒内容保存在本机浏览器存储，提醒内容变化后会重新出现。

> 公共测试版 `1.1.1-beta.1` 已由 `1.1.1` 正式版取代，保留为 npm `beta`、GitHub Pre-release 与 `release-beta.json` 历史归档；npm `latest` 与 GitHub Release Latest 当前为正式版 1.1.1（对应 PyPI 工具链 1.1.1）。

### 通过插件市场 Discover 安装（可选）

在 DSH 的 **Plugins → Discover** 点击 **Add index source**，添加插件索引 `https://raw.githubusercontent.com/misteel/OmicsDS/main/index.json`，在列表中选择 **OmicsDS** 并点击 **Install**。插件市场索引仅用于浏览与发现，不是安装所必需的。

### 从 npm 安装

```powershell
npm install omicsds-dsh-plugin
```

需要固定版本时使用 `omicsds-dsh-plugin@1.1.1`（当前正式版；历史版本可写 `@1.1.0`、`@1.0.0`）。或在 DSH 插件管理器中安装 npm 包 `omicsds-dsh-plugin`（或指定版本）。当前正式版 `1.1.1` 采用连续性优先的宽范围 `>=0.3.0-rc.3 <1.0.0-0 || ^0.4.0-alpha.2 || ^0.4.1-alpha.1` 与 `tested: ["0.3.0-rc.5", "0.4.0-rc.1", "0.4.1-alpha.1"]`；历史正式版 `1.1.0` 采用相同 DSH 范围并对应工具链 1.1.0，`1.0.0` 声明兼容 DSH `^0.3.0-rc.3 || ^0.4.0-alpha.2`（完整实测 `0.4.0-rc.1`），均保留为回退版本。

## 运行要求

- 系统已安装 **Python 3.10+**（仅在需要安装/修复 CLI 时使用；插件不会自动安装 Python，也不需要管理员权限）；
- 首次安装 CLI 时需要可访问 PyPI（或通过配置使用本地 wheel / 镜像源）；
- 1.1.0 的完整实测环境为 Windows 11 + DSH `0.4.0-rc.1` 与 `0.4.1-alpha.1`：`0.4.1-alpha.1` 完成隔离 web profile 的加载、欢迎页、主界面、公共更新与组件安装验证，并在主 DSH Desktop 升级后完成插件公共更新、CLI/Skill 1.1.0 安装与真实库只读走查。公共测试版 1.1.1-beta.1 在隔离 DSH `0.4.1-alpha.1` web profile 中验证新手引导与建库/对话衔接，并由维护者在主 DSH 中完成测试后转为 1.1.1 正式版；macOS/Linux 与 Windows 10 尚未完整验证。

## 版本与兼容

CLI 与 Skill 作为同一套工具链以工具版本号成对发布（当前 PyPI 正式版为 `1.1.1` 与历史 `1.1.0`；npm `latest` 插件 `1.1.1` 对应工具链 `1.1.1`；历史 1.1.0 插件对应工具链 `1.1.0`，1.0.0 插件对应工具链 `1.0.0`）；本插件通过 `omicsds.toolchain` 声明目标工具版本与兼容范围。正式版 `1.1.1` 的声明如下：

```json
{
  "omicsds": {
    "toolchain": {
      "version": "1.1.1",
      "compatible": "^1.1.1"
    }
  }
}
```

只更新插件时，只要现有 CLI/Skill 仍在兼容范围内就无需重装；只有 CLI 或 Skill 缺失、或版本不在兼容范围内时，才会要求安装或修复。首次门禁通过后，同一插件版本周期内不会再重复弹出；若后台检测到组件缺失或不兼容，主界面顶部会显示修复提示与「修复组件」对话框。

### DSH 版本兼容

- **硬兼容由 DSH 执行**：插件在 `engines.dsh` 中声明真实支持范围；是否以及何时阻止不兼容版本取决于当前 DSH 版本（隔离 DSH `0.4.1-alpha.1` web profile 与升级后的主 DSH Desktop 均仍加载已安装的 1.0.0，隔离环境也允许显式重装 1.0.0）。请在声明支持的 DSH 上使用，或更新 DSH / 安装兼容的插件版本。
- **未测试版本软提示**：当前 DSH 位于 `engines.dsh` 内但不在 `omicsds.dsh.tested` 列表中时，欢迎页、主界面和「关于 → 版本与更新」会给出非阻断提示，不保证全部功能正常。主界面提示可关闭，关闭记录按（插件版本, DSH 版本）保存，DSH 或插件版本变化后会重新提示。提示也会说明插件只是数据库的可视化外壳，不影响 CLI、Skill 和本地数据库的运行。
- **关于页更新判断**：存在兼容当前 DSH 的新版本时，引导前往 DSH 的 Plugins 更新；最新版需要更高 DSH 时，提示先更新 DSH，不绕过 DSH 的兼容检查。两者同时存在时会同时说明。
- **版本号规则**：修复与性能优化使用修订号 `z`，少量功能或少量破坏性更新使用次版本号 `y`，大规模/结构性更新使用主版本号 `x`；少量破坏性更新仍须按规范提示更新内容、取得确认并引导迁移。
- **旧 DSH 推荐版本**：Discover 索引会按各正式版本的 `engines.dsh` 选择最高兼容稳定版；通过裸包名「添加插件」不会自动回退旧版本。完整规则见仓库 [版本、兼容性与发布策略](https://github.com/misteel/OmicsDS/blob/main/docs/versioning-discussion.md) 与 [正式版与测试版发布通道](https://github.com/misteel/OmicsDS/blob/main/docs/release-channels.md)。

## 数据与权限

- 真实库数据始终保存在用户自己的本地库目录中，插件不会上传数据；
- 插件不包含遥测或后台上传；
- 版本与更新检查只由插件 Host 请求公开的 `release.json` 更新清单；
- 删除数据集、删除本地内容或清空回收站前都会显示预览并要求明确确认。
- 库标签行最右侧的「库管理」按钮打开后，删除库确认页提供两种模式：默认的「仅删除注册（保留数据）」只移除本机注册表中的库注册及本地目录缓存，不会删除库目录、库内数据、标记文件或 `INDEX.xlsx`，之后可通过「添加库 → 登记已有库」重新加入；也可选择「完全删除库」并输入库名称确认，永久删除库目录、库内全部数据、资产、回收站、标记文件与 `INDEX.xlsx`，同时移除注册与目录缓存。完全删除不进回收站、不可恢复；库离线/标记不一致、路径为根目录或链接、与其他已登记库重叠、包含用户主目录/当前工作目录/OmicsDS 状态目录，或存在未完成下载任务时会被拒绝并保留注册。

## 文档与支持

- 仓库与使用文档：https://github.com/misteel/OmicsDS
- 插件详细说明：[docs/DETAIL.md](docs/DETAIL.md)
- 问题反馈：https://github.com/misteel/OmicsDS/issues
- 许可：GNU GPLv3（见 [LICENSE](LICENSE)）

Copyright (C) 2026 misteel.
