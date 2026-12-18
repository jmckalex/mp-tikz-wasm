/**
 * readonly.ts — Emscripten's NODEFS, read-only: how a texmfDir is mounted at /texmf (docs/06 §6.1).
 *
 * A texmfDir is a directory on the host. Nothing a document does (MetaPost's `write ... to`,
 * TeX's \openout, Lua's io.open) and no name a caller gives should change it, and those have
 * their own checks (openout_any = p; names.ts). This is the layer under all of them: every
 * operation that would create, change or remove a file or directory through the mount fails
 * with EROFS, as on a read-only file system, before Node's fs is asked. Reading, listing and
 * stat() are NODEFS's own.
 *
 * NODEFS gives every node it creates its own shared node_ops and stream_ops, and makes the
 * nodes below a directory in node_ops.lookup; so the mount's root and every node a lookup
 * returns get read-only copies of those tables instead. Built per module (each Emscripten module
 * has its own FS and NODEFS); the same for every module of this package (Emscripten 4).
 */

/** EROFS in Emscripten's (WASI) errno numbering. */
const EROFS = 69;
/** O_WRONLY | O_RDWR | O_TRUNC | O_APPEND: an open that may write. (Creating is mknod's.) */
const OPEN_WRITE = 1 | 2 | 512 | 1024;

export function readOnlyNodeFS(NODEFS: any, FS: any): any {
  const refuse = (): never => { throw new FS.ErrnoError(EROFS); };
  const node_ops = {
    ...NODEFS.node_ops,
    lookup: (parent: unknown, name: string) => readOnly(NODEFS.node_ops.lookup(parent, name)),
    setattr: refuse, mknod: refuse, rename: refuse, unlink: refuse, rmdir: refuse, symlink: refuse,
  };
  const stream_ops = {
    ...NODEFS.stream_ops,
    open: (stream: { flags: number }) => { if (stream.flags & OPEN_WRITE) refuse(); return NODEFS.stream_ops.open(stream); },
    setattr: refuse, write: refuse, msync: refuse,
    ...(NODEFS.stream_ops.allocate ? { allocate: refuse } : {}),
  };
  const readOnly = <T extends { node_ops: unknown; stream_ops: unknown }>(node: T): T => {
    node.node_ops = node_ops;
    node.stream_ops = stream_ops;
    return node;
  };
  return { ...NODEFS, mount: (mount: unknown) => readOnly(NODEFS.mount(mount)) };
}
