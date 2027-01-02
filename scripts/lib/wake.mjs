// wake.mjs · 唤醒通道核心（自动触发判定 / 短互斥锁 / 记录与压制表 / 手动补推 / push 驱动后端适配（codex-queue / command-argv））
//
// 依赖方向：config 单一事实源来自 teamwork-config.mjs；同步 pending 读取与锁外粗读来自
// mailbox-snapshot.mjs。本模块绝不 import mailbox-watch.mjs / doctor.mjs（防循环依赖），
// 也不使用自身 import.meta.url 充当 mailbox-watch 脚本路径（由调用方传入）。
import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CONFIG_ENV,
  WAKE_KIND_META,
  agentById,
  resolveWakeKind,
  stripBom,
  validateTeamworkConfig,
} from './teamwork-config.mjs';
import {
  getWakeDriverForKind,
  normalizeComparableWake,
} from './wake-drivers.mjs';
import {
  filterAcknowledgedPending,
  readDeliveryState,
  readPendingStateSync,
} from './mailbox-snapshot.mjs';

export const WAKE_LOCK_STALE_MS = 30_000;
export const WAKE_INFLIGHT_GRACE_MS = 15_000;
const WAKE_UNCONSUMED_INFO_MS = 600_000;
const WAKE_LOCK_BUSY_RETRY_MS = 15;
const WAKE_AUDIT_MAX_BYTES = 1024 * 1024;
const WAKE_RECORD_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const WAKE_RECORD_MAX_COUNT = 500;
const WAKE_NOTIFICATION_ID_RE = /^nf-[a-f0-9]{20}$/;
const WAKE_WORK_ACTIONS = ['new_task', 'task_appended', 'task_rework', 'task_updated', 'task_reopened'];

export function toPosixPath(value) {
  return String(value ?? '').replace(/\\/g, '/');
}

export function wakeDirFor(watchStateDir) {
  return path.join(watchStateDir, 'wake');
}

export function wakeRecordsDirFor(watchStateDir) {
  return path.join(wakeDirFor(watchStateDir), 'records');
}

export function wakeRecordPathFor(watchStateDir, notificationId) {
  return path.join(wakeRecordsDirFor(watchStateDir), `${notificationId}.json`);
}

export function wakeSuppressionPathFor(watchStateDir, mode, agent) {
  return path.join(wakeDirFor(watchStateDir), `${mode}-${agent}.suppression.json`);
}

export function wakePushLockPathFor(watchStateDir, mode, agent) {
  return path.join(wakeDirFor(watchStateDir), `${mode}-${agent}.push.lock`);
}

export function wakeLockErrorPathFor(watchStateDir) {
  return path.join(wakeDirFor(watchStateDir), 'wake-lock-error.json');
}

export function wakeAuditPathFor(watchStateDir) {
  return path.join(wakeDirFor(watchStateDir), 'wake-audit.jsonl');
}

function resolveNow(value) {
  if (typeof value === 'function') return value();
  if (Number.isFinite(value)) return value;
  return Date.now();
}

/** 本机主目录脱敏：homeDir 前缀替换为 `~`。 */
export function maskHome(value, homeDir = os.homedir()) {
  if (typeof value !== 'string' || value === '') return value ?? null;
  if (typeof homeDir !== 'string' || homeDir === '') return value;
  const candidates = new Set([
    homeDir,
    homeDir.replace(/\\/g, '/'),
    homeDir.replace(/\//g, '\\'),
  ]);
  const isBoundary = (text, index) => index >= text.length || text[index] === '/' || text[index] === '\\';
  for (const home of candidates) {
    if (!home) continue;
    if (value === home) return '~';
    if (value.startsWith(home) && isBoundary(value, home.length)) {
      return `~${value.slice(home.length)}`;
    }
    if ((process.platform === 'win32' || home.includes('\\'))
        && value.toLowerCase().startsWith(home.toLowerCase())
        && isBoundary(value, home.length)) {
      return `~${value.slice(home.length)}`;
    }
  }
  return value;
}

// ---------------------------------------------------------------------------
// 自动触发纯函数（无文件 IO）
// ---------------------------------------------------------------------------

/** 「上一 pending 已被妥善处理」判定：仅 ok / skip / 新鲜 inflight 为 true。 */
export function hasHandledRecord(record, now = Date.now(), timeoutMs = 15_000) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  if (record.status === 'ok' || record.status === 'skip') return true;
  if (record.status === 'inflight' && Number.isFinite(record.spawnAt)
      && now - record.spawnAt <= timeoutMs + WAKE_INFLIGHT_GRACE_MS) {
    return true;
  }
  return false;
}

export function decideAutoWake({
  event, suppressionEntries = [], now = Date.now(), previousHasRecord = true,
} = {}) {
  const currentAssignments = Array.isArray(event?.currentAssignments) ? event.currentAssignments : [];
  const activeAssignments = currentAssignments.filter((item) => item && item.state !== 'cancel_requested');
  const actionableNames = new Set(Array.isArray(event?.actionableTasks) ? event.actionableTasks : []);
  const actionableChains = new Set(
    activeAssignments
      .filter((item) => actionableNames.has(path.basename(String(item.file ?? ''))))
      .map((item) => item.chain),
  );
  const allEvents = Array.isArray(event?.events) ? event.events : [];
  const freshEvents = Array.isArray(event?.freshEvents) ? event.freshEvents : [];
  const srcEvents = (event?.previousPending && previousHasRecord === true) ? freshEvents : allEvents;

  const nextSup = new Map();
  for (const entry of Array.isArray(suppressionEntries) ? suppressionEntries : []) {
    if (!entry || typeof entry.chain !== 'string') continue;
    if (!activeAssignments.some((item) => item.chain === entry.chain)) continue;
    if (!actionableChains.has(entry.chain)) continue;
    nextSup.set(entry.chain, {
      chain: entry.chain,
      blockingChains: Array.isArray(entry.blockingChains) ? entry.blockingChains : [],
      suppressedAt: entry.suppressedAt ?? now,
    });
  }

  const annotatedFor = (candidate) => allEvents.find(
    (item) => item && item.chain === candidate.chain && item.action === candidate.action,
  ) ?? candidate;
  const readyMap = new Map();
  for (const candidate of srcEvents) {
    if (!candidate || !WAKE_WORK_ACTIONS.includes(candidate.action)) continue;
    const assign = activeAssignments.find((item) => item.chain === candidate.chain);
    if (!assign) continue;
    if (candidate.action === 'task_appended' && annotatedFor(candidate)?.schedulable === false) {
      const annotated = annotatedFor(candidate);
      nextSup.set(candidate.chain, {
        chain: candidate.chain,
        blockingChains: Array.isArray(annotated?.blockingChains) ? annotated.blockingChains : [],
        suppressedAt: now,
      });
      continue;
    }
    const existing = nextSup.get(candidate.chain);
    if (existing && existing.blockingChains.some(
      (blockingChain) => blockingChain !== candidate.chain && actionableChains.has(blockingChain),
    )) {
      continue;
    }
    if (actionableNames.has(candidate.name) || candidate.action === 'task_updated') {
      readyMap.set(candidate.chain, assign.file);
      nextSup.delete(candidate.chain);
    }
  }

  const releasedChains = srcEvents
    .filter((item) => item && (item.action === 'task_archived' || item.action === 'cancel_requested'))
    .map((item) => item.chain);
  const handoffMap = new Map();
  for (const entry of [...nextSup.values()]) {
    if (!entry.blockingChains.some((blockingChain) => releasedChains.includes(blockingChain))) continue;
    const remainingBlockers = entry.blockingChains.filter(
      (blockingChain) => blockingChain !== entry.chain
        && !releasedChains.includes(blockingChain)
        && actionableChains.has(blockingChain),
    );
    if (remainingBlockers.length === 0 && actionableChains.has(entry.chain)) {
      const assign = activeAssignments.find((item) => item.chain === entry.chain);
      if (assign) {
        handoffMap.set(entry.chain, assign.file);
        nextSup.delete(entry.chain);
      }
    }
  }

  const pushChains = [...new Set([...readyMap.keys(), ...handoffMap.keys()])]
    .sort((left, right) => left.localeCompare(right));
  if (pushChains.length > 0) {
    const targetFiles = pushChains.map((chain) => readyMap.get(chain) ?? handoffMap.get(chain));
    const reason = readyMap.size && handoffMap.size
      ? 'mixed'
      : (readyMap.size ? 'direct' : 'handoff');
    return {
      decision: 'push',
      reason,
      targetFiles,
      nextSuppressionEntries: [...nextSup.values()],
    };
  }
  return {
    decision: 'skip',
    reason: 'no_actionable_event',
    targetFiles: [],
    nextSuppressionEntries: [...nextSup.values()],
  };
}

const REPORT_WAKE_WORK_ACTIONS = Object.freeze([
  'new_report', 'report_appended', 'report_reopened', 'report_updated', 'report_rework',
]);

export function isReportActionableEvent(item) {
  return Boolean(item && (
    REPORT_WAKE_WORK_ACTIONS.includes(item.action)
    || item.action === 'cancel_requested'
    || item.abnormal === true
  ));
}

export function isReportNonActionableDelivery(event) {
  const fresh = Array.isArray(event?.freshEvents) ? event.freshEvents : [];
  return Boolean(
    event && typeof event === 'object'
    && event.isRetry !== true
    && !event.previousPending
    && fresh.length > 0
    && fresh.every((item) => !isReportActionableEvent(item)),
  );
}

export function decideReportAutoWake({ event, previousHasRecord = true } = {}) {
  const allEvents = Array.isArray(event?.events) ? event.events : [];
  const freshEvents = Array.isArray(event?.freshEvents) ? event.freshEvents : [];
  const srcEvents = (event?.previousPending && previousHasRecord === true) ? freshEvents : allEvents;
  const shouldPush = srcEvents.some(isReportActionableEvent);
  return shouldPush
    ? { decision: 'push', reason: 'report_work', targetFiles: [], nextSuppressionEntries: [] }
    : { decision: 'skip', reason: 'report_no_actionable_event', targetFiles: [], nextSuppressionEntries: [] };
}

/** 记录 `lastSpawnAt` 传递不变量：收集所有有限候选时间戳取最大值。 */
export function mergeLastSpawnAt(prevRecord, newSpawnAt) {
  const candidates = [];
  if (prevRecord && typeof prevRecord === 'object' && !Array.isArray(prevRecord)) {
    if (Number.isFinite(prevRecord.lastSpawnAt)) candidates.push(prevRecord.lastSpawnAt);
    if (Number.isFinite(prevRecord.spawnAt)) candidates.push(prevRecord.spawnAt);
  }
  if (Number.isFinite(newSpawnAt)) candidates.push(newSpawnAt);
  return candidates.length > 0 ? Math.max(...candidates) : null;
}

// ---------------------------------------------------------------------------
// 同步原子写与记录清理
// ---------------------------------------------------------------------------

function writeJsonAtomicSync(fsImpl, filePath, data) {
  const directory = path.dirname(filePath);
  if (typeof fsImpl.mkdirSync === 'function') fsImpl.mkdirSync(directory, { recursive: true });
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fsImpl.writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fsImpl.renameSync(temporary, filePath);
  } catch (error) {
    try { fsImpl.rmSync(temporary, { force: true }); } catch { /* best-effort */ }
    throw error;
  }
}

