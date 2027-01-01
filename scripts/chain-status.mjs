#!/usr/bin/env node
// chain-status.mjs · 任务链状态只读推导（agentTeamWork）
//
// 唯一事实源 = 信箱目录（task/ + report/，含各自 archive/）；不读执行树副本，
// 不写回任何状态文件，不引入第二事实源。
//
// 联邦模式：信箱按机器域分目录 <mailboxDir>/<machineId>/。本工具默认汇总
// **全部机器域**的链状态（全局进度视图，经 Git 同步后每台机器都能看到）；
// --machine <id> 只看一个域。文件名锚用各域名册——他机 agent 的文件出现在
// 本域即「不符合信箱命名」异常（跨机放错位置不得静默漏掉）。
//
// 推导规则：
//   - 文件名：task|report-<taskname>-<发送方>@<接收方>.md；taskname 懒惰止于
//     文件名支持 R 返工轮、v 内容修订与 cancel 生命周期；链身份 = 去掉这些后缀的基名，
//     最高 R/v 为当前版本。任务移交（换执行者）不改变链身份。
//   - 状态分两层：chainStatus 表达任务链推导（待派发/待实施/返工中/待复审/
//     归档完成/异常）；活跃文件存在 ≠ 验收通过（待复审就是待复审）。
//   - 同版本重复、R/v 缺号、report 无对应任务版本、角色地址不符、
//     取消与报告竞争等一律显式推导，异常非零退出。
//     同轮任务书与报告同在活跃区 = 待复审（正常形态，不是冲突）。
//   - 只有「至少涉及一个活跃条目」的不一致才致命（errors → 异常）；
//     纯归档来源的历史不一致降级为 archiveNotes，以 CHAIN_ARCHIVE_INCONSISTENT
//     审计提示透出，不阻断换基与门禁（含 --strict）。归档区无法解析的文件以
//     CHAIN_ARCHIVE_UNPARSED_FILE 审计提示透出。
//
// 用法：
//   node chain-status.mjs [--config <path>] [--mailbox-root <dir>] [--json]
//   node chain-status.mjs --machine <机器域id>   只看一个机器域
//   node chain-status.mjs --chain <基名>         只看一条链
//   node chain-status.mjs --active               只看含活跃条目的链（显式传入保持旧版文本：归档审计逐条明细）
//   node chain-status.mjs --compact-warnings     归档审计提示折叠为一行（仅文本输出）
// 默认文本（v0.7.0 阶段 B 起）为紧凑视图：只列含活跃条目的链 + 纯归档链折叠行 + 归档审计一行计数；
// 全量链列表与全量 archiveWarnings 用 --json（默认全量不变）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  coordinatorOf,
  isMainModule,
  loadTeamworkConfig,
  machineForHost,
} from './lib/teamwork-config.mjs';
import { resolveMailboxScopes } from './lib/mailbox-scopes.mjs';
import {
  compareTaskVersions,
  mailboxRoleProblems,
  parseMailboxFilename,
  parseNoticeFilename,
  taskVersionLabel,
  validateNoticeSet,
} from './lib/task-protocol.mjs';

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function listFiles(dir, active = false) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name !== '.gitkeep')
    .filter((entry) => active || entry.name.endsWith('.md'))
    .map((entry) => entry.name);
}

/** 纯函数：筛出「有归档条目且无任何活跃条目」的终态链基名（升序）。 */
export function computeTerminalBases(chains) {
  const out = [];
  for (const chain of chains) {
    if (chain && typeof chain.base === 'string'
        && Array.isArray(chain.entries) && chain.entries.length > 0
        && !chain.entries.some((entry) => entry.area === 'active')) {
      out.push(chain.base);
    }
  }
  return out.sort();
}

/**
 * 扫描一个机器域信箱（活跃区 + 归档区），返回按链分组的分层结构。
 * options（仅内部热路径使用）：listed 部分目录文件名覆盖、deriveOnly 'active-entries'、
 * includeTerminalBases === true 时附带 terminalBases。
 */
