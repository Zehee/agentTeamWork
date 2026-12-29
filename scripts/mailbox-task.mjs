#!/usr/bin/env node
// mailbox-task.mjs · 主脑撤回（cancel）与归档（archive）原子计划 CLI（零依赖）
//
// 默认 dry-run 零写盘（文件与 git index 都不动）；--apply 才执行，执行前按当前磁盘状态重建计划核对新鲜度，
// 预检配对/无残留/目标不覆盖（主脑单写者前提下——archive/ 仅主脑写入——单次同卷原子 renameSync + 移动前紧邻复核目标不存在，无活跃/归档双份窗口），落盘后立即复核链状态，
// 移动/复核阶段任何失败逆序回滚。--stage 是落盘复核后的独立暂存步骤，必须配 --apply：用模拟后置精确路径
// （tracked 旧源删除 + 全部新目标）执行 `git add -A -- <精确路径>`（GIT_LITERAL_PATHSPECS=1），绝不全局 stage
// 或裸 `git add -u` 漏新归档路径。CLI 绝不执行 git commit。
//
// 归档顺序：先 report 再 task（消除孤儿报告窗口）→ 再按数值 sequence 升序归档 notices。
//
// 用法：
//   node mailbox-task.mjs cancel --task <基名> --to <执行者> --reason <原因> [--version R<n>v<m>] [--apply [--stage]]
//   node mailbox-task.mjs archive --task <基名> [--to <执行者>] [--version <label>] [--apply [--stage]]
//   公共参数：[--config <path>] [--machine <id>] [--mailbox-root <dir>]
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  coordinatorOf,
  isMainModule,
  loadTeamworkConfig,
  machineForHost,
  stripBom,
} from './lib/teamwork-config.mjs';
import { resolveMailboxScopes } from './lib/mailbox-scopes.mjs';
import {
  TASK_BASE_RE,
  compareTaskVersions,
  parseMailboxFilename,
  parseNoticeFilename,
  taskVersionLabel,
} from './lib/task-protocol.mjs';
import { collectChains } from './chain-status.mjs';

const BOOLEAN_FLAGS = new Set(['--apply', '--dry-run', '--stage']);
const VALUE_FLAGS = ['task', 'to', 'version', 'reason', 'config', 'machine', 'mailbox-root'];
const KNOWN_FLAGS = new Set([...BOOLEAN_FLAGS, ...VALUE_FLAGS.map((name) => `--${name}`)]);

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function arg(args, name, fallback = null) {
  const inlinePrefix = `--${name}=`;
  const inline = args.find((item) => item.startsWith(inlinePrefix));
  if (inline !== undefined) return inline.slice(inlinePrefix.length);
  const index = args.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) return fallback;
  return value;
}

function assertArgs(args) {
  for (const item of args) {
    if (!item.startsWith('--')) continue;
    const eq = item.indexOf('=');
    const name = eq >= 0 ? item.slice(0, eq) : item;
    if (!KNOWN_FLAGS.has(name)) fail('TASK_BAD_ARGS', `未知参数：${item}`);
    if (BOOLEAN_FLAGS.has(name) && eq >= 0) fail('TASK_BAD_ARGS', `布尔参数不接受取值：${item}`);
    if (eq >= 0 && item.slice(eq + 1) === '') fail('TASK_BAD_ARGS', `参数不允许空内联值：${name}`);
  }
  for (const name of VALUE_FLAGS) {
    const index = args.indexOf(`--${name}`);
    if (index >= 0 && (!args[index + 1] || args[index + 1].startsWith('--'))) {
      fail('TASK_BAD_ARGS', `--${name} 需要非空值`);
    }
  }
  if (args.includes('--apply') && args.includes('--dry-run')) {
    fail('TASK_BAD_ARGS', '--apply 与 --dry-run 互斥（默认即 dry-run）');
  }
  if (args.includes('--stage') && !args.includes('--apply')) {
    fail('TASK_BAD_ARGS', '--stage 必须搭配 --apply（dry-run 绝不改 git 索引）');
  }
}

export function versionPart(round, revision, lifecycle = 'active') {
  return `${round > 0 ? `R${round}` : ''}${revision > 0 ? `-v${revision}` : ''}`
    + `${lifecycle === 'cancel_requested' ? '-cancel' : ''}`;
}

