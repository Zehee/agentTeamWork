import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  HANDOVER_TIMEOUT_MS, decideHandoverStart, decideWaitRuntime, ensureNextHint, ensureReport,
  formatMailboxEvent, readHandoverState, scanMailboxOnce, writeHandoverFailed, writeHandoverMarker,
} from '../mailbox-watch.mjs';
import { collectChains } from '../chain-status.mjs';
import {
  canonicalMailboxScopeRoot, historicalAcknowledgement, readDeliveryState, readNotificationAfter,
  taskSchedulingSummary, writeAcknowledgement,
} from '../lib/mailbox-snapshot.mjs';
import * as wakeW from '../lib/wake.mjs';
import * as cfgW from '../lib/teamwork-config.mjs';
import * as snapW from '../lib/mailbox-snapshot.mjs';
import * as watchW from '../mailbox-watch.mjs';

import * as wakeA from '../lib/wake.mjs';
import * as cfgA from '../lib/teamwork-config.mjs';
import * as snapA from '../lib/mailbox-snapshot.mjs';
import * as watchA from '../mailbox-watch.mjs';
import * as csA from '../chain-status.mjs';
import * as sbS from '../lib/mailbox-snapshot.mjs';
import * as sbWake from '../lib/wake.mjs';
import * as sbWatch from '../mailbox-watch.mjs';
import * as sbChain from '../chain-status.mjs';
import * as sbCfg from '../lib/teamwork-config.mjs';
import * as sbInit from '../init.mjs';
import * as sbProto from '../lib/task-protocol.mjs';

const scriptsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const watchScript = path.join(scriptsDir, 'mailbox-watch.mjs');
const config = {
  agents: [
    { id: 'boss', role: 'coordinator' },
    { id: 'neko', role: 'executor' },
    { id: 'puma', role: 'executor' },
  ],
};

function temp(t, prefix = 'atw-review-fix-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }));
  return root;
}

function libraryFixture(t) {
  const root = temp(t);
  for (const kind of ['task', 'report']) fs.mkdirSync(path.join(root, kind, 'archive'), { recursive: true });
  const scan = (options = {}) => scanMailboxOnce({
    mode: 'task', agent: 'neko', mailboxRoot: root,
    stateDir: path.join(root, 'state'), config, ...options,
  });
  return { root, scan };
}

function cliFixture(t) {
  const root = temp(t, 'atw-review-cli-');
  spawnSync('git', ['init', '-q', root]);
  fs.writeFileSync(path.join(root, 'teamwork.config.json'), JSON.stringify({
    agents: [
      { id: 'boss', role: 'coordinator', host: os.hostname() },
      { id: 'neko', role: 'executor' },
      { id: 'puma', role: 'executor' },
    ],
  }));
  fs.mkdirSync(path.join(root, 'agentTeamWork', 'task', 'archive'), { recursive: true });
  fs.mkdirSync(path.join(root, 'agentTeamWork', 'report', 'archive'), { recursive: true });
  const run = (args) => spawnSync(process.execPath, [watchScript, ...args, '--agent', 'neko', '--interval-ms', '100'], {
    cwd: root,
    env: { ...process.env, TEAMWORK_WATCH_NO_REARM: '0' },
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { root, run };
}

test('v1 空闲迁移立即落盘，后续 v 更新保持 supersedes', async (t) => {
  const { root, scan } = libraryFixture(t);
  const name = 'task-demo-boss@neko.md';
  fs.writeFileSync(path.join(root, 'task', name), 'v0');
  const statePath = path.join(root, 'state', 'task-neko.json');
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({ version: 1, files: [name] }));
  assert.equal(await scan(), null);
  const migrated = await readDeliveryState(statePath);
  assert.equal(migrated.version, 2);
  assert.ok(migrated.scope);
  fs.renameSync(path.join(root, 'task', name), path.join(root, 'task', 'archive', name));
  fs.writeFileSync(path.join(root, 'task', 'task-demo-v1-boss@neko.md'), 'v1');
  const delivery = await scan();
  assert.equal(delivery.event.events[0].action, 'task_updated');
  assert.equal(delivery.event.events[0].previousVersion, 'R0v0');
});

test('提前 ack 不被删除，匹配的新 pending 在提交后消费', async (t) => {
  const { root, scan } = libraryFixture(t);
  fs.writeFileSync(path.join(root, 'task', 'task-demo-boss@neko.md'), 'v0');
  let delivery = await scan({ now: 1000, ackRetryMs: 50 });
  const first = delivery.event.notificationId;
  await delivery.confirm({ requireAck: true });
  fs.writeFileSync(path.join(root, 'task', 'task-two-boss@neko.md'), 'v1');
  delivery = await scan({ now: 1100, ackRetryMs: 50 });
  const second = delivery.event.notificationId;
  const statePath = path.join(root, 'state', 'task-neko.json');
  await writeAcknowledgement(statePath, second);
  const repeated = await scan({ now: 1150, ackRetryMs: 50 });
  assert.equal(repeated.event.notificationId, second);
  assert.ok(fs.existsSync(path.join(root, 'state', 'task-neko.acks', `${second}.json`)));
  await repeated.confirm({ requireAck: true });
  await scan({ now: 1200, ackRetryMs: 50 });
  const pending = await readDeliveryState(statePath);
  assert.equal(pending.pendingNotification, null);
  assert.notEqual(first, second);
});

test('多个异常和角色违规均完整进入事件列表', async (t) => {
  const { root, scan } = libraryFixture(t);
  fs.writeFileSync(path.join(root, 'task', 'task-one-Bad Name@neko.md'), '#');
  fs.writeFileSync(path.join(root, 'task', 'task-two-Bad Name@neko.md'), '#');
  fs.writeFileSync(path.join(root, 'task', 'task-rogue-puma@neko.md'), '#');
  const delivery = await scan();
  const problems = delivery.event.events.filter((event) => event.action === 'mailbox_problem');
  assert.equal(problems.length, 3);
  assert.ok(problems.some((event) => event.problem.code === 'WATCH_ROLE_INVALID'));
  assert.equal(delivery.event.currentAssignments.length, 0);
});

test('同版本换文件产生异常事件', async (t) => {
  const { root } = libraryFixture(t);
  const scan = (options = {}) => scanMailboxOnce({
    mode: 'report', agent: 'boss', mailboxRoot: root,
    stateDir: path.join(root, 'state-report'), config, ...options,
  });
  const old = path.join(root, 'report', 'report-demo-neko@boss.md');
  fs.writeFileSync(old, 'v0');
  let delivery = await scan();
  await delivery.confirm();
  fs.renameSync(old, path.join(root, 'report', 'archive', 'report-demo-neko@boss.md'));
  fs.writeFileSync(path.join(root, 'report', 'report-demo-puma@boss.md'), 'v0');
  delivery = await scan();
  assert.equal(delivery.event.events[0].action, 'same_version_file_changed');
});

test('pending 重投文本计数与事件一致', async (t) => {
  const { root, scan } = libraryFixture(t);
  fs.writeFileSync(path.join(root, 'task', 'task-demo-boss@neko.md'), '#');
  let delivery = await scan({ now: 1000, ackRetryMs: 50 });
  await delivery.confirm({ requireAck: true });
  delivery = await scan({ now: 1100, ackRetryMs: 50 });
  const output = formatMailboxEvent(delivery.event);
  assert.match(output, /new_task=1/);
  assert.match(output, /retry=true/);
});

test('notice 允许缺号但拒绝动态序号倒退，文本输出携带完整字段', async (t) => {
  const { root, scan } = libraryFixture(t);
  fs.writeFileSync(path.join(root, 'task', 'task-demo-boss@neko.md'), '# Demo');
  let delivery = await scan();
  await delivery.confirm();
  fs.writeFileSync(path.join(root, 'task', 'task-demo-boss@neko-notice2.md'), 'pause pytest');
  delivery = await scan();
  assert.equal(delivery.event.events[0].action, 'notice_added');
  assert.equal(delivery.event.events[0].sequence, 2);
  const output = formatMailboxEvent(delivery.event);
  assert.match(output, /notices=1/);
  assert.match(output, /notice_file=.*-notice2\.md/);
  assert.match(output, /notice_sequence=2/);
  assert.equal(output.includes('notice_hash='), false, '紧凑事件文本不再打印 64 位 notice_hash');
  assert.match(output, /notice_excerpt=.*pause pytest/);
  await delivery.confirm();

  fs.writeFileSync(path.join(root, 'task', 'task-demo-boss@neko-notice.md'), 'late');
  delivery = await scan();
  assert.ok(delivery.event.events.every((event) => event.action !== 'notice_added'));
  assert.ok(delivery.event.problems.some((problem) => problem.code === 'WATCH_NOTICE_SEQUENCE_REGRESSED'));
  fs.writeFileSync(path.join(root, 'task', 'task-demo-v0-boss@neko-notice.md'), 'malformed');
  delivery = await scan();
  assert.ok(delivery.event.problems.some((problem) => problem.code === 'WATCH_UNPARSED_FILE'));
});

test('CLI ack 拒绝未知 ID 并幂等重复确认', async (t) => {
  const { root, run } = cliFixture(t);
  fs.writeFileSync(path.join(root, 'agentTeamWork', 'task', 'task-demo-boss@neko.md'), '#');
  const first = run(['run', '--json', '--no-auto-rearm']);
  const event = JSON.parse(first.stdout);
  const wrong = run(['ack', '--notification', 'nf-00000000000000000000']);
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /WATCH_ACK_MISMATCH/);
  assert.equal(run(['ack', '--notification', event.notificationId]).status, 0);
  const pendingRepeat = run(['ack', '--notification', event.notificationId]);
  assert.equal(pendingRepeat.status, 0);
  assert.equal(JSON.parse(pendingRepeat.stdout).status, 'already_acknowledged');
  await scanMailboxOnce({
    mode: 'task', agent: 'neko', mailboxRoot: path.join(root, 'agentTeamWork'),
    stateDir: path.join(root, 'scripts', '.run', 'mailbox-watch'), config,
  });
  const repeated = run(['ack', '--notification', event.notificationId]);
  assert.equal(repeated.status, 0);
  assert.equal(JSON.parse(repeated.stdout).status, 'already_acknowledged');
});

test('CLI ack 被取代旧通知返回 superseded 且不确认后继', async (t) => {
  const { root, run } = cliFixture(t);
  const taskRoot = path.join(root, 'agentTeamWork', 'task');
  fs.writeFileSync(path.join(taskRoot, 'task-one-boss@neko.md'), '# One');
  const first = JSON.parse(run(['run', '--json', '--no-auto-rearm']).stdout);
  fs.writeFileSync(path.join(taskRoot, 'task-two-boss@neko.md'), '# Two');
  const second = JSON.parse(run(['run', '--json', '--no-auto-rearm']).stdout);
  assert.equal(second.previousPending, first.notificationId);

  const superseded = run(['ack', '--notification', first.notificationId]);
  assert.equal(superseded.status, 0, superseded.stderr);
  assert.deepEqual(JSON.parse(superseded.stdout), {
    status: 'superseded', notificationId: first.notificationId, supersededBy: second.notificationId,
    nextAfterSequence: first.sequence,
  });
  const state = await readDeliveryState(path.join(root, 'scripts', '.run', 'mailbox-watch', 'task-neko.json'));
  assert.equal(state.pendingNotification.id, second.notificationId);
  assert.equal(run(['ack', '--notification', second.notificationId]).status, 0);
});

test('自动继任的第二条通知通过 wait 真实输出，stop 后释放实例', { timeout: 30_000 }, async (t) => {
  const { root, run } = cliFixture(t);
  fs.writeFileSync(path.join(root, 'agentTeamWork', 'task', 'task-first-boss@neko.md'), '# First');
  const first = run(['run', '--json', '--auto-rearm']);
  const firstEvent = JSON.parse(first.stdout);
  assert.equal(run(['ack', '--notification', firstEvent.notificationId]).status, 0);
  const child = spawn(process.execPath, [
    watchScript, 'wait', '--json', '--after-sequence', String(firstEvent.sequence),
    '--agent', 'neko', '--interval-ms', '100',
  ], { cwd: root, env: { ...process.env, TEAMWORK_WATCH_NO_REARM: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  t.after(() => { try { child.kill(); } catch { /* 已退出 */ } });
  await new Promise((resolve) => setTimeout(resolve, 300));
  fs.writeFileSync(path.join(root, 'agentTeamWork', 'task', 'task-second-boss@neko.md'), '# Second');
  const exit = await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 12_000)),
  ]);
  assert.notEqual(exit, 'timeout', stderr);
  const secondEvent = JSON.parse(stdout);
  assert.ok(secondEvent.events.some((event) => event.chain === 'second'));
  assert.ok(secondEvent.sequence > firstEvent.sequence);
  assert.equal(run(['ack', '--notification', secondEvent.notificationId]).status, 0);
  run(['stop']);
  let stopped = false;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (!JSON.parse(run(['status']).stdout).running) {
      stopped = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(stopped, true);
  t.after(() => {
    if (child.exitCode === null) child.kill();
    run(['stop']);
  });
});

test('ensure --no-auto-rearm 可启动且参数不冲突', async (t) => {
  const { run } = cliFixture(t);
  const result = run(['ensure', '--no-auto-rearm']);
  assert.equal(result.status, 0, result.stderr);
  run(['stop']);
  let stopped = false;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (!JSON.parse(run(['status']).stdout).running) {
      stopped = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(stopped, true);
});

test('status 对损坏状态返回统一错误码', async (t) => {
  const { root, run } = cliFixture(t);
  const state = path.join(root, 'scripts', '.run', 'mailbox-watch', 'task-neko.json');
  fs.mkdirSync(path.dirname(state), { recursive: true });
  fs.writeFileSync(state, '{bad');
  const result = run(['status']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /WATCH_STATE_CORRUPT/);
});


test('瞬时信箱缺失不会删除 ack，恢复后正常清除 pending', async (t) => {
  const { root, scan } = libraryFixture(t);
  fs.writeFileSync(path.join(root, 'task', 'task-demo-boss@neko.md'), '#');
  const delivery = await scan({ now: 1000, ackRetryMs: 50 });
  const id = delivery.event.notificationId;
  await delivery.confirm({ requireAck: true });
  const statePath = path.join(root, 'state', 'task-neko.json');
  await writeAcknowledgement(statePath, id);
  fs.renameSync(path.join(root, 'task'), path.join(root, 'task-offline'));
  await assert.rejects(
    () => scan({ now: 1050, ackRetryMs: 50 }),
    (error) => error.code === 'WATCH_MAILBOX_UNREADABLE',
  );
  assert.ok(fs.existsSync(path.join(root, 'state', 'task-neko.acks', `${id}.json`)));
  fs.renameSync(path.join(root, 'task-offline'), path.join(root, 'task'));
  assert.equal(await scan({ now: 1100, ackRetryMs: 50 }), null);
  const state = await readDeliveryState(statePath);
  assert.equal(state.pendingNotification, null);
});


test('扫描期间条目被移动会重建快照而不是误报目录不可读', async (t) => {
  const { root, scan } = libraryFixture(t);
  for (let index = 0; index < 500; index += 1) {
    fs.writeFileSync(path.join(root, 'task', `task-demo-${index}-boss@neko.md`), '#');
  }
  setTimeout(() => {
    fs.rmSync(path.join(root, 'task', 'task-demo-250-boss@neko.md'), { force: true });
  }, 3);
  const delivery = await scan();
  assert.ok(delivery);
  assert.equal(delivery.event.currentAssignments.length, 499);
});


test('ensure 不把历史 outbox 当作本次 delivered', async (t) => {
  const { root, run } = cliFixture(t);
  fs.writeFileSync(path.join(root, 'agentTeamWork', 'task', 'task-demo-boss@neko.md'), '#');
  const first = run(['run', '--json', '--no-auto-rearm']);
  assert.equal(JSON.parse(first.stdout).sequence, 1);
  const ensured = run(['ensure', '--no-auto-rearm']);
  assert.equal(ensured.status, 0, ensured.stderr);
  assert.equal(JSON.parse(ensured.stdout).status, 'started');
  run(['stop']);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (!JSON.parse(run(['status']).stdout).running) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
});

test('状态删除重建后 sequence 继续递增', async (t) => {
  const { root, scan } = libraryFixture(t);
  fs.writeFileSync(path.join(root, 'task', 'task-first-boss@neko.md'), '#');
  let delivery = await scan();
  assert.equal(delivery.event.sequence, 1);
  await delivery.confirm({ requireAck: true });
  const statePath = path.join(root, 'state', 'task-neko.json');
  fs.rmSync(statePath);
  fs.writeFileSync(path.join(root, 'task', 'task-second-boss@neko.md'), '#');
  delivery = await scan();
  assert.equal(delivery.event.sequence, 2);
  await delivery.confirm({ requireAck: true });
  const { readNotificationAfter } = await import('../lib/mailbox-snapshot.mjs');
  const next = await readNotificationAfter(statePath, 1);
  assert.equal(next.event.sequence, 2);
});

test('重投保留 notificationId 但分配新 sequence 唤醒 wait', async (t) => {
  const { root, scan } = libraryFixture(t);
  fs.writeFileSync(path.join(root, 'task', 'task-demo-boss@neko.md'), '#');
  let delivery = await scan({ now: 1000, ackRetryMs: 50 });
  const id = delivery.event.notificationId;
  await delivery.confirm({ requireAck: true });
  delivery = await scan({ now: 1100, ackRetryMs: 50 });
  assert.equal(delivery.event.notificationId, id);
  assert.equal(delivery.event.sequence, 2);
  await delivery.confirm({ requireAck: true });
  const { readNotificationAfter } = await import('../lib/mailbox-snapshot.mjs');
  const next = await readNotificationAfter(path.join(root, 'state', 'task-neko.json'), 1);
  assert.equal(next.event.isRetry, true);
});

test('wait 对损坏状态和 after-sequence 缺值立即失败', async (t) => {
  const { root, run } = cliFixture(t);
  const state = path.join(root, 'scripts', '.run', 'mailbox-watch', 'task-neko.json');
  fs.mkdirSync(path.dirname(state), { recursive: true });
  fs.writeFileSync(state, '{bad');
  const corrupt = run(['wait', '--after-sequence', '0']);
  assert.notEqual(corrupt.status, 0);
  assert.match(corrupt.stderr, /WATCH_STATE_CORRUPT/);
  fs.rmSync(state);
  const missing = run(['wait', '--after-sequence']);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /WATCH_BAD_ARGS/);
});

test('outbox 暂存失败不会推进状态', async (t) => {
  const { root, scan } = libraryFixture(t);
  fs.writeFileSync(path.join(root, 'task', 'task-demo-boss@neko.md'), '#');
  const delivery = await scan();
  const statePath = path.join(root, 'state', 'task-neko.json');
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(path.join(root, 'state', 'task-neko.notifications'), 'blocked');
  await assert.rejects(
    () => delivery.confirm({ requireAck: true }),
    (error) => error.code === 'WATCH_NOTIFICATION_WRITE_FAILED',
  );
  assert.equal(fs.existsSync(statePath), false);
});


test('wait 在 worker 状态损坏退出后显式失败而不悬挂', { timeout: 15_000 }, async (t) => {
  const { root, run } = cliFixture(t);
  assert.equal(run(['ensure']).status, 0);
  const child = spawn(process.execPath, [watchScript, 'wait', '--json', '--agent', 'neko', '--interval-ms', '100'], {
    cwd: root, env: { ...process.env, TEAMWORK_WATCH_NO_REARM: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  t.after(() => { try { child.kill(); } catch { /* 已退出 */ } });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const state = path.join(root, 'scripts', '.run', 'mailbox-watch', 'task-neko.json');
  fs.writeFileSync(state, '{broken');
  const exit = await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 8000)),
  ]);
  assert.notEqual(exit, 'timeout');
  assert.notEqual(exit, 0);
  assert.match(stderr, /WATCH_STATE_CORRUPT/);
  run(['stop']);
});


test('outbox commit 失败会回滚已提交状态', async (t) => {
  const { root, scan } = libraryFixture(t);
  fs.writeFileSync(path.join(root, 'task', 'task-demo-boss@neko.md'), '#');
  const delivery = await scan();
  const statePath = path.join(root, 'state', 'task-neko.json');
  const directory = path.join(root, 'state', 'task-neko.notifications');
  fs.mkdirSync(directory, { recursive: true });
  const target = path.join(
    directory,
    `${String(delivery.event.sequence).padStart(20, '0')}-${delivery.event.notificationId}.json`,
  );
  fs.mkdirSync(target);
  await assert.rejects(
    () => delivery.confirm({ requireAck: true }),
    (error) => error.code === 'WATCH_NOTIFICATION_WRITE_FAILED',
  );
  assert.equal(fs.existsSync(statePath), false);
});


async function stopAndWait(run) {
  run(['stop']);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    let running = true;
    try { running = JSON.parse(run(['status']).stdout).running; } catch { running = false; }
    if (!running) return;
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
}

test('取代旧 pending 时清理旧 id 的 outbox 文件，只保留当前 pending', async (t) => {
  const { root, scan } = libraryFixture(t);
  const statePath = path.join(root, 'state', 'task-neko.json');
  fs.writeFileSync(path.join(root, 'task', 'task-t1-boss@neko.md'), 't1');
  let delivery = await scan({ now: 1000, ackRetryMs: 50 });
  await delivery.confirm({ requireAck: true });
  const firstId = delivery.event.notificationId;
  for (const now of [1100, 1160, 1220]) {
    delivery = await scan({ now, ackRetryMs: 50 });
    assert.equal(delivery.event.notificationId, firstId, '重投保留 notificationId');
    await delivery.confirm({ requireAck: true });
  }
  fs.writeFileSync(path.join(root, 'task', 'task-t2-boss@neko.md'), 't2');
  delivery = await scan({ now: 1300, ackRetryMs: 50 });
  await delivery.confirm({ requireAck: true });
  const secondId = delivery.event.notificationId;
  assert.notEqual(secondId, firstId, '合并新事件必须分配新 id');

  const state = await readDeliveryState(statePath);
  assert.equal(state.pendingNotification.id, secondId);
  const directory = path.join(root, 'state', 'task-neko.notifications');
  const files = fs.readdirSync(directory).filter((name) => name.endsWith('.json')).sort();
  assert.deepEqual(files, [`${String(delivery.event.sequence).padStart(20, '0')}-${secondId}.json`]);

  const { readNotificationAfter } = await import('../lib/mailbox-snapshot.mjs');
  const next = await readNotificationAfter(statePath, 0);
  assert.equal(next.event.notificationId, secondId, 'wait 口径拿到的必须是当前 pending');
  assert.equal(next.event.ackRequired, true);
});

test('ack 消费后清理该通知的 outbox 文件，仅保留序号兜底文件', async (t) => {
  const { root, scan } = libraryFixture(t);
  const statePath = path.join(root, 'state', 'task-neko.json');
  fs.writeFileSync(path.join(root, 'task', 'task-demo-boss@neko.md'), 'v0');
  const delivery = await scan({ now: 1000, ackRetryMs: 50 });
  const id = delivery.event.notificationId;
  await delivery.confirm({ requireAck: true });
  await writeAcknowledgement(statePath, id);
  await scan({ now: 1100, ackRetryMs: 50 });

  const state = await readDeliveryState(statePath);
  assert.equal(state.pendingNotification, null);
  const directory = path.join(root, 'state', 'task-neko.notifications');
  const files = fs.existsSync(directory)
    ? fs.readdirSync(directory).filter((name) => name.endsWith('.json')).sort()
    : [];
  assert.ok(files.length <= 1, `outbox 只保留序号兜底文件，实际：${files}`);
  const { readNotificationAfter } = await import('../lib/mailbox-snapshot.mjs');
  const leftover = await readNotificationAfter(statePath, 0);
  if (leftover) {
    assert.equal(leftover.event.notificationId, id);
    assert.equal(leftover.event.ackRequired, true, '兜底文件仍标记需要 ack，wait 会跳过它');
  }
});

test('ack 消费与新事件同轮保留 already_acknowledged 历史', async (t) => {
  const { root, scan } = libraryFixture(t);
  fs.writeFileSync(path.join(root, 'task', 'task-one-boss@neko.md'), 'one');
  let delivery = await scan();
  const firstId = delivery.event.notificationId;
  await delivery.confirm({ requireAck: true });
  const statePath = path.join(root, 'state', 'task-neko.json');
  await writeAcknowledgement(statePath, firstId);

  fs.writeFileSync(path.join(root, 'task', 'task-two-boss@neko.md'), 'two');
  delivery = await scan();
  await delivery.confirm({ requireAck: true });
  const state = await readDeliveryState(statePath);
  assert.ok(state.acknowledgedNotifications.includes(firstId));
  assert.ok(!state.notificationHistory.some((entry) => entry.notificationId === firstId));
});

test('状态删除后 sequence 由 outbox 保留的最大序号文件接续', async (t) => {
  const { root, scan } = libraryFixture(t);
  const statePath = path.join(root, 'state', 'task-neko.json');
  fs.writeFileSync(path.join(root, 'task', 'task-first-boss@neko.md'), '#');
  let delivery = await scan();
  assert.equal(delivery.event.sequence, 1);
  await delivery.confirm({ requireAck: true });
  await writeAcknowledgement(statePath, delivery.event.notificationId);
  await scan(); // 消费 ack：outbox 只剩序号兜底文件

  fs.rmSync(statePath, { force: true });
  fs.writeFileSync(path.join(root, 'task', 'task-second-boss@neko.md'), '#');
  delivery = await scan();
  assert.equal(delivery.event.sequence, 2, '序号必须由 outbox 兜底文件接续');
});

test('状态与 outbox 同时清空视为重置：序号从 1 重新开始', async (t) => {
  const { root, scan } = libraryFixture(t);
  const statePath = path.join(root, 'state', 'task-neko.json');
  fs.writeFileSync(path.join(root, 'task', 'task-first-boss@neko.md'), '#');
  let delivery = await scan();
  await delivery.confirm({ requireAck: true });
  fs.rmSync(statePath, { force: true });
  fs.rmSync(path.join(root, 'state', 'task-neko.notifications'), { recursive: true, force: true });
  fs.writeFileSync(path.join(root, 'task', 'task-second-boss@neko.md'), '#');
  delivery = await scan();
  assert.equal(delivery.event.sequence, 1, '不保留任何隐式兜底文件：整体清空即重置');
});

test('wait 跳过已被取代的旧 outbox 通知，只交付当前 pending', async (t) => {
  const { root, run } = cliFixture(t);
  fs.writeFileSync(path.join(root, 'agentTeamWork', 'task', 'task-demo-boss@neko.md'), '#');
  const first = run(['run', '--json', '--no-auto-rearm']);
  assert.equal(first.status, 0, first.stderr);
  const statePath = path.join(root, 'scripts', '.run', 'mailbox-watch', 'task-neko.json');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const staleId = state.pendingNotification.id;
  const currentId = 'nf-a1b2c3d4e5f60718293a';
  state.sequence = 2;
  state.pendingNotification = { ...state.pendingNotification, id: currentId, sequence: 2 };
  fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');

  const directory = path.join(root, 'scripts', '.run', 'mailbox-watch', 'task-neko.notifications');
  const staleFile = path.join(directory, `${String(1).padStart(20, '0')}-${staleId}.json`);
  const currentFile = path.join(directory, `${String(2).padStart(20, '0')}-${currentId}.json`);
  const stale = JSON.parse(fs.readFileSync(staleFile, 'utf8'));
  delete stale.ackRequired; // 模拟 v0.2.0 遗留文件：按需要 ack 处理
  fs.writeFileSync(staleFile, `${JSON.stringify(stale, null, 2)}\n`, 'utf8');
  fs.writeFileSync(currentFile, `${JSON.stringify({
    ...stale, notificationId: currentId, sequence: 2, ackRequired: true,
  }, null, 2)}\n`, 'utf8');

  const waited = run(['wait', '--after-sequence', '0', '--json', '--no-auto-rearm']);
  assert.equal(waited.status, 0, waited.stdout + waited.stderr);
  assert.equal(JSON.parse(waited.stdout).notificationId, currentId, '不得交付已被取代的旧 id');
  await stopAndWait(run);
});

test('wait 仍交付无需 ack 的通知（ackRequired=false）', async (t) => {
  const { root, run } = cliFixture(t);
  fs.writeFileSync(path.join(root, 'agentTeamWork', 'task', 'task-demo-boss@neko.md'), '#');
  assert.equal(run(['run', '--json', '--no-auto-rearm']).status, 0);
  const statePath = path.join(root, 'scripts', '.run', 'mailbox-watch', 'task-neko.json');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const id = state.pendingNotification.id;
  state.pendingNotification = null;
  fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  const directory = path.join(root, 'scripts', '.run', 'mailbox-watch', 'task-neko.notifications');
  const file = path.join(directory, `${String(1).padStart(20, '0')}-${id}.json`);
  const event = JSON.parse(fs.readFileSync(file, 'utf8'));
  event.ackRequired = false;
  fs.writeFileSync(file, `${JSON.stringify(event, null, 2)}\n`, 'utf8');

  const waited = run(['wait', '--after-sequence', '0', '--json', '--no-auto-rearm']);
  assert.equal(waited.status, 0, waited.stdout + waited.stderr);
  assert.equal(JSON.parse(waited.stdout).notificationId, id);
  await stopAndWait(run);
});


test('v0.2.0 遗留 outbox（无 ackRequired 字段）：旧 id 被跳过，交付当前 pending', async (t) => {
  const { root, run } = cliFixture(t);
  fs.writeFileSync(path.join(root, 'agentTeamWork', 'task', 'task-demo-boss@neko.md'), '#');
  assert.equal(run(['run', '--json', '--no-auto-rearm']).status, 0);
  const statePath = path.join(root, 'scripts', '.run', 'mailbox-watch', 'task-neko.json');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const staleId = state.pendingNotification.id;
  const currentId = 'nf-b1c2d3e4f5a60718293b';
  state.sequence = 5;
  state.pendingNotification = { ...state.pendingNotification, id: currentId, sequence: 5 };
  fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');

  const directory = path.join(root, 'scripts', '.run', 'mailbox-watch', 'task-neko.notifications');
  const staleFile = path.join(directory, `${String(1).padStart(20, '0')}-${staleId}.json`);
  const stale = JSON.parse(fs.readFileSync(staleFile, 'utf8'));
  delete stale.ackRequired;
  fs.writeFileSync(staleFile, `${JSON.stringify(stale, null, 2)}\n`, 'utf8');
  for (const sequence of [2, 3, 4]) {
    fs.writeFileSync(
      path.join(directory, `${String(sequence).padStart(20, '0')}-${staleId}.json`),
      `${JSON.stringify({ ...stale, sequence }, null, 2)}\n`, 'utf8',
    );
  }
  fs.writeFileSync(
    path.join(directory, `${String(5).padStart(20, '0')}-${currentId}.json`),
    `${JSON.stringify({ ...stale, notificationId: currentId, sequence: 5 }, null, 2)}\n`, 'utf8',
  );

  const waited = run(['wait', '--after-sequence', '0', '--json', '--no-auto-rearm']);
  assert.equal(waited.status, 0, waited.stdout + waited.stderr);
  const delivered = JSON.parse(waited.stdout);
  assert.equal(delivered.notificationId, currentId, '无 ackRequired 字段的旧 id 不得交付');
  assert.equal(delivered.sequence, 5);
  await stopAndWait(run);
});

test('ack 已写出而 worker 尚未消费时，wait 不重复交付同一 pending', { timeout: 20_000 }, async (t) => {
  const { root, run } = cliFixture(t);
  fs.writeFileSync(path.join(root, 'agentTeamWork', 'task', 'task-demo-boss@neko.md'), '#');
  const first = run(['run', '--json', '--no-auto-rearm']);
  assert.equal(first.status, 0, first.stderr);
  const event = JSON.parse(first.stdout);
  const acked = run(['ack', '--notification', event.notificationId]);
  assert.equal(acked.status, 0, acked.stderr);

  // 模拟清理失败或遗留：ack 之后 outbox 里又出现同 id 的重试副本
  const directory = path.join(root, 'scripts', '.run', 'mailbox-watch', 'task-neko.notifications');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, `${String(2).padStart(20, '0')}-${event.notificationId}.json`),
    `${JSON.stringify({ ...event, sequence: 2, isRetry: true }, null, 2)}\n`, 'utf8',
  );

  const child = spawn(process.execPath, [
    watchScript, 'wait', '--after-sequence', '1', '--json',
    '--agent', 'neko', '--interval-ms', '100', '--no-auto-rearm',
  ], { cwd: root, env: { ...process.env, TEAMWORK_WATCH_NO_REARM: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  await new Promise((resolve) => { setTimeout(resolve, 2500); });
  child.kill();
  assert.equal(stdout.includes(event.notificationId), false, '已 ack 的通知不得被再次交付');
  await stopAndWait(run);
});


test('扫描期对账清理升级遗留的旧 id 文件', async (t) => {
  const { root, scan } = libraryFixture(t);
  const statePath = path.join(root, 'state', 'task-neko.json');
  fs.writeFileSync(path.join(root, 'task', 'task-t1-boss@neko.md'), 't1');
  let delivery = await scan({ now: 1000, ackRetryMs: 50 });
  await delivery.confirm({ requireAck: true });
  fs.writeFileSync(path.join(root, 'task', 'task-t2-boss@neko.md'), 't2');
  delivery = await scan({ now: 1300, ackRetryMs: 50 });
  await delivery.confirm({ requireAck: true });
  const pendingId = (await readDeliveryState(statePath)).pendingNotification.id;

  const directory = path.join(root, 'state', 'task-neko.notifications');
  const legacyId = 'nf-0000000000000000dead';
  fs.writeFileSync(
    path.join(directory, `${String(1).padStart(20, '0')}-${legacyId}.json`),
    `${JSON.stringify({ notificationId: legacyId, sequence: 1 }, null, 2)}\n`, 'utf8',
  );
  await scan({ now: 1400, ackRetryMs: 50 }); // 扫描即对账，无需新投递

  const files = fs.readdirSync(directory).filter((name) => name.endsWith('.json'));
  assert.ok(files.length > 0);
  assert.ok(files.every((name) => name.includes(pendingId)), `对账后只应保留当前 pending：${files}`);
});

test('状态与 outbox 整体清空后，持旧游标的 wait 显式失败', async (t) => {
  const { root, run } = cliFixture(t);
  fs.writeFileSync(path.join(root, 'agentTeamWork', 'task', 'task-demo-boss@neko.md'), '#');
  assert.equal(run(['run', '--json', '--no-auto-rearm']).status, 0);
  const statePath = path.join(root, 'scripts', '.run', 'mailbox-watch', 'task-neko.json');
  const directory = path.join(root, 'scripts', '.run', 'mailbox-watch', 'task-neko.notifications');
  fs.rmSync(statePath, { force: true });
  fs.rmSync(directory, { recursive: true, force: true });

  const ahead = run(['wait', '--after-sequence', '7', '--json', '--no-auto-rearm']);
  assert.notEqual(ahead.status, 0, ahead.stdout + ahead.stderr);
  assert.match(ahead.stderr, /WATCH_AFTER_SEQUENCE_AHEAD/);
});

test('ack 文件损坏时 wait 显式报 WATCH_ACK_CORRUPT', async (t) => {
  const { root, run } = cliFixture(t);
  fs.writeFileSync(path.join(root, 'agentTeamWork', 'task', 'task-demo-boss@neko.md'), '#');
  const first = run(['run', '--json', '--no-auto-rearm']);
  assert.equal(first.status, 0, first.stderr);
  const event = JSON.parse(first.stdout);
  const ackDirectory = path.join(root, 'scripts', '.run', 'mailbox-watch', 'task-neko.acks');
  fs.mkdirSync(ackDirectory, { recursive: true });
  fs.writeFileSync(path.join(ackDirectory, `${event.notificationId}.json`), '{corrupt', 'utf8');

  // ack 遇到已存在的损坏 ack 文件也必须显式失败，不能报 already_acknowledged 成功
  const acked = run(['ack', '--notification', event.notificationId]);
  assert.notEqual(acked.status, 0, acked.stdout + acked.stderr);
  assert.match(acked.stderr, /WATCH_ACK_CORRUPT/);

  const waited = run(['wait', '--after-sequence', '0', '--json', '--no-auto-rearm']);
  assert.notEqual(waited.status, 0, waited.stdout + waited.stderr);
  assert.match(waited.stderr, /WATCH_ACK_CORRUPT/);
  await stopAndWait(run);
});

test('交接标记新鲜时 ensure 等满标记新鲜期才拉起候选（不另起第二条链）', { timeout: 40_000 }, async (t) => {
  const { root, run } = cliFixture(t);
  const stateDir = path.join(root, 'scripts', '.run', 'mailbox-watch');
  fs.mkdirSync(stateDir, { recursive: true });
  // 换代进行中：标记新鲜、无锁（继任者尚未落锁）。ensure 必须等满标记剩余新鲜期，
  // 不得因为「轮询上限」比「标记新鲜期」短而提前另起候选（v0.2.5 的 3s 轮询会在这里失败）
  fs.writeFileSync(path.join(stateDir, 'task-neko.handover'), `${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`, 'utf8');
  const startedAt = Date.now();
  const child = spawn(process.execPath, [watchScript, 'ensure', '--agent', 'neko', '--interval-ms', '100'], {
    cwd: root, env: { ...process.env, TEAMWORK_WATCH_NO_REARM: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', () => {});

  await new Promise((resolve) => { setTimeout(resolve, 4000); });
  assert.equal(child.exitCode, null, '标记仍在新鲜期内，ensure 不得提前拉起候选');

  const exit = await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 15_000)),
  ]);
  assert.notEqual(exit, 'timeout', 'ensure 应在标记过期后完成');
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed >= 4800, `ensure 应等满标记新鲜期（实测 ${elapsed}ms）`);
  const json = JSON.parse(stdout);
  assert.equal(json.spawned, true, '标记过期且仍无锁时应接管');
  assert.equal(json.status, 'started');
  await stopAndWait(run);
});

test('交接标记已过期时 ensure 不阻塞接管', { timeout: 40_000 }, async (t) => {
  const { root, run } = cliFixture(t);
  const stateDir = path.join(root, 'scripts', '.run', 'mailbox-watch');
  fs.mkdirSync(stateDir, { recursive: true });
  const marker = path.join(stateDir, 'task-neko.handover');
  fs.writeFileSync(marker, `${JSON.stringify({ pid: process.pid, at: Date.now() - 60_000 })}\n`, 'utf8');

  // 不断言耗时：候选 worker 冷启动在高负载下可达数秒，时长上界会把负载抖动误判成回归。
  // 这里守的是行为契约——过期标记不得阻塞接管，且继任者落锁后清除标记。
  const ensured = run(['ensure', '--no-auto-rearm']);
  assert.equal(ensured.status, 0, ensured.stderr);
  const json = JSON.parse(ensured.stdout);
  assert.equal(json.spawned, true, '过期标记不得阻塞接管');
  await new Promise((resolve) => { setTimeout(resolve, 300); });
  assert.equal(fs.existsSync(marker), false, '继任者落锁后应清除交接标记');
  await stopAndWait(run);
});

test('自动继任换代期间 ensure 全部成功返回：通知不丢不重、序号单调不减', { timeout: 120_000 }, async (t) => {
  const { root, run } = cliFixture(t);
  fs.writeFileSync(path.join(root, 'agentTeamWork', 'task', 'task-demo-boss@neko.md'), '#');
  assert.equal(run(['ensure', '--ack-retry-ms', '300']).status, 0);
  // 不 ack：pending 每 300ms 重投一次，触发 worker 事件退出与换代交接。
  // 契约（标记新鲜期内的等待）由上面两条确定性用例守住；这里只守端到端不变量——
  // 「不得另起候选」依赖继任者启动快于宽限窗口，属相位/负载敏感，不适合作为断言。
  // 每轮只调一次 ensure：pendingNotificationId 与 sequence 都从它的输出取，避免子进程数量放大耗时。
  const pendingIds = new Set();
  let lastSequence = 0;
  for (let round = 0; round < 8; round += 1) {
    await new Promise((resolve) => { setTimeout(resolve, 250); });
    const ensured = run(['ensure', '--ack-retry-ms', '300']);
    assert.equal(ensured.status, 0, `第 ${round} 轮 ensure 失败：${ensured.stderr}`);
    assert.equal(ensured.stderr.includes('WATCH_HANDOVER_TIMEOUT'), false,
      `第 ${round} 轮不应出现换代超时：${ensured.stderr}`);
    const result = JSON.parse(ensured.stdout);
    assert.ok(['started', 'already_running', 'delivered'].includes(result.status), `第 ${round} 轮状态异常：${result.status}`);
    if (result.pendingNotificationId) pendingIds.add(result.pendingNotificationId);
    assert.ok(result.sequence >= lastSequence, `序号必须单调不减：${result.sequence} < ${lastSequence}`);
    lastSequence = result.sequence;
  }
  assert.equal(pendingIds.size, 1, `同一条未 ack 的 pending 只应有一个 id（实际 ${[...pendingIds]}）`);
  await stopAndWait(run);
  assert.equal(
    fs.existsSync(path.join(root, 'scripts', '.run', 'mailbox-watch', 'task-neko.handover')),
    false,
    '真实换代结束后不得残留交接标记',
  );
});

test('宽限等待中途继任者落锁：ensure 不另起候选', { timeout: 40_000 }, async (t) => {
  const { root, run } = cliFixture(t);
  const stateDir = path.join(root, 'scripts', '.run', 'mailbox-watch');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'task-neko.handover'), `${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`, 'utf8');
  const keeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  t.after(() => { try { keeper.kill(); } catch { /* 已退出 */ } });

  const child = spawn(process.execPath, [watchScript, 'ensure', '--agent', 'neko', '--interval-ms', '100'], {
    cwd: root, env: { ...process.env, TEAMWORK_WATCH_NO_REARM: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', () => {});

  // 宽限期内继任者落锁：手写一份 pid 存活的合法锁记录（readWorkerLock 只校验形态与 pid 活性）。
  // 断言 spawned=false：只要 ensure 另起了候选，无论最终谁抢到锁，spawned 都会是 true。
  await new Promise((resolve) => { setTimeout(resolve, 1500); });
  const lockFile = path.join(stateDir, 'task-neko.lock');
  fs.writeFileSync(lockFile, JSON.stringify({
    pid: keeper.pid, startedAt: new Date().toISOString(), mode: 'task', agent: 'neko', token: 'test-successor',
  }));
  const exit = await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 15_000)),
  ]);
  assert.notEqual(exit, 'timeout', '继任者落锁后 ensure 应结束等待并返回');
  const json = JSON.parse(stdout);
  assert.equal(json.status, 'already_running');
  assert.equal(json.spawned, false, '宽限期内已有继任者落锁，ensure 不得另起候选');
  fs.rmSync(lockFile, { force: true });
  fs.rmSync(path.join(stateDir, 'task-neko.handover'), { force: true });
  await stopAndWait(run);
});

test('wait 在交接标记新鲜时同样等满宽限窗口才拉起 worker', { timeout: 40_000 }, async (t) => {
  const { root, run } = cliFixture(t);
  const stateDir = path.join(root, 'scripts', '.run', 'mailbox-watch');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'task-neko.handover'), `${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`, 'utf8');

  const child = spawn(process.execPath, [watchScript, 'wait', '--json', '--agent', 'neko', '--interval-ms', '100'], {
    cwd: root, env: { ...process.env, TEAMWORK_WATCH_NO_REARM: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});
  const presenceFile = path.join(stateDir, `task-neko.wait-presence.${child.pid}.json`);

  // wait 的 presence 在宽限等待与拉起 worker 之后才落：宽限期内不得出现
  await new Promise((resolve) => { setTimeout(resolve, 4000); });
  assert.equal(fs.existsSync(presenceFile), false, '宽限期内 wait 不得拉起 worker');
  let seen = false;
  for (let attempt = 0; attempt < 120 && !seen; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    seen = fs.existsSync(presenceFile);
  }
  assert.equal(seen, true, '宽限期后 wait 应拉起 worker 并落下 presence');

  assert.equal(run(['stop']).status, 0);
  const exit = await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 12_000)),
  ]);
  assert.notEqual(exit, 'timeout', 'stop 后 wait 应退出');
  await stopAndWait(run);
});

test('换代写入顺序守卫：先写交接标记、再拉继任者、最后释放锁', () => {
  const src = fs.readFileSync(watchScript, 'utf8');
  const marker = src.indexOf('await writeHandoverMarker(stateDir, mode, agent);');
  assert.ok(marker > 0, '未找到 writeHandoverMarker 调用');
  const spawnAt = src.indexOf('spawnWatcher(args);', marker);
  const releaseAt = src.indexOf('lock.release();', marker);
  assert.ok(spawnAt > marker, '应先写交接标记、再拉起继任者');
  assert.ok(releaseAt > spawnAt, '应最后释放锁（标记与继任者都就位后才放）');
});

test('ensure 在 stop 等待期间遇到稳定损坏的锁文件报 WATCH_LOCK_CORRUPT', async (t) => {
  const { root, run } = cliFixture(t);
  const stateDir = path.join(root, 'scripts', '.run', 'mailbox-watch');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'task-neko.stop'), `${new Date().toISOString()}\n`, 'utf8');
  fs.writeFileSync(path.join(stateDir, 'task-neko.lock'), '{half', 'utf8');

  const ensured = run(['ensure', '--no-auto-rearm']);
  assert.notEqual(ensured.status, 0, ensured.stdout + ensured.stderr);
  assert.match(ensured.stderr, /WATCH_LOCK_CORRUPT/);
});


test('stop 会清理交接标记，避免后续 ensure 白等宽限窗口', async (t) => {
  const { root, run } = cliFixture(t);
  const stateDir = path.join(root, 'scripts', '.run', 'mailbox-watch');
  fs.mkdirSync(stateDir, { recursive: true });
  const marker = path.join(stateDir, 'task-neko.handover');
  fs.writeFileSync(marker, `${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`, 'utf8');

  const stopped = run(['stop']);
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.equal(fs.existsSync(marker), false, 'stop 应清理交接标记');
});

test('交接标记路径异常不影响 worker 启动与持锁', async (t) => {
  const { root, run } = cliFixture(t);
  const stateDir = path.join(root, 'scripts', '.run', 'mailbox-watch');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(path.join(stateDir, 'task-neko.handover')); // 标记路径被建成目录：清理必然失败

  const ensured = run(['ensure', '--no-auto-rearm']);
  assert.equal(ensured.status, 0, ensured.stdout + ensured.stderr);
  const status = JSON.parse(run(['status']).stdout);
  assert.equal(status.running, true, '标记清理失败不得中断已获锁的 worker');
  await stopAndWait(run);
});

test('ensure 成功返回带 sequence 与 next 防呆提示', async (t) => {
  const { run } = cliFixture(t);
  const started = run(['ensure', '--no-auto-rearm']);
  assert.equal(started.status, 0, started.stderr);
  const startedJson = JSON.parse(started.stdout);
  assert.equal(startedJson.status, 'started');
  assert.equal(typeof startedJson.sequence, 'number');
  assert.match(startedJson.next, /wait --after-sequence/);
  assert.match(startedJson.next, /不会直接唤醒会话/);

  const again = run(['ensure', '--no-auto-rearm']);
  assert.equal(again.status, 0, again.stderr);
  const againJson = JSON.parse(again.stdout);
  assert.equal(againJson.status, 'already_running');
  assert.equal(typeof againJson.sequence, 'number');
  assert.match(againJson.next, /wait --after-sequence/);
  await stopAndWait(run);
});

test('ensure 三个成功分支都走同一个「输出前重读」的观测字段（源码级守卫）', () => {
  const src = fs.readFileSync(watchScript, 'utf8');
  const hits = src.split('...(await ensureReport(statePath, baselineState').length - 1;
  assert.equal(hits, 3, 'started / already_running / delivered 三个分支都应附带重读后的观测字段');
  assert.equal(src.split('next: ensureNextHint(sequence, pendingId, pendingSequence)').length - 1, 1,
    'next 只应由 ensureReport 统一生成，避免三个分支各写一份');
  for (const literal of ["status: 'already_running'", "status: mine ? 'started' : 'already_running'", "status: 'delivered'"]) {
    assert.ok(src.includes(literal), literal);
  }
});

test('ensureNextHint：有 pending 给出具体批次序号，无 pending 不把最大序号当游标', () => {
  const pending = ensureNextHint(7, 'n-1', 7);
  assert.ok(pending.includes('ack --notification n-1'), pending);
  assert.ok(pending.includes('wait --after-sequence 7'), pending);
  assert.equal(pending.includes('该批次序号'), false, '有具体序号时不应再给占位符');

  const fallback = ensureNextHint(7, 'n-1');
  assert.ok(fallback.includes('wait --after-sequence <该批次序号>'), fallback);

  const idle = ensureNextHint(9, null, null);
  assert.ok(idle.includes('你最后已处理的序号'), idle);
  assert.equal(idle.includes('wait --after-sequence 9'), false, '无 pending 时不得把最大序号当成游标');

  for (const text of [pending, fallback, idle]) {
    assert.ok(text.includes('不会直接唤醒会话'), text);
    assert.equal(text.includes('以最新序号重挂'), false, '不得再引导「以最新序号重挂」');
    assert.ok(text.includes('刚 ack 的那一批'), text);
    assert.ok(text.includes('不要按当前最大序号去猜'), text);
  }
});

test('ensureReport：输出前重读状态；重读失败退回开头快照且不抛错', async (t) => {
  const root = temp(t);
  const statePath = path.join(root, 'state', 'task-neko.json');
  fs.mkdirSync(path.join(root, 'state', 'task-neko.notifications'), { recursive: true });
  // ensure 开头的快照：序号 3、无 pending
  const baseline = {
    version: 2,
    scope: 'scope-a',
    notifiedSnapshot: { chains: {}, notices: {} },
    pendingNotification: null,
    legacySeen: null,
    sequence: 3,
    notificationHistory: [],
    acknowledgedNotifications: [],
  };
  // 落盘状态已推进：序号 5、出现新 pending 批次
  fs.writeFileSync(statePath, JSON.stringify({
    version: 2,
    scope: 'scope-a',
    notifiedSnapshot: { chains: {}, notices: {} },
    pendingNotification: {
      id: 'n-9', sequence: 5,
      events: [{ action: 'task_new', chain: 'demo' }],
      nextRetryAt: Date.now() + 60_000,
    },
    sequence: 5,
  }));

  const fresh = await ensureReport(statePath, baseline);
  assert.equal(fresh.sequence, 5, '应取重读后的序号，而不是开头快照');
  assert.equal(fresh.pendingNotificationId, 'n-9');
  assert.equal(fresh.pendingSequence, 5);
  assert.ok(fresh.next.includes('wait --after-sequence 5'), fresh.next);

  // pending 存在但序号缺失（异常/手工状态）：pendingSequence 为 null，next 退回占位符
  fs.writeFileSync(statePath, JSON.stringify({
    version: 2,
    scope: 'scope-a',
    notifiedSnapshot: { chains: {}, notices: {} },
    pendingNotification: {
      id: 'n-10',
      events: [{ action: 'task_new', chain: 'demo' }],
      nextRetryAt: Date.now() + 60_000,
    },
    sequence: 6,
  }));
  const noSequence = await ensureReport(statePath, baseline);
  assert.equal(noSequence.pendingNotificationId, 'n-10');
  assert.equal(noSequence.pendingSequence, null);
  assert.ok(noSequence.next.includes('wait --after-sequence <该批次序号>'), noSequence.next);

  // 重读失败（状态文件损坏）：退回开头快照，不抛错——观测读不得把已布好防的 ensure 拖成失败
  fs.writeFileSync(statePath, '{half');
  const fallback = await ensureReport(statePath, baseline);
  assert.equal(fallback.sequence, 3);
  assert.equal(fallback.pendingNotificationId, null);
  assert.equal(fallback.pendingSequence, null);

  // delivered 分支的重读失败回退：至少不低于已投递事件自身的序号与批次
  const delivered = await ensureReport(statePath, baseline, { sequence: 4, notificationId: 'n-8' });
  assert.equal(delivered.sequence, 4);
  assert.equal(delivered.pendingNotificationId, 'n-8');
  assert.equal(delivered.pendingSequence, 4);
});

test('wait 运行期间 status 可见 waitPresences，退出后清理', { timeout: 40_000 }, async (t) => {
  const { root, run } = cliFixture(t);
  assert.equal(run(['ensure', '--no-auto-rearm']).status, 0);
  const child = spawn(process.execPath, [watchScript, 'wait', '--json', '--agent', 'neko', '--interval-ms', '100'], {
    cwd: root, env: { ...process.env, TEAMWORK_WATCH_NO_REARM: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  const presenceFile = path.join(root, 'scripts', '.run', 'mailbox-watch', `task-neko.wait-presence.${child.pid}.json`);

  let seen = null;
  for (let attempt = 0; attempt < 60 && !seen; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const status = JSON.parse(run(['status']).stdout);
    seen = (status.waitPresences || []).find((p) => p.pid === child.pid) ?? null;
  }
  assert.ok(seen, 'status 应看到 wait presence');
  assert.equal(seen.agent, 'neko');
  assert.equal(seen.mode, 'task');
  assert.equal(seen.afterSequence, 0);
  assert.equal(seen.alive, true);
  assert.equal(seen.pid, child.pid);
  assert.equal(fs.existsSync(presenceFile), true);

  fs.writeFileSync(path.join(root, 'agentTeamWork', 'task', 'task-presence-boss@neko.md'), '#');
  const exit = await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 12_000)),
  ]);
  assert.notEqual(exit, 'timeout', 'wait 应在通知落盘后退出');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(fs.existsSync(presenceFile), false, 'wait 退出后应清理 presence');
  await stopAndWait(run);
});

test('status 只认严格 presence 文件名：损坏、pid 不一致、前缀不自洽、legacy 单文件与时钟超前都不误报', { timeout: 40_000 }, async (t) => {
  const { root, run } = cliFixture(t);
  assert.equal(run(['ensure', '--no-auto-rearm']).status, 0);
  const stateDir = path.join(root, 'scripts', '.run', 'mailbox-watch');
  const sleepers = [0, 1, 2].map(() => spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' }));
  t.after(() => { for (const child of sleepers) { try { child.kill(); } catch { /* 已退出 */ } } });
  const now = Date.now();
  const payload = (pid, updatedAt) => JSON.stringify({
    pid, agent: 'neko', mode: 'task', startedAt: now, afterSequence: 0, updatedAt,
  });
  const write = (name, body) => fs.writeFileSync(path.join(stateDir, name), body);

  // 1) 半写/损坏：容错跳过，不让 status 崩
  write('task-neko.wait-presence.999996.json', '{half-written');
  // 2) 文件名 pid 与内容 pid 不一致：视为改名/伪造，跳过
  write('task-neko.wait-presence.999997.json', payload(sleepers[0].pid, now));
  // 3) <mode>-<agent> 前缀与内容不一致：跳过（用独立 pid，避免被同名条目掩盖）
  write('task-puma.wait-presence.999995.json', payload(999995, now));
  // 4) 内容缺 mode/agent：跳过
  write('task-neko.wait-presence.999994.json', JSON.stringify({ pid: 999994, startedAt: now, afterSequence: 0, updatedAt: now }));
  // 5) v0.2.3 legacy 单文件：不再被读取（用独立 pid，被读到就会多出一条）
  write('task-neko.wait-presence.json', payload(999993, now));
  // 6) 正常：新鲜心跳 + 存活 pid → alive
  write(`task-neko.wait-presence.${sleepers[0].pid}.json`, payload(sleepers[0].pid, now));
  // 7) 心跳超过 15s：stale
  write(`task-neko.wait-presence.${sleepers[1].pid}.json`, payload(sleepers[1].pid, now - 20_000));
  // 8) updatedAt 明显超前：时钟异常，不据此判活
  write(`task-neko.wait-presence.${sleepers[2].pid}.json`, payload(sleepers[2].pid, now + 60_000));
  // 9) pid 已死：立即 alive=false
  write('task-neko.wait-presence.999999.json', payload(999999, now));

  const status = run(['status']);
  assert.equal(status.status, 0, status.stderr);
  const presences = JSON.parse(status.stdout).waitPresences;
  // 用条目总数 + pid 列表断言（不用 Map 去重）：任何多读/重复计入都会暴露
  assert.equal(presences.length, 4, `只应列出 4 条严格匹配且自洽的 presence，实际 ${JSON.stringify(presences)}`);
  const byPid = new Map(presences.map((p) => [p.pid, p]));
  assert.deepEqual(presences.map((p) => p.pid).sort((a, b) => a - b),
    [sleepers[0].pid, sleepers[1].pid, sleepers[2].pid, 999999].sort((a, b) => a - b),
    '只应列出严格匹配且自洽的 presence 文件');
  assert.equal(byPid.get(sleepers[0].pid).alive, true, '新鲜心跳 + 存活 pid 应 alive');
  assert.equal(byPid.get(sleepers[0].pid).mode, 'task');
  assert.equal(byPid.get(sleepers[0].pid).agent, 'neko');
  assert.equal(byPid.get(sleepers[1].pid).alive, false, '心跳超 15s 应判 stale');
  assert.equal(byPid.get(sleepers[2].pid).alive, false, 'updatedAt 超前应按时钟异常记 alive=false');
  assert.equal(byPid.get(999999).alive, false, 'pid 已死应立即 alive=false');
  await stopAndWait(run);
});

test('有未确认 pending 时 ensure 的 next 给出具体批次序号，ack 后回到「最后已处理序号」', async (t) => {
  const { root, run } = cliFixture(t);
  fs.writeFileSync(path.join(root, 'agentTeamWork', 'task', 'task-pending-boss@neko.md'), '#');
  const scanned = run(['run', '--json', '--no-auto-rearm']);
  assert.equal(scanned.status, 0, scanned.stderr);
  const pending = JSON.parse(run(['pending']).stdout);
  assert.ok(pending && pending.id, '应存在未确认批次');
  assert.equal(typeof pending.sequence, 'number');

  const ensured = run(['ensure', '--no-auto-rearm']);
  assert.equal(ensured.status, 0, ensured.stderr);
  const json = JSON.parse(ensured.stdout);
  assert.equal(json.pendingNotificationId, pending.id);
  assert.equal(typeof json.pendingSequence, 'number', '应给出该批次序号');
  assert.ok(json.pendingSequence >= pending.sequence, `重投会推高序号：${json.pendingSequence} < ${pending.sequence}`);
  assert.ok(json.next.includes('ack --notification ' + pending.id), json.next);
  assert.ok(json.next.includes(`wait --after-sequence ${json.pendingSequence}`), json.next);
  assert.equal(json.next.includes('该批次序号'), false, '有具体序号时不应再给占位符');

  const acked = run(['ack', '--notification', pending.id]);
  assert.equal(acked.status, 0, acked.stderr);
  const deadline = Date.now() + 10_000;
  let json2 = null;
  let lastDiagnostic = '';
  while (Date.now() < deadline) {
    const again = run(['ensure', '--no-auto-rearm']);
    lastDiagnostic = JSON.stringify({ status: again.status, stdout: again.stdout, stderr: again.stderr });
    assert.equal(again.status, 0, `ensure 轮询失败：${lastDiagnostic}`);
    const parsed = JSON.parse(again.stdout);
    if (parsed.pendingNotificationId === null) {
      json2 = parsed;
      break;
    }
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
  assert.ok(json2, `ack 后 pending 未在超时内被 worker 消费清空：${lastDiagnostic}`);
  assert.equal(json2.pendingNotificationId, null, `pending 应已清空：${lastDiagnostic}`);
  assert.equal(json2.pendingSequence, null, `无 pending 时 pendingSequence 应为 null：${lastDiagnostic}`);
  assert.ok(json2.next.includes('你最后已处理的序号'), `next 应恢复最后已处理序号：${lastDiagnostic}`);
  await stopAndWait(run);
});

test('wait 退出只清自己的 presence，不动其它存活 pid 的标记', { timeout: 40_000 }, async (t) => {
  const { root, run } = cliFixture(t);
  assert.equal(run(['ensure', '--no-auto-rearm']).status, 0);
  const stateDir = path.join(root, 'scripts', '.run', 'mailbox-watch');
  // 用真实存活 pid 模拟「另一条 wait 还在跑」：pid 已死的文件会被 wait 启动时的清理顺手删掉
  const keeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  t.after(() => { try { keeper.kill(); } catch { /* 已退出 */ } });
  const foreign = path.join(stateDir, `task-neko.wait-presence.${keeper.pid}.json`);
  const legacyLive = path.join(stateDir, 'task-neko.wait-presence.json');
  const keeperPayload = JSON.stringify({
    pid: keeper.pid, agent: 'neko', mode: 'task', startedAt: Date.now(), afterSequence: 0, updatedAt: Date.now(),
  });
  fs.writeFileSync(foreign, keeperPayload);
  // 同身份 legacy 单文件、pid 仍活（旧版本 wait 还在跑）：启动清理必须保留它，只是 status 不再读取
  fs.writeFileSync(legacyLive, keeperPayload);
  const child = spawn(process.execPath, [watchScript, 'wait', '--json', '--agent', 'neko', '--interval-ms', '100'], {
    cwd: root, env: { ...process.env, TEAMWORK_WATCH_NO_REARM: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});

  let seen = false;
  for (let attempt = 0; attempt < 60 && !seen; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const status = JSON.parse(run(['status']).stdout);
    seen = (status.waitPresences || []).some((p) => p.pid === child.pid);
  }
  assert.equal(seen, true, 'wait 应落下自己的 presence');
  assert.equal(fs.existsSync(foreign), true, '存活 pid 的 presence 不得被启动清理删掉');
  assert.equal(fs.existsSync(legacyLive), true, '同身份 legacy 单文件（pid 仍活）不得被启动清理删掉');

  fs.writeFileSync(path.join(root, 'agentTeamWork', 'task', 'task-foreign-boss@neko.md'), '#');
  const exit = await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 12_000)),
  ]);
  assert.notEqual(exit, 'timeout', 'wait 应在通知落盘后退出');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(fs.existsSync(foreign), true, '其它 pid 的 presence 不得被清掉');
  const status = JSON.parse(run(['status']).stdout);
  assert.equal((status.waitPresences || []).some((p) => p.pid === child.pid), false, '已退出的 wait 不应再有 presence');
  assert.equal((status.waitPresences || []).some((p) => p.pid === keeper.pid), true, '存活 pid 的 presence 仍应可见');
  assert.equal((status.waitPresences || []).filter((p) => p.pid === keeper.pid).length, 1, 'legacy 单文件不得被重复计入');
  await stopAndWait(run);
});

test('wait 启动清理 pid 已死的陈旧 presence 与同身份 legacy 单文件', { timeout: 40_000 }, async (t) => {
  const { root, run } = cliFixture(t);
  assert.equal(run(['ensure', '--no-auto-rearm']).status, 0);
  const stateDir = path.join(root, 'scripts', '.run', 'mailbox-watch');
  const now = Date.now();
  const payload = (pid) => JSON.stringify({
    pid, agent: 'neko', mode: 'task', startedAt: now, afterSequence: 0, updatedAt: now,
  });
  const deadSame = path.join(stateDir, 'task-neko.wait-presence.999999.json');
  const deadOther = path.join(stateDir, 'report-boss.wait-presence.999998.json');
  const legacyDead = path.join(stateDir, 'task-neko.wait-presence.json');
  fs.writeFileSync(deadSame, payload(999999));
  fs.writeFileSync(deadOther, JSON.stringify({
    pid: 999998, agent: 'boss', mode: 'report', startedAt: now, afterSequence: 0, updatedAt: now,
  }));
  fs.writeFileSync(legacyDead, payload(999997));

  const child = spawn(process.execPath, [watchScript, 'wait', '--json', '--agent', 'neko', '--interval-ms', '100'], {
    cwd: root, env: { ...process.env, TEAMWORK_WATCH_NO_REARM: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  const ownFile = path.join(stateDir, `task-neko.wait-presence.${child.pid}.json`);
  let seen = false;
  for (let attempt = 0; attempt < 60 && !seen; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    seen = fs.existsSync(ownFile);
  }
  assert.equal(seen, true, 'wait 应落下 presence');
  assert.equal(fs.existsSync(deadSame), false, '同身份已死 pid 的 presence 应被清理');
  assert.equal(fs.existsSync(deadOther), false, '同 stateDir 其它身份已死 pid 的 presence 也应被清理');
  assert.equal(fs.existsSync(legacyDead), false, '同身份 legacy 单文件（pid 已死）应被清理');
  const status = JSON.parse(run(['status']).stdout);
  assert.deepEqual(status.waitPresences.map((p) => p.pid), [child.pid], '清理后 status 只应看到当前这条 wait');

  assert.equal(run(['stop']).status, 0);
  const exit = await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 12_000)),
  ]);
  assert.notEqual(exit, 'timeout', 'stop 后 wait 应退出');
  await stopAndWait(run);
});

test('stop 后 wait 退出并清理自己的 presence', { timeout: 40_000 }, async (t) => {
  const { root, run } = cliFixture(t);
  assert.equal(run(['ensure', '--no-auto-rearm']).status, 0);
  const child = spawn(process.execPath, [watchScript, 'wait', '--json', '--agent', 'neko', '--interval-ms', '100'], {
    cwd: root, env: { ...process.env, TEAMWORK_WATCH_NO_REARM: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  const presenceFile = path.join(root, 'scripts', '.run', 'mailbox-watch', `task-neko.wait-presence.${child.pid}.json`);
  let seen = false;
  for (let attempt = 0; attempt < 60 && !seen; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    seen = fs.existsSync(presenceFile);
  }
  assert.equal(seen, true, 'wait 应落下 presence');

  assert.equal(run(['stop']).status, 0);
  const exit = await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 12_000)),
  ]);
  assert.notEqual(exit, 'timeout', 'stop 后 wait 应退出');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(fs.existsSync(presenceFile), false, 'stop 退出后应清理自己的 presence');
  await stopAndWait(run);
});



/* ---------- v0.3.0 阶段 1：交接标记 v2 写方 + status 只读视图（决策路径不变） ---------- */

test('写方 v2 交接标记：字段齐全、原子替换、无 .tmp 残留', async (t) => {
  const root = temp(t);
  const stateDir = path.join(root, 'state');
  const file = path.join(stateDir, 'task-neko.handover');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ pid: 1, at: Date.now() - 1000 }));

  await writeHandoverMarker(stateDir, 'task', 'neko');
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(parsed.v, 2);
  assert.equal(parsed.state, 'handing-over');
  assert.equal(typeof parsed.at, 'number');
  assert.equal(parsed.pid, process.pid);
  assert.equal(parsed.reason, null);
  assert.equal(parsed.failedAt, null);
  assert.deepEqual(fs.readdirSync(stateDir).filter((name) => name.endsWith('.tmp')), [], '原子替换不得留下 .tmp');
});

test('写方原子性守卫：先写 .tmp 再 renameWithRetry，失败清理 .tmp，只写 handing-over', () => {
  const src = fs.readFileSync(watchScript, 'utf8');
  const start = src.indexOf('export async function writeHandoverMarker');
  const end = src.indexOf('const HANDOVER_NONE');
  assert.ok(start > 0 && end > start, '定位 writeHandoverMarker 失败');
  const body = src.slice(start, end);
  assert.ok(body.includes('fs.writeFile(tmp,'), '必须先写临时文件而不是直接写目标路径');
  assert.ok(body.includes('await renameWithRetry(tmp, file)'), '必须原子 rename 覆盖');
  assert.ok(body.includes('await fs.rm(tmp'), '失败必须清理临时文件');
  assert.ok(body.includes("state: 'handing-over'"), '阶段 1 只写 handing-over');
  assert.equal(body.includes("'failed'"), false, '阶段 1 写方不得写 failed');
  assert.equal(src.split('writeHandoverMarker(').length - 1, 2, '写方只能有「定义 + worker 换代」两处');
});

test('交接标记写失败不阻断，但必须发 WATCH_HANDOVER_WRITE_FAILED（阶段 2 启用）', async (t) => {
  const root = temp(t);
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(path.join(stateDir, 'task-neko.handover'), { recursive: true }); // 标记路径被建成目录
  const errors = [];
  const originalError = console.error;
  console.error = (line) => { errors.push(String(line)); };
  try {
    await writeHandoverMarker(stateDir, 'task', 'neko'); // 不得抛
  } finally {
    console.error = originalError;
  }
  assert.equal(fs.statSync(path.join(stateDir, 'task-neko.handover')).isDirectory(), true);
  assert.deepEqual(fs.readdirSync(stateDir).filter((name) => name.endsWith('.tmp')), []);
  assert.ok(errors.some((line) => line.includes('WATCH_HANDOVER_WRITE_FAILED')), errors.join('\n'));
});

test('readHandoverState 归一化矩阵：none / legacy / handing-over / failed / corrupt / 边界与容忍', async (t) => {
  const root = temp(t);
  const stateDir = path.join(root, 'state');
  const file = path.join(stateDir, 'task-neko.handover');
  fs.mkdirSync(stateDir, { recursive: true });
  const now = Date.now();
  const read = () => readHandoverState(stateDir, 'task', 'neko');

  assert.equal((await read()).kind, 'none');

  fs.writeFileSync(file, JSON.stringify({ pid: 7, at: now })); // v0.2.x 旧格式
  let state = await read();
  assert.equal(state.kind, 'legacy');
  assert.equal(state.pid, 7);
  assert.equal(state.reason, null);

  // legacy 携带 state / reason / failedAt → 一律忽略（只保留 pid）
  fs.writeFileSync(file, JSON.stringify({ pid: 7, at: now, state: 'failed', reason: 'leak', failedAt: now }));
  state = await read();
  assert.equal(state.kind, 'legacy');
  assert.equal(state.reason, null, 'legacy 必须忽略 reason');
  assert.equal(state.failedAt, null, 'legacy 必须忽略 failedAt');

  fs.writeFileSync(file, JSON.stringify({
    v: 2, state: 'handing-over', at: now, pid: 7, reason: null, failedAt: null,
  }));
  assert.equal((await read()).kind, 'handing-over');

  fs.writeFileSync(file, JSON.stringify({
    v: 2, state: 'failed', at: now - 9000, pid: 7, reason: 'handover-timeout', failedAt: now,
  }));
  state = await read();
  assert.equal(state.kind, 'failed');
  assert.equal(state.reason, 'handover-timeout');
  assert.equal(state.failedAt, now);
  assert.ok(state.ageMs >= 9000);

  // 可选字段类型非法 → 容忍忽略；多余字段忽略；pid 非正整数 → null
  fs.writeFileSync(file, JSON.stringify({
    v: 2, state: 'handing-over', at: now, pid: 0, reason: 5, failedAt: 'y', extra: 1,
  }));
  state = await read();
  assert.equal(state.kind, 'handing-over');
  assert.equal(state.pid, null);
  assert.equal(state.reason, null);
  assert.equal(state.failedAt, null);

  // at 边界：超前 2000ms 仍容忍；ageMs 夹到 0
  fs.writeFileSync(file, JSON.stringify({ v: 2, state: 'handing-over', at: Date.now() + 2000 }));
  assert.equal((await read()).kind, 'handing-over');
  fs.writeFileSync(file, JSON.stringify({ v: 2, state: 'handing-over', at: Date.now() + 1000 }));
  assert.equal((await read()).ageMs, 0);

  for (const bad of [
    '{half-written',
    JSON.stringify({ v: 3, state: 'handing-over', at: now }),
    JSON.stringify({ v: '2', state: 'handing-over', at: now }),
    JSON.stringify({ v: 2, state: 'weird', at: now }),
    JSON.stringify({ v: 2, at: now }),
    JSON.stringify({ v: 2, state: 'handing-over' }),
    JSON.stringify({ v: 2, state: 'handing-over', at: now + 60_000 }),
    JSON.stringify({ pid: 1, at: now + 60_000 }),
    'null',
    '[]',
    '42',
    '"42"',
  ]) {
    fs.writeFileSync(file, bad);
    assert.equal((await read()).kind, 'corrupt', bad);
  }

  // 库级读取错误（标记路径是目录）→ corrupt，不抛
  fs.rmSync(file, { force: true });
  fs.mkdirSync(file);
  assert.equal((await read()).kind, 'corrupt');
});

test('读标记半写重试：旧写者非原子写不误判 corrupt', async (t) => {
  const root = temp(t);
  const stateDir = path.join(root, 'state');
  const file = path.join(stateDir, 'task-neko.handover');
  fs.mkdirSync(stateDir, { recursive: true });
  const full = JSON.stringify({
    v: 2, state: 'handing-over', at: Date.now(), pid: 7, reason: null, failedAt: null,
  });
  fs.writeFileSync(file, full.slice(0, 10)); // 旧写者先截断后写：先读到半截
  const pending = readHandoverState(stateDir, 'task', 'neko');
  await new Promise((resolve) => { setTimeout(resolve, 5); }); // 远小于首次退避 25ms，确保真的走重试
  fs.writeFileSync(file, full);
  assert.equal((await pending).kind, 'handing-over', '重试窗口内补完应读到完整标记');
});

test('status 输出 handover / handoverCorrupt（v2 / legacy / failed / 损坏 / 目录 / 无标记），且不写 stderr', async (t) => {
  const { root, run } = cliFixture(t);
  assert.equal(run(['ensure', '--no-auto-rearm']).status, 0);
  const file = path.join(root, 'scripts', '.run', 'mailbox-watch', 'task-neko.handover');
  const now = Date.now();
  const status = () => run(['status']);
  const assertQuiet = (raw) => assert.equal(raw.stderr.includes('WATCH_HANDOVER'), false, `status 不得写 stderr：${raw.stderr}`);

  let raw = status();
  assert.equal(raw.status, 0, raw.stderr);
  assertQuiet(raw);
  let json = JSON.parse(raw.stdout);
  assert.equal(json.handover, null);
  assert.equal(json.handoverCorrupt, false);

  fs.writeFileSync(file, JSON.stringify({
    v: 2, state: 'handing-over', at: now, pid: 7, reason: null, failedAt: null,
  }));
  raw = status();
  assertQuiet(raw);
  json = JSON.parse(raw.stdout);
  assert.equal(json.handover.state, 'handing-over');
  assert.equal(json.handover.legacy, false);
  assert.equal(json.handoverCorrupt, false);
  assert.equal(typeof json.handover.ageMs, 'number');

  fs.writeFileSync(file, JSON.stringify({ pid: 7, at: now }));
  raw = status();
  assertQuiet(raw);
  json = JSON.parse(raw.stdout);
  assert.equal(json.handover.state, 'handing-over', 'legacy 归一化为 handing-over');
  assert.equal(json.handover.legacy, true);
  assert.equal(json.handoverCorrupt, false);

  // failed 的 CLI 映射（阶段 1 不会产生，读侧必须支持）
  fs.writeFileSync(file, JSON.stringify({
    v: 2, state: 'failed', at: now - 9000, pid: 7, reason: 'handover-timeout', failedAt: now,
  }));
  raw = status();
  assertQuiet(raw);
  json = JSON.parse(raw.stdout);
  assert.equal(json.handover.state, 'failed');
  assert.equal(json.handover.reason, 'handover-timeout');
  assert.equal(json.handover.failedAt, now);
  assert.equal(json.handover.legacy, false);
  assert.equal(json.handoverCorrupt, false);

  fs.writeFileSync(file, '{half');
  raw = status();
  assertQuiet(raw);
  json = JSON.parse(raw.stdout);
  assert.equal(json.handover, null);
  assert.equal(json.handoverCorrupt, true);

  // 标记路径被建成目录（读错误而非解析错误）：status 仍须输出合法 JSON
  fs.rmSync(file, { force: true });
  fs.mkdirSync(file);
  raw = status();
  assert.equal(raw.status, 0, raw.stderr);
  json = JSON.parse(raw.stdout);
  assert.equal(json.handover, null);
  assert.equal(json.handoverCorrupt, true);
  await stopAndWait(run);
});

test('阶段 1 验收：pending 不受影响、运行中 handover 原样输出、stop 后无残留标记', async (t) => {
  const { root, run } = cliFixture(t);
  assert.equal(run(['ensure', '--no-auto-rearm']).status, 0);
  const file = path.join(root, 'scripts', '.run', 'mailbox-watch', 'task-neko.handover');

  let json = JSON.parse(run(['status']).stdout);
  assert.equal(json.running, true);
  assert.equal(json.handover, null, '无标记时为 null');

  fs.writeFileSync(file, JSON.stringify({
    v: 2, state: 'handing-over', at: Date.now(), pid: 1, reason: null, failedAt: null,
  }));
  json = JSON.parse(run(['status']).stdout);
  assert.equal(json.running, true);
  assert.equal(json.handover.state, 'handing-over', 'status 输出原始字段、不做掩盖（展示优先级由消费方解释）');

  const pendingRaw = run(['pending']);
  assert.equal(pendingRaw.status, 0, pendingRaw.stderr);
  assert.equal(pendingRaw.stdout.includes('handover'), false, 'pending 输出不得含 handover 字段');

  await stopAndWait(run);
  assert.equal(fs.existsSync(file), false, 'stop 应清除交接标记');
  json = JSON.parse(run(['status']).stdout);
  assert.equal(json.handover, null, 'stop 后无残留标记');
});


/* ---------- v0.3.1 阶段 2：读者按 state 决策 + wait 运行期顺延 + 四个警告码 ---------- */

test('decideHandoverStart 纯函数矩阵（§3.1 优先级与 §4 组合）', () => {
  const now = 1_000_000;
  const T = 5000;
  const decide = (input) => decideHandoverStart({
    caller: 'ensure', stopRequested: false, stateExists: false, now, timeoutMs: T, ...input,
  });

  assert.equal(decide({ stopRequested: true }).action, 'exit', 'stop 优先');
  assert.equal(decide({ lock: { kind: 'running', pid: 1 } }).action, 'already_running');
  const corruptLock = decide({ lock: { kind: 'corrupt', pid: null } });
  assert.equal(corruptLock.action, 'fail');
  assert.equal(corruptLock.code, 'WATCH_LOCK_CORRUPT');

  // 4a：v2 handing-over 不看新鲜度；deadline = min(at + T, now + T)，过期标记的 deadline 落入过去
  let result = decide({ marker: { kind: 'handing-over', at: now - 9000 } });
  assert.equal(result.action, 'wait');
  assert.equal(result.branch, '4a');
  assert.equal(result.deadline, now - 9000 + T);
  assert.equal(result.waitMs, 0, '过期标记应立即到期（由 deadline 落入过去触发超时）');
  // 新鲜标记：deadline = at + T
  result = decide({ marker: { kind: 'handing-over', at: now - 1000 } });
  assert.equal(result.deadline, now - 1000 + T);
  // at 超前（允许最多 2s）时按「从现在起最多一个新鲜期」封顶
  result = decide({ marker: { kind: 'handing-over', at: now + 2000 } });
  assert.equal(result.deadline, now + T);
  // 4b：legacy 只在新鲜期内进入等待
  result = decide({ marker: { kind: 'legacy', at: now - 1000 } });
  assert.equal(result.branch, '4b');
  assert.equal(result.deadline, now - 1000 + T);

  // 5：failed 立即接管
  assert.equal(decide({ marker: { kind: 'failed', at: now - 1000 } }).action, 'takeover');

  // 6：stale 锁 + none / corrupt（不含 legacy）
  result = decide({ lock: { kind: 'stale', pid: 42 }, marker: { kind: 'none', at: null } });
  assert.equal(result.action, 'takeover');
  assert.deepEqual(result.warnings.map((w) => w.code), ['WATCH_WORKER_VANISHED']);
  result = decide({ lock: { kind: 'stale', pid: 42 }, marker: { kind: 'corrupt', at: null } });
  assert.deepEqual(result.warnings.map((w) => w.code), ['WATCH_WORKER_VANISHED', 'WATCH_HANDOVER_CORRUPT']);
  result = decide({ lock: { kind: 'stale', pid: 42 }, marker: { kind: 'legacy', at: now - 9000 } });
  assert.deepEqual(result.warnings, [], 'legacy 过期 + stale 锁不得发 vanished（走 7a）');

  // 7a：legacy 过期静默；状态文件存在则约 1s 轮询
  result = decide({ marker: { kind: 'legacy', at: now - 9000 }, stateExists: false });
  assert.equal(result.action, 'takeover');
  assert.deepEqual(result.warnings, []);
  result = decide({ marker: { kind: 'legacy', at: now - 9000 }, stateExists: true });
  assert.equal(result.action, 'wait');
  assert.equal(result.branch, '7');
  assert.equal(result.waitMs, 1000);

  // 7b：corrupt 发告警；7c：无标记静默
  result = decide({ marker: { kind: 'corrupt', at: null }, stateExists: false });
  assert.deepEqual(result.warnings.map((w) => w.code), ['WATCH_HANDOVER_CORRUPT']);
  result = decide({ marker: { kind: 'none', at: null }, stateExists: false });
  assert.equal(result.action, 'takeover');
  assert.deepEqual(result.warnings, []);
});

test('decideWaitRuntime 纯函数：顺延 / 保持 / 失效 / 超时 / 2s / 5s', () => {
  const now = 2_000_000;
  const T = 5000;
  const base = { lock: { kind: 'none', pid: null }, marker: { kind: 'none', at: null }, now, timeoutMs: T };
  const waitState = (overrides) => ({
    sawRunning: true, missingSince: now - 500, startedAt: now - 10_000, extension: null, ...overrides,
  });

  assert.equal(decideWaitRuntime({ ...base, lock: { kind: 'running', pid: 1 } }).action, 'running');
  assert.equal(decideWaitRuntime({ ...base, lock: { kind: 'corrupt', pid: null } }).code, 'WATCH_LOCK_CORRUPT');

  // 从未见过 running：沿用 5s 启动预算
  assert.equal(decideWaitRuntime({ ...base, wait: waitState({ sawRunning: false, missingSince: null, startedAt: now - 1000 }) }).action, 'noop');
  const startup = decideWaitRuntime({ ...base, wait: waitState({ sawRunning: false, missingSince: null, startedAt: now - 6000 }) });
  assert.equal(startup.action, 'exit');
  assert.equal(startup.code, 'WATCH_WORKER_DEAD');

  // 首次命中顺延：deadline 取入口值
  const first = decideWaitRuntime({
    ...base, marker: { kind: 'handing-over', at: now - 1000 }, wait: waitState(),
  });
  assert.equal(first.action, 'extend');
  assert.equal(first.extension.kind, 'handing-over');
  assert.equal(first.extension.deadline, now - 1000 + T);

  const extension = { kind: 'handing-over', at: now - 1000, deadline: now - 1000 + T };
  assert.equal(decideWaitRuntime({
    ...base, marker: { kind: 'handing-over', at: now - 1000 }, wait: waitState({ extension }),
  }).action, 'hold');

  // v2 到期：写 failed + 警告
  const timeout = decideWaitRuntime({
    ...base, now: now + 5000, marker: { kind: 'handing-over', at: now - 1000 },
    wait: waitState({ extension }),
  });
  assert.equal(timeout.action, 'exit');
  assert.equal(timeout.code, 'WATCH_WORKER_DEAD');
  assert.equal(timeout.writeMarker, 'failed');
  assert.deepEqual(timeout.warnings.map((w) => w.code), ['WATCH_HANDOVER_TIMEOUT']);

  // legacy 到期：静默退出（不写 failed、不告警）
  const legacyExtension = { kind: 'legacy', at: now - 1000, deadline: now - 1000 + T };
  const legacyTimeout = decideWaitRuntime({
    ...base, now: now + 5000, marker: { kind: 'legacy', at: now - 1000 },
    wait: waitState({ extension: legacyExtension }),
  });
  assert.equal(legacyTimeout.action, 'exit');
  assert.equal(legacyTimeout.writeMarker, null);
  assert.deepEqual(legacyTimeout.warnings, []);

  // 顺延失效：标记被删 / 变 failed / 变 corrupt / at 变化
  for (const marker of [
    { kind: 'none', at: null },
    { kind: 'failed', at: now - 1000 },
    { kind: 'corrupt', at: null },
    { kind: 'handing-over', at: now - 500 },
  ]) {
    assert.equal(decideWaitRuntime({ ...base, marker, wait: waitState({ extension }) }).action, 'reset');
  }

  // 同一枚 legacy 自然越过新鲜期不算失效：新鲜期已过（now - at ≥ timeoutMs）但 extension 的 deadline 仍在未来
  const laterExtension = { kind: 'legacy', at: now - 1000, deadline: now - 1000 + 9000 };
  assert.equal(decideWaitRuntime({
    ...base, now: now + 4500, marker: { kind: 'legacy', at: now - 1000 },
    wait: waitState({ extension: laterExtension }),
  }).action, 'hold', '越过新鲜期不得触发 reset');

  // 无 extension 且无标记：既有 2s 判据
  assert.equal(decideWaitRuntime({ ...base, wait: waitState({ missingSince: now - 2500 }) }).action, 'exit');
  assert.equal(decideWaitRuntime({ ...base, wait: waitState() }).action, 'noop');
});

test('writeHandoverFailed：写前查锁与前态、沿用原 at、写失败只告警不抛', async (t) => {
  const root = temp(t);
  const stateDir = path.join(root, 'state');
  const file = path.join(stateDir, 'task-neko.handover');
  fs.mkdirSync(stateDir, { recursive: true });
  const at = Date.now() - 2000;
  const handingOver = JSON.stringify({ v: 2, state: 'handing-over', at, pid: 7, reason: null, failedAt: null });

  // 前态不符（已是 failed / 无标记）→ 放弃，不写
  fs.writeFileSync(file, JSON.stringify({ v: 2, state: 'failed', at, pid: 7, reason: 'handover-timeout', failedAt: at }));
  assert.equal(await writeHandoverFailed(stateDir, 'task', 'neko'), false);
  fs.rmSync(file);
  assert.equal(await writeHandoverFailed(stateDir, 'task', 'neko'), false);

  // 正常：沿用原 at + failedAt + reason + pid
  fs.writeFileSync(file, handingOver);
  assert.equal(await writeHandoverFailed(stateDir, 'task', 'neko'), true);
  let parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(parsed.state, 'failed');
  assert.equal(parsed.at, at, 'failed 必须沿用原 at');
  assert.equal(parsed.reason, 'handover-timeout');
  assert.equal(parsed.pid, 7);
  assert.equal(typeof parsed.failedAt, 'number');

  // 写失败（故障注入）→ 返回 false + WATCH_HANDOVER_WRITE_FAILED 警告 + 不抛 + 原标记不被破坏 + 无 .tmp
  fs.writeFileSync(file, handingOver);
  const errors = [];
  const originalError = console.error;
  console.error = (line) => { errors.push(String(line)); };
  let result;
  try {
    result = await writeHandoverFailed(stateDir, 'task', 'neko', {
      beforeRename: () => { throw new Error('injected-rename-failure'); },
    });
  } finally {
    console.error = originalError;
  }
  assert.equal(result, false);
  assert.ok(errors.some((line) => line.includes('WATCH_HANDOVER_WRITE_FAILED')), errors.join('\n'));
  parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(parsed.state, 'handing-over', '写失败不得破坏原标记');
  assert.deepEqual(fs.readdirSync(stateDir).filter((name) => name.endsWith('.tmp')), []);
});

test('4a 到期：ensure 写 failed + WATCH_HANDOVER_TIMEOUT 警告 + 接管', { timeout: 40_000 }, async (t) => {
  const { root, run } = cliFixture(t);
  const stateDir = path.join(root, 'scripts', '.run', 'mailbox-watch');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'task-neko.handover'), `${JSON.stringify({
    v: 2, state: 'handing-over', at: Date.now(), pid: process.pid, reason: null, failedAt: null,
  })}\n`, 'utf8');

  const ensured = run(['ensure', '--no-auto-rearm']);
  assert.equal(ensured.status, 0, ensured.stderr);
  assert.equal(JSON.parse(ensured.stdout).spawned, true, '4a 到期应接管');
  assert.ok(ensured.stderr.includes('watch_warning=WATCH_HANDOVER_TIMEOUT'), ensured.stderr);
  await stopAndWait(run);
});

test('4b（legacy）到期：ensure 静默接管（不写 failed、不发警告）', { timeout: 40_000 }, async (t) => {
  const { root, run } = cliFixture(t);
  const stateDir = path.join(root, 'scripts', '.run', 'mailbox-watch');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'task-neko.handover'), `${JSON.stringify({
    pid: process.pid, at: Date.now(),
  })}\n`, 'utf8');

  const ensured = run(['ensure', '--no-auto-rearm']);
  assert.equal(ensured.status, 0, ensured.stderr);
  assert.equal(JSON.parse(ensured.stdout).spawned, true, 'legacy 到期应接管');
  assert.equal(ensured.stderr.includes('WATCH_HANDOVER'), false, `legacy 到期必须静默：${ensured.stderr}`);
  await stopAndWait(run);
});

test('5 failed：ensure 立即接管且不发超时警告', { timeout: 25_000 }, async (t) => {
  const { root, run } = cliFixture(t);
  const stateDir = path.join(root, 'scripts', '.run', 'mailbox-watch');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'task-neko.handover'), `${JSON.stringify({
    v: 2, state: 'failed', at: Date.now() - 9000, pid: 7, reason: 'handover-timeout', failedAt: Date.now() - 8000,
  })}\n`, 'utf8');

  const ensured = run(['ensure', '--no-auto-rearm']);
  assert.equal(ensured.status, 0, ensured.stderr);
  assert.equal(JSON.parse(ensured.stdout).spawned, true);
  assert.equal(ensured.stderr.includes('WATCH_HANDOVER_TIMEOUT'), false, `failed 分支不得发超时警告：${ensured.stderr}`);
  await stopAndWait(run);
});

test('6 stale 锁 + 无标记：vanished 警告 + 接管', { timeout: 25_000 }, async (t) => {
  const { root, run } = cliFixture(t);
  const stateDir = path.join(root, 'scripts', '.run', 'mailbox-watch');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'task-neko.lock'), JSON.stringify({
    pid: 999999, startedAt: new Date().toISOString(), mode: 'task', agent: 'neko', token: 'stale-token',
  }));

  const ensured = run(['ensure', '--no-auto-rearm']);
  assert.ok(ensured.stderr.includes('watch_warning=WATCH_WORKER_VANISHED'), ensured.stderr);
  assert.equal(ensured.stderr.includes('WATCH_HANDOVER_CORRUPT'), false, ensured.stderr);
  await stopAndWait(run);
});

test('6 stale 锁 + 损坏标记：vanished + corrupt 两条警告 + 接管', { timeout: 25_000 }, async (t) => {
  const { root, run } = cliFixture(t);
  const stateDir = path.join(root, 'scripts', '.run', 'mailbox-watch');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'task-neko.lock'), JSON.stringify({
    pid: 999999, startedAt: new Date().toISOString(), mode: 'task', agent: 'neko', token: 'stale-token',
  }));
  fs.writeFileSync(path.join(stateDir, 'task-neko.handover'), '{half');

  const ensured = run(['ensure', '--no-auto-rearm']);
  assert.ok(ensured.stderr.includes('watch_warning=WATCH_WORKER_VANISHED'), ensured.stderr);
  assert.ok(ensured.stderr.includes('watch_warning=WATCH_HANDOVER_CORRUPT'), ensured.stderr);
  await stopAndWait(run);
});

test('7a legacy 过期：静默接管（不发警告、不写 failed）', { timeout: 25_000 }, async (t) => {
  const { root, run } = cliFixture(t);
  const stateDir = path.join(root, 'scripts', '.run', 'mailbox-watch');
  fs.mkdirSync(stateDir, { recursive: true });
  const markerFile = path.join(stateDir, 'task-neko.handover');
  fs.writeFileSync(markerFile, JSON.stringify({ pid: 7, at: Date.now() - 60_000 }));

  const ensured = run(['ensure', '--no-auto-rearm']);
  assert.equal(ensured.stderr.includes('WATCH_HANDOVER'), false, `legacy 过期必须静默：${ensured.stderr}`);
  // 继任者落锁会删除标记（转移 #2），因此只断言「没有被改写为 failed」
  const markerAfter = fs.existsSync(markerFile) ? JSON.parse(fs.readFileSync(markerFile, 'utf8')) : null;
  assert.notEqual(markerAfter?.state, 'failed', 'legacy 过期路径不得写 failed');
  await stopAndWait(run);
});

test('7b corrupt 标记：发 corrupt 告警、不发超时警告、不写 failed', { timeout: 25_000 }, async (t) => {
  const { root, run } = cliFixture(t);
  const stateDir = path.join(root, 'scripts', '.run', 'mailbox-watch');
  fs.mkdirSync(stateDir, { recursive: true });
  const markerFile = path.join(stateDir, 'task-neko.handover');
  fs.writeFileSync(markerFile, '{half');

  const ensured = run(['ensure', '--no-auto-rearm']);
  assert.ok(ensured.stderr.includes('watch_warning=WATCH_HANDOVER_CORRUPT'), ensured.stderr);
  assert.equal(ensured.stderr.includes('WATCH_HANDOVER_TIMEOUT'), false, ensured.stderr);
  // 继任者落锁会删除标记（转移 #2），因此只断言「没有被改写为 failed」
  const markerAfter = fs.existsSync(markerFile) ? JSON.parse(fs.readFileSync(markerFile, 'utf8')) : null;
  assert.notEqual(markerAfter?.state, 'failed', 'corrupt 路径不得写 failed');
  await stopAndWait(run);
});

test('7 分支等待期间标记保持不变：不得反复重新判定把 deadline 推后', { timeout: 25_000 }, async (t) => {
  const { root, run } = cliFixture(t);
  // 先落一份状态文件，让 7 分支进入约 1s 轮询（stateExists=true），且全程无标记
  fs.writeFileSync(path.join(root, 'agentTeamWork', 'task', 'task-7c-boss@neko.md'), '#');
  const scanned = run(['run', '--json', '--no-auto-rearm']);
  assert.equal(scanned.status, 0, scanned.stderr);

  const startedAt = Date.now();
  const ensured = run(['ensure', '--no-auto-rearm']);
  const elapsed = Date.now() - startedAt;
  assert.equal(ensured.status, 0, `ensure 不得挂住：${ensured.stderr}`);
  assert.equal(JSON.parse(ensured.stdout).spawned, true);
  assert.ok(elapsed < 12_000, `7 分支不得无限重新判定（实测 ${elapsed}ms）`);
  await stopAndWait(run);
});

test('已过期的 v2 handing-over：ensure 走 #3（写 failed + 警告）并接管', { timeout: 25_000 }, async (t) => {
  const { root, run } = cliFixture(t);
  const stateDir = path.join(root, 'scripts', '.run', 'mailbox-watch');
  fs.mkdirSync(stateDir, { recursive: true });
  // at 已过期：deadline 落入过去 → 立即到期（立即性由纯函数 waitMs=0 覆盖，这里守 CLI 行为与上界）
  fs.writeFileSync(path.join(stateDir, 'task-neko.handover'), `${JSON.stringify({
    v: 2, state: 'handing-over', at: Date.now() - 9000, pid: 7, reason: null, failedAt: null,
  })}\n`, 'utf8');

  const startedAt = Date.now();
  const ensured = run(['ensure', '--no-auto-rearm']);
  const elapsed = Date.now() - startedAt;
  assert.equal(ensured.status, 0, ensured.stderr);
  assert.equal(JSON.parse(ensured.stdout).spawned, true);
  assert.ok(ensured.stderr.includes('watch_warning=WATCH_HANDOVER_TIMEOUT'), ensured.stderr);
  assert.ok(elapsed < 12_000, `过期标记不得等满新鲜期（实测 ${elapsed}ms）`);
  await stopAndWait(run);
});

test('wait 运行期顺延：v2 标记到期写 failed + 警告 + 非零退出', { timeout: 40_000 }, async (t) => {
  const { root, run } = cliFixture(t);
  const stateDir = path.join(root, 'scripts', '.run', 'mailbox-watch');
  fs.mkdirSync(stateDir, { recursive: true });
  const lockFile = path.join(stateDir, 'task-neko.lock');
  const markerFile = path.join(stateDir, 'task-neko.handover');
  const keeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  fs.writeFileSync(lockFile, JSON.stringify({
    pid: keeper.pid, startedAt: new Date().toISOString(), mode: 'task', agent: 'neko', token: 'live-token',
  }));

  const child = spawn(process.execPath, [watchScript, 'wait', '--json', '--agent', 'neko', '--interval-ms', '100'], {
    cwd: root, env: { ...process.env, TEAMWORK_WATCH_NO_REARM: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stdout.on('data', () => {});
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  // 清理兜底：先 stop（回收可能被拉起的 worker），再结束 wait 与 keeper
  t.after(() => {
    try { run(['stop']); } catch { /* 忽略 */ }
    try { child.kill(); } catch { /* 已退出 */ }
    try { keeper.kill(); } catch { /* 已退出 */ }
  });

  // 握手：等 presence 落盘（证明已过 awaitSuccessor），再留余量让主循环见过锁 running（sawRunning）
  const presenceFile = path.join(stateDir, `task-neko.wait-presence.${child.pid}.json`);
  let ready = false;
  for (let attempt = 0; attempt < 100 && !ready; attempt += 1) {
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    ready = fs.existsSync(presenceFile);
  }
  assert.equal(ready, true, 'wait 应落下 presence（已完成启动路径）');
  await new Promise((resolve) => { setTimeout(resolve, 300); });

  const at = Date.now() - 4900; // 预老化：deadline ≈ 100ms 后到期，缩短真实等待
  fs.rmSync(lockFile, { force: true }); // 换代：锁缺席
  fs.writeFileSync(markerFile, JSON.stringify({
    v: 2, state: 'handing-over', at, pid: 7, reason: null, failedAt: null,
  }));

  const exit = await Promise.race([
    new Promise((resolve) => child.once('exit', (code) => resolve(code))),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 15_000)),
  ]);
  assert.notEqual(exit, 'timeout', '顺延到期后应退出');
  assert.notEqual(exit, 0, 'wait 应以非零退出');
  assert.ok(stderr.includes('watch_warning=WATCH_HANDOVER_TIMEOUT'), stderr);
  assert.ok(stderr.includes('watch_error=WATCH_WORKER_DEAD'), stderr);
  const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
  assert.equal(marker.state, 'failed');
  assert.equal(marker.at, at, 'failed 必须沿用原 at');
  assert.equal(marker.reason, 'handover-timeout');
});

test('wait 运行期顺延：legacy 标记到期静默非零退出（不写 failed、不告警）', { timeout: 40_000 }, async (t) => {
  const { root, run } = cliFixture(t);
  const stateDir = path.join(root, 'scripts', '.run', 'mailbox-watch');
  fs.mkdirSync(stateDir, { recursive: true });
  const lockFile = path.join(stateDir, 'task-neko.lock');
  const markerFile = path.join(stateDir, 'task-neko.handover');
  const keeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  fs.writeFileSync(lockFile, JSON.stringify({
    pid: keeper.pid, startedAt: new Date().toISOString(), mode: 'task', agent: 'neko', token: 'live-token',
  }));

  const child = spawn(process.execPath, [watchScript, 'wait', '--json', '--agent', 'neko', '--interval-ms', '100'], {
    cwd: root, env: { ...process.env, TEAMWORK_WATCH_NO_REARM: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stdout.on('data', () => {});
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  t.after(() => {
    try { run(['stop']); } catch { /* 忽略 */ }
    try { child.kill(); } catch { /* 已退出 */ }
    try { keeper.kill(); } catch { /* 已退出 */ }
  });

  const presenceFile = path.join(stateDir, `task-neko.wait-presence.${child.pid}.json`);
  let ready = false;
  for (let attempt = 0; attempt < 100 && !ready; attempt += 1) {
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    ready = fs.existsSync(presenceFile);
  }
  assert.equal(ready, true, 'wait 应落下 presence');
  await new Promise((resolve) => { setTimeout(resolve, 300); });

  const at = Date.now() - 4000; // 预老化但仍在新鲜期内（留 1s 余量）：deadline ≈ 1s 后到期
  fs.rmSync(lockFile, { force: true });
  fs.writeFileSync(markerFile, JSON.stringify({ pid: 7, at })); // v0.2.x 旧格式

  const exit = await Promise.race([
    new Promise((resolve) => child.once('exit', (code) => resolve(code))),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 15_000)),
  ]);
  assert.notEqual(exit, 'timeout');
  assert.notEqual(exit, 0, 'wait 应以非零退出');
  assert.equal(stderr.includes('WATCH_HANDOVER'), false, `legacy 到期必须静默：${stderr}`);
  assert.equal(JSON.parse(fs.readFileSync(markerFile, 'utf8')).state, undefined, 'legacy 标记不得被改写为 failed');
});

test('wait 运行期顺延失效：标记被删后回到 2s 判据（不发超时警告）', { timeout: 40_000 }, async (t) => {
  const { root, run } = cliFixture(t);
  const stateDir = path.join(root, 'scripts', '.run', 'mailbox-watch');
  fs.mkdirSync(stateDir, { recursive: true });
  const lockFile = path.join(stateDir, 'task-neko.lock');
  const markerFile = path.join(stateDir, 'task-neko.handover');
  const keeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  fs.writeFileSync(lockFile, JSON.stringify({
    pid: keeper.pid, startedAt: new Date().toISOString(), mode: 'task', agent: 'neko', token: 'live-token',
  }));

  const child = spawn(process.execPath, [watchScript, 'wait', '--json', '--agent', 'neko', '--interval-ms', '100'], {
    cwd: root, env: { ...process.env, TEAMWORK_WATCH_NO_REARM: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stdout.on('data', () => {});
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  t.after(() => {
    try { run(['stop']); } catch { /* 忽略 */ }
    try { child.kill(); } catch { /* 已退出 */ }
    try { keeper.kill(); } catch { /* 已退出 */ }
  });

  const presenceFile = path.join(stateDir, `task-neko.wait-presence.${child.pid}.json`);
  let ready = false;
  for (let attempt = 0; attempt < 100 && !ready; attempt += 1) {
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    ready = fs.existsSync(presenceFile);
  }
  assert.equal(ready, true, 'wait 应落下 presence');
  await new Promise((resolve) => { setTimeout(resolve, 300); });

  fs.rmSync(lockFile, { force: true });
  fs.writeFileSync(markerFile, JSON.stringify({
    v: 2, state: 'handing-over', at: Date.now(), pid: 7, reason: null, failedAt: null,
  }));
  await new Promise((resolve) => { setTimeout(resolve, 500); });
  fs.rmSync(markerFile, { force: true }); // 顺延失效：标记被删

  const exit = await Promise.race([
    new Promise((resolve) => child.once('exit', (code) => resolve(code))),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 15_000)),
  ]);
  assert.notEqual(exit, 'timeout');
  assert.notEqual(exit, 0, 'wait 应以非零退出');
  assert.equal(stderr.includes('WATCH_HANDOVER_TIMEOUT'), false, `失效后不得发超时警告：${stderr}`);
  assert.equal(fs.existsSync(markerFile), false, '失效路径不得写 failed');
});

test('wait 运行期顺延：标记 at 变化后续出新 extension（到期写 failed + 警告，沿用新 at）', { timeout: 40_000 }, async (t) => {
  const { root, run } = cliFixture(t);
  const stateDir = path.join(root, 'scripts', '.run', 'mailbox-watch');
  fs.mkdirSync(stateDir, { recursive: true });
  const lockFile = path.join(stateDir, 'task-neko.lock');
  const markerFile = path.join(stateDir, 'task-neko.handover');
  const keeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  fs.writeFileSync(lockFile, JSON.stringify({
    pid: keeper.pid, startedAt: new Date().toISOString(), mode: 'task', agent: 'neko', token: 'live-token',
  }));

  const child = spawn(process.execPath, [watchScript, 'wait', '--json', '--agent', 'neko', '--interval-ms', '100'], {
    cwd: root, env: { ...process.env, TEAMWORK_WATCH_NO_REARM: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stdout.on('data', () => {});
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  t.after(() => {
    try { run(['stop']); } catch { /* 忽略 */ }
    try { child.kill(); } catch { /* 已退出 */ }
    try { keeper.kill(); } catch { /* 已退出 */ }
  });

  const presenceFile = path.join(stateDir, `task-neko.wait-presence.${child.pid}.json`);
  let ready = false;
  for (let attempt = 0; attempt < 100 && !ready; attempt += 1) {
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    ready = fs.existsSync(presenceFile);
  }
  assert.equal(ready, true, 'wait 应落下 presence');
  await new Promise((resolve) => { setTimeout(resolve, 300); });

  fs.rmSync(lockFile, { force: true });
  fs.writeFileSync(markerFile, JSON.stringify({
    v: 2, state: 'handing-over', at: Date.now(), pid: 7, reason: null, failedAt: null,
  }));
  await new Promise((resolve) => { setTimeout(resolve, 500); });
  // 换上一枚 at 不同的新标记：旧 extension 失效，随后按新标记续出新的 extension 与 deadline
  const nextAt = Date.now() - 4000; // 预老化：新的 deadline ≈ 1s 后到期
  fs.writeFileSync(markerFile, JSON.stringify({
    v: 2, state: 'handing-over', at: nextAt, pid: 8, reason: null, failedAt: null,
  }));

  const exit = await Promise.race([
    new Promise((resolve) => child.once('exit', (code) => resolve(code))),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 15_000)),
  ]);
  assert.notEqual(exit, 'timeout');
  assert.notEqual(exit, 0, 'wait 应以非零退出');
  assert.ok(stderr.includes('watch_warning=WATCH_HANDOVER_TIMEOUT'), stderr);
  assert.ok(stderr.includes('watch_error=WATCH_WORKER_DEAD'), stderr);
  const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
  assert.equal(marker.state, 'failed');
  assert.equal(marker.at, nextAt, 'failed 必须沿用**新**标记的 at');
  assert.equal(marker.pid, 8, 'failed 必须沿用新标记的 pid');
});

test('阶段 2 边界守卫：决策路径消费 state、四个警告码就位、撤销 stop 先删标记、旧实现已移除', () => {
  const src = fs.readFileSync(watchScript, 'utf8');

  const awaitStart = src.indexOf('async function awaitSuccessor');
  const awaitEnd = src.indexOf('const KNOWN_FLAGS');
  assert.ok(awaitStart > 0 && awaitEnd > awaitStart, '定位 awaitSuccessor 失败');
  const awaitRegion = src.slice(awaitStart, awaitEnd);
  assert.ok(awaitRegion.includes('readHandoverState('), 'awaitSuccessor 必须读归一化标记');
  assert.ok(awaitRegion.includes('decideHandoverStart('), 'awaitSuccessor 必须走纯函数决策');
  assert.ok(awaitRegion.includes('writeHandoverFailed('), '4a 到期必须写 failed');

  for (const code of ['WATCH_HANDOVER_TIMEOUT', 'WATCH_HANDOVER_CORRUPT', 'WATCH_HANDOVER_WRITE_FAILED', 'WATCH_WORKER_VANISHED']) {
    assert.ok(src.includes(code), `缺少警告码 ${code}`);
  }
  // 写 handing-over 失败也必须告警（阶段 2 交付面：标记写入任一环节失败都要可观测）
  const writeStart = src.indexOf('export async function writeHandoverMarker');
  const writeBody = src.slice(writeStart, src.indexOf('const HANDOVER_NONE'));
  assert.ok(writeBody.includes("warnOnce('WATCH_HANDOVER_WRITE_FAILED'"), '写 handing-over 失败必须告警');

  const waitStart = src.indexOf("if (command === 'wait')");
  const waitEnd = src.indexOf("if (command === 'stop')");
  const waitRegion = src.slice(waitStart, waitEnd);
  assert.ok(waitRegion.includes('decideWaitRuntime('), 'wait 运行期必须走纯函数决策');
  assert.ok(waitRegion.includes('extension'), 'wait 运行期必须维护 extension 状态');

  // ensure 撤销 stop：先删标记、再删 stop 文件
  const ensureStart = src.indexOf("if (command === 'ensure')");
  const ensureRegion = src.slice(ensureStart, src.indexOf('let baselineState;', ensureStart));
  const rmMarker = ensureRegion.indexOf('fs.rm(handoverPathFor(stateDir, mode, agent)');
  const rmStop = ensureRegion.indexOf('fs.rm(stopPath');
  assert.ok(rmMarker > 0 && rmStop > rmMarker, '撤销 stop 必须先删标记再删 stop 文件');

  // 旧的「迹象推断 + 固定轮询」实现与旧读函数已移除
  assert.equal(src.includes('readHandoverMarker'), false, '阶段 2 起旧读函数应已移除');
  assert.equal(src.includes('waitForSuccessor('), false, '旧的迹象推断实现应已移除');
});

test('超时锚点与标记同构守卫：HANDOVER_TIMEOUT_MS = HANDOVER_FRESH_MS = 5000，deadline 以标记 at 为锚', () => {
  assert.equal(HANDOVER_TIMEOUT_MS, 5000, '阶段 1/2 超时必须等于新鲜期（阶段 3 才放宽）');
  const src = fs.readFileSync(watchScript, 'utf8').replace(/\r\n/g, '\n');
  assert.ok(src.includes('const HANDOVER_FRESH_MS = 5000;'), '新鲜期常量');
  assert.ok(src.includes('export const HANDOVER_TIMEOUT_MS = HANDOVER_FRESH_MS;'), '超时必须与新鲜期同源');

  for (const fn of ['export function decideHandoverStart', 'export function decideWaitRuntime']) {
    const start = src.indexOf(fn);
    // 注意：参数解构行形如 `} = {}) {`，必须匹配「整行只有 }」才不会提前截断
    const end = src.indexOf('\n}\n', start);
    assert.ok(start > 0 && end > start, `定位 ${fn} 失败`);
    const body = src.slice(start, end);
    assert.ok(body.includes('Math.min(marker.at + timeoutMs, now + timeoutMs)'),
      `${fn} 的 deadline 必须以 marker.at 为锚并按「从现在起最多一个新鲜期」封顶`);
  }
});

test('信箱路径别名（/var↔/private/var、junction/symlink）：兼容旧字面 scope、写回规范 scope，异目录/身份仍报冲突', async (t) => {
  const { root, scan } = libraryFixture(t);
  const statePath = path.join(root, 'state', 'task-neko.json');
  fs.writeFileSync(path.join(root, 'task', 'task-one-boss@neko.md'), 'v0');
  const first = await scan();
  assert.ok(first, '首个任务应产生 delivery');
  await first.confirm({ requireAck: true });

  const alias = path.join(path.dirname(root), `${path.basename(root)}-alias`);
  fs.symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  t.after(() => {
    try {
      if (process.platform === 'win32') fs.rmdirSync(alias);
      else fs.unlinkSync(alias);
    } catch { /* 已清理 */ }
  });

  const baseState = fs.readFileSync(statePath, 'utf8');
  const legacyScope = JSON.parse(JSON.parse(baseState).scope);
  legacyScope.mailboxRoot = path.resolve(alias);
  fs.writeFileSync(statePath, JSON.stringify({ ...JSON.parse(baseState), scope: JSON.stringify(legacyScope) }));

  fs.writeFileSync(path.join(root, 'task', 'task-two-boss@neko.md'), 'v1');
  const viaAlias = await scan({ mailboxRoot: alias });
  assert.ok(viaAlias, '旧字面 scope 经路径别名扫描应被兼容');
  await viaAlias.confirm({ requireAck: true });
  const canonicalState = await readDeliveryState(statePath);
  assert.equal(JSON.parse(canonicalState.scope).mailboxRoot, canonicalMailboxScopeRoot(root),
    'confirm 后应写回规范化真实路径 scope');

  const otherDir = path.join(path.dirname(root), `${path.basename(root)}-other`);
  fs.mkdirSync(otherDir, { recursive: true });
  t.after(() => fs.rmSync(otherDir, { recursive: true, force: true }));
  await assert.rejects(
    () => scan({ mailboxRoot: otherDir }),
    (error) => error.code === 'WATCH_STATE_SCOPE_CONFLICT',
  );

  for (const [field, value] of [['mode', 'report'], ['agent', 'boss'], ['machine', 'another-machine']]) {
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const scope = JSON.parse(state.scope);
    scope.mailboxRoot = path.resolve(alias);
    scope[field] = value;
    fs.writeFileSync(statePath, JSON.stringify({ ...state, scope: JSON.stringify(scope) }));
    await assert.rejects(
      () => scan({ mailboxRoot: alias }),
      (error) => error.code === 'WATCH_STATE_SCOPE_CONFLICT',
      `scope.${field} 变化应报冲突`,
    );
  }
});

test('ack 立即隐藏已确认 pending 并返回批次游标 nextAfterSequence，重挂不漏并发后继', async (t) => {
  const { root, run } = cliFixture(t);
  const taskDir = path.join(root, 'agentTeamWork', 'task');
  fs.writeFileSync(path.join(taskDir, 'task-alpha-boss@neko.md'), '# Alpha');
  const firstRun = run(['run', '--json', '--no-auto-rearm']);
  assert.equal(firstRun.status, 0, firstRun.stderr);
  const first = JSON.parse(firstRun.stdout);
  const statePath = path.join(root, 'scripts', '.run', 'mailbox-watch', 'task-neko.json');

  const ack1 = run(['ack', '--notification', first.notificationId]);
  assert.equal(ack1.status, 0, ack1.stderr);
  const ack1Json = JSON.parse(ack1.stdout);
  assert.equal(ack1Json.status, 'acknowledged');
  assert.equal(ack1Json.nextAfterSequence, first.sequence);

  assert.deepEqual(JSON.parse(run(['pending']).stdout), { status: 'empty' });
  assert.equal(JSON.parse(run(['status']).stdout).pending, null);

  fs.writeFileSync(path.join(taskDir, 'task-beta-boss@neko.md'), '# Beta');
  const secondRun = run(['run', '--json', '--no-auto-rearm']);
  assert.equal(secondRun.status, 0, secondRun.stderr);
  const second = JSON.parse(secondRun.stdout);
  assert.notEqual(second.notificationId, first.notificationId);
  assert.ok(second.sequence > first.sequence);

  const repeatOld = run(['ack', '--notification', first.notificationId]);
  assert.equal(repeatOld.status, 0, repeatOld.stderr);
  const repeatJson = JSON.parse(repeatOld.stdout);
  assert.equal(repeatJson.status, 'already_acknowledged');
  assert.equal(repeatJson.nextAfterSequence, first.sequence);
  assert.ok(repeatJson.nextAfterSequence < JSON.parse(run(['status']).stdout).sequence,
    'nextAfterSequence 必须是被确认批次序号而非 state 最大序号');
  assert.equal(JSON.parse(run(['pending']).stdout).id, second.notificationId,
    '重复 ack 旧 id 不得误确认当前新 pending');

  const deliveredByCursor = await readNotificationAfter(statePath, repeatJson.nextAfterSequence);
  assert.equal(deliveredByCursor.event.notificationId, second.notificationId,
    '以 nextAfterSequence 起 wait 必须能看到 ack 后已产生的后继 pending');

  const ackSecond = run(['ack', '--notification', second.notificationId]);
  assert.equal(ackSecond.status, 0);
  assert.equal(JSON.parse(ackSecond.stdout).nextAfterSequence, second.sequence);
  const consumeOnly = await scanMailboxOnce({
    mode: 'task', agent: 'neko', mailboxRoot: path.join(root, 'agentTeamWork'),
    stateDir: path.join(root, 'scripts', '.run', 'mailbox-watch'), config,
  });
  assert.equal(consumeOnly, null);
  const afterConsumeRepeat = JSON.parse(run(['ack', '--notification', second.notificationId]).stdout);
  assert.equal(afterConsumeRepeat.status, 'already_acknowledged');
  assert.equal(afterConsumeRepeat.nextAfterSequence, second.sequence,
    'worker 消费并清理 ack 文件后仍从有界历史恢复批次游标');
});

test('task_appended 排队可执行性与 task_archived 剩余任务提示区分待实施与待复审', async (t) => {
  const { root, scan } = libraryFixture(t);
  const taskDir = path.join(root, 'task');
  const reportDir = path.join(root, 'report');
  const aName = 'task-alpha-boss@neko.md';
  const bName = 'task-beta-boss@neko.md';
  const statePath = path.join(root, 'state', 'task-neko.json');

  fs.writeFileSync(path.join(taskDir, aName), '# Alpha');
  const d1 = await scan({ now: 1000, ackRetryMs: 50_000 });
  await d1.confirm({ requireAck: true });

  fs.writeFileSync(path.join(taskDir, bName), '# Beta');
  const d2 = await scan({ now: 1010, ackRetryMs: 50_000 });
  const appended = d2.event.events.find((item) => item.action === 'task_appended' && item.name === bName);
  assert.ok(appended, JSON.stringify(d2.event.events));
  assert.equal(appended.schedulable, false);
  assert.deepEqual(appended.blockingTasks, [aName]);
  assert.match(appended.triageHint, /尚未交报告/);
  assert.deepEqual(d2.event.remainingActiveTasks, [aName, bName]);
  assert.match(d2.event.actionHint, new RegExp(bName));
  assert.match(formatMailboxEvent(d2.event), /schedulable=false/);
  assert.match(formatMailboxEvent(d2.event), /action_hint=/);
  await d2.confirm({ requireAck: true });

  await writeAcknowledgement(statePath, d2.event.notificationId, d2.event.sequence);
  assert.equal(await scan({ now: 1020, ackRetryMs: 50_000 }), null);
  fs.mkdirSync(path.join(taskDir, 'archive'), { recursive: true });
  fs.renameSync(path.join(taskDir, aName), path.join(taskDir, 'archive', aName));
  const d3 = await scan({ now: 1030, ackRetryMs: 50_000 });
  assert.ok(d3.event.events.some((item) => item.action === 'task_archived'));
  assert.deepEqual(d3.event.remainingActiveTasks, [bName]);
  assert.deepEqual(d3.event.actionableTasks, [bName]);
  assert.match(d3.event.actionHint, new RegExp(bName));
  assert.match(formatMailboxEvent(d3.event), new RegExp(`action_hint=.*${bName}`));

  const reportedPredecessor = taskSchedulingSummary({
    mode: 'task',
    current: {
      chains: {
        alpha: { active: { name: aName, lifecycle: 'active' } },
        beta: { active: { name: bName, lifecycle: 'active' } },
      },
    },
    chainStatuses: { alpha: '待复审', beta: '待实施' },
    events: [
      { action: 'task_appended', chain: 'beta', name: bName, lifecycle: 'active' },
      { action: 'task_archived', chain: 'gamma', name: 'task-gamma-boss@neko.md' },
    ],
  });
  assert.equal(reportedPredecessor.events[0].schedulable, true,
    '前序已交报告待复审时不应把前序当作未完成实现链阻塞追加任务');
  assert.deepEqual(reportedPredecessor.events[0].blockingTasks, []);
  assert.deepEqual(reportedPredecessor.actionableTasks, [bName], '已交报告待复审任务不得列入 actionableTasks');
  assert.ok(reportedPredecessor.remainingActiveTasks.includes(aName));

  const emptyActionable = taskSchedulingSummary({
    mode: 'task',
    current: { chains: { alpha: { active: { name: aName, lifecycle: 'active' } } } },
    chainStatuses: { alpha: '待复审' },
    events: [{ action: 'task_archived', chain: 'gamma', name: 'task-gamma-boss@neko.md' }],
  });
  assert.deepEqual(emptyActionable.actionableTasks, []);
  assert.match(emptyActionable.actionHint, /不要重复实现已交报告/);
});

test('confirm 捕获 consume 后迟到 ack 写入确认历史；pending 读取实时刷新排队注解', async (t) => {
  const { root, scan } = libraryFixture(t);
  const stateDir = path.join(root, 'state');
  const statePath = path.join(stateDir, 'task-neko.json');
  fs.writeFileSync(path.join(root, 'task', 'task-one-boss@neko.md'), '# One');
  const d1 = await scan({ now: 1000, ackRetryMs: 50_000 });
  await d1.confirm({ requireAck: true });
  const p1 = d1.event.notificationId;

  fs.writeFileSync(path.join(root, 'task', 'task-two-boss@neko.md'), '# Two');
  const d2 = await scan({ now: 1010, ackRetryMs: 50_000 });
  assert.notEqual(d2.event.notificationId, p1);
  // 模拟 consumeAcknowledgements 已结束后、createDelivery.confirm 写 state 之前 ack 落盘：
  await writeAcknowledgement(statePath, p1, d1.event.sequence);
  await d2.confirm({ requireAck: true });

  const committed = await readDeliveryState(statePath);
  assert.ok(committed.acknowledgedNotifications.includes(p1), '迟到 ack 必须写入 acknowledgedNotifications');
  assert.ok(committed.acknowledgementHistory.some((entry) => entry.notificationId === p1
    && entry.sequence === d1.event.sequence), '迟到 ack 必须写入 acknowledgementHistory');
  assert.equal(committed.notificationHistory.some((entry) => entry.notificationId === p1), false,
    '已 ack 的批次不得误记为 superseded');

  const ackFile = path.join(stateDir, 'task-neko.acks', `${p1}.json`);
  fs.rmSync(ackFile, { force: true }); // 模拟 300s 清理后只剩 state 历史
  const later = await historicalAcknowledgement(statePath, await readDeliveryState(statePath), p1);
  assert.deepEqual(later, { status: 'already_acknowledged', notificationId: p1, nextAfterSequence: d1.event.sequence });

  // 即使 confirm 完全漏看（ack 落在 confirm 之后），worker 也必须在清理 >300s 孤儿 ack 前先写入持久历史
  const orphanId = 'nf-11111111111111111111';
  const orphanFile = path.join(stateDir, 'task-neko.acks', `${orphanId}.json`);
  fs.mkdirSync(path.dirname(orphanFile), { recursive: true });
  fs.writeFileSync(orphanFile, JSON.stringify({ notificationId: orphanId, sequence: 42 }));
  assert.equal(await scan({ now: 1020, ackRetryMs: 50_000 }), null, '无新事件且不超重试窗口时不应产生投递');
  const swept = await readDeliveryState(statePath);
  assert.ok(swept.acknowledgedNotifications.includes(orphanId), '孤儿 ack 清理前必须先落盘到 acknowledgedNotifications');
  assert.ok(swept.acknowledgementHistory.some((entry) => entry.notificationId === orphanId && entry.sequence === 42));
  const oldTime = new Date(Date.now() - 400_000);
  fs.utimesSync(orphanFile, oldTime, oldTime);
  await scan({ now: 1021, ackRetryMs: 50_000 });
  assert.equal(fs.existsSync(orphanFile), false, '超过 300s 的孤儿 ack 在 state 落盘后应已被清理');
  assert.deepEqual(
    await historicalAcknowledgement(statePath, await readDeliveryState(statePath), orphanId),
    { status: 'already_acknowledged', notificationId: orphanId, nextAfterSequence: 42 },
  );

  // delivery 已生成但未 confirm（模拟 worker 崩溃/退出）时：超龄孤儿 ack 文件不得提前删除
  const orphan2Id = 'nf-22222222222222222222';
  const orphan2File = path.join(stateDir, 'task-neko.acks', `${orphan2Id}.json`);
  fs.writeFileSync(orphan2File, JSON.stringify({ notificationId: orphan2Id, sequence: 77 }));
  fs.utimesSync(orphan2File, oldTime, oldTime);
  fs.writeFileSync(path.join(root, 'task', 'task-three-boss@neko.md'), '# Three');
  const unconfirmedDelivery = await scan({ now: 1030, ackRetryMs: 50_000 });
  assert.ok(unconfirmedDelivery, '新任务应产生待确认 delivery');
  assert.equal(fs.existsSync(orphan2File), true, 'delivery 未 confirm 前绝不删除超龄孤儿 ack 文件');
  assert.equal((await readDeliveryState(statePath)).acknowledgedNotifications.includes(orphan2Id), false);
  await unconfirmedDelivery.confirm({ requireAck: true });
  assert.equal(fs.existsSync(orphan2File), false, 'confirm 成功落盘后应完成延迟删除');
  assert.deepEqual(
    await historicalAcknowledgement(statePath, await readDeliveryState(statePath), orphan2Id),
    { status: 'already_acknowledged', notificationId: orphan2Id, nextAfterSequence: 77 },
  );

  const cli = cliFixture(t);
  const cliTask = path.join(cli.root, 'agentTeamWork', 'task');
  const aName = 'task-alpha-boss@neko.md';
  const bName = 'task-beta-boss@neko.md';
  const otherName = 'task-other-boss@puma.md';
  const badRoleName = 'task-wrongrole-puma@neko.md';
  fs.writeFileSync(path.join(cliTask, otherName), '# Other executor');
  fs.writeFileSync(path.join(cliTask, badRoleName), '# Wrong sender');
  fs.writeFileSync(path.join(cliTask, aName), '# Alpha');
  assert.equal(cli.run(['run', '--json', '--no-auto-rearm']).status, 0);
  fs.writeFileSync(path.join(cliTask, bName), '# Beta');
  assert.equal(cli.run(['run', '--json', '--no-auto-rearm']).status, 0);
  const beforeReport = JSON.parse(cli.run(['pending']).stdout);
  assert.equal(beforeReport.remainingActiveTasks.includes(otherName), false, '读取刷新不得混入其他执行者的任务');
  const appendedBefore = beforeReport.events.find((item) => item.action === 'task_appended' && item.name === bName);
  assert.equal(appendedBefore.schedulable, false);

  // 前序交报告后即使不触发 worker 重投（60s 窗口内），读取 pending 也必须立即看到新调度判断
  fs.writeFileSync(path.join(cli.root, 'agentTeamWork', 'report', 'report-alpha-neko@boss.md'), '# Report A');
  const afterReport = JSON.parse(cli.run(['pending']).stdout);
  const appendedAfter = afterReport.events.find((item) => item.action === 'task_appended' && item.name === bName);
  assert.equal(appendedAfter.schedulable, true, 'pending 出口应按当前链状态刷新 schedulable');
  assert.deepEqual(appendedAfter.blockingTasks, []);
  assert.deepEqual(afterReport.actionableTasks, [bName]);
  assert.deepEqual(afterReport.remainingActiveTasks, [aName, bName], '不得混入角色非法或他人执行者任务');
  assert.match(afterReport.actionHint, /无未交报告的前序实现链/);
});

test('status 的 --work-root 解耦身份解析目录与进程 cwd，返回 identityVia/workRoot/waitLease 且只读', (t) => {
  const root = temp(t, 'atw-workroot-status-');
  spawnSync('git', ['init', '-q', root]);
  fs.writeFileSync(path.join(root, 'README.md'), '# workroot\n');
  spawnSync('git', ['add', 'README.md'], { cwd: root });
  spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: root });
  const wt = path.join(path.dirname(root), `${path.basename(root)}-neko`);
  fs.mkdirSync(wt, { recursive: true });
  spawnSync('git', ['worktree', 'add', '--detach', wt, 'HEAD'], { cwd: root });
  // node:test 的 t.after 为 FIFO：该钩子排在 temp() 的 rmSync(root) 之后执行，因此必须兜底直接删 wt，不能依赖 cwd=root。
  t.after(() => {
    try {
      if (fs.existsSync(root)) spawnSync('git', ['worktree', 'remove', '--force', wt], { cwd: root });
    } finally {
      fs.rmSync(wt, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
  const configPath = path.join(root, 'teamwork.config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    agents: [
      { id: 'boss', role: 'coordinator', host: os.hostname() },
      { id: 'neko', role: 'executor', worktree: path.basename(wt) },
    ],
  }));
  fs.writeFileSync(path.join(root, '.teamwork-identity.json'), JSON.stringify({ agent: 'boss' }));
  fs.writeFileSync(path.join(wt, '.teamwork-identity.json'), JSON.stringify({ agent: 'neko' }));
  const stateDir = path.join(root, 'state-no-create');
  const status = (extra) => spawnSync(process.execPath, [
    watchScript, 'status', '--config', configPath, '--state-dir', stateDir, ...extra,
  ], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 60_000 });

  const implicit = status([]);
  assert.equal(implicit.status, 0, implicit.stderr);
  assert.equal(implicit.stderr, '');
  const implicitJson = JSON.parse(implicit.stdout);
  assert.equal(implicitJson.agent, 'boss');
  assert.equal(implicitJson.mode, 'report');
  assert.equal(implicitJson.identityVia, 'identity-file');
  assert.equal(implicitJson.waitLease, null);

  const explicit = status(['--work-root', wt]);
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(explicit.stderr, '');
  const explicitJson = JSON.parse(explicit.stdout);
  assert.equal(explicitJson.agent, 'neko', '--work-root 指定执行者树时即使 cwd 在主仓根也解析为执行者');
  assert.equal(explicitJson.mode, 'task');
  assert.equal(explicitJson.identityVia, 'identity-file');
  assert.equal(fs.realpathSync.native(explicitJson.workRoot), fs.realpathSync.native(wt));
  assert.equal(fs.existsSync(stateDir), false, 'status 查询租约必须只读，不得创建 stateDir 或租约文件');

  assert.equal(status(['--work-root']).status, 1);
  assert.match(status(['--work-root']).stderr, /WATCH_BAD_ARGS/);
  assert.equal(status(['--work-root', path.join(root, 'missing-dir')]).status, 1);
  const removed = spawnSync('git', ['worktree', 'remove', '--force', wt], { cwd: root, encoding: 'utf8' });
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(fs.existsSync(wt), false);
});

test('并发 wait 默认拒绝 WATCH_CONCURRENT_WAIT_ACTIVE，--takeover-wait 使旧 wait 干净退出且不抢通知', { timeout: 60_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atw-wait-lease-test-'));
  spawnSync('git', ['init', '-q', root]);
  const configPath = path.join(root, 'teamwork.config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    agents: [
      { id: 'boss', role: 'coordinator', host: os.hostname() },
      { id: 'neko', role: 'executor' },
      { id: 'puma', role: 'executor' },
    ],
  }));
  fs.mkdirSync(path.join(root, 'agentTeamWork', 'task', 'archive'), { recursive: true });
  fs.mkdirSync(path.join(root, 'agentTeamWork', 'report', 'archive'), { recursive: true });
  const run = (args) => spawnSync(process.execPath, [watchScript, ...args, '--agent', 'neko', '--interval-ms', '100'], {
    cwd: root, encoding: 'utf8', windowsHide: true, timeout: 60_000,
  });
  const stateDir = path.join(root, 'scripts', '.run', 'mailbox-watch');
  const baseArgs = ['--mode', 'task', '--agent', 'neko', '--state-dir', stateDir, '--config', configPath, '--interval-ms', '100', '--json'];
  const children = [];
  // 手工同步清理钩子先注册、删 root 钩子后注册（FIFO 保证先停 worker/wait 再删目录，失败路径也不 EBUSY）
  t.after(() => {
    try { fs.writeFileSync(path.join(stateDir, 'task-neko.stop'), 'cleanup\n'); } catch { /* 已退出 */ }
    for (const item of children) {
      if (item.child.exitCode === null) { try { item.child.kill('SIGKILL'); } catch {} }
    }
    try {
      const lock = JSON.parse(fs.readFileSync(path.join(stateDir, 'task-neko.lock'), 'utf8'));
      if (Number.isInteger(lock.pid) && pidAliveForTest(lock.pid)) process.kill(lock.pid, 'SIGKILL');
    } catch { /* worker 已退出或锁已释放 */ }
  });
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  function pidAliveForTest(pid) {
    try { process.kill(pid, 0); return true; } catch { return false; }
  }
  const spawnWait = (extra) => {
    const child = spawn(process.execPath, [watchScript, 'wait', ...baseArgs, ...extra], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const exited = new Promise((resolve) => child.once('exit', (code) => resolve({ code, stdout, stderr })));
    children.push({ child, exited });
    return { child, exited };
  };

  const w1 = spawnWait([]);
  const deadline = Date.now() + 20_000;
  let leaseSeen = null;
  while (Date.now() < deadline) {
    const st = run(['status']);
    if (st.status === 0) {
      const json = JSON.parse(st.stdout);
      if (json.waitLease?.alive === true && json.waitLease?.pid === w1.child.pid) { leaseSeen = json.waitLease; break; }
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  assert.ok(leaseSeen, '第一条 wait 应落盘活跃租约且 status.waitLease 可见');

  const concurrentRun = spawnSync(process.execPath, [
    watchScript, 'wait', ...baseArgs, '--after-sequence', '0',
  ], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  assert.equal(concurrentRun.status, 1, concurrentRun.stdout + concurrentRun.stderr);
  assert.match(concurrentRun.stderr, /watch_error=WATCH_CONCURRENT_WAIT_ACTIVE/);
  const detailLine = concurrentRun.stderr.split(/\r?\n/).find((line) => line.trim().startsWith('{'));
  assert.equal(JSON.parse(detailLine).existingPid, w1.child.pid);
  assert.equal(w1.child.exitCode, null, '拒绝第二条时不影响第一条 wait');

  const conflictFlags = spawnSync(process.execPath, [
    watchScript, 'wait', ...baseArgs, '--takeover-wait', '--allow-concurrent-wait',
  ], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  assert.equal(conflictFlags.status, 1);
  assert.match(conflictFlags.stderr, /WATCH_BAD_ARGS/);

  const w2 = spawnWait(['--takeover-wait']);
  const firstExit = await Promise.race([
    w1.exited,
    new Promise((resolve) => setTimeout(() => resolve(null), 15_000)),
  ]);
  assert.ok(firstExit, '旧 wait 应在接管后自行退出');
  assert.equal(firstExit.code, 0, firstExit.stderr);
  const firstMsg = JSON.parse(firstExit.stdout.trim());
  assert.deepEqual(firstMsg, { status: 'superseded', reason: 'wait_takeover', agent: 'neko', mode: 'task' });
  assert.equal(w2.child.exitCode, null, '接管成功后新 wait 应继续存活等待');

  fs.writeFileSync(path.join(root, 'agentTeamWork', 'task', 'task-lease-boss@neko.md'), '# Lease task');
  const secondExit = await Promise.race([
    w2.exited,
    new Promise((resolve) => setTimeout(() => resolve(null), 15_000)),
  ]);
  assert.ok(secondExit, '新 wait 应收到接管后的新任务通知并退出');
  assert.equal(secondExit.code, 0, secondExit.stderr);
  const secondEvent = JSON.parse(secondExit.stdout.trim());
  assert.equal(secondEvent.notificationId !== undefined, true, '接管后由新 wait 交付通知');
  assert.ok(secondEvent.events.some((item) => item.name === 'task-lease-boss@neko.md'));
  assert.equal(fs.existsSync(path.join(stateDir, 'task-neko.wait-lease.json')), false, 'wait 退出后租约文件已清理');

  // 6 路同时竞争空信箱租约：必须恰好 1 个 acquire 成功、其余全部在 acquire 阶段拒绝，无一经历「先成功后 superseded」
  const seqNow = JSON.parse(run(['status']).stdout).sequence;
  const raceWaits = Array.from({ length: 6 }, () => spawnWait(['--after-sequence', String(seqNow)]));
  const raceDeadline = Date.now() + 20_000;
  while (Date.now() < raceDeadline) {
    const settledCount = raceWaits.filter((w) => w.child.exitCode !== null).length;
    const anyStillRunning = raceWaits.filter((w) => w.child.exitCode === null).length;
    if (settledCount >= 5 && anyStillRunning >= 1) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  const losers = raceWaits.filter((w) => w.child.exitCode !== null);
  const winners = raceWaits.filter((w) => w.child.exitCode === null);
  for (const loser of losers) {
    const result = await loser.exited;
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /WATCH_CONCURRENT_WAIT_ACTIVE/, '并发失败者只能在 acquire 阶段拒绝');
  }
  assert.equal(winners.length, 1, `租约 acquire 必须原子互斥（应有 1 个持有者，实际 losers=${losers.length}, winners=${winners.length}）`);

  run(['stop']);
  const stopDeadline = Date.now() + 10_000;
  while (Date.now() < stopDeadline) {
    const st = JSON.parse(run(['status']).stdout);
    if (!st.running) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  for (const item of children) {
    if (item.child.exitCode === null) {
      item.child.kill('SIGKILL');
      await Promise.race([item.exited, new Promise((resolve) => setTimeout(resolve, 3_000))]);
    }
  }

  // 非对象 JSON（数组/数字）互斥锁残留不得永久卡死：超 30s 按不可解析残留回收并正常 acquire 租约
  fs.rmSync(path.join(stateDir, 'task-neko.stop'), { force: true });
  const mutexPath = path.join(stateDir, 'task-neko.wait-lease.mutex');
  for (const badPayload of ['[1]', '5']) {
    fs.rmSync(path.join(stateDir, 'task-neko.wait-lease.json'), { force: true });
    fs.writeFileSync(mutexPath, badPayload);
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(mutexPath, past, past);
    const wBad = spawnWait([]);
    let acquired = false;
    const badDeadline = Date.now() + 15_000;
    while (Date.now() < badDeadline) {
      try {
        const lease = JSON.parse(fs.readFileSync(path.join(stateDir, 'task-neko.wait-lease.json'), 'utf8'));
        if (lease.pid === wBad.child.pid) { acquired = true; break; }
      } catch { /* 尚未落盘 */ }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    assert.equal(acquired, true, `非对象互斥锁残留 ${badPayload} 应超期回收并成功 acquire`);
    wBad.child.kill('SIGKILL');
    const badExit = await wBad.exited;
    assert.ok(badExit, '已回收残留锁的 wait 子进程可正常结束');
  }

  // 孤儿 .reclaim. 自恢复：死持有者载体自动清理恢复可用；活持有者载体绝不删除、归还根位期间拒绝入区
  const deadProbe = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(deadProbe.status, 0);
  const deadPid = deadProbe.pid;
  fs.rmSync(path.join(stateDir, 'task-neko.wait-lease.json'), { force: true });
  const deadOrphan = `${mutexPath}.reclaim.${deadPid}.11111111-1111-4111-8111-111111111111`;
  fs.writeFileSync(deadOrphan, JSON.stringify({ pid: deadPid, token: 'dead-holder-orphan', at: Date.now() - 60_000 }));
  const wDeadOrphan = spawnWait([]);
  let deadOrphanAcquired = false;
  const deadOrphanDeadline = Date.now() + 15_000;
  while (Date.now() < deadOrphanDeadline) {
    try {
      const lease = JSON.parse(fs.readFileSync(path.join(stateDir, 'task-neko.wait-lease.json'), 'utf8'));
      if (lease.pid === wDeadOrphan.child.pid) { deadOrphanAcquired = true; break; }
    } catch { /* 尚未落盘 */ }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  assert.equal(deadOrphanAcquired, true, '死持有者孤儿 .reclaim. 应自动清理并恢复 acquire');
  wDeadOrphan.child.kill('SIGKILL');
  await wDeadOrphan.exited;

  // 情形 A：仍处临界区的活孤儿（带 .active 标记）先归还根位、期间不拿租约；外部释放该模拟锁后新 wait 立即恢复 acquire
  fs.rmSync(path.join(stateDir, 'task-neko.wait-lease.json'), { force: true });
  const liveOrphan = `${mutexPath}.reclaim.${process.pid}.22222222-2222-4222-8222-222222222222`;
  const liveMarker = `${mutexPath}.active.${process.pid}.live-holder-orphan`;
  fs.writeFileSync(liveOrphan, JSON.stringify({ pid: process.pid, token: 'live-holder-orphan', at: Date.now() }));
  fs.writeFileSync(liveMarker, JSON.stringify({ pid: process.pid, token: 'live-holder-orphan' }));
  const wLiveOrphan = spawnWait([]);
  const liveOrphanDeadline = Date.now() + 8_000;
  let relinked = false;
  while (Date.now() < liveOrphanDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (!fs.existsSync(liveOrphan)) {
      relinked = (() => {
        try { return JSON.parse(fs.readFileSync(mutexPath, 'utf8')).token === 'live-holder-orphan'; } catch { return false; }
      })();
      if (relinked) break;
    }
  }
  assert.equal(relinked, true, '带 .active 标记的活孤儿 .reclaim. 应成功 link 归还到根锁路径并删除隔离名');
  await new Promise((resolve) => setTimeout(resolve, 300));
  const leaseDuringLive = (() => {
    try { return JSON.parse(fs.readFileSync(path.join(stateDir, 'task-neko.wait-lease.json'), 'utf8')); } catch { return null; }
  })();
  assert.notEqual(leaseDuringLive?.pid, wLiveOrphan.child.pid, '根锁被活持有者 token 占用期间新 wait 不得进入临界区');
  fs.rmSync(mutexPath, { force: true }); // 模拟该活持有者释放根锁
  fs.rmSync(liveMarker, { force: true });
  const afterRelinkAcquire = Date.now() + 15_000;
  let recoveredAfterRelink = false;
  while (Date.now() < afterRelinkAcquire) {
    try {
      const lease = JSON.parse(fs.readFileSync(path.join(stateDir, 'task-neko.wait-lease.json'), 'utf8'));
      if (lease.pid === wLiveOrphan.child.pid) { recoveredAfterRelink = true; break; }
    } catch { /* 尚未落盘 */ }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  assert.equal(recoveredAfterRelink, true, '模拟活持有者释放后新 wait 恢复正常 acquire（互斥未卡死）');
  wLiveOrphan.child.kill('SIGKILL');
  await wLiveOrphan.exited;

  // 情形 B：无 .active 标记的活 pid 僵尸隔离（原进程已退出临界区）不得被复活成僵尸根锁，自动清理后恢复 acquire
  fs.rmSync(path.join(stateDir, 'task-neko.wait-lease.json'), { force: true });
  const zombieOrphan = `${mutexPath}.reclaim.${process.pid}.33333333-3333-4333-8333-333333333333`;
  fs.writeFileSync(zombieOrphan, JSON.stringify({ pid: process.pid, token: 'zombie-no-marker', at: Date.now() - 60_000 }));
  const wZombie = spawnWait([]);
  const zombieDeadline = Date.now() + 15_000;
  let zombieAcquired = false;
  while (Date.now() < zombieDeadline) {
    try {
      const lease = JSON.parse(fs.readFileSync(path.join(stateDir, 'task-neko.wait-lease.json'), 'utf8'));
      if (lease.pid === wZombie.child.pid) { zombieAcquired = true; break; }
    } catch { /* 尚未落盘 */ }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  assert.equal(zombieAcquired, true, '无 .active 标记的僵尸隔离锁不得复活卡死，应清理后正常 acquire');
  wZombie.child.kill('SIGKILL');
  await wZombie.exited;
});

test('撤回报告之后的新普通报告按 new_report 交付不误判 version_regressed；同基名多执行者活跃显式阻断', async (t) => {
  const root = temp(t, 'atw-report-after-cancel-');
  for (const dir of ['task', 'task/archive', 'report', 'report/archive']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  const stateDir = path.join(root, 'state');
  const scanReport = (now) => scanMailboxOnce({
    mode: 'report', agent: 'boss', mailboxRoot: root, stateDir, config, now, ackRetryMs: 50_000,
  });

  const cancelReport = 'report-regime-md-summary-cancel-neko@boss.md';
  const dshReport = 'report-regime-md-summary-puma@boss.md';
  fs.writeFileSync(path.join(root, 'report', cancelReport), '# 取消回执');
  const d1 = await scanReport(1000);
  assert.equal(d1.event.events[0].action, 'cancel_requested');
  await d1.confirm({ requireAck: true });

  fs.renameSync(path.join(root, 'report', cancelReport), path.join(root, 'report', 'archive', cancelReport));
  fs.writeFileSync(path.join(root, 'report', dshReport), '# 新执行者普通报告');
  const d2 = await scanReport(1010);
  assert.ok(d2, 'cancel 报告归档后新执行者报告必须形成投递');
  const items = d2.event.events.filter((item) => item.name === dshReport);
  assert.equal(items.length, 1);
  assert.equal(items[0].action, 'new_report');
  assert.notEqual(items[0].abnormal, true);
  assert.equal(d2.event.events.some((item) => item.action === 'version_regressed'), false);
  const text = formatMailboxEvent(d2.event);
  assert.match(text, /new_report=1/);
  assert.doesNotMatch(text, /action=version_regressed/);

  // 同基名两个不同执行者活跃任务（不同 lifecycle 避开同版本重复）必须判为 blocking 异常
  fs.writeFileSync(path.join(root, 'task', 'task-dual-boss@neko.md'), '# active for neko');
  fs.writeFileSync(path.join(root, 'task', 'task-dual-cancel-boss@puma.md'), '# cancel for puma');
  const collected = collectChains(root, config);
  const dual = collected.chains.find((chain) => chain.base === 'dual');
  assert.equal(dual.status, '异常');
  assert.equal(dual.blocking, true);
  assert.ok(dual.errors.some((message) => message.includes('多个执行者收件人')));

  // cancel 回执尚未归档而并存时：普通 active 报告优先成为投递记录，不被 cancel 排序遮蔽成 null
  const coexistCancel = 'report-coexist-cancel-neko@boss.md';
  const coexistNormal = 'report-coexist-puma@boss.md';
  fs.writeFileSync(path.join(root, 'report', coexistCancel), '# cancel receipt still active');
  const d3 = await scanReport(1020);
  await d3.confirm({ requireAck: true });
  fs.writeFileSync(path.join(root, 'report', coexistNormal), '# normal report arrives before cancel archived');
  const d4 = await scanReport(1030);
  assert.ok(d4, 'cancel 回执未归档时新普通报告也不得被静默吞掉（d4 非 null）');
  assert.ok(d4.event.events.some((item) => item.name === coexistNormal && item.action === 'new_report'));
  await d4.confirm({ requireAck: true });
  fs.renameSync(path.join(root, 'report', coexistNormal), path.join(root, 'report', 'archive', coexistNormal));
  const d5 = await scanReport(1040);
  assert.ok(!d5 || d5.event.events.every((item) => !(item.action === 'cancel_requested' && item.name === coexistCancel)),
    '普通报告归档回退到已通知过的并存 cancel 回执时不得重播 cancel_requested');
});

const wkwScriptsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wkwWatchScript = path.join(wkwScriptsDir, 'mailbox-watch.mjs');
const wkwThreadV7 = '01a2cb88-d06a-7960-8b8c-864dbeaf6afd';
const wkwThreadV4 = '3f2a9c1e-5b7d-4e2f-9a1b-2c3d4e5f6a7b';
const wkwThreadAlt = '4a1b2c3d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';

function wkwNf(suffix) {
  return `nf-${String(suffix).padStart(20, '0')}`;
}

function wkwTemp(t, prefix = 'atw-wake-w-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 }));
  return root;
}

function wkwWriteJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function wkwReadJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function wkwExpectConfigError(raw, pattern) {
  let caught = null;
  try {
    cfgW.validateTeamworkConfig(raw);
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, `应抛配置错误：${JSON.stringify(raw)}`);
  assert.equal(caught instanceof cfgW.TeamworkConfigError, true, `应抛 TeamworkConfigError：${caught?.message}`);
  if (pattern) assert.match(caught.message, pattern);
}

function wkwExecCfg(wake) {
  return { agents: [{ id: 'boss', role: 'coordinator' }, { id: 'neko', role: 'executor', wake }] };
}

function wkwPushWake(extra = {}) {
  return { kind: 'codex-queue', threadId: wkwThreadV7, ...extra };
}

function wkwAckPath(statePath, notificationId) {
  return path.join(path.dirname(statePath), `${path.basename(statePath, '.json')}.acks`, `${notificationId}.json`);
}

function wkwPendingState(notificationId, overrides = {}) {
  return {
    version: 2,
    scope: 'scope-a',
    notifiedSnapshot: { chains: {}, notices: {} },
    pendingNotification: {
      id: notificationId,
      sequence: 1,
      events: [{ action: 'new_task', chain: 'demo' }],
      nextRetryAt: 1000,
    },
    sequence: 1,
    ...overrides,
  };
}

async function wkwAsyncPending(statePath) {
  const state = await snapW.readDeliveryState(statePath);
  const filtered = await snapW.filterAcknowledgedPending(statePath, state);
  return filtered.pendingNotification;
}

function wkwAssign(chain, overrides = {}) {
  return {
    chain,
    version: 'R0v0',
    baseline: null,
    state: 'active',
    file: `/mailbox/task/task-${chain}-boss@codex.md`,
    ...overrides,
  };
}

function wkwEvent(action, chain, overrides = {}) {
  return {
    action,
    kind: action.startsWith('notice') ? 'notice' : 'task',
    chain,
    name: `task-${chain}-boss@codex.md`,
    ...overrides,
  };
}

function wkwWakeEvent(overrides = {}) {
  return {
    notificationId: wkwNf('a1'),
    previousPending: null,
    isRetry: false,
    actionableTasks: [],
    currentAssignments: [],
    events: [],
    freshEvents: [],
    ...overrides,
  };
}

function wkwInflight(notificationId, overrides = {}) {
  return {
    v: 1,
    notificationId,
    agent: 'codex',
    mode: 'task',
    status: 'inflight',
    decisionReason: 'direct',
    spawnAt: 50_000,
    lastSpawnAt: 50_000,
    at: 50_000,
    attemptId: 'att-1',
    pid: 1234,
    rc: null,
    durationMs: null,
    binaryResolved: 'C:/Tools/codex.exe',
    errorCode: null,
    ...overrides,
  };
}

function wkwPutRecord(watchStateDir, notificationId, record) {
  const file = wakeW.wakeRecordPathFor(watchStateDir, notificationId);
  wkwWriteJson(file, record);
  return file;
}

function wkwAuditEntries(watchStateDir) {
  const file = wakeW.wakeAuditPathFor(watchStateDir);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function wkwWakeFixture(t, { wake = wkwPushWake(), extraExecutors = [] } = {}) {
  const root = wkwTemp(t);
  const mailboxRoot = path.join(root, 'mailbox');
  for (const kind of ['task', 'report']) fs.mkdirSync(path.join(mailboxRoot, kind, 'archive'), { recursive: true });
  const watchStateDir = path.join(root, 'state');
  fs.mkdirSync(watchStateDir, { recursive: true });
  const mainRoot = path.join(root, 'repo');
  fs.mkdirSync(mainRoot, { recursive: true });
  const workRoot = path.join(root, 'work');
  fs.mkdirSync(workRoot, { recursive: true });
  const codexHome = path.join(root, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const config = {
    agents: [
      { id: 'boss', role: 'coordinator' },
      { id: 'codex', role: 'executor', wake },
      ...extraExecutors,
    ],
  };
  const fakeBinary = path.join(root, 'fake-codex.exe');
  fs.writeFileSync(fakeBinary, Buffer.concat([Buffer.from('MZ'), Buffer.from([0x90, 0x00, 0x66, 0x61, 0x6b, 0x65])]));
  const threadIds = [wake?.threadId, ...extraExecutors.map((agent) => agent.wake?.threadId)].filter(Boolean);
  if (threadIds.length > 0) {
    fs.writeFileSync(
      path.join(codexHome, 'session_index.jsonl'),
      `${threadIds.map((id) => JSON.stringify({ id })).join('\n')}\n`,
      'utf8',
    );
  }
  const env = { CODEX_HOME: codexHome, PATH: '', ProgramFiles: path.join(root, 'pf-empty'), LOCALAPPDATA: '' };
  const scan = (options = {}) => watchW.scanMailboxOnce({
    mode: 'task', agent: 'codex', mailboxRoot, stateDir: watchStateDir, config, ...options,
  });
  const hookOptions = (agent = 'codex', overrides = {}) => {
    const record = config.agents.find((item) => item.id === agent);
    return {
      config,
      agent,
      mode: 'task',
      mainRoot,
      workRoot,
      watchStateDir,
      stopFilePath: path.join(watchStateDir, `task-${agent}.stop`),
      stateFilePath: path.join(watchStateDir, `task-${agent}.json`),
      watchScriptAbsPosix: wakeW.toPosixPath(wkwWatchScript),
      env,
      homeDir: root,
      platform: process.platform,
      arch: process.arch,
      runner: async () => ({ rc: 0, timedOut: false, durationMs: 5 }),
      ...(record?.wake?.threadId ? { threadId: record.wake.threadId } : {}),
      ...(record?.wake?.binaryPath ? { binaryPath: record.wake.binaryPath } : { binaryPath: fakeBinary }),
      ...overrides,
    };
  };
  return { root, mailboxRoot, watchStateDir, mainRoot, workRoot, codexHome, config, fakeBinary, env, scan, hookOptions };
}

function wkwWriteTask(fx, name, content = '# task\n') {
  const file = path.join(fx.mailboxRoot, 'task', name);
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

function wkwWriteReport(fx, name, content = '# report\n') {
  const file = path.join(fx.mailboxRoot, 'report', name);
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

function wkwArchiveTask(fx, name) {
  fs.renameSync(path.join(fx.mailboxRoot, 'task', name), path.join(fx.mailboxRoot, 'task', 'archive', name));
}

function wkwDirectEvent(chain, notificationId) {
  const name = `task-${chain}-boss@codex.md`;
  const file = `/mailbox/task/${name}`;
  const ev = { action: 'new_task', kind: 'task', chain, name };
  return {
    notificationId,
    sequence: 1,
    mode: 'task',
    agent: 'codex',
    directory: '/mailbox/task',
    isRetry: false,
    previousPending: null,
    freshEvents: [ev],
    fresh: [],
    events: [ev],
    actionableTasks: [name],
    currentAssignments: [{ chain, version: 'R0v0', baseline: null, state: 'active', file }],
  };
}

function wkwFakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.destroyedStdio = [];
  child.stdout.destroy = () => { child.destroyedStdio.push('stdout'); };
  child.stderr.destroy = () => { child.destroyedStdio.push('stderr'); };
  child.killSignals = [];
  child.kill = (signal) => { child.killSignals.push(signal); return true; };
  return child;
}

test('wake 配置：三种 kind 合法、规范化与 WAKE_KIND_META 单一事实源', () => {
  assert.deepEqual(cfgW.WAKE_KIND_META, {
    'session-wait': { category: 'session-wait', waitExpected: true, backend: null },
    'codex-queue': { category: 'push', waitExpected: false, backend: 'codex-queue' },
    'manual-pending': { category: 'manual', waitExpected: false, backend: null },
  });

  const plain = cfgW.validateTeamworkConfig({
    agents: [{ id: 'boss', role: 'coordinator' }, { id: 'neko', role: 'executor' }],
  });
  assert.equal('wake' in plain.agents[0], false);
  assert.deepEqual(plain.agents[1], { id: 'neko', role: 'executor' });
  assert.equal(Object.prototype.hasOwnProperty.call(plain.agents[1], 'wake'), false);
  assert.deepEqual(plain, cfgW.validateTeamworkConfig({
    agents: [{ id: 'boss', role: 'coordinator' }, { id: 'neko', role: 'executor' }],
  }));

  const sessionWait = cfgW.validateTeamworkConfig({
    agents: [
      { id: 'boss', role: 'coordinator', wake: { kind: 'session-wait' } },
      { id: 'neko', role: 'executor', wake: { kind: 'session-wait' } },
    ],
  });
  assert.deepEqual(sessionWait.agents[0].wake, { kind: 'session-wait' });
  assert.deepEqual(sessionWait.agents[1].wake, { kind: 'session-wait' });

  const omittedKind = cfgW.validateTeamworkConfig({
    agents: [
      { id: 'boss', role: 'coordinator' },
      { id: 'neko', role: 'executor', wake: { $comment: '省略 kind 视为 session-wait' } },
    ],
  });
  assert.deepEqual(omittedKind.agents[1].wake, { kind: 'session-wait' });

  const manual = cfgW.validateTeamworkConfig({
    agents: [
      { id: 'boss', role: 'coordinator', wake: { kind: 'manual-pending' } },
      { id: 'neko', role: 'executor', wake: { kind: 'manual-pending' } },
    ],
  });
  assert.deepEqual(manual.agents[0].wake, { kind: 'manual-pending' });
  assert.deepEqual(manual.agents[1].wake, { kind: 'manual-pending' });

  const push = cfgW.validateTeamworkConfig(wkwExecCfg({
    kind: 'codex-queue',
    threadId: wkwThreadV7.toUpperCase(),
    binaryPath: '',
    extraArgs: [],
  }));
  assert.deepEqual(push.agents[1].wake, {
    kind: 'codex-queue',
    threadId: wkwThreadV7,
    timeoutMs: 15000,
    minIntervalMs: 10000,
  });
  assert.deepEqual(Object.keys(push.agents[1].wake), ['kind', 'threadId', 'timeoutMs', 'minIntervalMs']);
  assert.equal('binaryPath' in push.agents[1].wake, false);
  assert.equal('extraArgs' in push.agents[1].wake, false);

  for (const threadId of [wkwThreadV4, wkwThreadV7]) {
    const cfg = cfgW.validateTeamworkConfig(wkwExecCfg({ kind: 'codex-queue', threadId }));
    assert.equal(cfg.agents[1].wake.threadId, threadId);
  }
  const boundaries = cfgW.validateTeamworkConfig(wkwExecCfg({
    kind: 'codex-queue',
    threadId: wkwThreadV4,
    extraArgs: ['--resume'],
    timeoutMs: 30000,
    minIntervalMs: 60000,
  }));
  assert.deepEqual(boundaries.agents[1].wake, {
    kind: 'codex-queue',
    threadId: wkwThreadV4,
    extraArgs: ['--resume'],
    timeoutMs: 30000,
    minIntervalMs: 60000,
  });
  const lowerBoundary = cfgW.validateTeamworkConfig(wkwExecCfg({
    kind: 'codex-queue', threadId: wkwThreadV7, timeoutMs: 1000, minIntervalMs: 0,
  }));
  assert.equal(lowerBoundary.agents[1].wake.timeoutMs, 1000);
  assert.equal(lowerBoundary.agents[1].wake.minIntervalMs, 0);

  for (const binaryPath of ['C:/Tools/codex.exe', 'C:\\Tools\\codex.exe', '\\\\server\\share\\codex.exe', '/usr/local/bin/codex']) {
    const cfg = cfgW.validateTeamworkConfig(wkwExecCfg({ kind: 'codex-queue', threadId: wkwThreadV7, binaryPath }));
    assert.equal(cfg.agents[1].wake.binaryPath, binaryPath);
  }
});

test('wake 配置：抛错矩阵（键/角色/kind/threadId 全仓重复/binaryPath/extraArgs/数值越界）', () => {
  wkwExpectConfigError(wkwExecCfg({ kind: 'session-wait', foo: 1 }), /未知字段/);
  wkwExpectConfigError(wkwExecCfg({ kind: 'codex-queue', threadId: wkwThreadV7, foo: 1 }), /未知字段/);
  wkwExpectConfigError(wkwExecCfg({ kind: 'codex-push' }), /kind 必须是/);
  wkwExpectConfigError(wkwExecCfg('codex-queue'), /必须是对象/);
  wkwExpectConfigError(wkwExecCfg([]), /必须是对象/);
  wkwExpectConfigError({ agents: [{ id: 'boss', role: 'coordinator' }, { id: 'neko', role: 'executor', wake: null }] }, /必须是对象/);

  for (const kind of ['session-wait', 'manual-pending']) {
    wkwExpectConfigError(wkwExecCfg({ kind, threadId: wkwThreadV7 }), /仅允许 kind/);
    wkwExpectConfigError(wkwExecCfg({ kind, binaryPath: '/usr/local/bin/codex' }), /仅允许 kind/);
    wkwExpectConfigError(wkwExecCfg({ kind, timeoutMs: 5000 }), /仅允许 kind/);
    wkwExpectConfigError(wkwExecCfg({ kind, minIntervalMs: 0 }), /仅允许 kind/);
  }

  for (const wake of [{ kind: 'session-wait' }, { kind: 'codex-queue', threadId: wkwThreadV7 }]) {
    wkwExpectConfigError({
      agents: [{ id: 'boss', role: 'coordinator' }, { id: 'sub', role: 'subagent', wake }],
    }, /subagent 禁止声明 wake/);
  }
  wkwExpectConfigError({
    agents: [{ id: 'boss', role: 'coordinator', wake: { kind: 'codex-queue', threadId: wkwThreadV7 } }],
  }, /codex-queue 仅允许 role=executor/);

  wkwExpectConfigError(wkwExecCfg({ kind: 'codex-queue' }), /threadId/);
  wkwExpectConfigError(wkwExecCfg({ kind: 'codex-queue', threadId: 'not-a-uuid' }), /threadId/);
  wkwExpectConfigError(wkwExecCfg({ kind: 'codex-queue', threadId: '01a2cb88-d06a-7960-8b8c-864dbeaf6af' }), /threadId/);

  wkwExpectConfigError({
    agents: [
      { id: 'boss', role: 'coordinator' },
      { id: 'neko', role: 'executor', wake: { kind: 'codex-queue', threadId: wkwThreadV7 } },
      { id: 'puma', role: 'executor', wake: { kind: 'codex-queue', threadId: wkwThreadV7.toUpperCase() } },
    ],
  }, /全仓重复/);

  wkwExpectConfigError({
    machines: [
      {
        id: 'm1',
        host: 'h1',
        agents: [
          { id: 'boss1', role: 'coordinator' },
          { id: 'neko', role: 'executor', wake: { kind: 'codex-queue', threadId: wkwThreadV7 } },
        ],
      },
      {
        id: 'm2',
        host: 'h2',
        agents: [
          { id: 'boss2', role: 'coordinator' },
          { id: 'puma', role: 'executor', wake: { kind: 'codex-queue', threadId: wkwThreadV7.toUpperCase() } },
        ],
      },
    ],
  }, /全仓重复/);
  const federatedOk = cfgW.validateTeamworkConfig({
    machines: [
      {
        id: 'm1',
        host: 'h1',
        agents: [
          { id: 'boss1', role: 'coordinator' },
          { id: 'neko', role: 'executor', wake: { kind: 'codex-queue', threadId: wkwThreadV7 } },
        ],
      },
      {
        id: 'm2',
        host: 'h2',
        agents: [
          { id: 'boss2', role: 'coordinator' },
          { id: 'puma', role: 'executor', wake: { kind: 'codex-queue', threadId: wkwThreadV4 } },
        ],
      },
    ],
  });
  assert.equal(federatedOk.machines[1].agents[1].wake.threadId, wkwThreadV4);

  for (const binaryPath of [
    'codex.exe',
    './tools/codex.exe',
    'tools\\codex.exe',
    'C:/tools/\u0001codex.exe',
    'C:/tools/\u0000codex.exe',
    'C:/tools/codex.cmd',
    'C:/tools/CODEX.CMD',
    'C:/tools/codex.BAT',
    'C:/tools/codex.ps1',
    '/usr/bin/codex.CMD',
    123,
  ]) {
    wkwExpectConfigError(wkwExecCfg({ kind: 'codex-queue', threadId: wkwThreadV7, binaryPath }), /binaryPath/);
  }

  for (const extraArgs of [
    ['--thread'],
    ['--thread=abc'],
    ['--message'],
    ['--message=hi'],
    ['-t'],
    ['-m'],
    ['-t=1'],
    ['-m=2'],
    ['--'],
    [''],
    ['--resume\0x'],
    [123],
    ['--resume', null],
  ]) {
    wkwExpectConfigError(wkwExecCfg({ kind: 'codex-queue', threadId: wkwThreadV7, extraArgs }), /extraArgs/);
  }

  for (const timeoutMs of [999, 30001, 1500.5, '15000']) {
    wkwExpectConfigError(wkwExecCfg({ kind: 'codex-queue', threadId: wkwThreadV7, timeoutMs }), /timeoutMs/);
  }
  for (const minIntervalMs of [-1, 60001, 1.5, '1000']) {
    wkwExpectConfigError(wkwExecCfg({ kind: 'codex-queue', threadId: wkwThreadV7, minIntervalMs }), /minIntervalMs/);
  }
});

test('resolveWakeKind / resolveWaitExpected：task 与 report 口径、subagent 与未知身份安全回退', () => {
  const config = cfgW.validateTeamworkConfig({
    agents: [
      { id: 'boss', role: 'coordinator', wake: { kind: 'manual-pending' } },
      { id: 'codex', role: 'executor', wake: { kind: 'codex-queue', threadId: wkwThreadV7 } },
      { id: 'manual', role: 'executor', wake: { kind: 'manual-pending' } },
      { id: 'neko', role: 'executor' },
      { id: 'sw', role: 'executor', wake: { kind: 'session-wait' } },
    ],
  });
  assert.equal(cfgW.resolveWakeKind(config, 'task', 'codex'), 'codex-queue');
  assert.equal(cfgW.resolveWaitExpected(config, 'task', 'codex'), false);
  assert.equal(cfgW.resolveWakeKind(config, 'report', 'codex'), 'session-wait');
  assert.equal(cfgW.resolveWaitExpected(config, 'report', 'codex'), true);
  assert.equal(cfgW.resolveWakeKind(config, 'task', 'manual'), 'manual-pending');
  assert.equal(cfgW.resolveWaitExpected(config, 'task', 'manual'), false);
  assert.equal(cfgW.resolveWakeKind(config, 'task', 'neko'), 'session-wait');
  assert.equal(cfgW.resolveWaitExpected(config, 'task', 'neko'), true);
  assert.equal(cfgW.resolveWakeKind(config, 'task', 'sw'), 'session-wait');
  assert.equal(cfgW.resolveWaitExpected(config, 'task', 'sw'), true);
  assert.equal(cfgW.resolveWakeKind(config, 'task', 'boss'), 'session-wait');
  assert.equal(cfgW.resolveWaitExpected(config, 'task', 'boss'), true);
  assert.equal(cfgW.resolveWakeKind(config, 'report', 'boss'), 'manual-pending');
  assert.equal(cfgW.resolveWaitExpected(config, 'report', 'boss'), false);

  const coordSessionWait = cfgW.validateTeamworkConfig({
    agents: [{ id: 'boss', role: 'coordinator', wake: { kind: 'session-wait' } }],
  });
  assert.equal(cfgW.resolveWakeKind(coordSessionWait, 'report', 'boss'), 'session-wait');
  assert.equal(cfgW.resolveWaitExpected(coordSessionWait, 'report', 'boss'), true);

  const coordUndeclared = cfgW.validateTeamworkConfig({
    agents: [{ id: 'boss', role: 'coordinator' }],
  });
  assert.equal(cfgW.resolveWakeKind(coordUndeclared, 'report', 'boss'), 'session-wait');
  assert.equal(cfgW.resolveWaitExpected(coordUndeclared, 'report', 'boss'), true);

  const rawCfg = {
    agents: [
      { id: 'boss', role: 'coordinator', wake: { kind: 'codex-queue' } },
      { id: 'sub', role: 'subagent', wake: { kind: 'manual-pending' } },
    ],
  };
  assert.equal(cfgW.resolveWakeKind(rawCfg, 'report', 'boss'), 'session-wait');
  assert.equal(cfgW.resolveWaitExpected(rawCfg, 'report', 'boss'), true);
  assert.equal(cfgW.resolveWakeKind(rawCfg, 'task', 'sub'), 'session-wait');
  assert.equal(cfgW.resolveWaitExpected(rawCfg, 'task', 'sub'), true);
  assert.equal(cfgW.resolveWakeKind(rawCfg, 'report', 'sub'), 'session-wait');
  assert.equal(cfgW.resolveWakeKind(rawCfg, 'task', 'ghost'), 'session-wait');
  assert.equal(cfgW.resolveWaitExpected(rawCfg, 'task', 'ghost'), true);
  assert.equal(cfgW.resolveWakeKind(rawCfg, 'unknown-mode', 'boss'), 'session-wait');
  assert.equal(cfgW.resolveWaitExpected(rawCfg, 'unknown-mode', 'boss'), true);
  assert.equal(cfgW.resolveWakeKind(null, 'task', 'codex'), 'session-wait');
  assert.equal(cfgW.resolveWaitExpected(null, 'task', 'codex'), true);
});

test('readPendingStateSync：与异步对拍（ENOENT/legacy/未 ack/有效 ack 不改磁盘）+ 同步实现守卫', async (t) => {
  const fn = snapW.readPendingStateSync;
  assert.equal(typeof fn, 'function');
  assert.equal(/\bawait\b/.test(fn.toString()), false, 'readPendingStateSync 不得含 await');

  const root = wkwTemp(t);
  const missingPath = path.join(root, 'missing', 'task-neko.json');
  const syncMissing = fn(missingPath);
  assert.equal(syncMissing instanceof Promise, false);
  assert.equal(typeof syncMissing?.then, 'undefined');
  assert.equal(syncMissing.version, 2);
  assert.equal(syncMissing.pendingNotification, null);
  assert.equal(syncMissing.sequence, 0);
  assert.equal(await wkwAsyncPending(missingPath), null);

  const legacyPath = path.join(root, 'legacy', 'task-neko.json');
  wkwWriteJson(legacyPath, { version: 1, files: ['task-demo-boss@neko.md'] });
  assert.equal(fn(legacyPath).pendingNotification, null);
  assert.equal(await wkwAsyncPending(legacyPath), null);

  const id = wkwNf('0123456789abcdef0123');
  const pendingPath = path.join(root, 'pending', 'task-neko.json');
  wkwWriteJson(pendingPath, wkwPendingState(id));
  const syncPending = fn(pendingPath);
  const asyncPending = await wkwAsyncPending(pendingPath);
  assert.equal(syncPending.pendingNotification.id, id);
  assert.deepEqual(syncPending.pendingNotification, asyncPending);

  const ackPath = wkwAckPath(pendingPath, id);
  wkwWriteJson(ackPath, { notificationId: id, sequence: 1 });
  const beforeBytes = fs.readFileSync(pendingPath);
  assert.equal(fn(pendingPath).pendingNotification, null);
  assert.equal(await wkwAsyncPending(pendingPath), null);
  assert.equal(Buffer.compare(fs.readFileSync(pendingPath), beforeBytes), 0, '只读出口不得修改磁盘 state');
  assert.equal(fs.existsSync(ackPath), true, '只读出口不得删除 ack 文件');

  const watchSrc = fs.readFileSync(wkwWatchScript, 'utf8');
  assert.equal(
    watchSrc.split('next: ensureNextHint(sequence, pendingId, pendingSequence)').length - 1,
    1,
    'next 只应由 ensureReport 统一生成，避免多处重复字面量',
  );
});

test('readPendingStateSync：异常对拍（损坏 ack/不匹配/ack 目录/state 读错/坏 JSON/坏 schema）', async (t) => {
  const root = wkwTemp(t);
  const id = wkwNf('0123456789abcdef0123');
  const make = (label, pendingId = id) => {
    const statePath = path.join(root, label, 'task-neko.json');
    wkwWriteJson(statePath, wkwPendingState(pendingId));
    return statePath;
  };
  const bothErrors = async (statePath) => {
    let syncErr = null;
    let asyncErr = null;
    try { snapW.readPendingStateSync(statePath); } catch (error) { syncErr = error; }
    try { await wkwAsyncPending(statePath); } catch (error) { asyncErr = error; }
    assert.ok(syncErr, '同步侧应抛错');
    assert.ok(asyncErr, '异步侧应抛错');
    return { syncErr, asyncErr };
  };

  const corruptPath = make('corrupt-ack');
  fs.mkdirSync(path.dirname(wkwAckPath(corruptPath, id)), { recursive: true });
  fs.writeFileSync(wkwAckPath(corruptPath, id), '{half', 'utf8');
  let pair = await bothErrors(corruptPath);
  assert.equal(pair.syncErr.code, 'WATCH_ACK_CORRUPT');
  assert.equal(pair.asyncErr.code, 'WATCH_ACK_CORRUPT');

  const mismatchPath = make('mismatch-ack');
  wkwWriteJson(wkwAckPath(mismatchPath, id), { notificationId: wkwNf('ff') });
  pair = await bothErrors(mismatchPath);
  assert.equal(pair.syncErr.code, 'WATCH_ACK_MISMATCH');
  assert.equal(pair.asyncErr.code, 'WATCH_ACK_MISMATCH');

  const ackDirPath = make('ack-dir');
  fs.mkdirSync(wkwAckPath(ackDirPath, id), { recursive: true });
  pair = await bothErrors(ackDirPath);
  assert.equal(pair.syncErr.code, 'WATCH_ACK_CORRUPT');
  assert.equal(pair.asyncErr.code, 'WATCH_ACK_CORRUPT');

  const stateDirPath = path.join(root, 'state-dir', 'task-neko.json');
  fs.mkdirSync(stateDirPath, { recursive: true });
  pair = await bothErrors(stateDirPath);
  assert.ok(typeof pair.syncErr.code === 'string' && pair.syncErr.code.length > 0, `state 目录读错应保留原始 errno：${pair.syncErr.code}`);
  assert.equal(pair.syncErr.code, pair.asyncErr.code);

  const badJsonPath = make('bad-json');
  fs.writeFileSync(badJsonPath, '{half', 'utf8');
  pair = await bothErrors(badJsonPath);
  assert.equal(pair.syncErr.code ?? 'WATCH_STATE_CORRUPT', 'WATCH_STATE_CORRUPT');
  assert.equal(
    pair.syncErr.code ?? 'WATCH_STATE_CORRUPT',
    pair.asyncErr.code ?? 'WATCH_STATE_CORRUPT',
  );

  const badSchemaPath = make('bad-schema');
  fs.writeFileSync(badSchemaPath, JSON.stringify({ version: 2, scope: 'x' }), 'utf8');
  pair = await bothErrors(badSchemaPath);
  assert.equal(pair.syncErr.code ?? 'WATCH_STATE_CORRUPT', 'WATCH_STATE_CORRUPT');
  assert.equal(
    pair.syncErr.code ?? 'WATCH_STATE_CORRUPT',
    pair.asyncErr.code ?? 'WATCH_STATE_CORRUPT',
  );
});

test('hasHandledRecord 与 mergeLastSpawnAt 矩阵', () => {
  const now = 1_000_000;
  const timeoutMs = 15_000;
  assert.equal(wakeW.hasHandledRecord({ status: 'ok' }, now, timeoutMs), true);
  assert.equal(wakeW.hasHandledRecord({ status: 'skip' }, now, timeoutMs), true);
  assert.equal(wakeW.hasHandledRecord({ status: 'failed' }, now, timeoutMs), false);
  assert.equal(wakeW.hasHandledRecord({ status: 'inflight', spawnAt: now - timeoutMs - wakeW.WAKE_INFLIGHT_GRACE_MS }, now, timeoutMs), true);
  assert.equal(wakeW.hasHandledRecord({ status: 'inflight', spawnAt: now - timeoutMs - wakeW.WAKE_INFLIGHT_GRACE_MS - 1 }, now, timeoutMs), false);
  assert.equal(wakeW.hasHandledRecord({ status: 'inflight', spawnAt: now }, now, timeoutMs), true);
  assert.equal(wakeW.hasHandledRecord({ status: 'inflight' }, now, timeoutMs), false);
  assert.equal(wakeW.hasHandledRecord({ status: 'inflight', spawnAt: '100' }, now, timeoutMs), false);
  assert.equal(wakeW.hasHandledRecord({ status: 'inflight', spawnAt: Number.NaN }, now, timeoutMs), false);
  assert.equal(wakeW.hasHandledRecord({ status: 'other' }, now, timeoutMs), false);
  assert.equal(wakeW.hasHandledRecord({}, now, timeoutMs), false);
  assert.equal(wakeW.hasHandledRecord(null, now, timeoutMs), false);
  assert.equal(wakeW.hasHandledRecord(undefined, now, timeoutMs), false);
  assert.equal(wakeW.hasHandledRecord([], now, timeoutMs), false);
  assert.equal(wakeW.hasHandledRecord('ok', now, timeoutMs), false);

  assert.equal(wakeW.mergeLastSpawnAt({ lastSpawnAt: 500, spawnAt: 300 }, 400), 500);
  assert.equal(wakeW.mergeLastSpawnAt({ spawnAt: 300 }, 700), 700);
  assert.equal(wakeW.mergeLastSpawnAt({ lastSpawnAt: null, spawnAt: 'x' }, 250), 250);
  assert.equal(wakeW.mergeLastSpawnAt(null, 123), 123);
  assert.equal(wakeW.mergeLastSpawnAt(null, null), null);
  assert.equal(wakeW.mergeLastSpawnAt({ lastSpawnAt: Number.NaN, spawnAt: Infinity }, undefined), null);
  assert.equal(wakeW.mergeLastSpawnAt({}, null), null);
  assert.equal(wakeW.mergeLastSpawnAt([], 55), 55);
  assert.equal(wakeW.mergeLastSpawnAt({ lastSpawnAt: 900 }, null), 900);
});

test('decideAutoWake：直接开工 action 矩阵、多条合并与非触发事件 skip', () => {
  const now = 1_000_000;
  for (const action of ['new_task', 'task_rework', 'task_reopened', 'task_appended']) {
    const assign = wkwAssign('beta');
    const extra = action === 'task_appended' ? { schedulable: true } : {};
    const ev = wkwEvent(action, 'beta', extra);
    const event = wkwWakeEvent({
      actionableTasks: ['task-beta-boss@codex.md'],
      currentAssignments: [assign],
      events: [ev],
      freshEvents: [ev],
    });
    const d = wakeW.decideAutoWake({ event, suppressionEntries: [], now });
    assert.equal(d.decision, 'push', action);
    assert.equal(d.reason, 'direct', action);
    assert.deepEqual(d.targetFiles, [assign.file], action);
    assert.deepEqual(d.nextSuppressionEntries, [], action);
  }

  const beta = wkwAssign('beta');
  const gamma = wkwAssign('gamma');
  const evBeta = wkwEvent('new_task', 'beta');
  const evGamma = wkwEvent('task_rework', 'gamma');
  const merged = wakeW.decideAutoWake({
    event: wkwWakeEvent({
      actionableTasks: ['task-beta-boss@codex.md', 'task-gamma-boss@codex.md'],
      currentAssignments: [beta, gamma],
      events: [evBeta, evGamma],
      freshEvents: [evBeta, evGamma],
    }),
    suppressionEntries: [],
    now,
  });
  assert.equal(merged.decision, 'push');
  assert.equal(merged.reason, 'direct');
  assert.deepEqual(merged.targetFiles, [beta.file, gamma.file]);

  const delta = wkwAssign('delta');
  const evUpdated = wkwEvent('task_updated', 'delta');
  const updatedNotActionable = wakeW.decideAutoWake({
    event: wkwWakeEvent({
      actionableTasks: [],
      currentAssignments: [delta],
      events: [evUpdated],
      freshEvents: [evUpdated],
    }),
    suppressionEntries: [],
    now,
  });
  assert.equal(updatedNotActionable.decision, 'push');
  assert.equal(updatedNotActionable.reason, 'direct');
  assert.deepEqual(updatedNotActionable.targetFiles, [delta.file]);

  const updatedActionable = wakeW.decideAutoWake({
    event: wkwWakeEvent({
      actionableTasks: ['task-delta-boss@codex.md'],
      currentAssignments: [delta],
      events: [evUpdated],
      freshEvents: [evUpdated],
    }),
    suppressionEntries: [],
    now,
  });
  assert.equal(updatedActionable.decision, 'push');
  assert.deepEqual(updatedActionable.targetFiles, [delta.file]);

  const cancelled = wkwAssign('delta', { state: 'cancel_requested' });
  const cancelledUpdated = wakeW.decideAutoWake({
    event: wkwWakeEvent({
      actionableTasks: ['task-delta-boss@codex.md'],
      currentAssignments: [cancelled],
      events: [evUpdated],
      freshEvents: [evUpdated],
    }),
    suppressionEntries: [],
    now,
  });
  assert.equal(cancelledUpdated.decision, 'skip');

  const reviewAssign = wkwAssign('review');
  const evReview = wkwEvent('new_task', 'review');
  const reviewNotActionable = wakeW.decideAutoWake({
    event: wkwWakeEvent({
      actionableTasks: [],
      currentAssignments: [reviewAssign],
      events: [evReview],
      freshEvents: [evReview],
    }),
    suppressionEntries: [],
    now,
  });
  assert.equal(reviewNotActionable.decision, 'skip');
  assert.equal(reviewNotActionable.reason, 'no_actionable_event');

  for (const action of ['notice_added', 'report_archived', 'mailbox_problem', 'task_archived', 'mutated_without_version_bump']) {
    const assign = wkwAssign('other');
    const ev = { action, kind: 'task', chain: 'other', name: 'task-other-boss@codex.md' };
    const d = wakeW.decideAutoWake({
      event: wkwWakeEvent({
        actionableTasks: ['task-other-boss@codex.md'],
        currentAssignments: [assign],
        events: [ev],
        freshEvents: [ev],
      }),
      suppressionEntries: [],
      now,
    });
    assert.equal(d.decision, 'skip', action);
    assert.equal(d.reason, 'no_actionable_event', action);
    assert.deepEqual(d.targetFiles, [], action);
    assert.deepEqual(d.nextSuppressionEntries, [], action);
  }
});

test('decideAutoWake：排队压制（task_appended schedulable:false）与 task_updated 阻塞不误推', () => {
  const now = 2_000_000;
  const aFile = 'task-alpha-boss@codex.md';
  const bFile = 'task-beta-boss@codex.md';
  const cFile = 'task-gamma-boss@codex.md';
  const a = wkwAssign('alpha');
  const b = wkwAssign('beta');
  const c = wkwAssign('gamma');

  const appendB = wkwEvent('task_appended', 'beta', { schedulable: false, blockingChains: ['alpha'] });
  const appended = wakeW.decideAutoWake({
    event: wkwWakeEvent({
      actionableTasks: [aFile, bFile],
      currentAssignments: [a, b],
      events: [appendB],
      freshEvents: [appendB],
    }),
    suppressionEntries: [],
    now,
  });
  assert.equal(appended.decision, 'skip');
  assert.equal(appended.reason, 'no_actionable_event');
  assert.deepEqual(appended.targetFiles, []);
  assert.deepEqual(appended.nextSuppressionEntries, [{ chain: 'beta', blockingChains: ['alpha'], suppressedAt: now }]);

  const supB = [{ chain: 'beta', blockingChains: ['alpha'], suppressedAt: 1 }];
  const updB = wkwEvent('task_updated', 'beta');
  const blockedUpdate = wakeW.decideAutoWake({
    event: wkwWakeEvent({
      actionableTasks: [aFile, bFile],
      currentAssignments: [a, b],
      events: [updB],
      freshEvents: [updB],
    }),
    suppressionEntries: supB,
    now,
  });
  assert.equal(blockedUpdate.decision, 'skip');
  assert.deepEqual(blockedUpdate.nextSuppressionEntries, [{ chain: 'beta', blockingChains: ['alpha'], suppressedAt: 1 }]);

  const updC = wkwEvent('task_updated', 'gamma');
  const independent = wakeW.decideAutoWake({
    event: wkwWakeEvent({
      actionableTasks: [aFile, bFile],
      currentAssignments: [a, b, c],
      events: [updB, updC],
      freshEvents: [updB, updC],
    }),
    suppressionEntries: supB,
    now,
  });
  assert.equal(independent.decision, 'push');
  assert.equal(independent.reason, 'direct');
  assert.deepEqual(independent.targetFiles, [c.file]);
  assert.deepEqual(independent.nextSuppressionEntries, [{ chain: 'beta', blockingChains: ['alpha'], suppressedAt: 1 }]);

  const dropped = wakeW.decideAutoWake({
    event: wkwWakeEvent({
      actionableTasks: [],
      currentAssignments: [a],
      events: [],
      freshEvents: [],
    }),
    suppressionEntries: [
      { chain: 'alpha', blockingChains: ['x'], suppressedAt: 5 },
      { chain: 'beta', blockingChains: ['alpha'], suppressedAt: 6 },
    ],
    now,
  });
  assert.equal(dropped.decision, 'skip');
  assert.deepEqual(dropped.nextSuppressionEntries, []);

  const aCancelled = wkwAssign('alpha', { state: 'cancel_requested' });
  const releasedByCancel = wakeW.decideAutoWake({
    event: wkwWakeEvent({
      actionableTasks: [bFile],
      currentAssignments: [aCancelled, b],
      events: [updB],
      freshEvents: [updB],
    }),
    suppressionEntries: supB,
    now,
  });
  assert.equal(releasedByCancel.decision, 'push');
  assert.equal(releasedByCancel.reason, 'direct');
  assert.deepEqual(releasedByCancel.targetFiles, [b.file]);
  assert.deepEqual(releasedByCancel.nextSuppressionEntries, []);
  assert.equal(cFile.includes('gamma'), true);
});

test('decideAutoWake：handoff 硬前提矩阵（notice/无关归档/追加/归档/撤回/vanished/双阻塞）', () => {
  const now = 3_000_000;
  const bFile = 'task-beta-boss@codex.md';
  const a = wkwAssign('alpha');
  const b = wkwAssign('beta');
  const c = wkwAssign('gamma');
  const dAssign = wkwAssign('delta');
  const supB = (blocking = ['alpha']) => [{ chain: 'beta', blockingChains: blocking, suppressedAt: 7 }];
  const baseEvent = (events, overrides = {}) => wkwWakeEvent({
    actionableTasks: [bFile],
    currentAssignments: [a, b, c, dAssign],
    events,
    freshEvents: events,
    ...overrides,
  });

  const notice = { action: 'notice_added', kind: 'notice', chain: 'notice-1', name: 'task-alpha-boss@codex-notice.md' };
  let d = wakeW.decideAutoWake({ event: baseEvent([notice]), suppressionEntries: supB(), now });
  assert.equal(d.decision, 'skip');
  assert.deepEqual(d.nextSuppressionEntries, supB());

  const archivedDelta = wkwEvent('task_archived', 'delta');
  d = wakeW.decideAutoWake({ event: baseEvent([archivedDelta]), suppressionEntries: supB(), now });
  assert.equal(d.decision, 'skip');
  assert.deepEqual(d.nextSuppressionEntries, supB());

  const appendC = wkwEvent('task_appended', 'gamma', { schedulable: false, blockingChains: ['beta'] });
  d = wakeW.decideAutoWake({
    event: baseEvent([appendC], { actionableTasks: [bFile, 'task-gamma-boss@codex.md'] }),
    suppressionEntries: supB(),
    now,
  });
  assert.equal(d.decision, 'skip');
  assert.deepEqual(d.nextSuppressionEntries.map((entry) => entry.chain).sort(), ['beta', 'gamma']);
  assert.equal(d.nextSuppressionEntries.find((entry) => entry.chain === 'beta').blockingChains.join(','), 'alpha');

  const archivedA = wkwEvent('task_archived', 'alpha');
  d = wakeW.decideAutoWake({ event: baseEvent([archivedA]), suppressionEntries: supB(), now });
  assert.equal(d.decision, 'push');
  assert.equal(d.reason, 'handoff');
  assert.deepEqual(d.targetFiles, [b.file]);
  assert.deepEqual(d.nextSuppressionEntries, []);
  const afterHandoffSupp = d.nextSuppressionEntries;

  const cancelA = wkwEvent('cancel_requested', 'alpha');
  d = wakeW.decideAutoWake({
    event: baseEvent([cancelA], { currentAssignments: [wkwAssign('alpha', { state: 'cancel_requested' }), b, c, dAssign] }),
    suppressionEntries: supB(),
    now,
  });
  assert.equal(d.decision, 'push');
  assert.equal(d.reason, 'handoff');
  assert.deepEqual(d.targetFiles, [b.file]);
  assert.deepEqual(d.nextSuppressionEntries, []);

  d = wakeW.decideAutoWake({
    event: baseEvent([wkwEvent('task_archived', 'delta'), wkwEvent('task_archived', 'epsilon')]),
    suppressionEntries: afterHandoffSupp,
    now,
  });
  assert.equal(d.decision, 'skip');
  assert.deepEqual(d.targetFiles, []);

  d = wakeW.decideAutoWake({
    event: baseEvent([wkwEvent('task_archived', 'gamma')]),
    suppressionEntries: [],
    now,
  });
  assert.equal(d.decision, 'skip');
  assert.deepEqual(d.targetFiles, []);

  d = wakeW.decideAutoWake({
    event: baseEvent([wkwEvent('task_vanished', 'alpha', { abnormal: true })]),
    suppressionEntries: supB(),
    now,
  });
  assert.equal(d.decision, 'skip');
  assert.deepEqual(d.targetFiles, []);
  assert.deepEqual(d.nextSuppressionEntries, supB());

  const twoBlockers = supB(['alpha', 'delta']);
  d = wakeW.decideAutoWake({
    event: baseEvent([archivedA], { actionableTasks: [bFile, 'task-delta-boss@codex.md'] }),
    suppressionEntries: twoBlockers,
    now,
  });
  assert.equal(d.decision, 'skip');
  assert.equal(d.nextSuppressionEntries.length, 1);
  assert.deepEqual(d.nextSuppressionEntries[0].blockingChains, ['alpha', 'delta']);

  d = wakeW.decideAutoWake({
    event: baseEvent([archivedDelta], { actionableTasks: [bFile, 'task-delta-boss@codex.md'] }),
    suppressionEntries: twoBlockers,
    now,
  });
  assert.equal(d.decision, 'push');
  assert.equal(d.reason, 'handoff');
  assert.deepEqual(d.targetFiles, [b.file]);
  assert.deepEqual(d.nextSuppressionEntries, []);
});

test('decideAutoWake：mixed 批次同时含 handoff B 与 direct C', () => {
  const now = 4_000_000;
  const bFile = 'task-beta-boss@codex.md';
  const a = wkwAssign('alpha');
  const b = wkwAssign('beta');
  const c = wkwAssign('gamma');
  const archivedA = wkwEvent('task_archived', 'alpha');
  const updC = wkwEvent('task_updated', 'gamma');
  const supB = [{ chain: 'beta', blockingChains: ['alpha'], suppressedAt: 9 }];

  for (const actionableTasks of [[bFile], [bFile, 'task-gamma-boss@codex.md']]) {
    const d = wakeW.decideAutoWake({
      event: wkwWakeEvent({
        actionableTasks,
        currentAssignments: [a, b, c],
        events: [archivedA, updC],
        freshEvents: [archivedA, updC],
      }),
      suppressionEntries: supB,
      now,
    });
    assert.equal(d.decision, 'push');
    assert.equal(d.reason, 'mixed');
    assert.deepEqual(d.targetFiles, [b.file, c.file]);
    assert.deepEqual(d.nextSuppressionEntries, []);
  }
});

test('decideAutoWake：previousHasRecord 选源与 isRetry 统一算法', () => {
  const now = 5_000_000;
  const bFile = 'task-beta-boss@codex.md';
  const gamma = wkwAssign('gamma');
  const newC = wkwEvent('new_task', 'gamma');
  const notice = { action: 'notice_added', kind: 'notice', chain: 'notice-1', name: 'task-x-boss@codex-notice.md' };
  const base = {
    actionableTasks: ['task-gamma-boss@codex.md'],
    currentAssignments: [gamma],
    events: [notice, newC],
    freshEvents: [notice],
  };

  let d = wakeW.decideAutoWake({
    event: wkwWakeEvent({ ...base, previousPending: wkwNf('b1') }),
    previousHasRecord: true,
    now,
  });
  assert.equal(d.decision, 'skip');

  d = wakeW.decideAutoWake({
    event: wkwWakeEvent({ ...base, previousPending: wkwNf('b1') }),
    previousHasRecord: false,
    now,
  });
  assert.equal(d.decision, 'push');
  assert.equal(d.reason, 'direct');
  assert.deepEqual(d.targetFiles, [gamma.file]);

  d = wakeW.decideAutoWake({
    event: wkwWakeEvent({ ...base, previousPending: null }),
    previousHasRecord: true,
    now,
  });
  assert.equal(d.decision, 'push');
  assert.deepEqual(d.targetFiles, [gamma.file]);

  d = wakeW.decideAutoWake({
    event: wkwWakeEvent({ ...base, previousPending: wkwNf('b1') }),
    now,
  });
  assert.equal(d.decision, 'skip', 'previousHasRecord 缺省为 true');

  const a = wkwAssign('alpha');
  const b = wkwAssign('beta');
  const archivedA = wkwEvent('task_archived', 'alpha');
  d = wakeW.decideAutoWake({
    event: wkwWakeEvent({
      previousPending: wkwNf('b2'),
      isRetry: true,
      freshEvents: [],
      events: [archivedA],
      actionableTasks: [bFile],
      currentAssignments: [a, b],
    }),
    suppressionEntries: [{ chain: 'beta', blockingChains: ['alpha'], suppressedAt: 3 }],
    previousHasRecord: false,
    now,
  });
  assert.equal(d.decision, 'push');
  assert.equal(d.reason, 'handoff');
  assert.deepEqual(d.targetFiles, [b.file]);
  assert.deepEqual(d.nextSuppressionEntries, []);
});

test('acquirePushMutex：基础互斥、损坏锁不删、陈旧接管、ABA 归位与释放 token 不符', (t) => {
  const root = wkwTemp(t);
  const stateDir = path.join(root, 'state');
  const lockPath = wakeW.wakePushLockPathFor(stateDir, 'task', 'codex');
  const wakeDir = path.dirname(lockPath);
  const leftovers = () => fs.readdirSync(wakeDir).filter((name) => name.includes('.tmp.') || name.includes('.stale.') || name.includes('.release.'));

  const first = wakeW.acquirePushMutex(stateDir, 'task', 'codex');
  assert.equal(first.ok, true);
  assert.equal(first.lockPath, lockPath);
  assert.equal(typeof first.release, 'function');
  const lockJson = wkwReadJson(lockPath);
  assert.equal(lockJson.token, first.token);
  assert.equal(typeof lockJson.at, 'number');

  const busy = wakeW.acquirePushMutex(stateDir, 'task', 'codex', { maxWaitMs: 0 });
  assert.equal(busy.ok, false);
  assert.equal(busy.reason, 'lock_busy');

  first.release();
  assert.equal(fs.existsSync(lockPath), false);
  first.release();
  assert.equal(fs.existsSync(lockPath), false);

  const again = wakeW.acquirePushMutex(stateDir, 'task', 'codex');
  assert.equal(again.ok, true);
  again.release();
  assert.equal(fs.existsSync(lockPath), false);

  fs.writeFileSync(lockPath, '{half', 'utf8');
  const corrupt = wakeW.acquirePushMutex(stateDir, 'task', 'codex', { maxWaitMs: 50 });
  assert.equal(corrupt.ok, false);
  assert.equal(corrupt.reason, 'lock_corrupt');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), '{half');
  wkwWriteJson(lockPath, { at: 123 });
  const missingToken = wakeW.acquirePushMutex(stateDir, 'task', 'codex', { maxWaitMs: 50 });
  assert.equal(missingToken.ok, false);
  assert.equal(missingToken.reason, 'lock_corrupt');
  assert.deepEqual(wkwReadJson(lockPath), { at: 123 });
  fs.rmSync(lockPath, { force: true });

  const fixedNow = 10_000_000;
  wkwWriteJson(lockPath, { pid: 1, token: 'T0', at: fixedNow - 60_000 });
  const taken = wakeW.acquirePushMutex(stateDir, 'task', 'codex', { hooks: { now: () => fixedNow } });
  assert.equal(taken.ok, true);
  assert.notEqual(taken.token, 'T0');
  assert.equal(wkwReadJson(lockPath).token, taken.token);
  assert.deepEqual(leftovers(), []);
  taken.release();
  assert.equal(fs.existsSync(lockPath), false);

  wkwWriteJson(lockPath, { pid: 1, token: 'T0', at: fixedNow - 60_000 });
  let observed = null;
  const aba = wakeW.acquirePushMutex(stateDir, 'task', 'codex', {
    maxWaitMs: 0,
    hooks: {
      now: () => fixedNow,
      beforeStaleTakeover(lockFile, token) {
        observed = token;
        wkwWriteJson(lockFile, { pid: 2, token: 'T1', at: fixedNow });
      },
    },
  });
  assert.equal(observed, 'T0');
  assert.equal(aba.ok, false);
  assert.equal(aba.reason, 'lock_busy');
  const afterAba = wkwReadJson(lockPath);
  assert.equal(afterAba.token, 'T1');
  assert.deepEqual(leftovers(), []);
  fs.rmSync(lockPath, { force: true });

  const holder = wakeW.acquirePushMutex(stateDir, 'task', 'codex');
  assert.equal(holder.ok, true);
  wkwWriteJson(lockPath, { pid: 99, token: 'T1-other', at: Date.now() });
  holder.release();
  assert.equal(fs.existsSync(lockPath), true);
  assert.equal(wkwReadJson(lockPath).token, 'T1-other');
  assert.deepEqual(leftovers(), []);
  fs.rmSync(lockPath, { force: true });
});

test('acquirePushMutex：EEXIST 无 tmp 残留、linkSync 非 EEXIST 失败标记闭环、ENOSPC never-throw', (t) => {
  const root = wkwTemp(t);
  const stateDir = path.join(root, 'state');
  const lockPath = wakeW.wakePushLockPathFor(stateDir, 'task', 'codex');
  const wakeDir = path.dirname(lockPath);
  const tmpLeftovers = () => fs.readdirSync(wakeDir).filter((name) => name.includes('.tmp.'));

  const held = wakeW.acquirePushMutex(stateDir, 'task', 'codex');
  assert.equal(held.ok, true);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const busy = wakeW.acquirePushMutex(stateDir, 'task', 'codex', { maxWaitMs: 0 });
    assert.equal(busy.ok, false);
    assert.equal(busy.reason, 'lock_busy');
  }
  assert.deepEqual(tmpLeftovers(), []);
  held.release();

  const errors = [];
  const originalError = console.error;
  console.error = (...args) => { errors.push(args.map(String).join(' ')); };
  try {
    for (const code of ['EPERM', 'ENOTSUP']) {
      const agent = `codex-${code.toLowerCase()}`;
      const injected = {
        ...fs,
        linkSync() {
          const error = new Error(`injected ${code}`);
          error.code = code;
          throw error;
        },
      };
      const res = wakeW.acquirePushMutex(stateDir, 'task', agent, { fsImpl: injected });
      assert.equal(res.ok, false);
      assert.equal(res.reason, 'lock_error');
      assert.equal(res.code, code);
      const markerPath = wakeW.wakeLockErrorPathFor(stateDir);
      assert.equal(fs.existsSync(markerPath), true, '非 EEXIST 失败应写共享标记文件');
      const marker = wkwReadJson(markerPath);
      assert.equal(marker.code, code);
      assert.equal(marker.agent, agent);
      assert.equal(marker.mode, 'task');
      assert.equal(typeof marker.at, 'number');
      assert.equal(fs.existsSync(wakeW.wakePushLockPathFor(stateDir, 'task', agent)), false, '不得回退创建非原子锁');
    }
  } finally {
    console.error = originalError;
  }
  assert.ok(errors.some((line) => line.includes('WAKE_LOCK_LINK_FAILED')), errors.join('\n'));
  assert.deepEqual(tmpLeftovers(), []);

  const recovered = wakeW.acquirePushMutex(stateDir, 'task', 'codex');
  assert.equal(recovered.ok, true);
  assert.equal(fs.existsSync(wakeW.wakeLockErrorPathFor(stateDir)), false, '成功取锁应清除共享标记');
  recovered.release();

  const openFail = {
    ...fs,
    openSync(target, ...rest) {
      if (String(target).includes('.tmp.')) {
        const error = new Error('disk full');
        error.code = 'ENOSPC';
        throw error;
      }
      return fs.openSync(target, ...rest);
    },
  };
  const resOpen = wakeW.acquirePushMutex(stateDir, 'task', 'codex', { fsImpl: openFail });
  assert.equal(resOpen.ok, false);
  assert.equal(resOpen.reason, 'lock_error');
  assert.equal(resOpen.code, 'ENOSPC');
  assert.equal(fs.existsSync(lockPath), false);
  assert.deepEqual(tmpLeftovers(), []);

  const openedFds = [];
  const writeFail = {
    ...fs,
    openSync(target, ...rest) {
      const fd = fs.openSync(target, ...rest);
      if (String(target).includes('.tmp.')) openedFds.push(fd);
      return fd;
    },
    writeFileSync(target, ...rest) {
      if (typeof target === 'number' && openedFds.includes(target)) {
        const error = new Error('disk full');
        error.code = 'ENOSPC';
        throw error;
      }
      return fs.writeFileSync(target, ...rest);
    },
  };
  const resWrite = wakeW.acquirePushMutex(stateDir, 'task', 'codex', { fsImpl: writeFail });
  assert.equal(resWrite.ok, false);
  assert.equal(resWrite.reason, 'lock_error');
  assert.equal(resWrite.code, 'ENOSPC');
  assert.equal(fs.existsSync(lockPath), false);
  assert.deepEqual(tmpLeftovers(), []);
  for (const fd of openedFds) {
    assert.throws(() => fs.fstatSync(fd), (error) => error.code === 'EBADF');
  }
});

test('completePushAttempt：ok/failed/timedOut/旧 attemptId 不符提交矩阵', (t) => {
  const root = wkwTemp(t);
  const stateDir = path.join(root, 'state');
  const lockPathFor = () => wakeW.wakePushLockPathFor(stateDir, 'task', 'codex');

  const idOk = wkwNf('a1');
  let file = wkwPutRecord(stateDir, idOk, wkwInflight(idOk));
  let res = wakeW.completePushAttempt({
    watchStateDir: stateDir, mode: 'task', agent: 'codex', notificationId: idOk, attemptId: 'att-1',
    binaryResolved: 'C:/Tools/codex.exe',
    outcome: { rc: 0, timedOut: false, spawnError: null, durationMs: 123 },
    now: 60_000,
  });
  assert.deepEqual(res, { committed: true, ok: true, errorCode: null });
  let record = wkwReadJson(file);
  assert.equal(record.status, 'ok');
  assert.equal(record.rc, 0);
  assert.equal(record.durationMs, 123);
  assert.equal(record.at, 60_000);
  assert.equal(record.attemptId, 'att-1');
  assert.equal(record.lastSpawnAt, 50_000);
  assert.equal(record.spawnAt, 50_000);
  assert.equal(record.errorCode, null);
  assert.equal(fs.existsSync(lockPathFor()), false, '提交后必须释放互斥锁');

  const idFail = wkwNf('a2');
  file = wkwPutRecord(stateDir, idFail, wkwInflight(idFail));
  res = wakeW.completePushAttempt({
    watchStateDir: stateDir, mode: 'task', agent: 'codex', notificationId: idFail, attemptId: 'att-1',
    binaryResolved: 'C:/Tools/codex.exe',
    outcome: { rc: 1, timedOut: false, spawnError: null, durationMs: 50 },
    now: 61_000,
  });
  assert.deepEqual(res, { committed: true, ok: false, errorCode: 'WAKE_SPAWN_FAILED' });
  record = wkwReadJson(file);
  assert.equal(record.status, 'failed');
  assert.equal(record.rc, 1);
  assert.equal(record.errorCode, 'WAKE_SPAWN_FAILED');
  assert.equal(record.attemptId, 'att-1');
  assert.equal(record.spawnAt, 50_000);
  assert.equal(record.lastSpawnAt, 50_000);
  assert.equal(fs.existsSync(lockPathFor()), false);

  const idTimeout = wkwNf('a3');
  file = wkwPutRecord(stateDir, idTimeout, wkwInflight(idTimeout));
  res = wakeW.completePushAttempt({
    watchStateDir: stateDir, mode: 'task', agent: 'codex', notificationId: idTimeout, attemptId: 'att-1',
    binaryResolved: 'C:/Tools/codex.exe',
    outcome: { rc: null, timedOut: true, spawnError: null, durationMs: 15_000 },
    now: 62_000,
  });
  assert.deepEqual(res, { committed: true, ok: false, errorCode: 'WAKE_TIMEOUT' });
  record = wkwReadJson(file);
  assert.equal(record.status, 'failed');
  assert.equal(record.errorCode, 'WAKE_TIMEOUT');
  assert.equal(record.rc, null);
  assert.equal(fs.existsSync(lockPathFor()), false);

  const idSpawnError = wkwNf('a4');
  file = wkwPutRecord(stateDir, idSpawnError, wkwInflight(idSpawnError));
  res = wakeW.completePushAttempt({
    watchStateDir: stateDir, mode: 'task', agent: 'codex', notificationId: idSpawnError, attemptId: 'att-1',
    binaryResolved: 'C:/Tools/codex.exe',
    outcome: { rc: 0, timedOut: false, spawnError: 'ENOENT', durationMs: 8 },
    now: 62_500,
  });
  assert.deepEqual(res, { committed: true, ok: false, errorCode: 'WAKE_SPAWN_FAILED' });
  assert.equal(fs.existsSync(lockPathFor()), false);

  const idSuperseded = wkwNf('a5');
  file = wkwPutRecord(stateDir, idSuperseded, wkwInflight(idSuperseded, { attemptId: 'att-2', status: 'ok', at: 77_000 }));
  const beforeBytes = fs.readFileSync(file, 'utf8');
  res = wakeW.completePushAttempt({
    watchStateDir: stateDir, mode: 'task', agent: 'codex', notificationId: idSuperseded, attemptId: 'att-1',
    binaryResolved: 'C:/Tools/codex.exe',
    outcome: { rc: 0, timedOut: false, spawnError: null, durationMs: 1 },
    now: 63_000,
  });
  assert.deepEqual(res, { committed: false, reason: 'attempt_superseded', currentStatus: 'ok' });
  assert.equal(fs.readFileSync(file, 'utf8'), beforeBytes, '被接管不得覆盖记录');
  assert.equal(fs.existsSync(lockPathFor()), false);

  const idMissing = wkwNf('a6');
  res = wakeW.completePushAttempt({
    watchStateDir: stateDir, mode: 'task', agent: 'codex', notificationId: idMissing, attemptId: 'att-1',
    binaryResolved: 'C:/Tools/codex.exe',
    outcome: { rc: 0, timedOut: false, spawnError: null, durationMs: 1 },
    now: 64_000,
  });
  assert.equal(res.committed, false);
  assert.equal(res.reason, 'attempt_superseded');
  assert.equal(res.currentStatus, null);
  assert.equal(fs.existsSync(wakeW.wakeRecordPathFor(stateDir, idMissing)), false);
  assert.equal(fs.existsSync(lockPathFor()), false);
});

test('completePushAttempt：损坏记录、rename 注入 commit_error 与后继 skip 清理异常吞掉', (t) => {
  const root = wkwTemp(t);
  const stateDir = path.join(root, 'state');
  const lockPathFor = () => wakeW.wakePushLockPathFor(stateDir, 'task', 'codex');
  const leftTmp = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.includes('.tmp.')) : []);

  const idCorrupt = wkwNf('b1');
  const corruptFile = wakeW.wakeRecordPathFor(stateDir, idCorrupt);
  fs.mkdirSync(path.dirname(corruptFile), { recursive: true });
  fs.writeFileSync(corruptFile, '{half', 'utf8');
  let res = wakeW.completePushAttempt({
    watchStateDir: stateDir, mode: 'task', agent: 'codex', notificationId: idCorrupt, attemptId: 'att-1',
    binaryResolved: 'C:/Tools/codex.exe',
    outcome: { rc: 0, timedOut: false, spawnError: null, durationMs: 1 },
    now: 70_000,
  });
  assert.equal(res.committed, false);
  assert.equal(res.reason, 'commit_error');
  assert.equal(fs.readFileSync(corruptFile, 'utf8'), '{half', '损坏记录不得被覆盖');
  assert.equal(fs.existsSync(lockPathFor()), false);

  const idRename = wkwNf('b2');
  const renameRecord = wkwPutRecord(stateDir, idRename, wkwInflight(idRename));
  const failingFs = {
    ...fs,
    renameSync(from, to) {
      if (path.resolve(String(to)) === path.resolve(renameRecord)) {
        const error = new Error('injected rename failure');
        error.code = 'EIO';
        throw error;
      }
      return fs.renameSync(from, to);
    },
  };
  res = wakeW.completePushAttempt({
    watchStateDir: stateDir, mode: 'task', agent: 'codex', notificationId: idRename, attemptId: 'att-1',
    binaryResolved: 'C:/Tools/codex.exe',
    outcome: { rc: 0, timedOut: false, spawnError: null, durationMs: 1 },
    fsImpl: failingFs,
    now: 71_000,
  });
  assert.equal(res.committed, false);
  assert.equal(res.reason, 'commit_error');
  assert.equal(res.code, 'EIO');
  assert.equal(wkwReadJson(renameRecord).status, 'inflight');
  assert.equal(fs.existsSync(lockPathFor()), false, 'rename 注入抛错也必须放锁');
  assert.deepEqual(leftTmp(path.dirname(renameRecord)), []);

  const idBadState = wkwNf('b3');
  const stateFile = path.join(stateDir, 'task-codex.json');
  wkwPutRecord(stateDir, idBadState, wkwInflight(idBadState));
  const badStateFile = path.join(stateDir, 'bad-state.json');
  fs.writeFileSync(badStateFile, '{bad state', 'utf8');
  const cleanupErrors = [];
  const originalError = console.error;
  console.error = (...args) => { cleanupErrors.push(args.map(String).join(' ')); };
  try {
    res = wakeW.completePushAttempt({
      watchStateDir: stateDir, mode: 'task', agent: 'codex', notificationId: idBadState, attemptId: 'att-1',
      binaryResolved: 'C:/Tools/codex.exe',
      stateFilePath: badStateFile,
      outcome: { rc: 1, timedOut: false, spawnError: null, durationMs: 2 },
      now: 72_000,
    });
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(res, { committed: true, ok: false, errorCode: 'WAKE_SPAWN_FAILED' });
  assert.equal(wkwReadJson(wakeW.wakeRecordPathFor(stateDir, idBadState)).status, 'failed');
  assert.ok(cleanupErrors.some((line) => line.includes('WAKE_SKIP_CLEANUP_FAILED')), cleanupErrors.join('\n'));

  const idNewPending = wkwNf('b4');
  const idOldPending = wkwNf('b5');
  wkwWriteJson(stateFile, wkwPendingState(idNewPending));
  const skipFile = wkwPutRecord(stateDir, idNewPending, {
    v: 1, notificationId: idNewPending, agent: 'codex', mode: 'task', status: 'skip', spawnAt: null, lastSpawnAt: null, at: 1,
  });
  wkwPutRecord(stateDir, idOldPending, wkwInflight(idOldPending));
  const unlinkFs = {
    ...fs,
    unlinkSync(target, ...rest) {
      if (path.resolve(String(target)) === path.resolve(skipFile)) {
        const error = new Error('enoent');
        error.code = 'ENOENT';
        throw error;
      }
      return fs.unlinkSync(target, ...rest);
    },
  };
  const silentErrors = [];
  console.error = (...args) => { silentErrors.push(args.map(String).join(' ')); };
  try {
    res = wakeW.completePushAttempt({
      watchStateDir: stateDir, mode: 'task', agent: 'codex', notificationId: idOldPending, attemptId: 'att-1',
      binaryResolved: 'C:/Tools/codex.exe',
      stateFilePath: stateFile,
      outcome: { rc: 1, timedOut: false, spawnError: null, durationMs: 3 },
      fsImpl: unlinkFs,
      now: 73_000,
    });
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(res, { committed: true, ok: false, errorCode: 'WAKE_SPAWN_FAILED' });
  assert.equal(wkwReadJson(wakeW.wakeRecordPathFor(stateDir, idOldPending)).status, 'failed');
  assert.equal(fs.existsSync(skipFile), true);
  assert.equal(silentErrors.some((line) => line.includes('WAKE_SKIP_CLEANUP_FAILED')), false);
  assert.equal(fs.existsSync(lockPathFor()), false);
});

test('runWakeHook：confirm 落盘后 direct 推送、argv/指针文本与 ok 后 isRetry 短路', async (t) => {
  const fx = wkwWakeFixture(t);
  const taskFile = wkwWriteTask(fx, 'task-beta-boss@codex.md');
  const t0 = Date.now();
  const delivery = await fx.scan({ now: t0 });
  assert.ok(delivery, '首次扫描应产生投递');
  const event = delivery.event;
  await delivery.confirm({ requireAck: true });

  const calls = [];
  const runner = async (binary, argv, options) => {
    const pending = snapW.readPendingStateSync(path.join(fx.watchStateDir, 'task-codex.json')).pendingNotification;
    calls.push({ binary, argv, options, pendingId: pending?.id ?? null });
    return { rc: 0, timedOut: false, durationMs: 12 };
  };
  const result = await wakeW.runWakeHook(fx.hookOptions('codex', { event, now: t0, runner }));
  assert.equal(result.result, 'pushed');
  assert.equal(result.action, 'spawn');
  assert.equal(result.reason, 'direct');
  assert.deepEqual(result.targetFiles, [taskFile]);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].binary, fx.fakeBinary);
  assert.equal(calls[0].pendingId, event.notificationId, 'runner 被调时 pending 必须已由 confirm 落盘');
  assert.equal(Array.isArray(calls[0].argv), true);
  assert.deepEqual(calls[0].argv.slice(0, 4), ['queue', '--thread', wkwThreadV7, '--message']);
  assert.equal(calls[0].argv.length, 5, '未配 extraArgs 时默认 argv 恰好 5 项（无 --resume）');
  const text = calls[0].argv[4];
  assert.equal(text.trimEnd().split('\n').length, 3, '新指针固定 3 行');
  assert.equal(text.includes(`id=${event.notificationId}`), true, '指针首行应含完整批次 id');
  assert.equal(text.includes('pending --mode task --agent codex'), true, '指针第二行应为 pending 拉取命令');
  assert.equal(text.includes(taskFile), false, '新指针不再内嵌任务书路径');
  assert.equal(text.includes('mailbox-watch.mjs'), true);
  assert.equal(text.includes('--work-root'), true);
  assert.equal(text.includes('--state-dir'), true);
  assert.equal(text.includes('lib/wake.mjs'), false, '指针脚本路径不得指向 lib/wake.mjs');
  assert.equal(calls[0].options.timeoutMs, 15000);

  const record = wkwReadJson(wakeW.wakeRecordPathFor(fx.watchStateDir, event.notificationId));
  assert.equal(record.status, 'ok');
  assert.equal(record.rc, 0);
  assert.equal(record.decisionReason, 'direct');
  assert.equal(typeof record.attemptId, 'string');
  assert.ok(record.attemptId.length > 0);
  assert.equal(record.spawnAt, t0);
  assert.equal(record.lastSpawnAt, t0);
  const audit = wkwAuditEntries(fx.watchStateDir);
  const lastAudit = audit.at(-1);
  assert.equal(lastAudit.result, 'pushed');
  assert.equal(lastAudit.trigger, 'auto');
  assert.equal(lastAudit.triggerReason, 'direct');
  assert.equal(lastAudit.notificationId, event.notificationId);

  const retryDelivery = await fx.scan({ now: t0 + 61_000, ackRetryMs: 60_000 });
  assert.ok(retryDelivery, '超过 ackRetryMs 应产生重投');
  assert.equal(retryDelivery.event.isRetry, true);
  assert.equal(retryDelivery.event.notificationId, event.notificationId);
  const retryResult = await wakeW.runWakeHook(fx.hookOptions('codex', { event: retryDelivery.event, now: t0 + 61_000, runner }));
  assert.equal(retryResult.result, 'short_circuit');
  assert.equal(retryResult.reason, 'retry_already_recorded');
  assert.equal(calls.length, 1, '批次已落 ok 记录后 isRetry 不得再次 spawn');

  const fxExtra = wkwWakeFixture(t, { wake: wkwPushWake({ extraArgs: ['--resume'] }) });
  wkwWriteTask(fxExtra, 'task-beta-boss@codex.md');
  const deliveryExtra = await fxExtra.scan({ now: Date.now() });
  await deliveryExtra.confirm({ requireAck: true });
  const extraCalls = [];
  const extraRunner = async (binary, argv) => {
    extraCalls.push(argv);
    return { rc: 0, timedOut: false, durationMs: 3 };
  };
  const extraResult = await wakeW.runWakeHook(fxExtra.hookOptions('codex', { event: deliveryExtra.event, runner: extraRunner }));
  assert.equal(extraResult.result, 'pushed');
  assert.equal(extraCalls.length, 1);
  assert.deepEqual(extraCalls[0].slice(0, 4), ['queue', '--thread', wkwThreadV7, '--message']);
  assert.equal(extraCalls[0].length, 6);
  assert.equal(extraCalls[0][5], '--resume');
});

test('runWakeHook：排队压制写 skip 记录与压制表，60s 重投 0 次 runner', async (t) => {
  const fx = wkwWakeFixture(t);
  wkwWriteTask(fx, 'task-alpha-boss@codex.md');
  const t0 = Date.now();
  const first = await fx.scan({ now: t0 });
  assert.ok(first);
  await first.confirm();

  wkwWriteTask(fx, 'task-beta-boss@codex.md');
  const t1 = t0 + 1000;
  const second = await fx.scan({ now: t1 });
  assert.ok(second);
  assert.equal(second.event.isRetry, false);
  assert.equal(
    second.event.freshEvents.some((entry) => entry.action === 'task_appended' && entry.chain === 'beta'),
    true,
    '第二个任务应作为 task_appended 到达',
  );
  await second.confirm({ requireAck: true });

  const calls = [];
  const runner = async (...args) => {
    calls.push(args);
    return { rc: 0, timedOut: false, durationMs: 1 };
  };
  const result = await wakeW.runWakeHook(fx.hookOptions('codex', { event: second.event, now: t1, runner }));
  assert.equal(result.action, 'skip');
  assert.equal(result.result, 'skip');
  assert.equal(result.reason, 'no_actionable_event');
  assert.equal(calls.length, 0);

  const record = wkwReadJson(wakeW.wakeRecordPathFor(fx.watchStateDir, second.event.notificationId));
  assert.equal(record.status, 'skip');
  assert.equal(record.spawnAt, null);
  assert.equal(record.lastSpawnAt, null);
  assert.equal(record.decisionReason, 'no_actionable_event');
  assert.equal(record.attemptId, null);
  const suppression = wakeW.readSuppressionEntries(fx.watchStateDir, 'task', 'codex');
  assert.equal(suppression.corrupt, false);
  assert.equal(suppression.entries.length, 1);
  assert.equal(suppression.entries[0].chain, 'beta');
  assert.deepEqual(suppression.entries[0].blockingChains, ['alpha']);
  const audit = wkwAuditEntries(fx.watchStateDir);
  assert.equal(audit.at(-1).result, 'skip');
  assert.equal(audit.at(-1).notificationId, second.event.notificationId);

  const retry = await fx.scan({ now: t1 + 61_000, ackRetryMs: 60_000 });
  assert.ok(retry);
  assert.equal(retry.event.isRetry, true);
  assert.equal(retry.event.notificationId, second.event.notificationId);
  const retryResult = await wakeW.runWakeHook(fx.hookOptions('codex', { event: retry.event, now: t1 + 61_000, runner }));
  assert.equal(retryResult.result, 'short_circuit');
  assert.equal(calls.length, 0, 'skip 记录存在时 60s 重投不得触发 runner');
});

test('runWakeHook：minIntervalMs 限流返回 throttled、不写本批记录且立即返回', async (t) => {
  const fx = wkwWakeFixture(t, { wake: wkwPushWake({ minIntervalMs: 5000 }) });
  const t0 = Date.now();
  const otherId = wkwNf('aa');
  wkwPutRecord(fx.watchStateDir, otherId, wkwInflight(otherId, {
    status: 'ok', spawnAt: t0 - 1000, lastSpawnAt: t0 - 1000, at: t0 - 1000, rc: 0, durationMs: 1,
  }));
  wkwWriteTask(fx, 'task-beta-boss@codex.md');
  const delivery = await fx.scan({ now: t0 });
  await delivery.confirm({ requireAck: true });

  const calls = [];
  const runner = async (...args) => {
    calls.push(args);
    return { rc: 0, timedOut: false, durationMs: 1 };
  };
  const startedAt = Date.now();
  const result = await wakeW.runWakeHook(fx.hookOptions('codex', { event: delivery.event, now: t0, runner }));
  const elapsed = Date.now() - startedAt;
  assert.equal(result.action, 'throttled');
  assert.equal(result.result, 'throttled');
  assert.equal(result.reason, 'direct');
  assert.equal(result.detail, 'min_interval');
  assert.equal(result.retryAfterMs, 4000);
  assert.equal(calls.length, 0);
  assert.equal(fs.existsSync(wakeW.wakeRecordPathFor(fx.watchStateDir, delivery.event.notificationId)), false, '限流不得写本批记录');
  assert.ok(elapsed < 1000, `限流应远快于 minIntervalMs 返回，实际 ${elapsed}ms`);
  const audit = wkwAuditEntries(fx.watchStateDir);
  assert.equal(audit.at(-1).result, 'throttled');
  assert.equal(audit.at(-1).detail, 'min_interval');
  assert.equal(fs.existsSync(wakeW.wakePushLockPathFor(fx.watchStateDir, 'task', 'codex')), false);
});

test('runWakeHook：handoff 限流保留压制项，isRetry 重投补推 B 一次并清压制', async (t) => {
  const fx = wkwWakeFixture(t, { wake: wkwPushWake({ minIntervalMs: 5000 }) });
  wkwWriteTask(fx, 'task-alpha-boss@codex.md');
  wkwWriteReport(fx, 'report-alpha-codex@boss.md');
  wkwWriteTask(fx, 'task-beta-boss@codex.md');
  const t0 = Date.now();
  const first = await fx.scan({ now: t0 });
  assert.ok(first);
  await first.confirm();

  wkwWriteJson(wakeW.wakeSuppressionPathFor(fx.watchStateDir, 'task', 'codex'), [
    { chain: 'beta', blockingChains: ['alpha'], suppressedAt: t0 },
  ]);
  const otherId = wkwNf('bb');
  wkwPutRecord(fx.watchStateDir, otherId, wkwInflight(otherId, {
    status: 'ok', spawnAt: t0 - 1000, lastSpawnAt: t0 - 1000, at: t0 - 1000, rc: 0, durationMs: 1,
  }));

  wkwArchiveTask(fx, 'task-alpha-boss@codex.md');
  fs.renameSync(
    path.join(fx.mailboxRoot, 'report', 'report-alpha-codex@boss.md'),
    path.join(fx.mailboxRoot, 'report', 'archive', 'report-alpha-codex@boss.md'),
  );
  const t1 = t0 + 1000;
  const second = await fx.scan({ now: t1 });
  assert.ok(second);
  assert.equal(second.event.isRetry, false);
  assert.equal(
    second.event.freshEvents.some((entry) => entry.action === 'task_archived' && entry.chain === 'alpha'),
    true,
    '归档 A 应产生 task_archived(alpha)',
  );
  await second.confirm({ requireAck: true });

  const calls = [];
  const runner = async (binary, argv) => {
    calls.push(argv);
    return { rc: 0, timedOut: false, durationMs: 2 };
  };
  const throttled = await wakeW.runWakeHook(fx.hookOptions('codex', { event: second.event, now: t1, runner }));
  assert.equal(throttled.result, 'throttled');
  assert.equal(throttled.reason, 'handoff');
  assert.equal(throttled.detail, 'min_interval');
  assert.equal(calls.length, 0);
  assert.equal(fs.existsSync(wakeW.wakeRecordPathFor(fx.watchStateDir, second.event.notificationId)), false);
  const kept = wakeW.readSuppressionEntries(fx.watchStateDir, 'task', 'codex');
  assert.equal(kept.entries.some((entry) => entry.chain === 'beta'), true, '限流路径不得消费 B 的压制项');

  const retry = await fx.scan({ now: t1 + 61_000, ackRetryMs: 60_000 });
  assert.ok(retry);
  assert.equal(retry.event.isRetry, true);
  assert.equal(retry.event.notificationId, second.event.notificationId);
  const pushed = await wakeW.runWakeHook(fx.hookOptions('codex', { event: retry.event, now: t1 + 61_000, runner }));
  assert.equal(pushed.result, 'pushed');
  assert.equal(pushed.reason, 'handoff');
  assert.deepEqual(pushed.targetFiles, [path.join(fx.mailboxRoot, 'task', 'task-beta-boss@codex.md')]);
  assert.equal(calls.length, 1);
  const record = wkwReadJson(wakeW.wakeRecordPathFor(fx.watchStateDir, second.event.notificationId));
  assert.equal(record.status, 'ok');
  assert.equal(record.decisionReason, 'handoff');
  const cleared = wakeW.readSuppressionEntries(fx.watchStateDir, 'task', 'codex');
  assert.deepEqual(cleared.entries, [], '成功推送后应消费并清空 B 的压制项');
});

test('runWakeHook：runner throw/rc:1/timedOut 均落 failed 记录且不代 ack', async (t) => {
  const runCase = async (runner) => {
    const fx = wkwWakeFixture(t);
    wkwWriteTask(fx, 'task-beta-boss@codex.md');
    const now = Date.now();
    const delivery = await fx.scan({ now });
    await delivery.confirm({ requireAck: true });
    const result = await wakeW.runWakeHook(fx.hookOptions('codex', { event: delivery.event, now, runner }));
    const record = wkwReadJson(wakeW.wakeRecordPathFor(fx.watchStateDir, delivery.event.notificationId));
    const pending = snapW.readPendingStateSync(path.join(fx.watchStateDir, 'task-codex.json')).pendingNotification;
    const audit = wkwAuditEntries(fx.watchStateDir);
    return { fx, now, delivery, result, record, pending, audit };
  };

  const thrown = await runCase(async () => { throw new Error('runner boom'); });
  assert.equal(thrown.result.action, 'spawn');
  assert.equal(thrown.result.result, 'failed');
  assert.equal(thrown.result.reason, 'direct');
  assert.equal(thrown.result.errorCode, 'WAKE_SPAWN_FAILED');
  assert.equal(thrown.record.status, 'failed');
  assert.equal(thrown.record.errorCode, 'WAKE_SPAWN_FAILED');
  assert.equal(thrown.record.rc, null);
  assert.equal(thrown.record.spawnAt, thrown.now, '真实 spawn 后的 failed 记录必须保留 spawnAt');
  assert.equal(typeof thrown.record.attemptId, 'string');
  assert.equal(thrown.pending?.id, thrown.delivery.event.notificationId, '推送失败绝不代 agent ack');
  assert.equal(thrown.audit.at(-1).result, 'failed');
  assert.equal(thrown.audit.at(-1).errorCode, 'WAKE_SPAWN_FAILED');

  const rcOne = await runCase(async () => ({ rc: 1, timedOut: false, durationMs: 4 }));
  assert.equal(rcOne.result.result, 'failed');
  assert.equal(rcOne.result.errorCode, 'WAKE_SPAWN_FAILED');
  assert.equal(rcOne.record.status, 'failed');
  assert.equal(rcOne.record.rc, 1);
  assert.equal(rcOne.record.errorCode, 'WAKE_SPAWN_FAILED');
  assert.equal(typeof rcOne.record.spawnAt, 'number');
  assert.equal(rcOne.pending?.id, rcOne.delivery.event.notificationId);

  const timedOut = await runCase(async () => ({ rc: null, timedOut: true, durationMs: 15_000 }));
  assert.equal(timedOut.result.result, 'failed');
  assert.equal(timedOut.result.errorCode, 'WAKE_TIMEOUT');
  assert.equal(timedOut.record.status, 'failed');
  assert.equal(timedOut.record.errorCode, 'WAKE_TIMEOUT');
  assert.equal(typeof timedOut.record.spawnAt, 'number');
});

test('runWakeHook：限流按 (agent, mode) 隔离、skip 不计、损坏/{} 记录按 mtime 计入', async (t) => {
  const fx = wkwWakeFixture(t, {
    wake: wkwPushWake({ minIntervalMs: 5000 }),
    extraExecutors: [
      { id: 'puma', role: 'executor', wake: { kind: 'codex-queue', threadId: wkwThreadAlt, minIntervalMs: 5000 } },
    ],
  });
  const tNow = Date.now();
  wkwPutRecord(fx.watchStateDir, wkwNf('cc'), wkwInflight(wkwNf('cc'), {
    agent: 'puma', mode: 'task', status: 'ok', spawnAt: tNow - 1000, lastSpawnAt: tNow - 1000, at: tNow - 1000, rc: 0, durationMs: 1,
  }));
  const calls = [];
  const runner = async (binary, argv) => {
    calls.push({ binary, argv });
    return { rc: 0, timedOut: false, durationMs: 1 };
  };

  const codexPushed = await wakeW.runWakeHook(fx.hookOptions('codex', {
    event: wkwDirectEvent('beta', wkwNf('d1')), now: tNow, runner, minIntervalMs: 5000,
  }));
  assert.equal(codexPushed.result, 'pushed', 'puma 的记录不得限流 codex');
  assert.equal(calls.length, 1);
  const codexRecord = wkwReadJson(wakeW.wakeRecordPathFor(fx.watchStateDir, wkwNf('d1')));
  assert.equal(codexRecord.status, 'ok');
  assert.equal(codexRecord.spawnAt, tNow);

  const codexAgain = await wakeW.runWakeHook(fx.hookOptions('codex', {
    event: wkwDirectEvent('gamma', wkwNf('d2')), now: tNow, runner, minIntervalMs: 5000,
  }));
  assert.equal(codexAgain.result, 'throttled');
  assert.equal(codexAgain.detail, 'min_interval');
  assert.equal(calls.length, 1);

  const pumaThrottled = await wakeW.runWakeHook(fx.hookOptions('puma', {
    event: wkwDirectEvent('beta', wkwNf('d3')), now: tNow, runner, minIntervalMs: 5000,
  }));
  assert.equal(pumaThrottled.result, 'throttled');
  assert.equal(pumaThrottled.detail, 'min_interval');
  assert.equal(calls.length, 1);

  const fxSkip = wkwWakeFixture(t);
  wkwPutRecord(fxSkip.watchStateDir, wkwNf('d4'), {
    v: 1, notificationId: wkwNf('d4'), agent: 'codex', mode: 'task', status: 'skip', spawnAt: null, lastSpawnAt: null, at: 1,
  });
  let skipCalls = 0;
  const skipPush = await wakeW.runWakeHook(fxSkip.hookOptions('codex', {
    event: wkwDirectEvent('beta', wkwNf('d5')),
    now: Date.now(),
    minIntervalMs: 60000,
    runner: async () => { skipCalls += 1; return { rc: 0, timedOut: false, durationMs: 1 }; },
  }));
  assert.equal(skipPush.result, 'pushed', '无历史 spawn 的 skip 记录不得造成限流');
  assert.equal(skipCalls, 1);

  for (const [idx, content] of [['d6', '{broken'], ['d7', '{}']]) {
    const fxBad = wkwWakeFixture(t);
    const badRecord = wakeW.wakeRecordPathFor(fxBad.watchStateDir, wkwNf(idx));
    fs.mkdirSync(path.dirname(badRecord), { recursive: true });
    fs.writeFileSync(badRecord, content, 'utf8');
    let badCalls = 0;
    const badResult = await wakeW.runWakeHook(fxBad.hookOptions('codex', {
      event: wkwDirectEvent('beta', wkwNf(idx === 'd6' ? 'd8' : 'd9')),
      now: Date.now() + 500,
      minIntervalMs: 60000,
      runner: async () => { badCalls += 1; return { rc: 0, timedOut: false, durationMs: 1 }; },
    }));
    assert.equal(badResult.result, 'throttled', `不可归属记录（${content}）应按 mtimeMs 保守计入限流`);
    assert.equal(badResult.detail, 'min_interval');
    assert.equal(badCalls, 0);
  }
});

test('resolveCodexBinary：显式优先不回退、config.toml 单双引号转义、PATH 包装器跳过与 POSIX 命中', (t) => {
  const root = wkwTemp(t);
  const codexHome = path.join(root, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const realExe = path.join(root, 'real-codex.exe');
  fs.writeFileSync(realExe, Buffer.from([0x4d, 0x5a, 0x90, 0x00]));
  const emptyHome = path.join(root, 'empty-home');
  const baseEnv = { CODEX_HOME: codexHome, PATH: '', ProgramFiles: path.join(root, 'pf'), LOCALAPPDATA: '' };

  let res = wakeW.resolveCodexBinary({ wake: { binaryPath: realExe }, env: baseEnv, homeDir: root, platform: 'win32', arch: 'x64' });
  assert.equal(res.ok, true);
  assert.equal(res.path, realExe);
  assert.equal(res.tried.length, 1);
  assert.equal(res.tried[0].source, 'binaryPath');

  fs.writeFileSync(path.join(codexHome, 'config.toml'), `CODEX_CLI_PATH = '${realExe}'\n`, 'utf8');
  res = wakeW.resolveCodexBinary({
    wake: { binaryPath: path.join(root, 'missing-codex.exe') }, env: baseEnv, homeDir: root, platform: 'win32', arch: 'x64',
  });
  assert.equal(res.ok, false);
  assert.equal(res.path, null);
  assert.equal(res.tried.length, 1, '显式 binaryPath 无效时不得回退其它来源');
  assert.equal(res.tried[0].source, 'binaryPath');

  res = wakeW.resolveCodexBinary({ wake: {}, env: baseEnv, homeDir: root, platform: 'win32', arch: 'x64' });
  assert.equal(res.ok, true);
  assert.equal(res.path, realExe);
  assert.equal(res.tried.some((item) => item.source === 'config.toml'), true);

  const winTarget = 'C:\\Tools\\codex.exe';
  const fakeFs = {
    ...fs,
    statSync(target, ...rest) {
      if (String(target).toLowerCase() === winTarget.toLowerCase()) return { isFile: () => true, size: 32 };
      return fs.statSync(target, ...rest);
    },
    openSync(target, ...rest) {
      if (String(target).toLowerCase() === winTarget.toLowerCase()) return 999;
      return fs.openSync(target, ...rest);
    },
    readSync(fd, buffer, offset, length, position) {
      if (fd === 999) {
        buffer[0] = 0x4d;
        buffer[1] = 0x5a;
        return 2;
      }
      return fs.readSync(fd, buffer, offset, length, position);
    },
    closeSync(fd) {
      if (fd === 999) return;
      return fs.closeSync(fd);
    },
  };
  const codexHome2 = path.join(root, 'codex-home2');
  fs.mkdirSync(codexHome2, { recursive: true });
  fs.writeFileSync(path.join(codexHome2, 'config.toml'), '# comment\nCODEX_CLI_PATH = "C:\\\\Tools\\\\codex.exe"\n', 'utf8');
  res = wakeW.resolveCodexBinary({
    wake: {}, env: { ...baseEnv, CODEX_HOME: codexHome2 }, homeDir: root, platform: 'win32', arch: 'x64', fsImpl: fakeFs,
  });
  assert.equal(res.ok, true);
  assert.equal(res.path, winTarget);

  const binDir = path.join(root, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'codex.cmd'), '@echo off\n', 'utf8');
  const pf = path.join(root, 'pf');
  fs.mkdirSync(pf, { recursive: true });
  res = wakeW.resolveCodexBinary({
    wake: {},
    env: { CODEX_HOME: emptyHome, PATH: binDir, ProgramFiles: pf, LOCALAPPDATA: '' },
    homeDir: root,
    platform: 'win32',
    arch: 'x64',
  });
  assert.equal(res.ok, false);
  assert.equal(res.path, null);
  assert.equal(
    res.tried.some((item) => item.source === 'PATH'
      && String(item.detail).includes('codex.cmd')
      && String(item.detail).includes('wake.binaryPath')),
    true,
    JSON.stringify(res.tried),
  );
  assert.equal(res.tried.some((item) => item.source === 'config.toml'), true);
  assert.equal(res.tried.some((item) => item.source === 'msix'), true);
  assert.equal(res.tried.some((item) => item.source === 'localappdata'), true);

  const fakePosixFs = {
    ...fs,
    statSync(target, ...rest) {
      if (String(target).replace(/\\/g, '/') === '/usr/local/bin/codex') return { isFile: () => true, size: 12 };
      return fs.statSync(target, ...rest);
    },
  };
  const posixRes = wakeW.resolveCodexBinary({
    wake: {},
    env: { CODEX_HOME: emptyHome, PATH: '/usr/local/bin', ProgramFiles: pf, LOCALAPPDATA: '' },
    homeDir: root,
    platform: 'linux',
    arch: 'x64',
    fsImpl: fakePosixFs,
  });
  assert.equal(posixRes.ok, true);
  assert.equal(String(posixRes.path).replace(/\\/g, '/'), '/usr/local/bin/codex');
});

test('resolveCodexBinary：MSIX 优先与版本/架构过滤、0 字节与非 MZ 排除、EACCES 放行、根 EPERM 落用户 bin、全失败 tried', (t) => {
  const root = wkwTemp(t);
  const pf = path.join(root, 'pf');
  const winApps = path.join(pf, 'WindowsApps');
  fs.mkdirSync(winApps, { recursive: true });
  const makePkg = (pkgName, bytes = Buffer.from([0x4d, 0x5a, 0x90, 0x00])) => {
    const dir = path.join(winApps, pkgName, 'app', 'resources');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'codex.exe');
    fs.writeFileSync(file, bytes);
    return file;
  };
  const pkgNew = 'OpenAI.Codex_26.1220.2.0_x64__def';
  const pkgOld = 'OpenAI.Codex_26.1218.14179.0_x64__abc';
  const pkgArm = 'OpenAI.Codex_26.3000.0.0_arm64__arm';
  const pkgNeutral = 'OpenAI.Codex_26.9999.0.0_neutral__neu';
  const pkgHash = 'OpenAI.Codex_26.9999.0.0_x64__~hash';
  const newExe = makePkg(pkgNew);
  makePkg(pkgOld);
  const armExe = makePkg(pkgArm);
  makePkg(pkgNeutral);
  makePkg(pkgHash);

  const localRoot = path.join(root, 'localappdata');
  const binRoot = path.join(localRoot, 'OpenAI', 'Codex', 'bin');
  const hashOld = path.join(binRoot, 'hash-old');
  const hashNew = path.join(binRoot, 'hash-new');
  fs.mkdirSync(hashOld, { recursive: true });
  fs.mkdirSync(hashNew, { recursive: true });
  fs.writeFileSync(path.join(hashOld, 'codex.exe'), Buffer.from([0x4d, 0x5a, 1, 2]));
  const localNewExe = path.join(hashNew, 'codex.exe');
  fs.writeFileSync(localNewExe, Buffer.from([0x4d, 0x5a, 1, 2]));
  const oldTime = new Date(2020, 0, 1);
  fs.utimesSync(hashOld, oldTime, oldTime);
  const baseEnv = { CODEX_HOME: path.join(root, 'empty-home'), PATH: '', ProgramFiles: pf, LOCALAPPDATA: localRoot };

  let res = wakeW.resolveCodexBinary({ wake: {}, env: baseEnv, homeDir: root, platform: 'win32', arch: 'x64' });
  assert.equal(res.ok, true);
  assert.equal(res.path, newExe, 'MSIX 应优先于 LOCALAPPDATA 用户 bin，且版本数值降序选新');
  assert.equal(res.tried.some((item) => item.source === 'msix' && String(item.detail).includes(pkgNew)), true);

  res = wakeW.resolveCodexBinary({ wake: {}, env: baseEnv, homeDir: root, platform: 'win32', arch: 'arm64' });
  assert.equal(res.ok, true);
  assert.equal(res.path, armExe, 'arch=arm64 只选 arm64 包');

  const pf2 = path.join(root, 'pf2');
  const makePkg2 = (pkgName, bytes) => {
    const dir = path.join(pf2, 'WindowsApps', pkgName, 'app', 'resources');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'codex.exe');
    fs.writeFileSync(file, bytes);
    return file;
  };
  makePkg2('OpenAI.Codex_26.5000.0.0_x64__zero', Buffer.alloc(0));
  makePkg2('OpenAI.Codex_26.4000.0.0_x64__nomz', Buffer.from('NOPE'));
  const goodExe = makePkg2('OpenAI.Codex_26.3000.0.0_x64__good', Buffer.from([0x4d, 0x5a, 9]));
  res = wakeW.resolveCodexBinary({
    wake: {}, env: { ...baseEnv, ProgramFiles: pf2, LOCALAPPDATA: '' }, homeDir: root, platform: 'win32', arch: 'x64',
  });
  assert.equal(res.ok, true);
  assert.equal(res.path, goodExe);
  assert.equal(res.tried.some((item) => item.source === 'msix' && String(item.detail).includes('0 字节')), true);
  assert.equal(res.tried.some((item) => item.source === 'msix' && String(item.detail).includes('MZ')), true);

  const eaccesOpenFs = {
    ...fs,
    openSync(target, ...rest) {
      if (path.resolve(String(target)) === path.resolve(goodExe)) {
        const error = new Error('denied');
        error.code = 'EACCES';
        throw error;
      }
      return fs.openSync(target, ...rest);
    },
  };
  res = wakeW.resolveCodexBinary({
    wake: { binaryPath: goodExe }, env: baseEnv, homeDir: root, platform: 'win32', arch: 'x64', fsImpl: eaccesOpenFs,
  });
  assert.equal(res.ok, true);
  assert.equal(res.path, goodExe);
  assert.equal(String(res.tried[0].detail).includes('EACCES') && String(res.tried[0].detail).includes('放行'), true, res.tried[0].detail);

  const eaccesReadFs = {
    ...fs,
    openSync(target, ...rest) {
      if (path.resolve(String(target)) === path.resolve(goodExe)) return 999;
      return fs.openSync(target, ...rest);
    },
    readSync(fd, ...rest) {
      if (fd === 999) {
        const error = new Error('denied read');
        error.code = 'EACCES';
        throw error;
      }
      return fs.readSync(fd, ...rest);
    },
    closeSync(fd) {
      if (fd === 999) return;
      return fs.closeSync(fd);
    },
  };
  res = wakeW.resolveCodexBinary({
    wake: { binaryPath: goodExe }, env: baseEnv, homeDir: root, platform: 'win32', arch: 'x64', fsImpl: eaccesReadFs,
  });
  assert.equal(res.ok, true);
  assert.equal(res.path, goodExe);
  assert.equal(String(res.tried[0].detail).includes('EACCES') && String(res.tried[0].detail).includes('放行'), true, res.tried[0].detail);

  const epermFs = {
    ...fs,
    readdirSync(target, ...rest) {
      if (path.resolve(String(target)) === path.resolve(winApps)) {
        const error = new Error('denied');
        error.code = 'EPERM';
        throw error;
      }
      return fs.readdirSync(target, ...rest);
    },
  };
  res = wakeW.resolveCodexBinary({ wake: {}, env: baseEnv, homeDir: root, platform: 'win32', arch: 'x64', fsImpl: epermFs });
  assert.equal(res.ok, true);
  assert.equal(res.path, localNewExe, 'MSIX 根 EPERM 应不抛并落用户 bin，按 mtime 选新');
  assert.equal(res.tried.some((item) => item.source === 'msix' && String(item.detail).includes('EPERM')), true);

  res = wakeW.resolveCodexBinary({
    wake: {},
    env: { CODEX_HOME: path.join(root, 'empty-home'), PATH: path.join(root, 'no-bin'), ProgramFiles: path.join(root, 'no-pf'), LOCALAPPDATA: '' },
    homeDir: root,
    platform: 'win32',
    arch: 'x64',
  });
  assert.equal(res.ok, false);
  assert.equal(res.path, null);
  const sources = new Set(res.tried.map((item) => item.source));
  for (const source of ['config.toml', 'PATH', 'msix', 'localappdata']) {
    assert.equal(sources.has(source), true, `tried 应包含 ${source}：${JSON.stringify(res.tried)}`);
  }
});

test('precheckCodexThread：索引快路径、超 16MB 降级、sessions 深度边界、archived 平铺与 guardian 诱饵', (t) => {
  const root = wkwTemp(t);
  const target = wkwThreadV7;
  const other = '11111111-2222-4333-8444-555555555555';
  const makeHome = (label) => {
    const dir = path.join(root, label);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };

  const homeIndex = makeHome('home-index');
  fs.writeFileSync(path.join(homeIndex, 'session_index.jsonl'), `{broken\n${JSON.stringify({ id: target.toUpperCase() })}\n`, 'utf8');
  let res = wakeW.precheckCodexThread({ threadId: target, env: { CODEX_HOME: homeIndex }, homeDir: root });
  assert.equal(res.found, true);
  assert.equal(res.via, 'index');
  assert.equal(res.codexHome, homeIndex);
  assert.deepEqual(res.checked, [
    path.join(homeIndex, 'session_index.jsonl'),
    path.join(homeIndex, 'sessions'),
    path.join(homeIndex, 'archived_sessions'),
  ]);

  const homeSessions = makeHome('home-sessions');
  const bigIndex = path.join(homeSessions, 'session_index.jsonl');
  fs.writeFileSync(bigIndex, `${JSON.stringify({ id: target })}\n`, 'utf8');
  const dayDir = path.join(homeSessions, 'sessions', '2026', '12', '31');
  fs.mkdirSync(dayDir, { recursive: true });
  fs.writeFileSync(path.join(dayDir, `rollout-2026-12-31T10-00-00-${target}.jsonl`), '{}\n', 'utf8');
  const bigFs = {
    ...fs,
    statSync(targetPath, ...rest) {
      if (path.resolve(String(targetPath)) === path.resolve(bigIndex)) {
        return { isFile: () => true, size: 16 * 1024 * 1024 + 1 };
      }
      return fs.statSync(targetPath, ...rest);
    },
  };
  res = wakeW.precheckCodexThread({ threadId: target, env: { CODEX_HOME: homeSessions }, homeDir: root, fsImpl: bigFs });
  assert.equal(res.found, true);
  assert.equal(res.via, 'sessions');
  assert.equal(res.checked.some((item) => String(item).includes('index 跳过')), true, res.checked.join('\n'));

  const homeDeep = makeHome('home-deep');
  const deepDir = path.join(homeDeep, 'sessions', '2026', '12', '31', 'nested');
  fs.mkdirSync(deepDir, { recursive: true });
  fs.writeFileSync(path.join(deepDir, `rollout-2026-12-31T10-00-00-${target}.jsonl`), '{}\n', 'utf8');
  res = wakeW.precheckCodexThread({ threadId: target, env: { CODEX_HOME: homeDeep }, homeDir: root });
  assert.equal(res.found, false);
  assert.equal(res.via, null);

  const homeArchived = makeHome('home-archived');
  fs.mkdirSync(path.join(homeArchived, 'archived_sessions'), { recursive: true });
  fs.writeFileSync(path.join(homeArchived, 'archived_sessions', `rollout-2026-12-30T08-00-00-${target}.jsonl`), '{}\n', 'utf8');
  res = wakeW.precheckCodexThread({ threadId: target, env: { CODEX_HOME: homeArchived }, homeDir: root });
  assert.equal(res.found, true);
  assert.equal(res.via, 'archived_sessions');

  const homeDecoy = makeHome('home-decoy');
  const decoyDir = path.join(homeDecoy, 'sessions', '2026', '12', '31');
  fs.mkdirSync(decoyDir, { recursive: true });
  const decoyFile = path.join(decoyDir, `rollout-2026-12-31T23-59-59-${other}.jsonl`);
  fs.writeFileSync(decoyFile, '{}\n', 'utf8');
  res = wakeW.precheckCodexThread({ threadId: target, env: { CODEX_HOME: homeDecoy }, homeDir: root });
  assert.equal(res.found, false);
  assert.equal(res.via, null);
  assert.equal(res.checked.length, 3);
  assert.deepEqual(res.checked, [
    path.join(homeDecoy, 'session_index.jsonl'),
    path.join(homeDecoy, 'sessions'),
    path.join(homeDecoy, 'archived_sessions'),
  ]);
  assert.equal(res.checked.every((item) => path.isAbsolute(item)), true);
});

test('createDefaultRunner：spawn 参数、close、exit 提前 drain、超时 kill 后 exit drain 与 error/spawn 抛错', async () => {
  const spawnCalls = [];
  const runnerA = wakeW.createDefaultRunner({
    spawnImpl: (binary, args, options) => {
      spawnCalls.push({ binary, args, options });
      const child = wkwFakeChild();
      setImmediate(() => child.emit('close', 0));
      return child;
    },
  });
  const argsA = ['queue', '--thread', wkwThreadV7, '--message', 'hello $HOME; rm -rf /'];
  const resA = await runnerA('/fake/codex.exe', argsA, { timeoutMs: 1200 });
  assert.equal(resA.rc, 0);
  assert.equal(resA.timedOut, false);
  assert.equal(typeof resA.durationMs, 'number');
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].binary, '/fake/codex.exe');
  assert.deepEqual(spawnCalls[0].args, argsA);
  assert.equal(Array.isArray(spawnCalls[0].args), true);
  assert.equal(spawnCalls[0].options.shell, false);
  assert.equal(spawnCalls[0].options.windowsHide, true);
  assert.deepEqual(spawnCalls[0].options.stdio, ['ignore', 'pipe', 'pipe']);

  const runnerClose = wakeW.createDefaultRunner({
    spawnImpl: () => {
      const child = wkwFakeChild();
      setImmediate(() => child.emit('close', 3));
      return child;
    },
  });
  const resClose = await runnerClose('/fake/codex.exe', ['queue'], { timeoutMs: 1200 });
  assert.equal(resClose.rc, 3);
  assert.equal(resClose.timedOut, false);

  let childC = null;
  const runnerC = wakeW.createDefaultRunner({
    spawnImpl: () => {
      childC = wkwFakeChild();
      setTimeout(() => childC.emit('exit', 0), 1100);
      return childC;
    },
  });
  const startedC = Date.now();
  const resC = await runnerC('/fake/codex.exe', ['queue'], { timeoutMs: 1200 });
  const elapsedC = Date.now() - startedC;
  assert.equal(resC.rc, 0);
  assert.equal(resC.timedOut, false, 'exit 已观测后 timeoutMs 定时器不得误置 timedOut');
  assert.deepEqual(childC.killSignals, [], 'exit 已观测后不得再 kill 子进程');
  assert.ok(elapsedC >= 1500, `应在 exit 后 500ms drain 才 resolve，实际 ${elapsedC}ms`);
  assert.ok(elapsedC < 4500, `drain 不应悬挂过久，实际 ${elapsedC}ms`);

  let childD = null;
  const runnerD = wakeW.createDefaultRunner({
    spawnImpl: () => {
      childD = wkwFakeChild();
      childD.kill = (signal) => {
        childD.killSignals.push(signal);
        setTimeout(() => childD.emit('exit', null), 50);
        return true;
      };
      return childD;
    },
  });
  const resD = await runnerD('/fake/codex.exe', ['queue'], { timeoutMs: 300 });
  assert.equal(resD.rc, null);
  assert.equal(resD.timedOut, true);
  assert.deepEqual(childD.killSignals, ['SIGKILL']);
  assert.equal(childD.destroyedStdio.includes('stdout'), true);
  assert.equal(childD.destroyedStdio.includes('stderr'), true);
  childD.emit('close', 0);

  const runnerE = wakeW.createDefaultRunner({
    spawnImpl: () => {
      const child = wkwFakeChild();
      setImmediate(() => child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })));
      return child;
    },
  });
  const resE = await runnerE('/missing/codex.exe', ['queue'], { timeoutMs: 1200 });
  assert.equal(resE.rc, null);
  assert.equal(resE.timedOut, false);
  assert.equal(resE.spawnError, 'ENOENT');

  const runnerF = wakeW.createDefaultRunner({
    spawnImpl: () => {
      throw Object.assign(new Error('boom'), { code: 'EACCES' });
    },
  });
  const resF = await runnerF('/x', ['queue'], { timeoutMs: 1200 });
  assert.equal(resF.rc, null);
  assert.equal(resF.timedOut, false);
  assert.equal(resF.spawnError, 'EACCES');
});

test('ensureReport 默认兼容回归与 waitExpected:false 被动提示；ensurePassiveHint 有/无 pending', async (t) => {
  const root = wkwTemp(t);
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(path.join(stateDir, 'task-neko.notifications'), { recursive: true });
  const statePath = path.join(stateDir, 'task-neko.json');
  const idlePath = path.join(stateDir, 'task-neko-idle.json');
  const baseline = {
    version: 2,
    scope: 'scope-a',
    notifiedSnapshot: { chains: {}, notices: {} },
    pendingNotification: null,
    legacySeen: null,
    sequence: 3,
    notificationHistory: [],
    acknowledgedNotifications: [],
  };
  fs.writeFileSync(statePath, JSON.stringify({
    version: 2,
    scope: 'scope-a',
    notifiedSnapshot: { chains: {}, notices: {} },
    pendingNotification: {
      id: 'n-9',
      sequence: 5,
      events: [{ action: 'task_new', chain: 'demo' }],
      nextRetryAt: Date.now() + 60_000,
    },
    sequence: 5,
  }));
  fs.writeFileSync(idlePath, JSON.stringify({
    version: 2,
    scope: 'scope-a',
    notifiedSnapshot: { chains: {}, notices: {} },
    pendingNotification: null,
    sequence: 9,
  }));

  const twoArg = await watchW.ensureReport(statePath, baseline);
  const threeArg = await watchW.ensureReport(statePath, baseline, null);
  const fourArgTrue = await watchW.ensureReport(statePath, baseline, null, true);
  assert.deepEqual(twoArg, threeArg);
  assert.deepEqual(twoArg, fourArgTrue);
  assert.equal(twoArg.sequence, 5);
  assert.equal(twoArg.pendingNotificationId, 'n-9');
  assert.equal(twoArg.pendingSequence, 5);
  assert.equal(twoArg.next, watchW.ensureNextHint(5, 'n-9', 5));

  const idle = await watchW.ensureReport(idlePath, baseline);
  assert.equal(idle.sequence, 9);
  assert.equal(idle.pendingNotificationId, null);
  assert.equal(idle.next, watchW.ensureNextHint(9, null, null));

  const passive = await watchW.ensureReport(statePath, baseline, null, false);
  assert.equal(passive.sequence, 5);
  assert.equal(passive.pendingNotificationId, 'n-9');
  assert.equal(passive.pendingSequence, 5);
  assert.equal(passive.next, watchW.ensurePassiveHint(5, 'n-9', 5));
  assert.equal(passive.next.includes('ack --notification n-9'), true, passive.next);
  assert.equal(passive.next.includes('不挂 wait'), true, passive.next);
  assert.equal(passive.next.includes('WATCH_WAIT_NOT_EXPECTED'), true, passive.next);
  assert.equal(passive.next.includes('重挂受跟踪'), false, 'push/manual 模式不得催促重挂受跟踪 wait');
  assert.equal(passive.next.includes('wait --after-sequence'), false, passive.next);

  const passiveIdle = await watchW.ensureReport(idlePath, baseline, null, false);
  assert.equal(passiveIdle.next, watchW.ensurePassiveHint(9, null, null));
  assert.equal(passiveIdle.pendingNotificationId, null);
  assert.equal(passiveIdle.next.includes('不挂 wait'), true, passiveIdle.next);
  assert.equal(passiveIdle.next.includes('wait --after-sequence'), false, passiveIdle.next);

  const hintWithSeq = watchW.ensurePassiveHint(7, 'n-1', 7);
  assert.equal(hintWithSeq.includes('ack --notification n-1'), true, hintWithSeq);
  assert.equal(hintWithSeq.includes('（序号 7）'), true, hintWithSeq);
  assert.equal(hintWithSeq.includes('不挂 wait'), true, hintWithSeq);
  assert.equal(hintWithSeq.includes('WATCH_WAIT_NOT_EXPECTED'), true, hintWithSeq);

  const hintNoSeq = watchW.ensurePassiveHint(7, 'n-1');
  assert.equal(hintNoSeq.includes('ack --notification n-1'), true, hintNoSeq);
  assert.equal(hintNoSeq.includes('（序号'), false, hintNoSeq);

  const hintIdle = watchW.ensurePassiveHint(9, null, null);
  assert.equal(hintIdle.includes('当前无未确认批次'), true, hintIdle);
  assert.equal(hintIdle.includes('sequence=9'), true, hintIdle);
  assert.equal(hintIdle.includes('不挂 wait'), true, hintIdle);
  assert.equal(hintIdle.includes('push 模式'), true, hintIdle);
  assert.equal(hintIdle.includes('manual 模式'), true, hintIdle);
  assert.equal(hintIdle.includes('wait --after-sequence'), false, hintIdle);
});

test('status.wake：CLI 只读 status 三身份输出 wake.kind/waitExpected', (t) => {
  const root = wkwTemp(t, 'atw-wake-status-');
  const gitInit = spawnSync('git', ['init', '-q', root], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(gitInit.status, 0, gitInit.stderr);
  fs.writeFileSync(path.join(root, 'teamwork.config.json'), JSON.stringify({
    agents: [
      { id: 'boss', role: 'coordinator', host: os.hostname(), wake: { kind: 'manual-pending' } },
      { id: 'codex', role: 'executor', wake: { kind: 'codex-queue', threadId: wkwThreadV7 } },
      { id: 'neko', role: 'executor' },
    ],
  }));
  fs.mkdirSync(path.join(root, 'agentTeamWork', 'task', 'archive'), { recursive: true });
  fs.mkdirSync(path.join(root, 'agentTeamWork', 'report', 'archive'), { recursive: true });

  const runStatus = (agentEnv) => {
    const env = { ...process.env, TEAMWORK_WATCH_NO_REARM: '0' };
    delete env.TEAMWORK_AGENT;
    delete env.TEAMWORK_CONFIG;
    delete env.TEAMWORK_HOST;
    if (agentEnv) env.TEAMWORK_AGENT = agentEnv;
    const res = spawnSync(process.execPath, [wkwWatchScript, 'status'], {
      cwd: root, env, encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return JSON.parse(res.stdout);
  };

  const codexStatus = runStatus('codex');
  assert.equal(codexStatus.agent, 'codex');
  assert.equal(codexStatus.mode, 'task');
  assert.deepEqual(codexStatus.wake, { kind: 'codex-queue', waitExpected: false });

  const bossStatus = runStatus(null);
  assert.equal(bossStatus.agent, 'boss');
  assert.equal(bossStatus.mode, 'report');
  assert.deepEqual(bossStatus.wake, { kind: 'manual-pending', waitExpected: false });

  const nekoStatus = runStatus('neko');
  assert.equal(nekoStatus.agent, 'neko');
  assert.equal(nekoStatus.mode, 'task');
  assert.deepEqual(nekoStatus.wake, { kind: 'session-wait', waitExpected: true });
});

test('wake 契约补测④（N5-1）：P1 failed 后插队 notice 按全批事件重算补推 C 一次，落 ok 后 isRetry 短路', async (t) => {
  const fx = wkwWakeFixture(t, { wake: wkwPushWake({ minIntervalMs: 0 }) });
  const tNow = Date.now();
  const idP1 = wkwNf('b1');
  const idP2 = wkwNf('b2');
  wkwPutRecord(fx.watchStateDir, idP1, wkwInflight(idP1, {
    status: 'failed', spawnAt: tNow - 50_000, lastSpawnAt: tNow - 50_000, at: tNow - 50_000, rc: 1, errorCode: 'WAKE_SPAWN_FAILED',
  }));
  const taskFile = '/mailbox/task/task-gamma-boss@codex.md';
  const taskEv = wkwEvent('new_task', 'gamma', { name: 'task-gamma-boss@codex.md' });
  const noticeEv = { action: 'notice_new', kind: 'notice', chain: 'notice-1', name: 'notice-1-boss@codex.md' };
  const eventP2 = {
    ...wkwWakeEvent({
      notificationId: idP2,
      previousPending: idP1,
      isRetry: false,
      actionableTasks: ['task-gamma-boss@codex.md'],
      currentAssignments: [wkwAssign('gamma', { file: taskFile })],
      events: [taskEv, noticeEv],
      freshEvents: [noticeEv],
    }),
    directory: '/mailbox/task',
  };
  const calls = [];
  const runner = async (binary, argv) => {
    calls.push(argv);
    return { rc: 0, timedOut: false, durationMs: 3 };
  };
  const pushed = await wakeW.runWakeHook(fx.hookOptions('codex', { event: eventP2, now: tNow, runner }));
  assert.equal(pushed.result, 'pushed', JSON.stringify(pushed));
  assert.equal(pushed.reason, 'direct');
  assert.equal(calls.length, 1, 'P1 failed 不算已妥善处理，插队 notice 批须从 event.events 重算补推 C');
  assert.ok(calls[0][4].includes(`id=${idP2}`) && calls[0][4].includes('pending --mode task'), calls[0][4]);
  assert.ok(pushed.targetFiles.some((file) => String(file).includes('task-gamma-boss@codex.md')), JSON.stringify(pushed.targetFiles));
  const recP2 = wkwReadJson(wakeW.wakeRecordPathFor(fx.watchStateDir, idP2));
  assert.equal(recP2.status, 'ok');

  const retry = await wakeW.runWakeHook(fx.hookOptions('codex', {
    event: { ...eventP2, isRetry: true }, now: tNow + 60_000, runner,
  }));
  assert.equal(retry.result, 'short_circuit');
  assert.equal(calls.length, 1, '落 ok 后 60s 重投必须 0 spawn');
});

test('wake 契约补测⑤⑥：P1 陈旧 inflight 后插队 notice 补推；新鲜 inflight 后插队 notice 不重推', async (t) => {
  const taskFile = '/mailbox/task/task-gamma-boss@codex.md';
  const taskEv = wkwEvent('new_task', 'gamma', { name: 'task-gamma-boss@codex.md' });
  const noticeEv = { action: 'notice_new', kind: 'notice', chain: 'notice-2', name: 'notice-2-boss@codex.md' };

  const fxStale = wkwWakeFixture(t, { wake: wkwPushWake({ minIntervalMs: 0 }) });
  const tStale = Date.now();
  const idS1 = wkwNf('b3');
  const idS2 = wkwNf('b4');
  wkwPutRecord(fxStale.watchStateDir, idS1, wkwInflight(idS1, { spawnAt: tStale - 31_000, lastSpawnAt: tStale - 31_000 }));
  const evStale = wkwWakeEvent({
    notificationId: idS2, previousPending: idS1, actionableTasks: ['task-gamma-boss@codex.md'],
    currentAssignments: [wkwAssign('gamma', { file: taskFile })], events: [taskEv, noticeEv], freshEvents: [noticeEv],
  });
  const callsStale = [];
  const resStale = await wakeW.runWakeHook(fxStale.hookOptions('codex', {
    event: evStale, now: tStale, runner: async (b, argv) => { callsStale.push(argv); return { rc: 0, timedOut: false, durationMs: 2 }; },
  }));
  assert.equal(resStale.result, 'pushed');
  assert.equal(callsStale.length, 1, '陈旧 inflight 不可视为已处理，须重算补推');

  const fxFresh = wkwWakeFixture(t, { wake: wkwPushWake({ minIntervalMs: 0 }) });
  const tFresh = Date.now();
  const idF1 = wkwNf('b5');
  const idF2 = wkwNf('b6');
  wkwPutRecord(fxFresh.watchStateDir, idF1, wkwInflight(idF1, { spawnAt: tFresh - 1000, lastSpawnAt: tFresh - 1000 }));
  const evFresh = wkwWakeEvent({
    notificationId: idF2, previousPending: idF1, actionableTasks: ['task-gamma-boss@codex.md'],
    currentAssignments: [wkwAssign('gamma', { file: taskFile })], events: [taskEv, noticeEv], freshEvents: [noticeEv],
  });
  let freshCalls = 0;
  const resFresh = await wakeW.runWakeHook(fxFresh.hookOptions('codex', {
    event: evFresh, now: tFresh, runner: async () => { freshCalls += 1; return { rc: 0, timedOut: false, durationMs: 2 }; },
  }));
  assert.equal(resFresh.result, 'skip', '新鲜 inflight 视为在途已处理，仅看插队 freshEvents（notice）无工作事件→skip');
  assert.equal(freshCalls, 0, 'P1 新鲜 inflight 时不得对 P1 任务重复推送');
});

test('wake 契约补测⑦与外部删档：当前记录仍在时 isRetry 短路 0 spawn；删档后补推至多 1 次并重建记录', async (t) => {
  const fx = wkwWakeFixture(t, { wake: wkwPushWake({ minIntervalMs: 0 }) });
  const tNow = Date.now();
  const idP1 = wkwNf('c1');
  wkwPutRecord(fx.watchStateDir, idP1, wkwInflight(idP1, {
    status: 'failed', spawnAt: tNow - 70_000, lastSpawnAt: tNow - 70_000, at: tNow - 70_000, rc: 1, errorCode: 'WAKE_SPAWN_FAILED',
  }));
  const retryEvent = { ...wkwDirectEvent('gamma', idP1), isRetry: true, previousPending: null };
  let calls = 0;
  const runner = async () => { calls += 1; return { rc: 0, timedOut: false, durationMs: 2 }; };
  const first = await wakeW.runWakeHook(fx.hookOptions('codex', { event: retryEvent, now: tNow, runner }));
  assert.equal(first.result, 'short_circuit');
  assert.equal(first.reason, 'retry_already_recorded');
  assert.equal(calls, 0, 'failed 记录已落盘时 isRetry 外层短路不风暴');

  fs.rmSync(wakeW.wakeRecordPathFor(fx.watchStateDir, idP1), { force: true });
  const afterDelete = await wakeW.runWakeHook(fx.hookOptions('codex', { event: retryEvent, now: tNow + 1000, runner }));
  assert.equal(afterDelete.result, 'pushed');
  assert.equal(calls, 1, '外部删档后 isRetry 允许补推 1 次并重建记录');
  const rebuilt = wkwReadJson(wakeW.wakeRecordPathFor(fx.watchStateDir, idP1));
  assert.equal(rebuilt.status, 'ok');
  const again = await wakeW.runWakeHook(fx.hookOptions('codex', { event: retryEvent, now: tNow + 2000, runner }));
  assert.equal(again.result, 'short_circuit');
  assert.equal(calls, 1, '重建记录后再次 isRetry 必须 0 spawn');
});

test('wake 契约补测⑧（N6-1）：handoff spawn rc=1 提交 failed 保留 B 压制；P2 notice 再触发 handoff 推 B 一次并清压制', async (t) => {
  const fx = wkwWakeFixture(t, { wake: wkwPushWake({ minIntervalMs: 0 }) });
  const t0 = Date.now();
  const idH1 = wkwNf('c2');
  const idH2 = wkwNf('c3');
  const supPath = wakeW.wakeSuppressionPathFor(fx.watchStateDir, 'task', 'codex');
  fs.mkdirSync(path.dirname(supPath), { recursive: true });
  fs.writeFileSync(supPath, JSON.stringify([{ chain: 'beta', blockingChains: ['alpha'], suppressedAt: t0 }]), 'utf8');

  const archivedAlpha = { action: 'task_archived', kind: 'task', chain: 'alpha', name: 'task-alpha-boss@codex.md' };
  const noticeEv = { action: 'notice_new', kind: 'notice', chain: 'notice-3', name: 'notice-3-boss@codex.md' };
  const eventH1 = wkwWakeEvent({
    notificationId: idH1, previousPending: null, isRetry: false,
    actionableTasks: ['task-beta-boss@codex.md'],
    currentAssignments: [wkwAssign('alpha'), wkwAssign('beta')],
    events: [archivedAlpha], freshEvents: [archivedAlpha],
  });
  const argvList = [];
  const rcQueue = [1, 0];
  const runner = async (b, argv) => {
    argvList.push(argv);
    return { rc: rcQueue.shift() ?? 0, timedOut: false, durationMs: 4 };
  };
  const failedPush = await wakeW.runWakeHook(fx.hookOptions('codex', { event: eventH1, now: t0, runner }));
  assert.equal(failedPush.result, 'failed', JSON.stringify(failedPush));
  assert.equal(failedPush.reason, 'handoff');
  assert.equal(wkwReadJson(wakeW.wakeRecordPathFor(fx.watchStateDir, idH1)).status, 'failed');
  const keptSup = wakeW.readSuppressionEntries(fx.watchStateDir, 'task', 'codex').entries;
  assert.equal(keptSup.some((entry) => entry.chain === 'beta'), true, 'N6-1：handoff 推送 failed 必须 saveMergeKeep 保留 B 的压制项');

  const eventH2 = wkwWakeEvent({
    notificationId: idH2, previousPending: idH1, isRetry: false,
    actionableTasks: ['task-beta-boss@codex.md'],
    currentAssignments: [wkwAssign('beta')],
    events: [archivedAlpha, noticeEv], freshEvents: [noticeEv],
  });
  const retriedHandoff = await wakeW.runWakeHook(fx.hookOptions('codex', { event: eventH2, now: t0 + 1000, runner }));
  assert.equal(retriedHandoff.result, 'pushed', JSON.stringify(retriedHandoff));
  assert.equal(retriedHandoff.reason, 'handoff');
  assert.equal(argvList.length, 2, 'H1 failed + P2 后 handoff 恰补推 B 1 次（合计 spawn 2 次）');
  assert.ok(argvList[1][4].includes('pending --mode task') && argvList[1][4].includes(`id=${idH2}`), argvList[1][4]);
  assert.ok(retriedHandoff.targetFiles.some((file) => String(file).includes('task-beta-boss@codex.md')), JSON.stringify(retriedHandoff.targetFiles));
  assert.deepEqual(wakeW.readSuppressionEntries(fx.watchStateDir, 'task', 'codex').entries, [], '推送成功后 B 压制项应清空');
});

test('wake 契约补测⑨：completePushAttempt failed 成功删除当前新 pending 的 skip 记录，P2 isRetry 重算补推一次', async (t) => {
  const fx = wkwWakeFixture(t, { wake: wkwPushWake({ minIntervalMs: 0 }) });
  const tNow = Date.now();
  const idOld = wkwNf('c4');
  const idCur = wkwNf('c5');
  wkwPutRecord(fx.watchStateDir, idOld, wkwInflight(idOld, { attemptId: 'att-skip-clean', agent: 'codex' }));
  wkwPutRecord(fx.watchStateDir, idCur, {
    v: 1, notificationId: idCur, agent: 'codex', mode: 'task', status: 'skip', decisionReason: 'no_actionable_event',
    spawnAt: null, lastSpawnAt: null, at: tNow - 1000, attemptId: null, pid: null, rc: null, durationMs: null,
    binaryResolved: null, errorCode: null,
  });
  const skipPath = wakeW.wakeRecordPathFor(fx.watchStateDir, idCur);
  const statePath = path.join(fx.watchStateDir, 'task-codex.json');
  wkwWriteJson(statePath, wkwPendingState(idCur));

  const res = wakeW.completePushAttempt({
    watchStateDir: fx.watchStateDir, mode: 'task', agent: 'codex',
    notificationId: idOld, attemptId: 'att-skip-clean', stateFilePath: statePath,
    outcome: { rc: 1, timedOut: false, spawnError: null, durationMs: 3 }, now: tNow,
  });
  assert.deepEqual(res, { committed: true, ok: false, errorCode: 'WAKE_SPAWN_FAILED' });
  assert.equal(fs.existsSync(skipPath), false, '旧尝试 failed 提交后须在同锁内删除当前新 pending 的 skip 记录');
  assert.equal(wkwReadJson(wakeW.wakeRecordPathFor(fx.watchStateDir, idOld)).status, 'failed');
  assert.equal(fs.existsSync(wakeW.wakePushLockPathFor(fx.watchStateDir, 'task', 'codex')), false);

  let calls = 0;
  const retryRes = await wakeW.runWakeHook(fx.hookOptions('codex', {
    event: { ...wkwDirectEvent('gamma', idCur), isRetry: true }, now: tNow + 1000,
    runner: async () => { calls += 1; return { rc: 0, timedOut: false, durationMs: 2 }; },
  }));
  assert.equal(retryRes.result, 'pushed');
  assert.equal(calls, 1, 'skip 记录被清理后 P2 的 isRetry 不再短路，重算补推 C 一次');
});

test('wake 契约补测§7.4④⑤：skip 记录写失败与压制表写失败均不抛错、落 failed 审计、释放锁', async (t) => {
  const makeSkipEvent = (nid) => {
    const noticeEv = { action: 'notice_new', kind: 'notice', chain: 'notice-skip', name: 'notice-skip-boss@codex.md' };
    return wkwWakeEvent({ notificationId: nid, freshEvents: [noticeEv], events: [noticeEv] });
  };
  const captureStderr = () => {
    const lines = [];
    const orig = console.error;
    console.error = (...args) => { lines.push(args.map(String).join(' ')); };
    return { lines, restore: () => { console.error = orig; } };
  };

  // ④ saveReplace 成功但写 skip 记录 renameSync 抛错
  const fxA = wkwWakeFixture(t, { wake: wkwPushWake({ minIntervalMs: 0 }) });
  const nidA = wkwNf('d3');
  const recPathA = wakeW.wakeRecordPathFor(fxA.watchStateDir, nidA);
  const supPathA = wakeW.wakeSuppressionPathFor(fxA.watchStateDir, 'task', 'codex');
  const lockPathA = wakeW.wakePushLockPathFor(fxA.watchStateDir, 'task', 'codex');
  const fsImplA = {
    ...fs,
    renameSync(src, dest) {
      if (String(dest) === recPathA) {
        const err = new Error('injected skip record rename failure');
        err.code = 'EIO';
        throw err;
      }
      return fs.renameSync(src, dest);
    },
  };
  const capA = captureStderr();
  let resA;
  try {
    resA = await wakeW.runWakeHook(fxA.hookOptions('codex', {
      event: makeSkipEvent(nidA), now: Date.now(), fsImpl: fsImplA,
    }));
  } finally {
    capA.restore();
  }
  assert.equal(resA.result, 'failed');
  assert.equal(resA.action, 'skip_failed');
  assert.equal(resA.errorCode, 'WAKE_SKIP_RECORD_WRITE_FAILED');
  assert.ok(capA.lines.some((line) => line.includes('WAKE_SKIP_RECORD_WRITE_FAILED')));
  assert.equal(fs.existsSync(recPathA), false);
  assert.equal(fs.existsSync(supPathA), true, 'saveReplace 已成功，压制表文件应存在');
  assert.equal(fs.existsSync(lockPathA), false, 'skip 写失败必须释放短锁');
  const auditA = wkwAuditEntries(fxA.watchStateDir).at(-1);
  assert.equal(auditA.result, 'failed');
  assert.equal(auditA.errorCode, 'WAKE_SKIP_RECORD_WRITE_FAILED');

  // ⑤ saveReplace 本身写压制表失败返回 false → 不写 skip 记录 + stderr WAKE_SUPPRESSION_WRITE_FAILED
  const fxB = wkwWakeFixture(t, { wake: wkwPushWake({ minIntervalMs: 0 }) });
  const nidB = wkwNf('d4');
  const recPathB = wakeW.wakeRecordPathFor(fxB.watchStateDir, nidB);
  const supPathB = wakeW.wakeSuppressionPathFor(fxB.watchStateDir, 'task', 'codex');
  const lockPathB = wakeW.wakePushLockPathFor(fxB.watchStateDir, 'task', 'codex');
  const fsImplB = {
    ...fs,
    renameSync(src, dest) {
      if (String(dest) === supPathB) {
        const err = new Error('injected suppression rename ENOSPC');
        err.code = 'ENOSPC';
        throw err;
      }
      return fs.renameSync(src, dest);
    },
  };
  const capB = captureStderr();
  let resB;
  try {
    resB = await wakeW.runWakeHook(fxB.hookOptions('codex', {
      event: makeSkipEvent(nidB), now: Date.now(), fsImpl: fsImplB,
    }));
  } finally {
    capB.restore();
  }
  assert.equal(resB.action, 'skip_failed');
  assert.equal(resB.result, 'failed');
  assert.equal(resB.errorCode, 'WAKE_SUPPRESSION_WRITE_FAILED');
  assert.ok(capB.lines.some((line) => line.includes('WAKE_SUPPRESSION_WRITE_FAILED')));
  assert.equal(fs.existsSync(recPathB), false, '压制表保存失败时不得写 skip 记录');
  assert.equal(fs.existsSync(lockPathB), false);
  const auditB = wkwAuditEntries(fxB.watchStateDir).at(-1);
  assert.equal(auditB.result, 'failed');
  assert.equal(auditB.errorCode, 'WAKE_SUPPRESSION_WRITE_FAILED');

  const retryOk = await wakeW.runWakeHook(fxB.hookOptions('codex', {
    event: { ...makeSkipEvent(nidB), isRetry: true }, now: Date.now() + 1000,
  }));
  assert.equal(retryOk.result, 'skip', '解除故障后下次重投可正常保存 skip');
  assert.equal(fs.existsSync(recPathB), true);
});

test('wake 契约补测§7.4e：自动 push 锁内写 inflight 抛错返回 write_failed、放锁、saveMergeKeep 保留压制并落失败审计', async (t) => {
  const fx = wkwWakeFixture(t, { wake: wkwPushWake({ minIntervalMs: 0 }) });
  const tNow = Date.now();
  const nid = wkwNf('d5');
  const recPath = wakeW.wakeRecordPathFor(fx.watchStateDir, nid);
  const supPath = wakeW.wakeSuppressionPathFor(fx.watchStateDir, 'task', 'codex');
  const lockPath = wakeW.wakePushLockPathFor(fx.watchStateDir, 'task', 'codex');
  fs.mkdirSync(path.dirname(supPath), { recursive: true });
  fs.writeFileSync(supPath, JSON.stringify([{ chain: 'keep-me', blockingChains: ['other'], suppressedAt: tNow - 1000 }]), 'utf8');
  const fsImpl = {
    ...fs,
    renameSync(src, dest) {
      if (String(dest) === recPath) {
        const err = new Error('injected inflight write ENOSPC');
        err.code = 'ENOSPC';
        throw err;
      }
      return fs.renameSync(src, dest);
    },
  };
  let calls = 0;
  const res = await wakeW.runWakeHook(fx.hookOptions('codex', {
    event: wkwDirectEvent('gamma', nid), now: tNow, fsImpl,
    runner: async () => { calls += 1; return { rc: 0, timedOut: false, durationMs: 2 }; },
  }));
  assert.equal(res.action, 'write_failed', JSON.stringify(res));
  assert.equal(res.result, 'failed');
  assert.equal(res.errorCode, 'ENOSPC');
  assert.equal(calls, 0, 'inflight 未落盘不得执行 runner');
  assert.equal(fs.existsSync(recPath), false);
  assert.equal(fs.existsSync(lockPath), false, 'write_failed 后短锁必须已释放');
  const recordsDir = path.dirname(recPath);
  if (fs.existsSync(recordsDir)) {
    assert.deepEqual(fs.readdirSync(recordsDir).filter((name) => name.endsWith('.tmp')), [], '不得残留临时文件');
  }
  const supAfter = wakeW.readSuppressionEntries(fx.watchStateDir, 'task', 'codex');
  assert.equal(supAfter.entries.some((entry) => entry.chain === 'keep-me'), true, 'saveMergeKeep 应保留原压制表项');
  const audit = wkwAuditEntries(fx.watchStateDir).at(-1);
  assert.equal(audit.result, 'failed');
  assert.equal(audit.errorCode, 'ENOSPC');
});

test('wake 契约补测手动锁内①~③与清理兜底：临界区抛错归一 failed JSON 且放锁；commit_error 重调后 commit_deferred；skip 清理异常不阻断提交', async (t) => {
  // ① 手动锁内写 inflight renameSync 抛错
  const fx1 = wkwWakeFixture(t, { wake: wkwPushWake({ minIntervalMs: 0 }) });
  wkwWriteTask(fx1, 'task-gamma-boss@codex.md');
  const d1 = await fx1.scan({ now: Date.now() });
  await d1.confirm({ requireAck: true });
  const recPath1 = wakeW.wakeRecordPathFor(fx1.watchStateDir, d1.event.notificationId);
  const lockPath1 = wakeW.wakePushLockPathFor(fx1.watchStateDir, 'task', 'codex');
  const fsImpl1 = {
    ...fs,
    renameSync(src, dest) {
      if (String(dest) === recPath1) {
        const err = new Error('manual inflight rename ENOSPC');
        err.code = 'ENOSPC';
        throw err;
      }
      return fs.renameSync(src, dest);
    },
  };
  let runnerCalls1 = 0;
  const out1 = await wakeW.executeManualWake(fx1.hookOptions('codex', {
    mailboxRoot: fx1.mailboxRoot, fsImpl: fsImpl1, now: Date.now(),
    runner: async () => { runnerCalls1 += 1; return { rc: 0, timedOut: false, durationMs: 2 }; },
  }));
  assert.equal(out1.exitCode, 1);
  assert.equal(out1.stdoutObj.status, 'failed');
  assert.equal(out1.stdoutObj.code, 'ENOSPC');
  assert.doesNotThrow(() => JSON.stringify(out1.stdoutObj));
  assert.equal(fs.existsSync(lockPath1), false, '手动临界区抛错必须释放 push.lock');
  assert.equal(runnerCalls1, 0);
  assert.equal(wkwAuditEntries(fx1.watchStateDir).at(-1).result, 'failed');

  // ② 锁内 readPendingStateSync 抛 WATCH_STATE_CORRUPT（取锁后 hook 改写坏 state）
  const fx2 = wkwWakeFixture(t, { wake: wkwPushWake({ minIntervalMs: 0 }) });
  wkwWriteTask(fx2, 'task-gamma-boss@codex.md');
  const d2 = await fx2.scan({ now: Date.now() });
  await d2.confirm({ requireAck: true });
  const lockPath2 = wakeW.wakePushLockPathFor(fx2.watchStateDir, 'task', 'codex');
  let corrupted = false;
  const out2 = await wakeW.executeManualWake(fx2.hookOptions('codex', {
    mailboxRoot: fx2.mailboxRoot, now: Date.now(),
    hooks: {
      afterCreateVerify() {
        if (corrupted) return;
        corrupted = true;
        fs.writeFileSync(fx2.hookOptions('codex').stateFilePath, '{broken-state-json', 'utf8');
      },
    },
  }));
  assert.equal(corrupted, true);
  assert.equal(out2.exitCode, 1);
  assert.deepEqual(out2.stdoutObj, { status: 'failed', code: 'WATCH_STATE_CORRUPT' });
  assert.equal(fs.existsSync(lockPath2), false);

  // ③ completePushAttempt commit_error 重调一次仍失败 → commit_deferred；记录保持 inflight；短锁释放
  const fx3 = wkwWakeFixture(t, { wake: wkwPushWake({ minIntervalMs: 0 }) });
  wkwWriteTask(fx3, 'task-gamma-boss@codex.md');
  const d3 = await fx3.scan({ now: Date.now() });
  await d3.confirm({ requireAck: true });
  const recPath3 = wakeW.wakeRecordPathFor(fx3.watchStateDir, d3.event.notificationId);
  const lockPath3 = wakeW.wakePushLockPathFor(fx3.watchStateDir, 'task', 'codex');
  let recordRenames = 0;
  const fsImpl3 = {
    ...fs,
    renameSync(src, dest) {
      if (String(dest) === recPath3) {
        recordRenames += 1;
        if (recordRenames > 1) {
          const err = new Error('commit rename EIO');
          err.code = 'EIO';
          throw err;
        }
      }
      return fs.renameSync(src, dest);
    },
  };
  let runnerCalls3 = 0;
  const out3 = await wakeW.executeManualWake(fx3.hookOptions('codex', {
    mailboxRoot: fx3.mailboxRoot, fsImpl: fsImpl3, now: Date.now(),
    runner: async () => { runnerCalls3 += 1; return { rc: 0, timedOut: false, durationMs: 2 }; },
  }));
  assert.equal(runnerCalls3, 1);
  assert.ok(recordRenames >= 3, `临界区 1 次 inflight + 两次 completePushAttempt 尝试，实际 rename=${recordRenames}`);
  assert.equal(out3.exitCode, 0);
  assert.equal(out3.stdoutObj.status, 'in_progress');
  assert.equal(out3.stdoutObj.reason, 'commit_deferred');
  assert.equal(out3.auditResult, 'commit_deferred');
  assert.equal(wkwReadJson(recPath3).status, 'inflight', 'commit_error 不得覆盖原 inflight 记录');
  assert.equal(fs.existsSync(lockPath3), false);

  // completePushAttempt 本身不抛并返回 commit_error；以及 !ok 清理 readPendingStateSync 抛错时 best-effort 吞掉仍提交 failed
  const fx4 = wkwWakeFixture(t, { wake: wkwPushWake({ minIntervalMs: 0 }) });
  const idCl = wkwNf('d6');
  wkwPutRecord(fx4.watchStateDir, idCl, wkwInflight(idCl, { attemptId: 'att-clean-4', agent: 'codex' }));
  const badState = path.join(fx4.watchStateDir, 'bad-state.json');
  fs.writeFileSync(badState, '{bad-json', 'utf8');
  const origErr = console.error;
  const errLines = [];
  console.error = (...args) => { errLines.push(args.map(String).join(' ')); };
  let commitRes;
  try {
    commitRes = wakeW.completePushAttempt({
      watchStateDir: fx4.watchStateDir, mode: 'task', agent: 'codex',
      notificationId: idCl, attemptId: 'att-clean-4', stateFilePath: badState,
      outcome: { rc: 1, timedOut: false, spawnError: null, durationMs: 2 }, now: Date.now(),
    });
  } finally {
    console.error = origErr;
  }
  assert.deepEqual(commitRes, { committed: true, ok: false, errorCode: 'WAKE_SPAWN_FAILED' });
  assert.ok(errLines.some((line) => line.includes('WAKE_SKIP_CLEANUP_FAILED')));
  assert.equal(wkwReadJson(wakeW.wakeRecordPathFor(fx4.watchStateDir, idCl)).status, 'failed');
  assert.equal(fs.existsSync(wakeW.wakePushLockPathFor(fx4.watchStateDir, 'task', 'codex')), false);
});

test('wake 契约补测§7.3 源码时序守卫与锁读回复核：confirm < runWakeHook(try 内) < rearm < return 0；afterCreateVerify token 不符 lock_lost 不删锁', (t) => {
  const src = fs.readFileSync(wkwWatchScript, 'utf8').replace(/\r\n/g, '\n');
  const start = src.indexOf('\n      if (delivery) {\n');
  assert.ok(start >= 0);
  const end = src.indexOf('\n      await sleepUnlessStopped(', start);
  assert.ok(end > start);
  const block = src.slice(start, end);
  const iConfirm = block.indexOf('delivery.confirm');
  const iHook = block.indexOf('runWakeHook(');
  const iRearm = block.indexOf('rearmAfterRelease =');
  const iReturn = block.indexOf('return 0;');
  assert.ok(iConfirm > 0 && iHook > iConfirm && iRearm > iHook && iReturn > iRearm,
    `源码顺序须 confirm(${iConfirm}) < runWakeHook(${iHook}) < rearm(${iRearm}) < return 0(${iReturn})`);
  const iTry = block.indexOf('try {', iConfirm);
  assert.ok(iTry > iConfirm && iTry < iHook, 'runWakeHook 调用必须包在 delivery.confirm 之后的 try 块内');

  const root = wkwTemp(t, 'atw-wake-lock-verify-');
  const lockRes = wakeW.acquirePushMutex(root, 'task', 'codex', {
    maxWaitMs: 0,
    hooks: {
      afterCreateVerify(lockPath) {
        fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'intruder-token', at: Date.now() }), 'utf8');
      },
    },
  });
  assert.equal(lockRes.ok, false);
  assert.equal(lockRes.reason, 'lock_lost');
  const lockFile = wakeW.wakePushLockPathFor(root, 'task', 'codex');
  assert.equal(fs.existsSync(lockFile), true, 'lock_lost 不得误删已被替换的根锁文件');
  assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).token, 'intruder-token');
});

const waaRepoRoot = path.resolve(scriptsDir, '..');
const waaScriptsDir = path.join(waaRepoRoot, 'scripts');
const waaWatchScript = path.join(waaScriptsDir, 'mailbox-watch.mjs');
const waaChainScript = path.join(waaScriptsDir, 'chain-status.mjs');
const waaThreadV7 = '01a2cb88-d06a-7960-8b8c-864dbeaf6afd';
const waaMinute = 60_000;

function waaConfig() {
  return {
    agents: [
      { id: 'boss', role: 'coordinator' },
      { id: 'neko', role: 'executor' },
      { id: 'puma', role: 'executor' },
    ],
  };
}

function waaHash(text) {
  return createHash('sha256').update(text).digest('hex');
}

function waaNf(suffix) {
  return `nf-${String(suffix).padStart(20, '0')}`;
}

function waaTemp(t, prefix = 'atw-sa-w-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 }));
  return root;
}

function waaWriteJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function waaReadJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function waaPushWake(extra = {}) {
  return { kind: 'codex-queue', threadId: waaThreadV7, ...extra };
}

function waaPutRecord(watchStateDir, notificationId, record) {
  const file = wakeA.wakeRecordPathFor(watchStateDir, notificationId);
  waaWriteJson(file, record);
  return file;
}

function waaWakeFixture(t, { wake = waaPushWake(), extraExecutors = [] } = {}) {
  const root = waaTemp(t);
  const mailboxRoot = path.join(root, 'mailbox');
  for (const kind of ['task', 'report']) fs.mkdirSync(path.join(mailboxRoot, kind, 'archive'), { recursive: true });
  const watchStateDir = path.join(root, 'state');
  fs.mkdirSync(watchStateDir, { recursive: true });
  const mainRoot = path.join(root, 'repo');
  fs.mkdirSync(mainRoot, { recursive: true });
  const workRoot = path.join(root, 'work');
  fs.mkdirSync(workRoot, { recursive: true });
  const codexHome = path.join(root, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const config = {
    agents: [
      { id: 'boss', role: 'coordinator' },
      { id: 'codex', role: 'executor', wake },
      ...extraExecutors,
    ],
  };
  const fakeBinary = path.join(root, 'fake-codex.exe');
  fs.writeFileSync(fakeBinary, Buffer.concat([Buffer.from('MZ'), Buffer.from([0x90, 0x00, 0x66, 0x61, 0x6b, 0x65])]));
  const threadIds = [wake?.threadId, ...extraExecutors.map((agent) => agent.wake?.threadId)].filter(Boolean);
  if (threadIds.length > 0) {
    fs.writeFileSync(
      path.join(codexHome, 'session_index.jsonl'),
      `${threadIds.map((id) => JSON.stringify({ id })).join('\n')}\n`,
      'utf8',
    );
  }
  const env = { CODEX_HOME: codexHome, PATH: '', ProgramFiles: path.join(root, 'pf-empty'), LOCALAPPDATA: '' };
  const scan = (options = {}) => watchA.scanMailboxOnce({
    mode: 'task', agent: 'codex', mailboxRoot, stateDir: watchStateDir, config, ...options,
  });
  const hookOptions = (agent = 'codex', overrides = {}) => {
    const record = config.agents.find((item) => item.id === agent);
    return {
      config,
      agent,
      mode: 'task',
      mainRoot,
      workRoot,
      watchStateDir,
      stopFilePath: path.join(watchStateDir, `task-${agent}.stop`),
      stateFilePath: path.join(watchStateDir, `task-${agent}.json`),
      watchScriptAbsPosix: wakeA.toPosixPath(waaWatchScript),
      env,
      homeDir: root,
      platform: process.platform,
      arch: process.arch,
      runner: async () => ({ rc: 0, timedOut: false, durationMs: 5 }),
      ...(record?.wake?.threadId ? { threadId: record.wake.threadId } : {}),
      ...(record?.wake?.binaryPath ? { binaryPath: record.wake.binaryPath } : { binaryPath: fakeBinary }),
      ...overrides,
    };
  };
  return { root, mailboxRoot, watchStateDir, mainRoot, workRoot, codexHome, config, fakeBinary, env, scan, hookOptions };
}

function waaWriteTask(fx, name, content = '# task\n') {
  const file = path.join(fx.mailboxRoot, 'task', name);
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

function waaMailboxDirs(root) {
  for (const kind of ['task', 'report']) fs.mkdirSync(path.join(root, kind, 'archive'), { recursive: true });
}

function waaWriteFile(root, rel, content = '# content\n') {
  const file = path.join(root, rel);
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

function waaAtomicWrite(file, content, ageMs = 0) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  if (ageMs > 0) {
    const when = new Date(Date.now() - ageMs);
    fs.utimesSync(file, when, when);
  }
  return file;
}

function waaDeadPid() {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const child = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8', timeout: 20_000, windowsHide: true });
    const pid = child.pid;
    assert.ok(Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid, `应取得正整数子进程 pid：${pid}`);
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch (error) {
      alive = error.code !== 'ESRCH';
    }
    if (!alive) return pid;
  }
  throw new Error('无法获取确认 ESRCH 的死 pid');
}

function waaCliArgsEnv() {
  return { ...process.env, TEAMWORK_CONFIG: '', TEAMWORK_AGENT: '', TEAMWORK_HOST: '' };
}

test('阶段 A 快照稀疏 chainStatuses 查询键对拍与调度输出一致', async (t) => {
  const root = waaTemp(t, 'atw-waa-snap-');
  waaMailboxDirs(root);
  waaWriteFile(root, 'task/task-alpha-boss@neko.md');
  waaWriteFile(root, 'task/task-beta-boss@neko.md');
  waaWriteFile(root, 'task/task-gammaR1-boss@neko.md');
  waaWriteFile(root, 'task/task-delta-boss@neko.md');
  waaWriteFile(root, 'task/task-delta-cancel-boss@neko.md');
  waaWriteFile(root, 'task/task-role2-puma@neko.md');
  waaWriteFile(root, 'task/archive/task-gamma-boss@neko.md');
  waaWriteFile(root, 'task/archive/task-done-boss@neko.md');
  waaWriteFile(root, 'report/report-beta-neko@boss.md');
  waaWriteFile(root, 'report/archive/report-gamma-neko@boss.md');
  const config = waaConfig();
  const snapshot = await snapA.buildMailboxSnapshot({ mode: 'task', agent: 'neko', mailboxRoot: root, config });
  const full = csA.collectChains(root, config);
  const fullStatuses = Object.fromEntries(full.chains.map((chain) => [chain.base, chain.status]));

  for (const qBase of ['alpha', 'beta', 'gamma']) assert.equal(Object.prototype.hasOwnProperty.call(snapshot.chainStatuses, qBase), true, `被查询活跃键须覆盖：${qBase}`);
  for (const [base, status] of Object.entries(snapshot.chainStatuses)) {
    assert.equal(status, fullStatuses[base], `稀疏 chainStatuses 必须与全量 deriveChain 一致：${base}`);
  }
  assert.equal(Object.prototype.hasOwnProperty.call(snapshot.chainStatuses, 'done'), false, '纯归档链不进入稀疏 map');
  assert.equal(fullStatuses.done, '归档完成');
  assert.equal(snapshot.problems.some((problem) => problem.code === 'WATCH_ROLE_INVALID'), true);

  const queried = Object.entries(snapshot.current.chains)
    .filter(([, chain]) => chain.active && chain.active.lifecycle !== 'cancel_requested')
    .map(([base]) => base)
    .sort();
  assert.deepEqual(queried, ['alpha', 'beta', 'gamma']);
  for (const base of queried) {
    assert.equal(snapshot.chainStatuses[base], fullStatuses[base], `查询键 ${base} 的 status 对拍`);
  }

  const sparseSummary = snapA.taskSchedulingSummary({
    current: snapshot.current, events: [], chainStatuses: snapshot.chainStatuses, mode: 'task',
  });
  const fullSummary = snapA.taskSchedulingSummary({
    current: snapshot.current, events: [], chainStatuses: fullStatuses, mode: 'task',
  });
  assert.deepEqual(sparseSummary, fullSummary);
  assert.deepEqual(sparseSummary.remainingActiveTasks, [
    'task-alpha-boss@neko.md', 'task-beta-boss@neko.md', 'task-gammaR1-boss@neko.md',
  ]);
  assert.deepEqual(sparseSummary.actionableTasks, ['task-alpha-boss@neko.md', 'task-gammaR1-boss@neko.md']);
});

test('阶段 A terminalBases 全域对拍覆盖设计稿 a-g 全部反例', (t) => {
  const root = waaTemp(t, 'atw-waa-term-');
  waaMailboxDirs(root);
  waaWriteFile(root, 'task/.gitkeep', '');
  waaWriteFile(root, 'task/task-live-boss@neko.md');
  // a: 他收件人（puma）归档 task
  waaWriteFile(root, 'task/archive/task-arch-other-boss@puma.md');
  // a': 本执行者（neko）归档 task + 归档 notice
  waaWriteFile(root, 'task/archive/task-arch-notice-boss@neko.md');
  waaWriteFile(root, 'task/archive/task-arch-notice-boss@neko-notice.md', 'notice archived');
  // b: 活跃区角色错误可解析文件 + 同 base 归档文件
  waaWriteFile(root, 'task/task-rolebad-neko@boss.md');
  waaWriteFile(root, 'task/archive/task-rolebad-boss@neko.md');
  // c: task 归档但同 base 活跃 report
  waaWriteFile(root, 'task/archive/task-mixactive-boss@neko.md');
  waaWriteFile(root, 'report/report-mixactive-neko@boss.md');
  // d: 活跃 -cancel
  waaWriteFile(root, 'task/task-cancelactive-boss@neko.md');
  waaWriteFile(root, 'task/task-cancelactive-cancel-boss@neko.md');
  // e: 活跃仅 notice + 归档 task
  waaWriteFile(root, 'task/task-notice-active-boss@neko-notice.md', 'notice active');
  waaWriteFile(root, 'task/archive/task-notice-active-boss@neko.md');
  // g: 纯已取消
  waaWriteFile(root, 'task/archive/task-purecancel-boss@neko.md');
  waaWriteFile(root, 'task/archive/task-purecancel-cancel-boss@neko.md');
  // f: .gitkeep / 非 .md 归档
  waaWriteFile(root, 'task/archive/.gitkeep', '');
  waaWriteFile(root, 'task/archive/notes.txt', 'not md');
  waaWriteFile(root, 'report/archive/.gitkeep', '');
  waaWriteFile(root, 'report/archive/readme.txt', 'not md');

  const config = waaConfig();
  const full = csA.collectChains(root, config);
  const statuses = Object.fromEntries(full.chains.map((chain) => [chain.base, chain.status]));
  assert.deepEqual(full.problems, []);
  assert.deepEqual(full.archiveWarnings, []);
  assert.deepEqual(Object.keys(statuses).sort(), [
    'arch-notice', 'arch-other', 'cancelactive', 'live', 'mixactive', 'notice-active', 'purecancel', 'rolebad',
  ]);
  assert.equal(statuses['arch-other'], '归档完成');
  assert.equal(statuses['arch-notice'], '归档完成');
  assert.equal(statuses['notice-active'], '归档完成');
  assert.equal(statuses['purecancel'], '已取消');
  assert.equal(statuses['mixactive'], '异常', 'task 已归档但同 base 活跃 report 残留 → 异常');
  assert.equal(statuses['cancelactive'], '取消待确认');
  assert.equal(statuses['live'], '待实施');
  assert.equal(statuses['rolebad'], '异常');

  const expected = ['arch-notice', 'arch-other', 'notice-active', 'purecancel'];
  const filtered = full.chains
    .filter((chain) => (chain.status === '归档完成' || chain.status === '已取消')
      && !chain.entries.some((entry) => entry.area === 'active'))
    .map((chain) => chain.base)
    .sort();
  assert.deepEqual(filtered, expected);
  assert.deepEqual(csA.computeTerminalBases(full.chains), expected);

  const hot = csA.collectChains(root, config, null, { deriveOnly: 'active-entries', includeTerminalBases: true });
  assert.deepEqual([...hot.terminalBases].sort(), expected);
  assert.deepEqual(hot.terminalBases, expected);
  assert.deepEqual(hot.terminalBases, filtered);
  for (const base of ['rolebad', 'mixactive', 'cancelactive', 'live']) {
    assert.equal(hot.terminalBases.includes(base), false, `不在 terminalBases：${base}`);
  }
  assert.deepEqual(hot.chains.map((chain) => chain.base).sort(), ['cancelactive', 'live', 'mixactive', 'rolebad']);
});

test('阶段 A 归档 notice 零正文读计数与迁移/变更/高水位/notificationId 语义', async (t) => {
  const config = waaConfig();

  // 1) 迁移轮 + 第 3 轮历史纯归档 notice 零读
  const root = waaTemp(t, 'atw-waa-notice-');
  waaMailboxDirs(root);
  waaWriteFile(root, 'task/task-mig-boss@neko.md', '# task');
  const noticeContent = 'notice body v1';
  waaWriteFile(root, 'task/task-mig-boss@neko-notice.md', noticeContent);
  const noticeName = 'task-mig-boss@neko-notice.md';

  const stats1 = {};
  const r1 = await snapA.buildMailboxSnapshot({
    mode: 'task', agent: 'neko', mailboxRoot: root, config, stats: stats1,
  });
  assert.equal(stats1.noticeFullReads, 1);
  assert.equal(stats1.archivedNoticeFullReads ?? 0, 0);
  assert.ok(r1.retained.notices[noticeName]?.active, '活跃 notice 进入 retained');
  assert.equal(r1.current.notices[noticeName].active.name, noticeName);
  assert.equal(r1.current.notices[noticeName].archived, null);
  const prev1 = r1.retained;

  fs.renameSync(
    path.join(root, 'task', 'task-mig-boss@neko.md'),
    path.join(root, 'task', 'archive', 'task-mig-boss@neko.md'),
  );
  fs.renameSync(
    path.join(root, 'task', noticeName),
    path.join(root, 'task', 'archive', noticeName),
  );
  const stats2 = {};
  const r2 = await snapA.buildMailboxSnapshot({
    mode: 'task', agent: 'neko', mailboxRoot: root, config, previousSnapshot: prev1, stats: stats2,
  });
  assert.equal(stats2.noticeFullReads, 1);
  assert.equal(stats2.archivedNoticeFullReads, 1, 'previousNotices 引用的迁移 notice 必须读正文');
  assert.deepEqual(Object.keys(r2.current.notices), [noticeName]);
  assert.equal(r2.current.notices[noticeName].active, null);
  const migrated = r2.current.notices[noticeName].archived;
  assert.ok(migrated, '迁移 notice 进入 archived 记录');
  assert.equal(migrated.expired, true, 'task 仅存归档 → terminalBases 命中 → expired');
  assert.equal(migrated.excerpt, noticeContent);
  assert.equal(migrated.truncated, false);
  assert.equal(migrated.hash, waaHash(noticeContent));
  assert.deepEqual(Object.keys(r2.retained.notices), [], 'retained.notices 只保留活跃');
  const events2 = snapA.diffMailboxSnapshots({ previousSnapshot: prev1, current: r2.current, mode: 'task' });
  const noticeEvents2 = events2.filter((event) => event.kind === 'notice' && event.name === noticeName);
  assert.equal(noticeEvents2.length, 1);
  assert.equal(noticeEvents2[0].action, 'notice_expired');
  assert.equal(noticeEvents2[0].expired, true);
  assert.equal(noticeEvents2[0].excerpt, noticeContent);
  assert.equal(noticeEvents2[0].hash, waaHash(noticeContent));

  for (let index = 0; index < 4; index += 1) {
    waaWriteFile(root, `task/archive/task-hist${index}-boss@neko.md`, `# hist ${index}`);
    waaWriteFile(root, `task/archive/task-hist${index}-boss@neko-notice.md`, `hist notice ${index}`);
  }
  const stats3 = {};
  const r3 = await snapA.buildMailboxSnapshot({
    mode: 'task', agent: 'neko', mailboxRoot: root, config, previousSnapshot: r2.retained, stats: stats3,
  });
  assert.equal(stats3.archivedNoticeFullReads ?? 0, 0, '历史纯归档 notice 零正文读');
  assert.equal(stats3.noticeFullReads ?? 0, 0);
  assert.deepEqual(Object.keys(r3.current.notices), []);
  assert.deepEqual(Object.keys(r3.retained.notices), []);
  assert.deepEqual(snapA.diffMailboxSnapshots({ previousSnapshot: r2.retained, current: r3.current, mode: 'task' }), []);

  // 2) 上轮引用 notice 归档后 hash 变 → notice_mutated
  const rootMut = waaTemp(t, 'atw-waa-notice-mut-');
  waaMailboxDirs(rootMut);
  waaWriteFile(rootMut, 'task/task-mut-boss@neko.md', '# task');
  waaWriteFile(rootMut, 'task/task-mut-boss@neko-notice.md', 'mutation v1');
  const mutName = 'task-mut-boss@neko-notice.md';
  const rMut1 = await snapA.buildMailboxSnapshot({ mode: 'task', agent: 'neko', mailboxRoot: rootMut, config });
  fs.renameSync(path.join(rootMut, 'task', mutName), path.join(rootMut, 'task', 'archive', mutName));
  fs.writeFileSync(path.join(rootMut, 'task', 'archive', mutName), 'mutation v2', 'utf8');
  const statsMut = {};
  const rMut2 = await snapA.buildMailboxSnapshot({
    mode: 'task', agent: 'neko', mailboxRoot: rootMut, config, previousSnapshot: rMut1.retained, stats: statsMut,
  });
  assert.equal(statsMut.archivedNoticeFullReads, 1);
  assert.equal(rMut2.current.notices[mutName].archived.hash, waaHash('mutation v2'));
  assert.equal(rMut2.current.notices[mutName].archived.excerpt, 'mutation v2');
  const mutEvents = snapA.diffMailboxSnapshots({ previousSnapshot: rMut1.retained, current: rMut2.current, mode: 'task' })
    .filter((event) => event.kind === 'notice' && event.name === mutName);
  assert.equal(mutEvents.length, 1);
  assert.equal(mutEvents[0].action, 'notice_mutated');
  assert.equal(mutEvents[0].abnormal, true);
  assert.equal(mutEvents[0].hash, waaHash('mutation v2'));
  assert.equal(mutEvents[0].excerpt, 'mutation v2');

  // 3) 高水位回归 WATCH_NOTICE_SEQUENCE_REGRESSED 仍触发
  const rootHw = waaTemp(t, 'atw-waa-notice-hw-');
  waaMailboxDirs(rootHw);
  waaWriteFile(rootHw, 'task/task-hw-boss@neko.md', '# hw');
  waaWriteFile(rootHw, 'task/archive/task-hw-boss@neko-notice2.md', 'seq 2');
  waaWriteFile(rootHw, 'task/task-hw-boss@neko-notice.md', 'seq 1 late');
  const statsHw = {};
  const rHw = await snapA.buildMailboxSnapshot({
    mode: 'task', agent: 'neko', mailboxRoot: rootHw, config, stats: statsHw,
  });
  assert.ok(rHw.problems.some((problem) => problem.code === 'WATCH_NOTICE_SEQUENCE_REGRESSED'));
  assert.equal(statsHw.archivedNoticeFullReads ?? 0, 0);
  assert.equal(statsHw.noticeFullReads ?? 0, 0);
  assert.deepEqual(Object.keys(rHw.current.notices), []);

  // 4) notificationId 与基线一致：历史纯归档 notice 不改变 id
  const idHost = waaTemp(t, 'atw-waa-notice-id-');
  const idCaseRoot = path.join(idHost, 'case');
  const runIdCase = async (withHistory) => {
    fs.rmSync(idCaseRoot, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
    const caseRoot = idCaseRoot;
    waaMailboxDirs(caseRoot);
    const stateDir = path.join(caseRoot, 'state');
    waaWriteFile(caseRoot, 'task/task-live-boss@neko.md', '# live');
    const first = await watchA.scanMailboxOnce({
      mode: 'task', agent: 'neko', mailboxRoot: caseRoot, stateDir, config,
    });
    assert.ok(first);
    await first.confirm();
    if (withHistory) {
      waaWriteFile(caseRoot, 'task/archive/task-oldhist-boss@neko.md', '# old');
      waaWriteFile(caseRoot, 'task/archive/task-oldhist-boss@neko-notice.md', 'old notice');
    }
    waaWriteFile(caseRoot, 'task/task-next-boss@neko.md', '# next');
    const second = await watchA.scanMailboxOnce({
      mode: 'task', agent: 'neko', mailboxRoot: caseRoot, stateDir, config,
    });
    assert.ok(second);
    return second.event;
  };
  const baseEvent = await runIdCase(false);
  const histEvent = await runIdCase(true);
  assert.match(baseEvent.notificationId, /^nf-[a-f0-9]{20}$/);
  assert.equal(histEvent.notificationId, baseEvent.notificationId, '历史纯归档 notice 不得改变 notificationId');
  assert.equal(histEvent.events.some((event) => event.kind === 'notice'), false);
  assert.equal(histEvent.events.some((event) => event.action === 'task_appended' && event.chain === 'next'), true);
});

test('阶段 A collectChains options 契约：默认/早退/非法 deriveOnly/listed 规范化/裁剪/deriveOnly', (t) => {
  const root = waaTemp(t, 'atw-waa-options-');
  waaMailboxDirs(root);
  const config = waaConfig();
  waaWriteFile(root, 'task/task-live-boss@neko.md');
  waaWriteFile(root, 'task/task-can-boss@neko.md');
  waaWriteFile(root, 'task/task-can-cancel-boss@neko.md');
  waaWriteFile(root, 'task/archive/.gitkeep', '');
  waaWriteFile(root, 'task/archive/readme.txt', 'txt');
  waaWriteFile(root, 'task/archive/task-old-boss@neko.md');
  waaWriteFile(root, 'task/archive/weird.md', 'bad name');
  waaWriteFile(root, 'report/report-live-neko@boss.md');
  waaWriteFile(root, 'report/archive/.gitkeep', '');
  waaWriteFile(root, 'report/archive/report-bad-neko@boss.md');
  waaWriteFile(root, 'report/archive/notes.txt', 'txt');

  const full = csA.collectChains(root, config);
  assert.equal(Object.prototype.hasOwnProperty.call(full, 'terminalBases'), false, '默认 3 参不新增 terminalBases 键');
  assert.deepEqual(full, csA.collectChains(root, config, null, {}));
  assert.deepEqual(full, csA.collectChains(root, config, null, { listed: null, deriveOnly: null, includeTerminalBases: false }));
  assert.deepEqual(full.chains.map((chain) => chain.base).sort(), ['bad', 'can', 'live', 'old']);
  const fullCodes = full.archiveWarnings.map((warning) => warning.code).sort();
  assert.deepEqual(fullCodes, ['CHAIN_ARCHIVE_INCONSISTENT', 'CHAIN_ARCHIVE_UNPARSED_FILE']);
  assert.deepEqual(full.problems, []);

  const missing = path.join(root, 'does-not-exist');
  const missingDefault = csA.collectChains(missing, config);
  assert.equal(Object.prototype.hasOwnProperty.call(missingDefault, 'terminalBases'), false);
  assert.equal(missingDefault.problems[0].code, 'CHAIN_MAILBOX_MISSING');
  const missingInclude = csA.collectChains(missing, config, null, { includeTerminalBases: true });
  assert.deepEqual(missingInclude.terminalBases, []);
  assert.equal(missingInclude.problems[0].code, 'CHAIN_MAILBOX_MISSING');
  const missingFalse = csA.collectChains(missing, config, null, { includeTerminalBases: false });
  assert.equal(Object.prototype.hasOwnProperty.call(missingFalse, 'terminalBases'), false);

  for (const bad of ['bad', 1, '', 'ACTIVE-ENTRIES', false, 0]) {
    assert.throws(() => csA.collectChains(root, config, null, { deriveOnly: bad }), TypeError, `非法 deriveOnly=${String(bad)}`);
    assert.throws(() => csA.collectChains(missing, config, null, { deriveOnly: bad }), TypeError, `早退前必须抛 TypeError：${String(bad)}`);
  }
  assert.doesNotThrow(() => csA.collectChains(root, config, null, { somethingElse: true }));

  const listed = csA.collectChains(root, config, null, {
    listed: {
      taskActive: ['.gitkeep', 'task-listed-boss@neko.md', 42, null],
      taskArchived: ['.gitkeep', 'readme.txt', 'task-old-boss@neko.md', 'notes.txt'],
    },
  });
  assert.deepEqual(listed.problems, [], 'listed 中的 .gitkeep/非字符串不产生伪 CHAIN_UNPARSED_FILE');
  assert.equal(listed.archiveWarnings.some((warning) => warning.code === 'CHAIN_ARCHIVE_UNPARSED_FILE'), false);
  assert.deepEqual(listed.chains.map((chain) => chain.base).sort(), ['bad', 'listed', 'live', 'old']);
  const listedLive = listed.chains.find((chain) => chain.base === 'live');
  assert.deepEqual(listedLive.entries.map((entry) => `${entry.kind}:${entry.area}:${entry.name}`), [
    'report:active:report-live-neko@boss.md',
  ], '只传 taskActive/taskArchived 时 report/ 仍自动列出参与推导');

  const trimmed = csA.collectChains(root, config, null, {
    listed: {
      taskActive: ['task-live-boss@neko.md'],
      taskArchived: ['task-old-boss@neko.md'],
      reportActive: [],
      reportArchived: [],
    },
  });
  assert.deepEqual(trimmed.chains.map((chain) => chain.base).sort(), ['live', 'old']);
  assert.equal(trimmed.chains.find((chain) => chain.base === 'live').status, '待实施');

  const activeOnly = csA.collectChains(root, config, null, { deriveOnly: 'active-entries' });
  assert.equal(Object.prototype.hasOwnProperty.call(activeOnly, 'terminalBases'), false);
  assert.deepEqual(activeOnly.chains.map((chain) => chain.base).sort(), ['can', 'live']);
  for (const chain of activeOnly.chains) {
    const fullChain = full.chains.find((item) => item.base === chain.base);
    assert.equal(chain.status, fullChain.status);
    assert.equal(chain.archiveNotes, fullChain.archiveNotes);
  }
  assert.deepEqual(
    activeOnly.archiveWarnings.filter((warning) => warning.code === 'CHAIN_ARCHIVE_UNPARSED_FILE'),
    full.archiveWarnings.filter((warning) => warning.code === 'CHAIN_ARCHIVE_UNPARSED_FILE'),
    'CHAIN_ARCHIVE_UNPARSED_FILE 与全量一致',
  );
  assert.equal(activeOnly.archiveWarnings.some((warning) => warning.code === 'CHAIN_ARCHIVE_INCONSISTENT'), false);

  const activeWithTerminal = csA.collectChains(root, config, null, {
    deriveOnly: 'active-entries', includeTerminalBases: true,
  });
  assert.deepEqual(activeWithTerminal.terminalBases, ['bad', 'old']);
  assert.deepEqual(activeWithTerminal.terminalBases, csA.computeTerminalBases(full.chains));
});


test('阶段 A mergeSuppressionEntries 新值优先、old 独有保留与原引用不改', () => {
  const oldEntries = [
    { chain: 'alpha', blockingChains: ['old-a'], suppressedAt: 1, decision: 'old' },
    { chain: 'beta', blockingChains: ['old-b'], suppressedAt: 2 },
  ];
  const nextEntries = [
    { chain: 'alpha', blockingChains: ['new-a'], suppressedAt: 9 },
    { chain: 'gamma', blockingChains: [], suppressedAt: 3 },
    { chain: 'gamma', blockingChains: ['dup'], suppressedAt: 4 },
    { chain: 42, blockingChains: [] },
    null,
  ];
  const oldSnapshot = JSON.stringify(oldEntries);
  const nextSnapshot = JSON.stringify(nextEntries);
  const merged = wakeA.mergeSuppressionEntries(oldEntries, nextEntries);
  assert.deepEqual(merged.map((entry) => entry.chain), ['alpha', 'gamma', 'beta']);
  assert.equal(merged[0], nextEntries[0], '同 chain 取 next 原引用');
  assert.deepEqual(merged[0].blockingChains, ['new-a']);
  assert.equal(merged[0].suppressedAt, 9);
  assert.equal(merged[1], nextEntries[1], '同数组重复 chain 取首个');
  assert.equal(merged[2], oldEntries[1], 'old 独有项保留原引用');
  assert.equal(JSON.stringify(oldEntries), oldSnapshot, '不修改 oldList');
  assert.equal(JSON.stringify(nextEntries), nextSnapshot, '不修改 nextList');
  assert.deepEqual(wakeA.mergeSuppressionEntries([], []), []);
  assert.deepEqual(wakeA.mergeSuppressionEntries(null, null), []);
  assert.deepEqual(wakeA.mergeSuppressionEntries(oldEntries, null).map((entry) => entry.chain), ['alpha', 'beta']);
});

test('阶段 A skip 节流清理与 records 保护、cleanupRecordsBestEffort 直接契约', async (t) => {
  const directRoot = waaTemp(t, 'atw-waa-cleanup-');
  const directState = path.join(directRoot, 'state');
  const now = Date.now();
  const oldTime = now - 8 * 24 * 60 * 60 * 1000;
  assert.equal(wakeA.cleanupRecordsBestEffort({ watchStateDir: directState, now }), 0, '无 records 目录返回 0');
  const directRecords = wakeA.wakeRecordsDirFor(directState);
  const put = (id, at) => waaWriteJson(path.join(directRecords, `${id}.json`), { at });
  put('nf-old000000000000000001', oldTime);
  put('nf-keep-extra', oldTime);
  put('nf-keep-current', oldTime);
  put('nf-keep-pending', oldTime);
  put('nf-fresh', now - 3_600_000);
  const stateFile = path.join(directState, 'task-codex.json');
  waaWriteJson(stateFile, {
    version: 2,
    scope: 'scope-waa',
    notifiedSnapshot: { chains: {}, notices: {} },
    pendingNotification: { id: 'nf-keep-pending', sequence: 1, events: [{ action: 'new_task', chain: 'x' }], nextRetryAt: 1000 },
    sequence: 1,
  });
  const removed1 = wakeA.cleanupRecordsBestEffort({
    watchStateDir: directState, now, currentNotificationId: 'nf-keep-current', stateFilePath: stateFile,
    extraKeepIds: ['nf-keep-extra', '', null, 5],
  });
  assert.equal(removed1, 1, '仅删除超 7 天且非保护记录');
  assert.deepEqual(fs.readdirSync(directRecords).sort(), [
    'nf-fresh.json', 'nf-keep-current.json', 'nf-keep-extra.json', 'nf-keep-pending.json',
  ]);
  put('nf-old2', oldTime);
  const removed2 = wakeA.cleanupRecordsBestEffort({
    watchStateDir: directState, now, currentNotificationId: 'nf-keep-current', stateFilePath: null,
  });
  assert.equal(removed2, 3, 'stateFilePath:null 时不读 state（pending 不再受保护）');
  assert.deepEqual(fs.readdirSync(directRecords).sort(), ['nf-fresh.json', 'nf-keep-current.json']);

  const capRoot = waaTemp(t, 'atw-waa-cap-');
  const capState = path.join(capRoot, 'state');
  const capRecords = wakeA.wakeRecordsDirFor(capState);
  for (let index = 0; index < 505; index += 1) {
    waaWriteJson(path.join(capRecords, `nf-cap-${String(index).padStart(4, '0')}.json`), { at: now - 1000 });
  }
  assert.equal(wakeA.cleanupRecordsBestEffort({
    watchStateDir: capState, now, currentNotificationId: 'nf-cap-0000',
  }), 5, '超 500 条上限裁剪');
  const capLeft = fs.readdirSync(capRecords).filter((name) => name.endsWith('.json'));
  assert.equal(capLeft.length, 500);
  assert.equal(capLeft.includes('nf-cap-0000.json'), true);

  const fx = waaWakeFixture(t);
  wakeA.__resetSkipCleanupThrottleForTest();
  t.after(() => wakeA.__resetSkipCleanupThrottleForTest());
  const recordsDir = wakeA.wakeRecordsDirFor(fx.watchStateDir);
  const pushLockPath = wakeA.wakePushLockPathFor(fx.watchStateDir, 'task', 'codex');
  const fixedSkipClock = () => 1_000_000_000;
  const runner = async () => ({ rc: 0, timedOut: false, durationMs: 1 });
  const baseT = Date.now();
  const oldAt = baseT - 8 * 24 * 60 * 60 * 1000;

  waaWriteTask(fx, 'task-alpha-boss@codex.md');
  const first = await fx.scan({ now: baseT, ackRetryMs: 50 });
  assert.ok(first);
  await first.confirm();

  waaWriteTask(fx, 'task-beta-boss@codex.md');
  const second = await fx.scan({ now: baseT + 1000, ackRetryMs: 50 });
  assert.ok(second);
  assert.equal(second.event.freshEvents.some((event) => event.action === 'task_appended' && event.chain === 'beta'), true);

  await second.confirm();
  const old1Id = waaNf('c1');
  const old1File = waaPutRecord(fx.watchStateDir, old1Id, {
    v: 1, notificationId: old1Id, agent: 'codex', mode: 'task', status: 'ok', at: oldAt, spawnAt: oldAt, lastSpawnAt: oldAt,
  });
  const skip1 = await wakeA.runWakeHook(fx.hookOptions('codex', { event: second.event, now: baseT + 1000, clockNow: fixedSkipClock, runner }));
  assert.equal(skip1.action, 'skip');
  assert.equal(skip1.result, 'skip');
  const rec1 = wakeA.wakeRecordPathFor(fx.watchStateDir, second.event.notificationId);
  assert.equal(fs.existsSync(old1File), false, '首次 skip 触发清理删除超 7 天旧 record');
  assert.equal(fs.existsSync(rec1), true, '当前 skip record 保留');
  assert.equal(fs.existsSync(pushLockPath), false, 'skip 后 push.lock 必须释放');

  const old2Id = waaNf('c2');
  const old2File = waaPutRecord(fx.watchStateDir, old2Id, {
    v: 1, notificationId: old2Id, agent: 'codex', mode: 'task', status: 'ok', at: oldAt, spawnAt: oldAt, lastSpawnAt: oldAt,
  });
  waaWriteTask(fx, 'task-gamma-boss@codex.md');
  const third = await fx.scan({ now: baseT + 2000, ackRetryMs: 50 });
  assert.ok(third);
  await third.confirm();
  const skip2 = await wakeA.runWakeHook(fx.hookOptions('codex', { event: third.event, now: baseT + 2000, clockNow: fixedSkipClock, runner }));
  assert.equal(skip2.action, 'skip');
  assert.equal(fs.existsSync(old2File), true, '60s 窗口内第二次 skip 不重复清理');
  assert.equal(fs.existsSync(pushLockPath), false);

  wakeA.__resetSkipCleanupThrottleForTest();
  waaWriteTask(fx, 'task-delta-boss@codex.md');
  const fourth = await fx.scan({ now: baseT + 3000, ackRetryMs: 50 });
  assert.ok(fourth);
  await fourth.confirm();
  const skip3 = await wakeA.runWakeHook(fx.hookOptions('codex', { event: fourth.event, now: baseT + 3000, clockNow: fixedSkipClock, runner }));
  assert.equal(skip3.action, 'skip');
  assert.equal(fs.existsSync(old2File), false, '重置节流后立即清理超龄记录');
  assert.equal(fs.existsSync(pushLockPath), false);
  assert.equal(fs.existsSync(wakeA.wakeRecordPathFor(fx.watchStateDir, fourth.event.notificationId)), true);

  for (let index = 0; index < 505; index += 1) {
    const id = `nf-cap${String(index).padStart(16, '0')}`;
    waaPutRecord(fx.watchStateDir, id, {
      v: 1, notificationId: id, agent: 'codex', mode: 'task', status: 'ok', at: baseT + 3000,
    });
  }
  waaWriteTask(fx, 'task-epsilon-boss@codex.md');
  const fifth = await fx.scan({ now: baseT + 4000, ackRetryMs: 50 });
  assert.ok(fifth);
  await fifth.confirm();
  const skip4 = await wakeA.runWakeHook(fx.hookOptions('codex', { event: fifth.event, now: baseT + 4000, runner }));
  assert.equal(skip4.action, 'skip');
  const finalRecords = fs.readdirSync(recordsDir).filter((name) => name.endsWith('.json'));
  assert.equal(finalRecords.length, 500, '超 500 条窗口内也触发清理并收敛');
  assert.equal(finalRecords.includes(`${fifth.event.notificationId}.json`), true, '当前 record 保留');
  assert.equal(fs.existsSync(pushLockPath), false);
});

function waaSchedulingFixture(chainIds) {
  const chains = {};
  const chainStatuses = {};
  for (const id of chainIds) {
    const name = `task-${id}-boss@neko.md`;
    chains[id] = {
      active: {
        name, taskname: id, base: id, round: 0, revision: 0, lifecycle: 'active',
        from: 'boss', to: 'neko', file: `/mbox/task/${name}`, hash: 'h0', metadata: {},
      },
      otherActiveNames: [],
      archived: [],
    };
    chainStatuses[id] = '待实施';
  }
  return { current: { chains }, chainStatuses };
}

function waaChainIds(count) {
  return Array.from({ length: count }, (_, index) => `chain${String(index).padStart(2, '0')}`);
}

function waaAppendEvent(chain) {
  const name = `task-${chain}-boss@neko.md`;
  return {
    action: 'task_appended', kind: 'task', chain, version: 'R0v0',
    name, taskname: chain, file: `/mbox/task/${name}`,
  };
}

test('阶段 A taskSchedulingSummary 9/10/11/12 边界、重算剥离与 formatMailboxEvent 文本', () => {
  const blockedSuffix = '。前序链尚未交报告时不要并发开工；若前序已交报告请提醒主脑复审归档，归档通知会给出剩余任务。';
  const runSummary = (chainCount, chain, extra = {}) => {
    const ids = waaChainIds(chainCount);
    const fixture = waaSchedulingFixture(ids);
    const baseItem = waaAppendEvent(chain);
    const event = { ...baseItem, ...extra };
    const result = snapA.taskSchedulingSummary({
      current: fixture.current, events: [event], chainStatuses: fixture.chainStatuses, mode: 'task',
    });
    const blockerIds = ids.filter((id) => id !== chain);
    const blockerNames = blockerIds.map((id) => `task-${id}-boss@neko.md`);
    const targetName = `task-${chain}-boss@neko.md`;
    return { result, baseItem, blockerIds, blockerNames, targetName };
  };

  {
    const { result, baseItem, blockerNames, blockerIds, targetName } = runSummary(10, 'chain00');
    const annotated = result.events[0];
    assert.equal(annotated.schedulable, false);
    assert.equal(Object.prototype.hasOwnProperty.call(annotated, 'blockingTasksTotal'), false);
    assert.deepEqual(annotated.blockingChains, blockerIds);
    assert.deepEqual(annotated.blockingTasks, blockerNames);
    assert.deepEqual(annotated, {
      ...baseItem,
      schedulable: false,
      blockingChains: blockerIds,
      blockingTasks: blockerNames,
      triageHint: `追加排队：前序链尚未交报告（${blockerNames.join(', ')}）；不要并发执行多条任务链，前序交报告后提醒主脑复审归档。`,
    }, '9 个 blocker 与旧算法逐字节深等');
    assert.equal(result.actionHint, `${targetName} 排在 ${blockerNames.join(', ')} 之后${blockedSuffix}`);
    assert.equal(result.actionHint.includes('等 '), false);
  }
  {
    const { result, baseItem, blockerNames, blockerIds, targetName } = runSummary(11, 'chain00');
    const annotated = result.events[0];
    assert.deepEqual(annotated.blockingTasks, blockerNames);
    assert.equal(annotated.blockingTasksTotal, 10);
    assert.deepEqual(annotated.blockingChains, blockerIds);
    assert.deepEqual(annotated, {
      ...baseItem,
      schedulable: false,
      blockingChains: blockerIds,
      blockingTasks: blockerNames,
      blockingTasksTotal: 10,
      triageHint: `追加排队：前序链尚未交报告（${blockerNames.join(', ')}）；不要并发执行多条任务链，前序交报告后提醒主脑复审归档。`,
    }, '===10 保留原 triageHint 且完整 10 项');
    assert.equal(result.actionHint, `${targetName} 排在 ${blockerNames.join(', ')} 之后${blockedSuffix}`);
  }
  for (const count of [11, 12]) {
    const { result, blockerNames, blockerIds, targetName } = runSummary(count + 1, 'chain00');
    const annotated = result.events[0];
    assert.equal(annotated.blockingTasksTotal, count);
    assert.deepEqual(annotated.blockingTasks, blockerNames.slice(0, 10));
    assert.deepEqual(annotated.blockingChains, blockerIds);
    assert.equal(annotated.blockingChains.length, count, 'blockingChains 全量不截断');
    assert.equal(
      annotated.triageHint,
      `追加排队：前序链尚未交报告（${blockerNames.slice(0, 10).join(', ')} 等 ${count} 个任务）；不要并发执行多条任务链，前序交报告后提醒主脑复审归档。`,
    );
    assert.equal(
      result.actionHint,
      `${targetName} 排在 ${blockerNames.slice(0, 10).join(', ')} 等 ${count} 个任务之后${blockedSuffix}`,
    );
  }
  {
    const stale = {
      ...waaAppendEvent('chain00'), schedulable: false, blockingChains: ['stale'],
      blockingTasks: ['task-stale-boss@neko.md'], triageHint: 'stale', blockingTasksTotal: 11,
    };
    const staleSnapshot = JSON.stringify(stale);
    const fixtureSmall = waaSchedulingFixture(waaChainIds(3));
    const small = snapA.taskSchedulingSummary({
      current: fixtureSmall.current, events: [stale], chainStatuses: fixtureSmall.chainStatuses, mode: 'task',
    });
    const smallEvent = small.events[0];
    assert.equal(Object.prototype.hasOwnProperty.call(smallEvent, 'blockingTasksTotal'), false);
    assert.deepEqual(smallEvent.blockingTasks, ['task-chain01-boss@neko.md', 'task-chain02-boss@neko.md']);
    assert.equal(
      smallEvent.triageHint,
      '追加排队：前序链尚未交报告（task-chain01-boss@neko.md, task-chain02-boss@neko.md）；不要并发执行多条任务链，前序交报告后提醒主脑复审归档。',
    );
    assert.equal(
      small.actionHint,
      `task-chain00-boss@neko.md 排在 task-chain01-boss@neko.md, task-chain02-boss@neko.md 之后${blockedSuffix}`,
    );
    assert.equal(small.actionHint.includes('等 '), false, '重算到 <10 时 actionHint 无「等 N 个」');
    assert.equal(JSON.stringify(stale), staleSnapshot, '不修改入参事件');
    const fixtureTen = waaSchedulingFixture(waaChainIds(11));
    const ten = snapA.taskSchedulingSummary({
      current: fixtureTen.current, events: [stale], chainStatuses: fixtureTen.chainStatuses, mode: 'task',
    });
    assert.equal(ten.events[0].blockingTasksTotal, 10, '降到 ===10 时总数刷新为 10');
    assert.equal(ten.events[0].blockingTasks.length, 10);
    assert.equal(ten.events[0].triageHint.includes('等 10 个任务'), false, '===10 不出现截断文案');
  }
  {
    const fixture = waaSchedulingFixture(waaChainIds(3));
    const nonAppend = {
      action: 'task_archived', kind: 'task', chain: 'chain01', name: 'task-chain01-boss@neko.md',
      schedulable: true, blockingChains: ['a'], blockingTasks: ['b'], triageHint: 'h', blockingTasksTotal: 7,
      fresh: true, extraKey: 'keep-me',
    };
    const result = snapA.taskSchedulingSummary({
      current: fixture.current, events: [nonAppend], chainStatuses: fixture.chainStatuses, mode: 'task',
    });
    assert.deepEqual(result.events[0], {
      action: 'task_archived', kind: 'task', chain: 'chain01', name: 'task-chain01-boss@neko.md',
      fresh: true, extraKey: 'keep-me',
    }, '非 append 事件 5 个注解键全剥且其它键保留');
    const notWork = {
      action: 'task_appended', kind: 'task', chain: 'ghost', name: 'task-ghost-boss@neko.md',
      schedulable: false, blockingChains: ['a'], blockingTasks: ['b'], triageHint: 'h', blockingTasksTotal: 3, fresh: true,
    };
    const result2 = snapA.taskSchedulingSummary({
      current: fixture.current, events: [notWork], chainStatuses: fixture.chainStatuses, mode: 'task',
    });
    assert.deepEqual(result2.events[0], {
      action: 'task_appended', kind: 'task', chain: 'ghost', name: 'task-ghost-boss@neko.md', fresh: true,
    });
  }
  {
    const makeEvent = (item) => ({
      notificationId: waaNf('a1'), sequence: 1, agent: 'neko', mode: 'task', total: 1, isRetry: false,
      events: [item], freshEvents: [item], fresh: [], currentAssignments: [],
    });
    const baseItem = {
      action: 'task_appended', kind: 'task', chain: 'chain00', version: 'R0v0', schedulable: false,
      blockingTasks: ['task-a-boss@neko.md', 'task-b-boss@neko.md'],
      name: 'task-chain00-boss@neko.md', taskname: 'chain00', file: '/mbox/task/task-chain00-boss@neko.md',
    };
    const withTotal = watchA.formatMailboxEvent(makeEvent({ ...baseItem, blockingTasksTotal: 12 }));
    const lineWith = withTotal.split('\n').find((line) => line.startsWith('action=task_appended'));
    assert.equal(
      lineWith,
      'action=task_appended chain=chain00 version=R0v0 schedulable=false blocking_tasks=task-a-boss@neko.md,task-b-boss@neko.md blocking_tasks_total=12',
    );
    const withoutTotal = watchA.formatMailboxEvent(makeEvent({ ...baseItem }));
    const lineWithout = withoutTotal.split('\n').find((line) => line.startsWith('action=task_appended'));
    assert.equal(
      lineWithout,
      'action=task_appended chain=chain00 version=R0v0 schedulable=false blocking_tasks=task-a-boss@neko.md,task-b-boss@neko.md',
    );
    assert.equal(withoutTotal.includes('blocking_tasks_total='), false, '不带 blockingTasksTotal 文本逐字节同旧');
  }
});

function waaChainFixture(t) {
  const root = waaTemp(t, 'atw-waa-chain-');
  spawnSync('git', ['init', '-q', root], { encoding: 'utf8', timeout: 20_000, windowsHide: true });
  const config = waaConfig();
  const configPath = path.join(root, 'teamwork.config.json');
  fs.writeFileSync(configPath, JSON.stringify(config), 'utf8');
  const mailboxRoot = path.join(root, 'agentTeamWork');
  waaMailboxDirs(mailboxRoot);
  const run = (args) => spawnSync(process.execPath, [waaChainScript, ...args], {
    cwd: root, env: waaCliArgsEnv(), encoding: 'utf8', timeout: 30_000, windowsHide: true,
  });
  const base = ['--config', configPath, '--mailbox-root', mailboxRoot];
  return { root, config, configPath, mailboxRoot, run, base };
}

test('阶段 A chain-status CLI --active/--compact-warnings/参数守卫/--chain 组合', (t) => {
  const { mailboxRoot, run, base } = waaChainFixture(t);
  waaWriteFile(mailboxRoot, 'task/.gitkeep', '');
  waaWriteFile(mailboxRoot, 'task/task-live-boss@neko.md');
  waaWriteFile(mailboxRoot, 'task/task-cancel-boss@neko.md');
  waaWriteFile(mailboxRoot, 'task/task-cancel-cancel-boss@neko.md');
  waaWriteFile(mailboxRoot, 'task/task-review-boss@neko.md');
  waaWriteFile(mailboxRoot, 'report/report-review-neko@boss.md');
  waaWriteFile(mailboxRoot, 'task/archive/task-done-boss@neko.md');
  waaWriteFile(mailboxRoot, 'task/archive/task-gone-boss@neko.md');
  waaWriteFile(mailboxRoot, 'task/archive/task-gone-cancel-boss@neko.md');
  waaWriteFile(mailboxRoot, 'report/archive/report-bad-neko@boss.md');
  waaWriteFile(mailboxRoot, 'task/archive/weird-name.md', 'unparsable');

  const def = run(base);
  assert.equal(def.status, 0, def.stderr);
  assert.match(def.stdout, /（纯归档链 3 条已折叠；全量列表用 --json）/);
  assert.match(def.stdout, /~ CHAIN_ARCHIVE_SUMMARY: 共 2 条归档审计提示（明细用 --json 查看全量）/);
  assert.equal(def.stdout.includes('归档完成 done'), false, '默认文本折叠纯归档链');
  assert.equal(def.stdout.includes('已取消'), false);
  assert.equal(def.stdout.includes('~ CHAIN_ARCHIVE_INCONSISTENT:'), false, '默认文本折叠归档审计明细');
  assert.equal(def.stdout.includes('~ CHAIN_ARCHIVE_UNPARSED_FILE:'), false);
  assert.match(def.stdout, /待实施.*live/);
  assert.match(def.stdout, /取消待确认 cancel/);

  const defJsonRes = run([...base, '--json']);
  assert.equal(defJsonRes.status, 0, defJsonRes.stderr);
  const defJson = JSON.parse(defJsonRes.stdout);
  const defScope = defJson.scopes[0];
  const defBases = defScope.chains.map((chain) => chain.base).sort();
  assert.deepEqual(defBases, ['bad', 'cancel', 'done', 'gone', 'live', 'review']);
  const warningCodes = defScope.archiveWarnings.map((warning) => warning.code).sort();
  assert.deepEqual(warningCodes, ['CHAIN_ARCHIVE_INCONSISTENT', 'CHAIN_ARCHIVE_UNPARSED_FILE']);
  const warningCount = defScope.archiveWarnings.length;
  assert.equal(warningCount, 2);

  const activeText = run([...base, '--active']);
  assert.equal(activeText.status, 0, activeText.stderr);
  const chainLinesOf = (text) => text.split('\n').filter((line) => !line.startsWith('~ ') && !line.startsWith('! ')).join('\n');
  const activeChainLines = chainLinesOf(activeText.stdout);
  assert.match(activeChainLines, /live/);
  assert.match(activeChainLines, /cancel/);
  assert.match(activeChainLines, /review/);
  assert.equal(activeChainLines.includes('done'), false);
  assert.equal(activeChainLines.includes('gone'), false);
  assert.equal(activeChainLines.includes('bad'), false);
  assert.match(activeText.stdout, /~ CHAIN_ARCHIVE_INCONSISTENT: /, '--active 不裁剪 archiveWarnings 明细');

  const activeJsonRes = run([...base, '--active', '--json']);
  assert.equal(activeJsonRes.status, defJsonRes.status, '--active --json 退出码与默认一致（无异常）');
  const activeJson = JSON.parse(activeJsonRes.stdout);
  const activeScope = activeJson.scopes[0];
  assert.deepEqual(activeScope.chains.map((chain) => chain.base).sort(), ['cancel', 'live', 'review']);
  for (const chain of activeScope.chains) {
    assert.equal(Array.isArray(chain.entries) && chain.entries.some((entry) => entry.area === 'active'), true);
  }
  assert.deepEqual(activeScope.archiveWarnings, defScope.archiveWarnings, '--active --json archiveWarnings 与默认一致');

  const compact = run([...base, '--compact-warnings']);
  assert.equal(compact.status, 0, compact.stderr);
  const compactSummaryLines = compact.stdout.split('\n').filter((line) => line.startsWith('~ CHAIN_ARCHIVE_'));
  assert.deepEqual(compactSummaryLines, [
    `~ CHAIN_ARCHIVE_SUMMARY: 共 ${warningCount} 条归档审计提示（明细用 --json 查看全量）`,
  ]);
  assert.equal(compact.stdout.includes('CHAIN_ARCHIVE_INCONSISTENT'), false);
  assert.equal(compact.stdout.includes('CHAIN_ARCHIVE_UNPARSED_FILE'), false);
  assert.equal(chainLinesOf(compact.stdout).includes('done'), false, '默认 --compact-warnings 仍折叠纯归档链行');

  const compactActive = run([...base, '--active', '--compact-warnings']);
  assert.equal(compactActive.status, 0, compactActive.stderr);
  const compactActiveLines = compactActive.stdout.split('\n').filter((line) => line.startsWith('~ CHAIN_ARCHIVE_'));
  assert.equal(compactActiveLines.length, 1);
  assert.equal(
    compactActiveLines[0],
    `~ CHAIN_ARCHIVE_SUMMARY: 共 ${warningCount} 条归档审计提示（去掉 --compact-warnings 查看明细）`,
    '显式 --active 保持旧提示且计数不随 --active 缩小',
  );
  assert.equal(chainLinesOf(compactActive.stdout).includes('done'), false);

  const badCompactJson = run([...base, '--compact-warnings', '--json']);
  assert.notEqual(badCompactJson.status, 0);
  assert.match(badCompactJson.stderr, /CHAIN_BAD_ARGS/);

  const badActiveValue = run([...base, '--active=true']);
  assert.notEqual(badActiveValue.status, 0);
  assert.match(badActiveValue.stderr, /CHAIN_BAD_ARGS/);
  const badCompactValue = run([...base, '--compact-warnings=1']);
  assert.notEqual(badCompactValue.status, 0);
  assert.match(badCompactValue.stderr, /CHAIN_BAD_ARGS/);

  const emptyChainText = run([...base, '--chain=']);
  assert.equal(emptyChainText.status, def.status, emptyChainText.stderr);
  assert.equal(emptyChainText.stdout, def.stdout, '--chain= 空串按未提供处理（文本一致）');
  const emptyChainJson = run([...base, '--chain=', '--json']);
  assert.equal(emptyChainJson.status, defJsonRes.status);
  assert.equal(emptyChainJson.stdout, defJsonRes.stdout, '--chain= 空串按未提供处理（JSON 一致）');

  const activePureArchive = run([...base, '--active', '--chain', 'done']);
  assert.notEqual(activePureArchive.status, 0);
  assert.match(activePureArchive.stderr, /CHAIN_NOT_FOUND/);

  waaWriteFile(mailboxRoot, 'task/task-block-neko@boss.md');
  const abnDef = run([...base, '--json']);
  const abnActive = run([...base, '--active', '--json']);
  assert.equal(abnDef.status, 1);
  assert.equal(abnActive.status, abnDef.status, '--active --json 退出码与默认一致（有异常）');
  assert.deepEqual(
    JSON.parse(abnActive.stdout).scopes[0].archiveWarnings,
    JSON.parse(abnDef.stdout).scopes[0].archiveWarnings,
  );
});

function waaGcFixture(t) {
  const root = waaTemp(t, 'atw-waa-gc-');
  spawnSync('git', ['init', '-q', root], { encoding: 'utf8', timeout: 20_000, windowsHide: true });
  const config = waaConfig();
  fs.writeFileSync(path.join(root, 'teamwork.config.json'), JSON.stringify(config), 'utf8');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const runGc = (args) => spawnSync(process.execPath, [waaWatchScript, 'gc', ...args], {
    cwd: root, env: waaCliArgsEnv(), encoding: 'utf8', timeout: 30_000, windowsHide: true,
  });
  const runWatch = (args) => spawnSync(process.execPath, [waaWatchScript, ...args], {
    cwd: root, env: waaCliArgsEnv(), encoding: 'utf8', timeout: 30_000, windowsHide: true,
  });
  return { root, config, stateDir, runGc, runWatch };
}

function waaSortRel(list) {
  return [...list].sort((left, right) => left.localeCompare(right));
}

test('阶段 A gc A 类白名单安全矩阵：活 pid 保留/死 pid 清理/子目录与非白名单不删/参数守卫', (t) => {
  const { stateDir, runGc, runWatch } = waaGcFixture(t);
  const deadPid = waaDeadPid();
  const deadPid2 = waaDeadPid();
  const livePid = process.pid;
  const uuid = '11111111-2222-4333-8444-555555555555';
  const old60 = 60 * waaMinute;
  const old10 = 10 * waaMinute;
  const old1 = 1 * waaMinute;

  // A 类：死 pid 超龄 → 清理
  const deadTmp = waaAtomicWrite(path.join(stateDir, `task-neko.json.${deadPid}.${uuid}.tmp`), 'x', old10);
  const handoverDead = waaAtomicWrite(path.join(stateDir, `task-neko.handover.${deadPid}.${uuid}.tmp`), 'h', old10);
  const pumaTmp = waaAtomicWrite(path.join(stateDir, `task-puma.json.${deadPid}.${uuid}.tmp`), 'p', old10);
  // 唤醒记录目录中的 A 类
  const recordTmp = waaAtomicWrite(
    path.join(stateDir, 'wake', 'records', `nf-00000000000000000002.json.${deadPid}.${uuid}.tmp`), 'r', old10,
  );
  // push 锁临时（B 类正则，结尾无 .tmp）
  const pushTmp = waaAtomicWrite(path.join(stateDir, 'wake', `task-neko.push.lock.tmp.${deadPid}.${uuid}`), 'l', old10);
  // C 类：无活 presence pid 且 >30 分钟 → 清理；<30 分钟不清理；活 presence pid 不清理
  const presenceTmpDeadOld = waaAtomicWrite(
    path.join(stateDir, `task-neko.wait-presence.${deadPid}.json.tmp`), 'c', old60,
  );
  const presenceTmpDeadFresh = waaAtomicWrite(
    path.join(stateDir, `task-neko.wait-presence.${deadPid2}.json.tmp`), 'c', old10,
  );
  const presenceTmpLiveOld = waaAtomicWrite(
    path.join(stateDir, `task-neko.wait-presence.${livePid}.json.tmp`), 'c', old60,
  );
  // 正式 presence：死 pid 进 gc A 类，活 pid 保留
  const formalPresenceDead = waaAtomicWrite(
    path.join(stateDir, `task-neko.wait-presence.${deadPid}.json`), JSON.stringify({ pid: deadPid }), old1,
  );
  const formalPresenceLive = waaAtomicWrite(
    path.join(stateDir, `task-neko.wait-presence.${livePid}.json`), JSON.stringify({ pid: livePid }), old1,
  );

  // 不清理项
  const liveTmp = waaAtomicWrite(path.join(stateDir, `task-neko.json.${livePid}.${uuid}.tmp`), 'x', old60);
  const fooTmp = waaAtomicWrite(path.join(stateDir, 'foo.tmp'), 'f', old60);
  const acksTmp = waaAtomicWrite(path.join(stateDir, '.acks', `task-neko.json.${deadPid}.${uuid}.tmp`), 'a', old60);
  const notifTmp = waaAtomicWrite(path.join(stateDir, '.notifications', `task-neko.json.${deadPid}.${uuid}.tmp`), 'n', old60);

  const expectedFull = waaSortRel([
    `task-neko.json.${deadPid}.${uuid}.tmp`,
    `task-neko.handover.${deadPid}.${uuid}.tmp`,
    `task-puma.json.${deadPid}.${uuid}.tmp`,
    `task-neko.wait-presence.${deadPid}.json.tmp`,
    `task-neko.wait-presence.${deadPid}.json`,
    `wake/task-neko.push.lock.tmp.${deadPid}.${uuid}`,
    `wake/records/nf-00000000000000000002.json.${deadPid}.${uuid}.tmp`,
  ]);

  // --mode/--agent 前缀过滤（dry-run 零删）
  const filtered = runGc(['--state-dir', stateDir, '--mode', 'task', '--agent', 'neko']);
  assert.equal(filtered.status, 0, filtered.stderr);
  const filteredOut = JSON.parse(filtered.stdout.trim());
  assert.deepEqual(filteredOut.candidates, expectedFull.filter((rel) => path.posix.basename(rel).startsWith('task-neko.')));

  // dry-run：零写盘零删
  const dry = runGc(['--state-dir', stateDir]);
  assert.equal(dry.status, 0, dry.stderr);
  const dryOut = JSON.parse(dry.stdout.trim());
  assert.equal(dryOut.command, 'gc');
  assert.equal(dryOut.apply, false);
  assert.equal(dryOut.removed, 0);
  assert.deepEqual(dryOut.removedFiles, []);
  assert.equal(dryOut.removedWakeRecords, 0);
  assert.deepEqual(dryOut.candidates, expectedFull);
  assert.equal(dryOut.wouldRemove, expectedFull.length);
  assert.equal(dryOut.skippedCount, 0);
  assert.deepEqual(dryOut.skippedReasons, {});
  assert.deepEqual(dryOut.failed, []);
  assert.equal(dryOut.recordsPresent, 0);
  assert.equal(
    dryOut.skippedCount,
    Object.values(dryOut.skippedReasons).reduce((sum, value) => sum + value, 0),
  );
  for (const file of [deadTmp, handoverDead, pumaTmp, recordTmp, pushTmp, presenceTmpDeadOld, formalPresenceDead, liveTmp, fooTmp, acksTmp, notifTmp]) {
    assert.equal(fs.existsSync(file), true, `dry-run 不删任何文件：${file}`);
  }

  // --apply
  const applied = runGc(['--state-dir', stateDir, '--apply']);
  assert.equal(applied.status, 0, applied.stderr);
  const applyOut = JSON.parse(applied.stdout.trim());
  assert.equal(applyOut.apply, true);
  assert.equal(applyOut.removed, expectedFull.length);
  assert.equal(applyOut.removed, applyOut.removedFiles.length);
  assert.deepEqual(applyOut.removedFiles, expectedFull);
  assert.deepEqual(applyOut.candidates, expectedFull);
  assert.equal(applyOut.removedWakeRecords, 0);
  assert.deepEqual(applyOut.failed, []);
  for (const rel of expectedFull) {
    assert.equal(fs.existsSync(path.join(stateDir, rel)), false, `--apply 应删除：${rel}`);
  }
  for (const file of [liveTmp, fooTmp, acksTmp, notifTmp, presenceTmpDeadFresh, presenceTmpLiveOld, formalPresenceLive]) {
    assert.equal(fs.existsSync(file), true, `非候选文件必须保留：${file}`);
  }

  // 参数守卫
  const applyValue = runGc(['--state-dir', stateDir, '--apply=true']);
  assert.notEqual(applyValue.status, 0);
  assert.match(applyValue.stderr, /watch_error=WATCH_BAD_ARGS/);
  const nonGcApply = runWatch(['status', '--apply']);
  assert.notEqual(nonGcApply.status, 0);
  assert.match(nonGcApply.stderr, /watch_error=WATCH_BAD_ARGS/);
  for (const args of [
    ['--state-dir', stateDir, '--mode', 'task'],
    ['--state-dir', stateDir, '--agent', 'neko'],
    ['--state-dir', stateDir, '--mode', 'task', '--agent', 'Bad Name'],
    ['--state-dir', stateDir, '--mode', 'other', '--agent', 'neko'],
    ['--state-dir='],
    ['--state-dir', '', '--config', path.join(path.dirname(stateDir), 'teamwork.config.json')],
    ['--state-dir', stateDir, '--config='],
  ]) {
    const bad = runGc(args);
    assert.notEqual(bad.status, 0, `应拒绝：${args.join(' ')}`);
    assert.match(bad.stderr, /watch_error=WATCH_BAD_ARGS/, `应报 WATCH_BAD_ARGS：${args.join(' ')}`);
  }
  for (const file of [liveTmp, fooTmp, acksTmp, notifTmp]) {
    assert.equal(fs.existsSync(file), true, '参数错误零删除');
  }
});

test('阶段 A worker 自动清扫：白名单 .tmp 与死 pid presence 清理、锁隔离副本与子目录不动', (t) => {
  const root = waaTemp(t, 'atw-waa-sweep-');
  spawnSync('git', ['init', '-q', root], { encoding: 'utf8', timeout: 20_000, windowsHide: true });
  const config = {
    agents: [
      { id: 'boss', role: 'coordinator', host: os.hostname() },
      { id: 'neko', role: 'executor' },
      { id: 'puma', role: 'executor' },
    ],
  };
  fs.writeFileSync(path.join(root, 'teamwork.config.json'), JSON.stringify(config), 'utf8');
  const mailboxRoot = path.join(root, 'agentTeamWork');
  waaMailboxDirs(mailboxRoot);
  const stateDir = path.join(root, 'scripts', '.run', 'mailbox-watch');
  fs.mkdirSync(stateDir, { recursive: true });
  const deadPid = waaDeadPid();
  const livePid = process.pid;
  const uuid = '22222222-3333-4444-8555-666666666666';
  const old60 = 60 * waaMinute;
  const old10 = 10 * waaMinute;

  const deadTmp = waaAtomicWrite(path.join(stateDir, `task-neko.json.${deadPid}.${uuid}.tmp`), 'x', old10);
  const liveTmp = waaAtomicWrite(path.join(stateDir, `task-neko.json.${livePid}.${uuid}.tmp`), 'x', old60);
  const cDeadOld = waaAtomicWrite(path.join(stateDir, `task-neko.wait-presence.${deadPid}.json.tmp`), 'c', old60);
  const pushTmpDead = waaAtomicWrite(path.join(stateDir, 'wake', `task-neko.push.lock.tmp.${deadPid}.${uuid}`), 'p', old10);
  const formalDeadPresence = waaAtomicWrite(
    path.join(stateDir, `task-neko.wait-presence.${deadPid}.json`), JSON.stringify({ pid: deadPid }), waaMinute,
  );
  const ackTmp = waaAtomicWrite(path.join(stateDir, '.acks', `task-neko.json.${deadPid}.${uuid}.tmp`), 'a', old60);
  const notifTmp = waaAtomicWrite(path.join(stateDir, '.notifications', `task-neko.json.${deadPid}.${uuid}.tmp`), 'n', old60);
  const pushLockIsolate = waaAtomicWrite(
    path.join(stateDir, 'wake', `task-neko.push.lock.stale.${uuid}`), JSON.stringify({ pid: deadPid, token: 'tok' }), old60,
  );
  const lockIsolate = waaAtomicWrite(
    path.join(stateDir, `task-puma.lock.stale.${uuid}.token-a`), JSON.stringify({ pid: deadPid, token: 'token-a' }), old60,
  );
  waaWriteFile(mailboxRoot, 'task/task-demo-boss@neko.md', '# demo\n');

  const result = spawnSync(process.execPath, [
    waaWatchScript, 'run', '--json', '--no-auto-rearm', '--agent', 'neko', '--interval-ms', '100',
  ], {
    cwd: root,
    env: { ...process.env, TEAMWORK_WATCH_NO_REARM: '0', TEAMWORK_CONFIG: '', TEAMWORK_AGENT: '', TEAMWORK_HOST: '' },
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(deadTmp), false, '自动清扫删除死 pid 超龄 A 类 .tmp');
  assert.equal(fs.existsSync(cDeadOld), false, '自动清扫删除无活 pid 超 30 分钟 C 类 .json.tmp');
  assert.equal(fs.existsSync(formalDeadPresence), false, '自动清扫经 pruneStalePresences 清理死 pid presence');
  assert.equal(fs.existsSync(pushTmpDead), false, '自动清扫删除死 pid 超龄 push 锁临时文件');
  assert.equal(fs.existsSync(liveTmp), true, '活 pid .tmp 绝不删除');
  assert.equal(fs.existsSync(ackTmp), true, '.acks/ 子目录内超龄临时文件不被自动清扫');
  assert.equal(fs.existsSync(notifTmp), true, '.notifications/ 子目录内超龄临时文件不被自动清扫');
  assert.equal(fs.existsSync(lockIsolate), true, 'worker 锁隔离副本绝不自动删除');
  assert.equal(fs.existsSync(pushLockIsolate), true, 'push 锁隔离副本绝不自动删除');
  assert.equal(fs.existsSync(path.join(stateDir, 'task-neko.lock')), false, 'worker 退出后释放根锁');
});

const sbnRepoRoot = path.resolve(scriptsDir, '..');
const sbnScriptsDir = path.join(sbnRepoRoot, 'scripts');
const sbnThread = '01a2cb88-d06a-7960-8b8c-864dbeaf6afd';

function sbnTemp(t, prefix = 'atw-sb-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }));
  return root;
}

function sbnWriteFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

function sbnWriteJson(file, value) {
  sbnWriteFile(file, `${JSON.stringify(value, null, 2)}\n`);
  return file;
}

function sbnReadJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function sbnEnv(extra = {}) {
  const env = { ...process.env };
  delete env.TEAMWORK_CONFIG;
  delete env.TEAMWORK_AGENT;
  delete env.TEAMWORK_HOST;
  delete env.TEAMWORK_WATCH_NO_REARM;
  return { ...env, TEAMWORK_WATCH_NO_REARM: '1', ...extra };
}

function sbnRun(script, args, options = {}) {
  return spawnSync(process.execPath, [path.join(sbnScriptsDir, script), ...args], {
    cwd: options.cwd,
    env: sbnEnv(options.env ?? {}),
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeout ?? 120_000,
    maxBuffer: 64 * 1024 * 1024,
  });
}

function sbnGit(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
    env: {
      ...process.env,
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_0: 'user.email',
      GIT_CONFIG_VALUE_0: 'sb@test',
      GIT_CONFIG_KEY_1: 'user.name',
      GIT_CONFIG_VALUE_1: 'sb',
      GIT_CONFIG_KEY_2: 'maintenance.auto',
      GIT_CONFIG_VALUE_2: 'false',
    },
  });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr ?? result.error?.message}`);
  return (result.stdout ?? '').trim();
}

function sbnFlatConfig() {
  return { agents: [{ id: 'boss', role: 'coordinator' }, { id: 'neko', role: 'executor' }] };
}

function sbnNf(ch) {
  return `nf-${ch.repeat(20)}`;
}

function sbnCount(source, needle) {
  return source.split(needle).length - 1;
}

function sbnMakeDirs(mailboxRoot) {
  for (const kind of ['task', 'report']) fs.mkdirSync(path.join(mailboxRoot, kind, 'archive'), { recursive: true });
}

/** CLI 可用的临时 git 仓夹具：root = 临时 git 仓（teamwork.config.json 在根），信箱 = root/agentTeamWork。 */
function sbnCliRepo(t, { rawConfig = sbnFlatConfig(), prefix = 'atw-sb-cli-' } = {}) {
  const root = sbnTemp(t, prefix);
  sbnGit(root, ['init', '-q', '-b', 'master']);
  sbnWriteJson(path.join(root, 'teamwork.config.json'), rawConfig);
  const mailbox = path.join(root, 'agentTeamWork');
  sbnMakeDirs(mailbox);
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const configPath = path.join(root, 'teamwork.config.json');
  const config = sbCfg.loadTeamworkConfig({ mainRoot: root });
  const run = (script, args, options = {}) => sbnRun(script, args, { cwd: root, ...options });
  const writeTask = (name, content = '# task\n') => sbnWriteFile(path.join(mailbox, 'task', name), content);
  const writeReport = (name, content = '# report\n') => sbnWriteFile(path.join(mailbox, 'report', name), content);
  const writeArchiveTask = (name, content = '# archived task\n') => sbnWriteFile(path.join(mailbox, 'task', 'archive', name), content);
  const writeArchiveReport = (name, content = '# archived report\n') => sbnWriteFile(path.join(mailbox, 'report', 'archive', name), content);
  const archiveTask = (name) => fs.renameSync(path.join(mailbox, 'task', name), path.join(mailbox, 'task', 'archive', name));
  return {
    root, mailbox, stateDir, configPath, config, run, writeTask, writeReport,
    writeArchiveTask, writeArchiveReport, archiveTask,
  };
}

/** 纯库层信箱夹具（无 git）：mailboxRoot 含 task/report 与 archive 骨架。 */
function sbnLibFixture(t, { prefix = 'atw-sb-lib-', rawConfig = sbnFlatConfig() } = {}) {
  const root = sbnTemp(t, prefix);
  const mailboxRoot = path.join(root, 'mailbox');
  sbnMakeDirs(mailboxRoot);
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const config = sbCfg.validateTeamworkConfig(rawConfig);
  const writeTask = (name, content = '# task\n') => sbnWriteFile(path.join(mailboxRoot, 'task', name), content);
  const scan = (options = {}) => sbWatch.scanMailboxOnce({
    mode: 'task', agent: 'neko', mailboxRoot, stateDir, config, ...options,
  });
  return { root, mailboxRoot, stateDir, config, writeTask, scan };
}

// ---------------------------------------------------------------------------
// 1. fresh 与 id / 同源 / 重投闭环
// ---------------------------------------------------------------------------
test('阶段 B fresh 标记：跨批合并覆写、id 与剥 fresh 基线一致、持久化/outbox 同源、纯重投仍全量列出未 ack 待办', async (t) => {
  const fix = sbnCliRepo(t, { prefix: 'atw-sb-fresh-' });
  const scan = (now) => sbWatch.scanMailboxOnce({
    mode: 'task', agent: 'neko', mailboxRoot: fix.mailbox, stateDir: fix.stateDir, config: fix.config,
    now, ackRetryMs: 60_000,
  });
  const statePath = path.join(fix.stateDir, 'task-neko.json');

  fix.writeTask('task-alpha-boss@neko.md', '# alpha\n');
  const d1 = await scan(1000);
  assert.ok(d1, '批 1 应产生投递');
  const id1 = d1.event.notificationId;
  assert.equal(d1.event.events.length, 1);
  assert.equal(d1.event.events[0].action, 'new_task');
  assert.equal(d1.event.events[0].fresh, true, '批 1 新事件必须 fresh:true');
  assert.equal(d1.event.freshEvents.length, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(d1.event.freshEvents[0], 'fresh'), false, 'freshEvents 元素不得带 fresh 键');
  await d1.confirm({ requireAck: true });
  const state1 = await sbS.readDeliveryState(statePath);
  assert.deepEqual(state1.pendingNotification.events, d1.event.events, '持久化 pendingNotification.events 与交付 event.events 同源同值');
  assert.equal(state1.pendingNotification.events[0].fresh, true);
  const outbox1 = await sbS.readNotificationAfter(statePath, 0);
  assert.equal(outbox1.event.notificationId, id1);
  assert.deepEqual(outbox1.event.events, d1.event.events, 'outbox 文件 events 与交付一致');

  // 未 ack 时新链到达 → 合并批 2
  fix.writeTask('task-beta-boss@neko.md', '# beta\n');
  const d2 = await scan(2000);
  assert.ok(d2, '未 ack 时新链到达必须产生合并批');
  const id2 = d2.event.notificationId;
  assert.equal(d2.event.isRetry, false);
  assert.notEqual(id2, id1);
  assert.equal(d2.event.events.length, 2);
  const alpha2 = d2.event.events.find((item) => item.chain === 'alpha');
  const beta2 = d2.event.events.find((item) => item.chain === 'beta');
  assert.equal(alpha2.fresh, false, '批 1 遗留链在批 2 必须被无条件覆写为 fresh:false');
  assert.equal(beta2.fresh, true, '批 2 新链 fresh:true');
  assert.equal(beta2.action, 'task_appended');
  assert.equal(
    d2.event.freshEvents.every((item) => !Object.prototype.hasOwnProperty.call(item, 'fresh')),
    true,
    'freshEvents 不附 fresh',
  );
  await d2.confirm({ requireAck: true });
  const state2 = await sbS.readDeliveryState(statePath);
  assert.deepEqual(state2.pendingNotification.events, d2.event.events);
  assert.equal(state2.pendingNotification.events.every((item) => typeof item.fresh === 'boolean'), true);
  const outbox2 = await sbS.readNotificationAfter(statePath, 0);
  assert.equal(outbox2.event.notificationId, id2);
  assert.deepEqual(outbox2.event.events, d2.event.events);

  // id 输入不含 fresh：剥掉 fresh 后的基线事件 + 前后快照重算必须等于交付 id
  const idEvents = d2.event.events.map(({ fresh: _fresh, ...rest }) => rest);
  const baselineId = sbProto.notificationIdFor(state1.notifiedSnapshot, state2.notifiedSnapshot, idEvents);
  assert.equal(id2, baselineId, 'notificationId 必须只由剥掉 fresh 的基线输入决定');
  assert.notEqual(
    sbProto.snapshotHash(idEvents),
    sbProto.snapshotHash(d2.event.events),
    '带 fresh 的事件哈希应与基线不同（证明 fresh 确实被写入且未混入 id 输入）',
  );

  // 纯重投：拨 now 超过 nextRetryAt
  const d3 = await scan(2000 + 61_000);
  assert.ok(d3, '超过 nextRetryAt 应产生纯重投');
  assert.equal(d3.event.isRetry, true);
  assert.equal(d3.event.notificationId, id2, '纯重投沿用同一 pending id');
  assert.equal(d3.event.sequence, d2.event.sequence + 1);
  assert.equal(d3.event.events.length, 2);
  assert.equal(d3.event.events.every((item) => item.fresh === false), true, '纯重投全部事件 fresh:false');
  assert.equal(d3.event.freshEvents.length, 0);
  await d3.confirm({ requireAck: true });
  const state3 = await sbS.readDeliveryState(statePath);
  assert.equal(state3.pendingNotification.attempts, 2);
  assert.deepEqual(state3.pendingNotification.events, d3.event.events);
  assert.equal(state3.pendingNotification.events.every((item) => item.fresh === false), true);

  // CLI pending --brief：retry=true 且全 fresh:false 时仍须逐行列全量未 ack 待办、带 next ack、绝不输出 empty
  const brief = fix.run('mailbox-watch.mjs', ['pending', '--brief', '--agent', 'neko', '--state-dir', fix.stateDir]);
  assert.equal(brief.status, 0, brief.stderr);
  const lines = brief.stdout.trim().split(/\r?\n/);
  assert.equal(lines[0], `pending id=${id2} seq=${d3.event.sequence} retry=true mode=task`);
  const doIdx = lines.indexOf('do:');
  const blockedIdx = lines.findIndex((line) => line.startsWith('blocked:'));
  assert.ok(doIdx >= 0 && blockedIdx > doIdx);
  const rows = lines.slice(doIdx + 1, blockedIdx);
  assert.equal(rows.length, 2, '重投全 fresh:false 时 --brief 仍必须逐行列全量未 ack 待办');
  assert.equal(rows.every((row) => row.includes('fresh=false')), true);
  assert.equal(rows.some((row) => row.includes('action=new_task') && row.includes('chain=alpha')), true);
  assert.equal(rows.some((row) => row.includes('action=task_appended') && row.includes('chain=beta')), true);
  const nextLine = lines.find((line) => line.startsWith('next: '));
  assert.ok(nextLine.includes(`ack=${id2}`), '重投时 next 必须给出完整 ack id');
  assert.ok(nextLine.includes(`wait_after=${d3.event.sequence}`), 'session-wait 下 next 必须带 wait_after');
  assert.equal(brief.stdout.includes('status=empty'), false, '存在未 ack 批次时绝不能输出 empty');
});

// ---------------------------------------------------------------------------
// 2. pending --brief 文本/JSON schema、排序、next.file 回退与参数守卫
// ---------------------------------------------------------------------------
test('阶段 B pending --brief 三问视图：排序/字段/schema/回退与 CLI 参数守卫', async (t) => {
  const id = sbnNf('a');
  const pending = {
    id,
    sequence: 12,
    mode: 'task',
    events: [
      {
        action: 'notice_added', kind: 'notice', chain: 'chain-n', version: 'R0v0',
        name: 'task-chain-n-boss@neko-notice.md', file: '/mailbox/task/task-chain-n-boss@neko-notice.md',
        hash: 'd'.repeat(64), sequence: 2, expired: false, fresh: true,
      },
      {
        action: 'task_appended', kind: 'task', chain: 'chain-z', version: 'R0v0',
        name: 'task-chain-z-boss@neko.md', file: '/mailbox/task/task-chain-z-boss@neko.md',
        hash: 'e'.repeat(64), schedulable: false, blockingChains: ['chain-a', 'chain-b'],
        blockingTasks: ['task-chain-a-boss@neko.md'], triageHint: 'x', fresh: true,
      },
      {
        action: 'task_updated', kind: 'task', chain: 'chain-b', version: 'R0v1', lifecycle: 'active',
        name: 'task-chain-b-v1-boss@neko.md', file: '/mailbox/task/task-chain-b-v1-boss@neko.md',
        hash: 'b'.repeat(64), previousVersion: 'R0v0', baselineRelation: 'same', fresh: false,
      },
      {
        action: 'cancel_requested', kind: 'task', chain: 'chain-c', version: 'R0v0-cancel', lifecycle: 'cancel_requested',
        name: 'task-chain-c-cancel-boss@neko.md', file: '/mailbox/task/task-chain-c-cancel-boss@neko.md',
        hash: 'c'.repeat(64), cancelReason: null, fresh: true,
      },
      {
        action: 'mailbox_problem', kind: 'task', chain: '<mailbox>', name: 'mailbox', taskname: 'mailbox',
        file: '/mailbox/task', abnormal: true, problem: { code: 'WATCH_NAME_INVALID', detail: 'bad\nname' }, fresh: true,
      },
      {
        action: 'task_appended', kind: 'task', chain: 'chain-y', version: 'R0v0',
        name: 'task-chain-y-boss@neko.md', file: '/mailbox/task/task-chain-y-boss@neko.md',
        hash: 'f'.repeat(64), blockingChains: ['chain-a'],
      },
    ],
    currentAssignments: [
      { chain: 'chain-a', version: 'R0v0', baseline: null, state: 'active', file: '/mailbox/task/task-chain-a-boss@neko.md' },
      { chain: 'chain-b', version: 'R0v1', baseline: null, state: 'active', file: '/mailbox/task/task-chain-b-v1-boss@neko.md' },
    ],
    actionableTasks: ['task-chain-a-boss@neko.md', 'task-chain-z-boss@neko.md'],
    attempts: 1,
  };

  const brief = sbWatch.buildPendingBrief(pending, { mode: 'task', waitExpected: true });
  assert.deepEqual(Object.keys(brief), ['id', 'sequence', 'retry', 'mode', 'anomaly', 'do', 'blocked', 'active', 'actionable', 'next']);
  assert.equal(brief.id, id);
  assert.equal(brief.sequence, 12);
  assert.equal(brief.retry, false);
  assert.equal(brief.mode, 'task');
  // do 行数 == 未 ack 事件数（绝不按 fresh 过滤）
  assert.equal(brief.do.length, pending.events.length);
  assert.deepEqual(brief.do.map((item) => item.chain), ['chain-c', 'chain-b', 'chain-y', 'chain-z', '<mailbox>', 'chain-n']);
  assert.equal(brief.do[0].action, 'cancel_requested', 'cancel_requested 恒在 do 第一行');
  assert.equal(Object.prototype.hasOwnProperty.call(brief.do[0], 'cancelReason'), true, 'cancel_requested 保留 cancelReason 键（null 也保留）');
  assert.equal(brief.do[0].cancelReason, null);
  // anomaly 不含 cancel，只含 mailbox_problem 摘要（单行化）
  assert.deepEqual(brief.anomaly, ['WATCH_NAME_INVALID: bad name']);
  // blocked 为全量 blockingChains 去重保序并集
  assert.deepEqual(brief.blocked, { chains: ['chain-a', 'chain-b'] });
  assert.equal(brief.active, 2);
  assert.deepEqual(brief.actionable, ['task-chain-a-boss@neko.md', 'task-chain-z-boss@neko.md']);
  // fresh 语义：false 保留、缺键按 true 展示（fail-visible）
  assert.equal(brief.do.find((item) => item.chain === 'chain-b').fresh, false);
  assert.equal(brief.do.find((item) => item.chain === 'chain-y').fresh, true, '旧 state 事件缺 fresh 键时展示为 true');
  assert.equal(brief.do.find((item) => item.chain === 'chain-c').fresh, true);
  // 全量 64 位 hash 与 notice 字段
  assert.equal(brief.do.find((item) => item.chain === 'chain-z').hash, 'e'.repeat(64));
  assert.equal(brief.do.find((item) => item.chain === 'chain-n').sequence, 2);
  assert.equal(brief.do.find((item) => item.chain === 'chain-n').expired, false);
  assert.equal(brief.do.find((item) => item.chain === 'chain-z').schedulable, false);
  assert.deepEqual(brief.do.find((item) => item.chain === 'chain-z').blockingChains, ['chain-a', 'chain-b']);
  // next: session-wait 含 wait_after；file 走 currentAssignments 回退
  assert.deepEqual(brief.next, {
    ack: id,
    wait_after: 12,
    file: '/mailbox/task/task-chain-a-boss@neko.md',
  });
  // push/manual：无 wait_after 键
  const briefPush = sbWatch.buildPendingBrief(pending, { mode: 'task', waitExpected: false });
  assert.deepEqual(briefPush.next, { ack: id, file: '/mailbox/task/task-chain-a-boss@neko.md' });
  assert.equal(Object.prototype.hasOwnProperty.call(briefPush.next, 'wait_after'), false);
  // next.file 回退规则：批内事件命中 → 事件 file；都无对应 → '-'
  const byEvent = sbWatch.buildPendingBrief({ ...pending, actionableTasks: ['task-chain-b-v1-boss@neko.md'] });
  assert.equal(byEvent.next.file, '/mailbox/task/task-chain-b-v1-boss@neko.md');
  const noMatch = sbWatch.buildPendingBrief({ ...pending, actionableTasks: ['task-unlisted-boss@neko.md'] });
  assert.equal(noMatch.next.file, '-');
  const staleName = sbWatch.buildPendingBrief({ ...pending, actionableTasks: ['task-chain-b-boss@neko.md'] });
  assert.equal(staleName.next.file, '-', '匹配不到对应事件/当前分配时回退 -，不得用归档或无关事件顶替');
  // retry 标志来自 isRetry 或 attempts > 1
  assert.equal(sbWatch.buildPendingBrief({ ...pending, attempts: 2 }).retry, true);
  assert.equal(sbWatch.buildPendingBrief({ ...pending, isRetry: true }).retry, true);
  // 空批次
  assert.deepEqual(sbWatch.buildPendingBrief(null), { status: 'empty' });
  assert.deepEqual(sbWatch.buildPendingBrief(undefined), { status: 'empty' });

  // 文本格式
  const text = sbWatch.formatPendingBriefText(brief);
  const textLines = text.split('\n');
  assert.equal(textLines[0], `pending id=${id} seq=12 retry=false mode=task`);
  assert.equal(textLines[1], 'anomaly: WATCH_NAME_INVALID: bad name');
  assert.ok(textLines.includes('blocked: chain-a chain-b'));
  assert.ok(textLines.includes('active: 2 actionable: task-chain-a-boss@neko.md,task-chain-z-boss@neko.md'));
  assert.equal(textLines[textLines.length - 1], `next: ack=${id} wait_after=12 file=/mailbox/task/task-chain-a-boss@neko.md`);
  const rowLines = textLines.filter((line) => line.startsWith('  action='));
  assert.equal(rowLines.length, 6);
  assert.ok(rowLines[0].startsWith('  action=cancel_requested chain=chain-c'));
  assert.ok(rowLines[1].includes('action=task_updated') && rowLines[1].includes('baselineRelation=same') && rowLines[1].includes('supersedes=') === false);
  assert.ok(rowLines[4].includes('action=mailbox_problem'));
  assert.ok(rowLines[5].includes('action=notice_added') && rowLines[5].includes('notice_sequence=2') && rowLines[5].includes('expired=false'));
  assert.equal(/[0-9a-f]{64}/.test(text), false, '文本 do 行不得打印 64 位 hash');
  assert.equal(text.includes('current='), false);
  const textPush = sbWatch.formatPendingBriefText(briefPush);
  assert.ok(textPush.split('\n').at(-1).startsWith(`next: ack=${id} file=`), 'push/manual 文本 next 不含 wait_after');
  assert.equal(textPush.includes('wait_after'), false);
  assert.equal(sbWatch.formatPendingBriefText({ status: 'empty' }), 'status=empty');
  assert.equal(sbWatch.formatPendingBriefText(sbWatch.buildPendingBrief(null)), 'status=empty');
  assert.equal(sbWatch.formatPendingBriefText(null), 'status=empty');

  // ---------------- 真实 CLI 验证 ----------------
  const fix = sbnCliRepo(t, { prefix: 'atw-sb-brief-' });
  const scan = (now) => sbWatch.scanMailboxOnce({
    mode: 'task', agent: 'neko', mailboxRoot: fix.mailbox, stateDir: fix.stateDir, config: fix.config,
    now, ackRetryMs: 60_000,
  });
  // 批 1：aa / old(v0) / keep / cancelme(base)
  fix.writeTask('task-aa-boss@neko.md', '# aa\n');
  fix.writeTask('task-old-boss@neko.md', '# old v0\n');
  fix.writeTask('task-keep-boss@neko.md', '# keep\n');
  fix.writeTask('task-cancelme-boss@neko.md', '# cancelme\n');
  const b1 = await scan(1000);
  assert.ok(b1);
  await b1.confirm({ requireAck: true });
  const ack1 = fix.run('mailbox-watch.mjs', ['ack', '--notification', b1.event.notificationId, '--agent', 'neko', '--state-dir', fix.stateDir]);
  assert.equal(ack1.status, 0, ack1.stderr);
  assert.equal(JSON.parse(ack1.stdout).status, 'acknowledged');
  await scan(2000);

  // 批 2：old 升 v1、cancelme 发 cancel、新增 zz（task_appended）、坏文件名（mailbox_problem）、notice
  fix.archiveTask('task-old-boss@neko.md');
  fix.writeTask('task-old-v1-boss@neko.md', '# old v1\n');
  fix.writeTask('task-cancelme-cancel-boss@neko.md', '# 撤回\n- 取消原因：范围调整\n');
  fix.writeTask('task-zz-boss@neko.md', '# zz\n');
  fix.writeTask('task-Bad Name@neko.md', '# bad\n');
  fix.writeTask('task-aa-boss@neko-notice.md', '# notice\n正文\n');
  const b2 = await scan(3000);
  assert.ok(b2);
  assert.deepEqual(
    [...b2.event.events.map((item) => item.action)].sort(),
    ['cancel_requested', 'mailbox_problem', 'notice_added', 'task_appended', 'task_updated'],
  );
  await b2.confirm({ requireAck: true });
  const pendingId = b2.event.notificationId;
  const pendingSeq = b2.event.sequence;

  const briefRes = fix.run('mailbox-watch.mjs', ['pending', '--brief', '--agent', 'neko', '--state-dir', fix.stateDir]);
  assert.equal(briefRes.status, 0, briefRes.stderr);
  const briefText = briefRes.stdout.trimEnd();
  const blines = briefText.split(/\r?\n/);
  assert.equal(blines[0], `pending id=${pendingId} seq=${pendingSeq} retry=false mode=task`);
  const anomalyLines = blines.filter((line) => line.startsWith('anomaly: '));
  assert.equal(anomalyLines.length, 1, 'anomaly 仅一条 mailbox_problem 摘要（cancel 不进 anomaly）');
  assert.ok(anomalyLines[0].includes('WATCH_UNPARSED_FILE'), anomalyLines[0]);
  assert.ok(anomalyLines[0].includes('Bad Name'));
  const bDoIdx = blines.indexOf('do:');
  const bBlockedIdx = blines.findIndex((line) => line.startsWith('blocked: '));
  const brows = blines.slice(bDoIdx + 1, bBlockedIdx);
  assert.equal(brows.length, 5, 'CLI do 行数 == 未 ack 事件数');
  assert.ok(brows[0].includes('action=cancel_requested') && brows[0].includes('chain=cancelme'));
  assert.ok(brows[0].includes('cancelReason=范围调整'));
  assert.ok(brows[1].includes('action=task_updated') && brows[1].includes('chain=old'));
  assert.ok(brows[2].includes('action=task_appended') && brows[2].includes('chain=zz'));
  assert.ok(brows[3].includes('action=mailbox_problem') && brows[3].includes('chain=<mailbox>'));
  assert.ok(brows[4].includes('action=notice_added') && brows[4].includes('notice_sequence=1') && brows[4].includes('expired=false'));
  assert.ok(blines.includes('blocked: aa keep old'), 'blocked 为全量 blockingChains 并集');
  const activeLine = blines.find((line) => line.startsWith('active: '));
  assert.match(activeLine, /^active: 5 actionable: task-aa-boss@neko\.md,/);
  const cliNext = blines.find((line) => line.startsWith('next: '));
  const expectedNextFile = path.resolve(fix.mailbox, 'task', 'task-aa-boss@neko.md');
  assert.equal(
    cliNext,
    `next: ack=${pendingId} wait_after=${pendingSeq} file=${expectedNextFile}`,
    'actionableTasks[0] 无批内事件时 next.file 回退 currentAssignments，且 session-wait 含 wait_after',
  );
  assert.equal(/[0-9a-f]{64}/.test(briefText), false);
  assert.equal(briefText.includes('current='), false);

  // --brief --json：单行紧凑 JSON
  const jsonRes = fix.run('mailbox-watch.mjs', ['pending', '--brief', '--json', '--agent', 'neko', '--state-dir', fix.stateDir]);
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  const jsonStdout = jsonRes.stdout.trim();
  assert.equal(jsonStdout.split('\n').length, 1, '--brief --json 必须输出单行紧凑 JSON');
  const briefJson = JSON.parse(jsonStdout);
  assert.deepEqual(Object.keys(briefJson), ['id', 'sequence', 'retry', 'mode', 'anomaly', 'do', 'blocked', 'active', 'actionable', 'next']);
  assert.equal(briefJson.id, pendingId);
  assert.equal(briefJson.sequence, pendingSeq);
  assert.equal(briefJson.retry, false);
  assert.equal(briefJson.do.length, 5);
  assert.equal(briefJson.anomaly.length, 1);
  assert.equal(briefJson.blocked.chains.join(' '), 'aa keep old');
  assert.equal(briefJson.active, 5);
  assert.deepEqual(briefJson.actionable, [
    'task-aa-boss@neko.md', 'task-keep-boss@neko.md', 'task-old-v1-boss@neko.md', 'task-zz-boss@neko.md',
  ]);
  assert.deepEqual(briefJson.next, { ack: pendingId, wait_after: pendingSeq, file: expectedNextFile });
  for (const item of briefJson.do) {
    assert.equal(typeof item.action, 'string');
    assert.equal(typeof item.kind, 'string');
    assert.equal(typeof item.chain, 'string');
    assert.equal(typeof item.fresh, 'boolean');
    if (item.action !== 'mailbox_problem') assert.match(item.hash, /^[0-9a-f]{64}$/, 'do 元素保留全量 64 位 hash');
  }
  const cancelItem = briefJson.do.find((item) => item.action === 'cancel_requested');
  assert.equal(Object.prototype.hasOwnProperty.call(cancelItem, 'cancelReason'), true);
  assert.equal(cancelItem.cancelReason, '范围调整');
  const zzItem = briefJson.do.find((item) => item.chain === 'zz');
  assert.deepEqual(zzItem.blockingChains, ['aa', 'keep', 'old']);
  assert.equal(zzItem.schedulable, false);
  const noticeItem = briefJson.do.find((item) => item.action === 'notice_added');
  assert.equal(noticeItem.sequence, 1);
  assert.equal(noticeItem.expired, false);

  // push 身份（waitExpected=false）真实 CLI：next 不含 wait_after
  const pushConfigPath = path.join(fix.root, 'teamwork-push.config.json');
  sbnWriteJson(pushConfigPath, {
    agents: [
      { id: 'boss', role: 'coordinator' },
      { id: 'neko', role: 'executor', wake: { kind: 'codex-queue', threadId: sbnThread } },
    ],
  });
  const pushRes = fix.run('mailbox-watch.mjs', [
    'pending', '--brief', '--json', '--config', pushConfigPath, '--agent', 'neko', '--state-dir', fix.stateDir,
  ]);
  assert.equal(pushRes.status, 0, pushRes.stderr);
  const pushBrief = JSON.parse(pushRes.stdout);
  assert.deepEqual(pushBrief.next, { ack: pendingId, file: expectedNextFile });
  const pushTextRes = fix.run('mailbox-watch.mjs', [
    'pending', '--brief', '--config', pushConfigPath, '--agent', 'neko', '--state-dir', fix.stateDir,
  ]);
  assert.equal(pushTextRes.status, 0, pushTextRes.stderr);
  assert.equal(pushTextRes.stdout.includes('wait_after'), false, 'push 模式文本 next 不得输出 wait_after');

  // 默认 pending（无 flag）仍是合法 JSON 且键结构兼容旧版
  const fullRes = fix.run('mailbox-watch.mjs', ['pending', '--agent', 'neko', '--state-dir', fix.stateDir]);
  assert.equal(fullRes.status, 0, fullRes.stderr);
  const full = JSON.parse(fullRes.stdout);
  for (const key of ['id', 'sequence', 'events', 'currentAssignments', 'remainingActiveTasks', 'actionableTasks',
    'actionHint', 'nextRetryAt', 'attempts', 'firstNotifiedAt']) {
    assert.equal(Object.prototype.hasOwnProperty.call(full, key), true, `默认 pending 仍须保留键 ${key}`);
  }
  assert.equal(full.id, pendingId);
  assert.equal(full.events.length, 5);
  assert.equal(full.events.every((item) => typeof item.action === 'string' && typeof item.chain === 'string'), true);
  assert.equal(full.events.every((item) => typeof item.fresh === 'boolean'), true);
  assert.match(full.events.find((item) => item.action === 'task_updated').hash, /^[0-9a-f]{64}$/);

  // 参数守卫：--brief=... 与非 pending 子命令用 --brief 一律 WATCH_BAD_ARGS
  for (const args of [
    ['pending', '--brief=true', '--agent', 'neko', '--state-dir', fix.stateDir],
    ['status', '--brief', '--agent', 'neko', '--state-dir', fix.stateDir],
    ['ensure', '--brief', '--agent', 'neko', '--state-dir', fix.stateDir],
    ['pending', '--brief=', '--agent', 'neko', '--state-dir', fix.stateDir],
  ]) {
    const guarded = fix.run('mailbox-watch.mjs', args);
    assert.notEqual(guarded.status, 0, `应拒绝：${args.join(' ')}`);
    assert.ok(guarded.stderr.includes('WATCH_BAD_ARGS'), `stderr 应含 WATCH_BAD_ARGS：${guarded.stderr}`);
  }

  // 空批次（无 pending 的新夹具）：文本 status=empty、JSON {"status":"empty"}
  const emptyFix = sbnCliRepo(t, { prefix: 'atw-sb-empty-' });
  const emptyText = emptyFix.run('mailbox-watch.mjs', ['pending', '--brief', '--agent', 'neko', '--state-dir', emptyFix.stateDir]);
  assert.equal(emptyText.status, 0, emptyText.stderr);
  assert.equal(emptyText.stdout.trim(), 'status=empty');
  const emptyJson = emptyFix.run('mailbox-watch.mjs', ['pending', '--brief', '--json', '--agent', 'neko', '--state-dir', emptyFix.stateDir]);
  assert.equal(emptyJson.status, 0, emptyJson.stderr);
  assert.equal(emptyJson.stdout.trim(), '{"status":"empty"}');
  const emptyDefault = emptyFix.run('mailbox-watch.mjs', ['pending', '--agent', 'neko', '--state-dir', emptyFix.stateDir]);
  assert.equal(emptyDefault.status, 0, emptyDefault.stderr);
  assert.deepEqual(JSON.parse(emptyDefault.stdout), { status: 'empty' });

  // report 模式 --brief：混合事件 next.file 只取报告文件、problem/cancelReason 机读字段完整、manual-pending 无 wait_after
  const sbRMixed = sbWatch.buildPendingBrief({
    id: sbnNf('a'), sequence: 4, mode: 'report', attempts: 2,
    currentAssignments: [{ chain: 'demo', name: 'report-demo-neko@boss.md' }],
    events: [
      { action: 'cancel_requested', kind: 'report', chain: 'zz-cancel', version: 'R0v0', name: 'report-cancel-neko@boss.md', file: '/mb/report/report-cancel-neko@boss.md' },
      { action: 'mailbox_problem', kind: 'report', chain: '<mailbox>', abnormal: true, problem: { code: 'BAD_NAME', detail: 'bad\nname' }, file: '/mb/report' },
      { action: 'report_archived', kind: 'report', chain: 'old', version: 'R0v1', name: 'report-old-neko@boss.md', file: '/mb/report/archive/report-old-neko@boss.md' },
      { action: 'new_report', kind: 'report', chain: 'demo', version: 'R0v0', name: 'report-demo-neko@boss.md', file: '/mb/report/report-demo-neko@boss.md' },
    ],
  }, { mode: 'report', waitExpected: false });
  assert.equal(sbRMixed.retry, true);
  assert.equal(sbRMixed.active, 1);
  assert.deepEqual(sbRMixed.actionable, []);
  assert.equal(sbRMixed.next.file, '/mb/report/report-demo-neko@boss.md');
  assert.equal(Object.prototype.hasOwnProperty.call(sbRMixed.next, 'wait_after'), false);
  const sbRCancelItem = sbRMixed.do.find((item) => item.action === 'cancel_requested');
  assert.equal(Object.prototype.hasOwnProperty.call(sbRCancelItem, 'cancelReason'), true);
  assert.equal(sbRCancelItem.cancelReason, null);
  const sbRProblemItem = sbRMixed.do.find((item) => item.action === 'mailbox_problem');
  assert.equal(sbRProblemItem.abnormal, true);
  assert.deepEqual(sbRProblemItem.problem, { code: 'BAD_NAME', detail: 'bad\nname' });
  assert.equal(sbRMixed.anomaly.length, 1);
  const sbRProblemOnly = sbWatch.buildPendingBrief({
    id: sbnNf('b'), sequence: 5, mode: 'report', currentAssignments: [],
    events: [{ action: 'mailbox_problem', kind: 'report', chain: '<mailbox>', file: '/mb/report' }],
  }, { mode: 'report', waitExpected: true });
  assert.equal(sbRProblemOnly.next.file, '-', 'report 模式不得拿 mailbox_problem 目录顶替 next.file');
  const sbRMixedText = sbWatch.formatPendingBriefText(sbRMixed);
  assert.ok(sbRMixedText.includes('active: 1 actionable: -'), sbRMixedText);
  assert.equal(sbRMixedText.includes('wait_after='), false, sbRMixedText);

  fix.writeReport('report-demo-neko@boss.md', '# demo report\n');
  const sbRBossStateDir = path.join(fix.root, 'state-boss-report');
  const sbRBossDelivery = await sbWatch.scanMailboxOnce({
    mode: 'report', agent: 'boss', mailboxRoot: fix.mailbox, stateDir: sbRBossStateDir, config: fix.config,
    now: 5000, ackRetryMs: 60_000,
  });
  assert.ok(sbRBossDelivery, 'report 首次扫描应产生投递');
  await sbRBossDelivery.confirm({ requireAck: true });
  const sbRBossJsonRun = fix.run('mailbox-watch.mjs', ['pending', '--brief', '--json', '--mode', 'report', '--state-dir', sbRBossStateDir]);
  assert.equal(sbRBossJsonRun.status, 0, sbRBossJsonRun.stderr);
  const sbRBossBrief = JSON.parse(sbRBossJsonRun.stdout);
  assert.equal(sbRBossBrief.mode, 'report', sbRBossJsonRun.stdout);
  assert.deepEqual(sbRBossBrief.actionable, []);
  assert.ok(Array.isArray(sbRBossBrief.do) && sbRBossBrief.do.some((item) => item.action === 'new_report'), JSON.stringify(sbRBossBrief));
  assert.ok(String(sbRBossBrief.next.file).endsWith('report-demo-neko@boss.md'), JSON.stringify(sbRBossBrief.next));
  assert.equal(sbRBossBrief.next.wait_after, sbRBossBrief.sequence, 'coordinator report 默认 session-wait 输出 wait_after');
});

// ---------------------------------------------------------------------------
// 3. ensure.nextAction 三态与源码守卫
// ---------------------------------------------------------------------------
test('阶段 B ensure.nextAction 三态映射、next 原串保持与 ensure 调用点源码守卫', async (t) => {
  const root = sbnTemp(t, 'atw-sb-ensure-');
  const statePath = path.join(root, 'task-neko.json');
  const baseState = (overrides = {}) => ({
    version: 2,
    scope: 'scope-sb',
    notifiedSnapshot: { chains: {}, notices: {} },
    pendingNotification: null,
    sequence: 0,
    notificationHistory: [],
    acknowledgedNotifications: [],
    acknowledgementHistory: [],
    ...overrides,
  });
  const pendingNote = (extra = {}) => ({
    id: sbnNf('b'),
    sequence: 4,
    events: [{ action: 'new_task', chain: 'chain-x' }],
    nextRetryAt: Date.now() + 600_000,
    ...extra,
  });

  // 有 pending 且 pendingSequence 为整数 → rearm_wait + afterSequence=seq
  await sbS.writeDeliveryState(statePath, baseState({ sequence: 7, pendingNotification: pendingNote() }));
  let baseline = await sbS.readDeliveryState(statePath);
  let report = await sbWatch.ensureReport(statePath, baseline);
  assert.equal(report.sequence, 7);
  assert.equal(report.pendingNotificationId, sbnNf('b'));
  assert.equal(report.pendingSequence, 4);
  assert.deepEqual(report.nextAction, { action: 'rearm_wait', afterSequence: 4 });
  assert.equal(report.next, sbWatch.ensureNextHint(7, sbnNf('b'), 4));

  // 有 pending 但 pendingSequence 非整数（缺失/null）→ afterSequence:null
  await sbS.writeDeliveryState(statePath, baseState({
    sequence: 7, pendingNotification: pendingNote({ sequence: null }),
  }));
  baseline = await sbS.readDeliveryState(statePath);
  report = await sbWatch.ensureReport(statePath, baseline);
  assert.equal(report.pendingSequence, null);
  assert.deepEqual(report.nextAction, { action: 'rearm_wait', afterSequence: null });
  assert.equal(report.next, sbWatch.ensureNextHint(7, sbnNf('b'), null));

  // 无 pending（idle，state.sequence=99）→ afterSequence:null，严禁填 99
  await sbS.writeDeliveryState(statePath, baseState({ sequence: 99, pendingNotification: null }));
  baseline = await sbS.readDeliveryState(statePath);
  report = await sbWatch.ensureReport(statePath, baseline);
  assert.equal(report.pendingNotificationId, null);
  assert.equal(report.pendingSequence, null);
  assert.deepEqual(report.nextAction, { action: 'rearm_wait', afterSequence: null });
  assert.notEqual(report.nextAction.afterSequence, 99, '无 pending 时严禁把 state.sequence 最大值填进 afterSequence');
  assert.equal(report.next, sbWatch.ensureNextHint(99, null, null));

  // waitExpected:false（push/manual）→ {action:'passive_poll'} 且无 afterSequence 键
  await sbS.writeDeliveryState(statePath, baseState({ sequence: 7, pendingNotification: pendingNote() }));
  baseline = await sbS.readDeliveryState(statePath);
  report = await sbWatch.ensureReport(statePath, baseline, null, false);
  assert.deepEqual(report.nextAction, { action: 'passive_poll' });
  assert.equal(Object.prototype.hasOwnProperty.call(report.nextAction, 'afterSequence'), false);
  assert.equal(report.next, sbWatch.ensurePassiveHint(7, sbnNf('b'), 4));
  // waitExpected:false 且 idle
  await sbS.writeDeliveryState(statePath, baseState({ sequence: 12, pendingNotification: null }));
  baseline = await sbS.readDeliveryState(statePath);
  report = await sbWatch.ensureReport(statePath, baseline, null, false);
  assert.deepEqual(report.nextAction, { action: 'passive_poll' });
  assert.equal(report.next, sbWatch.ensurePassiveHint(12, null, null));

  // 源码守卫（阶段 B 落地参数表）
  const watchSource = fs.readFileSync(path.join(sbnScriptsDir, 'mailbox-watch.mjs'), 'utf8');
  assert.equal(sbnCount(watchSource, 'next: ensureNextHint(sequence, pendingId, pendingSequence)'), 1);
  assert.equal(sbnCount(watchSource, '...(await ensureReport(statePath, baselineState'), 3);
});

// ---------------------------------------------------------------------------
// 4. status.lastAck
// ---------------------------------------------------------------------------
test('阶段 B status.lastAck：取 acknowledgementHistory 最大 sequence（并列取靠后）、空为 null、状态损坏 fail-closed', (t) => {
  const fix = sbnCliRepo(t, { prefix: 'atw-sb-lastack-' });
  const statePath = path.join(fix.stateDir, 'task-neko.json');
  const stateWith = (acknowledgementHistory, overrides = {}) => ({
    version: 2,
    scope: 'scope-sb-task',
    notifiedSnapshot: { chains: {}, notices: {} },
    pendingNotification: null,
    sequence: 12,
    notificationHistory: [],
    acknowledgedNotifications: [],
    acknowledgementHistory,
    ...overrides,
  });
  const runStatus = () => fix.run('mailbox-watch.mjs', ['status', '--agent', 'neko', '--state-dir', fix.stateDir]);

  // 乱序 + 并列：sequence [3, 9, 5, 9] → 取靠后的第二个 9
  sbnWriteJson(statePath, stateWith([
    { notificationId: sbnNf('1'), sequence: 3 },
    { notificationId: sbnNf('2'), sequence: 9 },
    { notificationId: sbnNf('3'), sequence: 5 },
    { notificationId: sbnNf('4'), sequence: 9 },
  ]));
  let res = runStatus();
  assert.equal(res.status, 0, res.stderr);
  const status = JSON.parse(res.stdout);
  assert.deepEqual(status.lastAck, { notificationId: sbnNf('4'), sequence: 9 }, '并列最大 sequence 必须取数组中靠后项');
  for (const key of ['agent', 'mode', 'machine', 'mailboxRoot', 'stateDir', 'workRoot', 'identityVia', 'running',
    'pid', 'stopRequested', 'sequence', 'activeChains', 'pending', 'wake', 'waitPresences', 'waitLease',
    'handover', 'handoverCorrupt', 'lastAck']) {
    assert.equal(Object.prototype.hasOwnProperty.call(status, key), true, `status 原有键未丢：${key}`);
  }
  assert.equal(status.agent, 'neko');
  assert.equal(status.mode, 'task');
  assert.equal(status.sequence, 12);
  assert.equal(status.pending, null);
  assert.deepEqual(status.wake, { kind: 'session-wait', waitExpected: true });

  // 空数组 → null
  sbnWriteJson(statePath, stateWith([]));
  res = runStatus();
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).lastAck, null);
  assert.equal(JSON.parse(res.stdout).sequence, 12);

  // 缺省 acknowledgementHistory → null
  const legacy = stateWith(undefined);
  delete legacy.acknowledgementHistory;
  sbnWriteJson(statePath, legacy);
  res = runStatus();
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).lastAck, null);

  // 非法项（sequence 非整数/负数）在 validateState 即被拒绝，status 走 WATCH_STATE_CORRUPT fail-closed；
  // 「全非法 → null」的纯函数回退分支在 CLI 路径上不可达，因读取即拒。
  sbnWriteJson(statePath, stateWith([
    { notificationId: sbnNf('5'), sequence: '9' },
    { notificationId: sbnNf('6'), sequence: -1 },
  ]));
  res = runStatus();
  assert.notEqual(res.status, 0, '非法 acknowledgementHistory 必须 fail-closed');
  assert.ok(res.stderr.includes('WATCH_STATE_CORRUPT'), res.stderr);
});

// ---------------------------------------------------------------------------
// 5. excerpt 1000 边界与 truncated
// ---------------------------------------------------------------------------
test('阶段 B notice excerpt 1000 边界：999/1000 不截断、1001 截为 1000 且 hash 仍对全文', async (t) => {
  const fx = sbnLibFixture(t, { prefix: 'atw-sb-excerpt-' });
  const bodies = {
    e999: 'a'.repeat(999),
    e1000: 'b'.repeat(1000),
    e1001: 'c'.repeat(1001),
  };
  for (const [base, body] of Object.entries(bodies)) {
    fx.writeTask(`task-${base}-boss@neko.md`, `# ${base}\n`);
    fx.writeTask(`task-${base}-boss@neko-notice.md`, body);
  }
  const delivery = await fx.scan();
  assert.ok(delivery);
  const noticeEvents = delivery.event.events.filter((item) => item.kind === 'notice');
  assert.equal(noticeEvents.length, 3);
  const byName = new Map(noticeEvents.map((item) => [item.name, item]));
  for (const [base, body] of Object.entries(bodies)) {
    const event = byName.get(`task-${base}-boss@neko-notice.md`);
    assert.ok(event, `缺少 notice 事件：${base}`);
    assert.equal(event.action, 'notice_added');
    assert.equal(event.hash, createHash('sha256').update(body).digest('hex'), 'hash 仍对全文 sha256');
    if (body.length <= 1000) {
      assert.equal(event.truncated, false);
      assert.equal(event.excerpt.length, body.length);
      assert.equal(event.excerpt, body);
    } else {
      assert.equal(event.truncated, true);
      assert.equal(event.excerpt.length, 1000);
      assert.equal(event.excerpt, body.slice(0, 1000));
    }
  }
  await delivery.confirm({ requireAck: true });
  const state = await sbS.readDeliveryState(path.join(fx.stateDir, 'task-neko.json'));
  const storedByChain = new Map(
    state.pendingNotification.events.filter((item) => item.kind === 'notice').map((item) => [item.chain, item]),
  );
  assert.equal(storedByChain.get('e999').excerpt.length, 999);
  assert.equal(storedByChain.get('e999').truncated, false);
  assert.equal(storedByChain.get('e1000').excerpt.length, 1000);
  assert.equal(storedByChain.get('e1000').truncated, false);
  assert.equal(storedByChain.get('e1001').excerpt.length, 1000);
  assert.equal(storedByChain.get('e1001').truncated, true);
});

// ---------------------------------------------------------------------------
// 6. push 指针精简与 runWakeHook argv
// ---------------------------------------------------------------------------
function sbnWakeFixture(t, { wake = { kind: 'codex-queue', threadId: sbnThread } } = {}) {
  const root = sbnTemp(t, 'atw-sb-wake-');
  const mailboxRoot = path.join(root, 'mailbox');
  sbnMakeDirs(mailboxRoot);
  const watchStateDir = path.join(root, 'state');
  fs.mkdirSync(watchStateDir, { recursive: true });
  const mainRoot = path.join(root, 'repo');
  fs.mkdirSync(mainRoot, { recursive: true });
  const workRoot = path.join(root, 'work');
  fs.mkdirSync(workRoot, { recursive: true });
  const codexHome = path.join(root, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const config = {
    agents: [
      { id: 'boss', role: 'coordinator' },
      { id: 'codex', role: 'executor', wake },
    ],
  };
  const fakeBinary = path.join(root, 'fake-codex.exe');
  fs.writeFileSync(fakeBinary, Buffer.concat([Buffer.from('MZ'), Buffer.from([0x90, 0x00, 0x66, 0x61, 0x6b, 0x65])]));
  fs.writeFileSync(
    path.join(codexHome, 'session_index.jsonl'),
    `${JSON.stringify({ id: wake.threadId })}\n`,
    'utf8',
  );
  const env = { CODEX_HOME: codexHome, PATH: '', ProgramFiles: path.join(root, 'pf-empty'), LOCALAPPDATA: '' };
  const scan = (options = {}) => sbWatch.scanMailboxOnce({
    mode: 'task', agent: 'codex', mailboxRoot, stateDir: watchStateDir, config, ...options,
  });
  const hookOptions = (overrides = {}) => ({
    config,
    agent: 'codex',
    mode: 'task',
    mainRoot,
    workRoot,
    watchStateDir,
    stopFilePath: path.join(watchStateDir, 'task-codex.stop'),
    stateFilePath: path.join(watchStateDir, 'task-codex.json'),
    watchScriptAbsPosix: sbWake.toPosixPath(path.join(sbnScriptsDir, 'mailbox-watch.mjs')),
    env,
    homeDir: root,
    platform: process.platform,
    arch: process.arch,
    runner: async () => ({ rc: 0, timedOut: false, durationMs: 5 }),
    threadId: wake.threadId,
    binaryPath: fakeBinary,
    ...overrides,
  });
  return { root, mailboxRoot, watchStateDir, mainRoot, workRoot, codexHome, config, fakeBinary, env, scan, hookOptions };
}

test('阶段 B push 指针最小化：3 行文本、完整 id/seq、入口 pending 与透传，runWakeHook argv 携带本批 id/序号', async (t) => {
  const id = sbnNf('c');
  const direct = sbWake.buildPointerText({
    agentId: 'neko',
    watchScriptAbsPosix: 'D:\\repo\\scripts\\mailbox-watch.mjs',
    watchStateDirPosix: 'D:\\tmp\\state',
    workRootPosix: 'D:\\tmp\\work',
    passthroughText: '--config "D:/tmp/cfg.json" --mailbox-root "D:/tmp/mb"',
    targetFiles: ['task-keep-boss@neko.md'],
    directory: 'D:/tmp/mb/task',
    notificationId: id,
    totalTargetCount: 1,
    sequence: 7,
  });
  const lines = direct.split('\n');
  assert.equal(lines.length, 3, '指针固定 3 行');
  assert.equal(lines[0], `[agentTeamWork 新任务推送] id=${id} seq=7`);
  assert.ok(lines[0].startsWith('[agentTeamWork 新任务推送]'));
  assert.ok(lines[1].includes('node "D:/repo/scripts/mailbox-watch.mjs" pending --mode task --agent neko'));
  assert.ok(lines[1].includes('--state-dir "D:/tmp/state"'));
  assert.ok(lines[1].includes('--work-root "D:/tmp/work"'));
  assert.ok(lines[1].includes('--config "D:/tmp/cfg.json"'), '指针必须透传 --config');
  assert.ok(lines[1].includes('--mailbox-root "D:/tmp/mb"'), '指针必须透传 --mailbox-root');
  assert.ok(lines[2].length > 0 && lines[2].includes('pending'));
  for (const forbidden of ['task-keep-boss@neko.md', 'WATCH_WAIT_NOT_EXPECTED', '等 2 秒', '2 秒', 'lib/wake.mjs', 'supersededBy']) {
    assert.equal(direct.includes(forbidden), false, `指针不得再含已迁移/移除内容：${forbidden}`);
  }
  const noSeq = sbWake.buildPointerText({
    agentId: 'neko',
    watchScriptAbsPosix: '/repo/scripts/mailbox-watch.mjs',
    watchStateDirPosix: '/tmp/state',
    workRootPosix: '/tmp/work',
    notificationId: id,
  });
  assert.equal(noSeq.split('\n')[0], `[agentTeamWork 新任务推送] id=${id} seq=-`);

  // 真实 scan + confirm + runWakeHook（fake runner，不执行真实 codex）
  const fx = sbnWakeFixture(t);
  const taskFile = sbnWriteFile(path.join(fx.mailboxRoot, 'task', 'task-beta-boss@codex.md'), '# beta\n');
  const t0 = Date.now();
  const delivery = await fx.scan({ now: t0 });
  assert.ok(delivery, '首次扫描应产生投递');
  const event = delivery.event;
  await delivery.confirm({ requireAck: true });
  const calls = [];
  const runner = async (binary, argv, options) => {
    calls.push({ binary, argv, options });
    return { rc: 0, timedOut: false, durationMs: 9 };
  };
  const result = await sbWake.runWakeHook(fx.hookOptions({ event, now: t0, runner }));
  assert.equal(result.result, 'pushed');
  assert.equal(result.action, 'spawn');
  assert.equal(calls.length, 1);
  const argv = calls[0].argv;
  assert.deepEqual(argv.slice(0, 4), ['queue', '--thread', sbnThread, '--message']);
  assert.equal(argv.length, 5, '未配 extraArgs 时 argv 长度保持 5');
  const pointer = argv[4];
  const pointerLines = pointer.split('\n');
  assert.equal(pointerLines.length, 3);
  const pendingState = sbS.readPendingStateSync(path.join(fx.watchStateDir, 'task-codex.json')).pendingNotification;
  assert.equal(pendingState.id, event.notificationId);
  assert.equal(typeof pendingState.sequence, 'number');
  assert.equal(event.sequence, pendingState.sequence, '事件批次序号与 state 中 pending 的 sequence 同源');
  assert.equal(pointerLines[0], `[agentTeamWork 新任务推送] id=${event.notificationId} seq=${pendingState.sequence}`);
  assert.ok(pointer.includes(' pending --mode task --agent codex '));
  assert.ok(pointer.includes('--state-dir'));
  assert.ok(pointer.includes('--work-root'));
  assert.ok(pointer.includes('mailbox-watch.mjs'));
  assert.equal(pointer.includes('lib/wake.mjs'), false);
  assert.equal(pointer.includes(taskFile), false, '指针不再列任务书路径列表');
  assert.equal(pointer.includes('task-beta-boss@codex.md'), false);
  assert.equal(pointer.includes('WATCH_WAIT_NOT_EXPECTED'), false);
  assert.equal(pointer.includes('等 2 秒'), false);

  const fallbackPointer = sbWake.buildPointerText({
    agentId: 'codex', watchScriptAbsPosix: '/r/scripts/mailbox-watch.mjs',
    watchStateDirPosix: '/r/state', workRootPosix: '/r',
  });
  assert.ok(fallbackPointer.startsWith('[agentTeamWork 新任务推送] id=- seq=-\n'), fallbackPointer);
});

// ---------------------------------------------------------------------------
// 7. 紧凑默认文本行为
// ---------------------------------------------------------------------------
test('阶段 B 紧凑默认文本：chain-status 折叠/--active/--json、doctor 默认==--compact、formatMailboxEvent 紧凑格式', (t) => {
  const fix = sbnCliRepo(t, { prefix: 'atw-sb-compact-' });
  fix.writeTask('task-live1-boss@neko.md', '# live1\n');
  fix.writeTask('task-live2-boss@neko.md', '# live2\n');
  for (const name of ['old1', 'old2', 'old3']) {
    fix.writeArchiveTask(`task-${name}-boss@neko.md`, `# ${name}\n`);
    fix.writeArchiveReport(`report-${name}-neko@boss.md`, `# ${name} report\n`);
  }
  // 纯归档历史不一致（无对应任务书的归档报告）→ CHAIN_ARCHIVE_INCONSISTENT
  fix.writeArchiveReport('report-orph1-neko@boss.md', '# orphan report\n');
  // 归档区无法解析文件 → CHAIN_ARCHIVE_UNPARSED_FILE
  fix.writeArchiveReport('report-garbage.md', '# garbage\n');

  const csDefault = fix.run('chain-status.mjs', ['--config', fix.configPath, '--mailbox-root', fix.mailbox]);
  assert.equal(csDefault.status, 0, csDefault.stderr);
  const csText = csDefault.stdout;
  assert.ok(csText.includes('live1（R0v0）'));
  assert.ok(csText.includes('live2（R0v0）'));
  assert.ok(csText.includes('（纯归档链 4 条已折叠；全量列表用 --json）'), csText);
  assert.ok(csText.includes('~ CHAIN_ARCHIVE_SUMMARY: 共 2 条归档审计提示（明细用 --json 查看全量）'), csText);
  assert.equal(csText.includes('CHAIN_ARCHIVE_INCONSISTENT'), false, '默认文本不得逐条打印归档审计明细');
  assert.equal(csText.includes('CHAIN_ARCHIVE_UNPARSED_FILE'), false);
  for (const pure of ['old1', 'old2', 'old3', 'orph1']) {
    assert.equal(csText.includes(`${pure}（`), false, `默认文本应折叠纯归档链：${pure}`);
  }

  const csJsonRes = fix.run('chain-status.mjs', ['--json', '--config', fix.configPath, '--mailbox-root', fix.mailbox]);
  const csJson = JSON.parse(csJsonRes.stdout);
  const scope = csJson.scopes[0];
  assert.deepEqual(scope.chains.map((chain) => chain.base), ['live1', 'live2', 'old1', 'old2', 'old3', 'orph1']);
  assert.deepEqual(
    scope.archiveWarnings.map((warning) => warning.code).sort(),
    ['CHAIN_ARCHIVE_INCONSISTENT', 'CHAIN_ARCHIVE_UNPARSED_FILE'],
    '--json 默认仍全量输出 archiveWarnings 数组',
  );

  const csActive = fix.run('chain-status.mjs', ['--active', '--config', fix.configPath, '--mailbox-root', fix.mailbox]);
  assert.equal(csActive.status, 0, csActive.stderr);
  const activeText = csActive.stdout;
  assert.ok(activeText.includes('live1（R0v0）'));
  assert.ok(activeText.includes('~ CHAIN_ARCHIVE_INCONSISTENT:'), '--active 保留逐条归档审计明细');
  assert.ok(activeText.includes('~ CHAIN_ARCHIVE_UNPARSED_FILE:'));
  assert.equal(activeText.includes('已折叠'), false);
  assert.equal(activeText.includes('CHAIN_ARCHIVE_SUMMARY'), false);
  assert.equal(activeText.includes('old1（'), false);

  const csChain = fix.run('chain-status.mjs', ['--chain', 'orph1', '--config', fix.configPath, '--mailbox-root', fix.mailbox]);
  assert.equal(csChain.status, 0, csChain.stderr);
  assert.ok(csChain.stdout.includes('orph1（无任务书）'), '显式 --chain 选中的纯归档链在文本仍打印');
  assert.equal(csChain.stdout.includes('已折叠'), false);

  const docDefault = fix.run('doctor.mjs', ['--dir', fix.root], { cwd: fix.root, timeout: 180_000 });
  const docCompact = fix.run('doctor.mjs', ['--dir', fix.root, '--compact'], { cwd: fix.root, timeout: 180_000 });
  assert.ok(docDefault.stdout.length > 0);
  assert.equal(docDefault.stdout, docCompact.stdout, 'doctor 默认文本与 --compact 必须逐字节一致');
  const docText = docDefault.stdout;
  assert.ok(
    docText.includes('auditNotes: 2 条（仅审计，不计入默认退出码；明细请去掉 --compact 或用 --json 查看全量）'),
    docText,
  );
  assert.equal(docText.includes('auditNotes（仅审计，不计入默认退出码）'), false, '默认文本不再展开 auditNotes 明细');
  assert.equal(docText.includes('  info CHAIN_ARCHIVE_INCONSISTENT'), false);
  assert.ok(docText.includes('  live1: 待实施 → neko'));
  assert.equal(docText.includes('old1:'), false, 'doctor 默认文本折叠纯归档链');
  assert.equal(docText.includes('orph1:'), false);

  const docJsonRes = fix.run('doctor.mjs', ['--dir', fix.root, '--json'], { cwd: fix.root, timeout: 180_000 });
  const docJson = JSON.parse(docJsonRes.stdout);
  const docChains = docJson.chain.scopes.flatMap((item) => item.chains);
  assert.deepEqual(docChains.map((chain) => chain.base).sort(), ['live1', 'live2', 'old1', 'old2', 'old3', 'orph1']);
  assert.equal(docChains.find((chain) => chain.base === 'live1').hasActive, true);
  for (const pure of ['old1', 'old2', 'old3', 'orph1']) {
    assert.equal(docChains.find((chain) => chain.base === pure).hasActive, false);
  }
  assert.deepEqual(
    docJson.auditNotes.map((note) => note.code).sort(),
    ['CHAIN_ARCHIVE_INCONSISTENT', 'CHAIN_ARCHIVE_UNPARSED_FILE'],
    'doctor --json 默认仍含全量 auditNotes',
  );

  // formatMailboxEvent 紧凑格式（S2 汇报真实格式）
  const notificationId = sbnNf('d');
  const mailboxEvent = {
    notificationId,
    sequence: 4,
    mode: 'task',
    agent: 'neko',
    isRetry: false,
    total: 3,
    fresh: [],
    events: [
      {
        action: 'task_updated', kind: 'task', chain: 'chain-b', version: 'R1v0', name: 'task-b-boss@neko.md',
        taskname: 'task-b-boss@neko.md', file: '/mb/task/task-b-boss@neko.md', hash: 'b'.repeat(64),
      },
      {
        action: 'new_task', kind: 'task', chain: 'chain-a', version: 'R0v0', name: 'task-a-boss@neko.md',
        taskname: 'task-a-boss@neko.md', file: '/mb/task/task-a-boss@neko.md', hash: 'a'.repeat(64),
      },
      {
        action: 'cancel_requested', kind: 'task', chain: 'chain-c', version: 'R0v0-cancel', lifecycle: 'cancel_requested',
        name: 'task-c-cancel-boss@neko.md', taskname: 'task-c-boss@neko.md',
        file: '/mb/task/task-c-cancel-boss@neko.md', hash: 'c'.repeat(64),
      },
      {
        action: 'mailbox_problem', kind: 'task', chain: '<mailbox>', name: 'mailbox', taskname: 'mailbox',
        file: '/mb/task', abnormal: true, problem: { code: 'WATCH_NAME_INVALID', detail: 'bad' },
      },
      {
        action: 'notice_added', kind: 'notice', chain: 'chain-d', version: 'R0v0',
        name: 'task-d-boss@neko-notice.md', taskname: 'task-d-boss@neko-notice.md',
        file: '/mb/task/task-d-boss@neko-notice.md', hash: 'e'.repeat(64),
        sequence: 2, expired: false, excerpt: 'hello', truncated: true,
      },
    ],
    currentAssignments: [
      { chain: 'chain-a', version: 'R0v0', baseline: null, state: 'active', file: '/mb/task/task-a-boss@neko.md' },
      { chain: 'chain-b', version: 'R1v0', baseline: null, state: 'active', file: '/mb/task/task-b-boss@neko.md' },
    ],
    actionableTasks: ['task-a-boss@neko.md'],
    problems: [{ code: 'WATCH_NAME_INVALID', detail: 'bad' }],
    actionHint: '按顺序施工',
    ackRequired: true,
  };
  const eventText = sbWatch.formatMailboxEvent(mailboxEvent);
  const eventLines = eventText.split('\n');
  assert.equal(
    eventLines[0],
    `notification=${notificationId} sequence=4 agent=neko mode=task retry=false`,
  );
  assert.ok(eventLines[1].includes('active_count=2'), eventLines[1]);
  assert.ok(eventLines[1].includes('actionable_tasks=task-a-boss@neko.md'));
  assert.ok(eventText.includes('warning=WATCH_NAME_INVALID:bad'));
  assert.ok(eventText.includes('task_file=/mb/task/task-b-boss@neko.md taskname=task-b-boss@neko.md'));
  assert.ok(eventText.includes('notice_file=/mb/task/task-d-boss@neko-notice.md taskname=task-d-boss@neko-notice.md'));
  assert.ok(eventText.includes('notice_excerpt="hello" truncated=true'));
  assert.ok(eventText.includes('notice_sequence=2 expired=false'));
  assert.ok(eventText.includes('action_hint=按顺序施工'));
  assert.equal(eventLines[eventLines.length - 1], `next: ack=${notificationId} wait_after=4`);
  // 排序：异常 → 取消 → 更新/返工 → 新增/追加 → 其余（notice）
  const at = (needle) => eventText.indexOf(needle);
  assert.ok(at('warning=WATCH_NAME_INVALID:bad') < at('action=mailbox_problem'));
  assert.ok(at('action=mailbox_problem') < at('action=cancel_requested'), '异常事件排在取消前');
  assert.ok(at('action=cancel_requested') < at('action=task_updated'), '取消排在更新前');
  assert.ok(at('action=task_updated') < at('action=new_task'), '更新排在新增前');
  assert.ok(at('action=new_task') < at('action=notice_added'));
  // 不打印 hash / notice_hash / 逐行 current=
  assert.equal(/[0-9a-f]{64}/.test(eventText), false, '紧凑文本不得打印 64 位 hash');
  assert.equal(eventText.includes('notice_hash'), false);
  assert.equal(eventText.includes('hash='), false);
  assert.equal(eventText.includes('current='), false, '不再逐行打印 current=');
  // ackRequired:false → next: ack=none
  const noAckText = sbWatch.formatMailboxEvent({ ...mailboxEvent, ackRequired: false });
  assert.equal(
    noAckText.split('\n').at(-1),
    'next: ack=none wait_after=4',
    'ackRequired:false 时 next 行为 ack=none',
  );
});

// ---------------------------------------------------------------------------
// 8. 协议与文档同步断言
// ---------------------------------------------------------------------------
test('阶段 B 协议迁移、init 分层受管段与 CHANGELOG 同步断言', () => {
  const protocol = fs.readFileSync(path.join(sbnRepoRoot, 'docs', 'protocol.md'), 'utf8');
  for (const snippet of [
    'pending --brief',
    '{"status":"empty"}',
    'status=empty',
    '等 2 秒重试一次',
    '或 `pending --brief` 返回 `status=empty`',
    'supersededBy',
    'already_acknowledged',
    '前序未交报告不要并发多链',
    'WATCH_WAIT_NOT_EXPECTED',
    '不挂',
    'nextAction',
    'lastAck',
    'rearm_wait',
    'passive_poll',
  ]) {
    assert.ok(protocol.includes(snippet), `protocol.md 缺少阶段 B 迁移/新增规则：${snippet}`);
  }
  assert.equal(protocol.includes('chain-status' + ' --audit'), false, 'protocol 不得拼出 chain-status --audit 连续字样');
  assert.ok(protocol.includes('`chain-status` 不接受 `--audit` 参数'));

  const roadmap = { designDir: 'docs/design', file: 'docs/design/roadmap.md', milestonesDir: 'docs/design/ms' };
  const longId = `mac-${'1'.repeat(32)}`;
  const longHost = `Mac-${'1'.repeat(32)}.local`;
  for (const [machineId, host] of [[null, 'host-a'], ['m-alpha-xyz', 'host-a'], [longId, longHost]]) {
    const section = sbInit.agentsSection(
      { coordinator: 'boss', host },
      'scripts/agentTeamWork',
      machineId ? `agentTeamWork/${machineId}` : 'agentTeamWork',
      machineId,
      roadmap,
      { hasPush: true, hasManual: true },
    );
    const start = section.indexOf('<!-- agentTeamWork:START -->');
    const end = section.indexOf('<!-- agentTeamWork:END -->', start);
    assert.ok(start >= 0 && end > start, 'AGENTS 受管段标记不完整');
    const managed = section.slice(start, end + '<!-- agentTeamWork:END -->'.length);
    const bytes = Buffer.byteLength(managed, 'utf8');
    const lines = managed.split(/\r?\n/).length;
    assert.ok(bytes <= 4500, `分层最坏组合受管段应 ≤4500B：实测 ${bytes}B`);
    assert.ok(lines <= 38, `分层最坏组合受管段应 ≤38 行：实测 ${lines} 行`);
    for (const heading of ['### 角色与信箱', '### 监控布防', '### 任务与交付', '### 工作树、路线与门禁']) {
      assert.ok(managed.includes(heading), `AGENTS 缺少清晰分节：${heading}`);
    }
    const pushLine = managed.split(/\r?\n/).find((line) => line.includes('[agentTeamWork 新任务推送]'));
    assert.ok(pushLine, '分层受管段缺少 push 句');
    for (const fragment of [
      '[agentTeamWork 新任务推送]',
      '`pending --brief`(或 pending)',
      '读任务书',
      '存计划',
      '`ack --notification <完整id>`',
      '施工',
      '原子报告',
      '结束回合',
      'WATCH_WAIT_NOT_EXPECTED',
    ]) {
      assert.ok(pushLine.includes(fragment), `push 句缺少片段：${fragment}`);
    }
    const pos = (needle) => pushLine.indexOf(needle);
    assert.ok(pos('push 收') < pos('`pending --brief`(或 pending)'), 'push 句顺序：收推送 → pending --brief');
    assert.ok(pos('`pending --brief`(或 pending)') < pos('读任务书'), 'push 句顺序：pending → 读任务书');
    assert.ok(pos('读任务书') < pos('存计划'), 'push 句顺序：读任务书 → 存计划');
    assert.ok(pos('存计划') < pos('`ack --notification <完整id>`'), 'push 句顺序：存计划 → ack');
    assert.ok(pos('`ack --notification <完整id>`') < pos('施工'), 'push 句顺序：ack → 施工');
    assert.ok(pos('施工') < pos('原子报告'), 'push 句顺序：施工 → 原子报告');
    assert.ok(pos('原子报告') < pos('结束回合'), 'push 句顺序：原子报告 → 结束回合');
  }

  const changelog = fs.readFileSync(path.join(sbnRepoRoot, 'CHANGELOG.md'), 'utf8');
  assert.equal(changelog.includes('尚未在本版实现'), false, 'CHANGELOG 不得残留「尚未在本版实现」字样');
  assert.ok(changelog.includes('## [0.7.0]'));
});

// ---------------------------------------------------------------------------
// 9. §6.2 字符预算与 deriveChain 与纯归档链 N 解耦
// ---------------------------------------------------------------------------
test('阶段 B §6.2 验收：deriveChain 与纯归档链 N 解耦、指针+pending --brief ≤2500、主脑紧凑巡检 ≤3000', async (t) => {
  const fix = sbnCliRepo(t, { prefix: 'atw-sb-budget-' });
  // 安装副本布局（模拟已安装框架的仓内副本），使 doctor 默认文本成为真实主脑紧凑巡检视图
  const installed = path.join(fix.root, 'scripts', 'agentTeamWork');
  fs.mkdirSync(installed, { recursive: true });
  for (const rel of ['scripts', 'assets', 'templates', 'cockpit.cmd', 'cockpit.sh']) {
    fs.cpSync(path.join(sbnRepoRoot, rel), path.join(installed, rel), {
      recursive: true,
      filter: (src) => !src.includes(`${path.sep}test`) && !src.includes(`${path.sep}.run`),
    });
  }
  sbnWriteFile(path.join(installed, '.agentTeamWork-version'), `${sbInit.FRAMEWORK_VERSION}\n`);

  for (let i = 0; i < 20; i += 1) {
    const base = `act${String(i).padStart(3, '0')}`;
    fix.writeTask(`task-${base}-boss@neko.md`, `# ${base}\n`);
  }
  const addArchive = (from, count) => {
    for (let i = from; i < from + count; i += 1) {
      const base = `hist${String(i).padStart(3, '0')}`;
      fix.writeArchiveTask(`task-${base}-boss@neko.md`, `# hist ${base}\n`);
      fix.writeArchiveReport(`report-${base}-neko@boss.md`, `# hist report ${base}\n`);
    }
  };
  addArchive(0, 500);
  // 若干历史纯归档 notice（挂在 hist000 归档任务上）
  fix.writeArchiveTask('task-hist000-boss@neko-notice.md', '# notice 1\n');
  fix.writeArchiveTask('task-hist000-boss@neko-notice2.md', '# notice 2\n');
  fix.writeArchiveTask('task-hist000-boss@neko-notice3.md', '# notice 3\n');

  // 默认全量 vs deriveOnly：deriveChain 只发生在含活跃条目的链上
  const full500 = sbChain.collectChains(fix.mailbox, fix.config, null);
  assert.equal(full500.chains.length, 520, '默认 collectChains 含全部链（20 活跃 + 500 纯归档）');
  assert.equal(full500.archiveWarnings.length, 0);
  const active500 = sbChain.collectChains(fix.mailbox, fix.config, null, { deriveOnly: 'active-entries' });
  assert.equal(active500.chains.length, 20, 'deriveOnly 只推导含活跃条目的链');
  assert.equal(active500.chains.every((chain) => chain.entries.some((entry) => entry.area === 'active')), true);

  // 再加 1 条纯归档链：默认 +1，deriveOnly 不变
  addArchive(500, 1);
  const full501 = sbChain.collectChains(fix.mailbox, fix.config, null);
  assert.equal(full501.chains.length, 521);
  const active501 = sbChain.collectChains(fix.mailbox, fix.config, null, { deriveOnly: 'active-entries' });
  assert.equal(active501.chains.length, 20, '纯归档链 +1 后 deriveOnly 推导链数不变');

  // N 从 500 加到 1000 纯归档链：总链数随 N 线性增长，deriveOnly 推导链数恒为活跃链数
  addArchive(501, 499);
  const full1000 = sbChain.collectChains(fix.mailbox, fix.config, null);
  assert.equal(full1000.chains.length, 1020, 'N=1000 纯归档链时默认全量 1020 条');
  const active1000 = sbChain.collectChains(fix.mailbox, fix.config, null, { deriveOnly: 'active-entries' });
  assert.equal(active1000.chains.length, 20, 'N 从 500 加到 1000 时 deriveOnly 推导链数不变（与纯归档 N 解耦）');
  assert.equal(active1000.chains.length, active500.chains.length);

  // 真实 pending：先投递 20 条并 ack 消费，再投 2 条新链得到稳态「若干事件」pending
  const scan = (now) => sbWatch.scanMailboxOnce({
    mode: 'task', agent: 'neko', mailboxRoot: fix.mailbox, stateDir: fix.stateDir, config: fix.config,
    now, ackRetryMs: 60_000,
  });
  const d1 = await scan(1000);
  assert.ok(d1);
  assert.equal(d1.event.events.length, 20);
  await d1.confirm({ requireAck: true });
  const ack = fix.run('mailbox-watch.mjs', ['ack', '--notification', d1.event.notificationId, '--agent', 'neko', '--state-dir', fix.stateDir]);
  assert.equal(ack.status, 0, ack.stderr);
  await scan(2000);
  fix.writeTask('task-newa-boss@neko.md', '# new a\n');
  fix.writeTask('task-newb-boss@neko.md', '# new b\n');
  const d2 = await scan(3000);
  assert.ok(d2);
  assert.equal(d2.event.events.length, 2);
  await d2.confirm({ requireAck: true });

  const briefRes = fix.run('mailbox-watch.mjs', ['pending', '--brief', '--agent', 'neko', '--state-dir', fix.stateDir]);
  assert.equal(briefRes.status, 0, briefRes.stderr);
  const briefText = briefRes.stdout.trimEnd();
  assert.ok(briefText.includes(`ack=${d2.event.notificationId}`));
  assert.equal(briefText.includes('status=empty'), false);
  const statePath = path.join(fix.stateDir, 'task-neko.json');
  const state = await sbS.readDeliveryState(statePath);
  const pointer = sbWake.buildPointerText({
    agentId: 'neko',
    watchScriptAbsPosix: sbWake.toPosixPath(path.join(sbnScriptsDir, 'mailbox-watch.mjs')),
    watchStateDirPosix: sbWake.toPosixPath(fix.stateDir),
    workRootPosix: sbWake.toPosixPath(fix.root),
    notificationId: state.pendingNotification.id,
    sequence: state.pendingNotification.sequence,
  });
  const briefChars = briefText.length;
  const pointerChars = pointer.length;
  console.log(`[sbn-budget] 指针=${pointerChars} + pending --brief=${briefChars} = ${pointerChars + briefChars} 字符（阈值 ≤2500）`);
  assert.ok(
    pointerChars + briefChars <= 2500,
    `执行者单轮框架文本输入（紧凑指针 + pending --brief 文本）应 ≤2500 字符：实测 ${pointerChars + briefChars}`,
  );

  // 主脑紧凑巡检文本：chain-status 默认文本
  const csDefault = fix.run('chain-status.mjs', ['--config', fix.configPath, '--mailbox-root', fix.mailbox]);
  assert.equal(csDefault.status, 0, csDefault.stderr);
  const csText = csDefault.stdout.trimEnd();
  assert.ok(csText.includes('（纯归档链 1000 条已折叠；全量列表用 --json）'), csText.slice(-800));
  const csChars = csText.length;
  console.log(`[sbn-budget] chain-status 默认文本=${csChars} 字符（阈值 ≤3000）`);
  assert.ok(csChars <= 3000, `chain-status 默认紧凑巡检文本应 ≤3000 字符：实测 ${csChars}`);

  // 主脑紧凑巡检文本：doctor 默认文本（安装副本布局；20 活跃链 + 1000 纯归档链）
  const docDefault = fix.run('doctor.mjs', ['--dir', fix.root], { cwd: fix.root, timeout: 240_000 });
  const docCompact = fix.run('doctor.mjs', ['--dir', fix.root, '--compact'], { cwd: fix.root, timeout: 240_000 });
  assert.ok(docDefault.stdout.length > 0, docDefault.stderr);
  assert.equal(docDefault.stdout, docCompact.stdout, 'doctor 默认文本与 --compact 逐字节一致');
  const docChars = docDefault.stdout.trimEnd().length;
  console.log(`[sbn-budget] doctor 默认文本=${docChars} 字符（设计目标 ≤3000）`);
  assert.ok(docChars <= 3000, `doctor 默认紧凑巡检文本应 ≤3000 字符：实测 ${docChars}`);
});
