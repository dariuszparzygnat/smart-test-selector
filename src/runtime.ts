import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { ConfigurationError } from "./config.ts";

export const maxInventory = 8 * 1024 * 1024;
export const decode = (data: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(data);
export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function inside(root: string, file: string) {
  const rel = relative(root, file);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}
export async function workingDir(root: string, dir: string) {
  const cwd = await realpath(resolve(root, dir));
  if (!inside(root, cwd) || !(await stat(cwd)).isDirectory())
    throw new ConfigurationError(
      "working-directory must resolve to a directory inside the workspace",
    );
  return cwd;
}

export async function readBounded(path: string, limit: number, roots: string[]) {
  const file = await realpath(path);
  if (!roots.some((root) => inside(root, file))) throw new Error("Outside allowed directories");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit) throw new Error("Invalid file");
    const data = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, null);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new Error("File changed during read");
    return decode(data.subarray(0, offset));
  } finally {
    await handle.close();
  }
}

export type Run = (
  program: string,
  args: string[],
  cwd: string,
  limit?: number,
  timeout?: number,
) => Promise<string>;

export function childEnvironment(env: NodeJS.ProcessEnv) {
  const result: NodeJS.ProcessEnv = {
    LANG: "en_US.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_LITERAL_PATHSPECS: "1",
  };
  for (const key of ["PATH", "HOME", "TMPDIR", "DEVELOPER_DIR", "SDKROOT"])
    if (env[key]) result[key] = env[key];
  return result;
}

// Never forward child output to the Actions workflow command parser.
export const run: Run = (program, args, cwd, limit = maxInventory, timeout = 60_000) =>
  new Promise((accept, reject) => {
    const grouped = process.platform !== "win32";
    const child = spawn(program, args, {
      cwd,
      env: childEnvironment(process.env),
      stdio: ["ignore", "pipe", "pipe"],
      detached: grouped,
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let stopped = false;
    function fail() {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      if (child.pid) {
        try {
          if (grouped) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          /* already stopped */
        }
      }
      child.stdout.destroy();
      child.stderr.destroy();
      reject(new Error("Command failed or exceeded its limits"));
    }
    const timer = setTimeout(fail, timeout);
    child.on("error", fail);
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > limit) fail();
      else chunks.push(chunk);
    });
    let diagnostics = 0;
    child.stderr.on("data", (chunk: Buffer) => {
      diagnostics += chunk.length;
      if (diagnostics > maxInventory) fail();
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (stopped) return;
      if (code !== 0) {
        reject(new Error("Command failed"));
        return;
      }
      try {
        accept(decode(Buffer.concat(chunks)));
      } catch (error) {
        reject(error);
      }
    });
  });
