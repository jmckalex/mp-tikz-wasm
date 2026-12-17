/**
 * core.ts — the orchestrator (docs/01 §3). Runs in a Worker (browser) or on
 * the main thread (Node). Owns one mplib.wasm instance for its lifetime and
 * creates one tex.wasm instance per TeX invocation.
 */
import { MpJob, MpFtype, MP_FTYPE_NAMES, MPX_FTYPE_TFM, MPX_FTYPE_VF, mpxAddPath, mplibVersion, mplibBuildId, type MplibModule, type MplibFactory } from './mplib.js';
import { runTex, type TexFactory, type TexModule } from './texengine.js';
import { runDvisvgm, type DvisvgmFactory } from './dvisvgm.js';
import { dviSpecials, describeLostPostScript } from './postscript.js';
import type { Ghostscript, GhostscriptLoader } from './ghostscript.js';
import { BundleSet, TEXMF_ROOT } from './vfs/bundle.js';
import { listFiles, mkdirp, writeFileDeep, isUnloadedLazy, ensureLoaded, trackWrites, type EmscriptenFS } from './vfs/lazyfs.js';
import { scanTexBlocks, scanInputs, type TexBlock } from './tex/scanner.js';
import { TexBridge, MemorySnippetCache, resolveEngine, canonicalBody, texErrorMessage, texErrorHelp, texLogLine, pastEmptyAt79, logLines, logText, type Snippet, type ResolvedEngine, type SnippetCache } from './tex/bridge.js';
import { parseMetaPostLog } from './diagnostics.js';
import { parseBibtexLog, parseMakeindexLog, parseDvipsLog } from './texutils.js';
import { ps2pdfArgs } from './ps2pdf.js';
import { postProcessSvg } from './render/svg.js';
import { Logger, silentLogger, ms, plural } from './logger.js';
import type { MetaPostOptions, RunOptions, RunResult, FigureResult, Diagnostic, RunStats, Figure, OutputFormat, ProgressEvent, LatexRunOptions, LatexResult, BibtexOptions, MakeindexOptions, ToolResult, Status, DvipsOptions, DvipsResult, Ps2pdfOptions, Ps2pdfResult, MetafontOptions, MetafontResult, MetafontBase, GftopkOptions, GftopkResult, MakePkOptions, MakePkResult } from './types.js';
import { MF_BASE, MF_BASE_DIR, MF_BASE_SOURCES, MF_TCX, mfEnv, maketexMag, guessMode, mfCommand, mfModeCheck, MKTEXPK_ACCEPTED, parseMetafontLog, dumpMetafontBase } from './metafont.js';

/** TEXMFVAR in the bundled texmf.cnf — where luaotfload keeps its font cache. */
const TEXMF_VAR = '/texmf-var';
/**
 * luaotfload's font-name database, prebuilt against the bundled tree by
 * scripts/make-fontdb.mjs and shipped in the `opentype` bundle under
 * FONT_DB_SEED. Without it every fresh engine builds the database on its
 * first font request by opening every face it can see (72 of them).
 */
const FONT_DB = 'luaotfload-names.lua.gz';
const FONT_DB_SEED = `${TEXMF_ROOT}/luaotfload/${FONT_DB}`;
const FONT_DB_PATH = `${TEXMF_VAR}/luatex-cache/generic/names/${FONT_DB}`;

