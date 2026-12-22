'use strict';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const DEFAULT_FORMAT = { videohubIn: '{NN} | {label}', videohubOut: '{NN} | {label}', atem: '{label}', emptyNumbers: true };

const S = {
  settings: {},
  source: null, wb: null, analysis: null,
  sheet: null,          // { name, blocks }
  plans: {},            // tag → plan
  live: {},             // tag → { connected, state }
  tab: null,
  autoTimer: null
};

const ATEM_NAMES = { 0: 'Black', 1000: 'Bars', 2001: 'Color 1', 2002: 'Color 2', 3010: 'MP1', 3011: 'MP1 Key', 3020: 'MP2', 3021: 'MP2 Key',
  6000: 'SuperSource', 6001: 'SuperSource 2', 10010: 'M/E1 PGM', 10011: 'M/E1 PVW', 10020: 'M/E2 PGM', 10021: 'M/E2 PVW',
  10030: 'M/E3 PGM', 10031: 'M/E3 PVW', 10040: 'M/E4 PGM', 10041: 'M/E4 PVW' };
for (let i = 1; i <= 4; i++) ATEM_NAMES[7000 + i] = 'Clean Feed ' + i;

/* ---------- small helpers ---------- */
function log(msg, level = 'info') {
  const el = document.createElement('div');
  el.className = level;
  el.innerHTML = `<time>${new Date().toLocaleTimeString()}</time>${esc(msg)}`;
  $('log').appendChild(el); $('log').scrollTop = 1e9;
}
function confirmBox(title, html, yes = 'Send') {
  return new Promise(res => {
    $('mTitle').textContent = title; $('mBody').innerHTML = html; $('mYes').textContent = yes; $('modal').hidden = false;
    const done = v => { $('modal').hidden = true; $('mYes').onclick = $('mNo').onclick = null; res(v); };
    $('mYes').onclick = () => done(true); $('mNo').onclick = () => done(false);
  });
}
const saveSettings = (patch) => window.rb.setSettings(patch).then(s => (S.settings = s));
const devCfg = (tag) => (S.settings.devices || {})[tag] || {};
async function setDevCfg(tag, patch) {
  const devices = { ...(S.settings.devices || {}) };
  devices[tag] = { ...devices[tag], ...patch };
  await saveSettings({ devices });
}
const docKey = () => {
  const p = S.source?.path || '';
  const m = p.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  return m ? 'gs:' + m[1] : 'file:' + p;
};
const readOv = () => (S.settings.readOverrides || {})[docKey()] || {};
async function setReadOv(key, fn) {
  const all = { ...(S.settings.readOverrides || {}) };
  const doc = { ...(all[docKey()] || {}) };
  const cur = { ...(doc[key] || {}) };
  fn(cur);
  if (!cur.side && !cur.device && !cur.ignore && !(cur.roles && Object.keys(cur.roles).length)) delete doc[key]; else doc[key] = cur;
  all[docKey()] = doc;
  await saveSettings({ readOverrides: all });
}
const ovKey = (tag) => `${S.sheet?.name}::${tag}`;
const getOv = (tag) => (S.settings.overrides || {})[ovKey(tag)] || { routes: {}, aux: {}, shorts: {} };
async function setOv(tag, fn) {
  const all = { ...(S.settings.overrides || {}) };
  const o = JSON.parse(JSON.stringify(getOv(tag)));
  fn(o); all[ovKey(tag)] = o;
  await saveSettings({ overrides: all });
}
function fmt() { return { videohubIn: $('fVhIn').value, videohubOut: $('fVhOut').value, atem: $('fAtem').value, emptyNumbers: $('fEmpty').checked }; }
function typeOf(block) { return devCfg(block.tag).type || block.type; }
function controllable() { return (S.sheet?.blocks || []).filter(b => ['videohub', 'atem'].includes(typeOf(b))); }

