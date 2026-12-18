// A texmfDir is mounted read-only (docs/06 §6.1): every write through /texmf fails with EROFS
// at the file-system layer, in MetaPost's module and in every engine's, whatever asked for it,
// so the host's tree stays as it was even if a check above (openout_any = p, names.ts) let a
// name through. Reading is unchanged, and so is every run. texmfWritable: true mounts it as
// before. Always on a scratch clone of build/texmf, never the tree itself. Run after `npm run build`.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(new URL('../..', import.meta.url).pathname);
const TEXMF = path.join(REPO, 'build/texmf');
const built = ['dist/index.js', 'dist/texengine.js', 'dist/bibtex.wasm'].every((f) => fs.existsSync(path.join(REPO, f)))
  && fs.existsSync(path.join(TEXMF, 'web2c/latex.fmt'));
const EROFS = 69;

// every file under a directory, relative to it, with its size and mtime: what a write would change
const tree = (dir: string, base = dir): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const p = path.join(dir, e.name);
  if (e.isDirectory()) return [`${path.relative(base, p)}/`, ...tree(p, base)];
  const st = fs.lstatSync(p);
  return [`${path.relative(base, p)} ${st.size} ${st.mtimeMs} ${st.mode}`];
}).sort();

// each write a module's FS can be asked for, on a file and a directory that exist and on new names
const writes: [string, (FS: any) => unknown][] = [
  ['writeFile, a new file', (FS) => FS.writeFile('/texmf/zz-new.txt', 'x')],
  ['writeFile, over texmf.cnf', (FS) => FS.writeFile('/texmf/web2c/texmf.cnf', 'x')],
  ["writeFile, '/work/../texmf/...'", (FS) => FS.writeFile('/work/../texmf/web2c/zz.txt', 'x')],
  ['open r+', (FS) => FS.open('/texmf/web2c/texmf.cnf', 'r+')],
  ['open a (append)', (FS) => FS.open('/texmf/web2c/texmf.cnf', 'a')],
  ['open w (truncate)', (FS) => FS.open('/texmf/web2c/texmf.cnf', 'w')],
  ['truncate', (FS) => FS.truncate('/texmf/web2c/texmf.cnf', 0)],
  ['mkdir', (FS) => FS.mkdir('/texmf/zz-dir')],
  ['mkdir inside', (FS) => FS.mkdir('/texmf/web2c/zz-dir')],
  ['unlink', (FS) => FS.unlink('/texmf/web2c/texmf.cnf')],
  ['rmdir', (FS) => FS.rmdir('/texmf/web2c')],
  ['rename', (FS) => FS.rename('/texmf/web2c/texmf.cnf', '/texmf/web2c/zz.cnf')],
  ['symlink', (FS) => FS.symlink('/etc/hosts', '/texmf/zz-link')],
  ['chmod', (FS) => FS.chmod('/texmf/web2c/texmf.cnf', 0o777)],
  ['utime', (FS) => FS.utime('/texmf/web2c/texmf.cnf', 0, 0)],
];
const errnoOf = (f: () => unknown): number | 'no error' => { try { f(); return 'no error'; } catch (e: any) { return e?.errno ?? e; } };

