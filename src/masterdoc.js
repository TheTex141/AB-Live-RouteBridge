// Reads an AB LIVE / BT Master Document "Video I/O" style sheet:
//   header row:  # | status | … | Source Device | Source Device Port | Default Label | … | # | status | … | Route / Label | Dest. Device | Device Port | Label
//   block rows:  [ AREA | Device ]  …  model name
//   data rows:   one row per port, inputs on the left, outputs on the right
'use strict';

const TAG_RE = /^\[\s*[^\]]+\s*\]$/;
const IP_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const EMPTY = new Set(['', '-', 'x', 'n/a', '—']);

const ATEM_SOURCES = {
  black: 0, bars: 1000, 'colour bars': 1000, 'color bars': 1000, 'color 1': 2001, 'colour 1': 2001, 'color 2': 2002, 'colour 2': 2002,
  mp1: 3010, 'mp1 key': 3011, mp2: 3020, 'mp2 key': 3021, mp3: 3030, mp4: 3040,
  supersource: 6000, 'super source': 6000, ss1: 6000, ss2: 6001,
  pgm: 10010, program: 10010, pvw: 10011, preview: 10011,
  'me1 pgm': 10010, 'me1 pvw': 10011, 'me2 pgm': 10020, 'me2 pvw': 10021, 'me3 pgm': 10030, 'me3 pvw': 10031, 'me4 pgm': 10040, 'me4 pvw': 10041,
  'm/e1 pgm': 10010, 'm/e2 pgm': 10020, 'm/e3 pgm': 10030, 'm/e4 pgm': 10040
};
for (let i = 1; i <= 4; i++) ATEM_SOURCES['clean feed ' + i] = 7000 + i;

const s = v => String(v ?? '').trim();
const low = v => s(v).toLowerCase().replace(/\s+/g, ' ');
const nameKey = v => low(v).replace(/[^a-z0-9]/g, '');
const isEmpty = v => EMPTY.has(low(v));

function guessType(tag, model) {
  const t = `${tag} ${model}`.toLowerCase();
  if (/atem|switcher|constellation/.test(t)) return 'atem';
  if (/video\s?hub|\bvh\b|\bvh\s?\d+|smart ?hub|router|\d+\s?x\s?\d+/.test(t)) return 'videohub';
  return 'ignore';
}

// Find the Video I/O header row and work out which column is which
function findColumns(rows) {
  for (let r = 0; r < Math.min(rows.length, 60); r++) {
    const c = (rows[r] || []).map(low);
    const route = c.findIndex(x => /^route\s*\/?\s*label$|^route$/.test(x));
    const srcDev = c.findIndex(x => x === 'source device');
    if (route < 0 && srcDev < 0) continue;
    const hashes = c.map((x, i) => (x === '#' ? i : -1)).filter(i => i >= 0);
    const inLabel = c.findIndex(x => /^default label$|^input label$/.test(x));
    const outPort = hashes.find(i => i > Math.max(inLabel, srcDev)) ?? hashes[1];
    const labelIdx = c.map((x, i) => (x === 'label' ? i : -1)).filter(i => i > (route >= 0 ? route : 0));
    return {
      header: r,
      inPort: hashes[0] ?? 1,
      inStatus: (hashes[0] ?? 1) + 1,
      srcDev, srcPort: c.findIndex(x => /^source device port$|^source port$/.test(x)),
      inLabel,
      outPort: outPort ?? -1,
      outStatus: (outPort ?? -2) + 1,
      route,
      dstDev: c.findIndex(x => /^dest\.? ?device$|^destination device$/.test(x)),
      dstPort: c.findIndex(x => /^device port$|^dest\.? ?port$/.test(x)),
      outLabel: labelIdx.length ? labelIdx[labelIdx.length - 1] : -1
    };
  }
  return null;
}

