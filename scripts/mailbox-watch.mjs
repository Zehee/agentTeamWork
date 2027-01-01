#!/usr/bin/env node
// mailbox-watch.mjs · 文件信箱监控（多 Agent 协作框架）
//
// 职责：常驻轮询主仓信箱目录，发现 @自己 的新任务书 / 新报告即输出事件并退出
// （由调用方——通常是 Agent 会话的后台任务——读取综合事件；正常退出前自动创建继任者，
//  Agent 收到通知后执行 ensure 幂等确认布防）。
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
//   - at-least-once 投递：状态保存「上一份已通知快照 + 当前 pending 批次」，
//     不保存历史 seen 名册；比较当前任务列表推断新增、追加、更新、取消与归档。
//     综合通知成功输出后才推进快照；Agent 接住整批后 ack，未 ack 到期重投。
//   - 文件名解析：「懒惰 taskname + 词表锚定」正则，taskname 止于第一个
//     词表锚，多段链名与 R 轮后缀不被贪婪吞段。
//   - 跨机器收信：仅主脑（report 模式）按 transport.pullCommand 收信，节奏由
//     transport.pullIntervalMs 独立控制（默认 5 分钟，与扫描解耦）；执行者
//     不 pull（本机域调度不依赖收信）；收信失败记警告继续扫描，不杀 watcher。
//
// 用法：
//   node mailbox-watch.mjs [run] [--config <path>] [--mode report|task] [--agent <id>]
//                          [--mailbox-root <dir>] [--state-dir <dir>] [--interval-ms 15000]
//                          [--ack-retry-ms 60000] [--json] [--auto-rearm|--no-auto-rearm]
//   node mailbox-watch.mjs ensure|status|pending|stop [相同身份参数]
//   node mailbox-watch.mjs wait [--after-sequence <n>] [--json] [相同身份参数]
//   node mailbox-watch.mjs ack --notification <id> [相同身份参数]
//   正常事件退出前默认创建继任 watcher；每代同时原子写持久通知 outbox。
//   Agent 将 wait 作为受跟踪后台任务，下一条通知落盘时输出并退出，实现后续唤醒。
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AGENT_ENV,
  WAKE_KIND_META,
  agentById,
  coordinatorHostViolation,
  coordinatorOf,
  currentHost,
  loadTeamworkConfig,
  isMainModule,
  machineForHost,
  mailboxScopeDir,
  readLocalIdentity,
  resolveWaitExpected,
  resolveWakeKind,
  treeAgentMap,
} from './lib/teamwork-config.mjs';
import { cleanupRecordsBestEffort, createDefaultRunner, executeManualWake, runWakeHook } from './lib/wake.mjs';
import { fetchAndSyncAsync, formatSyncResult } from './lib/transport.mjs';
import { collectChains } from './chain-status.mjs';
import { compareTaskVersions } from './lib/task-protocol.mjs';
import {
  buildMailboxSnapshot,
  consumeAcknowledgements,
  createDelivery,
  filterAcknowledgedPending,
  finalizeAcknowledgement,
  hasAcknowledgement,
  historicalAcknowledgement,
  mailboxScopeKey,
  readAcknowledgement,
  readDeliveryState,
  readNotificationAfter,
  readPendingStateSync,
  reconcileNotifications,
  removeNotificationsOf,
  sameMailboxScope,
  taskSchedulingSummary,
  writeAcknowledgement,
  writeDeliveryState,
} from './lib/mailbox-snapshot.mjs';

const DEFAULT_INTERVAL_MS = 15_000;

const toPosix = (value) => String(value ?? '').replace(/\\/g, '/');
const WATCH_SCRIPT_ABS_POSIX = toPosix(fileURLToPath(import.meta.url));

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

export async function scanMailboxOnce({
  mode, agent, mailboxRoot, stateDir, config, machine = undefined,
  ackRetryMs = 60_000, now = Date.now(),
}) {
  const scopeMachine = machine === undefined ? machineForHost(config) : machine;
  const statePath = statePathFor(stateDir, mode, agent);
  const scope = mailboxScopeKey({ mode, agent, machine: scopeMachine, mailboxRoot });
  let state;
  try {
    state = await readDeliveryState(statePath);
  } catch (error) {
    fail('WATCH_STATE_CORRUPT', `${statePath}: ${error.message}`);
  }
  if (state.scope && !sameMailboxScope(state.scope, scope)) {
    fail('WATCH_STATE_SCOPE_CONFLICT', `${statePath}: 状态属于另一信箱或身份；请显式备份后重建快照`);
  }
  let scan;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      scan = await buildMailboxSnapshot({
        mode, agent, mailboxRoot, config, machine: scopeMachine,
        previousSnapshot: state.notifiedSnapshot,
        legacySeen: state.legacySeen,
      });
      break;
    } catch (error) {
      if (error.code === 'WATCH_SNAPSHOT_RETRY' && attempt < 3) {
        await sleep(25 * (attempt + 1));
        continue;
      }
      fail('WATCH_MAILBOX_UNREADABLE', `${path.join(mailboxRoot, mode)}: ${error.message}`);
    }
  }
  const pendingBefore = state.pendingNotification?.id ?? null;
  state = await consumeAcknowledgements(statePath, state);
  // 扫描期对账 outbox：清理升级遗留与已不可投递的陈旧通知（保留当前 pending / 无需 ack 的通知）
  await reconcileNotifications(statePath, state);
  const ackConsumed = pendingBefore !== null && state.pendingNotification === null;
  const migrated = Boolean(state.legacySeen);
  scan.statePath = statePath;
  scan.scope = scope;
  const delivery = createDelivery({
    previousSnapshot: state.notifiedSnapshot,
    scan,
    state,
    mode,
    agent,
    machine: scopeMachine,
    now,
    ackRetryMs,
  });
  if (!delivery && (ackConsumed || migrated || state.orphanAcksIngested || (state.pendingAckCleanup?.length ?? 0) > 0)) {
    state.scope = scope;
    state.notifiedSnapshot = scan.retained;
    state.legacySeen = null;
    await writeDeliveryState(statePath, state);
    await finalizeAcknowledgement(state);
  }
  if (delivery) {
    const confirm = delivery.confirm;
    delivery.confirm = async (options) => {
      const result = await confirm(options);
      await finalizeAcknowledgement(state);
      return result;
    };
  }
  return delivery;
}

/** 事件展示排序：异常最前 → 取消 → 更新/返工 → 新增/追加 → 其余（notice_expired 最末）。 */
function mailboxEventDisplayPriority(event) {
  if (event.abnormal === true) return 0;
  if (event.action === 'cancel_requested' || event.lifecycle === 'cancel_requested') return 1;
  if (event.action === 'notice_expired') return 5;
  if (event.action.endsWith('_updated') || event.action.endsWith('_rework')) return 2;
  if (event.action.endsWith('_appended') || event.action.startsWith('new_')) return 3;
  return 4;
}

export function formatMailboxEvent(event) {
  const events = event.events ?? [];
  const freshEvents = event.isRetry ? events : (event.freshEvents ?? events);
  const added = freshEvents.filter((item) => item.action === `new_${event.mode}` || item.action === `${event.mode}_appended`).length;
  const updated = freshEvents.filter((item) => item.action === `${event.mode}_updated` || item.action === `${event.mode}_rework`).length;
  const cancelled = freshEvents.filter((item) => item.action === 'cancel_requested').length;
  const notices = freshEvents.filter((item) => item.action === 'notice_added').length;
  const expiredNotices = freshEvents.filter((item) => item.action === 'notice_expired').length;
  const actionable = Array.isArray(event.actionableTasks) ? event.actionableTasks : [];
  const lines = [
    `notification=${event.notificationId ?? 'legacy'} sequence=${event.sequence ?? 0} agent=${event.agent} mode=${event.mode} retry=${event.isRetry === true}`,
    `new_${event.mode}=${events.length === 0 ? event.fresh.length : added} total_${event.mode}=${event.total} updated_${event.mode}=${updated} cancelled=${cancelled} active_count=${event.currentAssignments?.length ?? event.total} actionable_tasks=${actionable.join(',') || '-'} notices=${notices} expired_notices=${expiredNotices}`,
  ];
  for (const problem of event.problems ?? []) lines.push(`warning=${problem.code}:${problem.detail}`);
  const ordered = [...events].sort((left, right) => mailboxEventDisplayPriority(left) - mailboxEventDisplayPriority(right)
    || String(left.chain ?? '').localeCompare(String(right.chain ?? ''))
    || String(left.name ?? '').localeCompare(String(right.name ?? '')));
  for (const item of ordered) {
    const fields = [
      `action=${item.action}`,
      `chain=${item.chain}`,
      `version=${item.version ?? 'unknown'}`,
      item.lifecycle ? `lifecycle=${item.lifecycle}` : null,
      item.previousVersion ? `supersedes=${item.previousVersion}` : null,
      item.baseline ? `baseline=${item.baseline}` : null,
      item.baselineRelation && item.baselineRelation !== 'unknown' ? `baseline_relation=${item.baselineRelation}` : null,
      item.disposition ? `disposition=${item.disposition}` : null,
      typeof item.schedulable === 'boolean' ? `schedulable=${item.schedulable}` : null,
      item.blockingTasks?.length ? `blocking_tasks=${item.blockingTasks.join(',')}` : null,
      Number.isInteger(item.blockingTasksTotal) ? `blocking_tasks_total=${item.blockingTasksTotal}` : null,
      item.changeReason ? `change=${item.changeReason}` : null,
      item.impact ? `impact=${item.impact}` : null,
      item.cancelReason ? `reason=${item.cancelReason}` : null,
      item.kind === 'notice' ? `notice_sequence=${item.sequence}` : null,
      item.kind === 'notice' ? `expired=${item.expired === true}` : null,
    ].filter(Boolean);
    lines.push(fields.join(' '));
    const tasknameField = `taskname=${item.taskname ?? item.chain ?? '-'}`;
    if (item.file) {
      lines.push(`${item.kind === 'notice' ? 'notice' : event.mode}_file=${item.file} ${tasknameField}`);
    } else {
      lines.push(tasknameField);
    }
    if (item.kind === 'notice') {
      lines.push(`notice_excerpt=${JSON.stringify(item.excerpt ?? '')}${item.truncated ? ' truncated=true' : ''}`);
    }
  }
  if (events.length === 0) {
    for (const entry of event.fresh) {
      lines.push(`fresh=${entry.action} taskname=${entry.taskname} ${event.mode}_file=${path.join(event.directory, entry.name)}`);
    }
  }
  if (typeof event.actionHint === 'string' && event.actionHint !== '') {
    lines.push(`action_hint=${event.actionHint}`);
  }
  const sequence = event.sequence ?? 0;
  lines.push(event.ackRequired === false
    ? `next: ack=none wait_after=${sequence}`
    : `next: ack=${event.notificationId} wait_after=${sequence}`);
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
function pullMailboxAsync(mainRoot, pullCommand) {
  const [command, ...args] = pullCommand;
  const controller = new AbortController();
  let cancelled = false;
  const promise = new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: mainRoot,
      windowsHide: true,
      signal: controller.signal,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    let timedOut = false;
    let forceTimer = null;
    let processError = null;
    const clearTimers = () => {
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      forceTimer = setTimeout(() => child.kill('SIGKILL'), 1000);
    }, 120_000);
    child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-10 * 1024 * 1024); });
    child.on('error', (error) => {
      processError = error;
      clearTimers();
      resolve({ status: cancelled ? 'cancelled' : 'failed', detail: error.message });
    });
    child.on('close', (code) => {
      clearTimers();
      if (code === 0) {
        resolve({ status: 'up-to-date' });
      } else if (code === null && cancelled) {
        resolve({ status: 'cancelled' });
      } else {
        resolve({
          status: 'failed',
          detail: timedOut ? 'pull-timeout' : processError?.message ?? (stderr.trim() || `exit=${code}`),
        });
      }
    });
  });
  promise.cancel = () => {
    cancelled = true;
    controller.abort();
  };
  return promise;
}

