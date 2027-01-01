// smoke.mjs · 协作框架端到端冒烟（临时仓真跑，不碰真实项目）
// 覆盖：identity init/whoami、mailbox-watch 事件投递与收信、主脑 host 绑定强制、
//       gate-lock 获取/状态/释放、worktree-sync status、chain-status 全状态推导、
//       init 开箱即用与路线规则注入、roadmap 配置校验、
//       fail-closed 故障注入（状态/锁/身份损坏、配置校验器非法组合、换基校验分支）、
//       BOM 容忍与未知参数 fail-closed、at-least-once 重投与特殊路径、
//       路线治理工具（roadmap-status 双轴推导 / check-roadmap 机检）。
// 用法：node scripts/test/smoke.mjs
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateTeamworkConfig } from '../lib/teamwork-config.mjs';

const scriptsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HERE = os.hostname();

function samePath(left, right) {
  const normalize = (value) => {
    let resolved = path.resolve(value);
    try {
      resolved = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
    } catch { /* 路径不存在时回退字面 resolve */ }
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
}

// 环境隔离：TEAMWORK_* 是进程级注入缝，绝不能从宿主开发环境泄漏进测试子进程
//（否则 --config/--agent/host 会被外部设置劫持，冒烟在开发机上不可复现，R9 P2）。
const BASE_ENV = { ...process.env, TEAMWORK_WATCH_NO_REARM: '1' };
for (const key of ['TEAMWORK_CONFIG', 'TEAMWORK_AGENT', 'TEAMWORK_HOST',
  'TEAMWORK_GATE_LOCK_PATH', 'TEAMWORK_GATE_LOCK_TOKEN', 'TEAMWORK_GATE_LOCK_OWNER']) {
  delete BASE_ENV[key];
}

// 检查项总数正本：新增/删除检查后必须同步本常量与 README 验证表（发布一致性测试会机检二者一致）
const EXPECTED_CHECKS = 251;

let passed = 0;
let failed = 0;
const failures = [];

function check(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  ok  ${name}`);
  } else {
    failed += 1;
    failures.push(`${name}${detail ? ` —— ${detail}` : ''}`);
    console.log(`FAIL  ${name}${detail ? ` —— ${detail}` : ''}`);
  }
}

function run(script, args, options = {}) {
  const result = spawnSync('node', [path.join(scriptsDir, script), ...args], {
    cwd: options.cwd,
    env: { ...BASE_ENV, ...(options.env ?? {}) },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function git(cwd, args) {
  const result = spawnSync('git', args, {
    cwd, encoding: 'utf8', windowsHide: true,
    env: { ...BASE_ENV, GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'user.email', GIT_CONFIG_VALUE_0: 'smoke@test', GIT_CONFIG_KEY_1: 'user.name', GIT_CONFIG_VALUE_1: 'smoke' },
  });
  if (result.error || result.status !== 0) {
    throw new Error(`git ${args.join(' ')}: ${result.stderr ?? result.error?.message}`);
  }
  return result.stdout.trim();
}

// ---------- 布景：临时主仓 + 花名名册 + 一个执行树 ----------
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'teamwork-stand-'));
const main = path.join(root, 'proj-main');
fs.mkdirSync(main);
git(main, ['init', '-b', 'master']);
fs.mkdirSync(path.join(main, 'agentTeamWork', 'task', 'archive'), { recursive: true });
fs.mkdirSync(path.join(main, 'agentTeamWork', 'report', 'archive'), { recursive: true });
const config = {
  mailboxDir: 'agentTeamWork',
  agents: [
    { id: 'boss', role: 'coordinator', host: HERE, title: '主脑' },
    { id: 'neko', role: 'executor', worktree: 'proj-neko', host: HERE },
    { id: 'tora', role: 'executor', worktree: 'proj-tora', host: 'OTHER-MACHINE' },
    { id: 'helper-a', role: 'subagent' },
  ],
};
fs.writeFileSync(path.join(main, 'teamwork.config.json'), `${JSON.stringify(config, null, 2)}\n`);
fs.writeFileSync(path.join(main, 'README.md'), '# smoke\n');
git(main, ['add', '-A']);
git(main, ['commit', '-m', 'init']);
git(main, ['worktree', 'add', '--detach', '../proj-neko']);
const neko = path.join(root, 'proj-neko');

console.log('== identity ==');
{
  const who1 = run('identity.mjs', ['whoami'], { cwd: neko });
  check('worktree 目录名兜底识别 neko', who1.status === 0 && who1.stdout.includes('"agent": "neko"') && who1.stdout.includes('worktree-dir'), who1.stderr);
}

console.log('== 主脑 host 绑定 ==');
{
  const whoMain = run('identity.mjs', ['whoami'], { cwd: main });
  check('主树解析为主脑（host 匹配）', whoMain.status === 0 && whoMain.stdout.includes('"role": "coordinator"'), whoMain.stderr);

  // 把主脑绑定改到他机 → 主树不得再以主脑身份行动
  const shifted = JSON.parse(fs.readFileSync(path.join(main, 'teamwork.config.json'), 'utf8'));
  shifted.agents[0].host = 'OTHER-MACHINE';
  fs.writeFileSync(path.join(main, 'teamwork.config.json'), JSON.stringify(shifted));
  const denied = run('mailbox-watch.mjs', ['--interval-ms', '100'], { cwd: main });
  check('他机主树监控报告箱被拒绝', denied.status !== 0 && denied.stderr.includes('WATCH_COORDINATOR_HOST_MISMATCH'), denied.stderr);
  const spoofed = run('mailbox-watch.mjs', ['--interval-ms', '100'], { cwd: main, env: { TEAMWORK_HOST: 'OTHER-MACHINE' } });
  check('TEAMWORK_HOST 伪造无效（P0）', spoofed.status !== 0 && spoofed.stderr.includes('WATCH_COORDINATOR_HOST_MISMATCH'), spoofed.stderr);
  const initBoss = run('identity.mjs', ['init', '--agent', 'boss'], { cwd: main });
  check('他机声明主脑身份被拒绝', initBoss.status !== 0 && initBoss.stderr.includes('IDENTITY_COORDINATOR_HOST_MISMATCH'));
  fs.writeFileSync(path.join(main, 'teamwork.config.json'), `${JSON.stringify(config, null, 2)}\n`);
}

console.log('== worktree-sync（信箱尚无活跃文件） ==');
{
  const status = run('worktree-sync.mjs', ['status'], { cwd: main });
  let parsed = null;
  try { parsed = JSON.parse(status.stdout); } catch { /* noop */ }
  check('status 可解析', status.status === 0 && parsed !== null, status.stderr);
  const nekoRow = parsed?.worktrees?.find((row) => row.alias === 'neko');
  const toraRow = parsed?.worktrees?.find((row) => row.alias === 'tora');
  check('neko 已注册且为本机托管', nekoRow?.registered === true && nekoRow?.remote === false);
  check('tora 标记为他机托管', toraRow?.remote === true && toraRow?.registered === false);
  const head = git(main, ['rev-parse', 'HEAD']);
  const sync = run('worktree-sync.mjs', ['sync', 'neko', '--to', head], { cwd: main });
  check('同基 sync = unchanged', sync.status === 0 && sync.stdout.includes('"unchanged"'), sync.stdout + sync.stderr);
  const syncInline = run('worktree-sync.mjs', ['sync', 'neko', `--to=${head}`], { cwd: main });
  check('--to=<SHA> 内联形式等价解析（R6 P1）', syncInline.status === 0 && syncInline.stdout.includes('"unchanged"'), syncInline.stdout + syncInline.stderr);
}

console.log('== identity init（写身份文件） ==');
{
  const init = run('identity.mjs', ['init', '--agent', 'neko'], { cwd: neko });
  check('identity init 成功', init.status === 0 && init.stdout.includes('"initialized"'), init.stderr);
  check('身份文件已写入', fs.existsSync(path.join(neko, '.teamwork-identity.json')));
  check('.gitignore 已登记', fs.readFileSync(path.join(neko, '.gitignore'), 'utf8').includes('.teamwork-identity.json'));

  const again = run('identity.mjs', ['init', '--agent', 'tora'], { cwd: neko });
  check('同树换绑被拒绝', again.status !== 0 && again.stderr.includes('IDENTITY_CONFLICT'));

  const bad = run('identity.mjs', ['init', '--agent', 'ghost'], { cwd: main });
  check('名册外花名被拒绝', bad.status !== 0 && bad.stderr.includes('IDENTITY_UNKNOWN_AGENT'));

  // CLI 解析回归：--config=<路径> 内联形式必须真实生效，不得静默回落默认配置（R6 P1）
  const whoInline = run('identity.mjs', ['whoami', '--config=/nonexistent/tw-alt.json'], { cwd: neko });
  check('identity --config= 内联形式生效（缺文件显式报错）', whoInline.status !== 0
    && whoInline.stderr.includes('配置文件不存在'), whoInline.stderr);
}

console.log('== mailbox-watch ==');
{
  fs.writeFileSync(path.join(main, 'agentTeamWork', 'task', 'task-demo-boss@neko.md'), '# 任务\n');
  const hit = run('mailbox-watch.mjs', ['--interval-ms', '100'], { cwd: neko });
  check('执行者收到新任务事件', hit.status === 0 && hit.stdout.includes('new_task=1') && hit.stdout.includes('taskname=demo'), hit.stderr + hit.stdout);

  fs.writeFileSync(path.join(main, 'agentTeamWork', 'report', 'report-demo-neko@boss.md'), '# 报告\n');
  const hitBoss = run('mailbox-watch.mjs', ['--interval-ms', '100'], { cwd: main });
  check('主脑收到新报告事件', hitBoss.status === 0 && hitBoss.stdout.includes('new_report=1') && hitBoss.stdout.includes('taskname=demo'), hitBoss.stderr + hitBoss.stdout);

  fs.writeFileSync(path.join(main, 'agentTeamWork', 'report', 'report-demo2-neko@boss.md'), '# 报告2\n');
  const hit2 = run('mailbox-watch.mjs', ['--interval-ms', '100'], { cwd: main });
  check('已消费事件不重投、只报新件', hit2.status === 0 && hit2.stdout.includes('new_report=1') && hit2.stdout.includes('taskname=demo2'), hit2.stdout);

  // CLI 越权：--mode 与解析身份不一致必须拒绝（P1-1）；--agent 冒名主脑必须拒绝（P2-4）
  const modeAbuse = run('mailbox-watch.mjs', ['--mode', 'report', '--agent', 'neko', '--interval-ms', '100'], { cwd: main });
  check('--mode 与角色不一致被拒', modeAbuse.status !== 0 && modeAbuse.stderr.includes('WATCH_BAD_ARGS'), modeAbuse.stderr);
  const bossFake = run('mailbox-watch.mjs', ['--agent', 'boss', '--interval-ms', '100'], { cwd: main });
  check('--agent 冒名主脑被拒', bossFake.status !== 0 && bossFake.stderr.includes('主脑身份不能由 CLI'), bossFake.stderr);

  // TEAMWORK_AGENT 是文档化解析链第 2 级（协议 §5）：CLI 只过滤转发该变量，
  // 执行者可经环境变量自报身份；主树因此解析为执行者而非主脑（R6 P1）
  fs.writeFileSync(path.join(main, 'agentTeamWork', 'task', 'task-agentenv-boss@neko.md'), '# 任务\n');
  const envAgent = run('mailbox-watch.mjs', ['--interval-ms', '100'], { cwd: main, env: { TEAMWORK_AGENT: 'neko' } });
  check('TEAMWORK_AGENT 解析执行者身份并收任务', envAgent.status === 0
    && envAgent.stdout.includes('new_task=1') && envAgent.stdout.includes('taskname=agentenv'), envAgent.stderr + envAgent.stdout);
  fs.rmSync(path.join(main, 'agentTeamWork', 'task', 'task-agentenv-boss@neko.md'));

  // CLI 解析回归：--config=<路径> 内联形式必须真实生效（R6 P1）
  const inlineCfg = run('mailbox-watch.mjs', ['--config=/nonexistent/tw-alt.json', '--interval-ms', '100'], { cwd: main });
  check('mailbox-watch --config= 内联形式生效（缺文件显式报错）', inlineCfg.status !== 0
    && inlineCfg.stderr.includes('配置文件不存在'), inlineCfg.stderr);

  // 同身份仅一份（真实断言）：后台常驻 watcher 落锁后，第二实例必须被拒
  const lockFile = path.join(main, 'scripts', '.run', 'mailbox-watch', 'report-boss.lock');
  const { spawn: spawnWatch } = await import('node:child_process');
  const first = spawnWatch('node', [path.join(scriptsDir, 'mailbox-watch.mjs'), '--interval-ms', '100'], {
    cwd: main, windowsHide: true, stdio: 'ignore', env: BASE_ENV,
  });
  let locked = false;
  for (let i = 0; i < 100; i += 1) {
    if (fs.existsSync(lockFile)) { locked = true; break; }
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
  check('首个 watcher 已落锁', locked);
  const second = run('mailbox-watch.mjs', ['--interval-ms', '100'], { cwd: main });
  check('同身份第二实例显式拒绝', second.status !== 0 && second.stderr.includes('WATCH_ALREADY_RUNNING'), second.stderr);
  first.kill();
  await new Promise((resolve) => first.once('exit', resolve));
  const third = spawnWatch('node', [path.join(scriptsDir, 'mailbox-watch.mjs'), '--interval-ms', '100'], {
    cwd: main, windowsHide: true, stdio: 'ignore', env: BASE_ENV,
  });
  await new Promise((resolve) => { setTimeout(resolve, 1500); });
  check('持有者退出后可重新布防', third.exitCode === null);
  third.kill();
  await new Promise((resolve) => third.once('exit', resolve));
}

console.log('== worktree-sync 阻塞与回滚 ==');
{
  const head = git(main, ['rev-parse', 'HEAD']);
  const mailbox = path.join(main, 'agentTeamWork');
  const held = [];
  // 先挂起 neko 的活跃任务/报告，再逐一构造阻塞场景；挂起文件移出信箱，
  // 否则它们是活跃区未命名文件，会按新协议触发 mailbox-abnormal fail-closed
  const holdDir = path.join(root, 'held-mailbox');
  fs.mkdirSync(holdDir, { recursive: true });
  for (const [kind, file] of [['task', 'task-demo-boss@neko.md'], ['report', 'report-demo-neko@boss.md'], ['report', 'report-demo2-neko@boss.md']]) {
    const src = path.join(mailbox, kind, file);
    if (fs.existsSync(src)) {
      const dest = path.join(holdDir, `${kind}-${file}`);
      fs.renameSync(src, dest);
      held.push({ src, dest });
    }
  }
  const restoreHeld = () => {
    for (const { src, dest } of held) fs.renameSync(dest, src);
  };
  // 清出 neko 的 untracked 文件（身份文件/.gitignore），段尾恢复
  const stashDir = path.join(root, 'neko-stash');
  fs.mkdirSync(stashDir);
  const stashed = [];
  for (const f of ['.teamwork-identity.json', '.gitignore']) {
    const p = path.join(neko, f);
    if (fs.existsSync(p)) {
      fs.renameSync(p, path.join(stashDir, f));
      stashed.push(f);
    }
  }
  const restoreStash = () => {
    for (const f of stashed) fs.renameSync(path.join(stashDir, f), path.join(neko, f));
  };

  fs.writeFileSync(path.join(mailbox, 'task', 'task-demo-boss@neko.md'), '# 任务\n');
  const syncActive = run('worktree-sync.mjs', ['sync', 'neko', '--to', head], { cwd: main });
  check('活跃任务/报告 = blocked', syncActive.stdout.includes('"active-task-or-report"'), syncActive.stdout);
  fs.rmSync(path.join(mailbox, 'task', 'task-demo-boss@neko.md'));

  fs.writeFileSync(path.join(neko, 'junk.txt'), 'dirty\n');
  const syncDirty = run('worktree-sync.mjs', ['sync', 'neko', '--to', head], { cwd: main });
  check('脏树 = blocked', syncDirty.stdout.includes('"dirty-worktree"'), syncDirty.stdout);
  fs.rmSync(path.join(neko, 'junk.txt'));

  fs.writeFileSync(path.join(neko, 'local-commit.txt'), 'x\n');
  git(neko, ['add', '-A']);
  git(neko, ['commit', '-m', 'local']);
  const syncUnmerged = run('worktree-sync.mjs', ['sync', 'neko', '--to', head], { cwd: main });
  check('未合入提交 = blocked', syncUnmerged.stdout.includes('"unmerged-commits"'), syncUnmerged.stdout);
  git(neko, ['reset', '--hard', head]);

  const syncRemote = run('worktree-sync.mjs', ['sync', 'tora', '--to', head], { cwd: main });
  check('他机托管 = blocked remote-agent', syncRemote.stdout.includes('"remote-agent"'), syncRemote.stdout);

  // glob 语义：'**/' 前缀允许零层目录（P2-8）
  const { matchDependencyHooks } = await import(new URL('../worktree-sync.mjs', import.meta.url));
  const globHits = matchDependencyHooks(['requirements.txt', 'platform/a/requirements-dev.txt'],
    [{ match: ['**/requirements*.txt'], command: ['x'] }]);
  check('glob **/ 允许零层目录', globHits.length === 1 && globHits[0].hits.length === 2, JSON.stringify(globHits));

  // 依赖钩子失败 = 回滚到原基线
  const mainCfg = JSON.parse(fs.readFileSync(path.join(main, 'teamwork.config.json'), 'utf8'));
  mainCfg.dependencyHooks = [{ match: ['**/*.txt'], command: ['node', '-e', 'process.exit(3)'] }];
  fs.writeFileSync(path.join(main, 'teamwork.config.json'), JSON.stringify(mainCfg));
  fs.writeFileSync(path.join(main, 'hook.txt'), 'trigger\n');
  git(main, ['add', '-A']);
  git(main, ['commit', '-m', 'hook']);
  const head2 = git(main, ['rev-parse', 'HEAD']);
  const syncFail = run('worktree-sync.mjs', ['sync', 'neko', '--to', head2], { cwd: main });
  const nekoHeadAfter = git(neko, ['rev-parse', 'HEAD']);
  check('钩子失败 = failed 且回滚到原基线', syncFail.stdout.includes('"failed"')
    && syncFail.stdout.includes('回滚') && nekoHeadAfter === head,
  syncFail.stdout + syncFail.stderr + `HEAD=${nekoHeadAfter}`);
  delete mainCfg.dependencyHooks;
  fs.writeFileSync(path.join(main, 'teamwork.config.json'), JSON.stringify(mainCfg));
  restoreHeld();
  restoreStash();
}

console.log('== gate-lock ==');
{
  const lockPath = path.join(root, 'gate.lock');
  const env = { TEAMWORK_GATE_LOCK_PATH: lockPath };
  // 常驻持有者：run -- 包装一个存活 20s 的子进程（负载下启动慢，留足窗口）
  const { spawn } = await import('node:child_process');
  const hold = spawn('node', [path.join(scriptsDir, 'gate-lock.mjs'), 'run', '--',
    'node', '-e', 'setTimeout(() => {}, 20000)'], {
    cwd: main, env: { ...BASE_ENV, ...env }, windowsHide: true, stdio: 'ignore',
  });
  // 轮询等持有者落锁（Windows 身份探针冷启动可能 ~2s）
  let locked = false;
  for (let i = 0; i < 100; i += 1) {
    if (fs.existsSync(lockPath)) { locked = true; break; }
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
  check('常驻持有者已落锁', locked);
  const busy = run('gate-lock.mjs', ['acquire', 'other'], { cwd: main, env });
  check('活跃持有者期间互斥拒绝', busy.status !== 0 && busy.stderr.includes('互斥拒绝'), busy.stderr);
  hold.kill(); // 结束后继等待（陈旧锁由接管路径回收）
  await new Promise((resolve) => hold.once('exit', resolve));

  const {
    acquireGateLock, releaseGateLock, releaseRemoteGateLock, channelPathFor, canonicalizeLockPath,
    verifyGateLockOwnership,
  } = await import(new URL('../gate-lock.mjs', import.meta.url));
  const h = await acquireGateLock('smoke', { lockPath });
  check('持有者退出后接管获取', typeof h.token === 'string' && h.token.length > 0 && h.owned === true);
  const syncHead = git(main, ['rev-parse', 'HEAD']);
  const nekoBeforeLockedSync = git(neko, ['rev-parse', 'HEAD']);
  const lockedSync = run('worktree-sync.mjs', ['sync', 'neko', '--to', syncHead], { cwd: main, env });
  check('worktree-sync 遇门禁锁不动工作树', lockedSync.status !== 0
    && lockedSync.stdout.includes('互斥拒绝') && git(neko, ['rev-parse', 'HEAD']) === nekoBeforeLockedSync,
  lockedSync.stdout + lockedSync.stderr);
  const rel = await releaseGateLock(h);
  check('释放锁', rel.released === true, JSON.stringify(rel));

  const aliasLockPath = process.platform === 'win32'
    ? lockPath.replace(/^([a-zA-Z]):/, (match) => match[0] === match[0].toLowerCase()
      ? match.toUpperCase() : match.toLowerCase())
    : `${root}/./gate.lock`;
  const canonical = await canonicalizeLockPath(lockPath);
  const canonicalAlias = await canonicalizeLockPath(aliasLockPath);
  check('同锁路径别名得到同一身份与通道前缀', canonical === canonicalAlias
    && channelPathFor(lockPath, 'same-token') === channelPathFor(aliasLockPath, 'same-token'),
  `${canonical} != ${canonicalAlias}`);
  const aliasHolder = await acquireGateLock('alias-holder', { lockPath });
  fs.rmSync(lockPath, { force: true });
  let aliasError = null;
  try {
    await acquireGateLock('alias-must-not-run', { lockPath: aliasLockPath });
  } catch (error) {
    aliasError = error;
  }
  check('锁被删后路径别名仍拒绝双持', aliasError?.name === 'GateLockBusyError'
    && aliasError?.holder?.reason === 'previous-generation-alive', String(aliasError));
  await releaseGateLock(aliasHolder);

  let scanError = null;
  try {
    await acquireGateLock('scan-failure', {
      lockPath, channelScanner: async () => { throw new Error('scan-down'); },
    });
  } catch (error) {
    scanError = error;
  }
  check('旧代扫描失败分类且不落锁', scanError?.name === 'GateLockUnavailableError'
    && scanError?.code === 'GATE_LOCK_UNAVAILABLE' && !fs.existsSync(lockPath), String(scanError));

  // CLI acquire 常驻；release 必须由持有者同时删锁、关通道，随后立即可再获取
  const cliHold = spawn('node', [path.join(scriptsDir, 'gate-lock.mjs'), 'acquire', 'cli-holder'], {
    cwd: main, env: { ...BASE_ENV, ...env }, windowsHide: true, stdio: 'ignore',
  });
  let cliLocked = false;
  for (let i = 0; i < 100; i += 1) {
    if (fs.existsSync(lockPath)) { cliLocked = true; break; }
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
  check('CLI acquire 已落锁', cliLocked);
  const busyCli = run('gate-lock.mjs', ['acquire', 'other'], { cwd: main, env });
  check('CLI acquire 构成互斥', busyCli.status !== 0 && busyCli.stderr.includes('互斥拒绝'), busyCli.stderr);
  const cliToken = cliLocked ? JSON.parse(fs.readFileSync(lockPath, 'utf8')).token : '';
  const wrongRelease = run('gate-lock.mjs', ['release', '--token=wrong-token'], { cwd: main, env });
  check('错误 token 拒绝且输出不泄露真实凭据', wrongRelease.status !== 0
    && wrongRelease.stdout.includes('token-mismatch') && !wrongRelease.stdout.includes(cliToken),
  wrongRelease.stdout + wrongRelease.stderr);
  const safeStatus = run('gate-lock.mjs', ['status'], { cwd: main, env });
  check('status 脱敏且保持只读', safeStatus.status === 0 && safeStatus.stdout.includes('[redacted]')
    && !safeStatus.stdout.includes(cliToken) && fs.existsSync(lockPath), safeStatus.stdout + safeStatus.stderr);
  const cliRelease = run('gate-lock.mjs', ['release', `--token=${cliToken}`], { cwd: main, env });
  check('CLI release 真实释放且报成功', cliRelease.status === 0
    && cliRelease.stdout.includes('"released":true'), cliRelease.stdout + cliRelease.stderr);
  const cliExit = cliHold.exitCode !== null ? cliHold.exitCode : await Promise.race([
    new Promise((resolve) => cliHold.once('exit', resolve)),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 10_000)),
  ]);
  check('CLI release 后持锁进程退出', cliExit === 0 && !fs.existsSync(lockPath), String(cliExit));
  if (cliHold.exitCode === null) cliHold.kill();

  const child = run('gate-lock.mjs', ['run', '--', 'node', '-e', 'process.exit(0)'], { cwd: main, env });
  check('CLI release 后可立即再获取', child.status === 0, child.stderr);

  // 释放异常路径（锁文件被删）必须正常退出，不挂死（P1：通道泄漏）
  const releaseMissing = run('gate-lock.mjs', ['run', '--', 'node', '-e',
    'require("fs").rmSync(process.env.TEAMWORK_GATE_LOCK_PATH,{force:true})'], { cwd: main, env });
  check('锁文件被删后 run 仍正常退出', releaseMissing.status === 0, releaseMissing.stderr);

  // 系统无关活性通道：嵌套重入全平台可用（不再依赖 OS 进程启动身份）
  const nested = run('gate-lock.mjs', ['run', '--', 'node', path.join(scriptsDir, 'gate-lock.mjs'),
    'run', '--', 'node', '-e', 'process.exit(0)'], { cwd: main, env });
  check('嵌套 gate-lock run（同源重入）', nested.status === 0, nested.stderr);
  const nestedAcquire = run('gate-lock.mjs', ['run', '--', 'node', path.join(scriptsDir, 'gate-lock.mjs'),
    'acquire', 'inner'], { cwd: main, env });
  check('CLI 重入 acquire 显式拒绝且不持锁', nestedAcquire.status !== 0
    && nestedAcquire.stderr.includes('GATE_LOCK_REENTRANT_ACQUIRE') && !fs.existsSync(lockPath),
  nestedAcquire.stdout + nestedAcquire.stderr);
  const outsideRelease = run('gate-lock.mjs', ['release', '--token=none'], {
    cwd: root, env: { TEAMWORK_GATE_LOCK_PATH: '' },
  });
  check('仓外 release 无显式锁路径时明确拒绝', outsideRelease.status !== 0
    && outsideRelease.stderr.includes('GATE_LOCK_CONTEXT_REQUIRED'), outsideRelease.stderr);

  const releaseChanged = run('gate-lock.mjs', ['run', '--', 'node', '-e',
    'const fs=require("fs");const p=process.env.TEAMWORK_GATE_LOCK_PATH;const r=JSON.parse(fs.readFileSync(p,"utf8"));r.token="thief";fs.writeFileSync(p,JSON.stringify(r))'],
  { cwd: main, env });
  check('锁 token 被改后 run 仍正常退出', releaseChanged.status === 0, releaseChanged.stderr);
  fs.rmSync(lockPath, { force: true });

  // 同步并发：恰好一个常驻持有者，其余全部得是分类后的互斥错误
  const racers = Array.from({ length: 6 }, (_, index) => {
    const child = spawn('node', [path.join(scriptsDir, 'gate-lock.mjs'), 'acquire', `race-${index}`], {
      cwd: main, env: { ...BASE_ENV, ...env }, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    });
    const item = { child, stderr: '' };
    child.stderr.on('data', (chunk) => { item.stderr += String(chunk); });
    return item;
  });
  for (let i = 0; i < 200; i += 1) {
    const alive = racers.filter((item) => item.child.exitCode === null);
    if (alive.length === 1 && racers.length - alive.length === 5 && fs.existsSync(lockPath)) break;
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
  const raceWinners = racers.filter((item) => item.child.exitCode === null);
  const raceLosers = racers.filter((item) => item.child.exitCode !== null);
  check('同步并发 acquire 恰好一个持有者', raceWinners.length === 1 && raceLosers.length === 5,
    `winners=${raceWinners.length} losers=${raceLosers.length}`);
  check('并发失败者均为互斥错误且无裸 EADDRINUSE', raceLosers.length === 5
    && raceLosers.every((item) => item.child.exitCode !== 0
      && item.stderr.includes('互斥拒绝') && !item.stderr.includes('EADDRINUSE')),
  raceLosers.map((item) => item.stderr).join('\n'));
  if (raceWinners.length === 1 && fs.existsSync(lockPath)) {
    const raceToken = JSON.parse(fs.readFileSync(lockPath, 'utf8')).token;
    run('gate-lock.mjs', ['release', `--token=${raceToken}`], { cwd: main, env });
  }
  for (const item of raceWinners) {
    if (item.child.exitCode === null) item.child.kill();
  }

  // 锁文件被外部删除但旧通道仍活：必须发现旧代并拒绝双持；旧持有者收尾后可恢复
  const orphanHolder = await acquireGateLock('orphan-holder', { lockPath });
  fs.rmSync(lockPath, { force: true });
  let orphanError = null;
  try {
    await acquireGateLock('must-not-run', { lockPath });
  } catch (error) {
    orphanError = error;
  }
  check('锁文件被删但旧持有者仍活 = 拒绝并行', orphanError?.name === 'GateLockBusyError'
    && orphanError?.holder?.reason === 'previous-generation-alive', String(orphanError));
  await releaseGateLock(orphanHolder);
  const recovered = await acquireGateLock('recovered', { lockPath });
  check('旧代通道关闭后可重新获取', recovered.owned === true);
  await releaseGateLock(recovered);

  // 库层默认远程释放：锁文件已删也能经旧代通道收尾；重复释放共享同一终态
  const remoteHandle = await acquireGateLock('remote-library', { lockPath, allowRemoteRelease: true });
  fs.rmSync(lockPath, { force: true });
  const orphanRelease = await releaseRemoteGateLock(lockPath, remoteHandle.token);
  await remoteHandle.releasePromise;
  check('库层默认处理器可远程释放孤儿通道', orphanRelease.released === true
    && orphanRelease.reason === 'remote-orphan-release' && remoteHandle.state === 'released',
  JSON.stringify(orphanRelease));
  const repeatReleaseA = releaseGateLock(remoteHandle);
  const repeatReleaseB = releaseGateLock(remoteHandle);
  const repeatResults = await Promise.all([repeatReleaseA, repeatReleaseB]);
  check('释放幂等且重复调用共享同一 Promise', repeatReleaseA === repeatReleaseB
    && repeatResults.every((result) => result.reason === 'missing') && remoteHandle.state === 'released');

  // 通道启动注入缝：假通道不触发真实网络，关闭语义仍走完整释放路径
  let injectedClosed = false;
  const injected = await acquireGateLock('injected', {
    lockPath,
    channelStarter: async (pathForLock, token) => ({
      path: `injected-${token}`, close: async () => { injectedClosed = true; },
    }),
  });
  await releaseGateLock(injected);
  check('channelStarter 注入缝覆盖启动与关闭', injected.channel.path.startsWith('injected-') && injectedClosed);

  // 陈旧通道：锁记录指向不存在的通道 → 确证陈旧，可接管
  const staleRecord = {
    version: 4, pid: process.pid, owner: 'ghost', startedAt: new Date().toISOString(),
    token: 'stale-token', channel: channelPathFor(lockPath, 'stale-token'), remoteRelease: false,
  };
  fs.writeFileSync(lockPath, `${JSON.stringify(staleRecord)}\n`, 'utf8');
  const h2 = await acquireGateLock('after-stale', { lockPath });
  check('陈旧通道可接管', typeof h2.token === 'string' && h2.owned === true);
  const rel2 = await releaseGateLock(h2);
  check('接管后可释放', rel2.released === true, JSON.stringify(rel2));

  fs.writeFileSync(lockPath, `${JSON.stringify({ ...staleRecord, token: 12345 })}\n`, 'utf8');
  let corruptError = null;
  try {
    await acquireGateLock('corrupt', { lockPath });
  } catch (error) {
    corruptError = error;
  }
  check('损坏锁记录显式归因且不自动接管', corruptError?.name === 'GateLockCorruptError'
    && corruptError?.code === 'GATE_LOCK_CORRUPT' && fs.existsSync(lockPath), String(corruptError));
  fs.rmSync(lockPath, { force: true });

  // 公开 API：长管线每个 phase 前核验所有权（协议 §7）——根/重入/失锁三分支
  {
    const apiLock = path.join(root, 'api-verify.lock');
    const held = await acquireGateLock('api-verify', { lockPath: apiLock });
    const vRoot = await verifyGateLockOwnership(held);
    check('verifyGateLockOwnership 根持有者 ok', vRoot.ok === true && vRoot.mode === 'root', JSON.stringify(vRoot));
    const apiRecord = JSON.parse(fs.readFileSync(apiLock, 'utf8'));
    const vReentrant = await verifyGateLockOwnership({ path: apiLock, token: apiRecord.token, owned: false });
    check('verifyGateLockOwnership 重入句柄 ok', vReentrant.ok === true && vReentrant.mode === 'reentrant', JSON.stringify(vReentrant));
    let lostErr = null;
    try { await verifyGateLockOwnership({ path: apiLock, token: 'wrong-token', owned: false }); } catch (error) { lostErr = error; }
    check('verifyGateLockOwnership token 不符 → OWNERSHIP_LOST',
      lostErr?.code === 'GATE_LOCK_OWNERSHIP_LOST', String(lostErr));
    fs.rmSync(apiLock, { force: true });
    let missingErr = null;
    try { await verifyGateLockOwnership(held); } catch (error) { missingErr = error; }
    check('verifyGateLockOwnership 锁消失 → lock-missing',
      missingErr?.code === 'GATE_LOCK_OWNERSHIP_LOST' && missingErr?.reason === 'lock-missing', String(missingErr));
    await releaseGateLock(held);
  }
  // 错误路径：锁路径指向目录 = 显式错误；status 对损坏锁只读输出 record:null
  {
    const dirLock = path.join(root, 'dir-lock');
    fs.mkdirSync(dirLock);
    const dirResult = run('gate-lock.mjs', ['acquire', 'dir-owner'], { cwd: main, env: { TEAMWORK_GATE_LOCK_PATH: dirLock } });
    check('锁路径为目录 → 显式错误', dirResult.status !== 0 && dirResult.stderr.includes('gate-lock'), dirResult.stderr);
    const badLockPath = path.join(root, 'garbage.lock');
    fs.writeFileSync(badLockPath, 'garbage-not-json');
    const garbageStatus = run('gate-lock.mjs', ['status'], { cwd: main, env: { TEAMWORK_GATE_LOCK_PATH: badLockPath } });
    check('status 损坏锁 → record:null 只读', garbageStatus.status === 0
      && garbageStatus.stdout.includes('"record": null'), garbageStatus.stdout + garbageStatus.stderr);
  }

  const relativeEnv = { TEAMWORK_GATE_LOCK_PATH: 'scripts/.run/shared-relative.lock' };
  const relativeMain = run('gate-lock.mjs', ['status'], { cwd: main, env: relativeEnv });
  const relativeNeko = run('gate-lock.mjs', ['status'], { cwd: neko, env: relativeEnv });
  const mainIdentity = JSON.parse(relativeMain.stdout).path;
  const nekoIdentity = JSON.parse(relativeNeko.stdout).path;
  check('相对锁路径跨工作树锚定同一主仓身份', relativeMain.status === 0 && relativeNeko.status === 0
    && mainIdentity === nekoIdentity && mainIdentity === (await canonicalizeLockPath(path.join(main, 'scripts/.run/shared-relative.lock'))),
  `${mainIdentity} != ${nekoIdentity}`);
}

console.log('== gate-lock 修复回归（R5 P2） ==');
{
  const {
    acquireGateLock, releaseGateLock, releaseRemoteGateLock, canonicalizeLockPath, channelPathFor,
  } = await import(new URL('../gate-lock.mjs', import.meta.url));
  const { spawn: spawnFix } = await import('node:child_process');

  // P2-1：错误对象与释放结果不得携带真实 token（JSON.stringify(err) 也不得泄露）
  {
    const p2Lock = path.join(root, 'p2-1.lock');
    const h = await acquireGateLock('p2-1', { lockPath: p2Lock });
    let busyError = null;
    try { await acquireGateLock('p2-1-other', { lockPath: p2Lock }); } catch (error) { busyError = error; }
    check('P2-1 互斥错误对象不含真实 token',
      busyError !== null && !JSON.stringify(busyError).includes(h.token)
      && !String(busyError.message).includes(h.token), JSON.stringify(busyError));
    const rec = JSON.parse(fs.readFileSync(p2Lock, 'utf8'));
    rec.token = 'thief-token';
    fs.writeFileSync(p2Lock, JSON.stringify(rec));
    const rel = await releaseGateLock(h);
    check('P2-1 释放失败结果不含真实 token',
      rel.released === false && rel.reason === 'token-mismatch'
      && !JSON.stringify(rel).includes(h.token), JSON.stringify(rel));
    fs.rmSync(p2Lock, { force: true });
  }

  // P2-2：status 真正只读（不建父目录）；获取路径仍规范创建；两种身份语义一致
  {
    const readOnlyRepo = path.join(root, 'p2-2-repo');
    fs.mkdirSync(readOnlyRepo, { recursive: true });
    git(readOnlyRepo, ['init', '-b', 'master']);
    const p2Lock = path.join(readOnlyRepo, 'scripts', '.run', 'gate.lock');
    const idBefore = await canonicalizeLockPath(p2Lock, undefined, { createParent: false });
    const statusOnly = run('gate-lock.mjs', ['status'], { cwd: readOnlyRepo, env: { TEAMWORK_GATE_LOCK_PATH: p2Lock } });
    check('P2-2 status 不创建锁父目录',
      statusOnly.status === 0 && !fs.existsSync(path.dirname(p2Lock)), statusOnly.stdout + statusOnly.stderr);
    const created = await acquireGateLock('p2-2', { lockPath: p2Lock });
    check('P2-2 获取路径仍会规范创建父目录', fs.existsSync(path.dirname(p2Lock)));
    const idAfter = await canonicalizeLockPath(p2Lock, undefined, { createParent: false });
    check('P2-2 父目录不存在/存在两种身份一致', idBefore === idAfter, `${idBefore} != ${idAfter}`);
    await releaseGateLock(created);
    fs.rmSync(path.join(readOnlyRepo, 'scripts'), { recursive: true, force: true });
  }

  // P2-3：释放窗口 fail-closed 保留，文案可区分「正常收尾」与「锁文件被外部删除」
  {
    const p2Lock = path.join(root, 'p2-3a.lock');
    const h = await acquireGateLock('p2-3a', { lockPath: p2Lock });
    h.channel?.markReleasing?.();
    fs.rmSync(p2Lock, { force: true });
    let err = null;
    try { await acquireGateLock('p2-3a-other', { lockPath: p2Lock }); } catch (error) { err = error; }
    check('P2-3 正常收尾窗口可辨识（fail-closed 仍在）',
      err?.holder?.reason === 'previous-generation-alive'
      && String(err?.holder?.detail).includes('正在正常收尾'), String(err?.holder?.detail));
    await releaseGateLock(h);

    const p2Lock2 = path.join(root, 'p2-3b.lock');
    const h2 = await acquireGateLock('p2-3b', { lockPath: p2Lock2 });
    fs.rmSync(p2Lock2, { force: true });
    let err2 = null;
    try { await acquireGateLock('p2-3b-other', { lockPath: p2Lock2 }); } catch (error) { err2 = error; }
    check('P2-3 外部删锁与正常收尾可区分',
      err2?.holder?.reason === 'previous-generation-alive'
      && !String(err2?.holder?.detail).includes('正在正常收尾')
      && String(err2?.holder?.detail).includes('外部删除'), String(err2?.holder?.detail));
    await releaseGateLock(h2);
  }

  // P2-4：unix 通道名长度受 sun_path 限制约束，且名称内保留 pid（死 PID 证据）
  {
    const sample = channelPathFor(path.join(root, 'p2-4.lock'), 'token-for-length');
    const name = sample.split(/[\\/]/).pop();
    const pid36 = process.pid.toString(36);
    check('P2-4 通道名长度 ≤40 且保留 pid 与代标识',
      name.length <= 40 && name.includes(pid36) && /-[0-9a-f]{6}(?:\.sock)?$/.test(name),
      `len=${name.length} name=${name}`);
    const unixPathLen = os.tmpdir().length + 1 + name.length + (process.platform === 'win32' ? 0 : 5);
    check('P2-4 unix 通道路径长度留有余量（≤103）', unixPathLen <= 103, `len=${unixPathLen}`);
  }

  // P2-5：进程内已知通道缓存命中即 fail-closed（免全量枚举）；未命中回退完整扫描
  {
    const p2Lock = path.join(root, 'p2-5.lock');
    const h = await acquireGateLock('p2-5', { lockPath: p2Lock });
    fs.rmSync(p2Lock, { force: true });
    let scanCalls = 0;
    let err = null;
    try {
      await acquireGateLock('p2-5-other', {
        lockPath: p2Lock,
        channelScanner: async () => { scanCalls += 1; return []; },
      });
    } catch (error) { err = error; }
    check('P2-5 已知通道缓存命中即 fail-closed（不触发全量枚举）',
      scanCalls === 0 && err?.holder?.reason === 'previous-generation-alive',
      `scanCalls=${scanCalls} err=${err}`);
    await releaseGateLock(h);

    const freshLock = path.join(root, 'p2-5-fresh.lock');
    let freshScans = 0;
    const fresh = await acquireGateLock('p2-5-fresh', {
      lockPath: freshLock,
      channelScanner: async () => { freshScans += 1; return []; },
    });
    check('P2-5 缓存未命中回退完整扫描', freshScans >= 1 && fresh.owned === true, `freshScans=${freshScans}`);
    await releaseGateLock(fresh);
  }

  // P2-6：错误活候选已在缓存时仍须完整扫描，逐个尝试并安全回退到正确持有者
  {
    const p2Lock = path.join(root, 'p2-6.lock');
    const p2Env = { ...BASE_ENV, TEAMWORK_GATE_LOCK_PATH: p2Lock };
    const holder = spawnFix('node', [path.join(scriptsDir, 'gate-lock.mjs'), 'acquire', 'p2-6'],
      { cwd: main, env: p2Env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    const holderExit = new Promise((resolve) => holder.once('exit', resolve));
    const bogusPath = channelPathFor(p2Lock, 'p2-6-bogus');
    const bogusServer = net.createServer((conn) => {
      let buffer = '';
      conn.on('data', (chunk) => {
        buffer += String(chunk);
        let request;
        try { request = JSON.parse(buffer); } catch { return; }
        conn.end(JSON.stringify({
          pid: process.pid, trusted: false, accepted: false, releasing: false, cmd: request.cmd,
        }));
      });
      conn.on('error', () => {});
    });
    try {
      let p2Locked = false;
      let rec = null;
      for (let i = 0; i < 100; i += 1) {
        if (fs.existsSync(p2Lock)) {
          try {
            const candidate = JSON.parse(fs.readFileSync(p2Lock, 'utf8'));
            if (candidate.token && candidate.channel) {
              rec = candidate;
              p2Locked = true;
              break;
            }
          } catch { /* 锁记录仍在写入 */ }
        }
        await new Promise((resolve) => { setTimeout(resolve, 100); });
      }
      await new Promise((resolve, reject) => {
        bogusServer.once('error', reject);
        bogusServer.listen(bogusPath, resolve);
      });
      fs.rmSync(p2Lock, { force: true });
      const seeded = p2Locked ? await releaseRemoteGateLock(p2Lock, rec.token, {
        channelScanner: async () => [
          { path: bogusPath, probe: { status: 'alive-untrusted', detail: 'pid=0' } },
        ],
      }) : { released: false, reason: 'not-started' };
      const res = p2Locked ? await releaseRemoteGateLock(p2Lock, rec.token, {
        channelScanner: async () => ([
          { path: bogusPath, probe: { status: 'alive-untrusted', detail: 'pid=0' } },
          { path: rec.channel, probe: { status: 'alive-trusted', detail: `pid=${rec.pid}` } },
        ]),
      }) : { released: false, reason: 'not-started' };
      check('P2-6 缓存错误候选不遮蔽完整扫描与释放回退',
        seeded.released === false && seeded.reason === 'release-rejected'
        && res.released === true && res.reason === 'remote-orphan-release',
        JSON.stringify({ seeded, res }));
    } finally {
      if (holder.exitCode === null && holder.signalCode === null) holder.kill();
      await holderExit;
      if (bogusServer.listening) {
        bogusServer.closeAllConnections?.();
        await new Promise((resolve) => bogusServer.close(resolve));
      }
    }
  }

  // P2-7：仓外 + 相对 TEAMWORK_GATE_LOCK_PATH → 所有入口显式拒绝，不得退到框架目录
  {
    const outsideOptions = { cwd: root, env: { TEAMWORK_GATE_LOCK_PATH: 'scripts/.run/gate.lock' } };
    const outsideRelative = run('gate-lock.mjs', ['status'], outsideOptions);
    const outsideRun = run('gate-lock.mjs', ['run', '--', 'node', '-e', 'process.exit(0)'], outsideOptions);
    const outsideAcquire = run('gate-lock.mjs', ['acquire', 'outside'], outsideOptions);
    check('P2-7 仓外相对锁路径在 status/run/acquire 均显式拒绝',
      [outsideRelative, outsideRun, outsideAcquire].every((result) => result.status !== 0
        && result.stderr.includes('GATE_LOCK_CONTEXT_REQUIRED')),
      [outsideRelative, outsideRun, outsideAcquire].map((result) => result.stdout + result.stderr).join('\n'));
  }

  // 锁身份补充：纯路径函数不使用 dev/ino，换掉锁文件不改变身份
  {
    const p2Lock = path.join(root, 'p2-8.lock');
    const idBefore = await canonicalizeLockPath(p2Lock);
    const h = await acquireGateLock('p2-8', { lockPath: p2Lock });
    await releaseGateLock(h);
    fs.writeFileSync(p2Lock, 'replaced');   // 新 inode
    const idAfter = await canonicalizeLockPath(p2Lock);
    check('P2-8 锁身份与文件 inode 无关（纯路径函数）', idBefore === idAfter, `${idBefore} != ${idAfter}`);
    fs.rmSync(p2Lock, { force: true });
  }

  // P2-9：损坏记录报错文案不重复
  {
    const p2Lock = path.join(root, 'p2-9.lock');
    fs.writeFileSync(p2Lock, JSON.stringify({ version: 4, pid: process.pid, token: 12345, owner: 'x' }));
    let err = null;
    try { await acquireGateLock('p2-9', { lockPath: p2Lock }); } catch (error) { err = error; }
    const message = String(err?.message ?? '');
    const repeats = message.split('人工核处后删除').length - 1;
    check('P2-9 损坏记录文案不重复',
      err?.code === 'GATE_LOCK_CORRUPT' && repeats === 1, message);
    fs.rmSync(p2Lock, { force: true });
  }
}

console.log('== chain-status ==');
{
  const mailbox = path.join(main, 'agentTeamWork');
  const st1 = run('chain-status.mjs', [], { cwd: main });
  check('任务+报告活跃 = 待复审', st1.stdout.includes('待复审') && st1.stdout.includes('demo'), st1.stdout + st1.stderr);

  // 多轮同挂活跃区：R0 task+report + R1 task → 当前轮是 R1，状态 = 返工中（P1-2）
  fs.writeFileSync(path.join(mailbox, 'task', 'task-demoR1-boss@neko.md'), '# R1\n');
  const stMulti = run('chain-status.mjs', [], { cwd: main });
  check('多轮同挂 = 返工中（R1）而非待复审（R0）', stMulti.stdout.includes('返工中') && stMulti.stdout.includes('R1'), stMulti.stdout);
  fs.rmSync(path.join(mailbox, 'task', 'task-demoR1-boss@neko.md'));

  // 报告接收方不是主脑 = 异常（P2-14）
  fs.writeFileSync(path.join(mailbox, 'report', 'report-demo-neko@neko.md'), '# 错地址\n');
  const stAddr = run('chain-status.mjs', [], { cwd: main });
  check('报告接收方非主脑 = 异常', stAddr.status !== 0 && stAddr.stdout.includes('接收方'), stAddr.stdout);
  fs.rmSync(path.join(mailbox, 'report', 'report-demo-neko@neko.md'));

  // 信箱目录不存在 = 显式异常而非「信箱为空」假绿（P2-5）
  const emptyRepo = path.join(root, 'no-mailbox');
  fs.mkdirSync(emptyRepo);
  git(emptyRepo, ['init', '-b', 'master']);
  // 框架不预设名册：先给一份最小名册，把「信箱目录缺失」这条语义单独隔离出来
  fs.writeFileSync(path.join(emptyRepo, 'teamwork.config.json'), JSON.stringify({
    mailboxDir: 'agentTeamWork',
    agents: [
      { id: 'boss', role: 'coordinator' },
      { id: 'neko', role: 'executor', worktree: 'wt-neko' },
    ],
  }));
  const stMissing = run('chain-status.mjs', [], { cwd: emptyRepo });
  check('信箱目录缺失 = CHAIN_MAILBOX_MISSING', stMissing.status !== 0 && stMissing.stdout.includes('CHAIN_MAILBOX_MISSING'), stMissing.stdout + stMissing.stderr);

  // 框架不预设名册：没有 teamwork.config.json 时显式失败，绝不回退样例名册
  const noConfigRepo = path.join(root, 'no-config');
  fs.mkdirSync(noConfigRepo);
  git(noConfigRepo, ['init', '-b', 'master']);
  const stNoConfig = run('chain-status.mjs', [], { cwd: noConfigRepo });
  check('缺 teamwork.config.json = 显式失败（不预设名册）',
    stNoConfig.status !== 0 && stNoConfig.stderr.includes('不预设名册'), stNoConfig.stdout + stNoConfig.stderr);
  check('demo2 无任务书 = 异常', st1.status !== 0 || st1.stdout.includes('异常'), st1.stdout);

  // 归档 demo 全链 + 清理 demo2 → 全归档完成
  for (const kind of ['task', 'report']) {
    const file = kind === 'task' ? 'task-demo-boss@neko.md' : 'report-demo-neko@boss.md';
    fs.renameSync(path.join(mailbox, kind, file), path.join(mailbox, kind, 'archive', file));
  }
  fs.renameSync(path.join(mailbox, 'report', 'report-demo2-neko@boss.md'), path.join(mailbox, 'report', 'archive', 'report-demo2-neko@boss.md'));
  fs.writeFileSync(path.join(mailbox, 'task', 'archive', 'task-demo2-boss@neko.md'), '# 任务2\n');
  const st2 = run('chain-status.mjs', ['--json'], { cwd: main });
  check('全归档 = 归档完成且无异常', st2.status === 0 && st2.stdout.includes('归档完成'), st2.stdout + st2.stderr);

  // 返工轮：R1 任务书活跃
  fs.writeFileSync(path.join(mailbox, 'task', 'task-demoR1-boss@neko.md'), '# 返工\n');
  const st3 = run('chain-status.mjs', [], { cwd: main });
  check('新 R 轮任务书 = 返工中', st3.status === 0 && st3.stdout.includes('返工中'), st3.stdout + st3.stderr);

  // 同轮 task+report 同在活跃区 = 待复审（正常形态，非冲突）
  fs.writeFileSync(path.join(mailbox, 'report', 'report-demoR1-neko@boss.md'), '# 报告R1\n');
  const st4 = run('chain-status.mjs', [], { cwd: main });
  check('同轮 task+report 活跃 = 待复审', st4.status === 0 && st4.stdout.includes('待复审'), st4.stdout + st4.stderr);

  // 真冲突：当前轮任务书同时挂活跃区与归档区
  fs.writeFileSync(path.join(mailbox, 'task', 'archive', 'task-demoR1-boss@neko.md'), '# 重复\n');
  const st5 = run('chain-status.mjs', [], { cwd: main });
  check('当前轮活跃/归档双挂 = 异常', st5.status !== 0 && st5.stdout.includes('异常'), st5.stdout);
  fs.rmSync(path.join(mailbox, 'task', 'archive', 'task-demoR1-boss@neko.md'));
}

console.log('== init（开箱即用） ==');
const repo2 = path.join(root, 'fresh-repo');
let machineId = null;
{
  const { sanitizeMachineId } = await import(new URL('../init.mjs', import.meta.url));
  machineId = sanitizeMachineId(HERE);
  const scope = path.join(repo2, 'agentTeamWork', machineId);
  fs.mkdirSync(repo2);
  git(repo2, ['init', '-b', 'master']);
  fs.writeFileSync(path.join(repo2, 'README.md'), '# fresh\n');
  git(repo2, ['add', '-A']);
  git(repo2, ['commit', '-m', 'init']);
  const init = run('init.mjs', ['--yes', '--dir', repo2, '--coordinator', 'akira',
    '--executor', 'neko', '--remote-executor', 'remote-one', '--remote-host', 'OTHER-MACHINE',
    '--subagent', 'helper-a'], { cwd: repo2 });
  check('init 退出码 0', init.status === 0, init.stderr);
  check('名册已生成（machines 格式，主脑机器段绑定本机）',
    fs.existsSync(path.join(repo2, 'teamwork.config.json'))
      && JSON.parse(fs.readFileSync(path.join(repo2, 'teamwork.config.json'), 'utf8'))
        .machines[0]?.host === HERE);
  check('他机执行者登记 host', JSON.parse(fs.readFileSync(path.join(repo2, 'teamwork.config.json'), 'utf8'))
    .machines[0].agents.find((agent) => agent.id === 'remote-one')?.host === 'OTHER-MACHINE');
  check('信箱骨架按机器域建', fs.existsSync(path.join(scope, 'task', 'archive'))
    && fs.existsSync(path.join(scope, 'report', 'archive')));
  check('委派目录骨架已建', fs.existsSync(path.join(repo2, 'delegations', 'archive')));
  check('框架整体入仓（含驾驶舱与初始化手册）', fs.existsSync(path.join(repo2, 'scripts', 'agentTeamWork', 'scripts', 'mailbox-watch.mjs'))
    && fs.existsSync(path.join(repo2, 'scripts', 'agentTeamWork', 'scripts', 'cockpit.mjs'))
    && fs.existsSync(path.join(repo2, 'scripts', 'agentTeamWork', 'cockpit.cmd'))
    && fs.existsSync(path.join(repo2, 'scripts', 'agentTeamWork', 'cockpit.sh'))
    && fs.existsSync(path.join(repo2, 'scripts', 'agentTeamWork', 'docs', 'protocol.md'))
    && fs.existsSync(path.join(repo2, 'scripts', 'agentTeamWork', 'docs', 'agent-onboarding.md'))
    && fs.existsSync(path.join(repo2, 'scripts', 'agentTeamWork', 'templates', 'task-template.md')));
  const agentsMd = fs.readFileSync(path.join(repo2, 'AGENTS.md'), 'utf8');
  check('AGENTS.md 段落已注入（含真实花名）', agentsMd.includes('<!-- agentTeamWork:START -->')
    && agentsMd.includes('akira 是本机主脑'));
  check('init 默认注入路线模块入口与标准安装路径', agentsMd.includes('路线治理（可选）')
    && agentsMd.includes('scripts/agentTeamWork/docs/roadmap.md')
    && agentsMd.includes('当前未启用'));
  // R11 P1：AGENTS/nextSteps 里的脚本命令必须指向真实存在的文件（曾缺 /scripts 层且用反斜杠）
  const agentScriptRefs = [...new Set([...agentsMd.matchAll(/node (scripts\/[^ `）]+\.mjs)/g)].map((match) => match[1]))];
  check('AGENTS.md 脚本命令路径真实存在', agentScriptRefs.length >= 5
    && agentScriptRefs.every((rel) => fs.existsSync(path.join(repo2, rel))), agentScriptRefs.join(', '));
  const nextStepRefs = [...new Set([...String(init.stdout).matchAll(/node (scripts\/[^ `）]+\.mjs)/g)].map((match) => match[1]))];
  const initSummary = JSON.parse(init.stdout);
  check('init nextSteps 命令路径真实存在', nextStepRefs.length >= 2
    && nextStepRefs.every((rel) => fs.existsSync(path.join(repo2, rel)))
    && initSummary.nextSteps[0].startsWith('提交落地（路径限定')
    && Array.isArray(initSummary.commitCommands?.[0]?.argv)
    && initSummary.commitCommands[0].argv.slice(0, 3).join(' ') === 'git add --'
    && initSummary.commitCommands[1].argv.slice(0, 3).join(' ') === 'git commit -m'
    && initSummary.commitCommands[1].argv.includes('--'), nextStepRefs.join(', '));
  const gi = fs.readFileSync(path.join(repo2, '.gitignore'), 'utf8');
  check('.gitignore 已登记', gi.includes('.teamwork-identity.json') && gi.includes('scripts/.run/'));

  // 幂等重跑：改过的名册不被覆盖，AGENTS 段落不重复；启用的 roadmap 回读进生成段落
  const keptConfig = JSON.parse(fs.readFileSync(path.join(repo2, 'teamwork.config.json'), 'utf8'));
  keptConfig.machines[0].agents[0].title = '本机主脑·改';
  keptConfig.roadmap = { designDir: '.', file: 'design/开发路线图.md', milestonesDir: 'design/milestones' };
  fs.writeFileSync(path.join(repo2, 'teamwork.config.json'), `${JSON.stringify(keptConfig, null, 2)}\n`);
  const rerun = run('init.mjs', ['--yes', '--dir', repo2, '--coordinator', 'akira'], { cwd: repo2 });
  const md2 = fs.readFileSync(path.join(repo2, 'AGENTS.md'), 'utf8');
  check('重跑幂等：名册保留改动、段落仅一份',
    rerun.status === 0
      && fs.readFileSync(path.join(repo2, 'teamwork.config.json'), 'utf8').includes('本机主脑·改')
      && md2.split('agentTeamWork:START').length === 2, rerun.stderr);
  check('启用 roadmap 后重跑 init 写入实际路径', md2.includes('当前已启用')
    && md2.includes('活路线图 `design/开发路线图.md`')
    && md2.includes('任务图目录 `design/milestones`'));
  const agentsTemplate = fs.readFileSync(path.join(scriptsDir, '..', 'templates', 'AGENTS.teamwork.md'), 'utf8');
  check('AGENTS 模板文档链接匹配标准安装布局',
    agentsTemplate.includes('scripts/agentTeamWork/docs/protocol.md')
      && agentsTemplate.includes('scripts/agentTeamWork/docs/roadmap.md')
      && !agentsTemplate.includes('`agentTeamWork/docs/'));

  // 多机加入：他机机器段追加，本机段原样保留
  const join = run('init.mjs', ['--yes', '--dir', repo2, '--machine', 'beta',
    '--host', 'OTHER-MACHINE', '--coordinator', 'tora', '--executor', 'puma'], { cwd: repo2 });
  const joined = JSON.parse(fs.readFileSync(path.join(repo2, 'teamwork.config.json'), 'utf8'));
  check('他机加入：机器段追加且本机段保留',
    join.status === 0 && join.stdout.includes('"joined"')
      && joined.machines.length === 2
      && joined.machines[0].agents[0].title === '本机主脑·改'
      && joined.machines[1].id === 'beta', join.stdout + join.stderr);

  // 同 host 占用 = fail-fast，不静默并入他机段（P1-5）
  const taken = run('init.mjs', ['--yes', '--dir', repo2, '--machine', 'gamma',
    '--host', HERE, '--coordinator', 'intruder'], { cwd: repo2 });
  check('同 host 占用 = INIT_HOST_TAKEN', taken.status !== 0 && taken.stderr.includes('INIT_HOST_TAKEN'), taken.stderr);

  // 名册保留时 AGENTS 从名册回读，不用 CLI 花名（P2-2）
  const keptCli = run('init.mjs', ['--yes', '--dir', repo2, '--coordinator', 'someone-else'], { cwd: repo2 });
  const md3 = fs.readFileSync(path.join(repo2, 'AGENTS.md'), 'utf8');
  check('AGENTS 从最终名册生成（非 CLI 花名）', keptCli.status === 0
    && md3.includes('akira 是本机主脑') && !md3.includes('someone-else 是本机主脑'), keptCli.stderr);

  // 仓内副本重跑 init 不崩溃（跳过自复制，P2-1）
  const selfCopy = spawnSync('node', [path.join(repo2, 'scripts', 'agentTeamWork', 'scripts', 'init.mjs'),
    '--yes', '--dir', repo2, '--coordinator', 'akira'], { cwd: repo2, encoding: 'utf8', windowsHide: true, env: BASE_ENV });
  let selfCopyJson = null;
  try { selfCopyJson = JSON.parse(selfCopy.stdout); } catch { /* noop */ }
  check('仓内副本重跑不崩（跳过自复制）', selfCopy.status === 0
    && selfCopy.stdout.includes('跳过自复制'),
  JSON.stringify({
    status: selfCopy.status,
    scriptsCopied: selfCopyJson?.scriptsCopied,
    stdout: selfCopy.stdout,
    stderr: selfCopy.stderr,
  }));

  // 仓内脚本可用：chain-status 空信箱绿；执行者身份文件 + 监控收事件
  const cs = spawnSync('node', [path.join(repo2, 'scripts', 'agentTeamWork', 'scripts', 'chain-status.mjs')], {
    cwd: repo2, encoding: 'utf8', windowsHide: true, env: BASE_ENV,
  });
  check('仓内 chain-status 可用', cs.status === 0, cs.stderr);
  git(repo2, ['add', '-A']);
  git(repo2, ['commit', '-m', 'init']);
  const remoteStatus = run('worktree-sync.mjs', ['status'], { cwd: repo2 });
  const remoteRow = JSON.parse(remoteStatus.stdout).worktrees.find((row) => row.alias === 'remote-one');
  check('无固定树他机执行者在 sync status 只读可见', remoteRow?.remote === true
    && remoteRow?.registered === false && remoteRow?.path === null, remoteStatus.stdout + remoteStatus.stderr);
  git(repo2, ['worktree', 'add', '--detach', '../fresh-repo-neko']);
  const neko2 = path.join(root, 'fresh-repo-neko');
  const ident = spawnSync('node', [path.join(neko2, 'scripts', 'agentTeamWork', 'scripts', 'identity.mjs'), 'init', '--agent', 'neko'], {
    cwd: neko2, encoding: 'utf8', windowsHide: true, env: BASE_ENV,
  });
  check('执行树身份声明（仓内脚本）', ident.status === 0, ident.stderr);
  fs.writeFileSync(path.join(scope, 'task', 'task-hello-akira@neko.md'), '# 任务\n');
  const watch = spawnSync('node', [path.join(neko2, 'scripts', 'agentTeamWork', 'scripts', 'mailbox-watch.mjs'), '--interval-ms', '100'], {
    cwd: neko2, encoding: 'utf8', windowsHide: true, timeout: 30_000, env: BASE_ENV,
  });
  check('执行者经仓内监控收到任务', watch.status === 0 && watch.stdout.includes('taskname=hello'),
    JSON.stringify({
      status: watch.status,
      stdout: watch.stdout,
      stderr: watch.stderr,
      identStatus: ident.status,
      identStdout: ident.stdout,
      identStderr: ident.stderr,
      worktree: neko2,
      mailboxTask: path.join(scope, 'task', 'task-hello-akira@neko.md'),
    }));
}

console.log('== 他机执行者参数完整性 ==');
{
  const badRemote = path.join(root, 'bad-remote-repo');
  fs.mkdirSync(badRemote);
  git(badRemote, ['init', '-b', 'master']);
  const denied = run('init.mjs', ['--yes', '--dir', badRemote, '--coordinator', 'boss',
    '--remote-executor', 'tora'], { cwd: badRemote });
  check('remote-executor 缺 remote-host 明确拒绝', denied.status !== 0
    && denied.stderr.includes('--remote-host') && !fs.existsSync(path.join(badRemote, 'teamwork.config.json')),
  denied.stderr);
}

console.log('== init 空 host 回退本机名 ==');
{
  const repo5 = path.join(root, 'empty-host-repo');
  fs.mkdirSync(repo5);
  git(repo5, ['init', '-b', 'master']);
  fs.writeFileSync(path.join(repo5, 'README.md'), '# empty host\n');
  git(repo5, ['add', '-A']);
  git(repo5, ['commit', '-m', 'init']);
  const initEmptyHost = run('init.mjs', ['--yes', '--dir', repo5, '--coordinator', 'boss', '--host', ''], { cwd: repo5 });
  const hostValue = initEmptyHost.status === 0
    ? JSON.parse(fs.readFileSync(path.join(repo5, 'teamwork.config.json'), 'utf8')).machines[0]?.host
    : null;
  check("init --host '' 回退 os.hostname()（不落空 host 名册，R6 P1）", initEmptyHost.status === 0
    && hostValue === HERE, initEmptyHost.stderr + String(hostValue));
}

console.log('== 联邦：信箱本机域 + 全局视图 ==');
{
  const repo3 = path.join(root, 'fed-repo');
  fs.mkdirSync(repo3);
  git(repo3, ['init', '-b', 'master']);
  const fed = {
    mailboxDir: 'agentTeamWork',
    machines: [
      { id: 'alpha', host: HERE, agents: [
        { id: 'boss', role: 'coordinator' },
        { id: 'neko', role: 'executor', worktree: 'fed-neko' },
      ] },
      { id: 'beta', host: 'OTHER-MACHINE', agents: [
        { id: 'tora', role: 'coordinator' },
        { id: 'puma', role: 'executor' },
      ] },
    ],
  };
  fs.writeFileSync(path.join(repo3, 'teamwork.config.json'), JSON.stringify(fed));
  for (const m of ['alpha', 'beta']) {
    for (const kind of ['task', 'report']) {
      fs.mkdirSync(path.join(repo3, 'agentTeamWork', m, kind, 'archive'), { recursive: true });
    }
  }
  fs.writeFileSync(path.join(repo3, 'README.md'), '# fed\n');
  git(repo3, ['add', '-A']);
  git(repo3, ['commit', '-m', 'init']);

  const alpha = path.join(repo3, 'agentTeamWork', 'alpha');
  const beta = path.join(repo3, 'agentTeamWork', 'beta');
  const { scanMailboxOnce } = await import(new URL('../mailbox-watch.mjs', import.meta.url));
  const { loadTeamworkConfig } = await import(new URL('../lib/teamwork-config.mjs', import.meta.url));
  const fedCfg = loadTeamworkConfig({ mainRoot: repo3 });
  const alphaMachine = fedCfg.machines[0];

  // 跨域隔离：beta 域有新任务，alpha 执行者扫描为空
  fs.writeFileSync(path.join(beta, 'task', 'task-mod-tora@puma.md'), '# beta 任务\n');
  const stateDir = path.join(root, 'fed-state');
  const miss = await scanMailboxOnce({ mode: 'task', agent: 'neko', mailboxRoot: alpha, stateDir, config: fedCfg, machine: alphaMachine });
  check('他机域文件不被本机执行者看到', miss === null);

  // 本域投递：alpha 任务可被 alpha 执行者收到
  fs.writeFileSync(path.join(alpha, 'task', 'task-hello-boss@neko.md'), '# alpha 任务\n');
  const hit = await scanMailboxOnce({ mode: 'task', agent: 'neko', mailboxRoot: alpha, stateDir, config: fedCfg, machine: alphaMachine });
  check('本机域任务正常投递', hit !== null && hit.event.fresh[0].taskname === 'hello');
  if (hit) await hit.confirm();

  // 库级注入 env（测试缝）可解析他机机器域；CLI 环境变量伪造则被忽略（P0）
  const { resolveWatchIdentity } = await import(new URL('../mailbox-watch.mjs', import.meta.url));
  const asBetaLib = resolveWatchIdentity(repo3, repo3, fedCfg, { env: { TEAMWORK_HOST: 'OTHER-MACHINE' } });
  check('库级注入 env 解析他机机器域', asBetaLib.machine.id === 'beta' && asBetaLib.agent === 'tora' && asBetaLib.mode === 'report');
  fs.writeFileSync(path.join(beta, 'report', 'report-mod-puma@tora.md'), '# beta 报告\n');
  fs.writeFileSync(path.join(alpha, 'report', 'report-a-neko@boss.md'), '# alpha 报告\n');
  const spoofFed = run('mailbox-watch.mjs', ['--interval-ms', '100'], { cwd: repo3, env: { TEAMWORK_HOST: 'OTHER-MACHINE' } });
  check('CLI 伪造 host 不能换域（只见本机域报告）', spoofFed.status === 0
    && spoofFed.stdout.includes('taskname=a') && !spoofFed.stdout.includes('taskname=mod'), spoofFed.stdout + spoofFed.stderr);
  let ghostCode = null;
  try {
    resolveWatchIdentity(repo3, repo3, fedCfg, { env: { TEAMWORK_HOST: 'GHOST-MACHINE' } });
  } catch (error) {
    ghostCode = error.code;
  }
  check('未登记机器被拒绝', ghostCode === 'WATCH_MACHINE_UNKNOWN', String(ghostCode));

  // 全局视图：两域链都可见；--machine 过滤
  const all = run('chain-status.mjs', [], { cwd: repo3 });
  check('全局视图分机器域展示两链', all.stdout.includes('[alpha]') && all.stdout.includes('[beta]')
    && all.stdout.includes('hello') && all.stdout.includes('mod'), all.stdout);
  const onlyAlpha = run('chain-status.mjs', ['--machine', 'alpha'], { cwd: repo3 });
  check('--machine 过滤只看本域', onlyAlpha.stdout.includes('hello') && !onlyAlpha.stdout.includes('mod'), onlyAlpha.stdout);
  const onlyAlphaInline = run('chain-status.mjs', ['--machine=alpha'], { cwd: repo3 });
  check('--machine=<id> 内联形式等价过滤（R6 P1）', onlyAlphaInline.stdout.includes('hello')
    && !onlyAlphaInline.stdout.includes('mod'), onlyAlphaInline.stdout);
  const ghostInline = run('chain-status.mjs', ['--machine=ghost'], { cwd: repo3 });
  check('内联值真实生效（未知机器域显式报错）', ghostInline.status !== 0
    && ghostInline.stderr.includes('CHAIN_MACHINE_NOT_FOUND'), ghostInline.stdout + ghostInline.stderr);

  // 跨机放错位置：alpha 文件落在 beta 域 = 显式异常
  fs.writeFileSync(path.join(beta, 'task', 'task-stray-boss@neko.md'), '# 放错\n');
  const stray = run('chain-status.mjs', ['--machine', 'beta'], { cwd: repo3 });
  check('他机 agent 文件落入本域 = 异常', stray.status !== 0 && stray.stdout.includes('stray'), stray.stdout);

  // worktree-sync 联邦：只见本机域执行者
  const ws = run('worktree-sync.mjs', ['status'], { cwd: repo3 });
  let parsed = null;
  try { parsed = JSON.parse(ws.stdout); } catch { /* noop */ }
  check('sync 只见本机域执行者', parsed !== null
    && parsed.worktrees.some((row) => row.alias === 'neko')
    && !parsed.worktrees.some((row) => row.alias === 'puma'), ws.stdout + ws.stderr);
}

console.log('== 联邦他机域缺失提示 ==');
{
  const peerRepo = path.join(root, 'peer-missing-repo');
  fs.mkdirSync(peerRepo);
  git(peerRepo, ['init', '-b', 'master']);
  fs.writeFileSync(path.join(peerRepo, 'teamwork.config.json'), JSON.stringify({
    machines: [
      { id: 'alpha', host: HERE, agents: [{ id: 'boss', role: 'coordinator' }] },
      { id: 'beta', host: 'OTHER-MACHINE', agents: [{ id: 'tora', role: 'coordinator' }] },
    ],
  }));
  fs.mkdirSync(path.join(peerRepo, 'agentTeamWork', 'alpha', 'task'), { recursive: true });
  const globalPeer = run('chain-status.mjs', [], { cwd: peerRepo });
  check('他机域缺失只提示不判红', globalPeer.status === 0
    && globalPeer.stdout.includes('CHAIN_PEER_MAILBOX_MISSING'), globalPeer.stdout + globalPeer.stderr);
  const onlyPeer = run('chain-status.mjs', ['--machine', 'beta'], { cwd: peerRepo });
  check('显式查询未初始化他机域 = 明确失败', onlyPeer.status !== 0
    && onlyPeer.stdout.includes('CHAIN_MAILBOX_MISSING'), onlyPeer.stdout + onlyPeer.stderr);
}

console.log('== 收信解耦（仅主脑 pull / 节奏独立 / 失败容错） ==');
{
  const repo4 = path.join(root, 'pull-repo');
  fs.mkdirSync(repo4);
  git(repo4, ['init', '-b', 'master']);
  const marker = path.join(root, 'pull-marker.txt');
  const pullAppend = ['node', '-e', 'require("fs").appendFileSync(process.env.PULL_MARKER,"x")'];
  fs.writeFileSync(path.join(repo4, 'teamwork.config.json'), JSON.stringify({
    mailboxDir: 'agentTeamWork',
    agents: [
      { id: 'boss', role: 'coordinator', host: HERE },
      { id: 'neko', role: 'executor' },
    ],
    transport: { pullCommand: pullAppend, pullIntervalMs: 200 },
  }));
  for (const kind of ['task', 'report']) {
    fs.mkdirSync(path.join(repo4, 'agentTeamWork', kind, 'archive'), { recursive: true });
  }
  fs.writeFileSync(path.join(repo4, 'README.md'), '# pull\n');
  git(repo4, ['add', '-A']);
  git(repo4, ['commit', '-m', 'init']);
  const { spawn: spawnChild } = await import('node:child_process');
  const timedWatch = (args, env, ms) => new Promise((resolve) => {
    const child = spawnChild('node', [path.join(scriptsDir, 'mailbox-watch.mjs'), ...args], {
      cwd: repo4, env: { ...BASE_ENV, PULL_MARKER: marker, ...env }, windowsHide: true, stdio: 'ignore',
    });
    setTimeout(() => { child.kill(); }, ms);
    child.once('exit', () => resolve());
  });

  // A. 主脑收信：pullIntervalMs=200，轮询等待「至少 2 次收信」（最长 20s），
  //    验证节奏独立且不卡 Windows node 冷启动/机器负载
  fs.writeFileSync(marker, '', 'utf8');
  const watchA = spawnChild('node', [path.join(scriptsDir, 'mailbox-watch.mjs'), '--interval-ms', '50'], {
    cwd: repo4, env: { ...BASE_ENV, PULL_MARKER: marker }, windowsHide: true, stdio: 'ignore',
  });
  let pullsA = 0;
  for (let i = 0; i < 200; i += 1) {
    pullsA = fs.readFileSync(marker, 'utf8').length;
    if (pullsA >= 2) break;
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
  watchA.kill();
  await new Promise((resolve) => watchA.once('exit', resolve));
  check('主脑按独立节奏收信（≥2 次）', pullsA >= 2, `pulls=${pullsA}`);

  // B. 执行者从不收信（独立 marker：避免阶段 A 已派生的孤儿 node -e pull 子进程晚到写污染共享 marker）
  const markerB = path.join(root, 'pull-marker-b.txt');
  fs.writeFileSync(markerB, '', 'utf8');
  await timedWatch(['--interval-ms', '50', '--agent', 'neko'], { PULL_MARKER: markerB }, 500);
  const pullsB = fs.readFileSync(markerB, 'utf8').length;
  check('执行者不收信（0 次）', pullsB === 0, `pulls=${pullsB}`);

  // C. 收信失败降级：pull 恒失败，报告事件仍正常投递、进程正常退出
  fs.writeFileSync(path.join(repo4, 'teamwork.config.json'), JSON.stringify({
    mailboxDir: 'agentTeamWork',
    agents: [
      { id: 'boss', role: 'coordinator', host: HERE },
      { id: 'neko', role: 'executor' },
    ],
    transport: { pullCommand: ['node', '-e', 'process.exit(1)'], pullIntervalMs: 200 },
  }));
  fs.writeFileSync(path.join(repo4, 'agentTeamWork', 'report', 'report-x-neko@boss.md'), '# 报告\n');
  // watcher 退出前有界等待 pull 落定并打印 pull_summary 汇总：收信失败是 watcher 自己记的事实，
  // 不再依赖子进程是否来得及打印 pull_warning（高负载下 node 冷启动可能超过等待上限）。
  // 仍保留重试：机器极端负载下 spawn 本身可能失败，与收信观测无关。
  let tolerant = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) {
      fs.rmSync(path.join(repo4, 'scripts', '.run', 'mailbox-watch'), { recursive: true, force: true });
      await new Promise((resolve) => { setTimeout(resolve, 200); });
    }
    tolerant = run('mailbox-watch.mjs', ['--interval-ms', '50'], { cwd: repo4 });
    if (tolerant.status === 0 && tolerant.stdout.includes('taskname=x')
        && /pull_summary=attempts:\d+ failures:[1-9]/.test(tolerant.stderr)) break;
  }
  check('收信失败不杀 watcher、事件仍投递', tolerant.status === 0
    && tolerant.stdout.includes('taskname=x')
    && /pull_summary=attempts:\d+ failures:[1-9]/.test(tolerant.stderr), tolerant.stdout + tolerant.stderr);
}

console.log('== 轻量收信 fetchAndSync（bare 远端实测） ==');
{
  const { fetchAndSync, formatSyncResult } = await import(new URL('../lib/transport.mjs', import.meta.url));
  // 收信日志格式化的纯函数守卫：tolerant 检查改断 pull_summary 后，pull_warning / pull_sync
  // 的输出形态不再被任何用例覆盖，这里补一条确定性的直接断言
  check('formatSyncResult：失败/分叉/更新/最新/取消 各自的输出形态',
    formatSyncResult({ status: 'failed', detail: 'x' })?.startsWith('pull_warning=failed')
    && formatSyncResult({ status: 'diverged', detail: 'y' })?.startsWith('pull_warning=diverged')
    && formatSyncResult({ status: 'updated', behind: 1, changedFiles: ['a'], watchedChanges: ['b'] })
      ?.startsWith('pull_sync=updated')
    && formatSyncResult({ status: 'up-to-date' }) === null
    && formatSyncResult({ status: 'cancelled' }) === null);
  const bare = path.join(root, 'remote.git');
  git(root, ['init', '--bare', '-b', 'master', bare]);
  const cloneA = path.join(root, 'clone-a');
  const cloneB = path.join(root, 'clone-b');
  git(root, ['clone', bare, cloneA]);
  fs.writeFileSync(path.join(cloneA, 'README.md'), '# a\n');
  git(cloneA, ['add', '-A']);
  git(cloneA, ['commit', '-m', 'init']);
  git(cloneA, ['push', '-u', 'origin', 'master']);

  const r1 = fetchAndSync(cloneA, { watchPaths: ['delegations/'] });
  check('无远端更新 = up-to-date 零动作', r1.status === 'up-to-date' && r1.merged === false, JSON.stringify(r1));

  git(root, ['clone', bare, cloneB]);
  fs.mkdirSync(path.join(cloneB, 'delegations'), { recursive: true });
  fs.writeFileSync(path.join(cloneB, 'delegations', 'delegation-mod-alpha@beta.md'), '# 委派\n');
  fs.mkdirSync(path.join(cloneB, 'agentTeamWork', 'beta', 'task'), { recursive: true });
  fs.writeFileSync(path.join(cloneB, 'agentTeamWork', 'beta', 'task', 'task-mod-tora@puma.md'), '# 任务\n');
  git(cloneB, ['add', '-A']);
  git(cloneB, ['commit', '-m', 'delegation']);
  git(cloneB, ['push', 'origin', 'master']);

  const headBefore = git(cloneA, ['rev-parse', 'HEAD']);
  const r2 = fetchAndSync(cloneA, { watchPaths: ['delegations/', 'agentTeamWork/'] });
  const headAfter = git(cloneA, ['rev-parse', 'HEAD']);
  check('有更新 = 按需快进且委派路径变更被报告', r2.status === 'updated' && r2.merged === true
    && headBefore !== headAfter
    && r2.watchedChanges.includes('delegations/delegation-mod-alpha@beta.md'), JSON.stringify(r2));
  const r3 = fetchAndSync(cloneA, {});
  check('快进后立即恢复 up-to-date', r3.status === 'up-to-date');

  // diverged：A 有私有提交 + B 再推新提交 → 不强合，HEAD 不变
  fs.writeFileSync(path.join(cloneA, 'local.txt'), 'local\n');
  git(cloneA, ['add', '-A']);
  git(cloneA, ['commit', '-m', 'local']);
  fs.writeFileSync(path.join(cloneB, 'remote.txt'), 'remote\n');
  git(cloneB, ['add', '-A']);
  git(cloneB, ['commit', '-m', 'remote']);
  git(cloneB, ['push', 'origin', 'master']);
  const headDivergedBefore = git(cloneA, ['rev-parse', 'HEAD']);
  const r4 = fetchAndSync(cloneA, {});
  check('不可快进 = diverged 且 HEAD 不动', r4.status === 'diverged'
    && git(cloneA, ['rev-parse', 'HEAD']) === headDivergedBefore, JSON.stringify(r4));

  // 脏工作区与提交分叉必须区分（P2-6）：先回到无分叉状态，再只留脏文件
  git(cloneA, ['reset', '--hard', 'origin/master']);
  fs.writeFileSync(path.join(cloneB, 'README.md'), '# b2\n');
  git(cloneB, ['add', '-A']);
  git(cloneB, ['commit', '-m', 'remote-readme']);
  git(cloneB, ['push', 'origin', 'master']);
  fs.writeFileSync(path.join(cloneA, 'README.md'), '# a-dirty\n');
  const r5 = fetchAndSync(cloneA, {});
  check('脏工作区 = dirty-worktree 而非 diverged', r5.status === 'dirty-worktree', JSON.stringify(r5));
}

// ---------- 可选路线治理模块：roadmap 配置块校验（docs/roadmap.md） ----------
{
  const base = {
    mailboxDir: 'agentTeamWork',
    agents: [
      { id: 'boss', role: 'coordinator' },
      { id: 'neko', role: 'executor', worktree: 'wt-neko' },
    ],
  };
  let threwNoRoster = false;
  try {
    validateTeamworkConfig({ mailboxDir: 'agentTeamWork' });
  } catch {
    threwNoRoster = true;
  }
  check('框架不预设名册：缺 agents 的配置被拒绝', threwNoRoster);
  check('缺省无 roadmap 块 = null（不启用）', validateTeamworkConfig(base).roadmap === null);
  const valid = validateTeamworkConfig({
    ...base,
    roadmap: { file: 'design/开发路线图.md', milestonesDir: 'design/milestones' },
  });
  check('合法 roadmap 块被接受并规范化（默认 designDir=design）', valid.roadmap?.file === 'design/开发路线图.md'
    && valid.roadmap?.milestonesDir === 'design/milestones'
    && valid.roadmap?.designDir === 'design');
  const rejected = (label, roadmap) => {
    let threw = false;
    try {
      validateTeamworkConfig({ ...base, roadmap });
    } catch {
      threw = true;
    }
    check(`非法 roadmap 块被拒绝：${label}`, threw);
  };
  rejected('绝对路径 file', { file: '/abs/roadmap.md', milestonesDir: 'design/milestones' });
  rejected("file 含 '..' 逃逸", { file: 'design/../outside.md', milestonesDir: 'design/milestones' });
  rejected('缺 milestonesDir', { file: 'design/roadmap.md' });
  rejected('roadmap 非对象', 'design/roadmap.md');
}

// ---------- fail-closed 故障注入（R7：状态/锁/身份损坏、配置校验器、换基校验、init --force） ----------
{
  const fRepo = path.join(root, 'fault-repo');
  fs.mkdirSync(fRepo);
  git(fRepo, ['init', '-b', 'master']);
  fs.mkdirSync(path.join(fRepo, 'agentTeamWork', 'task', 'archive'), { recursive: true });
  fs.mkdirSync(path.join(fRepo, 'agentTeamWork', 'report', 'archive'), { recursive: true });
  fs.writeFileSync(path.join(fRepo, 'teamwork.config.json'), JSON.stringify({
    agents: [
      { id: 'boss', role: 'coordinator', host: HERE },
      { id: 'neko', role: 'executor', worktree: 'fault-neko', host: HERE },
      { id: 'helper-a', role: 'subagent' },
    ],
  }));
  fs.writeFileSync(path.join(fRepo, 'README.md'), '# fault\n');
  git(fRepo, ['add', '-A']);
  git(fRepo, ['commit', '-m', 'init']);
  git(fRepo, ['worktree', 'add', '--detach', '../fault-neko']);
  const fState = path.join(fRepo, 'scripts', '.run', 'mailbox-watch');
  fs.mkdirSync(fState, { recursive: true });
  const fMail = path.join(fRepo, 'agentTeamWork');

  // A. 监控状态损坏 = fail-closed（不猜测、不重置）
  fs.writeFileSync(path.join(fState, 'task-neko.json'), '{bad');
  fs.writeFileSync(path.join(fMail, 'task', 'task-x-boss@neko.md'), '# t\n');
  const badState = run('mailbox-watch.mjs', ['--agent', 'neko', '--interval-ms', '50'], { cwd: fRepo });
  check('坏状态 JSON → WATCH_STATE_CORRUPT', badState.status !== 0 && badState.stderr.includes('WATCH_STATE_CORRUPT'), badState.stderr);
  fs.writeFileSync(path.join(fState, 'task-neko.json'), JSON.stringify({ version: 2, files: [] }));
  const badSchema = run('mailbox-watch.mjs', ['--agent', 'neko', '--interval-ms', '50'], { cwd: fRepo });
  check('错误状态 schema → WATCH_STATE_CORRUPT', badSchema.status !== 0 && badSchema.stderr.includes('WATCH_STATE_CORRUPT'), badSchema.stderr);
  fs.rmSync(path.join(fState, 'task-neko.json'));
  fs.rmSync(path.join(fMail, 'task', 'task-x-boss@neko.md'));

  // B. 监控锁损坏 = fail-closed（保留现场待人工核处）
  const fLock = path.join(fState, 'task-neko.lock');
  fs.writeFileSync(fLock, 'not-json');
  const badLock = run('mailbox-watch.mjs', ['--agent', 'neko', '--interval-ms', '50'], { cwd: fRepo });
  check('坏锁 JSON → WATCH_LOCK_CORRUPT 且不删锁', badLock.status !== 0
    && badLock.stderr.includes('WATCH_LOCK_CORRUPT') && fs.existsSync(fLock), badLock.stderr);
  fs.writeFileSync(fLock, JSON.stringify({ pid: -5, token: 'x' }));
  const badPid = run('mailbox-watch.mjs', ['--agent', 'neko', '--interval-ms', '50'], { cwd: fRepo });
  check('非法 pid 锁 → WATCH_LOCK_CORRUPT', badPid.status !== 0 && badPid.stderr.includes('WATCH_LOCK_CORRUPT'), badPid.stderr);
  fs.rmSync(fLock, { force: true });

  // C. 信箱目录缺失 = 显式失败（非「信箱为空」假绿）
  fs.renameSync(fMail, `${fMail}.bak`);
  const noMail = run('mailbox-watch.mjs', ['--agent', 'neko', '--interval-ms', '50'], { cwd: fRepo });
  check('信箱不可读 → WATCH_MAILBOX_UNREADABLE', noMail.status !== 0 && noMail.stderr.includes('WATCH_MAILBOX_UNREADABLE'), noMail.stderr);
  fs.renameSync(`${fMail}.bak`, fMail);

  // D. 本机身份文件损坏 / 花名非法 / subagent 拒监控
  fs.writeFileSync(path.join(fRepo, '.teamwork-identity.json'), '{oops');
  const badIdent = run('mailbox-watch.mjs', ['--interval-ms', '50'], { cwd: fRepo });
  check('身份文件损坏 → 显式不可解析', badIdent.status !== 0 && badIdent.stderr.includes('身份文件不可解析'), badIdent.stderr);
  fs.writeFileSync(path.join(fRepo, '.teamwork-identity.json'), JSON.stringify({ agent: 'Bad Name' }));
  const badName = run('mailbox-watch.mjs', ['--interval-ms', '50'], { cwd: fRepo });
  check('身份花名非法 → 显式拒绝', badName.status !== 0 && badName.stderr.includes('合法的 agent 字段'), badName.stderr);
  fs.rmSync(path.join(fRepo, '.teamwork-identity.json'));
  const subWatch = run('mailbox-watch.mjs', ['--agent', 'helper-a', '--interval-ms', '50'], { cwd: fRepo });
  check('subagent → WATCH_NOT_REQUIRED', subWatch.status !== 0 && subWatch.stderr.includes('WATCH_NOT_REQUIRED'), subWatch.stderr);

  // E. 配置校验器非法组合（不静默接受）
  const rejConfig = (label, raw) => {
    let threw = false;
    try { validateTeamworkConfig(raw); } catch { threw = true; }
    check(`配置拒绝：${label}`, threw);
  };
  const cbase = { agents: [{ id: 'c', role: 'coordinator' }] };
  rejConfig('machines+agents 同声明', { machines: [{ id: 'm', host: 'h', agents: [{ id: 'c', role: 'coordinator' }] }], agents: [{ id: 'c', role: 'coordinator' }] });
  rejConfig('重复 agent id', { agents: [{ id: 'c', role: 'coordinator' }, { id: 'c', role: 'executor' }] });
  rejConfig('无 coordinator', { agents: [{ id: 'e', role: 'executor' }] });
  rejConfig('两个 coordinator', { agents: [{ id: 'a', role: 'coordinator' }, { id: 'b', role: 'coordinator' }] });
  rejConfig('非 executor 声明 worktree', { agents: [{ id: 'c', role: 'coordinator', worktree: 'w' }] });
  rejConfig('worktree 含斜杠', { agents: [{ id: 'c', role: 'coordinator' }, { id: 'e', role: 'executor', worktree: 'a/b' }] });
  rejConfig('重复 worktree', { agents: [{ id: 'c', role: 'coordinator' }, { id: 'e1', role: 'executor', worktree: 'w' }, { id: 'e2', role: 'executor', worktree: 'w' }] });
  rejConfig('mailboxDir 绝对路径', { ...cbase, mailboxDir: '/abs' });
  rejConfig('mailboxDir 反斜杠', { ...cbase, mailboxDir: 'a\\b' });
  rejConfig('mailboxDir .. 逃逸', { ...cbase, mailboxDir: '../x' });
  rejConfig('machine id 非法', { machines: [{ id: 'Bad ID', host: 'h', agents: [{ id: 'c', role: 'coordinator' }] }] });
  rejConfig('重复 machine host', { machines: [{ id: 'a', host: 'h', agents: [{ id: 'c1', role: 'coordinator' }] }, { id: 'b', host: 'h', agents: [{ id: 'c2', role: 'coordinator' }] }] });
  rejConfig('transport.mode 非法', { ...cbase, transport: { mode: 'pull' } });
  rejConfig('custom 缺 pullCommand', { ...cbase, transport: { mode: 'custom' } });
  rejConfig('pullIntervalMs 非正整数', { ...cbase, transport: { pullIntervalMs: 1.5 } });
  rejConfig('watchPaths 含空串', { ...cbase, transport: { watchPaths: [''] } });
  rejConfig('dependencyHooks 缺 command', { ...cbase, dependencyHooks: [{ match: ['x'] }] });
  rejConfig('verifyLinks 缺 expected', { ...cbase, verifyLinks: [{ link: 'x' }] });
  rejConfig('transport.mode 大小写不宽容', { ...cbase, transport: { mode: 'Fetch' } });

  // F. worktree-sync 校验分支（浮动分支/未知执行者/all-idle/主脑 host 绑定）
  const fHead = git(fRepo, ['rev-parse', 'HEAD']);
  const floatBranch = run('worktree-sync.mjs', ['sync', 'neko', '--to', 'master'], { cwd: fRepo });
  check('浮动分支名 → 只接受 SHA', floatBranch.status !== 0 && floatBranch.stdout.includes('7–40 位提交 SHA'), floatBranch.stdout + floatBranch.stderr);
  const ghostExec = run('worktree-sync.mjs', ['sync', 'ghost', '--to', fHead], { cwd: fRepo });
  check('未知执行者 → 显式失败', ghostExec.status !== 0 && ghostExec.stdout.includes('未知执行者'), ghostExec.stdout + ghostExec.stderr);
  const allIdleSync = run('worktree-sync.mjs', ['sync', '--all-idle', '--to', fHead], { cwd: fRepo });
  check('--all-idle 正常退出', allIdleSync.status === 0, allIdleSync.stdout + allIdleSync.stderr);
  const fConfigPath = path.join(fRepo, 'teamwork.config.json');
  const fShifted = JSON.parse(fs.readFileSync(fConfigPath, 'utf8'));
  fShifted.agents[0].host = 'OTHER-MACHINE';
  fs.writeFileSync(fConfigPath, JSON.stringify(fShifted));
  const hostDenied = run('worktree-sync.mjs', ['sync', 'neko', '--to', fHead], { cwd: fRepo });
  check('主脑 host 不符 → worktree-sync 拒绝', hostDenied.status !== 0 && hostDenied.stdout.includes('主脑专属'), hostDenied.stdout + hostDenied.stderr);
  fShifted.agents[0].host = HERE;
  fs.writeFileSync(fConfigPath, JSON.stringify(fShifted));

  // G. init --force 覆盖本机段并上报 removedAgents
  const forceRepo = path.join(root, 'force-repo');
  fs.mkdirSync(forceRepo);
  git(forceRepo, ['init', '-b', 'master']);
  fs.writeFileSync(path.join(forceRepo, 'README.md'), '# x\n');
  git(forceRepo, ['add', '-A']);
  git(forceRepo, ['commit', '-m', 'i']);
  const firstInit = run('init.mjs', ['--yes', '--dir', forceRepo, '--coordinator', 'boss', '--executor', 'neko,puma'], { cwd: forceRepo });
  check('init 初次创建含两执行者', firstInit.status === 0
    && JSON.parse(fs.readFileSync(path.join(forceRepo, 'teamwork.config.json'), 'utf8')).machines[0].agents.length === 3, firstInit.stderr);
  const forced = run('init.mjs', ['--yes', '--dir', forceRepo, '--coordinator', 'boss', '--executor', 'neko', '--force'], { cwd: forceRepo });
  const fAfter = JSON.parse(fs.readFileSync(path.join(forceRepo, 'teamwork.config.json'), 'utf8'));
  check('--force 覆盖本机段并上报 removedAgents', forced.status === 0
    && fAfter.machines[0].agents.length === 2 && forced.stdout.includes('puma'), forced.stdout + forced.stderr);
}

// ---------- R9：init 先校验后落盘 + 缺失工作树容忍 ----------
{
  // 先写后校曾留下双 host 非法名册毒化整仓（chain-status/监控/换基全不可用，R9 P1）
  const dirtyRepo = path.join(root, 'dirty-roster-repo');
  fs.mkdirSync(dirtyRepo);
  git(dirtyRepo, ['init', '-b', 'master']);
  fs.writeFileSync(path.join(dirtyRepo, 'README.md'), '# x\n');
  git(dirtyRepo, ['add', '-A']);
  git(dirtyRepo, ['commit', '-m', 'i']);
  const firstOk = run('init.mjs', ['--yes', '--dir', dirtyRepo, '--coordinator', 'boss', '--executor', 'neko'], { cwd: dirtyRepo });
  const rosterBefore = fs.readFileSync(path.join(dirtyRepo, 'teamwork.config.json'), 'utf8');
  const sameHost = run('init.mjs', ['--yes', '--dir', dirtyRepo, '--machine', 'beta', '--host', HERE, '--coordinator', 'tora', '--force'], { cwd: dirtyRepo });
  check('init --force 同 host 仍拒绝且不落盘', firstOk.status === 0 && sameHost.status !== 0
    && sameHost.stderr.includes('INIT_HOST_TAKEN')
    && fs.readFileSync(path.join(dirtyRepo, 'teamwork.config.json'), 'utf8') === rosterBefore, sameHost.stderr);
  const dupAgent = run('init.mjs', ['--yes', '--dir', dirtyRepo, '--machine', 'gamma', '--host', 'ANOTHER-HOST', '--coordinator', 'boss', '--force'], { cwd: dirtyRepo });
  check('init --force 全局重复 agent → INIT_CONFIG_INVALID 且不落盘', dupAgent.status !== 0
    && dupAgent.stderr.includes('INIT_CONFIG_INVALID')
    && fs.readFileSync(path.join(dirtyRepo, 'teamwork.config.json'), 'utf8') === rosterBefore, dupAgent.stderr);
  const stillValid = run('chain-status.mjs', [], { cwd: dirtyRepo });
  check('拒绝后名册仍有效（仓未被毒化）', stillValid.status === 0, stillValid.stdout + stillValid.stderr);
  const badSha = run('worktree-sync.mjs', ['sync', 'neko', '--to', 'deadbeefdeadbeef'], { cwd: dirtyRepo });
  check('未知提交 SHA → failed 显式', badSha.status !== 0 && badSha.stdout.includes('"failed"'), badSha.stdout + badSha.stderr);
  // 现有名册非法 JSON：显式 INIT_CONFIG_UNREADABLE（含文件路径与处置指引）且不落盘
  const badCfgRepo = path.join(root, 'bad-cfg-repo');
  fs.mkdirSync(badCfgRepo);
  git(badCfgRepo, ['init', '-b', 'master']);
  fs.writeFileSync(path.join(badCfgRepo, 'teamwork.config.json'), '{not json');
  fs.writeFileSync(path.join(badCfgRepo, 'README.md'), '# x\n');
  git(badCfgRepo, ['add', '-A']);
  git(badCfgRepo, ['commit', '-m', 'i']);
  const badCfg = run('init.mjs', ['--yes', '--dir', badCfgRepo, '--coordinator', 'boss'], { cwd: badCfgRepo });
  check('现有名册非法 JSON → INIT_CONFIG_UNREADABLE 且原文件不动', badCfg.status !== 0
    && badCfg.stderr.includes('INIT_CONFIG_UNREADABLE')
    && fs.readFileSync(path.join(badCfgRepo, 'teamwork.config.json'), 'utf8') === '{not json', badCfg.stderr);

  // 已注册但目录被删的工作树（git worktree list 标记 prunable）
  const missRepo = path.join(root, 'missing-wt-repo');
  fs.mkdirSync(missRepo);
  git(missRepo, ['init', '-b', 'master']);
  fs.mkdirSync(path.join(missRepo, 'agentTeamWork', 'task', 'archive'), { recursive: true });
  fs.mkdirSync(path.join(missRepo, 'agentTeamWork', 'report', 'archive'), { recursive: true });
  fs.writeFileSync(path.join(missRepo, 'teamwork.config.json'), JSON.stringify({
    agents: [
      { id: 'boss', role: 'coordinator', host: HERE },
      { id: 'neko', role: 'executor', worktree: 'miss-neko', host: HERE },
    ],
  }));
  fs.writeFileSync(path.join(missRepo, 'README.md'), '# x\n');
  git(missRepo, ['add', '-A']);
  git(missRepo, ['commit', '-m', 'i']);
  git(missRepo, ['worktree', 'add', '--detach', '../miss-neko']);
  fs.rmSync(path.join(root, 'miss-neko'), { recursive: true, force: true });
  const missStatus = run('worktree-sync.mjs', ['status'], { cwd: missRepo });
  let missParsed = null;
  try { missParsed = JSON.parse(missStatus.stdout); } catch { /* noop */ }
  const missRow = missParsed?.worktrees?.find((row) => row.alias === 'neko');
  check('缺失工作树 status 不崩且显式标记 missing', missStatus.status === 0
    && missRow?.missing === true && missRow?.syncEligible === false, missStatus.stdout + missStatus.stderr);
  const missHead = git(missRepo, ['rev-parse', 'HEAD']);
  const missSync = run('worktree-sync.mjs', ['sync', 'neko', '--to', missHead], { cwd: missRepo });
  check('缺失工作树 sync = blocked worktree-missing', missSync.status !== 0
    && missSync.stdout.includes('worktree-missing'), missSync.stdout + missSync.stderr);
  const missAll = run('worktree-sync.mjs', ['sync', '--all-idle', '--to', missHead], { cwd: missRepo });
  check('缺失工作树 all-idle 跳过且带 missing 标记', missAll.status === 0
    && missAll.stdout.includes('"skipped"') && missAll.stdout.includes('"missing": true'), missAll.stdout + missAll.stderr);

  // R10：名册 worktree 目录名 == 主仓目录名 ⇒ 路径解析为主树；sync 曾把主树 detach
  const collideRepo = path.join(root, 'proj');
  fs.mkdirSync(collideRepo);
  git(collideRepo, ['init', '-b', 'master']);
  fs.mkdirSync(path.join(collideRepo, 'agentTeamWork', 'task', 'archive'), { recursive: true });
  fs.mkdirSync(path.join(collideRepo, 'agentTeamWork', 'report', 'archive'), { recursive: true });
  fs.writeFileSync(path.join(collideRepo, 'teamwork.config.json'), JSON.stringify({
    agents: [
      { id: 'boss', role: 'coordinator', host: HERE },
      { id: 'neko', role: 'executor', worktree: 'proj', host: HERE },
    ],
  }));
  fs.writeFileSync(path.join(collideRepo, '.gitignore'), 'scripts/.run/\n');
  fs.writeFileSync(path.join(collideRepo, 'README.md'), '# x\n');
  git(collideRepo, ['add', '-A']);
  git(collideRepo, ['commit', '-m', 'i']);
  const collideStatus = run('worktree-sync.mjs', ['status'], { cwd: collideRepo });
  let collideParsed = null;
  try { collideParsed = JSON.parse(collideStatus.stdout); } catch { /* noop */ }
  const collideRow = collideParsed?.worktrees?.find((row) => row.alias === 'neko');
  check('worktree 与主仓同名 → status 标记 conflictsMain', collideStatus.status === 0
    && collideRow?.conflictsMain === true && collideRow?.syncEligible === false, collideStatus.stdout + collideStatus.stderr);
  const collideHead = git(collideRepo, ['rev-parse', 'HEAD']);
  const collideSync = run('worktree-sync.mjs', ['sync', 'neko', '--to', collideHead], { cwd: collideRepo });
  check('同名树 sync = blocked worktree-conflicts-main 且主树不被 detach',
    collideSync.status !== 0 && collideSync.stdout.includes('worktree-conflicts-main')
      && git(collideRepo, ['rev-parse', '--abbrev-ref', 'HEAD']) === 'master', collideSync.stdout + collideSync.stderr);
  const collideAll = run('worktree-sync.mjs', ['sync', '--all-idle', '--to', collideHead], { cwd: collideRepo });
  check('同名树 all-idle 跳过且带 conflictsMain', collideAll.status === 0
    && collideAll.stdout.includes('"conflictsMain": true'), collideAll.stdout + collideAll.stderr);
}

// ---------- R8：BOM 容忍 + 未知参数 fail-closed ----------
{
  // BOM：Windows 编辑器「UTF-8 with BOM」保存的配置文件不应被当作损坏
  const bomRepo = path.join(root, 'bom-repo');
  fs.mkdirSync(bomRepo);
  git(bomRepo, ['init', '-b', 'master']);
  fs.mkdirSync(path.join(bomRepo, 'agentTeamWork', 'task', 'archive'), { recursive: true });
  fs.mkdirSync(path.join(bomRepo, 'agentTeamWork', 'report', 'archive'), { recursive: true });
  fs.writeFileSync(path.join(bomRepo, 'teamwork.config.json'),
    `\uFEFF${JSON.stringify({ agents: [{ id: 'boss', role: 'coordinator', host: HERE }, { id: 'neko', role: 'executor' }] })}`);
  fs.writeFileSync(path.join(bomRepo, 'README.md'), '# bom\n');
  git(bomRepo, ['add', '-A']);
  git(bomRepo, ['commit', '-m', 'i']);
  fs.writeFileSync(path.join(bomRepo, 'agentTeamWork', 'task', 'task-bom-boss@neko.md'), '# t\n');
  const bomChain = run('chain-status.mjs', [], { cwd: bomRepo });
  check('BOM 配置文件被正常解析', bomChain.status === 0 && bomChain.stdout.includes('bom'), bomChain.stdout + bomChain.stderr);
  fs.writeFileSync(path.join(bomRepo, '.teamwork-identity.json'), '\uFEFF{"agent": "neko"}');
  const bomWho = run('identity.mjs', ['whoami'], { cwd: bomRepo });
  check('BOM 身份文件被正常解析', bomWho.status === 0 && bomWho.stdout.includes('"agent": "neko"'), bomWho.stdout + bomWho.stderr);
  fs.rmSync(path.join(bomRepo, '.teamwork-identity.json'));

  // 未知参数：拼错的身份/过滤参数必须显式拒绝（不得静默回落，R8 P1）
  const badWatch = run('mailbox-watch.mjs', ['--agnet', 'neko'], { cwd: bomRepo });
  check('mailbox-watch 未知参数 → WATCH_BAD_ARGS', badWatch.status !== 0 && badWatch.stderr.includes('WATCH_BAD_ARGS'), badWatch.stderr);
  const badChain = run('chain-status.mjs', ['--machin', 'x'], { cwd: bomRepo });
  check('chain-status 未知参数 → CHAIN_BAD_ARGS', badChain.status !== 0 && badChain.stderr.includes('CHAIN_BAD_ARGS'), badChain.stderr);
  const badIdentity = run('identity.mjs', ['whoami', '--agnet', 'x'], { cwd: bomRepo });
  check('identity 未知参数 → IDENTITY_BAD_ARGS', badIdentity.status !== 0 && badIdentity.stderr.includes('IDENTITY_BAD_ARGS'), badIdentity.stderr);
  const badSync = run('worktree-sync.mjs', ['status', '--confg', 'x'], { cwd: bomRepo });
  check('worktree-sync 未知参数 → 显式拒绝', badSync.status !== 0 && (badSync.stdout + badSync.stderr).includes('未知参数'), badSync.stdout + badSync.stderr);
  const badInit = run('init.mjs', ['--yes', '--coordinator', 'x', '--exector', 'y'], { cwd: bomRepo });
  check('init 未知参数 → INIT_BAD_ARGS', badInit.status !== 0 && badInit.stderr.includes('INIT_BAD_ARGS'), badInit.stderr);
}

// ---------- R11：路线治理工具（check-roadmap / roadmap-status，契约见 docs/roadmap-design.md） ----------
{
  const rmRepo = path.join(root, 'roadmap-repo');
  fs.mkdirSync(rmRepo);
  git(rmRepo, ['init', '-b', 'master']);
  fs.mkdirSync(path.join(rmRepo, 'agentTeamWork', 'task', 'archive'), { recursive: true });
  fs.mkdirSync(path.join(rmRepo, 'agentTeamWork', 'report', 'archive'), { recursive: true });
  fs.mkdirSync(path.join(rmRepo, 'design', 'milestones', 'shop'), { recursive: true });
  fs.writeFileSync(path.join(rmRepo, 'teamwork.config.json'), JSON.stringify({
    agents: [
      { id: 'boss', role: 'coordinator', host: HERE },
      { id: 'neko', role: 'executor', host: HERE },
    ],
    roadmap: { designDir: '.', file: 'design/roadmap.md', milestonesDir: 'design/milestones' },
  }));
  const roadmapText = [
    '# 开发路线图',
    '',
    '## 大事项：`shop` 电商中台',
    '',
    '### 里程碑：`cart` 购物车',
    '',
    '- `cart-item-a` 购物车合并',
    '- `cart-item-b` 购物车优惠',
    '  - 待澄清：优惠叠加规则未定',
    '- `cart-item-c` 购物车清空',
    '',
    '## 独立任务集',
    '',
    '- `quick-fix` 修复登录页文案',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(rmRepo, 'design', 'roadmap.md'), roadmapText);
  fs.writeFileSync(path.join(rmRepo, 'design', 'milestones', 'shop', 'cart.md'), '# 任务图\n');
  fs.writeFileSync(path.join(rmRepo, 'README.md'), '# rm\n');
  git(rmRepo, ['add', '-A']);
  git(rmRepo, ['commit', '-m', 'i']);
  const rmTask = (name, coordinates) => fs.writeFileSync(
    path.join(rmRepo, 'agentTeamWork', 'task', name),
    `${coordinates.map((line) => `- ${line}`).join('\n')}\n`,
  );
  const rmReport = (name, coordinates) => fs.writeFileSync(
    path.join(rmRepo, 'agentTeamWork', 'report', name),
    `${coordinates.map((line) => `- ${line}`).join('\n')}\n`,
  );
  const coordA = ['大事项：`shop`', '里程碑：`cart`', '路线图事项：`cart-item-a`'];
  const coordC = ['大事项：`shop`', '里程碑：`cart`', '路线图事项：`cart-item-c`'];
  const coordStandalone = ['大事项：独立任务', '里程碑：独立任务', '路线图事项：`quick-fix`'];
  const rmJson = (script, extraArgs = []) => {
    const result = run(script, ['--json', ...extraArgs], { cwd: rmRepo });
    let parsed = null;
    try { parsed = JSON.parse(result.stdout); } catch { /* noop */ }
    return { ...result, parsed };
  };

  // 1) 空信箱：事项双轴与四事项解析（含独立任务集与待澄清）
  {
    const status = rmJson('roadmap-status.mjs');
    const item = (id) => status.parsed?.items?.find((entry) => entry.id === id);
    check('roadmap-status 空信箱：四事项双轴正确', status.status === 0
      && item('cart-item-a')?.execution === '待拆任务'
      && item('cart-item-b')?.dispatchEligibility === '待澄清'
      && item('quick-fix')?.standalone === true, status.stdout + status.stderr);
    const checkEmpty = run('check-roadmap.mjs', [], { cwd: rmRepo });
    check('check-roadmap 空链机检通过', checkEmpty.status === 0 && checkEmpty.stdout.includes('机检通过'), checkEmpty.stdout + checkEmpty.stderr);
  }

  // 2) 活跃任务 → 实施中；加报告 → 待出口验收
  {
    rmTask('task-a-boss@neko.md', coordA);
    const afterTask = rmJson('roadmap-status.mjs');
    const row = afterTask.parsed?.items?.find((entry) => entry.id === 'cart-item-a');
    check('活跃任务 → 实施中（含 assignee）', row?.execution === '实施中' && row?.chains?.[0]?.assignee === 'neko', JSON.stringify(row));
    rmReport('report-a-neko@boss.md', coordA);
    const afterReport = rmJson('roadmap-status.mjs');
    check('报告活跃 → 待出口验收', afterReport.parsed?.items?.find((entry) => entry.id === 'cart-item-a')?.execution === '待出口验收', afterReport.stdout);
  }

  // 3) 待澄清事项拆任务 = 闸 error
  {
    rmTask('task-b-boss@neko.md', ['大事项：`shop`', '里程碑：`cart`', '路线图事项：`cart-item-b`']);
    const gated = run('check-roadmap.mjs', [], { cwd: rmRepo });
    check('待澄清事项拆任务 → OPEN_QUESTIONS_GATE', gated.status !== 0 && gated.stdout.includes('ROADMAP_OPEN_QUESTIONS_GATE'), gated.stdout + gated.stderr);
    fs.rmSync(path.join(rmRepo, 'agentTeamWork', 'task', 'task-b-boss@neko.md'));
  }

  // 4) 未知事项引用 / 坐标缺失 / 坐标不一致
  {
    rmTask('task-ghost-boss@neko.md', ['大事项：`shop`', '里程碑：`cart`', '路线图事项：`ghost-item`']);
    const unknown = run('check-roadmap.mjs', [], { cwd: rmRepo });
    check('未知事项引用 → ROADMAP_ITEM_UNKNOWN', unknown.status !== 0 && unknown.stdout.includes('ROADMAP_ITEM_UNKNOWN'), unknown.stdout + unknown.stderr);
    fs.rmSync(path.join(rmRepo, 'agentTeamWork', 'task', 'task-ghost-boss@neko.md'));
    fs.writeFileSync(path.join(rmRepo, 'agentTeamWork', 'task', 'task-nocoord-boss@neko.md'), '# 无坐标\n');
    const missing = run('check-roadmap.mjs', [], { cwd: rmRepo });
    check('活跃任务书缺坐标 → ROADMAP_COORD_MISSING', missing.status !== 0 && missing.stdout.includes('ROADMAP_COORD_MISSING'), missing.stdout + missing.stderr);
    fs.rmSync(path.join(rmRepo, 'agentTeamWork', 'task', 'task-nocoord-boss@neko.md'));
    rmReport('report-a-neko@boss.md', coordC);
    const mismatch = run('check-roadmap.mjs', [], { cwd: rmRepo });
    check('同链同轮坐标不一致 → ROADMAP_COORD_MISMATCH', mismatch.status !== 0 && mismatch.stdout.includes('ROADMAP_COORD_MISMATCH'), mismatch.stdout + mismatch.stderr);
    rmReport('report-a-neko@boss.md', coordA);
  }

  // 5) 独立任务事项 → 实施中
  {
    rmTask('task-q-boss@neko.md', coordStandalone);
    const status = rmJson('roadmap-status.mjs');
    check('独立任务坐标 → quick-fix 实施中', status.parsed?.items?.find((entry) => entry.id === 'quick-fix')?.execution === '实施中', status.stdout);
    fs.rmSync(path.join(rmRepo, 'agentTeamWork', 'task', 'task-q-boss@neko.md'));
  }

  // 6) 归档链 + 事项仍开放 = warning（非 strict 不判红；--strict 判红）
  {
    fs.writeFileSync(path.join(rmRepo, 'agentTeamWork', 'task', 'archive', 'task-c-boss@neko.md'),
      `${coordC.map((line) => `- ${line}`).join('\n')}\n`);
    fs.writeFileSync(path.join(rmRepo, 'agentTeamWork', 'report', 'archive', 'report-c-neko@boss.md'),
      `${coordC.map((line) => `- ${line}`).join('\n')}\n`);
    const normal = run('check-roadmap.mjs', [], { cwd: rmRepo });
    check('归档完成但仍开放 → warning 且非 strict 不判红', normal.status === 0
      && normal.stdout.includes('ROADMAP_ARCHIVED_BUT_OPEN'), normal.stdout + normal.stderr);
    const strict = run('check-roadmap.mjs', ['--strict'], { cwd: rmRepo });
    check('--strict 将 warning 判红', strict.status !== 0, strict.stdout + strict.stderr);
    const status = rmJson('roadmap-status.mjs');
    check('status 显示归档完成但仍开放', status.parsed?.items?.find((entry) => entry.id === 'cart-item-c')?.execution === '归档完成但仍开放', status.stdout);
  }

  // 7) --item 过滤与未知事项
  {
    const filtered = run('roadmap-status.mjs', ['--item', 'cart-item-a'], { cwd: rmRepo });
    check('--item 过滤生效', filtered.status === 0 && filtered.stdout.includes('cart-item-a')
      && !filtered.stdout.includes('quick-fix'), filtered.stdout + filtered.stderr);
    const ghost = run('roadmap-status.mjs', ['--item', 'ghost'], { cwd: rmRepo });
    check('--item 未知事项 → ROADMAP_ITEM_NOT_FOUND', ghost.status !== 0 && ghost.stderr.includes('ROADMAP_ITEM_NOT_FOUND'), ghost.stderr);
  }

  // 8) 语法错误：坏标题（缺反引号锚）、重复 id；BOM 路线图可解析
  {
    fs.writeFileSync(path.join(rmRepo, 'design', 'roadmap.md'), `${roadmapText}\n## 大事项：bad-heading 无锚\n`);
    const broken = run('check-roadmap.mjs', [], { cwd: rmRepo });
    check('坏标题 → ROADMAP_PARSE_INVALID', broken.status !== 0 && broken.stdout.includes('ROADMAP_PARSE_INVALID'), broken.stdout + broken.stderr);
    fs.writeFileSync(path.join(rmRepo, 'design', 'roadmap.md'), `${roadmapText}\n- \`cart-item-a\` 重复\n`);
    const dup = run('check-roadmap.mjs', [], { cwd: rmRepo });
    check('重复事项 id → ROADMAP_DUP_ID', dup.status !== 0 && dup.stdout.includes('ROADMAP_DUP_ID'), dup.stdout + dup.stderr);
    fs.writeFileSync(path.join(rmRepo, 'design', 'roadmap.md'), `\uFEFF${roadmapText}`);
    const bom = rmJson('roadmap-status.mjs', ['--item', 'quick-fix']);
    check('BOM 路线图可解析', bom.status === 0 && bom.parsed?.items?.length === 1, bom.stdout + bom.stderr);
    fs.writeFileSync(path.join(rmRepo, 'design', 'roadmap.md'), roadmapText);
  }

  // 8b) 链级异常（只有报告没有任务书）必须透出，不得因未映射事项而漏检
  {
    rmReport('report-orphan-neko@boss.md', coordC);
    const abnormal = run('check-roadmap.mjs', [], { cwd: rmRepo });
    check('异常链透出 → CHAIN_ABNORMAL', abnormal.status !== 0 && abnormal.stdout.includes('CHAIN_ABNORMAL'), abnormal.stdout + abnormal.stderr);
    fs.rmSync(path.join(rmRepo, 'agentTeamWork', 'report', 'report-orphan-neko@boss.md'));
  }

  // 8c) R12：init 自动骨架（启用 roadmap 且路线图缺失 → 惰性模板；不覆盖；零幻影事项）
  {
    const scaffoldRepo = path.join(root, 'scaffold-repo');
    fs.mkdirSync(scaffoldRepo);
    git(scaffoldRepo, ['init', '-b', 'master']);
    fs.writeFileSync(path.join(scaffoldRepo, 'README.md'), '# x\n');
    git(scaffoldRepo, ['add', '-A']);
    git(scaffoldRepo, ['commit', '-m', 'i']);
    const scaffoldInit1 = run('init.mjs', ['--yes', '--dir', scaffoldRepo, '--coordinator', 'boss', '--executor', 'neko'], { cwd: scaffoldRepo });
    const scaffoldCfgPath = path.join(scaffoldRepo, 'teamwork.config.json');
    const scaffoldCfg = JSON.parse(fs.readFileSync(scaffoldCfgPath, 'utf8'));
    scaffoldCfg.roadmap = { designDir: '.', file: 'design/roadmap.md', milestonesDir: 'design/milestones' };
    fs.writeFileSync(scaffoldCfgPath, `${JSON.stringify(scaffoldCfg, null, 2)}\n`);
    const scaffoldInit2 = run('init.mjs', ['--yes', '--dir', scaffoldRepo, '--coordinator', 'boss'], { cwd: scaffoldRepo });
    const scaffoldFile = path.join(scaffoldRepo, 'design', 'roadmap.md');
    let scaffoldInit2Json = null;
    try { scaffoldInit2Json = JSON.parse(scaffoldInit2.stdout); } catch { /* noop */ }
    check('init 自动骨架：路线图与任务图目录建立', scaffoldInit1.status === 0 && scaffoldInit2.status === 0
      && fs.existsSync(scaffoldFile)
      && fs.existsSync(path.join(scaffoldRepo, 'design', 'milestones', '.gitkeep'))
      && scaffoldInit2Json?.roadmapScaffold?.fileCreated === true, scaffoldInit2.stderr);
    const scaffoldCheck = run('check-roadmap.mjs', ['--json'], { cwd: scaffoldRepo });
    let scaffoldCheckJson = null;
    try { scaffoldCheckJson = JSON.parse(scaffoldCheck.stdout); } catch { /* noop */ }
    check('惰性模板零幻影事项且机检通过', scaffoldCheck.status === 0
      && scaffoldCheckJson?.ok === true && scaffoldCheckJson?.itemCount === 0, scaffoldCheck.stdout + scaffoldCheck.stderr);
    fs.writeFileSync(scaffoldFile, '# 自定义路线图\n');
    const scaffoldInit3 = run('init.mjs', ['--yes', '--dir', scaffoldRepo, '--coordinator', 'boss'], { cwd: scaffoldRepo });
    check('自动骨架不覆盖既有路线图', scaffoldInit3.status === 0
      && fs.readFileSync(scaffoldFile, 'utf8') === '# 自定义路线图\n', scaffoldInit3.stderr);
  }

  // 8d) 联邦聚合：两机器域的同事项链；--machine 过滤
  {
    const fedRoadRepo = path.join(root, 'fed-road-repo');
    fs.mkdirSync(fedRoadRepo);
    git(fedRoadRepo, ['init', '-b', 'master']);
    for (const machineId of ['alpha', 'beta']) {
      for (const kind of ['task', 'report']) {
        fs.mkdirSync(path.join(fedRoadRepo, 'agentTeamWork', machineId, kind, 'archive'), { recursive: true });
      }
    }
    fs.mkdirSync(path.join(fedRoadRepo, 'design', 'milestones', 'shop'), { recursive: true });
    fs.writeFileSync(path.join(fedRoadRepo, 'teamwork.config.json'), JSON.stringify({
      machines: [
        { id: 'alpha', host: HERE, agents: [{ id: 'boss', role: 'coordinator' }, { id: 'neko', role: 'executor' }] },
        { id: 'beta', host: 'OTHER-MACHINE', agents: [{ id: 'tora', role: 'coordinator' }, { id: 'puma', role: 'executor' }] },
      ],
      roadmap: { designDir: '.', file: 'design/roadmap.md', milestonesDir: 'design/milestones' },
    }));
    fs.writeFileSync(path.join(fedRoadRepo, 'design', 'roadmap.md'),
      '## 大事项：`shop`\n\n### 里程碑：`cart`\n\n- `cart-item-a` 合并\n');
    fs.writeFileSync(path.join(fedRoadRepo, 'design', 'milestones', 'shop', 'cart.md'), '# g\n');
    const fedCoords = '- 大事项：`shop`\n- 里程碑：`cart`\n- 路线图事项：`cart-item-a`\n';
    fs.writeFileSync(path.join(fedRoadRepo, 'agentTeamWork', 'alpha', 'task', 'task-a-boss@neko.md'), fedCoords);
    fs.writeFileSync(path.join(fedRoadRepo, 'agentTeamWork', 'beta', 'task', 'task-b-tora@puma.md'), fedCoords);
    fs.writeFileSync(path.join(fedRoadRepo, 'README.md'), '# fed\n');
    git(fedRoadRepo, ['add', '-A']);
    git(fedRoadRepo, ['commit', '-m', 'i']);
    const fedAll = run('roadmap-status.mjs', ['--json'], { cwd: fedRoadRepo });
    let fedAllJson = null;
    try { fedAllJson = JSON.parse(fedAll.stdout); } catch { /* noop */ }
    const fedItem = fedAllJson?.items?.[0];
    const fedMachines = (fedItem?.chains ?? []).map((chain) => chain.machine).sort();
    check('联邦聚合：两机器域链映射到同一事项', fedAll.status === 0
      && fedItem?.chains?.length === 2 && fedMachines.join(',') === 'alpha,beta', fedAll.stdout + fedAll.stderr);
    const fedAlphaOnly = run('roadmap-status.mjs', ['--json', '--machine', 'alpha'], { cwd: fedRoadRepo });
    let fedAlphaJson = null;
    try { fedAlphaJson = JSON.parse(fedAlphaOnly.stdout); } catch { /* noop */ }
    check('--machine 过滤后仅剩本域链', fedAlphaOnly.status === 0
      && fedAlphaJson?.items?.[0]?.chains?.length === 1
      && fedAlphaJson?.items?.[0]?.chains?.[0]?.machine === 'alpha', fedAlphaOnly.stdout + fedAlphaOnly.stderr);
  }

  // 8e) 坐标归属不一致（里程碑错配 / 独立任务用路线坐标）
  {
    rmTask('task-attr-boss@neko.md', ['大事项：`shop`', '里程碑：`wrong-ms`', '路线图事项：`cart-item-a`']);
    const attr = run('check-roadmap.mjs', [], { cwd: rmRepo });
    check('坐标归属不一致 → ROADMAP_COORD_ATTRIBUTION', attr.status !== 0
      && attr.stdout.includes('ROADMAP_COORD_ATTRIBUTION'), attr.stdout + attr.stderr);
    fs.rmSync(path.join(rmRepo, 'agentTeamWork', 'task', 'task-attr-boss@neko.md'));
    rmTask('task-sa-boss@neko.md', ['大事项：`shop`', '里程碑：`cart`', '路线图事项：`quick-fix`']);
    const standaloneAttr = run('check-roadmap.mjs', [], { cwd: rmRepo });
    check('独立任务事项用路线坐标 → ROADMAP_COORD_ATTRIBUTION', standaloneAttr.status !== 0
      && standaloneAttr.stdout.includes('ROADMAP_COORD_ATTRIBUTION'), standaloneAttr.stdout + standaloneAttr.stderr);
    fs.rmSync(path.join(rmRepo, 'agentTeamWork', 'task', 'task-sa-boss@neko.md'));
  }

  // 8f) 里程碑任务图缺失 / 孤儿任务图（warning；非 strict 不判红）
  {
    const cartGraph = path.join(rmRepo, 'design', 'milestones', 'shop', 'cart.md');
    fs.rmSync(cartGraph, { force: true });
    const noGraph = run('check-roadmap.mjs', [], { cwd: rmRepo });
    check('里程碑任务图缺失 → warning 不判红', noGraph.status === 0
      && noGraph.stdout.includes('ROADMAP_MILESTONE_FILE_MISSING'), noGraph.stdout + noGraph.stderr);
    fs.writeFileSync(cartGraph, '# 任务图\n');
    fs.writeFileSync(path.join(rmRepo, 'design', 'milestones', 'shop', 'ghost-ms.md'), '# 孤儿\n');
    const orphanGraph = run('check-roadmap.mjs', [], { cwd: rmRepo });
    check('孤儿任务图（不对应里程碑）→ warning', orphanGraph.status === 0
      && orphanGraph.stdout.includes('ROADMAP_ORPHAN_TASKGRAPH'), orphanGraph.stdout + orphanGraph.stderr);
    fs.rmSync(path.join(rmRepo, 'design', 'milestones', 'shop', 'ghost-ms.md'));
    fs.mkdirSync(path.join(rmRepo, 'design', 'milestones', 'ghost-init'));
    fs.writeFileSync(path.join(rmRepo, 'design', 'milestones', 'ghost-init', 'x.md'), '# 孤儿\n');
    const orphanDir = run('check-roadmap.mjs', [], { cwd: rmRepo });
    check('孤儿任务图目录（不对应大事项）→ warning', orphanDir.status === 0
      && orphanDir.stdout.includes('ROADMAP_ORPHAN_TASKGRAPH'), orphanDir.stdout + orphanDir.stderr);
    fs.rmSync(path.join(rmRepo, 'design', 'milestones', 'ghost-init'), { recursive: true, force: true });
  }

  // 8g) 路线图文件缺失 / 未知参数 / 未知机器域
  {
    const roadmapPath = path.join(rmRepo, 'design', 'roadmap.md');
    const roadmapBackup = fs.readFileSync(roadmapPath, 'utf8');
    fs.rmSync(roadmapPath);
    const missingFile = run('check-roadmap.mjs', [], { cwd: rmRepo });
    check('路线图文件缺失 → ROADMAP_FILE_MISSING', missingFile.status !== 0
      && missingFile.stderr.includes('ROADMAP_FILE_MISSING'), missingFile.stderr);
    fs.writeFileSync(roadmapPath, roadmapBackup);
    const badArgCheck = run('check-roadmap.mjs', ['--nope'], { cwd: rmRepo });
    const badArgStatus = run('roadmap-status.mjs', ['--nope'], { cwd: rmRepo });
    check('roadmap 工具未知参数 → ROADMAP_BAD_ARGS', badArgCheck.status !== 0
      && badArgCheck.stderr.includes('ROADMAP_BAD_ARGS')
      && badArgStatus.status !== 0 && badArgStatus.stderr.includes('ROADMAP_BAD_ARGS'),
    badArgCheck.stderr + badArgStatus.stderr);
    const ghostMachine = run('roadmap-status.mjs', ['--machine', 'ghost'], { cwd: rmRepo });
    check('roadmap 未知机器域 → ROADMAP_MACHINE_NOT_FOUND', ghostMachine.status !== 0
      && ghostMachine.stderr.includes('ROADMAP_MACHINE_NOT_FOUND'), ghostMachine.stderr);
  }

  // 8h) --mailbox-root 覆盖：从外部信箱读取并聚合
  {
    const altMail = path.join(root, 'roadmap-alt-mailbox');
    fs.mkdirSync(path.join(altMail, 'task', 'archive'), { recursive: true });
    fs.mkdirSync(path.join(altMail, 'report', 'archive'), { recursive: true });
    fs.writeFileSync(path.join(altMail, 'task', 'task-ext-boss@neko.md'),
      '- 大事项：`shop`\n- 里程碑：`cart`\n- 路线图事项：`cart-item-a`\n');
    const alt = rmJson('roadmap-status.mjs', ['--mailbox-root', altMail]);
    check('roadmap-status --mailbox-root 读取外部信箱', alt.status === 0
      && alt.parsed?.items?.find((entry) => entry.id === 'cart-item-a')?.execution === '实施中', alt.stdout + alt.stderr);
  }

  // 8i) 设计目录默认仓内化：默认 designDir=design（项目仓根下 design/，随项目 Git 同步）
  {
    const extRepo = path.join(root, 'ext-repo');
    fs.mkdirSync(extRepo);
    git(extRepo, ['init', '-b', 'master']);
    fs.writeFileSync(path.join(extRepo, 'README.md'), '# x\n');
    git(extRepo, ['add', '-A']);
    git(extRepo, ['commit', '-m', 'i']);
    run('init.mjs', ['--yes', '--dir', extRepo, '--coordinator', 'boss', '--executor', 'neko'], { cwd: extRepo });
    const extCfgPath = path.join(extRepo, 'teamwork.config.json');
    const extCfg = JSON.parse(fs.readFileSync(extCfgPath, 'utf8'));
    // 不配置 designDir = 默认 design（项目仓根下 design/，随项目 Git 同步）
    extCfg.roadmap = { file: 'roadmap.md', milestonesDir: 'milestones' };
    fs.writeFileSync(extCfgPath, `${JSON.stringify(extCfg, null, 2)}\n`);
    const extInit = run('init.mjs', ['--yes', '--dir', extRepo, '--coordinator', 'boss'], { cwd: extRepo });
    let extInitJson = null;
    try { extInitJson = JSON.parse(extInit.stdout); } catch { /* noop */ }
    const extDesignRoot = path.join(extRepo, 'design');
    check('默认 designDir：骨架落在项目仓根内 design/ 且纳入提交路径提示', extInit.status === 0
      && fs.existsSync(path.join(extDesignRoot, 'roadmap.md'))
      && fs.existsSync(path.join(extDesignRoot, 'milestones'))
      && extInitJson?.roadmapScaffold?.designDir === 'design'
      && typeof extInitJson?.roadmapScaffold?.designRoot === 'string'
      && samePath(extInitJson.roadmapScaffold.designRoot, extDesignRoot)
      && (extInitJson?.commitPaths ?? []).includes('design/roadmap.md')
      && (extInitJson?.commitCommands?.[0]?.argv ?? []).includes('design/roadmap.md'),
    JSON.stringify({
      status: extInit.status,
      roadmapScaffold: extInitJson?.roadmapScaffold,
      expectedDesignRoot: extDesignRoot,
      designRootMatches: typeof extInitJson?.roadmapScaffold?.designRoot === 'string'
        ? samePath(extInitJson.roadmapScaffold.designRoot, extDesignRoot) : false,
      commitPathsHasDesign: (extInitJson?.commitPaths ?? []).includes('design/roadmap.md'),
      commitCommandsHasDesign: (extInitJson?.commitCommands?.[0]?.argv ?? []).includes('design/roadmap.md'),
      stderr: extInit.stderr,
    }));
    const extCheck = run('check-roadmap.mjs', ['--json'], { cwd: extRepo });
    let extCheckJson = null;
    try { extCheckJson = JSON.parse(extCheck.stdout); } catch { /* noop */ }
    check('默认仓内惰性路线图机检通过', extCheck.status === 0 && extCheckJson?.ok === true
      && extCheckJson?.designDir === 'design', extCheck.stdout + extCheck.stderr);
    const extStatus = run('roadmap-status.mjs', ['--json'], { cwd: extRepo });
    let extStatusJson = null;
    try { extStatusJson = JSON.parse(extStatus.stdout); } catch { /* noop */ }
    check('roadmap-status 读取默认仓内路线图', extStatus.status === 0
      && Array.isArray(extStatusJson?.items) && extStatusJson?.enabled === true
      && extStatusJson?.designDir === 'design', extStatus.stdout + extStatus.stderr);
    // 采用路径：经 init 复制进仓的框架副本同样可用（默认仓内设计目录）
    const copiedTools = path.join(extRepo, 'scripts', 'agentTeamWork', 'scripts');
    const copiedCheck = spawnSync('node', [path.join(copiedTools, 'check-roadmap.mjs'), '--json'], {
      cwd: extRepo, encoding: 'utf8', windowsHide: true, env: BASE_ENV,
    });
    let copiedCheckJson = null;
    try { copiedCheckJson = JSON.parse(copiedCheck.stdout); } catch { /* noop */ }
    check('仓内副本 check-roadmap 可用（默认仓内设计目录）', copiedCheck.status === 0
      && copiedCheckJson?.ok === true && copiedCheckJson?.itemCount === 0,
    JSON.stringify({ status: copiedCheck.status, json: copiedCheckJson, stdout: copiedCheck.stdout, stderr: copiedCheck.stderr }));
    const copiedStatus = spawnSync('node', [path.join(copiedTools, 'roadmap-status.mjs'), '--json'], {
      cwd: extRepo, encoding: 'utf8', windowsHide: true, env: BASE_ENV,
    });
    let copiedStatusJson = null;
    try { copiedStatusJson = JSON.parse(copiedStatus.stdout); } catch { /* noop */ }
    check('仓内副本 roadmap-status 可用（默认仓内设计目录）', copiedStatus.status === 0
      && Array.isArray(copiedStatusJson?.items),
    JSON.stringify({ status: copiedStatus.status, json: copiedStatusJson, stdout: copiedStatus.stdout, stderr: copiedStatus.stderr }));
  }

  // 8k) file 支持相对 designDir 的子目录路径
  {
    const subRepo = path.join(root, 'sub-road-repo');
    fs.mkdirSync(subRepo);
    git(subRepo, ['init', '-b', 'master']);
    const subDesign = path.join(root, 'sub-design');
    fs.mkdirSync(path.join(subDesign, 'plans'), { recursive: true });
    fs.writeFileSync(path.join(subDesign, 'plans', 'roadmap.md'),
      '## 大事项：`shop`\n\n### 里程碑：`cart`\n\n- `item-a` x\n');
    fs.writeFileSync(path.join(subRepo, 'teamwork.config.json'), JSON.stringify({
      agents: [{ id: 'boss', role: 'coordinator', host: HERE }, { id: 'neko', role: 'executor', host: HERE }],
      roadmap: { designDir: subDesign, file: 'plans/roadmap.md', milestonesDir: 'plans/milestones' },
    }));
    fs.mkdirSync(path.join(subRepo, 'agentTeamWork', 'task', 'archive'), { recursive: true });
    fs.mkdirSync(path.join(subRepo, 'agentTeamWork', 'report', 'archive'), { recursive: true });
    fs.writeFileSync(path.join(subRepo, 'README.md'), '# x\n');
    git(subRepo, ['add', '-A']);
    git(subRepo, ['commit', '-m', 'i']);
    const subStatus = run('roadmap-status.mjs', ['--json'], { cwd: subRepo });
    let subJson = null;
    try { subJson = JSON.parse(subStatus.stdout); } catch { /* noop */ }
    check('file 支持相对 designDir 的子目录路径', subStatus.status === 0
      && subJson?.items?.[0]?.id === 'item-a', subStatus.stdout + subStatus.stderr);
  }

  // 8l) 语义不变量：撤出事项后其归档链坐标静默忽略；仅报告缺坐标必报
  {
    const withdrawnCoords = '- 大事项：`shop`\n- 里程碑：`cart`\n- 路线图事项：`withdrawn-item`\n';
    fs.writeFileSync(path.join(rmRepo, 'agentTeamWork', 'task', 'archive', 'task-old-boss@neko.md'), withdrawnCoords);
    fs.writeFileSync(path.join(rmRepo, 'agentTeamWork', 'report', 'archive', 'report-old-neko@boss.md'), withdrawnCoords);
    const softCheck = run('check-roadmap.mjs', [], { cwd: rmRepo });
    check('撤出事项后的归档链坐标静默忽略', softCheck.status === 0
      && !softCheck.stdout.includes('ROADMAP_ITEM_UNKNOWN'), softCheck.stdout + softCheck.stderr);
    fs.rmSync(path.join(rmRepo, 'agentTeamWork', 'task', 'archive', 'task-old-boss@neko.md'));
    fs.rmSync(path.join(rmRepo, 'agentTeamWork', 'report', 'archive', 'report-old-neko@boss.md'));
    rmTask('task-k-boss@neko.md', ['大事项：`shop`', '里程碑：`cart`', '路线图事项：`cart-item-a`']);
    fs.writeFileSync(path.join(rmRepo, 'agentTeamWork', 'report', 'report-k-neko@boss.md'), '# 无坐标报告\n');
    const reportMissing = run('check-roadmap.mjs', [], { cwd: rmRepo });
    check('仅报告缺坐标 → ROADMAP_COORD_MISSING', reportMissing.status !== 0
      && reportMissing.stdout.includes('ROADMAP_COORD_MISSING'), reportMissing.stdout + reportMissing.stderr);
    fs.rmSync(path.join(rmRepo, 'agentTeamWork', 'task', 'task-k-boss@neko.md'));
    fs.rmSync(path.join(rmRepo, 'agentTeamWork', 'report', 'report-k-neko@boss.md'));
  }

  // 8m) 链级异常时 roadmap-status exit 1（异常透出）
  {
    fs.writeFileSync(path.join(rmRepo, 'agentTeamWork', 'report', 'report-orphan2-neko@boss.md'), '# 只有报告\n');
    const abnormalStatus = run('roadmap-status.mjs', ['--json'], { cwd: rmRepo });
    let abnormalJson = null;
    try { abnormalJson = JSON.parse(abnormalStatus.stdout); } catch { /* noop */ }
    check('异常链 → roadmap-status exit 1 且透出 CHAIN_ABNORMAL', abnormalStatus.status !== 0
      && (abnormalJson?.problems ?? []).some((problem) => problem.code === 'CHAIN_ABNORMAL'), abnormalStatus.stdout + abnormalStatus.stderr);
    fs.rmSync(path.join(rmRepo, 'agentTeamWork', 'report', 'report-orphan2-neko@boss.md'));
  }

  // 8j) 显式绝对路径 designDir 生效；空 designDir 被配置校验拒绝
  {
    const absRepo = path.join(root, 'abs-design-repo');
    fs.mkdirSync(absRepo);
    git(absRepo, ['init', '-b', 'master']);
    const absDesign = path.join(root, 'abs-design');
    fs.mkdirSync(path.join(absDesign, 'milestones'), { recursive: true });
    fs.writeFileSync(path.join(absDesign, 'roadmap.md'), '## 大事项：`shop`\n\n### 里程碑：`cart`\n\n- `item-a` x\n');
    fs.writeFileSync(path.join(absRepo, 'teamwork.config.json'), JSON.stringify({
      agents: [{ id: 'boss', role: 'coordinator', host: HERE }, { id: 'neko', role: 'executor', host: HERE }],
      roadmap: { designDir: absDesign, file: 'roadmap.md', milestonesDir: 'milestones' },
    }));
    fs.mkdirSync(path.join(absRepo, 'agentTeamWork', 'task', 'archive'), { recursive: true });
    fs.mkdirSync(path.join(absRepo, 'agentTeamWork', 'report', 'archive'), { recursive: true });
    fs.writeFileSync(path.join(absRepo, 'README.md'), '# x\n');
    git(absRepo, ['add', '-A']);
    git(absRepo, ['commit', '-m', 'i']);
    const absStatus = run('roadmap-status.mjs', ['--json'], { cwd: absRepo });
    let absJson = null;
    try { absJson = JSON.parse(absStatus.stdout); } catch { /* noop */ }
    check('显式绝对路径 designDir 生效', absStatus.status === 0
      && absJson?.items?.[0]?.id === 'item-a', absStatus.stdout + absStatus.stderr);
    let designDirRejected = false;
    try {
      validateTeamworkConfig({
        agents: [{ id: 'c', role: 'coordinator' }],
        roadmap: { designDir: '', file: 'roadmap.md', milestonesDir: 'milestones' },
      });
    } catch { designDirRejected = true; }
    check('空 designDir 被配置校验拒绝', designDirRejected);
  }

  // 9) 未启用 roadmap：两工具 exit 0 + 明确提示（门禁友好）
  {
    const plainRepo = path.join(root, 'no-roadmap-repo');
    fs.mkdirSync(plainRepo);
    git(plainRepo, ['init', '-b', 'master']);
    fs.mkdirSync(path.join(plainRepo, 'agentTeamWork', 'task', 'archive'), { recursive: true });
    fs.mkdirSync(path.join(plainRepo, 'agentTeamWork', 'report', 'archive'), { recursive: true });
    fs.writeFileSync(path.join(plainRepo, 'teamwork.config.json'), JSON.stringify({
      agents: [{ id: 'boss', role: 'coordinator', host: HERE }, { id: 'neko', role: 'executor', host: HERE }],
    }));
    fs.writeFileSync(path.join(plainRepo, 'README.md'), '# x\n');
    git(plainRepo, ['add', '-A']);
    git(plainRepo, ['commit', '-m', 'i']);
    const checkDisabled = run('check-roadmap.mjs', [], { cwd: plainRepo });
    check('未启用：check-roadmap exit 0 明确提示', checkDisabled.status === 0
      && checkDisabled.stdout.includes('未启用'), checkDisabled.stdout + checkDisabled.stderr);
    const statusDisabled = run('roadmap-status.mjs', ['--json'], { cwd: plainRepo });
    let disabledJson = null;
    try { disabledJson = JSON.parse(statusDisabled.stdout); } catch { /* noop */ }
    check('未启用：roadmap-status JSON enabled:false', statusDisabled.status === 0 && disabledJson?.enabled === false, statusDisabled.stdout);
  }
}

// ---------- R7 补充：at-least-once 重投 / 跨树同身份锁 / 特殊路径 / mailbox-root 覆盖 ----------
{
  const { spawn: spawnR7 } = await import('node:child_process');
  const scaffoldR7 = (dir) => {
    fs.mkdirSync(dir);
    git(dir, ['init', '-b', 'master']);
    fs.mkdirSync(path.join(dir, 'agentTeamWork', 'task', 'archive'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'agentTeamWork', 'report', 'archive'), { recursive: true });
    const wtName = `wt-${path.basename(dir).toLowerCase().replace(/[^a-z0-9-]+/g, '-')}`;
    fs.writeFileSync(path.join(dir, 'teamwork.config.json'), JSON.stringify({
      agents: [
        { id: 'boss', role: 'coordinator', host: HERE },
        { id: 'neko', role: 'executor', worktree: wtName, host: HERE },
      ],
    }));
    fs.writeFileSync(path.join(dir, 'README.md'), '# r7\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'i']);
    git(dir, ['worktree', 'add', '--detach', `../${wtName}`]);
    return { wt: path.join(root, wtName) };
  };

  // H. at-least-once：事件输出后 confirm 丢失（输出后崩溃窗口）→ 同事件重投
  const aloRepo = path.join(root, 'alo-repo');
  scaffoldR7(aloRepo);
  fs.writeFileSync(path.join(aloRepo, 'agentTeamWork', 'task', 'task-alo-boss@neko.md'), '# t\n');
  const alo1 = run('mailbox-watch.mjs', ['--agent', 'neko', '--interval-ms', '50'], { cwd: aloRepo });
  check('at-least-once 首次投递并落已通知快照', alo1.status === 0 && alo1.stdout.includes('taskname=alo')
    && fs.existsSync(path.join(aloRepo, 'scripts', '.run', 'mailbox-watch', 'task-neko.json')), alo1.stdout + alo1.stderr);
  fs.rmSync(path.join(aloRepo, 'scripts', '.run', 'mailbox-watch', 'task-neko.json'));
  const alo2 = run('mailbox-watch.mjs', ['--agent', 'neko', '--interval-ms', '50'], { cwd: aloRepo });
  check('confirm 丢失后同事件重投（不丢唤醒）', alo2.status === 0 && alo2.stdout.includes('taskname=alo'), alo2.stdout + alo2.stderr);

  // I. 跨工作树同身份：不同 cwd 也共享同一把单实例锁
  const xlRepo = path.join(root, 'xl-repo');
  const { wt: xlWt } = scaffoldR7(xlRepo);
  const xlLock = path.join(xlRepo, 'scripts', '.run', 'mailbox-watch', 'task-neko.lock');
  const xlHolder = spawnR7('node', [path.join(scriptsDir, 'mailbox-watch.mjs'), '--agent', 'neko', '--interval-ms', '100'], {
    cwd: xlRepo, windowsHide: true, stdio: 'ignore', env: BASE_ENV,
  });
  let xlLocked = false;
  for (let i = 0; i < 100; i += 1) {
    if (fs.existsSync(xlLock)) { xlLocked = true; break; }
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
  check('主树 neko 持有 task-neko 锁', xlLocked);
  const xlSecond = run('mailbox-watch.mjs', ['--agent', 'neko', '--interval-ms', '100'], { cwd: xlWt });
  check('执行树同身份第二实例被同一把锁拒绝', xlSecond.status !== 0
    && xlSecond.stderr.includes('WATCH_ALREADY_RUNNING'), xlSecond.stderr);
  xlHolder.kill();
  await new Promise((resolve) => xlHolder.once('exit', resolve));

  // J. 空格与中文路径
  const spaceRepo = path.join(root, 'repo space 中文');
  scaffoldR7(spaceRepo);
  fs.writeFileSync(path.join(spaceRepo, 'agentTeamWork', 'task', 'task-path-boss@neko.md'), '# t\n');
  const pathWatch = run('mailbox-watch.mjs', ['--agent', 'neko', '--interval-ms', '50'], { cwd: spaceRepo });
  check('含空格/中文路径的监控投递', pathWatch.status === 0 && pathWatch.stdout.includes('taskname=path'), pathWatch.stdout + pathWatch.stderr);
  const pathChain = run('chain-status.mjs', [], { cwd: spaceRepo });
  check('含空格/中文路径的 chain-status', pathChain.status === 0 && pathChain.stdout.includes('path'), pathChain.stdout + pathChain.stderr);

  // K. --mailbox-root 覆盖语义（X = 信箱父目录，联邦自动下钻机器域）
  const mbRepo = path.join(root, 'mb-repo');
  scaffoldR7(mbRepo);
  const altMail = path.join(root, 'alt-mailbox');
  fs.mkdirSync(path.join(altMail, 'task', 'archive'), { recursive: true });
  fs.mkdirSync(path.join(altMail, 'report', 'archive'), { recursive: true });
  fs.writeFileSync(path.join(altMail, 'task', 'task-ext-boss@neko.md'), '# t\n');
  const mbWatch = run('mailbox-watch.mjs', ['--agent', 'neko', '--mailbox-root', altMail,
    '--state-dir', path.join(root, 'alt-state'), '--interval-ms', '50'], { cwd: mbRepo });
  check('监控 --mailbox-root 指向外部信箱', mbWatch.status === 0 && mbWatch.stdout.includes('taskname=ext'), mbWatch.stdout + mbWatch.stderr);
  const mbChain = run('chain-status.mjs', ['--mailbox-root', altMail, '--json'], { cwd: mbRepo });
  check('chain-status --mailbox-root 读取外部信箱', mbChain.status === 0 && mbChain.stdout.includes('ext'), mbChain.stdout + mbChain.stderr);
}

console.log(`\n${passed} passed, ${failed} failed`);
const drift = passed + failed !== EXPECTED_CHECKS;
if (drift) {
  console.log(`  - 检查项总数漂移：实际 ${passed + failed}，EXPECTED_CHECKS=${EXPECTED_CHECKS}`
    + '（新增/删除检查后请同步本常量与 README 验证表）');
}
if (failed > 0) {
  for (const item of failures) console.log(`  - ${item}`);
}
fs.rmSync(root, { recursive: true, force: true });
process.exit(failed > 0 || drift ? 1 : 0);
