import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { stripBom } from './teamwork-config.mjs';
import { collectChains } from '../chain-status.mjs';
import {
  baselinesEqual,
  compareTaskVersions,
  hashContent,
  mailboxRoleProblems,
  notificationIdFor,
  parseMailboxFilename,
  parseNoticeFilename,
  readTaskMetadata,
  snapshotHash,
  taskVersionLabel,
  validateNoticeSet,
} from './task-protocol.mjs';

function stripWindowsExtendedPathPrefix(value) {
  const text = String(value ?? '');
  if (process.platform !== 'win32') return text;
  if (/^\\\\\?\\UNC\\/i.test(text)) return `\\\\${text.slice(8)}`;
  if (/^\\\\\?\\/i.test(text)) return text.slice(4);
  return text;
}

/** 信箱根真实路径规范化（/var↔/private/var、junction/symlink、8.3 短名、Windows 大小写归一）。 */
export function canonicalMailboxScopeRoot(value) {
  let resolved = path.resolve(stripWindowsExtendedPathPrefix(String(value ?? '')));
  try {
    const native = fsSync.realpathSync.native ?? fsSync.realpathSync;
    resolved = stripWindowsExtendedPathPrefix(native(resolved));
  } catch { /* 路径不存在时回退字面 resolve */ }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function mailboxScopeKey({ mode, agent, machine, mailboxRoot }) {
  const machineId = typeof machine === 'string' ? machine : (machine?.id ?? null);
  return JSON.stringify({
    mode,
    agent,
    machine: machineId,
    mailboxRoot: canonicalMailboxScopeRoot(mailboxRoot),
  });
}

/** 兼容旧 state.scope 中的字面路径：比较前对新旧 scope 的 mailboxRoot 都做真实路径规范化。 */
export function sameMailboxScope(existingScope, expectedScope) {
  if (existingScope === expectedScope) return true;
  let left;
  let right;
  try {
    left = JSON.parse(existingScope);
    right = JSON.parse(expectedScope);
  } catch {
    return false;
  }
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  return left.mode === right.mode
    && left.agent === right.agent
    && (left.machine ?? null) === (right.machine ?? null)
    && typeof left.mailboxRoot === 'string'
    && typeof right.mailboxRoot === 'string'
    && canonicalMailboxScopeRoot(left.mailboxRoot) === canonicalMailboxScopeRoot(right.mailboxRoot);
}

const DEFAULT_ACK_RETRY_MS = 60_000;
const NOTIFICATION_HISTORY_LIMIT = 100;
const NOTICE_EXCERPT_LIMIT = 1000;
export const BLOCKING_TASKS_DISPLAY_LIMIT = 10;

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
  return { chains: {}, notices: {} };
}

function notificationHistory(value, statePath) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => !entry
      || typeof entry.notificationId !== 'string' || typeof entry.supersededBy !== 'string')) {
    throw new Error(`bad notification history schema: ${statePath}`);
  }
  return value;
}

function acknowledgedNotifications(value, statePath) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((id) => typeof id !== 'string')) {
    throw new Error(`bad acknowledged notifications schema: ${statePath}`);
  }
  return value;
}

