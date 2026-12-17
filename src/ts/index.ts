/**
 * mp-tikz-wasm — public API (docs/08). `MetaPost.create()` starts a Web
 * Worker in browsers and runs in-process in Node (or when `worker: false`).
 */
import type { MetaPostOptions, RunOptions, RunResult, ProgressEvent, BundleName, LatexRunOptions, LatexResult, PrefetchKind, LogLevel, LogRecord, BibtexOptions, MakeindexOptions, ToolResult, DvipsOptions, DvipsResult, Ps2pdfOptions, Ps2pdfResult, MetafontOptions, MetafontResult, GftopkOptions, GftopkResult, MakePkOptions, MakePkResult } from './types.js';
import { MetaPostCore, type ToolName } from './core.js';
import { Logger, DEFAULT_LOG_LEVEL, LOG_LEVELS, isLogLevel, consoleSink } from './logger.js';
import { BundleSet, browserIO } from './vfs/bundle.js';
import { resolveBundleSpecs, DEFAULT_BUNDLES } from './bundles-config.js';
import { isNode, nodeIO } from './node.js';
import { ghostscriptLoader, ghostscriptWanted, type GhostscriptFactory } from './ghostscript.js';
import type { WorkerResponse, WorkerEvent } from './worker.js';
export * from './types.js';
export { sanitizeSvg, postProcessSvg } from './render/svg.js';
export { scanTexBlocks, scanInputs } from './tex/scanner.js';
export { parseMetaPostLog } from './diagnostics.js';
export { splitMpx } from './tex/mpx.js';
export { LOG_LEVELS, formatRecord, consoleSink } from './logger.js';
// the opt-in bundles are added to this list, so callers need it: see README, "OpenType fonts"
export { DEFAULT_BUNDLES } from './bundles-config.js';
export { figureHash, figureName, figureDocument, extractFigures, renderFigure, wrapTikz, wrapMetaPost, makeZip, FIGURE_FILE } from './figures.js';
export type { FigureKind, FigureRequest, FigureResult, SavedFigure, FoundFigure } from './figures.js';
export { DviPages, DviError } from './dvi-pages.js';
// mktexpk's arithmetic, for hosts that run mf and gftopk themselves (docs/08, Metafont)
export { kpseMagstep, kpseMagstepFix, maketexMag, guessMode, mfCommand, mfEnv, MF_BASE_ARGS } from './metafont.js';

type Listener = (e: any) => void;

interface Backend {
  init(): Promise<{ version: { metapost: string; tex: string; build: string } }>;
  run(source: string, options: RunOptions): Promise<RunResult>;
  latex(source: string, options: LatexRunOptions): Promise<LatexResult>;
  bibtex(options: BibtexOptions): Promise<ToolResult>;
  makeindex(options: MakeindexOptions): Promise<ToolResult>;
  dvips(options: DvipsOptions): Promise<DvipsResult>;
  ps2pdf(options: Ps2pdfOptions): Promise<Ps2pdfResult>;
  metafont(options: MetafontOptions): Promise<MetafontResult>;
  gftopk(options: GftopkOptions): Promise<GftopkResult>;
  makePk(options: MakePkOptions): Promise<MakePkResult>;
  addFiles(files: Record<string, string | Uint8Array>): Promise<void>;
  removeFiles(names?: string[]): Promise<void>;
  clearCache(): Promise<void>;
  preload(bundles: BundleName[]): Promise<void>;
  prefetch(kinds: PrefetchKind[]): Promise<number>;
  setLogLevel(level: LogLevel): void;
  dispose(): void;
}

