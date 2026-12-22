import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { stripBom } from './teamwork-config.mjs';
import {
  baselinesEqual,
  compareTaskVersions,
  hashContent,
  mailboxRoleProblems,
  notificationIdFor,
  parseMailboxFilename,
  readTaskMetadata,
  snapshotHash,
  taskVersionLabel,
} from './task-protocol.mjs';

const DEFAULT_ACK_RETRY_MS = 60_000;

async function listFiles(directory, optional = false) {
  try {
    return (await fs.readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
  } catch (error) {
    if (optional && error.code === 'ENOENT') return [];
    throw error;
  }
}

async function readStableFile(file) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let before;
    try {
      before = await fs.stat(file);
      const content = await fs.readFile(file, 'utf8');
      const after = await fs.stat(file);
      if (before.size === after.size && before.mtimeMs === after.mtimeMs
          && before.ctimeMs === after.ctimeMs && before.ino === after.ino) return content;
    } catch (error) {
      if (attempt === 2) throw error;
    }
    await new Promise((resolve) => { setTimeout(resolve, 25 * (attempt + 1)); });
  }
  throw new Error(`文件在扫描期间持续变化：${file}`);
}

function emptySnapshot() {
  return { chains: {} };
}

function validateState(parsed, statePath) {
  if (parsed?.version !== 2 || typeof parsed.scope !== 'string'
      || !parsed.notifiedSnapshot || typeof parsed.notifiedSnapshot !== 'object'
      || !parsed.notifiedSnapshot.chains || typeof parsed.notifiedSnapshot.chains !== 'object') {
    throw new Error(`bad delivery state schema: ${statePath}`);
  }
  if (parsed.pendingNotification !== null && parsed.pendingNotification !== undefined) {
    const pending = parsed.pendingNotification;
    if (typeof pending.id !== 'string' || !Array.isArray(pending.events)
        || pending.events.some((event) => !event || typeof event !== 'object'
          || typeof event.action !== 'string' || typeof event.chain !== 'string')
        || !Number.isInteger(pending.nextRetryAt)) {
      throw new Error(`bad pending notification schema: ${statePath}`);
    }
  }
  for (const [base, chain] of Object.entries(parsed.notifiedSnapshot.chains)) {
    if (!base || !chain || typeof chain !== 'object'
        || (chain.active !== null && chain.active !== undefined
          && (typeof chain.active !== 'object' || typeof chain.active.name !== 'string'
            || typeof chain.active.hash !== 'string'))) {
      throw new Error(`bad snapshot chain schema: ${statePath}`);
    }
  }
  if (parsed.sequence !== undefined && (!Number.isInteger(parsed.sequence) || parsed.sequence < 0)) {
    throw new Error(`bad notification sequence: ${statePath}`);
  }
  return {
    version: 2,
    scope: parsed.scope,
    notifiedSnapshot: parsed.notifiedSnapshot,
    pendingNotification: parsed.pendingNotification ?? null,
    legacySeen: null,
    sequence: Number.isInteger(parsed.sequence) ? parsed.sequence : 0,
  };
}

export async function readDeliveryState(statePath) {
  let raw;
  try {
    raw = await fs.readFile(statePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {
      version: 2,
      scope: null,
      notifiedSnapshot: emptySnapshot(),
      pendingNotification: null,
      legacySeen: null,
      sequence: await latestNotificationSequence(statePath),
    };
    throw error;
  }
  const parsed = JSON.parse(stripBom(raw));
  if (parsed?.version === 1 && Array.isArray(parsed.files)) {
    return {
      version: 2,
      scope: null,
      notifiedSnapshot: emptySnapshot(),
      pendingNotification: null,
      legacySeen: new Set(parsed.files),
      sequence: await latestNotificationSequence(statePath),
    };
  }
  const state = validateState(parsed, statePath);
  state.sequence = Math.max(state.sequence ?? 0, await latestNotificationSequence(statePath));
  return state;
}

export async function writeDeliveryState(statePath, state) {
  const temporary = `${statePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.mkdir(path.dirname(statePath), { recursive: true });
    const handle = await fs.open(temporary, 'wx');
    try {
      await handle.writeFile(`${JSON.stringify({
        version: 2,
        scope: state.scope,
        notifiedSnapshot: state.notifiedSnapshot,
        pendingNotification: state.pendingNotification ?? null,
        sequence: state.sequence ?? 0,
        updatedAt: new Date().toISOString(),
      }, null, 2)}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temporary, statePath);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    const failure = new Error(`投递状态写入失败（${statePath}）：${error.message}`);
    failure.code = 'WATCH_STATE_WRITE_FAILED';
    throw failure;
  }
}

