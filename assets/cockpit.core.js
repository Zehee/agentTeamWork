/* cockpit.core.js · 驾驶舱数据层（经典脚本，零依赖，无持久化）
 * 对外：window.COCKPIT.core
 * 说明：不写 DOM（仅 fixture 模式按契约显示 #fixtureBanner）、不写 localStorage/IndexedDB。
 */
(function () {
  'use strict';

  var win = typeof window !== 'undefined' ? window : globalThis;
  win.COCKPIT = win.COCKPIT || {};

  var TOKEN_KEY = 'atw.cockpit.token';
  var FETCH_TIMEOUT_MS = 8000;
  var MIN_RETRY_MS = 500;
  var MAX_FRAMES = 50;
  var DEFAULT_INTERVAL_MS = 15000;
  var OFFLINE_RETRY_MS = 2000;
  var FIXTURE_INTERVAL_MS = 2500;
  var FIXTURE_BOOT_ID = 'b7c1e2a4-6d3f-4a58-9c0e-1f2a3b4c5d6e';
  var FIXTURE_MAIN_ROOT = 'D:/workspace/agentTeamWork';

  /* ------------------------------------------------------------------ */
  /* 基础工具                                                            */
  /* ------------------------------------------------------------------ */

  function iso(ms) {
    return new Date(ms).toISOString();
  }

  function hashOf(seed) {
    var base = String(seed).replace(/[^0-9a-fA-F]/g, '') || 'deadbeef';
    var out = '';
    while (out.length < 64) out += base;
    return out.slice(0, 64);
  }

  function makeError(code, message, extra) {
    var err = new Error(message || code);
    err.code = code || 'COCKPIT_ERROR';
    if (extra) {
      for (var k in extra) {
        if (Object.prototype.hasOwnProperty.call(extra, k)) err[k] = extra[k];
      }
    }
    return err;
  }

  function normalizeError(err, fallbackCode) {
    if (err && typeof err === 'object' && err.code && err.message) return err;
    var message = err && err.message ? String(err.message) : String(err == null ? fallbackCode : err);
    var out = new Error(message);
    out.code = (err && err.code) ? String(err.code) : (fallbackCode || 'COCKPIT_ERROR');
    if (err && err.name) out.name = err.name;
    return out;
  }

  function fetchFn() {
    if (win && typeof win.fetch === 'function') return win.fetch.bind(win);
    if (typeof fetch === 'function') return fetch;
    return null;
  }

  function AbortCtor() {
    if (win && typeof win.AbortController === 'function') return win.AbortController;
    if (typeof AbortController === 'function') return AbortController;
    return null;
  }

  function timerSet(fn, ms) {
    if (win && typeof win.setTimeout === 'function') return win.setTimeout(fn, ms);
    return setTimeout(fn, ms);
  }

  function timerClear(id) {
    if (id == null) return;
    if (win && typeof win.clearTimeout === 'function') win.clearTimeout(id);
    else clearTimeout(id);
  }

  function unrefTimer(id) {
    try {
      if (id && typeof id === 'object' && typeof id.unref === 'function') id.unref();
    } catch (e) { /* ignore */ }
  }

  /* ------------------------------------------------------------------ */
  /* 对外状态与事件总线                                                   */
  /* ------------------------------------------------------------------ */

  var state = {
    phase: 'booting',
    snapshot: null,
    lastFrameId: null,
    frames: [],
    lastSuccessAt: null,
    retryAfterMs: null,
    nextPollAt: null,
    paused: false
  };

  var listenerNames = ['frame', 'events', 'status', 'error'];
  var listeners = { frame: [], events: [], status: [], error: [] };

  function on(evt, fn) {
    if (typeof fn !== 'function' || listenerNames.indexOf(evt) === -1) return function () {};
    var list = listeners[evt];
    if (list.indexOf(fn) === -1) list.push(fn);
    return function () { off(evt, fn); };
  }

  function off(evt, fn) {
    if (listenerNames.indexOf(evt) === -1) return;
    var list = listeners[evt];
    var idx = list.indexOf(fn);
    if (idx !== -1) list.splice(idx, 1);
  }

  function emit(evt, payload) {
    var list = listeners[evt];
    if (!list || list.length === 0) return;
    var copy = list.slice();
    for (var i = 0; i < copy.length; i += 1) {
      try {
        copy[i](payload);
      } catch (e) {
        /* 监听器异常不得冒泡为未捕获异常 */
      }
    }
  }

  function emitError(err) {
    var e = normalizeError(err, 'COCKPIT_ERROR');
    emit('error', e);
  }

  function setPhase(phase, detail) {
    state.phase = phase;
    emit('status', { phase: phase, detail: detail == null ? null : String(detail) });
  }

  /* ------------------------------------------------------------------ */
  /* 凭据（sessionStorage）                                               */
  /* ------------------------------------------------------------------ */

  var tokenValue = null;

  function storage() {
    try {
      if (win && win.sessionStorage) return win.sessionStorage;
    } catch (e) { /* ignore */ }
    try {
      if (typeof sessionStorage !== 'undefined') return sessionStorage;
    } catch (e2) { /* ignore */ }
    return null;
  }

  function storageGet(key) {
    try {
      var s = storage();
      return s ? s.getItem(key) : null;
    } catch (e) {
      return null;
    }
  }

  function storageSet(key, value) {
    try {
      var s = storage();
      if (s) s.setItem(key, value);
    } catch (e) { /* ignore */ }
  }

  function storageRemove(key) {
    try {
      var s = storage();
      if (s) s.removeItem(key);
    } catch (e) { /* ignore */ }
  }

  function setToken(t) {
    if (typeof t !== 'string' || t.length === 0) {
      clearToken();
      return;
    }
    tokenValue = t;
    storageSet(TOKEN_KEY, t);
  }

  function clearToken() {
    tokenValue = null;
    storageRemove(TOKEN_KEY);
  }

  /* ------------------------------------------------------------------ */
  /* 运行态变量                                                           */
  /* ------------------------------------------------------------------ */

  var active = false;
  var runId = 0;
  var pollTimer = null;
  var autoStartTimer = null;
  var activeControllers = [];
  var lastBootId = null;
  var lastHealthState = null;
  var lifecycleRegistered = false;
  var fixtureMode = false;
  var fixtureStep = 0;
  var fixtureStartMs = 0;
  var fixtureLastCapturedAt = null;
  var fixtureBaseFrameId = 0;

  function clearPollTimer() {
    if (pollTimer != null) {
      timerClear(pollTimer);
      pollTimer = null;
    }
  }

  function clearAutoTimer() {
    if (autoStartTimer != null) {
      timerClear(autoStartTimer);
      autoStartTimer = null;
    }
  }

  function abortActiveControllers() {
    var list = activeControllers.slice();
    activeControllers = [];
    for (var i = 0; i < list.length; i += 1) {
      try { list[i].abort(); } catch (e) { /* ignore */ }
    }
  }

  /* ------------------------------------------------------------------ */
  /* URL / hash 解析                                                      */
  /* ------------------------------------------------------------------ */

  function isFixtureConfigured() {
    var search = '';
    try { search = String((win.location && win.location.search) || ''); } catch (e) { return false; }
    return /(?:^|[?&])fixture=1(?:&|$)/.test(search);
  }

  function readBootstrapCode() {
    var hash = '';
    try { hash = String((win.location && win.location.hash) || ''); } catch (e) { return null; }
    if (hash.charAt(0) === '#') hash = hash.slice(1);
    if (!hash) return null;
    var parts = hash.split('&');
    for (var i = 0; i < parts.length; i += 1) {
      var part = parts[i];
      var idx = part.indexOf('=');
      var key = idx >= 0 ? part.slice(0, idx) : part;
      if (key !== 'bootstrap') continue;
      var raw = idx >= 0 ? part.slice(idx + 1) : '';
      if (!raw) return null;
      try { return decodeURIComponent(raw.replace(/\+/g, ' ')); } catch (e) { return raw; }
    }
    return null;
  }

  function stripBootstrapHash() {
    try {
      var h = win && win.history;
      if (h && typeof h.replaceState === 'function') h.replaceState(null, '', '/');
    } catch (e) { /* ignore */ }
  }

  /* ------------------------------------------------------------------ */
  /* HTTP 封装                                                            */
  /* ------------------------------------------------------------------ */

  function authHeaders(extra) {
    var headers = {};
    if (extra) {
      for (var k in extra) {
        if (Object.prototype.hasOwnProperty.call(extra, k)) headers[k] = extra[k];
      }
    }
    if (tokenValue) headers.Authorization = 'Bearer ' + tokenValue;
    return headers;
  }

  function fetchWithTimeout(url, init, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var f = fetchFn();
      if (!f) {
        reject(makeError('FETCH_UNAVAILABLE', '当前环境没有 fetch'));
        return;
      }
      var controller = null;
      var Ctor = AbortCtor();
      if (Ctor) {
        try { controller = new Ctor(); } catch (e) { controller = null; }
      }
      var opts = { cache: 'no-store', credentials: 'same-origin' };
      if (init) {
        for (var k in init) {
          if (Object.prototype.hasOwnProperty.call(init, k)) opts[k] = init[k];
        }
      }
      if (controller) {
        opts.signal = controller.signal;
        activeControllers.push(controller);
      }

      var settled = false;
      var timer = timerSet(function () {
        if (settled) return;
        var err = makeError('ETIMEDOUT', '请求超时（' + timeoutMs + 'ms）');
        finish(reject, err);
        if (controller) {
          try { controller.abort(); } catch (e) { /* ignore */ }
        }
      }, timeoutMs);
      unrefTimer(timer);

      function finish(settle, value) {
        if (settled) return;
        settled = true;
        timerClear(timer);
        if (controller) {
          var pos = activeControllers.indexOf(controller);
          if (pos !== -1) activeControllers.splice(pos, 1);
        }
        settle(value);
      }

      if (controller) {
        var origAbort = function () {
          var err = makeError('ABORTED', '请求已中止');
          finish(reject, err);
        };
        // 超时计时器已负责 abort 前先 reject；这里在 abort 触发时兜底，避免悬挂
        try {
          if (controller.signal && typeof controller.signal.addEventListener === 'function') {
            controller.signal.addEventListener('abort', origAbort, { once: true });
          }
        } catch (e) { /* ignore */ }
      }

      var p;
      try {
        p = f(url, opts);
      } catch (err) {
        finish(reject, err);
        return;
      }
      Promise.resolve(p).then(function (res) {
        finish(resolve, res);
      }, function (err) {
        finish(reject, err);
      });
    });
  }

  function readJsonResponse(res) {
    try {
      if (!res || typeof res.json !== 'function') {
        return Promise.reject(makeError('BAD_RESPONSE', '响应缺少 json()'));
      }
      return Promise.resolve(res.json());
    } catch (e) {
      return Promise.reject(e);
    }
  }

  function readTextResponse(res) {
    try {
      if (!res || typeof res.text !== 'function') {
        return Promise.reject(makeError('BAD_RESPONSE', '响应缺少 text()'));
      }
      return Promise.resolve(res.text());
    } catch (e) {
      return Promise.reject(e);
    }
  }

  /* ------------------------------------------------------------------ */
  /* 认证：bootstrap code 兑换会话令牌                                    */
  /* ------------------------------------------------------------------ */

  function exchangeBootstrap(code) {
    return fetchWithTimeout('/api/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: code })
    }, FETCH_TIMEOUT_MS).then(function (res) {
      if (!res) throw makeError('BAD_RESPONSE', '会话兑换空响应');
      if (!res.ok) throw makeError('BOOTSTRAP_FAILED', '一次性凭据兑换失败（HTTP ' + res.status + '）');
      return readJsonResponse(res);
    }).then(function (data) {
      if (!data || typeof data.token !== 'string' || data.token.length === 0) {
        throw makeError('BAD_RESPONSE', '会话兑换响应缺少 token');
      }
      setToken(data.token);
      stripBootstrapHash();
      return data.token;
    });
  }

  function handleUnauthorized(detail) {
    clearPollTimer();
    abortActiveControllers();
    active = false;
    runId += 1;
    clearToken();
    state.nextPollAt = null;
    lastHealthState = null;
    setPhase('auth', detail || '会话凭据失效，请重新经 launcher 打开');
    emitError(makeError('UNAUTHORIZED', 'HTTP 401：会话凭据无效或已过期，需要重新运行 launcher'));
  }

  /* ------------------------------------------------------------------ */
  /* 快照接收 / 帧去重                                                    */
  /* ------------------------------------------------------------------ */

  function applySnapshot(snap, now) {
    var frameId = (snap && typeof snap.frameId === 'number' && isFinite(snap.frameId)) ? snap.frameId : null;
    var bootId = (snap && typeof snap.bootId === 'string') ? snap.bootId : null;
    var sameBoot = lastBootId === null || bootId === lastBootId;
    var isFirst = state.lastFrameId === null || !sameBoot;

    if (!isFirst && sameBoot && frameId !== null && state.lastFrameId !== null && frameId <= state.lastFrameId) {
      state.lastSuccessAt = iso(now);
      return 'duplicate';
    }

    if (!sameBoot) {
      lastBootId = bootId;
      state.lastFrameId = null;
    } else if (lastBootId === null) {
      lastBootId = bootId;
    }

    var prev = state.snapshot;
    var events = Array.isArray(snap.events) ? snap.events : [];
    var capturedAt = (typeof snap.capturedAt === 'string' && snap.capturedAt)
      ? snap.capturedAt
      : iso(now);
    var since;
    if (prev && typeof prev.capturedAt === 'string' && prev.capturedAt) {
      since = prev.capturedAt;
    } else if (typeof snap.frameStartedAt === 'string' && snap.frameStartedAt) {
      since = snap.frameStartedAt;
    } else {
      since = capturedAt;
    }

    state.snapshot = snap;
    if (frameId !== null) state.lastFrameId = frameId;
    state.lastSuccessAt = iso(now);

    var rec = {
      frameId: frameId,
      capturedAt: capturedAt,
      since: since,
      events: events
    };
    state.frames.push(rec);
    if (state.frames.length > MAX_FRAMES) {
      state.frames.splice(0, state.frames.length - MAX_FRAMES);
    }

    emit('frame', {
      snapshot: snap,
      retryAfterMs: state.retryAfterMs,
      isFirstFrame: isFirst
    });
    emit('events', {
      frameId: frameId,
      capturedAt: capturedAt,
      since: since,
      events: events,
      isFirstFrame: isFirst
    });
    return 'accepted';
  }

  function intervalOf(snap) {
    if (snap && typeof snap.intervalMs === 'number' && isFinite(snap.intervalMs) && snap.intervalMs > 0) {
      return snap.intervalMs;
    }
    return DEFAULT_INTERVAL_MS;
  }

  function applyStateResponse(data) {
    var snap = data.snapshot;
    var now = Date.now();
    var retry = Number(data.retryAfterMs);
    if (!isFinite(retry) || retry <= 0) retry = intervalOf(snap);
    retry = Math.max(MIN_RETRY_MS, Math.round(retry));
    state.retryAfterMs = retry;

    var outcome = applySnapshot(snap, now);
    if (state.phase !== 'live') {
      setPhase('live', outcome === 'duplicate' ? '收到重复帧（已忽略）' : null);
    }
    return retry;
  }

  function handleOffline(run, err) {
    var e = normalizeError(err, 'STATE_REQUEST_FAILED');
    setPhase('offline', e.message);
    lastHealthState = null;
    emitError(e);
    var delay = (state.retryAfterMs != null && isFinite(state.retryAfterMs))
      ? state.retryAfterMs
      : OFFLINE_RETRY_MS;
    delay = Math.max(MIN_RETRY_MS, Math.min(delay, 10000));
    schedulePoll(run, delay);
  }

  /* ------------------------------------------------------------------ */
  /* 轮询                                                                */
  /* ------------------------------------------------------------------ */

  function schedulePoll(run, delay) {
    if (!active || run !== runId) return;
    clearPollTimer();
    var ms = Math.max(MIN_RETRY_MS, (isFinite(delay) ? Math.round(delay) : DEFAULT_INTERVAL_MS));
    state.nextPollAt = iso(Date.now() + ms);
    pollTimer = timerSet(function () {
      pollTimer = null;
      pollOnce(run);
    }, ms);
    unrefTimer(pollTimer);
  }

  function fetchState() {
    return fetchWithTimeout('/api/state', {
      method: 'GET',
      headers: authHeaders()
    }, FETCH_TIMEOUT_MS).then(function (res) {
      if (!res) throw makeError('BAD_RESPONSE', '空响应');
      if (res.status === 401) throw makeError('UNAUTHORIZED', '状态请求返回 401');
      if (!res.ok) throw makeError('HTTP_ERROR', '状态请求失败（HTTP ' + res.status + '）', { status: res.status });
      return readJsonResponse(res).then(function (data) {
        if (!data || typeof data !== 'object' || !data.snapshot || typeof data.snapshot !== 'object') {
          throw makeError('BAD_RESPONSE', '状态响应缺少 snapshot');
        }
        return data;
      }, function () {
        throw makeError('BAD_RESPONSE', '状态响应不是合法 JSON');
      });
    });
  }

  function fetchHealthForPoll(run) {
    return fetchWithTimeout('/api/health', {
      method: 'GET',
      headers: authHeaders()
    }, FETCH_TIMEOUT_MS).then(function (res) {
      if (!res) return null;
      if (res.status === 401) throw makeError('UNAUTHORIZED', '健康检查返回 401');
      if (!res.ok) return null;
      return readJsonResponse(res).then(function (data) { return data; }, function () { return null; });
    }).then(function (data) {
      if (!data || typeof data !== 'object') return;
      if (!active || run !== runId) return;
      var hs = data.state;
      if (hs === 'draining' || hs === 'closing') {
        if (lastHealthState !== hs) {
          lastHealthState = hs;
          emit('status', {
            phase: state.phase,
            detail: hs === 'draining'
              ? '服务状态 draining：正在排空并即将离线，请重新运行 launcher'
              : '服务状态 closing：正在关闭并即将离线，请重新运行 launcher'
          });
        }
      } else if (hs === 'ready') {
        lastHealthState = 'ready';
      }
    }, function (err) {
      if (err && err.code === 'UNAUTHORIZED') throw err;
      return null;
    });
  }

  function pollOnce(run) {
    if (!active || run !== runId) return;
    clearPollTimer();
    var nextDelay = DEFAULT_INTERVAL_MS;
    fetchState().then(function (data) {
      if (!active || run !== runId) return null;
      nextDelay = applyStateResponse(data);
      return fetchHealthForPoll(run);
    }).then(function () {
      if (!active || run !== runId) return;
      schedulePoll(run, nextDelay);
    }, function (err) {
      if (!active || run !== runId) return;
      if (err && err.code === 'UNAUTHORIZED') {
        handleUnauthorized('状态请求 401：会话凭据失效');
        return;
      }
      handleOffline(run, err);
    });
  }

  function beginPoll(run) {
    if (!active || run !== runId) return;
    pollOnce(run);
  }

  /* ------------------------------------------------------------------ */
  /* Fixture 数据                                                         */
  /* ------------------------------------------------------------------ */

  var FX_REV_A = hashOf('a1b2c3d4e5f60718293a4b5c6d7e8f90');
  var FX_REV_B = hashOf('b8c9d0e1f2a3b4c5d6e7f8091a2b3c4d');
  var FX_HASH_TASK = hashOf('c0ffee11');
  var FX_HASH_TASK_2 = hashOf('c0ffee22');
  var FX_HASH_REPORT = hashOf('fe ed fa ce');
  var FX_HASH_REPORT_2 = hashOf('de ad be ef');
  var FX_HASH_DELEGATION = hashOf('d3110a01');
  var FX_HASH_ROADMAP = hashOf('70ad0001');
  var FX_HEAD_NEKO_1 = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
  var FX_HEAD_NEKO_2 = 'c3d4e5f60718293a4b5c6d7e8f901234567890ab';
  var FX_HEAD_KUMO_1 = '11223344556677889900aabbccddeeff00112233';
  var FX_HEAD_KUMO_2 = 'ffeeddccbbaa0099887766554433221100aabbcc';

  function fxEntry(base, kind, round, revision, lifecycle, from, to, area) {
    var taskname = base + '-R' + round + 'v' + revision + (lifecycle === 'cancel_requested' ? '-cancel' : '');
    return {
      name: kind + '-' + taskname + '-' + from + '@' + to + '.md',
      kind: kind,
      base: base,
      taskname: taskname,
      round: round,
      revision: revision,
      lifecycle: lifecycle,
      from: from,
      to: to,
      area: area,
      roleProblems: []
    };
  }

  function fixtureChains(step) {
    var chains = [];

    chains.push({
      key: 'm1:alert-chain',
      sourceId: 'chain',
      machine: 'm1',
      base: 'alert-chain',
      coordinator: 'boss',
      currentRound: 1,
      currentRevision: 2,
      version: 'R1v2',
      status: '异常',
      assignee: 'neko',
      errors: ['当前版本 R1v2 已归档，但活跃区残留旧版本文件：task-alert-chain-R1v1-boss@neko.md'],
      archiveNotes: [],
      entries: [
        fxEntry('alert-chain', 'task', 1, 2, 'active', 'boss', 'neko', 'archived'),
        fxEntry('alert-chain', 'task', 1, 1, 'active', 'boss', 'neko', 'active'),
        fxEntry('alert-chain', 'report', 1, 1, 'active', 'neko', 'boss', 'archived')
      ]
    });

    chains.push({
      key: 'm1:cancel-race',
      sourceId: 'chain',
      machine: 'm1',
      base: 'cancel-race',
      coordinator: 'boss',
      currentRound: 2,
      currentRevision: 1,
      version: 'R2v1',
      status: '取消与报告竞争',
      assignee: 'neko',
      archiveNotes: [],
      entries: [
        fxEntry('cancel-race', 'task', 2, 1, 'cancel_requested', 'boss', 'neko', 'active'),
        fxEntry('cancel-race', 'task', 2, 1, 'active', 'boss', 'neko', 'active'),
        fxEntry('cancel-race', 'report', 2, 1, 'active', 'neko', 'boss', 'active'),
        fxEntry('cancel-race', 'task', 1, 1, 'active', 'boss', 'neko', 'archived'),
        fxEntry('cancel-race', 'report', 1, 1, 'active', 'neko', 'boss', 'archived')
      ]
    });

    chains.push({
      key: 'm1:review-flow',
      sourceId: 'chain',
      machine: 'm1',
      base: 'review-flow',
      coordinator: 'boss',
      currentRound: 2,
      currentRevision: 1,
      version: 'R2v1',
      status: step >= 4 ? '待复审·版本落后' : '待复审',
      assignee: 'kumo',
      archiveNotes: [],
      entries: [
        fxEntry('review-flow', 'task', 2, 1, 'active', 'boss', 'kumo', step >= 11 ? 'archived' : 'active'),
        fxEntry('review-flow', 'report', 2, 1, 'active', 'kumo', 'boss', 'active'),
        fxEntry('review-flow', 'task', 1, 1, 'active', 'boss', 'kumo', 'archived'),
        fxEntry('review-flow', 'report', 1, 1, 'active', 'kumo', 'boss', 'archived')
      ]
    });

    chains.push({
      key: 'm1:stale-flow',
      sourceId: 'chain',
      machine: 'm1',
      base: 'stale-flow',
      coordinator: 'boss',
      currentRound: 1,
      currentRevision: 2,
      version: 'R1v2',
      status: step >= 6 ? '返工中' : '待复审·版本落后',
      assignee: 'neko',
      archiveNotes: [],
      entries: [
        fxEntry('stale-flow', 'task', 1, 2, 'active', 'boss', 'neko', 'active'),
        fxEntry('stale-flow', 'report', 1, 1, 'active', 'neko', 'boss', 'active'),
        fxEntry('stale-flow', 'task', 1, 1, 'active', 'boss', 'neko', 'archived')
      ]
    });

    chains.push({
      key: 'm1:rework-flow',
      sourceId: 'chain',
      machine: 'm1',
      base: 'rework-flow',
      coordinator: 'boss',
      currentRound: 2,
      currentRevision: 1,
      version: 'R2v1',
      status: step >= 7 ? '待复审' : '返工中',
      assignee: step >= 7 ? 'kumo' : 'kumo',
      archiveNotes: [],
      entries: [
        fxEntry('rework-flow', 'task', 2, 1, 'active', 'boss', 'kumo', 'active'),
        fxEntry('rework-flow', 'report', 2, 1, 'active', 'kumo', 'boss', step >= 7 ? 'active' : 'archived'),
        fxEntry('rework-flow', 'task', 1, 1, 'active', 'boss', 'kumo', 'archived'),
        fxEntry('rework-flow', 'report', 1, 1, 'active', 'kumo', 'boss', 'archived')
      ]
    });

    var implAbnormal = step >= 5 && step < 11;
    var implChain = {
      key: 'm1:impl-flow',
      sourceId: 'chain',
      machine: 'm1',
      base: 'impl-flow',
      coordinator: 'boss',
      currentRound: 2,
      currentRevision: 1,
      version: 'R2v1',
      status: implAbnormal ? '异常' : '待实施',
      assignee: 'kumo',
      archiveNotes: [],
      entries: [
        fxEntry('impl-flow', 'task', 2, 1, 'active', 'boss', 'kumo', 'active'),
        fxEntry('impl-flow', 'task', 1, 1, 'active', 'boss', 'kumo', 'archived')
      ]
    };
    if (implAbnormal) implChain.errors = ['活跃区残留旧版本文件：task-impl-flow-R2v1-boss@kumo.md'];
    chains.push(implChain);

    chains.push({
      key: 'm2:cancel-pending',
      sourceId: 'chain',
      machine: 'm2',
      base: 'cancel-pending',
      coordinator: 'lead',
      currentRound: 2,
      currentRevision: 1,
      version: 'R2v1',
      status: '取消待确认',
      assignee: 'momo',
      archiveNotes: [],
      entries: [
        fxEntry('cancel-pending', 'task', 2, 1, 'cancel_requested', 'lead', 'momo', 'active'),
        fxEntry('cancel-pending', 'task', 2, 1, 'active', 'lead', 'momo', 'active'),
        fxEntry('cancel-pending', 'task', 1, 1, 'active', 'lead', 'momo', 'archived'),
        fxEntry('cancel-pending', 'report', 1, 1, 'active', 'momo', 'lead', 'archived')
      ]
    });

    chains.push({
      key: 'm2:archived-flow',
      sourceId: 'chain',
      machine: 'm2',
      base: 'archived-flow',
      coordinator: 'lead',
      currentRound: 1,
      currentRevision: 1,
      version: 'R1v1',
      status: '归档完成',
      archiveNotes: [],
      entries: [
        fxEntry('archived-flow', 'task', 1, 1, 'active', 'lead', 'sora', 'archived'),
        fxEntry('archived-flow', 'report', 1, 1, 'active', 'sora', 'lead', 'archived')
      ]
    });

    chains.push({
      key: 'm2:cancelled-flow',
      sourceId: 'chain',
      machine: 'm2',
      base: 'cancelled-flow',
      coordinator: 'lead',
      currentRound: 2,
      currentRevision: 1,
      version: 'R2v1',
      status: '已取消',
      assignee: 'sora',
      archiveNotes: [],
      entries: [
        fxEntry('cancelled-flow', 'task', 2, 1, 'cancel_requested', 'lead', 'sora', 'active'),
        fxEntry('cancelled-flow', 'report', 2, 1, 'cancel_requested', 'sora', 'lead', 'active'),
        fxEntry('cancelled-flow', 'task', 1, 1, 'active', 'lead', 'sora', 'archived'),
        fxEntry('cancelled-flow', 'report', 1, 1, 'active', 'sora', 'lead', 'archived')
      ]
    });

    if (step >= 1 && step < 9) {
      var newFlowEntries = [
        fxEntry('new-flow', 'task', 2, 1, 'active', 'lead', 'sora', 'active'),
        fxEntry('new-flow', 'task', 1, 1, 'active', 'lead', 'sora', 'archived')
      ];
      if (step >= 2) {
        newFlowEntries.splice(1, 0, fxEntry('new-flow', 'report', 2, 1, 'active', 'sora', 'lead', 'active'));
      }
      chains.push({
        key: 'm2:new-flow',
        sourceId: 'chain',
        machine: 'm2',
        base: 'new-flow',
        coordinator: 'lead',
        currentRound: 2,
        currentRevision: 1,
        version: 'R2v1',
        status: step >= 2 ? '待复审' : '待实施',
        assignee: 'sora',
        archiveNotes: [],
        entries: newFlowEntries
      });
    }

    return chains;
  }

  function chainByKey(chains, key) {
    for (var i = 0; i < chains.length; i += 1) {
      if (chains[i].key === key) return chains[i];
    }
    return null;
  }

  function chainSummary(chains, key, initiative, milestone, item) {
    var chain = chainByKey(chains, key);
    if (!chain) return null;
    return {
      machine: chain.machine,
      base: chain.base,
      status: chain.status,
      assignee: chain.assignee || null,
      active: true,
      coordinate: { initiative: initiative, milestone: milestone, item: item }
    };
  }

  function fixtureItems(step, chains) {
    function item(id, title, initiative, milestone, execution, eligibility, openQuestions, chainKeys) {
      var summaries = [];
      if (chainKeys) {
        for (var i = 0; i < chainKeys.length; i += 1) {
          var s = chainSummary(chains, chainKeys[i], initiative, milestone, id);
          if (s) summaries.push(s);
        }
      }
      return {
        key: id,
        sourceId: 'roadmap',
        id: id,
        title: title,
        initiative: initiative,
        milestone: milestone,
        standalone: false,
        routeFact: '开放',
        dispatchEligibility: eligibility,
        execution: execution,
        openQuestions: openQuestions,
        chains: summaries
      };
    }

    var items = [
      item('core-snapshot', '快照采集与帧调度', 'init-cockpit', 'ms-core', '实施中', '可拆任务', 0, ['m1:impl-flow']),
      item('core-fixture', 'Fixture 丰富数据与多帧演进', 'init-cockpit', 'ms-core', step >= 3 ? '实施中' : '待拆任务', '待澄清', 2, []),
      item('core-health', '数据源健康度与降级', 'init-cockpit', 'ms-core', '待出口验收', '可拆任务', 0, ['m1:review-flow']),
      item('ui-topology', '拓扑与节点布局', 'init-cockpit', 'ms-ui', '待出口验收', '可拆任务', 0, ['m1:rework-flow']),
      item('ui-motion', '一次性动效与降级', 'init-cockpit', 'ms-ui', '实施中', '可拆任务', 0, ['m1:stale-flow']),
      item('mb-watch', '信箱 watcher 稳定投递', 'init-protocol', 'ms-mailbox', '异常', '待澄清', 1, ['m1:cancel-race']),
      item('mb-archive', '归档一致性与审计', 'init-protocol', 'ms-mailbox', '归档完成但仍开放', '可拆任务', 0, ['m2:archived-flow']),
      item('mb-notify', '通知 ack 幂等化', 'init-protocol', 'ms-mailbox', '待拆任务', step >= 6 ? '可拆任务' : '待澄清', step >= 6 ? 0 : 1, []),
      item('rm-audit', '路线图机检规则', 'init-protocol', 'ms-roadmap', '待出口验收', '可拆任务', 0, []),
      item('rm-import', '路线图导入与校验', 'init-protocol', 'ms-roadmap', '待拆任务', '待澄清', 1, [])
    ];
    if (step >= 4) {
      items.push(item('ui-drawer', '详情抽屉与正文查看', 'init-cockpit', 'ms-ui', step >= 10 ? '实施中' : '待拆任务', '可拆任务', 0, []));
    }
    if (step < 8) {
      items.push(item('rm-export', '路线图状态导出', 'init-protocol', 'ms-roadmap', '归档完成但仍开放', '可拆任务', 0, ['m2:archived-flow']));
    }
    return items;
  }

  function fxFile(key, kind, root, rootRelPath, area, size, mtimeMs, hash) {
    return {
      key: key,
      sourceId: 'files',
      kind: kind,
      root: root,
      rootRelPath: rootRelPath,
      area: area,
      size: size,
      mtimeMs: mtimeMs,
      contentHash: area === 'active' ? hash : null
    };
  }

  function fixtureFiles(step, now, startMs) {
    var mtime = now - 30000;
    var files = [];

    files.push(fxFile('m1:task/alert-chain-R1v1-boss@neko.md', 'task', 'mailbox', 'm1/task/alert-chain-R1v1-boss@neko.md', 'active', 1842, mtime, FX_HASH_TASK));
    files.push(fxFile('m1:task/cancel-race-R2v1-cancel-boss@neko.md', 'task', 'mailbox', 'm1/task/cancel-race-R2v1-cancel-boss@neko.md', 'active', 712, mtime, FX_HASH_TASK_2));
    files.push(fxFile('m1:task/cancel-race-R2v1-boss@neko.md', 'task', 'mailbox', 'm1/task/cancel-race-R2v1-boss@neko.md', 'active', 2130, mtime, FX_HASH_TASK));
    files.push(fxFile('m1:report/cancel-race-R2v1-neko@boss.md', 'report', 'mailbox', 'm1/report/cancel-race-R2v1-neko@boss.md', 'active', 3310, mtime, step >= 7 ? FX_HASH_REPORT_2 : FX_HASH_REPORT));
    files.push(fxFile('m1:task/review-flow-R2v1-boss@kumo.md', 'task', 'mailbox', step >= 11 ? 'm1/task/archive/review-flow-R2v1-boss@kumo.md' : 'm1/task/review-flow-R2v1-boss@kumo.md', step >= 11 ? 'archived' : 'active', 2048, mtime, FX_HASH_TASK));
    files.push(fxFile('m1:report/review-flow-R2v1-kumo@boss.md', 'report', 'mailbox', 'm1/report/review-flow-R2v1-kumo@boss.md', 'active', 2890, mtime, step >= 3 ? FX_HASH_REPORT_2 : FX_HASH_REPORT));
    files.push(fxFile('m1:task/review-flow-R1v1-boss@kumo.md', 'task', 'mailbox', step >= 2 ? 'm1/task/archive/review-flow-R1v1-boss@kumo.md' : 'm1/task/review-flow-R1v1-boss@kumo.md', step >= 2 ? 'archived' : 'active', 1900, mtime, FX_HASH_TASK));
    files.push(fxFile('m1:report/review-flow-R1v1-kumo@boss.md', 'report', 'mailbox', step >= 2 ? 'm1/report/archive/review-flow-R1v1-kumo@boss.md' : 'm1/report/review-flow-R1v1-kumo@boss.md', step >= 2 ? 'archived' : 'active', 2500, mtime, FX_HASH_REPORT));
    files.push(fxFile('m1:task/stale-flow-R1v2-boss@neko.md', 'task', 'mailbox', 'm1/task/stale-flow-R1v2-boss@neko.md', 'active', 2210, mtime, FX_HASH_TASK_2));
    files.push(fxFile('m1:report/stale-flow-R1v1-neko@boss.md', 'report', 'mailbox', 'm1/report/stale-flow-R1v1-neko@boss.md', 'active', 2760, mtime, FX_HASH_REPORT));
    files.push(fxFile('m1:task/rework-flow-R2v1-boss@kumo.md', 'task', 'mailbox', 'm1/task/rework-flow-R2v1-boss@kumo.md', 'active', 1988, mtime, FX_HASH_TASK));
    files.push(fxFile('m1:task/impl-flow-R2v1-boss@kumo.md', 'task', 'mailbox', 'm1/task/impl-flow-R2v1-boss@kumo.md', 'active', 2430, mtime, FX_HASH_TASK));
    if (step < 4) {
      files.push(fxFile('m1:task/scratch-v1-boss@neko.md', 'task', 'mailbox', 'm1/task/scratch-v1-boss@neko.md', 'active', 640, mtime, FX_HASH_TASK_2));
    }
    files.push(fxFile('m2:task/cancel-pending-R2v1-lead@momo.md', 'task', 'mailbox', 'm2/task/cancel-pending-R2v1-lead@momo.md', 'active', 1760, mtime, FX_HASH_TASK));
    files.push(fxFile('m2:task/archived-flow-R1v1-lead@sora.md', 'task', 'mailbox', 'm2/task/archive/archived-flow-R1v1-lead@sora.md', 'archived', 1650, mtime, null));
    files.push(fxFile('m2:report/archived-flow-R1v1-sora@lead.md', 'report', 'mailbox', 'm2/report/archive/archived-flow-R1v1-sora@lead.md', 'archived', 3120, mtime, null));
    files.push(fxFile('m2:task/cancelled-flow-R2v1-cancel-lead@sora.md', 'task', 'mailbox', 'm2/task/cancelled-flow-R2v1-cancel-lead@sora.md', 'active', 2090, mtime, FX_HASH_TASK_2));
    files.push(fxFile('m2:report/cancelled-flow-R2v1-cancel-sora@lead.md', 'report', 'mailbox', 'm2/report/cancelled-flow-R2v1-cancel-sora@lead.md', 'active', 2980, mtime, FX_HASH_REPORT));
    files.push(fxFile('m2:task/cancelled-flow-R1v1-lead@sora.md', 'task', 'mailbox', 'm2/task/archive/cancelled-flow-R1v1-lead@sora.md', 'archived', 1500, mtime, null));
    files.push(fxFile('m2:report/cancelled-flow-R1v1-sora@lead.md', 'report', 'mailbox', 'm2/report/archive/cancelled-flow-R1v1-sora@lead.md', 'archived', 2300, mtime, null));

    files.push(fxFile('_global:delegation/del-gate-audit.md', 'delegation', 'delegations', 'del-gate-audit.md', 'active', 860, mtime, FX_HASH_DELEGATION));
    files.push(fxFile('_global:delegation/del-archive-sample.md', 'delegation', 'delegations', 'archive/del-archive-sample.md', 'archived', 540, mtime, null));
    files.push(fxFile('_global:roadmap/ROADMAP.md', 'roadmap', 'design', 'ROADMAP.md', 'active', 1480, mtime, FX_HASH_ROADMAP));

    if (step >= 1) {
      var delegationArchived = step >= 5;
      files.push(fxFile('_global:delegation/del-window-freeze.md', 'delegation', 'delegations',
        delegationArchived ? 'archive/del-window-freeze.md' : 'del-window-freeze.md',
        delegationArchived ? 'archived' : 'active', 920, mtime, FX_HASH_DELEGATION));
    }
    if (step >= 1 && step < 9) {
      files.push(fxFile('m2:task/new-flow-R2v1-lead@sora.md', 'task', 'mailbox', 'm2/task/new-flow-R2v1-lead@sora.md', 'active', 1520, mtime, FX_HASH_TASK));
    }
    if (step >= 2 && step < 9) {
      files.push(fxFile('m2:report/new-flow-R2v1-sora@lead.md', 'report', 'mailbox', 'm2/report/new-flow-R2v1-sora@lead.md', 'active', 2440, mtime, FX_HASH_REPORT));
    }

    // startMs 仅用于保持签名一致；文件 mtime 以当前帧为基准
    void startMs;
    return files;
  }

  function fixtureWorktrees(step, now, startMs) {
    void now;
    void startMs;
    var kumoDirty = step >= 2 ? [' M src/panel.js'] : [' M src/panel.js', '?? .cache.tmp'];
    var nekoHead = step >= 10 ? FX_HEAD_NEKO_2 : FX_HEAD_NEKO_1;
    var nekoDirty = step >= 10 ? ['?? scratch-notes.txt'] : [];
    return [
      {
        alias: 'neko',
        path: 'D:/workspace/wt-neko',
        remote: false,
        registered: true,
        missing: false,
        conflictsMain: false,
        head: nekoHead,
        branch: null,
        detached: true,
        dirty: nekoDirty,
        mailboxAbnormal: true,
        activeTasks: ['alert-chain-R1v1-boss@neko.md', 'stale-flow-R1v2-boss@neko.md'],
        activeReports: ['stale-flow-R1v1-neko@boss.md'],
        syncEligible: false
      },
      {
        alias: 'kumo',
        path: 'D:/workspace/wt-kumo',
        remote: false,
        registered: true,
        missing: false,
        conflictsMain: false,
        head: step >= 2 ? FX_HEAD_KUMO_2 : FX_HEAD_KUMO_1,
        branch: null,
        detached: true,
        dirty: kumoDirty,
        mailboxAbnormal: true,
        activeTasks: ['review-flow-R2v1-boss@kumo.md', 'rework-flow-R2v1-boss@kumo.md', 'impl-flow-R2v1-boss@kumo.md'],
        activeReports: ['review-flow-R2v1-kumo@boss.md'],
        syncEligible: false
      },
      {
        alias: 'momo',
        path: null,
        remote: true,
        registered: false,
        missing: false,
        conflictsMain: false,
        head: null,
        branch: null,
        detached: null,
        dirty: [],
        mailboxAbnormal: false,
        activeTasks: [],
        activeReports: [],
        syncEligible: false
      }
    ];
  }

  function fixtureGateLock(step, now) {
    var owner;
    var pid;
    var startedAt;
    if (step < 3) {
      owner = 'boss';
      pid = 48210;
      startedAt = iso(now - 420000);
    } else if (step < 10) {
      owner = 'kumo';
      pid = 51002;
      startedAt = iso(now - 120000);
    } else {
      owner = 'boss';
      pid = 48210;
      startedAt = iso(now - 30000);
    }
    return {
      path: FIXTURE_MAIN_ROOT + '/.agentTeamWork/gate-lock.json',
      record: {
        pid: pid,
        owner: owner,
        startedAt: startedAt,
        channel: '\\\\.\\pipe\\atw-gate-lock-48210',
        remoteRelease: false
      }
    };
  }

  function fixtureWatchers(step, now) {
    var mailboxRoot = FIXTURE_MAIN_ROOT + '/agentTeamWork';
    var stateDir = FIXTURE_MAIN_ROOT + '/.agentTeamWork/mailbox-watch';
    var pending = {
      id: step >= 9 ? 'nf-7' : 'nf-6',
      sequence: step >= 9 ? 32 : 31,
      events: [{ type: 'new_report', chain: 'stale-flow', agent: 'neko', at: iso(now) }],
      currentAssignments: [],
      nextRetryAt: now + 45000,
      attempts: 1,
      firstNotifiedAt: iso(now - 12000)
    };
    return [
      {
        key: 'task:neko',
        sourceId: 'task:neko',
        agent: 'neko',
        mode: 'task',
        machine: 'm1',
        mailboxRoot: mailboxRoot,
        stateDir: stateDir,
        running: true,
        pid: 12002,
        stopRequested: false,
        sequence: step >= 9 ? 32 : 31,
        activeChains: 4,
        pending: pending,
        // 换代标记展示样例：偶数步出现一次「换代中」（此时 running 仍为 true，展示以 running 为准）
        handover: step % 2 === 0 ? {
          state: 'handing-over',
          at: now - 900,
          ageMs: 900,
          reason: null,
          failedAt: null,
          legacy: step % 4 === 0
        } : null,
        handoverCorrupt: false
      },
      {
        key: 'task:kumo',
        sourceId: 'task:kumo',
        agent: 'kumo',
        mode: 'task',
        machine: 'm1',
        mailboxRoot: mailboxRoot,
        stateDir: stateDir,
        // 演示样例：step%4===3 时未运行且标记超时未落锁；step%4===2 时未运行且上次换代失败；
        // step%5===4 且 step%4===0 时标记损坏（此时 handover 必须为 null，与 status 契约一致）
        running: step % 4 !== 3 && step % 4 !== 2,
        pid: 12003,
        stopRequested: false,
        sequence: step >= 9 ? 19 : 18,
        activeChains: 3,
        pending: null,
        handover: step % 4 === 3 ? {
          state: 'handing-over',
          at: now - 9000,
          ageMs: 9000,
          reason: null,
          failedAt: null,
          legacy: false
        } : (step % 4 === 2 ? {
          state: 'failed',
          at: now - 20000,
          ageMs: 20000,
          reason: 'handover-timeout',
          failedAt: now - 15000,
          legacy: false
        } : null),
        handoverCorrupt: step % 5 === 4 && step % 4 === 0
      }
    ];
  }

  function fixtureSources(now) {
    var at = iso(now);
    function src(st, exit, code, durationMs, lastSuccess) {
      return {
        state: st,
        exit: exit,
        code: code,
        attemptedAt: at,
        lastSuccessAt: lastSuccess === undefined ? at : lastSuccess,
        durationMs: durationMs
      };
    }
    return {
      chain: src('ok', 1, null, 212),
      roadmap: src('ok', 1, null, 184),
      worktree: src('ok', 0, null, 641),
      gateLock: src('ok', 0, null, 88),
      files: src('ok', null, null, 47),
      config: src('ok', null, null, 3),
      watchers: [
        { sourceId: 'task:kumo', state: 'ok', exit: 0, code: null, attemptedAt: at, lastSuccessAt: at, durationMs: 196 },
        { sourceId: 'report:boss', state: 'error', exit: 1, code: 'WATCH_COORDINATOR_HOST_MISMATCH', attemptedAt: at, lastSuccessAt: null, durationMs: 151 },
        { sourceId: 'task:neko', state: 'ok', exit: 0, code: null, attemptedAt: at, lastSuccessAt: at, durationMs: 208 }
      ]
    };
  }

  function fixtureRoster(step) {
    return {
      rev: step >= 10 ? FX_REV_B : FX_REV_A,
      source: FIXTURE_MAIN_ROOT + '/teamwork.config.json',
      machines: [
        {
          id: 'm1',
          host: 'neko-win',
          agents: [
            { id: 'boss', role: 'coordinator', worktree: null },
            { id: 'neko', role: 'executor', worktree: 'wt-neko' },
            { id: 'kumo', role: 'executor', worktree: 'wt-kumo' }
          ]
        },
        {
          id: 'm2',
          host: 'kumo-linux',
          agents: [
            { id: 'lead', role: 'coordinator', worktree: null },
            { id: 'sora', role: 'executor', worktree: 'wt-sora' },
            { id: 'momo', role: 'executor', worktree: 'wt-momo' }
          ]
        }
      ]
    };
  }

  function fixtureAlerts(step, startMs) {
    var framesRed = 2 + (step >= 1 ? 1 : 0);
    return [
      {
        id: 'alert:chain:alert-chain',
        level: 'red',
        code: 'CHAIN_ABNORMAL',
        detail: '[m1] alert-chain：当前版本 R1v2 已归档，但活跃区残留旧版本文件',
        sourceId: 'chain',
        key: 'm1:alert-chain',
        evidence: 'mailbox:m1/task/alert-chain-R1v1-boss@neko.md',
        firstSeenAt: iso(startMs - 90000),
        frames: framesRed
      },
      {
        id: 'alert:roadmap:mb-watch',
        level: 'red',
        code: 'ROADMAP_EXECUTION_ABNORMAL',
        detail: 'mb-watch 执行推导为异常：[m1] cancel-race（取消与报告竞争）',
        sourceId: 'roadmap',
        key: 'mb-watch',
        evidence: 'design:ROADMAP.md',
        firstSeenAt: iso(startMs - 60000),
        frames: framesRed
      },
      {
        id: 'alert:roadmap:core-fixture',
        level: 'watch',
        code: 'ROADMAP_OPEN_QUESTIONS_GATE',
        detail: 'core-fixture 有 2 条待澄清，不得拆任务',
        sourceId: 'roadmap',
        key: 'core-fixture',
        evidence: 'design:ROADMAP.md',
        firstSeenAt: iso(startMs - 30000),
        frames: 1
      }
    ];
  }

  function fixtureEvents(step, frameId, at, since) {
    var out = [];
    var n = 0;
    function push(type, sourceId, key, from, to, evidence) {
      out.push({
        id: frameId + ':' + n,
        type: type,
        sourceId: sourceId,
        key: key,
        at: at,
        since: since,
        from: from === undefined ? null : from,
        to: to === undefined ? null : to,
        evidence: evidence
      });
      n += 1;
    }

    if (step === 1) {
      push('file_added', 'files', 'm2:task/new-flow-R2v1-lead@sora.md', null, 'active', 'mailbox:m2/task/new-flow-R2v1-lead@sora.md');
      push('delegation_added', 'files', '_global:delegation/del-window-freeze.md', null, 'active', 'delegations:del-window-freeze.md');
      push('chain_added', 'chain', 'm2:new-flow', null, '待实施', 'mailbox:m2/task/new-flow-R2v1-lead@sora.md');
    } else if (step === 2) {
      push('file_added', 'files', 'm2:report/new-flow-R2v1-sora@lead.md', null, 'active', 'mailbox:m2/report/new-flow-R2v1-sora@lead.md');
      push('file_archived', 'files', 'm1:task/review-flow-R1v1-boss@kumo.md', 'active', 'archived', 'mailbox:m1/task/archive/review-flow-R1v1-boss@kumo.md');
      push('file_archived', 'files', 'm1:report/review-flow-R1v1-kumo@boss.md', 'active', 'archived', 'mailbox:m1/report/archive/review-flow-R1v1-kumo@boss.md');
      push('chain_status_changed', 'chain', 'm2:new-flow', '待实施', '待复审', 'mailbox:m2/report/new-flow-R2v1-sora@lead.md');
      push('watcher_changed', 'watch:report:boss', 'report:boss', 42, 43, 'watch:report:boss');
      push('worktree_changed', 'worktree', 'worktree:kumo', FX_HEAD_KUMO_1, FX_HEAD_KUMO_2, 'worktree:wt-kumo');
    } else if (step === 3) {
      push('file_rewritten', 'files', 'm1:report/review-flow-R2v1-kumo@boss.md', FX_HASH_REPORT, FX_HASH_REPORT_2, 'mailbox:m1/report/review-flow-R2v1-kumo@boss.md');
      push('roadmap_item_changed', 'roadmap', 'core-fixture', '待拆任务', '实施中', 'design:ROADMAP.md');
      push('gate_lock_changed', 'gateLock', 'gate-lock', 'boss', 'kumo', 'gateLock:.agentTeamWork/gate-lock.json');
    } else if (step === 4) {
      push('chain_status_changed', 'chain', 'm1:review-flow', '待复审', '待复审·版本落后', 'mailbox:m1/report/review-flow-R2v1-kumo@boss.md');
      push('file_removed', 'files', 'm1:task/scratch-v1-boss@neko.md', 'mailbox:m1/task/scratch-v1-boss@neko.md', null, 'mailbox:m1/task/scratch-v1-boss@neko.md');
      push('roadmap_item_added', 'roadmap', 'ui-drawer', null, '待拆任务', 'design:ROADMAP.md');
    } else if (step === 5) {
      push('chain_problem_changed', 'chain', 'm1:impl-flow', null, '活跃区残留旧版本文件：task-impl-flow-R2v1-boss@kumo.md', 'mailbox:m1/task/impl-flow-R2v1-boss@kumo.md');
      push('chain_status_changed', 'chain', 'm1:impl-flow', '待实施', '异常', 'mailbox:m1/task/impl-flow-R2v1-boss@kumo.md');
      push('delegation_archived', 'files', '_global:delegation/del-window-freeze.md', 'active', 'archived', 'delegations:archive/del-window-freeze.md');
    } else if (step === 6) {
      push('chain_status_changed', 'chain', 'm1:stale-flow', '待复审·版本落后', '返工中', 'mailbox:m1/task/stale-flow-R1v2-boss@neko.md');
      push('roadmap_item_changed', 'roadmap', 'mb-notify', '待澄清', '可拆任务', 'design:ROADMAP.md');
    } else if (step === 7) {
      push('chain_status_changed', 'chain', 'm1:rework-flow', '返工中', '待复审', 'mailbox:m1/report/rework-flow-R2v1-kumo@boss.md');
      push('file_rewritten', 'files', 'm1:report/cancel-race-R2v1-neko@boss.md', FX_HASH_REPORT, FX_HASH_REPORT_2, 'mailbox:m1/report/cancel-race-R2v1-neko@boss.md');
    } else if (step === 8) {
      push('roadmap_item_removed', 'roadmap', 'rm-export', '归档完成但仍开放', null, 'design:ROADMAP.md');
    } else if (step === 9) {
      push('chain_removed', 'chain', 'm2:new-flow', '待复审', null, 'mailbox:m2/report/new-flow-R2v1-sora@lead.md');
      push('file_removed', 'files', 'm2:task/new-flow-R2v1-lead@sora.md', 'mailbox:m2/task/new-flow-R2v1-lead@sora.md', null, 'mailbox:m2/task/new-flow-R2v1-lead@sora.md');
      push('file_removed', 'files', 'm2:report/new-flow-R2v1-sora@lead.md', 'mailbox:m2/report/new-flow-R2v1-sora@lead.md', null, 'mailbox:m2/report/new-flow-R2v1-sora@lead.md');
      push('watcher_changed', 'watch:task:neko', 'task:neko', 31, 32, 'watch:task:neko');
      push('watcher_changed', 'watch:task:neko', 'task:neko', 'nf-6', 'nf-7', 'watch:task:neko');
      push('watcher_changed', 'watch:task:kumo', 'task:kumo', 18, 19, 'watch:task:kumo');
    } else if (step === 10) {
      push('gate_lock_changed', 'gateLock', 'gate-lock', 'kumo', 'boss', 'gateLock:.agentTeamWork/gate-lock.json');
      push('worktree_changed', 'worktree', 'worktree:neko', FX_HEAD_NEKO_1, FX_HEAD_NEKO_2, 'worktree:wt-neko');
      push('definition_changed', 'config', 'roster', FX_REV_A, FX_REV_B, 'config:teamwork.config.json');
      push('roadmap_item_changed', 'roadmap', 'ui-drawer', '待拆任务', '实施中', 'design:ROADMAP.md');
    } else if (step === 11) {
      push('chain_problem_changed', 'chain', 'm1:impl-flow', '活跃区残留旧版本文件：task-impl-flow-R2v1-boss@kumo.md', null, 'mailbox:m1/task/impl-flow-R2v1-boss@kumo.md');
      push('chain_status_changed', 'chain', 'm1:impl-flow', '异常', '待实施', 'mailbox:m1/task/impl-flow-R2v1-boss@kumo.md');
      push('file_archived', 'files', 'm1:task/review-flow-R2v1-boss@kumo.md', 'active', 'archived', 'mailbox:m1/task/archive/review-flow-R2v1-boss@kumo.md');
    }
    return out;
  }

  function buildFixtureSnapshot(step, frameId, now, startMs, sincePrev) {
    var chainStep = step > 11 ? 11 : step;
    var capturedAt = iso(now);
    var frameStartedAt = iso(now - 160);
    var nextPollAt = iso(now + FIXTURE_INTERVAL_MS);
    var chains = fixtureChains(chainStep);
    var items = fixtureItems(chainStep, chains);
    var files = fixtureFiles(chainStep, now, startMs);
    var worktrees = fixtureWorktrees(chainStep, now, startMs);
    var gateLock = fixtureGateLock(chainStep, now);
    var watchers = fixtureWatchers(chainStep, now);
    var events = fixtureEvents(step, frameId, capturedAt, sincePrev || capturedAt);
    return {
      snapshotSchemaVersion: 1,
      bootId: FIXTURE_BOOT_ID,
      frameId: frameId,
      capturedAt: capturedAt,
      frameStartedAt: frameStartedAt,
      nextPollAt: nextPollAt,
      cached: false,
      sources: fixtureSources(now),
      definitions: { roster: fixtureRoster(chainStep) },
      state: {
        chains: chains,
        items: items,
        files: files,
        local: {
          worktrees: worktrees,
          gateLock: gateLock,
          watchers: watchers
        }
      },
      alerts: fixtureAlerts(chainStep, startMs),
      events: events,
      intervalMs: FIXTURE_INTERVAL_MS,
      truncated: false
    };
  }

  function fixtureFileText(root, path) {
    var r = String(root == null ? '' : root);
    var p = String(path == null ? '' : path);
    if (r === 'mailbox' && p === 'm1/task/alert-chain-R1v1-boss@neko.md') {
      return '# task-alert-chain-R1v1（fixture）\n\n> FIXTURE 内容示例，非实时文件。\n\n- 发送方：boss\n- 执行者：neko\n- 轮次：R1v1\n';
    }
    if (r === 'design' && p === 'ROADMAP.md') {
      return '# 开发路线图（fixture）\n\n> FIXTURE 内容示例，非实时文件。\n\n## 大事项：`init-cockpit`\n### 里程碑：`ms-core`\n- `core-snapshot` 快照采集与帧调度\n';
    }
    return '# FIXTURE\n\n' + r + ':' + p + '\n\n> fixture 模式不读取真实文件。\n';
  }

  function fixtureHealth() {
    return {
      ok: true,
      bootId: FIXTURE_BOOT_ID,
      pid: 0,
      startedAt: iso((fixtureStartMs || Date.now()) - 3600000),
      mainRoot: FIXTURE_MAIN_ROOT,
      instanceSchemaVersion: 1,
      state: 'ready'
    };
  }

  function showFixtureBanner() {
    try {
      var doc = win && win.document;
      if (doc && typeof doc.getElementById === 'function') {
        var el = doc.getElementById('fixtureBanner');
        if (el) el.hidden = false;
      }
    } catch (e) { /* ignore */ }
  }

  function fixtureTick(run) {
    if (!active || run !== runId) return;
    var now = Date.now();
    var frameId = fixtureBaseFrameId + fixtureStep + 1;
    var step = fixtureStep;
    state.retryAfterMs = FIXTURE_INTERVAL_MS;
    var snap = buildFixtureSnapshot(step, frameId, now, fixtureStartMs, fixtureLastCapturedAt);
    fixtureLastCapturedAt = snap.capturedAt;
    applySnapshot(snap, now);
    fixtureStep += 1;
    scheduleFixture(run);
  }

  function scheduleFixture(run) {
    if (!active || run !== runId) return;
    clearPollTimer();
    state.nextPollAt = iso(Date.now() + FIXTURE_INTERVAL_MS);
    pollTimer = timerSet(function () {
      pollTimer = null;
      if (!active || run !== runId) return;
      fixtureTick(run);
    }, FIXTURE_INTERVAL_MS);
    unrefTimer(pollTimer);
  }

  function startFixture(run) {
    fixtureMode = true;
    fixtureStep = 0;
    fixtureStartMs = Date.now();
    fixtureLastCapturedAt = null;
    fixtureBaseFrameId = (lastBootId === FIXTURE_BOOT_ID && typeof state.lastFrameId === 'number')
      ? state.lastFrameId
      : 0;
    setPhase('fixture', 'FIXTURE · 非实时数据，不发起网络请求');
    showFixtureBanner();
    fixtureTick(run);
  }

  /* ------------------------------------------------------------------ */
  /* 对 UI 暴露的 API                                                     */
  /* ------------------------------------------------------------------ */

  function fetchFile(root, path) {
    if (isFixtureConfigured()) return Promise.resolve(fixtureFileText(root, path));
    var url = '/api/file?root=' + encodeURIComponent(String(root == null ? '' : root))
      + '&path=' + encodeURIComponent(String(path == null ? '' : path));
    return fetchWithTimeout(url, {
      method: 'GET',
      headers: authHeaders()
    }, FETCH_TIMEOUT_MS).then(function (res) {
      if (!res) throw makeError('BAD_RESPONSE', '空响应');
      if (res.status === 401) {
        handleUnauthorized('文件请求 401');
        throw makeError('UNAUTHORIZED', 'unauthorized');
      }
      if (!res.ok) throw makeError('FILE_REQUEST_FAILED', '文件读取失败（HTTP ' + res.status + '）', { status: res.status });
      return readTextResponse(res);
    }).then(function (text) {
      return typeof text === 'string' ? text : String(text == null ? '' : text);
    }, function (err) {
      var e = normalizeError(err, 'FILE_REQUEST_FAILED');
      if (e.code !== 'UNAUTHORIZED') emitError(e);
      throw e;
    });
  }

  function apiHealth() {
    if (isFixtureConfigured()) return Promise.resolve(fixtureHealth());
    return fetchWithTimeout('/api/health', {
      method: 'GET',
      headers: authHeaders()
    }, FETCH_TIMEOUT_MS).then(function (res) {
      if (!res) throw makeError('BAD_RESPONSE', '空响应');
      if (res.status === 401) {
        handleUnauthorized('健康检查 401');
        throw makeError('UNAUTHORIZED', 'unauthorized');
      }
      if (!res.ok) throw makeError('HEALTH_REQUEST_FAILED', '健康检查失败（HTTP ' + res.status + '）', { status: res.status });
      return readJsonResponse(res);
    }).then(null, function (err) {
      var e = normalizeError(err, 'HEALTH_REQUEST_FAILED');
      if (e.code !== 'UNAUTHORIZED') emitError(e);
      throw e;
    });
  }

  function apiShutdown() {
    if (isFixtureConfigured()) return Promise.resolve();
    return fetchWithTimeout('/api/shutdown', {
      method: 'POST',
      headers: authHeaders()
    }, FETCH_TIMEOUT_MS).then(function (res) {
      if (!res) throw makeError('BAD_RESPONSE', '空响应');
      if (res.status === 401) {
        handleUnauthorized('关闭请求 401');
        throw makeError('UNAUTHORIZED', 'unauthorized');
      }
      if (res.status !== 202 && !res.ok) {
        throw makeError('SHUTDOWN_FAILED', '关闭请求失败（HTTP ' + res.status + '）', { status: res.status });
      }
    }).then(null, function (err) {
      var e = normalizeError(err, 'SHUTDOWN_FAILED');
      if (e.code !== 'UNAUTHORIZED') emitError(e);
      throw e;
    });
  }

  /* ------------------------------------------------------------------ */
  /* 生命周期                                                            */
  /* ------------------------------------------------------------------ */

  function stop() {
    active = false;
    runId += 1;
    clearPollTimer();
    clearAutoTimer();
    abortActiveControllers();
    state.nextPollAt = null;
  }

  function start() {
    if (active) return;
    clearAutoTimer();
    clearPollTimer();
    abortActiveControllers();
    runId += 1;
    var run = runId;
    active = true;
    lastHealthState = null;
    fixtureMode = false;

    if (isFixtureConfigured()) {
      startFixture(run);
      return;
    }

    if (!tokenValue) tokenValue = storageGet(TOKEN_KEY);
    var code = readBootstrapCode();
    if (code) {
      setPhase('booting', '正在用一次性凭据兑换会话令牌');
      exchangeBootstrap(code).then(function () {
        if (!active || run !== runId) return;
        beginPoll(run);
      }, function (err) {
        stripBootstrapHash();
        if (!active || run !== runId) return;
        active = false;
        clearToken();
        setPhase('auth', '一次性凭据兑换失败，请重新运行 launcher');
        emitError(normalizeError(err, 'BOOTSTRAP_FAILED'));
      });
      return;
    }

    if (!tokenValue) {
      active = false;
      setPhase('auth', '未找到会话凭据，请通过 launcher 打开驾驶舱');
      return;
    }
    beginPoll(run);
  }

  function pause(value) {
    state.paused = Boolean(value);
    return state.paused;
  }

  function registerLifecycle() {
    if (lifecycleRegistered) return;
    try {
      if (win && typeof win.addEventListener === 'function') {
        lifecycleRegistered = true;
        win.addEventListener('pagehide', function () {
          try { stop(); } catch (e) { /* ignore */ }
        }, { once: true });
      }
    } catch (e) { /* ignore */ }
  }

  function scheduleAutoStart() {
    clearAutoTimer();
    autoStartTimer = timerSet(function () {
      autoStartTimer = null;
      if (!active && state.phase === 'booting') start();
    }, 0);
    unrefTimer(autoStartTimer);
  }

  /* ------------------------------------------------------------------ */
  /* 导出                                                                */
  /* ------------------------------------------------------------------ */

  win.COCKPIT.core = {
    start: start,
    stop: stop,
    state: state,
    on: on,
    off: off,
    api: {
      fetchFile: fetchFile,
      shutdown: apiShutdown,
      health: apiHealth
    },
    pause: pause,
    setToken: setToken,
    clearToken: clearToken
  };

  registerLifecycle();
  scheduleAutoStart();
})();
