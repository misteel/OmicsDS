import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skillDir = path.join(root, 'skills', 'omicsds');
const skillPath = path.join(skillDir, 'SKILL.md');

assert.ok(fs.existsSync(skillPath), 'skill should live under skills/omicsds/SKILL.md');
assert.equal(fs.existsSync(path.join(root, 'skills', 'omics-data-steward')), false, 'old skill directory should be removed');

const skill = fs.readFileSync(skillPath, 'utf8');
assert.match(skill, /^---\r?\nname: omicsds\r?\n/, 'skill frontmatter name should be omicsds');
const pluginManifest = JSON.parse(
  fs.readFileSync(path.join(root, 'packages', 'dsh-plugin', 'package.json'), 'utf8'),
);
// CLI and Skill are released together as a toolchain at toolchain.version.
// The plugin has its own version and declares which toolchain versions it can
// work with through omicsds.toolchain.compatible, so a plugin-only update does
// not force users to reinstall an unchanged CLI/Skill.
const toolchain = pluginManifest.omicsds && pluginManifest.omicsds.toolchain;
assert.ok(toolchain && typeof toolchain.version === 'string' && /^\d+\.\d+\.\d+$/.test(toolchain.version),
  'plugin manifest should declare omicsds.toolchain.version');
assert.ok(typeof toolchain.compatible === 'string' && toolchain.compatible.trim(),
  'plugin manifest should declare omicsds.toolchain.compatible');
const toolchainVersion = toolchain.version;
assert.match(skill, new RegExp(`^version:\\s*${toolchainVersion.replace(/\./g, '\\.')}\\s*$`, 'm'),
  'skill frontmatter version should match the toolchain version');
assert.match(fs.readFileSync(path.join(root, 'pyproject.toml'), 'utf8'),
  new RegExp(`^version = "${toolchainVersion.replace(/\./g, '\\.')}"$`, 'm'),
  'CLI package version should match the toolchain and Skill version');
assert.match(fs.readFileSync(path.join(root, 'src', 'omicsds', '__init__.py'), 'utf8'),
  new RegExp(`^__version__ = "${toolchainVersion.replace(/\./g, '\\.')}"$`, 'm'),
  'CLI runtime version should match the toolchain and Skill version');
assert.equal(
  fs.readFileSync(path.join(root, 'packages', 'dsh-plugin', 'skill', 'omicsds', 'SKILL.md'), 'utf8'),
  skill,
  'bundled Skill should stay byte-identical to skills/omicsds',
);
assert.ok(skill.includes('## 与用户讨论和决策：优先调用选择框')
  && skill.includes('ask_user_question')
  && skill.includes('优先主动调用选择框')
  && skill.includes('推荐项放在首位'), 'skill should instruct proactive selection-box questions with a recommended option');
assert.ok(skill.includes('## 可复用资产（derived asset）的判断与推荐')
  && skill.includes('Agent 应主动判断并给出推荐')
  && skill.includes('只推荐、不擅自执行')
  && skill.includes('必须经用户明确确认'), 'skill should guide reusable asset recommendations without automatic promotion');

// Plugin <-> conversation hand-off contract for newcomers:
// the recommended path is plugin library first, then /omicsds migration,
// then visual management back in the plugin.
assert.ok(skill.includes('## 与插件配合的默认路径')
  && skill.includes('新手推荐顺序')
  && skill.includes('在插件里新建一个空库') && skill.includes('再回到插件做可视化管理')
  && skill.includes('直接新建或登记库是进阶用法'),
  'skill should describe the plugin-first newcomer path and keep direct chat creation as advanced');
assert.ok(skill.includes('runtime\\cli-venv\\Scripts\\omicsds.exe')
  && skill.includes('~/.local/share/omicsds/runtime/cli-venv/bin/omicsds')
  && skill.includes('OMICSDS_HOME') && skill.includes('%LOCALAPPDATA%\\OmicsDS')
  && skill.includes('不要因为 PATH 中没有 `omicsds` 就断言用户没安装'),
  'skill should discover the plugin-managed CLI as well as the project venv and PATH');
assert.ok(skill.includes('registry.yaml') && skill.includes('catalog.json')
  && skill.includes('插件与对话共享同一份本机状态') && skill.includes('不要另建一份注册表或缓存'),
  'skill should rely on the shared registry/catalog used by the plugin');
assert.ok(skill.includes('## 已有库优先提示，经用户确认后再复用；新建/登记前确认路径与名称')
  && skill.includes('omicsds library status --json')
  && skill.includes('`search` 查不到空库')
  && skill.includes('优先提示已有库，并请用户确认')
  && skill.includes('先向用户提示')
  && skill.includes('唯一候选高度匹配') && skill.includes('也必须得到用户的明确确认')
  && skill.includes('未得到确认（包括用户跳过或未回答）前，不得开始迁移或录入')
  && skill.includes('不得重复调用 `library create`')
  && skill.includes('ask_user_question')
  && skill.includes('migrate plan --target'),
  'skill should check registered libraries first, surface candidates and require explicit user confirmation before reuse, and never create duplicates');
