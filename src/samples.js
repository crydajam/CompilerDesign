// Example programs. The first is the tour the visualiser opens with.
export const SAMPLES = [
  { id: 'tour', name: 'Optimizer tour', source: `// Every optimisation finds something to do here.
fn square(x: int): int {
  return x * x;
}

fn sumTo(n: int, acc: int): int {
  if (n == 0) { return acc; }
  return sumTo(n - 1, acc + n);     // tail call
}

fn main() {
  const size = 4 * 16;              // constant
  const debug = false;
  let data = new int[size];

  for (let i = 0; i < len(data); i++) {
    let scale = square(size) / 8;   // same every time round
    data[i] = i * scale + i * scale;
    if (debug) { print("never", i); }
  }

  let total = 0;
  for (let i = 0; i < len(data); i++) {
    total += data[i] % 1000;
  }
  print("total", total);
  print("sum to 1000 is", sumTo(1000, 0));
}
` },
  { id: 'mandelbrot', name: 'Mandelbrot', source: `// Draws the Mandelbrot set in text.
fn escape(cr: float, ci: float, limit: int): int {
  let x = 0.0;
  let y = 0.0;
  let n = 0;
  while (n < limit && x * x + y * y <= 4.0) {
    let next = x * x - y * y + cr;
    y = 2.0 * x * y + ci;
    x = next;
    n++;
  }
  return n;
}

fn shade(n: int): int {
  if (n >= 200) { return '#'; }
  if (n > 24) { return '+'; }
  if (n > 9) { return ':'; }
  if (n > 5) { return '.'; }
  return ' ';
}

fn main() {
  for (let row = 0; row < 24; row++) {
    for (let col = 0; col < 64; col++) {
      let cr = col / 24.0 - 2.0;
      let ci = row / 10.0 - 1.15;
      putc(shade(escape(cr, ci, 200)));
    }
    putc('\\n');
  }
}
` },
  { id: 'sieve', name: 'Prime sieve', source: `// Counts primes below a limit with the sieve of Eratosthenes.
fn main() {
  const limit = 200000;
  let composite = new bool[limit];
  let count = 0;
  for (let i = 2; i < limit; i++) {
    if (composite[i]) { continue; }
    count++;
    if (count <= 10) { write(i, " "); }
    if (i > limit / i) { continue; }
    for (let j = i * i; j < limit; j += i) {
      composite[j] = true;
    }
  }
  print();
  print(count, "primes below", limit);
}
` },
  { id: 'matrix', name: 'Matrix multiply', source: `// Multiplies two matrices stored as arrays of rows.
fn matrix(n: int, seed: int): float[][] {
  let m = new float[][n];
  for (let i = 0; i < n; i++) {
    m[i] = new float[n];
    for (let j = 0; j < n; j++) {
      m[i][j] = float((i * seed + j) % 7) / 2.0;
    }
  }
  return m;
}

fn multiply(a: float[][], b: float[][], n: int): float[][] {
  let c = new float[][n];
  for (let i = 0; i < n; i++) {
    c[i] = new float[n];
    for (let j = 0; j < n; j++) {
      let sum = 0.0;
      for (let k = 0; k < n; k++) {
        sum += a[i][k] * b[k][j];
      }
      c[i][j] = sum;
    }
  }
  return c;
}

fn main() {
  const n = 40;
  let c = multiply(matrix(n, 3), matrix(n, 5), n);
  let trace = 0.0;
  for (let i = 0; i < n; i++) { trace += c[i][i]; }
  print("trace", trace);
}
` },
  { id: 'quicksort', name: 'Quicksort', source: `// Sorts pseudo-random numbers in place.
fn sort(a: int[], low: int, high: int) {
  if (low >= high) { return; }
  let pivot = a[(low + high) / 2];
  let i = low;
  let j = high;
  while (i <= j) {
    while (a[i] < pivot) { i++; }
    while (a[j] > pivot) { j--; }
    if (i <= j) {
      let t = a[i];
      a[i] = a[j];
      a[j] = t;
      i++;
      j--;
    }
  }
  sort(a, low, j);
  sort(a, i, high);
}

fn main() {
  const n = 5000;
  let a = new int[n];
  let seed = 42;
  for (let i = 0; i < n; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    a[i] = seed % 100000;
  }
  sort(a, 0, n - 1);
  let sorted = true;
  for (let i = 1; i < n; i++) {
    if (a[i - 1] > a[i]) { sorted = false; }
  }
  print("smallest", a[0], "largest", a[n - 1]);
  print("sorted?", sorted);
}
` },
  { id: 'queens', name: 'N queens', source: `// Counts the ways to place n queens, using bit masks.
fn place(all: int, cols: int, left: int, right: int): int {
  if (cols == all) { return 1; }
  let count = 0;
  let free = all & ~(cols | left | right);
  while (free != 0) {
    let bit = free & -free;
    free ^= bit;
    count += place(all, cols | bit, (left | bit) << 1, (right | bit) >> 1);
  }
  return count;
}

fn main() {
  for (let n = 1; n <= 8; n++) {
    print(n, "queens:", place((1 << n) - 1, 0, 0, 0));
  }
}
` },
  { id: 'pressure', name: 'Register pressure', source: `// Many values live at once. Lower the register count to force spills.
fn mix(a: int, b: int, c: int, d: int): int {
  let p = a * b + c;
  let q = b * c + d;
  let r = c * d + a;
  let s = d * a + b;
  let t = p ^ q;
  let u = q ^ r;
  let v = r ^ s;
  let w = s ^ p;
  for (let i = 0; i < 100; i++) {
    let old = t;
    t = u + p;
    u = v + q;
    v = w + r;
    w = old + s;
  }
  return p + q * 3 + r * 5 + s * 7 + (t ^ u ^ v ^ w);
}

fn main() {
  print(mix(3, 5, 7, 11));
  print(mix(2, 4, 6, 8));
}
` },
  { id: 'life', name: 'Game of life', source: `// A glider crossing a small wrapped grid.
fn wrap(v: int, n: int): int {
  return (v + n) % n;
}

fn step(cells: bool[], w: int, h: int): bool[] {
  let next = new bool[w * h];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let around = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx == 0 && dy == 0) { continue; }
          around += int(cells[wrap(y + dy, h) * w + wrap(x + dx, w)]);
        }
      }
      next[y * w + x] = around == 3 || (around == 2 && cells[y * w + x]);
    }
  }
  return next;
}

fn main() {
  const w = 16;
  const h = 8;
  let cells = new bool[w * h];
  cells[1] = true;
  cells[w + 2] = true;
  cells[2 * w] = true;
  cells[2 * w + 1] = true;
  cells[2 * w + 2] = true;
  for (let g = 0; g < 12; g++) { cells = step(cells, w, h); }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (cells[y * w + x]) { write("[]"); } else { write(" ."); }
    }
    print();
  }
}
` },
  { id: 'errors', name: 'Error messages', source: `// This one does not compile, on purpose.
fn average(values: int[]): float {
  let total = 0;
  for (let i = 0; i < len(values); i++) {
    total += values[i];
  }
  return totl / len(values);
}

fn main() {
  let scores = [90, 72, 85];
  let best: int = 97.5;
  const limit = 3;
  limit = 4;
  print(average(scores, 3));
  if (scores) { print("done"); }
}
` },
];
