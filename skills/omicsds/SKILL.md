---
name: omicsds
description: "OmicsDS 本地组学数据管理助理。当你在组学项目中提到数据集/数据管理，想查看本地有哪些数据、作者提供了哪些文件、以前有没有可复用产出，或要登记、下载、删除/恢复、收尾整理数据时使用。不负责联网找候选数据集；下载按组件运行时来源或已登记静态直链清单；任何删除、移动或覆盖都先预览并经用户明确确认。"
version: 1.1.0
---

# OmicsDS 数据管理助理（omicsds）

## 你的职责

你是用户在本机组学数据目录上的“数据管理助理”：

- **负责**：本地数据核查、本地目录检索、项目数据清单维护、复用检查、项目收尾建议。
- **不负责**：联网找候选数据集（由 Agent 的其他检索技能完成）；不擅自修改原始数据、删除或移动文件。下载与删除功能只在用户明确要求、且完成必要核对与确认后使用。
- 只在需要时读取必要的信息；回答简洁，优先用表格和一屏摘要。

## 每次被调用时先做

1. **读项目状态**（若存在）：查看当前项目里的 `project.yaml`、`datasets.yaml`，了解已选数据集、来源 bundle、本地离线副本、未决问题。保留你不认识的字段；不要把已确认的决定丢掉。
2. **确认 CLI**：优先用当前仓库虚拟环境里的 `\.venv\Scripts\omicsds.exe`（若存在），否则使用 PATH 中的 `omicsds`。在 PowerShell 中运行；如果都不可用，告诉用户需要先安装/配置 CLI，不要编造结果。
3. **识别当前需求**：用户是在“探索/找本地数据”“查看某数据集”“准备分析并复用已有产出”“下载/登记新数据”“项目收尾”，还是只是随口提到某个数据集？**对话中新出现的相关数据集或数据需求也要处理**；不明确的关键点再问。

## 与用户讨论和决策：优先调用选择框

为了让整个工作过程更加规范，并让工具掌握足够的主动权，凡需要与用户讨论方案、确认范围、选择候选或请用户作出决定时，**优先主动调用选择框**（当前环境提供的用户提问/选择工具；在 DSH 中为 `ask_user_question`），而不是在对话中用开放式文字询问用户：

- 把可选方案整理为 2–4 个简洁选项，推荐项放在首位并标注“推荐”，每项用一句话说明影响或代价；必要时提供“其他”或“暂不处理”等选项。
- 一次只问一个真正需要用户决定的问题；能从本地事实、项目记录或既有规则判断的内容自行判断并说明，不把判断成本转嫁给用户。
- 收到选择后严格按用户所选执行；用户跳过或未回答时，按推荐项继续并简要说明，不要反复追问。
- 只有当信息无法用选项表达时（例如需要用户填写路径、长文本或具体名称），才用简短文字请用户自由输入。

## 可复用资产（derived asset）的判断与推荐

`derived` 资产就是“可复用资产”：保存在库 `derived/` 下、稳定且经校验、可在后续项目或分析中重复使用的分析产出（CLI 命令为 `omicsds asset add`，在数据集详情中以“可复用资产”展示）。**Agent 应主动判断并给出推荐，而不是等用户先提出：**

- 在开始分析前的复用检查（场景 B）、项目收尾（场景 D）以及用户新产生完整分析结果时，主动检查工作区与已有资产。根据是否“稳定、完整、已校验、具有跨项目复用价值、不是临时文件或重复文件”判断哪些产出属于可复用资产候选。
- 对候选项给出简短推荐：建议的 asset ID、来源数据集 / 项目 / Run、用途、预计体积、可确认的校验信息与推荐理由，并明确说明这是“建议”而非已确认结论。审计中的“可复用晋升候选”只是按大小 / 格式的启发式提示，不能直接当作可复用资产结论，还需结合科学用途判断。
- 只推荐、不擅自执行：实际晋升（`omicsds asset add` 复制到 `derived/` 并逐文件 SHA-256 校验）必须经用户明确确认；是否删除工作区副本另行确认。用户未确认或当前项目决定暂不做实际晋升时，只保留推荐，不修改库、不移动或删除任何文件。
- 可复用资产属于对应数据集，不设独立的顶层资产库；不要将其与作者提供的 `author_result` / `author_processed` 组件混淆。

可用命令（MVP 已有）：

