#!/usr/bin/env bash
# build-luahbtex-wasm.sh — compile LuaHBTeX (TeX Live's luahbtex: LuaTeX with HarfBuzz, the
# engine of TeX Live's lualatex) to WebAssembly: dist/luahbtex.{mjs,wasm} (createLuaHBTeX),
# beside luatex.wasm, which it does not replace.
#
# Route B, exactly as scripts/build-luatex-wasm.sh builds luatex.wasm, from the records of
# scripts/native-luahbtex.sh (vendor/native-luahbtex, configured as vendor/native-build):
#   - web2c's compile commands for `make luahbtex` (build/native-luahbtex-compiles.json):
#     luatex's sources with -DLUATEX_HARFBUZZ_ENABLED and HarfBuzz's headers, libluatex,
#     libluahbtexspecific and libluaharfbuzz, rewritten as for luatex.wasm (our fixed
#     c-auto.h, Emscripten's zlib and libpng ports, no dlopen, no luaffi, our patched mplib);
#   - TeX Live's HarfBuzz 10.2.0 and Graphite2 1.3.14 (libs/harfbuzz, libs/graphite2), C++,
#     from their recorded commands (build/native-luahbtex-compiles/*.json), as luahbtex links
#     them (HARFBUZZ_LIBS, GRAPHITE2_LIBS);
#   - Lua 5.3, pplib, zziplib, kpathsea, web2c's lib, libmd5, our mplib and the stubs with the
#     flags luatex.wasm uses, so everything the two modules share is compiled the same way;
#   - patches/luatex/*.patch applied to copies under build/luahbtex/patched, as for luatex.wasm.
#
# The layout of build/luahbtex is build/luatex's (compile-list.tsv, include/, obj/ flat,
# patched/), which other builds read to recompile single objects. One difference from
# luatex.wasm: -ffile-prefix-map maps the checkout to /mp-tikz-wasm, so the module (which
# embeds __FILE__ strings) has the same bytes wherever the checkout is.
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TL="$REPO/vendor/texlive-source"
NB="$REPO/vendor/native-luahbtex"
GEN="$REPO/build/gen"
PATCHED="$REPO/build/patched"
# (LUAHBTEX_OUT, LUAHBTEX_DIST: elsewhere, for golden-luahbtex.mjs's mutant builds)
OUT="${LUAHBTEX_OUT:-$REPO/build/luahbtex}"
DIST="${LUAHBTEX_DIST:-$REPO/dist}"
W2C="$TL/texk/web2c"
JSON="$REPO/build/native-luahbtex-compiles.json"
J="$REPO/build/native-luahbtex-compiles"
EMCC="${EMCC:-emcc}"
EMXX="${EMXX:-em++}"
JOBS="${JOBS:-8}"
OPT="${LUAHBTEX_OPT:--O2}"

[ -f "$JSON" ] && [ -f "$J/harfbuzz.json" ] && [ -f "$J/graphite2.json" ] || { echo "error: run scripts/native-luahbtex.sh first" >&2; exit 1; }
[ -f "$GEN/mp.c" ] || { echo "error: run make tangle first (needs $GEN/mp.c)" >&2; exit 1; }
mkdir -p "$OUT/obj" "$OUT/include/w2c" "$OUT/include/kpathsea" "$OUT/include/zzip" "$DIST"

# ---- configuration headers: the native ones, fixed for wasm32 (as for luatex.wasm) ----
sed -e 's/#define SIZEOF_LONG 8/#define SIZEOF_LONG 4/' "$NB/texk/kpathsea/c-auto.h" > "$OUT/include/kpathsea/c-auto.h"
cp "$NB/texk/kpathsea/paths.h" "$NB/texk/kpathsea/kpathsea.h" "$OUT/include/kpathsea/"
# (HAVE_LIBFONTCONFIG: a native configure finds Homebrew's fontconfig; only XeTeX's sources read it,
# and it is written back as undefined, so this header is byte for byte luatex.wasm's)
sed -e '/#define IPC 1/d' -e '/HAVE_APPLICATIONSERVICES/d' -e 's|^#define HAVE_LIBFONTCONFIG 1$|/* #undef HAVE_LIBFONTCONFIG */|' "$NB/texk/web2c/w2c/c-auto.h" > "$OUT/include/w2c/c-auto.h"
sed -e 's/#define ZZIP_SIZEOF_LONG  8/#define ZZIP_SIZEOF_LONG  4/' "$NB/libs/zziplib/include/zzip/_config.h" > "$OUT/include/zzip/_config.h"

