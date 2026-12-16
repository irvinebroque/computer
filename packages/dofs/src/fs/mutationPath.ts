import type { CanonicalPath } from "../path";
import { ROOT_INODE } from "../schema/index";
import type { Database } from "../storage";
import { pathOf } from "../sync/paths";
import { hasPassthroughMounts } from "./passthrough-registry";
import { resolveInode } from "./resolve";

type NodeType = "file" | "dir" | "symlink";

// The scalar lookup keeps a dangling dirent distinct from a missing
// one and preserves the write resolver's error messages. A join here
// costs more than two separate lookups with Node SQLite.
export function lookupChild(db: Database, parent: number, name: string) {
  return db.one<{ inode: number; type: NodeType | null }>(
    `SELECT d.child_inode AS inode,
            (SELECT n.type FROM vfs_nodes n WHERE n.inode = d.child_inode) AS type
       FROM vfs_dirents d
      WHERE d.parent_inode = ? AND d.name = ?`,
    parent,
    name,
  );
}

interface Parent {
  inode: number;
  real: string;
}

interface DirectEntry {
  parent: Parent;
  parentPath: string;
  node: { inode: number; type: NodeType } | undefined;
}

// null means the parent does not exist or is not a directory. Only
// undefined asks the caller to retry with the full resolver.
type DirectLookup = DirectEntry | null | undefined;

// Resolve a linked parent rather than the leaf: rm and rename act on
// the leaf itself. A directory, unlike a file, has only one real name.
function realParent(db: Database, path: string): Parent | undefined {
  const parent = resolveInode(db, path);
  if (parent?.type !== "dir") return undefined;
  const real = pathOf(db, parent.inode);
  return real === null ? undefined : { inode: parent.inode, real };
}

function walkParent(db: Database, parts: string[], parentPath: string): Parent | undefined {
  let inode = ROOT_INODE;
  for (let i = 0; i < parts.length - 1; i++) {
    const child = lookupChild(db, inode, parts[i]);
    if (child?.type === "symlink") return realParent(db, parentPath);
    if (child?.type !== "dir") return undefined;
    inode = child.inode;
  }
  return { inode, real: parentPath };
}

// For rm and rename, keep the parent as we walk down rather than
// resolving it again and then walking back up to reconstruct its name.
// A link at the leaf names the link itself. For links higher up or
// mounts, leave resolution and error reporting to the full resolver.
// The result belongs to this operation only, before any dirent changes.
export function directEntry(
  db: Database,
  path: CanonicalPath,
  sibling?: DirectLookup,
): DirectLookup {
  const { parts, name, parentPath } = path;
  // SQLite can replace a lone surrogate in a bound name. In that case
  // read back the stored parent for mount checks and cache invalidation.
  if (parentPath === undefined || !parentPath.isWellFormed() || hasPassthroughMounts(db)) {
    return undefined;
  }
  const parent =
    sibling?.parentPath === parentPath ? sibling.parent : walkParent(db, parts, parentPath);
  if (parent === undefined) return null;
  const child = lookupChild(db, parent.inode, name);
  if (child?.type === null) return undefined;
  return {
    parent,
    parentPath,
    node: child === undefined ? undefined : { inode: child.inode, type: child.type },
  };
}

export function mutationNode(db: Database, path: CanonicalPath, direct: DirectLookup) {
  return direct === undefined
    ? resolveInode(db, path.path, { followSymlinks: false })
    : (direct?.node ?? null);
}

// A hardlinked file can have several paths. Reconstruct the real name
// from its parent, never from the child inode.
export function mutationParent(db: Database, path: CanonicalPath, direct: DirectLookup) {
  if (direct === null || path.parentPath === undefined) return undefined;
  const parent = direct?.parent ?? realParent(db, path.parentPath);
  if (parent === undefined) return undefined;
  const { inode, real } = parent;
  if (real === path.parentPath) return { inode, realPath: path.path };
  return { inode, realPath: real === "/" ? `/${path.name}` : `${real}/${path.name}` };
}
