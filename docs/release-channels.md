# OmicsDS 正式版与测试版发布通道

- 状态：策略已确认；当前为人工发布流程，尚未接入 CI 自动化；2026-12-30 已完成 1.1.0 正式版发布与测试入口归档；2026-12-31 已发布 1.1.1-beta.1 公共测试版并转为 1.1.1 正式版（npm `latest` + GitHub Release，配套工具链 1.1.1 已发布为 PyPI 正式版）
- 关联规范：[versioning-discussion.md](versioning-discussion.md)

## 1. 通道划分

| 项目 | 正式版（stable） | 测试版（beta / rc） |
| --- | --- | --- |
| 用途 | 面向所有用户 | 开发者更新测试、实机验证、灰度 |
| npm 插件版本 | `X.Y.Z` | `X.Y.Z-beta.N` 或 `X.Y.Z-rc.N` |
| npm dist-tag | `latest` | `beta`（或 `next`），**绝不更新 `latest`** |
| PyPI CLI 版本 | `X.Y.Z` | PEP 440 预发布，如 `X.Y.ZbN` 或 `X.Y.ZrcN` |
| GitHub Release | 正常发布，Latest | 勾选 **Pre-release**，不设 Latest |
| 插件更新清单 | `release.json` | 单独的 `release-beta.json`（可用 `config.releaseUrl` / `OMICSDS_RELEASE_URL` 指向） |
| Discover 插件索引 | `index.json` | 可选单独的 `index-beta.json`，不向普通用户宣传或默认提供 |
| 是否包含历史版本 | 是，保留全部正式版 | 可只保留当前测试版本 |

普通用户通过裸包名 `omicsds-dsh-plugin` 安装时只拿到 `latest` 正式版；DSH 的「发现」默认推荐正式版。PyPI 默认不会为普通安装选择预发布版本。

> 说明：发布到公共 npm/PyPI 后，知道精确版本号的用户仍可手动安装测试版。这是公共 registry 的固有属性，不能用 dist-tag 完全阻止。若需要绝对不公开的验证，请先使用本地目录或本地 tarball；需要验证真实公共下载链路时再发布公共 beta。

## 2. 版本与清单约定

### 2.1 版本号

- 插件使用 SemVer；工具链（CLI + Skill）使用成对版本号，当前仍通过 `omicsds.toolchain.version` 与 `compatible` 表达目标版本与兼容范围。
- 版本号按变更规模确定：修复、错误修正与性能优化使用修订号 `z`；少量功能更新使用次版本号 `y`；大规模、结构性、大版本更新使用主版本号 `x`。**少量破坏性更新也使用 `y`**，但仍必须执行完整的破坏性更新流程并同步兼容范围、发布说明与迁移引导；数据格式版本单独递增。非破坏性更新不改变数据格式版本。
- 测试版与随后正式版保持同一版本基线，例如测试版插件 `1.1.0-beta.1` / `1.1.0-rc.1`，正式版 `1.1.0`。不要把测试版回写成已发布的正式版本号。

### 2.2 `release.json`（正式版更新清单）

只包含已真实发布的正式版；已发布的 1.0.0 记录不可回写修改。下一版本发布时追加条目并保留历史，例如：

```json
{
  "schema": "omicsds-release/v1",
  "releases": [
    {
      "version": "1.0.0",
      "engines": { "dsh": "^0.3.0-rc.3 || ^0.4.0-alpha.2" },
      "toolchain": { "version": "1.0.0", "compatible": "^1.0.0" },
      "python": ">=3.10"
    },
    {
      "version": "X.Y.Z",
      "engines": { "dsh": ">=0.3.0-rc.3 <1.0.0-0 || ^0.4.0-alpha.2 || ^0.4.1-alpha.1" },
      "dsh": { "tested": ["0.3.0-rc.5", "0.4.0-rc.1", "0.4.1-alpha.1"] },
      "toolchain": { "version": "X.Y.Z", "compatible": "^X.Y.Z" },
      "python": ">=3.10"
    }
  ]
}
```

- `engines.dsh` 必须与对应正式版插件包一致；`dsh.tested` 记录实际验证过的 DSH 版本；`toolchain` 必须与插件清单一致。
- 未来破坏性更新时可在此条目增加数据格式与破坏性标记（字段在首次使用前按版本规范确定并加测试）。
- 测试版不要写入此文件，避免正式用户看到测试更新提示。

### 2.3 `index.json`（DSH Discover 正式索引）

- 保留历史正式版本，发布新版本时追加一条，不要删除旧版本；DSH Discover 会用各版本 `engines.dsh` 计算兼容性并选择最高兼容稳定版。
- 每条记录包含 `version`、真实的 `publishTimestamp`、`source`（`npm`）和与已发布包一致的 `engines.dsh`。
- 正式索引只收录正式版。测试索引如需使用，单独维护为 `index-beta.json`，不作为 README 默认入口。
- 当前公开 `index.json` 保留 `1.0.0`、`1.1.0` 并追加 `1.1.1`，各条目的 `engines.dsh` 均为对应已发布包的真实值。`1.1.1-beta.1` 与 `1.1.0-beta.1` 测试版未写入正式 `index.json`。

### 2.4 `release-beta.json` 与测试入口

测试版使用独立清单，结构与正式清单一致，但只列测试版本。验证插件时可设置：

- DSH 插件配置 `releaseUrl`；或
- 环境变量 `OMICSDS_RELEASE_URL` 指向 `release-beta.json` 的 HTTPS 地址（本机测试允许 loopback HTTP）。

测试版更新提示仍遵守当前 DSH 的兼容性判断：兼容当前 DSH 才提示可更新；需要更高 DSH 时提示先更新 DSH。

