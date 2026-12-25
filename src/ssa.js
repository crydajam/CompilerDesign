// Into and out of static single assignment form.

import { isReg, mapTermUses } from './ir.js';
import { dominators, dominanceFrontiers, liveness, predecessors, successors, removeUnreachable } from './analysis.js';

// Cytron et al.: place phis on iterated dominance frontiers, then rename along
// the dominator tree. Pruned: a phi is placed only where the variable is live.
export function buildSSA(fn, notes = []) {
  removeUnreachable(fn);
  const dom = dominators(fn);
  const frontiers = dominanceFrontiers(dom);
  const { liveIn } = liveness(fn);

  const defBlocks = new Map(); // variable -> blocks that assign it
  const defCount = new Map();
  const define = (v, id) => {
    if (!defBlocks.has(v)) defBlocks.set(v, new Set());
    defBlocks.get(v).add(id);
    defCount.set(v, (defCount.get(v) ?? 0) + 1);
  };
  fn.params.forEach(p => define(p, fn.entry));
  for (const b of fn.blocks.values()) for (const i of b.instrs) if (i.dst) define(i.dst, b.id);

  const variables = [...defCount].filter(([, n]) => n > 1).map(([v]) => v);
  for (const v of variables) {
    const placed = new Set(), work = [...defBlocks.get(v)];
    while (work.length) {
      for (const f of frontiers.get(work.pop()) ?? []) {
        if (placed.has(f) || !liveIn.get(f).has(v)) continue;
        placed.add(f);
        const b = fn.blocks.get(f);
        b.phis.push({ op: 'phi', dst: v, variable: v, in: {}, line: b.instrs[0]?.line ?? b.term.line });
        work.push(f);
      }
    }
    notes.push({ text: placed.size ? `%${v}: phi in ${[...placed].join(', ')}` : `%${v}: renamed; no phi needed` });
  }

  const renamed = new Set(variables);
  const stacks = new Map(variables.map(v => [v, []]));
  const top = v => (isReg(v) && renamed.has(v) ? stacks.get(v).at(-1) ?? v : v);
  const fresh = v => { const n = fn.version(v, fn.types.get(v)); stacks.get(v).push(n); return n; };
  for (const p of fn.params) if (renamed.has(p)) stacks.get(p).push(p);

  const visit = id => {
    const b = fn.blocks.get(id);
    const pushed = [];
    for (const p of b.phis) if (renamed.has(p.dst)) { pushed.push(p.dst); p.dst = fresh(p.dst); }
    for (const i of b.instrs) {
      i.args = i.args.map(top);
      if (i.dst && renamed.has(i.dst)) { pushed.push(i.dst); i.dst = fresh(i.dst); }
    }
    mapTermUses(b.term, top);
    for (const s of successors(b)) for (const p of fn.blocks.get(s).phis) p.in[id] = top(p.variable);
    dom.children.get(id).forEach(visit);
    for (const v of pushed) stacks.get(v).pop();
  };
  visit(fn.entry);
  for (const b of fn.blocks.values()) for (const p of b.phis) delete p.variable;
  fn.ssa = true;
}

// Replaces phis by copies in the predecessors. Critical edges are split first, and
// all copies for one edge happen "at once", which avoids the lost-copy and swap bugs.
export function destroySSA(fn) {
  if (!fn.ssa) return;
  let preds = predecessors(fn);
  for (const b of [...fn.blocks.values()]) {
    if (!b.phis.length || preds.get(b.id).length < 2) continue;
    for (const p of preds.get(b.id)) if (successors(fn.blocks.get(p)).length > 1) splitEdge(fn, p, b.id);
  }
  preds = predecessors(fn);
  for (const b of fn.blocks.values()) {
    if (!b.phis.length) continue;
    const from = preds.get(b.id);
    for (const p of from) {
      const moves = b.phis.map(phi => ({ dst: phi.dst, src: phi.in[p], line: phi.line }));
      const copies = sequentialize(fn, moves);
      const pred = fn.blocks.get(p);
      if (successors(pred).length > 1) b.instrs.unshift(...copies); // b has one predecessor
      else pred.instrs.push(...copies);
    }
    b.phis = [];
  }
  fn.ssa = false;
}

function splitEdge(fn, from, to) {
  const mid = fn.block('edge');
  const pred = fn.blocks.get(from), succ = fn.blocks.get(to);
  mid.term = { op: 'jmp', to, line: pred.term.line };
  if (pred.term.then === to) pred.term.then = mid.id;
  if (pred.term.else === to) pred.term.else = mid.id;
  for (const p of succ.phis) { p.in[mid.id] = p.in[from]; delete p.in[from]; }
}

// Orders a parallel copy so no source is overwritten before it is read. Cycles
// (a swap) are broken with one temporary.
export function sequentialize(fn, moves) {
  const out = [];
  let pending = moves.filter(m => m.dst !== m.src);
  while (pending.length) {
    const ready = pending.find(m => !pending.some(o => o !== m && o.src === m.dst));
    if (ready) {
      out.push({ op: 'copy', dst: ready.dst, args: [ready.src], line: ready.line });
      pending = pending.filter(m => m !== ready);
    } else {
      const m = pending[0];
      const t = fn.temp(fn.types.get(m.dst));
      out.push({ op: 'copy', dst: t, args: [m.dst], line: m.line });
      for (const o of pending) if (o.src === m.dst) o.src = t;
    }
  }
  return out;
}

// Checks the invariants every pass must keep. Returns a list of problems.
export function verify(fn) {
  const bad = [];
  const preds = predecessors(fn);
  for (const b of fn.blocks.values()) {
    if (!b.term) { bad.push(`${b.id} has no terminator`); return bad; }
    for (const s of successors(b)) if (!fn.blocks.has(s)) bad.push(`${b.id} jumps to missing block ${s}`);
  }
  if (!fn.ssa || bad.length) return bad;
  const dom = dominators(fn);
  const where = new Map(fn.params.map(p => [p, [fn.entry, -1]]));
  for (const b of fn.blocks.values()) {
    const def = (r, n) => { if (where.has(r)) bad.push(`%${r} is defined twice`); where.set(r, [b.id, n]); if (!fn.types.has(r)) bad.push(`%${r} has no type`); };
    b.phis.forEach(p => def(p.dst, -1));
    b.instrs.forEach((i, n) => i.dst && def(i.dst, n));
  }
  const use = (v, id, n) => {
    if (!isReg(v)) return;
    const d = where.get(v);
    if (!d) bad.push(`%${v} is used in ${id} but never defined`);
    else if (d[0] === id ? d[1] >= n : !dom.dominates(d[0], id)) bad.push(`%${v} is used in ${id} before its definition in ${d[0]}`);
  };
  for (const id of dom.order) {
    const b = fn.blocks.get(id);
    for (const p of b.phis) {
      const want = [...preds.get(id)].sort().join(), got = Object.keys(p.in).sort().join();
      if (want !== got) bad.push(`phi %${p.dst} in ${id} has inputs [${got}], predecessors are [${want}]`);
      for (const k in p.in) use(p.in[k], k, Infinity);
    }
    b.instrs.forEach((i, n) => i.args.forEach(v => use(v, id, n)));
    mapTermUses({ ...b.term }, v => { use(v, id, Infinity); return v; });
  }
  return bad;
}
