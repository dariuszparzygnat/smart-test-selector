import { extraVariables, inside } from "./runtime.ts";
import { providerFor } from "./providers/index.ts";
import { frameworks } from "./adapters/index.ts";
import { isAbsolute } from "node:path";
import { validPath } from "./inventory.ts";

import { ConfigurationError } from "./errors.ts";
export { ConfigurationError };

function requireInput(valid: boolean, message: string): asserts valid {
  if (!valid) throw new ConfigurationError(message);
}

function repositoryGlob(rule: string) {
  // Repository paths are always relative and slash-separated.
  if (/^\/|[\\\p{Cc}]/u.test(rule) || rule.split("/").includes("..")) return "";
  const parts = rule.split("/").filter((part) => part && part !== ".");
  if (/^[a-z]:/i.test(parts[0] ?? "")) return "";
  if (rule.endsWith("/") || !parts.length) parts.push("**");
  return parts.join("/");
}

// Sharing is a positive grant. Never expand globs, bracket expressions
// or an empty entry into permission for some other directory.
function literalDirectory(value: string, key: string) {
  if (value === "." && key === "share-code-paths") return value;
  const dir = value.replace(/^\.\//, "").replace(/\/$/, "");
  requireInput(
    validPath(dir) && !/[*?{}!]/.test(dir),
    `${key} requires literal repository-relative directories, one per line`,
  );
  return dir;
}

export function parseInputs(read: (key: string) => string) {
  const input = (key: string, fallback = "") => read(key).trim() || fallback;
  const patterns = (key: string) =>
    input(key)
      .split(/\r?\n/)
      .map((x) => x.trim())
      .filter(Boolean);
  const framework = input("framework", "auto");
  const mode = input("mode", "shadow");
  const force = input("force-full", "false");
  const experimental = input("allow-experimental", "false");
  const scoreConditional = input("dotnet-score-conditional", "false");
  const threshold = input("threshold", "0.40");
  const min = input("min-tests", "10");
  const maxChangedLines = input("max-changed-lines", "500");
  const provider = input("provider", "jev");
  const backend = providerFor(provider);
  requireInput(Boolean(backend), "Unknown provider. Use jev");
  const model = input("model", backend?.defaultModel);
  const timeout = input("discovery-timeout", "60");
  const extraEnv = patterns("discovery-env");
  requireInput(
    extraEnv.every((name) => extraVariables.includes(name)),
    `discovery-env supports only ${extraVariables.join(", ")}`,
  );
  const classpath = input("junit-classpath-file");
  const assembly = input("dotnet-assembly");
  const platform = input("dotnet-runner", "auto");
  requireInput(
    ["auto", "mtp", "vstest"].includes(platform),
    "dotnet-runner must be auto, mtp or vstest",
  );
  requireInput(
    /^[1-9]\d*$/.test(timeout) && Number(timeout) <= 600,
    "discovery-timeout must be 1 to 600 seconds",
  );
  const workingDirectory = input("working-directory", ".");
  const file = input("tests-file");
  const jestInventory = input("jest-inventory");
  requireInput(
    !jestInventory ||
      (framework === "jest" && !!file && ["names", "files"].includes(jestInventory)),
    "jest-inventory requires framework jest, tests-file and a value of names or files",
  );
  const command = input("list-command");
  requireInput(
    scoreConditional === "false" ||
      (scoreConditional === "true" &&
        framework === "dotnet" &&
        platform === "vstest" &&
        !file &&
        !command),
    "dotnet-score-conditional requires native VSTest discovery and a boolean value",
  );
  const base = input("base");
  const head = input("head");
  const xcode = {
    scheme: input("scheme"),
    destination: input("destination"),
    workspace: input("workspace"),
    project: input("project"),
    plan: input("test-plan"),
    derived: input("derived-data-path"),
    run: input("xctestrun"),
  };
  requireInput(frameworks.includes(framework), `framework must be one of ${frameworks.join(", ")}`);
  requireInput(input("analysis", "names") === "names", "analysis must be names");
  requireInput(["select", "shadow"].includes(mode), "mode must be shadow or select");
  requireInput(["false", "true"].includes(force), "force-full must be true or false");
  requireInput(
    ["false", "true"].includes(experimental),
    "allow-experimental must be true or false",
  );
  requireInput(
    /^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(threshold),
    "threshold must be a decimal from 0 to 1",
  );
  requireInput(
    /^[1-9]\d*$/.test(min) && Number.isSafeInteger(Number(min)),
    "min-tests must be a positive integer",
  );
  requireInput(
    /^[1-9]\d*$/.test(maxChangedLines) && Number.isSafeInteger(Number(maxChangedLines)),
    "max-changed-lines must be a positive integer",
  );
  requireInput(backend?.validateModel(model) === true, `Invalid model for provider ${provider}`);
  requireInput(
    !isAbsolute(workingDirectory) && !workingDirectory.split(/[\\/]/).includes(".."),
    "working-directory must be relative and inside the workspace",
  );
  for (const ref of [base, head]) {
    requireInput(
      !ref || (/^[\w][\w./-]{0,255}$/.test(ref) && !ref.includes("..") && !ref.endsWith("/")),
      "base and head must be simple Git refs or commit IDs",
    );
  }
  requireInput(!(file && command), "Choose tests-file or list-command, never both");
  requireInput(
    framework !== "custom" || Boolean(file || command),
    "custom requires tests-file or list-command",
  );
  requireInput(
    !command || ["auto", "custom"].includes(framework),
    "Use custom or auto for list-command",
  );
  requireInput(
    !Object.values(xcode).some(Boolean) || ["auto", "xcode"].includes(framework),
    "Xcode options require auto or xcode",
  );
  requireInput(
    !(assembly || platform !== "auto") ||
      (["auto", "dotnet"].includes(framework) &&
        (!file || (framework === "dotnet" && !assembly)) &&
        !command &&
        !Object.values(xcode).some(Boolean)),
    "Use native dotnet discovery or specify framework dotnet and dotnet-runner with tests-file",
  );
  requireInput(
    !classpath ||
      (["auto", "junit"].includes(framework) &&
        !file &&
        !command &&
        !assembly &&
        platform === "auto" &&
        !Object.values(xcode).some(Boolean) &&
        !isAbsolute(classpath) &&
        !classpath.split(/[\\/]/).includes("..")),
    "junit-classpath-file requires a relative path with native JUnit discovery",
  );
  requireInput(
    !assembly ||
      (/\.dll$/i.test(assembly) &&
        !isAbsolute(assembly) &&
        !assembly.split(/[\\/]/).includes("..")),
    "dotnet-assembly must be a relative DLL path",
  );
  requireInput(
    !((file || command) && Object.values(xcode).some(Boolean)),
    "Omit native Xcode options with tests-file or list-command",
  );
  requireInput(!(xcode.project && xcode.workspace), "Choose workspace or project");
  requireInput(
    !(
      xcode.run &&
      (xcode.scheme || xcode.project || xcode.workspace || xcode.plan || xcode.derived)
    ),
    "Only destination may accompany xctestrun",
  );
  requireInput(
    !xcode.run || (xcode.run.endsWith(".xctestrun") && Boolean(xcode.destination)),
    "xctestrun requires a .xctestrun path and destination",
  );
  for (const value of Object.values(xcode))
    requireInput(
      !/^[-@]|[\r\n\0]/.test(value),
      "Use single-line Xcode values without leading - or @",
    );
  const codeDirectories = patterns("share-code-paths").map((dir) =>
    literalDirectory(dir, "share-code-paths"),
  );
  const excludedDirectories = patterns("exclude-directories").map((dir) =>
    literalDirectory(dir, "exclude-directories"),
  );
  for (const dir of excludedDirectories)
    requireInput(
      !/(?:^|\/)\./.test(dir) &&
        [workingDirectory, ...codeDirectories].every(
          (included) => !inside(dir, included) && !inside(included, dir),
        ),
      "exclude-directories must be separate from working-directory and share-code-paths",
    );
  return {
    extraEnv,
    codeDirectories,
    excludedDirectories,
    documentationPaths: patterns("documentation-paths").map(repositoryGlob),
    mandatoryTestPaths: patterns("mandatory-test-paths").map(repositoryGlob),
    scoreConditional: scoreConditional === "true",
    allowExperimental: experimental === "true",
    testPaths: patterns("test-paths").map(repositoryGlob),
    scoreOnlyPaths: patterns("score-only-paths").map(repositoryGlob),
    framework,
    provider,
    timeoutMs: Number(timeout) * 1000,
    assembly,
    platform,
    classpath,
    mode,
    force: force === "true",
    threshold: Number(threshold),
    min: Number(min),
    maxChangedLines: Number(maxChangedLines),
    model,
    workingDirectory,
    file,
    jestInventory,
    command,
    base,
    head,
    xcode,
    always: patterns("always-include"),
    fullPaths: patterns("force-full-paths").map(repositoryGlob),
  };
}
export type Config = ReturnType<typeof parseInputs>;
