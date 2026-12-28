// SVG drawings: control-flow graphs (layered layout) and interference graphs.

import { fnLines } from '../src/ir.js';
import { successors, reversePostorder } from '../src/analysis.js';

export const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const CHAR = 7.85, LINE = 19, GAP_X = 36, GAP_Y = 46, MAX = 52;

// Sugiyama-style: rank by longest path, order by barycentre, then relax x positions.
export function drawCfg(fn, { heat, now, pc, title = 'Control-flow graph' } = {}) {
  const order = reversePostorder(fn), index = new Map(order.map((id, i) => [id, i]));
  const lines = new Map(order.map(id => [id, []]));
  for (const l of fnLines(fn)) if (l.block && lines.has(l.block)) lines.get(l.block).push(l);
  const nodes = new Map();
  for (const id of order) {
    const ls = lines.get(id).map(l => ({ ...l, text: clip(l.kind === 'label' ? l.text.slice(0, -1) : l.text.trim()) }));
    const count = heat?.get(id);
    nodes.set(id, { id, lines: ls, count, w: Math.max(...ls.map(l => l.text.length + (l.kind === 'label' && heat ? 12 : 0)), 8) * CHAR + 22, h: ls.length * LINE + 14, rank: 0 });
  }
  const forward = [], back = [];
  for (const id of order) for (const s of successors(fn.blocks.get(id))) (index.get(s) > index.get(id) ? forward : back).push([id, s]);
  for (const id of order) for (const [a, b] of forward) if (a === id) nodes.get(b).rank = Math.max(nodes.get(b).rank, nodes.get(a).rank + 1);

  // Long edges pass through invisible nodes so they route around blocks.
  const routes = [], links = [];
  for (const [a, b] of forward) {
    const path = [a];
    for (let r = nodes.get(a).rank + 1; r < nodes.get(b).rank; r++) {
      const id = `~${a}~${b}~${r}`;
      nodes.set(id, { id, dummy: true, w: 14, h: 0, rank: r });
      path.push(id);
    }
    path.push(b);
    path.slice(1).forEach((n, i) => links.push([path[i], n]));
    routes.push({ a, b, path });
  }
  const ranks = [];
  for (const n of nodes.values()) (ranks[n.rank] ??= []).push(n);
  const up = new Map(), down = new Map();
  for (const [a, b] of links) { (down.get(a) ?? down.set(a, []).get(a)).push(nodes.get(b)); (up.get(b) ?? up.set(b, []).get(b)).push(nodes.get(a)); }
  ranks.forEach(r => r.forEach((n, i) => { n.pos = i; }));
  for (let sweep = 0; sweep < 10; sweep++) {
    const side = sweep % 2 ? down : up;
    for (const r of sweep % 2 ? [...ranks].reverse() : ranks) {
      for (const n of r) { const near = side.get(n.id); n.key = near ? near.reduce((s, m) => s + m.pos / Math.max(1, ranks[m.rank].length - 1 || 1), 0) / near.length : n.pos / Math.max(1, r.length - 1 || 1); }
      r.sort((a, b) => a.key - b.key).forEach((n, i) => { n.pos = i; });
    }
  }
  for (const r of ranks) { let x = 0; for (const n of r) { n.x = x + n.w / 2; x += n.w + GAP_X; } r.forEach(n => { n.x -= x / 2; }); }
  for (let k = 0; k < 24; k++) {
    for (const r of k % 2 ? [...ranks].reverse() : ranks) {
      const want = r.map(n => { const near = [...(up.get(n.id) ?? []), ...(down.get(n.id) ?? [])]; return near.length ? near.reduce((s, m) => s + m.x, 0) / near.length : n.x; });
      let edge = -Infinity;
      r.forEach((n, i) => { n.x = Math.max(want[i], edge + n.w / 2); edge = n.x + n.w / 2 + GAP_X; });
      const drift = r.reduce((s, n, i) => s + want[i] - n.x, 0) / r.length;
      r.forEach(n => { n.x += drift; });
    }
  }
  let y = 16;
  for (const r of ranks) { const h = Math.max(...r.map(n => n.h)); r.forEach(n => { n.y = y; if (n.dummy) n.h = h; }); y += h + GAP_Y; }
  const left = Math.min(...[...nodes.values()].map(n => n.x - n.w / 2)) - 18;
  const right = Math.max(...[...nodes.values()].map(n => n.x + n.w / 2));
  const width = right - left + 24 + back.length * 14, height = y - GAP_Y + 34;
  const X = v => (v - left).toFixed(1);

  const kind = (a, b) => { const t = fn.blocks.get(a).term; return t.then && t.then !== t.else ? (t.then === b ? 'yes' : 'no') : ''; };
  const offset = (a, b) => { const k = kind(a, b); return k === 'yes' ? -12 : k === 'no' ? 12 : 0; };
  let svg = '';
  for (const { a, b, path } of routes) {
    const A = nodes.get(a), k = kind(a, b);
    let x = A.x + offset(a, b), yy = A.y + A.h, d = `M${X(x)} ${yy}`;
    for (const id of path.slice(1)) {
      const n = nodes.get(id), mid = (yy + n.y) / 2;
      d += `C${X(x)} ${mid} ${X(n.x)} ${mid} ${X(n.x)} ${n.y}`;
      if (n.dummy) d += `V${n.y + n.h}`;
      x = n.x; yy = n.y + n.h;
    }
    svg += `<path class="edge ${k}" d="${d}" marker-end="url(#arrow)"/>`;
  }
  back.forEach(([a, b], i) => {
    const A = nodes.get(a), B = nodes.get(b), x = right - left + 14 + i * 14, y1 = A.y + A.h, x1 = X(A.x + (offset(a, b) || 0) + 6);
    svg += `<path class="edge back" d="M${x1} ${y1}v8q0 6 6 6H${x - 6}q6 0 6 -6V${B.y + 20}q0 -6 -6 -6H${X(B.x + B.w / 2 + 2)}" marker-end="url(#arrow)"/>`;
  });
  const hottest = heat ? Math.max(1, ...heat.values()) : 1;
  for (const n of nodes.values()) {
    if (n.dummy) continue;
    const x0 = n.x - left - n.w / 2;
    const warm = heat && n.count ? Math.log(1 + n.count) / Math.log(1 + hottest) : 0;
    svg += `<g class="${n.id === now ? 'now' : ''}" data-block="${esc(n.id)}"><rect class="box" x="${x0}" y="${n.y}" width="${n.w}" height="${n.h}" rx="6"/>` +
      (warm ? `<rect x="${x0}" y="${n.y}" width="${n.w}" height="24" rx="6" fill="var(--l-amber)" opacity="${(0.15 + 0.85 * warm).toFixed(2)}"/>` : '');
    n.lines.forEach((l, i) => {
      const ty = n.y + 18 + i * LINE;
      if (l.line) svg += `<rect class="rowbg${n.id === now && i === pc ? ' pc' : ''}" data-line="${l.line}" x="${x0 + 2}" y="${ty - 14}" width="${n.w - 4}" height="${LINE}"/>`;
      svg += `<text x="${x0 + 11}" y="${ty}" class="${l.kind === 'label' ? 'hd' : ''}" pointer-events="none">${esc(l.text)}</text>`;
      if (l.kind === 'label' && heat) svg += `<text x="${x0 + n.w - 9}" y="${ty}" text-anchor="end" ${warm > 0.3 ? 'style="fill:#111"' : ''}>${(n.count ?? 0).toLocaleString('en')}×</text>`;
    });
    svg += '</g>';
  }
  return `<div class="graph"><svg width="${Math.ceil(width)}" height="${Math.ceil(height)}" role="img" aria-label="${esc(title)}">
    <defs><marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5" markerHeight="5" orient="auto"><path d="M0 0L8 4L0 8z" fill="context-stroke"/></marker></defs>${svg}</svg></div>`;
}
const clip = s => (s.length > MAX ? s.slice(0, MAX - 1) + '…' : s);

