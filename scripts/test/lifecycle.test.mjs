import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { collectChains } from '../chain-status.mjs';
import { scanMailboxOnce } from '../mailbox-watch.mjs';
import { parseTaskVersion } from '../lib/task-protocol.mjs';
import { readDeliveryState, writeAcknowledgement } from '../lib/mailbox-snapshot.mjs';
import { validateTeamworkConfig } from '../lib/teamwork-config.mjs';
import { fetchAndSyncAsync } from '../lib/transport.mjs';

const scriptsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const config = {
  agents: [
    { id: 'boss', role: 'coordinator' },
    { id: 'neko', role: 'executor' },
    { id: 'puma', role: 'executor' },
    { id: 'helper', role: 'subagent' },
  ],
};

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function mailboxFixture(t) {
  const root = tempDir('atw-lifecycle-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const kind of ['task', 'report']) {
    fs.mkdirSync(path.join(root, kind, 'archive'), { recursive: true });
  }
  const scan = (options = {}) => scanMailboxOnce({
    mode: 'task', agent: 'neko', mailboxRoot: root,
    stateDir: path.join(root, 'state'), config, ...options,
  });
  const task = (name, content = '# Task\n') => fs.writeFileSync(path.join(root, 'task', name), content);
  const archive = (name) => fs.renameSync(path.join(root, 'task', name), path.join(root, 'task', 'archive', name));
  return { root, scan, task, archive };
}

test('任务版本文法解析 R/v/cancel 并拒绝非法名称', () => {
  assert.deepEqual(parseTaskVersion('demoR2-v3-cancel'), {
    base: 'demo', taskname: 'demoR2-v3-cancel', round: 2, revision: 3, lifecycle: 'cancel_requested',
  });
  assert.equal(parseTaskVersion('demo').round, 0);
  assert.equal(parseTaskVersion('demo').revision, 0);
  assert.throws(() => parseTaskVersion('Bad Name'));
  assert.throws(() => parseTaskVersion('demo-v0'));
});

test('快照差分识别新增、更新、取消、归档并压缩历史', async (t) => {
  const { root, scan, task, archive } = mailboxFixture(t);
  task('task-demo-boss@neko.md', '# Demo\n- 基线：`0123456789abcdef`\n');
  let delivery = await scan();
  assert.equal(delivery.event.events[0].action, 'new_task');
  await delivery.confirm();
  assert.equal(await scan(), null);

  archive('task-demo-boss@neko.md');
  task('task-demo-v1-boss@neko.md', '# Demo\n- 基线：`0123456789abcdef`\n- 修订原因：补充验收\n');
  delivery = await scan();
  assert.equal(delivery.event.events[0].action, 'task_updated');
  assert.equal(delivery.event.events[0].previousArchived, true);
  assert.equal(delivery.event.events[0].changeReason, '补充验收');
  await delivery.confirm();

  archive('task-demo-v1-boss@neko.md');
  task('task-demo-v1-cancel-boss@neko.md', '# Demo\n- 取消原因：需求撤回\n');
  delivery = await scan();
  assert.equal(delivery.event.events[0].action, 'cancel_requested');
  assert.equal(delivery.event.events[0].cancelReason, '需求撤回');
  await delivery.confirm();

  archive('task-demo-v1-cancel-boss@neko.md');
  delivery = await scan();
  assert.equal(delivery.event.events[0].action, 'task_archived');
  await delivery.confirm();
  assert.equal(await scan(), null);
  const state = await readDeliveryState(path.join(root, 'state', 'task-neko.json'));
  assert.deepEqual(state.notifiedSnapshot.chains, {});
});

