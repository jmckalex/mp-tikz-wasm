/**
 * mp-tikz-wasm — public types. Mirrors reference/api.d.ts (the M7 contract);
 * see docs/08-javascript-api.md for the rationale behind each choice.
 */

export type BundleName =
  | 'core' | 'cm-tfm' | 'cm-type1' | 'tex-plain' | 'latex-core' | 'latex-extra'
  | 'opentype' | 'otf-fonts' | 'classico' | 'ghostscript' | 'latex-doc' | 'xetex'
  | (string & {});

export interface BundleSpec {
  name: string;
  /** URL (browser) or directory (Node) of the bundle's manifest.json. */
  manifestUrl: string;
  blobBaseUrl?: string;
}

export type NumberSystem = 'scaled' | 'double' | 'decimal' | 'binary' | 'interval';
export type TexEngine = 'none' | 'plain' | 'etex' | 'latex' | 'auto';

export type MpFileType =
  | 'terminal' | 'error' | 'program' | 'log' | 'postscript' | 'bitmap'
  | 'memfile' | 'metrics' | 'fontmap' | 'font' | 'encoding' | 'text';

export type PrefetchKind = 'metapost' | 'latex' | 'lualatex' | 'plain';

/** How much a run writes to the console; each level includes the ones before it. */
export type LogLevel = 'silent' | 'error' | 'warn' | 'info' | 'debug' | 'trace';
/** Who produced a log record: an engine's own output, the bundle loader, or the library itself. */
export type LogSource = 'metapost' | 'tex' | 'dvisvgm' | 'xdvipdfmx' | 'bibtex' | 'makeindex' | 'dvips' | 'ghostscript' | 'metafont' | 'gftopk' | 'bundle' | 'host';
export interface LogRecord {
  level: Exclude<LogLevel, 'silent'>;
  source: LogSource;
  message: string;
  /** Milliseconds since the engine was created. */
  time: number;
}

export interface MetaPostOptions {
  /** Bundles to load. Default: ['core', 'cm-tfm', 'cm-type1', 'tex-plain', 'latex-core'] when a bundleBaseUrl is known. */
  bundles?: (BundleName | BundleSpec)[];
  /** Base URL (browser) or directory (Node) under which `<bundle>/manifest.json` lives. */
  bundleBaseUrl?: string;
  /** Node only: a texmf directory to mount directly (mirrors build/texmf). Overrides bundles. */
  texmfDir?: string;

  numberSystem?: NumberSystem;          // default 'scaled'
  tex?: TexEngine;                      // default 'auto'
  texPreamble?: string;                 // MPTEXPRE equivalent

  deterministic?: boolean;              // default true
  randomSeed?: number;                  // default 42

  interaction?: 'batch' | 'nonstop' | 'scroll';   // default 'nonstop'
  haltOnError?: boolean;                // default false
  /** false selects the classic .mpx path instead of the make_text path. */
  extensions?: boolean;                 // default true
  /** Append `end.` after `input <job>` so a file that forgets `end` still finishes cleanly (default true). */
  autoEnd?: boolean;

  memoryLimitBytes?: number;
  /** A run is terminated when it makes no progress (no engine phase change, no file fetched) for this long.
   *  Default 20 000 ms; worker only. It is a stall limit, not a total: a first run on a slow host may fetch
   *  a hundred files one after another and is not cut short for it. */
  timeoutMs?: number;
  /** Fetch, in parallel, the bundle files a first run of these kinds needs, right after the engine starts
   *  (from `bundles/hot.json`, recorded at build time). On a high-latency host this turns ~90 serial
   *  round trips into a few seconds. The drop-in tags do it automatically for the kinds the page contains. */
  prefetch?: PrefetchKind[];
  texTimeoutMs?: number;                // default 15_000
  maxTexRuns?: number;                  // default 5

  runScript?: (code: string) => string;
  makeText?: (text: string, verbatim: boolean) => string | undefined;
  onFindFile?: (name: string, type: MpFileType, mode: 'r' | 'w') => string | undefined;

