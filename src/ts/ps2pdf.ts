/**
 * ps2pdf.ts — Ghostscript's command line for PostScript to PDF, as ps2pdf writes it, plus what
 * makes the PDF the same bytes every time and embeds every font. Used by core.ts (ps2pdf(), on
 * a Ghostscript module with pdfwrite) and by scripts/golden-dvips.mjs (on the native library
 * and on TeX Live's side), so every side runs the same arguments, with the same argv[0] ('gs':
 * pdfwrite writes its command line into the PDF, as a %%Invocation comment).
 *
 * ps2pdf (Ghostscript 10.08.0's lib/ps2pdf -> ps2pdf14 -> ps2pdfwr) runs
 *   gs -P- -dSAFER <opts> -q -P- -dNOPAUSE -dBATCH -sDEVICE=pdfwrite -sstdout=%stderr
 *      -sOutputFile=OUT -P- -dSAFER <opts> IN
 * with <opts> = -dCompatibilityLevel=1.4 -dWriteXRefStm=false -dWriteObjStms=false.
 *
 * Unless `plain`, <opts> also has -dOmitInfoDate -dOmitID -dOmitXMP (ps2pdf passes -d options
 * through; Ghostscript's own advice for PDFs that must not change), and the document is
 * preceded by `-c "<< /NeverEmbed [ ] >> setdistillerparams" -f`:
 * - Ghostscript 10.08's pdfwrite ignores SOURCE_DATE_EPOCH. /CreationDate, /ModDate and the XMP
 *   dates are the clock's, the XMP packet carries a time-based UUID, and /ID is an MD5 of the
 *   clock and the output file's name (devices/vector/gdevpdf.c, pdf_compute_fileID). The three
 *   options leave them out: the Info dictionary has no dates, the trailer no /ID, the catalog
 *   no XMP metadata. (Title, Author and the rest, from hyperref's DOCINFO, stay.)
 * - ps2pdf's /default settings never embed the 14 standard fonts (NeverEmbed .standardfonts),
 *   so an EPS that says /Helvetica findfont got Helvetica unembedded. NeverEmbed [] (as ps2pdf's
 *   own /printer and /prepress settings have it) is set alone, with setdistillerparams.
 */

export const PS2PDF14 = ['-dCompatibilityLevel=1.4', '-dWriteXRefStm=false', '-dWriteObjStms=false'];
/** What the reproducible mode adds to ps2pdf's options. */
export const REPRODUCIBLE = ['-dOmitInfoDate=true', '-dOmitID=true', '-dOmitXMP=true'];
/** PostScript run ahead of the document in the reproducible mode: embed every font. */
export const EMBED_ALL = '<< /NeverEmbed [ ] >> setdistillerparams';

export interface Ps2pdfArgOptions {
  /** ps2pdf's arguments and nothing else: dates, /ID and XMP as Ghostscript writes them (the
   *  clock's), and the 14 standard fonts not embedded. */
  plain?: boolean;
}

/** Ghostscript's arguments, without argv[0] (which is 'gs' on every side), to turn the PostScript file `input` into the PDF `output`. */
export function ps2pdfArgs(input: string, output: string, o: Ps2pdfArgOptions = {}): string[] {
  const opts = o.plain ? PS2PDF14 : [...PS2PDF14, ...REPRODUCIBLE];
  return ['-P-', '-dSAFER', ...opts, '-q', '-P-', '-dNOPAUSE', '-dBATCH', '-sDEVICE=pdfwrite', '-sstdout=%stderr',
    `-sOutputFile=${output}`, '-P-', '-dSAFER', ...opts, ...(o.plain ? [] : ['-c', EMBED_ALL, '-f']), input];
}
