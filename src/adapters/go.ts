import { field, invalid, normalize } from "../inventory.ts";
import { record } from "../runtime.ts";
import type { Adapter } from "./types.ts";

export const goName = /^(Test|Example|Fuzz)[\p{L}\p{N}_]*$/u;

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
    const name = event.Output.replace(/\r?\n$/, "");
    if (/^(?:ok|\?)\s+/.test(name)) continue;
    if (!goName.test(name)) invalid();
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
