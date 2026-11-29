'use strict';

(() => {
  const $ = (sel, root = document) => root.querySelector(sel);
  const NS = 'http://www.w3.org/2000/svg';
  const MIN = 60e3;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;

  // ------------------------------------------------------------------ DOM helpers
  function el(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) setAttr(n, k, v);
    for (const k of kids.flat(Infinity)) {
      if (k !== null && k !== undefined && k !== false) n.append(k instanceof Node ? k : document.createTextNode(String(k)));
    }
    return n;
  }
  function svgEl(tag, attrs, ...kids) {
    const n = document.createElementNS(NS, tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) setAttr(n, k, v);
    for (const k of kids.flat(Infinity)) {
      if (k !== null && k !== undefined && k !== false) n.append(k instanceof Node ? k : document.createTextNode(String(k)));
    }
    return n;
  }
  function setAttr(n, k, v) {
    if (v === undefined || v === null || v === false) return;
    if (k === 'class') n.setAttribute('class', v);
    else if (k === 'text') n.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : String(v));
  }

  // ------------------------------------------------------------------ formatting
  const timeFmt = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' });
  const dayFmt = new Intl.DateTimeFormat('en-US', { weekday: 'short' });
  const dateFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });
  const fmtNum = (n) => (typeof n === 'number' && Number.isFinite(n) ? n.toLocaleString('en-US') : '–');
  const fmtCost = (usd) => (!Number.isFinite(usd) || usd <= 0 ? '' : usd < 0.01 ? '<1¢' : `$${usd.toFixed(2)}`);
  const plural = (n, one, many = `${one}s`) => `${fmtNum(n)} ${n === 1 ? one : many}`;

  function short(t, n) {
    const x = String(t ?? '').replace(/\s+/g, ' ').trim();
    if (x.length <= n) return x;
    let cut = x.slice(0, n - 1);
    const sp = cut.lastIndexOf(' ');
    if (sp > n * 0.6) cut = cut.slice(0, sp);
    return `${cut.replace(/[\s,;:(\-–—/]+$/, '')}…`;
  }
  function startOfDay(t) { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); }
  function fmtWhen(iso, now = Date.now()) {
    const t = typeof iso === 'number' ? iso : Date.parse(iso);
    if (!Number.isFinite(t)) return '';
    const days = Math.round((startOfDay(t) - startOfDay(now)) / DAY);
    const clock = timeFmt.format(new Date(t));
    if (days === 0) return clock;
    if (days === -1) return `Yesterday ${clock}`;
    if (days === 1) return `Tomorrow ${clock}`;
    if (Math.abs(days) < 6) return `${dayFmt.format(new Date(t))} ${clock}`;
    return `${dateFmt.format(new Date(t))}, ${clock}`;
  }
  function fmtAgo(iso, now = Date.now()) {
    const t = typeof iso === 'number' ? iso : Date.parse(iso);
    if (!Number.isFinite(t)) return '';
    const ms = Math.max(0, now - t);
    if (ms < 45e3) return 'just now';
    const mins = Math.round(ms / MIN);
    if (mins < 60) return `${mins}m ago`;
    const h = Math.floor(mins / 60);
    if (h < 24) return `${h}h ago`;
    return `${Math.round(h / 24)}d ago`;
  }
  function fmtIn(iso, now = Date.now()) {
    const t = typeof iso === 'number' ? iso : Date.parse(iso);
    if (!Number.isFinite(t)) return '';
    const ms = t - now;
    if (ms <= 30e3) return 'soon';
    const mins = Math.round(ms / MIN);
    if (mins < 60) return `in ${mins}m`;
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    if (h < 48) return `in ${h}h${m ? ` ${m}m` : ''}`;
    return `in ${Math.round(h / 24)}d`;
  }
  function fmtDur(ms) {
    if (!Number.isFinite(ms)) return '';
    if (ms < 1000) return `${Math.round(ms)}ms`;
    if (ms < 60e3) return `${(ms / 1000).toFixed(ms < 10e3 ? 1 : 0)}s`;
    const m = Math.floor(ms / 60e3);
    const sec = Math.round((ms % 60e3) / 1000);
    return `${m}m${sec ? ` ${sec}s` : ''}`;
  }

  const TOOL_WORDS = {
    send_message: 'Send a message', edit_message: 'Edit a message', react_message: 'React to a message', sleep: 'Go to sleep',
    'memory.search': 'Search memory', 'gaps.create': 'Propose a goal', 'gaps.approve': 'Approve a goal', 'gaps.update': 'Update a goal',
    'gaps.close': 'Close a goal', 'gaps.note': 'Add note to goal', 'watch.set': 'Schedule next check',
    'self.upgrade': 'Upgrade himself', 'self.restart': 'Restart himself', 'self.inspect_tool': 'Inspect a tool',
    'shell.run': 'Run a command', 'files.write': 'Write a file', 'files.read': 'Read a file',
    'gmail.recent': 'Check email', 'gmail.reply': 'Reply to email', 'gmail.tidy': 'Tidy inbox',
    'beeper.recent': 'Check chats', 'beeper.read_chat': 'Read a chat', 'beeper.send': 'Send a chat message',
    'calendar.today': 'Check calendar', 'calendar.write': 'Update calendar', 'browser.agent': 'Use browser',
    't3.thread': 'Run coding thread', 't3.inspect': 'Check coding threads',
  };
  function toolWords(id) {
    if (!id) return 'Action';
    if (Object.hasOwn(TOOL_WORDS, id)) return TOOL_WORDS[id];
    return String(id).replace(/[._]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
  }
  function triggerWords(tr) {
    if (!tr) return 'Wake';
    const k = tr.kind;
    switch (tr.source) {
      case 'message': return k === 'owner_direct' ? 'Message from you' : (tr.actor ? `Message from ${tr.actor}` : 'Message');
      case 'email': return 'Email';
      case 'screen': return 'App switch';
      case 'calendar': return 'Calendar';
      case 'browser': return 'Browser';
      case 'file': return 'Download';
      case 'system': return k === 'startup' ? 'Restart' : k === 'sense_broken' ? 'Sense broke' : 'System';
      case 'watch': return k === 't3_thread_finished' ? 'Thread finished' : 'Scheduled check';
      default: return tr.source ? tr.source[0].toUpperCase() + tr.source.slice(1) : 'Event';
    }
  }
  function cleanText(text) {
    const titles = state.snap?.gapTitles ?? {};
    return String(text ?? '')
      .replace(/^Root look for gaps:\s*/i, '')
      .replace(/\/(?:Users|home)\/[^/\s]+\/\.rufus-v2\//g, '')
      .replace(/\/(?:Users|home)\/[^/\s]+\//g, '~/')
      .replace(/\bmcp\.[a-z0-9._-]+\b/gi, 'browser messages')
      .replace(/\b([a-z][a-z0-9]*(?:\.[a-z0-9_]+)+)\b/g, (m) => (Object.hasOwn(TOOL_WORDS, m) ? TOOL_WORDS[m].toLowerCase() : m))
      .replace(/\bgap_(?:root|[a-z0-9]{6,12})\b/g, (m) => (titles[m] ? `“${short(titles[m], 36)}”` : 'a goal'))
      .replace(/\b(?:watch|job)_[0-9a-f]{6,16}\b(?:\s*\/\s*)?/gi, '')
      .replace(/\bwake_[0-9a-f]{6,16}\b/gi, 'a wake')
      .replace(/\s+/g, ' ')
      .trim();
  }
  function summarizeApproval(a) {
    const inp = a.input || {};
    if (inp.commitMessage) return short(cleanText(inp.commitMessage), 90);
    if (inp.command) return `Run: ${short(cleanText(inp.command), 84)}`;
    if (inp.path) {
      const p = String(inp.path).replace(/^\/(?:Users|home)\/[^/\s]+\/\.rufus-v2\//, '').replace(/^~\/\.rufus-v2\//, '');
      const m = /^tools\/([^/]+)\/(.+)$/.exec(p);
      if (m) return `Update ${toolWords(m[1]).toLowerCase()} (${m[2]})`;
      return `Update file: ${short(cleanText(p), 78)}`;
    }
    if (inp.text) return short(cleanText(inp.text), 90);
    return 'Waiting for your confirmation';
  }

  // ------------------------------------------------------------------ State
  const state = {
    snap: null,
    timeline: null,
    nav: 'overview', // overview | needs | wakes | goals | system
    hours: 24,
    tlFilter: 'all',
    selectedWakeId: null,
    selectedStage: null,
    wakeCache: new Map(),
    needsFilter: 'all',
    selectedNeedId: null,
    wakeFilter: 'sent',
    selectedWakeListId: null,
    gapFilter: 'open',
    selectedGapId: null,
    sysTab: 'senses',
    search: '',
    busyIds: new Set(),
  };

  // ------------------------------------------------------------------ API
  async function loadSnapshot() {
    const res = await fetch('/api/snapshot', { cache: 'no-store' });
    if (!res.ok) throw new Error(`snapshot ${res.status}`);
    state.snap = await res.json();
    renderAll();
  }
  async function loadTimeline(hours = state.hours) {
    state.hours = hours;
    const res = await fetch(`/api/timeline?hours=${hours}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`timeline ${res.status}`);
    state.timeline = await res.json();
    renderTimeline();
  }
  async function fetchWake(wakeId) {
    if (!wakeId) return null;
    if (state.wakeCache.has(wakeId)) return state.wakeCache.get(wakeId);
    const res = await fetch(`/api/wake/${encodeURIComponent(wakeId)}`, { cache: 'no-store' });
    if (!res.ok) return null;
    const data = await res.json();
    state.wakeCache.set(wakeId, data);
    return data;
  }
  async function postAction(url, busyKey) {
    if (state.busyIds.has(busyKey)) return;
    state.busyIds.add(busyKey);
    renderNeedsView();
    try {
      const res = await fetch(url, { method: 'POST' });
      if (res.ok) {
        if (state.selectedNeedId === busyKey) state.selectedNeedId = null;
        await loadSnapshot();
      }
    } finally {
      state.busyIds.delete(busyKey);
      renderNeedsView();
    }
  }

  // ------------------------------------------------------------------ Navigation
  function setNav(nav) {
    state.nav = nav;
    for (const btn of document.querySelectorAll('#mainNav .nav-item')) {
      btn.setAttribute('aria-current', btn.dataset.nav === nav ? 'page' : 'false');
    }
    for (const sec of document.querySelectorAll('.main-stage .view')) {
      sec.hidden = sec.id !== `view-${nav}`;
    }
    if (nav === 'overview') { renderOverviewHeader(); renderDiagram(); renderTimeline(); renderOverviewReader(); }
    else if (nav === 'needs') renderNeedsView();
    else if (nav === 'wakes') renderWakesView();
    else if (nav === 'goals') renderGoalsView();
    else if (nav === 'system') renderSystemView();
  }

  // ------------------------------------------------------------------ Sidebar
  function renderSidebar() {
    const snap = state.snap;
    if (!snap) return;
    const now = Date.parse(snap.now) || Date.now();
    const awake = snap.live?.status === 'awake';
    const brokenHealth = (snap.anatomy?.senseHealth || []).filter((h) => h.status === 'broken');
    const pendingTotal = (snap.approvals?.length || 0) + (snap.gaps || []).filter((g) => g.status === 'proposed').length;
    const openGoals = (snap.gaps || []).filter((g) => g.status === 'open' && g.id !== 'gap_root').length;
    const desk = snap.anatomy?.desk || {};

    $('#statusText').textContent = !snap.daemon?.up
      ? 'Daemon offline'
      : awake
        ? `Awake · turn ${snap.live.turn || 1}`
        : (snap.anatomy?.sleep?.next?.at ? `Asleep · ${fmtWhen(snap.anatomy.sleep.next.at, now)}` : 'Asleep');

    const nc = $('#navNeedsCount');
    nc.textContent = String(pendingTotal);
    nc.hidden = pendingTotal === 0;

    $('#navWakesCount').textContent = String(snap.wakes?.length || 0);
    $('#navWakesSub').textContent = desk.cost24h > 0 ? `${fmtNum(desk.acted24h || 0)} acted · $${desk.cost24h.toFixed(0)} (24h)` : 'Intent, sent & spend';
    $('#navGoalsCount').textContent = String(openGoals);

    const sysDot = $('#navSystemDot');
    sysDot.className = `nav-dot ${brokenHealth.length ? 'coral' : 'mint'}`;
    $('#navSystemSub').textContent = brokenHealth.length ? `${brokenHealth.map((h) => h.id).join(', ')} down` : 'All senses healthy';

    $('#daemonDot').className = `dot${snap.daemon?.up ? '' : ' issue'}`;
    $('#footText').textContent = `${snap.daemon?.up ? 'Connected' : 'Offline'} · ${fmtNum(snap.anatomy?.memory?.events || 0)} memories`;
  }

  // ------------------------------------------------------------------ VIEW 1: OVERVIEW
  function renderOverviewHeader() {
    const snap = state.snap;
    if (!snap) return;
    const now = Date.parse(snap.now) || Date.now();
    const awake = snap.live?.status === 'awake';
    const brokenHealth = (snap.anatomy?.senseHealth || []).filter((h) => h.status === 'broken');
    const brokenLabel = brokenHealth.map((h) => h.id.replace(/^\w/, (c) => c.toUpperCase())).join(', ');

    if (awake) {
      $('#statement').textContent = `Awake — handling ${triggerWords(snap.live.trigger).toLowerCase()}`;
      $('#subtitle').textContent = cleanText(snap.live.thought || 'Working through current turn…');
    } else {
      const next = snap.anatomy?.sleep?.next;
      const prefix = brokenHealth.length ? `${brokenLabel} sense down · ` : '';
      $('#statement').textContent = next?.at ? `${prefix}Asleep until ${fmtWhen(next.at, now)}` : `${prefix}Asleep`;
      $('#subtitle').textContent = next?.label ? `Next: ${cleanText(next.label)}` : 'Watching your channels quietly.';
    }
  }

  function activePathForWake(w) {
    if (!w) return null;
    const moves = w.moves || (w.trace || []).map((t) => ({ toolId: t.toolId, status: t.receipt?.status, gapId: t.gapId }));
    const usedTools = moves.filter((m) => m.toolId && m.toolId !== 'sleep');
    const hitTrust = moves.some((m) => m.status === 'pending_approval');
    const touchedMemory = moves.some((m) => m.toolId === 'memory.search');
    const touchedGoals = moves.some((m) => m.gapId && m.gapId !== 'gap_root') || moves.some((m) => String(m.toolId || '').startsWith('gaps.'));
    const tone = (w.ending === 'crashed' || w.ending === 'unreadable') ? 'lit-coral' : (w.sent > 0 ? 'lit-mint' : 'lit');
    const nodes = new Set(['senses', 'bouncer', 'decide', 'sleep']);
    const edges = new Set(['senses-bouncer', 'bouncer-decide']);
    if (usedTools.length) { nodes.add('tools'); edges.add('decide-tools'); edges.add('tools-sleep'); }
    if (hitTrust) { nodes.add('trust'); edges.add('decide-trust'); edges.add('trust-sleep'); }
    if (touchedMemory) { nodes.add('memory'); edges.add('memory-decide'); }
    if (touchedGoals) { nodes.add('goals'); edges.add('goals-decide'); }
    return { nodes, edges, tone, sense: w.trigger?.sense || w.trigger?.source || 'message', usedTools };
  }

  function renderDiagram() {
    const svg = $('#plateSvg');
    const snap = state.snap;
    if (!svg || !snap) return;
    svg.innerHTML = '';

    const now = Date.parse(snap.now) || Date.now();
    const awake = snap.live?.status === 'awake';
    const selWake = state.selectedWakeId
      ? (state.wakeCache.get(state.selectedWakeId) || (snap.wakes || []).find((w) => w.wakeId === state.selectedWakeId))
      : null;
    const path = selWake ? activePathForWake(selWake) : null;

    const defs = svgEl('defs');
    const mkArrow = (id, color) => svgEl('marker', {
      id, viewBox: '0 0 10 10', refX: '8', refY: '5', markerWidth: '6', markerHeight: '6', orient: 'auto-start-reverse',
    }, svgEl('path', { d: 'M 1.5 1.5 L 8.5 5 L 1.5 8.5', fill: 'none', stroke: color, 'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
    defs.append(mkArrow('arr-idle', 'var(--edge)'), mkArrow('arr-lit', 'var(--tangerine)'), mkArrow('arr-mint', 'var(--mint)'), mkArrow('arr-coral', 'var(--coral)'));
    svg.append(defs);

    const edges = [
      { id: 'senses-bouncer', d: 'M 228 84 L 266 84' },
      { id: 'bouncer-decide', d: 'M 426 84 L 464 84' },
      { id: 'decide-tools', d: 'M 674 68 C 696 68, 696 58, 712 58' },
      { id: 'decide-trust', d: 'M 674 102 C 696 102, 696 154, 712 154' },
      { id: 'tools-sleep', d: 'M 880 58 C 902 58, 902 92, 916 92' },
      { id: 'trust-sleep', d: 'M 880 154 C 902 154, 902 118, 916 118' },
      { id: 'senses-memory', d: 'M 228 220 L 266 220' },
      { id: 'memory-decide', d: 'M 368 180 C 368 156, 520 162, 520 148' },
      { id: 'goals-decide', d: 'M 588 180 L 588 148' },
    ];
    const edgeGroup = svgEl('g');
    for (const e of edges) {
      let cls = 'svg-edge';
      let marker = 'url(#arr-idle)';
      if (path) {
        if (path.edges.has(e.id)) {
          cls += ` ${path.tone}`;
          marker = path.tone === 'lit-mint' ? 'url(#arr-mint)' : path.tone === 'lit-coral' ? 'url(#arr-coral)' : 'url(#arr-lit)';
        } else cls += ' dim';
      } else if (awake && (e.id === 'senses-bouncer' || e.id === 'bouncer-decide' || e.id === 'decide-tools')) {
        cls += ' lit'; marker = 'url(#arr-lit)';
      }
      edgeGroup.append(svgEl('path', { class: cls, d: e.d, 'marker-end': marker }));
    }
    svg.append(edgeGroup);

    const nodeCls = (id) => {
      let cls = id === 'decide' ? 'svg-node hero-node' : 'svg-node';
      if (state.selectedStage === id) cls += ' selected';
      if (path) cls += path.nodes.has(id) ? ` ${path.tone}` : ' dim';
      else if (awake && id === 'decide') cls += ' lit';
      return cls;
    };
    const drawNode = ({ id, x, y, w, h, title, sub, meta, dotColor, extra }) => {
      const g = svgEl('g', {
        class: nodeCls(id), tabindex: '0', role: 'button', 'aria-label': `${title}: ${sub}`,
        onclick: () => { state.selectedStage = id; state.selectedWakeId = null; renderDiagram(); renderTimeline(); renderOverviewReader(); },
      });
      g.append(svgEl('rect', { class: 'n-box', x, y, width: w, height: h, rx: 14, ry: 14 }));
      if (dotColor) g.append(svgEl('circle', { cx: x + 18, cy: y + 23, r: 4.5, fill: dotColor }));
      g.append(svgEl('text', { class: 'n-title', x: x + (dotColor ? 30 : 16), y: y + 27, text: title }));
      if (sub) g.append(svgEl('text', { class: 'n-sub', x: x + 16, y: y + 50, text: short(sub, Math.floor((w - 28) / 6.3)) }));
      if (meta) g.append(svgEl('text', { class: 'n-meta', x: x + 16, y: y + 70, text: short(meta, Math.floor((w - 28) / 5.8)) }));
      if (extra) extra(g);
      svg.append(g);
    };

    const allSenses = (snap.anatomy?.senses || []).filter((s) => s.id !== 'self');
    const brokenMap = new Map();
    for (const h of snap.anatomy?.senseHealth || []) if (h.status === 'broken') brokenMap.set(h.sense, h.id.replace(/^\w/, (c) => c.toUpperCase()));
    const senses = [...allSenses].sort((a, b) => (b.health === 'broken' ? 1 : 0) - (a.health === 'broken' ? 1 : 0) || (b.count24h || 0) - (a.count24h || 0)).slice(0, 6);
    const brokenCount = allSenses.filter((s) => s.health === 'broken').length;

    drawNode({
      id: 'senses', x: 18, y: 16, w: 210, h: 250, title: 'Senses',
      sub: brokenCount ? `${plural(brokenCount, 'channel')} down` : `${allSenses.length} channels listening`,
      dotColor: brokenCount ? 'var(--coral)' : 'var(--sky)',
      extra: (g) => {
        senses.forEach((s, i) => {
          const ry = 88 + i * 28;
          const isMatch = path && path.sense === s.id;
          const fillDot = s.health === 'broken' ? 'var(--coral)' : isMatch ? 'var(--tangerine)' : (s.count24h > 0 ? 'var(--mint)' : 'var(--text-3)');
          const label = (s.id === 'other' && brokenMap.get('other')) ? brokenMap.get('other') : (s.label || s.id);
          if (isMatch) g.append(svgEl('rect', { x: 28, y: ry - 14, width: 190, height: 22, rx: 6, fill: 'var(--tangerine-soft)' }));
          g.append(svgEl('circle', { cx: 38, cy: ry - 3, r: 3.5, fill: fillDot }));
          g.append(svgEl('text', { x: 50, y: ry + 1, fill: s.health === 'broken' ? 'var(--coral)' : isMatch ? 'var(--text)' : 'var(--text-2)', 'font-size': '11.5', 'font-weight': (isMatch || s.health === 'broken') ? '600' : '400', text: label }));
          g.append(svgEl('text', { x: 212, y: ry + 1, 'text-anchor': 'end', fill: s.health === 'broken' ? 'var(--coral)' : 'var(--text-3)', 'font-size': '11', text: s.health === 'broken' ? 'down' : fmtNum(s.count24h || 0) }));
        });
      },
    });

    const b = snap.anatomy?.bouncer || {};
    const totDec = (b.wake24h || 0) + (b.sleep24h || 0);
    const cutPct = totDec ? Math.round(((b.sleep24h || 0) / totDec) * 100) : 0;
    drawNode({
      id: 'bouncer', x: 270, y: 36, w: 156, h: 96, title: 'Bouncer',
      sub: selWake ? 'Woke Rufus' : `${fmtNum(b.wake24h || 0)} wakes · ${cutPct}% cut`,
      meta: selWake ? triggerWords(selWake.trigger) : `${fmtNum(b.sleep24h || 0)} filtered out`,
      dotColor: 'var(--sky)',
    });

    const desk = snap.anatomy?.desk || {};
    drawNode({
      id: 'decide', x: 468, y: 26, w: 206, h: 118, title: 'Decide',
      sub: selWake ? `${plural(selWake.turns || 0, 'turn')}${selWake.costUsd ? ` · ${fmtCost(selWake.costUsd)}` : ''}` : `${fmtNum(desk.acted24h || 0)} of ${fmtNum(desk.wakes24h || 0)} acted`,
      meta: selWake ? (selWake.firstSent ? `Sent: ${selWake.firstSent}` : cleanText(selWake.sleepReason || 'Checked')) : (desk.cost24h > 0 ? `$${desk.cost24h.toFixed(2)} in last 24h` : 'Quiet'),
      dotColor: awake ? 'var(--tangerine)' : 'var(--periwinkle)',
      extra: (g) => {
        const pill = selWake ? (selWake.sent ? 'Replied to you' : selWake.acted ? 'Took action' : selWake.ending === 'crashed' ? 'Crashed' : 'Checked & slept') : (awake ? 'Active right now' : 'Standing by');
        g.append(svgEl('rect', { class: 'n-pill-bg', x: 484, y: 108, width: 174, height: 22, rx: 11 }));
        g.append(svgEl('text', { class: 'n-pill-text', x: 571, y: 123, 'text-anchor': 'middle', text: pill }));
      },
    });

    const tools = snap.anatomy?.tools || {};
    const brokenTools = tools.broken?.length || 0;
    const wakeTools = path?.usedTools?.map((m) => toolWords(m.toolId)) || [];
    drawNode({
      id: 'tools', x: 716, y: 16, w: 164, h: 86, title: 'Tools & Reply',
      sub: selWake ? (wakeTools.length ? wakeTools.slice(0, 2).join(', ') : 'No tools used') : `${fmtNum(tools.total || 0)} tools ready`,
      meta: selWake ? (wakeTools.length > 2 ? `+${wakeTools.length - 2} more` : '') : (brokenTools ? `${plural(brokenTools, 'tool')} failing` : 'All healthy'),
      dotColor: brokenTools && !selWake ? 'var(--coral)' : 'var(--mint)',
    });

    const pendingCount = snap.approvals?.length || 0;
    drawNode({
      id: 'trust', x: 716, y: 112, w: 164, h: 86, title: 'Trust Gate',
      sub: pendingCount ? `${pendingCount} waiting for you` : 'Nothing held',
      meta: `${snap.anatomy?.trust?.draft || 0} ask · ${snap.anatomy?.trust?.act_quietly || 0} auto`,
      dotColor: pendingCount ? 'var(--tangerine)' : 'var(--mint)',
    });

    const sl = snap.anatomy?.sleep || {};
    drawNode({
      id: 'sleep', x: 920, y: 58, w: 142, h: 96, title: 'Sleep',
      sub: sl.next?.at ? fmtWhen(sl.next.at, now) : 'No wake set',
      meta: `${fmtNum(sl.timers || 0)} scheduled`,
      dotColor: 'var(--mint)',
    });

    const mem = snap.anatomy?.memory || {};
    drawNode({
      id: 'memory', x: 270, y: 180, w: 196, h: 86, title: 'Memory',
      sub: `${fmtNum(mem.events || 0)} events saved`,
      meta: mem.self24h ? `${mem.self24h} own actions (24h)` : 'Indexed & searchable',
      dotColor: 'var(--periwinkle)',
    });

    const openG = (snap.gaps || []).filter((g) => g.status === 'open' && g.id !== 'gap_root').length;
    const propG = (snap.gaps || []).filter((g) => g.status === 'proposed').length;
    drawNode({
      id: 'goals', x: 490, y: 180, w: 196, h: 86, title: 'Goals',
      sub: `${openG} open · ${propG} proposed`,
      meta: 'Guides every wake',
      dotColor: propG ? 'var(--tangerine)' : 'var(--mint)',
    });
  }

  function filteredTimelineWakes() {
    const raw = state.timeline?.wakes || [];
    if (state.tlFilter === 'acted') return raw.filter((w) => w.acted);
    if (state.tlFilter === 'sent') return raw.filter((w) => (w.sent || 0) > 0);
    if (state.tlFilter === 'issues') return raw.filter((w) => w.ending === 'crashed' || w.ending === 'unreadable' || w.ending === 'cap');
    return raw;
  }

  function renderTimeline() {
    const track = $('#timelineTrack');
    const axis = $('#timelineAxis');
    if (!track || !axis) return;
    track.innerHTML = '';
    axis.innerHTML = '';

    const tl = state.timeline;
    const now = Date.parse(tl?.to || state.snap?.now) || Date.now();
    const from = Date.parse(tl?.from) || (now - state.hours * HOUR);
    const span = Math.max(1, now - from);
    const wakes = filteredTimelineWakes();
    $('#timelineLabel').textContent = `Last ${state.hours === 72 ? '3 days' : `${state.hours} hours`} · ${plural(wakes.length, 'wake')}`;

    for (let i = 0; i <= 5; i++) {
      const pct = (i / 5) * 100;
      if (i > 0 && i < 5) track.append(el('div', { class: 'tl-grid-line', style: `left:${pct}%` }));
      axis.append(el('span', { text: i === 5 ? 'Now' : fmtWhen(from + (span * i) / 5, now) }));
    }

    if (!wakes.length) {
      track.append(el('div', { class: 'tl-empty', text: 'No wakes match this filter.' }));
      return;
    }

    const items = wakes
      .map((w) => ({ w, ts: Date.parse(w.end || w.start || w.at || w.startedAt) }))
      .filter((x) => Number.isFinite(x.ts))
      .map((x) => ({ ...x, pct: Math.max(1.2, Math.min(98.8, ((x.ts - from) / span) * 100)) }))
      .sort((a, b) => a.pct - b.pct);

    const trackW = track.clientWidth || 960;
    const minGapPct = Math.max(0.85, (9 / trackW) * 100);
    for (let pass = 0; pass < 4; pass++) {
      for (let i = 1; i < items.length; i++) {
        if (items[i].pct - items[i - 1].pct < minGapPct) {
          const mid = (items[i].pct + items[i - 1].pct) / 2;
          items[i - 1].pct = Math.max(1.0, mid - minGapPct / 2);
          items[i].pct = Math.min(99.0, items[i - 1].pct + minGapPct);
        }
      }
      for (let i = items.length - 2; i >= 0; i--) {
        if (items[i + 1].pct - items[i].pct < minGapPct) items[i].pct = Math.max(1.0, items[i + 1].pct - minGapPct);
      }
    }

    for (const { w, ts, pct } of items) {
      const isIssue = w.ending === 'crashed' || w.ending === 'unreadable' || w.ending === 'cap';
      const cls = isIssue ? 'issue' : (w.sent > 0 ? 'sent' : w.acted ? 'acted' : '');
      const h = Math.max(18, Math.min(44, 16 + Math.min(w.turns || 1, 9) * 3));
      const trigLabel = triggerWords(w.trigger || { source: w.sense, kind: w.triggerKind, text: w.text });
      track.append(el('button', {
        type: 'button',
        class: `tl-bar ${cls}${state.selectedWakeId === w.wakeId ? ' selected' : ''}`,
        style: `left:${pct.toFixed(2)}%; height:${h}px;`,
        'aria-label': `${trigLabel} at ${fmtWhen(ts, now)}`,
        onclick: () => selectTimelineWake(w.wakeId),
        onmouseenter: (e) => showTip(e, `${fmtWhen(ts, now)} · ${trigLabel}\n${plural(w.turns || 0, 'turn')}${w.costUsd ? ` · ${fmtCost(w.costUsd)}` : ''}${w.sent ? ` · ${plural(w.sent, 'msg')}` : ''}`),
        onmouseleave: hideTip,
      }));
    }
  }

  async function selectTimelineWake(wakeId) {
    state.selectedWakeId = wakeId;
    state.selectedStage = null;
    renderDiagram();
    renderTimeline();
    await fetchWake(wakeId);
    renderDiagram();
    renderOverviewReader();
  }

  async function renderOverviewReader() {
    const box = $('#overviewReader');
    const snap = state.snap;
    if (!box || !snap) return;
    box.innerHTML = '';

    if (state.selectedStage) {
      box.append(...buildStageNodes(state.selectedStage));
      return;
    }

    const wakeId = state.selectedWakeId || snap.wakes?.find((w) => w.sent > 0)?.wakeId || snap.wakes?.[0]?.wakeId;
    if (!wakeId) {
      box.append(el('div', { class: 'empty-state', text: 'Click any bar on the timeline or stage on the diagram to inspect it here.' }));
      return;
    }
    const w = await fetchWake(wakeId);
    if (!w) return;
    box.append(...buildWakeReaderNodes(w, !state.selectedWakeId ? 'Latest sent wake' : null));
  }

  // ------------------------------------------------------------------ SHARED READER BUILDERS
  function buildWakeReaderNodes(w, kicker) {
    const now = Date.parse(state.snap?.now) || Date.now();
    const metaBits = [fmtWhen(w.at, now), plural(w.turns || 0, 'turn')];
    if (w.durationMs) metaBits.push(fmtDur(w.durationMs));
    if (w.costUsd) metaBits.push(fmtCost(w.costUsd));
    if (w.modelCalls) metaBits.push(`${plural(w.modelCalls, 'model call')}${w.modelFailures ? ` (${w.modelFailures} failed)` : ''}`);

    const nodes = [
      el('div', { class: 'detail-head' },
        el('div', null,
          kicker ? el('p', { class: 'section-label', text: kicker }) : null,
          el('h2', { class: 'detail-title', text: triggerWords(w.trigger) }),
          el('p', { class: 'detail-sub num', text: metaBits.join(' · ') }),
        ),
        state.selectedWakeId === w.wakeId && state.nav === 'overview'
          ? el('div', { class: 'detail-actions' }, el('button', { type: 'button', class: 'pill-btn subtle sm', text: 'Clear selection', onclick: () => { state.selectedWakeId = null; renderDiagram(); renderTimeline(); renderOverviewReader(); } }))
          : null,
      ),
    ];

    if (w.ending && w.ending !== 'sleep' && w.ending !== 'live') {
      const endReasons = {
        crashed: 'Crashed — model or runtime error interrupted this wake',
        cap: `Turn cap — reached ${w.turns || 25} turns without sleeping`,
        unreadable: 'Unreadable — model reply could not be parsed as a valid move',
        safety: 'Safety stop — ended before calling sleep',
      };
      nodes.push(el('div', { class: 'turn-error', text: endReasons[w.ending] || `Ended: ${w.ending}` }));
    }
    if (w.error) nodes.push(el('div', { class: 'turn-error', text: w.error }));
    if (w.trigger?.text) {
      nodes.push(el('div', null, el('p', { class: 'section-label', text: 'Trigger' }), el('div', { class: 'info-box', text: cleanText(w.trigger.text) })));
    }

    const trace = w.trace || [];
    if (trace.length) {
      nodes.push(el('p', { class: 'section-label', text: `Turns (${trace.length})` }));
      for (const t of trace) {
        const r = t.receipt || {};
        const inp = t.input || {};
        const sentText = r.sentText || (t.toolId === 'send_message' ? inp.text : null);
        const stCls = r.status === 'failed' || r.status === 'timed_out' ? 'coral' : r.status === 'pending_approval' ? 'tangerine' : 'mint';
        const isSendTool = t.toolId === 'send_message' || t.toolId === 'edit_message' || t.toolId === 'beeper.send' || t.toolId === 'gmail.reply';
        const intentText = inp.purpose || inp.intent || inp.facts || inp.message || inp.text || inp.body || null;
        const goalTitle = t.gapId && t.gapId !== 'gap_root' ? (w.gapTitles?.[t.gapId] || state.snap?.gapTitles?.[t.gapId]) : null;

        let bodyBlock = null;
        if (isSendTool && (intentText || sentText)) {
          const iLen = intentText ? String(intentText).length : 0;
          const sLen = sentText ? String(sentText).length : 0;
          const ratio = iLen > 0 && sLen > 0 ? ` · ${(sLen / iLen).toFixed(1)}× vs intent` : '';
          bodyBlock = el('div', { class: 'compare-stack' },
            intentText ? el('div', null,
              el('div', { class: 'compare-label' }, el('span', { text: 'Intent sent to Speaker' }), el('span', { class: 'num', text: `${fmtNum(iLen)} chars` })),
              el('div', { class: 'intent-box', text: String(intentText) }),
            ) : null,
            sentText ? el('div', null,
              el('div', { class: 'compare-label' }, el('span', { text: 'Actually sent to you' }), el('span', { class: 'num', text: `${fmtNum(sLen)} chars${ratio}` })),
              el('div', { class: 'info-box sent', text: String(sentText) }),
            ) : null,
          );
        } else {
          const entries = Object.entries(inp).filter(([, v]) => v !== undefined && v !== null && v !== '');
          if (entries.length) {
            bodyBlock = el('div', { class: 'turn-input' },
              ...entries.slice(0, 6).map(([k, v]) =>
                el('div', { class: 'turn-input-row' },
                  el('span', { class: 'turn-input-k', text: `${k}:` }),
                  el('span', { class: 'turn-input-v', text: typeof v === 'string' ? short(v, 360) : short(JSON.stringify(v), 260) }),
                )
              )
            );
          }
        }

        nodes.push(el('div', { class: 'turn-card' },
          el('div', { class: 'turn-head' },
            el('span', { text: `Turn ${t.turn} · ${toolWords(t.toolId)}` }),
            el('span', { class: 'turn-head-right' },
              Number.isFinite(r.durationMs) ? el('span', { class: 'turn-dur', text: fmtDur(r.durationMs) }) : null,
              el('span', { class: `tag ${stCls}`, text: r.status || 'ok' }),
            ),
          ),
          goalTitle ? el('div', { class: 'turn-dur', text: `Goal: ${goalTitle}` }) : null,
          t.thought ? el('div', { class: 'turn-thought', text: cleanText(t.thought) }) : null,
          bodyBlock,
          r.error ? el('div', { class: 'turn-error', text: r.error }) : null,
          r.summary && !sentText ? el('div', { class: 'turn-receipt', text: short(cleanText(r.summary), 360) }) : null,
        ));
      }
    }
    return nodes;
  }

  function buildStageNodes(stageId) {
    const snap = state.snap;
    const a = snap.anatomy || {};
    const now = Date.parse(snap.now) || Date.now();
    const kv = (rows) => el('div', { class: 'kv-list' }, ...rows.map(([k, v, tone]) =>
      el('div', { class: 'kv-row' }, el('span', { class: 'k', text: k }), el('span', { class: 'v num', style: tone ? `color:var(--${tone})` : '', text: v }))
    ));
    const head = (title, sub) => el('div', { class: 'detail-head' },
      el('div', null, el('h2', { class: 'detail-title', text: title }), el('p', { class: 'detail-sub', text: sub })),
      state.nav === 'overview' ? el('button', { type: 'button', class: 'pill-btn subtle sm', text: 'Back to latest wake', onclick: () => { state.selectedStage = null; renderDiagram(); renderOverviewReader(); } }) : null,
    );

    if (stageId === 'senses') {
      const health = a.senseHealth || [];
      const broken = health.filter((h) => h.status === 'broken');
      return [
        head('Senses', 'Channels watching your world'),
        ...broken.map((h) => el('div', { class: 'turn-error', text: `${h.id} sense is down: ${h.problem || 'failing polls'} (${fmtNum(h.failures24h || 0)} failures in 24h)` })),
        kv((a.senses || []).map((s) => [s.label || s.id, s.health === 'broken' ? `Down · ${s.problem || 'failing'}` : `${fmtNum(s.count24h)} in 24h`, s.health === 'broken' ? 'coral' : ''])),
        health.length ? el('p', { class: 'section-label', text: 'Connectors' }) : null,
        health.length ? kv(health.map((h) => [h.id, `${h.status} · ${fmtNum(h.events24h)} events${h.failures24h ? ` · ${h.failures24h} fail` : ''}`, h.status === 'broken' ? 'coral' : ''])) : null,
      ].filter(Boolean);
    }
    if (stageId === 'bouncer') {
      const b = a.bouncer || {};
      const decisions = (snap.recentDecisions || []).slice(0, 15);
      return [
        head('Bouncer', 'Filters noise before waking the main model'),
        kv([['Wakes (24h)', fmtNum(b.wake24h || 0)], ['Filtered to sleep (24h)', fmtNum(b.sleep24h || 0)], ['Classifier', b.model || 'rules'], ['Training examples', fmtNum(b.examples || 0)]]),
        decisions.length ? el('p', { class: 'section-label', text: `Recent decisions (${decisions.length})` }) : null,
        ...decisions.map((d) => el('div', { class: 'decision-row' },
          el('div', { class: 'decision-top' }, el('span', { class: `tag ${d.label === 'WAKE' ? 'tangerine' : ''}`, text: d.label }), el('span', { class: 'turn-dur', text: `${d.backend || 'rule'} · ${fmtWhen(d.at, now)}` })),
          el('div', { class: 'decision-reason', text: short(cleanText(d.reason || d.eventId || 'No reason recorded'), 200) }),
        )),
      ].filter(Boolean);
    }
    if (stageId === 'sleep' || stageId === 'schedule') {
      const sl = a.sleep || {};
      const upcoming = [];
      for (const g of snap.gaps || []) for (const w of g.next || []) upcoming.push({ ...w, gapTitle: g.id === 'gap_root' ? 'General check-in' : g.title });
      for (const w of snap.looseWatches || []) upcoming.push(w);
      upcoming.sort((x, y) => (Date.parse(x.fireAt || '') || Infinity) - (Date.parse(y.fireAt || '') || Infinity));
      return [
        head('Sleep & Schedule', 'Upcoming scheduled checks'),
        kv([['Next scheduled wake', sl.next?.at ? `${fmtWhen(sl.next.at, now)} (${fmtIn(sl.next.at, now)})` : 'None'], ['Active timers', fmtNum(sl.timers || 0)], ['Active threads', fmtNum(sl.threads || 0)]]),
        upcoming.length ? el('p', { class: 'section-label', text: `Scheduled checks (${upcoming.length})` }) : null,
        ...upcoming.slice(0, 15).map((w) => el('div', { class: 'watch-row' },
          el('div', { class: 'watch-top' }, el('span', { style: 'font-weight:600', text: w.gapTitle || 'Scheduled check' }), el('span', { class: 'turn-dur', text: w.fireAt ? `${fmtWhen(w.fireAt, now)} · ${fmtIn(w.fireAt, now)}` : (w.kind || 'waiting') })),
          w.label ? el('div', { class: 'watch-label', text: short(cleanText(w.label), 200) }) : null,
        )),
      ].filter(Boolean);
    }
    if (stageId === 'tools') {
      const t = a.tools || {};
      const brokenSet = new Set(t.broken || []);
      const lvl = { never: 'Blocked', rehearse: 'Rehearse', draft: 'Ask first', act_and_report: 'Do & report', act_quietly: 'Auto' };
      const roster = [...(snap.tools || [])].sort((x, y) => (brokenSet.has(y.id) ? 1 : 0) - (brokenSet.has(x.id) ? 1 : 0) || x.id.localeCompare(y.id));
      return [
        head('Tools & Reply', `${fmtNum(t.total || roster.length)} tools available`),
        brokenSet.size ? el('div', { class: 'turn-error', text: `Failing right now: ${[...brokenSet].join(', ')}` }) : null,
        kv([['Total tools', fmtNum(t.total || 0)], ['Failing tools', t.broken?.length ? t.broken.join(', ') : 'None', t.broken?.length ? 'coral' : 'mint'], ['Brain skills', (t.skillNames || []).join(', ') || '–']]),
        roster.length ? el('p', { class: 'section-label', text: 'Tool roster' }) : null,
        roster.length ? kv(roster.map((tool) => [toolWords(tool.id), brokenSet.has(tool.id) ? 'Failing' : (lvl[tool.level] || tool.level || 'Auto'), brokenSet.has(tool.id) ? 'coral' : (tool.level === 'draft' ? 'tangerine' : '')])) : null,
      ].filter(Boolean);
    }
    if (stageId === 'decide') {
      const d = a.desk || {}; const end = a.sleep?.ended24h || {};
      return [head('Decide', 'Reasoning loop & 24h spend'), kv([['Wakes (24h)', fmtNum(d.wakes24h || 0)], ['Acted (24h)', fmtNum(d.acted24h || 0)], ['Model calls', fmtNum(d.modelCalls24h || 0)], ['Spend (24h)', d.cost24h > 0 ? `$${d.cost24h.toFixed(2)}` : '$0.00'], ['Clean sleeps', fmtNum(end.sleep || 0), 'mint'], ['Crashed', fmtNum(end.crashed || 0), end.crashed ? 'coral' : '']])];
    }
    if (stageId === 'trust') {
      const tr = a.trust || {};
      return [head('Trust Gate', 'What runs automatically vs asks first'), kv([['Held for your yes', fmtNum(snap.approvals?.length || 0), snap.approvals?.length ? 'tangerine' : 'mint'], ['Draft & ask', `${fmtNum(tr.draft || 0)} tools`], ['Do & report', `${fmtNum(tr.act_and_report || 0)} tools`], ['Do quietly', `${fmtNum(tr.act_quietly || 0)} tools`]])];
    }
    if (stageId === 'memory') {
      const m = a.memory || {};
      return [head('Memory', 'Indexed workspace events'), kv([['Total events', fmtNum(m.events || 0)], ['Indexed', fmtNum(m.indexed || 0)], ['Own actions (24h)', fmtNum(m.self24h || 0)], ['Last event', m.lastAt ? fmtAgo(m.lastAt, now) : '–']])];
    }
    const gs = (snap.gaps || []).filter((g) => g.id !== 'gap_root');
    return [head('Goals', 'What Rufus tracks for you'), kv([['Open', fmtNum(gs.filter((g) => g.status === 'open').length), 'mint'], ['Waiting', fmtNum(gs.filter((g) => g.status === 'waiting').length), 'sky'], ['Proposed', fmtNum(gs.filter((g) => g.status === 'proposed').length), 'tangerine']])];
  }

  // ------------------------------------------------------------------ VIEW 2: NEEDS YOU
  function renderNeedsView() {
    const snap = state.snap;
    const list = $('#needsList');
    const detail = $('#needsDetail');
    if (!snap || !list || !detail) return;
    const now = Date.parse(snap.now) || Date.now();
    const approvals = (snap.approvals || []).map((a) => ({ kind: 'approval', id: a.id, at: a.createdAt, item: a }));
    const proposed = (snap.gaps || []).filter((g) => g.status === 'proposed').map((g) => ({ kind: 'proposed', id: g.id, at: g.createdAt, item: g }));
    let rows = state.needsFilter === 'approvals' ? approvals : state.needsFilter === 'proposed' ? proposed : [...approvals, ...proposed];
    rows.sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));

    if (!rows.some((r) => r.id === state.selectedNeedId)) state.selectedNeedId = rows[0]?.id || null;
    list.innerHTML = '';
    if (!rows.length) {
      list.append(el('div', { class: 'empty-state', text: 'Nothing waiting on you.' }));
      detail.innerHTML = '';
      detail.append(el('div', { class: 'empty-state', text: 'All caught up.' }));
      return;
    }

    for (const r of rows) {
      const active = r.id === state.selectedNeedId;
      if (r.kind === 'approval') {
        const a = r.item;
        const gTitle = a.gapId ? snap.gapTitles?.[a.gapId] : null;
        list.append(el('button', { type: 'button', class: `row-card${active ? ' active' : ''}`, onclick: () => { state.selectedNeedId = r.id; renderNeedsView(); } },
          el('span', { class: 'row-dot tangerine' }),
          el('div', { class: 'row-main' },
            el('div', { class: 'row-title-line' }, el('span', { class: 'row-title', text: gTitle ? `${toolWords(a.toolId)} — ${gTitle}` : toolWords(a.toolId) }), el('span', { class: 'row-time', text: fmtAgo(a.createdAt, now) })),
            el('div', { class: 'row-sub', text: summarizeApproval(a) }),
          ),
        ));
      } else {
        const g = r.item;
        list.append(el('button', { type: 'button', class: `row-card${active ? ' active' : ''}`, onclick: () => { state.selectedNeedId = r.id; renderNeedsView(); } },
          el('span', { class: 'row-dot periwinkle' }),
          el('div', { class: 'row-main' },
            el('div', { class: 'row-title-line' }, el('span', { class: 'row-title', text: g.title }), el('span', { class: 'row-time', text: fmtAgo(g.createdAt, now) })),
            el('div', { class: 'row-sub', text: short(cleanText(g.target || g.reality || ''), 88) }),
          ),
        ));
      }
    }

    const sel = rows.find((r) => r.id === state.selectedNeedId);
    detail.innerHTML = '';
    if (!sel) return;
    const busy = state.busyIds.has(sel.id);
    if (sel.kind === 'approval') {
      const a = sel.item;
      const inp = a.input || {};
      const gTitle = a.gapId ? snap.gapTitles?.[a.gapId] : null;
      let preview;
      if (inp.find !== undefined && inp.replace !== undefined) {
        preview = el('div', { class: 'diff-view' },
          el('div', { class: 'diff-head', text: `${inp.relativePath || inp.target || 'Code change'}${inp.commitMessage ? ` — ${inp.commitMessage}` : ''}` }),
          el('pre', { class: 'diff-del', text: `- ${String(inp.find)}` }),
          el('pre', { class: 'diff-add', text: `+ ${String(inp.replace)}` }),
        );
      } else if (inp.command) {
        preview = el('pre', { class: 'cmd-box', text: `${inp.cwd ? `# ${cleanText(inp.cwd)}\n` : ''}$ ${cleanText(inp.command)}` });
      } else if (inp.path && inp.content !== undefined) {
        preview = el('div', { class: 'diff-view' }, el('div', { class: 'diff-head', text: cleanText(inp.path) }), el('pre', { class: 'diff-add', text: short(String(inp.content), 1600) }));
      } else {
        preview = el('pre', { class: 'cmd-box', text: JSON.stringify(inp, null, 2) });
      }
      detail.append(
        el('div', { class: 'detail-head' },
          el('div', null, el('h2', { class: 'detail-title', text: toolWords(a.toolId) }), el('p', { class: 'detail-sub', text: `Held for your yes · asked ${fmtAgo(a.createdAt, now)}` })),
          el('div', { class: 'detail-actions' }, el('button', { type: 'button', class: 'pill-btn danger', disabled: busy, text: busy ? '…' : 'Dismiss', onclick: () => postAction(`/api/approvals/${encodeURIComponent(a.id)}/deny`, a.id) })),
        ),
        gTitle ? el('div', null, el('p', { class: 'section-label', text: 'Related goal' }), el('div', { class: 'info-box', text: gTitle })) : null,
        el('div', null, el('p', { class: 'section-label', text: 'Proposed change' }), preview),
        el('div', { class: 'info-box', style: 'color:var(--text-2);font-size:13px', text: 'Reply yes in Telegram to execute this action, or click Dismiss above to cancel it.' }),
      );
    } else {
      const g = sel.item;
      detail.append(
        el('div', { class: 'detail-head' },
          el('div', null, el('h2', { class: 'detail-title', text: g.title }), el('p', { class: 'detail-sub', text: `Proposed goal · ${fmtAgo(g.createdAt, now)}` })),
          el('div', { class: 'detail-actions' },
            el('button', { type: 'button', class: 'pill-btn primary', disabled: busy, text: busy ? '…' : 'Approve goal', onclick: () => postAction(`/api/gaps/${encodeURIComponent(g.id)}/approve`, g.id) }),
            el('button', { type: 'button', class: 'pill-btn danger', disabled: busy, text: 'Drop', onclick: () => postAction(`/api/gaps/${encodeURIComponent(g.id)}/drop`, g.id) }),
          ),
        ),
        g.target ? el('div', null, el('p', { class: 'section-label', text: 'Target' }), el('div', { class: 'info-box', text: cleanText(g.target) })) : null,
        g.reality ? el('div', null, el('p', { class: 'section-label', text: 'Current state' }), el('div', { class: 'info-box', text: cleanText(g.reality) })) : null,
      );
    }
  }

  // ------------------------------------------------------------------ VIEW 3: WAKES (Master-Detail)
  async function renderWakesView() {
    const snap = state.snap;
    const list = $('#wakesList');
    const detail = $('#wakesDetail');
    if (!snap || !list || !detail) return;
    const now = Date.parse(snap.now) || Date.now();
    const q = state.search.trim().toLowerCase();

    let wakes = [...(snap.wakes || [])];
    if (state.wakeFilter === 'sent') wakes = wakes.filter((w) => (w.sent || 0) > 0);
    else if (state.wakeFilter === 'acted') wakes = wakes.filter((w) => w.acted);
    else if (state.wakeFilter === 'issues') wakes = wakes.filter((w) => w.ending === 'crashed' || w.ending === 'unreadable' || w.ending === 'cap');
    else if (state.wakeFilter === 'expensive') wakes.sort((a, b) => (b.costUsd || 0) - (a.costUsd || 0));
    if (q) wakes = wakes.filter((w) => `${triggerWords(w.trigger)} ${w.trigger?.text || ''} ${w.firstSent || ''} ${w.sleepReason || ''}`.toLowerCase().includes(q));

    if (!wakes.some((w) => w.wakeId === state.selectedWakeListId)) state.selectedWakeListId = wakes[0]?.wakeId || null;

    list.innerHTML = '';
    if (!wakes.length) {
      list.append(el('div', { class: 'empty-state', text: 'No wakes match this filter.' }));
      detail.innerHTML = '';
      detail.append(el('div', { class: 'empty-state', text: 'Select a wake to inspect its full trace.' }));
      return;
    }

    for (const w of wakes.slice(0, 80)) {
      const isIssue = w.ending === 'crashed' || w.ending === 'unreadable';
      const dotCls = isIssue ? 'coral' : w.sent ? 'mint' : w.acted ? 'tangerine' : 'sky';
      const active = w.wakeId === state.selectedWakeListId;
      const sub = w.firstSent ? `“${short(w.firstSent, 84)}”` : short(cleanText(w.sleepReason || w.trigger?.text || 'Checked and slept'), 84);
      list.append(el('button', { type: 'button', class: `row-card wake-row${active ? ' active' : ''}`, onclick: () => { state.selectedWakeListId = w.wakeId; renderWakesView(); } },
        el('span', { class: `row-dot ${dotCls}` }),
        el('div', { class: 'row-main' },
          el('div', { class: 'row-title-line' }, el('span', { class: 'row-title', text: triggerWords(w.trigger) }), el('span', { class: 'row-time', text: fmtWhen(w.at, now) })),
          el('div', { class: 'row-sub', text: sub }),
          el('div', { class: 'row-meta' }, el('span', { text: plural(w.turns || 0, 'turn') }), w.costUsd ? el('span', { text: fmtCost(w.costUsd) }) : null),
        ),
      ));
    }

    if (state.selectedWakeListId) {
      const full = await fetchWake(state.selectedWakeListId);
      if (full && state.selectedWakeListId === full.wakeId) {
        detail.innerHTML = '';
        detail.append(...buildWakeReaderNodes(full, null));
      }
    }
  }

  // ------------------------------------------------------------------ VIEW 4: GOALS (Master-Detail)
  function renderGoalsView() {
    const snap = state.snap;
    const list = $('#goalsList');
    const detail = $('#goalsDetail');
    if (!snap || !list || !detail) return;
    const now = Date.parse(snap.now) || Date.now();
    const q = state.search.trim().toLowerCase();

    let gaps = (snap.gaps || []).filter((g) => g.id !== 'gap_root').filter((g) => {
      if (state.gapFilter === 'open') return g.status === 'open';
      if (state.gapFilter === 'waiting') return g.status === 'waiting';
      if (state.gapFilter === 'proposed') return g.status === 'proposed';
      if (state.gapFilter === 'done') return g.status === 'closed' || g.status === 'dropped';
      return true;
    });
    if (q) gaps = gaps.filter((g) => `${g.title} ${g.target || ''} ${g.reality || ''}`.toLowerCase().includes(q));
    if (!gaps.some((g) => g.id === state.selectedGapId)) state.selectedGapId = gaps[0]?.id || null;

    list.innerHTML = '';
    if (!gaps.length) {
      list.append(el('div', { class: 'empty-state', text: 'No goals in this view.' }));
      detail.innerHTML = '';
      detail.append(el('div', { class: 'empty-state', text: 'Select a goal to view details.' }));
      return;
    }

    const dotBySt = { open: 'mint', waiting: 'sky', proposed: 'tangerine', closed: '', dropped: '' };
    for (const g of gaps) {
      const active = g.id === state.selectedGapId;
      const rightMeta = g.due ? `Due ${fmtWhen(g.due, now)}` : fmtAgo(g.updatedAt, now);
      list.append(el('button', { type: 'button', class: `row-card${active ? ' active' : ''}`, onclick: () => { state.selectedGapId = g.id; renderGoalsView(); } },
        el('span', { class: `row-dot ${dotBySt[g.status] || ''}` }),
        el('div', { class: 'row-main' },
          el('div', { class: 'row-title-line' }, el('span', { class: 'row-title', text: g.title }), el('span', { class: 'row-time', text: rightMeta })),
          el('div', { class: 'row-sub', text: short(cleanText(g.reality || g.target || ''), 88) }),
        ),
      ));
    }

    const g = gaps.find((x) => x.id === state.selectedGapId);
    detail.innerHTML = '';
    if (!g) return;
    detail.append(
      el('div', { class: 'detail-head' },
        el('div', null, el('h2', { class: 'detail-title', text: g.title }), el('p', { class: 'detail-sub', text: `${g.status} · updated ${fmtAgo(g.updatedAt, now)}` })),
        g.status === 'proposed' ? el('div', { class: 'detail-actions' },
          el('button', { type: 'button', class: 'pill-btn primary', text: 'Approve goal', onclick: () => postAction(`/api/gaps/${encodeURIComponent(g.id)}/approve`, g.id) }),
          el('button', { type: 'button', class: 'pill-btn danger', text: 'Drop', onclick: () => postAction(`/api/gaps/${encodeURIComponent(g.id)}/drop`, g.id) }),
        ) : null,
      ),
      g.target ? el('div', null, el('p', { class: 'section-label', text: 'Target' }), el('div', { class: 'info-box', text: cleanText(g.target) })) : null,
      g.reality ? el('div', null, el('p', { class: 'section-label', text: 'Current state' }), el('div', { class: 'info-box', text: cleanText(g.reality) })) : null,
    );
    if (g.next?.length) {
      detail.append(el('p', { class: 'section-label', text: 'Next scheduled checks' }));
      for (const w of g.next.slice(0, 4)) {
        detail.append(el('div', { class: 'watch-row' },
          el('div', { class: 'watch-top' }, el('span', { class: 'tag sky', text: w.kind === 'timer' ? 'Scheduled' : w.kind }), el('span', { class: 'turn-dur', text: w.fireAt ? `${fmtWhen(w.fireAt, now)} (${fmtIn(w.fireAt, now)})` : 'Waiting' })),
          w.label ? el('div', { class: 'watch-label', text: short(cleanText(w.label), 220) }) : null,
        ));
      }
    }
    if (g.log?.length) {
      detail.append(el('p', { class: 'section-label', text: 'Recent moves' }));
      for (const m of [...g.log].reverse().slice(0, 6)) {
        detail.append(el('div', { class: 'turn-card' },
          el('div', { class: 'turn-head' }, el('span', { text: toolWords(m.toolId) }), el('span', { class: 'turn-dur', text: fmtWhen(m.at, now) })),
          m.result ? el('div', { class: 'turn-thought', text: short(cleanText(m.result), 220) }) : null,
          m.wakeId ? el('button', { type: 'button', class: 'wake-link', text: 'Inspect wake →', onclick: () => { state.wakeFilter = 'all'; setSeg('#wakeFilter', 'data-wfilter', 'all'); state.selectedWakeListId = m.wakeId; setNav('wakes'); } }) : null,
        ));
      }
    }
  }

  // ------------------------------------------------------------------ VIEW 5: SYSTEM
  function renderSystemView() {
    const body = $('#systemBody');
    if (!body || !state.snap) return;
    body.innerHTML = '';
    body.append(...buildStageNodes(state.sysTab));
  }

  // ------------------------------------------------------------------ Tooltip & Controls
  function showTip(e, text) {
    const tip = $('#tooltip');
    tip.textContent = text;
    tip.hidden = false;
    tip.style.left = `${Math.min(window.innerWidth - tip.offsetWidth - 12, e.clientX + 12)}px`;
    tip.style.top = `${Math.max(12, e.clientY - tip.offsetHeight - 12)}px`;
  }
  function hideTip() { $('#tooltip').hidden = true; }
  function setSeg(rootSel, attr, val) {
    for (const btn of document.querySelectorAll(`${rootSel} button`)) btn.setAttribute('aria-checked', String(btn.getAttribute(attr) === String(val)));
  }

  function renderAll() {
    renderSidebar();
    setNav(state.nav);
  }

  function bindEvents() {
    $('#mainNav').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-nav]');
      if (b) setNav(b.dataset.nav);
    });
    $('#rangeSeg').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-hours]');
      if (!b) return;
      setSeg('#rangeSeg', 'data-hours', b.dataset.hours);
      void loadTimeline(Number(b.dataset.hours));
    });
    $('#tlFilter').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-tl]');
      if (!b) return;
      state.tlFilter = b.dataset.tl;
      setSeg('#tlFilter', 'data-tl', state.tlFilter);
      renderTimeline();
    });
    $('#needsFilter').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-nfilter]');
      if (!b) return;
      state.needsFilter = b.dataset.nfilter;
      setSeg('#needsFilter', 'data-nfilter', state.needsFilter);
      renderNeedsView();
    });
    $('#wakeFilter').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-wfilter]');
      if (!b) return;
      state.wakeFilter = b.dataset.wfilter;
      setSeg('#wakeFilter', 'data-wfilter', state.wakeFilter);
      renderWakesView();
    });
    $('#gapFilter').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-gfilter]');
      if (!b) return;
      state.gapFilter = b.dataset.gfilter;
      setSeg('#gapFilter', 'data-gfilter', state.gapFilter);
      renderGoalsView();
    });
    $('#sysFilter').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-sys]');
      if (!b) return;
      state.sysTab = b.dataset.sys;
      setSeg('#sysFilter', 'data-sys', state.sysTab);
      renderSystemView();
    });
    $('#globalSearch').addEventListener('input', (e) => {
      state.search = e.target.value;
      if (state.nav === 'overview' && state.search.trim()) setNav('wakes');
      else if (state.nav === 'wakes') renderWakesView();
      else if (state.nav === 'goals') renderGoalsView();
    });

    const savedTheme = localStorage.getItem('rufus-theme');
    if (savedTheme === 'light' || savedTheme === 'dark') {
      document.documentElement.setAttribute('data-theme', savedTheme);
      $('#themeBtn').textContent = savedTheme === 'dark' ? '☀' : '☾';
    }
    $('#themeBtn').addEventListener('click', () => {
      const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
      document.documentElement.setAttribute('data-theme', next);
      localStorage.setItem('rufus-theme', next);
      $('#themeBtn').textContent = next === 'dark' ? '☀' : '☾';
    });

    const toggleHelp = (show) => { $('#help').hidden = !show; };
    $('#helpBtn').addEventListener('click', () => toggleHelp($('#help').hidden));
    $('#helpClose').addEventListener('click', () => toggleHelp(false));
    $('#help').addEventListener('click', (e) => { if (e.target === $('#help')) toggleHelp(false); });

    window.addEventListener('keydown', (e) => {
      if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) {
        if (e.key === 'Escape') e.target.blur();
        return;
      }
      const navKeys = { '1': 'overview', '2': 'needs', '3': 'wakes', '4': 'goals', '5': 'system' };
      if (navKeys[e.key]) { setNav(navKeys[e.key]); return; }
      if (e.key === '/') { e.preventDefault(); $('#globalSearch').focus(); }
      else if (e.key === '?') toggleHelp($('#help').hidden);
      else if (e.key.toLowerCase() === 't') $('#themeBtn').click();
      else if (e.key === 'Escape') {
        if (!$('#help').hidden) toggleHelp(false);
        else if (state.selectedWakeId || state.selectedStage) { state.selectedWakeId = null; state.selectedStage = null; renderDiagram(); renderTimeline(); renderOverviewReader(); }
      } else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && state.nav === 'overview') {
        const wakes = filteredTimelineWakes();
        if (!wakes.length) return;
        const idx = wakes.findIndex((w) => w.wakeId === state.selectedWakeId);
        const next = idx < 0 ? wakes.length - 1 : Math.max(0, Math.min(wakes.length - 1, idx + (e.key === 'ArrowRight' ? 1 : -1)));
        void selectTimelineWake(wakes[next].wakeId);
      }
    });
  }

  function connectStream() {
    if (typeof EventSource === 'undefined') return;
    const es = new EventSource('/api/stream');
    let timer;
    const refresh = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (window.getSelection?.()?.toString()) return;
        state.wakeCache.clear();
        void loadSnapshot();
        void loadTimeline(state.hours);
      }, 250);
    };
    es.addEventListener('hello', () => { $('#streamBanner').hidden = true; });
    es.addEventListener('change', refresh);
    es.onerror = () => { $('#streamBanner').hidden = false; };
  }

  bindEvents();
  Promise.all([loadSnapshot(), loadTimeline(24)]).catch((err) => {
    $('#statement').textContent = 'Could not load Rufus workspace';
    $('#subtitle').textContent = String(err?.message || err);
  });
  connectStream();
})();
