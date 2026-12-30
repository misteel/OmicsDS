import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as plugin from '../packages/dsh-plugin/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'packages/dsh-plugin/package.json'), 'utf8'));
const bundledSkillDir = path.join(root, 'packages', 'dsh-plugin', 'skill', 'omicsds');
const repoSkillDir = path.join(root, 'skills', 'omicsds');
const python = path.join(root, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin', process.platform === 'win32' ? 'python.exe' : 'python');
const cli = path.join(root, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin', process.platform === 'win32' ? 'omicsds.exe' : 'omicsds');

const ENV_KEYS = [
  'OMICSDS_CLI', 'OMICSDS_CLI_WHEEL', 'OMICSDS_PYTHON', 'OMICSDS_SKILL_DIR',
  'OMICSDS_DSH_VERSION', 'OMICSDS_RELEASE_URL', 'OMICSDS_PIP_INDEX_URL',
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const savedDshInstallDir = process.env.DSH_INSTALL_DIR;
for (const key of ENV_KEYS) delete process.env[key];
delete process.env.DSH_INSTALL_DIR;

const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path');
const savedPath = pathKey ? process.env[pathKey] : undefined;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const readVersion = (dir) => {
  const text = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
  const match = text.match(/^version:\s*(\S+)\s*$/m);
  return match ? match[1] : '';
};
const removeTree = (dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
const copySkillDir = (source, destination) => {
  fs.mkdirSync(destination, { recursive: true });
  for (const name of fs.readdirSync(source)) {
    const from = path.join(source, name);
    const to = path.join(destination, name);
    if (fs.statSync(from).isDirectory()) copySkillDir(from, to);
    else fs.copyFileSync(from, to);
  }
};
const managedCli = (home) => path.join(home, 'runtime', 'cli-venv', process.platform === 'win32' ? 'Scripts' : 'bin', process.platform === 'win32' ? 'omicsds.exe' : 'omicsds');
const managedPython = (home) => path.join(home, 'runtime', 'cli-venv', process.platform === 'win32' ? 'Scripts' : 'bin', process.platform === 'win32' ? 'python.exe' : 'python');
const writeOldSkill = (dir, version = '0.9.0') => {
  copySkillDir(bundledSkillDir, dir);
  const skillFile = path.join(dir, 'SKILL.md');
  fs.writeFileSync(skillFile, fs.readFileSync(skillFile, 'utf8').replace(/^version: .*$/m, `version: ${version}`), 'utf8');
  fs.writeFileSync(path.join(dir, 'LOCAL-OLD.txt'), 'keep me in the backup\n', 'utf8');
};

async function invokeJson(route, method, payload) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.method = method;
    req.destroy = () => {};
    let status = 0;
    const res = {
      writableEnded: false,
      writeHead(code) { status = code; },
      end(body) {
        res.writableEnded = true;
        try {
          resolve({ status, payload: JSON.parse(body) });
        } catch (err) {
          reject(err);
        }
      },
    };
    route.handler(req, res).catch(reject);
    queueMicrotask(() => {
      if (method !== 'GET') req.emit('data', Buffer.from(JSON.stringify(payload ?? {})));
      req.emit('end');
    });
  });
}

function mount(config, pluginModule = plugin) {
  const routes = new Map();
  let cleanup;
  pluginModule.apply({
    webServer: {
      register(route) {
        routes.set(`${route.kind} ${route.path}`, route);
        return () => routes.delete(`${route.kind} ${route.path}`);
      },
    },
    effect(effect) {
      cleanup = effect();
      return cleanup;
    },
  }, config);
  return {
    route(pathname) { return routes.get(`exact ${pathname}`); },
    close() { if (typeof cleanup === 'function') cleanup(); },
  };
}

function writeSyntheticWheel(file, version) {
  const script = [
    'import sys, zipfile',
    'out, version = sys.argv[1], sys.argv[2]',
    'init = "import sys\\n\\ndef main():\\n    if \\"--version\\" in sys.argv:\\n        print(\\"omicsds " + version + "\\")\\n        raise SystemExit(0)\\n    print(\\"omicsds synthetic test CLI\\")\\n"',
    'files = {',
    '  "omicsds/__init__.py": init,',
    '  f"omicsds-{version}.dist-info/METADATA": f"Metadata-Version: 2.1\\nName: omicsds\\nVersion: {version}\\nSummary: OmicsDS test wheel\\nRequires-Python: >=3.10\\n",',
    '  f"omicsds-{version}.dist-info/WHEEL": "Wheel-Version: 1.0\\nGenerator: omicsds-test\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n",',
    '  f"omicsds-{version}.dist-info/entry_points.txt": "[console_scripts]\\nomicsds = omicsds:main\\n",',
    '  f"omicsds-{version}.dist-info/RECORD": "",',
    '}',
    'with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:',
    '    for name, content in files.items():',
    '        z.writestr(name, content)',
  ].join('\n');
  execFileSync(python, ['-c', script, file, version], { encoding: 'utf8' });
}

function createVenv(venvDir) {
  execFileSync(python, ['-m', 'venv', venvDir], { encoding: 'utf8' });
}

function installWheel(venvPython, wheel) {
  execFileSync(venvPython, [
    '-m', 'pip', 'install', '--no-input', '--disable-pip-version-check', '--no-index', '--upgrade', wheel,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function copyPluginForIsolation(mutate = null) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'omicsds-plugin-copy-'));
  tempDirs.push(base);
  const pluginDir = path.join(base, 'plugin');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.copyFileSync(path.join(root, 'packages', 'dsh-plugin', 'index.js'), path.join(pluginDir, 'index.js'));
  const copiedManifest = path.join(pluginDir, 'package.json');
  fs.copyFileSync(path.join(root, 'packages', 'dsh-plugin', 'package.json'), copiedManifest);
  if (typeof mutate === 'function') {
    const value = JSON.parse(fs.readFileSync(copiedManifest, 'utf8'));
    mutate(value);
    fs.writeFileSync(copiedManifest, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  }
  copySkillDir(bundledSkillDir, path.join(pluginDir, 'skill', 'omicsds'));
  return pluginDir;
}

const setSkillVersion = (dir, version) => {
  const skillFile = path.join(dir, 'SKILL.md');
  fs.writeFileSync(skillFile, fs.readFileSync(skillFile, 'utf8').replace(/^version: .*$/m, `version: ${version}`), 'utf8');
};

async function waitForInstallJob(statusRoute, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await invokeJson(statusRoute, 'GET');
    const job = result.payload.install_job;
    if (job && ['done', 'failed'].includes(job.status)) return { job, status: result.payload };
    await delay(150);
  }
  throw new Error('等待组件安装任务超时');
}

const tempDirs = [];
try {
  // The plugin declares which CLI/Skill toolchain it needs and which versions
  // are compatible. CLI and Skill ship together at the toolchain version; the
  // plugin itself has an independent version.
  const toolchain = manifest.omicsds && manifest.omicsds.toolchain;
  assert.ok(toolchain && typeof toolchain.version === 'string' && toolchain.version,
    'plugin manifest should declare omicsds.toolchain.version');
  assert.ok(toolchain && typeof toolchain.compatible === 'string' && toolchain.compatible.trim(),
    'plugin manifest should declare omicsds.toolchain.compatible');
  assert.match(toolchain.version, /^\d+\.\d+\.\d+$/, 'toolchain.version should be a plain SemVer version');
  // The Skill bundled in the plugin must be byte-identical to the repository Skill
  // and must declare the same version as the CLI toolchain.
  assert.equal(readVersion(bundledSkillDir), toolchain.version, 'bundled Skill version should match the toolchain version');
  assert.equal(readVersion(repoSkillDir), toolchain.version, 'repository Skill version should match the toolchain version');
  const pyprojectText = fs.readFileSync(path.join(root, 'pyproject.toml'), 'utf8');
  assert.match(pyprojectText, new RegExp(`^version = "${toolchain.version.replace(/\./g, '\\.')}"$`, 'm'),
    'CLI package version should match the toolchain version');
  const cliInitText = fs.readFileSync(path.join(root, 'src', 'omicsds', '__init__.py'), 'utf8');
  assert.match(cliInitText, new RegExp(`^__version__ = "${toolchain.version.replace(/\./g, '\\.')}"$`, 'm'),
    'CLI runtime version should match the toolchain version');
  assert.equal(
    fs.readFileSync(path.join(bundledSkillDir, 'SKILL.md'), 'utf8'),
    fs.readFileSync(path.join(repoSkillDir, 'SKILL.md'), 'utf8'),
    'bundled Skill should stay byte-identical to skills/omicsds',
  );
  assert.equal(
    fs.readFileSync(path.join(bundledSkillDir, 'LICENSE'), 'utf8'),
    fs.readFileSync(path.join(repoSkillDir, 'LICENSE'), 'utf8'),
    'bundled Skill license should stay byte-identical to skills/omicsds',
  );
  const releaseManifest = JSON.parse(fs.readFileSync(path.join(root, 'release.json'), 'utf8'));
  const currentRelease = releaseManifest.releases.find((release) => release.version === manifest.version);
  const published100 = releaseManifest.releases.find((release) => release.version === '1.0.0');
  assert.ok(published100, 'release.json should retain the published 1.0.0 release');
  assert.equal(published100.engines.dsh, '^0.3.0-rc.3 || ^0.4.0-alpha.2',
    'published 1.0.0 release metadata must stay true to the immutable npm package');
  assert.deepEqual(manifest.omicsds.dsh && manifest.omicsds.dsh.tested, ['0.3.0-rc.5', '0.4.0-rc.1', '0.4.1-alpha.1'],
    'plugin manifest should declare the actually tested DSH versions');
  assert.ok(manifest.engines.dsh.includes('>=0.3.0-rc.3') && manifest.engines.dsh.includes('<1.0.0-0')
    && manifest.engines.dsh.includes('^0.4.0-alpha.2') && manifest.engines.dsh.includes('^0.4.1-alpha.1'),
    'plugin manifest should use the continuity-first wide 0.x DSH range');
  if (currentRelease) {
    assert.equal(currentRelease.engines.dsh, manifest.engines.dsh, 'release.json should reuse the plugin engines.dsh range');
    assert.deepEqual(currentRelease.dsh, manifest.omicsds.dsh, 'release.json should record the tested DSH versions');
    assert.deepEqual(currentRelease.toolchain, toolchain, 'release.json should declare the same toolchain contract as the plugin manifest');
  }

  // 1. Component status reports CLI/Skill presence, versions and sync state without modifying anything.
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omicsds-components-status-'));
    tempDirs.push(home);
    const skillDir = path.join(home, 'agent-skills', 'omicsds');
    copySkillDir(bundledSkillDir, skillDir);
    const mounted = mount({ home, cli, skillDir, python, dshVersion: '0.4.0-rc.1' });
    try {
      const statusRoute = mounted.route('/omicsds/api/components/status');
      const first = await invokeJson(statusRoute, 'GET');
      assert.equal(first.status, 200);
      const status = first.payload;
      assert.equal(status.ok, true);
      assert.equal(status.plugin_version, manifest.version);
      assert.deepEqual(status.toolchain, { version: toolchain.version, compatible: toolchain.compatible },
        'status should expose the declared toolchain version and compatibility range');
      assert.equal(status.dsh_version, '0.4.0-rc.1');
      assert.deepEqual(status.dsh_compat, {
        current: '0.4.0-rc.1',
        engines: manifest.engines.dsh,
        tested: ['0.3.0-rc.5', '0.4.0-rc.1', '0.4.1-alpha.1'],
        min_tested: '0.3.0-rc.5',
        max_tested: '0.4.1-alpha.1',
        in_range: true,
        status: 'tested',
      }, 'status should report the tested DSH compatibility state without blocking');
      assert.equal(status.platform, process.platform);
      assert.equal(status.arch, process.arch);
      assert.equal(status.python.found, true);
      assert.equal(status.python.supported, true);
      assert.equal(status.cli.found, true);
      assert.equal(status.cli.version, toolchain.version);
      assert.equal(status.cli.mode, 'custom');
      assert.equal(status.cli.compatible, true);
      assert.equal(status.cli.matches, true);
      assert.equal(status.cli.auto_update_skipped, true);
      assert.equal(status.skill.found, true);
      assert.equal(status.skill.version, toolchain.version);
      assert.equal(status.skill.compatible, true);
      assert.equal(status.skill.matches, true);
      assert.equal(status.bundled_skill.version, toolchain.version);
      assert.equal(status.bundled_skill.matches_target, true);
      assert.equal(status.ready, true);
      assert.equal(status.install_job, null);

      const skillFile = path.join(skillDir, 'SKILL.md');
      const original = fs.readFileSync(skillFile, 'utf8');
      // A toolchain version inside the compatible range stays usable even when
      // it differs from both the plugin and target toolchain versions.
      fs.writeFileSync(skillFile, original.replace(/^version: .*$/m, 'version: 1.1.5'), 'utf8');
      const compatibleButDifferent = await invokeJson(statusRoute, 'GET');
      assert.equal(compatibleButDifferent.payload.skill.version, '1.1.5');
      assert.equal(compatibleButDifferent.payload.skill.compatible, true,
        'a Skill version inside the compatible range should be accepted without reinstalling');
      assert.equal(compatibleButDifferent.payload.skill.matches, true);
      assert.equal(compatibleButDifferent.payload.ready, true);

      fs.writeFileSync(skillFile, original.replace(/^version: .*$/m, 'version: 0.9.0'), 'utf8');
      const stale = await invokeJson(statusRoute, 'GET');
      assert.equal(stale.payload.skill.version, '0.9.0');
      assert.equal(stale.payload.skill.compatible, false);
      assert.equal(stale.payload.skill.matches, false);
      assert.equal(stale.payload.ready, false);

      removeTree(skillDir);
      const missing = await invokeJson(statusRoute, 'GET');
      assert.equal(missing.payload.skill.found, false);
      assert.equal(missing.payload.skill.compatible, false);
      assert.equal(missing.payload.skill.matches, false);
      assert.equal(missing.payload.ready, false);
    } finally {
      mounted.close();
    }
  }

  // 1b. DSH compatibility status distinguishes tested, untested (newer/older/
  // between) and out-of-range hosts, while never changing the CLI/Skill gate.
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omicsds-components-dsh-compat-'));
    tempDirs.push(home);
    const cases = [
      ['0.4.0-rc.1', 'tested', true],
      ['0.4.1-alpha.1', 'tested', true],
      ['0.4.1-alpha.2', 'untested-newer', true],
      ['0.4.1-rc.1', 'untested-newer', true],
      ['0.4.1', 'untested-newer', true],
      ['0.3.0-rc.3', 'untested-older', true],
      ['0.3.0', 'untested-between', true],
      ['0.4.2-alpha.1', 'incompatible', false],
      ['1.0.0', 'incompatible', false],
    ];
    for (const [version, expectedStatus, expectedInRange] of cases) {
      const mounted = mount({ home, dshVersion: version });
      try {
        const result = await invokeJson(mounted.route('/omicsds/api/components/status'), 'GET');
        assert.equal(result.status, 200);
        assert.equal(result.payload.dsh_compat.current, version);
        assert.equal(result.payload.dsh_compat.status, expectedStatus, `DSH ${version} compatibility status`);
        assert.equal(result.payload.dsh_compat.in_range, expectedInRange, `DSH ${version} range membership`);
        assert.deepEqual(result.payload.dsh_compat.tested, ['0.3.0-rc.5', '0.4.0-rc.1', '0.4.1-alpha.1']);
        assert.equal(result.payload.dsh_compat.engines, manifest.engines.dsh);
      } finally {
        mounted.close();
      }
    }
  }

  // 2. Update checks select only releases compatible with the running DSH version.
  {
    const currentVersion = manifest.version;
    const compatibleNext = '1.2.0';
    const incompatibleNewer = '1.3.0';
    const missingEnginesVersion = '1.4.0';
    let releases = [
      {
        version: currentVersion,
        engines: { dsh: manifest.engines.dsh },
        toolchain,
      },
      { version: incompatibleNewer, engines: { dsh: '^0.5.0' } },
      { version: '0.4.5', engines: { dsh: '^0.4.0-alpha.2' } },
    ];
    let statusCode = 200;
    let responseBody = '';
    let delayMs = 0;
    const server = http.createServer((req, res) => {
      const respond = () => {
        res.writeHead(statusCode, { 'content-type': 'application/json' });
        res.end(responseBody);
      };
      if (delayMs > 0) setTimeout(respond, delayMs);
      else respond();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const releaseUrl = `http://127.0.0.1:${server.address().port}/release.json`;
    const respondWith = (nextReleases) => {
      releases = nextReleases;
      statusCode = 200;
      responseBody = JSON.stringify({ schema: 'omicsds-release/v1', releases });
    };
    respondWith(releases);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omicsds-components-updates-'));
    tempDirs.push(home);
    try {
      const mounted = mount({ home, releaseUrl, dshVersion: '0.4.0-rc.1', updateTimeoutMs: 3000 });
      try {
        const checkRoute = mounted.route('/omicsds/api/updates/check');
        const initial = await invokeJson(checkRoute, 'GET');
        assert.equal(initial.status, 200);
        assert.equal(initial.payload.ok, true);
        assert.equal(initial.payload.plugin_version, manifest.version);
        assert.equal(initial.payload.dsh_version, '0.4.0-rc.1');
        assert.deepEqual(initial.payload.compatible_releases, [currentVersion, '0.4.5']);
        assert.equal(initial.payload.latest.version, currentVersion);
        assert.deepEqual(initial.payload.latest.toolchain, toolchain,
          'the latest compatible release should carry its toolchain compatibility contract');
        assert.equal(initial.payload.plugin_update_available, false);
        assert.equal(initial.payload.latest_published.version, incompatibleNewer);
        assert.equal(initial.payload.latest_published.engines.dsh, '^0.5.0');
        assert.equal(initial.payload.plugin_update_requires_dsh, true,
          'a newer release that excludes the current DSH must be reported as requiring a DSH update');
        assert.ok(initial.payload.checked_at);

        respondWith([
          ...releases,
          {
            version: compatibleNext,
            engines: { dsh: '^0.4.0-alpha.2' },
            dsh: { tested: ['0.4.0-rc.1'] },
            toolchain,
          },
          { version: '2.0.0', engines: { dsh: '^0.3.0-rc.3' } },
          { version: missingEnginesVersion },
        ]);
        const newer = await invokeJson(checkRoute, 'GET');
        assert.equal(newer.status, 200);
        assert.equal(newer.payload.latest.version, compatibleNext);
        assert.deepEqual(newer.payload.latest.toolchain, toolchain);
        assert.deepEqual(newer.payload.latest.dsh, { tested: ['0.4.0-rc.1'] });
        assert.equal(newer.payload.plugin_update_available, true);
        assert.equal(newer.payload.latest_published.version, '2.0.0');
        assert.equal(newer.payload.plugin_update_requires_dsh, true,
          'the highest published release is flagged for a DSH update even when a compatible update also exists');
        assert.ok(newer.payload.compatible_releases.includes(compatibleNext));
        assert.ok(!newer.payload.compatible_releases.includes('2.0.0'), 'releases for an older DSH minor line must be ignored');
        assert.ok(!newer.payload.compatible_releases.includes(missingEnginesVersion), 'releases without engines.dsh must not be offered');

        statusCode = 500;
        responseBody = 'not-json';
        const failure = await invokeJson(checkRoute, 'GET');
        assert.equal(failure.status, 400);
        assert.match(failure.payload.error, /无法获取发布清单：HTTP 500/);

        statusCode = 200;
        responseBody = '{bad json';
        const badJson = await invokeJson(checkRoute, 'GET');
        assert.equal(badJson.status, 400);
        assert.match(badJson.payload.error, /不是有效 JSON/);

        statusCode = 200;
        responseBody = JSON.stringify({ releases: [{ version: '1.2.0', engines: { dsh: 1 } }] });
        const badEngines = await invokeJson(checkRoute, 'GET');
        assert.equal(badEngines.status, 400);
        assert.match(badEngines.payload.error, /engines\.dsh 无效/);

        statusCode = 200;
        responseBody = JSON.stringify({
          releases: [{ version: '1.2.0', engines: { dsh: '^0.4.0-alpha.2' }, toolchain: { version: 'not-semver', compatible: '' } }],
        });
        const badToolchain = await invokeJson(checkRoute, 'GET');
        assert.equal(badToolchain.status, 400);
        assert.match(badToolchain.payload.error, /toolchain 无效/);

        statusCode = 200;
        responseBody = JSON.stringify({
          releases: [{ version: '1.2.0', engines: { dsh: '^0.4.0-alpha.2' }, dsh: { tested: ['not-semver'] } }],
        });
        const badDsh = await invokeJson(checkRoute, 'GET');
        assert.equal(badDsh.status, 400);
        assert.match(badDsh.payload.error, /发布清单 dsh 无效/);
      } finally {
        mounted.close();
      }

      // A DSH 0.5 installation sees only the 0.5-compatible release.
      respondWith(releases);
      const mounted05 = mount({ home, releaseUrl, dshVersion: '0.5.0', updateTimeoutMs: 3000 });
      try {
        const on05 = await invokeJson(mounted05.route('/omicsds/api/updates/check'), 'GET');
        assert.equal(on05.status, 200);
        assert.deepEqual(on05.payload.compatible_releases, [incompatibleNewer, currentVersion]);
        assert.equal(on05.payload.latest.version, incompatibleNewer);
        assert.equal(on05.payload.latest_published.version, '2.0.0');
        assert.equal(on05.payload.plugin_update_requires_dsh, true);
        assert.equal(on05.payload.plugin_update_available, true);
      } finally {
        mounted05.close();
      }

      // Prerelease DSH versions only match a range that opts into their exact tuple.
      respondWith([
        { version: '1.0.0', engines: { dsh: '^0.4.0-alpha.2' } },
        { version: '1.2.0', engines: { dsh: '^0.4.1-rc.1' } },
        { version: '1.1.0', engines: { dsh: '^0.4.1-rc.1' } },
        { version: '1.1.5', engines: { dsh: '^0.4.0' } },
      ]);
      const mounted041 = mount({ home, releaseUrl, dshVersion: '0.4.1-rc.1', updateTimeoutMs: 3000 });
      try {
        const on041 = await invokeJson(mounted041.route('/omicsds/api/updates/check'), 'GET');
        assert.equal(on041.status, 200);
        assert.deepEqual(on041.payload.compatible_releases, ['1.2.0', '1.1.0']);
        assert.equal(on041.payload.latest.version, '1.2.0');
        assert.equal(on041.payload.plugin_update_available, true);
        assert.equal(on041.payload.latest_published.version, '1.2.0');
        assert.equal(on041.payload.plugin_update_requires_dsh, false);
      } finally {
        mounted041.close();
      }

      // Plain HTTP is only accepted for loopback test servers.
      respondWith(releases);
      const insecure = mount({ home, releaseUrl: 'http://example.com/release.json', dshVersion: '0.4.0-rc.1' });
      try {
        const rejected = await invokeJson(insecure.route('/omicsds/api/updates/check'), 'GET');
        assert.equal(rejected.status, 400);
        assert.match(rejected.payload.error, /必须使用 HTTPS/);
      } finally {
        insecure.close();
      }

      // Timeouts surface a clear error instead of hanging.
      delayMs = 500;
      respondWith(releases);
      const slow = mount({ home, releaseUrl, dshVersion: '0.4.0-rc.1', updateTimeoutMs: 80 });
      try {
        const timedOut = await invokeJson(slow.route('/omicsds/api/updates/check'), 'GET');
        assert.equal(timedOut.status, 400);
        assert.match(timedOut.payload.error, /检查更新超时/);
      } finally {
        slow.close();
        delayMs = 0;
      }

      // Without a DSH version the Host refuses to guess compatibility.
      const unknownDsh = mount({ home, releaseUrl });
      try {
        const missingVersion = await invokeJson(unknownDsh.route('/omicsds/api/updates/check'), 'GET');
        assert.equal(missingVersion.status, 400);
        assert.match(missingVersion.payload.error, /无法确定当前 DSH 版本/);
      } finally {
        unknownDsh.close();
      }
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    }
  }

  // 3. A missing Python runtime fails the install job with an actionable error.
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omicsds-components-nopython-'));
    tempDirs.push(home);
    const isolatedPlugin = await import(pathToFileURL(path.join(copyPluginForIsolation(), 'index.js')).href);
    if (pathKey) process.env[pathKey] = '';
    const mounted = mount({
      home,
      skillDir: path.join(home, 'skills', 'omicsds'),
      python: path.join(home, 'missing-python.exe'),
      dshVersion: '0.4.0-rc.1',
    }, isolatedPlugin);
    try {
      const before = await invokeJson(mounted.route('/omicsds/api/components/status'), 'GET');
      assert.equal(before.payload.cli.found, false);
      assert.equal(before.payload.python.found, false);
      const install = await invokeJson(mounted.route('/omicsds/api/components/install'), 'POST');
      assert.equal(install.status, 200);
      assert.equal(install.payload.ok, true);
      const { job } = await waitForInstallJob(mounted.route('/omicsds/api/components/status'), 15000);
      assert.equal(job.status, 'failed');
      assert.match(job.error, /无法运行指定的 Python/);
      const after = await invokeJson(mounted.route('/omicsds/api/components/status'), 'GET');
      assert.equal(after.payload.ready, false);
      assert.equal(after.payload.install_job.status, 'failed');
      assert.equal(fs.existsSync(path.join(home, 'runtime', 'cli-venv')), false, 'failed Python check must not create a venv');
    } finally {
      mounted.close();
      if (pathKey) process.env[pathKey] = savedPath;
    }
  }

  // 4. Explicit custom CLI paths are never replaced; mismatched ones fail with guidance.
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omicsds-components-customcli-'));
    tempDirs.push(home);
    const skillDir = path.join(home, 'agent-skills', 'omicsds');
    copySkillDir(bundledSkillDir, skillDir);
    const mounted = mount({ home, skillDir, cli: 'node', python, dshVersion: '0.4.0-rc.1' });
    try {
      const statusRoute = mounted.route('/omicsds/api/components/status');
      const before = await invokeJson(statusRoute, 'GET');
      assert.equal(before.payload.cli.found, true);
      assert.equal(before.payload.cli.mode, 'custom');
      assert.equal(before.payload.cli.matches, false);
      assert.equal(before.payload.cli.auto_update_skipped, true);
      assert.match(before.payload.cli.hint, /自定义 CLI 路径/);
      assert.equal(before.payload.skill.matches, true);
      assert.equal(before.payload.ready, false);
      const install = await invokeJson(mounted.route('/omicsds/api/components/install'), 'POST');
      assert.equal(install.status, 200);
      const { job } = await waitForInstallJob(statusRoute, 15000);
      assert.equal(job.status, 'failed');
      assert.match(job.error, /自定义 CLI 路径，无法自动替换/);
      assert.equal(fs.existsSync(path.join(home, 'runtime', 'cli-venv')), false, 'a blocked custom CLI install must not create a managed venv');
    } finally {
      mounted.close();
    }
  }

  // 5. A matching editable CLI is left untouched; install only syncs the Skill and keeps a backup.
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omicsds-components-editable-'));
    tempDirs.push(home);
    const skillDir = path.join(home, 'agent-skills', 'omicsds');
    writeOldSkill(skillDir);
    const mounted = mount({ home, skillDir, python, dshVersion: '0.4.0-rc.1' });
    const originalRmSync = fs.rmSync;
    let removedSkillDirectory = 0;
    fs.rmSync = function patchedRmSync(target, options) {
      if (path.resolve(String(target)) === path.resolve(skillDir)) removedSkillDirectory += 1;
      return originalRmSync.call(fs, target, options);
    };
    try {
      const statusRoute = mounted.route('/omicsds/api/components/status');
      const before = await invokeJson(statusRoute, 'GET');
      assert.equal(before.payload.ready, false);
      assert.equal(before.payload.cli.mode, 'editable');
      assert.equal(before.payload.cli.version, toolchain.version);
      assert.equal(before.payload.cli.auto_update_skipped, true);
      assert.equal(before.payload.skill.version, '0.9.0');

      const installRoute = mounted.route('/omicsds/api/components/install');
      const first = await invokeJson(installRoute, 'POST');
      const second = await invokeJson(installRoute, 'POST');
      assert.equal(first.status, 200);
      assert.equal(second.status, 200);
      assert.equal(first.payload.job.id, second.payload.job.id, 'install requests should share one running job');
      assert.equal(first.payload.job.target_version, toolchain.version);
      assert.equal(first.payload.job.plugin_version, manifest.version);

      const { job, status } = await waitForInstallJob(statusRoute, 30000);
      assert.equal(job.status, 'done', `install job should finish successfully: ${job.error || ''}`);
      assert.equal(job.error, null);
      assert.equal(job.result.version, toolchain.version);
      assert.equal(job.result.plugin_version, manifest.version);
      assert.equal(job.result.cli_installed, false, 'a compatible CLI should be kept without reinstalling');
      assert.equal(job.result.skill_installed, true, 'a Skill outside the compatible range should be reinstalled');
      assert.equal(job.result.skill_path, skillDir);
      assert.equal(job.result.cli_path, cli, 'matching editable CLI should be kept');
      assert.equal(status.ready, true);
      assert.equal(status.cli.mode, 'editable');
      assert.equal(status.cli.version, toolchain.version);
      assert.equal(status.cli.matches, true);
      assert.equal(status.cli.auto_update_skipped, true);
      assert.equal(status.skill.version, toolchain.version);
      assert.equal(status.skill.matches, true);
      assert.equal(status.install_job.status, 'done');
      assert.equal(fs.existsSync(path.join(home, 'runtime', 'cli-venv')), false, 'matching editable CLI should not trigger a managed venv');
      assert.ok(fs.existsSync(cli), 'editable development CLI should not be overwritten');
      assert.equal(readVersion(skillDir), toolchain.version);
      assert.equal(fs.existsSync(path.join(skillDir, 'LOCAL-OLD.txt')), false, 'new Skill should replace the old directory');
      assert.ok(fs.existsSync(path.join(skillDir, 'LICENSE')), 'installed Skill should include its license');
      const backupsRoot = path.join(home, 'runtime', 'backups');
      const backups = fs.readdirSync(backupsRoot).filter((name) => name.startsWith('skill-'));
      assert.ok(backups.length >= 1, 'previous Skill directory should be backed up');
      const backupDir = path.join(backupsRoot, backups[0]);
      assert.equal(readVersion(backupDir), '0.9.0');
      assert.equal(fs.readFileSync(path.join(backupDir, 'LOCAL-OLD.txt'), 'utf8'), 'keep me in the backup\n');
    } finally {
      fs.rmSync = originalRmSync;
      mounted.close();
    }
    assert.equal(removedSkillDirectory, 0, 'Skill must be updated in place; deleting the live directory can block recreation with EPERM on Windows');
  }

  // 6. With no CLI at all, install creates an isolated venv from a locally resolved Python
  //    runtime, installs the same CLI version via the wheel, and installs the bundled Skill.
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omicsds-components-fresh-'));
    tempDirs.push(home);
    const skillDir = path.join(home, 'agent-skills', 'omicsds');
    const wheelPath = path.join(home, `omicsds-${toolchain.version}-py3-none-any.whl`);
    writeSyntheticWheel(wheelPath, toolchain.version);
    const isolatedPlugin = await import(pathToFileURL(path.join(copyPluginForIsolation(), 'index.js')).href);
    if (pathKey) process.env[pathKey] = '';
    const mounted = mount({
      home,
      skillDir,
      python,
      cliWheel: wheelPath,
      dshVersion: '0.4.0-rc.1',
    }, isolatedPlugin);
    try {
      const statusRoute = mounted.route('/omicsds/api/components/status');
      const before = await invokeJson(statusRoute, 'GET');
      assert.equal(before.payload.cli.found, false);
      assert.equal(before.payload.cli.mode, 'missing');
      assert.equal(before.payload.skill.found, false);
      assert.equal(before.payload.ready, false);

      const install = await invokeJson(mounted.route('/omicsds/api/components/install'), 'POST');
      assert.equal(install.status, 200);
      const { job, status } = await waitForInstallJob(statusRoute, 120000);
      assert.equal(job.status, 'done', `fresh install job should finish successfully: ${job.error || ''}`);
      assert.equal(job.error, null);
      assert.equal(job.result.version, toolchain.version);
      assert.equal(job.result.plugin_version, manifest.version);
      assert.equal(job.result.cli_installed, true);
      assert.equal(job.result.skill_installed, true);
      assert.equal(job.result.skill_path, skillDir);
      assert.equal(job.result.cli_path, managedCli(home));
      assert.equal(status.ready, true);
      assert.equal(status.cli.found, true);
      assert.equal(status.cli.mode, 'managed');
      assert.equal(status.cli.version, toolchain.version);
      assert.equal(status.cli.matches, true);
      assert.equal(status.cli.auto_update_skipped, false);
      assert.equal(status.cli.path, job.result.cli_path);
      assert.equal(status.skill.version, toolchain.version);
      assert.equal(status.skill.matches, true);
      assert.equal(fs.existsSync(managedCli(home)), true, 'fresh install should create the managed CLI');
      assert.equal(fs.existsSync(managedPython(home)), true, 'fresh install should create a private Python runtime');
      assert.equal(readVersion(skillDir), toolchain.version);
      assert.ok(fs.existsSync(path.join(skillDir, 'LICENSE')), 'installed Skill should include its license');
      assert.equal(fs.existsSync(path.join(home, 'runtime', 'backups')), false, 'fresh Skill install needs no backup directory');
      const managedVersion = execFileSync(managedCli(home), ['--version'], { encoding: 'utf8' }).trim();
      assert.equal(managedVersion, `omicsds ${toolchain.version}`);
    } finally {
      mounted.close();
      if (pathKey) process.env[pathKey] = savedPath;
    }
  }

  // 7. An existing managed CLI from an older release is upgraded in place and the Skill follows.
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omicsds-components-upgrade-'));
    tempDirs.push(home);
    const wheelOld = path.join(home, 'omicsds-0.9.0-py3-none-any.whl');
    const wheelNew = path.join(home, `omicsds-${toolchain.version}-py3-none-any.whl`);
    writeSyntheticWheel(wheelOld, '0.9.0');
    writeSyntheticWheel(wheelNew, toolchain.version);
    createVenv(path.join(home, 'runtime', 'cli-venv'));
    installWheel(managedPython(home), wheelOld);
    assert.equal(execFileSync(managedCli(home), ['--version'], { encoding: 'utf8' }).trim(), 'omicsds 0.9.0');
    const skillDir = path.join(home, 'agent-skills', 'omicsds');
    writeOldSkill(skillDir);

    const mounted = mount({ home, skillDir, python, cliWheel: wheelNew, dshVersion: '0.4.0-rc.1' });
    try {
      const statusRoute = mounted.route('/omicsds/api/components/status');
      const before = await invokeJson(statusRoute, 'GET');
      assert.equal(before.payload.ready, false);
      assert.equal(before.payload.cli.mode, 'managed');
      assert.equal(before.payload.cli.version, '0.9.0');
      assert.equal(before.payload.cli.matches, false);
      assert.equal(before.payload.cli.auto_update_skipped, false);
      assert.equal(before.payload.skill.version, '0.9.0');

      const install = await invokeJson(mounted.route('/omicsds/api/components/install'), 'POST');
      assert.equal(install.status, 200);
      const { job, status } = await waitForInstallJob(statusRoute, 120000);
      assert.equal(job.status, 'done', `managed upgrade should finish successfully: ${job.error || ''}`);
      assert.equal(job.error, null);
      assert.equal(job.result.cli_path, managedCli(home));
      assert.equal(job.result.version, toolchain.version);
      assert.equal(job.result.cli_installed, true, 'an out-of-range managed CLI should be upgraded');
      assert.equal(job.result.skill_installed, true, 'an out-of-range Skill should be reinstalled');
      assert.equal(status.ready, true);
      assert.equal(status.cli.mode, 'managed');
      assert.equal(status.cli.path, managedCli(home));
      assert.equal(status.cli.version, toolchain.version);
      assert.equal(status.cli.matches, true);
      assert.equal(status.skill.version, toolchain.version);
      assert.equal(status.skill.matches, true);
      assert.equal(readVersion(skillDir), toolchain.version);
      const backupsRoot = path.join(home, 'runtime', 'backups');
      const backups = fs.readdirSync(backupsRoot).filter((name) => name.startsWith('skill-'));
      assert.ok(backups.length >= 1, 'Skill should be backed up before the upgrade');
      assert.equal(readVersion(path.join(backupsRoot, backups[0])), '0.9.0');
      const upgradedVersion = execFileSync(managedCli(home), ['--version'], { encoding: 'utf8' }).trim();
      assert.equal(upgradedVersion, `omicsds ${toolchain.version}`);
    } finally {
      mounted.close();
    }
  }

  // 8. Components inside the compatible range are kept even when their version
  //    differs from the toolchain target; repair is a no-op for them.
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omicsds-components-compatible-'));
    tempDirs.push(home);
    const skillDir = path.join(home, 'agent-skills', 'omicsds');
    copySkillDir(bundledSkillDir, skillDir);
    setSkillVersion(skillDir, '1.1.5');
    fs.writeFileSync(path.join(skillDir, 'LOCAL-KEEP.txt'), 'keep this compatible skill\n', 'utf8');
    const mounted = mount({ home, skillDir, cli, python, dshVersion: '0.4.0-rc.1' });
    try {
      const statusRoute = mounted.route('/omicsds/api/components/status');
      const before = await invokeJson(statusRoute, 'GET');
      assert.equal(before.payload.skill.version, '1.1.5');
      assert.equal(before.payload.cli.version, toolchain.version);
      assert.equal(before.payload.cli.compatible, true);
      assert.equal(before.payload.skill.compatible, true);
      assert.equal(before.payload.ready, true, 'CLI and Skill both inside the compatible range should be ready');

      const install = await invokeJson(mounted.route('/omicsds/api/components/install'), 'POST');
      assert.equal(install.status, 200);
      const { job, status } = await waitForInstallJob(statusRoute, 15000);
      assert.equal(job.status, 'done', `compatible-only install should finish successfully: ${job.error || ''}`);
      assert.equal(job.result.version, toolchain.version);
      assert.equal(job.result.cli_installed, false);
      assert.equal(job.result.skill_installed, false, 'a compatible Skill must not be reinstalled');
      assert.equal(job.result.skill_version, '1.1.5');
      assert.equal(readVersion(skillDir), '1.1.5', 'compatible Skill content should stay untouched');
      assert.equal(fs.readFileSync(path.join(skillDir, 'LOCAL-KEEP.txt'), 'utf8'), 'keep this compatible skill\n');
      assert.equal(fs.existsSync(path.join(home, 'runtime', 'backups')), false, 'keeping a compatible Skill should not create a backup');
      assert.equal(fs.existsSync(path.join(home, 'runtime', 'cli-venv')), false, 'keeping a compatible CLI should not create a managed venv');
      assert.equal(status.ready, true);
      assert.equal(status.skill.version, '1.1.5');
      assert.equal(status.skill.compatible, true);
    } finally {
      mounted.close();
    }
  }

  // 9. A plugin-only update accepts the existing compatible CLI/Skill and
  //    does not ask for any reinstall.
  {
    const pluginOnlyVersion = '1.2.0';
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omicsds-components-pluginonly-'));
    tempDirs.push(home);
    const skillDir = path.join(home, 'agent-skills', 'omicsds');
    copySkillDir(bundledSkillDir, skillDir);
    fs.writeFileSync(path.join(skillDir, 'KEEP-PLUGIN-UPDATE.txt'), 'existing toolchain\n', 'utf8');
    const isolatedPlugin = await import(pathToFileURL(path.join(
      copyPluginForIsolation((value) => { value.version = pluginOnlyVersion; }),
      'index.js',
    )).href);
    const mounted = mount({ home, skillDir, cli, python, dshVersion: '0.4.0-rc.1' }, isolatedPlugin);
    try {
      const statusRoute = mounted.route('/omicsds/api/components/status');
      const before = await invokeJson(statusRoute, 'GET');
      assert.equal(before.payload.plugin_version, pluginOnlyVersion);
      assert.deepEqual(before.payload.toolchain, toolchain);
      assert.equal(before.payload.cli.version, toolchain.version);
      assert.equal(before.payload.skill.version, toolchain.version);
      assert.equal(before.payload.cli.compatible, true);
      assert.equal(before.payload.skill.compatible, true);
      assert.equal(before.payload.ready, true,
        'a plugin-only update must not require reinstalling tools that are still inside the compatible range');

      const install = await invokeJson(mounted.route('/omicsds/api/components/install'), 'POST');
      assert.equal(install.payload.job.target_version, toolchain.version, 'install target should be the toolchain version, not the plugin version');
      assert.equal(install.payload.job.plugin_version, pluginOnlyVersion);
      const { job, status } = await waitForInstallJob(statusRoute, 15000);
      assert.equal(job.status, 'done', `plugin-only update should need no tool changes: ${job.error || ''}`);
      assert.equal(job.result.version, toolchain.version);
      assert.equal(job.result.plugin_version, pluginOnlyVersion);
      assert.equal(job.result.cli_installed, false);
      assert.equal(job.result.skill_installed, false);
      assert.equal(status.plugin_version, pluginOnlyVersion);
      assert.equal(status.toolchain.version, toolchain.version);
      assert.equal(status.skill.version, toolchain.version);
      assert.equal(status.ready, true);
      assert.equal(fs.readFileSync(path.join(skillDir, 'KEEP-PLUGIN-UPDATE.txt'), 'utf8'), 'existing toolchain\n');
      assert.equal(fs.existsSync(path.join(home, 'runtime', 'backups')), false);
    } finally {
      mounted.close();
    }
  }

  // 10. Installing tools for a newer plugin installs the declared toolchain
  //     target, not the plugin version.
  {
    const newerPluginVersion = '1.2.0';
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omicsds-components-toolchain-target-'));
    tempDirs.push(home);
    const skillDir = path.join(home, 'agent-skills', 'omicsds');
    const wheelPath = path.join(home, `omicsds-${toolchain.version}-py3-none-any.whl`);
    writeSyntheticWheel(wheelPath, toolchain.version);
    const isolatedPlugin = await import(pathToFileURL(path.join(
      copyPluginForIsolation((value) => { value.version = newerPluginVersion; }),
      'index.js',
    )).href);
    if (pathKey) process.env[pathKey] = '';
    const mounted = mount({
      home,
      skillDir,
      python,
      cliWheel: wheelPath,
      dshVersion: '0.4.0-rc.1',
    }, isolatedPlugin);
    try {
      const statusRoute = mounted.route('/omicsds/api/components/status');
      const before = await invokeJson(statusRoute, 'GET');
      assert.equal(before.payload.plugin_version, newerPluginVersion);
      assert.equal(before.payload.toolchain.version, toolchain.version);
      assert.equal(before.payload.cli.found, false);
      assert.equal(before.payload.skill.found, false);
      assert.equal(before.payload.ready, false);

      const install = await invokeJson(mounted.route('/omicsds/api/components/install'), 'POST');
      assert.equal(install.status, 200);
      assert.equal(install.payload.job.target_version, toolchain.version);
      assert.equal(install.payload.job.plugin_version, newerPluginVersion);
      const { job, status } = await waitForInstallJob(statusRoute, 120000);
      assert.equal(job.status, 'done', `toolchain-targeted install should finish successfully: ${job.error || ''}`);
      assert.equal(job.error, null);
      assert.equal(job.result.version, toolchain.version, 'installed toolchain version should follow the manifest toolchain target');
      assert.equal(job.result.plugin_version, newerPluginVersion);
      assert.equal(job.result.cli_installed, true);
      assert.equal(job.result.skill_installed, true);
      assert.equal(status.plugin_version, newerPluginVersion);
      assert.equal(status.toolchain.version, toolchain.version);
      assert.equal(status.ready, true);
      assert.equal(status.cli.mode, 'managed');
      assert.equal(status.cli.version, toolchain.version);
      assert.equal(status.cli.compatible, true);
      assert.equal(status.skill.version, toolchain.version);
      assert.equal(status.skill.compatible, true);
      assert.equal(readVersion(skillDir), toolchain.version);
      assert.equal(execFileSync(managedCli(home), ['--version'], { encoding: 'utf8' }).trim(), `omicsds ${toolchain.version}`);
    } finally {
      mounted.close();
      if (pathKey) process.env[pathKey] = savedPath;
    }
  }

  // 11. A toolchain major bump marks older CLI/Skill incompatible while a
  //     matching bundled Skill targets the new version.
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omicsds-components-major-'));
    tempDirs.push(home);
    const skillDir = path.join(home, 'agent-skills', 'omicsds');
    copySkillDir(bundledSkillDir, skillDir);
    setSkillVersion(skillDir, '1.0.5');
    const pluginDir = copyPluginForIsolation((value) => {
      value.version = '1.2.0';
      value.omicsds = { toolchain: { version: '2.0.0', compatible: '^2.0.0' } };
    });
    setSkillVersion(path.join(pluginDir, 'skill', 'omicsds'), '2.0.0');
    const isolatedPlugin = await import(pathToFileURL(path.join(pluginDir, 'index.js')).href);
    const mounted = mount({ home, skillDir, cli, python, dshVersion: '0.4.0-rc.1' }, isolatedPlugin);
    try {
      const statusRoute = mounted.route('/omicsds/api/components/status');
      const status = (await invokeJson(statusRoute, 'GET')).payload;
      assert.equal(status.plugin_version, '1.2.0');
      assert.deepEqual(status.toolchain, { version: '2.0.0', compatible: '^2.0.0' });
      assert.equal(status.cli.version, toolchain.version);
      assert.equal(status.skill.version, '1.0.5');
      assert.equal(status.cli.compatible, false, 'CLI outside the new major range should be incompatible');
      assert.equal(status.skill.compatible, false, 'Skill outside the new major range should be incompatible');
      assert.equal(status.ready, false);
      assert.equal(status.bundled_skill.version, '2.0.0');
      assert.equal(status.bundled_skill.matches_target, true);
    } finally {
      mounted.close();
    }
  }

  // 12. Legacy manifests without a toolchain declaration keep the strict rule:
  //     target = plugin version, compatible = exactly that version.
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omicsds-components-legacy-'));
    tempDirs.push(home);
    const skillDir = path.join(home, 'agent-skills', 'omicsds');
    copySkillDir(bundledSkillDir, skillDir);
    setSkillVersion(skillDir, '1.0.5');
    const isolatedPlugin = await import(pathToFileURL(path.join(
      copyPluginForIsolation((value) => { value.version = toolchain.version; delete value.omicsds; }),
      'index.js',
    )).href);
    const mounted = mount({ home, skillDir, cli, python, dshVersion: '0.4.0-rc.1' }, isolatedPlugin);
    try {
      const statusRoute = mounted.route('/omicsds/api/components/status');
      const before = await invokeJson(statusRoute, 'GET');
      assert.deepEqual(before.payload.toolchain, { version: toolchain.version, compatible: toolchain.version });
      assert.equal(before.payload.cli.compatible, true);
      assert.equal(before.payload.skill.compatible, false, 'legacy manifests require the exact plugin version');
      assert.equal(before.payload.ready, false);
      setSkillVersion(skillDir, toolchain.version);
      const after = await invokeJson(statusRoute, 'GET');
      assert.equal(after.payload.skill.compatible, true);
      assert.equal(after.payload.ready, true);
    } finally {
      mounted.close();
    }
  }

  console.log('omicsds DSH component status, update check, custom/editable protection, managed install and upgrade ok');
} finally {
  for (const dir of tempDirs) {
    try { removeTree(dir); } catch { /* best effort cleanup */ }
  }
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (savedDshInstallDir === undefined) delete process.env.DSH_INSTALL_DIR;
  else process.env.DSH_INSTALL_DIR = savedDshInstallDir;
  if (pathKey && process.env[pathKey] !== savedPath) process.env[pathKey] = savedPath;
}