function ackDirectoryFor(statePath) {
  return path.join(path.dirname(statePath), `${path.basename(statePath, '.json')}.acks`);
}

function notificationDirectoryFor(statePath) {
  return path.join(path.dirname(statePath), `${path.basename(statePath, '.json')}.notifications`);
}

export async function latestNotificationSequence(statePath) {
  const directory = notificationDirectoryFor(statePath);
  let names;
  try {
    names = await listFiles(directory, true);
  } catch (error) {
    if (error.code === 'ENOTDIR') return 0;
    throw error;
  }
  return names.reduce((maximum, name) => {
    if (!name.endsWith('.json')) return maximum;
    const sequence = Number(name.slice(0, 20));
    return Number.isInteger(sequence) && sequence >= 0 ? Math.max(maximum, sequence) : maximum;
  }, 0);
}

function notificationIdOfFile(name) {
  const match = /^[0-9]{20}-(.+)\.json$/.exec(name);
  return match ? match[1] : null;
}

function sequenceOfFile(name) {
  const sequence = Number(name.slice(0, 20));
  return Number.isInteger(sequence) && sequence >= 0 ? sequence : null;
}

function maxSequenceName(names) {
  let maxName = null;
  let maxSequence = -1;
  for (const name of names) {
    const sequence = sequenceOfFile(name);
    if (sequence !== null && sequence > maxSequence) {
      maxSequence = sequence;
      maxName = name;
    }
  }
  return maxName;
}

async function notificationNames(statePath) {
  const directory = notificationDirectoryFor(statePath);
  return (await listFiles(directory, true)).filter((name) => notificationIdOfFile(name));
}

/**
 * outbox 清理口径：永远保留序号最大的那一个通知文件作为序号兜底（状态文件被删后
 * readDeliveryState 仍能从 outbox 接续序号），其余按调用方给定的保留集合删除。尽力而为。
 */
async function pruneNotificationsExcept(statePath, keepIds) {
  try {
    const names = await notificationNames(statePath);
    if (names.length === 0) return;
    const keepMax = maxSequenceName(names);
    const directory = notificationDirectoryFor(statePath);
    for (const name of names) {
      if (name === keepMax) continue;
      const id = notificationIdOfFile(name);
      if (id && keepIds.has(id)) continue;
      await fs.rm(path.join(directory, name), { force: true }).catch(() => {});
    }
  } catch {
    // 清理失败不影响已提交的投递：陈旧文件由 wait 的 pending/ack 校验兜底跳过
  }
}

/** ack 后删除该通知的 outbox 文件（保留序号最大的那一个作序号兜底）。尽力而为。 */
export async function removeNotificationsOf(statePath, notificationId) {
  try {
    const names = await notificationNames(statePath);
    if (names.length === 0) return;
    const keepMax = maxSequenceName(names);
    const directory = notificationDirectoryFor(statePath);
    for (const name of names) {
      if (name === keepMax) continue;
      if (notificationIdOfFile(name) !== notificationId) continue;
      await fs.rm(path.join(directory, name), { force: true }).catch(() => {});
    }
  } catch {
    // 同上：清理失败由 wait 兜底
  }
}

export async function hasAcknowledgement(statePath, notificationId) {
  const file = path.join(ackDirectoryFor(statePath), `${notificationId}.json`);
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    const failure = new Error(`ack 文件不可读（${file}）：${error.message}`);
    failure.code = 'WATCH_ACK_CORRUPT';
    throw failure;
  }
  let parsed;
  try {
    parsed = JSON.parse(stripBom(raw));
  } catch (error) {
    const failure = new Error(`ack 文件损坏（${file}）：${error.message}`);
    failure.code = 'WATCH_ACK_CORRUPT';
    throw failure;
  }
  if (parsed?.notificationId !== notificationId) {
    const failure = new Error(`ack 内容与文件名不匹配：${file}`);
    failure.code = 'WATCH_ACK_MISMATCH';
    throw failure;
  }
  return true;
}