function parseBlocks(rows) {
  const col = findColumns(rows);
  if (!col) return { columns: null, blocks: [] };
  const blocks = [];
  let cur = null;
  const g = (row, i) => (i >= 0 ? s(row[i]) : '');
  for (let r = col.header + 1; r < rows.length; r++) {
    const row = rows[r] || [];
    // Block header: a [ TAG ] in one of the first few columns, nothing else but maybe a model name
    const tagCell = row.slice(0, col.inPort + 2).map(s).find(x => TAG_RE.test(x));
    if (tagCell) {
      const rest = row.map(s).filter(x => x && x !== tagCell);
      cur = { tag: tagCell, name: tagCell.replace(/^\[\s*|\s*\]$/g, ''), model: rest[rest.length - 1] || '', row: r, inputs: [], outputs: [] };
      cur.type = guessType(cur.tag, cur.model);
      blocks.push(cur);
      continue;
    }
    if (!cur) continue;
    const inPort = g(row, col.inPort);
    if (inPort) {
      cur.inputs.push({
        row: r, port: inPort, status: g(row, col.inStatus),
        srcDev: g(row, col.srcDev), srcPort: g(row, col.srcPort), label: g(row, col.inLabel)
      });
    }
    const outPort = g(row, col.outPort);
    if (outPort) {
      cur.outputs.push({
        row: r, port: outPort, status: g(row, col.outStatus), route: g(row, col.route),
        dstDev: g(row, col.dstDev), dstPort: g(row, col.dstPort), label: g(row, col.outLabel)
      });
    }
  }
  return { columns: col, blocks };
}

// Tag → IP from anywhere in the workbook (e.g. the Equipment sheet)
function findIps(wb) {
  const ips = {};
  for (const name of wb.order) {
    for (const row of wb.sheets[name] || []) {
      const cells = (row || []).map(s);
      const tag = cells.find(x => TAG_RE.test(x));
      const ip = cells.find(x => IP_RE.test(x));
      if (tag && ip && !ips[tag]) ips[tag] = ip;
    }
  }
  return ips;
}

function analyzeLegacy(wb) {
  const sheets = [];
  for (const name of wb.order) {
    const { columns, blocks } = parseBlocks(wb.sheets[name] || []);
    if (blocks.length) sheets.push({ name, columns, blocks });
  }
  return { sheets, ips: findIps(wb) };
}

const layout = require('./layout');
const portNum = layout.portNum;
function analyze(wb, overrides) { return layout.analyze(wb, overrides); }

// Label format tokens: {N} = 1, {NN} = 01, {NNN} = 001, {label} = text from the sheet
function formatLabel(pattern, n, label) {
  if (!pattern) return label;
  return pattern
    .replace(/\{NNN\}/g, String(n).padStart(3, '0'))
    .replace(/\{NN\}/g, String(n).padStart(2, '0'))
    .replace(/\{N\}/g, String(n))
    .replace(/\{label\}/gi, label)
    .replace(/\s+$/, '');
}
const DEFAULT_FORMAT = { videohubIn: '{NN} | {label}', videohubOut: '{NN} | {label}', atem: '{label}', emptyNumbers: true };

