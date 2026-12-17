#!/usr/bin/env node
// golden-mf.mjs — the byte gate for Metafont and GFtoPK (mf.wasm, gftopk.wasm; makePk()):
// GF, TFM and PK files, byte for byte, against TeX Live 2025's own mf-nowin, gftopk and
// mktexpk, and against the native mf-nowin and gftopk built from the pinned source
// (scripts/native-metafont.sh).
//
//   1. The base. mf.base dumped as fmtutil dumps it (`-ini -jobname=mf -progname=mf
//      -translate-file=cp227.tcx mf.ini`) from the same files in the working directory: by
//      the pinned native mf, by TeX Live's, and the prebuilt dist/metafont/mf.base, which
//      make-mf-base.mjs dumped with dist/mf.wasm, and a fresh dump by it. All four must be one
//      file. TeX Live's base dumped through its own paths is compared too: it differs only by
//      the paths Metafont keeps in its string pool, which no output carries.
//   2. The fonts. For each case (cmr10, bbm10 and eiadcr10 in mode ljfour at 600 dpi, at
//      magstep 0, 0.5 and 1: 600, 657 and 720 dpi; cmr10 and bbm10 in mode cx at 300 and 360
//      dpi), Metafont run as mktexpk runs it (`\mode:=M; mag:=MAG; nonstopmode; input F`, MAG
//      as kpathsea computes it), then `gftopk ./F.DPIgf F.DPIpk`:
//        TeX Live    mf-nowin and gftopk, files found through TeX Live's own paths (-recorder
//                    lists them; they are the files the other runs get)
//        pinned      the native build of the pinned source, the files in its directory
//        wasm        makePk() with the prebuilt base, and makePk() on an instance that dumps
//                    its base on first use; the files in `files`
//        mktexpk     TeX Live's mktexpk itself, with makePk()'s --mag
//      GF, TFM and PK must be the same bytes everywhere (mktexpk leaves only the PK); the GF
//      and PK names those mktexpk uses; the transcript the pinned mf's, byte for byte, and
//      TeX Live's once its paths are taken out.
//   3. kpathsea's own call. TeX Live's dvips, with no font map (so every font is a bitmap),
//      on a plain TeX DVI that has each font at those sizes, runs mktexpk through kpathsea:
//      the command lines it logs must be the ones makePk() computes, and the PK files the ones
//      makePk() wrote.
//   4. The date. Both sides take it from SOURCE_DATE_EPOCH (FORCE_SOURCE_DATE=1); another
//      epoch must change the GF and PK (their comment, "METAFONT output 2026.01.01:0000") and
//      not the TFM, the same way on both sides.
//   5. Mutants, which the gate must catch: another 600-dpi mode, another magstep, another
//      resolution, a stale base (modes.mf with ljfour's blacker .6 for .25), a damaged base.
//
// Native runs get a scratch TEXMFVAR, TMPDIR and MT_DESTROOT under build/golden-mf, so nothing
// is written to the user's texmf trees. A part whose program or font is missing is SKIPPED,
// with the reason. Run after `npm run build:mf` (and build:ts, build:texmf).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// Node 23 can deadlock when its event loop is empty while a module compiles: the main thread waits in
// DrainTasks for V8's background tasks, and a background compile waits for the main thread to collect
// garbage (seen twice here, sampled: CollectionBarrier::AwaitCollectionBackground against
// TaskQueue::BlockingDrain). A timer keeps the loop alive, so the main thread never blocks there.
const keepAlive = setInterval(() => {}, 1 << 30);
const REPO = path.resolve(new URL('..', import.meta.url).pathname);
const DIST = path.join(REPO, 'dist');
const KIT = path.join(DIST, 'metafont');
const WORK = path.join(REPO, 'build/golden-mf');
const NATIVE = path.join(REPO, 'vendor/native-metafont/texk/web2c');
const EPOCH = 1735689600, EPOCH2 = 1767225600;   // 2025-01-01 (the API's fixed date), 2026-01-01

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const short = (b) => (b ? sha(b).slice(0, 12) : 'none');
let passed = 0, failed = 0, skipped = 0;
const report = { checks: [], timings: {}, bases: {} };
function check(name, ok, detail = '') {
  report.checks.push({ name, ok, detail });
  if (ok) passed++; else failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
}
function skip(name, reason) {
  report.checks.push({ name, skipped: reason });
  skipped++;
  console.log(`SKIPPED ${name}: ${reason}`);
}
const same = (...bs) => bs.every((b) => b && bs[0] && Buffer.compare(Buffer.from(b), Buffer.from(bs[0])) === 0);
const read = (f) => (fs.existsSync(f) ? new Uint8Array(fs.readFileSync(f)) : null);

