// Stage 3. Names and types.
// Resolves every name to a symbol, gives every expression a type, and makes
// implicit int -> float conversions explicit so later stages never guess.

import { suggest } from './diagnostics.js';

export const isArray = t => t.endsWith('[]');
export const elemType = t => t.slice(0, -2);
const isNumeric = t => t === 'int' || t === 'float';
const ERR = 'error'; // poison type: silences follow-on errors

const BUILTINS = {
  __proto__: null, // so a function may be called toString
  print: 'print(a, b, ...) writes values separated by spaces, then a newline',
  write: 'write(a, b, ...) writes values with nothing between or after them',
  putc: 'putc(code) writes one character',
  len: 'len(array)', sqrt: 'sqrt(float)', abs: 'abs(number)',
};
const INT_ONLY = new Set(['%', '&', '|', '^', '<<', '>>']);
const COMPARE = new Set(['==', '!=', '<', '<=', '>', '>=']);

export function check(program, diags) {
  const err = (m, node, hint) => { diags.error('checker', m, node.span ?? node, hint); return ERR; };
  const functions = new Map();
  const symbols = []; // flat list for the symbol-table view

  for (const f of program.functions) {
    if (functions.has(f.name)) err(`function '${f.name}' is already defined`, f.nameSpan);
    else if (f.name in BUILTINS) err(`'${f.name}' is a built-in function`, f.nameSpan);
    else functions.set(f.name, f);
    if (f.params.length > 8) err('a function can take at most 8 parameters', f.nameSpan, 'arguments travel in the 8 registers a0-a7');
  }
  const main = functions.get('main');
  if (!main) err("the program needs a 'main' function", { start: 0, end: 1, line: 1, col: 1 }, "add 'fn main() { ... }'");
  else if (main.params.length || main.ret !== 'void') err("'main' takes no parameters and returns nothing", main.nameSpan);

  for (const f of program.functions) checkFunction(f);
  return { functions, symbols };

  function checkFunction(fn) {
    let scope = { names: new Map(), parent: null, depth: 0 };
    let loopDepth = 0;
    const uses = new Map(); // how often each spelling was declared, for unique IR names
    const mine = [];

    const lookup = name => {
      for (let s = scope; s; s = s.parent) if (s.names.has(name)) return s.names.get(name);
      return null;
    };
    const visible = () => {
      const out = [];
      for (let s = scope; s; s = s.parent) out.push(...s.names.keys());
      return out;
    };
    const declare = (name, type, span, kind) => {
      if (scope.names.has(name)) err(`'${name}' is already declared in this scope`, span);
      const n = (uses.get(name) ?? 0) + 1;
      uses.set(name, n);
      const sym = { name, id: n === 1 ? name : `${name}$${n}`, type, kind, depth: scope.depth, span, fn: fn.name, reads: 0, writes: 0 };
      scope.names.set(name, sym);
      symbols.push(sym);
      mine.push(sym);
      return sym;
    };
    const inScope = body => {
      scope = { names: new Map(), parent: scope, depth: scope.depth + 1 };
      const result = body();
      scope = scope.parent;
      return result;
    };
    // Checks `e` against an expected type, inserting an int -> float cast if needed.
    const coerce = (e, want, what) => {
      const got = expr(e, want);
      if (got === want || got === ERR || want === ERR) return e;
      if (got === 'int' && want === 'float') return { kind: 'Cast', to: 'float', operand: e, implicit: true, type: 'float', span: e.span };
      err(`${what} should be ${want}, but this is ${got}`, e, got === 'float' && want === 'int' ? 'convert it with int(...)' : undefined);
      return e;
    };

    for (const p of fn.params) p.sym = declare(p.name, p.type, p.span, 'parameter');
    const falls = block(fn.body);
    if (falls && fn.ret !== 'void') err(`'${fn.name}' can reach its end without returning ${fn.ret}`, fn.nameSpan, 'add a return at the end');
    for (const s of mine) {
      if (!s.reads && !s.name.startsWith('_')) diags.warn('checker', `'${s.name}' is never read`, s.span, `prefix it with '_' if that is intended`);
    }

    // Statements return true when control can continue past them.
    function block(b) {
      return inScope(() => {
        let falls = true, warned = false;
        for (const s of b.body) {
          if (!falls && !warned) { diags.warn('checker', 'this code can never run', s.span); warned = true; }
          const next = stmt(s);
          falls = falls && next;
        }
        return falls;
      });
    }

    function stmt(s) {
      switch (s.kind) {
        case 'Block': return block(s);
        case 'Let': {
          let type = s.declared;
          if (type) s.init = coerce(s.init, type, `'${s.name}'`);
          else {
            type = expr(s.init);
            if (type === 'void') type = err('this call returns nothing, so it cannot be stored', s.init);
          }
          s.sym = declare(s.name, type, s.nameSpan, s.constant ? 'constant' : 'variable');
          s.sym.writes++;
          return true;
        }
        case 'Assign': {
          let type;
          if (s.target.kind === 'Var') {
            const sym = lookup(s.target.name);
            if (!sym) type = undefinedName(s.target);
            else {
              if (sym.kind === 'constant') err(`cannot assign to constant '${sym.name}'`, s.target);
              sym.writes++;
              s.target.sym = sym;
              type = s.target.type = sym.type;
            }
          } else type = expr(s.target);
          if (type === ERR) { expr(s.value); return true; }
          if (s.op) {
            if (!isNumeric(type)) err(`'${s.op}=' needs a number, not ${type}`, s.target);
            else if (type === 'float' && INT_ONLY.has(s.op)) err(`'${s.op}=' works on int only`, s.target);
          }
          s.value = coerce(s.value, type, 'the assigned value');
          return true;
        }
        case 'ExprStmt': expr(s.expr); return true;
        case 'If': {
          s.cond = coerce(s.cond, 'bool', 'the condition');
          const a = block(s.then);
          const b = s.otherwise ? stmt(s.otherwise) : true;
          return a || b;
        }
        case 'While': {
          s.cond = coerce(s.cond, 'bool', 'the condition');
          loop(s);
          return !(s.cond.kind === 'Bool' && s.cond.value) || s.hasBreak;
        }
        case 'For':
          return inScope(() => {
            if (s.init) stmt(s.init);
            if (s.cond) s.cond = coerce(s.cond, 'bool', 'the condition');
            loop(s);
            if (s.step) stmt(s.step);
            return !!s.cond && !(s.cond.kind === 'Bool' && s.cond.value) || s.hasBreak;
          });
        case 'Break': case 'Continue':
          if (!loopDepth) err(`'${s.kind.toLowerCase()}' only works inside a loop`, s);
          else if (s.kind === 'Break') currentLoop.hasBreak = true;
          return false;
        case 'Return':
          if (fn.ret === 'void') { if (s.value) { expr(s.value); err(`'${fn.name}' does not return a value`, s.value, `declare a return type: fn ${fn.name}(...): type`); } }
          else if (!s.value) err(`'${fn.name}' must return ${fn.ret}`, s);
          else s.value = coerce(s.value, fn.ret, 'the returned value');
          return false;
      }
    }
    function loop(s) {
      const outer = currentLoop;
      currentLoop = s;
      s.hasBreak = false;
      loopDepth++;
      block(s.body);
      loopDepth--;
      currentLoop = outer;
    }

    function undefinedName(e) {
      const hint = functions.has(e.name) ? `'${e.name}' is a function; call it with ${e.name}(...)` : suggest(e.name, visible());
      return err(`'${e.name}' is not defined`, e, hint);
    }

    function expr(e, want) { return (e.type = infer(e, want)); }

    function infer(e, want) {
      switch (e.kind) {
        case 'Int': return 'int';
        case 'Float': return 'float';
        case 'Bool': return 'bool';
        case 'String': return err('strings can only be used inside print(...) and write(...)', e);
        case 'Var': {
          const sym = lookup(e.name);
          if (!sym) return undefinedName(e);
          sym.reads++;
          e.sym = sym;
          return sym.type;
        }
        case 'Index': {
          const a = expr(e.array);
          e.index = coerce(e.index, 'int', 'an array index');
          if (a === ERR) return ERR;
          return isArray(a) ? elemType(a) : err(`cannot index a value of type ${a}`, e.array);
        }
        case 'NewArray': e.size = coerce(e.size, 'int', 'an array size'); return e.elem + '[]';
        case 'ArrayLit': {
          if (!e.elements.length) return want && isArray(want) ? want : err('cannot tell the type of an empty array', e, "use 'new int[0]'");
          let elem = want && isArray(want) ? elemType(want) : null;
          if (!elem) {
            elem = expr(e.elements[0]);
            if (elem === 'int' && e.elements.some(x => expr(x) === 'float')) elem = 'float';
            if (elem === 'void') return err('an array element needs a value', e.elements[0]);
          }
          e.elements = e.elements.map(x => coerce(x, elem, 'this element'));
          return elem === ERR ? ERR : elem + '[]';
        }
        case 'Cast': {
          const t = expr(e.operand);
          if (t === ERR) return e.to;
          if (!isNumeric(t) && !(t === 'bool' && e.to === 'int')) err(`cannot convert ${t} to ${e.to}`, e);
          return e.to;
        }
        case 'Unary': {
          const t = expr(e.operand);
          if (t === ERR) return ERR;
          if (e.op === '!') return t === 'bool' ? t : err(`'!' needs a bool, not ${t}`, e);
          if (e.op === '~') return t === 'int' ? t : err(`'~' needs an int, not ${t}`, e);
          return isNumeric(t) ? t : err(`'-' needs a number, not ${t}`, e);
        }
        case 'Binary': return binary(e);
        case 'Call': return call(e);
      }
    }

    function binary(e) {
      if (e.op === '&&' || e.op === '||') {
        e.left = coerce(e.left, 'bool', `the left side of '${e.op}'`);
        e.right = coerce(e.right, 'bool', `the right side of '${e.op}'`);
        return 'bool';
      }
      let a = expr(e.left), b = expr(e.right);
      const result = COMPARE.has(e.op) ? 'bool' : null;
      if (a === ERR || b === ERR) return result ?? ERR;
      if (a === 'int' && b === 'float') { e.left = coerce(e.left, 'float', ''); a = 'float'; }
      if (b === 'int' && a === 'float') { e.right = coerce(e.right, 'float', ''); b = 'float'; }
      const isEquality = e.op === '==' || e.op === '!=';
      if (a !== b || !(isNumeric(a) || (isEquality && a === 'bool'))) return err(`'${e.op}' cannot combine ${a} and ${b}`, e);
      if (INT_ONLY.has(e.op) && a === 'float') return err(`'${e.op}' works on int only`, e);
      return result ?? a;
    }

    function call(e) {
      const arity = n => e.args.length === n || (err(`'${e.name}' takes ${n} argument${n === 1 ? '' : 's'}, but got ${e.args.length}`, e, BUILTINS[e.name]), false);
      if (e.name in BUILTINS) {
        e.builtin = true;
        switch (e.name) {
          case 'print': case 'write':
            for (const a of e.args) {
              if (a.kind === 'String') { a.type = 'string'; continue; }
              const t = expr(a);
              if (isArray(t) || t === 'void') err(`cannot print a value of type ${t}`, a, isArray(t) ? 'print its elements in a loop' : undefined);
            }
            return 'void';
          case 'putc': if (arity(1)) e.args[0] = coerce(e.args[0], 'int', "the argument of 'putc'"); return 'void';
          case 'sqrt': if (arity(1)) e.args[0] = coerce(e.args[0], 'float', "the argument of 'sqrt'"); return 'float';
          case 'len': {
            if (!arity(1)) return 'int';
            const t = expr(e.args[0]);
            if (t !== ERR && !isArray(t)) err(`'len' needs an array, not ${t}`, e.args[0]);
            return 'int';
          }
          case 'abs': {
            if (!arity(1)) return ERR;
            const t = expr(e.args[0]);
            return t === ERR || isNumeric(t) ? t : err(`'abs' needs a number, not ${t}`, e.args[0]);
          }
        }
      }
      const f = functions.get(e.name);
      if (!f) {
        e.args.forEach(a => expr(a));
        return err(`function '${e.name}' is not defined`, e.nameSpan, suggest(e.name, [...functions.keys(), ...Object.keys(BUILTINS)]));
      }
      if (!arity(f.params.length)) { e.args.forEach(a => expr(a)); return f.ret; }
      e.args = e.args.map((a, i) => coerce(a, f.params[i].type, `argument '${f.params[i].name}'`));
      return f.ret;
    }
  }
}
let currentLoop = null;
