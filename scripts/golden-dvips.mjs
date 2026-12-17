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
// (src/ts/ps2pdf.ts), argv[0] 'gs' on every side. NATIVE GHOSTSCRIPT STAND-IN: the pinned
// gs.wasm is the lean variant, without pdfwrite, so the native library of the same pinned tree
// (vendor/ghostscript/native/libgs.10.08.dylib, -ffp-contract=off like the wasm one) runs
// instead, through its C API (scripts/gs-native.py), a fresh instance per conversion. The wasm
// Ghostscript step (gate 5) waits for a pinned build with pdfwrite, and says so.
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
// Gate 5 (wasm Ghostscript): ps2pdf() (dist/index.js) on the pinned gs.wasm, for the whole
//         document and each page: the same bytes on a rerun and from a fresh instance as from a
//         warm one; one page per page; pixels equal to the stand-in's; every font embedded;
//         pdftotext equal to TeX Live's side. Skipped, with the reason, while the pinned module
//         has no pdfwrite.
//
//   node scripts/golden-dvips.mjs [case-name-substring...]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const REPO = path.resolve(new URL('..', import.meta.url).pathname);
const CASES = path.join(REPO, 'test/golden/dvips');
const OUT = path.join(REPO, 'test/golden/_out/dvips');
const LIBGS = path.join(REPO, 'vendor/ghostscript/native/libgs.10.08.dylib');
const only = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const EPOCH = '1735689600';                         // 2025-01-01T00:00:00Z, as latex()'s date: 'fixed'
const STAND_IN = 'native Ghostscript stand-in; the wasm Ghostscript step waits for a pinned build with pdfwrite';

const TLROOT = path.resolve(execFileSync('kpsewhich', ['-var-value', 'SELFAUTOPARENT'], { encoding: 'utf8' }).trim());
const TLBIN = path.join(TLROOT, 'bin', fs.readdirSync(path.join(TLROOT, 'bin'))[0]);
const TLDVIPS = path.join(TLBIN, 'dvips');
for (const f of [TLDVIPS, LIBGS, path.join(REPO, 'dist/dvips.mjs'), path.join(REPO, 'dist/dvi-pages.js'), path.join(REPO, 'dist/ps2pdf.js')])
  if (!fs.existsSync(f)) { console.error(`error: ${f} is missing (scripts/build-dvips-wasm.sh, npm run build:ts, scripts/vendor-ghostscript.sh)`); process.exit(2); }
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

// ---- Ghostscript (stand-in), poppler ----------------------------------------------------
const gsNative = (args, cwd) => run('python3', ['-I', path.join(REPO, 'scripts/gs-native.py'), LIBGS, ...args], cwd, { PATH: '/usr/bin:/bin', HOME: path.join(cwd, 'home') });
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

// ---- the wasm Ghostscript: ps2pdf() on the pinned dist/ghostscript/gs.wasm -------------------
const GS_OPTIONS = { ghostscript: true };
const wasm = { warm: null, fresh: null, skip: null };
async function wasmGs() {
  if (wasm.warm || wasm.skip) return !!wasm.warm;
  const { MetaPost, DEFAULT_BUNDLES } = await import(path.join(REPO, 'dist/index.js'));
  wasm.create = () => MetaPost.create({ bundles: DEFAULT_BUNDLES, logLevel: 'silent', ...GS_OPTIONS });
  const mp = await wasm.create();
  const probe = await mp.ps2pdf({ ps: '%!PS\nshowpage\n' });
  if (!probe.pdf) { wasm.skip = probe.diagnostics.map((d) => d.message).join('; ') || 'ps2pdf() wrote no PDF'; mp.dispose(); return false; }
  wasm.warm = mp;
  return true;
}
async function wasmFresh() { wasm.fresh?.dispose(); return (wasm.fresh = await wasm.create()); }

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
  if (apiMp) return apiMp;
  const { MetaPost, DEFAULT_BUNDLES } = await import(path.join(REPO, 'dist/index.js'));
  return (apiMp = await MetaPost.create({ bundles: [...DEFAULT_BUNDLES, 'ghostscript'], logLevel: 'silent' }));
}
const withoutCommandLine = (b) => Buffer.from(b).toString('latin1').replace(/^%DVIPSCommandLine:.*\n(?:%\+.*\n)*/m, '');

