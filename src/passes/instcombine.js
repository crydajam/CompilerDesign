import { isConst, isReg, isInt, kint, kbool, konst, sameValue, replaceUses, definitions, showInstr, evaluate, isPure,
  COMMUTATIVE, COMPARISONS, SWAPPED, NEGATED } from '../ir.js';
import { reversePostorder } from '../analysis.js';

const log2 = n => (n > 0 && (n & (n - 1)) === 0 ? 31 - Math.clz32(n) : -1);

// Local rewrites: algebraic identities and cheaper equivalents. Float rules are
// limited to those that hold for NaN, infinities and negative zero.
export function instCombine(fn, note) {
  const defs = definitions(fn);
  const def = v => (isReg(v) ? defs.get(v)?.instr : undefined);
  const uses = new Map();
  for (const b of fn.blocks.values()) {
    for (const i of b.instrs) i.args.forEach(v => isReg(v) && uses.set(v, [...(uses.get(v) ?? []), i]));
    for (const p of b.phis) Object.values(p.in).forEach(v => isReg(v) && uses.set(v, [...(uses.get(v) ?? []), p]));
    if (isReg(b.term.cond)) uses.set(b.term.cond, [...(uses.get(b.term.cond) ?? []), b.term]);
    if (isReg(b.term.value)) uses.set(b.term.value, [...(uses.get(b.term.value) ?? []), b.term]);
  }
  const map = new Map();
  const resolve = v => { while (isReg(v) && map.has(v)) v = map.get(v); return v; };

  for (const id of reversePostorder(fn)) {
    const b = fn.blocks.get(id);
    const out = [];
    for (const i of b.instrs) {
      i.args = i.args.map(resolve);
      const before = showInstr(i);
      let result;
      // Rewrites can expose further rewrites of the same instruction.
      for (let n = 0; n < 8; n++) {
        const pre = [];
        result = rewrite(i, (op, args, type = 'int') => {
          const t = { op, t: 'int', args, dst: fn.temp(type), line: i.line };
          pre.push(t);
          defs.set(t.dst, { block: id, instr: t });
          return t.dst;
        });
        out.push(...pre);
        if (result !== true) break;
      }
      if (result === undefined || result === true) {
        out.push(i);
        const after = showInstr(i);
        if (after !== before) note(`${before}  →  ${after}`, i.line);
      } else if (result === null) {
        note(`${before}  is always true, so it is removed`, i.line);
      } else {
        map.set(i.dst, result);
        note(`${before}  →  ${isReg(result) ? '%' + result : showInstr({ op: 'copy', args: [result] })}`, i.line);
      }
    }
    b.instrs = out;
    const t = b.term;
    if (t.op === 'br') {
      t.cond = resolve(t.cond);
      const d = def(t.cond);
      if (d?.op === 'not') { t.cond = d.args[0]; [t.then, t.else] = [t.else, t.then]; note(`branch on a negated condition: targets swapped`, t.line); }
    }
  }
  replaceUses(fn, map);

  // Returns a value to replace the result, null to delete, true if `i` was
  // changed in place and should be looked at again, or undefined for no change.
  function rewrite(i, emit) {
    const set = (op, args, extra = {}) => { i.op = op; i.args = args; Object.assign(i, extra); return true; };
    if (i.op === 'check') return isInt(i.args[0]) && isInt(i.args[1]) && i.args[0].c >= 0 && i.args[0].c < i.args[1].c ? null : undefined;
    if (!i.dst) return;
    if (i.op === 'copy') return i.args[0];
    let [x, y] = i.args;
    if (i.op === 'len') { const d = def(x); return d?.op === 'newarr' ? d.args[0] : undefined; }
    if (isPure(i) && i.args.every(isConst)) {
      const r = evaluate(i.op, i.t, x.c, y?.c);
      if (r !== undefined) return konst(r, fn.types.get(i.dst));
    }
    const dx = def(x);

    if (i.t === 'float') {
      if (i.op === 'mul' && isConst(x) && !isConst(y)) return set('mul', [y, x]);
      if ((i.op === 'mul' || i.op === 'div') && isConst(y) && y.c === 1) return x;
      if (i.op === 'sub' && isConst(y) && Object.is(y.c, 0)) return x;
      if (i.op === 'neg' && dx?.op === 'neg') return dx.args[0];
      // Dividing by a power of two is exactly multiplying by its reciprocal.
      if (i.op === 'div' && isConst(y) && y.c !== 0 && Number.isInteger(Math.log2(Math.abs(y.c))) && Math.abs(Math.log2(Math.abs(y.c))) < 1000 &&
        2 ** Math.log2(Math.abs(y.c)) === Math.abs(y.c)) return set('mul', [x, konst(1 / y.c, 'float')]);
      return;
    }
    // Constants go on the right, so each rule below is written once.
    if (isConst(x) && y !== undefined && !isConst(y)) {
      if (COMMUTATIVE.has(i.op)) return set(i.op, [y, x]);
      if (COMPARISONS.has(i.op)) return set(SWAPPED[i.op], [y, x]);
    }
    const c = isInt(y) ? y.c : undefined;
    // (x op c1) op c2  ->  x op (c1 op c2)
    if (c !== undefined && ['add', 'mul', 'and', 'or', 'xor'].includes(i.op) && dx?.op === i.op && isInt(dx.args[1])) {
      return set(i.op, [dx.args[0], kint(evaluate(i.op, 'int', dx.args[1].c, c))]);
    }
    switch (i.op) {
      case 'add':
        if (c === 0) return x;
        if (dx?.op === 'sub' && dx.t === 'int' && sameValue(dx.args[1], y)) return dx.args[0]; // (a - b) + b
        break;
      case 'sub':
        if (c === 0) return x;
        if (sameValue(x, y)) return kint(0);
        if (c !== undefined) return set('add', [x, kint(-c)]);
        if (isInt(x, 0)) return set('neg', [y]);
        if (dx?.op === 'add' && dx.t === 'int') { // (a + b) - b
          if (sameValue(dx.args[1], y)) return dx.args[0];
          if (sameValue(dx.args[0], y)) return dx.args[1];
        }
        break;
      case 'mul': {
        if (c === 0) return kint(0);
        if (c === 1) return x;
        if (c === -1) return set('neg', [x]);
        const k = log2(c);
        if (k > 0) return set('shl', [x, kint(k)]);
        break;
      }
      case 'div': {
        if (c === 1) return x;
        const k = log2(c);
        if (k > 0) { // round toward zero: add 2^k - 1 to negative values first
          const sign = emit('shr', [x, kint(31)]);
          const bias = emit('and', [sign, kint(c - 1)]);
          const sum = emit('add', [x, bias]);
          return set('shr', [sum, kint(k)]);
        }
        break;
      }
      case 'rem': {
        if (c === 1 || c === -1) return kint(0);
        const k = log2(c);
        if (k <= 0) break;
        const all = uses.get(i.dst) ?? [];
        // x % 2^k compared with 0 only needs the low bits.
        if (all.length && all.every(u => (u.op === 'eq' || u.op === 'ne') && u.args.some(a => isInt(a, 0)))) return set('and', [x, kint(c - 1)]);
        const sign = emit('shr', [x, kint(31)]);
        const bias = emit('and', [sign, kint(c - 1)]);
        const sum = emit('add', [x, bias]);
        const low = emit('and', [sum, kint(c - 1)]);
        return set('sub', [low, bias]);
      }
      case 'and': if (c === 0) return kint(0); if (c === -1 || sameValue(x, y)) return x; break;
      case 'or': if (c === 0 || sameValue(x, y)) return x; if (c === -1) return kint(-1); break;
      case 'xor': if (c === 0) return x; if (sameValue(x, y)) return kint(0); break;
      case 'shl': case 'shr': if (c !== undefined && (c & 31) === 0) return x; break;
      case 'neg':
        if (dx?.op === 'neg' && dx.t === 'int') return dx.args[0];
        if (dx?.op === 'sub' && dx.t === 'int') return set('sub', [dx.args[1], dx.args[0]]);
        break;
      case 'not':
        if (dx?.op === 'not') return dx.args[0];
        if (dx && COMPARISONS.has(dx.op) && (dx.t !== 'float' || dx.op === 'eq' || dx.op === 'ne')) return set(NEGATED[dx.op], [...dx.args], { t: dx.t });
        break;
      case 'eq': case 'ne': {
        if (sameValue(x, y)) return kbool(i.op === 'eq');
        if (fn.typeOf(x) === 'bool' && y.t === 'bool') { // b == true, b != false, ...; one bool side is not enough: int(b) is just b here
          if ((c === 1) === (i.op === 'eq')) return x;
          return set('not', [x], { t: 'int' });
        }
        if (c !== undefined && dx?.op === 'add' && dx.t === 'int' && isInt(dx.args[1])) return set(i.op, [dx.args[0], kint(c - dx.args[1].c)]);
        break;
      }
      case 'le': case 'ge': if (sameValue(x, y)) return kbool(true); break;
      case 'lt': case 'gt': if (sameValue(x, y)) return kbool(false); break;
    }
  }
}