export function cleanupRecordsBestEffort({
  watchStateDir, now, currentNotificationId = null, stateFilePath = null, extraKeepIds = [], fsImpl = fsSync,
} = {}) {
  let removedCount = 0;
  try {
    const directory = wakeRecordsDirFor(watchStateDir);
    let names;
    try {
      names = fsImpl.readdirSync(directory);
    } catch {
      return 0;
    }
    const keep = new Set();
    if (typeof currentNotificationId === 'string') keep.add(currentNotificationId);
    if (Array.isArray(extraKeepIds)) {
      for (const id of extraKeepIds) {
        if (typeof id === 'string' && id !== '') keep.add(id);
      }
    }
    if (typeof stateFilePath === 'string' && stateFilePath !== '') {
      try {
        const state = readPendingStateSync(stateFilePath);
        if (state?.pendingNotification?.id) keep.add(state.pendingNotification.id);
      } catch { /* state 不可读时只保护本次 id */ }
    }
    const entries = [];
    for (const name of Array.isArray(names) ? names : []) {
      if (typeof name !== 'string' || !name.endsWith('.json')) continue;
      const file = path.join(directory, name);
      let stat;
      try { stat = fsImpl.statSync(file); } catch { continue; }
      const id = name.slice(0, -'.json'.length);
      let parsed = null;
      try { parsed = JSON.parse(stripBom(fsImpl.readFileSync(file, 'utf8'))); } catch { parsed = null; }
      const at = parsed && typeof parsed === 'object' && Number.isFinite(parsed.at)
        ? parsed.at
        : (Number.isFinite(stat?.mtimeMs) ? stat.mtimeMs : 0);
      entries.push({ file, id, at, name });
    }
    const retained = [];
    for (const entry of entries) {
      if (!keep.has(entry.id) && entry.at < now - WAKE_RECORD_RETENTION_MS) {
        try {
          fsImpl.unlinkSync(entry.file);
          removedCount += 1;
        } catch { /* ignore */ }
        continue;
      }
      retained.push(entry);
    }
    if (retained.length > WAKE_RECORD_MAX_COUNT) {
      const removable = retained
        .filter((entry) => !keep.has(entry.id))
        .sort((left, right) => left.at - right.at || left.name.localeCompare(right.name));
      const excess = Math.min(retained.length - WAKE_RECORD_MAX_COUNT, removable.length);
      for (let index = 0; index < excess; index += 1) {
        try {
          fsImpl.unlinkSync(removable[index].file);
          removedCount += 1;
        } catch { /* ignore */ }
      }
    }
  } catch { /* best-effort */ }
  return removedCount;
}

// skip 分支清理的外部节流（key = watchStateDir）：本函数仅做触发判定，清理本体不节流。
const skipCleanupLastRunAt = new Map();
const SKIP_CLEANUP_INTERVAL_MS = 60_000;

function shouldRunSkipRecordCleanup(watchStateDir, clockNow = () => Date.now(), fsImpl = fsSync) {
  const current = clockNow();
  const last = skipCleanupLastRunAt.get(watchStateDir);
  if (last === undefined || current - last >= SKIP_CLEANUP_INTERVAL_MS) {
    skipCleanupLastRunAt.set(watchStateDir, current);
    return true;
  }
  let recordCount = 0;
  try {
    const names = fsImpl.readdirSync(wakeRecordsDirFor(watchStateDir));
    for (const name of Array.isArray(names) ? names : []) {
      if (typeof name === 'string' && name.endsWith('.json')) recordCount += 1;
    }
  } catch {
    recordCount = 0;
  }
  if (recordCount > WAKE_RECORD_MAX_COUNT) {
    skipCleanupLastRunAt.set(watchStateDir, current);
    return true;
  }
  return false;
}

/** 仅测试用：重置 skip 清理节流表。 */
export function __resetSkipCleanupThrottleForTest() {
  skipCleanupLastRunAt.clear();
}

/** 扫描 records/ 计算本 (agent, mode) 的最近真实 spawn 时间（含不可归属文件的 mtime 保守候选）。 */
export function scanLastSpawnAtSync({ watchStateDir, agent, mode, fsImpl = fsSync } = {}) {
  const directory = wakeRecordsDirFor(watchStateDir);
  let names;
  try {
    names = fsImpl.readdirSync(directory);
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, lastSpawnAt: 0 };
    return { ok: false, code: 'WAKE_LEDGER_UNREADABLE', message: String(error?.message ?? error) };
  }
  let max = 0;
  for (const name of Array.isArray(names) ? names : []) {
    if (typeof name !== 'string' || !name.endsWith('.json')) continue;
    const file = path.join(directory, name);
    let parsed = null;
    let attributable = false;
    try {
      parsed = JSON.parse(stripBom(fsImpl.readFileSync(file, 'utf8')));
      attributable = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        && typeof parsed.agent === 'string' && typeof parsed.mode === 'string';
    } catch {
      attributable = false;
    }
    if (attributable) {
      if (parsed.agent === agent && parsed.mode === mode) {
        const stamp = Number.isFinite(parsed.lastSpawnAt)
          ? parsed.lastSpawnAt
          : (Number.isFinite(parsed.spawnAt) ? parsed.spawnAt : null);
        if (stamp !== null && stamp > max) max = stamp;
      }
      continue;
    }
    try {
      const stat = fsImpl.statSync(file);
      if (Number.isFinite(stat?.mtimeMs) && stat.mtimeMs > max) max = stat.mtimeMs;
    } catch { /* ignore */ }
  }
  return { ok: true, lastSpawnAt: max };
}

/** 纯只读收集 wake/records/*.json：绝不创建目录、绝不写删任何文件。 */
export function listWakeRecordsReadOnly(stateDir, { fsImpl = fsSync } = {}) {
  const directory = wakeRecordsDirFor(stateDir);
  let entries;
  try {
    entries = fsImpl.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { records: [], unreadableCount: 0 };
    }
    return { records: [], unreadableCount: 1 };
  }
  const records = [];
  let unreadableCount = 0;
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry.name !== 'string') continue;
    if (typeof entry.isDirectory === 'function' && entry.isDirectory()) continue;
    if (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) continue;
    if (!entry.name.endsWith('.json')) continue;
    const file = path.join(directory, entry.name);
    let text;
    try {
      text = fsImpl.readFileSync(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      unreadableCount += 1;
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(stripBom(text));
    } catch {
      unreadableCount += 1;
      continue;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      unreadableCount += 1;
      continue;
    }
    records.push(parsed);
  }
  return { records, unreadableCount };
}

// ---------------------------------------------------------------------------
// 短互斥锁（硬链原子发布 + 隔离名接管/释放；纯同步；整体不抛）
// ---------------------------------------------------------------------------

function acquireNamedMutex(watchStateDir, lockPath, options = {}, meta = {}) {
  const { maxWaitMs = 0, fsImpl = fsSync, hooks = {} } = options ?? {};
  const agent = meta.agent ?? null;
  const mode = meta.mode ?? null;
  const nowFn = typeof hooks.now === 'function' ? hooks.now : () => Date.now();
  try {
    const wakeDir = wakeDirFor(watchStateDir);
    const markerPath = wakeLockErrorPathFor(watchStateDir);
    const budget = Number.isFinite(maxWaitMs) ? Math.max(0, maxWaitMs) : 0;
    const deadline = nowFn() + budget;

    const makeRelease = (token) => function release() {
      try {
        const isolatePath = `${lockPath}.release.${token}`;
        try {
          fsImpl.renameSync(lockPath, isolatePath);
        } catch {
          return;
        }
        let moved = null;
        try { moved = JSON.parse(fsImpl.readFileSync(isolatePath, 'utf8')); } catch { moved = null; }
        if (moved !== null && typeof moved === 'object' && !Array.isArray(moved) && moved.token === token) {
          try { fsImpl.rmSync(isolatePath, { force: true }); } catch { /* ignore */ }
          return;
        }
        try {
          fsImpl.linkSync(isolatePath, lockPath);
          fsImpl.rmSync(isolatePath, { force: true });
        } catch { /* 保留 orphan 不删 */ }
      } catch { /* best-effort 不抛 */ }
    };

    const attemptOnce = () => {
      try {
        if (typeof fsImpl.mkdirSync === 'function') fsImpl.mkdirSync(wakeDir, { recursive: true });
      } catch (error) {
        return { ok: false, reason: 'lock_error', code: error?.code ?? 'WATCH_FAILED' };
      }
      for (let round = 0; round < 5; round += 1) {
        const token = randomUUID();
        const createdAt = nowFn();
        const tmpPath = `${lockPath}.tmp.${process.pid}.${randomUUID()}`;
        let tmpError = null;
        let linkError = null;
        let linkSucceeded = false;
        try {
          let fd = null;
          try {
            fd = fsImpl.openSync(tmpPath, 'wx');
            fsImpl.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: createdAt }), 'utf8');
            fsImpl.closeSync(fd);
            fd = null;
          } catch (error) {
            tmpError = error;
          } finally {
            if (fd !== null) {
              try { fsImpl.closeSync(fd); } catch { /* ignore */ }
            }
          }
          if (!tmpError) {
            try {
              fsImpl.linkSync(tmpPath, lockPath);
              linkSucceeded = true;
            } catch (error) {
              linkError = error;
            }
          }
        } finally {
          try { fsImpl.unlinkSync(tmpPath); } catch { /* ignore */ }
        }
        if (tmpError) {
          return { ok: false, reason: 'lock_error', code: tmpError?.code ?? 'WATCH_FAILED' };
        }
        if (linkSucceeded) {
          try { hooks.afterCreateVerify?.(lockPath, token); } catch { /* test hook */ }
          let readBack = null;
          try { readBack = JSON.parse(fsImpl.readFileSync(lockPath, 'utf8')); } catch { readBack = null; }
          if (readBack === null || typeof readBack !== 'object' || readBack.token !== token) {
            return { ok: false, reason: 'lock_lost' };
          }
          try { fsImpl.unlinkSync(markerPath); } catch { /* best-effort 清除共享标记 */ }
          return { ok: true, release: makeRelease(token), token, lockPath, at: createdAt };
        }
        if (linkError?.code !== 'EEXIST') {
          const code = linkError?.code ?? 'WATCH_FAILED';
          try {
            writeJsonAtomicSync(fsImpl, markerPath, {
              at: nowFn(),
              agent,
              mode,
              code,
              message: String(linkError?.message ?? linkError),
            });
          } catch { /* best-effort */ }
          try {
            console.error(`wake_warning=WAKE_LOCK_LINK_FAILED:${code}:${toPosixPath(wakeDir)}`);
          } catch { /* ignore */ }
          return { ok: false, reason: 'lock_error', code };
        }
        // EEXIST：既有锁分支
        let rawLock;
        try {
          rawLock = fsImpl.readFileSync(lockPath, 'utf8');
        } catch (error) {
          if (error?.code === 'ENOENT') continue;
          return { ok: false, reason: 'lock_error', code: error?.code ?? 'WATCH_FAILED' };
        }
        let lockRecord = null;
        try { lockRecord = JSON.parse(rawLock); } catch { lockRecord = null; }
        const lockValid = lockRecord !== null && typeof lockRecord === 'object' && !Array.isArray(lockRecord)
          && typeof lockRecord.token === 'string' && lockRecord.token !== ''
          && Number.isFinite(lockRecord.at);
        if (!lockValid) {
          try { console.error(`wake_warning=WAKE_LOCK_CORRUPT:${toPosixPath(lockPath)}`); } catch { /* ignore */ }
          return { ok: false, reason: 'lock_corrupt' };
        }
        if (nowFn() - lockRecord.at <= WAKE_LOCK_STALE_MS) {
          return { ok: false, reason: 'lock_busy' };
        }
        const observedToken = lockRecord.token;
        const isolatePath = `${lockPath}.stale.${randomUUID()}`;
        try { hooks.beforeStaleTakeover?.(lockPath, observedToken, isolatePath); } catch { /* test hook */ }
        try {
          fsImpl.renameSync(lockPath, isolatePath);
        } catch (error) {
          if (error?.code === 'ENOENT') continue;
          if (error?.code === 'EPERM' || error?.code === 'EBUSY') {
            return { ok: false, reason: 'lock_busy' };
          }
          return { ok: false, reason: 'lock_error', code: error?.code ?? 'WATCH_FAILED' };
        }
        let moved = null;
        try { moved = JSON.parse(fsImpl.readFileSync(isolatePath, 'utf8')); } catch { moved = null; }
        const movedValid = moved !== null && typeof moved === 'object' && !Array.isArray(moved)
          && typeof moved.token === 'string' && moved.token !== '';
        if (!movedValid) {
          try { fsImpl.linkSync(isolatePath, lockPath); } catch { /* 保留 orphan 不删 */ }
          return { ok: false, reason: 'lock_corrupt' };
        }
        if (moved.token === observedToken) {
          try { fsImpl.rmSync(isolatePath, { force: true }); } catch { /* ignore */ }
          continue;
        }
        try {
          fsImpl.linkSync(isolatePath, lockPath);
          fsImpl.rmSync(isolatePath, { force: true });
        } catch { /* 归位失败保留 orphan 不删 */ }
        return { ok: false, reason: 'lock_busy' };
      }
      return { ok: false, reason: 'lock_busy' };
    };

    for (;;) {
      let outcome;
      try {
        outcome = attemptOnce();
      } catch (error) {
        return { ok: false, reason: 'lock_error', code: error?.code ?? 'WATCH_FAILED' };
      }
      if (outcome.ok) return outcome;
      if (outcome.reason !== 'lock_busy') return outcome;
      const current = nowFn();
      if (current >= deadline) return outcome;
      const waitMs = Math.min(WAKE_LOCK_BUSY_RETRY_MS, Math.max(1, deadline - current));
      try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
      } catch { /* 极少数平台不支持时直接重试 */ }
    }
  } catch (error) {
    try {
      console.error(`wake_warning=WAKE_LOCK_ERROR:${error?.code ?? 'WATCH_FAILED'}:${error?.message ?? error}`);
    } catch { /* ignore */ }
    return { ok: false, reason: 'lock_error', code: error?.code ?? 'WATCH_FAILED' };
  }
}

