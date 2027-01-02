// wake-drivers.mjs · 主动推送驱动白名单注册表（纯模块：只依赖 node:path，零项目 import、零 fs、零写副作用）
//
// 每个驱动对象冻结并提供：validateConfig / resolveEndpoint / buildArgv / forbiddenExtraArgRe /
// endpointUniquenessKey / probeCapabilities / precheckTarget。运行预检只调用 driver.precheckTarget，
// 不按策略字符串分支执行。

import path from 'node:path';

export const WAKE_THREAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const WAKE_FORBIDDEN_ARG_RE = /^(--thread|--message|-t|-m)(=|$)/i;
export const COMMAND_ARGV_THREAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const HOST_TEXT_RE = /^[^\s\u0000-\u001f\u007f-\u009f\u2028\u2029*]{1,255}$/;

export const WAKE_KIND_ORDER = Object.freeze([
  'session-wait',
  'codex-queue',
  'manual-pending',
  'command-argv',
]);

function configError(message) {
  const error = new Error(message);
  error.code = 'TEAMWORK_CONFIG_INVALID';
  return error;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolveExplicitEndpoint(wake) {
  return {
    endpoint: wake?.threadId ?? null,
    source: wake?.threadId ? 'config' : 'none',
  };
}

export function validateCommandArgvTemplate(rawTemplate, label = 'argvTemplate') {
  if (!Array.isArray(rawTemplate)) {
    throw configError(`${label} 必须是字符串数组`);
  }
  if (rawTemplate.length < 2 || rawTemplate.length > 24) {
    throw configError(`${label} 长度必须在 2..24 之间：${rawTemplate.length}`);
  }
  const normalized = [];
  let threadIdCount = 0;
  let messageCount = 0;
  for (const [index, item] of rawTemplate.entries()) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw configError(`${label}[${index}] 必须是非空字符串`);
    }
    if (item.length > 1024) {
      throw configError(`${label}[${index}] 长度不得超过 1024`);
    }
    if (/[\u0000\r\n]/.test(item)) {
      throw configError(`${label}[${index}] 不得含控制字符或换行`);
    }
    if (item === '--') {
      throw configError(`${label}[${index}] 不允许为 '--'`);
    }
    if (item.includes('{') || item.includes('}')) {
      if (item !== '{threadId}' && item !== '{message}') {
        throw configError(`${label}[${index}] 含花括号时必须是精确占位符 {threadId} 或 {message}：${item}`);
      }
    }
    if (item === '{threadId}') threadIdCount += 1;
    if (item === '{message}') messageCount += 1;
    normalized.push(item);
  }
  if (threadIdCount !== 1) {
    throw configError(`${label} 必须恰含 1 个 {threadId} 占位元素（当前 ${threadIdCount} 个）`);
  }
  if (messageCount !== 1) {
    throw configError(`${label} 必须恰含 1 个 {message} 占位元素（当前 ${messageCount} 个）`);
  }
  return normalized;
}

export function validateExtraArgsList(rawArgs, forbiddenRe, options = {}) {
  const {
    requireDashPrefix = false,
    forbidBraces = false,
    label = 'extraArgs',
  } = options ?? {};
  if (!Array.isArray(rawArgs)) {
    throw configError(`${label} 必须是字符串数组`);
  }
  const args = [];
  for (const [index, item] of rawArgs.entries()) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw configError(`${label}[${index}] 必须是非空字符串`);
    }
    if (/[\u0000\r\n]/.test(item)) {
      throw configError(`${label}[${index}] 不得含控制字符或换行`);
    }
    if (item === '--') {
      throw configError(`${label}[${index}] 不允许为 '--'`);
    }
    if (forbiddenRe && forbiddenRe.test(item)) {
      throw configError(`${label}[${index}] 不允许覆盖模板静态参数：${item}`);
    }
    if (requireDashPrefix && !item.startsWith('-')) {
      throw configError(`${label}[${index}] 必须以 '-' 开头（禁止裸位置参数追加）：${item}`);
    }
    if (forbidBraces && (item.includes('{') || item.includes('}'))) {
      throw configError(`${label}[${index}] 不得含花括号占位符：${item}`);
    }
    args.push(item);
  }
  return args;
}

