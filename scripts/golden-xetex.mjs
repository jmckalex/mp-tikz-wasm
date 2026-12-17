// golden-xetex.mjs — the XeTeX gate. Every test/golden/xetex/*.tex is typeset twice:
//
//   wasm:   xetex.wasm -no-pdf (xelatex.fmt or xetex.fmt from make-formats.mjs, the build/texmf
//           tree), then xdvipdfmx.wasm on the XDV, as xelatex runs it (`xdvipdfmx -q -E`), and
//           dvisvgm.wasm on the same XDV, as latex() runs it for SVG output;
//   oracle: TeX Live 2025's own xelatex / xetex -no-pdf (with TeX Live's tree and formats), then
//           xdvipdfmx built natively from the same pinned source as the wasm one
//           (scripts/native-xetex.sh), and TeX Live's dvisvgm. TeX Live's installed xdvipdfmx may
//           be a later release (20250410 here; the pinned source is 20250205), whose producer
//           string differs.
//
// Gate 1: the two PDFs are equal byte for byte (both written as doc.pdf, with the same
//         SOURCE_DATE_EPOCH: xdvipdfmx's /ID hashes the output name and the date).
// Gate 2: every page of the wasm PDF, rendered by pdftoppm at 72 dpi, equals the same page of
//         the PDF TeX Live's own xelatex makes end to end (its xelatex with its xdvipdfmx).
// Gate 3: every SVG page dvisvgm.wasm makes from the wasm XDV, rendered by rsvg-convert at 72 dpi,
//         equals the same page of TeX Live's dvisvgm on the oracle's XDV, pixel for pixel. (The
//         SVG bytes are not compared: dvisvgm numbers the fonts in an order that depends on their
//         paths, /texmf/... on one side and TeX Live's on the other.)
//
// `% oracle: fontconfig` on a case's first line: it looks fonts up by family name. On macOS TeX
// Live's xetex looks names up through CoreText, which does not see the texmf tree, so for these
// the oracle is the native fontconfig build of the pinned source (vendor/native-xetex/.../xetex),
// with TeX Live's formats and the directories of TeX Live's texlive-fontconfig.conf; gate 2 then
// compares with that build's own end-to-end PDF.
// `% golden: xetex` on the first line runs plain XeTeX (xetex.fmt) instead of XeLaTeX.
// *.png and *.jpg beside the cases are handed to both sides.
//
//   node scripts/golden-xetex.mjs [case-name-substring...]
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';

const REPO = path.resolve(new URL('..', import.meta.url).pathname);
const CASES = path.join(REPO, 'test/golden/xetex');
const OUT = path.join(REPO, 'test/golden/_out/xetex');
const TEXMF = path.join(REPO, 'build/texmf');
const NX = path.join(REPO, 'vendor/native-xetex');
const NATIVE_XETEX = path.join(NX, 'texk/web2c/xetex');
const NATIVE_DPX = path.join(NX, 'texk/dvipdfm-x/xdvipdfmx');
const only = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const WASM_ONE = process.argv.includes('--wasm-one');   // internal: one wasm run in a child process, so a hang can time out
const EPOCH = { SOURCE_DATE_EPOCH: '1735689600', FORCE_SOURCE_DATE: '1' };
const DPX_ARGS = ['-q', '-E', 'doc.xdv'];   // XeTeX_ext.c: outputdriver = "xdvipdfmx -q -E"
const DVISVGM_ARGS = ['--no-mktexmf', '--exact-bbox', '-v3', '--page=1-', '--no-fonts', '-o', 'doc-%p.svg', 'doc.xdv'];   // core.ts, SVG output

const TLROOT = path.resolve(execFileSync('kpsewhich', ['-var-value', 'TEXMFROOT'], { encoding: 'utf8' }).trim());
const TLDIST = path.resolve(execFileSync('kpsewhich', ['-var-value', 'TEXMFDIST'], { encoding: 'utf8' }).trim());
// the native builds read TeX Live's tree through its texmf.cnf (their own SELFAUTO* point into vendor/)
const NATIVE_ENV = { ...process.env, ...EPOCH, TEXMFCNF: path.join(TLDIST, 'web2c'), TEXMFROOT: TLROOT };
for (const f of [NATIVE_XETEX, NATIVE_DPX, path.join(REPO, 'dist/xetex.mjs'), path.join(REPO, 'dist/xdvipdfmx.mjs'), path.join(TEXMF, 'web2c/xelatex.fmt')])
  if (!fs.existsSync(f)) { console.error(`error: ${f} is missing (scripts/native-xetex.sh, scripts/build-xetex-wasm.sh, make-formats.mjs)`); process.exit(2); }

const assets = fs.readdirSync(CASES).filter((f) => /\.(png|jpe?g)$/i.test(f));
const header = (src) => src.split('\n')[0];
const plain = (src) => /^% golden: xetex\b/.test(header(src));
const fontconfigOracle = (src) => /^% oracle: fontconfig\b/.test(header(src));

