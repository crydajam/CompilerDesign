// The visualiser. Each stage is a function that returns HTML for the current
// compilation; the shared shell handles editing, routing and highlighting.

import { compile, frontend, runWasm, simulate, LEVELS } from '../src/compiler.js';
import { PASSES } from '../src/optimizer.js';
import { fnLines, countInstrs } from '../src/ir.js';
import { DATAFLOW, solveDataflow, dominators, dominanceFrontiers, findLoops } from '../src/analysis.js';
import { interpret, Machine, Trap, format } from '../src/interp.js';
import { emitRiscv, formatInstr, INT_POOL } from '../src/riscv.js';
import { KEYWORDS } from '../src/lexer.js';
import { SAMPLES } from '../src/samples.js';
import { drawCfg, drawInterference, layoutInterference, esc, PALETTE } from './graphs.js';

const $ = id => document.getElementById(id);
const store = { get: k => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } } };
const num = n => Math.round(n).toLocaleString('en');

const S = {
  source: SAMPLES[0].source, passes: [...LEVELS[2]], stage: 'optimizer', fn: 'main',
  irForm: 'opt', heat: false, machine: null, problem: 'liveness', sweep: 1, step: 0, regs: INT_POOL.length, bank: 'ints', regStep: Infinity, hex: false,
};
let R = null;        // the current compilation
let good = null;     // the last one without errors
let ranOutput = null;
let timer = null;    // autoplay

// ---- Pipeline map ----------------------------------------------------------------

const STATIONS = [
  ['tokens', 'Tokens', 60, 60], ['tree', 'Syntax tree', 185, 60], ['graph', 'Flow graph', 325, 60], ['dataflow', 'Data flow', 460, 60], ['optimizer', 'Optimizer', 595, 60],
  ['wasm', 'WebAssembly', 830, 30], ['registers', 'Registers', 765, 88], ['riscv', 'RISC-V', 895, 88], ['output', 'Run', 1030, 60],
];
const INFO = {
  tokens: ['Tokens', 'The lexer cuts the text into words. Names are then resolved to symbols with types.'],
  tree: ['Syntax tree', 'The parser recovers the structure; the checker adds a type to every expression.'],
  graph: ['Flow graph', 'Statements become simple instructions in basic blocks, joined by jumps.'],
  dataflow: ['Data flow', 'Facts travel along the graph until nothing changes. Move through the sweeps to watch.'],
  optimizer: ['Optimizer', 'Each pass rewrites the SSA form and says why. Step through them.'],
  registers: ['Registers', 'Values that are live together need different registers: a graph-colouring problem.'],
  riscv: ['RISC-V', 'Assembly for RV32IMD, using the registers chosen by the colouring.'],
  wasm: ['WebAssembly', 'The graph is turned back into nested blocks and loops, then encoded to bytes.'],
  output: ['Run and compare', 'The program runs as WebAssembly. A RISC-V simulator measures each optimization level.'],
};
$('map').innerHTML = `<svg viewBox="0 0 1080 104">
  <path stroke="var(--l-amber)" d="M640 57H680L707 30H930L957 57H1030"/><path stroke="var(--l-green)" d="M640 63H680L705 88H932L957 63H1030"/>
  <path stroke="var(--l-red)" d="M60 60H255"/><path stroke="var(--l-blue)" d="M255 60H640"/>
  ${STATIONS.map(([id, name, x, y]) => `<a href="#${id}" data-stage="${id}"><rect x="${x - 58}" y="${y - 28}" width="116" height="44" fill="transparent"/><circle cx="${x}" cy="${y}" r="8"/><text x="${x}" y="${y - 14}">${name}</text></a>`).join('')}</svg>`;

// ---- Editor ------------------------------------------------------------------------

