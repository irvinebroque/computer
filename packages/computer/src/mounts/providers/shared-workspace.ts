import { DurableObject } from "cloudflare:workers";
import {
  createWorkspaceError,
  Database,
  type FindOptions,
  type GrepOptions,
  initializeSchema,
  isWorkspaceError,
  type MkdirOptions,
  type PassthroughDirent,
  type PassthroughStat,
  stat,
  type WorkspaceErrorCode,
  WorkspaceFilesystem,
  type WriteFileOptions,
} from "@cloudflare/dofs";

import type { PassthroughMount } from "../types";

// Workers RPC doesn't carry custom properties on thrown errors. Preserve
// the filesystem code and let the caller name the path under its mount.
type Reply<T> = { ok: true; value: T } | { ok: false; code: WorkspaceErrorCode; message: string };

async function reply<T>(run: () => T | Promise<T>): Promise<Reply<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    if (!isWorkspaceError(error)) throw error;
    return { ok: false, code: error.code, message: error.message };
  }
}

// A separate SQLite Durable Object per shared directory. The only
// capabilities it exposes are file operations, not a session or runtime.
export class SharedWorkspace extends DurableObject<unknown> {
  readonly #fs: WorkspaceFilesystem;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    const db = new Database(ctx.storage);
    initializeSchema(db, Date.now);
    this.#fs = new WorkspaceFilesystem(db);
  }

  #stat(path: string): PassthroughStat {
    const { isDirectory, mode, size, mtime } = stat(this.#fs.db, path);
    return { type: isDirectory ? "dir" : "file", mode, size, mtime };
  }

  stat(path: string) {
    return reply(() => this.#stat(path));
  }

  readFile(path: string, range?: { offset: number; length?: number }) {
    return reply(async () => {
      const info = this.#stat(path);
      const offset = Math.min(range?.offset ?? 0, info.size);
      const body = await this.#fs.readFile(path, { byteOffset: offset, byteLength: range?.length });
      return { stat: info, body, offset };
    });
  }

  readdir(path: string, recursive: boolean, limit?: number) {
    return reply(async (): Promise<PassthroughDirent[]> => {
      const prefix = path === "/" ? "/" : `${path}/`;
      const options = limit === undefined ? {} : { limit: limit + 1 };
      const paths = recursive
        ? (await this.#fs.find(path, undefined, options)).map((entry) => entry.path)
        : (await this.#fs.readdir(path, options)).map((entry) => prefix + entry.name);
      if (limit !== undefined && paths.length > limit) {
        throw createWorkspaceError("EIO", `directory listing exceeds ${limit} entries`, path);
      }
      return paths.map((file) => ({ name: file.slice(prefix.length), ...this.#stat(file) }));
    });
  }

  find(directory: string, pattern: string | undefined, options: FindOptions) {
    return reply(() => this.#fs.find(directory, pattern, options));
  }

  grep(pattern: string, path: string, options: GrepOptions) {
    return reply(() => this.#fs.grep(pattern, path, options));
  }

  writeFile(path: string, body: ReadableStream<Uint8Array>, options: WriteFileOptions) {
    return reply(() => this.#fs.writeFile(path, body, options));
  }

  mkdir(path: string, options: MkdirOptions) {
    return reply(() => this.#fs.mkdir(path, options));
  }

  rm(path: string, recursive?: boolean) {
    return reply(() => this.#fs.rm(path, { recursive }));
  }

  rename(from: string, to: string) {
    return reply(() => this.#fs.rename(from, to));
  }

  chmod(path: string, mode: number) {
    return reply(() => this.#fs.chmod(path, mode));
  }
}

export type SharedWorkspaceBinding = Pick<
  SharedWorkspace,
  | "stat"
  | "readFile"
  | "readdir"
  | "find"
  | "grep"
  | "writeFile"
  | "mkdir"
  | "rm"
  | "rename"
  | "chmod"
> &
  Partial<Disposable>;

// A mount lives longer than a single request. Get the binding inside
// each call rather than keeping a request's stub on the Workspace.
export function SharedWorkspaceMount(
  get: () => SharedWorkspaceBinding,
  options: { mode?: "read-only" | "read-write" } = {},
): PassthroughMount {
  const mode = options.mode ?? "read-write";
  async function call<T>(run: (files: SharedWorkspaceBinding) => Promise<Reply<T>>): Promise<T> {
    const files = get();
    try {
      const result: Reply<T> & Partial<Disposable> = await run(files);
      try {
        if (!result.ok) throw createWorkspaceError(result.code, result.message);
        return result.value;
      } finally {
        result[Symbol.dispose]?.();
      }
    } finally {
      files[Symbol.dispose]?.();
    }
  }

  async function read<T>(run: (files: SharedWorkspaceBinding) => Promise<Reply<T>>) {
    try {
      return await call(run);
    } catch (error) {
      if (isWorkspaceError(error) && error.code === "ENOENT") return null;
      throw error;
    }
  }

  return {
    kind: "shared-workspace",
    strategy: "passthrough",
    mode,
    stat: (path) => read((files) => files.stat(`/${path}`)),
    readFile: (path, opts) => read((files) => files.readFile(`/${path}`, opts?.range)),
    readdir: (path, opts) =>
      read((files) => files.readdir(`/${path}`, !!opts?.recursive, opts?.limit)),
    search: {
      find: async (path, pattern, opts) =>
        relativePaths(await call((files) => files.find(`/${path}`, pattern, opts))),
      grep: async (pattern, path, opts) =>
        relativePaths(await call((files) => files.grep(pattern, `/${path}`, opts))),
    },
    ...(mode === "read-write" && {
      writeFile: (path, body, { mode, exclusive }) =>
        call((files) => files.writeFile(`/${path}`, body, { mode, exclusive })),
      mkdir: (path, { mode, recursive }) =>
        call((files) => files.mkdir(`/${path}`, { mode, recursive })),
      rm: (path, { recursive }) => call((files) => files.rm(`/${path}`, recursive)),
      rename: (from, to) => call((files) => files.rename(`/${from}`, `/${to}`)),
      chmod: (path, bits) => call((files) => files.chmod(`/${path}`, bits)),
    }),
  };
}

function relativePaths<T extends { path: string }>(entries: T[]): T[] {
  return entries.map((entry) => ({ ...entry, path: entry.path.slice(1) }));
}
