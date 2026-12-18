// golden-dvips-prepare.mjs — the gate of dvips.wasm's split entry points, tf_dvips_prepare and
// tf_dvips_finish (patches/dvips/0001-prepare-finish-entry-points.patch; docs/08 §4.6 gives the
// host protocol). A host prepares one instance, snapshots its linear memory and stack pointer, and
// puts both back before every job; each job must then give what a fresh dvips gives.
//
// "split" is that protocol (class Split below, steps 1-5 of the docs). "fresh" is a new instance
// running main() on the whole command line: prepare's argv followed by finish's argv[1..]. Every
// comparison is of the exit status, the terminal output (stdout and stderr) and the PostScript.
// Two set-ups: (T) TeX Live's own tree on NODEFS, argv[0] TeX Live's dvips, as golden-dvips gate 1
// (its 4 MB ls-R and 5.5 MB psfonts.map); (B) the bundles on MEMFS, as dvips() runs (gate 1b): the
// split instance is the one dvips() sets up, captured through modules.dvips.
//
//   G1  every page of every test/golden/dvips case and the whole document, from one snapshot (T, B)
//   G2  the pages forwards, backwards and shuffled, from one snapshot (T)
//   G3  a failing job, then a good one: a missing DVI, a truncated DVI, a corrupt PK font, a
//       refused option, and one that fails mid-run, a truncated Type 1 font that writet1 gives up
//       on while downloading it, after the prologue (its partial PostScript is checked against
//       fresh main's and native dvips's; this is what finish's fflush is for). The failure
//       matches fresh main's (status, output, partial PostScript); after
//       it: the stack pointer is back, the runtime neither exited nor aborted (no onExit, no quit,
//       nothing thrown), FS.cwd() is unchanged, stdin/stdout/stderr are open; leftover descriptors
//       are listed and closed (step 5); the good job matches fresh main.
//   G4  session options given to prepare: -D 300 -mode cx; -D 1200; -t a4 -q -h mpwhead.pro -Ppdf
//   G5  refusals (status 64): every non-per-job option in finish; -p, -pp, -l, -o, a file name in
//       prepare; standard output (-o -); standard input (prepare's interactive --, finish in filter
//       mode without a DVI name); TEXMFLOG set (prepare closes kpathsea's log, leaves descriptors
//       0-2 only and the instance unprepared); -o in finish when prepare read config.$PRINTER (and
//       without -o the job matches fresh main); finish before prepare; prepare twice
//   G6  snapshot safety: descriptors 0-2 only after prepare and after every job; the stack pointer
//       back at its base after every call; memory grown after the snapshot, then put back, with and
//       without zeroing the grown part; the leftover output files in MEMFS (B)
//   G7  the restore skipped: the guard answers 64; the no-guard build (DVIPS_MUTANT=no-guard,
//       build/dvips/mutant) gives a job that differs from fresh main
//   G8  TeXforge's case: fonts added after prepare in folders that did not exist then, under
//       TEXMFHOME (no ls-R: a PK, a TFM, a VF) and under TEXMFVAR (a PK, where generated PKs
//       land); before they exist split and fresh both miss them; after, both find them
//   G9  milliseconds per job, fresh against restore + finish; the restore alone; the snapshot's size
//   G10 main() unchanged: the shipped dvips.wasm (build/dvips/old, ada80dd7) and this one, through
//       callMain, on every case and page and on error cases: the same status, output and bytes
//
//   node scripts/golden-dvips-prepare.mjs [--mutant=no-restore|no-restore-unguarded|no-fflush] [case...]
// With a mutant the gate must FAIL: no-restore skips the restore between jobs, and
// no-restore-unguarded does that with the no-guard build; no-fflush runs everything on the build
// whose finish does not fflush after a job (DVIPS_MUTANT=no-fflush, build/dvips/mutant-fflush).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const REPO = path.resolve(new URL('..', import.meta.url).pathname);
const CASES = path.join(REPO, 'test/golden/dvips');
const OUT = path.join(REPO, 'test/golden/_out/dvips-prepare');
const EPOCH = '1735689600';
const mutant = (process.argv.find((a) => a.startsWith('--mutant=')) ?? '').slice('--mutant='.length);
if (mutant && !['no-restore', 'no-restore-unguarded', 'no-fflush'].includes(mutant)) { console.error(`error: unknown --mutant=${mutant}`); process.exit(2); }
const only = process.argv.slice(2).filter((a) => !a.startsWith('--'));

const TLROOT = path.resolve(execFileSync('kpsewhich', ['-var-value', 'SELFAUTOPARENT'], { encoding: 'utf8' }).trim());
const TLBIN = path.join(TLROOT, 'bin', fs.readdirSync(path.join(TLROOT, 'bin'))[0]);
const TLDVIPS = path.join(TLBIN, 'dvips');
const restoreMutant = mutant.startsWith('no-restore');
const NEW = path.join(REPO, mutant === 'no-fflush' ? 'build/dvips/mutant-fflush/dvips.mjs' : 'dist/dvips.mjs'), OLD = path.join(REPO, 'build/dvips/old/dvips.mjs'), MUT = path.join(REPO, 'build/dvips/mutant/dvips.mjs');
for (const f of [NEW, OLD, MUT, path.join(REPO, 'dist/index.js'), path.join(REPO, 'dist/dvi-pages.js')])
  if (!fs.existsSync(f)) { console.error(`error: ${f} is missing (scripts/build-dvips-wasm.sh; DVIPS_MUTANT=no-guard or no-fflush for the mutants; build/dvips/old holds the shipped dvips.{mjs,wasm})`); process.exit(2); }
const { DviPages } = await import(path.join(REPO, 'dist/dvi-pages.js'));
const { MetaPost, DEFAULT_BUNDLES } = await import(path.join(REPO, 'dist/index.js'));