const code = $('code');
function paint() {
  const bad = new Set(R.diagnostics.items.filter(d => d.severity === 'error').map(d => d.span.line));
  const token = /(\/\/.*|\/\*.*?\*\/)|("(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?)|\b(0x[\da-fA-F]+|\d[\w.]*)\b|\b([A-Za-z_]\w*)\b/g;
  $('paint').innerHTML = S.source.split('\n').map((l, i) => {
    let out = '', at = 0;
    for (const m of l.matchAll(token)) {
      out += esc(l.slice(at, m.index));
      const cls = m[1] ? 'com' : m[2] ? 'str' : m[3] ? 'num' : KEYWORDS.has(m[4]) ? 'kw' : '';
      out += cls ? `<span class="${cls}">${esc(m[0])}</span>` : esc(m[0]);
      at = m.index + m[0].length;
    }
    return `<span class="ln${bad.has(i + 1) ? ' bad' : ''}" data-n="${i + 1}" data-line="${i + 1}">${out + esc(l.slice(at))}</span>`;
  }).join('');
  $('problems').innerHTML = R.diagnostics.items.map((d, i) => `<button class="${d.severity}" data-problem="${i}"><b>Line ${d.span.line}</b> ${esc(d.message)}${d.hint ? `<small>${esc(d.hint)}</small>` : ''}</button>`).join('');
}
function select(span) {
  code.focus({ preventScroll: true });
  code.setSelectionRange(span.start, span.end);
  $('editor').scrollTo({ top: (span.line - 6) * 22, left: 0 });
  reveal();
}
// The textarea is as large as its text and never scrolls itself, so follow the caret here.
const pen = document.createElement('canvas').getContext('2d');
function reveal() {
  const box = $('editor'), before = code.value.slice(0, code.selectionEnd).split('\n');
  pen.font = getComputedStyle(code).font;
  const y = 14 + (before.length - 1) * 22, x = 56 + pen.measureText(before.at(-1)).width;
  box.scrollTop = Math.min(y - 14, Math.max(box.scrollTop, y + 36 - box.clientHeight));
  box.scrollLeft = Math.min(x - 56, Math.max(box.scrollLeft, x + 24 - box.clientWidth));
}

let pending = null;  // the compilation due once typing pauses; until then R holds only the front end
const flush = () => { if (pending) recompile(); };
function recompile() {
  clearTimeout(pending);
  pending = null;
  R = compile(S.source, { passes: PASSES.map(p => p.id).filter(p => S.passes.includes(p)), registers: S.regs, guard: true });
  if (R.ok) good = R;
  S.machine = null;
  ranOutput = null;
  S.step = Math.min(S.step, Math.max(0, (good?.steps.length ?? 1) - 1));
  store.set('strata.source', S.source);
  paint();
  render();
}
code.addEventListener('input', () => { S.source = code.value; stop(); clearTimeout(pending); $('sample').value = ''; R = frontend(S.source); paint(); relight(); reveal(); pending = setTimeout(recompile, 250); });
code.addEventListener('keydown', e => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); recompile(); go('output'); return; }
  if (e.key !== 'Enter' || e.shiftKey) return;
  // Keep the indentation of the current line, one level deeper after '{'.
  const before = code.value.slice(0, code.selectionStart), line = before.slice(before.lastIndexOf('\n') + 1);
  const text = '\n' + /^ */.exec(line)[0] + (/\{\s*$/.test(line) ? '  ' : '');
  e.preventDefault();
  if (!document.execCommand('insertText', false, text)) { code.setRangeText(text, code.selectionStart, code.selectionEnd, 'end'); code.dispatchEvent(new Event('input')); }
});

// ---- Small builders ------------------------------------------------------------------

const seg = (name, options, value) => `<div class="seg" role="group">${options.map(([v, label]) => `<button data-set="${name}" data-value="${v}" aria-pressed="${String(v) === String(value)}">${label}</button>`).join('')}</div>`;
const tint = s => esc(s).replace(/%[\w.$]+/g, m => `<span class="reg">${m}</span>`);
const rows = lines => lines.map(l => `<span class="row ${l.cls ?? ''}"${l.line ? ` data-line="${l.line}"` : ''}>${l.html}</span>`).join('');
const currentFn = module => module.get(S.fn) ?? module.get('main');

// Line diff by longest common subsequence.
function diff(a, b) {
  // Most of a long function is untouched: only compare the part between the first and last change.
  let head = 0, tail = 0;
  while (head < a.length && head < b.length && a[head].text === b[head].text) head++;
  while (tail < a.length - head && tail < b.length - head && a.at(-1 - tail).text === b.at(-1 - tail).text) tail++;
  const same = l => ({ ...l, cls: 'same' }), end = b.slice(b.length - tail).map(same), out = b.slice(0, head).map(same);
  a = a.slice(head, a.length - tail);
  b = b.slice(head, b.length - tail);
  const n = a.length, m = b.length, t = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) t[i][j] = a[i].text === b[j].text ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i].text === b[j].text) { out.push({ ...b[j++], cls: 'same' }); i++; }
    else if (i < n && (j >= m || t[i + 1][j] >= t[i][j + 1])) out.push({ ...a[i++], cls: 'del' });
    else out.push({ ...b[j++], cls: 'add' });
  }
  return out.concat(end);
}

// ---- Stages ----------------------------------------------------------------------------

