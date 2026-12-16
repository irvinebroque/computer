import { describe, expect, it } from "vitest";

import { CountingStorage } from "../bench/counting-storage";
import { ROOT_INODE } from "../schema/index";
import { Database } from "../storage";
import { resolveInode, resolveInodeWithoutSymlinks } from "./resolve";
import { withDB } from "./with-db";

// Convenience: insert a node row and a dirent under a given parent.
// Returns the new inode. type defaults to 'file' so directory tests are
// explicit.
function addNode(
  db: Database,
  parentInode: number,
  name: string,
  options: { type?: "file" | "dir"; mode?: number; mtime?: number } = {},
): number {
  const type = options.type ?? "file";
  const mode = options.mode ?? (type === "dir" ? 0o755 : 0o644);
  const mtime = options.mtime ?? 0;
  db.run("INSERT INTO vfs_nodes (type, mode, mtime, rev) VALUES (?, ?, ?, 0)", type, mode, mtime);
  const inode = db.scalar<number>("SELECT last_insert_rowid()");
  if (inode === undefined) {
    throw new Error("failed to allocate inode");
  }
  db.run(
    "INSERT INTO vfs_dirents (parent_inode, name, child_inode) VALUES (?, ?, ?)",
    parentInode,
    name,
    inode,
  );
  return inode;
}

describe("resolveInode", () => {
  it("resolves the root", async () => {
    await withDB(
      (db) => {
        expect(resolveInode(db, "/")).toEqual({
          inode: ROOT_INODE,
          type: "dir",
          mode: 0o755,
          mtime: 0,
          size: 0,
        });
      },
      { now: () => 0 },
    );
  });

  it("resolves a top-level file", async () => {
    await withDB((db) => {
      const inode = addNode(db, ROOT_INODE, "hello.txt", { type: "file", mode: 0o644, mtime: 99 });
      expect(resolveInode(db, "/hello.txt")).toEqual({
        inode,
        type: "file",
        mode: 0o644,
        mtime: 99,
        size: 0,
      });
    });
  });

  it("resolves a nested directory", async () => {
    await withDB((db) => {
      const dir = addNode(db, ROOT_INODE, "a", { type: "dir" });
      const sub = addNode(db, dir, "b", { type: "dir" });
      const leaf = addNode(db, sub, "c.txt", { type: "file", mtime: 7 });
      expect(resolveInode(db, "/a/b/c.txt")).toEqual({
        inode: leaf,
        type: "file",
        mode: 0o644,
        mtime: 7,
        size: 0,
      });
    });
  });

  it("works with SQLite adapters that bind only anonymous parameters by position", async () => {
    await withDB((db) => {
      const inode = addNode(db, ROOT_INODE, "file");
      const positional = new Database({
        sql: {
          exec(query, ...bindings) {
            // Some Node 22 and 24 releases treat ?1 and ?2 as named parameters.
            if (/\?\d/.test(query)) throw new Error("column index out of range");
            return db.sql.exec(query, ...bindings);
          },
        },
      });
      expect(resolveInodeWithoutSymlinks(positional, "/file")?.inode).toBe(inode);
    });
  });

  it("reads a bounded number of rows as a directory grows", async () => {
    await withDB((db) => {
      const dir = addNode(db, ROOT_INODE, "wide", { type: "dir" });
      const child = addNode(db, dir, "child");
      // Only workerd reports rowsRead. Node counts returned rows and
      // checks the same results. The sync resolver bypasses the cache.
      const counter = new CountingStorage(db);
      const measured = new Database(counter);
      function lookupRows() {
        counter.reset();
        expect(resolveInodeWithoutSymlinks(measured, "/wide")?.inode).toBe(dir);
        expect(resolveInodeWithoutSymlinks(measured, "/wide/child")?.inode).toBe(child);
        expect(resolveInodeWithoutSymlinks(measured, "/wide/missing")).toBeNull();
        return counter.rowsRead;
      }

      const before = lookupRows();
      for (let i = 0; i < 128; i++) addNode(db, dir, `sibling-${i}`);
      expect(lookupRows()).toBeLessThanOrEqual(before * 2);
    });
  });

  it("keeps rows read proportional to path depth", async () => {
    await withDB((db) => {
      const counter = new CountingStorage(db);
      const measured = new Database(counter);
      let parent = ROOT_INODE;
      const parts: string[] = [];
      function lookupRows(depth: number) {
        while (parts.length < depth) {
          const name = `dir-${parts.length}`;
          parent = addNode(db, parent, name, { type: "dir" });
          parts.push(name);
        }
        counter.reset();
        expect(resolveInodeWithoutSymlinks(measured, `/${parts.join("/")}`)?.inode).toBe(parent);
        return counter.rowsRead;
      }

      const shallow = lookupRows(8);
      expect(lookupRows(32)).toBeLessThanOrEqual(shallow * 4);
    });
  });

  it("treats numeric names and JSON punctuation as literal path segments", async () => {
    await withDB((db) => {
      const dir = addNode(db, ROOT_INODE, 'a."b[0]', { type: "dir" });
      addNode(db, dir, "1");
      const file = addNode(db, dir, "01");
      expect(resolveInode(db, '/a."b[0]/01')?.inode).toBe(file);
    });
  });

  it("returns null when the final segment is missing", async () => {
    await withDB((db) => {
      addNode(db, ROOT_INODE, "a", { type: "dir" });
      expect(resolveInode(db, "/a/missing")).toBeNull();
    });
  });

  it("returns null when an intermediate segment is missing", async () => {
    await withDB((db) => {
      expect(resolveInode(db, "/no/such/path")).toBeNull();
    });
  });

  it("returns null when an intermediate segment is a file (not a dir)", async () => {
    await withDB((db) => {
      addNode(db, ROOT_INODE, "a", { type: "file" });
      expect(resolveInode(db, "/a/b")).toBeNull();
    });
  });
});