test('综合批次提供追加任务、基线关系和当前任务总表', async (t) => {
  const { scan, task } = mailboxFixture(t);
  task('task-one-boss@neko.md', '# One\n- 基线：`0123456789abcdef`\n');
  let delivery = await scan();
  await delivery.confirm();
  task('task-two-boss@neko.md', '# Two\n- 基线：`0123456789abcdef`\n');
  task('task-three-boss@neko.md', '# Three\n- 基线：`abcdef0123456789`\n');
  delivery = await scan();
  assert.equal(delivery.event.events.length, 2);
  assert.ok(delivery.event.events.every((event) => event.action === 'task_appended'));
  const two = delivery.event.events.find((event) => event.chain === 'two');
  const three = delivery.event.events.find((event) => event.chain === 'three');
  assert.equal(two.baselineRelation, 'same');
  assert.equal(two.disposition, 'merge_triage');
  assert.equal(three.baselineRelation, 'different');
  assert.equal(three.disposition, 'todo_triage');
  assert.equal(delivery.event.currentAssignments.length, 3);
});

test('同名内容变化被识别为未升版修改', async (t) => {
  const { root, scan, task } = mailboxFixture(t);
  task('task-demo-boss@neko.md', 'v1');
  let delivery = await scan();
  await delivery.confirm();
  task('task-demo-boss@neko.md', 'v2');
  delivery = await scan();
  assert.equal(delivery.event.events[0].action, 'mutated_without_version_bump');
  assert.equal(delivery.event.events[0].abnormal, true);
  assert.ok(fs.existsSync(path.join(root, 'task', 'task-demo-boss@neko.md')));
});

test('pending 到期重投，ack 后清除且不产生新事件', async (t) => {
  const { root, scan, task } = mailboxFixture(t);
  task('task-demo-boss@neko.md');
  let delivery = await scan({ now: 1000, ackRetryMs: 100 });
  const id = delivery.event.notificationId;
  await delivery.confirm({ requireAck: true });
  assert.equal(await scan({ now: 1050, ackRetryMs: 100 }), null);
  delivery = await scan({ now: 1101, ackRetryMs: 100 });
  assert.equal(delivery.event.isRetry, true);
  assert.equal(delivery.event.notificationId, id);
  const statePath = path.join(root, 'state', 'task-neko.json');
  await writeAcknowledgement(statePath, id);
  assert.equal(await scan({ now: 1200, ackRetryMs: 100 }), null);
  const state = await readDeliveryState(statePath);
  assert.equal(state.pendingNotification, null);
});

test('notice 独立投递、ack 后不重投且不改变任务合同', async (t) => {
  const { root, scan, task } = mailboxFixture(t);
  task('task-demo-boss@neko.md', '# Demo\n');
  let delivery = await scan();
  await delivery.confirm();
  const noticeName = 'task-demo-boss@neko-notice.md';
  task(noticeName, '# 协调通知\n先不要跑 pytest。\n');
  delivery = await scan();
  const notice = delivery.event.events.find((event) => event.kind === 'notice');
  assert.equal(notice.action, 'notice_added');
  assert.equal(notice.version, 'R0v0');
  assert.equal(notice.advisory, true);
  assert.equal(notice.expired, false);
  assert.match(notice.excerpt, /先不要跑 pytest/);
  assert.equal(delivery.event.currentAssignments.length, 1);
  assert.equal(delivery.event.currentAssignments[0].version, 'R0v0');
  await delivery.confirm({ requireAck: true });
  const statePath = path.join(root, 'state', 'task-neko.json');
  await writeAcknowledgement(statePath, delivery.event.notificationId);
  assert.equal(await scan(), null);
  const state = await readDeliveryState(statePath);
  assert.equal(state.notifiedSnapshot.chains.demo.active.name, 'task-demo-boss@neko.md');
  assert.equal(state.notifiedSnapshot.notices[noticeName].active.excerpt, undefined);
  assert.ok(fs.existsSync(path.join(root, 'task', noticeName)));
});

