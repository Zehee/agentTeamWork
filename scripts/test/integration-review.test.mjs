import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseRoadmap } from '../lib/roadmap.mjs';
import { validateTeamworkConfig } from '../lib/teamwork-config.mjs';

const scriptsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(scriptsDir, '..');
const HERE = os.hostname();

function tempDir(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function runCli(script, args, options = {}) {
  return spawnSync(process.execPath, [path.join(scriptsDir, script), ...args], {
    cwd: options.cwd ?? repoRoot,
    env: { ...process.env, TEAMWORK_CONFIG: '', TEAMWORK_AGENT: '', TEAMWORK_HOST: '', ...(options.env ?? {}) },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
  });
}

function git(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'user.email',
      GIT_CONFIG_VALUE_0: 'review@test',
      GIT_CONFIG_KEY_1: 'user.name',
      GIT_CONFIG_VALUE_1: 'review',
    },
  });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr ?? result.error?.message}`);
  return result.stdout.trim();
}

function initGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'master']);
  return dir;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function writeMailboxFile(repo, kind, name, text, archived = false) {
  const dir = path.join(repo, 'agentTeamWork', kind, archived ? 'archive' : '');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), text, 'utf8');
}

function ensureMailbox(repo) {
  for (const kind of ['task', 'report']) {
    fs.mkdirSync(path.join(repo, 'agentTeamWork', kind, 'archive'), { recursive: true });
  }
}

function parseJson(result) {
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

const ROADMAP_TEXT = [
  '# 开发路线图',
  '',
  '## 大事项：`shop` 电商中台',
  '',
  '### 里程碑：`cart` 购物车',
  '',
  '- `item-a` 购物车合并',
  '',
].join('\n');

const COORDS_OK = '- 大事项：`shop`\n- 里程碑：`cart`\n- 路线图事项：`item-a`\n';

function setupRoadmapRepo(t, prefix) {
  const root = tempDir(t, prefix);
  const repo = initGitRepo(path.join(root, 'repo'));
  writeJson(path.join(repo, 'teamwork.config.json'), {
    agents: [
      { id: 'boss', role: 'coordinator', host: HERE },
      { id: 'neko', role: 'executor', host: HERE },
    ],
    roadmap: { designDir: '.', file: 'design/roadmap.md', milestonesDir: 'design/milestones' },
  });
  fs.mkdirSync(path.join(repo, 'design', 'milestones', 'shop'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'design', 'roadmap.md'), ROADMAP_TEXT, 'utf8');
  fs.writeFileSync(path.join(repo, 'design', 'milestones', 'shop', 'cart.md'), '# 任务图\n', 'utf8');
  ensureMailbox(repo);
  return { root, repo };
}

test('check-roadmap/roadmap-status：取消与报告竞争使事项执行异常并判红', (t) => {
  const { repo } = setupRoadmapRepo(t, 'atw-review-cancel-race-');
  writeMailboxFile(repo, 'task', 'task-demo-boss@neko.md', COORDS_OK);
  writeMailboxFile(repo, 'task', 'task-demo-cancel-boss@neko.md', COORDS_OK);
  writeMailboxFile(repo, 'report', 'report-demo-neko@boss.md', COORDS_OK);

  const chain = runCli('chain-status.mjs', ['--json'], { cwd: repo });
  const chainJson = parseJson(chain);
  assert.equal(chainJson.scopes[0].chains[0].status, '取消与报告竞争');

  const checked = runCli('check-roadmap.mjs', ['--json'], { cwd: repo });
  assert.notEqual(checked.status, 0, checked.stdout + checked.stderr);
  const checkedJson = parseJson(checked);
  assert.equal(checkedJson.ok, false);
  assert.ok(checkedJson.problems.some((problem) => problem.code === 'ROADMAP_EXECUTION_ABNORMAL'
    && problem.detail.includes('取消与报告竞争')), JSON.stringify(checkedJson.problems));

  const status = runCli('roadmap-status.mjs', ['--json'], { cwd: repo });
  assert.notEqual(status.status, 0, status.stdout + status.stderr);
  const statusJson = parseJson(status);
  assert.equal(statusJson.items.find((item) => item.id === 'item-a')?.execution, '异常');
  assert.ok(statusJson.problems.some((problem) => problem.code === 'ROADMAP_EXECUTION_ABNORMAL'),
    JSON.stringify(statusJson.problems));
});

test('chain-status：当前版本已归档而旧活跃报告残留判异常；取消缺基础任务版本判异常', (t) => {
  const root = tempDir(t, 'atw-review-chain-');
  const repo = initGitRepo(path.join(root, 'repo'));
  writeJson(path.join(repo, 'teamwork.config.json'), {
    agents: [
      { id: 'boss', role: 'coordinator', host: HERE },
      { id: 'neko', role: 'executor', host: HERE },
    ],
  });
  ensureMailbox(repo);

  writeMailboxFile(repo, 'task', 'task-demo-boss@neko.md', '# v0\n', true);
  writeMailboxFile(repo, 'task', 'task-demo-v1-boss@neko.md', '# v1\n', true);
  writeMailboxFile(repo, 'report', 'report-demo-neko@boss.md', '# old report\n');

  const residual = runCli('chain-status.mjs', ['--json'], { cwd: repo });
  assert.notEqual(residual.status, 0, residual.stdout + residual.stderr);
  const residualJson = parseJson(residual);
  const residualChain = residualJson.scopes[0].chains.find((entry) => entry.base === 'demo');
  assert.equal(residualChain.status, '异常');
  assert.match(residualChain.errors.join('；'), /已归档.*活跃区残留/);

  const cancelRoot = path.join(root, 'cancel-repo');
  const cancelRepo = initGitRepo(cancelRoot);
  writeJson(path.join(cancelRepo, 'teamwork.config.json'), {
    agents: [
      { id: 'boss', role: 'coordinator', host: HERE },
      { id: 'neko', role: 'executor', host: HERE },
    ],
  });
  ensureMailbox(cancelRepo);
  writeMailboxFile(cancelRepo, 'task', 'task-only-cancel-boss@neko.md', '# cancel\n');

  const noBase = runCli('chain-status.mjs', ['--json'], { cwd: cancelRepo });
  assert.notEqual(noBase.status, 0, noBase.stdout + noBase.stderr);
  const noBaseJson = parseJson(noBase);
  const noBaseChain = noBaseJson.scopes[0].chains.find((entry) => entry.base === 'only');
  assert.equal(noBaseChain.status, '异常');
  assert.match(noBaseChain.errors.join('；'), /缺少同版本基础任务书/);

  writeMailboxFile(cancelRepo, 'task', 'task-only-boss@neko.md', '# base\n', true);
  const withBase = runCli('chain-status.mjs', ['--json'], { cwd: cancelRepo });
  assert.equal(withBase.status, 0, withBase.stdout + withBase.stderr);
  const withBaseJson = parseJson(withBase);
  assert.equal(withBaseJson.scopes[0].chains[0].status, '取消待确认');
});

test('roadmap：仅归档历史链坐标归属错误跳过；坏标题重置归属状态', (t) => {
  const { repo } = setupRoadmapRepo(t, 'atw-review-roadmap-archive-');
  const wrongCoords = '- 大事项：`other`\n- 里程碑：`cart`\n- 路线图事项：`item-a`\n';
  writeMailboxFile(repo, 'task', 'task-old-boss@neko.md', wrongCoords, true);
  writeMailboxFile(repo, 'report', 'report-old-neko@boss.md', wrongCoords, true);

  const checked = runCli('check-roadmap.mjs', ['--json'], { cwd: repo });
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  const checkedJson = parseJson(checked);
  assert.equal(checkedJson.problems.some((problem) => problem.code === 'ROADMAP_COORD_ATTRIBUTION'), false);

  const parsed = parseRoadmap([
    '## 大事项：`shop` 电商',
    '',
    '### 里程碑：`cart` 购物车',
    '',
    '- `good-item` 正常',
    '',
    '### 里程碑：broken-without-backticks',
    '',
    '- `after-broken-ms` 不应归属旧里程碑',
    '',
    '## 大事项：broken-initiative',
    '',
    '- `after-broken-init` 不应归属旧大事项',
    '',
  ].join('\n'));
  assert.deepEqual(parsed.items.map((item) => item.id), ['good-item']);
  assert.equal(parsed.items[0].initiative, 'shop');
  assert.equal(parsed.items[0].milestone, 'cart');
  const details = parsed.problems.map((problem) => problem.detail).join('\n');
  assert.match(details, /大事项标题缺少反引号/);
  assert.match(details, /里程碑标题缺少反引号/);
  assert.match(details, /after-broken-ms.*没有归属/);
  assert.match(details, /after-broken-init.*没有归属/);

  const templateText = fs.readFileSync(path.join(repoRoot, 'templates', 'roadmap-template.md'), 'utf8');
  const templateParsed = parseRoadmap(templateText);
  assert.deepEqual(templateParsed.items, []);
  assert.deepEqual(templateParsed.problems, []);

  const questionParsed = parseRoadmap([
    '## 大事项：`shop` 电商',
    '',
    '### 里程碑：`cart` 购物车',
    '',
    '- `item-a` A',
    '  - 待澄清：紧跟有效一',
    '  - 待澄清：紧跟有效二',
    '- `item-b` B',
    '',
    '  - 待澄清：空行后失效',
    '- `item-c` C',
    '普通正文',
    '  - 待澄清：正文后失效',
    '- `item-d` D',
    '  - 待澄清：紧跟有效三',
    '',
  ].join('\n'));
  const byId = Object.fromEntries(questionParsed.items.map((item) => [item.id, item]));
  assert.equal(byId['item-a']?.openQuestions, 2);
  assert.equal(byId['item-b']?.openQuestions, 0);
  assert.equal(byId['item-c']?.openQuestions, 0);
  assert.equal(byId['item-d']?.openQuestions, 1);
  const noOwner = questionParsed.problems.filter((problem) =>
    problem.code === 'ROADMAP_PARSE_INVALID' && problem.detail.includes('待澄清子行前没有所属事项行'));
  assert.equal(noOwner.length, 2, JSON.stringify(questionParsed.problems));
});

test('init：旧 roadmap 配置无 designDir 且仓内旧文件存在时拒绝生成外置空模板', (t) => {
  const root = tempDir(t, 'atw-review-migration-');
  const repo = initGitRepo(path.join(root, 'repo'));
  writeJson(path.join(repo, 'teamwork.config.json'), {
    machines: [{
      id: 'alpha',
      host: HERE,
      agents: [{ id: 'boss', role: 'coordinator' }],
    }],
    roadmap: { file: 'design/roadmap.md', milestonesDir: 'design/milestones' },
  });
  fs.mkdirSync(path.join(repo, 'design'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'design', 'roadmap.md'), '# 旧仓内路线图\n', 'utf8');

  const beforeEntries = fs.readdirSync(repo, { recursive: true }).map((item) => String(item)).sort();
  const beforeConfig = fs.readFileSync(path.join(repo, 'teamwork.config.json'), 'utf8');
  const result = runCli('init.mjs', [
    '--yes', '--dir', repo, '--machine', 'alpha', '--coordinator', 'boss',
  ], { cwd: repo });
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /INIT_ROADMAP_MIGRATION/);
  assert.match(result.stderr, /designDir/);
  const externalTarget = path.resolve(repo, '..', 'design', 'design', 'roadmap.md');
  assert.equal(fs.existsSync(externalTarget), false);
  assert.equal(fs.existsSync(path.resolve(repo, '..', 'design')), false);
  assert.deepEqual(
    fs.readdirSync(repo, { recursive: true }).map((item) => String(item)).sort(),
    beforeEntries,
  );
  assert.equal(fs.readFileSync(path.join(repo, 'teamwork.config.json'), 'utf8'), beforeConfig);
  assert.equal(fs.existsSync(path.join(repo, 'agentTeamWork')), false);
  assert.equal(fs.existsSync(path.join(repo, 'delegations')), false);
  assert.equal(fs.existsSync(path.join(repo, 'scripts')), false);
  assert.equal(fs.existsSync(path.join(repo, 'AGENTS.md')), false);

  const config = JSON.parse(fs.readFileSync(path.join(repo, 'teamwork.config.json'), 'utf8'));
  config.roadmap.designDir = '.';
  writeJson(path.join(repo, 'teamwork.config.json'), config);
  const migrated = runCli('init.mjs', [
    '--yes', '--dir', repo, '--machine', 'alpha', '--coordinator', 'boss',
  ], { cwd: repo });
  assert.equal(migrated.status, 0, migrated.stdout + migrated.stderr);
  assert.equal(fs.readFileSync(path.join(repo, 'design', 'roadmap.md'), 'utf8'), '# 旧仓内路线图\n');

  // file 以 design/ 开头但仓内旧文件不存在：仍要求显式 designDir，不生成 ../design/design 嵌套模板
  const root2 = tempDir(t, 'atw-review-migration-prefix-');
  const repo2 = initGitRepo(path.join(root2, 'repo'));
  writeJson(path.join(repo2, 'teamwork.config.json'), {
    machines: [{
      id: 'alpha',
      host: HERE,
      agents: [{ id: 'boss', role: 'coordinator' }],
    }],
    roadmap: { file: 'design/roadmap.md', milestonesDir: 'design/milestones' },
  });
  const prefixResult = runCli('init.mjs', [
    '--yes', '--dir', repo2, '--machine', 'alpha', '--coordinator', 'boss',
  ], { cwd: repo2 });
  assert.notEqual(prefixResult.status, 0, prefixResult.stdout + prefixResult.stderr);
  assert.match(prefixResult.stderr, /INIT_ROADMAP_MIGRATION/);
  assert.match(prefixResult.stderr, /designDir/);
  assert.equal(fs.existsSync(path.resolve(repo2, '..', 'design')), false);
  assert.equal(fs.existsSync(path.join(repo2, 'agentTeamWork')), false);
  assert.equal(fs.existsSync(path.join(repo2, 'delegations')), false);
  assert.equal(fs.existsSync(path.join(repo2, 'scripts')), false);
});

function copyFrameworkFixture(fwRoot) {
  fs.mkdirSync(fwRoot, { recursive: true });
  const copy = (rel) => {
    const src = path.join(repoRoot, rel);
    if (!fs.existsSync(src)) return;
    fs.cpSync(src, path.join(fwRoot, rel), {
      recursive: true,
      filter: (candidate) => {
        const name = path.basename(candidate);
        return name !== '.git' && name !== '.run' && name !== 'agentTeamWork' && !name.endsWith('.lock');
      },
    });
  };
  for (const rel of [
    'scripts', 'docs', 'templates', 'config',
    'README.md', 'LICENSE', 'CHANGELOG.md', '.gitignore',
  ]) copy(rel);
}

test('init copyFramework：按源码清单复制，排除运行态/锁/身份/tmp/嵌套 agentTeamWork 并处理包含关系', (t) => {
  const root = tempDir(t, 'atw-review-copy-');
  const fwRoot = path.join(root, 'framework');
  copyFrameworkFixture(fwRoot);
  fs.mkdirSync(path.join(fwRoot, 'scripts', '.run', 'mailbox-watch'), { recursive: true });
  fs.writeFileSync(path.join(fwRoot, 'scripts', '.run', 'gate.lock'), '{}');
  fs.writeFileSync(path.join(fwRoot, 'scripts', '.run', 'state.json'), '{}');
  fs.writeFileSync(path.join(fwRoot, 'scripts', 'gate.lock'), '{}');
  fs.writeFileSync(path.join(fwRoot, 'scripts', '.teamwork-identity.json'), '{"agent":"boss"}');
  fs.mkdirSync(path.join(fwRoot, 'scripts', 'tmp'), { recursive: true });
  fs.writeFileSync(path.join(fwRoot, 'scripts', 'tmp', 'junk.txt'), 'tmp');
  fs.mkdirSync(path.join(fwRoot, 'scripts', 'agentTeamWork'), { recursive: true });
  fs.writeFileSync(path.join(fwRoot, 'scripts', 'agentTeamWork', 'nested.txt'), 'nested');
  fs.writeFileSync(path.join(fwRoot, 'docs', '.teamwork-identity.json'), '{"agent":"boss"}');
  fs.mkdirSync(path.join(fwRoot, 'docs', 'tmp'), { recursive: true });
  fs.writeFileSync(path.join(fwRoot, 'docs', 'tmp', 'junk.txt'), 'tmp');

  const target = initGitRepo(path.join(root, 'target'));
  const result = spawnSync(process.execPath, [
    path.join(fwRoot, 'scripts', 'init.mjs'), '--yes', '--dir', target, '--coordinator', 'boss',
  ], { cwd: target, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const copiedRoot = path.join(target, 'scripts', 'agentTeamWork');
  assert.equal(fs.existsSync(path.join(copiedRoot, 'scripts', 'chain-status.mjs')), true);
  assert.equal(fs.existsSync(path.join(copiedRoot, 'scripts', 'lib', 'task-protocol.mjs')), true);
  assert.equal(fs.existsSync(path.join(copiedRoot, 'scripts', '.run')), false);
  assert.equal(fs.existsSync(path.join(copiedRoot, 'scripts', 'gate.lock')), false);
  assert.equal(fs.existsSync(path.join(copiedRoot, 'scripts', '.teamwork-identity.json')), false);
  assert.equal(fs.existsSync(path.join(copiedRoot, 'scripts', 'tmp')), false);
  assert.equal(fs.existsSync(path.join(copiedRoot, 'scripts', 'agentTeamWork')), false);
  assert.equal(fs.existsSync(path.join(copiedRoot, 'docs', '.teamwork-identity.json')), false);
  assert.equal(fs.existsSync(path.join(copiedRoot, 'docs', 'tmp')), false);

  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
  const copiedFiles = walk(copiedRoot);
  assert.equal(copiedFiles.some((file) => file.endsWith('.lock') || file.includes('.lock.')), false);
  assert.equal(copiedFiles.some((file) => path.basename(file) === '.teamwork-identity.json'), false);

  // 源目录位于目标目录内（目标包含源）必须拒绝
  const insideTarget = initGitRepo(path.join(root, 'inside-target'));
  const nestedFw = path.join(insideTarget, 'scripts', 'agentTeamWork', 'vendor', 'fw');
  copyFrameworkFixture(nestedFw);
  const rejected = spawnSync(process.execPath, [
    path.join(nestedFw, 'scripts', 'init.mjs'), '--yes', '--dir', insideTarget, '--coordinator', 'boss',
  ], { cwd: insideTarget, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  assert.notEqual(rejected.status, 0, rejected.stdout + rejected.stderr);
  assert.match(rejected.stderr, /INIT_COPY_CONTAINMENT/);

  // 目标位于源目录内（框架仓自初始化）不得递归复制嵌套 agentTeamWork
  const selfFw = initGitRepo(path.join(root, 'self-fw'));
  copyFrameworkFixture(selfFw);
  const selfInit = spawnSync(process.execPath, [
    path.join(selfFw, 'scripts', 'init.mjs'), '--yes', '--dir', selfFw, '--coordinator', 'boss',
  ], { cwd: selfFw, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  assert.equal(selfInit.status, 0, selfInit.stdout + selfInit.stderr);
  assert.equal(fs.existsSync(path.join(selfFw, 'scripts', 'agentTeamWork', 'scripts', 'chain-status.mjs')), true);
  assert.equal(fs.existsSync(path.join(selfFw, 'scripts', 'agentTeamWork', 'scripts', 'agentTeamWork')), false);
});

test('worktree-sync：本地信箱活跃异常文件或链异常 fail-closed，禁止 syncEligible/sync', (t) => {
  const root = tempDir(t, 'atw-review-sync-');
  const repo = path.join(root, 'repo');
  initGitRepo(repo);
  writeJson(path.join(repo, 'teamwork.config.json'), {
    agents: [
      { id: 'boss', role: 'coordinator', host: HERE },
      { id: 'neko', role: 'executor', worktree: 'repo-neko', host: HERE },
    ],
  });
  ensureMailbox(repo);
  fs.writeFileSync(path.join(repo, 'README.md'), '# review\n', 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  git(repo, ['worktree', 'add', '--detach', '../repo-neko']);
  const tree = path.join(root, 'repo-neko');
  const head = git(repo, ['rev-parse', 'HEAD']);

  writeMailboxFile(repo, 'task', 'task-bad-boss@neko.MD', '# bad\n');
  const badStatus = runCli('worktree-sync.mjs', ['status'], { cwd: repo });
  assert.equal(badStatus.status, 0, badStatus.stderr);
  const badJson = parseJson(badStatus);
  assert.equal(badJson.localMailbox.abnormal, true);
  assert.ok(badJson.localMailbox.problems.some((problem) => problem.code === 'CHAIN_UNPARSED_FILE'));
  const badRow = badJson.worktrees.find((row) => row.alias === 'neko');
  assert.equal(badRow.syncEligible, false);
  assert.equal(badRow.mailboxAbnormal, true);

  const badSync = runCli('worktree-sync.mjs', ['sync', 'neko', '--to', head], { cwd: repo });
  assert.notEqual(badSync.status, 0, badSync.stdout + badSync.stderr);
  assert.equal(parseJson(badSync).reason, 'mailbox-abnormal');
  assert.equal(git(tree, ['rev-parse', 'HEAD']), head);

  const badAllIdle = runCli('worktree-sync.mjs', ['sync', '--all-idle', '--to', head], { cwd: repo });
  assert.notEqual(badAllIdle.status, 0, badAllIdle.stdout + badAllIdle.stderr);
  const badAllIdleJson = parseJson(badAllIdle);
  assert.equal(badAllIdleJson.status, 'blocked');
  assert.equal(badAllIdleJson.reason, 'mailbox-abnormal');
  assert.ok(badAllIdleJson.problems.some((problem) => problem.code === 'CHAIN_UNPARSED_FILE'));
  assert.ok(badAllIdleJson.results.length > 0
    && badAllIdleJson.results.every((item) => item.status === 'blocked' && item.reason === 'mailbox-abnormal'));
  assert.equal(git(tree, ['rev-parse', 'HEAD']), head);
  fs.rmSync(path.join(repo, 'agentTeamWork', 'task', 'task-bad-boss@neko.MD'));

  writeMailboxFile(repo, 'report', 'report-orphan-neko@boss.md', '# orphan report\n');
  const chainStatus = runCli('worktree-sync.mjs', ['status'], { cwd: repo });
  const chainJson = parseJson(chainStatus);
  assert.equal(chainJson.localMailbox.abnormal, true);
  assert.ok(chainJson.localMailbox.abnormalChains.some((chain) => chain.base === 'orphan'));
  assert.ok(chainJson.localMailbox.problems.some((problem) => problem.code === 'CHAIN_ABNORMAL'));
  assert.equal(chainJson.worktrees.find((row) => row.alias === 'neko').syncEligible, false);
  const chainSync = runCli('worktree-sync.mjs', ['sync', 'neko', '--to', head], { cwd: repo });
  assert.notEqual(chainSync.status, 0, chainSync.stdout + chainSync.stderr);
  assert.equal(parseJson(chainSync).reason, 'mailbox-abnormal');
  assert.equal(git(tree, ['rev-parse', 'HEAD']), head);
  const chainAllIdle = runCli('worktree-sync.mjs', ['sync', '--all-idle', '--to', head], { cwd: repo });
  assert.notEqual(chainAllIdle.status, 0, chainAllIdle.stdout + chainAllIdle.stderr);
  const chainAllIdleJson = parseJson(chainAllIdle);
  assert.equal(chainAllIdleJson.status, 'blocked');
  assert.equal(chainAllIdleJson.reason, 'mailbox-abnormal');
  assert.ok(chainAllIdleJson.problems.some((problem) => problem.code === 'CHAIN_ABNORMAL'));
  assert.ok(chainAllIdleJson.abnormalChains.some((chain) => chain.base === 'orphan'));
  assert.equal(git(tree, ['rev-parse', 'HEAD']), head);
  fs.rmSync(path.join(repo, 'agentTeamWork', 'report', 'report-orphan-neko@boss.md'));

  const cleanStatus = runCli('worktree-sync.mjs', ['status'], { cwd: repo });
  const cleanJson = parseJson(cleanStatus);
  assert.equal(cleanJson.localMailbox.abnormal, false);
  assert.equal(cleanJson.worktrees.find((row) => row.alias === 'neko').syncEligible, true);
});

test('init AGENTS：路径统一正斜杠，flat 模式不生成 --machine 假参数', (t) => {
  const root = tempDir(t, 'atw-review-agents-');
  const fedRepo = initGitRepo(path.join(root, 'fed'));
  const fed = runCli('init.mjs', [
    '--yes', '--dir', fedRepo, '--coordinator', 'boss', '--executor', 'neko', '--machine', 'alpha',
  ], { cwd: fedRepo });
  assert.equal(fed.status, 0, fed.stdout + fed.stderr);
  const fedAgents = fs.readFileSync(path.join(fedRepo, 'AGENTS.md'), 'utf8');
  assert.equal(fedAgents.includes('\\'), false, fedAgents);
  assert.match(fedAgents, /--machine alpha/);
  assert.match(fedAgents, /`agentTeamWork\/alpha\/\{task,report\}\//);
  // F2 防呆：init 生成的段落必须带闭环定义与「交报告前必检」，不能只改 templates/
  assert.match(fedAgents, /监控布防（闭环）= 常驻 worker/);
  assert.match(fedAgents, /仅执行 `ensure` 不算布防完成/);
  assert.match(fedAgents, /结束回合 \/ 交报告前必检/);

  const flatRepo = initGitRepo(path.join(root, 'flat'));
  writeJson(path.join(flatRepo, 'teamwork.config.json'), {
    agents: [
      { id: 'boss', role: 'coordinator', host: HERE },
      { id: 'neko', role: 'executor', host: HERE },
    ],
  });
  const flat = runCli('init.mjs', ['--yes', '--dir', flatRepo, '--coordinator', 'boss'], { cwd: flatRepo });
  assert.equal(flat.status, 0, flat.stdout + flat.stderr);
  const flatAgents = fs.readFileSync(path.join(flatRepo, 'AGENTS.md'), 'utf8');
  assert.equal(flatAgents.includes('\\'), false, flatAgents);
  assert.equal(flatAgents.includes('--machine'), false, flatAgents);
  assert.match(flatAgents, /单机 flat/);
});

