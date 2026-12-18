/**
 * names.ts — the one check on every name a caller gives for a file in a job's working directory
 * (docs/08 §2.1): jobName in run(), latex(), bibtex() and dvips(); the keys of `files` in every
 * call and in addFiles(); makeindex()'s input; the CLI's --jobname.
 *
 * Such a name is a place under /work: 'doc' or 'sub/doc'. An absolute name ('/texmf/x') or one
 * with a '..' component ('../x', 'sub/../../texmf/x') would put the file somewhere else: in the
 * engines' TeX tree, which with texmfDir is a directory on the host, or at the root of the
 * in-memory file system. Both are refused, before anything is written or run.
 */

/** Why `name` may not name a file under /work, or null if it may. */
export function nameProblem(name: string): string | null {
  if (name.startsWith('/')) return 'is absolute';
  if (name.split('/').includes('..')) return "has a '..' component";
  return null;
}

/**
 * Throw if `name` may not name a file under /work. `where` is the call and option, as
 * "latex(): jobName" or "addFiles(): files key", for the message.
 */
export function checkName(where: string, name: string): void {
  const problem = nameProblem(String(name));
  if (problem) {
    throw new Error(`mp-tikz-wasm: ${where} ${JSON.stringify(String(name))} ${problem}; it names a file in the job's working directory, relative to it and without '..' (as 'doc' or 'sub/doc')`);
  }
}

/** checkName for every key of `files`, all of them before any is used. */
export function checkFileNames(where: string, files: Record<string, unknown> | undefined): void {
  if (files) for (const name of Object.keys(files)) checkName(`${where} files key`, name);
}