const tlEnv = (dir) => ({ PATH: `${TLBIN}:/usr/bin:/bin`, HOME: path.join(dir, 'home'), SOURCE_DATE_EPOCH: EPOCH, FORCE_SOURCE_DATE: '1' });
function run(cmd, args, cwd, env) { const r = spawnSync(cmd, args, { cwd, env, encoding: 'latin1', maxBuffer: 1 << 28 }); return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') }; }
const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f) : null);
const same = (a, b) => (a === null && b === null) || (!!a && !!b && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0);
const noCmd = (b) => (b ? Buffer.from(b).toString('latin1').replace(/^%DVIPSCommandLine:.*\n(?:%\+.*\n)*/m, '') : null);
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : NaN; };
const now = () => performance.now();

// ---- modules ------------------------------------------------------------------------------
async function loadFactory(mjs) {
  return { f: (await import(mjs)).default, wasm: await WebAssembly.compile(fs.readFileSync(mjs.replace(/\.mjs$/, '.wasm'))), mjs };
}
const NEWF = await loadFactory(NEW), OLDF = await loadFactory(OLD), MUTF = await loadFactory(MUT);

// A module instance. cfg: { env, program, setup(M) }. io records the terminal and the runtime's exits.
async function instance(fac, cfg, extra = {}) {
  const io = { lines: [], exits: 0, quits: 0 };
  const M = await fac.f({
    noInitialRun: true, thisProgram: cfg.program,
    print: (s) => io.lines.push(s), printErr: (s) => io.lines.push(s),
    preRun: [(m) => { Object.assign(m.ENV, cfg.env); }],
    onExit: () => { io.exits++; },
    quit: (status, toThrow) => { io.quits++; throw toThrow; },
    instantiateWasm: (imports, receive) => { WebAssembly.instantiate(fac.wasm, imports).then((inst) => receive(inst, fac.wasm)); return {}; },
    ...extra,
  });
  cfg.setup?.(M);
  return { M, io };
}

// main() in a fresh instance: what a dvips command does
async function freshMain(fac, cfg, args, outFile) {
  const t0 = now();
  const { M, io } = await instance(fac, cfg);
  let code; const saved = process.exitCode;
  try { code = M.callMain([...args]); } catch (e) { if (e?.name === 'ExitStatus') code = e.status; else throw e; } finally { process.exitCode = saved; }
  const ms = now() - t0;
  return { code, term: io.lines.join('\n'), out: outFile ? takeFile(cfg, M, outFile) : null, ms };
}
// read a job's output file and remove it, so that the other side writes it afresh
// (through the instance's FS when it lives on: Emscripten caches the nodes it has looked up)
function takeFile(cfg, M, name, keep = false) {
  if (cfg.hostDir && !keep) { const f = path.join(cfg.hostDir, name); const b = read(f); fs.rmSync(f, { force: true }); return b; }
  const p = path.posix.join(M.FS.cwd(), name);
  try { const b = Buffer.from(M.FS.readFile(p, { encoding: 'binary' })); M.FS.unlink(p); return b; } catch { return null; }
}

// ---- the host protocol (docs/08 §4.6: steps 1-5) -------------------------------------------
class Split {
  static async create(fac, cfg, captured) {
    const s = new Split();
    s.fac = fac; s.cfg = cfg;
    Object.assign(s, captured ?? await instance(fac, cfg));     // 1. an instance with its ENV and files
    s.sp0 = s.M.stackSave();
    s.restores = 0; s.grown = 0;
    return s;
  }
  // argv on the stack, as callMain puts it; reports the stack pointer as the export left it
  call(fn, args) {
    const M = this.M, sp = M.stackSave();
    const ptrs = args.map((a) => { const b = Buffer.from(`${a}\0`, 'utf8'); const p = M.stackAlloc(b.length); M.HEAPU8.set(b, p); return p; });
    const argv = M.stackAlloc(4 * (args.length + 1));
    const dv = new DataView(M.HEAPU8.buffer);
    ptrs.forEach((p, i) => dv.setUint32(argv + 4 * i, p, true)); dv.setUint32(argv + 4 * args.length, 0, true);
    const spCall = M.stackSave();
    let code, threw = null;
    try { code = M[`_${fn}`](args.length, argv); } catch (e) { threw = e; }
    const spBack = M.stackSave() === spCall;
    M.stackRestore(sp);
    return { code, threw, spBack };
  }
  prepare(args) {
    this.io.lines.length = 0;
    const r = this.call('tf_dvips_prepare', args);                // 2. prepare
    this.snap = this.M.HEAPU8.slice();                            // 3. the snapshot: memory, stack pointer
    this.snapSp = this.M.stackSave();
    return { ...r, term: this.io.lines.join('\n'), fds: this.fds() };
  }
  restore({ zero = true } = {}) {                                  // 4. put both back
    const h = this.M.HEAPU8;
    if (h.length > this.snap.length) { this.grown = Math.max(this.grown, h.length - this.snap.length); if (zero) h.fill(0, this.snap.length); }
    h.set(this.snap);
    this.M.stackRestore(this.snapSp);
    this.restores++;
  }
  fds() { return this.M.FS.streams.filter(Boolean).map((s) => s.fd); }
  sweep() {                                                        // 5. close what a job left open
    const closed = [];
    for (const s of this.M.FS.streams) if (s && s.fd > 2) { closed.push(`${s.fd} ${s.path}`); this.M.FS.close(s); }
    return closed;
  }
  finish(args, outFile, { restore = true, zero = true } = {}) {
    const skip = !restore || (restoreMutant && this.restores > 0); // the mutant skips every restore but the first
    const t0 = now();
    if (!skip) this.restore({ zero });
    const tr = now() - t0;
    this.io.lines.length = 0;
    const exits = this.io.exits, quits = this.io.quits, cwd = this.M.FS.cwd();
    const r = this.call('tf_dvips_finish', args);
    const ms = now() - t0;
    const left = this.fds().filter((fd) => fd > 2);
    const leftNames = this.sweep();
    return {
      ...r, ms, restoreMs: tr, term: this.io.lines.join('\n'), out: outFile ? takeFile(this.cfg, this.M, outFile, true) : null,
      left, leftNames, stdio: [0, 1, 2].every((fd) => this.M.FS.streams[fd]),
      exited: this.io.exits !== exits || this.io.quits !== quits, cwdSame: this.M.FS.cwd() === cwd, spBase: this.M.stackSave() === this.sp0,
    };
  }
}