for (const f of ['index.js', 'metafont.js', 'mf.mjs', 'mf.wasm', 'gftopk.mjs', 'gftopk.wasm', 'metafont/mf.base', 'metafont/mf.ini', 'metafont/plain.mf', 'metafont/modes.mf', 'metafont/cp227.tcx']) {
  if (!fs.existsSync(path.join(DIST, f))) { console.error(`error: dist/${f} is missing (npm run build:ts; npm run build:mf)`); process.exit(2); }
}
const { MetaPost } = await import(pathToFileURL(path.join(DIST, 'index.js')).href);
const { dumpMetafontBase, maketexMag, mfCommand, MF_BASE_ARGS, kpseMagstepFix } = await import(pathToFileURL(path.join(DIST, 'metafont.js')).href);
const createMf = (await import(pathToFileURL(path.join(DIST, 'mf.mjs')).href)).default;

const which = (p) => { const r = spawnSync('sh', ['-c', `command -v ${p}`], { encoding: 'utf8' }); return r.status === 0 ? r.stdout.trim() : null; };
const TL = Object.fromEntries(['mf-nowin', 'gftopk', 'mktexpk', 'kpsewhich', 'tex', 'dvips'].map((p) => [p, which(p)]));
const haveTL = TL['mf-nowin'] && TL.gftopk && TL.kpsewhich;
const havePinned = fs.existsSync(path.join(NATIVE, 'mf-nowin')) && fs.existsSync(path.join(NATIVE, 'gftopk'));
if (haveTL) console.log(`TeX Live: ${spawnSync(TL['mf-nowin'], ['--version'], { encoding: 'utf8' }).stdout.split('\n')[0]}, ${spawnSync(TL.gftopk, ['--version'], { encoding: 'utf8' }).stdout.split('\n')[0]}`);
if (havePinned) console.log(`pinned:   ${spawnSync(path.join(NATIVE, 'mf-nowin'), ['--version'], { encoding: 'utf8' }).stdout.split('\n')[0]}, ${spawnSync(path.join(NATIVE, 'gftopk'), ['--version'], { encoding: 'utf8' }).stdout.split('\n')[0]}`);

fs.rmSync(WORK, { recursive: true, force: true });
for (const d of ['texmf-var', 'tmp', 'cnf', 'kit']) fs.mkdirSync(path.join(WORK, d), { recursive: true });
fs.copyFileSync(path.join(REPO, 'build/texmf/web2c/texmf.cnf'), path.join(WORK, 'cnf/texmf.cnf'));
fs.copyFileSync(path.join(KIT, 'cp227.tcx'), path.join(WORK, 'kit/cp227.tcx'));

// the environment of every native run: the date pinned, scratch places to write, no mktex* but mktexpk's own
const env0 = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(SOURCE_DATE_EPOCH|FORCE_SOURCE_DATE|MFINPUTS|MFBASES|TEXMFCNF|WEB2C|TEXMFVAR|MT_|MKTEX|KPATHSEA_|MAKETEX_)/.test(k)));
const nativeEnv = (extra = {}) => ({ ...env0, SOURCE_DATE_EPOCH: String(EPOCH), FORCE_SOURCE_DATE: '1', TEXMFVAR: path.join(WORK, 'texmf-var'), TMPDIR: path.join(WORK, 'tmp'), MKTEXMF: '0', MKTEXTFM: '0', MKTEXFMT: '0', ...extra });
const pinnedEnv = (extra = {}) => nativeEnv({ TEXMFCNF: path.join(WORK, 'cnf'), MFINPUTS: '.', MFBASES: '.', WEB2C: path.join(WORK, 'kit'), ...extra });
function run(cmd, args, cwd, env) {
  fs.mkdirSync(cwd, { recursive: true });
  const r = spawnSync(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'latin1' });
  return { status: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}
