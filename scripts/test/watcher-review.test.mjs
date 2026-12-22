import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { formatMailboxEvent, scanMailboxOnce } from '../mailbox-watch.mjs';
import { readDeliveryState, writeAcknowledgement } from '../lib/mailbox-snapshot.mjs';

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
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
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
    timeout: 15_000,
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

test('CLI ack 拒绝错误 ID 和重复确认', async (t) => {
  const { root, run } = cliFixture(t);
  fs.writeFileSync(path.join(root, 'agentTeamWork', 'task', 'task-demo-boss@neko.md'), '#');
  const first = run(['run', '--json', '--no-auto-rearm']);
  const event = JSON.parse(first.stdout);
  const wrong = run(['ack', '--notification', 'nf-00000000000000000000']);
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /WATCH_ACK_MISMATCH/);
  assert.equal(run(['ack', '--notification', event.notificationId]).status, 0);
  await scanMailboxOnce({
    mode: 'task', agent: 'neko', mailboxRoot: path.join(root, 'agentTeamWork'),
    stateDir: path.join(root, 'scripts', '.run', 'mailbox-watch'), config,
  });
  const repeated = run(['ack', '--notification', event.notificationId]);
  assert.notEqual(repeated.status, 0);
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