function writeOutput(text) {
  return new Promise((resolve, reject) => {
    process.stdout.write(`${text}\n`, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function stopPathFor(stateDir, mode, agent) {
  return path.join(stateDir, `${mode}-${agent}.stop`);
}

function handoverPathFor(stateDir, mode, agent) {
  return path.join(stateDir, `${mode}-${agent}.handover`);
}

/* ---------- wait 单活跃租约（短互斥临界区 + token fence；与 presence 分离） ----------
   所有「读租约→判定→写租约」与「核对令牌→写通知」都在同一个 wx 短互斥文件内完成，互斥本身不依赖年龄；
   互斥锁文件仅在持有者 pid 已死或不可解析（含非对象 JSON）超 30s 时按 quarantine 隔离回收。
   入区前复查无 .reclaim. 隔离残留且根锁 token 仍属自己（sleep 复核后），封堵回收者误移他人新锁窗口；
   --allow-concurrent-wait 完全不读写租约与互斥文件。 */
const WAIT_LEASE_STALE_MS = 15_000;
const WAIT_LEASE_SKEW_MS = 2_000;
const WAIT_LEASE_HEARTBEAT_MS = 2_000;
const LEASE_MUTEX_UNPARSED_STALE_MS = 30_000;

function waitLeasePathFor(stateDir, mode, agent) {
  return path.join(stateDir, `${mode}-${agent}.wait-lease.json`);
}

function leaseMutexPathFor(stateDir, mode, agent) {
  return path.join(stateDir, `${mode}-${agent}.wait-lease.mutex`);
}

async function readLeaseSnapshot(stateDir, mode, agent) {
  try {
    const raw = await fs.readFile(waitLeasePathFor(stateDir, mode, agent), 'utf8');
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? { status: 'ok', record: parsed } : { status: 'unreadable' };
    } catch {
      return { status: 'unreadable' };
    }
  } catch (error) {
    return { status: error.code === 'ENOENT' || error.code === 'ENOTDIR' ? 'missing' : 'unreadable' };
  }
}

function leaseRecordAlive(record, now = Date.now()) {
  if (!record || !Number.isInteger(record.pid) || record.pid <= 0 || typeof record.token !== 'string') return false;
  const updatedAt = Number(record.updatedAt);
  if (!Number.isFinite(updatedAt)) return false;
  const skew = updatedAt - now;
  return skew <= WAIT_LEASE_SKEW_MS && pidAlive(record.pid) && (now - updatedAt) <= WAIT_LEASE_STALE_MS;
}

function activeMutexMarkerPath(mutexFile, pid, token) {
  return `${mutexFile}.active.${pid}.${token}`;
}

function listLeaseMutexReclaims(mutexFile) {
  const prefix = `${path.basename(mutexFile)}.reclaim.`;
  try {
    return fsSync.readdirSync(path.dirname(mutexFile)).filter((name) => name.startsWith(prefix));
  } catch {
    return null; // readdir 失败返回 null：入区方按 fail-closed 拒绝进入
  }
}

function readLeaseMutexRootToken(mutexFile) {
  try {
    const parsed = JSON.parse(fsSync.readFileSync(mutexFile, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.token === 'string'
      ? parsed.token : null;
  } catch {
    return null;
  }
}

function hasActiveMutexMarker(mutexFile, pid, token) {
  return Boolean(Number.isInteger(pid) && pid > 0 && typeof token === 'string' && token.length > 0
    && fsSync.existsSync(activeMutexMarkerPath(mutexFile, pid, token)));
}

function sweepLeaseMutexReclaimsSync(mutexFile) {
  // 同步自恢复（无 await）：供释放自身根锁后/等待循环中直接调用。
  // 临界区活性的唯一判据是「.active.<pid>.<token> 标记存在且 pid 存活」——进程退出临界区即删标记，绝不靠 pid 存活猜活性（防僵尸锁复活）。
  const dir = path.dirname(mutexFile);
  const base = path.basename(mutexFile);
  try {
    for (const name of fsSync.readdirSync(dir)) {
      if (!name.startsWith(`${base}.active.`)) continue;
      const markerPid = Number(name.slice(`${base}.active.`.length).split('.')[0]);
      if (Number.isInteger(markerPid) && markerPid > 0 && !pidAlive(markerPid)) {
        try { fsSync.rmSync(path.join(dir, name), { force: true }); } catch { /* 下一趟重试 */ }
      }
    }
  } catch { /* 入区检查会再验 readdir，fail-closed */ }

  const names = listLeaseMutexReclaims(mutexFile);
  if (names === null) return false;
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const info = fsSync.statSync(file);
      const raw = fsSync.readFileSync(file, 'utf8');
      let record = null;
      try {
        const parsed = JSON.parse(raw);
        record = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
      } catch { /* 不可解析按非对象处理 */ }
      const pid = record && Number.isInteger(record.pid) && record.pid > 0 ? record.pid : null;
      const token = record && typeof record.token === 'string' && record.token.length > 0 ? record.token : null;
      const rootToken = readLeaseMutexRootToken(mutexFile);
      if (pid !== null && token !== null && pidAlive(pid) && hasActiveMutexMarker(mutexFile, pid, token)) {
        // 仍处临界区的活锁被误移入隔离：若根已是同一 token 的双副本只删隔离名；否则不覆盖 link 归还根位后删隔离名
        if (rootToken === token) {
          fsSync.rmSync(file, { force: true });
        } else {
          try {
            fsSync.linkSync(file, mutexFile);
            fsSync.rmSync(file, { force: true });
          } catch { /* 根被暂占则留待下一趟；残留期间无新进程能入临界区 */ }
        }
      } else if (pid !== null && !pidAlive(pid)) {
        fsSync.rmSync(file, { force: true }); // 原持有者已死：死锁载体直接清理
      } else if (pid !== null && token !== null) {
        // pid 仍活但 .active 标记已不存在：对应进程已离开该临界区（僵尸残留），安全清理；根若已是同 token 一并核后清
        fsSync.rmSync(file, { force: true });
        if (rootToken === token) {
          try { fsSync.unlinkSync(mutexFile); } catch { /* 已不存在 */ }
        }
      } else if (Date.now() - info.mtimeMs > LEASE_MUTEX_UNPARSED_STALE_MS) {
        fsSync.rmSync(file, { force: true }); // 不可解析/无合法 token 且隔离超 30s
      }
    } catch { /* 并发 ENOENT 等忽略，下一趟重读 */ }
  }
  const remaining = listLeaseMutexReclaims(mutexFile);
  return remaining !== null && remaining.length === 0;
}

async function reclaimStaleLeaseMutex(mutexFile, observedRaw, observedInfo) {
  const quarantine = `${mutexFile}.reclaim.${process.pid}.${randomUUID()}`;
  try {
    // rename 前零 await 同步复核：mtime/size 与逐字原文均未变，且按当前实际根锁内容查 .active 标记（不搬活临界区锁）
    const stNow = fsSync.statSync(mutexFile);
    if (stNow.mtimeMs !== observedInfo.mtimeMs || stNow.size !== observedInfo.size) return false;
    const rawNow = fsSync.readFileSync(mutexFile, 'utf8');
    if (rawNow !== observedRaw) return false;
    const cur = JSON.parse(rawNow);
    if (cur && typeof cur === 'object' && hasActiveMutexMarker(mutexFile, cur.pid, cur.token)) return false;
    fsSync.renameSync(mutexFile, quarantine);
  } catch {
    return false; // 已被他人释放或移动/内容已换
  }
  try {
    const rawMoved = fsSync.readFileSync(quarantine, 'utf8');
    if (rawMoved === observedRaw) {
      fsSync.rmSync(quarantine, { force: true });
      return true;
    }
  } catch { /* 落入统一自恢复 */ }
  sweepLeaseMutexReclaimsSync(mutexFile);
  return false;
}

function releaseOwnedLeaseMutexSync(mutexFile, mutexToken, activeMarker) {
  // .active 标记仍在期间回收器与 sweep 都不会动根锁；同步 read+unlink 无 await 窗口，根删后再删标记（杜绝僵尸锁）
  try {
    const parsed = JSON.parse(fsSync.readFileSync(mutexFile, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.token === mutexToken) {
      fsSync.unlinkSync(mutexFile);
    }
  } catch { /* 已不存在则不处理 */ } finally {
    try { fsSync.rmSync(activeMarker, { force: true }); } catch { /* 尽力清理 */ }
  }
}

async function withLeaseMutex(stateDir, mode, agent, fn) {
  await fs.mkdir(stateDir, { recursive: true });
  const mutexFile = leaseMutexPathFor(stateDir, mode, agent);
  const mutexToken = randomUUID();
  const activeMarker = activeMutexMarkerPath(mutexFile, process.pid, mutexToken);
  const deadline = Date.now() + 10_000;
  for (;;) {
    let handle = null;
    try {
      handle = await fs.open(mutexFile, 'wx');
      await handle.writeFile(JSON.stringify({ pid: process.pid, token: mutexToken, at: Date.now() }));
      await handle.close();
      handle = null;
      fsSync.writeFileSync(activeMarker, JSON.stringify({ pid: process.pid, token: mutexToken }), 'utf8');
      // 入区前复核：sleep 后目录无 .reclaim. 残留（readdir 失败视为未闭合）且根锁 token 仍属自己；
      // 不满足则先释放自己的根锁与 .active 标记（此时根不再被自己占用），再同步 sweep 归还/清理孤儿后退避重试。
      await sleep(30);
      const beforeLeftovers = listLeaseMutexReclaims(mutexFile);
      if (beforeLeftovers === null || beforeLeftovers.length > 0 || readLeaseMutexRootToken(mutexFile) !== mutexToken) {
        releaseOwnedLeaseMutexSync(mutexFile, mutexToken, activeMarker);
        sweepLeaseMutexReclaimsSync(mutexFile);
        if (Date.now() >= deadline) {
          fail('WATCH_LEASE_MUTEX_TIMEOUT', `wait 租约互斥临界区隔离窗口未闭合（${mutexFile}）——保守拒绝入区`);
        }
        await sleep(25);
        continue;
      }
      const afterLeftovers = listLeaseMutexReclaims(mutexFile);
      if (afterLeftovers !== null && afterLeftovers.length === 0 && readLeaseMutexRootToken(mutexFile) === mutexToken) {
        break;
      }
      releaseOwnedLeaseMutexSync(mutexFile, mutexToken, activeMarker);
      sweepLeaseMutexReclaimsSync(mutexFile);
      if (Date.now() >= deadline) {
        fail('WATCH_LEASE_MUTEX_TIMEOUT', `wait 租约互斥临界区隔离窗口未闭合（${mutexFile}）——保守拒绝入区`);
      }
      await sleep(25);
    } catch (error) {
      if (handle) await handle.close().catch(() => {});
      if (error.code !== 'EEXIST') {
        releaseOwnedLeaseMutexSync(mutexFile, mutexToken, activeMarker);
        throw error;
      }
      const info = await fs.stat(mutexFile).catch(() => null);
      if (!info) { await sleep(15); continue; } // 锁刚被释放
      let rawText = null;
      let record = null;
      try {
        rawText = await fs.readFile(mutexFile, 'utf8');
        const parsed = JSON.parse(rawText);
        record = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
      } catch { /* 创建后写入中途的极短空窗或非合法 JSON */ }
      const holderDead = Boolean(record && Number.isInteger(record.pid) && record.pid > 0 && !pidAlive(record.pid));
      // 年龄绝不参与活进程锁判定：仅当 pid 确证死亡，或锁文件不可解析/非对象且超 30s 才回收
      const unparsedAbandoned = !record && (Date.now() - info.mtimeMs > LEASE_MUTEX_UNPARSED_STALE_MS);
      if (holderDead || unparsedAbandoned) {
        const reclaimed = await reclaimStaleLeaseMutex(mutexFile, rawText, info);
        if (reclaimed) continue;
      }
      sweepLeaseMutexReclaimsSync(mutexFile);
      if (Date.now() >= deadline) {
        fail('WATCH_LEASE_MUTEX_TIMEOUT', `wait 租约互斥临界区等待超时（${mutexFile}）——持有者 pid 仍存活或持续占用，拒绝在未互斥状态下读写租约或投递`);
      }
      await sleep(20 + Math.floor(Math.random() * 20));
    }
  }
  try {
    return await fn();
  } finally {
    releaseOwnedLeaseMutexSync(mutexFile, mutexToken, activeMarker);
  }
}

async function writeLeaseInMutex(stateDir, record) {
  const file = waitLeasePathFor(stateDir, record.mode, record.agent);
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await fs.mkdir(stateDir, { recursive: true });
  try {
    await fs.writeFile(tmp, `${JSON.stringify(record)}\n`, 'utf8');
    await renameWithRetry(tmp, file, 5);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

function releaseWaitLeaseSync(stateDir, mode, agent, token) {
  if (!token) return;
  const mutexFile = leaseMutexPathFor(stateDir, mode, agent);
  const mutexToken = randomUUID();
  let fd;
  try {
    fd = fsSync.openSync(mutexFile, 'wx'); // 退出钩子绝不自旋等待；抢不到就留给死 pid 回收
  } catch {
    return;
  }
  try {
    fsSync.writeFileSync(fd, JSON.stringify({ pid: process.pid, token: mutexToken, at: Date.now() }));
    fsSync.closeSync(fd);
    fd = undefined;
    const leaseFile = waitLeasePathFor(stateDir, mode, agent);
    const parsed = JSON.parse(fsSync.readFileSync(leaseFile, 'utf8'));
    if (parsed?.token === token && parsed?.pid === process.pid) fsSync.rmSync(leaseFile, { force: true });
  } catch {
    // 租约不存在或已属于新持有者：不动
  } finally {
    if (fd !== undefined) { try { fsSync.closeSync(fd); } catch {} }
    try {
      const m = JSON.parse(fsSync.readFileSync(mutexFile, 'utf8'));
      if (m?.token === mutexToken) fsSync.rmSync(mutexFile, { force: true });
    } catch {}
  }
}

async function readWaitLeaseView(stateDir, mode, agent) {
  const snap = await readLeaseSnapshot(stateDir, mode, agent);
  if (snap.status === 'missing') return null;
  if (snap.status !== 'ok') return { alive: false, corrupt: true };
  const record = snap.record;
  const updatedAt = Number(record?.updatedAt);
  const now = Date.now();
  if (!Number.isFinite(updatedAt) || !Number.isInteger(record?.pid) || record.pid <= 0) {
    return { alive: false, corrupt: true };
  }
  return {
    pid: record.pid,
    afterSequence: Number.isInteger(record.afterSequence) ? record.afterSequence : null,
    startedAt: Number.isFinite(record.startedAt) ? record.startedAt : null,
    ageMs: Math.max(0, now - updatedAt),
    alive: leaseRecordAlive(record, now),
  };
}

async function acquireWaitLease(stateDir, mode, agent, afterSequence, takeover) {
  return withLeaseMutex(stateDir, mode, agent, async () => {
    const snap = await readLeaseSnapshot(stateDir, mode, agent);
    const existing = snap.status === 'ok' ? snap.record : null;
    if (leaseRecordAlive(existing) && !takeover) {
      fail('WATCH_CONCURRENT_WAIT_ACTIVE', JSON.stringify({
        message: '同一身份已存在存活 wait 租约；默认禁止并发消费，确认接管请显式加 --takeover-wait，仅观测共存请加 --allow-concurrent-wait',
        existingPid: existing.pid,
        afterSequence: Number.isInteger(existing.afterSequence) ? existing.afterSequence : null,
        startedAt: existing.startedAt ?? null,
      }));
    }
    const token = randomUUID();
    await writeLeaseInMutex(stateDir, {
      pid: process.pid, token, mode, agent, afterSequence,
      startedAt: Date.now(), updatedAt: Date.now(),
    });
    return token;
  });
}

async function touchLeaseHeartbeat(stateDir, mode, agent, token, afterSequence, startedAt) {
  try {
    await withLeaseMutex(stateDir, mode, agent, async () => {
      const snap = await readLeaseSnapshot(stateDir, mode, agent);
      if (snap.status !== 'ok' || snap.record.token !== token || snap.record.pid !== process.pid) return;
      await writeLeaseInMutex(stateDir, {
        pid: process.pid, token, mode, agent, afterSequence,
        startedAt, updatedAt: Date.now(),
      });
    });
  } catch { /* 心跳失败下一拍重试，绝不因单次瞬态 IO 把健康 wait 打挂 */ }
}

async function stillOwnsLease(stateDir, mode, agent, token) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const snap = await readLeaseSnapshot(stateDir, mode, agent);
    if (snap.status === 'missing') return false;
    if (snap.status === 'ok') return snap.record.token === token && snap.record.pid === process.pid;
    await sleep(25); // 瞬态读失败重试，绝不把一次 EBUSY/半写当成被接管
  }
  return true; // 仍不可读：本次先不误退；真正接管由下一次读或输出前互斥核验拦下
}

async function deliverWithLease(stateDir, mode, agent, token, output) {
  if (!token) {
    await writeOutput(output);
    return true;
  }
  // 与 takeover/acquire 同一互斥临界区内完成「验 token → 写 stdout」：接管完成后旧 waiter 绝无可能再写通知。
  return withLeaseMutex(stateDir, mode, agent, async () => {
    let snap = await readLeaseSnapshot(stateDir, mode, agent);
    for (let attempt = 0; attempt < 3 && snap.status === 'unreadable'; attempt += 1) {
      await sleep(25);
      snap = await readLeaseSnapshot(stateDir, mode, agent);
    }
    if (snap.status === 'unreadable') {
      fail('WATCH_LEASE_READ_TRANSIENT', '输出前租约持续不可读——拒绝把瞬态 IO 误判为 superseded 退出，请重试 wait（未消费通知仍保留在 outbox）');
    }
    if (snap.status !== 'ok' || snap.record.token !== token || snap.record.pid !== process.pid) return false;
    await writeOutput(output);
    return true;
  });
}

/* ---------- wait presence（旁路观测，不参与锁仲裁） ----------
   wait 进程落一份轻量标记，供 status 一眼看出「本机有没有 wait 在跑」。
   只证明本机存在该进程，**无法证明它挂在哪个宿主会话下**；正常情况下 alive=false 或空列表
   说明没在跑或已退出未重挂，但时钟回拨、pid 复用、机器休眠与并发读写都可能造成短暂误判。 */
const PRESENCE_HEARTBEAT_MS = 5000;
const PRESENCE_STALE_MS = 15000;
const PRESENCE_CLOCK_SKEW_MS = 2000;
// 严格文件名：<mode>-<agent>.wait-presence.<pid>.json，且文件名 pid 必须与内容 pid 一致。
// v0.2.3 的单文件 <mode>-<agent>.wait-presence.json 不再被读取（旧 wait 进程退出时自行清理），
// 否则升级遗留条目会永久混进 status，让「空列表 = 没在跑」失效。
const PRESENCE_NAME = /^(.+)\.wait-presence\.(\d+)\.json$/;

// 按 pid 分文件：同一身份挂两条 wait 时互不覆盖，退出时也只清自己那一份
function presencePathFor(stateDir, mode, agent, pid) {
  return path.join(stateDir, `${mode}-${agent}.wait-presence.${pid}.json`);
}

function legacyPresencePathFor(stateDir, mode, agent) {
  return path.join(stateDir, `${mode}-${agent}.wait-presence.json`);
}

async function writePresence(stateDir, mode, agent, afterSequence, startedAt) {
  const file = presencePathFor(stateDir, mode, agent, process.pid);
  const tmp = `${file}.tmp`;
  const payload = { pid: process.pid, agent, mode, startedAt, afterSequence, updatedAt: Date.now() };
  try {
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(tmp, JSON.stringify(payload), 'utf8');
    await fs.rename(tmp, file);
  } catch {
    // 观测旁路：写不进去也不能影响 wait 本身；顺手清掉可能残留的临时文件
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}

function clearPresenceSync(stateDir, mode, agent) {
  try {
    fsSync.rmSync(presencePathFor(stateDir, mode, agent, process.pid), { force: true });
  } catch {
    // 尽力而为
  }
}

/**
 * wait 启动时顺手清理陈旧标记（观测旁路，全部尽力而为，绝不影响 wait 本身）：
 *   - pid 已死的 per-pid 文件（进程被杀/异常退出留下的），本 stateDir 内所有身份；
 *   - 同身份的 v0.2.3 单文件：内容可解析且 pid 仍存活（旧 wait 还在跑）时保留，否则清掉。
 * status 保持纯只读，不做清理。
 */
async function pruneStalePresences(stateDir, mode, agent) {
  let names = [];
  try {
    names = await fs.readdir(stateDir);
  } catch {
    return;
  }
  const legacyName = path.basename(legacyPresencePathFor(stateDir, mode, agent));
  for (const name of names) {
    const match = PRESENCE_NAME.exec(name);
    if (match) {
      const pid = Number(match[2]);
      if (pid === process.pid || pidAlive(pid)) continue;
      await fs.rm(path.join(stateDir, name), { force: true }).catch(() => {});
      continue;
    }
    if (name !== legacyName) continue;
    let keep = false;
    try {
      const parsed = JSON.parse(await fs.readFile(path.join(stateDir, name), 'utf8'));
      const pid = Number(parsed?.pid);
      keep = Number.isInteger(pid) && pid > 0 && pid !== process.pid && pidAlive(pid);
    } catch {
      keep = false;
    }
    if (!keep) await fs.rm(path.join(stateDir, name), { force: true }).catch(() => {});
  }
}

async function readWaitPresences(stateDir) {
  let names = [];
  try {
    names = await fs.readdir(stateDir);
  } catch {
    return [];
  }
  const out = [];
  const now = Date.now();
  for (const name of names) {
    const match = PRESENCE_NAME.exec(name);
    if (!match) continue;
    let parsed;
    try {
      parsed = JSON.parse(await fs.readFile(path.join(stateDir, name), 'utf8'));
    } catch {
      continue; // 半写 / 损坏：按瞬时读失败容错，不让 status 崩
    }
    const pid = Number(parsed?.pid);
    const updatedAt = Number(parsed?.updatedAt);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(updatedAt)) continue;
    const mode = typeof parsed?.mode === 'string' ? parsed.mode : null;
    const agent = typeof parsed?.agent === 'string' ? parsed.agent : null;
    // 文件名与内容必须自洽：pid 一致、<mode>-<agent> 前缀一致，否则视为改名/伪造文件跳过
    if (!mode || !agent || pid !== Number(match[2]) || match[1] !== `${mode}-${agent}`) continue;
    const afterSequence = Number(parsed?.afterSequence);
    const startedAt = Number(parsed?.startedAt);
    const skew = updatedAt - now;
    const ageMs = Math.max(0, -skew);
    out.push({
      mode,
      agent,
      pid,
      afterSequence: Number.isFinite(afterSequence) ? afterSequence : null,
      startedAt: Number.isFinite(startedAt) ? startedAt : null,
      ageMs,
      // updatedAt 明显超前视为时钟异常：不能据此判活（pid 复用 + 时钟回拨会让 alive 长期误真）
      alive: skew <= PRESENCE_CLOCK_SKEW_MS && pidAlive(pid) && ageMs <= PRESENCE_STALE_MS,
    });
  }
  return out;
}

/* ---------- ensure 防呆提示 ----------
   ensure 只保证常驻 worker 在跑，不会唤醒会话；这里把「还差一条受跟踪 wait」写在返回里，
   避免把 status=started/already_running 误读成「布防已完成」。 */
const ENSURE_TAIL = '每次 ack 后必须以你刚 ack 的那一批的序号（ack 返回的 nextAfterSequence）重挂 wait（不要按当前最大序号去猜），'
  + '交报告结束回合前确认该 wait 仍在运行。';

/** 纯函数：按「当前是否有未确认批次」给出下一步提示。有 pending 时直接写出该批次序号。 */
export function ensureNextHint(sequence, pendingId, pendingSequence = null) {
  if (pendingId) {
    // 有未确认批次：直接按当前序号起 wait 会跳过它（wait 只读大于游标的通知），必须先 ack 再以该批次序号重挂
    const cursor = Number.isInteger(pendingSequence) ? String(pendingSequence) : '<该批次序号>';
    return `ensure 仅启动常驻 worker，不会直接唤醒会话。当前有未确认批次 ${pendingId}`
      + `${Number.isInteger(pendingSequence) ? `（序号 ${pendingSequence}）` : ''}：`
      + `先读取任务并执行 ack --notification ${pendingId}，再以该批次的序号重挂受跟踪的 `
      + `wait --after-sequence ${cursor}（游离 node 进程不会唤醒会话）；${ENSURE_TAIL}`;
  }
  return `ensure 仅启动常驻 worker，不会直接唤醒会话。请确认当前会话已通过宿主后台任务工具启动受跟踪的 `
    + `wait --after-sequence <你最后已处理的序号>（本次返回的 sequence=${sequence} 是读取时的最大序号，`
    + `只有 pending 为空且你已处理到该序号时才能直接用；游离 node 进程不会唤醒会话）；${ENSURE_TAIL}`;
}

/** 纯函数：push / manual 模式的下一步提示——不挂 wait，改为外部推送/手动轮询闭环。 */
export function ensurePassiveHint(sequence, pendingId, pendingSequence = null) {
  const passiveTail = '本身份 wake 模式不挂 wait（push 模式后续等外部队列推送唤醒；'
    + 'manual 模式请手动执行 pending 轮询；运行 mailbox-watch.mjs wait 会被拒并返回 WATCH_WAIT_NOT_EXPECTED）。';
  if (pendingId) {
    return `ensure 仅启动常驻 worker，不会直接唤醒会话。当前有未确认批次 ${pendingId}`
      + `${Number.isInteger(pendingSequence) ? `（序号 ${pendingSequence}）` : ''}：`
      + `先执行 pending 读取本批任务并保存计划，再执行 ack --notification ${pendingId}。${passiveTail}`;
  }
  return `ensure 仅启动常驻 worker，不会直接唤醒会话。当前无未确认批次（本次返回的 sequence=${sequence} 是读取时的最大序号）。${passiveTail}`;
}

/**
 * ensure 成功返回的观测字段：输出前重读一次状态。
 * 交接窗口与找锁轮询期间 worker 可能已投递新批次或消费 ack，开头快照会过时；
 * 重读失败（瞬时损坏/竞争）退回开头快照，绝不让一次观测读把已经布好防的 ensure 拖成失败。
 */
export async function ensureReport(statePath, baselineState, delivered = null, waitExpected = true) {
  let state = baselineState;
  let fresh = true;
  try {
    state = await readDeliveryState(statePath);
  } catch {
    fresh = false;
    state = baselineState;
  }
  try {
    state = await filterAcknowledgedPending(statePath, state);
  } catch { /* ack 观测异常时保留原始快照，ensure 不因旁路观测失败 */ }
  let sequence = state.sequence ?? 0;
  let pending = state.pendingNotification ?? null;
  if (!fresh && delivered) {
    // 重读失败时至少不低于已投递事件自身的序号与批次
    if (Number.isInteger(delivered.sequence) && delivered.sequence > sequence) sequence = delivered.sequence;
    if (!pending && delivered.notificationId) {
      pending = { id: delivered.notificationId, sequence: Number.isInteger(delivered.sequence) ? delivered.sequence : null };
    }
  }
  const pendingId = pending?.id ?? null;
  const pendingSequence = Number.isInteger(pending?.sequence) ? pending.sequence : null;
  const result = {
    sequence,
    pendingNotificationId: pendingId,
    pendingSequence,
    next: ensureNextHint(sequence, pendingId, pendingSequence),
  };
  if (!waitExpected) result.next = ensurePassiveHint(sequence, pendingId, pendingSequence);
  result.nextAction = waitExpected
    ? {
      action: 'rearm_wait',
      afterSequence: pendingId && Number.isInteger(pendingSequence) ? pendingSequence : null,
    }
    : { action: 'passive_poll' };
  return result;
}


/** 换代交接标记的新鲜期：标记在场且未过期 = 换代进行中，ensure/wait 等满这段窗口再决定是否拉起。 */
const HANDOVER_FRESH_MS = 5000;

/** 换代等待超时（阶段 1/2 必须 = HANDOVER_FRESH_MS：旧读者只认 `at` 且只等 5s）。 */
export const HANDOVER_TIMEOUT_MS = HANDOVER_FRESH_MS;

/** Windows 上 rename 覆盖可能因目标被占用（杀毒 / 索引 / 并发读者）瞬态失败：短退避重试。 */
async function renameWithRetry(from, to, attempts = 5) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      if (attempt >= attempts || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      await sleep(20 * attempt);
    }
  }
}

/**
 * 写换代交接标记（v2 格式，原子替换）——转移 #1：worker 换代前写 `handing-over`。
 * 全程 best-effort：写失败不阻断换代；阶段 2 起写失败发 `WATCH_HANDOVER_WRITE_FAILED`（stderr、去重）。
 */
export async function writeHandoverMarker(stateDir, mode, agent) {
  const file = handoverPathFor(stateDir, mode, agent);
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(tmp, `${JSON.stringify({
      v: 2, state: 'handing-over', at: Date.now(), pid: process.pid, reason: null, failedAt: null,
    })}\n`, 'utf8');
    await renameWithRetry(tmp, file);
  } catch (error) {
    // 标记只是提示：写不进去不阻断换代（退回锁文件/状态文件迹象 + 约 1s 轮询），但必须可观测
    warnOnce('WATCH_HANDOVER_WRITE_FAILED', String(error?.message ?? error));
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}

const HANDOVER_NONE = { kind: 'none', at: null, pid: null, reason: null, failedAt: null, ageMs: null };
const HANDOVER_CORRUPT = { kind: 'corrupt', at: null, pid: null, reason: null, failedAt: null, ageMs: null };

/**
 * 读换代标记并归一化——`status` 与决策路径（`awaitSuccessor` / `wait` 运行期）共用。
 * 返回 `{ kind: 'none' | 'legacy' | 'handing-over' | 'failed' | 'corrupt', at, pid, reason, failedAt, ageMs }`。
 * 半写重试：解析失败时短重试（旧写者用非原子 writeFile，可能读到半截 JSON）；ENOENT 不重试；
 * 读取错误（如标记路径被建成目录）按 `corrupt` 处理，绝不抛（status 不得崩溃）。
 * 本身不写 stderr、不发告警（警告由决策层按 §3.4 发）。
 */
export async function readHandoverState(stateDir, mode, agent) {
  const file = handoverPathFor(stateDir, mode, agent);
  let parsed;
  let parsedOk = false;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    let raw;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return { ...HANDOVER_NONE };
      // 路径异常（如被建成目录）/ 无权限：标记不可用，status 不得因此崩溃（fail-soft）
      return { ...HANDOVER_CORRUPT };
    }
    try {
      parsed = JSON.parse(raw);
      parsedOk = true;
      break;
    } catch {
      if (attempt < 3) await sleep(25 * attempt);
    }
  }
  if (!parsedOk || parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ...HANDOVER_CORRUPT };
  }
  const at = parsed.at;
  if (!Number.isInteger(at) || at > Date.now() + 2000) return { ...HANDOVER_CORRUPT };
  const positiveInt = (value) => (Number.isInteger(value) && value > 0 ? value : null);
  const base = {
    at,
    pid: positiveInt(parsed.pid),
    reason: typeof parsed.reason === 'string' ? parsed.reason : null,
    failedAt: Number.isInteger(parsed.failedAt) ? parsed.failedAt : null,
    ageMs: Math.max(0, Date.now() - at),
  };
  // 旧格式（无 v）：只认 at，归一化为 legacy；state / reason / failedAt 一律忽略（只保留 pid）
  if (parsed.v === undefined) return { kind: 'legacy', ...base, reason: null, failedAt: null };
  if (parsed.v !== 2) return { ...HANDOVER_CORRUPT };
  if (parsed.state === 'handing-over' || parsed.state === 'failed') return { kind: parsed.state, ...base };
  return { ...HANDOVER_CORRUPT };
}

