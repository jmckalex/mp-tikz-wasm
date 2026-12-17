#!/usr/bin/env bash
# build-dvips-wasm.sh — compile dvips (dvipsk 2025.1, TeX Live 2025) to
# WebAssembly, the way build-texutils-wasm.sh compiles makeindex (docs/03 §4,
# Route B): the sources of texk/dvipsk, unchanged, compiled with emcc against
# kpathsea, with the configuration header of the native pass. Produces
# dist/dvips.{mjs,wasm} (createDvips), a module that runs under the same runner
# as tex.mjs (src/ts/texengine.ts runTex).
#
# dvips starts processes in three places, none of which a module may do:
# system() for backtick specials (refused anyway at dvips's default -R1),
# popen() for `-o |command` output and for "`command" figure files. Both are
# replaced, ahead of libc, by functions that start nothing (src/c/nosystem.c,
# src/c/nopopen.c); scripts/check-nosystem.sh verifies the imports are gone.
#
# Requires: vendor/native-build with texk/dvipsk configured
# (scripts/native-texlive.sh), and emcc on PATH. DVIPS_OPT overrides the
# optimisation level (default -O2); objects are kept per level under
# build/dvips/obj/<level>.
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TL="$REPO/vendor/texlive-source"
NB="$REPO/vendor/native-build"
OPT="${DVIPS_OPT:--O2}"
OUT="$REPO/build/dvips"
OBJ="$OUT/obj/${OPT#-}"
DIST="$REPO/dist"
DVK="$TL/texk/dvipsk"
EMCC="${EMCC:-emcc}"
EMAR="${EMAR:-emar}"
JOBS="${JOBS:-8}"

[ -f "$NB/texk/dvipsk/c-auto.h" ] || { echo "error: run scripts/native-texlive.sh first (needs $NB/texk/dvipsk/c-auto.h)" >&2; exit 1; }
[ -f "$NB/texk/kpathsea/c-auto.h" ] || { echo "error: run scripts/native-texlive.sh first (needs $NB/texk/kpathsea/c-auto.h)" >&2; exit 1; }
mkdir -p "$OBJ" "$OUT/include/kpathsea" "$OUT/include/dvipsk" "$DIST"

# ---- configuration headers: the native ones, fixed for wasm32 ---------------
# (kpathsea's as in build-texutils-wasm.sh; dvipsk's c-auto.h has nothing size-
# or platform-specific that matters, SIZEOF_INT being 4 on both, and is used as
# it is)
sed -e 's/#define SIZEOF_LONG 8/#define SIZEOF_LONG 4/' \
    "$NB/texk/kpathsea/c-auto.h" > "$OUT/include/kpathsea/c-auto.h"
cp "$NB/texk/kpathsea/paths.h" "$NB/texk/kpathsea/kpathsea.h" "$OUT/include/kpathsea/"
cp "$NB/texk/dvipsk/c-auto.h" "$OUT/include/dvipsk/c-auto.h"

# The include paths mirror the native compile line (make -n in texk/dvipsk):
#   -DHAVE_CONFIG_H -I. -I$srcdir -I$NB/texk -I$TL/texk -DUNIX -DKPATHSEA -DSHIFTLOWCHARS
# with the fixed headers in front; dvipsk's `#include <c-auto.h>` must find its own.
INC_DVK="-I$OUT/include/dvipsk -I$OUT/include -I$DVK -I$NB/texk -I$TL/texk"
INC_KPSE="-I$OUT/include -I$TL/texk/kpathsea -I$TL/texk -I$NB/texk"
CFLAGS="$OPT -w -fno-strict-aliasing -fmacro-prefix-map=$REPO/="   # __FILE__ (assert) relative to the repository

