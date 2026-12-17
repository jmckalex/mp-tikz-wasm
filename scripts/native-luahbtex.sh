#!/usr/bin/env bash
# native-luahbtex.sh — build LuaHBTeX (TeX Live's luahbtex: LuaTeX with HarfBuzz and
# luaharfbuzz, the engine of TeX Live's lualatex) natively from the pinned TeX Live source,
# Route B as for pdfTeX, LuaTeX and XeTeX, and record every compile command, so that
# scripts/build-luahbtex-wasm.sh compiles exactly the same sources with the same flags.
#
#   scripts/native-luahbtex.sh            build what is missing, recording what it builds
#   scripts/native-luahbtex.sh --record   clean and rebuild the recorded parts
#
# A tree of its own, vendor/native-luahbtex, configured with exactly the configure line of
# scripts/native-texlive.sh (vendor/native-build): web2c's configure turns luahbtex on by
# default, so the configuration headers are the ones luatex.wasm is built with, and
# vendor/native-build is never touched (other builds read its objects and headers).
#
# What TeX Live links into luahbtex (texk/web2c/luatexdir/am/luatex.am, luaharfbuzz.am,
# libluatex.am): luatex's sources compiled with -DLUATEX_HARFBUZZ_ENABLED and HarfBuzz's
# headers, libluatex.a, libluahbtexspecific.a (the HarfBuzz-aware parts), libluaharfbuzz.a
# (the `luaharfbuzz` Lua module), and TeX Live's libharfbuzz (10.2.0) and libgraphite2
# (1.3.14). Lua 5.3, pplib, zziplib and kpathsea are built here only for the native binary;
# the wasm build compiles them from the vendored sources with the flags luatex.wasm uses.
#
# Produces vendor/native-luahbtex/texk/web2c/luahbtex (LuaHBTeX 1.21.0 of the pinned
# source: the byte oracle of scripts/golden-luahbtex.mjs), build/native-luahbtex.log and
# build/native-luahbtex-compiles.json (web2c, in native-luatex.sh's format), and
# build/native-luahbtex-compiles/{harfbuzz,graphite2}.json (scripts/native-compiles.py).
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$REPO/scripts/native-common.sh"
NB="$REPO/vendor/native-luahbtex"       # native_configure/native_build use $NB
[ -f "$SRC/configure" ] || { echo "error: run scripts/extract-vendor.sh first" >&2; exit 1; }
mkdir -p "$NB" "$REPO/build"
cd "$NB"
if [ ! -f Makefile ]; then
  echo "==> configuring (native, as scripts/native-texlive.sh)"
  # The configure line of native-texlive.sh, prefix aside: a relative source path (it
  # ends up in #line directives) and C as gnu17.
  ../texlive-source/configure --disable-all-pkgs --enable-pdftex --enable-web2c --without-x --disable-shared \
    --disable-native-texlive-build --prefix="$REPO/vendor/native-install-luahbtex" CFLAGS="${CFLAGS:--g -O2} -std=gnu17" \
    > configure.log 2>&1 || fail "configure" "$NB/configure.log"
fi

echo "==> kpathsea and the libraries luahbtex links (zlib, libpng, lua53, pplib, zziplib)"
native_package texk/kpathsea
for lib in zlib libpng lua53 pplib zziplib; do native_package libs/$lib; done

# HarfBuzz and Graphite2 are C++; their compile commands are recorded as for XeTeX
# (native-xetex.sh): serial (Apple's make 3.81 has no -O), -w for the directories.
L="$REPO/build/native-luahbtex-logs"; J="$REPO/build/native-luahbtex-compiles"; mkdir -p "$L" "$J"
REC=; [ "${1:-}" = "--record" ] && REC=1
record() {  # record NAME DIR [targets]
  local name=$1 dir=$2; shift 2
  if [ -n "$REC" ] || [ ! -s "$L/$name.log" ]; then
    echo "==> building $name (recorded)"
    make -C "$dir" clean > /dev/null 2>&1 || true
    make -j1 -w -C "$dir" V=1 VERBOSE=1 "$@" > "$L/$name.log" 2>&1 || fail "make -C $dir $*" "$L/$name.log"
  else
    echo "==> building $name"
    make -j"$JOBS" -C "$dir" "$@" > "$L/$name-update.log" 2>&1 || fail "make -C $dir $*" "$L/$name-update.log"
  fi
  python3 "$REPO/scripts/native-compiles.py" "$L/$name.log" "$dir" "$J/$name.json"
}
for lib in graphite2 harfbuzz; do native_configure libs/$lib; record $lib "$NB/libs/$lib"; done