function workdir(tag, file) {
  fs.mkdirSync(OUT, { recursive: true });
  const dir = path.join(OUT, `${path.basename(file, '.tex')}-${tag}`);
  fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir);
  fs.copyFileSync(file, path.join(dir, 'doc.tex'));
  for (const a of assets) fs.copyFileSync(path.join(CASES, a), path.join(dir, a));
  return dir;
}
const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f) : null);

// ---- the wasm side ----------------------------------------------------------------------
async function runModule(mod, prog, args, cwd) {
  const create = (await import(path.join(REPO, 'dist', `${mod}.mjs`))).default;
  const out = []; let code = -1;
  const M = await create({
    print: (s) => out.push(s), printErr: (s) => out.push(s), noInitialRun: true, thisProgram: `/bin/${prog}`,
    preRun: [(M) => Object.assign(M.ENV, { TEXMFCNF: '/texmf/web2c', ...EPOCH, FONTCONFIG_FILE: '/texmf/fonts/conf/fonts.conf', ICU_DATA: '/texmf/icu' })],
    onExit: (c) => { code = c; },
  });
  M.FS.mkdir('/bin'); M.FS.writeFile(`/bin/${prog}`, '');
  M.FS.mkdir('/texmf'); M.FS.mount(M.NODEFS, { root: TEXMF }, '/texmf');
  M.FS.mkdir('/work'); M.FS.mount(M.NODEFS, { root: cwd }, '/work'); M.FS.chdir('/work');
  try { const r = M.callMain(args); if (typeof r === 'number') code = r; } catch (e) { if (e?.name === 'ExitStatus') code = e.status; else throw e; }
  return { code, out: out.join('\n') };
}
async function wasm(file, src) {
  const dir = workdir('wasm', file);
  const prog = plain(src) ? 'xetex' : 'xelatex';
  const t0 = performance.now();
  const a = await runModule('xetex', prog, [`-fmt=${prog}`, '-no-pdf', '-interaction=nonstopmode', 'doc.tex'], dir);
  const xdv = fs.existsSync(path.join(dir, 'doc.xdv'));
  const b = xdv ? await runModule('xdvipdfmx', 'xdvipdfmx', DPX_ARGS, dir) : { code: -1, out: 'no XDV' };
  const ms = performance.now() - t0;
  const c = xdv ? await runModule('dvisvgm', 'dvisvgm', DVISVGM_ARGS, dir) : { code: -1, out: 'no XDV' };
  return { dir, ms, xetex: a.code, dpx: b.code, dvisvgm: c.code, pdf: read(path.join(dir, 'doc.pdf')), log: a.out + '\n' + b.out + '\n' + c.out };
}

// ---- the oracle --------------------------------------------------------------------------
function sh(cmd, args, cwd, env) { try { execFileSync(cmd, args, { cwd, env, stdio: 'ignore' }); return 0; } catch (e) { return e.status ?? -1; } }
let fcConf = null;
function fontconfigConf() {   // TeX Live's texlive-fontconfig.conf directories, a private cache
  if (fcConf) return fcConf;
  fs.mkdirSync(OUT, { recursive: true });
  fcConf = path.join(OUT, 'oracle-fonts.conf');
  const dirs = ['opentype', 'truetype', 'type1'].map((d) => `  <dir>${path.join(TLDIST, 'fonts', d)}</dir>`).join('\n');
  fs.writeFileSync(fcConf, `<?xml version="1.0"?>\n<!DOCTYPE fontconfig SYSTEM "fonts.dtd">\n<fontconfig>\n${dirs}\n  <cachedir>${path.join(OUT, 'oracle-fc-cache')}</cachedir>\n</fontconfig>\n`);
  return fcConf;
}
function oracle(file, src) {
  const prog = plain(src) ? 'xetex' : 'xelatex';
  const args = ['-interaction=nonstopmode', '-no-pdf', 'doc.tex'];
  const dir = workdir('oracle', file);
  const full = workdir('tl', file);   // gate 2's reference: the whole pipeline of the same program
  if (fontconfigOracle(src)) {
    const env = { ...NATIVE_ENV, FONTCONFIG_FILE: fontconfigConf() };
    const fmt = path.join(TLROOT, 'texmf-var/web2c/xetex', `${prog}.fmt`);
    sh(NATIVE_XETEX, [`-fmt=${fmt}`, `-progname=${prog}`, ...args], dir, env);
    sh(NATIVE_DPX, DPX_ARGS, dir, env);
    fs.rmSync(full, { recursive: true, force: true }); fs.cpSync(dir, full, { recursive: true });
  } else {
    const env = { ...process.env, ...EPOCH };
    sh(prog, args, dir, env);
    sh(NATIVE_DPX, DPX_ARGS, dir, NATIVE_ENV);
    sh(prog, ['-interaction=nonstopmode', 'doc.tex'], full, env);   // TeX Live's xelatex, its own xdvipdfmx
  }
  sh('dvisvgm', DVISVGM_ARGS, dir, { ...process.env, ...EPOCH });   // TeX Live's
  return { dir, pdf: read(path.join(dir, 'doc.pdf')), full: path.join(full, 'doc.pdf') };
}