export function acquirePushMutex(watchStateDir, mode, agent, options = {}) {
  return acquireNamedMutex(
    watchStateDir,
    wakePushLockPathFor(watchStateDir, mode, agent),
    options,
    { agent, mode },
  );
}

export function acquireConfigMutex(watchStateDir, options = {}) {
  const { maxWaitMs = 5000, fsImpl = fsSync, hooks = {} } = options ?? {};
  return acquireNamedMutex(
    watchStateDir,
    path.join(wakeDirFor(watchStateDir), 'config-bind.lock'),
    { maxWaitMs, fsImpl, hooks },
    { agent: null, mode: 'config-bind' },
  );
}

// ---------------------------------------------------------------------------
// 压制表读写
// ---------------------------------------------------------------------------

function normalizeSuppressionEntries(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object' && Array.isArray(value.entries)) return value.entries;
  return null;
}

export function readSuppressionEntries(watchStateDir, mode, agent, { fsImpl = fsSync } = {}) {
  const file = wakeSuppressionPathFor(watchStateDir, mode, agent);
  let raw;
  try {
    raw = fsImpl.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { entries: [], corrupt: false };
    return { entries: [], corrupt: true };
  }
  try {
    const parsed = JSON.parse(stripBom(raw));
    const entries = normalizeSuppressionEntries(parsed);
    if (entries === null) return { entries: [], corrupt: true };
    return { entries, corrupt: false };
  } catch {
    return { entries: [], corrupt: true };
  }
}

export function saveReplace(watchStateDir, mode, agent, nextList, { fsImpl = fsSync } = {}) {
  try {
    const entries = Array.isArray(nextList) ? nextList : [];
    writeJsonAtomicSync(fsImpl, wakeSuppressionPathFor(watchStateDir, mode, agent), entries);
    return true;
  } catch (error) {
    try {
      console.error(`wake_warning=WAKE_SUPPRESSION_WRITE_FAILED:${error?.message ?? error}`);
    } catch { /* ignore */ }
    return false;
  }
}

export function mergeSuppressionEntries(oldList, nextList) {
  const result = [];
  const seen = new Set();
  // 新值优先：nextList 先入（同数组重复 chain 取首个），oldList 独有项按原顺序追加。
  for (const list of [nextList, oldList]) {
    for (const entry of Array.isArray(list) ? list : []) {
      if (!entry || typeof entry.chain !== 'string' || seen.has(entry.chain)) continue;
      seen.add(entry.chain);
      result.push(entry);
    }
  }
  return result;
}

export function saveMergeKeep(watchStateDir, mode, agent, oldList, nextList, { fsImpl = fsSync } = {}) {
  return saveReplace(watchStateDir, mode, agent, mergeSuppressionEntries(oldList, nextList), { fsImpl });
}

// ---------------------------------------------------------------------------
// 审计 JSONL
// ---------------------------------------------------------------------------

