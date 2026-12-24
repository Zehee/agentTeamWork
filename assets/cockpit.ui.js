/* cockpit.ui.js · 驾驶舱渲染与交互（零依赖；经典脚本；不写 localStorage/IndexedDB）
 *
 * 布局：左 = 路线图时间轴；中 = 拓扑闭环 + 投递动画展示区；右 = 按工作树切分的任务时间线；
 * 顶部红项条（常亮）+ 底部状态条（数据源 / 门禁锁 / watcher / 不可观测）。
 *
 * 诚实性铁律：红 = 机检异常；中性 = 文件事实；灰 = 框架不可观测。
 * 不出现“活跃 / 工作中 / 卡住”等结论；状态文案一律取命令实际输出；
 * 移除类事件不做结论性判断；首帧只渲染终态、事件静态列出。
 */
(function () {
  'use strict';

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var COCKPIT = window.COCKPIT = window.COCKPIT || {};

  var CHAIN_RANK = {
    '异常': 0, '取消与报告竞争': 1, '待复审': 2, '待复审·版本落后': 3,
    '返工中': 4, '待实施': 5, '取消待确认': 6, '已取消': 7, '归档完成': 8
  };
  var SOURCE_ORDER = ['config', 'files', 'chain', 'roadmap', 'worktree', 'gateLock'];

  var IDS = [
    'app', 'repoLabel', 'frameId', 'capturedAt', 'pollText', 'pollRingBar',
    'sourceDot', 'sourceOk', 'sourceTotal', 'alertChip', 'alertDot', 'alertCount',
    'search', 'btnPause', 'btnPauseText', 'btnPauseIcon', 'btnTheme', 'btnShutdown',
    'fixtureBanner', 'offlineBanner', 'offlineText', 'offlineMeta', 'authBanner', 'authText',
    'redStrip', 'redStripItems', 'redStripMore',
    'roadmapMeta', 'roadmapBody', 'topoSvg', 'topoWrap', 'topoHint',
    'topoZoomIn', 'topoZoomOut', 'topoReset', 'stageMeta', 'stageBody',
    'treesMeta', 'treesBody', 'sourcesBar', 'gateBar', 'watchersBar', 'voidToggle', 'voidPop',
    'drawer', 'drawerBackdrop', 'drawerTitle', 'drawerMeta', 'drawerBody', 'drawerClose', 'toasts',
    'panelRoadmap', 'panelTopo', 'panelStage', 'panelTrees',
    'viewbar', 'viewMeta', 'viewRuntime', 'viewConsole', 'viewReadme', 'readmeBody', 'readmeMeta'
  ];

  var dom = {};
  var S = {
    core: null,
    snapshot: null,
    phase: 'booting',
    paused: false,
    reduced: false,
    search: '',
    focusKey: null,
    batches: [],
    seenFrames: new Set(),
    initialFrameId: null,
    pendingFlows: [],
    flows: new Map(),
    particles: [],
    topoNodes: new Map(),
    topoEdges: new Map(),
    filesByName: new Map(),
    chainLastFact: new Map(),
    view: { scale: 1, tx: 0, ty: 0 },
    redExpanded: false,
    shutdownArmed: 0,
    lastSuccessAt: null,
    ticks: 0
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

  function safeArr(v) { return Array.isArray(v) ? v : []; }

  function clamp(n, lo, hi) {
    var x = Number(n);
    if (!Number.isFinite(x)) return lo;
    return Math.min(hi, Math.max(lo, x));
  }

  function round1(n) { return Math.round(n * 10) / 10; }

  function toMs(v) {
    if (v === null || v === undefined || v === '') return NaN;
    if (typeof v === 'number') return v;
    var p = Date.parse(String(v));
    return Number.isNaN(p) ? NaN : p;
  }

  function pad2(n) { return String(n).padStart(2, '0'); }

  function fmtTime(v) {
    var ms = toMs(v);
    if (Number.isNaN(ms)) return '—';
    var d = new Date(ms);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  function fmtAge(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '—';
    var s = Math.round(ms / 1000);
    if (s < 60) return s + 's';
    var m = Math.floor(s / 60);
    if (m < 60) return m + 'm' + pad2(s % 60) + 's';
    var h = Math.floor(m / 60);
    return h + 'h' + pad2(m % 60) + 'm';
  }

  function fmtVal(v) {
    if (v === null || v === undefined) return '—';
    if (typeof v === 'string') return v;
    return String(v);
  }

  function shortHash(v) {
    var s = fmtVal(v);
    return s.length > 8 ? s.slice(0, 8) : s;
  }

  function truncateText(text, max) {
    var s = String(text === null || text === undefined ? '' : text);
    return s.length > max ? s.slice(0, Math.max(0, max - 1)) + '…' : s;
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

  function makeBadge(status, extra) {
    var s = status === null || status === undefined || status === '' ? '未知' : String(status);
    return ce('span', 'badge ' + statusBadgeClass(status) + (extra ? ' ' + extra : ''), s);
  }

  function makeTag(cls, text, title) {
    var t = ce('span', cls || 'tag', text);
    if (title) t.title = title;
    return t;
  }

  function makeEmpty(title, detail) {
    var box = ce('div', 'empty');
    box.appendChild(ce('div', 'empty__title', title));
    if (detail) box.appendChild(ce('div', '', detail));
    return box;
  }

  function toast(text, kind) {
    if (!dom.toasts) return;
    var el = ce('div', 'toast' + (kind ? ' toast--' + kind : ''));
    el.appendChild(ce('span', '', text));
    dom.toasts.appendChild(el);
    setTimeout(function () {
      el.classList.add('is-leaving');
      setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 400);
    }, 3600);
  }

  /* ---------- 数据访问 ---------- */

  function snap() { return S.snapshot; }

  function machines() {
    var r = snap() && snap().definitions && snap().definitions.roster;
    return safeArr(r && r.machines);
  }

  function chains() { return safeArr(snap() && snap().state && snap().state.chains); }

  function items() { return safeArr(snap() && snap().state && snap().state.items); }

  function files() { return safeArr(snap() && snap().state && snap().state.files); }

  function local() { return (snap() && snap().state && snap().state.local) || {}; }

  function sources() { return (snap() && snap().sources) || {}; }

  function sourceRows() {
    var src = sources();
    var rows = [];
    for (var i = 0; i < SOURCE_ORDER.length; i++) {
      var id = SOURCE_ORDER[i];
      if (src[id]) rows.push({ id: id, source: src[id] });
    }
    var watchers = safeArr(src.watchers);
    for (var j = 0; j < watchers.length; j++) {
      if (watchers[j]) rows.push({ id: watchers[j].sourceId || ('watcher#' + j), source: watchers[j] });
    }
    return rows;
  }

  function severity(row) {
    var st = row.source && row.source.state;
    if (st === 'error') return 0;
    if (st === 'timeout') return 1;
    if (st === 'disabled') return 2;
    if (st === 'ok') return 3;
    return 1;
  }

  function fileByName(name) {
    if (!name) return null;
    var hit = S.filesByName.get(name);
    if (hit) return hit;
    return S.filesByName.get(String(name).replace(/^(task|report)-/, '')) || null;
  }

  function rebuildIndexes() {
    S.filesByName = new Map();
    var fs = files();
    for (var i = 0; i < fs.length; i++) {
      var f = fs[i];
      if (!f || !f.rootRelPath) continue;
      var base = String(f.rootRelPath).split('/').filter(Boolean).pop();
      if (!base) continue;
      S.filesByName.set(base, f);
      var stripped = base.replace(/^(task|report)-/, '');
      if (stripped !== base && !S.filesByName.has(stripped)) S.filesByName.set(stripped, f);
    }
    S.chainLastFact = new Map();
    var cs = chains();
    for (var c = 0; c < cs.length; c++) {
      var chain = cs[c];
      if (!chain) continue;
      var best = 0;
      var entries = safeArr(chain.entries);
      for (var e = 0; e < entries.length; e++) {
        var file = fileByName(entries[e] && entries[e].name);
        if (file && Number(file.mtimeMs) > best) best = Number(file.mtimeMs);
      }
      S.chainLastFact.set(chain.key, best || null);
    }
  }

  function chainLastFact(chain) {
    var v = S.chainLastFact.get(chain && chain.key);
    return v ? v : null;
  }

  function matchesSearch(text) {
    if (!S.search) return true;
    return String(text || '').toLowerCase().indexOf(S.search) >= 0;
  }

  function chainSearchText(chain) {
    return [chain.base, chain.status, chain.assignee, chain.machine, chain.key].join(' ').toLowerCase();
  }

  /* ---------- 顶栏 / 阶段 / 红项条 ---------- */

  function renderTopbar() {
    var s = snap();
    if (!s) return;
    if (dom.frameId) dom.frameId.textContent = s.frameId === undefined || s.frameId === null ? '–' : String(s.frameId);
    if (dom.capturedAt) dom.capturedAt.textContent = fmtTime(s.capturedAt);
    var rows = sourceRows();
    var ok = 0;
    var bad = 0;
    for (var i = 0; i < rows.length; i++) {
      var st = rows[i].source && rows[i].source.state;
      if (st === 'ok') ok++;
      else if (st === 'error') bad++;
    }
    if (dom.sourceOk) dom.sourceOk.textContent = String(ok);
    if (dom.sourceTotal) dom.sourceTotal.textContent = String(rows.length);
    if (dom.sourceDot) dom.sourceDot.className = 'dot ' + (bad > 0 ? 'dot--err' : (ok === rows.length ? 'dot--ok' : 'dot--warn'));
    if (dom.sourceChip) dom.sourceChip.title = '数据源健康度：' + ok + '/' + rows.length + ' 正常' + (bad ? ' · 失败 ' + bad : '') + '（明细见底部状态条）';

    var alerts = safeArr(s.alerts);
    var red = 0;
    var watch = 0;
    for (var a = 0; a < alerts.length; a++) {
      if (alerts[a] && alerts[a].level === 'red') red++;
      else if (alerts[a]) watch++;
    }
    if (dom.alertCount) dom.alertCount.textContent = String(red);
    if (dom.alertChip) dom.alertChip.setAttribute('data-level', red > 0 ? 'red' : (watch > 0 ? 'watch' : 'none'));
    if (dom.alertDot) dom.alertDot.className = 'dot ' + (red > 0 ? 'dot--err' : (watch > 0 ? 'dot--warn' : 'dot--ok'));

    var roster = s.definitions && s.definitions.roster;
    if (dom.repoLabel) {
      var src = roster && roster.source ? String(roster.source) : '';
      dom.repoLabel.textContent = src ? src.split(/[\\/]/).filter(Boolean).pop() : '—';
      dom.repoLabel.title = src || '名册来源不可用';
    }
  }

  function renderRedStrip() {
    if (!dom.redStrip || !dom.redStripItems) return;
    var alerts = safeArr(snap() && snap().alerts).filter(function (a) { return a && a.level === 'red'; });
    if (!alerts.length) { dom.redStrip.hidden = true; return; }
    dom.redStrip.hidden = false;
    clear(dom.redStripItems);
    var limit = S.redExpanded ? alerts.length : Math.min(3, alerts.length);
    for (var i = 0; i < limit; i++) {
      var item = alerts[i];
      var el = ce('span', 'redstrip__item');
      el.appendChild(ce('b', '', item.code || 'ALERT'));
      el.appendChild(ce('span', '', item.detail || ''));
      el.title = (item.detail || '') + (item.firstSeenAt ? ' · 首见 ' + fmtTime(item.firstSeenAt) : '') + ' · 持续 ' + (item.frames || 0) + ' 帧';
      dom.redStripItems.appendChild(el);
    }
    if (dom.redStripMore) {
      dom.redStripMore.hidden = alerts.length <= 3;
      dom.redStripMore.textContent = S.redExpanded ? '收起' : ('展开全部 ' + alerts.length + ' 条');
    }
  }

  function setPhase(phase, detail) {
    S.phase = phase;
    if (dom.app) dom.app.setAttribute('data-state', phase);
    if (dom.fixtureBanner) dom.fixtureBanner.hidden = phase !== 'fixture';
    if (dom.offlineBanner) {
      dom.offlineBanner.hidden = phase !== 'offline';
      if (phase === 'offline') {
        if (dom.offlineText) dom.offlineText.textContent = '服务不可用';
        if (dom.offlineMeta) dom.offlineMeta.textContent = S.lastSuccessAt ? ('上次成功 ' + fmtTime(S.lastSuccessAt)) : '尚未成功采集';
      }
    }
    if (dom.authBanner) {
      dom.authBanner.hidden = phase !== 'auth';
      if (phase === 'auth' && dom.authText) {
        dom.authText.textContent = detail || '需要凭据：请通过主仓 launcher 打开驾驶舱';
      }
    }
  }

  /* ---------- 底部状态条 ---------- */

  function renderStatusbar() {
    if (!dom.sourcesBar) return;
    clear(dom.sourcesBar);
    var rows = sourceRows().sort(function (a, b) { return severity(a) - severity(b); });
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var st = row.source && row.source.state ? String(row.source.state) : 'unknown';
      var cap = ce('span', 'srccap');
      cap.setAttribute('data-state', st);
      cap.appendChild(ce('span', 'dot ' + (st === 'ok' ? 'dot--ok' : st === 'error' ? 'dot--err' : st === 'timeout' ? 'dot--warn' : 'dot--void')));
      cap.appendChild(ce('span', '', row.id));
      if (st === 'error' || st === 'timeout') {
        var code = ce('span', 'srccap__code', row.source.code || st);
        cap.appendChild(code);
      } else if (st === 'disabled') {
        cap.appendChild(ce('span', 'srccap__code', '未启用'));
      }
      cap.title = row.id + ' · ' + st
        + (row.source.code ? ' · ' + row.source.code : '')
        + (row.source.detail ? ' · ' + row.source.detail : '')
        + ' · 耗时 ' + (row.source.durationMs || 0) + 'ms'
        + (row.source.lastSuccessAt ? ' · 上次成功 ' + fmtTime(row.source.lastSuccessAt) : ' · 尚无成功');
      dom.sourcesBar.appendChild(cap);
    }

    if (dom.gateBar) {
      clear(dom.gateBar);
      var gate = local().gateLock || {};
      var record = gate.record || null;
      dom.gateBar.appendChild(ce('span', 'barsep'));
      var label = ce('span', 'srccap');
      label.setAttribute('data-state', 'ok');
      label.appendChild(ce('span', 'dot ' + (record ? 'dot--warn' : 'dot--ok')));
      label.appendChild(ce('span', '', record ? ('门禁锁 ' + fmtVal(record.owner) + ' · pid ' + fmtVal(record.pid)) : '门禁锁：无锁记录'));
      label.title = record
        ? ('持锁自 ' + fmtVal(record.startedAt) + '；只给记录、不做握手，证明不了持有者存活')
        : 'gate-lock status 无记录';
      if (record && record.startedAt) {
        var dur = ce('span', 'mono', '· ' + fmtAge(Date.now() - toMs(record.startedAt)));
        dur.setAttribute('data-live', 'lock');
        dur.setAttribute('data-since', String(record.startedAt));
        label.appendChild(dur);
      }
      dom.gateBar.appendChild(label);
    }

    if (dom.watchersBar) {
      clear(dom.watchersBar);
      var ws = safeArr(local().watchers);
      var running = 0;
      var pending = 0;
      for (var w = 0; w < ws.length; w++) {
        if (ws[w] && ws[w].running) running++;
        if (ws[w] && ws[w].pending) pending++;
      }
      dom.watchersBar.appendChild(ce('span', 'barsep'));
      var wl = ce('span', 'srccap');
      wl.setAttribute('data-state', running === ws.length ? 'ok' : 'timeout');
      wl.appendChild(ce('span', 'dot ' + (running === ws.length ? 'dot--ok' : 'dot--warn')));
      wl.appendChild(ce('span', '', 'watcher ' + running + '/' + ws.length + ' 运行' + (pending ? ' · 待接住 ' + pending : '')));
      wl.title = '每身份 watcher 的只读快照（running / stopRequested / sequence / pending）';
      dom.watchersBar.appendChild(wl);
    }
  }

  /* ---------- 左：路线图时间轴 ---------- */

  function renderRoadmap() {
    var body = dom.roadmapBody;
    if (!body) return;
    var src = sources().roadmap;
    var state = src && src.state ? String(src.state) : 'unknown';
    if (state === 'disabled') {
      clear(body);
      body.appendChild(makeEmpty('路线治理未启用', 'teamwork.config.json 无 roadmap 块；任务书/报告的路线坐标三行仍必录'));
      if (dom.roadmapMeta) dom.roadmapMeta.textContent = '未启用';
      return;
    }
    if (state !== 'ok') {
      clear(body);
      body.appendChild(makeEmpty('路线图不可用', (src && src.code ? src.code + ' · ' : '') + ((src && src.detail) || '数据源失败')));
      if (dom.roadmapMeta) dom.roadmapMeta.textContent = '不可用';
      return;
    }
    var list = items().filter(function (it) {
      return matchesSearch([it.title, it.id, it.initiative, it.milestone, it.execution].join(' '));
    });
    clear(body);
    if (!list.length) {
      body.appendChild(makeEmpty(S.search ? '无匹配事项' : '活路线图为空', S.search ? ('搜索词：' + S.search) : '所有事项已撤出活路线图'));
      if (dom.roadmapMeta) dom.roadmapMeta.textContent = '0 事项';
      return;
    }
    var wrap = ce('div', 'rmtl');
    // 先按 initiative → milestone 聚合（不依赖事项相邻），再渲染，避免分组头重复
    var inits = [];
    var initMap = new Map();
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      var initKey = it.standalone ? '__standalone__' : String(it.initiative || '—');
      var msKey = it.standalone ? '__standalone__' : String(it.milestone || '—');
      var initObj = initMap.get(initKey);
      if (!initObj) {
        initObj = { label: it.standalone ? '独立任务集' : initKey, milestones: [], msMap: new Map() };
        initMap.set(initKey, initObj);
        inits.push(initObj);
      }
      var msObj = initObj.msMap.get(msKey);
      if (!msObj) {
        msObj = { label: it.standalone ? '独立任务' : msKey, items: [] };
        initObj.msMap.set(msKey, msObj);
        initObj.milestones.push(msObj);
      }
      msObj.items.push(it);
    }
    for (var ii = 0; ii < inits.length; ii++) {
      wrap.appendChild(ce('div', 'rmtl__init', inits[ii].label));
      for (var mm = 0; mm < inits[ii].milestones.length; mm++) {
        var ms = inits[ii].milestones[mm];
        var msBox = ce('div', 'rmtl__ms');
        var head = ce('div', 'rmtl__ms-head');
        head.appendChild(ce('span', '', ms.label));
        head.appendChild(ce('span', 'rmtl__ms-count', ms.items.length + ' 事项'));
        msBox.appendChild(head);
        for (var k = 0; k < ms.items.length; k++) msBox.appendChild(buildRoadmapItem(ms.items[k]));
        wrap.appendChild(msBox);
      }
    }
    body.appendChild(wrap);
    if (dom.roadmapMeta) dom.roadmapMeta.textContent = list.length + ' 事项 · 活路线图';
  }

  function buildRoadmapItem(it) {
    var card = ce('div', 'rmitem');
    card.setAttribute('data-execution', String(it.execution || ''));
    card.appendChild(ce('div', 'rmitem__title', it.title || it.id));
    card.appendChild(makeBadge(it.execution));
    card.appendChild(ce('div', 'rmitem__id', it.id));
    var tags = ce('div', 'rmitem__tags');
    if (it.dispatchEligibility) tags.appendChild(makeTag('tag', it.dispatchEligibility));
    if (it.routeFact) tags.appendChild(makeTag('tag tag--mono', '路线事实：' + it.routeFact));
    if (Number(it.openQuestions) > 0) tags.appendChild(makeTag('tag tag--fact', '待澄清 ' + it.openQuestions));
    card.appendChild(tags);
    var chainBox = ce('div', 'rmitem__chains');
    var cs = safeArr(it.chains);
    var lastFact = 0;
    for (var i = 0; i < cs.length; i++) {
      var c = cs[i];
      var label = (c.machine ? '[' + c.machine + '] ' : '') + c.base + (c.assignee ? ' → ' + c.assignee : '') + ' · ' + c.status;
      var chip = ce('span', 'tag tag--mono', label);
      chip.title = '点击在工作树时间线中定位';
      chip.style.cursor = 'pointer';
      (function (base) {
        chip.addEventListener('click', function () { focusChain(base); });
      })(c.base);
      chainBox.appendChild(chip);
      var key = (c.machine ? c.machine : '_local') + ':' + c.base;
      var lf = S.chainLastFact.get(key);
      if (lf && lf > lastFact) lastFact = lf;
    }
    if (cs.length) card.appendChild(chainBox);
    card.appendChild(ce('div', 'rmitem__time', lastFact ? ('最近事实 ' + fmtTime(lastFact) + ' · ' + fmtAge(Date.now() - lastFact) + '前') : '暂无文件事实'));
    return card;
  }

  function focusChain(base) {
    S.search = String(base || '');
    if (dom.search) dom.search.value = S.search;
    renderAll();
    var target = dom.treesBody && dom.treesBody.querySelector('[data-chain="' + cssEscape(base) + '"]');
    if (target && target.scrollIntoView) target.scrollIntoView({ block: 'center', behavior: S.reduced ? 'auto' : 'smooth' });
  }

  function cssEscape(v) {
    return String(v).replace(/["\\]/g, '\\$&');
  }

  /* ---------- 中：拓扑闭环（圆角折线 + 投递光效） ---------- */

  var TOPO = {
    top: 20, laneX: 56, laneH: 226, laneGap: 22, minLaneW: 600,
    coordX: 78, nodeW: 160, nodeH: 54, agentY: 84,
    mailX: 292, mailW: 100, mailH: 34,
    execX: 468, execGap: 204,
    taskBusY: 52, noticeBusY: 68, reportBusY: 164,
    wtY: 182, wtW: 160, wtH: 34, radius: 12
  };

  function ortho(pts, r) {
    if (!pts || pts.length < 2) return '';
    var d = 'M ' + round1(pts[0][0]) + ' ' + round1(pts[0][1]);
    for (var i = 1; i < pts.length - 1; i++) {
      var p0 = pts[i - 1];
      var p1 = pts[i];
      var p2 = pts[i + 1];
      if ((p0[0] === p1[0] && p1[0] === p2[0]) || (p0[1] === p1[1] && p1[1] === p2[1])) {
        d += ' L ' + round1(p1[0]) + ' ' + round1(p1[1]);
        continue;
      }
      var v1x = p1[0] - p0[0];
      var v1y = p1[1] - p0[1];
      var v2x = p2[0] - p1[0];
      var v2y = p2[1] - p1[1];
      var l1 = Math.sqrt(v1x * v1x + v1y * v1y) || 1;
      var l2 = Math.sqrt(v2x * v2x + v2y * v2y) || 1;
      var rr = Math.min(r, l1 / 2, l2 / 2);
      var ax = p1[0] - (v1x / l1) * rr;
      var ay = p1[1] - (v1y / l1) * rr;
      var bx = p1[0] + (v2x / l2) * rr;
      var by = p1[1] + (v2y / l2) * rr;
      d += ' L ' + round1(ax) + ' ' + round1(ay) + ' Q ' + round1(p1[0]) + ' ' + round1(p1[1]) + ' ' + round1(bx) + ' ' + round1(by);
    }
    var last = pts[pts.length - 1];
    d += ' L ' + round1(last[0]) + ' ' + round1(last[1]);
    return d;
  }

  function agentIdsOf(machinesList) {
    var ids = new Set();
    for (var i = 0; i < machinesList.length; i++) {
      var agents = safeArr(machinesList[i].agents);
      for (var j = 0; j < agents.length; j++) if (agents[j] && agents[j].id) ids.add(String(agents[j].id));
    }
    return ids;
  }

  function parsePair(fileName, agentIds) {
    var base = String(fileName || '').replace(/\.md$/i, '');
    var isNotice = /-notice\d*$/.test(base);
    if (isNotice) base = base.replace(/-notice\d*$/, '');
    var at = base.lastIndexOf('@');
    if (at <= 0 || at >= base.length - 1) return null;
    var to = base.slice(at + 1);
    if (!agentIds.has(to)) return null;
    var left = base.slice(0, at);
    var from = null;
    agentIds.forEach(function (id) {
      if (left.length > id.length && left.slice(left.length - id.length - 1) === '-' + id) {
        if (!from || id.length > from.length) from = id;
      }
    });
    return from ? { from: from, to: to, notice: isNotice } : null;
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

  function computeTopo() {
    var ms = machines();
    var out = { lanes: [], nodes: [], edges: [], flows: [], labels: [], width: 660, height: 240, empty: true };
    if (!ms.length) return out;
    out.empty = false;
    var wts = safeArr(local().worktrees);
    var cs = chains();
    var chainOk = sources().chain && sources().chain.state === 'ok';
    var maxLaneW = TOPO.minLaneW;

    for (var mi = 0; mi < ms.length; mi++) {
      var machine = ms[mi];
      var mid = machine.id === null || machine.id === undefined ? '_local' : String(machine.id);
      var laneTop = TOPO.top + mi * (TOPO.laneH + TOPO.laneGap);
      var agents = safeArr(machine.agents).filter(function (a) { return a && a.id !== undefined && a.id !== null; });
      var coord = null;
      var others = [];
      for (var ai = 0; ai < agents.length; ai++) {
        if (!coord && agents[ai].role === 'coordinator') coord = agents[ai];
        else others.push(agents[ai]);
      }
      var contentRight = others.length ? (TOPO.execX + (others.length - 1) * TOPO.execGap + TOPO.nodeW) : (TOPO.mailX + TOPO.mailW);
      var laneW = Math.max(TOPO.minLaneW, contentRight - TOPO.laneX + 28);
      if (laneW > maxLaneW) maxLaneW = laneW;
      out.lanes.push({ key: 'lane|' + mid, x: TOPO.laneX, y: laneTop, w: laneW, h: TOPO.laneH, label: mid + (machine.host ? ' · ' + machine.host : '') });

      var machineChains = cs.filter(function (c) { return c && (c.machine === mid || (c.machine === '_local' && mid === '_local')); });
      var agentY = laneTop + TOPO.agentY;
      var coordCY = agentY + TOPO.nodeH / 2;
      var coordRight = TOPO.coordX + TOPO.nodeW;
      var taskBusY = laneTop + TOPO.taskBusY;
      var noticeBusY = laneTop + TOPO.noticeBusY;
      var reportBusY = laneTop + TOPO.reportBusY;

      var execInfos = [];
      for (var oi = 0; oi < others.length; oi++) {
        var agent = others[oi];
        var x = TOPO.execX + oi * TOPO.execGap;
        var key = 'agent|' + mid + '|' + agent.id;
        var count = 0;
        if (chainOk) {
          for (var k = 0; k < machineChains.length; k++) {
            if (machineChains[k] && machineChains[k].assignee === agent.id) count++;
          }
        }
        out.nodes.push({
          key: key, type: 'agent', x: x, y: agentY, w: TOPO.nodeW, h: TOPO.nodeH,
          cls: 'topo__node topo__node--executor',
          name: String(agent.id), role: 'executor · ' + mid, meta: chainOk ? ('链 ' + count) : '链 —',
          title: agent.id + ' · executor · 机器 ' + mid,
          search: [agent.id, 'executor', mid, agent.worktree || ''].join(' ').toLowerCase()
        });
        execInfos.push({ key: key, agent: agent, x: x });
        addWorktreeNode(out, wts, agent, mid, x, laneTop + TOPO.wtY);
      }

      if (coord) {
        var coordKey = 'agent|' + mid + '|' + coord.id;
        out.nodes.push({
          key: coordKey, type: 'agent', x: TOPO.coordX, y: agentY, w: TOPO.nodeW, h: TOPO.nodeH,
          cls: 'topo__node topo__node--coordinator',
          name: String(coord.id), role: 'coordinator · ' + mid, meta: chainOk ? ('链 ' + machineChains.length) : '链 —',
          title: coord.id + ' · coordinator · 机器 ' + mid,
          search: [coord.id, 'coordinator', mid, '主脑'].join(' ').toLowerCase()
        });
        addWorktreeNode(out, wts, coord, mid, TOPO.coordX, laneTop + TOPO.wtY);
      } else {
        var coordKey = null;
      }

      var taskMbKey = 'mb-task|' + mid;
      var reportMbKey = 'mb-report|' + mid;
      out.nodes.push({
        key: taskMbKey, type: 'mailbox', x: TOPO.mailX, y: taskBusY - TOPO.mailH / 2, w: TOPO.mailW, h: TOPO.mailH,
        cls: 'topo__node topo__node--mailbox', name: 'task/', role: '信箱', meta: '',
        title: '信箱入口 ' + mid + '/task/（任务书落箱）', search: ['task/', '信箱', mid].join(' ').toLowerCase()
      });
      out.nodes.push({
        key: reportMbKey, type: 'mailbox', x: TOPO.mailX, y: reportBusY - TOPO.mailH / 2, w: TOPO.mailW, h: TOPO.mailH,
        cls: 'topo__node topo__node--mailbox', name: 'report/', role: '信箱', meta: '',
        title: '信箱入口 ' + mid + '/report/（报告落箱）', search: ['report/', '信箱', mid].join(' ').toLowerCase()
      });

      if (!coordKey || !execInfos.length) continue;

      var lastTaskStubX = execInfos[execInfos.length - 1].x + 40;
      var lastReportStubX = execInfos[execInfos.length - 1].x + TOPO.nodeW - 40;
      var lastNoticeStubX = execInfos[execInfos.length - 1].x + 80;

      // 派单环：主脑 → task/ → 上环总线 → 各执行者
      var pTask = [[coordRight, coordCY - 14], [TOPO.mailX - 30, coordCY - 14], [TOPO.mailX - 30, taskBusY], [TOPO.mailX, taskBusY]];
      out.edges.push({ id: 'e:task:' + mid + ':coord->mb', type: 'task', d: ortho(pTask, TOPO.radius) });
      out.edges.push({ id: 'e:task:' + mid + ':bus', type: 'task', d: ortho([[TOPO.mailX + TOPO.mailW, taskBusY], [lastTaskStubX, taskBusY]], TOPO.radius) });
      // 报告环：各执行者 → 下环总线 → report/ → 主脑
      out.edges.push({ id: 'e:report:' + mid + ':bus', type: 'report', d: ortho([[lastReportStubX, reportBusY], [TOPO.mailX + TOPO.mailW, reportBusY]], TOPO.radius) });
      var pReport = [[TOPO.mailX, reportBusY], [coordRight + 30, reportBusY], [coordRight + 30, coordCY + 14], [coordRight, coordCY + 14]];
      out.edges.push({ id: 'e:report:' + mid + ':mb->coord', type: 'report', d: ortho(pReport, TOPO.radius) });
      // notice：主脑 → notice 总线 → 各执行者
      var pNotice = [[coordRight, coordCY], [TOPO.mailX + TOPO.mailW + 26, coordCY], [TOPO.mailX + TOPO.mailW + 26, noticeBusY], [lastNoticeStubX, noticeBusY]];
      out.edges.push({ id: 'e:notice:' + mid + ':bus', type: 'notice', d: ortho(pNotice, TOPO.radius) });
      out.labels.push({ x: TOPO.mailX + TOPO.mailW + 8, y: taskBusY - 7, text: '派单环', cls: 'topo__label topo__label--task' });
      out.labels.push({ x: TOPO.mailX + TOPO.mailW + 8, y: reportBusY - 7, text: '报告环', cls: 'topo__label topo__label--report' });
      out.labels.push({ x: TOPO.mailX + TOPO.mailW + 34, y: noticeBusY - 7, text: 'notice', cls: 'topo__label topo__label--notice' });

      for (var ei = 0; ei < execInfos.length; ei++) {
        var info = execInfos[ei];
        var taskStubX = info.x + 40;
        var reportStubX = info.x + TOPO.nodeW - 40;
        var noticeStubX = info.x + 80;
        out.edges.push({ id: 'e:task:' + mid + ':stub:' + info.agent.id, type: 'task', d: ortho([[taskStubX, taskBusY], [taskStubX, agentY]], TOPO.radius) });
        out.edges.push({ id: 'e:report:' + mid + ':stub:' + info.agent.id, type: 'report', d: ortho([[reportStubX, agentY + TOPO.nodeH], [reportStubX, reportBusY]], TOPO.radius) });
        out.edges.push({ id: 'e:notice:' + mid + ':stub:' + info.agent.id, type: 'notice', d: ortho([[noticeStubX, noticeBusY], [noticeStubX, agentY]], TOPO.radius) });

        out.flows.push({
          id: 'flow:task:' + mid + ':' + info.agent.id, kind: 'task', from: coordKey, to: info.key,
          d: ortho(pTask.concat([[TOPO.mailX + TOPO.mailW, taskBusY], [taskStubX, taskBusY], [taskStubX, agentY]]), TOPO.radius)
        });
        out.flows.push({
          id: 'flow:report:' + mid + ':' + info.agent.id, kind: 'report', from: info.key, to: coordKey,
          d: ortho([[reportStubX, agentY + TOPO.nodeH], [reportStubX, reportBusY], [TOPO.mailX + TOPO.mailW, reportBusY], [TOPO.mailX, reportBusY]].concat(pReport.slice(1)), TOPO.radius)
        });
        out.flows.push({
          id: 'flow:notice:' + mid + ':' + info.agent.id, kind: 'notice', from: coordKey, to: info.key,
          d: ortho([[coordRight, coordCY], [TOPO.mailX + TOPO.mailW + 26, coordCY], [TOPO.mailX + TOPO.mailW + 26, noticeBusY], [noticeStubX, noticeBusY], [noticeStubX, agentY]], TOPO.radius)
        });
      }
    }

    for (var lw = 0; lw < out.lanes.length; lw++) out.lanes[lw].w = maxLaneW;
    out.width = Math.max(660, TOPO.laneX + maxLaneW + 28);
    out.height = TOPO.top + ms.length * (TOPO.laneH + TOPO.laneGap) + 6;
    return out;
  }

  function addWorktreeNode(out, wts, agent, mid, x, y) {
    var wt = findLocalWorktree(wts, agent);
    var hasDef = agent.worktree !== null && agent.worktree !== undefined && agent.worktree !== '';
    if (!wt && !hasDef) return;
    var key = 'wt|' + mid + '|' + agent.id;
    var observable = !!(wt && wt.remote !== true);
    if (observable) {
      var flags = [];
      if (wt.missing) flags.push('缺失');
      if (wt.conflictsMain) flags.push('撞主树');
      if (wt.mailboxAbnormal) flags.push('信箱异常');
      if (wt.registered === false) flags.push('未注册');
      var dirtyN = safeArr(wt.dirty).length;
      var headPart = wt.branch ? String(wt.branch) : (wt.detached ? 'detached' : shortHash(wt.head));
      var parts = [headPart];
      if (dirtyN) parts.push('dirty ' + dirtyN);
      for (var f = 0; f < flags.length; f++) parts.push(flags[f]);
      var metaRaw = parts.join(' · ');
      out.nodes.push({
        key: key, type: 'worktree', x: x, y: y, w: TOPO.wtW, h: TOPO.wtH, cls: 'topo__node',
        name: truncateText(String(wt.alias || agent.worktree || 'worktree'), 18), role: '', meta: truncateText(metaRaw, 26),
        title: '工作树 ' + String(wt.alias || agent.worktree || '') + ' · ' + metaRaw,
        search: [wt.alias || '', agent.worktree || '', 'worktree', headPart].join(' ').toLowerCase()
      });
    } else {
      var label = agent.worktree ? String(agent.worktree) : '工作树';
      out.nodes.push({
        key: key, type: 'worktree', x: x, y: y, w: TOPO.wtW, h: TOPO.wtH, cls: 'topo__node topo__node--void',
        name: truncateText(label, 18), role: '', meta: '不可观测',
        title: label + ' · 不可观测（他机运行态仅信箱同步）',
        search: [label, '不可观测', mid, agent.id].join(' ').toLowerCase()
      });
    }
    out.edges.push({
      id: 'e:wt:' + mid + ':' + agent.id, type: 'wt',
      d: 'M ' + round1(x + TOPO.nodeW / 2) + ' ' + round1(y - TOPO.wtY + TOPO.agentY + TOPO.nodeH) + ' L ' + round1(x + TOPO.nodeW / 2) + ' ' + round1(y)
    });
  }

  function renderTopo() {
    var svg = dom.topoSvg;
    if (!svg) return;
    cancelAllParticles();
    clear(svg);
    S.flows = new Map();
    S.topoNodes = new Map();
    var model = computeTopo();
    svg.setAttribute('viewBox', '0 0 ' + round1(model.width) + ' ' + round1(model.height));

    var defs = sv('defs');
    var marker = sv('marker', { id: 'topoArrow', viewBox: '0 0 10 10', refX: 8, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' });
    marker.appendChild(sv('path', { d: 'M 0 1 L 9 5 L 0 9 z', class: 'topo__arrow' }));
    defs.appendChild(marker);
    svg.appendChild(defs);

    var viewport = sv('g', { class: 'topo__viewport' });
    var lanesG = sv('g', { class: 'topo__lanes' });
    var edgesG = sv('g', { class: 'topo__edges' });
    var fxG = sv('g', { class: 'topo__particles' });
    var nodesG = sv('g', { class: 'topo__nodes' });
    viewport.appendChild(lanesG);
    viewport.appendChild(edgesG);
    viewport.appendChild(fxG);
    viewport.appendChild(nodesG);
    svg.appendChild(viewport);

    if (model.empty) {
      var empty = sv('text', { class: 'topo__lane-label', x: 24, y: 44 });
      empty.textContent = '名册不可观测（config 源无机器域）';
      viewport.appendChild(empty);
      applyTopoView(viewport);
      return;
    }

    for (var l = 0; l < model.lanes.length; l++) {
      var lane = model.lanes[l];
      var lg = sv('g', { class: 'topo__lane-group' });
      lg.appendChild(sv('rect', { class: 'topo__lane', x: round1(lane.x), y: round1(lane.y), width: round1(lane.w), height: round1(lane.h), rx: 14, ry: 14 }));
      var lt = sv('text', { class: 'topo__lane-label', x: round1(lane.x + 12), y: round1(lane.y + 18) });
      lt.textContent = lane.label;
      lg.appendChild(lt);
      lanesG.appendChild(lg);
    }

    for (var e = 0; e < model.edges.length; e++) {
      var edge = model.edges[e];
      var path = sv('path', { d: edge.d, class: 'topo__edge topo__edge--' + edge.type });
      if (edge.type !== 'wt') path.setAttribute('marker-end', 'url(#topoArrow)');
      edgesG.appendChild(path);
    }

    for (var lb = 0; lb < model.labels.length; lb++) {
      var label = model.labels[lb];
      var labelEl = sv('text', { class: label.cls, x: round1(label.x), y: round1(label.y) });
      labelEl.textContent = label.text;
      edgesG.appendChild(labelEl);
    }

    for (var n = 0; n < model.nodes.length; n++) {
      var node = model.nodes[n];
      var g = sv('g', { class: node.cls });
      g.setAttribute('data-key', node.key);
      g.appendChild(sv('rect', { class: 'topo__node-box', x: round1(node.x), y: round1(node.y), width: round1(node.w), height: round1(node.h), rx: 10, ry: 10 }));
      var nameT = sv('text', { class: 'topo__node-name', x: round1(node.x + 12), y: round1(node.y + 20) });
      nameT.textContent = node.name;
      g.appendChild(nameT);
      if (node.role) {
        var roleT = sv('text', { class: 'topo__node-role', x: round1(node.x + 12), y: round1(node.y + 35) });
        roleT.textContent = node.role;
        g.appendChild(roleT);
      }
      if (node.meta) {
        var metaT = sv('text', { class: 'topo__node-meta', x: round1(node.x + 12), y: round1(node.y + (node.role ? 48 : 36)) });
        metaT.textContent = node.meta;
        g.appendChild(metaT);
      }
      var titleEl = sv('title');
      titleEl.textContent = node.title || node.name;
      g.appendChild(titleEl);
      (function (key, searchText) {
        g.addEventListener('click', function (ev) {
          ev.stopPropagation();
          S.focusKey = S.focusKey === key ? null : key;
          applyFocus();
        });
      })(node.key, node.search);
      nodesG.appendChild(g);
      S.topoNodes.set(node.key, { el: g, search: node.search || '' });
    }

    for (var f = 0; f < model.flows.length; f++) {
      var flow = model.flows[f];
      var fp = sv('path', { d: flow.d, class: 'topo__flow', fill: 'none', stroke: 'none', pathLength: 1 });
      fxG.appendChild(fp);
      S.flows.set(flow.id, { id: flow.id, kind: flow.kind, from: flow.from, to: flow.to, pathEl: fp });
    }

    S.topoFx = fxG;
    applyTopoView(viewport);
    applyFocus();
  }

  function applyTopoView(viewport) {
    var v = S.view;
    viewport.setAttribute('transform', 'translate(' + round1(v.tx) + ' ' + round1(v.ty) + ') scale(' + round1(v.scale) + ')');
  }

  function applyFocus() {
    var focus = S.focusKey;
    if (S.topoFx) {
      var old = S.topoFx.querySelectorAll('.topo__trace');
      for (var i = 0; i < old.length; i++) {
        if (old[i].parentNode) old[i].parentNode.removeChild(old[i]);
      }
    }
    S.topoNodes.forEach(function (rec, key) {
      var el = rec.el;
      var dim = false;
      if (S.search) dim = rec.search.indexOf(S.search) < 0;
      if (focus) dim = key !== focus && !isRelated(key, focus);
      el.classList.toggle('is-dim', dim);
      el.classList.toggle('is-selected', focus === key);
    });
    if (focus && S.topoFx) {
      S.flows.forEach(function (flow) {
        if (flow.from !== focus && flow.to !== focus) return;
        S.topoFx.appendChild(sv('path', {
          d: flow.pathEl.getAttribute('d'),
          class: 'topo__trace topo__trace--' + flow.kind,
          pathLength: 1
        }));
      });
    }
  }

  function isRelated(key, focus) {
    var hit = false;
    S.flows.forEach(function (flow) {
      if ((flow.from === focus && flow.to === key) || (flow.to === focus && flow.from === key)) hit = true;
    });
    return hit;
  }

  /* ---------- 投递光效 ---------- */

  function playFlowForEvent(ev) {
    if (S.paused || S.reduced || !S.flows.size) return;
    var kind = eventFileKind(ev);
    if (kind !== 'task' && kind !== 'report' && kind !== 'notice') return;
    var ids = agentIdsOf(machines());
    var pair = parsePair(eventFileName(ev), ids);
    if (!pair) return;
    var target = null;
    S.flows.forEach(function (flow) {
      if (target) return;
      if (flow.kind !== kind) return;
      var fromOk = flow.from.indexOf('|' + pair.from) >= 0;
      var toOk = flow.to.indexOf('|' + pair.to) >= 0;
      if (fromOk && toOk) target = flow;
    });
    if (target) playFlow(target);
  }

  function eventFileName(ev) {
    var evid = ev && ev.evidence ? String(ev.evidence) : '';
    if (!evid) return '';
    return evid.split(':').slice(1).join(':').split('/').filter(Boolean).pop() || '';
  }

  function eventFileKind(ev) {
    var evid = ev && ev.evidence ? String(ev.evidence) : '';
    var name = eventFileName(ev);
    var isNotice = /-notice\d*\.md$/i.test(name) || /-notice\d*(\.md)?$/i.test(evid);
    if (/\/task\//.test(evid) || name.indexOf('task-') === 0) return isNotice ? 'notice' : 'task';
    if (/\/report\//.test(evid) || name.indexOf('report-') === 0) return 'report';
    return null;
  }

  function machineIdFromFlowId(id) {
    var parts = String(id || '').split(':');
    return parts.length >= 3 ? parts[2] : null;
  }

  function flashNode(key) {
    var rec = S.topoNodes.get(key);
    if (!rec || !rec.el) return;
    rec.el.classList.add('is-arrive');
    setTimeout(function () { rec.el.classList.remove('is-arrive'); }, 900);
  }

  /* 投递光效：pathLength=1 归一化，一小段 dash 沿环从源跑到目标（CSS 动画），
     结尾整条边保持点亮再淡出；途经信箱与到达节点各有一次闪烁。 */
  function playFlow(flow) {
    if (S.paused || S.reduced || !S.topoFx) return;
    if (S.particles.length >= 10) return;
    var total = 0;
    try { total = flow.pathEl.getTotalLength(); } catch (e) { total = 0; }
    if (!total) return;
    var light = sv('path', {
      d: flow.pathEl.getAttribute('d'),
      class: 'topo__light topo__light--' + flow.kind,
      pathLength: 1
    });
    var head = sv('circle', { r: 4, cx: 0, cy: 0, class: 'topo__particle topo__particle--' + flow.kind });
    S.topoFx.appendChild(light);
    S.topoFx.appendChild(head);
    var rec = { light: light, head: head, raf: 0, timers: [], done: false };
    S.particles.push(rec);
    var mid = machineIdFromFlowId(flow.id);
    var passKey = flow.kind === 'task' ? ('mb-task|' + mid) : (flow.kind === 'report' ? ('mb-report|' + mid) : null);
    var passed = false;
    var start = performance.now();
    var dur = 1150;
    function step(ts) {
      if (rec.done) return;
      if (S.paused || S.reduced) { cancelParticle(rec); return; }
      var p = clamp((ts - start) / dur, 0, 1);
      var eased = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
      try {
        var pt = flow.pathEl.getPointAtLength(clamp(total * eased, 0, total));
        head.setAttribute('cx', round1(pt.x));
        head.setAttribute('cy', round1(pt.y));
      } catch (e) { /* ignore */ }
      if (!passed && passKey && p > 0.42) { passed = true; flashNode(passKey); }
      if (p >= 1) {
        flashNode(flow.to);
        rec.raf = 0;
        rec.timers.push(setTimeout(function () { light.classList.add('is-fading'); }, 2200));
        rec.timers.push(setTimeout(function () { cancelParticle(rec); }, 3000));
        return;
      }
      rec.raf = requestAnimationFrame(step);
    }
    rec.raf = requestAnimationFrame(step);
  }

  function cancelParticle(rec) {
    if (!rec || rec.done) return;
    rec.done = true;
    if (rec.raf) cancelAnimationFrame(rec.raf);
    if (rec.timers) {
      for (var t = 0; t < rec.timers.length; t++) clearTimeout(rec.timers[t]);
    }
    if (rec.light && rec.light.parentNode) rec.light.parentNode.removeChild(rec.light);
    if (rec.head && rec.head.parentNode) rec.head.parentNode.removeChild(rec.head);
    var idx = S.particles.indexOf(rec);
    if (idx >= 0) S.particles.splice(idx, 1);
  }

  function cancelAllParticles() {
    var list = S.particles.slice();
    for (var i = 0; i < list.length; i++) cancelParticle(list[i]);
  }

  function flushFlows() {
    if (!S.pendingFlows.length) return;
    var events = S.pendingFlows;
    S.pendingFlows = [];
    if (S.paused || S.reduced) return;
    for (var i = 0; i < events.length; i++) playFlowForEvent(events[i]);
  }

  /* ---------- 中：投递动画展示区 ---------- */

  function describeEvent(ev) {
    var type = ev && ev.type ? String(ev.type) : '';
    var from = fmtVal(ev && ev.from);
    var to = fmtVal(ev && ev.to);
    var evid = ev && ev.evidence ? String(ev.evidence) : '';
    switch (type) {
      case 'file_added': {
        var addedKind = eventFileKind(ev);
        if (addedKind === 'notice') return { text: 'notice 投递（协调通知，不构成合同变更）', dir: null, tag: '文件事实' };
        return { text: '有新交付', dir: null, tag: '文件事实' };
      }
      case 'file_archived': return { text: '位置迁移至归档区（不等于链完成）', dir: null, tag: '文件事实' };
      case 'file_rewritten': return { text: '信箱活跃文件内容变化（面板侧观察）', dir: null, tag: '面板侧观察' };
      case 'file_removed': return { text: '文件不再可见（不推断原因）', dir: null, tag: '文件事实' };
      case 'chain_added': return { text: '链出现 · 当前状态 ' + to, dir: null, tag: '' };
      case 'chain_removed': return { text: '链不再出现（不推断原因）', dir: null, tag: '' };
      case 'chain_status_changed': return { text: '状态 ' + from + ' → ' + to, dir: null, tag: '' };
      case 'chain_problem_changed': return { text: '机检问题变化 ' + from + ' → ' + to, dir: null, tag: '' };
      case 'roadmap_item_added': return { text: '事项进入活路线图', dir: null, tag: '' };
      case 'roadmap_item_removed': return { text: '撤出活路线图（是否出口验收完成本面板无法区分）', dir: null, tag: '' };
      case 'roadmap_item_changed': return { text: '事项字段变化 ' + from + ' → ' + to, dir: null, tag: '' };
      case 'delegation_added': return { text: '出现委派单文件', dir: null, tag: '文件事实' };
      case 'delegation_archived': return { text: '委派单位置迁移至归档区', dir: null, tag: '文件事实' };
      case 'worktree_changed': return { text: '工作树内容变化（依据 dirty/head）', dir: null, tag: '文件事实' };
      case 'watcher_changed': return { text: 'watcher 实际值变化 ' + from + ' → ' + to, dir: null, tag: '' };
      case 'gate_lock_changed': return { text: '门禁锁记录变化（不推断持有者存活）', dir: null, tag: '' };
      case 'definition_changed': return { text: '名册定义变化（结构重排提示）', dir: null, tag: '' };
      default: return { text: (type || 'event') + ' ' + from + ' → ' + to, dir: null, tag: '' };
    }
  }

  function considerBatch(frameId, capturedAt, since, events, isFirst) {
    if (frameId === null || frameId === undefined) return;
    if (S.seenFrames.has(frameId)) return;
    S.seenFrames.add(frameId);
    if (!Array.isArray(events) || !events.length) return;
    if (S.initialFrameId === null) S.initialFrameId = frameId;
    var isStatic = isFirst === true || frameId <= S.initialFrameId;
    S.batches.unshift({ frameId: frameId, capturedAt: capturedAt || (events[0] && events[0].at) || null, since: since || null, events: events, isStatic: isStatic });
    if (S.batches.length > 20) S.batches.length = 20;
    if (!isStatic) {
      for (var i = 0; i < events.length; i++) {
        if (events[i] && events[i].type === 'file_added') S.pendingFlows.push(events[i]);
      }
    }
  }

  function renderStage() {
    var body = dom.stageBody;
    if (!body) return;
    clear(body);
    if (!S.batches.length) {
      body.appendChild(makeEmpty('尚无事件批次', '首帧只渲染终态；后续帧的变化会以一次性动画出现在这里'));
      if (dom.stageMeta) dom.stageMeta.textContent = '0 批';
      return;
    }
    var wrap = ce('div', 'stage');
    var total = 0;
    for (var b = 0; b < S.batches.length; b++) {
      var batch = S.batches[b];
      total += batch.events.length;
      var row = ce('div', 'stage__batch');
      row.appendChild(ce('span', '', '帧 #' + batch.frameId));
      row.appendChild(ce('span', '', batch.since ? ('自 ' + fmtTime(batch.since) + ' 至 ' + fmtTime(batch.capturedAt)) : fmtTime(batch.capturedAt)));
      row.appendChild(ce('span', '', batch.events.length + ' 条' + (batch.isStatic ? ' · 首帧静态' : '')));
      wrap.appendChild(row);
      var chips = ce('div', 'stage__chips');
      for (var i = 0; i < batch.events.length; i++) {
        var ev = batch.events[i];
        var info = describeEvent(ev);
        var chip = ce('span', 'chip-ev chip-ev--' + String(ev.type || 'event') + (batch.isStatic ? '' : ' chip-ev--fresh'));
        chip.appendChild(ce('span', 'chip-ev__type', String(ev.type || 'event')));
        chip.appendChild(ce('span', '', info.text));
        if (ev.evidence) {
          var evidEl = ce('span', 'chip-ev__evid');
          appendBreakable(evidEl, String(ev.evidence));
          chip.appendChild(evidEl);
        }
        if (info.tag) chip.appendChild(makeTag('tag tag--fact', info.tag));
        chip.title = '采集于 ' + fmtTime(ev.at);
        chips.appendChild(chip);
      }
      wrap.appendChild(chips);
    }
    body.appendChild(wrap);
    if (dom.stageMeta) dom.stageMeta.textContent = S.batches.length + ' 批 · ' + total + ' 条';
  }

  /* ---------- 右：按工作树切分的任务时间线 ---------- */

  function entryLabel(entry) {
    var kind = entry.kind === 'report' ? '报告' : '任务书';
    var ver = 'R' + (entry.round || 0) + 'v' + (entry.revision || 0);
    if (entry.lifecycle === 'cancel_requested') return kind + ' ' + ver + ' 取消';
    return kind + ' ' + ver;
  }

  function renderTrees() {
    var body = dom.treesBody;
    if (!body) return;
    clear(body);
    var cs = chains().filter(function (c) { return matchesSearch(chainSearchText(c)); });
    var wts = safeArr(local().worktrees);
    var groups = [];
    var byAgent = new Map();
    for (var w = 0; w < wts.length; w++) {
      var row = wts[w];
      if (!row) continue;
      var alias = row.alias ? String(row.alias) : (row.path ? String(row.path).split(/[\\/]/).filter(Boolean).pop() : 'worktree');
      var group = { key: 'wt:' + alias, alias: alias, row: row, chains: [] };
      groups.push(group);
      byAgent.set(alias, group);
    }
    var unassigned = { key: 'wt:none', alias: '未指派 / 无执行者', row: null, chains: [] };
    var remote = { key: 'wt:void', alias: '不可观测（他机或无本机工作树）', row: null, chains: [], isVoid: true };

    for (var i = 0; i < cs.length; i++) {
      var chain = cs[i];
      var assignee = chain.assignee ? String(chain.assignee) : null;
      if (!assignee) { unassigned.chains.push(chain); continue; }
      var group = byAgent.get(assignee);
      if (group) { group.chains.push(chain); continue; }
      var declared = false;
      var ms = machines();
      for (var m = 0; m < ms.length; m++) {
        var agents = safeArr(ms[m].agents);
        for (var a = 0; a < agents.length; a++) {
          if (agents[a] && String(agents[a].id) === assignee && agents[a].worktree) declared = true;
        }
      }
      if (declared) remote.chains.push(chain);
      else unassigned.chains.push(chain);
    }

    var ordered = groups.filter(function (g) { return g.chains.length || g.row; });
    if (unassigned.chains.length) ordered.push(unassigned);
    if (remote.chains.length) ordered.push(remote);

    if (!ordered.length) {
      body.appendChild(makeEmpty('暂无任务链', 'chain-status 返回 0 条链，或被搜索词过滤'));
      if (dom.treesMeta) dom.treesMeta.textContent = '0 链';
      return;
    }

    var totalChains = 0;
    for (var g = 0; g < ordered.length; g++) {
      var grp = ordered[g];
      totalChains += grp.chains.length;
      var box = ce('div', 'wt');
      if (grp.isVoid) box.classList.add('wt--void');
      var head = ce('div', 'wt__head');
      head.appendChild(ce('span', 'wt__alias', grp.alias));
      var meta = ce('span', 'wt__meta');
      if (grp.row) {
        if (grp.row.remote) meta.appendChild(makeTag('tag tag--void', '他机 · 不可观测'));
        if (grp.row.registered === false) meta.appendChild(makeTag('tag tag--fact', '未注册'));
        if (grp.row.missing) meta.appendChild(makeTag('tag tag--fact', '缺失'));
        if (grp.row.conflictsMain) meta.appendChild(makeTag('tag tag--fact', '撞主树'));
        if (grp.row.mailboxAbnormal) meta.appendChild(makeTag('tag tag--fact', '信箱异常'));
        meta.appendChild(makeTag('tag tag--mono', grp.row.branch ? String(grp.row.branch) : (grp.row.detached ? 'detached' : shortHash(grp.row.head))));
        var dirtyN = safeArr(grp.row.dirty).length;
        if (dirtyN) meta.appendChild(makeTag('tag tag--mono', 'dirty ' + dirtyN));
        if (grp.row.syncEligible === false) meta.appendChild(makeTag('tag tag--fact', '不可换基'));
      } else if (grp.isVoid) {
        meta.appendChild(makeTag('tag tag--void', '仅信箱同步'));
      }
      head.appendChild(meta);
      box.appendChild(head);
      var bodyBox = ce('div', 'wt__body');
      if (!grp.chains.length) {
        bodyBox.appendChild(makeEmpty('无活跃链', '该工作树当前没有指派给它的链'));
      }
      for (var c = 0; c < grp.chains.length; c++) {
        bodyBox.appendChild(buildChainTimeline(grp.chains[c]));
      }
      box.appendChild(bodyBox);
      body.appendChild(box);
    }
    if (dom.treesMeta) dom.treesMeta.textContent = ordered.length + ' 组 · ' + totalChains + ' 链';
  }

  function buildChainTimeline(chain) {
    var wrap = ce('div', 'wtchain');
    wrap.setAttribute('data-chain', chain.base || '');
    var head = ce('div', 'wtchain__head');
    head.appendChild(ce('span', 'wtchain__base', chain.base || chain.key));
    if (chain.machine && chain.machine !== '_local') head.appendChild(makeTag('tag tag--mono', chain.machine));
    var lastFact = chainLastFact(chain);
    head.appendChild(makeTag('tag tag--mono', lastFact ? ('最近事实 ' + fmtTime(lastFact)) : '无文件事实'));
    head.appendChild(makeBadge(chain.status, 'wtchain__badge'));
    wrap.appendChild(head);

    var list = ce('ol', 'wttl');
    var entries = safeArr(chain.entries).slice().sort(function (a, b) {
      var ra = Number(a.round) || 0;
      var rb = Number(b.round) || 0;
      if (ra !== rb) return ra - rb;
      var va = Number(a.revision) || 0;
      var vb = Number(b.revision) || 0;
      if (va !== vb) return va - vb;
      var la = a.lifecycle === 'cancel_requested' ? 1 : 0;
      var lb = b.lifecycle === 'cancel_requested' ? 1 : 0;
      if (la !== lb) return la - lb;
      return (a.kind === 'report' ? 1 : 0) - (b.kind === 'report' ? 1 : 0);
    });
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      var step = ce('li', 'wtstep');
      step.setAttribute('data-kind', entry.kind);
      step.setAttribute('data-area', entry.area);
      step.setAttribute('tabindex', '0');
      step.appendChild(ce('span', 'wtstep__ver', entryLabel(entry)));
      var nameEl = ce('span', 'wtstep__name');
      appendBreakable(nameEl, entry.name);
      step.appendChild(nameEl);
      step.appendChild(makeTag('tag tag--mono wtstep__tag', entry.area === 'archive' ? '归档' : '活跃'));
      (function (e, ch) {
        step.addEventListener('click', function () { openEntryDrawer(e, ch); });
        step.addEventListener('keydown', function (ev) {
          if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); openEntryDrawer(e, ch); }
        });
      })(entry, chain);
      list.appendChild(step);
    }
    wrap.appendChild(list);
    return wrap;
  }

  /* ---------- 抽屉：条目详情 + 正文 ---------- */

  function openDrawer(title) {
    if (!dom.drawer) return;
    dom.drawer.hidden = false;
    if (dom.drawerTitle) dom.drawerTitle.textContent = title || '—';
    if (dom.drawerMeta) clear(dom.drawerMeta);
    if (dom.drawerBody) clear(dom.drawerBody);
    requestAnimationFrame(function () {
      if (dom.drawer) dom.drawer.classList.add('is-open');
      if (dom.drawerBackdrop) dom.drawerBackdrop.classList.add('is-open');
    });
  }

  function closeDrawer() {
    if (!dom.drawer) return;
    dom.drawer.classList.remove('is-open');
    if (dom.drawerBackdrop) dom.drawerBackdrop.classList.remove('is-open');
    setTimeout(function () { if (dom.drawer) dom.drawer.hidden = true; }, 260);
  }

  function openEntryDrawer(entry, chain) {
    openDrawer(entry.name);
    if (dom.drawerMeta) {
      dom.drawerMeta.appendChild(makeTag('tag tag--mono', '链 ' + (chain.base || chain.key)));
      dom.drawerMeta.appendChild(makeTag('tag tag--mono', entryLabel(entry)));
      dom.drawerMeta.appendChild(makeTag('tag tag--mono', entry.from + ' → ' + entry.to));
      dom.drawerMeta.appendChild(makeBadge(chain.status));
      dom.drawerMeta.appendChild(makeTag('tag tag--mono', entry.area === 'archive' ? '归档区' : '活跃区'));
    }
    var pre = ce('pre', 'drawer__pre', '读取中…');
    if (dom.drawerBody) dom.drawerBody.appendChild(pre);
    var file = fileByName(entry.name);
    if (!file || !S.core || !S.core.api || !S.core.api.fetchFile) {
      pre.textContent = '未在快照中找到该文件的可读路径（state.files 无匹配条目）。';
      return;
    }
    S.core.api.fetchFile(file.root, file.rootRelPath).then(function (text) {
      pre.textContent = text;
    }).catch(function (error) {
      pre.textContent = '读取失败：' + (error && error.message ? error.message : String(error));
    });
  }

  /* ---------- 项目介绍：Markdown → 安全 DOM ----------
     仓库文本不直接进 DOM：先转成 HTML 字符串，交给 DOMParser 解析成惰性文档，
     再按白名单重建节点（标签 / 属性 / URL scheme 全部过滤），从不使用 innerHTML。 */

  var ALLOW_TAGS = {
    h1: 1, h2: 1, h3: 1, h4: 1, h5: 1, h6: 1, p: 1, div: 1, span: 1, br: 1, hr: 1,
    strong: 1, b: 1, em: 1, i: 1, del: 1, code: 1, pre: 1, blockquote: 1,
    ul: 1, ol: 1, li: 1, table: 1, thead: 1, tbody: 1, tr: 1, th: 1, td: 1,
    a: 1, img: 1, details: 1, summary: 1, sub: 1, sup: 1, kbd: 1, small: 1, center: 1
  };
  var ALLOW_ATTRS = { href: 1, src: 1, alt: 1, title: 1, align: 1, width: 1, height: 1, colspan: 1, rowspan: 1, id: 1, start: 1, open: 1 };

  function escText(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function mdInline(text) {
    var out = String(text);
    out = out.replace(/`([^`]+)`/g, function (m, c) { return '<code>' + escText(c) + '</code>'; });
    out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, function (m, alt, src, title) {
      return '<img src="' + src + '" alt="' + alt.replace(/"/g, '&quot;') + '"' + (title ? ' title="' + title.replace(/"/g, '&quot;') + '"' : '') + '>';
    });
    out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, function (m, t, href) { return '<a href="' + href + '">' + t + '</a>'; });
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    out = out.replace(/~~([^~]+)~~/g, '<del>$1</del>');
    out = out.replace(/<((?:https?:\/\/)[^>\s]+)>/g, '<a href="$1">$1</a>');
    return out;
  }

  function splitRow(line) {
    return String(line).replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map(function (c) { return c.trim(); });
  }

  function mdToHtml(src) {
    var lines = String(src).replace(/\r\n?/g, '\n').split('\n');
    var out = [];
    var i = 0;
    function blank(l) { return !l || !l.trim(); }
    while (i < lines.length) {
      var line = lines[i];
      if (/^```/.test(line)) {
        var lang = line.slice(3).trim().replace(/[^A-Za-z0-9_-]/g, '');
        var buf = [];
        i++;
        while (i < lines.length && !/^```/.test(lines[i])) { buf.push(lines[i]); i++; }
        i++;
        out.push('<pre><code' + (lang ? ' class="lang-' + lang + '"' : '') + '>' + escText(buf.join('\n')) + '</code></pre>');
        continue;
      }
      var h = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(line);
      if (h) {
        out.push('<h' + h[1].length + '>' + mdInline(h[2].replace(/\s+#+\s*$/, '')) + '</h' + h[1].length + '>');
        i++;
        continue;
      }
      if (/^\s{0,3}(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { out.push('<hr>'); i++; continue; }
      if (/^\s{0,3}>/.test(line)) {
        var q = [];
        while (i < lines.length && /^\s{0,3}>/.test(lines[i])) { q.push(lines[i].replace(/^\s{0,3}>\s?/, '')); i++; }
        out.push('<blockquote>' + mdToHtml(q.join('\n')) + '</blockquote>');
        continue;
      }
      if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1])) {
        var header = splitRow(line);
        i += 2;
        var rows = [];
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) { rows.push(splitRow(lines[i])); i++; }
        var thead = '<thead><tr>' + header.map(function (c) { return '<th>' + mdInline(c) + '</th>'; }).join('') + '</tr></thead>';
        var tbody = '<tbody>' + rows.map(function (r) {
          return '<tr>' + r.map(function (c) { return '<td>' + mdInline(c) + '</td>'; }).join('') + '</tr>';
        }).join('') + '</tbody>';
        out.push('<table>' + thead + tbody + '</table>');
        continue;
      }
      if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
        var ordered = /^\s*\d+\.\s+/.test(line);
        var items = [];
        while (i < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*([-*+]|\d+\.)\s+/, ''));
          i++;
          while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*([-*+]|\d+\.)\s+/.test(lines[i])) {
            items[items.length - 1] += ' ' + lines[i].trim();
            i++;
          }
        }
        var tag = ordered ? 'ol' : 'ul';
        out.push('<' + tag + '>' + items.map(function (t) { return '<li>' + mdInline(t) + '</li>'; }).join('') + '</' + tag + '>');
        continue;
      }
      if (/^\s*</.test(line)) {
        var raw = [];
        while (i < lines.length && !blank(lines[i])) { raw.push(lines[i]); i++; }
        out.push(raw.join('\n'));
        continue;
      }
      if (blank(line)) { i++; continue; }
      var p = [];
      while (i < lines.length && !blank(lines[i])
        && !/^\s{0,3}(#{1,6}\s|```|>|\|)/.test(lines[i])
        && !/^\s{0,3}(-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i])
        && !/^\s*([-*+]|\d+\.)\s+/.test(lines[i])
        && !/^\s*</.test(lines[i])) { p.push(lines[i]); i++; }
      out.push('<p>' + mdInline(p.join(' ')) + '</p>');
    }
    return out.join('\n');
  }

  function safeUrl(value, isImg) {
    var s = String(value || '').trim();
    if (/^(https?:|mailto:|#|\/|\.{1,2}\/)/i.test(s)) return s;
    if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) return s;
    if (isImg && /^data:image\//i.test(s)) return s;
    return null;
  }

  function sanitizeInto(target, node) {
    var kids = node.childNodes;
    for (var i = 0; i < kids.length; i++) {
      var c = kids[i];
      if (c.nodeType === 3) { target.appendChild(document.createTextNode(c.nodeValue)); continue; }
      if (c.nodeType !== 1) continue;
      var tag = c.tagName.toLowerCase();
      if (!ALLOW_TAGS[tag]) { sanitizeInto(target, c); continue; }
      var el = document.createElement(tag);
      for (var a = 0; a < c.attributes.length; a++) {
        var at = c.attributes[a];
        var name = at.name.toLowerCase();
        if (!ALLOW_ATTRS[name]) continue;
        var val = at.value;
        if (name === 'href' || name === 'src') {
          var u = safeUrl(val, tag === 'img');
          if (!u) continue;
          val = u;
        }
        if (name === 'id') val = 'rm-' + val;
        el.setAttribute(name, val);
      }
      var href = el.getAttribute('href');
      if (tag === 'a' && href) {
        if (href === '#') el.removeAttribute('href');
        else if (href.charAt(0) === '#') el.setAttribute('href', '#rm-' + href.slice(1));
        else if (/^https?:/i.test(href)) { el.setAttribute('target', '_blank'); el.setAttribute('rel', 'noopener noreferrer'); }
      }
      if (tag === 'img') {
        var srcAttr = el.getAttribute('src');
        if (srcAttr && !/^(https?:|data:|\/)/i.test(srcAttr)) {
          var rel = srcAttr.replace(/^\.\//, '');
          var m = /^assets\/([A-Za-z0-9._-]+)$/i.exec(rel);
          if (m) el.setAttribute('src', '/repo-assets/' + m[1]);
        }
        el.setAttribute('loading', 'lazy');
        el.setAttribute('referrerpolicy', 'no-referrer');
      }
      sanitizeInto(el, c);
      target.appendChild(el);
    }
  }

  function renderMarkdown(text) {
    var doc = new DOMParser().parseFromString('<body>' + mdToHtml(text) + '</body>', 'text/html');
    var frag = document.createDocumentFragment();
    sanitizeInto(frag, doc.body);
    return frag;
  }

  var readmeState = 'idle';
  function loadReadme() {
    if (!dom.readmeBody || readmeState === 'loading' || readmeState === 'done') return;
    readmeState = 'loading';
    var body = dom.readmeBody;
    clear(body);
    body.appendChild(makeEmpty('读取中…', '主仓根 README.md'));
    if (!S.core || !S.core.api || !S.core.api.fetchFile) {
      readmeState = 'error';
      clear(body);
      body.appendChild(makeEmpty('无法读取 README', '数据层未就绪'));
      return;
    }
    S.core.api.fetchFile('repo', 'README.md').then(function (text) {
      clear(body);
      if (!text || !text.trim()) {
        readmeState = 'error';
        body.appendChild(makeEmpty('根目录没有 README.md', '该板块只读取主仓根的 README.md'));
        return;
      }
      readmeState = 'done';
      body.appendChild(renderMarkdown(text));
      if (dom.readmeMeta) dom.readmeMeta.textContent = 'README.md · ' + text.split('\n').length + ' 行';
    }).catch(function (error) {
      readmeState = 'error';
      clear(body);
      body.appendChild(makeEmpty('读取 README 失败', error && error.message ? error.message : String(error)));
    });
  }

  function setView(name) {
    var views = document.querySelectorAll('.view');
    for (var i = 0; i < views.length; i++) views[i].hidden = views[i].getAttribute('data-view') !== name;
    var tabs = document.querySelectorAll('.viewtab');
    for (var j = 0; j < tabs.length; j++) {
      var active = tabs[j].getAttribute('data-view') === name;
      tabs[j].classList.toggle('is-active', active);
      tabs[j].setAttribute('aria-selected', active ? 'true' : 'false');
    }
    if (name === 'readme') loadReadme();
  }

  /* ---------- 汇总渲染 ---------- */

  function renderAll() {
    if (!S.snapshot) return;
    rebuildIndexes();
    renderTopbar();
    renderRedStrip();
    renderRoadmap();
    renderTopo();
    renderStage();
    renderTrees();
    renderStatusbar();
    flushFlows();
  }

  function renderSkeleton() {
    var targets = [dom.roadmapBody, dom.stageBody, dom.treesBody];
    for (var i = 0; i < targets.length; i++) {
      if (!targets[i]) continue;
      clear(targets[i]);
      for (var k = 0; k < 4; k++) {
        var sk = ce('div', 'skeleton');
        sk.style.height = (k === 0 ? 22 : 14) + 'px';
        sk.style.marginBottom = '8px';
        targets[i].appendChild(sk);
      }
    }
  }

  /* ---------- 交互 ---------- */

  function bindInteractions() {
    if (dom.viewbar) {
      dom.viewbar.addEventListener('click', function (ev) {
        var btn = ev.target && ev.target.closest ? ev.target.closest('.viewtab') : null;
        if (!btn || !dom.viewbar.contains(btn)) return;
        setView(btn.getAttribute('data-view'));
      });
    }
    if (dom.search) {
      dom.search.addEventListener('input', function () {
        S.search = String(dom.search.value || '').trim().toLowerCase();
        renderAll();
      });
    }
    if (dom.btnTheme) {
      dom.btnTheme.addEventListener('click', function () {
        var root = document.documentElement;
        root.setAttribute('data-theme', root.getAttribute('data-theme') === 'light' ? 'dark' : 'light');
      });
    }
    if (dom.btnPause) {
      dom.btnPause.addEventListener('click', function () { togglePause(); });
    }
    if (dom.btnShutdown) {
      dom.btnShutdown.addEventListener('click', function () {
        var now = Date.now();
        if (S.shutdownArmed && now - S.shutdownArmed < 3000) {
          S.shutdownArmed = 0;
          if (dom.btnShutdown) dom.btnShutdown.querySelector('span:last-child').textContent = '关闭驾驶舱';
          if (S.core && S.core.api && S.core.api.shutdown) {
            S.core.api.shutdown().then(function () { toast('已请求关闭驾驶舱服务', 'warn'); }).catch(function () { toast('关闭请求失败', 'error'); });
          }
          return;
        }
        S.shutdownArmed = now;
        dom.btnShutdown.querySelector('span:last-child').textContent = '确认关闭？（3 秒内再点）';
        dom.btnShutdown.title = '会丢失本次会话的内存态（上一帧、红项计时、动画队列）';
        setTimeout(function () {
          if (S.shutdownArmed && Date.now() - S.shutdownArmed >= 2900) {
            S.shutdownArmed = 0;
            dom.btnShutdown.querySelector('span:last-child').textContent = '关闭驾驶舱';
          }
        }, 3000);
      });
    }
    if (dom.redStripMore) {
      dom.redStripMore.addEventListener('click', function () {
        S.redExpanded = !S.redExpanded;
        renderRedStrip();
      });
    }
    if (dom.voidToggle && dom.voidPop) {
      dom.voidToggle.addEventListener('click', function () {
        var open = dom.voidPop.hidden;
        dom.voidPop.hidden = !open;
        dom.voidToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      });
    }
    if (dom.drawerClose) dom.drawerClose.addEventListener('click', closeDrawer);
    if (dom.drawerBackdrop) dom.drawerBackdrop.addEventListener('click', closeDrawer);
    if (dom.topoZoomIn) dom.topoZoomIn.addEventListener('click', function () { zoomBy(1.15); });
    if (dom.topoZoomOut) dom.topoZoomOut.addEventListener('click', function () { zoomBy(1 / 1.15); });
    if (dom.topoReset) dom.topoReset.addEventListener('click', function () { S.view = { scale: 1, tx: 0, ty: 0 }; applyTopoView(currentViewport()); });

    var wrap = dom.topoWrap;
    if (wrap) {
      wrap.addEventListener('wheel', function (ev) {
        ev.preventDefault();
        zoomBy(ev.deltaY < 0 ? 1.1 : 1 / 1.1);
      }, { passive: false });
      var dragging = null;
      wrap.addEventListener('pointerdown', function (ev) {
        if (ev.target && ev.target.closest && ev.target.closest('.topo__node')) return;
        dragging = { x: ev.clientX, y: ev.clientY, tx: S.view.tx, ty: S.view.ty };
        wrap.classList.add('is-panning');
      });
      window.addEventListener('pointermove', function (ev) {
        if (!dragging) return;
        S.view.tx = dragging.tx + (ev.clientX - dragging.x);
        S.view.ty = dragging.ty + (ev.clientY - dragging.y);
        applyTopoView(currentViewport());
      });
      window.addEventListener('pointerup', function () {
        dragging = null;
        wrap.classList.remove('is-panning');
      });
      wrap.addEventListener('click', function (ev) {
        if (ev.target && ev.target.closest && ev.target.closest('.topo__node')) return;
        if (S.focusKey) { S.focusKey = null; applyFocus(); }
      });
    }

    document.addEventListener('keydown', function (ev) {
      var tag = ev.target && ev.target.tagName ? ev.target.tagName.toLowerCase() : '';
      if (tag === 'input' || tag === 'textarea') {
        if (ev.key === 'Escape' && dom.search) { dom.search.value = ''; S.search = ''; renderAll(); dom.search.blur(); }
        return;
      }
      if (ev.key === '/') { ev.preventDefault(); if (dom.search) dom.search.focus(); return; }
      if (ev.key === 't' || ev.key === 'T') { if (dom.btnTheme) dom.btnTheme.click(); return; }
      if (ev.key === ' ') { ev.preventDefault(); togglePause(); return; }
      if (ev.key === 'Escape') {
        if (dom.voidPop && !dom.voidPop.hidden) { dom.voidPop.hidden = true; if (dom.voidToggle) dom.voidToggle.setAttribute('aria-expanded', 'false'); return; }
        if (dom.drawer && !dom.drawer.hidden) { closeDrawer(); return; }
        if (S.focusKey) { S.focusKey = null; applyFocus(); }
        return;
      }
      if (ev.key === '1') scrollToPanel(dom.panelRoadmap);
      if (ev.key === '2') scrollToPanel(dom.panelTopo);
      if (ev.key === '3') scrollToPanel(dom.panelTrees);
    });
  }

  function scrollToPanel(panel) {
    if (panel && panel.scrollIntoView) panel.scrollIntoView({ block: 'nearest', behavior: S.reduced ? 'auto' : 'smooth' });
  }

  function currentViewport() {
    return dom.topoSvg ? dom.topoSvg.querySelector('.topo__viewport') : null;
  }

  function zoomBy(factor) {
    S.view.scale = clamp(S.view.scale * factor, 0.5, 3);
    applyTopoView(currentViewport());
  }

  function togglePause() {
    S.paused = !S.paused;
    if (S.core && S.core.pause) S.core.pause(S.paused);
    if (dom.btnPause) dom.btnPause.setAttribute('aria-pressed', S.paused ? 'true' : 'false');
    if (dom.btnPauseText) dom.btnPauseText.textContent = S.paused ? '继续' : '暂停';
    if (S.paused) cancelAllParticles();
  }

  /* ---------- 计时器（真实连续量） ---------- */

  function tick() {
    S.ticks += 1;
    var s = snap();
    if (!s) return;
    var now = Date.now();
    if (dom.pollText) {
      var next = toMs(s.nextPollAt);
      dom.pollText.textContent = Number.isNaN(next) ? '—' : (Math.max(0, Math.round((next - now) / 1000)) + 's');
    }
    if (dom.pollRingBar) {
      var nextAt = toMs(s.nextPollAt);
      var startedAt = toMs(s.frameStartedAt);
      var ratio = Number.isNaN(nextAt) || Number.isNaN(startedAt) || nextAt <= startedAt
        ? 0
        : clamp((now - startedAt) / (nextAt - startedAt), 0, 1);
      dom.pollRingBar.setAttribute('stroke-dashoffset', String(round1(44 * (1 - ratio))));
    }
    var live = document.querySelectorAll('[data-live="lock"]');
    for (var i = 0; i < live.length; i++) {
      var since = toMs(live[i].getAttribute('data-since'));
      live[i].textContent = Number.isNaN(since) ? '· —' : ('· ' + fmtAge(now - since));
    }
  }

  /* ---------- 启动 ---------- */

  function bindDom() {
    for (var i = 0; i < IDS.length; i++) dom[IDS[i]] = $(IDS[i]);
  }

  function subscribeCore() {
    var core = COCKPIT.core;
    if (!core) return false;
    S.core = core;
    core.on('frame', function (msg) {
      if (!msg || !msg.snapshot) return;
      S.snapshot = msg.snapshot;
      S.lastSuccessAt = msg.snapshot.capturedAt || S.lastSuccessAt;
      var corePhase = core.state && core.state.phase ? core.state.phase : null;
      if (corePhase === 'fixture') setPhase('fixture');
      else if (S.phase !== 'fixture') setPhase('live');
      renderAll();
    });
    core.on('events', function (msg) {
      if (!msg) return;
      considerBatch(msg.frameId, msg.capturedAt, msg.since, msg.events, msg.isFirstFrame);
      renderStage();
      flushFlows();
    });
    core.on('status', function (msg) {
      if (!msg) return;
      if (msg.phase === 'live' && S.phase !== 'fixture') setPhase('live');
      else if (msg.phase === 'offline' || msg.phase === 'auth' || msg.phase === 'fixture' || msg.phase === 'booting') setPhase(msg.phase, msg.detail);
      if (msg.phase === 'offline' && msg.detail) toast(msg.detail, 'warn');
    });
    core.on('error', function (err) {
      toast('采集错误：' + (err && err.message ? err.message : String(err)), 'error');
    });
    var st = core.state;
    if (st && st.phase && st.phase !== 'booting') setPhase(st.phase, st.detail);
    return true;
  }

  function init() {
    bindDom();
    setPhase('booting');
    renderSkeleton();
    bindInteractions();

    var mq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
    if (mq) {
      S.reduced = mq.matches;
      var onChange = function (e) { S.reduced = e.matches; if (S.reduced) cancelAllParticles(); };
      if (mq.addEventListener) mq.addEventListener('change', onChange);
      else if (mq.addListener) mq.addListener(onChange);
    }

    if (!subscribeCore()) {
      setPhase('auth', '数据层未加载（cockpit.core.js 缺失或执行失败）');
      return;
    }
    if (S.core.start) S.core.start();
    setInterval(tick, 1000);
    tick();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
