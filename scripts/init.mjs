#!/usr/bin/env node
// init.mjs · agentTeamWork 框架初始化（开箱即用）
//
// 在目标仓库一键落地协作框架：
//   1. 生成 teamwork.config.json（花名名册；主脑绑定当前机器，--force 非破坏合并本机段）
//   2. 建信箱目录 agentTeamWork/{task,report}/archive（.gitkeep）
//   3. 把框架脚本复制进 <仓>/scripts/agentTeamWork/（仓内自洽，可随仓分发）
//   4. 向 AGENTS.md 注入/更新协作规则段落（标记包裹，幂等重跑）
//   5. .gitignore 登记本机身份文件与运行态目录
//   6. 自检：配置可加载、链状态可查、监控身份可解析
//
// 用法：
//   node init.mjs                          交互式初始化当前仓
//   node init.mjs --inspect --dir <repo>   只读巡检并输出 JSON（无需 --coordinator，不写盘）
//   node init.mjs --plan --answers <file> --dir <repo>
//                                          只读生成确定性计划 JSON（不写盘、不动 git index）
//   node init.mjs --yes --answers <file> --dir <repo> [--force]
//                                          按答案文件执行（与 --plan 复用同一计划器）
//   node init.mjs --yes --coordinator <花名> [--host <机器名>]
//                [--executor <花名,…>]      本机固定树执行者（自动配 worktree 目录）
//                [--remote-executor <花名,…> --remote-host <机器名>] 他机执行者（只读登记）
//                [--subagent <花名,…>]      本地子代理（不配信箱）
//                [--machine <机器id>] [--dir <目标仓>] [--force]
//
// --answers 严格白名单 JSON（未知字段一律拒绝）：
//   {
//     "coordinator": "<花名>",                    // 必填
//     "executors": ["<花名>", ...],               // 可选；本机固定树执行者（显式增删）
//     "machine": "<机器id>",                       // 可选；缺省优先按 host 匹配既有机器段
//     "host": "<机器名>",                          // 可选；缺省 os.hostname()
//     "remoteExecutors": [{ "id": "<花名>", "host": "<他机名>" }], // 可选；只增改不删既有
//     "subagents": ["<花名>", ...],               // 可选；只增改不删既有
//     "roadmap": { "mode": "keep" | "disable" | "enable",
//                  "designDir": "...", "file": "...", "milestonesDir": "..." },
//                                                 // enable 必须三字段；也接受直接写三字段
//     "transport": { "mode": "keep" | "disable" | "fetch" },
//     "governanceProfile": "default" | "review-strict", // 可选；省略保持既有配置
//     "extraGovernanceRules": ["单行短规则", ...],   // 可选；显式 [] 清空，生成独立治理扩展段
//     "commitAuthorized": true | false,            // 默认 true；只影响 nextActions 计划
//     "createWorktrees": true | false,             // 默认 false；只影响 worktrees/nextActions 计划
//     "wake": { "<本机coordinator或固定executor>": { /* 同 agent.wake */ } | null } // 可选；整对象替换 / null 清除
//   }
// init 自身绝不执行 git commit/add/push，也不自动 git worktree add；只产出精确计划。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

import {
  AGENT_ID_RE,
  MACHINE_ID_RE,
  allAgentsOf,
  coordinatorOf,
  hostKey,
  isFederated,
  isMainModule,
  machinesOf,
  mailboxScopeDir,
  resolveWakeKind,
  stripBom,
  validateTeamworkConfig,
  WAKE_KIND_META,
} from './lib/teamwork-config.mjs';
import { resolveRoadmapPaths } from './lib/roadmap.mjs';

export const FRAMEWORK_NAME = 'agentTeamWork';
export const FRAMEWORK_VERSION = '0.8.0';

const scriptsSrc = path.dirname(fileURLToPath(import.meta.url));
const frameworkRoot = path.resolve(scriptsSrc, '..');
const AGENTS_START = '<!-- agentTeamWork:START -->';
const AGENTS_END = '<!-- agentTeamWork:END -->';
const GOVERNANCE_START = '<!-- agentTeamWork:governance:START -->';
const GOVERNANCE_END = '<!-- agentTeamWork:governance:END -->';
export const AGENTS_BLOCK_LIMITS = Object.freeze({
  maxBytes: 4500,
  maxLines: 50,
  governanceMaxBytes: 6000,
  governanceMaxLines: 40,
  governanceMaxRules: 20,
  governanceMaxRuleChars: 200,
});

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

const toPosix = (value) => String(value).replace(/\\/g, '/');

const SAFE_ENV_KEYS = [
  'PATH', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'SystemRoot', 'SystemDrive', 'WINDIR', 'COMSPEC', 'PATHEXT',
  'TEMP', 'TMP', 'TMPDIR', 'APPDATA', 'LOCALAPPDATA',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'SHELL',
];

/** 最小必要子进程环境：剔除 GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE/GIT_CONFIG_*、NODE_OPTIONS/NODE_PATH 等覆盖项。 */
export function cleanSubprocessEnv(extra = {}) {
  const env = {};
  for (const key of SAFE_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { ...env, ...extra };
}

const READ_ONLY_GIT_ENV = Object.freeze(cleanSubprocessEnv({
  GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0',
}));

function gitResult(cwd, args, options = {}) {
  if (options.fault) {
    const injected = String(process.env.TEAMWORK_INIT_FAULT_GIT ?? '')
      .split(',').map((item) => item.trim()).filter(Boolean);
    if (injected.includes(options.fault)) {
      return {
        ok: false,
        status: 1,
        stdout: '',
        stderr: `injected git fault: ${options.fault}`,
        error: null,
      };
    }
  }
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeoutMs ?? 60_000,
    env: READ_ONLY_GIT_ENV,
  });
  const rawStdout = result.stdout ?? '';
  return {
    ok: !result.error && result.status === 0,
    status: result.status,
    stdout: options.raw ? rawStdout : rawStdout.trim(),
    stderr: (result.stderr ?? '').trim(),
    error: result.error ?? null,
  };
}

