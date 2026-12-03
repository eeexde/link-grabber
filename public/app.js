const $ = (id) => document.getElementById(id);
const queue = $('queue'), logEl = $('log');
let items = [];
let current = -1;
let lastTick = { t: 0, bytes: 0 };
let extReady = false;
let job = null; // { folder, extract, moves: Promise }

const fmt = (b) => {
  if (!b) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return b.toFixed(i ? 1 : 0) + ' ' + u[i];
};

// ---- Presentation state & helpers (UI only) ----
let phase = 'idle'; // idle | running | extracting | finished | failed | stopped | interrupted
const ACTIVE = ['opening', 'downloading'];
const STATUS = {
  queued: 'Queued', opening: 'Opening', downloading: 'Downloading',
  done: 'Done', skipped: 'Skipped', error: 'Failed', stopped: 'Stopped',
};
const STATUS_ORDER = ['downloading', 'opening', 'done', 'skipped', 'error', 'stopped', 'queued'];
const PHASE_LABEL = {
  idle: 'Idle', running: 'Running', extracting: 'Extracting', finished: 'Finished',
  failed: 'Finished with errors', stopped: 'Stopped', interrupted: 'Interrupted', missing: 'Extension missing',
};
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const statusLabel = (s) => STATUS[s] || (s ? s[0].toUpperCase() + s.slice(1) : '');
const iconFor = (s) => (STATUS[s] ? s : 'queued');

function fmtSpeed(bps) {
  if (!(bps > 0)) return '–';
  return fmt(bps) + '/s';
}
function fmtDur(sec) {
  if (!isFinite(sec) || sec <= 0) return '–';
  sec = Math.round(sec);
  if (sec < 60) return `${sec} s`;
  const m = Math.round(sec / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60), mm = m % 60;
  return mm ? `${h} h ${mm} min` : `${h} h`;
}
function setPhase(p) { phase = p; updateOverview(); }
function isMissing() { return !extReady && !$('ext-banner').hidden; }

function appendLog(line) {
  logEl.textContent += line + '\n';
  logEl.scrollTop = logEl.scrollHeight;
  updateLogCount();
}

function log(msg) {
  const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
  fetch('/log', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ line }) }).catch(() => {});
  appendLog(line);
}

/** Move a finished file into the job folder; tell the extension so a later reload won't redo it. */
function queueMove(index, from) {
  if (!job) return;
  const { folder } = job;
  job.moves = job.moves.then(() => post('/move', { from, folder }))
    .then((r) => { log(`Moved → ${r.to}`); toExt({ type: 'moved', index }); })
    .catch((err) => { if (job) job.moveFailed = true; log(`Move failed for ${from}: ${err.message}`); });
}

/** Rebuild the view from the extension's saved job after a page refresh, then catch up. */
function restore(s, running) {
  items = s.items.map((it) => ({ ...it, meta: it.message, pct: ['done', 'skipped'].includes(it.status) ? 100 : 0 }));
  current = items.findIndex((it) => ['opening', 'downloading'].includes(it.status));
  logEl.textContent = '';
  s.log.forEach(appendLog);
  if (s.folder) $('folder').value = s.folder;
  if (typeof s.extract === 'boolean') $('extract').checked = s.extract;
  if (s.mode) $('mode').value = s.mode;
  job = { folder: s.folder, extract: s.extract, moves: Promise.resolve(), moveFailed: false };
  log(running ? 'Reconnected to running job.' : 'Restored last job.');
  items.forEach((it, i) => { if (it.status === 'done' && it.path && !it.moved) queueMove(i, it.path); });
  render();
  if (s.finished) finish(s.finished);
  else if (!running) finish({ interrupted: true });
}

// ---- Rendering (presentation only) ----
let rowItems = null; // the items array the rows were built for
let lastCurrent = -2;

function buildRow() {
  const li = document.createElement('li');
  li.className = 'q';
  // Static markup only; dynamic text is set via textContent below.
  li.innerHTML = '<span class="q-idx"></span><span class="q-name"></span>'
    + '<span class="q-badge"><svg class="ico" aria-hidden="true"><use href="#i-queued"></use></svg><span class="q-status"></span></span>'
    + '<div class="q-bar" aria-hidden="true"><i></i></div><span class="q-meta"></span>';
  return li;
}

