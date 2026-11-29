// ATEM control via the open-source atem-connection library (same one Bitfocus Companion uses).
'use strict';
const { EventEmitter } = require('events');

class AtemDriver extends EventEmitter {
  constructor() {
    super();
    this.atem = null;
    this.connected = false;
  }

  _lib() {
    try { return require('atem-connection'); }
    catch (e) { throw new Error('atem-connection library is missing — run "npm install" before building.'); }
  }

  connect(host, timeout = 8000) {
    this.disconnect();
    const { Atem } = this._lib();
    const atem = new Atem();
    this.atem = atem;
    return new Promise((resolve, reject) => {
      let settled = false;
      const t = setTimeout(() => {
        if (!settled) {
          settled = true; this.disconnect();
          reject(new Error(`No reply from ATEM at ${host}.` + (process.platform === 'darwin'
            ? ' If the IP is right, check System Settings → Privacy & Security → Local Network → RouteBridge is ON.'
            : ' Check the IP and that this computer is on the same network.')));
        }
      }, timeout);
      atem.on('connected', () => {
        this.connected = true;
        if (!settled) { settled = true; clearTimeout(t); resolve(this.snapshot()); }
        this.emit('update', this.snapshot());
      });
      atem.on('disconnected', () => { this.connected = false; this.emit('close'); });
      atem.on('stateChanged', () => this.emit('update', this.snapshot()));
      atem.on('error', e => this.emit('error', new Error(String(e))));
      atem.connect(host).catch(e => { if (!settled) { settled = true; clearTimeout(t); reject(e); } });
    });
  }

  disconnect() {
    if (this.atem) {
      const a = this.atem;
      this.atem = null;
      a.removeAllListeners();
      a.disconnect().catch(() => {}).finally(() => a.destroy && a.destroy().catch(() => {}));
    }
    this.connected = false;
  }

  snapshot() {
    const s = this.atem && this.atem.state;
    if (!s) return null;
    const inputs = {};
    Object.values(s.inputs || {}).forEach(i => {
      if (i && i.inputId >= 1 && i.inputId <= 999) inputs[i.inputId] = { longName: i.longName, shortName: i.shortName };
    });
    const aux = {};
    (s.video?.auxilliaries || s.video?.auxiliaries || []).forEach((src, bus) => { if (src !== undefined) aux[bus] = src; });
    const mv = {};
    (s.settings?.multiViewers || []).forEach((m, mi) => {
      if (!m) return;
      Object.values(m.windows || {}).forEach((w, wi) => {
        if (w) mv[`${mi}.${w.windowIndex ?? wi}`] = w.source;
      });
    });
    return {
      model: s.info?.productIdentifier || 'ATEM',
      inputs, aux, mv,
      counts: { aux: s.info?.capabilities?.auxilliaries, mvs: s.info?.multiviewer?.count }
    };
  }

  async apply(plan, opts, log) {
    if (!this.atem || !this.connected) throw new Error('ATEM not connected');
    const a = this.atem;
    const cur = this.snapshot() || { inputs: {}, aux: {} };
    let n = 0;
    if (opts.names) {
      for (const [id, i] of Object.entries(plan.inputs)) {
        const c = cur.inputs[id];
        if (!opts.force && c && c.longName === i.long && c.shortName === i.short) continue;
        await a.setInputSettings({ longName: i.long, shortName: i.short }, Number(id));
        log(`ATEM input ${id} → "${i.long}" / "${i.short}"`); n++;
      }
    }
    if (opts.auxNames) {
      for (const [bus, name] of Object.entries(plan.auxNames)) {
        const id = 8001 + Number(bus);
        const c = this.atem.state?.inputs?.[id];
        if (!opts.force && c && c.longName === name) continue;
        try {
          await a.setInputSettings({ longName: name.slice(0, 20), shortName: name.replace(/[^A-Za-z0-9]/g, '').slice(0, 4).toUpperCase() }, id);
          log(`ATEM aux ${Number(bus) + 1} name → "${name}"`); n++;
        } catch (e) { log(`ATEM aux ${Number(bus) + 1} name not accepted: ${e.message}`); }
      }
    }
    if (opts.aux) {
      for (const [bus, src] of Object.entries(plan.aux)) {
        if (!opts.force && cur.aux[bus] === src) continue;
        await a.setAuxSource(src, Number(bus));
        log(`ATEM aux ${Number(bus) + 1} ← source ${src}`); n++;
      }
    }
    return n;
  }
}

module.exports = { AtemDriver };