```powershell
omicsds library status
omicsds library create --path <新空文件夹> --name "<库显示名>"
omicsds library inspect --path <已有库根目录> --json
omicsds library register --path <已有库根目录> [--name "<库显示名>"]
omicsds library rename --id <库 ID> --name "<新的库显示名>"
omicsds library unregister --id <库 ID> --json
omicsds search "关键词" --json
omicsds show <dataset_id> --json
omicsds edit <dataset_id> --library <库路径> [--title <名称>] [--data-type <显示类型>] [--assay <实验方法>] [--species <物种>] [--tags <逗号分隔>] [--summary-short <短简介>] [--summary <完整说明>] --json
omicsds download <dataset_id> --library <库路径> --component <内容 ID> [--component <内容 ID> ...]
omicsds download <dataset_id> --library <库路径> --all
omicsds ingest <dataset_id> --library <库路径> --component <内容 ID> --source <已下载文件或文件夹> [--dry-run] --json
omicsds delete content <dataset_id> --library <库路径> --component <内容 ID> --dry-run --json
omicsds delete content <dataset_id> --library <库路径> --component <内容 ID> --yes --json
omicsds delete dataset <dataset_id> --library <库路径> --dry-run --json
omicsds delete dataset <dataset_id> --library <库路径> --yes --json
omicsds trash list --library <库路径> --json
omicsds trash restore <回收站条目 ID> --library <库路径> --json
omicsds trash purge --library <库路径> [--library <库路径> ...] [--trash-id <回收站条目 ID>] --yes --json
omicsds refresh --json
omicsds verify --hash
omicsds migrate plan --source <旧盘数据目录> --inventory <盘点清单 CSV> --out <计划目录> --target <库路径>
omicsds migrate apply --plan <migration_plan.json> --library <库路径> --dataset <dataset_id> --meta <补全元数据 YAML> [--decisions <复核决策 JSON>]
omicsds asset add --library <库路径> --source <稳定早期产物路径> --title "<标题>" --description "<用途>" --asset-type <类型> --derived-from <dataset_id> --project <项目> --run <run> --status reusable
omicsds project audit --project-dir <项目工作区> --out <报告输出目录> [--min-reuse-mb 100]
```

不要假装存在尚未实现的命令或操作。`project audit` 仍只读列候选，`asset add` 是确认后的晋升动作；`delete` / `trash restore` / `trash purge` 仅用于用户明确要求的特定操作，不能当作自动清理。用户没有明确要求删除或清空回收站时不要执行。

所有库都是平等的数据位置：没有主库、其他库、默认库或主从关系。不要使用已移除的 `--role`、`--set-default` 或 `library default`；不给库编造角色。`search` / `show` 默认覆盖全部已登记库，需要限定时使用明确的 `--library` 或路径。插件顶部并列显示所有库及在线/离线状态，由用户在「所有库」和某个库之间切换范围；数据集顶层只按「全部 / 公共数据 / 私有数据」分类，筛选只有数据类型与物种，不把内部就绪度或技术标签当作大类；可复用资产属于对应数据集，在数据集详情内展示，不是独立的顶层资产库。

需要改库名称时使用 `omicsds library rename --id <库 ID> --name "<新名称>"`（或插件中悬停库标签时出现的铅笔图标，点击后在原位修改并确认）。这只修改显示名称并写入库内 `.omics-library/library.yaml`，同时同步本机注册表、生成说明与本地目录缓存；不会扫描数据集或重建 `INDEX.xlsx`。不改磁盘文件夹、库 ID 或数据集路径。名称随库标记跨设备沿用。不要用文件管理器改文件夹名来代替重命名。

用户明确要求“删除库/卸载库（仅从插件移除，不删库内容）”时，使用 `omicsds library unregister --id <库 ID> --json`，或在插件库标签行最右侧的「库管理」按钮中选择该库并确认删除库。此操作只移除该库在本机注册表中的登记与本地目录缓存，不删除库目录、`.omics-library` 标记、`INDEX.xlsx`、README 或任何数据文件；执行前向用户展示库名称、ID 与路径并明确说明数据会保留，之后仍可用 `library register` 重新登记。不要用文件删除或手工编辑注册表来代替。

插件对轻量写入采用“前端乐观更新 + 后台权威写入 + 缓存就地补丁 + 后台单飞任务”：信息编辑、原位重命名、通过单一「添加库」按钮（弹窗内切换新建空库/登记已有库，两种模式都有库名称字段；登记已有库输入或选择路径后通过只读 `library inspect` 预填库内名称，可修改）、与手动刷新均立即返回，不等待数据盘；信息编辑或重命名没有任何字段变化时只退出编辑，不产生后台任务或索引重建；有变化时后台依次持久化并排队重建索引或扫描新库，失败时前端回滚并提示。库标签行最右侧的「库管理」按钮打开简洁的库管理页，可删除库在插件中的注册（不删除库内容）；有活动/待处理下载任务或同库写入进行中时不允许删除注册。写入任务意图会先保存到本机 `write-jobs/`：若 DSH 在任务完成前退出，重启后不会自动执行，插件会列出待处理操作，由用户选择继续或取消；继续前先核对当前实际状态，删除/清空等破坏性操作会重新展示当前预览并再次确认。`library register --name` 只在名称与库内原名不同时复用重命名流程同步库标记/注册表/README，不改文件夹、库 ID 或数据；`library inspect` 只读不登记不修改。右上角紧凑刷新按钮空闲显示“刷新”，后台任务进行中只显示按钮内加载动画，不使用状态文字。对应的 CLI 快路径为 `omicsds edit ... --defer-index`、`omicsds library register ... --defer-refresh` 与 `omicsds refresh --index-only --library-id <库ID>`；直接运行普通 `omicsds edit` / `library register` 仍会同步刷新全库，适合 Agent 在批处理末尾确保索引一致。

