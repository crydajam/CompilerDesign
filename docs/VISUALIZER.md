# A tour of the visualizer

Open [the website](https://crydajam.github.io/CompilerDesign/), or run `npm start` and open http://localhost:8080. The compiler runs in your browser, so the program you type is not sent anywhere. The program is on the left. The map at the top is the compiler: each station shows one stage of the same program.

Three things work everywhere:

- **Point at a source line** to highlight the tokens, instructions and notes that came from it. It works in the other direction too.
- **Change the level** with `-O0`, `-O1` and `-O2`. Level 0 skips the optimizer.
- **Edit the program.** Every stage updates as you type. Errors appear under the program; click one to jump to it. Ctrl+Enter (Cmd+Enter on a Mac) compiles and runs.

Your program is remembered in this browser. The address ends in the stage name, such as `#registers`, so you can bookmark a stage.

## Tokens and syntax tree

**Tokens** shows how the lexer cut up each line, and the symbol table built by the checker. **Syntax tree** shows the structure with the type of every expression. Nodes marked "added by the checker" are automatic `int` to `float` conversions.

## Flow graph

![The flow graph of quicksort's main function with execution counts](images/graph.png)

Each box is a basic block. Green edges are taken when the condition is true, red when it is false. Dashed blue edges go back to a loop header.

- **Lowered, SSA, Optimized** shows the graph at three points in the pipeline.
- **Execution counts** runs the program and shades each block by how often it was entered.
- **Step through** runs one instruction at a time and shows the registers. **Next block** runs to the end of the block.

The table below the graph lists dominators, dominance frontiers and loops.

## Data flow

![Live variables after the first sweep on the prime sieve](images/dataflow.png)

Choose live variables, reaching definitions or available expressions. Move through the sweeps to watch the sets change. New facts are blue. The analysis is finished when a sweep changes nothing.

This stage uses the lowered code, before SSA, because that is where these problems are interesting.

## Optimizer

![One optimizer step with a before and after comparison and the reason for each change](images/optimizer.png)

Each bar is one run of one pass, and its height is the size of the program afterwards. Blue is the current step. Dark grey passes changed something, light grey ones did not. The comparison shows removed and added instructions. The list beside it gives the reason for each change.

Clear a check box to turn a pass off and see what the others can no longer do. A good experiment: turn off *Constant propagation* or *Inlining* in the Optimizer tour.

## Registers

![Interference graph with six registers and four spilled values](images/registers.png)

Two values are joined when both are live at the same time, so they cannot share a register. Colours are registers, and a blue ring marks the node of the current step. Dashed nodes found no free register and live on the stack.

- Lower the **Registers** slider to force spills. *Register pressure* is made for this.
- Use the second slider, or **Back** and **Next**, to replay the algorithm: nodes go onto a stack, then come off and take a colour.

The drawing is skipped for functions with more than 150 values.

## RISC-V and WebAssembly

**RISC-V** shows the assembly for the registers you chose. **WebAssembly** shows the text format and the encoded bytes. Both have a copy button.

## Run

![Mandelbrot output and the comparison of levels](images/run.png)

The program runs as WebAssembly in the browser. A RISC-V simulator then measures it at each level; the level you chose is blue. The cycle counts come from a simple cost model, so use them to compare levels, not to predict real hardware.

A program that never ends is stopped after a few seconds.
