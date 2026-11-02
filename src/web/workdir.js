'use strict';

// ---- route / state ----
const workdirId = decodeURIComponent(
  location.pathname.replace(/^\/w\//, '').replace(/\/+$/, ''),
).split('?')[0];

const titleEl = document.getElementById('wd-title');
const metaEl = document.getElementById('wd-meta');
const graphEl = document.getElementById('graph');
const legendEl = document.getElementById('legend');
const deliverablesEl = document.getElementById('deliverables');
const stepInfoEl = document.getElementById('step-info');

let data = null;
let cy = null;
let selectedStep = null;

/** step id → step object; step id → deliverable count (node badges) */
const stepById = new Map();
const deliverableCount = new Map();

function indexData() {
  stepById.clear();
  deliverableCount.clear();
  if (!data) return;
  for (const s of data.steps || []) stepById.set(s.id, s);
  for (const d of data.deliverables || []) {
    deliverableCount.set(d.step, (deliverableCount.get(d.step) || 0) + 1);
  }
}

// ---- tiny DOM helpers ----
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function rel(iso) {
  if (!iso) return '';
  const ms = Date.now() - new Date(iso).getTime();
  const day = 86400000;
  if (Number.isNaN(ms)) return iso;
  if (ms < 0) return iso.slice(0, 10);
  if (ms < day) return 'today';
  const days = Math.floor(ms / day);
  if (days < 30) return days + 'd ago';
  return Math.floor(days / 30) + 'mo ago';
}

function toast(msg) {
  let t = document.getElementById('toast');
  if (!t) {
    t = el('div', 'toast');
    t.id = 'toast';
    document.body.appendChild(t);
  }
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.remove('show'), 2600);
}

// ---- node language ----
const STATUS_FILL = {
  done: '#22c55e',
  'in-progress': '#f59e0b',
  failed: '#ef4444',
  abandoned: '#94a3b8',
  pending: '#94a3b8',
};

const STATUS_BORDER = {
  done: '#15803d',
  'in-progress': '#b45309',
  failed: '#b91c1c',
  abandoned: '#64748b',
  pending: '#64748b',
};

function shortId(id) {
  return id.replace(/^step-\d+-/, '');
}

function stepBadges(step) {
  const b = [];
  const n = deliverableCount.get(step.id) || 0;
  if (n) b.push('≡' + n);
  if ((step.outputs || []).some((o) => o.kind === 'report')) b.push('★');
  if ((step.outputs || []).some((o) => o.terminal)) b.push('◆');
  return b.join('');
}

/** Derive the sibling workdir id from a cross-workdir input path:
 *  the path segment immediately preceding the nearest `step-*` segment. */
function deriveCrossWorkdirId(resolved) {
  const segs = (resolved || '').replace(/\\/g, '/').split('/').filter(
    (s) => s.length > 0 && s !== '.' && s !== '..',
  );
  for (let i = segs.length - 1; i >= 0; i--) {
    if (/^step-/.test(segs[i])) return i > 0 ? segs[i - 1] : null;
  }
  return null;
}

function crossWorkdirIds(step) {
  return (step.inputs || [])
    .filter((inp) => inp.crossWorkdir)
    .map((inp) => deriveCrossWorkdirId(inp.resolved))
    .filter(Boolean);
}

function nodeLabel(step) {
  let l = shortId(step.id);
  const b = stepBadges(step);
  if (b) l += ' ' + b;
  const xwd = crossWorkdirIds(step);
  if (xwd.length) l += '  ↗' + xwd.join(',↗');
  return l;
}

