// Every name a caller gives for a file in /work (docs/08 §2.1), call by call: the rows of the
// 2026-12-17 path probe. An absolute name or a '..' component throws before anything is written
// or run, in bundle mode and with a host texmfDir (which must stay as it was); 'sub/doc' works
// as it did. Run after `npm run build`.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO = path.resolve(new URL('../..', import.meta.url).pathname);
const built = ['dist/index.js', 'dist/cli.js', 'dist/mplib.wasm', 'dist/tex.wasm', 'dist/dvips.wasm', 'dist/bibtex.wasm', 'dist/makeindex.wasm',
  'dist/bundles/latex-doc/manifest.json', 'dist/bundles/ghostscript/manifest.json']
  .every((f) => fs.existsSync(path.join(REPO, f)));

const MP = 'beginfig(1); draw (0,0)--(10,10); endfig; end.';
const DOC = '\\documentclass{article}\\begin{document}Probe.\\end{document}\n';
const AUX = '\\relax\n\\citation{x}\n\\bibstyle{plain}\n\\bibdata{refs}\n';
const BIB = '@book{x, author={A}, title={T}, publisher={P}, year=2000}\n';
const IDX = '\\indexentry{alpha}{1}\n';
const REFUSED = ['/texmf/zz-probe', 'sub/../../texmf/zz-probe', '../zz-probe'];
const REFUSAL = /^mp-tikz-wasm: \w+\(\): (jobName|input|files key) ".*" (is absolute|has a '\.\.' component); it names a file in the job's working directory/;

// every file under a directory, relative to it
const tree = (dir: string, base = dir): string[] => fs.readdirSync(dir, { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? tree(path.join(dir, e.name), base) : [path.relative(base, path.join(dir, e.name))])).sort();