// ---- the cases --------------------------------------------------------------------------
const files = fs.readdirSync(CASES).filter((f) => f.endsWith('.tex') && (!only.length || only.some((o) => f.includes(o)))).sort();
const assets = fs.readdirSync(CASES).filter((f) => !f.endsWith('.tex'));
let failed = 0, passed = 0;
const note = [];
console.log(`PDF steps: ${STAND_IN}`);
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

  // gate 2: wasm dvips + Ghostscript 10.08.0 (stand-in) against TeX Live dvips + Homebrew's Ghostscript 10.07.0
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

  // gate 5: the wasm Ghostscript, through ps2pdf()
  if (await wasmGs()) {
    const conv = async (mp, file) => (await mp.ps2pdf({ ps: fs.readFileSync(file) })).pdf;
    const warm = await conv(wasm.warm, P('wasm.ps')), again = await conv(wasm.warm, P('wasm.ps'));
    const fresh = await conv(await wasmFresh(), P('wasm.ps'));
    check(!!warm && same(Buffer.from(warm), Buffer.from(again)), 'gate 5: whole document: a rerun gives different bytes');
    check(!!warm && same(Buffer.from(warm), Buffer.from(fresh ?? [])), 'gate 5: whole document: a fresh instance gives different bytes from a warm one');
    if (warm) {
      fs.writeFileSync(P('wasm.pdf'), warm);
      check(pdfPages(P('wasm.pdf')) === n, `gate 5: ${pdfPages(P('wasm.pdf'))} pages, not ${n}`);
      for (let p = 1; p <= n; p++) check(same(raster(P('wasm.pdf'), p), raster(whole, p)), `gate 5: page ${p} pixels differ from the stand-in's`);
      check(!embedded(P('wasm.pdf'), 'gate 5'), embedded(P('wasm.pdf'), 'gate 5'));
      check(text(P('wasm.pdf')) === text(P('tl-repro.pdf')), "gate 5: pdftotext differs from TeX Live's side");
      check(!metadata(P('wasm.pdf')).dates.length && !metadata(P('wasm.pdf')).id && !metadata(P('wasm.pdf')).xmp, `gate 5: ${metaText(metadata(P('wasm.pdf')))}`);
    }
    for (let p = 1; p <= pages.pageCount; p++) {
      const ps = path.join(pageDir, `p${p}-skeleton.ps`);
      const a = await conv(wasm.warm, ps), b = await conv(wasm.warm, ps);
      check(!!a && same(Buffer.from(a), Buffer.from(b ?? [])), `gate 5: page ${p}: a rerun gives different bytes`);
      if (p === 1) check(!!a && same(Buffer.from(a), Buffer.from((await conv(await wasmFresh(), ps)) ?? [])), 'gate 5: page 1: a fresh instance gives different bytes from a warm one');
      if (!a) continue;
      const f = path.join(pageDir, `p${p}-wasm.pdf`); fs.writeFileSync(f, a);
      check(pdfPages(f) === 1, `gate 5: page ${p}: the PDF has ${pdfPages(f)} pages`);
      check(same(raster(f, 1), raster(P('wasm.pdf'), p)), `gate 5: page ${p}: pixels differ from page ${p} of the whole document`);
      check(same(raster(f, 1), raster(path.join(pageDir, `p${p}.pdf`), 1)), `gate 5: page ${p}: pixels differ from the stand-in's`);
      check(!embedded(f, `gate 5: page ${p}`), embedded(f, `gate 5: page ${p}`));
    }
    // WASM-VS-NATIVE BYTE GATE (not yet): the wasm PDF equal, byte for byte, to the native
    // library's. It waits for the lean-pdf pin (a second section of vendor/GHOSTSCRIPT.lock)
    // and the native library built from the same source and configuration: as Ghostscript is
    // committed, a 64-bit native build and wasm32 differ in the subset prefixes (a ulong hash,
    // gdevpdtb.c pdf_add_subset_prefix), and the CFF glyph order depends on the devices a build has.
  }

  if (fails.length) { failed++; console.log(`FAIL ${name}\n  ${fails.join('\n  ')}`); }
  else { passed++; console.log(`ok   ${name} (${n} page${n === 1 ? '' : 's'}; PostScript ${read(P('wasm.ps')).length} bytes; reproducible PDF: ${metaText(meta)})\n     dvips() through the bundles: ${apiSays}`); }
}
wasm.warm?.dispose(); wasm.fresh?.dispose(); apiMp?.dispose();

for (const n of note) console.log(`links: ${n}`);
if (wasm.skip) console.log(`gate 5 (wasm Ghostscript, gs.wasm -> PDF): skipped: ${wasm.skip}; the PDF gates above ran on the ${STAND_IN}`);
else console.log('gate 5 (wasm Ghostscript, gs.wasm -> PDF): ran; wasm-vs-native bytes: not gated, waits for the lean-pdf pin and its native library');
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