const t = () => performance.now();

// ---- 1. the base ---------------------------------------------------------------------------
console.log('\n== 1. mf.base');
const kit = Object.fromEntries(['mf.ini', 'plain.mf', 'modes.mf', 'cp227.tcx'].map((n) => [n, read(path.join(KIT, n))]));
const prebuilt = read(path.join(KIT, 'mf.base'));
const mountTexmf = (M) => { M.FS.mkdir('/texmf'); M.FS.mount(M.NODEFS, { root: path.join(REPO, 'build/texmf') }, '/texmf'); };
const redump = await dumpMetafontBase(createMf, kit, { setup: mountTexmf });
report.bases.prebuilt = { sha256: sha(prebuilt), size: prebuilt.length };
report.timings.wasmDumpMs = Math.round(redump.ms);
check('wasm: a fresh dump is the prebuilt dist/metafont/mf.base', same(redump.base, prebuilt), `${short(prebuilt)}, ${prebuilt.length} B, dumped in ${redump.ms.toFixed(0)} ms`);
const stageBaseSources = (dir) => { fs.mkdirSync(dir, { recursive: true }); for (const n of ['mf.ini', 'plain.mf', 'modes.mf']) fs.writeFileSync(path.join(dir, n), kit[n]); };
let pinnedBase = null, tlBase = null;
const tlBaseDir = path.join(WORK, 'base-tl');
if (havePinned) {
  const dir = path.join(WORK, 'base-pinned'); stageBaseSources(dir);
  run(path.join(NATIVE, 'mf-nowin'), MF_BASE_ARGS, dir, pinnedEnv());
  pinnedBase = read(path.join(dir, 'mf.base'));
  report.bases.pinned = { sha256: pinnedBase && sha(pinnedBase) };
  check('pinned native: the same base', same(pinnedBase, prebuilt), short(pinnedBase));
  const a = new TextDecoder().decode(read(path.join(dir, 'mf.log')) ?? new Uint8Array()).replace(/^\(.*cp227\.tcx\)$/m, '(cp227.tcx)');
  const b = redump.transcript.replace(/^\(.*cp227\.tcx\)$/m, '(cp227.tcx)');
  check('pinned native: the same dump transcript (the .tcx path aside)', a === b && a.length > 0);
} else skip('pinned native base', 'vendor/native-metafont is not built (scripts/native-metafont.sh)');
if (haveTL) {
  const dir = path.join(WORK, 'base-tl-staged'); stageBaseSources(dir);
  run(TL['mf-nowin'], MF_BASE_ARGS, dir, nativeEnv({ MFINPUTS: '.' }));
  const staged = read(path.join(dir, 'mf.base'));
  report.bases.tlStaged = { sha256: staged && sha(staged) };
  check('TeX Live, from the same files: the same base', same(staged, prebuilt), short(staged));
  // as fmtutil makes it: everything found through TeX Live's paths. The mktexpk runs below use this one.
  run(TL['mf-nowin'], MF_BASE_ARGS, tlBaseDir, nativeEnv());
  tlBase = read(path.join(tlBaseDir, 'mf.base'));
  const strings = (f) => /(\d+) strings of total length (\d+)/.exec(fs.readFileSync(f, 'latin1'))?.slice(1).join('/');
  report.bases.tlNatural = { sha256: tlBase && sha(tlBase), size: tlBase?.length, strings: strings(path.join(tlBaseDir, 'mf.log')) };
  check("TeX Live, through its own paths: a base that differs only in the pool's file paths",
    !!tlBase && tlBase.length > prebuilt.length && strings(path.join(tlBaseDir, 'mf.log')) !== strings(path.join(dir, 'mf.log')),
    `${short(tlBase)}, ${tlBase?.length} B, strings/length ${strings(path.join(tlBaseDir, 'mf.log'))} against ${strings(path.join(dir, 'mf.log'))} (the outputs from it are compared in 2)`);
} else skip('TeX Live bases', 'TeX Live (mf-nowin, gftopk, kpsewhich) is not on PATH');