/**
 * 扫描期对账 outbox（升级遗留清理）：pending 存在时只保留 pending 的文件；pending 为空时
 * 只保留无需 ack 的通知文件（ackRequired === false）。序号最大的文件始终保留。尽力而为。
 */
export async function reconcileNotifications(statePath, state) {
  try {
    const names = await notificationNames(statePath);
    if (names.length === 0) return;
    const pendingId = state.pendingNotification?.id ?? null;
    const keepIds = new Set();
    if (pendingId) {
      keepIds.add(pendingId);
    } else {
      const directory = notificationDirectoryFor(statePath);
      for (const name of names) {
        const id = notificationIdOfFile(name);
        try {
          const event = JSON.parse(await fs.readFile(path.join(directory, name), 'utf8'));
          if (event?.ackRequired === false) keepIds.add(id);
        } catch {
          keepIds.add(id); // 读不到就不删，交给 wait 的 pending/ack 校验兜底
        }
      }
    }
    await pruneNotificationsExcept(statePath, keepIds);
  } catch {
    // 对账失败不影响扫描与投递
  }
}

async function stageNotification(statePath, event) {
  const directory = notificationDirectoryFor(statePath);
  try {
    await fs.mkdir(directory, { recursive: true });
  } catch (error) {
    const failure = new Error(`通知目录不可用（${directory}）：${error.message}`);
    failure.code = 'WATCH_NOTIFICATION_WRITE_FAILED';
    throw failure;
  }
  const prefix = String(event.sequence).padStart(20, '0');
  const file = path.join(directory, `${prefix}-${event.notificationId}.json`);
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(event, null, 2)}\n`, 'utf8');
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    const failure = new Error(`通知暂存失败（${file}）：${error.message}`);
    failure.code = 'WATCH_NOTIFICATION_WRITE_FAILED';
    throw failure;
  }
  return {
    file,
    async commit() {
      try {
        await fs.rename(temporary, file);
      } catch (error) {
        await fs.rm(temporary, { force: true }).catch(() => {});
        const failure = new Error(`通知提交失败（${file}）：${error.message}`);
        failure.code = 'WATCH_NOTIFICATION_WRITE_FAILED';
        throw failure;
      }
      const names = (await listFiles(directory).catch(() => [])).filter((name) => name.endsWith('.json')).sort();
      for (const stale of names.slice(0, Math.max(0, names.length - 20))) {
        await fs.rm(path.join(directory, stale), { force: true }).catch(() => {});
      }
    },
    async rollback() {
      await fs.rm(temporary, { force: true });
    },
  };
}

export async function readNotificationAfter(statePath, afterSequence = 0) {
  const directory = notificationDirectoryFor(statePath);
  const names = (await listFiles(directory, true)).filter((name) => name.endsWith('.json')).sort();
  for (const name of names) {
    const sequence = Number(name.slice(0, 20));
    if (!Number.isInteger(sequence) || sequence <= afterSequence) continue;
    let event;
    try {
      event = JSON.parse(await fs.readFile(path.join(directory, name), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') continue; // 并发清理：文件已不在 outbox，继续找下一个
      const failure = new Error(`通知 outbox 损坏（${name}）：${error.message}`);
      failure.code = 'WATCH_NOTIFICATION_CORRUPT';
      throw failure;
    }
    return { event, file: path.join(directory, name) };
  }
  return null;
}

export async function writeAcknowledgement(statePath, notificationId) {
  const directory = ackDirectoryFor(statePath);
  await fs.mkdir(directory, { recursive: true });
  const file = path.join(directory, `${notificationId}.json`);
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify({ notificationId, acknowledgedAt: new Date().toISOString() })}\n`, 'utf8');
  try {
    await fs.link(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
  return file;
}

export async function consumeAcknowledgements(statePath, state) {
  const pendingId = state.pendingNotification?.id;
  const directory = ackDirectoryFor(statePath);
  for (const name of await listFiles(directory, true)) {
    if (!name.endsWith('.json') || name === `${pendingId}.json`) continue;
    const candidate = path.join(directory, name);
    const info = await fs.stat(candidate).catch(() => null);
    if (info && Date.now() - info.mtimeMs > 300_000) await fs.rm(candidate, { force: true });
  }
  if (!pendingId) return state;
  const file = path.join(directory, `${pendingId}.json`);
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return state;
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(stripBom(raw));
  } catch (error) {
    const failure = new Error(`ack 文件损坏（${file}）：${error.message}`);
    failure.code = 'WATCH_ACK_CORRUPT';
    throw failure;
  }
  if (parsed?.notificationId !== pendingId) {
    const failure = new Error(`ack 内容与文件名不匹配：${file}`);
    failure.code = 'WATCH_ACK_MISMATCH';
    throw failure;
  }
  state.pendingNotification = null;
  state.consumedAckFile = file;
  // 已接住的通知无需再被 wait 读到：清理它在 outbox 的全部副本
  await removeNotificationsOf(statePath, pendingId);
  return state;
}

