#!/usr/bin/env node
// init.mjs · agentTeamWork 框架初始化（开箱即用）
//
// 在目标仓库一键落地协作框架：
//   1. 生成 teamwork.config.json（花名名册；主脑绑定当前机器，--force 才覆盖）
//   2. 建信箱目录 agentTeamWork/{task,report}/archive（.gitkeep）
//   3. 把框架脚本复制进 <仓>/scripts/agentTeamWork/（仓内自洽，可随仓分发）
//   4. 向 AGENTS.md 注入/更新协作规则段落（标记包裹，幂等重跑）
//   5. .gitignore 登记本机身份文件与运行态目录
//   6. 自检：配置可加载、链状态可查、监控身份可解析
//
// 用法：
//   node init.mjs                          交互式初始化当前仓
//   node init.mjs --yes --coordinator <花名> [--host <机器名>]
//                [--executor <花名,…>]      本机固定树执行者（自动配 worktree 目录）
//                [--remote-executor <花名,…> --remote-host <机器名>] 他机执行者（只读登记）
//                [--subagent <花名,…>]      本地子代理（不配信箱）
//                [--dir <目标仓>] [--force]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

import { AGENT_ID_RE, MACHINE_ID_RE, hostKey, machineForHost, mailboxScopeDir, stripBom, validateTeamworkConfig } from './lib/teamwork-config.mjs';
import { resolveRoadmapPaths } from './lib/roadmap.mjs';

export const FRAMEWORK_NAME = 'agentTeamWork';
export const FRAMEWORK_VERSION = '0.2.4';

const scriptsSrc = path.dirname(fileURLToPath(import.meta.url));
const frameworkRoot = path.resolve(scriptsSrc, '..');
const AGENTS_START = '<!-- agentTeamWork:START -->';
const AGENTS_END = '<!-- agentTeamWork:END -->';

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function arg(args, name, fallback = null) {
  // 两种形式等价支持：--name value 与 --name=value（内联形式曾静默失效，R6 P1）
  const inline = `--${name}=`;
  const inlineEntry = args.find((item) => item.startsWith(inline));
  if (inlineEntry !== undefined) return inlineEntry.slice(inline.length);
  const index = args.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = args[index + 1];
  // 缺值或下一个是另一个 flag：视为未提供，绝不让 'undefined'/flag 混进名册
  if (value === undefined || value.startsWith('--')) return fallback;
  return value;
}

function splitList(value) {
  return (value ?? '').split(',').map((item) => item.trim()).filter(Boolean);
}

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (result.error || result.status !== 0) {
    fail('INIT_GIT_FAILED', result.error?.message ?? result.stderr?.trim() ?? `git exit=${result.status}`);
  }
  return result.stdout.trim();
}

function checkAgentIds(ids, what) {
  for (const id of ids) {
    if (!AGENT_ID_RE.test(id)) {
      fail('INIT_BAD_ID', `${what} ${id} 不合法（${AGENT_ID_RE}：小写字母/数字/连字符）`);
    }
  }
  if (new Set(ids).size !== ids.length) {
    fail('INIT_DUP_ID', `${what}存在重复：${ids.join(', ')}`);
  }
}

async function promptAnswers(existing) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (question, fallback) => {
    const answer = (await rl.question(`${question}${fallback ? ` [${fallback}]` : ''}：`)).trim();
    return answer || fallback;
  };
  try {
    const coordinator = await ask('主脑花名（唯一，绑定本机）', existing?.coordinator ?? '');
    const host = await ask('主脑机器名', existing?.host ?? os.hostname());
    const executors = splitList(await ask('本机固定树执行者花名（逗号分隔，可空）', existing?.executors ?? ''));
    const remote = splitList(await ask('他机执行者花名（逗号分隔，可空）', existing?.remote ?? ''));
    const remoteHost = remote.length > 0
      ? await ask('他机执行者所在机器名', existing?.remoteHost ?? '')
      : '';
    const subagents = splitList(await ask('本地子代理花名（逗号分隔，可空）', existing?.subagents ?? ''));
    return { coordinator, host, executors, remote, remoteHost, subagents };
  } finally {
    rl.close();
  }
}