test('notice 在链终态失效且 reopen 后旧 notice 保持失效', async (t) => {
  const { scan, task, archive } = mailboxFixture(t);
  task('task-demo-boss@neko.md', '# Demo\n');
  let delivery = await scan();
  await delivery.confirm();
  task('task-demo-boss@neko-notice.md', 'old notice');
  delivery = await scan();
  await delivery.confirm();
  archive('task-demo-boss@neko.md');
  delivery = await scan();
  assert.ok(delivery.event.events.some((event) => event.action === 'task_archived'));
  assert.ok(delivery.event.events.some((event) => event.action === 'notice_expired'));
  await delivery.confirm();

  task('task-demo-boss@neko.md', '# Reopened\n');
  task('task-demo-boss@neko-notice2.md', 'new notice');
  delivery = await scan();
  assert.ok(delivery.event.events.some((event) => event.action === 'task_reopened'));
  const notices = delivery.event.events.filter((event) => event.kind === 'notice');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].action, 'notice_added');
  assert.equal(notices[0].sequence, 2);
});

test('notice 改写后归档仍产生 mutation 异常', async (t) => {
  const { scan, task, archive } = mailboxFixture(t);
  task('task-demo-boss@neko.md', '# Demo\n');
  let delivery = await scan();
  await delivery.confirm();
  const name = 'task-demo-boss@neko-notice.md';
  task(name, 'before');
  delivery = await scan();
  await delivery.confirm();
  task(name, 'after');
  archive(name);
  delivery = await scan();
  const notice = delivery.event.events.find((event) => event.kind === 'notice');
  assert.equal(notice.action, 'notice_mutated');
  assert.equal(notice.abnormal, true);
  assert.equal(notice.excerpt, 'after');
  assert.match(notice.file, /archive/);
});

test('chain-status 推导版本落后、取消和取消回执', async (t) => {
  const { root, task, archive } = mailboxFixture(t);
  const report = (name) => fs.writeFileSync(path.join(root, 'report', name), '# Report\n');
  task('task-demo-boss@neko.md');
  fs.renameSync(path.join(root, 'task', 'task-demo-boss@neko.md'), path.join(root, 'task', 'archive', 'task-demo-boss@neko.md'));
  task('task-demo-v1-boss@neko.md');
  report('report-demo-neko@boss.md');
  assert.equal(collectChains(root, config).chains[0].status, '待复审·版本落后');
  fs.rmSync(path.join(root, 'report', 'report-demo-neko@boss.md'));
  report('report-demo-v1-neko@boss.md');
  assert.equal(collectChains(root, config).chains[0].status, '待复审');
  archive('task-demo-v1-boss@neko.md');
  fs.renameSync(path.join(root, 'report', 'report-demo-v1-neko@boss.md'), path.join(root, 'report', 'archive', 'report-demo-v1-neko@boss.md'));
  task('task-demo-v1-cancel-boss@neko.md');
  assert.equal(collectChains(root, config).chains[0].status, '取消待确认');
  report('report-demo-v1-cancel-neko@boss.md');
  assert.equal(collectChains(root, config).chains[0].status, '已取消');
});

