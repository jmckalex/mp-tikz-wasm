// dvips (dvips.wasm) and ps2pdf (Ghostscript with pdfwrite): latex()'s DVI to PostScript, the
// whole document or one page, and PostScript to PDF. dvips reads its config.ps and .pro headers
// from the opt-in `ghostscript` bundle; ps2pdf() runs on the lean-pdf Ghostscript in
// dist/ghostscript-pdf/ (vendor/GHOSTSCRIPT.lock, scripts/build-ghostscript.sh). Run after
// `npm run build` and `npm run build:dvips`; skipped where dvips.wasm was not built, the PDF
// itself where dist/ghostscript-pdf/ was not. scripts/golden-dvips.mjs compares the PostScript
// with TeX Live's dvips and the PDF with native Ghostscript's, byte for byte.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO = path.resolve(new URL('../..', import.meta.url).pathname);
const built = fs.existsSync(path.join(REPO, 'dist/index.js'))
  && fs.existsSync(path.join(REPO, 'dist/dvips.wasm'))
  && fs.existsSync(path.join(REPO, 'dist/bundles/ghostscript/manifest.json'));
const withGhostscriptPdf = built && fs.existsSync(path.join(REPO, 'dist/ghostscript-pdf/gs.wasm'));
const withLean = built && fs.existsSync(path.join(REPO, 'dist/ghostscript/gs.wasm'));

// a colour that runs across the page break, a font met first on page 1, a papersize special on page 1 only
const DOC = String.raw`\documentclass{article}
\usepackage{xcolor}
\special{papersize=5in,7in}
\begin{document}
\textbf{Bold} on page one. \color{blue}Blue from here on.
\newpage
Still blue on page two, and \textbf{bold}.
\end{document}`;
const text = (b: Uint8Array) => Buffer.from(b).toString('latin1');