function git(cwd, args) {
  const result = gitResult(cwd, args);
  if (!result.ok) {
    fail('INIT_GIT_FAILED', result.error?.message ?? result.stderr ?? `git exit=${result.status}`);
  }
  return result.stdout;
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

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stripWindowsExtendedPathPrefix(value) {
  const text = String(value ?? '');
  if (process.platform !== 'win32') return text;
  if (/^\\\\\?\\UNC\\/i.test(text)) return `\\\\${text.slice(8)}`;
  if (/^\\\\\?\\/i.test(text)) return text.slice(4);
  return text;
}

function resolvePathKey(value) {
  const resolved = path.resolve(stripWindowsExtendedPathPrefix(String(value ?? '')));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function builderExecutorIds(answers) {
  return answers.explicit?.executors === false ? [] : answers.executors;
}

function buildMachine(answers, repoBasename, machineId) {
  const localExecutors = builderExecutorIds(answers);
  checkAgentIds(
    [answers.coordinator, ...localExecutors, ...answers.remoteExecutors.map((item) => item.id), ...answers.subagents],
    '花名',
  );
  return {
    id: machineId,
    host: answers.host,
    agents: [
      { id: answers.coordinator, role: 'coordinator', title: '本机主脑' },
      ...localExecutors.map((id) => ({
        id, role: 'executor', worktree: `${repoBasename}-${id}`,
      })),
      ...answers.remoteExecutors.map((item) => ({
        id: item.id, role: 'executor', host: item.host, title: '执行者（他机，无固定树）',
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
  'scripts/cockpit.mjs',
  'cockpit.cmd',
  'cockpit.sh',
  'scripts/doctor.mjs',
  'scripts/gate-lock.mjs',
  'scripts/identity.mjs',
  'scripts/init.mjs',
  'scripts/mailbox-task.mjs',
  'scripts/mailbox-watch.mjs',
  'scripts/roadmap-status.mjs',
  'scripts/worktree-sync.mjs',
  'scripts/lib',
  'docs',
  'templates',
  'config',
  'assets/cockpit.html',
  'assets/cockpit.css',
  'assets/cockpit.core.js',
  'assets/cockpit.ui.js',
  'LICENSE',
  'CHANGELOG.md',
  '.gitignore',
]);
const COPY_EXCLUDED_DIRS = new Set(['.git', 'node_modules', '.run', 'tmp', 'agentTeamWork']);
const COPY_EXCLUDED_FILES = new Set(['.teamwork-identity.json', '.DS_Store', 'Thumbs.db']);

function copyPathKey(value) {
  return resolvePathKey(value);
}

function isWithin(parent, child) {
  const rel = path.relative(copyPathKey(parent), copyPathKey(child));
  return rel === '' || (rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel));
}

/** 对不存在的末段向上找最近已存在祖先解析 realpath（含 junction/符号链接），再拼回末段。 */
function realPathWithTail(targetPath) {
  let cur = path.resolve(stripWindowsExtendedPathPrefix(String(targetPath ?? '')));
  const tail = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  let base = cur;
  try {
    const real = fs.realpathSync.native ?? fs.realpathSync;
    base = stripWindowsExtendedPathPrefix(real(cur));
  } catch { /* 解析失败退回字面路径 */ }
  return path.resolve(base, ...tail);
}

function isInsidePath(parentDir, childPath) {
  const rel = path.relative(copyPathKey(parentDir), copyPathKey(childPath));
  return rel === '' || (rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel));
}

/** 源/目标经真实路径解析后是否同为本仓受管框架目录（覆盖 /var↔/private/var、junction、symlink 别名）。 */
function isInRepositoryFrameworkSelfCopy(sourceRoot, targetRoot, repoRoot) {
  const realSource = realPathWithTail(sourceRoot);
  const realTarget = realPathWithTail(targetRoot);
  if (copyPathKey(realSource) !== copyPathKey(realTarget)) return false;
  const realRepo = realPathWithTail(repoRoot);
  const expectedRealTarget = path.join(realRepo, 'scripts', 'agentTeamWork');
  return copyPathKey(realTarget) === copyPathKey(expectedRealTarget);
}

function hasControlChars(value) {
  return /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(String(value ?? ''));
}

function dirHasNonGitkeepContent(dir) {
  if (!fs.existsSync(dir)) return false;
  let stat;
  try { stat = fs.statSync(dir); } catch { return false; }
  if (!stat.isDirectory()) return true;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return true; }
  for (const entry of entries) {
    if (entry.name !== '.gitkeep') return true;
    if (entry.isDirectory()) {
      if (dirHasNonGitkeepContent(path.join(dir, entry.name))) return true;
    }
  }
  return false;
}

function protectedGitDirs(repoRoot) {
  const dirs = [path.join(repoRoot, '.git')];
  for (const args of [['rev-parse', '--git-dir'], ['rev-parse', '--git-common-dir']]) {
    const result = gitResult(repoRoot, args);
    if (result.ok && result.stdout) {
      const abs = path.isAbsolute(result.stdout)
        ? path.resolve(result.stdout)
        : path.resolve(repoRoot, result.stdout);
      dirs.push(abs);
    }
  }
  const dotgit = path.join(repoRoot, '.git');
  try {
    if (fs.existsSync(dotgit) && fs.lstatSync(dotgit).isFile()) {
      const text = fs.readFileSync(dotgit, 'utf8');
      const match = /^gitdir:\s*(.+)$/m.exec(text);
      if (match) dirs.push(path.resolve(repoRoot, match[1].trim()));
    }
  } catch { /* .git 文件不可读时仍保护字面 .git 路径 */ }
  return [...new Set(dirs.map((item) => path.resolve(item)))];
}

function excludedCopyFile(name) {
  if (COPY_EXCLUDED_FILES.has(name)) return true;
  return name === '.lock' || name.endsWith('.lock') || name.includes('.lock.') || name.endsWith('.tmp');
}

function preflightCopyTarget(destDir, repoRoot = null) {
  const sourceRoot = path.resolve(frameworkRoot);
  const targetRoot = path.resolve(destDir);
  const root = path.resolve(repoRoot ?? path.resolve(targetRoot, '..', '..'));
  const realSource = realPathWithTail(sourceRoot);
  const realTarget = realPathWithTail(targetRoot);
  const realRepo = realPathWithTail(root);
  const expectedRealTarget = path.join(realRepo, 'scripts', 'agentTeamWork');
  if (copyPathKey(realSource) === copyPathKey(realTarget)
      && copyPathKey(realTarget) === copyPathKey(expectedRealTarget)) {
    return;
  }
  if (!isInsidePath(realRepo, realTarget)) {
    fail('INIT_COPY_CONTAINMENT',
      `真实复制目标 ${realTarget}（${targetRoot}）不在真实仓库 ${realRepo} 内——疑似 junction/符号链接逃逸，已拒绝`);
  }
  if (copyPathKey(realTarget) !== copyPathKey(expectedRealTarget)) {
    fail('INIT_COPY_CONTAINMENT',
      `真实复制目标 ${realTarget}（${targetRoot}）不等于受管期望目录 ${expectedRealTarget}——`
      + '目标路径链疑似被 junction/符号链接重定向到仓根或仓内其他位置，已拒绝');
  }
  if (isInsidePath(realTarget, realSource)) {
    fail('INIT_COPY_CONTAINMENT',
      `框架源目录 ${sourceRoot}（真实 ${realSource}）位于目标目录 ${targetRoot}（真实 ${realTarget}）内——复制会覆盖源目录，已拒绝`);
  }
  if (isWithin(targetRoot, sourceRoot)) {
    fail('INIT_COPY_CONTAINMENT',
      `框架源目录 ${sourceRoot} 位于目标目录 ${targetRoot} 内——复制会覆盖源目录，已拒绝`);
  }
  if (fs.existsSync(targetRoot)) {
    let rootStat;
    try { rootStat = fs.statSync(targetRoot); } catch { rootStat = null; }
    if (!rootStat || !rootStat.isDirectory()) return;
    const scan = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const entryPath = path.join(dir, entry.name);
        const realEntry = realPathWithTail(entryPath);
        if (!isInsidePath(realTarget, realEntry)) {
          fail('INIT_COPY_CONTAINMENT',
            `复制目标内条目 ${entryPath} 真实路径 ${realEntry} 逃逸出真实目标 ${realTarget}（疑似 junction/符号链接），已拒绝`);
        }
        let entryStat;
        try { entryStat = fs.lstatSync(entryPath); } catch { continue; }
        if (entryStat.isDirectory() && !entryStat.isSymbolicLink()) scan(entryPath);
      }
    };
    scan(targetRoot);
  }
}

function preflightRoadmapMigration(roadmap, repoRoot, scriptRel) {
  if (!roadmap) return;
  const posix = (value) => String(value).replace(/\\/g, '/');
  const normCase = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);
  const isInsideDir = (parentDir, childPath) => isInsidePath(parentDir, childPath);
  const realWithTail = (targetPath) => realPathWithTail(targetPath);
  const roadmapPaths = resolveRoadmapPaths(roadmap, repoRoot);

  // designRoot / file / milestonesDir 均不得落在框架副本目录或 Git 元数据目录内（字面 + realWithTail 双检查）。
  const fwRoot = path.join(repoRoot, scriptRel);
  const protectedPaths = [
    { label: '框架副本目录', path: fwRoot },
    ...protectedGitDirs(repoRoot).map((item) => ({ label: 'Git 元数据目录', path: item })),
  ];
  const candidates = [
    { label: 'roadmap.designDir', path: roadmapPaths.designRoot },
    { label: 'roadmap.file', path: roadmapPaths.file },
    { label: 'roadmap.milestonesDir', path: roadmapPaths.milestonesDir },
  ];
  for (const candidate of candidates) {
    for (const protectedItem of protectedPaths) {
      if (isInsideDir(protectedItem.path, candidate.path)
          || isInsideDir(realWithTail(protectedItem.path), realWithTail(candidate.path))) {
        fail('INIT_CONFIG_INVALID',
          `${candidate.label}（${candidate.path}）不能落在${protectedItem.label} ${protectedItem.path} 内`
          + '（字面或 junction/符号链接真实路径已命中）——请放在仓内独立目录（如 design 或 docs/design）');
      }
    }
  }

  const stripDesignPrefix = (value) => {
    let s = posix(value);
    while (/^design\//i.test(s)) s = s.slice('design/'.length);
    return s || posix(value);
  };
  const hasDesignPrefix = (value) => {
    const v = normCase(posix(value));
    return v === 'design' || v.startsWith('design/');
  };

  // 显式 designDir：仓内 design 命名习惯下拦截「designDir=design + file=design/...」拼错；
  // 仓外显式路径属于用户明确覆盖（如保留旧默认外置布局），按字面路径原样尊重。
  const designInsideRepo = isInsideDir(repoRoot, roadmapPaths.designRoot);
  if (roadmap.designDirExplicit) {
    const baseSeg = normCase(path.basename(roadmapPaths.designRoot));
    const firstSeg = (value) => normCase(posix(value).split('/')[0] ?? '');
    const isRepoRoot = path.resolve(roadmapPaths.designRoot) === path.resolve(repoRoot);
    if (designInsideRepo && !isRepoRoot && baseSeg === 'design'
        && (firstSeg(roadmap.file) === 'design' || firstSeg(roadmap.milestonesDir) === 'design')) {
      fail('INIT_ROADMAP_MIGRATION',
        `roadmap 显式 designDir="${roadmap.designDir}" 与 file/milestonesDir 的 "design/" 前缀重复，会解析到 ${roadmapPaths.file}（design/design 双层嵌套）。`
        + `file/milestonesDir 均相对 designDir 书写，请去掉重复前缀：如 "designDir": "${roadmap.designDir}", "file": "${stripDesignPrefix(roadmap.file)}", "milestonesDir": "${stripDesignPrefix(roadmap.milestonesDir)}"`);
    }
    return;
  }

  // 未显式提供 designDir（默认由旧默认 ../design 改为仓内 design）：拦截一切可能静默改读新空模板的情况。
  const usesRepoScheme = hasDesignPrefix(roadmap.file) || hasDesignPrefix(roadmap.milestonesDir);
  const legacyRootFile = path.resolve(repoRoot, roadmap.file);
  const legacyRootExists = copyPathKey(legacyRootFile) !== copyPathKey(roadmapPaths.file) && fs.existsSync(legacyRootFile);
  const legacyExtFile = path.resolve(repoRoot, '..', 'design', roadmap.file);
  const legacyExtExists = copyPathKey(legacyExtFile) !== copyPathKey(roadmapPaths.file) && fs.existsSync(legacyExtFile);
  const legacyRootMilestones = path.resolve(repoRoot, roadmap.milestonesDir);
  const legacyRootMilestonesExists = copyPathKey(legacyRootMilestones) !== copyPathKey(roadmapPaths.milestonesDir)
    && dirHasNonGitkeepContent(legacyRootMilestones);
  const legacyExtMilestones = path.resolve(repoRoot, '..', 'design', roadmap.milestonesDir);
  const legacyExtMilestonesExists = copyPathKey(legacyExtMilestones) !== copyPathKey(roadmapPaths.milestonesDir)
    && dirHasNonGitkeepContent(legacyExtMilestones);
  if (!usesRepoScheme && !legacyRootExists && !legacyExtExists
      && !legacyRootMilestonesExists && !legacyExtMilestonesExists) return;

  const reasons = [];
  if (usesRepoScheme) {
    const parts = [];
    if (hasDesignPrefix(roadmap.file)) {
      parts.push(`file="${roadmap.file}" 带 design/ 前缀，活路线图会拼到 ${roadmapPaths.file}（形成双层 design）`);
    }
    if (hasDesignPrefix(roadmap.milestonesDir)) {
      parts.push(`milestonesDir="${roadmap.milestonesDir}" 带 design/ 前缀，任务图目录会拼到 ${roadmapPaths.milestonesDir}（形成双层 design）`);
    }
    reasons.push(parts.join('；'));
  }
  if (legacyRootExists) reasons.push(`仓根旧布局的活路线图已存在：${legacyRootFile}`);
  if (legacyExtExists) reasons.push(`旧默认外置目录中的活路线图仍存在：${legacyExtFile}`);
  if (legacyRootMilestonesExists) reasons.push(`仓根旧布局的任务图目录仍有内容：${legacyRootMilestones}`);
  if (legacyExtMilestonesExists) reasons.push(`旧默认外置目录中的任务图目录仍有内容：${legacyExtMilestones}`);

  const options = [];
  if (usesRepoScheme || legacyRootExists || legacyRootMilestonesExists) {
    const dotPaths = resolveRoadmapPaths({ ...roadmap, designDir: '.', designDirExplicit: true }, repoRoot);
    options.push(`保留原目标路径不变（活路线图 = ${dotPaths.file}，任务图目录 = ${dotPaths.milestonesDir}）：显式写 "designDir": ".", "file": "${roadmap.file}", "milestonesDir": "${roadmap.milestonesDir}"，file/milestonesDir 原值不动`);
    const strippedFile = stripDesignPrefix(roadmap.file);
    const strippedMs = stripDesignPrefix(roadmap.milestonesDir);
    const designPaths = resolveRoadmapPaths({
      ...roadmap, designDir: 'design', designDirExplicit: true, file: strippedFile, milestonesDir: strippedMs,
    }, repoRoot);
    if (copyPathKey(designPaths.file) === copyPathKey(dotPaths.file)
        && copyPathKey(designPaths.milestonesDir) === copyPathKey(dotPaths.milestonesDir)) {
      options.push(`改用规整的仓内 design 目录（解析位置与上面完全相同，活路线图同为 ${designPaths.file}）：显式写 "designDir": "design", "file": "${strippedFile}", "milestonesDir": "${strippedMs}"`);
    }
  }
  if (legacyExtExists || legacyExtMilestonesExists) {
    const extPaths = resolveRoadmapPaths({ ...roadmap, designDir: '../design' }, repoRoot);
    options.push(`保持旧默认外置位置完全不动（活路线图 = ${extPaths.file}）：显式写 "designDir": "../design", "file": "${roadmap.file}", "milestonesDir": "${roadmap.milestonesDir}"（按字面路径保留；目录在项目仓外，不受本仓 Git 跟踪、多机不同步）`);
    const targetRelFile = usesRepoScheme ? stripDesignPrefix(roadmap.file) : roadmap.file;
    const targetRelMs = usesRepoScheme ? stripDesignPrefix(roadmap.milestonesDir) : roadmap.milestonesDir;
    const targetPaths = resolveRoadmapPaths({
      ...roadmap, designDir: 'design', designDirExplicit: true, file: targetRelFile, milestonesDir: targetRelMs,
    }, repoRoot);
    options.push(`迁入项目仓内 design/ 以随 Git 同步：先把旧文件 ${extPaths.file} 移到 ${targetPaths.file}、旧任务图目录 ${extPaths.milestonesDir} 移到 ${targetPaths.milestonesDir}（若目标已有文件先人工核对合并、不要覆盖），再在 roadmap 显式写 "designDir": "design", "file": "${targetRelFile}", "milestonesDir": "${targetRelMs}" 后重跑 init——init 不会替你搬运旧文件`);
  }

  const labels = ['①', '②', '③', '④', '⑤', '⑥'];
  fail('INIT_ROADMAP_MIGRATION',
    `roadmap 配置未显式设置 designDir，存在布局歧义（${reasons.join('；')}），为避免静默切换或生成错位空模板已拒绝初始化。`
    + `请从下面按实际情况选择一个方案后重跑：${options.map((text, index) => `${labels[index] ?? `${index + 1}.`} ${text}`).join('；')}`);
}

/** 按明确源码清单把框架复制进目标仓，不含 mailbox/ 骨架与运行态产物。 */
function copyFramework(destDir, repoRoot = null) {
  const sourceRoot = path.resolve(frameworkRoot);
  const targetRoot = path.resolve(destDir);
  const root = path.resolve(repoRoot ?? path.resolve(targetRoot, '..', '..'));
  if (isInRepositoryFrameworkSelfCopy(sourceRoot, targetRoot, root)
      || copyPathKey(sourceRoot) === copyPathKey(targetRoot)) {
    return ['（仓内副本运行，跳过自复制）'];
  }
  preflightCopyTarget(destDir, repoRoot);
  const realTargetRoot = realPathWithTail(targetRoot);
  const ensureDestContained = (destPath) => {
    const realDest = realPathWithTail(destPath);
    if (!isInsidePath(realTargetRoot, realDest)) {
      fail('INIT_COPY_CONTAINMENT',
        `复制写入目标 ${destPath} 真实路径 ${realDest} 逃逸出真实目标 ${realTargetRoot}（疑似 junction/符号链接），已拒绝`);
    }
  };
  const copied = [];
  ensureDestContained(targetRoot);
  fs.mkdirSync(targetRoot, { recursive: true });

  const copyRecursive = (srcPath, destPath) => {
    if (isWithin(realTargetRoot, realPathWithTail(srcPath))) return; // 目标子树可能是源目录的一部分：跳过，防递归/自覆盖
    const info = fs.lstatSync(srcPath);
    if (info.isDirectory()) {
      if (COPY_EXCLUDED_DIRS.has(path.basename(srcPath))) return;
      ensureDestContained(destPath);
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
    ensureDestContained(path.dirname(destPath));
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    ensureDestContained(destPath);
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
  const versionPath = path.join(targetRoot, '.agentTeamWork-version');
  ensureDestContained(path.dirname(versionPath));
  fs.mkdirSync(path.dirname(versionPath), { recursive: true });
  ensureDestContained(versionPath);
  fs.writeFileSync(versionPath, `${FRAMEWORK_VERSION}\n`, 'utf8');
  return copied;
}

function plannedCopyEntries() {
  const entries = [];
  for (const entryName of FRAMEWORK_COPY_SOURCES) {
    const src = path.join(frameworkRoot, entryName);
    if (!fs.existsSync(src)) continue;
    entries.push(fs.statSync(src).isDirectory() ? `${entryName}/` : entryName);
  }
  return entries;
}

function collectFrameworkCopyTree() {
  const entries = [];
  const sourceRoot = path.resolve(frameworkRoot);
  const walk = (srcPath, relPath) => {
    const info = fs.lstatSync(srcPath);
    if (info.isDirectory()) {
      if (COPY_EXCLUDED_DIRS.has(path.basename(srcPath))) return;
      entries.push({ rel: toPosix(relPath), type: 'dir' });
      for (const child of fs.readdirSync(srcPath, { withFileTypes: true })) {
        const childSrc = path.join(srcPath, child.name);
        const childRel = `${relPath}/${child.name}`;
        if (child.isDirectory()) {
          if (COPY_EXCLUDED_DIRS.has(child.name) || excludedCopyFile(child.name)) continue;
          walk(childSrc, childRel);
        } else if (child.isFile()) {
          if (excludedCopyFile(child.name)) continue;
          walk(childSrc, childRel);
        }
      }
      return;
    }
    if (info.isFile() && !excludedCopyFile(path.basename(srcPath))) {
      entries.push({ rel: toPosix(relPath), type: 'file' });
    }
  };
  for (const entryName of FRAMEWORK_COPY_SOURCES) {
    const src = path.join(sourceRoot, entryName);
    if (!fs.existsSync(src)) continue;
    walk(src, toPosix(entryName));
  }
  return entries;
}

function collectFrameworkCopyFiles() {
  return collectFrameworkCopyTree()
    .filter((entry) => entry.type === 'file')
    .map((entry) => entry.rel)
    .sort();
}

function normalizedText(file) {
  return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
}

function normalizeEol(text) {
  return String(text ?? '').replace(/\r\n/g, '\n');
}

function gitHeadFileSet(repoRoot) {
  const result = gitResult(repoRoot, ['-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', 'HEAD'], { raw: true });
  if (!result.ok) return null;
  return new Set(result.stdout.split(/\r?\n/).filter(Boolean));
}

function gitShowRaw(repoRoot, spec) {
  const result = gitResult(repoRoot, ['show', spec], { raw: true });
  return result.ok ? result.stdout : null;
}

export function computeWakePlan(config) {
  const allAgents = config?.agents ?? (config?.machines ?? []).flatMap((machine) => machine?.agents ?? []);
  let hasPush = false;
  let hasManual = false;
  for (const agent of allAgents ?? []) {
    const category = WAKE_KIND_META[agent?.wake?.kind ?? 'session-wait']?.category;
    if (category === 'push') hasPush = true;
    else if (category === 'manual') hasManual = true;
  }
  return { hasPush: Boolean(hasPush), hasManual: Boolean(hasManual) };
}

export function agentsSection(answers, scriptRel, scopeRel, machineId, roadmap, wakePlan = { hasPush: false, hasManual: false }) {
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
  const layeredWake = Boolean(wakePlan?.hasPush || wakePlan?.hasManual);
  const monitoringSection = layeredWake
    ? `### 监控布防
- **分层布防**：\`${run('mailbox-watch.mjs')} ensure\` 幂等起 worker(不唤醒)。\`session-wait\`(默认)闭环=worker+受跟踪 wait：通知 ensure → 读批存计划 → ack → 按 nextAfterSequence 重挂 wait(刚 ack 用返回值)；交报告/结束回合前查 alive wait；wait 单租约。
- **push/manual 不挂 wait**：会话内 wait 被拒 WATCH_WAIT_NOT_EXPECTED。push 收 \`[agentTeamWork 新任务推送]\` → \`pending --brief\`(或 pending) → 读任务书 → 存计划 → \`ack --notification <完整id>\` → 施工 → 原子报告 report/ → 结束回合；manual 手动 pending → 计划 → ack 轮询。
- **ack**：already_acknowledged 已确认；superseded 读 supersededBy 显式 ack 新 id；伪造/未知 id 报 WATCH_ACK_MISMATCH。
- **身份与命令**：执行树 \`${run('identity.mjs')} init --agent <花名>\`；跨树用主仓脚本与 --state-dir；执行者 --agent 优先、主脑禁传，主仓 cwd 传 --agent/--work-root；主脑 wake 为 push：不挂 wait，收推送主树 pending --mode report（无 --agent）→ 存计划→ack→复审合入归档→结束回合；补推主树 wake --mode report。
- **成员 watcher 异常（主脑兜底）**：先 doctor/status/pending 查因，按成员 armed 闭环：缺 wait 仅 session-wait 恢复、push/manual 不催挂；无 blocker 缺 worker 先 ensure；push wake-blocked 修配置、push-failed 用 \`wake --agent <花名>\` 补推(只认 status==='pushed')；manual 提醒轮询。配置/身份/锁/状态损坏停恢复留现场上报、不盲重试。CU 桌面操作须用户单独授权(默认不含)：核花名/焦点/工作树后仅输入目标对话区，禁非目标 shell/编辑器；约 2 分钟或 3 次无进展退恢复卡；已提醒≠已恢复。`
    : `### 监控布防
- **自动模式（默认）闭环 = 常驻 worker（ensure）+ 当前会话受跟踪 wait。** 启动 \`${run('mailbox-watch.mjs')} ensure\`（游离不唤醒）。
  通知：ensure → 读批存计划 → ack → 按 nextAfterSequence 重挂 wait；回合结束/交报告前查 alive wait。
  wait 单租约（冲突查 pid 或 --takeover-wait）；人工 pending 模式不挂 wait（worker-only 预期）。
- **ack 幂等**：already_acknowledged 已确认；superseded 须读取 supersededBy 并显式 ack 新 id；
  仅未知/伪造 id 报 WATCH_ACK_MISMATCH，不得盲目循环 ack。
- **身份与命令**：执行树 \`${run('identity.mjs')} init --agent <花名>\`；跨树用主仓绝对脚本与 --state-dir；执行者 --agent 优先，主脑不得传。
  执行者在主仓 cwd 须传 --agent 或 --work-root <执行树根>（status 查 identityVia）。
- **成员 watcher 异常（主脑兜底）**：先 doctor/status/pending 诊断；自动缺 wait、任一模式 worker 缺失/
  pending 无人接才触发，人工缺 wait 正常。无 blocker 的 worker 缺失先 ensure；仅用户单独明确授权
  桌面 GUI（全部默认不含）后，主脑可用 Computer Use/同等看屏键鼠提醒原会话按模式恢复：
  自动 ensure → pending/ack → 受跟踪 wait；人工 ensure → pending/ack → 继续手动 pending（不挂 wait）；
  再核对 currentAssignments 后继续，不代 ack、开重复窗口或扩任务。
  配置/身份/锁/状态损坏或原因不明即停恢复、保留现场并上报，不反复 ensure/注入；GUI 每步核对花名、
  工作树与焦点，仅输入目标 Agent 对话区，禁止非目标 shell/编辑器/不明窗口。无能力、未授权、定位失败、
  约 2 分钟或连续 3 次无进展则退为一成员一张恢复卡或请人介入。复核：自动模式 armed 才闭合，
  人工模式核对 workerRunning 与人工 pending；已提醒不等于已恢复。`;
  return `${AGENTS_START}
## 多 Agent 协作闭环（agentTeamWork v${FRAMEWORK_VERSION} · ${modeLabel}）

> 本段由 init.mjs 更新；协议：${docsRel}/protocol.md。
> 名册事实源 = teamwork.config.json，花名全局唯一。

### 角色与信箱
- **${answers.coordinator} 是本机主脑**：只能在 ${answers.host} 上行动，负责派单、集成与最终验收；
  执行者不得扩面、跳验收或以自述代替证据。
- **文件信箱**：主仓 \`${scopePosix}/{task,report}/\`，${machineId ? '按机器域分目录' : '单机 flat 布局'}；
  只有主脑写 task/，执行者读主仓 task/ 并在主仓 report/ 交报告，执行树副本不作领取依据。
- **版本与通知**：\`task|report-<taskname>[R<n>][-v<n>][-cancel]-<发送方>@<接收方>.md\`；更新生成新 v，
  撤回追加 -cancel，报告记录实际版本。notice 仅主脑发执行者，不改复用/放宽验收，以最高 R/v 为准；
  终态先归档 task/report 再按序 notices。

${monitoringSection}

### 任务与交付
- **任务与报告**：任务书/报告字段见 scripts/agentTeamWork/templates/。报告在 EV/工作目录定稿，临时文件不得入信箱，一次 os.replace 进 report/；
  落盘后更正走新 v/R。
- **调度与验收**：兼容组批；取消保现场交回执；同基名勿并派两人。
  撤回/归档用 \`${run('mailbox-task.mjs')}\`（子命令 cancel 或 archive；默认 dry-run，--apply）。

### 工作树、路线与门禁
- **工作树**：一人一树，主树仅主脑写入；换基只走
  \`${run('worktree-sync.mjs')} sync <花名> --to <SHA>\`，按归档上一链 → sync → 派单顺序；
  禁止裸 pull/任务中换基，删树四核见协议。
- **路线治理（可选）**：${roadmapState}
  启用后坐标引用有效事项、open_questions 非空不得派活；链归档不等于事项完成。check-roadmap 机检、
  roadmap-status 查询，详见 ${docsRel}/roadmap.md。
- **门禁与状态**：重负载经 \`${run('gate-lock.mjs')} run -- <命令>\` 互斥；生产数据窗口用业务锁，
  测试包装须等窗口结束。\`${run('chain-status.mjs')}\`${statusHint}只读推导任务链，异常显式红。
${AGENTS_END}`;
}

function governanceSection(config, scriptRel) {
  const profile = config?.governanceProfile ?? 'default';
  const rules = Array.isArray(config?.extraGovernanceRules) ? config.extraGovernanceRules : [];
  if (profile === 'default' && rules.length === 0) return '';
  const docsRel = `${toPosix(scriptRel)}/docs`;
  const lines = [
    GOVERNANCE_START,
    '## 项目治理扩展（agentTeamWork）',
    '',
    '> 本段由 init.mjs 按 teamwork.config.json 生成；不改动上方核心协作段，段外手写规则仍保留。',
  ];
  if (profile === 'review-strict') {
    lines.push(
      '- **发布前事实核查**：任务书基线断言须标「主脑读码核实（文件:行号）」或「主脑实测（探针与落点）」；终态可达性、异常类型、精确计数等读码不可定论项先跑临时探针核实，与基线冲突先改条款再派单。',
      `- **测试分级**：执行者只跑经 gate-lock 的直接相关针对性测试；全量回归由主脑合入时统一执行。完整口径见 \`${docsRel}/protocol.md\` 的 review-strict 节。`,
    );
  }
  for (const rule of rules) lines.push(rule.startsWith('- ') ? rule : `- ${rule}`);
  lines.push(GOVERNANCE_END);
  return lines.join('\n');
}

export function checkAgentsMarkers(content) {
  if (typeof content !== 'string') return { ok: false, detail: 'AGENTS 内容不是字符串' };
  for (const [label, startMarker, endMarker] of [
    ['核心受管段', AGENTS_START, AGENTS_END],
    ['治理扩展段', GOVERNANCE_START, GOVERNANCE_END],
  ]) {
    const starts = content.split(startMarker).length - 1;
    const ends = content.split(endMarker).length - 1;
    if (starts !== ends || starts > 1) {
      return { ok: false, detail: `${label}标记数量异常（START=${starts}, END=${ends}），拒绝猜测配对` };
    }
    if (starts === 1 && content.indexOf(endMarker) <= content.indexOf(startMarker)) {
      return { ok: false, detail: `${label} END 标记不在 START 之后` };
    }
  }
  if (content.includes(GOVERNANCE_START) && !content.includes(AGENTS_START)) {
    return { ok: false, detail: '治理扩展段缺少其前置核心受管段标记（治理段不能独立存在）' };
  }
  if (content.includes(AGENTS_START) && content.includes(GOVERNANCE_START)
      && content.indexOf(GOVERNANCE_START) < content.indexOf(AGENTS_END)) {
    return { ok: false, detail: '治理扩展段位于核心段 END 之前或与核心段重叠' };
  }
  return { ok: true };
}

function preferredEol(content) {
  const text = String(content);
  const crlfCount = (text.match(/\r\n/g) ?? []).length;
  const lfOnlyCount = text.replace(/\r\n/g, '').split('\n').length - 1;
  return crlfCount > lfOnlyCount ? '\r\n' : '\n';
}

function removeGovernanceBlock(content) {
  const start = content.indexOf(GOVERNANCE_START);
  const end = content.indexOf(GOVERNANCE_END);
  if (start < 0 || end <= start) return content;
  const eol = preferredEol(content);
  const sep = eol + eol;
  let prefix = content.slice(0, start);
  const suffix = content.slice(end + GOVERNANCE_END.length);
  // 只剥离本函数插入时产生的紧邻分隔符，绝不全局折叠段外手写空行。
  if (prefix.endsWith(sep)) prefix = prefix.slice(0, -sep.length);
  else if (prefix.endsWith(eol)) prefix = prefix.slice(0, -eol.length);
  return `${prefix}${suffix}`;
}

function renderGovernanceMd(content, governance) {
  if (!checkAgentsMarkers(content).ok) return content;
  const start = content.indexOf(GOVERNANCE_START);
  const end = content.indexOf(GOVERNANCE_END);
  if (start >= 0 && end > start) {
    if (!governance) return removeGovernanceBlock(content);
    const eol = preferredEol(content);
    return `${content.slice(0, start)}${governance.replace(/\r?\n/g, eol)}${content.slice(end + GOVERNANCE_END.length)}`;
  }
  if (!governance) return content;
  const eol = preferredEol(content);
  const block = governance.replace(/\r?\n/g, eol);
  const coreEnd = content.indexOf(AGENTS_END);
  if (coreEnd >= 0) {
    const insertAt = coreEnd + AGENTS_END.length;
    const before = content.slice(0, insertAt);
    const after = content.slice(insertAt);
    // after 原样保留（不注入额外尾换行），配合 remove 只剥离前置 sep，保证任意 after 均为精确逆运算。
    return `${before}${eol}${eol}${block}${after}`;
  }
  const glue = /\r?\n$/.test(content) ? eol : `${eol}${eol}`;
  return `${content}${glue}${block}${eol}`;
}

export function renderFullAgentsMd(content, section, governance = '') {
  return renderGovernanceMd(renderAgentsMd(content, section), governance);
}

function agentsSectionParamsForConfig(finalConfig, options = {}) {
  const machines = machinesOf(finalConfig);
  let targetSection = null;
  if (isFederated(finalConfig)) {
    if (options.machineId !== undefined && options.machineId !== null) {
      targetSection = machines.find((machine) => machine.id === options.machineId) ?? null;
      if (!targetSection) {
        const err = new Error(`AGENTS 渲染目标机器域不存在：${options.machineId}`);
        err.code = 'WAKE_BIND_CONFIG_INVALID';
        throw err;
      }
    }
    if (!targetSection) targetSection = machines[0] ?? null;
  } else {
    targetSection = machines[0] ?? null;
  }
  const scriptRel = options.scriptRel ?? path.join('scripts', 'agentTeamWork');
  const scopeRel = options.scopeRel ?? mailboxScopeDir(finalConfig, targetSection);
  const machineIdArg = targetSection?.id ?? null;
  const coordinator = targetSection?.agents?.find((agent) => agent.role === 'coordinator') ?? null;
  const coordinatorHost = targetSection
    ? (!isFederated(finalConfig) ? (coordinator?.host ?? null) : (targetSection.host ?? null))
    : null;
  const answers = {
    coordinator: coordinator?.id ?? coordinatorOf(finalConfig)?.id ?? null,
    host: options.host ?? coordinatorHost ?? os.hostname(),
  };
  return {
    scriptRel,
    scopeRel,
    machineIdArg,
    answers,
    roadmap: finalConfig?.roadmap ?? null,
    wakePlan: computeWakePlan(finalConfig),
  };
}

/** 按已验证名册生成核心受管段（与 init 的 agentsSection 参数同源）。 */
export function coreAgentsSectionForConfig(finalConfig, options = {}) {
  const params = agentsSectionParamsForConfig(finalConfig, options);
  return agentsSection(
    params.answers,
    params.scriptRel,
    params.scopeRel,
    params.machineIdArg,
    params.roadmap,
    params.wakePlan,
  );
}

/** 按已验证名册渲染完整 AGENTS.md（含核心段与治理段；段外手写内容逐字节保留）。 */
export function renderFullAgentsForConfig(existingContent, finalConfig, options = {}) {
  if (!checkAgentsMarkers(existingContent).ok) {
    const error = new Error('AGENTS 受管标记损坏');
    error.code = 'WAKE_BIND_AGENTS_MARKERS_INVALID';
    throw error;
  }
  const params = agentsSectionParamsForConfig(finalConfig, options);
  const section = agentsSection(
    params.answers,
    params.scriptRel,
    params.scopeRel,
    params.machineIdArg,
    params.roadmap,
    params.wakePlan,
  );
  const governance = governanceSection(finalConfig, params.scriptRel);
  const content = renderFullAgentsMd(existingContent, section, governance);
  return { content, section };
}

function buildAgentsBlockBudget(coreText, governanceText, config, coreAvailable = Boolean(coreText)) {
  const limits = AGENTS_BLOCK_LIMITS;
  const govAvailable = Boolean(config);
  const coreBytes = Buffer.byteLength(coreText, 'utf8');
  const coreLines = coreText ? coreText.split('\n').length : 0;
  const govBytes = Buffer.byteLength(governanceText, 'utf8');
  const govLines = governanceText ? governanceText.split('\n').length : 0;
  const rules = govAvailable && Array.isArray(config.extraGovernanceRules) ? config.extraGovernanceRules : [];
  const issues = [];
  if (govAvailable) {
    if (govBytes > limits.governanceMaxBytes) issues.push(`字节 ${govBytes}/${limits.governanceMaxBytes}`);
    if (govLines > limits.governanceMaxLines) issues.push(`行数 ${govLines}/${limits.governanceMaxLines}`);
    if (rules.length > limits.governanceMaxRules) issues.push(`规则条数 ${rules.length}/${limits.governanceMaxRules}`);
    const longRules = rules
      .map((rule, index) => ({ index: index + 1, length: Array.from(rule).length }))
      .filter((item) => item.length > limits.governanceMaxRuleChars);
    if (longRules.length > 0) {
      issues.push(`单条超过 ${limits.governanceMaxRuleChars} 字：第 ${longRules.map((item) => item.index).join('/')} 条`);
    }
  }
  return {
    available: coreAvailable,
    bytes: coreAvailable ? coreBytes : null,
    maxBytes: limits.maxBytes,
    lines: coreAvailable ? coreLines : null,
    maxLines: limits.maxLines,
    coreOk: coreAvailable ? (coreBytes <= limits.maxBytes && coreLines <= limits.maxLines) : null,
    governance: {
      available: govAvailable,
      bytes: govAvailable ? govBytes : null,
      maxBytes: limits.governanceMaxBytes,
      lines: govAvailable ? govLines : null,
      maxLines: limits.governanceMaxLines,
      rules: govAvailable ? rules.length : null,
      maxRules: limits.governanceMaxRules,
      maxRuleChars: limits.governanceMaxRuleChars,
      ok: govAvailable ? issues.length === 0 : null,
      issues,
    },
  };
}

function addAgentsBudgetBlockers(budget, addBlocker) {
  // 核心段指标透明披露但不在 plan 硬阻断（正常长路径/host 可能超 4500B 参考值）；
  // 只对配置注入的治理扩展段做超预算阻断。
  if (budget.governance.available && budget.governance.ok === false) {
    addBlocker('INIT_GOVERNANCE_BUDGET_EXCEEDED',
      `治理扩展段超出预算（${budget.governance.issues.join('；')}）；请缩短或删减 extraGovernanceRules（上限 ${budget.governance.maxRules} 条、单条 ${budget.governance.maxRuleChars} 字、总计 ${budget.governance.maxBytes} 字节/${budget.governance.maxLines} 行），绝不静默截断。`);
  }
}

function renderAgentsMd(content, section) {
  if (!checkAgentsMarkers(content).ok) return content;
  const eol = preferredEol(content);
  const formattedSection = section.replace(/\r?\n/g, eol);
  const start = content.indexOf(AGENTS_START);
  const end = content.indexOf(AGENTS_END);
  if (start >= 0 && end > start) {
    return `${content.slice(0, start)}${formattedSection}${content.slice(end + AGENTS_END.length)}`;
  }
  const glue = content.endsWith(eol) ? eol : `${eol}${eol}`;
  return `${content}${glue}${formattedSection}${eol}`;
}

function upsertAgentsMd(repoRoot, section, governance = '') {
  const file = path.join(repoRoot, 'AGENTS.md');
  const exists = fs.existsSync(file);
  const content = exists ? fs.readFileSync(file, 'utf8') : '# 仓库工作约定\n';
  const next = renderFullAgentsMd(content, section, governance);
  if (exists && content === next) return file;
  fs.writeFileSync(file, next, 'utf8');
  return file;
}

function gitignorePlan(repoRoot, stateDir = 'scripts/.run') {
  const file = path.join(repoRoot, '.gitignore');
  const normalizedState = String(stateDir).replace(/\/+$/, '');
  const entries = ['.teamwork-identity.json', `${normalizedState}/`];
  const exists = fs.existsSync(file);
  const content = exists ? fs.readFileSync(file, 'utf8') : '';
  const lines = content.split(/\r?\n/).map((line) => line.trim());
  const added = entries.filter((item) => !lines.includes(item) && !lines.includes(`/${item}`));
  const prefix = content.length > 0 && !content.endsWith('\n') ? '\n' : '';
  const nextContent = added.length === 0 ? content : `${content}${prefix}${added.join('\n')}\n`;
  let action = 'unchanged';
  if (added.length > 0) action = exists ? 'update' : 'create';
  return { file, entries, added, action, nextContent };
}

function ensureGitignore(repoRoot, stateDir = 'scripts/.run') {
  const planned = gitignorePlan(repoRoot, stateDir);
  if (planned.added.length > 0) fs.writeFileSync(planned.file, planned.nextContent, 'utf8');
  return { file: planned.file, added: planned.added };
}

// ---------------------------------------------------------------------------
// 只读巡检
// ---------------------------------------------------------------------------

function readGitState(repoRoot) {
  const headResult = gitResult(repoRoot, ['rev-parse', '--verify', 'HEAD']);
  const head = headResult.ok && /^[0-9a-fA-F]{7,40}$/.test(headResult.stdout) ? headResult.stdout : null;
  let rootCommits = [];
  if (head) {
    const roots = gitResult(repoRoot, ['rev-list', '--max-parents=0', 'HEAD']);
    if (roots.ok) rootCommits = roots.stdout.split(/\r?\n/).filter(Boolean);
  }
  const branchResult = gitResult(repoRoot, ['symbolic-ref', '--short', '-q', 'HEAD']);
  const branch = branchResult.ok && branchResult.stdout ? branchResult.stdout : null;
  const upstreamResult = gitResult(repoRoot, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  const upstream = upstreamResult.ok && upstreamResult.stdout ? upstreamResult.stdout : null;
  const statusResult = gitResult(repoRoot, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1'], {
    raw: true,
    fault: 'git-status',
  });
  if (!statusResult.ok) {
    const detail = statusResult.error?.message ?? statusResult.stderr ?? `git exit=${statusResult.status}`;
    return {
      root: repoRoot,
      head,
      hasInitialCommit: Boolean(head),
      initialCommit: rootCommits[0] ?? null,
      rootCommits,
      branch,
      detached: Boolean(head) && !branch,
      upstream,
      dirty: {
        worktree: null,
        index: null,
        untracked: null,
        clean: false,
        unknown: true,
        entries: [],
        error: { code: 'INIT_GIT_STATUS_FAILED', detail },
      },
    };
  }
  const entries = statusResult.stdout.split(/\r?\n/).filter((line) => line !== '');
  let worktree = false;
  let index = false;
  let untracked = false;
  for (const line of entries) {
    const x = line[0];
    const y = line[1];
    if (x === '?' && y === '?') {
      untracked = true;
      worktree = true;
      continue;
    }
    if (x !== ' ' && x !== '?') index = true;
    if (y !== ' ' && y !== '?') worktree = true;
  }
  return {
    root: repoRoot,
    head,
    hasInitialCommit: Boolean(head),
    initialCommit: rootCommits[0] ?? null,
    rootCommits,
    branch,
    detached: Boolean(head) && !branch,
    upstream,
    dirty: {
      worktree,
      index,
      untracked,
      clean: entries.length === 0,
      unknown: false,
      entries,
      error: null,
    },
  };
}

function parseWorktreeList(text) {
  return text.split(/\r?\n\r?\n/).filter((block) => block.trim() !== '').map((block) => {
    const entry = {
      path: '', head: null, branch: null, detached: false, prunable: false, locked: false,
    };
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) entry.path = path.resolve(line.slice('worktree '.length));
      else if (line.startsWith('HEAD ')) entry.head = line.slice('HEAD '.length).trim() || null;
      else if (line.startsWith('branch refs/heads/')) entry.branch = line.slice('branch refs/heads/'.length);
      else if (line === 'detached') entry.detached = true;
      else if (line.startsWith('prunable')) entry.prunable = true;
      else if (line.startsWith('locked')) entry.locked = true;
    }
    return entry;
  }).filter((entry) => entry.path !== '');
}

function readWorktreeList(repoRoot) {
  const result = gitResult(repoRoot, ['worktree', 'list', '--porcelain'], { fault: 'worktree-list' });
  if (!result.ok) {
    return {
      ok: false,
      entries: [],
      error: {
        code: 'INIT_WORKTREE_LIST_FAILED',
        detail: result.error?.message ?? result.stderr ?? `git exit=${result.status}`,
      },
    };
  }
  return { ok: true, entries: parseWorktreeList(result.stdout), error: null };
}

function loadConfigInternal(repoRoot) {
  const configPath = path.join(repoRoot, 'teamwork.config.json');
  if (!fs.existsSync(configPath)) {
    return {
      path: configPath, exists: false, status: 'missing', raw: null, config: null, error: null,
    };
  }
  let raw;
  try {
    raw = JSON.parse(stripBom(fs.readFileSync(configPath, 'utf8')));
  } catch (error) {
    return {
      path: configPath,
      exists: true,
      status: 'corrupt',
      raw: null,
      config: null,
      error: {
        code: 'INIT_CONFIG_UNREADABLE',
        message: `现有名册不可解析（${configPath}）：${error.message}——先人工修复该文件（或确认无用后删除）再重跑 init`,
      },
    };
  }
  try {
    const config = validateTeamworkConfig(raw, configPath);
    return {
      path: configPath, exists: true, status: 'ok', raw, config, error: null,
    };
  } catch (error) {
    return {
      path: configPath,
      exists: true,
      status: 'invalid',
      raw: null,
      config: null,
      error: {
        code: 'INIT_CONFIG_INVALID',
        message: `现有名册未通过校验，未修改任何文件：${error.message ?? error}`,
      },
    };
  }
}

function configSafeSummary(config) {
  if (!config) return null;
  return {
    format: isFederated(config) ? 'federated' : 'flat',
    mailboxDir: config.mailboxDir,
    stateDir: config.stateDir,
    roadmap: config.roadmap
      ? {
        enabled: true,
        designDir: config.roadmap.designDir,
        file: config.roadmap.file,
        milestonesDir: config.roadmap.milestonesDir,
      }
      : { enabled: false },
    transport: {
      mode: config.transport.mode ?? null,
      pullCommandConfigured: config.transport.pullCommand !== null && config.transport.pullCommand !== undefined,
      watchPaths: config.transport.watchPaths,
      pullIntervalMs: config.transport.pullIntervalMs,
    },
    governanceProfile: config.governanceProfile ?? 'default',
    extraGovernanceRules: [...(config.extraGovernanceRules ?? [])],
  };
}

function segmentSummary(segment) {
  if (!segment) return null;
  return {
    id: segment.id ?? null,
    host: segment.host ?? null,
    agents: (segment.agents ?? []).map((agent) => ({
      id: agent.id,
      role: agent.role,
      host: agent.host ?? null,
      worktree: agent.worktree ?? null,
      title: agent.title ?? null,
    })),
  };
}

function roadmapInspectInfo(config, repoRoot, scriptRel) {
  if (!config?.roadmap) return { enabled: false };
  const paths = resolveRoadmapPaths(config.roadmap, repoRoot);
  let migration = { ok: true, code: null, detail: null };
  try {
    preflightRoadmapMigration(config.roadmap, repoRoot, scriptRel);
  } catch (error) {
    migration = { ok: false, code: error.code ?? 'INIT_ROADMAP_MIGRATION', detail: error.message };
  }
  return {
    enabled: true,
    designDir: config.roadmap.designDir,
    designRoot: paths.designRoot,
    file: config.roadmap.file,
    filePath: paths.file,
    fileExists: fs.existsSync(paths.file),
    milestonesDir: config.roadmap.milestonesDir,
    milestonesDirPath: paths.milestonesDir,
    milestonesDirExists: fs.existsSync(paths.milestonesDir),
    migration,
  };
}

function transportInspectInfo(config, gitState) {
  if (!config) {
    return {
      mode: null,
      pullCommandConfigured: false,
      watchPaths: null,
      pullIntervalMs: null,
      upstream: gitState.upstream,
      recommendation: gitState.upstream ? 'fetch' : 'keep-disabled',
    };
  }
  const mode = config.transport.mode ?? null;
  const pullCommandConfigured = config.transport.pullCommand !== null && config.transport.pullCommand !== undefined;
  let recommendation = 'keep-disabled';
  if (mode === 'custom') recommendation = 'keep-custom';
  else if (mode === 'fetch') recommendation = 'enabled';
  else if (gitState.upstream) recommendation = 'fetch';
  return {
    mode,
    pullCommandConfigured,
    watchPaths: config.transport.watchPaths,
    pullIntervalMs: config.transport.pullIntervalMs,
    upstream: gitState.upstream,
    recommendation,
  };
}

function rosterSummary(config) {
  if (!config) return { format: null, segments: [] };
  const here = os.hostname();
  const format = isFederated(config) ? 'federated' : 'flat';
  const segments = machinesOf(config).map((machine) => ({
    id: machine.id ?? null,
    host: machine.host ?? null,
    local: isFederated(config)
      ? hostKey(machine.host) === hostKey(here)
      : true,
    agents: (machine.agents ?? []).map((agent) => ({
      id: agent.id,
      role: agent.role,
      host: agent.host ?? null,
      worktree: agent.worktree ?? null,
      title: agent.title ?? null,
    })),
  }));
  return { format, segments };
}

function executorOverview(repoRoot, segment, localHost, worktreeEntries) {
  if (!segment) return [];
  const hereKey = hostKey(localHost);
  return (segment.agents ?? []).filter((agent) => agent.role === 'executor').map((agent) => {
    const remote = Boolean(agent.host && hostKey(agent.host) !== hereKey);
    const directory = agent.worktree ?? null;
    const worktreePath = directory ? path.resolve(repoRoot, '..', directory) : null;
    const found = worktreePath
      ? worktreeEntries.find((entry) => copyPathKey(entry.path) === copyPathKey(worktreePath)) ?? null
      : null;
    const exists = Boolean(worktreePath) && fs.existsSync(worktreePath);
    const conflictsMain = Boolean(worktreePath) && copyPathKey(worktreePath) === copyPathKey(repoRoot);
    const missing = Boolean(found) && !exists;
    let dirty = [];
    let dirtyStatus = 'ok';
    let dirtyError = null;
    if (found && exists && !missing) {
      const status = gitResult(worktreePath, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1'], {
        fault: 'executor-status',
      });
      if (status.ok) {
        dirty = status.stdout.split(/\r?\n/).filter(Boolean);
      } else {
        dirty = null;
        dirtyStatus = 'error';
        dirtyError = {
          code: 'INIT_GIT_STATUS_FAILED',
          detail: status.error?.message ?? status.stderr ?? `git exit=${status.status}`,
        };
      }
    }
    const identity = {
      file: worktreePath ? path.join(worktreePath, '.teamwork-identity.json') : null,
      exists: false,
      agent: null,
      error: null,
    };
    if (identity.file && fs.existsSync(identity.file)) {
      identity.exists = true;
      try {
        const parsed = JSON.parse(stripBom(fs.readFileSync(identity.file, 'utf8')));
        identity.agent = typeof parsed?.agent === 'string' ? parsed.agent : null;
        if (!identity.agent) identity.error = '缺少合法 agent 字段';
      } catch (error) {
        identity.error = error.message ?? String(error);
      }
    }
    return {
      id: agent.id,
      role: 'executor',
      host: agent.host ?? null,
      worktree: directory,
      worktreePath,
      scope: remote ? 'remote' : (directory ? 'local-fixed' : 'local-unassigned'),
      remote,
      registered: Boolean(found),
      exists,
      missing,
      conflictsMain,
      head: found?.head ?? null,
      branch: found?.branch ?? null,
      detached: found?.detached ?? null,
      dirty,
      dirtyStatus,
      dirtyError,
      identity,
    };
  });
}

