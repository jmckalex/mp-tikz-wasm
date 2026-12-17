#!/usr/bin/env python3
"""native-compiles.py — read the compile commands out of a native build log.

    native-compiles.py LOG STARTDIR OUT.json [SRCROOT...]

LOG is the output of `make V=1` (or ICU's `make -n VERBOSE=1`) run in STARTDIR.
Every C or C++ compile command in it becomes one entry of OUT.json:

    {"src": absolute source, "lang": "c" | "c++", "obj": object file name,
     "flags": [the flags emcc needs]}

Relative -I paths and the source are made absolute against the directory the
command ran in, which is followed through make's "Entering directory" lines.
Dropped, because they belong to the native build and not to the sources:
dependency tracking (-MT -MF -MD -MP -MMD), -c and -o, -g, -O2, warnings (-W*),
-std=gnu17 (native-texlive.sh; emcc's own default is the same) and -fPIC/-DPIC.
-std=gnu++17 is kept. Of libtool's two lines per compile only the command it
runs is read. A make recipe that tests where a source lives
(`test -f 'x.c' || echo 'dir/'`x.c) is resolved the same way make resolved it.
"""
import json, os, re, shlex, sys

log, start, out = sys.argv[1:4]
roots = sys.argv[4:]
COMPILERS = ('gcc', 'g++', 'cc', 'c++', 'clang', 'clang++')
SRC = re.compile(r'\.(c|cc|cpp|cxx)$')
DROP = {'-MD', '-MP', '-MMD', '-c', '-g', '-O2', '-std=gnu17', '-fPIC', '-DPIC', 'SRCPLACEHOLDER'}
ENTER = re.compile(r"make(?:\[\d+\])?: Entering directory [`'](.*)'")
LEAVE = re.compile(r"make(?:\[\d+\])?: Leaving directory [`'](.*)'")

dirs = [os.path.abspath(start)]
entries = []
for line in open(log, errors='replace'):
    m = ENTER.search(line)
    if m: dirs.append(m.group(1)); continue
    m = LEAVE.search(line)
    if m:
        if len(dirs) > 1: dirs.pop()
        continue
    if ' -c ' not in line: continue
    # libtool echoes its wrapper (`/bin/sh ./libtool --mode=compile gcc ...`) and
    # then the command it runs (`libtool: compile:  gcc ...`); keep the second
    if '--mode=compile' in line: continue
    # a command may follow a shell prefix (depbase=...; or a tab) on the same line
    m = re.search(r'(?:^|[\s;&|])((?:' + '|'.join(re.escape(c) for c in COMPILERS) + r') )', line)
    if not m: continue
    cmd = line[m.start(1):]
    src = None
    bt = re.search(r"`test -f '([^']+)' \|\| echo '([^']+)'`\1", cmd)
    if bt:
        cand = bt.group(1)
        cwd = dirs[-1]
        src = os.path.join(cwd, cand) if os.path.exists(os.path.join(cwd, cand)) else os.path.join(cwd, bt.group(2), cand)
        cmd = cmd.replace(bt.group(0), ' SRCPLACEHOLDER ')
    try:
        toks = shlex.split(cmd)
    except ValueError:
        continue
    cc, toks = toks[0], toks[1:]
    cwd = dirs[-1]
    flags, obj, i = [], None, 0
    while i < len(toks):
        t = toks[i].strip()
        if not t: i += 1; continue
        if t.startswith(('&&', '||', ';', '|')) or t.startswith('>'): break   # the rest of a shell line (mv depfiles)
        if t in ('-MT', '-MF', '-MQ'): i += 2; continue
        if t == '-o': obj = toks[i + 1]; i += 2; continue
        if t in DROP or t.startswith('-W'): i += 1; continue
        if SRC.search(t) and not t.startswith('-'):
            if src is None: src = t if os.path.isabs(t) else os.path.join(cwd, t)
            i += 1; continue
        if t.startswith('-I') and len(t) > 2 and not os.path.isabs(t[2:]):
            t = '-I' + os.path.normpath(os.path.join(cwd, t[2:]))
        elif t == '-I' and i + 1 < len(toks):
            p = toks[i + 1]; t = '-I' + (p if os.path.isabs(p) else os.path.normpath(os.path.join(cwd, p))); i += 1
        flags.append(t); i += 1
    if src is None: continue
    src = os.path.normpath(src)
    lang = 'c' if src.endswith('.c') else 'c++'
    if cc in ('g++', 'c++', 'clang++'): lang = 'c++'
    entries.append({'src': src, 'lang': lang, 'obj': os.path.basename(obj) if obj else None, 'flags': flags})

json.dump(entries, open(out, 'w'), indent=0)
print(f"==> {len(entries)} compile commands from {os.path.basename(log)} -> {os.path.relpath(out)}")
