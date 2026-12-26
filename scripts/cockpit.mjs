#!/usr/bin/env node
// cockpit.mjs · 驾驶舱（只读观测面）服务与启动器
//
// 契约见 docs/cockpit-design.md（已评审闭合）。红线：
//   - 对框架与仓库只读：不写信箱、stateDir、仓库；不取 gate-lock；不触发 fetch/pull；
//     不 spawn watcher；不调 mailbox-watch 的 ensure/wait/stop/ack。
//   - 零持久化：除用户私有实例记录文件（进程退出即删）与可选 --log 外不落盘。
//   - 自身运行时例外：实例记录、按代活性通道、关停端点、只读内存的 idle 定时器。
//
// 用法：
//   node scripts/cockpit.mjs --launch [--no-open] [--replace|--no-replace]   启动或 attach，并打开页面
//   node scripts/cockpit.mjs --serve [--open] [--idle-exit <时长>] [--no-idle-exit] [--log <path>]
//   node scripts/cockpit.mjs --status | --stop | --forget
//
// 采集一律走现有只读 CLI 的子进程（主进程不做同步阻塞采集）；
// 事件检测用 (key, area, contentHash)；红项仅来自机检结论并带 2 帧滞回。
import { randomUUID, randomBytes, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  coordinatorOf,
  machineForHost,
  machinesOf,
  mailboxScopeDir,
  stripBom,
  validateTeamworkConfig,
} from './lib/teamwork-config.mjs';
import { resolveMailboxScopes } from './lib/mailbox-scopes.mjs';

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = path.resolve(SELF_DIR, '..', 'assets');

const INSTANCE_SCHEMA_VERSION = 1;
const SNAPSHOT_SCHEMA_VERSION = 1;

const DEFAULT_INTERVAL_MS = 15_000;
const MIN_RETRY_MS = 500;
const SOURCE_TIMEOUT_MS = 10_000;
const FRAME_MARGIN_MS = 5_000;
const CONCURRENCY = 4;
const OUTPUT_LIMIT = 8 * 1024 * 1024;
const FILE_HASH_MAX = 1024 * 1024;
const FILES_BUDGET = 32 * 1024 * 1024;
const API_FILE_MAX = 1024 * 1024;
const SESSION_MAX = 16;
const BOOTSTRAP_TTL_MS = 8_000;
const BOOTSTRAP_RATE_MAX = 8;
const BOOTSTRAP_RATE_WINDOW_MS = 60_000;
const IDLE_CHECK_MS = 60_000;
const DEFAULT_IDLE_EXIT_MS = 30 * 60_000;
const START_WAIT_MS = 15_000;
const START_HARD_MS = 60_000;
const HEALTH_TIMEOUT_MS = 2_000;
const HEALTH_RETRIES = 3;
const HEALTH_GAP_MS = 1_000;
const DRAIN_MIN_MS = 10_000;
const CLOSE_HARD_MS = 3_000;
const MAX_SOCKETS = 64;

const ENV_ALLOW = [
  'PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'SystemDrive', 'WINDIR', 'COMSPEC', 'PATHEXT',
  'TEMP', 'TMP', 'LANG', 'LC_ALL', 'TZ',
];

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function sha256hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

function hmacHex(token, message) {
  return createHmac('sha256', token).update(message).digest('hex');
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function isoNow() {
  return new Date().toISOString();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseDuration(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i.exec(text);
  if (!match) fail('COCKPIT_BAD_ARGS', `--idle-exit 需要时长（如 30m / 90s / 1h）：${value}`);
  const amount = Number(match[1]);
  const unit = (match[2] ?? 'ms').toLowerCase();
  const factor = unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60_000 : 3_600_000;
  return Math.max(1000, Math.round(amount * factor));
}

function parseArgs(argv) {
  const args = {
    serve: false, launch: false, status: false, stop: false, forget: false,
    open: false, noOpen: false, replace: false, noReplace: false,
    idleExitMs: DEFAULT_IDLE_EXIT_MS, noIdleExit: false,
    logPath: null, bootId: null, port: 0,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item === '--serve') args.serve = true;
    else if (item === '--launch') args.launch = true;
    else if (item === '--status') args.status = true;
    else if (item === '--stop') args.stop = true;
    else if (item === '--forget') args.forget = true;
    else if (item === '--open') args.open = true;
    else if (item === '--no-open') args.noOpen = true;
    else if (item === '--replace') args.replace = true;
    else if (item === '--no-replace') args.noReplace = true;
    else if (item === '--no-idle-exit') args.noIdleExit = true;
    else if (item === '--idle-exit') args.idleExitMs = parseDuration(argv[++i]);
    else if (item === '--log') args.logPath = path.resolve(argv[++i] ?? '');
    else if (item === '--boot-id') args.bootId = argv[++i] ?? null;
    else if (item === '--port') args.port = Number(argv[++i] ?? 0);
    else fail('COCKPIT_BAD_ARGS', `未知参数：${item}`);
  }
  const modes = [args.serve, args.launch, args.status, args.stop, args.forget].filter(Boolean).length;
  if (modes !== 1) fail('COCKPIT_BAD_ARGS', '必须且只能指定一个模式：--launch / --serve / --status / --stop / --forget');
  if (args.noIdleExit) args.idleExitMs = null;
  if (!Number.isInteger(args.port) || args.port < 0 || args.port > 65535) fail('COCKPIT_BAD_ARGS', '--port 必须是 0–65535 的整数');
  return args;
}

let logStream = null;
function openLog(logPath) {
  if (!logPath) return;
  const dir = path.dirname(logPath);
  fs.mkdirSync(dir, { recursive: true });
  logStream = fs.createWriteStream(logPath, { flags: 'a', mode: 0o600 });
}
function log(event, fields = {}) {
  if (!logStream) return;
  const safe = { at: isoNow(), event, ...fields };
  for (const key of Object.keys(safe)) {
    if (typeof safe[key] === 'string') {
      safe[key] = safe[key].replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]').replace(/([?#]).*$/, '$1[redacted]');
    }
  }
  try { logStream.write(`${JSON.stringify(safe)}\n`); } catch { /* 日志失败不影响服务 */ }
}

// ---------------------------------------------------------------------------
// 主仓解析 / 实例记录 / 代际通道
// ---------------------------------------------------------------------------

function resolveMainRoot(cwd = process.cwd()) {
  const result = spawnSync('git', ['worktree', 'list', '--porcelain', '-z'], { cwd, encoding: 'utf8', windowsHide: true });
  if (result.error || result.status !== 0) {
    fail('COCKPIT_NOT_IN_REPO', `无法在 ${cwd} 解析 git 工作树（${result.error?.message ?? result.stderr?.trim() ?? `exit=${result.status}`}）`);
  }
  const records = result.stdout.split('\0').filter((item) => item.trim() !== '');
  if (records.length === 0) fail('COCKPIT_NOT_IN_REPO', 'git worktree list 未返回任何工作树');
  const first = records[0];
  if (/^bare$/m.test(first)) fail('COCKPIT_NOT_IN_REPO', '主工作树是 bare 仓库，驾驶舱需要可读的工作树');
  const line = first.split('\n').find((item) => item.startsWith('worktree '));
  if (!line) fail('COCKPIT_NOT_IN_REPO', 'git worktree list 首条记录缺少 worktree 字段');
  const raw = line.slice('worktree '.length).trim();
  let resolved;
  try { resolved = fs.realpathSync(raw); } catch (error) { fail('COCKPIT_NOT_IN_REPO', `主工作树路径不可解析：${raw}（${error.message}）`); }
  return resolved;
}

function rootHashOf(mainRoot) {
  const normalized = process.platform === 'win32' ? mainRoot.toLowerCase() : mainRoot;
  return sha256hex(normalized).slice(0, 16);
}

function recordDirFor() {
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA;
    if (!base || !path.isAbsolute(base)) fail('COCKPIT_RUNTIME_DIR', 'LOCALAPPDATA 未设置或不是绝对路径，无法放置实例记录');
    return path.join(base, 'agentTeamWork', 'cockpit');
  }
  const xdg = process.env.XDG_RUNTIME_DIR;
  if (xdg && path.isAbsolute(xdg)) return xdg;
  return path.join(os.homedir(), '.local', 'state', 'agentTeamWork', 'cockpit');
}

function recordPathFor(mainRoot) {
  return path.join(recordDirFor(), `${rootHashOf(mainRoot)}.json`);
}

function channelNameFor(rootHash, bootId) {
  return `atw-cockpit-${sha256hex(`${rootHash}:${bootId}`).slice(0, 16)}`;
}

function channelAddressFor(rootHash, bootId) {
  const name = channelNameFor(rootHash, bootId);
  if (process.platform === 'win32') {
    const BS = String.fromCharCode(92);
    return `${BS}${BS}.${BS}pipe${BS}${name}`;
  }
  return path.join(recordDirFor(), `${name}.sock`);
}

function ensureRecordDir() {
  const dir = recordDirFor();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    const stat = fs.lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) fail('COCKPIT_RUNTIME_DIR', `实例记录目录不是普通目录：${dir}`);
    if (stat.uid !== process.geteuid?.()) fail('COCKPIT_RUNTIME_DIR', `实例记录目录不属于当前用户：${dir}`);
    if ((stat.mode & 0o077) !== 0) {
      try { fs.chmodSync(dir, 0o700); } catch { fail('COCKPIT_RUNTIME_DIR', `实例记录目录权限过宽且无法收紧：${dir}`); }
    }
  }
  return dir;
}