export function fileNameFor(kind, base, round, revision, lifecycle, from, to) {
  return `${kind}-${base}${versionPart(round, revision, lifecycle)}-${from}@${to}.md`;
}

function parseVersionLabel(text) {
  const match = /^R(0|[1-9]\d*)v(0|[1-9]\d*)(-cancel)?$/.exec(text ?? '');
  if (!match) fail('TASK_BAD_ARGS', `--version 需形如 R0v0 或 R1v2-cancel（无前导零）：${text}`);
  const round = Number(match[1]);
  const revision = Number(match[2]);
  if (!Number.isSafeInteger(round) || !Number.isSafeInteger(revision)) {
    fail('TASK_BAD_ARGS', `--version 数值超出范围：${text}`);
  }
  return { round, revision, lifecycle: match[3] ? 'cancel_requested' : 'active' };
}

function assertBase(value) {
  if (typeof value !== 'string' || !TASK_BASE_RE.test(value) || value.endsWith('-cancel') || value.endsWith('-notice')) {
    fail('TASK_BAD_ARGS', `--task 必须是纯任务基名（小写字母/数字/连字符，不带 R/v/-cancel/-notice）：${value}`);
  }
  return value;
}

function listDir(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name !== '.gitkeep')
    .map((entry) => entry.name);
}

function scanTyped(dir, config, machine, kind) {
  const out = [];
  for (const name of listDir(dir)) {
    let entry;
    try {
      entry = parseMailboxFilename(name, config, machine);
    } catch {
      continue;
    }
    if (!entry || entry.kind !== kind) continue;
    out.push({ ...entry, file: path.join(dir, name) });
  }
  return out;
}

function scanNotices(dir, config, machine) {
  const out = [];
  for (const name of listDir(dir)) {
    const notice = parseNoticeFilename(name, config, machine);
    if (notice) out.push({ ...notice, file: path.join(dir, name) });
  }
  return out;
}

