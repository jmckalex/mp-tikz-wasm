// golden-luahbtex.mjs — the LuaHBTeX gate. Every test/golden/luahbtex/*.tex is typeset by
//
//   wasm:     mp.latex(src, { engine: 'luahblatex', output: 'pdf' }) on the build/texmf tree
//             (texmfDir): luahbtex.wasm with web2c/luahbtex/lualatex.fmt from make-formats.mjs;
//   native:   LuaHBTeX built natively from the same pinned source (scripts/native-luahbtex.sh,
//             1.21.0), on the same tree, with a lualatex.fmt it dumps itself from that tree as
//             fmtutil.cnf does, and the arguments latex() gives the wasm one;
//   TeX Live: the installed TeX Live's own lualatex (its LuaHBTeX, its tree and format).
//
// Gate 1: the wasm PDF equals the native one byte for byte (same SOURCE_DATE_EPOCH and
//         FORCE_SOURCE_DATE; each case suppresses the /ID, \pdfvariable suppressoptionalinfo 512,
//         which LuaTeX hashes from the time and the working directory).
// Gate 2: every page of the wasm PDF, rendered by pdftoppm at 72 dpi, equals the same page of
//         TeX Live's lualatex's PDF, and pdftotext gives the same text. TeX Live's LuaHBTeX may be a
//         later release (its version is printed); the PDFs' bytes are not compared.
// `% fonts: <path under TeX Live's fonts/>` names fonts the case needs that no bundle has
// (Amiri, Shobhika: OFL, in TeX Live): they are copied from TeX Live into the case's directory,
// for every side. Without TeX Live, or without the font, the case is SKIPPED, loudly.
// `% differs-from: <case>`: the wasm pages must differ from that case's (node versus harf mode).
// Also checked: TeX Live's fmtutil.cnf builds lualatex with luahbtex from lualatex.ini, and
// make-formats.mjs does the same; two dumps of lualatex.fmt by luahbtex.wasm, a clock second
// apart, are byte-identical, and identical to build/texmf's (build-luahbtex-wasm.sh fixes Lua's
// hash seed, which LuaTeX otherwise takes from the clock: HANDOVER loose end 15). The same for
// luatex.wasm's three formats, dviluatex, dvilualatex and plain luatex (build-luatex-wasm.sh
// has the same define).
//
//   node scripts/golden-luahbtex.mjs [case-name-substring...]
//   --mutant=nohb     run the wasm side on 'lualatex' (luatex.wasm, no HarfBuzz): must fail
//   --mutant=fmt-luatex  load a lualatex.fmt dumped by luatex.wasm: must fail
//   --mutant=seed     a luahbtex.wasm built without the fixed seed (relinked in _out): the format
//                     check must fail
//   --mutant=luatex-seed  the same for luatex.wasm: its formats' check must fail
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const REPO = path.resolve(new URL('..', import.meta.url).pathname);
const CASES = path.join(REPO, 'test/golden/luahbtex');
const OUT = path.join(REPO, 'test/golden/_out/luahbtex');
const TEXMF = path.join(REPO, 'build/texmf');
const NATIVE = path.join(REPO, 'vendor/native-luahbtex/texk/web2c/luahbtex');
const EPOCH = { SOURCE_DATE_EPOCH: '1735689600', FORCE_SOURCE_DATE: '1' };
const argv = process.argv.slice(2);
const only = argv.filter((a) => !a.startsWith('--'));
const mutant = argv.find((a) => a.startsWith('--mutant='))?.slice(9);

for (const f of [path.join(REPO, 'dist/index.js'), path.join(REPO, 'dist/luahbtex.mjs'), path.join(TEXMF, 'web2c/luahbtex/lualatex.fmt')])
  if (!fs.existsSync(f)) { console.error(`error: ${f} is missing (build:ts, scripts/build-luahbtex-wasm.sh, make-formats.mjs)`); process.exit(2); }

const tryRun = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; } };
const TLDIST = tryRun('kpsewhich', ['-var-value', 'TEXMFDIST']);
const TL_LUALATEX = tryRun('/bin/sh', ['-c', 'command -v lualatex']);
const TL_VERSION = TL_LUALATEX ? tryRun(TL_LUALATEX, ['--version'])?.split('\n')[0] : null;
const HAVE_NATIVE = fs.existsSync(NATIVE);
console.log(`native oracle: ${HAVE_NATIVE ? `${path.relative(REPO, NATIVE)} (${tryRun(NATIVE, ['--version'])?.split('\n')[0]})` : 'SKIPPED: no native build (scripts/native-luahbtex.sh)'}`);
console.log(`TeX Live:      ${TL_VERSION ? `${TL_LUALATEX}: ${TL_VERSION}` : 'SKIPPED: no lualatex on PATH'}`);
if (mutant) console.log(`MUTANT ${mutant}: this run must fail`);