async function stopRequested(stateDir, mode, agent) {
  try {
    await fs.access(stopPathFor(stateDir, mode, agent));
    return true;
  } catch {
    return false;
  }
}

async function sleepUnlessStopped(ms, stateDir, mode, agent) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await stopRequested(stateDir, mode, agent)) return false;
    await sleep(Math.min(250, Math.max(1, deadline - Date.now())));
  }
  return true;
}

function spawnWatcher(args, forceAuto = null) {
  const clean = args.filter((item) => item !== '--auto-rearm' && item !== '--no-auto-rearm');
  const auto = forceAuto ?? (args.includes('--auto-rearm')
    ? true
    : !args.includes('--no-auto-rearm') && process.env.TEAMWORK_WATCH_NO_REARM !== '1');
  const child = spawn(process.execPath, [
    fileURLToPath(import.meta.url), ...clean, auto ? '--auto-rearm' : '--no-auto-rearm',
  ], {
    cwd: process.cwd(),
    env: { ...process.env, TEAMWORK_WATCH_SUCCESSOR: '1', TEAMWORK_WATCH_NO_REARM: auto ? '0' : '1' },
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.on('error', () => {});
  child.unref();
  return child;
}

async function acquireForWorker(stateDir, mode, agent) {
  if (process.env.TEAMWORK_WATCH_SUCCESSOR !== '1') return acquireWatchLock(stateDir, mode, agent);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      return acquireWatchLock(stateDir, mode, agent);
    } catch (error) {
      if (error.code !== 'WATCH_ALREADY_RUNNING' || attempt === 49) throw error;
      await sleep(100);
    }
  }
  throw new Error('unreachable');
}

