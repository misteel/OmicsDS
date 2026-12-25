# 组学数据管理（工作名）

面向个人与小型团队的本地组学数据资产管理工具：区分来源数据、稳定可复用的早期产物与项目下游结果，提供可独立运行的 CLI、自动生成的 `INDEX.xlsx`、DSH 插件和数据管理 Skill。

> **状态：核心 CLI、DSH 插件（只读浏览 + 新建/登记库）与数据管理 Skill MVP 已实现；批量迁移正在推进。** 已支持复核决策门禁、按规则排除重复/残留、参考/legacy 归档和 derived 资产晋升；正式发行流程尚未完成。

## 已具备

- 多库注册表（保存在本机 SSD，不依赖数据盘在线）
- 新建空库 / 登记已有库 / 库状态查看（`library.yaml`、目录骨架、README）
- 数据集 `dataset.yaml` + `components.tsv`、自产资产 `asset.yaml` 的读取与校验
- 本地目录缓存 + 离线库缓存元数据
- `search` / `show`：按 ID、别名、论文、组件名/用途等检索，支持筛选与跨库重复提示
- 每个在线库自动生成 `INDEX.xlsx`（Datasets / Components / Derived_Assets，带筛选、冻结表头）
- 迁移 dry-run 规划：只读源目录 + 盘点清单，输出 JSON/Markdown 计划，不复制/删除源数据
- `migrate apply`：按计划把指定数据集迁入库（复制 → 逐文件 SHA-256 校验 → bundle/manifest/dataset 文档 → 原子就位，拒绝覆盖已有数据集）；支持 `datasets/public`、`datasets/own`、`references` 与 `legacy`
- **迁移复核门禁**：`--decisions <review_decisions.json>` 只放行 `verified/high` 的 `copy_all` / `copy_with_exclusions`；后者按源相对路径 glob 排除重复/残留并记录依据，未匹配任何文件的规则会报错并清理 staging；`partial/unverified`、缺失决定或 `merge_versions` 不会自动当作已验证排除处理
- **多版本数据集**：已核验的 `merge_versions` 版本组可合并为一个 dataset 记录，保留各版本文件与 `versions` / `aliases` / `merged_from_dataset_ids` 元数据，并拒绝把成员单独迁移造成重复记录
- **可复用资产晋升**（`asset add`）：把工作区中稳定的大型早期产物复制进 `derived/<asset_id>/files/`，逐文件 SHA-256 校验并写 `asset.yaml`、`manifest.tsv`、`README.md`，记录 `derived_from` / project / run / reuse_notes；源文件保留不删除
- `verify`：检查在线库的 dataset bundle、references、legacy 与 derived manifest；加 `--hash` 时重算并校验 SHA-256
- **DSH 插件**（`packages/dsh-plugin/`）：左侧栏「组学数据」页，搜索/筛选/排序本地数据集、查看详情与来源论文、离线库提示、新建/登记库
- **数据管理 Skill**（`skills/omics-data-steward/`）：本地数据核查、复用检查与项目收尾建议（不负责联网找候选数据集）

## 快速开始（开发版）

要求 Python 3.10+（开发验证使用 3.12）。依赖：`PyYAML`、`openpyxl`。

```powershell
python -m venv .venv
.venv\Scripts\python -m pip install -e .
.venv\Scripts\omicsds.exe library create --path X:\OmicsStore --name "5TB 组学主库" --role main
.venv\Scripts\omicsds.exe library status
.venv\Scripts\omicsds.exe search 示例关键词
.venv\Scripts\omicsds.exe show GSE12345
.venv\Scripts\omicsds.exe refresh
.venv\Scripts\omicsds.exe verify --hash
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

- 浏览器面板显示 `omicsds` 的本地目录：按库/来源/本地状态筛选、按列排序、查看详情与论文、多版本数据集的版本信息、提示离线库与跨库重复；
- 右上角「新建库」「登记已有库」调用 `omicsds` CLI（确认后执行，只初始化/登记，不搬数据）；
- 插件自动发现 CLI 的顺序：配置/环境变量 `OMICSDS_CLI` → 仓库 `.venv` → PATH 中的 `omicsds`。数据目录注册表默认 `%LOCALAPPDATA%\OmicsDS`（或 `OMICSDS_HOME`）。

## 数据管理 Skill

把 `skills/omics-data-steward/` 复制到 Agent 的 skills 目录（本机为 `~/.agents/skills/omics-data-steward/`），新会话即可在技能目录中看到 `omics-data-steward`。它会指导 Agent 使用 `omicsds` 做本地核查、复用检查与收尾建议；当前不执行未实现的自动移动/删除。

## 仓库边界

- 本仓库只包含程序、模板、通用文档和脱敏示例；`audit/`（私有盘点、决策记录）已被 `.gitignore` 排除。
- 不提交真实组学数据、合作项目资料、本机路径、密钥或大文件。
- 用户数据保存在各自的本地库中，由用户自行管理。

## 开发

```powershell
.venv\Scripts\python -m unittest discover -s tests -v
```

## License

MIT
