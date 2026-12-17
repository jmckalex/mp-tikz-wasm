// golden-dvips.mjs — the dvips gate. Every test/golden/dvips/*.tex is typeset to DVI by TeX
// Live's own latex (three passes, SOURCE_DATE_EPOCH fixed), and that one DVI goes to both sides:
//
//   wasm:   dvips.wasm (scripts/build-dvips-wasm.sh, dvipsk 2025.1 from the pinned source),
//           reading TeX Live's own tree: TeX Live's root and the case's directory are mounted at
//           their own paths, and argv[0] is TeX Live's dvips, so kpathsea finds exactly the files
//           the native program finds (texmf.cnf, config.ps, psfonts.map, headers, fonts);
//   oracle: TeX Live 2025's dvips (2025.1), same arguments, same environment.
//
// Gate 1 (PostScript): the two are equal byte for byte, for the whole document.
// Gate 1b (API mode): dvips(), as a host calls it (dist/index.js, the default bundles plus
//         `ghostscript`, which has config.ps and the .pro headers), on the same DVI, equals
//         TeX Live's dvips's PostScript apart from the %DVIPSCommandLine comment (argv[0] is
//         /bin/dvips there). Two exceptions, named in the output: API_WHITESPACE (compared
//         ignoring whitespace: every run of it as one space, and none next to { or }; why
//         below) and API_SKIP (fonts no bundle has; the gate checks that dvips() still
//         reports them missing).
//
// The PDF steps run Ghostscript with ps2pdf's arguments, plus, in the reproducible mode that
// dvips()'s ps2pdf() uses, -dOmitInfoDate -dOmitID -dOmitXMP and every font embedded
// (src/ts/ps2pdf.ts), argv[0] 'gs' on every side. Two Ghostscripts of ours, both pinned in
// vendor/GHOSTSCRIPT.lock (section ghostscript-pdf, the port's commit 5f235aa):
//   - wasm:   ps2pdf() on dist/ghostscript-pdf/gs.wasm (the lean-pdf build, with pdfwrite);
//   - native: the native library built from the same commit with the same devices and no fused
//             multiply-adds (vendor/ghostscript-pdf/native/libgs.10.08.dylib), through its C API
//             (scripts/gs-native.py), a fresh instance per conversion, and its driver gsc.
// Native Ghostscript is the oracle of gates 2-4, which check dvips's PostScript as PDF against
// TeX Live's side; gate 5 checks the wasm Ghostscript against it, byte for byte.
//
// Gate 2 (oracle): wasm dvips + Ghostscript 10.08.0 against TeX Live dvips + Homebrew's
//         Ghostscript 10.07.0, both with ps2pdf's arguments alone (Homebrew's ps2pdf script) and
//         both in the reproducible mode (Homebrew's gs, the same arguments as ours): the page
//         counts are equal, every page rendered by pdftoppm at 100 dpi is equal pixel for
//         pixel, and pdftotext reads the same text.
// Gate 3 (reproducible PDF, TeXforge's requirements): the reproducible mode twice, at
//         different wall-clock times, in fresh instances: equal bytes; no dates, /ID or XMP
//         (said in the output); every font embedded (pdffonts: emb yes).
// Gate 4 (page mode): the DVI is fed to DviPages (dist/dvi-pages.js) in small pieces, as TeX
//         writes it. For each page N, dvips.wasm (a fresh module) runs `-p =N -l =N` on
//         pageDvi(N): its PostScript equals, byte for byte, what dvips writes from the whole
//         DVI so far (pageDvi(N, {whole: true})); a DviPages restored from `state` gives the same
//         DVI; pages converted in reverse order give the same bytes. Each page's PostScript
//         becomes a one-page PDF (fresh Ghostscript, gate 3's arguments): one page, equal bytes
//         on a second run, every font embedded, the same text as that page of the whole
//         document's PDF, and every pixel equal to it. Links between pages are reported, not gated.
// Gate 5 (wasm Ghostscript): ps2pdf() (dist/index.js) on the pinned lean-pdf gs.wasm, for the
//         whole document (wasm dvips's PostScript) and each page (gate 4's one-page PostScript):
//         the same bytes on a rerun and from a fresh instance (a new MetaPost, so a new
//         Ghostscript module; for every page) as from a warm one; byte for byte the native
//         library's PDF, and gsc's, with the same arguments and argv[0] ('gs'; in.ps to out.pdf
//         on both sides); one page per page; no dates, /ID or XMP; every font embedded; every
//         page's pixels and pdftotext equal to TeX Live's side (TeX Live dvips + Homebrew's
//         Ghostscript, the reproducible mode).
// Gate 5b (the module's environment): for the hyperref case (whole document and page 1) and the
//         PSTricks case's page 1, ps2pdf() in two MetaPosts whose Ghostscript module has a
//         different environment each, given through modules.ghostscriptPdf (its LANG, USER,
//         LOGNAME, HOME, PATH, PWD and `_` of other lengths and values, one with a 4 KB variable
//         more, and thisProgram): the same bytes as gate 5's.
//
//   node scripts/golden-dvips.mjs [case-name-substring...]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const REPO = path.resolve(new URL('..', import.meta.url).pathname);
const CASES = path.join(REPO, 'test/golden/dvips');
const OUT = path.join(REPO, 'test/golden/_out/dvips');
// the lean-pdf build's native library and driver (vendor/GHOSTSCRIPT.lock, section ghostscript-pdf)
const LIBGS = path.join(REPO, 'vendor/ghostscript-pdf/native/libgs.10.08.dylib');
const GSC = path.join(REPO, 'vendor/ghostscript-pdf/native/gsc');
const GS_WASM = path.join(REPO, 'dist/ghostscript-pdf/gs.wasm');
const only = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const EPOCH = '1735689600';                         // 2025-01-01T00:00:00Z, as latex()'s date: 'fixed'
const NATIVE = 'native Ghostscript 10.08.0, the lean-pdf build (vendor/ghostscript-pdf/native), the oracle of gates 2-4 and 5';

