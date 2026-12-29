import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const license = read('LICENSE');
assert.ok(license.startsWith('                    GNU GENERAL PUBLIC LICENSE\n'), 'LICENSE should be the official GNU GPLv3 text');
assert.ok(license.includes('Version 3, 29 June 2007') && license.includes('TERMS AND CONDITIONS') && license.includes('https://www.gnu.org/licenses/'), 'LICENSE should contain the full GPLv3 terms and links');
assert.ok(!license.includes('MIT License'), 'LICENSE should no longer be MIT');

for (const copy of ['packages/dsh-plugin/LICENSE', 'skills/omicsds/LICENSE']) {
  assert.ok(fs.existsSync(path.join(root, copy)), `${copy} should bundle the license text`);
  assert.equal(read(copy), license, `${copy} should match the root LICENSE`);
}

const readme = read('README.md');
assert.ok(readme.includes('GPL-3.0-or-later') && readme.includes('Copyright (C) 2026 misteel'), 'README should state the GPL-3.0-or-later license and copyright');
assert.ok(readme.includes('`Version x.x.x`') && readme.includes('`许可` 按钮') && !readme.includes('Version x.x.x - MIT'), 'README should describe the version button and the separate license button');

assert.ok(read('pyproject.toml').includes('license = { text = "GPL-3.0-or-later" }'), 'pyproject should declare GPL-3.0-or-later');
const pluginPackage = JSON.parse(read('packages/dsh-plugin/package.json'));
assert.equal(pluginPackage.license, 'GPL-3.0-or-later', 'plugin package should declare GPL-3.0-or-later');
assert.ok(pluginPackage.files.includes('LICENSE'), 'plugin package should ship the LICENSE file');

const client = read('packages/dsh-plugin/client.js');
assert.ok(client.includes('return `Version ${version}`;') && !client.includes('Version ${version} - MIT'), 'About page version button should show the version without reusing it for the license');
assert.ok(client.includes("'aria-label': '许可声明'") && client.includes("onClick: () => openAboutView('license')"), 'About page should add a separate license button');
assert.ok(client.includes('版本与许可') && client.includes('Copyright (C) 2026 misteel'), 'About page should provide copyright and license notices');

console.log('license contract ok: GPLv3 text, metadata, bundled copies, and About notice');