function appendWakeAudit({ watchStateDir, entry }) {
  try {
    const directory = wakeDirFor(watchStateDir);
    fsSync.mkdirSync(directory, { recursive: true });
    const file = wakeAuditPathFor(watchStateDir);
    try {
      const stat = fsSync.statSync(file);
      if (stat.isFile() && stat.size > WAKE_AUDIT_MAX_BYTES) {
        try {
          fsSync.renameSync(file, path.join(directory, 'wake-audit.1.jsonl'));
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    const messagePreview = typeof entry?.messagePreview === 'string'
      ? entry.messagePreview.slice(0, 300)
      : null;
    const line = JSON.stringify({
      at: entry?.at ?? Date.now(),
      agent: entry?.agent ?? null,
      mode: entry?.mode ?? null,
      notificationId: entry?.notificationId ?? null,
      trigger: entry?.trigger ?? 'auto',
      triggerReason: entry?.triggerReason ?? null,
      result: entry?.result ?? null,
      binaryResolved: entry?.binaryResolved ?? null,
      rc: entry?.rc ?? null,
      durationMs: entry?.durationMs ?? null,
      messagePreview,
      errorCode: entry?.errorCode ?? null,
      detail: entry?.detail ?? null,
    });
    fsSync.appendFileSync(file, `${line}\n`, 'utf8');
  } catch { /* best-effort */ }
}

// ---------------------------------------------------------------------------
// 共享完成函数（自动与手动 spawn 后唯一更新入口；绝不向外抛异常）
// ---------------------------------------------------------------------------

export function completePushAttempt({
  watchStateDir, mode, agent, notificationId, attemptId, binaryResolved,
  stateFilePath, outcome = {}, fsImpl = fsSync, now = Date.now(),
} = {}) {
  const commitError = (error) => ({
    committed: false,
    reason: 'commit_error',
    code: error?.code ?? 'WATCH_FAILED',
    message: String(error?.message ?? error),
  });
  try {
    const lockRes = acquirePushMutex(watchStateDir, mode, agent, { maxWaitMs: 500, fsImpl });
    if (!lockRes.ok) return { committed: false, reason: 'lock_timeout' };
    try {
      const recordPath = wakeRecordPathFor(watchStateDir, notificationId);
      let record = null;
      try {
        record = JSON.parse(stripBom(fsImpl.readFileSync(recordPath, 'utf8')));
      } catch (error) {
        if (error?.code === 'ENOENT') record = null;
        else throw error;
      }
      if (record?.attemptId !== attemptId) {
        return {
          committed: false,
          reason: 'attempt_superseded',
          currentStatus: record?.status ?? null,
        };
      }
      const resumeRejected = outcome.rc === 0 && !outcome.timedOut && !outcome.spawnError
        && typeof outcome.stderrTail === 'string'
        && outcome.stderrTail.includes('could not resume thread');
      const ok = outcome.rc === 0 && !outcome.timedOut && !outcome.spawnError && !resumeRejected;
      const errorCode = resumeRejected
        ? 'WAKE_RESUME_FAILED'
        : (outcome.timedOut ? 'WAKE_TIMEOUT' : (!ok ? 'WAKE_SPAWN_FAILED' : null));
      const nextRecord = {
        ...record,
        status: ok ? 'ok' : 'failed',
        lastSpawnAt: mergeLastSpawnAt(record, null),
        rc: outcome.rc ?? null,
        durationMs: outcome.durationMs ?? null,
        at: now,
        binaryResolved: binaryResolved ?? record.binaryResolved ?? null,
        errorCode,
      };
      writeJsonAtomicSync(fsImpl, recordPath, nextRecord);
      cleanupRecordsBestEffort({
        watchStateDir, now, currentNotificationId: notificationId, stateFilePath, fsImpl,
      });
      if (!ok) {
        try {
          if (stateFilePath) {
            const currentState = readPendingStateSync(stateFilePath);
            const current = currentState?.pendingNotification;
            if (current && current.id !== notificationId
                && typeof current.id === 'string' && WAKE_NOTIFICATION_ID_RE.test(current.id)) {
              const skipPath = wakeRecordPathFor(watchStateDir, current.id);
              let skipRecord = null;
              try { skipRecord = JSON.parse(stripBom(fsImpl.readFileSync(skipPath, 'utf8'))); } catch { skipRecord = null; }
              if (skipRecord && skipRecord.status === 'skip') {
                fsImpl.unlinkSync(skipPath);
              }
            }
          }
        } catch (error) {
          if (error?.code !== 'ENOENT') {
            try {
              console.error(`wake_warning=WAKE_SKIP_CLEANUP_FAILED:${error?.message ?? error}`);
            } catch { /* ignore */ }
          }
        }
      }
      return { committed: true, ok, errorCode };
    } catch (error) {
      return commitError(error);
    } finally {
      try { lockRes.release(); } catch { /* best-effort */ }
    }
  } catch (error) {
    return commitError(error);
  }
}

// ---------------------------------------------------------------------------
// push 驱动后端适配（codex-queue / command-argv）：二进制解析 / 端点预检
// ---------------------------------------------------------------------------

function inspectExecutableFile(candidate, fsImpl = fsSync, platform = process.platform) {
  if (typeof candidate !== 'string' || candidate.trim() === '') {
    return { ok: false, reason: '空路径' };
  }
  const lower = candidate.toLowerCase();
  if (lower.endsWith('.cmd') || lower.endsWith('.bat') || lower.endsWith('.ps1')) {
    return { ok: false, reason: '拒绝脚本包装器（.cmd/.bat/.ps1）' };
  }
  let stat;
  try {
    stat = fsImpl.statSync(candidate);
  } catch (error) {
    return { ok: false, reason: `stat 失败：${error?.code ?? error?.message ?? error}` };
  }
  if (!stat?.isFile()) return { ok: false, reason: '不是普通文件' };
  if (!(stat.size > 0)) return { ok: false, reason: '文件为空（0 字节 stub）' };
  if (platform === 'win32') {
    let fd = null;
    try {
      fd = fsImpl.openSync(candidate, 'r');
      const buffer = Buffer.alloc(2);
      const bytesRead = fsImpl.readSync(fd, buffer, 0, 2, 0);
      if (bytesRead < 2 || buffer[0] !== 0x4d || buffer[1] !== 0x5a) {
        return { ok: false, reason: '不是 PE 可执行文件（缺 MZ 头）' };
      }
      return { ok: true, note: null };
    } catch (error) {
      if (error?.code === 'EACCES' || error?.code === 'EPERM') {
        return { ok: true, note: `读取 MZ 头被拒（${error.code}），按 size>0 放行` };
      }
      return { ok: false, reason: `读取 MZ 头失败：${error?.code ?? error?.message ?? error}` };
    } finally {
      if (fd !== null) {
        try { fsImpl.closeSync(fd); } catch { /* ignore */ }
      }
    }
  }
  return { ok: true, note: null };
}

export function isRealExecutableFile(candidate, fsImpl = fsSync, platform = process.platform) {
  return inspectExecutableFile(candidate, fsImpl, platform).ok;
}

export function resolveCodexBinary({
  wake, env = process.env, homeDir = os.homedir(),
  platform = process.platform, arch = process.arch, fsImpl = fsSync,
} = {}) {
  const tried = [];
  const codexHome = env?.CODEX_HOME
    ? path.resolve(String(env.CODEX_HOME))
    : path.join(homeDir, '.codex');
  const accept = (candidate, source, detail) => {
    const inspection = inspectExecutableFile(candidate, fsImpl, platform);
    if (inspection.ok) {
      tried.push({ source, detail: inspection.note ? `${detail}（${inspection.note}）` : detail });
      return candidate;
    }
    tried.push({ source, detail: `${detail}：${inspection.reason}` });
    return null;
  };

  // 1. 显式 wake.binaryPath（只查该路径，失败不回退）
  const explicit = typeof wake?.binaryPath === 'string' ? wake.binaryPath : '';
  if (explicit !== '') {
    const chosen = accept(explicit, 'binaryPath', `wake.binaryPath=${explicit}`);
    return chosen ? { ok: true, path: chosen, tried } : { ok: false, path: null, tried };
  }

  // 2. config.toml 的 CODEX_CLI_PATH
  const configToml = path.join(codexHome, 'config.toml');
  try {
    const stat = fsImpl.statSync(configToml);
    if (stat.isFile() && stat.size > 0 && stat.size <= 1024 * 1024) {
      const text = fsImpl.readFileSync(configToml, 'utf8');
      const match = /^\s*CODEX_CLI_PATH\s*=\s*(?:"([^"]*)"|'([^']*)')/m.exec(text);
      if (match) {
        let candidate;
        if (match[2] !== undefined) {
          candidate = match[2];
        } else {
          const raw = match[1];
          try {
            candidate = JSON.parse(`"${raw}"`);
          } catch {
            candidate = raw.replace(/\\\\/g, '\\');
          }
        }
        if (typeof candidate === 'string' && candidate !== '') {
          const chosen = accept(candidate, 'config.toml', `CODEX_CLI_PATH=${candidate}`);
          if (chosen) return { ok: true, path: chosen, tried };
        } else {
          tried.push({ source: 'config.toml', detail: `${configToml} 的 CODEX_CLI_PATH 为空` });
        }
      } else {
        tried.push({ source: 'config.toml', detail: `${configToml} 未声明 CODEX_CLI_PATH` });
      }
    } else {
      tried.push({ source: 'config.toml', detail: `${configToml} 超过 1MB 或非普通文件，跳过` });
    }
  } catch (error) {
    tried.push({ source: 'config.toml', detail: `${configToml} 不可读：${error?.code ?? error?.message ?? error}` });
  }

  // 3. PATH 原生可执行文件
  let pathValue = '';
  for (const key of Object.keys(env ?? {})) {
    if (key.toLowerCase() === 'path' && typeof env[key] === 'string' && env[key] !== '') {
      pathValue = env[key];
      break;
    }
  }
  const pathDirs = pathValue.split(platform === 'win32' ? ';' : ':');
  for (const entry of pathDirs) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    if (platform === 'win32') {
      const exe = path.join(dir, 'codex.exe');
      const chosen = accept(exe, 'PATH', `PATH 候选 ${exe}`);
      if (chosen) return { ok: true, path: chosen, tried };
      for (const wrapperName of ['codex.cmd', 'codex.bat']) {
        const wrapper = path.join(dir, wrapperName);
        let exists = false;
        try { exists = fsImpl.statSync(wrapper).isFile(); } catch { exists = false; }
        if (exists) {
          tried.push({
            source: 'PATH',
            detail: `${wrapper} 仅为脚本包装器，不执行；请将 wake.binaryPath 指向真实 codex.exe`,
          });
        }
      }
    } else {
      const exe = path.join(dir, 'codex');
      const chosen = accept(exe, 'PATH', `PATH 候选 ${exe}`);
      if (chosen) return { ok: true, path: chosen, tried };
    }
  }

  // 4. MSIX WindowsApps（单次浅层 readdir；优先于未实证的用户 bin）
  const programFiles = (typeof env?.ProgramFiles === 'string' && env.ProgramFiles !== '')
    ? env.ProgramFiles
    : 'C:/Program Files';
  const windowsAppsRoot = path.join(programFiles, 'WindowsApps');
  const archSegment = arch === 'arm64' ? 'arm64' : (arch === 'x64' ? 'x64' : null);
  let msixEntries = null;
  if (platform === 'win32') {
    try {
      msixEntries = fsImpl.readdirSync(windowsAppsRoot);
    } catch (error) {
      tried.push({ source: 'msix', detail: `${windowsAppsRoot} 不可读：${error?.code ?? error?.message ?? error}` });
    }
  } else {
    tried.push({ source: 'msix', detail: '非 Windows 平台跳过 MSIX WindowsApps' });
  }
  if (Array.isArray(msixEntries) && archSegment) {
    const packages = [];
    for (const name of msixEntries) {
      if (typeof name !== 'string' || name.includes('~') || name.includes('neutral')) continue;
      const matched = /^OpenAI\.Codex_(\d+(?:\.\d+){3})_(x64|arm64)__/.exec(name);
      if (!matched) continue;
      if (matched[2] !== archSegment) continue;
      packages.push({ name, version: matched[1].split('.').map(Number) });
    }
    packages.sort((left, right) => {
      for (let index = 0; index < 4; index += 1) {
        if (left.version[index] !== right.version[index]) {
          return right.version[index] - left.version[index];
        }
      }
      return left.name.localeCompare(right.name);
    });
    if (packages.length === 0) {
      tried.push({ source: 'msix', detail: `${windowsAppsRoot} 无匹配 OpenAI.Codex 包（arch=${archSegment}）` });
    }
    for (const pkg of packages) {
      const candidate = path.join(windowsAppsRoot, pkg.name, 'app', 'resources', 'codex.exe');
      const chosen = accept(candidate, 'msix', `MSIX ${pkg.name} → ${candidate}`);
      if (chosen) return { ok: true, path: chosen, tried };
    }
  } else if (platform === 'win32' && !archSegment) {
    tried.push({ source: 'msix', detail: `本机架构 ${arch} 无 MSIX 架构映射，跳过` });
  }

  // 5. 桌面用户目录 CLI（兜底）
  const localAppData = typeof env?.LOCALAPPDATA === 'string' ? env.LOCALAPPDATA : '';
  if (platform === 'win32' && localAppData) {
    const binRoot = path.join(localAppData, 'OpenAI', 'Codex', 'bin');
    let entries = null;
    try {
      entries = fsImpl.readdirSync(binRoot);
    } catch (error) {
      tried.push({ source: 'localappdata', detail: `${binRoot} 不可读：${error?.code ?? error?.message ?? error}` });
    }
    if (Array.isArray(entries)) {
      const dirs = [];
      for (const name of entries) {
        if (typeof name !== 'string' || name === '') continue;
        const full = path.join(binRoot, name);
        let stat = null;
        try { stat = fsImpl.statSync(full); } catch { stat = null; }
        if (!stat?.isDirectory()) continue;
        dirs.push({ full, mtimeMs: Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : 0 });
      }
      dirs.sort((left, right) => right.mtimeMs - left.mtimeMs || left.full.localeCompare(right.full));
      if (dirs.length === 0) {
        tried.push({ source: 'localappdata', detail: `${binRoot} 无子目录` });
      }
      for (const dir of dirs) {
        const candidate = path.join(dir.full, 'codex.exe');
        const chosen = accept(
          candidate,
          'localappdata',
          `桌面用户目录 CLI ${candidate}（queue 后端未经本契约实测）`,
        );
        if (chosen) return { ok: true, path: chosen, tried };
      }
    }
  } else if (platform === 'win32') {
    tried.push({ source: 'localappdata', detail: 'LOCALAPPDATA 未设置，跳过' });
  } else {
    tried.push({ source: 'localappdata', detail: '非 Windows 平台跳过桌面用户目录 CLI' });
  }

  return { ok: false, path: null, tried };
}

export function precheckCodexThread({
  threadId, env = process.env, homeDir = os.homedir(), fsImpl = fsSync,
} = {}) {
  const id = String(threadId ?? '').toLowerCase();
  const codexHome = env?.CODEX_HOME
    ? path.resolve(String(env.CODEX_HOME))
    : path.join(homeDir, '.codex');
  const indexFile = path.join(codexHome, 'session_index.jsonl');
  const sessionsDir = path.join(codexHome, 'sessions');
  const archivedDir = path.join(codexHome, 'archived_sessions');
  const checked = [indexFile, sessionsDir, archivedDir];
  if (!id) return { found: false, via: null, codexHome, checked };

  // 1. 索引快路径
  try {
    const stat = fsImpl.statSync(indexFile);
    if (stat.isFile() && stat.size <= 16 * 1024 * 1024) {
      const text = fsImpl.readFileSync(indexFile, 'utf8');
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (row && typeof row.id === 'string' && row.id.toLowerCase() === id) {
          return { found: true, via: 'index', codexHome, checked };
        }
      }
    } else {
      checked.push(`index 跳过：${indexFile} 超过 16MB 或非普通文件`);
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      checked.push(`index 不可读：${indexFile}（${error?.code ?? error?.message ?? error}）`);
    }
  }

  const matchesRollout = (name) => {
    const lower = name.toLowerCase();
    return lower.startsWith('rollout-') && lower.endsWith(`-${id}.jsonl`);
  };

  // 2. sessions/ 树：sessions(3)→年(2)→月(1)→日(0)
  const walk = (directory, depthLeft) => {
    let names;
    try { names = fsImpl.readdirSync(directory); } catch { return false; }
    for (const name of Array.isArray(names) ? names : []) {
      if (typeof name !== 'string' || name === '') continue;
      const full = path.join(directory, name);
      let stat = null;
      try { stat = fsImpl.statSync(full); } catch { stat = null; }
      if (!stat) continue;
      if (stat.isFile() && matchesRollout(name)) return true;
      if (stat.isDirectory() && depthLeft > 0 && walk(full, depthLeft - 1)) return true;
    }
    return false;
  };
  if (walk(sessionsDir, 3)) {
    return { found: true, via: 'sessions', codexHome, checked };
  }

  // 3. archived_sessions/ 平铺层
  let archivedNames = null;
  try { archivedNames = fsImpl.readdirSync(archivedDir); } catch { archivedNames = null; }
  if (Array.isArray(archivedNames)) {
    for (const name of archivedNames) {
      if (typeof name !== 'string' || name === '' || !matchesRollout(name)) continue;
      try {
        if (fsImpl.statSync(path.join(archivedDir, name)).isFile()) {
          return { found: true, via: 'archived_sessions', codexHome, checked };
        }
      } catch { /* skip */ }
    }
  }

  return { found: false, via: null, codexHome, checked };
}

/** 显式 binaryPath 预检（command-argv 专用）：只查显式路径，绝不回退 PATH/MSIX/CODEX_HOME。 */
export function resolveExplicitBinary({ wake, fsImpl = fsSync, platform = process.platform } = {}) {
  const raw = wake?.binaryPath;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const inspection = inspectExecutableFile(raw, fsImpl, platform);
    if (raw.trim() !== '' && inspection.ok) {
      return {
        ok: true,
        path: raw,
        tried: [{ source: 'binaryPath', detail: '显式 wake.binaryPath' }],
        reason: null,
      };
    }
    const reason = raw.trim() === '' ? '空路径' : String(inspection.reason ?? '不可用');
    return {
      ok: false,
      path: null,
      tried: [{ source: 'binaryPath', detail: `显式 binaryPath 不可用：${reason}` }],
      reason,
    };
  }
  return {
    ok: false,
    path: null,
    tried: [{ source: 'binaryPath', detail: '未配置有效 binaryPath' }],
    reason: '未配置 binaryPath',
  };
}

const RUNTIME_PRECHECK_DEPS = Object.freeze({
  resolveCodexBinary,
  precheckCodexThread,
  resolveExplicitBinary,
});

