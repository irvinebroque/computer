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

interface DirectEntry {
  parentInode: number;
  parentPath: string;
  node: { inode: number; type: NodeType } | undefined;
}

// For rm and rename, keep the parent as we walk down rather than
// resolving it again and then walking back up to reconstruct its name.
// A link at the leaf names the link itself. For links higher up or
// mounts, leave resolution and error reporting to the full resolver.
// The result belongs to this operation only, before any dirent changes.
export function directEntry(
  db: Database,
  path: CanonicalPath,
  sibling?: DirectEntry,
): DirectEntry | undefined {
  const { parts, name, parentPath } = path;
  // SQLite can replace a lone surrogate in a bound name. In that case
  // read back the stored parent for mount checks and cache invalidation.
  if (parentPath === undefined || !parentPath.isWellFormed() || hasPassthroughMounts(db)) {
    return undefined;
  }
  let parentInode = ROOT_INODE;
  if (sibling?.parentPath === parentPath) {
    parentInode = sibling.parentInode;
  } else {
    for (let i = 0; i < parts.length - 1; i++) {
      const child = lookupChild(db, parentInode, parts[i]);
      if (child?.type !== "dir") return undefined;
      parentInode = child.inode;
    }
  }
  const child = lookupChild(db, parentInode, name);
  if (child?.type === null) return undefined;
  return {
    parentInode,
    parentPath,
    node: child === undefined ? undefined : { inode: child.inode, type: child.type },
  };
}

export function mutationNode(db: Database, path: CanonicalPath, direct: DirectEntry | undefined) {
  return direct === undefined
    ? resolveInode(db, path.path, { followSymlinks: false })
    : (direct.node ?? null);
}

// A hardlinked file can have several paths. Reconstruct the real name
// from its parent, never from the child inode.
export function mutationParent(db: Database, path: CanonicalPath, direct: DirectEntry | undefined) {
  if (direct !== undefined) return { inode: direct.parentInode, realPath: path.path };
  if (path.parentPath === undefined) return undefined;
  const parent = resolveInode(db, path.parentPath);
  if (parent?.type !== "dir") return undefined;
  const real = pathOf(db, parent.inode);
  if (real === null) return undefined;
  return { inode: parent.inode, realPath: real === "/" ? `/${path.name}` : `${real}/${path.name}` };
}