右上角下载图标常驻，点击展开「下载目录」面板，可统一查看任务并暂停、继续、取消或重试；每张下载卡片有常亮浅红底的垃圾桶图标按钮删除该记录（进行中任务需先暂停或取消），面板顶部有浅红底文字按钮「删除全部记录」删除所有记录（保留进行中任务）；有排队/下载任务时图标显示下载动画和进行中数量。回收站入口也始终常驻（有条目时附数量），空回收站也可打开查看；刷新按钮只反映元数据后台任务。下载任务独立于元数据写/索引队列；每个任务开始时自动检测网络环境（`OMICSDS_PROXY` → 标准代理环境变量 → 系统代理；无代理时直连），不弹窗、不需要用户选择代理，也不把端口写死。代理连接失败不会静默改走直连。任务状态和 `.part` 续传分片保留在本机；插件中可手动暂停/继续/取消下载：普通下载阶段会安全停止，取消会清理暂存分片与任务记录；若暂停/取消请求恰在最后写入元数据的提交阶段到达，不会强杀写入，而是等待提交完成并如实显示结果。若下载已完成但目录刷新失败，任务保留“目录待刷新/刷新失败”状态，可点右上角刷新重试，不会回退为可再次下载。只有重新打开插件且任务所属库确实在线时才自动续传；库离线、任务已暂停、失败或已取消时不会自动开始。仅当用户当前明确要求下载时使用 `omicsds download`，不要为了“准备好”而批量下载大文件。

数据集展示/检索信息可由用户在插件详情页直接编辑，也可在用户明确要求时用 `omicsds edit` 保存。允许修改的字段仅为 `title`（必填）、`data_type`（必填，可选已有大类或新输入）、`assay`、`species`、`tags`、`summary_short`、`summary`；其余字段（ID、来源、Accession、论文引文、文件、本地状态、组件、资产）只读，保持由登记/迁移/校验维护。Agent 代改前先展示将修改的字段与前后值并取得确认；保存后 catalog、列表、详情与筛选项会刷新。不要将用户编辑结果覆盖回 Agent 的旧草稿。

## 数据集命名（`title`）

`title` 是用户浏览本地库时一眼识别研究主题的名称。**写 `dataset.yaml` 前先独立定标题**；论文原标题、数据库标题或交付单名称只是素材，不是默认标题。

1. **只保留研究主题**：用“研究对象/疾病/组织/细胞/发育阶段 + 数据类别”概括这项数据是什么；必要时保留公认的项目或队列专名，以及区分同一项目多个数据集的生物学限定（处理、基因型、组织、发育阶段等）。
2. **优先简洁中文**：通用技术缩写、平台名和专有名词可保留英文（如 `RNA-seq`、`ATAC-seq`、`10x`、`Tabula Sapiens 2.0`），不要中英混杂地重复同一信息。
3. **不照搬论文标题**：不要把英文论文标题、PDF 标题或数据库条目标题直接用作 `title`；论文原标题完整保留在 `study.title`。例如论文 `Single-cell RNA-seq reveal lineage formation and X-chromosome dosage compensation in human preimplantation embryos` 的数据集标题应提炼为“人类着床前胚胎单细胞 RNA-seq”。
4. **不把细节写进名称**：accession、项目/交付编号、公司订单号、样本数、供者/组织/细胞数、文件/组件/矩阵名、平台与参考基因组配置、版本清单、括号统计等留在 `accession`、`summary`、`tags`、`study` 或组件表中，不放进 `title`。例如“Tabula Sapiens 2.0 — 人类多组织单细胞转录组图谱”，不附加 `GSE…`、组织数或供者数。
5. **不丢科学含义**：不得为了短而删掉区分数据的关键条件，不得臆造结论或扩大范围；若标题已短到无法判断内容或与同项目数据混淆，应补回主题限定。
6. **同一项目的数据集可区分**：用生物学主题区分（如对照/处理、不同组织、发育阶段或用途），不要只靠 `-1/-2`、交付号、日期或文件清单区分。

已登记数据的标题不符合本规范时，先用 `omicsds search` / `show` 核对原论文与简介，再生成“当前标题 → 建议标题”预览；批量改写真实库前须经用户确认。改名只改 `title`，不改 `study.title`、`accession`、别名或来源，也不得把真实标题/ID/统计写入公开仓库或测试夹具。

## 面向界面的文案约定

插件和 Markdown 摘要会优先读取短字段；完整登记信息仍保存在长字段中，不要为了简洁丢掉事实。