export function validateCommandExtraArgs(rawArgs, forbiddenRe, options = {}) {
  return validateExtraArgsList(rawArgs, forbiddenRe, {
    requireDashPrefix: true,
    forbidBraces: true,
    ...(options ?? {}),
  });
}

function commandForbiddenExtraArgRe(wake) {
  const template = Array.isArray(wake?.argvTemplate) ? wake.argvTemplate : [];
  const prefixes = new Set();
  for (const item of template) {
    if (typeof item !== 'string') continue;
    if (!item.startsWith('-')) continue;
    if (item.includes('{') || item.includes('}')) continue;
    const eqIndex = item.indexOf('=');
    const prefix = eqIndex >= 0 ? item.slice(0, eqIndex) : item;
    if (prefix !== '') prefixes.add(prefix);
  }
  if (prefixes.size === 0) return /(?!)/;
  const escaped = [...prefixes]
    .sort((left, right) => right.length - left.length || left.localeCompare(right))
    .map(escapeRegExp);
  return new RegExp(`^(${escaped.join('|')})(=|$)`);
}

function validateCodexQueueWake(rawWake, role, where) {
  const kind = 'codex-queue';
  if (role !== 'executor' && role !== 'coordinator') {
    throw configError(`${where}：${kind} 仅允许 role=executor 或 coordinator`);
  }
  if (!isPlainObject(rawWake)) {
    throw configError(`${where} 必须是对象`);
  }
  if (typeof rawWake.threadId !== 'string' || !WAKE_THREAD_ID_RE.test(rawWake.threadId)) {
    throw configError(`${where}.threadId 必填且必须是合法 UUID：${rawWake.threadId}`);
  }
  if (rawWake.argvTemplate !== undefined) {
    throw configError(`${where}.argvTemplate 仅 command-argv 驱动允许，codex-queue 不支持该字段`);
  }
  const wake = { kind, threadId: rawWake.threadId.toLowerCase() };
  if (rawWake.binaryPath !== undefined && rawWake.binaryPath !== null) {
    if (typeof rawWake.binaryPath !== 'string') {
      throw configError(`${where}.binaryPath 必须是字符串`);
    }
    if (rawWake.binaryPath !== '') {
      const value = rawWake.binaryPath;
      if (/[\u0000-\u001f]/.test(value)) {
        throw configError(`${where}.binaryPath 不得含控制字符`);
      }
      const absolute = value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');
      if (!absolute) {
        throw configError(`${where}.binaryPath 必须是绝对路径（/、盘符或 UNC）：${value}`);
      }
      const lower = value.toLowerCase();
      if (lower.endsWith('.cmd') || lower.endsWith('.bat') || lower.endsWith('.ps1')) {
        throw configError(`${where}.binaryPath 不得指向脚本包装器（.cmd/.bat/.ps1）：${value}`);
      }
      wake.binaryPath = value;
    }
  }
  if (rawWake.extraArgs !== undefined && rawWake.extraArgs !== null) {
    if (!Array.isArray(rawWake.extraArgs)) {
      throw configError(`${where}.extraArgs 必须是字符串数组`);
    }
    const args = [];
    for (const [index, item] of rawWake.extraArgs.entries()) {
      if (typeof item !== 'string' || item === '' || item.includes('\0')) {
        throw configError(`${where}.extraArgs[${index}] 必须是非空且不含 \\0 的字符串`);
      }
      if (item === '--' || WAKE_FORBIDDEN_ARG_RE.test(item)) {
        throw configError(`${where}.extraArgs[${index}] 不允许覆盖 thread/message 参数：${item}`);
      }
      args.push(item);
    }
    if (args.length > 0) wake.extraArgs = args;
  }
  const timeoutMs = rawWake.timeoutMs === undefined ? 15000 : rawWake.timeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30000) {
    throw configError(`${where}.timeoutMs 必须是 [1000, 30000] 的整数：${rawWake.timeoutMs}`);
  }
  const minIntervalMs = rawWake.minIntervalMs === undefined ? 10000 : rawWake.minIntervalMs;
  if (!Number.isInteger(minIntervalMs) || minIntervalMs < 0 || minIntervalMs > 60000) {
    throw configError(`${where}.minIntervalMs 必须是 [0, 60000] 的整数：${rawWake.minIntervalMs}`);
  }
  wake.timeoutMs = timeoutMs;
  wake.minIntervalMs = minIntervalMs;
  return wake;
}