/* ---------------- Videohub ---------------- */
function videohubPlan(block, opts = {}) {
  const ov = opts.overrides || {};
  const fmt = { ...DEFAULT_FORMAT, ...(opts.format || {}) };
  const plan = { type: 'videohub', inputs: {}, outputs: {}, routes: {}, inRows: [], outRows: [], warnings: [] };
  const byName = {};
  for (const i of block.inputs) {
    const n = portNum(i.port);
    if (n === null) continue;
    const idx = n - 1;
    const usable = !isEmpty(i.label) && !/blocked/i.test(i.srcDev);
    // Empty rows still get their number ("05 |") unless turned off
    const sent = usable ? formatLabel(fmt.videohubIn, n, i.label) : (fmt.emptyNumbers ? formatLabel(fmt.videohubIn, n, '') : '');
    plan.inRows.push({ idx, label: usable ? i.label : '', sent, from: [i.srcDev, i.srcPort].filter(Boolean).join(' · ') });
    if (sent) plan.inputs[idx] = sent;
    if (!usable) continue;
    const k = nameKey(i.label);
    (byName[k] = byName[k] || []).push({ idx });
  }
  for (const o of block.outputs) {
    const n = portNum(o.port);
    if (n === null) continue;
    const idx = n - 1;
    const label = !isEmpty(o.label) ? o.label : (!isEmpty(o.route) ? o.route : '');
    const sent = label ? formatLabel(fmt.videohubOut, n, label) : (fmt.emptyNumbers ? formatLabel(fmt.videohubOut, n, '') : '');
    const row = { idx, label, sent, route: isEmpty(o.route) ? '' : o.route, to: [o.dstDev, o.dstPort].filter(x => x && !isEmpty(x)).join(' · '), src: null, how: null, note: '' };
    plan.outRows.push(row);
    if (sent) plan.outputs[idx] = sent;
    const o2 = ov[idx];
    if (o2 === 'skip') { row.how = 'skip'; continue; }
    if (o2 !== undefined && o2 !== null && o2 !== '') { row.src = Number(o2); row.how = 'manual'; plan.routes[idx] = row.src; continue; }
    // Route given as a number: a "Source #" column, or a route cell like "5" / "IN 5"
    const numSrc = portNum(o.routeNum) ?? (/^(?:in(?:put)?\s*)?\d{1,3}$/i.test(s(o.route)) ? portNum(o.route) : null);
    if (numSrc !== null) {
      row.src = numSrc - 1; row.how = 'number'; plan.routes[idx] = row.src;
      if (!row.route) row.route = `#${numSrc}`;
      continue;
    }
    if (!row.route) continue;
    const hits = byName[nameKey(row.route)];
    if (!hits) {
      row.how = 'unresolved'; row.note = `No input called "${row.route}"`;
      const k = nameKey(row.route);
      const near = Object.entries(byName).filter(([n]) => k.length >= 3 && n.length >= 3 && (n.startsWith(k) || k.startsWith(n)));
      if (near.length === 1) row.suggest = near[0][1][0].idx;
      continue;
    }
    const pick = hits[0];
    row.src = pick.idx; row.how = 'name'; plan.routes[idx] = pick.idx;
    if (hits.length > 1) row.note = `"${row.route}" is on inputs ${hits.map(h => h.idx + 1).join(', ')} — using ${pick.idx + 1}`;
  }
  const unresolved = plan.outRows.filter(r => r.how === 'unresolved');
  if (unresolved.length) plan.warnings.push(`${unresolved.length} output route(s) don't match an input name — pick them manually or they'll be left as they are.`);
  return plan;
}

/* ---------------- ATEM ---------------- */
function autoShort(label) {
  const t = s(label).toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  if (t.replace(/ /g, '').length <= 4) return t.replace(/ /g, '');
  const words = t.split(' ');
  const nums = words.filter(w => /^\d+$/.test(w)).map(w => String(parseInt(w, 10)));
  const alpha = words.filter(w => !/^\d+$/.test(w));
  const num = nums.join('');
  if (alpha.length === 0) return num.slice(0, 4);
  if (alpha.length === 1) return (alpha[0].slice(0, Math.max(1, 4 - num.length)) + num).slice(0, 4);
  const room = Math.max(0, 4 - num.length);
  const extra = alpha.slice(1).map(w => w[0]).join('').slice(0, Math.max(0, room - 1));
  return (alpha[0].slice(0, Math.max(1, room - extra.length)) + num + extra).slice(0, 4);
}