/** push 驱动目标预检统一入口：按 kind 查驱动并调用 driver.precheckTarget。 */
export function precheckDriverTarget({
  kind, wake, env, homeDir, platform, arch, fsImpl,
} = {}, runtimeOverride = null) {
  const driver = getWakeDriverForKind(kind);
  if (!driver) {
    return {
      binaryOk: false,
      threadOk: false,
      binaryPath: null,
      resolved: { ok: false, path: null, tried: [] },
      thread: { found: false, via: null, checked: [] },
      errorCode: 'WAKE_NOT_CONFIGURED',
      driverId: null,
      targetCheck: null,
    };
  }
  const normOptions = {
    env: env === undefined ? process.env : env,
    homeDir: homeDir === undefined ? os.homedir() : homeDir,
    platform: platform === undefined ? process.platform : platform,
    arch: arch === undefined ? process.arch : arch,
    fsImpl: fsImpl === undefined ? fsSync : fsImpl,
  };
  return driver.precheckTarget(wake ?? {}, normOptions, runtimeOverride ?? RUNTIME_PRECHECK_DEPS);
}

/** 纯只读驱动能力探测（不 spawn、不建目录）；非 push kind 返回防御对象。 */
export function probeDriverCapabilities(kind, { wake = {}, env } = {}) {
  const driver = getWakeDriverForKind(kind);
  if (!driver) {
    return {
      kind: kind ?? null,
      driver: null,
      category: WAKE_KIND_META[kind]?.category ?? null,
      push: false,
    };
  }
  const precheck = precheckDriverTarget({
    kind,
    wake: wake && typeof wake === 'object' ? wake : {},
    env: env === undefined ? process.env : env,
    homeDir: os.homedir(),
    platform: process.platform,
    arch: process.arch,
    fsImpl: fsSync,
  });
  const threadId = typeof wake?.threadId === 'string' && wake.threadId !== ''
    ? wake.threadId
    : null;
  return {
    kind: driver.kind,
    driver: driver.id,
    category: driver.category,
    push: driver.category === 'push',
    static: driver.probeCapabilities(),
    binaryStrategy: driver.binaryStrategy,
    precheckStrategy: driver.precheckStrategy,
    binaryReady: precheck.binaryOk === true,
    binaryPath: precheck.binaryPath,
    threadIdPrefix: threadId ? threadId.slice(0, 8) : null,
    targetCheck: precheck.targetCheck,
    targetReady: precheck.threadOk === true,
    targetVerified: driver.precheckStrategy === 'codex-thread' ? precheck.thread?.found === true : false,
    threadVia: precheck.thread?.via ?? null,
  };
}

/** 解析与 loadTeamworkConfig 同源的配置文件绝对路径（供磁盘 wake 一致性检查）。 */
function resolveConfigFilePathForStaleCheck({ mainRoot, passthrough } = {}) {
  const configAbs = passthrough && typeof passthrough === 'object' ? passthrough.configAbs : null;
  if (typeof configAbs === 'string' && configAbs !== '') return path.resolve(configAbs);
  const envConfig = process.env[CONFIG_ENV];
  if (typeof envConfig === 'string' && envConfig !== '') return path.resolve(envConfig);
  if (typeof mainRoot === 'string' && mainRoot !== '') return path.join(mainRoot, 'teamwork.config.json');
  return null;
}

/**
 * 磁盘名册与内存生效 wake 的一致性兜底：不一致（或磁盘配置不可读）返回 true 表示 stale 拒推。
 * 只比较目标 agent 的规范化 wake 与生效 kind，不误伤其它 agent / host / $comment 变动。
 */
function isDiskWakeConfigStaleSync({
  configFilePath, configInMemory, wakeFallback, mode, agent, fsImpl = fsSync,
}) {
  if (!configFilePath || !fsImpl.existsSync(configFilePath)) return false;
  let diskConfig;
  let diskWake;
  try {
    const diskRaw = JSON.parse(stripBom(fsImpl.readFileSync(configFilePath, 'utf8')));
    diskConfig = validateTeamworkConfig(diskRaw);
    const diskAgent = agentById(diskConfig, agent);
    diskWake = diskAgent?.wake ?? { kind: 'session-wait' };
  } catch {
    return true;
  }
  const diskKind = resolveWakeKind(diskConfig, mode, agent);
  const memAgent = configInMemory && typeof configInMemory === 'object'
    ? agentById(configInMemory, agent)
    : null;
  const rawMemWake = memAgent && memAgent.wake !== undefined ? memAgent.wake : wakeFallback;
  const memKindComputed = Boolean(configInMemory && typeof configInMemory === 'object');
  const memKind = memKindComputed ? resolveWakeKind(configInMemory, mode, agent) : diskKind;
  let memComparable;
  try {
    memComparable = JSON.stringify(normalizeComparableWake(rawMemWake));
  } catch {
    memComparable = JSON.stringify(rawMemWake ?? null);
  }
  const diskComparable = JSON.stringify(diskWake);
  return diskComparable !== memComparable || (memKindComputed && memKind !== diskKind);
}

// ---------------------------------------------------------------------------
// 默认 runner（定时器 / exit / close / error 状态机）
// ---------------------------------------------------------------------------

export function createDefaultRunner(options = {}) {
  const spawnImpl = typeof options?.spawnImpl === 'function' ? options.spawnImpl : nodeSpawn;
  return function runQueue(binary, argsArray, { timeoutMs = 15_000 } = {}) {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      const stdoutTail = { text: '' };
      const stderrTail = { text: '' };
      let settled = false;
      let exited = false;
      let exitCode = null;
      let timedOut = false;
      let timers = [];
      const clearTimers = () => {
        for (const timer of timers) {
          try { clearTimeout(timer); } catch { /* ignore */ }
        }
        timers = [];
      };
      const finish = (partial) => {
        if (settled) return;
        settled = true;
        clearTimers();
        resolve({
          rc: partial.rc ?? null,
          timedOut: partial.timedOut === true,
          ...(partial.spawnError ? { spawnError: partial.spawnError } : {}),
          durationMs: partial.durationMs ?? (Date.now() - startedAt),
          ...(stderrTail.text ? { stderrTail: stderrTail.text } : {}),
        });
      };
      let child;
      try {
        child = spawnImpl(binary, argsArray, {
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        finish({
          rc: null,
          timedOut: false,
          spawnError: error?.code || String(error?.message ?? error),
          durationMs: Date.now() - startedAt,
        });
        return;
      }
      const appendTail = (state, chunk) => {
        state.text += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? '');
        if (state.text.length > 4096) state.text = state.text.slice(-4096);
      };
      child.stdout?.on('data', (chunk) => appendTail(stdoutTail, chunk));
      child.stderr?.on('data', (chunk) => appendTail(stderrTail, chunk));

      const timeoutTimer = setTimeout(() => {
        if (settled || exited) return;
        timedOut = true;
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        const hardTimer = setTimeout(() => {
          if (settled) return;
          finish({ rc: null, timedOut: true, durationMs: Date.now() - startedAt });
        }, 2000);
        timers.push(hardTimer);
      }, timeoutMs);
      timers.push(timeoutTimer);

      child.on('exit', (code) => {
        if (settled) return;
        exited = true;
        exitCode = code;
        const drainTimer = setTimeout(() => {
          if (settled) return;
          try { child.stdout?.destroy?.(); } catch { /* ignore */ }
          try { child.stderr?.destroy?.(); } catch { /* ignore */ }
          finish({ rc: exitCode, timedOut, durationMs: Date.now() - startedAt });
        }, 500);
        timers.push(drainTimer);
      });
      child.on('close', (code) => {
        if (settled) return;
        finish({
          rc: exited ? exitCode : code,
          timedOut,
          durationMs: Date.now() - startedAt,
        });
      });
      child.on('error', (error) => {
        if (settled) return;
        finish({
          rc: null,
          timedOut: false,
          spawnError: error?.code || String(error?.message ?? error),
          durationMs: Date.now() - startedAt,
        });
      });
    });
  };
}

// ---------------------------------------------------------------------------
// 短指针文本
// ---------------------------------------------------------------------------

export function buildPointerText({
  agentId, watchScriptAbsPosix, watchStateDirPosix, workRootPosix,
  passthroughText = '', targetFiles = [], directory = '', notificationId = '',
  totalTargetCount = null, sequence = null, mode = 'task',
} = {}) {
  const passthrough = typeof passthroughText === 'string' && passthroughText !== ''
    ? ` ${passthroughText}`
    : '';
  const script = toPosixPath(watchScriptAbsPosix);
  const stateDirPosix = toPosixPath(watchStateDirPosix);
  const workRoot = toPosixPath(workRootPosix);
  const seq = Number.isInteger(sequence) ? sequence : '-';
  const lines = [];
  if (mode === 'report') {
    lines.push(`[agentTeamWork 新报告推送] id=${notificationId || '-'} seq=${seq}`);
    lines.push(`node "${script}" pending --mode report --state-dir "${stateDirPosix}" --work-root "${workRoot}"${passthrough}`);
    lines.push('以 pending 输出为准，按 AGENTS 流程 ack 后复审合入。');
    return lines.join('\n');
  }
  lines.push(`[agentTeamWork 新任务推送] id=${notificationId || '-'} seq=${seq}`);
  lines.push(`node "${script}" pending --mode task --agent ${agentId} --state-dir "${stateDirPosix}" --work-root "${workRoot}"${passthrough}`);
  lines.push('以 pending 输出为准，按 AGENTS 流程 ack 后施工交报告。');
  return lines.join('\n');
}

function passthroughTextFor(passthrough) {
  if (typeof passthrough === 'string') return passthrough;
  const parts = [];
  if (passthrough?.configAbs) parts.push(`--config "${toPosixPath(passthrough.configAbs)}"`);
  if (passthrough?.mailboxRootOverrideAbs) {
    parts.push(`--mailbox-root "${toPosixPath(passthrough.mailboxRootOverrideAbs)}"`);
  }
  return parts.join(' ');
}

function performPrecheck({ kind, wake, env, homeDir, platform, arch, fsImpl } = {}) {
  return precheckDriverTarget({ kind, wake, env, homeDir, platform, arch, fsImpl });
}

// ---------------------------------------------------------------------------
// 自动路径 runWakeHook（外层全 catch，绝不向外抛）
// ---------------------------------------------------------------------------

export async function runWakeHook(options = {}) {
  try {
    return await runWakeHookInner(options ?? {});
  } catch (error) {
    try {
      console.error(`wake_warning=${error?.code ?? 'WAKE_FAILED'}:${error?.message ?? error}`);
    } catch { /* ignore */ }
    return { result: 'failed', errorCode: error?.code ?? 'WAKE_FAILED' };
  }
}

