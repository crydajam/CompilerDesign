// Stage 4. Typed AST -> control-flow graph of three-address instructions.
// Variables keep one register that may be assigned many times; SSA comes later.

import { Fn, kint, kbool, konst } from './ir.js';
import { elemType } from './checker.js';
import { removeUnreachable } from './analysis.js';

const BINARY = { '+': 'add', '-': 'sub', '*': 'mul', '/': 'div', '%': 'rem', '&': 'and', '|': 'or', '^': 'xor', '<<': 'shl', '>>': 'shr',
  '==': 'eq', '!=': 'ne', '<': 'lt', '<=': 'le', '>': 'gt', '>=': 'ge' };
const numeric = t => (t === 'float' ? 'float' : 'int');

export function lower(program) {
  const module = new Map();
  for (const f of program.functions) module.set(f.name, lowerFunction(f));
  return module;
}

function lowerFunction(ast) {
  const fn = new Fn(ast.name, ast.ret);
  for (const p of ast.params) fn.params.push(fn.define(p.sym.id, p.type));
  let cur = fn.block('entry');
  fn.entry = cur.id;
  let line = ast.header.line;
  const loops = [];

  const emit = (op, args, extra = {}) => { cur.instrs.push({ op, ...extra, args, line }); return extra.dst; };
  const end = term => { if (!cur.term) cur.term = { ...term, line }; };
  const jump = b => end({ op: 'jmp', to: b.id });
  const start = b => { cur = b; };

  statement(ast.body);
  line = ast.span.line;
  end(ast.ret === 'void' ? { op: 'ret' } : { op: 'unreachable' });
  removeUnreachable(fn);
  return fn;

  function statement(s) {
    if (cur.term) start(fn.block('dead')); // after break/continue/return
    line = s.span.line;
    switch (s.kind) {
      case 'Block': s.body.forEach(statement); break;
      case 'Let':
        fn.define(s.sym.id, s.sym.type);
        assign(s.sym.id, s.init);
        break;
      case 'Assign': assignment(s); break;
      case 'ExprStmt': value(s.expr); break;
      case 'If': {
        const then = fn.block('then'), other = s.otherwise ? fn.block('else') : null, join = fn.block('endif');
        condition(s.cond, then, other ?? join);
        start(then); statement(s.then); jump(join);
        if (other) { start(other); statement(s.otherwise); jump(join); }
        start(join);
        break;
      }
      case 'While': case 'For': {
        if (s.init) statement(s.init);
        const name = s.kind === 'For' ? 'for' : 'while';
        const head = fn.block(name), body = fn.block(name + '.body');
        const step = s.step ? fn.block(name + '.step') : head;
        const exit = fn.block(name + '.end');
        jump(head);
        start(head);
        line = s.span.line;
        if (s.cond) condition(s.cond, body, exit); else jump(body);
        loops.push({ exit, step });
        start(body); statement(s.body); jump(step);
        loops.pop();
        if (s.step) { start(step); statement(s.step); jump(head); }
        start(exit);
        break;
      }
      case 'Break': jump(loops.at(-1).exit); break;
      case 'Continue': jump(loops.at(-1).step); break;
      case 'Return': {
        const v = s.value ? value(s.value) : undefined;
        end(v === undefined ? { op: 'ret' } : { op: 'ret', value: v });
        break;
      }
    }
  }

  function assignment({ target, op, value: rhs }) {
    const t = numeric(target.type);
    if (target.kind === 'Var') {
      const dst = target.sym.id;
      if (op) emit(BINARY[op], [dst, value(rhs)], { dst, t });
      else assign(dst, rhs);
      return;
    }
    const array = value(target.array), index = value(target.index);
    const elem = target.type;
    if (op) {
      boundsCheck(array, index);
      const old = emit('load', [array, index], { dst: fn.temp(elem), elem });
      const result = emit(BINARY[op], [old, value(rhs)], { dst: fn.temp(elem), t });
      emit('store', [array, index, result], { elem });
    } else {
      const v = value(rhs);
      boundsCheck(array, index);
      emit('store', [array, index, v], { elem });
    }
  }
  function boundsCheck(array, index) {
    const n = emit('len', [array], { dst: fn.temp('int') });
    emit('check', [index, n]);
  }

  // Computes `e` straight into the variable `dst`.
  function assign(dst, e) {
    const v = value(e, dst);
    if (v !== dst) emit('copy', [v], { dst });
  }

  // Emits code for `e` and returns the register or constant that holds it.
  // `dst` is a hint: the final operation may write there directly.
  function value(e, dst) {
    const at = line;
    line = e.span.line;
    try { return valueAt(e, dst); } finally { line = at; }
  }
  function valueAt(e, dst) {
    const out = () => dst ?? fn.temp(e.type);
    switch (e.kind) {
      case 'Int': return kint(e.value);
      case 'Float': return konst(e.value, 'float');
      case 'Bool': return kbool(e.value);
      case 'Var': return e.sym.id;
      case 'Cast': {
        const v = value(e.operand);
        if (e.operand.type === e.to) return v;
        if (e.operand.type === 'bool') return emit('copy', [v], { dst: out() });
        return e.to === 'float' ? emit('itof', [v], { dst: out() }) : emit('ftoi', [v], { dst: out(), t: 'float' });
      }
      case 'Unary': {
        const v = value(e.operand);
        if (e.op === '!') return emit('not', [v], { dst: out(), t: 'int' });
        if (e.op === '~') return emit('xor', [v, kint(-1)], { dst: out(), t: 'int' });
        return emit('neg', [v], { dst: out(), t: numeric(e.type) });
      }
      case 'Binary': {
        if (e.op === '&&' || e.op === '||') return shortCircuit(e);
        const a = value(e.left), b = value(e.right);
        return emit(BINARY[e.op], [a, b], { dst: out(), t: numeric(e.left.type) });
      }
      case 'Index': {
        const array = value(e.array), index = value(e.index);
        boundsCheck(array, index);
        return emit('load', [array, index], { dst: out(), elem: e.type });
      }
      case 'NewArray': { const n = value(e.size); return emit('newarr', [n], { dst: out(), elem: e.elem }); }
      case 'ArrayLit': {
        const elem = elemType(e.type);
        const values = e.elements.map(x => value(x)); // before `dst` changes
        const array = emit('newarr', [kint(values.length)], { dst: fn.temp(e.type), elem });
        values.forEach((v, i) => emit('store', [array, kint(i), v], { elem }));
        return array;
      }
      case 'Call': return call(e, out);
    }
    throw new Error(`cannot lower ${e.kind}`);
  }

  function shortCircuit(e) {
    const result = fn.temp('bool');
    const rhs = fn.block(e.op === '&&' ? 'and' : 'or'), join = fn.block('endbool');
    emit('copy', [value(e.left)], { dst: result });
    end(e.op === '&&' ? { op: 'br', cond: result, then: rhs.id, else: join.id } : { op: 'br', cond: result, then: join.id, else: rhs.id });
    start(rhs);
    emit('copy', [value(e.right)], { dst: result });
    jump(join);
    start(join);
    return result;
  }

  // Conditions branch directly instead of materialising a bool.
  function condition(e, yes, no) {
    if (e.kind === 'Bool') return jump(e.value ? yes : no);
    if (e.kind === 'Unary' && e.op === '!') return condition(e.operand, no, yes);
    if (e.kind === 'Binary' && (e.op === '&&' || e.op === '||')) {
      const rhs = fn.block(e.op === '&&' ? 'and' : 'or');
      if (e.op === '&&') condition(e.left, rhs, no); else condition(e.left, yes, rhs);
      start(rhs);
      return condition(e.right, yes, no);
    }
    const cond = value(e);
    end({ op: 'br', cond, then: yes.id, else: no.id });
  }

  function call(e, out) {
    if (!e.builtin) {
      const args = e.args.map(a => value(a));
      const f = e.type === 'void' ? {} : { dst: out() };
      return emit('call', args, { ...f, callee: e.name });
    }
    switch (e.name) {
      case 'len': return emit('len', [value(e.args[0])], { dst: out() });
      case 'sqrt': return emit('sqrt', [value(e.args[0])], { dst: out(), t: 'float' });
      case 'putc': return emit('print', [value(e.args[0])], { kind: 'char' });
      case 'abs': {
        const v = value(e.args[0]);
        if (e.type === 'float') return emit('fabs', [v], { dst: out(), t: 'float' });
        // Branch-free: with m = x >> 31, abs(x) = (x ^ m) - m
        const m = emit('shr', [v, kint(31)], { dst: fn.temp('int'), t: 'int' });
        const x = emit('xor', [v, m], { dst: fn.temp('int'), t: 'int' });
        return emit('sub', [x, m], { dst: out(), t: 'int' });
      }
      default: { // print, write
        const spaced = e.name === 'print';
        const values = e.args.map(a => (a.kind === 'String' ? null : value(a)));
        let text = '';
        const flush = () => { if (text) emit('print', [], { kind: 'str', str: text }); text = ''; };
        e.args.forEach((a, i) => {
          if (spaced && i) text += ' ';
          if (a.kind === 'String') { text += a.value; return; }
          flush();
          emit('print', [values[i]], { kind: a.type });
        });
        if (spaced) text += '\n';
        flush();
      }
    }
  }
}