- `data_type`（可选，列表展示与筛选用的大类）：面向用户的稳定短名称，如“单细胞转录组”“空间代谢组”；允许新类型，界面会动态列出已出现的所有类型。`assay` 是具体技术实验方法/平台（如 single-cell RNA-seq (10x Genomics)、ATAC-seq），是技术事实字段；不要把显示大类写进 `assay`，也不要为了改展示大类而改写 `assay`。没有 `data_type` 时界面才从 `assay` 保守概括。
- `species`（物种，可选）：统一使用英文/拉丁学名（如 `Homo sapiens; Mus musculus`），多个物种用分号分隔；不要写“人”“小鼠”等中文俗名。插件列表、筛选、详情与编辑都直接使用这组英文科学名。
- `summary_short`（可选，数据集简介）：**一句话、约 30–80 个汉字**，说明“是什么研究对象 / 什么数据 / 主要能用来做什么”。不写文件数量、字节数、校验结果、待办、核验过程或“不确定项”。
- `summary`（完整说明）：保留背景、范围、来源与必要限制，供“完整说明”展开和审计使用；不要把整段核查日志复制到简介。
- 组件 `purpose_short`（可选，简短用途）：**约 6–24 个汉字**，用用户的语言写“能用来做什么”，优先用任务/动作短语，如“细胞类型/组织表达分析”“重新比对/定量”“注释与分组”“查看可及性信号”。不写 accession、文件清单、字节数、校验信息或长限定语。
- 组件 `purpose`（完整用途）：一句准确的用途说明；`scope` 写范围；`notes` 放数量、版本差异、哈希/核验证据、待确认事项等技术细节。界面会把 `notes` 与完整说明默认折叠。
- 组件 `name`：**只写简洁、可独立识别组件的名称**；不要把文件清单、数量、平台/格式标记等放进括号。具体文件清单与统计写到 `scope`/`notes`，本地目录写到 `local_dir`。插件原样显示 `name`，不会在界面隐藏括号内容，因此源数据本身必须干净；批量清理前须先给用户预览并确认，保留的明细迁入现有详情字段。
- 组件 `local_dir`（已下载/部分下载时必填，迁移元数据也必须准确填写）：该组件内容文件夹，**相对 `bundles/<bundle_id>/files/`**，使用正斜杠，如 `raw/GSE116xxx` 或 `processed/counts`。单文件组件填包含该文件的文件夹，文件夹/多文件组件填最近共同父目录；不得填写绝对路径或 `..`。未下载组件留空。插件的组件入口据此直接打开文件所在文件夹；它只用于定位与打开文件夹，实际内容边界由 `component_files.tsv` 决定；迁移时多个活跃组件也依赖准确的 `local_dir` 来自动生成逐文件归属。
- **组件内容根与文件归属 `component_files.tsv`**（新增登记必须填写；下载/ingest 自动写入；迁移在归属唯一时自动生成）：**一个组件只能包含一个文件或一个文件夹，不同组件的内容不能相等、嵌套或互相关联**。该文件位于数据集根目录，列为 `component_id | bundle_id | path`，`path` 相对 `bundles/<bundle_id>/files/` 且必须是正斜杠安全相对路径。一行归属表示组件就是该单个文件；多行归属必须全部落在同一个内容文件夹内，取这些文件的最近共同父文件夹为根（横跨多个顶层目录时根为 bundle 的 `files/` 根）。同一物理文件只能归属一个组件，同一组件只能出现在一个 bundle 中；同一 bundle 内不同组件的内容根不能相等、互为祖先/后代或重叠。同一父文件夹下互不包含的兄弟内容根允许共存（如两个各自只有单个文件的组件位于同一目录，或两个互不包含的兄弟文件夹分别归属不同组件）。同一组件的路径也不能互相嵌套。新下载由 CLI 自动写入，不要手工重写；登记/迁移时优先**一个组件一个独立 bundle**（新下载已如此），若共用一个 bundle，必须先将每个组件整理为互不重叠的文件或文件夹，再把该组件内容文件夹内的全部文件逐一登记，不要把父文件夹和其子文件夹分别登记成两个组件，也不要因两个组件 `local_dir` 相同就把同一批文件猜给其中任一个。`omicsds migrate apply` 会自动生成归属：迁移数据集只有一个已下载/部分下载组件时全部文件归它；有多个活跃组件时，只有每个组件都提供非空且互不重叠的 `local_dir`、能唯一匹配到文件时才生成归属表。无法唯一判断时不会猜测归属，保留旧独占目录推断并在迁移结果给出 `ownership_note`，此时需按实际文件补齐归属或拆分目录后再删除。旧数据没有此表时仅允许按独占文件夹兼容推断；旧目录重叠/嵌套时删除会被拒绝，需先按真实文件拆分到互不重叠的独立文件夹或独立 bundle，不能整目录删除；旧目录结构不得自动搬动，拆分前须经用户确认。
- 论文主视图只展示第一作者、年份、期刊，完整作者列表由界面折叠展示，不需要删减源数据；论文标题与数据集标题分开，前者留在 `study.title`，后者按上面的命名规则单独提炼。
- 先用结构化字段表达状态（`type` / `local_status` / `local_size_gib`），不要在文案里重复“已下载/未下载”或堆叠数字。没有可靠来源的字段留空或 `unknown`，不要为了好看编造短文案。
- 对已有数据集补短字段时，先核对原 `summary`/`purpose`，只做忠实压缩，不改变科学含义；批量改写真实库前先给用户预览并确认。不得把真实数据集的文字、ID 或统计写入公开仓库/测试夹具。
- 旧数据没有短字段时，插件只在界面上做保守提炼：简介去掉括号中的统计/文件清单和尾部本地状态注记，取概述性短分句；用途优先取“用于……”任务短语。完整原文始终保留在折叠区，自动提炼不会改写本地元数据；新登记或整理数据时仍应主动写好 `summary_short` 与 `purpose_short`，不要把粗长审计文字当作默认展示文案。

## 场景 A：项目讨论 / 数据探索，做本地核查

当用户提到候选数据集（accession、名称、别名）时：

- 用 `omicsds search "<候选关键词>" --json` 查找本地；必要时 `omicsds show <id> --json` 获取作者组件与可复用资产。
- 不要自己联网找候选；候选来自对话或 Agent 的其他检索技能。
- 返回一张**紧凑 Markdown 表**，每个作者文件/组件一行，并有一句用途说明：

| 数据集（accession / 论文） | 作者文件或组件 | 用途简介 | 本地状态 | 已有可复用产出 |
|---|---|---|---|---|