test('init：机器 id 命中但 host 不同显式拒绝，--force 也不能跨 host 覆盖', (t) => {
  const root = tempDir(t, 'atw-review-host-');
  const repo = initGitRepo(path.join(root, 'repo'));
  const original = {
    machines: [{
      id: 'alpha',
      host: 'OLD-HOST',
      agents: [{ id: 'boss', role: 'coordinator' }],
    }],
  };
  writeJson(path.join(repo, 'teamwork.config.json'), original);
  const before = fs.readFileSync(path.join(repo, 'teamwork.config.json'), 'utf8');

  const withoutForce = runCli('init.mjs', [
    '--yes', '--dir', repo, '--machine', 'alpha', '--host', 'NEW-HOST', '--coordinator', 'boss',
  ], { cwd: repo });
  assert.notEqual(withoutForce.status, 0, withoutForce.stdout + withoutForce.stderr);
  assert.match(withoutForce.stderr, /INIT_MACHINE_HOST_CONFLICT/);
  assert.equal(fs.readFileSync(path.join(repo, 'teamwork.config.json'), 'utf8'), before);

  const withForce = runCli('init.mjs', [
    '--yes', '--dir', repo, '--machine', 'alpha', '--host', 'NEW-HOST', '--coordinator', 'boss', '--force',
  ], { cwd: repo });
  assert.notEqual(withForce.status, 0, withForce.stdout + withForce.stderr);
  assert.match(withForce.stderr, /INIT_MACHINE_HOST_CONFLICT/);
  assert.equal(fs.readFileSync(path.join(repo, 'teamwork.config.json'), 'utf8'), before);
});

