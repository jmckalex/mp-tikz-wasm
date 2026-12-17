#!/usr/bin/env bash
# vendor-ghostscript.sh — copy the pinned Ghostscript wasm builds (and, if
# present, their native libraries for the golden oracles) from the Ghostscript
# port, checking every file against vendor/GHOSTSCRIPT.lock. The port builds them
# (its own build.sh); this only pins them. The lock has two sections:
#   - the lean build (VARIANT=lean, dvisvgm's PostScript), into vendor/ghostscript/;
#   - after `section ghostscript-pdf`, the lean-pdf build (VARIANT=lean-pdf, with
#     pdfwrite, for ps2pdf()), into vendor/ghostscript-pdf/.
# Each gets its own corresponding source, the `git archive` of its commit.
#
#   GS_DIR=~/Source/ghostscript scripts/vendor-ghostscript.sh
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GS_DIR="${GS_DIR:-$HOME/Source/ghostscript}"
LOCK="$REPO/vendor/GHOSTSCRIPT.lock"
status=0

# vendor_section NAME OUT: the lock's lines in section NAME ('' = the lean build's, before
# any `section` line) into OUT, then OUT/source.tar.gz from the section's commit
vendor_section() {
  local section="$1" OUT="$2" COMMIT="" name sha from dest src got
  mkdir -p "$OUT/native"
  while read -r name sha from; do
    case "$name" in ''|'#'*|source-date-epoch) continue;; commit) COMMIT="$sha"; continue;; esac
    dest="$OUT/$name"
    if [ -f "$dest" ] && [ "$(shasum -a 256 "$dest" | cut -d' ' -f1)" = "$sha" ]; then continue; fi
    src="$GS_DIR/$from"
    if [ ! -f "$src" ]; then
      case "$name" in native/*) echo "  (optional) $name: $src not found; the golden oracle runs without Ghostscript" >&2; continue;; esac
      echo "error: $src not found (set GS_DIR to the Ghostscript port)" >&2; status=1; continue
    fi
    got="$(shasum -a 256 "$src" | cut -d' ' -f1)"
    if [ "$got" != "$sha" ]; then
      echo "error: $from has sha256 $got, the lock says $sha; re-pin vendor/GHOSTSCRIPT.lock deliberately if the port was rebuilt" >&2
      status=1; continue
    fi
    cp -p "$src" "$dest"; echo "  $name"
  done < <(awk -v s="$section" '$1 == "section" { cur = $2; next } cur == s' "$LOCK")
  # The corresponding source of gs.wasm (AGPL section 6): the port's tree at the pinned
  # commit, which holds the unmodified Ghostscript 10.08.0 source, the port's changes and
  # its build script. Made with `git archive`, so it is exactly that commit; remade only
  # when the commit changes.
  if [ -n "$COMMIT" ]; then
    if [ "$(cat "$OUT/source.commit" 2>/dev/null)" = "$COMMIT" ] && [ -f "$OUT/source.tar.gz" ]; then :
    elif git -C "$GS_DIR" cat-file -e "$COMMIT^{commit}" 2>/dev/null; then
      git -C "$GS_DIR" archive --format=tar.gz --prefix="ghostscript-wasm-${COMMIT:0:7}/" -o "$OUT/source.tar.gz" "$COMMIT" 2>/dev/null
      echo "$COMMIT" > "$OUT/source.commit"; echo "  source.tar.gz (commit ${COMMIT:0:7})"
    else
      echo "error: commit $COMMIT is not in $GS_DIR; the module cannot be released without its source" >&2; status=1
    fi
  fi
}

vendor_section '' "$REPO/vendor/ghostscript"
vendor_section ghostscript-pdf "$REPO/vendor/ghostscript-pdf"
exit $status