  cache?: 'memory' | false;             // snippet cache
  /** How much each run writes to the console (default 'warn'). 'silent': nothing. 'error': the errors of every run
   *  (MetaPost, TeX, dvisvgm, bundles). 'warn': plus warnings. 'info': plus one line per run and per engine pass,
   *  with timings. 'debug': plus the engines' own terminal output, line by line, as it is written. 'trace': plus
   *  every file looked up or fetched and every label-cache lookup. `mp.logLevel = 'debug'` changes it at any time. */
  logLevel?: LogLevel;
  /** Receives every record the level admits, instead of the console (also the 'record' event). */
  logger?: (record: LogRecord) => void;
  /** Every line the engines print, whatever the level (also the 'log' event). */
  log?: (line: string) => void;
  wasmUrls?: { mplib?: string; tex?: string };
  /**
   * PostScript in LaTeX documents (PSTricks, EPS images, `\special{ps: …}`,
   * graphicx's rotation and scaling under its dvips driver) through a separate
   * Ghostscript module (AGPL), loaded only when a document's DVI carries such
   * PostScript. On by default when the `ghostscript` bundle is in `bundles`;
   * set it for `texmfDir`, which has no bundle list.
   */
  ghostscript?: boolean;
  /** Where the Ghostscript module's gs.mjs and gs.wasm are; default `ghostscript/` beside index.js. */
  ghostscriptBaseUrl?: string;
  /**
   * Where ps2pdf()'s Ghostscript module (gs.mjs and gs.wasm: the lean-pdf build, with the
   * pdfwrite device; AGPL) is; default `ghostscript-pdf/` beside index.js. It is loaded only
   * when ps2pdf() is called, whatever `ghostscript` and `bundles` say.
   */
  ghostscriptPdfBaseUrl?: string;
  /**
   * Where the Metafont kit is (mf.base, and the base's sources mf.ini, plain.mf, modes.mf and
   * its translation file cp227.tcx, for a dump on first use); default `metafont/` beside index.js.
   * Fetched only by metafont() and makePk().
   */
  metafontBaseUrl?: string;
  /** Pre-loaded Emscripten module factories (e.g. for a single-file build); in-process mode only. */
  modules?: { mplib?: (opts?: Record<string, unknown>) => Promise<any>; tex?: (opts?: Record<string, unknown>) => Promise<any>; luatex?: (opts?: Record<string, unknown>) => Promise<any>; dvisvgm?: (opts?: Record<string, unknown>) => Promise<any>; ghostscript?: (opts?: Record<string, unknown>) => Promise<any>; ghostscriptPdf?: (opts?: Record<string, unknown>) => Promise<any>; bibtex?: (opts?: Record<string, unknown>) => Promise<any>; makeindex?: (opts?: Record<string, unknown>) => Promise<any>; xetex?: (opts?: Record<string, unknown>) => Promise<any>; xdvipdfmx?: (opts?: Record<string, unknown>) => Promise<any>; dvips?: (opts?: Record<string, unknown>) => Promise<any>; mf?: (opts?: Record<string, unknown>) => Promise<any>; gftopk?: (opts?: Record<string, unknown>) => Promise<any> };
  /** Custom bundle I/O (e.g. files embedded in the page); in-process mode only. */
  bundleIO?: { fetch(url: string): Promise<Uint8Array>; fetchSync?: (url: string) => Uint8Array; fetchJson(url: string): Promise<unknown> };
  /** Run in-process instead of in a Web Worker (default: worker in browsers, in-process in Node). */
  worker?: boolean;
  /** Default for latex()'s snapshot option. Node: 'auto' (tikz.fmt from local files is free). Browser: 'none',
   *  because the 5.8 MB format does not compress and costs more to download than the files it replaces
   *  (2.5 MB gzipped); set 'auto' when many TikZ figures amortise it or the format is already cached. */
  snapshot?: 'auto' | 'none';
}

export type OutputFormat = 'svg' | 'eps' | 'json' | 'none';

