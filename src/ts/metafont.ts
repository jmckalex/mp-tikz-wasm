/**
 * metafont.ts — what metafont(), gftopk() and makePk() share with the build
 * (scripts/make-mf-base.mjs) and the byte gate (scripts/golden-mf.mjs):
 * Metafont's environment in a module, the base's dump, and mktexpk's
 * arithmetic, ported from TeX Live 2025's kpathsea (magstep.c, tex-make.c)
 * and mktexpk so that makePk() asks Metafont for exactly what mktexpk would.
 */
import type { Diagnostic } from './types.js';
import { runTex, type TexFactory, type TexModule } from './texengine.js';
import { mkdirp } from './vfs/lazyfs.js';

/** The files of the Metafont kit (dist/metafont/): the base's sources, its translation file, the prebuilt base. */
export const MF_BASE_SOURCES = ['mf.ini', 'plain.mf', 'modes.mf'] as const;
export const MF_TCX = 'cp227.tcx';
export const MF_BASE = 'mf.base';

/**
 * The base's dump, as TeX Live's fmtutil.cnf has it (`mf mf-nowin - -translate-file=cp227.tcx
 * mf.ini`, which fmtutil runs as `mf-nowin -ini -jobname=mf -progname=mf -translate-file=cp227.tcx
 * mf.ini`). mf.ini, plain.mf and modes.mf are in the working directory, so their names, which
 * Metafont keeps in the base's string pool, are the bare ones whatever the host's paths.
 */
export const MF_BASE_ARGS = ['-ini', '-jobname=mf', '-progname=mf', `-translate-file=${MF_TCX}`, 'mf.ini'];

/** Where a run's base is (MFBASES) and where the dump finds the translation file (WEB2C). */
export const MF_BASE_DIR = '/mfbase';
export const MF_TCX_DIR = '/mfkit';

/**
 * Metafont's variables in a module, ahead of texmf.cnf: the working directory first, then
 * whatever the host's tree has under metafont/ and fonts/source/; the base in MF_BASE_DIR; no
 * mktex* script (there is no process to run one). main_memory is TeX Live's: the base records
 * the size it was dumped at, so a dump at another size is another file (it still loads).
 */
export function mfEnv(): Record<string, string> {
  return {
    MFINPUTS: '.;$TEXMF/metafont//;$TEXMF/fonts/source//',
    MFBASES: MF_BASE_DIR,
    WEB2C: MF_TCX_DIR,
    main_memory: '5000000',
    MKTEXMF: '0', MKTEXTFM: '0', MKTEXPK: '0', MKTEXFMT: '0',
  };
}

/** kpathsea's magstep(n, bdpi) (magstep.c): the resolution of magstep n/2 at bdpi, rounded. */
export function kpseMagstep(n: number, bdpi: number): number {
  let neg = false;
  if (n < 0) { neg = true; n = -n; }
  let t: number;
  if (n & 1) { n &= ~1; t = 1.095445115; } else t = 1.0;
  while (n > 8) { n -= 8; t = t * 2.0736; }
  while (n > 0) { n -= 2; t = t * 1.2; }
  return Math.trunc(0.5 + (neg ? bdpi / t : bdpi * t));
}

/**
 * kpathsea_magstep_fix (magstep.c): a resolution within 1 of a true magstep (half steps
 * included) of bdpi becomes that magstep's resolution, as drivers do before they ask for a
 * bitmap: 657 for 657.27 (magstep 0.5 at 600), 720 for magstep 1.
 */
export function kpseMagstepFix(dpi: number, bdpi: number): number {
  const MAGSTEP_MAX = 40;
  let realDpi = 0;
  const sign = dpi < bdpi ? -1 : 1;
  for (let m = 0; !realDpi && m < MAGSTEP_MAX; m++) {
    const mdpi = kpseMagstep(m * sign, bdpi);
    if (Math.abs(mdpi - dpi) <= 1) realDpi = mdpi;
    else if ((mdpi - dpi) * sign > 0) realDpi = dpi;
  }
  return realDpi || dpi;
}

/**
 * MAKETEX_MAG as kpathsea computes it for mktexpk (tex-make.c, set_maketex_mag). Its magstep
 * branch is never taken (magstep_fix's m_ret is a comparison that is 0 for every real
 * resolution), so this is always the quotient form: 1+0/600, 1+57/600, 1+120/600.
 */
export function maketexMag(dpi: number, bdpi: number): string {
  const q = Math.floor(dpi / bdpi), r = dpi % bdpi;
  if (bdpi <= 4000) return `${q}+${r}/${bdpi}`;
  const f = Math.floor(bdpi / 4000), rr = bdpi % 4000;
  if (f > 1) return rr > 0 ? `${q}+${r}/(${f}*${(bdpi - rr) / f}+${rr})` : `${q}+${r}/(${f}*${bdpi / f})`;
  return `${q}+${r}/(4000+${rr})`;
}

