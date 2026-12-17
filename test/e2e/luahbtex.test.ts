// engine 'luahblatex': TeX Live's lualatex on luahbtex.wasm, opt-in. What it must not change: the
// default runs pdfTeX and 'lualatex' runs LuaTeX (luatex.wasm, dvilualatex.fmt), and neither ever
// starts luahbtex.wasm. Where its formats are: web2c/luahbtex/lualatex.fmt, and plain LuaTeX's
// web2c/luatex/luatex.fmt (TeXforge's), are loaded by path; no engine finds either by name.
// Run after `npm run build`, scripts/build-luahbtex-wasm.sh and scripts/make-formats.mjs.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(new URL('../..', import.meta.url).pathname);
const TEXMF = path.join(REPO, 'build/texmf');
const built = ['dist/index.js', 'dist/tex.wasm', 'dist/luatex.wasm', 'dist/xetex.wasm', 'dist/luahbtex.wasm', 'build/texmf/web2c/luahbtex/lualatex.fmt', 'build/texmf/web2c/luatex/luatex.fmt']
  .every((f) => fs.existsSync(path.join(REPO, f)));

// a document that says which engine and shaper ran it
const PROBE = String.raw`\documentclass{article}
\usepackage{fontspec}
\setmainfont{lmroman10-regular.otf}[Renderer=HarfBuzz]
\begin{document}
office\directlua{
  local hb, lib = pcall(require, 'luaharfbuzz')
  texio.write_nl('PROBE engine=' .. tostring(status.luatex_engine) .. ';')
  texio.write_nl('PROBE luaharfbuzz=' .. (hb and lib.version() or 'none') .. ';')
  texio.write_nl('PROBE shaper=' .. (font.getfont(font.current()).hb and 'harf' or 'node') .. ';')
}
\end{document}`;
const probes = (log: string) => Object.fromEntries([...log.matchAll(/^PROBE ([^=]+)=([^;\n]*)/gm)].map((m) => [m[1], m[2]]));

describe.skipIf(!built)('luahblatex', () => {
  let mp: any;
  const runs = { luatex: 0, luahbtex: 0 };
  beforeAll(async () => {
    const { MetaPost } = await import(path.join(REPO, 'dist/index.js'));
    const luatex = (await import(path.join(REPO, 'dist/luatex.mjs'))).default;
    const luahbtex = (await import(path.join(REPO, 'dist/luahbtex.mjs'))).default;
    mp = await MetaPost.create({
      logLevel: 'silent', texmfDir: TEXMF,
      modules: { luatex: (o: any) => { runs.luatex++; return luatex(o); }, luahbtex: (o: any) => { runs.luahbtex++; return luahbtex(o); } },
    });
  }, 60_000);
  afterAll(() => mp?.dispose());

  it("the default and 'lualatex' never run luahbtex.wasm", async () => {
    const d = await mp.latex(String.raw`\documentclass{article}\begin{document}x\end{document}`);
    expect(d.status).toBe('ok');
    expect(d.texLog).toMatch(/^This is pdfTeX, /);
    for (const output of ['svg', 'pdf', 'dvi'] as const) {
      const before = runs.luatex;
      const r = await mp.latex(PROBE, { engine: 'lualatex', output });
      expect(r.status).toBe('ok');
      expect(r.format).toBe('dvilualatex');
      expect(r.texLog).toMatch(/^This is LuaTeX, Version 1\.21\.0/);
      // LuaTeX without HarfBuzz: Renderer=HarfBuzz is node mode, as in TeX Live's dvilualatex
      expect(probes(r.texLog)).toMatchObject({ engine: 'luatex', luaharfbuzz: 'none', shaper: 'node' });
      expect(runs.luatex).toBe(before + 1);
    }
    // 'auto' picks 'lualatex' for \directlua, never 'luahblatex'
    const a = await mp.latex(PROBE, { engine: 'auto' });
    expect(a.format).toBe('dvilualatex');
    expect(runs.luahbtex).toBe(0);
  }, 120_000);

  it("'luahblatex' runs luahbtex.wasm with lualatex.fmt, and HarfBuzz shapes", async () => {
    const before = runs.luahbtex;
    const r = await mp.latex(PROBE, { engine: 'luahblatex', output: 'pdf' });
    expect(r.status).toBe('ok');
    expect(r.format).toBe('lualatex');
    expect(r.pdf.length).toBeGreaterThan(1000);
    expect(r.texLog).toMatch(/^This is LuaHBTeX, Version 1\.21\.0 \(TeX Live 2025\)\s+\(format=lualatex 2025\.1\.1\)/);
    expect(probes(r.texLog)).toMatchObject({ engine: 'luahbtex', luaharfbuzz: '10.2.0', shaper: 'harf' });
    expect(runs.luahbtex).toBe(before + 1);
  }, 60_000);

  it("'luahblatex' makes PDF only, and says to use 'lualatex' otherwise", async () => {
    await expect(mp.latex(PROBE, { engine: 'luahblatex' })).rejects.toThrow(/engine 'luahblatex' makes PDF.*engine 'lualatex' for SVG/);
    await expect(mp.latex(PROBE, { engine: 'luahblatex', output: 'dvi' })).rejects.toThrow(/engine 'luahblatex' makes PDF.*engine 'lualatex' for DVI/);
  });

  it("'luahblatex' without the 'luahbtex' bundle names the bundle", async () => {
    const { MetaPost, DEFAULT_BUNDLES } = await import(path.join(REPO, 'dist/index.js'));
    const bundled = await MetaPost.create({ logLevel: 'silent', bundles: [...DEFAULT_BUNDLES, 'opentype'] });
    try {
      const r = await bundled.latex(String.raw`\documentclass{article}\begin{document}x\end{document}`, { engine: 'luahblatex', output: 'pdf' });
      expect(r.status).toBe('fatal');
      expect(r.diagnostics.map((d: any) => d.message)).toEqual(["LuaHBTeX found no format web2c/luahbtex/lualatex.fmt: the 'luahbtex' bundle, which has it, is not loaded"]);
      expect(r.diagnostics[0].help.join(' ')).toContain("bundles: [...DEFAULT_BUNDLES, 'opentype', 'luahbtex']");
    } finally { bundled.dispose(); }
  }, 60_000);
});