function atemPlan(block, opts = {}) {
  const ov = opts.overrides || {};
  const fmt = { ...DEFAULT_FORMAT, ...(opts.format || {}) };
  const shorts = ov.shorts || {};
  const plan = { type: 'atem', inputs: {}, aux: {}, auxNames: {}, inRows: [], outRows: [], warnings: [] };
  const byName = {};
  for (const i of block.inputs) {
    const n = portNum(i.port);
    if (n === null) continue;
    const usable = !isEmpty(i.label) && !/blocked/i.test(i.srcDev);
    const full = usable ? formatLabel(fmt.atem, n, i.label) : '';
    const long = full.slice(0, 20);
    const short = usable ? (shorts[n] || s(i.short) || autoShort(i.label)).slice(0, 4).toUpperCase() : '';
    plan.inRows.push({ id: n, label: long, short, shortManual: !!shorts[n], shortSheet: !shorts[n] && !!s(i.short), from: [i.srcDev, i.srcPort].filter(Boolean).join(' · '), trimmed: full.length > 20 });
    if (!usable) continue;
    plan.inputs[n] = { long, short };
    byName[nameKey(i.label)] = n;
  }
  for (const o of block.outputs) {
    const n = portNum(o.port);
    const label = !isEmpty(o.label) ? o.label : (!isEmpty(o.route) ? o.route : '');
    const row = { port: o.port, bus: n !== null ? n - 1 : null, label, route: isEmpty(o.route) ? '' : o.route,
      to: [o.dstDev, o.dstPort].filter(x => x && !isEmpty(x)).join(' · '), src: null, how: null };
    plan.outRows.push(row);
    if (n === null) { row.how = 'fixed'; continue; }           // M/E1, MVW1… are fixed outputs
    if (label) plan.auxNames[row.bus] = label.slice(0, 20);
    const o2 = ov.aux && ov.aux[row.bus];
    if (o2 === 'skip') { row.how = 'skip'; continue; }
    if (o2 !== undefined && o2 !== null && o2 !== '') { row.src = Number(o2); row.how = 'manual'; plan.aux[row.bus] = row.src; continue; }
    const k = nameKey(row.route);
    const id = portNum(o.routeNum) ?? byName[k] ?? ATEM_SOURCES[low(row.route)] ?? (/^\d{1,4}$/.test(s(row.route)) ? Number(row.route) : undefined);
    if (id !== undefined && (row.route || o.routeNum)) { row.src = id; row.how = 'name'; plan.aux[row.bus] = id; }
    else row.how = 'name-only';
  }
  const seen = {};
  plan.inRows.filter(r => r.short).forEach(r => { (seen[r.short] = seen[r.short] || []).push(r.id); });
  const dup = Object.entries(seen).filter(([, ids]) => ids.length > 1);
  if (dup.length) plan.warnings.push('Duplicate short names: ' + dup.map(([k, ids]) => `${k} (inputs ${ids.join(', ')})`).join('; ') + ' — click a short name to edit it.');
  const trimmed = plan.inRows.filter(r => r.trimmed);
  if (trimmed.length) plan.warnings.push(`${trimmed.length} ATEM input name(s) are longer than 20 characters and will be trimmed.`);
  return plan;
}

function buildPlan(block, type, opts) {
  if (type === 'videohub') return videohubPlan(block, opts);
  if (type === 'atem') return atemPlan(block, opts);
  return null;
}

function videohubLabelText(plan, current, size = 40) {
  const ins = { ...(current?.inputLabels || {}), ...plan.inputs };
  const outs = { ...(current?.outputLabels || {}), ...plan.outputs };
  const lines = [];
  for (let i = 0; i < size; i++) lines.push(`Input, ${i + 1}, ${i + 1} | ${ins[i] || ''}`.replace(/ $/, ''));
  for (let i = 0; i < size; i++) lines.push(`Output, ${i + 1}, ${i + 1} | ${outs[i] || ''}`.replace(/ $/, ''));
  return lines.join('\n') + '\n';
}

module.exports = { formatLabel, DEFAULT_FORMAT, analyze, analyzeLegacy, buildPlan, autoShort, guessType, videohubLabelText, ATEM_SOURCES };
