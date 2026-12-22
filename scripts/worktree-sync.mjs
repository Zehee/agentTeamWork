#!/usr/bin/env node
// worktree-sync.mjs · 固定执行树换基/状态工具（多 Agent 协作框架）
//
// 职责（主脑专属工具，强制执行 coordinator host 绑定）：
//   status                                列出全部固定执行树：注册/HEAD/分支/脏文件/
//                                         活跃任务与报告/是否可换基/是否本机托管
//   sync <执行者花名|--all-idle> --to <提交SHA>
//                                         安全检查 → 门禁锁互斥 → git switch --detach
//                                         → 按 dependencyHooks 恢复依赖 → 校验链接与净树
//
// 安全红线（与协作协议同源）：
//   - --to 只接受 7–40 位提交 SHA，不接受浮动分支名；禁止裸 pull、禁止任务中换基。
//   - 有活跃任务/报告、本地信箱存在活跃异常文件或链异常、脏树、未合入提交
//     （git cherry）一律 blocked，不强行换基（任务/链推导复用 chain-status 统一口径）。
//   - 已注册但目录缺失（git 标记 prunable）或目录名等于主仓名的执行树：status 显式
//     标记 missing / conflictsMain，sync 一律 blocked——绝不把主树当执行树换基。
//   - 只声明了 worktree 且 host 匹配本机（或未声明 host）的执行者可被本机 sync；
//     host 指向他机的执行者标记 remote，本机只读展示。
//   - 全程持门禁锁（gate-lock.mjs），与门禁/测试管线互斥；日志追加写
//     <stateDir>/worktree-sync.jsonl。
//
// 配置（teamwork.config.json）：
//   agents[].worktree / agents[].host   固定执行树目录与本机托管判定
//   dependencyHooks: [{ match: ["platform/pnpm-lock.yaml", "**/requirements*.txt"],
//                       command: ["pnpm","install","--frozen-lockfile"],
//                       cwd: "platform" }]   （cwd 相对执行树根，缺省 "."；
//                       command 中 "$venvPython" 占位 = 树内 .venv-ci 的 python，
//                       缺失即失败，禁止退化为全局 Python）
//   verifyLinks: [{ link: "platform/services/bff/node_modules/@acme/contracts",
//                   expected: "platform/packages/contracts" }]
//                   换基后校验软链真实指向树内目标（防串树），缺省不校验
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, lstat, mkdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { collectChains } from './chain-status.mjs';
import { acquireGateLock, releaseGateLock, resolveLockPath } from './gate-lock.mjs';
import {
  coordinatorHostViolation,
  coordinatorOf,
  currentHost,
  hostKey,
  loadTeamworkConfig,
  machineForHost,
  mailboxScopeDir,
} from './lib/teamwork-config.mjs';

const toolsDir = path.dirname(fileURLToPath(import.meta.url));
const scriptRepoRoot = path.resolve(toolsDir, '..');

function defaultCwd(options) {
  // 脚本可放在仓外（框架目录）或仓内（复制进 scripts/）——一律以来调目录定位仓。
  return options.cwd ?? process.cwd() ?? scriptRepoRoot;
}

function pathKey(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function git(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
    timeout: 120_000,
  });
  if (result.error || result.status !== 0) {
    const detail = result.error?.message ?? result.stderr?.trim() ?? `exit=${result.status}`;
    throw new Error(`git ${args.join(' ')} 失败：${detail}`);
  }
  return result.stdout.trimEnd();
}

