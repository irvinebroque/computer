// Unified-diff between a git ref (default HEAD) and the working
// tree, the way `git diff HEAD` would, but in pure JS via
// isomorphic-git + the `diff` package.
//
// `diffWith` is the testable core: takes a pre-built
// IsomorphicGitDiffClient, an FsClient, a `createPatch` function,
// and a `readFile` function. The public `diff()` in ./index.ts
// resolves those from dynamic imports of `isomorphic-git` and
// `diff` so both stay optional peer deps.

import type { IsomorphicGitFSClient } from "./adapter";
import type { IsomorphicGitReadsClient } from "./reads";
import type { StatusMatrixRow } from "./status";

/**
 * Status-matrix row as emitted by isomorphic-git's `statusMatrix`:
 * `[filepath, headStatus, workdirStatus, stageStatus]`.
 *   - 0 = absent
 *   - 1 = same as HEAD
 *   - 2 = differs from HEAD
 *   - 3 = differs from HEAD and stage (rarely meaningful here)
 */
export type StatusRow = StatusMatrixRow;

/** Subset of isomorphic-git's API used to compute a diff. */
export interface IsomorphicGitDiffClient {
  resolveRef(args: { fs: object; dir: string; ref: string }): Promise<string>;
  statusMatrix(args: {
    fs: object;
    dir: string;
    ref?: string;
    cache?: object;
    /** Prunes the worktree walk to these paths. Omit to walk it all. */
    filepaths?: string[];
  }): Promise<StatusMatrixRow[]>;
  readTree?: IsomorphicGitReadsClient["readTree"];
  readBlob(args: {
    fs: object;
    dir: string;
    oid: string;
    filepath?: string;
    cache?: object;
  }): Promise<{ blob: Uint8Array; oid: string }>;
  listFiles?(args: { fs: object; dir: string; ref?: string }): Promise<string[]>;
}

/** Signature compatible with the `diff` package's `createPatch`. */
export type CreatePatchFn = (
  fileName: string,
  oldStr: string,
  newStr: string,
  oldHeader?: string,
  newHeader?: string,
) => string;

/** Signature compatible with `fs.promises.readFile` (binary mode). */
export type ReadFileFn = (path: string) => Promise<Uint8Array | string>;

export interface GitDiffOptions {
  /** Working-tree directory inside the VFS. Defaults to `/`. */
  dir?: string;
  /**
   * Ref to diff against. Defaults to `HEAD`. When `to` is also
   * set, this is the "from" side of a ref-to-ref diff.
   */
  ref?: string;
  /**
   * Second ref. When set, diff is `ref` -> `to` (both committed
   * states), not `ref` -> working tree. Useful for `git diff
   * <a>..<b>` semantics without spinning up a working-tree
   * round-trip.
   */
  to?: string;
  /**
   * Restrict the diff to these working-tree paths. When omitted,
   * every path that changed between the two endpoints is
   * included.
   */
  paths?: string[];
}

/**
 * Dependency-injected form. Used directly by tests and by the
 * public `diff()` wrapper.
 */
export interface DiffWithDeps extends GitDiffOptions {
  git: IsomorphicGitDiffClient;
  fs: IsomorphicGitFSClient | object;
  createPatch: CreatePatchFn;
  readFile: ReadFileFn;
  /**
   * isomorphic-git's pack/index cache. Shared with the surrounding
   * GitClient so the packfile is parsed once across clone, diff,
   * and any other isogit call. See clone.ts's CloneWithDeps.cache.
   */
  cache?: object;
}

/**
 * One changed path with both endpoints' text. The shared
 * collector below produces these; `diffWith` renders them into a
 * patch and `diffSummaryWith` counts lines off them, so the two
 * surfaces walk identical change sets.
 */
interface DiffEntry {
  path: string;
  /** Single-char status: 'A' added, 'M' modified, 'D' deleted. */
  status: "A" | "M" | "D";
  /** Text on the "from" side ("" when absent / added). */
  oldText: string;
  /** Text on the "to" side ("" when absent / deleted). */
  newText: string;
}

/** Per-file change summary for `--stat` / `--name-status`. */
export interface DiffSummaryEntry {
  path: string;
  status: "A" | "M" | "D";
  insertions: number;
  deletions: number;
}

export async function diffWith(opts: DiffWithDeps): Promise<string> {
  const entries = await collectDiffEntries(opts);
  const chunks: string[] = [];
  for (const e of entries) {
    const patch = opts.createPatch(e.path, e.oldText, e.newText, "", "");
    if (patch.trim().length > 0) chunks.push(patch);
  }
  return chunks.join("\n");
}

/**
 * Per-file summary of the same change set `diffWith` renders,
 * with insertion / deletion line counts derived from the patch.
 * Backs `git diff --stat` / `--name-only` / `--name-status`.
 */