function sourceFrameworkInfo(repoRoot) {
  let commit = null;
  const top = gitResult(frameworkRoot, ['rev-parse', '--show-toplevel']);
  const head = gitResult(frameworkRoot, ['rev-parse', '--verify', 'HEAD']);
  if (top.ok && head.ok && /^[0-9a-fA-F]{7,40}$/.test(head.stdout)) {
    const topPath = path.resolve(top.stdout);
    if (copyPathKey(topPath) !== copyPathKey(repoRoot)
        || copyPathKey(frameworkRoot) === copyPathKey(repoRoot)) {
      commit = head.stdout;
    }
  }
  return { root: frameworkRoot, version: FRAMEWORK_VERSION, commit };
}

function installedFrameworkLegacyResidues(repoRoot, scriptRel) {
  const root = path.join(repoRoot, scriptRel);
  if (!fs.existsSync(root)) return [];
  const residues = [];
  for (const rel of [
    'scripts/test', 'README.md',
    'assets/architecture.svg', 'assets/hero.svg', 'assets/logo.svg', 'assets/cockpit-runtime.webp',
  ]) {
    if (fs.existsSync(path.join(root, rel))) residues.push(rel);
  }
  return residues;
}

function installedFrameworkInfo(repoRoot) {
  const root = path.join(repoRoot, 'scripts', 'agentTeamWork');
  const exists = fs.existsSync(root);
  let version = null;
  try {
    version = fs.readFileSync(path.join(root, '.agentTeamWork-version'), 'utf8').trim() || null;
  } catch { /* 副本尚未安装或版本文件缺失 */ }
  return {
    root,
    exists,
    version,
    matchesSourceVersion: exists && version === FRAMEWORK_VERSION,
  };
}