const header = (src) => src.split('\n').filter((l) => l.startsWith('%'));
const directive = (src, name) => header(src).map((l) => new RegExp(`^% ${name}: (.*)$`).exec(l)?.[1].trim()).filter(Boolean);
const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f) : null);
const sh = (cmd, args, cwd, env) => { try { execFileSync(cmd, args, { cwd, env, stdio: 'ignore', timeout: 300000 }); return 0; } catch (e) { return e.status ?? -1; } };
function workdir(tag, name, src, fonts) {
  const dir = path.join(OUT, `${name}-${tag}`);
  fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'doc.tex'), src);
  for (const f of fonts) fs.copyFileSync(f, path.join(dir, path.basename(f)));
  return dir;
}
const pages = (pdf, dir, tag) => {
  execFileSync('pdftoppm', ['-r', '72', '-png', pdf, path.join(dir, tag)]);
  return fs.readdirSync(dir).filter((f) => f.startsWith(tag + '-') && f.endsWith('.png')).sort().map((f) => fs.readFileSync(path.join(dir, f)));
};
const text = (pdf) => execFileSync('pdftotext', ['-enc', 'UTF-8', pdf, '-'], { encoding: 'utf8' });

// ---- fmtutil.cnf: lualatex is luahbtex's, from lualatex.ini, as make-formats.mjs builds it ----
let failed = 0, skipped = 0;
{
  const cnf = TLDIST && tryRun('kpsewhich', ['fmtutil.cnf']);
  if (!cnf) { console.log('fmtutil recipe              SKIPPED: no TeX Live fmtutil.cnf'); skipped++; }
  else {
    const lines = fs.readFileSync(cnf, 'utf8').split('\n').map((l) => l.trim().split(/\s+/));
    const tl = (fmt) => lines.find((l) => l[0] === fmt);
    const mf = fs.readFileSync(path.join(REPO, 'scripts/make-formats.mjs'), 'utf8');
    const ours = (fmt) => new RegExp(`\\{ name: '${fmt}', engine: '([a-z]+)'[^\\n]*'([a-z]+\\.ini)'`).exec(mf)?.slice(1);
    const want = [['lualatex', 'luahbtex', 'lualatex.ini'], ['luatex', 'luatex', 'luatex.ini']];
    const bad = want.filter(([fmt, eng, ini]) => { const t = tl(fmt), o = ours(fmt); return !t || t[1] !== eng || t[3] !== ini || !o || o[0] !== eng || o[1] !== ini; });
    if (bad.length) failed++;
    console.log(`fmtutil recipe              ${bad.length ? `FAIL: ${bad.map((b) => b[0]).join(', ')} not built as fmtutil.cnf builds it` : `ok (fmtutil.cnf and make-formats.mjs: ${want.map(([f, e, i]) => `${f} = ${e} ${i}`).join('; ')})`}`);
  }
}

