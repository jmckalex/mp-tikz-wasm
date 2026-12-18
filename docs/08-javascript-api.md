# 08 — JavaScript / TypeScript API

The full declaration file is in `reference/api.d.ts`. This document explains the
choices behind it.

## 1. Shape

```ts
import { MetaPost } from 'mp-tikz-wasm';

const mp = await MetaPost.create({
  bundles: ['core', 'cm-tfm', 'cm-type1', 'latex'],
  tex: 'auto',
});

const result = await mp.run(`
  verbatimtex \\documentclass{article}\\usepackage{amsmath}\\begin{document} etex
  beginfig(1);
    draw fullcircle scaled 100;
    label.top(btex $\\int_0^\\infty e^{-x^2}dx=\\tfrac{\\sqrt\\pi}{2}$ etex, (0,50));
  endfig;
  end.
`);

document.body.innerHTML = result.figures[0].svg;
```

Design rules:

`run(source)` writes `source` to `/work/<jobName>.mp` and drives MetaPost with
the one-line string `input <jobName>` — never by passing the source to
`mp_execute` directly, which reads only one line (`docs/04` §2b). Callers never
see this; it is noted here because it is the first thing an implementer gets
wrong.

* **`create()` is async, `run()` is async, everything else is sync.** The async
  boundary is where wasm instantiation and asset fetching happen.
* **One `MetaPost` object owns one worker.** `run()` serialises onto it. For
  parallelism, create more.
* **No global state.** Two instances with different bundles coexist.
* **Errors are values, not exceptions**, for MetaPost-level problems.
  Exceptions are reserved for host-level failures (wasm won't load, bundle 404).
  A MetaPost syntax error is a normal result with `status: 'error'`.

## 2. Options

```ts
interface MetaPostOptions {
  bundles?: (BundleName | BundleSpec)[];
  bundleBaseUrl?: string;
  ghostscript?: boolean;              // PostScript through Ghostscript; default: the 'ghostscript' bundle is in `bundles` (§4.3)
  ghostscriptBaseUrl?: string;        // where gs.mjs and gs.wasm are; default `ghostscript/` beside index.js
  ghostscriptPdfBaseUrl?: string;     // ps2pdf()'s Ghostscript, with pdfwrite; default `ghostscript-pdf/` beside index.js (§4.6)
  metafontBaseUrl?: string;           // the Metafont kit (mf.base and its sources); default `metafont/` beside index.js (§4.7)

  numberSystem?: 'scaled' | 'double' | 'decimal' | 'binary' | 'interval';
  tex?: 'none' | 'plain' | 'etex' | 'latex' | 'auto';
  texPreamble?: string;               // MPTEXPRE equivalent

  deterministic?: boolean;            // default true: fixed seed + frozen date
  randomSeed?: number;
  interaction?: 'batch' | 'nonstop' | 'scroll';
  haltOnError?: boolean;
  extensions?: boolean;               // default true; false = classic .mpx path
  troff?: boolean;                    // default false; unsupported, see PLAN §1.2

  memoryLimitBytes?: number;          // default 512 MiB
  timeoutMs?: number;                 // default 20 000: a stall limit (no progress event for this long), not a total
  prefetch?: PrefetchKind[];          // 'metapost' | 'latex' | 'lualatex' | 'plain': fetch a first run's files in parallel after create()
  maxTexRuns?: number;                // default 5 (the fixpoint cap)

  runScript?: (code: string) => string;   // enables `runscript`; off if absent
  makeText?: (text: string, verbatim: boolean) => string | undefined;

  cache?: 'indexeddb' | 'memory' | 'fs' | false;
  cacheBudgetBytes?: number;
  logLevel?: 'silent' | 'error' | 'warn' | 'info' | 'debug' | 'trace';   // default 'warn'; §4
  logger?: (record: LogRecord) => void;   // receives the records instead of the console
  log?: (line: string) => void;           // every raw engine line, whatever the level
}

interface RunOptions {
  format?: 'svg' | 'eps' | 'json' | 'binary' | 'png' | 'none' | ('svg'|'eps'|'json')[];
  prologues?: 0 | 1 | 2 | 3;          // default 3 for svg, 0 for eps
  files?: Record<string, string | Uint8Array>;
  jobName?: string;
  internals?: Record<string, number | string>;   // like mpost -s NAME=VALUE
  signal?: AbortSignal;
}
```

`format` accepting an array matters: the backends run over the already-exported
edge list, so producing SVG *and* JSON costs one extra walk, not one extra run.

## 3. Results

```ts
interface RunResult {
  status: 'ok' | 'warning' | 'error' | 'fatal';
  history: 0 | 1 | 2 | 3 | 4;          // mplib's history value, verbatim
  figures: FigureResult[];
  log: string;                          // MetaPost term_out + log_out
  texLog?: string;                      // the batched TeX run's log
  diagnostics: Diagnostic[];
  stats: { totalMs: number; metapostMs: number; texMs: number;
           texRuns: number; cacheHits: number; cacheMisses: number };
}

interface FigureResult {
  charcode: number;                     // the `beginfig(N)` number
  bbox: [number, number, number, number];
  svg?: string; eps?: string; json?: Figure; binary?: ArrayBuffer; png?: Blob;
}

interface Diagnostic {
  severity: 'error' | 'warning';
  source: 'metapost' | 'tex' | 'bundle' | 'host';
  message: string;
  help?: string[];                      // mplib supplies these; keep them
  file?: string; line?: number; column?: number;
  snippet?: string;                     // for TeX errors: the btex block
}
```

`figures` is empty when the source never calls `beginfig`/`shipout` — that is
not an error.

### 3.0 LaTeX results, and PDF output

`mp.latex(source, options)` returns a `LatexResult`: `status` (`ok` | `error` |
`fatal`), `pages` (one SVG per page), `pdf` (with `output: 'pdf'`), `dvi` (with `output: 'dvi'`), `log`,
`texLog`, `texLogBytes`, `dvisvgmLog`, `diagnostics`, `stats`, `format` and `artifacts` (every
other file the run wrote: `.aux`, `.out`, `.toc`, …). `texLogBytes` is the `.log`
as TeX wrote it, a `Uint8Array` (absent when TeX wrote no log). TeX ends a
log line after 79 bytes, and pdfTeX does so inside a letter: `ü` is two bytes, one at
the end of a line and one at the start of the next, which `texLog`, a decoded string,
shows as two U+FFFD. To read a message over its lines, join them as bytes and then
decode, as the library does for `diagnostics`; LuaTeX instead moves a letter that
would end on the 79th byte or later to the next line. A line can also end at 79
bytes by itself, and then TeX's next line end (a `\MessageBreak`, the end of a
help line) writes an empty line of its own, which is not a paragraph break. pdfTeX
also writes one before a LaTeX error's help when the context's last line is 79
bytes. `diagnostics` reads past both. A file passed in `files` is
in `artifacts` when TeX wrote it again (the `.aux` from the second pass on): the
library watches the engine's opens for writing, and a passed-in file TeX only
read stays out. So one pass's `artifacts` are the next pass's `files`, for as
many passes as a document takes; up to 0.4 a passed-in file never came back,
and a third pass read the first pass's `.aux`. Passed files stay on the instance
(as `addFiles()`'s do) until `removeFiles(names?)` takes them off: the named
ones, or with no names every one, which a host typesetting one document after
another should do between them.

`output: 'pdf'` (default `'svg'`) runs the engine with `-output-format=pdf`, so
pdfTeX (`\pdfoutput`) or LuaTeX (`\outputmode`) writes the PDF itself after
loading the same formats; the source is not touched, so line numbers in
diagnostics are unchanged. PGF gets `pgfsys-pdftex.def` or `pgfsys-luatex.def`
instead of the dvisvgm driver, the TikZ snapshot format (which has the dvisvgm
driver built in) is never used, dvisvgm does not run, and `fonts`, `bbox`,
`pages`, `dvisvgmArgs` and `svg` are ignored. PNG and JPEG images in `files`
can be included; PDF images cannot (`tex.wasm` is built without pdfTeX's PDF
parser). One TeX pass per call: run twice with the first run's `artifacts`
passed back as `files` for cross-references and outlines. Fidelity: pdfTeX's
PDFs equal TeX Live's `latex -output-format=pdf` byte for byte apart from the
pdfTeX version in the producer strings (`scripts/golden-pdf.mjs`); LuaTeX's are
checked for content (pages, embedded faces) by the e2e tests.

`output: 'dvi'` returns TeX's DVI in `dvi`, for `dvips()` (§4.6): PGF gets
`pgfsys-dvips.def`, the snapshot format is not used, and dvisvgm does not run.
Not with `engine: 'xelatex'` or `'xetex'` (XDV, which dvips cannot read).

### 3.1 Diagnostics are a feature, not an afterthought

MetaPost's errors are unusually good (`mp_error` carries a `help[]` array
written by Hobby and Knuth). Parse them and keep them. The Knuthian format is:

```
! Undefined x coordinate has been replaced by 0.
<to be read again>
                   ;
l.4 draw z1--z2;
```

`term_out` is the source. The parser lives in `src/ts/diagnostics.ts` and is
itself golden-tested against a corpus of deliberately broken inputs.

For TeX errors, map DVI page → btex block → file+line using the
`% line N file` comments `mpto` emits (`docs/05` §3.1).

## 4. Streaming, progress and logging

```ts
mp.on('progress', e => …);   // 'loading' | 'fetching' | 'scanning' | 'typesetting' | 'running' | 'rendering'
mp.on('log', line => …);     // every line the engines print, live (MetaPost's terminal included)
mp.on('record', r => …);     // the levelled log: { level, source, message, time }
mp.logLevel = 'debug';       // silent | error | warn | info | debug | trace
```

**MetaPost's terminal is streamed as it is written** (done in session 5).
`mplib` in non-interactive mode buffers `term_out` until `mp_execute`
returns, and it installs its own `write_ascii_file` *after* the options are
applied, so setting `opt->write_ascii_file` is not enough. The shim wraps that
writer after `mp_initialize` (`mpwasm_write_ascii_file` in
`src/c/mpwasm_api.c`, which needs the internal `mpmp.h` for the instance
struct) and hands each completed line to the host through
`mpwasm_host_term_line`, a JS-library import like the other hooks; the banner,
printed during `mp_initialize`, is replayed from the buffer. The buffer is
still filled, so `mpwasm_term_out` is unchanged, and the contract harness
checks that the streamed lines equal it byte for byte.

**Levels.** Every part of a run reports through one `Logger`
(`src/ts/logger.ts`): a level checked at call time (so `mp.logLevel` takes
effect for the next line an engine prints) and a sink. The default sink
writes to the console as `mp-tikz-wasm tex: …`, with `console.error`, `warn`
and `info` by level and `console.log` for `debug` and `trace` (Chrome hides
`console.debug` under "Verbose" by default, and someone who asked for the
engines' output should see it). The `logger` option replaces the sink. In the
Worker the records cross to the main thread, where the sink runs; a
`setLogLevel` message changes the level inside the Worker, so what the level
excludes is never posted.

| level   | adds                                                                 |
|---------|----------------------------------------------------------------------|
| `error` | the errors of every run: MetaPost (with the help paragraph), TeX (with the document line), dvisvgm, bundles, the host (a failed call, the watchdog) |
| `warn`  | warnings: MetaPost `Warning:`, LaTeX package and class warnings (the default) |
| `info`  | engine ready; one line per run start and end, with timings; one per TeX and dvisvgm pass; prefetch summaries |
| `debug` | the engines' terminal output, line by line, live; the phases; on-demand bundle loads |
| `trace` | every `find_file` that reached the host, every file MetaPost opened, every label-cache lookup, every file fetched |

The CLI maps `-v`, `-vv`, `-vvv` and `-q` onto `info`, `debug`, `trace` and
`silent` (`--log-level=` names one directly), writes the records to stderr so
stdout stays the transcript, and leaves MetaPost's own errors and warnings out
because the transcript carries them, as with `mpost`. The tags take
`data-log="debug"` on the loader script and `mpTikzWasm.setLogLevel()` later.

### 4.1 OpenType fonts: the `opentype` and `otf-fonts` bundles

`\usepackage{fontspec}` with real OTF/TTF faces works under `engine:
'lualatex'` (and `'luatex'`) once the `opentype` bundle is loaded. It is not a
default bundle, and the reason is behavioural rather than about size: LaTeX
under LuaTeX probes for luaotfload at start-up, so a findable luaotfload is an
*initialised* luaotfload on every run — measured here, a document with no
`fontspec` in it went from 214 ms to 396 ms and from 6.6 MB fetched to 11.9 MB.
Graph drawing would pay that for nothing, so the caller asks:

```js
import { MetaPost, DEFAULT_BUNDLES } from 'mp-tikz-wasm';

const mp = await MetaPost.create({ bundles: [...DEFAULT_BUNDLES, 'opentype'] });
const r = await mp.latex(doc, { engine: 'lualatex' });
```

| bundle | holds | when |
| --- | --- | --- |
| `opentype` | luaotfload, `lualibs`, `fontspec`, `unicode-math`, `lualatex-math`, the Unicode tables, and the whole Latin Modern text family — all 72 faces, every optical size and shape the kernel's TU fd files can select | any `fontspec` document |
| `otf-fonts` | `latinmodern-math` | `unicode-math` |

Every bundle file is fetched on demand, so a document costs only the faces it
selects; the family has to be complete because the fd files name faces by
optical size (a 12pt class wants `lmroman12-*`, `\small` `lmroman9`, `\textsc`
`lmromancaps10`) and NFSS fails at the first face that is missing. `opentype`
also carries luaotfload's font-name database, prebuilt against the bundled
tree, so a fresh engine does not open every face to build one: a 12pt article
fetches the four faces it sets (0.44 MB), not all 72 (7.4 MB). A face looked
up by a name the database does not know — one the host supplied, say — makes
luaotfload rescan, and that run pays for every face in the loaded bundles, once
per engine. `otf-fonts` is separate so that such a rescan stays no larger than
it must be, and because an application that supplies its own faces wants the
machinery and none of the fonts.

**A face the host supplies.** `addFiles()` writes into the TeX run's working
directory, and `TEXMFDOTDIR` leads `OPENTYPEFONTS`/`TTFONTS` in the bundled
`texmf.cnf`, so a relative `Path=` finds it:

```js
await mp.addFiles({ 'Charter.ttf': bytes });   // browser: queryLocalFonts(); Node: readFileSync
await mp.latex(String.raw`
  \documentclass{article}\usepackage{fontspec}
  \setmainfont{Charter.ttf}[Path=./]
  \begin{document}...\end{document}`, { engine: 'lualatex', fonts: 'woff2' });
```

**`fonts: 'woff2'` is what makes it match the page.** dvisvgm then embeds a
subset of the face as `@font-face` and emits real `<text>`, so the diagram is
rasterised by the browser's own text renderer from the same font file the
page's CSS loads. The default `'paths'` writes glyph outlines: self-contained
and identical everywhere, but unhinted and about five times larger. Either
way the glyph *positions* are TeX's, written out one by one — the SVG does not
reflow.

**The font cache.** Parsing a face costs about a second and each TeX run gets a
fresh filesystem, so the instance carries luaotfload's `/texmf-var` cache from
one run to the next (1052 ms → 430 ms on a repeat; `trace` logs its size). It
lives as long as the instance and is not yet persisted across sessions.

### 4.1a Caching bundle files

Every bundle file's URL carries the hash the manifest records for it
(`…/files/<path>?v=<sha>`), so a rebuilt file has a new URL and an HTTP cache
can never hand back a stale copy; an unchanged file can be cached for good.
Manifests and hot lists (which name the current files) are fetched with
`cache: 'no-cache'`, so they are revalidated on every start-up (a 304 when
unchanged). A custom `bundleIO`, or a custom URL scheme serving the bundles,
should look files up by path and ignore the query. Node strips it before
reading from disk.

### 4.2 URW Classico: the `classico` bundle

Hermann Zapf's revision of his Optima for URW++, with Michael Sharpe's LaTeX
support from CTAN. Opt-in, and the one bundle that is not free software: its
fonts are under the Aladdin Free Public License, which allows non-commercial
distribution only (`NOTICE.md`), so TeX Live leaves it out and it is built from a
local install (a tree without one builds an empty bundle). Ask for it with
`bundles: [...DEFAULT_BUNDLES, 'classico']`, or `data-bundles="+classico"` on the
tags' loader, then in the document or `data-preamble`:

```latex
\usepackage[T1]{fontenc}\usepackage{classico}          % Classico as the sans-serif font
\usepackage[T1]{fontenc}\usepackage[sfdefault]{classico} % ... as the main font
```

`\sf`/`\sffamily`, `\textbf` and `\textit` within it pick up Classico Regular,
Bold, Italic and Bold Italic, in SVG and in PDF output (the Type 1 faces,
embedded). Under LuaLaTeX `classico.sty` loads `fontspec` for the TrueType
faces, so add the `opentype` bundle too, or pass the package's `type1` option.

### 4.3 PostScript: the `ghostscript` bundle

PSTricks, EPS images (`\includegraphics{fig.eps}`), raw `\special{ps: …}` and
graphicx's `\rotatebox`/`\scalebox`/`\resizebox` (under its default dvips
driver) are PostScript, which dvisvgm draws through Ghostscript. Ask for it
with `bundles: [...DEFAULT_BUNDLES, 'ghostscript']`, or `data-bundles="+ghostscript"`
on the tags' loader, or `ghostscript: true` with `texmfDir`. The bundle carries
dvips's PostScript headers and the PSTricks family (every `pst-*` package
except the data-heavy `pst-geo`, `pst-poker`, `pst-flags`). The interpreter is
Ghostscript 10.08.0 as a separate wasm module in `dist/ghostscript/` (AGPL; 12.5 MB,
8.6 MB gzipped; its own release archive). It is fetched, compiled and started
only when a document's DVI carries PostScript that would otherwise be lost, then
reused for later documents on the same engine. Documents without such PostScript
never load it.