export async function finalizeAcknowledgement(state) {
  if (state.consumedAckFile) {
    await fs.rm(state.consumedAckFile, { force: true });
    state.consumedAckFile = null;
  }
}

function acceptsEntry(entry, mode, agent) {
  if (!entry || entry.kind !== mode) return false;
  return mode === 'task' ? entry.to === agent : entry.to === agent;
}

async function readRecord(directory, area, entry) {
  const file = path.join(directory, area === 'archived' ? 'archive' : '', entry.name);
  const content = await readStableFile(file);
  return {
    ...entry,
    area,
    file,
    hash: hashContent(content),
    metadata: readTaskMetadata(content),
  };
}

async function readRecordChanging(directory, area, entry) {
  try {
    return await readRecord(directory, area, entry);
  } catch (error) {
    if (error.code === 'ENOENT') {
      const retry = new Error(`扫描期间文件发生移动：${entry.name}`);
      retry.code = 'WATCH_SNAPSHOT_RETRY';
      throw retry;
    }
    throw error;
  }
}

function cloneActive(record) {
  return {
    name: record.name,
    taskname: record.taskname,
    base: record.base,
    round: record.round,
    revision: record.revision,
    lifecycle: record.lifecycle,
    from: record.from,
    to: record.to,
    file: record.file,
    hash: record.hash,
    metadata: record.metadata,
  };
}

