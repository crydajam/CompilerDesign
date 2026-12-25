// Errors and warnings, shared by every front-end stage.

export class Diagnostics {
  constructor(source) {
    this.source = source;
    this.items = [];
  }
  add(severity, stage, message, span, hint) {
    // One report per position keeps a single mistake from producing a cascade.
    if (this.items.some(d => d.severity === severity && d.span.start === span.start)) return;
    this.items.push({ severity, stage, message, span, hint });
  }
  error(stage, message, span, hint) { this.add('error', stage, message, span, hint); }
  warn(stage, message, span, hint) { this.add('warning', stage, message, span, hint); }
  get hasErrors() { return this.items.some(d => d.severity === 'error'); }

  format(file = 'input') {
    const lines = this.source.split('\n');
    return this.items.map(d => {
      const { line, col, start, end } = d.span;
      const text = lines[line - 1] ?? '';
      const width = Math.max(1, Math.min(end - start, text.length - col + 1));
      const gutter = String(line).length;
      const pad = ' '.repeat(gutter);
      return `${d.severity}: ${d.message}\n${pad}--> ${file}:${line}:${col}\n${pad} |\n${line} | ${text}\n` +
        `${pad} | ${' '.repeat(col - 1)}${'^'.repeat(width)}` + (d.hint ? `\n${pad} = help: ${d.hint}` : '');
    }).join('\n\n');
  }
}

export const joinSpan = (a, b) => ({ start: a.start, end: b.end, line: a.line, col: a.col });

// Closest known name by edit distance, for "did you mean" hints.
export function suggest(name, candidates) {
  let best = null, bestDistance = Math.max(1, Math.floor(name.length / 3)) + 1;
  for (const c of candidates) {
    const d = editDistance(name, c);
    if (d < bestDistance) { best = c; bestDistance = d; }
  }
  return best && `did you mean '${best}'?`;
}

function editDistance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length];
}