function readWorkerLock(stateDir, mode, agent) {
  const file = lockPathFor(stateDir, mode, agent);
  try {
    const record = JSON.parse(fsSync.readFileSync(file, 'utf8'));
    validateLockRecord(record, file);
    return { file, record, running: pidAlive(record.pid) };
  } catch (error) {
    if (error.code === 'ENOENT') return { file, record: null, running: false };
    throw error;
  }
}

/** 锁文件可能处于半写瞬间（open/write 间隙）：瞬态重试 3 次，稳定损坏才 fail-closed。 */
async function readWorkerLockWithRetry(stateDir, mode, agent) {
  let failures = 0;
  for (;;) {
    try {
      return readWorkerLock(stateDir, mode, agent);
    } catch (error) {
      failures += 1;
      if (failures >= 3) fail('WATCH_LOCK_CORRUPT', error.message);
      await sleep(50);
    }
  }
}

/**
 * 换代空窗：旧 worker 释放锁后、继任者落锁前会有约 0.2–1s 无锁窗口。
 * 阶段 2 起由 `awaitSuccessor` 按标记 `state` 决策（见设计稿 §3.1）；旧的「迹象推断 + 固定轮询」
 * 实现（waitForSuccessor）已移除。
 */

/* ---------- 换代决策（阶段 2：纯函数 + 警告） ---------- */

const emittedWarnings = new Set();

/** 换代相关警告：一律 stderr、进程内按 (code, detail) 去重（摘要变化可再打）。 */
function warnOnce(code, detail) {
  const key = `${code}|${detail}`;
  if (emittedWarnings.has(key)) return;
  emittedWarnings.add(key);
  console.error(`watch_warning=${code}:${detail}`);
}

function emitWarnings(warnings) {
  for (const item of warnings ?? []) warnOnce(item.code, item.detail);
}

/** 把 readWorkerLockWithRetry 的结果映射成决策入参（损坏由调用方 fail-closed，不进纯函数）。 */
function lockView(lock) {
  if (!lock || lock.record === null || lock.record === undefined) return { kind: 'none', pid: null };
  return { kind: lock.running ? 'running' : 'stale', pid: lock.record.pid ?? null };
}

/**
 * 启动路径决策（设计稿 §3.1）。纯函数：入参由调用方采集，输出动作与警告，不做 IO。
 * 优先级：stop > 锁 running > 锁损坏（fail-closed）> 标记 state > 冷启动迹象。
 * 返回 `{ action, code?, warnings, writeMarker, waitMs, deadline, branch }`；
 * `action` ∈ already_running / wait / takeover / fail / exit / noop；
 * `branch` ∈ 4a（v2 handing-over）/ 4b（legacy 新鲜）/ 7（现有迹象）；`deadline` 供调用方固定分支。
 */
export function decideHandoverStart({
  caller = 'ensure', stopRequested = false, stateExists = false,
  lock = { kind: 'none', pid: null }, marker = { kind: 'none', at: null },
  now = Date.now(), timeoutMs = HANDOVER_TIMEOUT_MS,
} = {}) {
  const base = {
    action: 'noop', code: undefined, warnings: [], writeMarker: null,
    waitMs: null, deadline: null, branch: null,
  };
  if (stopRequested) return { ...base, action: 'exit' };
  // 优先级：锁 running > 锁损坏（fail-closed）> 标记 state > 冷启动迹象。
  // 两个锁分支互斥（corrupt 视图不会带 running），顺序仅为与设计稿 §3.1 的表述一致。
  if (lock.kind === 'running') return { ...base, action: 'already_running' };
  if (lock.kind === 'corrupt') return { ...base, action: 'fail', code: 'WATCH_LOCK_CORRUPT' };
  const legacyFresh = marker.kind === 'legacy' && Number.isInteger(marker.at) && now - marker.at < timeoutMs;
  if (marker.kind === 'handing-over' || legacyFresh) {
    // 4a 不看新鲜度（过期由 deadline 落入过去触发超时）；4b 只在新鲜期内进入等待
    const deadline = Math.min(marker.at + timeoutMs, now + timeoutMs);
    return {
      ...base, action: 'wait', branch: marker.kind === 'handing-over' ? '4a' : '4b',
      deadline, waitMs: Math.max(0, deadline - now),
    };
  }
  if (marker.kind === 'failed') return { ...base, action: 'takeover' };
  const warnings = [];
  if (lock.kind === 'stale' && (marker.kind === 'none' || marker.kind === 'corrupt')) {
    warnings.push({ code: 'WATCH_WORKER_VANISHED', detail: `worker 已退出且无换代标记 pid=${lock.pid ?? 'null'}` });
    if (marker.kind === 'corrupt') warnings.push({ code: 'WATCH_HANDOVER_CORRUPT', detail: '交接标记不可用' });
    return { ...base, action: 'takeover', warnings };
  }
  // 7a（legacy 过期）/ 7b（corrupt）/ 7c（无标记）：现有迹象逻辑——状态文件存在则约 1s 轮询
  if (marker.kind === 'corrupt') warnings.push({ code: 'WATCH_HANDOVER_CORRUPT', detail: '交接标记不可用' });
  if (stateExists) return { ...base, action: 'wait', branch: '7', deadline: now + 1000, waitMs: 1000, warnings };
  return { ...base, action: 'takeover', warnings };
}

/**
 * `wait` 运行期决策（设计稿 §3.2）。纯函数。
 * `extension` 由调用方在首次命中顺延时写入、失效时清空；顺延上界是**入口算出的 deadline**（不随 now 重算）。
 * `action` ∈ running / extend / hold / reset / exit / fail / noop。
 */
export function decideWaitRuntime({
  lock = { kind: 'none', pid: null }, marker = { kind: 'none', at: null },
  now = Date.now(), timeoutMs = HANDOVER_TIMEOUT_MS,
  wait = { sawRunning: false, missingSince: null, startedAt: now, extension: null },
} = {}) {
  const base = { action: 'noop', code: undefined, warnings: [], writeMarker: null, extension: undefined };
  if (lock.kind === 'corrupt') return { ...base, action: 'fail', code: 'WATCH_LOCK_CORRUPT' };
  if (lock.kind === 'running') return { ...base, action: 'running' };
  const deadReason = 'watcher 已退出且未产生新通知；请检查状态与锁';
  if (!wait.sawRunning) {
    // 从未见过 running：沿用 5s 启动预算
    if (now - wait.startedAt > 5000) {
      return { ...base, action: 'exit', code: 'WATCH_WORKER_DEAD', reason: 'watcher 未能完成启动；请检查状态与锁' };
    }
    return base;
  }
  const extension = wait.extension ?? null;
  if (extension !== null) {
    // 顺延进行中：只有「标记被删 / 变 failed / 变 corrupt / at 变化」才失效；
    // 同一枚 legacy 自然越过新鲜期不算变更，继续按入口 deadline 到期
    const markerChanged = marker.kind === 'none' || marker.kind === 'corrupt' || marker.kind === 'failed'
      || (Number.isInteger(marker.at) && marker.at !== extension.at);
    if (markerChanged) return { ...base, action: 'reset' };
    if (now < extension.deadline) return { ...base, action: 'hold' };
    if (extension.kind === 'handing-over') {
      return {
        ...base, action: 'exit', code: 'WATCH_WORKER_DEAD', reason: deadReason, writeMarker: 'failed',
        warnings: [{ code: 'WATCH_HANDOVER_TIMEOUT', detail: `换代等待超过 ${timeoutMs}ms 仍未落锁` }],
      };
    }
    // legacy 到期：静默退出（保持 v0.2.6 行为，不写 failed、不告警）
    return { ...base, action: 'exit', code: 'WATCH_WORKER_DEAD', reason: deadReason };
  }
  // 无 extension：首次命中顺延？否则回到既有 2s 判据
  const legacyFresh = marker.kind === 'legacy' && Number.isInteger(marker.at) && now - marker.at < timeoutMs;
  if (marker.kind === 'handing-over' || legacyFresh) {
    const deadline = Math.min(marker.at + timeoutMs, now + timeoutMs);
    return {
      ...base, action: 'extend',
      extension: { kind: marker.kind === 'handing-over' ? 'handing-over' : 'legacy', at: marker.at, deadline },
    };
  }
  if (wait.missingSince !== null && now - wait.missingSince > 2000) {
    return { ...base, action: 'exit', code: 'WATCH_WORKER_DEAD', reason: deadReason };
  }
  return base;
}

/**
 * 写 `failed`（转移 #3）：写前查锁（不 running）+ 前态归一化为 handing-over（含 legacy）；
 * 前态不符即放弃（幂等，不告警）；写失败只发 `WATCH_HANDOVER_WRITE_FAILED`，不阻断接管。
 * `at` 沿用原值（换代开始锚点），`failedAt` 记判定时刻。
 */
export async function writeHandoverFailed(stateDir, mode, agent, hooks = {}) {
  const file = handoverPathFor(stateDir, mode, agent);
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const lock = await readWorkerLockWithRetry(stateDir, mode, agent);
    if (lock.running) return false;
    const current = await readHandoverState(stateDir, mode, agent);
    if (current.kind !== 'handing-over' && current.kind !== 'legacy') return false;
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(tmp, `${JSON.stringify({
      v: 2, state: 'failed', at: current.at, pid: current.pid,
      reason: 'handover-timeout', failedAt: Date.now(),
    })}\n`, 'utf8');
    hooks.beforeRename?.(); // 测试故障注入点（生产零传入 = 零行为差异）
    await renameWithRetry(tmp, file);
    return true;
  } catch (error) {
    warnOnce('WATCH_HANDOVER_WRITE_FAILED', String(error?.message ?? error));
    await fs.rm(tmp, { force: true }).catch(() => {});
    return false;
  }
}

/**
 * 启动路径的换代等待（阶段 2）：入口判定一次并固定分支到 deadline；
 * 等待循环只在「锁出现 / 标记变 failed / 标记被删·损坏·at 变化」时动作，同一枚 legacy 自然过期不算变更。
 */
async function awaitSuccessor(stateDir, mode, agent, statePath, caller) {
  const decide = async () => {
    const lock = await readWorkerLockWithRetry(stateDir, mode, agent);
    const marker = await readHandoverState(stateDir, mode, agent);
    const decision = decideHandoverStart({
      caller, stopRequested: false, stateExists: fsSync.existsSync(statePath),
      lock: lockView(lock), marker, now: Date.now(), timeoutMs: HANDOVER_TIMEOUT_MS,
    });
    return { lock, marker, decision };
  };
  let { lock, marker, decision } = await decide();
  emitWarnings(decision.warnings);
  if (decision.action === 'fail') fail(decision.code, '监控锁损坏（fail-closed），请人工核处');
  if (decision.action === 'already_running') return lock;
  if (decision.action === 'takeover') return { ...lock, running: false };
  let branch = decision.branch;
  let deadline = decision.deadline;
  // 轮询间隔固定 100ms（不消费 decision.waitMs：分支 7 的 waitMs=1000 是「最多等这么久」的上界）
  while (Date.now() < deadline) {
    await sleep(100);
    const current = await readWorkerLockWithRetry(stateDir, mode, agent);
    if (current.running) return current; // 锁出现 → 优先级 2
    const nowMarker = await readHandoverState(stateDir, mode, agent);
    if (nowMarker.kind === 'failed') return { ...current, running: false }; // 另一读者已判失败 → 提前接管
    // 「变更」必须相对**入口判定时的标记**：kind 变化或 at 变化才算；入口本来就是 none / corrupt 时
    // 保持不变不得反复重新判定（否则 deadline 会被无限推后）
    const changed = nowMarker.kind !== marker.kind
      || (Number.isInteger(nowMarker.at) && nowMarker.at !== marker.at);
    if (!changed) continue;
    ({ lock, marker, decision } = await decide());
    emitWarnings(decision.warnings);
    if (decision.action === 'fail') fail(decision.code, '监控锁损坏（fail-closed），请人工核处');
    if (decision.action === 'already_running') return lock;
    if (decision.action === 'takeover') return { ...lock, running: false };
    branch = decision.branch;
    deadline = decision.deadline;
  }
  if (branch === '4a') {
    // 转移 #3：写 failed（best-effort）+ 告警 → 接管（4b / 7 到期静默接管）。
    // 末次先读锁：若继任者恰好在此刻落锁（优先级 2），既不写 failed 也不发超时警告
    const finalLock = await readWorkerLockWithRetry(stateDir, mode, agent);
    if (!finalLock.running) {
      await writeHandoverFailed(stateDir, mode, agent);
      warnOnce('WATCH_HANDOVER_TIMEOUT', `换代等待超过 ${HANDOVER_TIMEOUT_MS}ms 仍未落锁`);
    }
    return finalLock;
  }
  // 末次读锁如实返回：若继任者恰好在最后窗口落锁，调用方应看到 already_running 而不是被强制接管
  return readWorkerLockWithRetry(stateDir, mode, agent);
}

