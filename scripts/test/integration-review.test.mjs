import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  agentsSection, checkAgentsMarkers, computeWakePlan, normalizeAnswers, renderFullAgentsMd, sanitizeMachineId,
} from '../init.mjs';
import { parseRoadmap } from '../lib/roadmap.mjs';
import { validateTeamworkConfig } from '../lib/teamwork-config.mjs';
import * as wakeI from '../lib/wake.mjs';
import * as cfgI from '../lib/teamwork-config.mjs';
import * as snapI from '../lib/mailbox-snapshot.mjs';
import * as watchI from '../mailbox-watch.mjs';

import * as wakeI2 from '../lib/wake.mjs';
import * as csI2 from '../chain-status.mjs';
import * as cfgI2 from '../lib/teamwork-config.mjs';
import * as snapI2 from '../lib/mailbox-snapshot.mjs';
import * as watchI2 from '../mailbox-watch.mjs';
import * as initI2 from '../init.mjs';

const scriptsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(scriptsDir, '..');
const HERE = os.hostname();

function tempDir(t, prefix) {
  const created = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const root = fs.realpathSync.native(created);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function assertConciseAgentsSection(text) {
  const startMarker = '<!-- agentTeamWork:START -->';
  const endMarker = '<!-- agentTeamWork:END -->';
  const start = text.indexOf(startMarker);
  const end = text.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, 'AGENTS 受管段标记不完整');
  const managed = text.slice(start, end + endMarker.length);
  const lines = managed.split(/\r?\n/).length;
  const bytes = Buffer.byteLength(managed, 'utf8');
  assert.ok(lines <= 50, `AGENTS 受管段应保持简洁：${lines} 行`);
  assert.ok(bytes <= 4500, `AGENTS 受管段应保持简洁：${bytes} 字节`);
  for (const heading of ['### 角色与信箱', '### 监控布防', '### 任务与交付', '### 工作树、路线与门禁']) {
    assert.ok(managed.includes(heading), `AGENTS 缺少清晰分节：${heading}`);
  }
  return managed;
}

function runCli(script, args, options = {}) {
  return spawnSync(process.execPath, [path.join(scriptsDir, script), ...args], {
    cwd: options.cwd ?? repoRoot,
    env: { ...process.env, TEAMWORK_CONFIG: '', TEAMWORK_AGENT: '', TEAMWORK_HOST: '', ...(options.env ?? {}) },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120_000,
  });
}

function git(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_0: 'user.email',
      GIT_CONFIG_VALUE_0: 'review@test',
      GIT_CONFIG_KEY_1: 'user.name',
      GIT_CONFIG_VALUE_1: 'review',
      GIT_CONFIG_KEY_2: 'maintenance.auto',
      GIT_CONFIG_VALUE_2: 'false',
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

function baseEnv(extra = {}) {
  return {
    ...process.env,
    TEAMWORK_CONFIG: '',
    TEAMWORK_AGENT: '',
    TEAMWORK_HOST: '',
    TEAMWORK_WATCH_NO_REARM: '1',
    ...extra,
  };
}

function snapshotTree(root) {
  const entries = {};
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        entries[`${rel}/`] = 'dir';
        walk(full);
      } else if (entry.isFile()) {
        entries[rel] = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      } else {
        entries[rel] = 'other';
      }
    }
  };
  walk(root);
  return entries;
}

function spawnBackground(script, args, cwd, extraEnv = {}) {
  return spawn(process.execPath, [path.join(scriptsDir, script), ...args], {
    cwd,
    env: baseEnv(extraEnv),
    windowsHide: true,
    stdio: 'ignore',
  });
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    new Promise((resolve) => { setTimeout(resolve, 5_000); }),
  ]);
}

async function waitFor(predicate, timeoutMs = 15_000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => { setTimeout(resolve, intervalMs); });
  }
  return false;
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

test('init：旧 roadmap 配置无 designDir 且仓内旧文件存在时拒绝生成错位空模板', (t) => {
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
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);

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

  // file 以 design/ 开头但仓内旧文件不存在：仍要求显式 designDir，不生成 design/design 双层嵌套模板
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
    'scripts', 'docs', 'templates', 'config', 'assets',
    'cockpit.cmd', 'cockpit.sh',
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
  git(target, ['commit', '--allow-empty', '-q', '-m', 'init']);
  const result = spawnSync(process.execPath, [
    path.join(fwRoot, 'scripts', 'init.mjs'), '--yes', '--dir', target, '--coordinator', 'boss',
  ], { cwd: target, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const copiedRoot = path.join(target, 'scripts', 'agentTeamWork');
  assert.equal(fs.existsSync(path.join(copiedRoot, 'scripts', 'chain-status.mjs')), true);
  assert.equal(fs.existsSync(path.join(copiedRoot, 'scripts', 'doctor.mjs')), true);
  assert.equal(fs.existsSync(path.join(copiedRoot, 'scripts', 'mailbox-task.mjs')), true);
  assert.equal(fs.existsSync(path.join(copiedRoot, 'scripts', 'lib', 'task-protocol.mjs')), true);
  assert.equal(fs.existsSync(path.join(copiedRoot, 'scripts', 'cockpit.mjs')), true);
  assert.equal(fs.existsSync(path.join(copiedRoot, 'cockpit.cmd')), true);
  assert.equal(fs.existsSync(path.join(copiedRoot, 'cockpit.sh')), true);
  for (const asset of ['cockpit.html', 'cockpit.css', 'cockpit.core.js', 'cockpit.ui.js']) {
    assert.equal(fs.existsSync(path.join(copiedRoot, 'assets', asset)), true, `缺少驾驶舱资源：${asset}`);
  }
  for (const excluded of ['architecture.svg', 'hero.svg', 'logo.svg', 'cockpit-runtime.webp']) {
    assert.equal(fs.existsSync(path.join(copiedRoot, 'assets', excluded)), false, `不应复制非驾驶舱资源：${excluded}`);
  }
  assert.equal(fs.existsSync(path.join(copiedRoot, 'scripts', 'test')), false, '不复制 scripts/test');
  assert.equal(fs.existsSync(path.join(copiedRoot, 'README.md')), false, '不复制框架根 README.md');
  assert.equal(fs.existsSync(path.join(copiedRoot, 'docs', 'agent-onboarding.md')), true);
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
  git(selfFw, ['add', '-A']);
  git(selfFw, ['commit', '-q', '-m', 'fixture']);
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
  git(fedRepo, ['commit', '--allow-empty', '-q', '-m', 'init']);
  const fed = runCli('init.mjs', [
    '--yes', '--dir', fedRepo, '--coordinator', 'boss', '--executor', 'neko', '--machine', 'alpha', '--host', 'h',
  ], { cwd: fedRepo });
  assert.equal(fed.status, 0, fed.stdout + fed.stderr);
  const fedAgents = fs.readFileSync(path.join(fedRepo, 'AGENTS.md'), 'utf8');
  assert.equal(fedAgents.includes('\\'), false, fedAgents);
  assert.match(fedAgents, /--machine alpha/);
  assert.match(fedAgents, /`agentTeamWork\/alpha\/\{task,report\}\//);
  // F2 防呆：init 生成的段落必须带闭环定义与「交报告前必检」，不能只改 templates/
  assert.match(fedAgents, /自动模式（默认）闭环 = 常驻 worker（ensure）\+ 当前会话受跟踪 wait/);
  assert.match(fedAgents, /人工 pending 模式不挂 wait/);
  assert.match(fedAgents, /回合结束\/交报告前/);
  const managedFedAgents = assertConciseAgentsSection(fedAgents);
  assert.ok(managedFedAgents.includes('按机器域分目录'));
  assert.ok(managedFedAgents.includes('supersededBy'));

  const fedConfigPath = path.join(fedRepo, 'teamwork.config.json');
  const fedConfig = JSON.parse(fs.readFileSync(fedConfigPath, 'utf8'));
  fedConfig.roadmap = { file: 'roadmap.md', milestonesDir: 'milestones' };
  writeJson(fedConfigPath, fedConfig);
  const fedRoadmap = runCli('init.mjs', [
    '--yes', '--dir', fedRepo, '--coordinator', 'boss', '--machine', 'alpha', '--host', 'h',
  ], { cwd: fedRepo });
  assert.equal(fedRoadmap.status, 0, fedRoadmap.stdout + fedRoadmap.stderr);
  const managedFedRoadmap = assertConciseAgentsSection(fs.readFileSync(path.join(fedRepo, 'AGENTS.md'), 'utf8'));
  assert.match(managedFedRoadmap, /活路线图 `design\/roadmap\.md`/);

  const flatRepo = initGitRepo(path.join(root, 'flat'));
  writeJson(path.join(flatRepo, 'teamwork.config.json'), {
    agents: [
      { id: 'boss', role: 'coordinator', host: HERE },
      { id: 'neko', role: 'executor', host: HERE },
    ],
  });
  git(flatRepo, ['add', '-A']);
  git(flatRepo, ['commit', '-q', '-m', 'init']);
  const flat = runCli('init.mjs', ['--yes', '--dir', flatRepo, '--coordinator', 'boss'], { cwd: flatRepo });
  assert.equal(flat.status, 0, flat.stdout + flat.stderr);
  const flatAgents = fs.readFileSync(path.join(flatRepo, 'AGENTS.md'), 'utf8');
  assert.equal(flatAgents.includes('\\'), false, flatAgents);
  assert.equal(flatAgents.includes('--machine'), false, flatAgents);
  assert.match(flatAgents, /单机 flat 布局/);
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
  git(repo, ['commit', '--allow-empty', '-q', '-m', 'init']);
  const first = runCli('init.mjs', [
    '--yes', '--dir', repo, '--coordinator', 'boss', '--executor', 'neko',
  ], { cwd: repo });
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const firstJson = parseJson(first);
  assert.ok(firstJson.commitPaths.includes('delegations/.gitkeep'), JSON.stringify(firstJson.commitPaths));
  assert.ok(firstJson.commitCommands[0].argv.includes('delegations/.gitkeep'));
  assert.ok(firstJson.nextSteps.some((step) => step.includes('doctor.mjs')), JSON.stringify(firstJson.nextSteps));
  assert.equal(firstJson.nextSteps.some((step) => step.includes('smoke.mjs')), false, JSON.stringify(firstJson.nextSteps));

  const config = JSON.parse(fs.readFileSync(path.join(repo, 'teamwork.config.json'), 'utf8'));
  config.roadmap = { designDir: '.', file: 'design/roadmap.md', milestonesDir: 'design/milestones' };
  writeJson(path.join(repo, 'teamwork.config.json'), config);
  const second = runCli('init.mjs', ['--yes', '--dir', repo, '--coordinator', 'boss'], { cwd: repo });
  assert.equal(second.status, 0, second.stdout + second.stderr);
  const secondJson = parseJson(second);
  const commitStep = secondJson.nextSteps.find((step) => step.startsWith('提交落地'));
  assert.match(commitStep, /commitCommands/);
  assert.ok(secondJson.commitPaths.includes('delegations/.gitkeep'));
  assert.ok(secondJson.commitPaths.includes('design/roadmap.md'));
  assert.ok(secondJson.commitPaths.includes('design/milestones/.gitkeep'));
  assert.deepEqual(secondJson.commitCommands[0].argv.slice(0, 3), ['git', 'add', '--']);
  assert.ok(secondJson.commitCommands[0].argv.includes('design/roadmap.md'));
  assert.equal(secondJson.commitCommands[1].argv.includes('-m'), true);
  assert.ok(secondJson.commitCommands[1].argv.includes('--'));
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

test('文档与模板：任务模板、AGENTS 与 watcher 恢复契约自洽', () => {
  const template = fs.readFileSync(path.join(repoRoot, 'templates', 'task-template.md'), 'utf8');
  assert.match(template, /<mailboxDir>\/<machineId>\/report\/report-/);
  assert.match(template, /flat[\s\S]*省略/);
  assert.match(template, /pipefail/);
  const reportTemplate = fs.readFileSync(path.join(repoRoot, 'templates', 'report-template.md'), 'utf8');
  const reportTemplateLf = reportTemplate.replace(/\r\n/g, '\n');
  assert.match(reportTemplateLf, /^- 路线图事项：.*\r?\n- 大事项：.*\r?\n- 里程碑：/m);
  assert.match(reportTemplateLf.replace(/\n/g, '\r\n'), /^- 路线图事项：.*\r?\n- 大事项：.*\r?\n- 里程碑：/m);

  const agentsTemplate = fs.readFileSync(path.join(repoRoot, 'templates', 'AGENTS.teamwork.md'), 'utf8');
  assert.match(agentsTemplate, /任务版本（R\/v）/);
  assert.match(agentsTemplate, /修订字段/);
  assert.match(agentsTemplate, /实际执行的任务版本（R\/v）与执行批次/);
  assert.match(agentsTemplate, /监控布防（闭环）= 常驻 worker/);
  assert.match(agentsTemplate, /仅执行 `ensure` 不算布防完成/);
  assert.match(agentsTemplate, /结束回合 \/ 交报告前必检/);
  assert.match(agentsTemplate, /本机成员 watcher 异常兜底闭环/);
  assert.match(agentsTemplate, /Computer Use/);
  assert.match(agentsTemplate, /自动模式以该成员\s+`armed` 闭合/);
  for (const required of [
    '人工 `pending` 轮询模式不挂 `wait`', '单独明确授权', '目标 Agent 对话',
    '保留现场并上报', '不反复 `ensure`', '一成员一张恢复卡', '继续手动 pending 轮询，不挂 `wait`',
  ]) {
    assert.ok(agentsTemplate.includes(required), `AGENTS 模板缺少恢复边界：${required}`);
  }

  const protocol = fs.readFileSync(path.join(repoRoot, 'docs', 'protocol.md'), 'utf8');
  assert.match(protocol, /本机成员 watcher 异常的会话级兜底闭环/);
  assert.match(protocol, /Computer Use/);
  assert.match(protocol, /发送提醒不等于恢复完成/);
  assert.match(protocol, /WATCH_LOCK_CORRUPT[\s\S]*WATCH_STATE_CORRUPT/);
  for (const required of [
    '自动模式下缺 alive `wait` 才触发', '人工 `pending` 轮询模式不挂 `wait`',
    '单独明确授权桌面 GUI 自动化', '目标 Agent 对话输入区', '终端 shell 提示符', '继续手动 `pending` 轮询，不挂 `wait`',
  ]) {
    assert.ok(protocol.includes(required), `协议缺少恢复边界：${required}`);
  }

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
});

test('init：默认 roadmap designDir=design 落在仓内 design/，驾驶舱与手册随 init 入仓可执行', (t) => {
  const root = tempDir(t, 'atw-onboard-defaults-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# target\n', 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);

  const first = runCli('init.mjs', [
    '--yes', '--dir', repo, '--coordinator', 'boss', '--executor', 'neko', '--host', 'h',
  ], { cwd: repo });
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const fwRoot = path.join(repo, 'scripts', 'agentTeamWork');
  for (const rel of [
    'scripts/cockpit.mjs', 'cockpit.cmd', 'cockpit.sh', 'assets/cockpit.html',
    'docs/agent-onboarding.md', 'scripts/init.mjs',
  ]) {
    assert.equal(fs.existsSync(path.join(fwRoot, rel)), true, `缺少复制文件：${rel}`);
  }
  assert.equal(fs.existsSync(path.join(repo, 'cockpit.cmd')), false, '不占用仓根启动器文件名');
  const generatedAgents = fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8');
  const managedAgents = assertConciseAgentsSection(generatedAgents);
  assert.match(managedAgents, /成员 watcher 异常（主脑兜底）/);
  for (const required of [
    'Computer Use', '自动模式（默认）', '人工 pending 模式不挂 wait',
    'already_acknowledged', 'supersededBy', 'WATCH_ACK_MISMATCH',
    '单独明确授权', '全部默认', '保留现场并上报', '不反复 ensure/注入',
    '目标 Agent 对话区', '非目标 shell/编辑器', '一成员一张恢复卡',
    '人工 ensure → pending/ack → 继续手动 pending（不挂 wait）',
  ]) {
    assert.ok(managedAgents.includes(required), `AGENTS 受管段缺少关键规则：${required}`);
  }
  assert.match(managedAgents, /自动模式 armed 才闭合/);

  const copiedCockpitStatus = spawnSync(process.execPath, [
    path.join(fwRoot, 'scripts', 'cockpit.mjs'), '--status',
  ], { cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  assert.equal(copiedCockpitStatus.status, 0, copiedCockpitStatus.stdout + copiedCockpitStatus.stderr);

  // 不写 designDir：默认 design（项目仓内、框架目录之外），示例默认 file 为 roadmap.md；
  // 预置 design/ 下用户未跟踪文件，验证提交提示不会整目录裹挟。
  const configPath = path.join(repo, 'teamwork.config.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  config.roadmap = { file: 'roadmap.md', milestonesDir: 'milestones' };
  writeJson(configPath, config);
  fs.mkdirSync(path.join(repo, 'design'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'design', 'user-draft.txt'), 'user private draft\n', 'utf8');
  const second = spawnSync(process.execPath, [
    path.join(fwRoot, 'scripts', 'init.mjs'), '--yes', '--dir', repo, '--coordinator', 'boss', '--host', 'h',
  ], { cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  assert.equal(second.status, 0, second.stdout + second.stderr);
  const summary = JSON.parse(second.stdout);
  assert.equal(summary.config.action, 'kept');
  assert.equal(summary.roadmapScaffold.designDir, 'design');
  assert.equal(summary.roadmapScaffold.designRoot, path.join(repo, 'design'));
  assert.equal(fs.existsSync(path.join(repo, 'design', 'roadmap.md')), true);
  assert.equal(fs.existsSync(path.join(repo, 'design', 'milestones')), true);
  assert.equal(fs.existsSync(path.resolve(repo, '..', 'design')), false);

  const commitHint = summary.nextSteps[0];
  assert.match(commitHint, /^提交落地（路径限定/);
  assert.equal(commitHint.includes(' && '), false, commitHint);
  assert.deepEqual(summary.commitCommands[0].cwd, repo);
  assert.deepEqual(summary.commitCommands[0].argv.slice(0, 3), ['git', 'add', '--']);
  const addPaths = summary.commitCommands[0].argv.slice(3);
  assert.ok(addPaths.includes('design/roadmap.md'), addPaths.join(', '));
  assert.ok(addPaths.includes('design/milestones/.gitkeep'), addPaths.join(', '));
  assert.ok(!addPaths.includes('design'), `不应整目录 add design：${addPaths.join(', ')}`);
  assert.ok(!addPaths.some((p) => p.includes('user-draft.txt')), addPaths.join(', '));
  git(repo, ['add', '--', ...addPaths]);
  const stagedAfterHint = git(repo, ['diff', '--cached', '--name-only']).split(/\r?\n/).filter(Boolean);
  assert.ok(stagedAfterHint.includes('design/roadmap.md'));
  assert.ok(!stagedAfterHint.includes('design/user-draft.txt'), '用户未跟踪草稿不应被暂存');
  const commitArgv = summary.commitCommands[1].argv;
  assert.deepEqual(commitArgv.slice(0, 3), ['git', 'commit', '-m']);
  assert.ok(commitArgv.indexOf('--') > 3, 'commit 也必须带路径限定');
  assert.deepEqual(commitArgv.slice(commitArgv.indexOf('--') + 1), addPaths);
  git(repo, ['reset', '-q']);

  const roadmapText = fs.readFileSync(path.join(repo, 'design', 'roadmap.md'), 'utf8');
  assert.match(roadmapText, /随项目 Git 管理同步/);
  assert.doesNotMatch(roadmapText, /项目外设计文件夹/);
  const roadmapAgents = assertConciseAgentsSection(fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8'));
  assert.match(roadmapAgents, /活路线图 `design\/roadmap\.md`/);
});

test('文档与配置：短 Runbook 契约与 README/CI 自洽（inspect/plan/apply/doctor）', (t) => {
  const example = JSON.parse(fs.readFileSync(path.join(repoRoot, 'config', 'teamwork.config.example.json'), 'utf8'));
  assert.equal(example.roadmap.designDir, 'design');
  assert.equal(example.roadmap.file, 'roadmap.md');
  assert.doesNotThrow(() => validateTeamworkConfig(example));
  assert.equal(validateTeamworkConfig({
    agents: [{ id: 'boss', role: 'coordinator', host: HERE }],
    roadmap: { file: 'roadmap.md', milestonesDir: 'milestones' },
  }).roadmap.designDir, 'design');

  const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  assert.match(readme, /被用户指派为主脑/);
  assert.match(readme, /docs\/agent-onboarding\.md/);
  assert.match(readme, /```text\r?\n引入这个协作框架 https:\/\/github\.com\/Zehee\/agentTeamWork，你是主脑，按它的文档完成初始化配置。\r?\n```/);
  assert.doesNotMatch(readme, /<本仓库地址>|<框架地址>/);
  const aiEntryStart = readme.indexOf('> **🤖');
  const quickStartStart = readme.indexOf('<a id="quick-start"></a>');
  const whyStart = readme.indexOf('<a id="why"></a>');
  const mechanismsStart = readme.indexOf('<a id="mechanisms"></a>');
  const federationStart = readme.indexOf('<a id="federation"></a>');
  assert.ok(aiEntryStart >= 0 && aiEntryStart < quickStartStart && quickStartStart < whyStart,
    'README 应按 AI 入口 → 快速开始 → 项目介绍排序');
  assert.ok(whyStart < mechanismsStart && mechanismsStart < federationStart, 'README 核心机制位置异常');
  const aiEntry = readme.slice(aiEntryStart, quickStartStart);
  assert.doesNotMatch(aiEntry, /引入这个协作框架|给用户的极简用法|--inspect/);
  const quickStart = readme.slice(quickStartStart, whyStart);
  assert.equal((readme.match(/## 🚀 快速开始/g) ?? []).length, 1);
  assert.doesNotMatch(quickStart, /方式 B|前置条件|--inspect|--plan|旧 CLI|真实终端|```bash/);
  const mechanisms = readme.slice(mechanismsStart, federationStart);
  for (const required of ['--inspect', '--plan --answers', '--yes --answers', 'commitPaths', 'commitCommands', 'doctor --json']) {
    assert.ok(mechanisms.includes(required), `核心机制缺少初始化原理：${required}`);
  }
  assert.doesNotMatch(readme, /默认项目外平级|设计文档默认落项目外|默认 \.\.\/design/);
  for (const required of [
    '--inspect', '--plan --answers', '--yes --answers', 'doctor.mjs', 'worker-only', '未完全布防', '旧 CLI',
    'inspect → plan → apply → doctor', '运行所需框架副本', '不含开发测试与品牌资源',
    '本机固定 executor 按显式列表增删', 'commitCommands', 'summary.ok',
  ]) {
    assert.ok(readme.includes(required), `README 缺少新流程说明：${required}`);
  }
  assert.equal(readme.includes('含全部脚本'), false, 'README 不应再声称复制含全部脚本');
  assert.equal(readme.includes('未列出成员保留'), false, '旧 CLI --force 说明必须区分 remote/subagent 与本机固定 executor');

  const runbook = fs.readFileSync(path.join(repoRoot, 'docs', 'agent-onboarding.md'), 'utf8').replace(/\r\n/g, '\n');
  const runbookLines = runbook.split('\n').length - (runbook.endsWith('\n') ? 1 : 0);
  assert.ok(runbookLines >= 150 && runbookLines <= 220, `Runbook 行数应在 150～220，实际 ${runbookLines}`);

  // answers JSON 示例必须可直接复制通过严格 schema（无重名、无占位 host/machine、显式布尔授权）
  const jsonBlock = /```json\n([\s\S]*?)\n```/.exec(runbook);
  assert.ok(jsonBlock, '未找到 Runbook answers JSON 示例');
  const sampleAnswers = JSON.parse(jsonBlock[1]);
  assert.doesNotThrow(() => normalizeAnswers(sampleAnswers, 'Runbook 示例'), 'Runbook answers 示例必须合法');
  assert.deepEqual(sampleAnswers.executors, ['neko']);
  assert.equal(sampleAnswers.commitAuthorized, true);
  assert.equal(sampleAnswers.createWorktrees, true);
  assert.equal(sampleAnswers.roadmap.mode, 'disable');
  assert.equal(sampleAnswers.transport.mode, 'disable');
  assert.equal('host' in sampleAnswers, false);
  assert.equal('machine' in sampleAnswers, false);
  assert.equal(JSON.stringify(sampleAnswers).includes('<'), false, '示例不应包含占位字符串');

  const template = fs.readFileSync(path.join(repoRoot, 'templates', 'roadmap-template.md'), 'utf8');
  assert.match(template, /随项目 Git 管理同步/);
  assert.doesNotMatch(template, /项目外设计文件夹/);
  assert.doesNotMatch(runbook, /与树内身份文件不一致触发/);
  const protocol = fs.readFileSync(path.join(repoRoot, 'docs', 'protocol.md'), 'utf8');
  assert.match(protocol, /优先于树内身份文件/);

  // 新短手册必须覆盖的命令、能力契约、授权/退阶、结构化 argv 与 doctor 口径
  for (const required of [
    '本文档适用声明', '不要执行本手册', '临时目录', 'sourceFramework.commit', 'version',
    '受跟踪后台任务', '自动唤醒', '人工 `pending` 轮询',
    '--inspect --dir', 'fresh', 'join', 'existing', 'flat', 'docs', 'doc', 'design',
    'transport', 'fetch',
    'coordinator', 'executors', 'machine', 'host', 'remoteExecutors', 'subagents',
    'commitAuthorized', 'createWorktrees', 'keep', 'disable', 'enable', 'roadmap.md', '不可省略',
    '相对项目主仓根', '后两者相对 `designDir`',
    '仅 `enabled: true` 时含 `migration`',
    '不能写进 `teamwork.config.json`', '省略 `executors`', '有 upstream 且采纳默认收信',
    '不授权本地提交', '替换字段',
    '--plan --answers', 'blockers', 'warnings', 'commitPaths', 'commitCommands', 'worktrees.items[]', 'nextActions',
    '--yes --answers', 'scripts/agentTeamWork/scripts',
    'INIT_LEGACY_COPY_RESIDUE', 'RUNTIME_LEGACY_COPY_RESIDUE',
    '禁止 `git add -A`', 'git add --', 'git commit', 'nothing to commit', 'awaiting-commit', '不 push',
    'current-head', '初始 commit', '主脑不代做基线提交',
    'commands', 'argv', '<INIT_SHA>', 'worktree-sync.mjs', 'identity.mjs init', 'scheduled === true',
    'ensure --mode report', 'pending', 'ack --notification', 'wait --mode report --after-sequence',
    'sequence', '+ 1', 'waitPresences',
    'CLI', 'SkyDrive', '防串窗', '2 分钟', '3 次动作', '标准自助操作卡', '一执行者一卡',
    '```text', '好了', 'whoami', '按 `AGENTS.md` 循环',
    '运行时值', '自然语言', '不把占位符留给最终用户',
    'doctor.mjs', '--json', 'summary.ok', 'armed: true', 'worker-only', 'wait-only', '未完全布防',
    'waitObserved', 'watchers.notRequired', '不要重复开新窗口', '不重开窗口',
    '人工 `pending` 轮询模式', '已配置、人工 pending 轮询',
    '不要原地阻塞空等',
    'cockpit.mjs', '--launch', 'designDir',
    '临时 clone 目录', '可安全删除', '用户提供的本地框架目录必须保留',
    '不重跑整份手册', 'git reset', 'git worktree prune',
  ]) {
    assert.ok(runbook.includes(required), `Runbook 缺少关键契约内容：${required}`);
  }
  // 已收回代码的实现细节（手写名册脚本、MACHINE_FLAG、旧 init 错误处理）不得回流
  for (const forbidden of [
    '__MODIFY_ROSTER__', 'validateTeamworkConfig', 'pathToFileURL', 'stripBom',
    'MACHINE_FLAG', 'INIT_HOST_TAKEN', 'INIT_MACHINE_HOST_CONFLICT', 'WATCH_ACK_MISMATCH',
    '--yes --coordinator', '--force', '确认单', '收敛确认单', '第二次总确认', '522 行',
    '无尖括号占位符', '或明确授权补一次基线 commit', '不提交、不建树',
  ]) {
    assert.equal(runbook.includes(forbidden), false, `Runbook 不应再包含已收回实现细节：${forbidden}`);
  }

  const workflow = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'test.yml'), 'utf8');
  for (const required of [
    'pull_request:', 'branches: [main]', 'fail-fast: false',
    'ubuntu-latest', 'windows-latest', 'macos-15-intel', "'18'", "'24'",
    'timeout-minutes: 30', 'GIT_TERMINAL_PROMPT', 'contents: read',
    'node scripts/test/smoke.mjs',
    'node --test scripts/test/lifecycle.test.mjs',
    'node --test scripts/test/watcher-review.test.mjs',
    'node --test scripts/test/integration-review.test.mjs',
  ]) {
    assert.ok(workflow.includes(required), `CI workflow 缺少关键配置：${required}`);
  }
  assert.doesNotMatch(workflow, /npm (?:install|ci|publish)/);
  assert.doesNotMatch(workflow, /contents: write|git (?:push|tag)|create-release/);
});

test('init 迁移预检：旧默认 ../design 外置活路线图未写 designDir 时拦截且原位选项可用', (t) => {
  const root = tempDir(t, 'atw-mig-ext-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.mkdirSync(path.join(root, 'design', 'milestones'), { recursive: true });
  const extRoadmap = path.join(root, 'design', 'roadmap.md');
  const content = '# 外部真实路线图\n\n## 大事项：`shop`\n';
  fs.writeFileSync(extRoadmap, content, 'utf8');
  const cfgPath = path.join(repo, 'teamwork.config.json');
  writeJson(cfgPath, {
    machines: [{ id: 'alpha', host: HERE, agents: [{ id: 'boss', role: 'coordinator' }] }],
    roadmap: { file: 'roadmap.md', milestonesDir: 'milestones' },
  });
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);

  const blocked = runCli('init.mjs', [
    '--yes', '--dir', repo, '--machine', 'alpha', '--coordinator', 'boss',
  ], { cwd: repo });
  assert.notEqual(blocked.status, 0, blocked.stdout + blocked.stderr);
  assert.match(blocked.stderr, /INIT_ROADMAP_MIGRATION/);
  assert.ok(blocked.stderr.includes('旧默认外置目录'), blocked.stderr);
  assert.ok(blocked.stderr.includes('"designDir": "../design"'), blocked.stderr);
  assert.equal(fs.existsSync(path.join(repo, 'design')), false, '不得生成仓内错位空模板');
  assert.equal(fs.existsSync(path.join(repo, 'agentTeamWork')), false, '预检失败不得落任何骨架');
  assert.equal(fs.readFileSync(extRoadmap, 'utf8'), content, '外置旧文件不被改动');

  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.roadmap.designDir = '../design';
  writeJson(cfgPath, cfg);
  const keptExternal = runCli('init.mjs', [
    '--yes', '--dir', repo, '--machine', 'alpha', '--coordinator', 'boss',
  ], { cwd: repo });
  assert.equal(keptExternal.status, 0, keptExternal.stdout + keptExternal.stderr);
  assert.equal(parseJson(keptExternal).roadmapScaffold.fileCreated, false);
  assert.equal(fs.existsSync(path.join(repo, 'design')), false);
  assert.equal(fs.readFileSync(extRoadmap, 'utf8'), content);

  // 组合场景：旧默认外置嵌套文件 + file/milestonesDir 均带 design/ 前缀——报错给出的外置保留与迁入方案都必须真实可执行
  const rootC = tempDir(t, 'atw-mig-combo-');
  const repoC = initGitRepo(path.join(rootC, 'repo'));
  fs.mkdirSync(path.join(rootC, 'design', 'design', 'milestones'), { recursive: true });
  fs.mkdirSync(path.join(rootC, 'design', 'design', 'design', 'milestones'), { recursive: true });
  fs.writeFileSync(path.join(rootC, 'design', 'design', 'roadmap.md'), '# COMBO EXT REAL\n', 'utf8');
  writeJson(path.join(repoC, 'teamwork.config.json'), {
    machines: [{ id: 'alpha', host: HERE, agents: [{ id: 'boss', role: 'coordinator' }] }],
    roadmap: { file: 'design/roadmap.md', milestonesDir: 'design/milestones' },
  });
  git(repoC, ['add', '-A']);
  git(repoC, ['commit', '-q', '-m', 'init']);
  const cBlocked = runCli('init.mjs', [
    '--yes', '--dir', repoC, '--machine', 'alpha', '--coordinator', 'boss',
  ], { cwd: repoC });
  assert.notEqual(cBlocked.status, 0, cBlocked.stdout + cBlocked.stderr);
  assert.match(cBlocked.stderr, /INIT_ROADMAP_MIGRATION/);

  // 方案：保持外置（含旧嵌套字面路径）——显式 ../design 不被仓内命名守卫误拦
  const cfgKeepExt = {
    machines: [{ id: 'alpha', host: HERE, agents: [{ id: 'boss', role: 'coordinator' }] }],
    roadmap: { designDir: '../design', file: 'design/roadmap.md', milestonesDir: 'design/milestones' },
  };
  writeJson(path.join(repoC, 'teamwork.config.json'), cfgKeepExt);
  const rKeepExt = runCli('init.mjs', [
    '--yes', '--dir', repoC, '--machine', 'alpha', '--coordinator', 'boss',
  ], { cwd: repoC });
  assert.equal(rKeepExt.status, 0, '外置保留选项不得被自身守卫拒绝：' + rKeepExt.stderr);
  assert.equal(parseJson(rKeepExt).roadmapScaffold.fileCreated, false);

  // 另起一仓验证报错里给出的迁入仓内去前缀方案同样通过预检
  const rootM = tempDir(t, 'atw-mig-combo-move-');
  const repoM = initGitRepo(path.join(rootM, 'repo'));
  fs.mkdirSync(path.join(rootM, 'design', 'design'), { recursive: true });
  fs.writeFileSync(path.join(rootM, 'design', 'design', 'roadmap.md'), '# MOVE EXT REAL\n', 'utf8');
  writeJson(path.join(repoM, 'teamwork.config.json'), {
    machines: [{ id: 'alpha', host: HERE, agents: [{ id: 'boss', role: 'coordinator' }] }],
    roadmap: { file: 'design/roadmap.md', milestonesDir: 'design/milestones' },
  });
  git(repoM, ['add', '-A']);
  git(repoM, ['commit', '-q', '-m', 'init']);
  const mBlocked = runCli('init.mjs', [
    '--yes', '--dir', repoM, '--machine', 'alpha', '--coordinator', 'boss',
  ], { cwd: repoM });
  assert.notEqual(mBlocked.status, 0);
  assert.ok(!mBlocked.stderr.includes(`"designDir": "design", "file": "design/`), '不得给出带双前缀的 designDir:design 迁移配置');
  // 模拟主脑把外置旧文件迁入仓内 design/roadmap.md 后按去前缀配置写入
  fs.mkdirSync(path.join(repoM, 'design'), { recursive: true });
  fs.copyFileSync(path.join(rootM, 'design', 'design', 'roadmap.md'), path.join(repoM, 'design', 'roadmap.md'));
  writeJson(path.join(repoM, 'teamwork.config.json'), {
    machines: [{ id: 'alpha', host: HERE, agents: [{ id: 'boss', role: 'coordinator' }] }],
    roadmap: { designDir: 'design', file: 'roadmap.md', milestonesDir: 'milestones' },
  });
  const rMoved = runCli('init.mjs', [
    '--yes', '--dir', repoM, '--machine', 'alpha', '--coordinator', 'boss',
  ], { cwd: repoM });
  assert.equal(rMoved.status, 0, rMoved.stderr);
  assert.equal(parseJson(rMoved).roadmapScaffold.fileCreated, false);
  assert.equal(fs.readFileSync(path.join(repoM, 'design', 'roadmap.md'), 'utf8'), '# MOVE EXT REAL\n');
});

test('init 迁移预检：仓根旧文件与混合前缀只承诺实际计算不变的路径', (t) => {
  const root = tempDir(t, 'atw-mig-root-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'roadmap.md'), '# ROOT REAL\n', 'utf8');
  const cfgPath = path.join(repo, 'teamwork.config.json');
  writeJson(cfgPath, {
    machines: [{ id: 'alpha', host: HERE, agents: [{ id: 'boss', role: 'coordinator' }] }],
    roadmap: { file: 'roadmap.md', milestonesDir: 'milestones' },
  });
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const blocked = runCli('init.mjs', [
    '--yes', '--dir', repo, '--machine', 'alpha', '--coordinator', 'boss',
  ], { cwd: repo });
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /INIT_ROADMAP_MIGRATION/);
  assert.ok(blocked.stderr.includes('designDir": "."'), blocked.stderr);
  assert.ok(blocked.stderr.includes(path.resolve(repo, 'roadmap.md')), blocked.stderr);
  assert.ok(!blocked.stderr.includes('两种解析结果都不改变'), blocked.stderr);
  assert.ok(!blocked.stderr.includes('两种迁移都不'), blocked.stderr);

  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.roadmap.designDir = '.';
  writeJson(cfgPath, cfg);
  const migrated = runCli('init.mjs', [
    '--yes', '--dir', repo, '--machine', 'alpha', '--coordinator', 'boss',
  ], { cwd: repo });
  assert.equal(migrated.status, 0, migrated.stdout + migrated.stderr);
  assert.equal(parseJson(migrated).roadmapScaffold.fileCreated, false);
  assert.equal(fs.readFileSync(path.join(repo, 'roadmap.md'), 'utf8'), '# ROOT REAL\n');
  assert.equal(fs.existsSync(path.join(repo, 'design', 'roadmap.md')), false);

  const root2 = tempDir(t, 'atw-mig-mixed-');
  const repo2 = initGitRepo(path.join(root2, 'repo'));
  fs.mkdirSync(path.join(repo2, 'design'), { recursive: true });
  fs.writeFileSync(path.join(repo2, 'design', 'roadmap.md'), '# DESIGN REAL\n', 'utf8');
  writeJson(path.join(repo2, 'teamwork.config.json'), {
    machines: [{ id: 'alpha', host: HERE, agents: [{ id: 'boss', role: 'coordinator' }] }],
    roadmap: { file: 'design/roadmap.md', milestonesDir: 'milestones' },
  });
  const mixed = runCli('init.mjs', [
    '--yes', '--dir', repo2, '--machine', 'alpha', '--coordinator', 'boss',
  ], { cwd: repo2 });
  assert.notEqual(mixed.status, 0);
  assert.match(mixed.stderr, /INIT_ROADMAP_MIGRATION/);
  assert.ok(mixed.stderr.includes('保留原目标路径不变'), mixed.stderr);
  assert.ok(!mixed.stderr.includes('解析位置与上面完全相同'), mixed.stderr);
});

test('init 预检：显式 designDir 双层嵌套、Windows 大小写前缀与框架目录内 designDir 拒绝', (t) => {
  const root = tempDir(t, 'atw-preflight-matrix-');
  const runCase = (name, roadmapObj) => {
    const repo = initGitRepo(path.join(root, name));
    writeJson(path.join(repo, 'teamwork.config.json'), {
      machines: [{ id: 'alpha', host: HERE, agents: [{ id: 'boss', role: 'coordinator' }] }],
      roadmap: roadmapObj,
    });
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'init']);
    const result = runCli('init.mjs', [
      '--yes', '--dir', repo, '--machine', 'alpha', '--coordinator', 'boss',
    ], { cwd: repo });
    return { repo, result };
  };

  const dup = runCase('explicit-dup', {
    designDir: 'design', file: 'design/roadmap.md', milestonesDir: 'design/milestones',
  });
  assert.notEqual(dup.result.status, 0);
  assert.match(dup.result.stderr, /INIT_ROADMAP_MIGRATION/);
  assert.equal(fs.existsSync(path.join(dup.repo, 'design', 'design')), false);

  const inFw = runCase('inside-fw', {
    designDir: 'scripts/agentTeamWork/design', file: 'roadmap.md', milestonesDir: 'milestones',
  });
  assert.notEqual(inFw.result.status, 0);
  assert.match(inFw.result.stderr, /INIT_CONFIG_INVALID/);
  assert.equal(fs.existsSync(path.join(inFw.repo, 'scripts', 'agentTeamWork', 'design')), false);

  if (process.platform === 'win32') {
    const winCase = runCase('win-uppercase', {
      file: 'Design/roadmap.md', milestonesDir: 'Design/milestones',
    });
    assert.notEqual(winCase.result.status, 0);
    assert.match(winCase.result.stderr, /INIT_ROADMAP_MIGRATION/);
  }

  const legit = runCase('legit-subdir', {
    designDir: 'docs/design', file: 'roadmap.md', milestonesDir: 'milestones',
  });
  assert.equal(legit.result.status, 0, legit.result.stdout + legit.result.stderr);
  assert.equal(fs.existsSync(path.join(legit.repo, 'docs', 'design', 'roadmap.md')), true);
  const legitJson = parseJson(legit.result);
  assert.ok(legitJson.commitPaths.includes('docs/design/roadmap.md'));
  const legitAddPaths = legitJson.commitCommands[0].argv.slice(3);
  assert.ok(legitAddPaths.includes('docs/design/roadmap.md'));
  assert.ok(!legitAddPaths.some((tok) => tok === 'docs' || tok === 'docs/design' || tok === 'docs/design/milestones'));

  const msOnly = runCase('ms-only-prefix', {
    file: 'roadmap.md', milestonesDir: 'design/milestones',
  });
  assert.notEqual(msOnly.result.status, 0);
  assert.match(msOnly.result.stderr, /INIT_ROADMAP_MIGRATION/);
  assert.ok(msOnly.result.stderr.includes('任务图目录会拼到'), msOnly.result.stderr);
  assert.ok(!msOnly.result.stderr.includes('活路线图会拼到'), msOnly.result.stderr);

  // junction / 符号链接指向框架副本目录时也不能绕过 designDir 位置守卫
  const jRepo = initGitRepo(path.join(root, 'junction-case'));
  const fwDir = path.join(jRepo, 'scripts', 'agentTeamWork');
  fs.mkdirSync(fwDir, { recursive: true });
  const linkDir = path.join(jRepo, 'linked-fw');
  let linkMade = false;
  try {
    fs.symlinkSync(fwDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    linkMade = true;
  } catch { /* 无权限创建链接的环境跳过此子断言 */ }
  if (linkMade) {
    writeJson(path.join(jRepo, 'teamwork.config.json'), {
      machines: [{ id: 'alpha', host: HERE, agents: [{ id: 'boss', role: 'coordinator' }] }],
      roadmap: { designDir: 'linked-fw/design', file: 'roadmap.md', milestonesDir: 'milestones' },
    });
    const jRes = runCli('init.mjs', [
      '--yes', '--dir', jRepo, '--machine', 'alpha', '--coordinator', 'boss',
    ], { cwd: jRepo });
    assert.notEqual(jRes.status, 0, 'junction 指向框架目录时应拒绝');
    assert.match(jRes.stderr, /INIT_CONFIG_INVALID/);
    assert.equal(fs.existsSync(path.join(fwDir, 'design')), false);
  }

  // 目录名以两个点开头的相对段（如 ..design）不是父目录逃逸，也不得被误判为框架目录外
  const dotDot = runCase('dot-dot-name', {
    designDir: 'scripts/agentTeamWork/..design', file: 'roadmap.md', milestonesDir: 'milestones',
  });
  assert.notEqual(dotDot.result.status, 0, '..design 位于框架目录内必须拒绝');
  assert.match(dotDot.result.stderr, /INIT_CONFIG_INVALID/);
  assert.equal(fs.existsSync(path.join(dotDot.repo, 'scripts', 'agentTeamWork', '..design')), false);
});

test('驾驶舱启动器：仓内副本布局下从仓外 cwd 调用均能命中同级 cockpit.mjs 并传递参数', (t) => {
  const root = tempDir(t, 'atw-launcher-cwd-');
  const fwCopy = path.join(root, 'proj', 'scripts', 'agentTeamWork');
  fs.mkdirSync(path.join(fwCopy, 'scripts'), { recursive: true });
  for (const name of ['cockpit.cmd', 'cockpit.sh']) {
    fs.copyFileSync(path.join(repoRoot, name), path.join(fwCopy, name));
  }
  fs.writeFileSync(path.join(fwCopy, 'scripts', 'cockpit.mjs'),
    'import fs from "node:fs";\nfs.writeFileSync(process.env.STUB_OUT, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2) }));\n',
    'utf8');

  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const verifyOut = (file) => {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(data.argv, ['--launch', 'tag']);
    assert.equal(norm(data.cwd), norm(fwCopy), '启动器应 cd 到自身所在目录再执行脚本');
  };

  if (process.platform === 'win32') {
    const outCmd = path.join(root, 'out-cmd.json');
    const r1 = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', path.join(fwCopy, 'cockpit.cmd'), 'tag'], {
      cwd: root,
      env: { ...process.env, STUB_OUT: outCmd },
      encoding: 'utf8', windowsHide: true, timeout: 30_000,
    });
    assert.equal(r1.status, 0, r1.stdout + r1.stderr);
    verifyOut(outCmd);
  }

  const hasBash = !spawnSync('bash', ['--version'], { stdio: 'ignore', windowsHide: true }).error;
  if (process.platform !== 'win32' || hasBash) {
    const outSh = path.join(root, 'out-sh.json');
    const r2 = spawnSync('bash', [path.join(fwCopy, 'cockpit.sh'), 'tag'], {
      cwd: root,
      env: { ...process.env, STUB_OUT: outSh },
      encoding: 'utf8', windowsHide: true, timeout: 30_000,
    });
    assert.equal(r2.status, 0, r2.stdout + r2.stderr);
    verifyOut(outSh);
  }

  // 失败退出码透传：桩返回非零码时两个启动器都必须透传该退出码（不被 endlocal 吞掉）
  fs.writeFileSync(path.join(fwCopy, 'scripts', 'cockpit.mjs'), 'process.exit(7);\n', 'utf8');
  if (process.platform === 'win32') {
    const rFail = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', path.join(fwCopy, 'cockpit.cmd'), 'tag'], {
      cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30_000,
    });
    assert.equal(rFail.status, 7, `cockpit.cmd 应透传退出码 7：stdout=${rFail.stdout} stderr=${rFail.stderr}`);
  }
  if (process.platform !== 'win32' || hasBash) {
    const rShFail = spawnSync('bash', [path.join(fwCopy, 'cockpit.sh'), 'tag'], {
      cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30_000,
    });
    assert.equal(rShFail.status, 7, `cockpit.sh 应透传退出码 7：stdout=${rShFail.stdout} stderr=${rShFail.stderr}`);
  }

  // 缺少 cockpit.mjs 分支必须返回退出码 1 并给出提示
  fs.renameSync(path.join(fwCopy, 'scripts', 'cockpit.mjs'), path.join(fwCopy, 'scripts', 'cockpit.mjs.bak'));
  if (process.platform === 'win32') {
    const rMissing = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', path.join(fwCopy, 'cockpit.cmd'), 'tag'], {
      cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30_000,
    });
    assert.equal(rMissing.status, 1, '缺脚本时 cockpit.cmd 必须 exit 1');
    assert.match(rMissing.stderr, /cockpit\.mjs not found/);
  }
  if (process.platform !== 'win32' || hasBash) {
    const rShMissing = spawnSync('bash', [path.join(fwCopy, 'cockpit.sh'), 'tag'], {
      cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30_000,
    });
    assert.equal(rShMissing.status, 1, '缺脚本时 cockpit.sh 必须 exit 1');
    assert.match(rShMissing.stderr, /cockpit\.mjs not found/);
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
  assert.match(text.stdout, /（纯归档链 1 条已折叠；全量列表用 --json）/);
  assert.match(text.stdout, /~ CHAIN_ARCHIVE_SUMMARY: 共 \d+ 条归档审计提示（明细用 --json 查看全量）/);
  assert.equal(text.stdout.includes('CHAIN_ARCHIVE_INCONSISTENT'), false);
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

  const text = runCli('chain-status.mjs', ['--chain', 'orphan'], { cwd: repo });
  assert.equal(text.status, 0, text.stdout + text.stderr);
  assert.match(text.stdout, /无任务书/);
  assert.doesNotMatch(text.stdout, /Rnull/);

  const defaultText = runCli('chain-status.mjs', [], { cwd: repo });
  assert.equal(defaultText.status, 0, defaultText.stdout + defaultText.stderr);
  assert.doesNotMatch(defaultText.stdout, /无任务书/);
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

test('init --inspect：fresh/existing/自定义机器段/损坏配置结构化且只读无写盘', (t) => {
  const root = tempDir(t, 'atw-inspect-');
  const fresh = initGitRepo(path.join(root, 'fresh'));
  fs.writeFileSync(path.join(fresh, 'README.md'), '# fresh\n');
  git(fresh, ['add', '-A']);
  git(fresh, ['commit', '-q', '-m', 'init']);
  const freshBefore = snapshotTree(fresh);
  const freshRes = runCli('init.mjs', ['--inspect', '--dir', fresh], { cwd: fresh });
  assert.equal(freshRes.status, 0, freshRes.stdout + freshRes.stderr);
  const freshJson = parseJson(freshRes);
  assert.equal(freshJson.mode, 'inspect');
  assert.equal(freshJson.readOnly, true);
  assert.equal(freshJson.scenario, 'fresh');
  assert.equal(freshJson.config.exists, false);
  assert.equal(freshJson.config.status, 'missing');
  assert.equal(freshJson.config.error, null);
  assert.equal(freshJson.config.valid, false);
  assert.deepEqual(freshJson.blockers, []);
  assert.equal(freshJson.git.hasInitialCommit, true);
  assert.match(freshJson.git.head, /^[0-9a-f]{40}$/);
  assert.equal(freshJson.git.initialCommit, freshJson.git.rootCommits[0]);
  assert.equal(freshJson.host.hostname, HERE);
  assert.equal(freshJson.host.candidateMachineId, sanitizeMachineId(HERE));
  assert.equal(freshJson.local.machineId, sanitizeMachineId(HERE));
  assert.equal(freshJson.local.registered, false);
  assert.equal(freshJson.installedFramework.exists, false);
  assert.equal(freshJson.sourceFramework.version, '0.8.0');
  assert.ok(freshJson.sourceFramework.commit === null || /^[0-9a-f]{40}$/.test(freshJson.sourceFramework.commit));
  assert.deepEqual(snapshotTree(fresh), freshBefore, 'inspect 不得写盘或改 git index');

  const empty = initGitRepo(path.join(root, 'empty'));
  const emptyBefore = snapshotTree(empty);
  const emptyRes = runCli('init.mjs', ['--inspect', '--dir', empty], { cwd: empty });
  assert.equal(emptyRes.status, 0, emptyRes.stdout + emptyRes.stderr);
  const emptyJson = parseJson(emptyRes);
  assert.equal(emptyJson.git.head, null);
  assert.equal(emptyJson.git.hasInitialCommit, false);
  assert.equal(emptyJson.git.initialCommit, null);
  assert.ok(emptyJson.warnings.some((warning) => warning.code === 'INIT_NO_INITIAL_COMMIT'));
  assert.deepEqual(snapshotTree(empty), emptyBefore);

  const existing = initGitRepo(path.join(root, 'existing'));
  writeJson(path.join(existing, 'teamwork.config.json'), {
    machines: [{
      id: 'custom-box',
      host: HERE,
      agents: [
        { id: 'boss', role: 'coordinator', title: '主脑定制' },
        { id: 'neko', role: 'executor', worktree: 'custom-neko', title: 'neko 定制' },
        { id: 'tora', role: 'executor', host: 'OTHER', title: '他机' },
        { id: 'helper', role: 'subagent' },
      ],
    }],
    transport: { mode: 'fetch', pullCommand: null },
    roadmap: { designDir: 'design', file: 'roadmap.md', milestonesDir: 'milestones' },
  });
  fs.writeFileSync(path.join(existing, 'README.md'), '# one\n');
  git(existing, ['add', '-A']);
  git(existing, ['commit', '-q', '-m', 'init']);
  fs.writeFileSync(path.join(existing, 'README.md'), '# one changed\n');
  fs.writeFileSync(path.join(existing, 'staged.txt'), 'staged\n');
  git(existing, ['add', 'staged.txt']);
  const existingBefore = snapshotTree(existing);
  const existingRes = runCli('init.mjs', ['--inspect', '--dir', existing], { cwd: existing });
  assert.equal(existingRes.status, 0, existingRes.stdout + existingRes.stderr);
  const existingJson = parseJson(existingRes);
  assert.equal(existingJson.scenario, 'existing');
  assert.equal(existingJson.local.machineId, 'custom-box');
  assert.equal(existingJson.local.machineIdSource, 'host-match');
  assert.equal(existingJson.local.registered, true);
  assert.equal(existingJson.config.valid, true);
  assert.equal(existingJson.config.format, 'federated');
  assert.equal(existingJson.git.dirty.index, true);
  assert.equal(existingJson.git.dirty.worktree, true);
  assert.equal(existingJson.git.dirty.clean, false);
  assert.equal(existingJson.roadmap.enabled, true);
  assert.equal(existingJson.roadmap.migration.ok, true);
  assert.equal(existingJson.transport.mode, 'fetch');
  assert.equal(existingJson.transport.recommendation, 'enabled');
  const nekoRow = existingJson.executors.find((row) => row.id === 'neko');
  assert.equal(nekoRow.worktreePath, path.resolve(existing, '..', 'custom-neko'));
  assert.equal(nekoRow.scope, 'local-fixed');
  const toraRow = existingJson.executors.find((row) => row.id === 'tora');
  assert.equal(toraRow.scope, 'remote');
  assert.equal(toraRow.remote, true);
  assert.equal(existingJson.worktrees.entries.length >= 1, true);
  assert.equal(existingJson.worktrees.entries[0].path, existing);
  assert.deepEqual(snapshotTree(existing), existingBefore, 'inspect 不得修改仓库或 git index');

  fs.writeFileSync(path.join(existing, 'teamwork.config.json'), '{bad json');
  const corruptRes = runCli('init.mjs', ['--inspect', '--dir', existing], { cwd: existing });
  assert.equal(corruptRes.status, 0, corruptRes.stdout + corruptRes.stderr);
  const corruptJson = parseJson(corruptRes);
  assert.equal(corruptJson.config.exists, true);
  assert.equal(corruptJson.config.status, 'corrupt');
  assert.equal(corruptJson.config.valid, false);
  assert.equal(corruptJson.config.error.code, 'INIT_CONFIG_UNREADABLE');
  assert.equal(corruptJson.scenario, 'invalid');
  assert.ok(corruptJson.blockers.some((blocker) => blocker.code === 'INIT_CONFIG_UNREADABLE'));

  writeJson(path.join(existing, 'teamwork.config.json'), {
    agents: [
      { id: 'boss', role: 'coordinator' },
      { id: 'neko', role: 'executor', typoField: true },
    ],
  });
  const invalidRes = runCli('init.mjs', ['--inspect', '--dir', existing], { cwd: existing });
  const invalidJson = parseJson(invalidRes);
  assert.equal(invalidRes.status, 0, invalidRes.stdout + invalidRes.stderr);
  assert.equal(invalidJson.config.status, 'invalid');
  assert.equal(invalidJson.config.error.code, 'INIT_CONFIG_INVALID');
  assert.ok(invalidJson.blockers.some((blocker) => blocker.code === 'INIT_CONFIG_INVALID'));
});

test('init --plan：严格 answers、确定性计划 JSON、只读无写盘、非法答案与 blockers', (t) => {
  const root = tempDir(t, 'atw-plan-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# plan\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const answersPath = path.join(root, 'answers.json');
  writeJson(answersPath, {
    coordinator: 'boss',
    executors: ['neko'],
    roadmap: { mode: 'enable', designDir: 'design', file: 'roadmap.md', milestonesDir: 'milestones' },
    transport: { mode: 'fetch' },
    commitAuthorized: true,
    createWorktrees: true,
  });
  const before = snapshotTree(repo);
  const planned = runCli('init.mjs', ['--plan', '--answers', answersPath, '--dir', repo], { cwd: repo });
  assert.equal(planned.status, 0, planned.stdout + planned.stderr);
  const plan = parseJson(planned);
  assert.equal(plan.mode, 'plan');
  assert.equal(plan.readOnly, true);
  assert.equal(plan.scenario, 'fresh');
  assert.equal(plan.config.action, 'created');
  assert.equal(plan.config.changed, true);
  assert.equal(plan.config.before, null);
  assert.equal(plan.config.after.format, 'federated');
  assert.equal(plan.actions.framework.mode, 'copy');
  assert.ok(plan.actions.framework.entries.includes('scripts/doctor.mjs'));
  assert.ok(plan.actions.framework.entries.includes('assets/cockpit.html'));
  assert.equal(plan.actions.framework.entries.includes('scripts/test/'), false);
  assert.equal(plan.actions.framework.entries.includes('README.md'), false);
  assert.equal(plan.actions.framework.entries.includes('assets/hero.svg'), false);
  const machineId = sanitizeMachineId(HERE);
  assert.equal(plan.actions.mailbox.relative, `agentTeamWork/${machineId}`);
  assert.ok(plan.actions.mailbox.createDirs.includes(`agentTeamWork/${machineId}/task/archive`));
  assert.ok(plan.actions.mailbox.createFiles.includes(`agentTeamWork/${machineId}/task/.gitkeep`));
  assert.equal(plan.actions.agentsMd.action, 'create');
  assert.deepEqual(plan.actions.gitignore.added, ['.teamwork-identity.json', 'scripts/.run/']);
  assert.equal(plan.actions.roadmap.fileAction, 'create-template');
  assert.equal(plan.actions.roadmap.milestonesAction, 'create');
  assert.equal(plan.actions.roadmap.gitkeepAction, 'create');
  assert.equal(plan.actions.transport.action, 'enable-fetch');
  for (const fixed of [
    'teamwork.config.json', 'AGENTS.md', '.gitignore',
    `agentTeamWork/${machineId}/task/.gitkeep`,
    `agentTeamWork/${machineId}/task/archive/.gitkeep`,
    `agentTeamWork/${machineId}/report/.gitkeep`,
    `agentTeamWork/${machineId}/report/archive/.gitkeep`,
    'delegations/.gitkeep', 'delegations/archive/.gitkeep',
    'scripts/agentTeamWork/scripts/init.mjs',
    'scripts/agentTeamWork/scripts/doctor.mjs',
    'scripts/agentTeamWork/.agentTeamWork-version',
    'design/roadmap.md', 'design/milestones/.gitkeep',
  ]) {
    assert.ok(plan.commitPaths.includes(fixed), `精确 commitPaths 缺少：${fixed}`);
  }
  assert.equal(plan.commitPaths.includes('agentTeamWork'), false);
  assert.equal(plan.commitPaths.includes('delegations'), false);
  assert.equal(plan.commitPaths.includes('scripts/agentTeamWork'), false);
  assert.deepEqual(plan.commitCommands, [
    { cwd: repo, argv: ['git', 'add', '--', ...plan.commitPaths] },
    { cwd: repo, argv: ['git', 'commit', '-m', 'chore: 接入 agentTeamWork 协作框架', '--', ...plan.commitPaths] },
  ]);
  assert.equal(plan.worktrees.authorized, true);
  assert.equal(plan.worktrees.base.kind, 'planned-commit');
  assert.equal(plan.worktrees.base.ref, '<INIT_SHA>');
  assert.equal(plan.worktrees.items.length, 1);
  assert.equal(plan.worktrees.items[0].id, 'neko');
  assert.equal(plan.worktrees.items[0].status, 'create');
  assert.equal(plan.worktrees.items[0].scheduled, true);
  assert.deepEqual(plan.worktrees.items[0].commands[0].argv,
    ['git', 'worktree', 'add', '--detach', path.resolve(repo, '..', `${path.basename(repo)}-neko`), '<INIT_SHA>']);
  assert.ok(plan.nextActions[0].startsWith('提交落地（路径限定'));
  assert.equal(plan.nextActions.some((action) => action.includes(' && ')), false);
  assert.equal(plan.nextActions.some((action) => action.includes('worktree add --detach')), false);
  assert.equal(plan.nextActions.some((action) => action.includes('design/roadmap.md')), false);
  assert.ok(plan.nextActions.some((action) => action.includes('worktrees.items')));
  assert.ok(plan.nextActions.some((action) => action.includes('doctor.mjs')));
  assert.equal(plan.nextActions.some((action) => action.includes('smoke.mjs')), false);
  assert.deepEqual(plan.blockers, []);
  assert.ok(plan.warnings.some((warning) => warning.code === 'INIT_TRANSPORT_NO_UPSTREAM'));
  assert.deepEqual(snapshotTree(repo), before, '--plan 不得创建/修改任何文件或改 git index');

  const denyPath = path.join(root, 'deny.json');
  writeJson(denyPath, {
    coordinator: 'boss', executors: ['neko'], commitAuthorized: false, createWorktrees: true,
  });
  const denied = runCli('init.mjs', ['--plan', '--answers', denyPath, '--dir', repo], { cwd: repo });
  assert.equal(denied.status, 0, denied.stdout + denied.stderr);
  const deniedPlan = parseJson(denied);
  assert.equal(deniedPlan.worktrees.authorized, true);
  assert.equal(deniedPlan.worktrees.commitAuthorized, false);
  assert.equal(deniedPlan.worktrees.items[0].scheduled, false);
  assert.equal(deniedPlan.nextActions.some((action) => action.includes('git add --') || action.includes('git commit')), false);
  assert.deepEqual(deniedPlan.commitCommands, []);
  assert.ok(deniedPlan.warnings.some((warning) => warning.code === 'INIT_WORKTREE_AWAITING_COMMIT'));
  assert.ok(deniedPlan.commitPaths.length > 0);

  const noWorktreePath = path.join(root, 'no-worktree.json');
  writeJson(noWorktreePath, { coordinator: 'boss', executors: ['neko'], createWorktrees: false });
  const noWorktree = parseJson(runCli('init.mjs', ['--plan', '--answers', noWorktreePath, '--dir', repo], { cwd: repo }));
  assert.equal(noWorktree.worktrees.authorized, false);
  assert.equal(noWorktree.worktrees.items[0].scheduled, false);
  assert.equal(noWorktree.nextActions.some((action) => action.includes('worktree add')), false);

  const invalidCases = [
    ['unknown-field.json', { coordinator: 'boss', cockpit: { enabled: true } }, /INIT_BAD_ANSWERS/],
    ['bad-roadmap.json', { coordinator: 'boss', roadmap: { mode: 'enable', designDir: 'design', file: 'roadmap.md' } }, /INIT_BAD_ANSWERS/],
    ['dup-id.json', { coordinator: 'boss', executors: ['boss'] }, /INIT_DUP_ID/],
  ];
  for (const [name, payload, code] of invalidCases) {
    const file = path.join(root, name);
    writeJson(file, payload);
    const result = runCli('init.mjs', ['--plan', '--answers', file, '--dir', repo], { cwd: repo });
    assert.notEqual(result.status, 0, `${name}: ${result.stdout}`);
    assert.match(result.stderr, code, `${name}: ${result.stderr}`);
  }
  const malformed = path.join(root, 'malformed.json');
  fs.writeFileSync(malformed, '{not json', 'utf8');
  const malformedResult = runCli('init.mjs', ['--plan', '--answers', malformed, '--dir', repo], { cwd: repo });
  assert.notEqual(malformedResult.status, 0);
  assert.match(malformedResult.stderr, /INIT_BAD_ANSWERS/);
  const mixed = runCli('init.mjs', ['--plan', '--answers', answersPath, '--coordinator', 'boss', '--dir', repo], { cwd: repo });
  assert.notEqual(mixed.status, 0);
  assert.match(mixed.stderr, /INIT_BAD_ARGS/);
  for (const badArgs of [
    ['--plan=1', '--answers', answersPath, '--dir', repo],
    ['--yes=1', '--answers', answersPath, '--dir', repo],
    ['--force=1', '--yes', '--answers', answersPath, '--dir', repo],
    ['--inspect=1', '--dir', repo],
    ['--inspect', `--answers=${answersPath}`, '--dir', repo],
    ['--inspect', '--coordinator', 'boss', '--dir', repo],
    ['--inspect', '--yes', '--dir', repo],
    ['--plan', '--answers', answersPath, '--machine', 'alpha', '--dir', repo],
  ]) {
    const bad = runCli('init.mjs', badArgs, { cwd: repo });
    assert.notEqual(bad.status, 0, `${badArgs.join(' ')} 应拒绝`);
    assert.match(bad.stderr, /INIT_BAD_ARGS/, `${badArgs.join(' ')}: ${bad.stderr}`);
  }
  const inlinePlan = runCli('init.mjs', ['--plan', `--answers=${answersPath}`, '--dir', repo], { cwd: repo });
  assert.equal(inlinePlan.status, 0, inlinePlan.stdout + inlinePlan.stderr);
  assert.equal(parseJson(inlinePlan).scenario, 'fresh');
  assert.deepEqual(snapshotTree(repo), before, '非法 answers/plan 均不得写盘');

  const blockedRepo = initGitRepo(path.join(root, 'blocked'));
  writeJson(path.join(blockedRepo, 'teamwork.config.json'), {
    machines: [{ id: 'cust', host: 'HOST-X', agents: [{ id: 'boss', role: 'coordinator' }] }],
  });
  const blockedBefore = snapshotTree(blockedRepo);
  const takenPath = path.join(root, 'taken.json');
  writeJson(takenPath, { coordinator: 'boss', host: 'HOST-X', machine: 'other' });
  const taken = runCli('init.mjs', ['--plan', '--answers', takenPath, '--dir', blockedRepo], { cwd: blockedRepo });
  assert.notEqual(taken.status, 0);
  const takenJson = parseJson(taken);
  assert.ok(takenJson.blockers.some((blocker) => blocker.code === 'INIT_HOST_TAKEN'), JSON.stringify(takenJson));
  assert.equal(takenJson.config.action, 'blocked');
  assert.deepEqual(snapshotTree(blockedRepo), blockedBefore);

  const conflictPath = path.join(root, 'conflict.json');
  writeJson(conflictPath, { coordinator: 'boss', host: 'OTHER-HOST', machine: 'cust' });
  const conflict = runCli('init.mjs', ['--plan', '--answers', conflictPath, '--dir', blockedRepo], { cwd: blockedRepo });
  assert.notEqual(conflict.status, 0);
  const conflictJson = parseJson(conflict);
  assert.ok(conflictJson.blockers.some((blocker) => blocker.code === 'INIT_MACHINE_HOST_CONFLICT'), JSON.stringify(conflictJson));
  assert.deepEqual(snapshotTree(blockedRepo), blockedBefore);
});

test('init --plan 与 --yes --answers 一致：同一计划器落盘且 init 不 commit/add/建树', (t) => {
  const root = tempDir(t, 'atw-plan-apply-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# apply\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const headBefore = git(repo, ['rev-parse', 'HEAD']);
  const answersPath = path.join(root, 'answers.json');
  writeJson(answersPath, {
    coordinator: 'boss',
    executors: ['neko'],
    roadmap: { mode: 'enable', designDir: 'design', file: 'roadmap.md', milestonesDir: 'milestones' },
    transport: { mode: 'fetch' },
    commitAuthorized: true,
    createWorktrees: true,
  });
  const planned = runCli('init.mjs', ['--plan', '--answers', answersPath, '--dir', repo], { cwd: repo });
  assert.equal(planned.status, 0, planned.stdout + planned.stderr);
  const plan = parseJson(planned);

  const applied = runCli('init.mjs', ['--yes', '--answers', answersPath, '--dir', repo], { cwd: repo });
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  const output = parseJson(applied);
  assert.equal(output.scenario, plan.scenario);
  assert.equal(output.config.action, plan.config.action);
  assert.equal(output.config.changed, plan.config.changed);
  assert.deepEqual(output.commitPaths, plan.commitPaths);
  assert.deepEqual(output.commitCommands, plan.commitCommands);
  assert.deepEqual(output.nextSteps, plan.nextActions);
  assert.deepEqual(output.worktrees, plan.worktrees);
  assert.deepEqual(output.warnings, plan.warnings);
  assert.equal(output.roadmapScaffold.fileCreated, plan.actions.roadmap.fileAction === 'create-template');
  assert.equal(output.roadmapScaffold.milestonesCreated, plan.actions.roadmap.milestonesAction === 'create');
  assert.deepEqual(output.gitignore.added, plan.actions.gitignore.added);

  const config = JSON.parse(fs.readFileSync(path.join(repo, 'teamwork.config.json'), 'utf8'));
  const machineId = sanitizeMachineId(HERE);
  assert.equal(config.machines[0].id, machineId);
  assert.equal(config.machines[0].host, HERE);
  assert.deepEqual(config.machines[0].agents.map((agent) => agent.id), ['boss', 'neko']);
  assert.equal(config.machines[0].agents[1].worktree, `${path.basename(repo)}-neko`);
  assert.deepEqual(config.roadmap, { designDir: 'design', file: 'roadmap.md', milestonesDir: 'milestones' });
  assert.equal(config.transport.mode, 'fetch');
  assert.equal(config.transport.pullCommand, null);
  for (const rel of [
    'AGENTS.md', '.gitignore', 'design/roadmap.md', 'design/milestones/.gitkeep',
    'agentTeamWork/' + machineId + '/task/archive/.gitkeep',
    'scripts/agentTeamWork/scripts/doctor.mjs',
  ]) {
    assert.equal(fs.existsSync(path.join(repo, rel)), true, `缺少落盘文件：${rel}`);
  }
  assert.equal(fs.existsSync(path.resolve(repo, '..', `${path.basename(repo)}-neko`)), false, 'init 不得自动 git worktree add');
  assert.equal(git(repo, ['rev-parse', 'HEAD']), headBefore, 'init 不得 git commit');
  assert.equal(git(repo, ['diff', '--cached', '--name-only']), '', 'init 不得 git add / 改暂存区');

  const rerun = runCli('init.mjs', ['--plan', '--answers', answersPath, '--dir', repo], { cwd: repo });
  assert.equal(rerun.status, 0, rerun.stdout + rerun.stderr);
  const rerunPlan = parseJson(rerun);
  assert.equal(rerunPlan.scenario, 'existing');
  assert.equal(rerunPlan.config.action, 'kept');
  assert.equal(rerunPlan.config.changed, false);
  assert.equal(rerunPlan.actions.agentsMd.action, 'unchanged');
  assert.deepEqual(rerunPlan.actions.gitignore.added, []);
  assert.equal(rerunPlan.actions.roadmap.fileAction, 'keep');
  assert.equal(rerunPlan.actions.roadmap.milestonesAction, 'keep');
  assert.equal(rerunPlan.actions.roadmap.gitkeepAction, 'keep');
  assert.deepEqual(rerunPlan.commitPaths, plan.commitPaths);
  assert.equal(rerunPlan.commitPaths.includes('design/roadmap.md'), true);
  assert.equal(rerunPlan.commitPaths.includes('design/milestones/.gitkeep'), true);
});

test('init：未显式 machine 时按 host 匹配自定义机器段，保持 host 唯一与 id 冲突 fail-closed', (t) => {
  const root = tempDir(t, 'atw-custom-host-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# custom\n');
  writeJson(path.join(repo, 'teamwork.config.json'), {
    machines: [{
      id: 'my-custom',
      host: 'HOST-X',
      agents: [
        { id: 'boss', role: 'coordinator' },
        { id: 'neko', role: 'executor', worktree: 'repo-neko' },
      ],
    }],
  });
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const answersPath = path.join(root, 'answers.json');
  writeJson(answersPath, { coordinator: 'boss', host: 'HOST-X', executors: ['neko'] });

  const planned = runCli('init.mjs', ['--plan', '--answers', answersPath, '--dir', repo], { cwd: repo });
  assert.equal(planned.status, 0, planned.stdout + planned.stderr);
  const plan = parseJson(planned);
  assert.equal(plan.scenario, 'existing');
  assert.equal(plan.local.machineId, 'my-custom');
  assert.equal(plan.local.machineIdSource, 'host-match');
  assert.deepEqual(plan.blockers, []);
  assert.equal(plan.config.action, 'kept');

  const applied = runCli('init.mjs', ['--yes', '--answers', answersPath, '--dir', repo], { cwd: repo });
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  const output = parseJson(applied);
  assert.equal(output.config.action, 'kept');
  const config = JSON.parse(fs.readFileSync(path.join(repo, 'teamwork.config.json'), 'utf8'));
  assert.equal(config.machines.length, 1);
  assert.equal(config.machines[0].id, 'my-custom');
  assert.equal(fs.existsSync(path.join(repo, 'agentTeamWork', 'my-custom', 'task', 'archive')), true);

  const conflictPath = path.join(root, 'conflict.json');
  writeJson(conflictPath, { coordinator: 'boss', host: 'OTHER-HOST', executors: ['neko'], machine: 'my-custom' });
  const conflictBefore = fs.readFileSync(path.join(repo, 'teamwork.config.json'), 'utf8');
  const conflict = runCli('init.mjs', ['--yes', '--answers', conflictPath, '--dir', repo], { cwd: repo });
  assert.notEqual(conflict.status, 0, conflict.stdout + conflict.stderr);
  assert.match(conflict.stderr, /INIT_MACHINE_HOST_CONFLICT/);
  assert.equal(fs.readFileSync(path.join(repo, 'teamwork.config.json'), 'utf8'), conflictBefore);
});

test('init --force：非破坏合并保留同名字段与未列出的 remote/subagent，本机固定 executor 显式增删', (t) => {
  const root = tempDir(t, 'atw-force-merge-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# force\n');
  const configPath = path.join(repo, 'teamwork.config.json');
  writeJson(configPath, {
    machines: [{
      id: 'alpha',
      host: HERE,
      agents: [
        { id: 'boss', role: 'coordinator', title: '主脑定制' },
        { id: 'neko', role: 'executor', worktree: 'custom-tree', title: 'neko 定制', host: HERE },
        { id: 'tora', role: 'executor', host: 'OTHER', title: 'tora 定制' },
        { id: 'helper', role: 'subagent', title: 'helper 定制' },
      ],
    }],
    transport: { mode: 'fetch', pullCommand: null },
  });
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);

  const first = runCli('init.mjs', [
    '--yes', '--dir', repo, '--force', '--coordinator', 'boss',
    '--executor', 'neko,puma', '--remote-executor', 'tora2', '--remote-host', 'OTHER2',
    '--subagent', 'helper-b',
  ], { cwd: repo });
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const firstJson = parseJson(first);
  assert.equal(firstJson.config.action, 'merged');
  assert.deepEqual(firstJson.config.removedAgents, []);
  const afterFirst = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.doesNotThrow(() => validateTeamworkConfig(afterFirst));
  const segment = afterFirst.machines[0];
  const byId = Object.fromEntries(segment.agents.map((agent) => [agent.id, agent]));
  assert.equal(byId.boss.title, '主脑定制');
  assert.equal(byId.neko.worktree, 'custom-tree');
  assert.equal(byId.neko.title, 'neko 定制');
  assert.equal(byId.neko.host, HERE);
  assert.equal(byId.puma.role, 'executor');
  assert.equal(byId.puma.worktree, `${path.basename(repo)}-puma`);
  assert.equal(byId.tora.host, 'OTHER');
  assert.equal(byId.tora.title, 'tora 定制');
  assert.equal(byId.tora2.host, 'OTHER2');
  assert.equal(byId.helper.title, 'helper 定制');
  assert.equal(byId['helper-b'].role, 'subagent');
  assert.equal(afterFirst.transport.mode, 'fetch');

  const second = runCli('init.mjs', [
    '--yes', '--dir', repo, '--force', '--coordinator', 'boss', '--executor', 'neko',
  ], { cwd: repo });
  assert.equal(second.status, 0, second.stdout + second.stderr);
  const secondJson = parseJson(second);
  assert.equal(secondJson.config.action, 'merged');
  assert.ok(secondJson.config.removedAgents.includes('puma'), JSON.stringify(secondJson.config));
  const afterSecond = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.doesNotThrow(() => validateTeamworkConfig(afterSecond));
  const secondIds = afterSecond.machines[0].agents.map((agent) => agent.id);
  assert.equal(secondIds.includes('puma'), false);
  for (const id of ['boss', 'neko', 'tora', 'tora2', 'helper', 'helper-b']) {
    assert.equal(secondIds.includes(id), true, `保留/新增成员缺失：${id}`);
  }
  assert.equal(afterSecond.machines[0].agents.find((agent) => agent.id === 'neko').worktree, 'custom-tree');

  // 候选名册先 validateTeamworkConfig 后落盘：跨机器 agent 重名必须拒绝且原文件不动
  const withOther = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  withOther.machines.push({
    id: 'beta',
    host: 'BETA-HOST',
    agents: [
      { id: 'beta-boss', role: 'coordinator' },
      { id: 'puma', role: 'executor' },
    ],
  });
  writeJson(configPath, withOther);
  const beforeReject = fs.readFileSync(configPath, 'utf8');
  const rejected = runCli('init.mjs', [
    '--yes', '--dir', repo, '--force', '--coordinator', 'boss', '--executor', 'neko,puma',
  ], { cwd: repo });
  assert.notEqual(rejected.status, 0, rejected.stdout + rejected.stderr);
  assert.match(rejected.stderr, /INIT_CONFIG_INVALID/);
  assert.equal(fs.readFileSync(configPath, 'utf8'), beforeReject);
});

test('doctor：只读基线、worker-only 未完全布防、worker+wait 正常布防', async (t) => {
  const root = tempDir(t, 'atw-doctor-armed-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# doctor\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const init = runCli('init.mjs', ['--yes', '--dir', repo, '--coordinator', 'boss'], { cwd: repo });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const doctorScript = path.join(repo, 'scripts', 'agentTeamWork', 'scripts', 'doctor.mjs');

  const beforeDoctor = snapshotTree(repo);
  const stopped = runCli('doctor.mjs', ['--dir', repo, '--json'], { cwd: repo });
  assert.equal(stopped.status, 1, stopped.stdout + stopped.stderr);
  const stoppedJson = parseJson(stopped);
  assert.equal(stoppedJson.mode, 'doctor');
  assert.equal(stoppedJson.readOnly, true);
  assert.equal(stoppedJson.config.status, 'ok');
  assert.equal(stoppedJson.runtimeFiles.ok, true);
  assert.equal(stoppedJson.chain.state, 'ok');
  assert.equal(stoppedJson.worktrees.state, 'ok');
  assert.equal(stoppedJson.roadmap.state, 'disabled');
  assert.equal(stoppedJson.summary.status, 'warnings');
  assert.equal(stoppedJson.watchers.identities.length, 1);
  assert.equal(stoppedJson.watchers.identities[0].configured, true);
  assert.equal(stoppedJson.watchers.identities[0].workerRunning, false);
  assert.equal(stoppedJson.watchers.identities[0].waitObserved, false);
  assert.equal(stoppedJson.watchers.identities[0].status, 'stopped');
  assert.ok(stoppedJson.issues.some((issue) => issue.code === 'WATCH_WORKER_NOT_RUNNING'));
  assert.match(stoppedJson.note, /不能证明/);
  assert.deepEqual(snapshotTree(repo), beforeDoctor, 'doctor 不得写盘/建 stateDir');

  const stateDir = path.join(repo, 'scripts', '.run', 'mailbox-watch');
  const worker = spawnBackground('mailbox-watch.mjs', ['--interval-ms', '100'], repo);
  let waiter = null;
  try {
    const locked = await waitFor(() => fs.existsSync(path.join(stateDir, 'report-boss.lock')));
    assert.equal(locked, true, '常驻 worker 未落锁');

    const workerOnly = runCli('doctor.mjs', ['--dir', repo, '--json'], { cwd: repo });
    assert.equal(workerOnly.status, 1, workerOnly.stdout + workerOnly.stderr);
    const workerOnlyJson = parseJson(workerOnly);
    const workerOnlyEntry = workerOnlyJson.watchers.identities[0];
    assert.equal(workerOnlyEntry.configured, true);
    assert.equal(workerOnlyEntry.workerRunning, true);
    assert.equal(workerOnlyEntry.waitObserved, false);
    assert.equal(workerOnlyEntry.blocked, false);
    assert.equal(workerOnlyEntry.armed, false);
    assert.equal(workerOnlyEntry.status, 'worker-only');
    assert.ok(workerOnlyJson.issues.some((issue) => issue.code === 'WATCH_NOT_FULLY_ARMED'
      && issue.detail.includes('未完全布防')), JSON.stringify(workerOnlyJson.issues));
    const workerOnlyText = runCli('doctor.mjs', ['--dir', repo], { cwd: repo });
    assert.match(workerOnlyText.stdout, /worker-only/);
    assert.match(workerOnlyText.stdout, /未完全布防/);

    waiter = spawnBackground('mailbox-watch.mjs', [
      'wait', '--mode', 'report', '--after-sequence', '0', '--interval-ms', '100',
    ], repo);
    const presenceSeen = await waitFor(() => {
      try {
        return fs.readdirSync(stateDir).some((name) => /^report-boss\.wait-presence\.\d+\.json$/.test(name));
      } catch {
        return false;
      }
    });
    assert.equal(presenceSeen, true, 'wait 未落 presence');
    let armedJson = null;
    let armedStatus = null;
    await waitFor(() => {
      const result = runCli('doctor.mjs', ['--dir', repo, '--json'], { cwd: repo });
      const json = parseJson(result);
      if (json?.watchers?.identities?.[0]?.status === 'armed') {
        armedStatus = result.status;
        armedJson = json;
        return true;
      }
      return false;
    }, 20_000, 300);
    assert.ok(armedJson, '未观测到 armed 状态');
    assert.equal(armedStatus, 0, JSON.stringify(armedJson.summary));
    const armedEntry = armedJson.watchers.identities[0];
    assert.equal(armedEntry.workerRunning, true);
    assert.equal(armedEntry.waitObserved, true);
    assert.equal(armedEntry.armed, true);
    assert.equal(armedEntry.status, 'armed');
    assert.ok(armedEntry.waitPresences.some((presence) => presence.alive === true));
    assert.equal(armedJson.summary.status, 'ok');
    assert.equal(armedJson.issues.length, 0, JSON.stringify(armedJson.issues));
  } finally {
    await stopChild(waiter);
    await stopChild(worker);
  }
  assert.equal(fs.existsSync(doctorScript), true);
});

test('doctor：异常路径结构化（chain 协议异常非采集失败、坏配置/坏状态/缺路线图、remote/subagent 不要求本机 wait）', (t) => {
  const root = tempDir(t, 'atw-doctor-abnormal-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# doctor abnormal\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const init = runCli('init.mjs', [
    '--yes', '--dir', repo, '--coordinator', 'boss', '--executor', 'neko',
    '--remote-executor', 'tora', '--remote-host', 'OTHER', '--subagent', 'helper',
  ], { cwd: repo });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const configPath = path.join(repo, 'teamwork.config.json');
  const machineId = JSON.parse(fs.readFileSync(configPath, 'utf8')).machines[0].id;
  const before = snapshotTree(repo);

  const baseline = runCli('doctor.mjs', ['--dir', repo, '--json'], { cwd: repo });
  assert.equal(baseline.status, 1, baseline.stdout + baseline.stderr);
  const baselineJson = parseJson(baseline);
  assert.equal(baselineJson.config.status, 'ok');
  assert.equal(baselineJson.config.format, 'federated');
  assert.equal(baselineJson.watchers.identities.length, 2);
  assert.deepEqual(baselineJson.watchers.identities.map((item) => [item.mode, item.agent]),
    [['report', 'boss'], ['task', 'neko']]);
  assert.ok(baselineJson.watchers.notRequired.some((item) => item.agent === 'tora'
    && item.reason === 'remote-executor' && item.requiresLocalWatcher === false));
  assert.ok(baselineJson.watchers.notRequired.some((item) => item.agent === 'helper'
    && item.reason === 'subagent' && item.requiresLocalWatcher === false));
  assert.equal(baselineJson.watchers.identities.some((item) => item.agent === 'tora' || item.agent === 'helper'), false);
  assert.deepEqual(snapshotTree(repo), before, 'doctor 不得写盘');

  // 协议异常但合法 JSON：chain-status exit 1，doctor 必须视为采集成功而非源失败
  const orphan = path.join(repo, 'agentTeamWork', machineId, 'report', 'report-orphan-neko@boss.md');
  fs.mkdirSync(path.dirname(orphan), { recursive: true });
  fs.writeFileSync(orphan, '# orphan report\n');
  const chainBad = runCli('doctor.mjs', ['--dir', repo, '--json'], { cwd: repo });
  assert.equal(chainBad.status, 2, chainBad.stdout + chainBad.stderr);
  const chainBadJson = parseJson(chainBad);
  assert.equal(chainBadJson.chain.state, 'ok', '合法 JSON 的协议异常不是采集失败');
  assert.equal(chainBadJson.chain.exit, 1);
  assert.equal(chainBadJson.chain.error, null);
  assert.ok(chainBadJson.chain.scopes[0].chains.some((chain) => chain.status === '异常'));
  assert.ok(chainBadJson.issues.some((issue) => issue.severity === 'error' && issue.code === 'CHAIN_ABNORMAL'));
  assert.equal(chainBadJson.issues.some((issue) => issue.code === 'DOCTOR_BAD_OUTPUT' || issue.code === 'DOCTOR_SPAWN_FAILED'), false);
  fs.rmSync(orphan);

  // 监控状态损坏：watcher 条目 blocked，源失败结构化
  const stateDir = path.join(repo, 'scripts', '.run', 'mailbox-watch');
  fs.mkdirSync(stateDir, { recursive: true });
  const corruptState = path.join(stateDir, 'report-boss.json');
  fs.writeFileSync(corruptState, '{bad state');
  const stateBad = runCli('doctor.mjs', ['--dir', repo, '--json'], { cwd: repo });
  assert.equal(stateBad.status, 2, stateBad.stdout + stateBad.stderr);
  const stateBadJson = parseJson(stateBad);
  const bossEntry = stateBadJson.watchers.identities.find((item) => item.agent === 'boss');
  assert.equal(bossEntry.blocked, true);
  assert.equal(bossEntry.status, 'blocked');
  assert.equal(bossEntry.error.code, 'WATCH_STATE_CORRUPT');
  assert.ok(stateBadJson.issues.some((issue) => issue.severity === 'error' && issue.code === 'WATCH_STATE_CORRUPT'));
  assert.equal(fs.readFileSync(corruptState, 'utf8'), '{bad state', 'doctor 不得清理/改写损坏状态');
  fs.rmSync(stateDir, { recursive: true, force: true });

  // 配置损坏：结构化报告 + 依赖区块 blocked
  const configText = fs.readFileSync(configPath, 'utf8');
  fs.writeFileSync(configPath, '{not json');
  const configBad = runCli('doctor.mjs', ['--dir', repo, '--json'], { cwd: repo });
  assert.equal(configBad.status, 2, configBad.stdout + configBad.stderr);
  const configBadJson = parseJson(configBad);
  assert.equal(configBadJson.config.status, 'corrupt');
  assert.equal(configBadJson.config.valid, false);
  assert.equal(configBadJson.config.error.code, 'CONFIG_UNREADABLE');
  assert.equal(configBadJson.chain.state, 'blocked');
  assert.equal(configBadJson.worktrees.state, 'blocked');
  assert.equal(configBadJson.roadmap.state, 'blocked');
  assert.equal(configBadJson.watchers.blocked, true);
  assert.ok(configBadJson.issues.some((issue) => issue.code === 'CONFIG_UNREADABLE'));
  fs.writeFileSync(configPath, configText);

  // 路线图源失败（活路线图缺失）结构化
  const brokenRoadmap = JSON.parse(configText);
  brokenRoadmap.roadmap = { designDir: 'design', file: 'missing-roadmap.md', milestonesDir: 'milestones' };
  writeJson(configPath, brokenRoadmap);
  const roadmapBad = runCli('doctor.mjs', ['--dir', repo, '--json'], { cwd: repo });
  assert.equal(roadmapBad.status, 2, roadmapBad.stdout + roadmapBad.stderr);
  const roadmapBadJson = parseJson(roadmapBad);
  assert.equal(roadmapBadJson.roadmap.state, 'error');
  assert.equal(roadmapBadJson.roadmap.error.code, 'ROADMAP_FILE_MISSING');
  assert.ok(roadmapBadJson.issues.some((issue) => issue.severity === 'error' && issue.code === 'ROADMAP_FILE_MISSING'));
  assert.equal(roadmapBadJson.chain.state, 'ok');

  const outside = runCli('doctor.mjs', ['--dir', root, '--json'], { cwd: root });
  assert.equal(outside.status, 2, outside.stdout + outside.stderr);
  const outsideJson = parseJson(outside);
  assert.equal(outsideJson.repo.root, null);
  assert.ok(outsideJson.issues.some((issue) => issue.code === 'DOCTOR_NOT_IN_REPO'));
});

test('init answers 模式：显式成员直接非破坏合并、省略沿用、[] 清空、remote/subagent 保留、本地转 remote 删 worktree', (t) => {
  const root = tempDir(t, 'atw-answers-merge-');
  const writeAnswers = (name, payload) => {
    const file = path.join(root, name);
    writeJson(file, payload);
    return file;
  };
  const readAgents = (repo) => JSON.parse(fs.readFileSync(path.join(repo, 'teamwork.config.json'), 'utf8'));

  const fed = initGitRepo(path.join(root, 'fed'));
  fs.writeFileSync(path.join(fed, 'README.md'), '# fed\n');
  writeJson(path.join(fed, 'teamwork.config.json'), {
    machines: [{
      id: 'alpha',
      host: HERE,
      agents: [
        { id: 'boss', role: 'coordinator', title: '主脑定制' },
        { id: 'neko', role: 'executor', worktree: 'custom-neko', title: 'neko 定制', host: HERE },
        { id: 'r1', role: 'executor', host: 'OTHER', title: 'r1 定制' },
        { id: 's1', role: 'subagent', title: 's1 定制' },
      ],
    }],
  });
  git(fed, ['add', '-A']);
  git(fed, ['commit', '-q', '-m', 'init']);

  const add = runCli('init.mjs', [
    '--yes', '--answers', writeAnswers('fed-add.json', { coordinator: 'boss', executors: ['neko', 'tora'] }), '--dir', fed,
  ], { cwd: fed });
  assert.equal(add.status, 0, add.stdout + add.stderr);
  assert.equal(parseJson(add).config.action, 'updated');
  let cfg = readAgents(fed);
  let agents = cfg.machines[0].agents;
  assert.deepEqual(agents.map((agent) => agent.id), ['boss', 'neko', 'tora', 'r1', 's1']);
  assert.equal(agents.find((agent) => agent.id === 'neko').worktree, 'custom-neko');
  assert.equal(agents.find((agent) => agent.id === 'neko').title, 'neko 定制');
  assert.equal(agents.find((agent) => agent.id === 'neko').host, HERE);
  assert.equal(agents.find((agent) => agent.id === 'tora').worktree, `${path.basename(fed)}-tora`);
  assert.equal(agents.find((agent) => agent.id === 'r1').host, 'OTHER');
  assert.equal(agents.find((agent) => agent.id === 's1').title, 's1 定制');

  const omit = runCli('init.mjs', [
    '--yes', '--answers', writeAnswers('fed-omit.json', { coordinator: 'boss' }), '--dir', fed,
  ], { cwd: fed });
  assert.equal(omit.status, 0, omit.stdout + omit.stderr);
  assert.equal(parseJson(omit).config.action, 'kept');
  cfg = readAgents(fed);
  assert.deepEqual(cfg.machines[0].agents.map((agent) => agent.id), ['boss', 'neko', 'tora', 'r1', 's1']);

  const toRemote = runCli('init.mjs', [
    '--yes', '--answers', writeAnswers('fed-remote.json', {
      coordinator: 'boss',
      remoteExecutors: [{ id: 'neko', host: 'OTHER2' }],
    }), '--dir', fed,
  ], { cwd: fed });
  assert.equal(toRemote.status, 0, toRemote.stdout + toRemote.stderr);
  assert.equal(parseJson(toRemote).config.action, 'updated');
  cfg = readAgents(fed);
  agents = cfg.machines[0].agents;
  const movedNeko = agents.find((agent) => agent.id === 'neko');
  assert.equal(movedNeko.role, 'executor');
  assert.equal(movedNeko.host, 'OTHER2');
  assert.equal(movedNeko.title, 'neko 定制');
  assert.equal('worktree' in movedNeko, false, '转 remote 后必须删除 worktree');
  assert.equal(agents.some((agent) => agent.id === 'tora' && agent.worktree), true, '省略 executors 沿用本机固定执行者');
  assert.equal(agents.some((agent) => agent.id === 'r1'), true);
  assert.equal(agents.some((agent) => agent.id === 's1'), true);

  const clear = runCli('init.mjs', [
    '--yes', '--answers', writeAnswers('fed-clear.json', { coordinator: 'boss', executors: [] }), '--dir', fed,
  ], { cwd: fed });
  assert.equal(clear.status, 0, clear.stdout + clear.stderr);
  const clearJson = parseJson(clear);
  assert.ok(clearJson.config.removedAgents.includes('tora'), JSON.stringify(clearJson.config));
  cfg = readAgents(fed);
  assert.deepEqual(cfg.machines[0].agents.map((agent) => agent.id), ['boss', 'r1', 'neko', 's1']);
  assert.equal('worktree' in cfg.machines[0].agents.find((agent) => agent.id === 'neko'), false);
  assert.equal(cfg.machines[0].agents.some((agent) => agent.id === 'r1' || agent.id === 's1'), true);

  const flat = initGitRepo(path.join(root, 'flat'));
  fs.writeFileSync(path.join(flat, 'README.md'), '# flat\n');
  writeJson(path.join(flat, 'teamwork.config.json'), {
    agents: [
      { id: 'boss', role: 'coordinator', host: HERE, title: 'flat 主脑' },
      { id: 'neko', role: 'executor', worktree: 'flat-neko', title: 'flat neko' },
      { id: 'r1', role: 'executor', host: 'OTHER' },
      { id: 's1', role: 'subagent' },
    ],
  });
  git(flat, ['add', '-A']);
  git(flat, ['commit', '-q', '-m', 'init']);

  const flatAdd = runCli('init.mjs', [
    '--yes', '--answers', writeAnswers('flat-add.json', { coordinator: 'boss', executors: ['neko', 'puma'] }), '--dir', flat,
  ], { cwd: flat });
  assert.equal(flatAdd.status, 0, flatAdd.stdout + flatAdd.stderr);
  cfg = readAgents(flat);
  assert.equal(Array.isArray(cfg.agents), true);
  assert.equal(cfg.machines, undefined, 'flat 模式 answers 合并不强制转为 machines');
  assert.deepEqual(cfg.agents.map((agent) => agent.id), ['boss', 'neko', 'puma', 'r1', 's1']);
  assert.equal(cfg.agents.find((agent) => agent.id === 'neko').worktree, 'flat-neko');
  assert.equal(cfg.agents.find((agent) => agent.id === 'puma').worktree, `${path.basename(flat)}-puma`);
  assert.equal(cfg.agents.some((agent) => agent.id === 'r1' || agent.id === 's1'), true);

  const flatOmit = runCli('init.mjs', [
    '--yes', '--answers', writeAnswers('flat-omit.json', { coordinator: 'boss' }), '--dir', flat,
  ], { cwd: flat });
  assert.equal(flatOmit.status, 0, flatOmit.stdout + flatOmit.stderr);
  cfg = readAgents(flat);
  assert.deepEqual(cfg.agents.map((agent) => agent.id), ['boss', 'neko', 'puma', 'r1', 's1']);

  const flatClear = runCli('init.mjs', [
    '--yes', '--answers', writeAnswers('flat-clear.json', { coordinator: 'boss', executors: [] }), '--dir', flat,
  ], { cwd: flat });
  assert.equal(flatClear.status, 0, flatClear.stdout + flatClear.stderr);
  cfg = readAgents(flat);
  assert.deepEqual(cfg.agents.map((agent) => agent.id), ['boss', 'r1', 's1']);
  assert.ok(parseJson(flatClear).config.removedAgents.includes('neko'));
  assert.ok(parseJson(flatClear).config.removedAgents.includes('puma'));
});

test('worktree 计划：未授权 commit awaiting-commit、无初始提交阻断、幂等 current-head 证明与复用落后同步', (t) => {
  const root = tempDir(t, 'atw-worktree-plan-');
  const writeAnswers = (name, payload) => {
    const file = path.join(root, name);
    writeJson(file, payload);
    return file;
  };

  const empty = initGitRepo(path.join(root, 'empty'));
  const emptyBefore = snapshotTree(empty);
  const noHeadAnswers = writeAnswers('nohead.json', {
    coordinator: 'boss', executors: ['neko'], commitAuthorized: true, createWorktrees: true,
  });
  const noHeadRes = runCli('init.mjs', ['--plan', '--answers', noHeadAnswers, '--dir', empty], { cwd: empty });
  assert.notEqual(noHeadRes.status, 0, noHeadRes.stdout + noHeadRes.stderr);
  const noHeadPlan = parseJson(noHeadRes);
  assert.ok(noHeadPlan.blockers.some((blocker) => blocker.code === 'INIT_NO_INITIAL_COMMIT'), noHeadRes.stdout);
  assert.equal(noHeadPlan.worktrees.base.kind, 'none');
  assert.equal(noHeadPlan.worktrees.base.ready, false);
  assert.equal(noHeadPlan.worktrees.items.some((item) => item.scheduled), false);
  assert.equal(noHeadPlan.worktrees.items.every((item) => item.commands.length === 0), true);
  assert.deepEqual(noHeadPlan.commitCommands, []);
  assert.equal(noHeadPlan.nextActions.length, 0);
  assert.equal(noHeadPlan.nextActions.some((action) => action.includes('提交落地')), false);
  const noHeadApply = runCli('init.mjs', ['--yes', '--answers', noHeadAnswers, '--dir', empty], { cwd: empty });
  assert.notEqual(noHeadApply.status, 0, noHeadApply.stdout + noHeadApply.stderr);
  assert.match(noHeadApply.stderr, /INIT_NO_INITIAL_COMMIT/);
  assert.deepEqual(snapshotTree(empty), emptyBefore, '无初始提交时 apply 必须零写盘');

  const fresh = initGitRepo(path.join(root, 'fresh'));
  fs.writeFileSync(path.join(fresh, 'README.md'), '# fresh\n');
  git(fresh, ['add', '-A']);
  git(fresh, ['commit', '-q', '-m', 'init']);
  const awaiting = runCli('init.mjs', [
    '--plan',
    '--answers', writeAnswers('awaiting.json', {
      coordinator: 'boss', executors: ['neko'], commitAuthorized: false, createWorktrees: true,
    }),
    '--dir', fresh,
  ], { cwd: fresh });
  assert.equal(awaiting.status, 0, awaiting.stdout + awaiting.stderr);
  const awaitingPlan = parseJson(awaiting);
  assert.equal(awaitingPlan.worktrees.base.kind, 'awaiting-commit');
  assert.equal(awaitingPlan.worktrees.base.ready, false);
  assert.equal(awaitingPlan.worktrees.items[0].status, 'pending');
  assert.equal(awaitingPlan.worktrees.items[0].action, 'pending');
  assert.equal(awaitingPlan.worktrees.items[0].scheduled, false);
  assert.deepEqual(awaitingPlan.worktrees.items[0].commands, []);
  assert.equal(awaitingPlan.worktrees.items.some((item) => item.scheduled), false);
  assert.equal(awaitingPlan.nextActions.some((action) => action.includes('git add') || action.includes('git commit')), false);
  assert.equal(awaitingPlan.nextActions.some((action) => action.includes('worktree add')), false);
  assert.equal(awaitingPlan.nextActions.some((action) => action.includes('init --agent neko')), false);
  assert.ok(awaitingPlan.warnings.some((warning) => warning.code === 'INIT_WORKTREE_AWAITING_COMMIT'));
  assert.ok(awaitingPlan.warnings.some((warning) => warning.code === 'INIT_WORKTREE_PENDING'));

  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# v1\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'c1']);
  const init = runCli('init.mjs', ['--yes', '--dir', repo, '--coordinator', 'boss', '--executor', 'neko'], { cwd: repo });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'c2']);
  const fullSha = git(repo, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# v3\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'c3']);
  const headSha = git(repo, ['rev-parse', 'HEAD']);
  assert.notEqual(fullSha, headSha);
  const sameAnswers = writeAnswers('same.json', {
    coordinator: 'boss', executors: ['neko'], commitAuthorized: false, createWorktrees: true,
  });
  const wtPath = path.resolve(repo, '..', `${path.basename(repo)}-neko`);

  const currentHead = parseJson(runCli('init.mjs', ['--plan', '--answers', sameAnswers, '--dir', repo], { cwd: repo }));
  assert.equal(currentHead.worktrees.base.kind, 'current-head');
  assert.equal(currentHead.worktrees.base.ready, true);
  assert.equal(currentHead.worktrees.base.ref, headSha);
  assert.equal(currentHead.worktrees.items[0].status, 'create');
  assert.equal(currentHead.worktrees.items[0].scheduled, true);
  assert.deepEqual(currentHead.worktrees.items[0].commands[0].argv,
    ['git', 'worktree', 'add', '--detach', wtPath, headSha]);
  assert.deepEqual(currentHead.blockers, []);

  git(repo, ['worktree', 'add', '--detach', wtPath, fullSha]);
  const outdated = parseJson(runCli('init.mjs', ['--plan', '--answers', sameAnswers, '--dir', repo], { cwd: repo }));
  assert.equal(outdated.worktrees.items[0].status, 'reuse');
  assert.equal(outdated.worktrees.items[0].head, fullSha);
  assert.equal(outdated.worktrees.items[0].action, 'sync-identity-init');
  assert.equal(outdated.worktrees.items[0].scheduled, true);
  assert.equal(outdated.worktrees.items[0].commands.length, 2);
  const syncArgv = outdated.worktrees.items[0].commands[0].argv;
  assert.equal(syncArgv[0], 'node');
  assert.match(syncArgv[1].replace(/\\/g, '/'), /worktree-sync\.mjs$/);
  assert.deepEqual(syncArgv.slice(2), ['sync', 'neko', '--to', headSha]);
  assert.match(outdated.worktrees.items[0].commands[1].argv[1].replace(/\\/g, '/'), /identity\.mjs$/);

  fs.writeFileSync(path.join(wtPath, '.teamwork-identity.json'), `${JSON.stringify({ agent: 'neko' })}\n`);
  const outdatedWithIdentity = parseJson(runCli('init.mjs', ['--plan', '--answers', sameAnswers, '--dir', repo], { cwd: repo }));
  assert.equal(outdatedWithIdentity.worktrees.items[0].status, 'reuse');
  assert.equal(outdatedWithIdentity.worktrees.items[0].action, 'sync');
  assert.equal(outdatedWithIdentity.worktrees.items[0].commands.length, 1);
  assert.deepEqual(outdatedWithIdentity.worktrees.items[0].commands[0].argv.slice(2), ['sync', 'neko', '--to', headSha]);

  fs.rmSync(path.join(wtPath, '.teamwork-identity.json'));
  git(wtPath, ['checkout', '-q', '--detach', headSha]);
  const sameBaseline = parseJson(runCli('init.mjs', ['--plan', '--answers', sameAnswers, '--dir', repo], { cwd: repo }));
  assert.equal(sameBaseline.worktrees.items[0].status, 'reuse');
  assert.equal(sameBaseline.worktrees.items[0].action, 'identity-init');
  assert.equal(sameBaseline.worktrees.items[0].commands.length, 1);
  assert.match(sameBaseline.worktrees.items[0].commands[0].argv[1].replace(/\\/g, '/'), /identity\.mjs$/);

  const plannedCommit = parseJson(runCli('init.mjs', [
    '--plan',
    '--answers', writeAnswers('planned.json', {
      coordinator: 'boss', executors: ['neko'], commitAuthorized: true, createWorktrees: true,
    }),
    '--dir', repo,
  ], { cwd: repo }));
  assert.equal(plannedCommit.worktrees.base.kind, 'planned-commit');
  assert.equal(plannedCommit.worktrees.items[0].status, 'reuse');
  assert.equal(plannedCommit.worktrees.items[0].action, 'sync-identity-init');
  assert.deepEqual(plannedCommit.worktrees.items[0].commands[0].argv.slice(2), ['sync', 'neko', '--to', '<INIT_SHA>']);
  assert.match(plannedCommit.worktrees.items[0].commands[1].argv[1].replace(/\\/g, '/'), /identity\.mjs$/);
});

test('doctor：目标仓只使用仓内框架副本工具、未注册固定树告警、外部 doctor 不回退目标仓伪脚本', (t) => {
  const root = tempDir(t, 'atw-doctor-tools-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# tool\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const init = runCli('init.mjs', [
    '--yes', '--dir', repo, '--coordinator', 'boss', '--executor', 'neko',
    '--remote-executor', 'tora', '--remote-host', 'OTHER',
  ], { cwd: repo });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const marker = path.join(root, 'fake-chain-ran.txt');
  fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'scripts', 'chain-status.mjs'),
    `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\nconsole.log(JSON.stringify({ scopes: [] }));\n`, 'utf8');
  const doctor = runCli('doctor.mjs', ['--dir', repo, '--json'], { cwd: repo });
  assert.equal(doctor.status, 1, doctor.stdout + doctor.stderr);
  const doctorJson = parseJson(doctor);
  assert.equal(fs.existsSync(marker), false, 'doctor 不得执行目标仓 scripts/chain-status.mjs');
  assert.equal(doctorJson.chain.state, 'ok');
  assert.equal(doctorJson.runtimeFiles.ok, true);
  const notRegistered = doctorJson.issues.find((issue) => issue.code === 'WORKTREE_NOT_REGISTERED');
  assert.ok(notRegistered, JSON.stringify(doctorJson.issues));
  assert.match(notRegistered.detail, /neko/);
  assert.equal(doctorJson.issues.some((issue) => issue.code === 'WORKTREE_NOT_REGISTERED' && issue.detail.includes('tora')), false);

  const raw = initGitRepo(path.join(root, 'raw'));
  writeJson(path.join(raw, 'teamwork.config.json'), {
    agents: [{ id: 'boss', role: 'coordinator' }],
  });
  const marker2 = path.join(root, 'fake-raw-chain-ran.txt');
  fs.mkdirSync(path.join(raw, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(raw, 'scripts', 'chain-status.mjs'),
    `require('node:fs').writeFileSync(${JSON.stringify(marker2)}, 'ran');\nconsole.log(JSON.stringify({ scopes: [] }));\n`, 'utf8');
  const rawDoctor = runCli('doctor.mjs', ['--dir', raw, '--json'], { cwd: repoRoot });
  const rawJson = parseJson(rawDoctor);
  assert.equal(fs.existsSync(marker2), false, '外部 doctor 不得回退执行目标仓任意 scripts/<tool>');
  assert.equal(rawJson.runtimeFiles.ok, false);
  assert.ok(rawJson.runtimeFiles.missing.includes('scripts/init.mjs'));
  assert.ok(rawJson.issues.some((issue) => issue.code === 'RUNTIME_FILES_MISSING'));
  assert.equal(rawJson.config.status, 'ok');
});

test('环境隔离：GIT_DIR/GIT_WORK_TREE/NODE_OPTIONS/NODE_PATH 污染下 inspect/doctor 仍读目标仓且子进程用干净环境', (t) => {
  const root = tempDir(t, 'atw-env-');
  const target = initGitRepo(path.join(root, 'target'));
  fs.writeFileSync(path.join(target, 'README.md'), '# target\n');
  git(target, ['add', '-A']);
  git(target, ['commit', '-q', '-m', 'init']);
  const init = runCli('init.mjs', ['--yes', '--dir', target, '--coordinator', 'boss'], { cwd: target });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  git(target, ['add', '-A']);
  git(target, ['commit', '-q', '-m', 'framework']);

  const decoy = initGitRepo(path.join(root, 'decoy'));
  fs.writeFileSync(path.join(decoy, 'README.md'), '# decoy\n');
  writeJson(path.join(decoy, 'teamwork.config.json'), {
    machines: [{ id: 'decoy-box', host: 'DECOY-HOST', agents: [{ id: 'decoy', role: 'coordinator' }] }],
  });
  git(decoy, ['add', '-A']);
  git(decoy, ['commit', '-q', '-m', 'decoy']);

  const marker = path.join(root, 'node-preload.log');
  const preload = path.join(root, 'preload.cjs');
  fs.writeFileSync(preload,
    `require('node:fs').appendFileSync(${JSON.stringify(marker)}, process.pid + '\\n');\n`, 'utf8');
  const polluted = {
    GIT_DIR: path.join(decoy, '.git'),
    GIT_WORK_TREE: decoy,
    GIT_INDEX_FILE: path.join(decoy, '.git', 'index'),
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.worktree',
    GIT_CONFIG_VALUE_0: decoy,
    GIT_CONFIG_GLOBAL: path.join(decoy, 'gitconfig'),
    NODE_OPTIONS: `--require "${preload.replace(/\\/g, '/')}"`,
    NODE_PATH: path.join(decoy, 'node_modules'),
  };
  const decoyBefore = snapshotTree(decoy);
  const targetBefore = snapshotTree(target);

  fs.rmSync(marker, { force: true });
  const inspect = runCli('init.mjs', ['--inspect', '--dir', target], { cwd: target, env: polluted });
  assert.equal(inspect.status, 0, inspect.stdout + inspect.stderr);
  const inspectJson = parseJson(inspect);
  assert.equal(inspectJson.repo.root, target);
  assert.equal(inspectJson.scenario, 'existing');
  assert.equal(inspectJson.config.status, 'ok');
  assert.equal(fs.readFileSync(marker, 'utf8').trim().split(/\r?\n/).length, 1, 'inspect 不得把 NODE_OPTIONS 传给子进程');
  assert.deepEqual(snapshotTree(decoy), decoyBefore);

  fs.rmSync(marker, { force: true });
  const doctor = runCli('doctor.mjs', ['--dir', target, '--json'], { cwd: target, env: polluted });
  assert.equal(doctor.status, 1, doctor.stdout + doctor.stderr);
  const doctorJson = parseJson(doctor);
  assert.equal(doctorJson.repo.root, target);
  assert.equal(doctorJson.config.status, 'ok');
  assert.equal(doctorJson.chain.state, 'ok');
  assert.equal(doctorJson.worktrees.state, 'ok');
  assert.equal(doctorJson.runtimeFiles.ok, true);
  assert.equal(doctorJson.issues.some((issue) => issue.code === 'DOCTOR_SPAWN_FAILED'), false);
  const preloadLines = fs.readFileSync(marker, 'utf8').trim().split(/\r?\n/).filter(Boolean);
  assert.equal(preloadLines.length, 1, `子进程不应继承 NODE_OPTIONS：${preloadLines.length} 个进程加载了 preload`);
  assert.deepEqual(snapshotTree(decoy), decoyBefore);
  assert.deepEqual(snapshotTree(target), targetBefore);
});

test('init 读取失败 fail-closed：git status/worktree list/executor dirty 结构化错误，不复用/不建树', (t) => {
  const root = tempDir(t, 'atw-read-fail-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# fail\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const init = runCli('init.mjs', ['--yes', '--dir', repo, '--coordinator', 'boss', '--executor', 'neko'], { cwd: repo });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'framework']);
  const answersPath = path.join(root, 'answers.json');
  writeJson(answersPath, {
    coordinator: 'boss', executors: ['neko'], commitAuthorized: true, createWorktrees: true,
  });

  const indexFile = path.join(repo, '.git', 'index');
  const indexBackup = fs.readFileSync(indexFile);
  fs.writeFileSync(indexFile, 'garbage-index');
  const badInspect = runCli('init.mjs', ['--inspect', '--dir', repo], { cwd: repo });
  assert.equal(badInspect.status, 0, badInspect.stdout + badInspect.stderr);
  const badInspectJson = parseJson(badInspect);
  assert.equal(badInspectJson.git.dirty.clean, false);
  assert.equal(badInspectJson.git.dirty.unknown, true);
  assert.equal(badInspectJson.git.dirty.error.code, 'INIT_GIT_STATUS_FAILED');
  assert.ok(badInspectJson.blockers.some((blocker) => blocker.code === 'INIT_GIT_STATUS_FAILED'));
  const badPlan = runCli('init.mjs', ['--plan', '--answers', answersPath, '--dir', repo], { cwd: repo });
  assert.notEqual(badPlan.status, 0, badPlan.stdout + badPlan.stderr);
  const badPlanJson = parseJson(badPlan);
  assert.ok(badPlanJson.blockers.some((blocker) => blocker.code === 'INIT_GIT_STATUS_FAILED'));
  assert.equal(badPlanJson.worktrees.items.some((item) => item.scheduled || item.status === 'create' || item.commands.length > 0), false);
  fs.writeFileSync(indexFile, indexBackup);

  const faultEnv = { TEAMWORK_INIT_FAULT_GIT: 'worktree-list' };
  const listInspect = runCli('init.mjs', ['--inspect', '--dir', repo], { cwd: repo, env: faultEnv });
  assert.equal(listInspect.status, 0, listInspect.stdout + listInspect.stderr);
  const listInspectJson = parseJson(listInspect);
  assert.equal(listInspectJson.worktrees.unknown, true);
  assert.equal(listInspectJson.worktrees.error.code, 'INIT_WORKTREE_LIST_FAILED');
  assert.ok(listInspectJson.blockers.some((blocker) => blocker.code === 'INIT_WORKTREE_LIST_FAILED'));
  const listPlan = runCli('init.mjs', ['--plan', '--answers', answersPath, '--dir', repo], { cwd: repo, env: faultEnv });
  assert.notEqual(listPlan.status, 0, listPlan.stdout + listPlan.stderr);
  const listPlanJson = parseJson(listPlan);
  assert.ok(listPlanJson.blockers.some((blocker) => blocker.code === 'INIT_WORKTREE_LIST_FAILED'));
  assert.equal(listPlanJson.worktrees.items.some((item) => item.scheduled || item.status === 'create' || item.commands.length > 0), false);

  const wtPath = path.resolve(repo, '..', `${path.basename(repo)}-neko`);
  git(repo, ['worktree', 'add', '--detach', wtPath, 'HEAD']);
  const dirtyEnv = { TEAMWORK_INIT_FAULT_GIT: 'executor-status' };
  const dirtyInspect = runCli('init.mjs', ['--inspect', '--dir', repo], { cwd: repo, env: dirtyEnv });
  assert.equal(dirtyInspect.status, 0, dirtyInspect.stdout + dirtyInspect.stderr);
  const dirtyInspectJson = parseJson(dirtyInspect);
  const nekoRow = dirtyInspectJson.executors.find((row) => row.id === 'neko');
  assert.equal(nekoRow.dirty, null);
  assert.equal(nekoRow.dirtyStatus, 'error');
  assert.equal(nekoRow.dirtyError.code, 'INIT_GIT_STATUS_FAILED');
  assert.ok(dirtyInspectJson.blockers.some((blocker) => blocker.code === 'INIT_GIT_STATUS_FAILED'
    && blocker.detail.includes('neko')));
  const dirtyPlan = runCli('init.mjs', ['--plan', '--answers', answersPath, '--dir', repo], { cwd: repo, env: dirtyEnv });
  assert.equal(dirtyPlan.status, 0, dirtyPlan.stdout + dirtyPlan.stderr);
  const dirtyPlanJson = parseJson(dirtyPlan);
  assert.equal(dirtyPlanJson.worktrees.items[0].status, 'blocked');
  assert.equal(dirtyPlanJson.worktrees.items[0].reason, 'dirty-unknown');
  assert.equal(dirtyPlanJson.worktrees.items[0].scheduled, false);
  assert.deepEqual(dirtyPlanJson.worktrees.items[0].commands, []);
  assert.ok(dirtyPlanJson.warnings.some((warning) => warning.code === 'INIT_WORKTREE_BLOCKED'));
});

test('roadmap 路径变更保护：旧活路线图仍存在时阻断，旧文件不存在或新旧同路径允许', (t) => {
  const root = tempDir(t, 'atw-roadmap-change-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# rm-change\n');
  writeJson(path.join(repo, 'teamwork.config.json'), {
    machines: [{ id: 'alpha', host: HERE, agents: [{ id: 'boss', role: 'coordinator' }] }],
    roadmap: { designDir: 'design', file: 'roadmap.md', milestonesDir: 'milestones' },
  });
  const oldFile = path.join(repo, 'design', 'roadmap.md');
  fs.mkdirSync(path.join(repo, 'design', 'milestones'), { recursive: true });
  fs.writeFileSync(oldFile, '# 旧活路线图\n\n## 大事项：`shop`\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'design', 'milestones', '.gitkeep'), '', 'utf8');
  const configPath = path.join(repo, 'teamwork.config.json');
  const configBefore = fs.readFileSync(configPath, 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const newPathAnswers = path.join(root, 'new-path.json');
  writeJson(newPathAnswers, {
    coordinator: 'boss',
    roadmap: { mode: 'enable', designDir: 'docs/design', file: 'roadmap.md', milestonesDir: 'milestones' },
  });

  const blocked = runCli('init.mjs', ['--plan', '--answers', newPathAnswers, '--dir', repo], { cwd: repo });
  assert.notEqual(blocked.status, 0, blocked.stdout + blocked.stderr);
  const blockedJson = parseJson(blocked);
  assert.equal(blockedJson.config.action, 'blocked');
  const blocker = blockedJson.blockers.find((item) => item.code === 'INIT_ROADMAP_MIGRATION');
  assert.ok(blocker, JSON.stringify(blockedJson.blockers));
  assert.ok(blocker.detail.includes(oldFile), blocker.detail);
  assert.ok(blocker.detail.includes(path.join(repo, 'design', 'milestones')), blocker.detail);
  assert.ok(blocker.detail.includes(path.join(repo, 'docs', 'design', 'roadmap.md')), blocker.detail);
  assert.ok(blocker.detail.includes(path.join(repo, 'docs', 'design', 'milestones')), blocker.detail);
  const applyBlocked = runCli('init.mjs', ['--yes', '--answers', newPathAnswers, '--dir', repo], { cwd: repo });
  assert.notEqual(applyBlocked.status, 0, applyBlocked.stdout + applyBlocked.stderr);
  assert.match(applyBlocked.stderr, /INIT_ROADMAP_MIGRATION/);
  assert.equal(fs.existsSync(path.join(repo, 'docs', 'design', 'roadmap.md')), false);
  assert.equal(fs.readFileSync(oldFile, 'utf8'), '# 旧活路线图\n\n## 大事项：`shop`\n');
  assert.equal(fs.readFileSync(configPath, 'utf8'), configBefore);

  const sameAnswers = path.join(root, 'same-path.json');
  writeJson(sameAnswers, {
    coordinator: 'boss',
    roadmap: { mode: 'enable', designDir: 'design', file: 'roadmap.md', milestonesDir: 'milestones' },
  });
  const same = runCli('init.mjs', ['--plan', '--answers', sameAnswers, '--dir', repo], { cwd: repo });
  assert.equal(same.status, 0, same.stdout + same.stderr);
  const sameJson = parseJson(same);
  assert.deepEqual(sameJson.blockers, []);
  assert.equal(sameJson.actions.roadmap.fileAction, 'keep');
  assert.equal(fs.readFileSync(oldFile, 'utf8'), '# 旧活路线图\n\n## 大事项：`shop`\n');

  fs.rmSync(oldFile);
  const missingOld = runCli('init.mjs', ['--plan', '--answers', newPathAnswers, '--dir', repo], { cwd: repo });
  assert.equal(missingOld.status, 0, missingOld.stdout + missingOld.stderr);
  const missingOldJson = parseJson(missingOld);
  assert.deepEqual(missingOldJson.blockers, []);
  assert.equal(missingOldJson.actions.roadmap.fileAction, 'create-template');
  assert.equal(missingOldJson.actions.roadmap.designDir, 'docs/design');
  const applied = runCli('init.mjs', ['--yes', '--answers', newPathAnswers, '--dir', repo], { cwd: repo });
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  assert.equal(fs.existsSync(path.join(repo, 'docs', 'design', 'roadmap.md')), true);
  assert.equal(fs.existsSync(oldFile), false);
});

function makeDirLink(target, link) {
  fs.mkdirSync(path.dirname(link), { recursive: true });
  try {
    fs.symlinkSync(path.resolve(target), link, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch {
    return false;
  }
}

test('init roadmap containment：designRoot/file/milestones 不得写入 .git、框架目录及其真实路径（含 junction/symlink）', (t) => {
  const root = tempDir(t, 'atw-roadmap-contained-');
  const cases = [
    ['dot-git', { designDir: '.git', file: 'hooks/post-checkout', milestonesDir: 'hooks' }],
    ['framework-file', { designDir: '.', file: 'scripts/agentTeamWork/scripts/init.mjs', milestonesDir: 'milestones' }],
    ['framework-ancestor', { designDir: 'scripts', file: 'agentTeamWork/roadmap.md', milestonesDir: 'milestones' }],
  ];
  for (const [name, roadmap] of cases) {
    const repo = initGitRepo(path.join(root, name));
    fs.writeFileSync(path.join(repo, 'README.md'), '# contained\n');
    writeJson(path.join(repo, 'teamwork.config.json'), {
      machines: [{ id: 'alpha', host: HERE, agents: [{ id: 'boss', role: 'coordinator' }] }],
      roadmap,
    });
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'init']);
    const before = snapshotTree(repo);
    const answers = path.join(root, `${name}.json`);
    writeJson(answers, {
      coordinator: 'boss',
      roadmap: {
        mode: 'enable', designDir: roadmap.designDir, file: roadmap.file, milestonesDir: roadmap.milestonesDir,
      },
    });
    const plan = runCli('init.mjs', ['--plan', '--answers', answers, '--dir', repo], { cwd: repo });
    assert.notEqual(plan.status, 0, `${name}: ${plan.stdout}`);
    const planJson = parseJson(plan);
    assert.ok(planJson.blockers.some((blocker) => blocker.code === 'INIT_CONFIG_INVALID'), JSON.stringify(planJson.blockers));
    const apply = runCli('init.mjs', ['--yes', '--answers', answers, '--dir', repo], { cwd: repo });
    assert.notEqual(apply.status, 0, `${name}: ${apply.stdout}`);
    assert.match(apply.stderr, /INIT_CONFIG_INVALID/);
    assert.deepEqual(snapshotTree(repo), before, `${name} 命中保护时 apply 必须零写盘`);
  }

  const linked = initGitRepo(path.join(root, 'linked'));
  fs.writeFileSync(path.join(linked, 'README.md'), '# linked\n');
  fs.mkdirSync(path.join(linked, 'scripts', 'agentTeamWork'), { recursive: true });
  const gitLink = path.join(linked, 'linked-git');
  const fwLink = path.join(linked, 'linked-fw');
  writeJson(path.join(linked, 'teamwork.config.json'), {
    machines: [{ id: 'alpha', host: HERE, agents: [{ id: 'boss', role: 'coordinator' }] }],
    roadmap: { designDir: 'linked-git', file: 'hooks/post-checkout', milestonesDir: 'hooks' },
  });
  git(linked, ['add', 'README.md', 'teamwork.config.json']);
  git(linked, ['commit', '-q', '-m', 'init']);
  assert.ok(makeDirLink(path.join(linked, '.git'), gitLink), '应支持目录 junction/symlink（.git）');
  assert.ok(makeDirLink(path.join(linked, 'scripts', 'agentTeamWork'), fwLink), '应支持目录 junction/symlink（框架）');
  const gitPlan = runCli('init.mjs', ['--plan', '--dir', linked, '--coordinator', 'boss'], { cwd: linked });
  assert.notEqual(gitPlan.status, 0, gitPlan.stdout);
  assert.ok(parseJson(gitPlan).blockers.some((blocker) => blocker.code === 'INIT_CONFIG_INVALID'));
  const fwCfg = JSON.parse(fs.readFileSync(path.join(linked, 'teamwork.config.json'), 'utf8'));
  fwCfg.roadmap = { designDir: 'linked-fw', file: 'roadmap.md', milestonesDir: 'milestones' };
  writeJson(path.join(linked, 'teamwork.config.json'), fwCfg);
  const linkedBefore = snapshotTree(linked);
  const fwPlan = runCli('init.mjs', ['--plan', '--dir', linked, '--coordinator', 'boss'], { cwd: linked });
  assert.notEqual(fwPlan.status, 0, fwPlan.stdout);
  assert.ok(parseJson(fwPlan).blockers.some((blocker) => blocker.code === 'INIT_CONFIG_INVALID'));
  const linkedApply = runCli('init.mjs', ['--yes', '--dir', linked, '--coordinator', 'boss'], { cwd: linked });
  assert.notEqual(linkedApply.status, 0);
  assert.match(linkedApply.stderr, /INIT_CONFIG_INVALID/);
  assert.deepEqual(snapshotTree(linked), linkedBefore);

  // linked worktree：.git 是文件，真实 git-common-dir 仍受保护
  const mainRepo = initGitRepo(path.join(root, 'main-wt'));
  fs.writeFileSync(path.join(mainRepo, 'README.md'), '# main\n');
  git(mainRepo, ['add', '-A']);
  git(mainRepo, ['commit', '-q', '-m', 'init']);
  const wt = path.join(root, 'linked-wt');
  git(mainRepo, ['worktree', 'add', '--detach', wt, 'HEAD']);
  const relToGit = path.relative(wt, path.join(mainRepo, '.git'));
  writeJson(path.join(wt, 'teamwork.config.json'), {
    machines: [{ id: 'alpha', host: HERE, agents: [{ id: 'boss', role: 'coordinator' }] }],
    roadmap: { designDir: relToGit, file: 'hooks/post-checkout', milestonesDir: 'hooks' },
  });
  const wtPlan = runCli('init.mjs', ['--plan', '--dir', wt, '--coordinator', 'boss'], { cwd: wt });
  assert.notEqual(wtPlan.status, 0, wtPlan.stdout);
  assert.ok(parseJson(wtPlan).blockers.some((blocker) => blocker.code === 'INIT_CONFIG_INVALID'));
});

test('init copy containment：目标 junction/symlink 指向仓外或源祖先，以及目标子树/源内链接逃逸均零写盘拒绝', (t) => {
  const root = tempDir(t, 'atw-copy-contained-');
  const fwRoot = path.join(root, 'framework');
  copyFrameworkFixture(fwRoot);
  const runFw = (args, cwd) => spawnSync(process.execPath, [
    path.join(fwRoot, 'scripts', 'init.mjs'), ...args,
  ], { cwd, encoding: 'utf8', windowsHide: true, timeout: 60_000 });

  const outside = path.join(root, 'outside-target');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'sentinel.txt'), 'KEEP-OUTSIDE\n');
  const target1 = initGitRepo(path.join(root, 'target1'));
  assert.ok(makeDirLink(outside, path.join(target1, 'scripts', 'agentTeamWork')), '应支持目标 junction/symlink 逃逸用例');
  const target1Before = snapshotTree(target1);
  const outsideBefore = snapshotTree(outside);
  const r1 = runFw(['--yes', '--dir', target1, '--coordinator', 'boss'], target1);
  assert.notEqual(r1.status, 0, r1.stdout + r1.stderr);
  assert.match(r1.stderr, /INIT_COPY_CONTAINMENT/);
  assert.deepEqual(snapshotTree(target1), target1Before);
  assert.deepEqual(snapshotTree(outside), outsideBefore);
  assert.equal(fs.readFileSync(path.join(outside, 'sentinel.txt'), 'utf8'), 'KEEP-OUTSIDE\n');

  const sentinelSource = path.join(fwRoot, 'source-sentinel.txt');
  fs.writeFileSync(sentinelSource, 'KEEP-SOURCE\n');
  const sourceBefore = snapshotTree(fwRoot);
  const target2 = initGitRepo(path.join(root, 'target2'));
  assert.ok(makeDirLink(fwRoot, path.join(target2, 'scripts', 'agentTeamWork')), '应支持指向源祖先的 junction/symlink 用例');
  const target2Before = snapshotTree(target2);
  const r2 = runFw(['--yes', '--dir', target2, '--coordinator', 'boss'], target2);
  assert.notEqual(r2.status, 0, r2.stdout + r2.stderr);
  assert.match(r2.stderr, /INIT_COPY_CONTAINMENT/);
  assert.deepEqual(snapshotTree(target2), target2Before);
  assert.deepEqual(snapshotTree(fwRoot), sourceBefore);

  const nestedOutside = path.join(root, 'nested-outside');
  fs.mkdirSync(nestedOutside, { recursive: true });
  fs.writeFileSync(path.join(nestedOutside, 'nested.txt'), 'NESTED-KEEP\n');
  const target3 = initGitRepo(path.join(root, 'target3'));
  const nestedTargetRoot = path.join(target3, 'scripts', 'agentTeamWork');
  fs.mkdirSync(nestedTargetRoot, { recursive: true });
  assert.ok(makeDirLink(nestedOutside, path.join(nestedTargetRoot, 'docs')), '应支持目标内嵌套 junction/symlink 用例');
  const target3Before = snapshotTree(target3);
  const nestedBefore = snapshotTree(nestedOutside);
  const r3 = runFw(['--yes', '--dir', target3, '--coordinator', 'boss'], target3);
  assert.notEqual(r3.status, 0, r3.stdout + r3.stderr);
  assert.match(r3.stderr, /INIT_COPY_CONTAINMENT/);
  assert.deepEqual(snapshotTree(target3), target3Before);
  assert.deepEqual(snapshotTree(nestedOutside), nestedBefore);
});

test('init commitPaths 精确文件化：用户报告/委派草稿不被裹挟、AGENTS/.gitignore 脏改动阻断、无关报告不影响 current-head 证明', (t) => {
  const root = tempDir(t, 'atw-exact-paths-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# exact\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const initAnswers = path.join(root, 'init.json');
  writeJson(initAnswers, {
    coordinator: 'boss',
    executors: ['neko'],
    roadmap: { mode: 'enable', designDir: 'design', file: 'roadmap.md', milestonesDir: 'milestones' },
    commitAuthorized: false,
    createWorktrees: true,
  });
  const init = runCli('init.mjs', ['--yes', '--answers', initAnswers, '--dir', repo], { cwd: repo });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'framework']);
  const machineId = sanitizeMachineId(HERE);
  const reportFile = path.join(repo, 'agentTeamWork', machineId, 'report', 'report-user-neko@boss.md');
  const delegationFile = path.join(repo, 'delegations', 'delegation-draft-alpha@beta.md');
  fs.writeFileSync(reportFile, '# user report draft\n', 'utf8');
  fs.writeFileSync(delegationFile, '# user delegation draft\n', 'utf8');
  fs.appendFileSync(path.join(repo, 'AGENTS.md'), '\nUSER-UNCOMMITTED-LINE\n');
  fs.appendFileSync(path.join(repo, '.gitignore'), '\nuser-ignore-line\n');
  git(repo, ['add', 'AGENTS.md']);
  const dirtyBefore = snapshotTree(repo);
  const dirtyPlan = runCli('init.mjs', ['--plan', '--answers', initAnswers, '--dir', repo], { cwd: repo });
  assert.notEqual(dirtyPlan.status, 0, dirtyPlan.stdout + dirtyPlan.stderr);
  const dirtyPlanJson = parseJson(dirtyPlan);
  assert.ok(dirtyPlanJson.blockers.some((blocker) => blocker.code === 'INIT_SHARED_FILE_DIRTY'
    && blocker.detail.includes('AGENTS.md')), JSON.stringify(dirtyPlanJson.blockers));
  assert.ok(dirtyPlanJson.blockers.some((blocker) => blocker.code === 'INIT_SHARED_FILE_DIRTY'
    && blocker.detail.includes('.gitignore')), JSON.stringify(dirtyPlanJson.blockers));
  const dirtyApply = runCli('init.mjs', ['--yes', '--answers', initAnswers, '--dir', repo], { cwd: repo });
  assert.notEqual(dirtyApply.status, 0, dirtyApply.stdout + dirtyApply.stderr);
  assert.match(dirtyApply.stderr, /INIT_SHARED_FILE_DIRTY/);
  assert.deepEqual(snapshotTree(repo), dirtyBefore, '共享文件脏改动阻断时 apply 零写盘');

  git(repo, ['reset', '-q', 'HEAD', '--', 'AGENTS.md']);
  git(repo, ['checkout', '--', 'AGENTS.md']);
  git(repo, ['checkout', '--', '.gitignore']);
  fs.appendFileSync(path.join(repo, 'design', 'roadmap.md'), '\nUSER-ROADMAP-EDIT\n');
  const plan = runCli('init.mjs', ['--plan', '--answers', initAnswers, '--dir', repo], { cwd: repo });
  assert.equal(plan.status, 0, plan.stdout + plan.stderr);
  const planJson = parseJson(plan);
  assert.deepEqual(planJson.blockers, []);
  assert.equal(planJson.worktrees.base.kind, 'current-head');
  assert.equal(planJson.worktrees.base.ready, true);
  assert.equal(planJson.worktrees.items[0].scheduled, true);
  for (const excluded of [
    'agentTeamWork', 'delegations', 'scripts/agentTeamWork', 'design', 'design/milestones',
    `agentTeamWork/${machineId}/report/report-user-neko@boss.md`,
    'delegations/delegation-draft-alpha@beta.md',
    'design/roadmap.md', 'design/milestones/.gitkeep',
  ]) {
    assert.equal(planJson.commitPaths.includes(excluded), false, `commitPaths 不应包含：${excluded}`);
  }
  for (const included of [
    'teamwork.config.json', 'AGENTS.md', '.gitignore',
    `agentTeamWork/${machineId}/task/.gitkeep`,
    `agentTeamWork/${machineId}/task/archive/.gitkeep`,
    `agentTeamWork/${machineId}/report/.gitkeep`,
    `agentTeamWork/${machineId}/report/archive/.gitkeep`,
    'delegations/.gitkeep', 'delegations/archive/.gitkeep',
    'scripts/agentTeamWork/scripts/init.mjs',
    'scripts/agentTeamWork/scripts/doctor.mjs',
    'scripts/agentTeamWork/.agentTeamWork-version',
  ]) {
    assert.ok(planJson.commitPaths.includes(included), `commitPaths 应包含精确文件：${included}`);
  }

  const cleanRepo = initGitRepo(path.join(root, 'clean-shared'));
  fs.writeFileSync(path.join(cleanRepo, 'README.md'), '# clean\n');
  fs.writeFileSync(path.join(cleanRepo, 'AGENTS.md'), '# 用户既有约定\n');
  fs.writeFileSync(path.join(cleanRepo, '.gitignore'), 'node_modules/\n');
  git(cleanRepo, ['add', '-A']);
  git(cleanRepo, ['commit', '-q', '-m', 'init']);
  const cleanInit = runCli('init.mjs', ['--yes', '--dir', cleanRepo, '--coordinator', 'boss'], { cwd: cleanRepo });
  assert.equal(cleanInit.status, 0, cleanInit.stdout + cleanInit.stderr);
  assert.match(fs.readFileSync(path.join(cleanRepo, 'AGENTS.md'), 'utf8'), /agentTeamWork:START/);
  assert.match(fs.readFileSync(path.join(cleanRepo, '.gitignore'), 'utf8'), /\.teamwork-identity\.json/);
});

test('init roadmap 迁移保护：file 不变只改 milestones、旧 file 缺失但有任务图、空旧目录与旧默认布局残留', (t) => {
  const root = tempDir(t, 'atw-milestones-move-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# ms\n');
  writeJson(path.join(repo, 'teamwork.config.json'), {
    machines: [{ id: 'alpha', host: HERE, agents: [{ id: 'boss', role: 'coordinator' }] }],
    roadmap: { designDir: 'design', file: 'roadmap.md', milestonesDir: 'milestones' },
  });
  fs.mkdirSync(path.join(repo, 'design', 'milestones', 'shop'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'design', 'milestones', 'shop', 'cart.md'), '# 任务图\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const configPath = path.join(repo, 'teamwork.config.json');
  const configBefore = fs.readFileSync(configPath, 'utf8');
  const answers = path.join(root, 'move-milestones.json');
  writeJson(answers, {
    coordinator: 'boss',
    roadmap: { mode: 'enable', designDir: 'design', file: 'roadmap.md', milestonesDir: 'milestones2' },
  });
  const blocked = runCli('init.mjs', ['--plan', '--answers', answers, '--dir', repo], { cwd: repo });
  assert.notEqual(blocked.status, 0, blocked.stdout + blocked.stderr);
  const blocker = parseJson(blocked).blockers.find((item) => item.code === 'INIT_ROADMAP_MIGRATION');
  assert.ok(blocker, blocked.stdout);
  assert.ok(blocker.detail.includes(path.join(repo, 'design', 'milestones')), blocker.detail);
  assert.ok(blocker.detail.includes(path.join(repo, 'design', 'milestones2')), blocker.detail);
  const apply = runCli('init.mjs', ['--yes', '--answers', answers, '--dir', repo], { cwd: repo });
  assert.notEqual(apply.status, 0);
  assert.match(apply.stderr, /INIT_ROADMAP_MIGRATION/);
  assert.equal(fs.existsSync(path.join(repo, 'design', 'milestones2')), false);
  assert.equal(fs.readFileSync(configPath, 'utf8'), configBefore);

  // 旧 file 缺失，但旧任务图目录仍有内容 → 仍阻断
  fs.rmSync(path.join(repo, 'design', 'milestones', 'shop'), { recursive: true, force: true });
  fs.writeFileSync(path.join(repo, 'design', 'milestones', 'cart.md'), '# 残留任务图\n');
  const missingFileBlocked = runCli('init.mjs', ['--plan', '--answers', answers, '--dir', repo], { cwd: repo });
  assert.notEqual(missingFileBlocked.status, 0, missingFileBlocked.stdout + missingFileBlocked.stderr);
  assert.ok(parseJson(missingFileBlocked).blockers.some((item) => item.code === 'INIT_ROADMAP_MIGRATION'));

  // 旧任务图目录为空（或仅 .gitkeep）→ 允许
  fs.rmSync(path.join(repo, 'design', 'milestones', 'cart.md'));
  fs.writeFileSync(path.join(repo, 'design', 'milestones', '.gitkeep'), '');
  const emptyAllowed = runCli('init.mjs', ['--plan', '--answers', answers, '--dir', repo], { cwd: repo });
  assert.equal(emptyAllowed.status, 0, emptyAllowed.stdout + emptyAllowed.stderr);
  assert.deepEqual(parseJson(emptyAllowed).blockers, []);
  assert.equal(parseJson(emptyAllowed).actions.roadmap.milestonesDir, 'milestones2');

  // 旧默认外置布局仅任务图目录有残留（旧 roadmap file 不存在）→ 同类保护
  const legacyRoot = tempDir(t, 'atw-legacy-ms-');
  const legacyRepo = initGitRepo(path.join(legacyRoot, 'repo'));
  fs.writeFileSync(path.join(legacyRepo, 'README.md'), '# legacy\n');
  writeJson(path.join(legacyRepo, 'teamwork.config.json'), {
    machines: [{ id: 'alpha', host: HERE, agents: [{ id: 'boss', role: 'coordinator' }] }],
    roadmap: { file: 'roadmap.md', milestonesDir: 'milestones' },
  });
  git(legacyRepo, ['add', '-A']);
  git(legacyRepo, ['commit', '-q', '-m', 'init']);
  fs.mkdirSync(path.join(legacyRoot, 'design', 'milestones', 'shop'), { recursive: true });
  fs.writeFileSync(path.join(legacyRoot, 'design', 'milestones', 'shop', 'cart.md'), '# 旧外置任务图\n');
  const legacyPlan = runCli('init.mjs', ['--plan', '--dir', legacyRepo, '--coordinator', 'boss'], { cwd: legacyRepo });
  assert.notEqual(legacyPlan.status, 0, legacyPlan.stdout + legacyPlan.stderr);
  const legacyBlocker = parseJson(legacyPlan).blockers.find((item) => item.code === 'INIT_ROADMAP_MIGRATION');
  assert.ok(legacyBlocker && legacyBlocker.detail.includes(path.join(legacyRoot, 'design', 'milestones')), legacyPlan.stdout);
  fs.rmSync(path.join(legacyRoot, 'design', 'milestones'), { recursive: true, force: true });
  fs.mkdirSync(path.join(legacyRoot, 'design', 'milestones'), { recursive: true });
  fs.writeFileSync(path.join(legacyRoot, 'design', 'milestones', '.gitkeep'), '');
  const legacyAllowed = runCli('init.mjs', ['--plan', '--dir', legacyRepo, '--coordinator', 'boss'], { cwd: legacyRepo });
  assert.equal(legacyAllowed.status, 0, legacyAllowed.stdout + legacyAllowed.stderr);
});

test('init flat host 漂移：非 force 显式 host 不一致拒绝；force 迁移联邦同步本机 host 并保留真正 remote host', (t) => {
  const root = tempDir(t, 'atw-flat-host-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# flat host\n');
  const configPath = path.join(repo, 'teamwork.config.json');
  writeJson(configPath, {
    agents: [
      { id: 'boss', role: 'coordinator', host: 'OLD-HOST', title: '旧主脑' },
      { id: 'neko', role: 'executor', worktree: 'repo-neko', host: 'OLD-HOST', title: '旧执行者' },
      { id: 'remote-one', role: 'executor', host: 'REAL-OTHER', title: '真他机' },
      { id: 'helper', role: 'subagent' },
    ],
  });
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const answers = path.join(root, 'host-new.json');
  writeJson(answers, { coordinator: 'boss', host: 'NEW-HOST', executors: ['neko'] });
  const configBefore = fs.readFileSync(configPath, 'utf8');
  const before = snapshotTree(repo);
  const denied = runCli('init.mjs', ['--yes', '--answers', answers, '--dir', repo], { cwd: repo });
  assert.notEqual(denied.status, 0, denied.stdout + denied.stderr);
  assert.match(denied.stderr, /INIT_MACHINE_HOST_CONFLICT/);
  assert.equal(fs.readFileSync(configPath, 'utf8'), configBefore);
  assert.deepEqual(snapshotTree(repo), before);

  const forced = runCli('init.mjs', ['--yes', '--force', '--answers', answers, '--dir', repo], { cwd: repo });
  assert.equal(forced.status, 0, forced.stdout + forced.stderr);
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.deepEqual(validateTeamworkConfig(cfg).machines.map((machine) => machine.id), ['new-host']);
  const segment = cfg.machines[0];
  assert.equal(segment.host, 'NEW-HOST');
  const byId = Object.fromEntries(segment.agents.map((agent) => [agent.id, agent]));
  assert.equal(byId.boss.role, 'coordinator');
  assert.equal('host' in byId.boss, false, '本地 coordinator 的旧 host 字段应清除或同步');
  assert.equal(byId.neko.role, 'executor');
  assert.equal(byId.neko.worktree, 'repo-neko');
  assert.equal('host' in byId.neko, false, '本机固定 executor 的旧 host 字段应清除或同步');
  assert.equal(byId['remote-one'].host, 'REAL-OTHER', '真正 remote executor 的 host 必须保留');
  assert.equal(byId['remote-one'].title, '真他机');
  assert.equal(byId.helper.role, 'subagent');
  const agentsMd = fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8');
  assert.match(agentsMd, /只能在 NEW-HOST 上行动/);
  assert.doesNotMatch(agentsMd, /OLD-HOST/);
});

test('init 目标类型预检：框架目标为文件、AGENTS 为目录、designRoot 为文件、模板缺失均为 plan blocker 且 apply 零写盘', (t) => {
  const root = tempDir(t, 'atw-target-types-');
  const makeRepo = (name, setup) => {
    const repo = initGitRepo(path.join(root, name));
    fs.writeFileSync(path.join(repo, 'README.md'), `# ${name}\n`);
    setup(repo);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'init']);
    return repo;
  };

  const fwFileRepo = makeRepo('fw-file', (repo) => {
    fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'scripts', 'agentTeamWork'), 'not a directory\n');
  });
  const fwBefore = snapshotTree(fwFileRepo);
  const fwPlan = runCli('init.mjs', ['--plan', '--dir', fwFileRepo, '--coordinator', 'boss'], { cwd: fwFileRepo });
  assert.notEqual(fwPlan.status, 0, fwPlan.stdout + fwPlan.stderr);
  assert.ok(parseJson(fwPlan).blockers.some((blocker) => blocker.code === 'INIT_WRITE_TARGET_CONFLICT'
    && blocker.detail.includes('scripts')), fwPlan.stdout);
  const fwApply = runCli('init.mjs', ['--yes', '--dir', fwFileRepo, '--coordinator', 'boss'], { cwd: fwFileRepo });
  assert.notEqual(fwApply.status, 0, fwApply.stdout + fwApply.stderr);
  assert.match(fwApply.stderr, /INIT_WRITE_TARGET_CONFLICT/);
  assert.deepEqual(snapshotTree(fwFileRepo), fwBefore);

  const agentsDirRepo = makeRepo('agents-dir', (repo) => {
    fs.mkdirSync(path.join(repo, 'AGENTS.md'), { recursive: true });
  });
  const agentsBefore = snapshotTree(agentsDirRepo);
  const agentsPlan = runCli('init.mjs', ['--plan', '--dir', agentsDirRepo, '--coordinator', 'boss'], { cwd: agentsDirRepo });
  assert.notEqual(agentsPlan.status, 0, agentsPlan.stdout + agentsPlan.stderr);
  assert.ok(parseJson(agentsPlan).blockers.some((blocker) => blocker.code === 'INIT_WRITE_TARGET_CONFLICT'
    && blocker.detail.includes('AGENTS.md')), agentsPlan.stdout);
  const agentsApply = runCli('init.mjs', ['--yes', '--dir', agentsDirRepo, '--coordinator', 'boss'], { cwd: agentsDirRepo });
  assert.notEqual(agentsApply.status, 0, agentsApply.stdout + agentsApply.stderr);
  assert.match(agentsApply.stderr, /INIT_WRITE_TARGET_CONFLICT/);
  assert.deepEqual(snapshotTree(agentsDirRepo), agentsBefore);

  const designFileRepo = initGitRepo(path.join(root, 'design-file'));
  fs.writeFileSync(path.join(designFileRepo, 'README.md'), '# design file\n');
  fs.writeFileSync(path.join(designFileRepo, 'design'), 'file-not-dir\n');
  git(designFileRepo, ['add', '-A']);
  git(designFileRepo, ['commit', '-q', '-m', 'init']);
  const designAnswers = path.join(root, 'design-answers.json');
  writeJson(designAnswers, {
    coordinator: 'boss',
    roadmap: { mode: 'enable', designDir: 'design', file: 'roadmap.md', milestonesDir: 'milestones' },
  });
  const designBefore = snapshotTree(designFileRepo);
  const designPlan = runCli('init.mjs', ['--plan', '--answers', designAnswers, '--dir', designFileRepo], { cwd: designFileRepo });
  assert.notEqual(designPlan.status, 0, designPlan.stdout + designPlan.stderr);
  assert.ok(parseJson(designPlan).blockers.some((blocker) => blocker.code === 'INIT_WRITE_TARGET_CONFLICT'
    && blocker.detail.includes('design')), designPlan.stdout);
  const designApply = runCli('init.mjs', ['--yes', '--answers', designAnswers, '--dir', designFileRepo], { cwd: designFileRepo });
  assert.notEqual(designApply.status, 0, designApply.stdout + designApply.stderr);
  assert.match(designApply.stderr, /INIT_WRITE_TARGET_CONFLICT/);
  assert.deepEqual(snapshotTree(designFileRepo), designBefore);

  const fwNoTemplate = path.join(root, 'fw-no-template');
  copyFrameworkFixture(fwNoTemplate);
  fs.rmSync(path.join(fwNoTemplate, 'templates', 'roadmap-template.md'), { force: true });
  const templateRepo = initGitRepo(path.join(root, 'template-missing'));
  fs.writeFileSync(path.join(templateRepo, 'README.md'), '# template\n');
  git(templateRepo, ['add', '-A']);
  git(templateRepo, ['commit', '-q', '-m', 'init']);
  const templateBefore = snapshotTree(templateRepo);
  const templatePlan = spawnSync(process.execPath, [
    path.join(fwNoTemplate, 'scripts', 'init.mjs'), '--plan', '--answers', designAnswers, '--dir', templateRepo,
  ], { cwd: templateRepo, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  assert.notEqual(templatePlan.status, 0, templatePlan.stdout + templatePlan.stderr);
  const templatePlanJson = parseJson(templatePlan);
  assert.ok(templatePlanJson.blockers.some((blocker) => blocker.code === 'INIT_TEMPLATE_MISSING'), templatePlan.stdout);
  const templateApply = spawnSync(process.execPath, [
    path.join(fwNoTemplate, 'scripts', 'init.mjs'), '--yes', '--answers', designAnswers, '--dir', templateRepo,
  ], { cwd: templateRepo, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  assert.notEqual(templateApply.status, 0, templateApply.stdout + templateApply.stderr);
  assert.match(templateApply.stderr, /INIT_TEMPLATE_MISSING/);
  assert.deepEqual(snapshotTree(templateRepo), templateBefore);
});

test('init 安全提交计划：commitCommands argv 保留特殊路径原样，nextActions 不拼接可执行 shell 路径，host/控制字符拒绝', (t) => {
  const root = tempDir(t, 'atw-shell-inject-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# inject\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const designDir = 'x$(echo PWNED)';
  const roadmapFile = 'road "q" `bt`.md';
  const answers = path.join(root, 'special.json');
  writeJson(answers, {
    coordinator: 'boss',
    roadmap: { mode: 'enable', designDir, file: roadmapFile, milestonesDir: 'ms $(touch PWNED2)' },
  });
  const planRes = runCli('init.mjs', ['--plan', '--answers', answers, '--dir', repo], { cwd: repo });
  assert.equal(planRes.status, 0, planRes.stdout + planRes.stderr);
  const plan = parseJson(planRes);
  assert.deepEqual(plan.blockers, []);
  const expectedRoadmap = `${designDir}/${roadmapFile}`;
  assert.ok(plan.commitPaths.includes(expectedRoadmap), JSON.stringify(plan.commitPaths));
  assert.deepEqual(plan.commitCommands[0].argv, ['git', 'add', '--', ...plan.commitPaths]);
  assert.deepEqual(plan.commitCommands[1].argv,
    ['git', 'commit', '-m', 'chore: 接入 agentTeamWork 协作框架', '--', ...plan.commitPaths]);
  assert.ok(plan.commitCommands[0].argv.includes(expectedRoadmap));
  assert.ok(plan.commitCommands[1].argv.includes(expectedRoadmap));
  const nextActionsText = plan.nextActions.join('\n');
  assert.equal(nextActionsText.includes('PWNED'), false, nextActionsText);
  assert.equal(nextActionsText.includes('$('), false, nextActionsText);
  assert.equal(nextActionsText.includes('&&'), false, nextActionsText);
  assert.equal(nextActionsText.includes('git add --'), false, nextActionsText);
  assert.equal(nextActionsText.includes('git commit -m'), false, nextActionsText);

  for (const [name, payload] of [
    ['host-newline.json', { coordinator: 'boss', host: 'HOST\nINJECT' }],
    ['roadmap-newline.json', {
      coordinator: 'boss',
      roadmap: { mode: 'enable', designDir: 'design\nrm', file: 'roadmap.md', milestonesDir: 'milestones' },
    }],
    ['roadmap-control.json', {
      coordinator: 'boss',
      roadmap: { mode: 'enable', designDir: 'design', file: 'road\u0007map.md', milestonesDir: 'milestones' },
    }],
  ]) {
    const bad = path.join(root, name);
    writeJson(bad, payload);
    const result = runCli('init.mjs', ['--plan', '--answers', bad, '--dir', repo], { cwd: repo });
    assert.notEqual(result.status, 0, `${name}: ${result.stdout}`);
    assert.match(result.stderr, /INIT_BAD_ANSWERS/, `${name}: ${result.stderr}`);
    assert.equal(result.stderr.includes('INJECT'), false);
  }
});

test('doctor 根因去重与健康文案：同一孤儿报告只报一个 CHAIN_ABNORMAL、warnings 时 ok=false、collected 统计', (t) => {
  const root = tempDir(t, 'atw-doctor-dedupe-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# dedupe\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const init = runCli('init.mjs', [
    '--yes', '--dir', repo, '--coordinator', 'boss', '--executor', 'neko',
    '--remote-executor', 'tora', '--remote-host', 'OTHER',
  ], { cwd: repo });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const machineId = JSON.parse(fs.readFileSync(path.join(repo, 'teamwork.config.json'), 'utf8')).machines[0].id;
  const orphan = path.join(repo, 'agentTeamWork', machineId, 'report', 'report-orphan-neko@boss.md');
  fs.mkdirSync(path.dirname(orphan), { recursive: true });
  fs.writeFileSync(orphan, '# orphan report\n');

  const bad = runCli('doctor.mjs', ['--dir', repo, '--json'], { cwd: repo });
  assert.equal(bad.status, 2, bad.stdout + bad.stderr);
  const badJson = parseJson(bad);
  const errors = badJson.issues.filter((issue) => issue.severity === 'error');
  assert.equal(errors.length, 1, JSON.stringify(badJson.issues));
  assert.equal(errors[0].code, 'CHAIN_ABNORMAL');
  assert.equal(badJson.worktrees.localMailboxAbnormal, true, '原始采集区数据应保留');
  assert.equal(badJson.chain.scopes[0].chains.some((chain) => chain.status === '异常'), true);
  assert.equal(badJson.summary.ok, false);
  const badText = runCli('doctor.mjs', ['--dir', repo], { cwd: repo });
  assert.match(badText.stdout, /chain: collected/);
  assert.match(badText.stdout, /异常链=1/);
  assert.match(badText.stdout, /worktrees: collected/);

  fs.rmSync(orphan);
  const warn = runCli('doctor.mjs', ['--dir', repo, '--json'], { cwd: repo });
  assert.equal(warn.status, 1, warn.stdout + warn.stderr);
  const warnJson = parseJson(warn);
  assert.equal(warnJson.summary.status, 'warnings');
  assert.equal(warnJson.summary.ok, false, 'warnings 时 summary.ok 必须为 false');

  const roadmapRepo = initGitRepo(path.join(root, 'roadmap-problem'));
  fs.writeFileSync(path.join(roadmapRepo, 'README.md'), '# roadmap problem\n');
  git(roadmapRepo, ['add', '-A']);
  git(roadmapRepo, ['commit', '-q', '-m', 'init']);
  const roadmapInit = runCli('init.mjs', [
    '--yes', '--dir', roadmapRepo, '--coordinator', 'boss',
  ], { cwd: roadmapRepo });
  assert.equal(roadmapInit.status, 0, roadmapInit.stdout + roadmapInit.stderr);
  const rmCfgPath = path.join(roadmapRepo, 'teamwork.config.json');
  const rmCfg = JSON.parse(fs.readFileSync(rmCfgPath, 'utf8'));
  rmCfg.roadmap = { designDir: 'design', file: 'roadmap.md', milestonesDir: 'milestones' };
  writeJson(rmCfgPath, rmCfg);
  fs.mkdirSync(path.join(roadmapRepo, 'design', 'milestones'), { recursive: true });
  fs.writeFileSync(path.join(roadmapRepo, 'design', 'roadmap.md'), '## 大事项：bad-heading-without-backticks\n');
  const rmBad = runCli('doctor.mjs', ['--dir', roadmapRepo, '--json'], { cwd: roadmapRepo });
  assert.equal(rmBad.status, 2, rmBad.stdout + rmBad.stderr);
  const rmBadJson = parseJson(rmBad);
  assert.equal(rmBadJson.roadmap.state, 'ok');
  assert.ok(rmBadJson.roadmap.problems.some((problem) => problem.code === 'ROADMAP_PARSE_INVALID'));
  assert.equal(rmBadJson.summary.ok, false);
  const rmBadText = runCli('doctor.mjs', ['--dir', roadmapRepo], { cwd: roadmapRepo });
  assert.match(rmBadText.stdout, /roadmap: collected/);
  assert.match(rmBadText.stdout, /problems=\d+/);
});

test('doctor 运行文件与旧副本：必需项须普通文件、空/目录版本文件报 RUNTIME_VERSION_INVALID、旧复制残留 warning+清单', (t) => {
  const root = tempDir(t, 'atw-doctor-runtime-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# runtime\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const init = runCli('init.mjs', ['--yes', '--dir', repo, '--coordinator', 'boss'], { cwd: repo });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const installedRoot = path.join(repo, 'scripts', 'agentTeamWork');
  const versionFile = path.join(installedRoot, '.agentTeamWork-version');
  const originalVersion = fs.readFileSync(versionFile, 'utf8');

  fs.writeFileSync(versionFile, '   \n', 'utf8');
  const emptyVersion = runCli('doctor.mjs', ['--dir', repo, '--json'], { cwd: repo });
  assert.equal(emptyVersion.status, 2, emptyVersion.stdout + emptyVersion.stderr);
  const emptyJson = parseJson(emptyVersion);
  assert.equal(emptyJson.runtimeFiles.ok, false);
  assert.equal(emptyJson.runtimeFiles.versionStatus, 'invalid');
  assert.ok(emptyJson.issues.some((issue) => issue.code === 'RUNTIME_VERSION_INVALID'));
  assert.equal(emptyJson.summary.ok, false);

  fs.rmSync(versionFile, { force: true });
  fs.mkdirSync(versionFile);
  const versionDir = runCli('doctor.mjs', ['--dir', repo, '--json'], { cwd: repo });
  assert.equal(versionDir.status, 2, versionDir.stdout + versionDir.stderr);
  const versionDirJson = parseJson(versionDir);
  assert.equal(versionDirJson.runtimeFiles.ok, false);
  assert.equal(versionDirJson.runtimeFiles.versionStatus, 'invalid');
  assert.ok(versionDirJson.issues.some((issue) => issue.code === 'RUNTIME_VERSION_INVALID'));
  fs.rmSync(versionFile, { recursive: true, force: true });
  fs.writeFileSync(versionFile, originalVersion, 'utf8');

  const identityFile = path.join(installedRoot, 'scripts', 'identity.mjs');
  const identityBackup = fs.readFileSync(identityFile);
  fs.rmSync(identityFile);
  fs.mkdirSync(identityFile);
  const nonFile = runCli('doctor.mjs', ['--dir', repo, '--json'], { cwd: repo });
  assert.equal(nonFile.status, 2, nonFile.stdout + nonFile.stderr);
  const nonFileJson = parseJson(nonFile);
  assert.equal(nonFileJson.runtimeFiles.ok, false);
  assert.ok(nonFileJson.runtimeFiles.missing.includes('scripts/identity.mjs'));
  assert.ok(nonFileJson.issues.some((issue) => issue.code === 'RUNTIME_FILES_MISSING'));
  fs.rmSync(identityFile, { recursive: true, force: true });
  fs.writeFileSync(identityFile, identityBackup);

  fs.writeFileSync(path.join(installedRoot, 'README.md'), '# legacy readme\n');
  fs.mkdirSync(path.join(installedRoot, 'scripts', 'test'), { recursive: true });
  fs.writeFileSync(path.join(installedRoot, 'scripts', 'test', 'legacy.test.mjs'), '// legacy\n');
  fs.writeFileSync(path.join(installedRoot, 'assets', 'hero.svg'), '<svg></svg>\n');
  const legacy = runCli('doctor.mjs', ['--dir', repo, '--json'], { cwd: repo });
  const legacyJson = parseJson(legacy);
  assert.equal(legacyJson.runtimeFiles.ok, true);
  assert.ok(legacyJson.runtimeFiles.legacyResidue.includes('README.md'));
  assert.ok(legacyJson.runtimeFiles.legacyResidue.includes('scripts/test'));
  assert.ok(legacyJson.runtimeFiles.legacyResidue.includes('assets/hero.svg'));
  assert.ok(legacyJson.issues.some((issue) => issue.code === 'RUNTIME_LEGACY_COPY_RESIDUE'
    && issue.severity === 'warning'));
  const plan = runCli('init.mjs', [
    '--plan', '--dir', repo, '--coordinator', 'boss',
  ], { cwd: repo });
  assert.equal(plan.status, 0, plan.stdout + plan.stderr);
  const planJson = parseJson(plan);
  assert.ok(planJson.warnings.some((warning) => warning.code === 'INIT_LEGACY_COPY_RESIDUE'));
  assert.ok(planJson.actions.framework.legacyResidue.includes('README.md'));
  assert.equal(fs.existsSync(path.join(installedRoot, 'README.md')), true, '旧残留只告警清单，不自动删除');
});

test('init roadmap 骨架补交与已跟踪脏 roadmap：未提交骨架按 HEAD 跟踪补入 commitPaths，tracked 脏文件阻断', (t) => {
  const root = tempDir(t, 'atw-roadmap-recommit-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# recomit\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const answers = path.join(root, 'answers.json');
  writeJson(answers, {
    coordinator: 'boss',
    roadmap: { mode: 'enable', designDir: 'design', file: 'roadmap.md', milestonesDir: 'milestones' },
    commitAuthorized: false,
    createWorktrees: false,
  });
  const applied = runCli('init.mjs', ['--yes', '--answers', answers, '--dir', repo], { cwd: repo });
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  const appliedJson = parseJson(applied);
  assert.deepEqual(appliedJson.commitCommands, []);
  assert.equal(fs.existsSync(path.join(repo, 'design', 'roadmap.md')), true);
  assert.equal(fs.existsSync(path.join(repo, 'design', 'milestones', '.gitkeep')), true);
  assert.equal(git(repo, ['ls-tree', '-r', '--name-only', 'HEAD', '--', 'design']), '');

  writeJson(answers, {
    coordinator: 'boss',
    roadmap: { mode: 'enable', designDir: 'design', file: 'roadmap.md', milestonesDir: 'milestones' },
    commitAuthorized: true,
    createWorktrees: false,
  });
  const rerun = runCli('init.mjs', ['--plan', '--answers', answers, '--dir', repo], { cwd: repo });
  assert.equal(rerun.status, 0, rerun.stdout + rerun.stderr);
  const rerunJson = parseJson(rerun);
  assert.deepEqual(rerunJson.blockers, []);
  assert.equal(rerunJson.commitPaths.includes('design/roadmap.md'), true, JSON.stringify(rerunJson.commitPaths));
  assert.equal(rerunJson.commitPaths.includes('design/milestones/.gitkeep'), true, JSON.stringify(rerunJson.commitPaths));
  assert.equal(rerunJson.commitCommands.length, 2);
  for (const command of rerunJson.commitCommands) {
    assert.equal(command.cwd, repo);
    git(repo, command.argv.slice(1));
  }
  const committed = git(repo, ['show', '--name-only', '--format=', 'HEAD']);
  assert.ok(committed.split(/\r?\n/).includes('design/roadmap.md'), committed);
  assert.ok(committed.split(/\r?\n/).includes('design/milestones/.gitkeep'), committed);

  // 已跟踪 roadmap 文件被纳入提交时：未提交/已暂存用户编辑阻断，clean 允许
  const moveEnough = path.join(root, 'move-milestones.json');
  writeJson(moveEnough, {
    coordinator: 'boss',
    roadmap: { mode: 'enable', designDir: 'design', file: 'roadmap.md', milestonesDir: 'milestones2' },
    commitAuthorized: true,
  });
  fs.appendFileSync(path.join(repo, 'design', 'roadmap.md'), '\nUSER-ROADMAP-EDIT\n');
  const dirtyPlan = runCli('init.mjs', ['--plan', '--answers', moveEnough, '--dir', repo], { cwd: repo });
  assert.notEqual(dirtyPlan.status, 0, dirtyPlan.stdout + dirtyPlan.stderr);
  assert.ok(parseJson(dirtyPlan).blockers.some((blocker) => blocker.code === 'INIT_ROADMAP_FILE_DIRTY'));
  const dirtyApply = runCli('init.mjs', ['--yes', '--answers', moveEnough, '--dir', repo], { cwd: repo });
  assert.notEqual(dirtyApply.status, 0, dirtyApply.stdout + dirtyApply.stderr);
  assert.match(dirtyApply.stderr, /INIT_ROADMAP_FILE_DIRTY/);
  assert.equal(fs.existsSync(path.join(repo, 'design', 'milestones2')), false);

  git(repo, ['add', 'design/roadmap.md']);
  const stagedPlan = runCli('init.mjs', ['--plan', '--answers', moveEnough, '--dir', repo], { cwd: repo });
  assert.notEqual(stagedPlan.status, 0, stagedPlan.stdout + stagedPlan.stderr);
  assert.ok(parseJson(stagedPlan).blockers.some((blocker) => blocker.code === 'INIT_ROADMAP_FILE_DIRTY'));

  git(repo, ['reset', '-q', 'HEAD', '--', 'design/roadmap.md']);
  git(repo, ['checkout', '--', 'design/roadmap.md']);
  const cleanPlan = runCli('init.mjs', ['--plan', '--answers', moveEnough, '--dir', repo], { cwd: repo });
  assert.equal(cleanPlan.status, 0, cleanPlan.stdout + cleanPlan.stderr);
  const cleanJson = parseJson(cleanPlan);
  assert.deepEqual(cleanJson.blockers, []);
  assert.equal(cleanJson.commitPaths.includes('design/roadmap.md'), true);
  assert.equal(cleanJson.commitPaths.includes('design/milestones2/.gitkeep'), true);
});

test('init 框架复制树预检：内部文件为目录或目录为普通文件均 INIT_WRITE_TARGET_CONFLICT 且零写盘', (t) => {
  const root = tempDir(t, 'atw-fw-subpath-conflict-');
  const answers = path.join(root, 'answers.json');
  writeJson(answers, { coordinator: 'boss', executors: ['neko'] });

  const fileDirRepo = initGitRepo(path.join(root, 'file-dir'));
  fs.writeFileSync(path.join(fileDirRepo, 'README.md'), '# fw subpath\n');
  fs.mkdirSync(path.join(fileDirRepo, 'scripts', 'agentTeamWork', 'scripts', 'init.mjs'), { recursive: true });
  git(fileDirRepo, ['add', 'README.md']);
  git(fileDirRepo, ['commit', '-q', '-m', 'init']);
  const fileDirBefore = snapshotTree(fileDirRepo);
  const fileDirPlan = runCli('init.mjs', ['--plan', '--answers', answers, '--dir', fileDirRepo], { cwd: fileDirRepo });
  assert.notEqual(fileDirPlan.status, 0, fileDirPlan.stdout + fileDirPlan.stderr);
  assert.ok(parseJson(fileDirPlan).blockers.some((blocker) => blocker.code === 'INIT_WRITE_TARGET_CONFLICT'
    && blocker.detail.includes('init.mjs')), fileDirPlan.stdout);
  const fileDirApply = runCli('init.mjs', ['--yes', '--answers', answers, '--dir', fileDirRepo], { cwd: fileDirRepo });
  assert.notEqual(fileDirApply.status, 0, fileDirApply.stdout + fileDirApply.stderr);
  assert.match(fileDirApply.stderr, /INIT_WRITE_TARGET_CONFLICT/);
  assert.deepEqual(snapshotTree(fileDirRepo), fileDirBefore);

  const dirFileRepo = initGitRepo(path.join(root, 'dir-file'));
  fs.writeFileSync(path.join(dirFileRepo, 'README.md'), '# docs file\n');
  fs.mkdirSync(path.join(dirFileRepo, 'scripts', 'agentTeamWork'), { recursive: true });
  fs.writeFileSync(path.join(dirFileRepo, 'scripts', 'agentTeamWork', 'docs'), 'not a directory\n');
  git(dirFileRepo, ['add', 'README.md']);
  git(dirFileRepo, ['commit', '-q', '-m', 'init']);
  const dirFileBefore = snapshotTree(dirFileRepo);
  const dirFilePlan = runCli('init.mjs', ['--plan', '--answers', answers, '--dir', dirFileRepo], { cwd: dirFileRepo });
  assert.notEqual(dirFilePlan.status, 0, dirFilePlan.stdout + dirFilePlan.stderr);
  assert.ok(parseJson(dirFilePlan).blockers.some((blocker) => blocker.code === 'INIT_WRITE_TARGET_CONFLICT'
    && blocker.detail.includes('docs')), dirFilePlan.stdout);
  const dirFileApply = runCli('init.mjs', ['--yes', '--answers', answers, '--dir', dirFileRepo], { cwd: dirFileRepo });
  assert.notEqual(dirFileApply.status, 0, dirFileApply.stdout + dirFileApply.stderr);
  assert.match(dirFileApply.stderr, /INIT_WRITE_TARGET_CONFLICT/);
  assert.deepEqual(snapshotTree(dirFileRepo), dirFileBefore);
});

test('init copy containment：仓内 junction 指向仓根或仓内 vendor 目录也拒绝', (t) => {
  const root = tempDir(t, 'atw-copy-inrepo-');
  const fwRoot = path.join(root, 'framework');
  copyFrameworkFixture(fwRoot);
  const runFw = (args, cwd) => spawnSync(process.execPath, [
    path.join(fwRoot, 'scripts', 'init.mjs'), ...args,
  ], { cwd, encoding: 'utf8', windowsHide: true, timeout: 60_000 });

  const rootTarget = initGitRepo(path.join(root, 'root-target'));
  fs.writeFileSync(path.join(rootTarget, 'README.md'), '# root target\n');
  git(rootTarget, ['add', '-A']);
  git(rootTarget, ['commit', '-q', '-m', 'init']);
  fs.mkdirSync(path.join(rootTarget, 'scripts'), { recursive: true });
  assert.ok(makeDirLink(rootTarget, path.join(rootTarget, 'scripts', 'agentTeamWork')),
    '应支持指向仓根的 junction/symlink');
  const rRoot = runFw(['--yes', '--dir', rootTarget, '--coordinator', 'boss'], rootTarget);
  assert.notEqual(rRoot.status, 0, rRoot.stdout + rRoot.stderr);
  assert.match(rRoot.stderr, /INIT_COPY_CONTAINMENT/);
  assert.equal(fs.readFileSync(path.join(rootTarget, 'README.md'), 'utf8'), '# root target\n');
  assert.equal(fs.existsSync(path.join(rootTarget, 'teamwork.config.json')), false);
  assert.equal(fs.existsSync(path.join(rootTarget, 'AGENTS.md')), false);
  assert.equal(fs.existsSync(path.join(rootTarget, 'agentTeamWork')), false);

  const vendorTarget = initGitRepo(path.join(root, 'vendor-target'));
  fs.writeFileSync(path.join(vendorTarget, 'README.md'), '# vendor target\n');
  fs.mkdirSync(path.join(vendorTarget, 'vendor'), { recursive: true });
  fs.writeFileSync(path.join(vendorTarget, 'vendor', 'sentinel.txt'), 'VENDOR-KEEP\n');
  git(vendorTarget, ['add', '-A']);
  git(vendorTarget, ['commit', '-q', '-m', 'init']);
  fs.mkdirSync(path.join(vendorTarget, 'scripts'), { recursive: true });
  assert.ok(makeDirLink(path.join(vendorTarget, 'vendor'), path.join(vendorTarget, 'scripts', 'agentTeamWork')),
    '应支持指向仓内 vendor 的 junction/symlink');
  const rVendor = runFw(['--yes', '--dir', vendorTarget, '--coordinator', 'boss'], vendorTarget);
  assert.notEqual(rVendor.status, 0, rVendor.stdout + rVendor.stderr);
  assert.match(rVendor.stderr, /INIT_COPY_CONTAINMENT/);
  assert.equal(fs.readFileSync(path.join(vendorTarget, 'vendor', 'sentinel.txt'), 'utf8'), 'VENDOR-KEEP\n');
  assert.equal(fs.existsSync(path.join(vendorTarget, 'teamwork.config.json')), false);
  assert.equal(fs.existsSync(path.join(vendorTarget, 'AGENTS.md')), false);
  assert.equal(fs.existsSync(path.join(vendorTarget, 'agentTeamWork')), false);
});

test('init shared dirty：已跟踪 .gitignore/AGENTS 的 init 生成差异（含已暂存）允许，段外或额外用户改动阻断', (t) => {
  const root = tempDir(t, 'atw-shared-generated-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# tracked shared\n');
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# 用户既有约定\nUSER-BASE\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const init = runCli('init.mjs', [
    '--yes', '--dir', repo, '--coordinator', 'boss', '--executor', 'neko',
  ], { cwd: repo });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const generatedAgents = fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8');
  const generatedGitignore = fs.readFileSync(path.join(repo, '.gitignore'), 'utf8');
  assert.match(generatedAgents, /agentTeamWork:START/);
  assert.match(generatedGitignore, /\.teamwork-identity\.json/);
  const status = git(repo, ['status', '--porcelain', '--', 'AGENTS.md', '.gitignore']);
  assert.notEqual(status, '', '首次 apply 后共享文件应为已修改未提交');

  const answers = path.join(root, 'answers.json');
  writeJson(answers, {
    coordinator: 'boss', executors: ['neko'], commitAuthorized: true, createWorktrees: false,
  });
  const plan = runCli('init.mjs', ['--plan', '--answers', answers, '--dir', repo], { cwd: repo });
  assert.equal(plan.status, 0, plan.stdout + plan.stderr);
  const planJson = parseJson(plan);
  assert.deepEqual(planJson.blockers, []);

  git(repo, ['add', 'AGENTS.md', '.gitignore']);
  const stagedPlan = runCli('init.mjs', ['--plan', '--answers', answers, '--dir', repo], { cwd: repo });
  assert.equal(stagedPlan.status, 0, stagedPlan.stdout + stagedPlan.stderr);
  assert.deepEqual(parseJson(stagedPlan).blockers, []);

  fs.writeFileSync(path.join(repo, 'AGENTS.md'), `${generatedAgents}\nUSER-OUTSIDE\n`);
  const outsidePlan = runCli('init.mjs', ['--plan', '--answers', answers, '--dir', repo], { cwd: repo });
  assert.notEqual(outsidePlan.status, 0, outsidePlan.stdout + outsidePlan.stderr);
  assert.ok(parseJson(outsidePlan).blockers.some((blocker) => blocker.code === 'INIT_SHARED_FILE_DIRTY'
    && blocker.detail.includes('AGENTS.md')), outsidePlan.stdout);
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), generatedAgents);
  git(repo, ['add', 'AGENTS.md']);

  fs.writeFileSync(path.join(repo, '.gitignore'), `${generatedGitignore}user-extra-ignore\n`);
  const extraIgnorePlan = runCli('init.mjs', ['--plan', '--answers', answers, '--dir', repo], { cwd: repo });
  assert.notEqual(extraIgnorePlan.status, 0, extraIgnorePlan.stdout + extraIgnorePlan.stderr);
  assert.ok(parseJson(extraIgnorePlan).blockers.some((blocker) => blocker.code === 'INIT_SHARED_FILE_DIRTY'
    && blocker.detail.includes('.gitignore')), extraIgnorePlan.stdout);
  fs.writeFileSync(path.join(repo, '.gitignore'), generatedGitignore);

  const restoredPlan = runCli('init.mjs', ['--plan', '--answers', answers, '--dir', repo], { cwd: repo });
  assert.equal(restoredPlan.status, 0, restoredPlan.stdout + restoredPlan.stderr);
  assert.deepEqual(parseJson(restoredPlan).blockers, []);
});

test('commitCommands 仅 commitAuthorized=true 输出：false 时 plan/apply 均空且保留 commitPaths', (t) => {
  const root = tempDir(t, 'atw-commit-commands-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# commit cmds\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const answers = path.join(root, 'answers.json');
  writeJson(answers, {
    coordinator: 'boss', executors: ['neko'], commitAuthorized: false, createWorktrees: true,
  });
  const planDenied = runCli('init.mjs', ['--plan', '--answers', answers, '--dir', repo], { cwd: repo });
  assert.equal(planDenied.status, 0, planDenied.stdout + planDenied.stderr);
  const deniedPlan = parseJson(planDenied);
  assert.ok(deniedPlan.commitPaths.length > 0);
  assert.deepEqual(deniedPlan.commitCommands, []);
  assert.equal(deniedPlan.nextActions.some((action) => action.includes('提交落地')), false);

  const applyDenied = runCli('init.mjs', ['--yes', '--answers', answers, '--dir', repo], { cwd: repo });
  assert.equal(applyDenied.status, 0, applyDenied.stdout + applyDenied.stderr);
  const deniedApplied = parseJson(applyDenied);
  assert.ok(deniedApplied.commitPaths.length > 0);
  assert.deepEqual(deniedApplied.commitCommands, []);
  assert.equal(git(repo, ['rev-parse', 'HEAD']) !== '', true);

  writeJson(answers, {
    coordinator: 'boss', executors: ['neko'], commitAuthorized: true, createWorktrees: true,
  });
  const planAllowed = runCli('init.mjs', ['--plan', '--answers', answers, '--dir', repo], { cwd: repo });
  assert.equal(planAllowed.status, 0, planAllowed.stdout + planAllowed.stderr);
  const allowedPlan = parseJson(planAllowed);
  assert.equal(allowedPlan.commitCommands.length, 2);
  assert.deepEqual(allowedPlan.commitCommands[0].argv, ['git', 'add', '--', ...allowedPlan.commitPaths]);
  assert.equal(allowedPlan.commitCommands[1].argv.includes('--'), true);
  assert.equal(allowedPlan.nextActions.some((action) => action.startsWith('提交落地')), true);

  const applyAllowed = runCli('init.mjs', ['--yes', '--answers', answers, '--dir', repo], { cwd: repo });
  assert.equal(applyAllowed.status, 0, applyAllowed.stdout + applyAllowed.stderr);
  const allowedApplied = parseJson(applyAllowed);
  assert.equal(allowedApplied.commitCommands.length, 2);
  assert.deepEqual(allowedApplied.commitCommands[0].argv.slice(0, 3), ['git', 'add', '--']);
  assert.equal(allowedApplied.commitCommands[1].argv.includes('-m'), true);
});

test('init shared dirty：tracked AGENTS 生成段可随配置演进（含已暂存），段外用户新增仍阻断', (t) => {
  const root = tempDir(t, 'atw-agents-segment-evolution-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# agents evolution\n');
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# 团队约定\nUSER-BASE-LINE\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const firstAnswers = path.join(root, 'first.json');
  writeJson(firstAnswers, {
    coordinator: 'boss',
    executors: ['neko'],
    roadmap: { mode: 'disable' },
    commitAuthorized: false,
  });
  const firstApply = runCli('init.mjs', ['--yes', '--answers', firstAnswers, '--dir', repo], { cwd: repo });
  assert.equal(firstApply.status, 0, firstApply.stdout + firstApply.stderr);
  const generatedAgents = fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8');
  assert.match(generatedAgents, /团队约定/);
  assert.match(generatedAgents, /USER-BASE-LINE/);
  assert.match(generatedAgents, /agentTeamWork:START/);
  assert.match(generatedAgents, /当前未启用/);

  const nextAnswers = path.join(root, 'next.json');
  writeJson(nextAnswers, {
    coordinator: 'boss',
    executors: ['neko'],
    roadmap: { mode: 'enable', designDir: 'design', file: 'roadmap.md', milestonesDir: 'milestones' },
    commitAuthorized: true,
  });
  const plan = runCli('init.mjs', ['--plan', '--answers', nextAnswers, '--dir', repo], { cwd: repo });
  assert.equal(plan.status, 0, plan.stdout + plan.stderr);
  const planJson = parseJson(plan);
  assert.deepEqual(planJson.blockers, []);
  assert.equal(planJson.actions.agentsMd.action, 'update');
  assert.equal(planJson.commitCommands.length, 2);

  git(repo, ['add', 'AGENTS.md']);
  const stagedPlan = runCli('init.mjs', ['--plan', '--answers', nextAnswers, '--dir', repo], { cwd: repo });
  assert.equal(stagedPlan.status, 0, stagedPlan.stdout + stagedPlan.stderr);
  assert.deepEqual(parseJson(stagedPlan).blockers, []);

  fs.writeFileSync(path.join(repo, 'AGENTS.md'), `${generatedAgents}\nUSER-OUTSIDE-SEGMENT\n`);
  const outsidePlan = runCli('init.mjs', ['--plan', '--answers', nextAnswers, '--dir', repo], { cwd: repo });
  assert.notEqual(outsidePlan.status, 0, outsidePlan.stdout + outsidePlan.stderr);
  assert.ok(parseJson(outsidePlan).blockers.some((blocker) => blocker.code === 'INIT_SHARED_FILE_DIRTY'
    && blocker.detail.includes('AGENTS.md')), outsidePlan.stdout);
  const outsideApply = runCli('init.mjs', ['--yes', '--answers', nextAnswers, '--dir', repo], { cwd: repo });
  assert.notEqual(outsideApply.status, 0, outsideApply.stdout + outsideApply.stderr);
  assert.match(outsideApply.stderr, /INIT_SHARED_FILE_DIRTY/);
  assert.match(fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8'), /USER-OUTSIDE-SEGMENT/);

  fs.writeFileSync(path.join(repo, 'AGENTS.md'), generatedAgents);
  const restoredPlan = runCli('init.mjs', ['--plan', '--answers', nextAnswers, '--dir', repo], { cwd: repo });
  assert.equal(restoredPlan.status, 0, restoredPlan.stdout + restoredPlan.stderr);
  assert.deepEqual(parseJson(restoredPlan).blockers, []);
});

test('init 路径别名自复制：经 /var↔/private/var、junction/symlink 调用仓内 init 仍跳过自复制且后续工具与 watcher 可用', (t) => {
  const root = tempDir(t, 'atw-alias-selfcopy-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# alias self-copy\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const initAnswers = path.join(root, 'init-answers.json');
  writeJson(initAnswers, {
    coordinator: 'boss',
    executors: ['neko'],
    roadmap: { mode: 'enable', designDir: 'design', file: 'roadmap.md', milestonesDir: 'milestones' },
    commitAuthorized: false,
  });
  const init = runCli('init.mjs', ['--yes', '--answers', initAnswers, '--dir', repo], { cwd: repo });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'framework']);

  const installedRoot = path.join(repo, 'scripts', 'agentTeamWork');
  const aliasFw = path.join(root, 'alias-fw');
  assert.ok(makeDirLink(installedRoot, aliasFw), '应支持框架副本目录的 junction/symlink 别名');
  const trackedFiles = [
    'scripts/init.mjs',
    'scripts/doctor.mjs',
    'scripts/lib/teamwork-config.mjs',
    '.agentTeamWork-version',
  ];
  const beforeContents = Object.fromEntries(trackedFiles.map((rel) => [
    rel, fs.readFileSync(path.join(installedRoot, rel), 'utf8'),
  ]));
  const aliasInitPath = path.join(aliasFw, 'scripts', 'init.mjs');
  const selfCopy = spawnSync(process.execPath, [
    '--preserve-symlinks-main', aliasInitPath,
    '--yes', '--dir', repo, '--coordinator', 'boss',
  ], { cwd: repo, env: baseEnv(), encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  assert.equal(selfCopy.status, 0, selfCopy.stdout + selfCopy.stderr);
  assert.match(selfCopy.stdout, /跳过自复制/);
  const selfCopyJson = parseJson(selfCopy);
  assert.deepEqual(selfCopyJson.scriptsCopied.files, ['（仓内副本运行，跳过自复制）']);
  for (const rel of trackedFiles) {
    assert.equal(fs.readFileSync(path.join(installedRoot, rel), 'utf8'), beforeContents[rel],
      `路径别名自复制不得改写文件内容：${rel}`);
  }

  if (process.platform === 'win32') {
    const ps = spawnSync('powershell', [
      '-NoProfile', '-Command',
      `(New-Object -ComObject Scripting.FileSystemObject).GetFolder(${JSON.stringify(installedRoot)}).ShortPath`,
    ], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    const shortFw = ps.status === 0 ? ps.stdout.trim() : '';
    if (shortFw && path.resolve(shortFw).toLowerCase() !== path.resolve(installedRoot).toLowerCase()) {
      const shortInit = spawnSync(process.execPath, [
        path.join(shortFw, 'scripts', 'init.mjs'),
        '--yes', '--dir', repo, '--coordinator', 'boss',
      ], { cwd: repo, env: baseEnv(), encoding: 'utf8', windowsHide: true, timeout: 60_000 });
      assert.equal(shortInit.status, 0, shortInit.stdout + shortInit.stderr);
      assert.match(shortInit.stdout, /跳过自复制/, `Windows 8.3 短名别名应跳过自复制：${shortInit.stdout}`);
      assert.deepEqual(parseJson(shortInit).scriptsCopied.files, ['（仓内副本运行，跳过自复制）']);
      for (const rel of trackedFiles) {
        assert.equal(fs.readFileSync(path.join(installedRoot, rel), 'utf8'), beforeContents[rel],
          `Windows 8.3 短名调用不得改写文件内容：${rel}`);
      }
    }
  }

  const aliasPlan = spawnSync(process.execPath, [
    '--preserve-symlinks-main', aliasInitPath,
    '--plan', '--dir', repo, '--coordinator', 'boss',
  ], { cwd: repo, env: baseEnv(), encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  assert.equal(aliasPlan.status, 0, aliasPlan.stdout + aliasPlan.stderr);
  const aliasPlanJson = parseJson(aliasPlan);
  assert.equal(aliasPlanJson.actions.framework.mode, 'skip-self');
  assert.deepEqual(aliasPlanJson.actions.framework.entries, []);
  assert.deepEqual(aliasPlanJson.blockers, []);

  const copiedCheck = spawnSync(process.execPath, [
    path.join(aliasFw, 'scripts', 'check-roadmap.mjs'), '--json',
  ], { cwd: repo, env: baseEnv(), encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  const copiedCheckJson = parseJson(copiedCheck);
  assert.equal(copiedCheck.status, 0, copiedCheck.stdout + copiedCheck.stderr);
  assert.equal(copiedCheckJson?.ok, true);
  assert.equal(copiedCheckJson?.designDir, 'design');
  const copiedStatus = spawnSync(process.execPath, [
    path.join(aliasFw, 'scripts', 'roadmap-status.mjs'), '--json',
  ], { cwd: repo, env: baseEnv(), encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  const copiedStatusJson = parseJson(copiedStatus);
  assert.equal(copiedStatus.status, 0, copiedStatus.stdout + copiedStatus.stderr);
  assert.equal(copiedStatusJson?.enabled, true);
  assert.equal(copiedStatusJson?.designDir, 'design');
  assert.deepEqual(copiedStatusJson?.items, []);

  const wt = path.resolve(repo, '..', `${path.basename(repo)}-neko`);
  git(repo, ['worktree', 'add', '--detach', wt, 'HEAD']);
  const ident = spawnSync(process.execPath, [
    path.join(aliasFw, 'scripts', 'identity.mjs'), 'init', '--agent', 'neko',
  ], { cwd: wt, env: baseEnv(), encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  assert.equal(ident.status, 0, ident.stdout + ident.stderr);
  const machineId = JSON.parse(fs.readFileSync(path.join(repo, 'teamwork.config.json'), 'utf8')).machines[0].id;
  const taskFile = path.join(repo, 'agentTeamWork', machineId, 'task', 'task-alias-boss@neko.md');
  fs.writeFileSync(taskFile, '# 别名路径任务\n');
  const watch = spawnSync(process.execPath, [
    path.join(aliasFw, 'scripts', 'mailbox-watch.mjs'), '--interval-ms', '100',
  ], { cwd: wt, env: baseEnv(), encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  assert.equal(watch.status, 0, JSON.stringify({ stdout: watch.stdout, stderr: watch.stderr }));
  assert.match(watch.stdout, /taskname=alias/);
});

test('blocking 单一事实源与 doctor 归档审计分流：默认降噪、--audit 升级、活跃异常仍判红阻断', async (t) => {
  const root = tempDir(t, 'atw-blocking-audit-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# blocking\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const init = runCli('init.mjs', ['--yes', '--dir', repo, '--coordinator', 'boss', '--executor', 'neko'], { cwd: repo });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const config = JSON.parse(fs.readFileSync(path.join(repo, 'teamwork.config.json'), 'utf8'));
  const scopeDir = config.machines
    ? path.join(repo, config.mailboxDir, config.machines[0].id)
    : path.join(repo, config.mailboxDir);

  const baselineDoctor = runCli('doctor.mjs', ['--dir', repo, '--json'], { cwd: repo });
  const baseline = parseJson(baselineDoctor);
  assert.equal(baseline.summary.warnings > 0, true, '基线含未启动 watcher 等行动 warning');

  fs.mkdirSync(path.join(scopeDir, 'task', 'archive'), { recursive: true });
  fs.mkdirSync(path.join(scopeDir, 'report', 'archive'), { recursive: true });
  fs.writeFileSync(path.join(scopeDir, 'task', 'archive', 'task-archR1-boss@neko.md'), '# archived R1\n');
  fs.writeFileSync(path.join(scopeDir, 'task', 'archive', 'task-archR1-boss@puma.md'), '# dup R1\n');
  fs.writeFileSync(path.join(scopeDir, 'report', 'archive', 'report-arch-orphan-neko@boss.md'), '# orphan\n');
  fs.writeFileSync(path.join(scopeDir, 'report', 'archive', 'bad-archive-name.md'), '# unparsed\n');

  const chainResult = parseJson(runCli('chain-status.mjs', ['--json'], { cwd: repo }));
  const scope = chainResult.scopes[0];
  assert.equal(scope.blockingCount, 0);
  assert.equal(scope.hasBlockingAbnormal, false);
  assert.ok(scope.chains.every((chain) => chain.blocking === false));
  assert.ok(scope.archiveWarnings.length > 0);
  assert.equal(parseJson(runCli('worktree-sync.mjs', ['status'], { cwd: repo })).localMailbox.abnormal, false);

  const filtered = parseJson(runCli('chain-status.mjs', ['--json', '--chain', 'arch'], { cwd: repo }));
  assert.equal(filtered.scopes[0].blockingCount, 0);

  const defaultDoctorResult = runCli('doctor.mjs', ['--dir', repo, '--json'], { cwd: repo });
  const defaultDoctor = parseJson(defaultDoctorResult);
  assert.equal(defaultDoctorResult.status, baselineDoctor.status,
    '纯归档审计不得改变 doctor 默认退出码');
  assert.equal(defaultDoctor.summary.warnings, baseline.summary.warnings);
  assert.ok(defaultDoctor.summary.auditNotesCount >= 3);
  assert.equal(defaultDoctor.auditNotes.length, defaultDoctor.summary.auditNotesCount);
  assert.ok(defaultDoctor.auditNotes.every((item) => item.severity === 'info'));
  assert.ok(defaultDoctor.actionIssues.every((item) => item.severity !== 'info'));
  assert.equal(defaultDoctor.actionIssues.some((item) => String(item.code).startsWith('CHAIN_ARCHIVE_')), false);
  assert.ok(defaultDoctor.issues.some((item) => item.severity === 'info' && String(item.code).startsWith('CHAIN_ARCHIVE_')));
  const doctorText = runCli('doctor.mjs', ['--dir', repo], { cwd: repo });
  assert.match(doctorText.stdout, /auditNotes: \d+ 条（仅审计，不计入默认退出码/);

  const auditDoctorResult = runCli('doctor.mjs', ['--dir', repo, '--json', '--audit'], { cwd: repo });
  const auditDoctor = parseJson(auditDoctorResult);
  assert.equal(auditDoctor.summary.warnings, baseline.summary.warnings + defaultDoctor.summary.auditNotesCount);
  assert.equal(auditDoctor.summary.auditNotesCount, 0);
  assert.deepEqual(auditDoctor.auditNotes, []);
  assert.ok(auditDoctor.actionIssues.some((item) => item.severity === 'warning' && item.code === 'CHAIN_ARCHIVE_INCONSISTENT'));

  fs.writeFileSync(path.join(scopeDir, 'report', 'report-live-orphan-neko@boss.md'), '# active orphan\n');
  const activeChainJson = parseJson(runCli('chain-status.mjs', ['--json'], { cwd: repo }));
  assert.ok(activeChainJson.scopes[0].blockingCount >= 1);
  assert.equal(activeChainJson.scopes[0].hasBlockingAbnormal, true);
  assert.ok(activeChainJson.scopes[0].chains.some((chain) => chain.blocking === true));
  const activeSyncStatus = parseJson(runCli('worktree-sync.mjs', ['status'], { cwd: repo }));
  assert.equal(activeSyncStatus.localMailbox.abnormal, true);
  const activeDoctor = parseJson(runCli('doctor.mjs', ['--dir', repo, '--json'], { cwd: repo }));
  assert.equal(activeDoctor.summary.exitCode, 2);
  assert.ok(activeDoctor.actionIssues.some((item) => item.code === 'CHAIN_ABNORMAL'));
  assert.ok(activeDoctor.auditNotes.some((item) => String(item.code).startsWith('CHAIN_ARCHIVE_')));
});

test('gate-lock run --wait / --max-hold-seconds 杀整棵进程树、script_sha 与有界审计历史', async (t) => {
  const root = tempDir(t, 'atw-gate-cli-features-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# gate\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const lockPath = path.join(repo, 'scripts', '.run', 'custom-gate.lock');
  const env = { TEAMWORK_GATE_LOCK_PATH: lockPath };
  const gateModule = await import('../gate-lock.mjs');

  const holder = await gateModule.acquireGateLock('holder', { lockPath });
  let marker = path.join(root, 'should-not-exist.txt');
  let waited;
  try {
    const defaultBusy = runCli('gate-lock.mjs', [
      'run', '--', process.execPath, '-e', 'process.exit(99)',
    ], { cwd: repo, env });
    assert.equal(defaultBusy.status, 1);
    assert.match(defaultBusy.stderr, /GATE_LOCK_BUSY/, '未传 --wait 时必须保持原有 GATE_LOCK_BUSY');
    assert.doesNotMatch(defaultBusy.stderr, /GATE_LOCK_WAIT_TIMEOUT/);

    waited = runCli('gate-lock.mjs', [
      'run', '--wait', '0.4', '--', process.execPath, '-e',
      `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`,
    ], { cwd: repo, env });
    assert.equal(waited.status, 1, waited.stdout + waited.stderr);
    assert.match(waited.stderr, /GATE_LOCK_WAIT_TIMEOUT/);
    assert.equal(fs.existsSync(marker), false, '等待超时绝不执行子命令');
  } finally {
    await gateModule.releaseGateLock(holder);
  }

  const passThrough = runCli('gate-lock.mjs', [
    'run', '--wait=2', '--max-hold-seconds=5', '--', process.execPath, '-e', 'process.exit(7)',
  ], { cwd: repo, env });
  assert.equal(passThrough.status, 7, passThrough.stderr);

  const pidFile = path.join(root, 'grandchild.pid');
  const grandCode = "process.on('SIGTERM',()=>{});setTimeout(()=>{},30000);";
  const childCode = [
    "const fs=require('fs'),{spawn}=require('child_process');",
    `const g=spawn(process.execPath,['-e',${JSON.stringify(grandCode)}],{stdio:'ignore'});`,
    `fs.writeFileSync(${JSON.stringify(pidFile)},String(g.pid));`,
    'process.on(\'SIGTERM\',()=>process.exit(0));setTimeout(()=>{},30000);',
  ].join('');
  const holdStart = Date.now();
  const held = runCli('gate-lock.mjs', [
    'run', '--max-hold-seconds', '0.6', '--', process.execPath, '-e', childCode,
  ], { cwd: repo, env });
  assert.ok(Date.now() - holdStart < 8000, '直接子进程退出后应立即补杀残留进程组而非等满兜底超时');
  assert.equal(held.status, 1, held.stdout + held.stderr);
  assert.match(held.stderr, /GATE_LOCK_HOLD_TIMEOUT/);

  const grandPid = Number(fs.readFileSync(pidFile, 'utf8'));
  t.after(() => { try { process.kill(grandPid, 'SIGKILL'); } catch { /* 已退出 */ } });
  let grandAlive = true;
  for (let attempt = 0; attempt < 15; attempt += 1) {
    try { process.kill(grandPid, 0); } catch { grandAlive = false; break; }
    await new Promise((resolve) => { setTimeout(resolve, 200); });
  }
  assert.equal(grandAlive, false, '持锁超时后孙进程必须一并终止');

  const status = parseJson(runCli('gate-lock.mjs', ['status'], { cwd: repo, env }));
  assert.equal(status.record, null, '超时收尾后必须释放根锁');
  assert.match(status.scriptSha, /^[a-f0-9]{12}$/);

  // 拒绝校验在 reenter 历史写入之前：库级重入回调失败不得留下 reenter 历史
  const rootForValidate = await gateModule.acquireGateLock('root-for-validate', { lockPath });
  try {
    const historyBeforeRejected = fs.readFileSync(path.join(path.dirname(lockPath), 'custom-gate.history.jsonl'), 'utf8')
      .split('\n').filter(Boolean).length;
    await assert.rejects(
      () => gateModule.acquireGateLock('inner', {
        lockPath,
        env: { [gateModule.LOCK_TOKEN_ENV]: rootForValidate.token },
        validateReentrant: () => {
          const err = new Error('reject before reenter log');
          err.code = 'GATE_LOCK_REENTRANT_HOLD_LIMIT';
          throw err;
        },
      }),
      /reject before reenter log/,
    );
    const historyAfterRejected = fs.readFileSync(path.join(path.dirname(lockPath), 'custom-gate.history.jsonl'), 'utf8')
      .split('\n').filter(Boolean).length;
    assert.equal(historyAfterRejected, historyBeforeRejected, '被 validateReentrant 拒绝时不得追加 reenter 历史');
  } finally {
    await gateModule.releaseGateLock(rootForValidate);
  }

  const hist = parseJson(runCli('gate-lock.mjs', ['history', '--limit', '50'], { cwd: repo, env }));
  const names = hist.events.map((event) => event.event);
  for (const expected of ['acquire', 'wait_timeout', 'hold_timeout', 'release']) {
    assert.ok(names.includes(expected), `history 缺少 ${expected}：${JSON.stringify(names)}`);
  }
  assert.ok(hist.events.every((event) => typeof event.script_sha === 'string'));
  assert.equal(hist.events.filter((event) => event.event === 'wait_timeout').length, 1,
    '默认 --wait=0 的 BUSY 不得记 wait_timeout 事件');
  const historyRaw = fs.readFileSync(hist.path, 'utf8');
  assert.equal(historyRaw.includes(holder.token), false, '历史审计绝不记录 token');

  const badLimit = runCli('gate-lock.mjs', ['history', '--limit', '0'], { cwd: repo, env });
  assert.equal(badLimit.status, 1);
  assert.match(badLimit.stderr, /GATE_LOCK_BAD_ARGS/);
  const badWait = runCli('gate-lock.mjs', ['run', '--wait', '-1', '--', process.execPath, '-e', ''], { cwd: repo, env });
  assert.equal(badWait.status, 1);
  assert.match(badWait.stderr, /GATE_LOCK_BAD_ARGS/);

  assert.throws(
    () => gateModule.assertHoldLimitAllowed({ reentrant: true, maxHoldMs: 1000, platform: 'linux' }),
    (error) => error.code === 'GATE_LOCK_REENTRANT_HOLD_LIMIT',
  );
  assert.throws(
    () => gateModule.assertHoldLimitAllowed({ reentrant: true, maxHoldMs: 1000, platform: 'darwin' }),
    (error) => error.code === 'GATE_LOCK_REENTRANT_HOLD_LIMIT',
  );
  gateModule.assertHoldLimitAllowed({ reentrant: true, maxHoldMs: 1000, platform: 'win32' });
  gateModule.assertHoldLimitAllowed({ reentrant: false, maxHoldMs: 1000, platform: 'linux' });

  for (const args of [
    ['run', '--wait', '0x10', '--', process.execPath, '-e', ''],
    ['run', '--wait', '1', '--wait', '2', '--', process.execPath, '-e', ''],
    ['run', '--max-hold-seconds', '0.0004', '--', process.execPath, '-e', ''],
    ['history', '--limit', '5.0'],
    ['history', '--limit', '0x10'],
    ['history', '--limit', '2', '--limit=3'],
  ]) {
    const bad = runCli('gate-lock.mjs', args, { cwd: repo, env });
    assert.equal(bad.status, 1, `${args.join(' ')} 应拒绝：${bad.stdout}`);
    assert.match(bad.stderr, /GATE_LOCK_BAD_ARGS/, args.join(' '));
  }
});

test('治理 profile 与 extraGovernanceRules：独立受管段、幂等、段外保留、预算/非法字符阻断零写盘', (t) => {
  const root = tempDir(t, 'atw-governance-profile-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# governance\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const initBase = runCli('init.mjs', [
    '--yes', '--dir', repo, '--coordinator', 'boss', '--executor', 'neko',
  ], { cwd: repo });
  assert.equal(initBase.status, 0, initBase.stdout + initBase.stderr);
  const configPath = path.join(repo, 'teamwork.config.json');
  const agentsPath = path.join(repo, 'AGENTS.md');
  const coreSlice = (text) => text.slice(
    text.indexOf('<!-- agentTeamWork:START -->'),
    text.indexOf('<!-- agentTeamWork:END -->') + '<!-- agentTeamWork:END -->'.length,
  );
  const coreBefore = coreSlice(fs.readFileSync(agentsPath, 'utf8'));

  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  config.governanceProfile = 'review-strict';
  config.extraGovernanceRules = ['自定义规则甲'];
  writeJson(configPath, config);

  const inspect = parseJson(runCli('init.mjs', ['--inspect', '--dir', repo], { cwd: repo }));
  assert.equal(inspect.agentsBlockBudget.governance.ok, true);
  assert.equal(inspect.agentsBlockBudget.governance.rules, 1);

  const applyStrict = runCli('init.mjs', [
    '--yes', '--coordinator', 'boss', '--executor', 'neko',
  ], { cwd: repo });
  assert.equal(applyStrict.status, 0, applyStrict.stdout + applyStrict.stderr);
  let agents = fs.readFileSync(agentsPath, 'utf8');
  assert.equal(agents.split('<!-- agentTeamWork:governance:START -->').length - 1, 1);
  assert.ok(agents.includes('自定义规则甲'));
  assert.ok(agents.includes('发布前事实核查') && agents.includes('测试分级'));
  assert.equal(coreSlice(agents), coreBefore, '治理扩展不得改变核心受管段');
  const rerun = runCli('init.mjs', [
    '--yes', '--coordinator', 'boss', '--executor', 'neko',
  ], { cwd: repo });
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.equal(fs.readFileSync(agentsPath, 'utf8'), agents, '重跑幂等');

  fs.writeFileSync(agentsPath, `${agents}\n## 手写段外规则\n- 永不丢失\n`);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init governance']);
  config.extraGovernanceRules = ['自定义规则乙'];
  writeJson(configPath, config);
  assert.equal(runCli('init.mjs', ['--yes', '--coordinator', 'boss', '--executor', 'neko'], { cwd: repo }).status, 0);
  agents = fs.readFileSync(agentsPath, 'utf8');
  assert.ok(agents.includes('自定义规则乙') && !agents.includes('自定义规则甲'));
  assert.ok(agents.includes('## 手写段外规则'));

  const answersPath = path.join(root, 'answers.json');
  writeJson(answersPath, {
    coordinator: 'boss', governanceProfile: 'review-strict', extraGovernanceRules: ['超'.repeat(201)],
  });
  const overflowPlan = runCli('init.mjs', ['--plan', '--answers', answersPath], { cwd: repo });
  assert.equal(overflowPlan.status, 1);
  assert.ok(parseJson(overflowPlan).blockers.some((item) => item.code === 'INIT_GOVERNANCE_BUDGET_EXCEEDED'));
  const beforeConfig = fs.readFileSync(configPath, 'utf8');
  const overflowApply = runCli('init.mjs', ['--yes', '--answers', answersPath], { cwd: repo });
  assert.equal(overflowApply.status, 1);
  assert.match(overflowApply.stderr, /INIT_GOVERNANCE_BUDGET_EXCEEDED/);
  assert.equal(fs.readFileSync(configPath, 'utf8'), beforeConfig, '预算阻断不得写 config');
  assert.equal(fs.readFileSync(agentsPath, 'utf8'), agents, '预算阻断不得写 AGENTS');

  writeJson(answersPath, { coordinator: 'boss', extraGovernanceRules: ['bad --> marker'] });
  const badRulePlan = runCli('init.mjs', ['--plan', '--answers', answersPath], { cwd: repo });
  assert.equal(badRulePlan.status, 1);
  assert.ok(parseJson(badRulePlan).blockers.some((item) => item.code === 'INIT_CONFIG_INVALID'));

  writeJson(answersPath, { coordinator: 'boss', governanceProfile: 'default', extraGovernanceRules: [] });
  const cleared = runCli('init.mjs', ['--yes', '--answers', answersPath], { cwd: repo });
  assert.equal(cleared.status, 0, cleared.stdout + cleared.stderr);
  agents = fs.readFileSync(agentsPath, 'utf8');
  assert.equal(agents.includes('agentTeamWork:governance'), false);
  assert.ok(agents.includes('## 手写段外规则') && agents.includes('- 永不丢失'));
  const clearedConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(clearedConfig.governanceProfile, 'default');
  assert.deepEqual(clearedConfig.extraGovernanceRules, []);

  assert.throws(() => validateTeamworkConfig({
    agents: [{ id: 'boss', role: 'coordinator' }], governanceProfile: 'unknown',
  }), /governanceProfile/);
});

test('AGENTS 标记损坏 fail-closed 零写盘、CRLF/未跟踪幂等、预算 unavailable 与配置控制字符', (t) => {
  const root = tempDir(t, 'atw-agents-markers-safe-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# markers\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const initBase = runCli('init.mjs', [
    '--yes', '--dir', repo, '--coordinator', 'boss', '--executor', 'neko',
  ], { cwd: repo });
  assert.equal(initBase.status, 0, initBase.stdout + initBase.stderr);

  const answersPath = path.join(root, 'answers.json');
  writeJson(answersPath, {
    coordinator: 'boss', governanceProfile: 'review-strict', extraGovernanceRules: ['规则甲'],
  });
  const first = runCli('init.mjs', ['--yes', '--answers', answersPath], { cwd: repo });
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.ok(fs.existsSync(path.join(repo, 'AGENTS.md')));

  // 未跟踪 AGENTS（未 git add）只改受管治理规则，不得被 INIT_SHARED_FILE_DIRTY 误伤
  writeJson(answersPath, {
    coordinator: 'boss', governanceProfile: 'review-strict', extraGovernanceRules: ['规则乙'],
  });
  const untrackedSecond = runCli('init.mjs', ['--yes', '--answers', answersPath], { cwd: repo });
  assert.equal(untrackedSecond.status, 0, untrackedSecond.stdout + untrackedSecond.stderr);
  assert.ok(fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8').includes('规则乙'));

  const agentsPath = path.join(repo, 'AGENTS.md');
  const cleanCrlf = fs.readFileSync(agentsPath, 'utf8').replace(/\r?\n/g, '\r\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'base with governance']);

  // 段外手写 4 连换行原样保留；CRLF 插入后清除精确还原原 CRLF 文本
  const baseCore = cleanCrlf.slice(
    cleanCrlf.indexOf('<!-- agentTeamWork:START -->'),
    cleanCrlf.indexOf('<!-- agentTeamWork:END -->') + '<!-- agentTeamWork:END -->'.length,
  );
  const baseWithSpacing = `# 仓库工作约定\r\n\r\n${baseCore}\r\n\r\n## 手写\r\nA\r\n\r\n\r\n\r\nB\r\n`;
  const govText = [
    '<!-- agentTeamWork:governance:START -->', '## 项目治理扩展', '- 自定义', '<!-- agentTeamWork:governance:END -->',
  ].join('\n');
  const inserted = renderFullAgentsMd(baseWithSpacing, baseCore, govText);
  assert.equal(checkAgentsMarkers(inserted).ok, true);
  assert.ok(!/(?<!\r)\n/.test(inserted), 'CRLF 文档插入治理段后不得混入裸 LF');
  assert.ok(inserted.includes('A\r\n\r\n\r\n\r\nB'), '段外连续空行不得被折叠');
  assert.equal(renderFullAgentsMd(inserted, baseCore, ''), baseWithSpacing, '清除治理段应为插入的精确逆运算');
  const lfSection = renderFullAgentsMd(baseWithSpacing, 'L1\nL2', '');
  assert.ok(lfSection.includes('L1\r\nL2') && !/(?<!\r)\n/.test(lfSection), 'LF section 写入 CRLF 文档也应转为 CRLF');

  const tight = '# h\n<!-- agentTeamWork:START -->\nCORE\n<!-- agentTeamWork:END -->手写\n';
  const tightCore = tight.slice(
    tight.indexOf('<!-- agentTeamWork:START -->'),
    tight.indexOf('<!-- agentTeamWork:END -->') + '<!-- agentTeamWork:END -->'.length,
  );
  const tightInserted = renderFullAgentsMd(tight, tightCore, govText);
  assert.equal(renderFullAgentsMd(tightInserted, tightCore, ''), tight, 'END 后无换行紧接手写文字也必须精确还原');
  assert.equal(checkAgentsMarkers(govText).ok, false, '只有治理段没有核心段标记必须判为非法');

  const coreBlock = cleanCrlf.slice(
    cleanCrlf.indexOf('<!-- agentTeamWork:START -->'),
    cleanCrlf.indexOf('<!-- agentTeamWork:END -->') + '<!-- agentTeamWork:END -->'.length,
  );
  const orphanCore = `${cleanCrlf}\r\n<!-- agentTeamWork:START -->`;
  const duplicateCore = cleanCrlf.replace('<!-- agentTeamWork:START -->', `${coreBlock}\r\n<!-- agentTeamWork:START -->`);
  const orphanGovStart = `${cleanCrlf}\r\n<!-- agentTeamWork:governance:START -->`;
  const orphanGovEnd = `${cleanCrlf}\r\n<!-- agentTeamWork:governance:END -->`;
  const reversedGov = cleanCrlf
    .replace('<!-- agentTeamWork:START -->', '<!-- agentTeamWork:governance:END -->\r\n<!-- agentTeamWork:START -->')
    + '\r\n<!-- agentTeamWork:governance:START -->';
  for (const bad of [orphanCore, duplicateCore, orphanGovStart, orphanGovEnd, reversedGov]) {
    assert.equal(checkAgentsMarkers(bad).ok, false);
  }

  for (const badContent of [orphanGovStart, orphanGovEnd, govText]) {
    fs.writeFileSync(agentsPath, badContent);
    const plan = runCli('init.mjs', ['--plan', '--answers', answersPath], { cwd: repo });
    assert.equal(plan.status, 1);
    assert.ok(parseJson(plan).blockers.some((item) => item.code === 'INIT_AGENTS_MARKERS_CORRUPT'));
    const yes = runCli('init.mjs', ['--yes', '--answers', answersPath], { cwd: repo });
    assert.equal(yes.status, 1);
    assert.equal(fs.readFileSync(agentsPath, 'utf8'), badContent, '标记损坏阻断时不得改写 AGENTS.md');
  }

  // CRLF 文件：启用 → 重跑 → 清除 → 重跑幂等且不误报自身脏
  const cleanTracked = `${git(repo, ['show', 'HEAD:AGENTS.md'])}\n`.replace(/\r?\n/g, '\r\n');
  fs.writeFileSync(agentsPath, cleanTracked);
  assert.equal(runCli('init.mjs', ['--yes', '--answers', answersPath], { cwd: repo }).status, 0);
  writeJson(answersPath, {
    coordinator: 'boss', governanceProfile: 'review-strict', extraGovernanceRules: ['  规则丙  '],
  });
  assert.equal(runCli('init.mjs', ['--yes', '--answers', answersPath], { cwd: repo }).status, 0);
  const configNow = JSON.parse(fs.readFileSync(path.join(repo, 'teamwork.config.json'), 'utf8'));
  assert.deepEqual(configNow.extraGovernanceRules, ['规则丙'], 'answers 写入配置前必须 trim');
  const once = fs.readFileSync(agentsPath, 'utf8');
  assert.equal(runCli('init.mjs', ['--yes', '--answers', answersPath], { cwd: repo }).status, 0);
  assert.equal(fs.readFileSync(agentsPath, 'utf8'), once, 'CRLF 治理段重跑内容不变');

  writeJson(answersPath, { coordinator: 'boss', governanceProfile: 'default', extraGovernanceRules: [] });
  const clear1 = runCli('init.mjs', ['--yes', '--answers', answersPath], { cwd: repo });
  assert.equal(clear1.status, 0, clear1.stdout + clear1.stderr);
  const afterClear = fs.readFileSync(agentsPath, 'utf8');
  assert.equal(afterClear.includes('agentTeamWork:governance'), false);
  const clear2 = runCli('init.mjs', ['--yes', '--answers', answersPath], { cwd: repo });
  assert.equal(clear2.status, 0, `CRLF 清除后再次 init 不得报脏：${clear2.stderr}`);
  assert.equal(fs.readFileSync(agentsPath, 'utf8'), afterClear);

  // HEAD 与索引（:AGENTS.md）标记损坏、工作区有效时同样 plan 阻断、--yes 零写盘
  fs.writeFileSync(agentsPath, orphanGovStart);
  git(repo, ['add', 'AGENTS.md']);
  git(repo, ['commit', '-q', '-m', 'corrupt head markers']);
  fs.writeFileSync(agentsPath, afterClear);
  const badHeadPlan = runCli('init.mjs', ['--plan', '--coordinator', 'boss'], { cwd: repo });
  assert.equal(badHeadPlan.status, 1);
  assert.ok(parseJson(badHeadPlan).blockers.some((item) => item.code === 'INIT_AGENTS_MARKERS_CORRUPT'));
  assert.equal(runCli('init.mjs', ['--yes', '--coordinator', 'boss'], { cwd: repo }).status, 1);
  assert.equal(fs.readFileSync(agentsPath, 'utf8'), afterClear);

  fs.writeFileSync(agentsPath, afterClear);
  git(repo, ['add', 'AGENTS.md']);
  git(repo, ['commit', '-q', '-m', 'restore good head']);
  fs.writeFileSync(agentsPath, orphanGovEnd);
  git(repo, ['add', 'AGENTS.md']);
  fs.writeFileSync(agentsPath, afterClear);
  const badIndexPlan = runCli('init.mjs', ['--plan', '--coordinator', 'boss'], { cwd: repo });
  assert.equal(badIndexPlan.status, 1);
  assert.ok(parseJson(badIndexPlan).blockers.some((item) => item.code === 'INIT_AGENTS_MARKERS_CORRUPT'));
  assert.equal(runCli('init.mjs', ['--yes', '--coordinator', 'boss'], { cwd: repo }).status, 1);
  assert.equal(fs.readFileSync(agentsPath, 'utf8'), afterClear);
  git(repo, ['add', 'AGENTS.md']);

  // 控制字符扩展面与损坏配置预算不可用语义
  for (const bad of ['a\u2028b', 'a\u2029b', 'a\u0085b']) {
    assert.throws(() => validateTeamworkConfig({
      agents: [{ id: 'boss', role: 'coordinator' }], extraGovernanceRules: [bad],
    }), /extraGovernanceRules/);
  }
  const configPath = path.join(repo, 'teamwork.config.json');
  fs.writeFileSync(configPath, '{broken');
  const corruptInspect = parseJson(runCli('init.mjs', ['--inspect'], { cwd: repo }));
  assert.equal(corruptInspect.agentsBlockBudget.available, false);
  assert.equal(corruptInspect.agentsBlockBudget.bytes, null);
  assert.equal(corruptInspect.agentsBlockBudget.coreOk, null);
  assert.equal(corruptInspect.agentsBlockBudget.governance.available, false);
  assert.equal(corruptInspect.agentsBlockBudget.governance.ok, null);

  const blockedPlan = runCli('init.mjs', ['--plan', '--coordinator', 'boss', '--host', 'other-host'], { cwd: repo });
  assert.ok(parseJson(blockedPlan).agentsBlockBudget !== null, '早期 blocked plan 也必须给出 agentsBlockBudget 对象');
});

test('mailbox-task：官方 cancel/archive dry-run 默认、精确 --stage 入暂存、链状态闭环与入仓分发', (t) => {
  const root = tempDir(t, 'atw-mailbox-task-e2e-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# mailbox task\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const init = runCli('init.mjs', ['--yes', '--dir', repo, '--coordinator', 'boss', '--executor', 'neko'], { cwd: repo });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'framework']);
  const cfg = JSON.parse(fs.readFileSync(path.join(repo, 'teamwork.config.json'), 'utf8'));
  const scopeRel = cfg.machines
    ? `${cfg.mailboxDir}/${cfg.machines[0].id}`
    : cfg.mailboxDir;
  const scopeDir = path.join(repo, scopeRel);
  const taskCli = path.join(repo, 'scripts', 'agentTeamWork', 'scripts', 'mailbox-task.mjs');
  assert.equal(fs.existsSync(taskCli), true, 'init 入仓框架副本必须包含 mailbox-task.mjs');
  const runTask = (args) => spawnSync(process.execPath, [taskCli, ...args], {
    cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 120_000,
  });
  const parseOk = (r) => {
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const chainInfo = (base) => {
    const result = runCli('chain-status.mjs', ['--json'], { cwd: repo });
    const found = parseJson(result).scopes[0].chains.find((chain) => chain.base === base);
    return found;
  };
  const porcelain = () => git(repo, ['status', '--porcelain', '--', scopeRel]);
  const onlyStaged = () => {
    const lines = porcelain().split(/\r?\n/).filter(Boolean);
    assert.ok(lines.every((line) => line.length > 3 && line[1] === ' '), `只允许已暂存变更：${lines.join('；')}`);
  };

  const origRel = `${scopeRel}/task/task-demo-boss@neko.md`;
  const archiveOrigRel = `${scopeRel}/task/archive/task-demo-boss@neko.md`;
  fs.mkdirSync(path.dirname(path.join(repo, origRel)), { recursive: true });
  fs.writeFileSync(path.join(repo, origRel), [
    '# Demo 撤回与归档验证', '', '- 任务版本：`R0v0`', '- 替代版本：无', '- 修订原因：首次派发', '- 执行影响：首次实施', '- 取消原因：无',
    '- 优先级：normal', '- 执行者：neko', `- 基线：\`${git(repo, ['rev-parse', 'HEAD'])}\``,
    '- 路线图事项：`item-1`', '- 大事项：`init-1`', '- 里程碑：`ms-1`',
  ].join('\n') + '\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'task']);

  const dry = parseOk(runTask(['cancel', '--task', 'demo', '--to', 'neko', '--reason', '生产窗口避让']));
  assert.equal(dry.status, 'planned');
  assert.equal(dry.dryRun, true);
  assert.equal(fs.existsSync(path.join(repo, scopeRel, 'task', 'task-demo-cancel-boss@neko.md')), false);
  assert.equal(porcelain(), '', 'dry-run 绝不改动工作区与索引');
  assert.match(dry.createdContent[0].content, /- 取消原因：生产窗口避让/);
  assert.ok(dry.gitAddCommand.argv.includes(archiveOrigRel) && !dry.gitAddCommand.argv.includes('-u'),
    '建议 git add 必须含归档新路径且不用 -u');

  const stageOnly = runTask(['cancel', '--task', 'demo', '--to', 'neko', '--reason', '避让', '--stage']);
  assert.equal(stageOnly.status, 1);
  assert.match(stageOnly.stderr, /TASK_BAD_ARGS/);

  const cancelApplied = parseOk(runTask(['cancel', '--task', 'demo', '--to', 'neko', '--reason', '生产窗口避让', '--apply', '--stage']));
  assert.equal(cancelApplied.status, 'applied-staged');
  onlyStaged();
  assert.equal(git(repo, ['ls-files', '--', archiveOrigRel]), archiveOrigRel, '归档新路径已进入 git 索引');
  assert.equal(git(repo, ['ls-files', '--', origRel]), '', '旧活跃路径删除已进索引');
  const afterCancelChain = chainInfo('demo');
  assert.equal(afterCancelChain.status, '取消待确认');
  assert.equal(afterCancelChain.blocking, false);

  fs.writeFileSync(path.join(scopeDir, 'report', 'report-demo-cancel-neko@boss.md'), '# 取消回执\n- 报告类型：取消回执\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'cancel receipt']);

  const archiveDry = parseOk(runTask(['archive', '--task', 'demo']));
  assert.equal(archiveDry.dryRun, true);
  assert.ok(path.basename(archiveDry.moved[0].from).startsWith('report-'), '归档先 report 再 task');
  assert.equal(porcelain(), '');
  assert.equal(parseOk(runTask(['archive', '--task', 'demo', '--apply', '--stage'])).status, 'applied-staged');
  assert.equal(chainInfo('demo').status, '已取消');
  assert.equal(chainInfo('demo').blocking, false);
  onlyStaged();

  fs.writeFileSync(path.join(scopeDir, 'task', 'task-norm-boss@neko.md'), '# 普通任务\n- 任务版本：`R0v0`\n');
  fs.writeFileSync(path.join(scopeDir, 'report', 'report-norm-neko@boss.md'), '# 普通报告\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'normal pair']);
  assert.equal(chainInfo('norm').status, '待复审');
  assert.equal(runTask(['archive', '--task', 'norm', '--apply', '--stage']).status, 0);
  assert.equal(chainInfo('norm').status, '归档完成');
  assert.equal(chainInfo('norm').blocking, false);

  // 已交普通报告时拒绝直接 cancel，不制造「取消与报告竞争」
  fs.writeFileSync(path.join(scopeDir, 'task', 'task-done-boss@neko.md'), '# 已交报告任务\n');
  fs.writeFileSync(path.join(scopeDir, 'report', 'report-done-neko@boss.md'), '# 已交报告\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'done pair']);
  const conflictCancel = runTask(['cancel', '--task', 'done', '--to', 'neko', '--reason', '想撤']);
  assert.equal(conflictCancel.status, 1);
  assert.match(conflictCancel.stderr, /TASK_REPORT_CONFLICT/);
  assert.equal(chainInfo('done').status, '待复审');

  const doctorJson = parseJson(runCli('doctor.mjs', ['--dir', repo, '--json'], { cwd: repo }));
  assert.equal(doctorJson.runtimeFiles.ok, true, `doctor 运行文件清单应含 mailbox-task 且齐全：${JSON.stringify(doctorJson.runtimeFiles)}`);
});

test('mailbox-task：notices 按数值序号升序归档、未回执/多活跃版本拒绝且零部分移动', async (t) => {
  const root = tempDir(t, 'atw-mailbox-task-notice-');
  const repo = initGitRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# notices archive\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  assert.equal(runCli('init.mjs', ['--yes', '--dir', repo, '--coordinator', 'boss', '--executor', 'neko'], { cwd: repo }).status, 0);
  const cfg = JSON.parse(fs.readFileSync(path.join(repo, 'teamwork.config.json'), 'utf8'));
  const scopeRel = cfg.machines ? `${cfg.mailboxDir}/${cfg.machines[0].id}` : cfg.mailboxDir;
  const scopeDir = path.join(repo, scopeRel);
  const taskScript = path.join(repo, 'scripts', 'agentTeamWork', 'scripts', 'mailbox-task.mjs');
  const runTask = (args) => spawnSync(process.execPath, [taskScript, ...args], { cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 120_000 });
  const parseOk = (r) => {
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };

  fs.writeFileSync(path.join(scopeDir, 'task', 'task-pending-boss@neko.md'), '# 未交报告\n');
  const notReady = runTask(['archive', '--task', 'pending', '--apply']);
  assert.equal(notReady.status, 1);
  assert.match(notReady.stderr, /ARCHIVE_NOT_READY/);
  assert.equal(fs.existsSync(path.join(scopeDir, 'task', 'task-pending-boss@neko.md')), true);

  fs.writeFileSync(path.join(scopeDir, 'task', 'task-multi-boss@neko.md'), '# v0\n');
  fs.writeFileSync(path.join(scopeDir, 'task', 'task-multiR1-boss@neko.md'), '# R1\n');
  const ambiguousCancel = runTask(['cancel', '--task', 'multi', '--to', 'neko', '--reason', '歧义', '--apply']);
  assert.equal(ambiguousCancel.status, 1);
  assert.match(ambiguousCancel.stderr, /TASK_ACTIVE_AMBIGUOUS/);
  assert.equal(fs.existsSync(path.join(scopeDir, 'task', 'task-multi-boss@neko.md')), true);
  assert.equal(fs.existsSync(path.join(scopeDir, 'task', 'task-multiR1-boss@neko.md')), true);

  fs.writeFileSync(path.join(scopeDir, 'task', 'task-n2-boss@neko.md'), '# 带 notices 的任务\n');
  fs.writeFileSync(path.join(scopeDir, 'report', 'report-n2-neko@boss.md'), '# 对应报告\n');
  fs.writeFileSync(path.join(scopeDir, 'task', 'task-n2-boss@neko-notice10.md'), '第 10 条通知');
  fs.writeFileSync(path.join(scopeDir, 'task', 'task-n2-boss@neko-notice2.md'), '第 2 条通知');
  const archived = parseOk(runTask(['archive', '--task', 'n2', '--apply', '--stage']));
  assert.deepEqual(archived.noticesArchived, ['task-n2-boss@neko-notice2.md', 'task-n2-boss@neko-notice10.md'],
    'notice2 必须在 notice10 之前归档（按数值升序而非字符串字典序）');
  assert.ok(archived.moved.at(-1).from.endsWith('notice10.md'));

  const chainJson = parseJson(runCli('chain-status.mjs', ['--json'], { cwd: repo }));
  const n2Chain = chainJson.scopes[0].chains.find((chain) => chain.base === 'n2');
  assert.equal(n2Chain.status, '归档完成');
  assert.equal(n2Chain.blocking, false);
  assert.equal(chainJson.scopes[0].problems.some((item) => item.code === 'CHAIN_NOTICE_INVALID'), false);

  for (const badArgs of [
    ['cancel', '--task', 'n2', '--to', 'neko', '--reason', 'x', '--version='],
    ['cancel', '--task', 'n2', '--to', 'neko', '--reason', 'x', '--version', 'R01v0'],
    ['archive', '--task', 'n2', '--mailbox-root='],
  ]) {
    const bad = runTask(badArgs);
    assert.equal(bad.status, 1, badArgs.join(' '));
    assert.match(bad.stderr, /TASK_BAD_ARGS/, badArgs.join(' '));
  }

  // 活跃无效（孤立源）notice 不得借归档降级为归档审计；拒绝后活跃区原样保留
  fs.writeFileSync(path.join(scopeDir, 'task', 'task-inv-boss@neko.md'), '# inv\n');
  fs.writeFileSync(path.join(scopeDir, 'report', 'report-inv-neko@boss.md'), '# inv r\n');
  const orphanNotice = path.join(scopeDir, 'task', 'task-invR2-boss@neko-notice2.md');
  fs.writeFileSync(orphanNotice, '孤立 notice');
  const beforeProblems = parseJson(runCli('chain-status.mjs', ['--json'], { cwd: repo })).scopes[0].problems.length;
  assert.ok(beforeProblems > 0);
  const invalidNoticeArch = runTask(['archive', '--task', 'inv', '--apply', '--stage']);
  assert.equal(invalidNoticeArch.status, 1);
  assert.match(invalidNoticeArch.stderr, /ARCHIVE_ACTIVE_PROBLEM/);
  assert.equal(fs.existsSync(orphanNotice), true, '拒绝后孤立活跃 notice 仍原样在活跃区');
  assert.equal(parseJson(runCli('chain-status.mjs', ['--json'], { cwd: repo })).scopes[0].problems.length, beforeProblems);
  fs.rmSync(orphanNotice);

  const unparsedName = 'task-inv-boss@neko-notice1.md';
  fs.writeFileSync(path.join(scopeDir, 'task', unparsedName), 'notice1 非法文件名');
  const unparsedArch = runTask(['archive', '--task', 'inv', '--apply', '--stage']);
  assert.equal(unparsedArch.status, 1);
  assert.match(unparsedArch.stderr, /ARCHIVE_ACTIVE_PROBLEM/);
  assert.equal(fs.existsSync(path.join(scopeDir, 'task', unparsedName)), true, '不可解析活跃文件不得残留/漏检');
  fs.rmSync(path.join(scopeDir, 'task', unparsedName));

  // 链基名精确归属：相邻基名 foo-bar 的活跃异常不误伤 foo；本基名裸畸形文件 task-bare.md 必须阻断 bare 归档
  fs.writeFileSync(path.join(scopeDir, 'task', 'task-foo-boss@neko.md'), '# foo\n');
  fs.writeFileSync(path.join(scopeDir, 'report', 'report-foo-neko@boss.md'), '# foo r\n');
  const neighborNotice = path.join(scopeDir, 'task', 'task-foo-bar-boss@neko-notice2.md');
  fs.writeFileSync(neighborNotice, 'foo-bar 孤立 notice');
  assert.equal(parseOk(runTask(['archive', '--task', 'foo', '--apply'])).status, 'applied',
    '相邻基名 foo-bar 的活跃孤立 notice 不得阻断 foo 归档');
  assert.equal(fs.existsSync(neighborNotice), true, 'foo-bar 的异常 notice 不得被 foo 归档顺带移动');
  assert.equal(fs.existsSync(path.join(scopeDir, 'task', 'archive', 'task-foo-bar-boss@neko-notice2.md')), false);

  fs.writeFileSync(path.join(scopeDir, 'task', 'task-cb-boss@neko.md'), '# cb\n');
  const neighborMalformed = path.join(scopeDir, 'task', 'task-cb-extra-boss@neko-notice1.md');
  fs.writeFileSync(neighborMalformed, 'cb-extra 畸形 notice');
  assert.equal(parseOk(runTask(['cancel', '--task', 'cb', '--to', 'neko', '--reason', 'ok'])).dryRun, true,
    '相邻基名 cb-extra 的不可解析活跃文件不得触发 cb 的 TASK_BASE_PROBLEM');

  fs.writeFileSync(path.join(scopeDir, 'task', 'task-bare-boss@neko.md'), '# bare\n');
  fs.writeFileSync(path.join(scopeDir, 'report', 'report-bare-neko@boss.md'), '# bare r\n');
  const bareMalformed = path.join(scopeDir, 'task', 'task-bare.md');
  fs.writeFileSync(bareMalformed, '缺地址畸形文件');
  const bareBlocked = runTask(['archive', '--task', 'bare', '--apply']);
  assert.equal(bareBlocked.status, 1);
  assert.match(bareBlocked.stderr, /ARCHIVE_ACTIVE_PROBLEM/);
  assert.equal(fs.existsSync(bareMalformed), true);
  fs.rmSync(bareMalformed);
  for (const malformedExtra of [
    'task-bare-v0-boss@neko.md', 'task-bareR01-ghost@neko.md', 'task-bare-boss@ghost.md', 'task-bare-boss@ghost-notice2-bad.md',
  ]) {
    const extraPath = path.join(scopeDir, 'task', malformedExtra);
    fs.writeFileSync(extraPath, '畸形版本或未知发件人');
    const extraBlocked = runTask(['archive', '--task', 'bare', '--apply']);
    assert.equal(extraBlocked.status, 1, `${malformedExtra} 应阻断 bare 归档`);
    assert.match(extraBlocked.stderr, /ARCHIVE_ACTIVE_PROBLEM/);
    fs.rmSync(extraPath);
  }
  const adjacentBareV = path.join(scopeDir, 'task', 'task-bare-v.md');
  fs.writeFileSync(adjacentBareV, '相邻基名 bare-v 的裸畸形文件');
  assert.equal(parseOk(runTask(['archive', '--task', 'bare', '--apply'])).status, 'applied',
    '清除本基名裸畸形文件后 bare 归档恢复正常，且不被相邻基名 bare-v 的裸畸形文件误伤');
  assert.equal(fs.existsSync(adjacentBareV), true, '相邻基名 bare-v 的畸形文件不得被 bare 归档误移');

  // 库级旧 plan 新鲜度复核：构建 plan 后新增 notice，apply 必须拒绝且不写盘
  const mod = await import('../mailbox-task.mjs');
  const tc = await import('../lib/teamwork-config.mjs');
  const fullCfg = validateTeamworkConfig(JSON.parse(fs.readFileSync(path.join(repo, 'teamwork.config.json'), 'utf8')));
  const machineObj = fullCfg.machines ? fullCfg.machines[0] : tc.machinesOf(fullCfg)[0];
  assert.equal(mod.problemRelatesToBase('task/task-bare-v.md 不符合', 'bare', fullCfg, machineObj), false);
  assert.equal(mod.problemRelatesToBase('task/task-bare-v.md 不符合', 'bare-v', fullCfg, machineObj), true);
  fs.rmSync(adjacentBareV, { force: true });
  fs.writeFileSync(path.join(scopeDir, 'task', 'task-fresh-boss@neko.md'), '# fresh\n');
  fs.writeFileSync(path.join(scopeDir, 'report', 'report-fresh-neko@boss.md'), '# fresh r\n');
  const oldPlan = mod.buildArchivePlan({ mainRoot: repo, dir: scopeDir, config: fullCfg, machine: machineObj, args: ['--task', 'fresh'] });
  fs.writeFileSync(path.join(scopeDir, 'task', 'task-fresh-boss@neko-notice.md'), '构建后新增 notice');
  assert.throws(
    () => mod.applyTaskPlan(oldPlan, { mainRoot: repo, dir: scopeDir, config: fullCfg, machine: machineObj, stage: false }),
    (error) => error.code === 'TASK_PLAN_STALE',
  );
  assert.equal(fs.existsSync(path.join(scopeDir, 'task', 'task-fresh-boss@neko.md')), true);
  fs.rmSync(path.join(scopeDir, 'task', 'task-fresh-boss@neko-notice.md'));

  // --stage 因 index.lock 失败：文件已复核移动不回滚，但错误 stderr 第二行 JSON 给出完整恢复命令
  fs.writeFileSync(path.join(scopeDir, 'task', 'task-lock-boss@neko.md'), '# lock\n');
  fs.writeFileSync(path.join(scopeDir, 'report', 'report-lock-neko@boss.md'), '# lock r\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'lock pair']);
  const indexLock = path.join(repo, '.git', 'index.lock');
  fs.writeFileSync(indexLock, 'held');
  let stageFailed;
  try {
    stageFailed = runTask(['archive', '--task', 'lock', '--apply', '--stage']);
  } finally {
    fs.rmSync(indexLock, { force: true });
  }
  assert.equal(stageFailed.status, 1);
  assert.match(stageFailed.stderr, /task_error=TASK_STAGE_FAILED/);
  const failJsonLine = stageFailed.stderr.split(/\r?\n/).find((line) => line.trim().startsWith('{'));
  const stageFailure = JSON.parse(failJsonLine);
  assert.equal(stageFailure.gitStaged, false);
  assert.ok(stageFailure.moved.length === 2 && Array.isArray(stageFailure.gitAddCommand.argv));
  assert.equal(fs.existsSync(path.join(scopeDir, 'task', 'archive', 'task-lock-boss@neko.md')), true);

  // 未跟踪文件直接 --apply（不加 --stage）返回的 gitAddCommand 不含不存在旧源，手动执行即可精确入索引
  fs.writeFileSync(path.join(scopeDir, 'task', 'task-u-boss@neko.md'), '# untracked u\n');
  fs.writeFileSync(path.join(scopeDir, 'report', 'report-u-neko@boss.md'), '# untracked r\n');
  const untrackedApplied = parseOk(runTask(['archive', '--task', 'u', '--apply']));
  assert.equal(untrackedApplied.gitStaged, false);
  assert.equal(untrackedApplied.gitAddCommand.argv.some((item) => item.endsWith('task-u-boss@neko.md') && !item.includes('archive/')), false);
  const manualGit = spawnSync('git', untrackedApplied.gitAddCommand.argv.slice(1), {
    cwd: repo, encoding: 'utf8', env: { ...process.env, ...untrackedApplied.gitAddCommand.env },
  });
  assert.equal(manualGit.status, 0, manualGit.stderr);

  // 合法 --version 三种成功路径 + `--reason=--前缀` 内联形式经 apply 新鲜度重建不丢值
  fs.writeFileSync(path.join(scopeDir, 'task', 'task-ver-boss@neko.md'), '# ver\n');
  const verCancel = parseOk(runTask(['cancel', '--task=ver', '--to=neko', '--version=R0v0', '--reason=--特殊前缀', '--apply']));
  assert.equal(verCancel.taskVersion, 'R0v0-cancel');
  assert.ok(fs.readFileSync(path.join(scopeDir, 'task', 'task-ver-cancel-boss@neko.md'), 'utf8').includes('- 取消原因：--特殊前缀'));
  const prematureArchive = runTask(['archive', '--task', 'ver', '--version=R0v0', '--apply']);
  assert.equal(prematureArchive.status, 1, '普通版本标签不得匹配取消任务/提前归档');
  fs.writeFileSync(path.join(scopeDir, 'report', 'report-ver-cancel-neko@boss.md'), '# 取消回执\n');
  assert.equal(parseOk(runTask(['archive', '--task=ver', '--version=R0v0-cancel'])).dryRun, true);
  assert.equal(parseOk(runTask(['archive', '--task=ver', '--version=R0v0-cancel', '--apply'])).status, 'applied');

  fs.writeFileSync(path.join(scopeDir, 'task', 'task-vn-boss@neko.md'), '# vn\n');
  fs.writeFileSync(path.join(scopeDir, 'report', 'report-vn-neko@boss.md'), '# vn r\n');
  assert.equal(parseOk(runTask(['archive', '--task=vn', '--version=R0v0', '--to=neko', '--apply'])).status, 'applied');

  // 状态变化大到重建本身失败时，旧 plan apply 仍统一抛 TASK_PLAN_STALE（且零写盘）
  fs.writeFileSync(path.join(scopeDir, 'task', 'task-stale2-boss@neko.md'), '# s2\n');
  fs.writeFileSync(path.join(scopeDir, 'report', 'report-stale2-neko@boss.md'), '# s2 r\n');
  const oldPlan2 = mod.buildArchivePlan({ mainRoot: repo, dir: scopeDir, config: fullCfg, machine: machineObj, args: ['--task', 'stale2'] });
  fs.writeFileSync(path.join(scopeDir, 'task', 'task-stale2R1-boss@neko.md'), '# extra R1 task\n');
  assert.throws(
    () => mod.applyTaskPlan(oldPlan2, { mainRoot: repo, dir: scopeDir, config: fullCfg, machine: machineObj, stage: false }),
    (error) => error.code === 'TASK_PLAN_STALE',
  );
  assert.equal(fs.existsSync(path.join(scopeDir, 'task', 'task-stale2-boss@neko.md')), true);
});

const wkiRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const wkiScriptsDir = path.join(wkiRepoRoot, 'scripts');
const wkiWatchScript = path.join(wkiScriptsDir, 'mailbox-watch.mjs');
const wkiThreadA = '01a2cb88-d06a-7960-8b8c-864dbeaf6afd';
const wkiThreadB = '11b3dc99-e17b-8a71-9c9d-975ecfbf7bfe';
const wkiNf = (ch) => `nf-${ch.repeat(20)}`;

function wkiSleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

async function wkiWaitFor(predicate, timeoutMs = 15_000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await wkiSleep(intervalMs);
  }
  return false;
}

function wkiSetup(t) {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), 'atw-wake-i-'));
  let root = raw;
  try { root = fs.realpathSync.native(raw); } catch { root = raw; }
  const children = new Set();
  t.after(async () => {
    for (const child of [...children]) {
      if (!child || child.exitCode !== null || child.signalCode !== null) continue;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      await Promise.race([
        new Promise((resolve) => child.once('exit', resolve)),
        wkiSleep(3000),
      ]);
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  });
  const track = (child) => {
    if (!child) return child;
    children.add(child);
    child.once('exit', () => { children.delete(child); });
    return child;
  };
  return { root, track };
}

function wkiGit(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_0: 'user.email',
      GIT_CONFIG_VALUE_0: 'wake-i@test',
      GIT_CONFIG_KEY_1: 'user.name',
      GIT_CONFIG_VALUE_1: 'wake-i',
      GIT_CONFIG_KEY_2: 'maintenance.auto',
      GIT_CONFIG_VALUE_2: 'false',
    },
  });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr ?? result.error?.message}`);
  return result.stdout.trim();
}

function wkiInitGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  wkiGit(dir, ['init', '-q', '-b', 'master']);
  return dir;
}

function wkiWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function wkiWriteAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

function wkiReadJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function wkiWriteConfig(repo, config) {
  wkiWriteJson(path.join(repo, 'teamwork.config.json'), config);
}

function wkiCli(script, args, options = {}) {
  const scriptPath = path.isAbsolute(script) ? script : path.join(wkiScriptsDir, script);
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: options.cwd ?? wkiRepoRoot,
    env: {
      ...process.env,
      TEAMWORK_CONFIG: '',
      TEAMWORK_AGENT: '',
      TEAMWORK_HOST: '',
      TEAMWORK_WATCH_NO_REARM: '1',
      ...(options.env ?? {}),
    },
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeout ?? 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function wkiParse(result) {
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

function wkiSpawnCliAsync(script, args, options = {}) {
  const scriptPath = path.isAbsolute(script) ? script : path.join(wkiScriptsDir, script);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: options.cwd ?? wkiRepoRoot,
      env: {
        ...process.env,
        TEAMWORK_CONFIG: '',
        TEAMWORK_AGENT: '',
        TEAMWORK_HOST: '',
        TEAMWORK_WATCH_NO_REARM: '1',
        ...(options.env ?? {}),
      },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => resolve({ status: null, stdout, stderr: `${stderr}\n${error.message}`, error }));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function wkiSpawnWatch(setup, args, cwd, env) {
  const child = spawn(process.execPath, [wkiWatchScript, ...args], {
    cwd,
    env,
    windowsHide: true,
    stdio: 'ignore',
  });
  setup.track(child);
  return child;
}

function wkiWaitExit(child, timeoutMs = 15_000) {
  return new Promise((resolve) => {
    if (!child) { resolve('missing'); return; }
    if (child.exitCode !== null) { resolve(child.exitCode); return; }
    if (child.signalCode !== null) { resolve(child.signalCode); return; }
    const timer = setTimeout(() => resolve('timeout'), timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve(code === null ? signal : code);
    });
  });
}

async function wkiStopWorker(child, stopFile = null) {
  if (!child) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (stopFile) {
    try { fs.writeFileSync(stopFile, `${new Date().toISOString()}\n`, 'utf8'); } catch { /* ignore */ }
  }
  const exited = await Promise.race([
    new Promise((resolve) => child.once('exit', () => resolve(true))),
    wkiSleep(stopFile ? 8000 : 2000).then(() => false),
  ]);
  if (exited) return;
  try { child.kill('SIGKILL'); } catch { /* ignore */ }
  await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    wkiSleep(3000),
  ]);
}

function wkiFakeExe(setup, name = 'fake-codex.exe') {
  const file = path.join(setup.root, name);
  fs.writeFileSync(file, Buffer.concat([Buffer.from('MZ'), Buffer.from('fake-pe-payload')]));
  try { fs.chmodSync(file, 0o755); } catch { /* ignore */ }
  return file;
}

function wkiCodexHome(setup, threadIds, name = 'codex-home') {
  const dir = path.join(setup.root, name);
  fs.mkdirSync(dir, { recursive: true });
  const lines = threadIds.map((id) => JSON.stringify({
    id, thread_name: 'main', updated_at: new Date().toISOString(),
  }));
  fs.writeFileSync(path.join(dir, 'session_index.jsonl'), `${lines.join('\n')}\n`, 'utf8');
  return dir;
}

function wkiIsolatedEnv(setup, codexHome, extra = {}) {
  const programFiles = path.join(setup.root, 'ProgramFiles');
  const localAppData = path.join(setup.root, 'LocalAppData');
  for (const dir of [programFiles, localAppData]) fs.mkdirSync(dir, { recursive: true });
  return {
    ...process.env,
    CODEX_HOME: codexHome,
    ProgramFiles: programFiles,
    LOCALAPPDATA: localAppData,
    TEAMWORK_CONFIG: '',
    TEAMWORK_AGENT: '',
    TEAMWORK_HOST: '',
    TEAMWORK_WATCH_NO_REARM: '1',
    ...extra,
  };
}

function wkiWritePreload(setup) {
  const file = path.join(setup.root, 'fake-queue-preload.cjs');
  const lines = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "if (path.basename(process.argv[1] || '') !== 'queue') return;",
    'try {',
    "  if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ argv: process.argv.slice(1) }) + '\\n');",
    '} catch {}',
    "const mode = process.env.FAKE_MODE || 'ok';",
    "if (mode === 'fail') process.exit(1);",
    "if (mode === 'hang') { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000); process.exit(0); }",
    "if (mode === 'slow') { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); process.exit(0); }",
    'process.exit(0);',
  ];
  fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
  return file;
}

function wkiNodeOptions(preload) {
  return [process.env.NODE_OPTIONS, `--require "${preload.replace(/\\/g, '/')}"`]
    .filter(Boolean)
    .join(' ');
}

function wkiLogEntries(logPath) {
  if (!fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

function wkiAssertQueueArgv(entry, threadId, snippets = []) {
  assert.ok(entry && Array.isArray(entry.argv), 'preload 日志缺少 argv');
  assert.equal(path.basename(entry.argv[0] || ''), 'queue', `argv[0] 应为 queue（Node 解析后的绝对路径也可）：${entry.argv[0]}`);
  assert.equal(entry.argv.length, 5, JSON.stringify(entry.argv));
  assert.deepEqual(entry.argv.slice(1, 4), ['--thread', threadId, '--message']);
  const text = entry.argv[4];
  assert.equal(typeof text, 'string');
  for (const snippet of snippets) {
    assert.ok(text.includes(snippet), `指针文本缺少 ${snippet}: ${text.slice(0, 240)}`);
  }
  return text;
}

function wkiSnapshotTree(root) {
  const entries = {};
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        entries[`${rel}/`] = 'dir';
        walk(full);
      } else if (entry.isFile()) {
        entries[rel] = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      } else {
        entries[rel] = 'other';
      }
    }
  };
  walk(root);
  return entries;
}

function wkiDirState(dir) {
  if (!fs.existsSync(dir)) return { exists: false, entries: [] };
  const entries = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        entries.push(`${rel}/`);
        walk(full);
      } else {
        const stat = fs.statSync(full);
        entries.push(`${rel}|${stat.size}|${stat.mtimeMs}`);
      }
    }
  };
  walk(dir);
  entries.sort();
  return { exists: true, entries };
}

function wkiIdentity(json, mode, agent) {
  return (json?.watchers?.identities ?? []).find((item) => item.mode === mode && item.agent === agent) ?? null;
}

function wkiIssues(json, code, severity) {
  return (json?.issues ?? []).filter((item) => item.code === code && (!severity || item.severity === severity));
}

function wkiAuditNotes(json, code, severity) {
  return (json?.auditNotes ?? []).filter((item) => item.code === code && (!severity || item.severity === severity));
}

function wkiInitDoctorRepo(setup, rawConfig, codexHome) {
  const repo = path.join(setup.root, 'repo');
  wkiInitGitRepo(repo);
  fs.writeFileSync(path.join(repo, 'README.md'), '# wake doctor\n', 'utf8');
  wkiGit(repo, ['add', '-A']);
  wkiGit(repo, ['commit', '-q', '-m', 'init']);
  const init = wkiCli('init.mjs', ['--yes', '--dir', repo, '--coordinator', 'boss', '--executor', 'neko'], { cwd: repo });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  wkiWriteConfig(repo, rawConfig);
  for (const kind of ['task', 'report']) {
    fs.mkdirSync(path.join(repo, 'agentTeamWork', kind, 'archive'), { recursive: true });
  }
  const doctorPath = path.join(repo, 'scripts', 'agentTeamWork', 'scripts', 'doctor.mjs');
  const stateDir = path.join(repo, 'scripts', '.run', 'mailbox-watch');
  const wakeDir = wakeI.wakeDirFor(stateDir);
  const env = wkiIsolatedEnv(setup, codexHome);
  const runDoctor = (args = []) => spawnSync(process.execPath, [doctorPath, '--dir', repo, '--json', ...args], {
    cwd: repo,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return { repo, doctorPath, stateDir, wakeDir, env, runDoctor };
}

function wkiMakeWakeRepo(setup, name, rawConfig) {
  const repo = path.join(setup.root, name);
  wkiInitGitRepo(repo);
  for (const kind of ['task', 'report']) {
    fs.mkdirSync(path.join(repo, 'agentTeamWork', kind, 'archive'), { recursive: true });
  }
  wkiWriteConfig(repo, rawConfig);
  return repo;
}

async function wkiSeedPending({ repo, stateDir, configRaw, taskName = 'task-a-boss@neko.md', agent = 'neko' }) {
  const taskDir = path.join(repo, 'agentTeamWork', 'task');
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(taskDir, taskName), '# wake task\n', 'utf8');
  const config = cfgI.validateTeamworkConfig(configRaw);
  const machine = cfgI.machineForHost(config, {});
  const mailboxRoot = path.join(repo, cfgI.mailboxScopeDir(config, machine));
  const delivery = await watchI.scanMailboxOnce({
    mode: 'task',
    agent,
    mailboxRoot,
    stateDir,
    config,
    machine,
    ackRetryMs: 60_000,
  });
  assert.ok(delivery, 'wkiSeedPending: scanMailboxOnce 未返回投递事件');
  await delivery.confirm({ requireAck: true });
  const statePath = path.join(stateDir, `task-${agent}.json`);
  const state = await snapI.readDeliveryState(statePath);
  assert.ok(state.pendingNotification?.id, 'wkiSeedPending: 状态缺少 pendingNotification');
  return { state, statePath, pending: state.pendingNotification, pendingId: state.pendingNotification.id };
}

function wkiWaitLock(lockPath, pid, timeoutMs = 10_000) {
  return wkiWaitFor(() => {
    try {
      const record = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      return record.pid === pid;
    } catch {
      return false;
    }
  }, timeoutMs, 50);
}

test('doctor：codex-queue 未启/空闲 worker 的 push-armed 状态与只读基线', async (t) => {
  const setup = wkiSetup(t);
  const codexHome = wkiCodexHome(setup, [wkiThreadA]);
  const fakeExe = wkiFakeExe(setup);
  const makeConfig = (wakeOverrides = {}) => ({
    agents: [
      { id: 'boss', role: 'coordinator', wake: { kind: 'manual-pending' } },
      {
        id: 'neko',
        role: 'executor',
        wake: {
          kind: 'codex-queue',
          threadId: wkiThreadA,
          binaryPath: fakeExe,
          timeoutMs: 3000,
          minIntervalMs: 0,
          ...wakeOverrides,
        },
      },
    ],
  });
  const repoInfo = wkiInitDoctorRepo(setup, makeConfig(), codexHome);
  const { repo, stateDir, wakeDir, env, runDoctor } = repoInfo;
  let bossWorker = null;
  let nekoWorker = null;
  try {
    const beforeTree = wkiSnapshotTree(repo);
    const stopped = runDoctor();
    assert.equal(stopped.status, 1, stopped.stdout + stopped.stderr);
    const stoppedJson = wkiParse(stopped);
    assert.ok(stoppedJson);
    assert.equal(stoppedJson.mode, 'doctor');
    assert.equal(stoppedJson.summary.ok, false);
    const nekoStopped = wkiIdentity(stoppedJson, 'task', 'neko');
    assert.ok(nekoStopped);
    assert.equal(nekoStopped.status, 'stopped');
    assert.equal(nekoStopped.armed, false);
    assert.equal(nekoStopped.workerRunning, false);
    assert.equal(nekoStopped.waitExpected, false);
    assert.equal(nekoStopped.waitObserved, false);
    assert.equal(nekoStopped.wake.kind, 'codex-queue');
    assert.equal(nekoStopped.wake.waitExpected, false);
    assert.equal(nekoStopped.wake.threadIdPrefix, wkiThreadA.slice(0, 8));
    assert.equal(nekoStopped.wake.binaryReady, true);
    assert.equal(nekoStopped.wake.threadReady, true);
    assert.equal(typeof nekoStopped.wake.binaryResolved, 'string');
    const home = os.homedir();
    if (home && fakeExe.toLowerCase().startsWith(home.toLowerCase())) {
      assert.ok(nekoStopped.wake.binaryResolved.startsWith('~'), nekoStopped.wake.binaryResolved);
      assert.equal(nekoStopped.wake.binaryResolved.toLowerCase().includes(home.toLowerCase()), false);
    }
    assert.equal(nekoStopped.pending, null);
    assert.ok(wkiIssues(stoppedJson, 'WATCH_WORKER_NOT_RUNNING').length >= 1);
    assert.equal(fs.existsSync(wakeDir), false, 'doctor 不得创建 wake/ 目录');
    assert.deepEqual(wkiSnapshotTree(repo), beforeTree, 'doctor 不得写盘/建 stateDir');

    const statusCli = wkiCli('mailbox-watch.mjs', [
      'status', '--mode', 'task', '--agent', 'neko', '--state-dir', stateDir,
    ], { cwd: repo, env });
    assert.equal(statusCli.status, 0, statusCli.stderr);
    const statusJson = wkiParse(statusCli);
    assert.equal(statusJson.running, false);
    assert.deepEqual(statusJson.wake, { kind: 'codex-queue', waitExpected: false });
    assert.equal(statusJson.pending, null);
    assert.equal(fs.existsSync(wakeDir), false, 'status 只读不得创建 wake/ 目录');

    bossWorker = wkiSpawnWatch(setup, [
      'run', '--mode', 'report', '--state-dir', stateDir,
      '--interval-ms', '2000', '--ack-retry-ms', '60000', '--no-auto-rearm',
    ], repo, env);
    nekoWorker = wkiSpawnWatch(setup, [
      'run', '--mode', 'task', '--agent', 'neko', '--state-dir', stateDir,
      '--interval-ms', '2000', '--ack-retry-ms', '60000', '--no-auto-rearm',
    ], repo, env);
    assert.equal(await wkiWaitLock(path.join(stateDir, 'report-boss.lock'), bossWorker.pid), true, 'report worker 未落锁');
    assert.equal(await wkiWaitLock(path.join(stateDir, 'task-neko.lock'), nekoWorker.pid), true, 'task worker 未落锁');

    const ready = runDoctor();
    assert.equal(ready.status, 0, ready.stdout + ready.stderr);
    const readyJson = wkiParse(ready);
    assert.equal(readyJson.summary.ok, true, JSON.stringify(readyJson.summary));
    assert.equal(readyJson.summary.status, 'ok');
    const nekoReady = wkiIdentity(readyJson, 'task', 'neko');
    assert.equal(nekoReady.status, 'push-armed');
    assert.equal(nekoReady.armed, true);
    assert.equal(nekoReady.workerRunning, true);
    assert.equal(nekoReady.waitExpected, false);
    assert.equal(nekoReady.waitObserved, false);
    assert.notEqual(nekoReady.status, 'worker-only');
    assert.equal(nekoReady.wake.kind, 'codex-queue');
    assert.equal(nekoReady.wake.waitExpected, false);
    assert.equal(nekoReady.wake.threadIdPrefix, wkiThreadA.slice(0, 8));
    assert.equal(nekoReady.wake.binaryReady, true);
    assert.equal(nekoReady.wake.threadReady, true);
    assert.equal(typeof nekoReady.wake.binaryResolved, 'string');
    assert.equal(nekoReady.wake.lastWakeAt, null);
    assert.equal(nekoReady.wake.lastWakeStatus, null);
    const bossReady = wkiIdentity(readyJson, 'report', 'boss');
    assert.equal(bossReady.status, 'manual-armed');
    assert.equal(bossReady.armed, true);
    assert.equal(bossReady.waitExpected, false);
    assert.equal(bossReady.wake.kind, 'manual-pending');
    assert.equal(bossReady.wake.waitExpected, false);
    assert.equal(bossReady.wake.threadIdPrefix, null);
    assert.equal(wkiIssues(readyJson, 'WATCH_NOT_FULLY_ARMED').length, 0);
    assert.equal(wkiIssues(readyJson, 'WATCH_UNEXPECTED_WAIT').length, 0);
    assert.equal(wkiIssues(readyJson, 'WAKE_CHANNEL_NOT_READY').length, 0);
    assert.equal(fs.existsSync(wakeDir), false, 'idle worker + doctor 不得创建 wake/ 目录');
  } finally {
    await wkiStopWorker(nekoWorker, path.join(stateDir, 'task-neko.stop'));
    await wkiStopWorker(bossWorker, path.join(stateDir, 'report-boss.stop'));
  }
});

test('doctor：wake-blocked（binary/thread）、push-failed（失败/陈旧 inflight）与 WAKE_UNCONSUMED 仅审计', async (t) => {
  const setup = wkiSetup(t);
  const codexHome = wkiCodexHome(setup, [wkiThreadA]);
  const fakeExe = wkiFakeExe(setup);
  const makeConfig = (wakeOverrides = {}) => ({
    agents: [
      { id: 'boss', role: 'coordinator', wake: { kind: 'manual-pending' } },
      {
        id: 'neko',
        role: 'executor',
        wake: {
          kind: 'codex-queue',
          threadId: wkiThreadA,
          binaryPath: fakeExe,
          timeoutMs: 3000,
          minIntervalMs: 0,
          ...wakeOverrides,
        },
      },
    ],
  });
  const repoInfo = wkiInitDoctorRepo(setup, makeConfig(), codexHome);
  const { repo, stateDir, wakeDir, env, runDoctor } = repoInfo;
  let worker = null;
  let bossWorker = null;
  try {
    const seeded = await wkiSeedPending({ repo, stateDir, configRaw: makeConfig() });
    const pendingId = seeded.pendingId;
    const rawState = wkiReadJson(seeded.statePath);
    rawState.pendingNotification.nextRetryAt = Date.now() + 600_000;
    wkiWriteAtomic(seeded.statePath, `${JSON.stringify(rawState, null, 2)}\n`);

    bossWorker = wkiSpawnWatch(setup, [
      'run', '--mode', 'report', '--state-dir', stateDir,
      '--interval-ms', '2000', '--ack-retry-ms', '60000', '--no-auto-rearm',
    ], repo, env);
    worker = wkiSpawnWatch(setup, [
      'run', '--mode', 'task', '--agent', 'neko', '--state-dir', stateDir,
      '--interval-ms', '2000', '--ack-retry-ms', '60000', '--no-auto-rearm',
    ], repo, env);
    assert.equal(await wkiWaitLock(path.join(stateDir, 'report-boss.lock'), bossWorker.pid), true);
    assert.equal(await wkiWaitLock(path.join(stateDir, 'task-neko.lock'), worker.pid), true);

    const recordPath = wakeI.wakeRecordPathFor(stateDir, pendingId);
    const makeRecord = (overrides = {}) => ({
      v: 1,
      notificationId: pendingId,
      agent: 'neko',
      mode: 'task',
      status: 'failed',
      decisionReason: 'manual',
      spawnAt: Date.now() - 1000,
      lastSpawnAt: Date.now() - 1000,
      at: Date.now() - 1000,
      attemptId: 'attempt-1',
      pid: 1234,
      rc: 1,
      durationMs: 12,
      binaryResolved: null,
      errorCode: 'WAKE_SPAWN_FAILED',
      ...overrides,
    });

    wkiWriteConfig(repo, makeConfig({ binaryPath: path.join(setup.root, 'missing-codex.exe') }));
    const wakeDirBeforeBlocked = wkiDirState(wakeDir);
    const blockedBinary = runDoctor();
    assert.equal(blockedBinary.status, 1, blockedBinary.stdout + blockedBinary.stderr);
    const blockedBinaryJson = wkiParse(blockedBinary);
    const nekoBinary = wkiIdentity(blockedBinaryJson, 'task', 'neko');
    assert.equal(nekoBinary.status, 'wake-blocked');
    assert.equal(nekoBinary.armed, false);
    assert.equal(nekoBinary.wake.binaryReady, false);
    assert.equal(nekoBinary.wake.threadReady, true);
    assert.equal(blockedBinaryJson.summary.ok, false);
    const binaryIssues = wkiIssues(blockedBinaryJson, 'WAKE_CHANNEL_NOT_READY', 'warning');
    assert.ok(binaryIssues.length >= 1);
    assert.ok(binaryIssues.some((issue) => issue.detail.includes('WAKE_BINARY_NOT_FOUND')));
    assert.deepEqual(wkiDirState(wakeDir), wakeDirBeforeBlocked, 'doctor 不得修改 wake/');

    wkiWriteConfig(repo, makeConfig({ threadId: wkiThreadB }));
    const threadBlocked = runDoctor();
    assert.equal(threadBlocked.status, 1, threadBlocked.stdout + threadBlocked.stderr);
    const threadBlockedJson = wkiParse(threadBlocked);
    const nekoThread = wkiIdentity(threadBlockedJson, 'task', 'neko');
    assert.equal(nekoThread.status, 'wake-blocked');
    assert.equal(nekoThread.armed, false);
    assert.equal(nekoThread.wake.binaryReady, true);
    assert.equal(nekoThread.wake.threadReady, false);
    const threadIssues = wkiIssues(threadBlockedJson, 'WAKE_CHANNEL_NOT_READY', 'warning');
    assert.ok(threadIssues.some((issue) => issue.detail.includes('WAKE_THREAD_NOT_FOUND')));
    assert.deepEqual(wkiDirState(wakeDir), wakeDirBeforeBlocked, 'doctor 不得修改 wake/');

    wkiWriteConfig(repo, makeConfig());
    wkiWriteJson(recordPath, makeRecord({ status: 'failed', errorCode: 'WAKE_SPAWN_FAILED' }));
    const beforeFailed = wkiDirState(wakeDir);
    const failed = runDoctor();
    assert.equal(failed.status, 1, failed.stdout + failed.stderr);
    const failedJson = wkiParse(failed);
    const nekoFailed = wkiIdentity(failedJson, 'task', 'neko');
    assert.equal(nekoFailed.status, 'push-failed');
    assert.equal(nekoFailed.armed, false);
    const failedIssues = wkiIssues(failedJson, 'WAKE_PUSH_FAILED', 'warning');
    assert.ok(failedIssues.length >= 1);
    assert.ok(failedIssues.some((issue) => issue.detail.includes('WAKE_SPAWN_FAILED')));
    assert.equal(failedJson.summary.ok, false);
    assert.deepEqual(wkiDirState(wakeDir), beforeFailed, 'doctor 不得修改 wake/');

    wkiWriteJson(recordPath, makeRecord({
      status: 'inflight',
      errorCode: null,
      rc: null,
      durationMs: null,
      spawnAt: Date.now() - 60_000,
      lastSpawnAt: Date.now() - 60_000,
      at: Date.now() - 60_000,
    }));
    const beforeStale = wkiDirState(wakeDir);
    const stale = runDoctor();
    assert.equal(stale.status, 1, stale.stdout + stale.stderr);
    const staleJson = wkiParse(stale);
    const nekoStale = wkiIdentity(staleJson, 'task', 'neko');
    assert.equal(nekoStale.status, 'push-failed');
    assert.equal(nekoStale.armed, false);
    const staleIssues = wkiIssues(staleJson, 'WAKE_PUSH_FAILED', 'warning');
    assert.ok(staleIssues.some((issue) => issue.detail.includes('WAKE_CLAIM_STALE_INFLIGHT')));
    assert.deepEqual(wkiDirState(wakeDir), beforeStale, 'doctor 不得修改 wake/');

    const okAt = Date.now();
    wkiWriteJson(recordPath, makeRecord({
      status: 'ok',
      errorCode: null,
      rc: 0,
      durationMs: 15,
      spawnAt: okAt,
      lastSpawnAt: okAt,
      at: okAt,
      attemptId: 'attempt-ok',
    }));
    const oldState = wkiReadJson(seeded.statePath);
    oldState.pendingNotification.firstNotifiedAt = new Date(Date.now() - 11 * 60 * 1000).toISOString();
    oldState.pendingNotification.nextRetryAt = Date.now() + 600_000;
    wkiWriteAtomic(seeded.statePath, `${JSON.stringify(oldState, null, 2)}\n`);

    const beforeOk = wkiDirState(wakeDir);
    const ok = runDoctor();
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    const okJson = wkiParse(ok);
    assert.equal(okJson.summary.ok, true, JSON.stringify(okJson.summary));
    const nekoOk = wkiIdentity(okJson, 'task', 'neko');
    assert.equal(nekoOk.status, 'push-armed');
    assert.equal(nekoOk.armed, true);
    assert.equal(nekoOk.pending.id, pendingId);
    assert.equal(nekoOk.wake.lastWakeAt, okAt);
    assert.equal(nekoOk.wake.lastWakeRc, 0);
    assert.equal(nekoOk.wake.lastWakeStatus, 'ok');
    const unconsumedNotes = wkiAuditNotes(okJson, 'WAKE_UNCONSUMED', 'info');
    assert.ok(unconsumedNotes.length >= 1, JSON.stringify(okJson.auditNotes));
    assert.ok(unconsumedNotes[0].detail.includes(pendingId));
    assert.equal((okJson.actionIssues ?? []).some((issue) => issue.code === 'WAKE_UNCONSUMED'), false,
      'WAKE_UNCONSUMED 不得进入 actionIssues');
    assert.deepEqual(wkiDirState(wakeDir), beforeOk, 'doctor 不得修改 wake/');

    const audited = runDoctor(['--audit']);
    assert.equal(audited.status, 0, audited.stdout + audited.stderr);
    const auditedJson = wkiParse(audited);
    assert.equal(auditedJson.summary.ok, true);
    assert.ok(wkiAuditNotes(auditedJson, 'WAKE_UNCONSUMED', 'info').length >= 1, '--audit 下 WAKE_UNCONSUMED 仍为 info');
    assert.equal((auditedJson.actionIssues ?? []).some((issue) => issue.code === 'WAKE_UNCONSUMED'), false);
    assert.deepEqual(wkiDirState(wakeDir), beforeOk, 'doctor --audit 不得修改 wake/');
  } finally {
    await wkiStopWorker(worker, path.join(stateDir, 'task-neko.stop'));
    await wkiStopWorker(bossWorker, path.join(stateDir, 'report-boss.stop'));
  }
});

test('doctor：manual-pending 双身份 manual-armed、残留 wait 告警与停 worker 后 stopped', async (t) => {
  const setup = wkiSetup(t);
  const codexHome = wkiCodexHome(setup, [wkiThreadA]);
  const rawConfig = {
    agents: [
      { id: 'boss', role: 'coordinator', wake: { kind: 'manual-pending' } },
      { id: 'neko', role: 'executor', wake: { kind: 'manual-pending' } },
    ],
  };
  const { repo, stateDir, env, runDoctor } = wkiInitDoctorRepo(setup, rawConfig, codexHome);
  let bossWorker = null;
  let nekoWorker = null;
  const presencePath = path.join(stateDir, `task-neko.wait-presence.${process.pid}.json`);
  try {
    bossWorker = wkiSpawnWatch(setup, [
      'run', '--mode', 'report', '--state-dir', stateDir,
      '--interval-ms', '300', '--ack-retry-ms', '60000', '--no-auto-rearm',
    ], repo, env);
    nekoWorker = wkiSpawnWatch(setup, [
      'run', '--mode', 'task', '--agent', 'neko', '--state-dir', stateDir,
      '--interval-ms', '300', '--ack-retry-ms', '60000', '--no-auto-rearm',
    ], repo, env);
    assert.equal(await wkiWaitLock(path.join(stateDir, 'report-boss.lock'), bossWorker.pid), true);
    assert.equal(await wkiWaitLock(path.join(stateDir, 'task-neko.lock'), nekoWorker.pid), true);

    const armed = runDoctor();
    assert.equal(armed.status, 0, armed.stdout + armed.stderr);
    const armedJson = wkiParse(armed);
    assert.equal(armedJson.summary.ok, true, JSON.stringify(armedJson.summary));
    for (const [mode, agent] of [['report', 'boss'], ['task', 'neko']]) {
      const entry = wkiIdentity(armedJson, mode, agent);
      assert.ok(entry, `${mode}/${agent} 缺失`);
      assert.equal(entry.status, 'manual-armed');
      assert.equal(entry.armed, true);
      assert.equal(entry.workerRunning, true);
      assert.equal(entry.waitExpected, false);
      assert.equal(entry.waitObserved, false);
      assert.equal(entry.wake.kind, 'manual-pending');
      assert.equal(entry.wake.waitExpected, false);
    }
    assert.equal(wkiIssues(armedJson, 'WATCH_NOT_FULLY_ARMED').length, 0);
    assert.equal(wkiIssues(armedJson, 'WATCH_UNEXPECTED_WAIT').length, 0);

    fs.mkdirSync(stateDir, { recursive: true });
    wkiWriteJson(presencePath, {
      pid: process.pid,
      agent: 'neko',
      mode: 'task',
      startedAt: Date.now(),
      afterSequence: 0,
      updatedAt: Date.now(),
    });
    const leftoverWait = runDoctor();
    assert.equal(leftoverWait.status, 1, leftoverWait.stdout + leftoverWait.stderr);
    const leftoverJson = wkiParse(leftoverWait);
    const nekoLeftover = wkiIdentity(leftoverJson, 'task', 'neko');
    assert.equal(nekoLeftover.waitObserved, true);
    assert.equal(nekoLeftover.status, 'manual-armed');
    assert.equal(nekoLeftover.armed, true);
    assert.ok(wkiIssues(leftoverJson, 'WATCH_UNEXPECTED_WAIT', 'warning').length >= 1);
    fs.rmSync(presencePath, { force: true });

    await wkiStopWorker(nekoWorker, path.join(stateDir, 'task-neko.stop'));
    await wkiStopWorker(bossWorker, path.join(stateDir, 'report-boss.stop'));
    assert.equal(await wkiWaitFor(() => !fs.existsSync(path.join(stateDir, 'task-neko.lock'))
      && !fs.existsSync(path.join(stateDir, 'report-boss.lock'))), true, 'worker 停后锁未释放');
    fs.rmSync(path.join(stateDir, 'task-neko.stop'), { force: true });
    fs.rmSync(path.join(stateDir, 'report-boss.stop'), { force: true });

    const stopped = runDoctor();
    assert.equal(stopped.status, 1, stopped.stdout + stopped.stderr);
    const stoppedJson = wkiParse(stopped);
    for (const [mode, agent] of [['report', 'boss'], ['task', 'neko']]) {
      const entry = wkiIdentity(stoppedJson, mode, agent);
      assert.equal(entry.status, 'stopped', `${mode}/${agent} 应为 stopped`);
      assert.equal(entry.armed, false);
      assert.equal(entry.workerRunning, false);
      assert.equal(entry.wake.kind, 'manual-pending');
    }
    assert.ok(wkiIssues(stoppedJson, 'WATCH_WORKER_NOT_RUNNING').length >= 2);
    assert.equal(wkiIssues(stoppedJson, 'WATCH_UNEXPECTED_WAIT').length, 0);
  } finally {
    fs.rmSync(presencePath, { force: true });
    await wkiStopWorker(nekoWorker, path.join(stateDir, 'task-neko.stop'));
    await wkiStopWorker(bossWorker, path.join(stateDir, 'report-boss.stop'));
  }
});

test('doctor：锁健康（陈旧/损坏 push.lock、orphan、全局唯一 WAKE_LOCK_UNSUPPORTED）与多 push 身份 lastWake 归因', async (t) => {
  const setup = wkiSetup(t);
  const codexHome = wkiCodexHome(setup, [wkiThreadA, wkiThreadB]);
  const fakeExe = wkiFakeExe(setup);
  const rawConfig = {
    agents: [
      { id: 'boss', role: 'coordinator', wake: { kind: 'manual-pending' } },
      {
        id: 'neko',
        role: 'executor',
        wake: {
          kind: 'codex-queue', threadId: wkiThreadA, binaryPath: fakeExe, timeoutMs: 3000, minIntervalMs: 0,
        },
      },
      {
        id: 'puma',
        role: 'executor',
        wake: {
          kind: 'codex-queue', threadId: wkiThreadB, binaryPath: fakeExe, timeoutMs: 3000, minIntervalMs: 0,
        },
      },
    ],
  };
  const { repo, stateDir, wakeDir, runDoctor } = wkiInitDoctorRepo(setup, rawConfig, codexHome);

  fs.mkdirSync(wakeDir, { recursive: true });
  const lockErrorPath = wakeI.wakeLockErrorPathFor(stateDir);
  wkiWriteJson(lockErrorPath, {
    code: 'WAKE_LOCK_UNSUPPORTED', message: 'hardlink failed', agent: 'neko', mode: 'task',
  });
  const nekoLockPath = wakeI.wakePushLockPathFor(stateDir, 'task', 'neko');
  const pumaLockPath = wakeI.wakePushLockPathFor(stateDir, 'task', 'puma');
  wkiWriteJson(nekoLockPath, { token: 'stale-token-neko', at: Date.now() - 60_000 });
  fs.writeFileSync(pumaLockPath, '{corrupt-push-lock\n', 'utf8');
  const orphanPath = path.join(wakeDir, 'task-neko.push.lock.stale.orphan-1');
  fs.writeFileSync(orphanPath, '{"orphan":true}\n', 'utf8');
  const oldTime = new Date(Date.now() - 120_000);
  fs.utimesSync(orphanPath, oldTime, oldTime);
  const lockErrorBytes = fs.readFileSync(lockErrorPath);
  const nekoLockBytes = fs.readFileSync(nekoLockPath);
  const pumaLockBytes = fs.readFileSync(pumaLockPath);
  const orphanBytes = fs.readFileSync(orphanPath);

  const now = Date.now();
  const records = [
    { notificationId: wkiNf('a'), agent: 'neko', mode: 'task', status: 'failed', rc: 1, at: now - 8000 },
    { notificationId: wkiNf('b'), agent: 'neko', mode: 'task', status: 'ok', rc: 0, at: now - 1000 },
    { notificationId: wkiNf('c'), agent: 'puma', mode: 'task', status: 'ok', rc: 0, at: now - 9000 },
    { notificationId: wkiNf('d'), agent: 'puma', mode: 'task', status: 'failed', rc: 1, at: now - 2000 },
  ];
  for (const record of records) {
    wkiWriteJson(wakeI.wakeRecordPathFor(stateDir, record.notificationId), {
      v: 1,
      notificationId: record.notificationId,
      agent: record.agent,
      mode: record.mode,
      status: record.status,
      spawnAt: record.at,
      lastSpawnAt: record.at,
      at: record.at,
      attemptId: `attempt-${record.notificationId.slice(-1)}`,
      pid: 1000,
      rc: record.rc,
      durationMs: 10,
      binaryResolved: null,
      errorCode: record.status === 'failed' ? 'WAKE_SPAWN_FAILED' : null,
    });
  }
  const wakeBefore = wkiDirState(wakeDir);
  const result = runDoctor();
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const json = wkiParse(result);
  assert.ok(json);
  assert.equal(json.summary.ok, false);

  const unsupported = wkiIssues(json, 'WAKE_LOCK_UNSUPPORTED');
  assert.equal(unsupported.length, 1, `WAKE_LOCK_UNSUPPORTED 应全局恰好 1 条：${JSON.stringify(unsupported)}`);
  assert.equal(unsupported[0].severity, 'warning');
  assert.ok(unsupported[0].detail.includes('wake-lock-error.json'));
  assert.equal((json.actionIssues ?? []).some((issue) => issue.code === 'WAKE_LOCK_UNSUPPORTED'), true);

  const staleLocks = wkiIssues(json, 'WAKE_LOCK_STALE_OR_CORRUPT');
  assert.equal(staleLocks.length, 2, JSON.stringify(staleLocks));
  assert.ok(staleLocks.every((issue) => issue.severity === 'warning'));
  const staleDetail = staleLocks.map((issue) => issue.detail).join('\n');
  assert.ok(staleDetail.includes('task-neko.push.lock'), staleDetail);
  assert.ok(staleDetail.includes('task-puma.push.lock'), staleDetail);

  const orphanNotes = wkiAuditNotes(json, 'WAKE_LOCK_ORPHAN');
  assert.equal(orphanNotes.length, 1, JSON.stringify(json.auditNotes));
  assert.equal(orphanNotes[0].severity, 'info');
  assert.ok(orphanNotes[0].detail.includes('stale.orphan-1'));
  assert.equal((json.actionIssues ?? []).some((issue) => issue.code === 'WAKE_LOCK_ORPHAN'), false,
    'WAKE_LOCK_ORPHAN 仅作 info 审计');

  assert.equal(Buffer.compare(fs.readFileSync(nekoLockPath), nekoLockBytes), 0, 'doctor 不得改写陈旧锁');
  assert.equal(Buffer.compare(fs.readFileSync(pumaLockPath), pumaLockBytes), 0, 'doctor 不得改写损坏锁');
  assert.equal(Buffer.compare(fs.readFileSync(lockErrorPath), lockErrorBytes), 0, 'doctor 不得改写锁错误标记');
  assert.equal(Buffer.compare(fs.readFileSync(orphanPath), orphanBytes), 0, 'doctor 不得删除/改写 orphan');
  assert.deepEqual(wkiDirState(wakeDir), wakeBefore, 'doctor 不得修改 wake/ 任何文件');

  const nekoEntry = wkiIdentity(json, 'task', 'neko');
  const pumaEntry = wkiIdentity(json, 'task', 'puma');
  assert.equal(nekoEntry.wake.threadIdPrefix, wkiThreadA.slice(0, 8));
  assert.equal(nekoEntry.wake.binaryReady, true);
  assert.equal(nekoEntry.wake.threadReady, true);
  assert.equal(nekoEntry.wake.lastWakeAt, now - 1000);
  assert.equal(nekoEntry.wake.lastWakeRc, 0);
  assert.equal(nekoEntry.wake.lastWakeStatus, 'ok');
  assert.equal(pumaEntry.wake.threadIdPrefix, wkiThreadB.slice(0, 8));
  assert.equal(pumaEntry.wake.binaryReady, true);
  assert.equal(pumaEntry.wake.threadReady, true);
  assert.equal(pumaEntry.wake.lastWakeAt, now - 2000);
  assert.equal(pumaEntry.wake.lastWakeRc, 1);
  assert.equal(pumaEntry.wake.lastWakeStatus, 'failed');
});

test('wake CLI：参数校验、未配置身份拒绝、空 pending、stop 标记与已 ack 状态契约', async (t) => {
  const setup = wkiSetup(t);
  const codexHome = wkiCodexHome(setup, [wkiThreadA]);
  const preload = wkiWritePreload(setup);
  const logPath = path.join(setup.root, 'cli-log.jsonl');
  const baseWake = {
    kind: 'codex-queue', threadId: wkiThreadA, binaryPath: process.execPath, timeoutMs: 3000, minIntervalMs: 0,
  };
  const rawConfig = {
    agents: [
      { id: 'boss', role: 'coordinator' },
      { id: 'neko', role: 'executor', wake: baseWake },
      { id: 'puma', role: 'executor' },
    ],
  };
  const repo = wkiMakeWakeRepo(setup, 'repo', rawConfig);
  const baseEnv = wkiIsolatedEnv(setup, codexHome);
  const preloadEnv = {
    ...baseEnv,
    NODE_OPTIONS: wkiNodeOptions(preload),
    FAKE_MODE: 'ok',
    FAKE_LOG: logPath,
  };
  const runWake = (agent, stateDir, args = [], env = preloadEnv) => {
    const cliArgs = ['wake', '--state-dir', stateDir];
    if (agent) cliArgs.push('--agent', agent);
    return wkiCli('mailbox-watch.mjs', [...cliArgs, ...args], { cwd: repo, env });
  };

  const statusForce = wkiCli('mailbox-watch.mjs', ['status', '--force'], { cwd: repo, env: baseEnv });
  assert.equal(statusForce.status, 1, statusForce.stdout + statusForce.stderr);
  assert.match(statusForce.stderr, /WATCH_BAD_ARGS/);

  const pendingForce = wkiCli('mailbox-watch.mjs', ['pending', '--force'], { cwd: repo, env: baseEnv });
  assert.equal(pendingForce.status, 1, pendingForce.stdout + pendingForce.stderr);
  assert.match(pendingForce.stderr, /WATCH_BAD_ARGS/);

  const pendingForceInline = wkiCli('mailbox-watch.mjs', ['pending', '--force=true'], { cwd: repo, env: baseEnv });
  assert.equal(pendingForceInline.status, 1, pendingForceInline.stdout + pendingForceInline.stderr);
  assert.match(pendingForceInline.stderr, /WATCH_BAD_ARGS/);

  const emptyDir0 = path.join(repo, 'scripts', '.run', 'empty-wake-puma');
  const sessionWait = runWake('puma', emptyDir0);
  assert.equal(sessionWait.status, 1, sessionWait.stdout + sessionWait.stderr);
  assert.match(sessionWait.stderr, /WAKE_NOT_CONFIGURED/);
  assert.equal(fs.existsSync(logPath), false, 'WAKE_NOT_CONFIGURED 不得触碰 runner');

  const emptyDir1 = path.join(repo, 'scripts', '.run', 'empty-wake-main');
  const mainTreeWake = runWake(null, emptyDir1);
  assert.equal(mainTreeWake.status, 1, mainTreeWake.stdout + mainTreeWake.stderr);
  assert.match(mainTreeWake.stderr, /WAKE_NOT_CONFIGURED/);
  assert.equal(fs.existsSync(logPath), false);

  const emptyDir2 = path.join(repo, 'scripts', '.run', 'empty-wake-nothing');
  const nothing = runWake('neko', emptyDir2);
  assert.equal(nothing.status, 0, nothing.stdout + nothing.stderr);
  assert.deepEqual(wkiParse(nothing), { status: 'nothing_pending' });
  assert.equal(fs.existsSync(logPath), false, 'nothing_pending 不得触碰 runner');

  const stopStateDir = path.join(repo, 'scripts', '.run', 'empty-wake-stop');
  const seeded = await wkiSeedPending({ repo, stateDir: stopStateDir, configRaw: rawConfig });
  const stopPath = path.join(stopStateDir, 'task-neko.stop');
  fs.writeFileSync(stopPath, `${new Date().toISOString()}\n`, 'utf8');
  const stopped = runWake('neko', stopStateDir);
  assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
  assert.deepEqual(wkiParse(stopped), { status: 'skipped', code: 'WAKE_STOPPED' });
  assert.equal(fs.existsSync(logPath), false, 'WAKE_STOPPED 不得触碰 runner');
  const stopAudit = fs.readFileSync(wakeI.wakeAuditPathFor(stopStateDir), 'utf8')
    .split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(stopAudit.at(-1).result, 'skipped');
  assert.equal(stopAudit.at(-1).detail, 'WAKE_STOPPED');

  fs.rmSync(stopPath, { force: true });
  await snapI.writeAcknowledgement(seeded.statePath, seeded.pendingId, 1);
  const acked = runWake('neko', stopStateDir);
  assert.equal(acked.status, 0, acked.stdout + acked.stderr);
  assert.deepEqual(wkiParse(acked), { status: 'nothing_pending' });
  assert.equal(fs.existsSync(logPath), false, '已 ack 状态不得触碰 runner');
});

test('wake CLI 手动端到端：pushed/already_pushed/throttled/--force/审计与失败/陈旧/损坏/新鲜 inflight', async (t) => {
  const setup = wkiSetup(t);
  const codexHome = wkiCodexHome(setup, [wkiThreadA]);
  const preload = wkiWritePreload(setup);
  const logPath = path.join(setup.root, 'manual-log.jsonl');
  const baseWake = {
    kind: 'codex-queue', threadId: wkiThreadA, binaryPath: process.execPath, timeoutMs: 3000, minIntervalMs: 5000,
  };
  const makeConfig = (wakeOverrides = {}) => ({
    agents: [
      { id: 'boss', role: 'coordinator' },
      { id: 'neko', role: 'executor', wake: { ...baseWake, ...wakeOverrides } },
    ],
  });
  const rawConfig = makeConfig();
  const repo = wkiMakeWakeRepo(setup, 'repo', rawConfig);
  const stateDir = path.join(repo, 'scripts', '.run', 'mailbox-watch');
  const wakeEnv = {
    ...wkiIsolatedEnv(setup, codexHome),
    NODE_OPTIONS: wkiNodeOptions(preload),
    FAKE_MODE: 'ok',
    FAKE_LOG: logPath,
  };
  const wakeCli = (args = [], envOverride = {}) => wkiCli(
    'mailbox-watch.mjs',
    ['wake', '--agent', 'neko', '--state-dir', stateDir, ...args],
    { cwd: repo, env: { ...wakeEnv, ...envOverride } },
  );
  const seeded = await wkiSeedPending({ repo, stateDir, configRaw: rawConfig });
  const pendingId = seeded.pendingId;
  const recordPath = wakeI.wakeRecordPathFor(stateDir, pendingId);
  const suppressionPath = wakeI.wakeSuppressionPathFor(stateDir, 'task', 'neko');
  fs.mkdirSync(path.dirname(suppressionPath), { recursive: true });
  fs.writeFileSync(suppressionPath, '{"version":1,"entries":[]}\n', 'utf8');
  const suppressionBytes = fs.readFileSync(suppressionPath);
  const readRecord = () => wkiReadJson(recordPath);
  const assertSuppressionUntouched = () => {
    assert.equal(fs.existsSync(suppressionPath), true);
    assert.equal(Buffer.compare(fs.readFileSync(suppressionPath), suppressionBytes), 0, '手动 wake 不得改写压制表');
  };

  const first = wakeCli();
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const firstJson = wkiParse(first);
  assert.equal(firstJson.status, 'pushed');
  assert.equal(firstJson.notificationId, pendingId);
  assert.equal(firstJson.rc, 0);
  assert.equal(typeof firstJson.durationMs, 'number');
  assert.equal(typeof firstJson.binaryResolved, 'string');
  let entries = wkiLogEntries(logPath);
  assert.equal(entries.length, 1);
  wkiAssertQueueArgv(entries[0], wkiThreadA, [
    'mailbox-watch.mjs', 'pending', '--state-dir', pendingId,
  ]);
  const recordAfterFirst = readRecord();
  assert.equal(recordAfterFirst.status, 'ok');
  assert.equal(recordAfterFirst.notificationId, pendingId);
  assert.equal(recordAfterFirst.agent, 'neko');
  assert.equal(recordAfterFirst.mode, 'task');
  assert.equal(recordAfterFirst.rc, 0);
  assert.equal(recordAfterFirst.errorCode, null);
  assert.ok(Number.isFinite(recordAfterFirst.spawnAt));
  assert.ok(Number.isFinite(recordAfterFirst.at));
  assert.equal(typeof recordAfterFirst.attemptId, 'string');
  assert.ok(recordAfterFirst.attemptId.length > 0);
  assert.ok(Number.isFinite(recordAfterFirst.durationMs));
  assertSuppressionUntouched();

  const second = wakeCli();
  assert.equal(second.status, 0, second.stdout + second.stderr);
  const secondJson = wkiParse(second);
  assert.equal(secondJson.status, 'already_pushed');
  assert.equal(secondJson.notificationId, pendingId);
  assert.equal(wkiLogEntries(logPath).length, 1, 'already_pushed 不得重复 spawn');

  const throttled = wakeCli(['--force']);
  assert.equal(throttled.status, 0, throttled.stdout + throttled.stderr);
  const throttledJson = wkiParse(throttled);
  assert.equal(throttledJson.status, 'throttled');
  assert.equal(throttledJson.reason, 'min_interval');
  assert.ok(throttledJson.retryAfterMs > 0);
  assert.equal(wkiLogEntries(logPath).length, 1, 'min_interval 节流不得 spawn');

  wkiWriteConfig(repo, makeConfig({ minIntervalMs: 0 }));
  const forced = wakeCli(['--force']);
  assert.equal(forced.status, 0, forced.stdout + forced.stderr);
  const forcedJson = wkiParse(forced);
  assert.equal(forcedJson.status, 'pushed');
  assert.equal(forcedJson.notificationId, pendingId);
  entries = wkiLogEntries(logPath);
  assert.equal(entries.length, 2, '--force 且 minIntervalMs=0 应重新推送');
  wkiAssertQueueArgv(entries[1], wkiThreadA, ['mailbox-watch.mjs', 'pending', pendingId]);
  assert.equal(readRecord().status, 'ok');
  assertSuppressionUntouched();

  const auditFile = wakeI.wakeAuditPathFor(stateDir);
  const auditLines = fs.readFileSync(auditFile, 'utf8')
    .split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  const allowedResults = new Set([
    'pushed', 'failed', 'already_pushed', 'nothing_pending', 'throttled',
    'in_progress', 'superseded', 'skipped', 'commit_deferred',
  ]);
  for (const line of auditLines) {
    assert.ok(allowedResults.has(line.result), `非法审计 result：${line.result}`);
  }
  const results = new Set(auditLines.map((line) => line.result));
  assert.ok(results.has('pushed'));
  assert.ok(results.has('already_pushed'));
  assert.ok(results.has('throttled'));
  const pushedLines = auditLines.filter((line) => line.result === 'pushed');
  assert.ok(pushedLines.length >= 2);
  for (const line of pushedLines) {
    assert.equal(line.notificationId, pendingId);
    assert.equal(line.trigger, 'manual');
    assert.ok(['manual', 'manual_force'].includes(line.triggerReason), line.triggerReason);
  }
  const throttledLine = auditLines.find((line) => line.result === 'throttled');
  assert.equal(throttledLine.detail, 'min_interval');
  assert.ok(auditLines.some((line) => line.result === 'already_pushed' && line.notificationId === pendingId));

  const baseRecord = {
    v: 1,
    notificationId: pendingId,
    agent: 'neko',
    mode: 'task',
    decisionReason: 'manual',
    attemptId: 'preset-attempt',
    pid: 4321,
    durationMs: 10,
    binaryResolved: null,
  };
  const old = Date.now() - 60_000;
  wkiWriteJson(recordPath, {
    ...baseRecord,
    status: 'failed',
    spawnAt: old,
    lastSpawnAt: old,
    at: old,
    rc: 1,
    errorCode: 'WAKE_SPAWN_FAILED',
  });
  const afterFailed = wakeCli();
  assert.equal(afterFailed.status, 0, afterFailed.stdout + afterFailed.stderr);
  assert.equal(wkiParse(afterFailed).status, 'pushed');
  assert.equal(wkiLogEntries(logPath).length, 3, '失败记录应允许不加 --force 直接重推');
  assert.equal(readRecord().status, 'ok');

  wkiWriteJson(recordPath, {
    ...baseRecord,
    status: 'inflight',
    spawnAt: Date.now() - 120_000,
    lastSpawnAt: Date.now() - 120_000,
    at: Date.now() - 120_000,
    rc: null,
    errorCode: null,
  });
  const afterStaleInflight = wakeCli();
  assert.equal(afterStaleInflight.status, 0, afterStaleInflight.stdout + afterStaleInflight.stderr);
  assert.equal(wkiParse(afterStaleInflight).status, 'pushed');
  assert.equal(wkiLogEntries(logPath).length, 4, '陈旧 inflight 应允许重推');
  assert.equal(readRecord().status, 'ok');

  fs.writeFileSync(recordPath, '{broken-record-json\n', 'utf8');
  const afterCorrupt = wakeCli();
  assert.equal(afterCorrupt.status, 0, afterCorrupt.stdout + afterCorrupt.stderr);
  assert.equal(wkiParse(afterCorrupt).status, 'pushed');
  assert.equal(wkiLogEntries(logPath).length, 5, '损坏记录应允许重推');
  assert.equal(readRecord().status, 'ok');

  wkiWriteJson(recordPath, {
    ...baseRecord,
    status: 'inflight',
    spawnAt: Date.now(),
    lastSpawnAt: Date.now(),
    at: Date.now(),
    rc: null,
    errorCode: null,
    attemptId: 'live-attempt',
  });
  const freshInflight = wakeCli();
  assert.equal(freshInflight.status, 0, freshInflight.stdout + freshInflight.stderr);
  const freshJson = wkiParse(freshInflight);
  assert.equal(freshJson.status, 'in_progress');
  assert.equal(freshJson.reason, 'inflight');
  assert.equal(freshJson.notificationId, pendingId);
  assert.equal(typeof freshJson.retryAfterMs, 'number');
  assert.equal(wkiLogEntries(logPath).length, 5, '新鲜 inflight 不得重复 spawn');
  assert.ok(wkiLogEntries(logPath).every((entry) => path.basename(entry.argv[0] || '') === 'queue'), 'preload 日志不得包含非 queue 进程');
  const stillInflight = readRecord();
  assert.equal(stillInflight.status, 'inflight');
  assert.equal(stillInflight.attemptId, 'live-attempt');
  assertSuppressionUntouched();
});

test('wake CLI 手动端到端：预检失败（binary/thread）立即返回 failed 且修好后立刻 pushed 不受节流阻挡', async (t) => {
  const setup = wkiSetup(t);
  const codexHome = wkiCodexHome(setup, [wkiThreadA]);
  const preload = wkiWritePreload(setup);
  const logPath = path.join(setup.root, 'precheck-log.jsonl');
  const baseWake = {
    kind: 'codex-queue', threadId: wkiThreadA, binaryPath: process.execPath, timeoutMs: 3000, minIntervalMs: 60_000,
  };
  const makeConfig = (wakeOverrides = {}) => ({
    agents: [
      { id: 'boss', role: 'coordinator' },
      { id: 'neko', role: 'executor', wake: { ...baseWake, ...wakeOverrides } },
    ],
  });
  const rawConfig = makeConfig();
  const repo = wkiMakeWakeRepo(setup, 'repo', rawConfig);
  const stateDir = path.join(repo, 'scripts', '.run', 'mailbox-watch');
  const wakeEnv = {
    ...wkiIsolatedEnv(setup, codexHome),
    NODE_OPTIONS: wkiNodeOptions(preload),
    FAKE_MODE: 'ok',
    FAKE_LOG: logPath,
  };
  const wakeCli = () => wkiCli(
    'mailbox-watch.mjs',
    ['wake', '--agent', 'neko', '--state-dir', stateDir],
    { cwd: repo, env: wakeEnv },
  );
  const seeded = await wkiSeedPending({ repo, stateDir, configRaw: rawConfig });
  const pendingId = seeded.pendingId;
  const recordPath = wakeI.wakeRecordPathFor(stateDir, pendingId);

  wkiWriteConfig(repo, makeConfig({ binaryPath: path.join(setup.root, 'missing-codex.exe') }));
  const missingBinary = wakeCli();
  assert.equal(missingBinary.status, 1, missingBinary.stdout + missingBinary.stderr);
  const missingJson = wkiParse(missingBinary);
  assert.equal(missingJson.status, 'failed');
  assert.equal(missingJson.code, 'WAKE_BINARY_NOT_FOUND');
  assert.equal(missingJson.notificationId, pendingId);
  assert.match(missingBinary.stderr, /watch_error=WAKE_BINARY_NOT_FOUND/);
  const missingRecord = wkiReadJson(recordPath);
  assert.equal(missingRecord.status, 'failed');
  assert.equal(missingRecord.errorCode, 'WAKE_BINARY_NOT_FOUND');
  assert.equal(missingRecord.spawnAt, null);
  assert.equal(Object.hasOwn(missingRecord, 'spawnAt'), true);
  assert.equal(fs.existsSync(logPath), false, '预检失败不得 spawn');

  wkiWriteConfig(repo, makeConfig({ threadId: wkiThreadB }));
  const missingThread = wakeCli();
  assert.equal(missingThread.status, 1, missingThread.stdout + missingThread.stderr);
  const threadJson = wkiParse(missingThread);
  assert.equal(threadJson.status, 'failed');
  assert.equal(threadJson.code, 'WAKE_THREAD_NOT_FOUND');
  assert.equal(threadJson.notificationId, pendingId);
  assert.match(missingThread.stderr, /watch_error=WAKE_THREAD_NOT_FOUND/);
  const threadRecord = wkiReadJson(recordPath);
  assert.equal(threadRecord.status, 'failed');
  assert.equal(threadRecord.errorCode, 'WAKE_THREAD_NOT_FOUND');
  assert.equal(threadRecord.spawnAt, null);
  assert.equal(fs.existsSync(logPath), false, '线程预检失败不得 spawn');

  wkiWriteConfig(repo, makeConfig());
  const fixed = wakeCli();
  assert.equal(fixed.status, 0, fixed.stdout + fixed.stderr);
  const fixedJson = wkiParse(fixed);
  assert.equal(fixedJson.status, 'pushed');
  assert.equal(fixedJson.notificationId, pendingId);
  const entries = wkiLogEntries(logPath);
  assert.equal(entries.length, 1, '修好预检后应立刻推送，不被 minIntervalMs 阻挡');
  wkiAssertQueueArgv(entries[0], wkiThreadA, ['mailbox-watch.mjs', 'pending', pendingId]);
  assert.equal(wkiReadJson(recordPath).status, 'ok');
  assert.equal(wkiReadJson(recordPath).status, 'ok');
  assert.equal(fs.existsSync(wakeI.wakeSuppressionPathFor(stateDir, 'task', 'neko')), false, '手动 wake 不得创建压制表');
});

test('wake CLI 手动端到端：spawn 失败（WAKE_SPAWN_FAILED）与超时（WAKE_TIMEOUT）写 failed 记录并释放短锁', async (t) => {
  const setup = wkiSetup(t);
  const codexHome = wkiCodexHome(setup, [wkiThreadA]);
  const preload = wkiWritePreload(setup);
  const baseWake = {
    kind: 'codex-queue', threadId: wkiThreadA, binaryPath: process.execPath, timeoutMs: 3000, minIntervalMs: 0,
  };
  const makeConfig = (wakeOverrides = {}) => ({
    agents: [
      { id: 'boss', role: 'coordinator' },
      { id: 'neko', role: 'executor', wake: { ...baseWake, ...wakeOverrides } },
    ],
  });
  const rawConfig = makeConfig();
  const repo = wkiMakeWakeRepo(setup, 'repo', rawConfig);
  const baseEnv = wkiIsolatedEnv(setup, codexHome);

  const failLog = path.join(setup.root, 'fail-log.jsonl');
  const failStateDir = path.join(repo, 'scripts', '.run', 'mailbox-fail');
  const failSeed = await wkiSeedPending({ repo, stateDir: failStateDir, configRaw: rawConfig });
  const failResult = wkiCli('mailbox-watch.mjs', [
    'wake', '--agent', 'neko', '--state-dir', failStateDir,
  ], {
    cwd: repo,
    env: { ...baseEnv, NODE_OPTIONS: wkiNodeOptions(preload), FAKE_MODE: 'fail', FAKE_LOG: failLog },
  });
  assert.equal(failResult.status, 1, failResult.stdout + failResult.stderr);
  const failJson = wkiParse(failResult);
  assert.equal(failJson.status, 'failed');
  assert.equal(failJson.code, 'WAKE_SPAWN_FAILED');
  assert.equal(failJson.notificationId, failSeed.pendingId);
  assert.equal(failJson.rc, 1);
  assert.match(failResult.stderr, /watch_error=WAKE_SPAWN_FAILED/);
  const failRecord = wkiReadJson(wakeI.wakeRecordPathFor(failStateDir, failSeed.pendingId));
  assert.equal(failRecord.status, 'failed');
  assert.equal(failRecord.errorCode, 'WAKE_SPAWN_FAILED');
  assert.equal(fs.existsSync(wakeI.wakePushLockPathFor(failStateDir, 'task', 'neko')), false, '失败后短锁必须释放');
  assert.equal(wkiLogEntries(failLog).length, 1);
  assert.equal(fs.existsSync(wakeI.wakeSuppressionPathFor(failStateDir, 'task', 'neko')), false);

  const hangLog = path.join(setup.root, 'hang-log.jsonl');
  const hangStateDir = path.join(repo, 'scripts', '.run', 'mailbox-hang');
  wkiWriteConfig(repo, makeConfig({ timeoutMs: 1000, minIntervalMs: 0 }));
  const hangSeed = await wkiSeedPending({ repo, stateDir: hangStateDir, configRaw: makeConfig({ timeoutMs: 1000, minIntervalMs: 0 }) });
  const startedAt = Date.now();
  const hangResult = wkiCli('mailbox-watch.mjs', [
    'wake', '--agent', 'neko', '--state-dir', hangStateDir,
  ], {
    cwd: repo,
    env: { ...baseEnv, NODE_OPTIONS: wkiNodeOptions(preload), FAKE_MODE: 'hang', FAKE_LOG: hangLog },
    timeout: 60_000,
  });
  const elapsedMs = Date.now() - startedAt;
  assert.equal(hangResult.status, 1, hangResult.stdout + hangResult.stderr);
  const hangJson = wkiParse(hangResult);
  assert.equal(hangJson.status, 'failed');
  assert.equal(hangJson.code, 'WAKE_TIMEOUT');
  assert.equal(hangJson.notificationId, hangSeed.pendingId);
  assert.match(hangResult.stderr, /watch_error=WAKE_TIMEOUT/);
  const hangRecord = wkiReadJson(wakeI.wakeRecordPathFor(hangStateDir, hangSeed.pendingId));
  assert.equal(hangRecord.status, 'failed');
  assert.equal(hangRecord.errorCode, 'WAKE_TIMEOUT');
  assert.equal(fs.existsSync(wakeI.wakePushLockPathFor(hangStateDir, 'task', 'neko')), false, '超时后短锁必须释放');
  assert.equal(wkiLogEntries(hangLog).length, 1);
  assert.ok(elapsedMs >= 900, `超时路径应等待约 timeoutMs：${elapsedMs}ms`);
  assert.ok(elapsedMs < 30_000, `超时路径不应耗时过久：${elapsedMs}ms`);
  assert.equal(fs.existsSync(wakeI.wakeSuppressionPathFor(hangStateDir, 'task', 'neko')), false);
});

test('wake CLI 手动端到端：并发两个手动 wake 只产生 1 次 spawn（另一个 in_progress/throttled）', async (t) => {
  const setup = wkiSetup(t);
  const codexHome = wkiCodexHome(setup, [wkiThreadA]);
  const preload = wkiWritePreload(setup);
  const logPath = path.join(setup.root, 'concurrent-log.jsonl');
  const rawConfig = {
    agents: [
      { id: 'boss', role: 'coordinator' },
      {
        id: 'neko',
        role: 'executor',
        wake: {
          kind: 'codex-queue',
          threadId: wkiThreadA,
          binaryPath: process.execPath,
          timeoutMs: 3000,
          minIntervalMs: 0,
        },
      },
    ],
  };
  const repo = wkiMakeWakeRepo(setup, 'repo', rawConfig);
  const stateDir = path.join(repo, 'scripts', '.run', 'mailbox-concurrent');
  await wkiSeedPending({ repo, stateDir, configRaw: rawConfig });
  const env = {
    ...wkiIsolatedEnv(setup, codexHome),
    NODE_OPTIONS: wkiNodeOptions(preload),
    FAKE_MODE: 'slow',
    FAKE_LOG: logPath,
  };
  const args = ['wake', '--agent', 'neko', '--state-dir', stateDir];
  const [left, right] = await Promise.all([
    wkiSpawnCliAsync('mailbox-watch.mjs', args, { cwd: repo, env }),
    wkiSpawnCliAsync('mailbox-watch.mjs', args, { cwd: repo, env }),
  ]);
  assert.equal(left.status, 0, `left: ${left.stdout}\n${left.stderr}`);
  assert.equal(right.status, 0, `right: ${right.stdout}\n${right.stderr}`);
  const leftJson = wkiParse(left);
  const rightJson = wkiParse(right);
  assert.ok(leftJson && rightJson);
  const statuses = [leftJson.status, rightJson.status];
  assert.equal(statuses.filter((status) => status === 'pushed').length, 1, JSON.stringify([leftJson, rightJson]));
  const other = statuses.find((status) => status !== 'pushed');
  assert.ok(['in_progress', 'throttled', 'already_pushed'].includes(other), JSON.stringify([leftJson, rightJson]));
  assert.equal(wkiLogEntries(logPath).length, 1, '并发手动 wake 只允许 1 次真实 spawn');
  assert.ok(wkiLogEntries(logPath).every((entry) => path.basename(entry.argv[0] || '') === 'queue'));
  const stateJson = wkiReadJson(path.join(stateDir, 'task-neko.json'));
  const pendingId = stateJson.pendingNotification.id;
  const record = wkiReadJson(wakeI.wakeRecordPathFor(stateDir, pendingId));
  assert.equal(record.status, 'ok');
  assert.equal(record.rc, 0);
  assert.equal(fs.existsSync(wakeI.wakePushLockPathFor(stateDir, 'task', 'neko')), false, '结束后短锁应释放');
  assert.equal(fs.existsSync(wakeI.wakeSuppressionPathFor(stateDir, 'task', 'neko')), false);
});

test('真实 worker 子进程端到端：推送落盘、未 ack 重投不重复 spawn、stop 后不再推送', async (t) => {
  const setup = wkiSetup(t);
  const codexHome = wkiCodexHome(setup, [wkiThreadA]);
  const preload = wkiWritePreload(setup);
  const logPath = path.join(setup.root, 'worker-log.jsonl');
  const rawConfig = {
    agents: [
      { id: 'boss', role: 'coordinator' },
      {
        id: 'neko',
        role: 'executor',
        wake: {
          kind: 'codex-queue',
          threadId: wkiThreadA,
          binaryPath: process.execPath,
          timeoutMs: 3000,
          minIntervalMs: 0,
        },
      },
    ],
  };
  const repo = wkiMakeWakeRepo(setup, 'repo', rawConfig);
  const taskDir = path.join(repo, 'agentTeamWork', 'task');
  fs.writeFileSync(path.join(taskDir, 'task-a-boss@neko.md'), '# task a\n', 'utf8');
  const stateDir = path.join(repo, 'scripts', '.run', 'mailbox-watch');
  const statePath = path.join(stateDir, 'task-neko.json');
  const workerEnv = {
    ...wkiIsolatedEnv(setup, codexHome),
    NODE_OPTIONS: wkiNodeOptions(preload),
    FAKE_MODE: 'ok',
    FAKE_LOG: logPath,
  };
  const baseArgs = [
    'run', '--mode', 'task', '--agent', 'neko', '--state-dir', stateDir,
    '--interval-ms', '100', '--ack-retry-ms', '60000', '--no-auto-rearm',
  ];
  let worker1 = null;
  let worker2 = null;
  let worker3 = null;
  try {
    worker1 = wkiSpawnWatch(setup, baseArgs, repo, workerEnv);
    const code1 = await wkiWaitExit(worker1, 20_000);
    assert.equal(code1, 0, `worker1 退出码异常：${code1}`);
    let entries = wkiLogEntries(logPath);
    assert.equal(entries.length, 1, '自动推送应恰好 spawn 1 次');
    wkiAssertQueueArgv(entries[0], wkiThreadA, [
      'mailbox-watch.mjs', 'pending', '--state-dir', '--work-root',
    ]);
    const stateAfterFirst = await snapI.readDeliveryState(statePath);
    const pendingId = stateAfterFirst.pendingNotification?.id;
    assert.ok(pendingId, 'worker 投递后应落盘 pendingNotification');
    assert.equal(entries[0].argv[4].includes(pendingId.slice(0, 8)), true, '指针文本应含本批批次前缀');
    const recordPath = wakeI.wakeRecordPathFor(stateDir, pendingId);
    assert.equal(await wkiWaitFor(() => fs.existsSync(recordPath)), true, '未写 wake 记录');
    const record = wkiReadJson(recordPath);
    assert.equal(record.status, 'ok');
    assert.equal(record.notificationId, pendingId);
    assert.equal(record.agent, 'neko');
    assert.equal(record.mode, 'task');
    assert.equal(record.rc, 0);
    assert.equal(record.errorCode, null);

    const pastState = wkiReadJson(statePath);
    assert.equal(pastState.pendingNotification.id, pendingId);
    pastState.pendingNotification.nextRetryAt = Date.now() - 1000;
    wkiWriteAtomic(statePath, `${JSON.stringify(pastState, null, 2)}\n`);
    worker2 = wkiSpawnWatch(setup, [
      'run', '--mode', 'task', '--agent', 'neko', '--state-dir', stateDir,
      '--interval-ms', '100', '--ack-retry-ms', '800', '--no-auto-rearm',
    ], repo, workerEnv);
    const code2 = await wkiWaitExit(worker2, 20_000);
    assert.equal(code2, 0, `worker2 退出码异常：${code2}`);
    await wkiSleep(300);
    entries = wkiLogEntries(logPath);
    assert.equal(entries.length, 1, '未 ack 重投（isRetry）已有记录，不得重复 spawn');
    const stateAfterRetry = wkiReadJson(statePath);
    assert.equal(stateAfterRetry.pendingNotification.id, pendingId);
    assert.ok((stateAfterRetry.pendingNotification.attempts ?? 0) >= 2, '重投应更新 attempts');
    assert.equal(wkiReadJson(recordPath).status, 'ok');

    fs.writeFileSync(path.join(taskDir, 'task-b-boss@neko.md'), '# task b\n', 'utf8');
    const stopCli = wkiCli('mailbox-watch.mjs', [
      'stop', '--agent', 'neko', '--state-dir', stateDir,
    ], { cwd: repo, env: workerEnv });
    assert.equal(stopCli.status, 0, stopCli.stdout + stopCli.stderr);
    const stopJson = wkiParse(stopCli);
    assert.equal(stopJson.status, 'stop_requested');
    assert.equal(fs.existsSync(path.join(stateDir, 'task-neko.stop')), true);
    const auditBefore = fs.readFileSync(wakeI.wakeAuditPathFor(stateDir), 'utf8');
    const stateBefore = fs.readFileSync(statePath, 'utf8');

    worker3 = wkiSpawnWatch(setup, baseArgs, repo, workerEnv);
    const code3 = await wkiWaitExit(worker3, 15_000);
    assert.equal(code3, 0, `stop 后 worker 应直接退出：${code3}`);
    entries = wkiLogEntries(logPath);
    assert.equal(entries.length, 1, 'stop 后 worker 不得推送新任务');
    assert.equal(fs.readFileSync(statePath, 'utf8'), stateBefore, 'stop 后不得改写状态产生新 pending');
    assert.equal(fs.readFileSync(wakeI.wakeAuditPathFor(stateDir), 'utf8'), auditBefore, 'stop 后不得追加推送审计');
    assert.equal(fs.existsSync(wakeI.wakePushLockPathFor(stateDir, 'task', 'neko')), false);
  } finally {
    await wkiStopWorker(worker1, path.join(stateDir, 'task-neko.stop'));
    await wkiStopWorker(worker2, path.join(stateDir, 'task-neko.stop'));
    await wkiStopWorker(worker3, path.join(stateDir, 'task-neko.stop'));
  }
});

function wkaMonitorSlice(section) {
  const start = section.indexOf('### 监控布防');
  const end = section.indexOf('### 任务与交付');
  assert.ok(start >= 0 && end > start, '缺少 监控布防 小节边界');
  return section.slice(start, end);
}

test('init 分层确定性：computeWakePlan 与 agentsSection 跨机非类别字段无关、小节跨机逐字节一致', () => {
  const t1 = '3f2a9c1e-5b7d-4e2f-9a1b-2c3d4e5f6a7b';
  const t2 = '4a1b2c3d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
  const tRemote = '01a2cb88-d06a-7960-8b8c-864dbeaf6afd';
  const answers = { coordinator: 'boss', host: 'host-a' };
  const scriptRel = 'scripts/agentTeamWork';
  const roadmap = { designDir: 'design', file: 'design/roadmap.md', milestonesDir: 'design/milestones' };

  const c1 = {
    machines: [
      { id: 'm-alpha-xyz', agents: [{ id: 'boss', role: 'coordinator', wake: { kind: 'session-wait' } }, { id: 'codex', role: 'executor', wake: { kind: 'codex-queue', threadId: t1 } }] },
      { id: 'm-remote', agents: [{ id: 'rem', role: 'executor', host: 'h2', title: '旧标题', wake: { kind: 'manual-pending' } }] },
    ],
  };
  const c2 = {
    machines: [
      { id: 'm-alpha-xyz', agents: [{ id: 'boss', role: 'coordinator' }, { id: 'codex', role: 'executor', wake: { kind: 'codex-queue', threadId: t2 } }] },
      { id: 'm-remote', agents: [{ id: 'rem', role: 'executor', host: 'h2', title: '新标题', wake: { kind: 'manual-pending' } }] },
    ],
  };
  assert.deepEqual(computeWakePlan(c1), computeWakePlan(c2));
  assert.deepEqual(computeWakePlan(c1), { hasPush: true, hasManual: true });
  const s1 = agentsSection(answers, scriptRel, 'agentTeamWork/m-alpha-xyz', 'm-alpha-xyz', roadmap, computeWakePlan(c1));
  const s2 = agentsSection(answers, scriptRel, 'agentTeamWork/m-alpha-xyz', 'm-alpha-xyz', roadmap, computeWakePlan(c2));
  assert.equal(typeof s1, 'string');
  assert.ok(s1.length > 500);
  assert.equal(s1, s2, '只改其它机器段非类别字段与同类别 threadId/session-wait 写法，分层受管段必须逐字节相同');

  const cPlain = {
    machines: [
      { id: 'm-alpha-xyz', agents: [{ id: 'boss', role: 'coordinator' }, { id: 'codex', role: 'executor' }] },
      { id: 'm-remote', agents: [{ id: 'rem', role: 'executor', host: 'h2' }] },
    ],
  };
  const machineA1 = 'm-alpha-xyz';
  const machineB1 = 'm-beta-xyz';
  const beforeA = agentsSection(answers, scriptRel, `agentTeamWork/${machineA1}`, machineA1, roadmap, computeWakePlan(cPlain));
  const beforeB = agentsSection(answers, scriptRel, `agentTeamWork/${machineB1}`, machineB1, roadmap, computeWakePlan(cPlain));
  const cPushRemote = JSON.parse(JSON.stringify(cPlain));
  cPushRemote.machines[1].agents[0].wake = { kind: 'codex-queue', threadId: tRemote };
  const afterA = agentsSection(answers, scriptRel, `agentTeamWork/${machineA1}`, machineA1, roadmap, computeWakePlan(cPushRemote));
  const afterB = agentsSection(answers, scriptRel, `agentTeamWork/${machineB1}`, machineB1, roadmap, computeWakePlan(cPushRemote));
  assert.ok(!wkaMonitorSlice(beforeA).includes('push/manual 不挂 wait'));
  const monA = wkaMonitorSlice(afterA);
  const monB = wkaMonitorSlice(afterB);
  assert.ok(monA.includes('push/manual 不挂 wait'));
  assert.equal(monA, monB, '远端段新增 codex-queue 后两台机器的监控布防小节须同步变为逐字节相同的分层文案');
  assert.ok(!monA.includes('m-alpha-xyz') && !monA.includes('m-beta-xyz') && !monA.includes(`agentTeamWork/${machineA1}`));
});

test('init 分层预算矩阵：push/manual × flat/联邦 × roadmap 全组合过 ≤50行/≤4500B 与关键子串，全 false 与旧块一致', () => {
  const scriptRel = 'vendor/atw-pkg';
  const plans = [
    { hasPush: false, hasManual: false },
    { hasPush: true, hasManual: false },
    { hasPush: false, hasManual: true },
    { hasPush: true, hasManual: true },
  ];
  const longId = `mac-${'1'.repeat(32)}`;
  for (const { machineId, host } of [
    { machineId: null, host: 'host-a' },
    { machineId: 'm-alpha-xyz', host: 'host-a' },
    { machineId: longId, host: `Mac-${'1'.repeat(32)}.local` },
  ]) {
    const answers = { coordinator: 'boss', host };
    const scopeRel = machineId ? `custom-scope-q9/${machineId}` : 'custom-scope-q9';
    for (const roadmap of [null, { designDir: '.', file: 'roadmap.md', milestonesDir: 'milestones' }, { designDir: 'docs/design', file: 'docs/design/roadmap.md', milestonesDir: 'docs/design/ms' }]) {
      for (const wakePlan of plans) {
        const section = agentsSection(answers, scriptRel, scopeRel, machineId, roadmap, wakePlan);
        if (wakePlan.hasPush || wakePlan.hasManual || machineId !== longId) {
          assertConciseAgentsSection(section);
        } else {
          for (const heading of ['### 角色与信箱', '### 监控布防', '### 任务与交付', '### 工作树、路线与门禁']) {
            assert.ok(section.includes(heading));
          }
        }
        const managed = section.slice(section.indexOf('<!-- agentTeamWork:START -->'), section.indexOf('<!-- agentTeamWork:END -->') + '<!-- agentTeamWork:END -->'.length);
        if (wakePlan.hasPush || wakePlan.hasManual) {
          assert.ok(managed.includes('push/manual 不挂 wait'));
          assert.ok(managed.includes('WATCH_WAIT_NOT_EXPECTED'));
          assert.ok(managed.includes('nextAfterSequence'));
          assert.ok(managed.includes('already_acknowledged'));
          assert.ok(managed.includes('wake --agent'));
          const mon = wkaMonitorSlice(managed);
          assert.ok(!mon.includes('modeLabel') && !mon.includes('statusHint'));
          if (machineId) assert.ok(!mon.includes(machineId));
          assert.ok(!mon.includes(scopeRel));
        } else {
          assert.equal(section, agentsSection(answers, scriptRel, scopeRel, machineId, roadmap), '默认第 6 参必须与全 false 显式传入逐字节一致');
          assert.ok(!managed.includes('push/manual 不挂 wait'));
          assert.ok(managed.includes('自动模式（默认）闭环 = 常驻 worker（ensure）+ 当前会话受跟踪 wait。'));
        }
      }
    }
  }
});

test('init CLI：重跑保留 wake、修改 wake 更新分层 AGENTS 与 nextSteps，移除 wake 恢复非分层受管段', (t) => {
  const root = tempDir(t, 'atw-wake-init-');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'master']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# wake init\n', 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const argsYes = (extra = []) => ['--yes', '--dir', repo, '--coordinator', 'boss', '--executor', 'neko', '--machine', 'mac-node', '--host', 'test-mac-host', ...extra];
  const init1 = runCli('init.mjs', argsYes(), { cwd: repo });
  assert.equal(init1.status, 0, `${init1.stdout}\n${init1.stderr}`);
  const configPath = path.join(repo, 'teamwork.config.json');
  const findNeko = (cfg) => (cfg.agents ?? cfg.machines.flatMap((m) => m.agents)).find((item) => item.id === 'neko');
  const rawConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const neko = findNeko(rawConfig);
  assert.ok(neko && neko.role === 'executor');
  const threadId = '3f2a9c1e-5b7d-4e2f-9a1b-2c3d4e5f6a7b';
  neko.wake = { kind: 'codex-queue', threadId };
  writeJson(configPath, rawConfig);

  const init2 = runCli('init.mjs', argsYes(['--force']), { cwd: repo });
  assert.equal(init2.status, 0, `${init2.stdout}\n${init2.stderr}`);
  const afterCfg = findNeko(JSON.parse(fs.readFileSync(configPath, 'utf8')));
  assert.equal(afterCfg.wake.kind, 'codex-queue');
  assert.equal(afterCfg.wake.threadId, threadId, 'init 重跑必须保留名册 wake 字段');
  const agentsPath = path.join(repo, 'AGENTS.md');
  const agentsText1 = fs.readFileSync(agentsPath, 'utf8');
  assert.ok(agentsText1.includes('push/manual 不挂 wait'), '配置 codex-queue 后 AGENTS 受管段须更新为分层布防');
  assert.ok(assertConciseAgentsSection(agentsText1));
  const out2 = JSON.parse(init2.stdout);
  const nextSteps2 = out2.nextSteps ?? out2.plan?.nextActions;
  assert.ok(Array.isArray(nextSteps2), JSON.stringify(Object.keys(out2)));
  assert.ok(nextSteps2.some((line) => line.includes('队列推送唤醒')), JSON.stringify(nextSteps2));

  const manualCfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  findNeko(manualCfg).wake = { kind: 'manual-pending' };
  writeJson(configPath, manualCfg);
  const init3 = runCli('init.mjs', argsYes(['--force']), { cwd: repo });
  assert.equal(init3.status, 0, `${init3.stdout}\n${init3.stderr}`);
  assert.equal(findNeko(JSON.parse(fs.readFileSync(configPath, 'utf8'))).wake.kind, 'manual-pending');
  const agentsText2 = fs.readFileSync(agentsPath, 'utf8');
  assert.ok(agentsText2.includes('push/manual 不挂 wait'));
  assert.ok(JSON.parse(init3.stdout).nextSteps.some((line) => line.includes('manual-pending 成员')));

  const noWakeCfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  delete findNeko(noWakeCfg).wake;
  writeJson(configPath, noWakeCfg);
  const init4 = runCli('init.mjs', argsYes(['--force']), { cwd: repo });
  assert.equal(init4.status, 0, `${init4.stdout}\n${init4.stderr}`);
  const agentsText3 = fs.readFileSync(agentsPath, 'utf8');
  assert.ok(!agentsText3.includes('push/manual 不挂 wait'), '移除全部 push/manual 后受管段应回到默认 session-wait 文案');
  assert.ok(assertConciseAgentsSection(agentsText3));
});

const waiRepoRoot = repoRoot;
const waiScriptsDir = path.join(waiRepoRoot, 'scripts');
const waiGcKeys = [
  'apply', 'candidates', 'command', 'failed', 'recordsPresent', 'removed',
  'removedFiles', 'removedWakeRecords', 'skippedCount', 'skippedReasons', 'wouldRemove',
];

function waiSleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function waiSetup(t) {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), 'atw-phasea-i-'));
  let root = raw;
  try { root = fs.realpathSync.native(raw); } catch { root = raw; }
  const children = new Set();
  t.after(async () => {
    for (const child of [...children]) {
      if (!child || child.exitCode !== null || child.signalCode !== null) continue;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      await Promise.race([
        new Promise((resolve) => child.once('exit', resolve)),
        waiSleep(3000),
      ]);
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  });
  const track = (child) => {
    if (!child) return child;
    children.add(child);
    child.once('exit', () => { children.delete(child); });
    return child;
  };
  return { root, track };
}

function waiGit(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
    env: {
      ...process.env,
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_0: 'user.email',
      GIT_CONFIG_VALUE_0: 'phase-a@test',
      GIT_CONFIG_KEY_1: 'user.name',
      GIT_CONFIG_VALUE_1: 'phase-a',
      GIT_CONFIG_KEY_2: 'maintenance.auto',
      GIT_CONFIG_VALUE_2: 'false',
    },
  });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr ?? result.error?.message}`);
  return (result.stdout ?? '').trim();
}

function waiInitGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  waiGit(dir, ['init', '-q', '-b', 'master']);
  return dir;
}

function waiWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function waiReadJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function waiEnv(extra = {}) {
  return {
    ...process.env,
    TEAMWORK_CONFIG: '',
    TEAMWORK_AGENT: '',
    TEAMWORK_HOST: '',
    TEAMWORK_WATCH_NO_REARM: '1',
    ...extra,
  };
}

function waiCli(script, args, options = {}) {
  const scriptPath = path.isAbsolute(script) ? script : path.join(waiScriptsDir, script);
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: options.cwd ?? waiRepoRoot,
    env: waiEnv(options.env ?? {}),
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeout ?? 120_000,
    maxBuffer: 32 * 1024 * 1024,
  });
}

function waiParse(result) {
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

function waiSnapshotTree(root) {
  const entries = {};
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (entry.name === '.git') continue;
      if (entry.isDirectory()) {
        entries[`${rel}/`] = 'dir';
        walk(full);
      } else if (entry.isFile()) {
        entries[rel] = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      } else {
        entries[rel] = 'other';
      }
    }
  };
  walk(root);
  return entries;
}

function waiDirState(dir) {
  if (!fs.existsSync(dir)) return { exists: false, entries: [] };
  const entries = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        entries.push(`${rel}/`);
        walk(full);
      } else {
        const stat = fs.statSync(full);
        entries.push(`${rel}|${stat.size}|${stat.mtimeMs}`);
      }
    }
  };
  walk(dir);
  entries.sort();
  return { exists: true, entries };
}

function waiSetMtime(file, ageMs) {
  const when = new Date(Date.now() - ageMs);
  fs.utimesSync(file, when, when);
}

function waiTouch(file) {
  const now = new Date();
  fs.utimesSync(file, now, now);
}

function waiDeadPid() {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const probe = spawnSync(process.execPath, ['-e', 'process.exit(0)'], {
      encoding: 'utf8', windowsHide: true, timeout: 30_000,
    });
    const pid = probe.pid;
    assert.ok(Number.isSafeInteger(pid) && pid > 0, `无法获得已退出子进程 pid：${probe.error?.message ?? ''}`);
    let alive = true;
    try { process.kill(pid, 0); } catch (error) { alive = error.code !== 'ESRCH'; }
    if (!alive) return pid;
  }
  throw new Error('无法获取确认 ESRCH 的死 pid');
}

function waiNf(ch) {
  return `nf-${ch.repeat(20)}`;
}

function waiUuid(seed) {
  return `11111111-2222-4333-8444-${String(seed).padStart(12, '0')}`;
}

function waiLockRecord(pid, token, mode = 'task', agent = 'neko') {
  return {
    pid,
    startedAt: Date.now() - 3_600_000,
    mode,
    agent,
    token,
    hostname: 'phase-a-host',
  };
}

function waiDeliveryState(pendingId, sequence = 1) {
  return {
    version: 2,
    scope: 'task:neko',
    notifiedSnapshot: { chains: {}, notices: {} },
    pendingNotification: {
      id: pendingId,
      sequence,
      events: [],
      nextRetryAt: Date.now() + 600_000,
      firstNotifiedAt: new Date().toISOString(),
      attempts: 0,
    },
    sequence,
    notificationHistory: [],
    acknowledgedNotifications: [],
    acknowledgementHistory: [],
  };
}

function waiMakeRepo(setup, name, rawConfig = null) {
  const repo = path.join(setup.root, name);
  waiInitGitRepo(repo);
  fs.writeFileSync(path.join(repo, 'README.md'), `# ${name}\n`, 'utf8');
  if (rawConfig !== null) waiWriteJson(path.join(repo, 'teamwork.config.json'), rawConfig);
  waiGit(repo, ['add', '-A']);
  waiGit(repo, ['commit', '-q', '-m', 'init']);
  return repo;
}

function waiManagedSlice(text) {
  const startMarker = '<!-- agentTeamWork:START -->';
  const endMarker = '<!-- agentTeamWork:END -->';
  const start = text.indexOf(startMarker);
  const end = text.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, 'AGENTS 受管段标记不完整');
  return text.slice(start, end + endMarker.length);
}

function waiAssertConciseAgentsSection(text) {
  const managed = waiManagedSlice(text);
  const lines = managed.split(/\r?\n/).length;
  const bytes = Buffer.byteLength(managed, 'utf8');
  assert.ok(lines <= 50, `AGENTS 受管段应保持简洁：${lines} 行`);
  assert.ok(bytes <= 4500, `AGENTS 受管段应保持简洁：${bytes} 字节`);
  for (const heading of ['### 角色与信箱', '### 监控布防', '### 任务与交付', '### 工作树、路线与门禁']) {
    assert.ok(managed.includes(heading), `AGENTS 缺少清晰分节：${heading}`);
  }
  return managed;
}

async function waiSeedPending({ repo, stateDir, rawConfig, agent = 'neko' }) {
  const taskDir = path.join(repo, 'agentTeamWork', 'task');
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(taskDir, `task-live-boss@${agent}.md`), '# live task\n', 'utf8');
  const config = cfgI2.validateTeamworkConfig(rawConfig);
  const machine = cfgI2.machineForHost(config, {});
  const mailboxRoot = path.join(repo, cfgI2.mailboxScopeDir(config, machine));
  const delivery = await watchI2.scanMailboxOnce({
    mode: 'task',
    agent,
    mailboxRoot,
    stateDir,
    config,
    machine,
    ackRetryMs: 60_000,
  });
  assert.ok(delivery, 'waiSeedPending：scanMailboxOnce 未返回投递事件');
  await delivery.confirm({ requireAck: true });
  const statePath = path.join(stateDir, `task-${agent}.json`);
  const state = await snapI2.readDeliveryState(statePath);
  assert.ok(state.pendingNotification?.id, 'waiSeedPending：状态缺少 pendingNotification');
  return { state, statePath, pending: state.pendingNotification, pendingId: state.pendingNotification.id };
}

test('gc 完整闭环：参数守卫零写盘、精简上下文、B 类锁隔离矩阵与 C 类 records 防误配', (t) => {
  const setup = waiSetup(t);
  const config = { agents: [{ id: 'boss', role: 'coordinator' }, { id: 'neko', role: 'executor' }] };
  const repo = waiMakeRepo(setup, 'gc-repo', config);
  const stateDir = path.join(setup.root, 'state-c');
  const recordsDir = path.join(stateDir, 'wake', 'records');
  fs.mkdirSync(recordsDir, { recursive: true });

  const livePid = process.pid;
  const deadPid = waiDeadPid();
  const oldAt = Date.now() - 8 * 24 * 3600 * 1000;
  const pendingId = waiNf('1');
  const oldIds = [waiNf('2'), waiNf('3')];
  const recentId = waiNf('4');

  const writeFileAt = (rel, content) => {
    const file = path.join(stateDir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : `${JSON.stringify(content)}\n`, 'utf8');
    return file;
  };

  // 合法 delivery state（pending 保护）＋ schema 不同的 wait-lease / wait-presence 诱饵
  writeFileAt('task-neko.json', waiDeliveryState(pendingId));
  const leaseDecoy = writeFileAt('task-neko.wait-lease.json', {
    pid: livePid, token: 'lease-decoy', mode: 'task', agent: 'neko', afterSequence: 0, updatedAt: Date.now(),
  });
  const presenceDecoy = writeFileAt(`task-neko.wait-presence.${livePid}.json`, {
    pid: livePid, agent: 'neko', mode: 'task', startedAt: Date.now() - 1000, afterSequence: 0, updatedAt: Date.now(),
  });
  // A 类补充：死 pid 的正式 presence 文件（无年龄门槛即候选）
  const presenceRel = `report-boss.wait-presence.${deadPid}.json`;
  writeFileAt(presenceRel, {
    pid: deadPid, agent: 'boss', mode: 'report', startedAt: Date.now() - 120_000, afterSequence: 0, updatedAt: Date.now() - 120_000,
  });

  // wake/records：2 条超 7 天未保护 + 1 条受 pending 保护（超 7 天）+ 1 条新近未保护
  const writeRecord = (id, at, status = 'skip') => {
    fs.writeFileSync(
      wakeI2.wakeRecordPathFor(stateDir, id),
      `${JSON.stringify({ v: 1, notificationId: id, agent: 'neko', mode: 'task', status, at }, null, 2)}\n`,
      'utf8',
    );
  };
  writeRecord(oldIds[0], oldAt, 'skip');
  writeRecord(oldIds[1], oldAt, 'failed');
  writeRecord(pendingId, oldAt, 'skip');
  writeRecord(recentId, Date.now(), 'skip');

  // B 类矩阵（stateDir 根 worker 隔离副本 + wake/ push 隔离副本）；root_lock_present 用独立身份
  // report-boss 的根锁，避免与 task-neko 候选的根锁（不存在）互相干扰。
  const staleOkRel = `task-neko.lock.stale.${waiUuid(4)}.tokok`;
  const staleAliveRel = `task-neko.lock.stale.${waiUuid(1)}.tokalive`;
  const staleRootRel = `report-boss.lock.stale.${waiUuid(2)}.tokroot`;
  const staleRecentRel = `task-neko.lock.stale.${waiUuid(3)}.tokrecent`;
  const releaseBadJsonRel = 'task-neko.lock.release.tokinvalid';
  const releaseBadPidRel = 'task-neko.lock.release.tokbadpid';
  const rootLockRel = 'report-boss.lock';
  const pushOkRel = `wake/task-neko.push.lock.stale.${waiUuid(5)}`;
  const reclaimLeaseRel = `task-neko.wait-lease.json.reclaim.${livePid}.${waiUuid(6)}`;
  const reclaimLockRel = 'task-neko.lock.reclaim.tokreclaim';

  waiSetMtime(writeFileAt(staleAliveRel, waiLockRecord(livePid, 'tokalive')), 30 * 60_000);
  waiSetMtime(writeFileAt(staleRootRel, waiLockRecord(deadPid, 'tokroot', 'report', 'boss')), 30 * 60_000);
  waiSetMtime(writeFileAt(rootLockRel, waiLockRecord(livePid, 'rootlock', 'report', 'boss')), 30 * 60_000);
  writeFileAt(staleRecentRel, waiLockRecord(deadPid, 'tokrecent'));
  writeFileAt(releaseBadJsonRel, '{bad');
  writeFileAt(releaseBadPidRel, { token: 'tokbadpid', pid: -3 });
  waiSetMtime(writeFileAt(staleOkRel, waiLockRecord(deadPid, 'tokok')), 20 * 60_000);
  waiSetMtime(writeFileAt(pushOkRel, waiLockRecord(deadPid, 'tokpush')), 20 * 60_000);
  waiSetMtime(writeFileAt(reclaimLeaseRel, waiLockRecord(deadPid, 'tokreclaim')), 30 * 60_000);
  waiSetMtime(writeFileAt(reclaimLockRel, waiLockRecord(deadPid, 'tokreclaim')), 30 * 60_000);

  const waiGc = (args) => waiCli('mailbox-watch.mjs', ['gc', ...args], { cwd: repo });
  const beforeState = waiDirState(stateDir);
  const beforeRepo = waiSnapshotTree(repo);
  const beforeRoot = waiDirState(setup.root);

  // 1) 参数守卫：空 state-dir / config / 半对 mode-agent / 非法 agent / --apply 赋值 / 非 gc 子命令
  for (const [label, args] of [
    ['gc --state-dir=', ['--state-dir=']],
    ['gc --state-dir ""', ['--state-dir', '']],
    ['gc --config=', ['--config=']],
    ['gc --mode task（缺 --agent）', ['--mode', 'task', '--state-dir', stateDir]],
    ['gc --mode task --agent 非法', ['--mode', 'task', '--agent', 'Neko_Bad', '--state-dir', stateDir]],
    ['gc --apply=true', ['--apply=true', '--state-dir', stateDir]],
  ]) {
    const result = waiGc(args);
    assert.equal(result.status, 1, `${label} 应 exit 1：${result.stdout}${result.stderr}`);
    assert.ok(result.stderr.includes('WATCH_BAD_ARGS'), `${label} 缺 WATCH_BAD_ARGS：${result.stderr}`);
  }
  const statusApply = waiCli('mailbox-watch.mjs', ['status', '--apply'], { cwd: repo });
  assert.equal(statusApply.status, 1, statusApply.stdout + statusApply.stderr);
  assert.ok(statusApply.stderr.includes('WATCH_BAD_ARGS'), statusApply.stderr);
  assert.deepEqual(waiDirState(setup.root), beforeRoot, '参数守卫阶段临时目录必须零写盘（含 mtime）');
  assert.deepEqual(waiDirState(stateDir), beforeState, '参数守卫阶段必须零写盘、零删除');
  assert.deepEqual(waiSnapshotTree(repo), beforeRepo, '参数守卫阶段不得改动仓库');

  // 2) dry-run：主树 cwd、不传 --agent、无身份文件
  const dry = waiGc(['--state-dir', stateDir]);
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  const dryJson = waiParse(dry);
  assert.ok(dryJson, dry.stdout);
  assert.deepEqual(Object.keys(dryJson).sort(), waiGcKeys, 'gc 输出字段集合必须与 §3.4.2 完全一致');
  assert.equal(dryJson.command, 'gc');
  assert.equal(dryJson.apply, false);
  assert.equal(dryJson.removed, 0);
  assert.deepEqual(dryJson.removedFiles, []);
  assert.equal(dryJson.removedWakeRecords, 0);
  const expectedCandidates = [presenceRel, staleOkRel, pushOkRel].sort((a, b) => a.localeCompare(b));
  assert.deepEqual(dryJson.candidates, expectedCandidates, JSON.stringify(dryJson));
  assert.equal(dryJson.wouldRemove, dryJson.candidates.length);
  assert.equal(dryJson.recordsPresent, 4);
  assert.deepEqual(dryJson.skippedReasons, {
    pid_alive_or_unknown: 1, root_lock_present: 1, too_recent: 1, invalid_record: 2,
  });
  assert.equal(dryJson.skippedCount, Object.values(dryJson.skippedReasons).reduce((a, b) => a + b, 0));
  assert.equal(dryJson.skippedCount, 5);
  assert.equal('state_unreadable' in dryJson.skippedReasons, false);
  assert.deepEqual(dryJson.failed, []);
  assert.deepEqual(waiDirState(stateDir), beforeState, 'dry-run 必须零写盘（字节与 mtime 完全一致）');
  assert.deepEqual(waiSnapshotTree(repo), beforeRepo, 'dry-run 不得改动仓库');
  for (const rel of expectedCandidates) {
    assert.equal(fs.existsSync(path.join(stateDir, rel)), true, `dry-run 不得删除候选：${rel}`);
  }

  // 3) --apply：A+B 删除，C 类按保护清理 records，诱饵/跳过项/被保护记录保留
  const applied = waiGc(['--state-dir', stateDir, '--apply']);
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  const appliedJson = waiParse(applied);
  assert.ok(appliedJson, applied.stdout);
  assert.deepEqual(Object.keys(appliedJson).sort(), waiGcKeys);
  assert.equal(appliedJson.apply, true);
  assert.deepEqual(appliedJson.candidates, dryJson.candidates, '--apply 的 candidates 为执行前评估候选');
  assert.equal(appliedJson.wouldRemove, appliedJson.candidates.length);
  assert.equal(appliedJson.removed, 3);
  assert.equal(appliedJson.removed, appliedJson.removedFiles.length);
  assert.deepEqual(appliedJson.removedFiles, expectedCandidates);
  assert.equal(appliedJson.removedWakeRecords, 2, 'C 类只能删超 7 天未保护的 2 条 records');
  assert.equal('state_unreadable' in appliedJson.skippedReasons, false, 'schema 不同的诱饵不得触发 state_unreadable');
  assert.deepEqual(appliedJson.skippedReasons, dryJson.skippedReasons);
  assert.equal(appliedJson.skippedCount, 5);
  assert.deepEqual(appliedJson.failed, []);
  assert.equal(appliedJson.recordsPresent, 4);
  for (const rel of expectedCandidates) {
    assert.equal(fs.existsSync(path.join(stateDir, rel)), false, `--apply 应删除候选：${rel}`);
  }
  for (const rel of [
    staleAliveRel, staleRootRel, staleRecentRel, releaseBadJsonRel, releaseBadPidRel, rootLockRel,
    reclaimLeaseRel, reclaimLockRel, 'task-neko.json', 'task-neko.wait-lease.json',
    `task-neko.wait-presence.${livePid}.json`,
  ]) {
    assert.equal(fs.existsSync(path.join(stateDir, rel)), true, `不得触碰：${rel}`);
  }
  assert.equal(fs.existsSync(leaseDecoy), true);
  assert.equal(fs.existsSync(presenceDecoy), true);
  assert.deepEqual(
    fs.readdirSync(recordsDir).sort(),
    [`${pendingId}.json`, `${recentId}.json`].sort(),
    '受 pending 保护的旧记录与新记录必须保留',
  );

  // 4) 真正 delivery state 损坏：整体跳过 C 类（state_unreadable），records 零删除，A/B 照常
  const stateDir2 = path.join(setup.root, 'state-corrupt');
  fs.mkdirSync(path.join(stateDir2, 'wake', 'records'), { recursive: true });
  fs.writeFileSync(path.join(stateDir2, 'task-neko.json'), '{bad', 'utf8');
  const corruptRecordId = waiNf('9');
  fs.writeFileSync(
    wakeI2.wakeRecordPathFor(stateDir2, corruptRecordId),
    `${JSON.stringify({ v: 1, notificationId: corruptRecordId, agent: 'neko', mode: 'task', status: 'skip', at: oldAt }, null, 2)}\n`,
    'utf8',
  );
  const pushOk2Rel = `wake/task-neko.push.lock.stale.${waiUuid(7)}`;
  const pushOk2File = path.join(stateDir2, ...pushOk2Rel.split('/'));
  fs.writeFileSync(pushOk2File, JSON.stringify(waiLockRecord(deadPid, 'tokpush2')), 'utf8');
  waiSetMtime(pushOk2File, 20 * 60_000);
  const applied2 = waiGc(['--state-dir', stateDir2, '--apply']);
  assert.equal(applied2.status, 0, applied2.stdout + applied2.stderr);
  const applied2Json = waiParse(applied2);
  assert.ok(applied2Json, applied2.stdout);
  assert.deepEqual(Object.keys(applied2Json).sort(), waiGcKeys);
  assert.equal(applied2Json.skippedReasons.state_unreadable, 1);
  assert.deepEqual(Object.keys(applied2Json.skippedReasons), ['state_unreadable']);
  assert.equal(applied2Json.skippedCount, 1);
  assert.equal(applied2Json.removedWakeRecords, 0, 'state 不可读时必须整体跳过 C 类');
  assert.equal(applied2Json.recordsPresent, 1);
  assert.deepEqual(applied2Json.removedFiles, [pushOk2Rel]);
  assert.equal(applied2Json.removed, 1);
  assert.equal(fs.existsSync(wakeI2.wakeRecordPathFor(stateDir2, corruptRecordId)), true, 'records 必须零删除');
  assert.equal(fs.existsSync(path.join(stateDir2, 'task-neko.json')), true);
});

test('doctor --compact 与 WATCH_LOCK_ISOLATE_ORPHAN 端到端：只读、折叠文案、gc 清理闭环', (t) => {
  const setup = waiSetup(t);
  const repo = path.join(setup.root, 'doctor-repo');
  fs.mkdirSync(repo, { recursive: true });
  waiGit(repo, ['init', '-q', '-b', 'master']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# doctor phase-a\n', 'utf8');
  waiGit(repo, ['add', '-A']);
  waiGit(repo, ['commit', '-q', '-m', 'init']);
  const init = waiCli('init.mjs', ['--yes', '--dir', repo, '--coordinator', 'boss', '--executor', 'neko'], { cwd: repo });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  waiWriteJson(path.join(repo, 'teamwork.config.json'), {
    agents: [{ id: 'boss', role: 'coordinator' }, { id: 'neko', role: 'executor' }],
    stateDir: 'scripts/.run',
  });

  const mailbox = path.join(repo, 'agentTeamWork');
  fs.mkdirSync(path.join(mailbox, 'task', 'archive'), { recursive: true });
  fs.mkdirSync(path.join(mailbox, 'report', 'archive'), { recursive: true });
  fs.writeFileSync(path.join(mailbox, 'task', 'task-live-boss@neko.md'), '# live task\n', 'utf8');
  fs.writeFileSync(path.join(mailbox, 'task', 'archive', 'task-archive-only-boss@neko.md'), '# archived task\n', 'utf8');
  fs.writeFileSync(path.join(mailbox, 'report', 'archive', 'report-archive-only-neko@boss.md'), '# archived report\n', 'utf8');
  fs.writeFileSync(path.join(mailbox, 'task', 'archive', 'not-a-mailbox-file.md'), '# noise\n', 'utf8');

  const doctorPath = path.join(repo, 'scripts', 'agentTeamWork', 'scripts', 'doctor.mjs');
  const stateDir = path.join(repo, 'scripts', '.run', 'mailbox-watch');
  fs.mkdirSync(stateDir, { recursive: true });
  const deadPid = waiDeadPid();
  const staleRel = `task-neko.lock.stale.${waiUuid(8)}.tokenstale`;
  const releaseRel = 'report-boss.lock.release.tokenrelease';
  const staleFile = path.join(stateDir, staleRel);
  const releaseFile = path.join(stateDir, releaseRel);
  fs.writeFileSync(staleFile, `${JSON.stringify(waiLockRecord(deadPid, 'tokenstale', 'task', 'neko'))}\n`, 'utf8');
  fs.writeFileSync(releaseFile, `${JSON.stringify(waiLockRecord(deadPid, 'tokenrelease', 'report', 'boss'))}\n`, 'utf8');
  waiSetMtime(staleFile, 120_000);

  // doctor 只读；每次调用前刷新新近 .release. 的 mtime，避免慢机超过 30s 龄门槛造成误报
  const waiRunDoctor = (args = []) => {
    try { waiTouch(releaseFile); } catch { /* ignore */ }
    const beforeDirState = waiDirState(stateDir);
    const out = waiCli(doctorPath, ['--dir', repo, ...args], { cwd: repo });
    assert.deepEqual(waiDirState(stateDir), beforeDirState, `doctor 对 stateDir 必须只读（字节与 mtime 零改动）：${args.join(' ')}`);
    return out;
  };
  const waiHeadLine = (out) => out.split(/\r?\n/).find((line) => line.startsWith('chain: ')) ?? '';
  const waiIsolateIssues = (json) => (json?.issues ?? []).filter((item) => item.code === 'WATCH_LOCK_ISOLATE_ORPHAN');

  const beforeTree = waiSnapshotTree(repo);
  const jsonRun = waiRunDoctor(['--json']);
  assert.equal(jsonRun.status, 1, jsonRun.stdout + jsonRun.stderr);
  const json = waiParse(jsonRun);
  assert.ok(json, jsonRun.stdout);
  assert.equal(json.mode, 'doctor');
  assert.equal(json.readOnly, true);
  assert.equal(json.summary.ok, false);
  assert.equal(json.summary.exitCode, 1);

  const isolates = waiIsolateIssues(json);
  assert.equal(isolates.length, 1, JSON.stringify((json.issues ?? []).map((item) => item.code)));
  assert.equal(isolates[0].severity, 'warning');
  assert.equal(isolates[0].source, 'watchers');
  assert.ok(isolates[0].detail.includes('1 个超龄 worker 锁隔离残留'), isolates[0].detail);
  assert.ok(isolates[0].detail.includes(staleRel), isolates[0].detail);
  assert.equal(isolates[0].detail.includes(releaseRel), false, '新近 .release. 不得计入告警');
  assert.ok(isolates[0].detail.includes('mailbox-watch.mjs gc'), isolates[0].detail);
  assert.equal((json.actionIssues ?? []).filter((item) => item.code === 'WATCH_LOCK_ISOLATE_ORPHAN').length, 1);

  assert.equal(json.chain.state, 'ok');
  const allChains = json.chain.scopes.flatMap((scope) => scope.chains);
  for (const chain of allChains) {
    assert.equal(typeof chain.hasActive, 'boolean', `${chain.base} 缺少布尔 hasActive`);
  }
  const liveChain = allChains.find((chain) => chain.base === 'live');
  const archiveChain = allChains.find((chain) => chain.base === 'archive-only');
  assert.ok(liveChain && archiveChain, JSON.stringify(allChains.map((chain) => chain.base)));
  assert.equal(liveChain.hasActive, true);
  assert.equal(archiveChain.hasActive, false);
  assert.deepEqual(
    Object.keys(liveChain).sort(),
    ['assignee', 'base', 'blocking', 'errors', 'hasActive', 'status', 'version'],
    'doctor --json 链对象只应新增 hasActive',
  );
  assert.equal(liveChain.status, '待实施');
  assert.equal(liveChain.assignee, 'neko');
  assert.equal(liveChain.version, 'R0v0');
  assert.equal(liveChain.blocking, false);
  assert.deepEqual(liveChain.errors, []);
  assert.equal(archiveChain.status, '归档完成');
  assert.equal(archiveChain.assignee, null);
  assert.equal(archiveChain.blocking, false);

  const archiveNotes = (json.auditNotes ?? []).filter((item) => item.code === 'CHAIN_ARCHIVE_UNPARSED_FILE');
  assert.equal(archiveNotes.length, 1, JSON.stringify(json.auditNotes));
  assert.ok(archiveNotes[0].detail.includes('not-a-mailbox-file.md'));
  assert.equal(
    (json.actionIssues ?? []).some((item) => item.code === 'CHAIN_ARCHIVE_UNPARSED_FILE'),
    false,
    '默认模式归档审计只进 auditNotes，不进 actionIssues',
  );
  const auditCount = json.auditNotes.length;

  // 默认文本（阶段 B 起即紧凑视图）：活跃链保留 + 纯归档链与 auditNotes 折叠 + 恰好 1 条隔离告警
  const textRun = waiRunDoctor();
  assert.equal(textRun.status, 1, textRun.stdout + textRun.stderr);
  const textOut = textRun.stdout;
  assert.ok(textOut.includes('live: 待实施 → neko'), textOut);
  assert.equal(textOut.includes('archive-only'), false, textOut);
  assert.ok(textOut.includes('auditNotes: '), textOut);
  assert.equal(textOut.includes('info CHAIN_ARCHIVE_UNPARSED_FILE:'), false, textOut);
  assert.equal(textOut.split('WATCH_LOCK_ISOLATE_ORPHAN').length - 1, 1, textOut);

  // --compact：折叠纯归档链与 auditNotes 明细，summary/issues 与默认一致，文案不误导 --audit
  const compactRun = waiRunDoctor(['--compact']);
  assert.equal(compactRun.status, 1, compactRun.stdout + compactRun.stderr);
  const compactOut = compactRun.stdout;
  assert.ok(compactOut.includes('live: 待实施 → neko'), compactOut);
  assert.equal(compactOut.includes('archive-only'), false, '--compact 必须折叠纯归档链行');
  assert.equal(/^auditNotes（/m.test(compactOut), false, '--compact 不得逐条展开 auditNotes');
  assert.ok(
    compactOut.includes(`auditNotes: ${auditCount} 条（仅审计，不计入默认退出码；明细请去掉 --compact 或用 --json 查看全量）`),
    compactOut,
  );
  assert.equal(compactOut.includes('not-a-mailbox-file.md'), false, '--compact 不得输出 auditNotes 明细原文');
  assert.equal(compactOut.includes('info CHAIN_ARCHIVE_UNPARSED_FILE:'), false);
  const auditFoldLine = compactOut.split(/\r?\n/).find((line) => line.startsWith('auditNotes:'));
  assert.ok(auditFoldLine, compactOut);
  assert.equal(auditFoldLine.includes('--audit'), false, '折叠文案不得把 --audit 说成查看 auditNotes 明细的方式');
  assert.equal(compactOut.includes('用 --audit'), false);
  assert.equal(compactOut.split('WATCH_LOCK_ISOLATE_ORPHAN').length - 1, 1, compactOut);
  assert.equal(waiHeadLine(compactOut), waiHeadLine(textOut), '--compact 不改链路汇总行');
  const summaryMatch = /^summary: (\w+)（errors=(\d+), warnings=(\d+), auditNotes=(\d+), exit=(\d+)）$/m.exec(compactOut);
  assert.ok(summaryMatch, compactOut);
  assert.equal(summaryMatch[1], json.summary.status);
  assert.equal(Number(summaryMatch[2]), json.summary.errors);
  assert.equal(Number(summaryMatch[3]), json.summary.warnings);
  assert.equal(Number(summaryMatch[4]), json.summary.auditNotesCount);
  assert.equal(Number(summaryMatch[5]), json.summary.exitCode);

  // --compact --json 互斥报 DOCTOR_BAD_ARGS
  const badCombo = waiRunDoctor(['--compact', '--json']);
  assert.notEqual(badCombo.status, 0, badCombo.stdout + badCombo.stderr);
  assert.ok(badCombo.stderr.includes('DOCTOR_BAD_ARGS'), badCombo.stderr);
  assert.equal(badCombo.stdout.trim(), '');

  // --audit 把归档审计升级为 warning 计入 issues/summary/退出码；--compact --audit 在 issues 区显示
  const auditJsonRun = waiRunDoctor(['--json', '--audit']);
  assert.equal(auditJsonRun.status, 1, auditJsonRun.stdout + auditJsonRun.stderr);
  const auditJson = waiParse(auditJsonRun);
  assert.ok(auditJson, auditJsonRun.stdout);
  const upgraded = (auditJson.actionIssues ?? []).filter((item) => item.code === 'CHAIN_ARCHIVE_UNPARSED_FILE');
  assert.equal(upgraded.length, 1, JSON.stringify((auditJson.actionIssues ?? []).map((item) => item.code)));
  assert.equal(upgraded[0].severity, 'warning');
  assert.equal(
    (auditJson.auditNotes ?? []).some((item) => item.code === 'CHAIN_ARCHIVE_UNPARSED_FILE'),
    false,
    '--audit 下归档审计移出 auditNotes',
  );
  assert.equal(auditJson.summary.warnings, json.summary.warnings + 1);
  assert.equal(auditJson.summary.auditNotesCount, json.summary.auditNotesCount - 1);
  assert.equal(auditJson.summary.exitCode, json.summary.exitCode);

  const compactAuditRun = waiRunDoctor(['--compact', '--audit']);
  assert.equal(compactAuditRun.status, auditJson.summary.exitCode, compactAuditRun.stdout + compactAuditRun.stderr);
  const compactAuditOut = compactAuditRun.stdout;
  assert.ok(compactAuditOut.includes('warning CHAIN_ARCHIVE_UNPARSED_FILE:'), compactAuditOut);
  assert.equal(compactAuditOut.includes('archive-only'), false);
  if (auditJson.summary.auditNotesCount > 0) {
    assert.ok(compactAuditOut.includes(`auditNotes: ${auditJson.summary.auditNotesCount} 条（`), compactAuditOut);
  } else {
    assert.equal(/^auditNotes[:（]/m.test(compactAuditOut), false, '无 info 审计时不输出 auditNotes 行');
  }

  assert.deepEqual(waiSnapshotTree(repo), beforeTree, 'doctor 各模式必须只读（含 --json/--compact/--audit）');

  // 纯归档链全部折叠时的占位行（不破坏汇总行）
  const archOnlyRepo = waiMakeRepo(setup, 'arch-only-compact', { agents: [{ id: 'boss', role: 'coordinator' }, { id: 'neko', role: 'executor' }] });
  fs.mkdirSync(path.join(archOnlyRepo, 'agentTeamWork', 'task', 'archive'), { recursive: true });
  fs.mkdirSync(path.join(archOnlyRepo, 'agentTeamWork', 'report', 'archive'), { recursive: true });
  fs.writeFileSync(path.join(archOnlyRepo, 'agentTeamWork', 'task', 'archive', 'task-old-boss@neko.md'), '# old\n', 'utf8');
  const archDoctor = waiCli(doctorPath, ['--dir', archOnlyRepo, '--compact'], { cwd: archOnlyRepo });
  assert.ok(archDoctor.stdout.includes('（纯归档链已折叠；全量列表用 --json 或去掉 --compact）'), archDoctor.stdout);

  // gc dry-run 确认候选 → --apply 安全清理 → doctor 告警消失
  waiSetMtime(staleFile, 20 * 60_000);
  const gcDry = waiCli('mailbox-watch.mjs', ['gc', '--state-dir', stateDir], { cwd: repo });
  assert.equal(gcDry.status, 0, gcDry.stdout + gcDry.stderr);
  const gcDryJson = waiParse(gcDry);
  assert.ok(gcDryJson, gcDry.stdout);
  assert.equal(gcDryJson.apply, false);
  assert.deepEqual(gcDryJson.candidates, [staleRel], JSON.stringify(gcDryJson));
  assert.equal(gcDryJson.wouldRemove, 1);
  assert.equal(gcDryJson.removed, 0);
  assert.deepEqual(gcDryJson.removedFiles, []);
  assert.equal(gcDryJson.skippedReasons.too_recent, 1, JSON.stringify(gcDryJson.skippedReasons));
  assert.equal(fs.existsSync(staleFile), true, 'gc dry-run 不得删除候选');

  waiTouch(releaseFile);
  const gcApply = waiCli('mailbox-watch.mjs', ['gc', '--state-dir', stateDir, '--apply'], { cwd: repo });
  assert.equal(gcApply.status, 0, gcApply.stdout + gcApply.stderr);
  const gcApplyJson = waiParse(gcApply);
  assert.ok(gcApplyJson, gcApply.stdout);
  assert.deepEqual(gcApplyJson.removedFiles, [staleRel]);
  assert.equal(gcApplyJson.removed, 1);
  assert.equal(fs.existsSync(staleFile), false);
  assert.equal(fs.existsSync(releaseFile), true, '新近 .release. 隔离副本不得被 gc 删除');

  const afterRun = waiRunDoctor(['--json']);
  const afterJson = waiParse(afterRun);
  assert.ok(afterJson, afterRun.stdout);
  assert.equal(
    waiIsolateIssues(afterJson).length,
    0,
    JSON.stringify((afterJson.issues ?? []).map((item) => item.code)),
  );
  const afterText = waiRunDoctor();
  assert.equal(afterText.stdout.includes('WATCH_LOCK_ISOLATE_ORPHAN'), false, afterText.stdout);
});

test('引导与协议一致性：nextSteps 紧凑巡检、AGENTS 模板、protocol 参数范围与 init 受管段不变', (t) => {
  const setup = waiSetup(t);
  const repo = path.join(setup.root, 'guide-repo');
  fs.mkdirSync(repo, { recursive: true });
  waiGit(repo, ['init', '-q', '-b', 'master']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# guide\n', 'utf8');
  waiGit(repo, ['add', '-A']);
  waiGit(repo, ['commit', '-q', '-m', 'init']);
  const init = waiCli('init.mjs', [
    '--yes', '--dir', repo, '--coordinator', 'boss', '--executor', 'neko', '--machine', 'm1', '--host', 'h1',
  ], { cwd: repo });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const out = waiParse(init);
  assert.ok(out, init.stdout);
  const nextSteps = out.nextSteps;
  assert.ok(Array.isArray(nextSteps), JSON.stringify(Object.keys(out)));
  assert.ok(
    nextSteps.some((step) => step.includes('chain-status.mjs --active --compact-warnings')),
    JSON.stringify(nextSteps),
  );
  assert.ok(nextSteps.some((step) => step.includes('doctor.mjs --compact')), JSON.stringify(nextSteps));
  assert.ok(nextSteps.some((step) => step.includes('doctor.mjs')), JSON.stringify(nextSteps));

  const agentsTemplate = fs.readFileSync(path.join(waiRepoRoot, 'templates', 'AGENTS.teamwork.md'), 'utf8');
  assert.ok(agentsTemplate.includes('--active --compact-warnings'));
  assert.ok(agentsTemplate.includes('--compact'));
  assert.ok(agentsTemplate.includes('scripts/agentTeamWork/docs/protocol.md'));
  assert.ok(agentsTemplate.includes('日常紧凑巡检'));

  const protocol = fs.readFileSync(path.join(waiRepoRoot, 'docs', 'protocol.md'), 'utf8').replace(/\r\n/g, '\n');
  const scopeSentence = '`chain-status` 不接受 `--audit` 参数（该参数仅属于 `doctor`）';
  assert.ok(protocol.includes(scopeSentence), 'protocol 缺少参数范围原句');
  assert.equal(protocol.includes('chain-status' + ' --audit'), false, 'protocol 不得拼出 chain-status --audit 连续串');
  assert.equal(protocol.includes('chain-status --audit'), false);
  for (const snippet of [
    '--active', '--compact-warnings', '--compact', 'WATCH_LOCK_ISOLATE_ORPHAN', 'blockingTasksTotal',
    'blocking_tasks_total=', 'CHAIN_ARCHIVE_SUMMARY',
    '把归档审计升级为 warning 计入 `issues`/`summary`/退出码',
    'auditNotes: N 条（仅审计，不计入默认退出码；明细请去掉 --compact 或用 --json 查看全量）',
  ]) {
    assert.ok(protocol.includes(snippet), `protocol 缺少阶段 A 语义说明：${snippet}`);
  }

  const initSource = fs.readFileSync(path.join(waiRepoRoot, 'scripts', 'init.mjs'), 'utf8');
  assert.match(initSource, /export const FRAMEWORK_VERSION = '0\.8\.0';/);
  assert.equal(initI2.FRAMEWORK_VERSION, '0.8.0');

  const answers = { coordinator: 'boss', host: 'host-a' };
  const scriptRel = 'scripts/agentTeamWork';
  const roadmap = { designDir: 'design', file: 'design/roadmap.md', milestonesDir: 'design/milestones' };
  assert.deepEqual(
    initI2.computeWakePlan({ agents: [{ id: 'boss', role: 'coordinator' }, { id: 'neko', role: 'executor' }] }),
    { hasPush: false, hasManual: false },
  );
  const defaultSection = initI2.agentsSection(answers, scriptRel, 'agentTeamWork/m1', 'm1', roadmap);
  assert.equal(
    defaultSection,
    initI2.agentsSection(answers, scriptRel, 'agentTeamWork/m1', 'm1', roadmap, { hasPush: false, hasManual: false }),
    'wakePlan 全 false 必须与默认第 6 参逐字节一致',
  );
  assert.equal(waiManagedSlice(defaultSection), waiManagedSlice(waiAssertConciseAgentsSection(defaultSection)));

  const longId = `mac-${'1'.repeat(32)}`;
  const longHost = `Mac-${'1'.repeat(32)}.local`;
  for (const [machineId, host] of [[null, 'host-a'], ['m-alpha-xyz', 'host-a'], [longId, longHost]]) {
    const layered = initI2.agentsSection(
      { coordinator: 'boss', host },
      scriptRel,
      machineId ? `agentTeamWork/${machineId}` : 'agentTeamWork',
      machineId,
      roadmap,
      { hasPush: true, hasManual: true },
    );
    const managed = waiAssertConciseAgentsSection(layered);
    assert.ok(managed.includes('push/manual 不挂 wait'), machineId ?? 'flat');
    assert.ok(managed.includes('WATCH_WAIT_NOT_EXPECTED'));
    assert.ok(managed.includes('already_acknowledged'));
  }
});

test('阶段 A/B 默认输出契约：chain-status --json 与 v0.6.0 黄金基线逐字节一致、默认文本紧凑、pending/status 默认 JSON 无 blockingTasksTotal', async (t) => {
  const setup = waiSetup(t);
  const rawConfig = { agents: [{ id: 'boss', role: 'coordinator' }, { id: 'neko', role: 'executor' }] };
  const repo = waiMakeRepo(setup, 'baseline-repo', rawConfig);
  const mailbox = path.join(repo, 'agentTeamWork');
  fs.mkdirSync(path.join(mailbox, 'task', 'archive'), { recursive: true });
  fs.mkdirSync(path.join(mailbox, 'report', 'archive'), { recursive: true });
  fs.writeFileSync(path.join(mailbox, 'task', 'task-live-boss@neko.md'), '# live task\n', 'utf8');
  fs.writeFileSync(path.join(mailbox, 'task', 'archive', 'task-archive-only-boss@neko.md'), '# archived task\n', 'utf8');
  fs.writeFileSync(path.join(mailbox, 'report', 'archive', 'report-archive-only-neko@boss.md'), '# archived report\n', 'utf8');
  fs.writeFileSync(path.join(mailbox, 'task', 'archive', 'task-gapR1-boss@neko.md'), '# archived R1 only\n', 'utf8');
  fs.writeFileSync(path.join(mailbox, 'task', 'archive', 'not-a-mailbox-file.md'), '# noise\n', 'utf8');
  const configPath = path.join(repo, 'teamwork.config.json');

  // 1) --json 默认输出与内嵌 v0.6.0 黄金样本逐字节一致；默认文本按阶段 B 契约为紧凑视图
  const golden ={ json: { status: 0, b64: "ewogICJzY29wZXMiOiBbCiAgICB7CiAgICAgICJtYWNoaW5lIjogbnVsbCwKICAgICAgImNoYWlucyI6IFsKICAgICAgICB7CiAgICAgICAgICAiYmFzZSI6ICJhcmNoaXZlLW9ubHkiLAogICAgICAgICAgImNvb3JkaW5hdG9yIjogImJvc3MiLAogICAgICAgICAgImN1cnJlbnRSb3VuZCI6IDAsCiAgICAgICAgICAiY3VycmVudFJldmlzaW9uIjogMCwKICAgICAgICAgICJ2ZXJzaW9uIjogIlIwdjAiLAogICAgICAgICAgInN0YXR1cyI6ICLlvZLmoaPlrozmiJAiLAogICAgICAgICAgImJsb2NraW5nIjogZmFsc2UsCiAgICAgICAgICAiZW50cmllcyI6IFsKICAgICAgICAgICAgewogICAgICAgICAgICAgICJraW5kIjogInRhc2siLAogICAgICAgICAgICAgICJuYW1lIjogInRhc2stYXJjaGl2ZS1vbmx5LWJvc3NAbmVrby5tZCIsCiAgICAgICAgICAgICAgImZyb20iOiAiYm9zcyIsCiAgICAgICAgICAgICAgInRvIjogIm5la28iLAogICAgICAgICAgICAgICJiYXNlIjogImFyY2hpdmUtb25seSIsCiAgICAgICAgICAgICAgInRhc2tuYW1lIjogImFyY2hpdmUtb25seSIsCiAgICAgICAgICAgICAgInJvdW5kIjogMCwKICAgICAgICAgICAgICAicmV2aXNpb24iOiAwLAogICAgICAgICAgICAgICJsaWZlY3ljbGUiOiAiYWN0aXZlIiwKICAgICAgICAgICAgICAiYXJlYSI6ICJhcmNoaXZlZCIsCiAgICAgICAgICAgICAgInJvbGVQcm9ibGVtcyI6IFtdCiAgICAgICAgICAgIH0sCiAgICAgICAgICAgIHsKICAgICAgICAgICAgICAia2luZCI6ICJyZXBvcnQiLAogICAgICAgICAgICAgICJuYW1lIjogInJlcG9ydC1hcmNoaXZlLW9ubHktbmVrb0Bib3NzLm1kIiwKICAgICAgICAgICAgICAiZnJvbSI6ICJuZWtvIiwKICAgICAgICAgICAgICAidG8iOiAiYm9zcyIsCiAgICAgICAgICAgICAgImJhc2UiOiAiYXJjaGl2ZS1vbmx5IiwKICAgICAgICAgICAgICAidGFza25hbWUiOiAiYXJjaGl2ZS1vbmx5IiwKICAgICAgICAgICAgICAicm91bmQiOiAwLAogICAgICAgICAgICAgICJyZXZpc2lvbiI6IDAsCiAgICAgICAgICAgICAgImxpZmVjeWNsZSI6ICJhY3RpdmUiLAogICAgICAgICAgICAgICJhcmVhIjogImFyY2hpdmVkIiwKICAgICAgICAgICAgICAicm9sZVByb2JsZW1zIjogW10KICAgICAgICAgICAgfQogICAgICAgICAgXQogICAgICAgIH0sCiAgICAgICAgewogICAgICAgICAgImJhc2UiOiAiZ2FwIiwKICAgICAgICAgICJjb29yZGluYXRvciI6ICJib3NzIiwKICAgICAgICAgICJjdXJyZW50Um91bmQiOiAxLAogICAgICAgICAgImN1cnJlbnRSZXZpc2lvbiI6IDAsCiAgICAgICAgICAidmVyc2lvbiI6ICJSMXYwIiwKICAgICAgICAgICJzdGF0dXMiOiAi5b2S5qGj5a6M5oiQIiwKICAgICAgICAgICJibG9ja2luZyI6IGZhbHNlLAogICAgICAgICAgImFyY2hpdmVOb3RlcyI6IFsKICAgICAgICAgICAgIuS7u+WKoeS5pui9ruasoee8uuWPt++8mue8uuesrCAwIOi9ru+8iOacgOmrmOesrCAxIOi9ru+8iSIKICAgICAgICAgIF0sCiAgICAgICAgICAiZW50cmllcyI6IFsKICAgICAgICAgICAgewogICAgICAgICAgICAgICJraW5kIjogInRhc2siLAogICAgICAgICAgICAgICJuYW1lIjogInRhc2stZ2FwUjEtYm9zc0BuZWtvLm1kIiwKICAgICAgICAgICAgICAiZnJvbSI6ICJib3NzIiwKICAgICAgICAgICAgICAidG8iOiAibmVrbyIsCiAgICAgICAgICAgICAgImJhc2UiOiAiZ2FwIiwKICAgICAgICAgICAgICAidGFza25hbWUiOiAiZ2FwUjEiLAogICAgICAgICAgICAgICJyb3VuZCI6IDEsCiAgICAgICAgICAgICAgInJldmlzaW9uIjogMCwKICAgICAgICAgICAgICAibGlmZWN5Y2xlIjogImFjdGl2ZSIsCiAgICAgICAgICAgICAgImFyZWEiOiAiYXJjaGl2ZWQiLAogICAgICAgICAgICAgICJyb2xlUHJvYmxlbXMiOiBbXQogICAgICAgICAgICB9CiAgICAgICAgICBdCiAgICAgICAgfSwKICAgICAgICB7CiAgICAgICAgICAiYmFzZSI6ICJsaXZlIiwKICAgICAgICAgICJjb29yZGluYXRvciI6ICJib3NzIiwKICAgICAgICAgICJjdXJyZW50Um91bmQiOiAwLAogICAgICAgICAgImN1cnJlbnRSZXZpc2lvbiI6IDAsCiAgICAgICAgICAidmVyc2lvbiI6ICJSMHYwIiwKICAgICAgICAgICJzdGF0dXMiOiAi5b6F5a6e5pa9IiwKICAgICAgICAgICJhc3NpZ25lZSI6ICJuZWtvIiwKICAgICAgICAgICJibG9ja2luZyI6IGZhbHNlLAogICAgICAgICAgImVudHJpZXMiOiBbCiAgICAgICAgICAgIHsKICAgICAgICAgICAgICAia2luZCI6ICJ0YXNrIiwKICAgICAgICAgICAgICAibmFtZSI6ICJ0YXNrLWxpdmUtYm9zc0BuZWtvLm1kIiwKICAgICAgICAgICAgICAiZnJvbSI6ICJib3NzIiwKICAgICAgICAgICAgICAidG8iOiAibmVrbyIsCiAgICAgICAgICAgICAgImJhc2UiOiAibGl2ZSIsCiAgICAgICAgICAgICAgInRhc2tuYW1lIjogImxpdmUiLAogICAgICAgICAgICAgICJyb3VuZCI6IDAsCiAgICAgICAgICAgICAgInJldmlzaW9uIjogMCwKICAgICAgICAgICAgICAibGlmZWN5Y2xlIjogImFjdGl2ZSIsCiAgICAgICAgICAgICAgImFyZWEiOiAiYWN0aXZlIiwKICAgICAgICAgICAgICAicm9sZVByb2JsZW1zIjogW10KICAgICAgICAgICAgfQogICAgICAgICAgXQogICAgICAgIH0KICAgICAgXSwKICAgICAgImJsb2NraW5nQ291bnQiOiAwLAogICAgICAiaGFzQmxvY2tpbmdBYm5vcm1hbCI6IGZhbHNlLAogICAgICAicHJvYmxlbXMiOiBbXSwKICAgICAgIndhcm5pbmdzIjogW10sCiAgICAgICJhcmNoaXZlV2FybmluZ3MiOiBbCiAgICAgICAgewogICAgICAgICAgImNvZGUiOiAiQ0hBSU5fQVJDSElWRV9VTlBBUlNFRF9GSUxFIiwKICAgICAgICAgICJiYXNlIjogbnVsbCwKICAgICAgICAgICJkZXRhaWwiOiAidGFzay9ub3QtYS1tYWlsYm94LWZpbGUubWQg5LiN56ym5ZCI5L+h566x5ZG95ZCN77yM5pyq6KKr5Lu75L2V6ZO+5pS25b2V77yI5b2S5qGj5Yy677yM5LuF5a6h6K6h77yJIgogICAgICAgIH0sCiAgICAgICAgewogICAgICAgICAgImNvZGUiOiAiQ0hBSU5fQVJDSElWRV9JTkNPTlNJU1RFTlQiLAogICAgICAgICAgImJhc2UiOiAiZ2FwIiwKICAgICAgICAgICJkZXRhaWwiOiAiZ2Fw77yI57qv5b2S5qGj6ZO+77yJ5a2Y5Zyo5Y6G5Y+y5LiN5LiA6Ie077yM5LiN5b2x5ZON5b2T5YmN6LCD5bqm5LiO6Zeo56aB77ya5Lu75Yqh5Lmm6L2u5qyh57y65Y+377ya57y656ysIDAg6L2u77yI5pyA6auY56ysIDEg6L2u77yJIgogICAgICAgIH0KICAgICAgXQogICAgfQogIF0KfQo=" }, text: { status: 0, b64: "5b2S5qGj5a6M5oiQIGFyY2hpdmUtb25see+8iFIwdjDvvIkK5b2S5qGj5a6M5oiQIGdhcO+8iFIxdjDvvIkK5b6F5a6e5pa944CAIGxpdmXvvIhSMHYw77yJIOKGkiBuZWtvCn4gQ0hBSU5fQVJDSElWRV9VTlBBUlNFRF9GSUxFOiB0YXNrL25vdC1hLW1haWxib3gtZmlsZS5tZCDkuI3nrKblkIjkv6HnrrHlkb3lkI3vvIzmnKrooqvku7vkvZXpk77mlLblvZXvvIjlvZLmoaPljLrvvIzku4XlrqHorqHvvIkKfiBDSEFJTl9BUkNISVZFX0lOQ09OU0lTVEVOVDogZ2Fw77yI57qv5b2S5qGj6ZO+77yJ5a2Y5Zyo5Y6G5Y+y5LiN5LiA6Ie077yM5LiN5b2x5ZON5b2T5YmN6LCD5bqm5LiO6Zeo56aB77ya5Lu75Yqh5Lmm6L2u5qyh57y65Y+377ya57y656ysIDAg6L2u77yI5pyA6auY56ysIDEg6L2u77yJCg==" }, chainEmpty: { status: 0, b64: "ewogICJzY29wZXMiOiBbCiAgICB7CiAgICAgICJtYWNoaW5lIjogbnVsbCwKICAgICAgImNoYWlucyI6IFsKICAgICAgICB7CiAgICAgICAgICAiYmFzZSI6ICJhcmNoaXZlLW9ubHkiLAogICAgICAgICAgImNvb3JkaW5hdG9yIjogImJvc3MiLAogICAgICAgICAgImN1cnJlbnRSb3VuZCI6IDAsCiAgICAgICAgICAiY3VycmVudFJldmlzaW9uIjogMCwKICAgICAgICAgICJ2ZXJzaW9uIjogIlIwdjAiLAogICAgICAgICAgInN0YXR1cyI6ICLlvZLmoaPlrozmiJAiLAogICAgICAgICAgImJsb2NraW5nIjogZmFsc2UsCiAgICAgICAgICAiZW50cmllcyI6IFsKICAgICAgICAgICAgewogICAgICAgICAgICAgICJraW5kIjogInRhc2siLAogICAgICAgICAgICAgICJuYW1lIjogInRhc2stYXJjaGl2ZS1vbmx5LWJvc3NAbmVrby5tZCIsCiAgICAgICAgICAgICAgImZyb20iOiAiYm9zcyIsCiAgICAgICAgICAgICAgInRvIjogIm5la28iLAogICAgICAgICAgICAgICJiYXNlIjogImFyY2hpdmUtb25seSIsCiAgICAgICAgICAgICAgInRhc2tuYW1lIjogImFyY2hpdmUtb25seSIsCiAgICAgICAgICAgICAgInJvdW5kIjogMCwKICAgICAgICAgICAgICAicmV2aXNpb24iOiAwLAogICAgICAgICAgICAgICJsaWZlY3ljbGUiOiAiYWN0aXZlIiwKICAgICAgICAgICAgICAiYXJlYSI6ICJhcmNoaXZlZCIsCiAgICAgICAgICAgICAgInJvbGVQcm9ibGVtcyI6IFtdCiAgICAgICAgICAgIH0sCiAgICAgICAgICAgIHsKICAgICAgICAgICAgICAia2luZCI6ICJyZXBvcnQiLAogICAgICAgICAgICAgICJuYW1lIjogInJlcG9ydC1hcmNoaXZlLW9ubHktbmVrb0Bib3NzLm1kIiwKICAgICAgICAgICAgICAiZnJvbSI6ICJuZWtvIiwKICAgICAgICAgICAgICAidG8iOiAiYm9zcyIsCiAgICAgICAgICAgICAgImJhc2UiOiAiYXJjaGl2ZS1vbmx5IiwKICAgICAgICAgICAgICAidGFza25hbWUiOiAiYXJjaGl2ZS1vbmx5IiwKICAgICAgICAgICAgICAicm91bmQiOiAwLAogICAgICAgICAgICAgICJyZXZpc2lvbiI6IDAsCiAgICAgICAgICAgICAgImxpZmVjeWNsZSI6ICJhY3RpdmUiLAogICAgICAgICAgICAgICJhcmVhIjogImFyY2hpdmVkIiwKICAgICAgICAgICAgICAicm9sZVByb2JsZW1zIjogW10KICAgICAgICAgICAgfQogICAgICAgICAgXQogICAgICAgIH0sCiAgICAgICAgewogICAgICAgICAgImJhc2UiOiAiZ2FwIiwKICAgICAgICAgICJjb29yZGluYXRvciI6ICJib3NzIiwKICAgICAgICAgICJjdXJyZW50Um91bmQiOiAxLAogICAgICAgICAgImN1cnJlbnRSZXZpc2lvbiI6IDAsCiAgICAgICAgICAidmVyc2lvbiI6ICJSMXYwIiwKICAgICAgICAgICJzdGF0dXMiOiAi5b2S5qGj5a6M5oiQIiwKICAgICAgICAgICJibG9ja2luZyI6IGZhbHNlLAogICAgICAgICAgImFyY2hpdmVOb3RlcyI6IFsKICAgICAgICAgICAgIuS7u+WKoeS5pui9ruasoee8uuWPt++8mue8uuesrCAwIOi9ru+8iOacgOmrmOesrCAxIOi9ru+8iSIKICAgICAgICAgIF0sCiAgICAgICAgICAiZW50cmllcyI6IFsKICAgICAgICAgICAgewogICAgICAgICAgICAgICJraW5kIjogInRhc2siLAogICAgICAgICAgICAgICJuYW1lIjogInRhc2stZ2FwUjEtYm9zc0BuZWtvLm1kIiwKICAgICAgICAgICAgICAiZnJvbSI6ICJib3NzIiwKICAgICAgICAgICAgICAidG8iOiAibmVrbyIsCiAgICAgICAgICAgICAgImJhc2UiOiAiZ2FwIiwKICAgICAgICAgICAgICAidGFza25hbWUiOiAiZ2FwUjEiLAogICAgICAgICAgICAgICJyb3VuZCI6IDEsCiAgICAgICAgICAgICAgInJldmlzaW9uIjogMCwKICAgICAgICAgICAgICAibGlmZWN5Y2xlIjogImFjdGl2ZSIsCiAgICAgICAgICAgICAgImFyZWEiOiAiYXJjaGl2ZWQiLAogICAgICAgICAgICAgICJyb2xlUHJvYmxlbXMiOiBbXQogICAgICAgICAgICB9CiAgICAgICAgICBdCiAgICAgICAgfSwKICAgICAgICB7CiAgICAgICAgICAiYmFzZSI6ICJsaXZlIiwKICAgICAgICAgICJjb29yZGluYXRvciI6ICJib3NzIiwKICAgICAgICAgICJjdXJyZW50Um91bmQiOiAwLAogICAgICAgICAgImN1cnJlbnRSZXZpc2lvbiI6IDAsCiAgICAgICAgICAidmVyc2lvbiI6ICJSMHYwIiwKICAgICAgICAgICJzdGF0dXMiOiAi5b6F5a6e5pa9IiwKICAgICAgICAgICJhc3NpZ25lZSI6ICJuZWtvIiwKICAgICAgICAgICJibG9ja2luZyI6IGZhbHNlLAogICAgICAgICAgImVudHJpZXMiOiBbCiAgICAgICAgICAgIHsKICAgICAgICAgICAgICAia2luZCI6ICJ0YXNrIiwKICAgICAgICAgICAgICAibmFtZSI6ICJ0YXNrLWxpdmUtYm9zc0BuZWtvLm1kIiwKICAgICAgICAgICAgICAiZnJvbSI6ICJib3NzIiwKICAgICAgICAgICAgICAidG8iOiAibmVrbyIsCiAgICAgICAgICAgICAgImJhc2UiOiAibGl2ZSIsCiAgICAgICAgICAgICAgInRhc2tuYW1lIjogImxpdmUiLAogICAgICAgICAgICAgICJyb3VuZCI6IDAsCiAgICAgICAgICAgICAgInJldmlzaW9uIjogMCwKICAgICAgICAgICAgICAibGlmZWN5Y2xlIjogImFjdGl2ZSIsCiAgICAgICAgICAgICAgImFyZWEiOiAiYWN0aXZlIiwKICAgICAgICAgICAgICAicm9sZVByb2JsZW1zIjogW10KICAgICAgICAgICAgfQogICAgICAgICAgXQogICAgICAgIH0KICAgICAgXSwKICAgICAgImJsb2NraW5nQ291bnQiOiAwLAogICAgICAiaGFzQmxvY2tpbmdBYm5vcm1hbCI6IGZhbHNlLAogICAgICAicHJvYmxlbXMiOiBbXSwKICAgICAgIndhcm5pbmdzIjogW10sCiAgICAgICJhcmNoaXZlV2FybmluZ3MiOiBbCiAgICAgICAgewogICAgICAgICAgImNvZGUiOiAiQ0hBSU5fQVJDSElWRV9VTlBBUlNFRF9GSUxFIiwKICAgICAgICAgICJiYXNlIjogbnVsbCwKICAgICAgICAgICJkZXRhaWwiOiAidGFzay9ub3QtYS1tYWlsYm94LWZpbGUubWQg5LiN56ym5ZCI5L+h566x5ZG95ZCN77yM5pyq6KKr5Lu75L2V6ZO+5pS25b2V77yI5b2S5qGj5Yy677yM5LuF5a6h6K6h77yJIgogICAgICAgIH0sCiAgICAgICAgewogICAgICAgICAgImNvZGUiOiAiQ0hBSU5fQVJDSElWRV9JTkNPTlNJU1RFTlQiLAogICAgICAgICAgImJhc2UiOiAiZ2FwIiwKICAgICAgICAgICJkZXRhaWwiOiAiZ2Fw77yI57qv5b2S5qGj6ZO+77yJ5a2Y5Zyo5Y6G5Y+y5LiN5LiA6Ie077yM5LiN5b2x5ZON5b2T5YmN6LCD5bqm5LiO6Zeo56aB77ya5Lu75Yqh5Lmm6L2u5qyh57y65Y+377ya57y656ysIDAg6L2u77yI5pyA6auY56ysIDEg6L2u77yJIgogICAgICAgIH0KICAgICAgXQogICAgfQogIF0KfQo=" } };
  const fromB64 = (b64) => Buffer.from(b64, 'base64').toString('utf8');
  const currentScript = path.join(waiScriptsDir, 'chain-status.mjs');
  for (const [label, args, gr] of [
    ['默认 --json', ['--json', '--config', configPath], golden.json],
    ['--chain= 空串归一', ['--json', '--chain=', '--config', configPath], golden.chainEmpty],
  ]) {
    const current = waiCli(currentScript, args, { cwd: repo });
    assert.equal(current.status, gr.status, `${label}：退出码与 v0.6.0 黄金基线不一致`);
    assert.equal(current.stdout, fromB64(gr.b64), `${label}：--json 输出必须与 v0.6.0 黄金基线逐字节一致`);
  }
  const defaultTextRun = waiCli(currentScript, ['--config', configPath], { cwd: repo });
  assert.equal(defaultTextRun.status, golden.text.status, `默认文本退出码异常：${defaultTextRun.stderr}`);
  for (const snippet of ['live（R0v0）', '纯归档链', '已折叠', 'CHAIN_ARCHIVE_SUMMARY']) {
    assert.ok(defaultTextRun.stdout.includes(snippet), `默认紧凑文本缺少 ${snippet}：${defaultTextRun.stdout}`);
  }
  assert.equal(defaultTextRun.stdout.includes('archive-only（'), false, '默认文本折叠纯归档链');
  // 2) collectChains 默认参数不新增键（无 terminalBases）
  const validConfig = cfgI2.loadTeamworkConfig({ mainRoot: repo, explicitPath: configPath });
  const machine = cfgI2.machineForHost(validConfig);
  const collected = csI2.collectChains(mailbox, validConfig, machine, {});
  assert.deepEqual(
    Object.keys(collected).sort(),
    ['archiveWarnings', 'blockingCount', 'chains', 'hasBlockingAbnormal', 'problems', 'warnings'],
    'collectChains 默认返回对象不得新增键',
  );
  assert.equal(Object.prototype.hasOwnProperty.call(collected, 'terminalBases'), false);
  assert.equal(collected.chains.some((chain) => chain.base === 'live' && chain.status === '待实施'), true);
  assert.equal(collected.chains.some((chain) => chain.base === 'archive-only' && chain.status === '归档完成'), true);
  assert.ok(collected.archiveWarnings.some((warning) => warning.code === 'CHAIN_ARCHIVE_UNPARSED_FILE'));

  // 3) pending/status 默认 JSON：<10 阻塞（1 个前序链）无 blockingTasksTotal，status 含 wake 键
  const stateDir = path.join(setup.root, 'pending-state');
  const commonArgs = ['--mode', 'task', '--agent', 'neko', '--state-dir', stateDir, '--config', configPath];
  const seeded = await waiSeedPending({ repo, stateDir, rawConfig });
  const ackRun = waiCli('mailbox-watch.mjs', [
    'ack', '--notification', seeded.pendingId, ...commonArgs,
  ], { cwd: repo });
  assert.equal(ackRun.status, 0, ackRun.stdout + ackRun.stderr);

  // 第二条任务追加 → task_appended（前序链 live 1 个 < 10，不得出现 blockingTasksTotal）
  fs.writeFileSync(path.join(mailbox, 'task', 'task-later-boss@neko.md'), '# later task\n', 'utf8');
  const seedConfig = cfgI2.validateTeamworkConfig(rawConfig);
  const seedMachine = cfgI2.machineForHost(seedConfig, {});
  const second = await watchI2.scanMailboxOnce({
    mode: 'task',
    agent: 'neko',
    mailboxRoot: path.join(repo, cfgI2.mailboxScopeDir(seedConfig, seedMachine)),
    stateDir,
    config: seedConfig,
    machine: seedMachine,
    ackRetryMs: 60_000,
  });
  assert.ok(second, '第二次扫描应产生 task_appended 投递');
  await second.confirm({ requireAck: true });
  const secondState = await snapI2.readDeliveryState(seeded.statePath);
  const pendingId = secondState.pendingNotification?.id;
  assert.ok(pendingId, '第二次投递缺少 pendingNotification');

  const pendingRun = waiCli('mailbox-watch.mjs', ['pending', ...commonArgs], { cwd: repo });
  assert.equal(pendingRun.status, 0, pendingRun.stdout + pendingRun.stderr);
  const pendingJson = waiParse(pendingRun);
  assert.ok(pendingJson, pendingRun.stdout);
  assert.equal(pendingJson.id, pendingId);
  assert.ok(Array.isArray(pendingJson.events) && pendingJson.events.length > 0, pendingRun.stdout);
  const appended = pendingJson.events.find((event) => event.action === 'task_appended' && event.chain === 'later');
  assert.ok(appended, JSON.stringify(pendingJson.events, null, 2));
  assert.equal(appended.name, 'task-later-boss@neko.md');
  assert.equal(appended.schedulable, false);
  assert.deepEqual(appended.blockingChains, ['live']);
  assert.deepEqual(appended.blockingTasks, ['task-live-boss@neko.md']);
  for (const event of pendingJson.events) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(event, 'blockingTasksTotal'),
      false,
      `<10 阻塞不得出现 blockingTasksTotal：${event.action}/${event.chain}`,
    );
  }
  assert.ok(
    typeof pendingJson.actionHint === 'string'
      && pendingJson.actionHint.includes('task-later-boss@neko.md 排在 task-live-boss@neko.md 之后'),
    pendingJson.actionHint,
  );
  assert.equal(pendingJson.actionHint.includes('等 1 个任务'), false, pendingJson.actionHint);

  const statusRun = waiCli('mailbox-watch.mjs', ['status', ...commonArgs], { cwd: repo });
  assert.equal(statusRun.status, 0, statusRun.stdout + statusRun.stderr);
  const statusJson = waiParse(statusRun);
  assert.ok(statusJson, statusRun.stdout);
  assert.equal(statusJson.mode, 'task');
  assert.equal(statusJson.agent, 'neko');
  assert.ok(statusJson.wake && typeof statusJson.wake === 'object', statusRun.stdout);
  assert.equal(statusJson.wake.kind, 'session-wait');
  assert.equal(statusJson.wake.waitExpected, true);
  assert.equal(statusJson.pending?.id, pendingId);
  const statusAppended = (statusJson.pending?.events ?? [])
    .find((event) => event.action === 'task_appended' && event.chain === 'later');
  assert.ok(statusAppended, JSON.stringify(statusJson.pending ?? null, null, 2));
  assert.equal(statusAppended.schedulable, false);
  assert.deepEqual(statusAppended.blockingChains, ['live']);
  assert.equal(Object.prototype.hasOwnProperty.call(statusAppended, 'blockingTasksTotal'), false);
});

import w71iAssert from 'node:assert/strict';
import { spawn as w71iSpawn, spawnSync as w71iSpawnSync } from 'node:child_process';
import w71iFs from 'node:fs';
import w71iOs from 'node:os';
import w71iPath from 'node:path';

import {
  FRAMEWORK_VERSION as W71I_FRAMEWORK_VERSION,
  agentsSection as w71iAgentsSection,
  computeWakePlan as w71iComputeWakePlan,
  coreAgentsSectionForConfig as w71iCoreAgentsSectionForConfig,
  normalizeAnswers as w71iNormalizeAnswers,
  renderFullAgentsForConfig as w71iRenderFullAgentsForConfig,
  renderFullAgentsMd as w71iRenderFullAgentsMd,
} from '../init.mjs';
import * as w71iWatch from '../mailbox-watch.mjs';
import * as w71iWake from '../lib/wake.mjs';
import * as w71iCfg from '../lib/teamwork-config.mjs';
import * as w71iSnap from '../lib/mailbox-snapshot.mjs';

const W71I_REPO_ROOT = path.resolve(scriptsDir, '..');
const W71I_SCRIPTS_DIR = w71iPath.join(W71I_REPO_ROOT, 'scripts');
const W71I_HOST = w71iOs.hostname();

function w71iSleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function w71iSetup(t) {
  const created = w71iFs.mkdtempSync(w71iPath.join(w71iOs.tmpdir(), 'atw-w71i-'));
  let root = created;
  try { root = w71iFs.realpathSync.native(created); } catch { root = created; }
  const cleanups = [];
  const children = new Set();
  const trackChild = (child) => {
    if (!child) return child;
    children.add(child);
    child.once('exit', () => { children.delete(child); });
    return child;
  };
  const addCleanup = (fn) => { cleanups.push(fn); };
  const setup = {
    root, trackChild, addCleanup, codexHome: null, programFiles: null, localAppData: null,
  };
  t.after(async () => {
    for (const fn of cleanups.reverse()) {
      try { await fn(); } catch { /* best-effort */ }
    }
    for (const child of [...children]) {
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      } catch { /* ignore */ }
    }
    await w71iSleep(100);
    try {
      w71iFs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch { /* best-effort */ }
  });
  return setup;
}

function w71iIsolatedDirs(setup) {
  if (!setup.codexHome) {
    setup.codexHome = w71iPath.join(setup.root, 'isolated-codex-home');
    setup.programFiles = w71iPath.join(setup.root, 'isolated-ProgramFiles');
    setup.localAppData = w71iPath.join(setup.root, 'isolated-LocalAppData');
    for (const dir of [setup.codexHome, setup.programFiles, setup.localAppData]) {
      w71iFs.mkdirSync(dir, { recursive: true });
    }
  }
  return setup;
}

function w71iBaseEnv(setup, extra = {}) {
  const s = w71iIsolatedDirs(setup);
  return {
    ...process.env,
    TEAMWORK_CONFIG: '',
    TEAMWORK_AGENT: '',
    TEAMWORK_HOST: '',
    TEAMWORK_WATCH_NO_REARM: '1',
    CODEX_HOME: s.codexHome,
    ProgramFiles: s.programFiles,
    LOCALAPPDATA: s.localAppData,
    ...extra,
  };
}

function w71iScriptPath(script) {
  return w71iPath.isAbsolute(script) ? script : w71iPath.join(W71I_SCRIPTS_DIR, script);
}

function w71iCli(script, args, options = {}) {
  const env = options.env ?? {
    ...process.env,
    TEAMWORK_CONFIG: '',
    TEAMWORK_AGENT: '',
    TEAMWORK_HOST: '',
    TEAMWORK_WATCH_NO_REARM: '1',
  };
  return w71iSpawnSync(process.execPath, [w71iScriptPath(script), ...args], {
    cwd: options.cwd ?? W71I_REPO_ROOT,
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: options.timeout ?? 120_000,
    maxBuffer: 32 * 1024 * 1024,
  });
}

function w71iSpawnCliAsync(script, args, options = {}) {
  const env = options.env ?? {
    ...process.env,
    TEAMWORK_CONFIG: '',
    TEAMWORK_AGENT: '',
    TEAMWORK_HOST: '',
    TEAMWORK_WATCH_NO_REARM: '1',
  };
  const child = w71iSpawn(process.execPath, [w71iScriptPath(script), ...args], {
    cwd: options.cwd ?? W71I_REPO_ROOT,
    env,
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += String(chunk); });
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  const done = new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, options.timeout ?? 60_000);
    child.once('error', (error) => {
      clearTimeout(timer);
      resolve({ status: null, signal: null, error, stdout, stderr });
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ status: code, signal, error: null, stdout, stderr });
    });
  });
  return { child, done };
}

function w71iGit(cwd, args) {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  Object.assign(env, {
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'user.email',
    GIT_CONFIG_VALUE_0: 'w71i@test',
    GIT_CONFIG_KEY_1: 'user.name',
    GIT_CONFIG_VALUE_1: 'w71i',
    GIT_CONFIG_KEY_2: 'maintenance.auto',
    GIT_CONFIG_VALUE_2: 'false',
  });
  const result = w71iSpawnSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 60_000,
  });
  w71iAssert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr ?? result.error?.message}`);
  return (result.stdout ?? '').trim();
}

function w71iInitGitRepo(dir) {
  w71iFs.mkdirSync(dir, { recursive: true });
  w71iGit(dir, ['init', '-q', '-b', 'master']);
  return dir;
}

function w71iWriteJson(file, value) {
  w71iFs.mkdirSync(w71iPath.dirname(file), { recursive: true });
  w71iFs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function w71iReadJson(file) {
  return JSON.parse(w71iFs.readFileSync(file, 'utf8'));
}

function w71iMakeRepo(setup, name, rawConfig, options = {}) {
  const repo = w71iPath.join(setup.root, name);
  w71iInitGitRepo(repo);
  w71iFs.writeFileSync(w71iPath.join(repo, 'README.md'), `# ${name}\n`, 'utf8');
  if (rawConfig !== null) w71iWriteJson(w71iPath.join(repo, 'teamwork.config.json'), rawConfig);
  if (options.agentsText !== undefined) {
    w71iFs.writeFileSync(w71iPath.join(repo, 'AGENTS.md'), options.agentsText, 'utf8');
  }
  w71iGit(repo, ['add', '-A']);
  w71iGit(repo, ['commit', '-q', '-m', 'init']);
  return repo;
}

function w71iFileSig(file) {
  const stat = w71iFs.statSync(file);
  return { bytes: w71iFs.readFileSync(file), mtimeMs: stat.mtimeMs };
}

function w71iAssertFileSame(file, sig, label = file) {
  const now = w71iFileSig(file);
  w71iAssert.ok(now.bytes.equals(sig.bytes), `${label} 字节应保持不变`);
  w71iAssert.equal(now.mtimeMs, sig.mtimeMs, `${label} mtime 应保持不变`);
}

function w71iParse(result) {
  try { return JSON.parse(result.stdout); } catch { return null; }
}

function w71iCloneNodeBinary(dir, name = null) {
  w71iFs.mkdirSync(dir, { recursive: true });
  const fileName = name ?? (process.platform === 'win32' ? 'w71i-node.exe' : 'w71i-node');
  const dest = w71iPath.join(dir, fileName);
  w71iFs.copyFileSync(process.execPath, dest);
  if (process.platform !== 'win32') {
    try { w71iFs.chmodSync(dest, 0o755); } catch { /* ignore */ }
  }
  return dest;
}

function w71iWriteRecorder(file) {
  w71iFs.mkdirSync(w71iPath.dirname(file), { recursive: true });
  const lines = [
    "const fs = require('node:fs');",
    "const log = process.env.FAKE_ARGV_LOG;",
    "if (log) fs.appendFileSync(log, JSON.stringify(process.argv.slice(2)) + '\\n');",
    'process.exit(0);',
  ];
  w71iFs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
  return file;
}

function w71iFakePe(dir, name = 'w71i-fake.exe') {
  w71iFs.mkdirSync(dir, { recursive: true });
  const file = w71iPath.join(dir, name);
  w71iFs.writeFileSync(file, Buffer.concat([Buffer.from('MZ'), Buffer.from('w71i-fake-pe-payload')]));
  try { w71iFs.chmodSync(file, 0o755); } catch { /* ignore */ }
  return file;
}

function w71iReadJsonl(file) {
  if (!w71iFs.existsSync(file)) return [];
  return w71iFs.readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

function w71iLockPath(stateDir, agent = 'neko', mode = 'task') {
  return w71iPath.join(stateDir, `${mode}-${agent}.lock`);
}

function w71iWriteLock(stateDir, agent, pid, extra = {}) {
  w71iFs.mkdirSync(stateDir, { recursive: true });
  w71iWriteJson(w71iLockPath(stateDir, agent), {
    pid,
    startedAt: Date.now() - 60_000,
    mode: 'task',
    agent,
    token: `w71i-token-${pid}`,
    hostname: 'w71i-host',
    ...extra,
  });
}

function w71iReadLockPid(stateDir, agent = 'neko') {
  try {
    const record = JSON.parse(w71iFs.readFileSync(w71iLockPath(stateDir, agent), 'utf8'));
    return Number.isInteger(record?.pid) && record.pid > 0 ? record.pid : null;
  } catch {
    return null;
  }
}

function w71iPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function w71iWaitFor(fn, timeoutMs = 10_000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let value = false;
    try { value = await fn(); } catch { value = false; }
    if (value) return true;
    if (Date.now() >= deadline) return false;
    await w71iSleep(intervalMs);
  }
}

function w71iPatchEnv(patches) {
  const saved = {};
  for (const [key, value] of Object.entries(patches)) {
    saved[key] = Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined;
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function w71iWrapFs(overrides = {}) {
  return Object.assign({}, w71iFs, overrides);
}

function w71iMakeSpawnFake(handlers = {}) {
  const calls = [];
  const fake = (command, args, options = {}) => {
    const kind = args[1] === 'stop' ? 'stop' : (args[1] === 'ensure' ? 'ensure' : String(args[1]));
    const call = { kind, command, args, options };
    calls.push(call);
    if (kind === 'stop' && typeof handlers.stop === 'function') return handlers.stop(call);
    if (kind === 'ensure' && typeof handlers.ensure === 'function') return handlers.ensure(call);
    return { status: 0, signal: null, error: null, stdout: '', stderr: '' };
  };
  return { calls, fake };
}

function w71iEnsureStarted(spec = {}) {
  return {
    status: 0,
    signal: null,
    error: null,
    stderr: '',
    stdout: JSON.stringify({
      status: 'started', agent: 'neko', mode: 'task', spawned: true, ...spec,
    }),
  };
}

function w71iCapture() {
  const out = [];
  return { out, write: (text) => { out.push(text); } };
}

async function w71iRunBind(args, options = {}) {
  return w71iWatch.runBindWakeCommand(args, options);
}

function w71iEnsureWorker({ repo, configPath, stateDir, agent = 'neko', env, intervalMs = null }) {
  const args = [
    'ensure', '--mode', 'task', '--agent', agent, '--state-dir', stateDir,
    '--config', configPath, '--work-root', repo,
  ];
  if (Number.isInteger(intervalMs)) args.push('--interval-ms', String(intervalMs));
  const res = w71iCli('mailbox-watch.mjs', args, { cwd: repo, env, timeout: 30_000 });
  w71iAssert.equal(res.status, 0, `ensure 失败：${res.stdout}\n${res.stderr}`);
  const json = w71iParse(res);
  w71iAssert.ok(json && ['started', 'delivered', 'already_running'].includes(json.status), res.stdout);
  return json;
}

function w71iGetStatus({ repo, configPath, stateDir, agent = 'neko', env }) {
  const res = w71iCli('mailbox-watch.mjs', [
    'status', '--mode', 'task', '--agent', agent, '--state-dir', stateDir,
    '--config', configPath, '--work-root', repo,
  ], { cwd: repo, env, timeout: 30_000 });
  w71iAssert.equal(res.status, 0, `status 失败：${res.stdout}\n${res.stderr}`);
  return w71iParse(res);
}

async function w71iStopWorker({ repo, configPath, stateDir, agent = 'neko', env, knownPids = [] }) {
  try {
    w71iCli('mailbox-watch.mjs', [
      'stop', '--mode', 'task', '--agent', agent, '--state-dir', stateDir,
      '--config', configPath, '--work-root', repo,
    ], { cwd: repo, env, timeout: 20_000 });
  } catch { /* best-effort */ }
  const lockPid = w71iReadLockPid(stateDir, agent);
  await w71iWaitFor(() => {
    const pid = w71iReadLockPid(stateDir, agent);
    return !pid || !w71iPidAlive(pid);
  }, 8000, 100);
  const leftovers = new Set(knownPids.filter((pid) => Number.isInteger(pid) && pid > 0));
  if (lockPid) leftovers.add(lockPid);
  for (const pid of leftovers) {
    if (!w71iPidAlive(pid)) continue;
    if (pid === process.pid) continue;
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }
  if (leftovers.size > 0) {
    await w71iWaitFor(() => [...leftovers].every((pid) => !w71iPidAlive(pid)), 4000, 100);
  }
}

function w71iManagedSlice(text) {
  const startMarker = '<!-- agentTeamWork:START -->';
  const endMarker = '<!-- agentTeamWork:END -->';
  const start = text.indexOf(startMarker);
  const end = text.indexOf(endMarker, start);
  w71iAssert.ok(start >= 0 && end > start, 'AGENTS 受管段标记不完整');
  return text.slice(start, end + endMarker.length);
}

function w71iGovernanceSlice(text) {
  const startMarker = '<!-- agentTeamWork:governance:START -->';
  const endMarker = '<!-- agentTeamWork:governance:END -->';
  const start = text.indexOf(startMarker);
  if (start < 0) return '';
  const end = text.indexOf(endMarker, start);
  w71iAssert.ok(end > start, 'AGENTS 治理段标记不完整');
  return text.slice(start, end + endMarker.length);
}

function w71iAssertConciseAgentsSection(text) {
  const managed = w71iManagedSlice(text);
  const lines = managed.split(/\r?\n/).length;
  const bytes = Buffer.byteLength(managed, 'utf8');
  w71iAssert.ok(lines <= 50, `AGENTS 受管段应保持简洁：${lines} 行`);
  w71iAssert.ok(bytes <= 4500, `AGENTS 受管段应保持简洁：${bytes} 字节`);
  const headings = ['### 角色与信箱', '### 监控布防', '### 任务与交付', '### 工作树、路线与门禁'];
  let cursor = -1;
  for (const heading of headings) {
    const index = managed.indexOf(heading);
    w71iAssert.ok(index > cursor, `AGENTS 分节缺失或顺序错误：${heading}`);
    cursor = index;
  }
  return managed;
}

function w71iListTmpFiles(root) {
  const found = [];
  const walk = (dir) => {
    let entries;
    try { entries = w71iFs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const full = w71iPath.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.tmp')) found.push(full);
    }
  };
  walk(root);
  return found;
}

async function w71iSeedPending({ repo, stateDir, rawConfig, agent = 'neko', taskName = 'live', taskText = '# live task\n' }) {
  const taskDir = w71iPath.join(repo, 'agentTeamWork', 'task');
  w71iFs.mkdirSync(taskDir, { recursive: true });
  w71iFs.writeFileSync(w71iPath.join(taskDir, `task-${taskName}-boss@${agent}.md`), taskText, 'utf8');
  const config = w71iCfg.validateTeamworkConfig(rawConfig);
  const machine = w71iCfg.machineForHost(config, {});
  const mailboxRoot = w71iPath.join(repo, w71iCfg.mailboxScopeDir(config, machine));
  const delivery = await w71iWatch.scanMailboxOnce({
    mode: 'task', agent, mailboxRoot, stateDir, config, machine, ackRetryMs: 60_000,
  });
  w71iAssert.ok(delivery, 'scanMailboxOnce 未返回投递事件');
  await delivery.confirm({ requireAck: true });
  const statePath = w71iPath.join(stateDir, `task-${agent}.json`);
  const state = await w71iSnap.readDeliveryState(statePath);
  w71iAssert.ok(state.pendingNotification?.id, '状态缺少 pendingNotification');
  return { state, statePath, pendingId: state.pendingNotification.id, mailboxRoot };
}

function w71iFlatRaw(wakeByAgent = null) {
  const neko = { id: 'neko', role: 'executor' };
  if (wakeByAgent) neko.wake = wakeByAgent;
  return { agents: [{ id: 'boss', role: 'coordinator', host: 'w71-host' }, neko] };
}

function w71iCommandWake(binaryPath, argvTemplate, threadId = 'MySess-01') {
  return { kind: 'command-argv', threadId, binaryPath, argvTemplate };
}

function w71iWriteInflight(stateDir, id, agent = 'neko') {
  const file = w71iPath.join(stateDir, 'wake', 'records', `${id}.json`);
  w71iWriteJson(file, {
    v: 1,
    notificationId: id,
    agent,
    mode: 'task',
    status: 'inflight',
    decisionReason: 'direct',
    spawnAt: Date.now(),
    lastSpawnAt: Date.now(),
    at: Date.now(),
    attemptId: 'w71i-attempt',
    pid: process.pid,
    rc: null,
    durationMs: null,
    binaryResolved: null,
    errorCode: null,
  });
  return file;
}

function w71iNf(ch) {
  return `nf-${ch.repeat(20)}`;
}

function w71iStopMarkerPath(stateDir, agent = 'neko') {
  return w71iPath.join(stateDir, `task-${agent}.stop`);
}

function w71iEnsureMailboxDirs(repo) {
  for (const rel of ['task', 'task/archive', 'report', 'report/archive']) {
    w71iFs.mkdirSync(w71iPath.join(repo, 'agentTeamWork', rel), { recursive: true });
  }
}

test('v0.7.1 bind-wake worker 门禁、--restart 先停后写再启、ensure 三态成功判据与 restartEnv（含真实 worker）', async (t) => {
  const setup = w71iSetup(t);
  w71iIsolatedDirs(setup);
  const binDir = w71iPath.join(setup.root, 'bin');
  const nodeCopy = w71iCloneNodeBinary(binDir);
  const recorder = w71iWriteRecorder(w71iPath.join(setup.root, 'recorder.cjs'));
  const tpl = [recorder, '{threadId}', '{message}'];
  const tplJson = JSON.stringify(tpl);
  const baseEnv = w71iBaseEnv(setup);

  // a) 进程内：worker 在跑时涉及 push 的切换必须被拒（session-wait→push 与 push→session-wait）
  {
    const repo = w71iMakeRepo(setup, 'inproc-a1', w71iFlatRaw(null));
    const configPath = w71iPath.join(repo, 'teamwork.config.json');
    const agentsPath = w71iPath.join(repo, 'AGENTS.md');
    w71iFs.writeFileSync(agentsPath, '# sentinel agents\n', 'utf8');
    const stateDir = w71iPath.join(setup.root, 'inproc-a1-state');
    w71iWriteLock(stateDir, 'neko', process.pid);
    const cfgSig = w71iFileSig(configPath);
    const agentsSig = w71iFileSig(agentsPath);
    const { calls, fake } = w71iMakeSpawnFake();
    const capture = w71iCapture();
    await w71iAssert.rejects(
      w71iRunBind([
        '--agent', 'neko', '--kind', 'command-argv', '--thread-id', 'Mix-01',
        '--binary-path', nodeCopy, '--argv-template', tplJson,
        '--config', configPath, '--state-dir', stateDir, '--work-root', repo,
      ], { spawnSyncImpl: fake, stdoutWrite: capture.write, stopWaitMs: 200 }),
      (err) => {
        w71iAssert.equal(err.code, 'WAKE_LAYER_SWITCH_BLOCKED');
        w71iAssert.match(err.message, /WAKE_SWITCH_WORKER_STALE/);
        return true;
      },
    );
    w71iAssert.equal(capture.out.length, 0);
    w71iAssert.equal(calls.length, 0);
    w71iAssertFileSame(configPath, cfgSig, 'session-wait→push 被拒后 config');
    w71iAssertFileSame(agentsPath, agentsSig, 'session-wait→push 被拒后 AGENTS');
  }
  {
    const repo = w71iMakeRepo(setup, 'inproc-a2', w71iFlatRaw(w71iCommandWake(nodeCopy, tpl, 'Old-01')));
    const configPath = w71iPath.join(repo, 'teamwork.config.json');
    const agentsPath = w71iPath.join(repo, 'AGENTS.md');
    w71iFs.writeFileSync(agentsPath, '# sentinel agents\n', 'utf8');
    const stateDir = w71iPath.join(setup.root, 'inproc-a2-state');
    w71iWriteLock(stateDir, 'neko', process.pid);
    const cfgSig = w71iFileSig(configPath);
    const agentsSig = w71iFileSig(agentsPath);
    const { calls, fake } = w71iMakeSpawnFake();
    const capture = w71iCapture();
    await w71iAssert.rejects(
      w71iRunBind([
        '--agent', 'neko', '--kind', 'session-wait',
        '--config', configPath, '--state-dir', stateDir, '--work-root', repo,
      ], { spawnSyncImpl: fake, stdoutWrite: capture.write, stopWaitMs: 200 }),
      (err) => {
        w71iAssert.equal(err.code, 'WAKE_LAYER_SWITCH_BLOCKED');
        w71iAssert.match(err.message, /WAKE_SWITCH_WORKER_STALE/);
        return true;
      },
    );
    w71iAssert.equal(capture.out.length, 0);
    w71iAssert.equal(calls.length, 0);
    w71iAssertFileSame(configPath, cfgSig, 'push→session-wait 被拒后 config');
    w71iAssertFileSame(agentsPath, agentsSig, 'push→session-wait 被拒后 AGENTS');
  }
  // a) 进程内：纯 session-wait↔manual-pending 在 worker 在跑时不加 --restart 允许成功
  {
    const repo = w71iMakeRepo(setup, 'inproc-a3', w71iFlatRaw(null));
    const configPath = w71iPath.join(repo, 'teamwork.config.json');
    const stateDir = w71iPath.join(setup.root, 'inproc-a3-state');
    w71iWriteLock(stateDir, 'neko', process.pid);
    const { calls, fake } = w71iMakeSpawnFake();
    const capture1 = w71iCapture();
    const code1 = await w71iRunBind([
      '--agent', 'neko', '--kind', 'manual-pending',
      '--config', configPath, '--state-dir', stateDir, '--work-root', repo,
    ], { spawnSyncImpl: fake, stdoutWrite: capture1.write, stopWaitMs: 200 });
    w71iAssert.equal(code1, 0);
    w71iAssert.equal(capture1.out.length, 1);
    const out1 = JSON.parse(capture1.out[0]);
    w71iAssert.equal(out1.status, 'switched');
    w71iAssert.equal(out1.previousKind, 'session-wait');
    w71iAssert.equal(out1.kind, 'manual-pending');
    w71iAssert.equal(out1.category, 'manual');
    w71iAssert.equal(out1.waitExpected, false);
    w71iAssert.equal(out1.changed, true);
    w71iAssert.equal(out1.workerRunningBefore, true);
    w71iAssert.equal(out1.workerRestartRequired, true);
    w71iAssert.equal(out1.restart, null);
    w71iAssert.equal(out1.agentsUpdated, true);
    const stopCmd1 = out1.nextCommands.find((line) => /\bnode .* stop --mode task/.test(line));
    const ensureCmd1 = out1.nextCommands.find((line) => /\bnode .* ensure --mode task/.test(line));
    w71iAssert.ok(stopCmd1, JSON.stringify(out1.nextCommands));
    w71iAssert.ok(ensureCmd1, JSON.stringify(out1.nextCommands));
    for (const cmd of [stopCmd1, ensureCmd1]) {
      w71iAssert.ok(cmd.includes(`--agent neko`), cmd);
      w71iAssert.ok(cmd.includes(`--state-dir "${stateDir}"`), cmd);
      w71iAssert.ok(cmd.includes(`--config "${configPath}"`), cmd);
      w71iAssert.ok(cmd.includes(`--work-root "${repo}"`), cmd);
    }
    const capture2 = w71iCapture();
    const code2 = await w71iRunBind([
      '--agent', 'neko', '--kind', 'session-wait',
      '--config', configPath, '--state-dir', stateDir, '--work-root', repo,
    ], { spawnSyncImpl: fake, stdoutWrite: capture2.write, stopWaitMs: 200 });
    w71iAssert.equal(code2, 0);
    const out2 = JSON.parse(capture2.out[0]);
    w71iAssert.equal(out2.status, 'switched');
    w71iAssert.equal(out2.previousKind, 'manual-pending');
    w71iAssert.equal(out2.kind, 'session-wait');
    w71iAssert.equal(out2.category, 'session-wait');
    w71iAssert.equal(out2.waitExpected, true);
    w71iAssert.equal(out2.workerRestartRequired, true);
    w71iAssert.ok(out2.nextCommands.some((line) => /\bnode .* stop --mode task/.test(line)));
    w71iAssert.ok(out2.nextCommands.some((line) => /\bnode .* ensure --mode task/.test(line)));
    w71iAssert.equal(calls.length, 0, '非 --restart 路径不得调用 stop/ensure');
    w71iAssert.equal(w71iReadJson(configPath).agents.find((a) => a.id === 'neko').wake.kind, 'session-wait');
  }

  // b) ensure 返回 already_running 且 spawned 缺失或 false → 失败、配置不回滚
  for (const variant of [
    { status: 'already_running', agent: 'neko', mode: 'task' },
    { status: 'already_running', agent: 'neko', mode: 'task', spawned: false },
  ]) {
    const repo = w71iMakeRepo(setup, `inproc-b-${variant.spawned === false ? 'false' : 'missing'}`, w71iFlatRaw(null));
    const configPath = w71iPath.join(repo, 'teamwork.config.json');
    const agentsPath = w71iPath.join(repo, 'AGENTS.md');
    const stateDir = w71iPath.join(setup.root, `inproc-b-${variant.spawned === false ? 'false' : 'missing'}-state`);
    const { calls, fake } = w71iMakeSpawnFake({
      ensure: () => ({ status: 0, signal: null, error: null, stderr: '', stdout: JSON.stringify(variant) }),
    });
    const capture = w71iCapture();
    await w71iAssert.rejects(
      w71iRunBind([
        '--agent', 'neko', '--kind', 'manual-pending', '--restart',
        '--config', configPath, '--state-dir', stateDir, '--work-root', repo,
      ], { spawnSyncImpl: fake, stdoutWrite: capture.write, stopWaitMs: 500 }),
      (err) => {
        w71iAssert.equal(err.code, 'WAKE_BIND_RESTART_FAILED');
        w71iAssert.ok(err.message.includes('配置已写入成功'), err.message);
        w71iAssert.ok(err.message.includes('已有非本次拉起的 worker'), err.message);
        return true;
      },
    );
    w71iAssert.equal(capture.out.length, 0);
    w71iAssert.equal(calls.filter((c) => c.kind === 'stop').length, 1);
    w71iAssert.equal(calls.filter((c) => c.kind === 'ensure').length, 1);
    w71iAssert.equal(w71iReadJson(configPath).agents.find((a) => a.id === 'neko').wake.kind, 'manual-pending');
    w71iAssert.ok(w71iFs.existsSync(agentsPath), 'AGENTS 应已同步且不回滚');
    w71iAssert.ok(w71iFs.readFileSync(agentsPath, 'utf8').includes('push/manual 不挂 wait'));
  }

  // c) ensure 成功对照：delivered(spawned:true) 与 already_running(spawned:true)
  for (const { variant, expectedStatus } of [
    {
      variant: { status: 'delivered', notificationId: w71iNf('a'), agent: 'neko', mode: 'task', spawned: true },
      expectedStatus: 'delivered',
    },
    {
      variant: { status: 'already_running', agent: 'neko', mode: 'task', spawned: true },
      expectedStatus: 'already_running',
    },
  ]) {
    const repo = w71iMakeRepo(setup, `inproc-c-${expectedStatus}`, w71iFlatRaw(null));
    const configPath = w71iPath.join(repo, 'teamwork.config.json');
    const stateDir = w71iPath.join(setup.root, `inproc-c-${expectedStatus}-state`);
    const { calls, fake } = w71iMakeSpawnFake({
      ensure: () => ({ status: 0, signal: null, error: null, stderr: '', stdout: JSON.stringify(variant) }),
    });
    const capture = w71iCapture();
    const code = await w71iRunBind([
      '--agent', 'neko', '--kind', 'manual-pending', '--restart',
      '--config', configPath, '--state-dir', stateDir, '--work-root', repo,
    ], { spawnSyncImpl: fake, stdoutWrite: capture.write, stopWaitMs: 500 });
    w71iAssert.equal(code, 0);
    w71iAssert.equal(capture.out.length, 1);
    const out = JSON.parse(capture.out[0]);
    w71iAssert.equal(out.status, 'switched');
    w71iAssert.equal(out.changed, true);
    w71iAssert.equal(out.workerRestartRequired, false);
    w71iAssert.deepEqual(out.restart, {
      ran: true, stopped: false, ensured: true, ensureStatus: expectedStatus,
    });
    w71iAssert.equal(calls.filter((c) => c.kind === 'stop').length, 1);
    w71iAssert.equal(calls.filter((c) => c.kind === 'ensure').length, 1);
  }

  // c2) 预停成功后外部 worker 又被拉起：锁内门禁报 STALE，不误报成功、不调 ensure、清 stop 标记
  {
    const repo = w71iMakeRepo(setup, 'inproc-c-stale', w71iFlatRaw(null));
    const configPath = w71iPath.join(repo, 'teamwork.config.json');
    const agentsPath = w71iPath.join(repo, 'AGENTS.md');
    w71iFs.writeFileSync(agentsPath, '# sentinel agents\n', 'utf8');
    const stateDir = w71iPath.join(setup.root, 'inproc-c-stale-state');
    const stopPath = w71iStopMarkerPath(stateDir);
    w71iWriteLock(stateDir, 'neko', process.pid);
    const cfgSig = w71iFileSig(configPath);
    const agentsSig = w71iFileSig(agentsPath);
    let preStopped = false;
    let recreated = false;
    const { calls, fake } = w71iMakeSpawnFake({
      stop: () => {
        w71iFs.rmSync(w71iLockPath(stateDir, 'neko'), { force: true });
        w71iFs.writeFileSync(stopPath, `${new Date().toISOString()}\n`, 'utf8');
        preStopped = true;
        return { status: 0, signal: null, error: null, stdout: '', stderr: '' };
      },
    });
    const fsImpl = w71iWrapFs({
      readFileSync(target, ...rest) {
        if (preStopped && !recreated && w71iPath.resolve(String(target)) === w71iPath.resolve(configPath)) {
          recreated = true;
          w71iWriteLock(stateDir, 'neko', process.pid);
        }
        return w71iFs.readFileSync(target, ...rest);
      },
    });
    const capture = w71iCapture();
    await w71iAssert.rejects(
      w71iRunBind([
        '--agent', 'neko', '--kind', 'command-argv', '--thread-id', 'Mix-02',
        '--binary-path', nodeCopy, '--argv-template', tplJson, '--restart',
        '--config', configPath, '--state-dir', stateDir, '--work-root', repo,
      ], { spawnSyncImpl: fake, stdoutWrite: capture.write, stopWaitMs: 500, fsImpl }),
      (err) => {
        w71iAssert.equal(err.code, 'WAKE_LAYER_SWITCH_BLOCKED');
        w71iAssert.ok(err.message.includes('WAKE_SWITCH_WORKER_STALE'), err.message);
        w71iAssert.ok(err.message.includes('外部重新拉起'), err.message);
        w71iAssert.ok(err.message.includes('[worker_restore]'), err.message);
        w71iAssert.ok(!err.message.includes('配置已写入成功'), err.message);
        return true;
      },
    );
    w71iAssert.equal(capture.out.length, 0);
    w71iAssert.equal(calls.filter((c) => c.kind === 'stop').length, 1);
    w71iAssert.equal(calls.filter((c) => c.kind === 'ensure').length, 0);
    w71iAssert.equal(w71iFs.existsSync(stopPath), false, '外部 worker 在跑分支应清掉本次预停 stop 标记');
    w71iAssertFileSame(configPath, cfgSig, '锁内门禁失败后 config');
    w71iAssertFileSame(agentsPath, agentsSig, '锁内门禁失败后 AGENTS');
  }

  // e) restartEnv 保留 CODEX_HOME/FAKE_ARGV_LOG，剥掉 TEAMWORK_CONFIG/TEAMWORK_AGENT
  {
    const repo = w71iMakeRepo(setup, 'inproc-env', w71iFlatRaw(null));
    const configPath = w71iPath.join(repo, 'teamwork.config.json');
    const stateDir = w71iPath.join(setup.root, 'inproc-env-state');
    const restoreEnv = w71iPatchEnv({
      CODEX_HOME: setup.codexHome,
      FAKE_ARGV_LOG: w71iPath.join(setup.root, 'sentinel.log'),
      TEAMWORK_CONFIG: w71iPath.join(setup.root, 'sentinel-config.json'),
      TEAMWORK_AGENT: 'sentinel-agent',
    });
    try {
      const { calls, fake } = w71iMakeSpawnFake({
        ensure: () => w71iEnsureStarted(),
      });
      const capture = w71iCapture();
      const code = await w71iRunBind([
        '--agent', 'neko', '--kind', 'manual-pending', '--restart',
        '--config', configPath, '--state-dir', stateDir, '--work-root', repo,
      ], { spawnSyncImpl: fake, stdoutWrite: capture.write, stopWaitMs: 500 });
      w71iAssert.equal(code, 0);
      w71iAssert.equal(calls.length, 2);
      for (const call of calls) {
        const env = call.options.env;
        w71iAssert.equal(env.CODEX_HOME, setup.codexHome);
        w71iAssert.equal(env.FAKE_ARGV_LOG, w71iPath.join(setup.root, 'sentinel.log'));
        w71iAssert.equal(Object.prototype.hasOwnProperty.call(env, 'TEAMWORK_CONFIG'), false, 'restartEnv 应删除 TEAMWORK_CONFIG');
        w71iAssert.equal(Object.prototype.hasOwnProperty.call(env, 'TEAMWORK_AGENT'), false, 'restartEnv 应删除 TEAMWORK_AGENT');
        w71iAssert.equal(env.TEAMWORK_CONFIG, undefined);
        w71iAssert.equal(env.TEAMWORK_AGENT, undefined);
      }
    } finally {
      restoreEnv();
    }
  }

  // 真实 worker 部分
  {
    const repo = w71iMakeRepo(setup, 'real-worker-repo', w71iFlatRaw(null));
    const configPath = w71iPath.join(repo, 'teamwork.config.json');
    const agentsPath = w71iPath.join(repo, 'AGENTS.md');
    const stateDir = w71iPath.join(setup.root, 'real-worker-state');
    const logPath = w71iPath.join(setup.root, 'worker-argv.jsonl');
    const taskDir = w71iPath.join(repo, 'agentTeamWork', 'task');
    w71iFs.mkdirSync(taskDir, { recursive: true });
    w71iFs.mkdirSync(w71iPath.join(repo, 'agentTeamWork', 'report'), { recursive: true });
    const workerEnv = w71iBaseEnv(setup, { FAKE_ARGV_LOG: logPath });
    const knownPids = [];
    setup.addCleanup(async () => {
      await w71iStopWorker({ repo, configPath, stateDir, agent: 'neko', env: workerEnv, knownPids });
    });
    const ensured = w71iEnsureWorker({ repo, configPath, stateDir, agent: 'neko', env: workerEnv, intervalMs: 1000 });
    w71iAssert.equal(ensured.status, 'started');
    if (Number.isInteger(ensured.pid)) knownPids.push(ensured.pid);
    const statusBefore = w71iGetStatus({ repo, configPath, stateDir, agent: 'neko', env: workerEnv });
    w71iAssert.equal(statusBefore.running, true);
    w71iAssert.equal(statusBefore.wake.kind, 'session-wait');
    const oldPid = statusBefore.pid;
    w71iAssert.ok(Number.isInteger(oldPid) && oldPid > 0);

    // 不加 --restart 切换 push 被拒，旧 worker 仍在跑、配置不变
    const blocked = w71iCli('mailbox-watch.mjs', [
      'bind-wake', '--agent', 'neko', '--kind', 'command-argv', '--thread-id', 'OldSess-01',
      '--binary-path', nodeCopy, '--argv-template', tplJson,
      '--config', configPath, '--state-dir', stateDir, '--work-root', repo,
    ], { cwd: repo, env: workerEnv, timeout: 60_000 });
    w71iAssert.equal(blocked.status, 1);
    w71iAssert.equal(blocked.stdout, '');
    w71iAssert.equal(blocked.stderr.replace(/\r\n/g, '\n').split('\n')[0], 'watch_error=WAKE_LAYER_SWITCH_BLOCKED');
    w71iAssert.ok(blocked.stderr.includes('WAKE_SWITCH_WORKER_STALE'), blocked.stderr);
    w71iAssert.equal(w71iReadJson(configPath).agents.find((a) => a.id === 'neko').wake, undefined);
    w71iAssert.equal(w71iFs.existsSync(agentsPath), false);
    const statusAfterBlocked = w71iGetStatus({ repo, configPath, stateDir, agent: 'neko', env: workerEnv });
    w71iAssert.equal(statusAfterBlocked.running, true);
    w71iAssert.equal(statusAfterBlocked.pid, oldPid);

    // --restart 成功切换到新 threadId
    const restarted = w71iCli('mailbox-watch.mjs', [
      'bind-wake', '--agent', 'neko', '--kind', 'command-argv', '--thread-id', 'NewSess-02',
      '--binary-path', nodeCopy, '--argv-template', tplJson, '--restart',
      '--config', configPath, '--state-dir', stateDir, '--work-root', repo,
    ], { cwd: repo, env: workerEnv, timeout: 60_000 });
    w71iAssert.equal(restarted.status, 0, `${restarted.stdout}\n${restarted.stderr}`);
    const restartOut = w71iParse(restarted);
    w71iAssert.equal(restartOut.status, 'switched');
    w71iAssert.equal(restartOut.previousKind, 'session-wait');
    w71iAssert.equal(restartOut.kind, 'command-argv');
    w71iAssert.equal(restartOut.changed, true);
    w71iAssert.equal(restartOut.workerRunningBefore, true);
    w71iAssert.equal(restartOut.workerRestartRequired, false);
    w71iAssert.equal(restartOut.agentsUpdated, true);
    w71iAssert.deepEqual(restartOut.restart, {
      ran: true, stopped: true, ensured: true, ensureStatus: 'started',
    });
    const cfgAfterRestart = w71iReadJson(configPath);
    w71iAssert.equal(cfgAfterRestart.agents.find((a) => a.id === 'neko').wake.threadId, 'NewSess-02');
    const agentsAfterRestart = w71iFs.readFileSync(agentsPath, 'utf8');
    w71iAssert.ok(agentsAfterRestart.includes('push/manual 不挂 wait'));
    w71iAssert.ok(w71iAssertConciseAgentsSection(agentsAfterRestart));

    const statusAfterRestart = w71iGetStatus({ repo, configPath, stateDir, agent: 'neko', env: workerEnv });
    w71iAssert.equal(statusAfterRestart.running, true);
    w71iAssert.ok(Number.isInteger(statusAfterRestart.pid) && statusAfterRestart.pid > 0);
    w71iAssert.notEqual(statusAfterRestart.pid, oldPid, '新 worker pid 必须不同于旧 pid');
    w71iAssert.equal(statusAfterRestart.wake.kind, 'command-argv');
    w71iAssert.equal(statusAfterRestart.wake.waitExpected, false);
    if (Number.isInteger(statusAfterRestart.pid)) knownPids.push(statusAfterRestart.pid);
    const newPid = statusAfterRestart.pid;

    // 写新任务触发新 worker 自动 push：fake 日志参数必须携带新 threadId
    w71iFs.writeFileSync(
      w71iPath.join(taskDir, 'task-auto-boss@neko.md'),
      '# auto push task\n',
      'utf8',
    );
    let pushed = false;
    try {
      pushed = await w71iWaitFor(() => w71iReadJsonl(logPath).length > 0, 30_000, 150);
    } catch { pushed = false; }
    w71iAssert.equal(pushed, true, '新 worker 应在扫描周期内自动推送并写 fake 日志');
    const entries = w71iReadJsonl(logPath);
    w71iAssert.equal(entries.length, 1);
    const argvRecord = entries[0];
    w71iAssert.ok(Array.isArray(argvRecord), JSON.stringify(argvRecord));
    w71iAssert.equal(argvRecord.length, 2, JSON.stringify(argvRecord));
    w71iAssert.equal(argvRecord[0], 'NewSess-02');
    w71iAssert.equal(typeof argvRecord[1], 'string');
    w71iAssert.ok(argvRecord[1].startsWith('[agentTeamWork 新任务推送]'), argvRecord[1].slice(0, 80));
    w71iAssert.match(argvRecord[1], /id=nf-[a-f0-9]{20}/);
    w71iAssert.match(argvRecord[1], /seq=\d+/);
    const stateAfterPush = await w71iSnap.readDeliveryState(w71iPath.join(stateDir, 'task-neko.json'));
    const pendingId = stateAfterPush.pendingNotification?.id;
    w71iAssert.ok(pendingId, '自动 push 后应落盘 pendingNotification');
    w71iAssert.ok(argvRecord[1].includes(`id=${pendingId}`));
    const recordReady = await w71iWaitFor(() => {
      try {
        return w71iReadJson(w71iWake.wakeRecordPathFor(stateDir, pendingId)).status === 'ok';
      } catch { return false; }
    }, 15_000, 100);
    w71iAssert.equal(recordReady, true, '推送子进程日志落盘后，账本应在预算内从 inflight 更新为 ok');
    const record = w71iReadJson(w71iWake.wakeRecordPathFor(stateDir, pendingId));
    w71iAssert.equal(record.status, 'ok');
    w71iAssert.equal(record.rc, 0);
    if (Number.isInteger(record.pid) && record.pid > 0) {
      w71iAssert.notEqual(record.pid, oldPid, '执行新 push 的 worker 不得是旧进程');
      w71iAssert.equal(record.pid, newPid);
    }
    await w71iWaitFor(() => {
      const pid = w71iReadLockPid(stateDir, 'neko');
      return !pid || !w71iPidAlive(pid);
    }, 5000, 100);
    await w71iStopWorker({ repo, configPath, stateDir, agent: 'neko', env: workerEnv, knownPids });
  }

  // 自定义 --config 文件名 + --restart（真实 worker 读自定义配置；nextCommands 的 --config 为绝对路径）
  {
    const repo = w71iPath.join(setup.root, 'custom-config-repo');
    w71iInitGitRepo(repo);
    w71iFs.writeFileSync(w71iPath.join(repo, 'README.md'), '# custom config repo\n', 'utf8');
    w71iEnsureMailboxDirs(repo);
    const customCfgPath = w71iPath.join(repo, 'custom-wake.json');
    w71iWriteJson(customCfgPath, w71iFlatRaw(null));
    w71iGit(repo, ['add', '-A']);
    w71iGit(repo, ['commit', '-q', '-m', 'init']);
    const defaultCfgPath = w71iPath.join(repo, 'teamwork.config.json');
    const stateDir = w71iPath.join(setup.root, 'custom-config-state');
    const env = w71iBaseEnv(setup);
    const knownPids = [];
    setup.addCleanup(async () => {
      await w71iStopWorker({ repo, configPath: customCfgPath, stateDir, agent: 'neko', env, knownPids });
    });

    const bind1 = w71iCli('mailbox-watch.mjs', [
      'bind-wake', '--agent', 'neko', '--kind', 'command-argv', '--thread-id', 'Custom-01',
      '--binary-path', nodeCopy, '--argv-template', tplJson,
      '--config', customCfgPath, '--state-dir', stateDir, '--work-root', repo,
    ], { cwd: repo, env, timeout: 60_000 });
    w71iAssert.equal(bind1.status, 0, `${bind1.stdout}\n${bind1.stderr}`);
    const out1 = w71iParse(bind1);
    w71iAssert.equal(out1.configPath, customCfgPath);
    w71iAssert.equal(out1.status, 'switched');
    w71iAssert.equal(out1.workerRestartRequired, false);
    w71iAssert.equal(out1.restart, null);
    const ensureCmd = out1.nextCommands.find((line) => /\bnode .* ensure --mode task/.test(line));
    w71iAssert.ok(ensureCmd, JSON.stringify(out1.nextCommands));
    w71iAssert.ok(ensureCmd.includes(`--config "${customCfgPath}"`), ensureCmd);
    w71iAssert.ok(ensureCmd.includes(`--state-dir "${stateDir}"`), ensureCmd);
    w71iAssert.ok(ensureCmd.includes(`--work-root "${repo}"`), ensureCmd);
    w71iAssert.equal(w71iFs.existsSync(defaultCfgPath), false, '自定义 --config 不得创建默认名册');
    w71iAssert.equal(w71iReadJson(customCfgPath).agents.find((a) => a.id === 'neko').wake.kind, 'command-argv');

    const bind2 = w71iCli('mailbox-watch.mjs', [
      'bind-wake', '--agent', 'neko', '--kind', 'command-argv', '--thread-id', 'Custom-01',
      '--binary-path', nodeCopy, '--argv-template', tplJson, '--restart',
      '--config', customCfgPath, '--state-dir', stateDir, '--work-root', repo,
    ], { cwd: repo, env, timeout: 60_000 });
    w71iAssert.equal(bind2.status, 0, `${bind2.stdout}\n${bind2.stderr}`);
    const out2 = w71iParse(bind2);
    w71iAssert.equal(out2.status, 'unchanged');
    w71iAssert.equal(out2.changed, false);
    w71iAssert.equal(out2.workerRestartRequired, false);
    w71iAssert.deepEqual(out2.restart, {
      ran: true, stopped: false, ensured: true, ensureStatus: 'started',
    });
    const statusCustom = w71iGetStatus({
      repo, configPath: customCfgPath, stateDir, agent: 'neko', env,
    });
    w71iAssert.equal(statusCustom.running, true);
    w71iAssert.equal(statusCustom.wake.kind, 'command-argv');
    if (Number.isInteger(statusCustom.pid)) knownPids.push(statusCustom.pid);
    w71iAssert.equal(w71iFs.existsSync(defaultCfgPath), false);
    await w71iStopWorker({
      repo, configPath: customCfgPath, stateDir, agent: 'neko', env, knownPids,
    });
    const stoppedStatus = w71iGetStatus({
      repo, configPath: customCfgPath, stateDir, agent: 'neko', env,
    });
    w71iAssert.equal(stoppedStatus.running, false, '测试结尾 stop 后 worker 应已退出');
  }

  w71iAssert.equal(typeof baseEnv, 'object');
});

test('v0.7.1 bind-wake 失败恢复、unchanged 单次恢复、stderr 首行、stop 标记清理与 commitBindWakeFiles 回滚', async (t) => {
  const setup = w71iSetup(t);
  w71iIsolatedDirs(setup);
  const fakePe = w71iFakePe(w71iPath.join(setup.root, 'fake-bin'));
  const simpleTpl = ['{threadId}', '{message}'];
  const simpleTplJson = JSON.stringify(simpleTpl);

  // a1) 预停 stop 非 0：配置零写盘，不进入恢复
  {
    const repo = w71iMakeRepo(setup, 'fail-a1', w71iFlatRaw(null));
    const configPath = w71iPath.join(repo, 'teamwork.config.json');
    const agentsPath = w71iPath.join(repo, 'AGENTS.md');
    const stateDir = w71iPath.join(setup.root, 'fail-a1-state');
    const cfgSig = w71iFileSig(configPath);
    const { calls, fake } = w71iMakeSpawnFake({
      stop: () => ({ status: 1, signal: null, error: null, stdout: '', stderr: 'watch_error=TEST_STOP_FAIL' }),
    });
    const capture = w71iCapture();
    await w71iAssert.rejects(
      w71iRunBind([
        '--agent', 'neko', '--kind', 'manual-pending', '--restart',
        '--config', configPath, '--state-dir', stateDir, '--work-root', repo,
      ], { spawnSyncImpl: fake, stdoutWrite: capture.write, stopWaitMs: 500 }),
      (err) => {
        w71iAssert.equal(err.code, 'WAKE_BIND_RESTART_FAILED');
        w71iAssert.ok(err.message.includes('配置未变更'), err.message);
        w71iAssert.ok(err.message.includes('TEST_STOP_FAIL'), err.message);
        return true;
      },
    );
    w71iAssert.equal(capture.out.length, 0);
    w71iAssert.equal(calls.length, 1);
    w71iAssert.equal(calls[0].kind, 'stop');
    w71iAssertFileSame(configPath, cfgSig, 'stop 非 0 后 config');
    w71iAssert.equal(w71iFs.existsSync(agentsPath), false);
    w71iAssert.equal(w71iFs.existsSync(w71iStopMarkerPath(stateDir)), false);
  }
  // a2) 轮询超时：锁指向真实存活但不响应 stop 的子进程 → 超时失败、配置零写盘
  {
    const repo = w71iMakeRepo(setup, 'fail-a2', w71iFlatRaw(null));
    const configPath = w71iPath.join(repo, 'teamwork.config.json');
    const stateDir = w71iPath.join(setup.root, 'fail-a2-state');
    const sleeper = setup.trackChild(w71iSpawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      stdio: 'ignore', windowsHide: true, shell: false,
    }));
    w71iWriteLock(stateDir, 'neko', sleeper.pid);
    const cfgSig = w71iFileSig(configPath);
    const { calls, fake } = w71iMakeSpawnFake();
    const capture = w71iCapture();
    await w71iAssert.rejects(
      w71iRunBind([
        '--agent', 'neko', '--kind', 'manual-pending', '--restart',
        '--config', configPath, '--state-dir', stateDir, '--work-root', repo,
      ], { spawnSyncImpl: fake, stdoutWrite: capture.write, stopWaitMs: 300 }),
      (err) => {
        w71iAssert.equal(err.code, 'WAKE_BIND_RESTART_FAILED');
        w71iAssert.ok(err.message.includes('超时'), err.message);
        w71iAssert.ok(err.message.includes('配置未变更'), err.message);
        return true;
      },
    );
    w71iAssert.equal(capture.out.length, 0);
    w71iAssert.equal(calls.filter((c) => c.kind === 'stop').length, 1);
    w71iAssert.equal(calls.filter((c) => c.kind === 'ensure').length, 0);
    w71iAssertFileSame(configPath, cfgSig, '预停超时后 config');
    w71iAssert.equal(w71iFs.existsSync(w71iPath.join(repo, 'AGENTS.md')), false);
    try { sleeper.kill('SIGKILL'); } catch { /* ignore */ }
  }

  // b) 锁内 unchanged + --restart 恢复 ensure 失败：ensure 恰 1 次、message 含「配置未变更（unchanged）」
  {
    const repo = w71iMakeRepo(setup, 'fail-b', w71iFlatRaw(null));
    const configPath = w71iPath.join(repo, 'teamwork.config.json');
    const stateDir = w71iPath.join(setup.root, 'fail-b-state');
    const targetRaw = w71iFlatRaw({ kind: 'manual-pending' });
    const targetText = `${JSON.stringify(targetRaw, null, 2)}\n`;
    const { calls, fake } = w71iMakeSpawnFake({
      stop: () => {
        w71iFs.writeFileSync(configPath, targetText, 'utf8');
        return { status: 0, signal: null, error: null, stdout: '', stderr: '' };
      },
      ensure: () => ({ status: 1, signal: null, error: null, stdout: '', stderr: 'watch_error=TEST_ENSURE_FAIL' }),
    });
    const capture = w71iCapture();
    await w71iAssert.rejects(
      w71iRunBind([
        '--agent', 'neko', '--kind', 'manual-pending', '--restart',
        '--config', configPath, '--state-dir', stateDir, '--work-root', repo,
      ], { spawnSyncImpl: fake, stdoutWrite: capture.write, stopWaitMs: 500 }),
      (err) => {
        w71iAssert.equal(err.code, 'WAKE_BIND_RESTART_FAILED');
        w71iAssert.ok(err.message.includes('配置未变更（unchanged）'), err.message);
        w71iAssert.ok(err.message.includes('TEST_ENSURE_FAIL'), err.message);
        return true;
      },
    );
    w71iAssert.equal(capture.out.length, 0);
    w71iAssert.equal(calls.filter((c) => c.kind === 'stop').length, 1);
    w71iAssert.equal(calls.filter((c) => c.kind === 'ensure').length, 1, '恢复 ensure 必须恰为 1 次');
    w71iAssert.equal(w71iFs.readFileSync(configPath, 'utf8'), targetText);
    w71iAssert.equal(w71iFs.existsSync(w71iPath.join(repo, 'AGENTS.md')), false);
  }

  // c1) 进程内：预停成功后互锁拒绝 + 恢复 ensure 失败 → note 进 message、首行语义仍是原始 code
  {
    const repo = w71iMakeRepo(setup, 'fail-c-inproc', w71iFlatRaw(null));
    const configPath = w71iPath.join(repo, 'teamwork.config.json');
    const agentsPath = w71iPath.join(repo, 'AGENTS.md');
    w71iFs.writeFileSync(agentsPath, '# sentinel agents\n', 'utf8');
    const stateDir = w71iPath.join(setup.root, 'fail-c-inproc-state');
    w71iWriteLock(stateDir, 'neko', process.pid);
    w71iWriteInflight(stateDir, w71iNf('1'));
    const cfgSig = w71iFileSig(configPath);
    const agentsSig = w71iFileSig(agentsPath);
    const { calls, fake } = w71iMakeSpawnFake({
      stop: () => {
        w71iFs.rmSync(w71iLockPath(stateDir, 'neko'), { force: true });
        w71iFs.writeFileSync(w71iStopMarkerPath(stateDir), `${new Date().toISOString()}\n`, 'utf8');
        return { status: 0, signal: null, error: null, stdout: '', stderr: '' };
      },
      ensure: () => ({ status: 1, signal: null, error: null, stdout: '', stderr: 'watch_error=TEST_ENSURE_FAIL' }),
    });
    const capture = w71iCapture();
    await w71iAssert.rejects(
      w71iRunBind([
        '--agent', 'neko', '--kind', 'command-argv', '--thread-id', 'Inproc-01',
        '--binary-path', fakePe, '--argv-template', simpleTplJson, '--restart',
        '--config', configPath, '--state-dir', stateDir, '--work-root', repo,
      ], { spawnSyncImpl: fake, stdoutWrite: capture.write, stopWaitMs: 500 }),
      (err) => {
        w71iAssert.equal(err.code, 'WAKE_LAYER_SWITCH_BLOCKED');
        w71iAssert.ok(err.message.includes('WAKE_SWITCH_INFLIGHT_PUSH'), err.message);
        w71iAssert.ok(err.message.includes('\n[worker_restore] '), err.message);
        w71iAssert.ok(err.message.includes('预停恢复 ensure 未成功'), err.message);
        const firstLine = err.message.split('\n')[0];
        w71iAssert.ok(!firstLine.includes('[worker_restore]'), '恢复 note 不得抢首行');
        return true;
      },
    );
    w71iAssert.equal(capture.out.length, 0);
    w71iAssert.equal(calls.filter((c) => c.kind === 'stop').length, 1);
    w71iAssert.equal(calls.filter((c) => c.kind === 'ensure').length, 1);
    w71iAssertFileSame(configPath, cfgSig, '互锁失败后 config');
    w71iAssertFileSame(agentsPath, agentsSig, '互锁失败后 AGENTS');
  }
  // c2) 真实 CLI：stderr 首行精确为原始 watch_error，恢复 note 只在后续行（正常恢复成功 + 恢复 ensure 失败两变体）
  {
    const helperScript = w71iPath.join(setup.root, 'helper-worker.cjs');
    w71iFs.writeFileSync(helperScript, [
      "const fs = require('node:fs');",
      'const stopPath = process.argv[2];',
      'const lockFile = process.argv[3];',
      'const done = () => { try { fs.rmSync(lockFile, { force: true }); } catch {} process.exit(0); };',
      'const timer = setInterval(() => { try { if (fs.existsSync(stopPath)) done(); } catch {} }, 25);',
      'setTimeout(done, 30000);',
      '',
    ].join('\n'), 'utf8');
    const runCase = async ({ name, corruptState, expectNote }) => {
      const repo = w71iMakeRepo(setup, name, w71iFlatRaw(null));
      w71iEnsureMailboxDirs(repo);
      const configPath = w71iPath.join(repo, 'teamwork.config.json');
      const stateDir = w71iPath.join(setup.root, `${name}-state`);
      const stopPath = w71iStopMarkerPath(stateDir);
      w71iWriteInflight(stateDir, w71iNf('2'));
      if (corruptState) {
        w71iFs.writeFileSync(w71iPath.join(stateDir, 'task-neko.json'), '{broken', 'utf8');
      }
      const helper = setup.trackChild(w71iSpawn(process.execPath, [helperScript, stopPath, w71iLockPath(stateDir)], {
        stdio: 'ignore', windowsHide: true, shell: false,
      }));
      w71iWriteLock(stateDir, 'neko', helper.pid);
      const env = w71iBaseEnv(setup);
      if (!corruptState) {
        setup.addCleanup(async () => {
          await w71iStopWorker({ repo, configPath, stateDir, agent: 'neko', env });
        });
      }
      const cfgSig = w71iFileSig(configPath);
      const cli = w71iCli('mailbox-watch.mjs', [
        'bind-wake', '--agent', 'neko', '--kind', 'command-argv', '--thread-id', 'CliSess-01',
        '--binary-path', fakePe, '--argv-template', simpleTplJson, '--restart',
        '--config', configPath, '--state-dir', stateDir, '--work-root', repo,
      ], { cwd: repo, env, timeout: 60_000 });
      w71iAssert.equal(cli.status, 1, `${cli.stdout}\n${cli.stderr}`);
      w71iAssert.equal(cli.stdout, '');
      const lines = cli.stderr.replace(/\r\n/g, '\n').split('\n');
      w71iAssert.equal(lines[0], 'watch_error=WAKE_LAYER_SWITCH_BLOCKED');
      w71iAssert.ok(cli.stderr.includes('[worker_restore]'), cli.stderr);
      w71iAssert.ok(cli.stderr.includes(expectNote), cli.stderr);
      w71iAssertFileSame(configPath, cfgSig, `${name} 失败后 config`);
      w71iAssert.equal(w71iFs.existsSync(w71iPath.join(repo, 'AGENTS.md')), false);
      try { helper.kill('SIGKILL'); } catch { /* ignore */ }
      if (corruptState) {
        const pid = w71iReadLockPid(stateDir, 'neko');
        w71iAssert.equal(pid ? w71iPidAlive(pid) : false, false, '恢复 ensure 失败时不得留下存活 worker');
      }
    };
    await runCase({
      name: 'fail-c-real-ok', corruptState: false, expectNote: '已执行 ensure 恢复预停前的 worker',
    });
    await runCase({
      name: 'fail-c-real-ensure-fail', corruptState: true, expectNote: '预停恢复 ensure 未成功',
    });
  }

  // d) 原本无 worker 的预停成功后互锁失败 → ensure 0 次且清理 stop 标记；外部 worker 在跑分支不重复 ensure
  {
    const repo = w71iMakeRepo(setup, 'fail-d', w71iFlatRaw(null));
    const configPath = w71iPath.join(repo, 'teamwork.config.json');
    const stateDir = w71iPath.join(setup.root, 'fail-d-state');
    w71iWriteInflight(stateDir, w71iNf('3'));
    const stopPath = w71iStopMarkerPath(stateDir);
    const { calls, fake } = w71iMakeSpawnFake({
      stop: () => {
        w71iFs.writeFileSync(stopPath, `${new Date().toISOString()}\n`, 'utf8');
        return { status: 0, signal: null, error: null, stdout: '', stderr: '' };
      },
      ensure: () => ({ status: 0, signal: null, error: null, stdout: '{}', stderr: '' }),
    });
    const capture = w71iCapture();
    await w71iAssert.rejects(
      w71iRunBind([
        '--agent', 'neko', '--kind', 'command-argv', '--thread-id', 'NoWorker-01',
        '--binary-path', fakePe, '--argv-template', simpleTplJson, '--restart',
        '--config', configPath, '--state-dir', stateDir, '--work-root', repo,
      ], { spawnSyncImpl: fake, stdoutWrite: capture.write, stopWaitMs: 500 }),
      (err) => {
        w71iAssert.equal(err.code, 'WAKE_LAYER_SWITCH_BLOCKED');
        w71iAssert.ok(err.message.includes('WAKE_SWITCH_INFLIGHT_PUSH'), err.message);
        w71iAssert.ok(err.message.includes('[worker_restore] 未重启 worker（原本未运行）'), err.message);
        return true;
      },
    );
    w71iAssert.equal(capture.out.length, 0);
    w71iAssert.equal(calls.filter((c) => c.kind === 'stop').length, 1);
    w71iAssert.equal(calls.filter((c) => c.kind === 'ensure').length, 0, '原本无 worker 不得启动 ensure');
    w71iAssert.equal(w71iFs.existsSync(stopPath), false, '原本无 worker 分支应清理 stop 标记');
    w71iAssert.equal(w71iFs.existsSync(w71iPath.join(repo, 'AGENTS.md')), false);
  }
  {
    const stateDir = w71iPath.join(setup.root, 'fail-d-helper-state');
    w71iWriteLock(stateDir, 'neko', process.pid);
    const stopPath = w71iStopMarkerPath(stateDir);
    w71iFs.mkdirSync(stateDir, { recursive: true });
    w71iFs.writeFileSync(stopPath, `${new Date().toISOString()}\n`, 'utf8');
    let ensureCalls = 0;
    const note = w71iWatch.restoreAfterPreStopIfNeeded(
      { code: 'WAKE_LAYER_SWITCH_BLOCKED', message: 'blocked' },
      {
        stateDir,
        agentId: 'neko',
        workerRunningAtStart: true,
        fsIO: w71iFs,
        ensureOnce: () => {
          ensureCalls += 1;
          return { ok: true, status: 'started' };
        },
      },
    );
    w71iAssert.equal(ensureCalls, 0, '外部已有 worker 在跑不得重复 ensure');
    w71iAssert.ok(note.includes('当前已有运行中的 worker'), note);
    w71iAssert.equal(w71iFs.existsSync(stopPath), false, '外部 worker 分支应清理 stop 标记');
  }

  // e) 写后 ensure 失败：如实报「配置已写入成功」、不回滚、tmp 清干净
  {
    const repo = w71iMakeRepo(setup, 'fail-e', w71iFlatRaw(null));
    const configPath = w71iPath.join(repo, 'teamwork.config.json');
    const stateDir = w71iPath.join(setup.root, 'fail-e-state');
    const { calls, fake } = w71iMakeSpawnFake({
      ensure: () => ({ status: 1, signal: null, error: null, stdout: '', stderr: 'watch_error=TEST_ENSURE_FAIL' }),
    });
    const capture = w71iCapture();
    await w71iAssert.rejects(
      w71iRunBind([
        '--agent', 'neko', '--kind', 'command-argv', '--thread-id', 'Write-01',
        '--binary-path', fakePe, '--argv-template', simpleTplJson, '--restart',
        '--config', configPath, '--state-dir', stateDir, '--work-root', repo,
      ], { spawnSyncImpl: fake, stdoutWrite: capture.write, stopWaitMs: 500 }),
      (err) => {
        w71iAssert.equal(err.code, 'WAKE_BIND_RESTART_FAILED');
        w71iAssert.ok(err.message.includes('配置已写入成功'), err.message);
        w71iAssert.ok(err.message.includes('TEST_ENSURE_FAIL'), err.message);
        return true;
      },
    );
    w71iAssert.equal(capture.out.length, 0);
    w71iAssert.equal(calls.filter((c) => c.kind === 'stop').length, 1);
    w71iAssert.equal(calls.filter((c) => c.kind === 'ensure').length, 1);
    const cfg = w71iReadJson(configPath);
    const nekoWake = cfg.agents.find((a) => a.id === 'neko').wake;
    w71iAssert.equal(nekoWake.kind, 'command-argv');
    w71iAssert.equal(nekoWake.threadId, 'Write-01');
    const agentsText = w71iFs.readFileSync(w71iPath.join(repo, 'AGENTS.md'), 'utf8');
    w71iAssert.ok(agentsText.includes('push/manual 不挂 wait'));
    w71iAssert.deepEqual(w71iListTmpFiles(repo), []);
  }

  // commitBindWakeFiles a) config rename 一直 EPERM，AGENTS 回滚成功
  {
    const dir = w71iPath.join(setup.root, 'commit-a');
    w71iFs.mkdirSync(dir, { recursive: true });
    const configPath = w71iPath.join(dir, 'teamwork.config.json');
    const agentsPath = w71iPath.join(dir, 'AGENTS.md');
    const configOld = '{"old":true}\n';
    const configNew = '{"new":true}\n';
    const agentsOld = '# old agents\n';
    const agentsNew = '# new agents\n';
    w71iFs.writeFileSync(configPath, configOld, 'utf8');
    w71iFs.writeFileSync(agentsPath, agentsOld, 'utf8');
    let configRenameAttempts = 0;
    const fsImpl = w71iWrapFs({
      renameSync(from, to) {
        if (String(to) === configPath) {
          configRenameAttempts += 1;
          const error = new Error('EPERM config rename');
          error.code = 'EPERM';
          throw error;
        }
        return w71iFs.renameSync(from, to);
      },
    });
    let caught = null;
    try {
      w71iWatch.commitBindWakeFiles({
        configPath, configText: configNew, agentsPath, agentsText: agentsNew, fsImpl,
      });
    } catch (error) {
      caught = error;
    }
    w71iAssert.ok(caught, '应抛出 WAKE_BIND_WRITE_FAILED');
    w71iAssert.equal(caught.code, 'WAKE_BIND_WRITE_FAILED');
    w71iAssert.equal(caught.configWritten, false);
    w71iAssert.equal(caught.agentsRestored, true);
    w71iAssert.ok(caught.message.includes('AGENTS 回滚成功'), caught.message);
    w71iAssert.equal(configRenameAttempts, 5, 'rename 重试次数应恰为 5');
    w71iAssert.equal(w71iFs.readFileSync(agentsPath, 'utf8'), agentsOld);
    w71iAssert.equal(w71iFs.readFileSync(configPath, 'utf8'), configOld);
    w71iAssert.deepEqual(w71iListTmpFiles(dir), []);
  }
  // commitBindWakeFiles b) config rename 与 AGENTS 回滚 rename 都失败；restore 不 ensure、提示先修 AGENTS
  {
    const dir = w71iPath.join(setup.root, 'commit-b');
    w71iFs.mkdirSync(dir, { recursive: true });
    const configPath = w71iPath.join(dir, 'teamwork.config.json');
    const agentsPath = w71iPath.join(dir, 'AGENTS.md');
    const configOld = '{"old":true}\n';
    const configNew = '{"new":true}\n';
    const agentsOld = '# old agents\n';
    const agentsNew = '# new agents\n';
    w71iFs.writeFileSync(configPath, configOld, 'utf8');
    w71iFs.writeFileSync(agentsPath, agentsOld, 'utf8');
    let agentsRenameCalls = 0;
    const fsImpl = w71iWrapFs({
      renameSync(from, to) {
        if (String(to) === configPath) {
          const error = new Error('EPERM config rename');
          error.code = 'EPERM';
          throw error;
        }
        if (String(to) === agentsPath) {
          agentsRenameCalls += 1;
          if (agentsRenameCalls === 1) return w71iFs.renameSync(from, to);
          const error = new Error('EPERM agents rollback');
          error.code = 'EPERM';
          throw error;
        }
        return w71iFs.renameSync(from, to);
      },
    });
    let caught = null;
    try {
      w71iWatch.commitBindWakeFiles({
        configPath, configText: configNew, agentsPath, agentsText: agentsNew, fsImpl,
      });
    } catch (error) {
      caught = error;
    }
    w71iAssert.ok(caught, '应抛出 WAKE_BIND_WRITE_FAILED');
    w71iAssert.equal(caught.code, 'WAKE_BIND_WRITE_FAILED');
    w71iAssert.equal(caught.configWritten, false);
    w71iAssert.equal(caught.agentsRestored, false);
    w71iAssert.ok(caught.message.includes('AGENTS 回滚失败'), caught.message);
    w71iAssert.ok(agentsRenameCalls >= 2, '回滚 rename 应被尝试');
    w71iAssert.equal(w71iFs.readFileSync(agentsPath, 'utf8'), agentsNew, '回滚失败时 AGENTS 停留在新内容');
    w71iAssert.equal(w71iFs.readFileSync(configPath, 'utf8'), configOld);
    w71iAssert.deepEqual(w71iListTmpFiles(dir), []);

    const stateDir = w71iPath.join(setup.root, 'commit-b-state');
    w71iFs.mkdirSync(stateDir, { recursive: true });
    const stopPath = w71iStopMarkerPath(stateDir);
    w71iFs.writeFileSync(stopPath, `${new Date().toISOString()}\n`, 'utf8');
    let ensureCalls = 0;
    const note = w71iWatch.restoreAfterPreStopIfNeeded(caught, {
      stateDir,
      agentId: 'neko',
      workerRunningAtStart: true,
      fsIO: w71iFs,
      ensureOnce: () => {
        ensureCalls += 1;
        return { ok: true, status: 'started' };
      },
    });
    w71iAssert.equal(ensureCalls, 0, 'AGENTS 回滚失败时绝不启动 worker');
    w71iAssert.ok(note.includes('AGENTS 回滚失败'), note);
    w71iAssert.ok(note.includes('worker 被刻意保持停止'), note);
    w71iAssert.ok(note.includes('ensure'), note);
  }
});

test('v0.7.1 AGENTS 与 init 零漂移对拍：flat、默认联邦、--host 保留、注入拒绝、治理与 wake 字段保留', async (t) => {
  const setup = w71iSetup(t);
  w71iIsolatedDirs(setup);
  const env = w71iBaseEnv(setup);
  const fakePe = w71iFakePe(w71iPath.join(setup.root, 'fake-bin'));
  const tpl = ['{threadId}', '{message}'];
  const tplJson = JSON.stringify(tpl);

  // flat 夹具 A：先写 flat 配置（governance + roadmap + 合法 host）再 init 接入
  const flatRepo = w71iPath.join(setup.root, 'flatA');
  w71iInitGitRepo(flatRepo);
  w71iFs.writeFileSync(w71iPath.join(flatRepo, 'README.md'), '# flat A\n', 'utf8');
  w71iWriteJson(w71iPath.join(flatRepo, 'teamwork.config.json'), {
    agents: [
      { id: 'boss', role: 'coordinator', host: 'h-flat' },
      { id: 'neko', role: 'executor' },
    ],
    roadmap: { designDir: 'design', file: 'roadmap.md', milestonesDir: 'milestones' },
    governanceProfile: 'review-strict',
    extraGovernanceRules: ['规则 A：先读码后下结论'],
  });
  w71iGit(flatRepo, ['add', '-A']);
  w71iGit(flatRepo, ['commit', '-q', '-m', 'init']);
  const flatInit = w71iCli('init.mjs', ['--yes', '--dir', flatRepo, '--coordinator', 'boss'], {
    cwd: flatRepo, env, timeout: 120_000,
  });
  w71iAssert.equal(flatInit.status, 0, `${flatInit.stdout}\n${flatInit.stderr}`);
  const flatAgentsPath = w71iPath.join(flatRepo, 'AGENTS.md');
  const flatConfigPath = w71iPath.join(flatRepo, 'teamwork.config.json');
  const flatAgentsInitial = w71iFs.readFileSync(flatAgentsPath, 'utf8');
  w71iAssert.ok(flatAgentsInitial.includes('只能在 h-flat 上行动'));
  w71iAssert.ok(!flatAgentsInitial.includes('push/manual 不挂 wait'));
  const flatGovBefore = w71iGovernanceSlice(flatAgentsInitial);
  w71iAssert.ok(flatGovBefore.includes('规则 A：先读码后下结论'));
  w71iAssert.ok(flatGovBefore.includes('发布前事实核查'));
  const handwrittenMarker = '\n手写段外标记句：W71I-HANDWRITTEN-OUTSIDE\n';
  w71iFs.appendFileSync(flatAgentsPath, handwrittenMarker, 'utf8');
  w71iGit(flatRepo, ['add', 'AGENTS.md']);
  w71iGit(flatRepo, ['commit', '-q', '-m', 'agents handwritten']);
  const flatState = w71iPath.join(setup.root, 'flatA-state');
  const flatBind1 = w71iCli('mailbox-watch.mjs', [
    'bind-wake', '--agent', 'neko', '--kind', 'command-argv', '--thread-id', 'Flat-01',
    '--binary-path', fakePe, '--argv-template', tplJson,
    '--config', flatConfigPath, '--state-dir', flatState, '--work-root', flatRepo,
  ], { cwd: flatRepo, env, timeout: 60_000 });
  w71iAssert.equal(flatBind1.status, 0, `${flatBind1.stdout}\n${flatBind1.stderr}`);
  const flatOut1 = w71iParse(flatBind1);
  w71iAssert.equal(flatOut1.agentsUpdated, true);
  w71iAssert.equal(flatOut1.changed, true);
  w71iAssert.equal(flatOut1.status, 'switched');
  w71iAssert.equal(flatOut1.targetCheck, 'format-only');
  w71iAssert.equal(flatOut1.targetVerified, false);
  const flatAgentsAfterBind = w71iFs.readFileSync(flatAgentsPath, 'utf8');
  w71iAssert.ok(flatAgentsAfterBind.endsWith(handwrittenMarker), '段外手写文本应逐字节保留在尾部');
  w71iAssert.ok(flatAgentsAfterBind.includes('分层布防'));
  w71iAssert.ok(flatAgentsAfterBind.includes('push/manual 不挂 wait'));
  w71iAssert.ok(flatAgentsAfterBind.includes('只能在 h-flat 上行动'));
  w71iAssert.equal(w71iGovernanceSlice(flatAgentsAfterBind), flatGovBefore, '治理段与 init 同源渲染应逐字节一致');
  w71iAssert.ok(w71iAssertConciseAgentsSection(flatAgentsAfterBind));
  const flatCfgAfter = w71iReadJson(flatConfigPath);
  const flatNeko = flatCfgAfter.agents.find((a) => a.id === 'neko');
  w71iAssert.equal(flatNeko.wake.kind, 'command-argv');
  w71iAssert.equal(flatNeko.wake.threadId, 'Flat-01');
  const flatPlan = w71iCli('init.mjs', ['--plan', '--dir', flatRepo, '--coordinator', 'boss'], {
    cwd: flatRepo, env, timeout: 120_000,
  });
  w71iAssert.equal(flatPlan.status, 0, `${flatPlan.stdout}\n${flatPlan.stderr}`);
  const flatPlanJson = w71iParse(flatPlan);
  w71iAssert.equal(flatPlanJson.actions.agentsMd.action, 'unchanged', JSON.stringify(flatPlanJson.blockers));
  w71iAssert.deepEqual(flatPlanJson.blockers, []);

  // wakePlan 不变的重绑：agentsUpdated:false 且 AGENTS mtime 不变
  const flatAgentsSig = w71iFileSig(flatAgentsPath);
  const flatBind2 = w71iCli('mailbox-watch.mjs', [
    'bind-wake', '--agent', 'neko', '--kind', 'command-argv', '--thread-id', 'Flat-02',
    '--config', flatConfigPath, '--state-dir', flatState, '--work-root', flatRepo,
  ], { cwd: flatRepo, env, timeout: 60_000 });
  w71iAssert.equal(flatBind2.status, 0, `${flatBind2.stdout}\n${flatBind2.stderr}`);
  const flatOut2 = w71iParse(flatBind2);
  w71iAssert.equal(flatOut2.agentsUpdated, false);
  w71iAssert.equal(flatOut2.changed, true);
  w71iAssert.deepEqual(flatOut2.wakePlanBefore, { hasPush: true, hasManual: false });
  w71iAssert.deepEqual(flatOut2.wakePlanAfter, { hasPush: true, hasManual: false });
  w71iAssertFileSame(flatAgentsPath, flatAgentsSig, 'wakePlan 不变重绑后 AGENTS');
  w71iAssert.equal(
    w71iReadJson(flatConfigPath).agents.find((a) => a.id === 'neko').wake.threadId,
    'Flat-02',
  );

  // 默认联邦夹具：fresh init --yes 生成的 machines 名册上直接 bind-wake 切 push 再切回
  const fedRepo = w71iPath.join(setup.root, 'fedRepo');
  w71iInitGitRepo(fedRepo);
  w71iFs.writeFileSync(w71iPath.join(fedRepo, 'README.md'), '# fed\n', 'utf8');
  w71iGit(fedRepo, ['add', '-A']);
  w71iGit(fedRepo, ['commit', '-q', '-m', 'init']);
  const fedInit = w71iCli('init.mjs', [
    '--yes', '--dir', fedRepo, '--coordinator', 'boss', '--executor', 'neko',
  ], { cwd: fedRepo, env, timeout: 120_000 });
  w71iAssert.equal(fedInit.status, 0, `${fedInit.stdout}\n${fedInit.stderr}`);
  const fedConfigPath = w71iPath.join(fedRepo, 'teamwork.config.json');
  const fedAgentsPath = w71iPath.join(fedRepo, 'AGENTS.md');
  const fedRaw = w71iReadJson(fedConfigPath);
  w71iAssert.ok(Array.isArray(fedRaw.machines), '默认 init 应生成联邦 machines 名册');
  w71iAssert.equal(Object.prototype.hasOwnProperty.call(fedRaw, 'agents'), false);
  const fedMachine = fedRaw.machines[0];
  const fedState = w71iPath.join(setup.root, 'fed-state');
  const fedBind1 = w71iCli('mailbox-watch.mjs', [
    'bind-wake', '--agent', 'neko', '--kind', 'command-argv', '--thread-id', 'Fed-01',
    '--binary-path', fakePe, '--argv-template', tplJson,
    '--config', fedConfigPath, '--state-dir', fedState, '--work-root', fedRepo,
  ], { cwd: fedRepo, env, timeout: 60_000 });
  w71iAssert.equal(fedBind1.status, 0, `${fedBind1.stdout}\n${fedBind1.stderr}`);
  const fedOut1 = w71iParse(fedBind1);
  w71iAssert.equal(fedOut1.agentsUpdated, true);
  w71iAssert.equal(fedOut1.kind, 'command-argv');
  w71iAssert.ok(w71iFs.readFileSync(fedAgentsPath, 'utf8').includes('push/manual 不挂 wait'));
  const fedPlan1 = w71iCli('init.mjs', ['--plan', '--dir', fedRepo, '--coordinator', 'boss'], {
    cwd: fedRepo, env, timeout: 120_000,
  });
  w71iAssert.equal(fedPlan1.status, 0, `${fedPlan1.stdout}\n${fedPlan1.stderr}`);
  w71iAssert.equal(w71iParse(fedPlan1).actions.agentsMd.action, 'unchanged', JSON.stringify(w71iParse(fedPlan1).blockers));
  const fedBind2 = w71iCli('mailbox-watch.mjs', [
    'bind-wake', '--agent', 'neko', '--kind', 'session-wait',
    '--config', fedConfigPath, '--state-dir', fedState, '--work-root', fedRepo,
  ], { cwd: fedRepo, env, timeout: 60_000 });
  w71iAssert.equal(fedBind2.status, 0, `${fedBind2.stdout}\n${fedBind2.stderr}`);
  w71iAssert.equal(w71iParse(fedBind2).agentsUpdated, true);
  w71iAssert.ok(!w71iFs.readFileSync(fedAgentsPath, 'utf8').includes('push/manual 不挂 wait'));
  const fedPlan2 = w71iCli('init.mjs', ['--plan', '--dir', fedRepo, '--coordinator', 'boss'], {
    cwd: fedRepo, env, timeout: 120_000,
  });
  w71iAssert.equal(fedPlan2.status, 0, `${fedPlan2.stdout}\n${fedPlan2.stderr}`);
  w71iAssert.equal(w71iParse(fedPlan2).actions.agentsMd.action, 'unchanged', JSON.stringify(w71iParse(fedPlan2).blockers));
  const fedRawAfter = w71iReadJson(fedConfigPath);
  w71iAssert.ok(Array.isArray(fedRawAfter.machines), '联邦 namelist 不得迁移为 flat');
  w71iAssert.equal(Object.prototype.hasOwnProperty.call(fedRawAfter, 'agents'), false);

  // host 公共段与自定义 host 保留（init --host custom-host-x，名册 coordinator 无 host 的 flat 仓）
  const hostRepo = w71iPath.join(setup.root, 'hostRepo');
  w71iInitGitRepo(hostRepo);
  w71iFs.writeFileSync(w71iPath.join(hostRepo, 'README.md'), '# host\n', 'utf8');
  const hostConfigPath = w71iPath.join(hostRepo, 'teamwork.config.json');
  w71iWriteJson(hostConfigPath, {
    agents: [
      { id: 'boss', role: 'coordinator' },
      { id: 'neko', role: 'executor' },
    ],
  });
  w71iGit(hostRepo, ['add', '-A']);
  w71iGit(hostRepo, ['commit', '-q', '-m', 'init']);
  const hostInit = w71iCli('init.mjs', [
    '--yes', '--dir', hostRepo, '--coordinator', 'boss', '--host', 'custom-host-x',
  ], { cwd: hostRepo, env, timeout: 120_000 });
  w71iAssert.equal(hostInit.status, 0, `${hostInit.stdout}\n${hostInit.stderr}`);
  const hostAgentsPath = w71iPath.join(hostRepo, 'AGENTS.md');
  const hostAgentsInitial = w71iFs.readFileSync(hostAgentsPath, 'utf8');
  w71iAssert.ok(hostAgentsInitial.includes('只能在 custom-host-x 上行动'));
  const outsideFakeSentence = '\n手写示例：只能在 fake-host 上行动\n';
  w71iFs.appendFileSync(hostAgentsPath, outsideFakeSentence, 'utf8');
  w71iGit(hostRepo, ['add', 'AGENTS.md']);
  w71iGit(hostRepo, ['commit', '-q', '-m', 'host agents']);
  const hostState = w71iPath.join(setup.root, 'host-state');
  const hostBindPush = w71iCli('mailbox-watch.mjs', [
    'bind-wake', '--agent', 'neko', '--kind', 'command-argv', '--thread-id', 'Host-01',
    '--binary-path', fakePe, '--argv-template', tplJson,
    '--config', hostConfigPath, '--state-dir', hostState, '--work-root', hostRepo,
  ], { cwd: hostRepo, env, timeout: 60_000 });
  w71iAssert.equal(hostBindPush.status, 0, `${hostBindPush.stdout}\n${hostBindPush.stderr}`);
  const hostPushAgents = w71iFs.readFileSync(hostAgentsPath, 'utf8');
  const hostPushCore = w71iManagedSlice(hostPushAgents);
  w71iAssert.ok(hostPushCore.includes('只能在 custom-host-x 上行动'), '分层 AGENTS 应保留核心段提取的自定义 host');
  w71iAssert.ok(!hostPushCore.includes('fake-host'), '段外假句不得被 host 提取进核心段');
  w71iAssert.ok(hostPushAgents.endsWith(outsideFakeSentence));
  const hostBindBack = w71iCli('mailbox-watch.mjs', [
    'bind-wake', '--agent', 'neko', '--kind', 'session-wait',
    '--config', hostConfigPath, '--state-dir', hostState, '--work-root', hostRepo,
  ], { cwd: hostRepo, env, timeout: 60_000 });
  w71iAssert.equal(hostBindBack.status, 0, `${hostBindBack.stdout}\n${hostBindBack.stderr}`);
  const hostBackAgents = w71iFs.readFileSync(hostAgentsPath, 'utf8');
  w71iAssert.ok(w71iManagedSlice(hostBackAgents).includes('只能在 custom-host-x 上行动'));
  w71iAssert.ok(w71iManagedSlice(hostBackAgents).includes('自动模式（默认）闭环'));
  w71iAssert.ok(!w71iManagedSlice(hostBackAgents).includes('fake-host'));
  w71iAssert.ok(hostBackAgents.endsWith(outsideFakeSentence));
  const hostPlan = w71iCli('init.mjs', [
    '--plan', '--dir', hostRepo, '--coordinator', 'boss', '--host', 'custom-host-x',
  ], { cwd: hostRepo, env, timeout: 120_000 });
  w71iAssert.equal(hostPlan.status, 0, `${hostPlan.stdout}\n${hostPlan.stderr}`);
  w71iAssert.equal(w71iParse(hostPlan).actions.agentsMd.action, 'unchanged', JSON.stringify(w71iParse(hostPlan).blockers));

  // --host 注入拒绝（进程内，含换行/空格/*）：WATCH_BAD_ARGS 零写
  {
    const repo = w71iMakeRepo(setup, 'inject-host-args', w71iFlatRaw(null), {
      agentsText: '# sentinel agents\n',
    });
    const configPath = w71iPath.join(repo, 'teamwork.config.json');
    const agentsPath = w71iPath.join(repo, 'AGENTS.md');
    const stateDir = w71iPath.join(setup.root, 'inject-host-args-state');
    const cfgSig = w71iFileSig(configPath);
    const agentsSig = w71iFileSig(agentsPath);
    for (const badHost of ['bad\n<!-- agentTeamWork:END -->', 'has space', 'x*y']) {
      const { calls, fake } = w71iMakeSpawnFake();
      const capture = w71iCapture();
      await w71iAssert.rejects(
        w71iRunBind([
          '--agent', 'neko', '--kind', 'command-argv', '--thread-id', 'Inject-01',
          '--binary-path', fakePe, '--argv-template', tplJson, '--host', badHost,
          '--config', configPath, '--state-dir', stateDir, '--work-root', repo,
        ], { spawnSyncImpl: fake, stdoutWrite: capture.write, stopWaitMs: 200 }),
        (err) => {
          w71iAssert.equal(err.code, 'WATCH_BAD_ARGS', `host=${JSON.stringify(badHost)}`);
          return true;
        },
      );
      w71iAssert.equal(capture.out.length, 0);
      w71iAssert.equal(calls.length, 0);
      w71iAssertFileSame(configPath, cfgSig, '非法 --host 后 config');
      w71iAssertFileSame(agentsPath, agentsSig, '非法 --host 后 AGENTS');
    }
  }
  // 名册 host 含非法字符（换行 / *）→ WAKE_BIND_CONFIG_INVALID 零写
  for (const [name, badDeclaredHost] of [['inject-config-star', 'bad*host'], ['inject-config-nl', 'bad\nhost']]) {
    const repo = w71iMakeRepo(setup, name, {
      agents: [
        { id: 'boss', role: 'coordinator', host: badDeclaredHost },
        { id: 'neko', role: 'executor' },
      ],
    });
    const configPath = w71iPath.join(repo, 'teamwork.config.json');
    const stateDir = w71iPath.join(setup.root, `${name}-state`);
    const cfgSig = w71iFileSig(configPath);
    const res = w71iCli('mailbox-watch.mjs', [
      'bind-wake', '--agent', 'neko', '--kind', 'command-argv', '--thread-id', 'Inject-02',
      '--binary-path', fakePe, '--argv-template', tplJson,
      '--config', configPath, '--state-dir', stateDir, '--work-root', repo,
    ], { cwd: repo, env, timeout: 60_000 });
    w71iAssert.equal(res.status, 1, `${res.stdout}\n${res.stderr}`);
    w71iAssert.equal(res.stdout, '');
    w71iAssert.equal(res.stderr.replace(/\r\n/g, '\n').split('\n')[0], 'watch_error=WAKE_BIND_CONFIG_INVALID');
    w71iAssertFileSame(configPath, cfgSig, `${name} 后 config`);
    w71iAssert.equal(w71iFs.existsSync(w71iPath.join(repo, 'AGENTS.md')), false);
  }
  // 坏 AGENTS 标记 + wakePlan 变化 → WAKE_BIND_AGENTS_MARKERS_INVALID 零写；直接调纯函数也抛同 code
  {
    const repo = w71iMakeRepo(setup, 'bad-markers', w71iFlatRaw(null), {
      agentsText: '# bad\n<!-- agentTeamWork:START -->\nbroken no end\n',
    });
    const configPath = w71iPath.join(repo, 'teamwork.config.json');
    const agentsPath = w71iPath.join(repo, 'AGENTS.md');
    const stateDir = w71iPath.join(setup.root, 'bad-markers-state');
    const cfgSig = w71iFileSig(configPath);
    const agentsSig = w71iFileSig(agentsPath);
    const res = w71iCli('mailbox-watch.mjs', [
      'bind-wake', '--agent', 'neko', '--kind', 'command-argv', '--thread-id', 'BadMarker-01',
      '--binary-path', fakePe, '--argv-template', tplJson,
      '--config', configPath, '--state-dir', stateDir, '--work-root', repo,
    ], { cwd: repo, env, timeout: 60_000 });
    w71iAssert.equal(res.status, 1, `${res.stdout}\n${res.stderr}`);
    w71iAssert.equal(res.stdout, '');
    w71iAssert.equal(res.stderr.replace(/\r\n/g, '\n').split('\n')[0], 'watch_error=WAKE_BIND_AGENTS_MARKERS_INVALID');
    w71iAssertFileSame(configPath, cfgSig, '坏 AGENTS 标记后 config');
    w71iAssertFileSame(agentsPath, agentsSig, '坏 AGENTS 标记后 AGENTS');

    const validated = w71iCfg.validateTeamworkConfig(w71iFlatRaw(null));
    w71iAssert.throws(
      () => w71iRenderFullAgentsForConfig('<!-- agentTeamWork:START -->\nno end\n', validated, { host: 'w71-host' }),
      (err) => err && err.code === 'WAKE_BIND_AGENTS_MARKERS_INVALID',
    );
  }

  // init 重跑完整保留 command-argv wake 字段 + wakeNotes 泛化文案 + 分层预算/顺序断言（复用联邦夹具仓库）
  {
    const configPath = fedConfigPath;
    const stateDir = fedState;
    const raw = w71iReadJson(configPath);
    const machineId = raw.machines[0].id;
    const host = raw.machines[0].host;
    const bind = w71iCli('mailbox-watch.mjs', [
      'bind-wake', '--agent', 'neko', '--kind', 'command-argv', '--thread-id', 'Keep-01',
      '--binary-path', fakePe, '--argv-template', tplJson,
      '--config', configPath, '--state-dir', stateDir, '--work-root', fedRepo,
    ], { cwd: fedRepo, env, timeout: 60_000 });
    w71iAssert.equal(bind.status, 0, `${bind.stdout}\n${bind.stderr}`);
    const edited = w71iReadJson(configPath);
    const editedWake = edited.machines[0].agents.find((a) => a.id === 'neko').wake;
    editedWake.extraArgs = ['--extra-flag'];
    editedWake.timeoutMs = 5000;
    editedWake.minIntervalMs = 0;
    w71iWriteJson(configPath, edited);
    w71iGit(fedRepo, ['add', 'AGENTS.md']);
    w71iGit(fedRepo, ['commit', '-q', '-m', 'agents layered']);
    const rerun = w71iCli('init.mjs', [
      '--yes', '--dir', fedRepo, '--coordinator', 'boss', '--executor', 'neko',
      '--machine', machineId, '--host', host, '--force',
    ], { cwd: fedRepo, env, timeout: 120_000 });
    w71iAssert.equal(rerun.status, 0, `${rerun.stdout}\n${rerun.stderr}`);
    const after = w71iReadJson(configPath);
    w71iAssert.ok(Array.isArray(after.machines));
    const afterNeko = after.machines[0].agents.find((a) => a.id === 'neko');
    w71iAssert.deepEqual(afterNeko.wake, {
      kind: 'command-argv',
      threadId: 'Keep-01',
      binaryPath: fakePe,
      argvTemplate: tpl,
      extraArgs: ['--extra-flag'],
      timeoutMs: 5000,
      minIntervalMs: 0,
    });
    const rerunJson = w71iParse(rerun);
    const nextSteps = rerunJson.nextSteps ?? rerunJson.nextActions ?? [];
    const wakeLine = nextSteps.find((line) => line.includes('队列推送唤醒'));
    w71iAssert.ok(wakeLine, JSON.stringify(nextSteps));
    w71iAssert.ok(wakeLine.includes('command-argv'), wakeLine);
    const agentsText = w71iFs.readFileSync(fedAgentsPath, 'utf8');
    const managed = w71iAssertConciseAgentsSection(agentsText);
    w71iAssert.ok(managed.includes('push/manual 不挂 wait'));
  }
});

test('v0.7.1 command-argv 真实执行端到端：含空格路径、recorder.cjs、双引号 nextCommands 与 TEAMWORK_CONFIG', async (t) => {
  const setup = w71iSetup(t);
  w71iIsolatedDirs(setup);
  const binDir = w71iPath.join(setup.root, 'bin dir with space');
  const nodeCopy = w71iCloneNodeBinary(binDir);
  const recorder = w71iWriteRecorder(w71iPath.join(setup.root, 'recorder dir', 'recorder.cjs'));
  const tpl = [recorder, '{threadId}', '{message}', '--static tag with space'];
  const tplJson = JSON.stringify(tpl);
  const threadId = 'MySess-01';
  const logPath = w71iPath.join(setup.root, 'argv log.jsonl');
  const repo = w71iMakeRepo(setup, 'repo with spaces', w71iFlatRaw(w71iCommandWake(nodeCopy, tpl, threadId)));
  const configPath = w71iPath.join(repo, 'teamwork.config.json');
  const stateDir = w71iPath.join(setup.root, 'state dir with spaces');
  const restoreBaseEnv = w71iPatchEnv({
    FAKE_ARGV_LOG: logPath,
    CODEX_HOME: setup.codexHome,
    TEAMWORK_CONFIG: undefined,
  });
  setup.addCleanup(restoreBaseEnv);
  const env = w71iBaseEnv(setup, { FAKE_ARGV_LOG: logPath });

  // a) 真实 CLI 手动 wake：真实 spawn 走 shell:false，argv 精确为模板替换结果
  const seeded = await w71iSeedPending({
    repo, stateDir, rawConfig: w71iFlatRaw(w71iCommandWake(nodeCopy, tpl, threadId)),
  });
  const manual = w71iCli('mailbox-watch.mjs', [
    'wake', '--agent', 'neko', '--mode', 'task', '--state-dir', stateDir,
    '--config', configPath, '--work-root', repo,
  ], { cwd: repo, env, timeout: 60_000 });
  w71iAssert.equal(manual.status, 0, `${manual.stdout}\n${manual.stderr}`);
  const manualJson = w71iParse(manual);
  w71iAssert.equal(manualJson.status, 'pushed');
  w71iAssert.equal(manualJson.notificationId, seeded.pendingId);
  const manualEntries = w71iReadJsonl(logPath);
  w71iAssert.equal(manualEntries.length, 1, '手动 wake 应真实执行 fake binary 1 次');
  const manualArgv = manualEntries[0];
  w71iAssert.ok(Array.isArray(manualArgv));
  w71iAssert.equal(manualArgv.length, 3, JSON.stringify(manualArgv));
  w71iAssert.equal(manualArgv[0], threadId, 'threadId 必须保留原大小写');
  w71iAssert.equal(typeof manualArgv[1], 'string');
  w71iAssert.ok(manualArgv[1].startsWith('[agentTeamWork 新任务推送]'));
  w71iAssert.ok(manualArgv[1].includes(`id=${seeded.pendingId}`));
  w71iAssert.match(manualArgv[1], /seq=\d+/);
  w71iAssert.equal(manualArgv[2], '--static tag with space', '含空格静态参数必须作为单一 argv 元素');
  w71iAssert.equal(w71iReadJson(w71iWake.wakeRecordPathFor(stateDir, seeded.pendingId)).status, 'ok');
  w71iAssert.equal(w71iFs.existsSync(w71iWake.wakePushLockPathFor(stateDir, 'task', 'neko')), false);

  // b) 自动 runWakeHook 默认 runner 真实 spawn 路径（不注入 runner）
  const hookStateDir = w71iPath.join(setup.root, 'hook state dir');
  w71iFs.mkdirSync(hookStateDir, { recursive: true });
  const nfB = w71iNf('b');
  const taskName = 'task-auto-boss@neko.md';
  const evB = { action: 'new_task', kind: 'task', chain: 'live', name: taskName };
  const eventB = {
    notificationId: nfB,
    sequence: 1,
    mode: 'task',
    agent: 'neko',
    directory: w71iPath.join(repo, 'agentTeamWork', 'task'),
    isRetry: false,
    previousPending: null,
    freshEvents: [evB],
    fresh: [],
    events: [evB],
    actionableTasks: [taskName],
    currentAssignments: [{
      chain: 'live',
      version: 'R0v0',
      baseline: null,
      state: 'active',
      file: w71iPath.join(repo, 'agentTeamWork', 'task', taskName),
    }],
  };
  const validatedConfig = w71iCfg.validateTeamworkConfig(w71iFlatRaw(w71iCommandWake(nodeCopy, tpl, threadId)));
  const hookResult = await w71iWake.runWakeHook({
    config: validatedConfig,
    agent: 'neko',
    mode: 'task',
    event: eventB,
    mainRoot: repo,
    workRoot: repo,
    watchStateDir: hookStateDir,
    stopFilePath: w71iPath.join(hookStateDir, 'task-neko.stop'),
    stateFilePath: w71iPath.join(hookStateDir, 'task-neko.json'),
    watchScriptAbsPosix: w71iWake.toPosixPath(w71iScriptPath('mailbox-watch.mjs')),
    passthrough: { configAbs: configPath },
    env,
    homeDir: setup.root,
    platform: process.platform,
    arch: process.arch,
    timeoutMs: 5000,
    minIntervalMs: 0,
    extraArgs: [],
    threadId,
    binaryPath: nodeCopy,
  });
  w71iAssert.equal(hookResult.action, 'spawn', JSON.stringify(hookResult));
  w71iAssert.equal(hookResult.result, 'pushed', JSON.stringify(hookResult));
  const autoEntries = w71iReadJsonl(logPath);
  w71iAssert.equal(autoEntries.length, 2, '自动路径应追加第二次真实 spawn 日志');
  const autoArgv = autoEntries[1];
  w71iAssert.ok(Array.isArray(autoArgv));
  w71iAssert.equal(autoArgv.length, 3, JSON.stringify(autoArgv));
  w71iAssert.equal(autoArgv[0], threadId);
  w71iAssert.ok(autoArgv[1].startsWith('[agentTeamWork 新任务推送]'));
  w71iAssert.ok(autoArgv[1].includes(`id=${nfB}`));
  w71iAssert.match(autoArgv[1], /seq=1/);
  w71iAssert.equal(autoArgv[2], '--static tag with space');
  w71iAssert.equal(w71iReadJson(w71iWake.wakeRecordPathFor(hookStateDir, nfB)).status, 'ok');

  // c) bind-wake 在含空格 stateDir/config 与非 mainRoot cwd（靠 --work-root）下跑通；nextCommands 路径双引号包裹
  const bindFromOutside = w71iCli('mailbox-watch.mjs', [
    'bind-wake', '--agent', 'neko', '--kind', 'manual-pending',
    '--config', configPath, '--state-dir', stateDir, '--work-root', repo,
  ], { cwd: setup.root, env, timeout: 60_000 });
  w71iAssert.equal(bindFromOutside.status, 0, `${bindFromOutside.stdout}\n${bindFromOutside.stderr}`);
  const bindOutsideJson = w71iParse(bindFromOutside);
  w71iAssert.equal(bindOutsideJson.status, 'switched');
  w71iAssert.equal(bindOutsideJson.kind, 'manual-pending');
  w71iAssert.equal(bindOutsideJson.configPath, configPath);
  const ensureCmd = bindOutsideJson.nextCommands.find((line) => /\bnode .* ensure --mode task/.test(line));
  w71iAssert.ok(ensureCmd, JSON.stringify(bindOutsideJson.nextCommands));
  for (const [flag, value] of [['--state-dir', stateDir], ['--config', configPath], ['--work-root', repo]]) {
    const quoted = `${flag} "${value}"`;
    w71iAssert.ok(ensureCmd.includes(quoted), `nextCommands 缺少双引号包裹的 ${flag}: ${ensureCmd}`);
  }
  const quoteCount = (ensureCmd.match(/"/g) ?? []).length;
  w71iAssert.equal(quoteCount % 2, 0, `nextCommands 双引号应配对：${ensureCmd}`);
  w71iAssert.equal(w71iReadJson(configPath).agents.find((a) => a.id === 'neko').wake.kind, 'manual-pending');

  // d) TEAMWORK_CONFIG 指向自定义配置：不传 --config 的 bind-wake / probe-wake 作用于自定义文件，
  //    且 restart 子进程 env 不带残留 TEAMWORK_CONFIG（in-process fake 观测）
  {
    const envRepo = w71iPath.join(setup.root, 'env-repo');
    w71iInitGitRepo(envRepo);
    w71iFs.writeFileSync(w71iPath.join(envRepo, 'README.md'), '# env repo\n', 'utf8');
    w71iEnsureMailboxDirs(envRepo);
    const customRel = 'custom-env.json';
    const customAbs = w71iPath.join(envRepo, customRel);
    const raw = {
      agents: [
        { id: 'boss', role: 'coordinator', host: 'h-env' },
        { id: 'neko', role: 'executor' },
      ],
    };
    w71iWriteJson(customAbs, raw);
    w71iWriteJson(w71iPath.join(envRepo, 'teamwork.config.json'), raw);
    w71iGit(envRepo, ['add', '-A']);
    w71iGit(envRepo, ['commit', '-q', '-m', 'init']);
    const defaultPath = w71iPath.join(envRepo, 'teamwork.config.json');
    const defaultSig = w71iFileSig(defaultPath);
    const envState = w71iPath.join(setup.root, 'env-state');
    const restoreTeamworkConfig = w71iPatchEnv({ TEAMWORK_CONFIG: customAbs });
    setup.addCleanup(restoreTeamworkConfig);
    const envCustom = w71iBaseEnv(setup, { TEAMWORK_CONFIG: customAbs });

    const envBind = w71iCli('mailbox-watch.mjs', [
      'bind-wake', '--agent', 'neko', '--kind', 'manual-pending', '--restart',
      '--state-dir', envState, '--work-root', envRepo,
    ], { cwd: envRepo, env: envCustom, timeout: 60_000 });
    w71iAssert.equal(envBind.status, 0, `${envBind.stdout}\n${envBind.stderr}`);
    const envBindJson = w71iParse(envBind);
    w71iAssert.equal(envBindJson.configPath, customAbs);
    w71iAssert.equal(envBindJson.status, 'switched');
    w71iAssert.equal(envBindJson.kind, 'manual-pending');
    w71iAssert.equal(envBindJson.restart.ensured, true);
    w71iAssert.equal(w71iReadJson(customAbs).agents.find((a) => a.id === 'neko').wake.kind, 'manual-pending');
    w71iAssertFileSame(defaultPath, defaultSig, 'TEAMWORK_CONFIG 场景默认名册');
    setup.addCleanup(async () => {
      await w71iStopWorker({
        repo: envRepo,
        configPath: customAbs,
        stateDir: envState,
        agent: 'neko',
        env: envCustom,
      });
    });
    const envStatus = w71iCli('mailbox-watch.mjs', [
      'status', '--mode', 'task', '--agent', 'neko', '--state-dir', envState,
      '--config', customAbs, '--work-root', envRepo,
    ], { cwd: envRepo, env: envCustom, timeout: 30_000 });
    w71iAssert.equal(envStatus.status, 0, `${envStatus.stdout}\n${envStatus.stderr}`);
    const envStatusJson = w71iParse(envStatus);
    w71iAssert.equal(envStatusJson.running, true);
    w71iAssert.equal(envStatusJson.wake.kind, 'manual-pending');

    const probe = w71iCli('mailbox-watch.mjs', [
      'probe-wake', '--work-root', envRepo, '--state-dir', envState,
    ], { cwd: envRepo, env: envCustom, timeout: 60_000 });
    w71iAssert.equal(probe.status, 0, `${probe.stdout}\n${probe.stderr}`);
    const probeJson = w71iParse(probe);
    w71iAssert.equal(probeJson.status, 'ok');
    w71iAssert.equal(probeJson.configPath, customAbs, 'probe-wake 应读取 TEAMWORK_CONFIG 指向的自定义配置');
    w71iAssert.equal(probeJson.probed, 1);
    w71iAssert.equal(probeJson.items[0].agent, 'neko');
    w71iAssert.equal(probeJson.items[0].current.kind, 'manual-pending');
    w71iAssert.equal(probeJson.items[0].runtime.statusOk, true);
    w71iAssert.equal(probeJson.items[0].runtime.workerRunning, true);
    w71iAssertFileSame(defaultPath, defaultSig, 'probe-wake 后默认名册');

    await w71iStopWorker({
      repo: envRepo, configPath: customAbs, stateDir: envState, agent: 'neko', env: envCustom,
    });

    const restoreAgentEnv = w71iPatchEnv({ TEAMWORK_AGENT: 'sentinel-agent' });
    try {
      const { calls, fake } = w71iMakeSpawnFake({ ensure: () => w71iEnsureStarted() });
      const capture = w71iCapture();
      const code = await w71iRunBind([
        '--agent', 'neko', '--kind', 'session-wait', '--restart',
        '--work-root', envRepo, '--state-dir', envState,
      ], { spawnSyncImpl: fake, stdoutWrite: capture.write, stopWaitMs: 500 });
      w71iAssert.equal(code, 0);
      w71iAssert.equal(capture.out.length, 1);
      const inprocOut = JSON.parse(capture.out[0]);
      w71iAssert.equal(inprocOut.configPath, customAbs, '不传 --config 时应由 TEAMWORK_CONFIG 解析');
      w71iAssert.equal(inprocOut.status, 'switched');
      w71iAssert.equal(inprocOut.kind, 'session-wait');
      w71iAssert.equal(calls.length, 2);
      for (const call of calls) {
        const childEnv = call.options.env;
        w71iAssert.equal(Object.prototype.hasOwnProperty.call(childEnv, 'TEAMWORK_CONFIG'), false, 'restart 子进程 env 不得残留 TEAMWORK_CONFIG');
        w71iAssert.equal(Object.prototype.hasOwnProperty.call(childEnv, 'TEAMWORK_AGENT'), false, 'restart 子进程 env 不得残留 TEAMWORK_AGENT');
        w71iAssert.equal(childEnv.CODEX_HOME, setup.codexHome, 'restartEnv 应保留 CODEX_HOME');
        w71iAssert.equal(childEnv.FAKE_ARGV_LOG, logPath, 'restartEnv 应保留 FAKE_ARGV_LOG');
      }
      w71iAssert.equal(w71iReadJson(customAbs).agents.find((a) => a.id === 'neko').wake.kind, 'session-wait');
      w71iAssertFileSame(defaultPath, defaultSig, 'TEAMWORK_CONFIG 场景 in-process 后默认名册');
    } finally {
      restoreAgentEnv();
    }
  }
});

test('v0.7.1 init 纯函数与文档/版本契约断言', () => {
  // 1) init.mjs 纯函数导出与直接调用一致
  w71iAssert.equal(typeof w71iCoreAgentsSectionForConfig, 'function');
  w71iAssert.equal(typeof w71iRenderFullAgentsForConfig, 'function');
  w71iAssert.equal(W71I_FRAMEWORK_VERSION, '0.8.0');
  const scriptRel = 'scripts/agentTeamWork';
  const flatCfg = w71iCfg.validateTeamworkConfig({
    agents: [
      { id: 'boss', role: 'coordinator', host: 'h-a' },
      { id: 'neko', role: 'executor', wake: { kind: 'manual-pending' } },
    ],
    roadmap: { designDir: 'design', file: 'roadmap.md', milestonesDir: 'milestones' },
  });
  const flatOpts = { machineId: undefined, host: 'h-override', scriptRel };
  const flatCore = w71iCoreAgentsSectionForConfig(flatCfg, flatOpts);
  const flatExpected = w71iAgentsSection(
    { coordinator: 'boss', host: 'h-override' },
    scriptRel,
    'agentTeamWork',
    null,
    flatCfg.roadmap,
    w71iComputeWakePlan(flatCfg),
  );
  w71iAssert.equal(flatCore, flatExpected);
  const existingContent = '# repo\n\n手写前言\n';
  const flatRendered = w71iRenderFullAgentsForConfig(existingContent, flatCfg, flatOpts);
  w71iAssert.equal(flatRendered.section, flatExpected);
  w71iAssert.equal(flatRendered.content, w71iRenderFullAgentsMd(existingContent, flatExpected, ''));
  const flatDefaultHostCore = w71iCoreAgentsSectionForConfig(flatCfg, { scriptRel });
  w71iAssert.equal(
    flatDefaultHostCore,
    w71iAgentsSection(
      { coordinator: 'boss', host: 'h-a' },
      scriptRel,
      'agentTeamWork',
      null,
      flatCfg.roadmap,
      w71iComputeWakePlan(flatCfg),
    ),
  );
  const fedCfg = w71iCfg.validateTeamworkConfig({
    machines: [
      {
        id: 'm1', host: 'h1',
        agents: [
          { id: 'boss', role: 'coordinator' },
          { id: 'neko', role: 'executor' },
        ],
      },
      {
        id: 'm2', host: 'h2',
        agents: [
          { id: 'boss2', role: 'coordinator' },
          { id: 'puma', role: 'executor', wake: { kind: 'manual-pending' } },
        ],
      },
    ],
  });
  const fedTarget = fedCfg.machines.find((machine) => machine.id === 'm2');
  const fedScope = w71iCfg.mailboxScopeDir(fedCfg, fedTarget);
  const fedCore = w71iCoreAgentsSectionForConfig(fedCfg, { machineId: 'm2', host: 'h2', scriptRel });
  const fedExpected = w71iAgentsSection(
    { coordinator: 'boss2', host: 'h2' },
    scriptRel,
    fedScope,
    'm2',
    fedCfg.roadmap,
    w71iComputeWakePlan(fedCfg),
  );
  w71iAssert.equal(fedCore, fedExpected);
  const fedRendered = w71iRenderFullAgentsForConfig(existingContent, fedCfg, { machineId: 'm2', host: 'h2', scriptRel });
  w71iAssert.equal(fedRendered.section, fedExpected);
  w71iAssert.equal(fedRendered.content, w71iRenderFullAgentsMd(existingContent, fedExpected, ''));
  w71iAssert.throws(
    () => w71iRenderFullAgentsForConfig('<!-- agentTeamWork:START -->\nno end\n', flatCfg, { host: 'h-a', scriptRel }),
    (err) => err && err.code === 'WAKE_BIND_AGENTS_MARKERS_INVALID',
  );

  // 2) docs/protocol.md 关键契约字符串与已删旧错误码
  const protocol = w71iFs.readFileSync(w71iPath.join(W71I_REPO_ROOT, 'docs', 'protocol.md'), 'utf8');
  for (const required of [
    'command-argv', 'argvTemplate', 'probe-wake', 'bind-wake', 'targetCheck', 'targetVerified',
    'config_changed', 'WAKE_CONFIG_CHANGED', 'WAKE_SWITCH_WORKER_STALE', 'WAKE_SWITCH_CONFIG_LOCK_BUSY',
    'pidAlive', 'config-bind.lock', 'TEAMWORK_BIND_STOP_WAIT_MS', 'HOST_TEXT_RE',
  ]) {
    w71iAssert.ok(protocol.includes(required), `protocol.md 缺少关键字符串：${required}`);
  }
  for (const removedCode of ['WAKE_BIND_FEDERATED_UNSUPPORTED', 'WAKE_BIND_AGENTS_HOST_UNKNOWN']) {
    w71iAssert.equal(protocol.includes(removedCode), false, `protocol.md 不得残留已删错误码：${removedCode}`);
  }
  const scriptFiles = [];
  const walkScripts = (dir) => {
    for (const entry of w71iFs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'test') continue;
      const full = w71iPath.join(dir, entry.name);
      if (entry.isDirectory()) walkScripts(full);
      else if (entry.isFile()) scriptFiles.push(full);
    }
  };
  walkScripts(W71I_SCRIPTS_DIR);
  w71iAssert.ok(scriptFiles.length > 5);
  for (const file of scriptFiles) {
    const text = w71iFs.readFileSync(file, 'utf8');
    for (const removedCode of ['WAKE_BIND_FEDERATED_UNSUPPORTED', 'WAKE_BIND_AGENTS_HOST_UNKNOWN']) {
      w71iAssert.equal(text.includes(removedCode), false, `scripts/ 非测试源码残留已删错误码：${file} (${removedCode})`);
    }
  }

  // 3) 模板、onboarding、wake-channels 历史注记、CHANGELOG、版本
  const agentsTemplate = w71iFs.readFileSync(w71iPath.join(W71I_REPO_ROOT, 'templates', 'AGENTS.teamwork.md'), 'utf8');
  w71iAssert.ok(agentsTemplate.includes('command-argv'));
  for (const required of [
    '任务版本（R/v）', '修订字段', '实际执行的任务版本（R/v）与执行批次',
    '监控布防（闭环）= 常驻 worker', '仅执行 `ensure` 不算布防完成',
    '结束回合 / 交报告前必检', '本机成员 watcher 异常兜底闭环', 'Computer Use',
    '人工 `pending` 轮询模式不挂 `wait`', '单独明确授权', '目标 Agent 对话',
    '保留现场并上报', '不反复 `ensure`', '一成员一张恢复卡',
    '继续手动 pending 轮询，不挂 `wait`',
  ]) {
    w71iAssert.ok(agentsTemplate.includes(required), `AGENTS 模板缺少必留子串：${required}`);
  }
  w71iAssert.match(agentsTemplate, /自动模式以该成员\s+`armed` 闭合/);

  const onboarding = w71iFs.readFileSync(w71iPath.join(W71I_REPO_ROOT, 'docs', 'agent-onboarding.md'), 'utf8')
    .replace(/\r\n/g, '\n');
  const onboardingLines = onboarding.split('\n').length - (onboarding.endsWith('\n') ? 1 : 0);
  w71iAssert.ok(onboardingLines >= 150 && onboardingLines <= 220, `Runbook 行数应在 150～220，实际 ${onboardingLines}`);
  const firstJson = /```json\n([\s\S]*?)\n```/.exec(onboarding);
  w71iAssert.ok(firstJson, '未找到 Runbook answers JSON 示例');
  const sampleAnswers = JSON.parse(firstJson[1]);
  w71iAssert.doesNotThrow(() => w71iNormalizeAnswers(sampleAnswers, 'Runbook 示例'));
  w71iAssert.deepEqual(sampleAnswers.executors, ['neko']);
  for (const forbidden of [
    'validateTeamworkConfig', '--force', 'WATCH_ACK_MISMATCH', '确认单', '522 行',
  ]) {
    w71iAssert.equal(onboarding.includes(forbidden), false, `Runbook 不得回流禁词：${forbidden}`);
  }

  const wakeChannels = w71iFs.readFileSync(w71iPath.join(W71I_REPO_ROOT, 'docs', 'wake-channels-design.md'), 'utf8');
  w71iAssert.ok(wakeChannels.includes('v0.7.1 演进注记'), 'wake-channels-design.md 缺少顶部 v0.7.1 注记');
  w71iAssert.ok(wakeChannels.includes('## 附：v0.7.1 泛化推送后端与探测选层变更注记'), '缺少文末 v0.7.1 注记节');
  w71iAssert.ok(wakeChannels.includes('## 6. 第一期范围裁剪（明确不做）'), '§6 历史原文应保留');
  w71iAssert.ok(wakeChannels.includes('- 不做 `command-argv` 通用占位符后端'), '§6 历史原文应保留');
  w71iAssert.ok(wakeChannels.includes('现行契约以 `docs/protocol.md` 与 `docs/wake-backend-generalization-design.md` 为准'));

  const changelog = w71iFs.readFileSync(w71iPath.join(W71I_REPO_ROOT, 'CHANGELOG.md'), 'utf8');
  const sectionMatches = [...changelog.matchAll(/^## \[([^\]]+)\]/gm)];
  w71iAssert.ok(sectionMatches.length > 0);
  w71iAssert.equal(sectionMatches[0][1], '0.8.0', 'CHANGELOG 首节必须为 [0.8.0]');
  w71iAssert.match(changelog, /^## \[0\.7\.1\](?: - \d{4}-\d{2}-\d{2})?\s*$/m);
  w71iAssert.ok(
    changelog.includes('[0.7.1]: https://github.com/Zehee/agentTeamWork/compare/v0.7.0...v0.7.1'),
    'CHANGELOG 底部缺少 0.7.1 compare 链接',
  );
  w71iAssert.ok(
    changelog.indexOf('[0.7.1]: https://github.com/Zehee/agentTeamWork/compare/v0.7.0...v0.7.1')
      < changelog.indexOf('[0.7.0]: https://github.com/Zehee/agentTeamWork/compare/v0.6.0...v0.7.0'),
    '0.7.1 compare 链接应在 0.7.0 上方',
  );
  w71iAssert.equal(W71I_HOST.length > 0, true);
});

// ---------------------------------------------------------------------------
// v0.8.0 integration：主脑 report push、init answers.wake、文档契约与边界回归
// ---------------------------------------------------------------------------
const ir80BossThread = '3f2a9c1e-5b7d-4e2f-9a1b-2c3d4e5f6a7b';

function ir80MakeInitRepo(root, name) {
  const repo = initGitRepo(path.join(root, name));
  fs.writeFileSync(path.join(repo, 'README.md'), `# ${name}\n`, 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  return repo;
}

function ir80FlatPushConfig() {
  return {
    agents: [
      {
        id: 'boss',
        role: 'coordinator',
        wake: {
          kind: 'codex-queue',
          threadId: ir80BossThread,
          binaryPath: process.execPath,
          timeoutMs: 3000,
          minIntervalMs: 0,
        },
      },
      { id: 'neko', role: 'executor', wake: { kind: 'manual-pending' } },
    ],
  };
}

async function ir80SeedReportPending({
  repo, stateDir, configRaw, reportName = 'report-r1-neko@boss.md', taskName = 'task-r1-boss@neko.md', agent = 'boss',
}) {
  const config = cfgI.validateTeamworkConfig(configRaw);
  const machine = cfgI.machineForHost(config, {});
  const mailboxRoot = path.join(repo, cfgI.mailboxScopeDir(config, machine));
  const reportDir = path.join(mailboxRoot, 'report');
  const taskDir = path.join(mailboxRoot, 'task');
  fs.mkdirSync(path.join(reportDir, 'archive'), { recursive: true });
  fs.mkdirSync(path.join(taskDir, 'archive'), { recursive: true });
  fs.writeFileSync(path.join(taskDir, taskName), '# wake task\n', 'utf8');
  fs.writeFileSync(path.join(reportDir, reportName), '# wake report\n', 'utf8');
  const delivery = await watchI.scanMailboxOnce({
    mode: 'report', agent, mailboxRoot, stateDir, config, machine, ackRetryMs: 60_000,
  });
  assert.ok(delivery, 'ir80SeedReportPending: scanMailboxOnce 未返回投递事件');
  await delivery.confirm({ requireAck: true });
  const statePath = path.join(stateDir, `report-${agent}.json`);
  const state = await snapI.readDeliveryState(statePath);
  assert.ok(state.pendingNotification?.id, 'ir80SeedReportPending: 状态缺少 pendingNotification');
  return { state, statePath, pending: state.pendingNotification, pendingId: state.pendingNotification.id };
}

function ir80SeedWorkerLock(stateDir, agent, mode = 'task', pid = process.pid) {
  wkiWriteJson(path.join(stateDir, `${mode}-${agent}.lock`), {
    pid,
    startedAt: new Date().toISOString(),
    mode,
    agent,
    token: `ir80-token-${mode}-${agent}`,
    hostname: '',
  });
}

function ir80ReportRecord(pendingId, overrides = {}) {
  return {
    v: 1,
    notificationId: pendingId,
    agent: 'boss',
    mode: 'report',
    status: 'failed',
    decisionReason: 'manual',
    spawnAt: Date.now() - 1000,
    lastSpawnAt: Date.now() - 1000,
    at: Date.now() - 1000,
    attemptId: 'ir80-attempt-1',
    pid: 1234,
    rc: 1,
    durationMs: 12,
    binaryResolved: null,
    errorCode: 'WAKE_SPAWN_FAILED',
    ...overrides,
  };
}

test('v0.8.0 I CLI 手动 wake --mode report：主树无 --agent 推 3 行指针、already_pushed 与拒绝路径', async (t) => {
  const setup = wkiSetup(t);
  const codexHome = wkiCodexHome(setup, [ir80BossThread]);
  const preload = wkiWritePreload(setup);
  const logPath = path.join(setup.root, 'report-manual-log.jsonl');
  const rawConfig = ir80FlatPushConfig();
  const repo = wkiMakeWakeRepo(setup, 'report-wake-repo', rawConfig);
  const stateDir = path.join(repo, 'scripts', '.run', 'mailbox-watch');
  const wakeEnv = {
    ...wkiIsolatedEnv(setup, codexHome),
    NODE_OPTIONS: wkiNodeOptions(preload),
    FAKE_MODE: 'ok',
    FAKE_LOG: logPath,
  };
  const seeded = await ir80SeedReportPending({ repo, stateDir, configRaw: rawConfig });
  const wakeReport = (extraArgs = [], env = wakeEnv, cwd = repo) => wkiCli(
    'mailbox-watch.mjs',
    ['wake', '--mode', 'report', '--state-dir', stateDir, ...extraArgs],
    { cwd, env },
  );

  const first = wakeReport();
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const firstJson = wkiParse(first);
  assert.equal(firstJson.status, 'pushed');
  assert.equal(firstJson.notificationId, seeded.pendingId);
  assert.equal(firstJson.rc, 0);
  const entries = wkiLogEntries(logPath);
  assert.equal(entries.length, 1);
  const pointer = wkiAssertQueueArgv(entries[0], ir80BossThread, [
    '[agentTeamWork 新报告推送]', 'pending --mode report', '--state-dir', '--work-root',
    '复审合入', seeded.pendingId,
  ]);
  assert.equal(pointer.includes('--agent'), false, `report 指针不得带 --agent：${pointer}`);
  const pointerLines = pointer.split(/\r?\n/);
  assert.equal(pointerLines.length, 3, pointer);
  assert.ok(pointerLines[0].startsWith(`[agentTeamWork 新报告推送] id=${seeded.pendingId} seq=`), pointerLines[0]);
  assert.ok(pointerLines[1].startsWith('node "') && pointerLines[1].includes('pending --mode report'), pointerLines[1]);
  assert.equal(pointerLines[2], '以 pending 输出为准，按 AGENTS 流程 ack 后复审合入。');
  const record = wkiReadJson(wakeI.wakeRecordPathFor(stateDir, seeded.pendingId));
  assert.equal(record.status, 'ok');
  assert.equal(record.mode, 'report');
  assert.equal(record.agent, 'boss');
  assert.equal(fs.existsSync(wakeI.wakeSuppressionPathFor(stateDir, 'report', 'boss')), false, 'report 推送不得写 suppression 文件');

  const second = wakeReport();
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.equal(wkiParse(second).status, 'already_pushed');
  assert.equal(wkiLogEntries(logPath).length, 1, 'already_pushed 不得重复 spawn');

  const withAgent = wakeReport(['--agent', 'boss']);
  assert.equal(withAgent.status, 1, withAgent.stdout + withAgent.stderr);
  assert.match(withAgent.stderr, /WATCH_BAD_ARGS/);
  assert.equal(wkiLogEntries(logPath).length, 1, '主脑传 --agent 不得 spawn');

  const sessionRepo = wkiMakeWakeRepo(setup, 'report-session-wait-repo', {
    agents: [
      { id: 'boss', role: 'coordinator' },
      { id: 'neko', role: 'executor', wake: { kind: 'manual-pending' } },
    ],
  });
  const sessionStateDir = path.join(sessionRepo, 'scripts', '.run', 'mailbox-watch');
  const notConfigured = wkiCli(
    'mailbox-watch.mjs',
    ['wake', '--mode', 'report', '--state-dir', sessionStateDir],
    { cwd: sessionRepo, env: wakeEnv },
  );
  assert.equal(notConfigured.status, 1, notConfigured.stdout + notConfigured.stderr);
  assert.equal(notConfigured.stdout.trim(), '', 'WAKE_NOT_CONFIGURED 时 stdout 必须为空');
  assert.match(notConfigured.stderr, /WAKE_NOT_CONFIGURED/);
  assert.ok(notConfigured.stderr.includes('codex-queue'), notConfigured.stderr);
  assert.ok(notConfigured.stderr.includes('command-argv'), notConfigured.stderr);
  assert.equal(wkiLogEntries(logPath).length, 1, 'WAKE_NOT_CONFIGURED 不得触碰 runner');
});

test('v0.8.0 I doctor report push：push-armed/push-failed 与 WAKE_UNCONSUMED 文案矩阵', async (t) => {
  const setup = wkiSetup(t);
  const codexHome = wkiCodexHome(setup, [ir80BossThread]);
  const rawConfig = ir80FlatPushConfig();
  const { repo, stateDir, runDoctor } = wkiInitDoctorRepo(setup, rawConfig, codexHome);
  const seeded = await ir80SeedReportPending({ repo, stateDir, configRaw: rawConfig });
  ir80SeedWorkerLock(stateDir, 'boss', 'report');
  ir80SeedWorkerLock(stateDir, 'neko', 'task');

  const armed = runDoctor();
  assert.equal(armed.status, 0, armed.stdout + armed.stderr);
  const armedJson = wkiParse(armed);
  assert.ok(armedJson);
  assert.equal(armedJson.summary.ok, true, JSON.stringify(armedJson.summary));
  const armedBoss = wkiIdentity(armedJson, 'report', 'boss');
  assert.ok(armedBoss);
  assert.equal(armedBoss.status, 'push-armed');
  assert.equal(armedBoss.armed, true);
  assert.equal(armedBoss.workerRunning, true);
  assert.equal(armedBoss.waitExpected, false);
  assert.equal(armedBoss.wake.kind, 'codex-queue');
  assert.equal(armedBoss.wake.waitExpected, false);
  const armedNeko = wkiIdentity(armedJson, 'task', 'neko');
  assert.equal(armedNeko.status, 'manual-armed');

  const recordPath = wakeI.wakeRecordPathFor(stateDir, seeded.pendingId);
  wkiWriteJson(recordPath, ir80ReportRecord(seeded.pendingId));
  const failed = runDoctor();
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  const failedJson = wkiParse(failed);
  const failedBoss = wkiIdentity(failedJson, 'report', 'boss');
  assert.equal(failedBoss.status, 'push-failed');
  assert.equal(failedBoss.armed, false);
  assert.equal(failedJson.summary.ok, false);
  const failedIssues = wkiIssues(failedJson, 'WAKE_PUSH_FAILED', 'warning');
  assert.ok(failedIssues.length >= 1, JSON.stringify(failedJson.issues));
  const failedDetail = failedIssues.find((issue) => issue.source === 'watcher:report:boss')?.detail
    ?? failedIssues.map((issue) => issue.detail).join('\n');
  assert.ok(failedDetail.includes('wake --mode report'), failedDetail);
  assert.ok(failedDetail.includes(seeded.pendingId), failedDetail);
  assert.equal(failedDetail.includes('wake --agent'), false, failedDetail);

  const oldState = wkiReadJson(seeded.statePath);
  oldState.pendingNotification.firstNotifiedAt = new Date(Date.now() - 11 * 60 * 1000).toISOString();
  oldState.pendingNotification.nextRetryAt = Date.now() + 600_000;
  wkiWriteAtomic(seeded.statePath, `${JSON.stringify(oldState, null, 2)}\n`);
  const okAt = Date.now() - 1000;
  wkiWriteJson(recordPath, ir80ReportRecord(seeded.pendingId, {
    status: 'ok', errorCode: null, rc: 0, durationMs: 15,
    spawnAt: okAt, lastSpawnAt: okAt, at: okAt, attemptId: 'ir80-attempt-ok',
  }));
  const okRes = runDoctor();
  assert.equal(okRes.status, 0, okRes.stdout + okRes.stderr);
  const okJson = wkiParse(okRes);
  assert.equal(okJson.summary.ok, true, JSON.stringify(okJson.summary));
  const okBoss = wkiIdentity(okJson, 'report', 'boss');
  assert.equal(okBoss.status, 'push-armed');
  assert.equal(okBoss.armed, true);
  assert.equal(okBoss.pending.id, seeded.pendingId);
  const notes = wkiAuditNotes(okJson, 'WAKE_UNCONSUMED', 'info');
  assert.ok(notes.length >= 1, JSON.stringify(okJson.auditNotes));
  assert.ok(notes[0].detail.includes(`批次 ${seeded.pendingId}`), notes[0].detail);
  assert.ok(notes[0].detail.includes('wake --mode report'), notes[0].detail);
  assert.equal(notes[0].detail.includes('wake --agent'), false, notes[0].detail);
  assert.equal((okJson.actionIssues ?? []).some((issue) => issue.code === 'WAKE_UNCONSUMED'), false);
});

test('v0.8.0 I init --answers wake：fresh 联邦与既有 flat 落盘规范化、清除、主脑提示与向后兼容', (t) => {
  const root = tempDir(t, 'atw-ir80-init-wake-');
  const upperThread = ir80BossThread.toUpperCase();

  const freshRepo = ir80MakeInitRepo(root, 'fresh-repo');
  const freshAnswers = {
    coordinator: 'boss',
    executors: ['neko'],
    roadmap: { mode: 'disable' },
    transport: { mode: 'disable' },
    commitAuthorized: true,
    createWorktrees: false,
    wake: {
      boss: { kind: 'codex-queue', threadId: upperThread },
      neko: { kind: 'manual-pending' },
    },
  };
  const freshAnswersPath = path.join(root, 'fresh-answers.json');
  writeJson(freshAnswersPath, freshAnswers);
  const freshBefore = snapshotTree(freshRepo);
  const freshPlanRes = runCli('init.mjs', ['--plan', '--answers', freshAnswersPath, '--dir', freshRepo], { cwd: freshRepo });
  assert.equal(freshPlanRes.status, 0, freshPlanRes.stdout + freshPlanRes.stderr);
  const freshPlan = parseJson(freshPlanRes);
  assert.equal(freshPlan.scenario, 'fresh');
  assert.deepEqual(freshPlan.blockers, []);
  assert.equal(freshPlan.config.action, 'created');
  assert.equal(freshPlan.roster.changes.action, 'created');
  assert.deepEqual(freshPlan.answers.wake, freshAnswers.wake);
  assert.ok(freshPlan.nextActions.some((line) => line.includes('队列推送唤醒')), JSON.stringify(freshPlan.nextActions));
  assert.ok(freshPlan.nextActions.some((line) => line.includes('主脑自身为 push')), JSON.stringify(freshPlan.nextActions));
  assert.deepEqual(snapshotTree(freshRepo), freshBefore, '--plan 不得写盘');

  const freshApplyRes = runCli('init.mjs', ['--yes', '--answers', freshAnswersPath, '--dir', freshRepo], { cwd: freshRepo });
  assert.equal(freshApplyRes.status, 0, freshApplyRes.stdout + freshApplyRes.stderr);
  const freshOut = parseJson(freshApplyRes);
  assert.ok(Array.isArray(freshOut.nextSteps), JSON.stringify(Object.keys(freshOut)));
  assert.ok(freshOut.nextSteps.some((line) => line.includes('队列推送唤醒')));
  assert.ok(freshOut.nextSteps.some((line) => line.includes('主脑自身为 push')));
  const freshConfig = JSON.parse(fs.readFileSync(path.join(freshRepo, 'teamwork.config.json'), 'utf8'));
  assert.equal(freshConfig.machines.length, 1);
  const freshAgents = freshConfig.machines[0].agents;
  assert.deepEqual(freshAgents.find((agent) => agent.id === 'boss').wake, {
    kind: 'codex-queue', threadId: ir80BossThread, timeoutMs: 15000, minIntervalMs: 10000,
  });
  assert.deepEqual(freshAgents.find((agent) => agent.id === 'neko').wake, { kind: 'manual-pending' });
  const freshAgentsText = fs.readFileSync(path.join(freshRepo, 'AGENTS.md'), 'utf8');
  const freshManaged = assertConciseAgentsSection(freshAgentsText);
  assert.ok(freshManaged.includes('pending --mode report'));
  assert.ok(freshManaged.includes('主脑 push'));
  assert.ok(freshManaged.includes('push/manual 不挂 wait'));

  const flatRepo = ir80MakeInitRepo(root, 'flat-repo');
  writeJson(path.join(flatRepo, 'teamwork.config.json'), {
    agents: [
      { id: 'boss', role: 'coordinator', host: HERE, wake: { kind: 'manual-pending' } },
      { id: 'neko', role: 'executor', wake: { kind: 'manual-pending' } },
      { id: 'puma', role: 'executor', wake: { kind: 'manual-pending' } },
    ],
  });
  git(flatRepo, ['add', '-A']);
  git(flatRepo, ['commit', '-q', '-m', 'config']);

  const nowakeAnswersPath = path.join(root, 'flat-nowake.json');
  writeJson(nowakeAnswersPath, { coordinator: 'boss' });
  const flatBefore = snapshotTree(flatRepo);
  const nowakePlanRes = runCli('init.mjs', ['--plan', '--answers', nowakeAnswersPath, '--dir', flatRepo], { cwd: flatRepo });
  assert.equal(nowakePlanRes.status, 0, nowakePlanRes.stdout + nowakePlanRes.stderr);
  const nowakePlan = parseJson(nowakePlanRes);
  assert.equal(Object.prototype.hasOwnProperty.call(nowakePlan.answers, 'wake'), false, '未传 wake 的 --plan answers 不应出现 wake 键');
  assert.deepEqual(snapshotTree(flatRepo), flatBefore, '向后兼容 --plan 不得写盘');

  const flatWake = {
    coordinator: 'boss',
    wake: {
      puma: { kind: 'codex-queue', threadId: upperThread },
      boss: null,
    },
  };
  const flatWakeAnswersPath = path.join(root, 'flat-wake.json');
  writeJson(flatWakeAnswersPath, flatWake);
  const flatPlanRes = runCli('init.mjs', ['--plan', '--answers', flatWakeAnswersPath, '--dir', flatRepo], { cwd: flatRepo });
  assert.equal(flatPlanRes.status, 0, flatPlanRes.stdout + flatPlanRes.stderr);
  const flatPlan = parseJson(flatPlanRes);
  assert.deepEqual(flatPlan.blockers, []);
  assert.equal(flatPlan.scenario, 'flat');
  assert.equal(flatPlan.config.action, 'updated');
  assert.equal(flatPlan.roster.changes.action, 'merged');
  assert.deepEqual(flatPlan.answers.wake, flatWake.wake);
  assert.deepEqual(snapshotTree(flatRepo), flatBefore, 'flat --plan 不得写盘');

  const flatApplyRes = runCli('init.mjs', ['--yes', '--answers', flatWakeAnswersPath, '--dir', flatRepo], { cwd: flatRepo });
  assert.equal(flatApplyRes.status, 0, flatApplyRes.stdout + flatApplyRes.stderr);
  const flatOut = parseJson(flatApplyRes);
  assert.ok(flatOut.nextSteps.some((line) => line.includes('队列推送唤醒')));
  assert.ok(flatOut.nextSteps.some((line) => line.includes('manual-pending 成员')));
  assert.equal(flatOut.nextSteps.some((line) => line.includes('主脑自身为 push')), false, '主脑 wake 清除后不再提示主脑 push');
  const flatConfig = JSON.parse(fs.readFileSync(path.join(flatRepo, 'teamwork.config.json'), 'utf8'));
  assert.equal(Array.isArray(flatConfig.agents), true, '非 force 的 flat 更新不应转为 machines');
  const flatBoss = flatConfig.agents.find((agent) => agent.id === 'boss');
  assert.equal('wake' in flatBoss, false, 'wake:null 清除主脑旧 wake');
  assert.deepEqual(flatConfig.agents.find((agent) => agent.id === 'puma').wake, {
    kind: 'codex-queue', threadId: ir80BossThread, timeoutMs: 15000, minIntervalMs: 10000,
  });
  assert.deepEqual(flatConfig.agents.find((agent) => agent.id === 'neko').wake, { kind: 'manual-pending' });
  const flatAgentsText = fs.readFileSync(path.join(flatRepo, 'AGENTS.md'), 'utf8');
  const flatManaged = assertConciseAgentsSection(flatAgentsText);
  assert.ok(flatManaged.includes('pending --mode report'));
  assert.ok(flatManaged.includes('push/manual 不挂 wait'));

  const forceRes = runCli('init.mjs', ['--yes', '--force', '--answers', flatWakeAnswersPath, '--dir', flatRepo], { cwd: flatRepo });
  assert.equal(forceRes.status, 0, forceRes.stdout + forceRes.stderr);
  const forceConfig = JSON.parse(fs.readFileSync(path.join(flatRepo, 'teamwork.config.json'), 'utf8'));
  assert.equal(Array.isArray(forceConfig.machines), true, 'flat + --force 应迁移为联邦 machines');
  const forceAgents = forceConfig.machines[0].agents;
  assert.equal('wake' in forceAgents.find((agent) => agent.id === 'boss'), false);
  assert.deepEqual(forceAgents.find((agent) => agent.id === 'puma').wake, {
    kind: 'codex-queue', threadId: ir80BossThread, timeoutMs: 15000, minIntervalMs: 10000,
  });

  const fedSetManualPath = path.join(root, 'fed-set-manual.json');
  fs.writeFileSync(fedSetManualPath, JSON.stringify({
    coordinator: 'boss', executors: ['neko', 'puma'], wake: { boss: { kind: 'manual-pending' } },
  }), 'utf8');
  const fedSetRes = runCli('init.mjs', ['--yes', '--answers', fedSetManualPath, '--dir', flatRepo], { cwd: flatRepo });
  assert.equal(fedSetRes.status, 0, fedSetRes.stdout + fedSetRes.stderr);
  const fedWithManual = JSON.parse(fs.readFileSync(path.join(flatRepo, 'teamwork.config.json'), 'utf8'));
  assert.deepEqual(fedWithManual.machines[0].agents.find((a) => a.id === 'boss').wake, { kind: 'manual-pending' });

  const fedClearPath = path.join(root, 'fed-clear.json');
  fs.writeFileSync(fedClearPath, JSON.stringify({
    coordinator: 'boss', executors: ['neko', 'puma'], wake: { boss: null },
  }), 'utf8');
  const fedClearPlanRes = runCli('init.mjs', ['--plan', '--answers', fedClearPath, '--dir', flatRepo], { cwd: flatRepo });
  assert.equal(fedClearPlanRes.status, 0, fedClearPlanRes.stdout + fedClearPlanRes.stderr);
  const fedClearPlan = parseJson(fedClearPlanRes);
  assert.equal(fedClearPlan.config.action, 'updated', '联邦段清除既有 wake 时 config.action 应为 updated');
  const fedClearRes = runCli('init.mjs', ['--yes', '--answers', fedClearPath, '--dir', flatRepo], { cwd: flatRepo });
  assert.equal(fedClearRes.status, 0, fedClearRes.stdout + fedClearRes.stderr);
  const fedCleared = JSON.parse(fs.readFileSync(path.join(flatRepo, 'teamwork.config.json'), 'utf8'));
  assert.equal('wake' in fedCleared.machines[0].agents.find((a) => a.id === 'boss'), false, '联邦机器段 wake:null 应删除已存在的 wake');
});

test('v0.8.0 I init --answers wake 错误通道：INIT_BAD_ANSWERS 与 INIT_CONFIG_INVALID 零写盘', (t) => {
  const root = tempDir(t, 'atw-ir80-init-errors-');
  const repo = ir80MakeInitRepo(root, 'error-repo');
  const before = snapshotTree(repo);
  const writeAnswers = (name, payload) => {
    const file = path.join(root, name);
    writeJson(file, payload);
    return file;
  };
  const expectBadAnswers = (label, file) => {
    const res = runCli('init.mjs', ['--plan', '--answers', file, '--dir', repo], { cwd: repo });
    assert.notEqual(res.status, 0, `${label}: ${res.stdout}${res.stderr}`);
    assert.equal(res.stdout.trim(), '', `${label}: INIT_BAD_ANSWERS 时 stdout 应为空`);
    assert.match(res.stderr, /INIT_BAD_ANSWERS/, `${label}: ${res.stderr}`);
    assert.deepEqual(snapshotTree(repo), before, `${label}: 不得写盘`);
  };

  expectBadAnswers('wake 字符串', writeAnswers('bad-string.json', {
    coordinator: 'boss', executors: ['neko'], wake: 'oops',
  }));
  const protoFile = path.join(root, 'bad-proto.json');
  fs.writeFileSync(protoFile, '{"coordinator":"boss","executors":["neko"],"wake":{"__proto__":null}}\n', 'utf8');
  expectBadAnswers('wake __proto__', protoFile);
  expectBadAnswers('wake 未知成员', writeAnswers('bad-unknown.json', {
    coordinator: 'boss', executors: ['neko'], wake: { ghost: { kind: 'manual-pending' } },
  }));
  expectBadAnswers('wake 指向 subagent', writeAnswers('bad-subagent.json', {
    coordinator: 'boss', executors: ['neko'], subagents: ['helper'], wake: { helper: { kind: 'manual-pending' } },
  }));
  expectBadAnswers('wake 指向远端 executor', writeAnswers('bad-remote.json', {
    coordinator: 'boss',
    executors: ['neko'],
    remoteExecutors: [{ id: 'rem', host: 'REMOTE-HOST-X' }],
    wake: { rem: { kind: 'manual-pending' } },
  }));

  const expectConfigInvalid = (label, file) => {
    const planRes = runCli('init.mjs', ['--plan', '--answers', file, '--dir', repo], { cwd: repo });
    assert.notEqual(planRes.status, 0, `${label}: --plan 应失败`);
    const plan = parseJson(planRes);
    assert.ok(plan, `${label}: --plan 有 blockers 时仍应输出 JSON：${planRes.stdout}`);
    assert.ok(plan.blockers.some((blocker) => blocker.code === 'INIT_CONFIG_INVALID'),
      `${label}: ${JSON.stringify(plan.blockers)}`);
    assert.deepEqual(snapshotTree(repo), before, `${label}: --plan 不得写盘`);
    const yesRes = runCli('init.mjs', ['--yes', '--answers', file, '--dir', repo], { cwd: repo });
    assert.notEqual(yesRes.status, 0, `${label}: --yes 应失败`);
    assert.equal(yesRes.stdout.trim(), '', `${label}: --yes 失败时 stdout 应为空`);
    assert.match(yesRes.stderr, /INIT_CONFIG_INVALID/, `${label}: ${yesRes.stderr}`);
    assert.deepEqual(snapshotTree(repo), before, `${label}: --yes 不得写盘`);
  };

  expectConfigInvalid('非法 UUID', writeAnswers('bad-uuid.json', {
    coordinator: 'boss',
    executors: ['neko'],
    wake: { boss: { kind: 'codex-queue', threadId: 'not-a-uuid' } },
  }));
  expectConfigInvalid('重复 threadId', writeAnswers('dup-uuid.json', {
    coordinator: 'boss',
    executors: ['neko'],
    wake: {
      boss: { kind: 'codex-queue', threadId: ir80BossThread },
      neko: { kind: 'codex-queue', threadId: ir80BossThread },
    },
  }));
  expectConfigInvalid('push 含未知 wake 字段', writeAnswers('unknown-wake-key.json', {
    coordinator: 'boss',
    executors: ['neko'],
    wake: { boss: { kind: 'codex-queue', threadId: ir80BossThread, bogus: 1 } },
  }));
  expectConfigInvalid('session-wait 携带 push 字段', writeAnswers('session-wait-extra.json', {
    coordinator: 'boss',
    executors: ['neko'],
    wake: { boss: { kind: 'session-wait', extraArgs: ['x'] } },
  }));
});

test('v0.8.0 I 文档与版本契约补充：AGENTS 主脑 push 句、protocol/runbook、演进注记与 CHANGELOG', () => {
  const scriptRel = 'scripts/agentTeamWork';
  const roadmap = { designDir: 'design', file: 'roadmap.md', milestonesDir: 'milestones' };
  const longId = `mac-${'1'.repeat(32)}`;
  const longHost = `Mac-${'1'.repeat(32)}.local`;
  const layered = agentsSection(
    { coordinator: 'boss', host: longHost }, scriptRel, `agentTeamWork/${longId}`, longId, roadmap,
    { hasPush: true, hasManual: true },
  );
  const start = layered.indexOf('<!-- agentTeamWork:START -->');
  const end = layered.indexOf('<!-- agentTeamWork:END -->') + '<!-- agentTeamWork:END -->'.length;
  const managed = layered.slice(start, end);
  assert.ok(managed.includes('pending --mode report'));
  assert.ok(managed.includes('主脑 push'));
  assert.ok(managed.includes('主脑 push：不挂 wait'));
  assert.ok(managed.includes('复审合入'));
  assert.ok(managed.includes('wake --mode report'));
  assert.ok(managed.split(/\r?\n/).length <= 38, `分层受管段应 <=38 行：${managed.split(/\r?\n/).length}`);
  assert.ok(Buffer.byteLength(managed, 'utf8') <= 4500, `分层受管段应 <=4500B：${Buffer.byteLength(managed, 'utf8')}`);
  const plain = agentsSection({ coordinator: 'boss', host: 'host-a' }, scriptRel, 'agentTeamWork/m1', 'm1', roadmap);
  assert.equal(plain.includes('pending --mode report'), false);
  assert.equal(plain.includes('主脑 push'), false);
  assert.equal(plain.includes('主脑 push'), false);
  assert.ok(plain.includes('自动模式（默认）闭环'));

  const protocol = fs.readFileSync(path.join(repoRoot, 'docs', 'protocol.md'), 'utf8').replace(/\r\n/g, '\n');
  for (const required of [
    'WAKE_RESUME_FAILED', 'wake --mode report', '主脑 report 域换层 SOP', 'stop --mode report',
    '`init --answers`', '顶层 `wake` 映射', 'INIT_BAD_ANSWERS', 'INIT_CONFIG_INVALID',
  ]) {
    assert.ok(protocol.includes(required), `protocol.md 缺少 v0.8.0 契约：${required}`);
  }
  const runbook = fs.readFileSync(path.join(repoRoot, 'docs', 'agent-onboarding.md'), 'utf8').replace(/\r\n/g, '\n');
  for (const required of [
    'answers.wake', 'INIT_BAD_ANSWERS', 'INIT_CONFIG_INVALID', 'wake --mode report', '主脑换层 SOP', 'push-armed',
  ]) {
    assert.ok(runbook.includes(required), `Runbook 缺少 v0.8.0 契约：${required}`);
  }
  const template = fs.readFileSync(path.join(repoRoot, 'templates', 'AGENTS.teamwork.md'), 'utf8');
  for (const required of ['[agentTeamWork 新报告推送]', 'wake --mode report', 'stop --mode report', 'pending --mode report']) {
    assert.ok(template.includes(required), `AGENTS 模板缺少 v0.8.0 契约：${required}`);
  }
  const wakeChannels = fs.readFileSync(path.join(repoRoot, 'docs', 'wake-channels-design.md'), 'utf8');
  assert.ok(wakeChannels.includes('v0.7.1 演进注记'));
  assert.ok(wakeChannels.includes('v0.8.0 演进注记'));
  const changelog = fs.readFileSync(path.join(repoRoot, 'CHANGELOG.md'), 'utf8');
  assert.ok(changelog.includes('## [0.8.0]'));
  assert.ok(changelog.indexOf('## [0.8.0]') < changelog.indexOf('## [0.7.1]'), 'CHANGELOG 0.8.0 应在 0.7.1 之前');
  const c080Section = changelog.slice(changelog.indexOf('## [0.8.0]'), changelog.indexOf('## [0.7.1]'));
  assert.ok(c080Section.includes('已知边界（未验证项）'), 'CHANGELOG [0.8.0] 必须披露模型端到端未验证边界');
  assert.ok(protocol.includes('--plan --answers') && protocol.includes('--yes --answers'),
    '主脑换层 SOP 必须给出非交互 --answers 命令');
  assert.ok(!/4\. \*\*同步 AGENTS\*\*[^\n]*在主树执行 `init --dir <REPO>`/.test(protocol), 'SOP 不得只给裸 init --dir');
  assert.ok(runbook.includes('--plan --answers') && runbook.includes('--yes --answers'));
  assert.ok(changelog.includes('[0.8.0]: https://github.com/Zehee/agentTeamWork/compare/v0.7.1...v0.8.0'));
  assert.equal(initI2.FRAMEWORK_VERSION, '0.8.0');
  const initSource = fs.readFileSync(path.join(repoRoot, 'scripts', 'init.mjs'), 'utf8');
  assert.match(initSource, /export const FRAMEWORK_VERSION = '0\.8\.0';/);
});

test('v0.8.0 I status/ensurePassiveHint/bind-wake/probe-wake 边界回归', async (t) => {
  const setup = wkiSetup(t);
  const codexHome = wkiCodexHome(setup, [ir80BossThread]);
  const rawConfig = ir80FlatPushConfig();
  const repo = wkiMakeWakeRepo(setup, 'report-boundary-repo', rawConfig);
  const stateDir = path.join(repo, 'scripts', '.run', 'mailbox-watch');
  const configPath = path.join(repo, 'teamwork.config.json');
  const env = wkiIsolatedEnv(setup, codexHome);
  const seeded = await ir80SeedReportPending({ repo, stateDir, configRaw: rawConfig });

  const statusRes = wkiCli('mailbox-watch.mjs', [
    'status', '--mode', 'report', '--state-dir', stateDir,
  ], { cwd: repo, env });
  assert.equal(statusRes.status, 0, statusRes.stdout + statusRes.stderr);
  const statusJson = wkiParse(statusRes);
  assert.deepEqual(statusJson.wake, { kind: 'codex-queue', waitExpected: false });
  assert.equal(statusJson.mode, 'report');
  assert.equal(statusJson.agent, 'boss');
  assert.equal(statusJson.pending.id, seeded.pendingId);
  assert.equal(statusJson.pending.sequence, seeded.pending.sequence);
  assert.ok(Array.isArray(statusJson.pending.events));
  assert.equal(statusJson.pending.events.length, seeded.pending.events.length);

  const hintDefault = watchI.ensurePassiveHint(5, 'n-1', 5);
  const hintTask = watchI.ensurePassiveHint(5, 'n-1', 5, 'task');
  const hintReport = watchI.ensurePassiveHint(5, 'n-1', 5, 'report');
  assert.equal(hintDefault, hintTask, 'ensurePassiveHint 默认 mode=task 输出不变');
  assert.ok(hintTask.includes('读取本批任务'));
  assert.ok(hintTask.includes('不挂 wait'));
  assert.ok(hintReport.includes('本批报告'), hintReport);
  assert.ok(hintReport.includes('不挂 wait'), hintReport);
  assert.notEqual(hintReport, hintTask);
  const ensureResult = await watchI.ensureReport(seeded.statePath, seeded.state, null, false, 'report');
  assert.deepEqual(ensureResult.nextAction, { action: 'passive_poll' });
  assert.ok(ensureResult.next.includes('本批报告'), ensureResult.next);
  assert.ok(ensureResult.next.includes('不挂 wait'), ensureResult.next);

  const configBefore = fs.readFileSync(configPath, 'utf8');
  const bindBoss = wkiCli('mailbox-watch.mjs', [
    'bind-wake', '--agent', 'boss', '--kind', 'manual-pending',
    '--config', configPath, '--state-dir', stateDir, '--work-root', repo,
  ], { cwd: repo, env });
  assert.equal(bindBoss.status, 1, bindBoss.stdout + bindBoss.stderr);
  assert.match(bindBoss.stderr, /WATCH_BAD_ARGS/);
  assert.equal(fs.readFileSync(configPath, 'utf8'), configBefore, 'bind-wake 拒绝主脑后配置不得变化');

  const probeRes = wkiCli('mailbox-watch.mjs', [
    'probe-wake', '--config', configPath, '--state-dir', stateDir, '--work-root', repo,
  ], { cwd: repo, env });
  assert.equal(probeRes.status, 0, probeRes.stdout + probeRes.stderr);
  const probeJson = wkiParse(probeRes);
  assert.equal(probeJson.status, 'ok');
  assert.equal(probeJson.probed, 1);
  assert.deepEqual(probeJson.items.map((item) => item.agent), ['neko']);
  assert.equal(probeJson.items.some((item) => item.agent === 'boss'), false);
  const probeBoss = wkiCli('mailbox-watch.mjs', [
    'probe-wake', '--agent', 'boss', '--config', configPath, '--state-dir', stateDir, '--work-root', repo,
  ], { cwd: repo, env });
  assert.equal(probeBoss.status, 1, probeBoss.stdout + probeBoss.stderr);
  assert.match(probeBoss.stderr, /WATCH_BAD_ARGS/);
});