assert.ok(skill.includes('插件复制的通用提示词 `/omicsds 我需要你帮我整理并迁移录入一些组学数据集`')
  && skill.includes('没有指定库')
  && skill.includes('同样必须先运行 `omicsds library status --json`')
  && skill.includes('不能自行假定或挑选目标库'),
  'skill should still verify registered libraries and ask the user to choose when the generic prompt names no library');
assert.ok(skill.includes('必须取得用户对**绝对路径**和**显示名称**的明确确认')
  && skill.includes('不得自行推断或沿用当前目录、用户目录、盘符根目录或任何默认目录')
  && skill.includes('明确标注“建议”')
  && skill.includes('执行前复述将使用的绝对路径与名称')
  && skill.includes('未确认前不得创建目录、写入库标记或登记'),
  'skill should require explicit absolute-path and display-name confirmation before create/register');
assert.ok(skill.includes('目标库未确认前不要运行 `migrate plan`')
  && skill.includes('用户已在插件中建好库时，也要先提示该库并等用户明确确认后再使用')
  && skill.includes('迁移/录入完成后运行 `omicsds refresh --json`')
  && skill.includes('回到 OmicsDS 插件即可看到')
  && skill.includes('打开中的插件会自动刷新，无需手动点“刷新”'),
  'skill should close the migration loop by refreshing and telling the user to return to the plugin');
assert.ok(skill.includes('omicsds library delete --id <库 ID> --confirm-name "<库显示名称>" --dry-run --json')
  && skill.includes('omicsds library delete --id <库 ID> --confirm-name "<库显示名称>" --yes --json')
  && skill.includes('“删除库”有两种语义')
  && skill.includes('仅删除注册（保留数据，推荐）')
  && skill.includes('完全删除库（永久删除库目录与全部数据，不可恢复）')
  && skill.includes('不要替用户猜')
  && skill.includes('库目录及其中全部内容')
  && skill.includes('不进回收站、不可恢复')
  && skill.includes('`--confirm-name` 必须与登记的显示名称完全一致')
  && skill.includes('遇到拒绝时如实向用户说明原因')
  && skill.includes('不要绕过护栏、手工删除目录、编辑 `registry.yaml`')
  && skill.includes('仅移除注册始终用 `library unregister`'),
  'skill should distinguish unregister from complete library deletion, require an explicit choice and confirmation, and forbid bypassing safety guards');
assert.ok(skill.includes('作者组件必须查全')
  && skill.includes('录入/迁移前先查全作者文件（必做）')
  && skill.includes('`components.tsv` 描述作者提供了什么，本地目录与 bundle 只描述已经拿到什么')
  && skill.includes('系列级补充文件、样本级补充文件、官方归档包')
  && skill.includes('关联的 SRA/ENA/BioProject 原始测序 reads')
  && skill.includes('确认存在但本地没有的组件必须一并登记为 `not_downloaded`')
  && skill.includes('不要因为“用户只给了本地文件”“只是测试库或临时库”“本次只录入这个文件”而省略其他组件')
  && skill.includes('登记未下载组件只是元数据，不会下载或复制文件，不需要用户先确认下载')
  && skill.includes('另一个库的同名数据集记录只能作为线索和交叉核对')
  && skill.includes('不要编造清单或写假的 `last_checked`')
  && skill.includes('所有确认存在的未下载作者组件都必须按本规则登记')
  && skill.includes('`ingest` 只更新你指定的那个组件，不会自动发现、创建或登记其他作者组件')
  && skill.includes('完成前自检与汇报')
  && skill.includes('已登记但未下载的其他组件')
  && skill.includes('只有全部确认存在的作者组件都已登记，才能称录入/迁移完成'),
  'skill should require checking the official source for all author-provided components before ingest/migration and registering not-downloaded components');

const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
assert.ok(readme.includes('skills/omicsds/') && readme.includes('~/.agents/skills/omicsds/'), 'README should document the renamed skill paths');
assert.ok(readme.includes('输入 `/omicsds` 即可调用'), 'README should document the simple invocation');
assert.ok(!readme.includes('omics-data-steward'), 'README should not reference the old skill name');
assert.ok(readme.includes('### 新手推荐路径') && readme.includes('插件建库 → 对话迁移 → 回插件可视化管理')
  && readme.includes('提示已有库、请求你明确确认目标库') && readme.includes('重新查看新手引导')
  && readme.includes('DSH 插件 **v1.1.1**') && readme.includes('1.1.1 发行说明') && readme.includes('正式发布'),
  'README should document the plugin-first newcomer path, explicit library confirmation and the published 1.1.1 stable release');
