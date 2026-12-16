// Behavioural tests for `diffWith` against real isomorphic-git +
// the real `diff` package, backed by an in-memory `memfs` volume.
//
// The mocked seam here is the filesystem — `memfs` is functionally
// node:fs and is the same kind of substitute isomorphic-git's own
// test suite uses. Everything else (status-matrix walk, blob
// reading, patch generation, ref resolution) is real code, so the
// assertions are on observable diff output rather than on which
// arguments the wrapper passed to an injected fake.
//
// Each test builds a tiny repo from scratch in `memfs`, runs
// `diffWith` against it, and checks the unified-diff output.

import { Buffer } from "node:buffer";

import { createPatch } from "diff";
import git from "isomorphic-git";
import { fs as memfs, vol } from "memfs";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { diffSummaryWith, diffWith, type IsomorphicGitDiffClient } from "./diff";

const DIR = "/repo";
const AUTHOR = { name: "test", email: "test@example.test" };

// isomorphic-git's typings are wider than `IsomorphicGitDiffClient`;
// the cast happens once here so individual tests stay clean.
const isomorphicGit = git as unknown as IsomorphicGitDiffClient;

async function init(): Promise<void> {
  await memfs.promises.mkdir(DIR, { recursive: true });
  await git.init({ fs: memfs, dir: DIR, defaultBranch: "main" });
}

async function commitFile(path: string, content: string, message: string): Promise<string> {
  const slash = path.lastIndexOf("/");
  if (slash > 0) {
    await memfs.promises.mkdir(`${DIR}/${path.slice(0, slash)}`, { recursive: true });
  }
  await memfs.promises.writeFile(`${DIR}/${path}`, content);
  await git.add({ fs: memfs, dir: DIR, filepath: path });
  return git.commit({ fs: memfs, dir: DIR, message, author: AUTHOR });
}

async function stageThenRemove(path: string): Promise<void> {
  await memfs.promises.writeFile(`${DIR}/${path}`, "hello\n");
  await git.add({ fs: memfs, dir: DIR, filepath: path });
  await memfs.promises.unlink(`${DIR}/${path}`);
}

async function runDiff(opts: { ref?: string; paths?: string[] } = {}): Promise<string> {
  return diffWith({
    git: isomorphicGit,
    fs: memfs,
    createPatch,
    readFile: (path) => memfs.promises.readFile(path) as Promise<Uint8Array | string>,
    dir: DIR,
    ref: opts.ref,
    paths: opts.paths,
  });
}