export function collectChains(mailboxRoot, config, machine = null, options = {}) {
  options = options ?? {};
  if (options.deriveOnly !== null && options.deriveOnly !== undefined
      && options.deriveOnly !== 'active-entries') {
    throw new TypeError(`collectChains options.deriveOnly 非法值：${String(options.deriveOnly)}`);
  }
  const coordinator = coordinatorOf(config, machine).id;
  const problems = [];
  const archiveWarnings = [];
  const chains = new Map();
  const notices = [];
  const tasks = [];
  const deriveOnly = options.deriveOnly === 'active-entries' ? 'active-entries' : null;
  const listed = options.listed && typeof options.listed === 'object' ? options.listed : null;
  const listDir = (key, directory, active) => {
    const provided = listed ? listed[key] : undefined;
    if (Array.isArray(provided)) {
      return provided.filter((name) => typeof name === 'string'
        && name !== '.gitkeep'
        && (active || name.endsWith('.md')));
    }
    return listFiles(directory, active);
  };
  if (!fs.existsSync(mailboxRoot)) {
    return {
      machine: machine?.id ?? null,
      chains: [],
      blockingCount: 0,
      hasBlockingAbnormal: false,
      problems: [{ code: 'CHAIN_MAILBOX_MISSING', detail: `信箱域目录不存在：${mailboxRoot}（未初始化或目录被移动）` }],
      warnings: [],
      archiveWarnings: [],
      ...(options.includeTerminalBases === true ? { terminalBases: [] } : {}),
    };
  }

  const ingest = (kind, area, name) => {
    const label = `${kind}/${name}`;
    // 活跃区无法解析 = 致命问题；归档区无法解析 = 仅审计提示（不阻断、不计入 --strict）
    const reject = (detail) => {
      if (area === 'active') {
        if (!problems.some((problem) => problem.detail.startsWith(label))) {
          problems.push({ code: 'CHAIN_UNPARSED_FILE', detail });
        }
      } else if (!archiveWarnings.some((warning) => warning.detail.startsWith(label))) {
        archiveWarnings.push({ code: 'CHAIN_ARCHIVE_UNPARSED_FILE', base: null, detail: `${detail}（归档区，仅审计）` });
      }
    };
    if (kind === 'task') {
      const notice = parseNoticeFilename(name, config, machine);
      if (notice) {
        notices.push({ ...notice, area });
        return;
      }
    }
    let entry;
    try {
      entry = parseMailboxFilename(name, config, machine);
    } catch (error) {
      entry = null;
      reject(`${label}: ${error.message}`);
    }
    if (!entry || entry.kind !== kind) {
      reject(`${label} 不符合信箱命名，未被任何链收录`);
      return;
    }
    if (!chains.has(entry.base)) chains.set(entry.base, { base: entry.base, entries: [] });
    const record = { ...entry, kind, area, roleProblems: mailboxRoleProblems(entry, config, machine) };
    chains.get(entry.base).entries.push(record);
    if (kind === 'task') tasks.push(record);
  };

  for (const kind of ['task', 'report']) {
    for (const name of listDir(`${kind}Active`, path.join(mailboxRoot, kind), true)) ingest(kind, 'active', name);
    for (const name of listDir(`${kind}Archived`, path.join(mailboxRoot, kind, 'archive'))) ingest(kind, 'archived', name);
  }
  const noticeValidation = validateNoticeSet(notices, tasks, config, machine);
  for (const problem of noticeValidation.problems) {
    const label = `task/${problem.entry.name}`;
    const detail = `${label}: ${problem.detail}`;
    if (problem.entry.area === 'active') {
      problems.push({ code: 'CHAIN_NOTICE_INVALID', detail });
    } else {
      archiveWarnings.push({ code: 'CHAIN_ARCHIVE_NOTICE_INVALID', base: problem.entry.base, detail: `${detail}（归档区，仅审计）` });
    }
  }

  const terminalBases = options.includeTerminalBases === true
    ? computeTerminalBases(chains.values())
    : null;
  const results = [];
  for (const chain of chains.values()) {
    if (deriveOnly === 'active-entries'
        && !chain.entries.some((entry) => entry.area === 'active')) continue;
    const derived = deriveChain(chain, coordinator);
    results.push({ ...derived, entries: chain.entries });
    if (derived.archiveNotes?.length > 0) {
      const pureArchived = !chain.entries.some((entry) => entry.area === 'active');
      archiveWarnings.push({
        code: 'CHAIN_ARCHIVE_INCONSISTENT',
        base: derived.base,
        detail: `${derived.base}${pureArchived ? '（纯归档链）' : '（活跃链的归档历史）'}存在历史不一致，不影响当前调度与门禁：${derived.archiveNotes.join('；')}`,
      });
    }
  }
  results.sort((a, b) => a.base.localeCompare(b.base));
  const blockingCount = results.filter((chain) => chain.blocking).length;
  return {
    chains: results,
    blockingCount,
    hasBlockingAbnormal: blockingCount > 0,
    problems,
    warnings: [],
    archiveWarnings,
    ...(terminalBases !== null ? { terminalBases } : {}),
  };
}

