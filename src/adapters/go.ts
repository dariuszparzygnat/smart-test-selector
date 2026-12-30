import { field, invalid, normalize } from "../inventory.ts";
import { record } from "../runtime.ts";
import type { Adapter } from "./types.ts";

export const goName = /^(Test|Example|Fuzz)(?!\p{Ll})[\p{L}\p{N}_]*$/u;

export function goInventory(raw: string) {
  const pending = new Set<string>();
  const groups = new Map<string, Set<string>>();
  for (const line of raw.trimEnd().split(/\r?\n/)) {
    const event: unknown = JSON.parse(line);
    if (!record(event) || event.Test !== undefined) invalid();
    const pkg = field(event.Package);
    if (event.Action === "start" && !pending.has(pkg)) {
      pending.add(pkg);
      continue;
    }
    if (!pending.has(pkg)) invalid();
    if (event.Action === "pass" || event.Action === "skip") {
      pending.delete(pkg);
      continue;
    }
    if (event.Action !== "output" || typeof event.Output !== "string") invalid();
    // Package init output is interleaved with -list. Never parse fragments,
    // combined lines, or an accidental real test run as a complete list.
    if (!/^[^\r\n]*\r?\n$/.test(event.Output)) invalid();
    const name = event.Output.replace(/\r?\n$/, "");
    if (/^(?:=== RUN|--- (?:PASS|FAIL|SKIP)|RUN)\s/.test(name)) invalid();
    if (!goName.test(name)) continue;
    const packages = groups.get(name) ?? new Set<string>();
    packages.add(pkg);
    groups.set(name, packages);
  }
  if (pending.size) invalid();
  // -run applies to every package. Keep identical names in a single group.
  return normalize(
    JSON.stringify(
      [...groups].map(([id, pkgs]) => ({ id, name: `${[...pkgs].sort().join(", ")} › ${id}` })),
    ),
  );
}
export const go: Adapter = {
  id: "go",
  detect: ({ files }) => files.includes("go.mod"),
  async list({ run, cwd }) {
    const raw = await run("go", ["test", "-json", "-list", "^(Test|Fuzz|Example)", "./..."], cwd);
    return { kind: "go", tests: goInventory(raw) };
  },
};
