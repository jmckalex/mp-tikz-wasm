#!/usr/bin/env bash
# build-xetex-wasm.sh — compile XeTeX and xdvipdfmx to WebAssembly:
# dist/xetex.{mjs,wasm} (writes XDV: run it with -no-pdf) and
# dist/xdvipdfmx.{mjs,wasm} (XDV to PDF), as TeX Live's xelatex runs the two.
#
# Route B, as for pdfTeX and LuaTeX: the sources and flags come from the native
# build's records (scripts/native-xetex.sh → build/native-xetex-compiles/*.json),
# rewritten for wasm32:
#   - the generated headers that differ on a 32-bit target are fixed copies
#     (kpathsea's c-auto.h and dvipdfm-x's config.h: SIZEOF_LONG 4; pplib's
#     config.h: SIZEOF_VOID_P 4; web2c's w2c/c-auto.h: no IPC), found first;
#   - zlib and libpng are Emscripten's ports, as for tex.wasm and luatex.wasm;
#   - ICU's two macOS-only defines (strtod_l, xlocale.h) are dropped, and ICU
#     reads its data from icudt76l.dat at run time (stubdata linked; the file
#     is installed beside the formats by build-texmf.sh);
#   - fontconfig and expat, which TeX Live's source does not contain, are the
#     pinned upstream releases (scripts/extract-xetex-vendor.sh), configured for
#     wasm by their own configure scripts (emconfigure) and built as static
#     libraries against the TeX Live FreeType compiled here;
#   - system() never starts a process (src/c/nosystem.c), as in the other modules.
# Everything else is TeX Live's own source, compiled with the recorded flags.
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TL="$REPO/vendor/texlive-source"
NB="$REPO/vendor/native-xetex"
J="$REPO/build/native-xetex-compiles"
OUT="$REPO/build/xetex"
DIST="$REPO/dist"
FCSRC="$REPO/vendor/fontconfig-2.18.4"
EXSRC="$REPO/vendor/expat-2.11.0"
EMCC="${EMCC:-emcc}"
JOBS="${JOBS:-8}"
OPT="${XETEX_OPT:--O2}"

[ -f "$J/web2c.json" ] || { echo "error: run scripts/native-xetex.sh first" >&2; exit 1; }
[ -d "$FCSRC" ] && [ -d "$EXSRC" ] || { echo "error: run scripts/extract-xetex-vendor.sh first" >&2; exit 1; }
mkdir -p "$OUT/include/kpathsea" "$OUT/include/w2c" "$OUT/overlay/pplib" "$OUT/overlay/dvipdfmx" "$OUT/lib" "$DIST"

# ---- configuration headers: the native ones, fixed for wasm32 ---------------
sed -e 's/#define SIZEOF_LONG 8/#define SIZEOF_LONG 4/' "$NB/texk/kpathsea/c-auto.h" > "$OUT/include/kpathsea/c-auto.h"
cp "$NB/texk/kpathsea/paths.h" "$NB/texk/kpathsea/kpathsea.h" "$OUT/include/kpathsea/"
sed -e '/#define IPC 1/d' -e '/HAVE_APPLICATIONSERVICES/d' "$NB/texk/web2c/w2c/c-auto.h" > "$OUT/include/w2c/c-auto.h"
sed -e 's/#define SIZEOF_VOID_P 8/#define SIZEOF_VOID_P 4/' "$NB/libs/pplib/config.h" > "$OUT/overlay/pplib/config.h"
sed -e 's/#define SIZEOF_LONG 8/#define SIZEOF_LONG 4/' "$NB/texk/dvipdfm-x/config.h" > "$OUT/overlay/dvipdfmx/config.h"

# ---- expat and fontconfig: their own configure, for wasm --------------------
PREFIX="$OUT/prefix"
if [ ! -f "$PREFIX/lib/libexpat.a" ]; then
  echo "==> expat (emconfigure)"
  rm -rf "$OUT/expat"; mkdir -p "$OUT/expat"
  (cd "$OUT/expat" && emconfigure "$EXSRC/configure" --host=wasm32-unknown-emscripten --disable-shared --enable-static \
     --without-docbook --without-examples --without-tests --without-xmlwf --prefix="$PREFIX" CFLAGS="$OPT" \
     && emmake make -j"$JOBS" -C lib install) > "$OUT/expat.log" 2>&1 || { tail -30 "$OUT/expat.log"; exit 1; }
fi

# ---- the compile list: recorded native commands, rewritten -----------------
python3 - "$REPO" "$NB" "$TL" "$J" "$OUT" "$FCSRC" "$OPT" > "$OUT/objects.mk" <<'PY'
import json, os, shlex, sys
REPO, NB, TL, J, OUT, FCSRC, OPT = sys.argv[1:]
W2C = TL + '/texk/web2c'

