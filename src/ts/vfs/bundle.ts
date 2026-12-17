/**
 * bundle.ts — texmf bundles: manifest + files (docs/06 §3–§4).
 *
 * A bundle is a directory (or URL prefix) holding `manifest.json` and the
 * files themselves under `files/<relative path>`. The BundleSet merges any
 * number of bundles into one virtual texmf tree rooted at /texmf.
 *
 * Loading strategies:
 *   - Node:   files are read with fs.readFileSync on demand (always sync).
 *   - Worker: files are fetched with a synchronous XMLHttpRequest on demand.
 *   - Main thread: no sync I/O; everything reachable is prefetched with
 *     fetch() by `prefetchAll()` before the engine runs.
 */
import type { BundleManifest, BundleSpec } from '../types.js';
import { createLazyFile, mkdirp, type EmscriptenFS } from './lazyfs.js';
import { Logger, silentLogger, plural } from '../logger.js';

export interface BundleFile { bundle: string; path: string; size: number; sha?: string; url: string }

export interface BundleIO {
  /** async fetch of bytes */
  fetch(url: string): Promise<Uint8Array>;
  /** sync fetch of bytes, or undefined if this environment cannot do sync I/O */
  fetchSync?: (url: string) => Uint8Array;
  /** fetch + parse JSON */
  fetchJson(url: string): Promise<unknown>;
}

export const TEXMF_ROOT = '/texmf';

/**
 * The earliest time a directory of the installed tree carries, in ms: 1970-01-02T00:00:00Z.
 * MEMFS dates a directory when it is made and again whenever an entry is added, and this
 * tree is made afresh for every run, lazily, as it is read; so a directory's time differed
 * from run to run. fontconfig (xetex.wasm) trusts its cached scan of a directory only while
 * the directory's time is the one it recorded, which is min(time, SOURCE_DATE_EPOCH): no
 * cache ever matched, and every XeTeX run scanned every font again.
 *
 * So each directory's time is fixed by what it holds (dirTimeMs): the same entries, the same
 * time in every run, and a directory that gains an entry (a bundle added later) gets a new
 * time, so fontconfig scans it again and keeps its caches of the others. Whole seconds, and
 * all before 1970-01-15: older than any date a document is given.
 */
export const TREE_TIME_MS = 86_400_000;

/** A directory's time in the installed tree: TREE_TIME_MS plus up to 2^20 s from a hash (FNV-1a) of its sorted entry names. */
export function dirTimeMs(names: Iterable<string>): number {
  let h = 0x811c9dc5;
  for (const name of [...names].sort()) {
    for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 0x01000193) >>> 0;
    h = Math.imul(h ^ 0x2f, 0x01000193) >>> 0;   // a separator, so ['ab'] and ['a', 'b'] differ
  }
  return TREE_TIME_MS + (h & 0xfffff) * 1000;
}

const inWorker = typeof (globalThis as any).WorkerGlobalScope !== 'undefined' && typeof (globalThis as any).importScripts === 'function';
/** Inside a Worker, post a `fetching` progress event; the main thread's stall watchdog and status text listen for them. */
function fetchingEvent(name: string, current?: number, total?: number): void {
  if (!inWorker) return;
  try { (globalThis as any).postMessage({ event: 'progress', data: { phase: 'fetching', detail: name, current, total } }); } catch { /* ignore */ }
}

function joinUrl(base: string, rel: string): string {
  if (!base.endsWith('/')) base += '/';
  return base + rel;
}

export class BundleSet {
  readonly files = new Map<string, BundleFile>();     // relative texmf path -> file
  readonly byName = new Map<string, BundleFile[]>();   // basename -> files
  readonly manifests: { spec: BundleSpec; manifest: BundleManifest; base: string }[] = [];
  private cache = new Map<string, Uint8Array>();       // in-memory copy of fetched files
  private negative = new Set<string>();
  /** The files a first run of each kind touches (`bundles/hot.json`, written by scripts/make-hotlists.mjs). */
  hot: Record<string, string[]> = {};
  /** Where fetches are reported: prefetch summaries at info, on-demand loads at debug, every file at trace. */
  logger: Logger = silentLogger;