function toRepoRel(mainRoot, absPath) {
  const rel = path.relative(mainRoot, absPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

function readTrackedFiles(mainRoot) {
  const ls = spawnSync('git', ['ls-files', '-z'], { cwd: mainRoot, encoding: 'utf8', windowsHide: true });
  if (ls.status !== 0) return null;
  return new Set((ls.stdout ?? '').split('\0').filter(Boolean));
}

function makeGitPlan(mainRoot, moves, createdPaths) {
  const tracked = readTrackedFiles(mainRoot);
  if (!tracked) return { gitAddPaths: [], gitAddCommand: null, gitPlanError: 'git ls-files 读取索引失败' };
  const allTargets = [...createdPaths, ...moves.map((item) => item.to)];
  const allFroms = moves.map((item) => item.from);
  const targetsRel = allTargets.map((item) => toRepoRel(mainRoot, item));
  const inside = [...targetsRel, ...allFroms.map((item) => toRepoRel(mainRoot, item))].every(Boolean);
  const fromTrackedRel = allFroms
    .map((item) => toRepoRel(mainRoot, item))
    .filter((rel) => rel !== null && tracked.has(rel));
  const effective = [...new Set([...fromTrackedRel, ...targetsRel.filter(Boolean)])];
  return {
    // 模拟「移动完成后」的精确暂存集合：仅包含 tracked 旧路径删除与所有新落点；不含未跟踪即被移走的旧源路径。
    gitAddPaths: inside ? effective : allTargets.concat(allFroms),
    gitAddCommand: inside
      ? { cwd: mainRoot, argv: ['git', 'add', '-A', '--', ...effective], env: { GIT_LITERAL_PATHSPECS: '1' } }
      : null,
  };
}

function setMetadataField(lines, label, renderedValue) {
  const prefix = `- ${label}：`;
  const index = lines.findIndex((line) => line.startsWith(prefix));
  if (index >= 0) {
    lines[index] = `${prefix}${renderedValue}`;
    return false;
  }
  return true;
}

export function renderCancelContent(sourceText, { orig, round, revision, reason }) {
  const lines = stripBom(sourceText).replace(/\r\n/g, '\n').split('\n');
  const missing = [];
  const fields = [
    ['任务版本', `\`${taskVersionLabel({ round, revision, lifecycle: 'cancel_requested' })}\``],
    ['替代版本', `\`${taskVersionLabel(orig)}\``],
    ['修订原因', '主脑撤回任务（-cancel）'],
    ['执行影响', '停止实施与新增验收，保留现场并提交取消回执'],
    ['取消原因', reason],
  ];
  for (const [label, value] of fields) {
    if (setMetadataField(lines, label, value)) missing.push(`- ${label}：${value}`);
  }
  if (missing.length > 0) {
    const insertAt = lines[0]?.startsWith('# ') ? 1 : 0;
    const block = [...(lines[insertAt] === '' ? [] : ['']), ...missing];
    lines.splice(insertAt, 0, ...block);
  }
  let text = lines.join('\n').replace(/\n*$/, '\n');
  if (!text.includes('## 取消执行要求')) {
    text += [
      '',
      '## 取消执行要求',
      '',
      '- 停止要求：立即停止本任务后续实现与新测试写入，不再推进原验收目标。',
      '- 现场处理：保留任务分支、已提交内容与现场文件，不自行清理、换基或删除证据。',
      '- 回执要求：执行者核对当前 -cancel 任务文件名版本后，提交同版本取消回执报告（report 文件名带对应 -cancel 后缀），主脑复核归档。',
    ].join('\n') + '\n';
  }
  return text;
}

function findScope(config, mainRoot, args) {
  const explicitMachine = arg(args, 'machine', null);
  const localMachine = machineForHost(config);
  const machineId = explicitMachine ?? localMachine?.id ?? null;
  const resolved = resolveMailboxScopes(config, {
    mainRoot,
    mailboxRoot: arg(args, 'mailbox-root', null),
    onlyMachine: machineId,
  });
  if (!resolved.scopes) fail('TASK_MACHINE_NOT_FOUND', resolved.unknownMachine);
  if (resolved.scopes.length !== 1) fail('TASK_MACHINE_REQUIRED', '无法唯一确定本机信箱域——请显式传 --machine <机器id>');
  return resolved.scopes[0];
}

function escapeRegExpLocal(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function problemRelatesToBase(detail, base, config = null, machine = null) {
  const text = String(detail ?? '');
  const labelToken = text.split(/[\s:：]/, 1)[0] ?? '';
  const slash = labelToken.indexOf('/');
  if (slash <= 0) return false;
  const kind = labelToken.slice(0, slash);
  const name = labelToken.slice(slash + 1);
  if (kind !== 'task' && kind !== 'report') return false;
  try {
    if (kind === 'task') {
      const notice = parseNoticeFilename(name, config, machine);
      if (notice) return notice.base === base;
    }
    const entry = parseMailboxFilename(name, config, machine);
    if (entry) return entry.kind === kind && entry.base === base;
  } catch { /* 版本段非法等解析失败时走下方词表锚定正则 */ }
  const scope = machine ?? (config ? { agents: config.agents } : null);
  const ids = (scope?.agents ?? []).map((agent) => agent?.id).filter((id) => typeof id === 'string' && id.length > 0)
    .sort((left, right) => right.length - left.length).map(escapeRegExpLocal);
  const escBase = escapeRegExpLocal(base);
  // 回退放宽非法版本段（R0/R01/-v0/R1v0 等）与 notice 尾缀（-notice1/-noticeX），仍以词表 agent 或单段发件人边界防误伤相邻基名
  const ver = '(?:R\\d*-?v?\\d*)?(?:-v\\d+)?(?:-cancel)*';
  const noticeTail = '(?:-notice[0-9A-Za-z]*)?';
  const bareRe = new RegExp(`^${kind}-${escBase}${ver}${noticeTail}\\.md$`);
  if (bareRe.test(name)) return true;
  if (ids.length === 0) return false;
  const agentAlt = ids.join('|');
  const fullRe = new RegExp(`^${kind}-${escBase}${ver}-(?:${agentAlt}|[^-@/\\s]+)@(?:${agentAlt}|[^@/\\s]+)\\.md$`);
  return fullRe.test(name);
}

function collectedBaseProblems(collected, dir, config, machine, base) {
  const direct = (collected.problems ?? []).filter((problem) => problemRelatesToBase(problem.detail, base, config, machine));
  if (direct.length > 0) return direct;
  // 兜底：该基名关联的活跃 notice 校验失败可能 detail 格式变化时，按活跃 notice 名再匹配一次
  const names = scanNotices(path.join(dir, 'task'), config, machine)
    .filter((notice) => notice.base === base).map((notice) => `task/${notice.name}:`);
  return (collected.problems ?? []).filter((problem) => problem.code === 'CHAIN_NOTICE_INVALID'
    && names.some((label) => String(problem.detail ?? '').startsWith(label)));
}

export function buildCancelPlan({ mainRoot, dir, config, machine, args }) {
  const collected = collectChains(dir, config, machine);
  const base = assertBase(arg(args, 'task'));
  const to = arg(args, 'to');
  const rawReason = arg(args, 'reason');
  const reason = (rawReason ?? '').trim();
  if (!reason || /[\r\n]/.test(reason)) fail('TASK_BAD_ARGS', 'cancel 必须提供单行非空 --reason <取消原因>');
  const targetAgent = (machine.agents ?? []).find((agent) => agent.id === to);
  if (!targetAgent || targetAgent.role !== 'executor') fail('TASK_BAD_ARGS', `--to 必须是本机名册中的执行者：${to}`);
  const coordinator = coordinatorOf(config, machine);
  const taskDir = path.join(dir, 'task');
  const reportDir = path.join(dir, 'report');
  const activeTasks = scanTyped(taskDir, config, machine, 'task');
  const existingCancel = activeTasks.filter((entry) => entry.base === base && entry.lifecycle === 'cancel_requested');
  if (existingCancel.length > 0) {
    fail('TASK_ALREADY_CANCELLED', `该链已有活跃撤回文件：${existingCancel.map((item) => item.name).join(', ')}`);
  }
  const versionFilter = arg(args, 'version') ? parseVersionLabel(arg(args, 'version')) : null;
  if (versionFilter?.lifecycle === 'cancel_requested') fail('TASK_BAD_ARGS', 'cancel 的 --version 用于指定被撤回的原普通版本，不能带 -cancel 后缀');
  const candidates = activeTasks.filter((entry) => entry.base === base && entry.to === to
    && entry.lifecycle === 'active' && entry.from === coordinator.id
    && (!versionFilter || (entry.round === versionFilter.round && entry.revision === versionFilter.revision)))
    .sort((left, right) => compareTaskVersions(left, right));
  if (candidates.length === 0) fail('TASK_ACTIVE_NOT_FOUND', `没有找到基名为 ${base}、发给 ${to} 的活跃普通任务书`);
  if (candidates.length > 1) {
    fail('TASK_ACTIVE_AMBIGUOUS', `同一链存在多个活跃任务文件，请先人工核处再撤回：${candidates.map((item) => item.name).join(', ')}`);
  }
  const orig = candidates[0];
  // 任意活跃报告（含旧版本/低 v 报告）都会使 cancel 后出现活跃残留或竞争，一律在写盘前拒绝。
  const baseProblems = collectedBaseProblems(collected, dir, config, machine, base);
  if (baseProblems.length > 0) {
    fail('TASK_BASE_PROBLEM', `该基名存在活跃未解析/notice 异常文件，撤回前须先人工清理：${baseProblems.map((item) => item.detail).join('；')}`);
  }
  const activeReports = scanTyped(reportDir, config, machine, 'report').filter((entry) => entry.base === base);
  if (activeReports.length > 0) {
    fail('TASK_REPORT_CONFLICT',
      `该链仍有活跃报告（${activeReports.map((item) => item.name).join(', ')}），撤回会造成取消与报告竞争或活跃残留——请先复审/归档报告或人工裁决`);
  }

  const cancelName = fileNameFor('task', base, orig.round, orig.revision, 'cancel_requested', coordinator.id, orig.to);
  const cancelPath = path.join(taskDir, cancelName);
  if (fs.existsSync(cancelPath)) fail('TASK_TARGET_EXISTS', `目标取消文件已存在：${cancelPath}`);
  const archiveOrigPath = path.join(taskDir, 'archive', orig.name);
  if (fs.existsSync(archiveOrigPath)) fail('TASK_TARGET_EXISTS', `归档目标已存在（不覆盖）：${archiveOrigPath}`);

  const content = renderCancelContent(fs.readFileSync(orig.file, 'utf8'), {
    orig, round: orig.round, revision: orig.revision, reason,
  });
  const moved = [{ from: orig.file, to: archiveOrigPath }];
  const created = [{ file: cancelPath, content, receiptReportName: fileNameFor('report', base, orig.round, orig.revision, 'cancel_requested', orig.to, coordinator.id) }];
  const git = makeGitPlan(mainRoot, moved, created.map((item) => item.file));
  return {
    command: 'cancel',
    base,
    chain: base,
    coordinator: coordinator.id,
    assignee: orig.to,
    taskVersion: taskVersionLabel({ round: orig.round, revision: orig.revision, lifecycle: 'cancel_requested' }),
    cancelledVersion: taskVersionLabel(orig),
    reason,
    created,
    moved,
    noticesArchived: [],
    rebuildSpec: { command: 'cancel', base, to, version: arg(args, 'version') ?? null, reason },
    ...git,
  };
}

export function buildArchivePlan({ mainRoot, dir, config, machine, args }) {
  const base = assertBase(arg(args, 'task'));
  const toFilter = arg(args, 'to');
  const versionFilter = arg(args, 'version') ? parseVersionLabel(arg(args, 'version')) : null;
  const collected = collectChains(dir, config, machine);
  const chain = collected.chains.find((item) => item.base === base);
  if (!chain) fail('ARCHIVE_CHAIN_NOT_FOUND', `链不存在：${base}`);
  if (chain.blocking || chain.status === '异常') {
    fail('ARCHIVE_CHAIN_ABNORMAL', `链存在活跃异常，拒绝归档：${(chain.errors ?? []).join('；')}`);
  }
  if (chain.status !== '待复审' && chain.status !== '已取消') {
    fail('ARCHIVE_NOT_READY', `当前链状态为「${chain.status}」：普通任务须处于待复审，撤回任务须取得取消回执（已取消）后才能归档`);
  }

  const taskDir = path.join(dir, 'task');
  const reportDir = path.join(dir, 'report');
  const activeNotices = scanNotices(taskDir, config, machine)
    .filter((notice) => notice.base === base)
    .sort((left, right) => left.sequence - right.sequence || left.name.localeCompare(right.name));
  const baseProblems = collectedBaseProblems(collected, dir, config, machine, base);
  if (baseProblems.length > 0) {
    fail('ARCHIVE_ACTIVE_PROBLEM',
      `该基名存在活跃异常文件（无效 notice 或无法解析的活跃文件），归档会把异常隐藏或留下活跃残留——先人工修复：${baseProblems.map((item) => item.detail).join('；')}`);
  }

  const allActiveTasks = scanTyped(taskDir, config, machine, 'task').filter((entry) => entry.base === base);
  const allActiveReports = scanTyped(reportDir, config, machine, 'report').filter((entry) => entry.base === base);
  const selectedTasks = allActiveTasks.filter((entry) => (!toFilter || entry.to === toFilter)
    && (!versionFilter || (entry.round === versionFilter.round
      && entry.revision === versionFilter.revision && entry.lifecycle === versionFilter.lifecycle)));
  if (selectedTasks.length !== 1 || allActiveTasks.length !== 1) {
    fail('ARCHIVE_ACTIVE_AMBIGUOUS',
      `归档要求该基名在活跃区只有唯一目标任务书且无残留：匹配=${selectedTasks.length}，活跃总数=${allActiveTasks.length}（${allActiveTasks.map((item) => item.name).join(', ')}）`);
  }
  const task = selectedTasks[0];
  const matchedReports = allActiveReports.filter((entry) => entry.round === task.round
    && entry.revision === task.revision && entry.lifecycle === task.lifecycle
    && entry.from === task.to && entry.to === task.from);
  if (matchedReports.length !== 1 || allActiveReports.length !== 1) {
    fail('ARCHIVE_PAIR_INVALID',
      `任务书与报告必须精确同版本配对且无多余活跃报告：任务 ${task.name}，匹配报告=${matchedReports.length}，活跃报告总数=${allActiveReports.length}（${allActiveReports.map((item) => item.name).join(', ')}）`);
  }
  const report = matchedReports[0];

  const archiveTaskPath = path.join(taskDir, 'archive', task.name);
  const archiveReportPath = path.join(reportDir, 'archive', report.name);
  for (const target of [archiveReportPath, archiveTaskPath]) {
    if (fs.existsSync(target)) fail('TASK_TARGET_EXISTS', `归档目标已存在（不覆盖）：${target}`);
  }

  const moves = [
    { from: report.file, to: archiveReportPath },
    { from: task.file, to: archiveTaskPath },
  ];
  for (const notice of activeNotices) {
    const target = path.join(taskDir, 'archive', notice.name);
    if (fs.existsSync(target)) fail('TASK_TARGET_EXISTS', `归档 notice 目标已存在（不覆盖）：${target}`);
    moves.push({ from: notice.file, to: target });
  }
  const git = makeGitPlan(mainRoot, moves, []);
  return {
    command: 'archive',
    base,
    chain: base,
    taskVersion: taskVersionLabel(task),
    pair: { task: task.name, report: report.name },
    noticesArchived: activeNotices.map((notice) => notice.name),
    created: [],
    moved: moves,
    rebuildSpec: { command: 'archive', base, to: toFilter ?? null, version: arg(args, 'version') ?? null },
    ...git,
  };
}

function assertSourcesAndTargets(plan) {
  for (const item of plan.created ?? []) {
    if (fs.existsSync(item.file)) fail('TASK_TARGET_EXISTS', `创建目标已存在：${item.file}`);
  }
  for (const move of plan.moved) {
    if (!fs.existsSync(move.from)) fail('TASK_SOURCE_MISSING', `移动源不存在（计划后文件可能已变化）：${move.from}`);
    if (fs.existsSync(move.to)) fail('TASK_TARGET_EXISTS', `移动目标已存在（不覆盖）：${move.to}`);
  }
}

const sleepSyncMs = (ms) => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* fallback */ }
  }
};

