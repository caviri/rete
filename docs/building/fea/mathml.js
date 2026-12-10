// Content MathML (the strict subset of docs/building/README.md, "Analysis panes") -> presentation MathML, the identifiers of a formula, and a validator.
// Pure ESM, strings in and out, no DOM and no imports: it runs in node, a page and a Worker. The browser draws the result (<math> is native in current browsers).
//
//   contentToPresentation(content) -> '<math xmlns="http://www.w3.org/1998/Math/MathML"><mrow>...</mrow></math>'   throws Error when validateContent finds errors
//   identifiersOf(content)         -> ['R_si', 'd_j', ...]   the names of the <ci> elements in order of first appearance, by the README convention:
//                                      <ci><msub><mi>R</mi><mi>si</mi></msub></ci> is "R_si", <msup> gives "x^2" style names ("base^sup"), a plain <ci>x</ci> is "x";
//                                      the bound variable of a sum or integral (<bvar>) is listed too
//   validateContent(content)       -> [] or a list of error strings: well-formed, only allowed elements, the arity of each operator
//
// Allowed elements: math, apply, the operators eq approx lt gt leq geq plus minus times divide power root exp ln log sin cos tan arcsin arccos arctan abs min max sum int
// diff partialdiff and or transpose, the qualifiers bvar lowlimit uplimit degree logbase, piecewise piece otherwise, vector matrix matrixrow, ci cn pi exponentiale infinity
// csymbol. Inside a ci: mi mn mo mtext mrow msub msup msubsup. An int may have a lowlimit alone: it is then the region of integration (written below the sign).
// Parentheses come from the precedence of the operators: a sum is a term of an addition only in brackets unless it is the last term; a unary minus is a sign.

const OPS = new Set(['eq', 'approx', 'lt', 'gt', 'leq', 'geq', 'plus', 'minus', 'times', 'divide', 'power', 'root', 'exp', 'ln', 'log', 'sin', 'cos', 'tan', 'arcsin', 'arccos', 'arctan',
  'abs', 'min', 'max', 'sum', 'int', 'diff', 'partialdiff', 'and', 'or', 'transpose']);
const QUAL = new Set(['bvar', 'lowlimit', 'uplimit', 'degree', 'logbase']);
const ATOMS = new Set(['ci', 'cn', 'pi', 'exponentiale', 'infinity', 'csymbol']);
const CONTAINERS = new Set(['piecewise', 'vector', 'matrix']);
const CI_KIDS = new Set(['mi', 'mn', 'mo', 'mtext', 'mrow', 'msub', 'msup', 'msubsup']);
const REL = { eq: '=', approx: '≈', lt: '<', gt: '>', leq: '≤', geq: '≥' };
const FUNC = new Set(['sin', 'cos', 'tan', 'arcsin', 'arccos', 'arctan', 'ln', 'log']);