// ---- checks -------------------------------------------------------------------------------
let failed = 0, passed = 0;
const fails = [];
function check(ok, what) { if (ok) passed++; else { failed++; fails.push(what); console.log(`  FAIL ${what}`); } }
function firstDiff(a, b) {
  const x = a.split('\n'), y = b.split('\n');
  for (let i = 0; i < Math.max(x.length, y.length); i++) if (x[i] !== y[i]) return `line ${i + 1}: split ${JSON.stringify(x[i])} / fresh ${JSON.stringify(y[i])}`;
  return '';
}
// a split job against fresh main
function compare(tag, s, f) {
  check(!s.threw, `${tag}: finish threw ${s.threw}`);
  check(s.code === f.code, `${tag}: status split ${s.code}, fresh ${f.code}`);
  check(s.term === f.term, `${tag}: terminal output differs (${firstDiff(s.term, f.term)})`);
  check(same(s.out, f.out), `${tag}: PostScript differs (split ${s.out?.length ?? 'none'} bytes, fresh ${f.out?.length ?? 'none'})`);
  check(s.spBack && s.spBase, `${tag}: the stack pointer is not back at its base`);
  check(!s.exited && s.stdio && s.cwdSame, `${tag}: the runtime exited (onExit/quit), a standard stream was closed, or FS.cwd() moved`);
}

// (T): TeX Live's tree and a case directory on NODEFS, argv[0] TeX Live's dvips
function cfgT(dir, env = {}, mounts = []) {
  return {
    program: TLDVIPS, hostDir: dir,
    env: { HOME: path.join(dir, 'home'), SOURCE_DATE_EPOCH: EPOCH, FORCE_SOURCE_DATE: '1', ...env },
    setup: (M) => {
      const mkdirs = (d) => { let cur = ''; for (const p of d.split('/').filter(Boolean)) { cur += `/${p}`; try { M.FS.mkdir(cur); } catch { /* exists */ } } };
      for (const [host, at] of [[TLROOT, TLROOT], [dir, dir], ...mounts]) { mkdirs(at); M.FS.mount(M.NODEFS, { root: host }, at); }
      M.FS.chdir(dir);
    },
  };
}
const pageArgs = (n, o) => (n ? ['-p', `=${n}`, '-l', `=${n}`, '-o', o, 'doc.dvi'] : ['-o', o, 'doc.dvi']);
const jobName = (n) => (n ? `p${n}.ps` : 'doc.ps');

// ---- the corpus: TeX Live's latex, three passes, as golden-dvips -------------------------
const files = fs.readdirSync(CASES).filter((f) => f.endsWith('.tex') && (!only.length || only.some((o) => f.includes(o)))).sort();
const assets = fs.readdirSync(CASES).filter((f) => !f.endsWith('.tex'));
fs.rmSync(OUT, { recursive: true, force: true });
const corpus = [];
for (const file of files) {
  const name = path.basename(file, '.tex'), dir = path.join(OUT, name);
  fs.mkdirSync(path.join(dir, 'home'), { recursive: true });
  fs.copyFileSync(path.join(CASES, file), path.join(dir, 'doc.tex'));
  for (const a of assets) fs.copyFileSync(path.join(CASES, a), path.join(dir, a));
  for (let i = 0; i < 3; i++) run('latex', ['-interaction=nonstopmode', 'doc.tex'], dir, tlEnv(dir));
  const dvi = read(path.join(dir, 'doc.dvi'));
  if (!dvi) { check(false, `${name}: latex wrote no DVI`); continue; }
  const dp = new DviPages(); dp.push(dvi);
  corpus.push({ name, dir, dvi, pages: dp.pageCount });
}
console.log(`corpus: ${corpus.map((c) => `${c.name} (${c.pages} p.)`).join(', ')}${mutant ? `; MUTANT ${mutant}` : ''}`);
const timing = { T: { fresh: [], split: [], restore: [], snap: [] }, B: { fresh: [], split: [], restore: [], snap: [] } };
const fac = mutant === 'no-restore-unguarded' ? MUTF : NEWF;

// ---- G1, G2, G6 (T) -----------------------------------------------------------------------
const freshCache = new Map();
async function freshT(c, n) {
  const k = `${c.name}/${n}`;
  if (!freshCache.has(k)) { const f = await freshMain(NEWF, cfgT(c.dir), pageArgs(n, jobName(n)), jobName(n)); timing.T.fresh.push(f.ms); freshCache.set(k, f); }
  return freshCache.get(k);
}
const g6 = { prepared: [], afterJob: new Set(), grew: 0 };
const tStats = [];
for (const c of corpus) {
  console.log(`G1/G2 (T) ${c.name}`);
  const s = await Split.create(fac, cfgT(c.dir));
  const p = s.prepare([TLDVIPS]);
  check(p.code === 0 && !p.threw && p.spBack, `${c.name}: prepare returned ${p.code}${p.threw ? `, threw ${p.threw}` : ''}: ${p.term}`);
  check(p.term === '', `${c.name}: prepare printed ${JSON.stringify(p.term)}`);
  g6.prepared.push(p.fds.join(','));
  check(p.fds.join(',') === '0,1,2', `G6 ${c.name}: descriptors after prepare: ${p.fds.join(',')}`);
  timing.T.snap.push(s.snap.length);
  const order = [0, ...Array.from({ length: c.pages }, (_, i) => i + 1)];
  let seed = 7; const shuffled = [...order].sort(() => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) - 0.5);
  for (const [label, seq] of [['forwards', order], ['backwards', [...order].reverse()], ['shuffled', shuffled]]) {
    for (const n of seq) {
      const f = await freshT(c, n);
      const r = s.finish([TLDVIPS, ...pageArgs(n, jobName(n))], jobName(n));
      if (label === 'forwards') { timing.T.split.push(r.ms); timing.T.restore.push(r.restoreMs); tStats.push(`${c.name.slice(0, 2)}/${n || 'all'} ${r.code} ${r.out?.length ?? '-'}B ${r.ms.toFixed(1)}/${f.ms.toFixed(0)}ms`); }
      compare(`G${label === 'forwards' ? 1 : 2} (T) ${c.name} ${n ? `page ${n}` : 'whole'} (${label})`, r, f);
      if (r.code === 0) for (const x of r.leftNames) g6.afterJob.add(`${c.name}: ${x}`);
      check(r.code !== 0 || !r.left.length, `G6 (T) ${c.name} ${n ? `page ${n}` : 'whole'}: descriptors left after a successful job: ${r.leftNames.join('; ')}`);
    }
  }
  g6.grew = Math.max(g6.grew, s.grown);
}