/** The local references (href="#id") in an SVG that name no element in it. */
export function danglingRefs(svg: string): string[] {
  const ids = new Set<string>();
  for (const m of svg.matchAll(/\bid=(["'])([^"']+)\1/g)) ids.add(m[2]);
  const missing = new Set<string>();
  for (const m of svg.matchAll(/href=(["'])#([^"']+)\1/g)) if (!ids.has(m[2])) missing.add(m[2]);
  return [...missing];
}

/** Where MetaPost looks for each file type (docs/06 §2). */
export const SEARCH_PATHS: Record<number, string[]> = {
  [MpFtype.program]: ['/work', `${TEXMF_ROOT}/metapost/base`, `${TEXMF_ROOT}/metapost`],
  [MpFtype.memfile]: [`${TEXMF_ROOT}/metapost/base`],
  [MpFtype.metrics]: [`${TEXMF_ROOT}/fonts/tfm`],
  [MpFtype.font]: [`${TEXMF_ROOT}/fonts/type1`],
  [MpFtype.fontmap]: [`${TEXMF_ROOT}/fonts/map`],
  [MpFtype.encoding]: [`${TEXMF_ROOT}/fonts/enc`],
  [MpFtype.text]: ['/work', TEXMF_ROOT],
};
/** bundle path prefixes to consult on a miss, per file type */
const BUNDLE_PREFIX: Record<number, string[]> = {
  [MpFtype.program]: ['metapost/'],
  [MpFtype.memfile]: ['metapost/'],
  [MpFtype.metrics]: ['fonts/tfm/'],
  [MpFtype.font]: ['fonts/type1/'],
  [MpFtype.fontmap]: ['fonts/map/'],
  [MpFtype.encoding]: ['fonts/enc/'],
  [MpFtype.text]: [''],
  [MPX_FTYPE_TFM]: ['fonts/tfm/'],
  [MPX_FTYPE_VF]: ['fonts/vf/'],
};
const DEFAULT_EXT: Record<number, string> = {
  [MpFtype.program]: '.mp', [MpFtype.memfile]: '.mp', [MpFtype.metrics]: '.tfm', [MpFtype.font]: '.pfb',
  [MpFtype.fontmap]: '.map', [MpFtype.encoding]: '.enc', [MPX_FTYPE_TFM]: '.tfm', [MPX_FTYPE_VF]: '.vf',
};

export type ToolName = 'bibtex' | 'makeindex' | 'xetex' | 'xdvipdfmx' | 'dvips' | 'mf' | 'gftopk';

export interface CoreEnv {
  mplibFactory: MplibFactory;
  texFactory?: TexFactory;
  /** luatex.wasm, same module interface as tex.wasm; needed for engine 'lualatex' / 'luatex' */
  luatexFactory?: TexFactory;
  dvisvgmFactory?: DvisvgmFactory;
  /** the Ghostscript module for dvisvgm's PostScript (ghostscript.ts), when enabled; null if it cannot be loaded */
  ghostscript?: () => Promise<Ghostscript | null>;
  /** the Ghostscript module with pdfwrite for ps2pdf() (the lean-pdf build, dist/ghostscript-pdf/),
   *  loaded on ps2pdf()'s first call; null, with its `error`, if it cannot be loaded */
  ghostscriptPdf?: GhostscriptLoader;
  /** bibtex.wasm, makeindex.wasm, dvips.wasm, and xetex.wasm with its PDF driver xdvipdfmx.wasm (engine
   *  'xelatex' / 'xetex'), loaded on first use; undefined if this build has none */
  tools?: (name: ToolName) => Promise<TexFactory | undefined>;
  /** A file of the Metafont kit (dist/metafont/: mf.base, mf.ini, plain.mf, modes.mf, cp227.tcx),
   *  fetched by the host; null when it has none */
  metafontKit?: (name: string) => Promise<Uint8Array | null>;
  /** bundles merged into /texmf (browser, or Node without texmfDir) */
  bundles?: BundleSet;
  /** Node: real directory mounted at /texmf with NODEFS */
  texmfDir?: string;
  options: MetaPostOptions;
  onProgress?: (e: ProgressEvent) => void;
  onLog?: (line: string) => void;
  /** where every part of a run reports (docs/08 §4); silent if absent */
  logger?: Logger;
}

export class MetaPostCore {
  M!: MplibModule;
  private cache: SnippetCache = new MemorySnippetCache();
  private bridge?: TexBridge;
  readonly version: { metapost: string; tex: string; build: string } = { metapost: '', tex: 'pdfTeX 1.40.27 (DVI)', build: '' };
  private userFiles = new Set<string>();
  /**
   * luaotfload's font cache (TEXMF_VAR), carried from one LuaTeX run to the
   * next. Parsing an OpenType face costs about a second, and every TeX run
   * gets a fresh filesystem, so without this each render pays that again.
   */
  private texmfVar = new Map<string, Uint8Array>();
  private get logger(): Logger { return this.env.logger ?? silentLogger; }

  constructor(private env: CoreEnv) {}

  async init(): Promise<void> {
    const o = this.env.options;
    this.progress({ phase: 'loading', detail: 'mplib.wasm' });
    // mplib's own stdout/stderr (dvitomp, the runtime) and, through the termLine hook, MetaPost's terminal
    // as it is written: the raw 'log' event, the last lines for an abort message, and the debug log
    const note = (s: string) => { this.recentOutput.push(s); if (this.recentOutput.length > 20) this.recentOutput.shift(); this.env.onLog?.(s); this.logger.debug('metapost', s); };
    this.M = await this.env.mplibFactory({
      print: note,
      printErr: note,
      ...(o.wasmUrls?.mplib ? { locateFile: (p: string) => (p.endsWith('.wasm') ? o.wasmUrls!.mplib! : p) } : {}),
    });
    const FS = this.M.FS;
    mkdirp(FS, '/work');
    this.installTexmf(FS, this.M.NODEFS);
    FS.chdir('/work');
    mpxAddPath(this.M, `${TEXMF_ROOT}/fonts/tfm`);
    mpxAddPath(this.M, `${TEXMF_ROOT}/fonts/vf`);
    this.M.mpwasmHooks = {
      findFile: (name, ftype, mode) => this.findFile(name, ftype, mode),
      makeText: (text, mode) => this.makeText(text, mode),
      runScript: (script) => this.runScript(script),
      termLine: note,
    };
    this.version.metapost = mplibVersion(this.M);
    this.version.build = mplibBuildId(this.M);
    if (this.env.texFactory && (o.tex ?? 'auto') !== 'none') {
      this.bridge = new TexBridge({
        texFactory: this.env.texFactory,
        mplib: this.M,
        setupTexFS: (T) => { mkdirp(T.FS, '/work'); this.installTexmf(T.FS, T.NODEFS); this.copyUserFiles(T); },
        cache: this.cache,
        texPreamble: o.texPreamble,
        onLine: (l) => { this.env.onLog?.(l); this.logger.debug('tex', l); },
        engineId: this.version.build,
        formatIds: { plain: this.formatId('plain'), etex: this.formatId('etex'), latex: this.formatId('latex') },
      });
    }
    const b = this.env.bundles;
    this.logger.info('host', `ready: MetaPost ${this.version.metapost}, ${this.bridge ? this.version.tex : 'no TeX'}${this.env.luatexFactory ? ', LuaTeX' : ''}${this.env.dvisvgmFactory ? ', dvisvgm' : ''}; ${b ? `${plural(b.manifests.length, 'bundle')}, ${plural(b.files.size, 'file')}` : this.env.texmfDir ? `texmf ${this.env.texmfDir}` : 'no texmf tree'}`);
  }

  private progress(e: ProgressEvent): void {
    this.env.onProgress?.(e);
    this.logger.debug('host', `${e.phase}${e.detail ? ` ${e.detail}` : ''}${e.current !== undefined ? ` ${e.current}` : ''}${e.total !== undefined ? ` (${e.total})` : ''}`);
  }

  /** The errors and warnings of a finished run, one record each; a MetaPost help paragraph is indented under its error. */
  private report(diagnostics: Diagnostic[]): void {
    for (const d of diagnostics) {
      const where = d.file ? `${d.file}${d.line ? `:${d.line}` : ''}: ` : d.line ? `line ${d.line}: ` : '';
      const help = d.help?.length ? '\n' + d.help.map((h) => `  ${h}`).join('\n') : '';
      this.logger.log(d.severity === 'error' ? 'error' : 'warn', d.source, `${where}${d.message}${help}`);
    }
  }

  private formatId(name: string): string {
    const f = this.env.bundles?.files.get(`web2c/${name}.fmt`);
    return f ? `${name}:${f.sha ?? f.size}` : `${name}:${this.env.texmfDir ?? 'local'}`;
  }

  private installTexmf(FS: EmscriptenFS, NODEFS: unknown): void {
    if (this.env.texmfDir) {
      mkdirp(FS, TEXMF_ROOT);
      FS.mount(NODEFS, { root: this.env.texmfDir }, TEXMF_ROOT);
    } else if (this.env.bundles) {
      this.env.bundles.install(FS, TEXMF_ROOT);
    } else {
      mkdirp(FS, TEXMF_ROOT);
    }
  }

  /** Restore the font caches this instance has accumulated (LuaTeX's luaotfload, XeTeX's fontconfig). */
  private installTexmfVar(FS: EmscriptenFS): void {
    mkdirp(FS, TEXMF_VAR);
    if (!this.texmfVar.has(FONT_DB_PATH)) this.seedFontDb(FS);
    for (const [p, bytes] of this.texmfVar) writeFileDeep(FS, p, bytes);
  }

  /**
   * Start the font cache from the prebuilt name database, if the tree has one
   * (the `opentype` bundle, or a mounted texmfDir built by make-fontdb). Its
   * paths are the /texmf ones every instance sees; luaotfload checks only the
   * index version, and rescans by itself when a lookup misses.
   */
  private seedFontDb(FS: EmscriptenFS): void {
    if (!FS.analyzePath(FONT_DB_SEED).exists) return;
    try {
      ensureLoaded(FS, FONT_DB_SEED);
      this.texmfVar.set(FONT_DB_PATH, FS.readFile(FONT_DB_SEED, { encoding: 'binary' }) as Uint8Array);
      this.logger.trace('host', `font cache: seeded from ${FONT_DB_SEED}`);
    } catch (e) {
      this.logger.warn('host', `font cache: cannot read ${FONT_DB_SEED}: ${(e as Error)?.message ?? e}`);
    }
  }

  /** Keep whatever luaotfload or fontconfig wrote, so the next run starts warm. */
  private collectTexmfVar(FS: EmscriptenFS): void {
    const kept = new Map<string, Uint8Array>();
    try {
      for (const p of listFiles(FS, TEXMF_VAR)) kept.set(p, FS.readFile(p, { encoding: 'binary' }) as Uint8Array);
    } catch { return; }          // nothing was written; keep what we had
    let bytes = 0; for (const v of kept.values()) bytes += v.length;
    this.logger.trace('host', `font cache: ${plural(kept.size, 'file')}, ${(bytes / 1024).toFixed(0)} KB`);
    this.texmfVar = kept;
  }

  private copyUserFiles(T: TexModule): void {
    // TeX may \input files the user supplied next to the job
    for (const p of this.userFiles) {
      try { writeFileDeep(T.FS, p, this.M.FS.readFile(p, { encoding: 'binary' }) as Uint8Array); } catch { /* ignore */ }
    }
  }

  // ---- host hooks ---------------------------------------------------------

  /** Last-chance file resolution when the C search failed: consult bundles, then the user hook. */
  private findFile(name: string, ftype: number, mode: string): string | null {
    if (mode[0] !== 'r') return null;
    const r = this.findFileImpl(name, ftype);
    this.logger.trace('host', `find_file ${name} (${ftypeName(ftype)}): ${r ?? 'not found'}`);
    return r;
  }
  private findFileImpl(name: string, ftype: number): string | null {
    const base = name.slice(name.lastIndexOf('/') + 1);
    const ext = DEFAULT_EXT[ftype];
    const candidates = ext && !base.endsWith(ext) ? [base, base + ext] : [base];
    const b = this.env.bundles;
    if (b) {
      for (const c of candidates) {
        const f = b.lookup(c, BUNDLE_PREFIX[ftype] ?? ['']);
        if (f) {
          const full = `${TEXMF_ROOT}/${f.path}`;
          if (isUnloadedLazy(this.M.FS, full)) { try { ensureLoaded(this.M.FS, full); } catch { return null; } }
          return full;
        }
      }
    }
    const hook = this.env.options.onFindFile;
    if (hook) {
      const r = hook(name, (['terminal', 'error', 'program', 'log', 'postscript', 'bitmap', 'memfile', 'metrics', 'fontmap', 'font', 'encoding', 'text'] as const)[Math.min(ftype, 11)], 'r');
      if (r) return r;
    }
    return null;
  }

  // per-run state
  private chain: string[] = [];
  private misses: Snippet[] = [];
  private stats!: RunStats;
  private engine: ResolvedEngine | 'none' = 'plain';
  private texDiagnostics: Diagnostic[] = [];

  private makeText(text: string, mode: number): string {
    const user = this.env.options.makeText;
    if (user) { const r = user(text, mode === 1); if (r !== undefined) return r; }
    if (mode === 1) { this.chain.push(text); return ''; }
    if (this.engine === 'none' || !this.bridge) {
      this.misses.push({ key: '', chain: [...this.chain], body: text });
      return 'nullpicture';
    }
    const key = this.bridge.key(this.engine, this.chain, text);
    const hit = this.cache.get(key);
    this.logger.trace('host', `btex ${hit !== undefined ? 'cached' : 'miss'}: ${JSON.stringify(text.length > 60 ? text.slice(0, 57) + '...' : text)}`);
    // mplib injects the returned string as a ONE-line pseudo-file, so an .mpx
    // chunk (several lines, no comments) is joined with spaces (docs/04 §5.1).
    if (hit !== undefined) { this.stats.snippetCacheHits++; return hit.replace(/\r?\n/g, ' '); }
    this.stats.snippetCacheMisses++;
    this.misses.push({ key, chain: [...this.chain], body: text });
    return 'nullpicture';
  }

  private runScript(script: string): string {
    const f = this.env.options.runScript;
    if (!f) return '';   // runscript is opt-in (docs/10 §3)
    try { return String(f(script) ?? ''); } catch (e) { return `errmessage("runscript: ${String(e).replace(/"/g, "'")}")`; }
  }

  // ---- public operations --------------------------------------------------

  addFiles(files: Record<string, string | Uint8Array>): void {
    for (const [name, data] of Object.entries(files)) {
      const p = name.startsWith('/') ? name : `/work/${name}`;
      writeFileDeep(this.M.FS, p, data);
      this.userFiles.add(p);
    }
  }

  /**
   * Take files off this instance that addFiles (or a run's `files`) put there, named as they were
   * given; with no names, all of them. They otherwise stay for the instance's lifetime, so a host
   * typesetting one document after another would hand the first one's .aux to the next.
   */
  removeFiles(names?: string[]): void {
    const paths = names ? names.map((n) => (n.startsWith('/') ? n : `/work/${n}`)) : [...this.userFiles];
    for (const p of paths) {
      if (!this.userFiles.delete(p)) continue;
      try { this.M.FS.unlink(p); } catch { /* ignore */ }
    }
  }

  clearCache(): void { this.cache.clear(); }

  async run(source: string, ro: RunOptions = {}): Promise<RunResult> {
    const o = this.env.options;
    const t0 = now();
    this.stats = { totalMs: 0, metapostMs: 0, texMs: 0, texRuns: 0, metapostRuns: 0, snippetCacheHits: 0, snippetCacheMisses: 0 };
    this.texDiagnostics = [];
    this.recentOutput = [];
    const FS = this.M.FS;
    const jobName = ro.jobName ?? 'job';
    if (ro.files) this.addFiles(ro.files);
    const before = new Set(listFiles(FS, '/work'));
    writeFileDeep(FS, `/work/${jobName}.mp`, source);
    // Emscripten's MEMFS mtime granularity is fine for the classic path's staleness check
    const formats = new Set<OutputFormat>(Array.isArray(ro.format) ? ro.format : [ro.format ?? 'svg']);

    // 1. scan (docs/05 §3)
    this.progress({ phase: 'scanning' });
    const blocks = this.scanAll(source, `${jobName}.mp`);
    this.engine = resolveEngine(ro.tex ?? o.tex ?? 'auto', blocks, source);
    const useBridge = !!this.bridge && this.engine !== 'none' && (o.extensions ?? true);
    const nBtex = blocks.filter((b) => b.kind === 'btex').length;
    this.logger.info('host', `run ${jobName}.mp: ${source.length} bytes, ${[...formats].join('+')}${nBtex ? `, ${plural(nBtex, 'btex block')} via ${this.engine}` : ''}`);

    // 2. typeset the misses found by the scan
    if (useBridge && blocks.some((b) => b.kind === 'btex')) {
      const { misses } = this.bridge!.misses(this.engine as ResolvedEngine, blocks);
      if (misses.length) await this.typeset(misses);
    }

    // 3.–5. run MetaPost, re-typesetting on cache misses until a fixpoint
    let job: MpJob | null = null;
    const maxRuns = 1 + (o.maxTexRuns ?? 5);
    for (let iter = 0; iter < maxRuns; iter++) {
      job?.free();
      this.chain = [];
      this.misses = [];
      this.progress({ phase: 'running', current: iter + 1 });
      job = this.runMetaPost(source, jobName, ro);
      this.logger.debug('host', `MetaPost pass ${iter + 1}: history ${job.history}${this.misses.length ? `, ${plural(this.misses.length, 'label')} to typeset` : ''}`);
      if (this.misses.length === 0 || !useBridge) break;
      if (iter === maxRuns - 1) {
        this.texDiagnostics.push({ severity: 'error', source: 'tex', message: `btex blocks still unresolved after ${maxRuns - 1} TeX runs: ${this.misses.map((m) => JSON.stringify(m.body.slice(0, 40))).join(', ')}` });
        break;
      }
      await this.typeset(this.misses);
    }
    const j = job!;

    // 6. render
    this.progress({ phase: 'rendering' });
    const figures: FigureResult[] = [];
    const n = j.figureCount;
    // prologues: an explicit option wins; otherwise the document's own value
    // at the time each figure was shipped out (like mpost; patch 0009), except
    // that SVG defaults to 3 when that value is 0, because prologues<3 SVG has
    // no usable text (docs/07 §3).
    for (let i = 0; i < n; i++) {
      const dims = j.dims(i);
      const fig: FigureResult = { charcode: j.charcode(i), bbox: dims.bbox, width: dims.width, height: dims.height, depth: dims.depth, italicCorrection: dims.italicCorrection };
      if (formats.has('svg')) {
        const svg = j.svg(i, ro.prologues ?? (dims.prologues > 0 ? dims.prologues : 3));
        if (svg != null) fig.svg = postProcessSvg(svg, ro.svg ?? {}, i);
      }
      if (formats.has('eps')) { const ps = j.ps(i, ro.prologues ?? -1, ro.procset ?? -1); if (ps != null) fig.eps = ps; }
      if (formats.has('json')) { const js = j.json(i); if (js != null) fig.json = JSON.parse(js) as Figure; }
      figures.push(fig);
    }

    // 7. finish
    const termOut = j.termOut;
    const logOut = j.logOut;
    const history = Math.max(0, Math.min(4, j.history)) as 0 | 1 | 2 | 3 | 4;
    const diagnostics: Diagnostic[] = [...parseMetaPostLog(termOut), ...this.texDiagnostics];
    if (this.misses.length && !useBridge) {
      diagnostics.push({ severity: 'error', source: 'host', message: this.bridge ? 'btex used but TeX is disabled (tex: "none")' : 'btex used but tex.wasm is not available in this build', snippet: this.misses[0].body });
    }
    const artifacts: Record<string, Uint8Array> = {};
    for (const p of listFiles(FS, '/work')) {
      if (before.has(p) || p === `/work/${jobName}.mp`) continue;
      if (/\.(mpx|dvi|tex)$/.test(p) && /\/mpx[0-9a-z]+\./.test(p)) { try { FS.unlink(p); } catch { /* ignore */ } continue; }
      try { artifacts[p.slice('/work/'.length)] = FS.readFile(p, { encoding: 'binary' }) as Uint8Array; } catch { /* ignore */ }
    }
    if (logOut) artifacts[`${jobName}.log`] = new TextEncoder().encode(logOut);
    if (this.logger.enabled('trace')) for (const f of j.openedFiles) this.logger.trace('metapost', `opened ${f.name} (${ftypeName(f.type)}) = ${f.path}`);
    j.free();
    this.stats.totalMs = now() - t0;
    const status = history === 0 ? 'ok' : history === 1 ? 'warning' : history === 2 ? 'error' : 'fatal';
    this.report(diagnostics);
    if (history >= 3 && !diagnostics.some((d) => d.severity === 'error')) this.logger.error('metapost', `fatal error (history ${history}): ${termOut.trimEnd().split('\n').pop() ?? ''}`);
    this.logger.info('host', `run ${jobName}.mp: ${status}, ${plural(figures.length, 'figure')} in ${ms(this.stats.totalMs)} (MetaPost ${ms(this.stats.metapostMs)}${this.stats.metapostRuns > 1 ? ` in ${this.stats.metapostRuns} passes` : ''}${this.stats.texRuns ? `, TeX ${ms(this.stats.texMs)} in ${plural(this.stats.texRuns, 'run')}` : ''}${this.stats.snippetCacheHits ? `, ${plural(this.stats.snippetCacheHits, 'cached label')}` : ''})`);
    return { status, history, figures, log: termOut, texLog: this.lastTexLog || undefined, diagnostics, stats: this.stats, artifacts };
  }

  private lastTexLog = '';
  private recentOutput: string[] = [];

  /**
   * Typeset a complete LaTeX (or plain TeX) document with tex.wasm and convert
   * every page to SVG with dvisvgm.wasm — the TikZ/PGF pipeline. Text becomes
   * glyph outlines unless fonts: 'woff2' is requested.
   */
  async latex(source: string, lo: LatexRunOptions = {}): Promise<LatexResult> {
    const t0 = now();
    if (!this.env.texFactory) throw new Error('mp-tikz-wasm: tex.wasm is not available in this build');
    const pdfOut = lo.output === 'pdf';
    // output 'dvi': TeX's DVI as it is, for dvips() (PGF's dvips driver; no dvisvgm, no snapshot)
    const dviOut = lo.output === 'dvi';
    if (!pdfOut && !dviOut && !this.env.dvisvgmFactory) throw new Error('mp-tikz-wasm: dvisvgm.wasm is not available in this build');
    const job = lo.jobName ?? 'doc';
    let engine = lo.engine ?? 'latex';
    if (engine === 'auto') engine = needsLuaTeX(source) ? 'lualatex' : /\\bye\b/.test(source) ? 'plain' : 'latex';
    const lua = engine === 'lualatex' || engine === 'luatex';
    if (lua && !this.env.luatexFactory) throw new Error('mp-tikz-wasm: luatex.wasm is not available in this build');
    // XeTeX writes XDV, as `xelatex -no-pdf` does; the PDF is xdvipdfmx's, the SVG dvisvgm's
    const xe = engine === 'xelatex' || engine === 'xetex';
    const xetexFactory = xe ? await this.env.tools?.('xetex') : undefined;
    if (xe && !xetexFactory) throw new Error('mp-tikz-wasm: xetex.wasm is not available in this build');
    if (xe && dviOut) throw new Error(`mp-tikz-wasm: latex(): engine '${engine}' writes XDV, which dvips cannot read; output 'dvi' is for latex, lualatex, plain and tex`);
    const xdvipdfmxFactory = xe && pdfOut ? await this.env.tools?.('xdvipdfmx') : undefined;
    if (xe && pdfOut && !xdvipdfmxFactory) throw new Error('mp-tikz-wasm: xdvipdfmx.wasm is not available in this build');
    // 'plain' is plain TeX with e-TeX (TeX Live's etex), which PGF requires;
    // 'tex' is Knuth-compatible plain.fmt without it (make-formats.mjs dumps it as plain.fmt,
    // progname tex); the LuaTeX engines use TeX Live's DVI-mode formats dvilualatex / dviluatex.
    let fmt: string = engine === 'plain' ? 'etex' : engine === 'tex' ? 'plain' : engine === 'lualatex' ? 'dvilualatex' : engine === 'luatex' ? 'dviluatex' : engine;
    const progname = engine === 'plain' ? 'etex' : lua ? fmt : engine;
    // the pre-warmed snapshot: latex.fmt with pgf/pgfplots/tikz-cd preloaded
    const snapshot = lo.snapshot ?? this.env.options.snapshot ?? 'auto';
    // (not for PDF output: the snapshot has PGF's dvisvgm driver built in)
    if (engine === 'latex' && snapshot !== 'none' && !pdfOut && !dviOut && this.hasSnapshot()) {
      const usesTikz = /\\usepackage\s*(\[[^\]]*\])?\s*\{[^}]*\b(tikz|pgfplots|tikz-cd)\b|\\documentclass\s*\[[^\]]*\btikz\b/.test(source);
      if (snapshot === 'tikz' || usesTikz) fmt = 'tikz';
    }
    if (lo.files) this.addFiles(lo.files);
    // PGF's default DVI driver (dvips) draws with PostScript specials, which
    // dvisvgm can only interpret through Ghostscript. PGF ships a dvisvgm
    // driver that emits SVG directly, so select it unless told otherwise --
    // or, for PDF output, the driver of the engine writing the PDF.
    let doc = source;
    if ((lo.pgfDriver ?? 'dvisvgm') === 'dvisvgm') {
      const driver = dviOut ? 'pgfsys-dvips.def' : !pdfOut ? 'pgfsys-dvisvgm.def' : lua ? 'pgfsys-luatex.def' : xe ? 'pgfsys-xetex.def' : 'pgfsys-pdftex.def';
      const line = `\\def\\pgfsysdriver{${driver}}`;
      doc = source.startsWith('%&') ? source.replace(/^([^\n]*\n)/, `$1${line}`) : line + source;  // same first line: no line-number shift
    }
    this.logger.info('host', `latex ${job}.tex: ${source.length} bytes, engine ${engine}, format ${fmt}${pdfOut ? ', PDF output' : dviOut ? ', DVI output' : ''}`);
    this.progress({ phase: 'typesetting', detail: engine });
    // 1. TeX → DVI
    let dvi: Uint8Array | null = null;
    let pdf: Uint8Array | null = null;
    const texOut = xe ? 'xdv' : pdfOut ? 'pdf' : 'dvi';
    const outName = `${job}.${texOut}`;
    let texLog = '';
    let texLogBytes: Uint8Array | undefined;
    const artifacts: Record<string, Uint8Array> = {};
    // the files TeX opens for writing: a host's own .aux, passed back in for the next pass,
    // is still TeX's to return when TeX writes it again
    let texWrote = new Set<string>();
    const date = lo.date instanceof Date ? lo.date.getTime() / 1000 : typeof lo.date === 'number' ? lo.date / 1000 : lo.date;
    if (typeof date === 'number' && !Number.isFinite(date)) throw new Error('mp-tikz-wasm: latex(): date is not a valid time');
    const tex = await runTex(lua ? this.env.luatexFactory! : xe ? xetexFactory! : this.env.texFactory, {
      program: lua ? '/bin/luatex' : xe ? '/bin/xetex' : '/bin/pdftex',
      date,
      env: xe ? XETEX_ENV : undefined,
      // LuaTeX has no -parse-first-line option (%& lines are honoured through texmf.cnf instead)
      // -output-format=pdf switches pdfTeX (\pdfoutput) or LuaTeX (\outputmode) to PDF after the
      // format is loaded, so the same formats serve both outputs and the source is left untouched
      // LuaTeX shows a fixed date in the local time zone unless told --utc (pdfTeX, under
      // FORCE_SOURCE_DATE, always uses UTC): without it a 'fixed' document's \time and PDF dates,
      // and \today west of Greenwich, depended on the host's time zone. 'now' keeps local time.
      args: [`-fmt=${fmt}`, `-progname=${progname}`, '-interaction=nonstopmode', ...(lua ? (date === 'now' ? [] : ['--utc']) : ['-parse-first-line']), ...(xe ? ['-no-pdf'] : pdfOut ? ['-output-format=pdf'] : []), `-jobname=${job}`, `${job}.tex`],
      setup: (M) => { mkdirp(M.FS, '/work'); this.installTexmf(M.FS, M.NODEFS); if (lua || xe) this.installTexmfVar(M.FS); if (xe) noHardLinks(M.FS); this.copyUserFiles(M); writeFileDeep(M.FS, `/work/${job}.tex`, doc); M.FS.chdir('/work'); texWrote = trackWrites(M.FS); },
      collect: (M) => {
        if (lua || xe) this.collectTexmfVar(M.FS);
        let out: Uint8Array | null;
        try { out = M.FS.readFile(`/work/${outName}`, { encoding: 'binary' }) as Uint8Array; } catch { out = null; }
        if (texOut === 'pdf') pdf = out; else dvi = out;
        try { texLog = M.FS.readFile(`/work/${job}.log`, { encoding: 'utf8' }) as string; } catch { texLog = ''; }
        try { texLogBytes = M.FS.readFile(`/work/${job}.log`, { encoding: 'binary' }) as Uint8Array; } catch { texLogBytes = undefined; }
        for (const p of listFiles(M.FS, '/work')) {
          const name = p.slice('/work/'.length);
          // a file the host passed in comes back only if TeX wrote it (doc.aux on the third pass)
          if (name === `${job}.tex` || name === outName || name === `${job}.log` || (this.userFiles.has(p) && !texWrote.has(p))) continue;
          try { artifacts[name] = M.FS.readFile(p, { encoding: 'binary' }) as Uint8Array; } catch { /* ignore */ }
        }
      },
      onLine: (l) => { this.env.onLog?.(l); this.logger.debug('tex', l); },
    });
    const written = (texOut === 'pdf' ? pdf : dvi) as Uint8Array | null;
    const kind = texOut.toUpperCase();
    this.logger.info('host', `TeX: ${written ? `${written.length}-byte ${kind}` : `no ${kind}`} in ${ms(tex.ms)}${tex.exitCode ? `, exit ${tex.exitCode}` : ''}`);
    // the log's bytes, where TeX broke a line inside a letter (texLog has lost it)
    const diagnostics = parseTexLogDocument(texLogBytes?.length ? texLogBytes : texLog || tex.log, `${job}.tex`).filter((d) => {
      // environmental noise, not the document's doing: there is never a shell here
      if (/^shellesc: Shell escape disabled/.test(d.message)) return false;
      if (/^epstopdf: Shell escape feature is not enabled/.test(d.message)) return false;   // PDF output: graphics' epstopdf
      // Without the `opentype` bundle LuaLaTeX probes for the OpenType font loader, does
      // not find it and reverts to OT1 and the Type 1 fonts. That is environmental, not the
      // document's doing. Anything else luaotfload says -- a missing face, a bad feature --
      // is about this document and has to get through.
      if (/luaotfload/.test(d.message) && /not found|reverting to OT1/.test(d.message)) return false;
      // the snapshot preloads pgfplots; its compat notice only concerns documents that use it
      if (fmt === 'tikz' && /^pgfplots: running in backwards compatibility mode/.test(d.message) && !/pgfplots/.test(source)) return false;
      return true;
    });
    // LaTeX runs are full of benign package warnings, so unlike MetaPost's
    // history the status only turns on errors: ok | error | fatal (no DVI).
    let status: LatexResult['status'] = (tex.exitCode === 0 && !diagnostics.some((d) => d.severity === 'error')) ? 'ok' : 'error';
    const pages: string[] = [];
    const danglingPages: string[] = [];
    let dvisvgmLog = '';
    let dvisvgmMs = 0;
    let driverLog: string | undefined;
    let driverMs: number | undefined;
    // 2. XDV → PDF: xdvipdfmx, as xelatex runs it (`xdvipdfmx -q -E`), beside what TeX wrote
    if (xe && pdfOut && dvi) {
      const xdv: Uint8Array = dvi;
      this.progress({ phase: 'rendering', detail: 'xdvipdfmx' });
      const r = await runTex(xdvipdfmxFactory!, {
        program: '/bin/xdvipdfmx',
        date,
        args: ['-q', '-E', '-o', `${job}.pdf`, `${job}.xdv`],
        setup: (M) => {
          mkdirp(M.FS, '/work'); this.installTexmf(M.FS, M.NODEFS); this.copyUserFiles(M);
          for (const [name, data] of Object.entries(artifacts)) writeFileDeep(M.FS, `/work/${name}`, data);
          writeFileDeep(M.FS, `/work/${job}.xdv`, xdv); M.FS.chdir('/work');
        },
        collect: (M) => { try { pdf = M.FS.readFile(`/work/${job}.pdf`, { encoding: 'binary' }) as Uint8Array; } catch { pdf = null; } },
        onLine: (l) => { this.env.onLog?.(l); this.logger.debug('xdvipdfmx', l); },
      });
      driverLog = r.log; driverMs = r.ms;
      this.logger.info('host', `xdvipdfmx: ${pdf ? `${(pdf as Uint8Array).length}-byte PDF` : 'no PDF'} in ${ms(r.ms)}${r.exitCode ? `, exit ${r.exitCode}` : ''}`);
      // its warnings, and the error that stopped it (`xdvipdfmx:fatal: ...`)
      const said = new Set<string>();
      for (const x of r.log.matchAll(/^xdvipdfmx:(warning|fatal): (.*)$/gm)) {
        const message = `xdvipdfmx: ${x[2].trim()}`;
        if (!said.has(message)) diagnostics.push({ severity: x[1] === 'fatal' ? 'error' : 'warning', source: 'host', message });
        said.add(message);
      }
      // a fatal error can leave the start of a PDF behind (its 15-byte header): no PDF, an error
      if (!pdf || r.exitCode !== 0 || /^xdvipdfmx:fatal:/m.test(r.log)) {
        pdf = null;
        status = 'error';
        if (!diagnostics.some((d) => d.severity === 'error')) diagnostics.push({ severity: 'error', source: 'host', message: `xdvipdfmx failed (exit ${r.exitCode}): ${r.log.slice(-300) || 'no output'}` });
      }
    }
    // 3. DVI → SVG (PDF output is finished: TeX, or xdvipdfmx, wrote it; DVI output is TeX's)
    if (dviOut) {
      if (!dvi) {
        status = diagnostics.some((d) => d.severity === 'error') ? 'error' : 'fatal';
        if (!diagnostics.length) diagnostics.push(noOutputDiagnostic('DVI', tex.exitCode, tex.log, engine, fmt));
      }
    } else if (pdfOut) {
      if (!pdf && !(xe && dvi)) {
        status = diagnostics.some((d) => d.severity === 'error') ? 'error' : 'fatal';
        if (!diagnostics.length) diagnostics.push(noOutputDiagnostic(xe ? 'XDV' : 'PDF', tex.exitCode, tex.log, engine, fmt));
      }
    } else if (dvi) {
      const dviBytes: Uint8Array = dvi;
      this.progress({ phase: 'rendering', detail: 'dvisvgm' });
      // dvisvgm's verbosity is a bit set: 3 = errors and warnings, 7 = also its progress messages, wanted when they are being logged
      const args = ['--no-mktexmf', '--exact-bbox', this.logger.enabled('debug') ? '-v7' : '-v3', `--page=${lo.pages === undefined || lo.pages === 'all' ? '1-' : String(lo.pages)}`, '-o', `${job}-%p.svg`];
      if (lo.fonts === 'woff2') args.push('--font-format=woff2'); else args.push('--no-fonts');
      if (lo.bbox) args.push(`--bbox=${lo.bbox}`);
      args.push(...(lo.dvisvgmArgs ?? []), outName);
      // PostScript that dvisvgm can only draw through Ghostscript (postscript.ts).
      // Nearly every LaTeX DVI has some PostScript that draws nothing (the l3
      // kernel's header, hyperref's pdfmarks); Ghostscript is loaded only for the
      // rest, so every other document renders exactly as without it.
      const specials = dviSpecials(dviBytes);
      const lost = describeLostPostScript(specials);
      // XeTeX hands \includegraphics to xdvipdfmx (`pdf:image`), which dvisvgm does not read, natively either
      const images = xe ? specials.filter((x) => /^pdf:image\b/.test(x)).length : 0;
      if (images) diagnostics.push({ severity: 'warning', source: 'host', message: `${plural(images, 'image')} left out of the SVG: XeTeX passes images to its PDF driver (xdvipdfmx), and dvisvgm does not read them`, help: ["output: 'pdf' includes them"] });
      const gs = lost && this.env.ghostscript ? await this.env.ghostscript() : null;
      if (gs) this.logger.info('host', `PostScript (${lost}): dvisvgm runs it through Ghostscript`);
      let r: Awaited<ReturnType<typeof runDvisvgm>>;
      try {
        r = await runDvisvgm(this.env.dvisvgmFactory!, {   // checked at the top for SVG output
          args,
          ...(gs ? { module: { gsBridge: gs.bridge() } } : {}),
          // Ghostscript opens files itself (an EPS is `(fig.eps) run`): it sees dvisvgm's /work and /texmf
          setup: (M) => {
            mkdirp(M.FS, '/work'); this.installTexmf(M.FS, M.NODEFS); this.copyUserFiles(M);
            // what TeX wrote beside the job (an EPS from filecontents, say), as a native
            // dvisvgm run in the same directory would see it
            for (const [name, data] of Object.entries(artifacts)) writeFileDeep(M.FS, `/work/${name}`, data);
            writeFileDeep(M.FS, `/work/${outName}`, dviBytes); M.FS.chdir('/work');
            // Ghostscript runs a document's PostScript without SAFER (dvisvgm asks for
            // -dDELAYSAFER and never sets it), so it gets only in-memory trees: /work, and
            // /texmf unless that is a real directory (texmfDir, mounted with NODEFS)
            gs?.mount(M.FS, this.env.texmfDir ? ['/work'] : ['/work', TEXMF_ROOT]);
          },
          collect: (M) => {
            const names = listFiles(M.FS, '/work').filter((p) => new RegExp(`^/work/${job.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d+)\\.svg$`).test(p))
              .sort((a, b) => Number(/-(\d+)\.svg$/.exec(a)![1]) - Number(/-(\d+)\.svg$/.exec(b)![1]));
            for (let i = 0; i < names.length; i++) {
              const svg = M.FS.readFile(names[i], { encoding: 'utf8' }) as string;
              const dangling = danglingRefs(svg);
              if (dangling.length) danglingPages.push(`page ${i + 1}: ${plural(dangling.length, 'reference')} (${dangling.slice(0, 3).join(', ')}${dangling.length > 3 ? ', …' : ''})`);
              pages.push(lo.svg ? postProcessSvg(svg, lo.svg, i) : svg);
            }
          },
          onLine: (l) => { this.env.onLog?.(l); this.logger.debug('dvisvgm', l); },
        });
      } finally {
        gs?.unmount();
      }
      dvisvgmLog = r.log; dvisvgmMs = r.ms;
      // dvisvgm carries on when a font has no outline file (no map entry, no .pfb):
      // it writes <use> references to glyphs it never defines and exits 0, so the
      // text silently vanishes -- and the tags would cache that. Seen with a stale,
      // HTTP-cached font map that predated a font. Make both signs of it errors.
      const noFont = [...new Set([...r.log.matchAll(/no font file found for '([^']+)'/g)].map((m) => m[1]))];
      if (noFont.length) {
        status = 'error';
        diagnostics.push({ severity: 'error', source: 'host', message: `dvisvgm found no font file for ${noFont.join(', ')}: their glyphs are missing from the SVG (no entry in the font map, or the font is not bundled)` });
      } else if (danglingPages.length) {
        status = 'error';
        diagnostics.push({ severity: 'error', source: 'host', message: `the SVG refers to glyphs it does not define -- ${danglingPages.join('; ')}` });
      }
      // PostScript that carried part of the picture and was skipped: no Ghostscript
      // (not enabled, or not loadable), or Ghostscript gave up on it
      if (lost && (!gs || /PostScript specials? ignored/.test(r.log))) {
        const why = !this.env.ghostscript ? "dvisvgm runs PostScript through Ghostscript: add the 'ghostscript' bundle"
          : !gs ? 'the Ghostscript module could not be loaded' : 'Ghostscript did not run it';
        diagnostics.push({ severity: 'warning', source: 'host', message: `PostScript was ignored, so the SVG is missing ${lost}: ${why}`, help: ['TikZ, pgfplots, tikz-cd and MetaPost draw without PostScript and are unaffected'] });
      }
      if (gs) {
        for (const m of new Set([...r.log.matchAll(/PostScript error: (.*)/g)].map((x) => x[1].trim()))) {
          diagnostics.push({ severity: 'warning', source: 'host', message: `Ghostscript: PostScript error ${m}` });
        }
      }
      this.logger.info('host', `dvisvgm: ${plural(pages.length, 'page')} in ${ms(r.ms)}${r.exitCode ? `, exit ${r.exitCode}` : ''}`);
      if (r.exitCode !== 0 && pages.length === 0) {
        status = 'error';
        diagnostics.push({ severity: 'error', source: 'host', message: `dvisvgm failed (exit ${r.exitCode}): ${r.log.split('\n').filter((l) => /error/i.test(l)).join('; ') || r.log.slice(-300)}` });
      }
    } else {
      status = diagnostics.some((d) => d.severity === 'error') ? 'error' : 'fatal';
      if (!diagnostics.length) diagnostics.push(noOutputDiagnostic(xe ? 'XDV' : 'DVI', tex.exitCode, tex.log, engine, fmt));
    }
    const totalMs = now() - t0;
    this.report(diagnostics);
    this.logger.info('host', dviOut
      ? `latex ${job}.tex: ${status}, ${dvi ? `${(dvi as Uint8Array).length}-byte DVI` : 'no DVI'} in ${ms(totalMs)}`
      : pdfOut
      ? `latex ${job}.tex: ${status}, ${pdf ? `${(pdf as Uint8Array).length}-byte PDF` : 'no PDF'} in ${ms(totalMs)}`
      : `latex ${job}.tex: ${status}, ${plural(pages.length, 'page')} in ${ms(totalMs)} (TeX ${ms(tex.ms)}, dvisvgm ${ms(dvisvgmMs)})`);
    return { status, pages, ...(pdf ? { pdf: pdf as Uint8Array } : {}), ...(dviOut && dvi ? { dvi: dvi as Uint8Array } : {}), log: tex.log, texLog, ...(texLogBytes ? { texLogBytes } : {}), dvisvgmLog, ...(driverLog !== undefined ? { driverLog } : {}), diagnostics, stats: { totalMs, texMs: tex.ms, dvisvgmMs, texSetupMs: tex.setupMs, texMainMs: tex.mainMs, instantiateMs: tex.ms - tex.setupMs - tex.mainMs, ...(driverMs !== undefined ? { driverMs } : {}) }, format: fmt, artifacts };
  }

  /**
   * BibTeX (bibtex.wasm) on the .aux a latex() run wrote: doc.bbl and doc.blg come back in
   * artifacts, for the next latex() run. Like latex(), a fresh module each time.
   */
  async bibtex(bo: BibtexOptions = {}): Promise<ToolResult> {
    const job = bo.jobName ?? 'doc';
    // BibTeX exits 0 after warnings (only a history above 1 reaches the exit status), 1 when it cannot start, 2 after errors, 3 after a fatal one
    return this.runTool('bibtex', [...(bo.args ?? []), job], bo.files, job, (exit, ds) => (exit === 0 ? (ds.length ? 'warning' : 'ok') : exit < 3 ? 'error' : 'fatal'), (log) => {
      const ds = parseBibtexLog(log);
      for (const d of ds) if (/couldn't open style file/.test(d.message)) d.help = ["TeX Live's styles (plainnat, apalike, plain, unsrt, ...) are in the 'latex-doc' bundle; a document's own .bst goes in `files`"];
      return ds;
    });
  }

  /** makeindex (makeindex.wasm) on the .idx a latex() run wrote: doc.ind and doc.ilg come back in artifacts. */
  async makeindex(mo: MakeindexOptions = {}): Promise<ToolResult> {
    const input = mo.input ?? 'doc.idx';
    const args = [...(mo.style ? ['-s', mo.style] : []), ...(mo.args ?? []), input];
    return this.runTool('makeindex', args, mo.files, input, (exit, ds) => (exit !== 0 ? 'error' : ds.length ? 'warning' : 'ok'), parseMakeindexLog);
  }

  /**
   * dvips (dvips.wasm, dvipsk 2025.1) on a DVI file: the PostScript of the whole document, or of
   * one page (`page`). A page of a DVI that is still being written comes from DviPages.pageDvi(n)
   * (dvi-pages.ts): dvips reads the pages it skips for the headers, paper size and colours they
   * carry, so page n's PostScript stands alone. Like latex(), a fresh module each time.
   */
  async dvips(o: DvipsOptions): Promise<DvipsResult> {
    const t0 = now();
    if (!(o?.dvi instanceof Uint8Array)) throw new Error('mp-tikz-wasm: dvips(): dvi must be a Uint8Array');
    if (o.page !== undefined && !(Number.isInteger(o.page) && o.page >= 1)) throw new Error('mp-tikz-wasm: dvips(): page must be a whole number from 1');
    const factory = await this.env.tools?.('dvips');
    if (!factory) throw new Error('mp-tikz-wasm: dvips.wasm is not available in this build');
    if (o.files) this.addFiles(o.files);
    const job = o.jobName ?? 'doc';
    const date = o.date instanceof Date ? o.date.getTime() / 1000 : typeof o.date === 'number' ? o.date / 1000 : o.date;
    if (typeof date === 'number' && !Number.isFinite(date)) throw new Error('mp-tikz-wasm: dvips(): date is not a valid time');
    this.progress({ phase: 'running', detail: 'dvips' });
    let ps: Uint8Array | null = null;
    const args = [...(o.args ?? []), ...(o.page ? ['-p', `=${o.page}`, '-l', `=${o.page}`] : []), '-o', `${job}.ps`, `${job}.dvi`];
    const r = await runTex(factory, {
      program: '/bin/dvips',
      date,
      args,
      setup: (M) => { mkdirp(M.FS, '/work'); this.installTexmf(M.FS, M.NODEFS); this.copyUserFiles(M); writeFileDeep(M.FS, `/work/${job}.dvi`, o.dvi); M.FS.chdir('/work'); },
      collect: (M) => { try { ps = M.FS.readFile(`/work/${job}.ps`, { encoding: 'binary' }) as Uint8Array; } catch { ps = null; } },
      onLine: (l) => { this.env.onLog?.(l); this.logger.debug('dvips', l); },
    });
    const diagnostics = parseDvipsLog(r.log);
    // dvips exits 1 after a problem it carried on from (a missing figure, a missing font) as
    // after one that stopped it (`dvips: ! ...`); only the second leaves the PostScript unfinished
    const fatal = /^(?:\S*\/)?dvips: ! /m.test(r.log);
    if (fatal) ps = null;
    else if (!ps || (r.exitCode !== 0 && !diagnostics.length)) {
      const said = r.log.split('\n').filter((l) => l.trim() && !/^This is dvips/.test(l)).slice(-3).join(' ');
      diagnostics.push({ severity: 'error', source: 'dvips', message: said || `dvips failed (exit ${r.exitCode})` });
      ps = null;
    }
    // a font with no file at all: its characters are blank, so the page is wrong, though dvips
    // wrote it. One error naming them, as latex() says of dvisvgm's; the PostScript is still returned.
    const blank = diagnostics.filter((d) => /characters will be left blank/.test(d.message));
    if (blank.length) {
      const names = [...new Set(blank.map((d) => /^(?:PK )?[Ff]ont (\S+?)(?:\.\d+pk)?(?: at \d+(?: dpi)?)? not found/.exec(d.message)?.[1] ?? d.message))];
      const help = names.some((f) => /^(ec|tc)[a-z]{2}\d{4}$/.test(f))
        ? ['T1-encoded Computer Modern (ec*, tc* fonts) needs cm-super, which no bundle has: \\usepackage{lmodern} uses Latin Modern, which is bundled']
        : undefined;
      diagnostics.splice(0, diagnostics.length, ...diagnostics.filter((d) => !blank.includes(d)),
        { severity: 'error', source: 'dvips', message: `dvips found no font file for ${names.join(', ')}: their characters are blank in the PostScript (no entry in the font map, or the font is not bundled)`, ...(help ? { help } : {}) });
    }
    const status: Status = !ps || diagnostics.some((d) => d.severity === 'error') ? 'error' : diagnostics.length ? 'warning' : 'ok';
    const totalMs = now() - t0;
    this.report(diagnostics);
    const out = ps as Uint8Array | null;
    this.logger.info('host', `dvips ${job}.dvi${o.page ? ` page ${o.page}` : ''}: ${status}${r.exitCode ? ` (exit ${r.exitCode})` : ''}, ${out ? `${out.length}-byte PostScript` : 'no PostScript'} in ${ms(totalMs)}`);
    return { status, exitCode: r.exitCode, ps: out, log: r.log, diagnostics, stats: { totalMs } };
  }

  // ---- Metafont and GFtoPK ---------------------------------------------------

  /** The prebuilt mf.base, once fetched (null: the host has none), and the one this instance dumped. */
  private mfPrebuilt?: Uint8Array | null;
  private mfDumped?: Uint8Array;

  /** The base a run loads, as MetafontOptions.base says: fetched or dumped on first use, then kept. */
  private async metafontBase(want: MetafontBase): Promise<{ bytes: Uint8Array | null; from: string; ms: number; error?: string }> {
    const t0 = now();
    if (want instanceof Uint8Array) return { bytes: want, from: 'given', ms: 0 };
    if (want === 'none') return { bytes: null, from: 'none', ms: 0 };
    if (want === 'prebuilt' || want === 'auto') {
      if (this.mfPrebuilt === undefined) {
        this.mfPrebuilt = (await this.env.metafontKit?.(MF_BASE).catch(() => null)) ?? null;
        this.logger.trace('host', `metafont: prebuilt ${MF_BASE} ${this.mfPrebuilt ? `${this.mfPrebuilt.length} bytes` : 'not available'}`);
      }
      if (this.mfPrebuilt) return { bytes: this.mfPrebuilt, from: 'prebuilt', ms: now() - t0 };
      if (want === 'prebuilt') return { bytes: null, from: 'prebuilt', ms: now() - t0, error: `the prebuilt ${MF_BASE} is not available (metafontBaseUrl)` };
    }
    if (!this.mfDumped) {
      const factory = await this.env.tools?.('mf');
      if (!factory) return { bytes: null, from: 'dump', ms: now() - t0, error: 'mf.wasm is not available in this build' };
      const kit: Record<string, Uint8Array | null> = {};
      for (const n of [...MF_BASE_SOURCES, MF_TCX]) kit[n] = (await this.env.metafontKit?.(n).catch(() => null)) ?? null;
      const d = await dumpMetafontBase(factory, kit, { setup: (M) => this.installTexmf(M.FS, M.NODEFS), onLine: (l) => this.logger.debug('metafont', l) });
      this.logger.info('host', `metafont: ${d.base ? `dumped ${MF_BASE}, ${d.base.length} bytes, in ${ms(d.ms)}` : `no ${MF_BASE}: ${d.error}`}`);
      if (!d.base) return { bytes: null, from: 'dump', ms: now() - t0, error: d.error };
      this.mfDumped = d.base;
    }
    return { bytes: this.mfDumped, from: 'dump', ms: now() - t0 };
  }

  /** One mf.wasm run in /work, the base in MF_BASE_DIR: what it wrote there comes back. */
  private async runMetafont(factory: TexFactory, args: string[], base: Uint8Array | null, date: 'fixed' | 'now' | number | undefined) {
    const outputs: Record<string, Uint8Array> = {};
    let wrote = new Set<string>();
    const r = await runTex(factory, {
      program: '/bin/mf',
      args,
      date,
      noStdin: true,
      env: mfEnv(),
      setup: (M) => {
        mkdirp(M.FS, '/work'); this.installTexmf(M.FS, M.NODEFS); this.copyUserFiles(M);
        mkdirp(M.FS, MF_BASE_DIR);
        if (base) M.FS.writeFile(`${MF_BASE_DIR}/${MF_BASE}`, base);
        M.FS.chdir('/work'); wrote = trackWrites(M.FS);
      },
      collect: (M) => {
        for (const p of wrote) {
          if (!p.startsWith('/work/')) continue;
          try { outputs[p.slice('/work/'.length)] = M.FS.readFile(p, { encoding: 'binary' }) as Uint8Array; } catch { /* ignore */ }
        }
      },
      onLine: (l) => { this.env.onLog?.(l); this.logger.debug('metafont', l); },
    });
    // the transcript has the errors after it was opened, the terminal those before it too (Metafont opens it
    // with the first input file, or when it stops); in batchmode only the transcript has them: the longer list
    const transcript = Object.entries(outputs).find(([n]) => n.endsWith('.log'))?.[1];
    const fromLog = transcript ? parseMetafontLog(new TextDecoder().decode(transcript)) : [];
    const fromTerminal = parseMetafontLog(r.log);
    const diagnostics = fromTerminal.length > fromLog.length ? fromTerminal : fromLog;
    for (const d of diagnostics) if (MKTEXPK_ACCEPTED.some((re) => re.test(`! ${d.message}`))) d.severity = 'warning';
    if (r.exitCode !== 0 && !diagnostics.some((d) => d.severity === 'error') && !diagnostics.length) {
      const said = r.log.split('\n').filter((l) => l.trim() && !/^This is METAFONT/.test(l)).slice(-3).join(' ');
      diagnostics.push({ severity: 'error', source: 'metafont', message: said || `mf failed (exit ${r.exitCode})` });
    }
    const status: Status = diagnostics.some((d) => d.severity === 'error') ? 'error' : diagnostics.length ? 'warning' : 'ok';
    return { status, exitCode: r.exitCode, outputs, log: r.log, transcript: transcript ? new TextDecoder().decode(transcript) : '', diagnostics, ms: r.ms };
  }

  private static epoch(date: 'fixed' | 'now' | Date | number | undefined, what: string): 'fixed' | 'now' | number | undefined {
    const d = date instanceof Date ? date.getTime() / 1000 : typeof date === 'number' ? date / 1000 : date;
    if (typeof d === 'number' && !Number.isFinite(d)) throw new Error(`mp-tikz-wasm: ${what}(): date is not a valid time`);
    return d;
  }

  /**
   * Metafont (mf.wasm: mf-nowin 2.71828182, TeX Live 2025) with the given command line, in a fresh
   * module: its working directory has the instance's files (a font's sources), the base is loaded
   * from MF_BASE_DIR. What it wrote there (GF, TFM, transcript; a base after -ini) comes back.
   */
  async metafont(o: MetafontOptions): Promise<MetafontResult> {
    const t0 = now();
    if (!Array.isArray(o?.args) || o.args.some((a) => typeof a !== 'string')) throw new Error('mp-tikz-wasm: metafont(): args must be an array of strings');
    // what mf writes goes in its working directory; a job name with a directory, or an output directory, would put
    // the transcript and the fonts anywhere, also in a texmfDir mounted from the host (openout_any does not cover them)
    if (o.args.some((a) => /^--?output-directory\b/.test(a))) throw new Error('mp-tikz-wasm: metafont(): -output-directory is not allowed; what mf writes comes back in outputs');
    for (const a of o.args) {
      const m = /^--?jobname(?:=(.*))?$/.exec(a);
      if (m && !(m[1] && /^[^/\\]+$/.test(m[1]) && m[1] !== '..')) throw new Error('mp-tikz-wasm: metafont(): -jobname must be a plain name (-jobname=NAME), without a directory');
    }
    const factory = await this.env.tools?.('mf');
    if (!factory) throw new Error('mp-tikz-wasm: mf.wasm is not available in this build');
    if (o.files) this.addFiles(o.files);
    const date = MetaPostCore.epoch(o.date, 'metafont');
    this.progress({ phase: 'running', detail: 'metafont' });
    const ini = o.args.some((a) => /^--?ini$/.test(a));
    const b = ini ? { bytes: null, from: 'none', ms: 0 } as { bytes: Uint8Array | null; from: string; ms: number; error?: string } : await this.metafontBase(o.base ?? 'auto');
    if (b.error) {
      const diagnostics: Diagnostic[] = [{ severity: 'error', source: 'metafont', message: `no base for Metafont: ${b.error}` }];
      this.report(diagnostics);
      return { status: 'error', exitCode: -1, outputs: {}, log: '', diagnostics, stats: { totalMs: now() - t0, mfMs: 0, baseMs: b.ms } };
    }
    const r = await this.runMetafont(factory, o.args, b.bytes, date);
    const totalMs = now() - t0;
    this.report(r.diagnostics);
    this.logger.info('host', `metafont ${o.args.join(' ')}: ${r.status}${r.exitCode ? ` (exit ${r.exitCode})` : ''}, ${plural(Object.keys(r.outputs).length, 'file')} in ${ms(totalMs)}${b.from !== 'none' ? ` (base ${b.from})` : ''}`);
    return { status: r.status, exitCode: r.exitCode, outputs: r.outputs, log: r.log, diagnostics: r.diagnostics, stats: { totalMs, mfMs: r.ms, ...(b.ms ? { baseMs: b.ms } : {}) } };
  }

  /** One gftopk.wasm run, as mktexpk makes it: `gftopk ./NAME.DPIgf NAME.DPIpk`. */
  private async runGftopk(factory: TexFactory, gf: Uint8Array, gfName: string, pkName: string, args: string[]) {
    let pk: Uint8Array | null = null;
    const r = await runTex(factory, {
      program: '/bin/gftopk',
      args: [...args, `./${gfName}`, pkName],
      noStdin: true,
      setup: (M) => { mkdirp(M.FS, '/work'); this.installTexmf(M.FS, M.NODEFS); M.FS.writeFile(`/work/${gfName}`, gf); M.FS.chdir('/work'); },
      collect: (M) => { try { pk = M.FS.readFile(`/work/${pkName}`, { encoding: 'binary' }) as Uint8Array; } catch { pk = null; } },
      onLine: (l) => { this.env.onLog?.(l); this.logger.debug('gftopk', l); },
    });
    const out = pk as Uint8Array | null;
    const diagnostics: Diagnostic[] = [];
    if (r.exitCode !== 0 || !out || !out.length) {
      const said = r.log.split('\n').filter((l) => l.trim() && !/^This is GFtoPK/.test(l)).slice(-3).join(' ');
      diagnostics.push({ severity: 'error', source: 'gftopk', message: said || `gftopk failed (exit ${r.exitCode})` });
    }
    return { exitCode: r.exitCode, pk: diagnostics.length ? null : out, log: r.log, diagnostics, ms: r.ms };
  }

  /** GFtoPK (gftopk.wasm, 2.4) on a GF file: its PK file. A fresh module each time. */
  async gftopk(o: GftopkOptions): Promise<GftopkResult> {
    const t0 = now();
    if (!(o?.gf instanceof Uint8Array)) throw new Error('mp-tikz-wasm: gftopk(): gf must be a Uint8Array');
    const gfName = o.gfName ?? 'font.gf';
    const pkName = o.pkName ?? (/gf$/.test(gfName) ? gfName.replace(/gf$/, 'pk') : `${gfName}.pk`);
    for (const n of [gfName, pkName]) if (!/^[^/\\\s]+$/.test(n) || n.startsWith('-')) throw new Error(`mp-tikz-wasm: gftopk(): '${n}' is not a plain file name`);
    const factory = await this.env.tools?.('gftopk');
    if (!factory) throw new Error('mp-tikz-wasm: gftopk.wasm is not available in this build');
    this.progress({ phase: 'running', detail: 'gftopk' });
    const r = await this.runGftopk(factory, o.gf, gfName, pkName, o.args ?? []);
    const status: Status = r.diagnostics.length ? 'error' : 'ok';
    const totalMs = now() - t0;
    this.report(r.diagnostics);
    this.logger.info('host', `gftopk ${gfName}: ${status}, ${r.pk ? `${r.pk.length}-byte ${pkName}` : 'no PK'} in ${ms(totalMs)}`);
    return { status, exitCode: r.exitCode, pk: r.pk, pkName, log: r.log, diagnostics: r.diagnostics, stats: { totalMs } };
  }

  /**
   * A PK font from its Metafont sources, as TeX Live's mktexpk makes it (metafont.ts): the mode
   * checked against bdpi (and dropped for a guess if it does not match), Metafont run with
   * `\mode:=MODE; mag:=MAG; nonstopmode; input FONT`, the errors mktexpk accepts accepted, then
   * `gftopk ./FONT.DPIgf FONT.DPIpk`. The GF and TFM come back too.
   */
  async makePk(o: MakePkOptions): Promise<MakePkResult> {
    const t0 = now();
    if (typeof o?.font !== 'string' || !/^[^/\\\s;]+$/.test(o.font) || o.font.startsWith('-')) throw new Error('mp-tikz-wasm: makePk(): font must be a plain font name');
    for (const k of ['dpi', 'bdpi'] as const) if (!(Number.isInteger(o[k]) && o[k] > 0)) throw new Error(`mp-tikz-wasm: makePk(): ${k} must be a whole number above 0`);
    if (o.mode !== undefined && !/^[A-Za-z0-9_]+$/.test(o.mode)) throw new Error('mp-tikz-wasm: makePk(): mode must be a Metafont mode name');
    if (o.mag !== undefined && !/^[^\s;]+$/.test(o.mag)) throw new Error('mp-tikz-wasm: makePk(): mag must be one Metafont expression without spaces');
    const mfFactory = await this.env.tools?.('mf');
    const pkFactory = await this.env.tools?.('gftopk');
    if (!mfFactory || !pkFactory) throw new Error(`mp-tikz-wasm: ${mfFactory ? 'gftopk' : 'mf'}.wasm is not available in this build`);
    if (o.files) this.addFiles(o.files);
    const date = MetaPostCore.epoch(o.date, 'makePk');
    const { font, dpi, bdpi } = o;
    const mag = o.mag ?? maketexMag(dpi, bdpi);
    const gfName = `${font}.${dpi}gf`, pkName = `${font}.${dpi}pk`;
    const diagnostics: Diagnostic[] = [];
    let mode = o.mode ?? '';
    const result = (status: Status, rest: Partial<MakePkResult> & { mfMs?: number; gftopkMs?: number; baseMs?: number }): MakePkResult => {
      const totalMs = now() - t0;
      this.report(diagnostics);
      this.logger.info('host', `makePk ${font} ${mode || '?'} ${dpi}/${bdpi}: ${status}${rest.pk ? `, ${rest.pk.length}-byte ${pkName}` : ', no PK'} in ${ms(totalMs)}`);
      return {
        status, font, mode, dpi, mag, command: rest.command ?? [], gfName, gf: rest.gf ?? null, pkName, pk: rest.pk ?? null, tfm: rest.tfm ?? null,
        log: rest.log ?? '', gftopkLog: rest.gftopkLog ?? '', diagnostics,
        stats: { totalMs, mfMs: rest.mfMs ?? 0, gftopkMs: rest.gftopkMs ?? 0, ...(rest.baseMs ? { baseMs: rest.baseMs } : {}) },
      };
    };
    this.progress({ phase: 'running', detail: 'metafont' });
    const b = await this.metafontBase(o.base ?? 'auto');
    if (b.error) { diagnostics.push({ severity: 'error', source: 'metafont', message: `no base for Metafont: ${b.error}` }); return result('error', { baseMs: b.ms }); }
    let mfMs = 0;
    // mktexpk: "Check that $BDPI and $MODE are consistent; if not, ignore the mode and hope we can
    // correctly guess it from bdpi" (its awk takes the field after `DPI=` from every such line)
    if (mode && mode !== 'default') {
      const chk = await this.runMetafont(mfFactory, mfModeCheck(mode), b.bytes, date);
      mfMs += chk.ms;
      const said = chk.log.split('\n').filter((l) => /DPI=/.test(l)).map((l) => l.trim().split(/\s+/)[1] ?? '').join('\n');
      if (said !== String(bdpi)) {
        diagnostics.push({ severity: 'warning', source: 'metafont', message: `mismatched mode ${mode} and resolution ${bdpi}; ignoring mode (as mktexpk does)` });
        mode = '';
      }
    }
    if (!mode || mode === 'default') {
      const g = guessMode(bdpi);
      if (!g) { diagnostics.push({ severity: 'error', source: 'metafont', message: `can't guess a mode for ${bdpi} dpi devices; give one` }); return result('error', { mfMs, baseMs: b.ms }); }
      mode = g;
    }
    const command = mfCommand(mode, mag, font);
    const r = await this.runMetafont(mfFactory, command, b.bytes, date);
    mfMs += r.ms;
    diagnostics.push(...r.diagnostics);
    const gf = r.outputs[gfName] ?? null, tfm = r.outputs[`${font}.tfm`] ?? null;
    const base = { command, gf, tfm, log: r.transcript, mfMs, baseMs: b.ms };
    // mktexpk fails after any error but those, whatever Metafont wrote
    if (r.exitCode !== 0 && r.diagnostics.some((d) => d.severity === 'error')) return result('error', base);
    if (!gf) {
      const other = Object.keys(r.outputs).find((n) => /gf$/.test(n));
      diagnostics.push({ severity: 'error', source: 'metafont', message: other ? `Metafont wrote ${other}, not ${gfName}: mode ${mode} at mag ${mag} is not ${dpi} dpi` : `Metafont wrote no ${gfName}` });
      return result('error', base);
    }
    const k = await this.runGftopk(pkFactory, gf, gfName, pkName, []);
    diagnostics.push(...k.diagnostics);
    const status: Status = !k.pk ? 'error' : diagnostics.some((d) => d.severity === 'error') ? 'error' : diagnostics.length ? 'warning' : 'ok';
    return result(status, { ...base, pk: k.pk, gftopkLog: k.log, gftopkMs: k.ms });
  }

  /**
   * PostScript to PDF, as ps2pdf does it (ps2pdf.ts: its arguments, plus -dOmitInfoDate -dOmitID
   * -dOmitXMP and every font embedded, unless `plain`). Runs on the Ghostscript module with
   * pdfwrite (env.ghostscriptPdf: the pinned lean-pdf build, loaded on the first call, whatever
   * the `ghostscript` option and bundles say; dvisvgm's lean module has no pdfwrite). A module
   * without pdfwrite, or none, gives an 'error' result that says so. One interpreter per call.
   */
  async ps2pdf(o: Ps2pdfOptions): Promise<Ps2pdfResult> {
    const t0 = now();
    if (typeof o?.ps !== 'string' && !(o?.ps instanceof Uint8Array)) throw new Error('mp-tikz-wasm: ps2pdf(): ps must be a string or a Uint8Array');
    const fail = (message: string, help?: string[], log = '', exitCode = -1): Ps2pdfResult => {
      const diagnostics: Diagnostic[] = [{ severity: 'error', source: 'ghostscript', message, ...(help ? { help } : {}) }];
      this.report(diagnostics);
      this.logger.info('host', `ps2pdf: error, no PDF in ${ms(now() - t0)}`);
      return { status: 'error', exitCode, pdf: null, log, diagnostics, stats: { totalMs: now() - t0 } };
    };
    const load = this.env.ghostscriptPdf;
    const gs = load ? await load() : null;
    if (!gs) {
      return fail(`ps2pdf needs Ghostscript with pdfwrite: ${load?.error ?? (load ? 'its module could not be loaded' : 'this build has no module for it')}`,
        ["ps2pdf loads gs.mjs and gs.wasm from ghostscript-pdf/ beside index.js (the lean-pdf build pinned in vendor/GHOSTSCRIPT.lock; scripts/build-ghostscript.sh puts it there), or from ghostscriptPdfBaseUrl; modules.ghostscriptPdf gives its factory"]);
    }
    const devices = gs.devices();
    if (!devices.includes('pdfwrite')) {
      return fail(`this Ghostscript module has no pdfwrite device (its output devices: ${devices.join(', ') || 'none'}), and ps2pdf needs one`,
        ["ps2pdf's module is the lean-pdf build pinned with mp-tikz-wasm (ghostscript-pdf/ beside index.js); one in ghostscriptPdfBaseUrl, or given as modules.ghostscriptPdf, needs pdfwrite too (dvisvgm's lean build, in ghostscript/, has none)"]);
    }
    this.progress({ phase: 'running', detail: 'ps2pdf' });
    const ps = typeof o.ps === 'string' ? Uint8Array.from(o.ps, (c) => c.charCodeAt(0) & 255) : o.ps;
    const r = gs.runJob(ps2pdfArgs('in.ps', 'out.pdf', { plain: o.plain }), { 'in.ps': ps }, ['out.pdf']);
    const log = (r.stdout + r.stderr).replace(/\s+$/, '');
    const pdf = r.files['out.pdf'];
    if (r.code < 0 || !pdf || !pdf.length) return fail(`Ghostscript wrote no PDF (code ${r.code})${log ? `: ${log.split('\n').slice(-3).join(' ')}` : ''}`, undefined, log, r.code);
    const diagnostics: Diagnostic[] = log ? log.split('\n').filter((l) => l.trim()).slice(0, 20).map((l) => ({ severity: 'warning' as const, source: 'ghostscript' as const, message: l.trim() })) : [];
    const status: Status = diagnostics.length ? 'warning' : 'ok';
    const totalMs = now() - t0;
    this.report(diagnostics);
    this.logger.info('host', `ps2pdf: ${status}, ${pdf.length}-byte PDF in ${ms(totalMs)}`);
    return { status, exitCode: r.code, pdf, log, diagnostics, stats: { totalMs } };
  }

  /** One run of a TeX Live utility: what it wrote in /work comes back, its transcript as diagnostics. */
  private async runTool(name: 'bibtex' | 'makeindex', args: string[], files: Record<string, string | Uint8Array> | undefined, what: string,
    statusOf: (exit: number, diagnostics: Diagnostic[]) => Status, parse: (transcript: string) => Diagnostic[]): Promise<ToolResult> {
    const t0 = now();
    const factory = await this.env.tools?.(name);
    if (!factory) throw new Error(`mp-tikz-wasm: ${name}.wasm is not available in this build`);
    if (files) this.addFiles(files);
    this.progress({ phase: 'running', detail: name });
    const artifacts: Record<string, Uint8Array> = {};
    let wrote = new Set<string>();
    const r = await runTex(factory, {
      program: `/bin/${name}`,
      args,
      setup: (M) => { mkdirp(M.FS, '/work'); this.installTexmf(M.FS, M.NODEFS); this.copyUserFiles(M); M.FS.chdir('/work'); wrote = trackWrites(M.FS); },
      collect: (M) => {
        for (const p of wrote) {
          if (!p.startsWith('/work/')) continue;
          try { artifacts[p.slice('/work/'.length)] = M.FS.readFile(p, { encoding: 'binary' }) as Uint8Array; } catch { /* ignore */ }
        }
      },
      onLine: (l) => { this.env.onLog?.(l); this.logger.debug(name, l); },
    });
    // the transcript (.blg, .ilg) says more than the terminal; a run that stopped before writing one has only the terminal
    const transcript = Object.entries(artifacts).find(([n]) => n.endsWith(name === 'bibtex' ? '.blg' : '.ilg'))?.[1];
    const diagnostics = parse(transcript ? new TextDecoder().decode(transcript) : r.log);
    if (r.exitCode !== 0 && !diagnostics.some((d) => d.severity === 'error')) {
      const said = r.log.split('\n').filter((l) => l.trim() && !/^(Usage:|This is )/.test(l)).slice(-3).join(' ');
      diagnostics.push({ severity: 'error', source: name, message: said || `${name} failed (exit ${r.exitCode})` });
    }
    const status = statusOf(r.exitCode, diagnostics);
    const totalMs = now() - t0;
    this.report(diagnostics);
    this.logger.info('host', `${name} ${what}: ${status}${r.exitCode ? ` (exit ${r.exitCode})` : ''}, ${plural(Object.keys(artifacts).length, 'file')} in ${ms(totalMs)}`);
    return { status, exitCode: r.exitCode, log: r.log, artifacts, diagnostics, stats: { totalMs } };
  }

  private hasSnapshot(): boolean {
    if (this.env.bundles) return this.env.bundles.files.has('web2c/tikz.fmt');
    if (this.env.texmfDir) { try { return this.M.FS.analyzePath(`${TEXMF_ROOT}/web2c/tikz.fmt`).exists; } catch { return false; } }
    return false;
  }

  private async typeset(misses: Snippet[]): Promise<void> {
    this.progress({ phase: 'typesetting', total: misses.length });
    const r = await this.bridge!.typeset(this.engine as ResolvedEngine, misses);
    this.logger.info('host', `TeX (${this.engine}): ${plural(misses.length, 'label')} in ${ms(r.ms)}${r.resolved < misses.length ? `, ${misses.length - r.resolved} unresolved` : ''}${r.exitCode ? `, exit ${r.exitCode}` : ''}`);
    this.stats.texRuns++;
    this.stats.texMs += r.ms;
    this.lastTexLog = r.texLog;
    this.texDiagnostics.push(...r.diagnostics);
  }

  private runMetaPost(source: string, jobName: string, ro: RunOptions): MpJob {
    const o = this.env.options;
    const t0 = now();
    const job = new MpJob(this.M, {
      mathMode: o.numberSystem === 'double' ? 1 : o.numberSystem === 'decimal' ? 3 : 0,
      extensions: o.extensions ?? true,
      interaction: o.interaction === 'batch' ? 1 : o.interaction === 'scroll' ? 3 : 2,
      haltOnError: o.haltOnError,
      randomSeed: o.randomSeed ?? 42,
      memName: 'plain',
      jobName,
      recorder: true,
      searchPaths: SEARCH_PATHS,
    });
    let prefix = '';
    if (o.deterministic ?? true) prefix += 'year:=2025; month:=1; day:=1; time:=0; ';
    if (o.numberSystem === 'binary' || o.numberSystem === 'interval') {
      this.texDiagnostics.push({ severity: 'warning', source: 'host', message: `numbersystem ${o.numberSystem} is not built into mplib.wasm; using scaled` });
    }
    for (const [k, v] of Object.entries(ro.internals ?? {})) {
      prefix += typeof v === 'string' ? `${k}:="${v.replace(/"/g, '')}"; ` : `${k}:=${v}; `;
    }
    const cmd = `${prefix}input ${jobName}${(o.autoEnd ?? true) ? '; end.' : ''}`;
    try {
      job.run(cmd);
    } catch (e: any) {
      // mplib calls exit() on a few hard limits (e.g. "input stack overflow",
      // which native mpost hits too); Emscripten surfaces that as ExitStatus.
      if (e && e.name === 'ExitStatus') {
        job.history = 3;
        this.texDiagnostics.push({ severity: 'error', source: 'metapost', message: `MetaPost aborted: ${this.recentOutput.slice(-3).join(' ').trim() || 'exit ' + e.status}` });
      } else throw e;
    }
    this.stats.metapostRuns++;
    this.stats.metapostMs += now() - t0;
    return job;
  }

  /**
   * Scan the job and every `input`-ed file reachable from it (lexically),
   * splicing each input file's blocks in at the line of the `input` statement
   * so the verbatimtex chain seen by the pre-scan matches the run's order.
   */
  private scanAll(source: string, fileName: string): TexBlock[] {
    const blocks: TexBlock[] = [];
    const seen = new Set<string>([fileName]);
    const visit = (src: string, name: string) => {
      const mine = scanTexBlocks(src, name);
      const inputs = inputStatements(src);
      let bi = 0;
      const flush = (uptoLine: number) => {
        while (bi < mine.length && mine[bi].line <= uptoLine) { const b = mine[bi++]; b.index = blocks.length; blocks.push(b); }
      };
      for (const inp of inputs) {
        flush(inp.line);
        const resolved = this.resolveInput(inp.name);
        if (!resolved || seen.has(resolved)) continue;
        seen.add(resolved);
        let text: string;
        try { text = this.M.FS.readFile(resolved, { encoding: 'utf8' }) as string; } catch { continue; }
        visit(text, resolved.startsWith('/work/') ? resolved.slice(6) : resolved);
      }
      flush(Infinity);
    };
    visit(source, fileName);
    return blocks;
  }

  private resolveInput(name: string): string | null {
    const FS = this.M.FS;
    const names = name.endsWith('.mp') ? [name] : [name + '.mp', name];
    for (const dir of SEARCH_PATHS[MpFtype.program]) {
      for (const n of names) { const p = `${dir}/${n}`; if (FS.analyzePath(p).exists) return p; }
    }
    for (const n of names) {
      const f = this.env.bundles?.lookup(n, ['metapost/']);
      if (f) return `${TEXMF_ROOT}/${f.path}`;
    }
    return null;
  }
}

function now(): number { return typeof performance !== 'undefined' ? performance.now() : Date.now(); }

function ftypeName(t: number): string { return t === MPX_FTYPE_TFM ? 'tfm' : t === MPX_FTYPE_VF ? 'vf' : MP_FTYPE_NAMES[t] ?? String(t); }

/** latex()'s engine names (LatexRunOptions.engine), and the bundle that has each format. */
const LATEX_ENGINES = ['latex', 'plain', 'etex', 'tex', 'lualatex', 'luatex', 'xelatex', 'xetex', 'auto'];
const FORMAT_BUNDLE: Record<string, string> = { latex: 'latex-core', etex: 'tex-plain', plain: 'tex-plain', dvilualatex: 'luatex', dviluatex: 'luatex', tikz: 'tikz-snapshot', xelatex: 'xetex', xetex: 'xetex' };
/** Where xetex.wasm finds fontconfig's configuration (the `xetex` bundle's, TeX Live's font
 *  directories) and ICU's data, which TeX Live's xetex has compiled in */
const XETEX_ENV = { FONTCONFIG_FILE: `${TEXMF_ROOT}/fonts/conf/fonts.conf`, ICU_DATA: `${TEXMF_ROOT}/icu` };

/**
 * Emscripten's file systems have no hard links, and its FS.link says so with EMLINK.
 * fontconfig locks its cache directory with link() and falls back to a mkdir lock only on
 * EPERM (POSIX's answer for a file system without links), ENOTSUP or EACCES: on EMLINK it
 * gave up and never wrote its font cache, so every XeTeX run scanned every font again.
 */
function noHardLinks(FS: TexModule['FS']): void {
  FS.link = () => { throw new FS.ErrnoError(63); };   // EPERM, in Emscripten's (WASI's) numbering
}

/**
 * The error for a TeX run that wrote no DVI or PDF and logged no error. TeX that cannot load its
 * format stops before it opens a log and says so only on the terminal: the engine is a name
 * latex() does not know (the format is the name, `pdflatex.fmt` for 'pdflatex'), or the bundle
 * with the format is not loaded.
 */
function noOutputDiagnostic(what: 'DVI' | 'XDV' | 'PDF', exitCode: number, terminal: string, engine: string, fmt: string): Diagnostic {
  if (/^I can't find the format file `[^']*'!$/m.test(terminal)) {
    if (!LATEX_ENGINES.includes(engine)) return { severity: 'error', source: 'tex', message: `engine '${engine}' is not one of ${LATEX_ENGINES.map((e) => `'${e}'`).join(', ')}: TeX found no format ${fmt}.fmt`,
      help: ["pdfLaTeX is engine 'latex' (with output: 'pdf' for a PDF), LuaLaTeX is 'lualatex' and XeLaTeX is 'xelatex'"] };
    return { severity: 'error', source: 'tex', message: `TeX found no format ${fmt}.fmt: ${FORMAT_BUNDLE[fmt] ? `the '${FORMAT_BUNDLE[fmt]}' bundle, which has it, is not loaded` : 'no bundle loaded here has it'}` };
  }
  return { severity: 'error', source: 'tex', message: `TeX produced no ${what} (exit ${exitCode})` };
}

/** Errors (`! ...` + `l.N`) and package warnings from a TeX transcript (the .log's bytes, or text), attributed to the document. */
export function parseTexLogDocument(log: string | Uint8Array, file: string): Diagnostic[] {
  const out: Diagnostic[] = [];
  const lines = logLines(log);
  for (let i = 0; i < lines.length; i++) {
    const m = /^! (.*)$/.exec(lines[i]);
    if (m) {
      let line: number | undefined; let j = i + 1;
      for (; j < lines.length && j < i + 30; j++) { const lm = /^l\.(\d+)/.exec(lines[j]); if (lm) { line = Number(lm[1]); break; } if (/^! /.test(lines[j])) break; }
      const help = line !== undefined ? texErrorHelp(lines, i, j + 2, i + 30) : [];
      out.push({ severity: 'error', source: 'tex', message: texErrorMessage(lines, i), help: help.length ? help : undefined, file, line });
      continue;
    }
    // the PDF back ends' own errors: a font with no outline stops the PDF (no bitmap fonts here)
    const e = lines[i].startsWith('!') ? /^!(pdfTeX|LuaTeX) error: (.*)$/.exec(logText(texLogLine(lines, i).text)) : null;
    if (e) {
      const font = /\(file ([^)]+)\): Font (\S+) at (\d+) not found/.exec(e[2]);
      if (font) {
        const ec = /^(ec|tc)[a-z]{2,4}\d{4}$/.test(font[2]);
        out.push({ severity: 'error', source: 'tex', file, message: `font ${font[2]} has no outline here: ${e[1]} found no ${font[2]}.pfb (or other outline) to embed, and bitmap fonts cannot be made`,
          help: ec ? ["T1-encoded Computer Modern (the EC fonts) needs cm-super's outlines, which are not bundled; \\usepackage{lmodern} sets the same design in Latin Modern, which is in the default bundles"]
            : ["no bundle loaded here has an outline for it"] });
      } else out.push({ severity: 'error', source: 'tex', file, message: `${e[1]}: ${e[2]}` });
      continue;
    }
    const wl = lines[i].includes(' Warning: ') ? texLogLine(lines, i) : undefined;
    const w = wl && /^(?:LaTeX|Package (\S+)|Class (\S+)) Warning: (.*)$/.exec(wl.text);
    if (wl && w) {
      const named = (l: string) => l.startsWith('(') && /^\([^)]*\) /.test(l);
      let msg = w[3]; let j = pastEmptyAt79(lines, wl.last + 1, named);
      while (j < lines.length && named(lines[j])) { const l = texLogLine(lines, j); msg += ' ' + l.text.replace(/^\([^)]*\)\s*/, ''); j = pastEmptyAt79(lines, l.last + 1, named); }
      const lm = /on input line (\d+)/.exec(msg);
      out.push({ severity: 'warning', source: 'tex', message: logText((w[1] ? w[1] + ': ' : w[2] ? w[2] + ': ' : '') + msg), file, line: lm ? Number(lm[1]) : undefined });
    }
  }
  return out;
}

/** `input name` statements with their 1-based line numbers (lexical; comments and strings skipped). */
function inputStatements(src: string): { name: string; line: number }[] {
  const out: { name: string; line: number }[] = [];
  const lines = src.split('\n');
  const wanted = new Set(scanInputs(src));
  for (let i = 0; i < lines.length; i++) {
    let l = lines[i];
    const pc = l.indexOf('%'); if (pc >= 0) l = l.slice(0, pc);
    const re = /(^|[^A-Za-z_])input\s+("?)([^\s;"]+)\2/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(l))) if (wanted.has(m[3])) out.push({ name: m[3], line: i + 1 });
  }
  return out;
}

/** Does a LaTeX source need LuaTeX? (TikZ graphdrawing, \directlua, luacode.) Used by engine 'auto'. */
export function needsLuaTeX(source: string): boolean {
  return /\\usegdlibrary|graphdrawing|\\directlua|\\latelua|luacode|contourlua|contour lua|\\usepackage(\[[^\]]*\])?\{luatexbase\}/.test(source);
}