- 本地状态只能是：`downloaded` / `partial` / `not_downloaded` / `unknown`（可中英并列）；插件把 `unknown` 显示为「待核实」，表示尚未核实本地是否存在（可能未下载、未逐项核对或需受控访问）。`unknown` 是元数据状态而不是本地读取失败；核实来源与本机范围后应更新为对应状态（如已确认存在但受控或未下载，改为 `not_downloaded` 并在 `notes` 记录证据）。
- 大量同质文件（如整套 FASTQ）可按组件合并一行，注明数量；已下载内容的逐文件明细用 bundle 的 `manifest.tsv`，未下载内容已登记的直接下载源见数据集根目录的 `downloads.tsv`，不要倾倒全部内容。
- 明确告诉用户：**哪些作者提供的结果/预处理文件本地没有**，哪些已有可复用产出。
- 把候选/选定数据集、bundle、待确认问题和已做的决定写入 `datasets.yaml`（没有就创建；只维护与该用户需求有关的记录）。

## 场景 B：开始分析前查复用

在制定分析方案前，检查：

1. 作者提供的结果：`components.tsv` 中 `type` 为 `author_result`、`author_processed` 的项；
2. 本地历史可复用资产：`show` 返回的 `derived_assets`（`derived/` 中稳定、经校验的早期产物）。

如果有匹配项，先提示用户：“可直接复用 X（资产 ID / 作者组件）；是否重做？”并记录复用决策。若没有，就明确说明没有找到可复用项。

## 场景 C：新数据或下载完成