// ---- 2. the fonts ----------------------------------------------------------------------------
console.log('\n== 2. GF, TFM and PK');
const CASES = [
  ...['cmr10', 'bbm10', 'eiadcr10'].flatMap((font) => [600, 657, 720].map((dpi) => ({ font, mode: 'ljfour', bdpi: 600, dpi }))),
  { font: 'cmr10', mode: 'cx', bdpi: 300, dpi: 300 },
  { font: 'bbm10', mode: 'cx', bdpi: 300, dpi: 360 },
];
const mpPre = await MetaPost.create({ logLevel: 'silent' });
const mpDump = await MetaPost.create({ logLevel: 'silent' });
const sources = new Map();   // font -> { name: bytes }, the files TeX Live's mf read
const wasmOut = new Map();   // case name -> makePk result (prebuilt)
report.timings.makePk = {};
let firstDump = true;
for (const c of CASES) {
  const name = `${c.font}-${c.mode}-${c.dpi}`;
  const mag = maketexMag(c.dpi, c.bdpi);
  const cmd = mfCommand(c.mode, mag, c.font);
  const gfName = `${c.font}.${c.dpi}gf`, pkName = `${c.font}.${c.dpi}pk`;
  if (kpseMagstepFix(c.dpi, c.bdpi) !== c.dpi) check(`${name}: ${c.dpi} is a true magstep of ${c.bdpi}`, false);
  if (!haveTL) { skip(name, 'TeX Live is not on PATH: no font sources and no reference'); continue; }
  const src = spawnSync(TL.kpsewhich, ['-format=mf', `${c.font}.mf`], { encoding: 'utf8' }).stdout.trim();
  if (!src) { skip(name, `TeX Live has no ${c.font}.mf`); continue; }
  // TeX Live, as mktexpk runs it
  const tlDir = path.join(WORK, 'tl', name);
  const tl = run(TL['mf-nowin'], ['-progname=mf', '-recorder', ...cmd], tlDir, nativeEnv({ MFBASES: tlBaseDir }));
  run(TL.gftopk, [`./${gfName}`, pkName], tlDir, nativeEnv());
  const ref = { gf: read(path.join(tlDir, gfName)), tfm: read(path.join(tlDir, `${c.font}.tfm`)), pk: read(path.join(tlDir, pkName)), log: read(path.join(tlDir, `${c.font}.log`)) };
  if (!ref.gf || !ref.pk) { check(`${name}: TeX Live made the font`, false, `mf exit ${tl.status}`); continue; }
  if (!sources.has(c.font)) {
    const files = {};
    const fls = fs.readFileSync(path.join(tlDir, `${c.font}.fls`), 'latin1').split('\n').filter((l) => /^INPUT .*\.mf$/.test(l)).map((l) => l.slice(6));
    for (const f of [...new Set(fls)]) {
      const b = path.basename(f);
      if (files[b] && !same(files[b], read(f))) check(`${c.font}: two different sources named ${b}`, false);
      files[b] = read(f);
    }
    sources.set(c.font, files);
    report[`sources:${c.font}`] = Object.fromEntries(Object.entries(files).map(([n, b]) => [n, b.length]));
  }
  const files = sources.get(c.font);
  const results = { tl: ref };
  // the pinned native build, the sources in its directory
  if (havePinned && pinnedBase) {
    const dir = path.join(WORK, 'pinned', name); fs.mkdirSync(dir, { recursive: true });
    for (const [n, b] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), b);
    fs.writeFileSync(path.join(dir, 'mf.base'), pinnedBase);
    run(path.join(NATIVE, 'mf-nowin'), ['-progname=mf', ...cmd], dir, pinnedEnv());
    run(path.join(NATIVE, 'gftopk'), [`./${gfName}`, pkName], dir, pinnedEnv());
    results.pinned = { gf: read(path.join(dir, gfName)), tfm: read(path.join(dir, `${c.font}.tfm`)), pk: read(path.join(dir, pkName)), log: read(path.join(dir, `${c.font}.log`)) };
  }
  // wasm: makePk with the prebuilt base, and on an instance that dumps its own on first use
  const t0 = t();
  const pre = await mpPre.makePk({ font: c.font, mode: c.mode, dpi: c.dpi, bdpi: c.bdpi, files, base: 'prebuilt' });
  report.timings.makePk[name] = { totalMs: Math.round(t() - t0), mfMs: Math.round(pre.stats.mfMs), gftopkMs: Math.round(pre.stats.gftopkMs) };
  const t1 = t();
  const dmp = await mpDump.makePk({ font: c.font, mode: c.mode, dpi: c.dpi, bdpi: c.bdpi, files, base: 'dump' });
  if (firstDump) { report.timings.firstUseDumpMs = Math.round(dmp.stats.baseMs ?? 0); report.timings.firstMakePkWithDumpMs = Math.round(t() - t1); firstDump = false; }
  await mpPre.removeFiles(); await mpDump.removeFiles();
  wasmOut.set(name, pre);
  check(`${name}: makePk() ok, as mktexpk's command`, pre.status === 'ok' && dmp.status === 'ok' && pre.mag === mag && JSON.stringify(pre.command) === JSON.stringify(cmd) && pre.gfName === gfName && pre.pkName === pkName,
    `${pre.status}/${dmp.status}, mag ${pre.mag}, ${pre.gfName}, ${pre.pkName}`);
  results.wasm = { gf: pre.gf, tfm: pre.tfm, pk: pre.pk, log: new TextEncoder().encode(pre.log) };
  results.wasmDump = { gf: dmp.gf, tfm: dmp.tfm, pk: dmp.pk, log: new TextEncoder().encode(dmp.log) };
  // mktexpk itself
  if (TL.mktexpk) {
    const dest = path.join(WORK, 'mktexpk-dest');
    fs.mkdirSync(dest, { recursive: true });   // mktexnam writes in MT_DESTROOT only if it exists; else in the current directory
    const m = run(TL.mktexpk, ['--mfmode', c.mode, '--bdpi', String(c.bdpi), '--mag', mag, '--dpi', String(c.dpi), c.font], path.join(WORK, 'mktexpk-cwd'), nativeEnv({ MFBASES: tlBaseDir, MT_DESTROOT: dest }));
    const out = m.out.trim().split('\n').pop() ?? '';
    results.mktexpk = { pk: out && fs.existsSync(out) ? read(out) : null };
    check(`${name}: mktexpk's PK is ${pkName} under ${c.mode}/`, path.basename(out) === pkName && out.startsWith(dest) && out.includes(`/${c.mode}/`), path.relative(WORK, out) || `exit ${m.status}: ${m.err.split('\n').slice(-3).join(' ')}`);
  } else skip(`${name}: mktexpk`, 'TeX Live has no mktexpk');
  const who = Object.keys(results);
  for (const kind of ['gf', 'tfm', 'pk']) {
    const have = who.filter((w) => kind === 'pk' || w !== 'mktexpk');
    check(`${name}: ${kind.toUpperCase()} identical (${have.join(', ')})`, same(...have.map((w) => results[w][kind])), have.map((w) => `${w} ${short(results[w][kind])}`).join(', '));
  }
  if (results.pinned) check(`${name}: transcript identical to the pinned native's`, same(results.pinned.log, results.wasm.log, results.wasmDump.log));
  // Metafont breaks transcript lines at max_print_line (79) wherever it is; join those first
  const strip = (b) => new TextDecoder().decode(b).split('\n').reduce((acc, l, i, a) => acc + l + (l.length === 79 && i < a.length - 1 ? '' : '\n'), '')
    .replace(/\(\/[^ ()]*\/([^/ ()]+\.mf)/g, '($1').replace(/\s+/g, ' ');
  check(`${name}: transcript as TeX Live's, its paths taken out`, strip(ref.log) === strip(results.wasm.log));
}
mpPre.dispose(); mpDump.dispose();