function deriveChain(chain, coordinator) {
  const errors = [];        // 致命：至少涉及一个活跃条目
  const archiveNotes = [];  // 非致命：只涉及归档条目（历史不一致，仅审计）
  const { base, entries } = chain;
  const isActive = (entry) => entry.area === 'active';
  const anyActive = entries.some(isActive);
  const record = (involvesActive, message) => ((anyActive && involvesActive) ? errors : archiveNotes).push(message);
  const tasks = entries.filter((entry) => entry.kind === 'task').sort(compareTaskVersions);
  const reports = entries.filter((entry) => entry.kind === 'report').sort(compareTaskVersions);
  const sameVersion = (left, right) => left.round === right.round
    && left.revision === right.revision && left.lifecycle === right.lifecycle;

  for (const report of reports) {
    const task = tasks.find((item) => sameVersion(item, report));
    if (!task) {
      record(isActive(report), `report ${report.name} 没有对应版本的任务书`);
    } else if (task.to !== report.from) {
      record(isActive(report) || isActive(task),
        `report ${report.name} 的发送方 ${report.from} 与任务执行者 ${task.to} 不一致`);
    }
  }
  const byKey = new Map();
  for (const entry of entries) {
    const key = `${entry.kind}:${entry.round}:${entry.revision}:${entry.lifecycle}`;
    if (byKey.has(key)) {
      const other = byKey.get(key);
      record(isActive(entry) || isActive(other), `任务版本重复：${other.name} 与 ${entry.name}`);
    }
    byKey.set(key, entry);
    for (const problem of entry.roleProblems ?? []) record(isActive(entry), `${entry.name}: ${problem}`);
  }

  const currentTask = tasks.at(-1) ?? null;
  const maxTaskRound = currentTask?.round ?? null;
  if (!currentTask) {
    record(anyActive, '链内没有任何任务书');
  } else {
    // 轮次缺号分级：只有「链内确有归档任务书、且缺口低于链内最小轮次」的历史前置缺口才仅审计；
    // 其余缺口（纯活跃链的任意缺口、归档与活跃之间的编号跳跃）一律致命。逐轮全报，不掩盖。
    const archivedTaskCount = tasks.filter((entry) => !isActive(entry)).length;
    const minAnyRound = Math.min(...tasks.map((entry) => entry.round));
    for (let round = 0; round <= maxTaskRound; round += 1) {
      const roundTasks = tasks.filter((entry) => entry.round === round);
      if (roundTasks.length === 0) {
        const preHistory = archivedTaskCount > 0 && round < minAnyRound;
        record(!preHistory, `任务书轮次缺号：缺第 ${round} 轮（最高第 ${maxTaskRound} 轮）`);
        continue;
      }
      const maxRevision = Math.max(...roundTasks.map((entry) => entry.revision));
      const roundHasActive = roundTasks.some(isActive);
      for (let revision = 0; revision <= maxRevision; revision += 1) {
        if (!roundTasks.some((entry) => entry.revision === revision)) {
          record(roundHasActive, `任务书修订缺号：R${round} 缺 v${revision}`);
          break;
        }
      }
    }
    for (const task of tasks) {
      if (task.lifecycle !== 'cancel_requested') continue;
      const baseTask = tasks.find((entry) => entry.round === task.round
        && entry.revision === task.revision && entry.lifecycle === 'active');
      if (!baseTask) {
        record(isActive(task),
          `取消任务书 ${task.name} 缺少同版本基础任务书（R${task.round}v${task.revision}，活跃或归档均可）`);
      }
    }
  }

  const active = entries.filter(isActive);
  const activeTaskRecipients = new Set(active.filter((entry) => entry.kind === 'task').map((entry) => entry.to));
  if (activeTaskRecipients.size > 1) {
    errors.push(`同基名活跃任务书指向多个执行者收件人：${[...activeTaskRecipients].sort().join('、')}（撤回/改派须先归档前一执行者链，禁止同基名多执行者活跃并存）`);
  }
  const activeTask = currentTask?.area === 'active' ? currentTask : null;
  const currentReports = currentTask
    ? reports.filter((entry) => entry.round === currentTask.round && entry.revision === currentTask.revision)
    : [];
  const activeReport = currentReports.find((entry) => entry.area === 'active'
    && entry.lifecycle === currentTask?.lifecycle) ?? null;
  const activeOrdinaryReport = currentReports.find((entry) => entry.area === 'active'
    && entry.lifecycle === 'active') ?? null;
  const staleReport = currentTask ? active.find((entry) => entry.kind === 'report'
    && entry.round === currentTask.round && entry.revision < currentTask.revision) : null;
  const result = {
    base,
    coordinator,
    currentRound: maxTaskRound,
    currentRevision: currentTask?.revision ?? null,
    version: currentTask ? taskVersionLabel(currentTask) : null,
  };
  const withNotes = (value) => ({
    ...value,
    blocking: value.status === '异常',
    ...(archiveNotes.length > 0 ? { archiveNotes } : {}),
  });
  if (errors.length > 0) return withNotes({ ...result, status: '异常', errors });
  if (active.length === 0) {
    return withNotes({
      ...result,
      status: currentTask?.lifecycle === 'cancel_requested' ? '已取消' : '归档完成',
    });
  }
  if (activeTask?.lifecycle === 'cancel_requested') {
    if (activeOrdinaryReport) {
      return withNotes({ ...result, status: '取消与报告竞争', assignee: activeOrdinaryReport.from });
    }
    if (activeReport) return withNotes({ ...result, status: '已取消', assignee: activeReport.from });
    return withNotes({ ...result, status: '取消待确认', assignee: activeTask.to });
  }
  if (!activeTask && currentTask) {
    return withNotes({
      ...result,
      status: '异常',
      errors: [`当前版本 ${taskVersionLabel(currentTask)} 已归档，但活跃区残留旧版本文件：${active.map((entry) => entry.name).join('、')}`],
    });
  }
  if (activeReport) return withNotes({ ...result, status: '待复审', assignee: activeReport.from });
  if (staleReport) return withNotes({ ...result, status: '待复审·版本落后', assignee: staleReport.from });
  if (activeTask) {
    const hadEarlierReport = reports.some((entry) => entry.round < activeTask.round);
    return withNotes({
      ...result,
      status: activeTask.round > 0 && hadEarlierReport ? '返工中' : '待实施',
      assignee: activeTask.to,
    });
  }
  return withNotes({ ...result, status: '异常', errors: ['活跃区只有非当前版本残留文件'] });
}

