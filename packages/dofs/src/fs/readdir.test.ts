import { describe, expect, it, vi } from "vitest";

import { CountingStorage } from "../bench/counting-storage";
import { Database } from "../storage";
import { mkdir } from "./mkdir";
import { readdir } from "./readdir";
import { rename } from "./rename";
import { symlink } from "./symlink";
import { withDB } from "./with-db";
import {
  openWriteBufferForCreateSync,
  openWriteBufferSync,
  releaseWriteBufferSync,
  writeFile,
  writeRangeSync,
} from "./writeFile";

describe("readdir", () => {
  it("returns an empty array for an empty directory", async () => {
    await withDB((db) => {
      expect(readdir(db, "/")).toEqual([]);
    });
  });

  it("lists files and directories with dirent shape", async () => {
    await withDB(async (db) => {
      mkdir(db, "/sub", {}, () => 0);
      await writeFile(db, "/file.txt", "x", {}, () => 0);

      const entries = readdir(db, "/");
      expect(entries).toHaveLength(2);
      expect(entries).toContainEqual({
        name: "file.txt",
        parentPath: "/",
        size: 1,
        mtime: 0,
        isFile: true,
        isDirectory: false,
        isSymbolicLink: false,
      });
      expect(entries).toContainEqual({
        name: "sub",
        parentPath: "/",
        size: 0,
        mtime: 0,
        isFile: false,
        isDirectory: true,
        isSymbolicLink: false,
      });
    });
  });

  it("sorts entries by name", async () => {
    await withDB(async (db) => {
      await writeFile(db, "/b", "", {}, () => 0);
      await writeFile(db, "/a", "", {}, () => 0);
      await writeFile(db, "/c", "", {}, () => 0);
      expect(readdir(db, "/").map((e) => e.name)).toEqual(["a", "b", "c"]);
    });
  });

  it("paginates committed entries by stable name order", async () => {
    await withDB(async (db) => {
      for (const name of ["a", "b", "c", "d"]) {
        await writeFile(db, `/${name}`, name, {}, () => 0);
      }
      expect(readdir(db, "/", { limit: 2, offset: 0 }).map((entry) => entry.name)).toEqual([
        "a",
        "b",
      ]);
      expect(readdir(db, "/", { limit: 2, offset: 2 }).map((entry) => entry.name)).toEqual([
        "c",
        "d",
      ]);
    });
  });

  it.each([0, 1])("reads only the next page with %i entry of lookahead", async (extra) => {
    await withDB(async (raw) => {
      const counts = new CountingStorage(raw);
      const db = new Database(counts);
      for (let i = 0; i < 80; i += 1) {
        await writeFile(db, `/file-${100 + i}`, "", {}, () => 0);
      }
      const expected = readdir(db, "/");
      const limit = 4 + extra;
      readdir(db, "/", { offset: 64, limit });
      counts.reset();
      const page = readdir(db, "/", { offset: 68, limit });
      expect(page).toEqual(expected.slice(68, 68 + limit));
      // Workerd counts every row visited, including the ones OFFSET skips.
      // Only the directory, its revision and this page should be read.
      expect(counts.rowsRead).toBeLessThanOrEqual(2 * limit + 3);
      expect(counts.statements).toBe(2);
    });
  });

  it.each([0, 1])("does not scan the tail on a stale page with %i extra entries", async (extra) => {
    await withDB(async (raw) => {
      const counts = new CountingStorage(raw);
      const db = new Database(counts);
      for (let i = 0; i < 80; i += 1) {
        await writeFile(db, `/file-${100 + i}`, "", {}, () => 0);
      }
      const limit = 4 + extra;
      readdir(db, "/", { limit });
      await writeFile(db, "/before", "", {}, () => 0);
      counts.reset();
      const page = readdir(db, "/", { offset: 4, limit });
      expect(page[0].name).toBe("file-103");
      // A stale seek should cost only revision checks in addition to
      // the normal offset query, not a scan of all the remaining names.
      expect(counts.rowsRead).toBeLessThanOrEqual(2 * (4 + limit) + 5);
    });
  });

  it("restarts at the requested offset after a rename through an alias", async () => {
    await withDB(async (db) => {
      mkdir(db, "/dir", {}, () => 0);
      symlink(db, "/dir", "/alias", () => 0);
      for (const name of ["a", "b", "c", "d"]) {
        await writeFile(db, `/dir/${name}`, name, {}, () => 0);
      }
      readdir(db, "/dir", { limit: 2 });
      expect(readdir(db, "/alias", { offset: 2, limit: 2 })[0]).toMatchObject({
        name: "c",
        parentPath: "/alias",
      });

      readdir(db, "/dir", { limit: 2 });
      rename(db, "/alias/a", "/alias/z");
      expect(readdir(db, "/dir", { offset: 2, limit: 2 }).map((e) => e.name)).toEqual(["d", "z"]);
    });
  });

  it("refreshes lookahead metadata and accounts for pending names", async () => {
    await withDB(async (db) => {
      for (const name of ["a", "c", "e", "g"]) {
        await writeFile(db, `/${name}`, name, {}, () => 0);
      }
      readdir(db, "/", { limit: 2 });
      openWriteBufferSync(db, "/c");
      writeRangeSync(db, "/c", new TextEncoder().encode("larger"), 0, {}, () => 1);
      expect(readdir(db, "/", { offset: 1, limit: 2 })[0]).toMatchObject({ name: "c", size: 6 });

      openWriteBufferForCreateSync(db, "/b", {}, () => 2);
      expect(readdir(db, "/", { offset: 3, limit: 2 }).map((e) => e.name)).toEqual(["e", "g"]);
      releaseWriteBufferSync(db, "/b", () => 3);
      releaseWriteBufferSync(db, "/c", () => 4);
    });
  });

  it("neither uses nor saves a position in a transaction that rolls back", async () => {
    await withDB(async (db) => {
      for (const name of ["a", "b", "c", "d"]) {
        await writeFile(db, `/${name}`, name, {}, () => 0);
      }
      readdir(db, "/", { limit: 2 });
      expect(() =>
        db.transactionSync(() => {
          db.run("UPDATE vfs_dirents SET name = 'z' WHERE name = 'a'");
          expect(readdir(db, "/", { offset: 2, limit: 2 }).map((e) => e.name)).toEqual(["d", "z"]);
          readdir(db, "/", { limit: 2 });
          throw new Error("rollback");
        }),
      ).toThrow("rollback");
      expect(readdir(db, "/", { offset: 2, limit: 2 }).map((e) => e.name)).toEqual(["c", "d"]);
    });
  });

  it("skips dangling entries on arbitrary jumps and continues in UTF-8 order", async () => {
    await withDB(async (db) => {
      mkdir(db, "/other", {}, () => 0);
      await writeFile(db, "/other/z", "", {}, () => 0);
      for (const name of ["a", "b", "\uE000", "\u{10000}"]) {
        await writeFile(db, `/${name}`, name, {}, () => 0);
      }
      db.run("INSERT INTO vfs_dirents (parent_inode, name, child_inode) VALUES (1, 'aa', -1)");
      readdir(db, "/other", { limit: 1 });
      expect(readdir(db, "/", { offset: 1, limit: 1 })[0].name).toBe("b");
      expect(readdir(db, "/", { offset: 3, limit: 1 })[0].name).toBe("\uE000");
      expect(readdir(db, "/", { offset: 4, limit: 1 })[0].name).toBe("\u{10000}");
      expect(readdir(db, "/", { offset: 5, limit: 1 })).toEqual([]);
    });
  });

  it("merges pending files before applying pagination", async () => {
    await withDB(async (db) => {
      for (const name of ["a", "c", "e"]) {
        await writeFile(db, `/${name}`, name, {}, () => 0);
      }
      openWriteBufferForCreateSync(db, "/b", {}, () => 10);
      writeRangeSync(db, "/b", new TextEncoder().encode("pending"), 0, {}, () => 11);

      expect(readdir(db, "/", { limit: 2, offset: 0 }).map((entry) => entry.name)).toEqual([
        "a",
        "b",
      ]);
      expect(readdir(db, "/", { limit: 2, offset: 2 }).map((entry) => entry.name)).toEqual([
        "c",
        "e",
      ]);
      expect(readdir(db, "/", { limit: 2, offset: 0 })[1]).toMatchObject({
        name: "b",
        size: 7,
        mtime: 10,
      });

      releaseWriteBufferSync(db, "/b", () => 12);
    });
  });

  it("ignores a pending file whose committed entry is outside the requested page", async () => {
    await withDB(async (db) => {
      for (const name of ["b", "c", "d", "e", "f", "g", "h"]) {
        await writeFile(db, `/${name}`, name, {}, () => 0);
      }
      openWriteBufferForCreateSync(db, "/a", {}, () => 10);
      await writeFile(db, "/landed", "committed", {}, () => 11);
      db.run("UPDATE vfs_dirents SET name = ? WHERE name = ?", "a", "landed");

      expect(readdir(db, "/", { limit: 2, offset: 5 }).map((entry) => entry.name)).toEqual([
        "f",
        "g",
      ]);
    });
  });

  it("bounds committed rows fetched for a deep page with a pending file", async () => {
    await withDB(async (db) => {
      for (let index = 0; index < 30; index += 1) {
        const name = `file-${index.toString().padStart(2, "0")}`;
        await writeFile(db, `/${name}`, name, {}, () => 0);
      }
      openWriteBufferForCreateSync(db, "/pending", {}, () => 10);

      const all = vi.spyOn(db, "all");
      expect(readdir(db, "/", { limit: 2, offset: 25 }).map((entry) => entry.name)).toEqual([
        "file-25",
        "file-26",
      ]);
      const pageQuery = all.mock.calls.find(([query]) =>
        String(query).includes("FROM vfs_dirents d"),
      );
      expect(pageQuery?.slice(-2)).toEqual([4, 24]);
    });
  });

  it("keeps UTF-8 filename pages stable when a pending file commits", async () => {
    await withDB(async (db) => {
      const bmpName = "\uE000";
      const astralName = "\u{10000}";
      await writeFile(db, `/${bmpName}`, "committed", {}, () => 0);
      openWriteBufferForCreateSync(db, `/${astralName}`, {}, () => 1);

      expect(readdir(db, "/", { limit: 1, offset: 0 }).map((entry) => entry.name)).toEqual([
        bmpName,
      ]);
      expect(readdir(db, "/", { limit: 1, offset: 1 }).map((entry) => entry.name)).toEqual([
        astralName,
      ]);

      releaseWriteBufferSync(db, `/${astralName}`, () => 2);
      expect(readdir(db, "/", { limit: 1, offset: 0 }).map((entry) => entry.name)).toEqual([
        bmpName,
      ]);
      expect(readdir(db, "/", { limit: 1, offset: 1 }).map((entry) => entry.name)).toEqual([
        astralName,
      ]);
    });
  });

  it("rejects invalid offsets", async () => {
    await withDB((db) => {
      expect(() => readdir(db, "/", { offset: -1 })).toThrowError(
        "readdir offset must be a non-negative safe integer",
      );
    });
  });

  it("uses the canonical parent path for nested directories", async () => {
    await withDB(async (db) => {
      mkdir(db, "/a/b", { recursive: true }, () => 0);
      await writeFile(db, "/a/b/leaf.txt", "x", {}, () => 0);

      const entries = readdir(db, "/a/b");
      expect(entries).toEqual([
        {
          name: "leaf.txt",
          parentPath: "/a/b",
          size: 1,
          mtime: 0,
          isFile: true,
          isDirectory: false,
          isSymbolicLink: false,
        },
      ]);
    });
  });

  it("canonicalizes the parentPath even when called with a non-canonical input", async () => {
    await withDB(async (db) => {
      mkdir(db, "/a", {}, () => 0);
      await writeFile(db, "/a/x", "", {}, () => 0);
      const entries = readdir(db, "/a//.");
      expect(entries[0]).toMatchObject({ parentPath: "/a" });
    });
  });

  it("throws ENOENT for a missing path", async () => {
    await withDB((db) => {
      expect(() => readdir(db, "/missing")).toThrowError(
        expect.objectContaining({ code: "ENOENT" }),
      );
    });
  });

  it("throws ENOENT when an intermediate segment is missing", async () => {
    await withDB((db) => {
      expect(() => readdir(db, "/no/such/path")).toThrowError(
        expect.objectContaining({ code: "ENOENT" }),
      );
    });
  });

  it("includes symlink entries with isSymbolicLink set", async () => {
    // resolveInode + readdir originally only filtered file and dir
    // rows; symlinks were invisible. The dirent shape now carries
    // an explicit isSymbolicLink flag so just-bash and other
    // adapters can branch on the type without a follow-up lstat.
    await withDB(async (db) => {
      await writeFile(db, "/target", "x", {}, () => 0);
      symlink(db, "/target", "/link", () => 0);
      const entries = readdir(db, "/");
      const link = entries.find((e) => e.name === "link");
      expect(link).toMatchObject({
        name: "link",
        isFile: false,
        isDirectory: false,
        isSymbolicLink: true,
      });
    });
  });

  it("throws ENOTDIR when called on a file", async () => {
    await withDB(async (db) => {
      await writeFile(db, "/file.txt", "x", {}, () => 0);
      expect(() => readdir(db, "/file.txt")).toThrowError(
        expect.objectContaining({ code: "ENOTDIR" }),
      );
    });
  });
});