/* ---------- loading ---------- */
async function loadWorkbook(wb, keepSheet) {
  S.wb = wb;
  S.source = { kind: wb.gsheet ? 'gsheet' : 'file', path: wb.path };
  $('fileName').textContent = wb.gsheet ? 'Google Sheet' : wb.path.split(/[\\/]/).pop();
  $('fileName').title = wb.path;
  $('lastPull').textContent = new Date().toLocaleTimeString();
  $('btnRefresh').disabled = false;
  S.analysis = await window.rb.analyze({ wb: { order: wb.order, sheets: wb.sheets }, overrides: readOv() });
  $('btnRead').disabled = false;
  const sel = $('sheetSel');
  if (!S.analysis.sheets.length) {
    sel.innerHTML = '<option>No input/output tables found</option>'; sel.disabled = true;
    log('No input/output tables were recognised. Open "How the sheet was read" to see what was found, or check the sheet has a header row such as "# | Label | Source".', 'warn');
    S.sheet = null; renderAll(); return;
  }
  sel.innerHTML = S.analysis.sheets.map(s => `<option>${esc(s.name)}</option>`).join('');
  sel.disabled = S.analysis.sheets.length < 2;
  const names = S.analysis.sheets.map(s => s.name);
  const want = [keepSheet, S.settings.lastSheet].find(n => n && names.includes(n)) || names[0];
  await selectSheet(want, true);
}
async function selectSheet(name, quiet) {
  S.sheet = S.analysis.sheets.find(s => s.name === name);
  $('sheetSel').value = name;
  saveSettings({ lastSheet: name });
  const ctl = controllable();
  if (!S.tab || !ctl.find(b => b.tag === S.tab)) S.tab = ctl[0]?.tag || null;
  await rebuildPlans();
  if (!quiet) log(`Tab "${name}"`);
  else log(`Loaded "${name}" — ${S.sheet.blocks.length} blocks, ${ctl.length} controllable`, 'ok');
}
async function rebuildPlans() {
  S.plans = {};
  for (const b of controllable()) {
    const t = typeOf(b), ov = getOv(b.tag);
    S.plans[b.tag] = await window.rb.plan({
      block: b, type: t,
      opts: { format: fmt(), overrides: t === 'videohub' ? ov.routes : { aux: ov.aux, shorts: ov.shorts } }
    });
  }
  renderAll();
}
async function refresh(silent) {
  if (!S.source) return;
  try {
    const wb = S.source.kind === 'gsheet' ? await window.rb.loadGsheet(S.source.path) : await window.rb.openPath(S.source.path);
    if (!wb) throw new Error('File not found');
    const before = JSON.stringify(S.plans);
    await loadWorkbook(wb, S.sheet?.name);
    const changed = before !== JSON.stringify(S.plans);
    if (!silent || changed) log(changed ? 'Sheet updated — preview refreshed (nothing sent yet)' : 'Sheet pulled — no changes', changed ? 'warn' : 'info');
  } catch (e) { log('Update failed: ' + e.message, 'err'); }
}

/* ---------- change counting ---------- */
function changes(tag) {
  const p = S.plans[tag], L = S.live[tag];
  if (!p) return null;
  const force = $('oForce').checked;
  const st = L && L.connected ? L.state : null;
  const cnt = (want, have, on) => on ? Object.entries(want).filter(([k, v]) => force || !st || have?.[k] !== v).length : 0;
  if (p.type === 'videohub') {
    return {
      inputs: cnt(p.inputs, st?.inputLabels, $('oVhIn').checked),
      outputs: cnt(p.outputs, st?.outputLabels, $('oVhOut').checked),
      routes: cnt(p.routes, st?.routing, $('oVhRoute').checked)
    };
  }
  const names = $('oAtemNames').checked ? Object.entries(p.inputs).filter(([id, i]) => force || !st || st.inputs?.[id]?.longName !== i.long || st.inputs?.[id]?.shortName !== i.short).length : 0;
  return { names, auxNames: $('oAtemAuxN').checked ? Object.keys(p.auxNames).length : 0, aux: cnt(p.aux, st?.aux, $('oAtemAux').checked) };
}
const total = c => (c ? Object.values(c).reduce((a, b) => a + b, 0) : 0);

/* ---------- rendering ---------- */
function renderAll() { renderDevices(); renderTabs(); renderView(); }

function renderDevices() {
  const blocks = S.sheet?.blocks || [];
  const ctl = controllable();
  const others = blocks.filter(b => !ctl.includes(b));
  if (!blocks.length) { $('devList').innerHTML = '<p class="hint">No device blocks loaded.</p>'; $('othersWrap').hidden = true; return; }
  $('devList').innerHTML = ctl.length ? ctl.map(b => {
    const cfg = devCfg(b.tag), L = S.live[b.tag] || {};
    const ip = cfg.ip || S.analysis.ips[b.tag] || '';
    const c = changes(b.tag), n = total(c);
    return `<div class="devcard ${S.tab === b.tag ? 'sel' : ''}" data-tag="${esc(b.tag)}">
      <div class="devhead"><span class="dot ${L.connected ? 'on' : L.err ? 'err' : ''}"></span><span class="tag">${esc(b.name)}</span></div>
      ${L.connected ? `<div class="chg ${n ? '' : 'zero'}">${n ? n + ' changes to send' : 'In sync with the sheet'}</div>` : ''}
      <div class="sub"><span class="model" title="${esc(b.model || '')}">${esc(b.model || '')}</span>
        <select data-act="type" title="Device type"><option value="videohub" ${typeOf(b) === 'videohub' ? 'selected' : ''}>Videohub</option><option value="atem" ${typeOf(b) === 'atem' ? 'selected' : ''}>ATEM</option><option value="ignore">Ignore</option></select></div>
      <input class="ipbox" data-act="ip" value="${esc(ip)}" placeholder="IP address" spellcheck="false">
      <div class="devbtns ${typeOf(b) === 'videohub' ? 'three' : ''}">
        <button class="btn sm ${L.connected ? '' : 'primary'}" data-act="conn">${L.connected ? 'Disconnect' : 'Connect'}</button>
        ${typeOf(b) === 'videohub' ? `<button class="btn sm" data-act="reset" ${L.connected ? '' : 'disabled'} title="Set every label to just its number">Reset</button>` : ''}
        <button class="btn sm primary send" data-act="send" ${L.connected ? '' : 'disabled'} title="Send to ${esc(b.name)}">Send</button>
      </div>
    </div>`;
  }).join('') : '<p class="hint">No Videohub or ATEM blocks detected in this tab. Set a block\'s type under "Other blocks".</p>';
  $('othersWrap').hidden = !others.length;
  $('othersN').textContent = others.length;
  $('othersList').innerHTML = others.map(b => `<div class="orow" data-tag="${esc(b.tag)}"><span>${esc(b.tag)}</span>
    <select data-act="type"><option value="ignore">Ignore</option><option value="videohub">Videohub</option><option value="atem">ATEM</option></select></div>`).join('');
  $('sendAll').disabled = !ctl.some(b => S.live[b.tag]?.connected);
}

