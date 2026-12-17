// Metafont and GFtoPK (mf.wasm, gftopk.wasm) through the API: metafont(), gftopk(), makePk().
// Each call is a fresh module; files reach it only through the host (`files`, the texmf tree,
// the Metafont kit in dist/metafont/); it runs no process and writes nothing outside its own
// in-memory directory. The base is the prebuilt one or dumped on first use, with the same bytes
// out either way; without cp227.tcx the dump is an error, not a base without its translation.
// Run after `npm run build` and `npm run build:mf`; scripts/golden-mf.mjs compares the fonts
// with TeX Live's mf-nowin, gftopk and mktexpk, byte for byte.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO = path.resolve(new URL('../..', import.meta.url).pathname);
const built = fs.existsSync(path.join(REPO, 'dist/index.js'))
  && fs.existsSync(path.join(REPO, 'dist/mf.wasm')) && fs.existsSync(path.join(REPO, 'dist/gftopk.wasm'))
  && fs.existsSync(path.join(REPO, 'dist/metafont/mf.base'));

// a font of two characters, enough for a GF, a TFM and a PK file
const TINY = `% tiny.mf
mode_setup; font_size 10pt#; designsize:=10pt#;
beginchar("A", 6pt#, 7pt#, 0); pickup pencircle scaled .6pt;
  draw (0,0)--(.5w,h)--(w,0); draw (.25w,.5h)--(.75w,.5h); endchar;
beginchar("o", 5pt#, 5pt#, 0); pickup pencircle scaled .6pt;
  draw fullcircle xscaled w yscaled h shifted (.5w,.5h); endchar;
end
`;
const text = (b: Uint8Array) => Buffer.from(b).toString('latin1');

