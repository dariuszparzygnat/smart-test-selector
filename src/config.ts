import { isAbsolute } from "node:path";

export class ConfigurationError extends Error {}

function requireInput(valid: boolean, message: string): asserts valid {
  if (!valid) throw new ConfigurationError(message);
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
  const threshold = input("threshold", "0.40");
  const min = input("min-tests", "10");
  const model = input("model", "jev-1.16.0");
  const workingDirectory = input("working-directory", ".");
  const file = input("tests-file");
  const command = input("list-command");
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
  requireInput(
    ["auto", "xcode", "custom"].includes(framework),
    "framework must be auto, xcode or custom",
  );
  requireInput(input("analysis", "names") === "names", "analysis must be names");
  requireInput(["select", "shadow"].includes(mode), "mode must be shadow or select");
  requireInput(["false", "true"].includes(force), "force-full must be true or false");
  requireInput(
    /^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(threshold),
    "threshold must be a decimal from 0 to 1",
  );
  requireInput(
    /^[1-9]\d*$/.test(min) && Number.isSafeInteger(Number(min)),
    "min-tests must be a positive integer",
  );
  requireInput(/^jev-[\w.-]{1,80}$/.test(model), "model must be an exact Jev model ID");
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
  requireInput(!(framework === "xcode" && command), "Use custom or auto for list-command");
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
  return {
    framework,
    mode,
    force: force === "true",
    threshold: Number(threshold),
    min: Number(min),
    model,
    workingDirectory,
    file,
    command,
    base,
    head,
    xcode,
    always: patterns("always-include"),
    fullPaths: patterns("force-full-paths"),
  };
}
export type Config = ReturnType<typeof parseInputs>;