export interface RunOptions {
  format?: OutputFormat | OutputFormat[];   // default 'svg'
  prologues?: 0 | 1 | 2 | 3;                // default 3 for svg, 0 for eps
  procset?: 0 | 1;
  files?: Record<string, string | Uint8Array>;
  jobName?: string;                          // default 'job'
  internals?: Record<string, number | string>;
  tex?: TexEngine;
  svg?: SvgPostOptions;
  signal?: AbortSignal;
}

export interface SvgPostOptions {
  /** Round numbers to this many decimals (default 3). false = leave MetaPost's %.6f. */
  precision?: number | false;
  /** Prefix glyph ids so several figures can be inlined on one page (default: per figure). */
  idPrefix?: string | false;
  /** Rewrite xlink:href to href. Default false (keep upstream output). */
  modernHref?: boolean;
  /** Add role="img" and a <title>. */
  title?: string;
  /** Units for width/height: 'pt' keeps MetaPost's, 'px' converts at 96/72, 'none' drops them. */
  units?: 'pt' | 'px' | 'none';
}

export type Status = 'ok' | 'warning' | 'error' | 'fatal';

export interface RunResult {
  status: Status;
  history: 0 | 1 | 2 | 3 | 4;
  figures: FigureResult[];
  log: string;
  texLog?: string;
  diagnostics: Diagnostic[];
  stats: RunStats;
  artifacts: Record<string, Uint8Array>;
}

export interface FigureResult {
  charcode: number;
  bbox: [number, number, number, number];
  width: number; height: number; depth: number; italicCorrection: number;
  svg?: string;
  eps?: string;
  json?: Figure;
}

export interface RunStats {
  totalMs: number;
  metapostMs: number;
  texMs: number;
  texRuns: number;
  metapostRuns: number;
  snippetCacheHits: number;
  snippetCacheMisses: number;
}

export interface Diagnostic {
  severity: 'error' | 'warning';
  source: 'metapost' | 'tex' | 'bundle' | 'host' | 'bibtex' | 'makeindex' | 'dvips' | 'ghostscript' | 'metafont' | 'gftopk';
  message: string;
  help?: string[];
  file?: string;
  line?: number;
  column?: number;
  snippet?: string;
}

export interface ProgressEvent {
  /** `fetching`: a bundle file is being fetched on demand (Worker only); `detail` is its name. */
  phase: 'loading' | 'fetching' | 'scanning' | 'typesetting' | 'running' | 'rendering';
  detail?: string;
  current?: number;
  total?: number;
}

// ---- structured figure representation (mirrors mplibps.h) -----------------

export interface Figure {
  charcode: number;
  bbox: [number, number, number, number];
  width: number;
  height: number;
  depth: number;
  italicCorrection: number;
  objects: GraphicObject[];
}

export type GraphicObject =
  | FillObject | StrokeObject | TextObject | ClipObject | BoundsObject | SpecialObject;

export interface Knot {
  x: number; y: number;
  lx: number; ly: number;
  rx: number; ry: number;
  leftType: KnotType; rightType: KnotType;
}
export type KnotType = 0 | 1 | 2 | 3 | 4 | 5;

export interface Color { model: 'none' | 'grey' | 'rgb' | 'cmyk'; values: number[] }

interface ObjectBase { prescript?: string; postscript?: string }

export interface FillObject extends ObjectBase {
  type: 'fill'; path: Knot[]; closed: boolean; htap?: Knot[]; pen?: Knot[];
  color: Color; ljoin: number; miterlimit: number;
}
export interface StrokeObject extends ObjectBase {
  type: 'stroke'; path: Knot[]; closed: boolean; pen?: Knot[];
  color: Color; ljoin: number; lcap: number; miterlimit: number;
  dash?: { offset: number; pattern: number[] };
}
export interface TextObject extends ObjectBase {
  type: 'text'; text: string; font: string; designSize: number; color: Color;
  width: number; height: number; depth: number;
  transform: [number, number, number, number, number, number];
}
export interface ClipObject { type: 'startClip' | 'stopClip'; path?: Knot[] }
export interface BoundsObject { type: 'startBounds' | 'stopBounds'; path?: Knot[] }
export interface SpecialObject extends ObjectBase { type: 'special'; script: string }