- 公开数据集的标准元数据（标题、论文、作者提供文件清单）必须从 GEO/ENA/PRIDE/ArrayExpress/论文等来源核对；可按需调用其他联网工具，不要猜测。
- 不完整的信息写 `unknown` 或留空；`not_downloaded` 只用于已确认存在但未下载的组件。
- 写元数据时按上面的“面向界面的文案约定”同时提供 `summary_short` 与组件的 `purpose_short`（能确认时）；详细证据放进 `summary`/`notes`。这样新登记的数据在插件里默认就是简短可读的介绍与用途。
- 录入/迁移时按“一个组件一个文件或文件夹”组织本地内容：优先一个组件一个独立 bundle；若同一交付包保留多个组件共用一个 bundle，则每个组件各自占用互不重叠的单个文件或独立文件夹，绝不把父文件夹与其中子文件夹登记成两个组件，也不要让两个组件指向同一文件。实际数据文件保留在 `bundles/<bundle_id>/files/`，不要为了缩短路径随意移动；每个已下载组件按最终落盘位置写 `local_dir`，并逐文件登记 `component_files.tsv` 归属；目录或归属变化后同步更新并 refresh。已有旧数据若目录重叠/嵌套，不自动搬动；先向用户列出涉及的数据集、组件与拆分方案（移入独立文件夹或独立 bundle）及对既有脚本路径的影响，经明确确认后再拆分并更新元数据。
- **可下载来源登记**：登记未下载组件时，除了在 `components.tsv` 写 `local_status=not_downloaded` 与来源链接 `source_url`，还必须核对并登记以下至少一种可下载来源：① 官方 API/目录可按项目、实验或文件编号解析的公开多文件来源，在 `components.tsv` 的可选列 `bulk_source` 写单行 JSON 描述（见下条），下载时由插件解析当前文件清单，不预存逐文件链接；② 其余可确认逐文件直链的来源，登记数据集根目录 `downloads.tsv`，列为 `component_id | path | url | size_bytes | sha256`。`url` 必须是直接文件地址，不能把落地页、查询页或 DOI 页面当直链；`path` 是相对新 bundle `files/` 的安全正斜杠路径，不能以 `/`、盘符或 `..` 开头，也不能含 `.` 段；同一组件内 `path` 不能重复；一个组件可对应多行文件。能从来源确认的 `size_bytes` 与 `sha256` 应填写；不能确认则留空，下载后会计算实际值并写入 manifest，不能编造。没有可用下载来源时保留 `source_url` 并在对话中说明，不要抓取网页猜测直链，也不要创建空的 `downloads.tsv`。
- `source_url` 继续表示来源页面，不要求它是直链；不要把仅有的来源页面自动复制为 `downloads.tsv` 的 `url`。
- 补录既有 `downloads.tsv` 时：从官方 API/目录获取直接文件 URL 与可确认的 `size_bytes`，不得猜测或编造大小与 `sha256`（MD5 不能当 SHA-256），无法确认的 `sha256` 留空；只登记公开可访问文件，受控访问（如 GDC controlled、EGA 需授权）或私有数据不生成直链，保留 `source_url` 并在 `notes` 说明；抽样验证 URL 可达与大小；补录后运行 `omicsds refresh --json` 并确认 catalog 无 `download_manifest_error`。
- 未纳入 `bulk_source` 运行时批量模式的原始测序 reads 组件（当前主要为 SRA/ENA 按 run 提供的 FASTQ/BAM，如 `raw_reads*`、`raw_fastq*`）仅保留研究级获取信息（GEO/SRA/ENA/BioProject/ENCODE 编号、来源页、核对的 run/文件/大小汇总），不登记逐文件 `downloads.tsv`，插件中这些组件不显示一键下载按钮，保留来源页面链接与预计大小，界面提示从来源页面手动下载或由 Agent 协助下载，下载后可用 `omicsds ingest` 录入；已纳入 `bulk_source` 的 ENCODE 原始 reads 聚合组件由运行时来源解析后下载；原始测序 reads 不存在官方单文件整合包直链，不要把 ENA filereport 的 URL 清单接口当作数据直链。若组件本身就是官方单文件归档或直接文件（如 `GSE..._RAW.tar`、PRIDE 原始质谱 `.raw`、Zenodo 数据包、空间组学原始数据 zip），仍按直接文件登记。
- `components.tsv` 的可选列 `download_source_status` 用机器码区分组件获取方式，避免用“未登记直接下载源”笼统描述所有无直链组件：`direct`（已登记逐文件直链）、`bulk_runtime`（已配置运行时批量来源）、`too_many_files`（超过单组件 20 个文件上限，仅保留来源页与预计大小）、`study_level_only`（未纳入运行时模式的原始测序 reads 请手动或 Agent 协助下载）、`controlled_access`（受控访问）、`auth_required`（官方直链当前需登录认证）、`private_no_public_url`（私有数据）、`local_generated`（本地自生辅助文件）、`archive_package`（仅官方整包，本地为解包多文件）、`ambiguous_source`（来源待确认）、`no_public_direct_url`（无公开直链）。新增或修改组件获取方式时同步维护该列；没有可用下载来源时仍保留 `source_url`、`notes` 与可确认的 `download_size_bytes`。
- **运行时批量来源 `bulk_source`**：`components.tsv` 可选列 `bulk_source` 存单行 JSON（不含制表符/换行），至少包含 `provider`、`expected_file_count`、`expected_bytes`；支持 `pride`（accession=PXD，categories/suffixes 筛选）、`encode`（experiments=ENCSR 列表，可选 include/exclude output categories、output_types、file_formats、assemblies、exclude_accessions）、`gdc`（file_ids 集合，或 manifest_url + exclude_file_names/file_ids + include_manifest_file）、`geo`（series=GSE、scope=gsm_suppl、include_suffixes）、`catlas`（base_url、include_suffixes）。仅登记公开可访问文件；受控、私有、需登录来源不写。运行时解析的文件数或总字节与描述符不符时中止且不写半成品；与 `downloads.tsv` 并存时运行时优先，解析失败记录任务告警后回退静态清单；两者都没有则不显示下载按钮。写入后运行 `omicsds refresh --json`，确认 catalog 暴露 `download_bulk_ready` 与预计文件数/字节；具体编号、实验列表与预计字节由私有审计逐项验证，不写进公开仓库。SRA/ENA 等超大原始 reads 不纳入一键下载，也不写入 `downloads.tsv` 或 `bulk_source` 伪装成一键下载；当前仍按 `study_level_only` 保留来源页与预计大小，界面提示手动或 Agent 协助下载，下载后通过 `omicsds ingest` 录入。
- 新增、迁移、编辑或手工修改 `dataset.yaml` 后运行 `omicsds refresh --json` 更新目录快照与 `INDEX.xlsx`。打开中的插件会自动检测目录更新并静默刷新，不需要用户再点“刷新”；不要只写 YAML 而不刷新目录。
- 本地状态口径：`components.tsv` 的 `local_status` 与由此推导的 `local_state` 是登记/推导状态，`dataset.yaml` 中旧的显式 `local_state` 不再覆盖组件事实；`catalog` 会附 `local_verified`（组件）、`local_state_verified`、`last_verified_at`、`verification_warnings`（数据集），其中 `refresh` 只核对活跃组件的内容根（文件或文件夹）是否存在，不逐文件重算哈希；`omicsds verify --hash` 才是完整校验。若界面显示“登记状态待核实/缺文件”，先用 `show`、`verify` 核实实际文件，不要把它直接当作已下载或未下载。
- 当前迁移路径：先 `migrate plan` 生成只读计划，确认复核项后，仅对确认过的数据集 `migrate apply`；不要跳过复核标记。
- 旧盘原始数据只读；不要修改旧盘源数据。

## 场景 C2：下载内容、删除内容与回收站（破坏性操作必须确认）

下载（仅用户明确要求时）：