// The opt-in `luahbtex` bundle (web2c/luahbtex/lualatex.fmt, nothing else) with 'opentype' and the
// defaults, and no texmfDir: each gate case (scripts/golden-luahbtex.mjs, which proves texmfDir mode
// byte-equal to native LuaHBTeX) gives the same PDF, byte for byte, as on the tree the bundles are
// cut from. Fonts no bundle has are TeX Live's (OFL), copied at run time; a case without them skips.
const GATE = path.join(REPO, 'test/golden/luahbtex');
const TLFONTS = '/usr/local/texlive/2025/texmf-dist/fonts';
const gateCases = fs.existsSync(GATE) ? fs.readdirSync(GATE).filter((f) => f.endsWith('.tex')).sort() : [];
const gateFonts = (src: string) => [...src.matchAll(/^% fonts: (.*)$/gm)].flatMap((m) => m[1].trim().split(/\s+/)).map((p) => path.join(TLFONTS, p));
const bundleBuilt = built && fs.existsSync(path.join(REPO, 'dist/bundles/luahbtex/manifest.json'));

describe.skipIf(!bundleBuilt)("the 'luahbtex' bundle", () => {
  let onTree: any, onBundles: any;
  beforeAll(async () => {
    const { MetaPost, DEFAULT_BUNDLES } = await import(path.join(REPO, 'dist/index.js'));
    onTree = await MetaPost.create({ logLevel: 'silent', texmfDir: TEXMF });
    onBundles = await MetaPost.create({ logLevel: 'silent', bundles: [...DEFAULT_BUNDLES, 'opentype', 'luahbtex'] });
  }, 60_000);
  afterAll(() => { onTree?.dispose(); onBundles?.dispose(); });

  it('carries lualatex.fmt alone, and is in no default', async () => {
    const { DEFAULT_BUNDLES } = await import(path.join(REPO, 'dist/index.js'));
    expect(DEFAULT_BUNDLES).not.toContain('luahbtex');
    const m = JSON.parse(fs.readFileSync(path.join(REPO, 'dist/bundles/luahbtex/manifest.json'), 'utf8'));
    expect(Object.keys(m.files)).toEqual(['web2c/luahbtex/lualatex.fmt']);
    expect(m.files['web2c/luahbtex/lualatex.fmt'].size).toBe(fs.statSync(path.join(TEXMF, 'web2c/luahbtex/lualatex.fmt')).size);
  });

  for (const c of gateCases) {
    const src = fs.readFileSync(path.join(GATE, c), 'utf8');
    const fonts = gateFonts(src);
    it.skipIf(!fonts.every((f) => fs.existsSync(f)))(`${c}: the same PDF as on the tree`, async () => {
      const files = Object.fromEntries(fonts.map((f) => [path.basename(f), fs.readFileSync(f)]));
      const a = await onTree.latex(src, { engine: 'luahblatex', output: 'pdf', files });
      const b = await onBundles.latex(src, { engine: 'luahblatex', output: 'pdf', files });
      expect(a.status).toBe('ok');
      expect(b.status).toBe('ok');
      expect(b.texLog).toMatch(/^This is LuaHBTeX, Version 1\.21\.0/);
      expect(Buffer.from(b.pdf).equals(Buffer.from(a.pdf))).toBe(true);
    }, 60_000);
  }
});