async function runWakeHookInner(options) {
  const {
    config, event, mainRoot, watchStateDir, workRoot,
    stopFilePath, stateFilePath, watchScriptAbsPosix,
    passthrough = {}, fsImpl = fsSync, hooks = {},
    env = process.env, homeDir = os.homedir(),
    platform = process.platform, arch = process.arch,
  } = options;
  const mode = options.mode;
  const now = resolveNow(options.now);
  const agentId = typeof options.agent === 'string'
    ? options.agent
    : (options.agent?.id ?? event?.agent ?? null);
  const agentRecord = (options.agent && typeof options.agent === 'object')
    ? options.agent
    : (config ? agentById(config, agentId) : null);
  const wake = (agentRecord?.wake ?? (config ? agentById(config, agentId)?.wake : null)) ?? {};
  const kind = config ? resolveWakeKind(config, mode, agentId) : (wake.kind || 'session-wait');
  if (WAKE_KIND_META[kind]?.category !== 'push') {
    return { result: 'ignored', reason: 'not_push' };
  }
  const driver = getWakeDriverForKind(kind);
  if (!driver) {
    return { result: 'ignored', reason: 'not_push' };
  }
  if (!event || typeof event !== 'object' || typeof event.notificationId !== 'string') {
    return { result: 'ignored', reason: 'bad_event' };
  }
  const notificationId = event.notificationId;
  if (!WAKE_NOTIFICATION_ID_RE.test(notificationId)) {
    return { result: 'ignored', reason: 'bad_notification_id' };
  }
  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? options.timeoutMs
    : (Number.isFinite(wake.timeoutMs) ? wake.timeoutMs : 15_000);
  const minIntervalMs = Number.isFinite(options.minIntervalMs)
    ? options.minIntervalMs
    : (Number.isFinite(wake.minIntervalMs) ? wake.minIntervalMs : 10_000);
  const extraArgs = Array.isArray(options.extraArgs)
    ? options.extraArgs
    : (Array.isArray(wake.extraArgs) ? wake.extraArgs : []);
  const threadId = options.threadId ?? wake.threadId ?? '';
  const binaryPathOption = options.binaryPath ?? wake.binaryPath ?? '';
  const configFilePathForStale = resolveConfigFilePathForStaleCheck({ mainRoot, passthrough });

  // 1. stop 预检（不写任何文件）
  if (stopFilePath && fsImpl.existsSync(stopFilePath)) {
    return { result: 'skipped', reason: 'stop_requested' };
  }

  // 2. 压制表（report 主脑不使用压制表，不读不写文件）
  const suppression = mode === 'task'
    ? readSuppressionEntries(watchStateDir, mode, agentId, { fsImpl })
    : { entries: [], corrupt: false };
  const oldSuppression = suppression.entries;
  const persistSuppression = (replace, nextList) => {
    if (mode !== 'task') return true;
    return replace
      ? saveReplace(watchStateDir, mode, agentId, nextList, { fsImpl })
      : saveMergeKeep(watchStateDir, mode, agentId, oldSuppression, nextList, { fsImpl });
  };
  if (suppression.corrupt) {
    try {
      console.error(`wake_warning=WAKE_SUPPRESSION_CORRUPT:${toPosixPath(wakeSuppressionPathFor(watchStateDir, mode, agentId))}`);
    } catch { /* ignore */ }
  }

  // 3. 记录存在性与 previousHasRecord
  const currentHasRecord = fsImpl.existsSync(wakeRecordPathFor(watchStateDir, notificationId));
  let previousHasRecord = false;
  if (event.previousPending) {
    let previousRecord = null;
    try {
      previousRecord = JSON.parse(stripBom(fsImpl.readFileSync(
        wakeRecordPathFor(watchStateDir, event.previousPending), 'utf8',
      )));
    } catch { previousRecord = null; }
    const mismatchedIdentity = previousRecord && typeof previousRecord === 'object'
      && ((typeof previousRecord.agent === 'string' && previousRecord.agent !== agentId)
        || (typeof previousRecord.mode === 'string' && previousRecord.mode !== mode));
    previousHasRecord = mismatchedIdentity ? false : hasHandledRecord(previousRecord, now, timeoutMs);
  }
  if (event.isRetry && currentHasRecord) {
    return { result: 'short_circuit', reason: 'retry_already_recorded' };
  }
  if (!event.isRetry && !(Array.isArray(event.freshEvents) && event.freshEvents.length > 0)) {
    return { result: 'ignored', reason: 'no_fresh_events' };
  }

  // 4. 纯函数决策
  const decision = mode === 'report'
    ? decideReportAutoWake({ event, previousHasRecord })
    : decideAutoWake({ event, suppressionEntries: oldSuppression, now, previousHasRecord });
  const triggerReason = event.isRetry ? 'retry_unrecorded' : decision.reason;
  const detailFallback = suppression.corrupt ? 'suppression_corrupt' : null;
  const auditBase = {
    at: now,
    agent: agentId,
    mode,
    notificationId,
    trigger: 'auto',
    triggerReason,
  };

  // 5. skip 分支：锁内先写压制表、后写 skip 记录
  if (decision.decision === 'skip') {
    const lockRes = acquirePushMutex(watchStateDir, mode, agentId, { maxWaitMs: 0, fsImpl, hooks });
    if (!lockRes.ok) {
      appendWakeAudit({
        watchStateDir,
        entry: {
          ...auditBase,
          result: 'throttled',
          detail: lockRes.reason ?? null,
          errorCode: null,
        },
      });
      return { action: 'throttled', result: 'throttled', reason: decision.reason, lockReason: lockRes.reason };
    }
    let outcome;
    try {
      outcome = (() => {
        let okSup = persistSuppression(true, decision.nextSuppressionEntries);
        let errorCode = null;
        if (okSup) {
          try {
            const recordPath = wakeRecordPathFor(watchStateDir, notificationId);
            let previousRecord = null;
            try { previousRecord = JSON.parse(stripBom(fsImpl.readFileSync(recordPath, 'utf8'))); } catch { previousRecord = null; }
            const record = {
              v: 1,
              notificationId,
              agent: agentId,
              mode,
              status: 'skip',
              decisionReason: decision.reason,
              spawnAt: null,
              lastSpawnAt: mergeLastSpawnAt(previousRecord, null),
              at: now,
              attemptId: null,
              pid: null,
              rc: null,
              durationMs: null,
              binaryResolved: null,
              errorCode: null,
            };
            writeJsonAtomicSync(fsImpl, recordPath, record);
          } catch (error) {
            okSup = false;
            errorCode = 'WAKE_SKIP_RECORD_WRITE_FAILED';
            try {
              console.error(`wake_warning=WAKE_SKIP_RECORD_WRITE_FAILED:${error?.message ?? error}`);
            } catch { /* ignore */ }
          }
        }
        return { okSup, errorCode };
      })();
      if (outcome.okSup && shouldRunSkipRecordCleanup(watchStateDir, typeof options.clockNow === 'function' ? options.clockNow : undefined, fsImpl)) {
        cleanupRecordsBestEffort({
          watchStateDir, now, currentNotificationId: notificationId, stateFilePath, fsImpl,
        });
      }
    } finally {
      try { lockRes.release(); } catch { /* best-effort */ }
    }
    if (outcome.okSup) {
      appendWakeAudit({
        watchStateDir,
        entry: { ...auditBase, result: 'skip', detail: detailFallback, errorCode: null },
      });
      return { action: 'skip', result: 'skip', reason: decision.reason, targetFiles: decision.targetFiles };
    }
    const errorCode = outcome.errorCode ?? 'WAKE_SUPPRESSION_WRITE_FAILED';
    appendWakeAudit({
      watchStateDir,
      entry: { ...auditBase, result: 'failed', detail: detailFallback, errorCode },
    });
    return { action: 'skip_failed', result: 'failed', reason: decision.reason, errorCode };
  }

  // 6. push 分支
  const precheck = performPrecheck({
    kind,
    wake: {
      ...wake,
      binaryPath: binaryPathOption,
      threadId,
      extraArgs,
    },
    env, homeDir, platform, arch, fsImpl,
  });
  const binaryResolvedMasked = maskHome(precheck.binaryPath ?? null);

  const lockRes = acquirePushMutex(watchStateDir, mode, agentId, { maxWaitMs: 0, fsImpl, hooks });
  if (!lockRes.ok) {
    persistSuppression(false, decision.nextSuppressionEntries);
    appendWakeAudit({
      watchStateDir,
      entry: {
        ...auditBase,
        result: 'throttled',
        binaryResolved: binaryResolvedMasked,
        detail: lockRes.reason ?? null,
        errorCode: null,
      },
    });
    return { action: 'throttled', result: 'throttled', reason: decision.reason, lockReason: lockRes.reason };
  }

  let action;
  try {
    action = (() => {
      try {
        if (stopFilePath && fsImpl.existsSync(stopFilePath)) {
          return { type: 'abort_stop' };
        }
        if (isDiskWakeConfigStaleSync({
          configFilePath: configFilePathForStale,
          configInMemory: options.config,
          wakeFallback: wake,
          mode,
          agent: agentId,
          fsImpl,
        })) {
          return { type: 'abort_config_changed' };
        }
        const ledger = scanLastSpawnAtSync({ watchStateDir, agent: agentId, mode, fsImpl });
        if (!ledger.ok) {
          return { type: 'throttled', unreadableLedger: true };
        }
        if (now - ledger.lastSpawnAt < minIntervalMs) {
          return {
            type: 'throttled',
            unreadableLedger: false,
            retryAfterMs: minIntervalMs - (now - ledger.lastSpawnAt),
          };
        }
        const recordPath = wakeRecordPathFor(watchStateDir, notificationId);
        let previousRecord = null;
        try { previousRecord = JSON.parse(stripBom(fsImpl.readFileSync(recordPath, 'utf8'))); } catch { previousRecord = null; }
        if (!precheck.binaryOk || !precheck.threadOk) {
          const record = {
            v: 1,
            notificationId,
            agent: agentId,
            mode,
            status: 'failed',
            decisionReason: decision.reason,
            spawnAt: null,
            lastSpawnAt: mergeLastSpawnAt(previousRecord, null),
            at: now,
            attemptId: null,
            pid: null,
            rc: null,
            durationMs: null,
            binaryResolved: binaryResolvedMasked,
            errorCode: precheck.errorCode,
          };
          writeJsonAtomicSync(fsImpl, recordPath, record);
          cleanupRecordsBestEffort({
            watchStateDir, now, currentNotificationId: notificationId, stateFilePath, fsImpl,
          });
          return { type: 'precheck_failed', errorCode: precheck.errorCode };
        }
        const attemptId = randomUUID();
        const record = {
          v: 1,
          notificationId,
          agent: agentId,
          mode,
          status: 'inflight',
          decisionReason: decision.reason,
          spawnAt: now,
          lastSpawnAt: mergeLastSpawnAt(previousRecord, now),
          at: now,
          attemptId,
          pid: process.pid,
          rc: null,
          durationMs: null,
          binaryResolved: binaryResolvedMasked,
          errorCode: null,
        };
        writeJsonAtomicSync(fsImpl, recordPath, record);
        cleanupRecordsBestEffort({
          watchStateDir, now, currentNotificationId: notificationId, stateFilePath, fsImpl,
        });
        return { type: 'spawn', binaryPath: precheck.binaryPath, attemptId };
      } catch (error) {
        return { type: 'write_failed', code: error?.code ?? 'WATCH_FAILED' };
      }
    })();
  } finally {
    try { lockRes.release(); } catch { /* best-effort */ }
  }

  if (action.type === 'abort_stop') {
    appendWakeAudit({
      watchStateDir,
      entry: {
        ...auditBase, result: 'skipped', binaryResolved: binaryResolvedMasked, detail: detailFallback, errorCode: null,
      },
    });
    return { action: 'abort_stop', result: 'skipped', reason: decision.reason };
  }
  if (action.type === 'abort_config_changed') {
    appendWakeAudit({
      watchStateDir,
      entry: {
        ...auditBase, result: 'skipped', binaryResolved: binaryResolvedMasked, detail: 'config_changed', errorCode: null,
      },
    });
    try {
      console.error(`wake_warning=WAKE_CONFIG_CHANGED agent=${agentId} 放弃按旧内存配置推送`);
    } catch { /* ignore */ }
    return { action: 'abort_config_changed', result: 'ignored', reason: 'config_changed' };
  }
  if (action.type === 'throttled') {
    persistSuppression(false, decision.nextSuppressionEntries);
    appendWakeAudit({
      watchStateDir,
      entry: {
        ...auditBase,
        result: 'throttled',
        binaryResolved: binaryResolvedMasked,
        detail: action.unreadableLedger ? 'WAKE_LEDGER_UNREADABLE' : 'min_interval',
        errorCode: null,
      },
    });
    return {
      action: 'throttled',
      result: 'throttled',
      reason: decision.reason,
      detail: action.unreadableLedger ? 'WAKE_LEDGER_UNREADABLE' : 'min_interval',
      retryAfterMs: action.retryAfterMs ?? null,
    };
  }
  if (action.type === 'write_failed') {
    persistSuppression(false, decision.nextSuppressionEntries);
    appendWakeAudit({
      watchStateDir,
      entry: {
        ...auditBase,
        result: 'failed',
        binaryResolved: binaryResolvedMasked,
        detail: detailFallback,
        errorCode: action.code,
      },
    });
    return { action: 'write_failed', result: 'failed', reason: decision.reason, errorCode: action.code };
  }
  if (action.type === 'precheck_failed') {
    persistSuppression(false, decision.nextSuppressionEntries);
    appendWakeAudit({
      watchStateDir,
      entry: {
        ...auditBase,
        result: 'failed',
        binaryResolved: binaryResolvedMasked,
        detail: detailFallback,
        errorCode: action.errorCode,
      },
    });
    return { action: 'precheck_failed', result: 'failed', reason: decision.reason, errorCode: action.errorCode };
  }

  // action.type === 'spawn'：锁外 spawn + completePushAttempt
  const targetFiles = Array.isArray(decision.targetFiles) ? decision.targetFiles : [];
  const directory = event.directory
    ?? (mainRoot ? path.join(mainRoot, config?.mailboxDir ?? 'agentTeamWork', mode) : '');
  const pointerText = buildPointerText({
    agentId,
    watchScriptAbsPosix,
    watchStateDirPosix: toPosixPath(watchStateDir),
    workRootPosix: toPosixPath(mode === 'report' ? (mainRoot || workRoot) : (workRoot ?? mainRoot ?? '')),
    passthroughText: passthroughTextFor(passthrough),
    targetFiles,
    directory,
    notificationId,
    totalTargetCount: targetFiles.length,
    sequence: Number.isFinite(event.sequence) ? event.sequence : null,
    mode,
  });
  const messagePreview = pointerText.slice(0, 300);
  const argv = driver.buildArgv({ ...wake, threadId, extraArgs }, pointerText);
  const runner = typeof options.runner === 'function' ? options.runner : createDefaultRunner();
  const spawnStartedAt = Date.now();
  let outcome;
  try {
    const result = await runner(action.binaryPath, argv, { timeoutMs });
    outcome = {
      rc: result?.rc ?? null,
      timedOut: result?.timedOut === true,
      spawnError: result?.spawnError ?? null,
      durationMs: Number.isFinite(result?.durationMs) ? result.durationMs : Date.now() - spawnStartedAt,
      stderrTail: typeof result?.stderrTail === 'string' ? result.stderrTail : '',
    };
  } catch (error) {
    outcome = {
      rc: null,
      timedOut: false,
      spawnError: error?.code || String(error?.message ?? error),
      durationMs: Date.now() - spawnStartedAt,
      stderrTail: '',
    };
  }
  let res;
  try {
    res = completePushAttempt({
      watchStateDir,
      mode,
      agent: agentId,
      notificationId,
      attemptId: action.attemptId,
      binaryResolved: binaryResolvedMasked,
      stateFilePath,
      outcome,
      fsImpl,
      now: options.now === undefined ? Date.now() : now,
    });
  } catch (error) {
    res = { committed: false, reason: 'commit_error', code: error?.code ?? 'WAKE_FAILED' };
  }
  if (res.committed && res.ok) {
    persistSuppression(true, decision.nextSuppressionEntries);
    appendWakeAudit({
      watchStateDir,
      entry: {
        ...auditBase,
        result: 'pushed',
        binaryResolved: binaryResolvedMasked,
        rc: outcome.rc,
        durationMs: outcome.durationMs,
        messagePreview,
        detail: detailFallback,
        errorCode: null,
      },
    });
    return { action: 'spawn', result: 'pushed', reason: decision.reason, targetFiles };
  }
  if (res.committed && !res.ok) {
    persistSuppression(false, decision.nextSuppressionEntries);
    appendWakeAudit({
      watchStateDir,
      entry: {
        ...auditBase,
        result: 'failed',
        binaryResolved: binaryResolvedMasked,
        rc: outcome.rc,
        durationMs: outcome.durationMs,
        messagePreview,
        detail: detailFallback,
        errorCode: res.errorCode ?? 'WAKE_SPAWN_FAILED',
      },
    });
    return {
      action: 'spawn', result: 'failed', reason: decision.reason, errorCode: res.errorCode ?? 'WAKE_SPAWN_FAILED',
    };
  }
  persistSuppression(false, decision.nextSuppressionEntries);
  const deferredResult = res.reason === 'attempt_superseded' ? 'superseded' : 'commit_deferred';
  appendWakeAudit({
    watchStateDir,
    entry: {
      ...auditBase,
      result: deferredResult,
      binaryResolved: binaryResolvedMasked,
      rc: outcome.rc,
      durationMs: outcome.durationMs,
      messagePreview,
      detail: res.reason ?? detailFallback,
      errorCode: null,
    },
  });
  return {
    action: 'spawn', result: deferredResult, reason: decision.reason, detail: res.reason ?? null,
  };
}

