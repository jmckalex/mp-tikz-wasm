#!/usr/bin/env node
// golden-mp-write.mjs — MetaPost's `write ... to "NAME"` against TeX Live's
// mpost, name by name: which names it writes and which it refuses, and the
// transcript's error lines when it refuses.
//
// Native mpost asks kpathsea before it opens a file for writing
// (kpse_out_name_ok, openout_any = p in TeX Live's texmf.cnf): no absolute name,
// no "../" or "/../", no name component starting with a dot. mplib.wasm applies
// the same rule in src/c/mpwasm_api.c (mpwasm_out_name_ok). Without it, a
// document could write anywhere the module's file system reaches: in Node with
// a texmfDir, into that directory on the host (row 1 of the path probe, where
// `write ... to "/texmf/web2c/texmf.cnf"` overwrote a copy of texmf.cnf).
//
// Each name runs as `write "hello" to NAME; write EOF to NAME; end.`:
//   - native: TeX Live's mpost -interaction=nonstopmode, in a scratch directory
//     with the directories in DIRS, HOME set to a scratch directory and
//     openout_any=p;
//   - wasm: MetaPost.run() with a keep.txt in each of DIRS, so they exist.
// The two must agree on whether NAME was written, and on the transcript's "!"
// and "***" lines: mpost's job.log against run().log, which carries mplib.wasm's
// whole transcript (its job.log artifact starts only where the job stops, as
// for any error, and mpost's terminal leaves out the help lines that nonstop
// mode sends to the log; neither is new here).
//
// kpathsea decides on the name's expansion ($VAR, ${VAR}, ~, ~user) but the
// file opened is the name as written. mplib.wasm has no variables and no users,
// so it accepts every name mpost accepts and refuses what mpost refuses for
// want of a value (${x}/y). Known differences, one way only: names mpost
// refuses because HOME or a real user expands to an absolute path ($HOME.txt,
// ${HOME}x.txt, $HOME/x with a directory "$HOME", ~root/x with a directory
// "~root"). mplib.wasm writes them under their literal names in its working
// directory, as the released mplib.wasm did; the gate checks exactly that.
//
// Then, with texmfDir a scratch clone of build/texmf (never the real tree):
// writes to /texmf/web2c/texmf.cnf and ../texmf/web2c/texmf.cnf are refused and
// the clone's texmf.cnf is byte-identical afterwards.
//
//   node scripts/golden-mp-write.mjs                  run the gate
//   node scripts/golden-mp-write.mjs --mplib=DIR      use DIR/mplib.mjs (a mutant:
//                                                     the released mplib must fail)
// Exit 0 when everything agrees; 1 otherwise. SKIPPED (exit 0) without mpost.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORK = path.join(REPO, 'build', 'golden-mp-write');
const MPOST = process.env.MPOST ?? '/Library/TeX/texbin/mpost';
const argMplib = process.argv.find((a) => a.startsWith('--mplib='))?.slice('--mplib='.length);

const NAMES = [
  'x.txt', 'sub/x.txt', './dot.txt', 'x..y.txt', 'a$b.txt',          // written
  '$x.txt', '$x/y.txt', '~nosuchuser.txt', '!!/bang.txt',             // written: $x unset, no such user, "!!"
  '../up.txt', 'sub/../x2.txt', 'sub/./../x3.txt',                    // '..': refused
  '/abs-probe.txt', '~/home.txt', '~', '${x}/y.txt',                  // absolute: refused
  '.hidden.txt', 'sub/.h.txt', '..x.txt', '.', 'sub/.',               // dot component: refused
];
// mpost refuses these because HOME or a real user expands to an absolute path;
// mplib.wasm, with neither, writes the literal name in its working directory
const KNOWN_DIFFERENCE = ['$HOME.txt', '${HOME}x.txt', '$HOME/home2.txt', '~root/x.txt'];
const DIRS = ['sub', '$x', '!!', '$HOME', '~root'];   // made on both sides, so a write can succeed

const doc = (n) => `write "hello" to "${n}"; write EOF to "${n}"; end.\n`;
const errLines = (log) => log.split('\n').filter((l) => /^(! |\*\*\* )/.test(l)).join(' | ');
let failures = 0;
const fail = (m) => { failures++; console.log('FAIL ' + m); };
const ok = (m) => console.log('ok   ' + m);

if (!fs.existsSync(MPOST)) { console.log(`SKIPPED: no native mpost at ${MPOST} (set MPOST)`); process.exit(0); }
fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(WORK, { recursive: true });
const ver = spawnSync(MPOST, ['--version'], { encoding: 'utf8' }).stdout.split('\n')[0];
console.log(`native: ${MPOST} (${ver})`);

