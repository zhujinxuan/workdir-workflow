const board = document.getElementById('board');
const fTag = document.getElementById('f-tag');
const fQ = document.getElementById('f-q');
const fSince = document.getElementById('f-since');

let all = [];

async function load() {
  try {
    const res = await fetch('/api/workdirs');
    all = await res.json();
    render();
  } catch (e) {
    board.replaceChildren(el('p', 'empty', 'failed to load: ' + e.message));
  }
}

function matches(wd) {
  const tag = fTag.value.trim();
  if (tag && !(wd.tags || []).includes(tag)) return false;

  const q = fQ.value.trim().toLowerCase();
  if (q) {
    const hay = [wd.id, wd.title, ...(wd.tags || [])].join('\n').toLowerCase();
    if (!hay.includes(q)) return false;
  }

  if (fSince.value) {
    const cutoff = new Date(fSince.value + 'T00:00:00Z').getTime();
    if (!wd.lastActivity || new Date(wd.lastActivity).getTime() < cutoff) return false;
  }
  return true;
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function rel(iso) {
  const ms = Date.now() - new Date(iso).getTime();
  const day = 86400000;
  if (ms < 0) return iso.slice(0, 10);
  if (ms < day) return 'today';
  const days = Math.floor(ms / day);
  if (days < 30) return days + 'd ago';
  const months = Math.floor(days / 30);
  if (months < 12) return months + 'mo ago';
  return Math.floor(months / 12) + 'y ago';
}

function card(wd) {
  const drifted = (wd.drift || []).length > 0;
  const c = el('article', 'card' + (drifted ? ' drift' : ''));
  c.addEventListener('click', () => {
    location.href = '/w/' + encodeURIComponent(wd.id);
  });

  const head = el('div', 'card-head');
  head.appendChild(el('h2', 'title', wd.title || wd.id));
  head.appendChild(el('span', 'pill ' + wd.status, wd.status));
  if (wd.project) head.appendChild(el('span', 'tag project', wd.project));
  if (wd.format && wd.format !== 'v2' && wd.format !== 'v3' && wd.format !== 'unknown') {
    head.appendChild(el('span', 'pill legacy', wd.format));
  }
  c.appendChild(head);

  c.appendChild(el('div', 'steps', `${wd.stepsDone}/${wd.stepsTotal} steps done`));
  c.appendChild(el('div', 'activity', wd.lastActivity ? 'last ' + rel(wd.lastActivity) : 'no activity'));

  const tags = el('div', 'tags');
  for (const t of wd.tags || []) tags.appendChild(el('span', 'tag', t));
  c.appendChild(tags);

  if (drifted) c.appendChild(el('div', 'drift-msg', wd.drift.join('; ')));
  return c;
}

function render() {
  const items = all.filter(matches).sort((a, b) =>
    (a.project ?? '~').localeCompare(b.project ?? '~') || a.id.localeCompare(b.id));
  board.replaceChildren();
  if (items.length === 0) {
    board.appendChild(el('p', 'empty', 'no workdirs match'));
    return;
  }
  for (const wd of items) board.appendChild(card(wd));
}

for (const input of [fTag, fQ, fSince]) input.addEventListener('input', render);
load();

// ---- events sidebar + SSE liveness ----

const eventsList = document.getElementById('events-list');

function eventLine(e) {
  const li = el('li', 'event');
  const when = e.ts ? e.ts.slice(0, 16).replace('T', ' ') : '';
  li.appendChild(el('span', 'event-kind', e.kind));
  li.appendChild(
    el('span', 'event-what', `${when} · ${e.workdir}${e.step ? ' · ' + e.step : ''}${e.detail ? ' — ' + e.detail : ''}`),
  );
  return li;
}

function prependEvent(e) {
  eventsList.prepend(eventLine(e));
  while (eventsList.children.length > 30) eventsList.lastChild.remove();
}

let reloadTimer = null;
function scheduleReload() {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(load, 300);
}

const es = new EventSource('/api/events/stream');
es.onmessage = (m) => {
  const e = JSON.parse(m.data);
  prependEvent(e);
  scheduleReload(); // card status/activity may have changed
};
