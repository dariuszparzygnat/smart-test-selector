import { spawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { cli, projectNode } from "./adapters/javascript.ts";
import { junitPaths } from "./adapters/junit.ts";
import { pytestPython } from "./adapters/pytest.ts";
import { workingDir } from "./runtime.ts";
import { selectionArgs } from "./selection.ts";

const input = (name: string) => process.env[`INPUT_${name.toUpperCase()}`]?.trim() ?? "";

// Only workflow inputs choose the test command. A missing or incompatible
// selection always leaves that command's entire suite enabled.
async function command(
  framework: string,
  cwd: string,
  args: string[],
  filters: string[],
): Promise<[string, ...string[]]> {
  switch (framework) {
    case "xcode":
      return ["xcodebuild", "test-without-building", ...args, ...filters];
    case "dotnet":
      return ["dotnet", "test", "--no-build", ...args, ...filters];
    case "mtp":
      if (!args[0]?.endsWith(".dll") || /^[-@]/.test(args[0])) throw new Error("Missing test DLL");
      return ["dotnet", ...args, ...filters];
    case "go":
      return ["go", "test", ...args, ...filters, "./..."];
    case "rust":
      return ["cargo", "test", "--locked", "--offline", "--tests", ...args, ...filters];
    case "pytest":
      return [pytestPython(cwd), "-m", "pytest", ...args, ...filters];
    case "junit": {
      const { classes, jar, entries } = await junitPaths(cwd, input("junit-classpath-file"));
      return [
        "java",
        "-jar",
        jar,
        "execute",
        "--class-path",
        entries,
        "--include-classname=.*",
        "--fail-if-no-tests",
        ...args,
        ...(filters.length ? filters : [`--scan-class-path=${classes}`]),
      ];
    }
    case "jest":
    case "playwright":
    case "vitest":
    case "e2e": {
      const subcommand = framework === "jest" ? [] : [framework === "playwright" ? "test" : "run"];
      return [projectNode(), cli(cwd, framework), ...subcommand, ...args, ...filters];
    }
    default:
      throw new Error("Unknown framework");
  }
}

async function main() {
  const directory = input("working-directory") || ".";
  if (
    !process.env.GITHUB_WORKSPACE ||
    isAbsolute(directory) ||
    directory.split(/[\\/]/).includes("..")
  )
    throw new Error("Invalid workspace");
  const root = await realpath(process.env.GITHUB_WORKSPACE);
  const cwd = await workingDir(root, directory);
  const framework = input("framework");
  const args = input("args")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const reference = input("selection");
  let filters: string[] = [];
  if (reference) {
    try {
      filters = await selectionArgs(reference, framework, root, cwd);
    } catch {
      console.warn("::warning::Selection unavailable or incompatible. Running all tests.");
    }
  }
  const [program, ...argv] = await command(framework, cwd, args, filters);
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("INPUT_")) delete env[key];
  const child = spawn(program, argv, { cwd, env, stdio: "inherit", shell: false });
  child.on("error", () => {
    console.error("::error::Unable to start the test runner. Check the installed toolchain.");
    process.exitCode = 1;
  });
  child.on("close", (code) => {
    process.exitCode = code ?? 1;
  });
}

main().catch(() => {
  console.error(
    "::error::Check the test framework, working directory, installed dependencies and runner arguments.",
  );
  process.exitCode = 1;
});