function moveAtomic(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    if (fs.existsSync(to)) {
      const err = new Error(`目标已存在（不覆盖）：${to}`);
      err.code = 'TASK_TARGET_EXISTS';
      throw err;
    }
    try {
      // 同卷单次原子 rename：活跃区与归档区绝不会同时出现同一份文件，外部扫描者不会看到「双份异常」窗口
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt === 6) throw error;
      sleepSyncMs(20 * attempt);
    }
  }
}

function rollback(moved, created, originalError) {
  const failures = [];
  for (const createdItem of [...created].reverse()) {
    try {
      if (fs.existsSync(createdItem.file)) fs.rmSync(createdItem.file, { force: true });
    } catch (error) {
      failures.push(`${createdItem.file}: ${error.message}`);
    }
  }
  for (const move of [...moved].reverse()) {
    try {
      if (!fs.existsSync(move.to)) continue;
      if (fs.existsSync(move.from)) {
        failures.push(`回滚源路径已被外部重新创建，未覆盖：${move.from}`);
        continue;
      }
      moveAtomic(move.to, move.from);
    } catch (error) {
      failures.push(`${move.to}: ${error.message}`);
    }
  }
  if (failures.length > 0) originalError.message = `${originalError.message}；回滚未完全成功，请立即人工核处：${failures.join('；')}`;
}

