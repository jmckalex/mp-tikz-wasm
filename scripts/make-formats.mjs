// make-formats.mjs — build plain.fmt, etex.fmt and latex.fmt with tex.wasm
// itself (docs/03 §4.5), into build/texmf/web2c. Usage: node scripts/make-formats.mjs [texmfDir] [--only=xetex,xelatex]
// The LuaTeX formats are built by luatex.wasm, and xetex.fmt and xelatex.fmt by
// xetex.wasm when dist/xetex.mjs exists (scripts/build-xetex-wasm.sh). LuaHBTeX's
// lualatex.fmt (luahbtex.wasm, scripts/build-luahbtex-wasm.sh) and plain LuaTeX's
// luatex.fmt go where only their engine looks for them, TeX Live's web2c/<engine>/
// (see FORMATS).
import createTex from '../dist/tex.mjs';
import createLuaTeX from '../dist/luatex.mjs';
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(new URL('..', import.meta.url).pathname);
const ARGS = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const ONLY = process.argv.slice(2).find((a) => a.startsWith('--only='))?.slice(7).split(',');
const TEXMF = path.resolve(ARGS[0] ?? path.join(REPO, 'build/texmf'));
const XETEX = path.join(REPO, 'dist/xetex.mjs');
const createXeTeX = fs.existsSync(XETEX) ? (await import(XETEX)).default : null;
const LUAHBTEX = path.join(REPO, 'dist/luahbtex.mjs');
const createLuaHBTeX = fs.existsSync(LUAHBTEX) ? (await import(LUAHBTEX)).default : null;
const WORK = fs.mkdtempSync(path.join(REPO, 'build', 'fmt-'));
// The formats load US English only. The tree's language.dat lists every language the
// latex-doc bundle has patterns for (LuaLaTeX's babel loads them when a document asks), so
// the format build reads the US English one from web2c/format-config/: the working
// directory comes first on every search path (build-texmf.sh).
const FORMAT_CONFIG = path.join(TEXMF, 'web2c', 'format-config');
if (fs.existsSync(FORMAT_CONFIG)) for (const f of fs.readdirSync(FORMAT_CONFIG)) fs.copyFileSync(path.join(FORMAT_CONFIG, f), path.join(WORK, f));

async function runTex(args, engine = 'pdftex') {
  const out = [];
  let exitCode = -1;
  const M = await (engine === 'luatex' ? createLuaTeX : engine === 'luahbtex' ? createLuaHBTeX : engine === 'xetex' ? createXeTeX : createTex)({
    print: (s) => out.push(s), printErr: (s) => out.push(s),
    noInitialRun: true, thisProgram: `/bin/${engine}`,
    preRun: [(M) => {
      M.ENV.TEXMFCNF = '/texmf/web2c'; M.ENV.SOURCE_DATE_EPOCH = '1735689600'; M.ENV.FORCE_SOURCE_DATE = '1';
      if (engine === 'xetex') { M.ENV.FONTCONFIG_FILE = '/texmf/fonts/conf/fonts.conf'; M.ENV.ICU_DATA = '/texmf/icu'; }
    }],
    onExit: (code) => { exitCode = code; },
  });
  try { M.FS.mkdir('/bin'); } catch {}
  M.FS.writeFile(`/bin/${engine}`, '');
  M.FS.mkdir('/texmf'); M.FS.mount(M.NODEFS, { root: TEXMF }, '/texmf');
  M.FS.mkdir('/work'); M.FS.mount(M.NODEFS, { root: WORK }, '/work');
  M.FS.chdir('/work');
  try { const r = M.callMain(args); if (typeof r === 'number') exitCode = r; }
  catch (e) { if (e && e.name === 'ExitStatus') exitCode = e.status; else throw e; }
  return { exitCode, out: out.join('\n') };
}

