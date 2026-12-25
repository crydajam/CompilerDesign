// Stage 7a. WebAssembly, encoded byte by byte.
//
// WebAssembly has no goto, so the control-flow graph is turned back into nested
// blocks and loops by walking the dominator tree (Ramsey, "Beyond Relooper", 2022).

import { isReg, isConst, termUses, formatFloat, NEGATED } from './ir.js';
import { dominators, liveness } from './analysis.js';
import { allocate, fuseBranches, isFloat } from './regalloc.js';
import { destroySSA } from './ssa.js';
import { Trap, HEAP_LIMIT, elemSize, format } from './interp.js';

const I32 = 0x7f, F64 = 0x7c, VOID = 0x40;
const valtype = t => (isFloat(t) ? F64 : I32);
const OPCODES = {
  unreachable: 0x00, block: 0x02, loop: 0x03, if: 0x04, else: 0x05, end: 0x0b, br: 0x0c, br_if: 0x0d, return: 0x0f, call: 0x10, drop: 0x1a,
  'local.get': 0x20, 'local.set': 0x21, 'local.tee': 0x22, 'global.get': 0x23, 'global.set': 0x24,
  'i32.load': 0x28, 'f64.load': 0x2b, 'i32.store': 0x36, 'f64.store': 0x39, 'memory.size': 0x3f, 'memory.grow': 0x40, 'i32.const': 0x41, 'f64.const': 0x44,
  'i32.eqz': 0x45, 'i32.eq': 0x46, 'i32.ne': 0x47, 'i32.lt_s': 0x48, 'i32.gt_s': 0x4a, 'i32.gt_u': 0x4b, 'i32.le_s': 0x4c, 'i32.ge_s': 0x4e, 'i32.ge_u': 0x4f,
  'f64.eq': 0x61, 'f64.ne': 0x62, 'f64.lt': 0x63, 'f64.gt': 0x64, 'f64.le': 0x65, 'f64.ge': 0x66,
  'i32.add': 0x6a, 'i32.sub': 0x6b, 'i32.mul': 0x6c, 'i32.div_s': 0x6d, 'i32.rem_s': 0x6f, 'i32.and': 0x71, 'i32.or': 0x72, 'i32.xor': 0x73, 'i32.shl': 0x74, 'i32.shr_s': 0x75, 'i32.shr_u': 0x76,
  'f64.abs': 0x99, 'f64.neg': 0x9a, 'f64.sqrt': 0x9f, 'f64.add': 0xa0, 'f64.sub': 0xa1, 'f64.mul': 0xa2, 'f64.div': 0xa3, 'f64.convert_i32_s': 0xb7,
  'i32.trunc_sat_f64_s': [0xfc, 0x02],
};
const IMPORTS = [
  ['print_int', [I32]], ['print_float', [F64]], ['print_bool', [I32]], ['print_char', [I32]], ['print_str', [I32]], ['trap', [I32, I32]], ['tick', []],
];
const HELPERS = ['__new', '__div'];
const SIMPLE = { add: 'add', sub: 'sub', mul: 'mul', and: 'and', or: 'or', xor: 'xor', shl: 'shl', shr: 'shr_s', eq: 'eq', ne: 'ne', lt: 'lt_s', le: 'le_s', gt: 'gt_s', ge: 'ge_s' };