export async function buildMailboxSnapshot({
  mode, agent, mailboxRoot, config, machine = null, previousSnapshot = emptySnapshot(), legacySeen = null,
}) {
  const directory = path.join(mailboxRoot, mode);
  const activeNames = await listFiles(directory);
  const archivedNames = await listFiles(path.join(directory, 'archive'), true);
  const problems = [];
  const activeByChain = new Map();
  const archiveByChain = new Map();

  for (const name of activeNames) {
    let entry;
    try {
      entry = parseMailboxFilename(name, config, machine);
    } catch (error) {
      if (name.includes(`@${agent}`)) problems.push({ code: 'WATCH_NAME_INVALID', detail: `${name}: ${error.message}` });
      continue;
    }
    if (!acceptsEntry(entry, mode, agent)) {
      if (name.includes(`@${agent}`)) {
        problems.push({ code: 'WATCH_UNPARSED_FILE', detail: `${mode}/${name} 不符合信箱类型或命名` });
      }
      continue;
    }
    const roleProblems = mailboxRoleProblems(entry, config, machine);
    if (roleProblems.length > 0) {
      for (const detail of roleProblems) problems.push({ code: 'WATCH_ROLE_INVALID', detail: `${name}: ${detail}` });
      continue;
    }
    if (!activeByChain.has(entry.base)) activeByChain.set(entry.base, []);
    activeByChain.get(entry.base).push(entry);
  }
  for (const name of archivedNames) {
    try {
      const entry = parseMailboxFilename(name, config, machine);
      if (acceptsEntry(entry, mode, agent)) {
        if (!archiveByChain.has(entry.base)) archiveByChain.set(entry.base, []);
        archiveByChain.get(entry.base).push(entry);
      }
    } catch { /* 历史非法文件由 chain-status 报告 */ }
  }

  const previousChains = previousSnapshot?.chains ?? {};
  const relevant = new Set([...activeByChain.keys(), ...Object.keys(previousChains)]);
  const current = emptySnapshot();
  const retained = emptySnapshot();

  for (const base of relevant) {
    const activeEntries = activeByChain.get(base) ?? [];
    const activeRecords = [];
    for (const entry of activeEntries.sort((left, right) => compareTaskVersions(left, right)
      || left.name.localeCompare(right.name))) {
      activeRecords.push(await readRecordChanging(directory, 'active', entry));
    }
    const archiveRecords = [];
    for (const entry of (archiveByChain.get(base) ?? []).sort(compareTaskVersions)) {
      archiveRecords.push({
        ...entry,
        area: 'archived',
        file: path.join(directory, 'archive', entry.name),
        hash: null,
        metadata: {},
      });
    }
    const active = activeRecords.at(-1) ?? null;
    if (activeRecords.length > 1) {
      const sameVersion = activeRecords.filter((item) => compareTaskVersions(item, active) === 0);
      if (sameVersion.length > 1) problems.push({ code: 'WATCH_VERSION_CONFLICT', detail: `${base}: 同一版本存在多个活跃文件` });
    }
    if (!active && archiveRecords.length === 0 && !previousChains[base]) continue;
    current.chains[base] = {
      active: active ? cloneActive(active) : null,
      archived: archiveRecords.map(cloneActive),
    };
    if (active) retained.chains[base] = { active: cloneActive(active) };
  }

  if (legacySeen) {
    for (const [base, chain] of Object.entries(current.chains)) {
      if (chain.active && legacySeen.has(chain.active.name) && !previousChains[base]) {
        previousChains[base] = { active: chain.active };
      }
    }
  }
  current.problems = problems;
  retained.problems = problems;
  return { current, retained, problems, directory };
}

function eventForActive(action, base, record, previous, currentChain, previousChains, mode) {
  const otherBaselines = Object.entries(previousChains)
    .filter(([chain]) => chain !== base)
    .map(([, chain]) => chain.active?.metadata?.baseline)
    .filter(Boolean);
  const baseline = record.metadata?.baseline ?? null;
  const baselineRelation = baseline && otherBaselines.length > 0
    ? (otherBaselines.some((item) => baselinesEqual(item, baseline)) ? 'same' : 'different')
    : 'unknown';
  return {
    action,
    kind: mode,
    chain: base,
    version: taskVersionLabel(record),
    round: record.round,
    revision: record.revision,
    lifecycle: record.lifecycle,
    name: record.name,
    taskname: record.taskname,
    file: record.file,
    hash: record.hash,
    from: record.from,
    to: record.to,
    previousVersion: previous ? taskVersionLabel(previous) : null,
    previousFile: previous?.file ?? null,
    previousArchived: previous ? currentChain.archived.some((item) => item.name === previous.name) : false,
    supersedes: previous ? previous.name : null,
    baseline,
    baselineRelation,
    disposition: action.includes('appended') || action.includes('new_')
      ? (baselineRelation === 'same' ? 'merge_triage' : baselineRelation === 'different' ? 'todo_triage' : 'triage')
      : null,
    ...record.metadata,
  };
}

function archivedEvent(previous, currentChain, mode) {
  const record = currentChain.archived.find((item) => item.name === previous.name);
  return {
    action: `${mode}_archived`,
    kind: mode,
    chain: previous.base,
    version: taskVersionLabel(previous),
    name: previous.name,
    taskname: previous.taskname,
    file: record.file,
    previousFile: previous.file,
    hash: previous.hash,
    lifecycle: previous.lifecycle,
  };
}

