# Example programs

Run one with `node bin/strata.js run examples/NAME.strata`, or choose it from the Program menu in the visualizer.

| File | Program | Good for showing |
|---|---|---|
| `tour.strata` | Small program with waste in every form | all optimizer passes; the visualizer opens with it |
| `mandelbrot.strata` | Mandelbrot set as text | float arithmetic, inlining |
| `sieve.strata` | Prime sieve | nested loops, bounds checks |
| `matrix.strata` | Matrix multiply | arrays of arrays |
| `quicksort.strata` | Quicksort | recursion, tail calls, load elimination |
| `queens.strata` | N queens with bit masks | recursion the optimizer can barely improve |
| `pressure.strata` | Many values live at once | register allocation and spilling |
| `life.strata` | Game of life | function calls inside loops |
| `errors.strata` | Does not compile, on purpose | error messages |

These files are generated from `src/samples.js`. Edit that file, then run `npm run examples`.
