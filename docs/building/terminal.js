// The terminal: a command line for the page, in the bottom panel (tab "Terminal"). Everything it does is something the page already
// does: it calls the command table (app.commands.run), the WebMCP tools (window.reteBuildingTools.call) and the public app.* APIs, so
// there is one implementation of every behaviour. English command words always (they are identifiers: a script works in every
// interface language); help texts, names of rooms and devices, and messages follow the page language.
//   app.terminal = { run(line) -> Promise<{ok, output, data}>, print(text|node), open(), focus(), setInput(text), history(),
//                    register({name, summary, usage, group?, args?, complete?(args), run(args, io)}), complete(line), describe(line), helpEntries(q) }
//   args passed to a command: { _: [words after the name], raw: 'the rest of the line', flags: {} }
//   io: text(s), dim(s), ok(s), warn(s), error(msg, hint), kv([[k, v]]), table(cols, rows, {onRow}), json(v), node(el), signal (aborted by Ctrl+C), data
// Grammar: verb first; `;` runs one after the other, `&&` stops at the first failure, `#` starts a comment; `sparql` takes the rest of the line.
import { app } from './app.js';
import { t, lang, LANGS, searchVariants } from './i18n.js';
import { $, esc, nf, dn, Lx, sleep } from './shared.js';
import { icon } from './icons.js';
import { listCommands, getCommand, keyLabel, disabledReason } from './commands.js';
import { fuzzyScore, fold } from './menus.js';
import { roomName, elemName, storeyName } from './classes.js';
import { runSparql, getStore, setStore, storeInfo, exampleAvailable, toResult, cleanTerm } from './queries.js';
import { highlight } from './console.js';

const PAGE = 24;                 // rows shown before "more"
const MAXLINES = 1500;           // scrollback
const HKEY = 'reteBuilding.terminal.history.v1';
const REG = new Map();           // name -> command
const ALIAS = { '?': 'help', cls: 'clear', dir: 'ls', h: 'help', exit: 'clear' };
const state = { choices: null, more: null, running: null, hist: [], hi: -1, draft: '', cont: null, confirm: null, queue: Promise.resolve(), sugs: [], si: -1 };
let out = null, input = null, psEl = null, sugEl = null, panel = null;

// ---------------------------------------------------------------- the line: words, `;`, `&&`, comments, JSON
export function parseLine(line) {
  const segs = []; let cur = [], tok = '', has = false, i = 0, join = 'start', raw = null;
  const endTok = () => { if (has) { cur.push(tok); tok = ''; has = false; } };
  const endSeg = nj => { endTok(); if (cur.length) segs.push({ tokens: cur, join, raw }); cur = []; raw = null; join = nj; };
  const n = line.length;
  while (i < n) {
    const c = line[i];
    if (!has && c === '#') break;   // a comment runs to the end of the line
    if (/\s/.test(c)) {
      endTok();
      if (cur.length === 1 && cur[0] === 'sparql' && raw == null) { raw = line.slice(i).trim(); i = n; break; }   // the query is the rest of the line
      i++; continue;
    }
    if (c === ';') { endSeg(';'); i++; continue; }
    if (c === '&' && line[i + 1] === '&') { endSeg('&&'); i += 2; continue; }
    if (!has && (c === '{' || c === '[')) {   // a JSON value is one word, quotes inside it kept as they are
      let d = 0, q = false; const s = i;
      for (; i < n; i++) { const x = line[i]; if (q) { if (x === '\\') i++; else if (x === '"') q = false; continue; } if (x === '"') q = true; else if (x === '{' || x === '[') d++; else if (x === '}' || x === ']') { d--; if (d === 0) { i++; break; } } }
      tok = line.slice(s, i); has = true; continue;
    }
    if (c === '"' || c === "'") {
      has = true; i++;
      while (i < n && line[i] !== c) { if (line[i] === '\\' && c === '"' && i + 1 < n) { tok += line[i + 1]; i += 2; } else tok += line[i++]; }
      i++; continue;
    }
    tok += c; has = true; i++;
  }
  endTok(); if (cur.length) segs.push({ tokens: cur, join, raw });
  return segs;
}
// lines of a script or a paste -> commands: a trailing `\` joins the next line; `sparql <<` ... `>>` is one command
export function joinBlocks(lines) {
  const cmds = [];
  for (let i = 0; i < lines.length; i++) {
    let l = lines[i].replace(/\s+$/, '');
    const m = /^(\s*sparql(?:\s+--[a-z]+(?:\s+\w+)?)*)\s*<<\s*$/.exec(l);
    if (m) { const body = []; for (i++; i < lines.length && lines[i].trim() !== '>>'; i++) body.push(lines[i]); cmds.push(m[1].trim() + ' ' + body.join('\n')); continue; }
    while (l.endsWith('\\') && i + 1 < lines.length) { l = l.slice(0, -1) + ' ' + lines[++i].trim(); }
    cmds.push(l);
  }
  return cmds;
}

// ---------------------------------------------------------------- names: rooms, elements, devices
const normKinds = { room: 0, door: 1, window: 1, device: 2, element: 3 };
let IDX = null;
function index() {
  if (IDX && IDX.n === (app.svc ? app.svc.nodes.length : 0)) return IDX.list;
  const list = [], states = new Map(); try { for (const s of app.stateList()) states.set(s.id, s); } catch { /* none */ }
  for (const r of app.roomByGuid.values()) list.push({ kind: 'room', id: r.guid, en: r.label, name: roomName(r.guid, r.label), where: r.storey != null && app.graph.storeys[r.storey] ? storeyName(r.storey, app.graph.storeys[r.storey].l) : '' });
  for (const n of app.graph.nodes) if (n.k !== 'Space' && n.c !== 'IfcOpeningElement') { const s = states.get(n.n); list.push({ kind: s ? s.kind : 'element', id: n.n, en: n.l, name: elemName(n), cls: n.c, where: app.graph.storeys[n.st] ? storeyName(n.st, app.graph.storeys[n.st].l) : '' }); }
  if (app.svc) for (const th of app.svc.nodes) list.push({ kind: 'device', id: th.id, en: th.d.label, name: Lx(th.d), system: th.system, where: th.room || '' });
  IDX = { n: app.svc ? app.svc.nodes.length : 0, list }; return list;
}
const kindWord = k => ({ room: t('room'), door: t('door'), window: t('window'), device: t('device'), element: t('element') }[k] || k);
function lookup(q, kinds, min = 40) {
  const out = [];
  for (const e of index()) {
    if (kinds && !kinds.includes(e.kind)) continue;
    let s = e.id === q ? 100 : e.en === q ? 99 : fuzzyScore(q, e.name, e.en, e.id);
    if (s < min) for (const v of searchVariants(String(q).toLowerCase())) if (v !== q) s = Math.max(s, fuzzyScore(v, e.name, e.en));
    if (s < min) continue;
    if (e.name === q) s = Math.max(s, 99);
    out.push({ ...e, score: s });
  }
  return out.sort((a, b) => b.score - a.score || normKinds[a.kind] - normKinds[b.kind] || String(a.name).length - String(b.name).length);
}
// one thing from a word: the exact name or id, the only match, or a numbered list of choices (and the number picks one)
function pick(q, kinds, io) {
  q = String(q || '').trim(); if (!q) { io.error(t('Which one? Give a name or an id.'), t('find <text> lists what matches.')); return null; }
  if (/^\d+$/.test(q) && state.choices && +q >= 1 && +q <= state.choices.length) { const c = state.choices[+q - 1]; if (!kinds || kinds.includes(c.kind)) return c; }
  const m = lookup(q, kinds);
  if (!m.length) { io.error(t('No match for "{q}".', { q }), t('find <text> searches rooms, elements and devices.')); return null; }
  const top = m.filter(x => x.score === m[0].score);
  if (top.length === 1 && (m[0].score >= 80 || m.length === 1 || m[0].score - (m[1] ? m[1].score : 0) >= 30)) return m[0];
  state.choices = m.slice(0, 9);
  io.warn(t('"{q}" matches {n} things. Pick one by its number (for example: select 2) or use the exact name or id.', { q, n: m.length }));
  io.table([t('No.'), t('Name'), t('Kind'), t('Where'), 'id'], state.choices.map((c, i) => ({ '#': i + 1, n: c.name, k: kindWord(c.kind), w: c.where, id: c.id, _c: c })), { keys: ['#', 'n', 'k', 'w', 'id'], onRow: r => selectThing(r._c) });
  return null;
}
const roomNameOf = label => { const r = [...app.roomByGuid.values()].find(x => x.label === label); return r ? roomName(r.guid, r.label) : label; };
const storeyNameOf = i => (app.graph.storeys[i] ? storeyName(i, app.graph.storeys[i].l) : String(i));
const nameOf = id => { const e = index().find(x => x.id === id); return e ? e.name : id; };
async function selectThing(e) {
  if (e.kind === 'device') app.select(e.id); else await T('select_element', { id: e.id });
  return e;
}

