import { describe, it, expect } from 'vitest';
import { kpseMagstep, kpseMagstepFix, maketexMag, guessMode, mfCommand, mfModeCheck, parseMetafontLog, MF_BASE_ARGS } from '../../src/ts/metafont.js';

// mktexpk's arithmetic as kpathsea does it (magstep.c, tex-make.c); scripts/golden-mf.mjs checks
// these against the command lines TeX Live's kpathsea really runs, through dvips.
describe('metafont: mktexpk arithmetic', () => {
  it('kpseMagstep: magsteps of a base resolution, half steps included, rounded as kpathsea rounds', () => {
    expect([0, 1, 2, 3, 4].map((n) => kpseMagstep(n, 600))).toEqual([600, 657, 720, 789, 864]);
    expect([-1, -2].map((n) => kpseMagstep(n, 600))).toEqual([548, 500]);
    expect(kpseMagstep(1, 300)).toBe(329);
  });
  it('kpseMagstepFix: a resolution within 1 of a magstep becomes it; others stay', () => {
    expect(kpseMagstepFix(657, 600)).toBe(657);
    expect(kpseMagstepFix(658, 600)).toBe(657);
    expect(kpseMagstepFix(721, 600)).toBe(720);
    expect(kpseMagstepFix(650, 600)).toBe(650);
    expect(kpseMagstepFix(549, 600)).toBe(548);
  });
  it("maketexMag: the quotient form kpathsea always passes (its magstep form is never reached)", () => {
    expect(maketexMag(600, 600)).toBe('1+0/600');
    expect(maketexMag(657, 600)).toBe('1+57/600');
    expect(maketexMag(720, 600)).toBe('1+120/600');
    expect(maketexMag(548, 600)).toBe('0+548/600');
    expect(maketexMag(360, 300)).toBe('1+60/300');
    expect(maketexMag(8000, 8000)).toBe('1+0/(2*4000)');
    expect(maketexMag(4600, 4600)).toBe('1+0/(4000+600)');
  });
  it("guessMode: mktexpk's table", () => {
    expect(guessMode(600)).toBe('ljfour');
    expect(guessMode(300)).toBe('cx');
    expect(guessMode(1200)).toBe('ultre');
    expect(guessMode(601)).toBeUndefined();
  });
  it("mfCommand and mfModeCheck: mktexpk's command lines, split as its shell splits them", () => {
    expect(mfCommand('ljfour', '1+57/600', 'cmr10')).toEqual(['\\mode:=ljfour;', 'mag:=1+57/600;', 'nonstopmode;', 'input', 'cmr10']);
    expect(mfModeCheck('cx')).toEqual(['\\mode:=cx;mode_setup;message"BDPI= "&decimal round pixels_per_inch;end.']);
    expect(MF_BASE_ARGS).toEqual(['-ini', '-jobname=mf', '-progname=mf', '-translate-file=cp227.tcx', 'mf.ini']);
  });
  it('parseMetafontLog: errors with their line', () => {
    const d = parseMetafontLog('(cmr10.mf\n! Strange path (turning number is zero).\n<to be read again>\nl.42 endchar;\n\n! I can\'t find file `x.mf\'.\n');
    expect(d).toEqual([
      { severity: 'error', source: 'metafont', message: 'Strange path (turning number is zero).', line: 42 },
      { severity: 'error', source: 'metafont', message: "I can't find file `x.mf'." },
    ]);
  });
});
