#!/usr/bin/env python3
"""Checks the RISC-V backend without trusting src/riscv.js's own simulator.

Each program is compiled by strata, assembled by clang, linked by ld.lld and run
in Unicorn (QEMU's RISC-V core). The output and any runtime error must equal what
the IR interpreter gives.

  pip install unicorn
  python3 tools/verify_riscv.py [-v] [file.strata ...]     (default: examples/)
"""

import os, re, struct, subprocess, sys, tempfile
from concurrent.futures import ProcessPoolExecutor
from decimal import Decimal
from pathlib import Path

from unicorn import Uc, UcError, UC_ARCH_RISCV, UC_MODE_RISCV32, UC_HOOK_INTR, UC_PROT_ALL, UC_PROT_READ
from unicorn import riscv_const as R

ROOT = Path(__file__).resolve().parent.parent
CONFIGS = [(level, regs) for level in ('-O0', '-O2') for regs in ('--regs=15', '--regs=2')]
TEXT, HEAP, STACK = 0x00010000, 0x10000000, 0x7ff00000
HEAP_LIMIT, STACK_SIZE = 64 << 20, 1 << 20
TRAPS = {1: 'division by zero', 2: 'array index out of bounds', 3: 'array size is negative', 4: 'out of memory'}
SAVED = [getattr(R, f'UC_RISCV_REG_S{n}') for n in range(12)]
FSAVED = [getattr(R, f'UC_RISCV_REG_FS{n}') for n in range(12)]


def format_float(v):
    """JavaScript's String(v), with '.0' after whole numbers (formatFloat in src/ir.js)."""
    if v != v: return 'nan'
    if v in (float('inf'), float('-inf')): return 'inf' if v > 0 else '-inf'
    if v == 0: return '-0.0' if str(v)[0] == '-' else '0.0'
    sign, digits, exponent = Decimal(repr(v)).normalize().as_tuple()
    digits, minus = ''.join(map(str, digits)), '-' if sign else ''
    point = len(digits) + exponent  # the value is 0.digits * 10^point
    if -6 < point <= 21:
        if exponent >= 0: return f'{minus}{digits}{"0" * exponent}.0'
        if point > 0: return f'{minus}{digits[:point]}.{digits[point:]}'
        return f'{minus}0.{"0" * -point}{digits}'
    fraction = '.' + digits[1:] if len(digits) > 1 else ''
    return f'{minus}{digits[0]}{fraction}e{point - 1:+d}'


def sh(*command):
    p = subprocess.run(command, capture_output=True, cwd=ROOT)
    return p.returncode, p.stdout, p.stderr.decode()


def build(assembly, folder):
    """Assembles and links; returns (entry, [(address, bytes, memory size)])."""
    source, obj, elf = (os.path.join(folder, n) for n in ('a.s', 'a.o', 'a.elf'))
    Path(source).write_bytes(assembly)
    for command in (['clang', '--target=riscv32', '-march=rv32imd', '-mabi=ilp32d', '-c', source, '-o', obj],
                    ['ld.lld', '-m', 'elf32lriscv', '--image-base', hex(TEXT), obj, '-o', elf]):
        code, _, err = sh(*command)
        if code: raise RuntimeError(f'{command[0]}: {err.strip()[:600]}')
    image = Path(elf).read_bytes()
    entry, table = struct.unpack_from('<II', image, 24)
    size, count = struct.unpack_from('<HH', image, 42)
    segments = []
    for n in range(count):
        kind, offset, address, _, filesize, memsize = struct.unpack_from('<6I', image, table + n * size)
        if kind == 1: segments.append((address, image[offset:offset + filesize], memsize))
    return entry, segments