function render() {
  if (!items.length) {
    queue.innerHTML = '<li class="empty">Nothing queued. Paste links and press Start.</li>';
    rowItems = items;
  } else if (rowItems !== items || queue.children.length !== items.length) {
    queue.textContent = '';
    for (let i = 0; i < items.length; i++) queue.appendChild(buildRow());
    rowItems = items;
    lastCurrent = -2;
  }
  items.forEach((it, i) => {
    const li = queue.children[i];
    if (!li) return;
    const s = it.status || 'queued';
    if (li.dataset.s !== s) {
      li.dataset.s = s;
      li.querySelector('use').setAttribute('href', '#i-' + iconFor(s));
      li.querySelector('.q-status').textContent = statusLabel(s);
    }
    const isCur = i === current && ACTIVE.includes(s);
    li.classList.toggle('is-current', isCur);
    if (isCur) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
    li.querySelector('.q-idx').textContent = String(i + 1);
    const name = li.querySelector('.q-name');
    name.textContent = it.name || it.link;
    name.title = it.link || '';
    li.querySelector('.q-bar > i').style.width = `${Math.max(0, Math.min(100, it.pct || 0))}%`;
    li.querySelector('.q-meta').textContent = it.meta || '';
  });

  // Keep the active row in view inside the scrolling queue, without moving the page.
  if (current !== lastCurrent && current >= 0 && queue.children[current]) {
    const li = queue.children[current];
    const top = li.offsetTop - queue.offsetTop, bottom = top + li.offsetHeight;
    if (top < queue.scrollTop || bottom > queue.scrollTop + queue.clientHeight) {
      queue.scrollTop = Math.max(0, top - queue.clientHeight / 3);
    }
    lastCurrent = current;
  }

  const done = items.filter((i) => ['done', 'skipped'].includes(i.status)).length;
  $('summary').textContent = items.length
    ? `${done} of ${plural(items.length, 'file')} downloaded`
    : 'Nothing downloading';
  $('queue-note').textContent = items.length ? plural(items.length, 'file') : '';
  updateOverview();
}

let stripItems = null;
function renderStrip() {
  const strip = $('strip');
  if (stripItems !== items || strip.children.length !== items.length) {
    strip.textContent = '';
    for (let i = 0; i < items.length; i++) {
      const seg = document.createElement('span');
      seg.className = 'seg';
      seg.appendChild(document.createElement('i'));
      strip.appendChild(seg);
    }
    stripItems = items;
  }
  items.forEach((it, i) => {
    const seg = strip.children[i];
    const s = it.status || 'queued';
    seg.dataset.s = s;
    seg.classList.toggle('is-current', i === current && ACTIVE.includes(s));
    seg.firstChild.style.width = `${ACTIVE.includes(s) || s === 'stopped' ? Math.min(100, it.pct || 0) : 0}%`;
  });
}

