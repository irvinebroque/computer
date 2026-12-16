import { describe, expect, it, vi } from "vitest";

import { grep, grepFiles } from "./grep";
import { link } from "./link";
import { mkdir } from "./mkdir";
import { readFile } from "./readFile";
import { rename } from "./rename";
import { symlink } from "./symlink";
import { withDB } from "./with-db";
import {
  CHUNK_SIZE,
  writeFile,
  openWriteBufferSync,
  writeRangeSync,
  releaseWriteBufferSync,
} from "./writeFile";

describe("grep", () => {
  it("returns no matches for an empty file", async () => {
    await withDB(async (db) => {
      await writeFile(db, "/empty", "", {}, () => 0);
      expect(await grep(db, "TODO", "/empty")).toEqual([]);
    });
  });

  it("finds a single match in a single file", async () => {
    await withDB(async (db) => {
      await writeFile(db, "/a.txt", "line one\nTODO fix me\nline three\n", {}, () => 0);
      expect(await grep(db, "TODO", "/a.txt")).toEqual([
        { path: "/a.txt", line: 2, text: "TODO fix me" },
      ]);
    });
  });

  it("returns multiple matches in one file", async () => {
    await withDB(async (db) => {
      await writeFile(db, "/a.txt", "a TODO here\nplain\nb TODO there\n", {}, () => 0);
      expect(await grep(db, "TODO", "/a.txt")).toEqual([
        { path: "/a.txt", line: 1, text: "a TODO here" },
        { path: "/a.txt", line: 3, text: "b TODO there" },
      ]);
    });
  });

  it("walks a directory recursively", async () => {
    await withDB(async (db) => {
      mkdir(db, "/d/sub", { recursive: true }, () => 0);
      await writeFile(db, "/d/a.txt", "TODO root\n", {}, () => 0);
      await writeFile(db, "/d/sub/b.txt", "TODO nested\n", {}, () => 0);
      await writeFile(db, "/d/sub/c.txt", "no match\n", {}, () => 0);
      const matches = await grep(db, "TODO", "/d");
      expect(matches.map((m) => m.path).sort()).toEqual(["/d/a.txt", "/d/sub/b.txt"]);
    });
  });

  it("respects the ignoreCase option", async () => {
    await withDB(async (db) => {
      await writeFile(db, "/a.txt", "todo\nTODO\nTodo\n", {}, () => 0);
      expect((await grep(db, "TODO", "/a.txt", { ignoreCase: true })).length).toBe(3);
      expect((await grep(db, "TODO", "/a.txt", { ignoreCase: false })).length).toBe(1);
      expect((await grep(db, "TODO", "/a.txt")).length).toBe(1);
    });
  });

  it("supports opt-in regular expressions and literal strings by default", async () => {
    await withDB(async (db) => {
      await writeFile(db, "/a.txt", "task 12\ntask \\d+\ntask xx\n", {}, () => 0);
      expect(
        (await grep(db, String.raw`task \d+`, "/a.txt", { regex: true })).map(
          (match) => match.line,
        ),
      ).toEqual([1]);
      expect((await grep(db, String.raw`task \d+`, "/a.txt")).map((match) => match.line)).toEqual([
        2,
      ]);
      await expect(grep(db, "[", "/a.txt", { regex: true })).rejects.toThrow(
        "Invalid regular expression",
      );
    });
  });

  it("returns numbered context around matches", async () => {
    await withDB(async (db) => {
      await writeFile(db, "/a.txt", "one\ntwo\nTODO\nfour\nfive\n", {}, () => 0);
      expect(await grep(db, "TODO", "/a.txt", { context: 1 })).toEqual([
        {
          path: "/a.txt",
          line: 3,
          text: "TODO",
          context: [
            { line: 2, text: "two", isMatch: false },
            { line: 3, text: "TODO", isMatch: true },
            { line: 4, text: "four", isMatch: false },
          ],
        },
      ]);
    });
  });

  it("marks adjacent matches as matching context", async () => {
    await withDB(async (db) => {
      await writeFile(db, "/a.txt", "TODO one\nTODO two\nplain\n", {}, () => 0);

      const matches = await grep(db, "TODO", "/a.txt", { context: 1 });
      expect(matches).toEqual([
        {
          path: "/a.txt",
          line: 1,
          text: "TODO one",
          context: [
            { line: 1, text: "TODO one", isMatch: true },
            { line: 2, text: "TODO two", isMatch: true },
          ],
        },
        {
          path: "/a.txt",
          line: 2,
          text: "TODO two",
          context: [
            { line: 1, text: "TODO one", isMatch: true },
            { line: 2, text: "TODO two", isMatch: true },
            { line: 3, text: "plain", isMatch: false },
          ],
        },
      ]);

      if (matches[0].context === undefined || matches[1].context === undefined) {
        throw new Error("expected grep context");
      }
      matches[0].context[0].text = "changed";
      expect(matches[1].context[0].text).toBe("TODO one");
    });
  });

  it("applies offset and limit across files in path and line order", async () => {
    await withDB(async (db) => {
      await writeFile(db, "/a.txt", "TODO a1\nTODO a2\n", {}, () => 0);
      await writeFile(db, "/b.txt", "TODO b1\nTODO b2\n", {}, () => 0);
      expect(
        (await grep(db, "TODO", "/", { offset: 1, limit: 2 })).map(
          (match) => `${match.path}:${match.line}`,
        ),
      ).toEqual(["/a.txt:2", "/b.txt:1"]);
    });
  });

  it("filters directory searches by an include glob before applying pagination", async () => {
    await withDB(async (db) => {
      await writeFile(db, "/a.md", "TODO markdown\n", {}, () => 0);
      await writeFile(db, "/b.ts", "TODO one\nTODO two\n", {}, () => 0);
      await writeFile(db, "/c.ts", "TODO three\n", {}, () => 0);

      expect(
        (await grep(db, "TODO", "/", { include: "**/*.ts", offset: 1, limit: 2 })).map(
          (match) => `${match.path}:${match.line}`,
        ),
      ).toEqual(["/b.ts:2", "/c.ts:1"]);
    });
  });

  describe("exclude", () => {
    it("leaves an excluded file out of the results", async () => {
      await withDB(async (db) => {
        await writeFile(db, "/keep.ts", "TODO keep\n", {}, () => 0);
        await writeFile(db, "/skip.ts", "TODO skip\n", {}, () => 0);

        expect(
          (await grep(db, "TODO", "/", { exclude: ["skip.ts"] })).map((match) => match.path),
        ).toEqual(["/keep.ts"]);
      });
    });

    it("drops an excluded directory along with everything below it", async () => {
      await withDB(async (db) => {
        mkdir(db, "/src", { recursive: true }, () => 0);
        mkdir(db, "/node_modules/dep", { recursive: true }, () => 0);
        await writeFile(db, "/src/index.ts", "TODO mine\n", {}, () => 0);
        await writeFile(db, "/node_modules/dep/index.ts", "TODO theirs\n", {}, () => 0);

        // Both forms, as the find tests do: `node_modules` prunes the
        // directory and `node_modules/**` covers anything below it.
        expect(
          (
            await grep(db, "TODO", "/", {
              exclude: ["node_modules", "node_modules/**"],
            })
          ).map((match) => match.path),
        ).toEqual(["/src/index.ts"]);
      });
    });

    it("never reads a file below an excluded directory", async () => {
      await withDB(async (db) => {
        mkdir(db, "/src", { recursive: true }, () => 0);
        mkdir(db, "/vendor", { recursive: true }, () => 0);
        await writeFile(db, "/src/a.ts", "TODO mine\n", {}, () => 0);
        await writeFile(db, "/vendor/b.ts", "TODO theirs\n", {}, () => 0);

        // Pruning has to happen during the walk, not as a filter over
        // results: the whole point is that the excluded subtree costs
        // nothing. If the walker descended and grep then discarded the
        // matches, the blob for b.ts would still be queried.
        //
        // The directory itself must be named to be pruned -- `vendor/**`
        // matches what is *below* `vendor`, not `vendor` -- which is why the
        // existing find tests pass both forms. With only `vendor/**` the
        // walker still descends and excludes each child, costing a query.
        const seen: string[] = [];
        const all = db.all.bind(db);
        vi.spyOn(db, "all").mockImplementation((query: unknown, ...args: unknown[]) => {
          seen.push(String(query));
          return all(query as never, ...(args as never[]));
        });

        await grep(db, "TODO", "/", { exclude: ["vendor", "vendor/**"] });
        vi.restoreAllMocks();

        // The walker reads children of / and of /src, but never of /vendor.
        const childQueries = seen.filter((query) => query.includes("d.name > ?"));
        expect(childQueries.length).toBe(2);
      });
    });

    it("applies exclusion before the inclusion glob", async () => {
      await withDB(async (db) => {
        mkdir(db, "/pkg", { recursive: true }, () => 0);
        await writeFile(db, "/pkg/keep.ts", "TODO keep\n", {}, () => 0);
        await writeFile(db, "/pkg/skip.ts", "TODO skip\n", {}, () => 0);

        expect(
          (
            await grep(db, "TODO", "/", {
              include: "**/*.ts",
              exclude: ["pkg/skip.ts"],
            })
          ).map((match) => match.path),
        ).toEqual(["/pkg/keep.ts"]);
      });
    });

    it("ignores exclusion when the path names a single file", async () => {
      await withDB(async (db) => {
        await writeFile(db, "/only.ts", "TODO here\n", {}, () => 0);

        // The caller named the file, so there is no traversal to prune and
        // nothing to second-guess.
        expect(
          (await grep(db, "TODO", "/only.ts", { exclude: ["only.ts"] })).map((match) => match.path),
        ).toEqual(["/only.ts"]);
      });
    });
  });

  it("does not copy the contents of small, nonmatching files out of SQLite", async () => {
    await withDB(async (db) => {
      for (let index = 0; index < 64; index += 1) {
        await writeFile(db, `/file-${index}`, `plain ${index}\n`.padEnd(2048), {}, () => 0);
      }
      await writeFile(db, "/module.ts", "x".repeat(128 * 1024), {}, () => 0);
      await writeFile(db, "/hit", "TODO\n", {}, () => 0);
      const all = vi.spyOn(db, "all");

      expect(await grep(db, "TODO", "/")).toEqual([{ path: "/hit", line: 1, text: "TODO" }]);

      const rows = all.mock.results.flatMap((result) =>
        result.type === "return" ? result.value : [],
      );
      const payloads = rows
        .flatMap((row) => Object.values(row))
        .filter((value) => value instanceof Uint8Array && value.byteLength >= 2048);
      expect(payloads).toHaveLength(0);
    });
  });

  it("checks a distinct suffix before searching large padded files", async () => {
    await withDB(async (db) => {
      const pad = "x".repeat(64 * 1024);
      const literal = "xxx\0xxx";
      await writeFile(db, "/a", pad, {}, () => 0);
      await writeFile(db, "/b", `${pad}\n\0`, {}, () => 0);
      await writeFile(db, "/c", `${pad}\n${literal}`, {}, () => 0);
      await writeFile(db, "/d", `${pad}\ny\0xxx`, {}, () => 0);
      const all = vi.spyOn(db, "all");

      expect(await grep(db, literal, "/")).toEqual([{ path: "/c", line: 2, text: literal }]);
      // The suffix starts with NUL, not the padding. A one-byte check
      // would still try the whole literal at every position in /b.
      const bindings = all.mock.calls.flatMap(([, ...values]) => values);
      expect(bindings).toContainEqual(new TextEncoder().encode("\0xxx"));

      await writeFile(db, "/periodic", "abc".repeat(24 * 1024), {}, () => 0);
      all.mockClear();
      expect(await grep(db, "abcabc!", "/")).toEqual([]);
      const periodic = all.mock.calls.flatMap(([, ...values]) => values);
      expect(periodic).toContainEqual(new TextEncoder().encode("!"));
    });
  });

  it("does not bind a literal longer than 64 bytes once per file", async () => {
    await withDB(async (db) => {
      const pattern = `a${"b".repeat(63)}y`;
      await writeFile(db, "/a", "ab".repeat(64 * 1024), {}, () => 0);
      await writeFile(db, "/b", pattern, {}, () => 0);
      const all = vi.spyOn(db, "all");

      expect(await grep(db, pattern, "/")).toEqual([{ path: "/b", line: 1, text: pattern }]);
      const bindings = all.mock.calls.flatMap(([, ...values]) => values);
      expect(bindings.some((value) => value instanceof Uint8Array && value.byteLength > 64)).toBe(
        false,
      );
    });
  });

  it("agrees with streaming on dense, sparse and absent literals", async () => {
    await withDB(async (db) => {
      mkdir(db, "/src/a", { recursive: true }, () => 0);
      const paths = ["/src/a/first.ts", "/src/a.ts", "/src/b.ts"];
      await writeFile(db, paths[0], "\uFEFF.*\n\n.*\r\n.*\n", {}, () => 0);
      await writeFile(db, paths[1], "no hits\n.*\n.*", {}, () => 0);
      await writeFile(db, paths[2], "a\0b\n\u{1F914}\n.*\n", {}, () => 0);
      await writeFile(db, "/src/skip.ts", ".*", {}, () => 0);
      await writeFile(db, "/src/ignore.txt", ".*", {}, () => 0);
      symlink(db, "a.ts", "/src/link.ts", () => 0);

      for (const pattern of [".*", "a\0b", "\u{1F914}", "\uFEFF", "missing"]) {
        for (const page of [{}, { offset: 2, limit: 2 }]) {
          const options = { context: 2, include: "**/*.ts", exclude: ["skip.ts"], ...page };
          const streamed = await grepFiles(pattern, paths, options, (path) => readFile(db, path));
          expect(await grep(db, pattern, "/src", options)).toEqual(streamed);
        }
      }
    });
  });

  it("preserves decoder replacements and matches on half a surrogate pair", async () => {
    await withDB(async (db) => {
      const bytes = new Uint8Array([0xff, 0x0a, 0xf0, 0x9f, 0xa4, 0x94, 0x0a, 0xe2]);
      await writeFile(db, "/broken", bytes, {}, () => 0);
      for (const pattern of ["\uFFFD", "\uD83E", "\uDD14", "\u{1F914}", ""]) {
        const options = { context: 2 };
        const streamed = await grepFiles(pattern, ["/broken"], options, (path) =>
          readFile(db, path),
        );
        expect(await grep(db, pattern, "/", options)).toEqual(streamed);
      }
    });
  });

  it("reports missing content only if the walk reaches it", async () => {
    await withDB(async (db) => {
      await writeFile(db, "/b", "missing", {}, () => 0);
      db.run("DELETE FROM vfs_blob_bytes");
      await writeFile(db, "/a", "TODO", {}, () => 0);
      expect(await grep(db, "TODO", "/", { limit: 1 })).toHaveLength(1);
      expect(await grep(db, "TODO", "/", { exclude: ["b"] })).toHaveLength(1);
      await expect(grep(db, "TODO", "/")).rejects.toMatchObject({ code: "EIO", path: "/b" });
    });
  });

  it("reads replacements and dirty hardlinks even after a directory page has been listed", async () => {
    await withDB(async (db) => {
      mkdir(db, "/src", {}, () => 0);
      await writeFile(db, "/src/a", "TODO", {}, () => 0);
      await writeFile(db, "/src/b", "miss", {}, () => 0);
      await writeFile(db, "/other", "TODO", {}, () => 0);
      await writeFile(db, "/alias", "miss", {}, () => 0);
      link(db, "/alias", "/src/c");
      symlink(db, "/src", "/root", () => 0);

      const search = grep(db, "TODO", "/root");
      rename(db, "/other", "/src/b");
      expect((await search).map((match) => match.path)).toEqual(["/root/a", "/root/b"]);

      const buffered = grep(db, "TODO", "/root");
      openWriteBufferSync(db, "/alias");
      writeRangeSync(db, "/alias", new TextEncoder().encode("TODO"), 0, {}, () => 0);
      expect((await buffered).map((match) => match.path)).toEqual([
        "/root/a",
        "/root/b",
        "/root/c",
      ]);
      expect(await grep(db, "miss", "/root")).toEqual([]);
      releaseWriteBufferSync(db, "/alias", () => 0);
    });
  });

  it("walks each directory page once during a search", async () => {
    await withDB(async (db) => {
      for (let index = 0; index < 260; index += 1) {
        await writeFile(db, `/file-${String(index).padStart(3, "0")}.txt`, "plain\n", {}, () => 0);
      }
      const all = vi.spyOn(db, "all");

      expect(await grep(db, "missing", "/", { include: "*.txt", limit: 1 })).toEqual([]);

      // One payload lookup per file at most, plus a few queries for the
      // root and directory pages. Never walk the path again for each miss.
      expect(all.mock.calls.length).toBeLessThan(275);
      const childPageQueries = all.mock.calls.filter(([query]) =>
        String(query).includes("d.name > ?"),
      );
      expect(childPageQueries.length).toBeGreaterThan(1);
      expect(childPageQueries.filter(([, , afterName]) => afterName === "")).toHaveLength(1);
    });
  });

  it("matches across a chunk boundary", async () => {
    await withDB(async (db) => {
      // Lay out a file whose line straddles the 512KiB chunk boundary.
      const pad = "a".repeat(CHUNK_SIZE - 2);
      const content = `${pad}TODO straddle\nafter\n`;
      await writeFile(db, "/big.txt", content, {}, () => 0);
      const matches = await grep(db, "TODO", "/");
      expect(matches).toHaveLength(1);
      expect(matches[0].path).toBe("/big.txt");
      expect(matches[0].text.endsWith("TODO straddle")).toBe(true);
    });
  });

  it("returns lines 1-indexed", async () => {
    await withDB(async (db) => {
      await writeFile(db, "/a.txt", "first\nsecond\nthird\n", {}, () => 0);
      expect(await grep(db, "first", "/a.txt")).toEqual([
        { path: "/a.txt", line: 1, text: "first" },
      ]);
      expect(await grep(db, "third", "/a.txt")).toEqual([
        { path: "/a.txt", line: 3, text: "third" },
      ]);
    });
  });

  it("rejects ENOENT when the path is missing", async () => {
    await withDB(async (db) => {
      await expect(grep(db, "x", "/missing")).rejects.toMatchObject({ code: "ENOENT" });
    });
  });
});
