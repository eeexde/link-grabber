import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { exec, execFile } from 'node:child_process';
import QRCode from 'qrcode';
import { extractAll } from './lib/extractor.js';

const PORT = Number(process.env.PORT) || 4321;
const app = express();

// ---- Phone access token ----
// The phone reaches this server over the LAN, so everything it can do is gated by a secret token
// carried in the QR code. Persisted so a scanned QR keeps working across restarts; delete the
// file to revoke every phone that has it.
const TOKEN_FILE = path.resolve('.phone-token');
let PHONE_TOKEN;
try { PHONE_TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch {}
if (!/^[0-9a-f]{64}$/.test(PHONE_TOKEN || '')) {
  PHONE_TOKEN = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(TOKEN_FILE, PHONE_TOKEN);
}
function validToken(req) {
  const given = Buffer.from(String(req.get('x-lg-token') || req.query.t || ''));
  const want = Buffer.from(PHONE_TOKEN);
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}

// Desktop (loopback + localhost Host): full privileged API (move files, run extractors, folder dialog).
// Host check blocks DNS rebinding; Origin check blocks cross-site POSTs from other pages.
// Anyone else (the phone on the LAN): only the static UI files and the token-guarded /remote API.
const ALLOWED_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);
const ALLOWED_ORIGINS = new Set([...ALLOWED_HOSTS].map((h) => `http://${h}`));
const PUBLIC_FILES = new Set(['/', '/index.html', '/app.js', '/style.css']);
const isLoopback = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
app.use((req, res, next) => {
  if (isLoopback(req) && ALLOWED_HOSTS.has(req.headers.host) && !req.path.startsWith('/remote/')) {
    req.desktop = true;
    if (req.method !== 'GET' && req.method !== 'HEAD' && !ALLOWED_ORIGINS.has(req.headers.origin)) {
      return res.status(403).json({ error: 'Forbidden origin' });
    }
    return next();
  }
  if ((req.method === 'GET' || req.method === 'HEAD') && PUBLIC_FILES.has(req.path)) return next();
  // Custom header on POST forces a CORS preflight we never answer, so other sites can't call it.
  if (req.path.startsWith('/remote/') && validToken(req)) return next();
  res.status(403).send('Forbidden');
});
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.resolve('public')));

// ---- Server-sent events ----
// Desktop clients get extraction progress and phone commands; phone clients get dashboard state.
const clients = new Set();
const phones = new Set();
const sse = (res, evt) => res.write(`data: ${JSON.stringify(evt)}\n\n`);
function emit(evt) {
  for (const res of clients) sse(res, evt);
}
function openStream(req, res, set, onClose) {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  set.add(res);
  // Comment line every 20s: keeps phone browsers and Wi-Fi power saving from dropping the stream.
  const keep = setInterval(() => res.write(': keep\n\n'), 20000);
  req.on('close', () => { clearInterval(keep); set.delete(res); onClose?.(); });
}
app.get('/events', (req, res) => {
  if (!req.desktop) return res.status(403).end();
  openStream(req, res, clients, phoneUpdate);
  phoneUpdate();
});

// ---- Phone relay ----
// The desktop page stays the hub (it talks to the extension and runs moves/extraction). It pushes
// its dashboard state here; phones receive it, and phone commands are forwarded to the desktop page.
let dashState = null;
const phonePayload = () => ({ type: 'state', state: dashState, hostOnline: clients.size > 0 });
function phoneUpdate() {
  const evt = phonePayload();
  for (const res of phones) sse(res, evt);
}
app.post('/state', (req, res) => {
  dashState = req.body && typeof req.body === 'object' ? req.body : null;
  phoneUpdate();
  res.end();
});
app.get('/remote/events', (req, res) => {
  openStream(req, res, phones);
  sse(res, phonePayload());
});
app.post('/remote/cmd', (req, res) => {
  const b = req.body || {};
  let cmd;
  if (b.type === 'stop') cmd = { type: 'stop' };
  else if (b.type === 'start') {
    if (typeof b.links !== 'string' || b.links.length > 200000) return res.status(400).json({ error: 'Bad links' });
    cmd = {
      type: 'start',
      links: b.links,
      folder: typeof b.folder === 'string' ? b.folder.slice(0, 1000) : '',
      extract: b.extract !== false,
      mode: b.mode === 'visible' ? 'visible' : 'minimized',
    };
  } else return res.status(400).json({ error: 'Unknown command' });
  if (!clients.size) return res.status(409).json({ error: 'The Link Grabber page is not open on the desktop.' });
  emit({ type: 'remote', cmd });
  res.json({ ok: true });
});

/**
 * Choose the address the phone should use to reach this PC.
 * @param {ReturnType<typeof os.networkInterfaces>} ifaces  e.g. { 'Wi-Fi': [{ family: 'IPv4', address: '192.168.1.20', internal: false }, ...], ... }
 * @returns {string|null} an IPv4 address, or null if none is usable
 */
