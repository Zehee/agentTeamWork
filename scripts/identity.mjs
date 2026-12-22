#!/usr/bin/env node
// identity.mjs · 本机身份声明工具（跨机器协作入场件）
//
// 每台参与协作的机器、每个工作树，用本工具写一份 .teamwork-identity.json
// （树内、不入仓），声明「这棵树上的 agent 是谁」。mailbox-watch 的身份解析
// 优先读它——跨机器布局下执行树目录名不再是可靠身份来源。
//
// 用法：
//   node identity.mjs init --agent <花名> [--config <path>]
//       在当前工作树根写 .teamwork-identity.json，并把文件名追加进 .gitignore。
//       agent 必须在名册内；声明主脑会强制核验本机是否为 coordinator.host。
//   node identity.mjs whoami [--config <path>]
//       输出当前工作树解析出的身份（agent / role / via / host 绑定结论）。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AGENT_ID_RE,
  IDENTITY_FILENAME,
  coordinatorHostViolation,
  coordinatorOf,
  currentHost,
  loadTeamworkConfig,
  machineForHost,
  readLocalIdentity,
} from './lib/teamwork-config.mjs';

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (result.error || result.status !== 0) {
    fail('IDENTITY_GIT_FAILED', result.error?.message ?? result.stderr?.trim() ?? `git exit=${result.status}`);
  }
  return result.stdout.trim();
}

function arg(args, name, fallback = null) {
  // 两种形式等价支持：--name value 与 --name=value（内联形式曾静默失效，R6 P1）
  const inline = `--${name}=`;
  const inlineEntry = args.find((item) => item.startsWith(inline));
  if (inlineEntry !== undefined) return inlineEntry.slice(inline.length);
  const index = args.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = args[index + 1];
  // 缺值或下一个是另一个 flag：视为未提供，绝不让 'undefined'/flag 混进身份与路径
  if (value === undefined || value.startsWith('--')) return fallback;
  return value;
}

function ensureGitignore(treeRoot) {
  const file = path.join(treeRoot, '.gitignore');
  const line = IDENTITY_FILENAME;
  let content = '';
  if (fs.existsSync(file)) content = fs.readFileSync(file, 'utf8');
  const lines = content.split(/\r?\n/).map((item) => item.trim());
  if (lines.includes(line) || lines.includes(`/${line}`)) return false;
  const prefix = content.length > 0 && !content.endsWith('\n') ? '\n' : '';
  fs.writeFileSync(file, `${content}${prefix}${line}\n`, 'utf8');
  return true;
}

function cmdInit(args) {
  const agentId = arg(args, 'agent');
  if (!agentId || !AGENT_ID_RE.test(agentId)) {
    fail('IDENTITY_BAD_ARGS', `init 需要 --agent <花名>（${AGENT_ID_RE}）`);
  }
  const treeRoot = path.resolve(git(process.cwd(), ['rev-parse', '--show-toplevel']));
  const config = loadTeamworkConfig({ mainRoot: treeRoot, explicitPath: arg(args, 'config') });
  const machine = machineForHost(config);
  if (!machine) {
    fail('IDENTITY_MACHINE_UNKNOWN', `本机 ${currentHost()} 未在名册 machines 中登记——先在 teamwork.config.json 登记本机机器段`);
  }
  const record = machine.agents.find((agent) => agent.id === agentId);
  if (!record) {
    fail('IDENTITY_UNKNOWN_AGENT',
      `${agentId} 不在本机机器域名册内（可选：${machine.agents.map((agent) => agent.id).join(', ')}）——先登记 teamwork.config.json`);
  }
  if (record.role === 'coordinator') {
    const violation = coordinatorHostViolation(config);
    if (violation) fail('IDENTITY_COORDINATOR_HOST_MISMATCH', violation);
  }
  const file = path.join(treeRoot, IDENTITY_FILENAME);
  const existed = fs.existsSync(file);
  if (existed) {
    const existing = readLocalIdentity(treeRoot);
    if (existing.agent !== agentId) {
      fail('IDENTITY_CONFLICT',
        `${file} 已声明 agent=${existing.agent}——一人一树一身份；确需换绑请先人工删除该文件再 init`);
    }
  } else {
    fs.writeFileSync(file, `${JSON.stringify({ agent: agentId }, null, 2)}\n`, 'utf8');
  }
  const ignored = ensureGitignore(treeRoot);
  const status = existed ? 'unchanged' : 'initialized';
  console.log(JSON.stringify({
    status,
    agent: agentId,
    role: record.role,
    host: currentHost(),
    file,
    gitignoreUpdated: ignored,
  }));
  return 0;
}