function renderTabs() {
  const ctl = controllable();
  $('tabs').innerHTML = ctl.map(b => {
    const p = S.plans[b.tag];
    const L = S.live[b.tag];
    const n = p?.outRows.filter(r => r.how === 'unresolved').length || 0;
    return `<button data-tag="${esc(b.tag)}" class="${S.tab === b.tag ? 'on' : ''}"><span class="dot ${L?.connected ? 'on' : ''}"></span>${esc(b.name)}` +
      `${n ? ` <span class="n warn has" title="unresolved routes">${n}</span>` : ''}</button>`;
  }).join('');
}

function renderView() {
  const view = $('view');
  const b = controllable().find(x => x.tag === S.tab);
  const p = b && S.plans[b.tag];
  if (!b || !p) {
    if (S.sheet) view.innerHTML = '<div class="empty"><div class="eyebrow">Devices</div><h2>No device selected</h2><p>Pick a Videohub or ATEM block on the left.</p></div>';
    return;
  }
  const scroll = S.renderedTab === b.tag ? view.scrollTop : 0;
  S.renderedTab = b.tag;
  const L = S.live[b.tag] || {};
  const area = b.name.includes('|') ? b.name.split('|')[0].trim() : '';
  const dev = b.name.includes('|') ? b.name.split('|').slice(1).join('|').trim() : b.name;
  const head = `<div class="blockhead"><div class="lower-third"><span class="bar"></span><span class="name">${esc(dev)}</span>
      <span class="role"><span class="dot ${L.connected ? 'on' : ''}"></span>${esc([area, b.model, L.connected ? 'Connected' : 'Offline'].filter(Boolean).join(' · '))}</span></div>
    <div class="acts">${p.type === 'videohub' ? `<button class="btn xs" data-act="reset" ${L.connected ? '' : 'disabled'}>Reset labels</button><button class="btn xs" data-act="exportTxt">Export labels .txt</button>` : ''}</div></div>` +
    (p.warnings.length ? `<ul class="warnlist">${p.warnings.map(w => `<li>${esc(w)}</li>`).join('')}</ul>` : '');
  view.innerHTML = head + (p.type === 'videohub' ? vhView(b, p, L) : atemView(b, p, L));
  view.scrollTop = scroll;
}

function changedPill(isChanged, connected) {
  if (!connected) return '<span class="pill new">Planned</span>';
  return isChanged ? '<span class="pill chg">Change</span>' : '<span class="pill same">OK</span>';
}

function vhView(b, p, L) {
  const st = L.connected ? L.state : null;
  const nIn = Math.max(p.inRows.length, st?.inputs || 0);
  const inName = i => `${i + 1} · ${p.inRows.find(r => r.idx === i)?.label || st?.inputLabels?.[i] || ''}`;
  const ins = p.inRows.map(r => {
    const want = p.inputs[r.idx], cur = st?.inputLabels?.[r.idx];
    const chg = want !== undefined && want !== cur;
    return `<tr class="${st && chg ? 'changed' : ''}"><td class="num">${r.idx + 1}</td>
      <td>${want !== undefined ? esc(want) : '<span class="cur">—</span>'}${st && chg && cur ? `<div class="cur strike">${esc(cur)}</div>` : ''}
      ${r.from ? `<div class="cur">${esc(r.from)}</div>` : ''}</td>
      <td class="st">${want === undefined ? '' : changedPill(chg, !!st)}</td></tr>`;
  }).join('');
  const options = (sel) => Array.from({ length: nIn }, (_, i) => `<option value="${i}" ${sel === i ? 'selected' : ''}>${esc(inName(i))}</option>`).join('');
  const outs = p.outRows.map(r => {
    const want = p.outputs[r.idx], cur = st?.outputLabels?.[r.idx];
    const route = p.routes[r.idx], curR = st?.routing?.[r.idx];
    const lblChg = want !== undefined && want !== cur;
    const rtChg = route !== undefined && route !== curR;
    const locked = st?.locks?.[r.idx] === 'L' || st?.locks?.[r.idx] === 'O';
    const cls = r.how === 'manual' ? 'manual' : r.how === 'unresolved' ? 'unres' : '';
    const autoLabel = (r.how === 'name' || r.how === 'number') ? `Auto · ${inName(r.src)}` : r.how === 'manual' ? 'Auto (from sheet)' : r.route ? `Auto · no match` : 'Auto · nothing in sheet';
    const sel = `<select class="rsel ${cls}" data-act="route" data-out="${r.idx}">
      <option value="">${esc(autoLabel)}</option>
      <option value="skip" ${r.how === 'skip' ? 'selected' : ''}>Leave as it is</option>
      ${options(r.how === 'manual' ? r.src : -1)}</select>`;
    let status = '';
    if (r.how === 'unresolved') status = '<span class="pill unres">No match</span>';
    else if (r.how === 'manual') status = '<span class="pill man">Manual</span>';
    if (want !== undefined || route !== undefined) status += ' ' + changedPill(lblChg || rtChg, !!st);
    return `<tr class="${st && (lblChg || rtChg) ? 'changed' : ''}"><td class="num">${r.idx + 1}</td>
      <td>${want !== undefined ? esc(want) : '<span class="cur">—</span>'}${st && lblChg && cur ? `<div class="cur strike">${esc(cur)}</div>` : ''}
        ${r.to ? `<div class="cur">→ ${esc(r.to)}</div>` : ''}</td>
      <td class="arrow">◀</td>
      <td>${r.route ? `<div class="cur">sheet: ${esc(r.route)}</div>` : ''}${sel}
        ${st && curR !== undefined ? `<div class="cur ${rtChg ? 'strike' : ''}">now: ${esc(inName(curR))}</div>` : ''}
        ${r.note ? `<div class="note">${esc(r.note)}</div>` : ''}
        ${r.suggest !== undefined && r.how === 'unresolved' ? `<div class="sug" data-act="suggest" data-out="${r.idx}" data-in="${r.suggest}">Use ${esc(inName(r.suggest))}?</div>` : ''}
        <div class="pills">${status}${locked ? ' <span class="pill lock">Locked</span>' : ''}</div></td></tr>`;
  }).join('');
  return `<div class="split">
    <div><div class="section-h">Inputs · ${p.inRows.length}</div><table><thead><tr><th>In</th><th>Label sent</th><th></th></tr></thead><tbody>${ins}</tbody></table></div>
    <div><div class="section-h">Outputs · ${p.outRows.length}</div><table><thead><tr><th>Out</th><th>Label sent</th><th class="arrowh"></th><th>Source</th></tr></thead><tbody>${outs}</tbody></table></div>
  </div>`;
}

