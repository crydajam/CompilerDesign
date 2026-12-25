// Writes the visualizer's sample programs to examples/, so the command line has
// the same ones. src/samples.js is the original; a test checks they match.
import { writeFileSync } from 'node:fs';
import { SAMPLES } from '../src/samples.js';

for (const s of SAMPLES) writeFileSync(new URL(`../examples/${s.id}.strata`, import.meta.url), s.source);
console.log(`Wrote ${SAMPLES.length} programs to examples/`);
