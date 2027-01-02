#!/usr/bin/env node
// doctor.mjs · agentTeamWork 只读体检（零依赖）
//
// 红线（与驾驶舱同源）：
//   - 只读：不写信箱/stateDir/仓库，不取 gate-lock，不 ensure/stop/ack/wait，
//     不 fetch/pull，不拉起或停止任何 watcher 进程。
//   - 采集复用现有只读 CLI 子进程（chain-status / worktree-sync status /
//     check-roadmap / mailbox-watch status），不重复实现协议推导。
//   - 协议异常但 stdout 为合法 JSON（如 chain-status 有「异常」链时退出码 1）视为采集成功，
//     不误判为源失败；只有无法解析/启动/超时才是源失败。
//
// 覆盖：config、运行文件完整、chain、worktree、roadmap、各本机 watcher worker 与 waitPresences。
// watcher 每条明确区分 configured / workerRunning / waitObserved / blocked，且：
//   - worker 在跑但没有 alive wait → status=worker-only（未完全布防，warning）；
//   - remote executor / subagent 不要求本机 watcher/wait（列入 notRequired）。
// waitObserved 只表述为「本机观测到 alive wait 进程」，不能证明它绑定到某个具体会话。
//
// 退出码：0 = ok；1 = warnings；2 = errors（含参数错误/不在 git 仓）。
// 用法：
//   node doctor.mjs [--dir <repo>] [--json] [--audit] [--compact]
// --audit：把默认只作 info 审计备注的归档历史提示升级为 warning（计入 summary.warnings 与退出码 1）。
// 默认文本即紧凑行动视图（v0.7.0 阶段 B 起）：折叠纯归档链行与 auditNotes 明细；全量链列表与 auditNotes 明细用 --json 查看（--json 默认全量不变）。
// --compact：保留兼容（与默认文本逐字节一致；与 --json 互斥报 DOCTOR_BAD_ARGS）。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { FRAMEWORK_VERSION, cleanSubprocessEnv } from './init.mjs';
import {
  WAKE_KIND_META,
  coordinatorOf,
  hostKey,
  isFederated,
  machineForHost,
  resolveWakeKind,
  stripBom,
  validateTeamworkConfig,
} from './lib/teamwork-config.mjs';
import {
  maskHome,
  precheckCodexThread,
  precheckDriverTarget,
  resolveCodexBinary,
  resolveExplicitBinary,
  wakeDirFor,
  wakeLockErrorPathFor,
  wakePushLockPathFor,
  wakeRecordsDirFor,
} from './lib/wake.mjs';
import { getWakeDriverForKind } from './lib/wake-drivers.mjs';

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_ROOT = path.resolve(SELF_DIR, '..');

const RUNTIME_REQUIRED = [
  'scripts/init.mjs',
  'scripts/doctor.mjs',
  'scripts/mailbox-watch.mjs',
  'scripts/mailbox-task.mjs',
  'scripts/chain-status.mjs',
  'scripts/worktree-sync.mjs',
  'scripts/identity.mjs',
  'scripts/gate-lock.mjs',
  'scripts/check-roadmap.mjs',
  'scripts/roadmap-status.mjs',
  'scripts/cockpit.mjs',
  'cockpit.cmd',
  'cockpit.sh',
  'scripts/lib/teamwork-config.mjs',
  'scripts/lib/roadmap.mjs',
  'scripts/lib/mailbox-scopes.mjs',
  'scripts/lib/task-protocol.mjs',
  'scripts/lib/mailbox-snapshot.mjs',
  'scripts/lib/transport.mjs',
  'scripts/lib/wake.mjs',
  'scripts/lib/wake-drivers.mjs',
  'assets/cockpit.html',
  'assets/cockpit.css',
  'assets/cockpit.core.js',
  'assets/cockpit.ui.js',
  'templates/roadmap-template.md',
  'templates/AGENTS.teamwork.md',
];