function pickLanAddress(ifaces) {
  // Score each candidate: home Wi-Fi/Ethernet ranges win; virtual adapters (Hyper-V, WSL, VirtualBox,
  // Docker) and VPN overlays (Tailscale's 100.64/10) lose, since a phone on the Wi-Fi can't reach them.
  const VIRTUAL = /vEthernet|VirtualBox|VMware|WSL|Docker|Hyper-V|Tailscale|ZeroTier|Loopback/i;
  const score = (name, ip) => {
    const [a, b] = ip.split('.').map(Number);
    let s = 0;
    if (a === 192 && b === 168) s = 3;
    else if (a === 10) s = 2;
    else if (a === 172 && b >= 16 && b <= 31) s = 1;
    else return -1; // public, link-local (169.254) or CGNAT (100.64/10): not a home LAN
    return VIRTUAL.test(name) ? s - 10 : s;
  };
  let best = null, bestScore = -1;
  for (const [name, list] of Object.entries(ifaces)) {
    for (const a of list || []) {
      if (a.internal || (a.family !== 'IPv4' && a.family !== 4)) continue;
      const s = score(name, a.address);
      if (s > bestScore) { best = a.address; bestScore = s; }
    }
  }
  return bestScore > 0 ? best : null;
}

/** This PC's Tailscale address (100.64.0.0/10), reachable from a phone on the same tailnet anywhere. */
function tailscaleAddress(ifaces) {
  for (const list of Object.values(ifaces)) {
    for (const a of list || []) {
      if (a.internal || (a.family !== 'IPv4' && a.family !== 4)) continue;
      const [x, y] = a.address.split('.').map(Number);
      if (x === 100 && y >= 64 && y <= 127) return a.address;
    }
  }
  return null;
}

async function phoneLink(ip) {
  if (!ip) return null;
  // The token travels in the fragment, which browsers never send to the server.
  const url = `http://${ip}:${PORT}/#t=${PHONE_TOKEN}`;
  const svg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
  return { url, display: `http://${ip}:${PORT}`, svg };
}

app.get('/phone-link', async (req, res) => {
  if (!req.desktop) return res.status(403).end();
  const ifaces = os.networkInterfaces();
  const lan = await phoneLink(pickLanAddress(ifaces));
  const tailscale = await phoneLink(tailscaleAddress(ifaces));
  res.json({ ...(lan || { url: null }), tailscale });
});

// UI log mirrored to disk for troubleshooting.
const LOG_FILE = path.resolve('link-grabber.log');
app.post('/log', (req, res) => {
  fs.appendFile(LOG_FILE, `${new Date().toISOString().slice(0, 10)} ${String(req.body.line || '').slice(0, 2000)}\n`, () => {});
  res.end();
});

/** Name hinted in the URL fragment, e.g. ...#Game.part01.rar */
function nameFromLink(link) {
  try {
    const hash = decodeURIComponent(new URL(link).hash.slice(1));
    return hash ? hash.replace(/[<>:"/\\|?*]/g, '_') : null;
  } catch {
    return null;
  }
}

// Validate links, resolve folder, and mark links whose file already exists (resume support).
app.post('/prepare', (req, res) => {
  const links = (req.body.links || '').split(/\r?\n/).map((s) => s.trim()).filter((s) => /^https?:\/\//i.test(s));
  if (!links.length) return res.status(400).json({ error: 'No valid links' });
  const folder = path.resolve(req.body.folder || 'downloads');
  try {
    fs.mkdirSync(folder, { recursive: true });
  } catch (e) {
    return res.status(400).json({ error: `Cannot create folder: ${e.message}` });
  }
  const items = links.map((link) => {
    const name = nameFromLink(link);
    return { link, name, skip: !!name && fs.existsSync(path.join(folder, name)) };
  });
  res.json({ folder, items });
});

// Move a finished download from <Downloads>\LinkGrabber\ into the chosen folder.
app.post('/move', async (req, res) => {
  try {
    const from = path.resolve(String(req.body.from || ''));
    if (path.basename(path.dirname(from)) !== 'LinkGrabber' || !fs.existsSync(from)) {
      return res.status(400).json({ error: 'Invalid source file' });
    }
    const to = path.join(path.resolve(req.body.folder), path.basename(from));
    if (path.resolve(to) === from) return res.json({ to });
    try {
      await fs.promises.rename(from, to);
    } catch (e) {
      if (e.code !== 'EXDEV') throw e; // different drive: copy then delete
      await fs.promises.copyFile(from, to);
      await fs.promises.unlink(from);
    }
    res.json({ to });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

let extracting = false;
app.post('/extract', async (req, res) => {
  if (extracting) return res.status(409).json({ error: 'Extraction already running' });
  extracting = true;
  try {
    await extractAll(path.resolve(req.body.folder), emit);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  } finally {
    extracting = false;
  }
});

// Native Windows folder picker (browsers can't expose absolute paths).
const PICK_FOLDER_PS = `
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }
$d = New-Object System.Windows.Forms.FolderBrowserDialog
$d.Description = 'Select download folder'
$d.ShowNewFolderButton = $true
if ($env:START_DIR -and (Test-Path $env:START_DIR)) { $d.SelectedPath = $env:START_DIR }
if ($d.ShowDialog($owner) -eq 'OK') { [Console]::Out.Write($d.SelectedPath) }`;

app.post('/pick-folder', (req, res) => {
  const start = path.resolve(req.body.current || 'downloads');
  execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', PICK_FOLDER_PS],
    { env: { ...process.env, START_DIR: start }, windowsHide: true },
    (err, stdout) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ folder: stdout.trim() || null }); // null = cancelled
    });
});

// All interfaces so a phone on the same Wi-Fi can connect; the middleware above limits what it can do.
// The first run triggers a Windows Firewall prompt: allow it on Private networks.
app.listen(PORT, '0.0.0.0', () => {
  const url = `http://localhost:${PORT}`;
  console.log(`Link Grabber running at ${url}`);
  if (!process.env.NO_OPEN) exec(`start "" "${url}"`);
});