const VIEWS = {
  tokens() {
    const byLine = Map.groupBy(R.tokens.filter(t => t.type !== 'eof'), t => t.span.line);
    const cls = t => (KEYWORDS.has(t.type) ? 'k' : t.type.endsWith('literal') ? 'n' : t.type === 'string' ? 's' : t.type === 'ident' ? '' : 'd');
    const symbols = R.symbols.length ? `<h3>Symbol table</h3><div class="scroll"><table><thead><tr><th>Name</th><th>Type</th><th>Kind</th><th>Function</th><th>Depth</th><th>Reads</th></tr></thead><tbody>${
      R.symbols.map(s => `<tr data-line="${s.span.line}"><td class="m">${esc(s.name)}</td><td class="m">${esc(s.type)}</td><td>${s.kind}</td><td class="m">${esc(s.fn)}</td><td>${s.depth}</td><td>${s.reads}</td></tr>`).join('')}</tbody></table></div>` : '';
    return `<p class="note">${num(R.tokens.length - 1)} tokens: <span class="toks" style="display:inline"><span class="k">keyword</span> <span>name</span> <span class="n">number</span> <span class="s">string</span> <span class="d">punctuation</span></span></p><br>
      <div class="toks">${[...byLine].map(([n, ts]) => `<div data-line="${n}"><i>${n}</i>${ts.map(t => `<span class="${cls(t)}">${esc(t.text)}</span>`).join('')}</div>`).join('')}</div>${symbols}`;
  },

  tree() {
    const SKIP = new Set(['kind', 'span', 'nameSpan', 'header', 'sym', 'type', 'hasBreak', 'builtin', 'implicit', 'minOnly']);
    const show = (n, role) => {
      const kids = [], facts = [];
      for (const [k, v] of Object.entries(n)) {
        if (SKIP.has(k) || v === null || v === undefined) continue;
        if (Array.isArray(v)) v.forEach(x => kids.push([k === 'body' || k === 'functions' ? '' : k.replace(/s$/, ''), x]));
        else if (typeof v === 'object') kids.push([k === 'otherwise' ? 'else' : k, v]);
        else if (k !== 'constant' || v) facts.push(k === 'constant' ? 'const' : typeof v === 'string' && n.kind === 'String' ? JSON.stringify(v) : v);
      }
      const label = `${role ? `<u>${esc(role)}: </u>` : ''}<b>${n.kind}</b> ${esc(facts.join(' '))}${n.type && n.kind !== 'Param' ? ` <em>${esc(n.type)}</em>` : ''}${n.implicit ? ' <u>added by the checker</u>' : ''}`;
      const line = `data-line="${n.span.line}"`;
      if (!kids.length) return `<div class="leaf"><span ${line}>${label}</span></div>`;
      return `<details ${['Program', 'Function', 'Block', 'For', 'While', 'If', 'Let', 'Assign', 'Return', 'ExprStmt', 'Binary'].includes(n.kind) ? 'open' : ''}><summary ${line}>${label}</summary>${kids.map(([r, k]) => show(k, r)).join('')}</details>`;
    };
    const f = R.ast.functions.find(f => f.name === S.fn) ?? R.ast.functions[0];
    return f ? `<div class="tree">${show(f)}</div>` : '';
  },

  graph() {
    const ssa = R.steps.find(s => s.id === 'ssa');
    const at = { lowered: R.ir, ssa: ssa ? new Map([...R.ir.keys()].map(k => [k, ssa.functions.get(k)?.after ?? R.ir.get(k)])) : R.ir, opt: R.optimized }[S.irForm];
    const m = S.machine;
    if (m && m.form !== S.irForm) S.machine = null;
    const frame = S.machine?.frame;
    if (frame) S.fn = frame.fn.name;
    const fn = currentFn(at);
    let heat;
    if (S.heat) heat = interpret(at, { maxSteps: 3e6, maxDepth: 2000 }).counts.get(fn.name) ?? new Map();
    const dom = dominators(fn), df = dominanceFrontiers(dom), loops = findLoops(fn, dom);
    const stepper = `<button data-act="step">${S.machine ? 'Step' : 'Step through'}</button><button data-act="block">Next block</button>${S.machine ? '<button data-act="unstep">Stop</button>' : ''}`;
    const registers = frame ? `<h3>Registers in ${esc(fn.name)}${S.machine.frames.length > 1 ? `, call depth ${S.machine.frames.length}` : ''}</h3><p class="m" style="font:13px/22px var(--mono);max-width:none">${
      [...frame.regs].slice(-40).map(([r, v]) => `<span class="reg">%${esc(r)}</span> = ${esc(typeof v === 'object' ? `${fn.types.get(r)} (${v.length})` : format(fn.types.get(r), v))}`).join(' &nbsp; ') || 'none yet'}</p>` : '';
    const machineState = S.machine ? `<p class="note">${S.machine.trap ? `Stopped: ${esc(S.machine.trap.message)}` : S.machine.done ? 'The program has finished.' : `${num(S.machine.steps)} instructions executed.`}</p>${S.machine.output ? `<pre class="console" style="min-height:0;margin-top:8px">${esc(S.machine.output)}</pre>` : ''}` : '';
    return `<div class="bar">${seg('irForm', [['lowered', 'Lowered'], ['ssa', 'SSA'], ['opt', 'Optimized']], S.irForm)}
      <button data-toggle="heat" aria-pressed="${S.heat}">Execution counts</button>${stepper}</div>${machineState}
      ${drawCfg(fn, { heat, now: frame?.block.id, pc: frame ? frame.block.phis.length + frame.ip + 1 : undefined })}
      <p class="note">Green: condition true. Red: false. Dashed blue: back to a loop header.</p>${registers}
      <h3>Dominators and loops</h3><div class="scroll"><table><thead><tr><th>Block</th><th>Immediate dominator</th><th>Dominance frontier</th><th>Loop</th></tr></thead><tbody>${
      dom.order.map(id => `<tr><td class="m">${esc(id)}</td><td class="m">${id === fn.entry ? '' : esc(dom.idom.get(id))}</td><td class="m">${esc([...df.get(id)].join(', '))}</td><td class="m">${loops.filter(l => l.body.has(id)).map(l => (l.header === id ? 'header' : 'in ' + esc(l.header))).join(', ')}</td></tr>`).join('')}</tbody></table></div>`;
  },

  dataflow() {
    const fn = currentFn(R.ir), r = solveDataflow(fn, S.problem);
    S.sweep = Math.min(S.sweep, r.sweeps.length - 1);
    const now = r.sweeps[S.sweep], prev = r.sweeps[S.sweep - 1];
    const v = f => (S.problem === 'liveness' ? '%' + f : f);
    const set = (facts, old) => [...facts].map(f => (old && !old.includes(f) ? `<span class="fresh">${esc(v(f))}</span>` : esc(v(f)))).join(', ') || '∅';
    const done = S.sweep === r.sweeps.length - 1;
    const compact = s => (s.size > 14 ? `${set([...s].slice(0, 14))}, and ${s.size - 14} more` : set(s));
    return `<div class="bar">${seg('problem', Object.entries(DATAFLOW).map(([k, d]) => [k, d.title]), S.problem)}</div>
      <p><b>${r.spec.question}</b> Facts flow ${r.spec.direction}; ${r.spec.meet} where paths meet.</p>
      <p style="font:14px/24px var(--mono)">${r.spec.equations.map(esc).join('<br>')}</p>
      <div class="bar" style="margin-top:12px"><button data-act="sweep-">Back</button><button data-act="sweep+" ${done ? 'disabled' : ''}>Next sweep</button>
        <input type="range" id="sweep" min="0" max="${r.sweeps.length - 1}" value="${S.sweep}" aria-label="Sweep"><output>${S.sweep === 0 ? 'Starting values' : done ? `Sweep ${S.sweep}: nothing changed, so this is the answer` : `Sweep ${S.sweep}: ${now.changed.length} block${now.changed.length === 1 ? '' : 's'} changed`}</output></div>
      <div class="scroll"><table style="min-width:640px"><thead><tr><th>Block</th><th>gen: ${r.spec.gen}</th><th>kill: ${r.spec.kill}</th><th>in</th><th>out</th></tr></thead><tbody>${r.order.map(id => {
        const s = now.state.get(id), p = prev?.state.get(id);
        return `<tr><td class="m">${esc(id)}</td><td class="m">${set(r.gen.get(id))}</td><td class="m">${compact(r.kill.get(id))}</td><td class="m">${set(s.in, p?.in)}</td><td class="m">${set(s.out, p?.out)}</td></tr>`;
      }).join('')}</tbody></table></div><p class="note">Blocks are listed in the order they are visited. Facts new in this sweep are red.</p>
      ${r.labels.size ? `<h3>Definitions</h3><pre class="code">${rows([...r.labels].map(([k, t]) => ({ html: `${k.padEnd(4)} ${tint(t)}` })))}</pre>` : ''}
      <h3>The code</h3>${drawCfg(fn)}`;
  },

  optimizer() {
    const boxes = `<div class="checks">${PASSES.map(p => `<label title="${esc(p.about)}"><input type="checkbox" id="pass-${p.id}" data-pass="${p.id}" ${S.passes.includes(p.id) ? 'checked' : ''}>${p.name}</label>`).join('')}</div>`;
    if (!R.steps.length) return `${boxes}<p class="empty">Every pass is off. Tick some to see them work.</p>`;
    const s = R.steps[S.step], most = Math.max(...R.steps.map(x => x.sizeBefore));
    const names = [...s.functions.keys()];
    const shown = names.includes(S.fn) ? S.fn : names[0];
    const f = shown && s.functions.get(shown);
    const start = [...R.ir.values()].reduce((n, x) => n + countInstrs(x), 0), last = R.steps.at(-1).size;
    const lines = f ? diff(fnLines(f.before), f.after ? fnLines(f.after) : []) : [];
    return `${boxes}
      <div class="hist" role="group" aria-label="Passes by program size">${R.steps.map((x, i) => `<button data-step="${i}" class="${x.changed ? 'did' : ''}" aria-pressed="${i === S.step}" style="height:${(100 * x.size) / most}%" title="${esc(x.name)}: ${x.size} instructions" aria-label="Step ${i + 1}, ${esc(x.name)}"></button>`).join('')}</div>
      <div class="bar"><button data-act="pass-" ${S.step ? '' : 'disabled'}>Back</button><button data-act="pass+" ${S.step < R.steps.length - 1 ? '' : 'disabled'}>Next pass</button><button data-act="play" aria-pressed="${!!timer}">${timer ? 'Pause' : 'Play'}</button>
        <output>Program size: ${start} instructions lowered, ${s.size} after this pass, ${last} at the end</output></div>
      <h2 style="font-size:20px">${s.name}${s.round ? `, round ${s.round}` : ''}</h2><p class="note">${s.about}</p>
      ${names.length > 1 ? `<div class="tabs" style="margin-top:8px">${names.map(n => `<button data-fn="${esc(n)}" aria-pressed="${n === shown}">${esc(n)}</button>`).join('')}</div>` : ''}
      ${f ? `<div class="two wide" style="margin-top:12px"><pre class="code diff">${rows(lines.map(l => ({ ...l, html: tint(l.text) })))}</pre>
        <div><h3 style="margin-top:0">${f.notes.length ? `${f.notes.length} change${f.notes.length === 1 ? '' : 's'} in ${esc(shown)}` : 'No notes'}</h3><ul class="notes">${f.notes.map(n => `<li${n.line ? ` data-line="${n.line}"` : ''}>${tint(n.text)}${n.line ? ` <small>line ${n.line}</small>` : ''}</li>`).join('')}</ul></div></div>`
        : '<p class="empty">This pass found nothing to change here.</p>'}`;
  },

  registers() {
    const a = R.riscv.allocations.get(S.fn) ?? R.riscv.allocations.get('main'), g = a[S.bank];
    const adj = new Map([...g.adj].map(([k, v]) => [k, new Set(v)]));
    const steps = g.steps.filter(s => s.type !== 'coalesce'), merged = g.steps.filter(s => s.type === 'coalesce');
    S.regStep = Math.min(S.regStep, steps.length);
    const state = new Map(), stack = [];
    steps.slice(0, S.regStep).forEach((s, i, all) => {
      const active = i === all.length - 1 && S.regStep < steps.length;
      if (s.type === 'simplify' || s.type === 'maybe-spill') { stack.push(s.node); state.set(s.node, { gone: true, active }); }
      else { stack.pop(); state.set(s.node, s.type === 'spill' ? { spill: true, active } : { color: s.color, active }); }
    });
    const s = steps[S.regStep - 1];
    const name = c => g.registers[c].name;
    const say = !s ? 'Nothing removed yet.' : {
      simplify: `%${s.node} has ${s.degree} neighbour${s.degree === 1 ? '' : 's'}, fewer than ${g.registers.length}, so it can always be coloured later. It goes on the stack.`,
      'maybe-spill': `Every node has ${g.registers.length} or more neighbours. %${s.node} is the cheapest to lose, so it goes on the stack and we hope.`,
      color: `%${s.node} comes off the stack and takes ${s.color !== undefined && name(s.color)}.${g.crossesCall.has(s.node) ? ' It is live across a call, so it needs a register the callee preserves.' : ''}`,
      spill: `%${s.node} finds no free register. It lives on the stack instead.`,
    }[s.type];
    // The layout is quadratic, and hundreds of nodes could not be read anyway.
    const picture = adj.size > 150 ? `<p class="empty">${adj.size} values are too many to draw. The assignment is below.</p>` : drawInterference(adj, g.layout ??= layoutInterference(adj), state);
    const by = new Map();
    for (const v of g.graph.keys()) { const c = g.colorOf(v), k = c === undefined ? 'spilled' : c; (by.get(k) ?? by.set(k, []).get(k)).push(v); }
    return `<div class="bar">${seg('bank', [['ints', 'Integer'], ['floats', 'Float']], S.bank)}<label for="regs">Registers</label><input type="range" id="regs" min="2" max="${INT_POOL.length}" value="${S.regs}"><output>${S.regs}, ${g.spilled.length ? `${g.spilled.length} spilled` : 'none spilled'}</output></div>
      ${adj.size ? `<div class="bar"><button data-act="reg-" ${S.regStep ? '' : 'disabled'}>Back</button><button data-act="reg+" ${S.regStep < steps.length ? '' : 'disabled'}>Next</button><input type="range" id="regstep" min="0" max="${steps.length}" value="${S.regStep}" aria-label="Colouring step"><output>Step ${S.regStep} of ${steps.length}</output></div>
      <p>${S.regStep === steps.length ? `<b>Finished.</b> ` : ''}${esc(say)}</p><br>${picture}
      <p class="note">Joined values are live at the same time. ${stack.length ? `Stack, top first: ${esc(stack.toReversed().slice(0, 12).join(', '))}${stack.length > 12 ? ', …' : ''}` : ''}</p>
      <div class="two"><div><h3>Assignment</h3><table><tbody>${[...by].sort((x, y) => (x[0] === 'spilled') - (y[0] === 'spilled') || x[0] - y[0]).map(([c, vs]) => `<tr><td class="m" style="width:90px">${c === 'spilled' ? 'stack' : `<span style="display:inline-block;width:12px;height:12px;border-radius:3px;background:${PALETTE[c % PALETTE.length]}"></span> ${name(c)}`}</td><td class="m">${vs.map(v => '%' + esc(v)).join(', ')}</td></tr>`).join('')}</tbody></table></div>
      <div><h3>Copies removed by coalescing</h3>${merged.length ? `<ul class="notes">${merged.map(m => `<li>%${esc(m.node)} shares a register with %${esc(m.into)}</li>`).join('')}</ul>` : '<p class="note">None in this function.</p>'}</div></div>` : `<p class="empty">This function has no ${S.bank === 'floats' ? 'float' : 'integer'} values to place.</p>`}`;
  },

  riscv() {
    const start = R.riscv.lines.findIndex(l => l.label === S.fn);
    let lines = R.riscv.lines;
    if (start >= 0) {
      const end = lines.findIndex((l, i) => i > start && l.label && !l.label.startsWith(S.fn + '.'));
      lines = lines.slice(start, end < 0 ? undefined : end);
    }
    const asm = s => esc(s).replace(/^(\s+)(\S+)/, '$1<b>$2</b>').replace(/\b(zero|ra|sp|[ast]\d+|f[ast]\d+)\b/g, '<span class="reg">$1</span>');
    return `<div class="bar"><button data-copy="asm">Copy all</button><output>${lines.filter(l => l.m).length} instructions in this function</output></div>
      <pre class="code">${rows(lines.map(l => ({ html: l.label ? `<span class="lab">${esc(l.label)}:</span>` : asm(formatInstr(l)), line: l.line })))}</pre>`;
  },

  wasm() {
    const w = compile(S.source, { passes: S.passes }).wasm;
    const all = w.text.split('\n');
    const start = all.findIndex(l => l.startsWith(`  (func $${S.fn}`) && !/[\w]/.test(l[`  (func $${S.fn}`.length] ?? ''));
    const text = start < 0 ? all : all.slice(start, all.indexOf('  )', start) + 1);
    const wat = s => esc(s).replace(/\b(block|loop|if|else|end|br_if|br|return|call)\b/, '<span class="kw">$1</span>').replace(/\$[\w.]+/g, '<span class="reg">$&</span>').replace(/ (-?\d[\d.e+-]*)$/, ' <span class="num">$1</span>');
    const hex = [];
    for (let i = 0; i < w.bytes.length; i += 16) {
      const b = [...w.bytes.slice(i, i + 16)];
      hex.push({ html: `<span class="com">${i.toString(16).padStart(4, '0')}</span>  ${b.map(x => x.toString(16).padStart(2, '0')).join(' ').padEnd(47)}  ${esc(b.map(x => (x > 31 && x < 127 ? String.fromCharCode(x) : '·')).join(''))}` });
    }
    return `<div class="bar">${seg('hex', [['false', 'Text'], ['true', 'Bytes']], S.hex)}<button data-copy="wat">Copy all text</button><output>${num(w.bytes.length)} bytes in the whole module</output></div><pre class="code">${rows(S.hex === true || S.hex === 'true' ? hex : text.map(t => ({ html: wat(t) })))}</pre>`;
  },

  output() {
    if (!ranOutput) ranOutput = execute();
    const { result, engine, levels, maxCycles } = ranOutput;
    const chart = (title, key, note) => {
      const max = Math.max(...levels.map(l => l[key]), 1);
      return `<h3>${title}</h3><div class="bars">${levels.map(l => `<span>${l.name}</span><div class="${l.current ? 'cur' : ''}"><i style="width:${(70 * l[key]) / max}%"></i>${num(l[key])}</div>`).join('')}</div>${note ? `<p class="note">${note}</p>` : ''}`;
    };
    const stopped = levels.some(l => l.trap?.code === 5);
    return `<pre class="console">${esc(result.output)}${result.trap ? `<span class="trap">${result.output && !result.output.endsWith('\n') ? '\n' : ''}Runtime error: ${esc(result.trap.message)}</span>` : ''}${!result.output && !result.trap ? 'The program printed nothing.' : ''}</pre>
      <p class="note">${engine === 'wasm' ? `Ran as WebAssembly in ${result.time.toFixed(2)} ms.` : 'This browser blocks WebAssembly here, so the RISC-V simulator ran the program.'}</p>
      ${stopped ? `<p class="note">The simulator stopped at its ${maxCycles / 1e6} million cycle limit, so these figures are partial and cannot be compared.</p>` : ''}
      <div class="two"><div>${chart('Estimated cycles', 'cycles', 'A simple cost model: most instructions 1, memory 2, multiply 3, divide 20, plus 1 for a taken branch.')}</div><div>${chart('Loads and stores', 'memory')}${chart('Instructions executed', 'instrs')}</div></div>`;
  },
};

