import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { inside, maxInventory, readBounded, run } from "./runtime.ts";
import { settingsName } from "./vstest.ts";

// Only the selector publishes this reference. Bind the exact bytes to the
// runner, directory and commit without putting test names in the workflow.
export function selectionRef(
  dir: string,
  runner: string,
  cwd: string,
  head: string,
  content: string,
) {
  const prefix = `v1:${runner}:${basename(dir)}`;
  const hash = createHash("sha256")
    .update(JSON.stringify([prefix, cwd, head, content]))
    .digest("hex");
  return `${prefix}:${hash}`;
}

export async function selectionArgs(
  reference: string,
  framework: string,
  root: string,
  cwd: string,
) {
  const match = /^v1:([a-z0-9-]+):(smart-test-selector-[a-zA-Z0-9_-]{6}):[a-f0-9]{64}$/.exec(
    reference,
  );
  const kind = match?.[1];
  if (!kind || !match?.[2] || !process.env.RUNNER_TEMP) throw new Error("Missing selection");
  const expected = kind === "vstest" ? "dotnet" : kind === "jest-files" ? "jest" : kind;
  if (expected !== framework) throw new Error("Runner mismatch");
  const temp = await realpath(process.env.RUNNER_TEMP);
  const dir = join(temp, match[2]);
  if (inside(root, temp) || (await realpath(dir)) !== dir) throw new Error("Invalid directory");
  const file =
    kind === "vstest" ? settingsName : kind === "playwright" ? "selected.txt" : "runner-args.json";
  const path = join(dir, file);
  const content = await readBounded(path, kind === "vstest" ? maxInventory * 4 : maxInventory, [
    dir,
  ]);
  const head = (await run("git", ["rev-parse", "--verify", "HEAD"], root, 8192, 10000)).trim();
  if (reference !== selectionRef(dir, kind, cwd, head, content)) throw new Error("Stale selection");
  if (kind === "vstest") return ["--settings", path];
  if (kind === "playwright") return ["--test-list", path];
  const args: unknown = JSON.parse(content);
  if (
    !Array.isArray(args) ||
    !args.length ||
    args.some((arg) => typeof arg !== "string" || !arg || /[\r\n\0]/.test(arg))
  )
    throw new Error("Invalid filters");
  return args as string[];
}