const WAIT_NOTE = 'waitObserved 仅表示本机观测到该身份的 alive wait 进程（本地进程观测），'
  + '不能证明它绑定到某个具体会话。';

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function samePath(left, right) {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function cleanEnv() {
  return cleanSubprocessEnv({ GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' });
}

function extractErrorCode(stderr) {
  const match = /(?:^|\n)\s*(?:[a-z_]+_error|watch_error)=([A-Z0-9_]+)/.exec(stderr ?? '');
  return match ? match[1] : null;
}

function runTool(toolPath, args, { cwd, timeoutMs = 30_000, label = 'tool' }) {
  if (!toolPath) {
    return {
      state: 'error', exit: null, code: 'DOCTOR_TOOL_MISSING',
      detail: `找不到工具脚本：${label}`, json: null, stderr: '',
    };
  }
  const result = spawnSync(process.execPath, [toolPath, ...args], {
    cwd,
    env: cleanEnv(),
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
  });
  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  if (result.error) {
    const timeout = result.error.code === 'ETIMEDOUT';
    return {
      state: 'error',
      exit: result.status ?? null,
      code: timeout ? 'DOCTOR_TIMEOUT' : 'DOCTOR_SPAWN_FAILED',
      detail: `${result.error.message ?? result.error}`,
      json: null,
      stderr,
    };
  }
  let json = null;
  try {
    json = JSON.parse(stripBom(stdout));
  } catch {
    json = null;
  }
  if (json !== null) {
    return {
      state: 'ok', exit: result.status, code: null, detail: null, json, stderr,
    };
  }
  const extracted = extractErrorCode(stderr);
  const detail = (stderr.trim() || stdout.trim() || `exit=${result.status}`).slice(0, 800);
  return {
    state: 'error',
    exit: result.status,
    code: extracted ?? 'DOCTOR_BAD_OUTPUT',
    detail,
    json: null,
    stderr,
  };
}

function resolveToolPath(mainRoot, tool) {
  const installedRoot = path.join(mainRoot, 'scripts', 'agentTeamWork');
  if (fs.existsSync(installedRoot)) {
    const candidate = path.join(installedRoot, 'scripts', tool);
    return fs.existsSync(candidate) ? candidate : null;
  }
  if (samePath(SOURCE_ROOT, mainRoot)) {
    const candidate = path.join(mainRoot, 'scripts', tool);
    return fs.existsSync(candidate) ? candidate : null;
  }
  // 外部 doctor 对未安装目标仓只允许使用自身目录，绝不回退执行目标仓任意 scripts/<tool>。
  const relToTarget = path.relative(path.resolve(mainRoot), path.resolve(SELF_DIR));
  const insideTarget = relToTarget === ''
    || (relToTarget.split(path.sep)[0] !== '..' && !path.isAbsolute(relToTarget));
  if (!insideTarget) {
    const candidate = path.join(SELF_DIR, tool);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function locateMainRoot(targetDir) {
  const result = spawnSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: targetDir,
    env: cleanEnv(),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
  });
  if (result.error || result.status !== 0) {
    return {
      ok: false,
      detail: result.error?.message ?? result.stderr?.trim() ?? `git exit=${result.status}`,
    };
  }
  const line = (result.stdout ?? '').split(/\r?\n/).find((item) => item.startsWith('worktree '));
  if (!line) return { ok: false, detail: 'git worktree list 未返回主工作树' };
  return { ok: true, root: path.resolve(line.slice('worktree '.length)) };
}

function inspectConfig(mainRoot) {
  const configPath = path.join(mainRoot, 'teamwork.config.json');
  if (!fs.existsSync(configPath)) {
    return {
      path: configPath,
      exists: false,
      status: 'missing',
      valid: false,
      config: null,
      error: {
        code: 'CONFIG_MISSING',
        detail: `未找到 teamwork.config.json（${configPath}）——框架不预设名册，请先运行 init`,
      },
    };
  }
  let raw;
  try {
    raw = JSON.parse(stripBom(fs.readFileSync(configPath, 'utf8')));
  } catch (error) {
    return {
      path: configPath,
      exists: true,
      status: 'corrupt',
      valid: false,
      config: null,
      error: {
        code: 'CONFIG_UNREADABLE',
        detail: `配置文件不可解析（${configPath}）：${error.message}`,
      },
    };
  }
  try {
    const config = validateTeamworkConfig(raw, configPath);
    return {
      path: configPath, exists: true, status: 'ok', valid: true, config, error: null,
    };
  } catch (error) {
    return {
      path: configPath,
      exists: true,
      status: 'invalid',
      valid: false,
      config: null,
      error: {
        code: 'CONFIG_INVALID',
        detail: `配置文件未通过校验：${error.message ?? error}`,
      },
    };
  }
}

function publicConfig(configInfo) {
  const config = configInfo.config;
  if (!config) {
    return {
      path: configInfo.path,
      exists: configInfo.exists,
      status: configInfo.status,
      valid: false,
      format: null,
      error: configInfo.error,
      mailboxDir: null,
      stateDir: null,
      roadmap: null,
      transport: null,
    };
  }
  return {
    path: configInfo.path,
    exists: true,
    status: 'ok',
    valid: true,
    format: isFederated(config) ? 'federated' : 'flat',
    error: null,
    mailboxDir: config.mailboxDir,
    stateDir: config.stateDir,
    roadmap: config.roadmap
      ? {
        enabled: true,
        designDir: config.roadmap.designDir,
        file: config.roadmap.file,
        milestonesDir: config.roadmap.milestonesDir,
      }
      : { enabled: false },
    transport: {
      mode: config.transport.mode ?? null,
      pullCommandConfigured: config.transport.pullCommand !== null && config.transport.pullCommand !== undefined,
      watchPaths: config.transport.watchPaths,
      pullIntervalMs: config.transport.pullIntervalMs,
    },
  };
}

function isRegularFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function inspectRuntimeFiles(mainRoot) {
  const installedRoot = path.join(mainRoot, 'scripts', 'agentTeamWork');
  const sourceMode = !fs.existsSync(installedRoot) && samePath(SOURCE_ROOT, mainRoot);
  const root = sourceMode ? mainRoot : installedRoot;
  const missing = RUNTIME_REQUIRED.filter((rel) => !isRegularFile(path.join(root, rel)));
  let version = null;
  let versionStatus = 'source';
  const versionFile = path.join(root, '.agentTeamWork-version');
  if (sourceMode) {
    version = FRAMEWORK_VERSION;
  } else if (!fs.existsSync(versionFile)) {
    missing.push('.agentTeamWork-version');
    versionStatus = 'missing';
  } else if (!isRegularFile(versionFile)) {
    versionStatus = 'invalid';
  } else {
    let text = '';
    try {
      text = fs.readFileSync(versionFile, 'utf8').trim();
    } catch {
      text = '';
    }
    if (text === '') {
      versionStatus = 'invalid';
    } else {
      version = text;
      versionStatus = text === FRAMEWORK_VERSION ? 'ok' : 'mismatch';
    }
  }
  const legacyResidue = [];
  if (!sourceMode) {
    for (const rel of [
      'scripts/test', 'README.md',
      'assets/architecture.svg', 'assets/hero.svg', 'assets/logo.svg', 'assets/cockpit-runtime.webp',
    ]) {
      if (fs.existsSync(path.join(root, rel))) legacyResidue.push(rel);
    }
  }
  const ok = missing.length === 0 && versionStatus !== 'invalid' && versionStatus !== 'missing';
  return {
    root,
    mode: sourceMode ? 'source' : 'installed',
    ok,
    version,
    versionStatus,
    checked: RUNTIME_REQUIRED.length + (sourceMode ? 0 : 1),
    missing,
    legacyResidue,
  };
}

function collectChain(mainRoot, configInfo, configPath, addIssue, addAuditNote) {
  if (!configInfo.config) {
    return {
      state: 'blocked',
      blocked: true,
      reason: `config-${configInfo.status}`,
      exit: null,
      error: null,
      scopes: [],
    };
  }
  const tool = resolveToolPath(mainRoot, 'chain-status.mjs');
  const result = runTool(tool, ['--json', '--config', configPath], { cwd: mainRoot, label: 'chain-status.mjs' });
  if (result.state === 'error') {
    addIssue('error', result.code, result.detail, 'chain');
    return {
      state: 'error',
      blocked: false,
      exit: result.exit,
      error: { code: result.code, detail: result.detail },
      scopes: [],
    };
  }
  // 协议异常（e.g. 链状态「异常」）时 chain-status 退出码为 1，但 stdout 是合法 JSON：
  // 这是成功采集到的数据，不是源失败。
  const scopes = (Array.isArray(result.json.scopes) ? result.json.scopes : []).map((scope) => ({
    machine: scope.machine ?? null,
    chains: (Array.isArray(scope.chains) ? scope.chains : []).map((chain) => {
      const hasActive = Array.isArray(chain.entries)
        ? chain.entries.some((e) => e && e.area === 'active')
        : true;
      return {
        base: chain.base,
        status: chain.status,
        version: chain.version ?? null,
        assignee: chain.assignee ?? null,
        errors: Array.isArray(chain.errors) ? chain.errors : [],
        blocking: typeof chain.blocking === 'boolean' ? chain.blocking : chain.status === '异常',
        hasActive,
      };
    }),
    problems: Array.isArray(scope.problems) ? scope.problems : [],
    warnings: Array.isArray(scope.warnings) ? scope.warnings : [],
    archiveWarnings: Array.isArray(scope.archiveWarnings) ? scope.archiveWarnings : [],
  }));
  for (const scope of scopes) {
    const label = scope.machine ? `[${scope.machine}] ` : '';
    for (const chain of scope.chains) {
      if (chain.blocking) {
        addIssue('error', 'CHAIN_ABNORMAL',
          `${label}${chain.base}：${chain.errors.join('；') || '状态异常'}`, 'chain');
      }
    }
    for (const problem of scope.problems) addIssue('error', problem.code, problem.detail, 'chain');
    for (const warning of scope.warnings) addIssue('warning', warning.code, warning.detail, 'chain');
    for (const warning of scope.archiveWarnings) addAuditNote(warning.code, warning.detail, 'chain');
  }
  return {
    state: 'ok',
    blocked: false,
    exit: result.exit,
    error: null,
    scopes,
  };
}

function collectWorktrees(mainRoot, configInfo, configPath, addIssue, options = {}) {
  if (!configInfo.config) {
    return {
      state: 'blocked',
      blocked: true,
      reason: `config-${configInfo.status}`,
      exit: null,
      error: null,
      mainRoot: null,
      localMailboxAbnormal: false,
      localMailboxProblems: [],
      items: [],
    };
  }
  const tool = resolveToolPath(mainRoot, 'worktree-sync.mjs');
  const result = runTool(tool, ['status', '--config', configPath], { cwd: mainRoot, label: 'worktree-sync.mjs' });
  if (result.state === 'error') {
    addIssue('error', result.code, result.detail, 'worktree');
    return {
      state: 'error',
      blocked: false,
      exit: result.exit,
      error: { code: result.code, detail: result.detail },
      mainRoot: null,
      localMailboxAbnormal: false,
      localMailboxProblems: [],
      items: [],
    };
  }
  const json = result.json;
  const localProblems = Array.isArray(json.localMailbox?.problems) ? json.localMailbox.problems : [];
  const items = (Array.isArray(json.worktrees) ? json.worktrees : []).map((row) => ({
    alias: row.alias ?? null,
    path: row.path ?? null,
    remote: row.remote === true,
    registered: row.registered === true,
    missing: row.missing === true,
    conflictsMain: row.conflictsMain === true,
    dirty: Array.isArray(row.dirty) ? row.dirty : [],
    syncEligible: row.syncEligible === true,
    activeTasks: Array.isArray(row.activeTasks) ? row.activeTasks : [],
    activeReports: Array.isArray(row.activeReports) ? row.activeReports : [],
  }));
  for (const item of items) {
    const label = item.alias ?? item.path ?? '(unknown)';
    if (item.missing) addIssue('error', 'WORKTREE_MISSING', `执行树 ${label} 已注册但目录不存在：${item.path}`, 'worktree');
    if (item.conflictsMain) addIssue('error', 'WORKTREE_CONFLICTS_MAIN', `执行树 ${label} 与主仓目录同名：${item.path}`, 'worktree');
    if (item.dirty.length > 0) addIssue('warning', 'WORKTREE_DIRTY', `执行树 ${label} 有 ${item.dirty.length} 个未提交改动`, 'worktree');
    if (item.alias === null) addIssue('warning', 'WORKTREE_UNREGISTERED', `存在未在名册登记的额外工作树：${item.path}`, 'worktree');
    if (item.alias !== null && !item.remote && !item.registered && !item.missing) {
      addIssue('warning', 'WORKTREE_NOT_REGISTERED',
        `本机固定执行树 ${item.alias} 尚未注册（${item.path ?? '无路径'}）：按 worktrees 计划执行 git worktree add --detach <路径> <基线> 完成建树`, 'worktree');
    }
  }
  if (json.localMailbox?.abnormal === true && !options.chainCollected) {
    const detail = localProblems.length > 0
      ? localProblems.map((problem) => `${problem.code}: ${problem.detail}`).join('；')
      : '本机信箱存在活跃异常链';
    addIssue('error', 'WORKTREE_MAILBOX_ABNORMAL', detail, 'worktree');
  }
  return {
    state: 'ok',
    blocked: false,
    exit: result.exit,
    error: null,
    mainRoot: json.mainRoot ?? mainRoot,
    localMailboxAbnormal: json.localMailbox?.abnormal === true,
    localMailboxProblems: localProblems,
    items,
  };
}

function collectRoadmap(mainRoot, configInfo, configPath, addIssue, options = {}) {
  if (!configInfo.config) {
    return {
      state: 'blocked',
      blocked: true,
      reason: `config-${configInfo.status}`,
      enabled: false,
      exit: null,
      error: null,
      problems: [],
      warnings: [],
      archiveWarnings: [],
      itemCount: null,
    };
  }
  if (!configInfo.config.roadmap) {
    return {
      state: 'disabled',
      blocked: false,
      enabled: false,
      exit: null,
      error: null,
      problems: [],
      warnings: [],
      archiveWarnings: [],
      itemCount: 0,
    };
  }
  const tool = resolveToolPath(mainRoot, 'check-roadmap.mjs');
  const result = runTool(tool, ['--json', '--config', configPath], { cwd: mainRoot, label: 'check-roadmap.mjs' });
  if (result.state === 'error') {
    addIssue('error', result.code, result.detail, 'roadmap');
    return {
      state: 'error',
      blocked: false,
      enabled: true,
      exit: result.exit,
      error: { code: result.code, detail: result.detail },
      problems: [],
      warnings: [],
      archiveWarnings: [],
      itemCount: null,
    };
  }
  const json = result.json;
  if (json.enabled === false) {
    return {
      state: 'disabled',
      blocked: false,
      enabled: false,
      exit: result.exit,
      error: null,
      problems: [],
      warnings: [],
      archiveWarnings: [],
      itemCount: 0,
    };
  }
  const problems = Array.isArray(json.problems) ? json.problems : [];
  const warnings = Array.isArray(json.warnings) ? json.warnings : [];
  const archiveWarnings = Array.isArray(json.archiveWarnings) ? json.archiveWarnings : [];
  for (const problem of problems) {
    if (options.chainCollected && String(problem.code).startsWith('CHAIN_')) continue;
    addIssue('error', problem.code, problem.detail, 'roadmap');
  }
  for (const warning of warnings) {
    if (options.chainCollected && String(warning.code).startsWith('CHAIN_')) continue;
    addIssue('warning', warning.code, warning.detail, 'roadmap');
  }
  for (const warning of archiveWarnings) {
    if (options.chainCollected && String(warning.code).startsWith('CHAIN_')) continue;
    options.addAuditNote(warning.code, warning.detail, 'roadmap');
  }
  return {
    state: 'ok',
    blocked: false,
    enabled: true,
    exit: result.exit,
    error: null,
    ok: json.ok === true,
    strict: json.strict === true,
    designDir: json.designDir ?? configInfo.config.roadmap.designDir,
    file: json.file ?? configInfo.config.roadmap.file,
    milestonesDir: json.milestonesDir ?? configInfo.config.roadmap.milestonesDir,
    itemCount: Number.isInteger(json.itemCount) ? json.itemCount : null,
    problems,
    warnings,
    archiveWarnings,
  };
}

function readWakeRecordsCache(stateDir) {
  const directory = wakeRecordsDirFor(stateDir);
  let names;
  try {
    names = fs.readdirSync(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return { unreadable: false, records: [] };
    return { unreadable: true, records: [] };
  }
  const records = [];
  for (const name of Array.isArray(names) ? names : []) {
    if (typeof name !== 'string' || !name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(stripBom(fs.readFileSync(path.join(directory, name), 'utf8')));
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) records.push(parsed);
    } catch { /* 单条记录损坏跳过该条 */ }
  }
  return { unreadable: false, records };
}

function inspectWakeLockArtifacts(stateDir, addIssue) {
  const wakeDir = wakeDirFor(stateDir);
  const markerPath = wakeLockErrorPathFor(stateDir);
  try {
    const stat = fs.statSync(markerPath);
    if (stat.isFile()) {
      let payload = null;
      try { payload = JSON.parse(stripBom(fs.readFileSync(markerPath, 'utf8'))); } catch { payload = null; }
      const fields = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
        ? `code=${payload.code ?? 'unknown'}, message=${payload.message ?? 'unknown'}, agent=${payload.agent ?? 'unknown'}, mode=${payload.mode ?? 'unknown'}`
        : '标记内容不可解析';
      addIssue('warning', 'WAKE_LOCK_UNSUPPORTED',
        `推送短锁硬链接创建失败标记存在：${maskHome(markerPath)}（${fields}）；`
        + 'stateDir 须位于支持硬链接的本地卷（NTFS/ext4/APFS），修复后重跑 doctor 复核',
        'watchers');
    }
  } catch { /* ENOENT 等按不存在 */ }
  let names = [];
  try { names = fs.readdirSync(wakeDir); } catch { names = []; }
  const now = Date.now();
  const orphans = [];
  for (const name of Array.isArray(names) ? names : []) {
    if (typeof name !== 'string') continue;
    if (!name.includes('.stale.') && !name.includes('.release.')) continue;
    const file = path.join(wakeDir, name);
    try {
      const stat = fs.statSync(file);
      if (stat.isFile() && now - stat.mtimeMs > 30_000) orphans.push(maskHome(file));
    } catch { /* ignore */ }
  }
  if (orphans.length > 0) {
    addIssue('info', 'WAKE_LOCK_ORPHAN',
      `wake/ 下存在超龄隔离锁副本（不自动回收，供排障）：${orphans.join(', ')}`, 'watchers');
  }
}

function inspectWorkerLockIsolates(stateDir, addIssue) {
  let entries = [];
  try {
    entries = fs.readdirSync(stateDir, { withFileTypes: true });
  } catch { return; }
  const now = Date.now();
  const pattern = /^(?:task|report)-[a-z0-9][a-z0-9-]*\.lock\.(?:stale|release)\./;
  const orphans = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry.isFile !== 'function' || !entry.isFile()) continue;
    const name = typeof entry.name === 'string' ? entry.name : '';
    if (!pattern.test(name)) continue;
    const file = path.join(stateDir, name);
    try {
      const stat = fs.statSync(file);
      if (stat.isFile() && now - stat.mtimeMs > 30_000) orphans.push(maskHome(file));
    } catch { /* 单文件瞬态/权限错误不影响其它采集 */ }
  }
  if (orphans.length === 0) return;
  const shown = orphans.slice(0, 5).join(', ');
  const more = orphans.length > 5 ? ` 等 ${orphans.length} 个` : '';
  addIssue('warning', 'WATCH_LOCK_ISOLATE_ORPHAN',
    `stateDir 下存在 ${orphans.length} 个超龄 worker 锁隔离残留：${shown}${more}；`
    + '超龄 worker 锁隔离残留会导致后续 acquireWatchLock fail-closed（WATCH_LOCK_STATE_FAILED）阻断布防；'
    + '请先运行 mailbox-watch.mjs gc（dry-run）查看候选与 skippedReasons，确认持有者已退出且无根锁后用 mailbox-watch.mjs gc --apply 清理或人工核处（30 秒内瞬态已过滤）',
    'watchers');
}

function inspectPushLock(stateDir, mode, agent, addIssue) {
  const lockPath = wakePushLockPathFor(stateDir, mode, agent);
  let stat;
  try { stat = fs.statSync(lockPath); } catch { return; }
  if (!stat.isFile()) return;
  let raw = null;
  try { raw = fs.readFileSync(lockPath, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return;
    raw = null;
  }
  let record = null;
  if (raw !== null) {
    try { record = JSON.parse(stripBom(raw)); } catch { record = null; }
  }
  const valid = record !== null && typeof record === 'object' && !Array.isArray(record)
    && typeof record.token === 'string' && record.token !== ''
    && Number.isFinite(record.at);
  const stale = valid && Date.now() - record.at > 30_000;
  if (!valid || stale) {
    addIssue('warning', 'WAKE_LOCK_STALE_OR_CORRUPT',
      `推送短锁${valid ? '陈旧' : '损坏'}：${maskHome(lockPath)}（${valid ? '锁龄超过 30s 未被接管' : '内容不可解析或缺合法 token/at'}）；`
      + '若刚经历系统休眠唤醒/长卡顿可能为瞬时窗口，请稍后重跑 doctor 复核；确认无在跑推送临界区后再人工核查/删除该锁文件',
      `watcher:${mode}:${agent}`);
  }
}

function wakeNotReadyDetail(mode, agent, resolved, thread, wake, kind) {
  const driver = getWakeDriverForKind(kind);
  const strategy = driver?.precheckStrategy ?? 'codex-thread';
  const binaryStrategy = driver?.binaryStrategy ?? 'codex';
  const parts = [];
  const binaryOk = resolved?.ok === true && typeof resolved.path === 'string';
  const threadOk = thread?.found === true;
  if (!binaryOk) {
    if (binaryStrategy === 'explicit') {
      parts.push(`WAKE_BINARY_NOT_FOUND（binaryPath: ${maskHome(String(wake?.binaryPath ?? ''))} 不可用；command-argv 需显式可执行 binaryPath，不支持 .cmd/.bat/.ps1）`);
    } else {
      const triedSummary = (Array.isArray(resolved?.tried) ? resolved.tried : [])
        .map((item) => `${item?.source ?? 'unknown'}:${maskHome(String(item?.detail ?? ''))}`)
        .join('; ');
      parts.push(`WAKE_BINARY_NOT_FOUND（tried: ${triedSummary || '无'}；请在名册设置 wake.binaryPath 指向真实 codex.exe）`);
    }
  }
  if (!threadOk) {
    if (strategy === 'format-only') {
      parts.push('WAKE_THREAD_NOT_FOUND（threadId 格式或驱动参数形态不符合要求）');
    } else {
      const threadId = typeof wake?.threadId === 'string' ? wake.threadId : '';
      const checked = (Array.isArray(thread?.checked) ? thread.checked : [])
        .map((item) => maskHome(String(item)))
        .join(', ');
      parts.push(`WAKE_THREAD_NOT_FOUND（threadId 前缀 ${threadId.slice(0, 8)}，checked: ${checked || '无'}；请在桌面打开该会话或核对 threadId）`);
    }
  }
  return `${mode}/${agent}：推送通道未就绪——${parts.join('；')}`;
}

function collectWatchers(mainRoot, configInfo, configPath, machine, addIssue) {
  const watchers = {
    stateDir: null,
    blocked: false,
    blockedReason: null,
    identities: [],
    notRequired: [],
  };
  if (!configInfo.config) {
    watchers.blocked = true;
    watchers.blockedReason = `config-${configInfo.status}`;
    return watchers;
  }
  const config = configInfo.config;
  const stateDir = path.join(mainRoot, config.stateDir, 'mailbox-watch');
  watchers.stateDir = stateDir;
  if (!machine) {
    watchers.blocked = true;
    watchers.blockedReason = 'machine-unknown';
    addIssue('error', 'WATCH_MACHINE_UNKNOWN',
      `本机 ${os.hostname()} 未在名册 machines 中登记，无法解析本机监控身份`, 'watchers');
    return watchers;
  }
  const tool = resolveToolPath(mainRoot, 'mailbox-watch.mjs');
  const hereHost = machine.host ?? os.hostname();
  const recordsCache = readWakeRecordsCache(stateDir);
  let ledgerUnreadableReported = false;
  const binaryCache = new Map();
  const threadCache = new Map();
  const explicitCache = new Map();
  const resolveBinaryCached = ({
    wake, env = process.env, homeDir = os.homedir(), platform = process.platform, arch = process.arch, fsImpl = fs,
  } = {}) => {
    const key = JSON.stringify([
      wake?.binaryPath ?? '',
      env?.ProgramFiles ?? '',
      env?.LOCALAPPDATA ?? '',
      env?.CODEX_HOME ?? '',
      homeDir,
      platform,
      arch,
    ]);
    if (!binaryCache.has(key)) {
      binaryCache.set(key, resolveCodexBinary({
        wake: wake ?? {}, env, homeDir, platform, arch, fsImpl,
      }));
    }
    return binaryCache.get(key);
  };
  const precheckThreadCached = ({
    threadId, env = process.env, homeDir = os.homedir(), fsImpl = fs,
  } = {}) => {
    const key = JSON.stringify([String(threadId ?? '').toLowerCase(), env?.CODEX_HOME ?? '', homeDir]);
    if (!threadCache.has(key)) {
      threadCache.set(key, precheckCodexThread({
        threadId, env, homeDir, fsImpl,
      }));
    }
    return threadCache.get(key);
  };
  const resolveExplicitBinaryCached = ({
    wake, fsImpl = fs, platform = process.platform,
  } = {}) => {
    const key = JSON.stringify(['explicit', wake?.binaryPath ?? '', platform]);
    if (!explicitCache.has(key)) {
      explicitCache.set(key, resolveExplicitBinary({
        wake: wake ?? {}, fsImpl, platform,
      }));
    }
    return explicitCache.get(key);
  };
  const runtimeCached = {
    resolveCodexBinary: resolveBinaryCached,
    precheckCodexThread: precheckThreadCached,
    resolveExplicitBinary: resolveExplicitBinaryCached,
  };
  const reportLedgerUnreadable = () => {
    if (ledgerUnreadableReported) return;
    ledgerUnreadableReported = true;
    addIssue('info', 'WAKE_LEDGER_UNREADABLE',
      `wake records 目录不可读，lastWake* 无法汇总：${maskHome(wakeRecordsDirFor(stateDir))}`, 'watchers');
  };
  const pickRecord = (notificationId, agent, mode) => {
    if (recordsCache.unreadable) return null;
    const matches = recordsCache.records.filter(
      (record) => record && record.notificationId === notificationId,
    );
    return matches.find((record) => record.agent === agent && record.mode === mode)
      ?? matches[0] ?? null;
  };
  const buildWakeSummary = (mode, agent, agentRecord, wakeKind) => {
    if (wakeKind === 'session-wait') return { waitExpected: true, wake: null };
    if (wakeKind === 'manual-pending') {
      return {
        waitExpected: false,
        wake: {
          kind: 'manual-pending',
          waitExpected: false,
          threadIdPrefix: null,
          binaryReady: null,
          threadReady: null,
          binaryResolved: null,
          lastWakeAt: null,
          lastWakeRc: null,
          lastWakeStatus: null,
        },
      };
    }
    const wake = agentRecord?.wake ?? {};
    const precheck = precheckDriverTarget({
      kind: wakeKind,
      wake,
      env: process.env,
      homeDir: os.homedir(),
      platform: process.platform,
      arch: process.arch,
      fsImpl: fs,
    }, runtimeCached);
    const resolved = precheck.resolved;
    const thread = precheck.thread;
    const binaryReady = resolved?.ok === true && typeof resolved.path === 'string';
    const threadReady = thread?.found === true;
    if (recordsCache.unreadable) reportLedgerUnreadable();
    let last = null;
    if (!recordsCache.unreadable) {
      for (const record of recordsCache.records) {
        if (!record || record.agent !== agent || record.mode !== mode) continue;
        const currentAt = Number.isFinite(record.at) ? record.at : -Infinity;
        const lastAt = last === null ? -Infinity : (Number.isFinite(last.at) ? last.at : -Infinity);
        if (last === null || currentAt > lastAt) last = record;
      }
    }
    const driver = getWakeDriverForKind(wakeKind);
    return {
      waitExpected: false,
      resolved,
      thread,
      wake: {
        kind: wakeKind,
        waitExpected: false,
        threadIdPrefix: typeof wake.threadId === 'string' ? wake.threadId.slice(0, 8) : null,
        binaryReady,
        threadReady,
        binaryResolved: binaryReady ? maskHome(resolved.path) : null,
        lastWakeAt: last?.at ?? null,
        lastWakeRc: last?.rc ?? null,
        lastWakeStatus: last?.status ?? null,
        targetCheck: precheck.targetCheck,
        targetVerified: driver?.precheckStrategy === 'codex-thread' ? thread?.found === true : false,
      },
    };
  };
  inspectWakeLockArtifacts(stateDir, addIssue);
  inspectWorkerLockIsolates(stateDir, addIssue);

  const addIdentity = (mode, agent, role, agentRecord) => {
    const source = `watcher:${mode}:${agent}`;
    const wakeKind = resolveWakeKind(config, mode, agent);
    const kindMeta = WAKE_KIND_META[wakeKind] ?? WAKE_KIND_META['session-wait'];
    if (kindMeta.category === 'push') inspectPushLock(stateDir, mode, agent, addIssue);
    const args = ['status', '--mode', mode, '--state-dir', stateDir, '--config', configPath];
    if (mode === 'task') args.push('--agent', agent);
    const result = runTool(tool, args, { cwd: mainRoot, label: `mailbox-watch.mjs status (${mode}/${agent})` });
    if (result.state === 'error') {
      addIssue('error', result.code, result.detail, source);
      const summary = buildWakeSummary(mode, agent, agentRecord, wakeKind);
      watchers.identities.push({
        mode,
        agent,
        role,
        configured: true,
        workerRunning: false,
        waitObserved: false,
        blocked: true,
        armed: false,
        status: 'blocked',
        error: { code: result.code, detail: result.detail },
        waitPresences: [],
        waitObservation: 'local-process-observation',
        waitExpected: summary.waitExpected,
        wake: summary.wake,
      });
      return;
    }
    const json = result.json;
    const waitPresences = (Array.isArray(json.waitPresences) ? json.waitPresences : [])
      .filter((presence) => presence && presence.mode === mode && presence.agent === agent)
      .map((presence) => ({
        pid: presence.pid ?? null,
        mode: presence.mode,
        agent: presence.agent,
        afterSequence: presence.afterSequence ?? null,
        startedAt: presence.startedAt ?? null,
        ageMs: presence.ageMs ?? null,
        alive: presence.alive === true,
      }));
    const workerRunning = json.running === true;
    const waitObserved = waitPresences.some((presence) => presence.alive);
    const summary = buildWakeSummary(mode, agent, agentRecord, wakeKind);
    const pendingJson = json.pending ?? null;
    const wake = agentRecord?.wake ?? {};
    let armed = false;
    let status = 'stopped';
    if (json.handoverCorrupt === true) {
      addIssue('warning', 'WATCH_HANDOVER_CORRUPT', `${mode}/${agent} 换代交接标记损坏`, source);
    }
    if (kindMeta.category === 'session-wait') {
      armed = workerRunning && waitObserved;
      if (armed) status = 'armed';
      else if (workerRunning) status = 'worker-only';
      else if (waitObserved) status = 'wait-only';
      if (status === 'worker-only') {
        addIssue('warning', 'WATCH_NOT_FULLY_ARMED',
          `${mode}/${agent}：常驻 worker 运行中，但未观测到本机 alive wait 进程——未完全布防（worker-only）`, source);
      } else if (status === 'stopped') {
        addIssue('warning', 'WATCH_WORKER_NOT_RUNNING',
          `${mode}/${agent}：未观测到常驻 worker 运行${json.stopRequested === true ? '（存在 stop 请求）' : ''}`, source);
      } else if (status === 'wait-only') {
        addIssue('warning', 'WATCH_WORKER_NOT_RUNNING',
          `${mode}/${agent}：观测到本机 alive wait，但常驻 worker 未运行`, source);
      }
    } else if (kindMeta.category === 'manual') {
      armed = workerRunning;
      status = workerRunning ? 'manual-armed' : 'stopped';
      if (!workerRunning) {
        addIssue('warning', 'WATCH_WORKER_NOT_RUNNING',
          `${mode}/${agent}：未观测到常驻 worker 运行${json.stopRequested === true ? '（存在 stop 请求）' : ''}`, source);
      }
      if (waitObserved) {
        addIssue('warning', 'WATCH_UNEXPECTED_WAIT',
          `${mode}/${agent}：wake 模式 manual-pending 不挂 wait，但观测到本机 alive wait 进程——请引导成员结束会话内残留 wait 并复核 waitObserved=false`, source);
      }
      if (workerRunning && pendingJson?.id) {
        const firstNotified = Date.parse(pendingJson.firstNotifiedAt);
        if (Number.isFinite(firstNotified) && Date.now() - firstNotified > 600_000) {
          addIssue('info', 'WAKE_PENDING_UNACKED',
            `${mode}/${agent}：pending 批次 ${pendingJson.id} 超过 10 分钟未 ack，请提醒人工成员 pending → ack 或请用户介入`, source);
        }
      }
    } else {
      const resolved = summary.resolved;
      const thread = summary.thread;
      const wakeReady = resolved?.ok === true && typeof resolved.path === 'string' && thread?.found === true;
      if (recordsCache.unreadable && pendingJson?.id) reportLedgerUnreadable();
      const record = pendingJson?.id ? pickRecord(pendingJson.id, agent, mode) : null;
      const timeoutMs = Number.isFinite(wake.timeoutMs) ? wake.timeoutMs : 15_000;
      const staleInflight = Boolean(record && record.status === 'inflight' && Number.isFinite(record.spawnAt)
        && Date.now() - record.spawnAt > timeoutMs + 15_000);
      if (!workerRunning) {
        status = 'stopped';
        armed = false;
        addIssue('warning', 'WATCH_WORKER_NOT_RUNNING',
          `${mode}/${agent}：未观测到常驻 worker 运行${json.stopRequested === true ? '（存在 stop 请求）' : ''}`, source);
        if (!wakeReady) {
          addIssue('warning', 'WAKE_CHANNEL_NOT_READY',
            wakeNotReadyDetail(mode, agent, resolved, thread, wake, wakeKind), source);
        }
      } else if (!wakeReady) {
        status = 'wake-blocked';
        armed = false;
        addIssue('warning', 'WAKE_CHANNEL_NOT_READY',
          wakeNotReadyDetail(mode, agent, resolved, thread, wake, wakeKind), source);
      } else if (record && (record.status === 'failed' || staleInflight)) {
        status = 'push-failed';
        armed = false;
        const errorCode = staleInflight ? 'WAKE_CLAIM_STALE_INFLIGHT' : (record.errorCode ?? 'WAKE_SPAWN_FAILED');
        addIssue('warning', 'WAKE_PUSH_FAILED',
          `${mode}/${agent}：最近推送失败（${errorCode}）批次 ${pendingJson.id} rc=${record.rc ?? 'null'} durationMs=${record.durationMs ?? 'null'}`
          + (mode === 'report' ? '；补推：主树执行 mailbox-watch.mjs wake --mode report' : ''), source);
      } else {
        status = 'push-armed';
        armed = true;
      }
      if (waitObserved) {
        addIssue('warning', 'WATCH_UNEXPECTED_WAIT',
          `${mode}/${agent}：wake 模式 ${wakeKind}（外部推送）不挂 wait，但观测到本机 alive wait 进程——请引导成员结束会话内残留 wait 并复核 waitObserved=false`, source);
      }
      if (wakeReady && workerRunning && pendingJson?.id && record?.status === 'ok') {
        const parsedNotified = Date.parse(pendingJson.firstNotifiedAt);
        const ageBase = Number.isFinite(parsedNotified)
          ? parsedNotified
          : (Number.isFinite(record.at) ? record.at : null);
        if (ageBase !== null && Date.now() - ageBase > 600_000) {
          addIssue('info', 'WAKE_UNCONSUMED',
            mode === 'report'
              ? `${mode}/${agent}：批次 ${pendingJson.id} 已入队超过 10 分钟仍未被消费（queued ≠ consumed；可在主树目录执行 mailbox-watch.mjs wake --mode report 补推）`
              : `${mode}/${agent}：批次 ${pendingJson.id} 已入队超过 10 分钟仍未被消费（可执行 wake --agent ${agent} 补推或核查成员会话）`, source);
        }
      }
    }
    if (json.handover?.state === 'failed') {
      addIssue('warning', 'WATCH_HANDOVER_FAILED', `${mode}/${agent}：上次换代失败`, source);
    }
    watchers.identities.push({
      mode,
      agent,
      role,
      configured: true,
      workerRunning,
      waitObserved,
      blocked: false,
      armed,
      status,
      source: { state: 'ok', exit: result.exit },
      sequence: Number.isInteger(json.sequence) ? json.sequence : 0,
      pid: json.pid ?? null,
      stopRequested: json.stopRequested === true,
      pending: json.pending ?? null,
      handover: json.handover ?? null,
      handoverCorrupt: json.handoverCorrupt === true,
      waitPresences,
      waitObservation: 'local-process-observation',
      waitExpected: summary.waitExpected,
      wake: summary.wake,
    });
  };

  const coordinator = coordinatorOf(config, machine);
  addIdentity('report', coordinator.id, 'coordinator', coordinator);
  for (const agent of machine.agents) {
    if (agent.role === 'subagent') {
      watchers.notRequired.push({
        agent: agent.id, role: 'subagent', reason: 'subagent', requiresLocalWatcher: false,
      });
      continue;
    }
    if (agent.role !== 'executor') continue;
    const remote = Boolean(agent.host && hostKey(agent.host) !== hostKey(hereHost));
    if (remote) {
      watchers.notRequired.push({
        agent: agent.id,
        role: 'executor',
        host: agent.host,
        reason: 'remote-executor',
        requiresLocalWatcher: false,
      });
      continue;
    }
    addIdentity('task', agent.id, 'executor', agent);
  }
  return watchers;
}

function notInRepoReport(targetDir, detail) {
  const issues = [{
    severity: 'error',
    code: 'DOCTOR_NOT_IN_REPO',
    detail: `无法在 ${targetDir} 解析 git 工作树：${detail}`,
    source: 'repo',
  }];
  return {
    framework: 'agentTeamWork',
    version: FRAMEWORK_VERSION,
    mode: 'doctor',
    readOnly: true,
    repo: { root: null, targetDir },
    host: {
      hostname: os.hostname(), machineId: null, machineHost: null, resolved: false,
    },
    config: null,
    runtimeFiles: null,
    chain: null,
    worktrees: null,
    roadmap: null,
    watchers: null,
    issues,
    actionIssues: issues,
    auditNotes: [],
    summary: {
      status: 'errors', ok: false, errors: 1, warnings: 0, auditNotesCount: 0, exitCode: 2,
    },
    note: WAIT_NOTE,
  };
}

function collectReport(mainRoot, targetDir, options = {}) {
  const issues = [];
  const issueByKey = new Map();
  const addIssue = (severity, code, detail, source) => {
    const item = {
      severity,
      code: String(code ?? 'UNKNOWN'),
      detail: String(detail ?? ''),
      source,
      sources: [source],
    };
    const key = `${item.severity}|${item.code}|${item.detail}`;
    const existing = issueByKey.get(key);
    if (existing) {
      if (!existing.sources.includes(source)) existing.sources.push(source);
      return;
    }
    issueByKey.set(key, item);
    issues.push(item);
  };
  const addAuditNote = (code, detail, source) => {
    if (options.audit) addIssue('warning', code, detail, source);
    else addIssue('info', code, detail, source);
  };

  const configInfo = inspectConfig(mainRoot);
  if (configInfo.error) addIssue('error', configInfo.error.code, configInfo.error.detail, 'config');
  const config = configInfo.config;
  const machine = config ? machineForHost(config) : null;
  const host = {
    hostname: os.hostname(),
    machineId: machine?.id ?? null,
    machineHost: machine?.host ?? null,
    resolved: Boolean(machine),
  };

  const runtimeFiles = inspectRuntimeFiles(mainRoot);
  if (runtimeFiles.missing.length > 0) {
    addIssue('error', 'RUNTIME_FILES_MISSING',
      `仓内运行文件不完整（${runtimeFiles.root}）：缺少或非普通文件 ${runtimeFiles.missing.join(', ')}`, 'runtimeFiles');
  }
  if (runtimeFiles.versionStatus === 'invalid') {
    addIssue('error', 'RUNTIME_VERSION_INVALID',
      `仓内框架副本版本文件不可读、为空或不是普通文件：${path.join(runtimeFiles.root, '.agentTeamWork-version')}`, 'runtimeFiles');
  }
  if (runtimeFiles.mode === 'installed' && runtimeFiles.versionStatus === 'mismatch'
      && runtimeFiles.version) {
    addIssue('warning', 'RUNTIME_VERSION_MISMATCH',
      `仓内框架副本版本 ${runtimeFiles.version} 与 doctor 版本 ${FRAMEWORK_VERSION} 不一致`, 'runtimeFiles');
  }
  if (runtimeFiles.legacyResidue.length > 0) {
    addIssue('warning', 'RUNTIME_LEGACY_COPY_RESIDUE',
      `仓内框架副本存在旧版复制残留（不自动删除，作为 upgrade 阶段处理）：${runtimeFiles.legacyResidue.join(', ')}`,
      'runtimeFiles');
  }

  const chain = collectChain(mainRoot, configInfo, configInfo.path, addIssue, addAuditNote);
  const chainCollected = chain.state === 'ok';
  const worktrees = collectWorktrees(mainRoot, configInfo, configInfo.path, addIssue, { chainCollected });
  const roadmap = collectRoadmap(mainRoot, configInfo, configInfo.path, addIssue, {
    chainCollected, addAuditNote,
  });
  const watchers = collectWatchers(mainRoot, configInfo, configInfo.path, machine, addIssue);

  const actionIssues = issues.filter((item) => item.severity !== 'info');
  const auditNotes = issues.filter((item) => item.severity === 'info');
  const errors = actionIssues.filter((item) => item.severity === 'error').length;
  const warnings = actionIssues.filter((item) => item.severity === 'warning').length;
  const status = errors > 0 ? 'errors' : (warnings > 0 ? 'warnings' : 'ok');
  const exitCode = errors > 0 ? 2 : (warnings > 0 ? 1 : 0);
  return {
    framework: 'agentTeamWork',
    version: FRAMEWORK_VERSION,
    mode: 'doctor',
    readOnly: true,
    repo: { root: mainRoot, targetDir },
    host,
    config: publicConfig(configInfo),
    runtimeFiles,
    chain,
    worktrees,
    roadmap,
    watchers,
    issues,
    actionIssues,
    auditNotes,
    summary: {
      status, ok: status === 'ok', errors, warnings, auditNotesCount: auditNotes.length, exitCode,
    },
    note: WAIT_NOTE,
  };
}

function formatReport(report, options = {}) {
  const compact = options.compact !== false;
  const lines = [];
  const allIssues = report.issues ?? [];
  const actionIssues = report.actionIssues ?? allIssues.filter((item) => item.severity !== 'info');
  const auditNotes = report.auditNotes ?? allIssues.filter((item) => item.severity === 'info');
  lines.push(`agentTeamWork doctor v${report.version}（只读体检）`);
  lines.push(`repo: ${report.repo.root ?? '(未在 git 仓内)'}`);
  if (!report.config) {
    for (const issue of allIssues) {
      lines.push(`  ${issue.severity} ${issue.code}: ${issue.detail}`);
    }
    lines.push(`summary: ${report.summary.status}（errors=${report.summary.errors}, warnings=${report.summary.warnings}, auditNotes=${report.summary.auditNotesCount ?? 0}, exit=${report.summary.exitCode}）`);
    return lines.join('\n');
  }
  const configLine = report.config.status === 'ok'
    ? `ok（${report.config.format}, mailboxDir=${report.config.mailboxDir}, stateDir=${report.config.stateDir}）`
    : `${report.config.status}${report.config.error ? `：${report.config.error.detail}` : ''}`;
  lines.push(`config: ${configLine}`);
  const runtimeMissing = report.runtimeFiles.missing.length > 0
    ? `，缺失/非法 ${report.runtimeFiles.missing.join(', ')}`
    : '';
  const runtimeVersion = report.runtimeFiles.versionStatus === 'invalid'
    ? ', version=invalid'
    : (report.runtimeFiles.version ? `, v${report.runtimeFiles.version}` : '');
  const legacyResidue = report.runtimeFiles.legacyResidue?.length > 0
    ? `，旧残留 ${report.runtimeFiles.legacyResidue.join(', ')}`
    : '';
  lines.push(`runtimeFiles: ${report.runtimeFiles.ok ? 'ok' : 'invalid'}（${report.runtimeFiles.mode}${runtimeVersion}${runtimeMissing}${legacyResidue}）`);
  if (report.chain?.state === 'ok') {
    const chainCount = report.chain.scopes.reduce((sum, scope) => sum + scope.chains.length, 0);
    const abnormalChains = report.chain.scopes.reduce(
      (sum, scope) => sum + scope.chains.filter((chain) => chain.blocking === true).length, 0);
    const problemCount = report.chain.scopes.reduce((sum, scope) => sum + scope.problems.length, 0);
    const warningCount = report.chain.scopes.reduce(
      (sum, scope) => sum + scope.warnings.length, 0);
    const archiveWarningCount = report.chain.scopes.reduce(
      (sum, scope) => sum + scope.archiveWarnings.length, 0);
    const hasFindings = abnormalChains > 0 || problemCount > 0 || warningCount > 0;
    lines.push(`chain: ${hasFindings ? 'collected' : 'ok'}（scopes=${report.chain.scopes.length}, chains=${chainCount}, 异常链=${abnormalChains}, problems=${problemCount}, warnings=${warningCount}, archiveWarnings=${archiveWarningCount}, exit=${report.chain.exit}）`);
    let printedChains = 0;
    for (const scope of report.chain.scopes) {
      const label = scope.machine ? `[${scope.machine}] ` : '';
      for (const chain of scope.chains) {
        if (compact && chain.hasActive !== true) continue;
        lines.push(`  ${label}${chain.base}: ${chain.status}${chain.assignee ? ` → ${chain.assignee}` : ''}`);
        printedChains += 1;
      }
    }
    if (compact && printedChains === 0 && chainCount > 0) {
      lines.push('  （纯归档链已折叠；全量列表用 --json 或去掉 --compact）');
    }
  } else {
    lines.push(`chain: ${report.chain?.state ?? 'unknown'}${report.chain?.error ? `（${report.chain.error.code}: ${report.chain.error.detail}）` : ''}`);
  }
  if (report.worktrees?.state === 'ok') {
    const items = report.worktrees.items;
    const missing = items.filter((item) => item.missing).length;
    const conflictsMain = items.filter((item) => item.conflictsMain).length;
    const dirty = items.filter((item) => (item.dirty ?? []).length > 0).length;
    const notRegisteredFixed = items.filter((item) => item.alias !== null && !item.remote
      && !item.registered && !item.missing).length;
    const extraUnregistered = items.filter((item) => item.alias === null).length;
    const hasFindings = report.worktrees.localMailboxAbnormal || missing > 0 || conflictsMain > 0
      || dirty > 0 || notRegisteredFixed > 0 || extraUnregistered > 0;
    lines.push(`worktrees: ${hasFindings ? 'collected' : 'ok'}（${items.length} 条，localMailboxAbnormal=${report.worktrees.localMailboxAbnormal}, missing=${missing}, conflictsMain=${conflictsMain}, dirty=${dirty}, notRegistered=${notRegisteredFixed + extraUnregistered}）`);
    for (const item of items) {
      lines.push(`  ${item.alias ?? '(unregistered)'}${item.remote ? ' [remote]' : ''}: path=${item.path ?? '-'} registered=${item.registered} missing=${item.missing} conflictsMain=${item.conflictsMain} dirty=${(item.dirty ?? []).length} syncEligible=${item.syncEligible}`);
    }
  } else {
    lines.push(`worktrees: ${report.worktrees?.state ?? 'unknown'}${report.worktrees?.error ? `（${report.worktrees.error.code}: ${report.worktrees.error.detail}）` : ''}`);
  }
  if (report.roadmap?.state === 'disabled') {
    lines.push('roadmap: disabled');
  } else if (report.roadmap?.state === 'ok') {
    const archiveWarnings = report.roadmap.archiveWarnings?.length ?? 0;
    const hasFindings = report.roadmap.ok === false || report.roadmap.problems.length > 0
      || report.roadmap.warnings.length > 0 || archiveWarnings > 0;
    lines.push(`roadmap: ${hasFindings ? 'collected' : 'ok'}（items=${report.roadmap.itemCount ?? '-'}, problems=${report.roadmap.problems.length}, warnings=${report.roadmap.warnings.length}, archiveWarnings=${archiveWarnings}, exit=${report.roadmap.exit}）`);
  } else {
    lines.push(`roadmap: ${report.roadmap?.state ?? 'unknown'}${report.roadmap?.error ? `（${report.roadmap.error.code}: ${report.roadmap.error.detail}）` : ''}`);
  }
  lines.push('watchers:');
  if (report.watchers?.blocked) {
    lines.push(`  blocked: ${report.watchers.blockedReason ?? 'unknown'}`);
  }
  for (const item of report.watchers?.identities ?? []) {
    const suffix = item.status === 'worker-only'
      ? '（未完全布防）'
      : (item.status === 'wake-blocked'
        ? '（推送通道未就绪）'
        : (item.status === 'push-failed' ? '（最近推送失败）' : ''));
    lines.push(`  [${item.mode}] ${item.agent}: configured=${item.configured} workerRunning=${item.workerRunning} waitObserved=${item.waitObserved} waitExpected=${item.waitExpected === true} blocked=${item.blocked} armed=${item.armed} -> ${item.status}${suffix}`);
    if (item.waitPresences?.length > 0) {
      lines.push(`    waitPresences: ${item.waitPresences.map((presence) => `pid=${presence.pid} alive=${presence.alive} afterSequence=${presence.afterSequence}`).join('; ')}`);
    }
  }
  for (const item of report.watchers?.notRequired ?? []) {
    lines.push(`  not-required ${item.agent}（${item.role}/${item.reason}${item.host ? `, host=${item.host}` : ''}）`);
  }
  lines.push(`note: ${report.note}`);
  if (actionIssues.length === 0) {
    lines.push('issues: none');
  } else {
    lines.push('issues:');
    for (const issue of actionIssues) {
      lines.push(`  ${issue.severity} ${issue.code}: ${issue.detail} [${issue.source}]`);
    }
  }
  if (auditNotes.length > 0) {
    if (compact) {
      lines.push(`auditNotes: ${auditNotes.length} 条（仅审计，不计入默认退出码；明细请去掉 --compact 或用 --json 查看全量）`);
    } else {
      lines.push(`auditNotes（仅审计，不计入默认退出码）：${auditNotes.length} 条`);
      for (const item of auditNotes.slice(0, 20)) {
        lines.push(`  info ${item.code}: ${item.detail} [${item.source}]`);
      }
      if (auditNotes.length > 20) lines.push(`  … 其余 ${auditNotes.length - 20} 条见 --json 的 auditNotes`);
    }
  }
  lines.push(`summary: ${report.summary.status}（errors=${report.summary.errors}, warnings=${report.summary.warnings}, auditNotes=${report.summary.auditNotesCount ?? auditNotes.length}, exit=${report.summary.exitCode}）`);
  return lines.join('\n');
}

function parseArgs(argv) {
  const options = { dir: null, json: false, audit: false, compact: false };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === '--json') {
      options.json = true;
    } else if (item === '--audit') {
      options.audit = true;
    } else if (item === '--compact') {
      options.compact = true;
    } else if (item === '--dir') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) fail('DOCTOR_BAD_ARGS', '--dir 需要 <repo> 路径');
      options.dir = path.resolve(value);
      index += 1;
    } else if (item.startsWith('--dir=')) {
      const value = item.slice('--dir='.length);
      if (!value) fail('DOCTOR_BAD_ARGS', '--dir 需要 <repo> 路径');
      options.dir = path.resolve(value);
    } else {
      fail('DOCTOR_BAD_ARGS', `未知参数：${item}（可用：--dir <repo> --json --audit --compact）`);
    }
  }
  if (options.compact && options.json) {
    fail('DOCTOR_BAD_ARGS', '--compact 仅支持文本输出（--json 输出结构化全量摘要）');
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const targetDir = options.dir ?? process.cwd();
  const located = locateMainRoot(targetDir);
  const report = located.ok
    ? collectReport(located.root, targetDir, { audit: options.audit })
    : notInRepoReport(targetDir, located.detail);
  process.stdout.write(`${options.json ? JSON.stringify(report, null, 2) : formatReport(report)}\n`);
  return report.summary.exitCode;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`doctor_error=${error.code ?? 'DOCTOR_FAILED'}`);
  console.error(String(error.message ?? error));
  process.exitCode = 2;
}
