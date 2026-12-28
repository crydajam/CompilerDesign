// One function per stage. Each returns { bar, lines }: a row of controls and the
// text below it. A line may carry the source line it came from, for the marker.

import { KEYWORDS } from '../src/lexer.js';
import { PASSES } from '../src/optimizer.js';
import { fnLines, countInstrs } from '../src/ir.js';
import { DATAFLOW, solveDataflow, dominators, dominanceFrontiers, findLoops, successors } from '../src/analysis.js';
import { interpret, format } from '../src/interp.js';
import { formatInstr } from '../src/riscv.js';
import { diff, moduleAt, replayAllocation, assignment, asmOf, watOf } from '../src/explore.js';
import { bold, dim, red, green, yellow, blue, clean, wrap, width } from './text.js';

const num = n => Math.round(n).toLocaleString('en');
const plural = (n, word) => `${num(n)} ${word}${n === 1 ? '' : 's'}`;
export const pick = (options, value) => options.map(([v, label]) => (v === value ? bold(`[${label}]`) : dim(` ${label} `))).join('');
const tint = s => clean(s).replace(/%[\w.$]+/g, m => blue(m));
const heading = s => ['', bold(s)];
const para = (s, w, style = x => x) => wrap(s, w).map(style);
const slider = (at, last, cols = 20) => { const n = last ? Math.round((at / last) * (cols - 1)) : 0; return dim('─'.repeat(n)) + blue('●') + dim('─'.repeat(cols - 1 - n)); };
const table = rows => { const w = rows[0].map((_, c) => Math.max(...rows.map(r => width(r[c])))); return rows.map(r => r.map((x, c) => x + ' '.repeat(w[c] - width(x))).join('  ')); };