const { MetaPost } = await import(pathToFileURL(path.join(REPO, 'dist', 'index.js')).href);
const mplibFactory = argMplib ? (await import(pathToFileURL(path.resolve(argMplib, 'mplib.mjs')).href)).default : undefined;
if (argMplib) console.log(`mplib: ${path.resolve(argMplib, 'mplib.mjs')} (mutant run)`);
const create = (extra = {}) => MetaPost.create({ logLevel: 'silent', ...(mplibFactory ? { modules: { mplib: mplibFactory } } : {}), ...extra });

function native(name, i) {
  const dir = path.join(WORK, `native-${i}`), run = path.join(dir, 'run'), home = path.join(dir, 'home');
  for (const d of DIRS) fs.mkdirSync(path.join(run, d), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(run, 'job.mp'), doc(name));
  const before = new Set(listAll(dir));
  const env = { ...process.env, HOME: home, openout_any: 'p' };
  delete env.TEXMFOUTPUT; delete env.TEXMF_OUTPUT_DIRECTORY; delete env.x;
  const r = spawnSync(MPOST, ['-interaction=nonstopmode', 'job.mp'], { cwd: run, env, encoding: 'utf8' });
  const made = listAll(dir).filter((p) => !before.has(p) && !/\/run\/job\.(log|mpx)$/.test(p) && !/\/run\/mpx/.test(p));
  const log = fs.existsSync(path.join(run, 'job.log')) ? fs.readFileSync(path.join(run, 'job.log'), 'utf8') : '';
  return { written: made.map((p) => path.relative(run, p)), errors: errLines(log), exit: r.status };
}
function listAll(d) {
  const out = [];
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) out.push(...listAll(p)); else out.push(p);
  }
  return out;
}
async function wasm(name) {
  const mp = await create();
  const r = await mp.run(doc(name), { format: 'none', files: Object.fromEntries(DIRS.map((d) => [`${d}/keep.txt`, ''])) });
  const written = Object.keys(r.artifacts).filter((k) => k !== 'job.log' && !k.endsWith('/keep.txt'));
  mp.dispose?.();
  return { written, errors: errLines(r.log), status: r.status };
}
// what NAME names, relative to the working directory, for comparing the two sides
const norm = (n) => path.posix.normalize(n);

for (const [i, name] of [...NAMES, ...KNOWN_DIFFERENCE].entries()) {
  const n = native(name, i), w = await wasm(name);
  const nWrote = n.written.length > 0, wWrote = w.written.length > 0;
  const line = `${JSON.stringify(name).padEnd(20)} native ${nWrote ? 'wrote ' + n.written.join(',') : 'refused'} (exit ${n.exit}); wasm ${wWrote ? 'wrote ' + w.written.join(',') : 'refused'} (${w.status})`;
  if (KNOWN_DIFFERENCE.includes(name)) {
    if (nWrote || !wWrote || w.written.length !== 1 || norm(w.written[0]) !== norm(name)) fail(`${line}: expected mpost to refuse and mplib.wasm to write the literal name in its working directory`);
    else ok(`${line}  [known difference: mpost expands HOME or a user to an absolute path; the file is the literal name, in the working directory]`);
    continue;
  }
  if (nWrote !== wWrote) { fail(`${line}: they disagree`); continue; }
  if (nWrote && norm(n.written[0]) !== norm(w.written[0])) { fail(`${line}: different files`); continue; }
  if (n.errors !== w.errors) { fail(`${line}: transcripts differ:\n       native: ${n.errors}\n       wasm:   ${w.errors}`); continue; }
  ok(line + (n.errors ? `  [${n.errors}]` : ''));
}

// Row 1: a document writing into a mounted texmf tree, on a scratch clone.
const clone = path.join(WORK, 'texmf');
const cp = spawnSync('cp', ['-c', '-R', path.join(REPO, 'build', 'texmf'), clone]);
if (cp.status !== 0) fs.cpSync(path.join(REPO, 'build', 'texmf'), clone, { recursive: true });
const cnf = path.join(clone, 'web2c', 'texmf.cnf');
const cnfBefore = fs.readFileSync(cnf);
for (const name of ['/texmf/web2c/texmf.cnf', '../texmf/web2c/texmf.cnf', '/texmf/zz-new.txt']) {
  const mp = await create({ texmfDir: clone });
  const r = await mp.run(`write "% clobbered" to "${name}"; write EOF to "${name}"; end.\n`, { format: 'none' });
  const log = r.log;
  mp.dispose?.();
  const same = Buffer.compare(fs.readFileSync(cnf), cnfBefore) === 0;
  const stray = fs.existsSync(path.join(clone, 'zz-new.txt'));
  const line = `texmfDir ${JSON.stringify(name).padEnd(28)} ${r.status}; texmf.cnf ${same ? 'unchanged' : 'CHANGED'} (${fs.statSync(cnf).size} B)${stray ? '; zz-new.txt WRITTEN' : ''}`;
  if (!same || stray || !/I can't write on file/.test(log)) fail(line); else ok(`${line}  [${errLines(log)}]`);
}

console.log(failures ? `\n${failures} failed` : '\nno failures');
process.exit(failures ? 1 : 0);