function listWorktrees(cwd) {
  const output = git(cwd, ['worktree', 'list', '--porcelain']);
  return output.split(/\r?\n\r?\n/).filter(Boolean).map((block) => {
    const entry = { path: '', head: '', branch: null, detached: false };
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) entry.path = path.resolve(line.slice(9));
      else if (line.startsWith('HEAD ')) entry.head = line.slice(5);
      else if (line.startsWith('branch refs/heads/')) entry.branch = line.slice(18);
      else if (line === 'detached') entry.detached = true;
    }
    return entry;
  });
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function arg(args, name, fallback = null) {
  // 两种形式等价支持：--name value 与 --name=value（内联形式曾静默失效，R6 P1）
  const inline = `--${name}=`;
  const inlineEntry = args.find((item) => item.startsWith(inline));
  if (inlineEntry !== undefined) return inlineEntry.slice(inline.length);
  const index = args.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = args[index + 1];
  // 缺值或下一个是另一个 flag：视为未提供，绝不让 'undefined'/flag 混进目标 SHA
  if (value === undefined || value.startsWith('--')) return fallback;
  return value;
}

/** flag 位置档案：index = flag 所在元素下标；inline = 是否 --name=value 内联形式。 */
function flagEntry(args, name) {
  const inlineIndex = args.findIndex((item) => item.startsWith(`--${name}=`));
  if (inlineIndex >= 0) return { index: inlineIndex, inline: true };
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? { index, inline: false } : null;
}

function localMailboxState(mainRoot, config, machine) {
  if (!machine) {
    return { dir: null, problems: [], abnormalChains: [], abnormal: false, chains: [], archiveWarnings: [] };
  }
  const scopeDir = path.join(mainRoot, mailboxScopeDir(config, machine));
  const collected = collectChains(scopeDir, config, machine);
  const abnormalChains = collected.chains
    .filter((chain) => chain.status === '异常')
    .map((chain) => ({ base: chain.base, errors: chain.errors ?? [] }));
  const problems = [
    ...collected.problems,
    ...abnormalChains.map((chain) => ({
      code: 'CHAIN_ABNORMAL',
      detail: `${chain.base}：${chain.errors.join('；')}`,
    })),
  ];
  return {
    dir: scopeDir,
    problems,
    abnormalChains,
    abnormal: problems.length > 0,
    chains: collected.chains,
    archiveWarnings: collected.archiveWarnings ?? [],
  };
}

function mailboxForChains(chains, alias, coordinatorId) {
  const active = chains.flatMap((chain) => chain.entries ?? [])
    .filter((entry) => entry.area === 'active');
  return {
    activeTasks: active
      .filter((entry) => entry.kind === 'task' && entry.to === alias)
      .map((entry) => entry.name),
    activeReports: active
      .filter((entry) => entry.kind === 'report' && entry.from === alias && entry.to === coordinatorId)
      .map((entry) => entry.name),
  };
}

/** 固定树执行者全部列出；无固定树但 host 在他机的执行者也保留为 remote 只读行。 */
function hostedExecutors(config, env = {}, machine = undefined) {
  const here = currentHost(env);
  const scope = machine === undefined ? machineForHost(config, env) : machine;
  if (!scope) return [];
  const hereKey = hostKey(here);
  return scope.agents
    .filter((agent) => agent.role === 'executor'
      && (agent.worktree || (agent.host && hostKey(agent.host) !== hereKey)))
    .map((agent) => ({
      alias: agent.id,
      directory: agent.worktree ?? null,
      remote: Boolean(agent.host && hostKey(agent.host) !== hereKey),
    }));
}

