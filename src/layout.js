// Smart layout reader: finds input/output tables in any workbook layout.
//
// Handles:
//  • AB LIVE / BT master docs: one header row, inputs left + outputs right, [ AREA | Device ] block rows
//  • inputs on one tab and outputs on another ("Inputs"/"Outputs", "VH Inputs"/"VH Outputs", …)
//  • router tables: Destination | Dest Name | Source # | Source Name
//  • plain side-by-side tables grouped by title rows ("VIDEOHUB 1")
//  • flat lists: Device | Type | Port | Label | Short | Source
// Every table it finds is described in `tables`, so the UI can show how it was read and let the user
// override a column's role, the side (inputs/outputs), the device name, or ignore the table.
'use strict';

const TAG_RE = /^\[\s*[^\]]+\s*\]$/;
const IP_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;

const s = v => String(v ?? '').trim();
const low = v => s(v).toLowerCase().replace(/[\u2019']/g, '').replace(/\s+/g, ' ');
const hkey = v => low(v).replace(/[^a-z0-9#/ ]/g, ' ').replace(/\s+/g, ' ').trim();

const ROLES = ['port', 'label', 'short', 'route', 'routeNum', 'srcDev', 'srcPort', 'dstDev', 'dstPort', 'device', 'type', 'ignore'];
const ROLE_NAMES = {
  port: 'Port number', label: 'Label / name', short: 'Short name (ATEM)', route: 'Routed source (name)', routeNum: 'Routed source (number)',
  srcDev: 'Source device', srcPort: 'Source device port', dstDev: 'Destination device', dstPort: 'Destination device port',
  device: 'Device / group', type: 'Input or output (per row)', ignore: 'Ignore'
};

// header text → { role, side }  (side: 'in' | 'out' | '')
function roleOf(text) {
  const h = hkey(text);
  if (!h) return null;
  const side = /\b(in|input|inputs|source device)\b/.test(h) ? 'in' : /\b(out|output|outputs|dest|destination|dst|to|monitor)\b/.test(h) ? 'out' : '';
  if (/^(source|src|from) (device )?port$/.test(h) || h === 'source device port') return { role: 'srcPort', side: 'in' };
  if (/^(device port|dest ?port|destination port|to port|dest device port|destination device port)$/.test(h)) return { role: 'dstPort', side: 'out' };
  if (/^(source|src|from) (device|kit|equipment)$/.test(h)) return { role: 'srcDev', side: 'in' };
  if (/^(dest|destination|to) (device|kit|equipment)$/.test(h) || h === 'dest device') return { role: 'dstDev', side: 'out' };
  if (/^(source|src|from|routed from|input|in) ?(#|no|num|number|nr)$/.test(h) || h === 'src#' || h === 'source#') return { role: 'routeNum', side: 'out' };
  if (/^(short|short label|short name|abbr|abbrev|abbreviation|short code|4 char|4 letter)$/.test(h)) return { role: 'short', side: '' };
  if (/^(route|route ?\/ ?label|routed from|routing|route source|source|src|from|feed|source name|src name|source label|input source|patched from|patch|route name)$/.test(h)) return { role: 'route', side: 'out' };
  if (/^(device|router|switcher|system|kit|equipment|matrix|unit|frame)$/.test(h)) return { role: 'device', side: '' };
  if (/^(type|direction|i ?\/ ?o|io|kind|in ?\/ ?out)$/.test(h)) return { role: 'type', side: '' };
  if (/^(status|state|check|checked|done|connected|ok|tick|patched|notes?|comments?|format|resolution|signal|cable|tie ?line)$/.test(h)) return { role: 'ignore', side: '' };
  if (/^(#|no|nr|num|number|port|ch|channel|sdi|bnc|id|index|in|out|input|output|inputs|outputs|dest|destination|dst|router input|router output|(in|out|input|output|dest|destination|dst|router in|router out|port|sdi|bnc|ch) ?(#|no|num|number|nr|port))$/.test(h)) return { role: 'port', side };
  if (/^(label|labels|name|names|default label|description|desc|title|long name|long label|display name|router label|(input|output|in|out|dest|destination|dst|router|port|device) (label|name))$/.test(h)) return { role: 'label', side };
  return null;
}

// A cell that looks like a port id: 1, 01, IN 5, SDI 12, AUX 2, M/E1, MVW1
function portNum(v) {
  const t = s(v);
  if (/^\d{1,3}$/.test(t)) return parseInt(t, 10);
  const m = t.match(/^(?:in|input|out|output|sdi|bnc|src|dst|dest|aux|ch|port|#)\s*[-#.:]?\s*0*(\d{1,3})$/i);
  return m ? parseInt(m[1], 10) : null;
}
const looksLikePort = v => portNum(v) !== null || /^[A-Za-z/]{1,4}\s?\d{1,2}$/.test(s(v));

function isHeaderRow(row) {
  const cells = (row || []).map(s);
  const filled = cells.filter(Boolean);
  if (filled.length < 2) return null;
  if (filled.filter(c => /^\d+$/.test(c)).length > 1) return null;          // data, not header
  const roles = cells.map(roleOf);
  const known = roles.filter(r => r && r.role !== 'ignore');
  const hasPort = roles.some(r => r && r.role === 'port');
  const hasText = roles.some(r => r && ['label', 'route', 'srcDev', 'dstDev', 'short'].includes(r.role));
  if (known.length >= 2 && hasPort && hasText) return roles;
  return null;
}

function sideWords(text) {
  const h = hkey(text);
  let i = 0, o = 0;
  if (/\b(inputs?|sources?|ins|source device)\b/.test(h)) i++;
  if (/\b(outputs?|destinations?|dests?|outs|routing|routes?|monitors?)\b/.test(h)) o++;
  return { i, o };
}
const stripSide = t => s(t).replace(/\b(inputs?|outputs?|sources?|destinations?|dests?|ins|outs|i\/o|io)\b/gi, '').replace(/[\s\-–|:·]+$/, '').replace(/^[\s\-–|:·]+/, '').trim();

// Does the column under `c` (rows after h) mostly contain port-like values?
function portColumn(rows, h, c) {
  let n = 0, hit = 0;
  for (let r = h + 1; r < Math.min(rows.length, h + 60) && n < 30; r++) {
    const v = s((rows[r] || [])[c]);
    if (!v || TAG_RE.test(v)) continue;
    n++; if (looksLikePort(v)) hit++;
  }
  return n > 0 && hit / n >= 0.6;
}

function titleAbove(rows, h, a, b) {
  for (let r = h - 1; r >= Math.max(0, h - 3); r--) {
    const cells = (rows[r] || []).slice(a, b).map(s).filter(Boolean);
    if (cells.length === 1 && !TAG_RE.test(cells[0]) && !/^\d+$/.test(cells[0]) && !/(last )?updated|^date|version|^rev\b|:\s*\w+ \d{1,2},? \d{4}/i.test(cells[0])) return cells[0];
    if (cells.length > 1) return '';
  }
  return '';
}

// Split one header row into tables (segments)
function segmentsFor(rows, h, roles, sheetName, ov) {
  const width = Math.max(roles.length, ...rows.slice(h, h + 40).map(r => (r || []).length));
  let anchors = roles.map((r, c) => (r && r.role === 'port' && portColumn(rows, h, c) ? c : -1)).filter(c => c >= 0);
  if (!anchors.length) anchors = roles.map((r, c) => (r && r.role === 'port' ? c : -1)).filter(c => c >= 0).slice(0, 1);
  const segs = anchors.map((a, k) => ({ start: k === 0 ? 0 : a, end: k + 1 < anchors.length ? anchors[k + 1] : width, anchor: a }));
  const out = [];
  for (const g of segs) {
    const cols = {};
    let si = 0, so = 0;
    for (let c = g.start; c < g.end; c++) {
      const r = roles[c];
      if (!r) continue;
      if (r.side === 'in') si++; else if (r.side === 'out') so++;
      let role = c === g.anchor ? 'port' : r.role;
      // "Out | Destination | Source": a port-style header over a column of names is the label
      if (role === 'port' && c !== g.anchor) { if (portColumn(rows, h, c)) continue; role = 'label'; }
      if (role === 'label' && cols.label !== undefined) { cols.label2 = cols.label2 ?? c; continue; }   // keep first label, remember later one
      if (cols[role] === undefined) cols[role] = c;
    }
    // "Label" after a "Route" column is the output label (BT master doc: Route / Label … Label)
    if (cols.route !== undefined && cols.label !== undefined && cols.label2 !== undefined && cols.label < cols.route) cols.label = cols.label2;
    else if (cols.route !== undefined && cols.label2 !== undefined && cols.label2 > cols.route) cols.label = cols.label2;
    delete cols.label2;
    // "Input | Source Name": in an inputs table the name column is the label, not a route
    const portSide = roles[g.anchor] && roles[g.anchor].side;
    if (portSide === 'in' && cols.label === undefined && cols.route !== undefined && cols.routeNum === undefined && cols.dstDev === undefined &&
        /\b(name|label)\b/.test(hkey((rows[h] || [])[cols.route]))) { cols.label = cols.route; delete cols.route; }
    const title = titleAbove(rows, h, g.start, g.end);
    const tw = sideWords(title), sw = sideWords(sheetName);
    let side = '';
    if (cols.type !== undefined) side = 'both';
    else if (cols.route !== undefined || cols.routeNum !== undefined || cols.dstDev !== undefined) side = 'out';
    else if (tw.i !== tw.o) side = tw.i > tw.o ? 'in' : 'out';
    else if (portSide) side = portSide;
    else if (si !== so) side = si > so ? 'in' : 'out';
    else if (sw.i !== sw.o) side = sw.i > sw.o ? 'in' : 'out';
    out.push({ start: g.start, end: g.end, cols, side, title, headerText: roles.map((r, c) => s((rows[h] || [])[c])) });
  }
  // Router table: "Destination | Name | Source # | Source Name" → merge the source segment into the output one
  for (let k = 0; k + 1 < out.length; k++) {
    const a = out[k], b = out[k + 1];
    const bPortHdr = hkey((rows[h] || [])[b.cols.port]);
    if (a.side !== 'in' && a.cols.route === undefined && a.cols.routeNum === undefined &&
        /\b(source|src|input|in|from)\b/.test(bPortHdr) && /\b(dest|destination|output|out|to)\b/.test(hkey((rows[h] || [])[a.cols.port]))) {
      a.cols.routeNum = b.cols.port;
      if (b.cols.label !== undefined) a.cols.routeName = b.cols.label;
      a.side = 'out'; a.end = b.end;
      out.splice(k + 1, 1); k--;
    }
  }
  // If two segments are still undecided, assume inputs then outputs
  if (out.length === 2 && !out[0].side && !out[1].side) { out[0].side = 'in'; out[1].side = 'out'; }
  if (out.length === 2 && !out[0].side && out[1].side) out[0].side = out[1].side === 'out' ? 'in' : 'out';
  if (out.length === 2 && out[0].side && !out[1].side) out[1].side = out[0].side === 'in' ? 'out' : 'in';
  for (const g of out) if (!g.side) g.side = 'in';
  // Apply user overrides
  out.forEach((g, k) => {
    g.key = `${sheetName}!${h}:${g.start}`;
    g.auto = { side: g.side, cols: { ...g.cols } };
    const o = ov && ov[g.key];
    if (!o) return;
    if (o.ignore) g.ignore = true;
    if (o.side) g.side = o.side;
    if (o.device) g.device = o.device;
    if (o.roles) {
      const cols = {};
      for (const [c, role] of Object.entries(g.auto.cols).map(([r, c]) => [c, r])) cols[role] = Number(c);
      for (const [c, role] of Object.entries(o.roles)) {
        for (const k2 of Object.keys(cols)) if (cols[k2] === Number(c)) delete cols[k2];
        if (role && role !== 'ignore') cols[role] = Number(c);
      }
      g.cols = cols;
    }
  });
  return out;
}

const guessType = (text) => {
  const t = s(text).toLowerCase();
  if (/atem|switcher|constellation|vision mixer|\bm\/?e\b/.test(t)) return 'atem';
  if (/video ?hub|\bvh\b|\bvh ?\d+|smart ?hub|router|matrix|\d+ ?x ?\d+|\bsr\d*\b/.test(t)) return 'videohub';
  return '';
};

function parseSheet(name, rows, ov) {
  const tables = [];
  const devices = new Map();                   // key → device
  const dev = (key, label, extra) => {
    const k = key.toLowerCase();
    if (!devices.has(k)) devices.set(k, { key: k, name: label, tag: '', model: '', sheets: new Set([name]), inputs: [], outputs: [], tagged: false, ...extra });
    return devices.get(k);
  };
  let r = 0;
  while (r < rows.length) {
    const roles = isHeaderRow(rows[r]);
    if (!roles) { r++; continue; }
    const h = r;
    const segs = segmentsFor(rows, h, roles, name, ov);
    // find where this table ends: next header row, or 6 empty rows
    let end = rows.length, blank = 0;
    for (let q = h + 1; q < rows.length; q++) {
      if (isHeaderRow(rows[q])) { end = q; break; }
      const any = (rows[q] || []).some(c => s(c));
      blank = any ? 0 : blank + 1;
      if (blank >= 6) { end = q; break; }
    }
    let tag = null, tagModel = '';
    const titles = segs.map(() => null);
    for (let q = h + 1; q < end; q++) {
      const row = rows[q] || [];
      const cells = row.map(s);
      // A block row has a [ TAG ] but no port numbers (data rows can mention tags in Source Device columns)
      const hasPort = segs.some(g => g.cols.port !== undefined && looksLikePort(cells[g.cols.port]));
      const tagCell = hasPort ? null : cells.find(c => TAG_RE.test(c));
      if (tagCell) {
        tag = tagCell;
        const rest = cells.filter(c => c && c !== tagCell);
        tagModel = rest[rest.length - 1] || '';
        continue;
      }
      // Group title row across the whole table ("VIDEOHUB 1"): one text cell and no ports anywhere
      const filled = cells.filter(Boolean);
      if (!hasPort && filled.length === 1 && !/^\d+$/.test(filled[0]) && !/(last )?updated|^notes?\b/i.test(filled[0])) {
        tag = null; titles.fill(filled[0]);
        continue;
      }
      segs.forEach((g, k) => {
        if (g.ignore) return;
        const get = role => (g.cols[role] === undefined ? '' : s(row[g.cols[role]]));
        const port = get('port');
        // Group title row inside a table ("VIDEOHUB 1"): one text cell in the segment, no port
        if (!port) {
          const inSeg = cells.slice(g.start, g.end).filter(Boolean);
          if (inSeg.length === 1 && !/^\d+$/.test(inSeg[0]) && !tag) titles[k] = inSeg[0];
          return;
        }
        if (!looksLikePort(port)) return;
        let side = g.side;
        if (side === 'both') {
          const t = low(get('type'));
          side = /^(in|input|src|source)/.test(t) ? 'in' : /^(out|output|dst|dest|destination|aux|monitor)/.test(t) ? 'out' : '';
          if (!side) return;
        }
        // which device does this row belong to?
        let d;
        const devCell = get('device');
        if (g.device) d = dev('ov:' + g.device, g.device, { pairKey: 'ov:' + g.device.toLowerCase(), fromTitle: true });
        else if (tag) d = dev('tag:' + tag, tag.replace(/^\[\s*|\s*\]$/g, ''), { tag, tagged: true });
        else if (devCell) d = dev('col:' + devCell, devCell, { pairKey: 'col:' + devCell.toLowerCase(), fromTitle: true });
        else if (titles[k] || stripSide(g.title)) { const t = stripSide(titles[k] || g.title) || titles[k] || g.title; d = dev('title:' + t, t, { pairKey: t.toLowerCase(), fromTitle: true }); }
        else { const t = stripSide(name); d = dev('sheet:' + (t || '*'), t || name, { pairKey: t.toLowerCase() || '*' }); }
        if (tag && !d.model) d.model = tagModel;
        if (side === 'in') {
          d.inputs.push({ row: q, port, label: get('label'), short: get('short'), srcDev: get('srcDev'), srcPort: get('srcPort'), sheet: name });
        } else {
          d.outputs.push({ row: q, port, label: get('label'), route: get('route') || get('routeName'), routeNum: get('routeNum'),
            dstDev: get('dstDev'), dstPort: get('dstPort'), sheet: name });
        }
      });
    }
    for (const d of devices.values()) {
      d.hints = (d.hints || '') + ' ' + name + ' ' + segs.map(g => g.title + ' ' + g.headerText.join(' ')).join(' ');
      if (d.outputs.some(o => o.route || o.routeNum)) d.hasRoutes = true;
    }
    segs.forEach(g => tables.push({
      key: g.key, sheet: name, headerRow: h, start: g.start, end: g.end, side: g.side, title: g.title, ignore: !!g.ignore,
      device: g.device || '', cols: g.cols, auto: g.auto, headers: g.headerText.slice(g.start, g.end).map((t, i) => ({ col: g.start + i, text: t }))
    }));
    r = Math.max(end, h + 1);
  }
  return { tables, devices: [...devices.values()] };
}

function findIps(wb) {
  const ips = {};
  for (const name of wb.order) {
    for (const row of wb.sheets[name] || []) {
      const cells = (row || []).map(s);
      const ip = cells.find(x => IP_RE.test(x));
      if (!ip) continue;
      const tag = cells.find(x => TAG_RE.test(x));
      if (tag && !ips[tag]) ips[tag] = ip;
      // also "Device name | … | IP" rows without a tag
      const nameCell = cells.find(x => x && !IP_RE.test(x) && !/^\d+$/.test(x));
      if (nameCell && !ips['name:' + nameCell.toLowerCase()]) ips['name:' + nameCell.toLowerCase()] = ip;
    }
  }
  return ips;
}

function analyze(wb, overrides = {}) {
  const tables = [];
  const layouts = [];
  const loose = [];                             // untagged, sheet-named devices with only one side: pair across tabs
  for (const name of wb.order) {
    const p = parseSheet(name, wb.sheets[name] || [], overrides);
    tables.push(...p.tables);
    const keep = [];
    for (const d of p.devices) {
      if (d.pairKey !== undefined && (!d.inputs.length || !d.outputs.length)) loose.push(d);
      else keep.push(d);
    }
    if (keep.length) layouts.push({ name, blocks: keep });
  }
  // Pair one-sided tables across tabs: same name first ("VH1 Inputs" ↔ "VH1 Outputs"), then a lone inputs table with a lone outputs table
  const used = new Set();
  const ins = () => loose.filter(x => !used.has(x) && x.inputs.length && !x.outputs.length);
  const outs = () => loose.filter(x => !used.has(x) && x.outputs.length && !x.inputs.length);
  const pair = (a, b) => {
    used.add(a); used.add(b);
    const sheetA = [...a.sheets][0], sheetB = [...b.sheets][0];
    const named = [b, a].find(x => x.fromTitle) || [a, b].find(x => x.pairKey && x.pairKey !== '*');
    const nm = named ? named.name : 'Router';
    const lname = sheetA === sheetB ? sheetA : `${sheetA} + ${sheetB}`;
    layouts.push({ name: lname, blocks: [{ ...a, name: nm, sheets: new Set([sheetA, sheetB]), outputs: b.outputs, hints: (a.hints || '') + ' ' + (b.hints || '') }] });
  };
  for (const a of ins()) { const b = outs().find(x => x.pairKey === a.pairKey && x.pairKey !== '*'); if (b) pair(a, b); }
  for (const a of ins()) { const b = outs().find(x => x.pairKey === a.pairKey); if (b) pair(a, b); }
  if (ins().length === 1 && outs().length === 1) pair(ins()[0], outs()[0]);
  for (const d of loose) if (!used.has(d)) {
    const sh = [...d.sheets][0];
    const L = layouts.find(l => l.name === sh);
    if (L) L.blocks.push(d); else layouts.push({ name: sh, blocks: [d] });
  }
  const ips = findIps(wb);
  // finalise devices: id, type, model, IP
  const ids = new Set();
  for (const L of layouts) {
    for (const b of L.blocks) {
      let tag = b.tag || `[ ${b.name} ]`;
      if (!b.tagged && ids.has(tag)) tag = `[ ${b.name} · ${L.name} ]`;
      ids.add(tag);
      b.tag = tag;
      b.name = b.tag.replace(/^\[\s*|\s*\]$/g, '');
      const videoish = /\b(inputs?|outputs?|router|routing|sdi|video|i\/o|patch|matrix|sources?|destinations?|crosspoint)\b/i.test(b.hints || '');
      b.type = guessType(`${b.tag} ${b.model}`) || (b.tagged ? 'ignore' : (guessType(`${L.name} ${b.hints || ''}`) || (videoish ? 'videohub' : 'ignore')));
      b.sheets = [...(b.sheets || [])];
      if (!ips[b.tag] && ips['name:' + b.name.toLowerCase()]) ips[b.tag] = ips['name:' + b.name.toLowerCase()];
    }
  }
  // Put the layout with the most controllable devices first
  layouts.sort((x, y) => score(y) - score(x));
  return { sheets: layouts, tables, ips, roles: ROLES, roleNames: ROLE_NAMES };
}
function score(L) { return L.blocks.filter(b => b.type !== 'ignore').length * 1000 + L.blocks.reduce((n, b) => n + b.inputs.length + b.outputs.length, 0); }

module.exports = { analyze, roleOf, portNum, guessType, ROLES, ROLE_NAMES };
