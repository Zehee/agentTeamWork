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
//     第一个词表锚（与 mailbox-watch 同语义）；链身份 = 去掉末尾 R<数字> 的基名，
//     最高 R 轮为当前轮；任务移交（换执行者）不改变链身份。
//   - 状态分两层：chainStatus 表达任务链推导（待派发/待实施/返工中/待复审/
//     归档完成/异常）；活跃文件存在 ≠ 验收通过（待复审就是待复审）。
//   - 同轮重复、活跃/归档当前轮双挂、轮次非法（缺号、report 无对应 task）、
//     报告轮次高于任务书轮次、@非本域名册成员 一律显式异常并非零退出。
//     同轮任务书与报告同在活跃区 = 待复审（正常形态，不是冲突）。
//
// 用法：
//   node chain-status.mjs [--config <path>] [--mailbox-root <dir>] [--json]
//   node chain-status.mjs --machine <机器域id>   只看一个机器域
//   node chain-status.mjs --chain <基名>         只看一条链
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  coordinatorOf,
  loadTeamworkConfig,
  machineForHost,
} from './lib/teamwork-config.mjs';
import { resolveMailboxScopes } from './lib/mailbox-scopes.mjs';

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function chainNameRe(config, machine = null) {
  const scope = machine ?? { agents: config.agents };
  const ids = scope.agents.map((agent) => agent.id).map(escapeRegExp).join('|');
  return new RegExp(`^(task|report)-(.+?)-(${ids})@(${ids})\\.md$`);
}

const ROUND_RE = /^(.*)R(\d+)$/;

function splitRound(taskname) {
  const match = taskname.match(ROUND_RE);
  if (!match) return { base: taskname, round: 0 };
  return { base: match[1], round: Number(match[2]) };
}

function listMd(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name);
}

/** 扫描一个机器域信箱（活跃区 + 归档区），返回按链分组的分层结构。 */
export function collectChains(mailboxRoot, config, machine = null) {
  const re = chainNameRe(config, machine);
  const coordinator = coordinatorOf(config, machine).id;
  const problems = [];
  const chains = new Map();
  if (!fs.existsSync(mailboxRoot)) {
    return {
      machine: machine?.id ?? null,
      chains: [],
      problems: [{ code: 'CHAIN_MAILBOX_MISSING', detail: `信箱域目录不存在：${mailboxRoot}（未初始化或目录被移动）` }],
      warnings: [],
    };
  }

  const ingest = (kind, area, name) => {
    const match = name.match(re);
    if (!match) {
      // 非信箱命名文件：活跃区出现即提示（可能是放错位置的文件），归档区放过。
      if (area === 'active' && name !== '.gitkeep') {
        problems.push({ code: 'CHAIN_UNPARSED_FILE', detail: `${kind}/${name} 不符合信箱命名，未被任何链收录` });
      }
      return;
    }
    const [, , taskname, from, to] = match;
    const { base, round } = splitRound(taskname);
    if (!chains.has(base)) chains.set(base, { base, entries: [] });
    chains.get(base).entries.push({ kind, area, name, taskname, round, from, to });
  };

  for (const kind of ['task', 'report']) {
    for (const name of listMd(path.join(mailboxRoot, kind))) ingest(kind, 'active', name);
    for (const name of listMd(path.join(mailboxRoot, kind, 'archive'))) ingest(kind, 'archived', name);
  }

  const results = [];
  for (const chain of chains.values()) {
    results.push({ ...deriveChain(chain, coordinator), entries: chain.entries });
  }
  results.sort((a, b) => a.base.localeCompare(b.base));
  return { chains: results, problems, warnings: [] };
}