/* ---------- pending --brief 紧凑三问视图（v0.7.0 阶段 B） ----------
   数据源与默认 pending 同为 pendingForRead（实时重算），三问顺序：异常 → 全部未 ack 待办/阻塞
   → 结构化下一步参数。do 始终列出全部未 ack 事件（绝不按 fresh 过滤）；fresh 只是变化标记。 */
const BRIEF_EVENT_EXTRA_KEYS = [
  'round', 'revision', 'lifecycle', 'previousVersion', 'previousFile', 'previousArchived',
  'supersedes', 'baseline', 'baselineRelation', 'disposition', 'changeReason', 'impact',
  'cancelReason', 'schedulable', 'blockingChains', 'blockingTasks', 'blockingTasksTotal',
  'abnormal', 'problem', 'taskname',
];

function briefSingleLine(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

function briefEventGroup(event) {
  if (event.action === 'cancel_requested' || event.lifecycle === 'cancel_requested') return 0;
  if (event.action.endsWith('_updated') || event.action.endsWith('_rework')) return 1;
  if (event.action.endsWith('_appended') || event.action.startsWith('new_')) return 2;
  return 3;
}

function briefAnomalySummaries(sortedEvents) {
  const out = [];
  for (const event of sortedEvents) {
    if (event.action === 'cancel_requested') continue;
    let summary = null;
    if (event.action === 'mailbox_problem' && event.problem && typeof event.problem === 'object') {
      summary = briefSingleLine(`${event.problem.code ?? 'MAILBOX_PROBLEM'}: ${event.problem.detail ?? ''}`);
    } else if (event.abnormal === true) {
      summary = briefSingleLine(`${event.action} ${event.chain ?? '-'} ${event.version ?? '-'}`);
    }
    if (summary && !out.includes(summary)) out.push(summary);
  }
  return out;
}

function briefNextFile(sortedEvents, pending, mode) {
  if (mode === 'task') {
    const target = Array.isArray(pending.actionableTasks) ? pending.actionableTasks[0] : null;
    if (typeof target !== 'string' || target === '') return '-';
    const matchEvent = sortedEvents.find((event) => event.name === target
      || (typeof event.file === 'string' && path.basename(event.file) === target));
    if (matchEvent?.file) return matchEvent.file;
    const assignments = Array.isArray(pending.currentAssignments) ? pending.currentAssignments : [];
    const matchAssignment = assignments.find((item) => item && (item.name === target
      || (typeof item.file === 'string' && path.basename(item.file) === target)));
    return matchAssignment?.file || '-';
  }
  const reportEvents = sortedEvents.filter((event) => event.kind === 'report'
    && event.chain !== '<mailbox>'
    && !String(event.action ?? '').startsWith('mailbox_problem')
    && typeof event.file === 'string' && event.file.length > 0);
  const liveReports = reportEvents.filter((event) => event.action !== 'cancel_requested'
    && !String(event.action).endsWith('_archived'));
  const preferred = liveReports[0]
    ?? reportEvents.find((event) => !String(event.action).endsWith('_archived'))
    ?? reportEvents[0];
  return preferred?.file || '-';
}

export function buildPendingBrief(pending, options = {}) {
  if (!pending || typeof pending !== 'object') return { status: 'empty' };
  const mode = pending.mode ?? options.mode ?? 'task';
  const events = Array.isArray(pending.events) ? pending.events : [];
  // 持久化 pendingNotification 只带 attempts（无 isRetry）；直接事件可带 isRetry，二者取其一
  const retry = Boolean(pending.isRetry ?? ((pending.attempts ?? 0) > 1));
  const sorted = [...events].sort((left, right) => briefEventGroup(left) - briefEventGroup(right)
    || String(left.chain ?? '').localeCompare(String(right.chain ?? ''))
    || String(left.name ?? '').localeCompare(String(right.name ?? '')));
  const blockedChains = [];
  for (const event of events) {
    if (!Array.isArray(event.blockingChains)) continue;
    for (const chain of event.blockingChains) {
      if (typeof chain === 'string' && !blockedChains.includes(chain)) blockedChains.push(chain);
    }
  }
  const active = Array.isArray(pending.currentAssignments) ? pending.currentAssignments.length : 0;
  const actionable = mode === 'task' && Array.isArray(pending.actionableTasks) ? [...pending.actionableTasks] : [];
  const next = { ack: pending.id ?? null };
  if (options.waitExpected !== false && Number.isInteger(pending.sequence)) next.wait_after = pending.sequence;
  next.file = briefNextFile(sorted, pending, mode);
  const doItems = sorted.map((event) => {
    const item = { action: event.action, kind: event.kind, chain: event.chain };
    if (event.version !== undefined) item.version = event.version;
    if (event.name !== undefined) item.name = event.name;
    if (event.file !== undefined) item.file = event.file;
    if (event.hash !== undefined) item.hash = event.hash;
    item.fresh = event.fresh !== false;
    for (const key of BRIEF_EVENT_EXTRA_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(event, key)) continue;
      const value = event[key];
      if (value === undefined) continue;
      if (key === 'abnormal' && value !== true) continue;
      if (value === null && !(key === 'cancelReason' && event.action === 'cancel_requested')) continue;
      item[key] = value;
    }
    if (event.action === 'cancel_requested' && !Object.prototype.hasOwnProperty.call(item, 'cancelReason')) {
      item.cancelReason = null;
    }
    if (event.kind === 'notice') {
      if (event.sequence !== undefined && event.sequence !== null) item.sequence = event.sequence;
      if (event.expired !== undefined && event.expired !== null) item.expired = event.expired;
    }
    return item;
  });
  return {
    id: pending.id ?? null,
    sequence: Number.isInteger(pending.sequence) ? pending.sequence : null,
    retry,
    mode,
    anomaly: briefAnomalySummaries(sorted),
    do: doItems,
    blocked: blockedChains.length > 0 ? { chains: blockedChains } : null,
    active,
    actionable,
    next,
  };
}

export function formatPendingBriefText(brief) {
  if (!brief || brief.status === 'empty') return 'status=empty';
  const lines = [
    `pending id=${brief.id ?? '-'} seq=${brief.sequence ?? '-'} retry=${brief.retry === true} mode=${brief.mode}`,
  ];
  if (brief.anomaly.length === 0) {
    lines.push('anomaly: none');
  } else {
    for (const summary of brief.anomaly) lines.push(`anomaly: ${summary}`);
  }
  lines.push('do:');
  for (const item of brief.do) {
    const fields = [
      `action=${item.action}`,
      `chain=${item.chain ?? '-'}`,
      `version=${item.version ?? '-'}`,
      `name=${item.name ?? '-'}`,
      `file=${item.file ?? '-'}`,
      `fresh=${item.fresh === true ? 'true' : 'false'}`,
    ];
    if (item.cancelReason !== undefined && item.cancelReason !== null
        && briefSingleLine(item.cancelReason) !== '') {
      fields.push(`cancelReason=${briefSingleLine(item.cancelReason)}`);
    }
    if (item.baselineRelation !== undefined && item.baselineRelation !== null
        && item.baselineRelation !== '' && item.baselineRelation !== 'unknown') {
      fields.push(`baselineRelation=${briefSingleLine(item.baselineRelation)}`);
    }
    if (typeof item.supersedes === 'string' && item.supersedes !== '') fields.push(`supersedes=${item.supersedes}`);
    if (item.kind === 'notice') {
      fields.push(`notice_sequence=${item.sequence ?? '-'}`);
      fields.push(`expired=${item.expired === true}`);
    }
    lines.push(`  ${fields.join(' ')}`);
  }
  lines.push(`blocked: ${brief.blocked ? brief.blocked.chains.join(' ') : 'none'}`);
  lines.push(`active: ${brief.active} actionable: ${brief.actionable.length > 0 ? brief.actionable.join(',') : '-'}`);
  const nextParts = [`ack=${brief.next.ack ?? '-'}`];
  if (Object.prototype.hasOwnProperty.call(brief.next, 'wait_after')) nextParts.push(`wait_after=${brief.next.wait_after}`);
  nextParts.push(`file=${brief.next.file ?? '-'}`);
  lines.push(`next: ${nextParts.join(' ')}`);
  return lines.join('\n');
}

/** status.lastAck：仅从已读出的 state.acknowledgementHistory 取 sequence 最大项（并列取靠后），纯 state 派生。 */
function lastAckFromState(state) {
  const history = Array.isArray(state?.acknowledgementHistory) ? state.acknowledgementHistory : [];
  let latest = null;
  for (const item of history) {
    if (!item || typeof item.notificationId !== 'string'
        || !Number.isInteger(item.sequence) || item.sequence < 0) continue;
    if (latest === null || item.sequence >= latest.sequence) {
      latest = { notificationId: item.notificationId, sequence: item.sequence };
    }
  }
  return latest;
}

const KNOWN_FLAGS = new Set([
  '--config', '--mode', '--agent', '--mailbox-root', '--state-dir', '--interval-ms',
  '--ack-retry-ms', '--notification', '--after-sequence', '--json', '--auto-rearm', '--no-auto-rearm',
  '--work-root', '--takeover-wait', '--allow-concurrent-wait', '--force', '--apply', '--brief',
]);

/** 未知参数 fail-closed：拼错的身份参数曾静默回落主树身份（与红线相悖，R8 P1）。 */
function assertKnownFlags(args, command = null) {
  if (command !== 'wake' && args.some((item) => item === '--force' || item.startsWith('--force='))) {
    fail('WATCH_BAD_ARGS', '--force 仅 wake 子命令支持');
  }
  if (args.some((item) => item.startsWith('--brief='))) {
    fail('WATCH_BAD_ARGS', '--brief 不接受赋值参数');
  }
  if (command !== 'pending' && args.includes('--brief')) {
    fail('WATCH_BAD_ARGS', '--brief 仅 pending 子命令支持');
  }
  if (command !== 'gc' && args.some((item) => item === '--apply' || item.startsWith('--apply='))) {
    fail('WATCH_BAD_ARGS', '--apply 仅 gc 子命令支持');
  }
  if (args.some((item) => item.startsWith('--apply='))) {
    fail('WATCH_BAD_ARGS', '--apply 不接受赋值参数');
  }
  if (args.includes('--takeover-wait') && args.includes('--allow-concurrent-wait')) {
    fail('WATCH_BAD_ARGS', '--takeover-wait 与 --allow-concurrent-wait 互斥');
  }
  for (const item of args) {
    if (/^--(?:takeover-wait|allow-concurrent-wait|force)=/.test(item)) {
      fail('WATCH_BAD_ARGS', `布尔参数不接受取值：${item}`);
    }
    if (!item.startsWith('--')) continue;
    const name = item.includes('=') ? item.slice(0, item.indexOf('=')) : item;
    if (!KNOWN_FLAGS.has(name)) {
      fail('WATCH_BAD_ARGS', `未知参数：${item}（可用：${[...KNOWN_FLAGS].join(' ')}）`);
    }
  }
}

async function resolveContext(args) {
  const inlineWorkRoot = args.find((item) => item.startsWith('--work-root='));
  const workRootIndex = args.indexOf('--work-root');
  if ((inlineWorkRoot !== undefined && inlineWorkRoot.slice('--work-root='.length) === '')
      || (workRootIndex >= 0 && (!args[workRootIndex + 1] || args[workRootIndex + 1].startsWith('--')))) {
    fail('WATCH_BAD_ARGS', '--work-root 需要显式非空目录路径');
  }
  const workRootArg = arg(args, 'work-root', null);
  const identityCwd = workRootArg ? path.resolve(workRootArg) : process.cwd();
  try {
    if (!fsSync.statSync(identityCwd).isDirectory()) fail('WATCH_BAD_ARGS', '--work-root 必须是目录');
  } catch (error) {
    if (error.code === 'WATCH_BAD_ARGS') throw error;
    fail('WATCH_BAD_ARGS', `--work-root 目录不可访问：${identityCwd}`);
  }
  // mainRoot 仍用于定位主仓配置/信箱/默认 stateDir；currentRoot（身份根）只决定身份文件与树名映射。
  const { mainRoot, currentRoot } = locateMainRoot(identityCwd);
  const config = loadTeamworkConfig({ mainRoot, explicitPath: arg(args, 'config', null) });
  const agentEnv = process.env[AGENT_ENV] ? { [AGENT_ENV]: process.env[AGENT_ENV] } : {};
  const automatic = resolveWatchIdentity(mainRoot, currentRoot, config, {
    agent: arg(args, 'agent', null),
    env: agentEnv,
  });
  const mode = arg(args, 'mode', automatic.mode);
  const agent = arg(args, 'agent', automatic.agent);
  if (mode !== automatic.mode || agent !== automatic.agent) {
    fail('WATCH_BAD_ARGS',
      `CLI 覆盖与已解析身份不一致（解析=${automatic.mode}/${automatic.agent}，CLI=${mode}/${agent}）`);
  }
  const mailboxOverride = arg(args, 'mailbox-root', null);
  const mailboxRoot = mailboxOverride
    ? path.resolve(mailboxOverride, automatic.machine?.id ?? '')
    : path.resolve(path.join(mainRoot, mailboxScopeDir(config, automatic.machine)));
  const stateDir = path.resolve(arg(args, 'state-dir', path.join(mainRoot, config.stateDir, 'mailbox-watch')));
  const intervalMs = Number(arg(args, 'interval-ms', String(DEFAULT_INTERVAL_MS)));
  const ackRetryMs = Number(arg(args, 'ack-retry-ms', '60000'));
  if (!Number.isInteger(intervalMs) || intervalMs <= 0 || !Number.isInteger(ackRetryMs) || ackRetryMs <= 0) {
    fail('WATCH_BAD_ARGS', '--interval-ms 与 --ack-retry-ms 必须为正整数');
  }
  if (args.includes('--auto-rearm') && args.includes('--no-auto-rearm')) {
    fail('WATCH_BAD_ARGS', '--auto-rearm 与 --no-auto-rearm 互斥');
  }
  const autoRearm = args.includes('--no-auto-rearm')
    ? false
    : args.includes('--auto-rearm') || process.env.TEAMWORK_WATCH_NO_REARM !== '1';
  return {
    mainRoot, workRoot: currentRoot, config, automatic, mode, agent, mailboxRoot, stateDir,
    intervalMs, ackRetryMs, autoRearm, wantJson: args.includes('--json'),
  };
}