// ---------------------------------------------------------------- the tools and the command table
const tools = () => window.reteBuildingTools;
function T(name, args) { const x = tools(); if (!x) return Promise.reject(new Error(t('The WebMCP tools are not loaded yet.'))); return x.call(name, args || {}); }
const toolList = () => (tools() ? tools().list() : []);
const first = s => String(s || '').split(/(?<=\.)\s/)[0];
const scalar = v => v == null || ['string', 'number', 'boolean'].includes(typeof v);
const fmtV = v => (v == null ? '' : typeof v === 'number' ? String(Math.round(v * 1000) / 1000) : typeof v === 'object' ? JSON.stringify(v) : String(v));
const coerce = (s, type) => {
  if (type === 'string') return s;
  if (s === 'true') return true; if (s === 'false') return false; if (s === 'null') return null;
  if (/^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(s)) return +s;
  if (/^[{["]/.test(s)) { try { return JSON.parse(s); } catch { return s; } }
  return s;
};
const q2 = v => (/[\s;#"'&]/.test(v) ? '"' + String(v).replace(/"/g, '\\"') + '"' : v);

// ---------------------------------------------------------------- output
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
function colourJson(s) {
  let o = '', last = 0;
  s.replace(/("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, (m, str, colon, kw, off) => {
    o += esc(s.slice(last, off)); last = off + m.length;
    o += str ? `<span class="${colon ? 'tk-var' : 'tk-str'}">${esc(str)}</span>${colon || ''}` : kw ? `<span class="tk-kw">${m}</span>` : `<span class="tk-num">${m}</span>`; return m;
  });
  return o + esc(s.slice(last));
}
function scroll() { if (out) out.scrollTop = out.scrollHeight; }
function makeIo(ctx) {
  const lines = [];
  const add = (node, plain) => {
    out.append(node); lines.push(plain);
    while (out.children.length > MAXLINES) out.firstChild.remove();
    scroll();
  };
  const line = (cls, s) => { const d = el('div', 'tm-l ' + cls, s); add(d, s); return d; };
  const io = {
    signal: ctx.ac.signal, lines, data: undefined,
    text: s => line('', s), dim: s => line('tm-dim', s), ok: s => line('tm-ok', '✓ ' + s), warn: s => line('tm-warn', s),
    error(msg, hint) { const d = el('div', 'tm-l tm-err'); const m = el('div', 'tm-msg', '✗ ' + msg); d.append(m); if (hint) d.append(el('div', 'tm-hint', hint)); add(d, '✗ ' + msg + (hint ? '\n  ' + hint : '')); },
    kv(rows) {
      const tb = el('table', 'tm-kv'); const plain = [];
      for (const [k, v] of rows) { const tr = el('tr'); tr.append(el('th', '', String(k)), el('td', '', fmtV(v))); tb.append(tr); plain.push(k + ': ' + fmtV(v)); }
      io.data = Object.fromEntries(rows); add(tb, plain.join('\n'));
    },
    // cols: header texts; rows: objects; o.keys: the keys of the columns (default: those of the first row); o.onRow(row) makes the rows clickable
    table(cols, rows, o = {}) {
      const keys = o.keys || Object.keys(rows[0] || {}).filter(k => !k.startsWith('_'));
      const tb = el('table', 'tm-tbl'); const th = el('tr'); cols.forEach(c => th.append(el('th', '', String(c)))); const hd = el('thead'); hd.append(th); tb.append(hd);
      const body = el('tbody'); tb.append(body); let shown = 0; io.data = rows;
      const draw = n => {
        for (const r of rows.slice(shown, shown + n)) {
          const tr = el('tr', o.onRow ? 'click' : ''); keys.forEach(k => { const td = el('td', typeof r[k] === 'number' ? 'num' : '', fmtV(r[k])); td.title = fmtV(r[k]); tr.append(td); });
          if (o.onRow) { tr.tabIndex = 0; tr.addEventListener('click', () => o.onRow(r)); tr.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); o.onRow(r); } }); }
          body.append(tr);
        }
        shown = Math.min(rows.length, shown + n);
      };
      draw(o.page || PAGE);
      const wrap = el('div', 'tm-tw'); wrap.append(tb);
      const plain = () => [cols.join('\t'), ...rows.slice(0, shown).map(r => keys.map(k => fmtV(r[k])).join('\t'))].join('\n');
      add(wrap, plain());
      if (rows.length > shown) {
        const more = el('div', 'tm-l tm-dim', t('… {n} more rows, \'more\' to continue', { n: rows.length - shown })); add(more, more.textContent);
        state.more = () => { draw(o.page || PAGE); if (rows.length > shown) { more.textContent = t('… {n} more rows, \'more\' to continue', { n: rows.length - shown }); } else { more.remove(); state.more = null; } scroll(); return shown; };
      }
    },
    json(v) {
      io.data = v; const s = JSON.stringify(v, null, 2) ?? 'undefined', n = s.split('\n').length;
      const pre = el('pre', 'tm-json'); pre.innerHTML = colourJson(s);
      if (n > 14) { const d = el('details', 'tm-det'); const sm = el('summary', '', (Array.isArray(v) ? '[…] ' + v.length + ' ' + t('items') : '{…} ' + (v && typeof v === 'object' ? Object.keys(v).length : 0) + ' ' + t('keys')) + ' · ' + t('{n} lines', { n })); d.append(sm, pre); add(d, s); }
      else add(pre, s);
    },
    code(sparql) { const d = el('div', 'tm-code'); d.innerHTML = `<pre class="cb-hl">${highlight(sparql)}</pre>`; add(d, sparql); },
    node(n, plain) { add(n, plain || n.textContent || ''); },
  };
  return io;
}

// ---------------------------------------------------------------- completion
const lit = (...xs) => () => xs.map(v => ({ v }));
const names = (kinds, hintOf) => () => {
  const o = [], seen = new Set();
  for (const e of index()) { if (kinds && !kinds.includes(e.kind)) continue; for (const v of [e.name, e.en, e.id]) { if (!v || seen.has(v + e.id)) continue; seen.add(v + e.id); o.push({ v, h: (hintOf ? hintOf(e) : kindWord(e.kind)) + (v === e.id || v === e.en ? '' : '') }); } }
  return o;
};
const A = {
  thing: names(null), room: names(['room']), opening: names(['door', 'window']), device: names(['device']), element: names(['element', 'door', 'window']),
  stateful: () => { const o = []; for (const s of safe(() => app.stateList(), [])) { o.push({ v: nameOf(s.id) !== s.id ? nameOf(s.id) : s.label, h: s.kind + ' · ' + s.state }); if (s.label !== nameOf(s.id)) o.push({ v: s.label, h: s.kind }); } return o; },
  system: () => safe(() => app.svc.sysList.map(s => ({ v: s.id, h: dn('systems', s.id, s.label) })), []),
  scenario: () => safe(() => app.svc.scenarios.map(s => ({ v: s.id, h: Lx(s) })), []),
  tool: () => toolList().map(x => ({ v: x.name, h: first(x.description).slice(0, 60) })),
  command: () => listCommands().map(c => ({ v: c.id, h: c.title })),
  tab: () => safe(() => app.shell.TABS.map(x => ({ v: x[0], h: x[1] })), []),
  panel: () => safe(() => app.shell.RAIL.map(x => ({ v: x[0], h: x[1] })), []),
  example: () => safe(() => (app.examples || []).map((e, k) => ({ v: String(e.id || k), h: e.title || e.label })), []),
  topic: () => [...REG.keys()].map(v => ({ v, h: REG.get(v).summaryT })).concat([{ v: 'scripts', h: t('Ready scripts') }]),
};
function safe(f, d) { try { return f(); } catch { return d; } }
const word = (s) => ({ v: s });
function candidates(line) {
  // what is being typed (the last word, or the text after an open quote) and what stands before it
  const m = /(\S*)$/.exec(line); let partial = m[1], prefix = line.slice(0, m.index);
  const quotes = (line.match(/"/g) || []).length;
  if (quotes % 2 === 1) { const qi = line.lastIndexOf('"'); partial = line.slice(qi + 1); prefix = line.slice(0, qi); }
  else if (/[;&]$/.test(partial)) { prefix = line; partial = ''; }
  const before = parseLine(prefix); const afterOp = /(;|&&)\s*$/.test(prefix) || !before.length;
  const toks = afterOp ? [] : before[before.length - 1].tokens; const pos = toks.length;
  let list = [];
  if (pos === 0) {
    if (partial.startsWith(':')) list = toolList().map(x => ({ v: ':' + x.name, h: first(x.description).slice(0, 60) }));
    else list = [...REG.values()].filter(c => !c.hidden).map(c => ({ v: c.name, h: c.summaryT })).concat(listCommands().filter(c => /\./.test(c.id)).map(c => ({ v: c.id, h: c.title })));
  } else {
    const name = ALIAS[toks[0]] || toks[0];
    if (name.startsWith(':')) { const tl = toolList().find(x => x.name === name.slice(1)); const pr = (tl && tl.inputSchema && tl.inputSchema.properties) || {}; list = Object.keys(pr).map(k => ({ v: k + '=', h: String(pr[k].description || pr[k].type || '').slice(0, 50) })); }
    else {
      const c = REG.get(name);
      if (c && c.args) { const spec = c.args[pos - 1] || (c.restArgs ? c.args[c.args.length - 1] : null); if (spec) { try { list = (typeof spec === 'function' ? spec(partial, toks.slice(1)) : spec) || []; } catch { list = []; } } }
      if (c && c.complete) { try { list = c.complete({ _: toks.slice(1), partial }) || list; } catch { /* none */ } }
    }
  }
  list = list.map(x => (typeof x === 'string' ? { v: x } : x));
  const res = partial ? list.map(x => ({ ...x, s: fuzzyScore(partial, x.v, x.h) })).filter(x => x.s >= 40).sort((a, b) => b.s - a.s) : list.map(x => ({ ...x, s: 1 }));
  const seen = new Set(), outl = [];
  for (const x of res) { if (seen.has(x.v)) continue; seen.add(x.v); outl.push(x); }
  return outl.slice(0, 40).map(x => ({ line: prefix + q2(x.v), v: x.v, hint: x.h || '', partial, s: x.s }));
}

// ---------------------------------------------------------------- the commands
const GROUPS = ['Basics', 'View', 'Things', 'States', 'Simulate', 'Queries', 'Page'];
function def(name, group, summary, usage, args, run, extra = {}) { REG.set(name, { name, group, summary, summaryT: t(summary), usage, args, run, ...extra }); }
const onoff = lit('on', 'off');
const need = (a, n, usage, io) => { if (a._.length >= n) return true; io.error(t('Missing: {u}', { u: usage }), t('help <command> shows how it is used.')); return false; };
const sceneOk = (io, what) => io.ok(what);

// ----- basics
def('help', 'Basics', 'How to use the terminal; help <command> explains one command', 'help [command | scripts]', [A.topic], async (a, io) => {
  const topic = a._[0];
  if (topic === 'scripts') {
    io.text(t('Ready scripts. Run one with: script <name>   (or paste its lines).'));
    for (const s of SCRIPTS) { const n = el('div', 'tm-script'); const h = el('div', 'tm-sh'); const b = el('button', 'btn sm', t('Run')); b.type = 'button'; b.onclick = () => app.terminal.run('script ' + s.id); h.append(el('b', '', s.id), el('span', 'tm-dim', ' — ' + t(s.title)), b); const pre = el('pre', 'tm-json', s.lines.join('\n')); n.append(h, pre); io.node(n, s.id + ' — ' + t(s.title) + '\n' + s.lines.join('\n')); }
    return true;
  }
  if (topic) {
    const name = ALIAS[topic] || topic, c = REG.get(name);
    if (!c) { const cm = getCommand(topic); if (cm) { io.kv([['command', cm.id], [t('title'), cm.title], [t('keys'), cm.keys ? keyLabel(cm.keys) : ''], [t('group'), cm.group]]); io.dim(t('A command of the page. Run it with: run {id}', { id: cm.id })); return true; } return unknown(topic, io); }
    io.text(c.usage); io.text(c.summaryT); if (c.examples) c.examples.forEach(x => io.dim('  ' + x)); return true;
  }
  io.text(t('Verb first, English words. ";" runs one command after the other, "&&" stops at the first failure, "#" starts a comment. Tab completes, ↑ ↓ the history, Ctrl+L clears, Ctrl+C cancels.'));
  for (const g of GROUPS) {
    const cs = [...REG.values()].filter(c => c.group === g && !c.hidden); if (!cs.length) continue;
    io.dim(t(g)); io.table([t('Command'), t('What it does')], cs.map(c => ({ n: c.usage, s: c.summaryT, _n: c.name })), { keys: ['n', 's'], page: 100, onRow: r => setInput(r._n + ' ') });
  }
  io.dim(t('Any command of the page works by its id (for example view.zen), and any WebMCP tool as :name key=value. help scripts shows three ready scripts.'));
  return true;
}, { examples: ['help select', 'help scripts'] });
def('commands', 'Basics', 'The commands of the page (the table the menus and shortcuts use)', 'commands [filter]', [], async (a, io) => {
  const f = a._.join(' '); let l = listCommands();
  if (f) l = l.map(c => ({ c, s: fuzzyScore(f, c.id, c.title, c.titleEn, c.group) })).filter(x => x.s).sort((x, y) => y.s - x.s).map(x => x.c);
  if (!l.length) { io.warn(t('No command matches "{f}".', { f })); return false; }
  io.table(['id', t('Title'), t('Keys'), t('Group')], l.map(c => ({ id: c.id, t: c.title, k: c.keys ? keyLabel(c.keys) : c.keyNote || '', g: c.group })), { onRow: r => setInput('run ' + r.id) });
  return true;
});
def('run', 'Basics', 'Run a command of the page by its id', 'run <command-id> [arg]', [A.command], async (a, io) => { if (!need(a, 1, 'run <command-id>', io)) return false; return runId(a._[0], a._.slice(1).join(' ') || undefined, io); });
def('tools', 'Basics', 'The WebMCP tools of the page, as an agent sees them', 'tools [filter]', [], async (a, io) => {
  const f = a._.join(' '); let l = toolList();
  if (f) l = l.map(x => ({ x, s: fuzzyScore(f, x.name, x.description) })).filter(x => x.s).sort((p, q) => q.s - p.s).map(x => x.x);
  if (!l.length) { io.warn(t('No tool matches "{f}".', { f })); return false; }
  io.table(['tool', t('What it does'), ''], l.map(x => ({ n: x.name, d: first(x.description).slice(0, 110), r: x.readOnly ? t('read') : t('write') })), { onRow: r => setInput('tool ' + r.n + ' ') });
  return true;
});
def('tool', 'Basics', 'Call a WebMCP tool: with JSON or key=value pairs; --schema prints its input schema', 'tool <name> [json | key=value …] [--schema]', [A.tool], async (a, io) => {
  if (!need(a, 1, 'tool <name>', io)) return false;
  const name = a._[0].replace(/^:/, ''), tl = toolList().find(x => x.name === name);
  if (!tl) { io.error(t('No tool "{name}".', { name }), nearest(name, toolList().map(x => x.name))); return false; }
  const rest = a._.slice(1);
  if (rest.includes('--schema')) { io.json(tl.inputSchema || {}); return true; }
  const props = (tl.inputSchema && tl.inputSchema.properties) || {}; let args = {};
  if (rest.length === 1 && /^[{[]/.test(rest[0])) { try { args = JSON.parse(rest[0]); } catch (e) { io.error(t('That is not valid JSON: {e}', { e: e.message }), t('Write it as {"key": value}, or use key=value pairs.')); return false; } }
  else for (const w of rest) {
    const m = /^([\w.-]+)=([\s\S]*)$/.exec(w);
    if (!m) { io.error(t('Expected key=value, got "{w}".', { w }), t('tool {name} --schema lists the keys.', { name })); return false; }
    const p = props[m[1]]; const ty = p && (Array.isArray(p.type) ? (p.type.includes('string') && p.type.length === 1 ? 'string' : '') : p.type);
    args[m[1]] = coerce(m[2], ty);
  }
  const bad = (tl.inputSchema && tl.inputSchema.required || []).filter(k => args[k] === undefined);
  if (bad.length) { io.error(t('Missing: {u}', { u: bad.join(', ') }), t('tool {name} --schema lists the keys.', { name })); return false; }
  const r = await T(name, args); io.json(r); return true;
}, { restArgs: true, examples: ['tool get_state', 'tool set_sun time=14:30', 'tool set_visibility {"roof": false}'] });
def('more', 'Basics', 'Continue a paged table', 'more', [], async (a, io) => { if (!state.more) { io.dim(t('Nothing more to show.')); return true; } state.more(); return true; }, { hidden: false });
def('clear', 'Basics', 'Clear the screen (Ctrl+L)', 'clear', [], async () => { out.textContent = ''; state.more = null; return true; });
def('history', 'Basics', 'The commands typed before; history clear forgets them', 'history [clear]', [lit('clear')], async (a, io) => {
  if (a._[0] === 'clear') { state.hist = []; saveHist(); io.ok(t('History cleared.')); return true; }
  io.table(['#', t('Command')], state.hist.map((h, i) => ({ n: i + 1, c: h })), { keys: ['n', 'c'], page: 60, onRow: r => setInput(r.c) }); return true;
});
def('echo', 'Basics', 'Print the words', 'echo <text>', [], async (a, io) => { io.text(a._.join(' ')); return true; });
def('sleep', 'Basics', 'Wait (up to 60 s); Ctrl+C cancels', 'sleep <ms>', [], async (a, io) => {
  const ms = +a._[0]; if (!(ms >= 0)) { io.error(t('Give a time in milliseconds.'), 'sleep 500'); return false; }
  const end = performance.now() + Math.min(60000, ms); while (performance.now() < end) { if (io.signal.aborted) return false; await sleep(Math.min(100, end - performance.now())); }
  return true;
});
def('about', 'Basics', 'What this page is, in a few lines', 'about', [], async (a, io) => {
  io.kv([[t('page'), document.title.split(' — ')[0]], [t('language'), lang], [t('commands'), listCommands().length + ' ' + t('in the table') + ', ' + REG.size + ' ' + t('in the terminal')], [t('tools'), toolList().length + ' WebMCP'], [t('graph'), app.graphInfo ? String(app.graphInfo.url || '').split('/').pop() : '…']]);
  io.dim(t('run about.open opens the full dialog; help lists the commands.')); return true;
});
def('version', 'Basics', 'The terminal and the graph in use', 'version', [], async (a, io) => {
  const g = app.graphInfo || {}; io.kv([['terminal', '1'], [t('graph'), String(g.url || '').split('/').pop()], [t('triples'), g.triples != null ? g.triples : '?'], [t('language'), lang]]); return true;
});
def('script', 'Basics', 'Run a ready script by name (a pasted block of lines runs as a script too)', 'script <name>', [() => SCRIPTS.map(s => ({ v: s.id, h: t(s.title) }))], async (a, io, ctx) => {
  const id = a._[0]; let text = a.raw || '';
  const s = SCRIPTS.find(x => x.id === id); if (s) text = s.lines.join('\n');
  else if (!text.trim()) { io.error(t('Which script?'), t('help scripts lists the ready ones.')); return false; }
  return runScript(text, ctx, io);
}, { restArgs: true });
def('lang', 'Basics', 'The interface language; lang es reloads the page in Spanish', 'lang [en|es|de]', [() => LANGS.map(l => ({ v: l[0], h: l[1] }))], async (a, io) => {
  if (!a._[0]) { io.kv([[t('language'), lang], [t('available'), LANGS.map(l => l[0]).join(', ')]]); return true; }
  if (!LANGS.some(l => l[0] === a._[0])) { io.error(t('No language "{l}".', { l: a._[0] }), LANGS.map(l => l[0]).join(', ')); return false; }
  if (a._[0] === lang) { io.dim(t('Already in this language.')); return true; }
  io.warn(t('The page reloads in the new language.')); app.shell.changeLang(a._[0]); return true;
});

// ----- look
def('tab', 'View', 'Open a tab of the bottom panel', 'tab <id>', [A.tab], async (a, io) => { if (!need(a, 1, 'tab <id>', io)) return false; const id = a._[0]; if (!app.shell.TABS.some(x => x[0] === id)) { io.error(t('No tab "{id}".', { id }), app.shell.TABS.map(x => x[0]).join(', ')); return false; } app.shell.openTab(id, { focus: false }); io.ok(id); return true; });
def('panel', 'View', 'Open a panel of the side bar', 'panel <id>', [A.panel], async (a, io) => { if (!need(a, 1, 'panel <id>', io)) return false; const id = a._[0]; if (!app.shell.RAIL.some(x => x[0] === id)) { io.error(t('No panel "{id}".', { id }), app.shell.RAIL.map(x => x[0]).join(', ')); return false; } app.shell.openSide(id); io.ok(id); return true; });
def('dock', 'View', 'Dock the bottom panel at the bottom or on the right', 'dock right|bottom', [lit('right', 'bottom')], async (a, io) => { const p = a._[0]; if (p !== 'right' && p !== 'bottom') { io.error(t('dock right or dock bottom.'), 'dock right'); return false; } await runCmd('panel.dock.' + p); io.ok(app.shell.state().dock); return true; });
def('xray', 'View', 'X-ray: walls turn translucent so the services show', 'xray on|off', [onoff], async (a, io) => { const v = a._[0]; if (v !== 'on' && v !== 'off') { io.error(t('xray on or xray off.'), 'xray on'); return false; } const r = await T('set_xray', { on: v === 'on' }); io.ok('xray ' + (r.xray ? 'on' : 'off')); return true; });
def('isolate', 'View', 'Fade everything but one system; isolate off goes back', 'isolate <system>|off', [() => [{ v: 'off' }, ...A.system()]], async (a, io) => {
  if (!need(a, 1, 'isolate <system>|off', io)) return false; const v = a._[0]; const id = v === 'off' ? null : sys(v, io); if (v !== 'off' && !id) return false;
  const r = await T('set_xray', { isolate: id }); io.ok(r.isolated ? t('isolated: {s}', { s: r.isolated }) : t('no isolation')); return true;
});
def('layer', 'View', 'Show or hide the layer of a system (or all)', 'layer <system|all> on|off', [() => [{ v: 'all' }, ...A.system()], onoff], async (a, io) => {
  if (!need(a, 2, 'layer <system|all> on|off', io)) return false; const v = a._[1]; if (v !== 'on' && v !== 'off') { io.error(t('on or off.'), 'layer heating off'); return false; }
  const id = a._[0] === 'all' ? 'all' : sys(a._[0], io); if (!id) return false;
  await T('set_system_visibility', { system: id, visible: v === 'on' }); io.ok(id + ' ' + v); return true;
});
def('quality', 'View', 'How the 3D view is drawn', 'quality low|medium|high', [lit('low', 'medium', 'high')], async (a, io) => { if (!a._[0]) { io.kv([[t('quality'), app.getQuality()]]); return true; } const r = await T('set_quality', { level: a._[0] }); io.ok(r.quality); return true; });
def('view', 'View', 'One 3D view or four views', 'view single|quad', [lit('single', 'quad')], async (a, io) => { if (!['single', 'quad'].includes(a._[0])) { io.error(t('view single or view quad.'), 'view quad'); return false; } const r = await T('set_layout', { layout: a._[0] }); io.ok(r.layout); return true; });
def('mode', 'View', 'Camera: orbit around the house, first person, or fly', 'mode orbit|walk|fly', [lit('orbit', 'walk', 'fly')], async (a, io) => {
  const m = a._[0] === 'first-person' ? 'walk' : a._[0]; if (!m) { io.kv([[t('mode'), app.mode]]); return true; }
  if (!['orbit', 'walk', 'fly'].includes(m)) { io.error(t('mode orbit, walk or fly.'), 'mode walk'); return false; }
  await T('set_camera_mode', { mode: m }); promptUpdate(); io.ok(m); return true;
});
def('section', 'View', 'Cut the house along an axis (metres), or switch the cut off', 'section x|y|z <position>|off|flip', [lit('x', 'y', 'z'), lit('off', 'flip')], async (a, io) => {
  const ax = a._[0]; if (!['x', 'y', 'z'].includes(ax)) { io.error(t('section x|y|z <position>|off'), 'section z 1.2'); return false; }
  const v = a._[1]; if (v === 'off') await T('set_section', { axis: ax, enabled: false }); else if (v === 'flip') await T('set_section', { axis: ax, flip: true }); else if (v != null && !isNaN(+v)) await T('set_section', { axis: ax, position: +v, enabled: true }); else { io.error(t('Give a position in metres, or off.'), 'section z 1.2'); return false; }
  io.ok('section ' + ax + ' ' + (v || '')); return true;
});
def('time', 'View', 'The time of day of the sun, HH:MM; without a value it shows where the sun is', 'time [HH:MM]', [], async (a, io) => {
  if (!a._[0]) return showSun(io);
  if (!/^\d{1,2}(:\d{2})?$|^\d+(\.\d+)?$/.test(a._[0])) { io.error(t('Time as HH:MM, for example 14:30.'), 'time 14:30'); return false; }
  await T('set_sun', { time: a._[0] }); return showSun(io);
});
def('date', 'View', 'The date of the sun, YYYY-MM-DD', 'date [YYYY-MM-DD]', [], async (a, io) => {
  if (!a._[0]) return showSun(io);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(a._[0]) || isNaN(Date.parse(a._[0]))) { io.error(t('Date as YYYY-MM-DD, for example 2026-06-21.'), 'date 2026-06-21'); return false; }
  await T('set_sun', { date: a._[0] }); return showSun(io);
});
def('day', 'View', 'The date of the sun as the day of the year (1 to 366)', 'day <n>', [], async (a, io) => {
  const n = Math.round(+a._[0]); if (!(n >= 1 && n <= 366)) { io.error(t('A day of the year, 1 to 366.'), 'day 172'); return false; }
  const y = +app.sun.get().date.slice(0, 4), d = new Date(Date.UTC(y, 0, n)); await T('set_sun', { date: d.toISOString().slice(0, 10) }); return showSun(io);
});
def('play', 'View', 'Play the day: the sun moves', 'play', [], async (a, io) => { app.sun.playDay(true); io.ok(t('playing')); return true; });
def('stop', 'View', 'Stop playing the day', 'stop', [], async (a, io) => { app.sun.playDay(false); io.ok(t('stopped')); return true; });
async function showSun(io) { const s = await T('get_sun'); io.kv([[t('date'), s.date], [t('time'), s.time], [t('sun'), `${s.azimuthDeg}° / ${s.elevationDeg}°`], [t('light'), s.isDay ? t('day') : t('night')]]); return true; }

// ----- things
def('select', 'Things', 'Select a room, element or device by name or id (a number picks from the last list)', 'select <name|id|number>', [A.thing], async (a, io) => {
  const e = pick(a._.join(' '), null, io); if (!e) return false; await selectThing(e); state.choices = null;
  io.ok(t('Selected {name} ({kind}).', { name: e.name, kind: kindWord(e.kind) })); io.data = { id: e.id, label: e.en }; return true;
}, { restArgs: true });
def('unselect', 'Things', 'Clear the selection', 'unselect', [], async (a, io) => { app.clearSelection(); io.ok(t('Nothing is selected.')); return true; });
def('goto', 'Things', 'Go to a room or a thing: the camera frames it, in first person you are placed in the room', 'goto <room|name>', [A.thing], async (a, io) => {
  const e = pick(a._.join(' '), null, io); if (!e) return false;
  if (e.kind === 'room') { const r = await T('go_to_room', { room: e.en }); promptUpdate(); io.ok(t('In {name}.', { name: e.name })); io.data = r; return true; }
  await selectThing(e); io.ok(t('Selected {name} ({kind}).', { name: e.name, kind: kindWord(e.kind) })); return true;
}, { restArgs: true });
def('info', 'Things', 'The facts of the selection (or of a named thing) as a table', 'info [name]', [A.thing], async (a, io) => {
  if (a._.length) { const e = pick(a._.join(' '), null, io); if (!e) return false; await selectThing(e); }
  const s = app.selectedInfo(); if (!s) { io.error(t('Nothing is selected.'), t('select <name> first, or info <name>.')); return false; }
  const rows = [[t('name'), nameOf(s.id) || s.label]]; for (const [k, v] of Object.entries(s)) if (scalar(v) && v !== '') rows.push([k, v]);
  try { const al = app.states(s.id); if (al && al.length) rows.push([t('allowed'), al.join(', ')]); } catch { /* none */ }
  io.kv(rows);
  if (app.svc && app.svc.has && app.svc.has(s.id)) { try { const d = await T('get_device', { id: s.id }); io.json(d); } catch { /* not a device */ } }
  return true;
}, { restArgs: true });
def('ls', 'Things', 'List rooms, doors, windows, devices, systems, scenarios, variables, layers, tabs or panels', 'ls rooms|doors|windows|devices [in <room>] [of <system>]|systems|scenarios|variables|layers|tabs|panels|elements [text]', [lit('rooms', 'doors', 'windows', 'devices', 'elements', 'systems', 'scenarios', 'variables', 'layers', 'tabs', 'panels'), (p, toks) => (toks[0] === 'devices' ? [word('in'), word('of')] : [])], async (a, io) => lsCmd(a, io), {
  complete: ({ _, partial }) => { if (_[0] === 'devices' && _.length >= 2) { const prev = _[_.length - 1]; if (prev === 'in') return A.room(); if (prev === 'of') return A.system(); return [word('in'), word('of')]; } return null; }, restArgs: true });
async function lsCmd(a, io) {
  const what = a._[0], rest = a._.slice(1);
  if (!what) { io.dim('rooms · doors · windows · devices [in <room>] [of <system>] · elements [text] · systems · scenarios · variables · layers · tabs · panels'); return true; }
  const sel = r => app.select(r._id);
  if (what === 'rooms') { const r = await T('list_rooms'); io.table([t('Name'), t('Storey'), 'm²', 'id'], r.rooms.map(x => ({ n: nameOf(x.id), s: (app.roomByGuid.get(x.id) ? storeyNameOf(app.roomByGuid.get(x.id).storey) : x.storeyLabel), a: x.floorAreaM2, id: x.id, _id: x.id })), { keys: ['n', 's', 'a', 'id'], onRow: sel }); return true; }
  if (what === 'doors' || what === 'windows') { const k = what === 'doors' ? 'door' : 'window'; const l = app.stateList().filter(s => s.kind === k); io.table([t('Name'), t('State'), t('Allowed'), 'id'], l.map(s => ({ n: nameOf(s.id) === s.id ? s.label : nameOf(s.id), s: s.state, al: s.values.join(' | '), id: s.id, _id: s.id })), { keys: ['n', 's', 'al', 'id'], onRow: sel, page: 40 }); return true; }
  if (what === 'devices') {
    let room, system; for (let i = 0; i < rest.length; i++) { if (rest[i] === 'in') { const r = pick(rest[++i], ['room'], io); if (!r) return false; room = r.en; } else if (rest[i] === 'of') { system = sys(rest[++i], io); if (!system) return false; } }
    const r = await T('list_devices', { room, system, limit: 200 }); io.table([t('Name'), t('Type'), t('System'), t('Room'), t('State'), 'id'], r.items.map(x => ({ n: nameOf(x.id) === x.id ? x.label : nameOf(x.id), ty: x.type, sy: x.system, ro: x.room ? roomNameOf(x.room) : '', st: x.state || '', id: x.id, _id: x.id })), { keys: ['n', 'ty', 'sy', 'ro', 'st', 'id'], onRow: sel });
    if (r.total > r.returned) io.dim(t('{n} of {total} shown.', { n: r.returned, total: r.total })); return true;
  }
  if (what === 'elements') { const r = await T('list_elements', { text: rest.join(' ') || undefined, limit: 200 }); io.table([t('Name'), t('Class'), t('Storey'), 'id'], r.items.map(x => ({ n: nameOf(x.id) === x.id ? x.label : nameOf(x.id), c: x.class, s: x.storey != null ? storeyNameOf(x.storey) : '', id: x.id, _id: x.id })), { keys: ['n', 'c', 's', 'id'], onRow: sel }); if (r.total > r.returned) io.dim(t('{n} of {total} shown.', { n: r.returned, total: r.total })); return true; }
  if (what === 'systems') { const r = await T('list_systems'); io.table(['id', t('Name'), t('Visible'), t('Things')], r.systems.map(x => ({ id: x.id, n: dn('systems', x.id, x.label), v: x.visible ? t('yes') : t('no'), c: x.count != null ? x.count : '' })), { keys: ['id', 'n', 'v', 'c'], onRow: r2 => setInput('layer ' + r2.id + ' ') }); return true; }
  if (what === 'scenarios') { if (!app.svc) { io.error(t('Needs the services layer.')); return false; } io.table(['id', t('Name'), t('Kind'), t('Affects')], app.svc.scenarios.map(s => ({ id: s.id, n: Lx(s), k: s.kind || 'supply', c: s.affectedCount != null ? s.affectedCount : '' })), { onRow: r => setInput('scenario ' + r.id) }); return true; }
  if (what === 'variables') { const r = await T('list_state_variables', {}); io.table(['id', t('Name'), t('Kind'), t('Unit')], r.variables.map(v => ({ id: v.id, n: v.label, k: v.variableKind || v.kind || '', u: v.unit || '' })), { onRow: r2 => setInput('tool get_value variable=' + r2.id + ' thing=') }); return true; }
  if (what === 'layers') {
    const rows = []; if (app.svc) for (const l of app.svc.layerState()) rows.push({ k: t('system'), id: l.id, v: l.visible ? t('on') : t('off') });
    const vis = app.getVisibility(); for (const c of vis.classes) rows.push({ k: t('class'), id: c, v: t('on') }); rows.push({ k: t('storeys'), id: vis.storeys.join(','), v: '' }, { k: t('roof'), id: 'roof', v: vis.roof ? t('on') : t('off') });
    io.table([t('Kind'), 'id', t('State')], rows, { page: 40 }); return true;
  }
  if (what === 'tabs') { io.table(['id', t('Name'), t('Open')], app.shell.TABS.map(x => ({ id: x[0], n: x[1], o: app.shell.state().bottom === x[0] ? '●' : '' })), { onRow: r => app.shell.openTab(r.id) }); return true; }
  if (what === 'panels') { io.table(['id', t('Name'), t('Open')], app.shell.RAIL.map(x => ({ id: x[0], n: x[1], o: app.shell.state().side === x[0] ? '●' : '' })), { onRow: r => app.shell.openSide(r.id) }); return true; }
  io.error(t('Cannot list "{w}".', { w: what }), nearest(what, ['rooms', 'doors', 'windows', 'devices', 'elements', 'systems', 'scenarios', 'variables', 'layers', 'tabs', 'panels'])); return false;
}
def('find', 'Things', 'Search rooms, elements and devices by name or id', 'find <text>', [], async (a, io) => {
  const q = a._.join(' '); if (!q) { io.error(t('Search for what?'), 'find sock'); return false; }
  const m = lookup(q); if (!m.length) { io.warn(t('Nothing matches "{q}".', { q })); return false; }
  state.choices = m.slice(0, 9);
  io.table([t('Name'), t('Kind'), t('Where'), 'id'], m.slice(0, 120).map(e => ({ n: e.name, k: kindWord(e.kind), w: e.where, id: e.id, _c: e })), { keys: ['n', 'k', 'w', 'id'], onRow: r => selectThing(r._c) }); return true;
}, { restArgs: true });

// ----- states
const STATE_ALIAS = { close: 'closed' };
async function setThing(q, value, io, kinds) {
  const l = app.stateList(); const ids = new Set(l.filter(s => !value || s.values.includes(value)).map(s => s.id));
  const e = pick(q, kinds || null, io);
  if (!e) return false;
  const s = l.find(x => x.id === e.id);
  if (!s) { io.error(t('{name} has no state to set.', { name: e.name }), t('ls doors, ls windows and ls devices show what has one.')); return false; }
  if (value && !ids.has(e.id)) { io.error(t('"{v}" is not allowed for {name}.', { v: value, name: e.name }), t('Allowed: {l}', { l: s.values.join(', ') })); return false; }
  const r = s.kind === 'door' || s.kind === 'window' ? await T('set_element_state', { id: s.id, state: value }) : await T('set_device_state', { id: s.id, state: value });
  io.ok(t('{name} → {v}', { name: e.name, v: (r && r.state) || value })); io.data = r; return true;
}
def('set', 'States', 'Set the state of a door, window or device; the allowed states are checked', 'set <thing> <state>', [A.stateful, (p, toks) => { const s = app.stateList().find(x => x.label === toks[0] || x.id === toks[0] || nameOf(x.id) === toks[0]); return s ? s.values.map(v => ({ v })) : []; }], async (a, io) => {
  if (a._.length < 2) { io.error(t('Missing: {u}', { u: 'set <thing> <state>' })); return false; }
  const v = a._[a._.length - 1]; return setThing(a._.slice(0, -1).join(' '), STATE_ALIAS[v] || v, io);
}, { restArgs: true });
def('open', 'States', 'Open a door or window', 'open <door|window>', [A.opening], async (a, io) => (a._.length ? setThing(a._.join(' '), 'open', io, ['door', 'window', 'device']) : need(a, 1, 'open <door|window>', io)), { restArgs: true });
def('close', 'States', 'Close a door or window', 'close <door|window>', [A.opening], async (a, io) => (a._.length ? setThing(a._.join(' '), 'closed', io, ['door', 'window', 'device']) : need(a, 1, 'close <door|window>', io)), { restArgs: true });
def('on', 'States', 'Switch a device on', 'on <device>', [A.device], async (a, io) => (a._.length ? setThing(a._.join(' '), 'on', io, ['device']) : need(a, 1, 'on <device>', io)), { restArgs: true });
def('off', 'States', 'Switch a device off', 'off <device>', [A.device], async (a, io) => (a._.length ? setThing(a._.join(' '), 'off', io, ['device']) : need(a, 1, 'off <device>', io)), { restArgs: true });
def('toggle', 'States', 'Flip a door, window or device to its other state', 'toggle <thing>', [A.stateful], async (a, io) => {
  const e = pick(a._.join(' '), null, io); if (!e) return false; const s = app.stateList().find(x => x.id === e.id);
  if (!s) { io.error(t('{name} has no state to set.', { name: e.name })); return false; }
  const v = s.values, next = v.includes('on') && v.includes('off') ? (s.state === 'on' ? 'off' : 'on') : v[(v.indexOf(s.state) + 1) % v.length];
  return setThing(e.id, next, io);
}, { restArgs: true });
def('tap', 'States', 'Open or close a tap, shower or other water fixture', 'tap <fixture> on|off', [() => safe(() => app.svc.tapList().map(x => ({ v: x.id, h: x.label })), []), onoff], async (a, io) => {
  if (!app.svc || !app.svc.tapList) { io.error(t('Needs the services layer.')); return false; }
  const v = a._[a._.length - 1]; if (v !== 'on' && v !== 'off') { io.error(t('tap <fixture> on|off'), 'tap tap-outdoor on'); return false; }
  const q = a._.slice(0, -1).join(' '); const l = app.svc.tapList().map(x => ({ x, s: fuzzyScore(q, x.id, x.label, nameOf(x.id)) })).filter(x => x.s).sort((p, r) => r.s - p.s);
  if (!l.length) { io.error(t('No fixture "{q}".', { q }), app.svc.tapList().map(x => x.id).join(', ')); return false; }
  app.svc.setTap(l[0].x.id, v === 'on'); io.ok(l[0].x.id + ' ' + v); return true;
}, { restArgs: true });

// ----- simulate
def('weather', 'Simulate', 'The weather source (tmy, 2025, off), a what-if (preset rain|snow|…), or the weather now', 'weather tmy|2025|off | weather preset <name> | weather now', [lit('tmy', '2025', 'off', 'preset', 'now'), (p, toks) => (toks[0] === 'preset' ? PRESETS.map(v => ({ v })) : [])], async (a, io) => {
  const w = a._[0];
  if (!w || w === 'now') { const r = await T('get_weather'); io.kv([[t('source'), r.source], [t('active'), r.active], [t('what-if'), r.simulated ? JSON.stringify(r.scenario) : t('none')], ...['T', 'RH', 'wind', 'windDir', 'GHI', 'cloud', 'precip', 'conditions'].filter(k => r.now && k in r.now).map(k => [k, r.now[k]])]); return true; }
  if (['tmy', '2025', 'y2025', 'off'].includes(w)) { const r = await T('set_weather_source', { source: w === '2025' ? 'y2025' : w }); io.ok(t('weather: {s}', { s: r.source })); return true; }
  const p = w === 'preset' ? a._[1] : w;
  if (!p) { io.error(t('Give a preset.'), PRESETS.join(', ')); return false; }
  if (!PRESETS.includes(p)) { io.error(t('No preset "{p}".', { p }), PRESETS.join(', ')); return false; }
  const r = await T('set_weather_scenario', { preset: p }); io.ok(t('weather what-if: {p}', { p })); io.data = r; return true;
});
const PRESETS = ['data', 'clear', 'overcast', 'rain', 'snow', 'fog', 'heatwave', 'coldsnap', 'storm'];
function energyKey(k, params) {
  if (k in params) return k; const f = fold(k); const ks = Object.keys(params);
  return ks.find(x => fold(x) === f) || ks.find(x => fold(x).startsWith(f)) || ks.find(x => fold(x).includes(f)) || null;
}
def('energy', 'Simulate', 'The energy model: now, one day, the year, or change what-if parameters', 'energy now | day [date] | year | set key=value …', [lit('now', 'day', 'year', 'set'), (p, toks) => (toks[0] === 'set' ? safe(() => Object.keys(app.energy.params()).map(v => ({ v: v + '=' })), []) : [])], async (a, io) => {
  const w = a._[0] || 'now';
  if (w === 'now') { const r = await T('get_energy_now'); io.kv(Object.entries(r).filter(([, v]) => scalar(v))); return true; }
  if (w === 'day') { const r = await T('run_energy_day', { date: a._[1] }); io.kv([['date', r.date], [t('weather'), r.weather ? r.weather.source : '-'], ...Object.entries(r.totals || {})]); return true; }
  if (w === 'year') { const r = await T('run_energy_year', {}); io.kv([[t('days run'), r.daysRun], [t('kWp'), r.peakKwp], [t('yield kWh/kWp'), r.specificYieldKwhPerKwp]]); io.table([t('Set-up'), 'kWh', t('autarky %'), t('bill €')], Object.entries(r.totals).map(([k, v]) => ({ k, p: v.productionKwh, a: v.autarkyPct, b: v.billEur })), { keys: ['k', 'p', 'a', 'b'] }); return true; }
  if (w === 'set') {
    const cur = (await T('get_energy_params')).params; const over = {};
    for (const p of a._.slice(1)) {
      const m = /^([\w.]+)=(.*)$/.exec(p); if (!m) { io.error(t('Expected key=value, got "{w}".', { w: p }), 'energy set battery=2 trees=off'); return false; }
      const k = energyKey(m[1], cur); if (!k) { io.error(t('No parameter "{k}".', { k: m[1] }), Object.keys(cur).join(', ')); return false; }
      const old = cur[k]; let v = m[2]; if (typeof old === 'boolean') v = /^(on|true|yes|1)$/i.test(v); else if (typeof old === 'number') { v = +v; if (isNaN(v)) { io.error(t('{k} is a number.', { k }), String(old)); return false; } } over[k] = v;
    }
    if (!Object.keys(over).length) { io.error(t('energy set key=value …'), Object.keys(cur).join(', ')); return false; }
    const r = await T('set_energy_params', { params: over }); io.ok(Object.entries(over).map(([k, v]) => k + '=' + v).join(' ')); io.data = r; return true;
  }
  io.error(t('energy now | day | year | set'), 'energy now'); return false;
});
def('thermal', 'Simulate', 'Run the thermal day for the date of the sun', 'thermal run [date]', [lit('run')], async (a, io) => {
  if (a._[0] !== 'run') { io.error(t('thermal run [date]'), 'thermal run'); return false; }
  const was = app.shell.state().bottom; const r = await T('run_thermal_day', { date: a._[1] }); if (was === 'terminal') app.shell.openTab('terminal', { focus: false }); io.kv([['date', r.date], [t('settled'), r.settled], [t('run ms'), r.runMs]]);
  io.table([t('Room'), t('min °C'), t('max °C'), t('peak'), t('heating kWh')], r.rooms.map(x => ({ r: x.room, a: x.minC, b: x.maxC, p: x.peakTime, h: x.heatingKWh })), { onRow: x => { const e = lookup(x.r, ['room'])[0]; if (e) selectThing(e); } });
  io.data = r; return true;
});
def('scenario', 'Simulate', 'Apply a what-if scenario (power cut, tripped breaker …); scenario off puts the services back', 'scenario <id>|off', [() => [{ v: 'off' }, ...A.scenario()]], async (a, io) => {
  const id = a._[0]; if (!id) { return lsCmd({ _: ['scenarios'] }, io); }
  if (id === 'off') { await T('reset_states', { openings: false }); io.ok(t('Scenario off: the services are back to their defaults.')); return true; }
  if (!app.svc) { io.error(t('Needs the services layer.')); return false; }
  const s = app.svc.scenarios.find(x => x.id === id) || app.svc.scenarios.find(x => fuzzyScore(id, x.id, Lx(x)) >= 60);
  if (!s) { io.error(t('No scenario "{id}".', { id }), nearest(id, app.svc.scenarios.map(x => x.id))); return false; }
  const r = await T('apply_scenario', { id: s.id }); io.ok(t('{name}: {n} things affected.', { name: Lx(s), n: r.affectedCount })); io.data = r; return true;
});
def('trace', 'Simulate', 'Follow the supply of a device back to its source', 'trace <device>', [A.device], async (a, io) => {
  const e = pick(a._.join(' '), ['device'], io); if (!e) return false; const r = await T('trace_supply', { id: e.id }); io.text(r.text); io.data = r; return true;
}, { restArgs: true });
def('loadpath', 'Simulate', 'Highlight what an element bears on (down) or what bears on it (up)', 'loadpath <element> [up|down]', [A.element, lit('up', 'down')], async (a, io) => {
  let dir = 'down'; const w = a._.slice(); if (w.length > 1 && (w[w.length - 1] === 'up' || w[w.length - 1] === 'down')) dir = w.pop();
  const e = pick(w.join(' '), ['element', 'door', 'window'], io); if (!e) return false;
  try { const r = await T('trace_load_path', { id: e.id, direction: dir }); io.json(r); return true; } catch (er) { io.error(String(er.message || er), t('tool list_structure lists the structural elements.')); return false; }
}, { restArgs: true });
def('reset', 'Simulate', 'Put things back: view, states, time, simulation or all (undo takes it back)', 'reset view|states|time|simulation|all', [lit('view', 'states', 'time', 'simulation', 'all')], async (a, io) => {
  const m = { view: 'view.reset', states: 'states.reset', time: 'time.reset', simulation: 'sim.reset', all: 'reset.all' }[a._[0]];
  if (!m) { io.error(t('reset view|states|time|simulation|all'), 'reset states'); return false; }
  await runCmd(m); io.ok(t('Reset: {s}', { s: a._[0] })); return true;
});
def('undo', 'Simulate', 'Undo the last reset', 'undo', [], async (a, io) => { const c = getCommand('reset.undo'); const why = c && disabledReason(c); if (why) { io.warn(t('Nothing to undo.')); return false; } await runCmd('reset.undo'); io.ok(t('Undone.')); return true; });

// ----- queries
const GRAPHS = ['main', 'weather', 'all'];
async function runQuery(text, graph, io, show) {
  if (graph && !GRAPHS.includes(graph)) { io.error(t('No graph "{g}".', { g: graph }), GRAPHS.join(', ')); return false; }
  const prev = getStore(); if (graph && graph !== prev) setStore(graph);
  const t0 = performance.now(); let j;
  try { j = await runSparql(text, () => {}); } catch (e) { io.error(String(e.message || e).split('\n')[0], t('Check the PREFIX lines; ready queries are in: examples')); return false; } finally { if (graph && graph !== prev) setStore(prev); }
  if (io.signal.aborted) return false;
  const ms = Math.round(performance.now() - t0);
  if (j.kind === 'ask') { io.text('ASK → ' + j.boolean); io.data = j.boolean; return true; }
  if (j.kind === 'select') {
    const r = toResult('SPARQL', j); r.query = text; r.ms = ms; r.source = 'terminal';
    const cols = r.cols, rows = r.rows.map(x => ({ ...x }));
    io.table(cols.map(c => c.h), rows.map(x => { const o = { _r: x }; cols.forEach(c => { o[c.k] = x[c.k] == null ? '' : String(x[c.k]); }); return o; }), { keys: cols.map(c => c.k), onRow: o => { const x = o._r; try { if (x.__i != null) app.select(app.graph.nodes[x.__i]); else if (x.__p) app.select(x.__p); } catch { /* not a thing */ } } });
    io.data = rows.map(x => Object.fromEntries(cols.map(c => [c.h, x[c.k]])));
    io.dim(t('{n} rows · {ms} ms · {g}', { n: rows.length, ms, g: (graph || prev) }));
    if (show) app.showResult(r, { open: true });
    return true;
  }
  const rows = (j.triples || j.rows || []).slice(0, 500); io.json(rows); io.dim(t('{n} rows · {ms} ms', { n: rows.length, ms })); return true;
}
def('sparql', 'Queries', 'Run a query on the current graph and print the table; --graph weather|all|main, --show also opens Results; multi-line: sparql <<  …  >>', 'sparql [--graph main|weather|all] [--show] <query…>', [], async (a, io) => {
  let raw = a.raw || '', graph = null, show = false;
  for (;;) { const m = /^--graph\s+(\w+)\s*/.exec(raw); if (m) { graph = m[1]; raw = raw.slice(m[0].length); continue; } const m2 = /^--show\s*/.exec(raw); if (m2) { show = true; raw = raw.slice(m2[0].length); continue; } break; }
  if (!raw.trim()) { io.error(t('Write a query after sparql.'), 'sparql SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }'); return false; }
  const { QNS, PRE_SERVICES } = await import('./queries.js');
  const text = /\bPREFIX\b/i.test(raw) ? raw : QNS + (app.svc ? PRE_SERVICES : '') + '\n' + raw;
  return runQuery(text, graph, io, show);
}, { restArgs: true, examples: ['sparql SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }'] });
def('shacl', 'Queries', 'Validate the graph against a SHACL example; shacl alone lists them', 'shacl [example-id]', [() => safe(() => app.validate.examples().map(e => ({ v: e.id, h: e.label })), [])], async (a, io) => {
  if (!a._[0]) { const r = await T('list_shacl_examples'); if (!r.examples.length) { io.warn(t('This page has no SHACL examples yet.')); return true; } io.table(['id', t('Name'), t('Expected')], r.examples.map(e => ({ id: e.id, n: e.label, x: e.expect })), { onRow: r2 => setInput('shacl ' + r2.id) }); return true; }
  const r = await T('run_shacl', { id: a._[0], show: false }); io.kv([[t('conforms'), r.conforms], [t('violations'), r.count], [t('expected'), r.expectedCount], ['ms', r.ms]]);
  if (r.violations && r.violations.length) io.table([t('Focus node'), t('Message')], r.violations.slice(0, 80).map(v => ({ f: String(v.focusNode).split('/').pop(), m: v.message })), { onRow: () => {} }); return true;
});
const exList = () => (app.examples || []).map((e, k) => ({ e, k })).filter(x => { try { return exampleAvailable(x.e); } catch { return true; } });
def('examples', 'Queries', 'The ready queries; examples <category> narrows the list', 'examples [category|text]', [() => { const s = new Set(exList().map(x => x.e.category).filter(Boolean)); return [...s].map(v => ({ v })); }], async (a, io) => {
  const f = a._.join(' '); let l = exList(); if (f) l = l.filter(x => x.e.category === f || fuzzyScore(f, x.e.id, x.e.title, x.e.label, x.e.category) > 0);
  if (!l.length) { io.warn(t('No ready query matches.')); return false; }
  io.table(['id', t('Category'), t('Title')], l.map(x => ({ id: String(x.e.id || x.k), c: x.e.category || '', t: x.e.title || x.e.label })), { page: 30, onRow: r => setInput('example ' + r.id) }); return true;
});
def('example', 'Queries', 'Show a ready query and run it; --no-run only shows it', 'example <id> [--no-run]', [() => safe(() => exList().map(x => ({ v: String(x.e.id || x.k), h: x.e.title || x.e.label })), [])], async (a, io) => {
  const id = a._[0]; if (!id) { io.error(t('Which query?'), t('examples lists them.')); return false; }
  const x = exList().find(y => String(y.e.id || y.k) === id) || exList().find(y => fuzzyScore(id, y.e.id, y.e.title, y.e.label) >= 60);
  if (!x) { io.error(t('No ready query "{id}".', { id }), nearest(id, exList().map(y => String(y.e.id || y.k)))); return false; }
  const e = x.e; io.text((e.title || e.label) + (e.category ? '  [' + e.category + ']' : '')); if (e.description || e.desc) io.dim(e.description || e.desc);
  const text = e.text != null ? e.text : e.q; if (!text) { io.warn(t('This query has no text.')); return false; } io.code(text);
  if (a._.includes('--no-run')) return true;
  if (e.needs && e.ready === false) { io.warn(t('It needs a selection first (select a room or a thing), then run it again.')); return true; }
  return runQuery(text, e.store && e.store !== 'main' ? e.store : null, io, false);
});

// ----- page
def('link', 'Page', 'The link that reopens what you see', 'link', [], async (a, io) => { const u = app.link.url(); io.text(u); io.data = u; return true; });
def('download', 'Page', 'Save a graph file (.rete): the current graph, the house, the services or the weather', 'download current|house|services|weather', [lit('current', 'house', 'services', 'weather')], async (a, io) => {
  const w = a._[0]; if (!['current', 'house', 'services', 'weather'].includes(w)) { io.error(t('download current|house|services|weather'), 'download current'); return false; }
  const r = await runCmd('data.download.' + w); if (r && r.name) { io.ok(t('{name} saved ({kb} KB).', { name: r.name, kb: Math.round(r.bytes / 1024) })); io.data = r; return true; } io.error(t('The download did not complete.'), t('See the status bar.')); return false;
});
def('export', 'Page', 'Export the states (JSON), the results (CSV copy) or the thermal day (CSV)', 'export states|results|thermal', [lit('states', 'results', 'thermal')], async (a, io) => {
  const m = { states: 'export.states', results: 'export.results', thermal: 'export.thermal' }[a._[0]]; if (!m) { io.error(t('export states|results|thermal'), 'export states'); return false; }
  const ok = await runCmd(m); if (ok === false) { io.error(t('Not available now.'), t('run the query or the thermal day first.')); return false; } io.ok(t('Exported: {w}', { w: a._[0] })); return true;
});
async function runCmd(id, arg) {
  const c = getCommand(id); if (!c) throw new Error(t('No command "{id}".', { id }));
  const why = disabledReason(c); if (why) throw new Error(t('{title}: {reason}', { title: c.title, reason: why }));
  return app.commands.run(id, arg);
}
async function runId(id, arg, io) {
  const c = getCommand(id); if (!c) { io.error(t('No command "{id}".', { id }), nearest(id, listCommands().map(x => x.id))); return false; }
  const why = disabledReason(c); if (why) { io.error(t('{title}: {reason}', { title: c.title, reason: why })); return false; }
  const r = await app.commands.run(id, arg);
  io.ok(c.title); if (r && typeof r === 'object') io.json(r); return true;   // a command that answers false has still run: the disabled ones were refused above
}
function sys(q, io) {
  const l = safe(() => app.svc.sysList, []); if (!l.length) { io.error(t('Needs the services layer.')); return null; }
  const s = l.find(x => x.id === q) || l.map(x => ({ x, s: fuzzyScore(q, x.id, dn('systems', x.id, x.label), x.label) })).filter(x => x.s >= 40).sort((a, b) => b.s - a.s).map(x => x.x)[0];
  if (!s) { io.error(t('No system "{q}".', { q }), l.map(x => x.id).join(', ')); return null; } return s.id;
}

// ---------------------------------------------------------------- ready scripts
const SCRIPTS = [
  { id: 'hot-afternoon', title: 'A hot afternoon: 2 July 2025, 15:00, the real weather of that year', lines: [
    '# a hot afternoon in the living room',
    'date 2025-07-02; time 15:00; weather 2025',
    'goto Wohnen',
    'open Terrassentuer',
    'thermal run',
    'energy now'] },
  { id: 'power-cut-night', title: 'A power cut at night: what loses power?', lines: [
    '# a power cut on a winter night',
    'date 2026-12-21; time 22:30',
    'xray on; layer electrical on',
    'scenario power-cut',
    'ls devices of electrical',
    'scenario off; xray off'] },
  { id: 'tour-services', title: 'A tour of the services: each system on its own', lines: [
    '# each system isolated for a moment',
    'xray on',
    'isolate electrical; sleep 700',
    'isolate water-cold; sleep 700',
    'isolate heating; sleep 700',
    'isolate ventilation; sleep 700',
    'isolate off; xray off'] },
];

// ---------------------------------------------------------------- running a line
function nearest(w, list) {
  const f = fold(w); const sc = list.map(x => { const g = fold(x); return { x, d: lev(f, g.slice(0, Math.max(f.length + 2, 4))), s: fuzzyScore(w, x) }; });
  const near = sc.filter(y => y.d <= (f.length <= 4 ? 1 : f.length <= 7 ? 2 : 3) || y.s >= 60).sort((a, b) => a.d - b.d || b.s - a.s).slice(0, 4).map(y => y.x);
  return near.length ? t('Did you mean: {l}?', { l: near.join(', ') }) : t('help lists the commands.');
}
function lev(a, b) {
  const m = a.length, n = b.length; if (!m) return n; if (!n) return m; let p = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) { const c = [i]; for (let j = 1; j <= n; j++) c[j] = Math.min(p[j] + 1, c[j - 1] + 1, p[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); p = c; }
  return p[n];
}
function unknown(name, io) { io.error(t('Unknown command "{name}".', { name }), nearest(name, [...REG.keys(), ...listCommands().map(c => c.id)])); return false; }
async function runSegment(seg, ctx, io) {
  let name = seg.tokens[0]; const rest = seg.tokens.slice(1);
  if (name.startsWith(':') && name.length > 1) return REG.get('tool').run({ _: [name.slice(1), ...rest], raw: '' }, io, ctx);
  name = ALIAS[name] || name;
  const c = REG.get(name);
  if (c) { const r = await c.run({ _: rest, raw: seg.raw != null ? seg.raw : rest.join(' '), flags: {} }, io, ctx); return r !== false; }
  if (getCommand(name)) return runId(name, rest.join(' ') || undefined, io);
  return unknown(name, io);
}
async function execLine(line, ctx, io) {
  const segs = parseLine(line); let ok = true, ranAny = false;
  for (const seg of segs) {
    if (ctx.ac.signal.aborted) { io.warn(t('Cancelled.')); return false; }
    if (seg.join === '&&' && !ok) continue;
    ranAny = true;
    try { ok = await runSegment(seg, ctx, io); if (ctx.ac.signal.aborted) { io.warn(t('Cancelled.')); return false; } }
    catch (e) { ok = false; if (!ctx.ac.signal.aborted) io.error(String(e && e.message || e).split('\n')[0], t('help <command> shows how it is used.')); }
  }
  return ranAny ? ok : true;
}
async function runScript(text, ctx, io) {
  const cmds = joinBlocks(String(text).split(/\r?\n/)).filter(l => l.trim() && !l.trim().startsWith('#')); let bad = 0;
  for (const c of cmds) {
    if (ctx.ac.signal.aborted) { io.warn(t('Cancelled.')); return false; }
    io.dim('$ ' + c.replace(/\n/g, ' ↵ ').slice(0, 160)); const ok = await execLine(c, ctx, io); if (!ok) bad++;
    await sleep(0);
  }
  if (bad) io.warn(t('{n} lines ran, {bad} failed.', { n: cmds.length, bad })); else io.ok(t('{n} lines ran.', { n: cmds.length }));
  return bad === 0;
}
function echoLine(line) { const d = el('div', 'tm-l tm-echo'); d.append(promptNode(), document.createTextNode(' ' + line)); out.append(d); scroll(); return d; }
function runLine(line, { echo = true } = {}) {
  const job = state.queue.then(async () => {
    const text = String(line).replace(/\s+$/, ''); const ac = new AbortController(); const ctx = { ac }; state.running = ctx; app.terminalRunning = true; setBusy(true);
    state.more = null;
    if (echo) echoLine(text.includes('\n') ? text.split('\n')[0] + ' …' : text);
    const io = makeIo(ctx); let ok = false;
    try { const cmds = text.includes('\n') ? joinBlocks(text.split(/\r?\n/)) : [text]; ok = cmds.length > 1 ? await runScript(text, ctx, io) : await execLine(cmds[0], ctx, io); }
    catch (e) { io.error(String(e && e.message || e)); }
    state.running = null; app.terminalRunning = false; setBusy(false); promptUpdate();
    if (app.log) app.log(ok ? 'info' : 'warn', 'terminal', text.slice(0, 200), { ok });
    return { ok, output: io.lines.join('\n'), data: io.data };
  });
  state.queue = job.catch(() => {}); return job;
}

// ---------------------------------------------------------------- the prompt, the input, history
const roomNow = () => {
  try { const w = app.walk && app.walk.info && app.walk.info(); if (!w || !w.active || !w.room) return ''; const r = [...app.roomByGuid.values()].find(x => x.label === w.room || x.guid === w.room); return r ? roomName(r.guid, r.label) : String(w.room); } catch { return ''; }
};
function promptText() { const m = app.mode === 'walk' ? 'first-person' : app.mode === 'fly' ? 'fly' : 'orbit'; const r = m === 'first-person' ? roomNow() : ''; return 'fzk:' + m + (r ? '/' + r : '') + ' ›'; }
function promptNode() { const s = el('span', 'tm-ps', promptText()); return s; }
function promptUpdate() { if (psEl) psEl.textContent = state.cont ? '…' : promptText(); }
function setBusy(b) { if (panel) panel.classList.toggle('busy', b); }
function setInput(v) { if (!input) return; input.value = v; input.focus(); sugClose(); input.setSelectionRange(v.length, v.length); app.shell && app.shell.openTab('terminal', { focus: false }); }
const loadHist = () => { try { const a = JSON.parse(localStorage.getItem(HKEY) || '[]'); state.hist = Array.isArray(a) ? a.slice(-100) : []; } catch { state.hist = []; } };
function saveHist() { try { localStorage.setItem(HKEY, JSON.stringify(state.hist.slice(-100))); } catch { /* no storage */ } }
function pushHist(l) { if (!l.trim()) return; if (state.hist[state.hist.length - 1] !== l) state.hist.push(l); saveHist(); }

function sugOpen(list, partial) {
  state.sugs = list; state.si = -1; sugEl.innerHTML = ''; if (!list.length) { sugClose(); return; }
  list.forEach((c, i) => { const r = el('div', 'tm-s'); r.setAttribute('role', 'option'); r.id = 'tmS' + i; const v = el('span', 'v', c.v); const h = el('span', 'h', c.hint); r.append(v, h); r.addEventListener('pointerdown', e => { e.preventDefault(); sugApply(i); }); sugEl.append(r); });
  sugEl.hidden = false; input.setAttribute('aria-expanded', 'true');
}
function sugClose() { if (!sugEl) return; sugEl.hidden = true; state.sugs = []; state.si = -1; input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant'); }
function sugMark() { [...sugEl.children].forEach((c, i) => { c.classList.toggle('on', i === state.si); c.setAttribute('aria-selected', String(i === state.si)); }); if (state.si >= 0) { input.setAttribute('aria-activedescendant', 'tmS' + state.si); const c = sugEl.children[state.si]; if (c && c.scrollIntoView) c.scrollIntoView({ block: 'nearest' }); } }
function sugApply(i) { const c = state.sugs[i]; if (!c) return; input.value = c.line + (c.line.endsWith('=') ? '' : ' '); sugClose(); input.focus(); }
function complete(back) {
  const line = input.value; const all = candidates(line);
  if (!all.length) { sugClose(); return; }
  // words that start with what was typed come first and are the ones that fill in; the others stay in the list
  const pre = all.filter(c => c.s >= 80), cs = pre.length ? pre : all;
  if (state.sugs.length && state.sugs.length === cs.length && state.si >= -1 && !sugEl.hidden) { state.si = (state.si + (back ? -1 : 1) + cs.length) % cs.length; sugMark(); input.value = state.sugs[state.si].line; return; }
  if (cs.length === 1) { input.value = cs[0].line + (cs[0].line.endsWith('=') ? '' : ' '); sugClose(); return; }
  // the longest common start of the candidates fills in, the list shows the rest
  const lcp = cs.map(c => c.line).reduce((a, b) => { let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++; return a.slice(0, i); });
  if (lcp.length > line.length) input.value = lcp;
  sugOpen(pre.length ? pre.concat(all.filter(c => c.s < 80)) : all, cs[0].partial);
}
async function submit() {
  const v = input.value;
  if (state.confirm) return;
  if (state.running) { echoLine(v); makeIo({ ac: new AbortController() }).warn(t('Busy: Ctrl+C cancels the running command.')); return; }
  // a continued command: `sparql <<` collects lines until >>, a trailing \ joins the next line
  if (state.cont) {
    if (state.cont.here) { if (v.trim() === '>>') { const c = state.cont.head + ' ' + state.cont.lines.join('\n'); state.cont = null; input.value = ''; promptUpdate(); pushHist(c.replace(/\n/g, ' ')); return runLine(c, { echo: false }); } state.cont.lines.push(v); echoLine(v); input.value = ''; return; }
    const c = state.cont.lines.join(' ') + ' ' + v.replace(/\\$/, '').trim(); if (/\\$/.test(v)) { state.cont.lines = [c]; echoLine(v); input.value = ''; return; } state.cont = null; input.value = ''; promptUpdate(); pushHist(c); return runLine(c);
  }
  const hm = /^(\s*sparql(?:\s+--[a-z]+(?:\s+\w+)?)*)\s*<<\s*$/.exec(v);
  if (hm) { state.cont = { here: true, head: hm[1].trim(), lines: [] }; echoLine(v); input.value = ''; promptUpdate(); return; }
  if (/\\\s*$/.test(v)) { state.cont = { here: false, lines: [v.replace(/\\\s*$/, '').trim()] }; echoLine(v); input.value = ''; promptUpdate(); return; }
  input.value = ''; state.hi = -1; sugClose(); pushHist(v);
  if (!v.trim()) { echoLine(''); return; }
  return runLine(v);
}
function askConfirm(lines, text) {
  const n = lines.length; const box = el('div', 'tm-l tm-confirm'); const q = el('span', '', t('Run {n} lines?', { n }));
  const go = el('button', 'btn sm primary', t('Run')); go.type = 'button'; const no = el('button', 'btn sm', t('Cancel')); no.type = 'button'; const pl = el('button', 'btn sm', t('Put in the input')); pl.type = 'button';
  const prev = el('pre', 'tm-json', lines.slice(0, 6).join('\n') + (n > 6 ? '\n… ' + (n - 6) : ''));
  const row = el('div', 'tm-cb'); row.append(go, no, pl); box.append(q, prev, row); out.append(box); scroll();
  state.confirm = box; const done = run => { state.confirm = null; box.remove(); input.focus(); if (run === 'run') { lines.forEach(pushHist); runLine(text); } else if (run === 'put') { input.value = lines.join(' ; '); } };
  go.onclick = () => done('run'); no.onclick = () => done('no'); pl.onclick = () => done('put'); go.focus();
  box.addEventListener('keydown', e => { if (e.key === 'Escape') { e.preventDefault(); done('no'); } });
}
function onKey(e) {
  const k = e.key;
  if (k === 'Enter') { e.preventDefault(); if (state.si >= 0 && !sugEl.hidden) { sugApply(state.si); return; } submit(); return; }
  if (k === 'Tab') { e.preventDefault(); complete(e.shiftKey); return; }
  if (k === 'Escape') { e.preventDefault(); e.stopPropagation(); if (!sugEl.hidden) { sugClose(); return; } if (state.cont) { state.cont = null; input.value = ''; promptUpdate(); return; } input.blur(); return; }
  if ((k === 'ArrowUp' || k === 'ArrowDown') && !sugEl.hidden && state.sugs.length) { e.preventDefault(); state.si = (state.si + (k === 'ArrowDown' ? 1 : -1) + state.sugs.length) % state.sugs.length; sugMark(); return; }
  if (k === 'ArrowUp') { e.preventDefault(); if (state.hi < 0) { state.draft = input.value; state.hi = state.hist.length; } if (state.hi > 0) { state.hi--; input.value = state.hist[state.hi]; } return; }
  if (k === 'ArrowDown') { e.preventDefault(); if (state.hi < 0) return; state.hi++; input.value = state.hi >= state.hist.length ? (state.hi = -1, state.draft) : state.hist[state.hi]; return; }
  if (e.ctrlKey && !e.altKey && !e.metaKey) {
    if (k === 'l' || k === 'L') { e.preventDefault(); out.textContent = ''; state.more = null; return; }
    if (k === 'c' || k === 'C') { if (input.selectionStart !== input.selectionEnd) return; e.preventDefault(); if (state.running) { state.running.ac.abort(); out.append(el('div', 'tm-l tm-dim', '^C')); scroll(); } else { echoLine(input.value + '^C'); input.value = ''; state.cont = null; promptUpdate(); } return; }
    if (k === 'r' || k === 'R') { e.preventDefault(); const q = input.value.trim(); const i = [...state.hist].reverse().findIndex(h => fuzzyScore(q, h) > 0); if (i >= 0) input.value = state.hist[state.hist.length - 1 - i]; return; }
  }
  if (state.si >= 0) { state.si = -1; }
}
function onInput() {
  state.hi = -1; if (!sugEl.hidden) { const cs = candidates(input.value); if (cs.length) sugOpen(cs, cs[0].partial); else sugClose(); }
}
function onPaste(e) {
  const txt = (e.clipboardData || window.clipboardData).getData('text'); if (!/\n/.test(txt.replace(/\n+$/, ''))) return;
  e.preventDefault(); const lines = joinBlocks(txt.replace(/\n+$/, '').split(/\r?\n/)).filter(l => l.trim() && !l.trim().startsWith('#'));
  if (lines.length <= 1) { input.value += lines[0] || ''; return; }
  askConfirm(lines, txt.replace(/\n+$/, ''));
}

// ---------------------------------------------------------------- mounting
const CSS = `
.tm{display:flex;flex-direction:column;flex:1;min-height:0;background:var(--code-bg);color:var(--ink);font:12.5px/1.5 var(--mono);position:relative}
.tm-out{flex:1;min-height:0;overflow:auto;padding:8px 12px;user-select:text;-webkit-user-select:text;cursor:text}
.tm-l{white-space:pre-wrap;word-break:break-word}
.tm-dim{color:var(--dim)} .tm-ok{color:var(--ok)} .tm-warn{color:var(--warn)}
.tm-err{color:var(--warn);border-left:2px solid var(--bad);padding-left:8px;margin:2px 0} .tm-err .tm-hint{color:var(--dim)}
.tm-echo{margin-top:6px} .tm-ps{color:var(--accent);font-weight:600;white-space:nowrap}
.tm-tw{overflow-x:auto;margin:2px 0}
.tm-tbl,.tm-kv{border-collapse:collapse;font:inherit}
.tm-tbl th{position:sticky;top:0;text-align:left;color:var(--dim);font-weight:600;padding:1px 14px 1px 0;border-bottom:1px solid var(--line);white-space:nowrap}
.tm-tbl td,.tm-kv td{padding:1px 14px 1px 0;white-space:nowrap;max-width:46ch;overflow:hidden;text-overflow:ellipsis}
.tm-tbl td.num{text-align:right} .tm-tbl tr.click{cursor:pointer} .tm-tbl tr.click:hover td,.tm-tbl tr.click:focus-visible td{background:var(--accent-weak);outline:none}
.tm-kv th{text-align:left;color:var(--dim);font-weight:400;padding:0 14px 0 0;white-space:nowrap;vertical-align:top} .tm-kv td{white-space:pre-wrap;max-width:none}
.tm-json{margin:2px 0;padding:0;font:inherit;white-space:pre-wrap;word-break:break-word;background:none;border:0;color:var(--ink)}
.tm-det>summary{cursor:pointer;color:var(--dim)} .tm-det[open]>summary{margin-bottom:2px}
.tm-code{margin:2px 0;border-left:2px solid var(--line2);padding-left:8px;max-height:220px;overflow:auto} .tm-code pre{margin:0;font:inherit;white-space:pre}
.tm-script{border:1px solid var(--line);border-radius:6px;padding:6px 8px;margin:4px 0} .tm-sh{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.tm-confirm{border:1px solid var(--accent);border-radius:6px;padding:6px 8px;margin:6px 0;background:var(--accent-weak)} .tm-cb{display:flex;gap:6px;margin-top:4px}
.tm-in{display:flex;align-items:center;gap:8px;padding:6px 12px;border-top:1px solid var(--line);background:var(--s1);flex:none}
.tm-in .tm-ps{flex:none} .tm.busy .tm-ps{opacity:.5}
.tm-input{flex:1;min-width:0;background:transparent;border:0;color:var(--ink);font:inherit;padding:4px 0;outline:none}
.tm-sug{position:absolute;left:12px;right:12px;bottom:46px;max-height:220px;overflow:auto;background:var(--s2);border:1px solid var(--line2);border-radius:6px;box-shadow:var(--shadow-2);z-index:3;padding:3px}
.tm-s{display:flex;gap:12px;padding:2px 8px;border-radius:4px;cursor:pointer} .tm-s .v{color:var(--ink)} .tm-s .h{color:var(--dim);margin-left:auto;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:55%} .tm-s.on,.tm-s:hover{background:var(--accent-weak)}
`;
export function initTerminal() {
  if (!document.getElementById('terminal-css')) { const st = document.createElement('style'); st.id = 'terminal-css'; st.textContent = CSS; document.head.appendChild(st); }
  const root = $('tp-terminal'); if (!root) return null;
  root.innerHTML = `<div class="tm" role="region" aria-label="${esc(t('Terminal'))}"><div class="tm-out" id="tmOut" role="log" aria-live="polite" aria-label="${esc(t('Terminal output'))}"></div><div class="tm-sug" id="tmSug" role="listbox" aria-label="${esc(t('Suggestions'))}" hidden></div><div class="tm-in"><label class="tm-ps" id="tmPs" for="tmIn"></label><input class="tm-input" id="tmIn" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="tmSug" placeholder="${esc(t('Type a command, Tab completes, help lists them'))}"></div></div>`;
  panel = root.querySelector('.tm'); out = $('tmOut'); input = $('tmIn'); psEl = $('tmPs'); sugEl = $('tmSug');
  loadHist(); promptUpdate();
  input.addEventListener('keydown', onKey); input.addEventListener('input', onInput); input.addEventListener('paste', onPaste); input.addEventListener('blur', () => setTimeout(sugClose, 120));
  input.addEventListener('focus', promptUpdate);
  out.addEventListener('click', e => { if (e.target.closest('button,summary,tr.click,a,details')) return; if (!String(getSelection())) input.focus(); });
  for (const ev of ['mode', 'walk', 'camera-mode']) app.on(ev, promptUpdate);
  addEventListener('keydown', e => {   // Ctrl+` on layouts where the backtick is a dead key
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === 'Backquote' && e.key !== '`') { e.preventDefault(); toggleFocus(); }
  });
  app.shell.onTab('terminal', o => { promptUpdate(); setTimeout(() => { if (!o || o.focus !== false) input.focus({ preventScroll: true }); }, 0); });
  const banner = el('div', 'tm-l tm-dim', t('Terminal. Verb first, English words: help lists the commands, Tab completes, "help scripts" has three ready scripts.')); out.append(banner);
  app.terminal = { run: runLine, print, open, focus: () => input.focus(), setInput, history: () => state.hist.slice(), register, complete: l => candidates(l), describe, helpEntries, toggleFocus };
  app.emit('terminal-ready', app.terminal);   // the modules that started before the terminal (gas-live.js, materials-boot.js, session-graph.js) register their words on this
  return app.terminal;
}
function toggleFocus() {
  if (document.activeElement === input) { input.blur(); try { app.renderer.domElement.focus && app.renderer.domElement.focus(); } catch { /* none */ } return; }
  app.shell.openTab('terminal'); setTimeout(() => input.focus({ preventScroll: true }), 0);
}
function open() { app.shell.openTab('terminal'); }
function print(x) { const d = typeof x === 'string' ? el('div', 'tm-l', x) : x; out.append(d); scroll(); }
function register(c) {
  if (!c || !c.name || typeof c.run !== 'function') throw new Error('register({name, summary, usage, run}) needs a name and a run function.');
  REG.set(c.name, { name: c.name, group: c.group || 'Page', summary: c.summary || '', summaryT: c.summary || '', usage: c.usage || c.name, args: c.args || null, complete: c.complete, run: c.run, restArgs: true, external: true });
  return () => REG.delete(c.name);
}
function describe(line) {
  const segs = parseLine(line); const seg = segs[segs.length - 1]; if (!seg) return t('Type a terminal command, for example: xray on');
  const n = ALIAS[seg.tokens[0]] || seg.tokens[0]; const c = REG.get(n); if (c) return c.usage + ' — ' + c.summaryT; const cm = getCommand(n); if (cm) return cm.id + ' — ' + cm.title;
  return t('Unknown command "{name}".', { name: n });
}
function helpEntries(q) { return [...REG.values()].filter(c => !c.hidden).map(c => ({ c, s: q ? fuzzyScore(q, c.name, c.summaryT, c.summary, c.usage) : 1 })).filter(x => x.s).sort((a, b) => b.s - a.s).slice(0, 12).map(x => ({ name: x.c.name, summary: x.c.summaryT })); }
export const terminalCommands = () => [...REG.values()].map(c => ({ name: c.name, group: c.group, usage: c.usage, summary: c.summary }));