EPS files can come from `files`, the bundles, or the document itself
(`filecontents`): Ghostscript opens them from the job's directory and the
texmf tree, as a native run would. Output is byte-identical to TeX Live's
dvisvgm with Ghostscript 10.08.0 on the PostScript golden cases (docs/14 §17).
PostScript errors come back as warnings (`Ghostscript: PostScript error …`).
Ghostscript runs a document's PostScript without SAFER, so it sees only
in-memory trees: with `texmfDir` it gets `/work` but not the real texmf
directory, and an EPS kept inside that tree is out of its reach (pass it in
`files`).
Without Ghostscript, `latex()` warns when skipped PostScript carried part of
the picture, naming what was lost; status stays `ok`.

### 4.4 Whole documents: the `latex-doc` bundle, `bibtex()` and `makeindex()`

`bundles: [...DEFAULT_BUNDLES, 'opentype', 'latex-doc']` adds what a document
exported from a desktop TeX Live typically loads (jmarkdown's output and Clew's
export style were the measure): tcolorbox, cleveref, thmtools, natbib, caption,
adjustbox, soul, setspace, multirow, fancyhdr, csquotes, float, fvextra,
microtype, enumitem, titlesec, titling, sgame, attachfile2; babel with the 41
languages Clew offers, their locale data and their hyphenation patterns; BibTeX's
and makeindex's styles; EB Garamond (four faces) and Garamond-Math. 576 files,
9.6 MB, fetched one at a time as documents read them. Without it nothing
changes: the other bundles are as they were apart from luaotfload's name
database, which lists the five new faces (a face whose bundle is not loaded is
never opened, and `\IfFontExistsTF` still says no).

Hyphenation: LuaLaTeX loads a language's patterns when babel first selects it,
reading the full `language.dat` the bundle ships; the formats themselves are
built with US English only, from `web2c/format-config/language.dat`, so they
are unchanged. pdfLaTeX cannot load patterns after its format is made, so under
pdfLaTeX every language hyphenates as US English.

```ts
mp.bibtex(options?: { jobName?: string; files?: Record<string, string | Uint8Array>; args?: string[] }): Promise<ToolResult>
mp.makeindex(options?: { input?: string; style?: string; files?: …; args?: string[] }): Promise<ToolResult>
// ToolResult: { status: 'ok' | 'warning' | 'error' | 'fatal'; exitCode; log; artifacts; diagnostics; stats: { totalMs } }
```