// ---- the native oracle's tree: build/texmf through a texmf.cnf with host paths -------------
const NV = path.join(OUT, 'native');
let nativeFmt = null, nativeEnv = null;
if (HAVE_NATIVE) {
  fs.rmSync(NV, { recursive: true, force: true }); fs.mkdirSync(path.join(NV, 'cnf'), { recursive: true });
  for (const d of ['var', 'local', 'home', 'fmt']) fs.mkdirSync(path.join(NV, d));
  const cnf = fs.readFileSync(path.join(TEXMF, 'web2c/texmf.cnf'), 'utf8')
    .replace(/^(\w+\s*=\s*)\/texmf-var$/gm, `$1${NV}/var`).replace(/^(\w+\s*=\s*)\/texmf-local$/gm, `$1${NV}/local`)
    .replace(/^(\w+\s*=\s*)\/home\/texmf$/gm, `$1${NV}/home`).replace(/^(\w+\s*=\s*)\/texmf$/gm, `$1${TEXMF}`);
  fs.writeFileSync(path.join(NV, 'cnf/texmf.cnf'), cnf);
  nativeEnv = { PATH: process.env.PATH, HOME: path.join(NV, 'home'), TEXMFCNF: path.join(NV, 'cnf'), ...EPOCH };
  // latex() seeds TEXMFVAR with the tree's luaotfload name database: so does the oracle
  const seed = path.join(TEXMF, 'luaotfload/luaotfload-names.lua.gz');
  if (fs.existsSync(seed)) { const d = path.join(NV, 'var/luatex-cache/generic/names'); fs.mkdirSync(d, { recursive: true }); fs.copyFileSync(seed, path.join(d, path.basename(seed))); }
  // fmtutil.cnf: lualatex luahbtex language.dat,language.dat.lua lualatex.ini (make-formats.mjs's WORK)
  for (const f of fs.readdirSync(path.join(TEXMF, 'web2c/format-config'))) fs.copyFileSync(path.join(TEXMF, 'web2c/format-config', f), path.join(NV, 'fmt', f));
  sh(NATIVE, ['-ini', '-jobname=lualatex', '-progname=lualatex', '-interaction=nonstopmode', 'lualatex.ini'], path.join(NV, 'fmt'), nativeEnv);
  nativeFmt = path.join(NV, 'fmt/lualatex.fmt');
  if (!fs.existsSync(nativeFmt)) { console.log('native lualatex.fmt         FAIL: the native luahbtex dumped no format'); failed++; nativeFmt = null; }
  else {
    const a = fs.readFileSync(nativeFmt), b = fs.readFileSync(path.join(TEXMF, 'web2c/luahbtex/lualatex.fmt'));
    console.log(`native lualatex.fmt         ${a.equals(b) ? `byte-identical to the wasm one (${a.length} bytes)` : `${a.length} bytes, the wasm one ${b.length} (not compared: it records the tree's paths, /texmf against the host's)`}`);
  }
}