`1.1.0-beta.1` 的测试入口（npm `beta`、GitHub Pre-release）已归档并保留作历史记录，不再代表最新版本；正式 `release.json` 保留 `1.0.0`、`1.1.0` 并追加 `1.1.1`。2026-12-31 已发布公共测试版 `1.1.1-beta.1`（npm `beta`、GitHub Pre-release）并转为 `1.1.1` 正式版；配套工具链 `1.1.1` 已在 PyPI 正式版。`release-beta.json` 保留 `1.1.0-beta.1` 与 `1.1.1-beta.1` 历史条目，测试版说明见 [release-notes-1.1.1-beta.1.md](release-notes-1.1.1-beta.1.md)，正式版说明见 [release-notes-1.1.1.md](release-notes-1.1.1.md)；`1.1.0-beta.1` 的发布记录见 [release-notes-1.1.0-beta.1.md](release-notes-1.1.0-beta.1.md)。

## 3. 正式版发布顺序

1. **冻结代码与版本**：确认下一版本号；同步插件 `package.json`、CLI `pyproject.toml` / `__version__`、Skill frontmatter、内置 Skill 副本、`toolchain` 声明；运行全量 Python 与 Node 测试、语法检查、打包内容检查与 `git diff --check`。
2. **构建并验证产物**：在干净环境构建 wheel 与 sdist；检查 `npm pack --dry-run` 的文件清单与包大小，确认没有临时文件、真实库、凭据或审计目录进入发布包。
3. **发布工具链（仅当 CLI/Skill 有变化）**：先发布 PyPI 正式版，用干净环境 `pip install omicsds==X.Y.Z` 并运行 `omicsds --version`；核对内置 Skill 版本与 CLI 版本一致。
4. **发布插件**：在 `packages/dsh-plugin` 发布 npm 正式版到默认 `latest`；在公开 npm 干净环境或独立 profile 验证安装与版本解析。
5. **GitHub Release**：打正式标签（如 `vX.Y.Z`），创建正常 Release（Latest），附发布说明与产物。
6. **更新索引与清单**：将新版本追加到 `index.json`（保留历史）；更新 `release.json` 仅加入正式版；核对与 npm/PyPI/GitHub 实际发布产物一致后再提交与推送。
7. **实机复核**：在不同 DSH 版本 / profile 上验证欢迎页、修复组件、关于页更新提示与兼容提示；记录未验证环境。

> 当前仓库没有自动发布脚本或 CI 工作流。上述步骤由维护者人工执行，npm/PyPI 认证由维护者提供；不要把凭据写入仓库或提交到日志。

## 4. 测试版发布顺序

1. **选择通道版本**：例如插件 `X.Y.Z-beta.1`（npm SemVer），以及对应工具链版本；若只改插件且现有工具链兼容，可保持工具链为正式版版本，减少测试变量。
2. **本地验证优先**：用本地目录或 `npm pack` 生成的 tarball 在独立 DSH profile 中验证；需要验证公共 registry 解析时再进入第 3 步。
3. **发布公共预发布**：
   - npm：`npm publish --tag beta`（绝不带默认 `latest`；发布前确认 `npm view omicsds-dsh-plugin dist-tags` 中 `latest` 未变化）。
   - PyPI：发布 PEP 440 预发布版本（如 `1.1.0b1`）；普通 `pip install omicsds` 不会选择预发布，测试时显式固定版本或加 `--pre`。
   - GitHub：创建对应标签/Release 并勾选 Pre-release。
4. **隔离更新清单**：写入 `release-beta.json`；可选 `index-beta.json`；不修改正式 `release.json` / `index.json`。
5. **实机验证**：用 DSH 安装指定测试版并验证更新提示、兼容提示、组件安装/修复与数据流程；记录 DSH 版本、插件版本、工具链版本和结果到 `tested`。
6. **转正式**：验证通过后发布 `X.Y.Z` 正式版并更新正式清单与索引；删除或归档测试入口；不要重用测试版本号发布正式版。2026-12-30 已完成 `1.1.0-beta.1 → 1.1.0` 转正式；2026-12-31 已完成 `1.1.1-beta.1 → 1.1.1` 转正式，测试入口保留为历史归档。

### 测试版工具链的额外检查

当前插件的工具链版本解析、`pip install` 目标构造和 `omicsds --version` 解析以 SemVer 为主。PEP 440 会把 `1.1.0-beta.1` 规范化为 `1.1.0b1`，但首次发布**带预发布工具链**前仍必须实测并补齐以下链路，否则只发布插件测试版、保持稳定工具链：

- 插件 `omicsds.toolchain.version`、内置 Skill 版本、CLI 包版本与 `omicsds --version` 输出一致或可明确映射；
- Host 能识别预发布版本并正确判断是否位于 `compatible` 范围内；
- `pip install omicsds==<测试版本>` 与 PyPI 实际版本匹配；
- Python 包元数据与 CLI 运行时版本显示一致。

## 5. 发布前通用检查

- 正式的 beta/stable 发布前都要验证 `engines.dsh` 与 `tested`；新的 DSH 预发布版本行必须显式加入范围后才能被加载。
- 若测试版包含破坏性数据格式变更：不得自动迁移真实库；发布说明标明破坏性、数据格式版本与回退方式；更新 CLI/Skill 前要求用户明确确认；更新后提供 CLI 机械迁移与 Agent 按最新 Skill 整理两种协助路径，并以校验和刷新收尾。
- 具体迁移流程与当前尚未实现的前置项见 [versioning-discussion.md](versioning-discussion.md) 第 5 节。
