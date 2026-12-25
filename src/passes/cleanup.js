import { isReg, isRemovable, termUses, replaceUses, sameValue } from '../ir.js';
import { predecessors, removeUnreachable, successors } from '../analysis.js';

// Dead code elimination. Mark everything an effect depends on, sweep the rest.
// Marking from the roots also catches dead cycles, such as a counter that only
// feeds itself through a phi.
export function deadCode(fn, note) {
  const defs = new Map(), live = new Set(), work = [];
  for (const b of fn.blocks.values()) {
    for (const p of b.phis) defs.set(p.dst, p);
    for (const i of b.instrs) if (i.dst) defs.set(i.dst, i);
  }
  const mark = v => { if (isReg(v) && defs.has(v)) keep(defs.get(v)); };
  const keep = i => { if (!live.has(i)) { live.add(i); work.push(i); } };
  for (const b of fn.blocks.values()) {
    for (const i of b.instrs) if (!isRemovable(i)) keep(i);
    termUses(b.term).forEach(mark);
  }
  while (work.length) {
    const i = work.pop();
    (i.op === 'phi' ? Object.values(i.in) : i.args).forEach(mark);
  }
  for (const b of fn.blocks.values()) {
    const alive = i => {
      if (live.has(i)) return true;
      note(`%${i.dst} is never used, so its ${i.op} is removed`, i.line);
      return false;
    };
    b.phis = b.phis.filter(alive);
    b.instrs = b.instrs.filter(alive);
  }
}

// Control-flow cleanup: drop unreachable blocks, thread empty ones, merge chains.
export function simplifyCfg(fn, note) {
  for (let changed = true; changed;) {
    changed = false;
    const dead = removeUnreachable(fn);
    if (dead.length) { note(`${dead.join(', ')} can never be reached`); changed = true; }
    const map = new Map();

    for (const b of fn.blocks.values()) {
      const t = b.term;
      if (t.op === 'br' && t.then === t.else) { b.term = { op: 'jmp', to: t.then, line: t.line }; changed = true; }
    }
    for (const b of [...fn.blocks.values()]) {
      if (!fn.blocks.has(b.id)) continue;
      const preds = predecessors(fn);

      // Skip over a block that only jumps on.
      if (!b.phis.length && !b.instrs.length && b.term.op === 'jmp' && b.term.to !== b.id) {
        const to = fn.blocks.get(b.term.to), ps = preds.get(b.id), toPreds = preds.get(to.id);
        const clash = to.phis.length && ps.some(p => toPreds.includes(p));
        const isPreheader = b.id === fn.entry;
        if (ps.length && !clash && !isPreheader) {
          for (const p of ps) {
            const pt = fn.blocks.get(p).term;
            for (const k of ['to', 'then', 'else']) if (pt[k] === b.id) pt[k] = to.id;
          }
          for (const phi of to.phis) { for (const p of ps) phi.in[p] = phi.in[b.id]; delete phi.in[b.id]; }
          fn.blocks.delete(b.id);
          note(`${b.id} only jumps to ${to.id}, so branches go there directly`, b.term.line);
          changed = true;
          break;
        }
      }
      // Join a block with its only successor when nothing else enters it.
      if (b.term.op === 'jmp') {
        const next = fn.blocks.get(b.term.to);
        if (next !== b && next.id !== fn.entry && preds.get(next.id).length === 1) {
          for (const p of next.phis) map.set(p.dst, p.in[b.id]);
          b.instrs.push(...next.instrs);
          b.term = next.term;
          for (const s of successors(b)) for (const p of fn.blocks.get(s).phis) if (next.id in p.in) { p.in[b.id] = p.in[next.id]; delete p.in[next.id]; }
          fn.blocks.delete(next.id);
          note(`${next.id} always follows ${b.id}, so they become one block`, next.term.line);
          changed = true;
          break;
        }
      }
    }
    replaceUses(fn, map);
  }
}

// Phis whose inputs are all the same value (ignoring themselves) are just copies.
export function trivialPhis(fn, note) {
  for (let changed = true; changed;) {
    changed = false;
    const map = new Map();
    for (const b of fn.blocks.values()) {
      const p = b.phis.find(p => {
        const inputs = Object.values(p.in).filter(v => v !== p.dst);
        return inputs.length && inputs.every(v => sameValue(v, inputs[0]));
      });
      if (!p) continue;
      map.set(p.dst, Object.values(p.in).find(v => v !== p.dst));
      b.phis = b.phis.filter(q => q !== p);
      note(`every path gives %${p.dst} the same value, so its phi is removed`, p.line);
      changed = true;
      break;
    }
    replaceUses(fn, map);
  }
}