function planFingerprint(plan) {
  return JSON.stringify({
    moved: plan.moved,
    created: (plan.created ?? []).map((item) => ({ file: item.file, content: item.content })),
    noticesArchived: plan.noticesArchived ?? [],
  });
}

function rebuildFreshPlan(plan, { mainRoot, dir, config, machine }) {
  const spec = plan.rebuildSpec;
  if (!spec) return plan;
  const args = [`--task=${spec.base}`];
  if (spec.to) args.push(`--to=${spec.to}`);
  if (spec.version) args.push(`--version=${spec.version}`);
  if (spec.reason) args.push(`--reason=${spec.reason}`);
  const buildArgs = { mainRoot, dir, config, machine, args };
  return spec.command === 'cancel' ? buildCancelPlan(buildArgs) : buildArchivePlan(buildArgs);
}

function stageFailure(code, message, executablePlan, extra = {}) {
  const error = new Error(JSON.stringify({
    message: `${message}（落盘与链复核已完成；如需回退请人工核处，如需重试暂存可直接执行 gitAddCommand）`,
    moved: executablePlan.moved,
    createdFiles: executablePlan.created.map((item) => item.file),
    gitAddPaths: executablePlan.gitAddPaths,
    gitAddCommand: executablePlan.gitAddCommand,
    gitStaged: false,
    ...extra,
  }));
  error.code = code;
  return error;
}