// ---- graph (cytoscape + dagre) ----
function buildGraph() {
  const elements = [];
  for (const step of data.steps) {
    elements.push({
      group: 'nodes',
      data: {
        id: step.id,
        label: nodeLabel(step),
        status: step.status,
        stepId: step.id,
      },
    });
  }
  for (const edge of data.edges) {
    elements.push({
      group: 'edges',
      data: {
        id: `e-${edge.from}-${edge.to}-${edge.cut ? 'cut' : 'ref'}`,
        source: edge.from,
        target: edge.to,
        cut: edge.cut,
        superseded: false,
      },
    });
  }
  for (const step of data.steps) {
    if (step.superseded_by && data.steps.some((s) => s.id === step.superseded_by)) {
      elements.push({
        group: 'edges',
        data: {
          id: `sup-${step.id}-${step.superseded_by}`,
          source: step.id,
          target: step.superseded_by,
          cut: false,
          superseded: true,
        },
      });
    }
  }

  const makeStatusSel = (status) => `node[status = "${status}"]`;

  cy = cytoscape({
    container: graphEl,
    elements,
    style: [
      {
        selector: 'node',
        style: {
          label: 'data(label)',
          'text-valign': 'center',
          'text-halign': 'center',
          'font-size': 11,
          color: '#0f172a',
          'background-color': '#94a3b8',
          'border-color': '#64748b',
          'border-width': 2,
          width: 'label',
          height: 'label',
          padding: '10px',
          shape: 'round-rectangle',
          'text-wrap': 'wrap',
          'text-max-width': 120,
        },
      },
      {
        selector: makeStatusSel('done'),
        style: { 'background-color': STATUS_FILL.done, 'border-color': STATUS_BORDER.done },
      },
      {
        selector: makeStatusSel('in-progress'),
        style: { 'background-color': STATUS_FILL['in-progress'], 'border-color': STATUS_BORDER['in-progress'] },
      },
      {
        selector: makeStatusSel('failed'),
        style: { 'background-color': STATUS_FILL.failed, 'border-color': STATUS_BORDER.failed },
      },
      {
        selector: makeStatusSel('abandoned'),
        style: {
          'background-color': STATUS_FILL.abandoned,
          'border-color': STATUS_BORDER.abandoned,
          'border-style': 'dashed',
          color: '#475569',
        },
      },
      {
        selector: makeStatusSel('pending'),
        style: { 'background-color': STATUS_FILL.pending, 'border-color': STATUS_BORDER.pending },
      },
      {
        selector: 'node.selected',
        style: { 'border-width': 4, 'border-color': '#0ea5e9' },
      },
      {
        selector: 'edge',
        style: {
          width: 2,
          'line-color': '#94a3b8',
          'target-arrow-color': '#94a3b8',
          'target-arrow-shape': 'triangle',
          'curve-style': 'bezier',
          'arrow-scale': 1.1,
        },
      },
      {
        selector: 'edge[cut]',
        style: { 'line-style': 'dotted', 'line-color': '#cbd5e1', 'target-arrow-color': '#cbd5e1' },
      },
      {
        selector: 'edge[superseded]',
        style: { 'line-style': 'dashed', 'line-color': '#64748b', 'target-arrow-color': '#64748b' },
      },
    ],
    layout: {
      name: 'dagre',
      rankDir: 'LR',
      ranker: 'longest-path',
      nodeSep: 28,
      rankSep: 100,
      edgeSep: 20,
      animate: false,
    },
  });

  cy.on('tap', 'node', (evt) => selectStep(evt.target.id()));
  cy.on('tap', (evt) => {
    if (evt.target === cy) selectedStep = null;
  });

  window.__workdir.cy = cy;
}

/** Wave-4 SSE hook: pulse a step node by its step id. */
function pulseStep(stepId) {
  if (cy) {
    const node = cy.getElementById(stepId);
    if (node && !node.empty()) {
      node
        .animate({ style: { 'background-opacity': 0.2 } }, { duration: 180 })
        .animate({ style: { 'background-opacity': 1 } }, { duration: 520 });
    }
  }
  document.querySelectorAll(`[data-step-id="${CSS.escape(stepId)}"]`).forEach((n) => {
    n.classList.remove('pulse');
    void n.offsetWidth; // restart the CSS animation
    n.classList.add('pulse');
  });
}