// ============================================================================
// 运行态安全 GC（§3.4）：自动 best-effort 清扫（worker 持锁后）与显式 `gc` 子命令
// ----------------------------------------------------------------------------
// 红线（R4）：任何自动任务绝不删除根锁 `.lock`/`.push.lock` 及其 `.stale.*`/`.release.*`
// 隔离副本；自动删除白名单仅限精确 `.tmp`（A/B/C 三类正则 + 死 pid/超龄规则）与死 pid
// presence。锁隔离副本只能由显式 `gc --apply` 在 §3.4.2 全条件下删除。
// 保守不覆盖 `.acks/`、`.notifications/` 子目录与信箱 task/archive/.mailbox-task-*.tmp。
// ============================================================================
const TMP_SWEEP_AB_AGE_MS = 300_000;
const TMP_SWEEP_C_AGE_MS = 1_800_000;
const GC_LOCK_ISOLATE_MAX_BYTES = 65536;
const GC_LOCK_ISOLATE_AGE_MS = 600_000;
// A 类：`${file}.${pid}.${uuid}.tmp`（含 handover 无 `.json` 名）；B 类：push 短锁临时文件
// `${lockPath}.tmp.${pid}.${uuid}`（结尾非 `.tmp`）；C 类：`${file}.json.tmp`（如 presence `.tmp`）。
const TMP_SWEEP_A_RE = /^[^/\\]+\.(\d+)\.[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\.tmp$/;
const TMP_SWEEP_B_RE = /^[^/\\]+\.tmp\.(\d+)\.[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const TMP_SWEEP_C_RE = /^[^/\\]+\.json\.tmp$/;
const TMP_SWEEP_C_PID_RE = /\.wait-presence\.(\d+)\.json\.tmp$/;
// gc A 类补充：stateDir 根正式 presence 文件（仅 dead pid 显式候选；legacy 无 pid 文件不在规则内）。
const GC_PRESENCE_RE = /^((?:task|report)-[a-z0-9][a-z0-9-]*)\.wait-presence\.(\d+)\.json$/;
// gc B 类：worker 锁隔离副本（stateDir 根）与 push 锁隔离副本（stateDir/wake/）。
const GC_WORKER_ISOLATE_RE = /^((?:task|report)-[a-z0-9][a-z0-9-]*)\.lock\.(?:stale\.[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\.[^/\\]+|release\.[^/\\]+)$/;
const GC_PUSH_ISOLATE_RE = /^((?:task|report)-[a-z0-9][a-z0-9-]*)\.push\.lock\.(?:stale\.[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|release\.[^/\\]+)$/;
// 严格 delivery state 文件名（AGENT_ID_RE 口径）：天然排除 wait-lease / wait-presence / handover。
const GC_STATE_NAME_RE = /^(?:task|report)-[a-z0-9][a-z0-9-]*\.json$/;

function tmpSweepDirsFor(stateDir) {
  return [stateDir, path.join(stateDir, 'wake'), path.join(stateDir, 'wake', 'records')];
}

function tmpPidDead(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    return pidAlive(pid) === false;
  } catch {
    return false;
  }
}

/**
 * 收集白名单 `.tmp` 清扫目标（自动清扫与 `gc` A 类共用同一套规则，避免漂移）。
 * 只扫给定目录的直接普通文件（withFileTypes + isFile()，不跟随符号链接/目录）。
 * `extraNameFilter(dir, name)` 返回 false 时忽略该项（gc 的 `--mode/--agent` 前缀过滤）。
 */
function collectSafeTmpSweepTargets(dirs, { now, extraNameFilter = null } = {}) {
  const targets = [];
  for (const dir of Array.isArray(dirs) ? dirs : []) {
    let entries;
    try {
      entries = fsSync.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry || !entry.isFile()) continue;
      const name = entry.name;
      if (typeof extraNameFilter === 'function' && !extraNameFilter(dir, name)) continue;
      const matchA = TMP_SWEEP_A_RE.exec(name);
      const matchB = matchA ? null : TMP_SWEEP_B_RE.exec(name);
      const matchC = matchA || matchB ? null : TMP_SWEEP_C_RE.exec(name);
      let kind;
      let pid = null;
      if (matchA) {
        kind = 'A';
        pid = Number(matchA[1]);
      } else if (matchB) {
        kind = 'B';
        pid = Number(matchB[1]);
      } else if (matchC) {
        kind = 'C';
        const pidMatch = TMP_SWEEP_C_PID_RE.exec(name);
        pid = pidMatch ? Number(pidMatch[1]) : null;
      } else {
        continue;
      }
      const file = path.join(dir, name);
      let stat;
      try {
        stat = fsSync.statSync(file);
      } catch {
        continue;
      }
      if (!stat.isFile() || !Number.isFinite(stat.mtimeMs) || stat.mtimeMs > now) continue;
      const ageMs = now - stat.mtimeMs;
      if (kind === 'A' || kind === 'B') {
        if (!Number.isSafeInteger(pid) || pid <= 0) continue;
        let alive;
        try {
          alive = pidAlive(pid);
        } catch {
          alive = true;
        }
        if (alive !== false) continue;
        if (ageMs <= TMP_SWEEP_AB_AGE_MS) continue;
      } else {
        if (ageMs <= TMP_SWEEP_C_AGE_MS) continue;
        if (Number.isSafeInteger(pid) && pid > 0) {
          let alive;
          try {
            alive = pidAlive(pid);
          } catch {
            alive = true;
          }
          if (alive === true) continue;
        }
      }
      targets.push({ file, name, kind, pid, mtimeMs: stat.mtimeMs });
    }
  }
  return targets;
}

/** 删除前重新 stat 复核 `isFile()` 与 `mtimeMs` 未变（年龄随 mtime 不变仍达标），再 unlink。 */
function unlinkTmpSweepTargetSync(target) {
  try {
    const stat = fsSync.statSync(target.file);
    if (!stat.isFile() || stat.mtimeMs !== target.mtimeMs) return false;
    fsSync.unlinkSync(target.file);
    return true;
  } catch {
    return false;
  }
}

/** 自动 best-effort `.tmp` 清扫（仅白名单 `.tmp`，绝不触碰锁隔离副本）。 */
function sweepStaleTmpFilesSync(stateDir, now = Date.now()) {
  const targets = collectSafeTmpSweepTargets(tmpSweepDirsFor(stateDir), { now });
  let removed = 0;
  for (const target of targets) {
    if (unlinkTmpSweepTargetSync(target)) removed += 1;
  }
  return removed;
}

function gcRelPath(stateDir, file) {
  return toPosix(path.relative(stateDir, file));
}

function runGcCommand(args) {
  const apply = args.includes('--apply');
  const modeRaw = arg(args, 'mode', null);
  const agentRaw = arg(args, 'agent', null);
  if ((modeRaw === null) !== (agentRaw === null)) {
    fail('WATCH_BAD_ARGS', '--mode 与 --agent 必须同时给出或同时省略');
  }
  let prefix = null;
  if (modeRaw !== null && agentRaw !== null) {
    const modeValue = String(modeRaw);
    const agentValue = String(agentRaw);
    if (modeValue !== 'task' && modeValue !== 'report') {
      fail('WATCH_BAD_ARGS', '--mode 必须是 task 或 report');
    }
    if (!/^[a-z0-9][a-z0-9-]*$/.test(agentValue)) {
      fail('WATCH_BAD_ARGS', '--agent 需符合 ^[a-z0-9][a-z0-9-]*$');
    }
    prefix = `${modeValue}-${agentValue}`;
  }
  const configRaw = arg(args, 'config', null);
  const stateDirRaw = arg(args, 'state-dir', null);
  // arg 对 `--state-dir=` / `--config=` 返回空串而不走 fallback；gc 有删除能力，
  // 必须显式拒绝空串（否则 path.resolve('') 会落到 process.cwd()）。
  if (configRaw !== null && String(configRaw).trim() === '') {
    fail('WATCH_BAD_ARGS', '--config 需要非空文件路径');
  }
  if (stateDirRaw !== null && String(stateDirRaw).trim() === '') {
    fail('WATCH_BAD_ARGS', '--state-dir 需要非空目录路径');
  }
  const { mainRoot } = locateMainRoot(process.cwd());
  const config = loadTeamworkConfig({ mainRoot, explicitPath: configRaw });
  const stateDir = path.resolve(stateDirRaw ?? path.join(mainRoot, config.stateDir, 'mailbox-watch'));
  const now = Date.now();
  const inPrefix = (name) => prefix === null || name.startsWith(`${prefix}.`);

  const skippedReasons = {};
  const skip = (reason) => { skippedReasons[reason] = (skippedReasons[reason] ?? 0) + 1; };
  const candidateEntries = [];
  const seenFiles = new Set();
  const addCandidate = (entry) => {
    if (seenFiles.has(entry.file)) return;
    seenFiles.add(entry.file);
    candidateEntries.push(entry);
  };

  const rootEntries = (() => {
    try {
      return fsSync.readdirSync(stateDir, { withFileTypes: true });
    } catch {
      return [];
    }
  })();
  const wakeEntries = (() => {
    try {
      return fsSync.readdirSync(path.join(stateDir, 'wake'), { withFileTypes: true });
    } catch {
      return [];
    }
  })();

  // A 类（普通孤儿）：共享 `.tmp` 白名单（A/B/C 三类正则 + 死 pid/超龄门槛）。
  for (const target of collectSafeTmpSweepTargets(tmpSweepDirsFor(stateDir), {
    now,
    extraNameFilter: (_dir, name) => inPrefix(name),
  })) {
    addCandidate({
      file: target.file,
      rel: gcRelPath(stateDir, target.file),
      type: 'tmp',
      mtimeMs: target.mtimeMs,
    });
  }
  // A 类补充：stateDir 根正式 presence 文件（文件名 pid 已死即候选，无年龄门槛）。
  for (const entry of rootEntries) {
    if (!entry || !entry.isFile()) continue;
    if (!inPrefix(entry.name)) continue;
    const match = GC_PRESENCE_RE.exec(entry.name);
    if (!match) continue;
    const pid = Number(match[2]);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    if (!tmpPidDead(pid)) continue;
    const file = path.join(stateDir, entry.name);
    let stat;
    try {
      stat = fsSync.statSync(file);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    addCandidate({ file, rel: gcRelPath(stateDir, file), type: 'presence', mtimeMs: stat.mtimeMs });
  }

  // B 类（锁隔离副本）：只有命中严格正则的项进入评估；`.reclaim.`/`.mutex`/怪名直接忽略不统计。
  const evaluateLockIsolate = (file, name, rootLockPath, match) => {
    if (prefix !== null && match[1] !== prefix) return;
    let stat;
    try {
      stat = fsSync.statSync(file);
    } catch {
      return;
    }
    if (!stat.isFile() || !Number.isFinite(stat.mtimeMs)) return;
    // B2：size 上限 + 合法 plain object 记录（token 非空字符串、pid 正整数）。
    if (stat.size > GC_LOCK_ISOLATE_MAX_BYTES) {
      skip('invalid_record');
      return;
    }
    let raw;
    try {
      raw = fsSync.readFileSync(file, 'utf8');
    } catch {
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      skip('invalid_record');
      return;
    }
    const validRecord = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      && typeof parsed.token === 'string' && parsed.token !== ''
      && Number.isSafeInteger(parsed.pid) && parsed.pid > 0;
    if (!validRecord) {
      skip('invalid_record');
      return;
    }
    // B3：记录 pid 必已死（存活或探测异常一律跳过）。
    let alive;
    try {
      alive = pidAlive(parsed.pid);
    } catch {
      alive = true;
    }
    if (alive !== false) {
      skip('pid_alive_or_unknown');
      return;
    }
    // B4：超龄（>= 10 分钟）。
    if (!(stat.mtimeMs <= now && now - stat.mtimeMs >= GC_LOCK_ISOLATE_AGE_MS)) {
      skip('too_recent');
      return;
    }
    // B5：对应根锁必须不存在（根锁在场则隔离副本可能仍在归位窗口）。
    let rootExists;
    try {
      rootExists = fsSync.existsSync(rootLockPath);
    } catch {
      rootExists = true;
    }
    if (rootExists) {
      skip('root_lock_present');
      return;
    }
    addCandidate({
      file, rel: gcRelPath(stateDir, file), type: 'lock', mtimeMs: stat.mtimeMs, text: raw,
    });
  };
  for (const entry of rootEntries) {
    if (!entry || !entry.isFile()) continue;
    const match = GC_WORKER_ISOLATE_RE.exec(entry.name);
    if (!match) continue;
    evaluateLockIsolate(
      path.join(stateDir, entry.name), entry.name, path.join(stateDir, `${match[1]}.lock`), match,
    );
  }
  for (const entry of wakeEntries) {
    if (!entry || !entry.isFile()) continue;
    const match = GC_PUSH_ISOLATE_RE.exec(entry.name);
    if (!match) continue;
    evaluateLockIsolate(
      path.join(stateDir, 'wake', entry.name), entry.name,
      path.join(stateDir, 'wake', `${match[1]}.push.lock`), match,
    );
  }

  candidateEntries.sort((left, right) => left.rel.localeCompare(right.rel));
  const candidates = candidateEntries.map((item) => item.rel);
  const wouldRemove = candidates.length;

  // C 类记录数：执行前计数（dry-run 与 --apply 均如实报告清理前数量）。
  let recordsPresent = 0;
  try {
    const names = fsSync.readdirSync(path.join(stateDir, 'wake', 'records'), { withFileTypes: true });
    for (const entry of names) {
      if (entry && entry.isFile() && entry.name.endsWith('.json')) recordsPresent += 1;
    }
  } catch {
    recordsPresent = 0;
  }

  const removedFiles = [];
  const failed = [];
  let removedWakeRecords = 0;

  if (apply) {
    for (const item of candidateEntries) {
      if (item.type === 'lock') {
        // B6：删前重读文本与 mtimeMs 与初读完全一致才删，否则记 changed 跳过。
        let stat;
        try {
          stat = fsSync.statSync(item.file);
        } catch {
          continue;
        }
        if (!stat.isFile()) continue;
        let raw;
        try {
          raw = fsSync.readFileSync(item.file, 'utf8');
        } catch {
          continue;
        }
        if (stat.mtimeMs !== item.mtimeMs || raw !== item.text) {
          skip('changed');
          continue;
        }
        try {
          fsSync.unlinkSync(item.file);
          removedFiles.push(item.rel);
        } catch (error) {
          failed.push({ file: item.rel, code: error?.code ?? 'UNKNOWN' });
        }
      } else {
        // A 类：删前复核 isFile() 与 mtimeMs 未变（年龄随 mtime 不变仍达标）。
        let stat;
        try {
          stat = fsSync.statSync(item.file);
        } catch {
          continue;
        }
        if (!stat.isFile() || stat.mtimeMs !== item.mtimeMs) continue;
        try {
          fsSync.unlinkSync(item.file);
          removedFiles.push(item.rel);
        } catch (error) {
          failed.push({ file: item.rel, code: error?.code ?? 'UNKNOWN' });
        }
      }
    }

    // C 类（wake 过期 records）：**不受 `--mode/--agent` 前缀限制**——records 文件名不含
    // 身份，无法按前缀切分，因此只要执行 C 类就收集 stateDir 根全部 delivery state 的当前
    // pending 作为保护（extraKeepIds），并整体清理 wake/records。任一状态文件读取/校验抛错
    // 则整体跳过 C 类（state_unreadable），绝不用残缺 keep 清理 records。
    try {
      const extraKeepIds = [];
      for (const entry of rootEntries) {
        if (!entry || !entry.isFile()) continue;
        if (!GC_STATE_NAME_RE.test(entry.name)) continue;
        const state = readPendingStateSync(path.join(stateDir, entry.name));
        const id = state?.pendingNotification?.id;
        if (typeof id === 'string' && id !== '') extraKeepIds.push(id);
      }
      removedWakeRecords = cleanupRecordsBestEffort({
        watchStateDir: stateDir,
        now: Date.now(),
        stateFilePath: null,
        extraKeepIds,
      }) ?? 0;
    } catch {
      skip('state_unreadable');
    }
  }

  const skippedCount = Object.values(skippedReasons).reduce((sum, value) => sum + value, 0);
  const out = {
    command: 'gc',
    apply,
    removed: removedFiles.length,
    removedFiles,
    removedWakeRecords,
    wouldRemove,
    candidates,
    skippedCount,
    skippedReasons,
    failed,
    recordsPresent,
  };
  console.log(JSON.stringify(out));
  return failed.length > 0 ? 1 : 0;
}

/** worker 退出前等待在跑 pull 落定的上限：收信失败必须被观测到，不能靠 250ms 竞态。 */
const PULL_SETTLE_MS = 2000;

async function main() {
  const argv = process.argv.slice(2);
  const commands = new Set(['run', 'ensure', 'wait', 'status', 'pending', 'ack', 'stop', 'wake', 'gc']);
  const command = commands.has(argv[0]) ? argv[0] : 'run';
  const args = command === argv[0] ? argv.slice(1) : argv;
  assertKnownFlags(args, command);
  if (command === 'gc') return runGcCommand(args);
  const context = await resolveContext(args);
  const {
    mainRoot, config, automatic, mode, agent, mailboxRoot, stateDir,
    intervalMs, ackRetryMs, autoRearm, wantJson,
  } = context;
  const statePath = statePathFor(stateDir, mode, agent);
  const stopPath = stopPathFor(stateDir, mode, agent);

  if (command === 'ack') {
    const notificationId = arg(args, 'notification');
    if (!notificationId || !/^nf-[a-f0-9]{20}$/.test(notificationId)) {
      fail('WATCH_BAD_ARGS', 'ack 需要合法 --notification <id>');
    }
    let state;
    let historical = null;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        state = await readDeliveryState(statePath);
      } catch (error) {
        fail('WATCH_STATE_CORRUPT', `${statePath}: ${error.message}`);
      }
      if (state.pendingNotification?.id === notificationId) break;
      historical = await historicalAcknowledgement(statePath, state, notificationId);
      if (historical) break;
      if (attempt < 9) await sleep(50);
    }
    if (state.pendingNotification?.id !== notificationId) {
      historical ??= await historicalAcknowledgement(statePath, state, notificationId);
      if (!historical) {
        fail('WATCH_ACK_MISMATCH', `通知 ${notificationId} 不是当前 pending；当前=${state.pendingNotification?.id ?? 'none'}`);
      }
      await removeNotificationsOf(statePath, notificationId);
      console.log(JSON.stringify(historical));
      return 0;
    }
    const pendingSequence = Number.isInteger(state.pendingNotification.sequence)
      ? state.pendingNotification.sequence : 0;
    let result;
    let ackRecord = await readAcknowledgement(statePath, notificationId);
    if (ackRecord) {
      result = { status: 'already_acknowledged', notificationId };
    } else {
      try {
        const file = await writeAcknowledgement(statePath, notificationId, pendingSequence);
        result = { status: 'acknowledged', notificationId, file };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        ackRecord = await readAcknowledgement(statePath, notificationId);
        result = { status: 'already_acknowledged', notificationId };
      }
    }
    // 游标取「刚确认批次的序号」而非 state.sequence：ack 后若已并发产生新 pending，旧序号才能看到它。
    const nextAfterSequence = ackRecord?.sequence ?? pendingSequence;
    // ack 即清该通知的 outbox：避免 worker 消费 ack 之前被 wait 重复交付同一 pending
    await removeNotificationsOf(statePath, notificationId);
    console.log(JSON.stringify({ ...result, nextAfterSequence }));
    return 0;
  }
  if (command === 'pending' || command === 'status') {
    let state;
    let lock;
    try {
      state = await filterAcknowledgedPending(statePath, await readDeliveryState(statePath));
    } catch (error) {
      fail(error.code ?? 'WATCH_STATE_CORRUPT', `${statePath}: ${error.message}`);
    }
    lock = await readWorkerLockWithRetry(stateDir, mode, agent);
    // 换代标记的归一化视图：status 展示与决策路径（awaitSuccessor / wait 运行期）共用
    const handoverState = command === 'status' ? await readHandoverState(stateDir, mode, agent) : null;
    const pendingForRead = (() => {
      const pending = state.pendingNotification;
      if (command !== 'pending' && command !== 'status') return pending;
      if (mode !== 'task' || !pending) return pending;
      // 只读刷新排队注解：不等到下次重投才更新（例如前序在窗口内刚交了报告）。
      try {
        const collected = collectChains(mailboxRoot, config, automatic.machine ?? null, { deriveOnly: 'active-entries' });
        const currentChains = {};
        const chainStatuses = {};
        for (const chain of collected.chains) {
          // 只纳入本执行者自身的活跃任务链，与 buildMailboxSnapshot 的 acceptsEntry 口径一致；
          // 同链多活跃文件按协议版本排序取最高版本，不依赖 readdir 顺序。
          const activeTasks = (chain.entries ?? [])
            .filter((entry) => entry.area === 'active' && entry.kind === 'task' && entry.to === agent
              && !(entry.roleProblems?.length))
            .sort((left, right) => compareTaskVersions(left, right) || left.name.localeCompare(right.name));
          if (activeTasks.length === 0) continue;
          const activeTask = activeTasks.at(-1);
          chainStatuses[chain.base] = chain.status;
          currentChains[chain.base] = {
            active: { name: activeTask.name, lifecycle: activeTask.lifecycle },
          };
        }
        const summary = taskSchedulingSummary({
          current: { chains: currentChains },
          events: pending.events ?? [],
          chainStatuses,
          mode,
        });
        return summary ? {
          ...pending,
          events: summary.events,
          remainingActiveTasks: summary.remainingActiveTasks,
          actionableTasks: summary.actionableTasks,
          actionHint: summary.actionHint,
        } : pending;
      } catch {
        return pending;
      }
    })();
    if (command === 'pending' && args.includes('--brief')) {
      const brief = buildPendingBrief(pendingForRead, {
        mode,
        waitExpected: resolveWaitExpected(config, mode, agent),
      });
      console.log(wantJson ? JSON.stringify(brief) : formatPendingBriefText(brief));
      return 0;
    }
    const result = command === 'pending' ? pendingForRead : {
      agent,
      mode,
      machine: automatic.machine?.id ?? null,
      mailboxRoot,
      stateDir,
      workRoot: context.workRoot,
      identityVia: automatic.via,
      running: lock.running,
      pid: lock.record?.pid ?? null,
      stopRequested: await stopRequested(stateDir, mode, agent),
      sequence: state.sequence ?? 0,
      activeChains: Object.keys(state.notifiedSnapshot.chains).length,
      pending: pendingForRead,
      wake: {
        kind: resolveWakeKind(config, mode, agent),
        waitExpected: resolveWaitExpected(config, mode, agent),
      },
      // 只反映本机存在 wait 进程，无法证明它挂在哪个宿主会话下；正常情况下 alive=false 或空列表
      // 说明没在跑或已退出未重挂（时钟回拨、pid 复用、休眠与并发读写可能造成短暂误判）
      waitPresences: await readWaitPresences(stateDir),
      waitLease: await readWaitLeaseView(stateDir, mode, agent),
      // 换代交接标记的只读视图（v0.3.0）：无标记 / 损坏时为 null；legacy 表示 v0.2.x 旧格式
      handover: handoverState.kind === 'none' || handoverState.kind === 'corrupt' ? null : {
        state: handoverState.kind === 'legacy' ? 'handing-over' : handoverState.kind,
        at: handoverState.at,
        ageMs: handoverState.ageMs,
        reason: handoverState.reason,
        failedAt: handoverState.failedAt,
        legacy: handoverState.kind === 'legacy',
      },
      handoverCorrupt: handoverState.kind === 'corrupt',
      lastAck: lastAckFromState(state),
    };
    console.log(JSON.stringify(result ?? { status: 'empty' }, null, 2));
    return 0;
  }
  if (command === 'wait') {
    if (!resolveWaitExpected(context.config, context.mode, context.agent)) {
      fail('WATCH_WAIT_NOT_EXPECTED', '该身份 wake 模式不要求会话内挂 wait（push/manual 模式）；如需挂 wait 请将名册 wake 改为 session-wait');
    }
    const inlineAfter = args.find((item) => item.startsWith('--after-sequence='));
    const afterIndex = args.indexOf('--after-sequence');
    if ((inlineAfter !== undefined && inlineAfter.slice('--after-sequence='.length) === '')
        || (afterIndex >= 0 && (!args[afterIndex + 1] || args[afterIndex + 1].startsWith('--')))) {
      fail('WATCH_BAD_ARGS', '--after-sequence 需要非负整数值');
    }
    const afterSequence = Number(arg(args, 'after-sequence', '0'));
    if (!Number.isInteger(afterSequence) || afterSequence < 0) {
      fail('WATCH_BAD_ARGS', '--after-sequence 必须是非负整数');
    }
    let initialState;
    try {
      initialState = await readDeliveryState(statePath);
    } catch (error) {
      fail('WATCH_STATE_CORRUPT', `${statePath}: ${error.message}`);
    }
    if (afterSequence > (initialState.sequence ?? 0)) {
      // 状态与 outbox 被整体清空后序号会重置；游标越界必须显式失败，否则新通知会被静默跳过
      fail('WATCH_AFTER_SEQUENCE_AHEAD',
        `游标 ${afterSequence} 超过当前序号 ${initialState.sequence ?? 0}（状态与 outbox 可能被整体清空重置）；`
        + '请优先用 --after-sequence 0 重新起 wait（会跳过不可投递旧文件），或先 pending/ack 处理当前未确认批次');
    }
    if (await stopRequested(stateDir, mode, agent)) {
      console.log(JSON.stringify({ status: 'stopped', agent, mode }));
      return 0;
    }
    const useLease = !args.includes('--allow-concurrent-wait');
    let leaseToken = null;
    if (useLease) {
      leaseToken = await acquireWaitLease(stateDir, mode, agent, afterSequence, args.includes('--takeover-wait'));
      process.once('exit', () => releaseWaitLeaseSync(stateDir, mode, agent, leaseToken));
    }
    const cursorBox = { value: afterSequence };
    const leaseStartedAt = Date.now();
    if (leaseToken) {
      // 独立 unref 心跳定时器：awaitSuccessor 换代等待期间同样续租，且退出进程时不拖住事件循环
      let heartbeatBusy = false;
      const timer = setInterval(() => {
        if (heartbeatBusy) return;
        heartbeatBusy = true;
        touchLeaseHeartbeat(stateDir, mode, agent, leaseToken, cursorBox.value, leaseStartedAt)
          .finally(() => { heartbeatBusy = false; });
      }, WAIT_LEASE_HEARTBEAT_MS);
      timer.unref();
      process.once('exit', () => clearInterval(timer));
    }
    const supersededExit = async () => {
      console.log(JSON.stringify({ status: 'superseded', reason: 'wait_takeover', agent, mode }));
      return 0;
    };
    const initialLock = await awaitSuccessor(stateDir, mode, agent, statePath, 'wait');
    if (!initialLock.running) spawnWatcher(args);
    const startedAt = Date.now();
    // 旁路观测：标记本机有 wait 在跑（不参与锁仲裁），退出时尽力清除
    const presenceStartedAt = startedAt;
    let lastPresenceAt = Date.now();
    process.once('exit', () => clearPresenceSync(stateDir, mode, agent));
    await pruneStalePresences(stateDir, mode, agent);
    await writePresence(stateDir, mode, agent, afterSequence, presenceStartedAt);
    let sawRunning = false;
    let missingSince = null;
    let extension = null; // 运行期顺延状态（§3.2）：首次命中顺延时写入，失效时清空
    let lastStateCheck = 0;
    let cursor = cursorBox.value;
    // 可交付判定：有 pending 时只交付 pending 本身且其 ack 文件尚未写出；无 pending 时只交付
    // 无需 ack 的通知（ackRequired === false）。需要 ack 的陈旧文件（含 v0.2.0 遗留无字段文件）
    // 一律跳过，否则消费者会拿到必定 ack 失败的过期 id，或被已 ack 的同一通知反复唤醒。
    const isDeliverable = async (event) => {
      let current;
      try {
        current = await readDeliveryState(statePath);
      } catch (error) {
        fail('WATCH_STATE_CORRUPT', `${statePath}: ${error.message}`);
      }
      const pendingId = current.pendingNotification?.id ?? null;
      if (pendingId) {
        if (event.notificationId !== pendingId) return false;
        let acked;
        try {
          acked = await hasAcknowledgement(statePath, pendingId);
        } catch (error) {
          // 损坏或不匹配的 ack 必须显式暴露，不能当成「已 ack」而让 pending 永远不可投递
          fail(error.code ?? 'WATCH_ACK_CORRUPT', error.message);
        }
        return !acked;
      }
      return event.ackRequired === false;
    };
    while (true) {
      if (leaseToken && !(await stillOwnsLease(stateDir, mode, agent, leaseToken))) return supersededExit();
      const notification = await readNotificationAfter(statePath, cursor);
      if (notification) {
        const event = notification.event;
        const advance = () => {
          // 文件名序号即 readNotificationAfter 的过滤口径，必然是大于 cursor 的整数
          const sequence = Number(path.basename(notification.file).slice(0, 20));
          if (!Number.isInteger(sequence) || sequence <= cursor) {
            fail('WATCH_NOTIFICATION_CORRUPT', `通知文件名无法解析序号：${path.basename(notification.file)}`);
          }
          cursor = sequence;
          cursorBox.value = cursor;
        };
        if (!(await isDeliverable(event))) {
          advance();
          continue;
        }
        const output = wantJson
          ? JSON.stringify(event, null, 2)
          : formatMailboxEvent(event);
        // 输出前再核一次：读文件与写输出之间 pending 可能已被取代或已被 ack
        if (!(await isDeliverable(event))) {
          advance();
          continue;
        }
        if (await deliverWithLease(stateDir, mode, agent, leaseToken, output)) return 0;
        return supersededExit();
      }
      if (await stopRequested(stateDir, mode, agent)) {
        console.log(JSON.stringify({ status: 'stopped', agent, mode }));
        return 0;
      }
      if (Date.now() - lastStateCheck >= 1000) {
        lastStateCheck = Date.now();
        try {
          await readDeliveryState(statePath);
        } catch (error) {
          fail('WATCH_STATE_CORRUPT', `${statePath}: ${error.message}`);
        }
      }
      const worker = await readWorkerLockWithRetry(stateDir, mode, agent);
      if (worker.running) {
        sawRunning = true;
        missingSince = null;
        extension = null;
      } else {
        if (sawRunning && missingSince === null) missingSince = Date.now();
        // 运行期顺延（§3.2）：只在锁缺席时读标记，顺延上界是入口算出的 deadline
        const markerNow = await readHandoverState(stateDir, mode, agent);
        const verdict = decideWaitRuntime({
          lock: lockView(worker), marker: markerNow, now: Date.now(), timeoutMs: HANDOVER_TIMEOUT_MS,
          wait: { sawRunning, missingSince, startedAt, extension },
        });
        emitWarnings(verdict.warnings);
        if (verdict.action === 'fail') fail(verdict.code, '监控锁损坏（fail-closed），请人工核处');
        if (verdict.action === 'extend') extension = verdict.extension;
        else if (verdict.action === 'reset') extension = null;
        else if (verdict.action === 'exit') {
          if (verdict.writeMarker === 'failed') await writeHandoverFailed(stateDir, mode, agent);
          fail(verdict.code, verdict.reason ?? 'watcher 已退出且未产生新通知；请检查状态与锁');
        }
      }
      if (Date.now() - lastPresenceAt >= PRESENCE_HEARTBEAT_MS) {
        lastPresenceAt = Date.now();
        await writePresence(stateDir, mode, agent, cursor, presenceStartedAt);
        cursorBox.value = cursor;
      }
      await sleep(100);
    }
  }
  if (command === 'stop') {
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(stopPath, `${new Date().toISOString()}\n`, 'utf8');
    // 停机即作废交接标记：避免后续 ensure 因残留的新鲜标记白等宽限窗口
    await fs.rm(handoverPathFor(stateDir, mode, agent), { force: true }).catch(() => {});
    console.log(JSON.stringify({ status: 'stop_requested', agent, mode }));
    return 0;
  }
  if (command === 'wake') {
    const wakeKind = resolveWakeKind(config, mode, agent);
    if (mode !== 'task' || WAKE_KIND_META[wakeKind]?.category !== 'push') {
      fail('WAKE_NOT_CONFIGURED',
        `${agent}（mode=${mode}）未配置可推送的 wake 通道（需要 task 模式 executor 且 wake.kind=codex-queue）`);
    }
    const rawConfigArg = arg(args, 'config', null);
    const rawMailboxRootArg = arg(args, 'mailbox-root', null);
    const passthrough = {
      configAbs: rawConfigArg ? toPosix(path.resolve(rawConfigArg)) : null,
      mailboxRootOverrideAbs: rawMailboxRootArg ? toPosix(path.resolve(rawMailboxRootArg)) : null,
    };
    const agentRecord = agentById(config, agent);
    const wake = agentRecord?.wake ?? {};
    const result = await executeManualWake({
      config,
      mainRoot,
      mailboxRoot,
      agent,
      mode,
      watchStateDir: stateDir,
      stateFilePath: statePath,
      stopFilePath: stopPath,
      ackRetryMs,
      force: args.includes('--force'),
      watchScriptAbsPosix: WATCH_SCRIPT_ABS_POSIX,
      workRoot: context.workRoot,
      passthrough,
      timeoutMs: wake.timeoutMs,
      minIntervalMs: wake.minIntervalMs,
      extraArgs: wake.extraArgs,
      threadId: wake.threadId,
      binaryPath: wake.binaryPath,
    });
    console.log(JSON.stringify(result.stdoutObj, null, 2));
    if (result.stderrMessage) console.error(result.stderrMessage);
    return result.exitCode ?? 0;
  }
  if (command === 'ensure') {
    const waitExpected = resolveWaitExpected(config, automatic.mode, automatic.agent);
    if (await stopRequested(stateDir, mode, agent)) {
      const deadline = Date.now() + intervalMs + 2000;
      for (;;) {
        const lock = await readWorkerLockWithRetry(stateDir, mode, agent);
        if (!lock.running || Date.now() >= deadline) break;
        await sleep(100);
      }
      if ((await readWorkerLockWithRetry(stateDir, mode, agent)).running) {
        fail('WATCH_STOP_TIMEOUT', '旧 watcher 尚未响应 stop，不能撤销停止请求');
      }
      // 转移 #6：先删标记、再删 stop 文件（stop 仍在时并发读者走优先级 1，不会误接管）
      await fs.rm(handoverPathFor(stateDir, mode, agent), { force: true }).catch(() => {});
      await fs.rm(stopPath, { force: true });
    }
    let baselineState;
    try {
      baselineState = await readDeliveryState(statePath);
    } catch (error) {
      fail('WATCH_STATE_CORRUPT', `${statePath}: ${error.message}`);
    }
    const baselineSequence = baselineState.sequence ?? 0;
    const before = await awaitSuccessor(stateDir, mode, agent, statePath, 'ensure');
    if (before.running) {
      console.log(JSON.stringify({
        status: 'already_running', pid: before.record.pid, agent, mode, spawned: false,
        ...(await ensureReport(statePath, baselineState, null, waitExpected)),
      }));
      return 0;
    }
    const child = spawnWatcher(args);
    const ownPid = child?.pid ?? null;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await sleep(100);
      const current = await readWorkerLockWithRetry(stateDir, mode, agent);
      if (current.running) {
        // 落锁者不是自己拉起的进程（如换代中的继任者抢到锁）：如实报 already_running，不谎称 started
        const mine = ownPid !== null && current.record?.pid === ownPid;
        console.log(JSON.stringify({
          status: mine ? 'started' : 'already_running',
          pid: current.record.pid, agent, mode, spawned: true,
          ...(await ensureReport(statePath, baselineState, null, waitExpected)),
        }));
        return 0;
      }
      const delivered = await readNotificationAfter(statePath, baselineSequence);
      if (delivered) {
        const deliveredSequence = Number.isInteger(delivered.event?.sequence) ? delivered.event.sequence : null;
        console.log(JSON.stringify({
          status: 'delivered', notificationId: delivered.event.notificationId, agent, mode, spawned: true,
          ...(await ensureReport(statePath, baselineState, {
            sequence: deliveredSequence, notificationId: delivered.event.notificationId,
          }, waitExpected)),
        }));
        return 0;
      }
    }
    fail('WATCH_ENSURE_FAILED', 'watcher 未能完成布防；请检查配置、身份、信箱与锁状态');
  }
  if (await stopRequested(stateDir, mode, agent)) {
    await fs.rm(handoverPathFor(stateDir, mode, agent), { force: true }).catch(() => {});
    console.log(JSON.stringify({ status: 'stopped', agent, mode }));
    return 0;
  }

  let pullTask = null;
  const lock = await acquireForWorker(stateDir, mode, agent);
  // 标记清理是尽力而为：失败（路径被占用/损坏）不能中断已获锁的 worker，否则会遗留陈旧锁
  await fs.rm(handoverPathFor(stateDir, mode, agent), { force: true }).catch(() => {});
  // 自动 best-effort 清扫（§3.4.1）：仅在已持 worker 锁的 worker 启动处触发一次；
  // 只清死 pid presence 与白名单 `.tmp`，绝不删除锁隔离副本（R4）。
  try {
    await pruneStalePresences(stateDir, mode, agent);
    sweepStaleTmpFilesSync(stateDir);
  } catch (error) {
    console.error(`watch_warning=WATCH_TMP_SWEEP_FAILED:${error?.message ?? error}`);
  }
  const transportMode = mode === 'report' ? config.transport.mode : null;
  const pullIntervalMs = config.transport.pullIntervalMs;
  let lastPullAt = 0;
  let pullAttempts = 0;
  let pullFailures = 0;
  // 收信事实汇总（仅主脑 report 模式）：正常退出、stop 与信号退出都打印
  const printPullSummary = () => {
    if (transportMode) console.error(`pull_summary=attempts:${pullAttempts} failures:${pullFailures}`);
  };
  const releaseOnSignal = () => {
    printPullSummary();
    lock.release();
    process.exit(0);
  };
  process.once('SIGINT', releaseOnSignal);
  process.once('SIGTERM', releaseOnSignal);
  let rearmAfterRelease = false;
  try {
    while (true) {
      if (await stopRequested(stateDir, mode, agent)) return 0;
      if (transportMode && !pullTask && Date.now() - lastPullAt >= pullIntervalMs) {
        lastPullAt = Date.now();
        pullAttempts += 1;
        pullTask = transportMode === 'custom'
          ? pullMailboxAsync(mainRoot, config.transport.pullCommand)
          : fetchAndSyncAsync(mainRoot, { watchPaths: config.transport.watchPaths });
        let counted = false;
        pullTask.then((result) => {
          // 收信失败多数以「resolve + status」形态返回（transport 内部消化），只有少数 reject；
          // 汇总按结果判定，否则 pull_warning 明明出现却记成 failures:0
          if (result?.status !== 'up-to-date' && result?.status !== 'updated' && result?.status !== 'cancelled') {
            pullFailures += 1;
            counted = true;
          }
          const summary = formatSyncResult(result);
          if (summary) console.error(summary);
        }).catch((error) => {
          // 已在 .then 里计过数就不再重复计（格式化等处理阶段抛错不算新的收信失败）
          if (!counted) pullFailures += 1;
          console.error(`pull_warning=${error.message ?? error}`);
        }).finally(() => {
          pullTask = null;
        });
      }
      let delivery;
      try {
        delivery = await scanMailboxOnce({
          mode, agent, mailboxRoot, stateDir, config, machine: automatic.machine, ackRetryMs,
        });
      } catch (error) {
        if (!autoRearm || error.code !== 'WATCH_MAILBOX_UNREADABLE') throw error;
        console.error(`watch_warning=${error.code}:${error.message}（稍后重试）`);
        await sleep(Math.min(intervalMs, 1000));
        continue;
      }
      if (delivery) {
        const output = wantJson
          ? JSON.stringify(delivery.event, null, 2)
          : formatMailboxEvent(delivery.event);
        await writeOutput(output);
        await delivery.confirm({ requireAck: true });
        const deliveryAgent = agentById(config, agent);
        const deliveryWakeKind = deliveryAgent?.wake?.kind ?? 'session-wait';
        const pushMode = mode === 'task' && WAKE_KIND_META[deliveryWakeKind]?.category === 'push';
        if (pushMode) {
          const rawConfigArg = arg(args, 'config', null);
          const rawMailboxRootArg = arg(args, 'mailbox-root', null);
          const wake = deliveryAgent?.wake ?? {};
          try {
            await runWakeHook({
              config,
              agent,
              mode,
              event: delivery.event,
              mainRoot,
              watchStateDir: stateDir,
              workRoot: context.workRoot,
              ackRetryMs,
              stopFilePath: stopPathFor(stateDir, mode, agent),
              stateFilePath: statePathFor(stateDir, mode, agent),
              watchScriptAbsPosix: WATCH_SCRIPT_ABS_POSIX,
              passthrough: {
                configAbs: rawConfigArg ? toPosix(path.resolve(rawConfigArg)) : null,
                mailboxRootOverrideAbs: rawMailboxRootArg ? toPosix(path.resolve(rawMailboxRootArg)) : null,
              },
              runner: createDefaultRunner(),
              timeoutMs: wake.timeoutMs,
              minIntervalMs: wake.minIntervalMs,
              extraArgs: wake.extraArgs,
              threadId: wake.threadId,
              binaryPath: wake.binaryPath,
            });
          } catch { /* runWakeHook 内部已全 catch，此处双保险 */ }
        }
        rearmAfterRelease = autoRearm && !(await stopRequested(stateDir, mode, agent));
        return 0;
      }
      await sleepUnlessStopped(intervalMs, stateDir, mode, agent);
    }
  } finally {
    const task = pullTask;
    if (task) {
      // 退出前有界等待 pull 落定：收信失败必须被观测到（否则 stderr 里既没有 pull_warning、
      // 也没有失败计数，外部只能靠时序猜）。等待发生在写交接标记之前，不拉长无锁窗口。
      // 定时器必须清掉：否则 race 早已返回，事件循环仍被这个 sleep 拖满 2 秒才让进程退出。
      let settleTimer = null;
      const settled = await Promise.race([
        task.then(() => true).catch(() => true),
        new Promise((resolve) => { settleTimer = setTimeout(() => resolve(false), PULL_SETTLE_MS); }),
      ]);
      if (settleTimer) clearTimeout(settleTimer);
      if (!settled) {
        // 取消后仍等它落定：若取消落在 fetch 的合并阶段，cancel 只置标志不 abort，
        // 必须等当前 merge 结束（受 transport 自身超时约束），不能半途丢下工作区
        task.cancel?.();
        await task.catch(() => {});
      }
    }
    // 收信事实汇总（仅主脑 report 模式）：不依赖子进程是否来得及打印 warning
    printPullSummary();
    // 先写交接标记、再拉起继任者、最后释放锁：继任者落锁前仍有约 0.2–1s 无锁窗口，
    // 由标记 + ensure/wait 的宽限轮询覆盖（锁仲裁保证不会永久双持）
    try {
      if (rearmAfterRelease && !(await stopRequested(stateDir, mode, agent))) {
        await writeHandoverMarker(stateDir, mode, agent);
        spawnWatcher(args);
      }
    } finally {
      lock.release();
    }
  }
}

if (isMainModule(import.meta.url)) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      console.error(`watch_error=${error.code ?? 'WATCH_FAILED'}`);
      console.error(String(error.message ?? error));
      process.exitCode = 1;
    },
  );
}