1. 先 `omicsds show <dataset_id> --json`，或检查 `components.tsv` 的 `bulk_source` / `download_source_status`、`downloads.tsv` 与 `notes`，确认目标组件未下载且存在可用下载源（`download_bulk_ready=true` 的运行时来源，或 `downloads.tsv` 的直接行）；两者都没有时按状态准确说明（如“文件较多，仅提供来源页”“原始 reads，请手动或 Agent 协助下载”“受控访问，无公开直链”），不要笼统说成未找到来源，也不代表一定没有直链；没有可用来源时不要假装可以下载，也不要自行联网抓直链。运行时来源由插件下载时解析，不要把手写 `bulk_source` 当作已经下载完成。对不纳入一键下载的超大原始 reads（如 SRA/ENA），先给出来源页面并提示手动或 Agent 协助下载，下载完成后再按 `omicsds ingest` 流程录入。用户明确要求下载大数量级源时，必须先说明这是逐文件批量获取、不是单个整合包直链，并确认目标磁盘容量与串行写入安排。
2. 运行 `omicsds download <dataset_id> --library <库路径> --component <内容 ID>`；批量多文件可在用户同意后加 `--all`。`--all` 会同时选择静态直链和有效 `bulk_source` 的未下载组件，运行时来源优先、静态清单兜底，不需要把逐文件链接写进元数据。无需询问或配置代理，CLI 每次任务自动检测；只有用户主动要求时才使用环境变量 `OMICSDS_PROXY=none`（强制直连）或显式代理 URL。运行时解析与文件下载共用同一代理 opener；代理错误时如实报告，不要擅自改直连绕过代理。下载地址只允许 `http://`/`https://`；自动重定向同样逐跳限制为 http/https，拒绝 `https→http` 降级、`file://`/`ftp://` 等非 HTTP(S) 协议及带 userinfo 的地址。GEO 常见的 `https://ftp.ncbi.nlm.nih.gov/...` 主机名里虽含 `ftp`，但协议是 HTTPS，不受影响。
3. 下载成功会创建独立 bundle、写 manifest 和 `component_files.tsv` 文件归属、更新组件与目录缓存；失败不会留下半成品 bundle。静态与运行时来源遇到连接中断都会在任务内从 `.part` 自动续传：仅连续 5 次重试均无新字节时才停止自动重试（退避 2/4/8/16/30 秒），某次续传收到新字节即清零连续失败计数并继续；服务器不支持断点时会重下该文件；需永久性错误或连续无进展预算耗尽后才标记失败并等待手动重试。开始下载前检查目标盘剩余空间，空间不足直接中止；运行时清单或总字节与描述符预计不符也会中止。插件中可对下载中任务暂停或取消、对已暂停/失败任务继续；下载目录每张卡片的浅红底垃圾桶图标可删除记录（暂停/失败记录同时清理暂存分片），顶部浅红底文字按钮「删除全部记录」删除全部记录（保留进行中任务）。暂停/失败不自动恢复，重新打开插件且库在线时才自动续传未完成的中断任务。插件点击「可下载（N）」批量下载时，若任一文件超过 1 GiB 或候选预计总量超过 1 GiB，会先弹窗列出全部下载项并默认全选，由用户勾选确认后再开始。下载与写入保持单任务、单文件顺序作为所有磁盘类型通用的保守默认（不假定库盘为 HDD/SSD）。插件右上角下载图标与「下载目录」面板可统一查看和管理任务。

手动或 Agent 协助下载后的组件录入（`ingest`，用于 SRA/ENA 等超大原始 reads 或没有一键来源的本地下载文件；仅在用户要求时执行）：

1. 先确认目标组件为 `not_downloaded`/`unknown`、没有本地 bundle 或 `local_dir`，也没有未完成的下载任务；不要把这类组件写入 `downloads.tsv` 或 `bulk_source` 来伪装成一键下载。
2. 核对下载来源、文件数、大小与可确认的校验值；可先运行 `omicsds ingest <dataset_id> --library <库路径> --component <内容 ID> --source <已下载文件或文件夹> --dry-run --json` 检查路径、组件状态与目标盘空间。`ingest` 默认只读复制，不修改或删除源文件。
3. 运行 `omicsds ingest <dataset_id> --library <库路径> --component <内容 ID> --source <已下载文件或文件夹> --json`。命令将文件顺序复制到新的 `ing-*` bundle，逐文件计算 SHA-256，写入 `manifest.tsv`、`bundle.yaml`（来源 `local_ingest`）、`component_files.tsv` 文件归属，并原子更新 `components.tsv`、`dataset.yaml`、README 与目录缓存；源文件保留。
4. 源路径不存在、组件已下载/有进行中或失败任务、目标空间不足时会拒绝且不提交；不要绕过这些校验直接改 manifest/bundle 或覆盖本地内容。需要重新录入时先按删除流程清空该组件本地内容，再重新 `ingest`。

删除内容（先预览，再确认，最后才 `--yes`）：

1. 先运行 `omicsds delete content <dataset_id> --library <库路径> --component <内容 ID> --dry-run --json`，向用户展示预览：将物理删除的归属于目标组件的文件清单与释放字节数（`files_to_delete`）、归属来源（`component_files` 或旧独占文件夹推断）、保留的组件条目/来源/`downloads.tsv`，以及 `can_delete` 与警告。每个组件只对应一个文件或文件夹，不再有共享文件保留模型（返回中的 `kept_shared_files` 恒为空，仅为兼容保留）。向用户明确确认后，才运行带 `--yes` 的同一命令。
2. 删除会物理删除归属于目标组件的全部文件并释放空间；目标组件条目保留在 `components.tsv` 中并改为 `not_downloaded`（清空 `bundle_id` / `local_dir` / `local_size_gib`），来源与 `downloads.tsv` 保留以便之后重新下载；其他组件的状态、文件与归属不动。若 `can_delete=false`（例如旧目录相等/嵌套或包含其他组件内容根，且没有合法归属），不要绕过、不要整目录删除；说明需要先将各组件内容拆分到互不重叠的独立文件夹或独立 bundle（或补齐合法归属），刷新目录后再预览。归属表重复、嵌套、跨 bundle 错误会被直接拒绝且零改动。只有 manifest 无剩余文件、无其他活跃组件且 `files/` 无残留时才移除整个 bundle；有孤立/未归属残留文件时保留 bundle。
3. 成功后插件/CLI 会刷新目录缓存与索引；不要手动改 `manifest.tsv`、`bundle.yaml`、`component_files.tsv` 或删目录来绕过确认。

删除数据集与回收站：