/** Gentle continuous pulse for in-progress nodes (amber). */
function startProgressPulse() {
  if (!cy) return;
  let on = false;
  setInterval(() => {
    on = !on;
    cy.nodes('[status = "in-progress"]').animate(
      { style: { 'background-opacity': on ? 0.5 : 1 } },
      { duration: 650 },
    );
  }, 820);
}

// ---- SVG fallback (longest-path layering; used only if vendored libs fail to load) ----
function buildSvgFallback() {
  const steps = data.steps;
  const idx = new Map(steps.map((s, i) => [s.id, i]));
  const edges = data.edges.map((e) => ({ from: e.from, to: e.to, cut: e.cut, superseded: false }));
  for (const s of steps) {
    if (s.superseded_by && idx.has(s.superseded_by)) {
      edges.push({ from: s.id, to: s.superseded_by, cut: false, superseded: true });
    }
  }

  // longest-path layering
  const layer = new Map(steps.map((s) => [s.id, 0]));
  let changed = true;
  let guard = 0;
  while (changed && guard++ < steps.length) {
    changed = false;
    for (const e of edges) {
      const want = (layer.get(e.from) || 0) + 1;
      if (want > (layer.get(e.to) || 0)) {
        layer.set(e.to, want);
        changed = true;
      }
    }
  }
  const maxLayer = Math.max(0, ...steps.map((s) => layer.get(s.id) || 0));
  const layers = [];
  for (let i = 0; i <= maxLayer; i++) {
    layers.push(steps.filter((s) => (layer.get(s.id) || 0) === i).sort((a, b) => idx.get(a.id) - idx.get(b.id)));
  }

  const W = 980;
  const colW = W / Math.max(1, layers.length);
  const rowH = 74;
  const H = Math.max(220, Math.max(...layers.map((l) => l.length)) * rowH + 40);

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('width', '100%');
  svg.setAttribute('height', String(H));

  const pos = new Map();
  layers.forEach((list, li) => {
    list.forEach((s, ri) => {
      const x = colW * li + colW / 2;
      const y = 40 + ri * rowH + rowH / 2;
      pos.set(s.id, { x, y });
    });
  });

  // edges first (under nodes)
  const defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
  defs.innerHTML =
    '<marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto">' +
    '<path d="M0,0 L10,5 L0,10 z" fill="#94a3b8"/></marker>';
  svg.appendChild(defs);

  for (const e of edges) {
    const a = pos.get(e.from);
    const b = pos.get(e.to);
    if (!a || !b) continue;
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    line.setAttribute('x1', String(a.x + 70));
    line.setAttribute('y1', String(a.y));
    line.setAttribute('x2', String(b.x - 70));
    line.setAttribute('y2', String(b.y));
    line.setAttribute('stroke', e.cut ? '#cbd5e1' : '#94a3b8');
    line.setAttribute('stroke-width', '2');
    line.setAttribute('stroke-dasharray', e.superseded ? '6 4' : e.cut ? '2 4' : 'none');
    line.setAttribute('marker-end', 'url(#arr)');
    svg.appendChild(line);
  }

  for (const s of steps) {
    const p = pos.get(s.id);
    const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    g.setAttribute('data-step-id', s.id);
    g.style.cursor = 'pointer';
    g.addEventListener('click', () => selectStep(s.id));

    const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    r.setAttribute('x', String(p.x - 70));
    r.setAttribute('y', String(p.y - 20));
    r.setAttribute('width', '140');
    r.setAttribute('height', '40');
    r.setAttribute('rx', '8');
    r.setAttribute('fill', STATUS_FILL[s.status] || '#94a3b8');
    r.setAttribute('stroke', STATUS_BORDER[s.status] || '#64748b');
    r.setAttribute('stroke-width', s.status === 'abandoned' ? '2' : '2');
    if (s.status === 'abandoned') r.setAttribute('stroke-dasharray', '6 4');
    g.appendChild(r);

    const t = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    t.setAttribute('x', String(p.x));
    t.setAttribute('y', String(p.y + 4));
    t.setAttribute('text-anchor', 'middle');
    t.setAttribute('font-size', '11');
    t.setAttribute('fill', '#0f172a');
    t.textContent = nodeLabel(s);
    g.appendChild(t);

    svg.appendChild(g);
  }

  graphEl.replaceChildren(svg);
}

