import { spawn } from "node:child_process";
import { constants, statSync } from "node:fs";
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
  return decode(await readBytes(path, limit, roots));
}

export async function readBytes(path: string, limit: number, roots: string[]) {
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
    return data.subarray(0, offset);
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

export const nonPrEvents = ["push", "workflow_dispatch", "schedule", "merge_group"];
export const discoveryVariables = [
  "CI",
  "TZ",
  "NODE_ENV",
  "DOTNET_ENVIRONMENT",
  "ASPNETCORE_ENVIRONMENT",
];
export const extraVariables = [...discoveryVariables, "RUST_BACKTRACE", "PYTHONPATH", "GOWORK"];
type ChildOptions = {
  extra?: string[];
  allowNoMatch?: boolean;
  profile?: string;
  dir?: string;
  gitRoot?: string;
  readGitEol?: boolean;
};
export function childEnvironment(
  env: NodeJS.ProcessEnv,
  { profile, dir, extra = [], gitRoot, readGitEol }: ChildOptions = {},
) {
  const result: NodeJS.ProcessEnv = {
    LANG: "en_US.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
  };
  if (gitRoot) result.GIT_LITERAL_PATHSPECS = "1";
  // Only the read-only line-ending query may consult user/system config.
  // Keep hooks, filters, credentials and other settings out of status and diff.
  if (gitRoot && readGitEol) {
    delete result.GIT_CONFIG_NOSYSTEM;
    delete result.GIT_CONFIG_GLOBAL;
    for (const key of [
      "GIT_CONFIG_NOSYSTEM",
      "GIT_CONFIG_GLOBAL",
      "GIT_CONFIG_SYSTEM",
      "XDG_CONFIG_HOME",
    ])
      if (env[key]) result[key] = env[key];
  }
  // Trust only this checkout, without inheriting user-wide Git configuration.
  const workspace = gitRoot ?? env.GITHUB_WORKSPACE;
  if (workspace && isAbsolute(workspace) && !workspace.includes("*")) {
    result.GIT_CONFIG_COUNT = "1";
    result.GIT_CONFIG_KEY_0 = "safe.directory";
    result.GIT_CONFIG_VALUE_0 = resolve(workspace).split(sep).join("/");
  }
  const paths: Record<string, string[]> = {
    // NuGet locates machine-wide settings under Program Files on Windows.
    // Preserve those paths without inheriting feeds or credentials.
    dotnet: [
      "DOTNET_ROOT",
      "DOTNET_CLI_HOME",
      "NUGET_PACKAGES",
      "TESTINGPLATFORM_PIPE_DIRECTORY",
      "ProgramFiles",
      "ProgramFiles(x86)",
      "ProgramData",
    ],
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
    "RUNNER_TRACKING_ID",
    ...names,
    ...extra.filter((key) => extraVariables.includes(key)),
  ])
    if (env[key]) result[key] = env[key];
  // Keep conditional registration aligned with the validated event without
  // exposing the event payload, command files, tokens or other job variables.
  if (profile) {
    for (const key of discoveryVariables) if (env[key] !== undefined) result[key] = env[key];
    if (env.GITHUB_ACTIONS === "true") result.GITHUB_ACTIONS = "true";
    const event = env.GITHUB_EVENT_NAME;
    if (event && (event === "pull_request" || nonPrEvents.includes(event)))
      result.GITHUB_EVENT_NAME = event;
  }
  if (profile === "go")
    Object.assign(result, { GOPROXY: "off", GOTOOLCHAIN: "local", GOENV: "off" });
  if (profile === "custom") {
    result.GOENV = "off";
    if (env.GOTOOLCHAIN === "local") result.GOTOOLCHAIN = "local";
  }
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

// Go persists "go env -w" in the per-user configuration directory. Check
// only file metadata: a saved build flag can change the discovered suite.
function savedGoOptions(env: NodeJS.ProcessEnv) {
  if (env.GOENV === "off") return false;
  const home = env.HOME;
  const config =
    process.platform === "win32"
      ? env.APPDATA
      : process.platform === "darwin"
        ? home && join(home, "Library", "Application Support")
        : env.XDG_CONFIG_HOME || (home && join(home, ".config"));
  const path = env.GOENV || (config && join(config, "go", "env"));
  if (!path) return false;
  if (!isAbsolute(path)) return true;
  try {
    const info = statSync(path, { throwIfNoEntry: false });
    return !!info && (!info.isFile() || info.size > 0);
  } catch {
    return true;
  }
}

// These switches can change the inventory or even override list mode. Don't
// run a different configuration or pass opaque user options to discovery.
export function incompatibleOptions(profile: string, env: NodeJS.ProcessEnv, extra: string[]) {
  if (profile === "go" || profile === "custom") {
    if (savedGoOptions(env)) return true;
    if (env.GOTOOLCHAIN && env.GOTOOLCHAIN !== "local") return true;
  }
  const flags: Record<string, string[]> = {
    go: [
      "GOFLAGS",
      "GOOS",
      "GOARCH",
      "CGO_ENABLED",
      "GOWORK",
      "GOEXPERIMENT",
      "GO386",
      "GOAMD64",
      "GOARM",
      "GOARM64",
      "GOMIPS",
      "GOMIPS64",
      "GOPPC64",
      "GORISCV64",
      "GOWASM",
      "GOFIPS140",
      "GO111MODULE",
      "CGO_CFLAGS",
      "CGO_CPPFLAGS",
      "CGO_CXXFLAGS",
      "CGO_FFLAGS",
      "CGO_LDFLAGS",
    ],
    pytest: ["PYTEST_ADDOPTS", "PYTEST_PLUGINS", "PYTEST_DISABLE_PLUGIN_AUTOLOAD", "PYTHONPATH"],
  };
  if (profile === "rust" || profile === "custom") {
    // Even an empty RUSTFLAGS or CARGO_ENCODED_RUSTFLAGS can clear a
    // configured build.rustflags and change which cfg-gated tests exist.
    const rust = [
      "RUSTFLAGS",
      "CARGO_ENCODED_RUSTFLAGS",
      "CARGO_BUILD_TARGET",
      "CARGO_BUILD_RUSTFLAGS",
    ];
    if (
      rust.some((key) => env[key] !== undefined) ||
      Object.keys(env).some(
        (key) =>
          /^CARGO_(?:TARGET_.+_RUSTFLAGS|PROFILE_.+_DEBUG_ASSERTIONS)$/i.test(key) &&
          env[key] !== undefined,
      )
    )
      return true;
  }
  const keys = profile === "custom" ? Object.values(flags).flat() : (flags[profile] ?? []);
  return keys.some((key) => env[key] && !(extraVariables.includes(key) && extra.includes(key)));
}

// Detached discovery lives in its own process group. On cancellation kill
// every active group before returning the signal to Node's default handler.
const active = new Set<() => void>();
const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
function cancel(signal: NodeJS.Signals) {
  for (const stop of [...active]) stop();
  process.kill(process.pid, signal);
}
function track(stop: () => void) {
  if (!active.size) for (const signal of signals) process.on(signal, cancel);
  active.add(stop);
  return () => {
    active.delete(stop);
    if (!active.size) for (const signal of signals) process.off(signal, cancel);
  };
}

export class OutputLimitExceeded extends Error {}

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
    const launch = () =>
      spawn(program, args, {
        cwd,
        env: childEnvironment(
          process.env,
          program === "git" && !options.profile ? { ...options, gitRoot: cwd } : options,
        ),
        stdio: ["ignore", "pipe", "pipe"],
        detached: grouped,
      });
    // The detached group can already be running before spawn returns.
    // Register first so cancellation is queued for our signal handler.
    const untrack = track(fail);
    let child: ReturnType<typeof launch>;
    try {
      child = launch();
    } catch (error) {
      untrack();
      throw error;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    let stopped = false;
    function fail() {
      if (stopped) return;
      stopped = true;
      untrack();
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
      reject(
        bytes > limit
          ? new OutputLimitExceeded("Output limit exceeded")
          : new Error("Command failed or exceeded its limits"),
      );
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
      untrack();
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
