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

const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
assert.ok(readme.includes('skills/omicsds/') && readme.includes('~/.agents/skills/omicsds/'), 'README should document the renamed skill paths');
assert.ok(readme.includes('输入 `/omicsds` 即可调用'), 'README should document the simple invocation');
assert.ok(!readme.includes('omics-data-steward'), 'README should not reference the old skill name');

const client = fs.readFileSync(path.join(root, 'packages', 'dsh-plugin', 'client.js'), 'utf8');
assert.ok(client.includes('/omicsds') && client.includes('omicsds Skill 约束流程'), 'About page copy should use the new skill name');
assert.ok(!client.includes('omics-data-steward'), 'About page copy should not reference the old skill name');

console.log('skill contract ok: omicsds naming, selection-box questions, reusable asset recommendation');
