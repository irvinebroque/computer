import { expect, it } from "vitest";
import { withDB } from "../src/fs/with-db";
import { SQLiteWorkspaceProvider } from "../src/provider";

// Node SQLite replaces a lone surrogate with U+FFFD when binding text.
// The stored directory name is the one cached by ordinary reads.
it("invalidates the stored spelling of a renamed file's parent on Node", async () => {
  await withDB((db) => {
    const p = new SQLiteWorkspaceProvider(db);
    const stored = "/\ufffd";
    const written = "/\ud800";
    p.mkdirSync(stored);
    p.writeFileSync(`${stored}/file`, "x");
    expect(p.existsSync(`${stored}/file`)).toBe(true);
    expect(p.existsSync(`${stored}/moved`)).toBe(false);
    p.renameSync(`${written}/file`, `${written}/moved`);
    expect(p.existsSync(`${stored}/file`)).toBe(false);
    expect(p.existsSync(`${stored}/moved`)).toBe(true);
    p.unlinkSync(`${written}/moved`);
    expect(db.all("SELECT path FROM vfs_changes ORDER BY id")).toEqual([
      { path: `${stored}/file` },
      { path: `${stored}/moved` },
    ]);
  });
});
