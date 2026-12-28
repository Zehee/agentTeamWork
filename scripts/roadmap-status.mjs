#!/usr/bin/env node
// roadmap-status.mjs · 路线治理只读查询（事项双轴 + 执行推导；不写回任何文件）
//
// 契约见 docs/roadmap-design.md §4/§5。状态 = 活路线图（路线事实）+ 信箱链
// （复用 chain-status 的 collectChains）+ 双轴聚合；完成 = 撤出，不做勾选写回。
//
// 用法：
//   node roadmap-status.mjs [--config <path>] [--mailbox-root <dir>] [--machine <id>] [--item <id>] [--json]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { collectChains } from './chain-status.mjs';
import { resolveMailboxScopes } from './lib/mailbox-scopes.mjs';
import { aggregateRoadmap, parseRoadmap, resolveRoadmapPaths } from './lib/roadmap.mjs';
import { loadTeamworkConfig, machineForHost, stripBom } from './lib/teamwork-config.mjs';

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function arg(args, name, fallback = null) {
  const inline = `--${name}=`;
  const inlineEntry = args.find((item) => item.startsWith(inline));
  if (inlineEntry !== undefined) return inlineEntry.slice(inline.length);
  const index = args.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) return fallback;
  return value;
}

const KNOWN_FLAGS = new Set(['--config', '--mailbox-root', '--machine', '--item', '--json']);

function assertKnownFlags(args) {
  for (const item of args) {
    if (!item.startsWith('--')) continue;
    const name = item.includes('=') ? item.slice(0, item.indexOf('=')) : item;
    if (!KNOWN_FLAGS.has(name)) {
      fail('ROADMAP_BAD_ARGS', `未知参数：${item}（可用：${[...KNOWN_FLAGS].join(' ')}）`);
    }
  }
}

function locateMainRoot() {
  try {
    const listed = spawnSync('git', ['worktree', 'list', '--porcelain'], { encoding: 'utf8', windowsHide: true });
    if (listed.status !== 0) return null;
    const mainLine = listed.stdout.split(/\r?\n/).find((line) => line.startsWith('worktree '));
    return mainLine ? path.resolve(mainLine.slice('worktree '.length)) : null;
  } catch {
    return null;
  }
}

function formatItem(item) {
  const assignee = item.chains.find((chain) => chain.assignee)?.assignee;
  const head = `${item.execution.padEnd(4, '　')} ${item.id}（开放 · ${item.dispatchEligibility}）${assignee ? ` → ${assignee}` : ''}`;
  const lines = [head];
  if (item.title) lines.push(`    ${item.title}`);
  for (const chain of item.chains) {
    const scope = chain.machine ? `[${chain.machine}] ` : '';
    lines.push(`    ${scope}${chain.base} · ${chain.status}${chain.active ? '' : '（已归档）'}`);
  }
  return lines.join('\n');
}

async function main() {
  const args = process.argv.slice(2);
  assertKnownFlags(args);
  const wantJson = args.includes('--json');
  const mainRoot = locateMainRoot();
  const config = loadTeamworkConfig({ mainRoot, explicitPath: arg(args, 'config') });
  if (!config.roadmap) {
    if (wantJson) console.log(JSON.stringify({ enabled: false }, null, 2));
    else console.log('roadmap 未启用（teamwork.config.json 无 roadmap 块）');
    return 0;
  }
  const baseDir = mainRoot ?? process.cwd();
  // 设计目录默认在项目仓内 design/（designDir 默认 design）；file/milestonesDir 相对设计目录
  const roadmapPaths = resolveRoadmapPaths(config.roadmap, baseDir);
  let text;
  try {
    text = fs.readFileSync(roadmapPaths.file, 'utf8');
  } catch (error) {
    fail('ROADMAP_FILE_MISSING', `活路线图不可读（${roadmapPaths.file}）：${error.message}`);
  }
  const roadmap = parseRoadmap(stripBom(text));
  const problems = [...roadmap.problems];
  const warnings = [];
  const archiveWarnings = [];
  const localMachine = machineForHost(config);
  const resolved = resolveMailboxScopes(config, {
    mainRoot,
    mailboxRoot: arg(args, 'mailbox-root'),
    onlyMachine: arg(args, 'machine'),
  });
  if (!resolved.scopes) fail('ROADMAP_MACHINE_NOT_FOUND', resolved.unknownMachine);
  const scopes = resolved.scopes.map(({ machine, dir }) => {
    const collected = collectChains(dir, config, machine);
    for (const problem of collected.problems) {
      if (problem.code === 'CHAIN_MAILBOX_MISSING' && !arg(args, 'machine')
          && localMachine && machine?.id !== localMachine.id) {
        warnings.push({ code: 'CHAIN_PEER_MAILBOX_MISSING', detail: `他机域尚未初始化或尚未同步：${dir}（不影响本机查询）` });
      } else {
        problems.push(problem);
      }
    }
    warnings.push(...(collected.warnings ?? []));
    archiveWarnings.push(...(collected.archiveWarnings ?? []));
    for (const chain of collected.chains) {
      if (chain.status === '异常') {
        problems.push({
          code: 'CHAIN_ABNORMAL',
          detail: `${machine?.id ? `[${machine.id}] ` : ''}${chain.base}：${(chain.errors ?? []).join('；')}`,
        });
      }
    }
    return { machine, dir, chains: collected.chains };
  });
  const aggregated = aggregateRoadmap({ roadmap, scopes });
  problems.push(...aggregated.problems);
  warnings.push(...aggregated.warnings);

  let items = aggregated.items;
  const onlyItem = arg(args, 'item');
  if (onlyItem) {
    items = items.filter((item) => item.id === onlyItem);
    if (items.length === 0) fail('ROADMAP_ITEM_NOT_FOUND', `活路线图中没有事项：${onlyItem}`);
  }
  const failed = problems.length > 0 || items.some((item) => item.execution === '异常');

  if (wantJson) {
    console.log(JSON.stringify({
      enabled: true,
      designDir: config.roadmap.designDir,
      file: config.roadmap.file,
      milestonesDir: config.roadmap.milestonesDir,
      items,
      problems,
      warnings,
      archiveWarnings,
    }, null, 2));
  } else {
    for (const item of items) console.log(formatItem(item));
    for (const problem of problems) console.log(`! ${problem.code}: ${problem.detail}`);
    for (const warning of warnings) console.log(`~ ${warning.code}: ${warning.detail}`);
    for (const warning of archiveWarnings) console.log(`~ ${warning.code}: ${warning.detail}`);
    if (items.length === 0) console.log('（活路线图为空）');
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      console.error(`roadmap_status_error=${error.code ?? 'ROADMAP_STATUS_FAILED'}`);
      console.error(String(error.message ?? error));
      process.exitCode = 1;
    },
  );
}