// ---------------------------------------------------------------------------
// 手动 wake 路径（纯返回结果对象；永不读写 suppression；所有出口写审计）
// ---------------------------------------------------------------------------

export function manualTargetFiles(pending) {
  const assignments = Array.isArray(pending?.currentAssignments) ? pending.currentAssignments : [];
  const active = assignments.filter((item) => item && item.state !== 'cancel_requested');
  const actionableNames = new Set(Array.isArray(pending?.actionableTasks) ? pending.actionableTasks : []);
  const events = Array.isArray(pending?.events) ? pending.events : [];
  const eventsByChain = new Map();
  for (const item of events) {
    if (!item || !WAKE_WORK_ACTIONS.includes(item.action)) continue;
    if (!eventsByChain.has(item.chain)) eventsByChain.set(item.chain, []);
    eventsByChain.get(item.chain).push(item);
  }
  const picked = [];
  for (const [chain, chainEvents] of eventsByChain) {
    const assign = active.find((item) => item.chain === chain);
    if (!assign) continue;
    const updated = chainEvents.some((item) => item.action === 'task_updated');
    if (actionableNames.has(path.basename(String(assign.file ?? ''))) || updated) {
      picked.push({ chain, file: assign.file });
    }
  }
  picked.sort((left, right) => left.chain.localeCompare(right.chain));
  if (picked.length > 0) return [...new Set(picked.map((item) => item.file))];
  const fallback = active
    .filter((item) => actionableNames.has(path.basename(String(item.file ?? ''))))
    .sort((left, right) => String(left.chain).localeCompare(String(right.chain)))
    .map((item) => item.file);
  return [...new Set(fallback)];
}

export async function executeManualWake(options = {}) {
  try {
    return await executeManualWakeInner(options ?? {});
  } catch (error) {
    const code = error?.code ?? 'WAKE_FAILED';
    try {
      const watchStateDir = options?.watchStateDir;
      if (watchStateDir) {
        appendWakeAudit({
          watchStateDir,
          entry: {
            at: resolveNow(options?.now),
            agent: typeof options?.agent === 'string' ? options.agent : (options?.agent?.id ?? null),
            mode: options?.mode ?? 'task',
            notificationId: null,
            trigger: 'manual',
            triggerReason: options?.force ? 'manual_force' : 'manual',
            result: 'failed',
            binaryResolved: null,
            rc: null,
            durationMs: null,
            messagePreview: null,
            errorCode: code,
            detail: null,
          },
        });
      }
    } catch { /* ignore */ }
    return {
      exitCode: 1,
      stdoutObj: { status: 'failed', code },
      stderrMessage: `watch_error=${code}: ${error?.message ?? error}`,
      auditResult: 'failed',
    };
  }
}