class InProcessBackend implements Backend {
  private core!: MetaPostCore;
  private bundles?: BundleSet;
  private logger!: Logger;
  constructor(private options: MetaPostOptions, private emit: (ev: string, data: unknown) => void) {}
  async init() {
    const o = this.options;
    const here = import.meta.url;
    this.logger = new Logger(o.logLevel ?? DEFAULT_LOG_LEVEL, (r) => this.emit('record', r));
    const io = o.bundleIO ?? (isNode ? await nodeIO() : browserIO());
    let texmfDir: string | undefined = o.texmfDir;
    if (!texmfDir) {
      this.bundles = new BundleSet(io);
      this.bundles.logger = this.logger;
      const base = o.bundleBaseUrl ?? new URL('./bundles/', here).href;
      await this.bundles.addAll(resolveBundleSpecs(o.bundles ?? DEFAULT_BUNDLES, base));
      await this.bundles.prefetchEager();
      await this.bundles.loadHot((base.endsWith('/') ? base : base + '/') + 'hot.json');
      if (!this.bundles.canFetchSync) await this.bundles.prefetchAll();
    }
    const mplibFactory = o.modules?.mplib ?? (await import(/* @vite-ignore */ new URL('./mplib.mjs', here).href)).default;
    let texFactory = o.modules?.tex;
    if (!texFactory && (o.tex ?? 'auto') !== 'none') {
      try { texFactory = (await import(/* @vite-ignore */ new URL('./tex.mjs', here).href)).default; } catch { texFactory = undefined; }
    }
    let dvisvgmFactory = o.modules?.dvisvgm;
    if (!dvisvgmFactory && texFactory) {
      try { dvisvgmFactory = (await import(/* @vite-ignore */ new URL('./dvisvgm.mjs', here).href)).default; } catch { dvisvgmFactory = undefined; }
    }
    // luatex.wasm: the factory is cheap to import; the 4 MB module is only fetched on the first lualatex run
    let luatexFactory = o.modules?.luatex;
    if (!luatexFactory && texFactory) {
      try { luatexFactory = (await import(/* @vite-ignore */ new URL('./luatex.mjs', here).href)).default; } catch { luatexFactory = undefined; }
    }
    const gsBase = o.ghostscriptBaseUrl ?? new URL('./ghostscript/', here).href;
    const ghostscript = dvisvgmFactory && ghostscriptWanted(o.ghostscript, o.bundles ?? DEFAULT_BUNDLES)
      ? ghostscriptLoader({ glueUrl: new URL('gs.mjs', gsBase).href, wasmUrl: new URL('gs.wasm', gsBase).href, fetch: (u) => io.fetch(u), factory: o.modules?.ghostscript as GhostscriptFactory | undefined, log: (m) => this.logger.info('host', m) })
      : undefined;
    // ps2pdf()'s Ghostscript, with pdfwrite (the lean-pdf build): fetched on its first call only
    const gsPdfBase = o.ghostscriptPdfBaseUrl ?? new URL('./ghostscript-pdf/', here).href;
    const ghostscriptPdf = ghostscriptLoader({ glueUrl: new URL('gs.mjs', gsPdfBase).href, wasmUrl: new URL('gs.wasm', gsPdfBase).href, fetch: (u) => io.fetch(u), factory: o.modules?.ghostscriptPdf as GhostscriptFactory | undefined, log: (m) => this.logger.info('host', m) });
    // bibtex.wasm, makeindex.wasm, dvips.wasm, xetex.wasm and xdvipdfmx.wasm: imported on first use, so a host that never asks pays nothing
    const toolFactories = new Map<string, Promise<any>>();
    const tools = (name: ToolName) => {
      let f = toolFactories.get(name);
      if (!f) toolFactories.set(name, f = o.modules?.[name] ? Promise.resolve(o.modules[name]) : import(/* @vite-ignore */ new URL(`./${name}.mjs`, here).href).then((m) => m.default, () => undefined));
      return f;
    };
    // the Metafont kit (dist/metafont/): fetched by metafont() and makePk() only
    const mfKitBase = o.metafontBaseUrl ?? new URL('./metafont/', here).href;
    const metafontKit = (name: string) => io.fetch(new URL(name, mfKitBase.endsWith('/') ? mfKitBase : mfKitBase + '/').href).catch(() => null);
    this.core = new MetaPostCore({
      mplibFactory, texFactory, luatexFactory, dvisvgmFactory, ghostscript, ghostscriptPdf, tools, metafontKit, bundles: this.bundles, texmfDir, options: o, logger: this.logger,
      onProgress: (e) => this.emit('progress', e),
      onLog: (l) => this.emit('log', l),
    });
    await this.core.init();
    return { version: this.core.version };
  }
  run(source: string, options: RunOptions) { return this.core.run(source, options); }
  latex(source: string, options: LatexRunOptions) { return this.core.latex(source, options); }
  bibtex(options: BibtexOptions) { return this.core.bibtex(options); }
  makeindex(options: MakeindexOptions) { return this.core.makeindex(options); }
  dvips(options: DvipsOptions) { return this.core.dvips(options); }
  ps2pdf(options: Ps2pdfOptions) { return this.core.ps2pdf(options); }
  metafont(options: MetafontOptions) { return this.core.metafont(options); }
  gftopk(options: GftopkOptions) { return this.core.gftopk(options); }
  makePk(options: MakePkOptions) { return this.core.makePk(options); }
  async addFiles(files: Record<string, string | Uint8Array>) { this.core.addFiles(files); }
  async removeFiles(names?: string[]) { this.core.removeFiles(names); }
  async clearCache() { this.core.clearCache(); }
  async preload(bundles: BundleName[]) {
    if (!this.bundles) return;
    const base = this.options.bundleBaseUrl ?? new URL('./bundles/', import.meta.url).href;
    for (const spec of resolveBundleSpecs(bundles, base)) if (!this.bundles.manifests.some((m) => m.spec.name === spec.name)) await this.bundles.add(spec);
    await this.bundles.prefetchAll((f) => bundles.includes(f.bundle));
  }
  async prefetch(kinds: PrefetchKind[]) { return this.bundles ? this.bundles.prefetchHot(kinds) : 0; }
  setLogLevel(level: LogLevel) { this.logger.level = level; }
  dispose() { /* nothing to terminate */ }
}