function validateCommandArgvWake(rawWake, role, where) {
  const kind = 'command-argv';
  if (role !== 'executor' && role !== 'coordinator') {
    throw configError(`${where}：${kind} 仅允许 role=executor 或 coordinator`);
  }
  if (!isPlainObject(rawWake)) {
    throw configError(`${where} 必须是对象`);
  }
  if (typeof rawWake.threadId !== 'string' || !COMMAND_ARGV_THREAD_ID_RE.test(rawWake.threadId)) {
    throw configError(`${where}.threadId 必填且须匹配 ${COMMAND_ARGV_THREAD_ID_RE}：${rawWake.threadId}`);
  }
  if (typeof rawWake.binaryPath !== 'string') {
    throw configError(`${where}.binaryPath 必填且必须是字符串`);
  }
  if (rawWake.binaryPath === '') {
    throw configError(`${where}.binaryPath 必填且不得为空串`);
  }
  const binaryValue = rawWake.binaryPath;
  if (/[\u0000-\u001f]/.test(binaryValue)) {
    throw configError(`${where}.binaryPath 不得含控制字符`);
  }
  const absolute = binaryValue.startsWith('/') || /^[A-Za-z]:[\\/]/.test(binaryValue) || binaryValue.startsWith('\\\\');
  if (!absolute) {
    throw configError(`${where}.binaryPath 必须是绝对路径（/、盘符或 UNC）：${binaryValue}`);
  }
  const lower = binaryValue.toLowerCase();
  if (lower.endsWith('.cmd') || lower.endsWith('.bat') || lower.endsWith('.ps1')) {
    throw configError(`${where}.binaryPath 不得指向脚本包装器（.cmd/.bat/.ps1）：${binaryValue}`);
  }
  const argvTemplate = validateCommandArgvTemplate(rawWake.argvTemplate, `${where}.argvTemplate`);
  const wake = { kind, threadId: rawWake.threadId, binaryPath: binaryValue, argvTemplate };
  if (rawWake.extraArgs !== undefined && rawWake.extraArgs !== null) {
    const forbiddenRe = commandForbiddenExtraArgRe({ argvTemplate });
    const args = validateCommandExtraArgs(rawWake.extraArgs, forbiddenRe, { label: `${where}.extraArgs` });
    if (args.length > 0) wake.extraArgs = args;
  }
  const timeoutMs = rawWake.timeoutMs === undefined ? 15000 : rawWake.timeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30000) {
    throw configError(`${where}.timeoutMs 必须是 [1000, 30000] 的整数：${rawWake.timeoutMs}`);
  }
  const minIntervalMs = rawWake.minIntervalMs === undefined ? 10000 : rawWake.minIntervalMs;
  if (!Number.isInteger(minIntervalMs) || minIntervalMs < 0 || minIntervalMs > 60000) {
    throw configError(`${where}.minIntervalMs 必须是 [0, 60000] 的整数：${rawWake.minIntervalMs}`);
  }
  wake.timeoutMs = timeoutMs;
  wake.minIntervalMs = minIntervalMs;
  return wake;
}

const CODEX_QUEUE_CAPABILITIES = Object.freeze({
  driver: 'codex-queue',
  kind: 'codex-queue',
  category: 'push',
  targetCheck: 'filesystem-exact',
  endpointFormatLabel: 'uuid',
  requiresExplicitBinaryPath: false,
  requiresSelfReportEndpoint: true,
  supportsLocalEndpointPrecheck: true,
  verifiedEvidence: 'SGXMB 19/19 queue 实证（feedback-v0.5.0）',
});