def execute(entry, segments):
    """Runs the program; returns (output, runtime error or None)."""
    uc = Uc(UC_ARCH_RISCV, UC_MODE_RISCV32)
    uc.mem_map(0, 0x1000, UC_PROT_READ)  # an array that was never assigned is address 0, length 0
    end = max(a + m for a, _, m in segments)
    uc.mem_map(TEXT, (end - TEXT + 0xfff) & ~0xfff, UC_PROT_ALL)
    for address, data, _ in segments: uc.mem_write(address, data)
    uc.mem_map(HEAP, HEAP_LIMIT)
    uc.mem_map(STACK - STACK_SIZE, STACK_SIZE)
    uc.reg_write(R.UC_RISCV_REG_MSTATUS, 0x6000)  # FS = dirty: floating point on
    uc.reg_write(R.UC_RISCV_REG_SP, STACK)
    for n, r in enumerate(SAVED): uc.reg_write(r, 0x5a5a0000 + n)
    for n, r in enumerate(FSAVED): uc.reg_write(r, 0x4059000000000000 + n)
    out, state = [], {'heap': HEAP, 'error': None, 'done': False}
    A0, A1, A2, A7, FA0 = (getattr(R, f'UC_RISCV_REG_{n}') for n in ('A0', 'A1', 'A2', 'A7', 'FA0'))

    def stop(error=None):
        state.update(error=error, done=True)
        uc.emu_stop()

    def ecall(uc, cause, _):
        if cause != 8: return stop(f'machine exception {cause}')
        if uc.reg_read(R.UC_RISCV_REG_SP) & 15: return stop('ABI: the stack is not 16-byte aligned')
        number, a0 = uc.reg_read(A7), uc.reg_read(A0)
        if number == 1: out.append(str(a0 - (a0 >> 31 << 32)))
        elif number == 3: out.append(format_float(struct.unpack('<d', struct.pack('<Q', uc.reg_read(FA0)))[0]))
        elif number == 4:
            text = b''
            while b'\0' not in text: text += bytes(uc.mem_read(a0 + len(text), min(64, 0x1000 - (a0 + len(text) & 0xfff))))
            out.append(text[:text.index(b'\0')].decode())
        elif number == 9:
            state['heap'] += a0
            if state['heap'] > HEAP + HEAP_LIMIT: return stop(f'{TRAPS[4]} at line {uc.reg_read(A2)}')
            uc.reg_write(A0, state['heap'] - a0)
        elif number == 10:
            lost = [f's{n}' for n, r in enumerate(SAVED) if uc.reg_read(r) != 0x5a5a0000 + n]
            lost += [f'fs{n}' for n, r in enumerate(FSAVED) if uc.reg_read(r) != 0x4059000000000000 + n]
            if uc.reg_read(R.UC_RISCV_REG_SP) != STACK: lost.append('sp')
            stop('ABI: not restored: ' + ' '.join(lost) if lost else None)
        elif number == 11: out.append(chr(a0 & 0xff))
        elif number == 93: stop(f'{TRAPS.get(a0, a0)} at line {uc.reg_read(A1)}')
        else: stop(f'unknown system call {number}')

    uc.hook_add(UC_HOOK_INTR, ecall)
    try: uc.emu_start(entry, 0xffffffff)
    except UcError as e:
        if not state['done']:
            sp = uc.reg_read(R.UC_RISCV_REG_SP)
            state['error'] = 'stack overflow' if sp < STACK - STACK_SIZE + 4096 else f'{e} at pc={uc.reg_read(R.UC_RISCV_REG_PC):#x}'
    return ''.join(out), state['error']


def check(job):
    """Returns None when the program agrees with the interpreter, else what differs."""
    file, level, regs = job
    code, assembly, err = sh('node', 'bin/strata.js', 'asm', file, level, regs)
    if code: return f'does not compile: {err.strip()[:300]}'
    _, expected, err = sh('node', 'bin/strata.js', 'run', file, '--via=ir', level, regs)
    error = re.search(r'^runtime error: (.*)$', err, re.M)
    expected, error = expected.decode(), error and error[1]
    try:
        with tempfile.TemporaryDirectory() as folder: output, got = execute(*build(assembly, folder))
    except RuntimeError as e: return str(e)
    if got != error: return f'runtime error is {got!r}, expected {error!r}'
    if output == expected: return None
    pairs = zip((output + '\n<end>').split('\n'), (expected + '\n<end>').split('\n'))
    line, (a, b) = next((n, p) for n, p in enumerate(pairs, 1) if p[0] != p[1])
    return f'output line {line} is {a!r}, expected {b!r}'


def main():
    args = sys.argv[1:]
    files = [os.path.abspath(a) for a in args if not a.startswith('-')]
    files = files or sorted(str(p) for p in (ROOT / 'examples').glob('*.strata') if p.name != 'errors.strata')
    jobs = [(f, *c) for f in files for c in CONFIGS]
    failed = 0
    with ProcessPoolExecutor() as pool:
        for (file, *config), problem in zip(jobs, pool.map(check, jobs)):
            failed += problem is not None
            if problem or '-v' in args: print(f'{"FAIL" if problem else "ok  "} {Path(file).name} {" ".join(config)}{": " + problem if problem else ""}')
    print(f'{len(jobs) - failed} of {len(jobs)} runs match the interpreter ({len(files)} programs)')
    sys.exit(failed > 0)


if __name__ == '__main__': main()