// ---- LaTeX / TikZ documents (tex.wasm → dvisvgm.wasm) ----------------------

export interface LatexRunOptions {
  /** Which engine and format run the document. Default 'latex' (pdfTeX in DVI mode). 'plain' is
   *  plain TeX with e-TeX extensions (TeX Live's etex; PGF needs them); 'tex' is Knuth-compatible
   *  plain.fmt. 'lualatex' and 'luatex' run LuaTeX in DVI mode (TeX Live's dvilualatex/dviluatex),
   *  which is what TikZ's graphdrawing library and \directlua need; text is set in the Type 1
   *  fonts unless the `opentype` bundle is loaded, which adds luaotfload and so \usepackage{fontspec}
   *  with real OTF/TTF faces. 'xelatex' and 'xetex' run XeTeX (TeX Live's xelatex/xetex), which
   *  needs the `xetex` bundle, and the `opentype` bundle for its default Latin Modern OpenType
   *  fonts and fontspec: XeTeX writes XDV, which dvisvgm turns into SVG, or, with output 'pdf',
   *  xdvipdfmx into the PDF, as xelatex runs it. 'auto' picks 'lualatex' when the source uses
   *  graphdrawing, \directlua or luacode, 'plain' for a \bye document, 'latex' otherwise. */
  engine?: 'latex' | 'plain' | 'etex' | 'tex' | 'lualatex' | 'luatex' | 'xelatex' | 'xetex' | 'auto';
  /** What the run produces: 'svg' (default; DVI, then one SVG per page through dvisvgm) or 'pdf'
   *  (pdfTeX's or LuaTeX's own PDF back end, or xdvipdfmx after XeTeX: `pdf` in the result holds
   *  the document, `pages` is empty, and the SVG options -- fonts, bbox, dvisvgmArgs, svg, pages --
   *  do not apply), or 'dvi' (TeX's DVI in `dvi`, for dvips(): PGF draws with its dvips driver,
   *  and the pre-warmed format is not used; not with XeTeX, whose XDV dvips cannot read). */
  output?: 'svg' | 'pdf' | 'dvi';
  /** PGF system driver. 'dvisvgm' (default) prepends \def\pgfsysdriver{pgfsys-dvisvgm.def} so TikZ
   *  draws with SVG specials -- with output 'pdf' or 'dvi', the driver that matches it instead
   *  (pgfsys-pdftex.def, pgfsys-luatex.def, pgfsys-xetex.def or pgfsys-dvips.def); 'auto' leaves PGF's own choice (in DVI mode dvips,
   *  whose PostScript specials need Ghostscript and are ignored here). */
  pgfDriver?: 'dvisvgm' | 'auto';
  /** The pre-warmed format: 'auto' (default) runs documents that load tikz, pgfplots or tikz-cd with
   *  tikz.fmt (LaTeX with PGF, its common libraries and pgfplots already loaded);
   *  'tikz' forces it, 'none' always uses plain latex.fmt. Requires the tikz-snapshot bundle.
   *  Never used with output 'pdf': the snapshot has PGF's dvisvgm driver built in. */
  snapshot?: 'auto' | 'tikz' | 'none';
  /** The date and time TeX sees: \today, \time, babel's dates, the PDF's CreationDate and ModDate.
   *  'fixed' (default): 1 January 2025, 00:00 UTC, so the same source always gives the same bytes
   *  (what figures and tests want). 'now': the clock, in the local time zone, as a desktop TeX
   *  run (what a person exporting a document wants). A Date, or milliseconds since 1970 as
   *  Date.now() gives: that instant, \today included, in UTC. */
  date?: 'fixed' | 'now' | Date | number;
  /** Files to place next to the document (images, .sty, .tex inputs, the previous pass's .aux).
   *  They stay on the instance for later runs, as addFiles' do, until removeFiles takes them off. */
  files?: Record<string, string | Uint8Array>;
  jobName?: string;                          // default 'doc'
  /** Which DVI pages to convert: 'all' or a 1-based page number. Default 'all'. */
  pages?: 'all' | number;
  /** How text is emitted: 'paths' (glyph outlines, self-contained; default) or 'woff2' (embedded web fonts). */
  fonts?: 'paths' | 'woff2';
  /** Bounding box for each page: dvisvgm's --bbox value ('min' default, 'preview', 'papersize', 'dvi', or explicit). */
  bbox?: string;
  /** Extra dvisvgm command-line arguments, appended verbatim. */
  dvisvgmArgs?: string[];
  svg?: SvgPostOptions;
  signal?: AbortSignal;
}