`bibtex()` runs `bibtex <jobName>` (default `doc`) on the `.aux` in `files`
(latex()'s artifacts) and returns `doc.bbl` and `doc.blg`; `makeindex()` runs
`makeindex [-s style] <input>` (default `doc.idx`) and returns `doc.ind` and
`doc.ilg`. Both are fresh module instances per call, like TeX, and are imported
on first use; `modules.bibtex` and `modules.makeindex` supply the factories to a
bundler. Diagnostics come from the transcripts, with file and line: BibTeX's
`Warning--…` and `…---line N of file F` errors, makeindex's `!! Input index
error` and `## Warning` paragraphs. Status: BibTeX exits 0 after warnings
(`warning` here), 1 or 2 after errors (`error`), 3 after a fatal one; makeindex
exits 1 when it stops (`error`), and rejected entries or warnings make
`warning`. A missing `.bst` gets a hint to load `latex-doc`. Fidelity:
`scripts/smoke-texutils.mjs` compares 17 cases with TeX Live's programs byte
for byte, and `scripts/golden-pdf.mjs` runs its cases' latex/bibtex/makeindex
steps (named on each case's first line) on both sides.

**Dates.** Every TeX run sees 1 January 2025, 00:00 UTC by default
(`SOURCE_DATE_EPOCH` with `FORCE_SOURCE_DATE`), so output is reproducible.
`latex(doc, { date })` changes that per call: `'now'` sets neither variable and
the engines read the clock, in the local time zone, as a desktop run does; a
`Date` or a number of milliseconds is that instant, `\today` and `\time`
included, in UTC. LuaTeX is run with `--utc` except under `'now'`: without it,
it showed a fixed date in the host's time zone (`\time` was 780 in Auckland, and
`\today` read 31 December 2024 west of Greenwich), unlike pdfTeX.

The pdfTeX formats are built with `cp227.tcx`, as TeX Live's are, so pdfTeX
writes UTF-8 to the `.aux` and `.idx` as it is (not `^^c3^^b6`), which BibTeX
and makeindex read literally: a UTF-8 citation key resolves, and UTF-8 index
entries sort as on TeX Live.

### 4.5 XeTeX: the `xetex` bundle

`engine: 'xelatex'` (and `'xetex'`) runs XeTeX 0.999997 from the same pinned
TeX Live 2025 source, built the way pdfTeX and LuaTeX are
(`scripts/native-xetex.sh`, `scripts/build-xetex-wasm.sh`; `npm run
build:xetex`), with HarfBuzz, Graphite2, ICU, TECkit and fontconfig. It needs
the opt-in `xetex` bundle, and the `opentype` and `otf-fonts` bundles for the
OpenType Latin Modern text and maths fonts its formats default to:

```js
const mp = await MetaPost.create({ bundles: [...DEFAULT_BUNDLES, 'xetex', 'opentype', 'otf-fonts'] });
const r = await mp.latex(doc, { engine: 'xelatex', output: 'pdf' });
```

| bundle | holds |
| --- | --- |
| `xetex` | `xelatex.fmt` and `xetex.fmt`, TeX Live's TECkit mappings (`tex-text`), ICU's data (`icudt76l.dat`, 21 MB: TeX Live's `xetex` has it compiled in), fontconfig's configuration (TeX Live's `texlive-fontconfig.conf` directories), `dvipdfmx.cfg` and the glyph lists |

XeTeX writes XDV, as `xelatex -no-pdf` does. With `output: 'pdf'`,
`xdvipdfmx.wasm` makes the PDF as xelatex runs it (`xdvipdfmx -q -E`); what
it says comes back in `driverLog`, its warnings and errors as diagnostics. With
SVG output dvisvgm reads the XDV, and PGF gets its dvisvgm driver, as for the
other engines. dvisvgm does not read the `pdf:image` specials XeTeX writes for
`\includegraphics` (TeX Live's native dvisvgm does not either), so images are
left out of the SVG with a warning; `output: 'pdf'` has them.

`scripts/golden-xetex.mjs` (`npm run test:golden:xetex`) is the gate: each
case's PDF is byte-equal to TeX Live's xelatex XDV through the pinned
xdvipdfmx, its pages render equal to TeX Live's own end-to-end PDF, and its SVG
pages render equal to TeX Live's dvisvgm on the same document.

**Fonts are found through fontconfig**, as on Linux. Its first use in an
instance scans every font in the configured directories, so the first XeLaTeX
run opens every face in the loaded font bundles: measured with the bundles
above, 340 font files (22.8 MB) besides what the document itself needs. Its
cache, one file per font directory (22 files, 1.9 MB with those bundles), is
then carried from run to run, like luaotfload's, and later runs read it instead
of the fonts: a small fontspec document took 324 ms with the scan and 190 ms
from the cache. With `texmfDir` the directories are the real ones, and
fontconfig keeps a cache only while a directory's time is at most the
document's date (it records `min(time, SOURCE_DATE_EPOCH)` and compares the
time itself), so with `date: 'fixed'` a tree changed after 2025-01-01 is
scanned again every run; `date: 'now'` keeps it. A prebuilt cache shipped in
the bundle would remove the first scan; not yet. A host's own font is used by file name (`\setmainfont{Charter.ttf}[Path=./]`
after `addFiles()`), which does not go through fontconfig.

### 4.6 dvips, one page at a time, and ps2pdf

`dvips()` runs dvips(k) 2025.1 (`dvips.wasm`, built from the pinned TeX Live
source by `scripts/build-dvips-wasm.sh`; `npm run build:dvips`) on a DVI file,
and `ps2pdf()` turns its PostScript into a PDF with Ghostscript, as `ps2pdf`
does. dvips reads its `config.ps` and its `.pro` headers from the opt-in
`ghostscript` bundle; the fonts are the core bundles' Type 1 fonts, which it
downloads into the PostScript (partially, as TeX Live's `config.ps` says).
T1-encoded text in Computer Modern (`\usepackage[T1]{fontenc}` alone) needs
cm-super, which no bundle has (as for latex()'s SVG): use `\usepackage{lmodern}`,
whose fonts are bundled.
`latex()` gives the DVI with `output: 'dvi'` (PGF then draws with its dvips
driver; not with XeTeX, whose XDV dvips cannot read):

```js
import { MetaPost, DviPages, DEFAULT_BUNDLES } from 'mp-tikz-wasm';
const mp = await MetaPost.create({ bundles: [...DEFAULT_BUNDLES, 'ghostscript'] });
const { dvi } = await mp.latex(doc, { output: 'dvi' });
const whole = await mp.dvips({ dvi });                 // whole.ps: the document's PostScript
const pdf = await mp.ps2pdf({ ps: whole.ps });         // pdf.pdf (Ghostscript with pdfwrite, loaded on the first call; below)

// one page, from the DVI as far as TeX has written it
const pages = new DviPages();
pages.push(chunk);                                      // as the bytes arrive; returns the complete pages
const page = await mp.dvips({ dvi: pages.pageDvi(n), page: n });
const onePage = await mp.ps2pdf({ ps: page.ps });       // a one-page PDF: the page is page 1 in it
```

| call | options | result |
| --- | --- | --- |
| `dvips(o)` | `dvi` (bytes), `page` (one page: its place in the file, 1-based, as `-p =N -l =N`), `jobName` (the PostScript's `%%Title`, default `doc`), `files` (EPS figures, `header=` files), `args` (more dvips options), `date` (the `%%CreationDate`: `'fixed'`, default, `'now'`, or an instant, as `latex()`'s) | `{ status, exitCode, ps, log, diagnostics, stats }`. dvips exits 1 after a problem it carried on from: a figure it could not find is a `'warning'`, with the PostScript; a font it found no file for is an `'error'` (its characters are blank: "dvips found no font file for …", as `latex()` says of dvisvgm's), and the PostScript is still in `ps`; `dvips: ! ...` stops it: `'error'`, `ps` null |
| `ps2pdf(o)` | `ps` (bytes or a string), `plain` (ps2pdf's arguments alone) | `{ status, exitCode, pdf, log, diagnostics, stats }`; `'warning'` with what Ghostscript warned of (PSTricks's transparency, for one: "Transparency operations ignored", as with `ps2pdf`); `'error'`, saying why, when Ghostscript failed, or its module could not be loaded or has no `pdfwrite` |

**Same input, same bytes.** dvips's PostScript is dated by `date`, as TeX is.
Ghostscript 10.08's pdfwrite ignores `SOURCE_DATE_EPOCH`: measured, its
`/CreationDate`, `/ModDate`, XMP dates and XMP UUID follow the clock, and its
`/ID` is an MD5 of the clock and the output file's name. So `ps2pdf()` runs
ps2pdf's own arguments (`ps2pdf` → `ps2pdf14` → `ps2pdfwr`: `-dSAFER
-dCompatibilityLevel=1.4 -dWriteXRefStm=false -dWriteObjStms=false ...
-sDEVICE=pdfwrite`) **plus `-dOmitInfoDate -dOmitID -dOmitXMP`**, Ghostscript's
own advice for PDFs that must not change, with argv[0] `gs` (pdfwrite writes
its command line into the PDF as a `%%Invocation` comment). The PDF has no
dates in its Info dictionary, no `/ID` and no XMP metadata; the title, author
and the rest that hyperref writes stay. The same PostScript gives the same
bytes on a rerun, in a fresh instance and in a warm one. It also embeds every
font: ps2pdf's default settings leave the 14 standard PostScript fonts
unembedded (an EPS that asks for Helvetica), so `<< /NeverEmbed [ ] >>
setdistillerparams` runs ahead of the document. Text stays text (fonts as
Type 1C subsets), so it can be searched and extracted. `plain: true` is ps2pdf
exactly, with the clock's dates and `/ID`. `src/ts/ps2pdf.ts` has the
arguments.

**The page mode.** TeX writes a DVI file one page at a time and the postamble
last. `DviPages` takes the bytes as they come and gives, for any complete page
*N*, `pageDvi(N)`: a valid DVI file of the preamble, pages 1 to *N*−1 as
*skeletons*, page *N* as TeX wrote it, and a postamble. dvips reads the pages
it skips for what carries over to later pages (headers, `!` literal headers,
`papersize` and `landscape`, background and colour-stack specials, font
definitions), so a skeleton keeps exactly the specials and font definitions
of a page, in order, between its `bop` and `eop`, and `dvips -p =N -l =N` on
that file writes page *N* alone, with what earlier pages set. The state is
explicit: `pages.state` (the preamble and the skeletons, itself a DVI prefix)
is all a later page needs, `new DviPages(state)` continues from it, and
`truncate(k)` forgets pages *k* and on when TeX writes them again. The same
input gives the same bytes in any order. `pageBytes(n)`, `counts(n)` (`\count0`
to `\count9`), `pageCount` and `complete` say what has arrived.

**Links between pages.** In a one-page PDF, hyperref's links to other pages
point nowhere. Measured on `test/golden/dvips/05-hyperref.tex` (three pages,
six links, four outline entries): pdfwrite writes hyperref's `\ref`,
`\hyperref` and `\pageref` links as named destinations (`/Dest (section.2)`),
and a one-page PDF defines only the destinations on its own page. Page 1's PDF
has 3 links, of which 2 name a destination on another page, and the 4 outline
entries, of which 3 point to other pages; page 2's 2 links and page 3's 1 link
all point to other pages; the outline is only in page 1's PDF (hyperref writes
it there). URI links (`\href`) work. The links are drawn (their borders are
part of the page) but lead nowhere. A host that shows one page at a time and
wants them working has to map the destination names to pages itself; nothing
here does that.

**Ghostscript.** `ps2pdf()` runs on a Ghostscript module of its own, with the
`pdfwrite` device: the Ghostscript port's lean-pdf build, pinned in the second
section of `vendor/GHOSTSCRIPT.lock` (the port's commit `5f235aa`, Ghostscript
10.08.0, Emscripten 6.0.0) and served from `dist/ghostscript-pdf/`
(`gs.mjs`, `gs.wasm`, `LICENSE`, `COPYING`, `SOURCE.md`). It is the lean build
that dvisvgm uses (the PostScript and PDF interpreters, `%rom%` fonts and init
files) plus `pdfwrite`: 13,595,494 bytes (9.0 MB gzipped) against the lean
build's 12,468,501 (8.6 MB), which stays dvisvgm's, in `dist/ghostscript/`. It
is fetched only when `ps2pdf()` is first called, whatever `ghostscript` and
`bundles` say; one module serves an instance's later calls, each in a fresh
Ghostscript interpreter instance. `ghostscriptPdfBaseUrl` says where it is, and
`modules.ghostscriptPdf` supplies its factory (in-process; a worker loads it from
beside its `index.js`). A module that cannot be loaded, or has no `pdfwrite`
(dvisvgm's lean one, say), gives an `'error'` result that says so. Like the lean
module, it is AGPL and ships apart: `mp-tikz-wasm-ghostscript-pdf-<version>`,
with its corresponding source (a `git archive` of the port's commit). To build
it: `GS_DIR=~/Source/ghostscript scripts/build-ghostscript.sh` (`npm run
build:ghostscript`), which runs `scripts/vendor-ghostscript.sh` (it copies each
pinned file into `vendor/ghostscript-pdf/`, refusing any whose sha256 differs,
and makes `source.tar.gz`) and fills `dist/ghostscript-pdf/`; `dist/ghostscript/`
comes out as before.

**Speed** (Node 23.10, Apple M4 Max, the median of 5 fresh processes for a first
call and of 50 later calls; page 1 of the gate's Type 1 case, 17 fonts, 461 KB of
PostScript and a 40 KB PDF, and of its PSTricks case, 149 KB and 2.7 KB):

| | Type 1 page | PSTricks page |
| --- | --- | --- |
| `pageDvi(n)` + `dvips()`, first call (imports and compiles `dvips.wasm`) | 44 ms | 24 ms |
| `pageDvi(n)` + `dvips()`, later calls | 19 ms | 6 ms |
| `ps2pdf()`, first call (imports `gs.mjs`, compiles and instantiates `gs.wasm`, lists its devices once, converts) | 122 ms | 169 ms |
| `ps2pdf()`, later calls (one module, a fresh interpreter instance per call) | 42 ms | 84 ms |

Of a later call, about 22 ms is starting and ending the interpreter instance
(Ghostscript's initialisation, the same for an empty file). Most of the rest of
the PSTricks page is setting up CMYK colour management, once per instance: a
line in grey or RGB takes 23–25 ms, the same line in CMYK 76 ms. With
`-dUseFastColor` the PSTricks page took 25 ms and the Type 1 page 41 ms, with the
same PDF content, but the option would appear in the `%%Invocation` comment, so
the bytes would change; it is not used. Of a first call:
compiling `gs.wasm` 6 ms (V8 compiles lazily, so the first runs are slower too),
instantiating it 7 ms, the device list 39 ms. Keeping one interpreter instance
between pages (each page's PostScript run inside `save` … `restore`, a PDF per
page through `-sOutputFile=out%d.pdf`) measured 20 ms a page for the Type 1 page
and 4 ms for the PSTricks one, but its PDFs are not always the bytes a fresh
instance writes: the PSTricks page's were, eight times over; the Type 1 page's
were not, and differed among themselves (the order of the font resources and of
some objects follows what the instance ran before). Since `ps2pdf()` promises
the same bytes for the same PostScript, it keeps a fresh instance per call.

`scripts/golden-dvips.mjs` (`npm run test:golden:dvips`) is the gate, on eight
cases (Type 1 fonts, EPS through graphicx's dvips driver, PSTricks, colour and
rotation, hyperref's pdfmarks, headers and papersize on page 1 only, landscape,
and state first set on page 2 and used on page 3: a colour running on from page
2, a page colour, a header file and a `!` header, a font). dvips.wasm's
PostScript, reading TeX Live's own tree, is byte-equal to TeX Live's dvips
2025.1 for the whole document. `dvips()` through the bundles, as a host calls
it, gives the same PostScript apart from the `%DVIPSCommandLine` comment
(argv[0]), with two exceptions the gate names: the Type 1 case is compared
ignoring whitespace (TeX Live's `psfonts.map`, written by updmap, has
`" TeXBase1Encoding ReEncodeFont "` where the bundle's, made from the source
maps, has no spaces inside the quotes, so dvips writes the braces and wraps the
lines differently; the bundle's map is left as it is), and the case with
T1-encoded Computer Modern is skipped (cm-super; the gate checks that `dvips()`
still reports the font missing). The PDF steps run two Ghostscripts, both
pinned (the lean-pdf section of `vendor/GHOSTSCRIPT.lock`): `ps2pdf()` on
`dist/ghostscript-pdf/gs.wasm`, and the native library built from the same
commit with the same devices and no fused multiply-adds (`libgs.10.08.dylib`,
through its C API, `scripts/gs-native.py`, a fresh instance per conversion, and
its driver `gsc`), all with the same arguments and argv[0] `gs`. Native
Ghostscript is the oracle against TeX Live's dvips through Homebrew's
Ghostscript 10.07.0, with ps2pdf's arguments and with the reproducible ones: the
same page count, every page equal pixel for pixel (pdftoppm, 100 dpi), and the
same text (pdftotext). The reproducible PDF: the same bytes on two runs at
different times; no dates, `/ID` or XMP; every font embedded (pdffonts). The
page mode: every page's PostScript from skeletons is byte-equal to dvips's from
the whole DVI so far, from a restored `state`, and out of order; every one-page
PDF has one page, the same bytes on a rerun, every font embedded, and the same
pixels and text as that page of the whole document's PDF. Then the wasm
Ghostscript, through `ps2pdf()`, for the whole document and every one-page PDF:
the same bytes on a rerun and from a fresh instance (a new `MetaPost`, so a new
module) as from a warm one; **byte for byte the native library's PDF, and
`gsc`'s**; one page per page, no dates, `/ID` or XMP, every font embedded, and
every page's pixels and text equal to TeX Live's side. One wasm-against-native
difference is named in the gate (and fails it if it stops happening): in the
hyperref case, the URI link's action dictionary has its two keys in the other
order (wasm `/S /URI`, native `/URI /S`) in the whole document's PDF and page
1's. pdfwrite takes them in the order PostScript's `forall` gives for hyperref's
`<< /Subtype /URI /URI (…) >>`, which follows the names' places in the name
table, and after that document's run these differ between the two builds (a
small file with the same link gives the same bytes on both). Everything else in
those PDFs, and every other PDF of the eight cases, is byte-identical. The
module's environment does not reach the bytes either. Emscripten's glue makes it
from `navigator.language` (`LANG`, so a browser's locale), `thisProgram` (`_`;
the script's path in Node) and fixed values, and Ghostscript would read
`GS_OPTIONS` from it. The gate runs the hyperref case (whole document and page
1) and a PSTricks page in two modules whose environments differ in every
variable, length and all (`LANG` `C.UTF-8` or `zh_Hant_TW.UTF-8`, a 4 KB variable
more), through `modules.ghostscriptPdf`, and requires the same bytes. So
`ps2pdf()` sets no environment of its own.

**Prepare once, finish per page: the host protocol.** A host that drives
`dvips.wasm` itself, as TeXforge does for its live preview, can skip dvips's
start-up on every page. `dvips.wasm` exports two functions besides `main`,
from `patches/dvips/0001-prepare-finish-entry-points.patch`:
`_tf_dvips_prepare(argc, argv)` runs dvips's start-up (kpathsea and
`texmf.cnf`, the ls-R databases, `config.ps`, `.dvipsrc`, `config.$PRINTER`,
`psfonts.map`) and returns; `_tf_dvips_finish(argc, argv)` runs one job on that
state. `main()` is the same code in the same order, and `dvips()` is unchanged:
it still runs `main()` in a fresh instance per call. This is the contract a host
codes against:

1. Instantiate `dvips.mjs` with `noInitialRun: true`, the session's environment
   (set in `preRun`) and its files (the texmf tree, mounts), and `FS.chdir` to
   the folder the jobs run in. dvips writes the DVI file's path (the current
   folder and the name) into the PostScript, so keep this folder; nothing in a
   job changes it.
2. Call `_tf_dvips_prepare` once, with argv in the module's memory as
   `callMain` builds it (the strings and the pointer array on the stack through
   `stackAlloc`, a null after the last pointer; `stackRestore` afterwards).
   0 means the instance is ready. Anything else means it is not: report the
   output, and use a new instance.
3. Take the snapshot: `HEAPU8.slice()` and `stackSave()`.
4. Before every job, put both back. If memory has grown since the snapshot
   (`HEAPU8.length` is larger; re-read `Module.HEAPU8`, since growth replaces
   the view), zero the bytes past the snapshot's length; then
   `HEAPU8.set(snapshot)` and `stackRestore(sp)`. Write the DVI file, call
   `_tf_dvips_finish`, and read its status and the output file.
5. After every job, failed or not, close every stream above descriptor 2
   (`FS.streams`, `FS.close`). A successful job leaves none (finish closes the
   DVI file and kpathsea's `missfont.log`); a failed one can leave the file it
   was reading open (a corrupt PK font, say).

The options split between the two. prepare takes the session's options, every
option but the per-job ones; finish takes only the per-job ones: `-p`, `-pp`,
`-l` (not `-landscaperotate`), `-o`, and the DVI file's name. Each word must be
complete in itself, so an option whose value is a separate word has both words
in the same call. finish's argv[0] is not used; `%DVIPSCommandLine` shows
prepare's argv followed by finish's argv[1..], the command line a fresh dvips
would have had. An `exit()` inside either function comes back to it as its
status, the argument as dvips gave it (writet1's `exit(-1)` on a broken Type 1
font returns -1, which a shell shows as 255; `callMain` returns -1 too): the
runtime neither exits nor aborts (no `onExit`, no `quit`), and the standard
streams stay open. A job that fails after it began writing leaves the partial
PostScript a native dvips leaves, since finish flushes every stream, as
`exit()` would.

Status 64 (`EX_USAGE`, with a line `dvips: ! …` on stderr saying why) means
misuse, and no job ran:

- an option in the wrong function, or a file name given to prepare;
- finish before prepare, after a prepare that failed, or on memory a finish has
  already used (the snapshot was not put back);
- output to standard output (`-o -`, or filter mode `-f` without `-o`), which
  the end of a job would close;
- input from standard input: prepare with `--` (dvips would ask for options on
  stdin), or finish in filter mode with no DVI name;
- `-o` in finish when `PRINTER` is set: prepare read `config.$PRINTER`, which a
  fresh `dvips -o` skips (without `-o` the job is the fresh one);
- `TEXMFLOG` set (prepare): kpathsea opens that log at its first search and
  keeps it open, which a snapshot cannot hold, so prepare closes it, refuses
  ("`TEXMFLOG is set: unset it`") and leaves the instance unprepared. TeX Live
  leaves it unset.

What prepare read is fixed for the instance: `texmf.cnf`, the ls-R files,
`config.ps`, `.dvipsrc`, `config.$PRINTER`, `psfonts.map` and the maps given to
prepare, and the environment. Change any of them and prepare a new instance.
Fonts (TFM, VF, PK), headers and figures are looked up during each finish, so
one added after prepare is found as a fresh dvips finds it, also in a new
folder of a tree with no ls-R (measured: a PK under `TEXMFHOME` and under
`TEXMFVAR`, where `mktexpk` puts the PKs it makes, a TFM and a VF, each in a
folder made after prepare). One caveat: kpathsea lists a path element's `//`
subfolders the first time it searches it and keeps the list, and prepare
searches the `TEXCONFIG` and `TEXFONTMAPS` paths, so a folder that is on one of
those keeps prepare's listing. Do not add files to those folders during a
session; prepare again instead.

Speed (Node 23.10, Apple M4 Max, under `nice` with other builds running; the
median of 28 jobs, the whole document and every page of the eight gate cases):
reading TeX Live's own tree (a 4 MB ls-R, a 5.5 MB `psfonts.map`), a fresh
dvips took 233 ms a job and restore + finish 7.6 ms, of which the restore was
0.5 ms, for a 33.3 MB snapshot. Through the bundles, whose start-up is small,
a fresh `dvips()` call took 3.5 ms and restore + finish 1.2 ms (restore 0.2 ms,
snapshot 16.0 MB).

`scripts/golden-dvips-prepare.mjs` (`npm run test:golden:dvips-prepare`) is the
gate, on the same eight cases, with TeX Live's tree and with the bundles. Every
job from one snapshot (every page and the whole document, forwards, backwards
and shuffled; session options such as `-D 300 -mode cx`, `-D 1200`, `-t a4 -q
-h … -Ppdf`) has the status, terminal output and PostScript, byte for byte, of
a fresh `main()` on the whole command line. After a failed job (a missing or
truncated DVI file, a corrupt PK font, a refused option, and a Type 1 font cut
in half, which fails mid-run, in the middle of downloading it: its partial
PostScript, 31,407 bytes, is fresh `main()`'s and native dvips's) the stack
pointer is back, the runtime has neither exited nor aborted, the current folder
is the same and the next job is the fresh one. It checks every refusal above,
the descriptors left after prepare (0 to 2) and after each job, memory grown
past the snapshot (zeroed and not), and fonts added after prepare. Skipping the
restore gives 64 (the guard); the build without the guard
(`DVIPS_MUTANT=no-guard scripts/build-dvips-wasm.sh`, into
`build/dvips/mutant`) then fails ("Second input filename (doc.dvi)
specified"), and `--mutant=no-restore` or `--mutant=no-restore-unguarded`
makes the gate fail; so does `--mutant=no-fflush`, the build whose finish does
not flush after a job (`DVIPS_MUTANT=no-fflush`, into
`build/dvips/mutant-fflush`), on the mid-run case. Last, `main()` through
`callMain` in the shipped `dvips.wasm` and in this one gives the same status,
output and bytes on every page and on the error cases.

### 4.7 Metafont and GFtoPK: bitmap fonts from Metafont sources

`metafont()`, `gftopk()` and `makePk()` run Metafont (`mf.wasm`: TeX Live 2025's
`mf-nowin`, 2.71828182, with no online display) and GFtoPK 2.4 (`gftopk.wasm`),
built from the pinned TeX Live source by `npm run build:mf`
(`scripts/native-metafont.sh`, `scripts/build-mf-wasm.sh`,
`scripts/make-mf-base.mjs`). They are for fonts that exist only as Metafont
sources (`bbm10` of the `bbm` package, `eiadcr10`), which a TeX installation
makes with `mktexpk` when a driver asks for them: here there is no process to
run, so the host asks. Each call is a fresh module.

```js
const files = { 'cmr10.mf': …, 'cmbase.mf': …, 'roman.mf': … };   // the font's sources (or in the texmf tree)
const r = await mp.makePk({ font: 'cmr10', mode: 'ljfour', dpi: 657, bdpi: 600, files });
// r.pk (cmr10.657pk), r.gf (cmr10.657gf), r.tfm (cmr10.tfm), r.log (the transcript),
// r.command: ['\\mode:=ljfour;', 'mag:=1+57/600;', 'nonstopmode;', 'input', 'cmr10']
const m = await mp.metafont({ args: ['\\mode:=cx;', 'mag:=1;', 'nonstopmode;', 'input', 'cmr10'], files });
// m.outputs: { 'cmr10.300gf': …, 'cmr10.tfm': …, 'cmr10.log': … }
const k = await mp.gftopk({ gf: m.outputs['cmr10.300gf'], gfName: 'cmr10.300gf' });   // k.pk, k.pkName 'cmr10.300pk'
```

`makePk()` does what TeX Live's `mktexpk --mfmode MODE --bdpi BDPI --mag MAG
--dpi DPI FONT` does, with the same arithmetic (`src/ts/metafont.ts`). The mode
is checked against `bdpi` by Metafont itself, and replaced by mktexpk's guess
from `bdpi` when it does not match (`ljfour` for 600, `cx` for 300; a warning
says so). `mag` defaults to the one kpathsea passes mktexpk, always the quotient
form (`1+0/600`, `1+57/600`, `1+120/600`). Metafont then runs with `\mode:=MODE;
mag:=MAG; nonstopmode; input FONT`, and `gftopk ./FONT.DPIgf FONT.DPIpk` follows.
The errors after which mktexpk keeps the font (strange paths, `bad pos`,
`angle(0,0)`) give status `'warning'`; any other error gives `'error'`, as
mktexpk fails then. `dpi` is mktexpk's `--dpi`, already a true magstep where one
is meant; `kpseMagstepFix(dpi, bdpi)`, exported with `maketexMag`, `guessMode`,
`mfCommand`, `mfEnv` and `MF_BASE_ARGS`, rounds as kpathsea does (657 for magstep
0.5 at 600), for hosts that run the modules themselves.

Files: the working directory first (`files`, which stay on the instance until
`removeFiles`, as for every tool), then the texmf tree's `metafont/` and
`fonts/source/` (through its `ls-R`, as for every engine; no bundle has font
sources). Metafont reads nothing outside the module and writes only in its
working directory: `-output-directory`, and a `-jobname` with a directory, are
refused, because the transcript and the fonts would otherwise go where they say,
also into a `texmfDir` mounted from the host. kpathsea runs no `mktexmf`
(`MKTEX* = 0`, and the modules import nothing that could start a process). The
terminal is empty: a run that waits for input stops with "End of file on the
terminal".

**The base.** Every run loads `mf.base`, plain Metafont with `modes.mf`, dumped as
TeX Live's fmtutil dumps it (`mf-nowin -ini -jobname=mf -progname=mf
-translate-file=cp227.tcx mf.ini`, at the fixed date). `base: 'auto'` (default)
takes the prebuilt one from the Metafont kit, `metafont/` beside `index.js`
(`metafontBaseUrl`), and dumps one on first use if there is none.
`'prebuilt'` and `'dump'` choose; a `Uint8Array` is a base of the host's;
`'none'` is for INIMF runs (`-ini`, which load none anyway). The kit holds the
base and its sources, `mf.ini`, `plain.mf`, `modes.mf` and `cp227.tcx`, pinned by
sha256. The dump writes the first three into its working directory, so that
their names, which Metafont keeps in the base, are the bare ones. It finds the
translation file where WEB2C points, through the host: a kit without
`cp227.tcx` makes the dump an error, not a base without its translation table.
Both bases are the same file (156,480 bytes); the dump takes 8-22 ms, once per
instance. `main_memory` is TeX Live's 5,000,000 words on every run: the base records
the size it was dumped at, so a dump at another size is another file (it still
loads).

**The date.** The GF file's comment ("METAFONT output 2025.01.01:0000"), which
gftopk copies into the PK file, and the transcript have the time Metafont sees:
`date` as for `latex()` (`'fixed'`, the default, 2025-01-01T00:00:00Z; `'now'`;
an instant), through SOURCE_DATE_EPOCH and FORCE_SOURCE_DATE.

| Method | Options | Result |
|---|---|---|
| `metafont(o)` | `args` (mf's command line after the program name, a word per element), `files`, `base` (`'auto'`, `'prebuilt'`, `'dump'`, `'none'`, or a base's bytes), `date` | `{ status, exitCode, outputs, log, diagnostics, stats }`: `outputs` has what mf wrote, by name (the GF, the TFM, the transcript; `mf.base` after `-ini`) |
| `gftopk(o)` | `gf` (bytes), `gfName` (`cmr10.600gf`, which says the resolution), `pkName` (default the GF's with `pk`), `args` | `{ status, exitCode, pk, pkName, log, diagnostics, stats }` |
| `makePk(o)` | `font`, `mode` (omitted: guessed from `bdpi`), `dpi`, `bdpi`, `mag` (default kpathsea's), `files`, `base`, `date` | `{ status, font, mode, dpi, mag, command, gfName, gf, pkName, pk, tfm, log, gftopkLog, diagnostics, stats }` |

**The gate**, `npm run test:golden:mf` (`scripts/golden-mf.mjs`; TeX Live 2025 on
PATH, and `scripts/native-metafont.sh` built), 102 checks, one skipped: cmr10,
bbm10 and eiadcr10 in `ljfour` at 600, 657 and 720 dpi (magsteps 0, 0.5 and 1),
cmr10 in `cx` at 300 and bbm10 in `cx` at 360. For each, the GF, TFM and PK of
TeX Live's own `mf-nowin` and `gftopk`, of the same programs built natively from
the pinned source, of `makePk()` with the prebuilt base and of `makePk()` with a
base it dumped, and of TeX Live's `mktexpk` with the same arguments (its PK,
under the same name), are the same bytes; the transcript is the pinned native
one's, and TeX Live's but for its file paths. All runs, native and wasm, have
SOURCE_DATE_EPOCH and FORCE_SOURCE_DATE=1. TeX Live's dvips, asked for the 9
fonts at `-mode ljfour -D 600` and the 2 at `-mode cx -D 300` with `MKTEXPK`
on, runs mktexpk through kpathsea with exactly `makePk()`'s arguments
(`--mfmode ljfour --bdpi 600 --mag 1+57/600 --dpi 657 bbm10`, …), and the PK it
makes is `makePk()`'s; the one skip is cmr10 at 600 dpi, for which TeX Live
ships a PK, so kpathsea makes none. The bases: a fresh wasm dump, the prebuilt
`mf.base`, the pinned native mf's dump and TeX Live's dump from the same files
are one file; TeX Live's own (fmtutil's) differs only by the file paths kept in
its string pool, and the fonts made with it are the same. Another epoch changes
the GF and PK (their comment), on both sides alike, and not the TFM. Mutants that
must fail: another mode at the same resolution (canonex), another magstep,
601 dpi, a base dumped with another `blacker`, a damaged base. The mktexpk and
dvips runs write in `build/golden-mf/` only (`TEXMFVAR` and `MT_DESTROOT` there).
`test/e2e/metafont.test.ts` checks the isolation: a fresh module per call,
nothing read or written outside it, a `texmfDir` left as it was, no mktexmf, an
empty terminal, and a kit without `cp227.tcx`.

Speed (Node, M4 Max, under load): `makePk()` 31-42 ms a font with the prebuilt
base (Metafont 23-34 ms, gftopk 6-9 ms), 70 ms for the first call (the module's
compile); the dump adds 8-22 ms to an instance's first call.

## 5. The CLI

`mpost-wasm` should be a drop-in for `mpost` for the flags people actually use:

```
mpost-wasm [OPTION]... [&MEMNAME] [MPNAME[.mp]] [COMMANDS]
mpost-wasm --dvitomp DVINAME[.dvi] [MPXNAME[.mpx]]

  -interaction=MODE     batchmode|nonstopmode|scrollmode
  -numbersystem=SYSTEM  scaled|double|binary|interval|decimal
  -jobname=STRING
  -tex=PROGRAM          tex|latex|etex   (we accept only these)
  -s INTERNAL=VALUE
  -T, -troff            accepted, warns that troff mode is unsupported
  -file-line-error
  -halt-on-error
  -recorder             writes a .fls listing every file opened
  -help  -version

  --texmf=DIR           extra texmf root (MPWASM_TEXMF)
  --bundle=NAME         add a bundle
  --format=svg|eps|json default eps, matching upstream

mpost-wasm --prerender [--figures=DIR] [--force] [--dry-run] PAGE.html...
```

Accept and ignore with a warning: `-ini`, `-mem=`, `-progname=`,
`-kpathsea-debug=`, `-restricted` (we are always restricted), `-debug`.

Exit codes must match `mpost`: 0 on success, 1 on error. Output files go to the
CWD with the same `outputtemplate` semantics (`%j`, `%c`, `%d`, …).

### 5.1 Saved figures: `--prerender` and `mpTikzWasm.saveFigures()`

The drop-in tags (`auto.ts`) identify every diagram element by
`figureHash()` (`figures.ts`): six lowercase base-36 characters of the SHA-256
of its kind, the attributes that change the output (`fonts`, `tex`, `engine`)
and the wrapped document. That one identity names the IndexedDB entry, the
SVG id prefix (`mpwHASH-`) and the saved file `figure-HASH.svg`. The engine
build is left out on purpose: the hash identifies the source, so saved files
survive a library upgrade (re-run with `--force` after one that changes the
output).

`mpost-wasm --prerender page.html …` reads each page, finds the four tag forms
as the browser would (script bodies raw, custom-element bodies and attribute
values entity-decoded), typesets each element with the browser's defaults
(deterministic, seed 42) and writes the file into the directory the page's
loader names in `data-figures` (default `figures/`, next to the page) or into
`--figures=DIR`; `--base=DIR` resolves each page's `data-figures` against DIR
instead of the page's own directory, for a rendered copy saved elsewhere. Each
page's figures get the bundles its loader names in `data-bundles`, parsed as
`auto.js` parses them (`bundleList()` in `figures.ts`, shared by both), with an
engine per distinct list; `--opentype` adds the OpenType bundles to every page,
and `createOptions.bundles` (API) overrides the pages. Files that exist are
kept; `--force` re-renders; `--dry-run` lists. Exit 1 if any figure failed (nothing is written for it, so it is tried
again next time). `prerender()` in `dist/prerender.js` is the same thing as a
function.

In the browser, with `data-figures="figures/"` on the loader, `render()`
looks in IndexedDB, then fetches `figures/figure-HASH.svg` (a 404, or a
server that answers every path with its index page, is a miss), and only then
starts an engine — so a page whose figures are all saved loads no wasm, no
bundle manifest, and (since 0.3.1) only five small modules: `auto.js`,
`figures.js`, `logger.js`, `bundles-config.js` and `tex/cache-key.js`, about
17 KB gzipped. `auto.js` imports `index.js`, and with it the rest of the
library, only where it creates the engine.
`mpTikzWasm.saveFigures()` waits for renders in flight and writes every
successful figure into a folder chosen with the File System Access API
(Chrome, Edge; call it from the console or a click) or, elsewhere or with
`{ zip: true }`, downloads a store-only zip; `mpTikzWasm.figures()` returns
the list. A MetaPost element with several `beginfig` blocks saves the several
`<svg>` roots it injects, joined by newlines — exact for the tags, but not a
single SVG document.

### 5.2 The drop-in tags, for reference

`dist/auto.js` (`src/ts/auto.ts`) is the tikzjax-style integration; the
README ("Drop-in tags") and the guide are the user-facing accounts. The
contract in one place:

| Form | Renders | After a change |
| --- | --- | --- |
| `<script type="text/tikz">`, `<script type="text/metapost">` | once, when found; the script is replaced by a `<figure>` | nothing (it is gone) |
| `<tikz-diagram>`, `<metapost-diagram>` | when connected (custom elements); the SVG goes in a `<figure>` inside the element | typesets again on new text content, `el.source = …`, or an output-affecting attribute; debounced |
| the same, with `data-replace` | as above, then the element is replaced by its `<svg>` root(s) | nothing: the SVG is static |

**Element attributes** (`data-` prefix optional on the custom elements):
`libraries`, `packages`, `preamble`, `border`, `gdlibraries`, `engine`
(`auto` / `latex` / `lualatex` / `luatex` / `plain`), `fonts` (`paths` /
`woff2`) for TikZ; `tex`, `prologues` for MetaPost; and for all of them `alt`,
`cache="off"`, `show-console`, `debounce` (ms, default 200; custom elements),
`replace` (custom elements). Presentational attributes (`class`, `style`,
`id`, `title`, `aria-*`, …) never trigger a re-render.

**Wrapping** (`wrapTikz`, `wrapMetaPost` in `figures.ts`): a complete document
is used as is. A TikZ body is otherwise put in
`\documentclass[tikz,border=2pt]{standalone}` with its packages, libraries
and preamble, inside a `tikzpicture` unless it is one (`tikzpicture`, `\tikz`,
`axis`). A body that starts with `\begin{tikzcd}`, `\begin{circuitikz}`,
`\chemfig` or `\schemestart` draws its own picture: it is not nested, and gets
`\documentclass[border=…]{standalone}` + `\usepackage{tikz}`, which crops any
body. A MetaPost body without `beginfig` becomes one figure, `input` lines
hoisted above it. The SVG of a wrapped body is the standalone page
(`--bbox=papersize`), border included.

**Loader attributes** (on the `<script>` that loads `auto.js`): `data-base`,
`data-bundles` (`+name` adds to `DEFAULT_BUNDLES`), `data-worker="off"`,
`data-observe="off"`, `data-snapshot="on"`, `data-prefetch="off"`,
`data-figures`, `data-cache="off"`, `data-log`.

**The `mp-tikz-wasm:rendered` event** bubbles from the `<figure>` (or, with
`data-replace`, from the `<svg>` after the swap), with `detail`: `kind`, `ok`,
`ms`, `cached`, `from` (`cache` | `file` | `engine`), `hash`, `name`
(`figure-HASH.svg`), `update` (a re-render of a live element) and `replaced`.

**`window.mpTikzWasm`**: `render({ kind, source, attrs })`, `setLogLevel()`,
`figures()` (the figures now shown, from any source), `saveFigures()`,
`addFiles()`, `figureHash()`, `figureName()`, `autoRender(root)`,
`wrapTikz()`, `wrapMetaPost()`.

**Ids and classes.** The tags prefix every id in a figure with `mpwHASH-`, so
that figures on one page cannot collide; classes are left alone. The bundled
TikZ library `svg.attributes` sets them from TikZ (`svg class`, `svg id`,
`svg attributes` on a scope, path or node); the README has the details and a
reveal.js example.

**Untrusted sources.** The tags insert SVG as is. Sanitise SVG from someone
else's source with DOMPurify (README, "Untrusted sources"); `sanitizeSvg()` is
deprecated.

## 6. Extension points

* **`runScript`** — `runscript "…"` in MetaPost calls your function; the
  returned string is injected as MetaPost source. Opt-in (`docs/10` §3).
  The obvious uses: fetching data, computing with JS libraries, calling back
  into an application's model.
* **`makeText`** — override the TeX Bridge entirely. Return MetaPost source for
  a `btex` block, or `undefined` to fall through to the normal path. This is
  the hook for "render labels with MathJax and inject them as `special`s", or
  for a *remote* TeX service:

  ```ts
  makeText: (tex, verbatim) => verbatim ? '' : cacheFromServer(tex)
  ```

  Because the callback must be synchronous, a remote service has to be primed
  asynchronously first; the fixpoint loop (`docs/05` §5) is exactly the
  mechanism for that — return `undefined` on a miss and the bridge will
  re-run after your async prefetch resolves.
* **`onFindFile`** — last-chance hook before `find_file` returns `NULL`.

## 7. Framework glue (ship as examples, not as dependencies)

* `examples/react/` — a `<MetaPost source={...} />` component.
* `examples/observable/` — a notebook cell.
* `examples/vite-plugin/` — compile `.mp` files at build time to inline SVG.
* `examples/node-cli/` — batch-convert a directory.
* `examples/editor/` — CodeMirror + live preview + error gutter, which is the
  demo that sells the project.