describe.skipIf(!built)('dvips', () => {
  let MetaPost: any, DviPages: any, DEFAULT_BUNDLES: string[];
  let mp: any, dvi: Uint8Array;
  const records: string[] = [];

  beforeAll(async () => {
    ({ MetaPost, DviPages, DEFAULT_BUNDLES } = await import(path.join(REPO, 'dist/index.js')));
    mp = await MetaPost.create({ bundles: [...DEFAULT_BUNDLES, 'ghostscript'], logLevel: 'info', logger: (r: any) => records.push(`${r.source}: ${r.message}`) });
    const r = await mp.latex(DOC, { output: 'dvi' });
    expect(r.status).toBe('ok');
    expect(r.pages).toEqual([]);
    dvi = r.dvi;
  }, 120_000);
  afterAll(() => mp?.dispose());

  it("latex() with output 'dvi' returns TeX's DVI", () => {
    expect(dvi[0]).toBe(247);
    expect(dvi[1]).toBe(2);
    expect(new DviPages(dvi).pageCount).toBe(2);
  });

  it('writes the whole document, the same bytes every run', async () => {
    const a = await mp.dvips({ dvi });
    expect(a.status).toBe('ok');
    expect(a.diagnostics).toEqual([]);
    const ps = text(a.ps);
    expect(ps.startsWith('%!PS-Adobe-2.0\n%%Creator: dvips(k) 2025.1')).toBe(true);
    expect(ps).toContain('%%Pages: 2\n');
    expect(ps).toContain('%%CreationDate: Wed Jan  1 00:00:00 2025\n');   // date 'fixed'
    expect(ps).toContain('%%BoundingBox: 0 0 360 504\n');                 // papersize=5in,7in
    expect(ps).toContain('%%BeginProcSet: color.pro');
    const b = await mp.dvips({ dvi });
    expect(Buffer.from(b.ps).equals(Buffer.from(a.ps))).toBe(true);
    expect(records.some((m) => /^host: dvips doc\.dvi: ok, \d+-byte PostScript/.test(m))).toBe(true);
  }, 60_000);

  it('writes one page alone from DviPages, as from the whole DVI, in any order', async () => {
    const pages = new DviPages();
    for (let i = 0; i < dvi.length; i += 50) pages.push(dvi.subarray(i, i + 50));
    const two = await mp.dvips({ dvi: pages.pageDvi(2), page: 2 });
    const one = await mp.dvips({ dvi: pages.pageDvi(1), page: 1 });
    const fromWhole = await mp.dvips({ dvi, page: 2 });
    expect(two.status).toBe('ok');
    expect(Buffer.from(two.ps).equals(Buffer.from(fromWhole.ps))).toBe(true);
    const ps = text(two.ps);
    expect(ps).toContain('%%Pages: 1\n');
    expect(ps).toContain('%%Page: 2 1\n');                    // \count0 2, the first page of this file
    expect(ps).toContain('%%BoundingBox: 0 0 360 504\n');   // page 1's papersize special
    expect(ps).toMatch(/%%DocumentFonts: .*CMBX10/);           // page 1's font, used again
    expect(ps).toMatch(/Blue|0 0 1 TeXcolorrgb/);              // the colour carried over the break
    expect(text(one.ps)).toContain('%%Page: 1 1\n');
    const again = await mp.dvips({ dvi: new DviPages(dvi).pageDvi(2), page: 2 });
    expect(Buffer.from(again.ps).equals(Buffer.from(two.ps))).toBe(true);
  }, 60_000);

  it('says what went wrong', async () => {
    const r = await mp.dvips({ dvi: Uint8Array.from([247, 2, 1, 2, 3]) });
    expect(r.status).toBe('error');
    expect(r.ps).toBeNull();
    expect(r.diagnostics[0]).toMatchObject({ severity: 'error', source: 'dvips' });
    await expect(mp.dvips({ dvi, page: 0 })).rejects.toThrow(/page must be/);
    const missing = await mp.dvips({ dvi: (await mp.latex(String.raw`\documentclass{article}\usepackage{graphicx}\begin{document}\includegraphics[bb=0 0 10 10]{nothere.eps}\end{document}`, { output: 'dvi' })).dvi });
    expect(missing.status).toBe('warning');
    expect(missing.exitCode).toBe(1);                      // as TeX Live's dvips: it carried on
    expect(missing.ps).not.toBeNull();
    expect(missing.diagnostics).toEqual([{ severity: 'warning', source: 'dvips', message: 'Could not find figure file nothere.eps; continuing.' }]);
  }, 60_000);

  it('makes a font with no file an error, as latex() does, and still returns the PostScript', async () => {
    // T1-encoded Computer Modern is cm-super's, which no bundle has: its text would be blank
    const t1 = await mp.latex(String.raw`\documentclass{article}\usepackage[T1]{fontenc}\begin{document}Blank text.\end{document}`, { output: 'dvi' });
    const r = await mp.dvips({ dvi: t1.dvi });
    expect(r.status).toBe('error');
    expect(r.ps).not.toBeNull();
    expect(r.diagnostics).toEqual([{
      severity: 'error', source: 'dvips',
      message: 'dvips found no font file for ecrm1000: their characters are blank in the PostScript (no entry in the font map, or the font is not bundled)',
      help: ['T1-encoded Computer Modern (ec*, tc* fonts) needs cm-super, which no bundle has: \\usepackage{lmodern} uses Latin Modern, which is bundled'],
    }]);
    // with lmodern the same text has its fonts
    const lm = await mp.latex(String.raw`\documentclass{article}\usepackage[T1]{fontenc}\usepackage{lmodern}\begin{document}Text.\end{document}`, { output: 'dvi' });
    expect((await mp.dvips({ dvi: lm.dvi })).status).toBe('ok');
  }, 60_000);

  // ps2pdf() loads dist/ghostscript-pdf/ (lean-pdf: pdfwrite) on its first call, whatever the bundles say
  it.skipIf(!withGhostscriptPdf)('turns the PostScript into a PDF, the same bytes every time, in-process and in a worker', async () => {
    const ps = (await mp.dvips({ dvi })).ps;
    const r = await mp.ps2pdf({ ps });
    expect(r.status).toBe('ok');
    expect(r.diagnostics).toEqual([]);
    const pdf = text(r.pdf);
    expect(pdf.startsWith('%PDF-1.4\n')).toBe(true);
    expect(pdf).not.toMatch(/\/CreationDate|\/ModDate|\/ID\s*\[|x:xmpmeta/);      // the reproducible mode
    expect(pdf.match(/\/Type\s*\/Page\b/g)?.length).toBe(2);
    expect(pdf).toMatch(/\/MediaBox\s*\[0 0 360 504\]/);                          // papersize=5in,7in
    const descriptors = pdf.match(/\/Type\s*\/FontDescriptor\b/g)?.length ?? 0;
    expect(descriptors).toBeGreaterThan(1);                                                  // CMR10, CMBX10
    expect(pdf.match(/\/FontFile\d?\b/g)?.length).toBe(descriptors);                      // every font embedded
    expect(records.some((m) => /^host: ps2pdf: ok, \d+-byte PDF/.test(m))).toBe(true);
    const again = await mp.ps2pdf({ ps });
    expect(Buffer.from(again.pdf).equals(Buffer.from(r.pdf))).toBe(true);
    // a new instance, here in a worker_threads worker, loads its own module: the same bytes
    const w = await MetaPost.create({ bundles: DEFAULT_BUNDLES, worker: true, logLevel: 'silent' });
    try {
      const wr = await w.ps2pdf({ ps });
      expect(wr.status).toBe('ok');
      expect(Buffer.from(wr.pdf).equals(Buffer.from(r.pdf))).toBe(true);
    } finally { w.dispose(); }
    // one page, from DviPages
    const page = await mp.ps2pdf({ ps: (await mp.dvips({ dvi: new DviPages(dvi).pageDvi(2), page: 2 })).ps });
    expect(page.status).toBe('ok');
    expect(text(page.pdf).match(/\/Type\s*\/Page\b/g)?.length).toBe(1);
    // plain: ps2pdf's arguments alone, so the dates are the clock's
    const plain = await mp.ps2pdf({ ps, plain: true });
    expect(plain.status).toBe('ok');
    expect(text(plain.pdf)).toMatch(/\/CreationDate/);
  }, 120_000);

  it.skipIf(!withLean)('says so when the module has no pdfwrite', async () => {
    const lean = await MetaPost.create({ bundles: DEFAULT_BUNDLES, logLevel: 'silent', ghostscriptPdfBaseUrl: pathToFileURL(path.join(REPO, 'dist/ghostscript/')).href });
    try {
      const r = await lean.ps2pdf({ ps: '%!PS\nshowpage\n' });
      expect(r.status).toBe('error');
      expect(r.pdf).toBeNull();
      expect(r.diagnostics[0]).toMatchObject({ severity: 'error', source: 'ghostscript' });
      expect(r.diagnostics[0].message).toMatch(/no pdfwrite device \(its output devices: bbox, nullpage\)/);
    } finally { lean.dispose(); }
  }, 60_000);

  it('says so when the module cannot be loaded', async () => {
    const none = await MetaPost.create({ bundles: DEFAULT_BUNDLES, logLevel: 'silent', ghostscriptPdfBaseUrl: pathToFileURL(path.join(REPO, 'dist/no-such-dir/')).href });
    try {
      const r = await none.ps2pdf({ ps: '%!PS\nshowpage\n' });
      expect(r.status).toBe('error');
      expect(r.pdf).toBeNull();
      expect(r.diagnostics[0].message).toMatch(/^ps2pdf needs Ghostscript with pdfwrite: Ghostscript could not be loaded from .*no-such-dir\/gs\.wasm/);
      expect(r.diagnostics[0].help?.[0]).toMatch(/ghostscript-pdf\//);
    } finally { none.dispose(); }
  }, 60_000);
});
