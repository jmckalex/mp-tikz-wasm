#!/usr/bin/env bash
# build-ghostscript.sh — put the pinned Ghostscript modules into dist/:
#   - dist/ghostscript/ (gs.mjs, gs.wasm, LICENSE, COPYING, SOURCE.md): the lean build,
#     which dvisvgm loads when a document's PostScript needs it (src/ts/ghostscript.ts);
#   - dist/ghostscript-pdf/ (the same five files): the lean-pdf build, with pdfwrite,
#     which ps2pdf() loads when it is called (src/ts/core.ts).
# The files come from vendor/ghostscript/ and vendor/ghostscript-pdf/, filled and
# checked by scripts/vendor-ghostscript.sh against the two sections of
# vendor/GHOSTSCRIPT.lock. Ghostscript is AGPL; it stays a separate module and is
# never linked into the engines here.
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOCK="$REPO/vendor/GHOSTSCRIPT.lock"
# the lock's lines in one section ('' = the lean build's, before any `section` line)
section() { awk -v s="$1" '$1 == "section" { cur = $2; next } cur == s' "$LOCK"; }
"$REPO/scripts/vendor-ghostscript.sh" || true

# ---- dist/ghostscript: the lean build, for dvisvgm ------------------------------------
V="$REPO/vendor/ghostscript"
OUT="$REPO/dist/ghostscript"
if [ ! -f "$V/gs.js" ] || [ ! -f "$V/gs.wasm" ]; then
  echo "  ghostscript: vendor/ghostscript/gs.{js,wasm} not available (GS_DIR?); dist/ghostscript not built, PostScript stays skipped" >&2
  rm -rf "$OUT"
else
mkdir -p "$OUT"
cp "$V/gs.js" "$OUT/gs.mjs"
cp "$V/gs.wasm" "$V/LICENSE" "$V/COPYING" "$OUT/"
{
  echo "# Ghostscript for mp-tikz-wasm"
  echo
  echo "Ghostscript 10.08.0 (Artifex Software), built to WebAssembly by the Ghostscript"
  echo "port (lean variant: the PostScript and PDF interpreters, %rom% fonts and init"
  echo "files, no output devices), loaded by mp-tikz-wasm's dvisvgm through a narrow"
  echo "bridge when a document carries PostScript. Licence: GNU AGPL v3 (COPYING;"
  echo "LICENSE says which parts it covers)."
  echo
  echo "Corresponding source: the Ghostscript port's tree at commit"
  echo "$(section '' | awk '$1 == "commit" { print $2 }'), released beside this module as"
  echo "mp-tikz-wasm-ghostscript-<version>-source.tar.gz. It holds the Ghostscript 10.08.0 source"
  echo "(https://github.com/ArtifexSoftware/ghostpdl-downloads/releases/tag/gs10080) with the port's"
  echo "changes applied (a new svg output device, not built into this lean variant, and a"
  echo "dependency fix in pdf/pdf.mak), its build script (build.sh; this module is VARIANT=lean)"
  echo "and its JS wrappers. To rebuild it: unpack the archive and run \`VARIANT=lean ./build.sh\`"
  echo "with Emscripten 6.0.0; the output is dist/lean/gs.js and gs.wasm."
  echo "The files built from it, as pinned in mp-tikz-wasm's vendor/GHOSTSCRIPT.lock:"
  echo
  section '' | grep -E '^gs\.(js|wasm) ' | awk '{ print "    " $1 "  sha256 " $2 }'
} > "$OUT/SOURCE.md"
ls -l "$OUT"
fi

# ---- dist/ghostscript-pdf: the lean-pdf build, for ps2pdf() ------------------------------
V="$REPO/vendor/ghostscript-pdf"
OUT="$REPO/dist/ghostscript-pdf"
if [ ! -f "$V/gs.js" ] || [ ! -f "$V/gs.wasm" ]; then
  echo "  ghostscript-pdf: vendor/ghostscript-pdf/gs.{js,wasm} not available (GS_DIR?); dist/ghostscript-pdf not built, ps2pdf() says so" >&2
  rm -rf "$OUT"; exit 0
fi
COMMIT="$(section ghostscript-pdf | awk '$1 == "commit" { print $2 }')"
EPOCH="$(section ghostscript-pdf | awk '$1 == "source-date-epoch" { print $2 }')"
mkdir -p "$OUT"
cp "$V/gs.js" "$OUT/gs.mjs"
cp "$V/gs.wasm" "$V/LICENSE" "$V/COPYING" "$OUT/"
{
  echo "# Ghostscript with pdfwrite for mp-tikz-wasm"
  echo
  echo "Ghostscript 10.08.0 (Artifex Software), built to WebAssembly by the Ghostscript"
  echo "port (lean-pdf variant: the lean variant's PostScript and PDF interpreters, %rom%"
  echo "fonts and init files, plus the pdfwrite device), loaded by mp-tikz-wasm's ps2pdf()"
  echo "when it is called, to turn PostScript (dvips()'s) into PDF. Licence: GNU AGPL v3"
  echo "(COPYING; LICENSE says which parts it covers)."
  echo
  echo "Corresponding source: the Ghostscript port's tree at commit"
  echo "$COMMIT, released beside this module as"
  echo "mp-tikz-wasm-ghostscript-pdf-<version>-source.tar.gz. It holds the Ghostscript 10.08.0 source"
  echo "(https://github.com/ArtifexSoftware/ghostpdl-downloads/releases/tag/gs10080) with the port's"
  echo "changes applied (its README.md lists them; for this variant, the subset-font prefix hashed"
  echo "in 64 bits, as native 64-bit builds do), its build script (build.sh; this module is"
  echo "VARIANT=lean-pdf) and its JS wrappers. To rebuild it: unpack the archive and run"
  echo "\`SOURCE_DATE_EPOCH=$EPOCH VARIANT=lean-pdf ./build.sh\` with Emscripten 6.0.0 (the"
  echo "epoch is the commit's time, stamped on the built-in file system); the output is"
  echo "dist/lean-pdf/gs.js and gs.wasm."
  echo "The files built from it, as pinned in mp-tikz-wasm's vendor/GHOSTSCRIPT.lock:"
  echo
  section ghostscript-pdf | grep -E '^gs\.(js|wasm) ' | awk '{ print "    " $1 "  sha256 " $2 }'
} > "$OUT/SOURCE.md"
ls -l "$OUT"
