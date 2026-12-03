const $ = (id) => document.getElementById(id);
const queue = $('queue'), logEl = $('log');
let items = [];
let current = -1;
let lastTick = { t: 0, bytes: 0 };
let extReady = false;
let job = null; // { folder, extract, moves: Promise }
let attention = null; // { index, message } while a captcha waits for a person

// Remote mode: this page was opened on a phone via the QR code. It mirrors the desktop page's state
// (relayed by the server) and sends Start/Stop as commands; the desktop page does the real work.
const REMOTE = !['localhost', '127.0.0.1'].includes(location.hostname);
let token = '';
let hostOnline = false;
if (REMOTE) {
  const m = location.hash.match(/t=([0-9a-f]{64})/);
  try {
    if (m) localStorage.setItem('lgToken', m[1]);
    token = m ? m[1] : localStorage.getItem('lgToken') || '';
  } catch { token = m ? m[1] : ''; }
  if (m) history.replaceState(null, '', location.pathname); // keep the token out of the address bar
}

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
  publishState();
}

function log(msg) {
  const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
  if (!REMOTE) fetch('/log', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ line }) }).catch(() => {});
  appendLog(line);
}

// Folders used for desktop-started batches: the only ones a phone may choose.
function recentFolders() {
  try { const l = JSON.parse(localStorage.getItem('recentFolders')); return Array.isArray(l) ? l : []; } catch { return []; }
}
function rememberFolder(f) {
  const l = [f, ...recentFolders().filter((x) => x !== f)].slice(0, 8);
  try { localStorage.setItem('recentFolders', JSON.stringify(l)); } catch {}
}

// ---- Phone mirror (desktop side) ----
// Push a compact copy of the dashboard to the server, at most twice a second, for phones to render.
let pubTimer = 0;
function publishState() {
  if (REMOTE || pubTimer) return;
  pubTimer = setTimeout(() => {
    pubTimer = 0;
    const s = {
      phase, current, attention, extReady, missing: isMissing(),
      running: !$('stop').disabled,
      links: $('links').value, folder: $('folder').value, extract: $('extract').checked, mode: $('mode').value,
      folders: [...new Set([$('folder').value, ...recentFolders()])],
      items: items.map(({ link, name, status, pct, meta, received, total, speedAvg }) =>
        ({ link, name, status, pct, meta, received, total, speedAvg })),
      log: logEl.textContent.split('\n').filter(Boolean).slice(-300),
    };
    fetch('/state', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(s) }).catch(() => {});
  }, 500);
}

function setAttention(a) {
  attention = a && a.message ? { index: a.index, message: a.message } : null;
  $('attention').hidden = !attention;
  if (attention) $('attention-msg').textContent = attention.message;
  if (REMOTE) alerts.attention(attention);
  publishState();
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
  if (attention) document.title = '⚠ Captcha needs you – Link Grabber';
  else if (running && cur && cur.total > 0) document.title = `${Math.floor(cur.pct || 0)}% · ${current + 1}/${items.length} – Link Grabber`;
  else if (phase === 'finished') document.title = 'Done – Link Grabber';
  else document.title = 'Link Grabber';
  publishState();
}

function setRunning(on) {
  $('start').disabled = on || !extReady || (REMOTE && !hostOnline); $('stop').disabled = !on;
  if (on) { if (phase !== 'extracting') phase = 'running'; } else if (phase === 'running') phase = 'idle';
  $('links').readOnly = on;
  updateOverview();
}

