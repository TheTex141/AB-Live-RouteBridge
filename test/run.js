// node test/run.js [path-to-master-doc]
// Parses a master document, builds Videohub + ATEM plans and sends them to a mock Videohub.
'use strict';
const net = require('net');
const fs = require('fs');
const assert = require('assert');
const { readWorkbook } = require('../src/xlsx');
const doc = require('../src/masterdoc');
const { Videohub } = require('../src/videohub');

// Label formatting
assert.strictEqual(doc.formatLabel('{NN} | {label}', 1, 'ATEM MVW 1'), '01 | ATEM MVW 1');
assert.strictEqual(doc.formatLabel('{NNN}-{label}', 7, 'X'), '007-X');
assert.strictEqual(doc.formatLabel('{label}', 7, 'X'), 'X');
assert.strictEqual(doc.formatLabel('{NN} | {label}', 5, ''), '05 |');
assert.strictEqual(doc.autoShort('Replay 1 - Pink'), 'RE1P');
assert.strictEqual(doc.autoShort('PTZ1'), 'PTZ1');

// Updater
const up = require('../src/updater');
assert.ok(up.isNewer('1.3.1', 'v1.4.0'));
assert.ok(up.isNewer('1.3.1', '1.3.2'));
assert.ok(!up.isNewer('1.4.0', 'v1.4.0'));
assert.ok(!up.isNewer('1.10.0', '1.9.9'), 'numeric, not string compare');
assert.ok(up.isNewer('2.0.0-beta.1', '2.0.0'));
const assets = ['AB.LIVE.RouteBridge-1.4.0-mac-universal.dmg', 'AB.LIVE.RouteBridge-1.4.0-win-x64.exe', 'AB.LIVE.RouteBridge-1.4.0-win-portable.exe'].map(name => ({ name }));
assert.strictEqual(up.pickAsset(assets, 'mac').name, assets[0].name);
assert.strictEqual(up.pickAsset(assets, 'win').name, assets[1].name);
assert.strictEqual(up.pickAsset(assets, 'win-portable').name, assets[2].name);
assert.strictEqual(up.flavour('win32', { PORTABLE_EXECUTABLE_FILE: 'C:\\x.exe' }), 'win-portable');
assert.strictEqual(up.flavour('win32', {}), 'win');

const file = process.argv[2] || '/mnt/user-data/uploads/4c76ff42-_MVP_BOX_2__BT_Master_Document';
if (!fs.existsSync(file)) { console.log('No master document given — format tests passed.'); process.exit(0); }

const wb = readWorkbook(file);
const a = doc.analyze(wb);
const io = a.sheets.find(s => /video/i.test(s.name)) || a.sheets[0];
console.log('Tab:', io.name, '| blocks:', io.blocks.map(b => `${b.tag}=${b.type}`).join(', '));
console.log('IPs:', a.ips);
const vhBlock = io.blocks.find(b => b.type === 'videohub');
const atemBlock = io.blocks.find(b => b.type === 'atem');
assert.ok(vhBlock && atemBlock, 'finds a Videohub and an ATEM block');