  constructor(private io: BundleIO) {}

  /** Load a manifest; `spec.manifestUrl` is the bundle directory/URL (containing manifest.json). */
  async add(spec: BundleSpec): Promise<void> {
    const base = spec.manifestUrl.replace(/\/manifest\.json$/, '');
    const manifest = (await this.io.fetchJson(joinUrl(base, 'manifest.json'))) as BundleManifest;
    this.addLoaded(spec, base, manifest);
  }
  private addLoaded(spec: BundleSpec, base: string, manifest: BundleManifest): void {
    this.manifests.push({ spec, manifest, base });
    // what was worked out from the old set of files goes: a bundle added after the first
    // install (preload()) was otherwise never seen, by a later run's tree or by MetaPost's own
    this.indexCache = undefined; this.lsRText = undefined; this.dirTimeCache = undefined; this.negative.clear();
    const blobBase = spec.blobBaseUrl ?? joinUrl(base, 'files');
    for (const [path, info] of Object.entries(manifest.files)) {
      if (this.files.has(path)) continue;      // first bundle wins
      // The file's hash in its URL: a rebuilt file gets a new URL, so an HTTP cache can
      // never hand back a stale copy (a server that sends no Cache-Control lets the
      // browser reuse files heuristically; a new font with an old font map then drew
      // nothing), and an unchanged one may be cached for good.
      const url = joinUrl(blobBase, path) + (info.sha ? `?v=${info.sha}` : '');
      const f: BundleFile = { bundle: manifest.name, path, size: info.size, sha: info.sha, url };
      this.files.set(path, f);
      const name = path.slice(path.lastIndexOf('/') + 1);
      const list = this.byName.get(name);
      if (list) list.push(f); else this.byName.set(name, [f]);
    }
  }

  /** Add several bundles: the manifests are fetched in parallel, then merged in the given order (first bundle wins). */
  async addAll(specs: BundleSpec[]): Promise<void> {
    const manifests = await Promise.all(specs.map(async (spec) => {
      const base = spec.manifestUrl.replace(/\/manifest\.json$/, '');
      return { spec, base, manifest: (await this.io.fetchJson(joinUrl(base, 'manifest.json'))) as BundleManifest };
    }));
    for (const m of manifests) this.addLoaded(m.spec, m.base, m.manifest);
  }

  /** Load the hot lists; optional, so a missing file is not an error. */
  async loadHot(url: string): Promise<void> {
    try {
      const h = (await this.io.fetchJson(url)) as { kinds?: Record<string, string[]> } | null;
      if (h && h.kinds) this.hot = h.kinds;
    } catch { /* no hot.json: prefetch() is a no-op */ }
  }

