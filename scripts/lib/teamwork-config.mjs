// teamwork-config.mjs · agentTeamWork 配置加载（唯一事实源）
//
// 所有协作脚本（mailbox-watch / worktree-sync / chain-status / identity / init）
// 共享同一份配置，禁止在脚本里硬编码第二份 Agent 词表或目录名。
//
// 配置解析顺序（先命中先赢）：
//   1. options.explicitPath（CLI --config <path>）
//   2. 环境变量 TEAMWORK_CONFIG 指向的文件
//   3. <mainRoot>/teamwork.config.json
//   4. 内置默认 DEFAULT_CONFIG（单机零配置可用）
//
// 两种名册形态（互斥）：
//   A. 单机 flat：agents: [...] ——一个小队一台机器，主脑全仓唯一
//   B. 联邦 machines：machines: [{ id, host, agents: [...] }] ——
//      每台机器 = 一个结对小队（1 人类 + 1 主脑 + N 执行者）。
//      信箱按机器域分目录：<mailboxDir>/<machineId>/{task,report}——
//      调度只管本机 agent；信箱文件仍随 Git 同步，全局可读进度。
//      规则：machine.id 全局唯一（作目录名）；agent.id 全局唯一
//     （跨机同步后的文件名锚不能歧义）；每机器恰好一个 coordinator；
//      machine.host 绑定该小队唯一可行动的机器（os.hostname()）。
//
// 顶层配置项：
//   mailboxDir   信箱根目录名（相对主仓根），默认 agentTeamWork
//   stateDir     运行态目录（锁/状态/日志，相对主仓根），默认 scripts/.run
//   transport.mode        收信方式：'fetch' = 内置轻量收信（fetch + 比对 +
//                按需 ff-only 快进，无变化零动作不碰工作区；见 lib/transport.mjs）；
//                'custom' = 自定义 pullCommand；缺省 null = 不收信
//   transport.pullCommand  自定义收信命令（mode='custom' 时生效）
//   transport.watchPaths   关注路径前缀（默认 ['delegations/','agentTeamWork/']），
//                快进后报告这些路径下的变更文件（委派动态/他机信箱进展）
//   transport.pullIntervalMs  收信节奏（与扫描节奏解耦），默认 300000（5 分钟）；
//                收信失败记警告并继续用本地快照扫描，不杀死 watcher
//   dependencyHooks / verifyLinks  见 worktree-sync.mjs 头部说明
//   roadmap      可选路线治理模块（docs/roadmap.md）：缺省 null = 不启用。
//                designDir 默认 'design'（项目仓内设计目录，随项目 Git 同步；兼容绝对路径或
//                含 '..' 路径的显式旧配置）；file / milestonesDir 相对 designDir，
//                且不得逃逸设计目录。任务书/报告的路线坐标三行不受启用与否影响。
//
// 本机身份声明：每台机器在各自工作树根放 .teamwork-identity.json（不入仓，
// identity.mjs 生成）：{ "agent": "<花名>" }。身份解析顺序见 mailbox-watch.mjs。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  WAKE_DRIVERS,
  WAKE_KIND_ORDER,
  getWakeDriverForKind,
} from './wake-drivers.mjs';

export const CONFIG_ENV = 'TEAMWORK_CONFIG';
export const AGENT_ENV = 'TEAMWORK_AGENT';
export const HOST_ENV = 'TEAMWORK_HOST';
export const IDENTITY_FILENAME = '.teamwork-identity.json';

export const AGENT_ID_RE = /^[a-z0-9][a-z0-9-]*$/;
export const MACHINE_ID_RE = AGENT_ID_RE;
export const ROLES = Object.freeze(['coordinator', 'executor', 'subagent']);

/** Windows 的机器名大小写不敏感：host 判重/匹配统一走归一化键。 */
export function hostKey(value) {
  const text = String(value ?? '');
  return process.platform === 'win32' ? text.toLowerCase() : text;
}

