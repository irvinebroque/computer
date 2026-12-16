import { SQLiteTestStorage } from "@cloudflare/dofs/testing";
import { describe, expect, it, vi } from "vitest";

import { editInStore } from "../../tools/common/fs/edit";
import { WorkspaceFileStore } from "../../tools/common/fs/store";
import { Workspace } from "../../workspace";
import { SharedWorkspace, SharedWorkspaceMount } from "./shared-workspace";

// Reopen the same SQLite store to simulate the owner waking up again.
function owner(storage: SQLiteTestStorage) {
  return new SharedWorkspace({ storage } as unknown as DurableObjectState, {});
}

function session(name: string, mount?: ReturnType<typeof SharedWorkspaceMount>) {
  return new Workspace({
    storage: new SQLiteTestStorage(),
    sessionId: name,
    mounts: mount && { "/shared": mount },
  });
}

describe("SharedWorkspaceMount", () => {
  it("shares just the mounted subtree across sessions, remounts and owner restarts", async () => {
    const storage = new SQLiteTestStorage();
    const shared = owner(storage);
    const a = session(
      "a",
      SharedWorkspaceMount(() => shared),
    );
    const b = session(
      "b",
      SharedWorkspaceMount(() => shared),
    );
    await a.fs.writeFile("/scratch", "only a");
    await a.fs.mkdir("/shared/notes");
    await a.fs.writeFile("/shared/notes/today", "first");
    expect(await b.fs.readFile("/shared/notes/today", "utf8")).toBe("first");
    await expect(b.fs.stat("/scratch")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(session("c").fs.stat("/shared")).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      await editInStore(
        { store: new WorkspaceFileStore(b) },
        { path: "/shared/notes/today", edits: [{ oldText: "first", newText: "second" }] },
      ),
    ).toMatchObject({ editsApplied: 1 });
    await expect(
      a.fs.writeFile("/shared/notes/today", "wrong", { exclusive: true }),
    ).rejects.toMatchObject({ code: "EEXIST" });
    await b.fs.rename("/shared/notes/today", "/shared/notes/latest");
    await b.fs.chmod("/shared/notes/latest", 0o600);
    expect(await a.fs.stat("/shared/notes/latest")).toMatchObject({ mode: 0o600, size: 6 });
    expect(await a.fs.readdir("/shared/notes")).toMatchObject([{ name: "latest" }]);
    const reopened = owner(storage);
    const c = session(
      "c",
      SharedWorkspaceMount(() => reopened),
    );
    expect(await c.fs.readFile("/shared/notes/latest", "utf8")).toBe("second");
    await c.fs.rm("/shared/notes", { recursive: true });
    expect(await c.fs.readdir("/shared")).toEqual([]);
    for (const ws of [a, b, c]) {
      expect(ws.db.scalar("SELECT count(*) FROM vfs_dirents WHERE name = 'shared'")).toBe(0);
    }
  });

  it("can mount the owner's root at /workspace without sharing the rest of the session", async () => {
    const shared = owner(new SQLiteTestStorage());
    const open = () =>
      new Workspace({
        storage: new SQLiteTestStorage(),
        mounts: { "/workspace": SharedWorkspaceMount(() => shared) },
      });
    const a = open();
    const b = open();
    await a.fs.writeFile("/workspace/plan", "shared");
    await a.fs.writeFile("/private", "local");
    expect(await b.fs.readFile("/workspace/plan", "utf8")).toBe("shared");
    expect(await b.fs.find("/workspace")).toEqual([{ path: "/workspace/plan", type: "file" }]);
    await expect(b.fs.stat("/private")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("delegates a whole search once, preserving pages, globs, context and the caller's path", async () => {
    const shared = owner(new SQLiteTestStorage());
    const get = vi.fn<() => SharedWorkspace>(() => shared);
    const { fs } = session("a", SharedWorkspaceMount(get));
    await fs.mkdir("/shared/docs");
    for (const file of ["a.md", "b.md", "c.md", "d.txt"]) {
      await fs.writeFile(`/shared/docs/${file}`, `before\nHit ${file}\nafter`);
    }
    await fs.symlink("/shared/docs", "/alias");
    const read = vi.spyOn(shared, "readFile");
    const list = vi.spyOn(shared, "readdir");
    get.mockClear();
    const filters = { exclude: ["b.md"], limit: 1, offset: 1 };
    expect(await fs.find("/alias", "*.md", filters)).toEqual([
      { path: "/alias/c.md", type: "file" },
    ]);
    expect(
      await fs.grep("^hit", "/shared/docs", {
        ...filters,
        ignoreCase: true,
        regex: true,
        include: "*.md",
        context: 1,
      }),
    ).toEqual([
      {
        path: "/shared/docs/c.md",
        line: 2,
        text: "Hit c.md",
        context: [
          { line: 1, text: "before", isMatch: false },
          { line: 2, text: "Hit c.md", isMatch: true },
          { line: 3, text: "after", isMatch: false },
        ],
      },
    ]);
    expect(get).toHaveBeenCalledTimes(2);
    expect(read).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(await fs.grep("Hit", "/alias/a.md")).toMatchObject([{ path: "/alias/a.md" }]);
    await fs.writeFile("/local", "Hit");
    expect(await fs.grep("Hit", "/", { limit: 1 })).toMatchObject([{ path: "/local" }]);
    expect((await fs.find("/", "**/*.md")).map((entry) => entry.path)).toEqual([
      "/shared/docs/a.md",
      "/shared/docs/b.md",
      "/shared/docs/c.md",
    ]);
    expect(list).toHaveBeenCalledTimes(1);
    await expect(fs.grep("[", "/shared", { regex: true })).rejects.toThrow(TypeError);
    await expect(fs.grep("x", "/shared", { offset: -1 })).rejects.toThrow(TypeError);
    await expect(fs.find("/shared/docs/a.md")).rejects.toMatchObject({ code: "ENOTDIR" });
  });

  it("rejects delegated results outside the requested subtree or beyond the requested page", async () => {
    const mount = SharedWorkspaceMount(() => owner(new SQLiteTestStorage()));
    const { fs } = session("a", {
      ...mount,
      search: {
        find: async () => [{ path: "other/file", type: "file" }],
        grep: async () => [1, 2].map((line) => ({ path: "docs/file", line, text: "x" })),
      },
    });
    await expect(fs.find("/shared/docs")).rejects.toMatchObject({ code: "EIO" });
    await expect(fs.grep("x", "/shared/docs", { limit: 1 })).rejects.toMatchObject({ code: "EIO" });
  });

  it("returns null on a missing read and disposes successful and failed replies", async () => {
    const files = owner(new SQLiteTestStorage());
    const release = vi.fn<() => void>();
    const stat = files.stat.bind(files);
    vi.spyOn(files, "stat").mockImplementation(async (path) =>
      Object.assign(await stat(path), { [Symbol.dispose]: release }),
    );
    const mount = SharedWorkspaceMount(() => files);
    expect(await mount.stat("")).toMatchObject({ type: "dir" });
    expect(await mount.stat("missing")).toBeNull();
    expect(await mount.readdir("missing")).toBeNull();
    expect(await mount.readFile("missing")).toBeNull();
    expect(release).toHaveBeenCalledTimes(2);
  });

  it("does not open a writer for a read-only mount and releases each borrowed handle", async () => {
    const files = owner(new SQLiteTestStorage());
    const dispose = vi.fn<() => void>();
    const get = vi.fn<() => SharedWorkspace & Disposable>(() =>
      Object.assign(files, { [Symbol.dispose]: dispose }),
    );
    const writer = session("writer", SharedWorkspaceMount(get));
    await writer.fs.writeFile("/shared/file", "hello");
    expect(dispose).toHaveBeenCalledTimes(1);
    const reader = session("reader", SharedWorkspaceMount(get, { mode: "read-only" }));
    await expect(reader.fs.rm("/shared/file")).rejects.toMatchObject({ code: "EROFS" });
    expect(get).toHaveBeenCalledTimes(1);
    expect(
      await reader.fs.readFile("/shared/file", { encoding: "utf8", byteOffset: 1, byteLength: 2 }),
    ).toBe("el");
    await expect(reader.fs.stat("/shared/missing")).rejects.toMatchObject({
      code: "ENOENT",
      path: "/shared/missing",
    });
    expect(get).toHaveBeenCalledTimes(3);
    expect(dispose).toHaveBeenCalledTimes(3);
  });
});