async function post(url, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (REMOTE) headers['X-LG-Token'] = token;
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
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
    setAttention(e.attention);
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
  } else if (e.type === 'attention') {
    setAttention(e);
  } else if (e.type === 'finished') {
    setAttention(null);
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

/** A command relayed from the phone. Runs through the same buttons a desktop user would press. */
function runRemote(cmd) {
  if (cmd.type === 'stop') {
    if (!$('stop').disabled) { log('Stop pressed on phone.'); $('stop').click(); }
  } else if (cmd.type === 'start') {
    if ($('start').disabled) return log('Phone asked to start, but a job is running or the extension is not connected.');
    // The phone may only save into folders chosen on this PC: an arbitrary path from the LAN could
    // drop a downloaded file somewhere it runs (e.g. the Startup folder).
    if (cmd.folder && ![$('folder').value, ...recentFolders()].includes(cmd.folder)) {
      return log(`Phone asked to save to "${cmd.folder}". Choose that folder once on this PC first; the phone can then pick it.`);
    }
    $('links').value = cmd.links;
    $('folder').value = cmd.folder || $('folder').value;
    $('folder').onchange();
    $('extract').checked = cmd.extract;
    $('mode').value = cmd.mode;
    updateLinkCount();
    $('start').click();
    log('Started from phone.');
  }
}

if (!REMOTE) {
  // Extraction progress and phone commands from the server. This stream is also how the server knows
  // the desktop is online for phones, so it must never stay dead: EventSource gives up for good on
  // some failures, and a tab the browser froze (Edge sleeping tabs) loses it silently. Rebuild it.
  let events = null, retry = 0;
  const connectEvents = () => {
    clearTimeout(retry);
    events?.close();
    events = new EventSource('/events');
    events.onopen = () => publishState(); // server restarted: give it the current state again
    events.onmessage = (m) => {
      const e = JSON.parse(m.data);
      if (e.type === 'extract') log(`Extract ${e.status}: ${e.file || ''}${e.outDir ? ' → ' + e.outDir : ''}${e.message ? ' — ' + e.message : ''}`);
      else if (e.type === 'remote') runRemote(e.cmd);
    };
    events.onerror = () => {
      if (events.readyState === EventSource.CLOSED) retry = setTimeout(connectEvents, 2000);
    };
  };
  connectEvents();
  // Woken from a frozen/sleeping state, or brought back to the front: make sure the stream is alive.
  document.addEventListener('resume', connectEvents);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && events.readyState === EventSource.CLOSED) connectEvents();
  });

  // Handshake: the extension's first hello can arrive before this script loads, so keep pinging.
  let pings = 0;
  const pinger = setInterval(() => {
    if (extReady) return clearInterval(pinger);
    toExt({ type: 'ping' });
    if (++pings === 3) { $('ext-banner').hidden = false; setRunning(false); }
  }, 500);
  toExt({ type: 'ping' });
}

// ---- Phone side: mirror the desktop ----
let formTouched = false; // phone user is composing a batch; don't overwrite their typing

/** Copy desktop state into this page's model, reusing objects so rows aren't rebuilt every tick. */
function applyRemote({ state: s, hostOnline: online }) {
  hostOnline = online;
  $('remote-banner').hidden = online;
  if (!online || !s) {
    extReady = false;
    $('ext-banner').hidden = true;
    setAttention(null);
    setRunning(false);
    return render();
  }
  extReady = s.extReady;
  $('ext-banner').hidden = !s.missing;

  const sameRows = items.length === s.items.length && items.every((it, i) => it.link === s.items[i].link);
  if (sameRows) s.items.forEach((it, i) => Object.assign(items[i], it));
  else items = s.items;
  current = s.current;

  const prev = phase;
  phase = s.phase;
  if (prev !== phase && ['running', 'extracting'].includes(prev) && ['finished', 'failed'].includes(phase)) {
    alerts.chime();
  }
  setAttention(s.attention);

  const text = s.log.length ? s.log.join('\n') + '\n' : '';
  if (logEl.textContent !== text) {
    const atBottom = logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 8;
    logEl.textContent = text;
    if (atBottom) logEl.scrollTop = logEl.scrollHeight;
    updateLogCount();
  }

  const list = $('folder-list');
  const opts = s.folders || [];
  if (list.children.length !== opts.length || opts.some((f, i) => list.children[i].value !== f)) {
    list.replaceChildren(...opts.map((f) => Object.assign(document.createElement('option'), { value: f })));
  }

  if (s.running) formTouched = false;
  if (!formTouched) {
    $('links').value = s.links;
    $('folder').value = s.folder;
    $('extract').checked = s.extract;
    $('mode').value = s.mode;
    updateLinkCount();
  }
  setRunning(s.running);
  render();
}

if (REMOTE) {
  document.body.classList.add('is-remote');
  $('tagline').textContent = 'Controlling the downloads on your desktop.';
  $('remote-banner').hidden = false;
  $('alerts-bar').hidden = !token;
  if (!token) $('remote-msg').textContent = 'This page needs the QR code from the desktop. Open Link Grabber on the desktop, press "Open on phone", and scan the code.';
  else new EventSource('/remote/events?t=' + token).onmessage = (m) => applyRemote(JSON.parse(m.data));
  for (const id of ['links', 'folder', 'extract', 'mode']) $(id).addEventListener('input', () => { formTouched = true; });
}