KPSE="absolute atou cnf concat concat3 concatn db debug dir elt-dirs expand extend-fname file-p find-suffix fn fontmap getopt getopt1 hash kdefault kpathsea line magstep make-suffix path-elt pathsearch proginit progname readable rm-suffix str-list str-llist tex-file tex-glyph tex-hush tex-make tilde uppercasify variable version xbasename xcalloc xdirname xfopen xfseek xfseeko xftell xftello xgetcwd xmalloc xopendir xputenv xrealloc xstat xstrdup"
# dvips_SOURCES of texk/dvipsk/Makefile.am, the .c files
DVIPS="bbox bitmapenc color dopage dosection dospecial download dpicheck drawPS dviinput dvips emspecial finclude fontdef header hps loadfont output papersiz pprescan prescan repack resident scalewidth scanpage search skippage t1part tfmload unpack virtualfont writet1"

SRCS=()
for f in $KPSE;  do SRCS+=("$TL/texk/kpathsea/$f.c"); done
for f in $DVIPS; do SRCS+=("$DVK/$f.c"); done
SRCS+=("$REPO/src/c/nosystem.c" "$REPO/src/c/nopopen.c")

objname() { echo "$OBJ/$(basename "$(dirname "$1")")-$(basename "${1%.*}").o"; }

echo "==> compiling ${#SRCS[@]} files with $EMCC ($OPT)"
pids=()
for src in "${SRCS[@]}"; do
  obj=$(objname "$src")
  case "$src" in
    */texk/kpathsea/*) flags="-DHAVE_CONFIG_H -DMAKE_KPSE_DLL $INC_KPSE";;   # exposes kpathsea's internal API
    */texk/dvipsk/*) flags="-DHAVE_CONFIG_H -DUNIX -DKPATHSEA -DSHIFTLOWCHARS $INC_DVK";;
    *) flags="";;
  esac
  if [ ! -f "$obj" ] || [ "$src" -nt "$obj" ]; then
    $EMCC $CFLAGS $flags -c -o "$obj" "$src" &
    pids+=($!)
    if [ ${#pids[@]} -ge "$JOBS" ]; then
      for p in "${pids[@]}"; do wait "$p" || { echo "error: compile failed" >&2; exit 1; }; done
      pids=()
    fi
  fi
done
for p in "${pids[@]+"${pids[@]}"}"; do wait "$p" || { echo "error: compile failed" >&2; exit 1; }; done

rm -f "$OBJ/libkpathsea.a"
$EMAR rcs "$OBJ/libkpathsea.a" $(for f in $KPSE; do objname "$TL/texk/kpathsea/$f.c"; done)

# Link options as for makeindex.mjs (build-texutils-wasm.sh).
echo "==> linking dist/dvips.mjs"
$EMCC $OPT -o "$DIST/dvips.mjs" \
  $(for f in $DVIPS; do objname "$DVK/$f.c"; done) "$(objname "$REPO/src/c/nosystem.c")" "$(objname "$REPO/src/c/nopopen.c")" "$OBJ/libkpathsea.a" \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createDvips \
  -sENVIRONMENT=web,worker,node \
  -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=16777216 -sMAXIMUM_MEMORY=2147483648 \
  -sSTACK_SIZE=1048576 \
  -sFILESYSTEM=1 -sFORCE_FILESYSTEM=1 \
  -sINVOKE_RUN=0 -sEXIT_RUNTIME=1 \
  -sEXPORTED_FUNCTIONS=_main,_malloc,_free \
  -sEXPORTED_RUNTIME_METHODS=FS,callMain,ENV,NODEFS,MEMFS,stringToNewUTF8,UTF8ToString,HEAPU8 \
  -sINCOMING_MODULE_JS_API=arguments,thisProgram,preRun,postRun,print,printErr,locateFile,wasmBinary,noInitialRun,onRuntimeInitialized,instantiateWasm,onExit,quit \
  -sERROR_ON_UNDEFINED_SYMBOLS=1 \
  -lnodefs.js \
  -Wno-unused-command-line-argument
ls -l "$DIST/dvips.mjs" "$DIST/dvips.wasm"