export async function diffSummaryWith(opts: DiffWithDeps): Promise<DiffSummaryEntry[]> {
  const entries = await collectDiffEntries(opts);
  return entries.map((e) => {
    const { insertions, deletions } = countChanges(
      opts.createPatch(e.path, e.oldText, e.newText, "", ""),
    );
    return { path: e.path, status: e.status, insertions, deletions };
  });
}

// Shared traversal. Working-tree mode walks the status matrix;
// ref-to-ref mode compares committed trees. Both
// yield `DiffEntry`s with each side's text resolved.
async function collectDiffEntries(opts: DiffWithDeps): Promise<DiffEntry[]> {
  const dir = opts.dir ?? "/";
  const ref = opts.ref ?? "HEAD";

  if (opts.to !== undefined) {
    return collectRefToRef(opts, dir, ref, opts.to);
  }

  let head: string;
  try {
    head = await opts.git.resolveRef({ fs: opts.fs, dir, ref });
  } catch {
    // Ref unresolvable (e.g. workspace never cloned). An empty
    // change set is a more useful signal than an exception for
    // the common "diff after maybe-no-op" call site.
    return [];
  }

  // Pass `ref` through so the matrix is computed against the
  // requested commit rather than always HEAD. Without this the
  // `ref` argument would only affect blob reads, leaving the
  // status walk silently skewed.
  // Scope the walk when the caller named paths. isomorphic-git prunes
  // the traversal to these prefixes instead of visiting the whole
  // worktree and handing every path to `map`, which matters once the
  // tree carries a synced node_modules. `filepaths` uses the same
  // "exact path or directory prefix" rule as makePathFilter below, so
  // the filter stays as the authority on what is emitted and this is
  // purely a traversal hint.
  const scopedPaths = normalizeFilepaths(opts.paths);
  const status = await opts.git.statusMatrix({
    fs: opts.fs,
    dir,
    ref,
    cache: opts.cache,
    ...(scopedPaths === undefined ? {} : { filepaths: scopedPaths }),
  });
  const pathFilter = makePathFilter(opts.paths);
  const entries: DiffEntry[] = [];
  for (const [filepath, headStatus, workdirStatus] of status) {
    // workdirStatus: 0 absent, 1 == HEAD, 2 differs. Skip
    // unchanged rows up front to avoid the blob/file reads.
    if (workdirStatus === 1) continue;
    if (!pathFilter(filepath)) continue;

    const oldExists = headStatus === 1;
    const newExists = workdirStatus > 0;
    const oldText = oldExists
      ? await readBlobAsText(opts.git, opts.fs, dir, head, filepath, opts.cache)
      : "";
    const newText = newExists ? await readWorkdirAsText(opts.readFile, dir, filepath) : "";
    if (oldExists === newExists && oldText === newText) continue;
    // headStatus 0 -> not in the base -> added. workdirStatus 0
    // -> gone from the working tree -> deleted. Otherwise it's a
    // content change.
    const status: DiffEntry["status"] = headStatus === 0 ? "A" : workdirStatus === 0 ? "D" : "M";
    entries.push({ path: filepath, status, oldText, newText });
  }
  return entries;
}

async function collectRefToRef(
  opts: DiffWithDeps,
  dir: string,
  from: string,
  to: string,
): Promise<DiffEntry[]> {
  let fromOid: string;
  let toOid: string;
  try {
    fromOid = await opts.git.resolveRef({ fs: opts.fs, dir, ref: from });
    toOid = await opts.git.resolveRef({ fs: opts.fs, dir, ref: to });
  } catch {
    return [];
  }
  const pathFilter = makePathFilter(opts.paths);
  const readTree = opts.git.readTree?.bind(opts.git);
  const byId =
    readTree &&
    (await changedFiles(
      fromOid,
      toOid,
      (path) => pathFilter(path, true),
      (oid) => readTree({ fs: opts.fs, dir, oid, cache: opts.cache }),
    ));
  const files = byId ?? new Map<string, FilePair>();
  if (!byId) {
    // Use path lookups for ambiguous names and clients without readTree.
    if (!opts.git.listFiles) return [];
    for (const path of await opts.git.listFiles({
      fs: opts.fs,
      dir,
      ref: readTree ? fromOid : from,
    })) {
      files.set(path, { before: fromOid });
    }
    for (const path of await opts.git.listFiles({ fs: opts.fs, dir, ref: readTree ? toOid : to })) {
      files.set(path, { ...files.get(path), after: toOid });
    }
  }

  const entries: DiffEntry[] = [];
  for (const path of [...files.keys()].sort()) {
    const file = files.get(path);
    if (!file || !pathFilter(path)) continue;
    const { before, after } = file;
    const filepath = byId ? undefined : path;
    const oldText = before
      ? await readBlobAsText(opts.git, opts.fs, dir, before, filepath, opts.cache)
      : "";
    const newText = after
      ? await readBlobAsText(opts.git, opts.fs, dir, after, filepath, opts.cache)
      : "";
    if (before && after && oldText === newText) continue;
    const status = !before ? "A" : !after ? "D" : "M";
    entries.push({ path, status, oldText, newText });
  }
  return entries;
}