export async function worktreeStatus(options = {}) {
  const cwd = defaultCwd(options);
  const actual = listWorktrees(cwd);
  if (actual.length === 0 || !actual[0].path) throw new Error('无法定位主工作树');
  const mainRoot = actual[0].path;
  const config = options.config
    ?? loadTeamworkConfig({ mainRoot, explicitPath: options.explicitPath ?? null });
  const parent = path.dirname(mainRoot);
  const machine = machineForHost(config, options.env);
  const localMailbox = localMailboxState(mainRoot, config, machine);
  const coordinatorId = machine ? coordinatorOf(config, machine).id : null;
  const expected = hostedExecutors(config, options.env, machine).map((item) => ({
    ...item,
    path: item.directory ? path.join(parent, item.directory) : null,
  }));
  const rows = [];

  for (const item of expected) {
    const found = item.path
      ? actual.find((entry) => pathKey(entry.path) === pathKey(item.path))
      : null;
    const mailbox = mailboxForChains(localMailbox.chains, item.alias, coordinatorId);
    // 已注册但目录被删（git worktree list 标记 prunable）：不得让只读 status 整体崩溃，
    // 显式标 missing（R9 P1）；sync 侧对该树 blocked，由人 prune/恢复。
    const missing = Boolean(found) && !existsSync(found.path);
    // 名册 worktree 目录名 == 主仓目录名 ⇒ 执行树路径解析为主树：任何 sync 都会对
    // 主树 git switch --detach（灾难级，R10 P0）。显式标记并拒绝，绝不落到主树。
    const conflictsMain = Boolean(item.path) && pathKey(item.path) === pathKey(mainRoot);
    const dirty = found && !missing
      ? git(found.path, ['status', '--porcelain']).split(/\r?\n/).filter(Boolean)
      : [];
    rows.push({
      alias: item.alias,
      path: item.path,
      remote: item.remote,
      registered: Boolean(found),
      missing,
      conflictsMain,
      head: found?.head ?? null,
      branch: found?.branch ?? null,
      detached: found?.detached ?? null,
      dirty,
      mailboxAbnormal: localMailbox.abnormal,
      ...mailbox,
    });
  }

  for (const entry of actual) {
    if (pathKey(entry.path) === pathKey(mainRoot)) continue;
    if (expected.some((item) => item.path && pathKey(item.path) === pathKey(entry.path))) continue;
    const missing = !existsSync(entry.path);
    rows.push({
      alias: null,
      path: entry.path,
      remote: false,
      registered: false,
      missing,
      head: entry.head,
      branch: entry.branch,
      detached: entry.detached,
      dirty: missing ? [] : git(entry.path, ['status', '--porcelain']).split(/\r?\n/).filter(Boolean),
      activeTasks: [],
      activeReports: [],
    });
  }

  return {
    mainRoot,
    localMailbox: {
      dir: localMailbox.dir,
      problems: localMailbox.problems,
      abnormalChains: localMailbox.abnormalChains,
      abnormal: localMailbox.abnormal,
      archiveWarnings: localMailbox.archiveWarnings ?? [],
    },
    worktrees: rows.map((row) => ({
      ...row,
      syncEligible: row.registered && !row.remote && !row.missing && !row.conflictsMain
        && !localMailbox.abnormal
        && row.dirty.length === 0
        && row.activeTasks.length === 0 && row.activeReports.length === 0,
    })),
  };
}

// 通配匹配：`*` 段内任意、`**` 跨段任意（'**' + '/' 前缀允许零层目录）；其余字符按字面。
function globToRegExp(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    if (pattern.startsWith('**/', i)) { out += '(?:.*/)?'; i += 2; }
    else if (pattern.startsWith('**', i)) { out += '.*'; i += 1; }
    else if (pattern[i] === '*') { out += '[^/]*'; }
    else { out += escapeRegExp(pattern[i]); }
  }
  return new RegExp(`^${out}$`);
}

export function matchDependencyHooks(changedFiles, hooks) {
  const triggered = [];
  for (const hook of hooks) {
    const matchers = hook.match.map(globToRegExp);
    const hits = changedFiles.filter((file) => matchers.some((re) => re.test(file)));
    if (hits.length > 0) triggered.push({ ...hook, hits });
  }
  return triggered;
}

function resolveTarget(mainRoot, value) {
  if (!/^[0-9a-fA-F]{7,40}$/.test(value ?? '')) {
    throw new Error('--to 必须是 7–40 位提交 SHA，不接受浮动分支名');
  }
  return git(mainRoot, ['rev-parse', '--verify', `${value}^{commit}`]);
}

function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      windowsHide: true,
      timeout: options.timeoutMs ?? 300_000,
      killSignal: 'SIGTERM',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const append = (chunk) => {
      output = `${output}${chunk}`.slice(-65_536);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve({ output });
      else reject(new Error(`${command} ${args.join(' ')} 失败（exit=${code}）：\n${output.slice(-4000)}`));
    });
  });
}

