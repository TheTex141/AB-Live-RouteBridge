'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, net } = require('electron');
const path = require('path');
const fs = require('fs');
const { readWorkbook, readXlsx } = require('./src/xlsx');
const doc = require('./src/masterdoc');
const { Videohub } = require('./src/videohub');
const { AtemDriver } = require('./src/atem');
const updater = require('./src/updater');
const os = require('os');

let win;
const devices = new Map();   // id (block tag) → { type, driver }
let watched = null;

const settingsPath = () => path.join(app.getPath('userData'), 'settings.json');
function loadSettings() { try { return JSON.parse(fs.readFileSync(settingsPath(), 'utf8')); } catch { return {}; } }
function saveSettings(s) { try { fs.writeFileSync(settingsPath(), JSON.stringify(s, null, 2)); } catch {} }
function send(ch, data) { if (win && !win.isDestroyed()) win.webContents.send(ch, data); }

function createWindow() {
  win = new BrowserWindow({
    width: 1500, height: 920, minWidth: 1150, minHeight: 700,
    backgroundColor: '#06080C', title: 'AB LIVE RouteBridge',
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false }
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}
app.whenReady().then(createWindow);
app.on('window-all-closed', () => { for (const d of devices.values()) d.driver.disconnect(); app.quit(); });

// ---------- sources ----------
function openWorkbook(file) {
  const wb = readWorkbook(file);
  if (watched) fs.unwatchFile(watched);
  watched = file;
  fs.watchFile(file, { interval: 1500 }, () => { try { send('file:changed', { path: file, ...readWorkbook(file) }); } catch {} });
  const s = loadSettings(); s.lastFile = file; s.lastSource = 'file'; saveSettings(s);
  return { path: file, ...wb };
}
ipcMain.handle('file:open', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Open master document',
    filters: [{ name: 'Spreadsheets', extensions: ['xlsx', 'xlsm', 'csv', 'txt'] }, { name: 'All files', extensions: ['*'] }],
    properties: ['openFile']
  });
  if (r.canceled || !r.filePaths[0]) return null;
  return openWorkbook(r.filePaths[0]);
});
ipcMain.handle('file:openPath', (e, p) => (p && fs.existsSync(p) ? openWorkbook(p) : null));

// Google Sheets: download every tab as .xlsx. Sheet must be shared "Anyone with the link can view".
ipcMain.handle('gsheet:load', async (e, url) => {
  const m = String(url).match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/) || String(url).match(/^([a-zA-Z0-9-_]{30,})$/);
  if (!m) throw new Error('That doesn\'t look like a Google Sheets link');
  const res = await net.fetch(`https://docs.google.com/spreadsheets/d/${m[1]}/export?format=xlsx`, { redirect: 'follow', cache: 'no-store' });
  if (!res.ok) throw new Error(`Google returned ${res.status} — check the link and sharing settings`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (/text\/html/.test(res.headers.get('content-type') || '') || buf.length < 4 || buf.readUInt32LE(0) !== 0x04034b50) {
    throw new Error('Google asked for a sign-in. Share the sheet as "Anyone with the link → Viewer".');
  }
  if (watched) { fs.unwatchFile(watched); watched = null; }
  const s = loadSettings(); s.lastGsheet = url; s.lastSource = 'gsheet'; saveSettings(s);
  return { path: url, gsheet: true, ...readXlsx(buf) };
});

ipcMain.handle('file:save', async (e, { name, text }) => {
  const r = await dialog.showSaveDialog(win, { defaultPath: name });
  if (r.canceled || !r.filePath) return null;
  fs.writeFileSync(r.filePath, text);
  shell.showItemInFolder(r.filePath);
  return r.filePath;
});

ipcMain.handle('doc:analyze', (e, wb) => doc.analyze(wb));
ipcMain.handle('doc:plan', (e, { block, type, opts }) => doc.buildPlan(block, type, opts));
ipcMain.handle('doc:vhText', (e, { plan, id }) => {
  const d = devices.get(id);
  const st = d && d.driver.connected ? d.driver.state : null;
  return doc.videohubLabelText(plan, st, (st && st.inputs) || 40);
});

ipcMain.handle('app:version', () => app.getVersion());