function deriveChain(chain, coordinator) {
  const errors = [];
  const { base, entries } = chain;

  // 结构校验：report 必须有同轮 task；同轮同 kind 不得重复（含活跃+归档重复）。
  const tasks = entries.filter((entry) => entry.kind === 'task');
  const reports = entries.filter((entry) => entry.kind === 'report');
  for (const report of reports) {
    if (!tasks.some((task) => task.round === report.round)) {
      errors.push(`report ${report.name} 没有对应的第 ${report.round} 轮任务书`);
    }
  }
  const byKey = new Map();
  for (const entry of entries) {
    const key = `${entry.kind}:${entry.round}`;
    if (byKey.has(key)) {
      errors.push(`第 ${entry.round} 轮 ${entry.kind} 重复：${byKey.get(key).name} 与 ${entry.name}`);
    }
    byKey.set(key, entry);
  }
  const maxTaskRound = tasks.length > 0 ? Math.max(...tasks.map((entry) => entry.round)) : null;
  if (maxTaskRound === null) {
    errors.push('链内没有任何任务书');
  } else {
    for (let round = 0; round <= maxTaskRound; round += 1) {
      if (!tasks.some((entry) => entry.round === round)) {
        errors.push(`任务书轮次缺号：缺第 ${round} 轮（最高第 ${maxTaskRound} 轮）`);
        break;
      }
    }
  }

  // 地址合法性：任务书只能本域主脑发出，报告只能发给本域主脑（与 mailbox-watch 同口径）
  for (const entry of entries) {
    if (entry.kind === 'task' && entry.from !== coordinator) {
      errors.push(`任务书 ${entry.name} 的发送方 ${entry.from} 不是本域主脑 ${coordinator}`);
    }
    if (entry.kind === 'report' && entry.to !== coordinator) {
      errors.push(`报告 ${entry.name} 的接收方 ${entry.to} 不是本域主脑 ${coordinator}`);
    }
  }

  const active = entries.filter((entry) => entry.area === 'active');
  const archived = entries.filter((entry) => entry.area === 'archived');
  // 当前轮 = 最高任务书轮次；活跃文件只按当前轮选取（打回后旧轮文件留活跃区是
  // 正常形态，不得让 readdir 顺序决定状态——P1-2）
  const activeTask = maxTaskRound === null ? null
    : active.find((entry) => entry.kind === 'task' && entry.round === maxTaskRound);
  const activeReport = maxTaskRound === null ? null
    : active.find((entry) => entry.kind === 'report' && entry.round === maxTaskRound);

  // 同轮任务书与报告同在活跃区是正常「待复审」形态（执行者交报告后任务书
  // 仍挂活跃区，待主脑复审合入后同批归档），不是冲突。
  if (activeTask && activeReport && activeReport.round > activeTask.round) {
    errors.push(`活跃报告轮次（${activeReport.round}）高于活跃任务书轮次（${activeTask.round}）——派单/归档顺序错误`);
  }

  // 当前轮 = 最高任务书轮次；当前轮文件不得同时出现在活跃区与归档区。
  if (maxTaskRound !== null) {
    for (const entry of active) {
      if (entry.round === maxTaskRound
          && archived.some((old) => old.kind === entry.kind && old.round === entry.round)) {
        errors.push(`当前轮 ${entry.name} 同时存在于活跃区与归档区`);
      }
    }
  }

  if (errors.length > 0) {
    return { base, status: '异常', coordinator, errors, currentRound: maxTaskRound };
  }

  // 状态推导（活跃区为准；全归档 = 归档完成）
  if (active.length === 0) {
    return { base, status: '归档完成', coordinator, currentRound: maxTaskRound };
  }
  if (activeReport) {
    return {
      base,
      status: '待复审',
      assignee: activeReport.from,
      coordinator,
      currentRound: maxTaskRound,
    };
  }
  if (activeTask) {
    // 有更低轮的报告（含归档）→ 本轮是返工轮
    const hadEarlierReport = reports.some((entry) => entry.round < activeTask.round);
    return {
      base,
      status: activeTask.round > 0 && hadEarlierReport ? '返工中' : '待实施',
      assignee: activeTask.to,
      coordinator,
      currentRound: maxTaskRound,
    };
  }
  return { base, status: '异常', coordinator, errors: ['活跃区只有非当前轮残留文件'], currentRound: maxTaskRound };
}

function formatScope(result, showMachine) {
  const lines = [];
  if (showMachine) lines.push(`[${result.machine ?? '本机'}]`);
  for (const chain of result.chains) {
    const assignee = chain.assignee ? ` → ${chain.assignee}` : '';
    lines.push(`${chain.status.padEnd(4, '　')} ${chain.base}（R${chain.currentRound}）${assignee}`);
    for (const error of chain.errors ?? []) lines.push(`    ! ${error}`);
  }
  for (const problem of result.problems) {
    lines.push(`! ${problem.code}: ${problem.detail}`);
  }
  for (const warning of result.warnings ?? []) {
    lines.push(`~ ${warning.code}: ${warning.detail}`);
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

const KNOWN_FLAGS = new Set(['--config', '--mailbox-root', '--machine', '--chain', '--json']);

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
  const only = arg(args, 'chain');
  if (only) {
    let found = false;
    for (const scope of scopes) {
      scope.chains = scope.chains.filter((chain) => chain.base === only);
      if (scope.chains.length > 0) found = true;
    }
    if (!found) fail('CHAIN_NOT_FOUND', `没有链：${only}`);
  }
  if (args.includes('--json')) {
    console.log(JSON.stringify({ scopes }, null, 2));
  } else {
    console.log(scopes.map((scope) => formatScope(scope, onlyMachine === null && scopes.length > 1)).join('\n\n'));
  }
  const hasError = scopes.some((scope) =>
    scope.chains.some((chain) => chain.status === '异常') || scope.problems.length > 0);
  return hasError ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      console.error(`chain_status_error=${error.code ?? 'CHAIN_STATUS_FAILED'}`);
      console.error(String(error.message ?? error));
      process.exitCode = 1;
    },
  );
}
