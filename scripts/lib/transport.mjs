// transport.mjs · 轻量收信（fetch + 比对 + 按需快进）
//
// 语义：git fetch 只进对象库 → 比对 HEAD 与 @{upstream}——
//   无变化：零动作，不碰工作区（常态成本 = 一次 fetch 协商）；
//   有变化：仅当可快进才 merge --ff-only @{upstream}（不产生合并提交、不换基）；
//   不可快进（本地有私有提交）：不 merge，报告 diverged，由人处理。
// 可选 watchPaths（如 ["delegations/","agentTeamWork/"]）：快进后列出这些路径下
// 变更的文件（委派动态/他机信箱进展提示），不影响 merge 决策。
//
// 失败（无 upstream、网络失败、非快进）一律返回结构化结果，不抛异常——
// 调用方（mailbox-watch 主脑收信）降级为警告继续扫描。
import { spawn, spawnSync } from 'node:child_process';

// 网络黑洞/凭据提示导致的 git 挂起不得让常驻 watcher 永久阻塞（R9 P2）：
// 超时即杀进程并走既有失败降级路径（记警告、下轮重试）。
const GIT_TIMEOUT_MS = 120_000;

function git(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
    timeout: GIT_TIMEOUT_MS,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return {
    ok: !result.error && result.status === 0,
    stdout: (result.stdout ?? '').trim(),
    detail: result.error?.message ?? result.stderr?.trim() ?? `exit=${result.status}`,
  };
}

/**
 * @param {string} mainRoot 主仓根目录
 * @param {object} options
 *   watchPaths  关注路径前缀（仓库相对），快进后报告这些路径的变更文件
 *   fetchArgs   fetch 附加参数（默认 ['--quiet','--no-tags']）
 * @returns {{status:'up-to-date'|'updated'|'diverged'|'failed',
 *            behind:number, merged:boolean, changedFiles:string[],
 *            watchedChanges:string[], detail?:string}}
 */