/** mktexpk's guess of a mode from the base resolution, when none is given or it is 'default'. */
export function guessMode(bdpi: number): string | undefined {
  return ({ 85: 'sun', 100: 'nextscrn', 180: 'toshiba', 300: 'cx', 360: 'epstylus', 400: 'nexthi', 600: 'ljfour', 720: 'epscszz', 1200: 'ultre', 1270: 'linoone', 8000: 'dpdfezzz' } as Record<number, string>)[bdpi];
}

/** mktexpk's Metafont command line, split into words as its shell splits `$cmd`. */
export function mfCommand(mode: string, mag: string, font: string): string[] {
  return [`\\mode:=${mode};`, `mag:=${mag};`, 'nonstopmode;', 'input', font];
}

/** mktexpk's check that a mode is a bdpi one: Metafont prints `BDPI= <round pixels_per_inch>`. */
export function mfModeCheck(mode: string): string[] {
  return [`\\mode:=${mode};mode_setup;message"BDPI= "&decimal round pixels_per_inch;end.`];
}

/** The errors after which mktexpk keeps the font all the same. */
export const MKTEXPK_ACCEPTED = [/^! Strange path/, /^! bad pos\./, /^! angle\(0,0\) is taken as zero\./];

/** Metafont's errors (`! ...`), with the line (`l.N`) that follows, from its transcript or terminal. */
export function parseMetafontLog(log: string): Diagnostic[] {
  const out: Diagnostic[] = [];
  const lines = log.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l.startsWith('! ')) continue;
    let line: number | undefined;
    for (let j = i + 1; j < Math.min(lines.length, i + 12) && !lines[j].startsWith('! '); j++) {
      const m = /^l\.(\d+)\b/.exec(lines[j]);
      if (m) { line = Number(m[1]); break; }
    }
    out.push({ severity: 'error', source: 'metafont', message: l.slice(2).trim(), ...(line ? { line } : {}) });
  }
  return out;
}

/** What a dump needs and gives (dumpMetafontBase). */
export interface MetafontDump { base: Uint8Array | null; exitCode: number; log: string; transcript: string; ms: number; error?: string }

/**
 * Dump mf.base in a fresh mf.wasm instance: MF_BASE_ARGS on the kit's mf.ini, plain.mf and
 * modes.mf, written into the working directory, with cp227.tcx where WEB2C points (MF_TCX_DIR)
 * if the kit has it. The kit is what the host found; a translation file it did not find is an
 * error here, where Metafont would only warn and dump a base without the table. `setup` installs
 * the host's texmf tree (texmf.cnf), as for every other run. metafont() dumps through this on
 * first use, scripts/make-mf-base.mjs for the prebuilt base.
 */
export async function dumpMetafontBase(factory: TexFactory, kit: Record<string, Uint8Array | null | undefined>,
  o: { setup?: (M: TexModule) => void; date?: 'fixed' | 'now' | number; onLine?: (l: string) => void } = {}): Promise<MetafontDump> {
  const t0 = now();
  const missing = MF_BASE_SOURCES.filter((n) => !kit[n]);
  if (missing.length) return { base: null, exitCode: -1, log: '', transcript: '', ms: now() - t0, error: `the Metafont kit has no ${missing.join(', ')}, so mf.base cannot be dumped` };
  let base: Uint8Array | null = null, transcript = '';
  const r = await runTex(factory, {
    program: '/bin/mf',
    args: MF_BASE_ARGS,
    date: o.date,
    noStdin: true,
    env: { ...mfEnv(), MFINPUTS: '.' },
    setup: (M) => {
      o.setup?.(M);
      mkdirp(M.FS, '/work');
      mkdirp(M.FS, MF_TCX_DIR);
      for (const n of MF_BASE_SOURCES) M.FS.writeFile(`/work/${n}`, kit[n]!);
      if (kit[MF_TCX]) M.FS.writeFile(`${MF_TCX_DIR}/${MF_TCX}`, kit[MF_TCX]!);
      M.FS.chdir('/work');
    },
    collect: (M) => {
      try { base = M.FS.readFile(`/work/${MF_BASE}`, { encoding: 'binary' }) as Uint8Array; } catch { base = null; }
      try { transcript = new TextDecoder().decode(M.FS.readFile('/work/mf.log', { encoding: 'binary' }) as Uint8Array); } catch { /* none */ }
    },
    onLine: o.onLine,
  });
  const ms = now() - t0;
  if (/Could not open char translation file/.test(r.log)) {
    return { base: null, exitCode: r.exitCode, log: r.log, transcript, ms, error: `${MF_TCX} was not found, and mf.base would be dumped without its character translation (TeX Live dumps it with -translate-file=${MF_TCX})` };
  }
  if (r.exitCode !== 0 || !base) {
    const said = (transcript || r.log).split('\n').filter((l) => l.startsWith('! ')).slice(0, 3).join(' ');
    return { base: null, exitCode: r.exitCode, log: r.log, transcript, ms, error: `the dump of mf.base failed (exit ${r.exitCode})${said ? `: ${said}` : ''}` };
  }
  return { base, exitCode: r.exitCode, log: r.log, transcript, ms };
}

function now(): number { return typeof performance !== 'undefined' ? performance.now() : Date.now(); }