const TLROOT = path.resolve(execFileSync('kpsewhich', ['-var-value', 'SELFAUTOPARENT'], { encoding: 'utf8' }).trim());
const TLBIN = path.join(TLROOT, 'bin', fs.readdirSync(path.join(TLROOT, 'bin'))[0]);
const TLDVIPS = path.join(TLBIN, 'dvips');
for (const f of [TLDVIPS, LIBGS, GSC, GS_WASM, path.join(REPO, 'dist/dvips.mjs'), path.join(REPO, 'dist/dvi-pages.js'), path.join(REPO, 'dist/ps2pdf.js')])
  if (!fs.existsSync(f)) { console.error(`error: ${f} is missing (scripts/build-dvips-wasm.sh, npm run build:ts, scripts/build-ghostscript.sh)`); process.exit(2); }
const { DviPages } = await import(path.join(REPO, 'dist/dvi-pages.js'));

// ps2pdf's arguments, and the ones ps2pdf() adds for reproducible PDFs with every font embedded:
// src/ts/ps2pdf.ts says what and why
const { ps2pdfArgs } = await import(path.join(REPO, 'dist/ps2pdf.js'));
const plainArgs = (ps, pdf) => ps2pdfArgs(ps, pdf, { plain: true });
const reproArgs = (ps, pdf) => ps2pdfArgs(ps, pdf);

const tlEnv = (dir) => ({ PATH: `${TLBIN}:/opt/homebrew/bin:/usr/bin:/bin`, HOME: path.join(dir, 'home'), SOURCE_DATE_EPOCH: EPOCH, FORCE_SOURCE_DATE: '1' });
function run(cmd, args, cwd, env) {
  const r = spawnSync(cmd, args, { cwd, env, encoding: 'latin1', maxBuffer: 1 << 28 });
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
}
const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f) : null);
const same = (a, b) => !!a && !!b && Buffer.compare(a, b) === 0;

// ---- dvips.wasm, one fresh module per run -----------------------------------------------
const createDvips = (await import(path.join(REPO, 'dist/dvips.mjs'))).default;
async function wasmDvips(dir, args) {
  const out = []; let code = -1;
  const M = await createDvips({
    noInitialRun: true, thisProgram: TLDVIPS, print: (s) => out.push(s), printErr: (s) => out.push(s),
    preRun: [(m) => { m.ENV.HOME = path.join(dir, 'home'); m.ENV.SOURCE_DATE_EPOCH = EPOCH; m.ENV.FORCE_SOURCE_DATE = '1'; }],
    onExit: (c) => { code = c; },
  });
  const mkdirs = (d) => { let cur = ''; for (const p of d.split('/').filter(Boolean)) { cur += '/' + p; try { M.FS.mkdir(cur); } catch { /* exists */ } } };
  mkdirs(TLROOT); M.FS.mount(M.NODEFS, { root: TLROOT }, TLROOT);
  mkdirs(dir); M.FS.mount(M.NODEFS, { root: dir }, dir);
  M.FS.chdir(dir);
  try { const r = M.callMain(args); if (typeof r === 'number') code = r; } catch (e) { if (e?.name === 'ExitStatus') code = e.status; else throw e; }
  return { code, out: out.join('\n') };
}