def load(name): return json.load(open(f'{J}/{name}.json'))
base = lambda p: os.path.basename(p)

# group -> list of (src, lang, flags); a group is an archive, except the two programs
groups = {}
def add(group, entries, keep=lambda e: True, extra_front=(), drop=()):
    seen = set()
    for e in entries:
        if not keep(e) or e['src'] in seen: continue
        seen.add(e['src'])
        flags = []
        for t in e['flags']:
            if t in ('-pthread',) or t in drop: continue
            if t.startswith('-I') and ('/libs/zlib/include' in t or '/libs/libpng/include' in t): continue   # Emscripten's ports
            if t.startswith('-I') and t.endswith('/fontconfig/include'): t = '-I' + OUT + '/prefix/include'  # the pinned fontconfig's headers
            flags.append(t)
        flags = ['-I' + OUT + '/include', *extra_front, *flags]
        groups.setdefault(group, []).append((e['src'], e['lang'], flags))

KPSE_PROGRAMS = {'kpsewhich.c', 'kpsestat.c', 'access.c', 'readlink.c'}
add('kpathsea', load('kpathsea'), keep=lambda e: base(e['src']) not in KPSE_PROGRAMS)
add('freetype', load('freetype2'))
add('icu', load('icu-common') + load('icu-stubdata'), drop=('-DU_HAVE_STRTOD_L=1', '-DU_HAVE_XLOCALE_H=1'))
add('graphite2', load('graphite2'))
add('harfbuzz', load('harfbuzz'))
add('teckit', load('teckit'), keep=lambda e: base(e['src']) == 'Engine.cpp')          # libTECkit (the rest is teckit_compile)
add('pplib', load('pplib'), keep=lambda e: not base(e['src']).startswith('pptest'), extra_front=('-I' + OUT + '/overlay/pplib',))
add('paper', load('libpaper'))
web2c = load('web2c')
TOOLS = {'tangle.c', 'tangleboot.c', 'otangle.c', 'ctangle.c', 'ctangleboot.c', 'cweb.c', 'cwebboot.c', 'tie.c',
         'fixwrites.c', 'splitup.c', 'makecpool.c', 'web2c-lexer.c', 'web2c-parser.c', 'kps.c', 'main.c'}
add('w2c', web2c, keep=lambda e: '/web2c/lib/' in e['src'] and base(e['src']) not in TOOLS)
add('xetex-objs', web2c, keep=lambda e: '/web2c/lib/' not in e['src'] and base(e['src']) not in TOOLS)
add('xdvipdfmx-objs', load('dvipdfmx'), extra_front=('-I' + OUT + '/overlay/dvipdfmx',))
add('xetex-objs', [{'src': REPO + '/src/c/nosystem.c', 'lang': 'c', 'flags': []}])
add('xdvipdfmx-objs', [{'src': REPO + '/src/c/nosystem.c', 'lang': 'c', 'flags': []}])

mk = lambda s: s.replace('$', '$$')
COMMON = f'{OPT} -w -fno-strict-aliasing -sUSE_ZLIB=1 -sUSE_LIBPNG=1'
print(f'# generated by scripts/build-xetex-wasm.sh; do not edit\nEMCC ?= emcc\nEMXX ?= em++\nEMAR ?= emar\n')
archives = []
for g, items in groups.items():
    objs, names = [], {}
    for src, lang, flags in items:
        stem = os.path.splitext(base(src))[0]
        if stem in names: stem = f'{stem}-{names[stem]}'   # two sources of one name in a group
        names[stem] = names.get(stem, 0) + 1
        obj = f'{OUT}/obj/{g}/{stem}.o'
        objs.append(obj)
        cc = '$(EMXX)' if lang == 'c++' else '$(EMCC)'
        print(f'{obj}: {mk(src)}\n\t@mkdir -p {OUT}/obj/{g}\n\t{cc} {COMMON} {mk(" ".join(shlex.quote(f) for f in flags))} -c -o $@ {mk(shlex.quote(src))}\n')
    if g.endswith('-objs'):
        open(f'{OUT}/{g}.txt', 'w').write('\n'.join(objs) + '\n')   # the link lines read these
        print(f'{g.upper().replace("-", "_")} = {" ".join(objs)}\n')
    else:
        a = f'{OUT}/lib/lib{g}.a'; archives.append(a)
        print(f'{a}: {" ".join(objs)}\n\trm -f $@\n\t$(EMAR) rcs $@ $^\n')
print(f'all: {" ".join(archives)} $(XETEX_OBJS) $(XDVIPDFMX_OBJS)\n.PHONY: all\n.DEFAULT_GOAL := all')
for g, items in groups.items(): sys.stderr.write(f'  {g}: {len(items)} files\n')
PY