describe.skipIf(!built)('texmfDir is mounted read-only', () => {
  let MetaPost: any, runTex: any;
  let scratch: string, clone: string, before: string[], cnf: Buffer;
  beforeAll(async () => {
    ({ MetaPost } = await import(path.join(REPO, 'dist/index.js')));
    ({ runTex } = await import(path.join(REPO, 'dist/texengine.js')));
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mpw-texmf-ro-'));
    clone = path.join(scratch, 'texmf');
    fs.cpSync(TEXMF, clone, { recursive: true });
    before = tree(clone);
    cnf = fs.readFileSync(path.join(clone, 'web2c/texmf.cnf'));
  }, 120_000);
  afterAll(() => { if (scratch) fs.rmSync(scratch, { recursive: true, force: true }); });

  it("MetaPost's module: every write through /texmf fails with EROFS; reading works", async () => {
    const mp = await MetaPost.create({ logLevel: 'silent', texmfDir: clone });
    try {
      const FS = mp.backend.core.M.FS;   // the module's own FS: below every check of the API
      for (const [what, write] of writes) expect(errnoOf(() => write(FS)), what).toBe(EROFS);
      expect(Buffer.from(FS.readFile('/texmf/web2c/texmf.cnf')).equals(cnf)).toBe(true);
      expect(FS.readdir('/texmf/web2c')).toContain('latex.fmt');
      expect(FS.stat('/texmf/web2c/texmf.cnf').size).toBe(cnf.length);
      const s = FS.open('/texmf/web2c/texmf.cnf', 'r'); FS.close(s);
      FS.writeFile('/work/zz-ok.txt', 'x');   // /work is the module's own memory
      expect(tree(clone)).toEqual(before);
    } finally { mp.dispose(); }
  }, 60_000);

  it("an engine's module: the same, through installTexmf as every run mounts it", async () => {
    const mp = await MetaPost.create({ logLevel: 'silent', texmfDir: clone });
    try {
      const core = mp.backend.core;
      const factory = await core.env.tools('bibtex');
      const seen: Record<string, number | 'no error'> = {};
      await runTex(factory, {
        program: '/bin/bibtex', args: ['--version'],
        setup: (M: any) => { M.FS.mkdir('/work'); core.installTexmf(M.FS, M.NODEFS); for (const [what, write] of writes) seen[what] = errnoOf(() => write(M.FS)); },
        collect: () => {}, onLine: () => {},
      });
      for (const [what] of writes) expect(seen[what], what).toBe(EROFS);
      expect(tree(clone)).toEqual(before);
    } finally { mp.dispose(); }
  }, 60_000);

  it('every run works as before on a read-only tree, and leaves it as it was', async () => {
    const mp = await MetaPost.create({ logLevel: 'silent', texmfDir: clone });
    try {
      expect((await mp.run('beginfig(1); label(btex $x^2$ etex, origin); endfig; end.', { format: 'svg' })).status).toBe('ok');
      const l = await mp.latex('\\documentclass{article}\\begin{document}x\\cite{x}\\bibliographystyle{plain}\\bibliography{refs}\\end{document}', { output: 'pdf', files: { 'refs.bib': '@book{x, author={A}, title={T}, publisher={P}, year=2000}\n' } });
      expect(['ok', 'warning']).toContain(l.status);
      expect((await mp.bibtex({ files: l.artifacts })).status).toBe('ok');
      expect((await mp.latex('\\documentclass[tikz]{standalone}\\begin{document}\\tikz\\draw (0,0) circle (1);\\end{document}')).status).toBe('ok');
      expect((await mp.latex('\\documentclass{article}\\usepackage{fontspec}\\setmainfont{Latin Modern Roman}\\begin{document}x\\end{document}', { engine: 'lualatex', output: 'pdf' })).status).toBe('ok');
      // a document's write into the tree: refused by MetaPost (openout_any = p), and below that by the mount
      expect((await mp.run('write "x" to "/texmf/zz-mp.txt"; write EOF to "/texmf/zz-mp.txt"; end.', { format: 'none' })).status).toBe('fatal');
      expect(tree(clone)).toEqual(before);
    } finally { mp.dispose(); }
  }, 300_000);

  it('texmfWritable: true mounts it as before, for a trusted build script', async () => {
    const mp = await MetaPost.create({ logLevel: 'silent', texmfDir: clone, texmfWritable: true });
    try {
      const FS = mp.backend.core.M.FS;
      FS.writeFile('/texmf/zz-writable.txt', 'x');
      expect(fs.readFileSync(path.join(clone, 'zz-writable.txt'), 'utf8')).toBe('x');
      FS.unlink('/texmf/zz-writable.txt');
      expect(fs.existsSync(path.join(clone, 'zz-writable.txt'))).toBe(false);
    } finally { mp.dispose(); }
  }, 60_000);
});