function buildMachine(answers, repoBasename, machineId) {
  checkAgentIds([answers.coordinator, ...answers.executors, ...answers.remote, ...answers.subagents], '花名');
  return {
    id: machineId,
    host: answers.host,
    agents: [
      { id: answers.coordinator, role: 'coordinator', title: '本机主脑' },
      ...answers.executors.map((id) => ({
        id, role: 'executor', worktree: `${repoBasename}-${id}`,
      })),
      ...answers.remote.map((id) => ({
        id, role: 'executor', host: answers.remoteHost, title: '执行者（他机，无固定树）',
      })),
      ...answers.subagents.map((id) => ({ id, role: 'subagent' })),
    ],
  };
}

function buildConfig(machine) {
  return {
    $comment: `agentTeamWork v${FRAMEWORK_VERSION} 名册——每台机器一个结对小队（1 主脑 + N 执行者）；id 即花名，全局唯一，一经启用不改名`,
    mailboxDir: 'agentTeamWork',
    stateDir: 'scripts/.run',
    machines: [machine],
    transport: { pullCommand: null },
    dependencyHooks: [],
    verifyLinks: [],
  };
}

/** 由主机名派生机器域 id（kebab）；--machine 可覆盖。 */
export function sanitizeMachineId(host) {
  const id = host.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').replace(/-{2,}/g, '-');
  return id || 'machine';
}

const FRAMEWORK_COPY_SOURCES = Object.freeze([
  'scripts/chain-status.mjs',
  'scripts/check-roadmap.mjs',
  'scripts/gate-lock.mjs',
  'scripts/identity.mjs',
  'scripts/init.mjs',
  'scripts/mailbox-watch.mjs',
  'scripts/roadmap-status.mjs',
  'scripts/worktree-sync.mjs',
  'scripts/lib',
  'scripts/test',
  'docs',
  'templates',
  'config',
  'assets',
  'README.md',
  'LICENSE',
  'CHANGELOG.md',
  '.gitignore',
]);
const COPY_EXCLUDED_DIRS = new Set(['.git', 'node_modules', '.run', 'tmp', 'agentTeamWork']);
const COPY_EXCLUDED_FILES = new Set(['.teamwork-identity.json', '.DS_Store', 'Thumbs.db']);