describe("diffWith (real isomorphic-git + memfs)", () => {
  beforeEach(() => {
    vol.reset();
  });

  it("returns '' when HEAD cannot be resolved (no commits yet)", async () => {
    await init();
    expect(await runDiff()).toBe("");
  });

  it("returns '' for a staged addition removed from the working tree", async () => {
    await init();
    await commitFile("base.txt", "base\n", "init");
    await stageThenRemove("added.txt");

    expect(await runDiff()).toBe("");
  });

  it("returns '' when the working tree matches HEAD", async () => {
    await init();
    await commitFile("a.txt", "hello\n", "init");
    expect(await runDiff()).toBe("");
  });

  it("emits a unified diff for a modified file", async () => {
    await init();
    await commitFile("a.txt", "hello\n", "init");
    await memfs.promises.writeFile(`${DIR}/a.txt`, "hello world\n");

    const out = await runDiff();
    // Real createPatch output: file header + a hunk with the old
    // line removed and the new line added.
    expect(out).toContain("--- a.txt");
    expect(out).toContain("+++ a.txt");
    expect(out).toContain("-hello");
    expect(out).toContain("+hello world");
  });

  it("emits a diff for an added (untracked) file", async () => {
    await init();
    await commitFile("a.txt", "kept\n", "init");
    await memfs.promises.writeFile(`${DIR}/b.txt`, "new\n");

    const out = await runDiff();
    expect(out).toContain("--- b.txt");
    expect(out).toContain("+new");
    // The untouched file must not appear in the diff.
    expect(out).not.toContain("--- a.txt");
  });

  it("emits a diff for a deleted file", async () => {
    await init();
    await commitFile("gone.txt", "bye\n", "init");
    await memfs.promises.unlink(`${DIR}/gone.txt`);

    const out = await runDiff();
    expect(out).toContain("--- gone.txt");
    expect(out).toContain("-bye");
    expect(out).not.toMatch(/^\+bye/m);
  });

  it("joins diffs for multiple changed files", async () => {
    await init();
    await commitFile("a.txt", "alpha\n", "init a");
    await commitFile("b.txt", "beta\n", "init b");

    await memfs.promises.writeFile(`${DIR}/a.txt`, "alpha v2\n");
    await memfs.promises.writeFile(`${DIR}/b.txt`, "beta v2\n");

    const out = await runDiff();
    expect(out).toContain("--- a.txt");
    expect(out).toContain("--- b.txt");
    expect(out).toContain("+alpha v2");
    expect(out).toContain("+beta v2");
  });

  it("forwards the cache to statusMatrix and readBlob", async () => {
    await init();
    await commitFile("a.txt", "hello\n", "init");
    await memfs.promises.writeFile(`${DIR}/a.txt`, "hello world\n");

    const cache = {};
    const statusSpy = vi.spyOn(git, "statusMatrix");
    const blobSpy = vi.spyOn(git, "readBlob");
    try {
      await diffWith({
        git: isomorphicGit,
        fs: memfs,
        createPatch,
        readFile: (path) => memfs.promises.readFile(path) as Promise<Uint8Array | string>,
        dir: DIR,
        cache,
      });
      // Both passes the *same* cache reference; isomorphic-git
      // mutates it in place, so identity matters more than shape.
      expect(statusSpy.mock.calls[0][0]).toMatchObject({ cache });
      expect(blobSpy.mock.calls[0][0]).toMatchObject({ cache });
    } finally {
      statusSpy.mockRestore();
      blobSpy.mockRestore();
    }
  });

  it("scopes the status walk to the requested paths", async () => {
    await init();
    await commitFile("src/a.txt", "one\n", "init a");
    await commitFile("vendor/b.txt", "two\n", "init b");
    await memfs.promises.writeFile(`${DIR}/src/a.txt`, "one changed\n");
    await memfs.promises.writeFile(`${DIR}/vendor/b.txt`, "two changed\n");

    const statusSpy = vi.spyOn(git, "statusMatrix");
    try {
      const out = await runDiff({ paths: ["src"] });
      // The walk must be told to stay inside `src` rather than
      // scanning the whole tree and filtering afterwards.
      expect(statusSpy.mock.calls[0][0]).toMatchObject({ filepaths: ["src"] });
      // Result is unchanged by the scoping.
      expect(out).toContain("+one changed");
      expect(out).not.toContain("two changed");
    } finally {
      statusSpy.mockRestore();
    }
  });

  it("walks the whole tree when no paths are given", async () => {
    await init();
    await commitFile("a.txt", "one\n", "init");
    await memfs.promises.writeFile(`${DIR}/a.txt`, "one changed\n");

    const statusSpy = vi.spyOn(git, "statusMatrix");
    try {
      await runDiff();
      // No scope requested: isomorphic-git's default ('.') must stand.
      expect(statusSpy.mock.calls[0][0]).not.toHaveProperty("filepaths");
    } finally {
      statusSpy.mockRestore();
    }
  });

  it("produces the same diff scoped and unscoped", async () => {
    await init();
    await commitFile("src/a.txt", "one\n", "init a");
    await commitFile("vendor/b.txt", "two\n", "init b");
    await memfs.promises.writeFile(`${DIR}/src/a.txt`, "one changed\n");
    await memfs.promises.writeFile(`${DIR}/vendor/b.txt`, "two changed\n");

    const scoped = await runDiff({ paths: ["src"] });
    const full = await runDiff();
    // The scoped run must equal the src-only slice of the full run.
    expect(scoped).toContain("+one changed");
    expect(full).toContain("+one changed");
    expect(full).toContain("+two changed");
    expect(scoped).not.toContain("+two changed");
  });

  it("scopes correctly for an exact file path", async () => {
    await init();
    await commitFile("src/a.txt", "one\n", "init a");
    await commitFile("src/b.txt", "two\n", "init b");
    await memfs.promises.writeFile(`${DIR}/src/a.txt`, "one changed\n");
    await memfs.promises.writeFile(`${DIR}/src/b.txt`, "two changed\n");

    const out = await runDiff({ paths: ["src/a.txt"] });
    expect(out).toContain("+one changed");
    expect(out).not.toContain("two changed");
  });

  it("respects the `ref` argument when diffing against an older commit", async () => {
    await init();
    const first = await commitFile("a.txt", "v1\n", "v1");
    await commitFile("a.txt", "v2 longer\n", "v2"); // HEAD is now at v2.

    // Workdir matches HEAD, but differs from `first`. Diffing against
    // HEAD returns "", diffing against `first` returns the v1->v2
    // delta.
    expect(await runDiff()).toBe("");

    const out = await runDiff({ ref: first });
    expect(out).toContain("-v1");
    expect(out).toContain("+v2 longer");
  });
});

