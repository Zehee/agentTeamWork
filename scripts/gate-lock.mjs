#!/usr/bin/env node
// gate-lock.mjs · 门禁/测试流水线互斥锁（agentTeamWork · 系统无关版）
//
// 用途：同机跨工作树共享一把互斥锁——主脑跑全量门禁/长管线时，执行者的
// 域门禁与测试必须经 `node gate-lock.mjs run -- <命令>` 互斥，禁止并发重负载。
// 跨机器协作时锁是每机一把（各机独立），同机多树共享。
//
// 机制（本文件是唯一实现，勿在别处重造）：
//   1. 锁落主仓 <stateDir>/gate.lock（TEAMWORK_GATE_LOCK_PATH 可覆盖；stateDir
//      读 teamwork.config.json，缺省 scripts/.run）。相对路径以主仓根为基准；
//      父目录 realpath + 文件名规范化形成唯一锁身份，不随工作树或路径拼写分裂。
//   2. 原子获取：open(path,'wx') 独占创建；创建后复核 token 仍在自己名下。
//   3. 所有权 = token + **按代独立的活性通道**：持有者除写锁文件外，还监听一个
//      只有它能持有的通道（unix = domain socket，win32 = named pipe；Node net
//      内置，零依赖）。通道地址由规范锁身份 + PID + token 派生，跨代绝不复用；
//      unix 名称压到 ≤40 字节（sun_path 上限约 104），pid 用 base36 压缩，
//      名称内保留 pid 作为 unix 残留清理所需的「死 PID 证据」。
//      锁记录 = { pid, owner, startedAt, token, channel, remoteRelease }。
//   4. 持有者判定 = 通道握手，**不依赖任何 OS 进程启动时刻**：
//        · 连上通道且 token 一致 → 同一代进程存活（trusted，可同源重入）
//        · 连接拒绝/通道不存在 → 持有者确证已死（含 PID 复用：复用 PID 的新
//          进程并没有这个通道）→ 可 CAS 接管
//        · 连上但 token 不符 → 是别的新持有者 → 活跃不可抢
//        · 通道超时/不可判 → fail-closed 活跃，不抢不重入
//      信号 0 的死 PID 快检作短路；**年龄绝不参与判定**。
//      PID 复用问题在结构上被消除，win32/linux/macOS 语义完全统一。
//   5. 陈旧接管走 CAS：锁文件搬到隔离名后复核 token，搬走他人新锁则原子不覆盖
//      归位（link / wx）；归位失败保留 orphan 并显式失败，绝不 unlink 根锁。
//   6. 同源重入：持锁者经环境变量（TEAMWORK_GATE_LOCK_PATH/TOKEN/OWNER）把锁
//      身份传给子进程；继承 token 与锁内一致 + 通道握手 trusted → 复用根锁
//     （不写锁文件、不释放根锁），异源显式拒绝。嵌套 gate-lock run 全平台可用。
//   7. verifyGateLockOwnership：长管线每个 phase 启动前调用，核验 token 与
//      记录一致性；重入分支走通道握手，失锁即抛 GateLockOwnershipLostError。
//   8. CLI acquire 常驻持锁且拒绝重入；release --token 通过认证通道通知持有者
//      自行删锁并关闭通道，旧锁消失且旧通道关闭才报告成功。库层自动安装远程释放
//      处理器；锁文件已删时可经旧代通道收尾（同前缀多候选逐个尝试）。所有释放
//      幂等并共享终态。持有者删锁前置「正在收尾」标记，据此区分「正常收尾」与
//      「锁文件被外部删除」。
//   9. 旧记录兼容：无 channel 字段的记录（v2 及以前）按保守口径处理——
//      仅 signal-0 确证死 PID 才可接管；活 PID 既不接管也不信任重入。
//  10. 旧代扫描：获取时先查进程内已知通道缓存（命中即 fail-closed，免全量枚举
//      命名空间），未命中回退完整扫描；孤儿释放则合并缓存与完整扫描候选，逐个尝试。
//      扫描失败 → GATE_LOCK_UNAVAILABLE 且不落锁。错误与结果只携带安全摘要，绝不携带真实 token。
//
// 子命令：run [--wait <秒>] [--max-hold-seconds <秒>] -- <command...>
//         | acquire <owner> | release --token=<t> | status | history [--limit N]
// --wait 只重试可恢复的 GATE_LOCK_BUSY；--max-hold-seconds 只杀本持有者自己的子进程树，
// 绝不按锁文件年龄抢占他人锁。gate.history.jsonl 是旁路审计（有界滚动），不参与仲裁。
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import fsSync from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ciDir = path.dirname(fileURLToPath(import.meta.url));
const scriptRepoRoot = path.resolve(ciDir, '..');

import { isMainModule, loadTeamworkConfig } from './lib/teamwork-config.mjs';

export const LOCK_PATH_ENV = 'TEAMWORK_GATE_LOCK_PATH';
export const LOCK_TOKEN_ENV = 'TEAMWORK_GATE_LOCK_TOKEN';
export const LOCK_OWNER_ENV = 'TEAMWORK_GATE_LOCK_OWNER';

// 不可解析的锁文件（open 与 write 之间的空窗、进程崩在写入中途）留宽限期：
// 宽限期内视为「正在写入」而不是陈旧锁，避免并发进程抢写期误判。
const GARBAGE_GRACE_MS = 30_000;
const CHANNEL_TIMEOUT_MS = 1500;
const HISTORY_MAX_BYTES = 256 * 1024;
const MAX_TIMER_MS = 2_147_483_647;
export const GATE_SCRIPT_SHA = createHash('sha256')
  .update(fsSync.readFileSync(fileURLToPath(import.meta.url)))
  .digest('hex').slice(0, 12);

function historyPathFor(lockPath) {
  const base = path.basename(lockPath).replace(/\.lock$/i, '') || 'gate';
  return path.join(path.dirname(lockPath), `${base}.history.jsonl`);
}