function atemSrcName(p, st, id) {
  if (id >= 1 && id <= 999) return `${id} · ${p.inputs[id]?.long || st?.inputs?.[id]?.longName || 'Input ' + id}`;
  return ATEM_NAMES[id] || String(id);
}
function atemView(b, p, L) {
  const st = L.connected ? L.state : null;
  const ins = p.inRows.map(r => {
    const want = p.inputs[r.id], cur = st?.inputs?.[r.id];
    const chg = want && (!cur || cur.longName !== want.long || cur.shortName !== want.short);
    return `<tr class="${st && chg ? 'changed' : ''}"><td class="num">${r.id}</td>
      <td>${want ? esc(want.long) : '<span class="cur">—</span>'}${st && chg && cur ? `<div class="cur strike">${esc(cur.longName)}</div>` : ''}
        ${r.from ? `<div class="cur">${esc(r.from)}</div>` : ''}</td>
      <td>${want ? `<input class="short ${r.shortManual ? 'manual' : ''}" data-act="short" data-id="${r.id}" value="${esc(want.short)}" maxlength="4" spellcheck="false">` : ''}
        ${st && chg && cur && cur.shortName !== want?.short ? `<div class="cur strike">${esc(cur.shortName)}</div>` : ''}</td>
      <td class="st">${want ? changedPill(chg, !!st) : ''}</td></tr>`;
  }).join('');
  const srcOpts = (sel) => {
    const ids = [...Object.keys(p.inputs).map(Number), ...Object.keys(ATEM_NAMES).map(Number)];
    return ids.map(id => `<option value="${id}" ${sel === id ? 'selected' : ''}>${esc(atemSrcName(p, st, id))}</option>`).join('');
  };
  const outs = p.outRows.map(r => {
    if (r.how === 'fixed') {
      return `<tr><td class="num">${esc(r.port)}</td><td>${esc(r.label)}${r.to ? `<div class="cur">→ ${esc(r.to)}</div>` : ''}</td>
        <td><span class="pill fixed">Fixed output</span></td></tr>`;
    }
    const src = p.aux[r.bus], cur = st?.aux?.[r.bus];
    const chg = src !== undefined && src !== cur;
    const sel = `<select class="rsel ${r.how === 'manual' ? 'manual' : ''}" data-act="aux" data-bus="${r.bus}">
      <option value="">${r.how === 'name' ? 'Auto · ' + esc(atemSrcName(p, st, r.src)) : 'Auto · name only'}</option>
      <option value="skip" ${r.how === 'skip' ? 'selected' : ''}>Leave as it is</option>${srcOpts(r.how === 'manual' ? r.src : -1)}</select>`;
    return `<tr class="${st && chg ? 'changed' : ''}"><td class="num">AUX ${r.bus + 1}</td>
      <td>${esc(r.label || '—')}${r.to ? `<div class="cur">→ ${esc(r.to)}</div>` : ''}</td>
      <td>${sel}${st && cur !== undefined ? `<div class="cur ${chg ? 'strike' : ''}">now: ${esc(atemSrcName(p, st, cur))}</div>` : ''}
        <div class="pills">${src !== undefined ? changedPill(chg, !!st) : '<span class="pill fixed">Name only</span>'}</div></td></tr>`;
  }).join('');
  return `<div class="split">
    <div><div class="section-h">Inputs · ${p.inRows.length}</div><table><thead><tr><th>In</th><th>Long name</th><th>Short</th><th></th></tr></thead><tbody>${ins}</tbody></table></div>
    <div><div class="section-h">Outputs</div><table><thead><tr><th>Out</th><th>Name</th><th>Aux source</th></tr></thead><tbody>${outs}</tbody></table>
    <p class="hint">Aux names are sent as the ATEM output labels. An aux is only re-routed when its Route / Label matches an ATEM input name (or PGM, PVW, Clean Feed…), or when you pick a source.</p></div>
  </div>`;
}