describe("diffWith ref-to-ref and path filtering", () => {
  beforeEach(() => vol.reset());

  async function runRefDiff(opts: { ref: string; to: string; paths?: string[] }): Promise<string> {
    return diffWith({
      git: isomorphicGit,
      fs: memfs,
      createPatch,
      readFile: (path) => memfs.promises.readFile(path) as Promise<Uint8Array | string>,
      dir: DIR,
      ref: opts.ref,
      to: opts.to,
      paths: opts.paths,
    });
  }

  it("reads only changed blobs and skips unchanged subtrees", async () => {
    await init();
    await commitFile("vendor/keep.txt", "vendor\n", "vendor");
    await commitFile("keep.txt", "same\n", "keep");
    const ref = await commitFile("edit.txt", "old\n", "before");
    const to = await commitFile("edit.txt", "edited\n", "after");

    const readBlob = vi.spyOn(git, "readBlob");
    const readTree = vi.spyOn(git, "readTree");
    try {
      expect(await runRefDiff({ ref, to })).toContain("+edited");
      expect(readBlob).toHaveBeenCalledTimes(2);
      for (const [args] of readBlob.mock.calls) expect(args.filepath).toBeUndefined();
      expect(readTree).toHaveBeenCalledTimes(2);

      readBlob.mockClear();
      expect(await runRefDiff({ ref: "HEAD", to })).toBe("");
      expect(readBlob).not.toHaveBeenCalled();
    } finally {
      readBlob.mockRestore();
      readTree.mockRestore();
    }
  });

  it("skips changed subtrees outside a requested file's ancestors", async () => {
    await init();
    await commitFile("src/edit", "a\n", "add src");
    const ref = await commitFile("src-extra/deep/file", "b\n", "add sibling");
    await commitFile("src/edit", "first\n", "edit src");
    const to = await commitFile("src-extra/deep/file", "second\n", "edit sibling");

    const readTree = vi.spyOn(git, "readTree");
    try {
      const patch = await runRefDiff({ ref, to, paths: ["./src/edit"] });
      expect(patch).toContain("+first");
      expect(patch).not.toContain("+second");
      // Only the root and src trees from each commit are needed.
      expect(readTree).toHaveBeenCalledTimes(4);
    } finally {
      readTree.mockRestore();
    }
  });

  it("compares the resolved commits even if a branch moves", async () => {
    await init();
    const ref = await commitFile("old.txt", "old\n", "before");
    await commitFile("new.txt", "added\n", "after");
    const resolveRef = git.resolveRef;
    const moving = vi.spyOn(git, "resolveRef").mockImplementation(async (args) => {
      const oid = await resolveRef(args);
      if (args.ref === "main") {
        await git.writeRef({
          fs: memfs,
          dir: DIR,
          ref: "refs/heads/main",
          value: ref,
          force: true,
        });
      }
      return oid;
    });
    try {
      expect(await runRefDiff({ ref, to: "main" })).toContain("+added");
    } finally {
      moving.mockRestore();
    }
  });

  it("distinguishes unknown refs from missing Git objects", async () => {
    await init();
    const ref = await commitFile("a", "text", "before");
    expect(await runRefDiff({ ref, to: "missing" })).toBe("");
    const missing = "1".repeat(40);
    await expect(runRefDiff({ ref: missing, to: missing })).rejects.toMatchObject({
      code: "NotFoundError",
    });
  });

  it("diffs committed -> committed, ignoring the working tree", async () => {
    await init();
    const first = await commitFile("a.txt", "alpha\n", "v1");
    const second = await commitFile("a.txt", "alpha beta gamma\n", "v2");
    // Workdir matches v2; even with a mid-flight write, ref-to-ref
    // must not look at disk.
    await memfs.promises.writeFile(`${DIR}/a.txt`, "dirty\n");

    const out = await runRefDiff({ ref: first, to: second });
    expect(out).toContain("-alpha");
    expect(out).toContain("+alpha beta gamma");
    expect(out).not.toContain("dirty");
  });

  it("emits added / removed files between commits", async () => {
    await init();
    const first = await commitFile("keep.txt", "keep\n", "v1");
    await memfs.promises.writeFile(`${DIR}/new.txt`, "new\n");
    await git.add({ fs: memfs, dir: DIR, filepath: "new.txt" });
    const second = await git.commit({
      fs: memfs,
      dir: DIR,
      message: "add new",
      author: AUTHOR,
    });

    const out = await diffWith({
      git: isomorphicGit,
      fs: memfs,
      createPatch,
      readFile: (path) => memfs.promises.readFile(path) as Promise<Uint8Array | string>,
      dir: DIR,
      ref: first,
      to: second,
    });
    expect(out).toContain("--- new.txt");
    expect(out).toContain("+new");
    // keep.txt is unchanged between the two commits; must not
    // appear in the diff.
    expect(out).not.toContain("--- keep.txt");
  });

  it("paths restricts the diff to the listed entries", async () => {
    await init();
    await commitFile("keep.txt", "k1\n", "v1");
    await commitFile("drop.txt", "d1\n", "v1d");
    await memfs.promises.writeFile(`${DIR}/keep.txt`, "k2 longer\n");
    await memfs.promises.writeFile(`${DIR}/drop.txt`, "d2 longer\n");

    const out = await diffWith({
      git: isomorphicGit,
      fs: memfs,
      createPatch,
      readFile: (path) => memfs.promises.readFile(path) as Promise<Uint8Array | string>,
      dir: DIR,
      paths: ["keep.txt"],
    });
    expect(out).toContain("--- keep.txt");
    expect(out).not.toContain("--- drop.txt");
  });

  it("paths matches a directory prefix", async () => {
    await init();
    await memfs.promises.mkdir(`${DIR}/src`, { recursive: true });
    await memfs.promises.writeFile(`${DIR}/src/a.txt`, "src1\n");
    await memfs.promises.writeFile(`${DIR}/top.txt`, "top1\n");
    await git.add({ fs: memfs, dir: DIR, filepath: "src/a.txt" });
    await git.add({ fs: memfs, dir: DIR, filepath: "top.txt" });
    await git.commit({ fs: memfs, dir: DIR, message: "init", author: AUTHOR });

    await memfs.promises.writeFile(`${DIR}/src/a.txt`, "src2 longer\n");
    await memfs.promises.writeFile(`${DIR}/top.txt`, "top2 longer\n");

    const out = await diffWith({
      git: isomorphicGit,
      fs: memfs,
      createPatch,
      readFile: (path) => memfs.promises.readFile(path) as Promise<Uint8Array | string>,
      dir: DIR,
      paths: ["src"],
    });
    expect(out).toContain("--- src/a.txt");
    expect(out).not.toContain("--- top.txt");
  });
});

