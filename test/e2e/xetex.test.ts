// XeTeX through latex(): engine 'xelatex' / 'xetex', the opt-in `xetex` bundle. Needs
// `npm run build:xetex`, then the formats and bundles (`npm run build`); skipped otherwise.
// scripts/golden-xetex.mjs is the gate against TeX Live; this checks the API around it.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const REPO = path.resolve(new URL('../..', import.meta.url).pathname);
const built = ['dist/index.js', 'dist/xetex.wasm', 'dist/xdvipdfmx.wasm', 'dist/dvisvgm.wasm', 'dist/bundles/xetex/manifest.json', 'dist/bundles/opentype/manifest.json']
  .every((f) => fs.existsSync(path.join(REPO, f)));
const CASES = path.join(REPO, 'test/golden/xetex');

describe.skipIf(!built)('XeTeX (xetex bundle)', () => {
  let mp: any;
  beforeAll(async () => {
    const { MetaPost, DEFAULT_BUNDLES } = await import(path.join(REPO, 'dist/index.js'));
    mp = await MetaPost.create({ logLevel: 'silent', bundles: [...DEFAULT_BUNDLES, 'xetex', 'opentype', 'otf-fonts'] });
  }, 60_000);
  afterAll(() => mp?.dispose());

  it('writes a PDF through xdvipdfmx, the same bytes every run', async () => {
    const doc = fs.readFileSync(path.join(CASES, '03-fontspec-features.tex'), 'utf8');
    const a = await mp.latex(doc, { engine: 'xelatex', output: 'pdf' });
    expect(a.status).toBe('ok');
    expect(a.format).toBe('xelatex');
    expect(Buffer.from(a.pdf.subarray(0, 8)).toString('latin1')).toBe('%PDF-1.7');
    expect(a.driverLog).toBe('');                       // -q: xdvipdfmx says nothing when all is well
    expect(a.stats.driverMs).toBeGreaterThan(0);
    const b = await mp.latex(doc, { engine: 'xelatex', output: 'pdf' });
    expect(Buffer.from(b.pdf).equals(Buffer.from(a.pdf))).toBe(true);
  }, 120_000);

  it('writes SVG through dvisvgm, with TikZ on its dvisvgm driver', async () => {
    const r = await mp.latex(fs.readFileSync(path.join(CASES, '05-tikz.tex'), 'utf8'), { engine: 'xelatex' });
    expect(r.status).toBe('ok');
    expect(r.pages).toHaveLength(1);
    expect(r.pages[0]).toContain('<svg');
    expect(r.pages[0]).toMatch(/stroke=/);              // PGF drew with SVG specials
    expect(r.pdf).toBeUndefined();
    expect(r.driverLog).toBeUndefined();
  }, 120_000);

  it("draws TikZ into the PDF with PGF's XeTeX driver", async () => {
    // output 'pdf' selects pgfsys-xetex.def; a PDF driver of another engine stops LaTeX with errors
    const doc = '\\documentclass{article}\n\\usepackage{tikz}\n\\begin{document}\n\\begin{tikzpicture}\n'
      + '\\draw (0,0) -- (2,0) -- (2,1);\n\\fill[red] (3,0) circle (0.5);\n\\end{tikzpicture}\n\\end{document}\n';
    const r = await mp.latex(doc, { engine: 'xelatex', output: 'pdf' });
    expect(r.status).toBe('ok');
    expect(r.diagnostics.filter((d: any) => d.severity === 'error')).toEqual([]);
    expect(r.texLog).toContain('pgfsys-xetex.def');
    // the page's content stream (xdvipdfmx compresses it) holds the drawing
    const pdf = Buffer.from(r.pdf);
    const streams: string[] = [];
    for (let i = pdf.indexOf('stream'); i >= 0; i = pdf.indexOf('stream', i + 6)) {
      if (pdf.toString('latin1', i - 3, i) === 'end') continue;
      let s = i + 6; if (pdf[s] === 13) s++; if (pdf[s] === 10) s++;
      try { streams.push(zlib.inflateSync(pdf.subarray(s, pdf.indexOf('endstream', s))).toString('latin1')); } catch { /* not Flate */ }
    }
    const page = streams.join('\n').replace(/\s+/g, ' ');
    expect(page).toContain('0.0 0.0 m 56.69362 0.0 l 56.69362 28.3468 l S');   // the line, 2cm and 1cm, stroked
    expect(page).toMatch(/1 0 0 rg 85\.04042 0\.0 m .* c h 85\.04042 0\.0 m f/);  // the circle, filled red
  }, 120_000);

  it('runs plain XeTeX', async () => {
    const r = await mp.latex(fs.readFileSync(path.join(CASES, '02-plain-xetex.tex'), 'utf8'), { engine: 'xetex', output: 'pdf' });
    expect(r.status).toBe('ok');
    expect(r.format).toBe('xetex');
    expect(r.pdf.length).toBeGreaterThan(1000);
  }, 120_000);

  it('warns that the SVG leaves out images, which the PDF has', async () => {
    const files = { 'pic.png': fs.readFileSync(path.join(CASES, 'pic.png')), 'pic.jpg': fs.readFileSync(path.join(CASES, 'pic.jpg')) };
    const doc = fs.readFileSync(path.join(CASES, '06-images.tex'), 'utf8');
    const s = await mp.latex(doc, { engine: 'xelatex', files });
    expect(s.status).toBe('ok');
    expect(s.diagnostics.map((d: any) => d.message)).toEqual(['2 images left out of the SVG: XeTeX passes images to its PDF driver (xdvipdfmx), and dvisvgm does not read them']);
    const p = await mp.latex(doc, { engine: 'xelatex', output: 'pdf', files });
    expect(p.status).toBe('ok');
    expect(p.diagnostics).toEqual([]);
    await mp.removeFiles(Object.keys(files));
  }, 120_000);

  it("reports xdvipdfmx's fatal error, and returns no PDF", async () => {
    const r = await mp.latex('\\documentclass{article}\\begin{document}\\special{pdf:image (nosuch.png)}x\\end{document}', { engine: 'xelatex', output: 'pdf' });
    expect(r.status).toBe('error');
    expect(r.pdf).toBeUndefined();
    expect(r.diagnostics.map((d: any) => d.message)).toEqual(['xdvipdfmx: Image inclusion failed. Could not find file: nosuch.png']);
    expect(r.driverLog).toContain('No output PDF file written.');
  }, 120_000);

  it("reports TeX's errors with their line, as for the other engines", async () => {
    const r = await mp.latex('\\documentclass{article}\n\\begin{document}\n\\undefinedmacro\n\\end{document}', { engine: 'xelatex', output: 'pdf' });
    expect(r.status).toBe('error');
    expect(r.diagnostics[0]).toMatchObject({ severity: 'error', source: 'tex', message: 'Undefined control sequence.', line: 3 });
  }, 120_000);

  it("keeps fontconfig's font cache between runs, and the PDF does not change", async () => {
    // fontconfig writes one cache file per font directory into texmf-var, which the instance
    // carries to its next run. Before the fix it wrote none (link() said EMLINK, and the
    // bundle tree's directory times changed every run), so every run scanned every font again.
    const { MetaPost, DEFAULT_BUNDLES } = await import(path.join(REPO, 'dist/index.js'));
    const seen: string[] = [];
    const warm = await MetaPost.create({ logLevel: 'trace', logger: (r: any) => seen.push(r.message), bundles: [...DEFAULT_BUNDLES, 'xetex', 'opentype', 'otf-fonts'] });
    try {
      const doc = '\\documentclass{article}\n\\usepackage{fontspec}\n\\setmainfont{Latin Modern Roman}\n\\begin{document}\nHello\n\\end{document}\n';
      const cacheLines = () => seen.filter((m) => /^font cache: \d+ files?, /.test(m));
      const a = await warm.latex(doc, { engine: 'xelatex', output: 'pdf' });
      expect(a.status).toBe('ok');
      const [first] = cacheLines();
      const files = Number(/^font cache: (\d+) files?/.exec(first)![1]);
      expect(files).toBeGreaterThan(1);                  // luaotfload's seed and fontconfig's caches
      const b = await warm.latex(doc, { engine: 'xelatex', output: 'pdf' });
      expect(cacheLines()).toEqual([first, first]);
      expect(Buffer.from(b.pdf).equals(Buffer.from(a.pdf))).toBe(true);
    } finally { warm.dispose(); }
  }, 120_000);

  it("gives the bundle tree's directories one fixed time, however they are reached", async () => {
    // fontconfig trusts a cache only while its directory's time is unchanged; the tree is made
    // afresh, lazily, in every run, so without a fixed time no cache was ever valid
    const { BundleSet, TREE_TIME_MS } = await import(path.join(REPO, 'dist/vfs/bundle.js'));
    const { nodeIO } = await import(path.join(REPO, 'dist/node.js'));
    const { resolveBundleSpecs } = await import(path.join(REPO, 'dist/bundles-config.js'));
    const set = new BundleSet(await nodeIO());
    await set.addAll(resolveBundleSpecs(['core', 'opentype'], path.join(REPO, 'dist/bundles/')));
    const factory = (await import(path.join(REPO, 'dist/xetex.mjs'))).default;
    const M = await factory({ noInitialRun: true, print: () => {}, printErr: () => {} });
    set.install(M.FS);
    const time = (p: string) => M.FS.stat(p).mtime.getTime();
    const dirs = ['/texmf', '/texmf/fonts', '/texmf/fonts/opentype', '/texmf/fonts/opentype/public', '/texmf/fonts/opentype/public/lm'];
    for (const d of dirs) M.FS.readdir(d);               // looking up and listing makes the entries
    M.FS.stat('/texmf/fonts/opentype/public/lm/lmroman10-regular.otf');
    expect(dirs.map(time)).toEqual(dirs.map(() => TREE_TIME_MS));
  }, 60_000);

  it('names the xetex bundle when it is not loaded', async () => {
    const { MetaPost } = await import(path.join(REPO, 'dist/index.js'));
    const bare = await MetaPost.create({ logLevel: 'silent' });
    try {
      const r = await bare.latex('\\documentclass{article}\\begin{document}x\\end{document}', { engine: 'xelatex', output: 'pdf' });
      expect(r.status).toBe('fatal');
      expect(r.diagnostics.map((d: any) => d.message)).toEqual(["TeX found no format xelatex.fmt: the 'xetex' bundle, which has it, is not loaded"]);
    } finally { bare.dispose(); }
  }, 120_000);
});