if (tStats.length) console.log(`  G1 (T) jobs (case/page status bytes split/fresh time): ${tStats.join('; ')}`);

// ---- G6: memory grown after the snapshot, then put back -------------------------------------
if (corpus.length && !restoreMutant) {
  const c = corpus.find((x) => x.name.includes('05')) ?? corpus[0];
  const s = await Split.create(NEWF, cfgT(c.dir));
  s.prepare([TLDVIPS]);
  const f = await freshT(c, 1);
  for (const zero of [true, false]) {
    s.restore();
    const before = s.M.HEAPU8.length;
    const big = s.M._malloc(96 << 20);                       // grows memory well past the snapshot
    check(big !== 0 && s.M.HEAPU8.length > s.snap.length, 'G6 growth: memory is not larger than the snapshot');
    const r = s.finish([TLDVIPS, ...pageArgs(1, jobName(1))], jobName(1), { zero });
    compare(`G6 growth ${zero ? 'zeroed' : 'not zeroed'} (memory ${before} -> ${s.M.HEAPU8.length} bytes, snapshot ${s.snap.length})`, r, f);
  }
  console.log(`G6: memory a corpus job grew past the snapshot: ${g6.grew} bytes; forced growth: 96 MB`);
}

// ---- G3 failures, G5 refusals, G4 session options, G7 mutants (T) --------------------------
if (corpus.length && !restoreMutant) {
  const c = corpus.find((x) => x.pages > 1) ?? corpus[0];
  const half = c.dvi.subarray(0, c.dvi.length >> 1);
  fs.writeFileSync(path.join(c.dir, 'trunc.dvi'), half);
  const s = await Split.create(NEWF, cfgT(c.dir));
  s.prepare([TLDVIPS]);
  const good = await freshT(c, 1);
  const afterFailure = (tag, r) => {
    check(r.spBack && r.spBase, `G3 ${tag}: the stack pointer is not back at its base`);
    check(!r.exited && !r.threw, `G3 ${tag}: the runtime exited or threw (onExit/quit called: ${r.exited}; ${r.threw})`);
    check(r.cwdSame && r.stdio, `G3 ${tag}: FS.cwd() moved or a standard stream was closed`);
    console.log(`  G3 ${tag}: status ${r.code}; left open, then closed: ${r.leftNames.join('; ') || 'none'}`);
    compare(`G3 ${tag}, then page 1`, s.finish([TLDVIPS, ...pageArgs(1, jobName(1))], jobName(1)), good);
  };
  for (const [tag, args, out] of [
    ['missing DVI', ['-o', 'x.ps', 'nosuch.dvi'], 'x.ps'],
    ['truncated DVI', ['-o', 'trunc.ps', 'trunc.dvi'], 'trunc.ps'],
  ]) {
    const f = await freshMain(NEWF, cfgT(c.dir), args, out);
    const r = s.finish([TLDVIPS, ...args], out);
    compare(`G3 ${tag}`, r, f);
    check(f.code !== 0, `G3 ${tag}: fresh main did not fail (${f.code})`);
    afterFailure(tag, r);
  }
  // G5: refusals in finish, each followed by a good job
  const refused = [['-D', '300'], ['-mode', 'cx'], ['-Ppdf'], ['-u', 'x.map'], ['-T', 'a4'], ['-t', 'a4'], ['-Z'], ['-h', 'mpwhead.pro'], ['-q'],
    ['-x', '1000'], ['-R0'], ['-landscaperotate'], ['-v'], ['-?'], ['--'], ['-E'], ['-i'], ['-f'], ['-M'], ['-n', '1'], ['-r'], ['-c', '2']];
  for (const opt of refused) {
    const r = s.finish([TLDVIPS, ...opt, '-o', 'refused.ps', 'doc.dvi'], 'refused.ps');
    check(r.code === 64 && r.out === null && r.term.includes(opt[0]) && r.term.includes('tf_dvips_finish takes only'),
      `G5 finish ${opt.join(' ')}: status ${r.code}, ${r.out ? 'wrote PostScript' : 'nothing written'}, said ${JSON.stringify(r.term)}`);
    check(r.spBack && r.spBase && !r.exited && r.stdio, `G5 finish ${opt.join(' ')}: the instance is not intact`);
  }
  afterFailure('refused -D', s.finish([TLDVIPS, '-D', '300', '-o', 'refused.ps', 'doc.dvi'], 'refused.ps'));
  {
    const r = s.finish([TLDVIPS, '-o', '-', 'doc.dvi']);
    check(r.code === 64 && /standard output/.test(r.term), `G5 finish -o - (standard output): status ${r.code}, said ${JSON.stringify(r.term)}`);
  }
  // G5: per-job options and a file name refused in prepare; finish then refused (prepare failed)
  for (const opt of [['-p', '=1'], ['-pp', '1'], ['-l', '=1'], ['-o', 'x.ps'], ['doc.dvi']]) {
    const t = await Split.create(NEWF, cfgT(c.dir));
    const p = t.prepare([TLDVIPS, ...opt]);
    const r = t.finish([TLDVIPS, '-o', 'x.ps', 'doc.dvi'], 'x.ps');
    check(p.code === 64 && /belongs in tf_dvips_finish/.test(p.term) && r.code === 64 && /prepare failed/.test(r.term),
      `G5 prepare ${opt.join(' ')}: prepare ${p.code} (${JSON.stringify(p.term)}), finish ${r.code} (${JSON.stringify(r.term)})`);
  }
  // G5: standard input. prepare's interactive --; finish in filter mode with no DVI name
  {
    const t = await Split.create(NEWF, cfgT(c.dir));
    const p = t.prepare([TLDVIPS, '--']);
    check(p.code === 64 && /standard input/.test(p.term), `G5 stdin: prepare -- : status ${p.code}, said ${JSON.stringify(p.term)}`);
    console.log(`  G5 stdin: prepare --: status ${p.code}: ${p.term}`);
    const u = await Split.create(NEWF, cfgT(c.dir));
    const q = u.prepare([TLDVIPS, '-f']);
    const r1 = u.finish([TLDVIPS, '-o', 'f.ps'], 'f.ps');
    check(q.code === 0 && r1.code === 64 && /standard input/.test(r1.term) && r1.out === null, `G5 stdin: prepare -f, finish -o f.ps (no DVI): status ${r1.code}, said ${JSON.stringify(r1.term)}`);
    console.log(`  G5 stdin: prepare -f, finish -o f.ps with no DVI name: status ${r1.code}: ${r1.term}`);
    const r2 = u.finish([TLDVIPS]);
    check(r2.code === 64 && /standard output/.test(r2.term), `G5 prepare -f, finish with nothing (stdout first): status ${r2.code}, said ${JSON.stringify(r2.term)}`);
    // -f with a DVI name and -o FILE is a file job: it matches fresh main
    compare('G5 prepare -f, finish -o page1 with a DVI name', u.finish([TLDVIPS, ...pageArgs(1, jobName(1))], jobName(1)),
      await freshMain(NEWF, cfgT(c.dir), ['-f', ...pageArgs(1, jobName(1))], jobName(1)));
  }
  // G5: PRINTER. prepare reads config.$PRINTER; finish -o is refused, finish without -o matches fresh main
  {
    fs.mkdirSync(path.join(c.dir, 'cfg'), { recursive: true });
    fs.writeFileSync(path.join(c.dir, 'cfg', 'config.gate'), '% a printer configuration for the gate\nO 1in,1in\n');
    const cfg = cfgT(c.dir, { PRINTER: 'gate', TEXCONFIG: `${path.join(c.dir, 'cfg')}:` });
    const t = await Split.create(NEWF, cfg);
    check(t.prepare([TLDVIPS]).code === 0, 'G5 PRINTER: prepare failed');
    const r = t.finish([TLDVIPS, ...pageArgs(1, jobName(1))], jobName(1));
    check(r.code === 64 && /PRINTER/.test(r.term), `G5 PRINTER set, finish -o: status ${r.code}, said ${JSON.stringify(r.term)}`);
    const f = await freshMain(NEWF, cfg, ['doc.dvi'], 'doc.ps');
    compare('G5 PRINTER set, finish without -o', t.finish([TLDVIPS, 'doc.dvi'], 'doc.ps'), f);
    check(!same(f.out, (await freshMain(NEWF, cfgT(c.dir), ['doc.dvi'], 'doc.ps')).out), 'G5 PRINTER: config.gate made no difference (not read?)');
    const g = await freshMain(NEWF, cfg, pageArgs(1, jobName(1)), jobName(1));
    check(same(g.out, good.out), 'G5 PRINTER: fresh main with -o did read config.gate');
  }
  // G5: TEXMFLOG set. kpathsea opens its log at the first search and keeps it open: prepare closes
  // it and refuses, leaving the instance unprepared
  {
    const t = await Split.create(NEWF, cfgT(c.dir, { TEXMFLOG: path.join(c.dir, 'kpse.log') }));
    const p = t.prepare([TLDVIPS]);
    const r = t.finish([TLDVIPS, ...pageArgs(1, jobName(1))], jobName(1));
    check(p.code === 64 && /TEXMFLOG is set: unset it/.test(p.term) && p.fds.join(',') === '0,1,2' && p.spBack,
      `G5 TEXMFLOG set: prepare ${p.code}, descriptors ${p.fds.join(',')}, said ${JSON.stringify(p.term)}`);
    check(r.code === 64 && /prepare failed/.test(r.term) && r.out === null, `G5 TEXMFLOG set: finish ${r.code}, said ${JSON.stringify(r.term)}`);
    check(fs.existsSync(path.join(c.dir, 'kpse.log')), 'G5 TEXMFLOG set: kpathsea did not open the log (the case tests nothing)');
    console.log(`  G5 TEXMFLOG set: prepare status ${p.code}, descriptors ${p.fds.join(',')}: ${p.term}; then finish status ${r.code}: ${r.term}`);
  }
  // G5: order of calls
  {
    const t = await Split.create(NEWF, cfgT(c.dir));
    const r = t.call('tf_dvips_finish', [TLDVIPS, '-o', 'x.ps', 'doc.dvi']);
    check(r.code === 64 && /prepare first/.test(t.io.lines.join('\n')), `G5 finish before prepare: status ${r.code}`);
    t.io.lines.length = 0;
    check(t.prepare([TLDVIPS]).code === 0, 'G5: prepare after a refused finish failed');
    t.io.lines.length = 0;
    const q = t.call('tf_dvips_prepare', [TLDVIPS]);
    check(q.code === 64 && /once per instance/.test(t.io.lines.join('\n')), `G5 prepare twice: status ${q.code}`);
  }
  // G4: session options in prepare
  for (const opts of [['-D', '300', '-mode', 'cx'], ['-D', '1200'], ['-t', 'a4', '-q', '-h', 'mpwhead.pro', '-Ppdf']]) {
    for (const cc of corpus.filter((x) => /01|03|08/.test(x.name))) {
      const t = await Split.create(NEWF, cfgT(cc.dir));
      check(t.prepare([TLDVIPS, ...opts]).code === 0, `G4 ${opts.join(' ')}: prepare failed`);
      for (const n of [0, 1, cc.pages]) {
        const f = await freshMain(NEWF, cfgT(cc.dir), [...opts, ...pageArgs(n, jobName(n))], jobName(n));
        compare(`G4 ${opts.join(' ')} ${cc.name} ${n ? `page ${n}` : 'whole'}`, t.finish([TLDVIPS, ...pageArgs(n, jobName(n))], jobName(n)), f);
        if (!opts.includes('-q')) check(noCmd(f.out) !== noCmd((await freshT(cc, n)).out), `G4 ${opts.join(' ')} ${cc.name}: the options changed nothing`);
      }
    }
  }
  // G7: the restore skipped
  for (const [label, F, want] of [['the guard', NEWF, 'status 64'], ['no guard (build/dvips/mutant)', MUTF, 'differs from fresh main']]) {
    const t = await Split.create(F, cfgT(c.dir));
    t.prepare([TLDVIPS]);
    t.finish([TLDVIPS, ...pageArgs(1, jobName(1))], jobName(1));
    const n = Math.min(2, c.pages);
    const r = t.finish([TLDVIPS, ...pageArgs(n, jobName(n))], jobName(n), { restore: false });
    const f = await freshT(c, n);
    const differs = r.code !== f.code || r.term !== f.term || !same(r.out, f.out);
    const ok = F === NEWF ? r.code === 64 && /put back the snapshot/.test(r.term) : differs;
    check(ok, `G7 ${label}: expected ${want}; got status ${r.code}, ${same(r.out, f.out) ? 'the same' : 'different'} PostScript, said ${JSON.stringify(r.term.slice(0, 200))}`);
    console.log(`  G7 ${label}: status ${r.code} (fresh ${f.code}); PostScript ${r.out ? `${r.out.length} bytes, ${same(r.out, f.out) ? 'equal to' : 'different from'} fresh main's ${f.out?.length}` : 'none'}; ${firstDiff(r.term, f.term) || 'same terminal output'}`);
  }
}

// ---- G8: fonts added after prepare (and G3's corrupt PK) -------------------------------------
// TEXMFHOME and TEXMFVAR are folders of the gate with no ls-R; each font's folder is made only
// after prepare. gatepk and gatevar are bitmap fonts (cmr10 at 600 dpi, made by TeX Live's
// mf-nowin and gftopk), found by their PK; gateps is a PostScript font from a map file prepare
// reads (-u +gate.map), found by its TFM (missing, dvips says it uses cmr10.tfm instead); gatevf
// is a virtual font (a copy of Times's ptmr7t), found by its VF.
if (!restoreMutant) {
  console.log('G8 fonts added after prepare');
  const g = path.join(OUT, 'g8'), texd = path.join(OUT, 'g8-tex'), mfd = path.join(OUT, 'g8-mf');
  for (const d of [g, texd, mfd, path.join(g, 'home'), path.join(g, 'tree/home'), path.join(g, 'tree/var')]) fs.mkdirSync(d, { recursive: true });
  run('mf-nowin', ['\\mode:=ljfour; mag:=1; nonstopmode; input cmr10'], mfd, tlEnv(mfd));
  run('gftopk', ['cmr10.600gf', 'cmr10.600pk'], mfd, tlEnv(mfd));
  const pk = read(path.join(mfd, 'cmr10.600pk'));
  const kpse = (f) => fs.readFileSync(execFileSync('kpsewhich', [f], { encoding: 'utf8' }).trim());
  const tfm = kpse('cmr10.tfm'), vfTfm = kpse('ptmr7t.tfm'), vf = kpse('ptmr7t.vf'), t1Tfm = kpse('cmr12.tfm');
  check(!!pk, 'G8: TeX Live mf-nowin/gftopk made no cmr10.600pk');
  const fonts = { gatepk: tfm, gatevar: tfm, gateps: tfm, gatevf: vfTfm, gatebad: tfm, gatet1: t1Tfm };
  for (const [n, t] of Object.entries(fonts)) {
    fs.writeFileSync(path.join(texd, `${n}.tfm`), t);
    fs.writeFileSync(path.join(texd, `${n}.tex`), `\\font\\a=${n} \\a Hello, world.\\par\n\\bye\n`);
    run('tex', ['-interaction=nonstopmode', `${n}.tex`], texd, tlEnv(texd));
    fs.copyFileSync(path.join(texd, `${n}.dvi`), path.join(g, `${n}.dvi`));
  }
  fs.writeFileSync(path.join(g, 'gate.map'), 'gateps CMR10 <cmr10.pfb\ngatet1 CMR12 <gatet1.pfb\n');
  // G3 mid-run: gatet1 is cmr12, its TFM and its Type 1 font cut in half in the job's folder from
  // the start (a PostScript name of its own: dvips downloads one file per name)
  const pfb = kpse('cmr12.pfb');
  fs.writeFileSync(path.join(g, 'gatet1.tfm'), t1Tfm);
  fs.writeFileSync(path.join(g, 'gatet1.pfb'), pfb.subarray(0, pfb.length >> 1));
  // the corrupt font exists before prepare (G3); the others appear after it
  const home = path.join(g, 'tree/home'), vard = path.join(g, 'tree/var');
  fs.mkdirSync(path.join(home, 'fonts/pk/ljfour/public/bad'), { recursive: true });
  fs.writeFileSync(path.join(home, 'fonts/pk/ljfour/public/bad/gatebad.600pk'), pk.subarray(0, pk.length >> 1));
  const cfg = cfgT(g, { TEXMFHOME: '/gate/home', TEXMFVAR: '/gate/var' }, [[path.join(g, 'tree'), '/gate']]);
  const session = ['-u', '+gate.map'];
  const s = await Split.create(NEWF, cfg);
  check(s.prepare([TLDVIPS, ...session]).code === 0, 'G8: prepare failed');
  const job = async (n, tag) => {
    const args = ['-o', `${n}.ps`, `${n}.dvi`];
    const f = await freshMain(NEWF, cfg, [...session, ...args], `${n}.ps`);
    const r = s.finish([TLDVIPS, ...args], `${n}.ps`);
    compare(`G8 ${n} ${tag}`, r, f);
    if (r.left.length) g6.afterJob.add(`G8 ${n} ${tag}: ${r.leftNames.join('; ')} (status ${r.code})`);
    check(r.code !== 0 || !r.left.length, `G6 G8 ${n} ${tag}: descriptors left after a successful job: ${r.leftNames.join('; ')}`);
    return { r, f };
  };
  const names = ['gatepk', 'gatevar', 'gateps', 'gatevf'];
  const before = {};
  for (const n of names) before[n] = await job(n, 'before its file exists');
  const bad = await job('gatebad', '(G3: a corrupt PK, half its bytes)');
  {
    // fails mid-run: the prologue is written, then writet1 stops in the middle of the font (exit(-1))
    const mid = await job('gatet1', '(G3: a truncated Type 1 font, fails mid-run)');
    // native dvips, the same command line (the output name is in %DVIPSCommandLine)
    const nat = run(TLDVIPS, [...session, '-o', 'gatet1.ps', 'gatet1.dvi'], g,
      { ...tlEnv(g), TEXMFHOME: path.join(g, 'tree/home'), TEXMFVAR: path.join(g, 'tree/var') });
    const natPs = read(path.join(g, 'gatet1.ps'));
    fs.rmSync(path.join(g, 'gatet1.ps'), { force: true });
    const ps = mid.f.out?.toString('latin1') ?? '';
    check(mid.f.code !== 0 && ps.length > 0 && ps.includes('%%BeginProcSet: tex.pro') && !ps.includes('%%Trailer'),
      `G3 mid-run: fresh main did not fail mid-run (status ${mid.f.code}, ${ps.length} bytes)`);
    check(same(mid.r.out, natPs) && (nat.code & 255) === (mid.f.code & 255),
      `G3 mid-run: not native dvips's partial PostScript (native status ${nat.code}, ${natPs?.length ?? 'no'} bytes; wasm ${mid.r.out?.length ?? 'no'})`);
    check(mid.r.spBack && mid.r.spBase && !mid.r.exited && !mid.r.threw && mid.r.cwdSame && mid.r.stdio, 'G3 mid-run: the instance is not intact');
    console.log(`  G3 mid-run (truncated Type 1): status ${mid.r.code} (fresh ${mid.f.code}, native ${nat.code}); partial PostScript ${mid.r.out?.length ?? 'none'} bytes, ${same(mid.r.out, mid.f.out) ? 'equal to' : 'DIFFERENT from'} fresh main's ${mid.f.out?.length}, ${same(mid.r.out, natPs) ? 'equal to' : 'DIFFERENT from'} native's ${natPs?.length}; left open then closed: ${mid.r.leftNames.join('; ') || 'none'}; terminal: ${mid.r.term.split('\n').filter(Boolean).slice(-2).join(' | ')}`);
    compare('G3 mid-run, then gatepk', s.finish([TLDVIPS, '-o', 'gatepk.ps', 'gatepk.dvi'], 'gatepk.ps'), before.gatepk.f);
  }
  console.log(`  G3 corrupt PK: status ${bad.r.code}, PostScript ${bad.r.out ? `${bad.r.out.length} bytes (partial)` : 'none'}, left open then closed: ${bad.r.leftNames.join('; ') || 'none'}; terminal: ${bad.r.term.split('\n').slice(-1).join('')}`);
  check(bad.f.code !== 0, 'G3 corrupt PK: fresh main did not fail');
  check(bad.r.spBack && bad.r.spBase && !bad.r.exited && !bad.r.threw && bad.r.cwdSame && bad.r.stdio, 'G3 corrupt PK: the instance is not intact');
  compare('G3 corrupt PK, then gatepk', s.finish([TLDVIPS, '-o', 'gatepk.ps', 'gatepk.dvi'], 'gatepk.ps'), before.gatepk.f);
  const add = (dir, file, bytes) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, file), bytes); };
  add(path.join(home, 'fonts/pk/ljfour/public/gate'), 'gatepk.600pk', pk);       // TEXMFHOME, a new subfolder
  add(path.join(vard, 'fonts/pk/ljfour/public/gate'), 'gatevar.600pk', pk);       // TEXMFVAR, where mktexpk puts PKs
  add(path.join(home, 'fonts/tfm/public/gate'), 'gateps.tfm', tfm);               // TEXMFHOME, a TFM
  add(path.join(home, 'fonts/vf/public/gate'), 'gatevf.vf', vf);                  // TEXMFHOME, a VF
  const uses = {
    gatepk: (f) => f.term.includes('/gate/home/fonts/pk/ljfour/public/gate/gatepk.600pk>'),
    gatevar: (f) => f.term.includes('/gate/var/fonts/pk/ljfour/public/gate/gatevar.600pk>'),
    gateps: (f) => !/cmr10\.tfm instead/.test(f.term),
    gatevf: (f) => /NimbusRomNo9L-Regu/.test(f.out?.toString('latin1') ?? ''),
  };
  for (const n of names) {
    const { r, f } = await job(n, 'after its file was added');
    check(!uses[n](before[n].f) && uses[n](f), `G8 ${n}: fresh main ${uses[n](before[n].f) ? 'found the file before it was added' : 'did not use the added file'}`);
    const said = (x) => x.f.term.split('\n').filter((l) => /not found|instead|missfont|Couldn|PK file/i.test(l))[0] ?? 'no message';
    console.log(`  G8 ${n}: before: status ${before[n].f.code}, ${said(before[n])}; after: status ${f.code}, ${uses[n](f) ? 'uses the added file' : 'DOES NOT use it'}, ${f.out?.length ?? 'no'} bytes; split equal to fresh: ${r.code === f.code && same(r.out, f.out) && r.term === f.term}`);
  }
}

