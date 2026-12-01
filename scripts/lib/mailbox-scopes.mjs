// mailbox-scopes.mjs · 信箱域目录解析（唯一实现：chain-status / check-roadmap / roadmap-status 共用）
//
// 语义（与 chain-status --mailbox-root / --machine 完全一致）：
//   baseRoot = --mailbox-root 覆盖 ?? 主仓根 ?? 当前目录
//   --mailbox-root X 语义：X = 信箱父目录（含 mailboxDir 层）；联邦模式自动下钻 X/<machineId>
//   缺省：<baseRoot>/<mailboxScopeDir(config, machine)>
//   --machine 过滤单个机器域；未知域返回 unknownMachine 文案（调用方决定错误码与退出码）。
import path from 'node:path';

import { machinesOf, mailboxScopeDir } from './teamwork-config.mjs';

/**
 * @returns {{scopes: Array<{machine: object, dir: string}>}|{scopes: null, unknownMachine: string}}
 */
export function resolveMailboxScopes(config, options = {}) {
  const baseRoot = options.mailboxRoot ?? options.mainRoot ?? process.cwd();
  const machines = machinesOf(config);
  const selected = options.onlyMachine
    ? machines.filter((machine) => machine.id === options.onlyMachine)
    : machines;
  if (options.onlyMachine && selected.length === 0) {
    return {
      scopes: null,
      unknownMachine: `没有机器域：${options.onlyMachine}（可选：${machines.map((machine) => machine.id ?? '本机').join(', ')}）`,
    };
  }
  const scopes = selected.map((machine) => ({
    machine,
    dir: path.resolve(options.mailboxRoot
      ? path.join(baseRoot, machine.id ?? '')
      : path.join(baseRoot, mailboxScopeDir(config, machine))),
  }));
  return { scopes };
}