// Source text with the same colors in the editor and in the token view.
const TOKEN = /(\/\/.*|\/\*.*?\*\/)|("(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?)|\b(0x[\da-fA-F]+|\d[\w.]*)\b|\b([A-Za-z_]\w*)\b/g;
export const highlight = line => clean(line).replace(TOKEN, (all, comment, string, number, word) =>
  (comment ? dim(all) : string ? green(all) : number ? yellow(all) : KEYWORDS.has(word) ? blue(all) : all));

export const VIEWS = {
  tokens({ R }) {
    const paint = t => (KEYWORDS.has(t.type) ? blue : t.type.endsWith('literal') ? yellow : t.type === 'string' ? green : t.type === 'ident' ? x => x : dim)(clean(t.text));
    const byLine = Map.groupBy(R.tokens.filter(t => t.type !== 'eof'), t => t.span.line);
    const lines = [...byLine].map(([line, ts]) => ({ line, text: `${dim(String(line).padStart(3))}  ${ts.map(paint).join(dim(' · '))}` }));
    if (R.symbols.length) {
      const rows = table([['Name', 'Type', 'Kind', 'Function', 'Depth', 'Reads'].map(dim), ...R.symbols.map(s => [s.name, s.type, s.kind, s.fn, s.depth, s.reads].map(x => clean(x)))]);
      lines.push(...heading('Symbol table'), rows[0], ...R.symbols.map((s, i) => ({ line: s.span.line, text: rows[i + 1] })));
    }
    return { bar: `${plural(R.tokens.length - 1, 'token')}   ${blue('keyword')} name ${yellow('number')} ${green('string')} ${dim('punctuation')}`, lines };
  },

  tree({ R, fn }) {
    const SKIP = new Set(['kind', 'span', 'nameSpan', 'header', 'sym', 'type', 'hasBreak', 'builtin', 'implicit', 'minOnly']);
    const lines = [];
    const show = (n, role, first, rest) => {
      const kids = [], facts = [];
      for (const [k, v] of Object.entries(n)) {
        if (SKIP.has(k) || v === null || v === undefined) continue;
        if (Array.isArray(v)) v.forEach(x => kids.push([k === 'body' || k === 'functions' ? '' : k.replace(/s$/, ''), x]));
        else if (typeof v === 'object') kids.push([k === 'otherwise' ? 'else' : k, v]);
        else if (k !== 'constant' || v) facts.push(k === 'constant' ? 'const' : typeof v === 'string' && n.kind === 'String' ? JSON.stringify(v) : v);
      }
      lines.push({ line: n.span.line, text: dim(first) + (role ? dim(role + ': ') : '') + bold(n.kind) + (facts.length ? ' ' + clean(facts.join(' ')) : '') +
        (n.type && n.kind !== 'Param' ? ' ' + green(n.type) : '') + (n.implicit ? dim(' added by the checker') : '') });
      kids.forEach(([r, k], i) => { const end = i === kids.length - 1; show(k, r, rest + (end ? '└ ' : '├ '), rest + (end ? '  ' : '│ ')); });
    };
    const f = R.ast.functions.find(f => f.name === fn) ?? R.ast.functions[0];
    if (f) show(f, '', '', '');
    return { bar: '', lines };
  },

  graph({ R, S, fn: name, width: w }) {
    const at = moduleAt(R, S.form), m = S.machine, frame = m?.frame;
    const fn = at.get(frame?.fn.name ?? name) ?? at.get('main');
    const heat = S.heat ? interpret(at, { maxSteps: 3e6, maxDepth: 2000 }).counts.get(fn.name) ?? new Map() : null;
    const dom = dominators(fn), df = dominanceFrontiers(dom), loops = findLoops(fn, dom);
    const isBack = (from, to) => loops.some(l => l.header === to && l.body.has(from));
    const lines = [];
    if (m) {
      lines.push(m.trap ? red(`Stopped: ${m.trap.message}`) : m.done ? 'The program has finished' : `${plural(m.steps, 'instruction')} executed${m.frames.length > 1 ? `, call depth ${m.frames.length}` : ''}`);
      if (frame && frame.regs.size) lines.push(...wrap([...frame.regs].slice(-24).map(([r, v]) => `${blue('%' + r)}=${clean(typeof v === 'object' ? `${fn.types.get(r)}(${v.length})` : format(fn.types.get(r), v))}`).join(' '), w));
      if (m.output) lines.push(...m.output.replace(/\n$/, '').split('\n').slice(-6).map(l => dim('> ') + clean(l)));
      lines.push('');
    }
    const code = Map.groupBy(fnLines(fn).filter(l => l.block), l => l.block);
    let current = null;
    for (const id of dom.order) {
      const here = frame?.block.id === id, edge = here ? blue : dim, pc = here ? frame.block.phis.length + frame.ip : -1;
      const facts = [heat && yellow(`${num(heat.get(id) ?? 0)}×`), ...loops.filter(l => l.header === id).map(() => blue('loop header')),
        id !== fn.entry && dim(`dominated by ${dom.idom.get(id)}`), df.get(id).size && dim(`frontier ${[...df.get(id)].join(' ')}`)].filter(Boolean);
      if (here) current = lines.length;
      lines.push(edge('┌ ') + (here ? blue(bold(id)) : bold(id)) + '  ' + facts.join('  '));
      code.get(id).slice(1).forEach((l, i) => lines.push({ line: l.line, text: edge(i === pc ? '▶ ' : '│ ') + tint(l.text.trim()) }));
      const t = fn.blocks.get(id).term, next = [...new Set(successors(fn.blocks.get(id)))];
      next.forEach((to, i) => {
        const arrow = isBack(id, to) ? blue(`↑ back to ${to}`) : `→ ${to}`;
        const why = t.then && t.then !== t.else ? (t.then === to ? green('true  ') : red('false ')) : '';
        lines.push(edge(i === next.length - 1 ? '└ ' : '├ ') + why + arrow);
      });
      if (!next.length) lines.push(edge('└ ') + dim('leaves the function'));
      lines.push('');
    }
    return { bar: `${pick([['lowered', 'Lowered'], ['ssa', 'SSA'], ['opt', 'Optimized']], S.form)}  ${heat ? bold('[Execution counts]') : dim(' Execution counts ')}`, lines, show: current };
  },

  dataflow({ R, S, fn: name, width: w }) {
    const fn = R.ir.get(name) ?? R.ir.get('main'), r = solveDataflow(fn, S.problem);
    S.sweep = Math.min(S.sweep, r.sweeps.length - 1);
    const now = r.sweeps[S.sweep], prev = r.sweeps[S.sweep - 1], done = S.sweep === r.sweeps.length - 1;
    const v = f => (S.problem === 'liveness' ? '%' + f : f);
    const set = (facts, old) => [...facts].map(f => (old && !old.includes(f) ? blue(clean(v(f)).replaceAll(' ', '\u00a0')) : clean(v(f)).replaceAll(' ', '\u00a0'))).join(', ') || '∅';
    const row = (label, text) => wrap(`${dim(label.padEnd(5))}${text}`, w - 2, '     ').map(l => '  ' + l);
    const lines = [...wrap(`${r.spec.question} Facts flow ${r.spec.direction}; ${r.spec.meet} where paths meet.`, w), ...r.spec.equations.map(e => '  ' + e), '',
      `${slider(S.sweep, r.sweeps.length - 1)}  ${S.sweep === 0 ? 'Starting values' : done ? `Sweep ${S.sweep}: nothing changed, so this is the answer` : `Sweep ${S.sweep}: ${plural(now.changed.length, 'block')} changed`}`,
      dim('Facts new in this sweep are blue')];
    for (const id of r.order) {
      const s = now.state.get(id), p = prev?.state.get(id), kill = [...r.kill.get(id)];
      lines.push('', bold(id), ...row('in', set(s.in, p?.in)), ...row('out', set(s.out, p?.out)), ...row('gen', set(r.gen.get(id))),
        ...row('kill', kill.length > 14 ? `${set(kill.slice(0, 14))}, and ${kill.length - 14} more` : set(kill)));
    }
    if (r.labels.size) lines.push(...heading('Definitions'), ...[...r.labels].map(([k, t]) => `${k.padEnd(4)} ${tint(t)}`));
    return { bar: pick(Object.entries(DATAFLOW).map(([k, d]) => [k, d.title]), S.problem), lines };
  },

  optimizer({ R, S, fn, width: w }) {
    const off = PASSES.length - S.passes.length;
    const bar = off === PASSES.length ? 'Every pass is off' : off ? `${plural(off, 'pass').replace('passs', 'passes')} off` : 'Every pass is on';
    if (!R.steps.length) return { bar, lines: ['', dim('Press t to turn some passes on')] };
    const s = R.steps[S.step], most = Math.max(...R.steps.map(x => x.sizeBefore)), names = [...s.functions.keys()];
    const shown = names.includes(fn) ? fn : names[0], f = s.functions.get(shown);
    const start = [...R.ir.values()].reduce((n, x) => n + countInstrs(x), 0);
    // Two rows of eighths give the size chart 16 heights.
    const cell = (x, row) => { const h = Math.max(1, Math.round((16 * x.size) / most)) - (row ? 0 : 8); return h <= 0 ? ' ' : '▁▂▃▄▅▆▇█'[Math.min(8, h) - 1]; };
    const gap = R.steps.length * 2 <= w ? 2 : 1;
    const chart = [0, 1].map(row => R.steps.map((x, i) => { const c = cell(x, row).repeat(gap === 2 && w >= R.steps.length * 3 ? 2 : 1); return (i === S.step ? blue : x.changed ? y => y : dim)(c); }).join(gap === 2 ? ' ' : ''));
    const lines = [...chart, ...para(`Step ${S.step + 1} of ${R.steps.length}. ${start} instructions lowered, ${s.size} after this pass, ${R.steps.at(-1).size} at the end.`, w, dim), '',
      bold(s.name + (s.round ? `, round ${s.round}` : '')), ...para(s.about, w, dim)];
    if (!f) return { bar, lines: [...lines, '', 'This pass found nothing to change'] };
    lines.push('', `${plural(f.notes.length, 'change')} in ${bold(shown)}${names.length > 1 ? dim(`  also changed: ${names.filter(n => n !== shown).join(' ')}`) : ''}`);
    for (const n of f.notes) lines.push(...wrap(`• ${tint(n.text.replace(/ +/g, ' '))}${n.line ? dim(` :${n.line}`) : ''}`, w, '  ').map(text => ({ text, line: n.line })));
    lines.push('');
    for (const l of diff(fnLines(f.before), f.after ? fnLines(f.after) : [])) {
      lines.push({ line: l.line, text: l.cls === 'add' ? green('+ ' + clean(l.text)) : l.cls === 'del' ? red('- ' + clean(l.text)) : '  ' + tint(l.text) });
    }
    return { bar, lines };
  },

  registers({ R, S, fn, width: w }) {
    const g = (R.riscv.allocations.get(fn) ?? R.riscv.allocations.get('main'))[S.bank];
    const bar = `${pick([['ints', 'Integer'], ['floats', 'Float']], S.bank)}  ${plural(S.regs, 'register')}, ${g.spilled.length ? red(`${g.spilled.length} spilled`) : 'none spilled'}`;
    if (!g.adj.size) return { bar, lines: ['', `This function has no ${S.bank === 'floats' ? 'float' : 'integer'} values to place`] };
    const { at, last, merged, state, stack, say } = replayAllocation(g, S.regStep);
    S.regStep = at;
    const where = v => { const s = state.get(v); return !s ? dim('waiting') : s.spill ? red('memory') : s.gone ? dim('on the stack') : green(g.registers[s.color].name); };
    const lines = [`${slider(at, last)}  Step ${at} of ${last}`, ...wrap(`${at === last ? 'Finished. ' : ''}${say}`, w)];
    if (stack.length) lines.push(...wrap(`${dim('Stack, top first:')} ${stack.toReversed().join(' ')}`, w));
    lines.push(...heading('Values and what they are live together with'));
    const pad = Math.max(...[...g.adj.keys()].map(k => k.length)) + 2;
    for (const [v, near] of g.adj) {
      const active = state.get(v)?.active, tag = where(v);
      const text = `${('%' + v).padEnd(pad)}${tag}${' '.repeat(Math.max(1, 14 - width(tag)))}${[...near].join(' ') || dim('nothing')}`;
      lines.push(...wrap(text, w - 2, ' '.repeat(pad + 14)).map((l, i) => (active && !i ? blue('▶ ') : '  ') + l));
    }
    lines.push(...heading('Assignment'));
    for (const [c, vs] of assignment(g)) lines.push(...wrap(`${c === 'spilled' ? red('memory') : bold(g.registers[c].name.padEnd(6, '\u00a0'))} ${vs.map(v => '%' + v).join(' ')}`, w, '       '));
    if (merged.length) lines.push(...heading('Copies removed by coalescing'), ...merged.map(m => `%${m.node} shares a register with %${m.into}`));
    return { bar, lines, show: at < last ? lines.findIndex(l => typeof l === 'string' && l.includes('▶ ')) : null };
  },

  riscv({ R, fn }) {
    const own = asmOf(R.riscv, fn);
    const asm = s => clean(s).replace(/\b(zero|ra|sp|[ast]\d+|f[ast]\d+)\b/g, m => blue(m)).replace(/^(\s+)(\S+)/, (_, a, b) => a + bold(b));
    return { bar: `${plural(own.filter(l => l.m).length, 'instruction')} in this function`, lines: own.map(l => ({ line: l.line, text: l.label ? bold(`${l.label}:`) : asm(formatInstr(l)) })) };
  },

  wasm({ R, S, fn }) {
    const { text, bytes } = R.wasm, lines = [];
    if (S.hex) for (let i = 0; i < bytes.length; i += 16) {
      const b = [...bytes.slice(i, i + 16)];
      lines.push(`${dim(i.toString(16).padStart(4, '0'))}  ${b.map(x => x.toString(16).padStart(2, '0')).join(' ').padEnd(47)}  ${b.map(x => (x > 31 && x < 127 ? String.fromCharCode(x) : '·')).join('')}`);
    } else lines.push(...watOf(text, fn).map(l => clean(l).replace(/\$[\w.]+/g, m => blue(m)).replace(/\b(block|loop|if|else|end|br_if|br|return|call)\b/, m => bold(m))));
    return { bar: `${pick([[false, 'Text'], [true, 'Bytes']], S.hex)}  ${num(bytes.length)} bytes in the whole module, with a guard against endless loops`, lines };
  },

  output({ S, width: w }) {
    if (!S.ran) return { bar: '', lines: [dim('Running...')] };
    const { result, engine, levels, maxCycles, partial } = S.ran;
    const text = result.output.replace(/\n$/, '');
    const lines = text ? text.split('\n').map(clean) : result.trap ? [] : [dim('The program printed nothing')];
    if (result.trap) lines.push(red(`Runtime error: ${result.trap.message}`));
    lines.push(...heading('Estimated cycles'));
    const most = Math.max(...levels.map(l => l.cycles), 1), room = Math.max(4, Math.min(48, w - 22));
    for (const l of levels) lines.push(`${l.name.padEnd(6)}${(l.current ? blue : dim)('█'.repeat(Math.max(1, Math.round((room * l.cycles) / most))))} ${l.current ? bold(num(l.cycles)) : num(l.cycles)}`);
    lines.push('', ...table([['Level', 'Instructions', 'Loads and stores'].map(dim), ...levels.map(l => [l.name, num(l.instrs), num(l.memory)].map(x => (l.current ? bold(x) : x)))]), '');
    if (partial) lines.push(...para(`The simulator stopped at its ${maxCycles / 1e6} million cycle limit, so these figures are partial and cannot be compared.`, w));
    lines.push(...para('A simple cost model: most instructions 1, memory 2, multiply 3, divide 20, plus 1 for a taken branch', w, dim));
    return { bar: engine === 'wasm' ? `Ran as WebAssembly in ${result.time < 0.1 ? 'under 0.1' : result.time.toFixed(1)} ms` : 'Ran on the RISC-V simulator', lines };
  },
};