/** CLI 入口判定按真实路径等价比较：兼容 /var↔/private/var、junction、symlink、8.3 短名与 \\?\ 前缀。 */
export function isMainModule(metaUrl = import.meta.url, argv1 = process.argv[1]) {
  if (!argv1) return false;
  let modulePath;
  try {
    modulePath = fileURLToPath(metaUrl);
  } catch {
    return false;
  }
  const stripExtended = (value) => {
    const text = String(value ?? '');
    if (process.platform !== 'win32') return text;
    if (/^\\\\\?\\UNC\\/i.test(text)) return `\\\\${text.slice(8)}`;
    if (/^\\\\\?\\/i.test(text)) return text.slice(4);
    return text;
  };
  const real = (value) => {
    let resolved = path.resolve(stripExtended(value));
    try {
      const native = fs.realpathSync.native ?? fs.realpathSync;
      resolved = stripExtended(native(resolved));
    } catch { /* 路径不存在时回退字面 resolve */ }
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return real(modulePath) === real(argv1);
}

export const DEFAULT_CONFIG = Object.freeze({
  mailboxDir: 'agentTeamWork',
  stateDir: 'scripts/.run',
  // 框架不预设名册：agents 默认为空，缺配置一律显式失败（样例见 config/teamwork.config.example.json）
  agents: Object.freeze([]),
  machines: null,
  transport: Object.freeze({ pullCommand: null }),
  dependencyHooks: Object.freeze([]),
  verifyLinks: Object.freeze([]),
  roadmap: null,
  governanceProfile: 'default',
  extraGovernanceRules: Object.freeze([]),
});

export class TeamworkConfigError extends Error {
  constructor(message) {
    super(`[teamwork-config] ${message}`);
    this.name = 'TeamworkConfigError';
  }
}

/** 唤醒通道单一事实源元数据：kind 值一旦发布不改名；消费方按 category/waitExpected 分派。 */
const NON_PUSH_WAKE_KIND_META = Object.freeze({
  'session-wait': Object.freeze({ category: 'session-wait', waitExpected: true, backend: null }),
  'manual-pending': Object.freeze({ category: 'manual', waitExpected: false, backend: null }),
});

export const WAKE_KIND_META = Object.freeze(Object.fromEntries(
  WAKE_KIND_ORDER.map((kind) => {
    const driver = getWakeDriverForKind(kind);
    if (driver) {
      return [kind, Object.freeze({
        category: driver.category,
        waitExpected: driver.waitExpected,
        backend: driver.backend,
      })];
    }
    return [kind, NON_PUSH_WAKE_KIND_META[kind]
      ?? Object.freeze({ category: 'session-wait', waitExpected: true, backend: null })];
  }),
));

const WAKE_KEYS = Object.freeze([
  'kind', 'threadId', 'binaryPath', 'extraArgs', 'timeoutMs', 'minIntervalMs', 'argvTemplate',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertKnownNestedKeys(raw, allowedKeys, label) {
  const known = new Set(['$comment', ...allowedKeys]);
  const unknown = Object.keys(raw).filter((key) => !known.has(key));
  if (unknown.length > 0) {
    throw new TeamworkConfigError(`${label} 含未知字段：${unknown.join(', ')}`);
  }
}

/** 去除 UTF-8 BOM：Windows 编辑器「UTF-8 with BOM」保存的 JSON 不该被当作损坏（R8 P1）。 */
export function stripBom(text) {
  return typeof text === 'string' && text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
}

function validateWake(rawWake, role, where) {
  const label = `${where}.wake`;
  if (role === 'subagent') {
    throw new TeamworkConfigError(`${where}：subagent 禁止声明 wake`);
  }
  if (!isPlainObject(rawWake)) throw new TeamworkConfigError(`${label} 必须是对象`);
  assertKnownNestedKeys(rawWake, WAKE_KEYS, label);
  const kind = rawWake.kind === undefined ? 'session-wait' : rawWake.kind;
  if (typeof kind !== 'string' || !Object.prototype.hasOwnProperty.call(WAKE_KIND_META, kind)) {
    throw new TeamworkConfigError(`${label}.kind 必须是 ${Object.keys(WAKE_KIND_META).join(' | ')}：${rawWake.kind}`);
  }
  const presentKeys = Object.keys(rawWake)
    .filter((key) => key !== '$comment' && key !== 'kind' && rawWake[key] !== undefined);
  if (WAKE_KIND_META[kind].category !== 'push') {
    if (role !== 'executor' && role !== 'coordinator') {
      throw new TeamworkConfigError(`${label}：${kind} 仅允许 executor 或 coordinator`);
    }
    if (presentKeys.length > 0) {
      throw new TeamworkConfigError(`${label}：kind=${kind} 仅允许 kind 字段，不允许 ${presentKeys.join(', ')}`);
    }
    return { kind };
  }
  const driver = getWakeDriverForKind(kind);
  if (!driver) {
    throw new TeamworkConfigError(`${label}.kind 无已注册 push 驱动：${kind}`);
  }
  try {
    return driver.validateConfig(rawWake, role, label);
  } catch (error) {
    if (error?.code === 'TEAMWORK_CONFIG_INVALID') throw new TeamworkConfigError(error.message);
    throw error;
  }
}

function validateAgent(raw, where) {
  if (!isPlainObject(raw)) throw new TeamworkConfigError(`${where} 必须是对象`);
  assertKnownNestedKeys(raw, ['id', 'role', 'worktree', 'host', 'title', 'wake'], where);
  if (typeof raw.id !== 'string' || !AGENT_ID_RE.test(raw.id)) {
    throw new TeamworkConfigError(`${where}.id 必须匹配 ${AGENT_ID_RE}：${raw.id}`);
  }
  if (/-notice\d*$/.test(raw.id)) {
    throw new TeamworkConfigError(`${where}.id 不得以 -notice 或 -notice<N> 结尾（协调通知文件名保留后缀）：${raw.id}`);
  }
  if (!ROLES.includes(raw.role)) {
    throw new TeamworkConfigError(`${where}.role 必须是 ${ROLES.join(' | ')}：${raw.role}`);
  }
  const agent = { id: raw.id, role: raw.role };
  if (raw.worktree !== undefined) {
    if (typeof raw.worktree !== 'string' || raw.worktree.trim() === ''
        || raw.worktree === '.' || raw.worktree === '..'
        || raw.worktree.includes('/') || raw.worktree.includes('\\')) {
      throw new TeamworkConfigError(`${where}.worktree 必须是单层目录名：${raw.worktree}`);
    }
    if (raw.role !== 'executor') {
      throw new TeamworkConfigError(`${where} 只有 executor 才能声明 worktree`);
    }
    agent.worktree = raw.worktree;
  }
  if (raw.host !== undefined) {
    if (typeof raw.host !== 'string' || raw.host.trim() === '') {
      throw new TeamworkConfigError(`${where}.host 必须是非空字符串`);
    }
    agent.host = raw.host;
  }
  if (raw.title !== undefined) {
    if (typeof raw.title !== 'string') throw new TeamworkConfigError(`${where}.title 必须是字符串`);
    agent.title = raw.title;
  }
  if (raw.wake !== undefined) {
    agent.wake = validateWake(raw.wake, raw.role, where);
  }
  return agent;
}

function validateAgents(agents, where) {
  if (!Array.isArray(agents) || agents.length === 0) {
    throw new TeamworkConfigError(`${where} 必须是非空数组`);
  }
  const validated = agents.map((raw, index) => validateAgent(raw, `${where}[${index}]`));
  const coordinators = validated.filter((agent) => agent.role === 'coordinator');
  if (coordinators.length !== 1) {
    throw new TeamworkConfigError(`${where} 必须恰好一个 coordinator（当前 ${coordinators.length} 个）`);
  }
  return validated;
}

function validateMachine(raw, index) {
  const where = `machines[${index}]`;
  if (!isPlainObject(raw)) throw new TeamworkConfigError(`${where} 必须是对象`);
  assertKnownNestedKeys(raw, ['id', 'host', 'agents'], where);
  if (typeof raw.id !== 'string' || !MACHINE_ID_RE.test(raw.id)) {
    throw new TeamworkConfigError(`${where}.id 必须匹配 ${MACHINE_ID_RE}（作信箱子目录名）：${raw.id}`);
  }
  if (typeof raw.host !== 'string' || raw.host.trim() === '') {
    throw new TeamworkConfigError(`${where}.host 必须是非空字符串（该小队唯一可行动的机器名）`);
  }
  return { id: raw.id, host: raw.host, agents: validateAgents(raw.agents, `${where}.agents`) };
}

/** 仓内相对路径校验：禁止绝对路径、盘符、`..` 逃逸（名册入仓跨机同步，一处笔误全机遭殃）。 */
function assertRepoRelative(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TeamworkConfigError(`${field} 必须是非空字符串`);
  }
  if (path.isAbsolute(value) || /^[A-Za-z]:/.test(value) || value.includes('\\')) {
    throw new TeamworkConfigError(`${field} 必须是仓内相对路径（正斜杠）：${value}`);
  }
  const segments = value.split('/');
  if (segments.some((segment) => segment === '..' || segment === '.' || segment === '')) {
    throw new TeamworkConfigError(`${field} 不得含 '..'、'.' 或空段：${value}`);
  }
}

/** 可选路线治理模块：缺省 null = 不启用。
 *  designDir = 设计文档文件夹（默认 'design'，即项目仓根下 design/，随项目 Git 同步）：
 *    推荐位于项目仓内、框架副本目录之外；为兼容旧配置也允许绝对路径或含 '..' 的相对路径；
 *    `designDir: '.'` 表示设计文件夹直接取仓根。
 *  file / milestonesDir 相对 designDir，仍是不得逃逸的仓内式相对路径
 *  （任务图与路线图必须位于设计文件夹内，不许再用 '..' 二次逃逸）。 */
function validateRoadmap(raw) {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) {
    throw new TeamworkConfigError('roadmap 必须是对象（可选路线治理模块，见 docs/roadmap.md）');
  }
  assertKnownNestedKeys(raw, ['designDir', 'file', 'milestonesDir'], 'roadmap');
  let designDir = 'design';
  if (raw.designDir !== undefined && raw.designDir !== null) {
    if (typeof raw.designDir !== 'string' || raw.designDir.trim() === '') {
      throw new TeamworkConfigError(
        'roadmap.designDir 必须是非空字符串（相对主仓根路径或绝对路径，默认 design）',
      );
    }
    designDir = raw.designDir.trim();
  }
  assertRepoRelative(raw.file, 'roadmap.file');
  assertRepoRelative(raw.milestonesDir, 'roadmap.milestonesDir');
  const roadmap = { designDir, file: raw.file, milestonesDir: raw.milestonesDir };
  Object.defineProperty(roadmap, 'designDirExplicit', {
    value: raw.designDir !== undefined && raw.designDir !== null,
    enumerable: false,
  });
  return roadmap;
}

/** 校验并返回规范化配置对象。注意：嵌套 `$comment` 不保留在返回对象中；调用方若要保留 `$comment` 写盘，须自行写回修改后的原 raw 对象。 */
export function validateTeamworkConfig(raw, source = '<inline>') {
  if (!isPlainObject(raw)) throw new TeamworkConfigError(`配置必须是 JSON 对象（${source}）`);
  const knownKeys = new Set([
    '$comment', 'mailboxDir', 'stateDir', 'agents', 'machines', 'transport',
    'dependencyHooks', 'verifyLinks', 'roadmap', 'governanceProfile', 'extraGovernanceRules',
  ]);
  const unknownKeys = Object.keys(raw).filter((key) => !knownKeys.has(key));
  if (unknownKeys.length > 0) {
    throw new TeamworkConfigError(`配置含未知字段：${unknownKeys.join(', ')}`);
  }
  const config = { ...DEFAULT_CONFIG, ...raw };
  assertRepoRelative(config.mailboxDir, 'mailboxDir');
  assertRepoRelative(config.stateDir, 'stateDir');
  if (raw.machines !== undefined && raw.machines !== null && raw.agents !== undefined) {
    throw new TeamworkConfigError('machines 与 agents 互斥：联邦模式用 machines，单机模式用 agents，不得同时声明');
  }
  if (raw.machines !== undefined && raw.machines !== null) {
    if (!Array.isArray(raw.machines) || raw.machines.length === 0) {
      throw new TeamworkConfigError('machines 必须是非空数组');
    }
    config.machines = raw.machines.map(validateMachine);
    const machineIds = config.machines.map((machine) => machine.id);
    if (new Set(machineIds).size !== machineIds.length) {
      throw new TeamworkConfigError(`machines 存在重复 id：${machineIds.join(', ')}`);
    }
    const hosts = config.machines.map((machine) => machine.host);
    const hostKeys = hosts.map((host) => hostKey(host));
    if (new Set(hostKeys).size !== hostKeys.length) {
      throw new TeamworkConfigError(`machines 存在重复 host：${hosts.join(', ')}`);
    }
    config.agents = null;
  } else {
    config.machines = null;
    config.agents = validateAgents(config.agents, 'agents');
  }
  // agent.id 全局唯一（跨机同步后文件名锚不得歧义）；worktree 目录名全局唯一
  const allAgents = allAgentsOf(config);
  const ids = allAgents.map((agent) => agent.id);
  if (new Set(ids).size !== ids.length) {
    throw new TeamworkConfigError(`agent id 全局重复：${ids.join(', ')}`);
  }
  const worktrees = allAgents.filter((agent) => agent.worktree).map((agent) => agent.worktree);
  const worktreeKeys = worktrees.map((item) => process.platform === 'win32' ? item.toLowerCase() : item);
  if (new Set(worktreeKeys).size !== worktreeKeys.length) {
    throw new TeamworkConfigError(`存在重复 worktree 目录名：${worktrees.join(', ')}`);
  }
  const wakeThreadIds = allAgents
    .filter((agent) => agent.wake?.kind === 'codex-queue')
    .map((agent) => agent.wake.threadId);
  if (new Set(wakeThreadIds).size !== wakeThreadIds.length) {
    throw new TeamworkConfigError(`wake.threadId 全仓重复：${wakeThreadIds.join(', ')}`);
  }
  const commandArgvAgents = allAgents.filter((agent) => agent.wake?.kind === 'command-argv');
  if (commandArgvAgents.length > 0) {
    const seenEndpointKeys = new Map();
    const duplicateThreadIds = new Set();
    for (const agent of commandArgvAgents) {
      const key = WAKE_DRIVERS['command-argv'].endpointUniquenessKey(agent.wake);
      if (seenEndpointKeys.has(key)) {
        duplicateThreadIds.add(agent.wake.threadId);
      } else {
        seenEndpointKeys.set(key, agent.id);
      }
    }
    if (duplicateThreadIds.size > 0) {
      throw new TeamworkConfigError(`wake 端点绑定重复（同 binaryPath 同 threadId）：${[...duplicateThreadIds].join(', ')}`);
    }
    const codexThreadIds = new Set(wakeThreadIds);
    const codexBinaryThreads = new Map();
    const codexConflicts = [];
    for (const agent of commandArgvAgents) {
      const binary = String(agent.wake.binaryPath ?? '');
      const baseName = path.basename(binary.replace(/\\/g, '/')).toLowerCase();
      if (baseName !== 'codex' && baseName !== 'codex.exe') continue;
      const lowerThreadId = String(agent.wake.threadId ?? '').toLowerCase();
      if (codexThreadIds.has(lowerThreadId) || codexBinaryThreads.has(lowerThreadId)) {
        codexConflicts.push(agent.wake.threadId);
      } else {
        codexBinaryThreads.set(lowerThreadId, agent.id);
      }
    }
    if (codexConflicts.length > 0) {
      throw new TeamworkConfigError(
        `wake.threadId 全仓重复（command-argv 指向 codex 二进制，与 codex-queue 或其它 command-argv 冲突）：${codexConflicts.join(', ')}`,
      );
    }
  }
  if (!isPlainObject(config.transport)) throw new TeamworkConfigError('transport 必须是对象');
  assertKnownNestedKeys(config.transport, ['mode', 'pullCommand', 'watchPaths', 'pullIntervalMs'], 'transport');
  if (config.transport.pullCommand !== null && config.transport.pullCommand !== undefined) {
    if (!Array.isArray(config.transport.pullCommand) || config.transport.pullCommand.length === 0
        || config.transport.pullCommand.some((item) => typeof item !== 'string')) {
      throw new TeamworkConfigError('transport.pullCommand 必须是非空字符串数组或 null');
    }
  }
  const pullIntervalMs = config.transport.pullIntervalMs ?? 300_000;
  if (!Number.isInteger(pullIntervalMs) || pullIntervalMs <= 0) {
    throw new TeamworkConfigError(`transport.pullIntervalMs 必须是正整数毫秒：${config.transport.pullIntervalMs}`);
  }
  const mode = config.transport.mode ?? (config.transport.pullCommand ? 'custom' : null);
  if (mode !== null && !['fetch', 'custom'].includes(mode)) {
    throw new TeamworkConfigError(`transport.mode 必须是 'fetch' | 'custom'：${mode}`);
  }
  if (mode === 'custom' && !config.transport.pullCommand) {
    throw new TeamworkConfigError("transport.mode='custom' 需要同时配置 pullCommand");
  }
  const watchPaths = config.transport.watchPaths ?? ['delegations/', 'agentTeamWork/'];
  if (!Array.isArray(watchPaths) || watchPaths.some((item) => typeof item !== 'string' || item.trim() === '')) {
    throw new TeamworkConfigError('transport.watchPaths 必须是非空字符串数组');
  }
  config.transport = {
    mode,
    pullCommand: config.transport.pullCommand ?? null,
    watchPaths,
    pullIntervalMs,
  };
  if (!Array.isArray(config.dependencyHooks)) throw new TeamworkConfigError('dependencyHooks 必须是数组');
  for (const [index, hook] of config.dependencyHooks.entries()) {
    if (!isPlainObject(hook) || !Array.isArray(hook.match) || hook.match.length === 0
        || hook.match.some((item) => typeof item !== 'string' || item === '')
        || !Array.isArray(hook.command) || hook.command.length === 0
        || hook.command.some((item) => typeof item !== 'string' || item === '')) {
      throw new TeamworkConfigError(`dependencyHooks[${index}] 需要非空字符串 match[] 与 command[]`);
    }
    assertKnownNestedKeys(hook, ['match', 'command', 'timeoutMs', 'cwd'], `dependencyHooks[${index}]`);
    if (hook.timeoutMs !== undefined && (!Number.isInteger(hook.timeoutMs) || hook.timeoutMs <= 0)) {
      throw new TeamworkConfigError(`dependencyHooks[${index}].timeoutMs 必须是正整数`);
    }
    if (hook.cwd !== undefined) {
      if (hook.cwd === '.') continue;
      assertRepoRelative(hook.cwd, `dependencyHooks[${index}].cwd`);
    }
  }
  if (!Array.isArray(config.verifyLinks)) throw new TeamworkConfigError('verifyLinks 必须是数组');
  for (const [index, item] of config.verifyLinks.entries()) {
    assertKnownNestedKeys(item, ['link', 'expected'], `verifyLinks[${index}]`);
    if (!isPlainObject(item) || typeof item.link !== 'string' || typeof item.expected !== 'string') {
      throw new TeamworkConfigError(`verifyLinks[${index}] 需要 link 与 expected 字符串`);
    }
    assertRepoRelative(item.link, `verifyLinks[${index}].link`);
    assertRepoRelative(item.expected, `verifyLinks[${index}].expected`);
  }
  config.roadmap = validateRoadmap(raw.roadmap);
  const profile = raw.governanceProfile ?? 'default';
  if (profile !== 'default' && profile !== 'review-strict') {
    throw new TeamworkConfigError(`governanceProfile 必须是 'default' | 'review-strict'：${profile}`);
  }
  config.governanceProfile = profile;
  const rules = raw.extraGovernanceRules ?? [];
  if (!Array.isArray(rules) || rules.some((item) => typeof item !== 'string' || item.trim() === '')) {
    throw new TeamworkConfigError('extraGovernanceRules 必须是非空单行字符串数组');
  }
  config.extraGovernanceRules = rules.map((item, index) => {
    const value = item.trim();
    if (/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/.test(value)
        || value.includes('<!--') || value.includes('-->')) {
      throw new TeamworkConfigError(`extraGovernanceRules[${index}] 不允许换行（含 U+0085/U+2028/U+2029）、控制字符或 HTML 注释标记（<!-- / -->）`);
    }
    return value;
  });
  return config;
}

/** 读取并校验配置；找不到任何配置文件时返回内置默认。 */
export function loadTeamworkConfig(options = {}) {
  const explicit = options.explicitPath ?? process.env[CONFIG_ENV] ?? null;
  let configPath = null;
  if (explicit) {
    configPath = path.resolve(explicit);
    if (!fs.existsSync(configPath)) {
      throw new TeamworkConfigError(`配置文件不存在：${configPath}`);
    }
  } else if (options.mainRoot) {
    const candidate = path.join(options.mainRoot, 'teamwork.config.json');
    if (fs.existsSync(candidate)) configPath = candidate;
  }
  if (configPath === null) {
    // 框架不预设名册：缺配置一律显式失败，绝不回退到任何样例名册。
    // 仅明确声明 tolerate 的调用方（例如只读 stateDir 的 gate-lock）可拿到无名册的最小配置。
    if (options.allowMissing) return { ...DEFAULT_CONFIG };
    throw new TeamworkConfigError(
      '未找到 teamwork.config.json——框架不预设名册，不对使用者做任何 agent 假设。'
      + '请运行 `node scripts/init.mjs` 生成，或复制 config/teamwork.config.example.json 到仓库根改名后按项目填写。',
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(stripBom(fs.readFileSync(configPath, 'utf8')));
  } catch (error) {
    throw new TeamworkConfigError(`配置文件不可解析（${configPath}）：${error.message}`);
  }
  return validateTeamworkConfig(parsed, configPath);
}

// ---------------------------------------------------------------------------
// 机器域模型：单机 flat = 一个隐式机器域（id=null，信箱不分目录）
// ---------------------------------------------------------------------------

export function isFederated(config) {
  return Array.isArray(config.machines) && config.machines.length > 0;
}

/** 全部机器域；单机 flat 返回一个 id=null 的隐式域。 */
export function machinesOf(config) {
  if (isFederated(config)) return config.machines;
  return [{ id: null, host: null, agents: config.agents }];
}

export function allAgentsOf(config) {
  return isFederated(config)
    ? config.machines.flatMap((machine) => machine.agents)
    : (config.agents ?? []);
}

/** 当前机器名。默认只信 OS 事实（os.hostname()）——绝不可被进程环境伪造。
 *  TEAMWORK_HOST 仅是**测试注入缝**：调用方显式传 env 对象才生效；
 *  任何 CLI 入口不得把 process.env 直接透传到这里（P0-1）。 */
export function currentHost(env = {}) {
  return (env[HOST_ENV] ?? '').trim() || os.hostname();
}

/** 按 host 找本机所属机器域；单机 flat 恒返回隐式域；联邦未登记返回 null。 */
export function machineForHost(config, env = {}) {
  if (!isFederated(config)) return machinesOf(config)[0];
  const here = hostKey(currentHost(env));
  return config.machines.find((machine) => hostKey(machine.host) === here) ?? null;
}

/**
 * 本机机器域与成员范围（probe/bind 与 doctor 本机名单同源）。
 * flat 直接取 machinesOf(config)[0] 不做 host 匹配；联邦按 host 与 machine.host 的 hostKey 匹配
 * （host 显式传入，绝不读 TEAMWORK_HOST）。联邦未登记时 localMachine 为 null 且名单均为空。
 */
export function resolveLocalMachineScope(config, { host = os.hostname() } = {}) {
  const federated = isFederated(config);
  const hereKey = hostKey(host);
  let localMachine = null;
  if (federated) {
    localMachine = machinesOf(config).find((machine) => hostKey(machine.host) === hereKey) ?? null;
  } else {
    localMachine = machinesOf(config)[0] ?? null;
  }
  const localAgents = localMachine
    ? (federated ? (localMachine.agents ?? []) : (config?.agents ?? localMachine.agents ?? []))
    : [];
  const isRemoteExecutor = (agent) => Boolean(agent)
    && agent.role === 'executor'
    && typeof agent.host === 'string'
    && agent.host !== ''
    && hostKey(agent.host) !== hereKey;
  const localExecutors = localAgents.filter((agent) => agent && agent.role === 'executor' && !isRemoteExecutor(agent));
  const remoteExecutorsInLocalScope = localAgents.filter(isRemoteExecutor);
  return {
    federated,
    localMachine,
    localAgents,
    localExecutors,
    remoteExecutorsInLocalScope,
  };
}

export function machineById(config, id) {
  return machinesOf(config).find((machine) => machine.id === id) ?? null;
}

/** 该机器域的主脑（每域恰好一个，validate 已保证）。 */
export function coordinatorOf(config, machine = null) {
  const scope = machine ?? machinesOf(config)[0];
  return scope.agents.find((agent) => agent.role === 'coordinator');
}

/** 全部合法 Agent ID 词表（信箱文件名解析锚；跨机全局唯一）。 */
export function agentIdsOf(config) {
  return allAgentsOf(config).map((agent) => agent.id);
}

/** 机器域内固定执行树目录名 → 执行者 ID 反查表。 */
export function treeAgentMap(config, machine = null) {
  const scope = machine ?? machinesOf(config)[0];
  const map = {};
  for (const agent of scope.agents) {
    if (agent.worktree) map[agent.worktree] = agent.id;
  }
  return map;
}

export function agentById(config, id) {
  return allAgentsOf(config).find((agent) => agent.id === id) ?? null;
}

/** 解析身份实际生效的 wake kind：task 查 executor 的 wake.kind；report 主脑可显式 manual-pending 或已注册 push 驱动，其余为 session-wait。 */
export function resolveWakeKind(config, mode, agentId) {
  const agents = config ? allAgentsOf(config) : [];
  const record = typeof agentId === 'string'
    ? agents.find((agent) => agent && agent.id === agentId)
    : null;
  if (!record) return 'session-wait';
  if (mode === 'task') {
    if (record.role !== 'executor') return 'session-wait';
    const kind = record.wake?.kind ?? 'session-wait';
    return Object.prototype.hasOwnProperty.call(WAKE_KIND_META, kind) ? kind : 'session-wait';
  }
  if (mode === 'report') {
    if (record.role !== 'coordinator') return 'session-wait';
    const kind = record.wake?.kind;
    if (kind === 'manual-pending') return 'manual-pending';
    if (typeof kind === 'string' && WAKE_KIND_META[kind]?.category === 'push') return kind;
    return 'session-wait';
  }
  return 'session-wait';
}

/** 该身份是否应在会话内挂受跟踪 wait（session-wait=true，push/manual=false）。 */
export function resolveWaitExpected(config, mode, agentId) {
  const kind = resolveWakeKind(config, mode, agentId);
  return WAKE_KIND_META[kind]?.waitExpected ?? true;
}

/** 信箱域目录（相对主仓根）：联邦 = <mailboxDir>/<machineId>；单机 = <mailboxDir>。 */
export function mailboxScopeDir(config, machine = null) {
  if (machine?.id) return path.join(config.mailboxDir, machine.id);
  return config.mailboxDir;
}

/**
 * 主脑机器绑定核验：主脑只能是负责人机器上的那个 agent。
 * 单机 flat：coordinator.host 声明时逐位比对当前机器名。
 * 联邦：本机必须能按 host 解析到自己的机器域——主脑身份天然绑定该域，
 * 他机未登记/冒充直接拒绝。返回 null = 通过；否则返回拒绝原因。
 */
export function coordinatorHostViolation(config, env = {}) {
  if (isFederated(config)) {
    const machine = machineForHost(config, env);
    if (!machine) {
      return `本机 ${currentHost(env)} 未在名册 machines 中登记，不得以主脑身份行动`;
    }
    return null;
  }
  const coordinator = coordinatorOf(config);
  if (!coordinator.host) return null;
  const here = currentHost(env);
  if (hostKey(here) === hostKey(coordinator.host)) return null;
  return `主脑 ${coordinator.id} 绑定机器 ${coordinator.host}，当前机器 ${here} 不得以主脑身份行动`;
}

/** 读取本机身份文件；不存在返回 null，存在但非法抛 TeamworkConfigError。 */
export function readLocalIdentity(treeRoot) {
  const file = path.join(treeRoot, IDENTITY_FILENAME);
  if (!fs.existsSync(file)) return null;
  let parsed;
  try {
    parsed = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')));
  } catch (error) {
    throw new TeamworkConfigError(`本机身份文件不可解析（${file}）：${error.message}`);
  }
  if (!isPlainObject(parsed) || typeof parsed.agent !== 'string' || !AGENT_ID_RE.test(parsed.agent)) {
    throw new TeamworkConfigError(`本机身份文件需要合法的 agent 字段（${file}）`);
  }
  return { agent: parsed.agent, file };
}
