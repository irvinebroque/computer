/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";

import { SharedWorkspaceMount } from "../src/mounts/providers/shared-workspace";
import { Workspace } from "../src/workspace";
import type { Session, SharedWorkspace } from "./shared-workspace-worker";

const bindings = env as {
  SESSIONS: DurableObjectNamespace<Session>;
  SHARED: DurableObjectNamespace<SharedWorkspace>;
};

it("shares streamed files by name across independent Durable Objects", async () => {
  const project = crypto.randomUUID();
  const key = (tenant: string) => JSON.stringify([tenant, project]);
  const session = (name: string, tenant: string, run: (workspace: Workspace) => Promise<void>) =>
    runInDurableObject(bindings.SESSIONS.getByName(name), async (_, ctx) => {
      const workspace = new Workspace({
        storage: ctx.storage,
        sessionId: name,
        mounts: { "/team": SharedWorkspaceMount(() => bindings.SHARED.getByName(key(tenant))) },
      });
      await run(workspace);
    });

  const text = `${"a".repeat(600_000)}\nneedle\n`;
  await session("first", "one", async ({ fs }) => {
    await fs.writeFile("/scratch", "private");
    await fs.mkdir("/team/docs");
    await fs.writeFile("/team/docs/report", new Blob([text]).stream());
  });
  await evictDurableObject(bindings.SHARED.getByName(key("one")));
  await session("second", "one", async ({ fs, db }) => {
    await expect(fs.stat("/scratch")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile("/team/docs/report", "utf8")).toBe(text);
    expect(await fs.grep("needle", "/team")).toEqual([
      { path: "/team/docs/report", line: 2, text: "needle" },
    ]);
    expect(await fs.find("/team/docs")).toEqual([{ path: "/team/docs/report", type: "file" }]);
    await expect(fs.mkdir("/team/docs")).rejects.toMatchObject({
      code: "EEXIST",
      path: "/team/docs",
    });
    await fs.writeFile("/team/docs/report", "updated");
    expect(db.scalar("SELECT count(*) FROM vfs_chunks")).toBe(0);
  });
  await session("third", "two", async ({ fs }) => {
    expect(await fs.readdir("/team")).toEqual([]);
  });
  await session("first", "one", async ({ fs }) => {
    expect(await fs.readFile("/team/docs/report", "utf8")).toBe("updated");
    expect(await fs.readFile("/scratch", "utf8")).toBe("private");
  });
});