function execute() {
  let result, engine = 'wasm', printed = 0;
  const write = s => { if ((printed += s.length) > 1e6) throw Object.assign(new Trap(5), { message: 'stopped after printing a million characters' }); };
  try { result = runWasm(R.wasm, { timeLimit: 1500, write }); } catch { engine = 'riscv'; result = simulate(R.riscv, { maxCycles: 1e8 }); }
  if (result.output.length > 1e5) result.output = `${result.output.slice(0, 1e5)}\n… and ${num(result.output.length - 1e5)} more characters\n`;
  // A program that never ends needs no long measurement.
  const maxCycles = result.trap?.code === 5 ? 1e7 : 6e7;
  const measure = riscv => ({ ...simulate(riscv, { maxCycles }), output: null });
  const configs = [['-O0', LEVELS[0]], ['-O1', LEVELS[1]], ['-O2', LEVELS[2]]];
  const same = p => p.length === S.passes.length && p.every(x => S.passes.includes(x));
  const levels = configs.map(([name, p]) => ({ name, current: same(p), ...measure(emitFor(p)) }));
  if (!levels.some(l => l.current)) levels.push({ name: 'Yours', current: true, ...measure(R.riscv) });
  return { result, engine, levels, maxCycles };
}
const emitFor = passes => compile(S.source, { passes, registers: S.regs }).riscv;