/* ---------- connecting & sending ---------- */
async function toggleConn(tag) {
  const b = controllable().find(x => x.tag === tag);
  const L = S.live[tag] || (S.live[tag] = {});
  if (L.connected) { await window.rb.disconnect(tag); return; }
  // Read the IP straight from the box so an edit is used even before it's saved
  const box = document.querySelector(`.devcard[data-tag="${CSS.escape(tag)}"] [data-act=ip]`);
  const ip = ((box && box.value) || devCfg(tag).ip || S.analysis.ips[tag] || '').trim();
  if (box && box.value.trim() !== (devCfg(tag).ip || '')) setDevCfg(tag, { ip: box.value.trim() });
  if (!ip) { log(`${tag}: enter an IP address first`, 'warn'); return; }
  log(`Connecting to ${tag} at ${ip}…`);
  try {
    L.state = await window.rb.connect({ id: tag, type: typeOf(b), ip });
    L.connected = true; L.err = false;
    log(`${tag} connected${L.state?.model ? ' — ' + L.state.model : ''}`, 'ok');
  } catch (e) { L.err = true; log(`${tag}: ${String(e.message).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`, 'err'); }
  renderAll();
}

function optsFor(type) {
  const force = $('oForce').checked;
  return type === 'videohub'
    ? { inputs: $('oVhIn').checked, outputs: $('oVhOut').checked, routes: $('oVhRoute').checked, force }
    : { names: $('oAtemNames').checked, auxNames: $('oAtemAuxN').checked, aux: $('oAtemAux').checked, force };
}
function summary(tags) {
  return tags.map(tag => {
    const c = changes(tag), p = S.plans[tag];
    const items = p.type === 'videohub'
      ? [`Input labels: ${c.inputs}`, `Output labels: ${c.outputs}`, `<b>Routes: ${c.routes}</b>`]
      : [`Input names: ${c.names}`, `Aux names: ${c.auxNames}`, `<b>Aux routes: ${c.aux}</b>`];
    return `<p><b>${esc(tag)}</b></p><ul>${items.map(i => `<li>${i}</li>`).join('')}</ul>`;
  }).join('') + '<p class="hint">Routing changes go to air immediately. Unresolved routes are left as they are.</p>';
}
function numberOnly(pattern, n) {
  return pattern.replace(/\{NNN\}/g, String(n).padStart(3, '0')).replace(/\{NN\}/g, String(n).padStart(2, '0'))
    .replace(/\{N\}/g, String(n)).replace(/\{label\}/gi, '').replace(/\s+$/, '');
}
async function resetLabels(tag) {
  const L = S.live[tag];
  if (!L?.connected) return;
  const st = L.state || {};
  const nIn = st.inputs || 40, nOut = st.outputs || 40;
  const ok = await confirmBox('Reset labels', `<p><b>${esc(tag)}</b></p>
    <p>Sets every label to just its number — <span class="mono">${esc(numberOnly($('fVhIn').value, 1))}</span>, <span class="mono">${esc(numberOnly($('fVhIn').value, 2))}</span> … <span class="mono">${esc(numberOnly($('fVhIn').value, nIn))}</span>. Routing is not touched.</p>
    <label class="chk"><input type="checkbox" id="rIn" checked> All ${nIn} input labels</label>
    <label class="chk"><input type="checkbox" id="rOut" checked> All ${nOut} output labels</label>`, 'Reset');
  if (!ok) return;
  const doIn = $('rIn').checked, doOut = $('rOut').checked;
  const plan = { type: 'videohub', inputs: {}, outputs: {}, routes: {} };
  if (doIn) for (let i = 1; i <= nIn; i++) plan.inputs[i - 1] = numberOnly($('fVhIn').value, i);
  if (doOut) for (let o = 1; o <= nOut; o++) plan.outputs[o - 1] = numberOnly($('fVhOut').value, o);
  try {
    const r = await window.rb.apply({ id: tag, plan, opts: { inputs: doIn, outputs: doOut, routes: false, force: true } });
    log(`${tag}: labels reset — ${r.join(', ') || 'nothing to send'}`, 'ok');
  } catch (e) { log(`${tag}: ${String(e.message).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`, 'err'); }
}

async function send(tags) {
  tags = tags.filter(t => S.live[t]?.connected);
  if (!tags.length) return;
  await rebuildPlans();
  if (!(await confirmBox(tags.length > 1 ? 'Take all' : 'Send', summary(tags)))) return;
  // Routers first so downstream names line up with what's arriving
  tags.sort((a, b) => (S.plans[a].type === 'videohub' ? 0 : 1) - (S.plans[b].type === 'videohub' ? 0 : 1));
  for (const tag of tags) {
    try {
      const r = await window.rb.apply({ id: tag, plan: S.plans[tag], opts: optsFor(S.plans[tag].type) });
      log(r.length ? `${tag}: sent ${r.join(', ')}` : `${tag}: already matches the sheet`, 'ok');
    } catch (e) { log(`${tag}: ${e.message}`, 'err'); }
  }
}