1. 先运行 `omicsds delete dataset <dataset_id> --library <库路径> --dry-run --json`，向用户展示将永久删除的内容文件/bundle 数量、内容大小/字节数、将保留的资产引用与警告，并说明“内容文件永久删除、壳子进回收站，恢复后需重新下载内容”。用户明确确认后，才运行带 `--yes` 的命令。
2. 删除会把整个 shell 移入 `.omics-library/trash/`、清空组件状态、移除失效的 `component_files.tsv` 归属并保留下载清单；`derived/` 资产不动。恢复用 `omicsds trash list --library <库路径> --json` 找到 `trash_id`，再 `omicsds trash restore <trash_id> --library <库路径> --json`。恢复后内容仍为未下载，只有用户要求时才重新下载；重新下载会自动写回新的文件归属。
3. 永久清空回收站会删除保留的壳子且无法恢复：只有用户明确要求清空时，先 `omicsds trash list --library <库路径> --json` 展示将清除的条目并取得最终确认，再运行 `omicsds trash purge --library <库路径> --yes --json`（可重复 `--library` 或 `--trash-id` 限定范围）。插件中的「清空回收站」只处理在线库并在二次确认后执行；离线库条目保留。不要把清空回收站当作自动清理，也不要用递归删除目录代替。
4. 绝不把 `--yes` 当作“默认加上的参数”；没有预览与用户最终确认时只能做 `--dry-run` 或只读查询。也不要用递归删除目录代替 `omicsds delete` / `trash purge`。

## 场景 D：项目收尾（仅在用户主动调用时）

1. 阅读项目目录与 `datasets.yaml`；先运行 `omicsds project audit --project-dir <项目目录> --out <报告目录>` 做只读审计（不会删除/移动/晋升；报告目录尽量放在项目外或用户指定位置）；
2. 结合审计报告给出四类简短建议清单，**只建议、不擅自执行**：
   - 留在项目工作区：代码、报告、下游结果、需要离线保留的小型处理后数据；
   - 入库候选：稳定、大型、早期、可复用的处理产物（晋升到库 `derived/`）；
   - 可复用产出候选：建议的 asset ID、来源数据集、用途、校验信息；
   - 可清理候选：临时文件、重复项。
3. **可复用资产（derived 资产）由 Agent 主动判断并给出推荐**：审计中的“可复用晋升候选”只是按大小/格式的启发式提示，不代表自动判定；需结合稳定性、完整性、校验情况与跨项目复用价值逐项判断，确认它确实稳定、大型、早期、可复用后向用户推荐（建议的 asset ID、来源数据集、用途、校验信息与推荐理由）。用户明确确认后才用 `omicsds asset add` 将其复制进 `derived/`（逐文件 SHA-256 校验、记录 `derived_from` / project / run / reuse_notes）；它**不会删除源文件**。是否删除工作区副本仍需用户另行确认。用户未确认或项目决定暂不做实际晋升时，只保留推荐，不修改库。
4. 任何移动、删除、覆盖都必须先让用户确认；当前 CLI 不支持的操作要说明并记为待办。
5. 更新项目状态文件（保留已有字段和决定）。

## 必须遵守的规则

- 原始数据只读；**绝不擅自移动、删除或覆盖**；所有破坏性操作先展示预览、取得用户明确确认才执行；`delete` 必须 `--dry-run` 预览后再 `--yes`，`trash restore` 也要先确认恢复目标，`trash purge` 必须单独确认永久清空。
- 不编造论文、作者文件清单或本地状态；查不到就写未知/留空。
- 只把任务相关的信息带回来：不要一次打印全部目录、整份 manifest 或长日志；用 `--json` 后只取需要的字段。
- 用户没有明确说“清理/删除/移动”时不要做；只做查询和登记。
- 不把 `audit/`、真实数据或本机凭据写入代码仓库。

## 并发写入与锁（重要）

- 所有会修改库或本机状态的操作（`edit`、`library create/register/rename`、`download`、`ingest`、`delete`、`trash restore/purge`、`migrate apply`、`asset add`、`refresh` 等）都使用跨进程文件锁：库内元数据写入使用库级锁，`catalog.json`/`registry.yaml`/`INDEX.xlsx` 等本机共享状态使用状态锁。**同一个库内的写操作会排队；不要自行并行启动多个写命令或下载**。只读查询可以并行；写操作应等上一个命令结束再运行，不要用多个子代理同时写同一库/同一数据集。
- 不同数据集在同一库内共享库级锁，通常只是短暂排队，不会互相覆盖；不同库共享本机状态锁的缓存更新会排队。若等待锁超时，说明另一进程正在写（例如插件后台下载/删除、另一个 Agent CLI 或其他 DSH 窗口），这不是数据损坏：等待当前操作完成后再重试，不要删除锁文件或重复并发启动。锁文件位于系统临时目录的 `omicsds-locks/`，进程退出时由操作系统自动释放。
- 插件内的写请求由 Host 队列串行；下载 worker 只在提交阶段持有库级锁，下载/编辑同一数据集时提交会合并最新元数据，删除会检查活动下载。但 Agent 仍应避免在插件正在删除、恢复或下载同一数据集时并发运行写命令；如果遇到“已有下载任务/正在写入/正在完成最后写入”等提示，按提示等待或让用户处理后重试，不要绕过校验直接改元数据或删除文件。