export function applyTaskPlan(inputPlan, { mainRoot, dir, config, machine, stage = false }) {
  // 库调用者可能持有旧 plan：先按当前磁盘重建比对；若漂移已导致无法重建也统一包装为 TASK_PLAN_STALE。
  let plan;
  try {
    plan = rebuildFreshPlan(inputPlan, { mainRoot, dir, config, machine });
  } catch (error) {
    fail('TASK_PLAN_STALE', `计划生成后状态已变化（当前已无法按原意图生成计划：${error.code ?? 'ERROR'}）——请重新 dry-run`);
  }
  if (planFingerprint(plan) !== planFingerprint(inputPlan)) {
    fail('TASK_PLAN_STALE', '计划生成后信箱文件/notice/源内容已变化——拒绝执行旧计划（未写盘），请重新 dry-run 核对');
  }
  assertSourcesAndTargets(plan);
  if (stage && !plan.gitAddCommand) {
    fail(plan.gitPlanError ? 'TASK_STAGE_GIT_FAILED' : 'TASK_STAGE_OUTSIDE_REPO', JSON.stringify({
      message: `${plan.gitPlanError ?? '部分文件不在主仓 Git 内，移动前即拒绝自动 stage'}（零文件移动）`,
      moved: [], gitAddPaths: plan.gitAddPaths, gitStaged: false,
    }));
  }


  const doneMoves = [];
  const doneCreated = [];
  try {
    for (const item of plan.created) {
      const tmpDir = path.join(dir, 'task', 'archive');
      fs.mkdirSync(tmpDir, { recursive: true });
      const tmp = path.join(tmpDir, `.mailbox-task-${process.pid}-${randomUUID()}.tmp`);
      try {
        fs.writeFileSync(tmp, item.content, { encoding: 'utf8', flag: 'wx' });
        moveAtomic(tmp, item.file); // 同卷单次原子 rename；finally 保证清理 tmp
        doneCreated.push(item);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    }
    for (const move of plan.moved) {
      moveAtomic(move.from, move.to);
      doneMoves.push(move);
    }
    const after = collectChains(dir, config, machine);
    const relatedAfterProblems = after.problems.filter((problem) => problemRelatesToBase(problem.detail, plan.base, config, machine)).length;
    const chain = after.chains.find((item) => item.base === plan.base);
    const activeEntries = (chain?.entries ?? []).filter((entry) => entry.area === 'active');
    let stateOk = false;
    if (plan.command === 'cancel') {
      const expectedName = path.basename(plan.created[0].file);
      stateOk = Boolean(chain && !chain.blocking && chain.status === '取消待确认'
        && activeEntries.length === 1 && activeEntries[0].name === expectedName);
    } else {
      const remainingNotices = scanNotices(path.join(dir, 'task'), config, machine)
        .filter((notice) => notice.base === plan.base).length;
      stateOk = Boolean(chain && !chain.blocking && activeEntries.length === 0
        && remainingNotices === 0 && (chain.status === '归档完成' || chain.status === '已取消'));
    }
    if (!stateOk || relatedAfterProblems > 0) {
      fail('TASK_VERIFY_FAILED',
        `执行后链复核未通过：command=${plan.command}，status=${chain?.status ?? 'missing'}，active=${activeEntries.map((entry) => entry.name).join(',') || 'none'}，相关活跃异常=${relatedAfterProblems}`);
    }
  } catch (rawError) {
    const error = rawError instanceof Error ? rawError : new Error(String(rawError));
    rollback(doneMoves, doneCreated, error);
    if (!error.code || !error.code.startsWith('TASK_')) {
      error.code = 'TASK_APPLY_FAILED';
    }
    throw error;
  }

  let staged = false;
  if (stage) {
    if (!plan.gitAddPaths.length) {
      throw stageFailure('TASK_STAGE_EMPTY_PATHS', '精确暂存路径为空，拒绝执行裸 git add -A', plan);
    }
    const result = spawnSync('git', plan.gitAddCommand.argv.slice(1), {
      cwd: mainRoot, encoding: 'utf8', windowsHide: true,
      env: { ...process.env, ...(plan.gitAddCommand.env ?? {}), GIT_LITERAL_PATHSPECS: '1' },
    });
    if (result.status !== 0 || result.error) {
      throw stageFailure('TASK_STAGE_FAILED',
        `精确 git add 失败：${(result.stderr || result.stdout || result.error?.message || '').trim()}`, plan);
    }
    staged = true;
  }
  return {
    status: staged ? 'applied-staged' : 'applied',
    command: plan.command,
    dryRun: false,
    base: plan.base,
    taskVersion: plan.taskVersion,
    noticesArchived: plan.noticesArchived,
    createdFiles: plan.created.map((item) => item.file),
    moved: plan.moved,
    gitAddPaths: plan.gitAddPaths,
    gitAddCommand: plan.gitAddCommand,
    gitStaged: staged,
  };
}

function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];
  if (command !== 'cancel' && command !== 'archive') {
    fail('TASK_BAD_ARGS', '用法：mailbox-task.mjs cancel --task <基名> --to <执行者> --reason <原因> [--apply [--stage]] | archive --task <基名> [--apply [--stage]]（cancel 与 archive 是二选一的独立子命令）');
  }
  const args = argv.slice(1);
  assertArgs(args);
  const explicitConfig = arg(args, 'config');
  const cwd = process.cwd();
  let mainRoot = null;
  const listed = spawnSync('git', ['worktree', 'list', '--porcelain'], { cwd, encoding: 'utf8', windowsHide: true });
  if (listed.status === 0) {
    const line = (listed.stdout ?? '').split(/\r?\n/).find((item) => item.startsWith('worktree '));
    if (line) mainRoot = path.resolve(line.slice('worktree '.length));
  }
  if (!mainRoot) {
    const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', windowsHide: true });
    if (top.status !== 0) fail('TASK_GIT_FAILED', '无法定位主仓 Git 根目录');
    mainRoot = path.resolve(top.stdout.trim());
  }
  const config = loadTeamworkConfig({ mainRoot, explicitPath: explicitConfig });
  const { dir, machine } = findScope(config, mainRoot, args);
  const buildArgs = { mainRoot, dir, config, machine, args };
  const plan = command === 'cancel' ? buildCancelPlan(buildArgs) : buildArchivePlan(buildArgs);
  const apply = args.includes('--apply');
  const stage = args.includes('--stage');
  const output = apply
    ? applyTaskPlan(plan, { mainRoot, dir, config, machine, stage })
    : {
      status: 'planned',
      dryRun: true,
      command: plan.command,
      base: plan.base,
      taskVersion: plan.taskVersion,
      created: plan.created.map((item) => ({ file: item.file, bytes: Buffer.byteLength(item.content, 'utf8') })),
      createdContent: plan.created.map((item) => ({ file: item.file, content: item.content })),
      moved: plan.moved,
      noticesArchived: plan.noticesArchived,
      gitAddPaths: plan.gitAddPaths,
      gitAddCommand: plan.gitAddCommand,
      gitAddNote: 'gitAddCommand 模拟移动落盘后的精确暂存集合，供 --apply（不加 --stage）之后手动执行；一步完成推荐 --apply --stage',
      next: '确认计划后加 --apply 执行；如需同步暂存精确路径（含新归档文件）再加 --stage',
    };
  console.log(JSON.stringify(output, null, 2));
  return 0;
}

if (isMainModule(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`task_error=${error.code ?? 'TASK_FAILED'}`);
    console.error(String(error.message ?? error));
    process.exitCode = 1;
  }
}