test('init nextSteps：包含 delegations 与仓内 roadmap 骨架', (t) => {
  const root = tempDir(t, 'atw-review-nextsteps-');
  const repo = initGitRepo(path.join(root, 'repo'));
  const first = runCli('init.mjs', [
    '--yes', '--dir', repo, '--coordinator', 'boss', '--executor', 'neko',
  ], { cwd: repo });
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const firstJson = parseJson(first);
  assert.ok(firstJson.nextSteps.some((step) => step.includes('delegations')), JSON.stringify(firstJson.nextSteps));

  const config = JSON.parse(fs.readFileSync(path.join(repo, 'teamwork.config.json'), 'utf8'));
  config.roadmap = { designDir: '.', file: 'design/roadmap.md', milestonesDir: 'design/milestones' };
  writeJson(path.join(repo, 'teamwork.config.json'), config);
  const second = runCli('init.mjs', ['--yes', '--dir', repo, '--coordinator', 'boss'], { cwd: repo });
  assert.equal(second.status, 0, second.stdout + second.stderr);
  const secondJson = parseJson(second);
  const commitStep = secondJson.nextSteps.find((step) => step.startsWith('提交落地'));
  assert.match(commitStep, /delegations/);
  assert.match(commitStep, /design\/roadmap\.md/);
  assert.match(commitStep, /design\/milestones/);
});