// ---- 3. kpathsea's own call, from dvips --------------------------------------------------------
console.log("\n== 3. mktexpk as kpathsea calls it (TeX Live's dvips)");
if (!haveTL || !TL.tex || !TL.dvips || !TL.mktexpk) skip('kpathsea and mktexpk', 'TeX Live has no tex, dvips or mktexpk');
else {
  for (const [mode, bdpi, fonts] of [['ljfour', 600, [['cmr10', ['', 'scaled\\magstephalf', 'scaled\\magstep1']], ['bbm10', ['', 'scaled\\magstephalf', 'scaled\\magstep1']], ['eiadcr10', ['', 'scaled\\magstephalf', 'scaled\\magstep1']]]],
                                      ['cx', 300, [['cmr10', ['']], ['bbm10', ['scaled\\magstep1']]]]]) {
    const dir = path.join(WORK, `dvips-${mode}`);
    fs.mkdirSync(dir, { recursive: true });
    let doc = '', n = 0;
    for (const [font, sizes] of fonts) for (const s of sizes) { const id = `mf${String.fromCharCode(65 + n++)}`; doc += `\\font\\${id}=${font} ${s} \\${id} A\n`; }
    fs.writeFileSync(path.join(dir, 'doc.tex'), `${doc}\\bye\n`);
    fs.writeFileSync(path.join(dir, 'empty.map'), '');
    const tx = run(TL.tex, ['-interaction=batchmode', 'doc.tex'], dir, nativeEnv());
    const dest = path.join(WORK, `dvips-dest-${mode}`);
    fs.mkdirSync(dest, { recursive: true });
    const dv = run(TL.dvips, ['-u', 'empty.map', '-mode', mode, '-D', String(bdpi), '-o', 'doc.ps', 'doc.dvi'], dir, nativeEnv({ MFBASES: tlBaseDir, MT_DESTROOT: dest }));
    const calls = [...dv.err.matchAll(/kpathsea: Running (mktexpk .*)$/gm)].map((m) => m[1].trim()).sort();
    // a font TeX Live ships a PK of (cmr10 at ljfour 600) is found, not made
    const shipped = (c) => spawnSync(TL.kpsewhich, [`-mode=${c.mode}`, `-dpi=${c.dpi}`, '-format=pk', c.font], { encoding: 'utf8', env: nativeEnv({ MKTEXPK: '0' }) }).stdout.trim();
    const want = CASES.filter((c) => c.mode === mode && !shipped(c)).map((c) => `mktexpk --mfmode ${mode} --bdpi ${bdpi} --mag ${maketexMag(c.dpi, bdpi)} --dpi ${c.dpi} ${c.font}`).sort();
    check(`dvips -mode ${mode} -D ${bdpi}: kpathsea runs mktexpk with makePk()'s arguments`, tx.status === 0 && JSON.stringify(calls) === JSON.stringify(want), calls.length ? calls.join('; ') : `tex exit ${tx.status}, dvips exit ${dv.status}`);
    for (const c of CASES.filter((x) => x.mode === mode)) {
      const name = `${c.font}-${c.mode}-${c.dpi}`;
      const pk = spawnSync('find', [dest, '-name', `${c.font}.${c.dpi}pk`], { encoding: 'utf8' }).stdout.trim().split('\n')[0];
      const w = wasmOut.get(name);
      if (!w) { skip(`${name}: dvips's PK`, 'no makePk() result for it'); continue; }
      if (shipped(c)) { skip(`${name}: dvips's PK`, `TeX Live ships one (${shipped(c)}), so kpathsea runs no mktexpk for it`); continue; }
      check(`${name}: the PK kpathsea's mktexpk made for dvips is makePk()'s`, !!pk && same(read(pk), w.pk), pk ? path.relative(WORK, pk) : 'none made');
    }
  }
}