function vanishedEvent(previous, mode) {
  return {
    action: `${mode}_vanished`,
    kind: mode,
    chain: previous.base,
    version: taskVersionLabel(previous),
    name: previous.name,
    taskname: previous.taskname,
    file: previous.file,
    hash: previous.hash,
    abnormal: true,
  };
}

export function diffMailboxSnapshots({ previousSnapshot, current, mode }) {
  const previousChains = previousSnapshot?.chains ?? {};
  const currentChains = current.chains;
  const events = [];
  const bases = new Set([...Object.keys(previousChains), ...Object.keys(currentChains)]);
  for (const base of [...bases].sort()) {
    const previous = previousChains[base]?.active ?? null;
    const currentChain = currentChains[base];
    const record = currentChain?.active ?? null;
    if (!previous && record) {
      const action = record.lifecycle === 'cancel_requested'
        ? 'cancel_requested'
        : currentChain.archived.length > 0
          ? `${mode}_reopened`
          : Object.keys(previousChains).length > 0 ? `${mode}_appended` : `new_${mode}`;
      events.push(eventForActive(action, base, record, null, currentChain, previousChains, mode));
      continue;
    }
    if (previous && !record) {
      if (currentChain?.archived?.some((item) => item.name === previous.name)) {
        events.push(archivedEvent(previous, currentChain, mode));
      } else {
        events.push(vanishedEvent(previous, mode));
      }
      continue;
    }
    if (!previous || !record) continue;
    if (previous.name === record.name && previous.hash !== record.hash) {
      events.push({
        ...eventForActive('mutated_without_version_bump', base, record, previous, currentChain, previousChains, mode),
        abnormal: true,
      });
      continue;
    }
    if (previous.name !== record.name && compareTaskVersions(record, previous) === 0) {
      events.push({
        ...eventForActive('same_version_file_changed', base, record, previous, currentChain, previousChains, mode),
        abnormal: true,
      });
      continue;
    }
    const comparison = compareTaskVersions(record, previous);
    if (comparison < 0) {
      events.push({
        ...eventForActive('version_regressed', base, record, previous, currentChain, previousChains, mode),
        abnormal: true,
      });
    } else if (comparison > 0) {
      const action = record.lifecycle === 'cancel_requested'
        ? 'cancel_requested'
        : record.round > previous.round ? `${mode}_rework` : `${mode}_updated`;
      events.push(eventForActive(action, base, record, previous, currentChain, previousChains, mode));
    }
  }
  return events;
}

function eventPriority(event) {
  if (event.abnormal) return 0;
  if (event.action === 'cancel_requested') return 1;
  if (event.action.includes('updated') || event.action.includes('rework')) return 2;
  if (event.action.includes('appended') || event.action.includes('new_')) return 3;
  return 4;
}

function mergeEvents(pendingEvents, newEvents) {
  const result = new Map();
  const keyFor = (event) => event.chain === '<mailbox>'
    ? `${event.kind}:${event.chain}:${event.action}:${event.problem?.code ?? ''}:${event.problem?.detail ?? ''}`
    : `${event.kind}:${event.chain}`;
  for (const event of pendingEvents) result.set(keyFor(event), event);
  for (const event of newEvents) result.set(keyFor(event), event);
  return [...result.values()].sort((left, right) => eventPriority(left) - eventPriority(right)
    || left.chain.localeCompare(right.chain));
}

function assignmentsFor(current) {
  return Object.entries(current.chains)
    .filter(([, chain]) => chain.active)
    .map(([base, chain]) => ({
      chain: base,
      version: taskVersionLabel(chain.active),
      baseline: chain.active.metadata?.baseline ?? null,
      state: chain.active.lifecycle,
      file: chain.active.file,
    }))
    .sort((left, right) => left.chain.localeCompare(right.chain));
}

