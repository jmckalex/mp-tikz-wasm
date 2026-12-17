#!/usr/bin/env bash
# extract-xetex-vendor.sh — the sources XeTeX needs besides TeX Live's: every
# `extra NAME SHA256 URL` line of vendor/SOURCES.lock is downloaded into
# vendor/downloads (unless there already), verified, and extracted into
# vendor/<NAME without .tar.*> (fontconfig-2.18.4, expat-2.11.0).
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOCK="$REPO/vendor/SOURCES.lock"
DL="${VENDOR_DL:-$REPO/vendor/downloads}"
mkdir -p "$DL"
grep '^extra ' "$LOCK" | while read -r _ NAME SHA URL; do
  if [ ! -f "$DL/$NAME" ]; then
    echo "==> downloading $NAME"
    curl -sSfL --connect-timeout 20 --retry 1 -o "$DL/$NAME.part" "$URL"
    mv "$DL/$NAME.part" "$DL/$NAME"
  fi
  ACTUAL="$(shasum -a 256 "$DL/$NAME" | cut -d' ' -f1)"
  [ "$ACTUAL" = "$SHA" ] || { echo "error: sha256 mismatch for $NAME (expected $SHA, got $ACTUAL)" >&2; exit 1; }
  DEST="$REPO/vendor/${NAME%.tar.*}"
  if [ -d "$DEST" ] && [ "${1:-}" != "--force" ]; then echo "==> $NAME verified; $DEST exists"; continue; fi
  echo "==> $NAME verified; extracting into $DEST"
  rm -rf "$DEST"; mkdir -p "$DEST"
  tar -xf "$DL/$NAME" -C "$DEST" --strip-components=1
done