function readRecord(recordPath) {
  let text;
  try { text = fs.readFileSync(recordPath, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return null;
    fail('COCKPIT_RECORD_UNREADABLE', `实例记录不可读（${recordPath}）：${error.message}`);
  }
  let parsed;
  try { parsed = JSON.parse(stripBom(text)); } catch (error) {
    fail('COCKPIT_RECORD_CORRUPT', `实例记录损坏（${recordPath}）：${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.bootId !== 'string') {
    fail('COCKPIT_RECORD_CORRUPT', `实例记录结构非法（${recordPath}）`);
  }
  if (parsed.instanceSchemaVersion !== INSTANCE_SCHEMA_VERSION) {
    fail('COCKPIT_RECORD_VERSION', `实例记录版本不兼容（${recordPath}：${parsed.instanceSchemaVersion}）`);
  }
  return parsed;
}

function writeRecordAtomic(recordPath, next, { expect = null } = {}) {
  if (expect) {
    const current = readRecord(recordPath);
    if (!current) fail('COCKPIT_RECORD_CONFLICT', '实例记录已消失，拒绝写入');
    if (!safeEqual(current.controlToken, expect.controlToken) || current.bootId !== expect.bootId) {
      fail('COCKPIT_RECORD_CONFLICT', '实例记录已属于其他实例，拒绝覆盖');
    }
  }
  const dir = path.dirname(recordPath);
  const temporary = path.join(dir, `${path.basename(recordPath)}.${process.pid}.${randomUUID()}.tmp`);
  fs.writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  let lastError = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try { fs.renameSync(temporary, recordPath); return; } catch (error) {
      lastError = error;
      if (error.code !== 'EPERM' && error.code !== 'EBUSY' && error.code !== 'EACCES') break;
      sleepSync(40 * (attempt + 1));
    }
  }
  try { fs.rmSync(temporary, { force: true }); } catch { /* ignore */ }
  fail('COCKPIT_RECORD_WRITE', `实例记录写入失败（${recordPath}）：${lastError?.message ?? '未知错误'}`);
}

function sleepSync(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { /* 极短忙等，仅用于 rename 重试 */ }
}

function casDeleteRecord(recordPath, { expect }) {
  const dir = path.dirname(recordPath);
  const quarantine = path.join(dir, `${path.basename(recordPath)}.${process.pid}.${randomUUID()}.quarantine`);
  try { fs.renameSync(recordPath, quarantine); } catch (error) {
    if (error.code === 'ENOENT') return { deleted: false, reason: 'missing' };
    fail('COCKPIT_RECORD_DELETE', `实例记录隔离失败（${recordPath}）：${error.message}`);
  }
  let current = null;
  try { current = JSON.parse(stripBom(fs.readFileSync(quarantine, 'utf8'))); } catch { current = null; }
  const matches = current && current.bootId === expect.bootId && safeEqual(current.controlToken, expect.controlToken);
  if (!matches) {
    try { fs.renameSync(quarantine, recordPath); } catch { /* 保留 orphan，下面报错 */ }
    fail('COCKPIT_RECORD_CONFLICT', '实例记录内容已变化，拒绝删除（已尝试归位）');
  }
  fs.rmSync(quarantine, { force: true });
  return { deleted: true };
}

/** 通道挑战-应答：服务端发 nonce，客户端回 HMAC(token, nonce)，服务端回证明。 */
function probeChannel(address, token, timeoutMs = 1_500) {
  return new Promise((resolve) => {
    const socket = net.connect(address);
    let buffer = '';
    let sent = false;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(result);
    };
    const timer = setTimeout(() => finish({ status: 'silent', detail: `通道 ${timeoutMs}ms 内无响应` }), timeoutMs);
    socket.on('error', (error) => {
      clearTimeout(timer);
      const code = error.code ?? '';
      if (code === 'ECONNREFUSED' || code === 'ENOENT' || code === 'EPIPE') finish({ status: 'dead', detail: code });
      else finish({ status: 'unverifiable', detail: `${code}: ${error.message}` });
    });
    socket.on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split('\n').filter((item) => item !== '');
      if (lines.length >= 1 && !sent) {
        sent = true;
        let nonce = null;
        try { nonce = JSON.parse(lines[0]).nonce; } catch { clearTimeout(timer); finish({ status: 'unverifiable', detail: '通道首帧不是 JSON' }); return; }
        socket.write(`${JSON.stringify({ proof: hmacHex(token, nonce) })}\n`);
        return;
      }
      if (lines.length >= 2) {
        clearTimeout(timer);
        let first = null;
        let second = null;
        try { first = JSON.parse(lines[0]); second = JSON.parse(lines[1]); } catch {
          finish({ status: 'unverifiable', detail: '通道应答不是 JSON' });
          return;
        }
        const expected = hmacHex(token, `${first.nonce}:server`);
        if (!second.ok || !safeEqual(second.proof, expected)) {
          finish({ status: 'mismatch', detail: '通道证明不匹配（凭据不符或非本代实例）' });
          return;
        }
        finish({ status: 'alive', detail: 'ok', info: second });
      }
    });
  });
}

function httpCall(port, pathname, { method = 'GET', token = null, body = null, timeoutMs = HEALTH_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const payload = body === null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const request = http.request({
      host: '127.0.0.1', port, path: pathname, method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) } : {}),
      },
      timeout: timeoutMs,
    }, (response) => {
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size <= OUTPUT_LIMIT) chunks.push(chunk);
      });
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ ok: response.statusCode >= 200 && response.statusCode < 300, status: response.statusCode, json, text });
      });
    });
    request.on('timeout', () => { request.destroy(new Error('timeout')); });
    request.on('error', (error) => resolve({ ok: false, status: 0, json: null, text: '', error: error.message, code: error.code ?? null }));
    if (payload) request.write(payload);
    request.end();
  });
}

function verifyProcessIdentity(pid, bootId) {
  if (!Number.isInteger(pid) || pid <= 0) return { ok: false, reason: 'pid 非法' };
  if (process.platform === 'win32') {
    const script = `$p=Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; if($p){ "$($p.CommandLine)" }`;
    const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 5_000 });
    if (result.error || result.status !== 0) return { ok: false, reason: '无法查询进程命令行（PowerShell 不可用或被拦截）' };
    const commandLine = (result.stdout ?? '').trim();
    if (commandLine === '') return { ok: false, reason: '进程不存在或命令行不可读' };
    return commandLine.includes(bootId) ? { ok: true, reason: '命令行含本代 bootId' } : { ok: false, reason: '命令行不含本代 bootId' };
  }
  try {
    const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
    if (cmdline.trim() === '') return { ok: false, reason: '进程不存在' };
    return cmdline.includes(bootId) ? { ok: true, reason: 'cmdline 含本代 bootId' } : { ok: false, reason: 'cmdline 不含本代 bootId' };
  } catch {
    const result = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 5_000 });
    if (result.error || result.status !== 0) return { ok: false, reason: '无法查询进程命令行' };
    const commandLine = (result.stdout ?? '').trim();
    return commandLine.includes(bootId) ? { ok: true, reason: 'ps 命令行含本代 bootId' } : { ok: false, reason: 'ps 命令行不含本代 bootId' };
  }
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
    return true;
  } catch { return false; }
}

// ---------------------------------------------------------------------------
// 采集：子进程只读 CLI + 主进程异步只读源
// ---------------------------------------------------------------------------

function buildChildEnv() {
  const env = {};
  for (const key of ENV_ALLOW) {
    const value = process.env[key];
    if (typeof value === 'string' && value !== '') env[key] = value;
  }
  return env;
}

/** 服务进程自身需要的运行时目录变量（实例记录与代际通道位置），不放进工具子进程环境。 */
function buildServiceEnv() {
  const env = buildChildEnv();
  for (const key of ['LOCALAPPDATA', 'APPDATA', 'XDG_RUNTIME_DIR']) {
    const value = process.env[key];
    if (typeof value === 'string' && value !== '') env[key] = value;
  }
  return env;
}

function killTree(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
    try {
      spawnSync(path.join(systemRoot, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5_000 });
    } catch { /* 尽力而为 */ }
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    return;
  }
  try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* ignore */ } }
  setTimeout(() => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
  }, 400).unref?.();
}

function runTool(toolPath, toolArgs, { cwd, timeoutMs, signal }) {
  if (signal?.aborted) {
    return Promise.resolve({ state: 'error', exit: null, code: 'COCKPIT_SOURCE_ABORTED', detail: '采集被中止', json: null, durationMs: 0 });
  }
  return new Promise((resolve) => {
    const started = performance.now();
    let child;
    try {
      child = spawn(process.execPath, [toolPath, ...toolArgs], {
        cwd, env: buildChildEnv(), windowsHide: true, shell: false,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ state: 'error', exit: null, code: 'COCKPIT_SOURCE_SPAWN_FAILED', detail: error.message, json: null, durationMs: 0 });
      return;
    }
    let out = '';
    let err = '';
    let outBytes = 0;
    let errBytes = 0;
    let killed = null;
    const timer = setTimeout(() => { killed = 'timeout'; killTree(child); }, timeoutMs);
    const onAbort = () => { killed = 'aborted'; killTree(child); };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk) => {
      outBytes += chunk.length;
      if (outBytes > OUTPUT_LIMIT) { killed = 'output'; killTree(child); return; }
      out += chunk;
    });
    child.stderr.on('data', (chunk) => {
      errBytes += chunk.length;
      if (errBytes > OUTPUT_LIMIT) { killed = 'output'; killTree(child); return; }
      err += chunk;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ state: 'error', exit: null, code: 'COCKPIT_SOURCE_SPAWN_FAILED', detail: error.message, json: null, durationMs: Math.round(performance.now() - started) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const durationMs = Math.round(performance.now() - started);
      if (killed === 'timeout') { resolve({ state: 'timeout', exit: code, code: 'COCKPIT_SOURCE_TIMEOUT', detail: `超过 ${timeoutMs}ms`, json: null, durationMs }); return; }
      if (killed === 'output') { resolve({ state: 'error', exit: code, code: 'COCKPIT_SOURCE_OUTPUT_LIMIT', detail: `输出超过 ${OUTPUT_LIMIT} 字节`, json: null, durationMs }); return; }
      if (killed === 'aborted') { resolve({ state: 'error', exit: code, code: 'COCKPIT_SOURCE_ABORTED', detail: '采集被中止', json: null, durationMs }); return; }
      let json = null;
      try { json = JSON.parse(stripBom(out)); } catch { json = null; }
      if (json === null) {
        const detail = (err || out).trim().slice(0, 400) || `exit=${code}`;
        resolve({ state: 'error', exit: code, code: 'COCKPIT_SOURCE_BAD_OUTPUT', detail, json: null, durationMs });
        return;
      }
      resolve({ state: 'ok', exit: code, code: null, detail: null, json, durationMs });
    });
  });
}

function resolveToolPath(mainRoot, tool) {
  const candidates = [
    path.join(mainRoot, 'scripts', tool),
    path.join(mainRoot, 'scripts', 'agentTeamWork', 'scripts', tool),
    path.join(SELF_DIR, tool),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

async function loadConfigAsync(mainRoot) {
  const configPath = path.join(mainRoot, 'teamwork.config.json');
  let text = null;
  try { text = await fsp.readFile(configPath, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') {
      return {
        ok: false,
        code: 'COCKPIT_CONFIG_MISSING',
        detail: '未找到 teamwork.config.json——框架不预设名册，不对使用者做任何 agent 假设；'
          + '请先运行 node scripts/init.mjs，或复制 config/teamwork.config.example.json 到仓库根改名后按项目填写',
      };
    }
    return { ok: false, code: 'COCKPIT_CONFIG_UNREADABLE', detail: error.message };
  }
  let parsed;
  try { parsed = JSON.parse(stripBom(text)); } catch (error) {
    return { ok: false, code: 'COCKPIT_CONFIG_UNPARSABLE', detail: error.message };
  }
  try {
    const config = validateTeamworkConfig(parsed, configPath);
    return { ok: true, config, configPath };
  } catch (error) {
    return { ok: false, code: 'COCKPIT_CONFIG_INVALID', detail: error.message };
  }
}

function projectRoster(config) {
  return machinesOf(config).map((machine) => ({
    id: machine.id ?? null,
    host: machine.host ?? null,
    agents: machine.agents.map((agent) => ({ id: agent.id, role: agent.role, worktree: agent.worktree ?? null })),
  }));
}

function rosterRev(roster) {
  return sha256hex(JSON.stringify(roster));
}

async function collectFiles(ctx) {
  const { mainRoot, config } = ctx;
  const started = performance.now();
  const entries = [];
  let truncated = false;
  let budget = FILES_BUDGET;

  const mailboxRoot = path.join(mainRoot, config.mailboxDir);
  const scopes = resolveMailboxScopes(config, { mainRoot }).scopes ?? [];
  const tasks = [];
  for (const scope of scopes) {
    const machine = scope.machine?.id ?? '_local';
    const prefix = scope.machine?.id ? `${scope.machine.id}/` : '';
    for (const kind of ['task', 'report']) {
      tasks.push({ dir: path.join(scope.dir, kind), kind, machine, area: 'active', root: 'mailbox', prefix });
      tasks.push({ dir: path.join(scope.dir, kind, 'archive'), kind, machine, area: 'archive', root: 'mailbox', prefix });
    }
  }
  const delegationRoot = path.join(mainRoot, 'delegations');
  tasks.push({ dir: delegationRoot, kind: 'delegation', machine: '_global', area: 'active', root: 'delegations', prefix: '' });
  tasks.push({ dir: path.join(delegationRoot, 'archive'), kind: 'delegation', machine: '_global', area: 'archive', root: 'delegations', prefix: '' });
  if (config.roadmap) {
    const designRoot = path.resolve(mainRoot, config.roadmap.designDir);
    tasks.push({
      dir: path.dirname(path.join(designRoot, config.roadmap.file)),
      kind: 'roadmap', machine: '_global', area: 'active', root: 'design', prefix: '',
      only: path.basename(config.roadmap.file),
    });
  }

  for (const task of tasks) {
    let names;
    try {
      names = (await fsp.readdir(task.dir, { withFileTypes: true }))
        .filter((item) => item.isFile() && item.name !== '.gitkeep' && item.name.endsWith('.md'))
        .map((item) => item.name);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue;
      return { state: 'error', code: 'COCKPIT_FILES_UNREADABLE', detail: `${task.dir}: ${error.message}`, durationMs: Math.round(performance.now() - started) };
    }
    for (const name of names) {
      if (task.only && name !== task.only) continue;
      const filePath = path.join(task.dir, name);
      let stat;
      try { stat = await fsp.stat(filePath); } catch { continue; }
      const rootRelPath = `${task.prefix}${task.kind === 'roadmap' ? name : `${task.kind}/${task.area === 'archive' ? 'archive/' : ''}${name}`}`;
      const entry = {
        key: `${task.machine}:${task.kind}/${name}`,
        root: task.root,
        rootRelPath,
        area: task.area,
        kind: task.kind,
        size: stat.size,
        mtimeMs: Math.trunc(stat.mtimeMs),
        contentHash: null,
      };
      const hashable = task.area === 'active' && (task.kind === 'task' || task.kind === 'report');
      if (hashable) {
        if (stat.size > FILE_HASH_MAX || budget - stat.size < 0) {
          truncated = true;
        } else {
          try {
            const buffer = await fsp.readFile(filePath);
            budget -= buffer.length;
            entry.contentHash = sha256hex(buffer);
          } catch { entry.contentHash = null; }
        }
      }
      entries.push(entry);
    }
  }
  entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { state: 'ok', code: null, detail: null, entries, truncated, durationMs: Math.round(performance.now() - started) };
}

// ---------------------------------------------------------------------------
// 归一化与事件
// ---------------------------------------------------------------------------

function normalizeChain(json) {
  const chains = new Map();
  const problems = new Map();
  for (const scope of json?.scopes ?? []) {
    const machine = scope.machine ?? '_local';
    for (const chain of scope.chains ?? []) {
      const key = `${machine}:${chain.base}`;
      chains.set(key, {
        key, machine, base: chain.base,
        status: chain.status,
        errors: Array.isArray(chain.errors) ? [...chain.errors] : [],
      });
    }
    for (const problem of scope.problems ?? []) {
      problems.set(`${machine}|${problem.code}|${problem.detail}`, { machine, code: problem.code, detail: problem.detail });
    }
  }
  return { chains, problems };
}

function normalizeRoadmap(json) {
  const items = new Map();
  for (const item of json?.items ?? []) {
    items.set(item.id, {
      id: item.id,
      openQuestions: item.openQuestions ?? 0,
      dispatchEligibility: item.dispatchEligibility ?? null,
      execution: item.execution ?? null,
    });
  }
  const problems = new Map();
  for (const problem of json?.problems ?? []) problems.set(`${problem.code}|${problem.detail}`, { code: problem.code, detail: problem.detail });
  return { enabled: json?.enabled === true, items, problems, raw: json };
}

function normalizeWorktree(json) {
  const rows = new Map();
  for (const row of json?.worktrees ?? []) {
    const key = row.alias ?? row.path ?? '(unknown)';
    rows.set(key, {
      key,
      head: row.head ?? null,
      branch: row.branch ?? null,
      dirty: Array.isArray(row.dirty) ? row.dirty : [],
    });
  }
  return { rows, abnormal: json?.localMailbox?.abnormal === true, abnormalChains: json?.localMailbox?.abnormalChains ?? [] };
}

function normalizeGate(json) {
  const record = json?.record ?? null;
  return { record: record ? { pid: record.pid ?? null, owner: record.owner ?? null, startedAt: record.startedAt ?? null } : null };
}

function normalizeWatcher(json) {
  return {
    running: json?.running === true,
    stopRequested: json?.stopRequested === true,
    sequence: json?.sequence ?? 0,
    pendingId: json?.pending?.id ?? null,
    // 换代交接标记状态（v0.3.0）：无标记 / 损坏时为 null
    handoverState: json?.handover?.state ?? null,
  };
}

function normalizeFiles(entries) {
  const map = new Map();
  for (const entry of entries) map.set(entry.key, entry);
  return map;
}

function eventsForChain(prev, cur, sourceId, since, push) {
  for (const [key, chain] of cur.chains) {
    const before = prev?.chains.get(key);
    if (!before) { push('chain_added', sourceId, key, { from: null, to: chain.status, since }); continue; }
    if (before.status !== chain.status) push('chain_status_changed', sourceId, key, { from: before.status, to: chain.status, since });
    const beforeErrors = new Set(before.errors);
    const currentErrors = new Set(chain.errors);
    for (const error of chain.errors) if (!beforeErrors.has(error)) push('chain_problem_changed', sourceId, key, { from: null, to: error, since });
    for (const error of before.errors) if (!currentErrors.has(error)) push('chain_problem_changed', sourceId, key, { from: error, to: null, since });
  }
  for (const key of prev?.chains.keys() ?? []) {
    if (!cur.chains.has(key)) push('chain_removed', sourceId, key, { from: prev.chains.get(key).status, to: null, since });
  }
  for (const [key, problem] of cur.problems) {
    if (!prev?.problems.has(key)) push('chain_problem_changed', sourceId, `${problem.machine}:mailbox`, { from: null, to: `${problem.code}: ${problem.detail}`, since });
  }
  for (const key of prev?.problems.keys() ?? []) {
    if (!cur.problems.has(key)) {
      const problem = prev.problems.get(key);
      push('chain_problem_changed', sourceId, `${problem.machine}:mailbox`, { from: `${problem.code}: ${problem.detail}`, to: null, since });
    }
  }
}

function eventsForRoadmap(prev, cur, sourceId, since, push) {
  if (!cur.enabled) return;
  if (prev && !prev.enabled) return; // enabled 翻转：只重置基线
  const clean = cur.problems.size === 0;
  for (const [id, item] of cur.items) {
    const before = prev?.items.get(id);
    if (!before) { push('roadmap_item_added', sourceId, id, { from: null, to: item.execution, since }); continue; }
    if (before.execution !== item.execution || before.dispatchEligibility !== item.dispatchEligibility || before.openQuestions !== item.openQuestions) {
      push('roadmap_item_changed', sourceId, id, {
        from: `${before.execution}/${before.dispatchEligibility}/q${before.openQuestions}`,
        to: `${item.execution}/${item.dispatchEligibility}/q${item.openQuestions}`,
        since,
      });
    }
  }
  if (prev && clean) {
    for (const id of prev.items.keys()) {
      if (!cur.items.has(id)) push('roadmap_item_removed', sourceId, id, { from: prev.items.get(id).execution, to: null, since });
    }
  }
}

function eventsForWorktree(prev, cur, sourceId, since, push) {
  for (const [key, row] of cur.rows) {
    const before = prev?.rows.get(key);
    const signature = `${row.head ?? '-'}/${row.branch ?? '-'}/dirty${row.dirty.length}`;
    if (!before) { push('worktree_changed', sourceId, key, { from: null, to: signature, since }); continue; }
    const beforeSignature = `${before.head ?? '-'}/${before.branch ?? '-'}/dirty${before.dirty.length}`;
    if (beforeSignature !== signature) push('worktree_changed', sourceId, key, { from: beforeSignature, to: signature, since });
  }
}

function eventsForGate(prev, cur, sourceId, since, push) {
  const before = prev?.record ?? null;
  const now = cur.record;
  const beforeSig = before ? `${before.owner ?? '-'}/${before.pid ?? '-'}` : null;
  const nowSig = now ? `${now.owner ?? '-'}/${now.pid ?? '-'}` : null;
  if (beforeSig !== nowSig) push('gate_lock_changed', sourceId, 'gate', { from: beforeSig, to: nowSig, since });
}

function eventsForWatcher(prev, cur, sourceId, since, push) {
  const before = prev ?? null;
  const beforeSig = before ? `run${before.running ? 1 : 0}/stop${before.stopRequested ? 1 : 0}/seq${before.sequence}/pend${before.pendingId ?? '-'}/ho${before.handoverState ?? '-'}` : null;
  const nowSig = `run${cur.running ? 1 : 0}/stop${cur.stopRequested ? 1 : 0}/seq${cur.sequence}/pend${cur.pendingId ?? '-'}/ho${cur.handoverState ?? '-'}`;
  if (beforeSig !== nowSig) push('watcher_changed', sourceId, sourceId, { from: beforeSig, to: nowSig, since });
}

function eventsForFiles(prev, cur, sourceId, since, push) {
  for (const [key, entry] of cur) {
    const before = prev?.get(key);
    const evidence = `${entry.root}:${entry.rootRelPath}`;
    if (!before) { push('file_added', sourceId, key, { from: null, to: entry.area, since, evidence }); continue; }
    if (before.area === 'active' && entry.area === 'archive') {
      push('file_archived', sourceId, key, { from: 'active', to: 'archive', since, evidence });
      continue;
    }
    if (before.area === 'active' && entry.area === 'active'
      && before.contentHash && entry.contentHash && before.contentHash !== entry.contentHash) {
      push('file_rewritten', sourceId, key, { from: before.contentHash.slice(0, 12), to: entry.contentHash.slice(0, 12), since, evidence });
    }
  }
  for (const key of prev?.keys() ?? []) {
    if (!cur.has(key)) {
      const before = prev.get(key);
      push('file_removed', sourceId, key, { from: before.area, to: null, since, evidence: `${before.root}:${before.rootRelPath}` });
    }
  }
}

// ---------------------------------------------------------------------------
// 服务
// ---------------------------------------------------------------------------

async function runServer(args) {
  const mainRoot = resolveMainRoot();
  const rootHash = rootHashOf(mainRoot);
  const recordPath = recordPathFor(mainRoot);
  ensureRecordDir();

  const selfBoot = !args.bootId;
  const bootId = args.bootId ?? randomUUID();
  let controlToken = null;
  let record = null;

  if (selfBoot) {
    // 手动 --serve：自身充当 launcher（创建 starting 记录）
    controlToken = randomBytes(32).toString('base64url');
    try {
      fs.writeFileSync(recordPath, `${JSON.stringify({
        instanceSchemaVersion: INSTANCE_SCHEMA_VERSION, state: 'starting', bootId,
        launcherPid: process.pid, serverPid: process.pid, pid: null, startedAt: null,
        mainRoot, port: null, controlToken, channel: channelAddressFor(rootHash, bootId), createdAt: isoNow(),
      }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    } catch (error) {
      if (error.code === 'EEXIST') fail('COCKPIT_INSTANCE_EXISTS', `已有实例记录：${recordPath}（用 --launch / --status / --stop 处理）`);
      fail('COCKPIT_RECORD_WRITE', `无法创建实例记录（${recordPath}）：${error.message}`);
    }
  } else {
    const stdinToken = await readStdinToken();
    if (!stdinToken) fail('COCKPIT_BAD_ARGS', '由 launcher 启动时必须经 stdin 传入 controlToken');
    controlToken = stdinToken;
    record = readRecord(recordPath);
    if (!record) fail('COCKPIT_RECORD_MISSING', `实例记录不存在：${recordPath}`);
    if (record.bootId !== bootId || !safeEqual(record.controlToken, controlToken)) {
      fail('COCKPIT_RECORD_CONFLICT', '实例记录不属于本代启动（bootId 或凭据不符）');
    }
    if (record.state !== 'starting') fail('COCKPIT_RECORD_CONFLICT', `实例记录状态不是 starting：${record.state}`);
  }

  const startedAtIso = isoNow();
  const channelAddress = channelAddressFor(rootHash, bootId);

  // 第一步：绑定代际通道（在任何耗时初始化之前）
  const channelServer = net.createServer((socket) => {
    const nonce = randomBytes(16).toString('hex');
    socket.write(`${JSON.stringify({ nonce })}\n`);
    let buffer = '';
    let authed = false;
    socket.on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split('\n').filter((item) => item !== '');
      if (lines.length >= 1 && !authed) {
        let proof = null;
        try { proof = JSON.parse(lines[0]).proof; } catch { socket.destroy(); return; }
        if (!safeEqual(proof, hmacHex(controlToken, nonce))) { socket.destroy(); return; }
        authed = true;
        socket.write(`${JSON.stringify({
          ok: true,
          proof: hmacHex(controlToken, `${nonce}:server`),
          state: phase, pid: process.pid, bootId, mainRoot, instanceSchemaVersion: INSTANCE_SCHEMA_VERSION,
        })}\n`);
        return;
      }
      if (lines.length >= 2 && authed) {
        try {
          const message = JSON.parse(lines[1]);
          if (message.cmd === 'shutdown') { socket.end(); void shutdown('channel'); }
        } catch { /* ignore */ }
      }
    });
    socket.on('error', () => { /* 通道连接错误不影响服务 */ });
  });
  await new Promise((resolve, reject) => {
    channelServer.once('error', (error) => {
      if (error.code === 'EADDRINUSE') reject(Object.assign(new Error('代际通道已被占用（fail-closed，不删除已有端点）'), { code: 'COCKPIT_CHANNEL_IN_USE' }));
      else reject(Object.assign(new Error(`代际通道绑定失败：${error.message}`), { code: 'COCKPIT_CHANNEL_FAILED' }));
    });
    channelServer.listen(channelAddress, resolve);
  });
  log('channel_bound', { channel: channelAddress });

  // 条件写入自身 serverPid（仅当记录仍为本代 starting）
  const currentRecord = readRecord(recordPath);
  if (currentRecord && currentRecord.bootId === bootId && currentRecord.state === 'starting') {
    writeRecordAtomic(recordPath, { ...currentRecord, serverPid: process.pid }, { expect: { controlToken, bootId } });
  }

  const ctx = {
    mainRoot, rootHash, recordPath, bootId, controlToken, channelAddress, startedAtIso,
    config: null, configPath: null, configError: null,
  };

  const sessionTokens = new Map();
  const bootstrapCodes = new Map();
  const bootstrapIssued = [];
  const alertState = new Map();
  const prevBySource = new Map();
  let frameId = 0;
  let lastFrame = null;
  let frameInFlight = null;
  let truncated = false;
  let phase = 'ready';
  let drainReason = null;
  let drainCancelable = false;
  let drainTimer = null;
  let shutdownPromise = null;
  let lastRequestAt = performance.now();
  let sockets = new Set();
  let frameAbort = null;
  let activeDataRequests = 0;

  const idleExitMs = args.idleExitMs;

  // ---------------- HTTP ----------------
  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      log('request_error', { message: error.message });
      try { sendJson(res, 500, { error: 'internal' }); } catch { /* ignore */ }
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 50;
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    if (sockets.size > MAX_SOCKETS) socket.destroy();
  });

  function sendCommonHeaders(res) {
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https: data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'no-store');
  }

  function sendJson(res, status, payload) {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    sendCommonHeaders(res);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Length', String(body.length));
    res.statusCode = status;
    res.end(body);
  }

  function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
    const body = Buffer.from(text, 'utf8');
    sendCommonHeaders(res);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', String(body.length));
    res.statusCode = status;
    res.end(body);
  }

  function expectedOrigins() {
    const port = server.address()?.port;
    return [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
  }

  function hostAndOriginOk(req) {
    const port = server.address()?.port;
    const host = req.headers.host ?? '';
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false;
    const origin = req.headers.origin;
    if (origin !== undefined) {
      if (origin === 'null') return false;
      if (!expectedOrigins().includes(origin)) return false;
    }
    return true;
  }

  function bearerToken(req) {
    const header = req.headers.authorization;
    if (typeof header !== 'string') return null;
    const match = /^Bearer ([A-Za-z0-9._-]+)$/.exec(header.trim());
    return match ? match[1] : null;
  }

  function authorized(req) {
    const token = bearerToken(req);
    if (!token) return false;
    if (safeEqual(token, controlToken)) return true;
    for (const candidate of sessionTokens.keys()) if (safeEqual(token, candidate)) return true;
    return false;
  }

  async function readBody(req, limit = 1024) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) { reject(Object.assign(new Error('body too large'), { code: 'BODY_LIMIT' })); req.destroy(); return; }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  async function serveStatic(res, name, contentType) {
    try {
      const body = await fsp.readFile(path.join(ASSETS_DIR, name));
      sendCommonHeaders(res);
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Length', String(body.length));
      res.statusCode = 200;
      res.end(body);
    } catch {
      sendText(res, 404, 'not found');
    }
  }

  function dataRequestGuard(req, res) {
    // 仅数据面请求刷新 lastRequestAt；health / bootstrap / session / shutdown 不刷新
    lastRequestAt = performance.now();
    activeDataRequests += 1;
    res.once('close', () => { activeDataRequests = Math.max(0, activeDataRequests - 1); });
    if (phase === 'draining') {
      if (drainCancelable) {
        cancelDrain();
        return true;
      }
      sendJson(res, 503, { error: 'draining', state: phase });
      return false;
    }
    if (phase !== 'ready') {
      sendJson(res, 503, { error: 'closing', state: phase });
      return false;
    }
    return true;
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname;

    if (!hostAndOriginOk(req)) { sendJson(res, 403, { error: 'forbidden' }); return; }
    if (req.method === 'OPTIONS') { sendJson(res, 405, { error: 'method not allowed' }); return; }

    if (pathname === '/' && req.method === 'GET') { await serveStatic(res, 'cockpit.html', 'text/html; charset=utf-8'); return; }
    if (pathname === '/cockpit.css' && req.method === 'GET') { await serveStatic(res, 'cockpit.css', 'text/css; charset=utf-8'); return; }
    if (pathname === '/cockpit.core.js' && req.method === 'GET') { await serveStatic(res, 'cockpit.core.js', 'text/javascript; charset=utf-8'); return; }
    if (pathname === '/cockpit.ui.js' && req.method === 'GET') { await serveStatic(res, 'cockpit.ui.js', 'text/javascript; charset=utf-8'); return; }

    if (pathname === '/favicon.ico') { sendCommonHeaders(res); res.statusCode = 204; res.end(); return; }

    // 项目介绍板块的仓内图片：只放行 <mainRoot>/assets/ 下的图片文件（basename，不含路径分隔符）
    if (pathname.startsWith('/repo-assets/') && req.method === 'GET') {
      let name = '';
      try { name = decodeURIComponent(pathname.slice('/repo-assets/'.length)); } catch { name = ''; }
      if (!/^[A-Za-z0-9._-]+\.(svg|png|jpe?g|webp|gif)$/i.test(name)) { sendText(res, 404, 'not found'); return; }
      const assetsDir = path.join(ctx.mainRoot, 'assets');
      let real = null;
      let realDir = assetsDir;
      try { real = await fsp.realpath(path.join(assetsDir, name)); } catch { real = null; }
      try { realDir = await fsp.realpath(assetsDir); } catch { realDir = assetsDir; }
      if (!real || !real.toLowerCase().startsWith(realDir.toLowerCase() + path.sep)) { sendText(res, 404, 'not found'); return; }
      let stat = null;
      try { stat = await fsp.stat(real); } catch { stat = null; }
      if (!stat || !stat.isFile() || stat.size > API_FILE_MAX) { sendText(res, 404, 'not found'); return; }
      const buffer = await fsp.readFile(real);
      const type = /\.svg$/i.test(name) ? 'image/svg+xml'
        : /\.png$/i.test(name) ? 'image/png'
        : /\.jpe?g$/i.test(name) ? 'image/jpeg'
        : /\.webp$/i.test(name) ? 'image/webp' : 'image/gif';
      sendCommonHeaders(res);
      // SVG 作为独立文档打开时也禁止脚本执行
      res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox");
      res.setHeader('Content-Type', type);
      res.setHeader('Content-Length', String(buffer.length));
      res.statusCode = 200;
      res.end(buffer);
      return;
    }

    if (!pathname.startsWith('/api/')) { sendText(res, 404, 'not found'); return; }

    if (pathname === '/api/session' && req.method === 'POST') {
      const contentType = String(req.headers['content-type'] ?? '');
      if (!contentType.startsWith('application/json')) { sendJson(res, 415, { error: 'unsupported media type' }); return; }
      const origin = req.headers.origin;
      if (origin === undefined || !expectedOrigins().includes(origin)) { sendJson(res, 403, { error: 'forbidden' }); return; }
      let body;
      try { body = JSON.parse(await readBody(req)); } catch { sendJson(res, 400, { error: 'bad request' }); return; }
      const code = typeof body?.code === 'string' ? body.code : null;
      const now = Date.now();
      for (const [key, expiresAt] of bootstrapCodes) if (expiresAt <= now) bootstrapCodes.delete(key);
      if (!code || !bootstrapCodes.has(code)) { sendJson(res, 401, { error: 'invalid code' }); return; }
      bootstrapCodes.delete(code); // 原子消费：先删再发令牌
      const token = randomBytes(32).toString('base64url');
      sessionTokens.set(token, now);
      while (sessionTokens.size > SESSION_MAX) {
        const oldest = sessionTokens.keys().next().value;
        sessionTokens.delete(oldest);
      }
      sendJson(res, 200, { token });
      return;
    }

    if (!authorized(req)) { sendJson(res, 401, { error: 'unauthorized' }); return; }

    if (pathname === '/api/health' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true, bootId, pid: process.pid, startedAt: startedAtIso,
        mainRoot, instanceSchemaVersion: INSTANCE_SCHEMA_VERSION, state: phase,
      });
      return;
    }

    if (pathname === '/api/bootstrap' && req.method === 'POST') {
      if (!safeEqual(bearerToken(req) ?? '', controlToken)) { sendJson(res, 403, { error: 'control token required' }); return; }
      const now = Date.now();
      while (bootstrapIssued.length > 0 && now - bootstrapIssued[0] > BOOTSTRAP_RATE_WINDOW_MS) bootstrapIssued.shift();
      if (bootstrapIssued.length >= BOOTSTRAP_RATE_MAX) { sendJson(res, 429, { error: 'rate limited' }); return; }
      bootstrapIssued.push(now);
      const code = randomBytes(24).toString('base64url');
      const expiresAt = now + BOOTSTRAP_TTL_MS;
      bootstrapCodes.set(code, expiresAt);
      sendJson(res, 200, { code, expiresAt: new Date(expiresAt).toISOString() });
      return;
    }

    if (pathname === '/api/shutdown' && req.method === 'POST') {
      sendJson(res, 202, { ok: true });
      setImmediate(() => { void shutdown('http'); });
      return;
    }

    if (pathname === '/api/state' && req.method === 'GET') {
      if (!dataRequestGuard(req, res)) return;
      const frame = await getFrame();
      sendJson(res, 200, { snapshot: frame.snapshot, retryAfterMs: frame.retryAfterMs });
      return;
    }

    if (pathname === '/api/file' && req.method === 'GET') {
      if (!dataRequestGuard(req, res)) return;
      await handleFile(url, res);
      return;
    }

    sendJson(res, 404, { error: 'not found' });
  }

  async function handleFile(url, res) {
    const rootId = url.searchParams.get('root');
    const relPath = url.searchParams.get('path');
    if (!rootId || !relPath) { sendText(res, 400, 'bad request'); return; }
    const config = ctx.config;
    const roots = { repo: ctx.mainRoot };
    if (config) {
      roots.mailbox = path.join(ctx.mainRoot, config.mailboxDir);
      roots.delegations = path.join(ctx.mainRoot, 'delegations');
      roots.design = config.roadmap ? path.resolve(ctx.mainRoot, config.roadmap.designDir) : null;
    }
    const root = roots[rootId];
    if (!root) { sendText(res, config ? 404 : 503, config ? 'unknown root' : 'config unavailable'); return; }
    if (rootId === 'repo') {
      // 仓根只允许读 README（项目介绍板块），不允许借此读任意仓内文件
      if (!/^(readme)(\.[A-Za-z0-9_-]+)?\.md$/i.test(String(relPath).trim())) { sendText(res, 403, 'only root README is readable'); return; }
    }
    let realRoot;
    try { realRoot = await fsp.realpath(root); } catch { sendText(res, 404, 'root unavailable'); return; }
    const parsed = path.parse(realRoot);
    if (realRoot === parsed.root || (process.platform !== 'win32' && realRoot === os.homedir())) {
      sendText(res, 403, 'root too broad');
      return;
    }
    const decoded = decodeURIComponent(relPath);
    if (decoded.includes('\0')) { sendText(res, 400, 'bad path'); return; }
    const segments = decoded.split(/[\\/]+/);
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) { sendText(res, 400, 'bad path'); return; }
    if (path.isAbsolute(decoded) || /^[A-Za-z]:/.test(decoded) || decoded.startsWith('\\\\') || decoded.startsWith('//')) {
      sendText(res, 400, 'bad path');
      return;
    }
    if (segments.some((segment) => segment.includes(':') || /[\x00-\x1f]/.test(segment))) { sendText(res, 400, 'bad path'); return; }
    if (segments.some((segment) => /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(segment))) { sendText(res, 400, 'bad path'); return; }
    if (segments.some((segment) => /^[A-Za-z0-9_~-]{1,6}~[0-9](\.[A-Za-z0-9_]+)?$/.test(segment))) { sendText(res, 400, 'bad path'); return; }
    const target = path.join(realRoot, ...segments);
    let lstat;
    try { lstat = await fsp.lstat(target); } catch { sendText(res, 404, 'not found'); return; }
    if (!lstat.isFile() || lstat.isSymbolicLink()) { sendText(res, 403, 'not a regular file'); return; }
    let realTarget;
    try { realTarget = await fsp.realpath(target); } catch { sendText(res, 404, 'not found'); return; }
    const relative = path.relative(realRoot, realTarget);
    const inside = relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
    if (!inside) { sendText(res, 403, 'outside root'); return; }
    if (process.platform === 'win32' && !realTarget.toLowerCase().startsWith(realRoot.toLowerCase() + path.sep)) {
      sendText(res, 403, 'outside root');
      return;
    }
    let handle;
    try { handle = await fsp.open(realTarget, 'r'); } catch { sendText(res, 404, 'not found'); return; }
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > API_FILE_MAX) { sendText(res, 413, 'file too large'); return; }
      const buffer = Buffer.alloc(stat.size);
      await handle.read(buffer, 0, stat.size, 0);
      sendText(res, 200, buffer.toString('utf8'));
    } finally {
      await handle.close().catch(() => {});
    }
  }

  // ---------------- 帧 ----------------
  async function getFrame() {
    const now = Date.now();
    if (frameInFlight) {
      if (!lastFrame) return frameInFlight.promise;
      const remaining = Math.max(MIN_RETRY_MS, Math.min(DEFAULT_INTERVAL_MS, frameBudgetMs() - (now - frameInFlight.startedAt)));
      return { snapshot: withCached(lastFrame.snapshot), retryAfterMs: remaining };
    }
    if (lastFrame && now - lastFrame.startedAt < DEFAULT_INTERVAL_MS) {
      return {
        snapshot: withCached(lastFrame.snapshot),
        retryAfterMs: Math.max(MIN_RETRY_MS, lastFrame.startedAt + DEFAULT_INTERVAL_MS - now),
      };
    }
    return startFrame();
  }

  function withCached(snapshot) {
    return { ...snapshot, cached: true };
  }

  let lastSourceCount = 4;
  function frameBudgetMs() {
    return Math.ceil(lastSourceCount / CONCURRENCY) * SOURCE_TIMEOUT_MS + FRAME_MARGIN_MS;
  }

  function startFrame() {
    const startedAt = Date.now();
    frameAbort = new AbortController();
    const promise = (async () => {
      const frame = await collectFrame(startedAt, frameAbort.signal);
      lastFrame = { snapshot: frame, startedAt };
      frameInFlight = null;
      frameAbort = null;
      const retryAfterMs = Math.max(MIN_RETRY_MS, new Date(frame.nextPollAt).getTime() - Date.now());
      return { snapshot: frame, retryAfterMs };
    })();
    frameInFlight = { promise, startedAt };
    return promise;
  }

  async function collectFrame(startedAt, signal) {
    frameId += 1;
    const currentFrameId = frameId;
    const capturedAt = isoNow();
    const events = [];
    let eventSeq = 0;
    const push = (type, sourceId, key, { from = null, to = null, since, evidence = null }) => {
      eventSeq += 1;
      events.push({
        id: `${currentFrameId}:${eventSeq}`, type, sourceId, key,
        at: capturedAt, since: since ?? capturedAt, evidence, from, to,
      });
    };

    const sources = {};
    const watchSources = [];
    const sourceResult = {};

    // config 源（主进程异步只读）
    const configResult = await loadConfigAsync(ctx.mainRoot);
    if (configResult.ok) {
      ctx.config = configResult.config;
      ctx.configPath = configResult.configPath;
      ctx.configError = null;
      sources.config = {
        state: configResult.configPath ? 'ok' : 'disabled',
        exit: null, code: null,
        detail: configResult.configPath ? null : '未找到 teamwork.config.json（框架使用内置默认名册）',
        attemptedAt: capturedAt, lastSuccessAt: capturedAt, durationMs: 0,
      };
    } else {
      ctx.config = null;
      ctx.configError = configResult;
      sources.config = {
        state: 'error', exit: null, code: configResult.code, detail: configResult.detail,
        attemptedAt: capturedAt, lastSuccessAt: prevBySource.get('config')?.at ?? null, durationMs: 0,
      };
    }

    const configOk = configResult.ok;
    const cliArgs = configOk && configResult.configPath ? ['--config', configResult.configPath] : [];
    const plan = [];
    const addCli = (sourceId, tool, toolArgs, deps = {}) => {
      plan.push({ sourceId, tool, toolArgs, deps });
    };

    const toolChain = resolveToolPath(ctx.mainRoot, 'chain-status.mjs');
    const toolRoadmap = resolveToolPath(ctx.mainRoot, 'roadmap-status.mjs');
    const toolWorktree = resolveToolPath(ctx.mainRoot, 'worktree-sync.mjs');
    const toolGate = resolveToolPath(ctx.mainRoot, 'gate-lock.mjs');
    const toolWatch = resolveToolPath(ctx.mainRoot, 'mailbox-watch.mjs');

    addCli('chain', toolChain, ['--json', ...cliArgs]);
    addCli('roadmap', toolRoadmap, ['--json', ...cliArgs]);
    addCli('worktree', toolWorktree, ['status', ...cliArgs]);
    addCli('gateLock', toolGate, ['status']);

    const watcherIdentities = [];
    if (!configOk) {
      watchSources.push({
        sourceId: 'watchers', state: 'error', exit: null, code: 'COCKPIT_CONFIG_UNAVAILABLE',
        detail: '依赖 config 源', attemptedAt: capturedAt, lastSuccessAt: null, durationMs: 0,
      });
    } else {
      const machine = machineForHost(ctx.config, {});
      if (!machine) {
        watchSources.push({
          sourceId: 'watchers', state: 'error', exit: null, code: 'COCKPIT_MACHINE_UNKNOWN',
          detail: `本机 ${os.hostname()} 未在名册 machines 中登记`, attemptedAt: capturedAt,
          lastSuccessAt: null, durationMs: 0,
        });
      } else {
        const stateDir = path.join(ctx.mainRoot, ctx.config.stateDir, 'mailbox-watch');
        const coordinator = coordinatorOf(ctx.config, machine);
        watcherIdentities.push({ sourceId: `report:${coordinator.id}`, mode: 'report', agent: null, displayAgent: coordinator.id, stateDir });
        for (const agent of machine.agents) {
          if (agent.role !== 'executor') continue;
          watcherIdentities.push({ sourceId: `task:${agent.id}`, mode: 'task', agent: agent.id, displayAgent: agent.id, stateDir });
        }
      }
    }

    // 并发执行 CLI 源
    const results = new Map();
    let cursor = 0;
    const worker = async () => {
      while (cursor < plan.length) {
        const item = plan[cursor++];
        if (!configOk) {
          results.set(item.sourceId, { state: 'error', exit: null, code: 'COCKPIT_CONFIG_UNAVAILABLE', detail: '依赖 config 源', json: null, durationMs: 0 });
          continue;
        }
        if (!item.tool) {
          results.set(item.sourceId, { state: 'error', exit: null, code: 'COCKPIT_TOOL_MISSING', detail: `找不到 ${item.sourceId} 对应的脚本`, json: null, durationMs: 0 });
          continue;
        }
        results.set(item.sourceId, await runTool(item.tool, item.toolArgs, { cwd: ctx.mainRoot, timeoutMs: SOURCE_TIMEOUT_MS, signal }));
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, plan.length) }, () => worker()));

    const watcherResults = new Map();
    if (configOk && watcherIdentities.length > 0) {
      let wCursor = 0;
      const wWorker = async () => {
        while (wCursor < watcherIdentities.length) {
          const identity = watcherIdentities[wCursor++];
          const toolArgs = ['status', '--mode', identity.mode, '--state-dir', identity.stateDir, ...cliArgs];
          if (identity.agent) toolArgs.push('--agent', identity.agent);
          if (!toolWatch) {
            watcherResults.set(identity.sourceId, { state: 'error', exit: null, code: 'COCKPIT_TOOL_MISSING', detail: '找不到 mailbox-watch.mjs', json: null, durationMs: 0 });
            continue;
          }
          watcherResults.set(identity.sourceId, await runTool(toolWatch, toolArgs, { cwd: ctx.mainRoot, timeoutMs: SOURCE_TIMEOUT_MS, signal }));
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, watcherIdentities.length) }, () => wWorker()));
    }

    // files 源（主进程异步只读）
    let filesResult;
    if (!configOk) {
      filesResult = { state: 'error', code: 'COCKPIT_CONFIG_UNAVAILABLE', detail: '依赖 config 源', durationMs: 0 };
    } else {
      filesResult = await collectFiles(ctx);
    }
    truncated = filesResult.state === 'ok' ? filesResult.truncated === true : false;

    // 组装 sources 与归一化数据
    const mark = (sourceId, result) => {
      const previous = prevBySource.get(sourceId);
      sources[sourceId] = {
        state: result.state,
        exit: result.exit ?? null,
        code: result.code ?? null,
        detail: result.detail ?? null,
        attemptedAt: capturedAt,
        lastSuccessAt: result.state === 'ok' ? capturedAt : (previous?.at ?? null),
        durationMs: result.durationMs ?? 0,
      };
      return result.state === 'ok';
    };

    const chainOk = mark('chain', results.get('chain'));
    const roadmapOk = mark('roadmap', results.get('roadmap'));
    const worktreeOk = mark('worktree', results.get('worktree'));
    const gateOk = mark('gateLock', results.get('gateLock'));
    const filesOk = mark('files', filesResult);

    if (roadmapOk && (results.get('roadmap')?.json?.enabled === false)) {
      sources.roadmap = { ...sources.roadmap, state: 'disabled', detail: '未启用路线治理模块（config 无 roadmap 块）' };
    }
    lastSourceCount = plan.length + watcherIdentities.length;

    for (const identity of watcherIdentities) {
      const result = watcherResults.get(identity.sourceId) ?? { state: 'error', exit: null, code: 'COCKPIT_SOURCE_MISSING', detail: '未采集', json: null, durationMs: 0 };
      const previous = prevBySource.get(identity.sourceId);
      watchSources.push({
        sourceId: identity.sourceId,
        state: result.state,
        exit: result.exit ?? null,
        code: result.code ?? null,
        detail: result.detail ?? null,
        attemptedAt: capturedAt,
        lastSuccessAt: result.state === 'ok' ? capturedAt : (previous?.at ?? null),
        durationMs: result.durationMs ?? 0,
      });
    }
    sources.watchers = watchSources;

    const chainJson = results.get('chain')?.json ?? null;
    const roadmapJson = results.get('roadmap')?.json ?? null;
    const worktreeJson = results.get('worktree')?.json ?? null;
    const gateJson = results.get('gateLock')?.json ?? null;

    const chainNorm = chainOk ? normalizeChain(chainJson) : null;
    const roadmapNorm = roadmapOk ? normalizeRoadmap(roadmapJson) : null;
    const worktreeNorm = worktreeOk ? normalizeWorktree(worktreeJson) : null;
    const gateNorm = gateOk ? normalizeGate(gateJson) : null;
    const filesNorm = filesOk ? normalizeFiles(filesResult.entries) : null;

    // 事件 diff（按源独立 prev）。**源首成功帧只建基线、不产事件**。
    if (chainOk) {
      const prev = prevBySource.get('chain');
      if (prev) eventsForChain(prev.data, chainNorm, 'chain', prev.at, push);
      prevBySource.set('chain', { data: chainNorm, at: capturedAt });
    }
    if (roadmapOk) {
      const prev = prevBySource.get('roadmap');
      if (prev) eventsForRoadmap(prev.data, roadmapNorm, 'roadmap', prev.at, push);
      prevBySource.set('roadmap', { data: roadmapNorm, at: capturedAt });
    }
    if (worktreeOk) {
      const prev = prevBySource.get('worktree');
      if (prev) eventsForWorktree(prev.data, worktreeNorm, 'worktree', prev.at, push);
      prevBySource.set('worktree', { data: worktreeNorm, at: capturedAt });
    }
    if (gateOk) {
      const prev = prevBySource.get('gateLock');
      if (prev) eventsForGate(prev.data, gateNorm, 'gateLock', prev.at, push);
      prevBySource.set('gateLock', { data: gateNorm, at: capturedAt });
    }
    for (const identity of watcherIdentities) {
      const result = watcherResults.get(identity.sourceId);
      if (!result || result.state !== 'ok') continue;
      const norm = normalizeWatcher(result.json);
      const prev = prevBySource.get(identity.sourceId);
      if (prev) eventsForWatcher(prev.data, norm, identity.sourceId, prev.at, push);
      prevBySource.set(identity.sourceId, { data: norm, at: capturedAt });
    }
    if (filesOk) {
      const prev = prevBySource.get('files');
      if (prev) eventsForFiles(prev.data, filesNorm, 'files', prev.at, push);
      prevBySource.set('files', { data: filesNorm, at: capturedAt });
    }

    // definitions（config 源）
    const roster = configOk ? projectRoster(ctx.config) : [];
    const rev = rosterRev(roster);
    if (configOk) {
      const prev = prevBySource.get('config');
      if (prev && prev.data.rev !== rev) {
        push('definition_changed', 'config', 'roster', { from: prev.data.rev.slice(0, 12), to: rev.slice(0, 12), since: prev.at });
      }
      prevBySource.set('config', { data: { rev }, at: capturedAt });
    }

    // 红项候选（仅机检结论；仅按成功帧计数，2 帧滞回）
    const candidates = new Map();
    const addCandidate = (sourceId, key, code, detail) => {
      if (!candidates.has(sourceId)) candidates.set(sourceId, new Map());
      candidates.get(sourceId).set(key, { code, detail });
    };
    if (chainOk) {
      for (const [key, problem] of chainNorm.problems) addCandidate('chain', `problem|${key}`, problem.code, problem.detail);
      for (const [key, chain] of chainNorm.chains) {
        for (const error of chain.errors) addCandidate('chain', `chain|${key}|${error}`, 'CHAIN_ABNORMAL', `${chain.base}：${error}`);
      }
    }
    if (roadmapOk && roadmapNorm.enabled) {
      for (const [key, problem] of roadmapNorm.problems) addCandidate('roadmap', `problem|${key}`, problem.code, problem.detail);
    }
    if (worktreeOk && worktreeNorm.abnormal) {
      addCandidate('worktree', 'mailbox|abnormal', 'LOCAL_MAILBOX_ABNORMAL', `本机信箱存在活跃异常链：${(worktreeNorm.abnormalChains ?? []).join('、') || '见 chain-status'}`);
    }
    for (const [sourceId, map] of candidates) {
      const seen = new Set();
      for (const [key, candidate] of map) {
        seen.add(key);
        const stateKey = `${sourceId}|${key}`;
        const existing = alertState.get(stateKey);
        if (existing) {
          existing.frames += 1;
          existing.code = candidate.code;
          existing.detail = candidate.detail;
        } else {
          alertState.set(stateKey, { key: stateKey, sourceId, code: candidate.code, detail: candidate.detail, firstSeenAt: capturedAt, frames: 1 });
        }
      }
      for (const [stateKey, value] of alertState) {
        if (value.sourceId === sourceId && !seen.has(stateKey.slice(sourceId.length + 1))) alertState.delete(stateKey);
      }
    }
    const alerts = [...alertState.values()].map((item) => ({
      ...item,
      id: item.key,
      evidence: null,
      level: item.frames >= 2 ? 'red' : 'watch',
    }));

    // state 组装
    const chains = [];
    if (chainOk) {
      for (const scope of chainJson.scopes ?? []) {
        const machine = scope.machine ?? '_local';
        for (const chain of scope.chains ?? []) {
          chains.push({
            key: `${machine}:${chain.base}`,
            machine,
            base: chain.base,
            version: chain.version ?? null,
            currentRound: chain.currentRound ?? null,
            currentRevision: chain.currentRevision ?? null,
            status: chain.status,
            ...(chain.assignee ? { assignee: chain.assignee } : {}),
            ...(Array.isArray(chain.errors) && chain.errors.length > 0 ? { errors: chain.errors } : {}),
            ...(Array.isArray(chain.archiveNotes) && chain.archiveNotes.length > 0 ? { archiveNotes: chain.archiveNotes } : {}),
            entries: (chain.entries ?? []).map((entry) => ({
              name: entry.name, kind: entry.kind, area: entry.area,
              round: entry.round, revision: entry.revision, lifecycle: entry.lifecycle,
              from: entry.from, to: entry.to,
            })),
          });
        }
      }
    }

    const items = roadmapOk && roadmapNorm.enabled
      ? (roadmapJson.items ?? []).map((item) => ({
        key: item.id, id: item.id, title: item.title ?? null,
        initiative: item.initiative ?? null, milestone: item.milestone ?? null,
        standalone: item.standalone === true, routeFact: item.routeFact ?? null,
        dispatchEligibility: item.dispatchEligibility ?? null, execution: item.execution ?? null,
        openQuestions: item.openQuestions ?? 0,
        chains: (item.chains ?? []).map((chain) => ({
          base: chain.base, status: chain.status, active: chain.active === true,
          machine: chain.machine ?? null, ...(chain.assignee ? { assignee: chain.assignee } : {}),
        })),
      }))
      : [];

    const localWatchers = [];
    for (const identity of watcherIdentities) {
      const result = watcherResults.get(identity.sourceId);
      if (!result || result.state !== 'ok') continue;
      const json = result.json;
      localWatchers.push({
        sourceId: identity.sourceId,
        agent: json.agent ?? identity.displayAgent,
        mode: json.mode ?? identity.mode,
        running: json.running === true,
        pid: json.pid ?? null,
        stopRequested: json.stopRequested === true,
        sequence: json.sequence ?? 0,
        activeChains: json.activeChains ?? 0,
        pending: json.pending ? {
          id: json.pending.id,
          nextRetryAt: json.pending.nextRetryAt ?? null,
          firstNotifiedAt: json.pending.firstNotifiedAt ?? null,
          events: Array.isArray(json.pending.events) ? json.pending.events.length : 0,
        } : null,
        // 换代交接标记的只读投影（v0.3.0）；无标记 / 损坏时为 null，展示优先级：stop > running > handover
        handover: json.handover ? {
          state: json.handover.state ?? null,
          at: json.handover.at ?? null,
          ageMs: json.handover.ageMs ?? null,
          reason: json.handover.reason ?? null,
          failedAt: json.handover.failedAt ?? null,
          legacy: json.handover.legacy === true,
        } : null,
        handoverCorrupt: json.handoverCorrupt === true,
      });
    }

    const nextPollAt = new Date(Math.max(startedAt + DEFAULT_INTERVAL_MS, Date.now())).toISOString();

    return {
      snapshotSchemaVersion: SNAPSHOT_SCHEMA_VERSION,
      bootId,
      frameId: currentFrameId,
      capturedAt,
      frameStartedAt: new Date(startedAt).toISOString(),
      nextPollAt,
      cached: false,
      intervalMs: DEFAULT_INTERVAL_MS,
      truncated,
      sources,
      definitions: { roster: { rev, source: ctx.configPath ?? null, machines: roster } },
      state: {
        chains,
        items,
        roadmap: roadmapOk ? {
          enabled: roadmapNorm.enabled,
          designDir: roadmapJson.designDir ?? null,
          file: roadmapJson.file ?? null,
          milestonesDir: roadmapJson.milestonesDir ?? null,
          problems: roadmapJson.problems ?? [],
          warnings: roadmapJson.warnings ?? [],
          archiveWarnings: roadmapJson.archiveWarnings ?? [],
        } : { enabled: false, designDir: null, file: null, milestonesDir: null, problems: [], warnings: [], archiveWarnings: [] },
        files: filesOk ? filesResult.entries : [],
        local: {
          worktrees: worktreeOk ? (worktreeJson.worktrees ?? []) : [],
          gateLock: gateOk ? { path: gateJson.path ?? null, record: gateJson.record ?? null } : { path: null, record: null },
          watchers: localWatchers,
        },
      },
      alerts,
      events,
    };
  }

  // ---------------- 生命周期 ----------------
  function cancelDrain() {
    if (phase !== 'draining' || !drainCancelable) return;
    clearTimeout(drainTimer);
    drainTimer = null;
    phase = 'ready';
    drainReason = null;
    drainCancelable = false;
    shutdownPromise = null;
    try {
      const current = readRecord(recordPath);
      if (current && current.bootId === bootId && safeEqual(current.controlToken, controlToken)) {
        writeRecordAtomic(recordPath, { ...current, state: 'ready' }, { expect: { controlToken, bootId } });
      }
    } catch { /* 回滚失败不致命 */ }
    log('drain_cancelled');
  }

  function shutdown(reason) {
    if (shutdownPromise) return shutdownPromise;
    if (phase !== 'ready') return Promise.resolve();
    phase = 'draining';
    drainReason = reason;
    drainCancelable = reason === 'idle';
    log('drain_begin', { reason });
    try {
      const current = readRecord(recordPath);
      if (current && current.bootId === bootId && safeEqual(current.controlToken, controlToken)) {
        writeRecordAtomic(recordPath, { ...current, state: 'draining' }, { expect: { controlToken, bootId } });
      }
    } catch { /* 尽力而为 */ }

    const busy = frameInFlight !== null || activeDataRequests > 0;
    const graceMs = busy ? Math.max(DRAIN_MIN_MS, frameBudgetMs()) : 500;
    shutdownPromise = new Promise((resolve) => {
      drainTimer = setTimeout(() => { void finalizeShutdown(reason).then(resolve); }, graceMs);
    });
    return shutdownPromise;
  }

  async function finalizeShutdown(reason) {
    if (phase === 'closing' || phase === 'exited') return;
    phase = 'closing';
    log('closing', { reason });
    try { frameAbort?.abort(); } catch { /* ignore */ }
    try { server.close(); } catch { /* ignore */ }
    server.closeIdleConnections?.();
    setTimeout(() => { server.closeAllConnections?.(); }, CLOSE_HARD_MS).unref?.();
    try { channelServer.close(); } catch { /* ignore */ }
    if (process.platform !== 'win32') { try { fs.rmSync(channelAddress, { force: true }); } catch { /* ignore */ } }
    try {
      casDeleteRecord(recordPath, { expect: { controlToken, bootId } });
    } catch (error) {
      log('record_delete_conflict', { message: error.message });
    }
    phase = 'exited';
    log('exited', { reason });
    await sleep(50);
    process.exit(0);
  }

  const idleTimer = idleExitMs
    ? setInterval(() => {
      if (phase !== 'ready') return;
      if (performance.now() - lastRequestAt > idleExitMs) { void shutdown('idle'); }
    }, IDLE_CHECK_MS)
    : null;
  idleTimer?.unref?.();

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(args.port, '127.0.0.1', resolve);
  });
  const port = server.address().port;

  // 升级为 ready（重新校验占位归属）
  const beforeReady = readRecord(recordPath);
  if (!beforeReady || beforeReady.bootId !== bootId || beforeReady.state !== 'starting') {
    fail('COCKPIT_RECORD_CONFLICT', '升级 ready 前实例记录已不是本代 starting，放弃启动');
  }
  writeRecordAtomic(recordPath, {
    ...beforeReady, state: 'ready', pid: process.pid, serverPid: process.pid,
    port, startedAt: startedAtIso,
  }, { expect: { controlToken, bootId } });

  log('ready', { port, mainRoot });

  if (selfBoot) {
    const bootstrap = await httpCall(port, '/api/bootstrap', { method: 'POST', token: controlToken });
    const code = bootstrap.json?.code ?? null;
    const url = `http://127.0.0.1:${port}/${code ? `#bootstrap=${code}` : ''}`;
    process.stdout.write(`${JSON.stringify({ status: 'ready', pid: process.pid, port, mainRoot, url, record: recordPath })}\n`);
    if (args.open && code) openBrowser(url);
  }

  const stopSignals = () => { void shutdown('signal'); };
  process.on('SIGINT', stopSignals);
  process.on('SIGTERM', stopSignals);
}