export function createDelivery({
  previousSnapshot, scan, state, mode, agent, machine, now = Date.now(), ackRetryMs = DEFAULT_ACK_RETRY_MS,
}) {
  const freshEvents = diffMailboxSnapshots({ previousSnapshot, current: scan.current, mode });
  const previousProblems = previousSnapshot?.problems ?? [];
  if (snapshotHash(previousProblems) !== snapshotHash(scan.problems)) {
    if (scan.problems.length === 0) {
      freshEvents.push({
        action: 'mailbox_problems_resolved', kind: mode, chain: '<mailbox>',
        name: 'mailbox', taskname: 'mailbox', file: scan.directory,
      });
    } else {
      for (const problem of scan.problems) {
        freshEvents.push({
          action: 'mailbox_problem', kind: mode, chain: '<mailbox>',
          name: 'mailbox', taskname: 'mailbox', file: scan.directory,
          abnormal: true, problem,
        });
      }
    }
  }
  const pending = state.pendingNotification;
  const hasFresh = freshEvents.length > 0;
  if (pending && !hasFresh && now < pending.nextRetryAt) return null;
  if (!pending && !hasFresh) return null;
  const events = mergeEvents(pending?.events ?? [], freshEvents);
  const currentAssignments = assignmentsFor(scan.current);
  const id = pending && !hasFresh
    ? pending.id
    : notificationIdFor(previousSnapshot, scan.retained, events);
  const sequence = (state.sequence ?? 0) + 1;
  const fresh = (hasFresh ? freshEvents : events).map((event) => ({
    name: event.name,
    taskname: event.taskname ?? event.chain,
    action: event.action,
    hash: event.hash,
  }));
  const event = {
    notificationId: id,
    sequence,
    mode,
    agent,
    machine: machine?.id ?? null,
    directory: scan.directory,
    total: currentAssignments.length,
    fresh,
    freshEvents,
    events,
    currentAssignments,
    problems: scan.problems,
    previousPending: pending?.id ?? null,
    detectedAt: new Date(now).toISOString(),
    isRetry: Boolean(pending && !hasFresh),
  };
  const confirm = async ({ requireAck = false } = {}) => {
    let latest;
    try {
      latest = await readDeliveryState(scan.statePath);
    } catch (error) {
      const failure = new Error(`确认时状态不可读：${error.message}`);
      failure.code = 'WATCH_STATE_CORRUPT';
      throw failure;
    }
    if (latest.scope && latest.scope !== scan.scope) {
      const failure = new Error(`确认时信箱 scope 已变化：${scan.statePath}`);
      failure.code = 'WATCH_STATE_SCOPE_CONFLICT';
      throw failure;
    }
    const previousState = structuredClone({
      scope: latest.scope,
      notifiedSnapshot: latest.notifiedSnapshot,
      pendingNotification: latest.pendingNotification,
      sequence: latest.sequence ?? 0,
    });
    const stateExisted = await fs.access(scan.statePath).then(() => true).catch(() => false);
    latest.scope = scan.scope;
    latest.notifiedSnapshot = scan.retained;
    latest.sequence = Math.max(latest.sequence ?? 0, sequence);
    latest.pendingNotification = requireAck ? {
      id,
      sequence,
      events,
      currentAssignments,
      nextRetryAt: now + ackRetryMs,
      attempts: hasFresh || !pending ? 1 : (pending.attempts ?? 0) + 1,
      firstNotifiedAt: hasFresh || !pending
        ? new Date(now).toISOString()
        : pending.firstNotifiedAt,
    } : null;
    const staged = await stageNotification(scan.statePath, { ...event, ackRequired: Boolean(requireAck) });
    let stateCommitted = false;
    try {
      await writeDeliveryState(scan.statePath, latest);
      stateCommitted = true;
      await staged.commit();
    } catch (error) {
      await staged.rollback();
      if (stateCommitted) {
        try {
          if (stateExisted) await writeDeliveryState(scan.statePath, previousState);
          else await fs.rm(scan.statePath, { force: true });
        } catch (rollbackError) {
          error.message = `${error.message}；状态回滚失败：${rollbackError.message}`;
        }
      }
      throw error;
    }
    // 提交成功后：需要 ack 时 outbox 只保留当前 pending 的通知；被取代与已 ack 的旧 id 一律清理，
    // 否则 wait 会先交付必定 ack 失败的过期 notificationId（WATCH_ACK_MISMATCH）。
    if (requireAck) await pruneNotificationsExcept(scan.statePath, new Set([id]));
  };
  return { event, confirm };
}
