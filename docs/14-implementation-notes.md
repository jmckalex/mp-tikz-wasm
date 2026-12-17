# 14 — Implementation notes

What was built, what was learned, and where the implementation knowingly
differs from the plan or from native `mpost`. Written 2026-09-12 after the
first complete build; read it together with `docs/13-verified-findings.md`.

## 1. What exists

| Piece | Where | State |
| --- | --- | --- |
| Vendored, pinned TeX Live 2025 source | `vendor/` via `scripts/extract-vendor.sh`, `vendor/SOURCES.lock` | done |
| Patches to upstream | `patches/0001…0009` | 9 patches, see §3 |
| `ctangle` built from the vendored CWEB | `Makefile` (`build/native-tools`) | done; capacities raised with `sed` |
| Native `libmplib.a` + L0 contract harness | `make contract`, `test/contract/contract.c` | 46 checks |
| `mplib.wasm` | `make wasm` → `dist/mplib.{mjs,wasm}` | 1.22 MB |
| `tex.wasm` (pdfTeX, DVI mode) | `scripts/native-texlive.sh` + `scripts/build-tex-wasm.sh` | 1.13 MB |
| texmf tree, formats, bundles | `scripts/build-texmf.sh`, `make-formats.mjs`, `build-bundles.mjs` | 1385 files, 3 formats, 6 bundles |
| TypeScript library, worker, CLI | `src/ts` → `dist/*.js` | done |
| Demo site | `site/`, `npm run demo` | done |
| Tests | unit (179), e2e, golden (15/15 byte-identical), `mtrap` | see §4 |

## 2. Design decisions taken during implementation

**`tex.wasm` took Route B** (docs/03 §4.2): the native TeX Live build is run
once (`scripts/native-texlive.sh`, `make -C texk/web2c pdftex` only) to obtain
the web2c-generated C, and `scripts/build-tex-wasm.sh` compiles those files
plus kpathsea, `lib/`, `libmd5`, `synctex` and pdfTeX's own sources with `emcc`,
using Emscripten's zlib/libpng ports. xpdf (PDF image inclusion) is replaced
by a 20-line stub (`src/c/tex/pdftoepdf-stub.c`); it can never be reached in
DVI mode. Total effort: about two hours, not the feared two days — the
generated C is plain C99.

**kpathsea keeps working unchanged** inside the wasm filesystem: a fixed
`bundles/texmf.cnf` roots everything at `/texmf`, `MKTEX* = 0` stops it from
trying to `fork` helpers, `thisProgram: '/bin/pdftex'` gives it an `argv[0]`
whose directory exists, and the bundle loader writes an `ls-R` database for the
merged tree so no directory walks are needed.

**Lazy loading is a MEMFS node with a size and no bytes**
(`src/ts/vfs/lazyfs.ts`): `stat()`, `readdir()` and kpathsea's `ls-R` lookups
work before anything is fetched; the first `read()` fetches synchronously (a
sync XHR in the Worker, `readFileSync` in Node) and the node becomes an
ordinary file. On the browser main thread there is no synchronous fetch, so
in-process mode prefetches every file of the loaded bundles.

**Formats are built by the wasm engine itself**, in Node, at bundle-build
time. `latex.fmt` is 2.2 MB with US English hyphenation only (TeX Live's is
3.6 MB with all patterns).

**Rendering is deferred** (docs/01 §4): the run collects `mp_edge_object`s and
the backends are invoked afterwards. Patch 0009 records the `prologues` and
`mpprocset` internals per figure at shipout time so the deferred backend
reproduces what an immediate one would have written.

**`make_text` results are one line.** mplib injects the returned string as a
one-line pseudo-file; an `.mpx` chunk is several lines. Newlines are joined
with spaces when serving (chunks contain no comments, so this is safe).

**Cache keys canonicalise whitespace.** The pre-scan sees `mpto`'s raw block
text; `make_text` receives mplib's trimmed, newline-to-space converted text.
Both are collapsed to single spaces before hashing so they agree; two snippets
differing only in whitespace share a chunk (TeX would typeset them the same
outside verbatim material).

**`input` files are spliced at their statement position** in the pre-scan, so
a `verbatimtex` inside `texnum.mp` (pulled in by `graph.mp`) is in the chain of
later `btex` blocks exactly as at run time. Without this, `graph.mp` documents
needed a second TeX run.

**`autoEnd`**: the driver executes `input <job>; end.` so a file that forgets
`end` finishes cleanly instead of aborting with "no legal end found". Off with
`autoEnd: false`.

## 3. Upstream defects found

All present in TeX Live 2025 (MetaPost 2.11) and in master (3.00-dev):

1. `psout.w` `mp_read_psname_table`: `static int isread` — a second `MP`
   instance in one process never reads the font map and then overflows the
   stack in the Type 1 code (patch 0003). Any multi-instance embedding hits it.
2. `mp.w`, the `extensions=1` scanner: `if (loc < limit - 4)` never matches an
   `etex` that ends a line; the rest of the file is swallowed (patch 0004).
3. `mp.w`, same scanner: requires a space before `etex`, unlike `mpto`; TeX
   Live's own `texnum.mp` writes `btex$-$etex` (patch 0008).
4. `svgout.w`: `stroke-miterlimit` for `filldraw` objects read through the
   wrong struct type — uninitialised memory (patch 0005). The oracle prints
   `0.000000`; we print the real value; the golden runner normalises it.
5. `mpxout.w`: `mpto`'s prologue is a printf format containing `%\n`. glibc
   prints the `%`, BSD libc drops it, musl prints nothing (patch 0007).
6. `psout.w` `make_subset_tag`: hashes in `unsigned long`, so 32-bit builds
   produce different font subset tags (patch 0006). Also the "crc32" is not a
   CRC; only the last ~15 characters of the input influence the tag.
7. `mp_open_mem_name` appends `.mp` unless the name ends in a 4-character
   `.mp`-containing suffix — pass `mem_name` without `.mp` (not patched).

## 4. Conformance

* **Golden corpus** (`test/golden/cases`, `node scripts/golden.mjs`): 15 cases
  covering paths, pens, fills, transforms, clipping/bounds, tier-0 labels,
  plain-TeX and LaTeX labels, `boxes`/`graph`, macros and loops, colours and
  specials, multiple figures, a mid-file `verbatimtex`, and error recovery.
  EPS and SVG are byte-identical to `mpost` run with the same frozen date
  (`-s year=2025 -s month=1 -s day=1 -s time=0`), except for the normalised
  `stroke-miterlimit` above.
* **`mtrap`**: `mtrap.mp` from `triptrap/` runs through the library in ini
  mode; `mtrap.0`, `mtrap.1`, `writeo`, `writeo.2` are identical to native
  MetaPost 2.11's modulo `%%CreationDate`, and the log differs only in the
  documented allowable ways (banner, memory/string statistics) plus one
  consequence of the library design: the run does not write figure files while
  it executes, so `mtrap.mp`'s `readfrom` of its own output reads nothing.
  The other half of the trap test (`trap.mp` with terminal input in
  `errorstopmode`) needs an interactive terminal and is not applicable to the
  non-interactive library.
* **`.mpx`**: `reference/mpx-samples/latex-math.mp` → our `mpto` → oracle
  `latex` → our `dvitomp` reproduces the committed `.mpx` byte for byte
  (contract harness); `tex.wasm` reproduces the oracle's DVI byte for byte
  except the timestamp comment.

## 5. Known differences from native `mpost`

* A document cannot `readfrom` its own figure output during the run (see §4).
* `outputformat:="png"` is not supported (no cairo); `binary`/`interval`
  number systems are not built (no GMP/MPFR).
* Worker mode cannot forward the `runScript`, `makeText` and `onFindFile`
  callbacks; providing one selects in-process mode. (Docs/01 §2's
  `Atomics.wait` bridge is not implemented.)
* Snippet cache is in-memory per instance; no IndexedDB persistence yet.
* `-recorder` writes an empty `.fls`; the opened-file list is available from
  the C API but not yet plumbed to the CLI.

## 6. Numbers

Measured on an Apple M-series laptop, Node 23 (`scripts/smoke-api.mjs`):
instantiate + bundles 50 ms; geometry figure 14 ms (plain.mp parse included,
so no memory-snapshot optimisation is needed — open question Q2 is answered);
`label()` with outlines 6 ms; plain TeX label cold 115 ms, LaTeX + amsmath
cold 185 ms, warm 5 ms; 40 labels cold 62 ms with one TeX run; one label
edited 91 ms with one TeX run of one page. `plain.fmt` builds in 45 ms,
`latex.fmt` in 4.5 s.

## 7. The TikZ/PGF pipeline (added after the first build)

`mp.latex(source)` typesets a complete document with `tex.wasm` and converts
every DVI page with `dvisvgm.wasm` — the real dvisvgm 3.4.3 from the same
TeX Live source, compiled with `scripts/build-dvisvgm-wasm.sh` the same way as
`tex.wasm`: a native configure supplies `config.h`, everything else is compiled
with `em++` (`-std=c++17 -fwasm-exceptions`, legacy wasm EH so the Emscripten
FreeType port builds), FreeType and zlib come from Emscripten's ports, kpathsea
objects are shared with `tex.wasm`, potrace/clipper/md5/xxHash/woff2/brotli are
the bundled copies. Ghostscript is compiled out (`DISABLE_GS`), so PostScript
specials are ignored. The build is `-Oz` (2.7 MB).

Things learned:

* **Object names must come from the whole path.** `src/Font.cpp` and
  `libs/woff2/src/font.cc` collide on a case-insensitive filesystem.
* **Upstream's `DISABLE_WOFF` does not compile** (a duplicate constructor in
  `FontWriter.cpp`); WOFF support is left enabled instead, which also gives
  `fonts: 'woff2'` for free.