async function appendGateHistory(lockPath, event, options = {}) {
  if (!lockPath || !event || options.history === false) return;
  if (options.fs && options.fs !== nodeFs) return;
  try {
    const file = historyPathFor(lockPath);
    const dir = path.dirname(file);
    await nodeFs.mkdir(dir, { recursive: true });
    const stat = await nodeFs.stat(file).catch(() => null);
    if (stat && stat.size >= HISTORY_MAX_BYTES) {
      await nodeFs.rm(`${file}.1`, { force: true }).catch(() => {});
      await nodeFs.rename(file, `${file}.1`).catch(() => {});
    }
    const entry = {
      at: new Date().toISOString(),
      script_sha: GATE_SCRIPT_SHA,
      ...event,
      lock: path.basename(lockPath),
    };
    await nodeFs.appendFile(file, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {
    // 旁路审计绝不阻断获取、释放或超时收尾
  }
}

// ---------------------------------------------------------------------------
// 活性通道：路径派生、服务端、握手客户端
// ---------------------------------------------------------------------------

// 通道名长度受 unix sun_path 限制（约 104 字节，macOS 更紧）约束：
//   锁身份哈希 16 hex（64 bit，防跨锁前缀碰撞）+ pid base36（≤6）+ 代标识 6 hex（24 bit）。
//   pid 入名是「死 PID 证据」——unix 残留 socket 只有在「连接 dead 且 pid 确证死亡」
//   时才允许清理，pid 缺失或被复用一律保留垃圾不冒险删除。
const CHANNEL_LOCK_HASH_LEN = 16;
const CHANNEL_GENERATION_LEN = 6;
const CHANNEL_PID_RADIX = 36;

function channelPrefixFor(lockPath) {
  const hash = createHash('sha256').update(lockPath).digest('hex').slice(0, CHANNEL_LOCK_HASH_LEN);
  return `agt-${hash}-`;
}

function encodePid(pid) {
  const value = Number.isInteger(pid) && pid > 0 ? pid : 0;
  return value.toString(CHANNEL_PID_RADIX);
}

function decodePid(text) {
  if (typeof text !== 'string' || !/^[0-9a-z]+$/i.test(text)) return null;
  const value = Number.parseInt(text, CHANNEL_PID_RADIX);
  return Number.isInteger(value) && value > 0 ? value : null;
}

/** 每代持有者使用独立地址，避免跨代自撞及 unix 下共享 socket 的 rm/listen 竞态。 */
export function channelPathFor(lockPath, token) {
  if (typeof token !== 'string' || token === '') throw new Error('channelPathFor 需要非空 token');
  const generation = createHash('sha256').update(token).digest('hex').slice(0, CHANNEL_GENERATION_LEN);
  const name = `${channelPrefixFor(normalizeLockPath(lockPath))}${encodePid(process.pid)}-${generation}`;
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\${name}`
    : path.join(os.tmpdir(), `${name}.sock`);
}

/** 启动持有者的活性通道；远程释放只通知持有者，由持有者自己关闭通道并删锁。 */
async function startChannel(lockPath, token, options = {}) {
  const channelPath = channelPathFor(lockPath, token);
  let releaseHandler = null;
  let releaseQueued = false;
  let releaseStarted = false;
  // 「正在收尾」标记：持有者进入删锁前先置位，随后才删锁文件。
  // 于是「锁文件已消失但旧通道仍活」这一状态可以区分：
  //   releasing=true  → 上一代持有者正在正常收尾（稍后重试即可）；
  //   releasing=false → 锁文件被外部删除/记录失效，旧持有者仍在持锁。
  let releasing = false;
  const dispatchRelease = () => {
    if (!releaseQueued || !releaseHandler || releaseStarted) return;
    releaseStarted = true;
    setImmediate(() => releaseHandler());
  };
  const server = net.createServer((conn) => {
    let buffer = '';
    conn.on('data', (chunk) => {
      buffer += String(chunk);
      if (buffer.length > 65_536) {
        conn.destroy();
        return;
      }
      let request;
      try {
        request = JSON.parse(buffer);
      } catch {
        return;
      }
      const trusted = request?.token === token;
      if (request?.cmd === 'release') {
        const accepted = trusted && options.allowRemoteRelease === true;
        conn.end(JSON.stringify({ pid: process.pid, accepted, releasing }));
        if (accepted) {
          releaseQueued = true;
          dispatchRelease();
        }
      } else {
        conn.end(JSON.stringify({ pid: process.pid, trusted, releasing }));
      }
    });
    conn.on('error', () => {});
  });
  const listen = () => new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(channelPath, () => {
      server.off('error', onError);
      server.on('error', () => {});
      resolve();
    });
  });
  let closePromise = null;
  const close = () => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          server.unref();
          resolve();
        }, 1000);
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
        server.closeAllConnections?.();
      });
      if (process.platform !== 'win32') {
        await nodeFs.rm(channelPath, { force: true }).catch(() => {});
      }
    })();
    return closePromise;
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await listen();
      return {
        path: channelPath,
        close,
        markReleasing() { releasing = true; },
        setReleaseHandler(handler) {
          releaseHandler = handler;
          dispatchRelease();
        },
      };
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
      const probe = await probeChannel(channelPath, token);
      if (probe.status === 'dead' && attempt === 0) {
        if (process.platform !== 'win32') {
          await nodeFs.rm(channelPath, { force: true }).catch(() => {});
        }
        continue;
      }
      throw new GateLockBusyError(null, lockPath, {
        reason: probe.status === 'dead' ? 'channel-retry-exhausted' : 'channel-in-use',
        detail: `通道 ${channelPath} 仍被占用（${probe.detail}）；锁文件可能已被外部删除`,
      });
    }
  }
  throw new GateLockBusyError(null, lockPath);
}

function requestChannel(channelPath, request, timeoutMs = CHANNEL_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    const conn = net.createConnection(channelPath);
    const done = (status, response = null, detail = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.destroy();
      resolve({ status, response, detail });
    };
    const timer = setTimeout(() => done('unavailable', null, 'channel-timeout'), timeoutMs);
    let buffer = '';
    conn.on('connect', () => conn.write(`${JSON.stringify(request)}\n`));
    conn.on('data', (chunk) => {
      buffer += String(chunk);
      if (buffer.length > 65_536) {
        done('unavailable', null, 'response-too-large');
        return;
      }
      let response;
      try {
        response = JSON.parse(buffer);
      } catch {
        return;
      }
      done('ok', response);
    });
    conn.on('error', (error) => {
      if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT' || error.code === 'EPIPE') {
        done('dead', null, error.code);
      } else {
        done('unavailable', null, error.code ?? String(error));
      }
    });
  });
}

/**
 * 通道握手探测。
 * @returns {'alive-trusted'|'alive-untrusted'|'dead'|'unavailable'}
 *   连接拒绝/地址不存在 = dead（持有者确证已死）；超时 = unavailable（fail-closed）
 */
async function probeChannel(channelPath, expectedToken) {
  const result = await requestChannel(channelPath, { token: expectedToken });
  if (result.status !== 'ok') return { status: result.status, detail: result.detail, releasing: false };
  const trusted = result.response?.trusted === true
    || (expectedToken !== '' && result.response?.token === expectedToken);
  return {
    status: trusted ? 'alive-trusted' : 'alive-untrusted',
    detail: `pid=${result.response?.pid ?? 'unknown'}`,
    pid: result.response?.pid ?? null,
    releasing: result.response?.releasing === true,
  };
}

// ---------------------------------------------------------------------------
// 旧代通道扫描（进程内已知通道缓存 + 完整安全扫描兜底）
// ---------------------------------------------------------------------------

// 进程内已知通道缓存：只缓存「本进程见过/建过」的通道地址。
// 它**不是第二锁事实源**——锁的唯一事实源仍是锁文件；缓存只用来免去一次全量命名
// 空间枚举（旧代通道活跃时直接命中即 fail-closed）。缓存未命中/失效时一律回退
// 完整扫描，绝不放宽判定。
const knownChannels = new Map();

function lockKeyFor(lockPath) {
  return normalizeLockPath(lockPath);
}

function rememberKnownChannel(lockPath, channelPath) {
  if (typeof channelPath !== 'string' || channelPath === '') return;
  const key = lockKeyFor(lockPath);
  if (!knownChannels.has(key)) knownChannels.set(key, new Set());
  knownChannels.get(key).add(channelPath);
}

function forgetKnownChannel(lockPath, channelPath) {
  const set = knownChannels.get(lockKeyFor(lockPath));
  if (set) set.delete(channelPath);
}

function knownChannelsFor(lockPath) {
  return knownChannels.get(lockKeyFor(lockPath)) ?? new Set();
}

/** 全量扫描：列出与本锁前缀同代的全部活通道（unix 顺带按「死 PID 证据」清残留）。 */
async function findLiveChannels(lockPath, probe = probeChannel) {
  const win32 = process.platform === 'win32';
  const directory = win32 ? `\\\\.\\pipe\\` : os.tmpdir();
  let names;
  try {
    names = await nodeFs.readdir(directory);
  } catch (error) {
    throw new GateLockUnavailableError(lockPath, 'previous-generation-scan-failed', error);
  }
  const prefix = channelPrefixFor(lockPath);
  const live = [];
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const channelPath = win32 ? `${directory}${name}` : path.join(directory, name);
    const result = await probe(channelPath, '');
    if (result.status !== 'dead') {
      live.push({ path: channelPath, probe: result });
      continue;
    }
    if (!win32) {
      // 残留清理的「死 PID 证据」：名称内无 pid 或 pid 仍存活（含被复用）→ 保留垃圾，
      // 绝不冒险删除可能仍属于活持有者的 socket。
      const pidText = name.slice(prefix.length).split('-')[0];
      const ownerPid = decodePid(pidText);
      if (ownerPid !== null && !pidAlive(ownerPid)) {
        await nodeFs.rm(channelPath, { force: true }).catch(() => {});
      }
    }
  }
  return live;
}

/**
 * 旧代扫描入口：获取时先查进程内已知通道缓存，命中活通道即 fail-closed（免全量枚举）；
 * 缓存未命中或全部已死 → 回退完整安全扫描（跨进程发现旧代的唯一途径）。
 * 孤儿释放传 exhaustive:true，合并缓存与完整扫描的全部候选并去重，避免错误缓存候选
 * 遮蔽只能经全量扫描发现的正确持有者。
 */
async function scanLiveChannels(lockPath, options = {}) {
  const probe = options.channelProbe ?? probeChannel;
  const live = [];
  for (const known of knownChannelsFor(lockPath)) {
    const result = await probe(known, '');
    if (result.status !== 'dead') {
      live.push({ path: known, probe: result });
      continue;
    }
    forgetKnownChannel(lockPath, known);
  }
  if (live.length > 0 && options.exhaustive !== true) {
    return live; // 获取互斥只需确证「有旧代活跃」，无需全量枚举
  }
  const scanner = options.channelScanner ?? findLiveChannels;
  let scanned;
  try {
    scanned = await scanner(lockPath, probe);
  } catch (error) {
    if (error instanceof GateLockError) throw error;
    throw new GateLockUnavailableError(lockPath, 'previous-generation-scan-failed', error);
  }
  const items = Array.isArray(scanned) ? scanned : (scanned ? [scanned] : []);
  const seen = new Set(live.map((item) => item.path));
  for (const item of items) {
    if (!item || typeof item.path !== 'string' || seen.has(item.path)) continue;
    seen.add(item.path);
    rememberKnownChannel(lockPath, item.path);
    live.push(item);
  }
  return live;
}

// ---------------------------------------------------------------------------
// 锁记录与持有者判定
// ---------------------------------------------------------------------------

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM'; // 存活但属其他用户
  }
}

async function readLockRecord(lockPath, fs = nodeFs) {
  let raw;
  try {
    raw = await fs.readFile(lockPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null; // 空文件/半写/损坏
  }
}

async function fileAgeMs(lockPath, fs = nodeFs) {
  try {
    const info = await fs.stat(lockPath);
    return Date.now() - info.mtimeMs;
  } catch {
    return null;
  }
}

function isValidRecord(record) {
  return Boolean(record && typeof record === 'object' && !Array.isArray(record)
    && typeof record.token === 'string' && record.token !== ''
    && Number.isInteger(record.pid) && record.pid > 0
    && (record.channel === undefined || (typeof record.channel === 'string' && record.channel !== '')));
}

/**
 * 持有者分类：verdict = alive | stale | self | invalid；trusted = 同一代确证（可重入）。
 * 通道握手是唯一的同代证据来源；无通道的旧记录走保守口径。
 */
async function classifyHolder(record, options = {}) {
  if (!isValidRecord(record)) {
    return {
      verdict: 'invalid', trusted: false, reason: 'record-invalid',
      detail: 'token/pid/channel 形态非法',
    };
  }
  const pid = record.pid;
  if (!pidAlive(pid)) {
    return { verdict: 'stale', trusted: false, reason: 'pid-dead', detail: `pid=${pid}（signal-0 确证不存在）` };
  }
  const channel = typeof record.channel === 'string' && record.channel !== '' ? record.channel : null;
  if (!channel) {
    return {
      verdict: 'alive',
      trusted: false,
      reason: 'legacy-no-channel',
      detail: `pid=${pid}（旧记录无活性通道，活 PID 既不接管也不重入；确认持有者已退出后可人工删除锁文件）`,
    };
  }
  const probe = await (options.channelProbe ?? probeChannel)(channel, record.token ?? '');
  if (probe.status === 'alive-trusted') {
    return {
      verdict: pid === process.pid ? 'self' : 'alive',
      trusted: true,
      reason: 'channel-alive',
      detail: `pid=${pid} 通道握手同代确证`,
    };
  }
  if (probe.status === 'dead') {
    return {
      verdict: 'stale',
      trusted: false,
      reason: 'channel-closed',
      detail: `pid=${pid} 通道已关闭（持有者确证已死，含 PID 复用场景）`,
    };
  }
  return {
    verdict: 'alive',
    trusted: false,
    reason: probe.status === 'alive-untrusted' ? 'channel-token-mismatch' : 'channel-unavailable',
    detail: probe.detail,
  };
}

// ---------------------------------------------------------------------------
// CAS 接管与归位（与 OS 无关的原语，保持不变）
// ---------------------------------------------------------------------------

// 归位必须「原子 + 不覆盖目标」：link 优先，硬链接不可用时 open('wx') 独占创建；
// 绝不用 rename 归位（会覆盖检查之后出现的新锁）。无法安全归位时保留 orphan。
async function restoreQuarantine(quarantine, lockPath, fs = nodeFs) {
  try {
    await fs.link(quarantine, lockPath);
  } catch (err) {
    if (err.code === 'EEXIST') return { ok: false, reason: 'target-exists' };
    let bytes;
    try {
      bytes = await fs.readFile(quarantine);
    } catch {
      return { ok: false, reason: 'quarantine-missing' };
    }
    let handle;
    try {
      handle = await fs.open(lockPath, 'wx');
    } catch (openErr) {
      if (openErr.code === 'EEXIST') return { ok: false, reason: 'target-exists' };
      return { ok: false, reason: 'restore-unsupported' };
    }
    try {
      await handle.writeFile(bytes);
    } catch {
      await handle.close().catch(() => {});
      return { ok: false, reason: 'restore-write-failed' };
    }
    await handle.close();
    try {
      const restored = await fs.readFile(lockPath, 'utf8');
      if (!Buffer.from(restored).equals(Buffer.from(bytes))) {
        return { ok: false, reason: 'restore-verify-failed' };
      }
    } catch {
      return { ok: false, reason: 'restore-verify-failed' };
    }
  }
  await fs.unlink(quarantine).catch(() => {});
  return { ok: true };
}

async function stealStaleLock(lockPath, observed, fs = nodeFs) {
  const quarantine = `${lockPath}.steal.${process.pid}.${randomUUID().slice(0, 8)}`;
  try {
    await fs.rename(lockPath, quarantine);
  } catch (err) {
    if (err.code === 'ENOENT') return { conflict: false, vanished: true };
    throw err;
  }
  const moved = await readLockRecord(quarantine, fs);
  if (isValidRecord(moved) && (!isValidRecord(observed) || moved.token !== observed.token)) {
    const restored = await restoreQuarantine(quarantine, lockPath, fs);
    return { conflict: true, record: moved, orphan: restored.ok ? null : quarantine };
  }
  await fs.unlink(quarantine).catch(() => {});
  return { conflict: false };
}

// ---------------------------------------------------------------------------
// 错误类型
// ---------------------------------------------------------------------------

export class GateLockError extends Error {
  constructor(code, message, name = 'GateLockError') {
    super(message);
    this.name = name;
    this.code = code;
  }
}

export class GateLockBusyError extends GateLockError {
  constructor(record, lockPath, holder) {
    const detail = record && Number.isInteger(record.pid)
      ? `pid=${record.pid} owner=${record.owner} startedAt=${record.startedAt}`
      : '持有者信息不可读';
    const basis = holder ? `（判定依据：${holder.reason}；${holder.detail}）` : '';
    super(
      'GATE_LOCK_BUSY',
      `[gate-lock] 已有门禁/测试管线在跑（${detail}）——互斥拒绝` +
      `${basis}（锁 ${lockPath}；对方结束后再试，勿并发跑重 IO）`,
    );
    this.name = 'GateLockBusyError';
    // 只携带安全摘要，绝不携带真实 token（JSON.stringify(err) 不得泄露凭据）
    this.record = record ? publicRecord(record) : null;
    this.holder = holder ?? null;
    this.lockPath = lockPath;
  }
}

export class GateLockCorruptError extends GateLockError {
  constructor(lockPath, detail = '') {
    super('GATE_LOCK_CORRUPT',
      `[gate-lock] GATE_LOCK_CORRUPT：${detail}（锁 ${lockPath}）——不自动接管，人工核处后删除`,
      'GateLockCorruptError');
    this.lockPath = lockPath;
  }
}

export class GateLockUnavailableError extends GateLockError {
  constructor(lockPath, reason, cause = null) {
    super('GATE_LOCK_UNAVAILABLE',
      `[gate-lock] GATE_LOCK_UNAVAILABLE：锁状态不可判（reason=${reason}；锁 ${lockPath}；`
      + `${cause ? `原因=${cause.message ?? cause}` : '无附加原因'}）——fail-closed，未获取锁`,
      'GateLockUnavailableError');
    this.lockPath = lockPath;
    this.reason = reason;
    this.cause = cause;
  }
}

export class GateLockUsageError extends GateLockError {
  constructor(reason, message) {
    super(reason, `[gate-lock] ${reason}：${message}`, 'GateLockUsageError');
    this.reason = reason;
  }
}

export class GateLockWaitTimeoutError extends GateLockError {
  constructor(lockPath, waitedMs, record = null) {
    const holder = record?.owner ? `；当前持有者 owner=${record.owner} pid=${record.pid}` : '';
    super(
      'GATE_LOCK_WAIT_TIMEOUT',
      `[gate-lock] GATE_LOCK_WAIT_TIMEOUT：等待 ${Math.round(waitedMs)}ms 仍未取得门禁锁${holder}（锁 ${lockPath}）——未执行子命令`,
      'GateLockWaitTimeoutError',
    );
    this.lockPath = lockPath;
    this.waitedMs = Math.round(waitedMs);
  }
}

export class GateLockHoldTimeoutError extends GateLockError {
  constructor(maxHoldMs, childPid, owned = true) {
    const releaseNote = owned
      ? '已终止子进程并释放本持有者根锁'
      : '已终止子进程；本次为同源重入，共享根锁保留（由外层根持有者释放）';
    super(
      'GATE_LOCK_HOLD_TIMEOUT',
      `[gate-lock] GATE_LOCK_HOLD_TIMEOUT：子进程持有时间超过自我上限 ${maxHoldMs}ms（child pid=${childPid ?? 'unknown'}）——${releaseNote}`,
      'GateLockHoldTimeoutError',
    );
    this.maxHoldMs = maxHoldMs;
    this.childPid = childPid ?? null;
  }
}

export class GateLockLostError extends GateLockError {
  constructor(lockPath) {
    super('GATE_LOCK_LOST',
      `[gate-lock] 锁在创建后被并发接管，本进程已失去所有权（锁 ${lockPath}）——本次运行中止`,
      'GateLockLostError');
    this.lockPath = lockPath;
  }
}

export class GateLockOwnershipLostError extends GateLockError {
  constructor(lockPath, reason, detail) {
    super(
      'GATE_LOCK_OWNERSHIP_LOST',
      `[gate-lock] 所有权核验失败（reason=${reason}；${detail ?? '无附加信息'}；锁 ${lockPath}）` +
      '——拒绝在任何新模块启动前继续，本次运行中止',
      'GateLockOwnershipLostError',
    );
    this.lockPath = lockPath;
    this.reason = reason;
  }
}

// ---------------------------------------------------------------------------
// 锁路径定位
// ---------------------------------------------------------------------------

function mainRepoRootFromCwd(cwd = process.cwd()) {
  let result = null;
  try {
    result = spawnSync('git', ['worktree', 'list', '--porcelain'], { cwd, encoding: 'utf8', windowsHide: true });
  } catch {
    return null;
  }
  if (!result || result.error || result.status !== 0) return null;
  const first = result.stdout.split(/\r?\n/).find((line) => line.startsWith('worktree '));
  if (!first) return null;
  return path.resolve(cwd, first.slice('worktree '.length).trim());
}

export function resolveMainRepoRoot() {
  // 优先用「来调目录所在仓」（框架放仓外时锁也落在目标仓）；
  // 来调目录不在任何仓内时退回脚本自身所在仓。
  for (const cwd of [process.cwd(), scriptRepoRoot]) {
    const root = mainRepoRootFromCwd(cwd);
    if (root) return root;
  }
  return scriptRepoRoot;
}

function normalizeLockPath(lockPath) {
  const normalized = path.normalize(path.resolve(lockPath));
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function resolveLockPath(env = process.env) {
  const override = env[LOCK_PATH_ENV];
  if (override && override.trim() !== '') {
    const value = override.trim();
    if (path.isAbsolute(value)) return path.normalize(value);
    // 相对覆盖路径必须锚定「来调目录所在仓」的主仓根；仓外无法确定主仓 → 显式拒绝，
    // 不得退到框架目录（那会落到另一把锁上，互斥静默失效）。
    const root = mainRepoRootFromCwd();
    if (!root) {
      throw new GateLockUsageError(
        'GATE_LOCK_CONTEXT_REQUIRED',
        '仓外使用相对 TEAMWORK_GATE_LOCK_PATH 无法确定主仓根——请改用绝对路径，或在目标仓内执行',
      );
    }
    return path.resolve(root, value);
  }
  const mainRoot = resolveMainRepoRoot();
  let stateDir = path.join('scripts', '.run');
  const configPath = path.join(mainRoot, 'teamwork.config.json');
  if (fsSync.existsSync(configPath)) {
    try {
      stateDir = loadTeamworkConfig({ mainRoot }).stateDir;
    } catch (error) {
      throw new GateLockUnavailableError(
        path.join(mainRoot, 'scripts', '.run', 'gate.lock'),
        'config-invalid',
        error,
      );
    }
  }
  return path.join(mainRoot, stateDir, 'gate.lock');
}

export async function canonicalizeLockPath(lockPath, fs = nodeFs, options = {}) {
  const createParent = options.createParent !== false;
  const absolute = path.isAbsolute(lockPath)
    ? lockPath
    : path.resolve(resolveMainRepoRoot(), lockPath);
  const requested = normalizeLockPath(absolute);
  const parent = path.dirname(requested);
  if (createParent) {
    try {
      await fs.mkdir(parent, { recursive: true });
    } catch (error) {
      throw new GateLockUnavailableError(requested, 'lock-identity-unavailable', error);
    }
  }
  const realParent = await realpathOfExistingAncestor(parent, fs);
  return normalizeLockPath(path.join(realParent, path.basename(requested)));
}

/**
 * 规范身份 = 「最深已存在祖先」的 realpath + 其余未创建段。
 * 只读命令不建父目录时，身份语义与「先建目录再取 realpath」保持一致：建目录只会把
 * 祖先 realpath 之后的段补成真实目录，realpath 结果相同 → 同一把锁仍是同一身份。
 */
async function realpathOfExistingAncestor(target, fs) {
  let current = target;
  const tail = [];
  for (;;) {
    let exists = true;
    if (typeof fs.lstat === 'function') {
      try {
        await fs.lstat(current);
      } catch {
        exists = false;
      }
    }
    if (exists) break;
    const parent = path.dirname(current);
    if (parent === current) break; // 已到根
    tail.unshift(path.basename(current));
    current = parent;
  }
  if (typeof fs.realpath !== 'function') return path.join(current, ...tail);
  try {
    const real = await fs.realpath(current);
    return path.join(real, ...tail);
  } catch {
    return path.join(current, ...tail);
  }
}

// ---------------------------------------------------------------------------
// 获取 / 重入 / 释放 / 所有权核验
// ---------------------------------------------------------------------------

/**
 * 获取门禁锁。
 * @returns {Promise<{path, token, owner, reentrant, owned, channel}>}
 *   owned=true 本进程持有根锁（releaseGateLock 可释放并关闭通道）；
 *   owned=false 同源重入（复用根锁，不得释放）。
 */
export async function acquireGateLock(owner, options = {}) {
  const fs = options.fs ?? nodeFs;
  const env = options.env ?? process.env;
  const lockPath = await (options.identityResolver ?? canonicalizeLockPath)(
    options.lockPath ?? resolveLockPath(env), fs,
  );
  const inheritedToken = String(options.inheritedToken ?? env[LOCK_TOKEN_ENV] ?? '').trim();
  const graceMs = options.graceMs ?? GARBAGE_GRACE_MS;

  // 同源重入：继承 token 与锁内一致 + 通道握手 trusted → 复用根锁。
  if (inheritedToken !== '') {
    const current = await readLockRecord(lockPath, fs);
    if (isValidRecord(current) && current.token === inheritedToken) {
      if (typeof current.channel === 'string' && current.channel !== '') {
        rememberKnownChannel(lockPath, current.channel);
      }
      const holder = await classifyHolder(current, options);
      if (holder.trusted) {
        // 调用方的前置拒绝校验必须先于 reenter 历史写入：被拒绝的内层参数不得留下「已重入执行」假象或触发轮转。
        if (typeof options.validateReentrant === 'function') options.validateReentrant();
        await appendGateHistory(lockPath, {
          event: 'reenter', owner: current.owner ?? null, pid: process.pid,
          requested_owner: String(owner).slice(0, 80),
        }, options);
        return {
          path: lockPath, token: inheritedToken, owner: current.owner ?? owner,
          reentrant: true, owned: false, channel: null, state: 'reentrant',
        };
      }
      if (holder.verdict !== 'stale') throw new GateLockBusyError(current, lockPath, holder);
    }
  }

  // 创建前只读预检：确证活跃持有者 → 提前显式红（免付通道启动成本）
  {
    const pre = await readLockRecord(lockPath, fs);
    if (pre) {
      if (typeof pre.channel === 'string' && pre.channel !== '') {
        rememberKnownChannel(lockPath, pre.channel);
      }
      const holder = await classifyHolder(pre, options);
      if (holder.verdict === 'invalid') throw new GateLockCorruptError(lockPath, holder.detail);
      if (holder.verdict !== 'stale') throw new GateLockBusyError(pre, lockPath, holder);
    }
  }

  // 旧代扫描：任何活着的旧代通道都拒绝并行获取（fail-closed，不因缓存命中而放宽）。
  const liveChannels = await scanLiveChannels(lockPath, options);
  if (liveChannels.length > 0) {
    const orphan = liveChannels[0];
    const releasing = orphan.probe?.releasing === true;
    throw new GateLockBusyError(null, lockPath, {
      reason: orphan.probe?.status === 'unavailable' ? 'previous-generation-unavailable' : 'previous-generation-alive',
      detail: releasing
        ? `上一代持有者正在正常收尾（通道 ${orphan.path}，${orphan.probe?.detail ?? 'pid 未知'}）；`
          + '稍后重试即可，勿并发跑重 IO'
        : `发现旧代活性通道 ${orphan.path}（${orphan.probe?.detail ?? '状态未知'}）；`
          + '锁文件已被外部删除或记录失效，旧持有者仍在持锁——请先确认该持有者状态',
    });
  }

  const token = randomUUID();
  let channel = null;
  const closeChannelQuietly = async () => {
    if (channel) await channel.close().catch(() => {});
    channel = null;
  };
  try {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (!channel) {
        channel = await (options.channelStarter ?? startChannel)(lockPath, token, {
          allowRemoteRelease: options.allowRemoteRelease === true,
        });
        // 进程内已知通道缓存：下次扫描可直接探测这些地址，无需全量枚举命名空间。
        rememberKnownChannel(lockPath, channel.path);
      }
      const record = {
        version: 4,
        pid: process.pid,
        owner,
        startedAt: new Date().toISOString(),
        token,
        channel: channel.path,
        remoteRelease: options.allowRemoteRelease === true,
        script_sha: GATE_SCRIPT_SHA,
      };
      try {
        const handle = await fs.open(lockPath, 'wx');
        try {
          await handle.writeFile(`${JSON.stringify(record)}\n`, 'utf8');
        } catch (err) {
          await handle.close().catch(() => {});
          throw err;
        }
        await handle.close();
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        const observed = await readLockRecord(lockPath, fs);
        if (observed) {
          const holder = await classifyHolder(observed, options);
          if (holder.verdict === 'invalid') throw new GateLockCorruptError(lockPath, holder.detail);
          if (holder.verdict !== 'stale') throw new GateLockBusyError(observed, lockPath, holder);
        } else {
          const age = await fileAgeMs(lockPath, fs);
          if (age !== null && age < graceMs) {
            await new Promise((resolve) => { setTimeout(resolve, 100); });
            continue;
          }
        }
        if (options.onBeforeSteal) await options.onBeforeSteal({ lockPath, observed });
        const stolen = await stealStaleLock(lockPath, observed, fs);
        if (stolen.conflict) throw new GateLockBusyError(stolen.record ?? observed, lockPath);
        continue;
      }
      // 创建后复核：锁文件仍在自己名下
      const check = await readLockRecord(lockPath, fs);
      if (!isValidRecord(check) || check.token !== token) {
        throw new GateLockLostError(lockPath);
      }
      const handle = { path: lockPath, token, owner, reentrant: false, owned: true, channel, state: 'held' };
      await appendGateHistory(lockPath, {
        event: 'acquire', owner, pid: process.pid, startedAt: record.startedAt,
      }, options);
      if (options.allowRemoteRelease === true) {
        channel.setReleaseHandler(() => releaseGateLock(handle, { fs }));
      }
      return handle;
    }
    throw new GateLockBusyError(null, lockPath);
  } catch (error) {
    await closeChannelQuietly();
    throw error;
  }
}

/** 在预算内只等待可恢复的 BUSY（及上一代通道正常收尾）；CORRUPT/UNAVAILABLE 立即失败。 */
export async function acquireGateLockWithWait(owner, options = {}) {
  const { waitMs = 0, ...acquireOptions } = options;
  const budget = Number.isFinite(waitMs) && waitMs > 0 ? waitMs : 0;
  const startedAt = Date.now();
  const deadline = startedAt + budget;
  for (;;) {
    try {
      return await acquireGateLock(owner, acquireOptions);
    } catch (error) {
      if (!(error instanceof GateLockBusyError)) throw error;
      if (budget === 0) throw error; // 未设 --wait：保持原有 GATE_LOCK_BUSY 与互斥拒绝文案
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        await appendGateHistory(error.lockPath, {
          event: 'wait_timeout', owner: String(owner).slice(0, 80), pid: process.pid,
          waited_ms: Math.round(Date.now() - startedAt),
          busy_owner: error.record?.owner ?? null,
        }, acquireOptions);
        throw new GateLockWaitTimeoutError(error.lockPath, Date.now() - startedAt, error.record);
      }
      const pause = Math.min(400, Math.max(50, remaining), 150 + Math.floor(Math.random() * 150));
      await new Promise((resolve) => { setTimeout(resolve, pause); });
    }
  }
}

/**
 * 释放锁：校验 token → CAS 隔离删除；随后关闭活性通道。
 * 非所有者/嵌套进程（owned!==true）一律不得动根锁。
 */
export function releaseGateLock(handle, options = {}) {
  if (!handle || handle.owned !== true || typeof handle.token !== 'string' || handle.token === '') {
    return Promise.resolve({ released: false, reason: 'not-owner' });
  }
  if (handle.releasePromise) return handle.releasePromise;
  handle.state = 'releasing';
  const fs = options.fs ?? nodeFs;
  const release = (async () => {
    let terminalState = 'lost';
    let historyEvent = null;
    try {
      const lockPath = handle.path;
      const current = await readLockRecord(lockPath, fs);
      if (!current) {
        terminalState = 'released';
        return { released: false, reason: 'missing' };
      }
      if (current.token !== handle.token) {
        historyEvent = { event: 'release', released: false, reason: 'token-mismatch' };
        return { released: false, reason: 'token-mismatch', record: publicRecord(current) };
      }

      const quarantine = `${lockPath}.release.${process.pid}.${randomUUID().slice(0, 8)}`;
      // 置「正在收尾」标记后再删锁：于是「锁文件已消失但旧通道仍活」可区分为
      // 「正常收尾」（标记为真）与「锁文件被外部删除/记录失效」（标记为假）。
      handle.channel?.markReleasing?.();
      try {
        await fs.rename(lockPath, quarantine);
      } catch (err) {
        if (err.code === 'ENOENT') {
          terminalState = 'released';
          return { released: false, reason: 'missing' };
        }
        console.warn(
          `[gate-lock] 释放失败（rename 异常：${err.message}）——保留根锁待陈旧接管，不删除任何锁文件`,
        );
        historyEvent = { event: 'release', released: false, reason: 'rename-failed' };
        return { released: false, reason: 'rename-failed', error: err.message };
      }
      const moved = await readLockRecord(quarantine, fs);
      if (isValidRecord(moved) && moved.token === handle.token) {
        await fs.unlink(quarantine).catch(() => {});
        terminalState = 'released';
        const startedMs = Date.parse(moved.startedAt);
        historyEvent = {
          event: 'release', released: true, reason: 'owner-token', owner: moved.owner ?? null,
          pid: moved.pid ?? null,
          ...(Number.isFinite(startedMs) ? { held_ms: Math.max(0, Date.now() - startedMs) } : {}),
        };
        return { released: true, reason: 'owner-token' };
      }
      const restored = await restoreQuarantine(quarantine, lockPath, fs);
      historyEvent = { event: 'release', released: false, reason: 'token-mismatch' };
      return {
        released: false,
        reason: 'token-mismatch',
        record: publicRecord(moved),
        orphan: restored.ok ? null : quarantine,
      };
    } finally {
      if (handle.channel) await handle.channel.close().catch(() => {});
      handle.state = terminalState;
      if (historyEvent) await appendGateHistory(handle.path, historyEvent, options);
    }
  })();
  Object.defineProperty(handle, 'releasePromise', { value: release, enumerable: false });
  return release;
}

function publicRecord(record) {
  if (!record) return null;
  return {
    pid: Number.isInteger(record.pid) ? record.pid : null,
    owner: typeof record.owner === 'string' ? record.owner : null,
    startedAt: typeof record.startedAt === 'string' ? record.startedAt : null,
    script_sha: typeof record.script_sha === 'string' ? record.script_sha : null,
  };
}

async function releaseRemoteGateLockResult(lockPath, token, options = {}) {
  const fs = options.fs ?? nodeFs;
  const identity = await (options.identityResolver ?? canonicalizeLockPath)(lockPath, fs, {
    createParent: options.createParent !== false,
  });
  let current = await readLockRecord(identity, fs);
  if (current && typeof current.channel === 'string' && current.channel !== '') {
    rememberKnownChannel(identity, current.channel);
  }
  let recoveredOrphan = false;
  if (!current) {
    // 锁文件已被外部删除：经旧代通道收尾。同前缀可能有多个候选，逐个尝试，
    // token 不符/被拒则安全回退到下一个，绝不误放他人锁。
    const candidates = await scanLiveChannels(identity, { ...options, exhaustive: true });
    if (candidates.length === 0) return { released: false, reason: 'missing' };
    let accepted = false;
    for (const candidate of candidates) {
      const attempt = await requestChannel(candidate.path, { cmd: 'release', token }, CHANNEL_TIMEOUT_MS);
      if (attempt.status === 'ok' && attempt.response?.accepted === true) {
        current = { token, channel: candidate.path, remoteRelease: true };
        recoveredOrphan = true;
        accepted = true;
        break;
      }
    }
    if (!accepted) {
      return {
        released: false,
        reason: 'release-rejected',
        detail: `同前缀 ${candidates.length} 个旧代通道均不接受该 token 的释放请求`,
      };
    }
  } else {
    if (!isValidRecord(current)) throw new GateLockCorruptError(identity, '远程释放前校验失败：记录形态非法');
    if (current.token !== token) {
      return { released: false, reason: 'token-mismatch', record: publicRecord(current) };
    }
    if (current.remoteRelease !== true || !current.channel) {
      return { released: false, reason: 'remote-release-disabled' };
    }
    const response = await requestChannel(current.channel, { cmd: 'release', token }, CHANNEL_TIMEOUT_MS);
    if (response.status !== 'ok') {
      return { released: false, reason: `channel-${response.status}`, detail: response.detail };
    }
    if (response.response?.accepted !== true) {
      return { released: false, reason: 'release-rejected', detail: `pid=${response.response?.pid ?? 'unknown'}` };
    }
  }

  const deadline = Date.now() + (options.timeoutMs ?? 5000);
  while (Date.now() < deadline) {
    const record = await readLockRecord(identity, fs);
    if (!record || record.token !== token) {
      const probe = await (options.channelProbe ?? probeChannel)(current.channel, token);
      if (probe.status === 'dead') {
        return {
          released: true,
          reason: recoveredOrphan ? 'remote-orphan-release' : 'remote-owner-release',
          fileAlreadyMissing: recoveredOrphan,
        };
      }
    }
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
  return { released: false, reason: 'release-timeout', detail: '持有者已接受释放，但锁文件或旧通道仍未清理' };
}

export async function releaseRemoteGateLock(lockPath, token, options = {}) {
  const result = await releaseRemoteGateLockResult(lockPath, token, options);
  return {
    code: result.released ? 'GATE_LOCK_RELEASED' : 'GATE_LOCK_RELEASE_FAILED',
    ...result,
  };
}

/**
 * 所有权核验端口：长管线每个 phase 启动前调用。
 * 根自持只核对 token/pid；重入分支走通道握手（trusted 才有效）。
 * 端口只读，绝不写锁/接管/删除；年龄不参与判定。
 */
export async function verifyGateLockOwnership(handle, options = {}) {
  const fs = options.fs ?? nodeFs;
  const token = handle && typeof handle.token === 'string' ? handle.token : '';
  const lockPath = handle?.path;
  if (token === '' || !lockPath) {
    throw new GateLockOwnershipLostError(lockPath ?? '<无锁路径>', 'handle-not-usable', '缺少 token 或锁路径');
  }
  const record = await readLockRecord(lockPath, fs);
  if (!record) throw new GateLockOwnershipLostError(lockPath, 'lock-missing', '锁文件不存在或不可解析');
  if (!isValidRecord(record)) throw new GateLockOwnershipLostError(lockPath, 'record-invalid', '锁记录缺少 token');
  if (record.token !== token) {
    throw new GateLockOwnershipLostError(lockPath, 'token-mismatch', '当前记录 token 与所出示 token 不一致');
  }
  if (handle.owned === true) {
    if (record.pid !== process.pid) {
      throw new GateLockOwnershipLostError(lockPath, 'owner-pid-changed', `记录 pid=${record.pid}，本进程 pid=${process.pid}`);
    }
    return { ok: true, record, mode: 'root' };
  }
  const holder = await classifyHolder(record, options);
  if (!holder.trusted) {
    throw new GateLockOwnershipLostError(lockPath, holder.reason, holder.detail);
  }
  return { ok: true, record, mode: 'reentrant' };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function signalProcessTree(child, signal, detached) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    if (signal === 'SIGKILL' || signal === 'SIGTERM') {
      const killed = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true, stdio: 'ignore', timeout: 10_000,
      });
      if (killed.error || killed.status !== 0) {
        try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
      }
    } else {
      try { child.kill(signal); } catch { /* 已退出 */ }
    }
    return;
  }
  if (detached) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch { /* 回退单进程 */ }
  }
  try { child.kill(signal); } catch { /* 已退出 */ }
}

function spawnChild(command, args, env, options = {}) {
  const detached = process.platform !== 'win32' && options.detached !== false;
  const maxHoldMs = Number.isFinite(options.maxHoldMs) && options.maxHoldMs > 0 ? options.maxHoldMs : 0;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', env, shell: false, detached });
    const childPid = child.pid ?? null;
    let spawned = false;
    let settled = false;
    let timedOut = false;
    let holdTimer = null;
    let escalationTimer = null;
    let killRetryTimer = null;
    let signalEscalationTimer = null;
    const clearTimers = () => {
      for (const timer of [holdTimer, escalationTimer, killRetryTimer, signalEscalationTimer]) {
        if (timer) { clearTimeout(timer); clearInterval(timer); }
      }
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimers();
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
      if (process.platform !== 'win32') {
        process.off('SIGHUP', onSighup);
        process.off('SIGQUIT', onSigquit);
      }
      fn(value);
    };
    const forward = (signal) => signalProcessTree(child, signal, detached);
    const forwardFatal = (signal) => {
      // detached 子进程不共享终端会话：父进程收到 SIGHUP/SIGQUIT 必须代为转发，并兜底 SIGKILL 后正常释放锁。
      forward(signal);
      if (!signalEscalationTimer) {
        signalEscalationTimer = setTimeout(() => {
          signalProcessTree(child, 'SIGKILL', detached);
        }, 2000);
      }
    };
    const onSigint = () => forward('SIGINT');
    const onSigterm = () => forward('SIGTERM');
    const onSighup = () => forwardFatal('SIGHUP');
    const onSigquit = () => forwardFatal('SIGQUIT');
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
    if (process.platform !== 'win32') {
      process.on('SIGHUP', onSighup);
      process.on('SIGQUIT', onSigquit);
    }
    if (maxHoldMs > 0) {
      holdTimer = setTimeout(() => {
        timedOut = true;
        signalProcessTree(child, 'SIGTERM', detached);
        escalationTimer = setTimeout(() => {
          signalProcessTree(child, 'SIGKILL', detached);
          // 只有确认子进程退出（'exit'）才允许 finally 释放锁；未确认退出时持续补杀、绝不放锁放行并发。
          killRetryTimer = setInterval(() => signalProcessTree(child, 'SIGKILL', detached), 2000);
        }, 1500);
      }, maxHoldMs);
    }
    child.on('spawn', () => { spawned = true; });
    child.on('error', (err) => {
      if (!spawned) finish(reject, err);
      else if (timedOut) signalProcessTree(child, 'SIGKILL', detached);
      // 已启动子进程的 kill 报错不在未确认退出时放锁：交由 exit 或后续重试收敛
    });
    child.on('exit', (code, signal) => {
      // 子进程可能先响应 SIGTERM 退出而忽略信号的孙进程仍留在同进程组：退出时补发 SIGKILL 清组后再放锁。
      if (timedOut) signalProcessTree(child, 'SIGKILL', detached);
      finish(resolve, { code: code ?? (signal ? 1 : 0), timedOut, childPid });
    });
  });
}

/** 纯函数：POSIX 同源重入禁止独立 --max-hold-seconds（只杀直接子进程会留孙进程在共享根锁内）。 */
export function assertHoldLimitAllowed({ reentrant, maxHoldMs, platform = process.platform }) {
  if (reentrant && platform !== 'win32' && Number(maxHoldMs) > 0) {
    throw new GateLockUsageError(
      'GATE_LOCK_REENTRANT_HOLD_LIMIT',
      'POSIX 同源重入 run 不支持独立 --max-hold-seconds：请在最外层 gate-lock run 统一设置持锁上限（外层进程组超时会覆盖嵌套子进程），或去掉内层该参数',
    );
  }
}

function parseSecondsMs(raw, field) {
  if (typeof raw !== 'string' || raw === '' || raw !== raw.trim()
      || !/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(raw)) {
    throw new GateLockUsageError('GATE_LOCK_BAD_ARGS', `${field} 需要非负十进制秒数：${raw}`);
  }
  const value = Number(raw);
  const exactMs = value * 1000;
  if (!Number.isFinite(value) || (value > 0 && exactMs < 1) || exactMs > MAX_TIMER_MS) {
    throw new GateLockUsageError(
      'GATE_LOCK_BAD_ARGS',
      `${field} 秒数非零时最小 0.001 秒且定时器上限 ${MAX_TIMER_MS}ms：${raw}`,
    );
  }
  return Math.round(exactMs);
}

function parseRunCliArgs(rest) {
  const dash = rest.indexOf('--');
  if (dash === -1 || rest.length === dash + 1) {
    throw new GateLockUsageError('GATE_LOCK_BAD_ARGS',
      '用法：gate-lock.mjs run [--wait <秒>] [--max-hold-seconds <秒>] -- <command...>');
  }
  let waitMs = 0;
  let maxHoldMs = 0;
  const seen = new Set();
  const flags = rest.slice(0, dash);
  for (let index = 0; index < flags.length; index += 1) {
    const item = flags[index];
    const equals = item.indexOf('=');
    const name = equals >= 0 ? item.slice(0, equals) : item;
    if (name !== '--wait' && name !== '--max-hold-seconds') {
      throw new GateLockUsageError('GATE_LOCK_BAD_ARGS',
        `run 在 -- 之前不接受未知参数：${item}（可用：--wait <秒> --max-hold-seconds <秒>）`);
    }
    if (seen.has(name)) {
      throw new GateLockUsageError('GATE_LOCK_BAD_ARGS', `run 参数重复：${name}`);
    }
    seen.add(name);
    const value = equals >= 0 ? item.slice(equals + 1) : flags[++index];
    if (name === '--wait') waitMs = parseSecondsMs(value, '--wait');
    else maxHoldMs = parseSecondsMs(value, '--max-hold-seconds');
  }
  return { childCmd: rest.slice(dash + 1), waitMs, maxHoldMs };
}

function parseHistoryLimit(args) {
  let raw = '50';
  let seen = false;
  for (let index = 0; index < args.length; index += 1) {
    const item = args[index];
    if (item === '--limit') {
      if (seen) throw new GateLockUsageError('GATE_LOCK_BAD_ARGS', 'history 参数重复：--limit');
      seen = true;
      raw = args[++index];
    } else if (item.startsWith('--limit=')) {
      if (seen) throw new GateLockUsageError('GATE_LOCK_BAD_ARGS', 'history 参数重复：--limit');
      seen = true;
      raw = item.slice('--limit='.length);
    } else {
      throw new GateLockUsageError('GATE_LOCK_BAD_ARGS', `history 未知参数：${item}（可用：--limit N）`);
    }
  }
  if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw)) {
    throw new GateLockUsageError('GATE_LOCK_BAD_ARGS', `--limit 必须是十进制正整数：${raw}`);
  }
  const limit = Number(raw);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
    throw new GateLockUsageError('GATE_LOCK_BAD_ARGS', `--limit 必须是 1..1000 的整数：${raw}`);
  }
  return limit;
}

async function readHistoryFile(file) {
  let text;
  try {
    text = await nodeFs.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw new GateLockUnavailableError(file, 'history-unreadable', error);
  }
  const events = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') events.push(parsed);
    } catch { /* 跳过半写尾行，不影响其余审计记录 */ }
  }
  return events;
}

function assertCliLockContext() {
  if ((process.env[LOCK_PATH_ENV] ?? '').trim() !== '') return;
  const result = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: process.cwd(), encoding: 'utf8', windowsHide: true,
  });
  if (result.status !== 0 || result.stdout.trim() !== 'true') {
    throw new GateLockUsageError('GATE_LOCK_CONTEXT_REQUIRED',
      '仓外执行 release/status/history 必须显式设置 TEAMWORK_GATE_LOCK_PATH，避免解析到另一把锁');
  }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'run') {
    const { childCmd, waitMs, maxHoldMs } = parseRunCliArgs(rest);
    const handle = await acquireGateLockWithWait(childCmd.join(' ').slice(0, 80), {
      waitMs,
      validateReentrant: () => assertHoldLimitAllowed({ reentrant: true, maxHoldMs }),
    });
    try {
      assertHoldLimitAllowed({ reentrant: Boolean(handle.reentrant), maxHoldMs });
      const env = {
        ...process.env,
        [LOCK_PATH_ENV]: handle.path,
        [LOCK_TOKEN_ENV]: handle.token,
        [LOCK_OWNER_ENV]: handle.owner,
      };
      const outcome = await spawnChild(childCmd[0], childCmd.slice(1), env, {
        maxHoldMs,
        // 同源重入不另建进程组，使外层持锁超时的 -pid 组信号能覆盖嵌套 run 的子进程。
        detached: !handle.reentrant,
      });
      if (outcome.timedOut) {
        await appendGateHistory(handle.path, {
          event: 'hold_timeout', owner: handle.owner, pid: process.pid,
          child_pid: outcome.childPid, max_hold_ms: maxHoldMs,
        });
        throw new GateLockHoldTimeoutError(maxHoldMs, outcome.childPid, handle.owned);
      }
      return outcome.code;
    } finally {
      if (handle.owned) await releaseGateLock(handle);
    }
  }
  if (cmd === 'acquire') {
    const owner = rest.join(' ') || 'unknown';
    const handle = await acquireGateLock(owner, { allowRemoteRelease: true });
    if (handle.reentrant) {
      throw new GateLockUsageError('GATE_LOCK_REENTRANT_ACQUIRE',
        '当前已是同源重入，不会创建独立常驻持有者；请由根持有者释放，或继续使用 run --');
    }
    console.log(JSON.stringify({
      path: handle.path, token: handle.token, owner: handle.owner, reentrant: handle.reentrant,
    }));
    await new Promise((resolve) => {
      let releasePromise = null;
      const finish = () => {
        if (!releasePromise) {
          releasePromise = releaseGateLock(handle).catch((error) => {
            console.error(`[gate-lock] 持锁者释放失败：${error.message ?? error}`);
            process.exitCode = 1;
          }).finally(resolve);
        }
        return releasePromise;
      };
      handle.channel?.setReleaseHandler(finish);
      process.once('SIGINT', finish);
      process.once('SIGTERM', finish);
    });
    return 0;
  }
  if (cmd === 'release') {
    assertCliLockContext();
    const tokenArg = rest.find((arg) => arg.startsWith('--token='));
    const token = tokenArg ? tokenArg.slice('--token='.length) : '';
    const lockPath = await canonicalizeLockPath(resolveLockPath(), nodeFs, { createParent: false });
    const result = await releaseRemoteGateLock(lockPath, token, { createParent: false });
    console.log(JSON.stringify({ path: lockPath, ...result }));
    return result.released ? 0 : 1;
  }
  if (cmd === 'status') {
    assertCliLockContext();
    // 只读命令：不创建锁父目录（身份语义与获取路径一致，见 canonicalizeLockPath）
    const lockPath = await canonicalizeLockPath(resolveLockPath(), nodeFs, { createParent: false });
    const record = await readLockRecord(lockPath);
    const safeRecord = record ? {
      ...publicRecord(record),
      channel: typeof record.channel === 'string' ? record.channel : null,
      remoteRelease: record.remoteRelease === true,
      token: typeof record.token === 'string' && record.token !== '' ? '[redacted]' : null,
    } : null;
    console.log(JSON.stringify({ path: lockPath, scriptSha: GATE_SCRIPT_SHA, record: safeRecord }, null, 2));
    return 0;
  }
  if (cmd === 'history') {
    assertCliLockContext();
    const limit = parseHistoryLimit(rest);
    const lockPath = await canonicalizeLockPath(resolveLockPath(), nodeFs, { createParent: false });
    const file = historyPathFor(lockPath);
    const events = [...(await readHistoryFile(`${file}.1`)), ...(await readHistoryFile(file))].slice(-limit);
    console.log(JSON.stringify({ path: file, count: events.length, scriptSha: GATE_SCRIPT_SHA, events }, null, 2));
    return 0;
  }
  throw new GateLockUsageError('GATE_LOCK_BAD_ARGS',
    `未知子命令：${cmd}（run [--wait <秒>] [--max-hold-seconds <秒>] -- <command...> | acquire <owner> | release --token=<t> | status | history [--limit N]）`);
}

if (isMainModule(import.meta.url)) {
  main().then(
    (code) => { process.exitCode = code ?? 0; },
    (err) => {
      const code = err instanceof GateLockError ? err.code : 'GATE_LOCK_FAILED';
      const message = String(err.message ?? err).replace(/^\[gate-lock\]\s*/, '');
      console.error(message.startsWith(`${code}：`)
        ? `[gate-lock] ${message}`
        : `[gate-lock] ${code}：${message}`);
      process.exit(1);
    },
  );
}