echo "==> web2c: luahbtex"
native_configure texk/web2c
grep -q "^LUAHBTEX_TRUE=''" "$NB/texk/web2c/config.log" \
  || { echo "error: texk/web2c was configured without luahbtex" >&2; exit 1; }
LOG="$REPO/build/native-luahbtex.log"
if [ -n "$REC" ] || [ ! -s "$LOG" ]; then
  find "$NB/texk/web2c" -name '*.o' -path '*luatexdir*' -delete 2>/dev/null || true
  rm -f "$NB"/texk/web2c/{libluatex,libluahbtexspecific,libluaharfbuzz,libff,libluamisc,libluasocket,libluaffi,libunilib,libmd5}.a "$NB/texk/web2c/luahbtex"
  # V=1, serial: see native-luatex.sh (parallel make glues command lines together)
  MKFLAGS="-j${JOBS} -Otarget"
  case "$(make --version 2>/dev/null | head -1)" in
    *"GNU Make "[4-9]*|*"GNU Make "[1-9][0-9]*) ;;
    *) MKFLAGS="-j1" ;;
  esac
  echo "==> native LuaHBTeX build (make -C texk/web2c luahbtex V=1 $MKFLAGS)"
  make -C "$NB/texk/web2c" luahbtex V=1 $MKFLAGS > "$LOG" 2>&1 || { tail -30 "$LOG"; exit 1; }
fi
# the compile commands of web2c, in native-luatex.sh's format ({src, flags}) and parsed the same way
python3 - "$LOG" "$NB" "$SRC" "$REPO/build/native-luahbtex-compiles.json" <<'PY'
import re, shlex, json, os, sys
log, NB, TL, out = sys.argv[1:]
bases = [NB+'/texk/web2c', TL+'/texk/web2c', NB+'/libs/lua53', TL+'/libs/lua53', NB+'/libs/pplib', TL+'/libs/pplib', NB+'/libs/zziplib', TL+'/libs/zziplib']
def resolve(p):
    for b in bases:
        q = os.path.normpath(os.path.join(b, p))
        if os.path.exists(q): return q
    return p
# A fresh tree's make also builds web2c's lib/, libmd5, mplib and the cweb tools, which
# build-luatex-wasm.sh compiles on its own lines (native-luatex.sh's record, a rebuild of
# luatexdir only, never had them): keep the objects of luahbtex's own libraries, as luatex's.
OWN = re.compile(r'(^|/)(libluatex|libluahbtexspecific|libff|libluamisc|libluasocket|libluaffi|libluaharfbuzz|libunilib)_a-[^/]*\.o$|(^|/)luahbtex-[^/]*\.o$')
W2C = NB + '/texk/web2c'
compiles = []
for l in open(log):
    i = l.find('gcc -DHAVE_CONFIG_H')
    if i < 0 or ' -c ' not in l: continue
    l = l[i:]
    o = re.search(r' -o (\S+\.o)\b', l)
    if not o or not OWN.search(o.group(1)): continue
    src = None
    bt = re.search(r"`test -f '([^']+)' \|\| echo '([^']+)'`\1", l)
    if bt:
        # luahbtex's *-hb.c are symlinks that make puts in the build tree (ln -s .../luainit.c
        # luainit-hb.c): the source is the link's target in the TeX Live tree
        lk = os.path.join(W2C, bt.group(1))
        src = os.path.normpath(os.path.join(W2C, os.readlink(lk))) if os.path.islink(lk) else bt.group(2) + bt.group(1)
        l = l.replace(bt.group(0), ' SRCPLACEHOLDER ')
    toks = shlex.split(l)[1:]
    flags = []; i = 0
    while i < len(toks):
        t = toks[i]
        if t in ('-MT', '-MF', '-o'): i += 2; continue
        if t in ('-MD', '-MP', '-c', '-g', '-O2', '-std=gnu17', '-fPIC', '-DPIC', '-fno-common', 'SRCPLACEHOLDER') or t.startswith('-W'): i += 1; continue
        if t.endswith('.c'):
            if src is None: src = t
            i += 1; continue
        flags.append(t); i += 1
    compiles.append({'src': resolve(src), 'flags': ' '.join(flags)})
json.dump(compiles, open(out, 'w'), indent=0)
print(f"==> {len(compiles)} compile commands recorded in {os.path.relpath(out)}")
PY
echo "==> native luahbtex: $("$NB/texk/web2c/luahbtex" --version | head -1)"
"$NB/texk/web2c/luahbtex" --credits | grep -i harfbuzz