* **PGF's default DVI driver is `dvips`**, whose `ps:` specials dvisvgm can only
  interpret through Ghostscript — without it the SVG has text and nothing else,
  and native dvisvgm without libgs behaves identically, so the golden test was
  green while the pictures were empty. The library prepends
  `\def\pgfsysdriver{pgfsys-dvisvgm.def}` on the first line (no line-number
  shift) so PGF emits SVG specials; the oracle runs get the same line.
* **PGF needs e-TeX.** Knuth's `tex` (and our `plain.fmt`) fail inside
  `pgfutil-common.tex` on `\ifcsname`; `engine: 'plain'` therefore means
  `etex.fmt` (TeX Live's `etex`), and `engine: 'tex'` is the Knuth-compatible
  format for anyone who wants it.
* **dvisvgm emits glyph definitions in unordered-container order**, which
  differs between libc++, libstdc++ and wasm32. `scripts/golden-tikz.mjs`
  sorts the `<path id='gN-M'>` lines inside `<defs>` before comparing;
  everything else is byte-identical.
* kpathsea inside dvisvgm needs the same `argv[0]` trick (`/bin/dvisvgm`),
  `TEXMFCNF`, and `--no-mktexmf`; its map lookup finds `pdftex.map` /
  `ps2pk.map`, which `build-texmf.sh` now generates next to `mpost.map`.

Bundles gained `lm-fonts` (Latin Modern Type 1 with T1/TS1 encodings, 14 MB
raw, fetched per font), and `latex-extra` gained pgfplots, standalone,
varwidth, preview and the plain-TeX pgf front end. `latex.fmt` is unchanged.

Golden corpus: `test/golden/tikz/*.tex` — axes/plot with calc, nodes and
edges, shadings/patterns/clip/opacity, pgfplots, Latin Modern T1 text with
amsmath, plain TeX with `\input tikz`, and a two-page article; 7/7
byte-identical to `latex` (or `etex`) + `dvisvgm` from TeX Live 2025.

## 8. The tikzjax replacement: tags and the snapshot

`src/ts/auto.ts` (`dist/auto.js`) renders `<script type="text/tikz">`,
`<script type="text/metapost">`, `<tikz-diagram>` and `<metapost-diagram>`
into SVG on load and on later insertion, wraps bare bodies in a standalone
document or a single figure, caches results in IndexedDB by content hash, and
exposes `window.mpTikzWasm`. Custom elements hold HTML, so `<` must be
written `&lt;` in them; script tags are raw, which is why tikzjax uses them.

`tikz.fmt` is the pre-warmed format. Building it taught three things:

* `&latex` on the command line is not honoured in `-ini` mode (neither by the
  host pdftex nor by `tex.wasm`), and `-fmt=latex -ini` dumps a bare format.
  `tikz.ini` therefore reproduces `latex.ini` and redefines `\dump` so that
  `latex.ltx`'s own final `\dump` first `\input`s the snapshot preamble.
  `latex.ltx` refuses to start unless `{` still has catcode 12, so the
  wrapper resets the catcodes it needed for its `\def` before `\input latex.ltx`.
* PGF loads its dependencies with `\usepackage`, which `latex.ltx` forbids
  before `\documentclass`; the snapshot sets `\let\usepackage\RequirePackage`
  (the document's `\documentclass` restores the real one).
* Preloading is only invisible if the libraries are purely definitional and
  the object counters are reset. `bending` changes curved arrows, `babel`
  changes catcode handling, `\pgfplotsset{compat=1.18}` changes pgfplots
  defaults — all left out. Loading the libraries allocates pgf/svg ids, so
  `\pgf@sys@id@count`, `\pgf@sys@svg@objectcount`, `scopecount` and
  `type@count` are zeroed before the dump; without that, clip paths were
  named `pgfcp9` instead of `pgfcp1`. `scripts/golden-tikz.mjs` runs every
  case with and without the snapshot and requires identical pages.

Profiling the per-run cost (`stats.texSetupMs` / `texMainMs` /
`instantiateMs`) showed that installing the bundle tree into each fresh
Emscripten filesystem — ~2300 lazy nodes plus the ls-R text — cost 50–75 ms
per TeX run and again per dvisvgm run, more than the snapshot saved.
`BundleSet.install` now creates directories and files on demand through a
`lookup` hook on directory nodes, so a run pays for the files it touches:
setup fell to 1–2 ms and a dvisvgm run from ~80 ms to ~13 ms. A tiny TikZ
document now costs about 100 ms of TeX with the snapshot.

Two more things the tag renderer taught: `input boxes` *inside* a figure
makes MetaPost recurse until its input stack overflows — native `mpost`
prints the same "input stack overflow" — so `wrapMetaPost` hoists `input`
statements above `beginfig`; and mplib handles that limit with a hard
`exit(1)` rather than an error, which Emscripten surfaces as an `ExitStatus`
exception. The core now catches it and reports a fatal diagnostic carrying the
last lines the engine printed, instead of failing the whole call.

**Live custom elements (session 11).** `<tikz-diagram>` and
`<metapost-diagram>` used to render once: the source was read from
`textContent`, the children were replaced by the figure, and a `WeakSet`
turned every later call away, so editing an element left raw text and no
figure. Each one now carries a small state in a `WeakMap` (the source, the
key of the last request, its `<figure>`, a generation counter, a debounce
timer) and its own `MutationObserver` on child list, character data and
attributes. The design points:

- **The source lives in the state, not the DOM**, because the children are the
  figure. New text nodes are absorbed into the source and removed, leaving the
  figure; the `source` property reads and writes the state.
- **Our own writes are not edits.** Records whose target is the figure or
  inside it are skipped, and `takeRecords()` discards what re-appending the
  figure queues. Presentational attributes (`class`, `style`, `id`, `aria-*`,
  …) are ignored; any other attribute can change the output.
- **Stale results are dropped.** Each render takes a generation number and
  paints only if it is still the latest; the engine queue is serial, so a burst
  of edits costs at most the render in flight plus one. Debouncing
  (`data-debounce`, default 200 ms) keeps a keystroke stream to one render.
- **An equal request is skipped** (the figure hash plus `show-console`), so a
  no-op assignment or a presentational change does not flash the figure.
- **`figures()` tracks what is shown.** A superseded, overtaken or emptied
  figure is forgotten once no `figure[data-figure]` on the page shows it, so
  `saveFigures()` does not write files for diagrams that are gone.

Checked in Chrome on a test page: `textContent`, `source`, filling an empty
element, a `data-border` change, a `class` change (no render), an unchanged
source (no render), five edits 20 ms apart (one render), a move in the
document (no render), an error and its fix (the console goes away), and an
edit landing while a slow render was in flight (only the second result
painted). `tags.html?live` renders its 13 figures as before. The script forms
are unchanged: they are replaced by their figure and render once.

**Ids, classes and `data-replace` (session 11).** `bundles/tex/tikzlibrarysvg.attributes.code.tex`
(copied to `tex/generic/mp-tikz-wasm/`, so it rides in `tex-plain`) gives TikZ
`svg class`, `svg id` and `svg attributes`. Raw `dvisvgm:raw` specials would
work but need balancing and misbehave under other drivers; instead the keys
feed `\pgfsys@svg@rdf`, the string the SVG drivers write into the start tag of
the id-scope `<g>` PGF opens for every scope, path and node (the RDFa hook of
TikZ's `rdf` library). The library redefines `\tikz@clear@rdf@options` and
`\tikz@do@rdf@pre@options` as a superset of what `rdf engine on` sets, so the
two libraries coexist unless `rdf engine on` runs after it. A clip path gets
no id scope (`\tikz@finish`), so its attributes are cleared rather than left in
the global for the next element. Under pdfTeX `\pgfsys@svg@rdf` is undefined
and the keys do nothing: a native pdflatex build is clean.

`data-replace` swaps a custom element for its `<svg>` root(s) after a
successful render, carrying `id`/`class`/`style`, and marks each root
`data-figure` (what `forgetIfUnshown()` now looks for, on any element). The
swap happens before the rendered event, so a listener sees the final DOM; the
live state's observer is disconnected. Checked with reveal.js 5: fragments
step without `Reveal.sync()`.

## 9. The PGF manual as a stress test

The complete PGF/TikZ manual (`doc/generic/pgf/pgfmanual.tex`, 1181 pages in
TeX Live 2025, `\usetikzlibrary` of essentially every library) typesets through
`mp.latex()` to a DVI byte-identical to native `latex`, in 148 s of TeX and
130 s of dvisvgm (native: 127 s and 227 s), and every SVG page matches native
dvisvgm. `scripts/stress-pgfmanual.mjs` reproduces it. What the reproduction
needed, none of it an engine limitation:

- `pgfmanual.cfg` uses `\ignoreligaturesinfont`, a LuaTeX primitive; under
  pdfTeX it must be guarded with `\ifluatex`. The manual's own comment says to
  build it with lualatex. `\RequirePackage{lmodern}` replaces the EC/cm-super
  fonts, which are not bundled.
- Native `latex` has restricted shell escape, and imakeidx runs makeindex
  through it, so the native build carries a 45-page index. The wasm engine
  cannot spawn anything; the `.ind` file is handed over instead. The manual
  `\include`s 124 chapters, so 124 chapter `.aux` files are part of the state
  a single-pass run must be given, not just the main one.
- PGF's gnuplot plotting (`\pgf@plotgnuplot` in `pgfmoduleplot.code.tex`)
  writes `\pgf@plot@code`, which is only defined when the cached `.gnuplot`
  file already exists; without the `plots/` directory the manual ships this
  is an "Undefined control sequence" in native pdfTeX as well.
- psnfss fonts (Times, Courier, Symbol, Dingbats in the manual) resolve
  through virtual fonts: `ptmb8t.tfm` for TeX, then `ptmb8t.vf` → `ptmb8r.tfm`
  → `utmb8a.pfb` for dvisvgm. A map lookup by the T1 name finds nothing. The
  35 standard fonts are now bundled (`ps-fonts`, 3 MB) together with
  hyperref, url, listings, fp, imakeidx and todonotes.
- dvisvgm is not deterministic run to run: a font used at several sizes is
  defined once and referenced with `<use transform="scale()">`, and which size
  becomes the base changes between runs of the same binary on the same DVI
  (two native runs differ textually on 420 of 1181 pages). The comparison in
  the stress script resolves every glyph to its absolute outline first; with
  that, native-vs-native is 1181/1181 and native-vs-wasm is 1181/1181.
- One of five API runs of the manual hung at 0 % CPU with no active handles
  after the TeX phase; four identical runs completed. Not reproduced, not
  explained.

## 10. LuaTeX

`luatex.wasm` is LuaTeX 1.21.0 (the pinned TeX Live 2025 source; the installed
binaries are 1.22.0) built the same way as pdfTeX: `scripts/native-luatex.sh`
builds it natively in `vendor/native-build` with `make V=1`, records every
compile command into `build/native-luatex-compiles.json`, and
`scripts/build-luatex-wasm.sh` replays them with emcc, substituting our fixed
`c-auto.h`, Emscripten's zlib/libpng ports, no `LUA_USE_DLOPEN`, and our
patched mplib tangle for the native one (LuaTeX links `libmplibcore` without
the SVG/PNG backends and stubs them in `mplibstuff.c`, so `svgout.c` stays
out). Lua 5.3, pplib and zziplib are compiled from the vendored sources with
TeX Live's flags; `zzip/_config.h` needs `ZZIP_SIZEOF_LONG 4`. The C FFI
(`luaffi`, machine code at run time) is replaced by a stub `luaopen_ffi` that
returns an empty table. Everything is C; 340 files, 4.4 MB of wasm.

Two traps: parallel `make` interleaves output, so a compile command can be
glued to the end of a warning line (the recorder scans for `gcc -DHAVE_CONFIG_H`
anywhere in the line); and `lib/main.c` must stay out because `luatex.c` has
its own `main`.

Run in DVI mode with TeX Live's `dvilualatex.ini` / `dviluatex.ini`, the
formats build with the wasm engine (6.5 MB and 1.25 MB, 5 s and 0.4 s). The
texmf needs `luatex85`, `firstaid`, babel's `hyphen.cfg`/`luababel.def`, the
LuaTeX `etex.src` (which checks `language.def` for the `%% e-TeX V2.0;2`
header) and a `language.dat.lua`. `texmf.cnf` gains `TEXINPUTS.dvilualatex`,
`LUAINPUTS` and friends; PGF's graphdrawing Lua tree (212 files) was already
in the bundles under `tex/generic/pgf`.

No OpenType font loader **by default**: `luaotfload` (7 MB of Lua plus a font
database that scans directories) is not in the default bundles. LaTeX's kernel
probes for it at the start of every job, prints "Error in luaotfload: reverting
to OT1" into the log and falls back to the Type 1 fonts; that line is filtered
from the diagnostics. §15 adds it as the opt-in `opentype` bundle — the probe
then succeeds and `fontspec` works, which is exactly why it stays opt-in.
Consequence for the oracle comparison: TeX Live's `dvilualatex` format does
load luaotfload and sets OpenType Latin Modern by default, so a golden case
must pin `\usepackage[T1]{fontenc}\usepackage{lmodern}` to compare equal —
with that, the five-page graphdrawing case (layered, spring, tree and circular
layouts plus `\directlua`) is byte-identical after dvisvgm. A graphdrawing
document takes ~600 ms in LuaTeX against ~150 ms for a comparable pdfTeX one.

`engine: 'auto'` selects LuaTeX when the source mentions graphdrawing,
`\usegdlibrary`, `\directlua`, `\latelua`, luacode or luatexbase; the tags
add `data-gdlibraries` (which also implies the graphdrawing library) and
`data-engine`; the CLI has `--engine`. `\usepackage[T1]{fontenc}` loads the EC
metrics before anything can redirect it, so `fonts/tfm/jknappen/ec` (2 MB of
TFM) is bundled now; the cm-super outlines are not.

## 11. The per-instance leak (patches 0010, 0011 and 0012)

The live-graphics page renders one MetaPost instance per animation frame. It
died after a couple of minutes: 3,000 frames in Node grew the process by
640 MB. `test/leak/leaktest.c` (30 instances through the shim, under macOS
`leaks`) put it at 319 KB per instance, and the roots were all inside mplib:
token lists of macro bodies (`mp_scan_def`), variable values and their
dependency lists, hanging off the symbol table. `mp_finish` destroys the
symbol *entries* but never what they point to — the source says "symbols are
not freed until the end of the run" — which is invisible when the process
exits and unnoticed by LuaTeX, which keeps one instance alive. Patch 0010
walks the symbol table before teardown and releases each symbol the way a
redefinition does (`mp_clear_symbol`), then also frees the preload file
handle, the log-stream wrapper, `name_of_file`, the `temp_val`, `zero_val`
and `inf_val` nodes and the `id_lookup_test` symbol (whose name points into
the input buffer and must not be freed), and fixes a leaked buffer in
`mp_open_mem_name` and the file name in `mp_load_preload_file`. Patch 0011
fixes `mp_make_string`, which inserts a *copy* into the string tree and
dropped its own struct. The shim leaked too: the exported edge objects were
never tossed (`mp_gr_toss_objects`); a comment claimed `mp_finish` freed
them, which was never true.

Result: 1.2 KB per instance, and that residual was asked for too. The
`leaks` stacks for it pointed at assignments inside `beginfig` and were a
red herring: MetaPost recycles value nodes through a free list, so a leak
report names where a block was *first* malloc'd, not who lost it. What
found the real sites was bisecting the MetaPost source in the harness
(`leaktest.c` now takes a file): a bare `shipit;` reproduced every byte.
Patch 0012 fixes the three causes:

- **Four value nodes per shipped figure.** `mp_do_ship_out` stores the
  figure's `charwd`, `charht`, `chardp` and `charic` in the `tfm_width`,
  `tfm_height`, `tfm_depth` and `tfm_ital_corr` arrays for a possible TFM
  file. The loop that freed them at teardown is commented out upstream
  ("double free errors, bug tracker id 831"): once `fontmaking` has massaged
  the arrays they point into shared sorted lists and at `zero_val`, so
  freeing entry by entry double-frees. The patch frees each *distinct*
  pointer once, skipping `zero_val` and `inf_val`, which is right in both
  states; it also frees the originals that the massaging replaced and the
  TFM file name, so a `fontmaking:=1` job is clean too.
- **The `jump_buf`.** The standalone entry points `mp_svg_ship_out`,
  `mp_ps_ship_out` and `mp_png_ship_out` — what the shim calls to render a
  figure after the run — install a fresh `jump_buf` for their own error
  recovery without freeing the one `mp_execute` left: 208 bytes per figure.
- **`mp_free` order.** It ran `@<Free table entries@>` (`bad_vardef`,
  `dep_head`, the list heads, `temp_val` and friends) *after*
  `@<Dealloc variables@>` had drained the node free lists, so those nodes
  were pushed onto lists nobody would walk again. The block now runs before
  the drain; 0010's explicit release of `temp_val`, `zero_val` and `inf_val`
  became redundant and is harmless.

Measured: `leaks` reports 0 bytes over 31 instances, also for a fontmaking
job and an empty job; AddressSanitizer is clean; 200,000 consecutive jobs on
one wasm engine leave the allocator's bytes in use unchanged
(`scripts/soak-memory.mjs`, which reads the new `mpwasm_heap_in_use`
export). `test/e2e/memory.test.ts` now asserts that 300 runs leave nothing
allocated. The TikZ path was checked the same way (`--tikz`, under
`node --expose-gc`): TeX and dvisvgm are instantiated fresh per job and
dropped, and over 600 documents the JS heap, external memory and
ArrayBuffers stay flat while process RSS levels off (the last 300 runs added
21 MB after the first 300 added 317 MB) — reclamation lag, not retention.
The live page keeps recycling each animation's engine every 30,000 frames
as a safeguard only. Lessons: the plan's soak test was on the
list and not done; a comment asserting what a library frees is not
evidence; and a leak tool's allocation stack is the block's first owner,
not its last.

## 12. Logging (session 5)

What was learned adding the levelled console log (`docs/08` §4 has the
user-facing table).

- **mplib does not let the embedder see the terminal as it goes.** In
  non-interactive mode `mp_initialize` applies `set_callback_option` for
  every I/O callback and *then* overwrites them all with the `mplib_*`
  in-memory versions (`@<Prepare function pointers for non-interactive
  use@>`), so an `opt->write_ascii_file` is silently discarded. The only
  hook point is after `mp_initialize`: swap `mp->write_ascii_file` on the
  instance (which means including `mpmp.h`, the internal header; it only
  needs `avl.h` and `mplib.h`, both already on the include path). The
  wrapper forwards to the saved original so `run_data.term_out` still fills,
  and splits the terminal stream into lines because MetaPost writes it a
  character at a time (`wterm_chr`). The banner is printed inside
  `mp_initialize`, before the swap, so it is replayed from the buffer.
- **The line hook is a JS-library import like the others** (`mpwasm_host_*`
  in `src/c/mpwasm_library.js`), which keeps `-sERROR_ON_UNDEFINED_SYMBOLS`
  honest and means every native harness needs a stub. The contract harness
  now compares the streamed lines with `mpwasm_term_out` byte for byte.
- **Chrome hides `console.debug`** under its "Verbose" filter, off by
  default; someone who set `logLevel: 'debug'` to see the engines' output
  would see nothing. The two verbose levels therefore use `console.log`.
- **The level lives where the records are produced.** In the Worker the
  Logger runs inside the Worker with a sink that posts `{event:'record'}`,
  and `mp.logLevel = …` sends a `setLogLevel` message, so nothing the level
  excludes is ever posted. The level is checked at call time, not at wiring
  time: the engines' `onLine` callbacks and the `termLine` hook are installed
  once, in `init()`.
- **The CLI leaves MetaPost's own errors and warnings out of stderr** because
  the transcript on stdout already carries them (as with `mpost`); TeX,
  dvisvgm, bundle and host records go to stderr at the chosen level. This
  replaced two ad-hoc `console.error` loops with the same intent.
- **Default `warn`**, not `silent`: a page whose figure comes out blank now
  says why in the console without any option; the tests and the build
  scripts pass `logLevel: 'silent'`.

## 13. Saved figures (session 6)

`figures.ts` gives every diagram element one identity, `figureHash()`: six
lowercase base-36 characters of the SHA-256 of its kind, the attributes that
change the output (`fonts`, `tex`, `engine`) and the wrapped document. The
same six characters name the IndexedDB entry, the SVG id prefix (`mpwHASH-`)
and the saved file `figure-HASH.svg`, so a saved SVG is self-contained and
drops into any page. Lowercase because the files pass through
case-insensitive filesystems on the way to a server; base 36 rather than hex
so six characters give two billion values.

The engine build is left out of the hash on purpose. The old IndexedDB key
included `mp.version`, but that string is only known once the engine has
started, and the key was computed *before* the cache lookup — so for every
figure on a static page it was the placeholder `mp-tikz-wasm`, and the
"invalidate on upgrade" intent never actually worked. Now the hash identifies
the source; the IndexedDB store is recreated (version 2) since the keys
changed; and a library upgrade that changes output is handled by re-running
`--prerender --force`, which is the honest description of a rare event.

What the browser side does with `data-figures="figures/"`: IndexedDB, then a
`fetch` of the file, then the engine. The fetch treats a non-2xx as a miss,
and also anything that does not start like an SVG document — a single-page
host that answers every path with its index page would otherwise inject HTML
into the figure. The engine is created lazily by the first miss, and the
prefetch scan of the page runs only then, so a page whose figures are all
saved requests no wasm, no bundle manifest and no hot list. (The scan is
guarded on `document` so `AutoRenderer` also works in Node, which is how the
e2e test proves the engine is never started.)

`saveFigures()` prefers `showDirectoryPicker()` (Chrome, Edge): the author
picks the site's `figures/` once and the files land in it. The picker needs
user activation, which the DevTools console grants; a `SecurityError` (or
Firefox and Safari, which have no picker) falls through to a store-only zip
built by `makeZip()` — sixty lines with a CRC-32 table, reproducible
(timestamps fixed at 1980-01-01), verified against `unzip -t` in the unit
test. An `AbortError` means the author cancelled and does not fall through.
The function waits for renders in flight first, so calling it too early
still saves everything.

`mpost-wasm --prerender` (`prerender.ts`) does the same from Node without a
browser. It finds the four tag forms with a scan rather than an HTML parser —
the elements hold text, not markup — reproducing what the DOM gives the tags:
script bodies raw, custom-element bodies and attribute values entity-decoded,
the same trim (`sourceOf`), attributes with `data-` stripped. The engine is
created with the browser's defaults (deterministic, seed 42), not the CLI's
`deterministic: false`, so the bytes are the ones the tags would produce; the
e2e test checks that a saved file and a live render of the same element are
identical. Files that exist are kept (the name is the content) unless
`--force`; nothing is written for a figure that fails, so it is tried again.

One caveat, documented rather than solved: a MetaPost element with several
`beginfig` blocks injects several `<svg>` roots joined by newlines, and that
is what gets saved — exact for the tags, but not a valid single SVG document.
Single-figure elements, the common case, save as valid files.

`site/tags.html` ships with its figures in `site/figures/` and
`data-figures="figures/"`; the deliberately broken figure at the bottom is the
only thing that starts the engines there, and `?live` removes the attribute
before the loader runs (module scripts are deferred, so an inline classic
script can still edit the tag) to typeset everything in the tab.

**The library loads lazily (session 12, 0.3.1).** Saved figures removed the
engines from a fully saved page but not the library: `auto.js` imported
`index.js` statically, 19 modules and 55 KB gzipped, fetched one import level
at a time (on a slow host that chain was seconds before the first saved figure
appeared). `auto.ts` now takes `LOG_LEVELS` from `logger.js` and
`DEFAULT_BUNDLES` from `bundles-config.js`, uses `MetaPost` as a type only, and
does `import('./index.js')` where `AutoRenderer` creates its engine. A saved
page loads `auto.js`, `figures.js` (hash, wrapping), `tex/cache-key.js` (its
SHA-256), `logger.js` and `bundles-config.js`: 5 modules, 17 KB gzipped
(checked in Chrome: no `index.js`, no wasm). The first miss pays one more round
of module requests before the engines start, small beside the wasm.

## 14. LuaTeX rules trapped in DVI mode (session 8)

Every rule shipped by `luatex.wasm` — `\hrule`, `\vrule`, leaders, and in
maths `\sqrt`, `\over`, `\overline`, `\underline` — threw `null function or
function signature mismatch` under both LuaTeX formats. Text without a rule
was fine, which is why it survived the golden corpus (the graphdrawing case
draws no rule) and the e2e suite (nothing ran `engine: 'luatex'`). It was
first reported as "plain LuaTeX traps on any math" with the guess that the
format was to blame; the construct matrix showed the same failures under
`dvilualatex.fmt` and a plain `\hrule` failing too, which moved the suspect
from the format to the ship-out.

The cause is in `luatexdir/tex/backend.h`: the back-end dispatch table is an
array of `backend_function`, typedef'd as the unprototyped `void (*)()`. The
ship-out in `pdf/pdflistout.c` calls `backend_out[rule_node](pdf, p, size,
rule_callback_id)` — four arguments, the arity of the PDF back-end's
`pdf_place_rule` — while `dvi/dvigen.c`'s `dvi_place_rule(pdf, q, size)`
takes three. A native build passes the extra argument in a register nobody
reads. WebAssembly has no such slack: `call_indirect` compares the callee's
type with the call site's, and a three-parameter function called through a
four-parameter signature traps. (The struct argument `scaledpos` is not the
problem: the wasm32 C ABI passes it by pointer at both ends.) Two other
callers, a virtual-font rule packet in `font/vfpacket.c` and `vf.rule()` in
`lua/lfontlib.c`, pass three arguments, so they had the mirror-image mismatch
against the PDF back-end; they are only reachable in PDF mode, which this
project never uses, but the patch fixes them too. Every other slot (glyphs,
the two whatsits, the eight control functions) matches its callers.

The fix is `patches/luatex/0001-backend-dvi-rule-slot-arity.patch`: a
four-parameter wrapper in `backend.c` fills the DVI rule slot and the two
three-argument callers pass four. `scripts/build-luatex-wasm.sh` applies
`patches/luatex/*.patch` to copies under `build/luatex/patched` (the vendored
tree is never modified) and compiles a source from its patched copy under the
same object name and flags, so an incremental build recompiles only the
patched files. The wrapper rather than a prototype change because
`dvi/dvigen.h` is reached through `ptexlib.h` in the vendored directory, where
a patched header would never be found; three `.c` files patch cleanly. The
link flag `-sEMULATE_FUNCTION_POINTER_CASTS` would also have hidden it, at a
cost on every indirect call; the source fix is exact.

Guards: `test/e2e/api.test.ts` now runs `$\sqrt{2}$`, `\over` and `\hrule`
under `luatex` and `\frac`, `\underline` under `lualatex` (written before the
fix, it failed with the trap). The TikZ golden gained `09-luatex-rules` (plain
LuaTeX, every rule construct) and `10-lualatex-rules`, both byte-identical to
TeX Live's `dviluatex` / `dvilualatex` + dvisvgm; `scripts/golden-tikz.mjs`
runs a plain case that needs LuaTeX under `luatex` / `dviluatex`. Case 10 pins
Latin Modern in OT1 rather than T1: the oracle's format loads luaotfload,
which changes the order font ids are allocated, so a page mixing a T1 text
font with the OT1 maths roman comes out with two DVI font numbers swapped —
identical glyphs and positions, different `g3-`/`g4-` ids. That is the
no-luaotfload limitation (§10), not a rule problem; with OT1 the text and the
maths digits share one font and the pages agree.

A side finding from checking the release: the two LuaTeX format dumps are
not reproducible. Two consecutive `build:formats` runs give different
`dviluatex.fmt` and `dvilualatex.fmt` (the four pdfTeX formats are
byte-identical run to run). Decompressed — LuaTeX gzips its formats, which is
why a small difference looks like a wholesale one — the only change is the
order of the `\hyphenation` exception words: LuaTeX keeps them in a Lua table
and walks it at dump time, and Lua 5.3 seeds its string hash from the clock,
so the walk order varies. Same words, same behaviour, different bytes; the
goldens pass with any dump. The consequence is only that the `luatex`
bundle's bytes, and so a release archive's digest, cannot be reproduced from
source (HANDOVER loose end 15). Since `luahbtex-2`, `luatex.wasm` fixes the
seed (§18), and both dumps are reproducible.

## 15. OpenType fonts under LuaTeX (session 9)

`fontspec` with real OTF/TTF faces, from the engine that was already here. No
new engine and no patch: the wasm LuaTeX build has compiled all 160
`luafontloader` sources (the FontForge-derived OpenType reader) and the
`luafflib` binding that exposes them as Lua's `fontloader` table since the
LuaTeX port itself. luaotfload's default `mode=node` shapes in Lua on top of
exactly that, so HarfBuzz — which this build does not have, it is plain
`luatex` rather than `luahbtex` — is only needed for `mode=harf`. What was
missing was the macro and Lua packages, not engine support.

### What ships

`build-texmf.sh` copies four Lua packages (`luaotfload`, `lualibs`,
`luatexbase`, `lua-uni-algos`), `fontspec` and `unicode-math` from
`tex/latex`, `lualatex-math` from `tex/lualatex` (a subtree nothing else here
used, and `\usepackage{unicode-math}` stops dead without it), and the Latin
Modern OpenType family. `lua-uni-algos` is not optional and not obvious: it
supplies `lua-uni-case`, which `luaotfload-database.lua` requires and which
nothing else pulls in.

Two bundles, because they are wanted at different times:

| bundle | holds | size |
| --- | --- | --- |
| `opentype` | the Lua and macro packages, the Unicode tables, and the whole Latin Modern text family, all 72 faces | 19.7 MB nominal, fetched per face |
| `otf-fonts` | `latinmodern-math` (what `unicode-math` wants), and any face later added under `fonts/opentype` or `fonts/truetype` | 0.7 MB |

The whole text family travels with the machinery because `\usepackage{fontspec}`
alone sets up TU-encoded Latin Modern, and the kernel's TU fd files
(`tulmr.fd` and friends, in `tex/latex/base`) name all 72 faces by optical size
and shape: a 12pt class selects `lmroman12-regular` and `-bold` at
`\begin{document}`, `\small` wants `lmroman9`, `\footnotesize` `lmroman8`,
`\LARGE` `lmroman17`, `\textsc` `lmromancaps10`, and NFSS fails the moment a
face is selected that is not there — "not loadable: metric data not found or
bad", after luaotfload has also rebuilt its name database looking for it.
Session 9 shipped the twelve 10pt faces on the reasoning that fontspec's
defaults name them, which is true only of a 10pt document that never changes
size; `\documentclass[12pt]{article}\usepackage{fontspec}` failed at load
(found by the owner through Clew, session 10). Bundle files are fetched one at
a time on demand, so the family's 7.2 MB is a ceiling, not a cost: a document
pays for the faces it selects. `test/e2e/opentype.test.ts` now has a 12pt
document that runs through `\small`, `\footnotesize`, `\textsc`, `\textsl`,
`\large`, `\LARGE` and the sans and mono families with `opentype` alone.

### The Unicode tables

`build-bundles.mjs` had always skipped `tex/generic/unicode-data/` as
build-time-only (it is what the format build reads). That is true of the `.tex`
loaders and false of the `.txt` tables: `luaotfload-multiscript.lua` opens
`Scripts.txt` and `ScriptExtensions.txt` through `kpse.find_file` at run time,
and `lua-uni-algos` builds the name it wants at run time too, so which tables a
document needs is not decidable at build time. All the `.txt` files now ride in
`opentype`; being bundle files they are fetched individually on demand, so 3.3 MB
is a ceiling rather than a cost. This is also why the feature worked against a
mounted `texmfDir` long before it worked from bundles — a mounted tree has the
whole of `unicode-data` in it.

### Why it is opt-in, and it is not about size

LaTeX under LuaTeX probes for luaotfload at start-up, so merely making it
*findable* is enough to make every `lualatex` run load and initialise it.
Measured here on a document with no `fontspec` in it:

| default bundles | first run | fetched |
| --- | --- | --- |
| without `opentype` | 214 ms | 6.6 MB |
| with `opentype` | 396 ms | 11.9 MB |

Graph drawing, which is what most LuaTeX documents here actually want, would
pay that for nothing. So neither bundle is in `DEFAULT_BUNDLES`:

```js
MetaPost.create({ bundles: [...DEFAULT_BUNDLES, 'opentype'] })              // fontspec
MetaPost.create({ bundles: [...DEFAULT_BUNDLES, 'opentype', 'otf-fonts'] }) // and unicode-math
```

`otf-fonts` is separate for a related reason. On the first font request of a
fresh engine instance — whatever the lookup form, `[file]` included, measured
in session 10 — luaotfload looks for its name database and, finding none,
builds one by opening every face on `OPENTYPEFONTS`/`TTFONTS`; a by-name lookup
then reads it, and a lookup that misses forces a rescan. Unseeded, every face
in a loaded bundle is fetched once per instance before the first OpenType page
appears: 72 files and 7.2 MB. What is reached only by `unicode-math` stays in
`otf-fonts` to keep a rescan no larger than it must be, and an application
supplying its own faces at run time wants the machinery and none of the fonts.

**`lua-uni-algos` moved to the `luatex` bundle (session 11).** CI's tree is
TeX Live 2025's final packages, and there the L3 programming layer (2026-01)
makes `expl3.lua` require `lua-uni-stage-tables` whenever LaTeX starts under
LuaTeX. With `lua-uni-algos` in the opt-in `opentype` bundle, every LuaLaTeX
run without it failed before `\begin{document}` -- and did not stop: the error
cascade never reached TeX's 100-error limit, so the run hung (in Node there is
no Worker to terminate). The owner's May 2025 install has the older kernel,
which is why it showed only on CI. The package now rides in `luatex` (default;
its files are fetched on demand, and the older kernel never reads them).

### The prebuilt name database

`scripts/make-fontdb.mjs` (`npm run build:fontdb`, between `build:ts` and
`build:bundles`) removes that scan. It runs one `fontspec` document through the
wasm LuaLaTeX with `build/texmf` mounted as `texmfDir`, catches the
`luaotfload-names.lua.gz` luaotfload writes to `/texmf-var`, and stores it as
`build/texmf/luaotfload/luaotfload-names.lua.gz`, which the `opentype` recipe
claims. `MetaPostCore.installTexmfVar` seeds the per-instance font cache from
`/texmf/luaotfload/` when the cache has no database yet, so it works the same
from bundles (fetched like any bundle file: sync in Node and the Worker,
prefetched on the main thread) and from a mounted `texmfDir`.

Why this is safe:

- **The paths are fixed.** The database records `/texmf/fonts/opentype/...`,
  which is where every instance sees the faces, bundles or `texmfDir` alike.
  It indexes the maths face too; an entry for a face whose bundle is not loaded
  is opened only if a document names that face, and that fails either way.
- **luaotfload checks one thing on load**, the index version (`names.version`,
  6 in luaotfload 3.29), and rebuilds on a mismatch — so an upgraded luaotfload
  with a stale database degrades to the old scan, not to an error.
- **Misses still work.** A name the database lacks triggers luaotfload's own
  rescan, exactly as before. For a host-supplied face that rescan has to read
  the working directory, which needs `scan-local` (see "Supplying a face at
  run time"). Session 11's `\setmainfont{Arial}` over an `addFiles()`d
  `Arial.ttf` only seemed to work: the rescan did not find the family, and
  luaotfload fell back to a file called `Arial`.
- **Reproducible.** luaotfload stamps `meta.created`/`meta.modified` with the
  clock and each face with its mtime; the script sets them to zero (the
  timestamps only decide which faces a rescan re-reads, and in a fresh
  in-memory filesystem that is all of them anyway). The face list is sorted by
  luaotfload, so the bytes do not depend on directory order. Only the `.lua.gz`
  ships: luaotfload falls back to it when there is no `.luc`.

Measured in Node, fresh engine, a 12pt article with bold, `\small` and
`\textsc`: 72 faces / 7.40 MB / 691 ms unseeded, 4 faces / 0.44 MB / 578 ms
seeded; the SVG is byte-identical. The database is 5.6 KB. The e2e test
"starts a fresh engine from the prebuilt name database" guards it, and
`build-bundles.mjs` warns when luaotfload is in the tree but the database is
not (a `build:texmf` without `build:fontdb` afterwards).

### The font cache

Parsing an OpenType face in Lua costs about a second, and every TeX run here
gets a fresh filesystem, so luaotfload was rebuilding its cache from nothing
every time. `MetaPostCore` now carries `/texmf-var` (TEXMFVAR in the bundled
`texmf.cnf`, where luaotfload writes) from one LuaTeX run to the next in a
`Map`, installed in `setup` and collected in `collect`. Repeated renders of one
document went 1052 ms → 430 ms; the cache is 10 files, about 1.7 MB for a single
face, and is logged at `trace`. It lives as long as the instance. Persisting it
across sessions — NODEFS in Node, IndexedDB in the browser — is the obvious next
step and is not done.

### Supplying a face at run time

`addFiles()` writes into `/work`, which is the TeX run's working directory, and
`TEXMFDOTDIR` leads `OPENTYPEFONTS` and `TTFONTS` in the bundled `texmf.cnf`.
So a host hands a face over as bytes and names it with a relative path:

```js
await mp.addFiles({ 'Charter.ttf': bytes });        // e.g. from queryLocalFonts()
await mp.latex(String.raw`\usepackage{fontspec}\setmainfont{Charter.ttf}[Path=./]...`,
               { engine: 'lualatex', fonts: 'woff2' });
```

`fonts: 'woff2'` matters here. The default `paths` mode writes glyph outlines,
which are self-contained but carry no hinting and no text-specific
antialiasing; `woff2` makes dvisvgm embed a subset of the face as `@font-face`
and emit real `<text>`, so the SVG renders through the browser's own text
rasteriser in the same font file the page's CSS loads. Measured on one line of
New York: 34.9 KB of outlines against 6.8 KB of embedded webfont.

**By family name, every style (session 13).** `\setmainfont{Optima}` with an
`addFiles()`d `Optima.ttc` used to set the regular face and silently fall back
to it for bold and italic. luaotfload indexes the working directory only with
`[db] scan-local = true`. Without it, its rescan on the missed name found
nothing, the name was retried as a *file* name (`Optima` → `Optima.ttc`, first
face), and fontspec could not resolve `Optima/B`, `/I` or `/BI`. The same
fallback is why `\setmainfont{Arial}` over `Arial.ttf` seemed to work: the file
happened to carry the family's name. `build-texmf.sh` now writes
`tex/luatex/luaotfload/luaotfload.conf` (in the `opentype` bundle) with
`scan-local = true`. luaotfload takes the first config it finds, so a
document's own `./luaotfload.conf` still wins. luaotfload never saves an index
containing local entries, so the rescan stays in memory for that run, and the
prebuilt database is untouched (`make-fontdb.mjs` turns the option off while
building it; the database comes out byte-identical). A name that the bundles
know never triggers a rescan, so documents that do not supply faces are
unaffected. The e2e case renames Latin Modern in place ("Quartz Model Roman") to
get a family the index lacks, builds a two-face `.ttc`, and checks that bold is
a face of its own; with `scan-local = false` the same document fails.

What the SVG does *not* take from the browser is layout. XDV-style native-font
positioning aside, dvisvgm writes an explicit position per glyph, so the page
carries the browser's font with TeX's typesetting: no reflow, no rewrapping.
That is normally the point, but it is worth being clear about.

### Two things real faces got wrong, both fixed

Both found by putting three such figures on one page (Clew's own fonts, as it
happens) and looking at the result.

**Embedded faces collided between figures — fixed.** dvisvgm names each
embedded face `nf0`, `nf1`, … and styles the runs `text.f0 {font-family:nf0}`.
Those names are per-file, and once the SVG is inlined both the `@font-face`
families and the class selectors are document-global, so the second figure's
`nf0` wins and the first renders from the wrong subset — falling back to a
system font for every character that subset does not carry. It shows up as a
word rendered half in one weight and half in another, which is a confusing
thing to look at because the SVG, the subsets and the CSS are each individually
correct. This is exactly the collision `idPrefix` already solved for glyph ids,
so the fix lives in the same block of `postProcessSvg`: the family names, the
`text.fN` selectors and the `class` attributes are namespaced with the figure's
prefix. Three unit tests in `test/unit/svg-post.test.ts`. Note it only bites
callers who ask for post-processing — `latex()` does no post-processing unless
given `svg: {...}`, while the tags and `--prerender` always pass an `idPrefix`.

**TrueType Collections merged their faces, in both output modes — fixed by
`patches/dvisvgm/0001` (session 13).** `\setmainfont{X.ttc}[FontIndex=7,
BoldFeatures={FontIndex=0}]` gave four TeX fonts that dvisvgm drew as one. Since
glyph ids differ between members of a collection, the other runs drew whatever
the first face has at those ids. Session 9 believed `fonts: 'paths'` was
unaffected, having counted distinct outlines; session 12 looked at the output
and found `Optima.ttc` faces 0–3, set as regular, bold, italic and bold italic,
all drawn as bold italic in paths mode too.

The faces merge after TeX, and not where session 12's write-up put it.
luaotfload does pass the index on: its DVI font names read
`[/path/Optima.ttc]:index=2` (face 0 has no `index=`), and dvisvgm's
`DVIReader::defineFont` parses that. The loss is one step later.
`FontManager::registerFont` looks the font up by `NativeFont::uniqueName`,
built from the path and the style (embolden, extend, slant) but not the index.
Every face after the first therefore finds the first one already registered and
becomes a `NativeFontRef` to it, which reports the first face's index. In paths
mode the later faces' glyphs come out as `<use>` references to the first face's
`<path>`s. In woff2 mode all the `text.fN` classes name one `@font-face`.
Everything downstream (the CSS family, the woff2 subset, `FontEngine`'s
current-face check) is keyed by that same name, so the patch puts the index
into the key and changes nothing else. A font that is not a collection always
has index 0, so its `nfN` names and its SVG content are as before; the TikZ
goldens, two of them multi-font OpenType cases, still match, and the regenerated
guide differs only in the order of some glyph definitions (see below). XeTeX's XDV font
definitions reach the same function, so it would fix them too.
Unchanged in upstream dvisvgm 3.6.1 (2026-08), so worth reporting.

Verified in two places. Natively, with TeX Live 2025's own `dviluatex` and
dvisvgm 3.4.3 on `Optima.ttc` faces 0–3: stock dvisvgm reproduces the defect,
and the same source with the patch, built natively, draws four faces in both
modes. In the wasm library, `test/e2e/opentype.test.ts` assembles a two-face
collection from the bundled `lmroman10-regular` and `-bold` (the test builds the
`ttcf` header itself, so the repository carries no binary font) and checks for
two distinct outlines and two `@font-face` rules. It fails on the unpatched
`dvisvgm.wasm`. The old workaround, one file per face, still works but is no
longer needed.

A side-finding from checking this: native dvisvgm does not write a multi-font
document the same way twice. Its used-font and used-glyph tables are
`unordered_map`s keyed by `Font*`, so the order of `<path>` definitions and
`@font-face` rules follows heap addresses, which ASLR moves from one run to the
next. Stock TeX Live's binary gave three different files in six runs of one
DVI, all the same once sorted. `golden-tikz.mjs` already sorts the glyph
definitions, on the belief that the order differs only between builds. In fact
it differs between runs of one native binary too. `dvisvgm.wasm` has no ASLR
and gave the same bytes in three separate processes.

### Reaching it from the drop-in tags

An embedder using the tags rather than the API (Clew does) needs two things the
tags did not have. `data-bundles` existed but replaced the default list
outright, which would make an embedder hard-code all ten names and go stale the
next time they change; a name may now be written `+opentype` to be *added* to
the defaults, and a list with no `+` still replaces as before. And there was no
way at all to hand the engine a font: `addFiles()` is now on
`window.mpTikzWasm`. It deliberately does not start the engine — files given
before the first render are held and applied when one is created, so a page
whose figures all come from the cache or from saved files still starts nothing.

```html
<script type="module" src="dist/auto.js"
        data-base="dist/" data-bundles="+opentype"></script>
<script type="module">
  mpTikzWasm.addFiles({ 'Charter.ttf': bytes });   // queryLocalFonts() in Electron
</script>
<tikz-diagram data-fonts="woff2" data-engine="lualatex">
  \documentclass[border=0pt,varwidth=30em]{standalone}
  \usepackage{fontspec}\setmainfont{Charter.ttf}[Path=./]
  \begin{document}...\end{document}
</tikz-diagram>
```

### Plain LuaTeX: one missing callback, and where the fix went (session 10)

The obvious reason plain LuaTeX could not have OpenType would be that `fontspec`
is a LaTeX package, which it is. But luaotfload is not: it loads in plain TeX
through `\input luaotfload.sty` (which inputs `ltluatex` itself when
`\newluafunction` is undefined), registers `define_font` and the node processor,
and faces are selected with `\font\body="[lmroman10-regular.otf]:mode=node"`.
Session 9 saw the plain run's log show luaotfload 3.29 initialised with its
callbacks in place — and then every `\font` fail. What failed was the plain
format combined with **DVI output**, and it failed in stock TeX Live 2025 the
same way, so it was never this port's doing:

| format | output | result |
| --- | --- | --- |
| plain (`luatex`) | PDF | works |
| plain (`luatex`) | DVI | "Module luatexbase Error: Unable to register callback", then "not loadable" |
| LaTeX (`dvilualatex`) | DVI | works |

The registration that is refused is a single one, and naming it took
instrumenting `luatexbase.add_to_callback` to print its argument before
delegating: at `\font` time, `luaotfload-dvi.lua` (`delayed_register_callback`)
calls `add_to_callback('pre_shipout_filter', …, 'luaotfload.dvi')`.
`pre_shipout_filter` is **not a LuaTeX core callback**. The LaTeX kernel creates
it — `ltshipout`, in an `\everyjob` because the Lua state is not dumped:
`luatexbase.create_callback('pre_shipout_filter', 'list')` — and calls it from
its own `\shipout` wrapper. Plain TeX creates nothing of the sort, so the call
raises, the Lua chunk aborts, and the font is never defined. luaotfload guards
it nowhere, which is an upstream gap given that `luaotfload.sty` carries an
explicit plain-TeX branch and advertises plain support. (Checked against
upstream `main` in session 10: unchanged.)

The hook is not ignorable. It runs `full_vprocess`, which remaps native glyphs
onto synthetic 256-character fonts so that they can be written as **standard**
DVI — which is why a working `dvilualatex` DVI comes out as format version 2
and dvisvgm reads it with no XDV anywhere in sight. And it has to run at
*shipout*, not from `pre_output_filter`: the output routine adds material after
that filter has seen box 255 — a `\headline` in the OpenType face is the
obvious case — and every glyph of it needs remapping too.

**The fix is a patch to `luaotfload.sty`**, `patches/texmf/0001`, applied by
`build-texmf.sh` to the assembled tree. It is the first patch to a macro
package, so the script gained the mechanism, on the same rule as
`patches/luatex/`: TeX Live's copy is never touched, a patch whose target this
TeX Live lacks is skipped, one that fails to apply stops the build. The hunk is
appended to the end of the file so that its context is the file's tail — which
upstream's history shows unchanged since 2023 — rather than the
`\ProvidesPackage` line that changes with every release; that is what lets it
apply to Ubuntu's older luaotfload on CI. Under plain TeX (`\ProvidesPackage`
undefined), in DVI mode (`tex.outputmode == 0`), and only if nothing has
created the callback already (`luatexbase.callbacktypes`), it creates
`pre_shipout_filter` as a `list` callback and wraps `\shipout` the way
`everyshi` and `atbegshi` do: `\afterassignment` plus `\global\setbox` into a
reserved register, an `\ifvoid` test that defers itself with `\aftergroup`
while the box is still being built (`\shipout\vbox{…}`, which is what
`\plainoutput` does), then the callback call and the saved primitive on
`\box`. The call mirrors `ltshipout` exactly: the box node goes in, and the
register is reassigned only if the handlers return a different list.

Why a patch and not the other two homes session 9 listed. In `dviluatex.fmt`
the shim would have made every plain LuaTeX run differ from TeX Live's
(`09-luatex-rules` compares against TeX Live's own format) and would have
needed `ltluatex` dumped into the format with its Lua side re-run from
`\everyjob`, as LaTeX does. A separate file for the user to `\input` would have
been an incantation that TeX Live users never need in PDF mode. The patch
confines the change to runs that load luaotfload — exactly the scope of the
bug — and it is the change upstream should carry.

Two traps on the way, both worth knowing before writing Lua inside a plain-TeX
macro. **`~` is active in plain TeX.** `result ~= head` inside `\directlua` in a
macro body expanded to `\penalty\@M\ `, and Lua reported "'then' expected near
'\'" — with the whole chunk on one line, so the position was no help, and a
bisection of the chunk at top level passed every form, because it did not
contain `~=`. `ltshipout` writes `not (result == head)`, and now so does the
patch. **`\newbox` is `\outer` in plain**, so it cannot sit inside the `\ifnum`
branch that guards the shim (an `\outer` macro in skipped text is an error);
`\csname newbox\endcsname` hides that. Under `etex.src` the register allocated
is 256, a `\mathchardef`, which `\number` reads without complaint.

Verified natively before anything was built: `dviluatex` on a two-page document
with a bold-face `\headline` and a user `\output={\shipout\box255 …}` (the
non-void branch of the wrapper), both clean through dvisvgm; `luatex` in PDF
mode on the same file allocates nothing and wraps nothing. Then on the wasm
side: two e2e cases in `test/e2e/opentype.test.ts`, and golden
`12-opentype-plain`, byte-identical to TeX Live's `dviluatex` + dvisvgm across
both pages. Since stock TeX Live cannot run that case at all, `golden-tikz.mjs`
copies the patched `luaotfload.sty` next to the oracle's document for plain
OpenType cases (kpathsea looks in `.` first); the engines on both sides are
stock. For an embedder this makes OpenType a `luatex` feature as well as a
`lualatex` one: a plain-TeX snippet carries `\input luaotfload.sty` and a
`\font…="[file]:mode=node"` line instead of `fontspec`.

### Verified

`test/e2e/opentype.test.ts` (10 cases: family-name lookup, every size and shape
the TU fd files can select from a 12pt class, a host-supplied face,
`woff2` embedding, cache reuse, `unicode-math`, the untouched default engine,
plain LuaTeX with a headline, plain LuaTeX with a `\box255` output routine,
and a real luaotfload failure still being reported). Golden cases
`11-opentype-fontspec` and `12-opentype-plain` are byte-identical to TeX Live
2025's `dvilualatex` / `dviluatex` + dvisvgm; the harness gives OpenType cases
their own engine so the opt-in bundles cannot disturb the other ten. The blanket `/luaotfload/` diagnostic
filter in `core.ts` was narrowed to the probe-failure lines — with luaotfload
actually present it was swallowing real errors, including a missing face.

## 16. PDF output (session 12)

`mp.latex(doc, { output: 'pdf' })` uses the engines' own PDF back ends, which
were compiled in from the start. The switch is the command-line
`-output-format=pdf`, which pdfTeX and LuaTeX apply after loading the format,
so `latex.fmt` (built from TeX Live's `latex.ini`, which reads
`pdftexconfig.tex`: PDF 1.7, object streams, compression) and the LuaTeX
formats serve both outputs, and the document is not edited. PGF's driver is
switched to `pgfsys-pdftex.def` / `pgfsys-luatex.def` on the same first line
as before; the TikZ snapshot is skipped because its PGF has the dvisvgm driver
dumped in. A native `latex -output-format=pdf -recorder` run over a broad
document listed every file PDF mode reads; only `epstopdf-base.sty` (loaded by
graphics' `pdftex.def`) and `supp-pdf.mkii` (ConTeXt's MetaPost-to-PDF
converter, which `pdftex.def` also loads) were missing. PNG and JPEG work
(`tex.wasm` links libpng; `writejpg` needs no library); PDF images do not,
because `tex.wasm` is built with `PDF_PARSER_ONLY` and a stubbed
`pdftoepdf`. With the fixed `SOURCE_DATE_EPOCH`/`FORCE_SOURCE_DATE`, pdfTeX's
PDF — `/ID` included — equals TeX Live's byte for byte except for the version
digits in `/Producer` and `/PTEX.Fullbanner` (golden-pdf masks exactly
those).


## 17. PostScript through Ghostscript (session 13)

dvisvgm interprets PostScript specials only through Ghostscript, and
`dvisvgm.wasm` used to be compiled with `DISABLE_GS`, so it skipped them all. What
was lost: PSTricks, EPS images (`\includegraphics` writes a `PSfile=` special),
raw `\special{ps: …}`, and graphicx's `\rotatebox`/`\scalebox`/`\resizebox`,
which its default dvips driver writes as PostScript. It all came out as an `ok`
SVG with the drawing missing (or, for rotation, words overprinting each other).
Switching graphicx to `dvisvgm.def` is no fix on its own: that driver computes
the bounding box of a transformed box through a `ps:` rotate, so without
Ghostscript the content is clipped (§15's session-13 item 8, checked against
native TeX Live with and without Ghostscript).

**The shape: a separate module behind a narrow bridge.** Ghostscript comes from
the Ghostscript port (its own project; pinned by `vendor/GHOSTSCRIPT.lock` and
copied in by `scripts/vendor-ghostscript.sh`): Ghostscript 10.08.0 built to wasm,
lean variant (PostScript and PDF interpreters, `%rom%` fonts and init files, no
output devices; 12.5 MB, 8.6 MB gzipped), exporting the `gsapi_*` C API, `addFunction`
and PROXYFS. It is never linked into `dvisvgm.wasm`:

- dvisvgm loads libgs with dlopen/dlsym (`DLLoader`). `patches/dvisvgm/0002` makes
  `DLLoader` call `mpw_dlopen`/`mpw_dlsym`/`mpw_dlclose` under `__EMSCRIPTEN__`, and
  `dvisvgm.wasm` is now built without `DISABLE_GS`.
- `src/c/gs-bridge.c` answers "libgs" with proxies for the nine `gsapi_*`
  functions dvisvgm uses. Each has the exact C signature of its `iapi.h`
  declaration, since dvisvgm calls them through typed function pointers and
  wasm's `call_indirect` checks the signature. Its JS half (`gs-bridge.js`)
  forwards each call to `Module.gsBridge`.
- `src/ts/ghostscript.ts` implements that bridge against the Ghostscript module.
  It copies code into its heap, collects its stdout and stderr through `addFunction`'d
  callbacks, and the C proxy replays them to dvisvgm's callbacks before
  returning. dvisvgm only consumes that output (its stdin callback returns 0),
  so the order is the one it sees natively.
- One module serves every document in turn: `gsapi_new_instance` …
  `gsapi_delete_instance` per dvisvgm run. A non-threaded Ghostscript refuses a
  second live instance, and there never is one. A module that traps is marked
  broken and replaced.

**Files.** Ghostscript opens files itself: an EPS goes in as `(fig.eps) run`, with
the path dvisvgm resolved. For each run, dvisvgm's `/work` and `/texmf` are
mounted into the Ghostscript module with PROXYFS, and unmounted after. Files TeX
wrote beside the job (an EPS from `filecontents`) are now copied into dvisvgm's
`/work` along with the user's, as a native run in one directory would see them.

**When it loads.** Nearly every LaTeX DVI carries PostScript that draws nothing:
the l3 kernel's `header=l3backend-dvips.pro`, PGF's `ps::%%` comments, hyperref's
pdfmarks. If those started Ghostscript, every document would pay for it, so
`postscript.ts` reads the DVI's specials first. Ghostscript is loaded (glue
imported, `gs.wasm` compiled once per process, a module instantiated per engine)
only when something would otherwise be lost. Every other document renders
exactly as before, with dvisvgm not even finding libgs. Without the bundle, the
same classification produces the lost-PostScript warning, which now names the
`ghostscript` bundle.

**The `ghostscript` bundle** (opt-in) is the switch and the TeX side.
`MetaPost.create({ bundles: [...DEFAULT_BUNDLES, 'ghostscript'] })`, or
`data-bundles="+ghostscript"`, turns Ghostscript on (`ghostscript: true` does
it for `texmfDir`). The bundle carries what dvisvgm and LaTeX need besides the
module: dvips's PostScript headers (`dvips/base`: `tex.pro` defines `TeXDict`;
`special.pro`, `color.pro`), `l3backend-dvips.pro`, and the PSTricks family:
every `pst-*` package TeX Live has except `pst-geo`, `pst-poker` and `pst-flags`,
which are 36 MB of map and artwork data. Plus `multido`: 272 files, 9.6 MB,
fetched one at a time. The module itself lives in `dist/ghostscript/` (`gs.mjs`,
`gs.wasm`, `COPYING`, `LICENSE`, `SOURCE.md`) and is released as an archive of
its own, because it is AGPL.

**Verified.** Golden cases 13–16 (`% mp-tikz-wasm: ghostscript` on their first
line) compare against TeX Live's dvisvgm with `--libgs` pointing at the port's
native `libgs` of the same 10.08.0 tree. All four are byte-identical: PSTricks
(gradient, `\psplot`, nodes), EPS (written by `filecontents`), graphicx
transforms, and raw `ps:` with a `ps::` procedure definition. That needed one
thing of the oracle. At first the PSTricks case matched in 360 of 361 lines, with
one arrowhead path off by at most 2e-5 pt: arm64 clang fuses a*b+c into
multiply-adds, which wasm lacks. The port now builds that native library with
`-ffp-contract=off` (no FMA left, by objdump), and the line matches. Native and
wasm still link different libm (macOS against musl), so transcendental functions
could differ in the last ulp; none of these cases shows it. The cases are skipped
where either half is missing; CI has neither yet. `test/e2e/ghostscript.test.ts` covers PSTricks colours,
EPS from the working directory and from `filecontents`, the rotated box's
bounding box (TeX Live's own figures), Ghostscript staying unloaded for
PostScript that draws nothing, six documents in turn on one engine, the
`worker_threads` path, and the warning without the bundle. A document with
PostScript renders in 150–210 ms here, Ghostscript included.

**What the PostScript can touch.** dvisvgm starts Ghostscript with
`-dDELAYSAFER` and never turns SAFER on, so a document's PostScript can use the
file operators (`(x) (w) file`, `deletefile`, `renamefile`). Ghostscript is
therefore given only in-memory trees. `/work` is always a MEMFS copy, and
`/texmf` is mounted only when it is the bundles' MEMFS too, never when it is a
real directory (`texmfDir`, mounted with NODEFS). Before that rule, a
`\special{ps: (/texmf/x) (w) file closefile}` with `texmfDir` created the file
in the real tree (checked, then fixed; an e2e case keeps it so). The cost: under
`texmfDir`, an EPS file kept inside the texmf tree is not reachable by
Ghostscript; one in the document's own files is. Everything a run writes in
the in-memory trees is discarded with the dvisvgm instance. A loop in
PostScript is a loop in the engine: in a worker, `timeoutMs` stops it, as it
does a TeX loop.

**The host's exit code.** In Node, Emscripten's runtime writes each program's
exit status into `process.exitCode`. A dvisvgm run that failed (exit −2 on a
PostScript error) left 254 there, and a host whose own work had succeeded
exited with it. `runTex` and `runDvisvgm` now restore `process.exitCode`
after every run: the status belongs in the result. This predated Ghostscript;
PostScript errors only made it easy to hit.

**A trap on the way.** dvisvgm calls `gsapi_revision` before
`gsapi_new_instance`. The first bridge reused one scratch cell, so
`*pinstance` still held the revision struct's product pointer, and since 9.5x a
non-null `*pinstance` asks Ghostscript to share that "instance": it trapped
with "memory access out of bounds". The cell is zeroed first now, as dvisvgm's
own `_inst = nullptr` does natively.

## 18. LuaHBTeX (2026-12-17)

`luahbtex.wasm` is TeX Live's `luahbtex`, the engine of its `lualatex`. It is
LuaTeX 1.21.0 (dev id 7667) from the pinned source, with HarfBuzz 10.2.0,
Graphite2 1.3.14 and luaharfbuzz. It sits beside `luatex.wasm`, which is
unchanged. The route is LuaTeX's (§10):

- **The native build.** `scripts/native-luahbtex.sh` builds TeX Live's
  `luahbtex` natively in a fresh `vendor/native-luahbtex`. The other native
  trees' Makefiles name the checkout they were configured in. It records
  `make luahbtex V=1`.
- **The record.** It keeps the objects of luahbtex's own libraries:
  `libluatex`, `libluahbtexspecific`, `libluaharfbuzz`, `libff`, `libluamisc`,
  `libluasocket`, `libluaffi` and `libunilib`, plus `luahbtex-*.o`. That makes
  214 commands: luatex's 200, with its four HarfBuzz-specific sources
  (`luainit`, `luastuff`, `printing`, `utils`, compiled as the `*-hb.c`
  symlinks make creates), plus the 14 luaharfbuzz files.
  - A fresh tree also builds web2c's `lib/`, `libmd5`, mplib and the cweb
    tools. `build-luatex-wasm.sh` compiles those on its own lines, so the
    record leaves them out.
  - Of the 200 sources both engines compile, 194 have the same flags. The
    other six add `-DLUATEX_HARFBUZZ_ENABLED`, and two of those add
    HarfBuzz's include directory: TeX Live's `luahbtex_CPPFLAGS`.
- **HarfBuzz and Graphite2.** They are recorded the way `native-xetex.sh`
  records them: TeX Live's amalgamated `harfbuzz.cc`, and Graphite2's 29
  files. Their flags are XeTeX's except XeTeX's `-std=gnu++17`, which em++
  defaults to. The objects are compiled anew for `build/luahbtex`, not taken
  from `build/xetex`. The sources are identical to the tarball's
  (`diff -rq` of `libs/harfbuzz`, `libs/graphite2` and
  `texk/web2c/luatexdir`).

`scripts/build-luahbtex-wasm.sh` is `build-luatex-wasm.sh` plus those sources.
It writes `build/luahbtex` in `build/luatex`'s layout and
`dist/luahbtex.{mjs,wasm}` (`createLuaHBTeX`). It differs in three ways:

- **The checkout's path.** `-ffile-prefix-map` maps the checkout, and the tree
  `build/gen` was tangled in (its `#line` directives name it), to
  `/mp-tikz-wasm`. So the module has the same bytes wherever it is built:
  shown by building from a second directory with its own `make tangle`.
  `luatex.wasm` embeds its checkout's path.
- **A fixed Lua hash seed.** It is `-Dluai_makeseed()=0U` on `lstate.c` alone,
  a build define and not a source patch.
  - Lua 5.3 seeds its string hash from `time(NULL)`, mixed with four
    addresses. LuaTeX walks Lua tables when it dumps a format, so two dumps of
    one format differed (HANDOVER loose end 15).
  - A wasm module's addresses are the same on every run (no randomisation in
    its linear memory). With the time fixed, the whole seed is fixed, and two
    dumps of `lualatex.fmt` are byte-identical. The gate checks it, and
    `--mutant=seed` (relinked without the define) fails that check.
  - The order a Lua table is walked in is unspecified, so any seed is one
    TeX Live could have drawn. The gate's PDFs are byte-equal to the native
    build's, which keeps the clock seed.
  - Since `luahbtex-2`, `luatex.wasm` has the same define
    (`scripts/build-luatex-wasm.sh`). `dviluatex.fmt`, `dvilualatex.fmt` and
    plain `luatex.fmt` dump reproducibly. The gate checks all three, and
    `--mutant=luatex-seed` fails without the define. Only `lstate.o`
    changed. Every suite's outputs, and every page, PDF and DVI of an A/B
    run over 42 documents, stayed byte-identical. One log statistic,
    ` 31 fonts using N bytes` (unicode-math on `'lualatex'`), changed: it
    followed Lua's `pairs()` order and so the clock, and had never been
    reproducible. The format bytes
    follow the wasm's layout, as the seed mixes in addresses: a `luatex.wasm`
    built elsewhere (it embeds its checkout path) dumps its own, equally
    reproducible, bytes.
- **`HAVE_LIBFONTCONFIG`.** The native configure finds Homebrew's fontconfig
  and defines `HAVE_LIBFONTCONFIG` in `w2c/c-auto.h`. Only XeTeX's sources
  read it. It is written back as undefined, so the header is byte for byte
  luatex.wasm's.

`patches/luatex/0001` (the DVI rule-slot arity) applies to it as to
`luatex.wasm`.

**Formats.** `make-formats.mjs` dumps them as `fmtutil.cnf` does, into TeX
Live's per-engine directories:

- `lualatex.fmt` with luahbtex, from `lualatex.ini`, into
  `web2c/luahbtex/`;
- plain `luatex.fmt` with luatex, from `luatex.ini`, into `web2c/luatex/`,
  for TeXforge.

This tree's `TEXFORMATS` has no `{/$engine,}`, and `ls-R` (from
`build-texmf.sh` and from `make-formats.mjs`) leaves those directories out, so
no engine finds either format by name. `latex()` names the format by its
path. `test/e2e/luahbtex.test.ts` asks every engine, as each of its prognames,
for both formats by name, and none finds them. `build-texmf.sh`'s keep step
carries `web2c/<engine>/` through a rebuild. `build-bundles.mjs` assigns
`web2c/` files by name. `lualatex.fmt` is the opt-in `luahbtex` bundle's,
the last recipe, so with it every other bundle rebuilds byte-identical and
`index.json` gains only that entry, at its end. Plain `luatex.fmt` is in no
bundle.

**One output difference from run to run, upstream's.** In a long-lived
instance, a later `'luahblatex'` run of the Arabic case can give a PDF one
byte shorter than the first.
- **What differs.** Two ToUnicode entries swap: Amiri glyphs that a base letter
  and its presentation form share (U+0641/U+FED1, U+0648/U+FEED) map to the
  other code point. Glyphs, positions and pages are the same; only text
  copied out of the PDF differs.
- **Where it comes from.** It is luaotfload's harf mode
  (`luaotfload-harf-define.lua`). Its HarfBuzz font cache is used only when the
  font file's date and size match the cached ones. A font latex() is handed is
  written to `/work` at each run, so that happens only for runs in the same
  second. The cached path rebuilds the `unicodes` table from the cache file,
  and `next` walks it in another order. For a glyph two code points share, the
  last one walked becomes `tounicode`.
- **TeX Live does the same.** TeX Live's own `lualatex` (1.22.0) run six times
  on the case gave the same two PDFs (A A B A B A), with the same swap.
- **The gate.** Every case runs on a cold cache, which is deterministic, and is
  byte-equal to the native build's.
- A fix belongs upstream: sort the walk, or prefer the base letter. It is not
  done here.
