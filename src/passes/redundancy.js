import { isConst, isReg, isPure, isInt, COMMUTATIVE, replaceUses, showInstr, showValue, definitions } from '../ir.js';
import { dominators, findLoops } from '../analysis.js';

const keyOf = v => (isReg(v) ? '%' + v : `${v.t}:${Object.is(v.c, -0) ? '-0' : v.c}`);

// Global value numbering: walk the dominator tree with a scoped table of
// expressions. A repeat of a dominating computation reuses its result. Bounds
// checks take part too: a check that already passed need not run again.
export function gvn(fn, note) {
  const dom = dominators(fn);
  const map = new Map();
  const resolve = v => { while (isReg(v) && map.has(v)) v = map.get(v); return v; };
  const visit = (id, outer) => {
    const table = new Map(outer);
    const b = fn.blocks.get(id);
    b.phis = b.phis.filter(p => {
      const key = 'phi ' + Object.keys(p.in).sort().map(k => k + keyOf(resolve(p.in[k]))).join();
      if (table.has(key) && table.get(key).block === id) {
        map.set(p.dst, table.get(key).dst);
        note(`%${p.dst} is the same phi as %${table.get(key).dst}`, p.line);
        return false;
      }
      table.set(key, { dst: p.dst, block: id });
      return true;
    });
    b.instrs = b.instrs.filter(i => {
      i.args = i.args.map(resolve);
      const isCheck = i.op === 'check';
      const canTrap = i.op === 'div' || i.op === 'rem'; // the dominating copy would have trapped first
      if (!(isPure(i) || isCheck || canTrap)) return true;
      let args = i.args.map(keyOf);
      if (COMMUTATIVE.has(i.op)) args = args.sort();
      const key = `${i.op}.${i.t ?? ''} ${args.join()}`;
      const seen = table.get(key);
      if (!seen) { table.set(key, { dst: i.dst }); return true; }
      if (isCheck) note(`${showInstr(i)}  already passed on every path here`, i.line);
      else { map.set(i.dst, seen.dst); note(`${showInstr(i)}  was already computed as %${seen.dst}`, i.line); }
      return false;
    });
    for (const c of dom.children.get(id)) visit(c, table);
  };
  visit(fn.entry, new Map());
  replaceUses(fn, map);
}

// Reuse values already loaded from, or just stored to, the same array slot.
// Facts flow only along single-predecessor chains, and arrays of different
// element types never overlap.
export function loadElimination(fn, note) {
  const dom = dominators(fn);
  const map = new Map();
  const resolve = v => { while (isReg(v) && map.has(v)) v = map.get(v); return v; };
  const outState = new Map();
  for (const id of dom.order) {
    const b = fn.blocks.get(id), preds = dom.preds.get(id);
    const known = new Map(preds.length === 1 ? outState.get(preds[0]) : []);
    b.instrs = b.instrs.filter(i => {
      i.args = i.args.map(resolve);
      const slot = () => `${keyOf(i.args[0])}[${keyOf(i.args[1])}]`;
      if (i.op === 'load') {
        const seen = known.get(slot());
        if (seen) {
          map.set(i.dst, seen.value);
          note(`${showInstr(i)}  is already known to be ${showValue(seen.value)}`, i.line);
          return false;
        }
        known.set(slot(), { value: i.dst, elem: i.elem });
      } else if (i.op === 'store') {
        const same = known.get(slot());
        if (same && keyOf(resolve(same.value)) === keyOf(i.args[2])) {
          note(`${showInstr(i)}  writes back the value already there`, i.line);
          return false;
        }
        for (const [k, v] of known) if (v.elem === i.elem) known.delete(k);
        known.set(slot(), { value: i.args[2], elem: i.elem });
      } else if (i.op === 'call') known.clear();
      return true;
    });
    outState.set(id, known);
  }
  replaceUses(fn, map);
}