function readStdinToken() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) { resolve(null); return; }
    let buffer = '';
    const timer = setTimeout(() => { resolve(null); process.stdin.pause(); }, 2_000);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.includes('\n')) {
        clearTimeout(timer);
        process.stdin.pause();
        const line = buffer.split('\n')[0];
        try { resolve(JSON.parse(line).controlToken ?? null); } catch { resolve(null); }
      }
    });
    process.stdin.on('end', () => { clearTimeout(timer); resolve(null); });
    process.stdin.resume();
  });
}

// ---------------------------------------------------------------------------
// 客户端模式：--launch / --status / --stop / --forget
// ---------------------------------------------------------------------------

async function readInstanceContext() {
  const mainRoot = resolveMainRoot();
  const rootHash = rootHashOf(mainRoot);
  const recordPath = recordPathFor(mainRoot);
  let record = null;
  let recordError = null;
  try { record = readRecord(recordPath); } catch (error) { recordError = error; }
  return { mainRoot, rootHash, recordPath, record, recordError };
}

async function healthProbe(port, token) {
  let last = null;
  for (let attempt = 0; attempt < HEALTH_RETRIES; attempt += 1) {
    last = await httpCall(port, '/api/health', { token, timeoutMs: HEALTH_TIMEOUT_MS });
    if (last.ok || last.status === 401 || last.status === 403) break;
    await sleep(HEALTH_GAP_MS);
  }
  return last;
}