function resolveTargetScenario(configInternal, host, machineRequested) {
  const candidate = sanitizeMachineId(host);
  const result = {
    scenario: 'invalid',
    machineId: null,
    machineIdSource: null,
    candidateMachineId: candidate,
    segmentIndex: -1,
    localRegistered: false,
    hostConflict: null,
    hostTakenBy: null,
    blockers: [],
  };
  if (machineRequested !== null && !MACHINE_ID_RE.test(machineRequested)) {
    result.scenario = configInternal.status === 'missing'
      ? 'fresh'
      : (configInternal.status !== 'ok'
        ? 'invalid'
        : (isFederated(configInternal.config) ? 'join' : 'flat'));
    result.machineId = machineRequested;
    result.machineIdSource = 'explicit';
    result.blockers.push({
      code: 'INIT_BAD_MACHINE',
      detail: `--machine ${machineRequested} 不合法（${MACHINE_ID_RE}）`,
    });
    return result;
  }
  if (configInternal.status === 'missing') {
    result.scenario = 'fresh';
    result.machineId = machineRequested ?? candidate;
    result.machineIdSource = machineRequested ? 'explicit' : 'candidate';
    result.localRegistered = false;
    return result;
  }
  if (configInternal.status !== 'ok') {
    result.scenario = 'invalid';
    return result;
  }
  const config = configInternal.config;
  if (!isFederated(config)) {
    result.scenario = 'flat';
    result.machineId = machineRequested ?? null;
    result.machineIdSource = machineRequested ? 'explicit' : 'flat';
    result.localRegistered = true;
    return result;
  }
  const machines = config.machines;
  const hostIndex = machines.findIndex((machine) => hostKey(machine.host) === hostKey(host));
  if (machineRequested !== null) {
    result.machineId = machineRequested;
    result.machineIdSource = 'explicit';
    const index = machines.findIndex((machine) => machine.id === machineRequested);
    if (index >= 0) {
      if (hostKey(machines[index].host) !== hostKey(host)) {
        result.scenario = 'existing';
        result.segmentIndex = index;
        result.localRegistered = false;
        result.hostConflict = { machineId: machineRequested, host: machines[index].host };
        result.blockers.push({
          code: 'INIT_MACHINE_HOST_CONFLICT',
          detail: `机器段 ${machineRequested} 已绑定 host ${machines[index].host}，与本次 host ${host} 不一致——`
            + '机器 id 命中但 host 不同必须显式迁移/改名，--force 也不能跨 host 覆盖',
        });
      } else {
        result.scenario = 'existing';
        result.segmentIndex = index;
        result.localRegistered = true;
      }
      return result;
    }
    if (hostIndex >= 0) {
      result.scenario = 'join';
      result.localRegistered = false;
      result.hostTakenBy = machines[hostIndex].id;
      result.blockers.push({
        code: 'INIT_HOST_TAKEN',
        detail: `host ${host} 已被机器段 ${result.hostTakenBy} 占用——`
          + '每台机器（host）只能登记一个机器段；同 host 的多容器/克隆请为各容器使用不同 host 名，'
          + '--force 不会绕过该约束',
      });
    } else {
      result.scenario = 'join';
      result.localRegistered = false;
    }
    return result;
  }
  // 未显式 --machine：先按 hostKey 匹配既有机器段，避免自定义机器段被误报 INIT_HOST_TAKEN。
  if (hostIndex >= 0) {
    result.scenario = 'existing';
    result.segmentIndex = hostIndex;
    result.machineId = machines[hostIndex].id;
    result.machineIdSource = 'host-match';
    result.localRegistered = true;
    return result;
  }
  result.machineId = candidate;
  result.machineIdSource = 'candidate';
  const candidateIndex = machines.findIndex((machine) => machine.id === candidate);
  if (candidateIndex >= 0) {
    result.scenario = 'join';
    result.localRegistered = false;
    result.hostConflict = { machineId: candidate, host: machines[candidateIndex].host };
    result.blockers.push({
      code: 'INIT_MACHINE_HOST_CONFLICT',
      detail: `机器段 ${candidate} 已绑定 host ${machines[candidateIndex].host}，与本次 host ${host} 不一致——`
        + '机器 id 命中但 host 不同必须显式迁移/改名，--force 也不能跨 host 覆盖',
    });
  } else {
    result.scenario = 'join';
    result.localRegistered = false;
  }
  return result;
}

function inspectRepository(targetDir) {
  const repoRoot = path.resolve(git(targetDir, ['rev-parse', '--show-toplevel']));
  const configInternal = loadConfigInternal(repoRoot);
  const gitState = readGitState(repoRoot);
  const worktreeList = readWorktreeList(repoRoot);
  return {
    targetDir,
    repoRoot,
    configInternal,
    gitState,
    worktreeEntries: worktreeList.entries,
    worktreeList,
  };
}

function buildInspectOutput(base) {
  const {
    repoRoot, targetDir, configInternal, gitState, worktreeEntries, worktreeList,
  } = base;
  const scriptRel = path.join('scripts', 'agentTeamWork');
  const hostname = os.hostname();
  const config = configInternal.status === 'ok' ? configInternal.config : null;
  const target = resolveTargetScenario(configInternal, hostname, null);
  const blockers = [];
  const warnings = [];
  if (configInternal.status === 'corrupt' || configInternal.status === 'invalid') {
    blockers.push({ code: configInternal.error.code, detail: configInternal.error.message });
  }
  if (gitState.dirty.error) {
    blockers.push({ code: gitState.dirty.error.code, detail: gitState.dirty.error.detail });
  }
  if (worktreeList?.error) {
    blockers.push({ code: worktreeList.error.code, detail: worktreeList.error.detail });
  }
  for (const blocker of target.blockers) blockers.push({ ...blocker });
  const roadmap = config
    ? roadmapInspectInfo(config, repoRoot, scriptRel)
    : { enabled: false };
  if (roadmap.enabled && !roadmap.migration.ok) {
    blockers.push({ code: roadmap.migration.code, detail: roadmap.migration.detail });
  }
  if (!gitState.hasInitialCommit) {
    warnings.push({
      code: 'INIT_NO_INITIAL_COMMIT',
      detail: '当前仓库尚无任何提交（HEAD 不存在）——建执行树前必须先有基线提交',
    });
  }
  const installedFramework = installedFrameworkInfo(repoRoot);
  if (config && !installedFramework.exists) {
    warnings.push({
      code: 'INIT_FRAMEWORK_COPY_MISSING',
      detail: `仓内框架副本不存在：${installedFramework.root}（可运行 init 落盘刷新）`,
    });
  }

  let localSegment = null;
  if (config) {
    if (!isFederated(config)) localSegment = machinesOf(config)[0];
    else if (target.segmentIndex >= 0) localSegment = config.machines[target.segmentIndex];
  }
  const localHost = localSegment?.host ?? hostname;
  const executors = config ? executorOverview(repoRoot, localSegment, localHost, worktreeEntries) : [];
  for (const executor of executors) {
    if (executor.dirtyError) {
      blockers.push({
        code: executor.dirtyError.code,
        detail: `执行树 ${executor.id}（${executor.worktreePath}）读取状态失败：${executor.dirtyError.detail}`,
      });
    }
  }
  const publicConfig = {
    path: configInternal.path,
    exists: configInternal.exists,
    status: configInternal.status,
    valid: configInternal.status === 'ok',
    format: config ? (isFederated(config) ? 'federated' : 'flat') : null,
    error: configInternal.error,
    ...(config
      ? {
        mailboxDir: config.mailboxDir,
        stateDir: config.stateDir,
        counts: {
          machines: config.machines ? config.machines.length : 1,
          agents: allAgentsOf(config).length,
          dependencyHooks: config.dependencyHooks.length,
          verifyLinks: config.verifyLinks.length,
        },
        roadmap: roadmap.enabled
          ? { enabled: true, designDir: config.roadmap.designDir, file: config.roadmap.file, milestonesDir: config.roadmap.milestonesDir }
          : { enabled: false },
        transport: transportInspectInfo(config, gitState),
        governanceProfile: config.governanceProfile ?? 'default',
        extraGovernanceRules: [...(config.extraGovernanceRules ?? [])],
      }
      : {
        mailboxDir: null,
        stateDir: null,
        counts: null,
        roadmap: { enabled: false },
        transport: transportInspectInfo(null, gitState),
        governanceProfile: 'default',
        extraGovernanceRules: [],
      }),
  };

  const inspectAgentsPath = path.join(repoRoot, 'AGENTS.md');
  if (entryType(inspectAgentsPath) === 'file') {
    const markerCheck = checkAgentsMarkers(fs.readFileSync(inspectAgentsPath, 'utf8'));
    if (!markerCheck.ok) blockers.push({ code: 'INIT_AGENTS_MARKERS_CORRUPT', detail: markerCheck.detail });
  }
  const govText = governanceSection(config, scriptRel);
  let coreText = '';
  if (config && localSegment) {
    const inspectorCoordinator = localSegment.agents.find((agent) => agent.role === 'coordinator')?.id ?? '';
    if (inspectorCoordinator) {
      coreText = agentsSection({
        coordinator: inspectorCoordinator, host: localSegment.host ?? localHost,
      }, scriptRel, mailboxScopeDir(config, localSegment), localSegment.id ?? null, config.roadmap, computeWakePlan(config));
    }
  }
  const agentsBlockBudget = buildAgentsBlockBudget(coreText, govText, config, Boolean(coreText));
  addAgentsBudgetBlockers(agentsBlockBudget, (code, detail) => {
    if (!blockers.some((item) => item.code === code && item.detail === detail)) {
      blockers.push({ code, detail });
    }
  });

  return {
    framework: FRAMEWORK_NAME,
    version: FRAMEWORK_VERSION,
    mode: 'inspect',
    readOnly: true,
    repo: {
      targetDir,
      root: repoRoot,
      basename: path.basename(repoRoot),
      isGitRepo: true,
    },
    git: gitState,
    host: {
      hostname,
      key: hostKey(hostname),
      candidateMachineId: target.candidateMachineId,
    },
    scenario: target.scenario,
    local: {
      scenario: target.scenario,
      registered: target.localRegistered,
      machineId: target.machineId,
      machineIdSource: target.machineIdSource,
      candidateMachineId: target.candidateMachineId,
      segment: segmentSummary(localSegment),
      hostConflict: target.hostConflict,
      hostTakenBy: target.hostTakenBy,
    },
    config: publicConfig,
    roadmap,
    transport: transportInspectInfo(config, gitState),
    roster: rosterSummary(config),
    executors,
    worktrees: {
      mainRoot: worktreeEntries[0]?.path ?? repoRoot,
      ok: !worktreeList?.error,
      unknown: Boolean(worktreeList?.error),
      error: worktreeList?.error ?? null,
      entries: worktreeEntries.map((entry) => ({
        path: entry.path,
        head: entry.head,
        branch: entry.branch,
        detached: entry.detached,
        prunable: entry.prunable,
      })),
    },
    installedFramework,
    sourceFramework: sourceFrameworkInfo(repoRoot),
    agentsBlockBudget,
    warnings,
    blockers,
  };
}

// ---------------------------------------------------------------------------
// 答案 schema 与共享确定性计划
// ---------------------------------------------------------------------------

const ANSWER_KEYS = new Set([
  'coordinator', 'executors', 'machine', 'host', 'remoteExecutors', 'subagents',
  'roadmap', 'transport', 'governanceProfile', 'extraGovernanceRules',
  'commitAuthorized', 'createWorktrees', 'wake',
]);

function badAnswers(message) {
  fail('INIT_BAD_ANSWERS', message);
}

function requireString(value, field, { allowEmpty = false } = {}) {
  if (typeof value !== 'string' || (!allowEmpty && value.trim() === '')) {
    badAnswers(`${field} 必须是非空字符串`);
  }
  return value.trim();
}

export function normalizeAnswers(raw, source = 'answers', options = {}) {
  if (!isPlainObject(raw)) badAnswers(`${source} 必须是 JSON 对象`);
  for (const key of Object.keys(raw)) {
    if (!ANSWER_KEYS.has(key)) {
      badAnswers(`${source} 含未知字段：${key}（允许：${[...ANSWER_KEYS].join(', ')}）`);
    }
  }
  const explicit = {
    executors: raw.executors !== undefined,
    machine: raw.machine !== undefined && raw.machine !== null,
    host: raw.host !== undefined,
    remoteExecutors: raw.remoteExecutors !== undefined,
    subagents: raw.subagents !== undefined,
    roadmap: raw.roadmap !== undefined,
    transport: raw.transport !== undefined,
    commitAuthorized: raw.commitAuthorized !== undefined,
    createWorktrees: raw.createWorktrees !== undefined,
    governanceProfile: raw.governanceProfile !== undefined,
    extraGovernanceRules: raw.extraGovernanceRules !== undefined,
  };
  const coordinator = requireString(raw.coordinator, 'coordinator');
  let host = os.hostname();
  if (raw.host !== undefined) {
    if (typeof raw.host !== 'string') badAnswers('host 必须是字符串');
    if (hasControlChars(raw.host)) badAnswers('host 不允许控制字符/换行');
    if (raw.host.trim() !== '') host = raw.host.trim();
  }
  const listOfStrings = (value, field) => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.trim() === '')) {
      badAnswers(`${field} 必须是字符串数组`);
    }
    return value.map((item) => item.trim());
  };
  const executors = listOfStrings(raw.executors, 'executors');
  const subagents = listOfStrings(raw.subagents, 'subagents');
  let machine = null;
  if (raw.machine !== undefined && raw.machine !== null) {
    if (typeof raw.machine !== 'string' || raw.machine.trim() === '') {
      badAnswers('machine 必须是非空字符串');
    }
    machine = raw.machine.trim();
  }
  const remoteExecutors = [];
  if (raw.remoteExecutors !== undefined) {
    if (!Array.isArray(raw.remoteExecutors)) badAnswers('remoteExecutors 必须是数组');
    raw.remoteExecutors.forEach((item, index) => {
      if (!isPlainObject(item)) badAnswers(`remoteExecutors[${index}] 必须是对象`);
      for (const key of Object.keys(item)) {
        if (!['id', 'host'].includes(key)) {
          badAnswers(`remoteExecutors[${index}] 含未知字段：${key}（允许：id, host）`);
        }
      }
      const remoteHost = requireString(item.host, `remoteExecutors[${index}].host`);
      if (hasControlChars(remoteHost)) badAnswers(`remoteExecutors[${index}].host 不允许控制字符/换行`);
      remoteExecutors.push({
        id: requireString(item.id, `remoteExecutors[${index}].id`),
        host: remoteHost,
      });
    });
  }
  let roadmap = { mode: 'keep' };
  if (raw.roadmap !== undefined) {
    if (!isPlainObject(raw.roadmap)) badAnswers('roadmap 必须是对象');
    const allowed = new Set(['mode', 'designDir', 'file', 'milestonesDir']);
    for (const key of Object.keys(raw.roadmap)) {
      if (!allowed.has(key)) badAnswers(`roadmap 含未知字段：${key}（允许：mode, designDir, file, milestonesDir）`);
    }
    const r = raw.roadmap;
    const hasPathField = ['designDir', 'file', 'milestonesDir'].some((key) => r[key] !== undefined);
    if (r.mode === undefined) {
      if (!hasPathField) {
        badAnswers('roadmap 必须提供 mode（keep/disable/enable）或 designDir/file/milestonesDir 三字段');
      }
      const designDir = requireString(r.designDir, 'roadmap.designDir');
      const file = requireString(r.file, 'roadmap.file');
      const milestonesDir = requireString(r.milestonesDir, 'roadmap.milestonesDir');
      if (hasControlChars(designDir) || hasControlChars(file) || hasControlChars(milestonesDir)) {
        badAnswers('roadmap 路径字段不允许控制字符/换行');
      }
      roadmap = {
        mode: 'enable',
        designDir,
        file,
        milestonesDir,
      };
    } else {
      if (!['keep', 'disable', 'enable'].includes(r.mode)) {
        badAnswers('roadmap.mode 必须是 keep | disable | enable');
      }
      if (r.mode !== 'enable' && hasPathField) {
        badAnswers(`roadmap.mode=${r.mode} 不接受 designDir/file/milestonesDir 字段`);
      }
      if (r.mode === 'enable') {
        const designDir = requireString(r.designDir, 'roadmap.designDir');
        const file = requireString(r.file, 'roadmap.file');
        const milestonesDir = requireString(r.milestonesDir, 'roadmap.milestonesDir');
        if (hasControlChars(designDir) || hasControlChars(file) || hasControlChars(milestonesDir)) {
          badAnswers('roadmap 路径字段不允许控制字符/换行');
        }
        roadmap = {
          mode: 'enable',
          designDir,
          file,
          milestonesDir,
        };
      } else {
        roadmap = { mode: r.mode };
      }
    }
  }
  let transport = { mode: 'keep' };
  if (raw.transport !== undefined) {
    if (!isPlainObject(raw.transport)) badAnswers('transport 必须是对象');
    for (const key of Object.keys(raw.transport)) {
      if (key !== 'mode') badAnswers(`transport 含未知字段：${key}（允许：mode）`);
    }
    if (!['keep', 'disable', 'fetch'].includes(raw.transport.mode)) {
      badAnswers('transport.mode 必须是 keep | disable | fetch');
    }
    transport = { mode: raw.transport.mode };
  }
  const boolField = (value, field, fallback) => {
    if (value === undefined) return fallback;
    if (typeof value !== 'boolean') badAnswers(`${field} 必须是布尔值`);
    return value;
  };
  const commitAuthorized = boolField(raw.commitAuthorized, 'commitAuthorized', true);
  const createWorktrees = boolField(raw.createWorktrees, 'createWorktrees', false);
  let governanceProfile = null;
  if (raw.governanceProfile !== undefined) {
    if (raw.governanceProfile !== 'default' && raw.governanceProfile !== 'review-strict') {
      badAnswers('governanceProfile 必须是 default | review-strict');
    }
    governanceProfile = raw.governanceProfile;
  }
  let extraGovernanceRules = null;
  if (raw.extraGovernanceRules !== undefined) {
    if (!Array.isArray(raw.extraGovernanceRules)
        || raw.extraGovernanceRules.some((item) => typeof item !== 'string' || item.trim() === '')) {
      badAnswers('extraGovernanceRules 必须是非空字符串数组');
    }
    extraGovernanceRules = raw.extraGovernanceRules.map((item) => item.trim());
  }
  const wake = {};
  if (raw.wake !== undefined) {
    if (!isPlainObject(raw.wake)) badAnswers('wake 必须是对象');
    for (const [key, value] of Object.entries(raw.wake)) {
      if (!AGENT_ID_RE.test(key)) badAnswers(`wake 含非法成员 key：${key}`);
      if (value !== null && !isPlainObject(value)) {
        badAnswers(`wake.${key} 必须是 wake 配置对象或 null`);
      }
      wake[key] = value === null ? null : cloneRaw(value);
    }
  }
  if (machine !== null && !MACHINE_ID_RE.test(machine)) {
    fail('INIT_BAD_MACHINE', `--machine ${machine} 不合法（${MACHINE_ID_RE}）`);
  }
  checkAgentIds(
    [coordinator, ...executors, ...remoteExecutors.map((item) => item.id), ...subagents],
    '花名',
  );
  return {
    coordinator,
    executors,
    machine,
    host,
    remoteExecutors,
    subagents,
    roadmap,
    transport,
    commitAuthorized,
    createWorktrees,
    governanceProfile,
    extraGovernanceRules,
    wake,
    mode: options.mode ?? 'answers',
    explicit,
  };
}