/* ---------- updates (automatic: see src/autoupdate.js) ---------- */
let U = { state: 'idle' }, hideUpd = '', loggedUpd = '';
function shortNotes(md) {
  return String(md || '').replace(/\r/g, '').split('\n').map(l => l.replace(/^[#>*\-\s|]+/, '').trim())
    .filter(l => l && !/^(download|platform|---|mac|windows|if this build|\*\*)/i.test(l)).slice(0, 3).join(' · ');
}
function drawUpdate(u) {
  if (u) U = u; const auto = $('updAuto').checked, v = 'v' + U.version;
  $('updLatest').textContent = U.version ? v : '—';
  $('updStatus').textContent = { idle: 'Not checked yet.', checking: 'Checking…', latest: `You're on the latest version. Checked ${new Date(U.checkedAt || Date.now()).toLocaleTimeString()}.`,
    downloading: `Downloading ${v}, ${U.pct || 0}%`, ready: `${v} is ready. ${auto ? 'It installs when you close the app, or you can restart now.' : 'Restart to install it.'}`, manual: `${v} is available. ${U.why}`, error: U.error }[U.state];
  $('updCheck').disabled = ['checking', 'downloading'].includes(U.state);
  const act = U.state === 'ready' ? 'Restart now' : U.state === 'manual' ? 'Open download page' : '';
  $('updGo').hidden = !act; $('updGo').textContent = $('tGo').textContent = act || 'Restart now';
  const show = !!act && hideUpd !== U.version; $('updToast').hidden = !show;
  if (!show) return;
  $('tVer').textContent = v; $('tNotes').textContent = shortNotes(U.notes);
  $('tProg').textContent = U.state === 'manual' ? U.why : auto ? 'Installs when you close the app.' : 'Restart to install it.';
  if (loggedUpd !== U.version) { loggedUpd = U.version; log(`Update ${v} is ${U.state === 'ready' ? 'ready to install' : 'available'}`, 'ok'); }
}
async function installUpdate() {
  if (U.state === 'manual') return window.rb.openUrl(U.url);
  if (Object.values(S.live).some(l => l.connected) && !(await confirmBox('Update RouteBridge', '<p>Restart now to install the update?</p><p class="hint">Connected devices will be disconnected. Nothing on them changes.</p>', 'Restart now'))) return;
  try { await window.rb.installUpdate(); } catch (e) { const m = String(e.message).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''); $('tProg').textContent = m; log(m, 'warn'); }
}
window.rb.on('upd:state', drawUpdate);
$('updCheck').onclick = () => window.rb.checkUpdate();
$('updGo').onclick = $('tGo').onclick = installUpdate;
$('tLater').onclick = () => { hideUpd = U.version; drawUpdate(); };
$('tNotesBtn').onclick = () => U.url && window.rb.openUrl(U.url);
$('updAuto').onchange = async () => { await saveSettings({ autoUpdateCheck: $('updAuto').checked }); drawUpdate(); if ($('updAuto').checked) window.rb.checkUpdate(); };

/* ---------- how the sheet was read ---------- */
const colLetter = (c) => { let t = ''; c++; while (c > 0) { const m = (c - 1) % 26; t = String.fromCharCode(65 + m) + t; c = Math.floor((c - 1) / 26); } return t; };
const SIDE_NAMES = { in: 'Inputs', out: 'Outputs', both: 'Both (a Type column says which)' };
function renderReadPanel() {
  const a = S.analysis; if (!a) return;
  const ov = readOv();
  const roleNames = a.roleNames || {};
  const deviceOf = (t) => {
    const names = new Set();
    for (const L of a.sheets) for (const b of L.blocks) {
      if ([...b.inputs, ...b.outputs].some(x => x.sheet === t.sheet && x.row > t.headerRow)) names.add(b.name);
    }
    return [...names];
  };
  if (!a.tables.length) { $('readBody').innerHTML = '<div class="empty" style="margin:30px auto"><h2>No tables found</h2><p>RouteBridge looks for a header row with a port column (#, In, Out, Port, Destination…) and a name column (Label, Name, Source…).</p></div>'; return; }
  $('readBody').innerHTML = a.tables.map(t => {
    const o = ov[t.key] || {};
    const byCol = {}; for (const [role, c] of Object.entries(t.cols)) byCol[c] = role;
    const cols = t.headers.filter(hc => hc.text || byCol[hc.col] !== undefined).map(hc => {
      const role = byCol[hc.col] === 'routeName' ? 'route' : (byCol[hc.col] || '');
      const changed = o.roles && o.roles[hc.col] !== undefined;
      return `<div class="rcol"><div class="ch"><span title="${esc(hc.text)}">${esc(hc.text || '(no header)')}</span><span>${colLetter(hc.col)}</span></div>
        <select data-k="${esc(t.key)}" data-col="${hc.col}" data-act="role" class="${changed ? 'changed' : role ? 'used' : ''}">
          <option value="">— not used —</option>${(a.roles || []).filter(r => r !== 'ignore').map(r => `<option value="${r}" ${r === role ? 'selected' : ''}>${esc(roleNames[r] || r)}</option>`).join('')}
        </select></div>`;
    }).join('');
    const devs = deviceOf(t);
    return `<div class="rtab ${t.ignore ? 'off' : ''}">
      <div class="rh"><b>${esc(t.sheet)}</b><span class="m">header row ${t.headerRow + 1} · columns ${colLetter(t.start)}–${colLetter(t.end - 1)}${t.title ? ' · "' + esc(t.title) + '"' : ''}</span>
        ${Object.keys(o).length ? '<span class="ovr">edited</span>' : ''}<span class="sp"></span>
        <select data-k="${esc(t.key)}" data-act="side">${['in', 'out', 'both'].map(v => `<option value="${v}" ${t.side === v ? 'selected' : ''}>${SIDE_NAMES[v]}</option>`).join('')}</select>
        <input class="dev" data-k="${esc(t.key)}" data-act="device" placeholder="Device name: automatic" value="${esc(o.device || '')}" spellcheck="false">
        <label class="chk"><input type="checkbox" data-k="${esc(t.key)}" data-act="ignore" ${t.ignore ? 'checked' : ''}> Ignore</label>
        ${Object.keys(o).length ? `<button class="btn xs" data-k="${esc(t.key)}" data-act="reset">Reset</button>` : ''}</div>
      <div class="rcols">${cols}</div>
      ${devs.length && !t.ignore ? `<div class="rdev">→ ${devs.map(esc).join(' · ')}</div>` : ''}
    </div>`;
  }).join('');
}
async function reanalyze() { if (S.wb) await loadWorkbook(S.wb, S.sheet?.name); if (!$('readModal').hidden) renderReadPanel(); }
$('btnRead').onclick = () => { renderReadPanel(); $('readModal').hidden = false; };
$('readClose').onclick = () => { $('readModal').hidden = true; };
$('readResetAll').onclick = async () => {
  const all = { ...(S.settings.readOverrides || {}) }; delete all[docKey()];
  await saveSettings({ readOverrides: all }); await reanalyze(); log('Sheet reading reset to automatic', 'info');
};
$('readBody').addEventListener('change', async e => {
  const t = e.target, k = t.dataset.k, act = t.dataset.act; if (!k) return;
  const tbl = S.analysis.tables.find(x => x.key === k);
  if (act === 'role') await setReadOv(k, o => {
    o.roles = { ...(o.roles || {}) };
    const autoRole = Object.entries(tbl.auto.cols).find(([, c]) => c === +t.dataset.col)?.[0] || '';
    if (t.value === autoRole) delete o.roles[t.dataset.col]; else o.roles[t.dataset.col] = t.value || 'ignore';
  });
  else if (act === 'side') await setReadOv(k, o => { if (t.value === tbl.auto.side) delete o.side; else o.side = t.value; });
  else if (act === 'device') await setReadOv(k, o => { const v = t.value.trim(); if (v) o.device = v; else delete o.device; });
  else if (act === 'ignore') await setReadOv(k, o => { if (t.checked) o.ignore = true; else delete o.ignore; });
  else return;
  await reanalyze();
});
$('readBody').addEventListener('click', async e => {
  const t = e.target; if (t.dataset.act !== 'reset') return;
  await setReadOv(t.dataset.k, o => { for (const k of Object.keys(o)) delete o[k]; });
  await reanalyze();
});

/* ---------- events ---------- */
let rTimer;
const soon = () => { clearTimeout(rTimer); rTimer = setTimeout(renderAll, 150); };
window.rb.on('dev:update', ({ id, state }) => { const L = S.live[id] || (S.live[id] = {}); L.state = state; if (L.connected) soon(); });
window.rb.on('dev:status', ({ id, connected }) => {
  const L = S.live[id] || (S.live[id] = {});
  if (L.connected && !connected) log(`${id} disconnected`, 'warn');
  L.connected = connected; renderAll();
});
window.rb.on('log', l => log(l.msg, l.level));
window.rb.on('file:changed', async wb => { await loadWorkbook(wb, S.sheet?.name); log('File changed on disk — preview refreshed', 'info'); });

$('gsLoad').onclick = async () => {
  const url = $('gsUrl').value.trim(); if (!url) return;
  $('gsLoad').disabled = true; log('Downloading Google Sheet…');
  try { await loadWorkbook(await window.rb.loadGsheet(url)); }
  catch (e) { log('Google Sheet: ' + e.message, 'err'); }
  $('gsLoad').disabled = false;
};
$('gsUrl').addEventListener('keydown', e => { if (e.key === 'Enter') $('gsLoad').click(); });
$('btnOpen').onclick = async () => {
  try { const wb = await window.rb.openFile(); if (wb) await loadWorkbook(wb); }
  catch (e) { log('Could not open file: ' + e.message, 'err'); }
};
$('btnRefresh').onclick = () => refresh(false);
function setAuto() {
  clearInterval(S.autoTimer);
  if ($('autoOn').checked) S.autoTimer = setInterval(() => refresh(true), (+$('autoSec').value || 30) * 1000);
  saveSettings({ auto: { on: $('autoOn').checked, sec: +$('autoSec').value } });
}
$('autoOn').onchange = setAuto; $('autoSec').onchange = setAuto;
$('sheetSel').onchange = e => selectSheet(e.target.value);

$('devList').addEventListener('click', e => {
  const card = e.target.closest('.devcard'); if (!card) return;
  const tag = card.dataset.tag, act = e.target.dataset.act;
  if (act === 'conn') return toggleConn(tag);
  if (act === 'send') return send([tag]);
  if (act === 'reset') return resetLabels(tag);
  if (act === 'ip' || act === 'type') return;
  S.tab = tag; renderAll();
});
$('devList').addEventListener('change', async e => {
  const card = e.target.closest('.devcard'); if (!card) return;
  const tag = card.dataset.tag;
  if (e.target.dataset.act === 'ip') await setDevCfg(tag, { ip: e.target.value.trim() });
  if (e.target.dataset.act === 'type') {
    if (S.live[tag]?.connected) await window.rb.disconnect(tag);
    await setDevCfg(tag, { type: e.target.value }); await rebuildPlans();
  }
});
$('devList').addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.dataset.act === 'ip') { toggleConn(e.target.closest('.devcard').dataset.tag); } });
$('othersList').addEventListener('change', async e => {
  const row = e.target.closest('.orow'); if (!row) return;
  await setDevCfg(row.dataset.tag, { type: e.target.value }); S.tab = row.dataset.tag; await rebuildPlans();
});
$('tabs').onclick = e => { const b = e.target.closest('button'); if (b) { S.tab = b.dataset.tag; renderAll(); } };

