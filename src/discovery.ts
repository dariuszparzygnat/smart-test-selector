import { realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { Config } from "./config.ts";
import {
  type Run,
  incompatibleOptions,
  inside,
  maxInventory,
  readBounded,
  workingDir,
} from "./runtime.ts";
import { adapterFor } from "./adapters/index.ts";
import { validateVstest } from "./adapters/dotnet.ts";
import { compatibleGoToolchain } from "./adapters/go.ts";
import { playwrightExport } from "./adapters/javascript.ts";
import { checkPytestRoots } from "./adapters/pytest.ts";
import { type Inventory, posixRelative, Unsupported } from "./adapters/types.ts";
import { invalid, normalize, validPath } from "./inventory.ts";

export { normalize, type TestCase } from "./inventory.ts";
export { AmbiguousXcode, xcodeArgs } from "./adapters/xcode.ts";

export class IncompatibleEnvironment extends Unsupported {}
export class AmbiguousJestInventory extends Unsupported {}

// Even an existing file's path can be the full name of a test in another file.
async function jestInventory(
  mode: string,
  tests: Inventory["tests"],
  cwd: string,
  root: string,
): Promise<Inventory> {
  const seen = new Set<string>();
  if (mode === "names") {
    for (const { id } of tests) {
      const key = id.toLowerCase();
      if (seen.has(key)) invalid();
      seen.add(key);
    }
    return { kind: "jest", tests };
  }
  if (mode !== "files") throw new AmbiguousJestInventory();
  for (const test of tests) {
    const absolute = resolve(cwd, test.id);
    const local = posixRelative(cwd, absolute);
    const sourcePath = posixRelative(root, absolute);
    if (
      /^[-@]/.test(test.id) ||
      !/\.[cm]?[jt]sx?$/i.test(test.id) ||
      !validPath(local) ||
      !validPath(sourcePath) ||
      seen.has(local) ||
      (test.sourcePath && test.sourcePath !== sourcePath) ||
      !inside(cwd, await realpath(absolute)) ||
      !(await stat(absolute)).isFile()
    )
      invalid();
    seen.add(local);
    test.sourcePath = sourcePath;
    if (test.name === test.id) test.name = sourcePath;
  }
  return { kind: "jest-files", tests };
}

export function customShell(command: string, platform = process.platform): [string, string[]] {
  if (platform === "win32")
    return [
      "pwsh",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$ErrorActionPreference='Stop'\n$PSNativeCommandUseErrorActionPreference=$true\n" +
          command +
          "\nif ($LASTEXITCODE) { exit $LASTEXITCODE }",
      ],
    ];
  return ["/bin/bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", command]];
}

export async function inventory(
  config: Config,
  root: string,
  temp: string,
  dir: string,
  execute: Run,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Inventory> {
  const cwd = await workingDir(root, config.workingDirectory);
  if (config.file) {
    const path = resolve(cwd, config.file);
    if (!isAbsolute(config.file) && !inside(root, path)) invalid();
    const raw = await readBounded(path, maxInventory, isAbsolute(config.file) ? [temp] : [root]);
    const exported = playwrightExport(raw, root, cwd);
    if (exported) {
      if (!["auto", "custom", "playwright"].includes(config.framework)) invalid();
      return { kind: config.framework === "playwright" ? "playwright" : "custom", ...exported };
    }
    const tests = normalize(raw, false, config.framework === "pytest" ? "collection" : "id");
    if (config.framework === "pytest") checkPytestRoots(tests, cwd);
    if (config.framework === "jest") return jestInventory(config.jestInventory, tests, cwd, root);
    if (config.framework === "dotnet" && config.platform === "vstest") {
      validateVstest(tests);
      return { kind: "vstest", tests };
    }
    if (config.framework === "dotnet" && config.platform === "mtp") return { kind: "mtp", tests };
    // A file can contain arbitrary native IDs. Only apply a known filter when explicitly requested.
    const kind =
      config.framework === "auto" || config.framework === "custom" || config.framework === "dotnet"
        ? "custom"
        : config.framework;
    return { kind: kind as Inventory["kind"], tests };
  }
  if (config.command) {
    if (incompatibleOptions("custom", env, config.extraEnv)) throw new IncompatibleEnvironment();
    const [shell, args] = customShell(config.command);
    return {
      kind: "custom",
      tests: normalize(
        await execute(shell, args, cwd, maxInventory, config.timeoutMs, {
          profile: "custom",
          extra: config.extraEnv,
        }),
      ),
    };
  }
  const adapter = await adapterFor(config, cwd);
  if (incompatibleOptions(adapter.id, env, config.extraEnv)) throw new IncompatibleEnvironment();
  // Vitest can verify a filter after scoring. All discovery commands draw
  // from one budget, excluding the time spent waiting for the provider.
  let remaining = config.timeoutMs;
  const run: Run = async (program, args, path, limit) => {
    if (remaining <= 0) throw new Error("Discovery deadline expired");
    const start = Date.now();
    try {
      return await execute(program, args, path, limit, remaining, {
        profile: adapter.id,
        dir,
        extra: config.extraEnv,
      });
    } finally {
      remaining -= Math.max(0, Date.now() - start);
    }
  };
  if (
    adapter.id === "go" &&
    env.GOTOOLCHAIN !== "local" &&
    !(await compatibleGoToolchain(run, cwd))
  )
    throw new IncompatibleEnvironment();
  return adapter.list({ config, cwd, dir, root, run });
}
export async function discover(...args: Parameters<typeof inventory>) {
  return (await inventory(...args)).tests;
}
