// preload(): a bundle not named at create() is fetched and becomes part of the tree, for
// MetaPost's own file system (made once, at create()) and for every later TeX run. Until the
// fix, BundleSet kept the index and ls-R it had worked out at the first install, so the new
// bundle's files were never seen (Clew-boss's probe, 2026-12-17).
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(new URL('../..', import.meta.url).pathname);
const has = (...files: string[]) => files.every((f) => fs.existsSync(path.join(REPO, f)));
const built = has('dist/index.js', 'dist/bundles/lm-fonts/manifest.json', 'dist/bundles/opentype/manifest.json', 'dist/luatex.wasm');
const xetexBuilt = built && has('dist/xetex.wasm', 'dist/xdvipdfmx.wasm', 'dist/bundles/xetex/manifest.json', 'dist/bundles/otf-fonts/manifest.json');

const create = async (bundles: string[]) => {
  const { MetaPost } = await import(path.join(REPO, 'dist/index.js'));
  return MetaPost.create({ logLevel: 'silent', bundles });
};
const errors = (r: any) => r.diagnostics.filter((d: any) => d.severity === 'error').map((d: any) => d.message);

describe.skipIf(!built)('preload()', () => {
  it("makes a new bundle's files visible to MetaPost's own file system", async () => {
    // fonts/tfm/ec-lmr10.tfm is in lm-fonts; MetaPost's tree was installed at create()
    const mp = await create(['core', 'cm-tfm']);
    try {
      const src = 'beginfig(1); draw "A" infont "ec-lmr10"; endfig; end.';
      expect((await mp.run(src)).status).not.toBe('ok');
      await mp.preload(['lm-fonts']);
      const r = await mp.run(src);
      expect(errors(r)).toEqual([]);
      expect(r.status).toBe('ok');
    } finally { mp.dispose(); }
  }, 120_000);

  it("makes a new bundle's files visible to later TeX runs (LuaLaTeX and fontspec)", async () => {
    const mp = await create(['core', 'cm-tfm', 'cm-type1', 'lm-fonts', 'tex-plain', 'latex-core', 'latex-extra', 'luatex']);
    try {
      const doc = '\\documentclass{article}\n\\usepackage{fontspec}\n\\setmainfont{Latin Modern Roman}\n\\begin{document}\nHello\n\\end{document}\n';
      const before = await mp.latex(doc, { engine: 'lualatex' });
      expect(errors(before).join('\n')).toMatch(/fontspec\.sty' not found/);
      await mp.preload(['opentype']);
      const after = await mp.latex(doc, { engine: 'lualatex' });
      expect(errors(after)).toEqual([]);
      expect(after.status).toBe('ok');
    } finally { mp.dispose(); }
  }, 120_000);

  it.skipIf(!xetexBuilt)("lets fontconfig find a font whose bundle came after its cache was written", async () => {
    // the first run caches fonts/opentype/public without lm-math; otf-fonts adds it, the
    // directory's time changes with its entries, and fontconfig scans it again
    const { DEFAULT_BUNDLES } = await import(path.join(REPO, 'dist/index.js'));
    const mp = await create([...DEFAULT_BUNDLES, 'xetex', 'opentype']);
    try {
      const head = '\\documentclass{article}\n\\usepackage{fontspec}\n\\setmainfont{Latin Modern Roman}\n\\begin{document}\n';
      expect((await mp.latex(`${head}Hello\n\\end{document}\n`, { engine: 'xelatex', output: 'pdf' })).status).toBe('ok');
      await mp.preload(['otf-fonts']);
      const r = await mp.latex(`${head}{\\fontspec{Latin Modern Math}x}\n\\end{document}\n`, { engine: 'xelatex', output: 'pdf' });
      expect(errors(r)).toEqual([]);
      expect(r.status).toBe('ok');
    } finally { mp.dispose(); }
  }, 120_000);
});