export function fetchAndSync(mainRoot, options = {}) {
  const watchPaths = options.watchPaths ?? [];
  const fetchArgs = options.fetchArgs ?? ['--quiet', '--no-tags'];

  const upstream = git(mainRoot, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  if (!upstream.ok) {
    return { status: 'failed', behind: 0, merged: false, changedFiles: [], watchedChanges: [], detail: `无 upstream：${upstream.detail}` };
  }
  const fetched = git(mainRoot, ['fetch', ...fetchArgs]);
  if (!fetched.ok) {
    return { status: 'failed', behind: 0, merged: false, changedFiles: [], watchedChanges: [], detail: `fetch 失败：${fetched.detail}` };
  }
  const behindRaw = git(mainRoot, ['rev-list', '--count', 'HEAD..@{upstream}']);
  if (!behindRaw.ok) {
    return { status: 'failed', behind: 0, merged: false, changedFiles: [], watchedChanges: [], detail: `比对失败：${behindRaw.detail}` };
  }
  if (!/^\d+$/.test(behindRaw.stdout)) {
    // 计数输出异常（空/非数字）不得当作「有更新」盲目合并——显式失败下一轮重试
    return { status: 'failed', behind: 0, merged: false, changedFiles: [], watchedChanges: [], detail: `比对输出异常：${behindRaw.stdout}` };
  }
  const behind = Number(behindRaw.stdout);
  if (behind === 0) {
    return { status: 'up-to-date', behind, merged: false, changedFiles: [], watchedChanges: [] };
  }
  const before = git(mainRoot, ['rev-parse', 'HEAD']).stdout;
  const merged = git(mainRoot, ['merge', '--ff-only', '@{upstream}']);
  if (!merged.ok) {
    // 区分「工作区脏」与「提交分叉」：处理路径完全不同，不得混报（P2-6）
    const dirty = /local changes|overwritten by merge|untracked working tree files|would be overwritten/i.test(merged.detail);
    return {
      status: dirty ? 'dirty-worktree' : 'diverged',
      behind,
      merged: false,
      changedFiles: [],
      watchedChanges: [],
      detail: merged.detail,
    };
  }
  const changed = git(mainRoot, ['diff', '--name-only', `${before}..HEAD`]);
  const changedFiles = changed.ok ? changed.stdout.split(/\r?\n/).filter(Boolean) : [];
  const watchedChanges = changedFiles.filter((file) =>
    watchPaths.some((prefix) => file.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`) || file === prefix));
  return { status: 'updated', behind, merged: true, changedFiles, watchedChanges };
}

function gitAsync(cwd, args, signal) {
  return new Promise((resolve) => {
    const child = spawn('git', args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      windowsHide: true,
      signal,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let forceTimer = null;
    const clearTimers = () => {
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      forceTimer = setTimeout(() => child.kill('SIGKILL'), 1000);
    }, GIT_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => { stdout = `${stdout}${chunk}`.slice(0, 10 * 1024 * 1024); });
    child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-10 * 1024 * 1024); });
    child.on('error', (error) => {
      clearTimers();
      resolve({ ok: false, stdout: '', detail: error.message });
    });
    child.on('close', (status) => {
      clearTimers();
      resolve({
        ok: !timedOut && status === 0,
        stdout: stdout.trim(),
        detail: timedOut ? 'git-timeout' : stderr.trim() || `exit=${status}`,
      });
    });
  });
}

/** 异步可取消收信；watcher 在等待网络时可继续扫描本地信箱。 */
export function fetchAndSyncAsync(mainRoot, options = {}) {
  const controller = new AbortController();
  const signal = controller.signal;
  const watchPaths = options.watchPaths ?? [];
  const fetchArgs = options.fetchArgs ?? ['--quiet', '--no-tags'];
  let mergeStarted = false;
  let cancelRequested = false;
  const promise = (async () => {
    const failed = (detail) => ({
      status: signal.aborted ? 'cancelled' : 'failed',
      behind: 0, merged: false, changedFiles: [], watchedChanges: [], detail,
    });
    const upstream = await gitAsync(mainRoot, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], signal);
    if (!upstream.ok) return failed(`无 upstream：${upstream.detail}`);
    const fetched = await gitAsync(mainRoot, ['fetch', ...fetchArgs], signal);
    if (!fetched.ok) return failed(`fetch 失败：${fetched.detail}`);
    const behindRaw = await gitAsync(mainRoot, ['rev-list', '--count', 'HEAD..@{upstream}'], signal);
    if (!behindRaw.ok) return failed(`比对失败：${behindRaw.detail}`);
    if (!/^\d+$/.test(behindRaw.stdout)) return failed(`比对输出异常：${behindRaw.stdout}`);
    const behind = Number(behindRaw.stdout);
    if (behind === 0) return { status: 'up-to-date', behind, merged: false, changedFiles: [], watchedChanges: [] };
    const beforeResult = await gitAsync(mainRoot, ['rev-parse', 'HEAD'], signal);
    if (!beforeResult.ok) return failed(`HEAD 读取失败：${beforeResult.detail}`);
    mergeStarted = true;
    const merged = await gitAsync(mainRoot, ['merge', '--ff-only', '@{upstream}'], signal);
    mergeStarted = false;
    if (cancelRequested) {
      return { status: 'cancelled', behind, merged: true, changedFiles: [], watchedChanges: [] };
    }
    if (!merged.ok) {
      if (signal.aborted) return failed(merged.detail);
      const dirty = /local changes|overwritten by merge|untracked working tree files|would be overwritten/i.test(merged.detail);
      return {
        status: dirty ? 'dirty-worktree' : 'diverged', behind, merged: false,
        changedFiles: [], watchedChanges: [], detail: merged.detail,
      };
    }
    const changed = await gitAsync(mainRoot, ['diff', '--name-only', `${beforeResult.stdout}..HEAD`], signal);
    const changedFiles = changed.ok ? changed.stdout.split(/\r?\n/).filter(Boolean) : [];
    const watchedChanges = changedFiles.filter((file) =>
      watchPaths.some((prefix) => file.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`) || file === prefix));
    return { status: 'updated', behind, merged: true, changedFiles, watchedChanges };
  })();
  promise.cancel = () => {
    if (mergeStarted) cancelRequested = true;
    else controller.abort();
  };
  return promise;
}

/** 收信结果的一行摘要（watcher 日志用）。 */
export function formatSyncResult(result) {
  if (result.status === 'up-to-date' || result.status === 'cancelled') return null; // 常态静默
  if (result.status === 'updated') {
    const watched = result.watchedChanges.length > 0
      ? `；关注路径变更：${result.watchedChanges.join(', ')}`
      : '';
    return `pull_sync=updated behind=${result.behind} changed=${result.changedFiles.length}${watched}`;
  }
  return `pull_warning=${result.status}${result.detail ? `：${result.detail}` : ''}（本轮用本地快照，下一轮重试）`;
}