# The tangled mplib (build/gen) names, in its #line directives, the checkout it was tangled in,
# which may be another one (a clone of build/): map that one too, so no path of either survives.
GENREPO="$(grep -m1 '^#line [0-9]* ".*/build/patched/mp\.w"$' "$GEN/mp.c" | sed 's|^#line [0-9]* "\(.*\)/build/patched/mp\.w"$|\1|')"
PREFIXMAP="-ffile-prefix-map=$REPO=/mp-tikz-wasm"
[ -n "$GENREPO" ] && [ "$GENREPO" != "$REPO" ] && PREFIXMAP="$PREFIXMAP -ffile-prefix-map=$GENREPO=/mp-tikz-wasm"
COMMON="$OPT -w -fno-strict-aliasing -sUSE_ZLIB=1 -sUSE_LIBPNG=1 -I$OUT/include $PREFIXMAP"
LUADEFS="-DLUA_COMPAT_MODULE -DLUA_COMPAT_5_2 -DLUAI_HASHLIMIT=6 -DLUA_USE_POSIX -D_LARGEFILE64_SOURCE -D_FILE_OFFSET_BITS=64 -D_LARGEFILE_SOURCE -I$NB/libs/lua53/include"

# ---- the compile list: recorded native commands, rewritten -----------------
# object name, source, flags — one per line, tab-separated
node -e '
const fs = require("fs");
const [NB, TL, OUT, GEN, JSONF, J] = process.argv.slice(1);
const lines = [], seen = new Map();
const push = (name, src, flags) => {
  if (seen.has(name)) {
    if (seen.get(name) !== `${src}\t${flags}`) throw new Error(`two compiles named ${name}: ${seen.get(name)} and ${src}\t${flags}`);
    return;   // the same compile twice (a source in two archives with one set of flags)
  }
  seen.set(name, `${src}\t${flags}`); lines.push([name, src, flags].join("\t"));
};
// web2c: as build-luatex-wasm.sh rewrites luatex.wasm`s, except that HarfBuzz`s and
// Graphite2`s headers stay (luahbtex is compiled against them)
for (const c of JSON.parse(fs.readFileSync(JSONF, "utf8"))) {
  if (/\/luaffi\//.test(c.src)) continue;                       // no C FFI in wasm
  if (/\/texk\/web2c\/(mp|psout|tfmin|mpmath|mpmathdouble|mpmathdecimal|mpstrings)\.c$/.test(c.src)) continue;
  if (/\/mplibdir\/(avl|decNumber|decContext)\.c$/.test(c.src)) continue;
  let f = c.flags.split(" ").filter(Boolean);
  f = f.map((t) => t === "-I." ? `-I${NB}/texk/web2c` : t === "-I./w2c" ? `-I${NB}/texk/web2c/w2c` : t.replace(/^-I\.\.\/\.\.\/\.\.\/texlive-source\//, `-I${TL}/`))
       .filter((t) => !/libs\/(zlib|libpng)\/include/.test(t) && t !== "-DLUA_USE_DLOPEN" && !/extra_version_info|^\+-%Y/.test(t));
  f.push("-Dextra_version_info=-wasm");
  if (/\/mplibdir\//.test(c.src)) f.unshift(`-I${GEN}`);
  // luatex`s sources are compiled twice in luahbtex (libluatex.a, and as the program`s own
  // objects with luahbtex_CPPFLAGS): the program`s carry -DLUATEX_HARFBUZZ_ENABLED
  const hb = f.includes("-DLUATEX_HARFBUZZ_ENABLED") && !/\/luaharfbuzz\//.test(c.src) ? "hb-" : "";
  const name = hb + c.src.replace(/.*\/texk\/web2c\//, "").replace(/\.c$/, "").replace(/\//g, "-");
  push(name, c.src, f.join(" "));
}
// TeX Live`s HarfBuzz and Graphite2 (C++), from their recorded commands
for (const lib of ["graphite2", "harfbuzz"]) {
  const names = {};
  for (const e of JSON.parse(fs.readFileSync(`${J}/${lib}.json`, "utf8"))) {
    const flags = e.flags.filter((t) => t !== "-pthread" && !(t.startsWith("-I") && /\/libs\/(zlib|libpng)\/include/.test(t)));
    if (flags.some((t) => /\s/.test(t))) throw new Error(`${lib}: a flag with a space: ${flags.join(" ")}`);
    let stem = e.src.replace(/.*\//, "").replace(/\.(c|cc|cpp|cxx)$/, "");
    if (names[stem]) stem = `${stem}-${names[stem]}`;
    names[stem] = (names[stem] || 0) + 1;
    push(`${lib}-${stem}`, e.src, flags.join(" "));
  }
}
fs.writeFileSync(`${OUT}/compile-list.tsv`, lines.join("\n") + "\n");
console.log(`==> ${lines.length} recorded compile commands (luaffi excluded)`);
' "$NB" "$TL" "$OUT" "$GEN" "$JSON" "$J"

# ---- libraries and shared web2c sources: as build-luatex-wasm.sh -------------
add() { printf '%s\t%s\t%s\n' "$1" "$2" "$3" >> "$OUT/compile-list.tsv"; }
# Lua 5.3 seeds its string hash from the clock (lstate.c: luai_makeseed() is time(NULL)), and
# LuaTeX walks Lua tables when it dumps a format, so two dumps of the same lualatex.fmt differed
# (HANDOVER loose end 15, luatex.wasm's formats). lstate.c mixes the time with four addresses
# (the state, a local, luaO_nilobject, lua_newstate); a wasm module's addresses are the same in
# every run (no address randomisation in its linear memory), so with the time fixed the whole
# seed is fixed and the dump is reproducible. The order a Lua table is walked in is unspecified,
# so any seed is one TeX Live could have drawn; the PDF gate (golden-luahbtex.mjs) shows the
# output bytes equal the native build's, which keeps its clock seed, and its format check fails
# without this define (--mutant=seed). luatex.wasm has the same define (build-luatex-wasm.sh).
# (LUAHBTEX_SEED=none drops it, for that mutant.)
SEED="${LUAHBTEX_SEED:--Dluai_makeseed()=0U}"; [ "$SEED" = none ] && SEED=""
for f in "$TL"/libs/lua53/lua53-src/src/*.c; do
  case "$(basename "$f")" in lua.c|luac.c) continue;; esac
  add "lua53-$(basename "${f%.c}")" "$f" "$LUADEFS$([ "$(basename "$f")" = lstate.c ] && [ -n "$SEED" ] && printf ' %s' "$SEED")"
done
for f in "$TL"/libs/pplib/pplib-src/src/pp*.c "$TL"/libs/pplib/pplib-src/src/util/*.c; do
  case "$(basename "$f")" in pptest*) continue;; esac
  add "pplib-$(basename "${f%.c}")" "$f" "-I$NB/libs/pplib/include -I$TL/libs/pplib/pplib-src/src -I$TL/libs/pplib/pplib-src/src/util"
done
for f in dir err fetch file info plugin stat write zip; do
  add "zzip-$f" "$TL/libs/zziplib/zziplib-src/zzip/$f.c" "-I$NB/libs/zziplib/include -I$TL/libs/zziplib/zziplib-src"
done
KPSE="absolute atou cnf concat concat3 concatn db debug dir elt-dirs expand extend-fname file-p find-suffix fn fontmap getopt getopt1 hash kdefault kpathsea line magstep make-suffix path-elt pathsearch proginit progname readable rm-suffix str-list str-llist tex-file tex-glyph tex-hush tex-make tilde uppercasify variable version xbasename xcalloc xdirname xfopen xfseek xfseeko xftell xftello xgetcwd xmalloc xopendir xputenv xrealloc xstat xstrdup"
for f in $KPSE; do add "kpathsea-$f" "$TL/texk/kpathsea/$f.c" "-DHAVE_CONFIG_H -DMAKE_KPSE_DLL -I$TL/texk/kpathsea -I$TL/texk -I$NB/texk"; done
LIB="basechsuffix chartostring coredump eofeoln fprintreal inputint input2int openclose printversion setupvar uexit usage version zround"  # luatex.c defines main
W2CFLAGS="-DHAVE_CONFIG_H -I$NB/texk/web2c -I$NB/texk/web2c/w2c -I$W2C -I$W2C/w2c -I$TL/texk -I$NB/texk"
for f in $LIB; do add "lib-$f" "$W2C/lib/$f.c" "$W2CFLAGS"; done
add "libmd5-md5" "$W2C/libmd5/md5.c" "$W2CFLAGS -I$W2C/libmd5"
for f in mp psout tfmin mpmath mpmathdouble mpmathdecimal mpstrings; do add "mplib-$f" "$GEN/$f.c" "$W2CFLAGS -I$GEN -I$PATCHED -I$W2C/mplibdir -I$REPO/src/c/include/stub"; done
for f in avl decNumber decContext; do add "mputil-$f" "$PATCHED/$f.c" "$W2CFLAGS -I$PATCHED -I$W2C/mplibdir"; done
add "stub-ffi" "$REPO/src/c/luatex/ffi-stub.c" "$LUADEFS"
add "stub-nosystem" "$REPO/src/c/nosystem.c" ""   # system() that never spawns (src/c/nosystem.c)

# ---- source patches: as for luatex.wasm (patches/luatex/*.patch, applied to copies) --
PL="$OUT/patched"; rm -rf "$PL"; mkdir -p "$PL"
for p in "$REPO"/patches/luatex/*.patch; do
  [ -f "$p" ] || continue
  echo "==> applying $(basename "$p")"
  for f in $(sed -n 's|^+++ b/\([^[:space:]]*\).*|\1|p' "$p"); do mkdir -p "$PL/$(dirname "$f")"; [ -f "$PL/$f" ] || cp "$W2C/$f" "$PL/$f"; done
  patch -s -p1 -d "$PL" < "$p"
done

# ---- compile ----------------------------------------------------------------
TOTAL=$(wc -l < "$OUT/compile-list.tsv" | tr -d ' ')
echo "==> compiling $TOTAL files ($OPT, -j$JOBS)"
OBJS=()
n=0
while IFS=$'\t' read -r name src flags; do
  obj="$OUT/obj/$name.o"; OBJS+=("$obj")
  rel="${src#$W2C/}"; [ -f "$PL/$rel" ] && src="$PL/$rel"   # a patched copy replaces its source
  case "$src" in *.c) cc="$EMCC";; *) cc="$EMXX";; esac
  if [ ! -f "$obj" ] || [ "$src" -nt "$obj" ]; then
    # shellcheck disable=SC2086
    $cc $COMMON $flags -c -o "$obj" "$src" &
    n=$((n+1)); if [ $((n % JOBS)) = 0 ]; then wait; fi
  fi
done < "$OUT/compile-list.tsv"
wait
for o in "${OBJS[@]}"; do [ -f "$o" ] || { echo "error: $o was not built" >&2; exit 1; }; done

echo "==> linking dist/luahbtex.mjs"
# em++: HarfBuzz and Graphite2 are C++
$EMXX $OPT -sUSE_ZLIB=1 -sUSE_LIBPNG=1 -o "$DIST/luahbtex.mjs" "${OBJS[@]}" \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createLuaHBTeX \
  -sENVIRONMENT=web,worker,node \
  -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=134217728 -sMAXIMUM_MEMORY=2147483648 \
  -sSTACK_SIZE=8388608 \
  -sFILESYSTEM=1 -sFORCE_FILESYSTEM=1 \
  -sINVOKE_RUN=0 -sEXIT_RUNTIME=1 \
  -sEXPORTED_FUNCTIONS=_main,_malloc,_free \
  -sEXPORTED_RUNTIME_METHODS=FS,callMain,ENV,NODEFS,MEMFS,stringToNewUTF8,UTF8ToString,HEAPU8 \
  -sINCOMING_MODULE_JS_API=arguments,thisProgram,preRun,postRun,print,printErr,locateFile,wasmBinary,noInitialRun,onRuntimeInitialized,instantiateWasm,onExit,quit \
  -sERROR_ON_UNDEFINED_SYMBOLS=1 \
  -lnodefs.js \
  -Wno-unused-command-line-argument
ls -l "$DIST/luahbtex.mjs" "$DIST/luahbtex.wasm"