// ---- 4. the date -------------------------------------------------------------------------------
console.log('\n== 4. the date');
{
  const files = sources.get('cmr10');
  if (!files) skip('the date', 'no cmr10 sources (TeX Live)');
  else {
    const mp = await MetaPost.create({ logLevel: 'silent' });
    const a = await mp.makePk({ font: 'cmr10', mode: 'ljfour', dpi: 600, bdpi: 600, files });
    const b = await mp.makePk({ font: 'cmr10', mode: 'ljfour', dpi: 600, bdpi: 600, files, date: EPOCH2 * 1000 });
    mp.dispose();
    const comment = (gf) => Buffer.from(gf.subarray(3, 3 + gf[2])).toString('latin1');
    check('the GF comment is the fixed date by default', comment(a.gf) === ' METAFONT output 2025.01.01:0000', JSON.stringify(comment(a.gf)));
    check('another date: another GF and PK, the same TFM', !same(a.gf, b.gf) && !same(a.pk, b.pk) && same(a.tfm, b.tfm) && comment(b.gf) === ' METAFONT output 2026.01.01:0000', JSON.stringify(comment(b.gf)));
    if (havePinned && pinnedBase) {
      const dir = path.join(WORK, 'pinned-epoch2'); fs.mkdirSync(dir, { recursive: true });
      for (const [n, by] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), by);
      fs.writeFileSync(path.join(dir, 'mf.base'), pinnedBase);
      const e2 = pinnedEnv({ SOURCE_DATE_EPOCH: String(EPOCH2) });
      run(path.join(NATIVE, 'mf-nowin'), ['-progname=mf', ...mfCommand('ljfour', '1+0/600', 'cmr10')], dir, e2);
      run(path.join(NATIVE, 'gftopk'), ['./cmr10.600gf', 'cmr10.600pk'], dir, e2);
      check('another date: the pinned native mf and gftopk give the same GF and PK as makePk()', same(read(path.join(dir, 'cmr10.600gf')), b.gf) && same(read(path.join(dir, 'cmr10.600pk')), b.pk));
    } else skip('the date, native side', 'vendor/native-metafont is not built');
  }
}