// ---------- updates ----------
let lastCheck = null, updating = false;
ipcMain.handle('upd:check', async () => {
  lastCheck = await updater.checkLatest((u, o) => net.fetch(u, o), app.getVersion());
  return lastCheck;
});
ipcMain.handle('upd:install', async () => {
  if (updating) throw new Error('Update already in progress');
  const info = lastCheck || await updater.checkLatest((u, o) => net.fetch(u, o), app.getVersion());
  if (!info.newer) throw new Error('Already on the latest version');
  if (!info.asset) { shell.openExternal(info.url); throw new Error('No download for this platform in the release — opened the release page instead'); }
  updating = true;
  try {
    const dest = path.join(os.tmpdir(), info.asset.name.replace(/[^\w.\-]+/g, '_'));
    await updater.download((u, o) => net.fetch(u, o), info.asset.url, dest, p => send('upd:progress', p));
    const r = updater.install(dest, app, info.flavour);
    if (r.mode === 'restart') {
      for (const d of devices.values()) d.driver.disconnect();
      setTimeout(() => app.quit(), 400);
    } else {
      shell.openPath(dest);
    }
    return r;
  } finally { updating = false; }
});
ipcMain.handle('open:url', (e, url) => {
  if (/^https:\/\/github\.com\//.test(String(url))) shell.openExternal(url);
});
ipcMain.handle('settings:get', () => loadSettings());
ipcMain.handle('settings:set', (e, patch) => { const s = { ...loadSettings(), ...patch }; saveSettings(s); return s; });

// ---------- devices ----------
function getDevice(id, type) {
  let d = devices.get(id);
  if (d && d.type !== type) { d.driver.disconnect(); d = null; }
  if (!d) {
    const driver = type === 'atem' ? new AtemDriver() : new Videohub();
    d = { type, driver };
    driver.on('update', st => send('dev:update', { id, state: type === 'atem' ? st : st }));
    driver.on('close', () => send('dev:status', { id, connected: false }));
    driver.on('error', err => send('log', { level: 'err', msg: `${id}: ${err.message}` }));
    devices.set(id, d);
  }
  return d;
}

ipcMain.handle('dev:connect', async (e, { id, type, ip }) => {
  const d = getDevice(id, type);
  if (type === 'videohub') d.driver.state = { model: '', inputs: 0, outputs: 0, inputLabels: {}, outputLabels: {}, routing: {}, locks: {} };
  const st = await d.driver.connect(ip);
  send('dev:status', { id, connected: true });
  return st;
});
ipcMain.handle('dev:disconnect', (e, id) => {
  const d = devices.get(id);
  if (d) d.driver.disconnect();
  send('dev:status', { id, connected: false });
});

ipcMain.handle('dev:apply', async (e, { id, plan, opts }) => {
  const d = devices.get(id);
  if (!d || !d.driver.connected) throw new Error(`${id} is not connected`);
  const log = msg => send('log', { level: 'ok', msg: `${id}: ${msg}` });
  if (d.type === 'atem') {
    const n = await d.driver.apply(plan, opts, log);
    return n ? [`${n} changes`] : [];
  }
  const vh = d.driver, st = vh.state, done = [];
  const pick = (want, have) => Object.fromEntries(Object.entries(want).filter(([k, v]) => opts.force || have[k] !== v));
  const ins = pick(plan.inputs, st.inputLabels);
  const outs = pick(plan.outputs, st.outputLabels);
  const routes = pick(plan.routes, st.routing);
  if (opts.inputs && Object.keys(ins).length) { await vh.setInputLabels(ins); done.push(`${Object.keys(ins).length} input labels`); }
  if (opts.outputs && Object.keys(outs).length) { await vh.setOutputLabels(outs); done.push(`${Object.keys(outs).length} output labels`); }
  if (opts.routes && Object.keys(routes).length) {
    const locked = Object.keys(routes).filter(o => st.locks[o] === 'L');
    try { await vh.setRoutes(routes); done.push(`${Object.keys(routes).length} routes`); }
    catch (err) { throw new Error(err.message + (locked.length ? ` — outputs ${locked.map(o => +o + 1).join(', ')} are locked by another user` : '')); }
  }
  return done;
});