async function requestShutdown(port, token) {
  return httpCall(port, '/api/shutdown', { method: 'POST', token, timeoutMs: 3_000 });
}

async function channelShutdown(channelAddress, token) {
  return new Promise((resolve) => {
    const socket = net.connect(channelAddress);
    let buffer = '';
    let authed = false;
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; try { socket.destroy(); } catch { /* ignore */ } resolve(value); } };
    const timer = setTimeout(() => finish({ ok: false, detail: '通道关停超时' }), 2_000);
    socket.on('error', (error) => { clearTimeout(timer); finish({ ok: false, detail: error.code ?? error.message }); });
    socket.on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split('\n').filter((item) => item !== '');
      if (lines.length >= 1 && !authed) {
        let nonce = null;
        try { nonce = JSON.parse(lines[0]).nonce; } catch { clearTimeout(timer); finish({ ok: false, detail: '通道首帧非法' }); return; }
        socket.write(`${JSON.stringify({ proof: hmacHex(token, nonce) })}\n`);
        authed = true;
        return;
      }
      if (lines.length >= 2 && authed) {
        let first = null;
        let second = null;
        try { first = JSON.parse(lines[0]); second = JSON.parse(lines[1]); } catch { clearTimeout(timer); finish({ ok: false, detail: '通道应答非法' }); return; }
        if (!second.ok || !safeEqual(second.proof, hmacHex(token, `${first.nonce}:server`))) {
          clearTimeout(timer);
          finish({ ok: false, detail: '通道证明不匹配' });
          return;
        }
        socket.write(`${JSON.stringify({ cmd: 'shutdown' })}\n`);
        clearTimeout(timer);
        finish({ ok: true, detail: 'ok' });
      }
    });
  });
}

