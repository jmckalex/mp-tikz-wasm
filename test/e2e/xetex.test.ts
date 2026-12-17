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

  it("reads fontconfig's font cache in later runs instead of the fonts, and the PDF does not change", async () => {
    // fontconfig writes one cache file per font directory into texmf-var, which the instance
    // carries to its next run. Before the fix it wrote none (link() said EMLINK, and the
    // bundle tree's directory times changed every run), so every run scanned every font again.
    // What xetex.wasm opens is counted with a hook on its FS.open.
    const { MetaPost, DEFAULT_BUNDLES } = await import(path.join(REPO, 'dist/index.js'));
    const realXetex = (await import(path.join(REPO, 'dist/xetex.mjs'))).default;
    let fontOpens = 0, cacheWrites = 0;
    const xetex = async (arg: any) => {
      const M = await realXetex(arg);
      const open = M.FS.open;
      M.FS.open = function (this: unknown, p: unknown, flags: unknown, ...rest: unknown[]) {
        const name = typeof p === 'string' ? p : '';
        const writes = typeof flags === 'string' ? /[wa+]/.test(flags) : ((flags as number) & (3 | 64)) !== 0;   // O_WRONLY, O_RDWR, O_CREAT
        if (/^\/texmf\/fonts\/.*\.(otf|ttf|ttc|otc|pfb)$/i.test(name)) fontOpens++;
        if (writes && /^\/texmf-var\/fonts\/cache\/.*\.NEW$/.test(name)) cacheWrites++;   // fontconfig writes each cache as <name>.NEW, then renames it (the host's own restore of texmf-var writes the final names)
        return open.call(this, p, flags, ...rest);
      };
      return M;
    };
    const warm = await MetaPost.create({ logLevel: 'silent', modules: { xetex }, bundles: [...DEFAULT_BUNDLES, 'xetex', 'opentype', 'otf-fonts'] });
    try {
      const doc = '\\documentclass{article}\n\\usepackage{fontspec}\n\\setmainfont{Latin Modern Roman}\n\\begin{document}\nHello\n\\end{document}\n';
      const run = async () => {
        fontOpens = 0; cacheWrites = 0;
        const r = await warm.latex(doc, { engine: 'xelatex', output: 'pdf' });
        expect(r.status).toBe('ok');
        return { pdf: Buffer.from(r.pdf), fontOpens, cacheWrites };
      };
      const a = await run();
      expect(a.cacheWrites).toBeGreaterThan(0);             // the scan, written down
      const b = await run();
      expect(b.cacheWrites).toBe(0);                        // every cache still valid: nothing rescanned
      expect(b.fontOpens * 8).toBeLessThan(a.fontOpens);    // only the document's own fonts (21 of 340)
      expect(b.pdf.equals(a.pdf)).toBe(true);
    } finally { warm.dispose(); }
  }, 120_000);

  it("gives each directory of the bundle tree a time fixed by its entries, before and after it is listed", async () => {
    // fontconfig reads a directory's time, then lists it, and trusts its cache only while the
    // time is unchanged. The tree is made afresh, lazily, in every run, so the time must not
    // depend on when, or in what order, a directory and its entries were made; and a directory
    // that gains an entry (otf-fonts adds lm-math to fonts/opentype/public) must get a new one.
    const { BundleSet, TREE_TIME_MS, dirTimeMs } = await import(path.join(REPO, 'dist/vfs/bundle.js'));
    const { nodeIO } = await import(path.join(REPO, 'dist/node.js'));
    const { resolveBundleSpecs } = await import(path.join(REPO, 'dist/bundles-config.js'));
    const factory = (await import(path.join(REPO, 'dist/xetex.mjs'))).default;
    const io = await nodeIO();
    const dirs = ['/texmf', '/texmf/fonts', '/texmf/fonts/opentype', '/texmf/fonts/opentype/public', '/texmf/fonts/opentype/public/lm'];
    const times = async (bundles: string[]) => {
      const set = new BundleSet(io);
      await set.addAll(resolveBundleSpecs(bundles, path.join(REPO, 'dist/bundles/')));
      const M = await factory({ noInitialRun: true, print: () => {}, printErr: () => {} });
      set.install(M.FS);
      const time = (d: string) => M.FS.stat(d).mtime.getTime();
      return dirs.map((d) => {
        const before = time(d);                           // as fontconfig does: the time first
        const names = M.FS.readdir(d).filter((n: string) => n !== '.' && n !== '..' && !(d === '/texmf' && n === 'ls-R'));
        M.FS.stat(`${d}/${names[0]}`);
        return { before, after: time(d), expected: dirTimeMs(names) };
      });
    };
    const one = await times(['core', 'opentype']);
    for (const t of one) {
      expect([t.before, t.after]).toEqual([t.expected, t.expected]);
      expect(t.expected % 1000).toBe(0);
      expect(t.expected).toBeGreaterThanOrEqual(TREE_TIME_MS);
      expect(t.expected).toBeLessThan(Date.UTC(1970, 0, 15));
    }
    const two = await times(['core', 'opentype', 'otf-fonts']);
    expect(two[3].before).not.toBe(one[3].before);         // fonts/opentype/public gained lm-math
    expect(two[4].before).toBe(one[4].before);             // fonts/opentype/public/lm did not change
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
