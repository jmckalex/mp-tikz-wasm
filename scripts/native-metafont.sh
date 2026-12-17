#!/usr/bin/env bash
# native-metafont.sh — the native web2c pass for Metafont (docs/03 §4.2 Route
# B), as native-texlive.sh is for pdfTeX: configure the pinned TeX Live source
# in a directory of its own, vendor/native-metafont, and build mf-nowin and
# gftopk natively. This produces the web2c-generated C (mfini.c, mf0.c,
# mf-pool.c, mfd.h, mfcoerce.h; gftopk.c, gftopk.h) and the generated
# configuration headers that scripts/build-mf-wasm.sh compiles with emcc, plus
# native mf-nowin and gftopk binaries from the exact pinned source, which
# scripts/golden-mf.mjs uses as the first of its two byte oracles.
#
# A directory of its own, not vendor/native-build: that tree has no Metafont
# configured, and a copy of it would carry its absolute paths. Only what the
# two programs need is configured and built (kpathsea, then web2c, where
# `make mf-nowin gftopk` builds tangle, tie, the web2c converter and
# makecpool on the way). mf-nowin has no window support at all (-DMFNOWIN);
# --without-x keeps the window library of the other mf, which is not built,
# free of X too.
#
# The compile and link commands are kept in build/metafont/native-make-*.log
# (make V=1), the record build-mf-wasm.sh follows.
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$REPO/scripts/native-common.sh"
NB="$REPO/vendor/native-metafont"     # native-common.sh's functions work in $NB
[ -f "$SRC/configure" ] || { echo "error: run scripts/extract-vendor.sh first" >&2; exit 1; }
mkdir -p "$NB" "$REPO/build/metafont"
cd "$NB"
if [ ! -f Makefile ]; then
  echo "==> configuring (native, Metafont)"
  # As native-texlive.sh: the source by a relative path (it ends up in the
  # #line directives of the tangled C), C as gnu17.
  ../texlive-source/configure --disable-all-pkgs --enable-web2c --enable-mf --enable-mf-nowin --without-x \
    --disable-shared --disable-native-texlive-build --prefix="$REPO/vendor/native-install-metafont" \
    CFLAGS="${CFLAGS:--g -O2} -std=gnu17" \
    > configure.log 2>&1 || fail "configure" "$NB/configure.log"
fi
echo "==> kpathsea"
native_package texk/kpathsea
echo "==> web2c: mf-nowin and gftopk (generates the web2c C)"
native_configure texk/web2c
make -j"$JOBS" -C "$NB/texk/web2c" V=1 mf-nowin gftopk > "$REPO/build/metafont/native-make-web2c.log" 2>&1 \
  || fail "make -C texk/web2c mf-nowin gftopk" "$REPO/build/metafont/native-make-web2c.log"
ls -l texk/web2c/mf-nowin texk/web2c/gftopk texk/web2c/mf0.c texk/web2c/mfini.c texk/web2c/mf-pool.c texk/web2c/gftopk.c
echo "==> native mf-nowin: $(texk/web2c/mf-nowin --version | head -1)"
echo "==> native gftopk: $(texk/web2c/gftopk --version | head -1)"
