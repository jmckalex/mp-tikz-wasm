#!/usr/bin/env bash
# native-xetex.sh — build XeTeX and xdvipdfmx natively from the pinned TeX Live
# source (Route B, as for pdfTeX and LuaTeX) and record every compile command,
# so the wasm build can compile exactly the same sources with the same flags.
#
#   scripts/native-xetex.sh           build what is missing, recording what it builds
#   scripts/native-xetex.sh --record  clean and rebuild every recorded package
#
# A tree of its own, vendor/native-xetex: XeTeX needs texk/web2c configured
# for fontconfig, and vendor/native-build's texk/web2c (whose c-auto.h the
# pdfTeX and LuaTeX wasm builds copy) must stay exactly as it is.
#
# Fontconfig, not CoreText: on macOS TeX Live's configure picks the Mac font
# manager (XeTeXFontMgr_Mac.mm) when the ApplicationServices framework exists.
# WebAssembly has no CoreText, and fontconfig is what XeTeX uses everywhere
# else, so the framework check is answered "no" and the native build finds
# fontconfig where Homebrew installs it (FONTCONFIG_PREFIX overrides). The
# wasm build compiles the pinned fontconfig source instead.
#
# Produces vendor/native-xetex/texk/web2c/xetex, .../texk/dvipdfm-x/xdvipdfmx,
# the web2c-generated C (xetexini.c, xetex0.c, xetex-pool.c, xetexd.h, ...),
# and build/native-xetex-compiles/*.json (one per library and program, read
# by scripts/native-compiles.py from the build logs in build/native-xetex-logs).
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$REPO/scripts/native-common.sh"
NB="$REPO/vendor/native-xetex"          # native_configure/native_build use $NB
FC="${FONTCONFIG_PREFIX:-$(brew --prefix fontconfig 2>/dev/null || echo /usr)}"
[ -f "$SRC/configure" ] || { echo "error: run scripts/extract-vendor.sh first" >&2; exit 1; }
[ -f "$FC/include/fontconfig/fontconfig.h" ] || { echo "error: no fontconfig headers under $FC (set FONTCONFIG_PREFIX)" >&2; exit 1; }
mkdir -p "$NB" "$REPO/build"
cd "$NB"
if [ ! -f Makefile ]; then
  echo "==> configuring (native, XeTeX and xdvipdfmx, fontconfig from $FC)"
  # As in native-texlive.sh: a relative source path (it ends up in #line
  # directives) and C as gnu17. C++ is gnu++17: ICU 76's headers need C++17
  # (std::is_convertible_v, auto template parameters), which is the default of
  # GCC 11+ and of emcc, but Apple clang 17 still defaults to gnu++14.
  ../texlive-source/configure --disable-all-pkgs --enable-xetex --enable-dvipdfm-x --enable-web2c \
    --without-x --disable-shared --disable-native-texlive-build --prefix="$REPO/vendor/native-install-xetex" \
    --with-fontconfig-includes="$FC/include" --with-fontconfig-libdir="$FC/lib" \
    kpse_cv_have_ApplicationServices=no CFLAGS="${CFLAGS:--g -O2} -std=gnu17" CXXFLAGS="${CXXFLAGS:--g -O2} -std=gnu++17" \
    > configure.log 2>&1 || fail "configure" "$NB/configure.log"
fi

# Each package is built once with V=1 (VERBOSE=1 for ICU's own makefiles), its
# output kept in build/native-xetex-logs/NAME.log and its compile commands read
# from that into build/native-xetex-compiles/NAME.json. The recorded build is
# serial: Apple's make 3.81 has no -O, and parallel jobs glue command lines
# together (native-luatex.sh). -w prints the directory of every sub-make, also
# of web2c's `cd lib && make`, so relative paths resolve against the right one. A package whose log exists is only brought up to
# date; --record (or a missing log) cleans it first, so the log lists every
# compile, not only what an incremental build redid.
L="$REPO/build/native-xetex-logs"; J="$REPO/build/native-xetex-compiles"; mkdir -p "$L" "$J"
P="$REPO/scripts/native-compiles.py"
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
  python3 "$P" "$L/$name.log" "$dir" "$J/$name.json"
}

echo "==> kpathsea and the libraries XeTeX and xdvipdfmx link"
native_configure texk/kpathsea
record kpathsea "$NB/texk/kpathsea"
for lib in zlib libpng libpaper freetype2; do native_configure libs/$lib; record $lib "$NB/libs/$lib"; done
# ICU: TeX Live's wrapper builds all of icu-build (tools, data, libraries)
# unrecorded; the two parts XeTeX links are then rebuilt recorded. stubdata:
# the wasm build reads ICU's data from icudt76l.dat beside it, as ICU does when
# the data is not compiled in.
native_package libs/icu
for part in common stubdata; do record icu-$part "$NB/libs/icu/icu-build/$part"; done
for lib in graphite2 harfbuzz teckit pplib; do native_configure libs/$lib; record $lib "$NB/libs/$lib"; done

echo "==> web2c: xetex"
native_configure texk/web2c
grep -q "^XETEX_MACOSX_TRUE='#'" "$NB/texk/web2c/config.log" \
  || { echo "error: texk/web2c was configured for the Mac font manager; delete $NB and rerun" >&2; exit 1; }
record web2c "$NB/texk/web2c" xetex
echo "==> dvipdfm-x: xdvipdfmx"
native_configure texk/dvipdfm-x
record dvipdfmx "$NB/texk/dvipdfm-x" xdvipdfmx
echo "==> native xetex: $("$NB/texk/web2c/xetex" --version | head -1)"
echo "==> native xdvipdfmx: $("$NB/texk/dvipdfm-x/xdvipdfmx" --version 2>&1 | head -1)"