function renderCounts() {
  const el = $('counts');
  el.textContent = '';
  if (!items.length) return;
  const tally = {};
  for (const it of items) { const s = it.status || 'queued'; tally[s] = (tally[s] || 0) + 1; }
  const keys = Object.keys(tally).sort((a, b) => {
    const ia = STATUS_ORDER.indexOf(a), ib = STATUS_ORDER.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  for (const s of keys) {
    const li = document.createElement('li');
    li.style.setProperty('--dot', `var(--k-${STATUS[s] ? s : 'queued'})`);
    const b = document.createElement('b');
    b.textContent = String(tally[s]);
    li.append(b, ' ' + statusLabel(s).toLowerCase());
    el.appendChild(li);
  }
}

function updateOverview() {
  const app = $('app');
  const missing = isMissing();
  const shown = missing && phase === 'idle' ? 'missing' : phase;
  app.dataset.phase = shown;
  const chip = $('state');
  if (chip.dataset.state !== shown) {
    chip.dataset.state = shown;
    $('state-text').textContent = PHASE_LABEL[shown] || shown;
  }

  renderStrip();
  renderCounts();

  // Aggregate bytes and an estimate for the whole batch (parts are usually equal size).
  let got = 0, known = 0, knownCount = 0;
  for (const it of items) {
    if (it.total > 0) { known += it.total; knownCount++; }
    if (it.status === 'done' || it.status === 'skipped') got += it.total || 0;
    else got += it.received || 0;
  }
  const avg = knownCount ? known / knownCount : 0;
  const cur = items[current];
  const running = phase === 'running';
  const speed = cur && cur.speedAvg > 0 ? cur.speedAvg : 0;

  let totals = '';
  if (got > 0) totals = `${fmt(got)} received`;
  if (running && avg && speed) {
    let remaining = 0;
    items.forEach((it, i) => {
      if (['done', 'skipped', 'error'].includes(it.status)) return;
      if (i === current && it.total > 0) remaining += Math.max(0, it.total - (it.received || 0));
      else if (it.status === 'queued' || i === current) remaining += it.total > 0 ? it.total : avg;
    });
    if (remaining > 0) totals += `${totals ? ', ' : ''}about ${fmtDur(remaining / speed)} for the rest`;
  }
  $('totals').textContent = totals;

  // Current file block
  const hero = $('hero');
  const label = $('now-label'), name = $('now-name');
  const bar = $('now-bar');
  const failed = items.filter((i) => i.status === 'error').length;
  let mode = 'message';
  if (running && cur && ACTIVE.includes(cur.status)) {
    mode = 'live';
    label.textContent = `${cur.status === 'opening' ? 'Opening' : 'Downloading'} file ${current + 1} of ${items.length}`;
    name.textContent = cur.name || cur.link;
    const pct = Math.max(0, Math.min(100, cur.pct || 0));
    $('now-speed').textContent = cur.status === 'opening' ? 'Starting' : fmtSpeed(speed);
    const left = cur.total > 0 && speed > 0 ? (cur.total - (cur.received || 0)) / speed : NaN;
    $('now-eta').textContent = fmtDur(left);
    $('now-pct').textContent = cur.total > 0 ? `${Math.floor(pct)}%` : '–';
    $('now-bytes').textContent = cur.received
      ? `${fmt(cur.received)} of ${cur.total > 0 ? fmt(cur.total) : 'unknown size'}`
      : 'Waiting for data';
    bar.firstElementChild.style.width = pct + '%';
    bar.setAttribute('aria-valuenow', String(Math.floor(pct)));
  } else if (running) {
    label.textContent = 'Working';
    name.textContent = items.length ? 'Preparing the next file…' : 'Preparing links…';
  } else if (phase === 'extracting') {
    label.textContent = 'All downloads done';
    name.textContent = 'Extracting archives… progress appears in the log.';
  } else if (phase === 'finished') {
    label.textContent = 'Batch complete';
    name.textContent = items.length ? `All ${plural(items.length, 'file')} saved to ${$('folder').value}.` : 'Done.';
  } else if (phase === 'failed') {
    label.textContent = `${plural(failed || 1, 'download')} failed`;
    name.textContent = 'Press Start to try again. Finished files are skipped.';
  } else if (phase === 'stopped' || phase === 'interrupted') {
    label.textContent = phase === 'stopped' ? 'Stopped' : 'Interrupted';
    name.textContent = 'Press Start to resume. Finished files are skipped.';
  } else if (missing) {
    label.textContent = 'Not connected';
    name.textContent = 'Add the Edge helper to start downloading.';
  } else {
    label.textContent = 'Ready';
    name.textContent = 'Paste links, choose a folder, and press Start. Each file downloads in turn and its progress shows here.';
  }
  hero.dataset.mode = mode;

  // Tab title doubles as a progress readout while the window is in the background.
  if (running && cur && cur.total > 0) document.title = `${Math.floor(cur.pct || 0)}% · ${current + 1}/${items.length} – Link Grabber`;
  else if (phase === 'finished') document.title = 'Done – Link Grabber';
  else document.title = 'Link Grabber';
}

function setRunning(on) {
  $('start').disabled = on || !extReady; $('stop').disabled = !on;
  if (on) { if (phase !== 'extracting') phase = 'running'; } else if (phase === 'running') phase = 'idle';
  $('links').readOnly = on;
  updateOverview();
}

async function post(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

// ---- Extension bridge ----
const toExt = (msg) => window.postMessage({ __lg: 'page', ...msg }, location.origin);

window.addEventListener('message', (m) => {
  if (m.source !== window || m.data?.__lg !== 'ext') return;
  const e = m.data;
  if (e.type === 'hello') {
    const first = !extReady;
    extReady = true; $('ext-banner').hidden = true;
    if (first) {
      log('Edge extension connected. Ready.');
      if (e.snapshot && !job) restore(e.snapshot, e.running);
    }
    setRunning(e.running || !!job);
    $('summary').textContent ||= 'Extension connected';
    return;
  }
  if (e.type === 'start') {
    log(`Started ${e.count} link(s) in Edge (${$('mode').value})`);
  } else if (e.type === 'item') {
    const it = items[e.index]; if (!it) return;
    current = e.index; lastTick = { t: 0, bytes: 0 };
    Object.assign(it, { status: e.status, name: e.name || it.name });
    if (e.status === 'done' || e.status === 'skipped') it.pct = 100;
    if (e.message) { it.meta = e.message; log(`#${e.index + 1} ${e.status}: ${e.message}`); }
    else log(`#${e.index + 1} ${e.status}${it.name ? ' ' + it.name : ''}`);
    if (e.status === 'done' && e.path) queueMove(e.index, e.path);
  } else if (e.type === 'progress') {
    const it = items[current]; if (!it) return;
    const now = Date.now();
    if (now - lastTick.t < 900) return;
    const speed = lastTick.t ? (e.received - lastTick.bytes) / ((now - lastTick.t) / 1000) : 0;
    lastTick = { t: now, bytes: e.received };
    it.pct = e.total > 0 ? (e.received / e.total) * 100 : 0;
    // Presentation fields for the overview (smoothed speed keeps the big number calm).
    it.received = e.received; it.total = e.total; it.speed = speed;
    if (speed > 0) it.speedAvg = it.speedAvg ? it.speedAvg * 0.75 + speed * 0.25 : speed;
    it.meta = `${fmt(e.received)} / ${e.total > 0 ? fmt(e.total) : '?'}` + (speed > 0 ? ` · ${fmt(speed)}/s` : '');
  } else if (e.type === 'log') {
    log(e.message);
  } else if (e.type === 'finished') {
    finish(e);
  }
  render();
});

async function finish({ stopped, failed, interrupted }) {
  const j = job; if (!j) return setRunning(false);
  await j.moves;
  if (interrupted) { log('Previous job was interrupted (browser closed?). Press Start to resume; finished files are skipped.'); setPhase('interrupted'); }
  else if (stopped) { log('Stopped by user.'); setPhase('stopped'); }
  else if (failed || j.moveFailed) { log(`${failed} download(s) failed — skipping extraction. Press Start again; finished files are skipped.`); setPhase('failed'); }
  else if (j.extract) {
    log('All downloads done. Extracting…');
    setPhase('extracting');
    try { await post('/extract', { folder: j.folder }); } catch (err) { log('Extract error: ' + err.message); }
    setPhase('finished');
  } else setPhase('finished');
  job = null; setRunning(false); log('Finished.');
  toExt({ type: 'ack' }); // post-processing done; extension can drop its saved job
}

// Extraction progress from the server.
new EventSource('/events').onmessage = (m) => {
  const e = JSON.parse(m.data);
  if (e.type === 'extract') log(`Extract ${e.status}: ${e.file || ''}${e.outDir ? ' → ' + e.outDir : ''}${e.message ? ' — ' + e.message : ''}`);
};

// Handshake: the extension's first hello can arrive before this script loads, so keep pinging.
let pings = 0;
const pinger = setInterval(() => {
  if (extReady) return clearInterval(pinger);
  toExt({ type: 'ping' });
  if (++pings === 3) { $('ext-banner').hidden = false; setRunning(false); }
}, 500);
toExt({ type: 'ping' });

// ---- Controls ----
function showFormMsg(text) {
  const el = $('form-msg');
  el.textContent = text || '';
  el.hidden = !text;
}

$('start').onclick = async () => {
  showFormMsg('');
  if (!extReady) return log('Extension not connected.');
  logEl.textContent = '';
  updateLogCount();
  try {
    const { folder, items: prepared } = await post('/prepare', { links: $('links').value, folder: $('folder').value });
    items = prepared.map((p) => ({ ...p, status: 'queued' }));
    job = { folder, extract: $('extract').checked, moves: Promise.resolve(), moveFailed: false };
    setRunning(true); render();
    log(`Saving to ${folder}`);
    toExt({ type: 'start', items: prepared, mode: $('mode').value, folder, extract: job.extract });
  } catch (err) {
    log('Error: ' + err.message);
    showFormMsg(err.message);
  }
};
$('stop').onclick = () => toExt({ type: 'stop' });

try { const saved = localStorage.getItem('folder'); if (saved) $('folder').value = saved; } catch {}
$('folder').onchange = () => { try { localStorage.setItem('folder', $('folder').value); } catch {} };

$('browse').onclick = async () => {
  const btn = $('browse');
  btn.disabled = true; btn.textContent = 'Picking…';
  try {
    const { folder } = await post('/pick-folder', { current: $('folder').value });
    if (folder) { $('folder').value = folder; $('folder').onchange(); }
  } catch (err) {
    log('Folder picker error: ' + err.message);
  } finally {
    btn.disabled = false; btn.textContent = 'Browse…';
  }
};

// ---- Pure UI additions ----

// Live link count as the user types.
function updateLinkCount() {
  const lines = $('links').value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const el = $('link-count');
  el.textContent = lines.length ? plural(lines.length, 'link') : 'One per line';
  el.classList.toggle('has-links', lines.length > 0);
}
$('links').addEventListener('input', updateLinkCount);
updateLinkCount();

// Ctrl+Enter (or Cmd+Enter) starts the batch.
document.addEventListener('keydown', (ev) => {
  if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
    ev.preventDefault();
    if (!$('start').disabled) $('start').click();
  }
});

// Log tools: line count, copy, clear, collapse.
function updateLogCount() {
  const n = logEl.textContent ? logEl.textContent.split('\n').filter(Boolean).length : 0;
  $('log-count').textContent = n ? plural(n, 'entry', 'entries') : '';
}

let copyTimer = 0;
$('log-copy').onclick = async () => {
  const btn = $('log-copy'), txt = $('log-copy-text');
  try {
    await navigator.clipboard.writeText(logEl.textContent);
    txt.textContent = 'Copied';
  } catch {
    // Fallback: select the log so the user can copy manually.
    const r = document.createRange(); r.selectNodeContents(logEl);
    const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
    txt.textContent = 'Selected';
  }
  btn.classList.add('is-done');
  clearTimeout(copyTimer);
  copyTimer = setTimeout(() => { txt.textContent = 'Copy'; btn.classList.remove('is-done'); }, 1600);
};
$('log-clear').onclick = () => { logEl.textContent = ''; updateLogCount(); };

function setLogOpen(open) {
  $('log-toggle').setAttribute('aria-expanded', String(open));
  $('log-wrap').hidden = !open;
  $('log-toggle').closest('.log-panel').classList.toggle('is-collapsed', !open);
  if (open) logEl.scrollTop = logEl.scrollHeight;
}
$('log-toggle').onclick = () => {
  const open = $('log-toggle').getAttribute('aria-expanded') !== 'true';
  setLogOpen(open);
  try { localStorage.setItem('logOpen', open ? '1' : '0'); } catch {}
};
try { if (localStorage.getItem('logOpen') === '0') setLogOpen(false); } catch {}

$('reload').onclick = () => location.reload();

render();
