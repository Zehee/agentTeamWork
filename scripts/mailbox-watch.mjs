#!/usr/bin/env node
// mailbox-watch.mjs · 文件信箱监控（多 Agent 协作框架）
//
// 职责：常驻轮询主仓信箱目录，发现 @自己 的新任务书 / 新报告即输出事件并退出
// （由调用方——通常是 Agent 会话的后台任务——读取事件并处理，处理后重新布防）。
//
// 机制要点：
//   - 身份解析（先命中先赢，绝不靠自报冒充主脑）：
//       1. CLI --agent / --mode 显式传参（测试/非常规布局）
//       2. 环境变量 TEAMWORK_AGENT
//       3. 本机身份文件 <当前树根>/.teamwork-identity.json（跨机器协作主路径，
//          由 identity.mjs 生成，不入仓）
//       4. 执行树目录名映射（单机默认布局：teamwork.config.json 的 worktree 声明）
//       5. 主树 → 主脑（必须过 coordinator host 核验：主脑只能是负责人机器上
//          的那个 agent；其他机器的主树克隆不得监控报告箱）
//   - 主脑 = report 模式（监控 report/）；执行者 = task 模式（监控 task/）；
//     subagent 角色用 Agent 工具通知，监控显式拒绝（WATCH_NOT_REQUIRED）。
//   - 同身份单实例：获取覆盖整个常驻生命周期的所有权锁（wx 原子创建 + token
//     所有权 + 陈旧 CAS 接管），重复启动显式非零退出——同身份仅一份。
//   - at-least-once 投递：扫描不写 seen；事件成功输出后调用方必须 confirm()
//     才落 seen。崩溃窗口宁可重投，不可丢唤醒。
//   - 文件名解析：「懒惰 taskname + 词表锚定」正则，taskname 止于第一个
//     词表锚，多段链名与 R 轮后缀不被贪婪吞段。
//   - 跨机器收信：仅主脑（report 模式）按 transport.pullCommand 收信，节奏由
//     transport.pullIntervalMs 独立控制（默认 5 分钟，与扫描解耦）；执行者
//     不 pull（本机域调度不依赖收信）；收信失败记警告继续扫描，不杀 watcher。
//
// 用法：
//   node mailbox-watch.mjs [--config <path>] [--mode report|task] [--agent <id>]
//                          [--mailbox-root <dir>] [--state-dir <dir>] [--interval-ms 15000]
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AGENT_ENV,
  coordinatorHostViolation,
  coordinatorOf,
  currentHost,
  loadTeamworkConfig,
  machineForHost,
  mailboxScopeDir,
  readLocalIdentity,
  stripBom,
  treeAgentMap,
} from './lib/teamwork-config.mjs';
import { fetchAndSync, formatSyncResult } from './lib/transport.mjs';

const DEFAULT_INTERVAL_MS = 15_000;

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function git(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    fail('WATCH_GIT_FAILED', result.error?.message ?? result.stderr?.trim() ?? `git exit=${result.status}`);
  }
  return result.stdout.trim();
}

function samePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export function locateMainRoot(cwd = process.cwd()) {
  const currentRoot = path.resolve(git(cwd, ['rev-parse', '--show-toplevel']));
  const listed = git(cwd, ['worktree', 'list', '--porcelain']);
  const mainLine = listed.split(/\r?\n/).find((line) => line.startsWith('worktree '));
  if (!mainLine) fail('WATCH_IDENTITY_UNKNOWN', 'git worktree list 未返回主工作树');
  const mainRoot = path.resolve(mainLine.slice('worktree '.length));
  return { mainRoot, currentRoot };
}

/**
 * 身份解析链（见文件头）。返回 { machine, mode, agent, via }。
 * 联邦模式先按 host 解析本机机器域（未登记即拒绝），身份必须是本域名册成员；
 * 主脑身份必须过 host 绑定核验——任何路径解析出主脑而机器不符，一律拒绝。
 */
