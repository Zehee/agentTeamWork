import { createHash } from 'node:crypto';

import { coordinatorOf } from './teamwork-config.mjs';

export const TASK_BASE_RE = /^[a-z0-9][a-z0-9-]*$/;
export const REVISION_RE = /-v([1-9]\d*)$/;
export const ROUND_RE = /R([1-9]\d*)$/;
export const CANCEL_SUFFIX = '-cancel';

export function parseTaskVersion(taskname) {
  if (typeof taskname !== 'string' || taskname === '') {
    throw new Error('taskname 必须是非空字符串');
  }
  let rest = taskname;
  let lifecycle = 'active';
  if (rest.endsWith(CANCEL_SUFFIX)) {
    lifecycle = 'cancel_requested';
    rest = rest.slice(0, -CANCEL_SUFFIX.length);
  }
  let revision = 0;
  const revisionMatch = rest.match(REVISION_RE);
  if (revisionMatch) {
    revision = Number(revisionMatch[1]);
    rest = rest.slice(0, -revisionMatch[0].length);
  }
  let round = 0;
  const roundMatch = rest.match(ROUND_RE);
  if (roundMatch) {
    round = Number(roundMatch[1]);
    rest = rest.slice(0, -roundMatch[0].length);
  }
  if (!TASK_BASE_RE.test(rest) || /-v\d+$/.test(rest)) {
    throw new Error(`非法任务名或版本后缀：${taskname}`);
  }
  return { base: rest, taskname, round, revision, lifecycle };
}

export function compareTaskVersions(left, right) {
  const round = left.round - right.round;
  if (round !== 0) return round;
  const revision = left.revision - right.revision;
  if (revision !== 0) return revision;
  return Number(left.lifecycle === 'cancel_requested') - Number(right.lifecycle === 'cancel_requested');
}

