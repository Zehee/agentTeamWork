// roadmap.mjs · 路线治理解析与推导（check-roadmap / roadmap-status 共用，唯一实现）
//
// 边界（见 docs/roadmap-design.md）：
//   - 只读：不写回路线图、不维护第二状态正本；完成 = 撤出（行被删除）。
//   - 语法锚定：大事项/里程碑/事项均以反引号包裹的 kebab id 为机器锚；无锚行视为正文。
//   - 状态 = 活路线图（路线事实）+ 信箱链（复用 chain-status 的 collectChains 结果）+ 本文件聚合。
//   - 归档文件不参与坐标校验（历史证据），仅归档链的未知坐标静默忽略。
import fs from 'node:fs';
import path from 'node:path';

import { AGENT_ID_RE } from './teamwork-config.mjs';
import { compareTaskVersions } from './task-protocol.mjs';

export const ITEM_ID_RE = AGENT_ID_RE;

/**
 * 解析路线治理路径：designDir 相对主仓根（默认 design，位于项目仓内；兼容显式绝对路径或含 '..' 路径）；
 * file / milestonesDir 相对 designDir（已校验为不含 '..' 的相对路径）。
 */
export function resolveRoadmapPaths(roadmap, repoRoot) {
  const designRoot = path.resolve(repoRoot, roadmap.designDir);
  return {
    designRoot,
    file: path.join(designRoot, roadmap.file),
    milestonesDir: path.join(designRoot, roadmap.milestonesDir),
  };
}

