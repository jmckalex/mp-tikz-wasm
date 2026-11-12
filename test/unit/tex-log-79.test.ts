/**
 * TeX's 79-byte line in the transcript parser. TeX ends a log line after 79 bytes, so a line can end
 * there because TeX broke it (and goes on in the next) or because it ended there by itself; in the
 * second case the next line end (a \MessageBreak's ^^J, a print_ln) writes an empty line of TeX's own,
 * and an error that follows at once starts without one.
 *
 * The fixtures in test/unit/fixtures/tex-logs/79 are excerpts, byte for byte, of real TeX Live 2025
 * logs written through latex() 0.5.1 with engine 'latex' (pdfTeX, `pdflatex-*`) and 'lualatex'
 * (LuaHBTeX, `lualatex-*`), each excerpt checked to read as its whole log does. The document is an
 * article whose preamble defines four LaTeX3 messages (`probe/bad`, with the help "The probe help
 * text.", and three with a wide help line, below), then `Text.` and, on line 12, the probe in `tex`.
 * Each case comes with its control: the same one byte shorter, or with a short source line.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseTexLogDocument } from '../../src/ts/core.js';
import { parseTexLog } from '../../src/ts/tex/bridge.js';
import { repoRoot } from './oracle.js';

const log = (name: string) => readFileSync(join(repoRoot, 'test', 'unit', 'fixtures', 'tex-logs', '79', `${name}.log.txt`));
const read = (d: { severity: string; message: string; help?: string[]; line?: number }[]) =>
  d.filter((x) => x.severity === 'error' || /probe/.test(x.message)).map(({ severity, message, help, line }) => ({ severity, message, help, line }));

const x = (n: number, c = 'x') => c.repeat(n);
const words = (n: number) => { let s = ''; for (let i = 0; s.length < n; i++) s += (s ? ' ' : '') + 'word' + i; return s.slice(0, n); };
const err = (message: string, help: string[]) => ({ severity: 'error', message, help, line: 12 });
const warn = (message: string, line?: number) => ({ severity: 'warning', message, help: undefined, line });
const UNDEFINED = err('Undefined control sequence.', ['The control sequence at the end of the top line', "of your error message was never \\def'ed. If you have",
  "misspelled it (e.g., `\\hobx'), type `I' and the correct", "spelling (e.g., `I\\hbox'). Otherwise just continue,", "and I'll forget about whatever was undefined."]);
const NOSUCHENV = err('LaTeX Error: Environment nosuchenv undefined.', ['Your command was ignored.', 'Type  I <command> <return>  to replace it with another command,', 'or  <return>  to continue without it.']);
const HELP_PROBE = 'Package probe Error: Help probe.';
const LONG = ` ${words(140)}`;   // the rest of the source line: the context's second line is 79 bytes, ending "..."

// the same diagnostics from both engines' logs
const CASES: Record<string, { tex: string; want: object[] }> = {
  // Clew-app's two cases, right in 0.5.1: an error at once after a line that ended at 79 bytes, and
  // the help at once after a context line of 79 (a primitive's help is print_nl'd: no empty line)
  'c1-message79-then-error': { tex: `\\message{${x(79)}}\\undefinedcs`, want: [UNDEFINED] },
  'c1-control78': { tex: `\\message{${x(78)}}\\undefinedcs`, want: [UNDEFINED] },
  'c2-primitive-context79': { tex: `\\undefinedcs${LONG}`, want: [UNDEFINED] },
  'c2-control': { tex: '\\undefinedcs short', want: [UNDEFINED] },
  // X3: LaTeX's own error after a context line of 79 bytes; pdfTeX's print_ln before an \errhelp help
  // wrote an empty line, and the help was lost
  'x3-latex2e-context79': { tex: `\\begin{nosuchenv}${LONG}`, want: [NOSUCHENV] },
  'x3-control': { tex: '\\begin{nosuchenv} short', want: [NOSUCHENV] },
  // X4: the same for a LaTeX3 error, whose help opens with an empty line: pdfTeX wrote two, and the
  // help began with a paragraph break
  'x4-latex3-context79': { tex: `\\probeerr{}${LONG}`, want: [err('Package probe Error: A probe error.', ['The probe help text.'])] },
  'x4-control': { tex: '\\probeerr{} short', want: [err('Package probe Error: A probe error.', ['The probe help text.'])] },
  // X5: a warning's \MessageBreak after a line of exactly 79 bytes ("Package probe Warning: " is 23):
  // the warning stopped at the empty line, without its second line and its input line
  'x5-warning-break79': { tex: `\\PackageWarning{probe}{${x(56)}\\MessageBreak second part}`, want: [warn(`probe: ${x(56)} second part on input line 12.`, 12)] },
  'x5-control78': { tex: `\\PackageWarning{probe}{${x(55)}\\MessageBreak second part}`, want: [warn(`probe: ${x(55)} second part on input line 12.`, 12)] },
  // a warning that ends at 79 bytes: two empty lines and more follow, and it still ends there
  'x5-end79': { tex: `\\PackageWarning{probe}{${x(38)}}`, want: [warn(`probe: ${x(38)} on input line 12.`, 12)] },
  'x5-end79-name': { tex: `\\PackageWarning{probe}{first\\MessageBreak ${x(38)}}`, want: [warn(`probe: first ${x(38)} on input line 12.`, 12)] },
  // X6: the same in a package error's message
  'x6-error-break79': { tex: `\\PackageError{probe}{${x(56)}\\MessageBreak second part}{help}`, want: [err(`Package probe Error: ${x(56)} second part.`, ['help'])] },
  'x6-control78': { tex: `\\PackageError{probe}{${x(55)}\\MessageBreak second part}{help}`, want: [err(`Package probe Error: ${x(55)} second part.`, ['help'])] },
  'x6-end79': { tex: `\\PackageError{probe}{${x(55)}}{help}`, want: [err(`Package probe Error: ${x(55)}.`, ['help'])] },
  'x6-end79-name': { tex: `\\PackageError{probe}{first\\MessageBreak ${x(55)}}{help}`, want: [err(`Package probe Error: first ${x(55)}.`, ['help'])] },
  // X7: a \message that reads as a warning, 79 bytes, and an error at once: the warning took the
  // error's line
  'x7-warninglike79-then-error': { tex: `\\message{Package probe Warning: ${x(56)}}\\undefinedcs`, want: [warn(`probe: ${x(56)}`), UNDEFINED] },
  'x7-control78': { tex: `\\message{Package probe Warning: ${x(55)}}\\undefinedcs`, want: [warn(`probe: ${x(55)}`), UNDEFINED] },
  // X8: a help line longer than 79 bytes came back as two, broken in a word, and pdfTeX's é broken
  // in two as two U+FFFD (LuaTeX moves the é to the next line)
  'x8-help-wraps': { tex: `\\PackageError{probe}{Help probe}{${words(110)}}`, want: [err(HELP_PROBE, [words(110)])] },
  'x8-help-letter-at-break': { tex: `\\PackageError{probe}{Help probe}{${x(78, 'h')}é tail}`, want: [err(HELP_PROBE, [`${x(78, 'h')}é tail`])] },
  'x8-control': { tex: `\\PackageError{probe}{Help probe}{${x(70, 'h')}é tail}`, want: [err(HELP_PROBE, [`${x(70, 'h')}é tail`])] },
  // X9: a help line of exactly 79 bytes and a \MessageBreak: the help stopped at the empty line
  'x9-help-break79': { tex: `\\PackageError{probe}{Help probe}{${x(79, 'h')}\\MessageBreak second help line}`, want: [err(HELP_PROBE, [x(79, 'h'), 'second help line'])] },
  'x9-control78': { tex: `\\PackageError{probe}{Help probe}{${x(78, 'h')}\\MessageBreak second help line}`, want: [err(HELP_PROBE, [x(78, 'h'), 'second help line'])] },
  'x9-end79': { tex: `\\PackageError{probe}{Help probe}{${x(79, 'h')}}`, want: [err(HELP_PROBE, [x(79, 'h')])] },
  // a LaTeX3 help line of 79 bytes (\msg_new:nnnn {probe} {l3line79} {A~wide~help.} {ééééééééé x61 \\ second~line.}):
  // the empty line after it read as a paragraph break; one wider (l3wide: 10 é, 65 x) came back as two
  'l3-help-line79': { tex: '\\probelt{l3line79}', want: [err('Package probe Error: A wide help.', [`${x(9, 'é')}${x(61)}`, 'second line.'])] },
  'l3-control78': { tex: '\\probelt{l3control}', want: [err('Package probe Error: A wide help.', [`${x(9, 'é')}${x(60)}`, 'second line.'])] },
  'l3-help-wide': { tex: '\\probelt{l3wide}', want: [err('Package probe Error: A wide help.', [`${x(10, 'é')}${x(65)}`, 'second line.'])] },
};

for (const engine of ['pdflatex', 'lualatex']) {
  describe(`TeX's 79-byte line, ${engine}`, () => {
    for (const [name, { want }] of Object.entries(CASES)) {
      it(name, () => expect(read(parseTexLogDocument(log(`${engine}-${name}`), 'doc.tex'))).toEqual(want));
    }
  });
}

describe("TeX's 79-byte line in btex's errors", () => {
  it('reads the help and the message as latex() does: the same texErrorMessage and texErrorHelp', () => {
    for (const name of ['x3-latex2e-context79', 'x6-error-break79', 'x8-help-letter-at-break', 'x9-help-break79']) {
      const want = CASES[name].want.map(({ severity, message, help }: any) => ({ severity, message, help }));
      expect(parseTexLog(log(`pdflatex-${name}`), '', []).map(({ severity, message, help }) => ({ severity, message, help }))).toEqual(want);
    }
  });
});
