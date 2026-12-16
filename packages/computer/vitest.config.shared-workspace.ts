import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: "./tests/shared-workspace-worker.ts",
      miniflare: {
        compatibilityDate: "2026-05-26",
        compatibilityFlags: ["nodejs_compat"],
        durableObjects: {
          SESSIONS: { className: "Session", useSQLite: true },
          SHARED: { className: "SharedWorkspace", useSQLite: true },
        },
      },
    }),
  ],
  test: { include: ["tests/shared-workspace.test.ts"] },
});