function acknowledgementHistory(value, statePath) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => !entry
      || typeof entry.notificationId !== 'string'
      || !Number.isInteger(entry.sequence) || entry.sequence < 0)) {
    throw new Error(`bad acknowledgement history schema: ${statePath}`);
  }
  return value.slice(-NOTIFICATION_HISTORY_LIMIT);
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
  for (const [name, notice] of Object.entries(parsed.notifiedSnapshot.notices ?? {})) {
    if (!name || !notice || typeof notice !== 'object' || !notice.active
        || typeof notice.active.name !== 'string' || typeof notice.active.hash !== 'string') {
      throw new Error(`bad snapshot notice schema: ${statePath}`);
    }
  }
  if (parsed.sequence !== undefined && (!Number.isInteger(parsed.sequence) || parsed.sequence < 0)) {
    throw new Error(`bad notification sequence: ${statePath}`);
  }
  return {
    version: 2,
    scope: parsed.scope,
    notifiedSnapshot: { ...parsed.notifiedSnapshot, notices: parsed.notifiedSnapshot.notices ?? {} },
    pendingNotification: parsed.pendingNotification ?? null,
    legacySeen: null,
    sequence: Number.isInteger(parsed.sequence) ? parsed.sequence : 0,
    notificationHistory: notificationHistory(parsed.notificationHistory, statePath),
    acknowledgedNotifications: acknowledgedNotifications(parsed.acknowledgedNotifications, statePath),
    acknowledgementHistory: acknowledgementHistory(parsed.acknowledgementHistory, statePath),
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
      notificationHistory: [],
      acknowledgedNotifications: [],
      acknowledgementHistory: [],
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
      notificationHistory: [],
      acknowledgedNotifications: [],
      acknowledgementHistory: [],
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
        notificationHistory: state.notificationHistory ?? [],
        acknowledgedNotifications: state.acknowledgedNotifications ?? [],
        acknowledgementHistory: state.acknowledgementHistory ?? [],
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

function parseAckRecord(raw, file, notificationId) {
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
  if (parsed.sequence !== undefined && parsed.sequence !== null
      && (!Number.isInteger(parsed.sequence) || parsed.sequence < 0)) {
    const failure = new Error(`ack 序号非法（${file}）`);
    failure.code = 'WATCH_ACK_CORRUPT';
    throw failure;
  }
  return parsed;
}

export async function readAcknowledgement(statePath, notificationId) {
  const file = path.join(ackDirectoryFor(statePath), `${notificationId}.json`);
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    const failure = new Error(`ack 文件不可读（${file}）：${error.message}`);
    failure.code = 'WATCH_ACK_CORRUPT';
    throw failure;
  }
  return parseAckRecord(raw, file, notificationId);
}

/**
 * 纯同步只读 pending 读取（手动 wake 短互斥锁内使用，零 await）：
 * 复用同一 validateState / stripBom / ack 校验规则；不修改磁盘 state 所有权。
 * 例外：state 非 ENOENT 读错误原样抛（同 readDeliveryState）；ack 非 ENOENT 读错误抛 WATCH_ACK_CORRUPT。
 */