// ---------------------------------------------------------------- a small XML reader
function decode(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|amp|quot|apos);/g, (m, e) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[e];
  });
}
function parseXml(src, errors) {
  const root = { t: '#root', c: [], a: {} }, stack = [root], re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<\s*(\/)?\s*([A-Za-z][\w.:-]*)((?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/)?\s*>|([^<]+)|(<)/g;
  let m;
  while ((m = re.exec(src))) {
    if (m[7]) { errors.push('stray "<" in the text'); continue; }
    if (m[6] !== undefined) { const tx = decode(m[6]); if (tx.trim()) stack[stack.length - 1].c.push({ t: '#text', s: tx }); continue; }
    if (m[1] !== undefined) { stack[stack.length - 1].c.push({ t: '#text', s: m[1] }); continue; }
    if (!m[3]) continue;                                   // comment or processing instruction
    const name = m[3];
    if (m[2]) {
      const top = stack.pop();
      if (!top || top.t !== name || stack.length === 0) { errors.push('closing </' + name + '> does not match ' + (top && top.t !== '#root' ? '<' + top.t + '>' : 'anything')); if (top && top.t === '#root') stack.push(top); }
      continue;
    }
    const a = {}; for (const at of (m[4] || '').matchAll(/([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) a[at[1]] = decode(at[2] !== undefined ? at[2] : at[3]);
    const el = { t: name, a, c: [] };
    stack[stack.length - 1].c.push(el);
    if (!m[5]) stack.push(el);
  }
  if (stack.length > 1) errors.push('<' + stack[stack.length - 1].t + '> is not closed');
  return root;
}
const kids = (n) => n.c.filter((x) => x.t !== '#text');
const text = (n) => (n.t === '#text' ? n.s : n.c.map(text).join(''));

// ---------------------------------------------------------------- identifiers
function ciName(n) {
  const k = kids(n);
  if (!k.length) return text(n).trim();
  const part = (x) => {
    if (x.t === 'msub') { const [b, s] = kids(x); return part(b) + '_' + part(s); }
    if (x.t === 'msup') { const [b, s] = kids(x); return part(b) + '^' + part(s); }
    if (x.t === 'msubsup') { const [b, s, p] = kids(x); return part(b) + '_' + part(s) + '^' + part(p); }
    if (x.t === 'mrow') return x.c.map(part).join('');
    if (x.t === '#text') return x.s.trim();
    return text(x).trim();
  };
  return k.map(part).join('');
}
function walk(n, f) { f(n); for (const x of n.c) if (x.t !== '#text') walk(x, f); }
function parse(content) {
  const errors = [], doc = parseXml(String(content), errors), top = kids(doc);
  return { errors, doc, math: top.length === 1 && top[0].t === 'math' ? top[0] : null, top };
}
export function identifiersOf(content) {
  const { math } = parse(content), out = [];
  if (!math) return out;
  walk(math, (n) => { if (n.t === 'ci') { const nm = ciName(n); if (nm && !out.includes(nm)) out.push(nm); } });
  return out;
}

// ---------------------------------------------------------------- validation
export function validateContent(content) {
  const { errors, math, top } = parse(content);
  if (errors.length) return errors;
  if (!math) return [top.length ? 'the root element must be <math>, found <' + (top[0] && top[0].t) + '>' : 'empty'];
  const err = (m) => errors.push(m), body = kids(math);
  if (body.length !== 1) err('<math> must hold exactly one expression, found ' + body.length);
  const num = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
  const chk = (n, where) => {
    const t = n.t, k = kids(n);
    if (t === 'ci') {
      for (const x of k) { if (!CI_KIDS.has(x.t)) err('<ci> may not hold <' + x.t + '>'); }
      if (!ciName(n)) err('empty <ci>'); return;
    }
    if (t === 'cn') { if (k.length) err('<cn> holds only a number'); else if (!num.test(text(n).trim())) err('<cn> "' + text(n).trim() + '" is not a number'); return; }
    if (t === 'pi' || t === 'exponentiale' || t === 'infinity') { if (k.length) err('<' + t + '> is empty'); return; }
    if (t === 'csymbol') { if (k.length || !text(n).trim()) err('<csymbol> holds a name'); return; }
    if (t === 'piecewise') {
      let pieces = 0, other = 0;
      for (const x of k) {
        if (x.t === 'piece') { pieces++; const y = kids(x); if (y.length !== 2) err('<piece> needs a value and a condition'); else y.forEach((z) => chk(z, 'piece')); }
        else if (x.t === 'otherwise') { other++; const y = kids(x); if (y.length !== 1) err('<otherwise> needs one value'); else chk(y[0], 'otherwise'); }
        else err('<piecewise> holds <piece> and <otherwise>, found <' + x.t + '>');
      }
      if (!pieces) err('<piecewise> needs a <piece>'); if (other > 1) err('<piecewise> has more than one <otherwise>'); return;
    }
    if (t === 'vector') { if (!k.length) err('empty <vector>'); k.forEach((z) => chk(z, 'vector')); return; }
    if (t === 'matrix') {
      let w = -1;
      if (!k.length) err('empty <matrix>');
      for (const r of k) {
        if (r.t !== 'matrixrow') { err('<matrix> holds <matrixrow>, found <' + r.t + '>'); continue; }
        const c = kids(r); if (w >= 0 && c.length !== w) err('<matrix> rows have different lengths'); w = c.length; if (!c.length) err('empty <matrixrow>'); c.forEach((z) => chk(z, 'matrixrow'));
      } return;
    }
    if (t === 'apply') {
      if (!k.length) { err('empty <apply>'); return; }
      const head = k[0], op = head.t;
      const quals = k.slice(1).filter((x) => QUAL.has(x.t)), args = k.slice(1).filter((x) => !QUAL.has(x.t));
      const q = (nm) => quals.filter((x) => x.t === nm);
      if (!OPS.has(op) && op !== 'ci' && op !== 'csymbol') { err('<apply> must start with an operator, a <csymbol> or a <ci>, found <' + op + '>'); return; }
      if (op === 'ci') chk(head, 'head'); if (op === 'csymbol') chk(head, 'head');
      const nArg = args.length, need = (lo, hi) => { if (nArg < lo || (hi !== undefined && nArg > hi)) err('<' + op + '> takes ' + (hi === lo ? lo : hi === undefined ? 'at least ' + lo : lo + ' to ' + hi) + ' argument(s), found ' + nArg); };
      const allowQ = (...names) => { for (const x of quals) if (!names.includes(x.t)) err('<' + x.t + '> is not allowed in <' + op + '>'); };
      if (op in REL) { need(2); allowQ(); }
      else if (op === 'plus' || op === 'times' || op === 'and' || op === 'or' || op === 'min' || op === 'max') { need(op === 'min' || op === 'max' ? 1 : 2); allowQ(); }
      else if (op === 'minus') { need(1, 2); allowQ(); }
      else if (op === 'divide' || op === 'power') { need(2, 2); allowQ(); }
      else if (op === 'root') { need(1, 1); allowQ('degree'); if (q('degree').length > 1) err('<root> has more than one <degree>'); }
      else if (op === 'exp' || op === 'abs' || op === 'transpose' || (FUNC.has(op) && op !== 'log' && op !== 'ln') || op === 'ln') { need(1, 1); allowQ(); }
      else if (op === 'log') { need(1, 1); allowQ('logbase'); }
      else if (op === 'sum' || op === 'int') {
        need(1, 1); allowQ('bvar', 'lowlimit', 'uplimit'); if (q('bvar').length !== 1) err('<' + op + '> needs one <bvar>');
        const lo = q('lowlimit').length, up = q('uplimit').length;
        if (lo > 1 || up > 1) err('<' + op + '> has a repeated limit'); if (up && !lo) err('<uplimit> without <lowlimit>'); if (lo && !up && op === 'sum') err('<sum> with a <lowlimit> needs an <uplimit>');
      }
      else if (op === 'diff' || op === 'partialdiff') {
        need(1, 1); allowQ('bvar', 'degree'); if (q('bvar').length !== 1) err('<' + op + '> needs one <bvar>');
      }
      else if (op === 'ci' || op === 'csymbol') { need(1); allowQ(); }
      for (const x of quals) {
        const y = kids(x);
        if (x.t === 'bvar') { if (!y.length || y[0].t !== 'ci') err('<bvar> holds a <ci>'); else { chk(y[0], 'bvar'); for (const z of y.slice(1)) { if (z.t !== 'degree') err('<bvar> may hold a <degree>, found <' + z.t + '>'); else kids(z).forEach((w) => chk(w, 'degree')); } } }
        else { if (y.length !== 1) err('<' + x.t + '> holds exactly one expression'); else chk(y[0], x.t); }
      }
      for (const a of args) chk(a, op); return;
    }
    if (OPS.has(t) || QUAL.has(t) || t === 'piece' || t === 'otherwise' || t === 'matrixrow') err('<' + t + '> is only valid inside its <apply> (found in ' + where + ')');
    else err('<' + t + '> is not in the allowed subset');
  };
  if (body.length === 1) chk(body[0], 'math');
  return errors;
}

// ---------------------------------------------------------------- presentation
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const mi = (s) => '<mi>' + esc(s) + '</mi>', mn = (s) => '<mn>' + esc(s) + '</mn>', mo = (s) => '<mo>' + esc(s) + '</mo>';
const row = (s) => '<mrow>' + s + '</mrow>';
const paren = (s) => '<mrow><mo>(</mo>' + s + '<mo>)</mo></mrow>';
const APPLY = mo('⁡'), TIMES = mo('⁢');

function ciPres(n) {
  const k = kids(n);
  if (!k.length) return mi(text(n).trim());
  const one = (x) => {
    if (x.t === 'mi' || x.t === 'mn' || x.t === 'mo' || x.t === 'mtext') return '<' + x.t + '>' + esc(text(x).trim()) + '</' + x.t + '>';
    if (x.t === 'mrow') return '<mrow>' + kids(x).map(one).join('') + '</mrow>';
    if (x.t === 'msub' || x.t === 'msup' || x.t === 'msubsup') return '<' + x.t + '>' + kids(x).map(one).join('') + '</' + x.t + '>';
    return mi(text(x).trim());
  };
  return k.length === 1 ? one(k[0]) : row(k.map(one).join(''));
}

// precedence: 0.5 and/or, 1 reference for relations, 3 plus/minus, 3.5 unary minus / sum / int, 4 times, 5 diff, 6 power, 8 function application, 10 atoms and self-delimiting forms
function isNeg(n) { return (n.t === 'apply' && kids(n)[0].t === 'minus' && kids(n).length === 2) || (n.t === 'cn' && /^\s*-/.test(text(n))); }
function precOf(n) {
  if (n.t === 'cn') return /^\s*-/.test(text(n)) ? 3.5 : /e/i.test(text(n)) ? 4 : 10;
  if (n.t !== 'apply') return 10;
  const k = kids(n), op = k[0].t, nargs = k.slice(1).filter((x) => !QUAL.has(x.t)).length;
  if (op in REL) return 2; if (op === 'and' || op === 'or') return 0.5;
  if (op === 'plus') return nargs === 1 ? precOf(k[1]) : 3;
  if (op === 'minus') return nargs === 1 ? 3.5 : 3;
  if (op === 'times') return nargs === 1 ? precOf(k[1]) : 4;
  if (op === 'divide' || op === 'root' || op === 'abs') return 10;
  if (op === 'power') return 6;
  if (op === 'sum' || op === 'int') return 3.5;
  if (op === 'diff' || op === 'partialdiff') return 5;
  if (op === 'exp') return 6;
  return 8;
}
const wrap = (n, min) => (precOf(n) < min ? paren(pres(n)) : pres(n));
function numPres(s) {
  s = s.trim();
  const m = /^([+-]?[\d.]+)[eE]([+-]?\d+)$/.exec(s);
  if (m) return mn(m[1]) + mo('×') + '<msup>' + mn('10') + mn(m[2].replace(/^\+/, '')) + '</msup>';
  return mn(s);
}
function pres(n) {
  const t = n.t;
  if (t === 'ci') return ciPres(n);
  if (t === 'cn') { const s = text(n).trim(); return /^-/.test(s) ? mo('−') + numPres(s.slice(1)) : numPres(s); }
  if (t === 'pi') return mi('π'); if (t === 'exponentiale') return mi('ⅇ'); if (t === 'infinity') return mi('∞');
  if (t === 'csymbol') return mi(text(n).trim());
  if (t === 'piecewise') {
    const rows = [];
    for (const x of kids(n)) {
      const y = kids(x);
      if (x.t === 'piece') rows.push('<mtr><mtd>' + pres(y[0]) + '</mtd><mtd><mtext>&#160;if&#160;</mtext>' + pres(y[1]) + '</mtd></mtr>');
      else rows.push('<mtr><mtd>' + pres(y[0]) + '</mtd><mtd><mtext>&#160;otherwise</mtext></mtd></mtr>');
    }
    return row('<mo>{</mo><mtable columnalign="left left">' + rows.join('') + '</mtable>');
  }
  if (t === 'vector') return row('<mo>[</mo><mtable>' + kids(n).map((x) => '<mtr><mtd>' + pres(x) + '</mtd></mtr>').join('') + '</mtable><mo>]</mo>');
  if (t === 'matrix') return row('<mo>[</mo><mtable>' + kids(n).map((r) => '<mtr>' + kids(r).map((x) => '<mtd>' + pres(x) + '</mtd>').join('') + '</mtr>').join('') + '</mtable><mo>]</mo>');
  // apply
  const k = kids(n), head = k[0], op = head.t, quals = k.slice(1).filter((x) => QUAL.has(x.t)), args = k.slice(1).filter((x) => !QUAL.has(x.t));
  const q = (nm) => quals.find((x) => x.t === nm), qv = (nm) => { const x = q(nm); return x ? kids(x)[0] : null; };
  const call = (f, a) => f + APPLY + paren(a.map((x) => pres(x)).join(mo(',')));
  if (op === 'ci' || op === 'csymbol') return call(op === 'ci' ? ciPres(head) : mi(text(head).trim()), args);
  if (op in REL) return row(args.map((x) => wrap(x, 2.5)).join(mo(REL[op])));
  if (op === 'and' || op === 'or') return row(args.map((x) => wrap(x, 1)).join(mo(op === 'and' ? '∧' : '∨')));
  if (op === 'plus') {
    if (args.length === 1) return pres(args[0]);
    let s = '';
    args.forEach((x, i) => {
      const last = i === args.length - 1, sumLike = (precOf(x) === 3.5 && x.t === 'apply' && /^(sum|int)$/.test(kids(x)[0].t));
      if (i > 0 && isNeg(x)) { const inner = x.t === 'cn' ? mn(text(x).trim().slice(1)) : wrap(kids(x)[1], 4); s += mo('−') + inner; return; }
      if (i > 0) s += mo('+');
      s += sumLike && !last ? paren(pres(x)) : wrap(x, i === 0 ? 3 : 3);
    });
    return row(s);
  }
  if (op === 'minus') {
    if (args.length === 1) return row(mo('−') + wrap(args[0], 4));
    return row(wrap(args[0], 3) + mo('−') + wrap(args[1], 4));
  }
  if (op === 'times') {
    if (args.length === 1) return pres(args[0]);
    let s = '';
    args.forEach((x, i) => {
      if (i > 0) { const prevNum = args[i - 1].t === 'cn' && !isNeg(args[i - 1]), curNum = x.t === 'cn'; s += prevNum && curNum ? mo('×') : TIMES; }
      s += i === 0 && x.t === 'cn' && isNeg(x) ? mo('−') + numPres(text(x).trim().slice(1)) : wrap(x, 4);   // a leading negative number is a sign, not a bracketed factor
    });
    return row(s);
  }
  if (op === 'divide') return '<mfrac>' + row(pres(args[0])) + row(pres(args[1])) + '</mfrac>';
  if (op === 'power') return '<msup>' + wrap(args[0], 7) + row(pres(args[1])) + '</msup>';
  if (op === 'root') { const d = qv('degree'); return d && !(d.t === 'cn' && text(d).trim() === '2') ? '<mroot>' + row(pres(args[0])) + row(pres(d)) + '</mroot>' : '<msqrt>' + row(pres(args[0])) + '</msqrt>'; }
  if (op === 'exp') return '<msup>' + mi('ⅇ') + row(pres(args[0])) + '</msup>';
  if (op === 'abs') return row(mo('|') + pres(args[0]) + mo('|'));
  if (FUNC.has(op)) {
    if (op === 'log' && qv('logbase')) return '<msub>' + mi('log') + row(pres(qv('logbase'))) + '</msub>' + APPLY + paren(pres(args[0]));
    return mi(op) + APPLY + paren(pres(args[0]));
  }
  if (op === 'min' || op === 'max') return call(mi(op), args);
  if (op === 'transpose') return '<msup>' + wrap(args[0], 7) + '<mi mathvariant="normal">T</mi></msup>';
  if (op === 'sum' || op === 'int') {
    const b = kids(q('bvar'))[0], lo = qv('lowlimit'), up = qv('uplimit'), v = ciPres(b), sign = op === 'sum' ? '∑' : '∫';
    let head;
    if (op === 'sum') {
      if (lo && up) head = '<munderover>' + mo(sign) + row(v + mo('=') + pres(lo)) + row(pres(up)) + '</munderover>';
      else head = '<munder>' + mo(sign) + row(v) + '</munder>';
    } else {
      head = lo && up ? '<msubsup>' + mo(sign) + row(pres(lo)) + row(pres(up)) + '</msubsup>' : lo ? '<msub>' + mo(sign) + row(pres(lo)) + '</msub>' : mo(sign);
    }
    const body = wrap(args[0], 3.5);
    return row(head + body + (op === 'int' ? mi('d') + v : ''));
  }
  if (op === 'diff' || op === 'partialdiff') {
    const bv = q('bvar'), b = kids(bv)[0], dk = kids(bv).find((x) => x.t === 'degree') || q('degree'), deg = dk ? kids(dk)[0] : null, d = op === 'diff' ? 'd' : '∂';
    const pw = (s) => (deg && !(deg.t === 'cn' && text(deg).trim() === '1') ? '<msup>' + s + row(pres(deg)) + '</msup>' : s);
    const f = args[0], simple = f.t === 'ci' || f.t === 'apply' && (kids(f)[0].t === 'ci' || kids(f)[0].t === 'csymbol');
    const denom = deg && !(deg.t === 'cn' && text(deg).trim() === '1') ? mi(d) + '<msup>' + ciPres(b) + row(pres(deg)) + '</msup>' : mi(d) + ciPres(b);
    if (simple) return '<mfrac>' + row(pw(mi(d)) + pres(f)) + row(denom) + '</mfrac>';
    return row('<mfrac>' + row(pw(mi(d))) + row(denom) + '</mfrac>' + paren(pres(f)));
  }
  throw new Error('no presentation for <' + op + '>');
}

export function contentToPresentation(content) {
  const errors = validateContent(content);
  if (errors.length) throw new Error('invalid content MathML: ' + errors.slice(0, 3).join('; '));
  const { math } = parse(content);
  return '<math xmlns="http://www.w3.org/1998/Math/MathML">' + row(pres(kids(math)[0])) + '</math>';
}
