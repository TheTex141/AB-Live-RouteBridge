// Blackmagic Videohub Ethernet Protocol (TCP 9990). Indexes are 0-based on the wire.
'use strict';
const net = require('net');
const { EventEmitter } = require('events');

function friendly(e, host, port) {
  const mac = process.platform === 'darwin';
  const map = {
    EHOSTUNREACH: mac
      ? `Can't reach ${host}. On a Mac this usually means RouteBridge isn't allowed on the local network: System Settings → Privacy & Security → Local Network → turn RouteBridge ON, then quit and reopen it.`
      : `Can't reach ${host} — check the IP and that this computer is on the same network/VLAN.`,
    ENETUNREACH: `No network route to ${host} — this computer isn't on that network (check Wi-Fi / Ethernet and the IP range).`,
    ECONNREFUSED: `${host} refused the connection on port ${port} — that IP is up but isn't a Videohub (or the Videohub service is off).`,
    ETIMEDOUT: `Timed out reaching ${host} — check the IP and cabling.`,
    ENOTFOUND: `Can't resolve "${host}" — use the IP address.`
  };
  const err = new Error(map[e.code] || e.message);
  err.code = e.code;
  return err;
}

class Videohub extends EventEmitter {
  constructor() {
    super();
    this.sock = null;
    this.buf = '';
    this.state = { model: '', inputs: 0, outputs: 0, inputLabels: {}, outputLabels: {}, routing: {}, locks: {} };
    this.waiters = [];
    this.connected = false;
  }

  connect(host, port = 9990, timeout = 5000) {
    this.disconnect();
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ host, port });
      this.sock = sock;
      sock.setEncoding('utf8');
      let settled = false;
      const t = setTimeout(() => {
        if (!settled) { settled = true; sock.destroy(); reject(new Error(`No reply from ${host}:${port} — check the IP, and that the Videohub is powered and on this network.`)); }
      }, timeout);
      sock.on('data', d => this._onData(d, () => {
        if (!settled) { settled = true; clearTimeout(t); this.connected = true; resolve(this.state); }
      }));
      sock.on('error', e => {
        if (!settled) { settled = true; clearTimeout(t); reject(friendly(e, host, port)); return; }
        this.emit('error', e);
      });
      sock.on('close', () => {
        this.connected = false;
        this.waiters.splice(0).forEach(w => w.reject(new Error('Videohub connection closed')));
        this.emit('close');
      });
    });
  }

  disconnect() {
    if (this.sock) { this.sock.removeAllListeners(); this.sock.destroy(); }
    this.sock = null; this.connected = false; this.buf = '';
  }

  _onData(chunk, onDumpDone) {
    this.buf += chunk.replace(/\r/g, '');
    let i;
    while ((i = this.buf.indexOf('\n\n')) >= 0) {
      const block = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 2);
      this._block(block.replace(/^\n+/, ''), onDumpDone);
    }
  }

  _block(block, onDumpDone) {
    if (!block) return;
    const lines = block.split('\n');
    const head = lines[0].trim();
    const body = lines.slice(1);
    if (head === 'ACK' || head === 'NAK') {
      const w = this.waiters.shift();
      if (w) head === 'ACK' ? w.resolve() : w.reject(new Error('Videohub refused the command (NAK)'));
      return;
    }
    const kv = (fn) => body.forEach(l => {
      const m = l.match(/^(\d+)\s(.*)$/);
      if (m) fn(parseInt(m[1], 10), m[2]);
    });
    switch (head) {
      case 'VIDEOHUB DEVICE:':
        body.forEach(l => {
          const [k, ...v] = l.split(':');
          const val = v.join(':').trim();
          if (/model name/i.test(k)) this.state.model = val;
          if (/^video inputs/i.test(k)) this.state.inputs = parseInt(val, 10) || 0;
          if (/^video outputs/i.test(k)) this.state.outputs = parseInt(val, 10) || 0;
          if (/friendly name/i.test(k)) this.state.name = val;
        });
        break;
      case 'INPUT LABELS:': kv((n, v) => { this.state.inputLabels[n] = v; }); break;
      case 'OUTPUT LABELS:': kv((n, v) => { this.state.outputLabels[n] = v; }); break;
      case 'VIDEO OUTPUT ROUTING:': kv((n, v) => { this.state.routing[n] = parseInt(v, 10); }); break;
      case 'VIDEO OUTPUT LOCKS:': kv((n, v) => { this.state.locks[n] = v.trim(); }); break;
      case 'END PRELUDE:': onDumpDone && onDumpDone(); break;
      default: break;
    }
    this.emit('update', this.state);
    // Older firmware has no END PRELUDE — treat routing dump as end of prelude
    if (head === 'VIDEO OUTPUT ROUTING:' && onDumpDone) setTimeout(onDumpDone, 400);
  }

  _send(header, lines) {
    if (!this.sock || !this.connected) return Promise.reject(new Error('Videohub not connected'));
    if (!lines.length) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        const idx = this.waiters.indexOf(w);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error('Videohub did not acknowledge ' + header));
      }, 5000);
      const w = { resolve: () => { clearTimeout(t); resolve(); }, reject: e => { clearTimeout(t); reject(e); } };
      this.waiters.push(w);
      this.sock.write(`${header}\n${lines.join('\n')}\n\n`);
    });
  }

  clean(label) { return String(label).replace(/[\r\n]/g, ' ').trim(); }

  setInputLabels(map) { return this._send('INPUT LABELS:', Object.entries(map).map(([i, l]) => `${i} ${this.clean(l)}`)); }
  setOutputLabels(map) { return this._send('OUTPUT LABELS:', Object.entries(map).map(([o, l]) => `${o} ${this.clean(l)}`)); }
  setRoutes(map) { return this._send('VIDEO OUTPUT ROUTING:', Object.entries(map).map(([o, i]) => `${o} ${i}`)); }
}

module.exports = { Videohub };
