#!/usr/bin/env node
// check-roadmap.mjs · 路线治理论机检（只读；供门禁：gate-lock run -- node check-roadmap.mjs）
//
// 契约见 docs/roadmap-design.md §5。检查项：
//   语法合规 / open_questions 闸 / 活跃任务书与报告坐标必录与有效 / 同链同轮坐标一致 /
//   坐标归属与事项归属一致 / 里程碑任务图存在性与孤儿 / 链全归档但事项仍开放（warning）。
// 未启用 roadmap 块时 exit 0 并明确提示（门禁可直接接入）。
//
// 用法：
//   node check-roadmap.mjs [--config <path>] [--mailbox-root <dir>] [--machine <id>] [--strict] [--json]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { collectChains } from './chain-status.mjs';
import { resolveMailboxScopes } from './lib/mailbox-scopes.mjs';
import {
  aggregateRoadmap, checkMilestoneFiles, compareRoundCoordinates, parseRoadmap, resolveRoadmapPaths,
} from './lib/roadmap.mjs';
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

const KNOWN_FLAGS = new Set(['--config', '--mailbox-root', '--machine', '--strict', '--json']);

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

function dedupe(items) {
  const seen = new Set();
  const result = [];
  for (const item of items) {
    const key = `${item.code}|${item.detail}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

function collectScopes({ config, mainRoot, args, localMachine, problems, warnings, archiveWarnings }) {
  const resolved = resolveMailboxScopes(config, {
    mainRoot,
    mailboxRoot: arg(args, 'mailbox-root'),
    onlyMachine: arg(args, 'machine'),
  });
  if (!resolved.scopes) fail('ROADMAP_MACHINE_NOT_FOUND', resolved.unknownMachine);
  return resolved.scopes.map(({ machine, dir }) => {
    const collected = collectChains(dir, config, machine);
    for (const problem of collected.problems) {
      // 与 chain-status 同口径：他机域未同步降级为提示，不判红；显式 --machine 查询时严格
      if (problem.code === 'CHAIN_MAILBOX_MISSING' && !arg(args, 'machine')
          && localMachine && machine?.id !== localMachine.id) {
        warnings.push({ code: 'CHAIN_PEER_MAILBOX_MISSING', detail: `他机域尚未初始化或尚未同步：${dir}（不影响本机机检）` });
      } else {
        problems.push(problem);
      }
    }
    warnings.push(...(collected.warnings ?? []));
    archiveWarnings.push(...(collected.archiveWarnings ?? []));
    for (const chain of collected.chains) {
      // 链级异常（报告无任务书/轮次缺号等）必须透出：未映射到事项的异常链不得被漏掉
      if (chain.status === '异常') {
        problems.push({
          code: 'CHAIN_ABNORMAL',
          detail: `${machine?.id ? `[${machine.id}] ` : ''}${chain.base}：${(chain.errors ?? []).join('；')}`,
        });
      }
    }
    return { machine, dir, chains: collected.chains };
  });
}

async function main() {
  const args = process.argv.slice(2);
  assertKnownFlags(args);
  const strict = args.includes('--strict');
  const wantJson = args.includes('--json');
  const mainRoot = locateMainRoot();
  const config = loadTeamworkConfig({ mainRoot, explicitPath: arg(args, 'config') });
  if (!config.roadmap) {
    if (wantJson) console.log(JSON.stringify({ enabled: false }, null, 2));
    else console.log('roadmap 未启用（teamwork.config.json 无 roadmap 块）——跳过机检');
    return 0;
  }
  const baseDir = mainRoot ?? process.cwd();
  // 设计目录默认在项目仓内 design/（designDir 默认 design）；file/milestonesDir 相对设计目录
  const roadmapPaths = resolveRoadmapPaths(config.roadmap, baseDir);
  const roadmapFile = roadmapPaths.file;
  let text;
  try {
    text = fs.readFileSync(roadmapFile, 'utf8');
  } catch (error) {
    fail('ROADMAP_FILE_MISSING', `活路线图不可读（${roadmapFile}）：${error.message}`);
  }
  const roadmap = parseRoadmap(stripBom(text));
  const problems = [...roadmap.problems];
  const warnings = [];
  const archiveWarnings = [];
  const localMachine = machineForHost(config);
  const scopes = collectScopes({ config, mainRoot, args, localMachine, problems, warnings, archiveWarnings });
  const aggregated = aggregateRoadmap({ roadmap, scopes });
  problems.push(...aggregated.problems);
  warnings.push(...aggregated.warnings);
  for (const scope of scopes) {
    for (const chain of scope.chains) problems.push(...compareRoundCoordinates(scope, chain));
  }
  const milestoneCheck = checkMilestoneFiles({
    roadmap,
    milestonesDir: roadmapPaths.milestonesDir,
  });
  problems.push(...milestoneCheck.problems);
  warnings.push(...milestoneCheck.warnings);

  const finalProblems = dedupe(problems);
  const finalWarnings = dedupe(warnings);
  const finalArchiveWarnings = dedupe(archiveWarnings);
  const failed = finalProblems.length > 0
    || aggregated.items.some((item) => item.execution === '异常')
    || (strict && finalWarnings.length > 0);

  if (wantJson) {
    console.log(JSON.stringify({
      enabled: true,
      designDir: config.roadmap.designDir,
      file: config.roadmap.file,
      ok: !failed,
      strict,
      itemCount: aggregated.items.length,
      problems: finalProblems,
      warnings: finalWarnings,
      archiveWarnings: finalArchiveWarnings,
    }, null, 2));
  } else {
    for (const item of aggregated.items) {
      console.log(`${item.execution.padEnd(4, '　')} ${item.id}（开放 · ${item.dispatchEligibility}）`);
    }
    for (const problem of finalProblems) console.log(`! ${problem.code}: ${problem.detail}`);
    for (const warning of finalWarnings) console.log(`~ ${warning.code}: ${warning.detail}`);
    for (const warning of finalArchiveWarnings) console.log(`~ ${warning.code}: ${warning.detail}`);
    if (finalProblems.length === 0 && finalWarnings.length === 0) {
      console.log(finalArchiveWarnings.length > 0
        ? `roadmap 机检通过（另有 ${finalArchiveWarnings.length} 条归档审计提示，不计入失败）`
        : 'roadmap 机检通过');
    }
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      console.error(`check_roadmap_error=${error.code ?? 'CHECK_ROADMAP_FAILED'}`);
      console.error(String(error.message ?? error));
      process.exitCode = 1;
    },
  );
}