// ---- Shell ---------------------------------------------------------------------------------

const PER_FUNCTION = new Set(['tree', 'graph', 'dataflow', 'registers', 'riscv', 'wasm']);
function render() {
  const [title, about] = INFO[S.stage];
  $('title').textContent = title;
  $('about').textContent = about;
  for (const a of document.querySelectorAll('nav a')) a.dataset.stage === S.stage ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current');
  // On a narrow screen the map scrolls sideways; keep the current station in sight.
  const here = STATIONS.find(([id]) => id === S.stage);
  $('map').scrollLeft = here[2] - $('map').clientWidth / 2;
  for (const b of $('level').children) b.setAttribute('aria-pressed', String(LEVELS[b.dataset.level].join() === PASSES.map(p => p.id).filter(p => S.passes.includes(p)).join()));
  const early = S.stage === 'tokens' || (S.stage === 'tree' && R.ast.functions.length);
  const names = !PER_FUNCTION.has(S.stage) || !(R.ok || early) ? [] : S.stage === 'tree' ? R.ast.functions.map(f => f.name)
    : [...(S.stage === 'dataflow' || (S.stage === 'graph' && S.irForm !== 'opt') ? R.ir : R.optimized).keys()];
  if (names.length && !names.includes(S.fn)) S.fn = names.includes('main') ? 'main' : names[0];
  let html;
  if (!R.ok && !early) html = `<p class="empty">Fix the ${R.diagnostics.items.filter(d => d.severity === 'error').length} error(s) listed under the program to see this stage.</p>`;
  else try { html = VIEWS[S.stage](); } catch (e) { console.error(e); html = `<p class="empty">This view failed: ${esc(e.message)}</p>`; }
  $('fns').innerHTML = names.length > 1 ? names.map(n => `<button data-fn="${esc(n)}" aria-pressed="${n === S.fn}">${esc(n)}</button>`).join('') : '';
  const view = $('view'), top = view.scrollTop, used = document.activeElement;
  redraw(view, html, used.type === 'range' && view.contains(used) ? used : null);
  view.scrollTop = top;
  // Redrawing replaces the control in use; give focus back to its successor.
  if (!used.isConnected) {
    const name = used.id ? '#' + CSS.escape(used.id) : [...used.attributes].filter(a => a.name.startsWith('data-')).map(a => `[${a.name}="${CSS.escape(a.value)}"]`).join('');
    if (name) $('stage').querySelector(name)?.focus({ preventScroll: true });
  }
  relight();
}
// A slider has to stay in the page while it is dragged, so everything around it is replaced instead.
function redraw(view, html, keep) {
  const next = document.createElement('div');
  next.innerHTML = html;
  let twin = keep && next.querySelector('#' + keep.id);
  if (!twin) return view.replaceChildren(...next.childNodes);
  keep.max = twin.max;
  keep.value = twin.value;
  for (; keep !== view; keep = keep.parentNode, twin = twin.parentNode) {
    const all = [...twin.parentNode.childNodes], at = all.indexOf(twin);
    for (const old of [...keep.parentNode.childNodes]) if (old !== keep) old.remove();
    keep.before(...all.slice(0, at));
    keep.after(...all.slice(at + 1));
  }
}
function go(stage) { if (location.hash !== '#' + stage) location.hash = stage; else render(); }
function route() {
  const id = location.hash.slice(1) || 'optimizer';
  if (!VIEWS[id]) return;
  if (id !== 'optimizer') stop();
  flush();
  S.stage = id;
  $('view').scrollTop = 0;
  render();
}
function stop() { clearInterval(timer); timer = null; }
function advance(by) {
  // Skip passes that changed nothing.
  let i = S.step + by;
  while (R.steps[i] && !R.steps[i].changed) i += by;
  if (R.steps[i]) { S.step = i; return true; }
  S.step = by > 0 ? R.steps.length - 1 : 0;
  return false;
}
function machineStep(wholeBlock) {
  if (!S.machine) {
    const ssa = R.steps.find(s => s.id === 'ssa');
    const module = S.irForm === 'opt' ? R.optimized : S.irForm === 'ssa' && ssa ? new Map([...R.ir].map(([k, f]) => [k, ssa.functions.get(k)?.after ?? f])) : R.ir;
    S.machine = new Machine(module);
    S.machine.form = S.irForm;
    S.machine.trap = null;
    return;
  }
  const m = S.machine;
  if (m.done || m.trap) { S.machine = null; return; }
  try {
    const block = m.frame.block, depth = m.frames.length;
    do m.step(); while (wholeBlock && !m.done && m.frame.block === block && m.frames.length === depth && m.frame.ip > 0);
  } catch (e) { if (!(e instanceof Trap)) throw e; m.trap = e; }
}