/** What WorkerBackend needs of a worker: a Web Worker, or a Node worker_threads one behind the same four calls. */
interface WorkerPort {
  postMessage(m: unknown): void;
  terminate(): void;
  /** Node: keep the process alive only while a call is pending (a Web Worker never holds a page open). */
  busy(on: boolean): void;
}

class WorkerBackend implements Backend {
  private worker!: WorkerPort;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private nextId = 1;
  constructor(private options: MetaPostOptions, private emit: (ev: string, data: unknown) => void) {}

  private onMessage(m: any): void {
    if ('event' in m) { this.emit(m.event, m.data); return; }
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    if (!this.pending.size) this.worker.busy(false);
    if (m.ok) p.resolve(m.result); else p.reject(new Error(m.error));
  }
  private onError(message: string): void {
    for (const p of this.pending.values()) p.reject(new Error(message));
    this.pending.clear();
    this.worker.busy(false);
  }
  /** Start the worker: a Web Worker in a browser, a worker_threads Worker in Node. */
  private async start(): Promise<void> {
    const url = new URL('./worker.js', import.meta.url);
    if (isNode) {
      const { Worker: NodeWorker } = await import('node:worker_threads');
      const w = new NodeWorker(url);
      w.on('message', (m) => this.onMessage(m));
      w.on('error', (e) => this.onError(String(e?.message ?? e)));
      w.on('exit', (code) => { if (this.pending.size) this.onError(`mp-tikz-wasm: worker exited (${code})`); });
      w.unref();
      this.worker = { postMessage: (m) => w.postMessage(m), terminate: () => { void w.terminate(); }, busy: (on) => (on ? w.ref() : w.unref()) };
    } else {
      const w = new Worker(url, { type: 'module' });
      w.onmessage = (ev: MessageEvent<WorkerResponse | WorkerEvent>) => this.onMessage(ev.data);
      w.onerror = (e) => this.onError(String(e.message ?? e));
      this.worker = { postMessage: (m) => w.postMessage(m), terminate: () => w.terminate(), busy: () => {} };
    }
  }
  private call<T>(op: string, payload: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      if (!this.pending.size) this.worker.busy(true);
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, op, ...payload });
    });
  }
  async init() {
    await this.start();
    const { runScript, makeText, onFindFile, log, logger, ...cloneable } = this.options;
    return this.call<{ version: any }>('init', { options: cloneable, baseUrl: import.meta.url });
  }
  run(source: string, options: RunOptions) {
    const { signal, ...rest } = options;
    return this.call<RunResult>('run', { source, options: rest });
  }
  latex(source: string, options: LatexRunOptions) {
    const { signal, ...rest } = options;
    return this.call<LatexResult>('latex', { source, options: rest });
  }
  bibtex(options: BibtexOptions) { return this.call<ToolResult>('bibtex', { options }); }
  makeindex(options: MakeindexOptions) { return this.call<ToolResult>('makeindex', { options }); }
  dvips(options: DvipsOptions) { return this.call<DvipsResult>('dvips', { options }); }
  ps2pdf(options: Ps2pdfOptions) { return this.call<Ps2pdfResult>('ps2pdf', { options }); }
  metafont(options: MetafontOptions) { return this.call<MetafontResult>('metafont', { options }); }
  gftopk(options: GftopkOptions) { return this.call<GftopkResult>('gftopk', { options }); }
  makePk(options: MakePkOptions) { return this.call<MakePkResult>('makePk', { options }); }
  addFiles(files: Record<string, string | Uint8Array>) { return this.call<void>('addFiles', { files }); }
  removeFiles(names?: string[]) { return this.call<void>('removeFiles', { names }); }
  clearCache() { return this.call<void>('clearCache'); }
  preload(bundles: BundleName[]) { return this.call<void>('preload', { bundles }); }
  prefetch(kinds: PrefetchKind[]) { return this.call<number>('prefetch', { kinds }); }
  setLogLevel(level: LogLevel) { void this.call<void>('setLogLevel', { level }); }
  dispose() { this.worker.terminate(); }
}