// ---- G1, G6, G9 (B): the bundles, the instance dvips() sets up ------------------------------
if (corpus.length) {
  console.log('G1 (B) the bundles on MEMFS, one prepared instance for every case');
  let capture = false, captured = null;
  const mp = await MetaPost.create({ bundles: [...DEFAULT_BUNDLES, 'ghostscript'], logLevel: 'silent', modules: { dvips: async (opts) => {
    const io = { lines: [], exits: 0, quits: 0 };
    const M = await fac.f({ ...opts,
      print: (s) => { io.lines.push(s); opts.print?.(s); }, printErr: (s) => { io.lines.push(s); opts.printErr?.(s); },
      onExit: (c) => { io.exits++; opts.onExit?.(c); }, quit: (st, e) => { io.quits++; throw e; },
      instantiateWasm: (imports, receive) => { WebAssembly.instantiate(fac.wasm, imports).then((inst) => receive(inst, fac.wasm)); return {}; } });
    if (capture) { capture = false; captured = { M, io }; M.callMain = () => 0; }   // dvips() sets it up; the gate prepares it
    return M;
  } } });
  const assetFiles = Object.fromEntries(assets.map((a) => [a, fs.readFileSync(path.join(CASES, a))]));
  capture = true;
  await mp.dvips({ dvi: corpus[0].dvi, files: assetFiles });
  const cfgB = { program: '/bin/dvips' };
  const s = await Split.create(fac, cfgB, captured);
  const p = s.prepare(['/bin/dvips']);
  check(p.code === 0 && p.fds.join(',') === '0,1,2', `G1 (B): prepare returned ${p.code}, descriptors ${p.fds.join(',')}: ${p.term}`);
  timing.B.snap.push(s.snap.length);
  const bStats = [];
  for (let pass = 0; pass < 2; pass++) {                 // the second pass writes over the first's doc.ps
    for (const c of corpus) {
      for (const n of [0, ...Array.from({ length: c.pages }, (_, i) => i + 1)]) {
        const t0 = now();
        const fr = await mp.dvips({ dvi: c.dvi, ...(n ? { page: n } : {}) });
        const fms = now() - t0;
        if (!pass) timing.B.fresh.push(fms);
        s.M.FS.writeFile('/work/doc.dvi', c.dvi);
        const args = ['/bin/dvips', ...(n ? ['-p', `=${n}`, '-l', `=${n}`] : []), '-o', 'doc.ps', 'doc.dvi'];
        const r = s.finish(args);
        let ps = null; try { ps = Buffer.from(s.M.FS.readFile('/work/doc.ps', { encoding: 'binary' })); } catch { /* none */ }
        if (!pass) { timing.B.split.push(r.ms); timing.B.restore.push(r.restoreMs); bStats.push(`${c.name.slice(0, 2)}/${n || 'all'} ${r.code} ${ps?.length ?? '-'}B ${r.ms.toFixed(1)}/${fms.toFixed(0)}ms (fresh ${fr.exitCode} ${fr.ps?.length ?? '-'}B)`); }
        const fatal = /^(?:\S*\/)?dvips: ! /m.test(r.term);
        compare(`G1 (B) ${c.name} ${n ? `page ${n}` : 'whole'}${pass ? ' (again, over the leftover doc.ps)' : ''}`,
          { ...r, out: fatal ? null : ps }, { code: fr.exitCode, term: fr.log, out: fr.ps ? Buffer.from(fr.ps) : null });
        check(r.code !== 0 || !r.left.length, `G6 (B) ${c.name} ${n ? `page ${n}` : 'whole'}: descriptors left after a successful job: ${r.leftNames.join('; ')}`);
        if (r.left.length) g6.afterJob.add(`(B) ${c.name} ${n}: ${r.leftNames.join('; ')} (status ${r.code})`);
      }
    }
  }
  console.log(`  G1 (B) jobs (case/page status bytes time): ${bStats.join('; ')}`);
}