// Each engine, as each of its prognames, asked for the two new formats by name: none finds them
// (TEXFORMATS is web2c/ alone, and ls-R leaves the per-engine directories out). By path they load.
describe.skipIf(!built)('per-engine formats are found by path only', () => {
  async function run(mod: string, prog: string, args: string[]) {
    const create = (await import(path.join(REPO, 'dist', `${mod}.mjs`))).default;
    const out: string[] = []; let code = -1;
    const M = await create({
      print: (s: string) => out.push(s), printErr: (s: string) => out.push(s), noInitialRun: true, thisProgram: `/bin/${mod}`,
      preRun: [(M: any) => Object.assign(M.ENV, { TEXMFCNF: '/texmf/web2c', SOURCE_DATE_EPOCH: '1735689600', FORCE_SOURCE_DATE: '1' })],
      onExit: (c: number) => { code = c; },
    });
    M.FS.mkdir('/bin'); M.FS.writeFile(`/bin/${mod}`, '');
    M.FS.mkdir('/texmf'); M.FS.mount(M.NODEFS, { root: TEXMF }, '/texmf');
    M.FS.mkdir('/work'); M.FS.chdir('/work');
    try { const r = M.callMain([...args, `-progname=${prog}`]); if (typeof r === 'number') code = r; } catch (e: any) { if (e?.name === 'ExitStatus') code = e.status; else throw e; }
    return { code, out: out.join('\n') };
  }
  const ENGINES: [string, string[]][] = [
    ['tex', ['tex', 'etex', 'pdftex', 'latex', 'pdflatex']],
    ['luatex', ['luatex', 'lualatex', 'dviluatex', 'dvilualatex']],
    ['luahbtex', ['luahbtex', 'lualatex', 'luatex']],
    ['xetex', ['xetex', 'xelatex']],
  ];
  for (const [mod, prognames] of ENGINES)
    for (const prog of prognames)
      it(`${mod} as ${prog}: no lualatex.fmt, no luatex.fmt by name`, async () => {
        for (const fmt of ['lualatex', 'luatex']) {
          const r = await run(mod, prog, [`-fmt=${fmt}`, '-interaction=nonstopmode', '\\relax']);
          expect(r.out).toContain(`I can't find the format file \`${fmt}.fmt'!`);
          expect(r.code).not.toBe(0);
        }
      }, 60_000);

  it('by path: luahbtex.wasm loads lualatex.fmt, luatex.wasm loads plain luatex.fmt', async () => {
    const hb = await run('luahbtex', 'lualatex', ['-fmt=/texmf/web2c/luahbtex/lualatex', '-interaction=nonstopmode', '\\message{FMT=\\fmtname}\\csname @@end\\endcsname\\end']);
    expect(hb.out).toMatch(/FMT=LaTeX2e/);
    expect(hb.out).not.toMatch(/can't find the format/);
    const plain = await run('luatex', 'luatex', ['-fmt=/texmf/web2c/luatex/luatex', '-interaction=nonstopmode', '\\message{FMT=\\fmtname}\\end']);
    expect(plain.out).toMatch(/FMT=plain/);
    expect(plain.code).toBe(0);
  }, 60_000);
});