function copyPathKey(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isWithin(parent, child) {
  const rel = path.relative(copyPathKey(parent), copyPathKey(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function excludedCopyFile(name) {
  if (COPY_EXCLUDED_FILES.has(name)) return true;
  return name === '.lock' || name.endsWith('.lock') || name.includes('.lock.') || name.endsWith('.tmp');
}

function preflightCopyTarget(destDir) {
  const sourceRoot = path.resolve(frameworkRoot);
  const targetRoot = path.resolve(destDir);
  if (copyPathKey(sourceRoot) === copyPathKey(targetRoot)) return;
  if (isWithin(targetRoot, sourceRoot)) {
    fail('INIT_COPY_CONTAINMENT',
      `框架源目录 ${sourceRoot} 位于目标目录 ${targetRoot} 内——复制会覆盖源目录，已拒绝`);
  }
}

function preflightRoadmapMigration(roadmap, repoRoot) {
  if (!roadmap || roadmap.designDirExplicit) return;
  const roadmapPaths = resolveRoadmapPaths(roadmap, repoRoot);
  const legacyFile = path.resolve(repoRoot, roadmap.file);
  const designPrefix = (value) => value === 'design' || value.startsWith('design/');
  const usesRepoScheme = designPrefix(roadmap.file) || designPrefix(roadmap.milestonesDir);
  const legacyExists = copyPathKey(legacyFile) !== copyPathKey(roadmapPaths.file) && fs.existsSync(legacyFile);
  if (!usesRepoScheme && !legacyExists) return;
  const resolved = `按默认 ../design 会把活路线图解析到 ${roadmapPaths.file}`
    + (usesRepoScheme ? '（形成 design/design 嵌套）' : '');
  fail('INIT_ROADMAP_MIGRATION',
    `旧 roadmap 配置未显式设置 designDir：${resolved}`
    + `${legacyExists ? `，且仓内旧路线图仍存在于 ${legacyFile}` : ''}——拒绝在错误的默认位置生成空模板。`
    + '迁移二选一：① 把设计文档迁到项目外平级 design 并改 file/milestonesDir 为相对 designDir；'
    + '② 保留仓内布局并显式加 "designDir": "."');
}

/** 按明确源码清单把框架复制进目标仓，不含 mailbox/ 骨架与运行态产物。 */
function copyFramework(destDir) {
  const sourceRoot = path.resolve(frameworkRoot);
  const targetRoot = path.resolve(destDir);
  if (copyPathKey(sourceRoot) === copyPathKey(targetRoot)) {
    return ['（仓内副本运行，跳过自复制）'];
  }
  preflightCopyTarget(destDir);
  const copied = [];
  fs.mkdirSync(targetRoot, { recursive: true });

  const copyRecursive = (srcPath, destPath) => {
    if (isWithin(targetRoot, srcPath)) return; // 目标子树可能是源目录的一部分：跳过，防递归/自覆盖
    const info = fs.lstatSync(srcPath);
    if (info.isDirectory()) {
      if (COPY_EXCLUDED_DIRS.has(path.basename(srcPath))) return;
      fs.mkdirSync(destPath, { recursive: true });
      for (const child of fs.readdirSync(srcPath, { withFileTypes: true })) {
        const childSrc = path.join(srcPath, child.name);
        const childDest = path.join(destPath, child.name);
        if (child.isDirectory()) {
          if (COPY_EXCLUDED_DIRS.has(child.name) || excludedCopyFile(child.name)) continue;
          copyRecursive(childSrc, childDest);
        } else if (child.isFile()) {
          if (excludedCopyFile(child.name)) continue;
          copyRecursive(childSrc, childDest);
        }
      }
      return;
    }
    if (!info.isFile() || excludedCopyFile(path.basename(srcPath))) return;
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.copyFileSync(srcPath, destPath);
  };

  for (const entryName of FRAMEWORK_COPY_SOURCES) {
    const src = path.join(sourceRoot, entryName);
    if (!fs.existsSync(src)) continue;
    const isDirectory = fs.statSync(src).isDirectory();
    const dest = path.join(targetRoot, entryName);
    copyRecursive(src, dest);
    copied.push(isDirectory ? `${entryName}/` : entryName);
  }
  fs.mkdirSync(path.dirname(path.join(targetRoot, '.agentTeamWork-version')), { recursive: true });
  fs.writeFileSync(path.join(targetRoot, '.agentTeamWork-version'), `${FRAMEWORK_VERSION}\n`, 'utf8');
  return copied;
}

function agentsSection(answers, scriptRel, scopeRel, machineId, roadmap) {
  // 仓内相对路径一律正斜杠（反斜杠在 Git Bash 中会吞字符）；脚本位于 <框架根>/scripts/。
  // 曾生成 `node scripts\agentTeamWork/mailbox-watch.mjs`（路径缺 /scripts 且反斜杠），
  // AGENTS 指令全部不可执行（R11 P1）。
  const posix = (value) => String(value).replace(/\\/g, '/');
  const scriptsRel = `${posix(scriptRel)}/scripts`;
  const run = (script) => `node ${scriptsRel}/${script}`;
  const docsRel = `${posix(scriptRel)}/docs`;
  const scopePosix = posix(scopeRel);
  const modeLabel = machineId ? `机器域 ${machineId}` : '单机 flat 模式';
  const roadmapState = roadmap
    ? ((() => {
      const display = (rel) => (roadmap.designDir === '.' ? posix(rel) : `${posix(roadmap.designDir)}/${posix(rel)}`);
      return `当前已启用：设计目录 \`${posix(roadmap.designDir)}\`，活路线图 \`${display(roadmap.file)}\`，`
        + `任务图目录 \`${display(roadmap.milestonesDir)}\`。`;
    })())
    : '当前未启用；在 teamwork.config.json 增加 roadmap 块后重跑 init，即可写入实际路径。';
  const statusHint = machineId
    ? `（全局视图按机器域分组；--machine ${machineId} 只看本域）`
    : '（单机 flat 全局视图）';
  return `${AGENTS_START}
## 多 Agent 协作闭环（agentTeamWork v${FRAMEWORK_VERSION} · ${modeLabel}）

> 本段由 init.mjs 生成/更新，手工改动会在重跑 init 时被覆盖；协议全文见
> ${docsRel}/protocol.md。名册事实源 = teamwork.config.json。

- **${answers.coordinator} 是本机主脑**：本机全局决策、派单、集成与最终验收唯一角色，
  只能在 ${answers.host} 上行动（机器域绑定，框架强制）。执行者不得扩面、跳验收
  或以自述代替证据。
- **文件信箱承载任务/报告与协调通知**：主仓 \`${scopePosix}/{task,report}/\`（含 archive/），
  按机器域分目录——本域调度只管本机 agent；各机信箱仍随 Git 同步，全局可读进度。
  只有主脑写 task/；执行者读主仓 task/ 中 @自己 的任务，报告写主仓 report/。
  命名 \`task|report-<taskname>[R<n>][-v<n>][-cancel]-<发送方>@<接收方>.md\`。
  R 为返工轮，v 为当前轮修订；更新生成完整新 v 并归档旧版，撤回追加 -cancel。
  报告记录实际任务版本。执行树同路径副本不作领取依据。task_appended 指追加新任务链，不是同链补话。
  同链非合同协调由原任务完整主名追加 -notice/-noticeN（N≥2），仅主脑在 task/ 发给执行者；
  不得修改、复用或据此放宽验收，冲突以最高 R/v 任务书为准。链终态后 notice 失效；收尾先归档
  task/report，再按序号升序归档 notices。
- **监控布防（闭环）**：布防 = 常驻 worker（\`ensure\`）+ 当前会话受跟踪后台任务 \`wait\`（唤醒通道），
  两者缺一不可；仅执行 \`ensure\` 不算布防完成，\`wait\` 必须由当前会话的后台任务工具启动
  （任务列表中可见），游离 node 进程不会唤醒会话。
  主脑与执行者首次启动和会话恢复时执行 \`${run('mailbox-watch.mjs')} ensure\`，同身份仅一份且幂等；
  正常事件退出前自动创建继任者并写通知 outbox。
  Agent 将 \`${run('mailbox-watch.mjs')} wait --after-sequence <已处理序号>\` 作为受跟踪后台任务；
  新通知使 wait 输出并退出。收到通知后先 ensure，接住整批并保存计划/TODO，再执行
  \`${run('mailbox-watch.mjs')} ack --notification <id>\`，随后以本次序号重新 wait。
  已确认返回 already_acknowledged；旧批次被取代返回 superseded/supersededBy 且不确认后继，
  读取后继后仍须显式 ack；只有未知/伪造 id 才报 WATCH_ACK_MISMATCH。
- **结束回合 / 交报告前必检**：在本轮回复结束前，确认会话任务列表里有一条正在运行的
  \`${run('mailbox-watch.mjs')} wait --after-sequence <最新已处理序号>\`；刚处理完通知时先用本次已 ack 的
  最大序号重挂新的 wait，不要用旧序号重挂。交完报告而会话内没有 wait 在等时，后续通知只会写进 outbox、
  不会唤醒会话——而 worker 进程仍然健康，外部健康检查全绿，极易误判为「布防正常」。
- **各机入场**：每个工作树根执行 \`${run('identity.mjs')} init --agent <花名>\`。
- **任务书必录**：标题、任务版本（R/v）与修订字段（替代版本、修订原因、执行影响；取消时取消原因）、
  路线坐标、执行者、工作树、基线 SHA、任务分支、先读与事实边界、目标、写入边界、实现约束、验收、
  交付与自审（模板 scripts/agentTeamWork/templates/）。
- **报告必录**：实际执行的任务版本（R/v）与执行批次、相同坐标、基线/HEAD SHA、实际改动（含越界披露）、
  真实命令与结果逐项对照、未验证项/阻塞、自审。报告在 EV/工作目录审校定稿后一次 os.replace 进 report/，
  临时文件不得放在信箱目录，落盘后禁止覆盖润色。多任务先接收调度：同基线且兼容可组成执行批次，其余进入 TODO；
  取消优先，停止新操作、保留现场并交取消回执。
- **路线治理（可选）**：模型与约定见 \`${docsRel}/roadmap.md\`，工具契约见
  \`${docsRel}/roadmap-design.md\`。${roadmapState}
  启用后任务坐标引用活路线图有效事项，open_questions 非空不得拆任务；验收全绿后
  同批归档任务/报告并撤出活路线图，链归档不等于事项完成。门禁与查询：
  \`${run('gate-lock.mjs')} run -- ${run('check-roadmap.mjs')}\` 机检，
  \`${run('roadmap-status.mjs')}\` 只读查询事项态。
- **工作树**：固定执行树一人一树，空闲 detached，任务建 \`feat/<task>-<agent>\`；
  主树仅主脑写入；换基只走 \`${run('worktree-sync.mjs')} sync <花名> --to <SHA>\`，
  顺序为上一链归档 → worktree-sync → 发布下一任务书。禁止裸 pull 和任务中换基；
  删树前四核（报告归档/git cherry 零未合入/脏树无独有/链接不串树）。
- **门禁互斥**：门禁与针对性测试经 \`${run('gate-lock.mjs')} run -- <命令>\`，
  同机跨树一把锁，禁止并发重负载。生产数据长写窗口使用项目自身数据锁与窗口标志，不长占 gate-lock；
  测试包装须等待数据窗口结束，不能只看门禁锁空闲。
- **状态查询**：\`${run('chain-status.mjs')}\`${statusHint}。
${AGENTS_END}`;
}

function upsertAgentsMd(repoRoot, section) {
  const file = path.join(repoRoot, 'AGENTS.md');
  let content = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '# 仓库工作约定\n';
  const start = content.indexOf(AGENTS_START);
  const end = content.indexOf(AGENTS_END);
  if (start >= 0 && end > start) {
    content = `${content.slice(0, start)}${section}${content.slice(end + AGENTS_END.length)}`;
  } else {
    const glue = content.endsWith('\n') ? '\n' : '\n\n';
    content = `${content}${glue}${section}\n`;
  }
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

function ensureGitignore(repoRoot, stateDir = 'scripts/.run') {
  const file = path.join(repoRoot, '.gitignore');
  const normalizedState = stateDir.replace(/\/+$/, '');
  const wanted = ['.teamwork-identity.json', `${normalizedState}/`];
  let content = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const lines = content.split(/\r?\n/).map((line) => line.trim());
  const missing = wanted.filter((item) => !lines.includes(item) && !lines.includes(`/${item}`));
  if (missing.length === 0) return { file, added: [] };
  const prefix = content.length > 0 && !content.endsWith('\n') ? '\n' : '';
  fs.writeFileSync(file, `${content}${prefix}${missing.join('\n')}\n`, 'utf8');
  return { file, added: missing };
}

const KNOWN_FLAGS = new Set([
  '--yes', '--coordinator', '--host', '--executor', '--remote-executor', '--remote-host',
  '--subagent', '--dir', '--machine', '--force',
]);

/** 未知参数 fail-closed（R8 P1：拼错参数不得静默生成名册）。 */
function assertKnownFlags(args) {
  for (const item of args) {
    if (!item.startsWith('--')) continue;
    const name = item.includes('=') ? item.slice(0, item.indexOf('=')) : item;
    if (!KNOWN_FLAGS.has(name)) {
      fail('INIT_BAD_ARGS', `未知参数：${item}（可用：${[...KNOWN_FLAGS].join(' ')}）`);
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  assertKnownFlags(args);
  const targetDir = path.resolve(arg(args, 'dir') ?? process.cwd());
  const repoRoot = path.resolve(git(targetDir, ['rev-parse', '--show-toplevel']));
  const force = args.includes('--force');
  const scriptRel = path.join('scripts', 'agentTeamWork');

  // 1. 名册答案（flags 优先，缺省交互；--yes 且缺主脑即报错）
  // host：显式给出但为空白 = 视为未提供，回退本机名——空 host 名册绝不允许落盘
  //（名册写入先于配置校验，半成品名册会污染目标仓，R6 P1）。
  const hostArg = arg(args, 'host');
  let answers = {
    coordinator: arg(args, 'coordinator'),
    host: hostArg !== null && hostArg.trim() !== '' ? hostArg.trim() : os.hostname(),
    executors: splitList(arg(args, 'executor')),
    remote: splitList(arg(args, 'remote-executor')),
    remoteHost: arg(args, 'remote-host'),
    subagents: splitList(arg(args, 'subagent')),
  };
  const configPath = path.join(repoRoot, 'teamwork.config.json');
  const configExists = fs.existsSync(configPath);
  if (!answers.coordinator) {
    if (args.includes('--yes') || !process.stdin.isTTY) {
      fail('INIT_BAD_ARGS', '缺少 --coordinator <花名>（非交互模式必须显式给出主脑花名）');
    }
    answers = await promptAnswers(answers);
    if (!answers.coordinator) fail('INIT_BAD_ARGS', '主脑花名不能为空');
  }

  if (answers.remote.length > 0 && (!answers.remoteHost || answers.remoteHost.trim() === '')) {
    fail('INIT_BAD_ARGS', '--remote-executor 必须同时提供 --remote-host <机器名>，不得生成不可归属的执行者');
  }

  // 2. 名册：新建 / 多机加入（保留他机机器段）/ 幂等保持（--force 只覆盖本机段）
  const machineId = arg(args, 'machine') ?? sanitizeMachineId(answers.host);
  if (!MACHINE_ID_RE.test(machineId)) {
    fail('INIT_BAD_MACHINE', `--machine ${machineId} 不合法（${MACHINE_ID_RE}）`);
  }
  let configAction = 'kept';
  const removedAgents = [];
  const machine = buildMachine(answers, path.basename(repoRoot), machineId);
  // 先构造「待写入名册」，内存校验通过后才落盘——半成品非法名册会毒化整个仓
  //（chain-status / 监控 / 换基全部不可用，R9 P1）。--force 只覆盖本机段与
  // host 占用检查无关：host 是机器域解析锚，任何情况下都不得重复登记。
  let prospective = null;
  let existing = null;
  if (!configExists) {
    prospective = buildConfig(machine);
    configAction = 'created';
  } else {
    try {
      existing = JSON.parse(stripBom(fs.readFileSync(configPath, 'utf8')));
    } catch (error) {
      fail('INIT_CONFIG_UNREADABLE',
        `现有名册不可解析（${configPath}）：${error.message}——先人工修复该文件（或确认无用后删除）再重跑 init`);
    }
    if (Array.isArray(existing.machines)) {
      const index = existing.machines.findIndex((item) => item.id === machineId);
      if (index >= 0 && hostKey(existing.machines[index].host) !== hostKey(answers.host)) {
        fail('INIT_MACHINE_HOST_CONFLICT',
          `机器段 ${machineId} 已绑定 host ${existing.machines[index].host}，与本次 host ${answers.host} 不一致——`
          + '机器 id 命中但 host 不同必须显式迁移/改名，--force 也不能跨 host 覆盖');
      }
      const hostTaken = existing.machines.findIndex((item) => hostKey(item.host) === hostKey(answers.host) && item.id !== machineId);
      if (index < 0 && hostTaken >= 0) {
        fail('INIT_HOST_TAKEN',
          `host ${answers.host} 已被机器段 ${existing.machines[hostTaken].id} 占用——`
          + '每台机器（host）只能登记一个机器段；同 host 的多容器/克隆请为各容器使用不同 host 名，'
          + '--force 不会绕过该约束');
      }
      if (index < 0) {
        existing.machines.push(machine);
        prospective = existing;
        configAction = 'joined';
      } else if (force) {
        removedAgents.push(...existing.machines[index].agents
          .filter((old) => !machine.agents.some((agent) => agent.id === old.id))
          .map((old) => old.id));
        existing.machines[index] = machine;
        prospective = existing;
        configAction = 'overwritten';
      }
    } else if (force) {
      const oldIds = (existing.agents ?? []).map((agent) => agent.id);
      removedAgents.push(...oldIds.filter((id) => !machine.agents.some((agent) => agent.id === id)));
      prospective = buildConfig(machine);
      configAction = 'overwritten';
    }
  }
  let config;
  if (prospective) {
    try {
      config = validateTeamworkConfig(prospective);
    } catch (error) {
      fail('INIT_CONFIG_INVALID',
        `待写入名册未通过校验，未修改任何文件：${error.message ?? error}`);
    }
  } else {
    try {
      config = validateTeamworkConfig(existing);
    } catch (error) {
      fail('INIT_CONFIG_INVALID',
        `现有名册未通过校验，未修改任何文件：${error.message ?? error}`);
    }
  }

  // 2b. 全量预检：目标机器段、roadmap 迁移与框架复制包含关系必须在任何写操作前通过，
  //     失败时目标仓保持完全不变（不落名册、不建信箱/委派目录、不留模板）。
  const targetSection = config.machines?.find((item) => item.id === machineId)
    ?? machineForHost(config);
  if (!targetSection) {
    fail('INIT_HOST_MISMATCH',
      `名册中找不到机器段 ${machineId}，且本机 ${answers.host} 未在名册登记——请检查 --machine/--host 参数`);
  }
  const scopeRel = mailboxScopeDir(config, targetSection);
  preflightRoadmapMigration(config.roadmap, repoRoot);
  preflightCopyTarget(path.join(repoRoot, scriptRel));

  if (prospective) {
    fs.writeFileSync(configPath, `${JSON.stringify(prospective, null, 2)}\n`, 'utf8');
  }

  // 3. 信箱骨架：落在**目标机器段**目录（不是按 host 反查——host 与本机不符时
  //    也绝不静默退化为扁平路径，P1-4）
  for (const kind of ['task', 'report']) {
    fs.mkdirSync(path.join(repoRoot, scopeRel, kind, 'archive'), { recursive: true });
    for (const keep of [
      path.join(repoRoot, scopeRel, kind, '.gitkeep'),
      path.join(repoRoot, scopeRel, kind, 'archive', '.gitkeep'),
    ]) {
      if (!fs.existsSync(keep)) fs.writeFileSync(keep, '', 'utf8');
    }
  }

  // 3b. 机间委派目录骨架（与信箱平级，机间委派的唯一载体）
  fs.mkdirSync(path.join(repoRoot, 'delegations', 'archive'), { recursive: true });
  for (const keep of [
    path.join(repoRoot, 'delegations', '.gitkeep'),
    path.join(repoRoot, 'delegations', 'archive', '.gitkeep'),
  ]) {
    if (!fs.existsSync(keep)) fs.writeFileSync(keep, '', 'utf8');
  }

  // 3c. 路线治理骨架：设计文档文件夹可位于项目外（roadmap.designDir，默认 ../design）。
  //     roadmap 启用且活路线图缺失时拷入惰性模板（示例缩进书写，解析为零事项）并建任务图
  //     目录；绝不覆盖既有文件（重跑幂等）。仓外目录不写 .gitkeep（不污染项目外文件夹）。
  let roadmapScaffold = null;
  if (config.roadmap) {
    const roadmapPaths = resolveRoadmapPaths(config.roadmap, repoRoot);
    const milestonesCreated = !fs.existsSync(roadmapPaths.milestonesDir);
    fs.mkdirSync(roadmapPaths.milestonesDir, { recursive: true });
    const relMilestones = path.relative(repoRoot, roadmapPaths.milestonesDir);
    const insideRepo = relMilestones === ''
      || (!relMilestones.startsWith('..') && !path.isAbsolute(relMilestones));
    if (milestonesCreated && insideRepo) {
      fs.writeFileSync(path.join(roadmapPaths.milestonesDir, '.gitkeep'), '', 'utf8');
    }
    let fileCreated = false;
    if (!fs.existsSync(roadmapPaths.file)) {
      fs.mkdirSync(path.dirname(roadmapPaths.file), { recursive: true });
      const templatePath = path.join(frameworkRoot, 'templates', 'roadmap-template.md');
      if (fs.existsSync(templatePath)) {
        fs.copyFileSync(templatePath, roadmapPaths.file);
        fileCreated = true;
      }
    }
    roadmapScaffold = {
      designDir: config.roadmap.designDir,
      designRoot: roadmapPaths.designRoot,
      file: config.roadmap.file,
      milestonesDir: config.roadmap.milestonesDir,
      fileCreated,
      milestonesCreated,
    };
  }

  // 4. 框架入仓 + AGENTS.md 段落（从**最终名册**回读生成，不用 CLI 参数，P2-2）+ .gitignore
  const finalCoordinator = targetSection.agents.find((agent) => agent.role === 'coordinator').id;
  const displayAnswers = { ...answers, coordinator: finalCoordinator, host: targetSection.host ?? answers.host };
  const copied = copyFramework(path.join(repoRoot, scriptRel));
  const agentsFile = upsertAgentsMd(
    repoRoot,
    agentsSection(displayAnswers, scriptRel, scopeRel, targetSection.id ?? null, config.roadmap),
  );
  const gitignore = ensureGitignore(repoRoot, config.stateDir);

  // 5. 自检：配置可加载、链状态可查（只查目标机器域——他机域未同步不影响本机初始化，P1-3）
  const chainArgs = [path.join(repoRoot, scriptRel, 'scripts', 'chain-status.mjs')];
  if (targetSection?.id) chainArgs.push('--machine', targetSection.id);
  const chain = spawnSync('node', chainArgs, {
    cwd: repoRoot, encoding: 'utf8', windowsHide: true,
  });
  const selfCheck = {
    configLoaded: (targetSection?.agents.length ?? 0) > 0,
    chainStatusExit: chain.status,
    machine: targetSection?.id ?? null,
    coordinator: targetSection?.agents.find((agent) => agent.role === 'coordinator')?.id ?? null,
  };

  console.log(JSON.stringify({
    framework: FRAMEWORK_NAME,
    version: FRAMEWORK_VERSION,
    repo: repoRoot,
    config: { path: configPath, action: configAction, removedAgents },
    mailbox: path.join(repoRoot, scopeRel),
    scriptsCopied: { dir: path.join(repoRoot, scriptRel), files: copied },
    agentsMd: agentsFile,
    gitignore,
    roadmapScaffold,
    selfCheck,
    nextSteps: (() => {
      // 输出给人抄的命令统一正斜杠（反斜杠在 Git Bash 中会吞字符，R11 P1）
      const posix = (value) => String(value).replace(/\\/g, '/');
      const scriptsRel = `${posix(scriptRel)}/scripts`;
      const repoRel = posix(scriptRel);
      const addPaths = ['teamwork.config.json', config.mailboxDir, 'delegations', repoRel, 'AGENTS.md', '.gitignore'];
      if (roadmapScaffold) {
        const relDesign = path.relative(repoRoot, roadmapScaffold.designRoot);
        const designInside = relDesign === ''
          || (!relDesign.startsWith('..') && !path.isAbsolute(relDesign));
        if (designInside) {
          if (relDesign === '') {
            for (const rel of [
              path.relative(repoRoot, path.join(roadmapScaffold.designRoot, roadmapScaffold.file)),
              path.relative(repoRoot, path.join(roadmapScaffold.designRoot, roadmapScaffold.milestonesDir)),
            ]) {
              if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) addPaths.push(rel);
            }
          } else {
            addPaths.push(relDesign);
          }
        }
      }
      const addList = [...new Set(addPaths.map(posix))].join(' ');
      return [
        `提交落地：git add ${addList} && git commit -m "chore: 接入 agentTeamWork 协作框架"`,
        `主脑布防：node ${scriptsRel}/mailbox-watch.mjs ensure（幂等；事件退出自动继任）——ensure 只拉起常驻 worker，还需在会话里挂受跟踪的 wait 才算布防完成`,
        `各机入场：在每个执行树根运行 node ${scriptsRel}/identity.mjs init --agent <花名>`,
        `他机加入：在另一台机器的本仓克隆上运行 init --coordinator <他机主脑花名>（自动登记新机器段），提交推送名册`,
        `端到端自检：node ${scriptsRel}/test/smoke.mjs`,
      ];
    })(),
  }, null, 2));
  return selfCheck.configLoaded && selfCheck.chainStatusExit === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      console.error(`init_error=${error.code ?? 'INIT_FAILED'}`);
      console.error(String(error.message ?? error));
      process.exitCode = 1;
    },
  );
}
