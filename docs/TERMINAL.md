# The terminal app

Every stage of the [visualizer](VISUALIZER.md), without a browser. Start it with the one-line command in the [README](../README.md#run-it-without-installing-anything), with `sh run.sh` or `.\run.ps1` in a copy of the project, or with `npm run tui`.

![The terminal app: the program on the left, one optimizer pass on the right](images/terminal.png)

The program is on the left and the current stage on the right. The yellow bar marks one source line and everything that came from it. In a window narrower than 90 columns you see one side at a time.

**Nothing is saved unless you press `Ctrl+S`.** Otherwise the program you type is gone when you quit.

## Keys

| Key | What it does |
|---|---|
| `1` to `9` | go to a stage |
| `Tab` | edit the program; `Esc` or `Tab` comes back |
| `←` `→` | previous or next optimizer pass, data-flow sweep or register step |
| `Space` | play the optimizer passes |
| `v` | other form: lowered, SSA or optimized; data-flow problem; integer or float; text or bytes |
| `f` `F` | next or previous function |
| `o` | next optimization level |
| `t` | turn passes on or off |
| `-` `+` | fewer or more registers |
| `c` | execution counts in the flow graph |
| `s` `b` `x` | in the flow graph: one instruction, one block, stop |
| `[` `]` | move the marked source line |
| `↑` `↓` `PgUp` `PgDn`, `Shift`+`←` `→` | scroll |
| `p` | choose an example program |
| `r`, or `Ctrl+R` while editing | run and compare the levels |
| `Ctrl+S` | save the program to a file |
| `?` | help, including where the app is running from |
| `q`, or `Ctrl+C` anywhere | quit |

While editing, `Ctrl+Z` undoes. To open your own file, use `sh run.sh tui program.strata`. It changes only if you save over it.

`Ctrl+S` asks for a name and writes that one file, in the folder where you started Strata unless you give another. If the file exists, it asks before replacing it. A file you saved in the same run is replaced without asking.

## What the launcher does

1. **Looks for Node.js 22 or newer.** If you have it, that one is used.
2. **Otherwise downloads the official Node.js** from nodejs.org for your system, about 30 MB (55 MB without `xz`). It checks the file against the published SHA-256 and unpacks only the program itself, about 120 MB. There is no npm.
3. **Downloads Strata**, one file of about 210 KB, unless you started it from a copy of the project. The launcher of a release knows the SHA-256 of that file and stops if it differs.
4. **Starts the app**, and deletes its folder when the app ends.

Everything is in one folder named `strata.` and some random characters, in the system's temporary directory. Only you can read it on Linux and macOS. The launcher uses no package manager and no administrator rights. It does not change `PATH`, the registry or any settings.

What can remain:

- If the launcher itself is killed, or on Windows if you close the window instead of quitting, the folder stays. The next run deletes it.
- Your shell may keep the command in its history.
- Files you saved with `Ctrl+S` stay, of course.

## Other uses

Any command of `bin/strata.js` works the same way:

```bash
sh run.sh run examples/tour.strata
```

A release also holds `strata.mjs`, the command line and the terminal app in one file. With Node.js 22 or newer, `node strata.mjs` is all you need.

Two environment variables change the launcher: `STRATA_REF` runs the source of a branch instead of a release, and `STRATA_RUNTIME=portable` ignores the installed Node.js.

## Limits

- Alpine Linux needs `apk add libstdc++` for the portable Node.js.
- There is no portable Node.js for the BSDs or for 32-bit systems other than ARMv7. Install Node.js there.
- Portable Node.js 24 needs a reasonably recent system, such as macOS 13.5 or a Linux with glibc 2.28.