  /** Fetch, in parallel, every file the hot lists name for these kinds that is not in memory yet. Returns how many. */
  async prefetchHot(kinds: string[], concurrency = 16): Promise<number> {
    const paths = new Set<string>();
    for (const k of kinds) for (const p of this.hot[k] ?? []) paths.add(p);
    const wanted: BundleFile[] = [];
    for (const p of paths) { const f = this.files.get(p); if (f && !this.cache.has(f.path)) wanted.push(f); }
    let i = 0, done = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, wanted.length) }, async () => {
      while (i < wanted.length) {
        const f = wanted[i++];
        try { await this.fetchAsync(f); } catch (e) { this.logger.warn('bundle', `prefetch ${f.path}: ${(e as Error)?.message ?? e}`); }   // the run reports it too
        fetchingEvent(f.path.slice(f.path.lastIndexOf('/') + 1), ++done, wanted.length);
      }
    }));
    this.logger.info('bundle', `prefetch ${kinds.join(', ')}: ${wanted.length ? `${plural(wanted.length, 'file')} fetched` : 'nothing to fetch'}`);
    return wanted.length;
  }

  /** Every manifest's `eager` list, fetched into memory. */
  async prefetchEager(): Promise<void> {
    const wanted: BundleFile[] = [];
    for (const { manifest } of this.manifests) for (const p of manifest.eager ?? []) { const f = this.files.get(p); if (f) wanted.push(f); }
    await Promise.all(wanted.map((f) => this.fetchAsync(f)));
  }

  /** Fetch every file in the set (for environments without sync I/O). */
  async prefetchAll(filter?: (f: BundleFile) => boolean): Promise<void> {
    const wanted = [...this.files.values()].filter((f) => !this.cache.has(f.path) && (!filter || filter(f)));
    // modest concurrency
    let i = 0;
    const workers = Array.from({ length: 8 }, async () => {
      while (i < wanted.length) { const f = wanted[i++]; await this.fetchAsync(f); }
    });
    await Promise.all(workers);
  }

  async fetchAsync(f: BundleFile): Promise<Uint8Array> {
    const hit = this.cache.get(f.path);
    if (hit) return hit;
    const data = await this.io.fetch(f.url);
    this.cache.set(f.path, data);
    this.logger.trace('bundle', `fetched ${f.path} (${data.length} bytes)`);
    return data;
  }

  /** Synchronous bytes for a file: from memory, else via fetchSync. Throws if impossible. */
  fetchSyncFile(f: BundleFile): Uint8Array {
    const hit = this.cache.get(f.path);
    if (hit) return hit;
    if (!this.io.fetchSync) throw new Error(`mp-tikz-wasm: ${f.path} was not prefetched and this environment cannot load files synchronously (run in a Worker, or call preload())`);
    let data: Uint8Array;
    try { data = this.io.fetchSync(f.url); } catch (e) { this.logger.error('bundle', `${f.path}: ${(e as Error)?.message ?? e}`); throw e; }
    this.cache.set(f.path, data);
    this.logger.debug('bundle', `loaded ${f.path} (${data.length} bytes)`);   // a sync XHR in the Worker, a disk read in Node
    return data;
  }

  get canFetchSync(): boolean { return !!this.io.fetchSync; }
  has(path: string): boolean { return this.cache.has(path); }

  /**
   * Materialise the tree in the Emscripten FS under /texmf, plus an ls-R
   * database so kpathsea never has to walk directories. Directories are
   * created on demand: the root gets a lookup hook that creates a child
   * directory or a lazy file the first time anything asks for it, so a run
   * pays for the handful of files it touches, not for the whole tree
   * (installing every node eagerly cost ~60 ms per TeX run).
   */
  install(FS: EmscriptenFS, root = TEXMF_ROOT): void {
    mkdirp(FS, root);
    // the index and the times are looked up when a directory is read, not when it was
    // installed: MetaPost's tree lives as long as the instance and sees bundles added later
    const fixTime = (path: string, rel: string) => { const t = this.dirTimes()(rel); FS.utime?.(path, t, t); };   // dirTimeMs
    const lazyDir = (dirPath: string, rel: string) => {
      fixTime(dirPath, rel);
      const node = FS.lookupPath(dirPath).node;
      const origOps = node.node_ops;
      const materialised = new Set<string>();
      const create = (name: string): boolean => {
        if (materialised.has(name)) return false;
        materialised.add(name);
        const childRel = rel ? `${rel}/${name}` : name;
        const full = `${dirPath}/${name}`;
        if (this.index().dirs.has(childRel)) { FS.mkdir(full); fixTime(dirPath, rel); lazyDir(full, childRel); return true; }
        const f = this.files.get(childRel);
        if (!f) return false;
        const data = this.cache.get(childRel);
        if (data) FS.writeFile(full, data); else createLazyFile(FS, full, f.size, () => this.fetchSyncFile(f));
        fixTime(dirPath, rel);
        return true;
      };
      node.node_ops = {
        ...origOps,
        lookup: (parent: any, name: string) => {
          if (this.index().dirs.get(rel)?.has(name) && create(name)) return FS.lookupNode(parent, name);
          return origOps.lookup(parent, name);
        },
        readdir: (n: any) => { for (const name of this.index().dirs.get(rel) ?? []) create(name); return origOps.readdir(n); },
      };
    };
    lazyDir(root, '');
    FS.writeFile(`${root}/ls-R`, this.lsRText ??= this.lsR());
    fixTime(root, '');
  }

  private lsRText?: string;
  private indexCache?: { dirs: Map<string, Set<string>> };
  private dirTimeCache?: Map<string, number>;
  /** directory (relative) -> its time in the installed tree, dirTimeMs of its entries, worked out once */
  private dirTimes(): (rel: string) => number {
    const index = this.index();
    const cache = (this.dirTimeCache ??= new Map());
    return (rel) => {
      let t = cache.get(rel);
      if (t === undefined) cache.set(rel, t = dirTimeMs(index.dirs.get(rel) ?? []));
      return t;
    };
  }
  /** directory -> immediate children, for the on-demand tree */
  private index(): { dirs: Map<string, Set<string>> } {
    if (this.indexCache) return this.indexCache;
    const dirs = new Map<string, Set<string>>();
    const ensure = (d: string) => { let s = dirs.get(d); if (!s) { s = new Set(); dirs.set(d, s); } return s; };
    ensure('');
    for (const path of this.files.keys()) {
      const parts = path.split('/');
      let d = '';
      for (let i = 0; i < parts.length - 1; i++) { ensure(d).add(parts[i]); d = d ? `${d}/${parts[i]}` : parts[i]; ensure(d); }
      ensure(d).add(parts[parts.length - 1]);
    }
    for (const { manifest } of this.manifests) for (const d of manifest.dirs ?? []) { const parts = d.split('/'); let p = ''; for (const x of parts) { ensure(p).add(x); p = p ? `${p}/${x}` : x; ensure(p); } }
    return (this.indexCache = { dirs });
  }

  /** kpathsea ls-R database text for the merged tree. */
  lsR(): string {
    const dirs = new Map<string, string[]>();
    const ensure = (d: string) => { let l = dirs.get(d); if (!l) { l = []; dirs.set(d, l); } return l; };
    ensure('.');
    for (const path of this.files.keys()) {
      const parts = path.split('/');
      let d = '.';
      for (let i = 0; i < parts.length - 1; i++) {
        const sub = parts[i];
        const list = ensure(d);
        if (!list.includes(sub)) list.push(sub);
        d = d + '/' + sub;
        ensure(d);
      }
      ensure(d).push(parts[parts.length - 1]);
    }
    let out = '% ls-R -- filename database for kpathsea; do not change this line.\n';
    for (const d of [...dirs.keys()].sort()) {
      out += `\n${d}:\n`;
      for (const e of dirs.get(d)!.sort()) out += e + '\n';
    }
    return out;
  }

  /** Find bundle files by bare name (e.g. "cmr10.tfm"), optionally restricted to a directory prefix. */
  lookup(name: string, prefixes?: string[]): BundleFile | undefined {
    const list = this.byName.get(name);
    if (!list) return undefined;
    if (!prefixes) return list[0];
    for (const p of prefixes) { const f = list.find((x) => x.path.startsWith(p)); if (f) return f; }
    return undefined;
  }

  noteMiss(key: string): void { this.negative.add(key); }
  isMiss(key: string): boolean { return this.negative.has(key); }
}

/** Browser I/O: fetch() plus a synchronous XHR that only works inside a Worker. */
export function browserIO(): BundleIO {
  const io: BundleIO = {
    async fetch(url) { const r = await fetch(url); if (!r.ok) throw new Error(`fetch ${url}: ${r.status}`); return new Uint8Array(await r.arrayBuffer()); },
    // manifests and hot lists name the current files: always revalidated (a 304 when unchanged)
    async fetchJson(url) { const r = await fetch(url, { cache: 'no-cache' }); if (!r.ok) throw new Error(`fetch ${url}: ${r.status}`); return r.json(); },
  };
  if (inWorker && typeof XMLHttpRequest !== 'undefined') {
    io.fetchSync = (url) => {
      fetchingEvent(url.slice(url.lastIndexOf('/') + 1));   // the stall watchdog sees a slow host at work
      const xhr = new XMLHttpRequest();
      xhr.open('GET', url, false);
      xhr.responseType = 'arraybuffer';
      xhr.send(null);
      if (xhr.status < 200 || xhr.status >= 300) throw new Error(`sync fetch ${url}: ${xhr.status}`);
      return new Uint8Array(xhr.response as ArrayBuffer);
    };
  }
  return io;
}