async function executeManualWakeInner(options) {
  const {
    config, mainRoot, mailboxRoot, watchStateDir, stateFilePath, stopFilePath,
    ackRetryMs = 60_000, force = false, watchScriptAbsPosix = '',
    workRoot = mainRoot, passthrough = {}, runner: runnerOption,
    fsImpl = fsSync, hooks = {},
    env = process.env, homeDir = os.homedir(),
    platform = process.platform, arch = process.arch,
  } = options;
  const mode = options.mode ?? 'task';
  const now = resolveNow(options.now);
  const agentId = typeof options.agent === 'string' ? options.agent : options.agent?.id;
  const agentRecord = (options.agent && typeof options.agent === 'object')
    ? options.agent
    : (config ? agentById(config, agentId) : null);
  const wake = (agentRecord?.wake ?? (config ? agentById(config, agentId)?.wake : null)) ?? {};
  const kind = config ? resolveWakeKind(config, mode, agentId) : (wake.kind || 'session-wait');
  const triggerReason = force ? 'manual_force' : 'manual';

  const makeAuditEntry = (overrides = {}) => ({
    at: now,
    agent: agentId ?? null,
    mode,
    notificationId: null,
    trigger: 'manual',
    triggerReason,
    result: null,
    binaryResolved: null,
    rc: null,
    durationMs: null,
    messagePreview: null,
    errorCode: null,
    detail: null,
    ...overrides,
  });

  const notConfiguredResult = () => {
    appendWakeAudit({
      watchStateDir,
      entry: makeAuditEntry({ result: 'failed', errorCode: 'WAKE_NOT_CONFIGURED' }),
    });
    return {
      exitCode: 1,
      stdoutObj: { status: 'failed', code: 'WAKE_NOT_CONFIGURED' },
      stderrMessage: 'watch_error=WAKE_NOT_CONFIGURED: 该身份未配置可推送的 wake 通道（需要 task 执行者或 report 主脑配置 push 驱动（codex-queue / command-argv））',
      auditResult: 'failed',
    };
  };

  if (WAKE_KIND_META[kind]?.category !== 'push' || typeof agentId !== 'string') {
    return notConfiguredResult();
  }
  const driver = getWakeDriverForKind(kind);
  if (!driver) {
    return notConfiguredResult();
  }

  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? options.timeoutMs
    : (Number.isFinite(wake.timeoutMs) ? wake.timeoutMs : 15_000);
  const minIntervalMs = Number.isFinite(options.minIntervalMs)
    ? options.minIntervalMs
    : (Number.isFinite(wake.minIntervalMs) ? wake.minIntervalMs : 10_000);
  const extraArgs = Array.isArray(options.extraArgs)
    ? options.extraArgs
    : (Array.isArray(wake.extraArgs) ? wake.extraArgs : []);
  const threadId = options.threadId ?? wake.threadId ?? '';
  const binaryPathOption = options.binaryPath ?? wake.binaryPath ?? '';
  const configFilePathForStale = resolveConfigFilePathForStaleCheck({ mainRoot, passthrough });

  // 2. 锁外只读预检
  const precheck = performPrecheck({
    kind,
    wake: { ...wake, binaryPath: binaryPathOption, threadId, extraArgs },
    env, homeDir, platform, arch, fsImpl,
  });
  const binaryResolvedMasked = maskHome(precheck.binaryPath ?? null);

  // 3. 锁外粗读 pending（快速路径）
  let coarsePendingId = null;
  try {
    const coarseState = await filterAcknowledgedPending(stateFilePath, await readDeliveryState(stateFilePath));
    coarsePendingId = coarseState?.pendingNotification?.id ?? null;
  } catch (error) {
    const code = error?.code ?? 'WATCH_STATE_CORRUPT';
    appendWakeAudit({
      watchStateDir,
      entry: makeAuditEntry({ result: 'failed', errorCode: code }),
    });
    return {
      exitCode: 1,
      stdoutObj: { status: 'failed', code },
      stderrMessage: `watch_error=${code}: ${error?.message ?? error}`,
      auditResult: 'failed',
    };
  }
  if (!coarsePendingId) {
    appendWakeAudit({
      watchStateDir,
      entry: makeAuditEntry({ result: 'nothing_pending' }),
    });
    return {
      exitCode: 0,
      stdoutObj: { status: 'nothing_pending' },
      stderrMessage: null,
      auditResult: 'nothing_pending',
    };
  }

  // 4. 初始取锁（预算 150ms）
  const lockRes = acquirePushMutex(watchStateDir, mode, agentId, { maxWaitMs: 150, fsImpl, hooks });
  if (!lockRes.ok) {
    let reason;
    if (lockRes.reason === 'lock_corrupt' || lockRes.reason === 'lock_error') reason = lockRes.reason;
    else reason = 'lock_busy';
    const retryAfterMs = reason === 'lock_busy' ? 200 : 500;
    appendWakeAudit({
      watchStateDir,
      entry: makeAuditEntry({
        notificationId: coarsePendingId,
        result: 'throttled',
        binaryResolved: binaryResolvedMasked,
        detail: reason,
      }),
    });
    return {
      exitCode: 0,
      stdoutObj: { status: 'throttled', reason, retryAfterMs },
      stderrMessage: null,
      auditResult: 'throttled',
    };
  }

  // 5. 锁内临界区（纯同步、零 await；调用处再包一层 try/catch 纯防线）
  const runManualCriticalSection = () => {
    try {
      if (stopFilePath && fsImpl.existsSync(stopFilePath)) {
        return {
          kind: 'result',
          out: { status: 'skipped', code: 'WAKE_STOPPED' },
          exit: 0,
          audit: 'skipped',
        };
      }
      const state = readPendingStateSync(stateFilePath);
      const pending = state?.pendingNotification ?? null;
      if (!pending) {
        return {
          kind: 'result', out: { status: 'nothing_pending' }, exit: 0, audit: 'nothing_pending',
        };
      }
      const notificationId = pending.id;
      const recordPath = wakeRecordPathFor(watchStateDir, notificationId);
      let record = null;
      try {
        record = JSON.parse(stripBom(fsImpl.readFileSync(recordPath, 'utf8')));
      } catch {
        record = null;
      }
      if (record && typeof record === 'object' && !Array.isArray(record)) {
        const freshInflight = record.status === 'inflight' && Number.isFinite(record.spawnAt)
          && now - record.spawnAt <= timeoutMs + WAKE_INFLIGHT_GRACE_MS;
        if (freshInflight) {
          return {
            kind: 'result',
            out: {
              status: 'in_progress',
              reason: 'inflight',
              notificationId,
              retryAfterMs: Math.max(500, record.spawnAt + timeoutMs + WAKE_INFLIGHT_GRACE_MS - now),
            },
            exit: 0,
            audit: 'in_progress',
          };
        }
        if (record.status === 'ok' && !force && Number.isFinite(record.at)
            && now - record.at < ackRetryMs) {
          return {
            kind: 'result',
            out: { status: 'already_pushed', notificationId },
            exit: 0,
            audit: 'already_pushed',
          };
        }
      }
      if (isDiskWakeConfigStaleSync({
        configFilePath: configFilePathForStale,
        configInMemory: options.config,
        wakeFallback: wake,
        mode,
        agent: agentId,
        fsImpl,
      })) {
        return {
          kind: 'result',
          out: { status: 'failed', code: 'WAKE_CONFIG_CHANGED', notificationId },
          exit: 1,
          audit: 'failed',
          errMessage: 'config_changed',
        };
      }
      if (!precheck.binaryOk || !precheck.threadOk) {
        const failure = {
          v: 1,
          notificationId,
          agent: agentId,
          mode,
          status: 'failed',
          decisionReason: triggerReason,
          spawnAt: null,
          lastSpawnAt: mergeLastSpawnAt(record, null),
          at: now,
          attemptId: null,
          pid: null,
          rc: null,
          durationMs: null,
          binaryResolved: binaryResolvedMasked,
          errorCode: precheck.errorCode,
        };
        writeJsonAtomicSync(fsImpl, recordPath, failure);
        cleanupRecordsBestEffort({
          watchStateDir, now, currentNotificationId: notificationId, stateFilePath, fsImpl,
        });
        return {
          kind: 'result',
          out: { status: 'failed', code: precheck.errorCode, notificationId },
          exit: 1,
          audit: 'failed',
          errMessage: precheck.errorCode,
        };
      }
      const ledger = scanLastSpawnAtSync({ watchStateDir, agent: agentId, mode, fsImpl });
      if (!ledger.ok) {
        return {
          kind: 'result',
          out: { status: 'failed', code: 'WAKE_LEDGER_UNREADABLE', notificationId },
          exit: 1,
          audit: 'failed',
          errMessage: 'WAKE_LEDGER_UNREADABLE',
        };
      }
      if (now - ledger.lastSpawnAt < minIntervalMs) {
        return {
          kind: 'result',
          out: {
            status: 'throttled',
            reason: 'min_interval',
            retryAfterMs: minIntervalMs - (now - ledger.lastSpawnAt),
          },
          exit: 0,
          audit: 'throttled',
        };
      }
      const attemptId = randomUUID();
      const inflight = {
        v: 1,
        notificationId,
        agent: agentId,
        mode,
        status: 'inflight',
        decisionReason: triggerReason,
        spawnAt: now,
        lastSpawnAt: mergeLastSpawnAt(record, now),
        at: now,
        attemptId,
        pid: process.pid,
        rc: null,
        durationMs: null,
        binaryResolved: binaryResolvedMasked,
        errorCode: null,
      };
      writeJsonAtomicSync(fsImpl, recordPath, inflight);
      cleanupRecordsBestEffort({
        watchStateDir, now, currentNotificationId: notificationId, stateFilePath, fsImpl,
      });
      return {
        kind: 'spawn',
        binaryPath: precheck.binaryPath,
        attemptId,
        notificationId,
        pendingSnapshot: pending,
      };
    } finally {
      try { lockRes.release(); } catch { /* best-effort */ }
    }
  };

  let critical;
  try {
    critical = runManualCriticalSection();
  } catch (error) {
    critical = {
      kind: 'result',
      out: { status: 'failed', code: error?.code ?? 'WATCH_STATE_CORRUPT' },
      exit: 1,
      audit: 'failed',
      errMessage: String(error?.message ?? error),
    };
  }

  if (critical.kind === 'result') {
    const out = critical.out;
    const auditResult = critical.audit;
    const errorCode = auditResult === 'failed' ? (out.code ?? 'WATCH_FAILED') : null;
    const detail = auditResult === 'failed'
      ? (out.reason ?? null)
      : (out.reason ?? out.code ?? null);
    appendWakeAudit({
      watchStateDir,
      entry: makeAuditEntry({
        notificationId: out.notificationId ?? coarsePendingId ?? null,
        result: auditResult,
        binaryResolved: binaryResolvedMasked,
        errorCode,
        detail,
      }),
    });
    const stderrMessage = critical.exit === 0
      ? null
      : `watch_error=${out.code ?? 'WATCH_FAILED'}: ${critical.errMessage ?? out.code ?? 'WATCH_FAILED'}`;
    return {
      exitCode: critical.exit,
      stdoutObj: out,
      stderrMessage,
      auditResult,
    };
  }

  // kind === 'spawn'：锁外构造指针并执行
  const notificationId = critical.notificationId;
  const pendingSnapshot = critical.pendingSnapshot;
  const targetFiles = manualTargetFiles(pendingSnapshot);
  const directory = mailboxRoot
    ? path.join(mailboxRoot, mode === 'report' ? 'report' : 'task')
    : path.join(mainRoot ?? '', config?.mailboxDir ?? 'agentTeamWork', mode === 'report' ? 'report' : 'task');
  const pointerText = buildPointerText({
    agentId,
    watchScriptAbsPosix,
    watchStateDirPosix: toPosixPath(watchStateDir),
    workRootPosix: toPosixPath(mode === 'report' ? (mainRoot || workRoot) : (workRoot ?? mainRoot ?? '')),
    passthroughText: passthroughTextFor(passthrough),
    targetFiles,
    directory,
    notificationId,
    totalTargetCount: targetFiles.length,
    sequence: Number.isInteger(pendingSnapshot?.sequence) ? pendingSnapshot.sequence : null,
    mode,
  });
  const messagePreview = pointerText.slice(0, 300);
  const argv = driver.buildArgv({ ...wake, threadId, extraArgs }, pointerText);
  const runner = typeof runnerOption === 'function' ? runnerOption : createDefaultRunner();
  const spawnStartedAt = Date.now();
  let outcome;
  try {
    const result = await runner(critical.binaryPath, argv, { timeoutMs });
    outcome = {
      rc: result?.rc ?? null,
      timedOut: result?.timedOut === true,
      spawnError: result?.spawnError ?? null,
      durationMs: Number.isFinite(result?.durationMs) ? result.durationMs : Date.now() - spawnStartedAt,
      stderrTail: typeof result?.stderrTail === 'string' ? result.stderrTail : '',
    };
  } catch (error) {
    outcome = {
      rc: null,
      timedOut: false,
      spawnError: error?.code || String(error?.message ?? error),
      durationMs: Date.now() - spawnStartedAt,
      stderrTail: '',
    };
  }

  const attemptArgs = {
    watchStateDir,
    mode,
    agent: agentId,
    notificationId,
    attemptId: critical.attemptId,
    binaryResolved: binaryResolvedMasked,
    stateFilePath,
    outcome,
    fsImpl,
    now: options.now === undefined ? Date.now() : now,
  };
  const safeComplete = () => {
    try {
      return completePushAttempt(attemptArgs);
    } catch (error) {
      return {
        committed: false,
        reason: 'commit_error',
        code: error?.code ?? 'WATCH_FAILED',
        message: String(error?.message ?? error),
      };
    }
  };
  const baseAudit = {
    notificationId,
    binaryResolved: binaryResolvedMasked,
    rc: outcome.rc,
    durationMs: outcome.durationMs,
    messagePreview,
  };
  const emitPushed = () => {
    appendWakeAudit({
      watchStateDir,
      entry: makeAuditEntry({ ...baseAudit, result: 'pushed' }),
    });
    return {
      exitCode: 0,
      stdoutObj: {
        status: 'pushed',
        notificationId,
        rc: 0,
        durationMs: outcome.durationMs,
        binaryResolved: binaryResolvedMasked,
      },
      stderrMessage: null,
      auditResult: 'pushed',
    };
  };
  const emitFailed = (errorCode) => {
    const code = errorCode ?? 'WAKE_SPAWN_FAILED';
    appendWakeAudit({
      watchStateDir,
      entry: makeAuditEntry({ ...baseAudit, result: 'failed', errorCode: code }),
    });
    return {
      exitCode: 1,
      stdoutObj: { status: 'failed', code, notificationId, rc: outcome.rc ?? null },
      stderrMessage: `watch_error=${code}: ${code === 'WAKE_RESUME_FAILED'
        ? 'codex queue --resume 未能恢复线程（消息仅入队未消费）'
        : code}`,
      auditResult: 'failed',
    };
  };

  let res = safeComplete();
  if (res.committed && res.ok) return emitPushed();
  if (res.committed && !res.ok) return emitFailed(res.errorCode);
  if (res.reason === 'attempt_superseded') {
    appendWakeAudit({
      watchStateDir,
      entry: makeAuditEntry({ ...baseAudit, result: 'superseded', detail: 'attempt_superseded' }),
    });
    return {
      exitCode: 0,
      stdoutObj: {
        status: 'in_progress',
        reason: 'attempt_superseded',
        notificationId,
        recordStatus: res.currentStatus ?? null,
        retryAfterMs: 1000,
      },
      stderrMessage: null,
      auditResult: 'superseded',
    };
  }

  // !committed（lock_timeout | commit_error）：立即重调一次
  res = safeComplete();
  if (res.committed && res.ok) return emitPushed();
  if (res.committed && !res.ok) return emitFailed(res.errorCode);
  const stillSuperseded = res.reason === 'attempt_superseded';
  const auditResult = stillSuperseded ? 'superseded' : 'commit_deferred';
  appendWakeAudit({
    watchStateDir,
    entry: makeAuditEntry({ ...baseAudit, result: auditResult, detail: res.reason ?? null }),
  });
  return {
    exitCode: 0,
    stdoutObj: {
      status: 'in_progress',
      reason: stillSuperseded ? 'attempt_superseded' : 'commit_deferred',
      notificationId,
      retryAfterMs: 1000,
    },
    stderrMessage: null,
    auditResult,
  };
}

export const runManualWake = executeManualWake;

export { WAKE_UNCONSUMED_INFO_MS };