const COMMAND_ARGV_CAPABILITIES = Object.freeze({
  driver: 'command-argv',
  kind: 'command-argv',
  category: 'push',
  targetCheck: 'format-only',
  endpointFormatLabel: 'token',
  requiresExplicitBinaryPath: true,
  requiresSelfReportEndpoint: true,
  supportsLocalEndpointPrecheck: false,
  verifiedEvidence: '通用受控模板适配层（端点存在性未做文件系统核验）',
});

const CODEX_QUEUE_DRIVER = Object.freeze({
  id: 'codex-queue',
  kind: 'codex-queue',
  category: 'push',
  waitExpected: false,
  backend: 'codex-queue',
  binaryStrategy: 'codex',
  precheckStrategy: 'codex-thread',
  endpointFormatLabel: 'uuid',
  validateConfig: validateCodexQueueWake,
  resolveEndpoint: resolveExplicitEndpoint,
  buildArgv(wake, pointerText) {
    return [
      'queue',
      '--thread',
      wake.threadId,
      '--message',
      pointerText,
      ...(Array.isArray(wake?.extraArgs) ? wake.extraArgs : []),
    ];
  },
  forbiddenExtraArgRe() {
    return /^(--thread|--message|-t|-m)(=|$)/i;
  },
  endpointUniquenessKey(wake) {
    return `codex:${wake?.threadId}`;
  },
  probeCapabilities() {
    return CODEX_QUEUE_CAPABILITIES;
  },
  precheckTarget(wake, options = {}, runtime) {
    const resolved = runtime.resolveCodexBinary({
      wake: wake ?? {},
      env: options.env,
      homeDir: options.homeDir,
      platform: options.platform,
      arch: options.arch,
      fsImpl: options.fsImpl,
    });
    const thread = runtime.precheckCodexThread({
      threadId: String(wake?.threadId ?? '').toLowerCase(),
      env: options.env,
      homeDir: options.homeDir,
      fsImpl: options.fsImpl,
    });
    const binaryOk = resolved?.ok === true && typeof resolved?.path === 'string';
    const threadOk = thread?.found === true;
    const errorCode = !binaryOk ? 'WAKE_BINARY_NOT_FOUND' : (!threadOk ? 'WAKE_THREAD_NOT_FOUND' : null);
    return {
      binaryOk,
      threadOk,
      binaryPath: binaryOk ? resolved.path : null,
      resolved: resolved ?? { ok: false, path: null, tried: [] },
      thread: thread ?? { found: false, via: null, checked: [] },
      errorCode,
      driverId: 'codex-queue',
      targetCheck: 'filesystem-exact',
    };
  },
});