describe.skipIf(!built)('metafont', () => {
  let MetaPost: any;
  let mp: any;
  let dir: string;
  beforeAll(async () => {
    ({ MetaPost } = await import(pathToFileURL(path.join(REPO, 'dist/index.js')).href));
    mp = await MetaPost.create({ logLevel: 'silent' });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mpw-metafont-'));
  }, 60_000);
  afterAll(() => { mp?.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });

  it('makePk: a GF, TFM and PK font, named as mktexpk names them', async () => {
    const r = await mp.makePk({ font: 'tiny', mode: 'ljfour', dpi: 657, bdpi: 600, files: { 'tiny.mf': TINY } });
    expect(r.status).toBe('ok');
    expect(r.mag).toBe('1+57/600');
    expect(r.command).toEqual(['\\mode:=ljfour;', 'mag:=1+57/600;', 'nonstopmode;', 'input', 'tiny']);
    expect([r.gfName, r.pkName]).toEqual(['tiny.657gf', 'tiny.657pk']);
    expect([r.gf[0], r.gf[1]]).toEqual([247, 131]);     // GF: pre, id 131
    expect([r.pk[0], r.pk[1]]).toEqual([247, 89]);      // PK: pre, id 89
    expect(text(r.gf.subarray(3, 3 + r.gf[2]))).toBe(' METAFONT output 2025.01.01:0000');
    expect(r.tfm.length).toBeGreaterThan(24);
    expect(r.log).toMatch(/^This is METAFONT, Version 2\.71828182 \(preloaded base=mf 2025\.1\.1\)/);
    await mp.removeFiles();
  });

  it('the prebuilt base and one dumped on first use give the same bytes', async () => {
    const other = await MetaPost.create({ logLevel: 'silent' });
    try {
      const o = { font: 'tiny', mode: 'ljfour', dpi: 600, bdpi: 600, files: { 'tiny.mf': TINY } };
      const a = await mp.makePk({ ...o, base: 'prebuilt' });
      const b = await other.makePk({ ...o, base: 'dump' });
      expect(b.stats.baseMs).toBeGreaterThan(0);
      for (const k of ['gf', 'tfm', 'pk']) expect(Buffer.from(b[k]).equals(Buffer.from(a[k]))).toBe(true);
      expect(b.log).toBe(a.log);
    } finally { other.dispose(); await mp.removeFiles(); }
  });

  it("makePk: a mode that is not bdpi's is dropped for mktexpk's guess", async () => {
    const r = await mp.makePk({ font: 'tiny', mode: 'cx', dpi: 600, bdpi: 600, files: { 'tiny.mf': TINY } });
    expect(r.mode).toBe('ljfour');
    expect(r.status).toBe('warning');
    expect(r.diagnostics[0].message).toMatch(/mismatched mode cx and resolution 600/);
    expect(r.pkName).toBe('tiny.600pk');
    await mp.removeFiles();
  });

  it('gftopk: a GF file to its PK file, as makePk does', async () => {
    const r = await mp.makePk({ font: 'tiny', mode: 'ljfour', dpi: 600, bdpi: 600, files: { 'tiny.mf': TINY } });
    const k = await mp.gftopk({ gf: r.gf, gfName: 'tiny.600gf' });
    expect(k.status).toBe('ok');
    expect(k.pkName).toBe('tiny.600pk');
    expect(Buffer.from(k.pk).equals(Buffer.from(r.pk))).toBe(true);
    await mp.removeFiles();
  });

  it('a fresh module per call: what one run wrote is not there for the next', async () => {
    const a = await mp.metafont({ args: ['-jobname=first', '\\batchmode;message"first";end.'] });
    expect(Object.keys(a.outputs)).toEqual(['first.log']);
    const b = await mp.metafont({ args: ['\\nonstopmode;input first.log;end.'] });
    expect(b.status).toBe('error');
    expect(b.diagnostics[0].message).toBe("I can't find file `first.log'.");
  });

  it('no process: a missing source is an error, and kpathsea runs no mktexmf', async () => {
    const r = await mp.makePk({ font: 'nosuchfont', mode: 'ljfour', dpi: 600, bdpi: 600 });
    expect(r.status).toBe('error');
    expect(r.pk).toBeNull();
    expect(r.diagnostics.some((d: any) => /I can't find file `nosuchfont/.test(d.message))).toBe(true);
    const m = await mp.metafont({ args: ['\\nonstopmode;input nosuchfont;end.'] });
    expect(m.log).toMatch(/I can't find file `nosuchfont/);
    expect(m.log).not.toMatch(/mktex/);
  });

  it('an empty terminal: a command line that gives Metafont nothing to do ends, without waiting', async () => {
    const r = await mp.metafont({ args: [] });
    expect(r.status).toBe('error');
    expect(r.log).toMatch(/End of file on the terminal/);
  });

  it('no host files: reads and writes outside the module fail, -output-directory is refused', async () => {
    const secret = path.join(dir, 'secret.mf');
    fs.writeFileSync(secret, 'message "HOST-SECRET"; end.\n');
    const r = await mp.metafont({ args: [`\\nonstopmode;input ${secret};end.`] });
    expect(r.log).not.toMatch(/HOST-SECRET/);
    expect(r.diagnostics[0].message).toMatch(/I can't find file/);
    await expect(mp.metafont({ args: [`-jobname=${path.join(dir, 'marker')}`, '\\batchmode;end.'] })).rejects.toThrow(/-jobname must be a plain name/);
    await expect(mp.metafont({ args: ['-jobname', path.join(dir, 'marker'), '\\batchmode;end.'] })).rejects.toThrow(/-jobname must be a plain name/);
    await expect(mp.metafont({ args: [`-output-directory=${dir}`, '\\batchmode;end.'] })).rejects.toThrow(/output-directory is not allowed/);
    expect(fs.readdirSync(dir)).toEqual(['secret.mf']);
  });

  it('texmfDir: the mounted tree is the same after the runs', async () => {
    const tree = path.join(dir, 'texmf');
    fs.mkdirSync(path.join(tree, 'web2c'), { recursive: true });
    fs.copyFileSync(path.join(REPO, 'build/texmf/web2c/texmf.cnf'), path.join(tree, 'web2c/texmf.cnf'));
    fs.mkdirSync(path.join(tree, 'fonts/source/tiny'), { recursive: true });
    fs.writeFileSync(path.join(tree, 'fonts/source/tiny/tiny.mf'), TINY);
    // texmf.cnf's TEXMF searches the tree through its ls-R (!!), as for every engine
    fs.writeFileSync(path.join(tree, 'ls-R'), '% ls-R -- filename database for kpathsea; do not change this line.\n./:\nfonts\nweb2c\n\n./fonts:\nsource\n\n./fonts/source:\ntiny\n\n./fonts/source/tiny:\ntiny.mf\n\n./web2c:\ntexmf.cnf\n');
    const before = fs.readdirSync(tree, { recursive: true }).sort();
    const t = await MetaPost.create({ logLevel: 'silent', texmfDir: tree, tex: 'none' });
    try {
      const r = await t.makePk({ font: 'tiny', mode: 'ljfour', dpi: 600, bdpi: 600 });    // its source from the tree
      expect(r.status).toBe('ok');
      // a job name with a directory would put the transcript there, on the host: refused
      await expect(t.metafont({ args: ['-jobname=/texmf/marker', '\\batchmode;end.'] })).rejects.toThrow(/-jobname must be a plain name/);
      await expect(t.metafont({ args: ['-jobname=../marker', '\\batchmode;end.'] })).rejects.toThrow(/-jobname must be a plain name/);
      const ok = await t.metafont({ args: ['-jobname=inside', '\\batchmode;end.'] });
      expect(Object.keys(ok.outputs)).toEqual(['inside.log']);
    } finally { t.dispose(); }
    expect(fs.readdirSync(tree, { recursive: true }).sort()).toEqual(before);
  });

  it("the base's translation file comes from the host: without cp227.tcx the dump is an error", async () => {
    const kit = path.join(dir, 'kit-without-tcx');
    fs.mkdirSync(kit);
    for (const n of ['mf.ini', 'plain.mf', 'modes.mf']) fs.copyFileSync(path.join(REPO, 'dist/metafont', n), path.join(kit, n));
    const t = await MetaPost.create({ logLevel: 'silent', metafontBaseUrl: pathToFileURL(kit).href + '/' });
    try {
      for (const base of ['dump', 'auto']) {     // 'auto': no prebuilt mf.base in this kit either, so a dump
        const r = await t.makePk({ font: 'tiny', mode: 'ljfour', dpi: 600, bdpi: 600, files: { 'tiny.mf': TINY }, base });
        expect(r.status).toBe('error');
        expect(r.pk).toBeNull();
        expect(r.diagnostics[0].message).toMatch(/cp227\.tcx was not found/);
      }
      const p = await t.makePk({ font: 'tiny', mode: 'ljfour', dpi: 600, bdpi: 600, base: 'prebuilt' });
      expect(p.diagnostics[0].message).toMatch(/prebuilt mf\.base is not available/);
    } finally { t.dispose(); }
    // with it, the same kit dumps
    fs.copyFileSync(path.join(REPO, 'dist/metafont/cp227.tcx'), path.join(kit, 'cp227.tcx'));
    const u = await MetaPost.create({ logLevel: 'silent', metafontBaseUrl: pathToFileURL(kit).href + '/' });
    try {
      const r = await u.makePk({ font: 'tiny', mode: 'ljfour', dpi: 600, bdpi: 600, files: { 'tiny.mf': TINY }, base: 'dump' });
      expect(r.status).toBe('ok');
    } finally { u.dispose(); }
  });
});