// ---- selection (node click → filter deliverables panel + step info) ----
function selectStep(stepId) {
  selectedStep = stepId;
  if (cy) {
    cy.nodes().removeClass('selected');
    if (stepId) cy.getElementById(stepId).addClass('selected');
  } else {
    graphEl.querySelectorAll('[data-step-id]').forEach((n) => n.classList.remove('selected-svg'));
    if (stepId) {
      const g = graphEl.querySelector(`[data-step-id="${CSS.escape(stepId)}"]`);
      if (g) g.classList.add('selected-svg');
    }
  }
  renderDeliverables();
  renderStepInfo(stepId);
}

// ---- deliverables panel (batch view) ----
const BATCH_TINTS = 3; // batches 0..2 tinted; older batches + undated (-1) neutral

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp']);
const CSV_HEAD_BYTES = 8192;
const CSV_PREVIEW_ROWS = 8;

/** Workdir-relative path for a deliverable — accepts step-relative or
 *  workdir-relative `path` shapes from the server. */
function deliverableRelPath(d) {
  const p = String(d.path || '').replace(/\\/g, '/').replace(/^\.\//, '');
  return p.startsWith(d.step + '/') ? p : d.step + '/' + p;
}

function fileUrl(relPath, head) {
  const enc = relPath.split('/').map(encodeURIComponent).join('/');
  const base = `/api/workdirs/${encodeURIComponent(workdirId)}/files/${enc}`;
  return head ? `${base}?head=${head}` : base;
}

/** deprecated = abandoned OR superseded (its deliverables are stale by definition) */
function isDeprecatedStep(step) {
  return !!step && (step.status === 'abandoned' || step.superseded_by != null);
}

function filenameOf(p) {
  const i = p.lastIndexOf('/');
  return i === -1 ? p : p.slice(i + 1);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function fmtLocal(t) {
  return `${t.getFullYear()}-${pad2(t.getMonth() + 1)}-${pad2(t.getDate())} ${pad2(t.getHours())}:${pad2(t.getMinutes())}`;
}

/** Batch header time range: '2026-08-24 14:02 – 16:40' on a single local day,
 *  full 'YYYY-MM-DD HH:MM – YYYY-MM-DD HH:MM' when the batch spans days.
 *  Undated entries (mtime null) contribute no time. */
function batchRangeLabel(list) {
  const times = list
    .filter((d) => d.mtime)
    .map((d) => new Date(d.mtime).getTime())
    .filter((t) => !Number.isNaN(t));
  if (times.length === 0) return 'undated (missing file)';
  const newest = fmtLocal(new Date(Math.max(...times)));
  const oldest = fmtLocal(new Date(Math.min(...times)));
  if (newest.slice(0, 10) === oldest.slice(0, 10)) {
    return `${newest.slice(0, 10)} ${oldest.slice(11)} – ${newest.slice(11)}`;
  }
  return `${oldest} – ${newest}`;
}

function stepChip(stepId) {
  const step = stepById.get(stepId);
  const deprecated = isDeprecatedStep(step);
  const chip = el('button', 'step-chip' + (deprecated ? ' deprecated' : ''), shortId(stepId));
  chip.type = 'button';
  chip.title = deprecated ? 'deprecated' : stepId;
  chip.addEventListener('click', () => selectStep(stepId));
  return chip;
}

function previewKind(relPath) {
  const i = relPath.lastIndexOf('.');
  if (i === -1) return null;
  const ext = relPath.slice(i + 1).toLowerCase();
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (ext === 'csv') return 'csv';
  return null;
}

function deliverableRow(d) {
  const relPath = deliverableRelPath(d);
  const step = stepById.get(d.step);
  const deprecated = isDeprecatedStep(step);
  const item = el('article', 'dlv-item');
  item.dataset.stepId = d.step;
  item.dataset.path = relPath;

  const row = el('div', 'dlv-row');

  const name = el('button', 'dlv-name');
  name.type = 'button';
  name.textContent = filenameOf(relPath);
  name.title = relPath + (deprecated ? ' — deprecated step' : '');
  name.addEventListener('click', () => fileAction('reveal', relPath));
  row.appendChild(name);

  const kind = d.kind || 'other';
  row.appendChild(el('span', 'kind kind-' + kind, kind));
  row.appendChild(stepChip(d.step));
  row.appendChild(el('span', 'dlv-mtime' + (d.mtime ? '' : ' missing'), d.mtime ? rel(d.mtime) : 'missing'));

  const previewEl = el('div', 'dlv-preview');
  previewEl.hidden = true;
  const kindPreview = previewKind(relPath);
  let open = false;
  if (kindPreview) {
    const pb = el('button', 'act act-preview', '▸ preview');
    pb.type = 'button';
    pb.addEventListener('click', async () => {
      open = !open;
      if (open && !previewEl.dataset.loaded) {
        pb.disabled = true;
        try {
          await loadPreview(previewEl, kindPreview, relPath);
          previewEl.dataset.loaded = '1';
        } catch (e) {
          open = false;
          toast('preview failed: ' + e.message);
        } finally {
          pb.disabled = false;
        }
      }
      previewEl.hidden = !open;
      pb.textContent = open ? '▾ preview' : '▸ preview';
    });
    row.appendChild(pb);
  }

  const actions = el('span', 'actions');
  actions.appendChild(actionBtn('open', relPath));
  actions.appendChild(actionBtn('reveal', relPath));
  row.appendChild(actions);

  item.appendChild(row);
  item.appendChild(previewEl);
  return item;
}

async function loadPreview(holder, kind, relPath) {
  if (kind === 'image') {
    const img = el('img', 'prev-img');
    img.loading = 'lazy';
    img.alt = relPath;
    img.src = fileUrl(relPath);
    holder.replaceChildren(img);
    return;
  }
  // csv — first bytes, complete lines only, naive comma split (preview, not a parser)
  const res = await fetch(fileUrl(relPath, CSV_HEAD_BYTES));
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const text = await res.text();
  const len = Number(res.headers.get('content-length'));
  const truncated = !Number.isFinite(len) || len >= CSV_HEAD_BYTES;
  let lines = text.split(/\r?\n/);
  if (truncated && lines.length && !text.endsWith('\n')) lines = lines.slice(0, -1);
  lines = lines.filter((l) => l.trim() !== '').slice(0, CSV_PREVIEW_ROWS);
  if (lines.length === 0) {
    holder.replaceChildren(el('div', 'prev-note', 'no rows in preview'));
    return;
  }
  const table = el('table', 'prev-table');
  for (const line of lines) {
    const tr = el('tr');
    for (const cell of line.split(',')) tr.appendChild(el('td', null, cell));
    table.appendChild(tr);
  }
  const scroll = el('div', 'prev-scroll');
  scroll.appendChild(table);
  holder.replaceChildren(scroll);
}

function renderDeliverables() {
  deliverablesEl.replaceChildren();
  if (!data) return;
  const all = data.deliverables || [];

  if (selectedStep) {
    const step = stepById.get(selectedStep);
    const head = el('div', 'panel-head');
    const back = el('button', 'act', '← all steps');
    back.type = 'button';
    back.addEventListener('click', () => selectStep(null));
    head.appendChild(back);
    head.appendChild(el('h2', '', step ? step.id : selectedStep));
    if (step) {
      head.appendChild(el('span', 'pill ' + step.status, step.status));
      if (isDeprecatedStep(step)) head.appendChild(el('span', 'pill abandoned', 'deprecated'));
    }
    deliverablesEl.appendChild(head);
    if (!step) {
      deliverablesEl.appendChild(el('div', 'empty-state', `no such step: ${selectedStep}`));
      return;
    }
  }

  const items = selectedStep ? all.filter((d) => d.step === selectedStep) : all;
  if (items.length === 0) {
    deliverablesEl.appendChild(
      el('div', 'empty-state', selectedStep ? 'no deliverables in this step' : 'no deliverables yet'),
    );
    return;
  }

  const groups = new Map();
  for (const d of items) {
    const key = typeof d.batch === 'number' ? d.batch : -1;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(d);
  }
  // batch 0 = newest first, then 1, 2, …; undated (-1) always last
  const keys = [...groups.keys()].sort((a, b) => (a < 0 ? 1 : b < 0 ? -1 : a - b));

  for (const key of keys) {
    const list = groups.get(key);
    list.sort((x, y) => {
      if (key < 0) return (x.step + '/' + x.path).localeCompare(y.step + '/' + y.path);
      const t = new Date(y.mtime).getTime() - new Date(x.mtime).getTime();
      return t !== 0 ? t : x.path.localeCompare(y.path);
    });
    const tint = key < 0 ? 'batch-undated' : key < BATCH_TINTS ? 'batch-' + key : 'batch-old';
    const g = el('section', 'dlv-batch ' + tint);
    g.dataset.batch = key;

    const head = el('div', 'batch-head');
    head.appendChild(el('span', 'batch-range', batchRangeLabel(list)));
    const steps = el('span', 'batch-steps');
    for (const sid of [...new Set(list.map((d) => d.step))]) steps.appendChild(stepChip(sid));
    head.appendChild(steps);
    head.appendChild(el('span', 'batch-count', `${list.length} ${list.length === 1 ? 'file' : 'files'}`));
    g.appendChild(head);

    for (const d of list) g.appendChild(deliverableRow(d));
    deliverablesEl.appendChild(g);
  }
}

// ---- file actions (reveal / open / copy) ----
function actionBtn(kind, path) {
  const b = el('button', 'act act-' + kind, kind);
  b.type = 'button';
  b.dataset.path = path;
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    fileAction(kind, path);
  });
  return b;
}