function spawnService(mainRoot, recordPath, bootId, controlToken) {
  const scriptPath = path.join(SELF_DIR, 'cockpit.mjs');
  const child = spawn(process.execPath, [scriptPath, '--serve', '--boot-id', bootId], {
    cwd: mainRoot,
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
    windowsHide: true,
    env: buildServiceEnv(),
  });
  child.stdin.write(`${JSON.stringify({ controlToken })}\n`);
  child.stdin.end();
  child.unref();
  return child;
}

async function waitForReady(ctx, bootId, controlToken, { timeoutMs = START_WAIT_MS } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let record = null;
    try { record = readRecord(ctx.recordPath); } catch { record = null; }
    if (record && record.bootId === bootId && record.state === 'ready' && record.port) {
      const health = await httpCall(record.port, '/api/health', { token: controlToken, timeoutMs: HEALTH_TIMEOUT_MS });
      if (health.ok && health.json?.bootId === bootId) return { ok: true, record, health: health.json };
      if (health.status === 401 || health.status === 403) return { ok: false, reason: 'health-unauthorized', record };
    }
    await sleep(250);
  }
  return { ok: false, reason: 'timeout' };
}

async function openPage(port, controlToken, { noOpen }) {
  const bootstrap = await httpCall(port, '/api/bootstrap', { method: 'POST', token: controlToken, timeoutMs: 3_000 });
  const code = bootstrap.json?.code ?? null;
  const url = `http://127.0.0.1:${port}/${code ? `#bootstrap=${code}` : ''}`;
  let opened = false;
  if (!noOpen && code) opened = openBrowser(url);
  return { url, code: code !== null, opened };
}