echo "==> compiling ($OPT, -j$JOBS)"
# FreeType first: fontconfig's configure links against it
make -j"$JOBS" -f "$OUT/objects.mk" "$OUT/lib/libfreetype.a" > "$OUT/compile-freetype.log" 2>&1 \
  || { grep -m20 -B2 -A8 'error' "$OUT/compile-freetype.log"; exit 1; }

if [ ! -f "$PREFIX/lib/libfontconfig.a" ]; then
  echo "==> fontconfig (emconfigure)"
  rm -rf "$OUT/fontconfig"; mkdir -p "$OUT/fontconfig"
  # Paths are those of the module's own file system: the configuration in
  # /etc/fonts (FONTCONFIG_FILE may name another), the cache in
  # /var/cache/fontconfig, and the default font directory the texmf tree's.
  # The two tests configure would run on the target are answered as for
  # Emscripten's libc (musl): va_copy is C99's, and vsnprintf is C99-compliant.
  (cd "$OUT/fontconfig" && emconfigure "$FCSRC/configure" --host=wasm32-unknown-emscripten --disable-shared --enable-static \
     --disable-docs --disable-nls --disable-cache-build --disable-iconv \
     --prefix=/usr --sysconfdir=/etc --localstatedir=/var --with-baseconfigdir=/etc/fonts \
     --with-default-fonts=/texmf/fonts --with-add-fonts=no --with-cache-dir=/var/cache/fontconfig \
     --with-expat="$PREFIX" \
     ac_cv_va_copy=C99 fc_cv_c99_vsnprintf=yes \
     FREETYPE_CFLAGS="-I$NB/libs/freetype2/freetype2" FREETYPE_LIBS="$OUT/lib/libfreetype.a -sUSE_ZLIB=1" \
     CFLAGS="$OPT" \
     && for d in fontconfig fc-case fc-lang fc-const fc-genericfamily src; do emmake make -j"$JOBS" -C $d || exit 1; done) \
     > "$OUT/fontconfig.log" 2>&1 || { tail -40 "$OUT/fontconfig.log"; exit 1; }
  cp "$OUT/fontconfig/src/.libs/libfontconfig.a" "$PREFIX/lib/"
  emar d "$PREFIX/lib/libfontconfig.a" libfreetype.a 2>/dev/null || true   # libtool put FREETYPE_LIBS's archive inside
  mkdir -p "$PREFIX/include/fontconfig"   # fontconfig.h is configured; the other two are as shipped
  cp "$OUT/fontconfig/fontconfig/fontconfig.h" "$FCSRC/fontconfig/fcfreetype.h" "$FCSRC/fontconfig/fcprivate.h" "$PREFIX/include/fontconfig/"
fi

make -j"$JOBS" -f "$OUT/objects.mk" all > "$OUT/compile.log" 2>&1 \
  || { grep -m20 -B2 -A8 'error' "$OUT/compile.log"; exit 1; }

LINK="$OPT -sUSE_ZLIB=1 -sUSE_LIBPNG=1 -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker,node \
  -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=134217728 -sMAXIMUM_MEMORY=2147483648 -sSTACK_SIZE=8388608 \
  -sFILESYSTEM=1 -sFORCE_FILESYSTEM=1 -sINVOKE_RUN=0 -sEXIT_RUNTIME=1 \
  -sEXPORTED_FUNCTIONS=_main,_malloc,_free \
  -sEXPORTED_RUNTIME_METHODS=FS,callMain,ENV,NODEFS,MEMFS,stringToNewUTF8,UTF8ToString,HEAPU8 \
  -sINCOMING_MODULE_JS_API=arguments,thisProgram,preRun,postRun,print,printErr,locateFile,wasmBinary,noInitialRun,onRuntimeInitialized,instantiateWasm,onExit,quit \
  -sERROR_ON_UNDEFINED_SYMBOLS=1 -lnodefs.js -Wno-unused-command-line-argument"

echo "==> linking dist/xetex.mjs"
# shellcheck disable=SC2046,SC2086
em++ $LINK -sEXPORT_NAME=createXeTeX -o "$DIST/xetex.mjs" $(cat "$OUT/xetex-objs.txt") \
  "$OUT"/lib/{libw2c,libkpathsea,libharfbuzz,libgraphite2,libteckit,libicu,libpplib,libfreetype}.a \
  "$PREFIX/lib/libfontconfig.a" "$PREFIX/lib/libexpat.a"
echo "==> linking dist/xdvipdfmx.mjs"
# shellcheck disable=SC2046,SC2086
$EMCC $LINK -sEXPORT_NAME=createXdvipdfmx -o "$DIST/xdvipdfmx.mjs" $(cat "$OUT/xdvipdfmx-objs.txt") \
  "$OUT"/lib/{libkpathsea,libpaper}.a
ls -l "$DIST"/xetex.{mjs,wasm} "$DIST"/xdvipdfmx.{mjs,wasm}