// ---- the format dumps: reproducible on luahbtex.wasm and on luatex.wasm --------------------------
async function dumpFmt(modPath, mod, job, ini) {
  const work = path.join(OUT, `dump-${mod}-${job}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(work, { recursive: true });
  for (const f of fs.readdirSync(path.join(TEXMF, 'web2c/format-config'))) fs.copyFileSync(path.join(TEXMF, 'web2c/format-config', f), path.join(work, f));
  const create = (await import(modPath)).default;
  const M = await create({ print: () => {}, printErr: () => {}, noInitialRun: true, thisProgram: `/bin/${mod}`, preRun: [(M) => Object.assign(M.ENV, { TEXMFCNF: '/texmf/web2c', ...EPOCH })] });
  M.FS.mkdir('/bin'); M.FS.writeFile(`/bin/${mod}`, '');
  M.FS.mkdir('/texmf'); M.FS.mount(M.NODEFS, { root: TEXMF }, '/texmf');
  M.FS.mkdir('/work'); M.FS.mount(M.NODEFS, { root: work }, '/work'); M.FS.chdir('/work');
  try { M.callMain(['-ini', `-jobname=${job}`, `-progname=${job}`, '-interaction=nonstopmode', ini]); } catch { /* exit */ }
  return read(path.join(work, `${job}.fmt`));
}
const nextSecond = () => new Promise((r) => setTimeout(r, 1100));   // time(NULL) has whole seconds
{
  let mod = path.join(REPO, 'dist/luahbtex.mjs');
  if (mutant === 'seed') {   // the same objects, lstate.c recompiled without the define, relinked
    const dir = path.join(OUT, 'mutant-seed');
    fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
    execFileSync('cp', ['-cR', path.join(REPO, 'build/luahbtex'), path.join(dir, 'build')]);
    fs.rmSync(path.join(dir, 'build/obj/lua53-lstate.o'));
    execFileSync(path.join(REPO, 'scripts/build-luahbtex-wasm.sh'), { stdio: 'ignore', env: { ...process.env, LUAHBTEX_OUT: path.join(dir, 'build'), LUAHBTEX_DIST: path.join(dir, 'dist'), LUAHBTEX_SEED: 'none' } });
    mod = path.join(dir, 'dist/luahbtex.mjs');
  }
  const a = await dumpFmt(mod, 'luahbtex', 'lualatex', 'lualatex.ini');
  await nextSecond();
  const b = await dumpFmt(mod, 'luahbtex', 'lualatex', 'lualatex.ini');
  const shipped = read(path.join(TEXMF, 'web2c/luahbtex/lualatex.fmt'));
  const bad = !a || !b ? 'no format dumped' : !a.equals(b) ? `two dumps differ (${a.length} and ${b.length} bytes)`
    : mutant !== 'seed' && !a.equals(shipped) ? `the dumps differ from build/texmf's (${a.length} and ${shipped.length} bytes)` : null;
  if (bad) failed++;
  console.log(`lualatex.fmt reproducible   ${bad ? `FAIL: ${bad}` : `ok (two dumps a second apart, and build/texmf's: ${a.length} bytes, identical)`}`);
}
{
  let mod = path.join(REPO, 'dist/luatex.mjs');
  if (mutant === 'luatex-seed') {   // the same objects, lstate.c recompiled without the define, relinked
    const dir = path.join(OUT, 'mutant-luatex-seed');
    fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
    execFileSync('cp', ['-cR', path.join(REPO, 'build/luatex'), path.join(dir, 'build')]);
    fs.rmSync(path.join(dir, 'build/obj/lua53-lstate.o'));
    execFileSync(path.join(REPO, 'scripts/build-luatex-wasm.sh'), { stdio: 'ignore', env: { ...process.env, LUATEX_OUT: path.join(dir, 'build'), LUATEX_DIST: path.join(dir, 'dist'), LUATEX_SEED: 'none' } });
    mod = path.join(dir, 'dist/luatex.mjs');
  }
  for (const [job, rel] of [['dviluatex', 'web2c/dviluatex.fmt'], ['dvilualatex', 'web2c/dvilualatex.fmt'], ['luatex', 'web2c/luatex/luatex.fmt']]) {
    const a = await dumpFmt(mod, 'luatex', job, `${job}.ini`);
    await nextSecond();
    const b = await dumpFmt(mod, 'luatex', job, `${job}.ini`);
    const shipped = read(path.join(TEXMF, rel));
    const bad = !a || !b ? 'no format dumped' : !a.equals(b) ? `two dumps differ (${a.length} and ${b.length} bytes)`
      : mutant !== 'luatex-seed' && !a.equals(shipped) ? `the dumps differ from build/texmf's (${a.length} and ${shipped.length} bytes)` : null;
    if (bad) failed++;
    console.log(`${`${job}.fmt reproducible`.padEnd(27)} ${bad ? `FAIL: ${bad}` : `ok (luatex.wasm; two dumps a second apart, and build/texmf's: ${a.length} bytes, identical)`}`);
  }
}

// ---- the mutant tree: lualatex.fmt dumped by luatex.wasm --------------------------------------
let texmfDir = TEXMF;
if (mutant === 'fmt-luatex') {
  texmfDir = path.join(OUT, 'mutant-texmf');
  fs.rmSync(texmfDir, { recursive: true, force: true });
  execFileSync('cp', ['-cR', TEXMF, texmfDir]);   // APFS clones
  const create = (await import(path.join(REPO, 'dist/luatex.mjs'))).default;
  const work = path.join(OUT, 'mutant-fmt'); fs.rmSync(work, { recursive: true, force: true }); fs.mkdirSync(work, { recursive: true });
  for (const f of fs.readdirSync(path.join(TEXMF, 'web2c/format-config'))) fs.copyFileSync(path.join(TEXMF, 'web2c/format-config', f), path.join(work, f));
  const M = await create({ print: () => {}, printErr: () => {}, noInitialRun: true, thisProgram: '/bin/luatex', preRun: [(M) => Object.assign(M.ENV, { TEXMFCNF: '/texmf/web2c', ...EPOCH })] });
  M.FS.mkdir('/bin'); M.FS.writeFile('/bin/luatex', '');
  M.FS.mkdir('/texmf'); M.FS.mount(M.NODEFS, { root: texmfDir }, '/texmf');
  M.FS.mkdir('/work'); M.FS.mount(M.NODEFS, { root: work }, '/work'); M.FS.chdir('/work');
  try { M.callMain(['-ini', '-jobname=lualatex', '-progname=lualatex', '-interaction=nonstopmode', 'lualatex.ini']); } catch { /* exit */ }
  fs.copyFileSync(path.join(work, 'lualatex.fmt'), path.join(texmfDir, 'web2c/luahbtex/lualatex.fmt'));
}

const { MetaPost } = await import(path.join(REPO, 'dist/index.js'));
const mp = await MetaPost.create({ logLevel: 'silent', texmfDir });
const engine = mutant === 'nohb' ? 'lualatex' : 'luahblatex';

const files = fs.readdirSync(CASES).filter((f) => f.endsWith('.tex') && (!only.length || only.some((o) => f.includes(o)))).sort();
const wasmPages = new Map();
const differs = [];
for (const f of files) {
  const name = path.basename(f, '.tex');
  const src = fs.readFileSync(path.join(CASES, f), 'utf8');
  const label = name.padEnd(28);
  const fonts = directive(src, 'fonts').flatMap((l) => l.split(/\s+/)).map((p) => (TLDIST ? path.join(TLDIST, 'fonts', p) : null));
  const missing = fonts.filter((p) => !p || !fs.existsSync(p));
  if (missing.length) { console.log(`${label}SKIPPED: font not found (${directive(src, 'fonts').join(' ')}${TLDIST ? '' : '; no TeX Live'})`); skipped++; continue; }
  for (const d of directive(src, 'differs-from')) differs.push([name, d]);

  // wasm, through the API
  const wdir = workdir('wasm', name, src, fonts);
  const files_ = Object.fromEntries(fonts.map((p) => [path.basename(p), fs.readFileSync(p)]));
  const t0 = performance.now();
  const r = await mp.latex(src, { engine, output: 'pdf', files: files_ }).catch((e) => ({ status: 'threw', diagnostics: [{ message: String(e?.message ?? e) }] }));
  const ms = performance.now() - t0;
  if (r.pdf) fs.writeFileSync(path.join(wdir, 'doc.pdf'), r.pdf);
  if (r.texLog) fs.writeFileSync(path.join(wdir, 'doc.log'), r.texLog);
  const wpdf = r.pdf ? Buffer.from(r.pdf) : null;
  if (wpdf) wasmPages.set(name, pages(path.join(wdir, 'doc.pdf'), wdir, 'page'));
  const notes = [];
  let bad = !wpdf ? `no wasm PDF (${r.status}: ${(r.diagnostics ?? []).map((d) => d.message).join(' | ').slice(0, 200)})` : null;

  // gate 1: the native build of the pinned source, byte for byte
  if (!bad) {
    if (!nativeFmt) { notes.push('gate 1 SKIPPED (no native build)'); skipped++; }
    else {
      const ndir = workdir('native', name, src, fonts);
      sh(NATIVE, [`-fmt=${nativeFmt}`, '-progname=lualatex', '-interaction=nonstopmode', '--utc', '-jobname=doc', 'doc.tex'], ndir, nativeEnv);
      const npdf = read(path.join(ndir, 'doc.pdf'));
      if (!npdf) bad = 'no native PDF';
      else if (!npdf.equals(wpdf)) bad = `PDF differs from the native build (${wpdf.length} vs ${npdf.length} bytes)`;
      else notes.push(`PDF byte-equal to native (${wpdf.length} B)`);
    }
  }
  // gate 2: TeX Live's lualatex, page pixels and text
  if (!bad) {
    if (!TL_VERSION) { notes.push('gate 2 SKIPPED (no TeX Live)'); skipped++; }
    else {
      const tdir = workdir('tl', name, src, fonts);
      sh(TL_LUALATEX, ['-interaction=nonstopmode', 'doc.tex'], tdir, { ...process.env, ...EPOCH });
      const tpdf = path.join(tdir, 'doc.pdf');
      if (!fs.existsSync(tpdf)) bad = "no PDF from TeX Live's lualatex";
      else {
        const a = wasmPages.get(name), b = pages(tpdf, tdir, 'page');
        if (a.length !== b.length || a.some((p, i) => !p.equals(b[i]))) bad = `pages differ from TeX Live's lualatex (${a.length} vs ${b.length} pages)`;
        else if (text(path.join(wdir, 'doc.pdf')) !== text(tpdf)) bad = "pdftotext differs from TeX Live's lualatex";
        else notes.push(`${a.length} page${a.length === 1 ? '' : 's'} and text equal to TeX Live's`);
      }
    }
  }
  if (bad) failed++;
  console.log(`${label}${bad ? `FAIL: ${bad}` : `ok (${notes.join('; ')})`}  [wasm ${ms.toFixed(0)} ms]`);
}
for (const [a, b] of differs) {
  const pa = wasmPages.get(a), pb = wasmPages.get(b);
  const label = `${a} != ${b} `;
  if (!pa || !pb) { console.log(`${label}SKIPPED: ${!pa ? a : b} did not run`); skipped++; continue; }
  const same = pa.length === pb.length && pa.every((p, i) => p.equals(pb[i]));
  if (same) failed++;
  console.log(`${label}${same ? 'FAIL: node and HarfBuzz mode set the same pages' : 'ok (node and HarfBuzz mode set different pages)'}`);
}
mp.dispose();
const total = files.length + differs.length + 1;
console.log(`${failed ? `${failed} FAILED` : 'no failures'}; ${skipped ? `${skipped} SKIPPED -- NOT a full pass` : 'nothing skipped'} (${files.length} cases)`);
process.exit(failed ? 1 : 0);