function formatScope(result, showMachine, options = {}) {
  const legacyDetail = options.legacyDetail === true;
  const selectedBase = options.selectedBase ?? null;
  const compactWarnings = legacyDetail ? options.compactWarnings === true : true;
  const lines = [];
  if (showMachine) lines.push(`[${result.machine ?? '本机'}]`);
  let foldedArchiveChains = 0;
  for (const chain of result.chains) {
    const hasActive = Array.isArray(chain.entries) && chain.entries.some((entry) => entry.area === 'active');
    if (!legacyDetail && !hasActive && chain.base !== selectedBase) {
      foldedArchiveChains += 1;
      continue;
    }
    const assignee = chain.assignee ? ` → ${chain.assignee}` : '';
    const version = chain.version ?? (chain.currentRound === null ? '无任务书' : `R${chain.currentRound}`);
    lines.push(`${chain.status.padEnd(4, '　')} ${chain.base}（${version}）${assignee}`);
    for (const error of chain.errors ?? []) lines.push(`    ! ${error}`);
  }
  if (!legacyDetail && foldedArchiveChains > 0) {
    lines.push(`（纯归档链 ${foldedArchiveChains} 条已折叠；全量列表用 --json）`);
  }
  for (const problem of result.problems) {
    lines.push(`! ${problem.code}: ${problem.detail}`);
  }
  for (const warning of result.warnings ?? []) {
    lines.push(`~ ${warning.code}: ${warning.detail}`);
  }
  const archiveWarnings = result.archiveWarnings ?? [];
  if (compactWarnings && archiveWarnings.length > 0) {
    const hint = legacyDetail ? '去掉 --compact-warnings 查看明细' : '明细用 --json 查看全量';
    lines.push(`~ CHAIN_ARCHIVE_SUMMARY: 共 ${archiveWarnings.length} 条归档审计提示（${hint}）`);
  } else {
    for (const warning of archiveWarnings) {
      lines.push(`~ ${warning.code}: ${warning.detail}`);
    }
  }
  if (result.chains.length === 0) lines.push('（信箱为空）');
  return lines.join('\n');
}