export class MetaPost {
  private listeners = new Map<string, Set<Listener>>();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly t0 = now();
  readonly version: { metapost: string; tex: string; build: string } = { metapost: '', tex: '', build: '' };
  private constructor(private backend: Backend, private options: MetaPostOptions) {}

  static async create(options: MetaPostOptions = {}): Promise<MetaPost> {
    options = { ...options };
    if (options.snapshot === undefined) options.snapshot = isNode ? 'auto' : 'none';
    if (options.logLevel !== undefined && !isLogLevel(options.logLevel)) throw new Error(`mp-tikz-wasm: unknown logLevel "${options.logLevel}" (silent, error, warn, info, debug, trace)`);
    const hasCallbacks = !!(options.runScript || options.makeText || options.onFindFile || options.modules || options.bundleIO);
    // In Node the default is in-process; `worker: true` runs the engines in a worker_threads
    // thread, which is what lets the stall watchdog (timeoutMs) stop a runaway document.
    const useWorker = options.worker ?? (!isNode && typeof Worker !== 'undefined' && !hasCallbacks);
    if (!isNode && (options.runScript || options.makeText || options.onFindFile) && options.worker === undefined && typeof console !== 'undefined') {
      console.warn('mp-tikz-wasm: runScript/makeText/onFindFile callbacks require in-process mode; running on the main thread');
    }
    let mp!: MetaPost;
    const emit = (ev: string, data: unknown) => mp.handleEvent(ev, data);
    const backend = useWorker ? new WorkerBackend(options, emit) : new InProcessBackend(options, emit);
    mp = new MetaPost(backend, options);
    const { version } = await backend.init();
    Object.assign(mp.version, version);
    if (options.prefetch?.length) await backend.prefetch(options.prefetch);
    return mp;
  }

