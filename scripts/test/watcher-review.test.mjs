import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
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
  assert.match(output, /notice_hash=[a-f0-9]{64}/);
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