function cmdWhoami(args) {
  const treeRoot = path.resolve(git(process.cwd(), ['rev-parse', '--show-toplevel']));
  const config = loadTeamworkConfig({ mainRoot: treeRoot, explicitPath: arg(args, 'config') });
  const local = readLocalIdentity(treeRoot);
  const listed = git(process.cwd(), ['worktree', 'list', '--porcelain']);
  const mainLine = listed.split(/\r?\n/).find((line) => line.startsWith('worktree '));
  const mainRoot = mainLine ? path.resolve(mainLine.slice('worktree '.length)) : treeRoot;
  const isMainTree = process.platform === 'win32'
    ? path.resolve(mainRoot).toLowerCase() === path.resolve(treeRoot).toLowerCase()
    : path.resolve(mainRoot) === path.resolve(treeRoot);
  const machine = machineForHost(config);
  const coordinator = machine ? coordinatorOf(config, machine) : null;
  const result = {
    tree: treeRoot,
    mainTree: isMainTree,
    host: currentHost(),
    machine: machine?.id ?? null,
    identityFile: local ? { agent: local.agent, file: local.file } : null,
    coordinatorBinding: coordinator ? {
      agent: coordinator.id,
      host: coordinator.host ?? machine?.host ?? null,
      hostViolation: coordinatorHostViolation(config),
    } : { error: `本机 ${currentHost()} 未在名册 machines 中登记` },
  };
  if (local) {
    const record = machine?.agents.find((agent) => agent.id === local.agent);
    result.resolved = record
      ? { agent: record.id, role: record.role, via: 'identity-file' }
      : { agent: local.agent, role: null, via: 'identity-file', error: '不在本机机器域名册内' };
  } else if (isMainTree) {
    result.resolved = coordinatorHostViolation(config)
      ? { agent: coordinator?.id ?? null, role: 'coordinator', via: 'main-tree', error: 'host 不符，不得以主脑身份行动' }
      : { agent: coordinator.id, role: 'coordinator', via: 'main-tree' };
  } else {
    const directory = path.basename(treeRoot);
    const byWorktree = machine?.agents.find((agent) => agent.worktree === directory);
    result.resolved = byWorktree
      ? { agent: byWorktree.id, role: byWorktree.role, via: 'worktree-dir' }
      : { agent: null, role: null, via: null, error: `未识别——请运行 identity.mjs init --agent <花名>` };
  }
  console.log(JSON.stringify(result, null, 2));
  return 0;
}

const KNOWN_FLAGS = new Set(['--agent', '--config']);

/** 未知参数 fail-closed（R8 P1：拼错参数不得静默回落）。 */
function assertKnownFlags(args) {
  for (const item of args) {
    if (!item.startsWith('--')) continue;
    const name = item.includes('=') ? item.slice(0, item.indexOf('=')) : item;
    if (!KNOWN_FLAGS.has(name)) {
      fail('IDENTITY_BAD_ARGS', `未知参数：${item}（可用：${[...KNOWN_FLAGS].join(' ')}）`);
    }
  }
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  assertKnownFlags(rest);
  if (command === 'init') return cmdInit(rest);
  if (command === 'whoami') return cmdWhoami(rest);
  throw new Error('用法：identity.mjs init --agent <花名> | whoami [--config <path>]');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      console.error(`identity_error=${error.code ?? 'IDENTITY_FAILED'}`);
      console.error(String(error.message ?? error));
      process.exitCode = 1;
    },
  );
}