async function fileAction(kind, path) {
  if (kind === 'copy') {
    try {
      await navigator.clipboard.writeText(path);
      toast('copied: ' + path);
    } catch {
      toast('copy failed');
    }
    return;
  }
  const endpoint = kind === 'reveal' ? '/api/reveal' : '/api/open';
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workdir: workdirId, path }),
    });
    if (!res.ok) toast(kind + ' failed (' + res.status + ')');
  } catch (e) {
    toast(kind + ' failed: ' + e.message);
  }
}

// ---- step info (description, cross-workdir links, supersede) ----
function renderStepInfo(stepId) {
  stepInfoEl.replaceChildren();
  if (!stepId) {
    stepInfoEl.appendChild(el('span', 'step-info-hint', 'click a graph node for step details'));
    return;
  }
  const step = stepById.get(stepId);
  if (!step) return;
  if (step.description) stepInfoEl.appendChild(el('p', 'desc', step.description));
  for (const inp of step.inputs.filter((i) => i.crossWorkdir)) {
    const other = deriveCrossWorkdirId(inp.resolved);
    const badge = el('a', 'xwd-badge', '↗ ' + (other || 'external input'));
    badge.title = inp.resolved;
    if (other) badge.href = '/w/' + encodeURIComponent(other);
    else badge.classList.add('no-link');
    stepInfoEl.appendChild(badge);
  }
  if (step.superseded_by) {
    stepInfoEl.appendChild(el('div', 'superseded', 'superseded by ' + step.superseded_by));
  }
}

