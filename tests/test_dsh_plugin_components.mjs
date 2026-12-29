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

function copyPluginForIsolation() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'omicsds-plugin-copy-'));
  tempDirs.push(base);
  const pluginDir = path.join(base, 'plugin');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.copyFileSync(path.join(root, 'packages', 'dsh-plugin', 'index.js'), path.join(pluginDir, 'index.js'));
  fs.copyFileSync(path.join(root, 'packages', 'dsh-plugin', 'package.json'), path.join(pluginDir, 'package.json'));
  copySkillDir(bundledSkillDir, path.join(pluginDir, 'skill', 'omicsds'));
  return pluginDir;
}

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
  // The Skill bundled in the plugin must be byte-identical to the repository Skill
  // and must declare the same version as the plugin and CLI.
  assert.equal(readVersion(bundledSkillDir), manifest.version, 'bundled Skill version should match the plugin version');
  assert.equal(readVersion(repoSkillDir), manifest.version, 'repository Skill version should match the plugin version');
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
  assert.ok(currentRelease, 'release.json should contain the current version');
  assert.equal(currentRelease.engines.dsh, manifest.engines.dsh, 'release.json should reuse the plugin engines.dsh range');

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
      assert.equal(status.dsh_version, '0.4.0-rc.1');
      assert.equal(status.platform, process.platform);
      assert.equal(status.arch, process.arch);
      assert.equal(status.python.found, true);
      assert.equal(status.python.supported, true);
      assert.equal(status.cli.found, true);
      assert.equal(status.cli.version, manifest.version);
      assert.equal(status.cli.mode, 'custom');
      assert.equal(status.cli.matches, true);
      assert.equal(status.cli.auto_update_skipped, true);
      assert.equal(status.skill.found, true);
      assert.equal(status.skill.version, manifest.version);
      assert.equal(status.skill.matches, true);
      assert.equal(status.bundled_skill.version, manifest.version);
      assert.equal(status.ready, true);
      assert.equal(status.install_job, null);

      const skillFile = path.join(skillDir, 'SKILL.md');
      const original = fs.readFileSync(skillFile, 'utf8');
      fs.writeFileSync(skillFile, original.replace(/^version: .*$/m, 'version: 0.9.0'), 'utf8');
      const stale = await invokeJson(statusRoute, 'GET');
      assert.equal(stale.payload.skill.version, '0.9.0');
      assert.equal(stale.payload.skill.matches, false);
      assert.equal(stale.payload.ready, false);

      removeTree(skillDir);
      const missing = await invokeJson(statusRoute, 'GET');
      assert.equal(missing.payload.skill.found, false);
      assert.equal(missing.payload.skill.matches, false);
      assert.equal(missing.payload.ready, false);
    } finally {
      mounted.close();
    }
  }

  // 2. Update checks select only releases compatible with the running DSH version.
  {
    let releases = [
      { version: '1.0.0', engines: { dsh: '^0.3.0-rc.3 || ^0.4.0-alpha.2' } },
      { version: '1.1.0', engines: { dsh: '^0.5.0' } },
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
        assert.deepEqual(initial.payload.compatible_releases, ['1.0.0', '0.4.5']);
        assert.equal(initial.payload.latest.version, '1.0.0');
        assert.equal(initial.payload.plugin_update_available, false);
        assert.ok(initial.payload.checked_at);

        respondWith([
          ...releases,
          { version: '1.2.0', engines: { dsh: '^0.4.0-alpha.2' } },
          { version: '2.0.0', engines: { dsh: '^0.3.0-rc.3' } },
          { version: '3.0.0' },
        ]);
        const newer = await invokeJson(checkRoute, 'GET');
        assert.equal(newer.status, 200);
        assert.equal(newer.payload.latest.version, '1.2.0');
        assert.equal(newer.payload.plugin_update_available, true);
        assert.ok(newer.payload.compatible_releases.includes('1.2.0'));
        assert.ok(!newer.payload.compatible_releases.includes('2.0.0'), 'releases for an older DSH minor line must be ignored');
        assert.ok(!newer.payload.compatible_releases.includes('3.0.0'), 'releases without engines.dsh must not be offered');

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
      } finally {
        mounted.close();
      }

      // A DSH 0.5 installation sees only the 0.5-compatible release.
      respondWith(releases);
      const mounted05 = mount({ home, releaseUrl, dshVersion: '0.5.0', updateTimeoutMs: 3000 });
      try {
        const on05 = await invokeJson(mounted05.route('/omicsds/api/updates/check'), 'GET');
        assert.equal(on05.status, 200);
        assert.deepEqual(on05.payload.compatible_releases, ['1.1.0']);
        assert.equal(on05.payload.latest.version, '1.1.0');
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
      assert.equal(before.payload.cli.version, manifest.version);
      assert.equal(before.payload.cli.auto_update_skipped, true);
      assert.equal(before.payload.skill.version, '0.9.0');

      const installRoute = mounted.route('/omicsds/api/components/install');
      const first = await invokeJson(installRoute, 'POST');
      const second = await invokeJson(installRoute, 'POST');
      assert.equal(first.status, 200);
      assert.equal(second.status, 200);
      assert.equal(first.payload.job.id, second.payload.job.id, 'install requests should share one running job');
      assert.equal(first.payload.job.target_version, manifest.version);

      const { job, status } = await waitForInstallJob(statusRoute, 30000);
      assert.equal(job.status, 'done', `install job should finish successfully: ${job.error || ''}`);
      assert.equal(job.error, null);
      assert.equal(job.result.version, manifest.version);
      assert.equal(job.result.skill_path, skillDir);
      assert.equal(job.result.cli_path, cli, 'matching editable CLI should be kept');
      assert.equal(status.ready, true);
      assert.equal(status.cli.mode, 'editable');
      assert.equal(status.cli.version, manifest.version);
      assert.equal(status.cli.matches, true);
      assert.equal(status.cli.auto_update_skipped, true);
      assert.equal(status.skill.version, manifest.version);
      assert.equal(status.skill.matches, true);
      assert.equal(status.install_job.status, 'done');
      assert.equal(fs.existsSync(path.join(home, 'runtime', 'cli-venv')), false, 'matching editable CLI should not trigger a managed venv');
      assert.ok(fs.existsSync(cli), 'editable development CLI should not be overwritten');
      assert.equal(readVersion(skillDir), manifest.version);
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
    const wheelPath = path.join(home, 'omicsds-1.0.0-py3-none-any.whl');
    writeSyntheticWheel(wheelPath, manifest.version);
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
      assert.equal(job.result.version, manifest.version);
      assert.equal(job.result.skill_path, skillDir);
      assert.equal(job.result.cli_path, managedCli(home));
      assert.equal(status.ready, true);
      assert.equal(status.cli.found, true);
      assert.equal(status.cli.mode, 'managed');
      assert.equal(status.cli.version, manifest.version);
      assert.equal(status.cli.matches, true);
      assert.equal(status.cli.auto_update_skipped, false);
      assert.equal(status.cli.path, job.result.cli_path);
      assert.equal(status.skill.version, manifest.version);
      assert.equal(status.skill.matches, true);
      assert.equal(fs.existsSync(managedCli(home)), true, 'fresh install should create the managed CLI');
      assert.equal(fs.existsSync(managedPython(home)), true, 'fresh install should create a private Python runtime');
      assert.equal(readVersion(skillDir), manifest.version);
      assert.ok(fs.existsSync(path.join(skillDir, 'LICENSE')), 'installed Skill should include its license');
      assert.equal(fs.existsSync(path.join(home, 'runtime', 'backups')), false, 'fresh Skill install needs no backup directory');
      const managedVersion = execFileSync(managedCli(home), ['--version'], { encoding: 'utf8' }).trim();
      assert.equal(managedVersion, `omicsds ${manifest.version}`);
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
    const wheelNew = path.join(home, 'omicsds-1.0.0-py3-none-any.whl');
    writeSyntheticWheel(wheelOld, '0.9.0');
    writeSyntheticWheel(wheelNew, manifest.version);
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
      assert.equal(status.ready, true);
      assert.equal(status.cli.mode, 'managed');
      assert.equal(status.cli.path, managedCli(home));
      assert.equal(status.cli.version, manifest.version);
      assert.equal(status.cli.matches, true);
      assert.equal(status.skill.version, manifest.version);
      assert.equal(status.skill.matches, true);
      assert.equal(readVersion(skillDir), manifest.version);
      const backupsRoot = path.join(home, 'runtime', 'backups');
      const backups = fs.readdirSync(backupsRoot).filter((name) => name.startsWith('skill-'));
      assert.ok(backups.length >= 1, 'Skill should be backed up before the upgrade');
      assert.equal(readVersion(path.join(backupsRoot, backups[0])), '0.9.0');
      const upgradedVersion = execFileSync(managedCli(home), ['--version'], { encoding: 'utf8' }).trim();
      assert.equal(upgradedVersion, `omicsds ${manifest.version}`);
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