const COMMAND_ARGV_DRIVER = Object.freeze({
  id: 'command-argv',
  kind: 'command-argv',
  category: 'push',
  waitExpected: false,
  backend: 'command-argv',
  binaryStrategy: 'explicit',
  precheckStrategy: 'format-only',
  endpointFormatLabel: 'token',
  validateConfig: validateCommandArgvWake,
  resolveEndpoint: resolveExplicitEndpoint,
  buildArgv(wake, pointerText) {
    const template = Array.isArray(wake?.argvTemplate) ? wake.argvTemplate : [];
    return template
      .map((item) => {
        if (item === '{threadId}') return wake.threadId;
        if (item === '{message}') return pointerText;
        return item;
      })
      .concat(Array.isArray(wake?.extraArgs) ? wake.extraArgs : []);
  },
  forbiddenExtraArgRe(wake) {
    return commandForbiddenExtraArgRe(wake);
  },
  endpointUniquenessKey(wake, options = {}) {
    const platform = options.platform ?? process.platform;
    const pathApi = platform === 'win32' ? path.win32 : path.posix;
    const resolvedBinary = pathApi.resolve(String(wake?.binaryPath ?? '')).replace(/\\/g, '/');
    const normalizedBinary = platform === 'win32' ? resolvedBinary.toLowerCase() : resolvedBinary;
    return `cmd:${normalizedBinary}\n${wake?.threadId}`;
  },
  probeCapabilities() {
    return COMMAND_ARGV_CAPABILITIES;
  },
  precheckTarget(wake, options = {}, runtime) {
    const resolved = runtime.resolveExplicitBinary({
      wake: wake ?? {},
      fsImpl: options.fsImpl,
      platform: options.platform,
    });
    const safeResolved = resolved && typeof resolved === 'object'
      ? resolved
      : { ok: false, path: null, tried: [], reason: 'binaryPath 不可用' };
    const binaryOk = safeResolved.ok === true && typeof safeResolved.path === 'string';
    const binaryPath = binaryOk ? safeResolved.path : null;
    const threadIdFormatOk = typeof wake?.threadId === 'string'
      && COMMAND_ARGV_THREAD_ID_RE.test(wake.threadId);
    let shapeOk = true;
    try {
      const template = validateCommandArgvTemplate(wake?.argvTemplate);
      if (wake?.extraArgs !== undefined && wake?.extraArgs !== null) {
        const forbiddenRe = commandForbiddenExtraArgRe({ argvTemplate: template });
        validateCommandExtraArgs(wake.extraArgs, forbiddenRe);
      }
    } catch (error) {
      if (error?.code === 'TEAMWORK_CONFIG_INVALID') shapeOk = false;
      else throw error;
    }
    const threadOk = threadIdFormatOk && shapeOk;
    const errorCode = !binaryOk
      ? 'WAKE_BINARY_NOT_FOUND'
      : (!threadIdFormatOk
        ? 'WAKE_THREAD_NOT_FOUND'
        : (!shapeOk ? 'WAKE_NOT_CONFIGURED' : null));
    const thread = threadOk
      ? { found: true, via: 'format-only', targetCheck: 'format-only', checked: [] }
      : {
        found: false,
        via: null,
        targetCheck: 'format-only',
        reason: !threadIdFormatOk ? 'threadId-invalid' : 'config-shape-invalid',
        checked: [],
      };
    return {
      binaryOk,
      threadOk,
      binaryPath,
      resolved: safeResolved,
      thread,
      errorCode,
      driverId: 'command-argv',
      targetCheck: 'format-only',
    };
  },
});

export const WAKE_DRIVERS = Object.freeze({
  'codex-queue': CODEX_QUEUE_DRIVER,
  'command-argv': COMMAND_ARGV_DRIVER,
});

export function getWakeDriverForKind(kind) {
  if (typeof kind !== 'string' || !Object.prototype.hasOwnProperty.call(WAKE_DRIVERS, kind)) {
    return null;
  }
  return WAKE_DRIVERS[kind];
}

export function evaluateLayerSwitchBlockers(input = {}) {
  const {
    currentCategory,
    targetCategory,
    targetWaitExpected,
    wakeRecords = [],
    recordsUnreadableCount = 0,
    waitPresences = [],
    agent,
    mode = 'task',
    timeoutMs = 15000,
    inflightGraceMs = 15000,
    now = Date.now(),
  } = input ?? {};
  const blockers = [];
  const pushRelated = currentCategory === 'push' || targetCategory === 'push';
  if (pushRelated && Number(recordsUnreadableCount) > 0) {
    blockers.push('WAKE_SWITCH_RECORDS_UNREADABLE');
  }
  if (pushRelated && Array.isArray(wakeRecords) && wakeRecords.some((record) => record
    && record.status === 'inflight'
    && record.agent === agent
    && record.mode === mode
    && Number.isFinite(record.spawnAt)
    && now - record.spawnAt <= timeoutMs + inflightGraceMs)) {
    blockers.push('WAKE_SWITCH_INFLIGHT_PUSH');
  }
  if (targetWaitExpected === false && Array.isArray(waitPresences) && waitPresences.some((presence) => presence
    && presence.mode === mode
    && presence.agent === agent
    && (presence.alive === true || presence.pidAlive === true))) {
    blockers.push('WAKE_SWITCH_ALIVE_WAIT');
  }
  return [...new Set(blockers)];
}

export function normalizeComparableWake(wakeLike) {
  const kind = isPlainObject(wakeLike) && wakeLike.kind !== undefined
    ? wakeLike.kind
    : 'session-wait';
  const driver = getWakeDriverForKind(kind);
  if (!driver) return { kind };
  return driver.validateConfig(wakeLike ?? { kind }, 'executor', 'compare');
}