// ---- Controls ----
function showFormMsg(text) {
  const el = $('form-msg');
  el.textContent = text || '';
  el.hidden = !text;
}

$('start').onclick = async () => {
  showFormMsg('');
  if (REMOTE) {
    try {
      await post('/remote/cmd', {
        type: 'start', links: $('links').value, folder: $('folder').value,
        extract: $('extract').checked, mode: $('mode').value,
      });
      formTouched = false;
      $('start').disabled = true; // re-enabled by the next state update if the desktop refused
    } catch (err) { showFormMsg(err.message); }
    return;
  }
  if (!extReady) return log('Extension not connected.');
  logEl.textContent = '';
  updateLogCount();
  try {
    const { folder, items: prepared } = await post('/prepare', { links: $('links').value, folder: $('folder').value });
    items = prepared.map((p) => ({ ...p, status: 'queued' }));
    rememberFolder(folder);
    job = { folder, extract: $('extract').checked, moves: Promise.resolve(), moveFailed: false };
    setRunning(true); render();
    log(`Saving to ${folder}`);
    toExt({ type: 'start', items: prepared, mode: $('mode').value, folder, extract: job.extract });
  } catch (err) {
    log('Error: ' + err.message);
    showFormMsg(err.message);
  }
};
$('stop').onclick = () => {
  if (REMOTE) post('/remote/cmd', { type: 'stop' }).catch((err) => showFormMsg(err.message));
  else toExt({ type: 'stop' });
};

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

// ---- Phone alerts ----
// Plain-http pages can't use notifications or wake locks, so the phone page alerts with sound
// and vibration. Browsers only allow sound after a tap, hence the "Turn on alerts" button. A
// near-silent loop keeps playing afterwards so the phone doesn't freeze the page when the screen locks.

/** Build a mono 16-bit WAV as a blob URL; sample(t) returns -1..1. */
function makeWav(seconds, sample, rate = 16000) {
  const n = Math.floor(seconds * rate);
  const buf = new DataView(new ArrayBuffer(44 + n * 2));
  const str = (o, s) => [...s].forEach((c, i) => buf.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF'); buf.setUint32(4, 36 + n * 2, true); str(8, 'WAVEfmt ');
  buf.setUint32(16, 16, true); buf.setUint16(20, 1, true); buf.setUint16(22, 1, true);
  buf.setUint32(24, rate, true); buf.setUint32(28, rate * 2, true); buf.setUint16(32, 2, true); buf.setUint16(34, 16, true);
  str(36, 'data'); buf.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) buf.setInt16(44 + i * 2, Math.max(-1, Math.min(1, sample(i / rate))) * 32767, true);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}
const tone = (t, hz, a, b) => (t >= a && t < b ? Math.sin(2 * Math.PI * hz * t) * Math.min(1, (t - a) * 200, (b - t) * 200) : 0);

