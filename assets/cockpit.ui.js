/* cockpit.ui.js · 驾驶舱渲染、交互与动效（经典脚本，零依赖，只读观测面）
 *
 * 契约：docs/cockpit-design.md（§4 事件与动画、§6 视图与语义、§7.5 骨架与绑定）。
 * 数据层：window.COCKPIT.core（assets/cockpit.core.js）。
 *
 * 纪律：
 *  - 所有仓库文本经 textContent 与 DOM API 写入，不拼接 HTML 字符串；属性经 setAttribute 绑定。
 *  - 动态样式经 CSSOM（el.style.x）或 SVG 属性，不写 style 属性字符串。
 *  - 零持久化：不使用任何浏览器本地存储；主题不落盘。
 *  - 只有三类运动：状态跃迁（一次性）、落箱流动（粒子轨迹）、持续计时（真实时间量）。
 *    禁止“Agent 正在思考”类循环动画；prefers-reduced-motion / 暂停时全部降级为静态。
 *  - 不推断 Agent 内部状态；状态跃迁文案等于服务端 to 的实际值。
 */
(function () {
  'use strict';

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var PHASES = { booting: true, live: true, offline: true, auth: true, fixture: true };
  var SOURCE_ORDER = ['config', 'files', 'chain', 'roadmap', 'worktree', 'gateLock'];
  var CHAIN_STATUS_RANK = {
    '异常': 0,
    '取消与报告竞争': 1,
    '待复审': 2,
    '待复审·版本落后': 3,
    '返工中': 4,
    '待实施': 5,
    '取消待确认': 6,
    '已取消': 7,
    '归档完成': 8
  };
  var PANEL_KEYS = { '1': 'panelSources', '2': 'panelAlerts', '3': 'panelChains', '4': 'panelRoadmap', '5': 'panelLocal' };
  var PANEL_BODIES = ['sourcesBody', 'alertsBody', 'timelineBody', 'chainsBody', 'roadmapBody', 'localBody'];
  var PANEL_METAS = ['sourcesMeta', 'alertsMeta', 'timelineMeta', 'chainsMeta', 'roadmapMeta', 'localMeta'];
  var IDS = [
    'app', 'repoLabel', 'frameId', 'capturedAt', 'pollText', 'pollRingBar', 'sourceDot', 'sourceOk', 'sourceTotal',
    'alertChip', 'alertDot', 'alertCount', 'search', 'btnPause', 'btnPauseText', 'btnPauseIcon', 'btnTheme', 'btnShutdown',
    'fixtureBanner', 'offlineBanner', 'offlineText', 'offlineMeta', 'authBanner', 'authText',
    'sourcesBody', 'alertsBody', 'timelineBody', 'topoSvg', 'topoWrap', 'topoHint',
    'chainsBody', 'roadmapBody', 'localBody',
    'sourcesMeta', 'alertsMeta', 'timelineMeta', 'chainsMeta', 'roadmapMeta', 'localMeta',
    'drawer', 'drawerBackdrop', 'drawerTitle', 'drawerMeta', 'drawerBody', 'drawerClose',
    'toasts', 'topoZoomIn', 'topoZoomOut', 'topoReset',
    'panelSources', 'panelAlerts', 'panelTimeline', 'panelTopo', 'panelChains', 'panelRoadmap', 'panelLocal'
  ];

  var dom = {};
  var S = {
    core: null,
    snapshot: null,
    bootId: null,
    phase: 'booting',
    paused: false,
    reduced: false,
    search: '',
    initialFrameId: null,
    seenFrames: new Set(),
    batches: [],
    rewrites: [],
    everRendered: false,
    freshChains: new Set(),
    freshRoadmap: new Set(),
    freshNodes: new Set(),
    freshTimer: null,
    expanded: new Set(),
    selectedNode: null,
    zoom: 1,
    panX: 0,
    panY: 0,
    topoSize: { w: 640, h: 240 },
    topoEdges: new Map(),
    topoNodes: new Map(),
    particles: [],
    pendingParticles: [],
    pendingWindows: new Map(),
    filesByKey: new Map(),
    chainLastFact: new Map(),
    drawerToken: 0,
    drawerOpen: false,
    drawerTimer: null,
    shutdownArmedUntil: 0,
    shutdownTimer: null,
    lastErrorToast: { msg: '', at: 0 },
    lastSuccessAt: null,
    nextPollAt: null,
    intervalMs: 15000,
    ticker: null,
    localSig: '',
    roadmapSig: '',
    dragging: null
  };

  /* ---------- 基础工具 ---------- */

  function $(id) { return document.getElementById(id); }

  function ce(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function sv(tag, attrs, cls) {
    var node = document.createElementNS(SVG_NS, tag);
    if (cls) node.setAttribute('class', cls);
    if (attrs) {
      for (var k in attrs) {
        if (Object.prototype.hasOwnProperty.call(attrs, k) && attrs[k] !== undefined && attrs[k] !== null) {
          node.setAttribute(k, String(attrs[k]));
        }
      }
    }
    return node;
  }

  function clear(node) {
    if (!node) return;
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function safeArr(value) { return Array.isArray(value) ? value : []; }

  function clamp(value, lo, hi) {
    var n = Number(value);
    if (!Number.isFinite(n)) return lo;
    if (n < lo) return lo;
    if (n > hi) return hi;
    return n;
  }

  function toMs(value) {
    if (value === null || value === undefined || value === '') return NaN;
    if (typeof value === 'number') return value;
    var parsed = Date.parse(String(value));
    if (!Number.isNaN(parsed)) return parsed;
    var num = Number(value);
    return Number.isNaN(num) ? NaN : num;
  }

  function pad2(n) { return String(n).padStart(2, '0'); }

  function fmtTime(value) {
    var ms = toMs(value);
    if (Number.isNaN(ms)) return '—';
    var d = new Date(ms);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  function fmtDuration(ms) {
    var n = Number(ms);
    if (!Number.isFinite(n) || n < 0) n = 0;
    var s = Math.floor(n / 1000);
    if (s < 60) return s + 's';
    var m = Math.floor(s / 60);
    if (m < 60) return m + 'm ' + (s % 60) + 's';
    var h = Math.floor(m / 60);
    return h + 'h ' + (m % 60) + 'm';
  }

  function fmtSeconds(ms) {
    var n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '0s';
    return Math.ceil(n / 1000) + 's';
  }

  function fmtBytes(n) {
    var v = Number(n);
    if (!Number.isFinite(v) || v < 0) return '—';
    if (v < 1024) return v + ' B';
    if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
    return (v / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function shortHash(value) {
    if (value === null || value === undefined) return '—';
    var s = String(value);
    if (!s) return '—';
    return s.length > 8 ? s.slice(0, 8) : s;
  }

  function clipText(value, max) {
    var s = String(value === null || value === undefined ? '' : value);
    if (s.length <= max) return s;
    return s.slice(0, max) + '…';
  }

  function fmtVal(value, max) {
    var limit = max || 160;
    if (value === null || value === undefined) return '∅';
    if (typeof value === 'string') return clipText(value, limit);
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    try { return clipText(JSON.stringify(value), limit); } catch (e) { return clipText(String(value), limit); }
  }

  function truncateText(value, max) {
    var s = value === null || value === undefined ? '' : String(value);
    if (s.length <= max) return s;
    return s.slice(0, Math.max(1, max - 1)) + '…';
  }

  function machineOfKey(key) {
    if (typeof key !== 'string') return null;
    var idx = key.indexOf(':');
    return idx > 0 ? key.slice(0, idx) : null;
  }

  function eventFileName(ev) {
    if (!ev) return '';
    var src = typeof ev.evidence === 'string' && ev.evidence ? ev.evidence : (typeof ev.key === 'string' ? ev.key : '');
    var slash = Math.max(src.lastIndexOf('/'), src.lastIndexOf('\\'));
    return slash >= 0 ? src.slice(slash + 1) : src;
  }

  function parseAgentPair(name) {
    if (typeof name !== 'string') return null;
    var base = name;
    if (/\.md$/i.test(base)) base = base.slice(0, -3);
    var at = base.lastIndexOf('@');
    if (at <= 0 || at >= base.length - 1) return null;
    var left = base.slice(0, at);
    var to = base.slice(at + 1);
    var dash = left.lastIndexOf('-');
    var from = dash >= 0 ? left.slice(dash + 1) : left;
    if (!from || !to) return null;
    return { from: from, to: to };
  }

  function areaIsArchive(area) {
    return typeof area === 'string' && area.toLowerCase().indexOf('archiv') === 0;
  }

  function statusBadgeClass(status) {
    var s = status === null || status === undefined ? '' : String(status);
    if (s === '异常' || s === '取消与报告竞争') return 'badge--red';
    if (s === '待复审' || s === '待复审·版本落后' || s === '待出口验收') return 'badge--amber';
    if (s === '返工中' || s === '待实施' || s === '取消待确认' || s === '实施中') return 'badge--cyan';
    if (s === '待拆任务') return 'badge--indigo';
    if (s === '已取消' || s === '归档完成' || s === '归档完成但仍开放') return 'badge--neutral';
    if (!s) return 'badge--void';
    return 'badge--neutral';
  }

  function makeBadge(status, extraClass) {
    var s = status === null || status === undefined || status === '' ? '未知' : String(status);
    return ce('span', 'badge ' + statusBadgeClass(status) + (extraClass ? ' ' + extraClass : ''), s);
  }

  function makeTag(cls, text, title) {
    var t = ce('span', cls || 'tag', text);
    if (title) t.title = title;
    return t;
  }

  /* ---------- 持久容器（面板同帧重绘不丢 keyed 子节点） ---------- */

  function ensureAlertsShells() {
    var body = dom.alertsBody;
    if (!body) return null;
    if (dom.alertList && dom.alertList.parentNode === body && dom.alertObs && dom.alertObs.parentNode === body) {
      return dom.alertList;
    }
    clear(body);
    dom.alertList = ce('div', 'alerts-list');
    dom.alertObs = ce('div', 'alerts-obs');
    body.appendChild(dom.alertList);
    body.appendChild(dom.alertObs);
    return dom.alertList;
  }

  function ensureTimelineShell() {
    var body = dom.timelineBody;
    if (!body) return null;
    if (dom.tlList && dom.tlList.parentNode === body) return dom.tlList;
    clear(body);
    dom.tlList = ce('div', 'tl-list');
    body.appendChild(dom.tlList);
    return dom.tlList;
  }

  function ensureChainsGrid() {
    var body = dom.chainsBody;
    if (!body) return null;
    if (dom.chainsGrid && dom.chainsGrid.parentNode === body) return dom.chainsGrid;
    clear(body);
    dom.chainsGrid = ce('div', 'chains');
    body.appendChild(dom.chainsGrid);
    dom.chainsEmpty = null;
    return dom.chainsGrid;
  }

  function ensureTopoShell(svg) {
    clear(svg);
    var defs = sv('defs');
    var marker = sv('marker', { id: 'topoArrow', viewBox: '0 0 10 10', refX: 8, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' });
    marker.appendChild(sv('path', { d: 'M 0 1 L 9 5 L 0 9 z', class: 'topo__arrow' }));
    defs.appendChild(marker);
    var viewport = sv('g', { class: 'topo__viewport' });
    var lanes = sv('g', { class: 'topo__lanes' });
    var edges = sv('g', { class: 'topo__edges' });
    var particles = sv('g', { class: 'topo__particles' });
    var nodes = sv('g', { class: 'topo__nodes' });
    var empty = sv('text', { class: 'topo__lane-label', x: 24, y: 44 });
    empty.textContent = '名册不可观测（config 源无机器域）';
    empty.style.display = 'none';
    viewport.appendChild(lanes);
    viewport.appendChild(edges);
    viewport.appendChild(particles);
    viewport.appendChild(nodes);
    viewport.appendChild(empty);
    svg.appendChild(defs);
    svg.appendChild(viewport);
    svg.setAttribute('viewBox', '0 0 640 240');
    dom.topo = { svg: svg, viewport: viewport, lanes: lanes, edges: edges, particles: particles, nodes: nodes, empty: empty };
  }

  /* ---------- 通用 keyed reconcile ---------- */

  function reconcile(container, items, keyFn, createFn, updateFn) {
    var existing = new Map();
    for (var i = 0; i < container.children.length; i++) {
      var child = container.children[i];
      if (child.__key !== undefined && child.__key !== null) existing.set(child.__key, child);
    }
    var keep = new Set();
    var ordered = [];
    for (var j = 0; j < items.length; j++) {
      var item = items[j];
      var key = keyFn(item);
      keep.add(key);
      var node = existing.get(key);
      if (node) {
        updateFn(node, item, false);
      } else {
        node = createFn(item);
        node.__key = key;
        updateFn(node, item, true);
      }
      ordered.push(node);
    }
    var current = Array.prototype.slice.call(container.children);
    for (var k = 0; k < current.length; k++) {
      var c = current[k];
      if (!keep.has(c.__key)) container.removeChild(c);
    }
    for (var m = 0; m < ordered.length; m++) {
      var target = container.children[m] || null;
      if (ordered[m] !== target) container.insertBefore(ordered[m], target);
    }
  }

  /* ---------- 骨架屏 / 空态 ---------- */

  function showTopoSkeleton(show) {
    if (!dom.topoWrap) return;
    if (show) {
      if (!dom.topoSk) {
        var sk = ce('div', 'skeleton');
        sk.style.position = 'absolute';
        sk.style.left = '14px';
        sk.style.right = '14px';
        sk.style.top = '14px';
        sk.style.bottom = '38px';
        sk.style.zIndex = '2';
        sk.style.pointerEvents = 'none';
        dom.topoSk = sk;
      }
      if (dom.topoSk.parentNode !== dom.topoWrap) dom.topoWrap.appendChild(dom.topoSk);
      dom.topoSk.style.display = '';
    } else if (dom.topoSk) {
      dom.topoSk.style.display = 'none';
    }
  }

  function renderSkeletons() {
    var spec = {
      sourcesBody: [34, 34, 34, 34, 34],
      alertsBody: [54, 54],
      timelineBody: [46, 46, 46],
      chainsBody: [84, 84, 84, 84],
      roadmapBody: [88, 88, 66],
      localBody: [72, 72, 72]
    };
    for (var id in spec) {
      if (!Object.prototype.hasOwnProperty.call(spec, id)) continue;
      var body = $(id);
      if (!body) continue;
      clear(body);
      var heights = spec[id];
      for (var i = 0; i < heights.length; i++) {
        var sk = ce('div', 'skeleton');
        sk.style.height = heights[i] + 'px';
        sk.style.marginBottom = '8px';
        body.appendChild(sk);
      }
    }
    for (var j = 0; j < PANEL_METAS.length; j++) {
      var meta = $(PANEL_METAS[j]);
      if (meta) meta.textContent = '加载中…';
    }
    showTopoSkeleton(true);
  }

  function makeEmpty(title, text) {
    var box = ce('div', 'empty');
    box.appendChild(ce('span', 'empty__title', title));
    if (text) box.appendChild(ce('span', '', text));
    return box;
  }

  function renderNoSnapshot(phase) {
    if (S.snapshot) return;
    var states = {
      offline: { title: '服务不可用', text: '驾驶舱服务离线；在主仓重新运行 launcher（本面板不会自动重启）' },
      auth: { title: '需要凭据', text: '请通过主仓 launcher 重新打开驾驶舱' },
      fixture: { title: 'FIXTURE 模式', text: '当前为视觉自检数据，非实时快照' },
      live: { title: '等待首帧', text: '数据源采集进行中…' }
    };
    var info = states[phase] || states.live;
    for (var i = 0; i < PANEL_BODIES.length; i++) {
      var body = $(PANEL_BODIES[i]);
      if (!body) continue;
      clear(body);
      body.appendChild(makeEmpty(info.title, info.text));
    }
    for (var j = 0; j < PANEL_METAS.length; j++) {
      var meta = $(PANEL_METAS[j]);
      if (meta) meta.textContent = phase === 'offline' ? '离线' : (phase === 'auth' ? '需要凭据' : '—');
    }
    if (dom.topo && dom.topo.empty) {
      dom.topo.empty.style.display = '';
      dom.topo.empty.textContent = phase === 'offline' ? '服务不可用' : '等待数据';
    }
  }

  /* ---------- Toast ---------- */

  function toast(text, kind, ms) {
    if (!dom.toasts) return;
    while (dom.toasts.children.length >= 4) dom.toasts.removeChild(dom.toasts.firstChild);
    var node = ce('div', 'toast' + (kind ? ' toast--' + kind : ''));
    node.textContent = String(text);
    dom.toasts.appendChild(node);
    var ttl = typeof ms === 'number' ? ms : 4000;
    setTimeout(function () {
      node.classList.add('is-leaving');
      setTimeout(function () { if (node.parentNode) node.parentNode.removeChild(node); }, 340);
    }, ttl);
  }

  /* ---------- 阶段与横幅 ---------- */

  function applyPhase(phase, detail) {
    if (!PHASES[phase]) phase = 'live';
    S.phase = phase;
    if (dom.app) dom.app.dataset.state = phase;
    if (dom.fixtureBanner) dom.fixtureBanner.hidden = phase !== 'fixture';
    if (dom.offlineBanner) dom.offlineBanner.hidden = phase !== 'offline';
    if (dom.authBanner) dom.authBanner.hidden = phase !== 'auth';
    if (phase === 'offline') {
      if (dom.offlineText) dom.offlineText.textContent = '服务不可用';
      if (dom.offlineMeta) {
        dom.offlineMeta.textContent = '上次成功 ' + (S.lastSuccessAt ? fmtTime(S.lastSuccessAt) : '—');
        dom.offlineMeta.title = S.lastSuccessAt ? '上次成功采集时间：' + String(S.lastSuccessAt) : '尚无成功帧';
      }
    }
    if (phase === 'auth') {
      if (dom.authText) dom.authText.textContent = '需要凭据：请通过主仓 launcher 打开驾驶舱' + (detail ? '（' + clipText(detail, 80) + '）' : '');
    }
    if (phase === 'booting') {
      if (!S.snapshot) renderSkeletons();
    } else {
      showTopoSkeleton(false);
      if (!S.snapshot) renderNoSnapshot(phase);
    }
    updatePollUI();
  }

  /* ---------- 顶栏 ---------- */

  function collectSourceRows(snap) {
    var sources = (snap && snap.sources) || {};
    var rows = [];
    for (var i = 0; i < SOURCE_ORDER.length; i++) {
      var id = SOURCE_ORDER[i];
      var src = sources[id];
      if (!src) continue;
      rows.push({ key: 'src:' + id, name: id, source: src, watcher: false });
    }
    var watchers = safeArr(sources.watchers);
    for (var j = 0; j < watchers.length; j++) {
      var w = watchers[j];
      if (!w) continue;
      var wid = w.sourceId || ('watcher#' + j);
      rows.push({ key: 'watcher:' + wid, name: wid, source: w, watcher: true });
    }
    // 失败 / 超时源置顶，避免唯一错误被折叠线以下遮住
    var severity = function (row) {
      var st = row.source && row.source.state;
      if (st === 'error') return 0;
      if (st === 'timeout') return 1;
      if (st === 'disabled') return 2;
      if (st === 'ok') return 3;
      return 1;
    };
    rows.sort(function (a, b) { return severity(a) - severity(b); });
    var ok = 0;
    var bad = 0;
    var warn = 0;
    var disabled = 0;
    for (var k = 0; k < rows.length; k++) {
      var st = rows[k].source && rows[k].source.state;
      if (st === 'ok') ok++;
      else if (st === 'error') bad++;
      else if (st === 'disabled') { disabled++; warn++; }
      else warn++;
    }
    var dot = rows.length === 0 ? 'dot--void'
      : (bad > 0 ? 'dot--err'
        : (ok === rows.length || ok + disabled === rows.length ? 'dot--ok' : 'dot--warn'));
    return { rows: rows, ok: ok, total: rows.length, bad: bad, warn: warn, disabled: disabled, dotClass: dot };
  }

  function renderTopbar() {
    var snap = S.snapshot;
    if (!snap) {
      if (dom.frameId) dom.frameId.textContent = '–';
      if (dom.capturedAt) dom.capturedAt.textContent = '–';
      if (dom.sourceOk) dom.sourceOk.textContent = '–';
      if (dom.sourceTotal) dom.sourceTotal.textContent = '–';
      if (dom.sourceDot) dom.sourceDot.className = 'dot dot--void';
      if (dom.alertCount) dom.alertCount.textContent = '0';
      if (dom.alertChip) dom.alertChip.dataset.level = 'none';
      if (dom.alertDot) dom.alertDot.className = 'dot dot--void';
      updatePollUI();
      return;
    }
    var roster = snap.definitions && snap.definitions.roster;
    var repoSource = roster && roster.source;
    if (dom.repoLabel) {
      var label = '—';
      if (typeof repoSource === 'string' && repoSource) {
        var parts = repoSource.split(/[\\/]+/).filter(Boolean);
        label = parts.length >= 2 ? parts[parts.length - 2] : parts[0];
        dom.repoLabel.title = repoSource;
      } else {
        dom.repoLabel.title = '名册来源不可用';
      }
      dom.repoLabel.textContent = label;
    }
    if (dom.frameId) dom.frameId.textContent = snap.frameId === undefined || snap.frameId === null ? '–' : String(snap.frameId);
    if (dom.capturedAt) {
      dom.capturedAt.textContent = fmtTime(snap.capturedAt);
      dom.capturedAt.title = snap.capturedAt ? '采集时间 ' + String(snap.capturedAt) : '采集时间未知';
    }
    var info = collectSourceRows(snap);
    if (dom.sourceOk) dom.sourceOk.textContent = String(info.ok);
    if (dom.sourceTotal) dom.sourceTotal.textContent = String(info.total);
    if (dom.sourceDot) {
      dom.sourceDot.className = 'dot ' + info.dotClass;
      dom.sourceDot.title = info.bad > 0 ? ('失败 ' + info.bad + ' 源') : (info.ok === info.total ? '全部数据源正常' : '部分数据源未启用或超时');
    }
    var alerts = safeArr(snap.alerts);
    var red = 0;
    var watch = 0;
    for (var i = 0; i < alerts.length; i++) {
      if (!alerts[i]) continue;
      if (alerts[i].level === 'red') red++;
      else if (alerts[i].level === 'watch') watch++;
    }
    if (dom.alertCount) dom.alertCount.textContent = String(red);
    if (dom.alertChip) {
      dom.alertChip.dataset.level = red > 0 ? 'red' : (watch > 0 ? 'watch' : 'none');
      dom.alertChip.title = '机检红项 ' + red + ' · 新发现待确认 ' + watch;
    }
    if (dom.alertDot) dom.alertDot.className = 'dot ' + (red > 0 ? 'dot--err' : (watch > 0 ? 'dot--warn' : 'dot--void'));
    updatePollUI();
  }

  function updatePollUI() {
    var bar = dom.pollRingBar;
    var text = dom.pollText;
    if (!text) return;
    if (S.phase === 'offline' || S.phase === 'auth' || S.phase === 'booting' || !S.snapshot) {
      text.textContent = '–';
      if (bar) bar.style.strokeDashoffset = '44';
      return;
    }
    var next = toMs(S.nextPollAt);
    if (Number.isNaN(next)) {
      text.textContent = '–';
      if (bar) bar.style.strokeDashoffset = '44';
      return;
    }
    var now = Date.now();
    var rem = next - now;
    var interval = S.intervalMs > 0 ? S.intervalMs : 15000;
    var frac = clamp(rem / interval, 0, 1);
    if (bar) bar.style.strokeDashoffset = String(44 * (1 - frac));
    text.textContent = rem <= 0 ? '即将轮询' : fmtSeconds(rem);
    text.title = '下次轮询：' + fmtTime(next);
  }

  /* ---------- 持续计时 ticker（轮询环 / 持锁时长 / pending 倒计时 / 停滞时长） ---------- */

  function updateLiveTimers() {
    var now = Date.now();
    var locks = document.querySelectorAll('[data-live="lock"]');
    for (var i = 0; i < locks.length; i++) {
      var since = toMs(locks[i].getAttribute('data-since'));
      locks[i].textContent = Number.isNaN(since) ? '—' : fmtDuration(now - since);
    }
    var stalls = document.querySelectorAll('[data-live="stall"]');
    for (var j = 0; j < stalls.length; j++) {
      var last = Number(stalls[j].getAttribute('data-last'));
      stalls[j].textContent = Number.isFinite(last) ? fmtDuration(now - last) : '—';
    }
    var rings = document.querySelectorAll('[data-live-ring]');
    for (var k = 0; k < rings.length; k++) {
      var ring = rings[k];
      var next = Number(ring.getAttribute('data-next'));
      var win = Math.max(1000, Number(ring.getAttribute('data-window')) || 15000);
      if (!Number.isFinite(next)) continue;
      var rem = next - now;
      var frac = clamp(rem / win, 0, 1);
      var barCircle = ring.querySelector('.b');
      if (barCircle) barCircle.style.strokeDashoffset = String(44 * (1 - frac));
      var parent = ring.parentNode;
      var label = parent ? parent.querySelector('[data-live-pending]') : null;
      if (label) label.textContent = rem > 0 ? ('重试 ' + fmtDuration(rem)) : '已到重试点';
    }
  }

  function tick() {
    updatePollUI();
    updateLiveTimers();
  }

  function startTicker() {
    if (S.ticker) return;
    S.ticker = setInterval(tick, 1000);
    tick();
  }

  /* ---------- 暂停 / 主题 / 关闭 ---------- */

  function updatePauseUI() {
    if (!dom.btnPause) return;
    dom.btnPause.setAttribute('aria-pressed', String(S.paused));
    if (dom.btnPauseText) dom.btnPauseText.textContent = S.paused ? '继续' : '暂停';
    dom.btnPause.title = S.paused ? '继续动效（空格）' : '暂停动效（空格）';
    var icon = dom.btnPauseIcon;
    if (icon) {
      if (S.paused) {
        icon.setAttribute('d', 'M5.5 3.5 L12 8 L5.5 12.5 Z');
        icon.setAttribute('fill', 'currentColor');
        icon.setAttribute('stroke', 'none');
      } else {
        icon.setAttribute('d', 'M5 3.5v9M11 3.5v9');
        icon.setAttribute('fill', 'none');
        icon.setAttribute('stroke', 'currentColor');
      }
    }
  }

  function togglePause(force) {
    var next = typeof force === 'boolean' ? force : !S.paused;
    S.paused = next;
    if (S.core && typeof S.core.pause === 'function') {
      try { S.core.pause(next); } catch (e) { /* 数据层失败不影响 UI 状态 */ }
    }
    updatePauseUI();
    if (S.paused) {
      clearFresh();
      cancelAllParticles();
      removeFreshDomClasses();
    }
  }

  function toggleTheme() {
    var root = document.documentElement;
    var current = root.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
    var next = current === 'light' ? 'dark' : 'light';
    root.setAttribute('data-theme', next);
    if (dom.btnTheme) {
      dom.btnTheme.setAttribute('aria-pressed', String(next === 'light'));
      dom.btnTheme.title = '切换主题（t）· 当前：' + (next === 'light' ? '浅色' : '深色');
    }
  }

  function resetShutdownButton() {
    S.shutdownArmedUntil = 0;
    if (S.shutdownTimer) { clearTimeout(S.shutdownTimer); S.shutdownTimer = null; }
    if (!dom.btnShutdown) return;
    var span = dom.btnShutdown.querySelector('span');
    if (span) span.textContent = '关闭驾驶舱';
    dom.btnShutdown.title = '关闭驾驶舱服务（会丢失本次会话内存态）';
    dom.btnShutdown.setAttribute('aria-pressed', 'false');
  }

  function handleShutdownClick() {
    var now = Date.now();
    if (S.shutdownArmedUntil && now < S.shutdownArmedUntil) {
      resetShutdownButton();
      var api = S.core && S.core.api;
      if (!api || typeof api.shutdown !== 'function') {
        toast('无法关闭：数据层未提供 shutdown 接口', 'error', 5000);
        return;
      }
      toast('已请求关闭驾驶舱服务', '', 5000);
      try {
        var result = api.shutdown();
        if (result && typeof result.then === 'function') {
          result.then(function () {
            toast('驾驶舱服务正在退出；旧会话令牌将失效', '', 5000);
          }).catch(function (err) {
            var msg = err && (err.code || err.message) ? ((err.code ? err.code + ': ' : '') + (err.message || '')) : String(err);
            toast('关闭请求失败：' + clipText(msg, 120), 'error', 6000);
          });
        }
      } catch (err) {
        toast('关闭请求失败：' + clipText(err && err.message ? err.message : String(err), 120), 'error', 6000);
      }
      return;
    }
    S.shutdownArmedUntil = now + 3000;
    if (dom.btnShutdown) {
      var span = dom.btnShutdown.querySelector('span');
      if (span) span.textContent = '确认关闭？';
      dom.btnShutdown.setAttribute('aria-pressed', 'true');
      dom.btnShutdown.title = '再次点击确认关闭：会丢失本次会话内存态（帧缓存、事件批次、红项计时）';
    }
    if (S.shutdownTimer) clearTimeout(S.shutdownTimer);
    S.shutdownTimer = setTimeout(resetShutdownButton, 3000);
    toast('再次点击“确认关闭？”：会关闭驾驶舱服务并丢失本次会话内存态。', 'warn', 3000);
  }

  function focusPanel(key) {
    var id = PANEL_KEYS[key];
    if (!id) return;
    var panel = $(id);
    if (!panel) return;
    var behavior = S.reduced ? 'auto' : 'smooth';
    try { panel.scrollIntoView({ behavior: behavior, block: 'start' }); } catch (e) { panel.scrollIntoView(); }
  }

  /* ---------- 一次性动效（fresh）与事件批次 ---------- */

  function removeClassAll(selector, cls) {
    var nodes = document.querySelectorAll(selector);
    for (var i = 0; i < nodes.length; i++) nodes[i].classList.remove(cls);
  }

  function removeFreshDomClasses() {
    removeClassAll('.chain.is-fresh', 'is-fresh');
    removeClassAll('.rm__item.is-fresh', 'is-fresh');
    removeClassAll('.topo__node.is-fresh', 'is-fresh');
    removeClassAll('.alert--new', 'alert--new');
    removeClassAll('.ev--fresh', 'ev--fresh');
    removeClassAll('.batch--fresh', 'batch--fresh');
  }

  function clearFresh() {
    S.freshChains.clear();
    S.freshRoadmap.clear();
    S.freshNodes.clear();
    if (S.freshTimer) { clearTimeout(S.freshTimer); S.freshTimer = null; }
    removeFreshDomClasses();
  }

  function addFreshTimer() {
    if (S.freshTimer) clearTimeout(S.freshTimer);
    S.freshTimer = setTimeout(clearFresh, 950);
  }

  function rosterMachines(snap) {
    var roster = snap && snap.definitions && snap.definitions.roster;
    var list = safeArr(roster && roster.machines);
    var out = [];
    var seen = new Set();
    for (var i = 0; i < list.length; i++) {
      var m = list[i];
      if (!m || m.id === undefined || m.id === null) continue;
      var id = String(m.id);
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(m);
    }
    return out;
  }

  function findWorktreeNodeKeys(key) {
    var snap = S.snapshot;
    var keys = [];
    if (!snap || !key) return keys;
    var machines = rosterMachines(snap);
    var target = String(key);
    for (var i = 0; i < machines.length; i++) {
      var m = machines[i];
      var agents = safeArr(m.agents);
      for (var j = 0; j < agents.length; j++) {
        var a = agents[j];
        if (!a) continue;
        if ((a.worktree && String(a.worktree) === target) || String(a.id) === target || target.endsWith(':' + String(a.id))) {
          keys.push('wt|' + m.id + '|' + a.id);
        }
      }
    }
    if (!keys.length) {
      for (var x = 0; x < machines.length; x++) {
        var agents2 = safeArr(machines[x].agents);
        for (var y = 0; y < agents2.length; y++) {
          var ag = agents2[y];
          if (ag && ag.worktree && target.indexOf(String(ag.worktree)) >= 0) keys.push('wt|' + machines[x].id + '|' + ag.id);
          else if (ag && ag.id && target.indexOf(String(ag.id)) >= 0) keys.push('wt|' + machines[x].id + '|' + ag.id);
        }
      }
    }
    return keys;
  }

  function addAllWorktreeNodes() {
    var machines = rosterMachines(S.snapshot);
    for (var i = 0; i < machines.length; i++) {
      var agents = safeArr(machines[i].agents);
      for (var j = 0; j < agents.length; j++) {
        if (agents[j]) S.freshNodes.add('wt|' + machines[i].id + '|' + agents[j].id);
      }
    }
  }

  function applyFreshBatch(events) {
    if (S.paused || S.reduced) return;
    var snap = S.snapshot;
    var machines = rosterMachines(snap);
    var machineById = new Map();
    var allAgentKeys = [];
    for (var i = 0; i < machines.length; i++) {
      var m = machines[i];
      machineById.set(String(m.id), m);
      var agents = safeArr(m.agents);
      for (var j = 0; j < agents.length; j++) {
        if (agents[j]) allAgentKeys.push('agent|' + m.id + '|' + agents[j].id);
      }
    }
    function addMachine(mid) {
      var resolved = resolveMachineId(mid, machines);
      if (!resolved) return;
      var mm = machineById.get(String(resolved));
      if (!mm) return;
      var ags = safeArr(mm.agents);
      for (var q = 0; q < ags.length; q++) {
        if (ags[q]) S.freshNodes.add('agent|' + mm.id + '|' + ags[q].id);
      }
    }
    for (var k = 0; k < events.length; k++) {
      var ev = events[k];
      if (!ev) continue;
      var type = ev.type;
      if (type === 'chain_added' || type === 'chain_removed' || type === 'chain_status_changed' || type === 'chain_problem_changed') {
        if (ev.key) S.freshChains.add(ev.key);
        var mid = machineOfKey(ev.key);
        if (mid) addMachine(mid);
      } else if (type === 'roadmap_item_added' || type === 'roadmap_item_removed' || type === 'roadmap_item_changed') {
        if (ev.key) S.freshRoadmap.add(ev.key);
      } else if (type === 'watcher_changed') {
        var rawWatcher = typeof ev.key === 'string' && ev.key.indexOf(':') >= 0 ? ev.key : (typeof ev.sourceId === 'string' ? ev.sourceId : '');
        var idx = rawWatcher.lastIndexOf(':');
        var agentId = idx >= 0 ? rawWatcher.slice(idx + 1) : rawWatcher;
        if (agentId) {
          for (var w = 0; w < machines.length; w++) {
            var was = safeArr(machines[w].agents);
            for (var wa = 0; wa < was.length; wa++) {
              if (was[wa] && String(was[wa].id) === agentId) S.freshNodes.add('agent|' + machines[w].id + '|' + was[wa].id);
            }
          }
        }
      } else if (type === 'worktree_changed') {
        var wtKeys = findWorktreeNodeKeys(ev.key);
        if (wtKeys.length) {
          for (var t = 0; t < wtKeys.length; t++) S.freshNodes.add(wtKeys[t]);
        } else {
          addAllWorktreeNodes();
        }
      } else if (type === 'file_added' || type === 'file_archived' || type === 'file_rewritten' || type === 'file_removed') {
        var fm = machineOfKey(ev.key);
        if (fm) addMachine(fm);
      } else if (type === 'delegation_added' || type === 'delegation_archived') {
        var pair = parseAgentPair(eventFileName(ev));
        if (pair) { addMachine(pair.from); addMachine(pair.to); }
      } else if (type === 'definition_changed') {
        for (var d = 0; d < allAgentKeys.length; d++) S.freshNodes.add(allAgentKeys[d]);
      }
    }
    if (S.freshChains.size || S.freshRoadmap.size || S.freshNodes.size) addFreshTimer();
  }

  function eventFileKind(ev) {
    if (!ev) return '';
    var snap = S.snapshot;
    if (snap && ev.key) {
      var f = S.filesByKey.get(ev.key);
      if (!f) {
        var files = safeArr(snap.state && snap.state.files);
        for (var i = 0; i < files.length; i++) {
          if (files[i] && files[i].key === ev.key) { f = files[i]; break; }
        }
      }
      if (f && f.kind) return String(f.kind);
    }
    var key = typeof ev.key === 'string' ? ev.key : '';
    var m = /:([a-zA-Z]+)\//.exec(key);
    if (m) return m[1];
    var evid = typeof ev.evidence === 'string' ? ev.evidence : '';
    var m2 = /(?:^|\/)(task|report|delegation)\//.exec(evid);
    if (m2) return m2[1];
    return '';
  }

  function collectRewrites(events, capturedAt) {
    if (!Array.isArray(events)) return;
    for (var i = 0; i < events.length; i++) {
      var ev = events[i];
      if (!ev || ev.type !== 'file_rewritten') continue;
      var id = ev.id !== undefined && ev.id !== null ? String(ev.id) : (String(ev.key) + '@' + String(ev.at));
      var exists = false;
      for (var j = 0; j < S.rewrites.length; j++) {
        if (S.rewrites[j].id === id) { exists = true; break; }
      }
      if (exists) continue;
      S.rewrites.unshift({
        id: id,
        key: ev.key ? String(ev.key) : '',
        at: ev.at || capturedAt || null,
        evidence: ev.evidence ? String(ev.evidence) : '',
        capturedAt: capturedAt || ev.at || null
      });
    }
    if (S.rewrites.length > 12) S.rewrites.length = 12;
  }

  function describeEvent(ev) {
    var type = ev && ev.type ? String(ev.type) : '';
    var from = fmtVal(ev ? ev.from : null);
    var to = fmtVal(ev ? ev.to : null);
    var evidence = ev && ev.evidence ? String(ev.evidence) : '';
    var base = evidence || (ev && ev.key ? String(ev.key) : '—');
    switch (type) {
      case 'file_added': {
        var kind = eventFileKind(ev);
        if (kind === 'task' || kind === 'report') return { text: '有新交付（依据 ' + base + '）', tag: '文件事实' };
        if (kind === 'delegation') return { text: '出现委派单文件（依据 ' + base + '）', tag: '文件事实' };
        return { text: '出现文件（依据 ' + base + '）', tag: '文件事实' };
      }
      case 'file_archived':
        return { text: '文件位置迁移至归档区（位置迁移，不等于链完成）', tag: '文件事实' };
      case 'file_rewritten':
        return { text: '信箱活跃文件内容变化（面板侧观察；依据 contentHash）', tag: '面板侧观察' };
      case 'file_removed':
        return { text: '文件不再可见（不推断原因）', tag: '文件事实' };
      case 'chain_added':
        return { text: '链出现，当前状态：' + to, tag: '' };
      case 'chain_removed':
        return { text: '链不再出现（不推断原因）', tag: '' };
      case 'chain_status_changed':
        return { text: '状态：' + from + ' → ' + to, tag: '' };
      case 'chain_problem_changed':
        return { text: '机检问题变化：' + from + ' → ' + to, tag: '' };
      case 'roadmap_item_added':
        return { text: '事项进入活路线图：' + (ev && ev.to !== undefined && ev.to !== null ? to : fmtVal(ev && ev.key)), tag: '' };
      case 'roadmap_item_removed':
        return { text: '撤出活路线图（是否出口验收完成本面板无法区分）', tag: '' };
      case 'roadmap_item_changed':
        return { text: '事项字段变化：' + from + ' → ' + to, tag: '' };
      case 'delegation_added':
        return { text: '出现委派单文件（依据 ' + base + '）', tag: '文件事实' };
      case 'delegation_archived':
        return { text: '委派单位置迁移至归档区（位置迁移）', tag: '文件事实' };
      case 'worktree_changed':
        return { text: '工作树内容变化（依据 dirty/head 变化）', tag: '文件事实' };
      case 'watcher_changed':
        return { text: 'watcher 实际值变化：' + from + ' → ' + to, tag: '' };
      case 'gate_lock_changed':
        return { text: '门禁锁记录变化：' + from + ' → ' + to + '（不推断持有者存活）', tag: '' };
      case 'definition_changed':
        return { text: '名册定义变化（roster.rev 改变，结构重排提示）', tag: '' };
      default:
        return { text: (type || 'event') + '：' + from + ' → ' + to, tag: '' };
    }
  }

  function buildEventRow(ev, animate) {
    var type = ev && ev.type ? String(ev.type) : 'event';
    var safeType = type.replace(/[^a-zA-Z0-9_-]/g, '_');
    var info = describeEvent(ev);
    var row = ce('li', 'ev ev--' + safeType + (animate ? ' ev--fresh' : ''));
    row.appendChild(ce('span', 'ev__type', type));
    var textWrap = ce('span', 'ev__text');
    textWrap.appendChild(document.createTextNode(info.text));
    if (info.tag) {
      textWrap.appendChild(document.createTextNode(' '));
      textWrap.appendChild(ce('span', 'tag tag--fact', info.tag));
    }
    row.appendChild(textWrap);
    var evid = ev && ev.evidence ? String(ev.evidence) : '—';
    var evidEl = ce('div', 'ev__evidence');
    evidEl.appendChild(document.createTextNode('依据 '));
    appendBreakable(evidEl, evid);
    evidEl.appendChild(document.createTextNode(' · 采集 ' + fmtTime(ev && ev.at)));
    row.appendChild(evidEl);
    return row;
  }

  function createBatchNode() {
    var node = ce('div', 'batch');
    node.__sig = '';
    return node;
  }

  function updateBatchNode(node, batch) {
    var sig = [batch.frameId, batch.isStatic, batch.capturedAt, batch.since, batch.events.length].join('|');
    if (node.__sig === sig) return;
    node.__sig = sig;
    clear(node);
    node.dataset.static = batch.isStatic ? 'true' : 'false';
    var animate = !batch.isStatic && !S.paused && !S.reduced;
    node.className = 'batch' + (animate ? ' batch--fresh' : '');
    node.appendChild(ce('span', 'batch__dot'));
    var head = ce('div', 'batch__head');
    head.appendChild(ce('span', 'batch__frame', '帧 #' + batch.frameId));
    head.appendChild(ce('span', 'batch__span', '自 ' + fmtTime(batch.since) + ' 至 ' + fmtTime(batch.capturedAt)));
    if (batch.isStatic) head.appendChild(ce('span', 'tag tag--fact', '首帧静态'));
    head.appendChild(ce('span', 'batch__count', batch.events.length + ' 条'));
    node.appendChild(head);
    var list = ce('ul', 'batch__list');
    for (var i = 0; i < batch.events.length; i++) list.appendChild(buildEventRow(batch.events[i], animate));
    node.appendChild(list);
  }

  function renderTimeline() {
    var list = ensureTimelineShell();
    if (!list) return;
    var batches = S.batches;
    var total = 0;
    for (var i = 0; i < batches.length; i++) total += safeArr(batches[i].events).length;
    if (!batches.length) {
      clear(list);
      list.appendChild(makeEmpty('尚无事件批次', S.snapshot ? '首帧只渲染终态；后续帧的新事件才显示为批次并播一次性动效。' : '等待数据。'));
    } else {
      reconcile(list, batches, function (b) { return 'batch:' + b.frameId; }, createBatchNode, updateBatchNode);
    }
    if (dom.timelineMeta) dom.timelineMeta.textContent = batches.length ? (batches.length + ' 批 · ' + total + ' 条') : '尚无事件';
  }

  /* ---------- 协议红项 + 面板侧观察 ---------- */

  function createAlertCard() {
    var node = ce('article', 'alert');
    node.__sig = '';
    return node;
  }

  function updateAlertCard(node, alert) {
    var level = alert.level === 'red' ? 'red' : 'watch';
    var frames = Number(alert.frames);
    var sig = [alert.key, level, alert.sourceId, alert.code, alert.detail, alert.firstSeenAt, alert.frames].join('|');
    if (node.__sig === sig) return;
    node.__sig = sig;
    node.className = 'alert ' + (level === 'red' ? 'alert--red' : 'alert--watch');
    node.dataset.key = alert.key ? String(alert.key) : '';
    clear(node);
    node.appendChild(ce('span', 'alert__code', alert.code ? String(alert.code) : 'ALERT'));
    var meta = ce('span', 'alert__meta');
    meta.textContent = '首见 ' + fmtTime(alert.firstSeenAt) + ' · 持续 ' + (Number.isFinite(frames) ? frames : 1) + ' 帧';
    meta.title = '首见 ' + String(alert.firstSeenAt || '—');
    node.appendChild(meta);
    node.appendChild(ce('span', 'alert__detail', alert.detail ? String(alert.detail) : '—'));
    var tags = ce('div', 'alert__tags');
    if (level === 'watch') tags.appendChild(ce('span', 'badge badge--amber', '新发现 · 待确认'));
    else tags.appendChild(ce('span', 'tag', '机检红项'));
    if (alert.sourceId) tags.appendChild(ce('span', 'tag tag--mono', String(alert.sourceId)));
    node.appendChild(tags);
  }

  function renderAlerts() {
    var list = ensureAlertsShells();
    if (!list) return;
    var snap = S.snapshot;
    var alerts = safeArr(snap && snap.alerts);
    var animateNew = S.everRendered && !S.paused && !S.reduced;
    if (!alerts.length) {
      clear(list);
      list.appendChild(makeEmpty('无协议级异常（这不等于一切正常）', '红项仅来自机检结论（chain / roadmap / worktree）；框架不可观测项见右下区块。'));
    } else {
      reconcile(list, alerts, function (a) { return 'alert:' + (a && (a.key || a.code || '')); }, createAlertCard, function (node, alert, isNew) {
        updateAlertCard(node, alert);
        if (isNew && animateNew) node.classList.add('alert--new');
      });
    }
    var obs = dom.alertObs;
    if (obs) {
      clear(obs);
      if (S.rewrites.length) {
        var title = ce('div', 'loc__title');
        title.appendChild(document.createTextNode('面板侧观察'));
        title.appendChild(ce('span', 'tag tag--fact', '文件事实'));
        obs.appendChild(title);
        for (var i = 0; i < S.rewrites.length; i++) {
          var r = S.rewrites[i];
          var card = ce('article', 'alert alert--fact');
          card.appendChild(ce('span', 'alert__code', 'file_rewritten'));
          card.appendChild(ce('span', 'alert__meta', '采集 ' + fmtTime(r.at || r.capturedAt)));
          card.appendChild(ce('span', 'alert__detail', '信箱活跃文件内容变化（面板侧观察，非协议红项）：' + (r.key || r.evidence || '—')));
          var tags = ce('div', 'alert__tags');
          tags.appendChild(ce('span', 'tag tag--fact', '面板侧观察'));
          if (r.evidence) tags.appendChild(ce('span', 'tag tag--mono', String(r.evidence)));
          card.appendChild(tags);
          obs.appendChild(card);
        }
      }
    }
    var red = 0;
    var watch = 0;
    for (var j = 0; j < alerts.length; j++) {
      if (!alerts[j]) continue;
      if (alerts[j].level === 'red') red++;
      else if (alerts[j].level === 'watch') watch++;
    }
    if (dom.alertsMeta) dom.alertsMeta.textContent = '红 ' + red + ' · 待确认 ' + watch + (S.rewrites.length ? ' · 观察 ' + S.rewrites.length : '');
  }

  /* ---------- 数据源健康度 ---------- */

  function renderSources() {
    var snap = S.snapshot;
    var body = dom.sourcesBody;
    if (!snap || !body) return;
    var info = collectSourceRows(snap);
    var scroll = body.scrollTop;
    clear(body);
    for (var i = 0; i < info.rows.length; i++) {
      var row = info.rows[i];
      var src = row.source || {};
      var state = src.state ? String(src.state) : 'unknown';
      var el = ce('div', 'src');
      el.dataset.state = state;
      var dotCls = 'dot--void';
      var stateText = '未知';
      var barW = 0;
      if (state === 'ok') {
        dotCls = 'dot--ok';
        stateText = '正常';
        if (src.exit !== null && src.exit !== undefined && Number(src.exit) !== 0) stateText = '正常 · exit ' + String(src.exit);
        barW = clamp((Number(src.durationMs) || 0) / 1000 * 100, 3, 100);
      } else if (state === 'error') {
        dotCls = 'dot--err';
        stateText = '不可用' + (src.code ? ' · ' + String(src.code) : '');
        barW = 100;
      } else if (state === 'timeout') {
        dotCls = 'dot--warn';
        stateText = '超时' + (src.code ? ' · ' + String(src.code) : '');
        barW = 100;
      } else if (state === 'disabled') {
        dotCls = 'dot--void';
        stateText = '未启用';
        barW = 0;
      } else {
        dotCls = 'dot--void';
        stateText = '未知';
        barW = 0;
      }
      el.appendChild(ce('span', 'dot ' + dotCls));
      var name = ce('span', 'src__name', row.name);
      name.title = (row.watcher ? 'watcher 源 · ' : '数据源 · ') + row.name;
      el.appendChild(name);
      el.appendChild(ce('span', 'src__state', stateText));
      var bar = ce('div', 'src__bar');
      var fill = ce('i');
      fill.style.width = barW + '%';
      bar.appendChild(fill);
      el.appendChild(bar);
      var meta = ce('div', 'src__meta');
      meta.appendChild(ce('span', '', 'exit ' + (src.exit === null || src.exit === undefined ? '—' : String(src.exit))));
      if (src.code) meta.appendChild(ce('span', '', 'code ' + String(src.code)));
      meta.appendChild(ce('span', '', '尝试 ' + fmtTime(src.attemptedAt)));
      meta.appendChild(ce('span', '', '成功 ' + fmtTime(src.lastSuccessAt)));
      meta.appendChild(ce('span', '', '耗时 ' + (src.durationMs === null || src.durationMs === undefined ? '—' : String(src.durationMs) + 'ms')));
      el.appendChild(meta);
      if ((state === 'error' || state === 'timeout') && src.detail) {
        var detail = ce('div', 'src__meta');
        detail.style.color = 'var(--red-2)';
        detail.style.wordBreak = 'break-word';
        detail.textContent = 'detail: ' + String(src.detail);
        el.appendChild(detail);
      }
      if (src.detail) el.title = String(src.detail);
      body.appendChild(el);
    }
    if (!info.rows.length) body.appendChild(makeEmpty('无数据源记录', '快照中未提供 sources 字段'));
    body.scrollTop = scroll;
    if (dom.sourcesMeta) dom.sourcesMeta.textContent = info.ok + '/' + info.total + ' 正常' + (info.bad ? ' · 失败 ' + info.bad : '');
  }

  /* ---------- 拓扑：确定性布局、keyed 节点、粒子轨迹 ---------- */

  var TOPO = {
    top: 20,
    laneX: 64,
    laneH: 166,
    laneGap: 18,
    minLaneW: 520,
    coordX: 84,
    coordY: 64,
    nodeW: 150,
    nodeH: 48,
    mailX: 270,
    mailW: 92,
    mailH: 30,
    mailTaskY: 8,
    mailReportY: 42,
    execX: 408,
    execGap: 186,
    wtY: 118,
    wtW: 150,
    wtH: 34
  };

  function round1(n) { return Math.round(n * 10) / 10; }

  function quadPath(x1, y1, cx, cy, x2, y2) {
    return 'M ' + round1(x1) + ' ' + round1(y1) + ' Q ' + round1(cx) + ' ' + round1(cy) + ' ' + round1(x2) + ' ' + round1(y2);
  }

  function resolveMachineId(mid, machines) {
    if (mid === null || mid === undefined) return null;
    var s = String(mid);
    for (var i = 0; i < machines.length; i++) {
      if (String(machines[i].id) === s) return s;
    }
    if (machines.length === 1) return String(machines[0].id);
    return null;
  }

  function localWorktrees(snap) {
    return safeArr(snap && snap.state && snap.state.local && snap.state.local.worktrees);
  }

  function findLocalWorktree(wts, agent) {
    if (!agent) return null;
    var names = [];
    if (agent.worktree) names.push(String(agent.worktree));
    if (agent.id) names.push(String(agent.id));
    for (var i = 0; i < wts.length; i++) {
      var w = wts[i];
      if (!w) continue;
      var alias = w.alias ? String(w.alias) : '';
      var base = typeof w.path === 'string' ? w.path.split(/[\\/]/).filter(Boolean).pop() : '';
      for (var j = 0; j < names.length; j++) {
        if (alias && alias === names[j]) return w;
        if (base && base === names[j]) return w;
      }
    }
    return null;
  }

  function computeTopo(snap) {
    var machines = rosterMachines(snap);
    var result = { lanes: [], nodes: [], edges: [], width: 640, height: 240, empty: true };
    if (!machines.length) return result;
    result.empty = false;
    var wts = localWorktrees(snap);
    var chains = safeArr(snap && snap.state && snap.state.chains);
    var chainOk = !!(snap && snap.sources && snap.sources.chain && snap.sources.chain.state === 'ok');
    var files = safeArr(snap && snap.state && snap.state.files);
    var machineIds = new Set();
    for (var mi = 0; mi < machines.length; mi++) machineIds.add(String(machines[mi].id));
    var chainsByMachine = new Map();
    for (var ci = 0; ci < chains.length; ci++) {
      var ch = chains[ci];
      if (!ch) continue;
      var resolved = resolveMachineId(ch.machine || machineOfKey(ch.key), machines);
      if (!resolved) continue;
      if (!chainsByMachine.has(resolved)) chainsByMachine.set(resolved, []);
      chainsByMachine.get(resolved).push(ch);
    }
    var maxLaneW = TOPO.minLaneW;

    machines.forEach(function (machine, idx) {
      var mid = String(machine.id);
      var laneTop = TOPO.top + idx * (TOPO.laneH + TOPO.laneGap);
      var agents = safeArr(machine.agents).filter(function (a) { return a && a.id !== undefined && a.id !== null; });
      var coord = null;
      var others = [];
      for (var ai = 0; ai < agents.length; ai++) {
        if (!coord && agents[ai].role === 'coordinator') coord = agents[ai];
        else others.push(agents[ai]);
      }
      var contentRight = others.length
        ? (TOPO.execX + (others.length - 1) * TOPO.execGap + TOPO.nodeW)
        : (TOPO.mailX + TOPO.mailW);
      var laneW = Math.max(TOPO.minLaneW, contentRight - TOPO.laneX + 26);
      if (laneW > maxLaneW) maxLaneW = laneW;
      result.lanes.push({
        key: 'lane|' + mid,
        x: TOPO.laneX,
        y: laneTop,
        w: laneW,
        h: TOPO.laneH,
        label: mid + (machine.host ? ' · ' + String(machine.host) : '')
      });
      var machineChains = chainsByMachine.get(mid) || [];
      var coordKey = coord ? ('agent|' + mid + '|' + coord.id) : null;
      var execInfos = [];

      function addAgentNode(agent, x) {
        var key = 'agent|' + mid + '|' + agent.id;
        var isCoord = !!(coord && agent === coord);
        var roleText = String(agent.role || 'agent');
        var chainMeta = '链 —';
        if (chainOk) {
          var count = 0;
          if (isCoord) {
            count = machineChains.length;
          } else {
            for (var k = 0; k < machineChains.length; k++) {
              if (machineChains[k] && machineChains[k].assignee === agent.id) count++;
            }
          }
          chainMeta = '链 ' + count;
        }
        result.nodes.push({
          key: key,
          type: 'agent',
          agentId: String(agent.id),
          machineId: mid,
          x: x,
          y: laneTop + TOPO.coordY,
          w: TOPO.nodeW,
          h: TOPO.nodeH,
          cls: 'topo__node ' + (isCoord ? 'topo__node--coordinator' : 'topo__node--executor'),
          name: String(agent.id),
          role: roleText + ' · ' + mid,
          meta: chainMeta,
          title: String(agent.id) + ' · ' + roleText + ' · 机器 ' + mid + (machine.host ? ' (' + String(machine.host) + ')' : ''),
          search: [agent.id, roleText, mid, machine.host || '', agent.worktree || '', chainMeta, isCoord ? '主脑 coordinator' : '执行者 executor'].join(' ').toLowerCase()
        });

        var wt = findLocalWorktree(wts, agent);
        var observable = !!(wt && wt.remote !== true);
        var hasWtDef = agent.worktree !== null && agent.worktree !== undefined && agent.worktree !== '';
        if (!observable && !hasWtDef && !wt) return { key: key, agent: agent, x: x };
        var wtKey = 'wt|' + mid + '|' + agent.id;
        var wtNode;
        if (observable) {
          var flags = [];
          if (wt.missing) flags.push('missing');
          if (wt.conflictsMain) flags.push('conflictsMain');
          if (wt.mailboxAbnormal) flags.push('mailboxAbnormal');
          if (wt.registered === false) flags.push('未注册');
          var dirtyN = safeArr(wt.dirty).length;
          var headPart = wt.branch ? String(wt.branch) : (wt.detached ? 'detached' : shortHash(wt.head));
          var metaParts = [headPart];
          if (dirtyN) metaParts.push('dirty ' + dirtyN);
          var flagLabels = { missing: '缺失', conflictsMain: '撞主树', mailboxAbnormal: '信箱异常', '未注册': '未注册' };
          for (var fi = 0; fi < flags.length; fi++) metaParts.push(flagLabels[flags[fi]] || flags[fi]);
          var metaRaw = metaParts.join(' · ');
          wtNode = {
            key: wtKey,
            type: 'worktree',
            machineId: mid,
            x: x,
            y: laneTop + TOPO.wtY,
            w: TOPO.wtW,
            h: TOPO.wtH,
            cls: 'topo__node',
            name: truncateText(String(wt.alias || agent.worktree || 'worktree'), 18),
            role: '',
            meta: truncateText(metaRaw, 26),
            title: '工作树 ' + String(wt.alias || agent.worktree || '') + ' · ' + metaRaw,
            search: [wt.alias || '', agent.worktree || '', 'worktree 工作树', headPart, flags.join(' ')].join(' ').toLowerCase()
          };
        } else {
          var wtLabel = agent.worktree ? String(agent.worktree) : '工作树';
          wtNode = {
            key: wtKey,
            type: 'worktree',
            machineId: mid,
            x: x,
            y: laneTop + TOPO.wtY,
            w: TOPO.wtW,
            h: TOPO.wtH,
            cls: 'topo__node topo__node--void',
            name: truncateText(wtLabel, 18),
            role: '',
            meta: '不可观测',
            title: wtLabel + ' · 不可观测（他机运行态仅信箱同步）',
            search: [wtLabel, '不可观测', mid, agent.id].join(' ').toLowerCase()
          };
        }
        result.nodes.push(wtNode);
        result.edges.push({
          id: 'wt:' + mid + ':' + agent.id,
          type: 'wt',
          from: key,
          to: wtKey,
          d: 'M ' + round1(x + TOPO.nodeW / 2) + ' ' + round1(laneTop + TOPO.coordY + TOPO.nodeH) + ' L ' + round1(x + TOPO.nodeW / 2) + ' ' + round1(laneTop + TOPO.wtY)
        });
        return { key: key, agent: agent, x: x };
      }

      if (coord) addAgentNode(coord, TOPO.coordX);
      for (var oi = 0; oi < others.length; oi++) {
        var ox = TOPO.execX + oi * TOPO.execGap;
        execInfos.push(addAgentNode(others[oi], ox));
      }

      var taskMbKey = 'mb-task|' + mid;
      var reportMbKey = 'mb-report|' + mid;
      result.nodes.push({
        key: taskMbKey,
        type: 'mailbox',
        machineId: mid,
        x: TOPO.mailX,
        y: laneTop + TOPO.mailTaskY,
        w: TOPO.mailW,
        h: TOPO.mailH,
        cls: 'topo__node topo__node--mailbox',
        name: 'task/',
        role: '信箱',
        meta: '',
        title: '信箱入口 ' + mid + '/task/（任务书落箱）',
        search: ['task/', '信箱', 'mailbox', mid].join(' ').toLowerCase()
      });
      result.nodes.push({
        key: reportMbKey,
        type: 'mailbox',
        machineId: mid,
        x: TOPO.mailX,
        y: laneTop + TOPO.mailReportY,
        w: TOPO.mailW,
        h: TOPO.mailH,
        cls: 'topo__node topo__node--mailbox',
        name: 'report/',
        role: '信箱',
        meta: '',
        title: '信箱入口 ' + mid + '/report/（报告落箱）',
        search: ['report/', '信箱', 'mailbox', mid].join(' ').toLowerCase()
      });

      if (coordKey) {
        var coordRight = TOPO.coordX + TOPO.nodeW;
        result.edges.push({
          id: 'task:' + mid + ':' + coord.id + '->mb-task',
          type: 'task',
          from: coordKey,
          to: taskMbKey,
          d: quadPath(coordRight, laneTop + 78, 252, laneTop + 40, TOPO.mailX, laneTop + 23)
        });
        result.edges.push({
          id: 'report:' + mid + ':mb-report->' + coord.id,
          type: 'report',
          from: reportMbKey,
          to: coordKey,
          d: quadPath(TOPO.mailX, laneTop + 57, 252, laneTop + 75, coordRight, laneTop + 92)
        });
        for (var ei = 0; ei < execInfos.length; ei++) {
          var info = execInfos[ei];
          var midX = (coordRight + info.x) / 2;
          result.edges.push({
            id: 'task:' + mid + ':' + coord.id + '->' + info.agent.id,
            type: 'task',
            from: coordKey,
            to: info.key,
            d: quadPath(coordRight, laneTop + 78, midX, laneTop + 74, info.x, laneTop + 78)
          });
          result.edges.push({
            id: 'report:' + mid + ':' + info.agent.id + '->' + coord.id,
            type: 'report',
            from: info.key,
            to: coordKey,
            d: quadPath(info.x, laneTop + 92, midX, laneTop + 128, coordRight, laneTop + 92)
          });
          // v1 无 notice 清单（chain-status --json 不输出），不画 notice 边
        }
      }
    });

    // v1 不解析委派单文件名画机间连线（文件名解析未授权）；委派单只在本地运行态列表中展示

    for (var lw = 0; lw < result.lanes.length; lw++) result.lanes[lw].w = maxLaneW;
    result.width = Math.max(640, TOPO.laneX + maxLaneW + 26);
    result.height = TOPO.top + machines.length * (TOPO.laneH + TOPO.laneGap) + 6;
    return result;
  }

  function createLaneNode() {
    var g = sv('g', { class: 'topo__lane-group' });
    g.appendChild(sv('rect', { class: 'topo__lane', rx: 14, ry: 14 }));
    g.appendChild(sv('text', { class: 'topo__lane-label' }));
    return g;
  }

  function updateLaneNode(g, lane) {
    var rect = g.children[0];
    var text = g.children[1];
    rect.setAttribute('x', round1(lane.x));
    rect.setAttribute('y', round1(lane.y));
    rect.setAttribute('width', round1(lane.w));
    rect.setAttribute('height', round1(lane.h));
    text.setAttribute('x', round1(lane.x + 12));
    text.setAttribute('y', round1(lane.y + 16));
    if (text.textContent !== lane.label) text.textContent = lane.label;
  }

  function createEdgeEl() {
    return sv('path', { class: 'topo__edge' });
  }

  function updateEdgeEl(el, item, edgeMap) {
    el.__key = item.id;
    el.__id = item.id;
    el.__from = item.from;
    el.__to = item.to;
    el.__baseCls = 'topo__edge' + (item.type && item.type !== 'wt' ? ' topo__edge--' + item.type : '');
    el.setAttribute('d', item.d);
    el.setAttribute('marker-end', 'url(#topoArrow)');
    edgeMap.set(item.id, { id: item.id, type: item.type, from: item.from, to: item.to, pathEl: el });
  }

  function createTopoNodeEl() {
    var g = sv('g', { class: 'topo__node' });
    g.__title = sv('title');
    g.__rect = sv('rect', { class: 'topo__node-box', rx: 10, ry: 10 });
    g.__name = sv('text', { class: 'topo__node-name' });
    g.__role = sv('text', { class: 'topo__node-role' });
    g.__meta = sv('text', { class: 'topo__node-meta' });
    g.appendChild(g.__title);
    g.appendChild(g.__rect);
    g.appendChild(g.__name);
    g.appendChild(g.__role);
    g.appendChild(g.__meta);
    g.addEventListener('click', function (e) {
      e.stopPropagation();
      var key = g.__key;
      if (!key) return;
      S.selectedNode = key;
      applyTopoClasses();
    });
    return g;
  }

  function updateTopoNodeEl(g, item) {
    g.__key = item.key;
    g.__baseCls = item.cls || 'topo__node';
    g.__search = item.search || '';
    g.setAttribute('transform', 'translate(' + round1(item.x) + ' ' + round1(item.y) + ')');
    g.__rect.setAttribute('width', round1(item.w));
    g.__rect.setAttribute('height', round1(item.h));
    if (g.__title.textContent !== (item.title || '')) g.__title.textContent = item.title || '';
    g.__name.setAttribute('x', 10);
    g.__role.setAttribute('x', 10);
    g.__meta.setAttribute('x', 10);
    if (item.type === 'worktree') {
      g.__name.setAttribute('y', 14);
      g.__role.style.display = 'none';
      g.__meta.style.display = '';
      g.__meta.setAttribute('y', 27);
      g.__role.textContent = '';
    } else if (item.type === 'mailbox') {
      g.__name.setAttribute('y', 13);
      g.__role.style.display = '';
      g.__role.setAttribute('y', 25);
      g.__meta.style.display = 'none';
      g.__meta.textContent = '';
    } else {
      g.__name.setAttribute('y', 18);
      g.__role.style.display = '';
      g.__meta.style.display = '';
      g.__role.setAttribute('y', 31);
      g.__meta.setAttribute('y', 42);
    }
    if (g.__name.textContent !== String(item.name || '')) g.__name.textContent = String(item.name || '');
    if (g.__role.textContent !== String(item.role || '')) g.__role.textContent = String(item.role || '');
    if (g.__meta.textContent !== String(item.meta || '')) g.__meta.textContent = String(item.meta || '');
  }

  function applyTopoTransform() {
    if (!dom.topo || !dom.topo.viewport) return;
    dom.topo.viewport.setAttribute('transform', 'translate(' + round1(S.panX) + ' ' + round1(S.panY) + ') scale(' + Math.round(S.zoom * 1000) / 1000 + ')');
  }

  function applyTopoClasses() {
    var topo = dom.topo;
    if (!topo) return;
    var sel = S.selectedNode;
    var q = S.search.trim().toLowerCase();
    var nodeEls = Array.prototype.slice.call(topo.nodes.children);
    var edgeEls = Array.prototype.slice.call(topo.edges.children);
    var relatedNodes = new Set();
    if (sel) {
      relatedNodes.add(sel);
      for (var e = 0; e < edgeEls.length; e++) {
        if (edgeEls[e].__from === sel || edgeEls[e].__to === sel) {
          relatedNodes.add(edgeEls[e].__from);
          relatedNodes.add(edgeEls[e].__to);
        }
      }
    }
    var matchSet = null;
    if (q) {
      matchSet = new Set();
      for (var n = 0; n < nodeEls.length; n++) {
        if (String(nodeEls[n].__search || '').indexOf(q) >= 0) matchSet.add(nodeEls[n].__key);
      }
    }
    var freshActive = !!(S.freshNodes && S.freshNodes.size && !S.paused && !S.reduced);
    for (var i = 0; i < nodeEls.length; i++) {
      var node = nodeEls[i];
      var key = node.__key;
      var cls = [node.__baseCls || 'topo__node'];
      var selHere = !!(sel && sel === key);
      var related = !sel || relatedNodes.has(key);
      var matched = !q || (matchSet && matchSet.has(key));
      if (selHere) cls.push('is-selected');
      if (q && matched) cls.push('is-hot');
      if ((sel && !related) || (q && !matched)) cls.push('is-dim');
      if (freshActive && S.freshNodes.has(key)) cls.push('is-fresh');
      node.setAttribute('class', cls.join(' '));
    }
    for (var j = 0; j < edgeEls.length; j++) {
      var edge = edgeEls[j];
      var ecls = [edge.__baseCls || 'topo__edge'];
      var incident = !!(sel && (edge.__from === sel || edge.__to === sel));
      var erelated = !sel || incident;
      var bothMatch = !q || (matchSet && matchSet.has(edge.__from) && matchSet.has(edge.__to));
      if (sel && incident) ecls.push('is-hot');
      if (q && bothMatch) ecls.push('is-hot');
      if ((sel && !erelated) || (q && !bothMatch)) ecls.push('is-dim');
      edge.setAttribute('class', ecls.join(' '));
    }
  }

  function renderTopo() {
    var topo = dom.topo;
    var snap = S.snapshot;
    if (!topo || !snap) return;
    var data = computeTopo(snap);
    if (data.empty) {
      S.topoSize = { w: 640, h: 240 };
      topo.svg.setAttribute('viewBox', '0 0 640 240');
      topo.empty.style.display = '';
      topo.empty.textContent = '名册不可观测（config 源无机器域）';
      clear(topo.lanes);
      clear(topo.edges);
      clear(topo.nodes);
      S.topoEdges = new Map();
      S.topoNodes = new Map();
      applyTopoTransform();
      return;
    }
    topo.empty.style.display = 'none';
    S.topoSize = { w: data.width, h: data.height };
    topo.svg.setAttribute('viewBox', '0 0 ' + data.width + ' ' + data.height);
    var nextEdges = new Map();
    var nextNodes = new Map();
    reconcile(topo.lanes, data.lanes, function (l) { return l.key; }, createLaneNode, updateLaneNode);
    reconcile(topo.edges, data.edges, function (e) { return e.id; }, createEdgeEl, function (el, item) { updateEdgeEl(el, item, nextEdges); });
    reconcile(topo.nodes, data.nodes, function (n) { return n.key; }, createTopoNodeEl, function (el, item) {
      updateTopoNodeEl(el, item);
      nextNodes.set(item.key, { el: el, item: item });
    });
    S.topoEdges = nextEdges;
    S.topoNodes = nextNodes;
    if (S.selectedNode && !nextNodes.has(S.selectedNode)) S.selectedNode = null;
    applyTopoTransform();
    applyTopoClasses();
    flushParticles();
  }

  function applyZoom(next) {
    var clamped = clamp(next, 0.5, 2.6);
    var k = clamped / S.zoom;
    var cx = S.topoSize.w / 2;
    var cy = S.topoSize.h / 2;
    S.panX = cx - k * (cx - S.panX);
    S.panY = cy - k * (cy - S.panY);
    S.zoom = clamped;
    applyTopoTransform();
  }

  function resetTopoView() {
    S.zoom = 1;
    S.panX = 0;
    S.panY = 0;
    applyTopoTransform();
  }

  function bindTopoInteractions() {
    var svg = dom.topoSvg;
    if (!svg) return;
    svg.addEventListener('wheel', function (e) {
      e.preventDefault();
      var factor = Math.exp(-e.deltaY * 0.0012);
      applyZoom(S.zoom * factor);
    }, { passive: false });
    svg.addEventListener('pointerdown', function (e) {
      if (e.button !== undefined && e.button !== 0) return;
      var target = e.target;
      if (target && target.closest && target.closest('.topo__node')) return;
      S.dragging = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, panX: S.panX, panY: S.panY, moved: false };
      try { svg.setPointerCapture(e.pointerId); } catch (err) { /* 忽略不支持捕获的环境 */ }
    });
    svg.addEventListener('pointermove', function (e) {
      var d = S.dragging;
      if (!d || d.pointerId !== e.pointerId) return;
      var dx = e.clientX - d.startX;
      var dy = e.clientY - d.startY;
      if (!d.moved && (Math.abs(dx) > 3 || Math.abs(dy) > 3)) {
        d.moved = true;
        svg.classList.add('is-panning');
      }
      if (!d.moved) return;
      var rect = svg.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      var scale = Math.min(rect.width / S.topoSize.w, rect.height / S.topoSize.h) || 1;
      S.panX = d.panX + dx / scale;
      S.panY = d.panY + dy / scale;
      applyTopoTransform();
    });
    function endDrag(e) {
      var d = S.dragging;
      if (!d || d.pointerId !== e.pointerId) return;
      try { svg.releasePointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
      svg.classList.remove('is-panning');
      S.dragging = null;
      if (!d.moved && S.selectedNode) {
        S.selectedNode = null;
        applyTopoClasses();
      }
    }
    svg.addEventListener('pointerup', endDrag);
    svg.addEventListener('pointercancel', endDrag);
    if (dom.topoZoomIn) dom.topoZoomIn.addEventListener('click', function () { applyZoom(S.zoom * 1.2); });
    if (dom.topoZoomOut) dom.topoZoomOut.addEventListener('click', function () { applyZoom(S.zoom / 1.2); });
    if (dom.topoReset) dom.topoReset.addEventListener('click', function () { resetTopoView(); });
  }

  function findAgentNodeKey(agentId, machineHint, machines) {
    var hint = resolveMachineId(machineHint, machines);
    if (hint) {
      for (var i = 0; i < machines.length; i++) {
        if (String(machines[i].id) !== hint) continue;
        var list = safeArr(machines[i].agents);
        for (var j = 0; j < list.length; j++) {
          if (list[j] && String(list[j].id) === String(agentId)) return 'agent|' + hint + '|' + list[j].id;
        }
      }
    }
    var found = null;
    for (var m = 0; m < machines.length; m++) {
      var ags = safeArr(machines[m].agents);
      for (var a = 0; a < ags.length; a++) {
        if (ags[a] && String(ags[a].id) === String(agentId)) {
          if (found) return null;
          found = 'agent|' + String(machines[m].id) + '|' + ags[a].id;
        }
      }
    }
    return found;
  }

  function spawnParticleForEvent(ev) {
    if (!S.snapshot || S.paused || S.reduced) return;
    var kind = eventFileKind(ev);
    if (kind !== 'task' && kind !== 'report') return;
    var pair = parseAgentPair(eventFileName(ev));
    if (!pair) return;
    var machines = rosterMachines(S.snapshot);
    var hint = machineOfKey(ev.key);
    var fromKey = findAgentNodeKey(pair.from, hint, machines);
    var toKey = findAgentNodeKey(pair.to, hint, machines);
    if (!fromKey || !toKey || fromKey === toKey) return;
    var edges = Array.from(S.topoEdges.values());
    var edge = null;
    for (var i = 0; i < edges.length; i++) {
      if (edges[i].type === kind && edges[i].from === fromKey && edges[i].to === toKey) { edge = edges[i]; break; }
    }
    if (!edge) {
      for (var j = 0; j < edges.length; j++) {
        if (edges[j].type === kind && (edges[j].from === fromKey || edges[j].to === fromKey)) { edge = edges[j]; break; }
      }
    }
    if (!edge) return;
    spawnParticle(edge.id, kind);
  }

  function spawnParticle(edgeId, kind) {
    if (S.paused || S.reduced) return;
    var topo = dom.topo;
    if (!topo || S.particles.length >= 12) return;
    var edge = S.topoEdges.get(edgeId);
    if (!edge || !edge.pathEl || !edge.pathEl.isConnected) return;
    var total = 0;
    try { total = edge.pathEl.getTotalLength(); } catch (e) { total = 0; }
    if (!total) return;
    var dot = sv('circle', { r: 4, cx: 0, cy: 0, class: 'topo__particle topo__particle--' + kind });
    topo.particles.appendChild(dot);
    var rec = { edgeId: edgeId, dot: dot, raf: 0, done: false };
    S.particles.push(rec);
    var start = performance.now();
    var dur = 1400;
    function step(ts) {
      if (rec.done) return;
      if (S.paused || S.reduced) { cancelParticle(rec); return; }
      var current = S.topoEdges.get(edgeId);
      if (!current || !current.pathEl || !current.pathEl.isConnected) { cancelParticle(rec); return; }
      var p = clamp((ts - start) / dur, 0, 1);
      var eased = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
      var len = 0;
      try { len = current.pathEl.getTotalLength() || total; } catch (e) { len = total; }
      var pt = current.pathEl.getPointAtLength(len * eased);
      dot.setAttribute('cx', round1(pt.x));
      dot.setAttribute('cy', round1(pt.y));
      if (p >= 1) { cancelParticle(rec); return; }
      rec.raf = requestAnimationFrame(step);
    }
    rec.raf = requestAnimationFrame(step);
  }

  function cancelParticle(rec) {
    if (!rec || rec.done) return;
    rec.done = true;
    if (rec.raf) cancelAnimationFrame(rec.raf);
    if (rec.dot && rec.dot.parentNode) rec.dot.parentNode.removeChild(rec.dot);
    var idx = S.particles.indexOf(rec);
    if (idx >= 0) S.particles.splice(idx, 1);
  }

  function cancelAllParticles() {
    var list = S.particles.slice();
    for (var i = 0; i < list.length; i++) cancelParticle(list[i]);
  }

  function flushParticles() {
    if (!S.pendingParticles.length) return;
    if (S.paused || S.reduced) {
      S.pendingParticles = [];
      return;
    }
    var events = S.pendingParticles;
    S.pendingParticles = [];
    for (var i = 0; i < events.length; i++) spawnParticleForEvent(events[i]);
  }

  /* ---------- 任务链矩阵 + 版本轨 ---------- */

  function chainSortCompare(a, b) {
    var sa = a && a.status !== undefined ? String(a.status) : '';
    var sb = b && b.status !== undefined ? String(b.status) : '';
    var ra = Object.prototype.hasOwnProperty.call(CHAIN_STATUS_RANK, sa) ? CHAIN_STATUS_RANK[sa] : 99;
    var rb = Object.prototype.hasOwnProperty.call(CHAIN_STATUS_RANK, sb) ? CHAIN_STATUS_RANK[sb] : 99;
    if (ra !== rb) return ra - rb;
    var ba = String((a && (a.base || a.key)) || '');
    var bb = String((b && (b.base || b.key)) || '');
    var cmp = ba.localeCompare(bb);
    if (cmp !== 0) return cmp;
    return String((a && a.key) || '').localeCompare(String((b && b.key) || ''));
  }

  function entrySortCompare(a, b) {
    var ra = Number(a && a.round) || 0;
    var rb = Number(b && b.round) || 0;
    if (ra !== rb) return ra - rb;
    var va = Number(a && a.revision) || 0;
    var vb = Number(b && b.revision) || 0;
    if (va !== vb) return va - vb;
    var la = a && a.lifecycle === 'cancel_requested' ? 1 : 0;
    var lb = b && b.lifecycle === 'cancel_requested' ? 1 : 0;
    if (la !== lb) return la - lb;
    var ka = a && a.kind === 'report' ? 1 : 0;
    var kb = b && b.kind === 'report' ? 1 : 0;
    if (ka !== kb) return ka - kb;
    return String((a && a.name) || '').localeCompare(String((b && b.name) || ''));
  }

  function normalizeRel(p) {
    return String(p === null || p === undefined ? '' : p).replace(/\\/g, '/');
  }

  function findEntryFile(chain, entry) {
    var snap = S.snapshot;
    if (!snap || !entry) return null;
    var machine = chain && chain.machine ? String(chain.machine) : (machineOfKey(chain && chain.key) || '');
    var kind = entry.kind ? String(entry.kind) : '';
    var fullName = String(entry.name || '');
    var bareName = fullName;
    if (kind && bareName.indexOf(kind + '-') === 0) bareName = bareName.slice(kind.length + 1);
    var exactFull = machine + ':' + kind + '/' + fullName;
    var exactBare = machine + ':' + kind + '/' + bareName;
    var found = S.filesByKey.get(exactFull) || S.filesByKey.get(exactBare) || null;
    if (found) return found;
    var files = safeArr(snap.state && snap.state.files);
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      if (!f || f.kind !== entry.kind) continue;
      if (f.key === exactFull || f.key === exactBare) return f;
      var rel = normalizeRel(f.rootRelPath);
      var segs = rel.split('/').filter(Boolean);
      var baseName = segs[segs.length - 1] || '';
      if (rel.indexOf('/' + kind + '/') < 0 && rel.indexOf(kind + '/') !== 0) continue;
      if (baseName === fullName || baseName === bareName) return f;
      if (kind && baseName === kind + '-' + bareName) return f;
    }
    return null;
  }

  function computeChainLastFact() {
    S.chainLastFact = new Map();
    var snap = S.snapshot;
    if (!snap) return;
    var chains = safeArr(snap.state && snap.state.chains);
    for (var i = 0; i < chains.length; i++) {
      var chain = chains[i];
      if (!chain) continue;
      var max = null;
      var entries = safeArr(chain.entries);
      for (var j = 0; j < entries.length; j++) {
        var file = findEntryFile(chain, entries[j]);
        var ms = file ? Number(file.mtimeMs) : NaN;
        if (Number.isFinite(ms) && (max === null || ms > max)) max = ms;
      }
      S.chainLastFact.set(chain.key, max);
    }
  }

  function chainSig(chain) {
    try {
      return JSON.stringify([
        chain.key, chain.base, chain.machine, chain.version, chain.currentRound, chain.currentRevision,
        chain.status, chain.assignee, chain.errors || null, chain.archiveNotes || null, chain.entries || []
      ]);
    } catch (e) {
      return String(chain && chain.key) + '|' + String(chain && chain.status);
    }
  }

  function chainSearchText(chain) {
    var parts = [];
    if (!chain) return '';
    parts.push(chain.key, chain.base, chain.machine, chain.status, chain.assignee);
    if (chain.errors) parts.push(Array.isArray(chain.errors) ? chain.errors.join(' ') : String(chain.errors));
    var entries = safeArr(chain.entries);
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      if (!e) continue;
      parts.push(e.name, e.kind, e.from, e.to, e.lifecycle);
    }
    return parts.filter(function (p) { return p !== undefined && p !== null; }).join(' ').toLowerCase();
  }

  function makeMetaPair(label, value) {
    var span = ce('span');
    span.appendChild(document.createTextNode(label + ' '));
    span.appendChild(ce('b', '', value));
    return span;
  }

  function toggleChainExpanded(key) {
    if (!key) return;
    if (S.expanded.has(key)) S.expanded.delete(key);
    else S.expanded.add(key);
    renderChains();
  }

  function createChainCard() {
    var card = ce('article', 'chain');
    card.tabIndex = 0;
    card.addEventListener('click', function (e) {
      var t = e.target;
      if (t && t.closest && t.closest('.track__item')) return;
      toggleChainExpanded(card.dataset.key);
    });
    card.addEventListener('keydown', function (e) {
      if (e.target !== card) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggleChainExpanded(card.dataset.key);
      }
    });
    return card;
  }

  function updateChainCard(card, chain) {
    var key = chain.key || ((chain.machine || '') + ':' + (chain.base || ''));
    var expanded = S.expanded.has(key);
    var sig = chainSig(chain) + '|' + (expanded ? '1' : '0') + '|' + (S.chainLastFact.get(key) || 0);
    card.dataset.key = key;
    card.dataset.status = chain.status ? String(chain.status) : '';
    if (card.__sig !== sig) {
      card.__sig = sig;
      clear(card);
      card.setAttribute('aria-expanded', String(expanded));
      card.title = '点击' + (expanded ? '收起' : '展开') + '版本轨';
      var head = ce('div', 'chain__head');
      var base = ce('span', 'chain__base truncate', chain.base || key);
      base.title = key;
      head.appendChild(base);
      var roundN = Number(chain.currentRound);
      var revN = Number(chain.currentRevision);
      var verText = chain.version ? String(chain.version) : ('R' + (Number.isFinite(roundN) ? roundN : 0) + 'v' + (Number.isFinite(revN) ? revN : 0));
      head.appendChild(ce('span', 'chain__ver', verText));
      var badgeWrap = ce('span', 'chain__badge');
      badgeWrap.appendChild(makeBadge(chain.status));
      head.appendChild(badgeWrap);
      card.appendChild(head);

      var meta = ce('div', 'chain__meta');
      meta.appendChild(makeMetaPair('机器', chain.machine || machineOfKey(key) || '—'));
      meta.appendChild(makeMetaPair('执行者', chain.assignee || '—'));
      meta.appendChild(makeMetaPair('条目', String(safeArr(chain.entries).length)));
      var last = S.chainLastFact.get(key);
      if (Number.isFinite(last)) {
        var stallSpan = ce('span');
        stallSpan.appendChild(document.createTextNode('最后事实 ' + fmtTime(last) + ' · 停滞 '));
        var stallVal = ce('b', '', '—');
        stallVal.setAttribute('data-live', 'stall');
        stallVal.setAttribute('data-last', String(last));
        stallVal.title = '现在 − 最后事实时间（取自文件 mtimeMs 最大值）';
        stallSpan.appendChild(stallVal);
        meta.appendChild(stallSpan);
      } else {
        meta.appendChild(ce('span', 'mute', '最后事实 —'));
      }
      card.appendChild(meta);

      if (chain.errors && (Array.isArray(chain.errors) ? chain.errors.length : String(chain.errors))) {
        var errText = Array.isArray(chain.errors) ? chain.errors.join('；') : String(chain.errors);
        card.appendChild(ce('div', 'chain__errors', '机检错误：' + errText));
      }

      if (expanded) {
        var trackWrap = ce('div', 'chain__track');
        var notes = safeArr(chain.archiveNotes);
        if (notes.length) {
          var noteLine = ce('div', 'mute', '归档审计：' + notes.join('；'));
          noteLine.style.fontSize = '11px';
          noteLine.style.marginBottom = '6px';
          noteLine.style.wordBreak = 'break-word';
          trackWrap.appendChild(noteLine);
        }
        var entries = safeArr(chain.entries).slice().sort(entrySortCompare);
        var ul = ce('ul', 'track');
        for (var i = 0; i < entries.length; i++) {
          (function (entry) {
            var isArchive = areaIsArchive(entry && entry.area);
            var li = ce('li', 'track__item');
            li.dataset.area = isArchive ? 'archive' : 'active';
            li.tabIndex = 0;
            li.setAttribute('role', 'button');
            li.title = '查看正文 · ' + String((entry && entry.name) || '');
            li.appendChild(ce('span', 'track__ver', 'R' + (Number(entry && entry.round) || 0) + 'v' + (Number(entry && entry.revision) || 0)));
            li.appendChild(ce('span', 'track__name', (entry && entry.name) || '—'));
            var tagParts = [entry && entry.kind ? String(entry.kind) : '?', isArchive ? 'archive' : 'active'];
            if (entry && entry.lifecycle === 'cancel_requested') tagParts.push('cancel_requested');
            li.appendChild(ce('span', 'track__tag tag', tagParts.join(' · ')));
            li.addEventListener('click', function (e) {
              e.stopPropagation();
              openFileDrawer(chain, entry);
            });
            li.addEventListener('keydown', function (e) {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                e.stopPropagation();
                openFileDrawer(chain, entry);
              }
            });
            ul.appendChild(li);
          })(entries[i]);
        }
        if (!entries.length) ul.appendChild(ce('li', 'mute', '无 entries'));
        trackWrap.appendChild(ul);
        var note = ce('div', 'empty');
        note.style.padding = '8px 0 0';
        note.appendChild(ce('span', '', '版本轨反映当前文件集；不含 notice、不含时间轴、不含 ack / pending / 锁 / dirty 的历史'));
        trackWrap.appendChild(note);
        card.appendChild(trackWrap);
      }
    }
    card.classList.toggle('is-fresh', !!(S.freshChains.has(key) && !S.paused && !S.reduced));
  }

  function renderChains() {
    var snap = S.snapshot;
    var body = dom.chainsBody;
    if (!snap || !body) return;
    var src = snap.sources && snap.sources.chain;
    if (!src || src.state !== 'ok') {
      clear(body);
      dom.chainsGrid = null;
      dom.chainsEmpty = null;
      var code = src && src.code ? String(src.code) : '—';
      body.appendChild(makeEmpty('任务链数据本帧不可用', '错误码：' + code));
      if (dom.chainsMeta) dom.chainsMeta.textContent = '不可用 · ' + code;
      return;
    }
    var grid = ensureChainsGrid();
    var all = safeArr(snap.state && snap.state.chains).slice();
    all.sort(chainSortCompare);
    var q = S.search.trim().toLowerCase();
    var visible = all;
    if (q) {
      visible = all.filter(function (c) { return chainSearchText(c).indexOf(q) >= 0; });
    }
    if (!visible.length) {
      clear(grid);
      if (dom.chainsEmpty && dom.chainsEmpty.parentNode === body) body.removeChild(dom.chainsEmpty);
      dom.chainsEmpty = makeEmpty(q ? '无匹配的链' : '暂无任务链', q ? ('搜索词：' + S.search.trim()) : 'chain-status 返回 0 条链');
      body.appendChild(dom.chainsEmpty);
    } else {
      if (dom.chainsEmpty && dom.chainsEmpty.parentNode === body) {
        body.removeChild(dom.chainsEmpty);
        dom.chainsEmpty = null;
      }
      reconcile(grid, visible, function (c) { return c.key || ((c.machine || '') + ':' + (c.base || '')); }, createChainCard, updateChainCard);
    }
    if (dom.chainsMeta) dom.chainsMeta.textContent = q ? (visible.length + '/' + all.length + ' 链') : (all.length + ' 链');
    updateLiveTimers();
  }

  /* ---------- 路线图双轴 ---------- */

  function pickRoadmapLists(snap) {
    var st = (snap && snap.state) || {};
    var cands = [
      [st.roadmap && st.roadmap.problems, st.roadmap && st.roadmap.warnings],
      [st.roadmapProblems, st.roadmapWarnings],
      [st.problems, st.warnings],
      [snap && snap.roadmap && snap.roadmap.problems, snap && snap.roadmap && snap.roadmap.warnings],
      [snap && snap.roadmapProblems, snap && snap.roadmapWarnings],
      [snap && snap.problems, snap && snap.warnings]
    ];
    for (var i = 0; i < cands.length; i++) {
      var p = cands[i][0];
      var w = cands[i][1];
      if (Array.isArray(p) || Array.isArray(w)) {
        return { problems: Array.isArray(p) ? p : [], warnings: Array.isArray(w) ? w : [] };
      }
    }
    return { problems: [], warnings: [] };
  }

  function buildRoadmapItem(item, freshKeys) {
    var key = item.key || item.id || '';
    var el = ce('article', 'rm__item');
    el.dataset.key = String(key);
    if (item.execution !== undefined && item.execution !== null) el.dataset.execution = String(item.execution);
    var titleBox = ce('div');
    titleBox.appendChild(ce('div', 'rm__item-title', item.title ? String(item.title) : String(item.id || item.key || '—')));
    titleBox.appendChild(ce('div', 'rm__item-id', String(item.id || item.key || '—')));
    el.appendChild(titleBox);
    el.appendChild(makeBadge(item.execution));
    var tags = ce('div', 'rm__item-tags');
    if (item.dispatchEligibility !== undefined && item.dispatchEligibility !== null) {
      tags.appendChild(ce('span', 'tag', 'dispatchEligibility: ' + fmtVal(item.dispatchEligibility, 60)));
    }
    if (item.routeFact !== undefined && item.routeFact !== null && item.routeFact !== '') {
      tags.appendChild(ce('span', 'tag tag--fact', 'routeFact: ' + fmtVal(item.routeFact, 80)));
    }
    if (item.openQuestions !== undefined && item.openQuestions !== null) {
      var oq = item.openQuestions;
      var oqText;
      if (Array.isArray(oq)) {
        oqText = 'openQuestions: ' + oq.length + (oq.length ? '（' + clipText(oq.join('；'), 80) + '）' : '');
      } else {
        oqText = 'openQuestions: ' + fmtVal(oq, 80);
      }
      tags.appendChild(ce('span', 'tag', oqText));
    }
    if (item.standalone) tags.appendChild(ce('span', 'tag', 'standalone'));
    el.appendChild(tags);
    var chains = ce('div', 'rm__item-chains');
    var list = safeArr(item.chains);
    if (!list.length) chains.appendChild(ce('span', 'mute', '无链'));
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if (!c) continue;
      var chip = ce('span');
      chip.style.display = 'inline-flex';
      chip.style.alignItems = 'center';
      chip.style.gap = '4px';
      chip.appendChild(makeBadge(c.status));
      var txt = (c.machine ? '[' + String(c.machine) + '] ' : '') + String(c.base || '—')
        + (c.active === false ? ' · active:false' : '') + (c.assignee ? ' → ' + String(c.assignee) : '');
      chip.appendChild(ce('span', 'mono', txt));
      chains.appendChild(chip);
    }
    el.appendChild(chains);
    var fresh = S.freshRoadmap.has(String(key)) && !S.paused && !S.reduced;
    el.classList.toggle('is-fresh', fresh);
    return el;
  }

  function appendProblemCards(container, list, cls) {
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      if (!p) continue;
      var code = typeof p === 'string' ? 'WARNING' : (p.code ? String(p.code) : 'PROBLEM');
      var detail = typeof p === 'string' ? p : (p.detail ? String(p.detail) : fmtVal(p));
      var card = ce('div', 'alert ' + cls);
      card.appendChild(ce('span', 'alert__code', code));
      card.appendChild(ce('span', 'alert__meta', 'roadmap'));
      card.appendChild(ce('span', 'alert__detail', detail));
      container.appendChild(card);
    }
  }

  function updateRoadmapMeta(items, lists, state, src) {
    if (!dom.roadmapMeta) return;
    if (state === 'disabled') dom.roadmapMeta.textContent = '未启用';
    else if (state !== 'ok') dom.roadmapMeta.textContent = '不可用 · ' + ((src && src.code) || '—');
    else {
      var text = items.length + ' 事项';
      if (lists.problems.length) text += ' · ' + lists.problems.length + ' 问题';
      if (lists.warnings.length) text += ' · ' + lists.warnings.length + ' 警告';
      dom.roadmapMeta.textContent = text;
    }
  }

  function renderRoadmap() {
    var snap = S.snapshot;
    var body = dom.roadmapBody;
    if (!snap || !body) return;
    var src = snap.sources && snap.sources.roadmap;
    var state = src && src.state;
    var items = safeArr(snap.state && snap.state.items);
    var lists = pickRoadmapLists(snap);
    var freshKeys = Array.from(S.freshRoadmap).sort();
    var sig;
    if (state === 'disabled') {
      sig = 'disabled|' + (src && src.code);
    } else if (state !== 'ok') {
      sig = 'unavail|' + state + '|' + (src && src.code) + '|' + (src && src.detail);
    } else {
      try {
        sig = 'ok|' + JSON.stringify([items, lists.problems, lists.warnings, freshKeys, S.reduced, S.paused]);
      } catch (e) {
        sig = 'ok|' + Date.now();
      }
    }
    if (sig === S.roadmapSig) {
      updateRoadmapMeta(items, lists, state, src);
      return;
    }
    S.roadmapSig = sig;
    var scroll = body.scrollTop;
    clear(body);
    if (state === 'disabled') {
      body.appendChild(makeEmpty('路线治理未启用', 'teamwork.config.json 无 roadmap 块（roadmap-status 返回 enabled:false）'));
    } else if (state !== 'ok') {
      var box = ce('div', 'alert ' + (state === 'timeout' ? 'alert--watch' : 'alert--red'));
      box.appendChild(ce('span', 'alert__code', (src && src.code) ? String(src.code) : 'ROADMAP_UNAVAILABLE'));
      box.appendChild(ce('span', 'alert__meta', 'source roadmap'));
      box.appendChild(ce('span', 'alert__detail', src && src.detail ? String(src.detail) : '本帧不可用；该区域 diff 已抑制'));
      body.appendChild(box);
    } else {
      var wrapper = ce('div', 'rm');
      var groups = [];
      var gmap = new Map();
      for (var i = 0; i < items.length; i++) {
        var item = items[i];
        if (!item) continue;
        var initKey = item.initiative ? String(item.initiative) : (item.standalone ? '独立事项' : '未归属大事项');
        var msKey = item.milestone ? String(item.milestone) : '—';
        var g = gmap.get(initKey);
        if (!g) {
          g = { key: initKey, msMap: new Map(), msList: [], count: 0 };
          gmap.set(initKey, g);
          groups.push(g);
        }
        var ms = g.msMap.get(msKey);
        if (!ms) {
          ms = { key: msKey, items: [] };
          g.msMap.set(msKey, ms);
          g.msList.push(ms);
        }
        ms.items.push(item);
        g.count++;
      }
      if (!items.length) {
        wrapper.appendChild(makeEmpty('活路线图无事项', 'roadmap-status 返回 0 个事项；退出码 0 不代表事项全部完成'));
      }
      for (var gi = 0; gi < groups.length; gi++) {
        var grp = groups[gi];
        var initEl = ce('section', 'rm__init');
        var initHead = ce('div', 'rm__init-head');
        initHead.appendChild(ce('span', '', grp.key));
        initHead.appendChild(ce('span', 'tag tag--mono', grp.count + ' 事项'));
        initEl.appendChild(initHead);
        for (var mi = 0; mi < grp.msList.length; mi++) {
          var msGroup = grp.msList[mi];
          var msEl = ce('div', 'rm__ms');
          var msHead = ce('div', 'rm__ms-head');
          msHead.appendChild(ce('span', '', msGroup.key));
          msHead.appendChild(ce('span', 'tag tag--mono', msGroup.items.length + ' 事项'));
          msEl.appendChild(msHead);
          var itemsWrap = ce('div', 'rm__items');
          for (var ii = 0; ii < msGroup.items.length; ii++) itemsWrap.appendChild(buildRoadmapItem(msGroup.items[ii], freshKeys));
          msEl.appendChild(itemsWrap);
          initEl.appendChild(msEl);
        }
        wrapper.appendChild(initEl);
      }
      if (lists.problems.length || lists.warnings.length) {
        var probWrap = ce('div', 'rm__problems');
        var title = ce('div', 'loc__title');
        title.appendChild(document.createTextNode('roadmap problems / warnings'));
        probWrap.appendChild(title);
        appendProblemCards(probWrap, lists.problems, 'alert--red');
        appendProblemCards(probWrap, lists.warnings, 'alert--watch');
        wrapper.appendChild(probWrap);
      }
      body.appendChild(wrapper);
    }
    body.scrollTop = scroll;
    updateRoadmapMeta(items, lists, state, src);
  }

  /* ---------- 本机运行态 ---------- */

  function countOf(value) {
    if (Array.isArray(value)) return value.length;
    var n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }

  function appendBreakable(el, value) {
    var text = value === null || value === undefined ? '' : String(value);
    var parts = text.split(/([\\/])/);
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (part === '') continue;
      el.appendChild(document.createTextNode(part));
      if (part === '/' || part === '\\') el.appendChild(document.createElement('wbr'));
    }
    return el;
  }

  function appendKv(dl, label, value) {
    dl.appendChild(ce('dt', '', label));
    var dd = ce('dd');
    appendBreakable(dd, value);
    dl.appendChild(dd);
  }

  function buildLocalWorktrees(block, worktrees, src) {
    var title = ce('div', 'loc__title');
    title.appendChild(document.createTextNode('工作树'));
    title.appendChild(ce('span', 'tag tag--mono', 'worktree'));
    title.appendChild(ce('span', 'tag tag--void', '他机仅信箱同步，运行态不可观测'));
    block.appendChild(title);
    if (!src || src.state !== 'ok') {
      block.appendChild(ce('div', 'mute', '本帧不可用' + (src && src.code ? ' · ' + String(src.code) : '')));
      return;
    }
    if (!worktrees.length) {
      block.appendChild(makeEmpty('无工作树记录', 'worktree-sync status 返回 0 行'));
      return;
    }
    var scroll = ce('div', 'table__scroll');
    var table = ce('table', 'table');
    var thead = ce('thead');
    var trh = ce('tr');
    var heads = ['别名', '分支 / HEAD', 'dirty', '标记'];
    for (var h = 0; h < heads.length; h++) trh.appendChild(ce('th', '', heads[h]));
    thead.appendChild(trh);
    table.appendChild(thead);
    var tbody = ce('tbody');
    for (var i = 0; i < worktrees.length; i++) {
      var w = worktrees[i];
      if (!w) continue;
      var tr = ce('tr');
      if (w.remote === true) {
        tr.dataset.void = 'true';
        tr.appendChild(ce('td', 'mono nowrap', String(w.alias || '—')));
        var tdVoid = ce('td');
        tdVoid.colSpan = 2;
        tdVoid.appendChild(ce('span', 'badge badge--void', '不可观测'));
        tr.appendChild(tdVoid);
        tr.appendChild(ce('td', 'mute', '仅信箱同步'));
        tbody.appendChild(tr);
        continue;
      }
      tr.appendChild(ce('td', 'mono nowrap', String(w.alias || '—')));
      var branchText = w.detached ? '(detached)' : (w.branch ? String(w.branch) : '—');
      var tdBranch = ce('td', 'mono');
      tdBranch.appendChild(ce('div', 'truncate', branchText));
      tdBranch.appendChild(ce('div', 'mute', w.head ? shortHash(w.head) : '—'));
      tdBranch.title = branchText + (w.head ? ' @ ' + String(w.head) : '');
      tdBranch.style.maxWidth = '96px';
      tr.appendChild(tdBranch);
      var dirty = safeArr(w.dirty);
      var tdDirty = ce('td', 'mono', dirty.length ? (dirty.length + ' 项') : '0');
      if (dirty.length) tdDirty.title = dirty.join('\n');
      tr.appendChild(tdDirty);
      var activeTasks = safeArr(w.activeTasks);
      var activeReports = safeArr(w.activeReports);
      var tdFlags = ce('td');
      tdFlags.style.display = 'flex';
      tdFlags.style.flexWrap = 'wrap';
      tdFlags.style.gap = '4px';
      var flags = [];
      if (w.registered === false) flags.push('未注册');
      if (w.missing) flags.push('missing');
      if (w.conflictsMain) flags.push('conflictsMain');
      if (w.mailboxAbnormal) flags.push('mailboxAbnormal');
      if (w.syncEligible === false) flags.push('syncEligible:false');
      for (var f = 0; f < flags.length; f++) tdFlags.appendChild(ce('span', 'tag', flags[f]));
      if (activeTasks.length) {
        var tTag = ce('span', 'tag tag--mono', 'task ' + activeTasks.length);
        tTag.title = 'activeTasks: ' + activeTasks.join('\n');
        tdFlags.appendChild(tTag);
      }
      if (activeReports.length) {
        var rTag = ce('span', 'tag tag--mono', 'report ' + activeReports.length);
        rTag.title = 'activeReports: ' + activeReports.join('\n');
        tdFlags.appendChild(rTag);
      }
      if (!tdFlags.firstChild) tdFlags.appendChild(ce('span', 'mute', '—'));
      tr.appendChild(tdFlags);
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    scroll.appendChild(table);
    block.appendChild(scroll);
  }

  function buildLocalGateLock(block, local, src) {
    var title = ce('div', 'loc__title');
    title.appendChild(document.createTextNode('门禁锁'));
    title.appendChild(ce('span', 'tag tag--mono', 'gate-lock status'));
    title.appendChild(ce('span', 'tag tag--void', '不做存活握手'));
    block.appendChild(title);
    if (!src || src.state !== 'ok') {
      block.appendChild(ce('div', 'mute', '本帧不可用' + (src && src.code ? ' · ' + String(src.code) : '')));
      return;
    }
    var gl = local && local.gateLock ? local.gateLock : null;
    var record = gl && gl.record ? gl.record : null;
    if (gl && gl.path) {
      var p = ce('div', 'mono mute', 'path: ' + String(gl.path));
      p.style.fontSize = '10.5px';
      p.style.wordBreak = 'break-all';
      block.appendChild(p);
    }
    if (!record) {
      var none = ce('div', 'empty');
      none.style.padding = '4px 0';
      none.appendChild(ce('span', 'empty__title', '无锁记录'));
      none.appendChild(ce('span', '', '门禁锁未持有或记录不存在；不推断持有者存活'));
      block.appendChild(none);
      return;
    }
    var dl = ce('dl', 'kv');
    appendKv(dl, 'owner', record.owner !== undefined && record.owner !== null ? String(record.owner) : '—');
    appendKv(dl, 'pid', record.pid !== undefined && record.pid !== null ? String(record.pid) : '—');
    appendKv(dl, 'channel', record.channel !== undefined && record.channel !== null ? String(record.channel) : '—');
    appendKv(dl, 'startedAt', record.startedAt !== undefined && record.startedAt !== null ? String(record.startedAt) : '—');
    dl.appendChild(ce('dt', '', '持锁时长'));
    var dd = ce('dd');
    var live = ce('span', 'mono', '—');
    live.setAttribute('data-live', 'lock');
    live.setAttribute('data-since', String(record.startedAt === undefined || record.startedAt === null ? '' : record.startedAt));
    dd.appendChild(live);
    dl.appendChild(dd);
    appendKv(dl, 'remoteRelease', record.remoteRelease !== undefined && record.remoteRelease !== null ? fmtVal(record.remoteRelease) : '—');
    if (record.token !== undefined && record.token !== null) appendKv(dl, 'token', String(record.token));
    block.appendChild(dl);
  }

  function buildPendingCell(watcher) {
    var p = watcher && watcher.pending ? watcher.pending : null;
    if (!p) return ce('span', 'mute', '—');
    var cell = ce('div');
    var wrap = ce('span', 'countdown');
    var nextMs = toMs(p.nextRetryAt);
    if (!Number.isNaN(nextMs)) {
      var mapKey = String(watcher.sourceId || '') + '|' + String(p.id) + '|' + String(nextMs);
      var rem = nextMs - Date.now();
      var prev = S.pendingWindows.get(mapKey);
      var win = Math.max(rem, prev || 0, 1000);
      S.pendingWindows.set(mapKey, win);
      if (S.pendingWindows.size > 160) {
        var firstKey = S.pendingWindows.keys().next().value;
        S.pendingWindows.delete(firstKey);
      }
      var ring = sv('svg', { class: 'countdown__ring', viewBox: '0 0 16 16' });
      ring.appendChild(sv('circle', { class: 't', cx: 8, cy: 8, r: 7 }));
      var b = sv('circle', { class: 'b', cx: 8, cy: 8, r: 7, 'stroke-dasharray': 44 });
      b.style.strokeDashoffset = '44';
      ring.appendChild(b);
      ring.setAttribute('data-live-ring', '');
      ring.setAttribute('data-next', String(nextMs));
      ring.setAttribute('data-window', String(win));
      wrap.appendChild(ring);
      var label = ce('span', 'mono', '');
      label.setAttribute('data-live-pending', '');
      wrap.appendChild(label);
    } else {
      wrap.appendChild(ce('span', 'mono mute', '无 nextRetryAt'));
    }
    cell.appendChild(wrap);
    var info = ce('div', 'mono mute', '#' + String(p.id !== undefined && p.id !== null ? p.id : '—')
      + ' · events ' + safeArr(p.events).length
      + (p.firstNotifiedAt ? ' · 首通知 ' + fmtTime(p.firstNotifiedAt) : ''));
    info.style.fontSize = '10px';
    cell.appendChild(info);
    return cell;
  }

  function buildLocalWatchers(block, watchers, sources) {
    var title = ce('div', 'loc__title');
    title.appendChild(document.createTextNode('Watcher'));
    title.appendChild(ce('span', 'tag tag--mono', 'mailbox-watch status'));
    block.appendChild(title);
    var rows = [];
    var known = new Set();
    for (var i = 0; i < watchers.length; i++) {
      if (!watchers[i]) continue;
      rows.push(watchers[i]);
      if (watchers[i].sourceId) known.add(String(watchers[i].sourceId));
    }
    var srcWatchers = safeArr(sources && sources.watchers);
    for (var j = 0; j < srcWatchers.length; j++) {
      var sw = srcWatchers[j];
      if (!sw) continue;
      if (sw.state === 'ok') continue;
      if (known.has(String(sw.sourceId))) continue;
      rows.push({ __error: true, sourceId: sw.sourceId, errorCode: sw.code, errorDetail: sw.detail });
    }
    if (!rows.length) {
      block.appendChild(makeEmpty('无 watcher 身份', '身份集来自 config 名册（本机主脑 + role=executor）'));
      return;
    }
    var scroll = ce('div', 'table__scroll');
    var table = ce('table', 'table');
    var thead = ce('thead');
    var trh = ce('tr');
    var heads = ['身份', 'running', 'stopRequested', 'sequence', 'activeChains', 'pending'];
    for (var h = 0; h < heads.length; h++) trh.appendChild(ce('th', '', heads[h]));
    thead.appendChild(trh);
    table.appendChild(thead);
    var tbody = ce('tbody');
    for (var k = 0; k < rows.length; k++) {
      var w = rows[k];
      var tr = ce('tr');
      if (w.__error) {
        tr.appendChild(ce('td', 'mono', String(w.sourceId || '—')));
        var tdErr = ce('td');
        tdErr.colSpan = 5;
        tdErr.appendChild(ce('span', 'tag tag--mono', '源不可用 · ' + (w.errorCode ? String(w.errorCode) : '—')));
        tr.appendChild(tdErr);
        if (w.errorDetail) tr.title = String(w.errorDetail);
        tbody.appendChild(tr);
        continue;
      }
      var ident = String(w.sourceId || ((w.mode ? w.mode + ':' : '') + (w.agent || '—')));
      tr.appendChild(ce('td', 'mono', ident));
      tr.appendChild(ce('td', 'mono', w.running === true ? 'true' : (w.running === false ? 'false' : '—')));
      tr.appendChild(ce('td', 'mono', w.stopRequested === true ? 'true' : (w.stopRequested === false ? 'false' : '—')));
      tr.appendChild(ce('td', 'mono', w.sequence !== undefined && w.sequence !== null ? String(w.sequence) : '—'));
      tr.appendChild(ce('td', 'mono', String(countOf(w.activeChains))));
      var tdPend = ce('td');
      tdPend.appendChild(buildPendingCell(w));
      tr.appendChild(tdPend);
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    scroll.appendChild(table);
    block.appendChild(scroll);
  }

  function buildLocalDelegations(block, delegations, src) {
    var title = ce('div', 'loc__title');
    title.appendChild(document.createTextNode('委派单'));
    title.appendChild(ce('span', 'tag tag--mono', 'delegations/'));
    block.appendChild(title);
    if (!src || src.state !== 'ok') {
      block.appendChild(ce('div', 'mute', '文件清单本帧不可用' + (src && src.code ? ' · ' + String(src.code) : '')));
      return;
    }
    if (!delegations.length) {
      block.appendChild(makeEmpty('无委派单文件', 'state.files 中无 kind:"delegation" 条目'));
      return;
    }
    var scroll = ce('div', 'table__scroll');
    var table = ce('table', 'table');
    var thead = ce('thead');
    var trh = ce('tr');
    var heads = ['文件', '区域', '大小', 'mtime'];
    for (var h = 0; h < heads.length; h++) trh.appendChild(ce('th', '', heads[h]));
    thead.appendChild(trh);
    table.appendChild(thead);
    var tbody = ce('tbody');
    for (var i = 0; i < delegations.length; i++) {
      var f = delegations[i];
      if (!f) continue;
      var tr = ce('tr');
      var rel = normalizeRel(f.rootRelPath) || String(f.key || '—');
      var name = rel.split('/').filter(Boolean).pop() || rel;
      var tdName = ce('td', 'mono', name);
      tdName.title = rel + (f.key ? ' · ' + String(f.key) : '');
      tr.appendChild(tdName);
      tr.appendChild(ce('td', '', areaIsArchive(f.area) ? 'archive' : 'active'));
      tr.appendChild(ce('td', 'mono', fmtBytes(f.size)));
      tr.appendChild(ce('td', 'mono', fmtTime(f.mtimeMs)));
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    scroll.appendChild(table);
    block.appendChild(scroll);
  }

  function renderLocal() {
    var snap = S.snapshot;
    var body = dom.localBody;
    if (!snap || !body) return;
    var local = (snap.state && snap.state.local) || {};
    var worktrees = safeArr(local.worktrees);
    var watchers = safeArr(local.watchers);
    var files = safeArr(snap.state && snap.state.files);
    var delegations = [];
    for (var i = 0; i < files.length; i++) {
      if (files[i] && files[i].kind === 'delegation') delegations.push(files[i]);
    }
    var sources = snap.sources || {};
    var sig;
    try {
      sig = JSON.stringify([
        worktrees, local.gateLock || null, watchers,
        delegations.map(function (f) { return [f.key, f.rootRelPath, f.area, f.size, f.mtimeMs]; }),
        sources.worktree && [sources.worktree.state, sources.worktree.code, sources.worktree.detail],
        sources.gateLock && [sources.gateLock.state, sources.gateLock.code, sources.gateLock.detail],
        sources.files && [sources.files.state, sources.files.code, sources.files.detail],
        safeArr(sources.watchers).map(function (w) { return w && [w.sourceId, w.state, w.code, w.detail]; })
      ]);
    } catch (e) {
      sig = String(Date.now());
    }
    if (sig !== S.localSig) {
      S.localSig = sig;
      var scroll = body.scrollTop;
      clear(body);
      var wrap = ce('div', 'loc');
      var wtBlock = ce('div', 'loc__block');
      buildLocalWorktrees(wtBlock, worktrees, sources.worktree);
      wrap.appendChild(wtBlock);
      var lockBlock = ce('div', 'loc__block');
      buildLocalGateLock(lockBlock, local, sources.gateLock);
      wrap.appendChild(lockBlock);
      var watcherBlock = ce('div', 'loc__block');
      buildLocalWatchers(watcherBlock, watchers, sources);
      wrap.appendChild(watcherBlock);
      var delBlock = ce('div', 'loc__block');
      buildLocalDelegations(delBlock, delegations, sources.files);
      wrap.appendChild(delBlock);
      body.appendChild(wrap);
      body.scrollTop = scroll;
    }
    if (dom.localMeta) dom.localMeta.textContent = worktrees.length + ' 工作树 · ' + watchers.length + ' watcher · ' + delegations.length + ' 委派单';
    updateLiveTimers();
  }

  /* ---------- 抽屉：版本条目正文 ---------- */

  function openDrawer(title, metaNodes, bodyNodes) {
    if (!dom.drawer) return;
    S.drawerOpen = true;
    if (S.drawerTimer) { clearTimeout(S.drawerTimer); S.drawerTimer = null; }
    if (dom.drawerTitle) dom.drawerTitle.textContent = String(title || '—');
    if (dom.drawerMeta) {
      clear(dom.drawerMeta);
      for (var i = 0; i < metaNodes.length; i++) dom.drawerMeta.appendChild(metaNodes[i]);
    }
    if (dom.drawerBody) {
      clear(dom.drawerBody);
      for (var j = 0; j < bodyNodes.length; j++) dom.drawerBody.appendChild(bodyNodes[j]);
    }
    dom.drawer.setAttribute('aria-label', '详情 · ' + String(title || ''));
    dom.drawer.hidden = false;
    if (dom.drawerBackdrop) dom.drawerBackdrop.classList.add('is-open');
    void dom.drawer.offsetWidth;
    dom.drawer.classList.add('is-open');
  }

  function closeDrawer() {
    if (!dom.drawer) return;
    S.drawerOpen = false;
    S.drawerToken++;
    if (S.drawerTimer) { clearTimeout(S.drawerTimer); S.drawerTimer = null; }
    dom.drawer.classList.remove('is-open');
    if (dom.drawerBackdrop) dom.drawerBackdrop.classList.remove('is-open');
    var finish = function () {
      if (S.drawerOpen) return;
      if (dom.drawer) dom.drawer.hidden = true;
    };
    if (S.reduced) finish();
    else S.drawerTimer = setTimeout(finish, 340);
  }

  function openFileDrawer(chain, entry) {
    if (!entry) return;
    var token = ++S.drawerToken;
    var titleText = String(entry.kind || 'file') + '/' + String(entry.name || '');
    var metaNodes = [];
    metaNodes.push(makeTag('tag tag--mono', 'R' + (Number(entry.round) || 0) + 'v' + (Number(entry.revision) || 0)));
    metaNodes.push(makeTag('tag', areaIsArchive(entry.area) ? 'archive' : 'active'));
    if (entry.lifecycle === 'cancel_requested') metaNodes.push(makeTag('tag tag--mono', 'cancel_requested'));
    if (entry.from || entry.to) metaNodes.push(makeTag('tag tag--mono', String(entry.from || '—') + '@' + String(entry.to || '—')));
    var file = findEntryFile(chain, entry);
    if (file) {
      metaNodes.push(makeTag('tag tag--mono', String(file.root) + ':' + String(file.rootRelPath), '读取路径（root:rootRelPath）'));
      if (Number.isFinite(Number(file.mtimeMs))) metaNodes.push(makeTag('tag tag--mono', 'mtime ' + fmtTime(file.mtimeMs)));
    }
    var loading = ce('div', 'skeleton');
    loading.style.height = '120px';
    loading.style.marginBottom = '10px';
    var loadingText = ce('div', 'mute', '载入正文…');
    openDrawer(titleText, metaNodes, [loading, loadingText]);
    if (!file) {
      if (dom.drawerBody) {
        clear(dom.drawerBody);
        dom.drawerBody.appendChild(makeEmpty('无法定位文件条目', '文件清单中没有同 key 的条目（files 源可能不可用或本帧失败）；无法读取正文。'));
      }
      return;
    }
    var api = S.core && S.core.api;
    if (!api || typeof api.fetchFile !== 'function') {
      if (dom.drawerBody) {
        clear(dom.drawerBody);
        dom.drawerBody.appendChild(makeEmpty('无法读取正文', '数据层未提供 fetchFile 接口'));
      }
      return;
    }
    var promise;
    try {
      promise = api.fetchFile(file.root, file.rootRelPath);
    } catch (err) {
      promise = Promise.reject(err);
    }
    Promise.resolve(promise).then(function (text) {
      if (token !== S.drawerToken || !S.drawerOpen) return;
      if (!dom.drawerBody) return;
      clear(dom.drawerBody);
      var pre = ce('pre', 'drawer__pre');
      pre.textContent = text === null || text === undefined ? '' : String(text);
      dom.drawerBody.appendChild(pre);
    }).catch(function (err) {
      if (token !== S.drawerToken || !S.drawerOpen) return;
      if (!dom.drawerBody) return;
      clear(dom.drawerBody);
      var msg = '正文读取失败';
      if (err) {
        if (err.code && err.message) msg = String(err.code) + ': ' + String(err.message);
        else if (err.message) msg = String(err.message);
        else if (err.code) msg = String(err.code);
        else msg = String(err);
      }
      dom.drawerBody.appendChild(makeEmpty('正文读取失败', clipText(msg, 240)));
    });
  }

  /* ---------- 总体渲染与数据层事件 ---------- */

  function renderAll() {
    if (!S.snapshot) return;
    var snap = S.snapshot;
    var files = safeArr(snap.state && snap.state.files);
    S.filesByKey = new Map();
    for (var i = 0; i < files.length; i++) {
      if (files[i] && files[i].key) S.filesByKey.set(files[i].key, files[i]);
    }
    computeChainLastFact();
    renderTopbar();
    renderSources();
    renderAlerts();
    renderTimeline();
    renderChains();
    renderRoadmap();
    renderLocal();
    renderTopo();
    updateLiveTimers();
    S.everRendered = true;
  }

  function refreshForBatch() {
    if (!S.snapshot) {
      renderTimeline();
      return;
    }
    renderTopbar();
    renderAlerts();
    renderTimeline();
    renderChains();
    renderRoadmap();
    renderTopo();
    updateLiveTimers();
  }

  function considerBatch(frameId, capturedAt, since, events, isFirst) {
    if (frameId === null || frameId === undefined) return;
    if (S.seenFrames.has(frameId)) return;
    S.seenFrames.add(frameId);
    if (!Array.isArray(events) || events.length === 0) return;
    if (S.initialFrameId === null) S.initialFrameId = frameId;
    var isStatic = isFirst === true || frameId <= S.initialFrameId;
    var sinceAt = since;
    if (sinceAt === undefined || sinceAt === null) {
      for (var i = 0; i < events.length; i++) {
        if (events[i] && events[i].since) { sinceAt = events[i].since; break; }
      }
    }
    var batch = {
      frameId: frameId,
      capturedAt: capturedAt || (events[0] && events[0].at) || null,
      since: sinceAt || null,
      events: events,
      isStatic: isStatic
    };
    S.batches.unshift(batch);
    if (S.batches.length > 30) S.batches.length = 30;
    collectRewrites(events, capturedAt);
    if (!isStatic) {
      applyFreshBatch(events);
      for (var j = 0; j < events.length; j++) {
        if (events[j] && events[j].type === 'file_added') S.pendingParticles.push(events[j]);
      }
    }
    refreshForBatch();
  }

  function onFrame(msg) {
    if (!msg || !msg.snapshot) return;
    var snap = msg.snapshot;
    if (snap.bootId && S.bootId && snap.bootId !== S.bootId) {
      S.seenFrames = new Set();
      S.batches = [];
      S.rewrites = [];
      S.pendingWindows = new Map();
      S.pendingParticles = [];
      S.initialFrameId = snap.frameId !== undefined && snap.frameId !== null ? snap.frameId : null;
      S.everRendered = false;
      S.localSig = '';
      S.roadmapSig = '';
      S.selectedNode = null;
      clearFresh();
      cancelAllParticles();
    }
    if (snap.bootId) S.bootId = snap.bootId;
    if (S.initialFrameId === null) S.initialFrameId = snap.frameId !== undefined && snap.frameId !== null ? snap.frameId : -1;
    S.snapshot = snap;
    S.lastSuccessAt = snap.capturedAt || S.lastSuccessAt;
    if (S.core && S.core.state && S.core.state.lastSuccessAt) S.lastSuccessAt = S.core.state.lastSuccessAt;
    var nextPoll = snap.nextPollAt || (S.core && S.core.state && S.core.state.nextPollAt) || null;
    if (!nextPoll && Number.isFinite(Number(msg.retryAfterMs))) nextPoll = new Date(Date.now() + Number(msg.retryAfterMs)).toISOString();
    S.nextPollAt = nextPoll;
    var interval = Number(snap.intervalMs);
    if (Number.isFinite(interval) && interval > 0) S.intervalMs = interval;
    if (S.core && S.core.state && typeof S.core.state.paused === 'boolean' && S.core.state.paused !== S.paused) {
      S.paused = S.core.state.paused;
      updatePauseUI();
      if (S.paused) { clearFresh(); cancelAllParticles(); }
    }
    if (S.phase === 'booting') applyPhase('live');
    renderAll();
    if (Array.isArray(snap.events) && snap.events.length > 0 && snap.frameId !== undefined && snap.frameId !== null) {
      considerBatch(snap.frameId, snap.capturedAt, snap.events[0] && snap.events[0].since, snap.events, msg.isFirstFrame === true);
    }
    updatePollUI();
  }

  function onEvents(msg) {
    if (!msg) return;
    considerBatch(msg.frameId, msg.capturedAt, msg.since, msg.events, msg.isFirstFrame === true);
  }

  function onStatus(msg) {
    if (!msg) return;
    var phase = PHASES[msg.phase] ? msg.phase : 'live';
    var detail = typeof msg.detail === 'string' ? msg.detail : '';
    if (S.core && S.core.state && S.core.state.lastSuccessAt) S.lastSuccessAt = S.core.state.lastSuccessAt;
    if (S.core && S.core.state && S.core.state.nextPollAt) S.nextPollAt = S.core.state.nextPollAt;
    applyPhase(phase, detail);
    if (S.snapshot) renderTopbar();
  }

  function onError(err) {
    var text = '发生未知错误';
    if (err) {
      if (typeof err === 'string') text = err;
      else if (err.code && err.message) text = String(err.code) + ': ' + String(err.message);
      else if (err.message) text = String(err.message);
      else if (err.code) text = String(err.code);
      else {
        try { text = JSON.stringify(err); } catch (e) { text = String(err); }
      }
    }
    text = clipText(text, 200);
    var now = Date.now();
    if (S.lastErrorToast.msg === text && now - S.lastErrorToast.at < 6000) return;
    S.lastErrorToast = { msg: text, at: now };
    toast('数据层错误：' + text, 'error', 5000);
  }

  /* ---------- 交互绑定 ---------- */

  function bindUI() {
    if (dom.search) {
      dom.search.addEventListener('input', function () {
        S.search = dom.search.value || '';
        renderChains();
        applyTopoClasses();
      });
    }
    if (dom.btnPause) dom.btnPause.addEventListener('click', function () { togglePause(); });
    if (dom.btnTheme) dom.btnTheme.addEventListener('click', function () { toggleTheme(); });
    if (dom.btnShutdown) dom.btnShutdown.addEventListener('click', handleShutdownClick);
    if (dom.drawerClose) dom.drawerClose.addEventListener('click', closeDrawer);
    if (dom.drawerBackdrop) dom.drawerBackdrop.addEventListener('click', closeDrawer);

    document.addEventListener('keydown', function (e) {
      var target = e.target;
      var tag = target && target.tagName ? String(target.tagName).toUpperCase() : '';
      var inField = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (target && target.isContentEditable === true);
      var inButton = tag === 'BUTTON' || tag === 'A';
      if (e.key === 'Escape') {
        if (S.drawerOpen) {
          closeDrawer();
          e.preventDefault();
          return;
        }
        if (S.selectedNode) {
          S.selectedNode = null;
          applyTopoClasses();
          e.preventDefault();
          return;
        }
        if (inField && target && target.id === 'search') target.blur();
        return;
      }
      if (inField) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === '/') {
        e.preventDefault();
        if (dom.search) { dom.search.focus(); dom.search.select(); }
        return;
      }
      if (e.key === 't' || e.key === 'T') {
        e.preventDefault();
        toggleTheme();
        return;
      }
      if (e.key === ' ' || e.key === 'Spacebar') {
        if (inButton) return;
        e.preventDefault();
        togglePause();
        return;
      }
      if (e.key >= '1' && e.key <= '5' && e.key.length === 1) {
        e.preventDefault();
        focusPanel(e.key);
      }
    });
  }

  function cacheDom() {
    for (var i = 0; i < IDS.length; i++) dom[IDS[i]] = $(IDS[i]);
  }

  function init() {
    cacheDom();
    if (!dom.app) return;
    try {
      var mq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
      S.reduced = !!(mq && mq.matches);
      if (mq && typeof mq.addEventListener === 'function') {
        mq.addEventListener('change', function (e) {
          S.reduced = !!e.matches;
          if (S.reduced) {
            clearFresh();
            cancelAllParticles();
            removeFreshDomClasses();
          }
        });
      }
    } catch (e) {
      S.reduced = false;
    }
    if (dom.topoSvg) ensureTopoShell(dom.topoSvg);
    bindTopoInteractions();
    bindUI();
    if (dom.btnTheme) {
      dom.btnTheme.setAttribute('aria-pressed', 'false');
      dom.btnTheme.title = '切换主题（t）· 当前：深色';
    }
    if (dom.btnShutdown) dom.btnShutdown.title = '关闭驾驶舱服务（会丢失本次会话内存态）';
    updatePauseUI();
    renderTopbar();
    renderSkeletons();
    startTicker();

    var core = window.COCKPIT && window.COCKPIT.core;
    S.core = core || null;
    if (!core) {
      applyPhase('offline', '');
      renderNoSnapshot('offline');
      toast('数据层未加载（assets/cockpit.core.js）', 'error', 6000);
      return;
    }
    if (core.state) {
      S.paused = !!core.state.paused;
      if (core.state.lastSuccessAt) S.lastSuccessAt = core.state.lastSuccessAt;
      if (core.state.nextPollAt) S.nextPollAt = core.state.nextPollAt;
    }
    updatePauseUI();
    if (typeof core.on === 'function') {
      core.on('frame', onFrame);
      core.on('events', onEvents);
      core.on('status', onStatus);
      core.on('error', onError);
    }
    var initialPhase = core.state && PHASES[core.state.phase] ? core.state.phase : 'booting';
    applyPhase(initialPhase, '');
    if (core.state && core.state.snapshot) {
      onFrame({ snapshot: core.state.snapshot, retryAfterMs: core.state.retryAfterMs, isFirstFrame: true });
    }
    try {
      if (typeof core.start === 'function') core.start();
    } catch (err) {
      onError(err);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