// ---- gate 2: pages ------------------------------------------------------------------------
function pages(pdf, dir, tag) {
  execFileSync('pdftoppm', ['-r', '72', '-png', pdf, path.join(dir, tag)]);
  return fs.readdirSync(dir).filter((f) => f.startsWith(tag + '-') && f.endsWith('.png')).sort().map((f) => fs.readFileSync(path.join(dir, f)));
}

// ---- gate 3: SVG pages, as pixels ------------------------------------------------------------
const svgs = (dir) => fs.readdirSync(dir).filter((f) => /^doc-\d+\.svg$/.test(f)).sort((a, b) => parseInt(a.slice(4)) - parseInt(b.slice(4))).map((f) => path.join(dir, f));
function pixels(svg) {   // rsvg-convert's PNG, decoded: its IHDR and its pixel rows
  const png = execFileSync('rsvg-convert', ['-d', '72', '-p', '72', '-b', 'white', svg]);
  let i = 8, ihdr = null; const idat = [];
  while (i < png.length) {
    const n = png.readUInt32BE(i), t = png.toString('latin1', i + 4, i + 8);
    if (t === 'IHDR') ihdr = png.subarray(i + 8, i + 8 + n);
    if (t === 'IDAT') idat.push(png.subarray(i + 8, i + 8 + n));
    i += 12 + n;
  }
  return Buffer.concat([ihdr, zlib.inflateSync(Buffer.concat(idat))]);
}

if (WASM_ONE) {   // child: run one case, report as JSON on stdout
  const file = only[0];
  const w = await wasm(file, fs.readFileSync(file, 'latin1'));
  process.stdout.write(JSON.stringify({ dir: w.dir, ms: w.ms, xetex: w.xetex, dpx: w.dpx, dvisvgm: w.dvisvgm }));
  process.exit(0);
}
function wasmChild(file) {
  try {
    const r = JSON.parse(execFileSync(process.execPath, [new URL(import.meta.url).pathname, '--wasm-one', file], { encoding: 'utf8', timeout: 180000, maxBuffer: 1 << 26 }));
    return { ...r, pdf: read(path.join(r.dir, 'doc.pdf')) };
  } catch (e) { return { dir: '', ms: 0, xetex: e.signal ? `killed (${e.signal}, 180 s)` : 'crashed', dpx: -1, pdf: null }; }
}

let failed = 0;
const files = fs.readdirSync(CASES).filter((f) => f.endsWith('.tex') && (!only.length || only.some((o) => f.includes(o)))).sort();
for (const f of files) {
  const file = path.join(CASES, f);
  const src = fs.readFileSync(file, 'latin1');
  const w = wasmChild(file);
  const o = oracle(file, src);
  let verdict;
  if (!w.pdf) verdict = `FAIL: no wasm PDF (xetex exit ${w.xetex}, xdvipdfmx exit ${w.dpx})`;
  else if (!o.pdf) verdict = 'FAIL: no oracle PDF';
  else if (!w.pdf.equals(o.pdf)) verdict = `FAIL: PDF differs (${w.pdf.length} vs ${o.pdf.length} bytes)`;
  else {
    const a = pages(path.join(w.dir, 'doc.pdf'), w.dir, 'page');
    const b = fs.existsSync(o.full) ? pages(o.full, path.dirname(o.full), 'page') : [];
    const same = a.length === b.length && a.every((p, i) => p.equals(b[i]));
    const sa = svgs(w.dir), sb = svgs(o.dir);
    const svgSame = sa.length > 0 && sa.length === sb.length && sa.every((f, i) => pixels(f).equals(pixels(sb[i])));
    verdict = !same ? `FAIL: pages differ from the end-to-end reference (${a.length} vs ${b.length} pages)`
      : !svgSame ? `FAIL: SVG pages differ from TeX Live's dvisvgm (${sa.length} vs ${sb.length} pages, dvisvgm exit ${w.dvisvgm})`
      : `ok (PDF byte-equal, ${a.length} page${a.length === 1 ? '' : 's'} equal${fontconfigOracle(src) ? ' to the native fontconfig build' : ` to TeX Live's ${plain(src) ? 'xetex' : 'xelatex'}`}; SVG pixel-equal)`;
  }
  if (verdict.startsWith('FAIL')) failed++;
  console.log(`${f.padEnd(34)} ${verdict}  [wasm ${w.ms.toFixed(0)} ms, xetex exit ${w.xetex}]`);
}
console.log(`${files.length - failed}/${files.length} passed`);
process.exit(failed ? 1 : 0);