// `guard` adds a counter to loops and calls so a runaway program can be stopped.
export function emitWasm(module, { guard = false } = {}) {
  const strings = [];
  const types = []; // unique signatures
  const typeIndex = (params, results) => {
    const key = `${params}|${results}`;
    let n = types.findIndex(t => t.key === key);
    if (n < 0) n = types.push({ key, params, results }) - 1;
    return n;
  };
  const functionIndex = new Map(IMPORTS.map(([n], i) => [n, i]));
  HELPERS.forEach((n, i) => functionIndex.set(n, IMPORTS.length + i));
  [...module.keys()].forEach((n, i) => functionIndex.set('$' + n, IMPORTS.length + HELPERS.length + i));

  const functions = [newHelper(), divHelper(), ...[...module.values()].map(f => emitFunction(f.clone()))];
  const imports = IMPORTS.map(([name, params]) => ({ name, type: typeIndex(params, []) }));
  for (const f of functions) f.type = typeIndex(f.params, f.results);
  const bytes = encodeModule();
  return { bytes, strings, functions, text: printWat() };

  function emitFunction(fn) {
    destroySSA(fn);
    fuseBranches(fn);
    // Colouring with no register limit packs values into few locals.
    const classes = [allocate(fn, false, null), allocate(fn, true, null)];
    const locals = [], localOf = new Map();
    const slot = v => {
      const f = isFloat(fn.types.get(v)) ? 1 : 0;
      const color = classes[f].colorOf(v);
      const key = `${f}:${color ?? 'dead'}`;
      if (!localOf.has(key)) localOf.set(key, locals.push({ type: f ? F64 : I32, name: null }) - 1);
      const l = locals[localOf.get(key)];
      if (!l.name && !/^\d/.test(v)) l.name = v.replace(/[.$]\d+$/, '');
      return localOf.get(key);
    };
    // Parameters arrive in locals 0..n-1 and are copied to their coloured slot if needed.
    const live = liveness(fn);
    fn.params.forEach((p, i) => { locals.push({ type: valtype(fn.types.get(p)), name: p }); });
    fn.params.forEach((p, i) => {
      const f = isFloat(fn.types.get(p)) ? 1 : 0, color = classes[f].colorOf(p);
      if (color === undefined || !live.liveIn.get(fn.entry).has(p)) return;
      localOf.set(`${f}:${color}`, i);
    });
    const code = [];
    const push = (op, ...imm) => code.push({ op, imm });
    const dom = dominators(fn);
    const position = dom.index;
    const isMerge = id => dom.preds.get(id).filter(p => position.get(p) < position.get(id)).length > 1;
    const isHeader = id => dom.preds.get(id).some(p => position.get(p) >= position.get(id));
    const context = []; // innermost last: the block a `br` to this level reaches
    tree(fn.entry);
    if (fn.ret !== 'void') push('unreachable');
    const names = new Set();
    locals.forEach((l, i) => { const base = l.name ?? `v${i}`; let n = base, k = 2; while (names.has(n)) n = `${base}_${k++}`; names.add(n); l.name = n; });
    return { name: '$' + fn.name, params: fn.params.map(p => valtype(fn.types.get(p))), results: fn.ret === 'void' ? [] : [valtype(fn.ret)], locals, code };

    function tree(id) {
      const merges = dom.children.get(id).filter(isMerge).sort((a, b) => position.get(b) - position.get(a));
      if (!isHeader(id)) return within(id, merges);
      push('loop', VOID);
      context.push(id);
      if (guard) tick();
      within(id, merges);
      context.pop();
      push('end');
    }
    function within(id, merges) {
      if (!merges.length) { body(fn.blocks.get(id)); return; }
      const [first, ...rest] = merges;
      push('block', VOID);
      context.push(first);
      within(id, rest);
      context.pop();
      const last = code.at(-1);
      if (last.op === 'br' && last.imm[0] === 0) code.pop(); // falls out of the block anyway
      push('end');
      tree(first);
    }
    function branch(from, to) {
      if (position.get(to) <= position.get(from) || isMerge(to)) push('br', context.length - 1 - context.lastIndexOf(to));
      else tree(to);
    }
    function tick() {
      push('global.get', 1); push('i32.const', 1); push('i32.sub'); push('global.set', 1);
      push('global.get', 1); push('i32.eqz'); push('if', VOID); push('call', 'tick'); push('end');
    }

    // Within a block, a value used exactly once is left on the operand stack
    // rather than stored in a local. `held` maps a local to its waiting code.
    function body(b) {
      const slotted = b.instrs.map(i => ({ ...i, slots: i.args.map(v => (isReg(v) ? slot(v) : null)), out: i.dst ? slot(i.dst) : undefined }))
        .filter(i => !(i.op === 'copy' && i.out === i.slots[0]));
      const endSlots = termUses(b.term).map(v => (isReg(v) ? slot(v) : null));
      const liveOut = new Set([...live.liveOut.get(b.id)].map(slot));
      // Which definitions have exactly one use, in this block?
      const single = slotted.map((i, n) => {
        if (i.out === undefined) return false;
        let count = 0;
        for (let k = n + 1; k < slotted.length; k++) {
          count += slotted[k].slots.filter(s => s === i.out).length;
          if (slotted[k].out === i.out) return count === 1;
        }
        count += endSlots.filter(s => s === i.out).length;
        return count === 1 && !liveOut.has(i.out);
      });
      const held = new Map(); // local -> { code, reads, loads }
      const flush = test => {
        for (const [s, h] of [...held]) if (test(h, s)) { held.delete(s); code.push(...h.code, { op: 'local.set', imm: [s] }); }
      };
      // Code that pushes operand `n`; collects what the expression depends on.
      const operand = (v, s, deps) => {
        if (isConst(v)) return [{ op: v.t === 'float' ? 'f64.const' : 'i32.const', imm: [v.c] }];
        const h = held.get(s);
        if (h) { held.delete(s); h.reads.forEach(r => deps.reads.add(r)); deps.loads ||= h.loads; return h.code; }
        deps.reads.add(s);
        return [{ op: 'local.get', imm: [s] }];
      };
      slotted.forEach((i, n) => {
        const effect = ['store', 'call', 'print', 'check', 'newarr'].includes(i.op) || ((i.op === 'div' || i.op === 'rem') && i.t !== 'float' && !(isConst(i.args[1]) && i.args[1].c !== 0));
        const deps = { reads: new Set(), loads: i.op === 'load' };
        const args = i.args.map((v, k) => operand(v, i.slots[k], deps));
        if (i.op === 'store' || i.op === 'call') flush(h => h.loads);
        const expr = select(i, args);
        if (i.out === undefined) { code.push(...expr); return; }
        // Anything waiting that reads the old value of this local must run first.
        flush(h => h.reads.has(i.out));
        if (single[n] && !effect) { held.set(i.out, { code: expr, reads: deps.reads, loads: deps.loads }); return; }
        code.push(...expr, { op: 'local.set', imm: [i.out] });
      });
      // The terminator consumes what it needs; nothing else can be waiting.
      const deps = { reads: new Set(), loads: false };
      const args = termUses(b.term).map((v, k) => operand(v, endSlots[k], deps));
      terminator(b, args);
    }

    function terminator(b, args) {
      const t = b.term;
      if (t.op === 'jmp') return branch(b.id, t.to);
      if (t.op === 'ret') { args.forEach(a => code.push(...a)); push('return'); return; }
      if (t.op === 'unreachable') return push('unreachable');
      args.forEach(a => code.push(...a));
      let { then, else: other } = t;
      let test = t.op === 'brcmp' ? (t.t === 'float' ? `f64.${t.cmp}` : 'i32.' + SIMPLE[t.cmp]) : null;
      if (test) push(test);
      const isJump = to => position.get(to) <= position.get(b.id) || isMerge(to);
      if (isJump(then) && !isJump(other)) {
        push('br_if', context.length - 1 - context.lastIndexOf(then));
        return branch(b.id, other);
      }
      if (isJump(other) && !isJump(then)) {
        if (test && t.t !== 'float') code.at(-1).op = 'i32.' + SIMPLE[NEGATED[t.cmp]];
        else push('i32.eqz');
        push('br_if', context.length - 1 - context.lastIndexOf(other));
        return branch(b.id, then);
      }
      push('if', VOID);
      context.push(null);
      branch(b.id, then);
      push('else');
      branch(b.id, other);
      context.pop();
      push('end');
    }

    function select(i, a) {
      const all = a.flat(), $ = (op, ...imm) => ({ op, imm });
      const f = i.t === 'float';
      switch (i.op) {
        case 'copy': return all;
        case 'call': return [...all, $('call', '$' + i.callee)];
        case 'newarr': return [...all, $('i32.const', elemSize(i.elem)), $('i32.const', i.line), $('call', '__new')];
        case 'len': return [...all, $('i32.load', 2, 0)];
        case 'check': return [...all, $('i32.ge_u'), ...trapIf(2, i.line)];
        case 'load': case 'store': {
          const wide = i.elem === 'float';
          const op = `${wide ? 'f64' : 'i32'}.${i.op}`;
          const value = i.op === 'store' ? a[2] : [];
          const index = i.args[1];
          if (isConst(index)) return [...a[0], ...value, $(op, wide ? 3 : 2, 8 + index.c * (wide ? 8 : 4))];
          return [...a[0], ...a[1], $('i32.const', wide ? 3 : 2), $('i32.shl'), $('i32.add'), ...value, $(op, wide ? 3 : 2, 8)];
        }
        case 'print':
          if (i.kind === 'str') return [$('i32.const', stringId(i.str)), $('call', 'print_str')];
          return [...all, $('call', 'print_' + i.kind)];
        case 'itof': return [...all, $('f64.convert_i32_s')];
        case 'ftoi': return [...all, $('i32.trunc_sat_f64_s')];
        case 'sqrt': return [...all, $('f64.sqrt')];
        case 'fabs': return [...all, $('f64.abs')];
        case 'neg': return f ? [...all, $('f64.neg')] : [$('i32.const', 0), ...all, $('i32.sub')];
        case 'not': return [...all, $('i32.eqz')];
        case 'div': case 'rem': {
          if (f) return [...all, $('f64.div')];
          const d = i.args[1];
          if (i.op === 'div' && !(isConst(d) && d.c !== 0 && d.c !== -1)) return [...all, $('i32.const', i.line), $('call', '__div')];
          if (i.op === 'rem' && !(isConst(d) && d.c !== 0)) {
            // a % b traps on zero by way of the checked division helper's test
            return [...a[1], $('i32.eqz'), ...trapIf(1, i.line), ...all, $('i32.rem_s')];
          }
          return [...all, $(i.op === 'div' ? 'i32.div_s' : 'i32.rem_s')];
        }
      }
      if (f) return [...all, $('f64.' + i.op)];
      return [...all, $('i32.' + SIMPLE[i.op])];
    }
  }
  function trapIf(code, line) {
    return [{ op: 'if', imm: [VOID] }, { op: 'i32.const', imm: [code] }, { op: 'i32.const', imm: [line] }, { op: 'call', imm: ['trap'] }, { op: 'unreachable', imm: [] }, { op: 'end', imm: [] }];
  }
  function stringId(s) { let n = strings.indexOf(s); if (n < 0) n = strings.push(s) - 1; return n; }

  // (length, element size, line) -> address. Bump allocation; memory starts zeroed.
  function newHelper() {
    const c = [], $ = (op, ...imm) => c.push({ op, imm });
    const get = n => $('local.get', n);
    const fail = code => { $('if', VOID); $('i32.const', code); get(2); $('call', 'trap'); $('unreachable'); $('end'); };
    get(0); $('i32.const', 0); $('i32.lt_s'); fail(3);
    get(0); $('i32.const', HEAP_LIMIT / 4); $('i32.gt_s'); fail(4);
    $('global.get', 0); $('local.set', 3);                        // address
    get(0); get(1); $('i32.mul'); $('i32.const', 15); $('i32.add'); $('i32.const', -8); $('i32.and');
    get(3); $('i32.add'); $('local.set', 4);                      // new top
    get(4); $('i32.const', HEAP_LIMIT + 16); $('i32.gt_u'); fail(4);
    get(4); $('i32.const', 65535); $('i32.add'); $('i32.const', 16); $('i32.shr_u'); $('memory.size', 0); $('i32.sub'); $('local.set', 5);
    get(5); $('i32.const', 0); $('i32.gt_s'); $('if', VOID); get(5); $('memory.grow', 0); $('i32.const', -1); $('i32.eq'); fail(4); $('end');
    get(4); $('global.set', 0);
    get(3); get(0); $('i32.store', 2, 0);
    get(3);
    return { name: '__new', params: [I32, I32, I32], results: [I32], locals: ['length', 'size', 'line', 'address', 'top', 'pages'].map(name => ({ type: I32, name })), code: c };
  }
  // WebAssembly traps on -2147483648 / -1; Strata wraps, so -1 is a special case.
  function divHelper() {
    const c = [], $ = (op, ...imm) => c.push({ op, imm });
    $('local.get', 1); $('i32.eqz'); $('if', VOID); $('i32.const', 1); $('local.get', 2); $('call', 'trap'); $('unreachable'); $('end');
    $('local.get', 1); $('i32.const', -1); $('i32.eq'); $('if', I32); $('i32.const', 0); $('local.get', 0); $('i32.sub');
    $('else'); $('local.get', 0); $('local.get', 1); $('i32.div_s'); $('end');
    return { name: '__div', params: [I32, I32, I32], results: [I32], locals: ['a', 'b', 'line'].map(name => ({ type: I32, name })), code: c };
  }

  // ---- Binary encoding ----
  function encodeModule() {
    const out = [0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0];
    const section = (id, items) => { const b = vec(items); out.push(id, ...uleb(b.length)); for (const x of b) out.push(x); };
    section(1, types.map(t => [0x60, ...vec(t.params.map(x => [x])), ...vec(t.results.map(x => [x]))]));
    section(2, imports.map(i => [...str('env'), ...str(i.name), 0x00, ...uleb(i.type)]));
    section(3, functions.map(f => uleb(f.type)));
    section(5, [[0x01, 1, ...uleb(HEAP_LIMIT / 65536 + 1)]]);
    section(6, [[I32, 1, 0x41, ...sleb(16), 0x0b], [I32, 1, 0x41, ...sleb(1000), 0x0b]]);
    section(7, [[...str('main'), 0x00, ...uleb(functionIndex.get('$main'))], [...str('fuel'), 0x03, 1], [...str('memory'), 0x02, 0]]);
    section(10, functions.map(f => {
      const locals = f.locals.slice(f.params.length).map(l => [1, l.type]);
      const body = [...vec(locals)];
      for (const i of f.code) encodeInstr(i, body);
      body.push(0x0b);
      return [...uleb(body.length), ...body];
    }));
    return new Uint8Array(out);
  }
  function encodeInstr({ op, imm }, out) {
    const code = OPCODES[op];
    if (code === undefined) throw new Error(`no opcode for ${op}`);
    if (Array.isArray(code)) out.push(...code); else out.push(code);
    switch (op) {
      case 'i32.const': out.push(...sleb(imm[0])); break;
      case 'f64.const': out.push(...new Uint8Array(new Float64Array([imm[0]]).buffer)); break;
      case 'call': out.push(...uleb(functionIndex.get(imm[0]))); break;
      case 'block': case 'loop': case 'if': out.push(imm[0]); break;
      default: for (const n of imm) out.push(...uleb(n));
    }
  }

  // ---- Text format ----
  function printWat() {
    const ty = t => (t === F64 ? 'f64' : 'i32');
    const out = ['(module'];
    imports.forEach(i => out.push(`  (import "env" "${i.name}" (func $${i.name}${types[i.type].params.map(p => ` (param ${ty(p)})`).join('')}))`));
    out.push(`  (memory (export "memory") 1 ${HEAP_LIMIT / 65536 + 1})`, '  (global $heap (mut i32) (i32.const 16))', '  (global $fuel (export "fuel") (mut i32) (i32.const 1000))');
    for (const f of functions) {
      const name = f.name.replace(/^\$/, '');
      const params = f.params.map((p, n) => ` (param $${f.locals[n].name} ${ty(p)})`).join('');
      out.push(`  (func $${name}${name === 'main' ? ' (export "main")' : ''}${params}${f.results.map(r => ` (result ${ty(r)})`).join('')}`);
      const rest = f.locals.slice(f.params.length);
      if (rest.length) out.push('    ' + rest.map(l => `(local $${l.name} ${ty(l.type)})`).join(' '));
      let depth = 2;
      for (const { op, imm } of f.code) {
        if (op === 'end' || op === 'else') depth--;
        let text = op;
        if (op.startsWith('local.')) text += ` $${f.locals[imm[0]].name}`;
        else if (op.startsWith('global.')) text += imm[0] ? ' $fuel' : ' $heap';
        else if (op === 'call') text += ` $${imm[0].replace(/^\$/, '')}`;
        else if (op === 'if' && imm[0] === I32) text += ' (result i32)';
        else if (/load|store/.test(op)) text += imm[1] ? ` offset=${imm[1]}` : '';
        else if (op === 'f64.const') text += ' ' + formatFloat(imm[0]);
        else if (op === 'i32.const' || op === 'br' || op === 'br_if') text += ' ' + imm[0];
        out.push('  '.repeat(depth) + text);
        if (op === 'block' || op === 'loop' || op === 'if' || op === 'else') depth++;
      }
      out.push('  )');
    }
    out.push(')');
    return out.join('\n') + '\n';
  }
}