describe.skipIf(!built)('caller-given names', () => {
  let MetaPost: any, DEFAULT_BUNDLES: string[];
  let mp: any;
  let dvi: Uint8Array;
  let scratch: string;
  beforeAll(async () => {
    ({ MetaPost, DEFAULT_BUNDLES } = await import(path.join(REPO, 'dist/index.js')));
    // latex-doc for bibtex()'s plain.bst, ghostscript for dvips()'s tex.pro
    mp = await MetaPost.create({ logLevel: 'silent', bundles: [...DEFAULT_BUNDLES, 'latex-doc', 'ghostscript'] });
    const r = await mp.latex(DOC, { output: 'dvi' });
    expect(r.status).toBe('ok');
    dvi = r.dvi;
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mpw-names-'));
  }, 120_000);
  afterAll(() => { mp?.dispose(); if (scratch) fs.rmSync(scratch, { recursive: true, force: true }); });

  // [row, call] pairs: each takes a bad name and makes the call with it in the place named
  const rows: [string, (m: any, bad: string) => Promise<unknown>][] = [
    ['run() jobName', (m, bad) => m.run(MP, { jobName: bad })],
    ['run() files key', (m, bad) => m.run(MP, { files: { [bad]: 'x' } })],
    ['latex() jobName', (m, bad) => m.latex(DOC, { output: 'pdf', jobName: bad })],
    ['latex() files key', (m, bad) => m.latex(DOC, { output: 'pdf', files: { [bad]: 'x' } })],
    ['bibtex() jobName', (m, bad) => m.bibtex({ jobName: bad, files: { 'doc.aux': AUX, 'refs.bib': BIB } })],
    ['bibtex() files key', (m, bad) => m.bibtex({ files: { 'doc.aux': AUX, 'refs.bib': BIB, [bad]: AUX } })],
    ['makeindex() input', (m, bad) => m.makeindex({ input: bad, files: { 'doc.idx': IDX } })],
    ['makeindex() files key', (m, bad) => m.makeindex({ files: { 'doc.idx': IDX, [bad]: IDX } })],
    ['dvips() jobName', (m, bad) => m.dvips({ dvi, jobName: bad })],
    ['dvips() files key', (m, bad) => m.dvips({ dvi, files: { [bad]: 'x' } })],
    ['addFiles() key', (m, bad) => m.addFiles({ [bad]: 'x' })],
  ];

  it.each(rows)('%s: an absolute name or a .. component throws, and nothing is written', async (_row, call) => {
    for (const bad of [...REFUSED, '/work/doc']) {
      await expect(call(mp, bad), bad).rejects.toThrow(REFUSAL);
    }
    // a refused key leaves the other keys of the same call unwritten too
    await expect(mp.run(MP, { files: { 'zz-first.mp': 'x', '../zz-second': 'y' } })).rejects.toThrow(REFUSAL);
    const r = await mp.run('message "first:" & (if (readfrom "zz-first.mp") = EOF: "absent" else: "present" fi); end.', { format: 'none' });
    expect(r.log).toContain('first:absent');
  }, 60_000);

  it('with texmfDir, a refused name leaves the host directory as it was', async () => {
    const texmf = path.join(REPO, 'build/texmf');
    if (!fs.existsSync(path.join(texmf, 'web2c/texmf.cnf'))) return;
    const clone = path.join(scratch, 'texmf');
    fs.cpSync(texmf, clone, { recursive: true });
    const before = tree(clone);
    const t = await MetaPost.create({ logLevel: 'silent', texmfDir: clone });
    try {
      for (const [row, call] of rows) for (const bad of REFUSED) await expect(call(t, bad), `${row} ${bad}`).rejects.toThrow(REFUSAL);
      // the rows that wrote into the host tree before the check (zz-run2.mp, zz-f1.tex, zz-dvips2.ps, ...)
      expect(tree(clone)).toEqual(before);
      expect((await t.run(MP, { jobName: 'sub/doc', format: 'svg' })).status).toBe('ok');
      expect(tree(clone)).toEqual(before);
    } finally { t.dispose(); }
  }, 300_000);

  it("'sub/doc' and other names under /work work as before", async () => {
    const run = await mp.run(MP, { jobName: 'sub/doc', format: 'svg', files: { 'sub/extra.mp': 'x' } });
    expect(run.status).toBe('ok');
    expect(run.figures).toHaveLength(1);
    const latex = await mp.latex(DOC, { output: 'pdf', jobName: 'sub/doc', files: { 'sub/x.tex': 'x', './y.tex': 'y' } });
    expect(latex.status).toBe('ok');
    expect(Buffer.from(latex.pdf.slice(0, 5)).toString()).toBe('%PDF-');
    const bib = await mp.bibtex({ jobName: 'sub/doc', files: { 'sub/doc.aux': AUX, 'refs.bib': BIB } });
    expect(bib.status).toBe('ok');
    expect(Object.keys(bib.artifacts)).toContain('sub/doc.bbl');
    const idx = await mp.makeindex({ input: 'sub/doc.idx', files: { 'sub/doc.idx': IDX } });
    expect(idx.status).toBe('ok');
    expect(Object.keys(idx.artifacts)).toContain('sub/doc.ind');
    const ps = await mp.dvips({ dvi, jobName: 'sub/doc' });
    expect(ps.status).toBe('ok');
    expect(Buffer.from(ps.ps.slice(0, 4)).toString()).toBe('%!PS');
    await expect(mp.addFiles({ 'sub/font.ttf': new Uint8Array(4) })).resolves.toBeUndefined();
    await mp.removeFiles();
  }, 120_000);

  it("the CLI's -jobname: refused before anything runs, and nothing is written", () => {
    // (before the check, -jobname=../x wrote ../x.1 and ../x.log beside the current directory)
    const cwd = fs.mkdtempSync(path.join(scratch, 'cli-'));
    for (const bad of REFUSED) {
      const r = spawnSync(process.execPath, [path.join(REPO, 'dist/cli.js'), `-jobname=${bad}`], { cwd, input: MP, encoding: 'utf8' });
      expect(r.status, bad).toBe(1);
      expect(r.stderr).toMatch(/^mpost-wasm: -jobname ".*" (is absolute|has a '\.\.' component); give a name relative to the current directory/);
      expect(fs.readdirSync(cwd)).toEqual([]);
    }
    const ok = spawnSync(process.execPath, [path.join(REPO, 'dist/cli.js'), '-jobname=probe'], { cwd, input: MP, encoding: 'utf8' });
    expect(ok.status).toBe(0);
    expect(fs.readdirSync(cwd).sort()).toEqual(['probe.1', 'probe.log']);
  }, 60_000);
});