export interface LatexResult {
  status: Status;
  /** One SVG per DVI page (empty with output 'pdf' or 'dvi'). */
  pages: string[];
  /** The PDF, with output 'pdf' (absent when TeX wrote none). */
  pdf?: Uint8Array;
  /** The DVI, with output 'dvi' (absent when TeX wrote none). */
  dvi?: Uint8Array;
  log: string;             // TeX terminal transcript
  texLog: string;          // the .log file
  /** The .log file's bytes, as TeX wrote them (absent when TeX wrote none). TeX breaks a log line after
   *  79 bytes, and pdfTeX inside a letter, which texLog, a decoded string, has lost: join the lines as
   *  bytes, then decode. */
  texLogBytes?: Uint8Array;
  dvisvgmLog: string;
  /** xdvipdfmx's output, when it wrote the PDF (engine 'xelatex' or 'xetex' with output 'pdf'). */
  driverLog?: string;
  diagnostics: Diagnostic[];
  stats: { totalMs: number; texMs: number; dvisvgmMs: number; texSetupMs: number; texMainMs: number; instantiateMs: number; driverMs?: number };
  /** The format that ran the document ('latex', 'tikz', 'etex', 'plain', 'dvilualatex', 'dviluatex', 'xelatex', 'xetex'). */
  format: string;
  /** The files TeX wrote beside the document (.aux, .toc, .out, .idx, ...), apart from the
   *  output and the .log. A file passed in `files` is among them when TeX wrote it again, so one
   *  pass's artifacts are the next pass's `files`, however many passes there are. */
  artifacts: Record<string, Uint8Array>;
}

// ---- BibTeX and makeindex (bibtex.wasm, makeindex.wasm) -------------------

export interface BibtexOptions {
  /** The .aux file's name without .aux, as `bibtex doc` takes it. Default 'doc', latex()'s default jobName. */
  jobName?: string;
  /** Files to place beside it: the .aux (latex()'s artifacts), the .bib databases, a .bst of the
   *  document's own. They stay on the instance, as latex()'s `files` do, until removeFiles. The
   *  styles TeX Live ships (plainnat, apalike, plain, unsrt, ...) come from the `latex-doc` bundle. */
  files?: Record<string, string | Uint8Array>;
  /** More command-line options, before the name: ['-min-crossrefs=3']. */
  args?: string[];
}

export interface MakeindexOptions {
  /** The index file to sort, as `makeindex doc.idx` takes it. Default 'doc.idx'; imakeidx's
   *  \makeindex[name=authors] writes authors.idx. */
  input?: string;
  /** An index style (makeindex -s): a file passed in `files`, or one from the `latex-doc` bundle. */
  style?: string;
  /** Files to place beside it (the .idx: latex()'s artifacts); they stay on the instance, as latex()'s do. */
  files?: Record<string, string | Uint8Array>;
  /** More command-line options, before the input: ['-l'], ['-g'], ['-o', 'other.ind']. */
  args?: string[];
}

export interface ToolResult {
  /** 'ok'; 'warning' when the .blg or .ilg has warnings (or makeindex rejected entries), though
   *  the program exited 0; 'error' when it stopped or reported errors (BibTeX exit 1 or 2,
   *  makeindex exit 1); 'fatal' after one of BibTeX's fatal errors (exit 3). */
  status: Status;
  exitCode: number;
  /** What the program printed. */
  log: string;
  /** The files it wrote: BibTeX doc.bbl and doc.blg, makeindex doc.ind and doc.ilg (or what -o and -t name).
   *  Pass them to the next latex() run with the previous run's artifacts. */
  artifacts: Record<string, Uint8Array>;
  /** The .blg's or .ilg's warnings and errors, with the file and line they name. */
  diagnostics: Diagnostic[];
  stats: { totalMs: number };
}

