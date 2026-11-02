const feed = document.getElementById('feed');
const fKind = document.getElementById('f-kind');
const fSince = document.getElementById('f-since');
const fWorkdir = document.getElementById('f-workdir');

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

async function teleport(path, d) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: d.abs }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || ('HTTP ' + res.status));
  }
}

function statusFor(row) {
  let status = row.querySelector('.status');
  if (!status) {
    status = el('span', 'status');
    row.appendChild(status);
  }
  return status;
}

function bindButton(btn, fn) {
  btn.addEventListener('click', async () => {
    const prev = btn.textContent;
    btn.disabled = true;
    btn.textContent = '…';
    try {
      await fn();
    } catch (e) {
      const status = statusFor(btn.closest('.row'));
      status.textContent = 'failed: ' + e.message;
      setTimeout(() => { if (status.parentNode) status.remove(); }, 2500);
    } finally {
      btn.disabled = false;
      btn.textContent = prev;
    }
  });
}

function row(d) {
  const r = el('article', 'row');
  r.appendChild(el('span', 'kind ' + d.kind, d.kind));
  if (d.terminal) r.appendChild(el('span', 'term', 'terminal'));
  r.appendChild(el('div', 'path', d.path));
  r.appendChild(el('div', 'meta', d.workdir + ' · ' + d.step + ' · ' + rel(d.ts)));

  const actions = el('div', 'actions');
  const reveal = el('button', null, 'reveal');
  const open = el('button', null, 'open');
  const copy = el('button', null, 'copy path');
  bindButton(reveal, () => teleport('/api/reveal', d));
  bindButton(open, () => teleport('/api/open', d));
  bindButton(copy, async () => {
    await navigator.clipboard.writeText(d.abs);
    const status = statusFor(r);
    status.textContent = 'copied';
    setTimeout(() => { if (status.parentNode) status.remove(); }, 1500);
  });
  actions.append(reveal, open, copy);
  r.appendChild(actions);
  return r;
}

function render(items) {
  feed.replaceChildren();
  if (!Array.isArray(items) || items.length === 0) {
    feed.appendChild(el('p', 'empty', 'no deliverables match'));
    return;
  }
  for (const d of items) feed.appendChild(row(d));
}

async function load() {
  const params = new URLSearchParams();
  if (fKind.value) params.set('kind', fKind.value);
  if (fSince.value) params.set('since', fSince.value);
  if (fWorkdir.value.trim()) params.set('workdir', fWorkdir.value.trim());
  const qs = params.toString();
  try {
    const res = await fetch('/api/deliverables' + (qs ? '?' + qs : ''));
    render(await res.json());
  } catch (e) {
    feed.replaceChildren(el('p', 'empty', 'failed to load: ' + e.message));
  }
}

for (const input of [fKind, fSince, fWorkdir]) input.addEventListener('input', load);
load();