test('配置守卫：transport 嵌套未知字段与 stateDir/mailboxDir=. 被拒绝；示例配置仍合法', () => {
  const base = {
    agents: [
      { id: 'boss', role: 'coordinator' },
      { id: 'neko', role: 'executor' },
    ],
  };
  assert.throws(
    () => validateTeamworkConfig({ ...base, transport: { mode: 'fetch', typoField: true } }),
    /transport.*未知字段/,
  );
  assert.throws(() => validateTeamworkConfig({
    ...base,
    agents: [{ id: 'boss', role: 'coordinator', typoField: true }],
  }), /agents\[0\].*未知字段/);
  assert.throws(() => validateTeamworkConfig({
    machines: [{ id: 'm', host: 'HOST', typoField: true, agents: [{ id: 'boss', role: 'coordinator' }] }],
  }), /machines\[0\].*未知字段/);
  assert.throws(() => validateTeamworkConfig({
    ...base,
    roadmap: { designDir: '.', file: 'roadmap.md', milestonesDir: 'milestones', typoField: true },
  }), /roadmap.*未知字段/);
  assert.throws(() => validateTeamworkConfig({
    ...base,
    dependencyHooks: [{ match: ['x'], command: ['y'], typoField: true }],
  }), /dependencyHooks\[0\].*未知字段/);
  assert.throws(() => validateTeamworkConfig({ ...base, stateDir: '.' }), /stateDir/);
  assert.throws(() => validateTeamworkConfig({ ...base, mailboxDir: '.' }), /mailboxDir/);
  assert.doesNotThrow(() => validateTeamworkConfig({
    ...base,
    transport: { $comment: 'doc', mode: 'fetch', pullCommand: null, watchPaths: ['delegations/'], pullIntervalMs: 1000 },
    roadmap: { $comment: 'doc', designDir: '.', file: 'design/roadmap.md', milestonesDir: 'design/milestones' },
    dependencyHooks: [{ $comment: 'doc', match: ['x'], command: ['y'] }],
  }));
  assert.doesNotThrow(() => validateTeamworkConfig({
    machines: [{
      $comment: 'doc',
      id: 'm',
      host: 'HOST',
      agents: [{ $comment: 'doc', id: 'boss', role: 'coordinator' }],
    }],
  }));
  const duplicateCaseHosts = {
    machines: [
      { id: 'a', host: 'HOST-A', agents: [{ id: 'c1', role: 'coordinator' }] },
      { id: 'b', host: 'host-a', agents: [{ id: 'c2', role: 'coordinator' }] },
    ],
  };
  if (process.platform === 'win32') {
    assert.throws(() => validateTeamworkConfig(duplicateCaseHosts), /重复 host/);
  } else {
    assert.doesNotThrow(() => validateTeamworkConfig(duplicateCaseHosts));
  }
  const example = JSON.parse(fs.readFileSync(path.join(repoRoot, 'config', 'teamwork.config.example.json'), 'utf8'));
  assert.doesNotThrow(() => validateTeamworkConfig(example));
});

