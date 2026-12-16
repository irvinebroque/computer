import { createWorkspaceError } from "../errors";
import { canonicalizePath } from "../path";
import type { Database } from "../storage";
import { currentRev } from "../sync/watermarks";
import { type WalkEntry, iterateFoundEntries } from "./find";
import { hasPassthroughMounts } from "./passthrough-registry";
import { findPendingWriteBuffer } from "./pendingWriteBuffer";
import { readFile } from "./readFile";
import { resolveInode } from "./resolve";
import { getWriteBuffer } from "./writeBuffer";

export interface WorkspaceGrepContextLine {
  line: number;
  text: string;
  isMatch: boolean;
}

export interface WorkspaceGrepMatch {
  path: string;
  line: number;
  text: string;
  context?: WorkspaceGrepContextLine[];
}

export interface GrepOptions {
  /** Ignore letter case. Defaults to false. */
  ignoreCase?: boolean;
  /** Interpret the pattern as a regular expression. Defaults to false. */
  regex?: boolean;
  /** Lines of context to include before and after each match. */
  context?: number;
  /** Maximum matches to return. */
  limit?: number;
  /** Matching lines to skip before collecting results. */
  offset?: number;
  /** Glob relative to a searched directory that limits files. */
  include?: string;
  /**
   * Glob patterns whose matches are not searched. Matched against the
   * same directory-relative path as the inclusion glob and applied
   * first, so an exclusion always wins. An excluded directory is
   * pruned: neither it nor anything below it is read.
   */
  exclude?: string[];
}

type OpenFile = (path: string) => Promise<ReadableStream<Uint8Array>>;

interface ScanState {
  seen: number;
  accepted: number;
}

interface NumberedLine {
  line: number;
  text: string;
}

interface PendingMatch {
  match: WorkspaceGrepMatch;
  remaining: number;
}

export async function grep(
  db: Database,
  pattern: string,
  path: string,
  options: GrepOptions = {},
): Promise<WorkspaceGrepMatch[]> {
  const { path: canonical } = canonicalizePath(path);
  const node = resolveInode(db, canonical);
  if (node === null) {
    throw createWorkspaceError("ENOENT", `no such path: ${canonical}`, canonical);
  }

  // Grepping a single file has no traversal to prune, so `exclude` does not
  // apply to it: the caller named the file explicitly.
  const open = (filePath: string) => readFile(db, filePath);
  if (node.type === "file") return grepFiles(pattern, [canonical], options, open);
  const files = filesUnder(db, canonical, options.include, options.exclude);
  return grepFiles(pattern, files, options, open, db);
}

// Search the files named, in order, opening each with `open`. The
// file list is consumed lazily, so a limit reached early leaves the
// rest of a walk unread.
export async function grepFiles(
  pattern: string,
  files: Iterable<string | WalkEntry> | AsyncIterable<string>,
  options: GrepOptions,
  open: OpenFile,
  db?: Database,
): Promise<WorkspaceGrepMatch[]> {
  const settings = normalizeOptions(options);
  if (settings.limit === 0) return [];
  const matcher = compileMatcher(pattern, {
    regex: settings.regex,
    ignoreCase: settings.ignoreCase,
  });
  const probe = db === undefined ? undefined : literalProbe(db, pattern, settings);
  const matches: WorkspaceGrepMatch[] = [];
  const state: ScanState = { seen: 0, accepted: 0 };
  for await (const file of files) {
    const filePath = typeof file === "string" ? file : file.path;
    const bytes = typeof file === "string" ? undefined : probe?.(file);
    if (bytes === null) continue;
    const complete = await scanFile(
      bytes ?? open,
      filePath,
      matcher,
      settings.context,
      settings.offset,
      settings.limit,
      state,
      matches,
    );
    if (complete) break;
  }
  return matches;
}

// A match in decoded text requires these exact bytes, except when the
// decoder can insert a replacement character or the pattern can match
// half a surrogate pair. Bound the parameter copied into each query.
function literalProbe(
  db: Database,
  pattern: string,
  options: { regex: boolean; ignoreCase: boolean },
) {
  // SQLite compares at every occurrence of the first byte. Long needles
  // and repeated prefixes in padding can cost more than streaming.
  const maxBytes = 64;
  if (
    db.inTransaction ||
    options.regex ||
    options.ignoreCase ||
    pattern.length === 0 ||
    pattern.length > maxBytes ||
    /^(.{1,4})\1{3}/u.test(pattern) ||
    /[\uFFFD\uD800-\uDFFF]/u.test(pattern)
  ) {
    return undefined;
  }
  const needle = new TextEncoder().encode(pattern);
  if (needle.byteLength > maxBytes) return undefined;
  // instr tries the full needle wherever its first byte occurs. When a
  // sample suggests that byte is common, check a suffix first. Prefer a
  // byte outside the opening four to avoid short runs of repeated text.
  // A missing suffix proves a miss, regardless of the sample.
  const first = needle.slice(0, 1);
  const prefix = needle.subarray(0, 4);
  let different = needle.findIndex((byte) => !prefix.includes(byte));
  if (different < 0) different = needle.findIndex((byte) => byte !== needle[0]);
  const suffix = different < 0 ? null : needle.slice(different);
  const rev = currentRev(db);
  let stale = false;

  // null rules out a match. undefined leaves the read to readFile, including
  // its errors for missing chunks or blobs. Never probe a second chunk.
  return (node: WalkEntry): Uint8Array | null | undefined => {
    if (
      stale ||
      node.inode === undefined ||
      node.size === undefined ||
      node.size === 0 ||
      node.size > 128 * 1024 ||
      hasPassthroughMounts(db) ||
      getWriteBuffer(db, node.inode) !== undefined ||
      findPendingWriteBuffer(db, node.path) !== undefined
    ) {
      return undefined;
    }
    // A directory page can outlive a rename or overwrite. Only trust its
    // inode and size while the filesystem is still at the same revision.
    const row = db.one<{ bytes: Uint8Array | null }>(
      `SELECT CASE WHEN c.size >= 16384 AND instr(substr(b.bytes, c.size / 2, 4), ?)
                        AND instr(b.bytes, ?) = 0 THEN NULL
                   WHEN instr(b.bytes, ?) THEN b.bytes END AS bytes
         FROM vfs_chunks c JOIN vfs_blob_bytes b ON b.hash = c.hash
        WHERE c.inode = ? AND c.idx = 0 AND c.size = ? AND length(b.bytes) = c.size
          AND (SELECT v FROM vfs_meta WHERE k = 'rev') = ?`,
      first,
      suffix,
      needle,
      node.inode,
      node.size,
      rev,
    );
    if (row === undefined) stale = true;
    return row?.bytes;
  };
}

