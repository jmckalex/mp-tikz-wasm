#!/usr/bin/env bash
# build-mf-wasm.sh — compile Metafont (mf-nowin, 2.71828182) and GFtoPK (2.4) of
# TeX Live 2025 to WebAssembly, the way build-tex-wasm.sh compiles pdfTeX
# (docs/03 §4, Route B): the web2c-generated C of the native pass
# (scripts/native-metafont.sh: mfini.c, mf0.c, mf-pool.c, gftopk.c), web2c's
# lib, kpathsea and Metafont's hand-written C, all unchanged, compiled with
# emcc. Produces dist/mf.{mjs,wasm} (createMf) and dist/gftopk.{mjs,wasm}
# (createGftopk), modules that run under the same runner as tex.mjs
# (src/ts/texengine.ts runTex), one fresh instance per run.
#
# mf-nowin is Metafont without online display (-DMFNOWIN): its window table
# has only the "trap" entry (window/trap.c), which draws nothing. Neither
# program starts a process; kpathsea could, to run mktexmf/mktextfm for a
# missing file, which texmf.cnf's MKTEX* = 0 turn off and which nosystem.c and
# nopopen.c, linked ahead of libc, take out of the modules altogether
# (scripts/check-nosystem.sh verifies the imports are gone).
#
# Requires: vendor/native-metafont (scripts/native-metafont.sh) and emcc on
# PATH. MF_OPT overrides the optimisation level (default -O2); objects are kept
# per level under build/metafont/obj/<level>.
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TL="$REPO/vendor/texlive-source"
NB="$REPO/vendor/native-metafont"
OPT="${MF_OPT:--O2}"
OUT="$REPO/build/metafont"
OBJ="$OUT/obj/${OPT#-}"
DIST="$REPO/dist"
W2C="$TL/texk/web2c"
EMCC="${EMCC:-emcc}"
EMAR="${EMAR:-emar}"
JOBS="${JOBS:-8}"

for f in texk/web2c/mfini.c texk/web2c/mf0.c texk/web2c/mf-pool.c texk/web2c/mfd.h texk/web2c/gftopk.c texk/kpathsea/c-auto.h texk/web2c/w2c/c-auto.h; do
  [ -f "$NB/$f" ] || { echo "error: run scripts/native-metafont.sh first (needs $NB/$f)" >&2; exit 1; }
done
mkdir -p "$OBJ" "$OUT/include/kpathsea" "$OUT/include/w2c" "$DIST"

# ---- configuration headers: the native ones, fixed for wasm32 ---------------
# (as build-tex-wasm.sh: long is 4 bytes; no IPC, no ApplicationServices)
sed -e 's/#define SIZEOF_LONG 8/#define SIZEOF_LONG 4/' \
    "$NB/texk/kpathsea/c-auto.h" > "$OUT/include/kpathsea/c-auto.h"
cp "$NB/texk/kpathsea/paths.h" "$NB/texk/kpathsea/kpathsea.h" "$OUT/include/kpathsea/"
sed -e '/#define IPC 1/d' -e '/HAVE_APPLICATIONSERVICES/d' \
    "$NB/texk/web2c/w2c/c-auto.h" > "$OUT/include/w2c/c-auto.h"

# The include paths mirror the native compile lines (build/metafont/native-make-web2c.log),
#   -DHAVE_CONFIG_H -I. -I$srcdir -I./w2c -I$NB/texk -I$TL/texk
# with the fixed headers in front (window/trap.c includes "../mfd.h", found from the
# native build's window directory, as there).
INC="-I$OUT/include -I$OUT/include/w2c -I$NB/texk/web2c -I$W2C -I$NB/texk -I$TL/texk"
INC_WIN="-I$OUT/include -I$OUT/include/w2c -I$NB/texk/web2c/window -I$W2C/window -I$NB/texk/web2c -I$W2C -I$NB/texk -I$TL/texk"
INC_KPSE="-I$OUT/include -I$TL/texk/kpathsea -I$TL/texk -I$NB/texk"
# __FILE__ (assert) relative to the repository, so the modules are the same from any checkout
CFLAGS="$OPT -w -fno-strict-aliasing -fmacro-prefix-map=$REPO/="