$('view').addEventListener('change', async e => {
  const t = e.target, act = t.dataset.act, tag = S.tab;
  if (act === 'route') await setOv(tag, o => { if (t.value === '') delete o.routes[t.dataset.out]; else o.routes[t.dataset.out] = t.value === 'skip' ? 'skip' : +t.value; });
  else if (act === 'aux') await setOv(tag, o => { o.aux = o.aux || {}; if (t.value === '') delete o.aux[t.dataset.bus]; else o.aux[t.dataset.bus] = t.value === 'skip' ? 'skip' : +t.value; });
  else if (act === 'short') await setOv(tag, o => { o.shorts = o.shorts || {}; const v = t.value.trim().toUpperCase(); if (v) o.shorts[t.dataset.id] = v; else delete o.shorts[t.dataset.id]; });
  else return;
  await rebuildPlans();
});
$('view').addEventListener('click', async e => {
  const t = e.target;
  if (t.dataset.act === 'suggest') { await setOv(S.tab, o => { o.routes[t.dataset.out] = +t.dataset.in; }); await rebuildPlans(); }
  if (t.dataset.act === 'reset') return resetLabels(S.tab);
  if (t.dataset.act === 'exportTxt') {
    const text = await window.rb.vhText({ plan: S.plans[S.tab], id: S.tab });
    const p = await window.rb.saveFile({ name: `${S.tab.replace(/[^\w]+/g, '_').replace(/^_|_$/g, '')}_labels.txt`, text });
    if (p) log('Saved ' + p, 'ok');
  }
});