// ---- dvips and ps2pdf (dvips.wasm; Ghostscript with pdfwrite) --------------

export interface DvipsOptions {
  /** The DVI file: a whole document's, or DviPages' pageDvi(n) for page n alone (then `page: n` too). */
  dvi: Uint8Array;
  /** Write this page only: its place in the file, 1-based, as `dvips -p =N -l =N`. For pageDvi(n), n. */
  page?: number;
  /** The DVI's name without .dvi: the PostScript's %%Title. Default 'doc'. */
  jobName?: string;
  /** Files to place beside it: EPS figures, a header= file the document names. They stay on the
   *  instance, as latex()'s `files` do, until removeFiles. */
  files?: Record<string, string | Uint8Array>;
  /** More command-line options, before the file: ['-t', 'a4']. */
  args?: string[];
  /** The %%CreationDate: 'fixed' (default, 2025-01-01T00:00:00Z), 'now', or an instant, as latex()'s. */
  date?: 'fixed' | 'now' | Date | number;
}

export interface DvipsResult {
  /** 'ok'; 'warning' when dvips reported a problem it carried on from (a figure it could not
   *  find, a font it replaced) and wrote the PostScript, though it exits 1 then; 'error' when it
   *  stopped (`dvips: ! ...`), wrote no PostScript, or found no file for a font, whose
   *  characters are then blank (the PostScript is still returned). */
  status: Status;
  exitCode: number;
  /** The PostScript, or null when dvips stopped or wrote none. With a missing font it is there,
   *  with status 'error': the pages are drawn, the missing font's text left blank. */
  ps: Uint8Array | null;
  /** What dvips printed. */
  log: string;
  diagnostics: Diagnostic[];
  stats: { totalMs: number };
}

export interface Ps2pdfOptions {
  /** The PostScript: dvips()'s `ps`. */
  ps: Uint8Array | string;
  /** ps2pdf's arguments and nothing else: the dates, /ID and XMP are the clock's, and the 14
   *  standard fonts are not embedded. Default false: ps2pdf's arguments plus -dOmitInfoDate
   *  -dOmitID -dOmitXMP, so the same PostScript always gives the same bytes (no dates, no /ID,
   *  no XMP), and every font embedded (src/ts/ps2pdf.ts). */
  plain?: boolean;
}

export interface Ps2pdfResult {
  /** 'ok'; 'warning' when Ghostscript printed warnings; 'error' when it failed, wrote no PDF, or
   *  its module could not be loaded or has no pdfwrite device (the diagnostics say which). */
  status: Status;
  exitCode: number;
  pdf: Uint8Array | null;
  /** What Ghostscript printed. */
  log: string;
  diagnostics: Diagnostic[];
  stats: { totalMs: number };
}

// ---- Metafont and GFtoPK (mf.wasm, gftopk.wasm) ------------------------------

/** Which base a Metafont run loads: see MetafontOptions.base. */
export type MetafontBase = 'auto' | 'prebuilt' | 'dump' | 'none' | Uint8Array;

export interface MetafontOptions {
  /** mf's command line after the program name, a word per element, as mktexpk's shell splits it:
   *  ['\\mode:=ljfour;', 'mag:=1+0/600;', 'nonstopmode;', 'input', 'cmr10']. With base 'none',
   *  an INIMF run (['-ini', ...]). Not -output-directory, and -jobname only as a plain name:
   *  what mf writes stays in its working directory. */
  args: string[];
  /** Files to place in the working directory, where Metafont looks first: a font's sources
   *  (cmr10.mf, cmbase.mf, roman.mf, ...). They stay on the instance, as latex()'s `files` do,
   *  until removeFiles. Metafont then looks in the texmf tree's metafont/ and fonts/source/. */
  files?: Record<string, string | Uint8Array>;
  /** The base (plain Metafont with modes.mf, `mf.base`): 'auto' (default) the prebuilt one in
   *  metafont/ beside index.js if the host has it, else 'dump'; 'prebuilt' that one only; 'dump'
   *  dumped by this instance on its first use, from the kit's mf.ini, plain.mf, modes.mf and
   *  cp227.tcx, as fmtutil does, and kept; a base's bytes; or 'none'. Both kinds give the same
   *  bytes (scripts/golden-mf.mjs). */
  base?: MetafontBase;
  /** The time Metafont sees, in the GF file's comment ("METAFONT output 2025.01.01:0000", which
   *  gftopk copies into the PK file) and the transcript: 'fixed' (default, 2025-01-01T00:00:00Z),
   *  'now', or an instant. */
  date?: 'fixed' | 'now' | Date | number;
}

