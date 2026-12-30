import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep, join } from "node:path";
import { ConfigurationError } from "./errors.ts";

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
  options?: ChildOptions,
) => Promise<string>;

export const extraVariables = [
  "CI",
  "TZ",
  "NODE_ENV",
  "DOTNET_ENVIRONMENT",
  "ASPNETCORE_ENVIRONMENT",
  "RUST_BACKTRACE",
  "PYTHONPATH",
  "GOWORK",
];
type ChildOptions = { extra?: string[]; allowNoMatch?: boolean; profile?: string; dir?: string };
export function childEnvironment(
  env: NodeJS.ProcessEnv,
  { profile, dir, extra = [] }: ChildOptions = {},
) {
  const result: NodeJS.ProcessEnv = {
    LANG: "en_US.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_LITERAL_PATHSPECS: "1",
  };
  const paths: Record<string, string[]> = {
    dotnet: ["DOTNET_ROOT", "DOTNET_CLI_HOME", "NUGET_PACKAGES", "TESTINGPLATFORM_PIPE_DIRECTORY"],
    junit: ["JAVA_HOME", "JUNIT_CONSOLE_JAR"],
    go: ["GOROOT", "GOPATH", "GOCACHE", "GOMODCACHE", "SDKROOT"],
    rust: ["CARGO_HOME", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN", "CARGO_TARGET_DIR", "SDKROOT"],
    pytest: ["VIRTUAL_ENV", "PYTHONHOME"],
    xcode: ["DEVELOPER_DIR", "SDKROOT"],
  };
  const names = profile === "custom" ? Object.values(paths).flat() : (paths[profile ?? ""] ?? []);
  for (const key of [
    "PATH",
    "HOME",
    "TMPDIR",
    "TEMP",
    "TMP",
    "SystemRoot",
    "USERPROFILE",
    "LOCALAPPDATA",
    "APPDATA",
    "PATHEXT",
    "COMSPEC",
    ...names,
    ...extra.filter((key) => extraVariables.includes(key)),
  ])
    if (env[key]) result[key] = env[key];
  if (profile === "go")
    Object.assign(result, { GOPROXY: "off", GOTOOLCHAIN: "local", GOENV: "off" });
  if (profile === "dotnet")
    Object.assign(result, {
      DOTNET_CLI_TELEMETRY_OPTOUT: "1",
      DOTNET_NOLOGO: "1",
      DOTNET_CLI_UI_LANGUAGE: "en-US",
    });
  if (profile === "e2e")
    Object.assign(result, {
      E2E_TELEMETRY_DISABLED: "1",
      E2E_UPDATE_CHECK_DISABLED: "1",
      DO_NOT_TRACK: "1",
    });
  if (profile === "playwright" && dir) result.RUNNER_TEMP = dir;
  if (profile === "pytest") result.PYTHONUTF8 = "1";
  return result;
}

// Never forward child output to the Actions workflow command parser.
export const run: Run = (
  program,
  args,
  cwd,
  limit = maxInventory,
  timeout = 60_000,
  options = {},
) =>
  new Promise((accept, reject) => {
    const grouped = process.platform !== "win32";
    const child = spawn(program, args, {
      cwd,
      env: childEnvironment(process.env, options),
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
          else {
            const killer = spawn(
              join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
              ["/pid", String(child.pid), "/T", "/F"],
              { stdio: "ignore", env: childEnvironment(process.env) },
            );
            killer.on("error", () => child.kill("SIGKILL"));
          }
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
      if (code !== 0 && !(options.allowNoMatch && code === 1 && !diagnostics && !bytes)) {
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