KPSE="absolute atou cnf concat concat3 concatn db debug dir elt-dirs expand extend-fname file-p find-suffix fn fontmap getopt getopt1 hash kdefault kpathsea line magstep make-suffix path-elt pathsearch proginit progname readable rm-suffix str-list str-llist tex-file tex-glyph tex-hush tex-make tilde uppercasify variable version xbasename xcalloc xdirname xfopen xfseek xfseeko xftell xftello xgetcwd xmalloc xopendir xputenv xrealloc xstat xstrdup"
# lib/lib.a of the native link; main.c only for gftopk (mf's main is texmfmp.c's, through mfextra.c)
LIB="basechsuffix chartostring coredump eofeoln fprintreal inputint input2int openclose printversion setupvar uexit usage version zround"

SRCS=()
for f in $KPSE; do SRCS+=("$TL/texk/kpathsea/$f.c"); done
for f in $LIB main; do SRCS+=("$W2C/lib/$f.c"); done
SRCS+=("$NB/texk/web2c/mfini.c" "$NB/texk/web2c/mf0.c" "$NB/texk/web2c/mf-pool.c" "$W2C/mfextra.c" "$W2C/window/trap.c")
SRCS+=("$NB/texk/web2c/gftopk.c")
SRCS+=("$REPO/src/c/nosystem.c" "$REPO/src/c/nopopen.c")

objname() { echo "$OBJ/$(basename "$(dirname "$1")")-$(basename "${1%.*}").o"; }

echo "==> compiling ${#SRCS[@]} files with $EMCC ($OPT)"
pids=()
for src in "${SRCS[@]}"; do
  obj=$(objname "$src")
  case "$src" in
    */texk/kpathsea/*) flags="-DHAVE_CONFIG_H -DMAKE_KPSE_DLL $INC_KPSE";;   # exposes kpathsea's internal API
    */web2c/mfextra.c) flags="-DHAVE_CONFIG_H -DMFNOWIN $INC";;
    */web2c/window/*) flags="-DHAVE_CONFIG_H $INC_WIN";;
    */texk/web2c/*) flags="-DHAVE_CONFIG_H $INC";;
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

rm -f "$OBJ/libkpathsea.a" "$OBJ/libweb2c.a"
$EMAR rcs "$OBJ/libkpathsea.a" $(for f in $KPSE; do objname "$TL/texk/kpathsea/$f.c"; done)
$EMAR rcs "$OBJ/libweb2c.a" $(for f in $LIB; do objname "$W2C/lib/$f.c"; done)

# Link options as for dvips.mjs (build-dvips-wasm.sh). mf allocates its memory
# arrays from texmf.cnf's main_memory (5,000,000 words, 40 MB) at start.
link() {   # link NAME EXPORT_NAME INITIAL_MEMORY STACK_SIZE OBJECTS...
  local name=$1 export=$2 mem=$3 stack=$4; shift 4
  echo "==> linking dist/$name.mjs"
  $EMCC $OPT -o "$DIST/$name.mjs" "$@" \
    "$(objname "$REPO/src/c/nosystem.c")" "$(objname "$REPO/src/c/nopopen.c")" "$OBJ/libweb2c.a" "$OBJ/libkpathsea.a" \
    -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME="$export" \
    -sENVIRONMENT=web,worker,node \
    -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY="$mem" -sMAXIMUM_MEMORY=2147483648 \
    -sSTACK_SIZE="$stack" \
    -sFILESYSTEM=1 -sFORCE_FILESYSTEM=1 \
    -sINVOKE_RUN=0 -sEXIT_RUNTIME=1 \
    -sEXPORTED_FUNCTIONS=_main,_malloc,_free \
    -sEXPORTED_RUNTIME_METHODS=FS,callMain,ENV,NODEFS,MEMFS,stringToNewUTF8,UTF8ToString,HEAPU8 \
    -sINCOMING_MODULE_JS_API=arguments,thisProgram,preRun,postRun,print,printErr,locateFile,wasmBinary,noInitialRun,onRuntimeInitialized,instantiateWasm,onExit,quit \
    -sERROR_ON_UNDEFINED_SYMBOLS=1 \
    -lnodefs.js \
    -Wno-unused-command-line-argument
}
link mf createMf 67108864 2097152 \
  "$(objname "$NB/texk/web2c/mfini.c")" "$(objname "$NB/texk/web2c/mf0.c")" "$(objname "$NB/texk/web2c/mf-pool.c")" \
  "$(objname "$W2C/mfextra.c")" "$(objname "$W2C/window/trap.c")"
link gftopk createGftopk 16777216 1048576 \
  "$(objname "$NB/texk/web2c/gftopk.c")" "$(objname "$W2C/lib/main.c")"
ls -l "$DIST/mf.mjs" "$DIST/mf.wasm" "$DIST/gftopk.mjs" "$DIST/gftopk.wasm"
