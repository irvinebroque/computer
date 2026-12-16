import { describe, expect, it } from "vitest";
import { CountingStorage } from "./bench/counting-storage";
import { WorkspaceFilesystem } from "./fs/filesystem";
import { registerPassthroughMounts } from "./fs/passthrough";
import { withDB } from "./fs/with-db";
import { SQLiteWorkspaceProvider } from "./provider";
import { Database } from "./storage";

describe("SQLiteWorkspaceProvider mutations", () => {
  it("spends at most one extra statement per directory on ordinary paths", async () => {
    await withDB((storage) => {
      const counter = new CountingStorage(storage);
      const db = new Database(counter);
      const p = new SQLiteWorkspaceProvider(db, { now: () => 1000 });
      const measure = (op: () => void) => {
        counter.reset();
        op();
        return counter.statements;
      };
      const costs = (dir: string) => {
        p.mkdirSync(dir, { recursive: true });
        const from = `${dir}/from`;
        const to = `${dir}/to`;
        const create = measure(() => p.writeFileSync(from, "one"));
        const edit = measure(() => p.writeFileSync(from, "two"));
        const rename = measure(() => p.renameSync(from, to));
        expect(p.readFileSync(to, "utf8")).toBe("two");
        const unlink = measure(() => p.unlinkSync(to));
        const rmdir = measure(() => p.rmdirSync(dir));
        expect(p.existsSync(dir)).toBe(false);
        return { create, edit, rename, unlink, rmdir };
      };
      const shallow = costs("/a");
      const deep = costs("/a/b/c/d/e/f/g");
      for (const op of ["create", "edit", "rename", "unlink", "rmdir"] as const) {
        expect.soft(deep[op] - shallow[op], op).toBeLessThanOrEqual(6);
      }
    });
  });

  it("follows links on writes without skipping a non-directory before ..", async () => {
    await withDB((db) => {
      const p = new SQLiteWorkspaceProvider(db);
      p.mkdirSync("/dir");
      p.symlinkSync("/dir", "/alias");
      p.symlinkSync("target", "/dir/link");
      p.writeFileSync("/alias/link", "first");
      p.writeFileSync("/alias/link", "second");
      expect(p.readFileSync("/dir/target", "utf8")).toBe("second");
      p.symlinkSync("target/../other", "/dir/bad");
      expect(() => p.writeFileSync("/alias/bad", "x")).toThrowError(
        expect.objectContaining({ code: "ENOTDIR" }),
      );
      expect(p.existsSync("/dir/other")).toBe(false);
    });
  });

  it("does not walk deep paths when a workspace rename fails early", async () => {
    await withDB(async (storage) => {
      const counter = new CountingStorage(storage);
      const db = new Database(counter);
      const fs = new WorkspaceFilesystem(db);
      const dir = "/d".repeat(64);
      await fs.mkdir(dir, { recursive: true });
      const cost = async (from: string, to: string, code: string) => {
        counter.reset();
        await expect(fs.rename(from, to)).rejects.toMatchObject({ code });
        return counter.statements;
      };
      const deep = `${dir}/file`;
      expect
        .soft(await cost("/missing", deep, "ENOENT"))
        .toBe(await cost("/missing", "/file", "ENOENT"));
      expect.soft(await cost("/", deep, "EINVAL")).toBe(0);
      expect.soft(await cost(deep, "/", "EINVAL")).toBe(0);
    });
  });

  it("stops after the first missing or non-directory component", async () => {
    await withDB(async (storage) => {
      const counter = new CountingStorage(storage);
      const db = new Database(counter);
      const fs = new WorkspaceFilesystem(db);
      const depth = 32;
      const dir = "/d".repeat(depth);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(`${dir}/file`, "x");
      await fs.writeFile("/source", "y");
      for (const parent of ["missing", "file"]) {
        const path = `${dir}/${parent}/child`;
        counter.reset();
        await expect(fs.rm(path)).rejects.toMatchObject({ code: "ENOENT" });
        expect.soft(counter.statements).toBeLessThanOrEqual(depth + 1);
        counter.reset();
        await expect(fs.rename(path, "/target")).rejects.toMatchObject({ code: "ENOENT" });
        expect.soft(counter.statements).toBeLessThanOrEqual(depth + 1);
        counter.reset();
        await expect(fs.rename("/source", path)).rejects.toMatchObject({ code: "ENOENT" });
        // One source lookup, then the full resolver up to the bad parent.
        expect.soft(counter.statements).toBeLessThanOrEqual(2 * depth + 4);
      }
    });
  });

  it("resolves a linked parent once for rename and removal", async () => {
    await withDB(async (storage) => {
      const counter = new CountingStorage(storage);
      const db = new Database(counter);
      const p = new SQLiteWorkspaceProvider(db);
      const fs = new WorkspaceFilesystem(db);
      const measure = async (prefix: string) => {
        const real = `${prefix}/real`;
        const alias = `${prefix}/link`;
        p.mkdirSync(real, { recursive: true });
        p.symlinkSync("real", alias);
        p.writeFileSync(`${real}/a`, "payload");
        counter.reset();
        await fs.rename(`${alias}/a`, `${alias}/b`);
        const rename = counter.statements;
        expect(p.readFileSync(`${real}/b`, "utf8")).toBe("payload");
        counter.reset();
        await fs.rm(`${alias}/b`);
        const remove = counter.statements;
        expect(p.existsSync(`${real}/b`)).toBe(false);
        p.writeFileSync("/outside", "x");
        counter.reset();
        await fs.rename("/outside", `${alias}/c`);
        const incoming = counter.statements;
        expect(p.readFileSync(`${real}/c`, "utf8")).toBe("x");
        return { rename, remove, incoming };
      };
      const shallow = await measure("/a");
      const deep = await measure(`/a${"/d".repeat(32)}`);
      // Each extra directory costs one direct probe, two to follow the
      // link from the root, and one to reconstruct the stored path.
      expect.soft(deep.rename - shallow.rename).toBeLessThanOrEqual(32 * 4);
      expect.soft(deep.remove - shallow.remove).toBeLessThanOrEqual(32 * 4);
      // A disjoint destination needs only the full parent lookup.
      expect.soft(deep.incoming - shallow.incoming).toBeLessThanOrEqual(32 * 3);
    });
  });

  it("checks both rename paths for link loops before rejecting a missing source", async () => {
    await withDB((db) => {
      const p = new SQLiteWorkspaceProvider(db);
      p.symlinkSync("/loop", "/loop");
      expect(() => p.renameSync("/missing", "/loop/file")).toThrowError(
        expect.objectContaining({ code: "ELOOP" }),
      );
      expect(() => p.renameSync("/loop/file", "relative")).toThrowError(
        expect.objectContaining({ code: "ELOOP" }),
      );
    });
  });

  it("checks passthrough destinations before a missing or root source", async () => {
    await withDB((db) => {
      const p = new SQLiteWorkspaceProvider(db);
      p.symlinkSync("/remote", "/alias");
      registerPassthroughMounts(
        db,
        new Map([
          [
            "/remote",
            {
              stat: async () => null,
              readdir: async () => null,
              readFile: async () => null,
            },
          ],
        ]),
        () => 1000,
      );
      for (const from of ["/missing", "/"]) {
        expect(() => p.renameSync(from, "/alias/file")).toThrowError(
          expect.objectContaining({ code: "EROFS" }),
        );
      }
    });
  });

  it("does not reuse a resolved directory across a rollback", async () => {
    await withDB((db) => {
      const p = new SQLiteWorkspaceProvider(db);
      p.mkdirSync("/a");
      p.writeFileSync("/a/keep", "original");
      p.linkSync("/a/keep", "/a/link");
      const rev = db.scalar<number>("SELECT v FROM vfs_meta WHERE k = 'rev'");
      expect(() =>
        db.transactionSync(() => {
          p.renameSync("/a/keep", "/a/moved");
          p.unlinkSync("/a/link");
          p.renameSync("/a", "/b");
          p.mkdirSync("/a");
          p.writeFileSync("/a/keep", "temporary");
          throw new Error("rollback");
        }),
      ).toThrow("rollback");
      expect(db.scalar<number>("SELECT v FROM vfs_meta WHERE k = 'rev'")).toBe(rev);
      expect(db.scalar<number>("SELECT COUNT(*) FROM vfs_changes WHERE rev > ?", rev)).toBe(0);
      expect(p.existsSync("/b")).toBe(false);
      expect(p.readFileSync("/a/keep", "utf8")).toBe("original");
      p.writeFileSync("/a/link", "updated");
      expect(p.readFileSync("/a/keep", "utf8")).toBe("updated");
    });
  });
});