export const PALETTE = ['#e6261f', '#0a5cff', '#ffb400', '#00a05a', '#8b3dff', '#ff7ab6', '#00a7b5', '#8a5a2b', '#9fcf00', '#ff7a1a', '#5b6b8c', '#b5005f', '#4cc3ff', '#c9b37e', '#2f7d6d'];
const darkText = new Set(['#ffb400', '#00a05a', '#00a7b5', '#9fcf00', '#ff7ab6', '#4cc3ff', '#c9b37e', '#ff7a1a']);

const pillWidth = id => Math.max(38, id.length * 8 + 22);

// Deterministic spring layout, started from a circle. A pull toward the centre
// keeps unconnected parts of the graph from drifting to the edges.
export function layoutInterference(adj) {
  const ids = [...adj.keys()], n = ids.length;
  const at = new Map(ids.map((id, i) => [id, { x: 220 * Math.cos((2 * Math.PI * i) / n), y: 150 * Math.sin((2 * Math.PI * i) / n) }]));
  const ideal = 84, rounds = 300, pull = 0.12 + n * 0.022;
  for (let k = 0; k < rounds; k++) {
    const move = new Map(ids.map(id => [id, { x: 0, y: 0 }])), heat = 14 * (1 - k / rounds) + 0.3;
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      const a = at.get(ids[i]), b = at.get(ids[j]);
      const dx = a.x - b.x || 0.1, dy = (a.y - b.y || 0.1) * 1.5, d = Math.hypot(dx, dy); // pills are wide, so x needs more room
      let f = (ideal * ideal) / d;
      if (adj.get(ids[i]).has(ids[j])) f -= (d * d) / ideal / (1 + Math.min(adj.get(ids[i]).size, adj.get(ids[j]).size) / 3);
      const mx = (dx / d) * f, my = (dy / d) * f, p = move.get(ids[i]), q = move.get(ids[j]);
      p.x += mx; p.y += my; q.x -= mx; q.y -= my;
    }
    for (const id of ids) {
      const p = at.get(id), m = move.get(id);
      m.x -= p.x * pull; m.y -= p.y * pull * 2.2;
      const d = Math.hypot(m.x, m.y) || 1, s = Math.min(d, heat) / d;
      p.x += m.x * s; p.y += m.y * s;
    }
  }
  // Finally push apart any pills that still overlap.
  for (let k = 0; k < 80; k++) for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    const a = at.get(ids[i]), b = at.get(ids[j]);
    const dx = a.x - b.x, dy = a.y - b.y, x = (pillWidth(ids[i]) + pillWidth(ids[j])) / 2 + 8 - Math.abs(dx), y = 38 - Math.abs(dy);
    if (x <= 0 || y <= 0) continue;
    if (y < x) { const s = dy < 0 ? -y / 2 : y / 2; a.y += s; b.y -= s; } else { const s = dx < 0 ? -x / 2 : x / 2; a.x += s; b.x -= s; }
  }
  const all = [...at.values()], left = Math.min(...all.map(p => p.x)) - 60, top = Math.min(...all.map(p => p.y)) - 34;
  for (const p of all) { p.x -= left; p.y -= top; }
  return { at, W: Math.ceil(Math.max(...all.map(p => p.x)) + 60), H: Math.ceil(Math.max(...all.map(p => p.y)) + 34) };
}
// `state`: node -> { color?, gone?, spill?, active? }
export function drawInterference(adj, { at, W, H }, state) {
  let svg = '';
  for (const [a, ns] of adj) for (const b of ns) {
    if (a >= b) continue;
    const p = at.get(a), q = at.get(b), dim = state.get(a)?.gone || state.get(b)?.gone;
    svg += `<path class="edge" d="M${p.x} ${p.y}L${q.x} ${q.y}" opacity="${dim ? 0.12 : 0.6}"/>`;
  }
  for (const id of adj.keys()) {
    const p = at.get(id), s = state.get(id) ?? {}, w = pillWidth(id);
    const fill = s.spill ? 'var(--bg)' : s.color !== undefined ? PALETTE[s.color % PALETTE.length] : 'var(--bg)';
    const ink = s.color !== undefined ? (darkText.has(fill) ? '#111' : '#fff') : 'var(--ink)';
    svg += `<g opacity="${s.gone ? 0.35 : 1}"><rect x="${p.x - w / 2}" y="${p.y - 15}" width="${w}" height="30" rx="15" fill="${fill}" stroke="${s.spill ? 'var(--l-red)' : 'var(--ink)'}" stroke-width="1.5" ${s.spill ? 'stroke-dasharray="5 4"' : ''}/>
      ${s.active ? `<rect x="${p.x - w / 2 - 5}" y="${p.y - 20}" width="${w + 10}" height="40" rx="20" fill="none" stroke="var(--l-blue)" stroke-width="3"/>` : ''}
      <text x="${p.x}" y="${p.y + 4.5}" text-anchor="middle" style="fill:${ink}">${esc(id)}</text></g>`;
  }
  return `<div class="graph"><svg class="fit" viewBox="0 0 ${W} ${H}" width="${W}" role="img" aria-label="Interference graph">${svg}</svg></div>`;
}