  /**
   * The stall watchdog (worker only): the run is killed when `timeoutMs` pass without a progress
   * event or a line of engine output. Every engine phase and every on-demand file fetch is progress,
   * so a first run on a slow host that spends a minute fetching files one after another is left
   * alone, and so is a long TeX run that is still printing; a silent, hung engine is not.
   */
  private watchdog<T>(p: Promise<T>, what: string, signal?: AbortSignal): Promise<T> {
    const timeout = this.options.timeoutMs ?? 20_000;
    if (!(this.backend instanceof WorkerBackend) || !timeout) return p;
    return new Promise<T>((resolve, reject) => {
      let t: ReturnType<typeof setTimeout> | undefined;
      const off = this.on('progress', () => arm());
      const offLog = this.on('log', () => arm());
      const done = () => { if (t) clearTimeout(t); off(); offLog(); };
      const kill = (why: string) => { done(); this.backend.dispose(); reject(new Error(why)); };
      const arm = () => { if (t) clearTimeout(t); t = setTimeout(() => kill(`mp-tikz-wasm: ${what} made no progress for ${timeout} ms; worker terminated`), timeout); };
      arm();
      p.then((r) => { done(); resolve(r); }, (e) => { done(); reject(e); });
      signal?.addEventListener('abort', () => kill('aborted'));
    });
  }
  /** Events from either backend: log records reach the console (or the `logger` option), raw lines the `log` option, then any listeners. */
  private handleEvent(event: string, data: unknown): void {
    if (event === 'record') (this.options.logger ?? consoleSink)(data as LogRecord);
    else if (event === 'log') this.options.log?.(data as string);
    this.emit(event, data);
  }
  /** A record from this side of the worker boundary (a failed call, the watchdog), subject to the same level. */
  private hostRecord(level: 'error' | 'warn' | 'info', message: string): void {
    if (LOG_LEVELS.indexOf(level) > LOG_LEVELS.indexOf(this.logLevel)) return;
    this.handleEvent('record', { level, source: 'host', message, time: Math.round((now() - this.t0) * 10) / 10 } satisfies LogRecord);
  }
  private failing<T>(p: Promise<T>, what: string): Promise<T> {
    return p.catch((e) => { this.hostRecord('error', `${what} failed: ${e?.message ?? e}`); throw e; });
  }
  /** How much reaches the console (see `MetaPostOptions.logLevel`); can be changed at any time, also mid-run. */
  get logLevel(): LogLevel { return this.options.logLevel ?? DEFAULT_LOG_LEVEL; }
  set logLevel(level: LogLevel) {
    if (!isLogLevel(level)) throw new Error(`mp-tikz-wasm: unknown logLevel "${level}" (silent, error, warn, info, debug, trace)`);
    this.options.logLevel = level;
    this.backend.setLogLevel(level);
  }
  /** Compile MetaPost source. Calls are serialised on this instance. */
  run(source: string, options: RunOptions = {}): Promise<RunResult> {
    const task = () => this.failing(this.watchdog(this.backend.run(source, options), 'run', options.signal), 'run');
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => undefined);
    return next;
  }
  /** Typeset a whole LaTeX/TikZ (or plain TeX) document to one SVG per page. */
  latex(source: string, options: LatexRunOptions = {}): Promise<LatexResult> {
    const task = () => this.failing(this.watchdog(this.backend.latex(source, options), 'latex'), 'latex');
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => undefined);
    return next;
  }
  /**
   * BibTeX on the .aux a latex() run wrote (`files: result.artifacts`, plus the .bib databases):
   * doc.bbl and doc.blg come back in `artifacts`, for the next latex() run. TeX Live's styles
   * are in the `latex-doc` bundle. Serialised with run() and latex() on this instance.
   */
  bibtex(options: BibtexOptions = {}): Promise<ToolResult> { return this.serialise(() => this.failing(this.watchdog(this.backend.bibtex(options), 'bibtex'), 'bibtex')); }
  /** makeindex on the .idx a latex() run wrote: doc.ind and doc.ilg come back in `artifacts`. */
  makeindex(options: MakeindexOptions = {}): Promise<ToolResult> { return this.serialise(() => this.failing(this.watchdog(this.backend.makeindex(options), 'makeindex'), 'makeindex')); }
  /**
   * dvips on a DVI file: its PostScript, the whole document
   * or one page (`page`). For one page of a DVI still being written, pass DviPages' pageDvi(n)
   * with `page: n`. Serialised with run() and latex() on this instance.
   */
  dvips(options: DvipsOptions): Promise<DvipsResult> { return this.serialise(() => this.failing(this.watchdog(this.backend.dvips(options), 'dvips'), 'dvips')); }
  /**
   * PostScript to PDF, as ps2pdf, the same bytes every time and every font embedded by default (docs/08).
   * Runs on the Ghostscript module with pdfwrite in ghostscript-pdf/ (the pinned lean-pdf build;
   * `ghostscriptPdfBaseUrl`, `modules.ghostscriptPdf`), loaded on the first call; without it, an
   * 'error' result says so.
   */
  ps2pdf(options: Ps2pdfOptions): Promise<Ps2pdfResult> { return this.serialise(() => this.failing(this.watchdog(this.backend.ps2pdf(options), 'ps2pdf'), 'ps2pdf')); }
  /**
   * Metafont (mf.wasm: mf-nowin, TeX Live 2025) with a command line, in a fresh module: a font's
   * sources in `files`, the base (plain Metafont with modes.mf) prebuilt or dumped on first use.
   * What it wrote (GF, TFM, transcript) comes back in `outputs`. Serialised with the other runs.
   */
  metafont(options: MetafontOptions): Promise<MetafontResult> { return this.serialise(() => this.failing(this.watchdog(this.backend.metafont(options), 'metafont'), 'metafont')); }
  /** GFtoPK (gftopk.wasm) on a GF file: its PK file. */
  gftopk(options: GftopkOptions): Promise<GftopkResult> { return this.serialise(() => this.failing(this.watchdog(this.backend.gftopk(options), 'gftopk'), 'gftopk')); }
  /**
   * A PK font from its Metafont sources, as TeX Live's mktexpk makes it (mode, dpi, bdpi and mag
   * as mktexpk's options), with its GF and TFM: the same bytes as mktexpk (scripts/golden-mf.mjs).
   */
  makePk(options: MakePkOptions): Promise<MakePkResult> { return this.serialise(() => this.failing(this.watchdog(this.backend.makePk(options), 'makePk'), 'makePk')); }
  private serialise<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => undefined);
    return next;
  }
  addFiles(files: Record<string, string | Uint8Array>): Promise<void> { return this.backend.addFiles(files); }
  /**
   * Take off this instance files that addFiles or a run's `files` put there, named as they were
   * given (all of them with no names). Passed files otherwise stay for the instance's lifetime:
   * a host typesetting several documents should remove one document's .aux, .toc, .bbl before
   * the next, or the next one reads them.
   */
  removeFiles(names?: string[]): Promise<void> { return this.backend.removeFiles(names); }
  preload(bundles: BundleName[]): Promise<void> { return this.backend.preload(bundles); }
  /** Fetch in parallel the files a first run of these kinds needs (see `MetaPostOptions.prefetch`). Resolves to the number fetched. */
  prefetch(kinds: PrefetchKind[]): Promise<number> { return this.backend.prefetch(kinds); }
  clearCache(): Promise<void> { return this.backend.clearCache(); }
  on(event: 'progress', fn: (e: ProgressEvent) => void): () => void;
  on(event: 'log', fn: (line: string) => void): () => void;
  on(event: 'record', fn: (r: LogRecord) => void): () => void;
  on(event: string, fn: Listener): () => void {
    let s = this.listeners.get(event); if (!s) { s = new Set(); this.listeners.set(event, s); }
    s.add(fn); return () => s!.delete(fn);
  }
  private emit(event: string, data: unknown) { this.listeners.get(event)?.forEach((f) => f(data)); }
  dispose(): void { this.backend.dispose(); }
}