// ---- 5. mutants --------------------------------------------------------------------------------
console.log('\n== 5. mutants (each must differ from the reference, or fail)');
{
  const files = sources.get('cmr10');
  const ref = wasmOut.get('cmr10-ljfour-600'), ref657 = wasmOut.get('cmr10-ljfour-657');
  if (!files || !ref || !ref657) skip('mutants', 'no cmr10 reference (TeX Live)');
  else {
    const mp = await MetaPost.create({ logLevel: 'silent' });
    const caught = (r, against) => r.status === 'error' || !r.pk || !same(r.gf, against.gf) || !same(r.pk, against.pk);
    const m1 = await mp.makePk({ font: 'cmr10', mode: 'canonex', dpi: 600, bdpi: 600, files });
    check('mutant caught: another 600-dpi mode (canonex for ljfour)', m1.mode === 'canonex' && caught(m1, ref), `${short(m1.gf)} against ${short(ref.gf)}`);
    const m2 = await mp.makePk({ font: 'cmr10', mode: 'ljfour', dpi: 720, bdpi: 600, files });
    check('mutant caught: another magstep (1 for 0.5)', caught(m2, ref657));
    const m3 = await mp.makePk({ font: 'cmr10', mode: 'ljfour', dpi: 601, bdpi: 600, files });
    check('mutant caught: another resolution (601 for 600)', caught(m3, ref), `${m3.gfName}`);
    const modes = new TextDecoder().decode(kit['modes.mf']);
    // blacker .3 for .25 changes no pixel of cmr10 at 600 dpi; .6 does
    const stale = modes.replace(/(mode_def ljfour =[^]*?mode_param \(blacker, )\.25\)/, '$1.6)');
    if (stale === modes) check('mutant: stale modes.mf could be made', false);
    const sb = await dumpMetafontBase(createMf, { ...kit, 'modes.mf': new TextEncoder().encode(stale) }, { setup: mountTexmf });
    const m4 = await mp.makePk({ font: 'cmr10', mode: 'ljfour', dpi: 600, bdpi: 600, files, base: sb.base });
    check('mutant caught: a stale base (ljfour with blacker .6)', !!sb.base && caught(m4, ref), `${short(sb.base)}`);
    const m5 = await mp.makePk({ font: 'cmr10', mode: 'ljfour', dpi: 600, bdpi: 600, files, base: prebuilt.subarray(0, prebuilt.length - 4096) });
    check('mutant caught: a damaged base (fails)', m5.status === 'error' && !m5.pk, m5.diagnostics.map((d) => d.message).join('; ').slice(0, 120));
    mp.dispose();
  }
}

fs.writeFileSync(path.join(WORK, 'report.json'), JSON.stringify(report, null, 2));
console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped (build/golden-mf/report.json)`);
clearInterval(keepAlive);
process.exit(failed ? 1 : 0);