// Bounds-check elimination. Branches that dominate a check give upper bounds
// (i < n + k); induction over phis shows an index never goes negative.
export function boundsChecks(fn, note) {
  const dom = dominators(fn);
  const defs = definitions(fn);
  const def = v => (isReg(v) ? defs.get(v)?.instr : undefined);

  // Facts "x < y + k" known to hold on entry to a block.
  const factsAt = new Map();
  const collect = id => {
    if (factsAt.has(id)) return factsAt.get(id);
    const facts = id === fn.entry ? [] : [...collect(dom.idom.get(id))];
    const preds = dom.preds.get(id);
    if (preds.length === 1) {
      const t = fn.blocks.get(preds[0]).term;
      const c = t.op === 'br' && t.then !== t.else ? def(t.cond) : undefined;
      if (c && c.t === 'int' && c.args.length === 2) {
        const [x, y] = c.args, yes = t.then === id;
        const op = yes ? c.op : { lt: 'ge', ge: 'lt', le: 'gt', gt: 'le' }[c.op];
        if (op === 'lt') facts.push([x, y, 0]);
        if (op === 'le') facts.push([x, y, 1]);
        if (op === 'gt') facts.push([y, x, 0]);
        if (op === 'ge') facts.push([y, x, 1]);
      }
    }
    factsAt.set(id, facts);
    return facts;
  };
  const below = (x, n, facts) => facts.some(([a, b, k]) => a === x &&
    ((k <= 0 && keyOf(b) === keyOf(n)) || (isInt(b) && isInt(n) && b.c + k <= n.c)));
  const nonNegative = (v, at, assumed = new Set()) => {
    if (isConst(v)) return v.c >= 0;
    if (assumed.has(v)) return true;
    // -1 < v or 0 < v from a branch
    if (collect(at).some(([a, b, k]) => b === v && isInt(a) && a.c - k + 1 >= 0)) return true;
    const d = defs.get(v);
    if (!d) return false;
    const i = d.instr, rec = (x, where = d.block) => nonNegative(x, where, new Set(assumed).add(v));
    switch (i.op) {
      case 'phi': return Object.entries(i.in).every(([p, x]) => rec(x, p));
      case 'len': return true;
      case 'and': return rec(i.args[0]) || rec(i.args[1]);
      case 'rem': case 'shr': return rec(i.args[0]);
      case 'div': return rec(i.args[0]) && isConst(i.args[1]) && i.args[1].c > 0;
      case 'add': // x + c stays non-negative when x < something: it cannot overflow for c = 1
        return isInt(i.args[1], 1) && rec(i.args[0]) && collect(d.block).some(([a, , k]) => a === i.args[0] && k <= 0);
      default: return false;
    }
  };
  for (const b of fn.blocks.values()) {
    b.instrs = b.instrs.filter(i => {
      if (i.op !== 'check') return true;
      const [x, n] = i.args;
      if (!isReg(x) || !below(x, n, collect(b.id)) || !nonNegative(x, b.id)) return true;
      note(`${showInstr(i)}  can never fail: ${showValue(x)} starts at 0 or more and a branch keeps it below ${showValue(n)}`, i.line);
      return false;
    });
  }
}

// Loop-invariant code motion: pure work whose inputs do not change inside the
// loop moves to a preheader, so it runs once.
export function licm(fn, note) {
  const loops = findLoops(fn);
  for (const loop of loops) {
    const inside = new Set();
    for (const id of loop.body) {
      const b = fn.blocks.get(id);
      b.phis.forEach(p => inside.add(p.dst));
      b.instrs.forEach(i => i.dst && inside.add(i.dst));
    }
    const hoisted = [];
    const order = dominators(fn).order.filter(id => loop.body.has(id));
    for (let changed = true; changed;) {
      changed = false;
      for (const id of order) {
        const b = fn.blocks.get(id);
        b.instrs = b.instrs.filter(i => {
          if (!i.dst || !isPure(i) || i.args.some(v => inside.has(v))) return true;
          hoisted.push(i);
          inside.delete(i.dst);
          note(`${showInstr(i)}  does not change inside loop ${loop.header}, so it moves out`, i.line);
          return (changed = true, false);
        });
      }
    }
    if (!hoisted.length) continue;
    const pre = preheader(fn, loop);
    pre.instrs.push(...hoisted);
    // A new preheader sits inside any enclosing loop, whose turn is still to come.
    for (const outer of loops) if (outer !== loop && outer.body.has(loop.header)) outer.body.add(pre.id);
  }
}

function preheader(fn, loop) {
  const { preds } = dominators(fn);
  const outside = preds.get(loop.header).filter(p => !loop.body.has(p));
  const only = outside.length === 1 && fn.blocks.get(outside[0]);
  if (only && only.term.op === 'jmp') return only;
  const pre = fn.block('preheader');
  const head = fn.blocks.get(loop.header);
  pre.term = { op: 'jmp', to: head.id, line: head.term.line };
  for (const p of outside) {
    const t = fn.blocks.get(p).term;
    for (const k of ['to', 'then', 'else']) if (t[k] === head.id) t[k] = pre.id;
  }
  for (const phi of head.phis) {
    if (outside.length === 1) phi.in[pre.id] = phi.in[outside[0]];
    else {
      const merged = { op: 'phi', dst: fn.version(phi.dst, fn.types.get(phi.dst)), in: {}, line: phi.line };
      for (const p of outside) merged.in[p] = phi.in[p];
      pre.phis.push(merged);
      phi.in[pre.id] = merged.dst;
    }
    for (const p of outside) delete phi.in[p];
  }
  // Keep the layout readable: preheader goes just before its header.
  const blocks = [...fn.blocks];
  fn.blocks.clear();
  for (const [id, b] of blocks) {
    if (id === pre.id) continue;
    if (id === head.id) fn.blocks.set(pre.id, pre);
    fn.blocks.set(id, b);
  }
  return pre;
}