export interface MetafontResult {
  /** 'ok'; 'warning' for errors mktexpk accepts (strange paths, bad pos, angle(0,0)) after which
   *  Metafont still wrote its files; 'error' for any other error, or no base. */
  status: Status;
  exitCode: number;
  /** What mf wrote in its working directory, by name: the GF (cmr10.600gf), the TFM, the
   *  transcript (.log); mf.base after an INIMF run. */
  outputs: Record<string, Uint8Array>;
  /** What Metafont printed on the terminal. */
  log: string;
  diagnostics: Diagnostic[];
  stats: { totalMs: number; mfMs: number; baseMs?: number };
}

export interface GftopkOptions {
  /** The GF file: a metafont() output. */
  gf: Uint8Array;
  /** Its name, which says the resolution: 'cmr10.600gf' (the default name is 'font.gf'). */
  gfName?: string;
  /** The PK file's name; default the GF's with 'pk' for 'gf' (cmr10.600pk). */
  pkName?: string;
  /** More options, before the files: ['-v']. */
  args?: string[];
}

export interface GftopkResult {
  status: Status;
  exitCode: number;
  pk: Uint8Array | null;
  pkName: string;
  log: string;
  diagnostics: Diagnostic[];
  stats: { totalMs: number };
}

export interface MakePkOptions {
  /** The font's name: 'cmr10'. Its sources in `files`, or in the texmf tree. */
  font: string;
  /** The Metafont mode: 'ljfour'. Omitted or 'default': guessed from bdpi as mktexpk does (600:
   *  ljfour, 300: cx, ...). A mode whose resolution is not bdpi is dropped for the guess, as there. */
  mode?: string;
  /** The resolution to make the font at, as mktexpk's --dpi: already a true magstep where one is
   *  meant (657 for magstep 0.5 at 600; kpseMagstepFix gives it). */
  dpi: number;
  /** The mode's resolution, as mktexpk's --bdpi: 600. */
  bdpi: number;
  /** mktexpk's --mag; default the one kpathsea passes it (1+57/600 for 657 at 600: maketexMag). */
  mag?: string;
  files?: Record<string, string | Uint8Array>;
  base?: MetafontBase;
  date?: 'fixed' | 'now' | Date | number;
}

export interface MakePkResult {
  /** As mktexpk ends: 'ok', 'warning' (errors it accepts), 'error' (it would fail). */
  status: Status;
  font: string;
  mode: string;
  dpi: number;
  mag: string;
  /** Metafont's command line, as mktexpk runs it after `mf-nowin -progname=mf`. */
  command: string[];
  gfName: string;
  gf: Uint8Array | null;
  /** mktexpk's file name for it: cmr10.600pk. */
  pkName: string;
  pk: Uint8Array | null;
  tfm: Uint8Array | null;
  /** Metafont's transcript (cmr10.log). */
  log: string;
  /** What gftopk printed. */
  gftopkLog: string;
  diagnostics: Diagnostic[];
  stats: { totalMs: number; mfMs: number; gftopkMs: number; baseMs?: number };
}

/** The bundle manifest format (docs/06 §3). Paths are relative to the texmf root. */
export interface BundleManifest {
  name: string;
  version: string;
  texlive?: string;
  /** relative path -> size in bytes (and optional sha256) */
  files: Record<string, { size: number; sha?: string }>;
  /** files fetched together with the manifest */
  eager?: string[];
  /** directories that exist even if empty */
  dirs?: string[];
}