async function startFreshInstance(ctx, { noOpen }) {
  const bootId = randomUUID();
  const controlToken = randomBytes(32).toString('base64url');
  const channel = channelAddressFor(ctx.rootHash, bootId);
  const record = {
    instanceSchemaVersion: INSTANCE_SCHEMA_VERSION,
    state: 'starting', bootId, launcherPid: process.pid, serverPid: null, pid: null,
    startedAt: null, mainRoot: ctx.mainRoot, port: null, controlToken, channel, createdAt: isoNow(),
  };
  try {
    fs.writeFileSync(ctx.recordPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') fail('COCKPIT_INSTANCE_EXISTS', `实例记录已存在：${ctx.recordPath}`);
    fail('COCKPIT_RECORD_WRITE', `无法创建实例记录（${ctx.recordPath}）：${error.message}`);
  }
  spawnService(ctx.mainRoot, ctx.recordPath, bootId, controlToken);
  const ready = await waitForReady(ctx, bootId, controlToken);
  if (!ready.ok) {
    fail('COCKPIT_START_TIMEOUT', `服务未在 ${START_WAIT_MS}ms 内就绪（${ready.reason}）；可稍后 --status 或 --replace`);
  }
  const page = await openPage(ready.record.port, controlToken, { noOpen });
  return {
    status: 'started', pid: ready.record.pid, port: ready.record.port, mainRoot: ctx.mainRoot,
    url: page.url, opened: page.opened, record: ctx.recordPath,
    close: '页面「关闭驾驶舱」按钮，或 node scripts/cockpit.mjs --stop',
  };
}

async function runLaunch(args) {
  const ctx = await readInstanceContext();
  ensureRecordDir();

  if (ctx.recordError) {
    fail(ctx.recordError.code ?? 'COCKPIT_RECORD_CORRUPT', `${ctx.recordError.message}（可运行 --forget 清理残留记录）`);
  }

  if (!ctx.record) {
    const started = await startFreshInstance(ctx, { noOpen: args.noOpen });
    process.stdout.write(`${JSON.stringify(started)}\n`);
    return;
  }

  const record = ctx.record;
  if (record.state === 'starting') {
    const ageMs = Date.now() - Date.parse(record.createdAt ?? isoNow());
    const deadLauncher = !processAlive(record.launcherPid);
    const deadServer = record.serverPid ? !processAlive(record.serverPid) : true;
    if (ageMs > START_HARD_MS && deadLauncher && deadServer) {
      const probe = await probeChannel(record.channel, record.controlToken);
      if (probe.status === 'dead') {
        casDeleteRecord(ctx.recordPath, { expect: { controlToken: record.controlToken, bootId: record.bootId } });
        const started = await startFreshInstance(ctx, { noOpen: args.noOpen });
        process.stdout.write(`${JSON.stringify({ ...started, replacedStale: true })}\n`);
        return;
      }
    }
    fail('COCKPIT_STARTING', `实例正在启动（bootId=${record.bootId}）；请稍后重试，或用 --replace 显式处理`);
  }

  if (record.state === 'draining') {
    const deadline = Date.now() + DRAIN_MIN_MS + 5_000;
    while (Date.now() < deadline) {
      let current = null;
      try { current = readRecord(ctx.recordPath); } catch { current = null; }
      if (!current) break;
      const probe = await probeChannel(current.channel, current.controlToken);
      if (probe.status === 'dead') break;
      await sleep(500);
    }
    let current = null;
    try { current = readRecord(ctx.recordPath); } catch { current = null; }
    if (!current) {
      const started = await startFreshInstance(ctx, { noOpen: args.noOpen });
      process.stdout.write(`${JSON.stringify(started)}\n`);
      return;
    }
    fail('COCKPIT_DRAINING', '实例正在退出，请稍后重试');
  }

  // ready：健康判定
  const health = await healthProbe(record.port, record.controlToken);
  const channel = await probeChannel(record.channel, record.controlToken);

  const healthy = health.ok
    && health.json?.bootId === record.bootId
    && health.json?.mainRoot === ctx.mainRoot
    && health.json?.instanceSchemaVersion === INSTANCE_SCHEMA_VERSION
    && health.json?.state === 'ready';

  if (healthy) {
    const page = await openPage(record.port, record.controlToken, { noOpen: args.noOpen });
    process.stdout.write(`${JSON.stringify({
      status: 'attached', pid: record.pid, port: record.port, mainRoot: ctx.mainRoot,
      url: page.url, opened: page.opened, bootId: record.bootId,
      close: '页面「关闭驾驶舱」按钮，或 node scripts/cockpit.mjs --stop',
    })}\n`);
    return;
  }

  if (health.status === 401 || health.status === 403 || (health.ok && health.json?.bootId !== record.bootId)) {
    fail('COCKPIT_INSTANCE_MISMATCH', `端口 ${record.port} 上的服务与实例记录不符（bootId 或凭据不匹配）；如确认要替换请显式 --replace`);
  }

  if (channel.status === 'dead') {
    casDeleteRecord(ctx.recordPath, { expect: { controlToken: record.controlToken, bootId: record.bootId } });
    const started = await startFreshInstance(ctx, { noOpen: args.noOpen });
    process.stdout.write(`${JSON.stringify({ ...started, replacedStale: true })}\n`);
    return;
  }

  if (channel.status === 'alive' || channel.status === 'silent') {
    // 可判但不响应：允许替换（--no-replace 时报错）
    if (args.noReplace && !args.replace) {
      fail('COCKPIT_UNHEALTHY', `实例健康检查失败但通道仍属本代（${channel.status}）；用 --replace 显式替换`);
    }
    const identity = verifyProcessIdentity(record.pid, record.bootId);
    if (!identity.ok) {
      fail('COCKPIT_UNVERIFIABLE', `无法确认进程身份（${identity.reason}），拒绝强杀；请人工处理或 --forget 清理记录`);
    }
    const graceful = await channelShutdown(record.channel, record.controlToken);
    if (!graceful.ok) {
      try { process.kill(record.pid, 'SIGTERM'); } catch { /* ignore */ }
      await sleep(1_500);
      if (processAlive(record.pid)) {
        if (process.platform === 'win32') {
          const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
          spawnSync(path.join(systemRoot, 'System32', 'taskkill.exe'), ['/PID', String(record.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5_000 });
        } else {
          try { process.kill(record.pid, 'SIGKILL'); } catch { /* ignore */ }
        }
      }
    }
    await sleep(400);
    let current = null;
    try { current = readRecord(ctx.recordPath); } catch { current = null; }
    if (current && current.bootId === record.bootId) {
      try { casDeleteRecord(ctx.recordPath, { expect: { controlToken: record.controlToken, bootId: record.bootId } }); } catch { /* 冲突时保留 */ }
    }
    const started = await startFreshInstance(ctx, { noOpen: args.noOpen });
    process.stdout.write(`${JSON.stringify({ ...started, replaced: { pid: record.pid, bootId: record.bootId, startedAt: record.startedAt, graceful: graceful.ok, forceKilled: !graceful.ok } })}\n`);
    return;
  }

  fail('COCKPIT_UNVERIFIABLE', `实例状态不可判（通道：${channel.status} / ${channel.detail}），拒绝自动处理；请人工核处或 --forget`);
}

async function runStatus() {
  const ctx = await readInstanceContext();
  if (ctx.recordError) {
    process.stdout.write(`${JSON.stringify({ status: 'record-error', code: ctx.recordError.code, detail: ctx.recordError.message, record: ctx.recordPath })}\n`);
    process.exitCode = 1;
    return;
  }
  if (!ctx.record) {
    process.stdout.write(`${JSON.stringify({ status: 'none', record: ctx.recordPath, mainRoot: ctx.mainRoot })}\n`);
    return;
  }
  const record = ctx.record;
  const health = record.port ? await healthProbe(record.port, record.controlToken) : { ok: false, status: 0 };
  const channel = record.channel ? await probeChannel(record.channel, record.controlToken) : { status: 'unverifiable', detail: '记录缺少 channel' };
  process.stdout.write(`${JSON.stringify({
    status: record.state,
    bootId: record.bootId,
    pid: record.pid ?? record.serverPid ?? null,
    launcherPid: record.launcherPid ?? null,
    port: record.port ?? null,
    startedAt: record.startedAt ?? null,
    mainRoot: record.mainRoot,
    record: ctx.recordPath,
    health: { ok: health.ok === true, status: health.status ?? 0, state: health.json?.state ?? null },
    channel: { status: channel.status, detail: channel.detail ?? null },
  }, null, 2)}\n`);
  if (!health.ok) process.exitCode = 1;
}

async function waitForExit(recordPath, pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let current = null;
    try { current = readRecord(recordPath); } catch { current = null; }
    if (!current) return true;
    if (pid && !processAlive(pid)) return true;
    await sleep(200);
  }
  return false;
}

async function runStop() {
  const ctx = await readInstanceContext();
  if (ctx.recordError) { fail(ctx.recordError.code ?? 'COCKPIT_RECORD_CORRUPT', ctx.recordError.message); }
  if (!ctx.record) {
    process.stdout.write(`${JSON.stringify({ status: 'none', detail: '没有运行中的实例' })}\n`);
    return;
  }
  const record = ctx.record;
  const result = { status: 'stopping', bootId: record.bootId, pid: record.pid ?? null, steps: [] };
  if (record.port) {
    const health = await healthProbe(record.port, record.controlToken);
    result.steps.push({ step: 'health', ok: health.ok === true, status: health.status ?? 0 });
    if (health.ok) {
      const shutdown = await requestShutdown(record.port, record.controlToken);
      result.steps.push({ step: 'http-shutdown', ok: shutdown.ok === true, status: shutdown.status ?? 0 });
      if (shutdown.ok) {
        result.exited = await waitForExit(ctx.recordPath, record.pid, 8_000);
        process.stdout.write(`${JSON.stringify(result)}\n`);
        if (!result.exited) process.exitCode = 1;
        return;
      }
    }
  }
  if (record.channel) {
    const channel = await channelShutdown(record.channel, record.controlToken);
    result.steps.push({ step: 'channel-shutdown', ok: channel.ok, detail: channel.detail });
    if (channel.ok) {
      result.exited = await waitForExit(ctx.recordPath, record.pid, 8_000);
      process.stdout.write(`${JSON.stringify(result)}\n`);
      if (!result.exited) process.exitCode = 1;
      return;
    }
  }
  result.status = 'unverifiable';
  result.detail = '无法优雅关停（HTTP 与通道均不可用）；未强杀，请人工处理或用 --forget 清理记录';
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = 1;
}

async function runForget() {
  const ctx = await readInstanceContext();
  if (!ctx.record && !ctx.recordError) {
    process.stdout.write(`${JSON.stringify({ status: 'none', detail: '没有残留记录' })}\n`);
    return;
  }
  const record = ctx.record;
  if (record) {
    const channel = record.channel ? await probeChannel(record.channel, record.controlToken) : { status: 'unverifiable', detail: '记录缺少 channel' };
    if (channel.status === 'alive') {
      fail('COCKPIT_FORGET_REFUSED', `实例仍在运行（通道确证同代存活），拒绝清理；请先 --stop`);
    }
  }
  const expect = record ? { controlToken: record.controlToken, bootId: record.bootId } : { controlToken: '', bootId: '' };
  if (!record) {
    fs.rmSync(ctx.recordPath, { force: true });
    process.stdout.write(`${JSON.stringify({ status: 'forgotten', record: ctx.recordPath, note: '记录损坏，已直接删除；未杀任何进程' })}\n`);
    return;
  }
  const outcome = casDeleteRecord(ctx.recordPath, { expect });
  process.stdout.write(`${JSON.stringify({ status: outcome.deleted ? 'forgotten' : 'missing', record: ctx.recordPath, note: '仅删除记录，未杀任何进程' })}\n`);
}

// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.logPath) openLog(args.logPath);
  if (args.serve) { await runServer(args); return; }
  if (args.launch) { await runLaunch(args); return; }
  if (args.status) { await runStatus(); return; }
  if (args.stop) { await runStop(); return; }
  if (args.forget) { await runForget(); return; }
}

main().catch((error) => {
  process.stderr.write(`cockpit_error=${error.code ?? 'COCKPIT_FAILED'}\n${error.message}\n`);
  process.exitCode = 1;
});