const ACTIONS = {
  'pass+': () => advance(1), 'pass-': () => advance(-1),
  play: () => {
    if (timer) return stop();
    if (S.step >= R.steps.length - 1) S.step = 0;
    timer = setInterval(() => { if (!advance(1)) stop(); render(); }, 1500);
  },
  'sweep+': () => { S.sweep++; }, 'sweep-': () => { S.sweep = Math.max(0, S.sweep - 1); },
  'reg+': () => { S.regStep++; }, 'reg-': () => { S.regStep = Math.max(0, S.regStep - 1); },
  step: () => machineStep(false), block: () => machineStep(true), unstep: () => { S.machine = null; },
};
document.addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  const d = b.dataset;
  if (d.problem) return select(R.diagnostics.items[d.problem].span);
  if (d.level) { S.passes = [...LEVELS[d.level]]; S.step = 0; stop(); recompile(); return; }
  if (b.id === 'run') { recompile(); go('output'); return; }
  flush();
  if (!R.ok && (d.act || d.copy)) return;
  if (d.copy) {
    const text = d.copy === 'asm' ? R.riscv.text : compile(S.source, { passes: S.passes }).wasm.text;
    (navigator.clipboard?.writeText(text) ?? Promise.reject()).then(() => { b.textContent = 'Copied'; }, () => { b.textContent = 'Copy was blocked'; });
    return;
  }
  if (d.act) { if (d.act !== 'play') stop(); ACTIONS[d.act](); }
  else if (d.fn) { S.fn = d.fn; S.machine = null; S.regStep = Infinity; S.sweep = 1; }
  else if (d.step) { stop(); S.step = Number(d.step); }
  else if (d.set) { S[d.set] = d.value; if (d.set === 'bank') S.regStep = Infinity; if (d.set === 'problem') S.sweep = 1; }
  else if (d.toggle) S[d.toggle] = !S[d.toggle];
  else return;
  render();
});
document.addEventListener('input', e => {
  const t = e.target;
  if (t === code) return;
  flush();
  if (t.dataset.pass) {
    S.passes = t.checked ? [...S.passes, t.dataset.pass] : S.passes.filter(p => p !== t.dataset.pass);
    stop(); recompile();
  } else if (t.id === 'sweep') { S.sweep = Number(t.value); render(); }
  else if (t.id === 'regstep') { S.regStep = Number(t.value); render(); }
  else if (t.id === 'regs' && R.ok) { S.regs = Number(t.value); S.regStep = Infinity; R.riscv = emitRiscv(R.optimized, { registers: S.regs }); ranOutput = null; render(); }
  else if (t.id === 'sample') { const s = SAMPLES.find(s => s.id === t.value); if (s) { S.source = code.value = s.source; S.fn = s.id === 'pressure' ? 'mix' : 'main'; S.step = 0; S.regStep = Infinity; stop(); $('editor').scrollTo(0, 0); recompile(); } }
});

