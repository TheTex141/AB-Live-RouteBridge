'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const invoke = (ch) => (...a) => ipcRenderer.invoke(ch, ...a);
contextBridge.exposeInMainWorld('rb', {
  openFile: invoke('file:open'),
  openPath: invoke('file:openPath'),
  loadGsheet: invoke('gsheet:load'),
  saveFile: invoke('file:save'),
  analyze: invoke('doc:analyze'),
  plan: invoke('doc:plan'),
  vhText: invoke('doc:vhText'),
  version: invoke('app:version'),
  checkUpdate: invoke('upd:check'),
  updateState: invoke('upd:state'),
  installUpdate: invoke('upd:install'),
  openUrl: invoke('open:url'),
  getSettings: invoke('settings:get'),
  setSettings: invoke('settings:set'),
  connect: invoke('dev:connect'),
  disconnect: invoke('dev:disconnect'),
  apply: invoke('dev:apply'),
  on: (ch, fn) => ipcRenderer.on(ch, (e, d) => fn(d))
});