describe("diffSummaryWith (real isomorphic-git + memfs)", () => {
  beforeEach(() => vol.reset());

  function summary(opts: { ref?: string; to?: string; paths?: string[] } = {}) {
    return diffSummaryWith({
      git: isomorphicGit,
      fs: memfs,
      createPatch,
      readFile: (path) => memfs.promises.readFile(path) as Promise<Uint8Array | string>,
      dir: DIR,
      ...opts,
    });
  }

  it("returns an empty list for a staged addition removed from the working tree", async () => {
    await init();
    await commitFile("base.txt", "base\n", "init");
    await stageThenRemove("added.txt");

    expect(await summary()).toEqual([]);
  });

  it("returns an empty list for a clean working tree", async () => {
    await init();
    await commitFile("a.txt", "hello\n", "init");
    expect(await summary()).toEqual([]);
  });

  it("reports a modified file with insertion / deletion counts", async () => {
    await init();
    await commitFile("a.txt", "one\ntwo\n", "init");
    await memfs.promises.writeFile(`${DIR}/a.txt`, "one\ntwo\nthree\n");
    const entries = await summary();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ path: "a.txt", status: "M", insertions: 1, deletions: 0 });
  });

  it("reports an added file", async () => {
    await init();
    await commitFile("a.txt", "kept\n", "init");
    await memfs.promises.writeFile(`${DIR}/b.txt`, "new1\nnew2\n");
    const entries = await summary();
    expect(entries).toEqual([{ path: "b.txt", status: "A", insertions: 2, deletions: 0 }]);
  });

  it("reports an added empty file", async () => {
    await init();
    await commitFile("a.txt", "kept\n", "init");
    await memfs.promises.writeFile(`${DIR}/empty.txt`, "");
    const entries = await summary();
    expect(entries).toEqual([{ path: "empty.txt", status: "A", insertions: 0, deletions: 0 }]);
  });

  it("reports a deleted file", async () => {
    await init();
    await commitFile("gone.txt", "a\nb\n", "init");
    await memfs.promises.unlink(`${DIR}/gone.txt`);
    const entries = await summary();
    expect(entries).toEqual([{ path: "gone.txt", status: "D", insertions: 0, deletions: 2 }]);
  });

  it("reports a deleted empty file", async () => {
    await init();
    await commitFile("empty.txt", "", "init");
    await memfs.promises.unlink(`${DIR}/empty.txt`);
    const entries = await summary();
    expect(entries).toEqual([{ path: "empty.txt", status: "D", insertions: 0, deletions: 0 }]);
  });

  it("keeps the first path match when different Git names decode to the same string", async () => {
    await init();
    const repo = { fs: memfs, dir: DIR };
    const old = await git.writeBlob({ ...repo, blob: Buffer.from("old\n") });
    const edit = await git.writeBlob({ ...repo, blob: Buffer.from("edited\n") });
    // Git stores raw bytes. Both the UTF-8 replacement character and
    // a lone 0xff decode to the same name in isomorphic-git.
    const tree = (first: string) =>
      git.writeObject({
        ...repo,
        type: "tree",
        format: "content",
        object: Buffer.concat([
          Buffer.from("100644 \ufffd\0"),
          Buffer.from(first, "hex"),
          Buffer.from("100644 "),
          Buffer.from([0xff, 0]),
          Buffer.from(old, "hex"),
        ]),
      });
    expect(await summary({ ref: await tree(old), to: await tree(edit) })).toEqual([
      { path: "\ufffd", status: "M", insertions: 1, deletions: 1 },
    ]);
  });

  it("keeps both sides of file and directory swaps in path order", async () => {
    await init();
    const repo = { fs: memfs, dir: DIR };
    const oid = await git.writeBlob({ ...repo, blob: new TextEncoder().encode("line\n") });
    const file = { mode: "100644", type: "blob" as const, oid };
    const child = await git.writeTree({ ...repo, tree: [{ ...file, path: "x" }] });
    const folder = { mode: "040000", type: "tree" as const, oid: child };
    const ref = await git.writeTree({
      ...repo,
      tree: [
        { ...file, path: "a" },
        { ...folder, path: "b" },
      ],
    });
    const to = await git.writeTree({
      ...repo,
      tree: [
        { ...folder, path: "a" },
        { ...file, path: "a.txt" },
        { ...file, path: "b" },
      ],
    });
    const opts = { ...repo, ref, to, createPatch, readFile: async () => "" };
    const entries = await diffSummaryWith({ ...opts, git: isomorphicGit });
    expect(entries.map(({ path, status }) => [path, status])).toEqual([
      ["a", "D"],
      ["a.txt", "A"],
      ["a/x", "A"],
      ["b", "A"],
      ["b/x", "D"],
    ]);
    const paths = ["./a/", "b/x"];
    const filtered = await diffSummaryWith({ ...opts, git: isomorphicGit, paths });
    expect(filtered).toEqual([entries[0], entries[2], entries[4]]);
    const legacy = { ...isomorphicGit, readTree: undefined };
    expect(await diffSummaryWith({ ...opts, git: legacy, paths })).toEqual(filtered);
  });

  it("compares decoded link targets and ignores mode-only and equivalent text changes", async () => {
    await init();
    const repo = { fs: memfs, dir: DIR };
    const plain = await git.writeBlob({ ...repo, blob: new TextEncoder().encode("target") });
    const bom = await git.writeBlob({ ...repo, blob: new TextEncoder().encode("\ufefftarget") });
    const other = await git.writeBlob({ ...repo, blob: new TextEncoder().encode("other") });
    const file = { mode: "100644", type: "blob" as const, oid: plain };
    const ref = await git.writeTree({
      ...repo,
      tree: [
        { ...file, path: "link", mode: "120000" },
        { ...file, path: "script" },
        { ...file, path: "text" },
      ],
    });
    const to = await git.writeTree({
      ...repo,
      tree: [
        { ...file, path: "link", mode: "120000", oid: other },
        { ...file, path: "script", mode: "100755" },
        { ...file, path: "text", oid: bom },
        { mode: "160000", type: "commit", path: "submodule", oid: "1".repeat(40) },
      ],
    });
    expect(await summary({ ref, to })).toEqual([
      { path: "link", status: "M", insertions: 1, deletions: 1 },
      { path: "submodule", status: "A", insertions: 0, deletions: 0 },
    ]);
  });

  it("reports added and deleted files between two commits", async () => {
    await init();
    const first = await commitFile("keep.txt", "keep\n", "v1");
    await memfs.promises.writeFile(`${DIR}/new.txt`, "x\n");
    await git.add({ fs: memfs, dir: DIR, filepath: "new.txt" });
    const second = await git.commit({ fs: memfs, dir: DIR, message: "add", author: AUTHOR });
    const entries = await summary({ ref: first, to: second });
    expect(entries).toEqual([{ path: "new.txt", status: "A", insertions: 1, deletions: 0 }]);
  });

  it("reports empty file presence changes between two commits", async () => {
    await init();
    const first = await commitFile("removed.txt", "", "v1");
    await memfs.promises.unlink(`${DIR}/removed.txt`);
    await memfs.promises.writeFile(`${DIR}/added.txt`, "");
    await git.remove({ fs: memfs, dir: DIR, filepath: "removed.txt" });
    await git.add({ fs: memfs, dir: DIR, filepath: "added.txt" });
    const second = await git.commit({
      fs: memfs,
      dir: DIR,
      message: "empty changes",
      author: AUTHOR,
    });
    const entries = await summary({ ref: first, to: second });
    expect(entries).toEqual([
      { path: "added.txt", status: "A", insertions: 0, deletions: 0 },
      { path: "removed.txt", status: "D", insertions: 0, deletions: 0 },
    ]);
  });

  it("counts content lines that begin with diff header prefixes", async () => {
    await init();
    await commitFile("patch.txt", "-- old old\n", "v1");
    await memfs.promises.writeFile(`${DIR}/patch.txt`, "++ new\n");
    const entries = await summary();
    expect(entries).toEqual([{ path: "patch.txt", status: "M", insertions: 1, deletions: 1 }]);
  });
});