function normalizeOptions(options: GrepOptions): {
  ignoreCase: boolean;
  regex: boolean;
  context: number;
  limit: number;
  offset: number;
} {
  const context = options.context ?? 0;
  if (!Number.isSafeInteger(context) || context < 0) {
    throw new TypeError("grep context must be a non-negative safe integer");
  }
  const limit = options.limit ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new TypeError("grep limit must be a non-negative safe integer");
  }
  const offset = options.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new TypeError("grep offset must be a non-negative safe integer");
  }
  return {
    ignoreCase: options.ignoreCase ?? false,
    regex: options.regex ?? false,
    context,
    limit,
    offset,
  };
}

function* filesUnder(
  db: Database,
  directory: string,
  include: string | undefined,
  exclude: string[] | undefined,
): Iterable<WalkEntry> {
  // The find walker already prunes excluded directories before querying their
  // children, so an excluded subtree costs nothing here rather than being
  // walked and filtered.
  for (const entry of iterateFoundEntries(db, directory, include, exclude, true)) {
    if (entry.type === "file") yield entry;
  }
}

function compileMatcher(pattern: string, options: { regex: boolean; ignoreCase: boolean }): RegExp {
  const source = options.regex ? pattern : pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  try {
    return new RegExp(source, options.ignoreCase ? "i" : "");
  } catch (error) {
    throw new TypeError(
      `Invalid regular expression: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function scanFile(
  source: OpenFile | Uint8Array,
  path: string,
  matcher: RegExp,
  context: number,
  offset: number,
  limit: number,
  state: ScanState,
  out: WorkspaceGrepMatch[],
): Promise<boolean> {
  const before: WorkspaceGrepContextLine[] = [];
  const pending: PendingMatch[] = [];

  function consume(current: NumberedLine): boolean {
    const isMatch = matcher.test(current.text);
    if (!isMatch && context === 0) return false;
    const contextLine = { ...current, isMatch };
    for (const item of pending) {
      item.match.context?.push({ ...contextLine });
      item.remaining -= 1;
    }
    flushReady(pending, out);
    if (state.accepted >= limit && pending.length === 0) return true;

    if (isMatch) {
      const matchIndex = state.seen;
      state.seen += 1;
      if (matchIndex >= offset && state.accepted < limit) {
        const match: WorkspaceGrepMatch = { path, line: current.line, text: current.text };
        if (context > 0) {
          match.context = [...before.map((line) => ({ ...line })), { ...contextLine }];
          pending.push({ match, remaining: context });
        } else {
          out.push(match);
        }
        state.accepted += 1;
      }
    }

    before.push(contextLine);
    if (before.length > context) before.shift();
    return state.accepted >= limit && pending.length === 0;
  }

  if (typeof source === "function") {
    for await (const current of readLines(source, path)) {
      if (consume(current)) return true;
    }
  } else {
    const text = new TextDecoder().decode(source);
    let line = 1;
    for (let start = 0; start < text.length;) {
      const end = text.indexOf("\n", start);
      if (consume({ line, text: text.slice(start, end < 0 ? undefined : end) })) return true;
      if (end < 0) break;
      start = end + 1;
      line += 1;
    }
  }

  for (const item of pending) out.push(item.match);
  return state.accepted >= limit;
}

function flushReady(pending: PendingMatch[], out: WorkspaceGrepMatch[]): void {
  while (pending[0]?.remaining === 0) {
    const item = pending.shift();
    if (item !== undefined) out.push(item.match);
  }
}

async function* readLines(open: OpenFile, path: string): AsyncIterable<NumberedLine> {
  const stream = await open(path);
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let tail = "";
  let line = 1;
  let completed = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      if (value === undefined) continue;
      tail += decoder.decode(value, { stream: true });
      let newline = tail.indexOf("\n");
      while (newline !== -1) {
        yield { line, text: tail.slice(0, newline) };
        line += 1;
        tail = tail.slice(newline + 1);
        newline = tail.indexOf("\n");
      }
    }
    tail += decoder.decode();
    if (tail.length > 0) yield { line, text: tail };
  } finally {
    if (!completed) await reader.cancel();
    reader.releaseLock();
  }
}