async function existingVenvPython(tree) {
  for (const relative of ['.venv-ci/Scripts/python.exe', '.venv-ci/bin/python']) {
    const candidate = path.join(tree, relative);
    try {
      const info = await stat(candidate);
      if (info.isFile()) return candidate;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  throw new Error(`${tree} 缺少树内 .venv-ci，已停止；禁止改用全局 Python`);
}

async function runDependencyHooks(tree, triggered, options) {
  const actions = [];
  const runner = options.runCommand ?? runCommand;
  for (const hook of triggered) {
    const needsVenv = hook.command.includes('$venvPython');
    const venvPython = needsVenv ? await existingVenvPython(tree) : null;
    const args = hook.command.slice(1).map((item) => (item === '$venvPython' ? venvPython : item));
    const command = hook.command[0] === '$venvPython' ? venvPython : hook.command[0];
    const cwd = path.join(tree, hook.cwd ?? '.');
    await runner(command, args, {
      cwd, env: { ...process.env, CI: 'true' }, timeoutMs: hook.timeoutMs,
    });
    actions.push(`${hook.command.join(' ')}（cwd=${hook.cwd ?? '.'}，命中 ${hook.hits.join(', ')}）`);
  }
  return actions;
}

async function verifyWorkspaceLinks(tree, links) {
  const verified = [];
  for (const item of links) {
    const link = path.join(tree, item.link);
    let info;
    try {
      info = await lstat(link);
    } catch (error) {
      if (error.code === 'ENOENT') continue; // 链接不存在 = 无需校验（依赖未装不算错）
      throw error;
    }
    if (!info.isSymbolicLink() && !info.isDirectory()) {
      throw new Error(`工作区链接形态异常：${link}`);
    }
    const target = await realpath(link);
    const expected = path.join(tree, item.expected);
    if (pathKey(target) !== pathKey(expected)) {
      throw new Error(`工作区链接串树：${link} -> ${target}；应为 ${expected}`);
    }
    verified.push({ link: item.link, target });
  }
  return verified;
}

async function record(mainRoot, config, value) {
  const dir = path.join(mainRoot, config.stateDir);
  await mkdir(dir, { recursive: true });
  await appendFile(path.join(dir, 'worktree-sync.jsonl'), `${JSON.stringify(value)}\n`, 'utf8');
}

function blocked(alias, target, reason, details = {}) {
  return { alias, target, status: 'blocked', reason, ...details };
}

export async function syncWorktree(alias, target, options = {}) {
  const cwd = defaultCwd(options);
  const hostEnv = options.env ?? {};
  const env = options.env ?? process.env;
  let mainRoot = null;
  let handle = null;
  let outcome = null;
  let config = null;
  try {
    // 先定位主仓 → 以主仓为锚加载配置 → 主脑 host 核验（主脑专属工具）。
    mainRoot = listWorktrees(cwd)[0]?.path;
    if (!mainRoot) throw new Error('无法定位主工作树');
    config = options.config ?? loadTeamworkConfig({ mainRoot, explicitPath: options.explicitPath ?? null });
    const violation = coordinatorHostViolation(config, hostEnv);
    if (violation) throw new Error(`${violation}——worktree-sync 是主脑专属工具`);
    const initial = await worktreeStatus({ cwd, config, env: hostEnv });
    const hosted = hostedExecutors(config, hostEnv, machineForHost(config, hostEnv));
    const self = hosted.find((item) => item.alias === alias);
    if (!self) throw new Error(`未知执行者：${alias}（未在名册登记 worktree）`);
    if (self.remote) {
      outcome = blocked(alias, target, 'remote-agent', {
        detail: `${alias} 的执行树托管在他机（host 不符），本机不可换基`,
      });
      return outcome;
    }
    const to = resolveTarget(mainRoot, target);
    handle = await acquireGateLock(`worktree-sync:${alias}`, {
      lockPath: options.lockPath ?? resolveLockPath(env),
      env,
    });
    const snapshot = await worktreeStatus({ cwd, config, env: hostEnv });
    const tree = snapshot.worktrees.find((row) => row.alias === alias);
    if (!tree?.registered) {
      outcome = blocked(alias, to, 'worktree-not-registered');
      return outcome;
    }
    if (tree.missing) {
      outcome = blocked(alias, to, 'worktree-missing', {
        detail: `${tree.path} 已注册但目录不存在（git worktree list 标记 prunable）——先 git worktree prune 或恢复目录再换基`,
      });
      return outcome;
    }
    if (tree.conflictsMain) {
      outcome = blocked(alias, to, 'worktree-conflicts-main', {
        detail: `执行树目录 ${tree.path} 与主仓目录同名，会被解析为主树——名册 worktree 必须是主仓同级的不同目录名，禁止指向主树`,
      });
      return outcome;
    }
    if (snapshot.localMailbox?.abnormal) {
      outcome = blocked(alias, to, 'mailbox-abnormal', {
        detail: '本地信箱存在活跃异常文件或链异常，fail-closed 禁止换基',
        problems: snapshot.localMailbox.problems,
        abnormalChains: snapshot.localMailbox.abnormalChains,
      });
      return outcome;
    }
    if (tree.activeTasks.length > 0 || tree.activeReports.length > 0) {
      outcome = blocked(alias, to, 'active-task-or-report', {
        activeTasks: tree.activeTasks,
        activeReports: tree.activeReports,
        hint: '若因刚发布新任务书导致拦截，请先归档/撤回该任务书，换基完成后再派发；推荐顺序：上一链归档 → worktree-sync → 发布下一任务书',
      });
      return outcome;
    }
    if (tree.dirty.length > 0) {
      outcome = blocked(alias, to, 'dirty-worktree', { dirty: tree.dirty });
      return outcome;
    }
    const from = tree.head;
    const unique = git(tree.path, ['cherry', to, from]).split(/\r?\n/).filter((line) => line.startsWith('+'));
    if (unique.length > 0) {
      outcome = blocked(alias, to, 'unmerged-commits', { commits: unique });
      return outcome;
    }

    const changed = git(tree.path, ['diff', '--name-only', from, to]).split(/\r?\n/).filter(Boolean);
    const triggered = matchDependencyHooks(changed, config.dependencyHooks);
    try {
      git(tree.path, ['switch', '--detach', to]);
      const dependencyActions = await runDependencyHooks(tree.path, triggered, options);
      const after = git(tree.path, ['rev-parse', 'HEAD']);
      if (after !== to) throw new Error(`换基后 HEAD=${after}，目标=${to}`);
      const dirtyAfter = git(tree.path, ['status', '--porcelain']).split(/\r?\n/).filter(Boolean);
      if (dirtyAfter.length > 0) throw new Error(`同步后工作树不干净：${dirtyAfter.join('；')}`);
      const verifiedLinks = await verifyWorkspaceLinks(tree.path, config.verifyLinks);
      outcome = {
        alias,
        path: tree.path,
        status: from === to ? 'unchanged' : 'synced',
        from,
        to,
        triggeredHooks: triggered.map((hook) => hook.match),
        dependencyActions,
        verifiedLinks,
      };
      return outcome;
    } catch (error) {
      // 换基后任何一步失败：回滚到原基线，不留给执行者「一半新基线+坏依赖」。
      // 钩子产生的脏文件不擅自删除（可能是用户数据），如实上报由人核查。
      let rollback = `已回滚到 ${from}`;
      try {
        git(tree.path, ['switch', '--detach', from]);
      } catch (rollbackError) {
        rollback = `回滚失败（${rollbackError.message}），请人工核处执行树`;
      }
      throw new Error(`${error.message}——${rollback}；钩子副作用文件请人工核查`);
    }
  } catch (error) {
    outcome = {
      alias,
      target,
      status: 'failed',
      reason: error.message ?? String(error),
    };
    return outcome;
  } finally {
    try {
      if (mainRoot && outcome && config) {
        await record(mainRoot, config, { ...outcome, recordedAt: new Date().toISOString() });
      }
    } catch (error) {
      console.warn(`[worktree-sync] 审计日志写入失败：${error.message ?? error}`);
    } finally {
      if (handle?.owned) await releaseGateLock(handle);
    }
  }
}

export async function syncAllIdle(target, options = {}) {
  const snapshot = await worktreeStatus(options);
  if (snapshot.localMailbox?.abnormal) {
    return {
      target,
      status: 'blocked',
      reason: 'mailbox-abnormal',
      problems: snapshot.localMailbox.problems,
      abnormalChains: snapshot.localMailbox.abnormalChains,
      results: snapshot.worktrees
        .filter((tree) => tree.alias !== null)
        .map((tree) => ({
          alias: tree.alias,
          target,
          status: 'blocked',
          reason: 'mailbox-abnormal',
          syncEligible: false,
          mailboxAbnormal: true,
        })),
    };
  }
  const results = [];
  for (const tree of snapshot.worktrees) {
    if (tree.alias === null) continue;
    if (!tree.registered || !tree.syncEligible) {
      results.push({
        alias: tree.alias,
        status: 'skipped',
        syncEligible: tree.syncEligible,
        remote: tree.remote,
        missing: Boolean(tree.missing),
        conflictsMain: Boolean(tree.conflictsMain),
      });
      continue;
    }
    results.push(await syncWorktree(tree.alias, target, options));
  }
  return { target, results };
}

const KNOWN_FLAGS = new Set(['--config', '--to', '--all-idle']);

/** 未知参数 fail-closed（R8 P1：拼错参数不得静默执行）。 */
function assertKnownFlags(args) {
  for (const item of args) {
    if (!item.startsWith('--')) continue;
    const name = item.includes('=') ? item.slice(0, item.indexOf('=')) : item;
    if (!KNOWN_FLAGS.has(name)) {
      throw new Error(`未知参数：${item}（可用：${[...KNOWN_FLAGS].join(' ')}）`);
    }
  }
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  assertKnownFlags(rest);
  const configEntry = flagEntry(rest, 'config');
  const explicitPath = arg(rest, 'config');
  if (command === 'status') {
    console.log(JSON.stringify(await worktreeStatus({ explicitPath }), null, 2));
    return 0;
  }
  if (command === 'sync') {
    const target = arg(rest, 'to');
    if (!target) throw new Error('用法：worktree-sync.mjs sync <执行者|--all-idle> --to <提交SHA>');
    const toEntry = flagEntry(rest, 'to');
    const allIdle = rest.includes('--all-idle');
    // 位置形式 --config/--to 的值不参与执行者花名识别；内联形式的值以 -- 开头，天然排除
    const flagValueIndexes = new Set([
      configEntry && !configEntry.inline ? configEntry.index + 1 : -1,
      toEntry && !toEntry.inline ? toEntry.index + 1 : -1,
    ]);
    const alias = rest.find((item, index) =>
      !item.startsWith('--') && item !== target && !flagValueIndexes.has(index));
    if (!allIdle && !alias) throw new Error('必须指定执行者或 --all-idle');
    const options = { explicitPath };
    const result = allIdle ? await syncAllIdle(target, options) : await syncWorktree(alias, target, options);
    console.log(JSON.stringify(result, null, 2));
    const values = allIdle ? result.results : [result];
    const topBlocked = ['blocked', 'failed'].includes(result.status);
    return !topBlocked && values.every((item) => ['synced', 'unchanged', 'skipped'].includes(item.status)) ? 0 : 1;
  }
  throw new Error('用法：worktree-sync.mjs status | sync <执行者|--all-idle> --to <提交SHA> [--config <path>]');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => { console.error(`[worktree-sync] ${error.message ?? error}`); process.exitCode = 1; },
  );
}