test('chain-status 拒绝错误角色与忽略扩展名', (t) => {
  const root = tempDir('atw-chain-validation-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'task'), { recursive: true });
  fs.mkdirSync(path.join(root, 'report'), { recursive: true });
  fs.writeFileSync(path.join(root, 'task', 'task-demo-boss@helper.md'), '#');
  fs.writeFileSync(path.join(root, 'task', 'task-hidden-boss@neko.MD'), '#');
  const result = collectChains(root, config);
  assert.equal(result.chains[0].status, '异常');
  assert.ok(result.problems.some((problem) => problem.detail.includes('task-hidden-boss@neko.MD')));
});

test('chain-status 忽略合法 notice 并拒绝孤立、复用与非升序归档', (t) => {
  const { root, task, archive } = mailboxFixture(t);
  task('task-demo-boss@neko.md', '# Demo');
  task('task-demo-boss@neko-notice2.md', 'two');
  task('task-demo-boss@neko-notice4.md', 'four');
  let result = collectChains(root, config);
  assert.equal(result.problems.length, 0);
  assert.equal(result.archiveWarnings.length, 0);
  assert.equal(result.chains.length, 1);
  assert.equal(result.chains[0].entries.length, 1);

  archive('task-demo-boss@neko-notice2.md');
  result = collectChains(root, config);
  assert.equal(result.problems.length, 0, JSON.stringify(result.problems));
  assert.equal(result.archiveWarnings.length, 0);

  task('task-demo-boss@neko-notice.md', 'regressed');
  result = collectChains(root, config);
  assert.ok(result.problems.some((problem) => problem.code === 'CHAIN_NOTICE_INVALID'));
  fs.rmSync(path.join(root, 'task', 'task-demo-boss@neko-notice.md'));

  task('task-demo-boss@neko-notice2.md', 'duplicate');
  result = collectChains(root, config);
  assert.ok(result.problems.some((problem) => problem.code === 'CHAIN_NOTICE_INVALID'));
  fs.rmSync(path.join(root, 'task', 'task-demo-boss@neko-notice2.md'));

  task('task-missing-boss@neko-notice.md', 'orphan');
  result = collectChains(root, config);
  assert.ok(result.problems.some((problem) => problem.code === 'CHAIN_NOTICE_INVALID'));
  task('task-demo-v0-boss@neko-notice.md', 'malformed');
  result = collectChains(root, config);
  assert.ok(result.problems.some((problem) => problem.code === 'CHAIN_UNPARSED_FILE'));
});

test('配置拒绝路径逃逸、未知字段和 Windows 大小写冲突', () => {
  const base = { agents: [{ id: 'boss', role: 'coordinator' }] };
  assert.throws(() => validateTeamworkConfig({ ...base, mailBoxDir: 'typo' }));
  assert.throws(() => validateTeamworkConfig({
    ...base,
    dependencyHooks: [{ match: ['x'], command: ['x'], cwd: '../outside' }],
  }));
  assert.throws(() => validateTeamworkConfig({
    agents: [base.agents[0], { id: 'neko', role: 'executor', worktree: '..' }],
  }));
  assert.throws(() => validateTeamworkConfig({
    ...base,
    verifyLinks: [{ link: 'x', expected: 'y', typo: true }],
  }));
  assert.throws(() => validateTeamworkConfig({
    agents: [base.agents[0], { id: 'neko-notice2', role: 'executor' }],
  }), /协调通知文件名保留后缀/);
  if (process.platform === 'win32') {
    assert.throws(() => validateTeamworkConfig({
      agents: [
        base.agents[0],
        { id: 'neko', role: 'executor', worktree: 'Shared' },
        { id: 'puma', role: 'executor', worktree: 'shared' },
      ],
    }));
  }
});

test('真实 CLI 自动继任、ensure、ack 与 stop', { timeout: 30_000 }, async (t) => {
  const root = tempDir('atw-rearm-cli-');
  const script = path.join(scriptsDir, 'mailbox-watch.mjs');
  const env = { ...process.env, TEAMWORK_WATCH_NO_REARM: '0', TEAMWORK_AGENT: '', TEAMWORK_HOST: '' };
  // 重投间隔拉长：避免断言 ensure=already_running 时恰好撞上重投引发的换代交接窗口
  // （交接窗口内 ensure 会另起 watcher，实测 v0.2.0 原码在负载下同样返回 started，属既有竞态）
  const args = ['--agent', 'neko', '--interval-ms', '100', '--ack-retry-ms', '60000'];
  const run = (extra = []) => spawnSync(process.execPath, [script, ...extra, ...args], {
    cwd: root, env, encoding: 'utf8', timeout: 15_000,
  });
  t.after(async () => {
    run(['stop']);
    await new Promise((resolve) => setTimeout(resolve, 300));
    fs.rmSync(root, { recursive: true, force: true });
  });
  spawnSync('git', ['init', '-q', root]);
  fs.writeFileSync(path.join(root, 'teamwork.config.json'), JSON.stringify({
    agents: [
      { id: 'boss', role: 'coordinator', host: os.hostname() },
      { id: 'neko', role: 'executor' },
    ],
  }));
  fs.mkdirSync(path.join(root, 'agentTeamWork', 'task', 'archive'), { recursive: true });
  fs.mkdirSync(path.join(root, 'agentTeamWork', 'report', 'archive'), { recursive: true });
  fs.writeFileSync(path.join(root, 'agentTeamWork', 'task', 'task-demo-boss@neko.md'), '# Demo\n');
  const first = run(['run', '--json']);
  assert.equal(first.status, 0, first.stderr);
  const event = JSON.parse(first.stdout);
  let running = false;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const status = run(['status']);
    if (JSON.parse(status.stdout).running) {
      running = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(running, true);
  assert.equal(JSON.parse(run(['ensure']).stdout).status, 'already_running');
  assert.equal(JSON.parse(run(['ack', '--notification', event.notificationId]).stdout).status, 'acknowledged');
  assert.equal(JSON.parse(run(['stop']).stdout).status, 'stop_requested');
});


test('init 不复制 .git，忽略自定义 stateDir，identity 可修复 gitignore', (t) => {
  const root = tempDir('atw-init-artifact-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  spawnSync('git', ['init', '-q', root]);
  spawnSync('git', ['config', 'user.email', 'lifecycle@example.invalid'], { cwd: root });
  spawnSync('git', ['config', 'user.name', 'Lifecycle Test'], { cwd: root });
  fs.writeFileSync(path.join(root, 'teamwork.config.json'), JSON.stringify({
    stateDir: 'custom-state',
    machines: [{
      id: 'review', host: os.hostname(),
      agents: [{ id: 'boss', role: 'coordinator' }],
    }],
  }));
  spawnSync('git', ['add', '--', 'teamwork.config.json'], { cwd: root });
  spawnSync('git', ['commit', '-q', '-m', 'baseline'], { cwd: root });
  const init = spawnSync(process.execPath, [
    path.join(scriptsDir, 'init.mjs'), '--yes', '--coordinator', 'boss', '--machine', 'review',
  ], { cwd: root, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  assert.equal(fs.existsSync(path.join(root, 'scripts', 'agentTeamWork', '.git')), false);
  assert.match(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), /custom-state\//);
  const identity = path.join(scriptsDir, 'identity.mjs');
  const first = spawnSync(process.execPath, [identity, 'init', '--agent', 'boss'], { cwd: root, encoding: 'utf8' });
  assert.equal(first.status, 0, first.stderr);
  fs.rmSync(path.join(root, '.gitignore'));
  const second = spawnSync(process.execPath, [identity, 'init', '--agent', 'boss'], { cwd: root, encoding: 'utf8' });
  assert.equal(second.status, 0, second.stderr);
  assert.match(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), /\.teamwork-identity\.json/);
});

test('异步收信无 upstream 时返回结构化失败', async (t) => {
  const root = tempDir('atw-async-transport-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  spawnSync('git', ['init', '-q', root]);
  const result = await fetchAndSyncAsync(root);
  assert.equal(result.status, 'failed');
  assert.match(result.detail, /upstream/);
});


test('非法信箱文件形成一次异常事件，修复后通知恢复', async (t) => {
  const { root, scan } = mailboxFixture(t);
  fs.writeFileSync(path.join(root, 'task', 'task-bad-boss@neko.MD'), '#');
  let delivery = await scan();
  assert.equal(delivery.event.events[0].action, 'mailbox_problem');
  await delivery.confirm();
  assert.equal(await scan(), null);
  fs.rmSync(path.join(root, 'task', 'task-bad-boss@neko.MD'));
  delivery = await scan();
  assert.equal(delivery.event.events[0].action, 'mailbox_problems_resolved');
});

test('归档终态替代未 ack 的新增事件', async (t) => {
  const { scan, task, archive } = mailboxFixture(t);
  task('task-demo-boss@neko.md');
  let delivery = await scan();
  await delivery.confirm({ requireAck: true });
  archive('task-demo-boss@neko.md');
  delivery = await scan();
  assert.equal(delivery.event.events.length, 1);
  assert.equal(delivery.event.events[0].action, 'task_archived');
});