// ---- native Ghostscript, poppler -----------------------------------------------------------
const gsNative = (args, cwd) => run('python3', ['-I', path.join(REPO, 'scripts/gs-native.py'), LIBGS, ...args], cwd, { PATH: '/usr/bin:/bin', HOME: path.join(cwd, 'home') });
// gsc, the library's own command-line driver, run as `gs` (argv[0]); it finds the library by its
// install name, libgs.10.dylib, which a directory of the test output links to the pinned file
const GSC_LIB = path.join(OUT, 'gsc-lib');
fs.rmSync(GSC_LIB, { recursive: true, force: true }); fs.mkdirSync(GSC_LIB, { recursive: true });
fs.symlinkSync(LIBGS, path.join(GSC_LIB, 'libgs.10.dylib'));
function gsc(args, cwd) {
  const r = spawnSync(GSC, args, { cwd, argv0: 'gs', env: { PATH: '/usr/bin:/bin', HOME: path.join(cwd, 'home'), DYLD_LIBRARY_PATH: GSC_LIB }, encoding: 'latin1' });
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
}
function pdfPages(pdf) { const r = run('pdfinfo', [pdf], path.dirname(pdf)); const m = /^Pages:\s+(\d+)/m.exec(r.out); return m ? Number(m[1]) : -1; }
function raster(pdf, page) {   // one page as raw PPM bytes, 100 dpi
  const r = spawnSync('pdftoppm', ['-r', '100', '-f', String(page), '-l', String(page), '-singlefile', pdf], { maxBuffer: 1 << 28 });
  return r.status === 0 ? r.stdout : null;
}
const text = (pdf, page) => run('pdftotext', ['-enc', 'UTF-8', ...(page ? ['-f', String(page), '-l', String(page)] : []), pdf, '-'], path.dirname(pdf)).out;
function fonts(pdf) {         // pdffonts rows: [name, emb]
  const lines = run('pdffonts', [pdf], path.dirname(pdf)).out.split('\n').slice(2).filter((l) => l.trim());
  return lines.map((l) => { const f = l.trim().split(/\s+/); return { name: f[0], emb: f[f.length - 5] }; });
}
function metadata(pdf) {
  const d = fs.readFileSync(pdf).toString('latin1');
  const dates = [...d.matchAll(/\/(CreationDate|ModDate)\s*\(([^)]*)\)/g)].map((m) => `${m[1]} ${m[2]}`);
  return { dates, id: /\/ID\s*\[/.test(d), xmp: d.includes('x:xmpmeta') || /\/Metadata\s+\d+ 0 R/.test(d) };
}
const metaText = (m) => `${m.dates.length ? `dates ${m.dates.join(', ')}` : 'no dates'}, ${m.id ? '/ID' : 'no /ID'}, ${m.xmp ? 'XMP' : 'no XMP'}`;
const embedded = (pdf, what) => { const u = fonts(pdf).filter((f) => f.emb !== 'yes'); return u.length ? `${what}: fonts not embedded: ${u.map((f) => f.name).join(', ')}` : null; };
function links(pdf) {         // links and outline entries, by their named destinations (pdfwrite writes hyperref's as /Dest (name))
  const d = fs.readFileSync(pdf).toString('latin1');
  const objs = (re) => [...d.matchAll(re)].map((m) => d.slice(d.lastIndexOf(' obj', m.index), d.indexOf('endobj', m.index)));
  const annots = objs(/\/Subtype\s*\/Link/g);
  const nameTree = [...d.matchAll(/\/Names\s*\[([^\]]*)\]/g)].map((m) => m[1]).join(' ');
  const defined = new Set([...nameTree.matchAll(/\(([^)]*)\)\s*\d+ 0 R/g)].map((m) => m[1]));
  const dest = (o) => /\/Dest\s*\(([^)]*)\)/.exec(o)?.[1];
  const named = annots.map(dest).filter((x) => x !== undefined);
  const outline = objs(/\/Title\s*\(/g).filter((o) => /\/Dest\s*\(/.test(o)).map(dest);
  return {
    links: annots.length, uri: annots.filter((a) => /\/URI/.test(a)).length,
    named: named.length, dangling: named.filter((x) => !defined.has(x)).length,
    outline: outline.length, outlineDangling: outline.filter((x) => !defined.has(x)).length,
  };
}
const linkText = (l) => `${l.links} link${l.links === 1 ? '' : 's'} (${l.uri} URI, ${l.named} to a named destination, ${l.dangling} of them not in this PDF), ${l.outline} outline entr${l.outline === 1 ? 'y' : 'ies'} (${l.outlineDangling} not in this PDF)`;

// ---- the wasm Ghostscript: ps2pdf() on the pinned dist/ghostscript-pdf/gs.wasm -------------
// ps2pdf() loads it from dist/ghostscript-pdf/ on its first call, whatever the bundles say.
// `warm` serves every conversion of the run (one Ghostscript module, an interpreter instance per
// call); a fresh one is a new MetaPost, so a new Ghostscript module, made for one conversion.
const { MetaPost, DEFAULT_BUNDLES } = await import(path.join(REPO, 'dist/index.js'));
const newMp = () => MetaPost.create({ bundles: DEFAULT_BUNDLES, logLevel: 'silent' });
let warmMp = null;
async function ps2pdfWasm(ps, fresh = false) {
  const mp = fresh ? await newMp() : (warmMp ??= await newMp());
  try {
    const r = await mp.ps2pdf({ ps });
    return r.pdf ? Buffer.from(r.pdf) : { error: r.diagnostics.map((d) => d.message).join('; ') || `status ${r.status}` };
  } finally { if (fresh) mp.dispose(); }
}
// Known wasm-vs-native byte differences, by case: each is named in the output, undone in both PDFs
// (the same length, so nothing else moves) before they are compared, and the case fails if it no
// longer occurs. 05-hyperref: pdfwrite writes the URI link's action dictionary with its two keys
// in the other order. It copies them in the order PostScript's forall gives for hyperref's
// << /Subtype /URI /URI (...) >>, which follows the names' places in the name table, and after
// this document's run those differ between the wasm and the native build (a small file with the
// same link gives the same bytes on both; the order also changes with the arguments, on each side).
const NATIVE_DIFF = {
  '05-hyperref': {
    reason: "the URI link's action dictionary has its keys in the other order (wasm /S /URI, native /URI /S): pdfwrite takes them in forall's order, which follows the names' places in the name table, and they differ after this document's run",
    undo: (pdf) => Buffer.from(pdf.toString('latin1').replace(/\/A<<\/URI(\((?:[^()\\]|\\.)*\))\n\/S\/URI>>/g, '/A<</S/URI\n/URI$1>>'), 'latin1'),
  },
};
// Gate 5b: a host can change the module's environment. Emscripten's glue makes it from
// navigator.language (LANG), thisProgram (`_`; process.argv[1] in Node) and fixed values (USER,
// LOGNAME, HOME, PATH, PWD), and libc reads it once, at start-up, through WASI's environ_get,
// into the module's own memory. withEnv() is a factory for modules.ghostscriptPdf that answers
// those calls with the environment given, as a host could; `calls` shows it was asked.
const ENV_CASES = { '03-pstricks': [1], '05-hyperref': [0, 1] };   // 0: the whole document
const ENVS = [
  { thisProgram: 'x', vars: { USER: 'u', LOGNAME: 'u', PATH: '/', PWD: '/', HOME: '/h', LANG: 'C.UTF-8', _: 'x' } },
  { thisProgram: '/Applications/Some Host.app/Contents/Resources/app/node_modules/mp-tikz-wasm/dist/index.js',
    vars: { USER: 'a.rather.long.user.name', LOGNAME: 'a.rather.long.user.name', PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
      PWD: '/Users/a.rather.long.user.name/Documents/thesis', HOME: '/Users/a.rather.long.user.name', LANG: 'zh_Hant_TW.UTF-8',
      _: '/Applications/Some Host.app/Contents/MacOS/Some Host', PADDING: 'x'.repeat(4096) } },
];
const gsPdfFactory = (await import(path.join(REPO, 'dist/ghostscript-pdf/gs.mjs'))).default;
const envCalls = { n: 0 };
const withEnv = ({ thisProgram, vars }) => (moduleArg) => {
  const strs = Object.entries(vars).map(([k, v]) => new TextEncoder().encode(`${k}=${v}`));
  return gsPdfFactory({ ...moduleArg, thisProgram, instantiateWasm: (imports, receive) => {
    let memory;
    const wasi = { ...imports.wasi_snapshot_preview1,
      environ_sizes_get(countPtr, sizePtr) {
        const dv = new DataView(memory.buffer);
        dv.setUint32(countPtr, strs.length, true); dv.setUint32(sizePtr, strs.reduce((n, x) => n + x.length + 1, 0), true);
        return 0;
      },
      environ_get(environPtr, bufPtr) {
        envCalls.n++;
        const dv = new DataView(memory.buffer), u8 = new Uint8Array(memory.buffer);
        let p = bufPtr;
        strs.forEach((x, i) => { dv.setUint32(environPtr + 4 * i, p, true); u8.set(x, p); u8[p + x.length] = 0; p += x.length + 1; });
        return 0;
      } };
    return moduleArg.instantiateWasm({ ...imports, wasi_snapshot_preview1: wasi }, (inst, mod) => { memory = inst.exports.memory; receive(inst, mod); });
  } });
};
let envChecked = 0;
// the native side of gate 5's byte gate: the library and gsc, each on in.ps -> out.pdf in a directory of its own
function ps2pdfNative(ps, dir) {
  const out = {};
  for (const [tag, fn] of [['libgs', gsNative], ['gsc', gsc]]) {
    const d = path.join(dir, tag); fs.mkdirSync(path.join(d, 'home'), { recursive: true });
    fs.writeFileSync(path.join(d, 'in.ps'), ps);
    const r = fn(ps2pdfArgs('in.ps', 'out.pdf'), d);
    out[tag] = r.code === 0 ? read(path.join(d, 'out.pdf')) : null;
  }
  return out;
}

// ---- dvips() through the bundles (gate 1b) ------------------------------------------------
// Case 01's Times comes from TeX Live's psfonts.map, which updmap writes with spaces inside the
// quotes (" TeXBase1Encoding ReEncodeFont "), and the bundle's psfonts.map, concatenated from the
// source maps (build-texmf.sh), without them ("TeXBase1Encoding ReEncodeFont"). dvips copies that
// string into the PostScript as { TeXBase1Encoding ReEncodeFont } or {TeXBase1Encoding
// ReEncodeFont} and wraps its lines by length, so the lines also break in other places. So
// case 01 is compared ignoring whitespace (runs of it as one space, none next to a brace),
// which PostScript ignores there too. The bundle's map is left as it is: it ships in an existing
// bundle, and dvisvgm reads the maps too.
const API_WHITESPACE = {
  '01-type1-fonts': 'TeX Live\'s psfonts.map (updmap) has " TeXBase1Encoding ReEncodeFont " and the bundle\'s "TeXBase1Encoding ReEncodeFont", so dvips writes {TeXBase1Encoding ReEncodeFont} without the spaces and wraps the lines differently',
};
const API_SKIP = {
  '06-pages': { reason: 'T1-encoded Computer Modern (ecrm1000) needs cm-super, which no bundle has', missing: 'ecrm1000' },
};
let apiMp = null;
async function api() {
  return (apiMp ??= await MetaPost.create({ bundles: [...DEFAULT_BUNDLES, 'ghostscript'], logLevel: 'silent' }));
}
const withoutCommandLine = (b) => Buffer.from(b).toString('latin1').replace(/^%DVIPSCommandLine:.*\n(?:%\+.*\n)*/m, '');

// ---- the cases --------------------------------------------------------------------------
const files = fs.readdirSync(CASES).filter((f) => f.endsWith('.tex') && (!only.length || only.some((o) => f.includes(o)))).sort();
const assets = fs.readdirSync(CASES).filter((f) => !f.endsWith('.tex'));
let failed = 0, passed = 0;
const note = [];
console.log(`PDF steps: ${NATIVE}; wasm: ps2pdf() on dist/ghostscript-pdf/gs.wasm`);
for (const file of files) {
  const name = path.basename(file, '.tex');
  const dir = path.join(OUT, name);
  fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(path.join(dir, 'home'), { recursive: true });
  fs.copyFileSync(path.join(CASES, file), path.join(dir, 'doc.tex'));
  for (const a of assets) fs.copyFileSync(path.join(CASES, a), path.join(dir, a));
  const fails = [];
  const check = (ok, what) => { if (!ok) fails.push(what); };

  for (let i = 0; i < 3; i++) run('latex', ['-interaction=nonstopmode', 'doc.tex'], dir, tlEnv(dir));
  const dvi = read(path.join(dir, 'doc.dvi'));
  if (!dvi) { console.log(`FAIL ${name}: latex wrote no DVI`); failed++; continue; }

  // gate 1: PostScript, whole document
  const tl = run(TLDVIPS, ['-o', 'doc.ps', 'doc.dvi'], dir, tlEnv(dir));
  fs.renameSync(path.join(dir, 'doc.ps'), path.join(dir, 'tl.ps'));
  const wa = await wasmDvips(dir, ['-o', 'doc.ps', 'doc.dvi']);
  fs.renameSync(path.join(dir, 'doc.ps'), path.join(dir, 'wasm.ps'));
  check(tl.code === 0 && wa.code === 0, `dvips exit: TeX Live ${tl.code}, wasm ${wa.code}`);
  check(same(read(path.join(dir, 'tl.ps')), read(path.join(dir, 'wasm.ps'))), 'gate 1: PostScript differs from TeX Live dvips');

  // gate 1b: dvips() through the bundles
  const ar = await (await api()).dvips({ dvi, files: Object.fromEntries(assets.map((a) => [a, fs.readFileSync(path.join(CASES, a))])) });
  let apiSays;
  if (API_SKIP[name]) {
    const { reason, missing } = API_SKIP[name];
    check(ar.status === 'error' && ar.diagnostics.some((d) => d.message.includes(missing)), `gate 1b: skipped because ${reason}, but dvips() no longer reports ${missing} missing (status ${ar.status}): the skip is out of date`);
    apiSays = `skipped (${reason})`;
  } else {
    check(ar.status === 'ok' && !!ar.ps, `gate 1b: dvips() status ${ar.status}: ${ar.diagnostics.map((d) => d.message).join('; ')}`);
    let a = ar.ps ? withoutCommandLine(ar.ps) : '', t = withoutCommandLine(read(path.join(dir, 'tl.ps')));
    check(a.length < Buffer.from(ar.ps ?? []).length && t.length < read(path.join(dir, 'tl.ps')).length, 'gate 1b: no %DVIPSCommandLine comment to leave out');
    const ws = API_WHITESPACE[name];
    const squeeze = (x) => x.replace(/\s+/g, ' ').replace(/ ?([{}]) ?/g, '$1');
    if (ws) { a = squeeze(a); t = squeeze(t); }
    check(a === t, `gate 1b: dvips() through the bundles differs from TeX Live's dvips (${ws ? 'ignoring whitespace and' : 'ignoring only'} %DVIPSCommandLine)`);
    apiSays = ws ? `equal ignoring whitespace (${ws})` : 'equal but for %DVIPSCommandLine';
  }

  // gate 2: wasm dvips + native Ghostscript 10.08.0 against TeX Live dvips + Homebrew's Ghostscript 10.07.0
  const P = (f) => path.join(dir, f);
  run('ps2pdf', ['tl.ps', 'tl.pdf'], dir, tlEnv(dir));                       // ps2pdf's arguments alone
  run('gs', reproArgs('tl.ps', 'tl-repro.pdf'), dir, tlEnv(dir));          // the reproducible mode, argv[0] 'gs'
  const g2 = gsNative(plainArgs('wasm.ps', 'gs.pdf'), dir);
  check(g2.code === 0, `gate 2: Ghostscript failed: ${g2.out.trim().slice(0, 200)}`);
  const r1 = gsNative(reproArgs('wasm.ps', 'doc.pdf'), dir);
  fs.renameSync(P('doc.pdf'), P('repro1.pdf'));
  const whole = P('repro1.pdf');
  const n = pdfPages(P('tl.pdf'));
  for (const [ours, theirs, mode] of [['gs.pdf', 'tl.pdf', 'ps2pdf'], ['repro1.pdf', 'tl-repro.pdf', 'reproducible']]) {
    check(n > 0 && pdfPages(P(ours)) === n && pdfPages(P(theirs)) === n, `gate 2 (${mode}): page counts ${pdfPages(P(theirs))} and ${pdfPages(P(ours))}`);
    for (let p = 1; p <= n; p++) check(same(raster(P(theirs), p), raster(P(ours), p)), `gate 2 (${mode}): page ${p} pixels differ from TeX Live's side`);
    check(text(P(ours)) === text(P(theirs)), `gate 2 (${mode}): pdftotext differs from TeX Live's side`);
  }

  // gate 3: the reproducible PDF again, later, in a fresh instance
  await new Promise((r) => setTimeout(r, 1100));
  const r2 = gsNative(reproArgs('wasm.ps', 'doc.pdf'), dir);
  fs.renameSync(P('doc.pdf'), P('repro2.pdf'));
  check(r1.code === 0 && r2.code === 0, 'gate 3: Ghostscript failed');
  check(same(read(whole), read(P('repro2.pdf'))), 'gate 3: two runs differ');
  const meta = metadata(whole);
  check(!meta.dates.length && !meta.id && !meta.xmp, `gate 3: ${metaText(meta)}`);
  check(!embedded(whole, 'gate 3'), embedded(whole, 'gate 3'));

  // gate 4: page mode
  const pages = new DviPages();
  const states = [];
  for (let o = 0; o < dvi.length; o += 97) { const before = pages.pageCount; pages.push(dvi.subarray(o, o + 97)); if (pages.pageCount > before) states[pages.pageCount] = pages.state; }
  check(pages.pageCount === n, `gate 4: DviPages found ${pages.pageCount} pages, the PDF has ${n}`);
  const pageDir = path.join(dir, 'pages'); fs.mkdirSync(pageDir);
  const convert = async (dviBytes, p, tag) => {
    fs.writeFileSync(path.join(dir, 'page.dvi'), dviBytes);
    const r = await wasmDvips(dir, ['-o', 'page.ps', '-p', `=${p}`, '-l', `=${p}`, 'page.dvi']);
    const ps = read(path.join(dir, 'page.ps')); fs.rmSync(path.join(dir, 'page.ps'), { force: true });
    if (ps) fs.writeFileSync(path.join(pageDir, `p${p}-${tag}.ps`), ps);
    return { code: r.code, ps };
  };
  const forward = [];
  for (let p = 1; p <= pages.pageCount; p++) {
    const sk = await convert(pages.pageDvi(p), p, 'skeleton');
    const wh = await convert(pages.pageDvi(p, { whole: true }), p, 'whole');
    check(sk.code === 0 && wh.code === 0, `gate 4: page ${p}: dvips exit ${sk.code} / ${wh.code}`);
    check(same(sk.ps, wh.ps), `gate 4: page ${p}: PostScript from skeletons differs from the whole DVI's`);
    forward.push(sk.ps);
  }
  // explicit state: a DviPages started from the state after page p-1, given page p's own bytes, writes the same DVI
  for (let p = 2; p <= pages.pageCount; p++) {
    const restored = new DviPages(states[p - 1]);
    restored.push(pages.pageBytes(p));
    check(restored.pageCount === p && same(restored.pageDvi(p), pages.pageDvi(p)), `gate 4: page ${p}: DVI from the restored state differs`);
  }
  for (let p = pages.pageCount; p >= 1; p--) {
    const again = await convert(pages.pageDvi(p), p, 'reverse');
    check(same(again.ps, forward[p - 1]), `gate 4: page ${p}: converted out of order, different bytes`);
  }
  let linkNote = '';
  for (let p = 1; p <= pages.pageCount; p++) {
    const ps = `p${p}-skeleton.ps`, pdf = path.join(pageDir, `p${p}.pdf`);
    const a = gsNative(reproArgs(ps, 'out.pdf'), pageDir);
    fs.renameSync(path.join(pageDir, 'out.pdf'), pdf);
    const b = gsNative(reproArgs(ps, 'out.pdf'), pageDir);
    check(a.code === 0 && b.code === 0, `gate 4: page ${p}: Ghostscript failed`);
    check(same(read(pdf), read(path.join(pageDir, 'out.pdf'))), `gate 4: page ${p}: two runs differ`);
    check(pdfPages(pdf) === 1, `gate 4: page ${p}: the PDF has ${pdfPages(pdf)} pages`);
    check(same(raster(pdf, 1), raster(whole, p)), `gate 4: page ${p}: pixels differ from page ${p} of the whole document`);
    check(text(pdf) === text(whole, p), `gate 4: page ${p}: pdftotext differs from page ${p} of the whole document`);
    check(!embedded(pdf, `gate 4: page ${p}`), embedded(pdf, `gate 4: page ${p}`));
    const l = links(pdf);
    if (l.links || l.outline) linkNote += `\n    page ${p}'s PDF: ${linkText(l)}`;
  }
  if (linkNote) note.push(`${name}: the whole document: ${linkText(links(whole))}${linkNote}`);

  // gate 5: the wasm Ghostscript, through ps2pdf(), against native Ghostscript and TeX Live's side
  const n5 = path.join(dir, 'native5');
  const diff = NATIVE_DIFF[name];
  let diffSeen = 0;
  const sameAsNative = (wasmPdf, nativePdf) => {
    if (same(wasmPdf, nativePdf) || !diff || !nativePdf) return same(wasmPdf, nativePdf);
    const ok = same(diff.undo(wasmPdf), diff.undo(nativePdf));
    if (ok) diffSeen++;
    return ok;
  };
  const gate5 = async (what, ps, file, tlPage) => {   // tlPage: the page of tl-repro.pdf it shows; 0 for the whole document
    const warm = await ps2pdfWasm(ps), again = await ps2pdfWasm(ps), fresh = await ps2pdfWasm(ps, true);
    if (!Buffer.isBuffer(warm)) { check(false, `gate 5: ${what}: ps2pdf() wrote no PDF: ${warm.error}`); return null; }
    check(same(warm, again), `gate 5: ${what}: a rerun gives different bytes`);
    check(same(warm, fresh), `gate 5: ${what}: a fresh instance gives different bytes from a warm one${Buffer.isBuffer(fresh) ? '' : ` (${fresh.error})`}`);
    fs.writeFileSync(file, warm);
    const native = ps2pdfNative(ps, path.join(n5, path.basename(file, '.pdf')));
    check(sameAsNative(warm, native.libgs), `gate 5: ${what}: the wasm PDF differs from the native library's (same arguments and argv[0])${native.libgs ? '' : ': native Ghostscript failed'}`);
    check(sameAsNative(warm, native.gsc), `gate 5: ${what}: the wasm PDF differs from gsc's (same arguments and argv[0])${native.gsc ? '' : ': gsc failed'}`);
    const pagesHere = tlPage ? [[1, tlPage]] : Array.from({ length: n }, (_, i) => [i + 1, i + 1]);
    check(pdfPages(file) === pagesHere.length, `gate 5: ${what}: ${pdfPages(file)} pages, not ${pagesHere.length}`);
    for (const [ours, theirs] of pagesHere) {
      check(same(raster(file, ours), raster(P('tl-repro.pdf'), theirs)), `gate 5: ${what}: page ${ours} pixels differ from TeX Live's side (page ${theirs})`);
      check(text(file, ours) === text(P('tl-repro.pdf'), theirs), `gate 5: ${what}: page ${ours} pdftotext differs from TeX Live's side (page ${theirs})`);
    }
    const m = metadata(file);
    check(!m.dates.length && !m.id && !m.xmp, `gate 5: ${what}: ${metaText(m)}`);
    check(!embedded(file, `gate 5: ${what}`), embedded(file, `gate 5: ${what}`));
    return warm;
  };
  const wasmWhole = await gate5('whole document', read(P('wasm.ps')), P('wasm.pdf'), 0);
  check(!wasmWhole || text(P('wasm.pdf')) === text(P('tl-repro.pdf')), "gate 5: whole document: pdftotext differs from TeX Live's side");
  for (let p = 1; p <= pages.pageCount; p++) {
    const f = path.join(pageDir, `p${p}-wasm.pdf`);
    if (await gate5(`page ${p}`, read(path.join(pageDir, `p${p}-skeleton.ps`)), f, p) && wasmWhole)
      check(same(raster(f, 1), raster(P('wasm.pdf'), p)), `gate 5: page ${p}: pixels differ from page ${p} of the whole document`);
  }
  if (diff) check(diffSeen > 0, `gate 5: NATIVE_DIFF names a difference from native Ghostscript (${diff.reason}), but the bytes no longer differ that way: the exception is out of date`);
  // gate 5b: the module's environment does not reach the bytes
  for (const [k, env] of ENVS.entries()) {
    if (!ENV_CASES[name]) break;
    const before = envCalls.n;
    const mp = await MetaPost.create({ bundles: DEFAULT_BUNDLES, logLevel: 'silent', modules: { ghostscriptPdf: withEnv(env) } });
    try {
      for (const p of ENV_CASES[name]) {
        const what = p ? `page ${p}` : 'whole document';
        const r = await mp.ps2pdf({ ps: read(p ? path.join(pageDir, `p${p}-skeleton.ps`) : P('wasm.ps')) });
        check(same(r.pdf ? Buffer.from(r.pdf) : null, read(p ? path.join(pageDir, `p${p}-wasm.pdf`) : P('wasm.pdf'))), `gate 5b: ${what}: environment ${k + 1} gives different bytes`);
        envChecked++;
      }
    } finally { mp.dispose(); }
    check(envCalls.n > before, `gate 5b: environment ${k + 1} never reached the module (no environ_get call)`);
  }
  const nativeSays = diff ? `byte for byte as native Ghostscript's but for one known difference, in ${diffSeen / 2} of ${pages.pageCount + 1} PDFs (${diff.reason})` : `byte for byte as native Ghostscript's, the whole document and ${pages.pageCount} one-page PDFs`;

  if (fails.length) { failed++; console.log(`FAIL ${name}\n  ${fails.join('\n  ')}`); }
  else { passed++; console.log(`ok   ${name} (${n} page${n === 1 ? '' : 's'}; PostScript ${read(P('wasm.ps')).length} bytes; reproducible PDF: ${metaText(meta)})\n     dvips() through the bundles: ${apiSays}\n     ps2pdf() (wasm Ghostscript): ${nativeSays}`); }
}
warmMp?.dispose(); apiMp?.dispose();

for (const n of note) console.log(`links: ${n}`);
console.log('gate 5 (wasm Ghostscript: ps2pdf() on dist/ghostscript-pdf/gs.wasm): ran, with the wasm-vs-native byte gate (the native library and gsc, same arguments and argv[0])');
console.log(`gate 5b (the module's environment): ${envChecked} PDFs from ${ENVS.length} other environments (LANG, USER, HOME, PATH, PWD, _, thisProgram, a 4 KB variable), the same bytes as gate 5's`);
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