// ---- legend ----
function renderLegend() {
  legendEl.replaceChildren(); // SSE reloads re-render — never append twice
  const items = [
    ['done', 'done', 'green'],
    ['in-progress', 'in-progress', 'amber'],
    ['failed', 'failed', 'red'],
    ['abandoned', 'abandoned', 'grey dashed'],
    ['pending', 'pending', 'slate'],
  ];
  for (const [key, label, hint] of items) {
    const li = el('span', 'legend-item');
    const dot = el('span', 'legend-dot dot-' + key);
    li.appendChild(dot);
    li.appendChild(document.createTextNode(`${label} (${hint})`));
    legendEl.appendChild(li);
  }
  for (const [symbol, hint] of [
    ['≡N', 'deliverable count — click node to filter panel'],
    ['★', 'publish'],
    ['◆', 'terminal'],
    ['↗', 'cross-workdir input'],
  ]) {
    const li = el('span', 'legend-item');
    li.appendChild(el('span', 'legend-symbol', symbol));
    li.appendChild(document.createTextNode(hint));
    legendEl.appendChild(li);
  }
  const edgeLi = el('span', 'legend-item');
  edgeLi.appendChild(el('span', 'legend-edge legend-edge-dotted', '—'));
  edgeLi.appendChild(document.createTextNode('cut (copied)'));
  legendEl.appendChild(edgeLi);
  const supLi = el('span', 'legend-item');
  supLi.appendChild(el('span', 'legend-edge legend-edge-dashed', '—'));
  supLi.appendChild(document.createTextNode('superseded'));
  legendEl.appendChild(supLi);
  for (const [cls, label] of [
    ['batch-0', 'latest batch'],
    ['batch-1', '2nd batch'],
    ['batch-2', '3rd batch'],
    ['batch-old', 'older batches'],
    ['batch-undated', 'undated (missing file)'],
  ]) {
    const li = el('span', 'legend-item');
    li.appendChild(el('span', 'legend-swatch ' + cls));
    li.appendChild(document.createTextNode(label));
    legendEl.appendChild(li);
  }
}

