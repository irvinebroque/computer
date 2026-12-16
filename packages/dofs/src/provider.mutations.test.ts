import { describe, expect, it } from "vitest";
import { CountingStorage } from "./bench/counting-storage";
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