['fVhIn', 'fVhOut', 'fAtem', 'fEmpty'].forEach(id => $(id).addEventListener('change', async () => { await saveSettings({ format: fmt() }); await rebuildPlans(); }));
['oForce', 'oVhIn', 'oVhOut', 'oVhRoute', 'oAtemNames', 'oAtemAuxN', 'oAtemAux'].forEach(id => $(id).addEventListener('change', renderAll));
$('sendAll').onclick = () => send(controllable().map(b => b.tag));
$('logClear').onclick = () => { $('log').innerHTML = ''; };
document.addEventListener('keydown', e => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'r') { e.preventDefault(); refresh(false); }
  if (e.key === 'Escape' && !$('modal').hidden) $('mNo').click();
  else if (e.key === 'Escape' && !$('readModal').hidden) $('readClose').click();
});

(async function init() {
  S.settings = await window.rb.getSettings();
  try { const v = 'v' + await window.rb.version(); $('appVer').textContent = v; $('updCur').textContent = v; } catch {}
  $('updAuto').checked = S.settings.autoUpdateCheck !== false;
  drawUpdate(await window.rb.updateState());
  const st = S.settings, f = { ...DEFAULT_FORMAT, ...(st.format || {}) };
  $('fVhIn').value = f.videohubIn; $('fVhOut').value = f.videohubOut; $('fAtem').value = f.atem; $('fEmpty').checked = f.emptyNumbers !== false;
  if (st.lastGsheet) $('gsUrl').value = st.lastGsheet;
  if (st.auto) { $('autoOn').checked = !!st.auto.on; $('autoSec').value = String(st.auto.sec || 30); }
  log('RouteBridge ready.');
  try {
    if (st.lastSource === 'gsheet' && st.lastGsheet) { log('Pulling last Google Sheet…'); await loadWorkbook(await window.rb.loadGsheet(st.lastGsheet)); }
    else if (st.lastFile) { const wb = await window.rb.openPath(st.lastFile); if (wb) await loadWorkbook(wb); }
  } catch (e) { log('Could not reopen last sheet: ' + e.message, 'warn'); }
  setAuto();
})();