export function taskVersionLabel(entry) {
  return `R${entry.round}v${entry.revision}${entry.lifecycle === 'cancel_requested' ? '-cancel' : ''}`;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function mailboxNamePattern(config, machine = null, kind = null) {
  const scope = machine ?? { agents: config.agents };
  const ids = scope.agents.map((agent) => escapeRegExp(agent.id)).join('|');
  return new RegExp(`^(${kind ?? 'task|report'})-(.+?)-(${ids})@(${ids})\\.md$`);
}

export function parseMailboxFilename(name, config, machine = null) {
  const match = name.match(mailboxNamePattern(config, machine));
  if (!match) return null;
  const [, kind, taskname, from, to] = match;
  return { kind, name, from, to, ...parseTaskVersion(taskname) };
}

export function parseNoticeFilename(name, config, machine = null) {
  const match = /-notice(?:([2-9]|[1-9]\d+))?\.md$/.exec(name);
  if (!match) return null;
  const sourceName = `${name.slice(0, match.index)}.md`;
  let source;
  try {
    source = parseMailboxFilename(sourceName, config, machine);
  } catch {
    return null;
  }
  if (source?.kind !== 'task') return null;
  return {
    ...source,
    kind: 'notice',
    name,
    sourceName,
    noticeKey: sourceName.slice(0, -3),
    sequence: match[1] ? Number(match[1]) : 1,
  };
}

export function mailboxRoleProblems(entry, config, machine = null) {
  const scope = machine ?? { agents: config.agents };
  const coordinator = coordinatorOf(config, machine).id;
  const from = scope.agents.find((agent) => agent.id === entry.from);
  const to = scope.agents.find((agent) => agent.id === entry.to);
  const problems = [];
  if (entry.kind === 'task' || entry.kind === 'notice') {
    const label = entry.kind === 'notice' ? '协调通知' : '任务书';
    if (entry.from !== coordinator) problems.push(`${label}发送方 ${entry.from} 不是本域主脑 ${coordinator}`);
    if (to?.role !== 'executor') problems.push(`${label}接收方 ${entry.to} 不是执行者`);
  } else if (entry.kind === 'report') {
    if (entry.to !== coordinator) problems.push(`报告接收方 ${entry.to} 不是本域主脑 ${coordinator}`);
    if (from?.role !== 'executor') problems.push(`报告发送方 ${entry.from} 不是执行者`);
  }
  return problems;
}

export function validateNoticeSet(notices, tasks, config, machine = null) {
  const problems = [];
  const valid = new Map();
  const taskNames = new Set(tasks.map((entry) => entry.name));
  const byName = new Map();
  for (const entry of notices) {
    const key = `${entry.area}:${entry.name}`;
    const roleProblems = mailboxRoleProblems(entry, config, machine);
    if (roleProblems.length > 0) problems.push({ entry, code: 'NOTICE_ROLE_INVALID', detail: roleProblems.join('；') });
    if (!taskNames.has(entry.sourceName)) {
      problems.push({ entry, code: 'NOTICE_ORPHAN', detail: `原任务 ${entry.sourceName} 在活跃区或归档区均不存在` });
    }
    if (!byName.has(entry.name)) byName.set(entry.name, []);
    byName.get(entry.name).push(entry);
    if (!problems.some((problem) => problem.entry === entry)) valid.set(key, entry);
  }
  for (const entries of byName.values()) {
    if (entries.length < 2) continue;
    for (const entry of entries) {
      valid.delete(`${entry.area}:${entry.name}`);
      problems.push({ entry, code: 'NOTICE_DUPLICATE', detail: `${entry.name} 在活跃区与归档区重复` });
    }
  }
  const grouped = new Map();
  for (const entry of notices) {
    if (!grouped.has(entry.noticeKey)) grouped.set(entry.noticeKey, []);
    grouped.get(entry.noticeKey).push(entry);
  }
  for (const entries of grouped.values()) {
    const archivedHighWater = Math.max(0, ...entries
      .filter((entry) => entry.area === 'archived' && valid.has(`archived:${entry.name}`))
      .map((entry) => entry.sequence));
    for (const entry of entries) {
      if (entry.area !== 'active' || !valid.has(`active:${entry.name}`) || entry.sequence > archivedHighWater) continue;
      valid.delete(`active:${entry.name}`);
      problems.push({
        entry, code: 'NOTICE_SEQUENCE_REGRESSED',
        detail: `${entry.name} 序号 ${entry.sequence} 不大于归档高水位 ${archivedHighWater}`,
      });
    }
  }
  return { problems, valid };
}

export function hashContent(content) {
  return createHash('sha256').update(content).digest('hex');
}

function metadataValue(lines, labels) {
  for (const label of labels) {
    const escaped = escapeRegExp(label);
    const line = lines.find((item) => new RegExp(`^\\s*-\\s*${escaped}\\s*：`).test(item));
    if (!line) continue;
    const value = line.replace(new RegExp(`^\\s*-\\s*${escaped}\\s*：\\s*`), '').trim();
    return value.replace(/^`([^`]*)`.*$/, '$1').replace(/`/g, '').trim();
  }
  return null;
}

export function readTaskMetadata(text) {
  const source = String(text ?? '').replace(/^\uFEFF/, '');
  const lines = source.split(/\r?\n/);
  const titleLine = lines.find((line) => /^#\s+/.test(line));
  return {
    title: titleLine ? titleLine.replace(/^#\s+/, '').trim() : null,
    baseline: metadataValue(lines, ['基线 SHA', '基线']),
    priority: metadataValue(lines, ['优先级']),
    changeReason: metadataValue(lines, ['修订原因']),
    impact: metadataValue(lines, ['执行影响']),
    cancelReason: metadataValue(lines, ['取消原因']),
    initiative: metadataValue(lines, ['大事项']),
    milestone: metadataValue(lines, ['里程碑']),
    item: metadataValue(lines, ['路线图事项']),
  };
}

export function baselinesEqual(left, right) {
  const a = String(left ?? '').trim().toLowerCase();
  const b = String(right ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(a) || !/^[0-9a-f]{7,40}$/.test(b)) return false;
  return a === b || (a.length !== b.length && (a.startsWith(b) || b.startsWith(a)));
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

export function snapshotHash(value) {
  return hashContent(JSON.stringify(canonical(value)));
}

export function notificationIdFor(previousSnapshot, currentSnapshot, events) {
  const value = `${snapshotHash(previousSnapshot)}:${snapshotHash(currentSnapshot)}:${snapshotHash(events)}`;
  return `nf-${hashContent(value).slice(0, 20)}`;
}