function uleb(n) { const o = []; n >>>= 0; do { const b = n & 0x7f; n >>>= 7; o.push(n ? b | 0x80 : b); } while (n); return o; }
function sleb(n) { const o = []; for (;;) { const b = n & 0x7f; n >>= 7; if ((n === 0 && !(b & 0x40)) || (n === -1 && b & 0x40)) { o.push(b); return o; } o.push(b | 0x80); } }
const vec = items => [...uleb(items.length), ...items.flat()];
const str = s => { const b = [...new TextEncoder().encode(s)]; return [...uleb(b.length), ...b]; };

// Runs a compiled module. `timeLimit` in ms works only if it was built with `guard`.
export function runWasm({ bytes, strings }, { timeLimit = 5000, write } = {}) {
  let output = '';
  const put = s => { output += s; write?.(s); };
  const started = performance.now();
  let instance;
  const env = {
    print_int: v => put(format('int', v)), print_float: v => put(format('float', v)), print_bool: v => put(format('bool', v)),
    print_char: v => put(format('char', v)), print_str: n => put(strings[n]),
    trap: (code, line) => { throw new Trap(code, line); },
    tick: () => { if (performance.now() - started > timeLimit) throw new Trap(5); instance.exports.fuel.value = 100000; },
  };
  instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), { env });
  let trap = null;
  const t0 = performance.now();
  try { instance.exports.main(); } catch (e) {
    if (e instanceof Trap) trap = e;
    else if (e instanceof RangeError) trap = new Trap(6);
    else throw e;
  }
  return { output, trap, time: performance.now() - t0 };
}
