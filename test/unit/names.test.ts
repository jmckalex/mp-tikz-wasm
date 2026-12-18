// names.ts: the one rule for every name a caller gives for a file in /work (docs/08 §2.1).
import { describe, it, expect } from 'vitest';
import { nameProblem, checkName, checkFileNames } from '../../src/ts/names.js';

describe('caller-given names', () => {
  it('allows names relative to /work, subdirectories and dots included', () => {
    for (const n of ['doc', 'job', 'sub/doc', 'a/b/c.tex', 'doc.idx', './doc', 'sub/./doc', '.hidden', '..x', 'x..', 'a..b/c', '~/x', '$HOME/x', 'C:\\x', 'a\\..\\b', 'sub//doc', ''])
      expect(nameProblem(n), n).toBeNull();
  });

  it("refuses absolute names and every '..' component", () => {
    for (const n of ['/texmf/x', '/work/doc', '/', '//x'])
      expect(nameProblem(n), n).toBe('is absolute');
    for (const n of ['..', '../x', 'sub/../../texmf/x', 'sub/..', 'a/../b', './..', 'sub/../doc'])
      expect(nameProblem(n), n).toBe("has a '..' component");
  });

  it('says which call, option and name', () => {
    expect(() => checkName('latex(): jobName', '../x')).toThrow(/^mp-tikz-wasm: latex\(\): jobName "\.\.\/x" has a '\.\.' component; it names a file in the job's working directory/);
    expect(() => checkName('run(): jobName', 'sub/doc')).not.toThrow();
    expect(() => checkFileNames('bibtex():', { 'doc.aux': '', '/texmf/x.aux': '' })).toThrow(/^mp-tikz-wasm: bibtex\(\): files key "\/texmf\/x\.aux" is absolute/);
    expect(() => checkFileNames('run():', undefined)).not.toThrow();
  });
});
