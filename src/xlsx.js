// Zero-dependency .xlsx / .csv reader.
// Reads every worksheet into a 2D array of strings, keyed by sheet name.
'use strict';
const fs = require('fs');
const zlib = require('zlib');

function readZip(buf) {
  // Find End Of Central Directory record
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not a valid .xlsx file (zip directory not found)');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = {};
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    files[name] = { method, csize, local };
    p += 46 + nameLen + extraLen + commentLen;
  }
  return {
    names: Object.keys(files),
    read(name) {
      const f = files[name];
      if (!f) return null;
      const lnameLen = buf.readUInt16LE(f.local + 26);
      const lextraLen = buf.readUInt16LE(f.local + 28);
      const start = f.local + 30 + lnameLen + lextraLen;
      const data = buf.slice(start, start + f.csize);
      if (f.method === 0) return data.toString('utf8');
      if (f.method === 8) return zlib.inflateRawSync(data).toString('utf8');
      throw new Error('Unsupported zip compression method ' + f.method);
    }
  };
}

function decodeXml(s) {
  return s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (m, e) => {
    if (e === 'lt') return '<';
    if (e === 'gt') return '>';
    if (e === 'amp') return '&';
    if (e === 'quot') return '"';
    if (e === 'apos') return "'";
    if (e[1] === 'x') return String.fromCodePoint(parseInt(e.slice(2), 16));
    return String.fromCodePoint(parseInt(e.slice(1), 10));
  });
}

function attr(tag, name) {
  const m = tag.match(new RegExp('(?:^|\\s)' + name + '="([^"]*)"'));
  return m ? decodeXml(m[1]) : null;
}

function textOf(xml) {
  // Concatenate all <t> runs (handles rich text)
  let out = '';
  const re = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
  let m;
  while ((m = re.exec(xml))) out += decodeXml(m[1]);
  return out;
}

function colIndex(ref) {
  const letters = ref.match(/^[A-Z]+/)[0];
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function readXlsx(buf) {
  const zip = readZip(buf);
  const shared = [];
  const ss = zip.read('xl/sharedStrings.xml');
  if (ss) {
    const re = /<si>([\s\S]*?)<\/si>/g;
    let m;
    while ((m = re.exec(ss))) shared.push(textOf(m[1]));
  }
  const wb = zip.read('xl/workbook.xml');
  const rels = zip.read('xl/_rels/workbook.xml.rels') || '';
  const relMap = {};
  (rels.match(/<Relationship\b[^>]*>/g) || []).forEach(r => {
    relMap[attr(r, 'Id')] = attr(r, 'Target');
  });
  const sheets = {};
  const order = [];
  (wb.match(/<sheet\b[^>]*>/g) || []).forEach(tag => {
    const name = attr(tag, 'name');
    const rid = attr(tag, 'r:id');
    let target = relMap[rid] || '';
    target = target.replace(/^\/?xl\//, '').replace(/^\//, '');
    const xml = zip.read('xl/' + target);
    if (!xml) return;
    sheets[name] = parseSheet(xml, shared);
    order.push(name);
  });
  return { order, sheets };
}

function parseSheet(xml, shared) {
  const rows = [];
  const rowRe = /<row\b([^>]*)>([\s\S]*?)<\/row>/g;
  let rm;
  while ((rm = rowRe.exec(xml))) {
    const rIdx = parseInt(attr(rm[1], 'r'), 10) - 1;
    const row = [];
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm;
    while ((cm = cellRe.exec(rm[2]))) {
      const a = cm[1];
      const body = cm[2] || '';
      const ref = attr(a, 'r');
      const t = attr(a, 't');
      let v = '';
      if (t === 'inlineStr') v = textOf(body);
      else {
        const vm = body.match(/<v>([\s\S]*?)<\/v>/);
        if (vm) {
          v = decodeXml(vm[1]);
          if (t === 's') v = shared[parseInt(v, 10)] ?? '';
          else if (t === 'b') v = v === '1' ? 'TRUE' : 'FALSE';
          else if (!t || t === 'n') {
            const num = Number(v);
            if (!isNaN(num)) v = String(Math.round(num * 1e6) / 1e6);
          }
        }
      }
      const ci = ref ? colIndex(ref) : row.length;
      row[ci] = v;
    }
    for (let i = 0; i < row.length; i++) if (row[i] === undefined) row[i] = '';
    rows[isNaN(rIdx) ? rows.length : rIdx] = row;
  }
  for (let i = 0; i < rows.length; i++) if (!rows[i]) rows[i] = [];
  return rows;
}

function readCsv(text) {
  const rows = [];
  let row = [], cell = '', q = false;
  const delim = (text.split('\n')[0].split(';').length > text.split('\n')[0].split(',').length) ? ';' : ',';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// Videohub label export:  "Input, 1, 1 | OBS 1"
function readVideohubLabels(text) {
  const rows = [['Device', 'Type', 'Port', 'Label', 'Short Label', 'Source']];
  text.split(/\r?\n/).forEach(line => {
    const m = line.match(/^\s*(Input|Output|Monitor)\s*,\s*(\d+)\s*,\s*(\d+)\s*\|\s?(.*)$/i);
    if (!m) return;
    const type = m[1][0].toUpperCase() + m[1].slice(1).toLowerCase();
    rows.push(['Videohub', type === 'Monitor' ? 'Output' : type, m[2], m[4].trim(), '', '']);
  });
  return rows;
}

// Multi-sheet text dump: "## Sheet name: X" followed by CSV rows
function readSheetDump(text) {
  const order = [], sheets = {};
  const parts = text.split(/^## Sheet name: (.*)$/m);
  for (let i = 1; i < parts.length; i += 2) {
    const name = parts[i].trim();
    order.push(name);
    sheets[name] = readCsv(parts[i + 1].replace(/^\r?\n/, ''));
  }
  return { order, sheets };
}

function readWorkbook(filePath) {
  const lower = filePath.toLowerCase();
  const name = require('path').basename(filePath).replace(/\.[^.]+$/, '');
  if (lower.endsWith('.xlsx') || lower.endsWith('.xlsm')) return readXlsx(fs.readFileSync(filePath));
  const text = fs.readFileSync(filePath, 'utf8').replace(/^﻿/, '');
  if (/^## Sheet name: /m.test(text)) return readSheetDump(text);
  if (lower.endsWith('.txt') && /^\s*(Input|Output),\s*\d+/im.test(text)) {
    return { order: [name], sheets: { [name]: readVideohubLabels(text) } };
  }
  return { order: [name], sheets: { [name]: readCsv(text) } };
}

module.exports = { readWorkbook, readXlsx, readCsv, readVideohubLabels, readSheetDump };