const alerts = (() => {
  let ready = false, starting = false, silenced = null, buzz = 0, testing = false, testTimer = 0;
  let current = null;
  let keepAlive, alarm, chime;
  const VIBRATE = [400, 200, 400, 1000];
  const text = $('alerts-text'), btn = $('alerts-on');
  const setBar = (msg, label) => { text.textContent = msg; btn.textContent = label; };

  function unlock() {
    if (ready || starting) return;
    starting = true;
    // 20 Hz at -46 dB: below what phone speakers reproduce and far under hearing threshold, but not
    // digital silence, so the browser treats the page as playing audio and keeps it running.
    keepAlive = new Audio(makeWav(2, (t) => Math.sin(2 * Math.PI * 20 * t) * 0.005));
    keepAlive.loop = true;
    // The alarm loops from now on, muted; ringing only unmutes it. Phones often refuse to *start*
    // playback from a background or locked page, but changing `muted` on playing audio always works.
    alarm = new Audio(makeWav(2, (t) => 0.8 * (tone(t, 880, 0, 0.25) + tone(t, 1175, 0.35, 0.6))));
    alarm.loop = true;
    alarm.muted = true;
    chime = new Audio(makeWav(0.9, (t) => 0.6 * (tone(t, 660, 0, 0.3) + tone(t, 990, 0.3, 0.9) * Math.exp(-(t - 0.3) * 4))));
    // All play() calls happen synchronously inside the tap: iPhone only allows sound started there.
    // The chime is audible on purpose, so the user hears that alerts work.
    const started = [keepAlive.play(), alarm.play(), chime.play()];
    try {
      if ('mediaSession' in navigator) navigator.mediaSession.metadata = new MediaMetadata({ title: 'Link Grabber', artist: 'Watching for captchas' });
    } catch {}
    navigator.vibrate?.(150);
    Promise.all(started).then(() => {
      ready = true;
      try { localStorage.setItem('alertsOn', '1'); } catch {}
      setBar('Alerts on. Keep this page open with the volume up. Vibration works only while the page is on screen.', 'Test alarm');
      update(); // a captcha may already be waiting
    }, (err) => {
      for (const a of [keepAlive, alarm, chime]) a.pause();
      setBar(`The phone blocked sound (${err.name}). Turn up the volume, allow sound for this site in the browser settings, then tap again.`, 'Try again');
    }).finally(() => { starting = false; });
  }

  function test() {
    testing = true;
    update();
    clearTimeout(testTimer);
    testTimer = setTimeout(() => { testing = false; update(); }, 3000);
  }

  function update() {
    const captcha = !!current && current.index !== silenced;
    $('attention-silence').hidden = !captcha;
    if (!ready) return;
    const ringing = captcha || testing;
    if (ringing && alarm.paused) alarm.play().catch(() => {}); // phone paused it; works when on screen
    if (ringing && alarm.muted) alarm.currentTime = 0; // start each ring at the first beep
    alarm.muted = !ringing;
    if (ringing && !buzz) {
      navigator.vibrate?.(VIBRATE);
      buzz = setInterval(() => navigator.vibrate?.(VIBRATE), 2000);
    } else if (!ringing && buzz) {
      clearInterval(buzz); buzz = 0; navigator.vibrate?.(0);
    }
  }

  btn.onclick = () => (ready ? test() : unlock());
  $('attention-silence').onclick = () => { silenced = current?.index ?? null; update(); };

  // Sound permission ends with every page load. If alerts were on before, any tap turns them back on.
  let wasOn = false;
  try { wasOn = localStorage.getItem('alertsOn') === '1'; } catch {}
  if (wasOn) setBar('Tap anywhere to turn alerts back on. Phones need one tap after every page load.', 'Turn on alerts');
  if (wasOn) document.addEventListener('click', unlock, { capture: true, once: true });

  // Coming back to the page restarts audio the phone may have paused while it was in the background.
  document.addEventListener('visibilitychange', () => {
    if (!ready || document.visibilityState !== 'visible') return;
    keepAlive.play().catch(() => {});
    alarm.play().catch(() => {});
    update();
  });

  return {
    attention(a) {
      if (!a) silenced = null; // next captcha rings again
      current = a;
      update();
    },
    chime() { if (ready) { chime.currentTime = 0; chime.play().catch(() => {}); navigator.vibrate?.([150, 100, 150]); } },
  };
})();

// ---- Open on phone (desktop) ----
$('phone-btn').onclick = async () => {
  const panel = $('phone-panel');
  const open = panel.hidden;
  panel.hidden = !open;
  $('phone-btn').setAttribute('aria-expanded', String(open));
  if (!open) return;
  $('phone-qr').textContent = '';
  $('phone-url').textContent = 'Loading…';
  $('phone-ts').hidden = true;
  try {
    const r = await fetch('/phone-link').then((x) => x.json());
    // SVGs below are generated by our own server from its IP and token.
    if (r.tailscale) {
      $('phone-ts-qr').innerHTML = r.tailscale.svg;
      $('phone-ts-url').textContent = r.tailscale.display;
      $('phone-ts').hidden = false;
    }
    if (!r.url) {
      $('phone-url').textContent = 'Could not find this PC\'s Wi-Fi address. Is it connected to the network?';
      return;
    }
    $('phone-qr').innerHTML = r.svg;
    $('phone-url').textContent = r.display;
  } catch (err) {
    $('phone-url').textContent = 'Error: ' + err.message;
  }
};
$('phone-close').onclick = () => $('phone-btn').click();

render();