export function resolveWatchIdentity(mainRoot, currentRoot, config, options = {}) {
  const env = options.env ?? {};
  const machine = machineForHost(config, env);
  if (!machine) {
    fail('WATCH_MACHINE_UNKNOWN',
      `本机 ${currentHost(env)} 未在名册 machines 中登记——先在 teamwork.config.json 登记本机机器段`);
  }
  const coordinator = coordinatorOf(config, machine);
  const asRole = (agentId, via) => {
    const record = machine.agents.find((agent) => agent.id === agentId);
    if (!record) fail('WATCH_IDENTITY_UNKNOWN', `身份 ${agentId} 不在本机机器域名册内（${via}）`);
    if (record.role === 'subagent') {
      fail('WATCH_NOT_REQUIRED', `${record.id} 是 subagent 角色，使用 Agent 工具通知，无需信箱监控`);
    }
    if (record.role === 'coordinator') {
      if (via === 'cli' || via === 'env') {
        fail('WATCH_BAD_ARGS',
          '主脑身份不能由 CLI/环境变量指定——只能由本机身份文件或主树解析（防冒名，P2-4）');
      }
      const violation = coordinatorHostViolation(config, env);
      if (violation) fail('WATCH_COORDINATOR_HOST_MISMATCH', violation);
      return { machine, mode: 'report', agent: record.id, via };
    }
    return { machine, mode: 'task', agent: record.id, via };
  };

  // 1/2. CLI / 环境变量显式身份
  const explicitAgent = options.agent ?? ((env[AGENT_ENV] ?? '').trim() || null);
  if (explicitAgent) return asRole(explicitAgent, options.agent ? 'cli' : 'env');

  // 3. 本机身份文件（跨机器协作主路径）
  const local = readLocalIdentity(currentRoot);
  if (local) return asRole(local.agent, 'identity-file');

  // 4. 执行树目录名映射（单机默认布局）
  if (!samePath(mainRoot, currentRoot)) {
    const directory = path.basename(path.resolve(currentRoot));
    const treeAgents = treeAgentMap(config, machine);
    if (treeAgents[directory]) return asRole(treeAgents[directory], 'worktree-dir');
    fail('WATCH_IDENTITY_UNKNOWN',
      `无法识别信箱监控身份：${currentRoot}——请用 identity.mjs 写入 ${directory}/.teamwork-identity.json 或设置 ${AGENT_ENV}`);
  }

  // 5. 主树 → 本机机器域主脑（host 核验在 asRole 内强制执行）
  return asRole(coordinator.id, 'main-tree');
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function mailboxPattern(mode, agent, config, machine = undefined) {
  // 懒惰 (.+?)：taskname 止于第一个词表锚——多段链名 + reporter 不再被贪婪吞掉一段。
  const scope = machine === undefined ? machineForHost(config) : machine;
  if (!scope) fail('WATCH_MACHINE_UNKNOWN', '本机未在名册 machines 中登记，无法构造信箱解析规则');
  const ids = scope.agents.map((item) => item.id).map(escapeRegExp).join('|');
  const coordinator = escapeRegExp(coordinatorOf(config, scope).id);
  if (mode === 'report') return new RegExp(`^report-(.+?)-(?:${ids})@${coordinator}\\.md$`);
  if (mode === 'task' && scope.agents.some((item) => item.id === agent) && agent !== coordinatorOf(config, scope).id) {
    return new RegExp(`^task-(.+?)-${coordinator}@${escapeRegExp(agent)}\\.md$`);
  }
  fail('WATCH_BAD_ARGS', `非法监控身份：mode=${mode} agent=${agent}`);
}

function statePathFor(stateDir, mode, agent) {
  return path.join(stateDir, `${mode}-${agent}.json`);
}

async function readSeen(statePath) {
  let raw;
  try {
    raw = await fs.readFile(statePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return new Set();
    fail('WATCH_STATE_READ_FAILED', `${statePath}: ${error.message}`);
  }
  try {
    const parsed = JSON.parse(stripBom(raw));
    if (parsed?.version !== 1 || !Array.isArray(parsed.files)
        || parsed.files.some((name) => typeof name !== 'string')) throw new Error('bad state schema');
    return new Set(parsed.files);
  } catch (error) {
    fail('WATCH_STATE_CORRUPT', `${statePath}: ${error.message}`);
  }
}

async function writeSeen(statePath, seen) {
  const temp = `${statePath}.${process.pid}.tmp`;
  try {
    await fs.mkdir(path.dirname(statePath), { recursive: true });
    await fs.writeFile(temp, `${JSON.stringify({ version: 1, files: [...seen].sort() }, null, 2)}\n`, 'utf8');
    await fs.rename(temp, statePath);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    fail('WATCH_STATE_WRITE_FAILED', `${statePath}: ${error.message}`);
  }
}

export async function scanMailboxOnce({ mode, agent, mailboxRoot, stateDir, config, machine = undefined }) {
  const pattern = mailboxPattern(mode, agent, config, machine);
  const directory = path.join(mailboxRoot, mode);
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    fail('WATCH_MAILBOX_UNREADABLE', `${directory}: ${error.message}`);
  }
  const files = entries.filter((entry) => entry.isFile())
    .map((entry) => ({ name: entry.name, match: entry.name.match(pattern) }))
    .filter((entry) => entry.match)
    .map((entry) => ({ name: entry.name, taskname: entry.match[1] }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const statePath = statePathFor(stateDir, mode, agent);
  const seen = await readSeen(statePath);
  const fresh = files.filter((entry) => !seen.has(entry.name));
  if (fresh.length === 0) return null;
  const event = { mode, agent, directory, total: files.length, fresh };
  // at-least-once 投递：本函数**不写 seen**——调用方成功输出事件后必须 await
  // confirm() 确认；输出前/确认后崩溃的窗口分别等于「重投」与「已消费」，
  // 输出成功但 confirm 未落盘时下次扫描返回同一事件（重投不丢唤醒）。
  const confirm = async () => {
    const latest = await readSeen(statePath);
    for (const entry of fresh) latest.add(entry.name);
    await writeSeen(statePath, latest);
  };
  return { event, confirm };
}

export function formatMailboxEvent(event) {
  const lines = [
    `new_${event.mode}=${event.fresh.length} total_${event.mode}=${event.total}`,
  ];
  for (const entry of event.fresh) {
    lines.push(`taskname=${entry.taskname}`);
    lines.push(`${event.mode}_file=${path.join(event.directory, entry.name)}`);
  }
  return lines.join('\n');
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function arg(args, name, fallback) {
  // 两种形式等价支持：--name value 与 --name=value（内联缺文件/缺值曾静默失效，R6 P1）
  const inline = `--${name}=`;
  const inlineEntry = args.find((item) => item.startsWith(inline));
  if (inlineEntry !== undefined) return inlineEntry.slice(inline.length);
  const index = args.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = args[index + 1];
  // 缺值或下一个是另一个 flag：视为未提供，绝不让 'undefined'/flag 混进身份与路径
  if (value === undefined || value.startsWith('--')) return fallback;
  return value;
}

// ============================================================================
// 同身份单实例所有权锁
// ----------------------------------------------------------------------------
// 身份范围 = stateDir 派生位置 + mode + agent（不同身份不同锁文件，互不阻塞）。
// 获取 = `wx` 原子独占创建（覆盖进程整个常驻生命周期，非每轮扫描的短锁）；
// 已有持有者：pid 存活 → 显式失败（WATCH_ALREADY_RUNNING，非零退出）；pid 已死
// （进程活性证据）→ 回收重试——活跃锁绝不按年龄强抢；锁文件损坏/半写 →
// 所有权判定全链路以 token 为准（唯一令牌；pid 仅作活性证据）
// ============================================================================

function lockPathFor(stateDir, mode, agent) {
  return path.join(stateDir, `${mode}-${agent}.lock`);
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * 锁记录语义校验（在活性判断、rename、删除之前统一执行）：
 *   - 必须为对象；pid 必须为正整数；token 存在时必须为非空字符串。
 * 违规抛 WATCH_LOCK_CORRUPT（fail-closed，调用方不得动原文件）。
 */
function validateLockRecord(record, lockPath) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    fail('WATCH_LOCK_CORRUPT', `监控锁记录非对象形态（${lockPath}）——fail-closed，人工核处`);
  }
  const pid = record['pid'];
  if (!Number.isInteger(pid) || pid <= 0) {
    fail('WATCH_LOCK_CORRUPT', `监控锁记录 pid 非正整数（${lockPath}）——fail-closed，人工核处`);
  }
  const token = record['token'];
  if (token !== undefined && (typeof token !== 'string' || token.trim().length === 0)) {
    fail('WATCH_LOCK_CORRUPT', `监控锁记录 token 非空字符串约束违规（${lockPath}）——fail-closed，人工核处`);
  }
}

/**
 * 原子获取监控所有权；返回 { release }。重复启动（活跃持有者）抛
 * WATCH_ALREADY_RUNNING（调用方转为非零退出）；损坏锁抛 WATCH_LOCK_CORRUPT
 * （fail-closed，要求人工清理，不静默接管）；并发接管竞态的输家 fail-closed。
 *
 * 陈旧接管走「原子隔离（rename 到唯一隔离名）→ 复核被移对象 token 确为
 * 观察的陈旧锁 → 删除隔离副本 → 重试创建」；被移对象与观察不符（他人新锁被移走）
 * → 原子不覆盖地归位（link 回根，根已被占则保留 orphan）并保守失败——**绝不直接
 * unlink 根锁路径**。创建后复核根锁 token 仍属自己，丢失即保守失败不删他人锁；
 * 释放以 token 校验 + 隔离删除，token 不符不动新锁。hook 为测试交错控制点
 * （生产零传入 = 零行为差异）。
 */
export function acquireWatchLock(stateDir, mode, agent, hooks = {}) {
  fsSync.mkdirSync(stateDir, { recursive: true });
  const lockPath = lockPathFor(stateDir, mode, agent);
  const startedAt = new Date().toISOString();
  const token = randomUUID();
  const payload = JSON.stringify({
    pid: process.pid, startedAt, mode, agent, token, hostname: process.env.COMPUTERNAME ?? '',
  });
  const isolateFor = (suffixToken) => `${lockPath}.stale.${randomUUID()}.${suffixToken}`;
  const MAX_ATTEMPTS = 5;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const fd = fsSync.openSync(lockPath, 'wx');
      try {
        fsSync.writeFileSync(fd, payload, 'utf8');
      } finally {
        fsSync.closeSync(fd);
      }
      // 创建后复核：根锁 token 仍属自己（被并发接管即保守失败，不删他人锁）
      hooks.afterCreateVerify?.(lockPath, token);
      const current = JSON.parse(fsSync.readFileSync(lockPath, 'utf8'));
      if (current.token !== token) {
        fail('WATCH_LOCK_STATE_FAILED',
          `监控锁创建后所有权丢失（${lockPath} token 不符）——保守失败，不删除无法证明归属的根锁`);
      }
      // 同身份隔离窗口扫描：存在非自己 token 的隔离项（.stale./.release.）⇒ 他人
      // 接管/释放的隔离窗口未闭合——此刻创建的锁与窗口内未归位的他人锁并存，违反
      // 「同身份仅一份」。保守终态：删除自己刚创建的锁（token 属自己，可安全清理）
      // 并显式失败；窗口随接管者归位/失败闭合，操作者重试即可。
      const windowLeftovers = fsSync.readdirSync(stateDir).filter((name) =>
        (name.includes('.stale.') || name.includes('.release.'))
        && name.includes(`${mode}-${agent}.lock`)
        && !name.includes(token));
      if (windowLeftovers.length > 0) {
        try {
          const mine = JSON.parse(fsSync.readFileSync(lockPath, 'utf8'));
          if (mine.token === token) fsSync.rmSync(lockPath, { force: true });
        } catch { /* 保守清理失败不抛（留待窗口闭合后的重试覆盖） */ }
        fail('WATCH_LOCK_STATE_FAILED',
          `同身份接管/释放隔离窗口未闭合（${windowLeftovers.join(', ')}）——保守失败，稍后重试`);
      }
      return {
        release() {
          // token 校验 + 隔离删除（消除 check-then-act）：根锁 rename 到唯一隔离名
          // 后复核 token，只删自己的；token 不符（新持有者）→ 原子不覆盖地归位。
          // 故障终态纪律：rename 非 ENOENT、归位失败（含 EEXIST）一律显式失败并保留
          // orphan，不静默当「无可释放」，不删除无法证明已在根上的隔离文件。
          const isolate = `${lockPath}.release.${token}`;
          hooks.beforeReleaseRename?.(lockPath);
          const renameOp = hooks._renameInject ?? fsSync.renameSync.bind(fsSync);
          try {
            renameOp(lockPath, isolate);
          } catch (renameError) {
            if (renameError.code === 'ENOENT') return; // 根锁已不存在：无可释放
            fail('WATCH_LOCK_STATE_FAILED',
              `释放隔离失败（${renameError.code}）——隔离副本如仍在则为 orphan: ${isolate}（人工核处，勿删）`);
          }
          let moved = null;
          try {
            moved = JSON.parse(fsSync.readFileSync(isolate, 'utf8'));
          } catch (parseError) {
            fail('WATCH_LOCK_STATE_FAILED',
              `释放隔离副本不可解析——orphan 保留: ${isolate}: ${String(parseError)}`);
          }
          validateLockRecord(moved, isolate);
          if (moved.token !== token) {
            // 不是自己的锁（新持有者）：原子不覆盖地归位。
            // 归位任何失败（含 EEXIST：根已被他人活锁占据）→ 隔离副本是该锁的
            // 唯一载体，删除即丢失所有权证据——保留 orphan 并显式失败，不静默返回。
            try {
              fsSync.linkSync(isolate, lockPath);
            } catch (relinkError) {
              fail('WATCH_LOCK_STATE_FAILED',
                `释放归位失败（${relinkError.code}）——隔离副本如仍在则为 orphan: ${isolate}（人工核处，勿删）`);
            }
            fsSync.rmSync(isolate, { force: true });
            return;
          }
          fsSync.rmSync(isolate, { force: true });
        },
      };
    } catch (error) {
      if (error.code !== 'EEXIST') {
        fail('WATCH_LOCK_STATE_FAILED', `监控锁写入失败（${lockPath}）: ${String(error)}`);
      }
      // 已有持有者：读回观察态，判定存活/陈旧/损坏
      let holder = null;
      try {
        holder = JSON.parse(fsSync.readFileSync(lockPath, 'utf8'));
      } catch {
        fail('WATCH_LOCK_CORRUPT',
          `监控锁文件损坏或半写（${lockPath}）——fail-closed 不自动接管；确认无活跃 watcher 后人工删除该文件`);
      }
      validateLockRecord(holder, lockPath);
      const observedToken = holder.token ?? null;
      if (holder.pid === process.pid && holder.token !== token) {
        fail('WATCH_ALREADY_RUNNING', `同进程重复获取监控身份 ${mode}/${agent} 的所有权`);
      }
      if (holder.token === token) {
        return acquireWatchLock(stateDir, mode, agent, { ...hooks, _reentrant: token });
      }
      if (pidAlive(holder.pid)) {
        fail('WATCH_ALREADY_RUNNING',
          `监控身份 ${mode}/${agent} 已有活跃持有者 pid=${holder.pid} startedAt=${holder.startedAt}——同身份仅一份；`
          + '若该持有者确已退出（疑似 pid 复用导致误判），请人工核处后删除此锁文件再布防');
      }
      // 陈旧：持有者已退出（进程活性证据）→ CAS 隔离接管（rename 而非 unlink）
      const isolate = isolateFor(observedToken ?? 'untokened');
      hooks.beforeStaleRename?.(lockPath, observedToken);
      try {
        fsSync.renameSync(lockPath, isolate);
      } catch (renameError) {
        if (renameError.code === 'ENOENT') continue; // 根锁已被他人移走：重读新状态
        fail('WATCH_LOCK_STATE_FAILED', `陈旧监控锁隔离失败（${lockPath}）: ${String(renameError)}`);
      }
      hooks.afterStaleMove?.(isolate, observedToken);
      // 复核被移对象：token 必须与观察一致，否则是他人新锁被移走 → 原子不覆盖归位
      let moved = null;
      try {
        moved = JSON.parse(fsSync.readFileSync(isolate, 'utf8'));
      } catch {
        fail('WATCH_LOCK_CORRUPT', `隔离的监控锁不可解析（${isolate}）——fail-closed，人工核处`);
      }
      validateLockRecord(moved, isolate);
      if ((moved.token ?? null) !== observedToken) {
        hooks.beforeRelink?.(lockPath, isolate);
        const linkOp = hooks._linkInject ?? fsSync.linkSync.bind(fsSync);
        // 他人新锁被误移：原子不覆盖地归位（link）。
        // 终态纪律：归位任何失败（含 EEXIST）均保留 orphan 隔离副本并显式失败；
        // I/O 故障时根上可能没有锁，隔离副本是唯一所有权证据——保留 orphan 并
        // 显式报错（含 orphan 路径），绝不删除、不伪造根锁。
        try {
          linkOp(isolate, lockPath);
        } catch (relinkError) {
          fail('WATCH_LOCK_STATE_FAILED',
            `陈旧接管归位失败（${relinkError.code}）——隔离副本如仍在则为 orphan: ${isolate}（人工核处，勿删）`);
        }
        fail('WATCH_LOCK_STATE_FAILED',
          `陈旧接管隔离复核 token 不符（被移对象非观察的陈旧锁）——已安全归位（orphan: 无），保守失败`);
      }
      hooks.beforeStaleRemove?.(isolate, observedToken);
      fsSync.rmSync(isolate, { force: true });
      // 循环重试 wx 创建（重试创建撞根 = 他人新锁已在 → 走 EEXIST 分支读回判定）
    }
  }
  fail('WATCH_LOCK_STATE_FAILED',
    `监控锁并发竞争未收敛（${lockPath}，${MAX_ATTEMPTS} 次尝试）——fail-closed 退出`);
}

/**
 * 收信（仅主脑）：返回 true=成功。失败记警告并返回 false——调用方继续用本地
 * 快照扫描，不杀死 watcher（网络抖动/与他处 Git 操作撞锁都应下一轮自愈）。
 */
function pullMailbox(mainRoot, pullCommand) {
  const [command, ...args] = pullCommand;
  const result = spawnSync(command, args, {
    cwd: mainRoot,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
    // 自定义收信命令挂起（网络黑洞/交互式凭据提示）不得永久阻塞 watcher（R9 P2）；
    // 超时按失败处理：记警告、用本地快照继续扫描、下轮重试。
    timeout: 120_000,
  });
  if (result.error || result.status !== 0) {
    console.error(`pull_warning=${result.error?.message ?? result.stderr?.trim() ?? `exit=${result.status}`}`
      + '（本轮用本地快照，下一轮重试）');
    return false;
  }
  return true;
}

const KNOWN_FLAGS = new Set(['--config', '--mode', '--agent', '--mailbox-root', '--state-dir', '--interval-ms']);

/** 未知参数 fail-closed：拼错的身份参数曾静默回落主树身份（与红线相悖，R8 P1）。 */
function assertKnownFlags(args) {
  for (const item of args) {
    if (!item.startsWith('--')) continue;
    const name = item.includes('=') ? item.slice(0, item.indexOf('=')) : item;
    if (!KNOWN_FLAGS.has(name)) {
      fail('WATCH_BAD_ARGS', `未知参数：${item}（可用：${[...KNOWN_FLAGS].join(' ')}）`);
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  assertKnownFlags(args);
  const { mainRoot, currentRoot } = locateMainRoot();
  const config = loadTeamworkConfig({ mainRoot, explicitPath: arg(args, 'config', null) });
  // TEAMWORK_AGENT 是文档化解析链第 2 级（协议 §5）：执行者可用环境变量自报身份，
  // 但 CLI 入口只过滤转发 AGENT_ENV——绝不把 process.env 整体透传（TEAMWORK_HOST
  // 必须只信 OS 事实，防伪造，P0-1）。
  const agentEnv = process.env[AGENT_ENV] ? { [AGENT_ENV]: process.env[AGENT_ENV] } : {};
  const automatic = resolveWatchIdentity(mainRoot, currentRoot, config, {
    agent: arg(args, 'agent', null),
    env: agentEnv,
  });
  const mode = arg(args, 'mode', automatic.mode);
  const agent = arg(args, 'agent', automatic.agent);
  if (mode !== automatic.mode || agent !== automatic.agent) {
    fail('WATCH_BAD_ARGS',
      `CLI 覆盖与已解析身份不一致（解析=${automatic.mode}/${automatic.agent}，CLI=${mode}/${agent}）——身份只能由解析链决定，禁止用参数换角色`);
  }
  // --mailbox-root X 与 chain-status 同语义：X = 信箱父目录（含 mailboxDir 层），
  // 联邦模式自动下钻本机域 X/<machineId>；缺省 = 主仓信箱域目录
  const mailboxOverride = arg(args, 'mailbox-root', null);
  const mailboxRoot = mailboxOverride
    ? path.resolve(mailboxOverride, automatic.machine?.id ?? '')
    : path.resolve(path.join(mainRoot, mailboxScopeDir(config, automatic.machine)));
  const stateDir = path.resolve(arg(args, 'state-dir', path.join(mainRoot, config.stateDir, 'mailbox-watch')));
  const intervalMs = Number(arg(args, 'interval-ms', String(DEFAULT_INTERVAL_MS)));
  if (!Number.isInteger(intervalMs) || intervalMs <= 0) {
    fail('WATCH_BAD_ARGS', `--interval-ms 必须为正整数：${intervalMs}`);
  }
  // 所有权覆盖整个常驻生命周期（获取在扫描循环之前；释放覆盖正常事件退出、
  // 异常抛出与信号收尾）；重复启动在此时显式非零退出，不悄悄成为第二写者。
  const lock = acquireWatchLock(stateDir, mode, agent);
  const releaseOnSignal = () => {
    lock.release();
    process.exit(0);
  };
  process.once('SIGINT', releaseOnSignal);
  process.once('SIGTERM', releaseOnSignal);
  try {
    // 收信解耦：仅主脑（report 模式）收信，执行者（task 模式）从不 pull；
    // 收信节奏 = transport.pullIntervalMs（默认 5 分钟），与扫描节奏无关；
    // 收信失败降级为警告，继续用本地快照扫描。
    const transportMode = mode === 'report' ? config.transport.mode : null;
    const pullIntervalMs = config.transport.pullIntervalMs;
    let lastPullAt = 0;
    while (true) {
      if (transportMode && Date.now() - lastPullAt >= pullIntervalMs) {
        lastPullAt = Date.now();
        if (transportMode === 'custom') {
          pullMailbox(mainRoot, config.transport.pullCommand);
        } else {
          // 内置轻量收信：fetch + 比对 + 按需 ff-only；无变化静默零动作
          const result = fetchAndSync(mainRoot, { watchPaths: config.transport.watchPaths });
          const summary = formatSyncResult(result);
          if (summary) console.error(summary);
        }
      }
      const delivery = await scanMailboxOnce({ mode, agent, mailboxRoot, stateDir, config, machine: automatic.machine });
      if (delivery) {
        console.log(formatMailboxEvent(delivery.event));
        // 事件已成功写入 stdout 之后才确认 seen：confirm 失败抛出 → 进程非零
        // 退出且 seen 不落盘，下次扫描重投同一事件（宁可重投，不可丢唤醒）。
        await delivery.confirm();
        return 0;
      }
      await sleep(intervalMs);
    }
  } finally {
    lock.release();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      console.error(`watch_error=${error.code ?? 'WATCH_FAILED'}`);
      console.error(String(error.message ?? error));
      process.exitCode = 1;
    },
  );
}