// ---- load ----
async function load() {
  try {
    const res = await fetch('/api/workdirs/' + encodeURIComponent(workdirId));
    if (!res.ok) {
      titleEl.textContent = 'workdir not found';
      graphEl.replaceChildren(el('div', 'empty-state', 'no workdir: ' + workdirId));
      return;
    }
    data = await res.json();
    indexData();
    document.title = (data.title || data.id) + ' — workdir';
    titleEl.textContent = data.title || data.id;
    metaEl.replaceChildren();
    metaEl.appendChild(el('span', 'pill ' + data.status, data.status));
    for (const t of data.tags || []) metaEl.appendChild(el('span', 'tag', t));
    if ((data.drift || []).length) {
      metaEl.appendChild(el('div', 'drift-msg', data.drift.join('; ')));
    }

    if (typeof cytoscape !== 'undefined') {
      buildGraph();
      startProgressPulse();
    } else {
      buildSvgFallback();
    }
    renderLegend();
    const wanted = new URLSearchParams(location.search).get('step');
    selectStep(wanted && stepById.has(wanted) ? wanted : null);
  } catch (e) {
    graphEl.replaceChildren(el('div', 'empty-state', 'failed to load: ' + e.message));
  }
}

// ---- wave-4 hook surface ----
window.__workdir = {
  get workdirId() {
    return workdirId;
  },
  get cy() {
    return cy;
  },
  set cy(v) {
    cy = v;
  },
  selectStep,
  pulse: pulseStep,
  reload: load,
};

// ---- SSE liveness: pulse the active step, reload on structural events ----
const STEP_EVENTS = new Set([
  'step-created',
  'step-status',
  'superseded',
  'io-changed',
]);
let sseReloadTimer = null;
const es = new EventSource('/api/events/stream');
es.onmessage = (m) => {
  const e = JSON.parse(m.data);
  if (e.workdir !== workdirId) return;
  if (e.step && typeof pulseStep === 'function') pulseStep(e.step);
  if (STEP_EVENTS.has(e.kind)) {
    clearTimeout(sseReloadTimer);
    sseReloadTimer = setTimeout(load, 300);
  }
};

load();