// ---- G10: main() unchanged, the shipped dvips.wasm against this one ---------------------------
if (corpus.length && !restoreMutant) {
  console.log('G10 main(): shipped dvips.wasm (ada80dd7) against this one, through callMain');
  const c0 = corpus.find((x) => x.pages > 1) ?? corpus[0];
  fs.writeFileSync(path.join(c0.dir, 'hdr.tex'), '\\documentclass{article}\\begin{document}x\\special{header=nosuch.pro}\\end{document}\n');
  run('latex', ['-interaction=nonstopmode', 'hdr.tex'], c0.dir, tlEnv(c0.dir));
  const errs = [['-o', 'x.ps', 'nosuch.dvi'], ['-o', 'trunc.ps', 'trunc.dvi'], ['-9', 'doc.dvi'], ['-v'], ['--version'], ['--help'], ['-o', 'hdr.ps', 'hdr.dvi'], ['-o', '-', 'doc.dvi'], []];
  let n10 = 0;
  for (const c of corpus) {
    for (const n of [0, ...Array.from({ length: c.pages }, (_, i) => i + 1)]) {
      const args = pageArgs(n, jobName(n));
      const a = await freshMain(OLDF, cfgT(c.dir), args, jobName(n)), b = await freshMain(NEWF, cfgT(c.dir), args, jobName(n));
      check(a.code === b.code && a.term === b.term && same(a.out, b.out), `G10 ${c.name} ${n ? `page ${n}` : 'whole'}: old ${a.code}/${a.out?.length}, new ${b.code}/${b.out?.length}; ${firstDiff(b.term, a.term)}`);
      n10++;
    }
  }
  for (const args of errs) {
    const out = args.includes('-o') ? args[args.indexOf('-o') + 1] : null;
    const a = await freshMain(OLDF, cfgT(c0.dir), args, out !== '-' ? out : null), b = await freshMain(NEWF, cfgT(c0.dir), args, out !== '-' ? out : null);
    check(a.code === b.code && a.term === b.term && same(a.out, b.out), `G10 dvips ${args.join(' ')}: old ${a.code}, new ${b.code}; ${firstDiff(b.term, a.term)}`);
    console.log(`  G10 dvips ${args.join(' ') || '(no arguments)'}: status ${b.code}, ${a.code === b.code && a.term === b.term && same(a.out, b.out) ? 'same' : 'DIFFERENT'}`);
    n10++;
  }
  console.log(`  G10: ${n10} runs compared`);
}

// ---- report ---------------------------------------------------------------------------------
const fmt = (xs) => `${median(xs).toFixed(1)} ms`;
for (const k of ['T', 'B']) {
  const t = timing[k];
  if (!t.split.length) continue;
  console.log(`G9 (${k}) ${t.split.length} jobs: fresh main ${fmt(t.fresh)} median, restore + finish ${fmt(t.split)} (restore alone ${fmt(t.restore)}); snapshot ${(median(t.snap) / 1048576).toFixed(1)} MB`);
}
console.log(`G6: descriptors after prepare: ${[...new Set(g6.prepared)].join(' | ')}; left by jobs (closed by step 5): ${g6.afterJob.size ? [...g6.afterJob].slice(0, 6).join(' | ') : 'none'}`);
console.log(`${passed} checks passed, ${failed} failed${mutant ? ` (mutant ${mutant}: the gate must fail)` : ''}`);
process.exitCode = failed ? 1 : 0;