// TeX Live builds its etex and latex formats with cp227.tcx (fmtutil.cnf), which makes
// the 8-bit characters, tab and line feed printable: TeX writes them to .aux, .idx and the
// log as they are, not as ^^c3^^b6. TeX reads either back as the same characters, but
// BibTeX and makeindex read those files literally (a UTF-8 citation key, an index entry's
// sort order). The table is dumped in the format. plain.fmt is Knuth's tex, built without.
const TCX = '-translate-file=cp227.tcx';
// TeX Live's per-engine format directories (web2c/<engine>/, as fmtutil writes them) for the
// formats that must not shadow ours by name: plain LuaTeX's luatex.fmt and LuaHBTeX's lualatex.fmt
const ENGINE_DIRS = ['luatex', 'luahbtex'];
const FORMATS = [
  { name: 'plain', args: ['-ini', '-jobname=plain', '-progname=tex', '-interaction=nonstopmode', 'tex.ini'] },
  { name: 'etex',  args: ['-ini', '-etex', TCX, '-jobname=etex', '-progname=etex', '-interaction=nonstopmode', 'etex.ini'] },
  { name: 'latex', args: ['-ini', '-etex', TCX, '-jobname=latex', '-progname=latex', '-interaction=nonstopmode', 'latex.ini'] },
  // the pre-warmed TikZ snapshot: latex.fmt plus pgf, its libraries and pgfplots (needs latex.fmt first)
  { name: 'tikz', args: ['-ini', '-etex', TCX, '-jobname=tikz', '-progname=latex', '-interaction=nonstopmode', 'tikz.ini'] },
  // LuaTeX in DVI mode (TeX Live's dviluatex / dvilualatex), built by luatex.wasm
  { name: 'dviluatex', engine: 'luatex', args: ['-ini', '-jobname=dviluatex', '-progname=dviluatex', '-interaction=nonstopmode', 'dviluatex.ini'] },
  { name: 'dvilualatex', engine: 'luatex', args: ['-ini', '-jobname=dvilualatex', '-progname=dvilualatex', '-interaction=nonstopmode', 'dvilualatex.ini'] },
  // XeTeX, as TeX Live's fmtutil.cnf builds them (no tcx: XeTeX reads and writes UTF-8)
  ...(createXeTeX ? [
    { name: 'xetex', engine: 'xetex', args: ['-ini', '-etex', '-jobname=xetex', '-progname=xetex', '-interaction=nonstopmode', 'xetex.ini'] },
    { name: 'xelatex', engine: 'xetex', args: ['-ini', '-etex', '-jobname=xelatex', '-progname=xelatex', '-interaction=nonstopmode', 'xelatex.ini'] },
  ] : []),
  // Plain LuaTeX in PDF mode, as fmtutil.cnf builds it (`luatex luatex language.def,language.dat.lua
  // luatex.ini`), for hosts that run plain LuaTeX themselves; and TeX Live's lualatex, which
  // fmtutil.cnf builds with LuaHBTeX (`lualatex luahbtex language.dat,language.dat.lua
  // lualatex.ini`): latex()'s engine 'luahblatex'. Each goes in web2c/<engine>/ (TeX Live's
  // layout), where the tree's TEXFORMATS ($TEXMFDOTDIR;$TEXMF/web2c, no subdirectories) never
  // finds it by name: no existing engine or progname can pick them up instead of its own
  // formats, and their runs name them by path (-fmt=/texmf/web2c/luahbtex/lualatex).
  { name: 'luatex', engine: 'luatex', dir: ENGINE_DIRS[0], args: ['-ini', '-jobname=luatex', '-progname=luatex', '-interaction=nonstopmode', 'luatex.ini'] },
  ...(createLuaHBTeX ? [
    { name: 'lualatex', engine: 'luahbtex', dir: ENGINE_DIRS[1], args: ['-ini', '-jobname=lualatex', '-progname=lualatex', '-interaction=nonstopmode', 'lualatex.ini'] },
  ] : []),
];
let failed = 0;
for (const f of FORMATS) {
  if (ONLY && !ONLY.includes(f.name)) continue;
  const t0 = performance.now();
  if (f.after) fs.copyFileSync(path.join(TEXMF, 'web2c', `${f.after}.fmt`), path.join(WORK, `${f.after}.fmt`));   // &latex resolves via TEXFORMATS (. first)
  const r = await runTex(f.args, f.engine);
  const fmt = path.join(WORK, `${f.name}.fmt`);
  const ok = r.exitCode === 0 && fs.existsSync(fmt);
  if (ok) {
    fs.mkdirSync(path.join(TEXMF, 'web2c', f.dir ?? ''), { recursive: true });
    fs.copyFileSync(fmt, path.join(TEXMF, 'web2c', f.dir ?? '', `${f.name}.fmt`));
    console.log(`  ${f.name}.fmt: ${fs.statSync(fmt).size} bytes (${(performance.now() - t0).toFixed(0)} ms)`);
  } else {
    failed++;
    console.log(`  ${f.name}.fmt FAILED (exit ${r.exitCode})`);
    console.log(r.out.split('\n').filter((l) => l.startsWith('!')).slice(0, 10).join('\n'));
  }
}
fs.rmSync(WORK, { recursive: true, force: true });
// The tree's ls-R, written by build-texmf.sh, predates these formats on a clean
// build, and texmf.cnf marks TEXMFDIST with !! (ls-R only), so anything running
// TeX against the tree itself -- make-fontdb, a mounted texmfDir -- found no
// format ("I can't find the format file"). A rebuild never showed it: build-texmf
// copies the previous formats in before writing ls-R. List web2c/ as it now is.
{
  const lsR = path.join(TEXMF, 'ls-R');
  if (fs.existsSync(lsR)) {
    // (not the per-engine directories, web2c/luatex and web2c/luahbtex: their formats are
    // loaded by path, and left out of ls-R no name lookup finds them -- TEXMFDIST is !!)
    const names = fs.readdirSync(path.join(TEXMF, 'web2c')).filter((n) => !ENGINE_DIRS.includes(n)).sort();
    const text = fs.readFileSync(lsR, 'utf8').replace(/(\n\.\/web2c:\n)(?:[^\n]+\n)*/, (_m, head) => head + names.map((n) => n + '\n').join(''));
    fs.writeFileSync(lsR, text);
  }
}
process.exit(failed ? 1 : 0);