interface FilePair {
  before?: string;
  after?: string;
}

// readTree peels commits and annotated tags. Each tree entry already
// names the object to read, so no path lookup is needed.
async function changedFiles(
  fromOid: string,
  toOid: string,
  visitTree: (path: string) => boolean,
  readTree: (oid: string) => ReturnType<IsomorphicGitReadsClient["readTree"]>,
): Promise<Map<string, FilePair> | undefined> {
  let ambiguous = false;
  const files = new Map<string, FilePair>();
  async function load(oid: string | undefined) {
    const tree = oid ? (await readTree(oid)).tree : [];
    const entries = new Map(tree.map((entry) => [entry.path, entry]));
    // Distinct byte names can decode to the same string. A map keeps
    // the last entry, but isomorphic-git resolves paths to the first.
    if (entries.size !== tree.length) ambiguous = true;
    return entries;
  }

  async function walk(
    prefix: string,
    from: string | undefined,
    to: string | undefined,
  ): Promise<void> {
    const left = await load(from);
    // resolveRef accepts a full ID without checking that it exists.
    if (from === to || ambiguous) return;
    const right = await load(to);
    for (const name of new Set([...left.keys(), ...right.keys()])) {
      if (ambiguous) return;
      const a = left.get(name);
      const b = right.get(name);
      if (a?.oid === b?.oid) continue;
      const path = prefix + name;
      if ((a?.type === "tree" || b?.type === "tree") && visitTree(path)) {
        await walk(
          `${path}/`,
          a?.type === "tree" ? a.oid : undefined,
          b?.type === "tree" ? b.oid : undefined,
        );
      }
      // A directory can replace a file or vice versa. Keep the file
      // as well as its counterpart's children.
      const before = a?.type === "tree" ? undefined : a?.oid;
      const after = b?.type === "tree" ? undefined : b?.oid;
      if (before || after) files.set(path, { before, after });
    }
  }
  await walk("", fromOid, toOid);
  return ambiguous ? undefined : files;
}

/**
 * Count added / removed content lines in a unified patch. Only
 * count lines inside hunks (after an `@@` header) so file headers
 * are ignored while real content that begins with `+++` / `---`
 * is still counted. Good enough for `--stat`'s numeric column,
 * which is all the CLI needs.
 */
function countChanges(patch: string): { insertions: number; deletions: number } {
  let insertions = 0;
  let deletions = 0;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) insertions++;
    else if (line.startsWith("-")) deletions++;
  }
  return { insertions, deletions };
}

// The `filepaths` form isomorphic-git wants: normalized, deduplicated,
// and undefined when the caller asked for no scoping (so the library's
// own default of ['.'] stands). An empty string normalizes to the repo
// root, which would scope to everything — treat it as no scope.
function normalizeFilepaths(paths: string[] | undefined): string[] | undefined {
  if (paths === undefined || paths.length === 0) return undefined;
  const out = [...new Set(paths.map((p) => normalizePath(p)))];
  if (out.some((p) => p === "" || p === ".")) return undefined;
  return out;
}

function makePathFilter(paths: string[] | undefined): (p: string, tree?: boolean) => boolean {
  if (paths === undefined || paths.length === 0) return () => true;
  // Match either an exact path or a directory prefix. Globs are
  // not supported on this surface; the docs call this out
  // explicitly under the `diff` command reference.
  const exact = new Set(paths.map((p) => normalizePath(p)));
  const prefixes = [...exact].map((p) => `${p}/`);
  return (candidate, tree = false) => {
    const c = normalizePath(candidate);
    if (exact.has(c)) return true;
    // Visit a directory if it contains a requested path, too.
    const directory = tree ? `${c}/` : undefined;
    for (const prefix of prefixes) {
      if (c.startsWith(prefix) || (directory && prefix.startsWith(directory))) return true;
    }
    return false;
  };
}

function normalizePath(p: string): string {
  // Drop leading './' and trailing '/'.
  let out = p;
  if (out.startsWith("./")) out = out.slice(2);
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

async function readBlobAsText(
  git: IsomorphicGitDiffClient,
  fs: object,
  dir: string,
  oid: string,
  filepath: string | undefined,
  cache: object | undefined,
): Promise<string> {
  try {
    const { blob } = await git.readBlob({ fs, dir, oid, filepath, cache });
    // Best-effort UTF-8 decode. A real diff tool would skip
    // binaries entirely; for the general case here a noisy diff
    // beats a thrown error.
    return new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(blob);
  } catch {
    return "";
  }
}

async function readWorkdirAsText(
  readFile: ReadFileFn,
  dir: string,
  filepath: string,
): Promise<string> {
  try {
    const data = await readFile(`${dir}/${filepath}`);
    if (typeof data === "string") return data;
    return new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(data);
  } catch {
    return "";
  }
}