const INITIATIVE_HEADING = /^##\s*大事项：\s*`([^`]+)`\s*(.*)$/;
const MILESTONE_HEADING = /^###\s*里程碑：\s*`([^`]+)`\s*(.*)$/;
const INITIATIVE_BROKEN = /^##\s*大事项：/;
const MILESTONE_BROKEN = /^###\s*里程碑：/;
const STANDALONE_HEADING = /^##\s*独立任务集\s*$/;
const ITEM_LINE = /^-\s+`([^`]+)`\s*(.*)$/;
const QUESTION_LINE = /^\s{2,}-\s*待澄清：\s*(.+)$/;
const QUESTION_UNINDENTED = /^-\s*待澄清：/;

/**
 * 解析活路线图。返回：
 *   items: [{id, title, initiative, milestone, standalone, openQuestions, line}]
 *   initiatives/milestones: 归属骨架（供机检引用）
 *   problems: [{code, detail}]（ROADMAP_PARSE_INVALID / ROADMAP_DUP_ID）
 */
export function parseRoadmap(text) {
  const problems = [];
  const initiatives = [];
  const milestones = [];
  const items = [];
  const seen = new Map(); // id -> {kind}
  let currentInit = null;
  let currentMs = null;
  let standaloneSection = false;
  let lastItem = null;

  const lines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const invalid = (lineNo, detail) => problems.push({
    code: 'ROADMAP_PARSE_INVALID', detail: `第 ${lineNo} 行：${detail}`,
  });
  const dup = (lineNo, kind, id) => problems.push({
    code: 'ROADMAP_DUP_ID', detail: `第 ${lineNo} 行：${kind} id 重复：${id}`,
  });
  const claim = (lineNo, kind, id) => {
    if (typeof id !== 'string' || !ITEM_ID_RE.test(id)) {
      invalid(lineNo, `${kind} id 不合法（需 kebab-case：${ITEM_ID_RE}）：${id}`);
      return false;
    }
    if (seen.has(id)) {
      dup(lineNo, kind, id);
      return false;
    }
    seen.set(id, { kind });
    return true;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const lineNo = index + 1;
    let match;
    if ((match = STANDALONE_HEADING.exec(line))) {
      if (standaloneSection) invalid(lineNo, '独立任务集小节重复');
      standaloneSection = true;
      currentInit = null;
      currentMs = null;
      lastItem = null;
      continue;
    }
    if ((match = INITIATIVE_HEADING.exec(line))) {
      standaloneSection = false;
      const id = match[1];
      if (claim(lineNo, '大事项', id)) {
        currentInit = { id, title: (match[2] ?? '').trim(), milestones: [] };
        initiatives.push(currentInit);
      } else {
        currentInit = null;
      }
      currentMs = null;
      lastItem = null;
      continue;
    }
    if (INITIATIVE_BROKEN.test(line)) {
      invalid(lineNo, '大事项标题缺少反引号 id（格式：## 大事项：`<id>` <标题>）');
      standaloneSection = false;
      currentInit = null;
      currentMs = null;
      lastItem = null;
      continue;
    }
    if ((match = MILESTONE_HEADING.exec(line))) {
      standaloneSection = false;
      const id = match[1];
      if (!currentInit) {
        invalid(lineNo, '里程碑小节必须位于某个大事项小节之下');
        currentMs = null;
      } else if (claim(lineNo, '里程碑', id)) {
        currentMs = { id, title: (match[2] ?? '').trim(), initiative: currentInit.id };
        currentInit.milestones.push(currentMs);
        milestones.push(currentMs);
      } else {
        currentMs = null;
      }
      lastItem = null;
      continue;
    }
    if (MILESTONE_BROKEN.test(line)) {
      invalid(lineNo, '里程碑标题缺少反引号 id（格式：### 里程碑：`<id>` <标题>）');
      currentMs = null;
      lastItem = null;
      continue;
    }
    if (QUESTION_UNINDENTED.test(line)) {
      invalid(lineNo, '待澄清子行必须缩进两格并紧跟所属事项行');
      continue;
    }
    if ((match = QUESTION_LINE.exec(line))) {
      if (!lastItem && /^ {4}/.test(line)) continue;
      if (!lastItem) {
        invalid(lineNo, '待澄清子行前没有所属事项行');
      } else {
        lastItem.openQuestions += 1;
      }
      continue;
    }
    if ((match = ITEM_LINE.exec(line))) {
      const id = match[1];
      const title = (match[2] ?? '').trim();
      if (!claim(lineNo, '事项', id)) {
        lastItem = null;
        continue;
      }
      const item = {
        id,
        title,
        initiative: standaloneSection ? null : currentInit?.id ?? null,
        milestone: standaloneSection ? null : currentMs?.id ?? null,
        standalone: standaloneSection,
        openQuestions: 0,
        line: lineNo,
      };
      if (!item.standalone && (!item.initiative || !item.milestone)) {
        invalid(lineNo, `事项 ${id} 没有归属（需位于 大事项+里程碑 或 独立任务集 小节内）`);
        lastItem = null;
        continue;
      }
      items.push(item);
      lastItem = item;
      continue;
    }
    // 空行或普通正文会打断「事项 → 待澄清」紧邻关系
    lastItem = null;
  }
  return { initiatives, milestones, items, problems };
}

/**
 * 解析任务书/报告正文的坐标三行（协议 §3/§4）。
 * 反引号形式优先；独立任务允许无反引号的「独立任务」。
 */
export function readCoordinates(text) {
  const source = String(text ?? '').replace(/^\uFEFF/, '');
  const grab = (label) => {
    const strict = new RegExp(`^\\s*-\\s*${label}：\\s*\`([^\`]+)\``, 'm').exec(source);
    if (strict) return strict[1].trim();
    const loose = new RegExp(`^\\s*-\\s*${label}：\\s*(.+?)\\s*$`, 'm').exec(source);
    return loose ? loose[1].replace(/`/g, '').trim() : null;
  };
  const initiative = grab('大事项');
  const milestone = grab('里程碑');
  const item = grab('路线图事项');
  const problems = [];
  for (const [label, value] of [['大事项', initiative], ['里程碑', milestone], ['路线图事项', item]]) {
    if (value === null || value === '') {
      problems.push({ code: 'ROADMAP_COORD_MISSING', detail: `缺少坐标行：${label}` });
    }
  }
  const standalone = initiative === '独立任务' && milestone === '独立任务';
  return {
    coordinate: problems.length === 0 ? { initiative, milestone, item, standalone } : null,
    partial: { initiative, milestone, item, standalone },
    problems,
  };
}

function readFileText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function taskEntryOf(chain) {
  const tasks = chain.entries.filter((entry) => entry.kind === 'task');
  if (tasks.length === 0) return null;
  return tasks.reduce((best, entry) => (compareTaskVersions(entry, best) > 0 ? entry : best));
}

function entryPath(scope, entry) {
  return path.join(scope.dir, entry.kind, entry.area === 'archived' ? 'archive' : '', entry.name);
}

/**
 * 聚合事项状态（双轴 + 执行推导）。输入：
 *   roadmap   = parseRoadmap 结果
 *   scopes    = [{machine, dir, chains: collectChains(...).chains, problems, warnings}]
 * 输出：
 *   items: [{...}, chains: [{machine, base, status, active}]]
 *   problems / warnings（含坐标、闸、归档提示）
 */
export function aggregateRoadmap({ roadmap, scopes }) {
  const problems = [];
  const warnings = [];
  const itemById = new Map(roadmap.items.map((item) => [item.id, item]));
  const mapped = new Map(); // itemId -> [{machine, base, status, active, coordinate}]
  const unmappedActive = [];

  for (const scope of scopes) {
    const machineLabel = scope.machine?.id ?? null;
    for (const chain of scope.chains) {
      const entry = taskEntryOf(chain);
      if (!entry) continue; // 只有报告的链：活跃链已由 chain-status 判异常；纯归档的孤儿报告链不参与聚合
      const file = entryPath(scope, entry);
      const text = readFileText(file);
      if (text === null) {
        problems.push({
          code: 'ROADMAP_TASKBOOK_UNREADABLE',
          detail: `${file}（任务书不可读，无法核对坐标）`,
        });
        continue;
      }
      const parsed = readCoordinates(text);
      const active = chain.entries.some((item) => item.area === 'active');
      if (!parsed.coordinate) {
        if (active) {
          problems.push({
            code: 'ROADMAP_COORD_MISSING',
            detail: `${entry.name}：${parsed.problems.map((problem) => problem.detail).join('；')}`,
          });
        }
        continue; // 仅归档链的坐标缺失属历史，忽略
      }
      const itemId = parsed.coordinate.item;
      const item = itemById.get(itemId);
      if (!item) {
        if (active) {
          problems.push({
            code: 'ROADMAP_ITEM_UNKNOWN',
            detail: `${entry.name} 的路线图事项 ${itemId} 不在活路线图中（未撤出前引用必须有效）`,
          });
          unmappedActive.push({ machine: machineLabel, base: chain.base });
        }
        continue;
      }
      const attributionOk = item.standalone
        ? parsed.coordinate.standalone === true
        : parsed.coordinate.initiative === item.initiative && parsed.coordinate.milestone === item.milestone;
      if (!attributionOk && active) {
        problems.push({
          code: 'ROADMAP_COORD_ATTRIBUTION',
          detail: `${entry.name} 的坐标归属（${parsed.coordinate.initiative}/${parsed.coordinate.milestone}）`
            + `与事项 ${itemId} 的归属（${item.standalone ? '独立任务' : `${item.initiative}/${item.milestone}`}）不一致`,
        });
      }
      if (!mapped.has(itemId)) mapped.set(itemId, []);
      mapped.get(itemId).push({
        machine: machineLabel,
        base: chain.base,
        status: chain.status,
        blocking: chain.blocking ?? chain.status === '异常',
        assignee: chain.assignee ?? null,
        active,
        coordinate: parsed.coordinate,
      });
    }
  }

  const items = roadmap.items.map((item) => {
    const chains = mapped.get(item.id) ?? [];
    const activeChains = chains.filter((chain) => chain.active);
    let execution;
    if (item.problems) execution = '异常';
    else if (chains.some((chain) => chain.blocking || chain.status === '取消与报告竞争')) execution = '异常';
    else if (chains.some((chain) => chain.status === '待复审' || chain.status === '待复审·版本落后')) execution = '待出口验收';
    else if (chains.some((chain) => ['待实施', '返工中', '取消待确认'].includes(chain.status))) execution = '实施中';
    else if (chains.length > 0 && chains.every((chain) => chain.status === '已取消')) execution = '待拆任务';
    else if (chains.length > 0 && chains.every((chain) => chain.status === '归档完成' || chain.status === '已取消')) execution = '归档完成但仍开放';
    else execution = '待拆任务';
    if (execution === '归档完成但仍开放') {
      warnings.push({
        code: 'ROADMAP_ARCHIVED_BUT_OPEN',
        detail: `${item.id} 的全部任务链已归档，但事项仍在活路线图——主脑须核对后续任务或完成出口收尾`,
      });
    }
    if (execution === '异常') {
      const abnormalChains = chains.filter((chain) =>
        chain.blocking || chain.status === '取消与报告竞争');
      problems.push({
        code: 'ROADMAP_EXECUTION_ABNORMAL',
        detail: `${item.id} 执行推导为异常：${abnormalChains.length > 0
          ? abnormalChains.map((chain) => `${chain.machine ? `[${chain.machine}] ` : ''}${chain.base}（${chain.status}）`).join('；')
          : '事项自身存在问题'}`,
      });
    }
    if (item.openQuestions > 0 && activeChains.length > 0) {
      problems.push({
        code: 'ROADMAP_OPEN_QUESTIONS_GATE',
        detail: `${item.id} 有 ${item.openQuestions} 条待澄清，不得拆任务（当前存在活跃链：`
          + `${activeChains.map((chain) => chain.base).join(', ')}）`,
      });
    }
    return {
      id: item.id,
      title: item.title,
      initiative: item.initiative,
      milestone: item.milestone,
      standalone: item.standalone,
      routeFact: '开放',
      dispatchEligibility: item.openQuestions > 0 ? '待澄清' : '可拆任务',
      execution,
      openQuestions: item.openQuestions,
      chains,
    };
  });

  return { items, problems, warnings, unmappedActive };
}

/**
 * 同链同轮任务书与报告坐标一致性（至少一方活跃时校验；双方归档 = 历史，跳过）。
 */
export function compareRoundCoordinates(scope, chain) {
  const problems = [];
  const tasks = chain.entries.filter((entry) => entry.kind === 'task').sort(compareTaskVersions);
  for (const task of tasks) {
    const report = chain.entries.find((entry) => entry.kind === 'report'
      && entry.round === task.round && entry.revision === task.revision
      && entry.lifecycle === task.lifecycle);
    if (!report) continue;
    const bothArchived = task.area === 'archived' && report.area === 'archived';
    if (bothArchived) continue;
    const taskText = readFileText(entryPath(scope, task));
    const reportText = readFileText(entryPath(scope, report));
    if (taskText === null || reportText === null) {
      problems.push({
        code: 'ROADMAP_TASKBOOK_UNREADABLE',
        detail: `R${task.round}v${task.revision} 任务书/报告不可读（${task.name} / ${report.name}）`,
      });
      continue;
    }
    const left = readCoordinates(taskText);
    const right = readCoordinates(reportText);
    if (!left.coordinate || !right.coordinate) {
      if (!left.coordinate) {
        problems.push({ code: 'ROADMAP_COORD_MISSING', detail: `${task.name}：${left.problems.map((p) => p.detail).join('；')}` });
      }
      if (!right.coordinate) {
        problems.push({ code: 'ROADMAP_COORD_MISSING', detail: `${report.name}：${right.problems.map((p) => p.detail).join('；')}` });
      }
      continue;
    }
    const mismatch = ['initiative', 'milestone', 'item'].filter((key) => left.coordinate[key] !== right.coordinate[key]);
    if (mismatch.length > 0) {
      problems.push({
        code: 'ROADMAP_COORD_MISMATCH',
        detail: `${chain.base} R${task.round}v${task.revision}：任务书与报告的坐标不一致（${mismatch.join(', ')}）`,
      });
    }
  }
  return problems;
}

/**
 * 里程碑任务图文件检查（只查存在性/孤儿，不解析正文）。
 * 返回 {problems, warnings}。
 */
export function checkMilestoneFiles({ roadmap, milestonesDir }) {
  const problems = [];
  const warnings = [];
  if (!milestonesDir) return { problems, warnings };
  const dir = milestonesDir;
  if (!fs.existsSync(dir)) {
    warnings.push({
      code: 'ROADMAP_MILESTONE_FILE_MISSING',
      detail: `任务图目录不存在：${dir}（配置了 milestonesDir 但目录缺失）`,
    });
    return { problems, warnings };
  }
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error) {
    warnings.push({ code: 'ROADMAP_MILESTONE_FILE_MISSING', detail: `任务图目录不可读：${dir}（${error.message}）` });
    return { problems, warnings };
  }
  const known = new Map(roadmap.initiatives.map((initiative) => [initiative.id, initiative]));
  for (const initiative of roadmap.initiatives) {
    for (const milestone of initiative.milestones) {
      const file = path.join(dir, initiative.id, `${milestone.id}.md`);
      if (!fs.existsSync(file)) {
        warnings.push({
          code: 'ROADMAP_MILESTONE_FILE_MISSING',
          detail: `里程碑 ${initiative.id}/${milestone.id} 缺少任务图：${file}`,
        });
      }
    }
  }
  for (const initiativeDir of entries) {
    const initiative = known.get(initiativeDir);
    if (!initiative) {
      warnings.push({ code: 'ROADMAP_ORPHAN_TASKGRAPH', detail: `任务图目录不对应任何大事项：${initiativeDir}` });
      continue;
    }
    let files = [];
    try {
      files = fs.readdirSync(path.join(dir, initiativeDir))
        .filter((name) => name.endsWith('.md'))
        .map((name) => name.slice(0, -3));
    } catch { /* 目录在扫描间隙消失：上面已按里程碑逐个检查并告警 */ continue; }
    const milestoneIds = new Set(initiative.milestones.map((milestone) => milestone.id));
    for (const name of files) {
      if (!milestoneIds.has(name)) {
        warnings.push({
          code: 'ROADMAP_ORPHAN_TASKGRAPH',
          detail: `任务图 ${initiativeDir}/${name}.md 不对应任何里程碑`,
        });
      }
    }
  }
  return { problems, warnings };
}