test('文档与模板：task-template 报告路径含机器域并说明 flat 省略；README 快速开始续行可执行', () => {
  const template = fs.readFileSync(path.join(repoRoot, 'templates', 'task-template.md'), 'utf8');
  assert.match(template, /<mailboxDir>\/<machineId>\/report\/report-/);
  assert.match(template, /flat[\s\S]*省略/);

  const agentsTemplate = fs.readFileSync(path.join(repoRoot, 'templates', 'AGENTS.teamwork.md'), 'utf8');
  assert.match(agentsTemplate, /任务版本（R\/v）/);
  assert.match(agentsTemplate, /修订字段/);
  assert.match(agentsTemplate, /实际执行的任务版本（R\/v）与执行批次/);
  assert.match(agentsTemplate, /监控布防（闭环）= 常驻 worker/);
  assert.match(agentsTemplate, /仅执行 `ensure` 不算布防完成/);
  assert.match(agentsTemplate, /结束回合 \/ 交报告前必检/);

  const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  const verificationStart = readme.indexOf('<a id="verification"></a>');
  assert.notEqual(verificationStart, -1);
  const verificationCodeStart = readme.indexOf('```bash', verificationStart);
  const verificationCodeEnd = readme.indexOf('```', verificationCodeStart + 7);
  const verificationBlock = readme.slice(verificationCodeStart, verificationCodeEnd);
  assert.match(verificationBlock, /integration-review\.test\.mjs/);
  for (const line of verificationBlock.split(/\r?\n/)) {
    if (!line.trim().startsWith('node ')) continue;
    assert.ok((line.match(/#/g) ?? []).length <= 1, `重复注释：${line}`);
  }
  const start = readme.indexOf('node <框架路径>/scripts/init.mjs --yes');
  assert.notEqual(start, -1);
  const blockStart = readme.lastIndexOf('```bash', start);
  const blockEnd = readme.indexOf('```', start);
  const block = readme.slice(blockStart, blockEnd);
  assert.equal(/\\\s+#/.test(block), false, block);
  const command = block.slice(block.indexOf('# 或非交互一把梭'));
  const lines = command.split(/\r?\n/).filter((line) => line.trim() !== '');
  assert.ok(lines.some((line) => line.trim() === '# 或非交互一把梭'));
  for (const line of lines) {
    if (line.trim().startsWith('#')) continue;
    if (line.trim().startsWith('node ')) {
      assert.ok(line.endsWith('\\'));
      continue;
    }
    assert.match(line, /^\s+--[a-z-]+(?:\s|<)[^#]*$/, line);
  }
});

test('gate-lock：teamwork.config.json 损坏映射 GATE_LOCK_UNAVAILABLE', (t) => {
  const root = tempDir(t, 'atw-review-gate-config-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'teamwork.config.json'), '{not json', 'utf8');
  const result = runCli('gate-lock.mjs', ['status'], {
    cwd: repo,
    env: { TEAMWORK_GATE_LOCK_PATH: '' },
  });
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /GATE_LOCK_UNAVAILABLE/);
  assert.match(result.stderr, /config-invalid/);
});


test('chain-status：纯归档链的历史不一致降级为 archiveNotes，不再判异常', (t) => {
  const root = tempDir(t, 'atw-review-archive-only-');
  const repo = initGitRepo(path.join(root, 'repo'));
  writeJson(path.join(repo, 'teamwork.config.json'), {
    agents: [
      { id: 'boss', role: 'coordinator', host: HERE },
      { id: 'neko', role: 'executor', host: HERE },
      { id: 'puma', role: 'executor', host: HERE },
    ],
  });
  ensureMailbox(repo);
  // v0.1 归档历史：R1 缺 R0、同版本双收件人、报告与任务执行者不符
  writeMailboxFile(repo, 'task', 'task-archR1-boss@neko.md', '# t\n', true);
  writeMailboxFile(repo, 'task', 'task-archR1-boss@puma.md', '# t\n', true);
  writeMailboxFile(repo, 'report', 'report-archR1-neko@boss.md', '# r\n', true);

  const result = runCli('chain-status.mjs', ['--json'], { cwd: repo });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const json = parseJson(result);
  const chain = json.scopes[0].chains.find((entry) => entry.base === 'arch');
  assert.equal(chain.status, '归档完成');
  assert.equal(chain.errors, undefined);
  assert.ok((chain.archiveNotes ?? []).length >= 2, JSON.stringify(chain));
  assert.ok(json.scopes[0].archiveWarnings.some((warning) => warning.code === 'CHAIN_ARCHIVE_INCONSISTENT'));

  const text = runCli('chain-status.mjs', [], { cwd: repo });
  assert.equal(text.status, 0, text.stdout + text.stderr);
  assert.match(text.stdout, /归档完成/);
  assert.match(text.stdout, /CHAIN_ARCHIVE_INCONSISTENT/);
});

test('worktree-sync：纯归档历史不一致不阻断换基，活跃异常仍 fail-closed', (t) => {
  const root = tempDir(t, 'atw-review-sync-archive-');
  const repo = path.join(root, 'repo');
  initGitRepo(repo);
  writeJson(path.join(repo, 'teamwork.config.json'), {
    agents: [
      { id: 'boss', role: 'coordinator', host: HERE },
      { id: 'neko', role: 'executor', worktree: 'repo-neko', host: HERE },
      { id: 'puma', role: 'executor', host: HERE },
    ],
  });
  ensureMailbox(repo);
  fs.writeFileSync(path.join(repo, 'README.md'), '# review\n', 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  git(repo, ['worktree', 'add', '--detach', '../repo-neko']);
  const tree = path.join(root, 'repo-neko');
  const head = git(repo, ['rev-parse', 'HEAD']);

  writeMailboxFile(repo, 'task', 'task-archR1-boss@neko.md', '# t\n', true);
  writeMailboxFile(repo, 'task', 'task-archR1-boss@puma.md', '# t\n', true);
  writeMailboxFile(repo, 'report', 'report-archR1-neko@boss.md', '# r\n', true);
  writeMailboxFile(repo, 'report', 'report-arch-orphan-puma@boss.md', '# orphan\n', true);

  const archivedStatus = runCli('worktree-sync.mjs', ['status'], { cwd: repo });
  assert.equal(archivedStatus.status, 0, archivedStatus.stderr);
  const archivedJson = parseJson(archivedStatus);
  assert.equal(archivedJson.localMailbox.abnormal, false);
  assert.deepEqual(archivedJson.localMailbox.abnormalChains, []);
  assert.ok(archivedJson.localMailbox.archiveWarnings.length > 0, '归档审计提示应透出到 status');
  assert.equal(archivedJson.worktrees.find((row) => row.alias === 'neko').syncEligible, true);

  const archivedSync = runCli('worktree-sync.mjs', ['sync', 'neko', '--to', head], { cwd: repo });
  assert.equal(archivedSync.status, 0, archivedSync.stdout + archivedSync.stderr);
  assert.equal(git(tree, ['rev-parse', 'HEAD']), head);

  writeMailboxFile(repo, 'report', 'report-live-orphan-neko@boss.md', '# live orphan\n');
  const liveStatus = runCli('worktree-sync.mjs', ['status'], { cwd: repo });
  const liveJson = parseJson(liveStatus);
  assert.equal(liveJson.localMailbox.abnormal, true);
  assert.ok(liveJson.localMailbox.abnormalChains.some((chain) => chain.base === 'live-orphan'));
  const liveSync = runCli('worktree-sync.mjs', ['sync', 'neko', '--to', head], { cwd: repo });
  assert.notEqual(liveSync.status, 0, liveSync.stdout + liveSync.stderr);
  assert.equal(parseJson(liveSync).reason, 'mailbox-abnormal');
});

test('check-roadmap/roadmap-status：纯归档历史不一致不再使事项判红，--strict 也不因此失败', (t) => {
  const { repo } = setupRoadmapRepo(t, 'atw-review-roadmap-archive-only-');
  // 归档历史：无坐标任务书（R2 缺 R0）+ 孤儿报告——不映射任何事项，避免 ROADMAP_ARCHIVED_BUT_OPEN 干扰
  writeMailboxFile(repo, 'task', 'task-archR2-boss@neko.md', '# t\n', true);
  writeMailboxFile(repo, 'report', 'report-arch-orphan-neko@boss.md', '# r\n', true);

  const checked = runCli('check-roadmap.mjs', ['--json'], { cwd: repo });
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  const checkedJson = parseJson(checked);
  assert.equal(checkedJson.ok, true);
  assert.ok(checkedJson.archiveWarnings.some((warning) => warning.code === 'CHAIN_ARCHIVE_INCONSISTENT'));

  // 归档历史只作审计提示：--strict 也不因此判红
  const strict = runCli('check-roadmap.mjs', ['--json', '--strict'], { cwd: repo });
  assert.equal(strict.status, 0, strict.stdout + strict.stderr);
  assert.equal(parseJson(strict).ok, true);

  const status = runCli('roadmap-status.mjs', ['--json'], { cwd: repo });
  assert.equal(status.status, 0, status.stdout + status.stderr);
  const statusJson = parseJson(status);
  assert.notEqual(statusJson.items.find((item) => item.id === 'item-a')?.execution, '异常');
});


test('chain-status：旧链续做（归档 R1 + 活跃 R2）不再被归档历史阻断；活跃侧缺号仍致命', (t) => {
  const root = tempDir(t, 'atw-review-legacy-continue-');
  const repo = initGitRepo(path.join(root, 'repo'));
  writeJson(path.join(repo, 'teamwork.config.json'), {
    agents: [
      { id: 'boss', role: 'coordinator', host: HERE },
      { id: 'neko', role: 'executor', host: HERE },
      { id: 'puma', role: 'executor', host: HERE },
    ],
  });
  ensureMailbox(repo);
  // v0.1 归档历史：R1 缺 R0，且同版本双收件人
  writeMailboxFile(repo, 'task', 'task-fooR1-boss@neko.md', '# t\n', true);
  writeMailboxFile(repo, 'task', 'task-fooR1-boss@puma.md', '# t\n', true);
  writeMailboxFile(repo, 'report', 'report-fooR1-neko@boss.md', '# r\n', true);
  // v0.2 在同一任务名上续做返工轮
  writeMailboxFile(repo, 'task', 'task-fooR2-boss@neko.md', '# t2\n');

  const result = runCli('chain-status.mjs', ['--json'], { cwd: repo });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const chain = parseJson(result).scopes[0].chains.find((entry) => entry.base === 'foo');
  assert.equal(chain.status, '返工中');
  assert.equal(chain.errors, undefined);
  assert.ok((chain.archiveNotes ?? []).length >= 1, JSON.stringify(chain));

  const syncStatus = runCli('worktree-sync.mjs', ['status'], { cwd: repo });
  assert.equal(parseJson(syncStatus).localMailbox.abnormal, false, syncStatus.stdout);

  // 活跃侧缺号（活跃 R1 + 活跃 R3，缺 R2）仍然致命；历史缺口不得掩盖它
  writeMailboxFile(repo, 'task', 'task-barR1-boss@neko.md', '# b1\n');
  writeMailboxFile(repo, 'task', 'task-barR3-boss@neko.md', '# b3\n');
  const gap = runCli('chain-status.mjs', ['--json'], { cwd: repo });
  assert.notEqual(gap.status, 0, gap.stdout + gap.stderr);
  const gapChain = parseJson(gap).scopes[0].chains.find((entry) => entry.base === 'bar');
  assert.equal(gapChain.status, '异常');
  assert.match(gapChain.errors.join('；'), /轮次缺号：缺第 2 轮/);
});

test('chain-status：归档区无法解析的文件以 CHAIN_ARCHIVE_UNPARSED_FILE 审计提示透出，不阻断', (t) => {
  const root = tempDir(t, 'atw-review-archive-unparsed-');
  const repo = initGitRepo(path.join(root, 'repo'));
  writeJson(path.join(repo, 'teamwork.config.json'), {
    agents: [
      { id: 'boss', role: 'coordinator', host: HERE },
      { id: 'neko', role: 'executor', host: HERE },
    ],
  });
  ensureMailbox(repo);
  writeMailboxFile(repo, 'task', 'task-noaddress.md', '# stray\n', true);

  const result = runCli('chain-status.mjs', ['--json'], { cwd: repo });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const scope = parseJson(result).scopes[0];
  assert.ok(scope.archiveWarnings.some((warning) => warning.code === 'CHAIN_ARCHIVE_UNPARSED_FILE'));
  assert.equal(scope.problems.length, 0);

  writeMailboxFile(repo, 'task', 'task-live-noaddress.md', '# live\n');
  const live = runCli('chain-status.mjs', ['--json'], { cwd: repo });
  assert.notEqual(live.status, 0, live.stdout + live.stderr);
  assert.ok(parseJson(live).scopes[0].problems.some((problem) => problem.code === 'CHAIN_UNPARSED_FILE'));
});

test('chain-status：--chain 只显示该链的归档告警；仅归档孤儿报告链显示「无任务书」', (t) => {
  const root = tempDir(t, 'atw-review-chain-filter-');
  const repo = initGitRepo(path.join(root, 'repo'));
  writeJson(path.join(repo, 'teamwork.config.json'), {
    agents: [
      { id: 'boss', role: 'coordinator', host: HERE },
      { id: 'neko', role: 'executor', host: HERE },
    ],
  });
  ensureMailbox(repo);
  writeMailboxFile(repo, 'task', 'task-archR1-boss@neko.md', '# a\n', true);
  writeMailboxFile(repo, 'task', 'task-betaR1-boss@neko.md', '# b\n', true);
  writeMailboxFile(repo, 'report', 'report-orphanR1-neko@boss.md', '# orphan\n', true);

  const filtered = runCli('chain-status.mjs', ['--json', '--chain', 'arch'], { cwd: repo });
  assert.equal(filtered.status, 0, filtered.stdout + filtered.stderr);
  const scope = parseJson(filtered).scopes[0];
  assert.deepEqual(scope.chains.map((chain) => chain.base), ['arch']);
  assert.ok(scope.archiveWarnings.length > 0);
  assert.ok(scope.archiveWarnings.every((warning) => warning.base === 'arch'));

  const text = runCli('chain-status.mjs', [], { cwd: repo });
  assert.equal(text.status, 0, text.stdout + text.stderr);
  assert.match(text.stdout, /无任务书/);
  assert.doesNotMatch(text.stdout, /Rnull/);
});

test('mailbox-watch：主脑身份不得由 CLI 指定；执行者显式参数与 state-dir 层级契约', (t) => {
  const root = tempDir(t, 'atw-review-identity-contract-');
  const repo = initGitRepo(path.join(root, 'repo'));
  writeJson(path.join(repo, 'teamwork.config.json'), {
    agents: [
      { id: 'boss', role: 'coordinator', host: HERE },
      { id: 'neko', role: 'executor', host: HERE },
    ],
  });
  ensureMailbox(repo);

  const coordinator = runCli('mailbox-watch.mjs', ['status', '--mode', 'report'], { cwd: repo });
  assert.equal(coordinator.status, 0, coordinator.stdout + coordinator.stderr);
  assert.equal(parseJson(coordinator).agent, 'boss');

  const coordinatorByFlag = runCli('mailbox-watch.mjs', ['status', '--mode', 'report', '--agent', 'boss'], { cwd: repo });
  assert.notEqual(coordinatorByFlag.status, 0, coordinatorByFlag.stdout + coordinatorByFlag.stderr);
  assert.match(coordinatorByFlag.stderr, /WATCH_BAD_ARGS/);

  const stateDir = path.join(repo, 'scripts', '.run', 'mailbox-watch');
  const executor = runCli('mailbox-watch.mjs', [
    'status', '--mode', 'task', '--agent', 'neko', '--state-dir', stateDir,
  ], { cwd: repo });
  assert.equal(executor.status, 0, executor.stdout + executor.stderr);
  const executorJson = parseJson(executor);
  assert.equal(executorJson.agent, 'neko');
  assert.equal(executorJson.stateDir, stateDir);
  assert.equal(typeof executorJson.sequence, 'number');
});

test('发布一致性：FRAMEWORK_VERSION、CHANGELOG 首个版本与 README 测试计数自洽', () => {
  const init = fs.readFileSync(path.join(repoRoot, 'scripts', 'init.mjs'), 'utf8');
  const version = /FRAMEWORK_VERSION = '([^']+)'/.exec(init)?.[1];
  const changelog = fs.readFileSync(path.join(repoRoot, 'CHANGELOG.md'), 'utf8');
  const firstVersion = /^## \[(\d+\.\d+\.\d+)\]/m.exec(changelog)?.[1];
  assert.ok(version, '未找到 FRAMEWORK_VERSION');
  assert.equal(firstVersion, version, 'CHANGELOG 首个版本条目必须等于 FRAMEWORK_VERSION');

  const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  const badge = Number(/tests-(\d+)%20passed/.exec(readme)?.[1]);
  assert.ok(badge > 0, 'README 徽章未找到测试总数');
  const verification = readme.slice(readme.indexOf('<a id="verification"></a>'));
  const table = new Map([...verification.matchAll(/\| `([a-z-]+\.(?:mjs|test\.mjs))` \| (\d+) \|/g)]
    .map((match) => [match[1], Number(match[2])]));
  assert.equal(table.size, 4, `验证表应列出四套件，实际 ${table.size}`);
  // 三个 node:test 套件：README 数字必须等于源码里顶层 test( 的真实数量
  for (const name of ['lifecycle.test.mjs', 'watcher-review.test.mjs', 'integration-review.test.mjs']) {
    const source = fs.readFileSync(path.join(repoRoot, 'scripts', 'test', name), 'utf8');
    const actual = source.split(/\r?\n/).filter((line) => line.startsWith('test(')).length;
    assert.equal(table.get(name), actual, `${name} 的 README 数字与真实用例数不一致`);
  }
  // smoke 是脚本式检查、无法静态计数：机检它自声明的 EXPECTED_CHECKS 与 README 一致
  // （smoke 运行末尾还会自检「实际检查数 === EXPECTED_CHECKS」，两侧夹住漂移）
  const smoke = fs.readFileSync(path.join(repoRoot, 'scripts', 'test', 'smoke.mjs'), 'utf8');
  const expectedChecks = Number(/const EXPECTED_CHECKS = (\d+)/.exec(smoke)?.[1]);
  assert.ok(expectedChecks > 0, 'smoke.mjs 未声明 EXPECTED_CHECKS');
  assert.equal(table.get('smoke.mjs'), expectedChecks, 'README 的 smoke 数字必须等于 smoke.mjs 的 EXPECTED_CHECKS');
  // 命令行注释里的数字必须与验证表一致（smoke 无法静态计数，靠表格与注释互相校验）
  for (const [, name, count] of verification.matchAll(
    /node (?:--test )?scripts\/test\/([a-z-]+\.(?:mjs|test\.mjs))[^\n]*# (\d+) 例/g,
  )) {
    assert.equal(Number(count), table.get(name), `${name} 的命令行注释与验证表不一致`);
  }
  assert.equal([...table.values()].reduce((sum, value) => sum + value, 0), badge,
    '徽章总数必须等于验证表四套件之和');
  for (const [, stated] of readme.matchAll(/(\d+) 项端到端测试/g)) {
    assert.equal(Number(stated), badge, '正文中的测试总数必须与徽章一致');
  }
});


test('chain-status：纯活跃链的轮次缺号仍然致命；归档与活跃之间的编号跳跃也致命', (t) => {
  const root = tempDir(t, 'atw-review-round-gap-');
  const repo = initGitRepo(path.join(root, 'repo'));
  writeJson(path.join(repo, 'teamwork.config.json'), {
    agents: [
      { id: 'boss', role: 'coordinator', host: HERE },
      { id: 'neko', role: 'executor', host: HERE },
    ],
  });
  ensureMailbox(repo);

  // 纯活跃链首轮误写成 R1（链内没有任何归档文件）→ 缺第 0 轮必须致命
  writeMailboxFile(repo, 'task', 'task-onlyR1-boss@neko.md', '# t\n');
  const only = runCli('chain-status.mjs', ['--json', '--chain', 'only'], { cwd: repo });
  assert.notEqual(only.status, 0, only.stdout + only.stderr);
  const onlyChain = parseJson(only).scopes[0].chains.find((entry) => entry.base === 'only');
  assert.equal(onlyChain.status, '异常');
  assert.match(onlyChain.errors.join('；'), /轮次缺号：缺第 0 轮/);
  fs.rmSync(path.join(repo, 'agentTeamWork', 'task', 'task-onlyR1-boss@neko.md'));

  // 归档 R1 + 活跃 R3（缺 R2）→ R2 缺口致命；R0 历史前置缺口仅审计
  writeMailboxFile(repo, 'task', 'task-skipR1-boss@neko.md', '# t\n', true);
  writeMailboxFile(repo, 'task', 'task-skipR3-boss@neko.md', '# t3\n');
  const skip = runCli('chain-status.mjs', ['--json', '--chain', 'skip'], { cwd: repo });
  assert.notEqual(skip.status, 0, skip.stdout + skip.stderr);
  const skipChain = parseJson(skip).scopes[0].chains.find((entry) => entry.base === 'skip');
  assert.equal(skipChain.status, '异常');
  assert.match(skipChain.errors.join('；'), /轮次缺号：缺第 2 轮/);
  assert.ok((skipChain.archiveNotes ?? []).some((note) => /缺第 0 轮/.test(note)), JSON.stringify(skipChain));
});