function now(): number { return typeof performance !== 'undefined' ? performance.now() : Date.now(); }

/** A pool of independent instances for batch work (docs/10 §2.3). */
export class MetaPostPool {
  private idle: MetaPost[] = [];
  private waiters: ((mp: MetaPost) => void)[] = [];
  private constructor(private all: MetaPost[]) { this.idle = [...all]; }
  static async create(options: MetaPostOptions & { size?: number } = {}): Promise<MetaPostPool> {
    const size = options.size ?? (typeof navigator !== 'undefined' ? (navigator.hardwareConcurrency ?? 2) : 2);
    const all = await Promise.all(Array.from({ length: Math.max(1, size) }, () => MetaPost.create(options)));
    return new MetaPostPool(all);
  }
  private acquire(): Promise<MetaPost> {
    const mp = this.idle.pop();
    return mp ? Promise.resolve(mp) : new Promise((r) => this.waiters.push(r));
  }
  private release(mp: MetaPost) { const w = this.waiters.shift(); if (w) w(mp); else this.idle.push(mp); }
  async run(source: string, options?: RunOptions): Promise<RunResult> {
    const mp = await this.acquire();
    try { return await mp.run(source, options); } finally { this.release(mp); }
  }
  dispose() { for (const mp of this.all) mp.dispose(); }
}