const vh = doc.buildPlan(vhBlock, 'videohub', {});
const at = doc.buildPlan(atemBlock, 'atem', {});
if (/MVP/i.test(file)) {
  assert.strictEqual(a.ips['[ MAIN | 40x40 VideoHub ]'], '192.168.0.100');
  assert.strictEqual(vh.inputs[0], '01 | ATEM MVW 1');
  assert.strictEqual(vh.outputs[0], '01 | Jib Cam 1');
  assert.strictEqual(vh.routes[0], 10, 'out 1 ← in 11 "Jib Cam 1" by name');
  assert.strictEqual(vh.routes[21], 18, 'out 22 "SKY CLEAN" ← in 19 "Sky Clean" (case-insensitive)');
  assert.strictEqual(vh.routes[23], undefined, 'out 24 "Wide" unresolved');
  assert.strictEqual(vh.outRows[23].suggest, 14, 'suggests Wide Cam');
  assert.strictEqual(vh.inputs[4], '05 |', 'empty input 5 still numbered');
  assert.strictEqual(vh.outputs[25], '26 |', 'empty output 26 still numbered');
  assert.strictEqual(doc.buildPlan(vhBlock, 'videohub', { format: { emptyNumbers: false } }).inputs[4], undefined, 'option off');
  assert.strictEqual(at.inputs[1].long, 'Jib Camera');
  assert.strictEqual(at.inputs[6], undefined, 'blocked input skipped');
  assert.strictEqual(at.auxNames[1], 'Shader AUX');
  // manual override
  const vh2 = doc.buildPlan(vhBlock, 'videohub', { overrides: { 23: 14, 12: 'skip' } });
  assert.strictEqual(vh2.routes[23], 14);
  assert.strictEqual(vh2.outRows[12].how, 'skip');
}
console.log(`Videohub: ${Object.keys(vh.inputs).length} input labels, ${Object.keys(vh.outputs).length} output labels, ${Object.keys(vh.routes).length} routes`);
console.log(`ATEM: ${Object.keys(at.inputs).length} input names, ${Object.keys(at.auxNames).length} aux names`);

const received = [];
const server = net.createServer(sock => {
  let dump = 'PROTOCOL PREAMBLE:\nVersion: 2.8\n\nVIDEOHUB DEVICE:\nDevice present: true\nModel name: Blackmagic Smart Videohub 40 x 40\nVideo inputs: 40\nVideo outputs: 40\n\n';
  let ins = 'INPUT LABELS:\n', outs = 'OUTPUT LABELS:\n', rt = 'VIDEO OUTPUT ROUTING:\n';
  for (let i = 0; i < 40; i++) { ins += `${i} Input ${i + 1}\n`; outs += `${i} Output ${i + 1}\n`; rt += `${i} ${i}\n`; }
  sock.write(dump + ins + '\n' + outs + '\n' + rt + '\nEND PRELUDE:\n\n');
  let buf = '';
  sock.on('data', d => {
    buf += d; let i;
    while ((i = buf.indexOf('\n\n')) >= 0) { received.push(buf.slice(0, i)); buf = buf.slice(i + 2); sock.write('ACK\n\n'); }
  });
});
async function updaterAsync() {
  const body = Buffer.alloc(300000, 7);
  const fakeFetch = async (url) => {
    if (/api\.github\.com/.test(url)) return { ok: true, json: async () => ({ tag_name: 'v9.9.9', html_url: 'https://github.com/x', body: 'notes',
      assets: assets.map(a => ({ ...a, browser_download_url: 'https://dl/' + a.name, size: body.length })) }) };
    let sent = false;
    return { ok: true, headers: { get: () => String(body.length) }, body: { getReader: () => ({ read: async () => sent ? { done: true } : (sent = true, { done: false, value: new Uint8Array(body) }) }) } };
  };
  const info = await up.checkLatest(fakeFetch, '1.3.1');
  assert.ok(info.newer && info.latest === '9.9.9');
  const dest = require('path').join(require('os').tmpdir(), 'rb-dl-test.bin');
  let prog = null;
  await up.download(fakeFetch, 'https://dl/x', dest, p => (prog = p));
  assert.strictEqual(fs.statSync(dest).size, body.length);
  assert.strictEqual(prog.got, body.length);
  fs.unlinkSync(dest);
  console.log('Updater: check + download OK');
}

server.listen(0, async () => {
  await updaterAsync();
  const hub = new Videohub();
  const st = await hub.connect('127.0.0.1', server.address().port);
  assert.strictEqual(st.outputs, 40);
  await hub.setInputLabels(vh.inputs);
  await hub.setOutputLabels(vh.outputs);
  await hub.setRoutes(vh.routes);
  assert.ok(received[0].startsWith('INPUT LABELS:\n0 01 | ATEM MVW 1') || !/MVP/i.test(file));
  console.log('Mock Videohub received:', received.map(b => b.split('\n')[0] + ' (' + (b.split('\n').length - 1) + ')').join(', '));
  hub.disconnect(); server.close();
  console.log('ALL TESTS PASSED');
});
