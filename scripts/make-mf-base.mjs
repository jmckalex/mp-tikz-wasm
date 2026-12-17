#!/usr/bin/env node
// make-mf-base.mjs — the Metafont kit, dist/metafont/: the base's sources as TeX Live 2025 has
// them (mf.ini, plain.mf, modes.mf, found with kpsewhich as build-texmf.sh finds its files), its
// translation file cp227.tcx (from build/texmf/web2c, where build-texmf.sh put it), and mf.base,
// dumped by dist/mf.wasm through the same function metafont() dumps with on first use
// (src/ts/metafont.ts dumpMetafontBase: fmtutil's `mf-nowin -ini -jobname=mf -progname=mf
// -translate-file=cp227.tcx mf.ini`), at the fixed date. scripts/golden-mf.mjs checks that this
// base is the one a dump on first use gives, and both TeX Live's and the pinned native mf's.
//
// The sources are pinned by sha256 below: another plain.mf or modes.mf makes another base, so
// a mismatch stops the build (MF_KIT_UNPINNED=1 builds from them anyway, for trying a newer TL).
//
// Requires: npm run build:ts, build:texmf and build-mf-wasm.sh.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const REPO = path.resolve(new URL('..', import.meta.url).pathname);
const DIST = path.join(REPO, 'dist');
const OUT = path.join(DIST, 'metafont');
const TEXMF = path.join(REPO, 'build/texmf');

const PINNED = {
  'mf.ini':    ['mf',          '030e6ab4bfd99aa1786198f9977961c369dee6ff34d21dab43375f4a9bd14c5a'],
  'plain.mf':  ['mf',          '4e3415b927702a1c73e17f660e57fdf162c04402ae030453ade3f46c3aa9353f'],
  'modes.mf':  ['mf',          'e25508e221b3851b64c71d020aad79cbcce2e6165aad059db0f8ca9a39e1c246'],
  'cp227.tcx': [null,          '3218a2fe7de309874c669993af05edd7335d30189f75c405b2390e7eb18d8250'],
};
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const die = (m) => { console.error(`error: ${m}`); process.exit(1); };

for (const f of ['mf.wasm', 'mf.mjs', 'metafont.js', 'texengine.js']) if (!fs.existsSync(path.join(DIST, f))) die(`dist/${f} is missing (npm run build:ts; scripts/build-mf-wasm.sh)`);
if (!fs.existsSync(path.join(TEXMF, 'web2c/texmf.cnf'))) die('build/texmf is missing (npm run build:texmf)');

const kit = {};
for (const [name, [format, want]] of Object.entries(PINNED)) {
  let file;
  if (format) {
    try { file = execFileSync('kpsewhich', [`-format=${format}`, name], { encoding: 'utf8' }).trim(); } catch { file = ''; }
  } else file = path.join(TEXMF, 'web2c', name);
  if (!file || !fs.existsSync(file)) die(`${name} not found${format ? ' (kpsewhich)' : ` in ${path.dirname(file)}`}`);
  const bytes = fs.readFileSync(file);
  const got = sha(bytes);
  if (got !== want) {
    if (process.env.MF_KIT_UNPINNED) console.warn(`warning: ${file} has sha256 ${got}, not the pinned ${want}`);
    else die(`${file} has sha256 ${got}, not the pinned ${want} (MF_KIT_UNPINNED=1 to build from it anyway)`);
  }
  kit[name] = new Uint8Array(bytes);
}

const { dumpMetafontBase } = await import(pathToFileURL(path.join(DIST, 'metafont.js')).href);
const createMf = (await import(pathToFileURL(path.join(DIST, 'mf.mjs')).href)).default;
const d = await dumpMetafontBase(createMf, kit, {
  setup: (M) => { M.FS.mkdir('/texmf'); M.FS.mount(M.NODEFS, { root: TEXMF }, '/texmf'); },
});
if (!d.base) { console.error(d.transcript || d.log); die(d.error); }

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
for (const [name, bytes] of Object.entries(kit)) fs.writeFileSync(path.join(OUT, name), bytes);
fs.writeFileSync(path.join(OUT, 'mf.base'), d.base);
for (const name of fs.readdirSync(OUT).sort()) {
  const b = fs.readFileSync(path.join(OUT, name));
  console.log(`${sha(b)}  ${String(b.length).padStart(7)}  dist/metafont/${name}`);
}
console.log(`mf.base dumped in ${d.ms.toFixed(0)} ms`);
