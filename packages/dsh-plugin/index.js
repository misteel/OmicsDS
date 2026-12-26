/**
 * Host half of the Omics Data DSH plugin.
 * Thin bridge: serve read-only catalog data to the browser panel and proxy
 * "create library" / "register library" to the local `omicsds` CLI.
 * No data files are written directly here.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const API = '/omicsds/api';

function resolveHome(config = {}) {
  if (config && typeof config.home === 'string' && config.home.trim()) return path.resolve(config.home.trim());
  if (process.env.OMICSDS_HOME) return path.resolve(process.env.OMICSDS_HOME);
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'OmicsDS');
  }
  return path.join(os.homedir(), '.local', 'share', 'omicsds');
}

function resolveCli(config = {}) {
  const candidates = [];
  if (config && typeof config.cli === 'string' && config.cli.trim()) candidates.push(config.cli.trim());
  if (process.env.OMICSDS_CLI) candidates.push(process.env.OMICSDS_CLI);
  // Development convenience: the plugin lives at <repo>/packages/dsh-plugin.
  const repoRoot = path.resolve(here, '..', '..');
  if (process.platform === 'win32') candidates.push(path.join(repoRoot, '.venv', 'Scripts', 'omicsds.exe'));
  else candidates.push(path.join(repoRoot, '.venv', 'bin', 'omicsds'));
  candidates.push('omicsds');
  for (const c of candidates) {
    if (path.isAbsolute(c) || c.includes(path.sep)) {
      if (fs.existsSync(c)) return c;
    } else {
      return c; // resolved through PATH; execFile will report a clear error if missing
    }
  }
  return null;
}

async function callCli(cli, args, home, timeout = 120000) {
  const { stdout } = await execFileAsync(cli, args, {
    cwd: here,
    env: { ...process.env, OMICSDS_HOME: home, PYTHONUTF8: '1' },
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout,
    windowsHide: true,
  });
  return stdout;
}

function readCache(home) {
  try {
    const text = fs.readFileSync(path.join(home, 'catalog.json'), 'utf8');
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function sendJson(res, status, obj) {
  try {
    if (res.writableEnded) return;
    const body = JSON.stringify(obj);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(body);
  } catch {
    /* response may already be closed */
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(new Error(`invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

export function apply(ctx, config = {}) {
  const home = resolveHome(config);
  const getCli = () => resolveCli(config);

  async function refreshState() {
    const cli = getCli();
    let warning = null;
    if (cli) {
      try {
        await callCli(cli, ['refresh', '--json'], home);
      } catch (err) {
        warning = `无法刷新目录：${err.message}`;
      }
    } else {
      warning = '未找到 omicsds CLI；仅显示本地缓存（如有）。';
    }
    const cached = readCache(home);
    if (!cached) {
      return { ok: false, error: warning || '未找到目录缓存；请先安装并运行 omicsds CLI，或检查库路径配置。' };
    }
    return {
      ...cached,
      ok: true,
      cli: { found: !!cli, path: cli || '', home, warning },
    };
  }

  function collect(webServer) {
    const disposers = [];
    const guard = (fn) => async (req, res) => {
      try {
        await fn(req, res);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || String(err) });
      }
    };
    const route = (method, pathName, handler) => {
      const wrapped = guard(async (req, res) => {
        if (req.method !== method) {
          sendJson(res, 405, { ok: false, error: `method ${req.method} not allowed; expected ${method}` });
          return;
        }
        await handler(req, res);
      });
      try {
        const dispose = webServer.register({ kind: 'exact', path: pathName, handler: wrapped });
        if (typeof dispose === 'function') disposers.push(dispose);
      } catch (err) {
        console.error(`[omicsds] register ${pathName} failed: ${err.message}`);
      }
    };

    route('GET', `${API}/health`, async (_req, res) => {
      const cli = getCli();
      sendJson(res, 200, {
        ok: true,
        home,
        cli: { found: !!cli, path: cli || '' },
        catalog_cached: fs.existsSync(path.join(home, 'catalog.json')),
      });
    });

    route('GET', `${API}/catalog`, async (_req, res) => {
      const state = await refreshState();
      sendJson(res, state.ok ? 200 : 503, state);
    });

    route('POST', `${API}/library/create`, async (req, res) => {
      const body = await readJsonBody(req);
      const targetPath = String(body.path || '').trim();
      const name = String(body.name || '').trim();
      const role = body.role === 'main' ? 'main' : 'other';
      const setDefault = body.setDefault === true;
      if (!targetPath) throw new Error('请填写库根目录路径');
      if (!name) throw new Error('请填写库名称');
      const cli = getCli();
      if (!cli) throw new Error('未找到 omicsds CLI，无法创建库');
      const args = ['library', 'create', '--path', targetPath, '--name', name, '--role', role];
      if (setDefault) args.push('--set-default');
      args.push('--json');
      const out = await callCli(cli, args, home);
      const created = JSON.parse(out);
      const state = await refreshState();
      if (!state.ok) return sendJson(res, 500, { ok: false, error: state.error || '库已创建但刷新目录失败', created });
      sendJson(res, 200, { ...state, created });
    });

    route('POST', `${API}/library/register`, async (req, res) => {
      const body = await readJsonBody(req);
      const targetPath = String(body.path || '').trim();
      const setDefault = body.setDefault === true;
      if (!targetPath) throw new Error('请填写已有库的根目录路径');
      const cli = getCli();
      if (!cli) throw new Error('未找到 omicsds CLI，无法登记库');
      const args = ['library', 'register', '--path', targetPath];
      if (setDefault) args.push('--set-default');
      args.push('--json');
      const out = await callCli(cli, args, home);
      const registered = JSON.parse(out);
      const state = await refreshState();
      if (!state.ok) return sendJson(res, 500, { ok: false, error: state.error || '库已登记但刷新目录失败', registered });
      sendJson(res, 200, { ...state, registered });
    });
    return disposers;
  }

  const setup = () => {
    let webServer;
    try {
      webServer = ctx.get?.('webServer') ?? ctx.webServer;
    } catch {
      webServer = null;
    }
    if (!webServer || typeof webServer.register !== 'function') return undefined;
    const disposers = collect(webServer);
    return () => {
      for (const dispose of disposers) {
        try { dispose(); } catch { /* ignore single disposer errors */ }
      }
    };
  };

  try {
    if (ctx.get?.('webServer') ?? ctx.webServer) {
      ctx.effect(() => setup());
    } else if (typeof ctx.inject === 'function') {
      ctx.effect(() => ctx.inject(['webServer'], () => setup()));
    }
  } catch (err) {
    console.error(`[omicsds] host setup failed: ${err.message}`);
  }
}

export default { apply };