export function readPendingStateSync(statePath) {
  const emptyState = () => ({ version: 2, pendingNotification: null, sequence: 0 });
  let raw;
  try {
    raw = fsSync.readFileSync(statePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return emptyState();
    throw error;
  }
  const parsed = JSON.parse(stripBom(raw));
  if (parsed?.version === 1 && Array.isArray(parsed.files)) return emptyState();
  const state = validateState(parsed, statePath);
  const pending = state.pendingNotification;
  if (!pending) return state;
  const file = path.join(ackDirectoryFor(statePath), `${pending.id}.json`);
  let ackRaw;
  try {
    ackRaw = fsSync.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return state;
    const failure = new Error(`ack 文件不可读（${file}）：${error.message}`);
    failure.code = 'WATCH_ACK_CORRUPT';
    throw failure;
  }
  parseAckRecord(ackRaw, file, pending.id);
  return { ...state, pendingNotification: null };
}

export async function hasAcknowledgement(statePath, notificationId) {
  return (await readAcknowledgement(statePath, notificationId)) !== null;
}

/** 只读出口视图：已落盘 ack 但 worker 尚未消费时立即隐藏旧 pending，不改磁盘 state 所有权。 */
export async function filterAcknowledgedPending(statePath, state) {
  const pending = state.pendingNotification;
  if (!pending || !(await hasAcknowledgement(statePath, pending.id))) return state;
  return { ...state, pendingNotification: null };
}

export async function historicalAcknowledgement(statePath, state, notificationId) {
  const historyEntry = [...(state.acknowledgementHistory ?? [])].reverse()
    .find((entry) => entry.notificationId === notificationId);
  const ackRecord = await readAcknowledgement(statePath, notificationId);
  if ((state.acknowledgedNotifications ?? []).includes(notificationId) || ackRecord) {
    const sequence = ackRecord?.sequence ?? historyEntry?.sequence;
    return {
      status: 'already_acknowledged',
      notificationId,
      nextAfterSequence: Number.isInteger(sequence) ? sequence : 0,
    };
  }
  const superseded = [...(state.notificationHistory ?? [])].reverse()
    .find((entry) => entry.notificationId === notificationId);
  if (superseded) {
    return {
      status: 'superseded', notificationId,
      supersededBy: state.pendingNotification?.id ?? superseded.supersededBy,
      nextAfterSequence: Number.isInteger(superseded.sequence) ? superseded.sequence : 0,
    };
  }
  return null;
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

export async function writeAcknowledgement(statePath, notificationId, sequence = null) {
  const directory = ackDirectoryFor(statePath);
  await fs.mkdir(directory, { recursive: true });
  const file = path.join(directory, `${notificationId}.json`);
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const batchSequence = Number.isInteger(sequence) && sequence >= 0 ? sequence : null;
  await fs.writeFile(temporary, `${JSON.stringify({ notificationId, sequence: batchSequence, acknowledgedAt: new Date().toISOString() })}\n`, 'utf8');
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
    // 孤儿 ack（confirm 竞态或已被取代批次之后才到达的 ack）在清理前必须先并入持久历史：
    // 这样无论 ack 落在 confirm 读检查的哪一毫秒，只要文件由本清理路径删除，就已先被 worker 记录，不存在 TOCTOU 漏记窗口。
    try {
      const raw = await fs.readFile(candidate, 'utf8');
      const parsed = JSON.parse(stripBom(raw));
      const id = parsed?.notificationId;
      if (typeof id === 'string' && name === `${id}.json`) {
        const hasId = (state.acknowledgedNotifications ?? []).includes(id);
        const priorHistory = (state.acknowledgementHistory ?? []).find((entry) => entry.notificationId === id);
        const sequence = Number.isInteger(parsed.sequence) && parsed.sequence >= 0
          ? parsed.sequence
          : (priorHistory?.sequence
            ?? state.notificationHistory?.find((entry) => entry.notificationId === id)?.sequence);
        const hasSeq = Number.isInteger(sequence) && sequence >= 0;
        const needsAckId = !hasId;
        const needsHistory = hasSeq && priorHistory?.sequence !== sequence;
        if (needsAckId || needsHistory) {
          state.acknowledgedNotifications = [...new Set([
            ...(state.acknowledgedNotifications ?? []), id,
          ])].slice(-NOTIFICATION_HISTORY_LIMIT);
          if (hasSeq) {
            state.acknowledgementHistory = [
              ...(state.acknowledgementHistory ?? []).filter((entry) => entry.notificationId !== id),
              { notificationId: id, sequence },
            ].slice(-NOTIFICATION_HISTORY_LIMIT);
          }
          state.orphanAcksIngested = true;
        }
        if ((state.notificationHistory ?? []).some((entry) => entry.notificationId === id)) {
          state.notificationHistory = state.notificationHistory.filter((entry) => entry.notificationId !== id);
          state.orphanAcksIngested = true;
        }
      }
    } catch {
      // 损坏/半写或不可读的非当前 ack 不在此新增异常路径，保持原有超 300s 尽力清理口径
    }
    const info = await fs.stat(candidate).catch(() => null);
    if (info && Date.now() - info.mtimeMs > 300_000) {
      // 只登记待删清单，待 state（或含新投递的 state）成功持久化后由 finalizeAcknowledgement 删除；
      // confirm 未执行/失败时文件原样保留，下轮扫描重新入库，杜绝「文件已删但历史没落盘」窗口。
      state.pendingAckCleanup = [...new Set([...(state.pendingAckCleanup ?? []), candidate])];
    }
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
  const batchSequence = parsed.sequence ?? state.pendingNotification.sequence;
  state.pendingNotification = null;
  state.consumedAckFile = file;
  state.acknowledgedNotifications = [...new Set([
    ...(state.acknowledgedNotifications ?? []), pendingId,
  ])].slice(-NOTIFICATION_HISTORY_LIMIT);
  if (Number.isInteger(batchSequence) && batchSequence >= 0) {
    state.acknowledgementHistory = [
      ...(state.acknowledgementHistory ?? []).filter((entry) => entry.notificationId !== pendingId),
      { notificationId: pendingId, sequence: batchSequence },
    ].slice(-NOTIFICATION_HISTORY_LIMIT);
  }
  // 已接住的通知无需再被 wait 读到：清理它在 outbox 的全部副本
  await removeNotificationsOf(statePath, pendingId);
  return state;
}

export async function finalizeAcknowledgement(state) {
  if (state.consumedAckFile) {
    await fs.rm(state.consumedAckFile, { force: true });
    state.consumedAckFile = null;
  }
  for (const file of state.pendingAckCleanup ?? []) {
    await fs.rm(file, { force: true }).catch(() => {});
  }
  state.pendingAckCleanup = [];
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

function cloneNotice(record, includeContent = false) {
  return {
    name: record.name,
    base: record.base,
    taskname: record.taskname,
    sourceName: record.sourceName,
    noticeKey: record.noticeKey,
    sequence: record.sequence,
    round: record.round,
    revision: record.revision,
    lifecycle: record.lifecycle,
    from: record.from,
    to: record.to,
    file: record.file,
    hash: record.hash,
    expired: record.expired === true,
    ...(includeContent ? { excerpt: record.excerpt, truncated: record.truncated } : {}),
  };
}

async function readNoticeRecord(directory, area, entry) {
  const file = path.join(directory, area === 'archived' ? 'archive' : '', entry.name);
  let content;
  try {
    content = await readStableFile(file);
  } catch (error) {
    if (error.code === 'ENOENT') {
      const retry = new Error(`扫描期间文件发生移动：${entry.name}`);
      retry.code = 'WATCH_SNAPSHOT_RETRY';
      throw retry;
    }
    throw error;
  }
  return {
    ...entry,
    area,
    file,
    hash: hashContent(content),
    excerpt: content.slice(0, NOTICE_EXCERPT_LIMIT),
    truncated: content.length > NOTICE_EXCERPT_LIMIT,
  };
}

export async function buildMailboxSnapshot({
  mode, agent, mailboxRoot, config, machine = null, previousSnapshot = emptySnapshot(), legacySeen = null,
  stats = null,
}) {
  const directory = path.join(mailboxRoot, mode);
  const activeNames = await listFiles(directory);
  const archivedNames = await listFiles(path.join(directory, 'archive'), true);
  const problems = [];
  const activeByChain = new Map();
  const archiveByChain = new Map();
  const notices = [];
  const tasks = [];

  for (const [area, names] of [['active', activeNames], ['archived', archivedNames]]) {
    for (const name of names) {
      if (mode === 'task') {
        const notice = parseNoticeFilename(name, config, machine);
        if (notice) {
          notices.push({ ...notice, area });
          continue;
        }
      }
      let entry;
      try {
        entry = parseMailboxFilename(name, config, machine);
      } catch (error) {
        if (area === 'active' && name.includes(`@${agent}`)) {
          problems.push({ code: 'WATCH_NAME_INVALID', detail: `${name}: ${error.message}` });
        }
        continue;
      }
      if (!acceptsEntry(entry, mode, agent)) {
        if (area === 'active' && name.includes(`@${agent}`)) {
          problems.push({ code: 'WATCH_UNPARSED_FILE', detail: `${mode}/${name} 不符合信箱类型或命名` });
        }
        continue;
      }
      if (area === 'active') {
        const roleProblems = mailboxRoleProblems(entry, config, machine);
        if (roleProblems.length > 0) {
          for (const detail of roleProblems) problems.push({ code: 'WATCH_ROLE_INVALID', detail: `${name}: ${detail}` });
          continue;
        }
      }
      const target = area === 'active' ? activeByChain : archiveByChain;
      if (!target.has(entry.base)) target.set(entry.base, []);
      target.get(entry.base).push(entry);
      tasks.push({ ...entry, area });
    }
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
    // report 模式若同时存在 cancel 回执与普通报告：cancel 在 compareTaskVersions 中排序更高，
    // 若盲取 at(-1) 会把新普通报告永远藏在 cancel 后面；优先取最高普通 active 报告作为当前投递记录。
    const ordinaryActive = mode === 'report' ? activeRecords.filter((item) => item.lifecycle === 'active') : [];
    const active = (ordinaryActive.length > 0 ? ordinaryActive.at(-1) : activeRecords.at(-1)) ?? null;
    if (activeRecords.length > 1) {
      const sameVersion = activeRecords.filter((item) => compareTaskVersions(item, active) === 0);
      if (sameVersion.length > 1) problems.push({ code: 'WATCH_VERSION_CONFLICT', detail: `${base}: 同一版本存在多个活跃文件` });
    }
    if (!active && archiveRecords.length === 0 && !previousChains[base]) continue;
    const otherActiveNames = activeRecords.filter((item) => item.name !== active?.name).map((item) => item.name);
    current.chains[base] = {
      active: active ? cloneActive(active) : null,
      otherActiveNames,
      archived: archiveRecords.map(cloneActive),
    };
    if (active) retained.chains[base] = { active: cloneActive(active), otherActiveNames };
  }

  const previousNotices = previousSnapshot?.notices ?? {};
  const validation = mode === 'task'
    ? validateNoticeSet(notices, tasks, config, machine)
    : { problems: [], valid: new Map() };
  for (const problem of validation.problems) {
    if (problem.entry.area === 'active' && problem.entry.to === agent) {
      problems.push({ code: `WATCH_${problem.code}`, detail: `${problem.entry.name}: ${problem.detail}` });
    }
  }
  const archivedHighWater = new Map();
  for (const notice of validation.valid.values()) {
    if (notice.area !== 'archived' || notice.to !== agent) continue;
    archivedHighWater.set(notice.noticeKey, Math.max(archivedHighWater.get(notice.noticeKey) ?? 0, notice.sequence));
  }
  for (const notice of notices) {
    const key = `active:${notice.name}`;
    if (notice.to !== agent || !validation.valid.has(key) || previousNotices[notice.name]) continue;
    const previousHighWater = Math.max(
      archivedHighWater.get(notice.noticeKey) ?? 0,
      ...Object.values(previousNotices)
        .filter((item) => item.active?.noticeKey === notice.noticeKey)
        .map((item) => item.active.sequence),
    );
    if (notice.sequence <= previousHighWater) {
      validation.valid.delete(key);
      problems.push({
        code: 'WATCH_NOTICE_SEQUENCE_REGRESSED',
        detail: `${notice.name} 序号 ${notice.sequence} 不大于已通知高水位 ${previousHighWater}`,
      });
    }
  }

  const chainReport = mode === 'task'
    ? collectChains(mailboxRoot, config, machine, {
      listed: { taskActive: activeNames, taskArchived: archivedNames },
      deriveOnly: 'active-entries',
      includeTerminalBases: true,
    })
    : null;
  const chainStatuses = Object.fromEntries(
    (chainReport?.chains ?? []).map((chain) => [chain.base, chain.status]),
  );
  const terminalBases = new Set(chainReport?.terminalBases ?? []);
  const activeNotices = new Map();
  const archivedNotices = new Map();
  for (const notice of validation.valid.values()) {
    if (notice.to !== agent) continue;
    if (notice.area === 'archived'
        && !Object.prototype.hasOwnProperty.call(previousNotices, notice.name)) continue;
    const target = notice.area === 'active' ? activeNotices : archivedNotices;
    const record = await readNoticeRecord(directory, notice.area, notice);
    if (stats) {
      stats.noticeFullReads = (stats.noticeFullReads ?? 0) + 1;
      if (notice.area === 'archived') stats.archivedNoticeFullReads = (stats.archivedNoticeFullReads ?? 0) + 1;
    }
    record.expired = terminalBases.has(record.base) || previousNotices[record.name]?.active?.expired === true;
    target.set(notice.name, record);
  }
  const relevantNotices = new Set([
    ...Object.keys(previousNotices), ...activeNotices.keys(),
  ]);
  for (const name of [...relevantNotices].sort()) {
    const active = activeNotices.get(name) ?? null;
    const archived = archivedNotices.get(name) ?? null;
    if (!active && !archived && !previousNotices[name]) continue;
    current.notices[name] = {
      active: active ? cloneNotice(active, true) : null,
      archived: archived ? cloneNotice(archived, true) : null,
    };
    if (active) retained.notices[name] = { active: cloneNotice(active) };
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
  return { current, retained, problems, directory, chainStatuses };
}

/** 纯函数：执行者侧排队/清场提示。区分未交报告的实现链与已交报告待复审链，绝不建议重做待复审任务。 */
export function taskSchedulingSummary({ current, events = [], chainStatuses = {}, mode }) {
  if (mode !== 'task') return null;
  const activeRows = [];
  for (const [base, chain] of Object.entries(current?.chains ?? {})) {
    const task = chain?.active;
    if (!task || task.lifecycle === 'cancel_requested') continue;
    const status = chainStatuses[base] ?? '待实施';
    activeRows.push({
      chain: base,
      name: task.name,
      status,
      needsWork: status === '待实施' || status === '返工中',
    });
  }
  activeRows.sort((left, right) => left.name.localeCompare(right.name));
  const remainingActiveTasks = activeRows.map((row) => row.name);
  const workRows = activeRows.filter((row) => row.needsWork);
  const actionableTasks = workRows.map((row) => row.name);

  const annotatedEvents = events.map((item) => {
    const {
      schedulable: _s, blockingChains: _bc, blockingTasks: _bt,
      triageHint: _th, blockingTasksTotal: _btt, ...baseItem
    } = item;
    const annotateAppend = item.action === 'task_appended'
      && workRows.some((row) => row.chain === item.chain);
    if (!annotateAppend) return baseItem;
    const blockers = workRows.filter((row) => row.chain !== item.chain);
    const schedulable = blockers.length === 0;
    const allBlockingTasks = blockers.map((row) => row.name);
    const blockingTasks = allBlockingTasks.slice(0, BLOCKING_TASKS_DISPLAY_LIMIT);
    const truncated = blockers.length > BLOCKING_TASKS_DISPLAY_LIMIT;
    const triageHint = schedulable
      ? '当前追加任务前无其他未交报告的实现/返工链；结合优先级与 currentAssignments 调度。'
      : `追加排队：前序链尚未交报告（${truncated ? `${blockingTasks.join(', ')} 等 ${blockers.length} 个任务` : allBlockingTasks.join(', ')}）；`
        + '不要并发执行多条任务链，前序交报告后提醒主脑复审归档。';
    return {
      ...baseItem,
      schedulable,
      blockingChains: blockers.map((row) => row.chain),
      blockingTasks,
      ...(blockers.length >= BLOCKING_TASKS_DISPLAY_LIMIT ? { blockingTasksTotal: blockers.length } : {}),
      triageHint,
    };
  });

  const hasTaskArchived = annotatedEvents.some((item) => item.action === 'task_archived');
  const blockedAppended = annotatedEvents.filter((item) => item.action === 'task_appended' && item.schedulable === false);
  const readyAppended = annotatedEvents.filter((item) => item.action === 'task_appended' && item.schedulable === true);
  let actionHint = null;
  if (hasTaskArchived) {
    actionHint = actionableTasks.length > 0
      ? `前序链已归档，你名下仍有待实施/返工活跃任务：${actionableTasks.join(', ')}。`
        + '若当前无正在执行的任务，请立即读取任务书开工，不必再等 new_task。'
      : '前序链已归档；当前无待实施或返工中的任务（其余活跃链若已交报告则在等主脑复审）。'
        + '完成 ack 后按 next 重挂 wait，不要重复实现已交报告的任务。';
  } else if (blockedAppended.length > 0) {
    actionHint = blockedAppended.map((item) => (item.blockingTasksTotal > BLOCKING_TASKS_DISPLAY_LIMIT
      ? `${item.name} 排在 ${item.blockingTasks.join(', ')} 等 ${item.blockingTasksTotal} 个任务之后`
      : `${item.name} 排在 ${item.blockingTasks.join(', ')} 之后`)).join('；')
      + '。前序链尚未交报告时不要并发开工；若前序已交报告请提醒主脑复审归档，归档通知会给出剩余任务。';
  } else if (readyAppended.length > 0) {
    actionHint = `追加任务无未交报告的前序实现链：${readyAppended.map((item) => item.name).join(', ')}；`
      + '结合优先级与 currentAssignments 调度开工。';
  }
  return { events: annotatedEvents, remainingActiveTasks, actionableTasks, actionHint };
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

function noticeEvent(action, record) {
  return {
    action,
    kind: 'notice',
    chain: record.base,
    version: taskVersionLabel(record),
    round: record.round,
    revision: record.revision,
    lifecycle: record.lifecycle,
    sequence: record.sequence,
    sourceName: record.sourceName,
    name: record.name,
    taskname: record.taskname,
    file: record.file,
    hash: record.hash,
    from: record.from,
    to: record.to,
    excerpt: record.excerpt,
    truncated: record.truncated,
    advisory: true,
    expired: record.expired === true,
    abnormal: action === 'notice_mutated' || action === 'notice_vanished' ? true : undefined,
  };
}

function diffNoticeSnapshots(previousSnapshot, current) {
  const previousNotices = previousSnapshot?.notices ?? {};
  const events = [];
  const names = new Set([...Object.keys(previousNotices), ...Object.keys(current.notices)]);
  for (const name of [...names].sort()) {
    const previous = previousNotices[name]?.active ?? null;
    const currentNotice = current.notices[name];
    const active = currentNotice?.active ?? null;
    const archived = currentNotice?.archived ?? null;
    const record = active ?? archived;
    if (!previous) {
      if (active) events.push(noticeEvent(active.expired ? 'notice_expired' : 'notice_added', active));
      continue;
    }
    if (!record) {
      events.push(noticeEvent('notice_vanished', previous));
      continue;
    }
    if (previous.hash !== record.hash) {
      events.push(noticeEvent('notice_mutated', record));
      continue;
    }
    if (!previous.expired && record.expired) events.push(noticeEvent('notice_expired', record));
  }
  return events;
}

export function diffMailboxSnapshots({ previousSnapshot, current, mode }) {
  const previousChains = previousSnapshot?.chains ?? {};
  const currentChains = current.chains;
  const events = [];
  const bases = new Set([...Object.keys(previousChains), ...Object.keys(currentChains)]);
  for (const base of [...bases].sort()) {
    const previousChain = previousChains[base];
    const previous = previousChain?.active ?? null;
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
    if (mode === 'report' && previous.lifecycle === 'active' && record.lifecycle === 'cancel_requested'
        && previousChain?.otherActiveNames?.includes(record.name)) {
      // 普通报告归档后快照回退到此前就并存的 cancel 回执：该回执早已通知过，不得再次作为新 cancel 事件重播
      continue;
    }
    if (mode === 'report' && previous.lifecycle === 'cancel_requested' && record.lifecycle === 'active') {
      // cancel 回执是撤回终态标记，compareTaskVersions 会让 cancel 排在 active 之后；
      // 撤回之后的新普通报告（含改派/重开）是新交付流，不能按版本倒退误判而漏报 new_report。
      events.push({
        ...eventForActive(`new_${mode}`, base, record, null, currentChain, previousChains, mode),
        afterCancelReport: previous.name,
        previousReporter: previous.from,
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
  events.push(...diffNoticeSnapshots(previousSnapshot, current));
  return events;
}

function eventPriority(event) {
  if (event.abnormal) return 0;
  if (event.action === 'notice_expired') return 5;
  if (event.action === 'cancel_requested') return 1;
  if (event.action.includes('updated') || event.action.includes('rework')) return 2;
  if (event.action.includes('appended') || event.action.includes('new_')) return 3;
  return 4;
}

function mergeEventKey(event) {
  return event.kind === 'notice'
    ? `${event.kind}:${event.name}`
    : event.chain === '<mailbox>'
      ? `${event.kind}:${event.chain}:${event.action}:${event.problem?.code ?? ''}:${event.problem?.detail ?? ''}`
      : `${event.kind}:${event.chain}`;
}

function mergeEvents(pendingEvents, newEvents) {
  const result = new Map();
  for (const event of pendingEvents) result.set(mergeEventKey(event), event);
  for (const event of newEvents) result.set(mergeEventKey(event), event);
  return [...result.values()].sort((left, right) => eventPriority(left) - eventPriority(right)
    || left.chain.localeCompare(right.chain)
    || (left.sequence ?? 0) - (right.sequence ?? 0)
    || left.name.localeCompare(right.name));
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
  const mergedEvents = mergeEvents(pending?.events ?? [], freshEvents);
  const scheduling = taskSchedulingSummary({
    current: scan.current,
    events: mergedEvents,
    chainStatuses: scan.chainStatuses ?? {},
    mode,
  });
  const events = scheduling ? scheduling.events : mergedEvents;
  const idEvents = events.map(({ fresh: _dropFresh, ...rest }) => rest);
  const currentAssignments = assignmentsFor(scan.current);
  const id = pending && !hasFresh
    ? pending.id
    : notificationIdFor(previousSnapshot, scan.retained, idEvents);
  const freshKeySet = new Set((Array.isArray(freshEvents) ? freshEvents : []).map(mergeEventKey));
  const finalEvents = idEvents.map((item) => ({ ...item, fresh: freshKeySet.has(mergeEventKey(item)) }));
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
    events: finalEvents,
    currentAssignments,
    ...(scheduling ? {
      remainingActiveTasks: scheduling.remainingActiveTasks,
      actionableTasks: scheduling.actionableTasks,
      actionHint: scheduling.actionHint,
    } : {}),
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
    if (latest.scope && !sameMailboxScope(latest.scope, scan.scope)) {
      const failure = new Error(`确认时信箱 scope 已变化：${scan.statePath}`);
      failure.code = 'WATCH_STATE_SCOPE_CONFLICT';
      throw failure;
    }
    const previousState = structuredClone({
      scope: latest.scope,
      notifiedSnapshot: latest.notifiedSnapshot,
      pendingNotification: latest.pendingNotification,
      sequence: latest.sequence ?? 0,
      notificationHistory: latest.notificationHistory ?? [],
      acknowledgedNotifications: latest.acknowledgedNotifications ?? [],
      acknowledgementHistory: latest.acknowledgementHistory ?? [],
    });
    const stateExisted = await fs.access(scan.statePath).then(() => true).catch(() => false);
    latest.scope = scan.scope;
    latest.notifiedSnapshot = scan.retained;
    latest.sequence = Math.max(latest.sequence ?? 0, sequence);
    const consumedAckIds = new Set(state.acknowledgedNotifications ?? []);
    latest.acknowledgedNotifications = [...new Set([
      ...(latest.acknowledgedNotifications ?? []), ...consumedAckIds,
    ])].slice(-NOTIFICATION_HISTORY_LIMIT);
    latest.acknowledgementHistory = [
      ...(latest.acknowledgementHistory ?? []),
      ...(state.acknowledgementHistory ?? []).filter(
        (entry) => !(latest.acknowledgementHistory ?? []).some((item) => item.notificationId === entry.notificationId),
      ),
    ].slice(-NOTIFICATION_HISTORY_LIMIT);
    latest.notificationHistory = (latest.notificationHistory ?? [])
      .filter((entry) => !consumedAckIds.has(entry.notificationId));
    if (requireAck && latest.pendingNotification && latest.pendingNotification.id !== id) {
      const oldPending = latest.pendingNotification;
      const lateAck = await readAcknowledgement(scan.statePath, oldPending.id);
      if (lateAck) {
        // consume 之后、confirm 之前落盘的 ack：必须并入确认历史，否则 ack 文件 300s 清理后旧 id 退化为未知。
        const sequence = lateAck.sequence ?? oldPending.sequence;
        latest.acknowledgedNotifications = [...new Set([
          ...(latest.acknowledgedNotifications ?? []), oldPending.id,
        ])].slice(-NOTIFICATION_HISTORY_LIMIT);
        if (Number.isInteger(sequence) && sequence >= 0) {
          latest.acknowledgementHistory = [
            ...(latest.acknowledgementHistory ?? []).filter((entry) => entry.notificationId !== oldPending.id),
            { notificationId: oldPending.id, sequence },
          ].slice(-NOTIFICATION_HISTORY_LIMIT);
        }
        latest.notificationHistory = latest.notificationHistory
          .filter((entry) => entry.notificationId !== oldPending.id);
      } else if (!consumedAckIds.has(oldPending.id)) {
        latest.notificationHistory = [
          ...latest.notificationHistory.filter((entry) => entry.notificationId !== oldPending.id),
          {
            notificationId: oldPending.id,
            supersededBy: id,
            ...(Number.isInteger(oldPending.sequence) ? { sequence: oldPending.sequence } : {}),
          },
        ].slice(-NOTIFICATION_HISTORY_LIMIT);
      }
    }
    latest.pendingNotification = requireAck ? {
      id,
      sequence,
      events: finalEvents,
      currentAssignments,
      ...(scheduling ? {
        remainingActiveTasks: scheduling.remainingActiveTasks,
        actionableTasks: scheduling.actionableTasks,
        actionHint: scheduling.actionHint,
      } : {}),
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
    // 否则 wait 会先交付过期 notificationId 或被同一通知反复唤醒。
    if (requireAck) await pruneNotificationsExcept(scan.statePath, new Set([id]));
  };
  return { event, confirm };
}
