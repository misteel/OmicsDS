# OmicsDS for DeepSeek Harness

在 DeepSeek Harness（DSH）中浏览、编辑、下载与管理本地组学数据集库的插件。OmicsDS 由三部分组成：

- **DSH 插件**（本包）：提供 OmicsDS 原生风格页面、库/数据集浏览、受控编辑、下载/删除、回收站与组件安装/修复界面；
- **OmicsDS CLI**（PyPI 包 `omicsds`）：负责本地数据读写、下载与元数据管理；
- **OmicsDS Skill**（已随本插件内置）：指导 Agent 按同一套规范操作本地数据。

## 安装

### 在 DSH 中直接安装（推荐）

1. 打开 DSH 左侧栏的 **Plugins**（「我的」页），点击右上角的 **添加插件**；
2. 在包名输入框填写 `omicsds-dsh-plugin@1.0.0`（注册表选择官方 npm registry），确认后安装；
3. 打开左侧栏的 **OmicsDS**。首次使用时会进入欢迎门禁：若本机还没有兼容的 CLI 与 Skill，点击「安装 CLI 与 Skill 1.0.0」即可由插件在用户目录创建隔离 Python 环境、从 PyPI 安装 `omicsds==1.0.0`，并安装随插件打包的 Skill。

### 通过插件市场 Discover 安装（可选）

在 DSH 的 **Plugins → Discover** 点击 **Add index source**，添加插件索引 `https://raw.githubusercontent.com/misteel/OmicsDS/main/index.json`，在列表中选择 **OmicsDS** 并点击 **Install**。插件市场索引仅用于浏览与发现，不是安装所必需的。

### 从 npm 安装

```powershell
npm install omicsds-dsh-plugin@1.0.0
```

或在 DSH 插件管理器中安装 npm 包 `omicsds-dsh-plugin@1.0.0`。当前插件版本 `1.0.0` 声明兼容 DSH `^0.3.0-rc.3 || ^0.4.0-alpha.2`（完整实测 DSH `0.4.0-rc.1`）。

## 运行要求

- 系统已安装 **Python 3.10+**（仅在需要安装/修复 CLI 时使用；插件不会自动安装 Python，也不需要管理员权限）；
- 首次安装 CLI 时需要可访问 PyPI（或通过配置使用本地 wheel / 镜像源）；
- 当前完整实测环境为 Windows 11 + DSH `0.4.0-rc.1`；macOS/Linux 与 Windows 10 尚未完整验证。

## 版本与兼容

CLI 与 Skill 作为同一套工具链以工具版本号成对发布（当前 `1.0.0`）；本插件通过 `omicsds.toolchain` 声明目标工具版本与兼容范围：

```json
{
  "omicsds": {
    "toolchain": {
      "version": "1.0.0",
      "compatible": "^1.0.0"
    }
  }
}
```

只更新插件时，只要现有 CLI/Skill 仍在兼容范围内就无需重装；只有 CLI 或 Skill 缺失、或版本不在兼容范围内时，才会要求安装或修复。首次门禁通过后，同一插件版本周期内不会再重复弹出；若后台检测到组件缺失或不兼容，主界面顶部会显示修复提示与「修复组件」对话框。

## 数据与权限

- 真实库数据始终保存在用户自己的本地库目录中，插件不会上传数据；
- 插件不包含遥测或后台上传；
- 版本与更新检查只由插件 Host 请求公开的 `release.json` 更新清单；
- 删除数据集、删除本地内容或清空回收站前都会显示预览并要求明确确认。

## 文档与支持

- 仓库与使用文档：https://github.com/misteel/OmicsDS
- 插件详细说明：[docs/DETAIL.md](docs/DETAIL.md)
- 问题反馈：https://github.com/misteel/OmicsDS/issues
- 许可：GNU GPLv3（见 [LICENSE](LICENSE)）

Copyright (C) 2026 misteel.