function parseAnswersFile(answersPath) {
  if (!fs.existsSync(answersPath)) {
    badAnswers(`答案文件不存在：${answersPath}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(stripBom(fs.readFileSync(answersPath, 'utf8')));
  } catch (error) {
    badAnswers(`答案文件不可解析（${answersPath}）：${error.message}`);
  }
  return normalizeAnswers(parsed, `答案文件 ${answersPath}`, { mode: 'answers' });
}

function publicAnswers(answers) {
  return {
    mode: answers.mode,
    explicit: { ...answers.explicit },
    coordinator: answers.coordinator,
    executors: answers.executors,
    machine: answers.machine,
    host: answers.host,
    remoteExecutors: answers.remoteExecutors,
    subagents: answers.subagents,
    roadmap: answers.roadmap.mode === 'enable'
      ? {
        mode: 'enable',
        designDir: answers.roadmap.designDir,
        file: answers.roadmap.file,
        milestonesDir: answers.roadmap.milestonesDir,
      }
      : { mode: answers.roadmap.mode },
    transport: { mode: answers.transport.mode },
    commitAuthorized: answers.commitAuthorized,
    createWorktrees: answers.createWorktrees,
    ...(answers.governanceProfile !== null && answers.governanceProfile !== undefined
      ? { governanceProfile: answers.governanceProfile } : {}),
    ...(answers.extraGovernanceRules !== null && answers.extraGovernanceRules !== undefined
      ? { extraGovernanceRules: [...answers.extraGovernanceRules] } : {}),
    ...(Object.keys(answers.wake ?? {}).length > 0 ? { wake: cloneRaw(answers.wake) } : {}),
  };
}

function cloneRaw(value) {
  return value === null || typeof value !== 'object' ? value : JSON.parse(JSON.stringify(value));
}

function applyConfigAnswers(raw, answers) {
  if (answers.roadmap.mode === 'enable') {
    const comment = isPlainObject(raw.roadmap) && typeof raw.roadmap.$comment === 'string'
      ? raw.roadmap.$comment
      : null;
    const roadmap = {
      ...(comment !== null ? { $comment: comment } : {}),
      designDir: answers.roadmap.designDir,
      file: answers.roadmap.file,
      milestonesDir: answers.roadmap.milestonesDir,
    };
    raw.roadmap = roadmap;
  } else if (answers.roadmap.mode === 'disable') {
    delete raw.roadmap;
  }
  if (answers.transport.mode === 'fetch') {
    const current = isPlainObject(raw.transport) ? raw.transport : {};
    raw.transport = { ...current, mode: 'fetch', pullCommand: null };
  } else if (answers.transport.mode === 'disable') {
    const current = isPlainObject(raw.transport) ? raw.transport : {};
    raw.transport = { ...current, mode: null, pullCommand: null };
  }
  if (answers.governanceProfile !== null && answers.governanceProfile !== undefined) {
    raw.governanceProfile = answers.governanceProfile;
  }
  if (answers.extraGovernanceRules !== null && answers.extraGovernanceRules !== undefined) {
    raw.extraGovernanceRules = [...answers.extraGovernanceRules];
  }
}

function mergeLocalSegmentAgents({ existingAgents, answers, repoBasename, localHost, targetHost = null }) {
  const beforeIds = existingAgents.map((agent) => agent.id);
  const byId = new Map(existingAgents.map((agent) => [agent.id, agent]));
  const localKey = hostKey(localHost);
  const targetKey = hostKey(targetHost ?? localHost);
  const isRemote = (agent) => agent.role === 'executor'
    && typeof agent.host === 'string' && hostKey(agent.host) !== localKey;
  const otherDesiredIds = new Set([
    answers.coordinator,
    ...answers.remoteExecutors.map((item) => item.id),
    ...answers.subagents,
  ]);
  // answers 模式省略 executors = 沿用现有本机固定执行者；显式 [] 才表示清空。
  const desiredExecutors = answers.explicit?.executors === false
    ? existingAgents
      .filter((agent) => agent.role === 'executor' && !isRemote(agent) && !otherDesiredIds.has(agent.id))
      .map((agent) => agent.id)
    : answers.executors;
  const desiredIds = new Set([
    ...otherDesiredIds,
    ...desiredExecutors,
  ]);
  const merged = [];
  const used = new Set();
  const take = (id) => { used.add(id); };

  {
    const id = answers.coordinator;
    const old = byId.get(id);
    take(id);
    const entry = old ? { ...old } : {};
    entry.id = id;
    entry.role = 'coordinator';
    if (entry.worktree !== undefined) delete entry.worktree;
    if (entry.host !== undefined && hostKey(entry.host) !== targetKey) delete entry.host;
    if (!old) entry.title = '本机主脑';
    merged.push(entry);
  }
  for (const id of desiredExecutors) {
    const old = byId.get(id);
    take(id);
    const entry = old ? { ...old } : {};
    entry.id = id;
    entry.role = 'executor';
    if (entry.host !== undefined && hostKey(entry.host) !== targetKey) delete entry.host;
    if (typeof entry.worktree !== 'string' || entry.worktree.trim() === '') {
      if (!old || old.role !== 'executor' || isRemote(old)) {
        entry.worktree = `${repoBasename}-${id}`;
      }
    }
    merged.push(entry);
  }
  const remoteAnswerById = new Map(answers.remoteExecutors.map((item) => [item.id, item]));
  for (const old of existingAgents) {
    if (old.role !== 'executor' || !isRemote(old)) continue;
    if (used.has(old.id)) continue;
    if (remoteAnswerById.has(old.id)) {
      const spec = remoteAnswerById.get(old.id);
      take(old.id);
      const entry = { ...old, id: old.id, role: 'executor', host: spec.host };
      if (entry.worktree !== undefined) delete entry.worktree;
      merged.push(entry);
    } else if (!desiredIds.has(old.id)) {
      take(old.id);
      merged.push({ ...old });
    }
  }
  for (const spec of answers.remoteExecutors) {
    if (used.has(spec.id)) continue;
    const old = byId.get(spec.id);
    const entry = old ? { ...old } : {};
    entry.id = spec.id;
    entry.role = 'executor';
    entry.host = spec.host;
    if (entry.worktree !== undefined) delete entry.worktree;
    if (!old) entry.title = '执行者（他机，无固定树）';
    take(spec.id);
    merged.push(entry);
  }
  for (const old of existingAgents) {
    if (old.role !== 'subagent') continue;
    if (used.has(old.id)) continue;
    take(old.id);
    merged.push({ ...old });
  }
  for (const id of answers.subagents) {
    if (used.has(id)) continue;
    const old = byId.get(id);
    const entry = old ? { ...old } : {};
    entry.id = id;
    entry.role = 'subagent';
    if (entry.worktree !== undefined) delete entry.worktree;
    take(id);
    merged.push(entry);
  }
  const afterIds = merged.map((agent) => agent.id);
  return {
    agents: merged,
    addedAgents: afterIds.filter((id) => !beforeIds.includes(id)),
    removedAgents: beforeIds.filter((id) => !afterIds.includes(id)),
    preservedAgents: afterIds.filter((id) => beforeIds.includes(id)),
  };
}

function roadmapActionPlan(config, repoRoot) {
  if (!config?.roadmap) {
    return {
      enabled: false,
      designDir: null,
      designRoot: null,
      file: null,
      filePath: null,
      milestonesDir: null,
      milestonesDirPath: null,
      fileExists: false,
      milestonesDirExists: false,
      fileAction: 'disabled',
      milestonesAction: 'disabled',
      gitkeepAction: 'none',
    };
  }
  const paths = resolveRoadmapPaths(config.roadmap, repoRoot);
  const fileExists = fs.existsSync(paths.file);
  const milestonesDirExists = fs.existsSync(paths.milestonesDir);
  const templatePath = path.join(frameworkRoot, 'templates', 'roadmap-template.md');
  let templateExists = false;
  try { templateExists = fs.existsSync(templatePath) && fs.statSync(templatePath).isFile(); } catch { templateExists = false; }
  const rel = path.relative(repoRoot, paths.milestonesDir);
  const insideRepo = rel === '' || (rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel));
  let fileAction = 'keep';
  if (!fileExists) fileAction = templateExists ? 'create-template' : 'missing-template';
  const milestonesAction = milestonesDirExists ? 'keep' : 'create';
  const gitkeepAction = milestonesDirExists ? 'keep' : (insideRepo ? 'create' : 'none');
  return {
    enabled: true,
    designDir: config.roadmap.designDir,
    designRoot: paths.designRoot,
    file: config.roadmap.file,
    filePath: paths.file,
    milestonesDir: config.roadmap.milestonesDir,
    milestonesDirPath: paths.milestonesDir,
    fileExists,
    milestonesDirExists,
    fileAction,
    milestonesAction,
    gitkeepAction,
  };
}

function repoRelative(repoRoot, absPath) {
  const rel = path.relative(repoRoot, absPath);
  if (!rel || rel.split(path.sep)[0] === '..' || path.isAbsolute(rel)) return null;
  return toPosix(rel);
}

function buildCommitPaths({
  repoRoot, finalConfig, roadmapPlan, scriptRel, scopeRel, existingConfig, headFiles,
}) {
  const addPaths = [
    'teamwork.config.json',
    'AGENTS.md',
    '.gitignore',
    ...['task', 'task/archive', 'report', 'report/archive']
      .map((rel) => `${toPosix(scopeRel)}/${rel}/.gitkeep`),
    'delegations/.gitkeep',
    'delegations/archive/.gitkeep',
    ...collectFrameworkCopyFiles().map((rel) => `${toPosix(scriptRel)}/${rel}`),
    `${toPosix(scriptRel)}/.agentTeamWork-version`,
  ];
  if (roadmapPlan.enabled) {
    const roadmapConfigChanged = JSON.stringify(roadmapFields(existingConfig))
      !== JSON.stringify(roadmapFields(finalConfig));
    const relFile = repoRelative(repoRoot, roadmapPlan.filePath);
    if (relFile) {
      const inHead = Boolean(headFiles?.has(relFile));
      const includeRoadmapFile = roadmapPlan.fileAction === 'create-template'
        || (roadmapConfigChanged && roadmapPlan.fileExists)
        || (roadmapPlan.fileExists && !inHead);
      if (includeRoadmapFile) addPaths.push(relFile);
    }
    const relKeep = repoRelative(repoRoot, path.join(roadmapPlan.milestonesDirPath, '.gitkeep'));
    if (relKeep) {
      const inHead = Boolean(headFiles?.has(relKeep));
      const keepExists = fs.existsSync(path.join(repoRoot, relKeep));
      const includeKeep = roadmapPlan.gitkeepAction === 'create'
        || (keepExists && !inHead);
      if (includeKeep) addPaths.push(relKeep);
    }
  }
  return [...new Set(addPaths.map(toPosix))];
}

function planLocalSummary({
  target, host, scenario, segmentBefore, segmentAfter, registeredBefore, registeredAfter, machineId,
}) {
  return {
    hostname: os.hostname(),
    host,
    hostKey: hostKey(host),
    candidateMachineId: target?.candidateMachineId ?? sanitizeMachineId(host),
    scenario,
    registeredBefore,
    registeredAfter,
    machineId,
    machineIdSource: target?.machineIdSource ?? null,
    segmentBefore,
    segmentAfter,
    hostConflict: target?.hostConflict ?? null,
    hostTakenBy: target?.hostTakenBy ?? null,
  };
}

function buildBlockedPlan(base, answers, force, options) {
  const {
    scenario, local, blockers, warnings = [], configInternal, existingConfig,
    agentsBlockBudget = buildAgentsBlockBudget('', '', null, false),
  } = options;
  const { repoRoot, targetDir, gitState } = base;
  const beforeSegment = local?.segmentBefore ?? null;
  return {
    framework: FRAMEWORK_NAME,
    version: FRAMEWORK_VERSION,
    mode: 'plan',
    readOnly: true,
    repo: {
      root: repoRoot,
      targetDir,
      basename: path.basename(repoRoot),
    },
    scenario,
    force,
    answers: publicAnswers(answers),
    local,
    config: {
      path: configInternal.path,
      exists: configInternal.exists,
      status: configInternal.status,
      action: 'blocked',
      changed: false,
      before: existingConfig ? configSafeSummary(existingConfig) : null,
      after: null,
      removedAgents: [],
      addedAgents: [],
      preservedAgents: [],
    },
    roster: {
      before: beforeSegment,
      after: null,
      changes: {
        action: 'blocked',
        addedAgents: [],
        removedAgents: [],
        preservedAgents: [],
      },
    },
    actions: null,
    worktrees: {
      authorized: answers.createWorktrees,
      commitAuthorized: answers.commitAuthorized,
      base: {
        kind: 'none',
        ref: null,
        sha: null,
        currentHead: gitState.head,
        ready: false,
        reason: 'blocked',
      },
      items: [],
    },
    commitPaths: [],
    commitCommands: [],
    agentsBlockBudget,
    warnings,
    blockers,
    nextActions: [],
  };
}

function preflightRoadmapPathChange(oldRoadmap, newRoadmap, repoRoot) {
  if (!oldRoadmap || !newRoadmap) return;
  const oldPaths = resolveRoadmapPaths(oldRoadmap, repoRoot);
  const newPaths = resolveRoadmapPaths(newRoadmap, repoRoot);
  const fileChanged = copyPathKey(oldPaths.file) !== copyPathKey(newPaths.file);
  const milestonesChanged = copyPathKey(oldPaths.milestonesDir) !== copyPathKey(newPaths.milestonesDir);
  const fileBlocked = fileChanged && fs.existsSync(oldPaths.file);
  const milestonesBlocked = milestonesChanged && dirHasNonGitkeepContent(oldPaths.milestonesDir);
  if (!fileBlocked && !milestonesBlocked) return;
  const reasons = [];
  if (fileBlocked) reasons.push(`旧活路线图仍存在：${oldPaths.file}`);
  if (milestonesBlocked) reasons.push(`旧任务图目录仍有非 .gitkeep 内容：${oldPaths.milestonesDir}`);
  fail('INIT_ROADMAP_MIGRATION',
    `roadmap 路径变更会孤立既有路线图内容（${reasons.join('；')}）：`
    + `旧 file=${oldPaths.file}、旧 milestonesDir=${oldPaths.milestonesDir} → `
    + `新 file=${newPaths.file}、新 milestonesDir=${newPaths.milestonesDir}。`
    + '请保留旧配置（designDir/file/milestonesDir 不变），或先人工迁移旧文件与任务图后再应用——init 不会自动移动文件');
}

function canUseCurrentHeadForWorktrees({
  repoRoot, gitState, changed, agentsMdAction, gitignore, roadmapPlan,
  mailboxCreateDirs, mailboxCreateFiles, delegationsCreateDirs, delegationsCreateFiles,
  commitPaths, scriptRel,
}) {
  if (!gitState.hasInitialCommit || !gitState.head) return { ok: false, reason: 'no-initial-commit' };
  if (gitState.dirty.error) return { ok: false, reason: 'git-status-error' };
  if (changed) return { ok: false, reason: 'config-pending' };
  if (agentsMdAction !== 'unchanged') return { ok: false, reason: 'agents-md-pending' };
  if (gitignore.added.length > 0) return { ok: false, reason: 'gitignore-pending' };
  if (mailboxCreateDirs.length > 0 || mailboxCreateFiles.length > 0
      || delegationsCreateDirs.length > 0 || delegationsCreateFiles.length > 0) {
    return { ok: false, reason: 'skeleton-pending' };
  }
  const headList = gitResult(repoRoot, ['-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', 'HEAD'], { raw: true });
  if (!headList.ok) return { ok: false, reason: 'git-head-unreadable' };
  const headFiles = headList.stdout.split(/\r?\n/).filter(Boolean);
  const headContains = (relPath) => {
    const normalized = toPosix(relPath).replace(/\/+$/, '');
    return headFiles.includes(normalized) || headFiles.some((file) => file.startsWith(`${normalized}/`));
  };
  if (roadmapPlan.enabled) {
    if (roadmapPlan.fileAction !== 'keep'
        || roadmapPlan.milestonesAction !== 'keep'
        || roadmapPlan.gitkeepAction === 'create') {
      return { ok: false, reason: 'roadmap-pending' };
    }
    const relFile = repoRelative(repoRoot, roadmapPlan.filePath);
    const relMilestones = repoRelative(repoRoot, roadmapPlan.milestonesDirPath);
    if (!relFile || !relMilestones) return { ok: false, reason: 'roadmap-outside-repo' };
    if (!headContains(relFile)) return { ok: false, reason: 'roadmap-file-not-in-head' };
    if (!headContains(relMilestones)) return { ok: false, reason: 'roadmap-milestones-not-in-head' };
  }
  const sourceFiles = collectFrameworkCopyFiles();
  const relFramework = toPosix(scriptRel);
  if (sourceFiles.length === 0) return { ok: false, reason: 'framework-copy-list-empty' };
  for (const rel of sourceFiles) {
    const targetAbs = path.join(repoRoot, scriptRel, ...rel.split('/'));
    if (!fs.existsSync(targetAbs)) return { ok: false, reason: `framework-file-missing:${rel}` };
    const sourceAbs = path.join(frameworkRoot, ...rel.split('/'));
    let same = false;
    try {
      same = normalizedText(sourceAbs) === normalizedText(targetAbs);
    } catch {
      same = false;
    }
    if (!same) return { ok: false, reason: `framework-file-differs:${rel}` };
    if (!headContains(`${relFramework}/${rel}`)) return { ok: false, reason: `framework-not-in-head:${rel}` };
  }
  const installedVersionFile = path.join(repoRoot, scriptRel, '.agentTeamWork-version');
  if (!fs.existsSync(installedVersionFile)
      || fs.readFileSync(installedVersionFile, 'utf8').trim() !== FRAMEWORK_VERSION) {
    return { ok: false, reason: 'framework-version-mismatch' };
  }
  if (!headContains(`${relFramework}/.agentTeamWork-version`)) {
    return { ok: false, reason: 'framework-version-not-in-head' };
  }
  for (const rel of commitPaths) {
    if (!headContains(rel)) return { ok: false, reason: `path-not-in-head:${rel}` };
  }
  if (commitPaths.length > 0) {
    const status = gitResult(repoRoot, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '--', ...commitPaths], {
      raw: true,
      fault: 'git-status',
    });
    if (!status.ok) return { ok: false, reason: 'git-status-error' };
    if (status.stdout.split(/\r?\n/).some((line) => line !== '')) {
      return { ok: false, reason: 'planned-paths-pending' };
    }
  }
  return { ok: true, reason: null };
}

function buildWorktreePlan({
  repoRoot, targetSection, target, host, answers, worktreeEntries, gitState, scriptRel, warnings,
  currentHeadProof,
}) {
  const localHost = targetSection.host ?? host;
  const executors = executorOverview(repoRoot, targetSection, localHost, worktreeEntries);
  const localFixed = executors.filter((item) => item.scope === 'local-fixed' && item.worktree);
  const commitAuthorized = answers.commitAuthorized;
  const head = gitState.head;
  let base;
  if (!gitState.hasInitialCommit || !head) {
    base = {
      kind: 'no-initial-commit', ref: null, sha: null, currentHead: null, ready: false, reason: 'no-initial-commit',
    };
  } else if (commitAuthorized) {
    base = {
      kind: 'planned-commit', ref: '<INIT_SHA>', sha: null, currentHead: head, ready: true, reason: null,
    };
  } else if (currentHeadProof.ok) {
    base = {
      kind: 'current-head', ref: head, sha: head, currentHead: head, ready: true, reason: null,
    };
  } else {
    base = {
      kind: 'awaiting-commit', ref: null, sha: null, currentHead: head, ready: false, reason: currentHeadProof.reason ?? 'commit-not-authorized',
    };
  }
  if (!gitState.hasInitialCommit) {
    warnings.push({
      code: 'INIT_NO_INITIAL_COMMIT',
      detail: '当前仓库尚无任何提交（HEAD 不存在）——建执行树前必须先有项目基线提交',
    });
  }
  if (answers.createWorktrees && base.kind === 'awaiting-commit') {
    warnings.push({
      code: 'INIT_WORKTREE_AWAITING_COMMIT',
      detail: '已授权创建执行树但本地提交未授权，且当前 HEAD 未完整包含本次计划产物（awaiting-commit）——不提供建树/身份命令',
    });
  }
  const identityScript = path.join(repoRoot, scriptRel, 'scripts', 'identity.mjs');
  const worktreeSyncScript = path.join(repoRoot, scriptRel, 'scripts', 'worktree-sync.mjs');
  const items = localFixed.map((item) => {
    const identity = item.identity;
    let status;
    let action;
    let reason = null;
    let commands = [];
    if (item.conflictsMain) {
      status = 'blocked'; action = 'blocked'; reason = 'worktree-conflicts-main';
    } else if (item.missing) {
      status = 'blocked'; action = 'blocked'; reason = 'worktree-missing';
    } else if (!item.registered && item.exists) {
      status = 'blocked'; action = 'blocked'; reason = 'path-exists';
    } else if (item.dirtyStatus === 'error') {
      status = 'blocked'; action = 'blocked'; reason = 'dirty-unknown';
    } else if (item.registered && item.exists) {
      if (identity.exists && identity.error) {
        status = 'blocked'; action = 'blocked'; reason = 'identity-invalid';
      } else if (identity.exists && identity.agent !== item.id) {
        status = 'blocked'; action = 'blocked'; reason = 'identity-conflict';
      } else if ((item.dirty ?? []).length > 0) {
        status = 'blocked'; action = 'blocked'; reason = 'dirty-worktree';
      } else if (!base.ready) {
        status = base.kind === 'awaiting-commit' ? 'pending' : 'blocked';
        action = status;
        reason = base.kind === 'awaiting-commit' ? 'awaiting-commit' : 'no-initial-commit';
      } else {
        const needsSync = base.kind !== 'current-head'
          || !item.head
          || item.head.toLowerCase() !== base.sha.toLowerCase();
        if (needsSync) {
          commands.push({
            cwd: repoRoot,
            argv: ['node', worktreeSyncScript, 'sync', item.id, '--to', base.ref],
          });
        }
        if (!identity.exists) {
          commands.push({
            cwd: item.worktreePath,
            argv: ['node', identityScript, 'init', '--agent', item.id],
          });
        }
        status = 'reuse';
        if (needsSync && !identity.exists) action = 'sync-identity-init';
        else if (needsSync) action = 'sync';
        else if (!identity.exists) action = 'identity-init';
        else action = 'none';
      }
    } else if (!base.ready) {
      status = base.kind === 'awaiting-commit' ? 'pending' : 'blocked';
      action = status;
      reason = base.kind === 'awaiting-commit' ? 'awaiting-commit' : 'no-initial-commit';
    } else {
      status = 'create';
      action = 'create';
      commands = [
        {
          cwd: repoRoot,
          argv: ['git', 'worktree', 'add', '--detach', item.worktreePath, base.ref],
        },
        {
          cwd: item.worktreePath,
          argv: ['node', identityScript, 'init', '--agent', item.id],
        },
      ];
    }
    const actionable = status === 'create' || (status === 'reuse' && action !== 'none');
    const scheduled = answers.createWorktrees && base.ready && actionable;
    if (status === 'blocked') {
      warnings.push({
        code: 'INIT_WORKTREE_BLOCKED',
        detail: `执行树 ${item.id}（${item.worktreePath}）计划受阻：${reason}`,
      });
    } else if (status === 'pending') {
      warnings.push({
        code: 'INIT_WORKTREE_PENDING',
        detail: `执行树 ${item.id}（${item.worktreePath}）暂缓：${reason}`,
      });
    }
    return {
      id: item.id,
      directory: item.worktree,
      path: item.worktreePath,
      status,
      action,
      reason,
      scheduled,
      registered: item.registered,
      exists: item.exists,
      missing: item.missing,
      conflictsMain: item.conflictsMain,
      head: item.head,
      branch: item.branch,
      detached: item.detached,
      dirty: item.dirty,
      dirtyStatus: item.dirtyStatus,
      dirtyError: item.dirtyError,
      identity: item.identity,
      commands,
    };
  });
  return {
    authorized: answers.createWorktrees,
    commitAuthorized,
    base,
    items,
  };
}

function entryType(absPath) {
  let stat;
  try {
    stat = fs.lstatSync(absPath);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    return 'other';
  }
  if (stat.isSymbolicLink()) {
    try {
      const target = fs.statSync(absPath);
      if (target.isDirectory()) return 'dir';
      if (target.isFile()) return 'file';
      return 'other';
    } catch {
      return 'other';
    }
  }
  if (stat.isDirectory()) return 'dir';
  if (stat.isFile()) return 'file';
  return 'other';
}

function listAncestors(absPath) {
  const resolved = path.resolve(absPath);
  const root = path.parse(resolved).root;
  const segments = path.relative(root, resolved).split(path.sep).filter(Boolean);
  const ancestors = [];
  let current = root;
  for (const segment of segments.slice(0, -1)) {
    current = path.join(current, segment);
    ancestors.push(current);
  }
  return ancestors;
}

function preflightWriteTargets({
  repoRoot, scriptRel, finalConfig, scopeRel, roadmapPlan, addBlocker,
}) {
  const conflicts = [];
  const checkTarget = (absPath, expected) => {
    for (const ancestor of listAncestors(absPath)) {
      const type = entryType(ancestor);
      if (type !== null && type !== 'dir') {
        conflicts.push(`${ancestor} 应为目录，实际为 ${type}`);
        return;
      }
    }
    const type = entryType(absPath);
    if (type !== null && type !== expected) {
      conflicts.push(`${absPath} 应为 ${expected === 'dir' ? '目录' : '普通文件'}，实际为 ${type}`);
    }
  };
  const ensureDir = (absPath) => checkTarget(absPath, 'dir');
  const ensureFile = (absPath) => checkTarget(absPath, 'file');

  ensureFile(path.join(repoRoot, 'teamwork.config.json'));
  ensureDir(path.join(repoRoot, scriptRel));
  for (const entry of collectFrameworkCopyTree()) {
    const targetPath = path.join(repoRoot, scriptRel, ...entry.rel.split('/'));
    if (entry.type === 'dir') ensureDir(targetPath);
    else ensureFile(targetPath);
  }
  ensureFile(path.join(repoRoot, scriptRel, '.agentTeamWork-version'));
  const scopeRoot = path.join(repoRoot, scopeRel);
  ensureDir(scopeRoot);
  for (const rel of ['task', 'task/archive', 'report', 'report/archive']) {
    ensureDir(path.join(scopeRoot, rel));
  }
  for (const rel of ['task/.gitkeep', 'task/archive/.gitkeep', 'report/.gitkeep', 'report/archive/.gitkeep']) {
    ensureFile(path.join(scopeRoot, rel));
  }
  ensureDir(path.join(repoRoot, 'delegations'));
  ensureDir(path.join(repoRoot, 'delegations', 'archive'));
  ensureFile(path.join(repoRoot, 'delegations', '.gitkeep'));
  ensureFile(path.join(repoRoot, 'delegations', 'archive', '.gitkeep'));
  ensureFile(path.join(repoRoot, 'AGENTS.md'));
  ensureFile(path.join(repoRoot, '.gitignore'));

  if (roadmapPlan?.enabled) {
    ensureDir(roadmapPlan.designRoot);
    ensureFile(roadmapPlan.filePath);
    ensureDir(roadmapPlan.milestonesDirPath);
    if (roadmapPlan.fileAction === 'missing-template') {
      const templatePath = path.join(frameworkRoot, 'templates', 'roadmap-template.md');
      addBlocker('INIT_TEMPLATE_MISSING',
        `roadmap 活路线图缺失且惰性模板不存在或不是普通文件：${templatePath}`);
    }
  }
  for (const conflict of conflicts) {
    addBlocker('INIT_WRITE_TARGET_CONFLICT', `写入目标类型冲突：${conflict}`);
  }
}

function gitignoreAfterAppend(content, entries) {
  const lines = content.split(/\r?\n/).map((line) => line.trim());
  const missing = entries.filter((item) => !lines.includes(item) && !lines.includes(`/${item}`));
  if (missing.length === 0) return content;
  const prefix = content.length > 0 && !content.endsWith('\n') ? '\n' : '';
  return `${content}${prefix}${missing.join('\n')}\n`;
}

function gitignoreLinesOnlyWanted(content, entries) {
  const wanted = new Set(entries);
  return content.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    .every((line) => wanted.has(line) || wanted.has(line.replace(/^\//, '')));
}

function agentsOutsideMarkers(content) {
  const withoutGovernance = removeGovernanceBlock(content);
  const start = withoutGovernance.indexOf(AGENTS_START);
  const end = withoutGovernance.indexOf(AGENTS_END);
  if (start < 0 || end <= start) return null;
  return `${withoutGovernance.slice(0, start)}${withoutGovernance.slice(end + AGENTS_END.length)}`;
}

function checkSharedFilesDirty({
  repoRoot, finalConfig, effectiveHost, targetSection, scopeRel, scriptRel, answers, headFiles, addBlocker,
}) {
  const targets = [
    { kind: 'agents', rel: 'AGENTS.md' },
    { kind: 'gitignore', rel: '.gitignore' },
  ];
  const gitignoreEntries = gitignorePlan(repoRoot, finalConfig.stateDir).entries;
  const finalCoordinator = targetSection.agents.find((agent) => agent.role === 'coordinator')?.id ?? answers.coordinator;
  const sectionText = agentsSection(
    { ...answers, coordinator: finalCoordinator, host: effectiveHost },
    scriptRel,
    scopeRel,
    targetSection.id ?? null,
    finalConfig.roadmap,
    computeWakePlan(finalConfig),
  );
  const governanceSectionText = governanceSection(finalConfig, scriptRel);
  const defaultAgentsBase = '# 仓库工作约定\n';
  const defaultAgentsOutside = agentsOutsideMarkers(
    renderFullAgentsMd(defaultAgentsBase, sectionText, governanceSectionText),
  ) ?? '';
  for (const target of targets) {
    const filePath = path.join(repoRoot, target.rel);
    const status = gitResult(repoRoot, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '--', target.rel], { raw: true });
    if (!status.ok) continue;
    const lines = status.stdout.split(/\r?\n/).filter(Boolean);
    if (!fs.existsSync(filePath)) {
      if (lines.length > 0) {
        addBlocker('INIT_SHARED_FILE_DIRTY',
          `${target.rel} 在本次初始化前已有未提交改动（${lines.join('；')}）——请先提交或恢复后再运行 init，避免被初始化提交裹挟`);
      }
      continue;
    }
    if (entryType(filePath) !== 'file') continue;
    if (lines.length === 0) continue;
    const headContent = headFiles?.has(target.rel) ? gitShowRaw(repoRoot, `HEAD:${target.rel}`) : null;
    const indexContent = gitShowRaw(repoRoot, `:${target.rel}`);
    const allowed = new Set();
    if (headContent !== null) {
      allowed.add(normalizeEol(headContent));
      if (target.kind === 'gitignore') {
        allowed.add(normalizeEol(gitignoreAfterAppend(headContent, gitignoreEntries)));
      }
    } else if (target.kind === 'agents') {
      allowed.add(normalizeEol(renderFullAgentsMd(defaultAgentsBase, sectionText, governanceSectionText)));
    } else {
      allowed.add(normalizeEol(gitignoreAfterAppend('', gitignoreEntries)));
    }
    const normalizeAgentsOutside = (text) => normalizeEol(text).replace(/\n+$/, '');
    const contentAllowed = (text) => {
      if (target.kind === 'agents' && headContent !== null) {
        const headOutside = agentsOutsideMarkers(headContent);
        if (headOutside !== null) {
          const outside = agentsOutsideMarkers(text);
          if (outside === null) return false;
          return normalizeAgentsOutside(outside) === normalizeAgentsOutside(headOutside);
        }
        const headBase = normalizeAgentsOutside(headContent);
        const outside = agentsOutsideMarkers(text);
        if (outside !== null) return normalizeAgentsOutside(outside) === headBase;
        return normalizeAgentsOutside(text) === headBase;
      }
      const normalized = normalizeEol(text);
      if (allowed.has(normalized)) return true;
      if (headContent === null && target.kind === 'agents') {
        const outside = agentsOutsideMarkers(text);
        return outside !== null && normalizeAgentsOutside(outside) === normalizeAgentsOutside(defaultAgentsOutside);
      }
      if (headContent === null && target.kind === 'gitignore') {
        return gitignoreLinesOnlyWanted(text, gitignoreEntries);
      }
      return false;
    };
    const diskContent = fs.readFileSync(filePath, 'utf8');
    if (target.kind === 'agents') {
      const headBad = headContent !== null && !checkAgentsMarkers(headContent).ok;
      const indexBad = indexContent !== null && !checkAgentsMarkers(indexContent).ok;
      if (headBad || indexBad) {
        const where = [headBad ? 'HEAD' : null, indexBad ? '索引' : null].filter(Boolean).join('/');
        addBlocker('INIT_AGENTS_MARKERS_CORRUPT',
          `${where} 中的 AGENTS.md 受管标记损坏，拒绝覆盖暂存区/历史版本；请先人工修复并提交或清理索引后再运行 init`);
        continue;
      }
      if (!checkAgentsMarkers(diskContent).ok) continue; // 磁盘侧已由早段 INIT_AGENTS_MARKERS_CORRUPT 阻断
    }
    const diskOk = contentAllowed(diskContent);
    const indexOk = indexContent === null ? true : contentAllowed(indexContent);
    if (diskOk && indexOk) continue;
    addBlocker('INIT_SHARED_FILE_DIRTY',
      `${target.rel} 在本次初始化前已有未提交/已暂存改动（${lines.join('；')}）——仅允许框架生成的共享文件差异，段外或额外用户改动请先提交或 stash 后再运行 init`);
  }
}

function roadmapFields(config) {
  if (!config?.roadmap) return null;
  return {
    designDir: config.roadmap.designDir,
    file: config.roadmap.file,
    milestonesDir: config.roadmap.milestonesDir,
  };
}

function checkRoadmapFileDirty({
  repoRoot, existingConfig, finalConfig, roadmapPlan, headFiles, addBlocker,
}) {
  if (!roadmapPlan?.enabled) return;
  const relFile = repoRelative(repoRoot, roadmapPlan.filePath);
  if (!relFile) return;
  const tracked = Boolean(headFiles?.has(relFile));
  const configChanged = JSON.stringify(roadmapFields(existingConfig)) !== JSON.stringify(roadmapFields(finalConfig));
  const willInclude = roadmapPlan.fileAction === 'create-template'
    || (configChanged && roadmapPlan.fileExists)
    || (roadmapPlan.fileExists && !tracked);
  if (!willInclude || !tracked) return;
  const status = gitResult(repoRoot, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '--', relFile], { raw: true });
  if (!status.ok) return;
  const lines = status.stdout.split(/\r?\n/).filter(Boolean);
  if (lines.length === 0) return;
  addBlocker('INIT_ROADMAP_FILE_DIRTY',
    `${relFile} 将纳入本次提交但已有未提交/已暂存改动（${lines.join('；')}）——请先提交或 stash 后再运行 init，避免裹挟用户 roadmap 编辑`);
}

function agentsFieldControlViolations({ effectiveHost, finalConfig }) {
  const checks = [
    ['host', effectiveHost],
    ['mailboxDir', finalConfig?.mailboxDir],
    ['roadmap.designDir', finalConfig?.roadmap?.designDir],
    ['roadmap.file', finalConfig?.roadmap?.file],
    ['roadmap.milestonesDir', finalConfig?.roadmap?.milestonesDir],
  ];
  return checks.filter(([, value]) => value !== undefined && hasControlChars(value))
    .map(([field]) => field);
}

function buildPlanInternal(base, answers, options = {}) {
  const { repoRoot, targetDir, configInternal, gitState, worktreeEntries } = base;
  const force = options.force === true;
  const scriptRel = path.join('scripts', 'agentTeamWork');
  const warnings = [];
  const blockers = [];
  const addBlocker = (code, detail) => {
    if (!blockers.some((item) => item.code === code && item.detail === detail)) {
      blockers.push({ code, detail });
    }
  };

  if (configInternal.status === 'corrupt' || configInternal.status === 'invalid') {
    addBlocker(configInternal.error.code, configInternal.error.message);
  }
  if (gitState.dirty.error) {
    addBlocker(gitState.dirty.error.code, gitState.dirty.error.detail);
  }
  if (base.worktreeList?.error) {
    addBlocker(base.worktreeList.error.code, base.worktreeList.error.detail);
  }
  const target = resolveTargetScenario(configInternal, answers.host, answers.machine);
  for (const blocker of target.blockers) addBlocker(blocker.code, blocker.detail);
  const existingConfig = configInternal.status === 'ok' ? configInternal.config : null;
  const existingRaw = configInternal.status === 'ok' ? configInternal.raw : null;
  const existingLocalSegment = existingConfig
    ? (isFederated(existingConfig)
      ? (target.segmentIndex >= 0 ? existingConfig.machines[target.segmentIndex] : null)
      : machinesOf(existingConfig)[0])
    : null;
  const beforeSegment = existingLocalSegment ? segmentSummary(existingLocalSegment) : null;
  const flatCoordinatorHost = existingConfig && !isFederated(existingConfig)
    ? (existingConfig.agents.find((agent) => agent.role === 'coordinator')?.host ?? null)
    : null;
  if (existingConfig && !isFederated(existingConfig) && !force
      && answers.explicit?.host && flatCoordinatorHost
      && hostKey(answers.host) !== hostKey(flatCoordinatorHost)) {
    addBlocker('INIT_MACHINE_HOST_CONFLICT',
      `flat 名册主脑绑定 host ${flatCoordinatorHost}，与显式本次 host ${answers.host} 不一致——`
      + '非 force 不允许变更 flat 本机 host；请使用一致 host，或显式 --force 迁移为联邦名册');
  }

  const diskAgentsPath = path.join(repoRoot, 'AGENTS.md');
  if (entryType(diskAgentsPath) === 'file') {
    const markerCheck = checkAgentsMarkers(fs.readFileSync(diskAgentsPath, 'utf8'));
    if (!markerCheck.ok) addBlocker('INIT_AGENTS_MARKERS_CORRUPT', markerCheck.detail);
  }
  const initialBudgetSegment = existingConfig
    ? (isFederated(existingConfig)
      ? (target.segmentIndex >= 0 ? existingConfig.machines[target.segmentIndex]
        : existingConfig.machines.find((machine) => hostKey(machine.host) === hostKey(answers.host)) ?? null)
      : machinesOf(existingConfig)[0])
    : null;
  const initialBudgetCoordinator = initialBudgetSegment?.agents?.find((agent) => agent.role === 'coordinator')?.id ?? null;
  const initialCoreText = existingConfig && initialBudgetSegment && initialBudgetCoordinator
    ? agentsSection({
      ...answers, coordinator: initialBudgetCoordinator, host: initialBudgetSegment.host ?? answers.host,
    }, scriptRel, mailboxScopeDir(existingConfig, initialBudgetSegment),
    initialBudgetSegment.id ?? null, existingConfig.roadmap, computeWakePlan(existingConfig))
    : '';
  let agentsBlockBudget = buildAgentsBlockBudget(
    initialCoreText,
    governanceSection(existingConfig, scriptRel),
    existingConfig,
    Boolean(initialCoreText),
  );

  if (blockers.length > 0) {
    const local = planLocalSummary({
      target,
      host: answers.host,
      scenario: target.scenario,
      segmentBefore: beforeSegment,
      segmentAfter: null,
      registeredBefore: target.localRegistered,
      registeredAfter: false,
      machineId: target.machineId,
    });
    return {
      public: buildBlockedPlan(base, answers, force, {
        scenario: target.scenario,
        local,
        blockers,
        warnings,
        configInternal,
        existingConfig,
        scriptRel,
        agentsBlockBudget,
      }),
      apply: null,
    };
  }

  const repoBasename = path.basename(repoRoot);
  let finalMachineId = target.machineId;
  let nextRaw = existingRaw ? cloneRaw(existingRaw) : null;
  let prospectiveRaw = null;
  let changed = false;
  let configAction = 'kept';
  let rosterAction = 'kept';
  let removedAgents = [];
  let addedAgents = [];
  let preservedAgents = [];

  if (configInternal.status === 'missing') {
    const machine = buildMachine(answers, repoBasename, finalMachineId);
    nextRaw = buildConfig(machine);
    applyConfigAnswers(nextRaw, answers);
    configAction = 'created';
    rosterAction = 'created';
    changed = true;
    addedAgents = machine.agents.map((agent) => agent.id);
  } else if (existingConfig && !isFederated(existingConfig)) {
    const answersMerge = answers.mode === 'answers';
    if (force || answersMerge) {
      const existingAgentsRaw = Array.isArray(existingRaw.agents) ? existingRaw.agents : existingConfig.agents;
      const coordinatorHost = existingConfig.agents.find((agent) => agent.role === 'coordinator')?.host ?? null;
      const effectiveFlatHost = coordinatorHost ?? answers.host;
      const merge = mergeLocalSegmentAgents({
        existingAgents: existingAgentsRaw,
        answers,
        repoBasename,
        localHost: effectiveFlatHost,
        targetHost: force ? answers.host : effectiveFlatHost,
      });
      nextRaw = cloneRaw(existingRaw);
      if (force) {
        finalMachineId = answers.machine ?? sanitizeMachineId(answers.host);
        delete nextRaw.agents;
        nextRaw.machines = [{ id: finalMachineId, host: answers.host, agents: merge.agents }];
        rosterAction = 'merged';
      } else {
        nextRaw.agents = merge.agents;
        rosterAction = JSON.stringify(merge.agents) === JSON.stringify(existingAgentsRaw) ? 'kept' : 'merged';
      }
      applyConfigAnswers(nextRaw, answers);
      removedAgents = merge.removedAgents;
      addedAgents = merge.addedAgents;
      preservedAgents = merge.preservedAgents;
    } else {
      nextRaw = cloneRaw(existingRaw);
      applyConfigAnswers(nextRaw, answers);
      rosterAction = 'kept';
    }
  } else if (existingConfig) {
    if (target.segmentIndex < 0) {
      const machine = buildMachine(answers, repoBasename, finalMachineId);
      nextRaw = cloneRaw(existingRaw);
      if (!Array.isArray(nextRaw.machines)) nextRaw.machines = [];
      nextRaw.machines.push(machine);
      applyConfigAnswers(nextRaw, answers);
      configAction = 'joined';
      rosterAction = 'joined';
      changed = true;
      addedAgents = machine.agents.map((agent) => agent.id);
    } else if (force || answers.mode === 'answers') {
      const oldSegmentRaw = existingRaw.machines[target.segmentIndex];
      const merge = mergeLocalSegmentAgents({
        existingAgents: oldSegmentRaw.agents,
        answers,
        repoBasename,
        localHost: oldSegmentRaw.host,
        targetHost: force ? answers.host : oldSegmentRaw.host,
      });
      nextRaw = cloneRaw(existingRaw);
      nextRaw.machines[target.segmentIndex] = {
        ...nextRaw.machines[target.segmentIndex],
        host: force ? answers.host : nextRaw.machines[target.segmentIndex].host,
        agents: merge.agents,
      };
      applyConfigAnswers(nextRaw, answers);
      removedAgents = merge.removedAgents;
      addedAgents = merge.addedAgents;
      preservedAgents = merge.preservedAgents;
      rosterAction = JSON.stringify(merge.agents) === JSON.stringify(oldSegmentRaw.agents)
        && (!force || answers.host === oldSegmentRaw.host) ? 'kept' : 'merged';
    } else {
      nextRaw = cloneRaw(existingRaw);
      applyConfigAnswers(nextRaw, answers);
      rosterAction = 'kept';
    }
  }

  const wakeOverrides = answers.wake ?? {};
  const wakeTargetSegment = Array.isArray(nextRaw.agents)
    ? null
    : (Array.isArray(nextRaw.machines)
      ? nextRaw.machines.find((m) => m && m.id === finalMachineId)
      : null);
  const localAgents = wakeTargetSegment
    ? wakeTargetSegment.agents
    : (Array.isArray(nextRaw.agents) ? nextRaw.agents : undefined);
  const localSegmentHost = wakeTargetSegment ? wakeTargetSegment.host : (flatCoordinatorHost ?? answers.host);
  const isLocalWakeTarget = (entry) => Boolean(entry) && (
    entry.role === 'coordinator'
    || (entry.role === 'executor'
      && !(typeof entry.host === 'string' && hostKey(entry.host) !== hostKey(localSegmentHost)))
  );
  const backfillNormalizedWake = (targetRaw, validatedConfig) => {
    const ids = Object.keys(wakeOverrides);
    if (!ids.length || !targetRaw) return;
    const validAgents = Array.isArray(validatedConfig.agents)
      ? validatedConfig.agents
      : (validatedConfig.machines ?? []).find((m) => m && m.id === finalMachineId)?.agents ?? [];
    const rawList = Array.isArray(targetRaw.agents)
      ? targetRaw.agents
      : (targetRaw.machines ?? []).find((m) => m && m.id === finalMachineId)?.agents ?? [];
    for (const id of ids) {
      const rawEntry = rawList.find((e) => e && e.id === id);
      if (!rawEntry) continue;
      if (wakeOverrides[id] === null) {
        delete rawEntry.wake;
      } else {
        const validEntry = validAgents.find((e) => e && e.id === id);
        if (validEntry?.wake) rawEntry.wake = cloneRaw(validEntry.wake);
      }
    }
  };
  if (Object.keys(wakeOverrides).length > 0) {
    if (!Array.isArray(localAgents)) badAnswers('wake 无法定位本机目标名册段');
    const localAgentsBeforeWake = JSON.stringify(localAgents);
    for (const [id, wakeVal] of Object.entries(wakeOverrides)) {
      const entry = localAgents.find((e) => e && e.id === id);
      if (!entry) badAnswers(`wake.${id} 不在本机目标名册段`);
      if (!isLocalWakeTarget(entry)) {
        badAnswers(`wake.${id} 只能配置本机 coordinator 或本机固定 executor`);
      }
      if (wakeVal === null) delete entry.wake;
      else entry.wake = cloneRaw(wakeVal);
    }
    if (JSON.stringify(localAgents) !== localAgentsBeforeWake && rosterAction === 'kept') {
      rosterAction = 'merged';
    }
  }

  let finalConfig = existingConfig;
  if (configInternal.status === 'missing') {
    try {
      finalConfig = validateTeamworkConfig(nextRaw, configInternal.path);
      prospectiveRaw = nextRaw;
      changed = true;
      backfillNormalizedWake(prospectiveRaw, finalConfig);
    } catch (error) {
      addBlocker('INIT_CONFIG_INVALID', `待写入名册未通过校验，未修改任何文件：${error.message ?? error}`);
    }
  } else if (nextRaw !== null && JSON.stringify(nextRaw) !== JSON.stringify(existingRaw)) {
    try {
      finalConfig = validateTeamworkConfig(nextRaw, configInternal.path);
      prospectiveRaw = nextRaw;
      changed = true;
      if (configAction === 'kept') configAction = force ? 'merged' : 'updated';
      backfillNormalizedWake(prospectiveRaw, finalConfig);
    } catch (error) {
      addBlocker('INIT_CONFIG_INVALID', `待写入名册未通过校验，未修改任何文件：${error.message ?? error}`);
    }
  } else {
    finalConfig = existingConfig;
    prospectiveRaw = null;
    changed = false;
    if (configAction !== 'joined') configAction = 'kept';
  }

  let targetSection = null;
  if (finalConfig && !blockers.some((item) => item.code === 'INIT_CONFIG_INVALID')) {
    if (isFederated(finalConfig)) {
      targetSection = finalConfig.machines.find((machine) => machine.id === finalMachineId) ?? null;
      if (!targetSection) {
        targetSection = finalConfig.machines.find((machine) => hostKey(machine.host) === hostKey(answers.host)) ?? null;
      }
      if (!targetSection) {
        addBlocker('INIT_HOST_MISMATCH',
          `名册中找不到机器段 ${finalMachineId}，且本机 ${answers.host} 未在名册登记——请检查 --machine/--host 参数`);
      } else if (hostKey(targetSection.host) !== hostKey(answers.host)) {
        addBlocker('INIT_MACHINE_HOST_CONFLICT',
          `机器段 ${targetSection.id} 已绑定 host ${targetSection.host}，与本次 host ${answers.host} 不一致——`
          + '机器 id 命中但 host 不同必须显式迁移/改名，--force 也不能跨 host 覆盖');
      }
    } else {
      targetSection = machinesOf(finalConfig)[0];
    }
  }
  const effectivePlanHost = finalConfig && targetSection
    ? (!isFederated(finalConfig) ? (flatCoordinatorHost ?? answers.host) : (targetSection.host ?? answers.host))
    : answers.host;
  let scopeRel = null;
  let roadmapPlan = null;
  let headFiles = null;
  if (finalConfig && targetSection) {
    scopeRel = mailboxScopeDir(finalConfig, targetSection);
    const budgetCoordinator = targetSection.agents.find((agent) => agent.role === 'coordinator')?.id ?? answers.coordinator;
    const budgetCore = agentsSection(
      { ...answers, coordinator: budgetCoordinator, host: effectivePlanHost },
      scriptRel,
      scopeRel,
      targetSection.id ?? null,
      finalConfig.roadmap,
      computeWakePlan(finalConfig),
    );
    const budgetGov = governanceSection(finalConfig, scriptRel);
    agentsBlockBudget = buildAgentsBlockBudget(budgetCore, budgetGov, finalConfig, true);
    addAgentsBudgetBlockers(agentsBlockBudget, addBlocker);
    roadmapPlan = roadmapActionPlan(finalConfig, repoRoot);
    headFiles = gitHeadFileSet(repoRoot);
    const controlViolations = agentsFieldControlViolations({ effectiveHost: effectivePlanHost, finalConfig });
    if (controlViolations.length > 0) {
      addBlocker('INIT_CONFIG_INVALID',
        `进入 AGENTS.md 的字段不允许控制字符/换行：${controlViolations.join(', ')}`);
    }
    checkSharedFilesDirty({
      repoRoot,
      finalConfig,
      effectiveHost: effectivePlanHost,
      targetSection,
      scopeRel,
      scriptRel,
      answers,
      headFiles,
      addBlocker,
    });
    checkRoadmapFileDirty({
      repoRoot, existingConfig, finalConfig, roadmapPlan, headFiles, addBlocker,
    });
    preflightWriteTargets({
      repoRoot, scriptRel, finalConfig, scopeRel, roadmapPlan, addBlocker,
    });
    try {
      preflightRoadmapPathChange(existingConfig?.roadmap ?? null, finalConfig.roadmap, repoRoot);
    } catch (error) {
      addBlocker(error.code ?? 'INIT_ROADMAP_MIGRATION', error.message);
    }
    try {
      preflightRoadmapMigration(finalConfig.roadmap, repoRoot, scriptRel);
    } catch (error) {
      addBlocker(error.code ?? 'INIT_ROADMAP_MIGRATION', error.message);
    }
  }
  try {
    preflightCopyTarget(path.join(repoRoot, scriptRel), repoRoot);
  } catch (error) {
    addBlocker(error.code ?? 'INIT_COPY_CONTAINMENT', error.message);
  }
  if (!gitState.hasInitialCommit) {
    addBlocker('INIT_NO_INITIAL_COMMIT',
      '当前仓库尚无任何初始提交（HEAD 不存在）——执行者工作树必须从包含项目代码的基线提交切出，'
      + '请先完成一次包含项目代码的初始 commit 后再运行 init');
  }

  if (blockers.length > 0 || !finalConfig || !targetSection) {
    if (blockers.length === 0) {
      addBlocker('INIT_HOST_MISMATCH', `名册中找不到机器段 ${finalMachineId}，且本机 ${answers.host} 未在名册登记`);
    }
    const local = planLocalSummary({
      target,
      host: answers.host,
      scenario: target.scenario,
      segmentBefore: beforeSegment,
      segmentAfter: null,
      registeredBefore: target.localRegistered,
      registeredAfter: false,
      machineId: finalMachineId,
    });
    return {
      public: buildBlockedPlan(base, answers, force, {
        scenario: target.scenario,
        local,
        blockers,
        warnings,
        configInternal,
        existingConfig,
        scriptRel,
        agentsBlockBudget,
      }),
      apply: null,
    };
  }

  const scopePosix = toPosix(scopeRel);
  const frameworkTarget = path.join(repoRoot, scriptRel);
  const frameworkMode = isInRepositoryFrameworkSelfCopy(frameworkRoot, frameworkTarget, repoRoot)
    || copyPathKey(frameworkTarget) === copyPathKey(frameworkRoot) ? 'skip-self' : 'copy';
  const mailboxRoot = path.join(repoRoot, scopeRel);
  const mailboxDirs = ['task', 'task/archive', 'report', 'report/archive']
    .map((rel) => `${scopePosix}/${rel}`);
  const mailboxFiles = ['task/.gitkeep', 'task/archive/.gitkeep', 'report/.gitkeep', 'report/archive/.gitkeep']
    .map((rel) => `${scopePosix}/${rel}`);
  const createDirs = mailboxDirs.filter((rel) => !fs.existsSync(path.join(repoRoot, rel)));
  const createFiles = mailboxFiles.filter((rel) => !fs.existsSync(path.join(repoRoot, rel)));
  const delegationDirs = ['delegations', 'delegations/archive'];
  const delegationFiles = ['delegations/.gitkeep', 'delegations/archive/.gitkeep'];
  const delegationsCreateDirs = delegationDirs.filter((rel) => !fs.existsSync(path.join(repoRoot, rel)));
  const delegationsCreateFiles = delegationFiles.filter((rel) => !fs.existsSync(path.join(repoRoot, rel)));

  const finalCoordinator = targetSection.agents.find((agent) => agent.role === 'coordinator').id;
  const displayAnswers = {
    ...answers,
    coordinator: finalCoordinator,
    host: effectivePlanHost,
  };
  const agentsSectionText = agentsSection(
    displayAnswers,
    scriptRel,
    scopeRel,
    targetSection.id ?? null,
    finalConfig.roadmap,
    computeWakePlan(finalConfig),
  );
  const governanceSectionText = governanceSection(finalConfig, scriptRel);
  const agentsPath = path.join(repoRoot, 'AGENTS.md');
  const existingAgents = fs.existsSync(agentsPath) ? fs.readFileSync(agentsPath, 'utf8') : null;
  const renderedAgents = renderFullAgentsMd(existingAgents ?? '# 仓库工作约定\n', agentsSectionText, governanceSectionText);
  const agentsMdAction = existingAgents === null
    ? 'create'
    : (existingAgents === renderedAgents ? 'unchanged' : 'update');
  const gitignore = gitignorePlan(repoRoot, finalConfig.stateDir);
  const commitPaths = buildCommitPaths({
    repoRoot, finalConfig, roadmapPlan, scriptRel, scopeRel, existingConfig, headFiles,
  });
  const commitMessage = 'chore: 接入 agentTeamWork 协作框架';
  const commitCommands = answers.commitAuthorized
    ? [
      { cwd: repoRoot, argv: ['git', 'add', '--', ...commitPaths] },
      { cwd: repoRoot, argv: ['git', 'commit', '-m', commitMessage, '--', ...commitPaths] },
    ]
    : [];
  const currentHeadProof = canUseCurrentHeadForWorktrees({
    repoRoot,
    gitState,
    changed,
    agentsMdAction,
    gitignore,
    roadmapPlan,
    mailboxCreateDirs: createDirs,
    mailboxCreateFiles: createFiles,
    delegationsCreateDirs,
    delegationsCreateFiles,
    commitPaths,
    scriptRel,
  });
  const worktrees = buildWorktreePlan({
    repoRoot,
    targetSection,
    target,
    host: effectivePlanHost,
    answers,
    worktreeEntries,
    gitState,
    scriptRel,
    warnings,
    currentHeadProof,
  });

  const transportBefore = existingConfig ? configSafeSummary(existingConfig).transport : null;
  const transportAfter = configSafeSummary(finalConfig).transport;
  const transportAction = answers.transport.mode === 'fetch'
    ? 'enable-fetch'
    : (answers.transport.mode === 'disable' ? 'disable' : 'keep');
  if (answers.transport.mode === 'fetch' && !gitState.upstream) {
    warnings.push({
      code: 'INIT_TRANSPORT_NO_UPSTREAM',
      detail: '已选择 transport.mode=fetch 但当前分支没有 upstream——每次收信轮询会失败并降级为警告',
    });
  }
  const legacyResidues = installedFrameworkLegacyResidues(repoRoot, scriptRel);
  if (legacyResidues.length > 0) {
    warnings.push({
      code: 'INIT_LEGACY_COPY_RESIDUE',
      detail: `仓内框架副本存在旧版复制残留（不自动删除，作为 upgrade 阶段处理；请人工核对后清理）：${legacyResidues.join(', ')}`,
    });
  }
  const scriptsRel = `${toPosix(scriptRel)}/scripts`;
  const nextActions = [];
  if (answers.commitAuthorized) {
    nextActions.push(`提交落地（路径限定）：按 commitCommands 执行精确路径限定提交（共 ${commitPaths.length} 条路径，清单见 commitPaths；勿裹挟其他暂存文件）`);
  } else {
    nextActions.push('本地提交未授权：保持现有 Git 历史与暂存区不变（精确路径见 commitPaths）');
  }
  if (answers.createWorktrees) {
    if (worktrees.base.ready) {
      for (const item of worktrees.items.filter((entry) => entry.scheduled)) {
        if (item.status === 'create') {
          nextActions.push(`建执行树 ${item.id}：按 worktrees.items 中该执行者的 commands 执行（含 git worktree add 与 identity init，精确 argv 见 commands）`);
        } else if (item.action === 'sync-identity-init') {
          nextActions.push(`同步并入场执行树 ${item.id}：先按 worktrees.items commands 执行 worktree-sync sync，再执行 identity init（精确 argv 见 commands）`);
        } else if (item.action === 'sync') {
          nextActions.push(`同步执行树 ${item.id}：按 worktrees.items commands 执行 worktree-sync sync（精确 argv 见 commands）`);
        } else if (item.action === 'identity-init') {
          nextActions.push(`执行树入场 ${item.id}：按 worktrees.items commands 执行 identity init（精确 argv 见 commands）`);
        }
      }
    } else if (worktrees.base.kind === 'awaiting-commit') {
      nextActions.push('执行树创建暂缓（awaiting-commit）：本地提交未授权且当前 HEAD 未完整包含本次计划产物——不提供建树/身份命令');
    } else if (worktrees.base.kind === 'no-initial-commit') {
      nextActions.push('执行树创建暂缓（no-initial-commit）：仓库尚无初始提交——待有项目基线提交后再按 worktrees 计划执行');
    }
  }
  const wakePlan = computeWakePlan(finalConfig);
  if (wakePlan.hasPush || wakePlan.hasManual) {
    const wakeNotes = [];
    if (wakePlan.hasPush) wakeNotes.push('push（codex-queue / command-argv 等驱动）成员 ensure 后无需挂 wait，走队列推送唤醒：收到推送先跑 pending（或 pending --brief）取完整 id/任务书 → 读任务书全文 → 保存计划 → ack → 施工 → 原子报告 → 结束回合');
    if (wakePlan.hasManual) wakeNotes.push('manual-pending 成员 ensure 后不挂 wait，手动 pending → 保存计划 → ack 轮询');
    wakeNotes.push('session-wait 成员仍需在会话里挂受跟踪的 wait 才算布防完成');
    const mainCoordinatorKind = resolveWakeKind(finalConfig, 'report', finalCoordinator);
    if (WAKE_KIND_META[mainCoordinatorKind]?.category === 'push') {
      wakeNotes.push('主脑自身为 push：不挂 wait，收到报告推送在主树 pending --mode report（不带 --agent）→ 存计划 → ack → 复审合入；失败补推主树 wake --mode report');
    }
    nextActions.push(`主脑布防：node ${scriptsRel}/mailbox-watch.mjs ensure（幂等；事件退出自动继任）——${wakeNotes.join('；')}`);
  } else {
    nextActions.push(`主脑布防：node ${scriptsRel}/mailbox-watch.mjs ensure（幂等；事件退出自动继任）——ensure 只拉起常驻 worker，还需在会话里挂受跟踪的 wait 才算布防完成`);
  }
  if (!answers.createWorktrees || worktrees.base.ready) {
    nextActions.push(`各机入场：在每个执行树根运行 node ${scriptsRel}/identity.mjs init --agent <花名>`);
  }
  nextActions.push(`他机加入：在另一台机器的本仓克隆上运行 init --coordinator <他机主脑花名>（自动登记新机器段），提交推送名册`);
  nextActions.push(`端到端自检：node ${scriptsRel}/doctor.mjs（只读体检：配置/运行文件/链/工作树/路线图/监控布防；--json 机读）；日常紧凑巡检：node ${scriptsRel}/chain-status.mjs --active --compact-warnings 或 node ${scriptsRel}/doctor.mjs --compact（--json 默认全量输出不变，默认文本已为紧凑视图）`);

  const afterSegment = segmentSummary(targetSection);
  const publicPlan = {
    framework: FRAMEWORK_NAME,
    version: FRAMEWORK_VERSION,
    mode: 'plan',
    readOnly: true,
    repo: {
      root: repoRoot,
      targetDir,
      basename: repoBasename,
    },
    scenario: target.scenario,
    force,
    answers: publicAnswers(answers),
    local: planLocalSummary({
      target,
      host: effectivePlanHost,
      scenario: target.scenario,
      segmentBefore: beforeSegment,
      segmentAfter: afterSegment,
      registeredBefore: target.localRegistered,
      registeredAfter: true,
      machineId: targetSection.id ?? null,
    }),
    config: {
      path: configInternal.path,
      exists: configInternal.exists,
      status: configInternal.status,
      action: configAction,
      changed,
      before: existingConfig ? configSafeSummary(existingConfig) : null,
      after: configSafeSummary(finalConfig),
      removedAgents,
      addedAgents,
      preservedAgents,
    },
    roster: {
      before: beforeSegment,
      after: afterSegment,
      changes: {
        action: rosterAction,
        addedAgents,
        removedAgents,
        preservedAgents,
      },
    },
    actions: {
      framework: {
        target: frameworkTarget,
        mode: frameworkMode,
        entries: frameworkMode === 'copy' ? plannedCopyEntries() : [],
        versionFile: FRAMEWORK_VERSION,
        legacyResidue: legacyResidues,
      },
      mailbox: {
        dir: mailboxRoot,
        relative: scopePosix,
        createDirs,
        createFiles,
      },
      delegations: {
        dir: path.join(repoRoot, 'delegations'),
        relative: 'delegations',
        createDirs: delegationsCreateDirs,
        createFiles: delegationsCreateFiles,
      },
      agentsMd: {
        path: agentsPath,
        action: agentsMdAction,
        markerPresent: existingAgents !== null && existingAgents.includes(AGENTS_START),
      },
      gitignore: {
        path: gitignore.file,
        action: gitignore.action,
        entries: gitignore.entries,
        added: gitignore.added,
      },
      roadmap: roadmapPlan,
      transport: {
        action: transportAction,
        before: transportBefore,
        after: transportAfter,
        changed: JSON.stringify(transportBefore) !== JSON.stringify(transportAfter),
      },
    },
    worktrees,
    commitPaths,
    commitCommands,
    agentsBlockBudget,
    warnings,
    blockers,
    nextActions,
  };

  return {
    public: publicPlan,
    apply: {
      repoRoot,
      configPath: configInternal.path,
      prospectiveRaw,
      finalConfig,
      targetSection,
      scopeRel,
      configAction,
      removedAgents,
      roadmapPlan,
      agentsSectionText,
      governanceSectionText,
    },
  };
}

// ---------------------------------------------------------------------------
// 执行（与计划同一份内部结果）
// ---------------------------------------------------------------------------

function applyPlan(planInternal) {
  const { public: plan, apply } = planInternal;
  const {
    repoRoot, configPath, prospectiveRaw, finalConfig, targetSection,
    scopeRel, configAction, removedAgents, agentsSectionText, governanceSectionText,
  } = apply;
  const scriptRel = path.join('scripts', 'agentTeamWork');

  if (prospectiveRaw) {
    fs.writeFileSync(configPath, `${JSON.stringify(prospectiveRaw, null, 2)}\n`, 'utf8');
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

  // 3c. 路线治理骨架：设计目录默认在项目仓根内 design/（roadmap.designDir，默认 design），随 Git 同步；
  //     兼容显式配置的仓外 designDir。roadmap 启用且活路线图缺失时拷入惰性模板（示例缩进书写，
  //     解析为零事项）并建任务图目录；绝不覆盖既有文件（重跑幂等）。仓外目录不写 .gitkeep。
  let roadmapScaffold = null;
  if (finalConfig.roadmap) {
    const roadmapPaths = resolveRoadmapPaths(finalConfig.roadmap, repoRoot);
    const milestonesCreated = !fs.existsSync(roadmapPaths.milestonesDir);
    fs.mkdirSync(roadmapPaths.milestonesDir, { recursive: true });
    const relMilestones = path.relative(repoRoot, roadmapPaths.milestonesDir);
    const insideRepo = relMilestones === ''
      || (relMilestones.split(path.sep)[0] !== '..' && !path.isAbsolute(relMilestones));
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
      designDir: finalConfig.roadmap.designDir,
      designRoot: roadmapPaths.designRoot,
      file: finalConfig.roadmap.file,
      milestonesDir: finalConfig.roadmap.milestonesDir,
      fileCreated,
      milestonesCreated,
    };
  }

  // 4. 框架入仓 + AGENTS.md 段落（从**最终名册**回读生成，不用 CLI 参数，P2-2）+ .gitignore
  const copied = copyFramework(path.join(repoRoot, scriptRel), repoRoot);
  const agentsFile = upsertAgentsMd(repoRoot, agentsSectionText, governanceSectionText);
  const gitignore = ensureGitignore(repoRoot, finalConfig.stateDir);

  // 5. 自检：配置可加载、链状态可查（只查目标机器域——他机域未同步不影响本机初始化，P1-3）
  const chainArgs = [path.join(repoRoot, scriptRel, 'scripts', 'chain-status.mjs')];
  if (targetSection?.id) chainArgs.push('--machine', targetSection.id);
  const chain = spawnSync(process.execPath, chainArgs, {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
    env: cleanSubprocessEnv({ GIT_OPTIONAL_LOCKS: '0' }),
  });
  const selfCheck = {
    configLoaded: (targetSection?.agents.length ?? 0) > 0,
    chainStatusExit: chain.status,
    machine: targetSection?.id ?? null,
    coordinator: targetSection?.agents.find((agent) => agent.role === 'coordinator')?.id ?? null,
  };

  return {
    framework: FRAMEWORK_NAME,
    version: FRAMEWORK_VERSION,
    repo: repoRoot,
    scenario: plan.scenario,
    config: {
      path: configPath,
      action: configAction,
      changed: plan.config.changed,
      removedAgents,
    },
    mailbox: path.join(repoRoot, scopeRel),
    scriptsCopied: { dir: path.join(repoRoot, scriptRel), files: copied },
    agentsMd: agentsFile,
    gitignore,
    roadmapScaffold,
    selfCheck,
    commitPaths: plan.commitPaths,
    commitCommands: plan.commitCommands,
    worktrees: plan.worktrees,
    warnings: plan.warnings,
    nextSteps: plan.nextActions,
  };
}

const KNOWN_FLAGS = new Set([
  '--yes', '--coordinator', '--host', '--executor', '--remote-executor', '--remote-host',
  '--subagent', '--dir', '--machine', '--force', '--inspect', '--plan', '--answers',
]);
const LEGACY_MEMBER_FLAGS = [
  '--coordinator', '--host', '--executor', '--remote-executor', '--remote-host', '--subagent', '--machine',
];
const BOOLEAN_FLAGS = ['--yes', '--inspect', '--plan', '--force'];

/** 未知参数 fail-closed（R8 P1：拼错参数不得静默生成名册）。 */
function assertKnownFlags(args) {
  for (const item of args) {
    if (!item.startsWith('--')) continue;
    const name = item.includes('=') ? item.slice(0, item.indexOf('=')) : item;
    if (!KNOWN_FLAGS.has(name)) {
      fail('INIT_BAD_ARGS', `未知参数：${item}（可用：${[...KNOWN_FLAGS].join(' ')}）`);
    }
  }
  for (const item of args) {
    if (!item.startsWith('--')) continue;
    for (const flag of BOOLEAN_FLAGS) {
      if (item.startsWith(`${flag}=`)) {
        fail('INIT_BAD_ARGS', `${flag} 是布尔开关，不接受取值：${item}`);
      }
    }
  }
}

function hasLegacyMemberFlags(args) {
  return args.some((item) => {
    if (!item.startsWith('--')) return false;
    const name = item.includes('=') ? item.slice(0, item.indexOf('=')) : item;
    return LEGACY_MEMBER_FLAGS.includes(name);
  });
}

async function main() {
  const args = process.argv.slice(2);
  assertKnownFlags(args);
  const inspectMode = args.includes('--inspect');
  const planMode = args.includes('--plan');
  const yesFlag = args.includes('--yes');
  if (inspectMode) {
    for (const item of args) {
      if (!item.startsWith('--')) continue;
      const name = item.includes('=') ? item.slice(0, item.indexOf('=')) : item;
      if (name !== '--inspect' && name !== '--dir') {
        fail('INIT_BAD_ARGS', `--inspect 不能与 ${item} 混用（只允许 --inspect --dir <repo>）`);
      }
    }
  }
  if (planMode && yesFlag) {
    fail('INIT_BAD_ARGS', '--plan 与 --yes 互斥（计划只读；确认执行请去掉 --plan）');
  }
  const targetDir = path.resolve(arg(args, 'dir') ?? process.cwd());

  if (inspectMode) {
    const base = inspectRepository(targetDir);
    console.log(JSON.stringify(buildInspectOutput(base), null, 2));
    return 0;
  }

  const answersFlagPresent = args.includes('--answers') || args.some((item) => item.startsWith('--answers='));
  const answersPath = arg(args, 'answers');
  if (answersFlagPresent && (answersPath === null || answersPath === '')) {
    fail('INIT_BAD_ARGS', '--answers 需要 <file> 路径');
  }
  const force = args.includes('--force');
  let answers;

  if (answersFlagPresent) {
    if (!planMode && !yesFlag) {
      fail('INIT_BAD_ARGS', '--answers 需要与 --plan 或 --yes 同用');
    }
    if (hasLegacyMemberFlags(args)) {
      fail('INIT_BAD_ARGS', `--answers 不能与 ${LEGACY_MEMBER_FLAGS.join('/')} 混用`);
    }
    answers = parseAnswersFile(path.resolve(answersPath));
  } else {
    const parts = {
      coordinator: arg(args, 'coordinator'),
      hostRaw: arg(args, 'host'),
      executors: splitList(arg(args, 'executor')),
      remote: splitList(arg(args, 'remote-executor')),
      remoteHost: arg(args, 'remote-host'),
      subagents: splitList(arg(args, 'subagent')),
      machine: arg(args, 'machine'),
    };
    if (parts.machine !== null && !MACHINE_ID_RE.test(parts.machine)) {
      fail('INIT_BAD_MACHINE', `--machine ${parts.machine} 不合法（${MACHINE_ID_RE}）`);
    }
    if (!parts.coordinator) {
      if (planMode || yesFlag || !process.stdin.isTTY) {
        fail('INIT_BAD_ARGS', '缺少 --coordinator <花名>（非交互模式必须显式给出主脑花名）');
      }
      const prompted = await promptAnswers({
        coordinator: parts.coordinator ?? '',
        host: parts.hostRaw ?? os.hostname(),
        executors: parts.executors.join(','),
        remote: parts.remote.join(','),
        remoteHost: parts.remoteHost ?? '',
        subagents: parts.subagents.join(','),
      });
      parts.coordinator = prompted.coordinator;
      parts.hostRaw = prompted.host;
      parts.executors = prompted.executors;
      parts.remote = prompted.remote;
      parts.remoteHost = prompted.remoteHost;
      parts.subagents = prompted.subagents;
      if (!parts.coordinator) fail('INIT_BAD_ARGS', '主脑花名不能为空');
    }
    if (parts.remote.length > 0 && (!parts.remoteHost || parts.remoteHost.trim() === '')) {
      fail('INIT_BAD_ARGS', '--remote-executor 必须同时提供 --remote-host <机器名>，不得生成不可归属的执行者');
    }
    const hostExplicit = parts.hostRaw !== null && parts.hostRaw.trim() !== '';
    const host = hostExplicit ? parts.hostRaw.trim() : os.hostname();
    answers = normalizeAnswers({
      coordinator: parts.coordinator,
      ...(hostExplicit ? { host } : {}),
      executors: parts.executors,
      remoteExecutors: parts.remote.map((id) => ({ id, host: (parts.remoteHost ?? '').trim() })),
      subagents: parts.subagents,
      machine: parts.machine,
      roadmap: { mode: 'keep' },
      transport: { mode: 'keep' },
      commitAuthorized: true,
      createWorktrees: false,
    }, 'CLI 参数', { mode: 'legacy' });
  }

  if (planMode) {
    const base = inspectRepository(targetDir);
    const planInternal = buildPlanInternal(base, answers, { force });
    console.log(JSON.stringify(planInternal.public, null, 2));
    return planInternal.public.blockers.length > 0 ? 1 : 0;
  }

  // 正式执行：重新 inspect + 预检（不盲信任何旧计划），再按同一计划器落盘。
  const base = inspectRepository(targetDir);
  const planInternal = buildPlanInternal(base, answers, { force });
  if (planInternal.public.blockers.length > 0) {
    const blocker = planInternal.public.blockers[0];
    fail(blocker.code, blocker.detail);
  }
  const output = applyPlan(planInternal);
  console.log(JSON.stringify(output, null, 2));
  return output.selfCheck.configLoaded && output.selfCheck.chainStatusExit === 0 ? 0 : 1;
}

if (isMainModule(import.meta.url)) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      console.error(`init_error=${error.code ?? 'INIT_FAILED'}`);
      console.error(String(error.message ?? error));
      process.exitCode = 1;
    },
  );
}