assert.ok(readme.includes('也可选择「完全删除库」') && readme.includes('输入库名称确认后永久删除库目录及其中全部内容')
  && readme.includes('omicsds library delete --id <库 ID> --confirm-name "<库显示名称>" --dry-run')
  && readme.includes('omicsds library delete --id <库 ID> --confirm-name "<库显示名称>" --yes')
  && readme.includes('完全删除库会永久删除库目录及其中全部内容'),
  'README should document both library deletion modes and the complete-delete guardrails');
assert.ok(readme.includes('录入或迁移前，Agent 还会回官方来源查全作者提供的文件与组件')
  && readme.includes('未下载的其他组件（含原始 reads）都会登记到数据集')
  && readme.includes('不会只登记本地目录里的文件'),
  'README should document full author-component registration during ingest/migration');
assert.ok(readme.includes('通用提示词（`/omicsds 我需要你帮我整理并迁移录入一些组学数据集`）')
  && readme.includes('即使只有一个候选库、或提示词未指定库也要确认')
  && readme.includes('主页面顶部的常驻提醒（跨库重复数据集、离线库、刷新失败、目录警告）右侧带关闭按钮')
  && readme.includes('关闭状态按提醒内容保存在本机浏览器存储，提醒内容变化后会重新出现'),
  'README should document the short generic prompt and closable persistent reminders');
const pluginReadme = fs.readFileSync(path.join(root, 'packages', 'dsh-plugin', 'README.md'), 'utf8');
assert.ok(pluginReadme.includes('新手引导') && pluginReadme.includes('SVG 插图') && pluginReadme.includes('`1.1.1` 正式版')
  && pluginReadme.includes('npm `latest`') && pluginReadme.includes('历史归档'),
  'plugin README should describe the illustrated guide and the published 1.1.1 stable release');
assert.ok(pluginReadme.includes('库管理（仅移除注册 / 完全删除库）')
  && pluginReadme.includes('也可选择「完全删除库」并输入库名称确认')
  && pluginReadme.includes('永久删除库目录、库内全部数据、资产、回收站、标记文件与 `INDEX.xlsx`')
  && pluginReadme.includes('不可恢复'),
  'plugin README should describe complete library deletion and its irreversibility');
assert.ok(pluginReadme.includes('通用迁移提示词（`/omicsds 我需要你帮我整理并迁移录入一些组学数据集`）')
  && pluginReadme.includes('主页面顶部的常驻提醒可通过右侧 × 按钮关闭'),
  'plugin README should document the short generic prompt and closable persistent reminders');
const detail = fs.readFileSync(path.join(root, 'packages', 'dsh-plugin', 'docs', 'DETAIL.md'), 'utf8');
assert.ok(detail.includes('新手闭环引导') && detail.includes('与对话的衔接')
  && detail.includes('未确认（包括跳过或未回答）不得开始迁移或录入')
  && detail.includes('必须运行 `omicsds refresh --json`'),
  'plugin DETAIL should explain the onboarding flow and conversation hand-off contract');
assert.ok(detail.includes('也可选择「完全删除库」') && detail.includes('输入库名称确认后永久删除库目录及其中全部内容')
  && detail.includes('不可恢复'),
  'plugin DETAIL should describe both library deletion modes');
assert.ok(detail.includes('必须回官方来源（GEO/ENA/SRA/BioProject/PRIDE/ArrayExpress/论文等）查全作者提供的全部文件/组件')
  && detail.includes('本地目录只作为待录入内容，不能当完整组件清单')
  && detail.includes('确认存在但未下载的组件（如关联的原始测序 reads）也必须登记为 `not_downloaded`')
  && detail.includes('登记未下载组件只是元数据，不会下载文件，也不需要用户确认下载'),
  'plugin DETAIL should explain complete author-component registration on ingest/migration');
assert.ok(detail.includes('简短通用的可复制提示词（`/omicsds 我需要你帮我整理并迁移录入一些组学数据集`）')
  && detail.includes('或提示词很简短、没有指定库（例如插件的通用提示词），也必须等用户确认')
  && detail.includes('主页面顶部的常驻提醒（跨库重复数据集、离线库、刷新失败、目录警告）右侧带关闭按钮')
  && detail.includes('关闭状态按提醒内容签名保存在本机浏览器存储，提醒内容变化后会再次出现'),
  'plugin DETAIL should explain the short generic prompt and closable persistent reminders');

const client = fs.readFileSync(path.join(root, 'packages', 'dsh-plugin', 'client.js'), 'utf8');
assert.ok(client.includes('/omicsds') && client.includes('omicsds Skill 约束流程'), 'About page copy should use the new skill name');
assert.ok(!client.includes('omics-data-steward'), 'About page copy should not reference the old skill name');

console.log('skill contract ok: omicsds naming, selection-box questions, reusable asset recommendation, plugin-conversation hand-off');