function arg(args, name, fallback = null) {
  // 两种形式等价支持：--name value 与 --name=value（内联形式曾静默失效，R6 P1）
  const inline = `--${name}=`;
  const inlineEntry = args.find((item) => item.startsWith(inline));
  if (inlineEntry !== undefined) return inlineEntry.slice(inline.length);
  const index = args.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = args[index + 1];
  // 缺值或下一个是另一个 flag：视为未提供，绝不让 'undefined'/flag 混进过滤条件
  if (value === undefined || value.startsWith('--')) return fallback;
  return value;
}

const KNOWN_FLAGS = new Set([
  '--config', '--mailbox-root', '--machine', '--chain', '--json', '--active', '--compact-warnings',
]);

/** 未知参数 fail-closed：拼错的过滤参数曾静默退化为全量视图（R8 P1）。 */
function assertKnownFlags(args) {
  for (const item of args) {
    if (!item.startsWith('--')) continue;
    const name = item.includes('=') ? item.slice(0, item.indexOf('=')) : item;
    if (!KNOWN_FLAGS.has(name)) {
      fail('CHAIN_BAD_ARGS', `未知参数：${item}（可用：${[...KNOWN_FLAGS].join(' ')}）`);
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  assertKnownFlags(args);
  if (args.some((item) => item.startsWith('--active=') || item.startsWith('--compact-warnings='))) {
    fail('CHAIN_BAD_ARGS', '--active 与 --compact-warnings 不接受赋值参数');
  }
  const compactWarnings = args.includes('--compact-warnings');
  if (compactWarnings && args.includes('--json')) {
    fail('CHAIN_BAD_ARGS', '--compact-warnings 仅支持文本输出（--json 始终保留全量 archiveWarnings）');
  }
  const onlyActive = args.includes('--active');
  const explicitPath = arg(args, 'config');
  // 先定位主工作树，再以主仓为锚加载配置（仓外运行也能读到 teamwork.config.json）。
  let mainRoot = null;
  try {
    const { spawnSync } = await import('node:child_process');
    const listed = spawnSync('git', ['worktree', 'list', '--porcelain'], { encoding: 'utf8', windowsHide: true });
    const mainLine = listed.status === 0
      ? listed.stdout.split(/\r?\n/).find((line) => line.startsWith('worktree '))
      : null;
    if (mainLine) mainRoot = path.resolve(mainLine.slice('worktree '.length));
  } catch { /* 不在 git 仓内：退回默认配置与相对信箱 */ }
  const config = loadTeamworkConfig({ mainRoot, explicitPath });
  // --mailbox-root / --machine 的域解析与 roadmap 工具共用同一实现（lib/mailbox-scopes.mjs）
  const onlyMachine = arg(args, 'machine');
  const resolved = resolveMailboxScopes(config, {
    mainRoot,
    mailboxRoot: arg(args, 'mailbox-root'),
    onlyMachine,
  });
  if (!resolved.scopes) fail('CHAIN_MACHINE_NOT_FOUND', resolved.unknownMachine);
  const localMachine = machineForHost(config);
  const scopes = resolved.scopes.map(({ machine, dir }) => {
    const result = collectChains(dir, config, machine);
    if (!onlyMachine && localMachine && machine.id !== localMachine.id) {
      const peerMissing = result.problems.filter((problem) => problem.code === 'CHAIN_MAILBOX_MISSING');
      if (peerMissing.length > 0) {
        result.problems = result.problems.filter((problem) => problem.code !== 'CHAIN_MAILBOX_MISSING');
        result.warnings.push(...peerMissing.map((problem) => ({
          code: 'CHAIN_PEER_MAILBOX_MISSING',
          detail: `他机域尚未初始化或尚未同步：${dir}（不影响本机链状态）`,
        })));
      }
    }
    return { machine: machine.id, ...result };
  });
  const only = arg(args, 'chain') || null;
  if (only !== null) {
    for (const scope of scopes) {
      scope.chains = scope.chains.filter((chain) => chain.base === only);
      scope.blockingCount = scope.chains.filter((chain) => chain.blocking).length;
      scope.hasBlockingAbnormal = scope.blockingCount > 0;
      scope.archiveWarnings = (scope.archiveWarnings ?? []).filter((warning) => warning.base === only);
    }
  }
  if (onlyActive) {
    for (const scope of scopes) {
      scope.chains = scope.chains.filter((chain) => Array.isArray(chain.entries)
        && chain.entries.some((entry) => entry.area === 'active'));
      scope.blockingCount = scope.chains.filter((chain) => chain.blocking).length;
      scope.hasBlockingAbnormal = scope.blockingCount > 0;
    }
  }
  if (only !== null && !scopes.some((scope) => scope.chains.length > 0)) {
    fail('CHAIN_NOT_FOUND', `没有链：${only}`);
  }
  if (args.includes('--json')) {
    console.log(JSON.stringify({ scopes }, null, 2));
  } else {
    console.log(scopes
      .map((scope) => formatScope(scope, onlyMachine === null && scopes.length > 1, {
        legacyDetail: onlyActive,
        compactWarnings,
        selectedBase: only,
      }))
      .join('\n\n'));
  }
  const hasError = scopes.some((scope) =>
    scope.chains.some((chain) => chain.blocking) || scope.problems.length > 0);
  return hasError ? 1 : 0;
}

if (isMainModule(import.meta.url)) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      console.error(`chain_status_error=${error.code ?? 'CHAIN_STATUS_FAILED'}`);
      console.error(String(error.message ?? error));
      process.exitCode = 1;
    },
  );
}