// Pointing at a line anywhere lights up everything that came from it.
let lit = null;
function light(line) {
  if (line === lit) return;
  document.querySelectorAll('.on').forEach(e => e.classList.remove('on'));
  lit = line;
  if (line) document.querySelectorAll(`[data-line="${line}"]`).forEach(e => e.classList.add('on'));
}
const relight = () => { const line = lit; lit = null; light(line); };
document.addEventListener('pointerover', e => {
  if (e.target === code) return;
  light(e.target.closest?.('[data-line]')?.dataset.line ?? null);
});
code.addEventListener('pointermove', e => {
  const line = Math.floor((e.clientY - code.getBoundingClientRect().top - 14) / 22) + 1;
  light(line >= 1 && line <= S.source.split('\n').length ? String(line) : null);
});
window.addEventListener('hashchange', route);

// ---- Start -----------------------------------------------------------------------------------

function start(kept = {}) {
  $('sample').innerHTML = '<option value="" hidden>Your program</option>' + SAMPLES.map(s => `<option value="${s.id}">${s.name}</option>`).join('');
  S.source = kept.source ?? store.get('strata.source') ?? S.source;
  if (kept.passes) S.passes = kept.passes;
  code.value = S.source;
  $('sample').value = SAMPLES.find(s => s.source === S.source)?.id ?? '';
  if (VIEWS[location.hash.slice(1)]) S.stage = location.hash.slice(1); else if (kept.stage) S.stage = kept.stage;
  recompile();
  // Open on a pass that shows something.
  if (S.stage === 'optimizer' && !kept.stage) { const i = R.steps?.findIndex(s => s.id === 'combine' && s.changed); if (i > 0) { S.step = i; render(); } }
}
const hot = window.claude?.hot;
hot?.snapshot?.(() => ({ source: S.source, passes: S.passes, stage: S.stage }));
hot?.ready ? hot.ready(start) : start(hot?.data ?? {});
